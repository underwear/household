import { knownAgents, typedKeyProblem, type HarnessMap } from "../app/agents";
import { describedHarnesses, harnessWantedIn, readBundled } from "../app/bundled-kinds";
import { bundledPlugins, type BundledPlugin } from "../app/plugins";
import { roleOf } from "../core/agent-profile";
import { shownKind } from "../core/channels";
import { HouseholdError } from "../core/errors";
import { houseFeatures, previewSettings } from "../core/house-features";
import { findHouse, type Household, type House } from "../core/household";
import { DEFAULT_LIFECYCLE } from "../core/lifecycle";
import { assertName, shownName } from "../core/names";
import type { Provider } from "../core/keys";
import { CHANNELS, DEFAULT_BOT, SETUP_FEATURES, SLACK_MEMBER_STEPS, TELEGRAM_GROUP_ID, TELEGRAM_USER_ID, defaultBotSize, guidePieces, noHarnessWords, offHarnessWords, runnableProviders, suggestedBudget, type ChannelOption, type Contact, type FoundGroup, type KeyMethod, type SetupCatalog, type WatchBot } from "../core/onboarding";
import { gib, petCpuSchema, petMemorySchema, workspaceBudget, type HostCapacity } from "../core/resources";
import { StaleChannel, type AlsoChannel, type ConfigStore } from "../infra/config-store";
import { askOr, bold, choose, confirm, dim, green, until, yellow, type Terminal } from "./terminal";
import { inline } from "./print";

export interface OnboardDeps {
  terminal: Terminal;
  config: ConfigStore;
  /** A bot token checked as `house channel add|set` checks it for a channel of `kind` (`chat`: the channel it replaces the bot of). */
  checkBot(token: string, household: Household, house: string, kind: string, chat?: string): Promise<{ own: Record<string, string>; also: AlsoChannel[]; bot: string }>;
  /** A Slack app's two tokens checked, and the DM of member `member` with it (a channel of `kind`): the channel's chat and its owner. */
  checkSlack(tokens: { token: string; appToken: string }, member: string, household: Household, house: string, kind: string): Promise<{ own: Record<string, string>; also: AlsoChannel[]; chat: string; owner: string }>;
  /** A configured bot's @username (of workspace `house`'s channel of `kind`), when its messenger tells. */
  botName(token: string, house: string, kind: string): Promise<string | undefined>;
  /** Watches a new bot for its owner and, with `group`, its group, for a few minutes (or until `signal` aborts). */
  watch: WatchBot;
  /** What a group the bot is in still needs, as workspace `house`'s channel of `kind`. */
  checkGroup(token: string, chat: string, house: string, kind: string): Promise<FoundGroup>;
  /** What setup offers for a model, from the harnesses' and credential sources' declarations (`setupCatalogOf`). */
  setup: SetupCatalog;
  /** The harnesses a typed key's placeholders are known by (the CLI's one read of the bundled plugins); core's by default. */
  agents?: HarnessMap;
  /**
   * Whether harness `name` runs bots now, asked afresh right before the workspace and the bot are made (`runnableNow`:
   * the running daemon's registry, else a fresh read of household.yaml): a plugin turned off meanwhile makes no bot.
   */
  runnable?: (name: string, locked?: Household) => Promise<boolean>;
  /** Key `name` signed in through source `source`, by the daemon (it makes every sign-in), at `terminal`. */
  signin(source: string, name: string, terminal: Terminal): Promise<void>;
  capacity: HostCapacity;
  /** What this machine still lacks to run pets (said up front, not a stop). */
  missing(): Promise<string[]>;
  daemonUp(): Promise<boolean>;
  /**
   * Refuses a new workspace's name, in plain words, while a workspace of that name deleted keeping its credential
   * source accounts has them (orphans), or when that can't be told (G2): asked as the name is typed, and again under the
   * config's lock as it is written. None: never (tests of other things).
   */
  refuseName?(name: string): void;
  /** A Household that answers: the running one, else one started in the background and waited for (bounded); throws, in plain words, when it does not come. */
  ensureDaemon(): Promise<void>;
  notifyDaemon(): Promise<void>;
  /** Runs Household in this terminal: the last step only (it runs until stopped). */
  startDaemon(): Promise<void>;
  /**
   * A channel's fields checked as the web checks them (each field's check, one bot per workspace) against `household`,
   * read through `config`, with that store's ids: at the write, under the daemon's lock. By default, as given.
   */
  fields?(config: ConfigStore, kind: string, given: Record<string, string>, household: Household, house: string, chat?: string): Promise<{ own: Record<string, string>; also: AlsoChannel[] }>;
  /**
   * Writes what setup chose (`plan`): the daemon's lock first, then once through the running Household's own setup, or
   * here (`offline`, with the store bound to the lock). By default here, through `config` (tests).
   */
  commit?(plan: SetupPlan, offline: (config: ConfigStore) => Promise<Committed>): Promise<Committed>;
}

/**
 * What setup chose, every answer, written at the end in one go (`OnboardDeps.commit`): nothing of it is written while
 * the questions are asked, so what is checked at the write (under the daemon's lock, or by the running Household) is the
 * config as it is then; a choice of something that changed meanwhile is refused, never written over.
 */
