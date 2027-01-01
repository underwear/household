import { createHash, randomUUID } from "node:crypto";
import { HouseholdError } from "../core/errors";
import { approvalCard, asSentence, clockTime, oneLine, type ApprovalFact, type ApprovalPreview, type ApprovalResult } from "../core/approvals";
import { html } from "../core/card";
import { cardDeliveryWords, type AdoptedPost, type ApprovalBlob, type ApprovalExecutor, type ApprovalOperationDescriptor, type ApprovalPin, type CardDelivery, type StoredCard } from "../core/approval-records";
import { ApprovalService, decidedWhere, NOT_WORKING, waitingLine, type ApprovalEnd, type CardAskable, type CardAttempt, type DecisionBy, type DecisionResult, type InRunExecutor } from "./approvals";
import type { PetIdentity } from "../infra/agent-api";
import { APPROVAL_STATES, ASKED_CHANGE, ASKED_EMAIL, askedFor, basisOf, connectionRemovedDetail, type ApprovalState } from "../core/approval-records";
import { ApprovalLocked, basisPreview, type ApprovalStore, type StoredApproval } from "../infra/approval-store";
import { ApprovalBlobStore } from "../infra/approval-blob-store";
import type { Admission, OwnerCard, PostedCard } from "./chat";
import type { CallerGate } from "./revocations";
import { MAIL_OPERATIONS } from "../infra/mail/operations";
import { WHATSAPP_OPERATIONS } from "../infra/whatsapp/operations";

/** The connector kinds core runs itself, until each moves into a plugin (p4-design.md §3.10). */
export type CoreConnectorProvider = "mail" | "whatsapp";
/** A connector's kind: one of core's, or a plugin's (`provides.connectors`). */
export type ConnectorProvider = string;
export interface ConnectorWriteView {
  id: string; provider: ConnectorProvider; connection: string; account: string; operation: string;
  params: unknown; state: "pending" | "executing" | "succeeded" | "denied" | "cancelled" | "unknown";
  expiresAt: string; detail?: string;
  /** How the owner's card shows it: its connector's words (a message to someone, or a change), from the reviewed parameters. */
  preview?: ApprovalPreview;
  /** The connector's name for the owner (from its own module), for a card its preview does not cover. */
  label?: string;
  /** The owner approved it: what happens after is its result, not its answer. */
  approved?: true;
  /** Household stopped (or restarted) before it ran: nothing was done, and its card says Household restarted. */
  restarted?: true;
  /** Decided elsewhere than on its card: its card's end says where. */
  decidedIn?: "admin" | "cli";
  /** What the owner should know of it once made, after its outcome on its card («its copy in Sent is not confirmed»). */
  note?: string;
  /** Cancelled for a cause of its own (its connection disconnected: `ApprovalService.cancelFor`): what its card says. */
  cause?: string;
  /**
   * Waiting with no card confirmed up in the owner's chat (`CardDelivery`), the bot's status only: and `hint`, what the
   * bot should tell the owner, and how its card is resent. Its decision is apart from it: it still waits.
   */
  card?: BotCardDelivery;
}
/**
 * A card not delivered as a bot's status says it: its state and class only (never its messenger's words, `detail`),
 * when it is tried again or may be resent, and what to do about it (`hint`, built from those alone).
 */
export type BotCardDelivery = Omit<CardDelivery, "detail"> & { hint: string };

/**
 * What a bot is told of a card not delivered: that, its class, and what can be done: the owner decides it under
 * Approvals in the web admin (or `house approvals`); its card resent now (by the owner, or the bot asking again with
 * the same clientRequestId: `again`), from a time, or not at all. Neither runs it, nor runs it twice.
 */
export function botCardHint(card: CardDelivery, again = "call the same write again with the same clientRequestId"): BotCardDelivery {
  const { detail: _detail, ...safe } = card;
  const resend = card.resendable ? ` The owner can resend its card from there, and so can you: ${again} (it is never carried out twice).`
    : card.resendAt !== undefined ? ` Its card can be resent from ${card.resendAt} (by the owner there, or by you: ${again}).`
    : "";
  const retry = card.retryAt !== undefined ? ` Household posts it again by itself at ${card.retryAt}.` : "";
  return { ...safe, hint: `${cardDeliveryWords(card)}. It still waits for the owner's decision and nothing was done. Tell the owner it is under Approvals in the web admin (or \`house approvals\`), where they can decide it.${retry}${resend}` };
}

/**
 * A change as this service works on it: its view, and what is kept with it. `incarnation`: the asking bot's
 * (`IncarnationStore`); none on records from before incarnations, until its bot is deleted. `key`: its request id's
 * hash (`approval_keys`); `fingerprint`: its request's hash, as today (the record's `requestHash`).
 */
interface Write extends ConnectorWriteView { house: string; pet: string; key: string; fingerprint: string; result?: unknown; incarnation?: string }
/** How many fresh cards a change gets after restarts, at most, and how long it must still wait for one to be posted. */
export const REPOSTS = { max: 3, leftMs: 2 * 60_000 } as const;
/** What a deleted bot's records from before incarnations are stamped with: no live incarnation is ever this. */
const RETIRED = "retired";
/**
 * What a card asking for a change takes its owner's press through (`decide`: the approvals' service, which claims it or
 * says why not), and where it says it is up (`posted`: kept with the record, to close it later).
 */
export interface ApprovalCardHooks {
  decide(answer: "approved" | "denied", by?: Pick<DecisionBy, "channel" | "person">): Promise<DecisionResult>;
  /** `tag`: the token the post carried (`tag`), which now knows its ref. */
  posted(card: Omit<StoredCard, "run" | "reposts">, tag?: string): void;
  /** A token for a post of its card about to be made there (`ApprovalService.cardTag`), kept with its record; none: the post goes without one. */
  tag?(where: { channel: string; place: string; split: boolean; number?: number }): string | undefined;
  /** Each post of its card, being made or failed (`ApprovalService.cardAttempt`): what its record shows until one is up. */
  delivery?(attempt: CardAttempt): void;
  /** A card it replaced had its words written (`ApprovalService.cardEnded`): never closed again after a restart. */
  closed?(ref: string): void;
  /** Whether a fresh card may be posted now (`ApprovalService.cardAskable`): none while it is decided, nor once it no longer waits. */
  askable?(): CardAskable;
}
/**
 * Where a card is asked again after a restart (`askAgain`): exactly where its last card was (`place`, of channel `channel`,
 * for life `life` of its bot); `adopt`: not posted, but a post a press named by its current tag taken as it.
 */
export interface AskAgainAt { place: string; life?: string; channel?: string; adopt?: AdoptedPost }

