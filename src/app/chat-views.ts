import { createHmac } from "node:crypto";
import { RENDER_CAP, showsInFull } from "../core/card";
import type { Choices, PostRef, SenderRef } from "../core/channel";
import type { ChatAuthor, ChatBody, ChatEntryView } from "../core/chat-view";
import type { Trust } from "../core/header";
import type { ChatRecord } from "../core/message";
import { richNodes } from "../core/rich-text";
import type { LiveCard } from "./chat";

/** How long an entry's text may be and still be rendered (Markdown in the browser, Household's HTML here); past it, plain. */
export { RENDER_CAP };

/** The web chat's owner, as its channel refers to them (`WebChannel`): their own lines are the owner's. */
const WEB_OWNER_REF = "web.owner";

/** What an entry of one bot's conversation in one channel is built with: who and where, and Household's live state. */
export interface ChatViewContext {
  house: string;
  /** Whose conversation it is. */
  pet: string;
  /** Household's id of the channel shown. */
  channel: string;
  /** The channel is a built-in one (the web chat): a bot's words there are Markdown, its owner's lines the owner's. */
  builtin: boolean;
  /** The pet's own place in that channel (its key): an entry elsewhere in it is in a shared place. */
  ownPlace: string;
  /** A bot's title (by name), as people see it. */
  title(name: string): string;
  /** How far a sender (by the channel's ref) is trusted now, through this channel. */
  trust(ref: SenderRef): Trust;
  /** A card of Household's that a press still moves, as it shows now. */
  liveCard(ref: PostRef): LiveCard | undefined;
  /** The press token over what a card shows (`pressState`). */
  stateKey: Uint8Array;
}

/**
 * A press's token (D4): over the workspace, the channel, the message and exactly what it shows now (its buttons, the
 * note under them, its text, all raw), keyed by the daemon's `stateKey` made at its start. Any change of what shows, a
 * forged token or another daemon's makes it another token: a press is taken only on the card the person saw.
 */
export function pressState(key: Uint8Array, parts: { house: string; channel: string; id: string; rows: Choices; note?: string; text: string }): string {
  return createHmac("sha256", key).update(JSON.stringify([parts.house, parts.channel, parts.id, parts.rows, parts.note ?? null, parts.text])).digest("base64url").slice(0, 32);
}

/**
 * What a press on a record would take: its buttons now and their token; undefined when nothing on it may be pressed.
 * A card of Household's that does not show in full here (`TOO_LONG` in its place) takes no press (D-50): its buttons
 * would approve what the owner cannot see.
 */
export function pressable(record: ChatRecord, ctx: ChatViewContext): { rows: Choices; note?: string; text: string; state: string } | undefined {
  // Household's card that this run follows: its live buttons. A bot's reply: its buttons until one was pressed.
  const live = record.sender.kind === "household" ? ctx.liveCard(record.ref as PostRef) : undefined;
  if (live && !(showsInFull(live.text) && showsInFull(record.look?.text ?? record.text ?? record.excerpt))) return undefined;
  const shown = live ?? (record.sender.kind === "pet" && record.outgoing?.buttons && !record.resolved
    ? { rows: record.outgoing.buttons, text: record.text ?? record.excerpt } : undefined);
  if (!shown || shown.rows.length === 0) return undefined;
  return { ...shown, state: pressState(ctx.stateKey, { house: ctx.house, channel: ctx.channel, id: record.id, ...shown }) };
}

/** Who a record is from, as the chat shows it: names and trust only, never a channel's ids. */
function authorOf(record: ChatRecord, ctx: ChatViewContext): ChatAuthor {
  const { sender, look } = record;
  switch (sender.kind) {
    case "person":
      if (ctx.builtin && sender.ref === WEB_OWNER_REF) return { kind: "owner" };
      return { kind: "person", name: sender.name, trust: sender.ref ? ctx.trust(sender.ref as SenderRef) : "guest" };
    case "pet": return { kind: "bot", name: sender.name, title: ctx.title(sender.name) };
    case "household":
      switch (look?.kind) {
        case "notice": return { kind: "household", as: "notice" };
        case "card": return { kind: "household", as: "card" };
        case "peer": return { kind: "quoted", source: "peer", name: "Bots" };
        // plugin-ids: a chat record's look (an inbox's post), Household's, not the plugin `inbox`
        case "inbox": {
          const title = record.facts?.shown?.inboxTitle;
          return { kind: "quoted", source: "inbox", name: typeof title === "string" ? title : "Inbox" };
        }
        case "relay": return { kind: "quoted", source: "relay", name: "Household passed on" };
        default: return { kind: "household", as: "earlier" }; // recorded before W1: no kind
      }
  }
}

/** What Household's own notice or card too long to render shows instead: never its text as plain Household text. */
export const TOO_LONG = "Too long to show here.";

/**
 * A record's body: a bot's words in the web chat as Markdown, Household's own HTML parsed, anything else plain. Past
 * the render cap, Household's own words are one line of its own (`TOO_LONG`): its text as plain would show a bot's
 * words it quotes as Household's; anyone else's is plain, under their own name.
 */
function bodyOf(record: ChatRecord, ctx: ChatViewContext): ChatBody {
  const text = record.look?.text ?? record.text ?? record.excerpt;
  const own = record.sender.kind === "household" && (record.look?.kind === "notice" || record.look?.kind === "card" || record.look?.kind === undefined);
  if (text.length > RENDER_CAP) return own ? { markup: "nodes", nodes: [{ t: "p", c: [{ t: "text", v: TOO_LONG }] }] } : { markup: "plain", text };
  if (record.sender.kind === "pet" && ctx.builtin && record.outgoing) return { markup: "markdown", text };
  if (record.sender.kind === "household" && record.look?.format === "html") return { markup: "nodes", nodes: richNodes(text) };
  // Household's own plain notices and cards: a `code` span is drawn as code, never its backticks (split by the masker,
  // after masking: `chatMasker`).
  if (own && record.look?.kind !== undefined) return { markup: "plain", text, code: true };
  return { markup: "plain", text };
}

/**
 * A record as the chat shows it, raw (the routes mask it, `chatMasker`): its author, its body, its buttons with
 * whether a press takes them (and the token one must carry), what they gave way to, its link and reaction.
 */
export function entryOf(record: ChatRecord, ctx: ChatViewContext): ChatEntryView {
  const { look } = record;
  const press = pressable(record, ctx);
  const rows = press?.rows ?? (record.sender.kind === "pet" ? record.outgoing?.buttons : look?.choices);
  const note = press ? press.note : look?.note;
  return {
    id: record.id,
    at: record.at,
    from: authorOf(record, ctx),
    ...(record.relayed ? { relayed: true as const } : {}),
    place: record.place === ctx.ownPlace ? "own" : "shared",
    body: bodyOf(record, ctx),
    ...(rows && rows.length > 0 ? { buttons: { rows, ...(note !== undefined ? { note } : {}), state: press?.state ?? "", pressable: press !== undefined } } : {}),
    ...(look?.outcome !== undefined ? { outcome: look.outcome } : {}),
    ...(look?.link ? { link: look.link } : {}),
    ...(look?.reaction !== undefined ? { reaction: look.reaction } : {}),
  };
}