export interface SetupPlan {
  provider: Provider;
  /** A saved key (`kept`), one a sign-in saved (by the daemon, as it signed in), or one typed here, written with the rest. */
  key: { name: string; kept: true; shown: string } | { name: string; kept: false; typed?: { provider: Provider; value: string; note: string } };
  /** A workspace there is (`shown`: as it was when it was chosen), or a new one with its budget. */
  house: { name: string; kept: true; shown: string } | { name: string; kept: false; cpus: number; memoryMiB: number };
  channel?: PlannedChannel;
}

/**
 * The channel setup chose: the one there (kept), a new bot in its chat, a new bot's channel with its owner (found by
 * watching it), or a member's chat with an app (its owner, by member ID).
 */
export type PlannedChannel =
  | { how: "keep"; label: string; kind: string; chat: string; bot?: string; shown: string }
  | { how: "replace"; label: string; kind: string; chat: string; bot: string; token: string; shown: string }
  | { how: "bot"; label: string; kind: string; chat: string; bot: string; token: string; platform: string; owner: string; group: boolean; listen?: string }
  | { how: "member"; label: string; kind: string; chat: string; tokens: { token: string; appToken: string }; platform: string; member: string; owner: string; own: Record<string, string> };

/** What setup wrote: the workspace's bot, whether the workspace is new, and where it was written. */
export interface Committed { pet: string; created: boolean }

const STEPS = 3;
const step = (terminal: Terminal, n: number, title: string) => terminal.say(`${bold(`${n}/${STEPS}  ${title}`)}`);

/** A guide line for the terminal: `code` and **bold** in bold, a link as its words and then its address. */
const line = (text: string) => guidePieces(text).map((piece) => piece.kind === "code" || piece.kind === "bold" ? bold(piece.text) : piece.kind === "link" ? `${piece.text} ${dim(`(${piece.href})`)}` : piece.text).join("");
/** What to do, in order: numbered lines of the catalog. */
function guide(t: Terminal, steps: string[]): void {
  steps.forEach((each, index) => t.say(`  ${index + 1}. ${line(each)}`));
}
/** An option's label: its words, its marks, and a dim line on what it is. */
const option = (label: string, description: string, marks: string[] = []) => `${label}${marks.map((mark) => ` ${yellow(`[${mark}]`)}`).join("")} ${dim(`— ${description}`)}`;

/** The terminal with a blank line after every answer, so each exchange stands apart. */
function spaced(t: Terminal): Terminal {
  return {
    say: (text) => t.say(text),
    ask: async (question, signal) => { const answer = await t.ask(question, signal); t.say(); return answer; },
    secret: async (question) => { const answer = await t.secret(question); t.say(); return answer; },
  };
}

/** What a run added and what it found and left as it was, for the summary at the end. */
interface Outcome { added: string[]; kept: string[] }
/** The channel a run ends with: what to call it, its chat, and its bot for Telegram. */
interface Connected { label: string; kind: string; chat: string; bot?: string }

/**
 * `house onboard`: from nothing to a bot in a messenger, asking one thing at a time, as the web admin's setup does
 * (both draw on core/onboarding.ts): a key (a saved one, or a provider and a way to sign in), a workspace and its
 * budget, a channel and who owns it (and its group, found by itself); then the workspace's bot, setup's own. Run
 * again, it shows what there is, offers it at every step and adds only what is chosen anew; nothing is removed.
 * Nothing is saved while it asks: everything is written at the end, in one go (`OnboardDeps.commit`).
 */
export async function onboard(given: OnboardDeps): Promise<void> {
  const deps = { ...given, terminal: spaced(given.terminal) };
  const { terminal: t, config } = deps;
  const outcome: Outcome = { added: [], kept: [] };
  const before = await config.load();
  t.say(bold("Household setup"));
  if (before.keys.length || before.houses.length) {
    t.say("You have Household set up already:");
    for (const each of await present(deps, before)) t.say(`  ${each}`);
    t.say(dim("This keeps all of it: every step offers what you have, or adds something new next to it."));
  } else {
    t.say("A model, a workspace and a messenger to talk in; then your bot. Ctrl-C stops at any point; nothing is saved until the end.");
  }
  for (const problem of await deps.missing()) t.say(yellow(`  ! ${problem}`));
  t.say();

  step(t, 1, "Model");
  t.say(dim("Bots never see the key: Household's gateway adds it to their requests."));
  const { key, provider } = await modelKey(deps, outcome);

  step(t, 2, "Workspace");
  t.say(dim("A workspace is a trust zone: its own bots, network allowlist, secrets, channels and owners."));
  const house = await houseOf(deps, outcome, provider);

  step(t, 3, "Channel");
  t.say(dim("Where you talk to your bots. More channels can be added later in the admin."));
  const channel = await channelOf(deps, house, outcome);

  t.say(`${green("✓")} Got everything. Setting it up, please wait…`);
  const plan: SetupPlan = { provider, key, house, ...(channel ? { channel } : {}) };
  const commit = deps.commit ?? ((_plan, offline) => offline(config));
  const { pet } = await commit(plan, (store) => commitHere(deps, store, plan, outcome));

  const up = await deps.daemonUp();
  if (up) await deps.notifyDaemon();
  t.say(`${green("✓ Done.")} Workspace ${bold(house.name)}: bot ${bold(pet)}${channel ? ` in ${("bot" in channel ? channel.bot : undefined) ?? channel.label}` : ", no channel yet"}.`);
  if (outcome.added.length) t.say(`  Added: ${outcome.added.join(", ")}.`);
  if (outcome.kept.length) t.say(dim(`  Kept as it was: ${outcome.kept.join(", ")}.`));
  t.say(`
  ${bold("house start")}       run Household ${dim("(a new bot's first start downloads its image: a minute or two)")}
  ${bold("house dashboard")}   sign in to the web admin: a one-time link, opened in your browser
  ${bold("house status")}      what runs;  ${bold("house doctor")}  what is missing;  ${bold("house --help")}  everything else

${bold("Bonus:")} the household skill lets your coding assistant set up and run Household for you
${dim("(as a login service, more bots, secrets, scouts):")}
  Claude Code  claude plugin marketplace add underwear/household && claude plugin install household@household
  Codex        codex plugin marketplace add underwear/household && codex plugin add household@household
`);
  const where = whereToWrite(channel);
  if (up) return t.say(`Household is running and has the changes${where ? `: ${where}` : "."}`);
  if (await confirm(t, `Start Household now (in this terminal, Ctrl-C stops it)?`)) {
    if (where) t.say(dim(`Then ${where}`));
    await deps.startDaemon();
  }
}

