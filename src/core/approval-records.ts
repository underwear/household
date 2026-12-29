import { z, type ZodType } from "zod";
import { clockSeconds, type ApprovalPreview } from "./approvals";
import { CHOICE_TAG } from "./channel";
import { parsePlaceKey } from "./channels";
import { HOUSEHOLD_BRAND, HouseholdError, type Brand } from "./errors";

/*
 * Stored approvals (contract §4.5): what a bot asked to do outside on the owner's behalf, as Household keeps it from
 * the moment it is prepared until long after it ended. A record names its executor by `provider`, `operation` and
 * `operationVersion`, never by a closure: what is approved is data (`basis`), and whatever executes it later (this run
 * or after a restart) is looked up by name and given that data. Pure: the store, the hashes and the clock are the
 * app's (p2-design.md §2).
 */

/** Every state of a record, in the order it may pass through them. */
export const APPROVAL_STATES = ["preparing", "pending", "executing", "done", "failed", "unknown", "denied", "cancelled", "expired"] as const;
export type ApprovalState = (typeof APPROVAL_STATES)[number];

/**
 * - `preparing`: what it would do is being made (a file read, a draft composed); nothing asked yet.
 * - `pending`: waiting for the owner's decision (policy `approval` only).
 * - `executing`: claimed for execution: from here on it may have happened, and it never runs again.
 * - `done`: it happened. `failed`: definitely nothing happened (`NotDone`). `unknown`: it may have happened.
 * - `denied`: the owner said no. `expired`: nobody decided in time. `cancelled`: it ended before execution, for the
 *   reason its `detail` gives (withdrawn, revoked, its provider gone, a re-check refused, a restart while preparing).
 *
 * There is no stored "approved": an approval holds the record in memory while it is re-checked, then claims it
 * (`pending → executing`) in one step, so a crash in between leaves it `pending` (p2-design.md §2.1).
 */
export const TERMINAL_STATES: readonly ApprovalState[] = ["done", "failed", "unknown", "denied", "cancelled", "expired"];
/** The states of a record still under way: what the caps count and a provider's disable ends. */
export const OPEN_STATES: readonly ApprovalState[] = ["preparing", "pending", "executing"];

export const isTerminal = (state: ApprovalState): boolean => TERMINAL_STATES.includes(state);

/**
 * The only moves there are. `preparing → executing` is a change its connection makes without asking (policy `auto`).
 * Nothing leaves a terminal state: no retry, no revival, whatever is enabled again.
 */
export const APPROVAL_TRANSITIONS: Readonly<Record<ApprovalState, readonly ApprovalState[]>> = {
  preparing: ["pending", "executing", "cancelled"],
  pending: ["executing", "denied", "expired", "cancelled"],
  executing: ["done", "failed", "unknown"],
  done: [],
  failed: [],
  unknown: [],
  denied: [],
  cancelled: [],
  expired: [],
};

export const canMove = (from: ApprovalState, to: ApprovalState): boolean => APPROVAL_TRANSITIONS[from].includes(to);

/** Who decided, and through what: never a session id or a hash of one; a chat's channel key and the person's id. */
export interface ApprovalDecider {
  via: "chat" | "admin" | "cli" | "policy";
  channel?: string;
  person?: string;
}

/**
 * A chat card a record was asked on: enough to end it later without anything kept in memory (a restart in between).
 * `run`: the daemon run that posted it; a press is honoured only from a card of the current run. `reposts`: how many
 * fresh cards were posted for the record after restarts (at most three).
 */
export interface StoredCard {
  channel: string;
  place: string;
  ref: string;
  /** Its first post, when it was split over several. */
  start?: string;
  split: boolean;
  format: "plain" | "html";
  headline: string;
  run: string;
  reposts: number;
  closed?: true;
}

/**
 * The key of the channel that posted a card: as kept with it, else (a card kept with an empty one) as its place names
 * it. A press counts only through that channel (D11); none, when neither says.
 */
export const cardChannel = (card: Pick<StoredCard, "channel" | "place">): string | undefined => card.channel || parsePlaceKey(card.place)?.channel;

