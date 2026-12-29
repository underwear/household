import { z } from "zod";
import type { ChannelKinds } from "../core/channels";
import { HouseholdError } from "../core/errors";
import { assertName } from "../core/names";
import { secretWords } from "../core/redact";
import type { Household } from "../core/household";
import { channelName } from "../core/channels";
import { NotFoundError, type ConfigStore } from "../infra/config-store";
import { checkFields, type ChannelChecks } from "./channel-fields";
import type { Platforms } from "./kinds";
import type { FoundGroup, WatchBot } from "../core/onboarding";
import type { Onboarding } from "./onboarding";
import { PluginFailure, type PluginHost, type WrappedSetup } from "./plugin-host";
import { tabled, type RouteEntry } from "./route-table";

/*
 * A messenger plugin's setup (p4-design.md §4.9), served by core at `/api/plugins/<id>/setup/*` for the plugin's own kinds:
 * a new bot's name, what a chat it is in still needs, a member's chat with it, and the wait for its first message (core's
 * `Onboarding`, the plugin's `watch` reading the bot under its own lock). Every credential is checked first as a channel's
 * field is (`checkFields`: its kind's check, one bot one workspace), and stays in the daemon: never sent back.
 */

export const MESSENGER_SETUP_ROUTES: readonly RouteEntry[] = [
  { method: "POST", pattern: /^\/api\/plugins\/[^/]+\/setup\/(?:bot-name|check-chat|resolve-chat|watch|bot-problem|fix-bot-problem)$/ },
  { method: "GET", pattern: /^\/api\/plugins\/[^/]+\/setup\/watch\/[^/]+$/ },
  { method: "DELETE", pattern: /^\/api\/plugins\/[^/]+\/setup\/watch\/[^/]+$/ },
  { method: "POST", pattern: /^\/api\/plugins\/[^/]+\/setup\/watch\/[^/]+\/(?:again|check)$/ },
];

/** What a setup without a member does not do, as the refusal says it. */
const SETUP_DOES: Record<keyof Omit<WrappedSetup, "kinds">, string> = {
  watch: "watch a new bot", checkChat: "check a chat", botName: "name a bot", resolveChat: "find a member's chat",
  watchChats: "list a bot's chats", botProblem: "look for what keeps a bot from being read", fixBotProblem: "fix what keeps a bot from being read",
};

export interface MessengerSetupDeps {
  host: Pick<PluginHost, "messengerSetup" | "label">;
  config: Pick<ConfigStore, "load" | "channelRef">;
  kinds: ChannelKinds;
  /** The platforms known now (the live registry's): what tells bots apart with `kinds`. */
  platforms?: Platforms;
  checks: ChannelChecks;
  onboarding: () => Pick<Onboarding, "listen" | "status" | "finish" | "relisten" | "recheck" | "bot">;
}

const tokenBody = z.strictObject({ house: z.string().max(200), kind: z.string().max(100), token: z.string().max(4096) });
const chatBody = tokenBody.extend({ chat: z.string().max(200) });
const fixBody = tokenBody.extend({ problem: z.string().max(40) });
// `watch: false`: the wait kept for setup, the bot not read (the owner keeps what keeps it from being read): ids typed.
const watchBody = tokenBody.extend({ watch: z.boolean().optional() });
const resolveBody = z.strictObject({ house: z.string().max(200), kind: z.string().max(100), fields: z.record(z.string().max(100), z.string().max(4096)), member: z.string().max(200) });

