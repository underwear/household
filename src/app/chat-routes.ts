import { z } from "zod";
import { DEFAULT_PET_EMOJI } from "../core/emoji";
import { profileOf, roleOf } from "../core/agent-profile";
import type { PostRef } from "../core/channel";
import { petPlaceKey } from "../core/channels";
import type { ChatAgentsView, ChatChannelView, ChatChannelsView, ChatEntryView, ChatPageView } from "../core/chat-view";
import { HouseholdError } from "../core/errors";
import { petTitle, type House } from "../core/household";
import { parseId } from "../core/ids";
import type { ChatRecord } from "../core/message";
import type { ScoutRun } from "../core/scouts";
import { NotFoundError } from "../infra/config-store";
import type { IncarnationStore } from "../infra/incarnation-store";
import type { ChatIds, ChatRecords } from "../infra/sqlite-store";
import type { Chat } from "./chat";
import { chatMasker } from "./chat-mask";
import { entryOf, pressable, type ChatViewContext } from "./chat-views";
import { tabled, type RouteEntry } from "./route-table";

/** Every request this router answers (`tabled`: nothing else reaches it). */
export const CHAT_ROUTES: readonly RouteEntry[] = [
  { method: "GET", pattern: /^\/api\/houses\/[^/]+\/chat$/ },
  { method: "GET", pattern: /^\/api\/houses\/[^/]+\/pets\/[^/]+\/chat$/ },
  { method: "GET", pattern: /^\/api\/houses\/[^/]+\/pets\/[^/]+\/chat\/messages$/ },
  { method: "POST", pattern: /^\/api\/houses\/[^/]+\/pets\/[^/]+\/chat\/messages$/ },
  { method: "POST", pattern: /^\/api\/houses\/[^/]+\/pets\/[^/]+\/chat\/press$/ },
];

/** A page of the chat: this many entries unless asked, at most `MAX_PAGE`. */
export const CHAT_PAGE = 50;
export const MAX_PAGE = 200;
/** The longest message the chat takes from its owner (a bot's reply may be no longer). */
const MAX_TEXT = 32768;

/** A scout run that has ended: its web chat stays readable, never writable. */
export interface EndedRun { name: string; title: string; emoji: string; parent: string }

/** A workspace's scout runs that ended, as the web chat names them: each by its title and number, under the bot that called it. */
export function endedRunsOf(runs: readonly Pick<ScoutRun, "id" | "status" | "scout" | "number" | "parent" | "definition">[]): EndedRun[] {
  return runs.filter((run) => ["done", "failed", "cancelled"].includes(run.status))
    .map((run) => ({ name: run.id, title: `${run.definition.title ?? run.scout}${run.number ? ` #${run.number}` : ""}`, emoji: run.definition.emoji ?? "🧭", parent: run.parent }));
}

export interface ChatRoutesDeps {
  chat: Pick<Chat, "chatAgents" | "hostWrite" | "hostPress" | "hostLive" | "liveCard" | "trustOf" | "builtinChannel" | "homeIsBuiltin">;
  records: Pick<ChatRecords, "botRecords"> & Pick<ChatIds, "channelId"> & { readonly incarnations: Pick<IncarnationStore, "current" | "historyFloor"> };
  /** The workspace as applied now; undefined for one the daemon does not have. */
  house(name: string): House | undefined;
  /**
   * Why the workspace is paused, if it is: its web chat is open still (`Chat` follows it with that alone), its history
   * readable, and what is written there kept for its bots until it runs again. Said on what is shown and sent.
   */
  paused?(house: string): string | undefined;
  /** The workspace's scout runs that have ended. */
  endedRuns(house: string): EndedRun[];
  /** The values the chat masks, now (`chatSecrets`: the workspace's, its scouts', live tokens). */
  secrets(house: string): Iterable<string>;
  /** The daemon's press key, made at its start (`pressState`). */
  stateKey: Uint8Array;
}

const pressBody = z.union([
  z.strictObject({ message: z.string(), index: z.number().int().min(0).max(63), state: z.string().max(64) }),
  z.strictObject({ status: z.string().max(200) }),
]);
const writeBody = z.strictObject({ text: z.string().min(1, "the text is empty").max(MAX_TEXT), incarnation: z.string().nullable(), channel: z.string().optional() });

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } });

async function jsonOf(request: Request): Promise<unknown> {
  try { return await request.json(); } catch { throw new HouseholdError("the body must be JSON"); }
}

function parsed<T>(raw: unknown, schema: z.ZodType<T>): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new HouseholdError(result.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; "));
  return result.data;
}