/**
 * The token one post of a record's card was given (`Choices.tag`), kept in its record's `data.cardTags` (never in its
 * `cards`, whose entries an older Household reads strictly), with where that post went: the key of its channel, its place,
 * whether it was split over several posts and the number its pieces showed (`number`: «Card 3», a split card's only), the
 * run that posted it, and its ref once it is known (`ref`: the post Household confirmed, or took as the card when a press
 * named its tag). The last one kept is its current post's: only a press with that tag, through that channel, on no other
 * post than its own, is taken as a press on the record's card.
 */
export interface CardTag {
  tag: string;
  channel: string;
  place: string;
  split: boolean;
  number?: number;
  run: string;
  ref?: string;
}

/** How many of a record's card tags are kept, the newest: an older post's press is then as any post's no longer answered. */
export const CARD_TAGS_KEPT = 4;

// Each entry read as it is kept, unknown fields dropped (a later Household may keep more), one that does not parse skipped.
const cardTagSchema = z.object({
  tag: z.string().regex(CHOICE_TAG), channel: z.string().max(500), place: z.string().max(1000), split: z.boolean(), run: z.string().max(200),
  number: z.number().int().min(1).max(1_000_000_000).optional(), ref: z.string().max(1000).optional(),
});

/** A record's card tags, read from its `data` (`data.cardTags`), oldest first; none when it has none. */
export function cardTagsOf(data: unknown): CardTag[] {
  const raw = typeof data === "object" && data !== null ? (data as { cardTags?: unknown }).cardTags : undefined;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((each) => {
    const parsed = cardTagSchema.safeParse(each);
    if (!parsed.success) return [];
    const { ref, number, ...rest } = parsed.data;
    return [{ ...rest, ...(number === undefined ? {} : { number }), ...(ref === undefined ? {} : { ref }) }];
  });
}

/**
 * A post a press named by its card's tag, taken as the card (`CardTag`): the tag, where it is, its ref (the piece pressed:
 * the last of a split card, its buttons' piece), whether it was split and the number its pieces showed.
 */
export interface AdoptedPost {
  tag: string;
  channel: string;
  place: string;
  ref: string;
  split: boolean;
  number?: number;
}

/** Whether `card` is post `ref` of channel `channel` (its key): the one a press through that channel on `ref` is on. */
export const isCard = (card: Pick<StoredCard, "channel" | "place" | "ref">, channel: string, ref: string): boolean => card.ref === ref && cardChannel(card) === channel;

/** A blob a record carries (a file, a composed email), as fingerprinted: never its bytes. */
export interface ApprovalBlobInfo {
  name?: string;
  type: string;
  size: number;
  sha256: string;
}

/** A blob with its bytes, as its executor gets it. */
export interface ApprovalBlob extends ApprovalBlobInfo {
  bytes: Uint8Array;
}

/** Whose key space a record's idempotency key is in: today's bytes, kept per kind (p2-design.md §2.4). */
export type ApprovalKeyNamespace = "writes" | "smtp";

/** What the owner is shown and what is executed, bound together and to who asked where: the fingerprinted part. */
export interface ApprovalBasis {
  provider: string;
  operation: string;
  operationVersion: number;
  house: string;
  agent: string;
  incarnation?: string;
  connection?: string;
  /** The account's stable identity (a provider's subject or ids): a reconnect to another account refuses the record. */
  accountId: string;
  /** The account as the owner knows it. */
  account: string;
  preview: ApprovalPreview;
  /** Typed data its operation rebuilds the request from (`ApprovalOperationDescriptor.request`). */
  content: unknown;
  blobs: readonly ApprovalBlobInfo[];
}

