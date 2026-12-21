import { z } from "zod";
import { profileOf, roleOf } from "../core/agent-profile";
import type { PostRef } from "../core/channel";
import { petPlaceKey } from "../core/channels";
import type { ChatAgentsView, ChatChannelView, ChatChannelsView, ChatEntryView, ChatPageView } from "../core/chat-view";
import { HouseholdError } from "../core/errors";
import { petTitle, type House } from "../core/household";
import { parseId } from "../core/ids";
import type { ChatRecord } from "../core/message";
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
export interface EndedRun { name: string; title: string; parent: string }

export interface ChatRoutesDeps {
  chat: Pick<Chat, "chatAgents" | "hostWrite" | "hostPress" | "hostLive" | "liveCard" | "trustOf" | "builtinChannel" | "homeIsBuiltin">;
  records: Pick<ChatRecords, "botRecords"> & Pick<ChatIds, "channelId"> & { readonly incarnations: Pick<IncarnationStore, "current" | "historyFloor"> };
  /** The workspace as applied now; undefined for one the daemon does not have. */
  house(name: string): House | undefined;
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

async function bodyOf<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try { raw = await request.json(); } catch { throw new HouseholdError("the body must be JSON"); }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new HouseholdError(parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; "));
  return parsed.data;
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
    const house = decodeURIComponent(match[1]!);
    if (!deps.house(house)) throw new NotFoundError(`unknown workspace '${house}'`);
    const web = deps.chat.builtinChannel(house);
    if (!web) throw new NotFoundError(`workspace '${house}' has no web chat`);
    if (match[2] === undefined) return json(agentsView(house));
    const name = decodeURIComponent(match[2]);
    const live = deps.chat.chatAgents(house).find((pet) => pet.name === name);
    const ended = live ? undefined : deps.endedRuns(house).find((run) => run.name === name);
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
      liveCard: (ref) => deps.chat.liveCard(house, ref),
      stateKey: deps.stateKey,
    };
    const masker = () => chatMasker(deps.secrets(house));
    const area = match[3];
    if (area === undefined) {
      const view: ChatChannelsView = { name, title: live ? petTitle(live) : ended!.title, incarnation, channels: [channel] };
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
      const mask = masker();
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
      const body = await bodyOf(request, writeBody);
      if (body.channel !== undefined && body.channel !== web.id) return json({ error: "only the web chat takes your words here" }, 403);
      if (body.incarnation !== incarnation) return json({ error: `${name} was replaced since this chat was opened: reload it` }, 409);
      const sent = await deps.chat.hostWrite(house, name, body.text);
      return json(sent.withheld ? { withheld: true } : sent.id ? { id: sent.id } : { rejected: true });
    }
    const body = await bodyOf(request, pressBody);
    if ("status" in body) {
      const status = deps.chat.hostLive(house, name)?.status;
      if (!status || status.ref !== body.status || status.view.state !== "working" || !status.view.stop) return json({ error: "that turn is over: nothing to stop" }, 409);
      const answer = await deps.chat.hostPress(house, name, status.ref, 0, status.view.stop);
      return json(typeof answer === "string" ? { answer } : {});
    }
    const record = ownRecord(house, name, web.id, floor, body.message);
    if (!record) throw new NotFoundError(`no message ${body.message} in ${name}'s chat`);
    const press = pressable(record, ctx);
    const entry = (): ChatEntryView => masker().entry(entryOf(record, ctx));
    if (!press || press.state !== body.state) return json({ error: "this changed since you saw it: here it is now", entry: entry() }, 409);
    const label = press.rows.flat()[body.index];
    if (label === undefined) throw new HouseholdError(`there is no button ${body.index} on ${body.message}`);
    const answer = await deps.chat.hostPress(house, name, record.ref as PostRef, body.index, label);
    return json(typeof answer === "string" ? { answer } : {});
  });

  /** The workspace's agents in the web chat now, and its scout runs that ended (readable). */
  function agentsView(house: string): ChatAgentsView {
    const agents = deps.chat.chatAgents(house).map((pet) => {
      const role = roleOf(pet), parent = profileOf(pet).parent;
      return { name: pet.name, title: petTitle(pet), role, ...(role !== "bot" && parent !== undefined ? { parent } : {}), incarnation: deps.records.incarnations.current(house, pet.name)?.id ?? null };
    });
    const ended = deps.endedRuns(house).filter((run) => !agents.some((agent) => agent.name === run.name))
      .map((run) => ({ name: run.name, title: run.title, role: "scout" as const, parent: run.parent, incarnation: null, ended: true as const }));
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