/** A path's part decoded; a malformed one (a lone `%`) is the client's mistake, a 400, never a failure of the daemon's. */
function decoded(part: string): string {
  try { return decodeURIComponent(part); } catch { throw new HouseholdError("the address is not valid: a % that is no escape"); }
}

/**
 * The web chat's API (design §7): the workspace's agents, one agent's channels, a page of its conversation, the owner's
 * words to it and presses on what it shows. Sender, place and channel are never a body's: every write is the owner's
 * through the agent's own place of the web chat (`Chat.hostWrite`, `Chat.hostPress`). What is shown is masked
 * (`chatMasker`) and starts at the agent's history floor; a write names the incarnation it was written to (409 when
 * the name has another now), and a press carries the token of what it was pressed on (409, with the entry as it
 * shows now, when that changed).
 */
export function chatRoutes(deps: ChatRoutesDeps) {
  return tabled(CHAT_ROUTES, async (request) => {
    const url = new URL(request.url);
    const match = /^\/api\/houses\/([^/]+)(?:\/pets\/([^/]+))?\/chat(?:\/(messages|press))?$/.exec(url.pathname);
    if (!match) return undefined;
    // A body is read before anything is checked against the daemon's state: no wait comes between a check and its use.
    const body = request.method === "POST" ? await jsonOf(request) : undefined;
    const house = decoded(match[1]!);
    if (!deps.house(house)) throw new NotFoundError(`unknown workspace '${house}'`);
    const web = deps.chat.builtinChannel(house);
    if (!web) throw new NotFoundError(`workspace '${house}' has no web chat`);
    const mask = chatMasker(deps.secrets(house));
    const reason = deps.paused?.(house);
    const paused = reason === undefined ? {} : { paused: reason };
    if (match[2] === undefined) return json({ ...agentsView(house, mask.text), ...paused });
    const name = decoded(match[2]);
    // A run that has ended is read-only at once, still placed or not (its place goes at the next reconciliation); but
    // a bot or sideworker under its name since is that name's now.
    const placed = deps.chat.chatAgents(house).find((pet) => pet.name === name);
    const ended = endedUnder(house, name, placed);
    const live = ended ? undefined : placed;
    if (!live && !ended) throw new NotFoundError(`workspace '${house}' has no bot '${name}' in its web chat`);
    const incarnation = deps.records.incarnations.current(house, name)?.id ?? null;
    const channel: ChatChannelView = {
      channel: { id: web.id, kind: "web", name: web.name, platform: "web", builtin: true, open: true },
      writable: !!live,
      home: !!live && deps.chat.homeIsBuiltin(house, name),
    };
    const ctx: ChatViewContext = {
      house, pet: name, channel: web.id, builtin: true, ownPlace: petPlaceKey(name, web.key),
      title: (pet) => { const found = deps.house(house)?.pets.find((each) => each.name === pet) ?? deps.chat.chatAgents(house).find((each) => each.name === pet); return found ? petTitle(found) : pet; },
      trust: (ref) => deps.chat.trustOf(house, ref, web.id),
      liveCard: (ref) => deps.chat.liveCard(house, web.key, ref),
      stateKey: deps.stateKey,
    };
    const area = match[3];
    if (area === undefined) {
      const view: ChatChannelsView = { name, title: mask.text(live ? petTitle(live) : ended!.title), incarnation, channels: [channel], ...paused };
      return json(view);
    }
    // Where its history starts (`historyFloor`): undefined (only retired lives under the name) shows nothing.
    const floor = deps.records.incarnations.historyFloor(house, name);
    if (area === "messages" && request.method === "GET") {
      const asked = url.searchParams.get("channel");
      if (asked !== null && asked !== web.id) throw new NotFoundError(`no channel ${asked} for '${name}' here`);
      const limit = Number(url.searchParams.get("limit") ?? CHAT_PAGE);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) throw new HouseholdError(`limit must be a whole number from 1 to ${MAX_PAGE}`);
      const before = url.searchParams.get("before");
      const seq = before === null ? undefined : messageSeq(before);
      const page = floor === undefined ? { records: [], more: false } : deps.records.botRecords(house, name, web.id, { floor, limit, ...(seq === undefined ? {} : { before: seq }) });
      const shown = live ? deps.chat.hostLive(house, name) : undefined;
      const view: ChatPageView = {
        channel,
        entries: [...page.records].reverse().map((record) => mask.entry(entryOf(record, ctx))),
        more: page.more,
        ...(shown ? { live: mask.live({ ...(shown.status ? { status: { ref: shown.status.ref, view: shown.status.view } } : {}), typing: shown.typing }) } : {}),
      };
      return json(view);
    }
    if (!live) return json({ error: `${name} has ended: its chat can be read, not written to` }, 403);
    if (floor === undefined) return json({ error: `${name} is being removed: nothing more goes to it` }, 409);
    if (area === "messages") {
      const write = parsed(body, writeBody);
      if (write.channel !== undefined && write.channel !== web.id) return json({ error: "only the web chat takes your words here" }, 403);
      const replaced = { error: `${name} was replaced since this chat was opened: reload it` };
      if (write.incarnation !== incarnation) return json(replaced, 409);
      // Checked again as the channel takes it, with no wait between (`hostWrite`): never the bot that replaced it.
      const sent = await deps.chat.hostWrite(house, name, write.text, write.incarnation);
      switch (sent.outcome) {
        case "delivered": return json({ id: sent.id, ...paused });
        case "withheld": return json({ withheld: true });
        case "rejected": return json({ rejected: true });
        case "replaced": return json(replaced, 409);
        case "dropped": return json({ dropped: true });
      }
    }
    const press = parsed(body, pressBody);
    if ("status" in press) {
      const status = deps.chat.hostLive(house, name)?.status;
      if (!status || status.ref !== press.status || status.view.state !== "working" || !status.view.stop) return json({ error: "that turn is over: nothing to stop" }, 409);
      const answer = await deps.chat.hostPress(house, name, status.ref, 0, status.view.stop);
      return json(typeof answer === "string" ? { answer } : {});
    }
    const record = ownRecord(house, name, web.id, floor, press.message);
    if (!record) throw new NotFoundError(`no message ${press.message} in ${name}'s chat`);
    const now = pressable(record, ctx);
    const entry = (): ChatEntryView => mask.entry(entryOf(record, ctx));
    if (!now || now.state !== press.state) return json({ error: "this changed since you saw it: here it is now", entry: entry() }, 409);
    const label = now.rows.flat()[press.index];
    if (label === undefined) throw new HouseholdError(`there is no button ${press.index} on ${press.message}`);
    const answer = await deps.chat.hostPress(house, name, record.ref as PostRef, press.index, label);
    return json(typeof answer === "string" ? { answer } : {});
  });

  /** The ended scout run `name` is, when the name is still that run's (placed as a scout, or not placed at all). */
  function endedUnder(house: string, name: string, placed: { scout?: unknown } | undefined): EndedRun | undefined {
    const run = deps.endedRuns(house).find((each) => each.name === name);
    return run && (!placed || roleOf(placed) === "scout") ? run : undefined;
  }

  /** The workspace's agents in the web chat now, and its scout runs that ended (readable). */
  function agentsView(house: string, text: (value: string) => string): ChatAgentsView {
    const placed = deps.chat.chatAgents(house);
    const endedRuns = deps.endedRuns(house).filter((run) => endedUnder(house, run.name, placed.find((pet) => pet.name === run.name)));
    const agents = placed.filter((pet) => !endedRuns.some((run) => run.name === pet.name)).map((pet) => {
      const role = roleOf(pet), { parent } = profileOf(pet);
      return { name: pet.name, title: text(petTitle(pet)), emoji: text(pet.emoji ?? DEFAULT_PET_EMOJI), role, ...(parent !== undefined ? { parent } : {}), incarnation: deps.records.incarnations.current(house, pet.name)?.id ?? null };
    });
    // Listed only when its thread opened here: it has history in the web chat (its card is the first of it). A run that
    // ended before its thread opened (Run refused, its image or VM never made) has nothing to read; one whose thread
    // opened before a later failure stays readable.
    const web = deps.chat.builtinChannel(house);
    const opened = (name: string) => {
      const floor = deps.records.incarnations.historyFloor(house, name);
      return !!web && floor !== undefined && deps.records.botRecords(house, name, web.id, { floor, limit: 1 }).records.length > 0;
    };
    const ended = endedRuns.filter((run) => opened(run.name)).map((run) => ({ name: run.name, title: text(run.title), emoji: text(run.emoji), role: "scout" as const, parent: run.parent, incarnation: null, ended: true as const }));
    return { agents: [...agents, ...ended] };
  }

  /** Message `id` of the agent's conversation in the web chat, past its floor (what its page shows); none else. */
  function ownRecord(house: string, pet: string, channel: string, floor: number, id: string): ChatRecord | undefined {
    const seq = messageSeq(id);
    const [found] = deps.records.botRecords(house, pet, channel, { floor, before: seq + 1, limit: 1 }).records;
    return found?.id === id ? found : undefined;
  }
}

/** A message's number in its channel (`m42`: 42); a 400 for anything else. */
function messageSeq(id: string): number {
  const parsed = parseId(id);
  if (parsed?.kind !== "message") throw new HouseholdError(`${id} is not a message id (m<n>)`);
  return parsed.seq;
}