export interface ApprovalRecord {
  /** Also the seed of its request (boundaries and the like), so it is rebuilt byte for byte. */
  id: string;
  provider: string;
  operation: string;
  operationVersion: number;
  house: string;
  agent: string;
  /** The calling agent's incarnation as it asked; none on records from before incarnations. */
  incarnation?: string;
  connection?: string;
  accountId: string;
  account: string;
  policy: "approval" | "auto";
  /** Whether a restart keeps it: its executor runs by name. Not durable: an in-run continuation, cancelled by a restart. */
  durable: boolean;
  keyNamespace: ApprovalKeyNamespace;
  idempotencyKey: string;
  requestHash: string;
  /** One open record per key (a draft sent at most once at a time). */
  lockKey?: string;
  params: unknown;
  /** `canonical(basis)`, as stored: what the fingerprint is the hash of. None on records from before (never executed). */
  basis?: string;
  fingerprint: string;
  state: ApprovalState;
  /** Why it ended or what to know of it, in the owner's words (a `HouseholdError`'s): never an error's raw text. */
  detail?: string;
  result?: unknown;
  decidedBy?: ApprovalDecider;
  cards: readonly StoredCard[];
  /** The daemon run that last owned it: a restart keeps a waiting record only from the run before (§4). */
  run: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  decidedAt?: number;
  endedAt?: number;
  /** Why a start ended it (a restart's reason, or `unreadable`): its old card then says Household restarted. */
  endReason?: RestartReason | "unreadable";
}

/**
 * Whether its policy allows the move: a record its connection makes without asking (`auto`) goes from preparing
 * straight to executing and never waits; one the owner is asked about (`approval`) is executed only once it waited.
 */
const policyAllows = (policy: ApprovalRecord["policy"], from: ApprovalState, to: ApprovalState): boolean =>
  from !== "preparing" || (to === "executing" ? policy === "auto" : to === "pending" ? policy === "approval" : true);

/**
 * The record moved to `to` at `at`: a new record, the given one untouched. Throws on a move the table does not have,
 * or its policy does not (a bug: a terminal record moved, an execution claimed twice, an approval executed unasked).
 * `detail` replaces the old one when given.
 */
export function move(record: ApprovalRecord, to: ApprovalState, at: number, detail?: string): ApprovalRecord {
  if (!canMove(record.state, to)) throw new Error(`approval ${record.id}: no move from ${record.state} to ${to}`);
  if (!policyAllows(record.policy, record.state, to)) throw new Error(`approval ${record.id}: no move from ${record.state} to ${to} under its policy (${record.policy})`);
  return {
    ...record,
    state: to,
    updatedAt: at,
    ...(detail !== undefined ? { detail } : {}),
    ...(isTerminal(to) ? { endedAt: at } : {}),
  };
}

/**
 * `value` as canonical JSON: object keys sorted, properties that are `undefined` left out, everything else as
 * `JSON.stringify` writes it. Two values equal as data give the same text whatever order their keys were made in.
 * Only plain data: a number that is not finite, a bigint, a function, a symbol, `undefined` in a list or an object that
 * is not a plain one (a Date, a Map, bytes) throws, rather than be written as something it is not.
 */
export function canonical(value: unknown): string {
  return write(value, "");
}

function write(value: unknown, at: string): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`canonical: ${at || "the value"} is not a finite number`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    // Its own properties are its indices and its length only: no other key, none a symbol.
    if (Reflect.ownKeys(value).some((key) => typeof key === "symbol" || (key !== "length" && !/^(0|[1-9]\d*)$/.test(key)))) throw new Error(`canonical: ${at || "the value"} is a list with other properties`);
    const items: string[] = [];
    // By index: a hole of a sparse list is undefined, and refused as one.
    for (let index = 0; index < value.length; index++) {
      const item: unknown = value[index];
      if (item === undefined) throw new Error(`canonical: ${at}[${index}] is undefined`);
      items.push(write(item, `${at}[${index}]`));
    }
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new Error(`canonical: ${at || "the value"} is not plain data`);
    if (Object.getOwnPropertySymbols(value).length) throw new Error(`canonical: ${at || "the value"} has a symbol key`);
    const entries = Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${write(item, `${at}.${key}`)}`).join(",")}}`;
  }
  throw new Error(`canonical: ${at || "the value"} is ${value === undefined ? "undefined" : `a ${typeof value}`}`);
}

/**
 * The text a record's fingerprint is the hash of, with its format's version (`v`): a later format never reads as this
 * one. Its fields only, picked one by one: nothing else of a wider object goes in, and nothing in it sets the version.
 */