async function bodyOf<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try { raw = await request.json(); } catch { throw new HouseholdError("the request's body is not JSON"); }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new HouseholdError(`the request's body is not what this route takes: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"} ${issue.message}`).join("; ")}`);
  return parsed.data;
}

/**
 * How core's onboarding watches a new bot and checks its group, by the kind of its channel: a plugin's kind by its
 * plugin's setup; any other is refused, the plugin it needs named (off, or not working), so a credential of a plugin's
 * kind never reaches anything but its own plugin (none of core's kinds is watched now).
 */
export function onboardingSetups(deps: {
  setupFor(kind: string): WrappedSetup | undefined;
  offOwner(kind: string): { id: string; label: string; failed?: boolean } | undefined;
}): { watch: WatchBot; checkGroup(token: string, chat: string, kind: string): Promise<FoundGroup> } {
  const refusal = (kind: string) => {
    const plugin = deps.offOwner(kind);
    return new HouseholdError(plugin ? `plugin ${plugin.label} is ${plugin.failed ? "not working (`house plugin ls` says why)" : `off: turn it on first (\`house plugin enable ${plugin.id}\`)`}` : `no messenger sets up channels of kind ${kind}`);
  };
  return {
    watch: async (token, options) => {
      const kind = options.kind;
      const setup = kind === undefined ? undefined : deps.setupFor(kind);
      if (!setup) throw refusal(kind ?? "");
      if (!setup.watch) throw new HouseholdError("this messenger's setup does not watch a new bot");
      return setup.watch(token, { kind: kind!, group: options.group, signal: options.signal, timeoutMs: options.timeoutMs ?? 10 * 60_000, onContact: options.onContact, onGroup: options.onGroup });
    },
    checkGroup: async (token, chat, kind) => {
      const setup = deps.setupFor(kind);
      if (!setup) throw refusal(kind);
      if (!setup.checkChat) throw new HouseholdError("this messenger's setup does not check a chat");
      return setup.checkChat(token, chat, kind);
    },
  };
}

/**
 * A member's chat with the bot of a channel of `kind`, from the channel's own fields (checked already), as its plugin's
 * setup finds it (`resolveChat`: a Slack DM from a member ID); a kind whose plugin is off, or whose setup finds none, is
 * refused in words.
 */
export function memberChats(deps: {
  setupFor(kind: string): WrappedSetup | undefined;
  offOwner(kind: string): { id: string; label: string; failed?: boolean } | undefined;
}): (kind: string, fields: Record<string, string>, member: string) => Promise<{ chat: string; owner: string; url: string }> {
  return async (kind, fields, member) => {
    const setup = deps.setupFor(kind);
    if (!setup) {
      const plugin = deps.offOwner(kind);
      throw new HouseholdError(plugin ? `plugin ${plugin.label} is ${plugin.failed ? "not working (`house plugin ls` says why)" : `off: turn it on first (\`house plugin enable ${plugin.id}\`)`}` : `no messenger finds a member's chat for kind ${kind}`);
    }
    if (!setup.resolveChat) throw new HouseholdError(`kind ${kind} does not find its chat from a member`);
    return setup.resolveChat(fields, member.trim(), kind);
  };
}

/**
 * The path `pathname` stands for when it is one a plugin answered before it was one (`LegacyGrant.ownRoutes`: `from` and
 * `to` under `/api/`, the rest of the path kept); undefined for any other.
 */
export function aliasedPath(pathname: string, aliases: readonly { from: string; to: string }[]): string | undefined {
  for (const { from, to } of aliases) {
    const prefix = `/api/${from}`;
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return `/api/${to}${pathname.slice(prefix.length)}`;
  }
  return undefined;
}

/**
 * The setup routes of the messenger plugins (`MESSENGER_SETUP_ROUTES`): a plugin with no setup, or none of that id, is
 * not theirs. A path a plugin answered before it was one (`aliases`, its legacy `ownRoutes`) is answered as the plugin's.
 */
export function messengerSetupRoutes(deps: MessengerSetupDeps & { aliases?: readonly { from: string; to: string }[] }) {
  const table = routes(deps);
  const router = async (request: Request) => {
    const url = new URL(request.url);
    const to = aliasedPath(url.pathname, deps.aliases ?? []);
    if (to === undefined) return table(request);
    url.pathname = to;
    return table(new Request(url, request));
  };
  return Object.assign(router, { routes: table.routes });
}