/** Where to say hi, by the channel's kind; undefined for none. */
function whereToWrite(planned: PlannedChannel | undefined): string | undefined {
  const channel: Connected | undefined = planned && { label: planned.label, kind: planned.kind, chat: planned.chat, ...("bot" in planned && planned.bot ? { bot: planned.bot } : {}) };
  if (!channel) return undefined;
  // plugin-ids: house onboard offers Telegram's kinds from setup's catalog (core/onboarding.ts) until plugins bring their own setup (step 5)
  if (channel.kind === "telegram-group") return "write in your Telegram group: each bot has its own topic there.";
  // plugin-ids: house onboard offers Slack's DM from setup's catalog (core/onboarding.ts) until plugins bring their own setup (step 5)
  if (channel.kind === "slack-private") return "write to it in your DM with the Slack app.";
  // plugin-ids: house onboard offers Telegram's kinds from setup's catalog (core/onboarding.ts) until plugins bring their own setup (step 5)
  return `write to ${channel.bot ?? "your bot"} in Telegram${channel.kind === "telegram-private" ? ": it answers in its own thread." : "."}`;
}

/** What the config has, a line each: its keys, then each house with its channels and pets. */
async function present(deps: OnboardDeps, household: Household): Promise<string[]> {
  const lines = household.keys.length ? [`keys: ${household.keys.map((key) => `${key.name} (${key.provider})`).join(", ")}`] : [];
  for (const house of household.houses) {
    const channels = await Promise.all(house.channels.map((channel) => channelName(deps, house.name, channel)));
    const pets = house.pets.map((pet) => pet.name).join(", ") || "no bots";
    lines.push(`workspace ${house.name}: ${channels.length ? `${channels.join(", ")}, ` : ""}${pets}`);
  }
  return lines;
}

/** A channel in a word or two: a Telegram one by its bot's @username, when Telegram tells; else its kind's label. */
async function channelName(deps: OnboardDeps, house: string, channel: House["channels"][number]): Promise<string> {
  // One this build cannot read: its token is only what the file holds there, and is never sent to Telegram.
  const token = channel.unavailable ? undefined : (channel as { token?: string }).token;
  const bot = channel.kind.startsWith("telegram") && token ? await deps.botName(token, house, channel.kind).catch(() => undefined) : undefined;
  return bot ?? CHANNELS.find((each) => each.kind === channel.kind)?.label ?? shownKind(channel.kind);
}

// ── 1. Model ────────────────────────────────────────────────────────────────────────────────────────────────

/** The key bots run on: a saved one, or a new one by a provider and a way to sign in. */
async function modelKey(deps: OnboardDeps, outcome: Outcome): Promise<{ key: SetupPlan["key"]; provider: Provider }> {
  const { terminal: t, config } = deps;
  const household = await config.load();
  const { methods: offered } = deps.setup;
  // Only harnesses that run bots now: a saved key or a provider of one whose plugin is off would make a bot that waits.
  const providers = runnableProviders(deps.setup);
  if (!providers.length) throw new HouseholdError(noHarnessWords(deps.setup));
  const saved = household.keys.filter((key) => providers.some((each) => each.id === key.provider));
  const picked = await choose<string>(t, "Which model will your bots use?", [
    ...saved.map((key, index) => ({
      value: `key:${key.name}`,
      label: `${key.name} ${dim(`— ${providers.find((each) => each.id === key.provider)!.label}${key.note ? `, ${key.note}` : ""}`)}`,
      ...(index === 0 ? { heading: "Saved keys" } : {}),
    })),
    ...providers.map((each, index) => ({ value: each.id, label: option(each.label, each.description), ...(index === 0 && saved.length ? { heading: "Add a new key" } : {}) })),
  ]);
  const known = saved.find((key) => `key:${key.name}` === picked);
  if (known) {
    outcome.kept.push(`key ${known.name}`);
    return { key: { name: known.name, kept: true, shown: JSON.stringify(known) }, provider: known.provider as Provider };
  }
  const provider = picked as Provider;
  const methods = offered.filter((method) => method.provider === provider);
  const harness = providers.find((each) => each.id === provider)?.harnessLabel ?? "your bots";
  const methodId = await choose(t, `How will ${harness} sign in?`, methods.map((method) => ({
    value: method.id,
    label: option(method.label, method.description, method.recommended ? ["recommended"] : []),
  })));
  const method = methods.find((each) => each.id === methodId)!;
  const name = freeName(household.keys.map((key) => key.name), method.name);
  const typed = await connectKey(deps, method, name);
  outcome.added.push(`key ${name}`);
  return { key: { name, kept: false, ...(typed ? { typed } : {}) }, provider };
}