export const basisOf = (basis: ApprovalBasis): string => canonical({
  v: 1,
  provider: basis.provider,
  operation: basis.operation,
  operationVersion: basis.operationVersion,
  house: basis.house,
  agent: basis.agent,
  incarnation: basis.incarnation,
  connection: basis.connection,
  accountId: basis.accountId,
  account: basis.account,
  preview: basis.preview,
  content: basis.content,
  blobs: basis.blobs,
});

/**
 * A fresh plain copy of a built request (p4-design.md §3.7), made once: what is hashed and what is carried out are this
 * same copy, so a request that reads differently each time it is read (a getter, a proxy) can't send other than what was
 * hashed. Plain data only: objects of `Object.prototype` (or none) with enumerable own data properties under string keys,
 * lists with only their items (no holes, no other keys), strings, finite numbers, booleans, null, and byte arrays
 * (`Uint8Array`, copied). An object's property that is `undefined` is left out. Anything else throws, never invoking an
 * accessor; so does an object of its own with a `$sha256` key (it would read as bytes in the digest) or a `__proto__` key.
 */
export function plainRequest(value: unknown): unknown {
  const copy = (item: unknown, at: string, depth: number): unknown => {
    if (depth > 64) throw new Error("canonical: the request is nested too deeply");
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number") { if (!Number.isFinite(item)) throw new Error(`canonical: ${at || "the request"} is not a finite number`); return item; }
    if (item instanceof Uint8Array) return new Uint8Array(item);
    if (typeof item !== "object") throw new Error(`canonical: ${at || "the request"} is ${item === undefined ? "undefined" : `a ${typeof item}`}`);
    const keys = Reflect.ownKeys(item);
    if (keys.some((key) => typeof key === "symbol")) throw new Error(`canonical: ${at || "the request"} has a symbol key`);
    const field = (key: string) => {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor || !("value" in descriptor)) throw new Error(`canonical: ${at}.${key} is an accessor, not data`);
      return descriptor;
    };
    if (Array.isArray(item)) {
      const length = field("length").value as number;
      if (keys.length !== length + 1 || keys.some((key) => key !== "length" && !/^(0|[1-9]\d*)$/.test(String(key)))) throw new Error(`canonical: ${at || "the request"} is a list with holes or other keys`);
      const items: unknown[] = [];
      for (let index = 0; index < length; index++) {
        const descriptor = field(String(index));
        if (descriptor.value === undefined) throw new Error(`canonical: ${at}[${index}] is undefined`);
        items.push(copy(descriptor.value, `${at}[${index}]`, depth + 1));
      }
      return items;
    }
    const prototype = Object.getPrototypeOf(item);
    if (prototype !== Object.prototype && prototype !== null) throw new Error(`canonical: ${at || "the request"} is not plain data`);
    const out: Record<string, unknown> = {};
    for (const key of keys as string[]) {
      const descriptor = field(key);
      if (!descriptor.enumerable) throw new Error(`canonical: ${at}.${key} is not enumerable`);
      if (key === "$sha256") throw new Error("canonical: the request has a $sha256 key of its own");
      // An own `__proto__` (JSON.parse makes one) would set the copy's prototype if assigned: refused outright, and
      // every property defined, never assigned.
      if (key === "__proto__") throw new Error(`canonical: ${at || "the request"} has a __proto__ key`);
      if (descriptor.value !== undefined) Object.defineProperty(out, key, { value: copy(descriptor.value, `${at}.${key}`, depth + 1), enumerable: true, writable: true, configurable: true });
    }
    return out;
  };
  return copy(value, "", 0);
}

/** A plain request (`plainRequest`) frozen all the way down, its lists and objects (byte arrays can't be frozen). */
export function frozenRequest<T>(value: T): T {
  if (value !== null && typeof value === "object" && !(value instanceof Uint8Array)) {
    for (const each of Object.values(value)) frozenRequest(each);
    Object.freeze(value);
  }
  return value;
}

/**
 * A built request as the text its digest is the hash of (p4-design.md §3.7): canonical JSON of its plain copy
 * (`plainRequest`, whose refusals it throws), with every byte array written as `{"$sha256": <its hash>}`. `sha256` is the
 * app's (core does no hashing itself).
 */