function routes(deps: MessengerSetupDeps) {
  const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } });
  return tabled(MESSENGER_SETUP_ROUTES, async (request) => {
    const url = new URL(request.url);
    const [, , , rawId = "", , action = "", wait, again] = url.pathname.split("/");
    let id: string;
    try { id = decodeURIComponent(rawId); } catch { return undefined; }
    const setup = deps.host.messengerSetup(id);
    if (setup === undefined) return json({ error: `no messenger plugin ${id} with a setup` }, 404);
    if (setup === "off") return json({ error: `plugin ${deps.host.label(id)} is off: turn it on first (Settings → Plugins, or \`house plugin enable ${id}\`)` }, 409);
    if (setup === "failed") return json({ error: `plugin ${deps.host.label(id)} failed: \`house plugin ls\` says why` }, 409);
    try {
      return await answer(setup, id, action, wait, again, request);
    } catch (error) {
      if (error instanceof PluginFailure) return json({ error: error.message }, 502);
      if (error instanceof NotFoundError) return json({ error: error.message }, 404);
      if (error instanceof HouseholdError) {
        const status = (error as { status?: unknown }).status;
        return json({ error: error.message }, typeof status === "number" && status >= 400 && status < 500 ? status : 400);
      }
      return json({ error: "internal error" }, 500);
    }
  });

  /** The kind asked about, one of the plugin's own; refused otherwise. */
  function ownKind(setup: WrappedSetup, id: string, kind: string): void {
    if (!setup.kinds.includes(kind)) throw new HouseholdError(`plugin ${deps.host.label(id)} sets up ${setup.kinds.join(", ") || "no kind"}, not ${kind}`);
  }

  /** The kind asked about, one of the plugin's own, and its member of the setup; refused otherwise. */
  function member<K extends keyof Omit<WrappedSetup, "kinds">>(setup: WrappedSetup, id: string, kind: string, name: K): NonNullable<WrappedSetup[K]> {
    ownKind(setup, id, kind);
    const found = setup[name];
    if (!found) throw Object.assign(new HouseholdError(`plugin ${deps.host.label(id)}'s setup does not ${SETUP_DOES[name]}`), { status: 404 });
    return found as NonNullable<WrappedSetup[K]>;
  }

  /**
   * A credential as a form gives it, checked as the channel's field `key` is: its value as kept. `house` is the workspace
   * the bot is for: one there is, or a new one's name (the setup makes it at its end), never another workspace's bot.
   */
  async function checked(household: Household, house: string, kind: string, given: Record<string, string>): Promise<Record<string, string>> {
    assertName("house", house);
    const { own } = await checkFields(deps.kinds, deps.checks, kind, given, { household, house, ref: (read, name, index) => deps.config.channelRef(read, name, index), ...(deps.platforms ? { platforms: deps.platforms } : {}) });
    return own;
  }

  /**
   * What runs bot `token` (of `kind`) in the config as written: a channel of one of the plugin's kinds whose token its
   * kind's check says is the same bot, in words; none: nothing. Its messages are then the daemon's, never watched here.
   */
  function usedBy(setup: WrappedSetup, household: Household, kind: string, token: string): string | undefined {
    const check = deps.checks.get(kind)?.get("token");
    const identity = check?.identityOf(token);
    for (const house of household.houses) for (const channel of house.channels) {
      if (channel.unavailable || !setup.kinds.includes(channel.kind)) continue;
      if (channel.token === token || (identity !== undefined && deps.checks.get(channel.kind)?.get("token")?.identityOf(channel.token) === identity)) return `workspace ${house.name}'s channel ${channelName(deps.kinds, channel)}`;
    }
    return undefined;
  }

  /** A wait for a bot's first message, as one of this plugin's kinds: another plugin's (or core's) is none of its. */
  function waitOf(setup: WrappedSetup, wait: string | undefined): string {
    const at = decodeURIComponent(wait ?? "");
    const { kind } = deps.onboarding().bot(at);
    if (!setup.kinds.includes(kind)) throw Object.assign(new HouseholdError("no such wait for a bot (it ended, or Household restarted): enter the token again"), { status: 404 });
    return at;
  }

  async function answer(setup: WrappedSetup, id: string, action: string, wait: string | undefined, again: string | undefined, request: Request): Promise<Response> {
    // What keeps a new bot from being read that the owner may fix (asked before it is watched), and its fix once they said yes.
    // A plugin's setup without them: none to fix.
    if (action === "bot-problem" && request.method === "POST") {
      const { house, kind, token } = await bodyOf(request, tokenBody);
      ownKind(setup, id, kind);
      const household = await deps.config.load();
      const own = await checked(household, house, kind, { token });
      // A bot a channel or an inbox reads already is the daemon's: setup offers no fix it would refuse.
      if (usedBy(setup, household, kind, own.token!) !== undefined) return json({ problem: null });
      return json({ problem: (await setup.botProblem?.(own.token!, kind)) ?? null });
    }
    if (action === "fix-bot-problem" && request.method === "POST") {
      const { house, kind, token, problem } = await bodyOf(request, fixBody);
      const fix = member(setup, id, kind, "fixBotProblem");
      const household = await deps.config.load();
      const own = await checked(household, house, kind, { token });
      // A bot a channel or an inbox reads already is the daemon's: setup changes nothing on it.
      const used = usedBy(setup, household, kind, own.token!);
      if (used) throw new HouseholdError(`${used} uses this bot: setup changes nothing on it`);
      await fix(own.token!, kind, problem);
      return json({});
    }
    if (action === "bot-name" && request.method === "POST") {
      const { house, kind, token } = await bodyOf(request, tokenBody);
      const name = member(setup, id, kind, "botName");
      const own = await checked(await deps.config.load(), house, kind, { token });
      return json({ name: await name(own.token!, kind) });
    }
    if (action === "check-chat" && request.method === "POST") {
      const { house, kind, token, chat } = await bodyOf(request, chatBody);
      const check = member(setup, id, kind, "checkChat");
      const own = await checked(await deps.config.load(), house, kind, { token });
      return json(await check(own.token!, chat.trim(), kind));
    }
    if (action === "resolve-chat" && request.method === "POST") {
      const { house, kind, fields, member: who } = await bodyOf(request, resolveBody);
      const resolve = member(setup, id, kind, "resolveChat");
      const own = await checked(await deps.config.load(), house, kind, fields);
      return json(await resolve(own, who.trim(), kind));
    }
    if (action !== "watch") return json({ error: "not found" }, 404);
    const onboarding = deps.onboarding();
    if (wait === undefined && request.method === "POST") {
      const { house, kind, token, watch } = await bodyOf(request, watchBody);
      member(setup, id, kind, "watch");
      const household = await deps.config.load();
      const own = await checked(household, house, kind, { token });
      const value = own.token!;
      const check = deps.checks.get(kind)?.get("token");
      const shown = secretWords(() => check?.describe(value), value) ?? "your bot";
      // A bot the config gives a channel or an inbox already: its messages are the daemon's, so nobody is watched for here.
      const running = usedBy(setup, household, kind, value) !== undefined;
      const at = onboarding.listen(value, house, kind, shown, !running && watch !== false);
      return json({ id: at, bot: shown }, 201);
    }
    const at = waitOf(setup, wait);
    if (again === undefined && request.method === "GET") return json(onboarding.status(at));
    if (again === undefined && request.method === "DELETE") { onboarding.finish(at); return json({}); }
    if (again === "again" && request.method === "POST") {
      const { token, kind } = onboarding.bot(at);
      const used = usedBy(setup, await deps.config.load(), kind, token);
      if (used) throw new HouseholdError(`${used} uses this bot now: the setup cannot watch it`);
      onboarding.relisten(at);
      return json(onboarding.status(at));
    }
    if (again === "check" && request.method === "POST") {
      await onboarding.recheck(at);
      return json(onboarding.status(at));
    }
    return json({ error: "not found" }, 404);
  }
}