/**
 * Key `name` by `method`: its guide, then what it takes: a sign-in through its source, by the daemon (which saves the key
 * as it signs in), or a paste, checked here and resolved to (written with the rest of setup).
 */
async function connectKey(deps: OnboardDeps, method: KeyMethod, name: string): Promise<{ provider: Provider; value: string; note: string } | undefined> {
  const { terminal: t } = deps;
  t.say(bold(method.label));
  const input = method.input;
  if (input.kind === "signin") {
    // A device sign-in's steps are said here; a code sign-in says its own as it goes (its link, then the code).
    if (input.flow === "device") guide(t, method.steps);
    // Every sign-in is the daemon's (a code sign-in's VM, a device sign-in's store): it runs first, started in the
    // background when it does not run yet; nothing of the sign-in runs in this process.
    await deps.ensureDaemon();
    for (;;) {
      try {
        await deps.signin(input.source, name, t);
        t.say();
        return undefined;
      } catch (error) {
        t.say(yellow(`  ${inline((error as Error).message)}`));
        if (!(await confirm(t, "Try again?"))) throw new HouseholdError(`no key, so no bot: run \`house onboard\` again when ${input.service} can sign in, or choose another way to give it a key`);
      }
    }
  }
  // What to run or open to get the key is the guide's to say: nothing is run here.
  guide(t, method.steps);
  const value = await until(t, () => t.secret(`${input.label} (hidden): `), async (value) => {
    if (!value.startsWith(input.prefix)) throw new Error(input.wrong);
    // A value only Household writes (a bot's placeholder in a key's shape): refused, asked again.
    const problem = typedKeyProblem(deps.agents ?? knownAgents(), value);
    if (problem) throw new Error(problem);
    return value;
  });
  return { provider: method.provider as Provider, value, note: method.label };
}

// ── 2. Workspace ────────────────────────────────────────────────────────────────────────────────────────────

/** One of the houses there are, or a new one with its name and budget. */
async function houseOf(deps: OnboardDeps, outcome: Outcome, provider: Provider): Promise<SetupPlan["house"]> {
  const { terminal: t, config } = deps;
  const houses = (await config.load()).houses;
  if (houses.length) {
    const picked = await choose(t, "Which workspace?", [
      ...houses.map((house, index) => ({ value: house.name, label: `${house.name} ${dim(`— ${house.pets.map((pet) => pet.name).join(", ") || "no bots yet"}`)}`, ...(index === 0 ? { heading: "Your workspaces" } : {}) })),
      { value: "", label: "A new workspace", heading: "Or" },
    ]);
    if (picked) { outcome.kept.push(`workspace ${picked}`); return { name: picked, kept: true, shown: JSON.stringify(houses.find((each) => each.name === picked)) }; }
  }
  const house = await until(t, () => askOr(t, "Name", freeName(houses.map((each) => each.name), "home")), async (name) => {
    assertName("house", name);
    if (findHouse(await config.load(), name)) throw new Error(`'${name}' is taken: pick it from the list instead, or another name`);
    deps.refuseName?.(name);
    return name;
  });
  const host = deps.capacity;
  const suggested = suggestedBudget(host);
  t.say(dim(`How much of this machine (${host.cpus} vCPU, ${gib(host.memoryMiB)}) the workspace may use. Each bot reserves its own`));
  t.say(dim("share; scouts and sideworkers take theirs from the rest while they run. Change it later on its Resources page."));
  const cpus = await until(t, () => askOr(t, "CPUs", String(suggested.cpus)), (answer) => {
    const value = Number(answer);
    if (!petCpuSchema.safeParse(value).success || value > host.cpus) throw new Error(`a whole number from 1 to ${host.cpus}`);
    return value;
  });
  const memoryMiB = await until(t, () => askOr(t, "Memory, GiB", String(suggested.memoryMiB / 1024)), (answer) => {
    const value = Number(answer) * 1024;
    if (!petMemorySchema.safeParse(value).success || value > host.memoryMiB) throw new Error(`from 0.5 to ${gib(host.memoryMiB)}, in steps of 0.125`);
    return value;
  });
  await ensureRunnable(deps, provider);
  outcome.added.push(`workspace ${house}`);
  return { name: house, kept: false, cpus, memoryMiB };
}