export interface ConnectorWriteApproval {
  /**
   * Its card, put to the owner. `hooks`: its presses go through the approvals' service (a card without them answers
   * as before: the service takes the answer it resolves to).
   */
  ask(caller: PetIdentity, write: ConnectorWriteView, signal: AbortSignal, at?: Admission, hooks?: ApprovalCardHooks): Promise<"approved" | "denied" | undefined>;
  /**
   * A fresh card for a change asked before a restart, at exactly the place its first card was (`place`), for the same
   * life of its bot; never anywhere else (undefined at once when it can't go there).
   */
  askAgain?(caller: PetIdentity, write: ConnectorWriteView, place: AskAgainAt, signal: AbortSignal, hooks: ApprovalCardHooks): Promise<"approved" | "denied" | undefined>;
  /** Where its card belongs, taken as the bot asks (`Chat.admission`): never a turn that starts while the change is prepared. */
  admit?(caller: PetIdentity): Admission;
  /**
   * A change the owner was asked for is over, whichever way (made, denied, expired, failed, unknown): its card says so.
   * `written`: told each card's handle once its end is written on it (nothing then closes it again after a restart).
   */
  settled?(caller: PetIdentity, write: ConnectorWriteView, written?: (ref: string) => void): void;
}
/**
 * A change its connector carries out by name (p2-design.md §2.2), asked for the owner's approval: a restart keeps it
 * waiting. `prepare` reads, as the bot asks, what is approved: the typed `content` and `blobs` its operation's request
 * is rebuilt from (`descriptor`), and what the bot's status shows of it (`review`). `accountId`: the account's stable
 * identity, checked again before it runs. `lock`: one open approval per key (a draft sent once at a time), a second
 * refused with its words.
 */
export interface DurableWrite {
  descriptor: ApprovalOperationDescriptor;
  accountId: string;
  lock?: { key: string; words: string };
  /** None: its content is its parameters as reviewed, no blobs. */
  prepare?(signal: AbortSignal): Promise<{ content: unknown; blobs: ApprovalBlob[]; review: unknown }>;
  /**
   * A plugin's operation (p4-design.md §3.7): what the record is pinned to (`data.pin`), from its id, its content (as it
   * is parsed back before it runs) and its blobs, before the owner is asked. Throws a `HouseholdError` when it can't be
   * pinned (nothing is then asked).
   */
  pin?(id: string, content: unknown, blobs: readonly ApprovalBlob[]): ApprovalPin;
}

/** The hash of a value's JSON: a request id's key and a request's hash, byte for byte as they always were. */
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const view = ({ house, pet, key, fingerprint, result, ...rest }: Write): ConnectorWriteView => structuredClone(rest);
/** Its records' provider: the connector's kind, as the approvals name providers. */
const providerOf = (kind: ConnectorProvider) => `connector:${kind}`;
/** The kind of a record's provider (a connector's: only this service writes those in its key space); none for another's. */
const kindOf = (provider: string): ConnectorProvider | undefined =>
  provider.startsWith("connector:") ? (provider.slice("connector:".length) as ConnectorProvider) : undefined;
/** A record's state as a change's view says it: being prepared or waiting is pending; done succeeded; expired or failed cancelled. */
const VIEW_STATE: Record<ApprovalState, ConnectorWriteView["state"]> = {
  preparing: "pending", pending: "pending", executing: "executing", done: "succeeded", failed: "cancelled", unknown: "unknown", denied: "denied", cancelled: "cancelled", expired: "cancelled",
};
/** The change a record of this service is: undefined for a record of another provider. */
function writeOf(record: StoredApproval): Write | undefined {
  const provider = kindOf(record.provider);
  if (!provider || record.keyNamespace !== "writes") return undefined;
  const { label, preview } = record.data as { label?: unknown; preview?: unknown };
  return {
    id: record.id, provider, connection: record.connection ?? "", account: record.account, operation: record.operation, params: record.params,
    state: VIEW_STATE[record.state], expiresAt: new Date(record.expiresAt).toISOString(), ...(record.detail !== undefined ? { detail: record.detail } : {}),
    // What the owner is shown: its fingerprinted basis; a durable record never takes it from anywhere else (`data`).
    ...((basisPreview(record) ?? (record.durable ? undefined : preview)) !== undefined ? { preview: (basisPreview(record) ?? preview) as ApprovalPreview } : {}), ...(typeof label === "string" ? { label } : {}),
    // The owner approved it: decided by them, and not a denial (what happens after is its result).
    ...(record.decidedBy !== undefined && record.decidedBy.via !== "policy" && record.state !== "denied" ? { approved: true as const } : {}),
    ...(record.endReason !== undefined && record.state === "cancelled" ? { restarted: true as const } : {}),
    ...causeOf(record),
    ...(record.decidedBy?.via === "admin" || record.decidedBy?.via === "cli" ? { decidedIn: record.decidedBy.via } : {}),
    house: record.house, pet: record.agent, key: record.idempotencyKey, fingerprint: record.requestHash,
    ...(record.result !== undefined ? { result: record.result } : {}), ...(record.incarnation !== undefined ? { incarnation: record.incarnation } : {}),
  };
}

/** Why a record was cancelled, when it was for a cause its card says (`ApprovalService.cancelFor`, `data.cause`). */
export const causeOf = (record: StoredApproval): { cause?: string } =>
  record.state === "cancelled" && record.data.cause === true && record.detail !== undefined ? { cause: record.detail } : {};