export function requestCanonical(value: unknown, sha256: (data: Uint8Array | string) => string): string {
  const hashed = (item: unknown): unknown => {
    if (item instanceof Uint8Array) return { $sha256: sha256(item) };
    if (Array.isArray(item)) return item.map(hashed);
    if (item !== null && typeof item === "object") return Object.fromEntries(Object.entries(item).map(([key, each]) => [key, hashed(each)]));
    return item;
  };
  return canonical(hashed(plainRequest(value)));
}

/** A built request's digest (`builtHash`): the hash of its canonical text (`requestCanonical`). Throws as it does. */
export const requestDigest = (value: unknown, sha256: (data: Uint8Array | string) => string): string => sha256(requestCanonical(value, sha256));

/**
 * What a waiting change of a plugin's connector is pinned to (p4-design.md §3.7), kept in its record's `data.pin`: the
 * plugin, the build of its code the owner was asked under (`bundled:<version>+<files' digest>`, `local:<digest>`), and
 * the digest of the request that build made of it. It is carried out only under that build, and only if the request
 * rebuilt then has that digest.
 */
export interface ApprovalPin {
  plugin: string;
  build: string;
  builtHash: string;
}

const pinSchema = z.strictObject({ plugin: z.string().min(1).max(200), build: z.string().min(1).max(300), builtHash: z.string().regex(/^[0-9a-f]{64}$/) });