// ── 3. Channel ──────────────────────────────────────────────────────────────────────────────────────────────

/** The house's channel: the one it has (or the same chat with a new bot), a new one, or none for now. */
async function channelOf(deps: OnboardDeps, planned: SetupPlan["house"], outcome: Outcome): Promise<PlannedChannel | undefined> {
  const { terminal: t, config } = deps;
  const house = planned.name;
  // The first channel this build reads (of a workspace there is): one it cannot is shown as it is and never kept or
  // changed here. Its id is bound as it is shown: replaced or changed meanwhile (another run, the admin), its new token
  // is never saved to it, nor to what took its chat; the choice is shown again (and checked again as it is written).
  const shownFrom = await config.load();
  const there = planned.kept ? findHouse(shownFrom, house) : undefined;
  const at = there ? there.channels.findIndex((channel) => !channel.unavailable) : -1;
  const present = at < 0 ? undefined : there!.channels[at];
  const id = at < 0 ? undefined : config.channelRef(shownFrom, house, at);
  if (present && id) {
    const shown = await channelName(deps, house, present);
    const label = CHANNELS.find((each) => each.kind === present.kind)?.label ?? shownKind(present.kind);
    const telegram = present.kind.startsWith("telegram");
    const keep = await choose(t, `'${house}' talks through ${shown}.`, [
      { value: "keep", label: "Keep it" },
      ...(telegram ? [{ value: "replace", label: `Another Telegram bot in the same chat ${dim("— a new token; owners and bots stay")}` }] : []),
      { value: "add", label: "Connect another channel too" },
    ]);
    if (keep === "keep") {
      outcome.kept.push(shown);
      return { how: "keep", label, kind: present.kind, chat: present.chat, ...(telegram ? { bot: shown } : {}), shown: JSON.stringify(present) };
    }
    if (keep === "replace") {
      guide(t, CHANNELS.find((each) => each.kind === present.kind)?.steps.slice(0, -1) ?? []);
      // Its id as read before the token is checked, and saved under the config's lock by it: a token saved meanwhile
      // (another run, the admin) makes it stale, and this one is refused and asked again, never written over that one.
      const checked = await until(t, () => t.secret("New bot token (hidden): "), async (token): Promise<{ token: string; bot: string } | StaleChannel> => {
        try {
          const read = await config.load();
          config.findChannel(read, house, id); // still the one shown
          const { bot: name } = await deps.checkBot(token, read, house, present.kind, present.chat);
          return { token, bot: name };
        } catch (error) {
          if (error instanceof StaleChannel) return error;
          throw error;
        }
      });
      if (checked instanceof StaleChannel) {
        t.say(yellow(`  The channels of '${house}' changed meanwhile: choose again.`));
        return channelOf(deps, planned, outcome);
      }
      t.say(`${green("✓")} ${checked.bot}. ${dim("Send it a message once, so it can write to you.")}`);
      t.say();
      outcome.added.push(checked.bot);
      return { how: "replace", label, kind: present.kind, chat: present.chat, bot: checked.bot, token: checked.token, shown: JSON.stringify(present) };
    }
  }
  const kind = await choose(t, "Where will you talk to your bots?", [
    ...CHANNELS.map((each) => ({ value: each.kind as string, label: option(each.label, each.description, [...(each.recommended ? ["recommended"] : []), ...(each.beta ? ["beta"] : [])]) })),
    { value: "", label: `Skip for now ${dim("— add a channel later in the admin")}` },
  ]);
  if (!kind) return undefined;
  const chosen = CHANNELS.find((each) => each.kind === kind)!;
  t.say(bold(chosen.label));
  guide(t, chosen.steps);
  // plugin-ids: house onboard offers Slack's DM from setup's catalog (core/onboarding.ts) until plugins bring their own setup (step 5)
  return chosen.kind === "slack-private" ? slack(deps, house, chosen, outcome) : telegram(deps, house, chosen, outcome);
}

/**
 * A Telegram channel: its bot, then its owner (the first to write to the bot in private) and, for a group, the
 * group the bot is in, both found by watching the bot, the group checked until it has what it needs. A bot
 * Household runs already is not watched (its updates are the daemon's): the ids are asked for instead.
 */