/** A parameter's name as a label: `addLabelIds` → «Add label ids». */
const labelOf = (key: string) => {
  const words = key.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/**
 * Every parameter of a change as facts: a short single-line string on its line, anything longer, with a line break,
 * or not a string (a list, an object) quoted whole. What a bot gives is never left out, nor read as the card's own.
 */
export function paramFacts(params: unknown, keys?: readonly string[]): ApprovalFact[] {
  return Object.entries((params ?? {}) as Record<string, unknown>)
    .filter(([key, value]) => value !== undefined && (!keys || keys.includes(key)))
    .map(([key, value]) => {
      const text = typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? String(value);
      return { label: labelOf(key), value: text, quote: typeof value !== "string" || text.length > 120 || /[\r\n]/.test(text) };
    });
}

/**
 * A change no preview of its connector describes fully (a record from before previews, an operation with no words
 * of its own, a parameter its preview does not show): the operation's own first sentence, then every parameter.
 */
function genericPreview(write: ConnectorWriteView, words?: OperationWords): ApprovalPreview {
  const registry: Record<string, { description: string }> | undefined = ({ mail: MAIL_OPERATIONS, whatsapp: WHATSAPP_OPERATIONS } as Record<string, Record<string, { description: string }>>)[write.provider];
  const description = registry?.[write.operation]?.description ?? words?.(write.provider, write.operation);
  const action = description?.split(/\.\s/)[0] ?? write.operation;
  return { kind: "change", where: write.label ?? write.account, action, facts: paramFacts(write.params), shown: Object.keys((write.params ?? {}) as object) };
}

/** An operation's description by its kind and id, for a kind core does not run itself (a plugin's). */
export type OperationWords = (provider: string, operation: string) => string | undefined;

/**
 * Whether `preview` shows every parameter the change carries (`shown`): what it leaves out falls back to the generic
 * card. Only a parameter not given is nothing to show: an empty one (a list emptied, a text cleared) is a change too.
 */
export function showsAll(preview: ApprovalPreview, params: unknown): boolean {
  return Object.entries((params ?? {}) as Record<string, unknown>).every(([key, value]) => value === undefined || preview.shown.includes(key));
}

/** The card a change is asked on: the one card builder (core/approvals.ts), with its connector's words for it. */
const cardOf = (write: ConnectorWriteView, now: number) => approvalCard(write.preview ?? genericPreview(write), { account: write.account, expiresAt: write.expiresAt, now });

/**
 * The owner's card for a change: Send / Don't send for a message, Approve change / Don't change for any other; once
 * answered, the card keeps what it asked (without its expiry) and ends with the answer. `posted`: the card's handle,
 * to end it with the change's result once it is over (`connectorWriteResult`).
 */
export function connectorWriteCard(write: ConnectorWriteView, now = Date.now(), posted?: (notice: PostedCard) => void, decide?: ApprovalCardHooks["decide"]): OwnerCard<"pending" | "approved" | "denied" | "closed"> {
  const card = cardOf(write, now);
  /** Why its last press was not taken, under its buttons (a provider not working); what it says once it is over elsewhere. */
  let note: string | undefined, closed = "";
  return {
    text: card.text, format: "html", start: "pending",
    view: state => state === "pending" ? { choices: [[card.approve], [card.deny]], text: card.text, ...(note !== undefined ? { note } : {}) }
      : state === "approved" ? { outcome: card.working, text: card.body, interim: true }
      : state === "closed" ? { outcome: closed, text: card.body, interim: true }
      : { outcome: card.outcome("denied"), text: card.body },
    press: (state, index) => state !== "pending" ? state : index === 0 ? "approved" : index === 1 ? "denied" : state,
    // Its press goes through the approvals' service: taken (claimed or denied), refused with why (it stays, or it is
    // over: decided elsewhere, expired), or taken and then ended by a check.
    ...(decide ? {
      act: async (state: "pending" | "approved" | "denied" | "closed", index: number) => {
        if (state !== "pending" || (index !== 0 && index !== 1)) return state;
        const result = await decide(index === 0 ? "approved" : "denied");
        if ("taken" in result) return result.taken;
        if ("ended" in result) { closed = result.detail; return "closed" as const; }
        if (result.closed) { closed = result.words; return "closed" as const; }
        note = result.words;
        return "pending" as const;
      },
    } : {}),
    cancelledText: () => `${card.body}\n\n${html(card.outcome("closed"))}`,
    ...(posted ? { posted } : {}),
  };
}

/** How a change ended, for its card: made, denied, expired unanswered, failed after approval, unknown, or closed. */
export function writeResult(write: Pick<ConnectorWriteView, "state" | "approved" | "expiresAt" | "restarted">, at: Date): ApprovalResult {
  if (write.state === "succeeded") return "done";
  if (write.restarted && write.state === "cancelled") return "restarted";
  if (write.state === "unknown") return "unknown";
  if (write.state === "denied") return "denied";
  if (write.approved) return "failed";
  return at.getTime() >= Date.parse(write.expiresAt) ? "expired" : "closed";
}

/** A change's card once it is over: what it asked, and the line saying how it ended («Sent ✓ 09:41», «Expired: not sent»). */
/** What a card says once a newer one replaced it (its channel closed while it was up or on its way): answer that one. */
export const REPLACED_LINE = "Replaced by a newer card: answer that one, or decide in Approvals";

/** What a card says that landed after its request stopped waiting here (decided elsewhere): its end follows on it. */
export const OUTCOME_FOLLOWS_LINE = "No longer waiting for an answer here: its outcome is written here once it is known";

/** A change's card with its buttons gone and `line` under what it asked (a newer card replaced it, by default). */
export function connectorWriteReplaced(write: ConnectorWriteView, now: number, line: string = REPLACED_LINE): { text: string; line: string } {
  return { text: `${cardOf(write, now).body}\n\n${html(line)}`, line };
}

export function connectorWriteResult(write: ConnectorWriteView, at: Date, timezone?: string): { text: string; line: string } {
  const card = cardOf(write, at.getTime());
  const line = endLine(card, write, at, timezone);
  return { text: `${card.body}\n\n${html(line)}`, line };
}

/**
 * How a card ended, with what the owner should know of a change made («Sent ✓ 13:48; its copy in Sent is not
 * confirmed») and where it was decided when that was not on the card («Changed ✓ 13:48 · decided in the admin»).
 */
function endLine(card: ReturnType<typeof cardOf>, write: ConnectorWriteView, at: Date, timezone?: string): string {
  const result = writeResult(write, at);
  // Closed for a cause of its own (its connection disconnected): that cause, never «the request closed».
  if (result === "closed" && write.cause !== undefined) return decidedAt(`${card.outcome("denied")}: ${oneLine(write.cause)}`, write.decidedIn);
  const outcome = card.outcome(result, at, timezone, write.detail);
  // Made, with what the owner should know of it after its outcome: its own note (an email's copy in Sent), else what
  // its connector said of it (sent from this device): one of them, never both.
  const after = result === "done" ? write.note ?? write.detail : undefined;
  return decidedAt(after !== undefined ? `${outcome}; ${oneLine(after)}` : outcome, write.decidedIn);
}

/** A card's line with where it was decided, when that was not on the card («… · decided in the admin»). */
function decidedAt(line: string, via: ConnectorWriteView["decidedIn"]): string {
  const where = decidedWhere(via);
  return where === undefined ? line : `${line} · decided ${where}`;
}

/**
 * What a card of `record` posted before a restart says once it is closed (`ApprovalService.closeOldCards`), `write` being
 * how its cards show it: what it asked, and its line: still waiting, answered on the fresh card this run (`run`) posted
 * or else in the admin; cancelled for a reason of its own (what would carry it out is gone, exported while it waited,
 * restored from elsewhere), that reason; ended by a stop (its stored `endReason`: `write.restarted`), «Not sent:
 * Household restarted»; else how it ended, with where it was decided when that was not on its card (`endLine`).
 */
export function closingCard(write: ConnectorWriteView, record: StoredApproval, run: string, now: number, timezone?: string): { text: string; line: string } {
  const at = new Date(record.endedAt ?? now);
  const card = cardOf(write, at.getTime());
  // Cancelled for a reason of its own (what would carry it out is gone, exported while it waited, restored from
  // elsewhere, withdrawn): that reason, never «the request closed». Ended by a stop: «Household restarted» (`endLine`).
  const reason = record.state === "cancelled" && record.detail !== undefined && record.endReason !== "not-durable" && record.endReason !== "preparing";
  const line = isWaiting(record) ? waitingLine(record, run)
    : reason ? decidedAt(`${card.outcome("denied")}: ${oneLine(record.detail!)}`, write.decidedIn)
    : endLine(card, write, at, timezone);
  return { text: `${card.body}\n\n${html(line)}`, line };
}

const isWaiting = (record: StoredApproval) => record.state === "preparing" || record.state === "pending";

/** A record's end in a word, for a card whose own words can't be built again (`bareClosing`): what its record says. */
const BARE_END: Record<ApprovalState, string> = {
  preparing: "Waiting", pending: "Waiting", executing: "Being carried out", done: "Done ✓", failed: "Failed: nothing was done",
  denied: "Denied: nothing was done", cancelled: "Cancelled: nothing was done", expired: "Expired: nothing was done", unknown: "It may have happened: check the account before asking again",
};

/**
 * What a card of `record` posted before a restart says once it is closed when what it showed can't be built again
 * (its basis scrubbed by an export, its provider gone, a record from before bases): the headline it was posted with,
 * then its line from the record alone: still waiting, as any old card; else how it ended, in its record's own words
 * (why it was cancelled: «Exported while it waited…», «Restored from a backup…»), with where it was decided.
 * Never what it asked beyond its headline, so never anything the record no longer holds.
 */
export function bareClosing(record: StoredApproval, card: Pick<StoredCard, "headline" | "format">, run: string, now: number, timezone?: string): CardClosing {
  const said = record.detail !== undefined ? oneLine(record.detail) : undefined;
  let line: string;
  if (isWaiting(record)) line = waitingLine(record, run);
  else {
    const ended = record.state === "done" ? `${BARE_END.done} ${clockTime(new Date(record.endedAt ?? now), timezone)}${said ? `; ${said}` : ""}`
      : record.state === "failed" ? (said ? `Failed: ${said}` : BARE_END.failed)
      : said ?? BARE_END[record.state];
    const where = decidedWhere(record.decidedBy?.via);
    line = where === undefined ? ended : `${ended} · decided ${where}`;
  }
  const headline = oneLine(card.headline);
  return { text: card.format === "html" ? `<b>${html(headline)}</b>\n\n${html(line)}` : `${headline}\n\n${line}`, line };
}

/** What a card posted before a restart says once it is closed: its whole text (HTML), and its line alone. */
export interface CardClosing { text: string; line: string }

/**
 * What a card of `record` posted before a restart says once it is closed (`ApprovalService.closeOldCards`): the words
 * of the first of its providers that knows it and can show what it asked (`providers`: the connectors' writes, a
 * connector's own such as an email); else, whatever its provider, what its record alone says (`bareClosing`). Every
 * old card is closed, even one whose basis an export scrubbed: none keeps asking.
 */
export function oldCardClosing(record: StoredApproval, card: Pick<StoredCard, "headline" | "format">, providers: readonly ((record: StoredApproval) => CardClosing | undefined)[], run: string, now: number, timezone?: string): CardClosing {
  for (const provider of providers) {
    const closing = provider(record);
    if (closing) return closing;
  }
  return bareClosing(record, card, run, now, timezone);
}

/**
 * Fresh cards for the records an earlier run asked for that wait again (adopted after a restart: `ApprovalService.adopt`),
 * each as its provider's cards show it (`cardOf`; none: not this provider's): posted exactly where its last card was
 * (`askAgain`), while that is still its bot's place, at least `REPOSTS.leftMs` remain and it had fewer than
 * `REPOSTS.max` fresh cards; else it is decided in the admin. A press decides on the fingerprint the card shows, through
 * the approvals' service; its end, from wherever it is decided, is written on the card (`settled`). Resolves once each
 * was posted or could not be (what the old cards then say depends on it).
 */
export function repostCards<V extends { id: string }>(options: {
  service: ApprovalService;
  now: number;
  ids: readonly string[];
  cardOf(record: StoredApproval): V | undefined;
  askAgain(caller: PetIdentity, view: V, place: AskAgainAt, signal: AbortSignal, hooks: ApprovalCardHooks): Promise<"approved" | "denied" | undefined>;
  settled(caller: PetIdentity, view: V, written: (ref: string) => void): void;
}): Promise<void> {
  const { service } = options;
  const waits: Promise<void>[] = [];
  for (const id of options.ids) {
    const record = service.get(id);
    const shown = record && options.cardOf(record);
    const last = record?.cards.at(-1);
    if (!record || !shown || !last || record.state !== "pending" || last.run === service.run || last.reposts >= REPOSTS.max || record.expiresAt - options.now < REPOSTS.leftMs) continue;
    waits.push(askCardAgain(options, record, shown, { place: last.place, channel: last.channel }, last.reposts + 1).then(() => undefined));
  }
  return Promise.all(waits).then(() => undefined);
}

/**
 * The card of a record an earlier run asked for whose newest post's answer was lost, asked again on `post`, a post a
 * press named by its current tag (`CardTag`, `ApprovalService.pressTagged`), taken as its card
 * (`ApprovalServiceOptions.adoptCard`). Its presses go through the approvals' service, its end is written on it, as a
 * fresh card after a restart (`repostCards`). Resolves to whether it was taken (the chat follows it); undefined for a
 * record `cardOf` does not show.
 */
export function adoptCard<V extends { id: string }>(options: {
  service: ApprovalService;
  record: StoredApproval;
  post: AdoptedPost;
  cardOf(record: StoredApproval): V | undefined;
  askAgain(caller: PetIdentity, view: V, place: AskAgainAt, signal: AbortSignal, hooks: ApprovalCardHooks): Promise<"approved" | "denied" | undefined>;
  settled(caller: PetIdentity, view: V, written: (ref: string) => void): void;
}): Promise<boolean> | undefined {
  const { record, post } = options;
  const shown = options.cardOf(record);
  if (!shown) return undefined;
  return askCardAgain(options, record, shown, { place: post.place, channel: post.channel, adopt: post }, record.cards.at(-1)?.reposts ?? 0);
}

/**
 * Its card asked again (`askAgain`) at `at`, its presses through the approvals' service on the fingerprint it shows,
 * its end written on it once it ends (`settled`). Resolves once it is up (true), or could not be posted or taken.
 */
function askCardAgain<V extends { id: string }>(options: {
  service: ApprovalService;
  cardOf(record: StoredApproval): V | undefined;
  askAgain(caller: PetIdentity, view: V, place: AskAgainAt, signal: AbortSignal, hooks: ApprovalCardHooks): Promise<"approved" | "denied" | undefined>;
  settled(caller: PetIdentity, view: V, written: (ref: string) => void): void;
}, record: StoredApproval, shown: V, at: Omit<AskAgainAt, "life">, reposts: number): Promise<boolean> {
  const { service } = options;
  const id = record.id;
  const caller = { house: record.house, pet: record.agent };
  const { promise: settled, resolve } = Promise.withResolvers<boolean>();
  let pressed = false;
  const hooks: ApprovalCardHooks = {
    decide: (answer, by) => { pressed = true; return service.decide(id, answer === "approved" ? "approve" : "deny", { via: "chat", ...by, fingerprint: record.fingerprint }); },
    posted: (card, tag) => { service.cardPosted(id, card, reposts, tag); resolve(true); },
    // One not posted is tried again (`approvalCards`): what the old cards say waits for none of that.
    delivery: (attempt) => { service.cardAttempt(id, attempt); if ("problem" in attempt) resolve(false); },
    closed: (ref) => service.cardEnded(id, ref),
    askable: () => service.cardAskable(id),
    tag: (where) => service.cardTag(id, where),
  };
  const signal = AbortSignal.any([service.signal(id), service.askingSignal(id)]);
  void options.askAgain(caller, shown, { ...at, ...(record.incarnation !== undefined ? { life: record.incarnation } : {}) }, signal, hooks)
    .then(async (answer) => {
      if ((answer === "approved" || answer === "denied") && !pressed) await service.decide(id, answer === "approved" ? "approve" : "deny", { via: "chat", fingerprint: record.fingerprint });
      else if (answer === undefined) service.expireIfDue(id);
    }, () => undefined)
    .finally(() => resolve(false));
  // Its end, whichever way and from wherever it is decided, is written on the fresh card. Still waiting as Household
  // stops, it is not over: its card is left as it is, for the next run to close (or to point to its own fresh one).
  void service.ended(id)?.then((end) => {
    if (isWaiting(end.record)) return;
    const now = options.cardOf(end.record);
    if (now) options.settled(caller, now, (ref) => service.cardEnded(id, ref));
  });
  return settled;
}

/**
 * Single-use approvals of connectors' changes, kept as stored approvals and moved through the approvals' service
 * (`ApprovalService`): a decision, from the chat card or anywhere else, is taken there only. No write is retried after
 * a crash or an uncertain result: a start ends what was waiting or under way (`ApprovalStore.claimStart`, after the
 * single-instance guard). Its records are not durable yet: its continuation in this run executes each.
 */
export class ConnectorWrites {
  private jobs = new Map<string, Promise<unknown>>();
  private stopped = false;
  /** The operations' words of the kinds core does not run itself (plugins'), for a card none of their own describes. */
  private words?: OperationWords;
  /** Where every approval is kept (a connector's own changes and the emails it sends alike). */
  readonly store: ApprovalStore;
  /** The approvals' service every connector's changes and emails go through. */
  readonly service: ApprovalService;
  /**
   * `records`: where the approvals are kept (the database's). `incarnation`: the caller's live incarnation: a change is
   * its bot's, not its name's. A bot made again under a deleted one's name sees none of its changes, nor replays them;
   * the owner's record of them stays. `service`: the approvals' service the daemon shares (its own one, unless given).
   */
  constructor(records: { readonly approvals: ApprovalStore }, private approval?: ConnectorWriteApproval, private now = Date.now, private lifetimeMs = 600_000, private incarnation: (caller: PetIdentity) => string | undefined = () => undefined, private gate?: CallerGate, service?: ApprovalService) {
    this.store = records.approvals;
    // Its own service, unless given one: its blobs kept in memory (the daemon's are kept apart from the database).
    const blobs = service ? undefined : new ApprovalBlobStore(":memory:");
    this.service = service ?? new ApprovalService({ store: records.approvals, now, blobs: () => blobs });
  }
  /**
   * A connector's executor of `descriptor`'s operation, bound to the approvals' service while the connector is made:
   * what its durable records are carried out by. While the connector is not working (its own gate, `own`, refuses a
   * caller the shared one admits), a decision on one is refused, and it waits. Returns how to unbind it.
   */
  bind(descriptor: ApprovalOperationDescriptor, executor: ApprovalExecutor, own: CallerGate | undefined, owner: string): () => void {
    return this.service.bind(descriptor, {
      ...executor,
      unavailable: (context) => {
        const caller = { house: context.house, pet: context.agent };
        return own && this.gate && own.revoked(caller) && !this.gate.revoked(caller) ? NOT_WORKING : executor.unavailable?.(context);
      },
    }, owner);
  }
  /** Where a plugin's kind's operations are described (their first sentence titles a generic card). */
  describeOperations(words: OperationWords): void { this.words = words; }
  /** Every change of this service, as kept now (another provider's records are not its own). */
  private writes(filter?: { house: string; agent: string }): Write[] {
    return this.store.list(filter).flatMap((record) => writeOf(record) ?? []);
  }
  private find(id: string): Write | undefined {
    const record = this.store.get(id);
    return record ? writeOf(record) : undefined;
  }
  private prior(w: Write): unknown {
    if (w.state === "succeeded") return structuredClone(w.result);
    throw new HouseholdError(`Connector change ${w.state} (${w.id}). ${w.detail !== undefined ? asSentence(w.detail) : "Nothing was changed."} Do not retry with a new clientRequestId without reviewing the outcome.`);
  }
  /** Whether the change is the caller's: its name's, and its incarnation's (one from before incarnations: its name's while it lives). */
  private mine(w: Write, caller: PetIdentity): boolean {
    return w.house === caller.house && w.pet === caller.pet && (w.incarnation === undefined || w.incarnation === this.incarnation(caller));
  }
  /** The caller's changes as its status shows them: each with where its card stands while none is up (`botCardHint`). */
  status(caller: PetIdentity, accessible: (provider: ConnectorProvider, connection: string) => boolean, id?: string): ConnectorWriteView[] {
    return this.store.list({ house: caller.house, agent: caller.pet }).flatMap((record) => {
      const w = writeOf(record);
      if (!w || !this.mine(w, caller) || (id && w.id !== id) || !accessible(w.provider, w.connection)) return [];
      const card = this.service.cardDelivery(record);
      return [{ ...view(w), ...(card ? { card: botCardHint(card) } : {}) }];
    });
  }
  cancel(caller: PetIdentity, id: string, accessible: (provider: ConnectorProvider, connection: string) => boolean) {
    const w = this.find(id);
    if (!w || !this.mine(w, caller) || !accessible(w.provider, w.connection)) throw new HouseholdError("Connector change unavailable to this bot");
    if (w.state !== "pending") return { cancelled: false, state: w.state };
    this.service.withdraw(id);
    return { cancelled: true, state: "cancelled" };
  }
  /**
   * `preview`: the connector's prepare hook for the owner's card: what the change is, in its words, from the parameters
   * as reviewed (after `prepare`, when there is one). Without it, or when it throws, the card lists the parameters.
   * `recheck`: after the owner's approval, before anything is done: throws (a `HouseholdError`, in the owner's words)
   * when what was reviewed is no longer what would be changed; nothing is then done.
   * `gate`: the connector's own caller check, asked right before the change is executed (one not working admits no one).
   */
  run<T>(input: { caller: PetIdentity; provider: ConnectorProvider; connection: string; account: string; operation: string; params: unknown; review?: unknown; prepare?: (signal: AbortSignal) => Promise<unknown>; preview?: (reviewed: unknown) => ApprovalPreview | undefined; label?: string; requireApproval?: boolean; clientRequestId?: string; signal: AbortSignal; validate: () => void; recheck?: (signal: AbortSignal) => Promise<void>; execute: (signal: AbortSignal) => Promise<T>; gate?: CallerGate; held?: () => number; durable?: DurableWrite }): Promise<T> {
    if (this.stopped) throw new HouseholdError("Connector approvals are stopped");
    // Its bot's admission as the change is asked for (`revocations`): fenced off by a revocation, it never executes,
    // whatever recovers meanwhile (the same incarnation included).
    const admitted = this.gate?.admit(input.caller);
    const at = this.approval?.admit?.(input.caller);
    if (!input.clientRequestId || !/^[A-Za-z0-9._:-]{1,100}$/.test(input.clientRequestId)) throw new HouseholdError("This connection asks for approval. Supply a stable clientRequestId for this intended change; reuse it when checking the same request.");
    input.validate(); input.signal.throwIfAborted();
    // Byte for byte as they always were: the connector's short kind name, never the record's provider (p2-design.md §2.4).
    const key = digest([input.caller.house, input.caller.pet, input.provider, input.connection, input.clientRequestId]);
    const fingerprint = digest([input.operation, input.params]);
    const stored = this.store.byKey("writes", key);
    const prior = stored ? writeOf(stored) : undefined;
    // Another incarnation's under the same name: never replayed to this one, nothing of it said.
    if (prior && !this.mine(prior, input.caller)) throw new HouseholdError("clientRequestId was already used; choose another for this change");
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new HouseholdError("clientRequestId was already used for different parameters");
      // Asked again while it waits with no card up: its card is resent (`resendCard`). Never the change itself: that
      // runs once, on a decision, whichever card or page it comes from.
      if (stored!.state === "pending") this.service.resendCard(prior.id, "bot");
      // Under way in this run: the replay waits for it (its job); else it is answered as it ended.
      return (this.jobs.get(prior.id) ?? Promise.resolve().then(() => this.prior(prior))) as Promise<T>;
    }
    if (this.store.used("writes", key)) throw new HouseholdError("clientRequestId was already used; its history expired. No change was retried.");
    // How many may wait at once is the approvals' service's to say, per bot and per workspace (`APPROVAL_CAPS`).
    let params = structuredClone(input.review ?? input.params);
    if (Buffer.byteLength(JSON.stringify(params)) > 128 * 1024) {
      if (input.requireApproval !== false) throw new HouseholdError("This change is too large to review in a chat. Split it into smaller changes.");
      params = { note: "Large parameters omitted from automatic-write history." };
    }
    const incarnation = this.incarnation(input.caller);
    const asked = input.requireApproval !== false;
    // Carried out by name only when the owner is asked: one made without asking runs now, in this run.
    const durable = asked ? input.durable : undefined;
    const created = this.now();
    const w: Write = { id: randomUUID(), provider: input.provider, connection: input.connection, account: input.account, ...(input.label ? { label: input.label } : {}), operation: input.operation, params, state: "pending", expiresAt: new Date(created + this.lifetimeMs).toISOString(), ...input.caller, key, fingerprint, ...(incarnation ? { incarnation } : {}) };
    // Its connector's own gate when it gave one (`gate`: none admitted while that connector is not working), else the
    // one every connector shares.
    const own = input.gate ?? this.gate;
    const executor: InRunExecutor = {
      // Its connector not working (its own gate refuses one the shared gate admits): not decided now, it waits.
      unavailable: () => (input.gate && this.gate && input.gate.revoked(input.caller) && !this.gate.revoked(input.caller) ? "Its connector is not working now: try again once it works. Nothing was done." : undefined),
      // What was reviewed is still what would be changed (a draft not edited since): otherwise nothing is done.
      ...(input.recheck ? { recheck: input.recheck } : {}),
      authorize: () => {
        input.validate();
        if (admitted && own && !own.admitted(admitted)) throw new HouseholdError("Its bot lost its access meanwhile. Nothing changed.");
      },
      execute: (signal) => input.execute(signal),
    };
    try {
      this.service.create({
        id: w.id, provider: providerOf(input.provider), operation: input.operation, operationVersion: durable?.descriptor.version ?? 1, house: input.caller.house, agent: input.caller.pet,
        ...(incarnation ? { incarnation } : {}), connection: input.connection, accountId: durable?.accountId ?? "", account: input.account, policy: asked ? "approval" : "auto",
        durable: durable !== undefined, keyNamespace: "writes", idempotencyKey: key, requestHash: fingerprint, ...(durable?.lock ? { lockKey: durable.lock.key } : {}), params, fingerprint: "", state: "preparing",
        cards: [], run: this.service.run, createdAt: created, updatedAt: created, expiresAt: created + this.lifetimeMs, data: input.label ? { label: input.label } : {},
      }, durable ? undefined : executor, [input.signal, ...(admitted ? [admitted.signal] : [])], admitted);
    } catch (error) {
      // Another open approval holds its lock (a draft already waiting for its card's answer): nothing kept, said so.
      if (error instanceof ApprovalLocked && durable?.lock) throw new HouseholdError(durable.lock.words);
      throw error;
    }
    const job = this.perform(w, { ...input, durable }, asked, at);
    this.jobs.set(w.id, job);
    return job.finally(() => { this.jobs.delete(w.id); }) as Promise<T>;
  }
  private async perform<T>(w: Write, input: { caller: PetIdentity; prepare?: (signal: AbortSignal) => Promise<unknown>; preview?: (reviewed: unknown) => ApprovalPreview | undefined; validate: () => void; held?: () => number; durable?: DurableWrite }, asked: boolean, at?: Admission): Promise<T> {
    const ended = this.service.ended(w.id)!;
    const signal = this.service.signal(w.id);
    let abort: (() => void) | undefined;
    try {
      signal.throwIfAborted();
      const cancelled = new Promise<undefined>(resolve => { abort = () => resolve(undefined); signal.addEventListener("abort", abort, { once: true }); });
      if (input.durable) {
        const prepared = input.durable.prepare ? await Promise.race([input.durable.prepare(signal), cancelled]) : { content: w.params, blobs: [], review: w.params };
        signal.throwIfAborted(); input.validate();
        if (!prepared) throw new HouseholdError("Approval could not be completed. Nothing changed.");
        this.preparedDurable(w, input.durable, prepared);
      }
      else if (input.prepare) {
        const prepared = await Promise.race([input.prepare(signal), cancelled]);
        signal.throwIfAborted(); input.validate();
        if (Buffer.byteLength(JSON.stringify(prepared)) > 128 * 1024) throw new HouseholdError("This change is too large to review in a chat. Split it into smaller changes.");
        w.params = structuredClone(prepared);
        this.service.prepared(w.id, { params: w.params });
      }
      if (input.preview && !input.durable) {
        // Its connector's words only when they show every parameter: otherwise the generic card, which shows all.
        try {
          const preview = input.preview(w.params);
          if (preview && showsAll(preview, w.params)) { w.preview = preview; this.service.prepared(w.id, { data: { ...(w.label ? { label: w.label } : {}), preview } }); }
        } catch { /* the generic card */ }
      }
      // What it holds in memory (an upload's bytes) counts against the caps: refused past one, nothing done.
      if (input.held && !input.durable) this.service.hold(w.id, input.held());
      // What the owner is shown, and what is done, fingerprinted: a decision anywhere is taken on exactly that.
      if (asked && !input.durable) {
        const record = this.store.get(w.id)!;
        const basis = basisOf({
          provider: record.provider, operation: record.operation, operationVersion: record.operationVersion, house: record.house, agent: record.agent,
          ...(record.incarnation !== undefined ? { incarnation: record.incarnation } : {}), ...(record.connection !== undefined ? { connection: record.connection } : {}),
          accountId: record.accountId, account: record.account, preview: w.preview ?? genericPreview(view(w), this.words), content: JSON.parse(JSON.stringify(w.params ?? null)) as unknown, blobs: [],
        });
        this.service.prepared(w.id, { basis, fingerprint: createHash("sha256").update(basis).digest("hex") });
      }
    } catch (error) {
      // Its preparation failed, or it was withdrawn meanwhile: nothing done, said on its card when it was asked for one.
      this.service.cancel(w.id, "Approval could not be completed. Nothing changed.", error);
      return this.finish(w, await ended, asked);
    } finally { if (abort) signal.removeEventListener("abort", abort); }
    if (!asked) return this.finish(w, await this.service.runAuto(w.id), asked);
    if (this.service.ask(w.id)) void this.askOwner(w, input.caller, signal, at);
    return this.finish(w, await ended, asked);
  }
  /**
   * A durable change prepared (`DurableWrite.prepare`, or its parameters as they are): what the bot's status shows of it (`review`), its blobs kept
   * (counted against the caps first), and its basis: what the owner is shown (its operation's words when they show
   * every parameter, else the generic card), the typed content its request is rebuilt from, and its blobs' hashes.
   * Nothing else is ever shown or done for it; `data` keeps its label only.
   */
  private preparedDurable(w: Write, durable: DurableWrite, prepared: { content: unknown; blobs: ApprovalBlob[]; review: unknown }): void {
    // Plain data, as stored: what is parsed back from the basis before it runs.
    const content = JSON.parse(JSON.stringify(prepared.content ?? null)) as unknown;
    if (Buffer.byteLength(JSON.stringify(content)) > 128 * 1024) throw new HouseholdError("This change is too large to review in a chat. Split it into smaller changes.");
    // What would be carried out must read back as its operation's content before the owner is asked: one that can't
    // (a name too long to keep, say) is refused now, saying which part, rather than cancelled once approved.
    const checked = durable.descriptor.content.safeParse(content);
    if (!checked.success) {
      const parts = [...new Set(checked.error.issues.map((issue) => issue.path.map(String).join(".") || "its content"))].join(", ");
      throw new HouseholdError(`Household can't put this change to the owner as it is (${parts} can't be kept as given), so it wasn't asked. Nothing was done.`);
    }
    // Pinned to the code that built its request, before anything is shown (a plugin's: `data.pin`).
    const pin = durable.pin?.(w.id, checked.data, prepared.blobs);
    w.params = structuredClone(prepared.review);
    this.service.prepared(w.id, { params: w.params, ...(pin ? { data: { ...(w.label ? { label: w.label } : {}), pin } } : {}) });
    const blobs = prepared.blobs.map(({ name, type, size, sha256 }) => ({ ...(name !== undefined ? { name } : {}), type, size, sha256 }));
    let preview: ApprovalPreview | undefined;
    try {
      const own = durable.descriptor.preview(content, blobs);
      if (own && showsAll(own, w.params)) preview = own;
    } catch { /* the generic card */ }
    w.preview = preview ?? genericPreview(view(w), this.words);
    // Its files count against the caps (refused past one, nothing kept), then are kept apart from the database.
    this.service.hold(w.id, prepared.blobs.reduce((total, blob) => total + blob.bytes.length, 0));
    this.service.putBlobs(w.id, prepared.blobs);
    const record = this.store.get(w.id)!;
    const basis = basisOf({
      provider: record.provider, operation: record.operation, operationVersion: record.operationVersion, house: record.house, agent: record.agent,
      ...(record.incarnation !== undefined ? { incarnation: record.incarnation } : {}), ...(record.connection !== undefined ? { connection: record.connection } : {}),
      accountId: record.accountId, account: record.account, preview: w.preview, content, blobs,
    });
    this.service.prepared(w.id, { basis, fingerprint: createHash("sha256").update(basis).digest("hex") });
  }
  /**
   * Its card, put to the owner: a press goes through the approvals' service (`hooks.decide`); a card that answers
   * without it (no hooks taken) has its answer taken by the service the same way. No card (no chat, closed, refused):
   * withdrawn, unless it is decided elsewhere meanwhile.
   */
  private async askOwner(w: Write, caller: PetIdentity, signal: AbortSignal, at?: Admission): Promise<void> {
    let pressed = false;
    // What its card shows, fingerprinted as it is put to the owner: a press decides on that and nothing else.
    const fingerprint = this.store.get(w.id)?.fingerprint;
    const hooks: ApprovalCardHooks = {
      decide: (answer, by) => { pressed = true; return this.service.decide(w.id, answer === "approved" ? "approve" : "deny", { via: "chat", ...by, ...(fingerprint !== undefined ? { fingerprint } : {}) }); },
      posted: (card, tag) => this.service.cardPosted(w.id, card, 0, tag),
      delivery: (attempt) => this.service.cardAttempt(w.id, attempt),
      closed: (ref) => this.service.cardEnded(w.id, ref),
      askable: () => this.service.cardAskable(w.id),
      tag: (where) => this.service.cardTag(w.id, where),
    };
    let answer: "approved" | "denied" | undefined, failure: unknown;
    try { answer = await this.approval?.ask(caller, view(w), AbortSignal.any([signal, this.service.askingSignal(w.id)]), at, hooks); }
    catch (error) { failure = error; }
    if ((answer === "approved" || answer === "denied") && !pressed) await this.service.decide(w.id, answer === "approved" ? "approve" : "deny", { via: "chat", ...(fingerprint !== undefined ? { fingerprint } : {}) });
    // No card (no chat to ask in, or it closed without an answer): it waits in the admin's Approvals until it expires.
    // One that could not be put to the owner at all (too long to show, D-50) ends now, saying why.
    else if (answer === undefined && failure !== undefined) this.service.cancel(w.id, "Approval could not be completed. Nothing changed.", failure);
    // A card that closed unanswered as its time ran out: expired now, not when its timer comes round.
    else if (answer === undefined) this.service.expireIfDue(w.id);
  }
  /** How the bot's call ends: its result once done; the error that ended it before; else what its record says. */
  private finish<T>(w: Write, end: ApprovalEnd, asked: boolean): T {
    const now = writeOf(end.record) ?? w;
    Object.assign(w, { state: now.state, ...(now.detail !== undefined ? { detail: now.detail } : {}), ...(now.approved ? { approved: true } : {}), ...(now.restarted ? { restarted: true } : {}) });
    // Still waiting (Household stopping: a durable one waits on): its call is told so, its card left for the next run.
    if ((end.record.state === "pending" || end.record.state === "preparing") && end.error instanceof HouseholdError) throw end.error;
    // Every end of a change the owner was asked about goes on its card (one never asked has none: no entry).
    if (asked) this.settle({ house: w.house, pet: w.pet }, now, (ref) => this.service.cardEnded(w.id, ref));
    if (end.record.state === "done") return (end.result !== undefined ? end.result : structuredClone(end.record.result)) as T;
    if (end.record.state === "cancelled" && end.error instanceof HouseholdError) throw end.error;
    return this.prior(now) as T;
  }
  /**
   * What a card of `record` posted before a restart says once it is closed (`ApprovalService.closeOldCards`): what it
   * asked, and its line: still waiting, decide in the admin; ended by a start or a stop (its stored `endReason`, as
   * `ApprovalStore.claimStart` kept it), «Not sent: Household restarted»; cancelled for a reason of its own, that
   * reason; else how it ended. Undefined for a record not of this service, or one whose basis is gone.
   */
  closing(record: StoredApproval, timezone?: string): { text: string; line: string } | undefined {
    const w = writeOf(record);
    // A durable change whose basis is gone (an export scrubbed it): what it showed can't be built again, and its
    // parameters are never shown instead (`oldCardClosing` closes its card from its record alone).
    if (!w || (record.durable && w.preview === undefined)) return undefined;
    return closingCard(view(w), record, this.service.run, this.now(), timezone);
  }
  /**
   * Fresh cards for the changes an earlier run asked for that wait again (adopted after a restart: `ApprovalService.adopt`):
   * each posted exactly where its last card was, while that is still its bot's place, at least `REPOSTS.leftMs` remain
   * and it had fewer than `REPOSTS.max` fresh cards; else it is decided in the admin. A press decides on the
   * fingerprint the card shows, through the approvals' service; its end is written on the card. Resolves once each was
   * posted or could not be (what the old cards then say depends on it).
   */
  repost(ids: readonly string[]): Promise<void> {
    const askAgain = this.approval?.askAgain;
    if (!askAgain) return Promise.resolve();
    return repostCards({
      service: this.service, now: this.now(), ids, cardOf: (record) => { const w = writeOf(record); return w && view(w); },
      askAgain: (caller, write, place, signal, hooks) => askAgain.call(this.approval, caller, write, place, signal, hooks),
      settled: (caller, write, written) => { try { this.approval?.settled?.(caller, write, written); } catch { /* the change's record is what counts */ } },
    });
  }
  /**
   * The card of a change an earlier run asked for whose newest post's answer was lost, taken as `post`, a post a press
   * named by its tag (`adoptCard`); undefined for a record that is not one of these changes (or with no way to ask again).
   */
  adopt(record: StoredApproval, post: AdoptedPost): Promise<boolean> | undefined {
    const askAgain = this.approval?.askAgain;
    if (!askAgain) return undefined;
    return adoptCard({
      service: this.service, record, post, cardOf: (each) => { const w = writeOf(each); return w && view(w); },
      askAgain: (caller, write, place, signal, hooks) => askAgain.call(this.approval, caller, write, place, signal, hooks),
      settled: (caller, write, written) => { try { this.approval?.settled?.(caller, write, written); } catch { /* the change's record is what counts */ } },
    });
  }
  /**
   * What the owner is shown of `record` (the admin's Approvals, `house approvals`): its fingerprinted basis's preview,
   * else (from before bases) its connector's words kept with it, else the generic card's. Undefined for another's record.
   */
  previewOf(record: StoredApproval): ApprovalPreview | undefined {
    const w = writeOf(record);
    // A durable change whose basis is gone (an export scrubbed it) has no words of its own left: never its
    // parameters shown as fields instead.
    if (!w || (record.durable && w.preview === undefined)) return undefined;
    return basisPreview(record) ?? w.preview ?? genericPreview(view(w), this.words);
  }
  /** Its card says how the change ended; a card that cannot be written to keeps its answer. */
  private settle(caller: PetIdentity, w: Write, written?: (ref: string) => void) {
    try { this.approval?.settled?.(caller, view(w), written); } catch { /* the change's record is what counts */ }
  }
  /**
   * A connection gone (`provider`'s connection `connection` in workspace `house`; `label`, its kind's name for the owner
   * as in a sentence): disconnected, or connected again as a new connection (`how`). Every change asked on it and not
   * decided yet, a connector's own (an email) included, is cancelled now, saying so on its record, its card and to its
   * bot. One being decided ends by its decision's own check.
   */
  connectionRemoved(provider: ConnectorProvider, house: string, connection: string, label: string, how: "disconnected" | "reconnected" = "disconnected"): void {
    for (const record of this.store.list({ house })) {
      if (record.provider !== providerOf(provider) || record.connection !== connection || !isWaiting(record)) continue;
      this.service.cancelFor(record.id, connectionRemovedDetail(label, how, askedFor(this.previewOf(record) ?? basisPreview(record), record.keyNamespace === "smtp" ? ASKED_EMAIL : ASKED_CHANGE)));
    }
  }
  /**
   * A kind's provider gone for good (its plugin turned off or removed by the owner): every change of it being prepared
   * or waiting (in this run, kept from the run before, or undecidable for now) is cancelled with `detail` on its record,
   * its card and to its bot; one being decided by its decision's own check, with the same words. `only`: just the ones
   * it accepts. Returns how many.
   */
  providerGone(provider: ConnectorProvider, detail: (record: StoredApproval) => string, only?: (record: StoredApproval) => boolean): number {
    let count = 0;
    for (const record of this.store.list()) {
      if (record.provider !== providerOf(provider) || !isWaiting(record) || (only && !only(record))) continue;
      if (this.service.cancelGone(record.id, detail(record))) count++;
    }
    return count;
  }
  /** A kind's provider failed: what it was preparing is cancelled with `detail` (what waits, waits). */
  providerFailed(provider: ConnectorProvider, detail: string): void {
    for (const record of this.store.list()) if (record.provider === providerOf(provider) && record.state === "preparing") this.service.cancelGone(record.id, detail);
  }
  stop() {
    this.stopped = true;
    // Ended as Household stops, saying so (never «the request closed»), whichever of the two stops first.
    for (const id of this.jobs.keys()) this.service.withdraw(id, true);
  }
  /**
   * A deleted bot's changes (of its incarnation `incarnation`, and its name's from before incarnations): those waiting
   * for approval are withdrawn (their cards close, nothing changes); one being carried out finishes as it would. All stay
   * in the owner's record, under the deleted incarnation (those from before stamped so): a bot made again under its
   * name never sees them, nor replays them.
   */
  forgetBot(house: string, pet: string, incarnation?: string) {
    const own = (w: Write) => w.house === house && w.pet === pet && (w.incarnation === undefined || w.incarnation === incarnation);
    const items = this.writes({ house, agent: pet });
    for (const w of items) if (own(w) && w.state === "pending") this.service.withdraw(w.id);
    this.store.transaction(() => {
      for (const w of items) if (own(w) && w.incarnation === undefined) this.store.update(w.id, APPROVAL_STATES, { incarnation: incarnation ?? RETIRED }, this.now());
    });
  }
}