/** A record's pin, read from its `data` (`data.pin`); none when it has none, or one that is not a pin. */
export function pinOf(data: unknown): ApprovalPin | undefined {
  const raw = typeof data === "object" && data !== null ? (data as { pin?: unknown }).pin : undefined;
  const parsed = pinSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** What a restart does with a record, decided from it alone (`restartFate`). */
export type RestartFate =
  | { fate: "unchanged" }
  | { fate: "keep" }
  | { fate: "end"; state: "cancelled" | "expired" | "unknown"; reason: RestartReason; detail: string };

export type RestartReason = "preparing" | "executing" | "lineage" | "expired" | "not-durable" | "no-incarnation" | "no-provider" | "no-operation" | "no-blob";

/** What a restart knows besides the record. */
export interface RestartContext {
  now: number;
  /** The run that owned the records last (`approvals.run`); undefined when none is known (a first start, a lost file). */
  lastRun: string | undefined;
  /** Whether a provider is declared (its kind is there, working or not). */
  provider(provider: string): boolean;
  /** Whether the operation at that version is declared by its provider. */
  operation(provider: string, operation: string, version: number): boolean;
  /** Whether every blob the record carries is still stored. */
  blobs(record: ApprovalRecord): boolean;
}

export const RESTART_DETAIL: Readonly<Record<RestartReason, string>> = {
  preparing: "Household restarted before it was ready to ask you; nothing was done.",
  executing: "Household restarted during the change. It may have happened: check the account. It will not run again.",
  lineage: "Restored from a backup or another install; nothing was done.",
  expired: "Nobody decided in time; nothing was done.",
  "not-durable": "Household restarted before you decided; nothing was done.",
  "no-incarnation": "Household restarted and can't tell which bot asked for this; nothing was done.",
  "no-provider": "What would carry it out is not available any more, so it was cancelled; nothing was done.",
  "no-operation": "A different version of Household runs now, and it does not run this change as it was asked; nothing was done. Ask again.",
  "no-blob": "Household restarted and lost what this change carries; nothing was done.",
};

const ended = (state: "cancelled" | "expired" | "unknown", reason: RestartReason, detail: string = RESTART_DETAIL[reason]): RestartFate => ({ fate: "end", state, reason, detail });

/**
 * Why a record whose provider is not declared was cancelled, naming it by the label its connector kept with it
 * (`data.label`, one plain line); a record without one (an email's, one from before labels) in the general words.
 */
export function noProviderDetail(data: unknown): string {
  const label = typeof data === "object" && data !== null ? (data as { label?: unknown }).label : undefined;
  return typeof label === "string" && /^[\p{L}\p{N}][\p{L}\p{N} .&'-]{0,59}$/u.test(label) ? `${label} is not available, so this change was cancelled; nothing was done.` : RESTART_DETAIL["no-provider"];
}

/** What a card asks for, as «this …» says it (`what`), and the word for its not happening (`done`). */
export interface AskedFor { what: string; done: string }
export const ASKED_CHANGE: AskedFor = { what: "change", done: "done" };
export const ASKED_EMAIL: AskedFor = { what: "email", done: "sent" };

/**
 * What a card asks for, by its preview: a message sent (an email, a WhatsApp message) as its `what` says it without its
 * article, never done but sent; a change as one. `otherwise`: without a preview (a record from before).
 */
export function askedFor(preview: ApprovalPreview | undefined, otherwise: AskedFor = ASKED_CHANGE): AskedFor {
  if (preview === undefined) return otherwise;
  if (preview.kind !== "message") return ASKED_CHANGE;
  // Its words when they are a plain short name («email», «WhatsApp message», «file on Slack»), «message» otherwise.
  const what = preview.what.replace(/^(?:an?|the)\s+/i, "").trim();
  return { what: /^[\p{L}\p{N}][\p{L}\p{N} .&'-]{0,39}$/u.test(what) ? what : "message", done: "sent" };
}

/**
 * Why a change was cancelled when the connection it was asked on went: disconnected (while it waited, or while
 * Household was stopped), or connected again (a new connection in its place: what it was asked on is gone). `label`:
 * its connector's name for the owner, as in a sentence («Google», «email»); `asked`: what its card asks for
 * (`askedFor`): an email sent, or any other change. Lower-case: a card puts it after «Not sent: » (`asSentence` where
 * it stands alone).
 */
export function connectionRemovedDetail(label: string, how: "disconnected" | "reconnected" = "disconnected", asked: AskedFor = ASKED_CHANGE): string {
  return how === "disconnected"
    ? `its ${label} account was disconnected, so this ${asked.what} was cancelled; nothing was ${asked.done}.`
    : `its ${label} account was connected again, so this ${asked.what} was cancelled; nothing was ${asked.done}. Ask again.`;
}

/**
 * What becomes of a record at a start (p2-design.md §4): an ended one stays as it is; one being prepared is cancelled;
 * one being executed may have happened (`unknown`, never run again); one waiting is kept (`keep`: still to be checked
 * against who is placed now) only when it is this install's from the run before, unexpired, durable, its incarnation
 * known, its provider and operation at its version declared, and its blobs all there. Otherwise it ends, saying why.
 */
export function restartFate(record: ApprovalRecord & { data?: unknown }, context: RestartContext): RestartFate {
  switch (record.state) {
    case "preparing":
      return ended("cancelled", "preparing");
    case "executing":
      return ended("unknown", "executing");
    case "pending":
      if (context.lastRun === undefined || record.run !== context.lastRun) return ended("cancelled", "lineage");
      if (record.expiresAt <= context.now) return ended("expired", "expired");
      if (!record.durable || record.basis === undefined) return ended("cancelled", "not-durable");
      // Who asked is checked again before it runs: a record that cannot say which life of its bot asked never does.
      if (record.incarnation === undefined) return ended("cancelled", "no-incarnation");
      if (!context.provider(record.provider)) return ended("cancelled", "no-provider", noProviderDetail(record.data));
      if (!context.operation(record.provider, record.operation, record.operationVersion)) return ended("cancelled", "no-operation");
      if (!context.blobs(record)) return ended("cancelled", "no-blob");
      return { fate: "keep" };
    default:
      return { fate: "unchanged" };
  }
}

/**
 * Raised by an executor when definitely nothing happened: before the first byte went to the provider, or on a refusal
 * the provider guarantees had no effect. The record ends `failed`, with this message. Anything else an executor throws
 * once the record is claimed ends it `unknown`.
 */
export class NotDone extends HouseholdError {
  readonly [HOUSEHOLD_BRAND]: Brand = "NotDone";
}

/**
 * Raised by an executor when it may have happened, with its provider's own words for what to check (an email SMTP may
 * have accepted): the record ends `unknown` with this message instead of the general one. Its words are Household's
 * own fixed text, never anything a server, a provider or a bot said.
 */
export class MayHaveHappened extends HouseholdError {
  readonly [HOUSEHOLD_BRAND]: Brand = "MayHaveHappened";
}

/**
 * Returned by an executor once its change happened, when something follows that is not the change itself (an email
 * accepted by SMTP, then its copy appended to Sent): the record is committed `done` with `result` at once, so a crash
 * during what follows never makes it `unknown` (and never invites it again); then `afterwards` runs, and what it
 * returns replaces the result and adds a detail (the follow-up failed). The detail is Household's own fixed text, never
 * anything a server, a provider or a bot said. Its caller's call ends once `afterwards` is over.
 */
export class DoneThen {
  readonly [HOUSEHOLD_BRAND]: Brand = "DoneThen";
  constructor(readonly result: unknown, readonly afterwards: () => Promise<{ result?: unknown; detail?: string } | undefined>) {}
}

/**
 * One kind of change a provider makes on approval, declared without the provider running (its kind is known even when
 * it could not be made): what its content is, what the owner is shown, and the request rebuilt from it. `request` is
 * deterministic: the same content and `seed` (the record's id) give the same request, byte for byte.
 */
export interface ApprovalOperationDescriptor<C = unknown> {
  provider: string;
  id: string;
  version: number;
  keys: ApprovalKeyNamespace;
  /** Strict: what was stored is parsed again with it before anything is executed. */
  content: ZodType<C>;
  /** Its own words for the owner's card; none (or a throw) when it has none for this content: the generic card then. */
  preview(content: C, blobs: readonly ApprovalBlobInfo[]): ApprovalPreview | undefined;
  request(content: C, seed: string, blobs: readonly ApprovalBlob[]): unknown;
}

/** What an executor is given of its record: data only, never the call that asked. */
export interface ApprovalContext {
  /** The record's id: the seed of its request. */
  id: string;
  house: string;
  agent: string;
  incarnation?: string;
  connection?: string;
  accountId: string;
  account: string;
}

/**
 * How a provider carries out one operation, bound when the provider runs (and again when it is made again):
 * - `prepare`: from the bot's parameters, the content and its blobs (the owner is shown the descriptor's `preview` of
 *   them, never anything else);
 * - `authorize`: synchronous, right before the claim: throws a `HouseholdError` when the change may not happen now (its
 *   connection gone, its bot unbound, writing turned off, another account);
 * - `recheck`: before that, what may have changed outside (a draft edited since);
 * - `execute`: the change itself; `NotDone` when nothing happened, anything else is an unknown outcome.
 */
export interface ApprovalExecutor<P = unknown, C = unknown> {
  /** None when its provider prepares the content as the bot asks (its own call), the service never preparing it. */
  prepare?(context: ApprovalContext, params: P, signal: AbortSignal): Promise<{ content: C; blobs: ApprovalBlob[] }>;
  /** Why it cannot be decided now (its provider not working), in the owner's words; nothing while it can. */
  unavailable?(context: ApprovalContext): string | undefined;
  authorize(context: ApprovalContext): void;
  recheck?(context: ApprovalContext, content: C, signal: AbortSignal): Promise<void>;
  /**
   * A plugin's operation (p4-design.md §3.7): synchronous, with no IO, after `recheck` and again right before the claim:
   * the request built now from the record's content and blobs, checked against its `pin` (the record's `data.pin`, none
   * when it has none): throws a `HouseholdError` when it may not be carried out under the code running now, or would
   * not send exactly what the owner approved. What it returns is what `execute` is given as `built`.
   */
  build?(context: ApprovalContext, content: C, blobs: readonly ApprovalBlob[], pin: ApprovalPin | undefined): unknown;
  /** `built`: what `build` returned right before the claim (an executor with `build` only). */
  execute(context: ApprovalContext, content: C, blobs: readonly ApprovalBlob[], signal: AbortSignal, built?: unknown): Promise<unknown>;
}

/**
 * Why a card is not up, in one of a few fixed classes (`CardDelivery.problem`): all a bot is ever told of it, never a
 * messenger's own words. `refused`: the messenger refused the post; `unreachable`: it could not be reached;
 * `rate-limited`: it asked Household to wait; `uncertain`: no answer in time, so the post may still have gone;
 * `channel-closed`: its channel closed (a reload) while the card was on its way or up; `nowhere`: there was no chat to
 * post it in; `failed`: any other failure.
 */
export type CardProblem = "refused" | "unreachable" | "rate-limited" | "uncertain" | "channel-closed" | "nowhere" | "failed";

/** Each `CardProblem` in words: the same for the owner and the bot (fixed text, nothing of the messenger's). */
export const CARD_PROBLEM_WORDS: Record<CardProblem, string> = {
  refused: "the messenger refused the post", unreachable: "the messenger could not be reached", "rate-limited": "the messenger asked Household to wait",
  uncertain: "the messenger's answer was unclear. If you see the latest card, try it. If its buttons don't work, decide in Approvals", "channel-closed": "its chat channel closed (a reload) while the card was on its way or up",
  nowhere: "there was no chat to post it in", failed: "the post failed",
};

/**
 * Where the card asking the owner for a waiting record stands when no card that can be answered is up in a chat
 * (`ApprovalView.card`), apart from the decision, which this never touches: `unconfirmed`, its post has not been
 * confirmed (longer than a post takes, or no answer in time); `failed`, its post failed (`problem`), tried again at
 * `retryAt`; `none`, no card for it that can be answered is up or being posted (none could be put anywhere, or Household
 * restarted and no fresh card could go where the first one was). `attempts`: posts tried this run. `resendable`: a fresh
 * card can be asked for now (the admin, `house approvals resend`, its bot asking again); else from `resendAt`, when
 * given. `detail`: the owner's views only, the messenger's own words with secrets taken out; a bot never gets it.
 */
export interface CardDelivery {
  state: "unconfirmed" | "failed" | "none";
  problem?: CardProblem;
  detail?: string;
  attempts: number;
  retryAt?: string;
  /** A post of it is under way again, or scheduled (`retryAt`). */
  retrying?: true;
  resendable: boolean;
  resendAt?: string;
}

/** A card not delivered, in words built from its class alone (never `detail`): what the admin, `house approvals` and the bot's status say first. */
export function cardDeliveryWords(card: Pick<CardDelivery, "state" | "problem" | "retrying">): string {
  const why = card.problem !== undefined ? `: ${CARD_PROBLEM_WORDS[card.problem]}` : "";
  if (card.state === "unconfirmed") return `Card not delivered yet: Household could not confirm its card is up in the chat${why}`;
  if (card.state === "none") return "Card not delivered: no card for it that can be answered is up in a chat";
  return `Card not delivered${why}${card.retrying ? "; Household is trying again" : ""}`;
}

/** What the owner can do about a card not delivered, besides deciding: resend it now, from a time, or not at all. */
export function cardResendWords(card: Pick<CardDelivery, "resendable" | "resendAt">, command: string, timezone?: string): string {
  if (card.resendable) return `its card can be resent (${command})`;
  if (card.resendAt !== undefined) return `its card can be resent from ${clockSeconds(new Date(card.resendAt), timezone)}`;
  return "its card can't be resent: decide it in Approvals in the admin, or with house approvals";
}

/** An approval as the admin and `house approvals` show it (`/api/approvals`): no bytes, no keys. */
export interface ApprovalView {
  id: string;
  provider: string;
  /** The provider's name for the owner ("Email"). */
  providerLabel: string;
  operation: string;
  house: string;
  agent: string;
  /** The bot's title as the owner set it. */
  agentTitle: string;
  account: string;
  policy: "approval" | "auto";
  preview: ApprovalPreview;
  blobs: readonly ApprovalBlobInfo[];
  /** In full: a decision sends it back. */
  fingerprint: string;
  state: ApprovalState;
  /** Kept at a start and not yet checked against who runs now: no decision until it is. */
  checking?: true;
  /** Waiting, with no card confirmed up in a chat: where its card stands (`CardDelivery`); none once one is up. */
  card?: CardDelivery;
  detail?: string;
  decidedBy?: ApprovalDecider;
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
  endedAt?: string;
}