async function telegram(deps: OnboardDeps, house: string, chosen: ChannelOption, outcome: Outcome): Promise<PlannedChannel> {
  const { terminal: t, config } = deps;
  const { token, bot } = await until(t, () => t.secret("Bot token (hidden): "), async (value) => ({ token: value, ...(await deps.checkBot(value, await config.load(), house, chosen.kind)) }));
  t.say(`${green("✓")} ${bot}.`);
  // plugin-ids: house onboard offers Telegram's kinds from setup's catalog (core/onboarding.ts) until plugins bring their own setup (step 5)
  const needsGroup = chosen.kind === "telegram-group";
  const identity = token.split(":")[0];
  const running = (await config.load()).houses.some((each) => each.channels.some((channel) => !channel.unavailable && (channel as { token?: string }).token?.split(":")[0] === identity));
  let contact: Contact | undefined;
  let group: FoundGroup | undefined;
  let listen: string | undefined;
  if (running) {
    t.say(dim(`Household already runs ${bot}, so it cannot watch it here.`));
  } else {
    const groupHow = `Add ${bot} to your group as an admin (Manage topics, Delete messages); if it is in the group already, send ${bold(`/start@${bot.slice(1)}`)} there.`;
    t.say(`Now open ${bold(`https://t.me/${bot.slice(1)}`)} and send the bot any message in a private chat (Start works): you become the workspace's owner.`);
    if (needsGroup) t.say(`Household finds the group by itself: ${groupHow}`);
    const said = new Set<string>();
    const stop = new AbortController();
    const watching = deps.watch(token, {
      group: needsGroup, house, kind: chosen.kind,
      signal: stop.signal,
      onListen: (found) => { listen = found; },
      // Whoever writes to the bot first, under any name they like: shown with its controls as their codes.
      onContact: (found) => { contact = found; t.say(`${green("✓")} message from ${inline(found.name)}${found.username ? ` (@${inline(found.username)})` : ""}`); },
      onGroup: (found) => {
        group = found;
        const text = found.problems.length ? `${yellow("!")} group ${inline(found.title)} still needs: ${inline(found.problems.join("; "))}` : `${green("✓")} group ${inline(found.title)}`;
        if (!said.has(text)) { said.add(text); t.say(text); }
      },
    }).catch((error) => { t.say(yellow(`  could not watch the bot (${inline((error as Error).message)})`)); return "timeout" as const; })
      .finally(() => stop.abort());
    // While it waits (up to 3 minutes), Enter says again what it is waiting for; the watch's end takes the question back.
    const left = () => [
      ...(contact ? [] : [`your private message to ${bot}: open ${bold(`https://t.me/${bot.slice(1)}`)} and send it anything (Start works)`]),
      ...(!needsGroup || (group && group.problems.length === 0) ? [] : group
        ? [`the group ${inline(group.title)}, which still needs: ${inline(group.problems.join("; "))}`]
        : [`the group: ${groupHow}`]),
    ];
    while (!stop.signal.aborted) {
      await t.ask(`${dim("Waiting up to 3 minutes…")}\n`, stop.signal);
      if (stop.signal.aborted) break;
      for (const each of left()) t.say(`Waiting for ${each}`);
    }
    await watching;
  }
  if (contact && !(await confirm(t, `Is ${inline(contact.name)} you?`))) contact = undefined;
  const id = contact?.id ?? await until(t, () => t.ask(`Your numeric Telegram id ${dim("(@userinfobot tells it)")}: `), (value) => {
    if (!TELEGRAM_USER_ID.test(value)) throw new Error("a number, like 123456789");
    return value;
  });
  let chat = id;
  if (needsGroup) {
    if (!group) {
      const typed = await until(t, () => t.ask(`Group id ${dim("(-100…: in Telegram Web, the part of the group's address after #)")}: `), (value) => {
        if (!TELEGRAM_GROUP_ID.test(value)) throw new Error("a negative number starting with -100, like -1001234567890");
        return value;
      });
      group = await deps.checkGroup(token, typed, house, chosen.kind);
    }
    // Asked again until the group has what it needs, or another group's id is typed; Ctrl-C leaves, with what is saved so far.
    while (group.problems.length) {
      t.say(`${yellow("!")} group ${inline(group.title)} still needs: ${inline(group.problems.join("; "))}`);
      const other = await until(t, () => t.ask(dim("Press Enter to check again, or type the group's id (-100…) ")), (value) => {
        if (value && !TELEGRAM_GROUP_ID.test(value)) throw new Error("a negative number starting with -100, like -1001234567890");
        return value;
      });
      group = await deps.checkGroup(token, other || group.id, house, chosen.kind);
    }
    t.say(`${green("✓")} group ${inline(group.title)} is ready.`);
    t.say();
    chat = group.id;
  }
  outcome.added.push(`${bot} with owner ${contact ? inline(contact.name) : id}`);
  // plugin-ids: house onboard offers Telegram's kinds from setup's catalog (core/onboarding.ts) until plugins bring their own setup (step 5)
  return { how: "bot", label: chosen.label, kind: chosen.kind, chat, bot, token, platform: "telegram", owner: id, group: needsGroup, ...(listen ? { listen } : {}) };
}

/** A Slack DM: the app's two tokens, then the owner's member ID, from which their DM with the app is found. */
async function slack(deps: OnboardDeps, house: string, chosen: ChannelOption, outcome: Outcome): Promise<PlannedChannel> {
  const { terminal: t, config } = deps;
  const token = await until(t, () => t.secret(`Bot token ${dim("(xoxb-…, hidden)")}: `), (value) => {
    if (!/^xoxb-[A-Za-z0-9-]{20,}$/.test(value)) throw new Error("paste the Bot User OAuth Token (xoxb-…)");
    return value;
  });
  const appToken = await until(t, () => t.secret(`App-level token ${dim("(xapp-…, hidden)")}: `), (value) => {
    if (!/^xapp-[A-Za-z0-9-]{20,}$/.test(value)) throw new Error("paste the app-level token (xapp-…)");
    return value;
  });
  t.say(bold("Your Slack account") + dim(" — it becomes the workspace's owner"));
  guide(t, SLACK_MEMBER_STEPS);
  const found = await until(t, () => t.ask("Member ID: "), async (member) => ({ member, ...(await deps.checkSlack({ token, appToken }, member, await config.load(), house, chosen.kind)) }));
  t.say(`${green("✓")} found your DM with the app.`);
  t.say();
  outcome.added.push(`Slack DM with owner ${found.owner}`);
  // plugin-ids: house onboard's Slack step (its owner on Slack's platform) until plugins bring their own setup (step 5)
  return { how: "member", label: chosen.label, kind: chosen.kind, chat: found.chat, tokens: { token, appToken }, platform: "slack", member: found.member, owner: found.owner, own: found.own };
}

// ── The bot ─────────────────────────────────────────────────────────────────────────────────────────────────

/** The house's bot: the one it has, or setup's own (DEFAULT_BOT) on the key chosen, sized within the budget left. */
async function botOf(deps: OnboardDeps, config: ConfigStore, house: string, provider: Provider, key: string, chat: string | undefined, outcome: Outcome): Promise<string> {
  const found = findHouse(await config.load(), house)!;
  const own = found.pets.filter((pet) => roleOf(pet) === "bot");
  if (own.length) {
    outcome.kept.push(`bots ${own.map((pet) => pet.name).join(", ")}`);
    return own[0]!.name;
  }
  const free = workspaceBudget(found).available;
  if (free.cpus < 1 || free.memoryMiB < 512) throw new HouseholdError(`'${house}' has no room for a bot (${free.cpus} vCPU, ${gib(free.memoryMiB)} free): raise its budget on its Resources page, then run house onboard again`);
  const pet = freeName(found.pets.map((each) => each.name), DEFAULT_BOT.name);
  const offered = deps.setup.providers.find((each) => each.id === provider);
  if (offered === undefined) throw new HouseholdError(`no harness of this Household runs keys of ${shownName(provider, "provider")}`);
  const agent = offered.harness;
  // Checked again as the bot is made: its harness runs bots now, asked afresh under the config's lock with the config
  // the bot is written into (`addPet`'s precondition): an off committed first counts.
  if (!offered.runnable || (deps.agents && !deps.agents.has(agent))) throw new HouseholdError(offHarnessWords(offered));
  const runnable = deps.runnable;
  await config.addPet(house, pet, { agent, key, title: DEFAULT_BOT.title, ...defaultBotSize(free), lifecycle: DEFAULT_LIFECYCLE }, chat ? [chat] : [], {
    precondition: async (locked) => (!runnable || (await runnable(agent, locked)) ? undefined : offHarnessWords(offered)),
  });
  outcome.added.push(`bot ${pet}`);
  return pet;
}

/** A choice of something that changed while the questions were asked: refused, nothing written over. */
const changedMeanwhile = (what: string) => new HouseholdError(`${what} changed while you were answering: nothing more was written; run house onboard again (it offers what there is now)`);

/**
 * What setup chose, written through `config` (the store bound to the daemon's lock): every choice resolved again by
 * name in the config as it is now, and refused when what was chosen changed meanwhile (a key or a workspace taken or
 * gone, the channel shown replaced); then the key, the workspace and its budget, the channel and its owner, the bot, and
 * setup's helpers on a new workspace, in that order.
 */
async function commitHere(deps: OnboardDeps, config: ConfigStore, plan: SetupPlan, outcome: Outcome): Promise<Committed> {
  const now = await config.load();
  const { key, house, channel } = plan;
  if (key.kept) {
    // The key chosen, by its name, as it was shown: one replaced or gone meanwhile is refused.
    if (JSON.stringify(now.keys.find((each) => each.name === key.name)) !== key.shown) throw changedMeanwhile(`key ${key.name}`);
  } else if (!key.typed) {
    if (!now.keys.some((each) => each.name === key.name)) throw changedMeanwhile(`key ${key.name}`);
  } else {
    if (now.keys.some((each) => each.name === key.name)) throw changedMeanwhile(`the key name ${key.name} (another key took it)`);
    await config.addKey(key.name, key.typed);
  }
  if (house.kept) {
    // The workspace chosen, by its name, as it was when it was chosen: one deleted and made again, or changed meanwhile
    // (another run, the admin), is refused, never written into.
    if (JSON.stringify(findHouse(now, house.name)) !== house.shown) throw changedMeanwhile(`workspace ${house.name}`);
  } else {
    if (findHouse(now, house.name)) throw changedMeanwhile(`the workspace name ${house.name} (a workspace took it)`);
    await ensureRunnable(deps, plan.provider);
    await config.createHouse(house.name);
    await config.setWorkspaceResources(house.name, { cpus: house.cpus, memoryMiB: house.memoryMiB });
  }
  const fields = deps.fields ?? (async (_config, _kind, given) => ({ own: given, also: [] as AlsoChannel[] }));
  if (channel && (channel.how === "keep" || channel.how === "replace")) {
    // The channel shown, by its chat and kind, in the workspace as it is now, and as it was shown (its token and all):
    // one replaced, changed or gone is refused, never written over.
    const read = await config.load();
    const at = findHouse(read, house.name)?.channels.findIndex((each) => !each.unavailable && each.kind === channel.kind && each.chat === channel.chat) ?? -1;
    if (at < 0 || JSON.stringify(findHouse(read, house.name)!.channels[at]) !== channel.shown) throw changedMeanwhile(`the channel of '${house.name}' in chat ${channel.chat}`);
    if (channel.how === "replace") {
      const { own, also } = await fields(config, channel.kind, { token: channel.token }, read, house.name, channel.chat);
      await config.updateChannel(house.name, config.channelRef(read, house.name, at), own, also);
    }
  } else if (channel) {
    const read = await config.load();
    const given = channel.how === "bot" ? { token: channel.token } : channel.own;
    const { own, also } = await fields(config, channel.kind, given, read, house.name);
    await config.addChannel(house.name, { kind: channel.kind, ...own, chat: channel.chat }, also, { platform: channel.platform, id: channel.owner });
  }
  const pet = await botOf(deps, config, house.name, plan.provider, key.name, channel?.chat, outcome);
  if (!house.kept) {
    // Setup's helpers on (scouts going on seed the workspace's General scout).
    const made = findHouse(await config.load(), house.name)!;
    await config.setHouseFeatures(house.name, { features: { ...houseFeatures(made), ...SETUP_FEATURES }, preview: previewSettings(made) });
  }
  return { pet, created: !house.kept };
}

/**
 * What a running Household is asked for `plan`: its own setup (`POST /api/onboarding/setup`, the admin's: the key, the
 * workspace, the channel and its owner, the bot, in one go, taken back whole if a step fails), once; or, when setup
 * there can't do what was chosen, the words to refuse it with (`EditPlan.daemon`).
 */
export function setupThroughDaemon(plan: SetupPlan): ((send: (call: { method: "POST"; path: string; body: unknown }) => Promise<unknown>) => Promise<Committed>) | string {
  const elsewhere = "finish it in the admin (house dashboard), where what there is can be kept, or stop Household and run house onboard again";
  if (plan.house.kept) return `Household is running: its setup makes a new workspace, and you chose to keep '${plan.house.name}': ${elsewhere}`;
  if (plan.channel && (plan.channel.how === "keep" || plan.channel.how === "replace")) return `Household is running: its setup adds a new channel, and you chose to keep or change one there is: ${elsewhere}`;
  if (plan.channel?.how === "bot" && plan.channel.listen === undefined) return `Household is running and was not watching ${plan.channel.bot} for this setup, so it can't take the bot over from here: ${elsewhere}`;
  const { key, house, channel } = plan;
  const body = {
    key: key.kept || !key.typed ? key.name : { name: key.name, ...key.typed },
    workspace: { name: house.name, cpus: house.cpus, memoryMiB: house.memoryMiB },
    // plugin-ids: house onboard hands Telegram's and Slack's channel steps to the running Household's setup until plugins bring their own setup (step 5)
    channel: channel?.how === "bot" ? { [channel.platform]: { listen: channel.listen!, owner: channel.owner, ...(channel.group ? { chat: channel.chat } : {}) } }
      : channel?.how === "member" ? { [channel.platform]: { ...channel.tokens, member: channel.member } } : null,
  };
  return async (send) => {
    const answer = await send({ method: "POST", path: "/api/onboarding/setup", body }) as { house?: { pets?: { name: string }[] } };
    return { pet: answer.house?.pets?.[0]?.name ?? DEFAULT_BOT.name, created: true };
  };
}

/** Refuses, in words, when the harness of `provider`'s keys runs no bots now, as asked afresh (`OnboardDeps.runnable`). */
async function ensureRunnable(deps: OnboardDeps, provider: Provider): Promise<void> {
  const offered = deps.setup.providers.find((each) => each.id === provider);
  if (offered && deps.runnable && !(await deps.runnable(offered.harness))) throw new HouseholdError(offHarnessWords(offered));
}

/**
 * Whether a harness runs bots now, read afresh at each ask: with the daemon running, its live registry (`/api/me`'s
 * harnesses: a plugin off or failed there runs none); otherwise household.yaml read again and the bundled plugins it
 * wants on described (`describedHarnesses`).
 */
export function runnableNow(given: { daemonUp(): Promise<boolean>; liveHarnesses(): Promise<readonly string[]>; sections(): Promise<Readonly<Record<string, unknown>> | undefined>; bundled?: readonly BundledPlugin[] }): (name: string, locked?: Household) => Promise<boolean> {
  return async (name, locked) => {
    const bundled = given.bundled ?? bundledPlugins();
    // `locked`: the config an edit is about to write, read under its lock; its plugins' sections are the ones that count.
    const sections = locked ? locked.plugins : await given.sections();
    if (await given.daemonUp()) return (await given.liveHarnesses()).includes(name) && harnessWantedIn(sections, name, bundled);
    return describedHarnesses(await readBundled(sections, bundled), bundled).has(name);
  };
}

function freeName(taken: string[], base: string): string {
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) if (!taken.includes(`${base}-${n}`)) return `${base}-${n}`;
}
