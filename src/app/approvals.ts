import { createHash, randomBytes } from "node:crypto";
import { HouseholdError, isBranded, ownValue } from "../core/errors";
import { CARD_TAGS_KEPT, NotDone, OPEN_STATES, cardTagsOf, isCard, pinOf, RESTART_DETAIL, type AdoptedPost, type CardTag, type CardDelivery, type CardProblem, type ApprovalPin, type DoneThen, type RestartReason, type ApprovalBlob, type ApprovalBlobInfo, type ApprovalContext, type ApprovalDecider, type ApprovalExecutor, type ApprovalOperationDescriptor, type ApprovalState, type StoredCard } from "../core/approval-records";
import { clockSeconds } from "../core/approvals";
import { basisBlobs, type ApprovalChange, type ApprovalStore, type StoredApproval } from "../infra/approval-store";
import type { Admission, CallerGate } from "./revocations";

/*
 * The approvals' service (p2-design.md §2.5): every record's state goes through it once it is made. A decision, from
 * a chat card or the admin, is taken here only: refused at once when it cannot be (not waiting any more, expired, not
 * what the owner saw, being decided, Household stopping, its provider not working: the record stays as it was), else
 * held in memory (the deciding lock) while what may have changed outside is checked again, then claimed in one step
 * with no wait in between. Whoever claims it, the execution happens once; an approval is never retried.
 *
 * A durable record is carried out by name (p2-design.md §2.2): its provider's executor for its operation and version,
 * bound when the provider is made (`bind`), given the content its basis holds (parsed with the operation's strict
 * schema) and its blobs, never anything else; a restart keeps it. Another is carried out by a continuation of this run
 * (`InRunExecutor`): a record a continuation no longer holds cannot be decided (nothing here could carry it out).
 */

/** How a record of this run is carried out: its provider's code, bound to the request as the bot made it. */
export interface InRunExecutor {
  /** Why it cannot be decided now (its provider not working), in the owner's words; nothing while it can. */
  unavailable?(): string | undefined;
  /** What may have changed outside since the owner saw it (a draft edited): throws a `HouseholdError` saying what. */
  recheck?(signal: AbortSignal): Promise<void>;
  /** Synchronous, right before the claim: throws a `HouseholdError` when it may not happen now (its bot lost access). */
  authorize(): void;
  /** The change itself. `NotDone`: definitely nothing happened (failed); anything else thrown: it may have (unknown). */
  execute(signal: AbortSignal): Promise<unknown>;
}

/** A record's end as its caller in this run sees it: the record, the result as executed, the error that ended it. */
export interface ApprovalEnd {
  record: StoredApproval;
  result?: unknown;
  error?: unknown;
}

export type Decision = "approve" | "deny";

/** Why a decision was not taken; the record is as it was. `closed`: it no longer waits (a card shows it is over). */
export type DecisionRefusal = { refused: "not-waiting" | "expired" | "changed" | "deciding" | "stopped" | "unavailable" | "starting"; words: string; closed: boolean };

/**
 * What became of a decision: taken (approved: claimed, being executed; denied), refused (`DecisionRefusal`), or taken
 * and then ended by a check after it (`ended`: cancelled, nothing done, with why).
 */
export type DecisionResult = { taken: "approved" | "denied" } | DecisionRefusal | { ended: ApprovalState; detail: string };

/** What a decision says of who took it: never a session. */
export type DecisionBy = ApprovalDecider & { fingerprint?: string };

/** What the service keeps of a record of this run besides its row. */
interface Live {
  executor: InRunExecutor;
  /** Aborted when the record is withdrawn (its call, its bot's admission, its expiry while prepared, a stop). */
  controller: AbortController;
  /** Aborted when it is decided or ends: the chat's card asking for it closes (its end is written by its caller). */
  asking: AbortController;
  /** When the decision holding it was taken (the deciding lock); none while it is not being decided. */
  lockedAt?: number;
  /** The expiry came while it was being decided: looked at again as the lock is released. */
  expiredLocked?: boolean;
  cancelExpiry?: () => void;
  ended: PromiseWithResolvers<ApprovalEnd>;
  /** Its workspace: what its bytes count against. */
  house: string;
  /** What it holds in memory (an upload's bytes, before its provider runs it by name): counted by the caps. */
  bytes: number;
  result?: unknown;
  error?: unknown;
  /** Withdrawn because Household stops (`withdraw` with `stopping`): it ends as a restart ends it, saying so. */
  stopping?: boolean;
  /** Withdrawn for a cause of its own (its plugin turned off): what it is cancelled with, by its decision's check too. */
  withdrawnWith?: string;
  release(): void;
}

/** What waiting records carry (`ApprovalBlobStore`): their files, kept apart from the database. */
export interface ApprovalBlobs {
  put(approval: string, blobs: readonly ApprovalBlob[]): void;
  get(approval: string): ApprovalBlob[];
  delete(approval: string): void;
  sweep(open: readonly string[]): string[];
  bytes?(of?: readonly string[]): number;
}

/** What a decision is refused with while the provider that would carry it out is not working (or not made). */
export const NOT_WORKING = "Its connector is not working now: try again once it works. Nothing was done.";
/** What a record ends with when what would be done is not what the owner was shown (its basis, its blobs). */
export const NOT_WHAT_WAS_SHOWN = "What would be done is no longer what you approved; nothing was done.";

export interface ApprovalServiceOptions {
  store: ApprovalStore;
  /** The admission every durable record of this run is checked against before it is claimed (`revocations`). */
  gate?: CallerGate;
  now?: () => number;
  /** Runs `run` after `ms` (a timer); returns how to cancel it. */
  after?: (ms: number, run: () => void) => () => void;
  /** Redacted already: what states a record moved through, never what it carries. */
  log?: (line: string) => void;
  /** The blobs' store (none: it could not be opened; nothing that needs blobs is taken). */
  blobs?: () => ApprovalBlobs | undefined;
  /** Household's timezone: what times it tells are in (when a card can be resent), as its cards tell them. */
  timezone?: () => string | undefined;
  /**
   * A card of `record` was posted in this run (`cardPosted`): its channel takes posts again, so cards an earlier run left
   * open there may be closed now (the daemon's `closeOldCards`, tried again).
   */
  cardUp?: (record: StoredApproval) => void;
  /**
   * The card of `record`, which waits with no card of this run asking for it (Household restarted since its newest post,
   * whose answer was lost), asked again by its provider as a fresh card after a restart is (`adoptCard` in
   * connector-writes.ts), on `post`, a post a press named by its tag, taken as the card. Never a fresh post: a card is
   * not resent after a restart. Resolves to whether it was taken (the chat follows it); undefined when no provider has it.
   */
  adoptCard?: (record: StoredApproval, post: AdoptedPost) => Promise<boolean> | undefined;
  /**
   * Writes how `record` ended on `post`, a post of its card a press named by its tag after it ended elsewhere (the post's
   * answer was lost, so its end could not be written on it then): its outcome, its buttons gone, as any card that has
   * ended shows it (the daemon: `oldCardClosing` through the chat's `closeCard`). Resolves to whether it was written.
   */
  closeTagged?: (record: StoredApproval, post: AdoptedPost) => Promise<boolean>;
}

/**
 * How much may wait at once (p2-design.md §3): changes open (being prepared, waiting, under way) per bot and per
 * workspace, and the bytes they hold (in memory, or as blobs) per workspace and in all. Past one, a new one is refused:
 * one bot can never crowd out another's, nor one workspace the rest.
 */
export const APPROVAL_CAPS = { perBot: 5, perWorkspace: 20, workspaceBytes: 64 * 1024 * 1024, totalBytes: 256 * 1024 * 1024 } as const;

/** How long after its record's expiry an old card is still tried (its channel back by then): a day. */
export const CARD_GRACE_MS = 24 * 60 * 60_000;
/** The daily sweep's period. */
export const SWEEP_MS = 24 * 60 * 60_000;
/** The longest a timer waits in one go (a later expiry is looked at again then). */
const TIMER_MAX = 2 ** 31 - 1;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
/** How much of a blob is hashed at a time (p2-design.md §3): a large file is never hashed as one copy of itself. */
export const HASH_CHUNK = 1024 * 1024;
/** A blob's sha256, hashed `HASH_CHUNK` at a time over views of its bytes (no copy). */
export function chunkedSha256(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  for (let at = 0; at < bytes.length; at += HASH_CHUNK) hasher.update(bytes.subarray(at, at + HASH_CHUNK));
  return hasher.digest("hex");
}
const ENDED: readonly ApprovalState[] = ["done", "failed", "unknown", "denied", "cancelled", "expired"];
/** Whether `error` says the store's database is closed (bun:sqlite's words): what a timer outliving its store meets. */
const storeGone = (error: unknown): boolean => error instanceof RangeError && /closed database/i.test(error.message);

/** A blob a record carries is not stored as its basis says (gone, or not what it was). */
class MissingBlob extends Error {}

/**
 * How long a card's post may take before it shows as not confirmed (`CardDelivery` `unconfirmed`): a messenger's own
 * time-out for a post, or a short rate-limit wait. Nothing is posted again for it by itself meanwhile, nor for a post
 * its messenger did not answer in time (`uncertain`): either may still land. Only a resend gives it up for a fresh one.
 */
export const CARD_CONFIRM_MS = 30_000;
/** How long after a failed post a resend may be asked for, at the least (longer when its messenger asked to wait). */
export const CARD_RESEND_GAP_MS = 15_000;
/** How often its bot asking again may resend one request's card, at most (the owner's resends are not counted). */
export const BOT_RESEND_MS = 60_000;

/**
 * One post of a waiting record's card, as what asks the owner reports it (`ApprovalCardHooks.delivery`): being posted
 * (`abandon`: given up, for a fresh one at once, when one is asked for while it hangs), or not posted (`problem`, its
 * class, and `detail`, its messenger's words already redacted; `retryAt`, when it is tried again by itself, none when it
 * is not; `waitMs`, the least its messenger asked to wait; `again`: try now), or over (nothing more is posted for it).
 * `adopt`: a press named this post's tag (`ApprovalService.pressTagged`) on `post`: it is taken as its card (a post being
 * made given up for it); resolves once it is up and followed, or not.
 */
export type CardAttempt =
  | { attempt: number; posting: true; abandon(): void; adopt?(post: AdoptedPost): Promise<boolean> }
  | { attempt: number; posting: false; problem: CardProblem; detail: string; retryAt?: number; waitMs?: number; again(): void; adopt?(post: AdoptedPost): Promise<boolean> }
  /** Nothing more is posted for it (closed, or a fresh card after a restart that can't go where the first one was). */
  | { attempt: number; over: true };

/** Whether a card may be posted for a record now (`ApprovalService.cardAskable`): it waits, it is being decided, or neither. */
export type CardAskable = "yes" | "deciding" | "no";

/** What a resend of a card came to (`ApprovalService.resendCard`): posted again now, or why not, in the owner's words. */
export type CardResend = { resent: true } | { refused: string };

/** What a press on a card whose request is being decided right now is told: its buttons stay. */
const BEING_DECIDED = "It is being decided already";
/** What a press naming a card's tag is told when its post can't be taken as the card now: its buttons stay. */
const TAG_NOT_TAKEN = "Household can't take this card right now: try again, or decide in Approvals";
/** What a press naming a card's tag is told when it could not be looked up: its buttons stay. */
const TAG_LOOKUP_FAILED = "Household couldn't look this card up: try again in a moment";

/** What a withdrawal says (its call ended, its bot's access was revoked, it expired while prepared); a stop says Household restarted. */
export const WITHDRAWN = "Approval expired, access was revoked or the call was cancelled.";

export class ApprovalService {
  private readonly store: ApprovalStore;
  private readonly now: () => number;
  private readonly after: (ms: number, run: () => void) => () => void;
  private readonly log: (line: string) => void;
  private readonly live = new Map<string, Live>();
  /** The executors of durable records and their operations, by `provider/operation@version`: bound while their provider is made. */
  private readonly bound = new Map<string, { descriptor: ApprovalOperationDescriptor; executor: ApprovalExecutor; owner: string }>();
  private stopped = false;
  private stopSweep?: () => void;
  /**
   * Records an earlier run left waiting, kept by the start's claim and not yet checked against who runs now (`adopt`,
   * at the end of the first reload): none of them can be decided meanwhile.
   */
  private readonly checking = new Set<string>();
  /**
   * Records an earlier run left waiting that the first reload did not adopt, because what would carry them out has not
   * been checked against the code running now (a plugin's carry-over, p4-design.md §3.7): by id, why they can't be
   * decided meanwhile, and how to cancel their expiry. They expire as any waiting record; `adoptDeferred` adopts them.
   */
  private readonly deferred = new Map<string, { words: string; cancelExpiry: () => void }>();
  /** The cards being closed (`closeOldCards`): one pass after another. */
  private closing: Promise<number> = Promise.resolve(0);
  /**
   * The card of each waiting record of this run that is not confirmed up yet: its last post as reported (`cardAttempt`),
   * when it was, and why the one before failed (a retry under way still says it). Gone once a card is up or it ends.
   */
  private readonly attempts = new Map<string, Exclude<CardAttempt, { over: true }> & { at: number; failed?: { problem: CardProblem; detail: string } }>();
  /**
   * The card of each waiting record of this run that is up and can be answered now, by its ref: what counts as delivered
   * whether or not its record could keep it (a failed save is tried again). Gone once another post starts or it ends.
   */
  private readonly upCards = new Map<string, string>();
  /** When its bot last resent each record's card (`resendCard` by `bot`): at most once per `BOT_RESEND_MS`. */
  private readonly botResends = new Map<string, number>();
  /** The post each record's card is being taken as now (`pressTagged`), by id: a second press on it waits for the first. */
  private readonly adopting = new Map<string, { ref: string; done: Promise<boolean> }>();
  /**
   * The records whose card was resent (`resendCard`) and whose fresh post has not started yet: their current post is
   * given up already, so a press naming its tag meanwhile is a press on a replaced card.
   */
  private readonly superseding = new Set<string>();

  constructor(private readonly options: ApprovalServiceOptions) {
    this.store = options.store;
    this.now = options.now ?? Date.now;
    // A waiting approval's timer never keeps the process alive: it is the record's, not the process'.
    this.after = options.after ?? ((ms, run) => { const timer = setTimeout(run, ms); timer.unref?.(); return () => clearTimeout(timer); });
    this.log = options.log ?? (() => {});
  }

  /** This run's id: what every record made now carries. */
  get run(): string { return this.store.run; }

  /**
   * The executor of a provider's operation at a version, bound as its provider is made (again as it is made again):
   * what its durable records are carried out by. `owner` is whose code it is (`core`, or `plugin:<id>`): the same owner
   * binding the key again replaces its own executor (its next generation), and any other owner is refused, with a throw,
   * so no plugin ever carries out what another owner's records were approved for (D15). Returns how to unbind it (only
   * itself).
   */
  bind(descriptor: ApprovalOperationDescriptor, executor: ApprovalExecutor, owner: string): () => void {
    const key = `${descriptor.provider}/${descriptor.id}@${descriptor.version}`;
    const held = this.bound.get(key);
    if (held && held.owner !== owner) throw new HouseholdError(`${key} is carried out by ${held.owner === "core" ? "Household itself" : held.owner}: ${owner} may not carry it out too`);
    const entry = { descriptor, executor, owner };
    this.bound.set(key, entry);
    return () => { if (this.bound.get(key) === entry) this.bound.delete(key); };
  }

  /**
   * A new record of this run (`preparing`), carried out by `executor`, or (none given) a durable one by its operation's
   * bound executor, checked against `admission` before it is claimed. Withdrawn (cancelled, nothing done) when `signals`
   * abort while it is prepared or waits: its call, its bot's admission; and at its expiry.
   */
  create(record: StoredApproval, executor: InRunExecutor | undefined, signals: readonly AbortSignal[] = [], admission?: Admission): void {
    if (!executor && !record.durable) throw new Error(`approval ${record.id}: no executor for a record that is not durable`);
    if (this.stopped) throw new HouseholdError("Approvals are stopped: Household is stopping");
    const open = this.store.list({ house: record.house }).filter((each) => OPEN_STATES.includes(each.state));
    if (open.filter((each) => each.agent === record.agent).length >= APPROVAL_CAPS.perBot) throw new HouseholdError(`You have ${APPROVAL_CAPS.perBot} changes waiting for approval or under way already: wait for them to end, or cancel one, before asking for another. Nothing was done.`);
    if (open.length >= APPROVAL_CAPS.perWorkspace) throw new HouseholdError(`Your workspace has ${APPROVAL_CAPS.perWorkspace} changes waiting for approval or under way already: wait for them to end before asking for another. Nothing was done.`);
    this.store.insert(record);
    this.logMove(record, undefined, record.state);
    this.track(record, executor ?? this.byName(record.id, admission), signals);
  }

  /**
   * The records the start's claim kept (`ApprovalStore.claimStart`): waiting from the run before, not yet checked
   * against who runs now. Until `adopt` checks them, a decision on one is refused (Household is still starting).
   */
  keep(ids: readonly string[]): void {
    for (const id of ids) this.checking.add(id);
  }

  /** Whether the record is one kept by the start and not yet checked (`keep`): shown as checking, not decidable. */
  isChecking(id: string): boolean {
    return this.checking.has(id);
  }

  /**
   * The kept records checked against who runs now, once the first reload placed the bots (p2-design.md §4): one whose
   * bot is gone, revoked, replaced or paused (`check` says why) is cancelled; the others wait again as this run's,
   * carried out by name, each on a fresh admission of its bot (a revocation from now on cancels it) and its expiry.
   * Returns the ids kept waiting.
   */
  adopt(check: (record: StoredApproval) => string | undefined, defer?: (record: StoredApproval) => string | undefined): string[] {
    const adopted: string[] = [];
    for (const id of [...this.checking]) {
      this.checking.delete(id);
      const record = this.store.get(id);
      if (!record || record.state !== "pending") continue;
      // What would carry it out is not checked yet against the code running now (a plugin's carry-over): it waits,
      // undecidable, until it is (`adoptDeferred`), or until it expires. No fresh card is posted for it meanwhile.
      let held: string | undefined;
      try { held = defer?.(record); } catch { held = NOT_WORKING; }
      if (held !== undefined && !this.stopped) { this.defer(record, held); continue; }
      let why: string | undefined;
      try { why = check(record); } catch { why = "Household could not check who asked for it after the restart; nothing was done."; }
      if (why !== undefined || this.stopped) { this.end(id, ["pending"], "cancelled", why ?? WITHDRAWN); continue; }
      const admission = this.options.gate?.admit({ house: record.house, pet: record.agent });
      this.track(record, this.byName(id, admission), admission ? [admission.signal] : []);
      adopted.push(id);
    }
    return adopted;
  }

  /**
   * A record the start kept (`keep`), not checked yet, ended now for a reason of the start's (`reason`: a plugin's kind
   * whose plugin is off): cancelled with `detail`, its old card saying so. Whether it was.
   */
  cancelKept(id: string, detail: string, reason: RestartReason): boolean {
    if (!this.checking.has(id)) return false;
    return this.end(id, ["pending"], "cancelled", detail, { endReason: reason }) !== undefined;
  }

  /** A record kept waiting, undecidable (`deferred`), with `words` saying why, until it is adopted or expires. */
  private defer(record: StoredApproval, words: string): void {
    const id = record.id;
    const expire = (): void => {
      if (this.stopped || !this.deferred.has(id)) return;
      if (this.now() < record.expiresAt) { this.deferred.get(id)!.cancelExpiry = this.after(Math.min(record.expiresAt - this.now(), TIMER_MAX), expire); return; }
      this.deferred.delete(id);
      try { this.end(id, ["pending"], "expired", "Nobody decided in time; nothing was done."); } catch (error) { if (storeGone(error)) this.storeClosed(); }
    };
    this.deferred.set(id, { words, cancelExpiry: this.after(Math.min(Math.max(0, record.expiresAt - this.now()), TIMER_MAX), expire) });
  }

  /** Whether the record waits undecidable for a check of what would carry it out (`adopt`'s `defer`). */
  isDeferred(id: string): boolean {
    return this.deferred.has(id);
  }

  /**
   * The deferred records `match` takes, now that what would carry them out was checked (a plugin's carry-over ran):
   * checked against who runs now as `adopt` checks them, then waiting again as this run's. Returns the ids adopted.
   */
  adoptDeferred(match: (record: StoredApproval) => boolean, check: (record: StoredApproval) => string | undefined): string[] {
    const adopted: string[] = [];
    for (const [id, held] of [...this.deferred]) {
      const record = this.store.get(id);
      if (record && !match(record)) continue;
      held.cancelExpiry();
      this.deferred.delete(id);
      if (!record || record.state !== "pending") continue;
      let why: string | undefined;
      try { why = check(record); } catch { why = "Household could not check who asked for it after the restart; nothing was done."; }
      if (why !== undefined || this.stopped) { this.end(id, ["pending"], "cancelled", why ?? WITHDRAWN); continue; }
      const admission = this.options.gate?.admit({ house: record.house, pet: record.agent });
      this.track(record, this.byName(id, admission), admission ? [admission.signal] : []);
      adopted.push(id);
    }
    return adopted;
  }

  /**
   * A waiting record's pin rewritten (`data.pin`, p4-design.md §3.7): its plugin's new build carries it over, by proof.
   * Its other `data` kept as it is. Whether it still waited.
   */
  repin(id: string, pin: ApprovalPin): boolean {
    const record = this.store.get(id);
    if (!record || record.state !== "pending") return false;
    return this.store.update(id, ["pending"], { data: { ...record.data, pin: { ...pin } } }, this.now()) !== undefined;
  }

  /**
   * What a waiting record would be carried out from, as it is stored: its content (parsed with `descriptor`'s strict
   * schema, from its fingerprinted basis) and its blobs, each checked against the basis. `missing`: its basis or content
   * can't be read as what the owner was shown, or a blob is gone.
   */
  stored(id: string, descriptor: ApprovalOperationDescriptor): { content: unknown; blobs: ApprovalBlob[] } | { missing: "content" | "blob" } {
    const record = this.store.get(id);
    if (!record) return { missing: "content" };
    try { return this.load(record, descriptor); } catch (error) { return { missing: error instanceof MissingBlob ? "blob" : "content" }; }
  }

  /** What this run keeps of a record (`Live`): its executor, its withdrawal by `signals`, its expiry. */
  private track(record: StoredApproval, executor: InRunExecutor, signals: readonly AbortSignal[]): void {
    const controller = new AbortController(), asking = new AbortController();
    const withdraw = () => controller.abort();
    const live: Live = {
      executor, controller, asking, ended: Promise.withResolvers<ApprovalEnd>(), house: record.house, bytes: 0,
      release: () => { for (const signal of signals) signal.removeEventListener("abort", withdraw); },
    };
    this.live.set(record.id, live);
    controller.signal.addEventListener("abort", () => this.withdrawn(record.id), { once: true });
    this.expireAt(record.id, record.expiresAt);
    for (const signal of signals) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", withdraw, { once: true });
    }
  }

  get(id: string): StoredApproval | undefined { return this.store.get(id); }

  /**
   * What its record of this run holds in memory (an upload's bytes), counted against the caps with every other open
   * record's of its workspace and of all, in memory or as blobs: refused (a `HouseholdError`, nothing kept) past one.
   */
  hold(id: string, bytes: number): void {
    const live = this.live.get(id);
    if (!live) return;
    const inMemory = (house?: string) => [...this.live.entries()].filter(([other, each]) => other !== id && (house === undefined || each.house === house)).reduce((total, [, each]) => total + each.bytes, 0);
    const blobs = this.options.blobs?.();
    const open = this.store.openIds();
    const stored = (house?: string) => blobs?.bytes?.(house === undefined ? open : open.filter((each) => this.store.get(each)?.house === house)) ?? 0;
    const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MiB`;
    if (inMemory(live.house) + stored(live.house) + bytes > APPROVAL_CAPS.workspaceBytes) throw new HouseholdError(`Your workspace's changes waiting for approval hold ${mb(APPROVAL_CAPS.workspaceBytes)} of files already: wait for some to end before sending more. Nothing was done.`);
    if (inMemory() + stored() + bytes > APPROVAL_CAPS.totalBytes) throw new HouseholdError(`Changes waiting for approval hold ${mb(APPROVAL_CAPS.totalBytes)} of files in all already: wait for some to end before sending more. Nothing was done.`);
    live.bytes = bytes;
  }

  /**
   * Its record's blobs, kept (once: they never change) before it is asked for; what it held in memory for them is
   * counted as stored from then on. Throws a `HouseholdError` when they cannot be kept (nothing is then asked).
   */
  putBlobs(id: string, blobs: readonly ApprovalBlob[]): void {
    if (blobs.length === 0) return;
    const store = this.options.blobs?.();
    if (!store) throw new HouseholdError("Household can't keep this change's files now. Nothing was done.");
    store.put(id, blobs);
    const live = this.live.get(id);
    if (live) live.bytes = 0;
  }

  /** What its record of this run is withdrawn with (aborted when it is). */
  signal(id: string): AbortSignal {
    return this.live.get(id)?.controller.signal ?? AbortSignal.abort();
  }

  /** What its chat card asks with: aborted once it is decided anywhere (or ends), so the card closes. */
  askingSignal(id: string): AbortSignal {
    return this.live.get(id)?.asking.signal ?? AbortSignal.abort();
  }

  /** A change while it is prepared (its parameters as reviewed, what its card shows); never a state's. */
  prepared(id: string, change: Pick<ApprovalChange, "params" | "data" | "basis" | "fingerprint">): StoredApproval | undefined {
    return this.store.update(id, ["preparing"], change, this.now());
  }

  /**
   * A card the record was asked on, posted: up, and kept with it (to close it later, whatever happened meanwhile).
   * `reposts`: how many fresh cards were posted for it after restarts, this one included. It counts as delivered at
   * once; one its record could not keep is logged (never what it says) and kept again later, never posted again.
   */
  cardPosted(id: string, card: Omit<StoredCard, "run" | "reposts">, reposts = 0, tag?: string): void {
    this.attempts.delete(id);
    // Up for one that still waits (one landing after its request ended is only kept, to be closed with its end).
    if (this.live.has(id) || this.store.get(id)?.state === "pending") this.upCards.set(id, card.ref);
    this.keepCard(id, { ...card, run: this.run, reposts }, 0, tag);
    // A card of an earlier run left open (its channel was down then): closed now, its channel taking posts again.
    try {
      const record = this.store.get(id);
      if (record?.cards.some((each) => each.run !== this.run && !each.closed)) this.options.cardUp?.(record);
    } catch { /* tried again at the next reload */ }
  }

  /**
   * `card` kept with its record (once), tried again after a failure at 1 s, 5 s and 30 s; never posted again. `tag`: its
   * post's card tag, which now knows its ref (a press naming it on any other post is no press on this card).
   */
  private keepCard(id: string, card: StoredCard, tries: number, tag?: string): void {
    try {
      const record = this.store.get(id);
      if (!record || record.cards.some((each) => each.ref === card.ref && each.run === card.run)) return;
      const tags = cardTagsOf(record.data);
      const known = tag !== undefined && tags.some((each) => each.tag === tag && each.ref === undefined);
      const data = known ? { data: { ...record.data, cardTags: tags.map((each) => (each.tag === tag ? { ...each, ref: card.ref } : each)) } } : {};
      this.store.update(id, [record.state], { cards: [...record.cards, card], ...data }, this.now());
    } catch (error) {
      if (storeGone(error) || this.stopped) return;
      const wait = [1_000, 5_000, 30_000][tries];
      this.log(`approval ${id.slice(0, 8)}: its card is up, but its record could not keep it (${error instanceof Error ? error.name : "error"}); ${wait === undefined ? "not tried again: its card may be left with its buttons after a restart" : "tried again shortly"}`);
      if (wait !== undefined) this.after(wait, () => this.keepCard(id, card, tries + 1, tag));
    }
  }

  /**
   * A post of a waiting record's card, as what asks the owner reports it (`CardAttempt`): what its record shows of its
   * card until one is up (`cardDelivery`), and how a resend reaches it (`resendCard`). A failed one is logged by its
   * class only (the chat's own line says more). Nothing here touches its decision.
   */
  cardAttempt(id: string, attempt: CardAttempt): void {
    // Another post started (or none will): the card that was up, if any, is not the one to answer any more.
    this.upCards.delete(id);
    if ("over" in attempt || attempt.posting) this.superseding.delete(id);
    const record = this.store.get(id);
    if (record?.state !== "pending" || "over" in attempt) { this.attempts.delete(id); return; }
    const before = this.attempts.get(id);
    const failed = attempt.posting ? (before?.posting === false ? { problem: before.problem, detail: before.detail } : before?.failed) : undefined;
    const kept = attempt.posting ? attempt : { ...attempt, detail: attempt.detail.slice(0, 300) };
    this.attempts.set(id, { ...kept, at: this.now(), ...(failed !== undefined ? { failed } : {}) });
    if (!attempt.posting) this.log(`approval ${id.slice(0, 8)} ${record.provider} ${record.operation} ${record.house}/${record.agent}: its card was not posted (try ${attempt.attempt}, ${attempt.problem}${attempt.retryAt === undefined ? ", not tried again by itself" : ""})`);
  }

  /**
   * A token for the post of `id`'s card about to be made where `where` says (`Choices.tag`): kept with its record first
   * (`CardTag`, the newest `CARD_TAGS_KEPT`), so a press naming it after a restart still finds it. Undefined (the post
   * goes without one) when the record no longer waits or could not keep it. Never logged: it answers the card.
   */
  cardTag(id: string, where: Pick<CardTag, "channel" | "place" | "split" | "number">): string | undefined {
    try {
      const record = this.store.get(id);
      if (record?.state !== "pending") return undefined;
      const tag = randomBytes(16).toString("base64url");
      const tags: CardTag[] = [...cardTagsOf(record.data), { tag, channel: where.channel, place: where.place, split: where.split, ...(where.number !== undefined ? { number: where.number } : {}), run: this.run }].slice(-CARD_TAGS_KEPT);
      return this.store.update(id, ["pending"], { data: { ...record.data, cardTags: tags } }, this.now()) ? tag : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * An owner's press through channel `channel` (its key) of workspace `house` on post `ref`, which the chat knows nothing
   * of, naming card tag `tag`. `taken`: the tag is the current post's of a record still waiting, made through that channel
   * and never confirmed as another post, and `ref` is now taken as its card (up, followed: the press goes on to it, through
   * the owner's decision as any press on it). `words`: what the press is told (`ended`: its record no longer waits; else it
   * can't be decided yet). Undefined: no card of any record (a forged or unknown tag, another channel's, an older post's,
   * another post's): as any post no longer answered.
   */
  async pressTagged(house: string, channel: string, tag: string, ref: string): Promise<{ taken: true } | { words: string; ended?: true } | undefined> {
    let record: StoredApproval | undefined;
    // A lookup that failed is no answer: its card is left as it is, to be pressed again.
    try { record = this.store.byCardTag(house, tag); } catch { return { words: TAG_LOOKUP_FAILED }; }
    const tags = record ? cardTagsOf(record.data) : [];
    const entry = tags.find((each) => each.tag === tag);
    if (!record || !entry || entry.channel !== channel) return undefined;
    if (record.state === "preparing") return undefined;
    if (record.state !== "pending") return this.endedTagged(record, entry, ref);
    // Only its newest post (a resend gave the older ones up, the one just asked for too), and only as the post it is, once known.
    if (tags.at(-1)!.tag !== tag || (entry.ref !== undefined && entry.ref !== ref) || this.superseding.has(record.id)) return undefined;
    // Still waiting, but not to be taken now: said so, its buttons left for a later press.
    if (this.checking.has(record.id)) return { words: "Household is still starting: decide in a moment" };
    const deferred = this.deferred.get(record.id);
    if (deferred) return { words: deferred.words };
    if (this.stopped) return { words: "Household is stopping: decide once it runs again" };
    if (this.live.get(record.id)?.lockedAt !== undefined) return { words: BEING_DECIDED };
    if (this.upCards.has(record.id)) return undefined;
    if (!this.live.has(record.id)) return { words: TAG_NOT_TAKEN };
    const under = this.adopting.get(record.id);
    if (under) return under.ref !== ref ? undefined : (await under.done) ? { taken: true } : this.notTaken(record.id);
    const post: AdoptedPost = { tag, channel, place: entry.place, ref, split: entry.split, ...(entry.number !== undefined ? { number: entry.number } : {}) };
    // This run's post of it (being made, or failed), else (none since a restart) its card asked again on that post.
    const last = this.attempts.get(record.id);
    const adoption = last?.adopt ? last.adopt(post) : last === undefined ? this.options.adoptCard?.(record, post) : undefined;
    if (!adoption) return { words: TAG_NOT_TAKEN };
    const done = adoption.catch(() => false);
    this.adopting.set(record.id, { ref, done });
    try { return (await done) ? { taken: true } : this.notTaken(record.id); } finally { if (this.adopting.get(record.id)?.done === done) this.adopting.delete(record.id); }
  }

  /**
   * A press naming the tag of a card whose record ended (decided in the admin or from the CLI, expired…) on a post of it
   * (`ref`, the one its tag was given to, if that was ever learned): how it ended is written on that post as on any card
   * that has ended (`closeTagged`), and the press told where it was decided. Where that can't be written, the chat at
   * least takes its buttons away, saying where it was decided (`ended`).
   */
  private async endedTagged(record: StoredApproval, entry: CardTag, ref: string): Promise<{ words: string; ended?: true }> {
    const words = endedWords(record);
    // Still being carried out: its outcome isn't known yet, so only its buttons go.
    if (!this.options.closeTagged || OPEN_STATES.includes(record.state) || (entry.ref !== undefined && entry.ref !== ref)) return { words, ended: true };
    const post: AdoptedPost = { tag: entry.tag, channel: entry.channel, place: entry.place, ref, split: entry.split, ...(entry.number !== undefined ? { number: entry.number } : {}) };
    const written = await this.options.closeTagged(record, post).catch(() => false);
    return written ? { words } : { words, ended: true };
  }

  /**
   * What a press is told whose post could not be taken as its record's card, as its record is now: how it ended (decided
   * or claimed meanwhile: its post's buttons go), or that it waits still (they stay).
   */
  private notTaken(id: string): { words: string; ended?: true } | undefined {
    let now: StoredApproval | undefined;
    // A read that failed tells nothing: its buttons stay, for a later press.
    try { now = this.store.get(id); } catch { return { words: TAG_LOOKUP_FAILED }; }
    if (!now || now.state === "preparing") return undefined;
    if (now.state !== "pending") return { words: endedWords(now), ended: true };
    return { words: this.live.get(id)?.lockedAt !== undefined ? BEING_DECIDED : TAG_NOT_TAKEN };
  }

  /**
   * The newest post of a waiting record's card when nothing of this run asks for it and its answer was lost (a restart
   * since it, or its asking over): it may be up in the chat, and answered there (`pressTagged`); it is never resent.
   */
  private lostPost(record: StoredApproval): CardTag | undefined {
    const newest = cardTagsOf(record.data).at(-1);
    return newest && newest.ref === undefined ? newest : undefined;
  }

  /**
   * The highest number a split card of a record still waiting shows («Card 3», kept with its tags): a new split card's
   * number is above it, so a card from before a restart, still answerable, never shares one. 0 when none.
   */
  highestCardNumber(): number {
    try {
      return Math.max(0, ...this.store.list().filter((record) => record.state === "pending").flatMap((record) => cardTagsOf(record.data).flatMap((each) => each.number ?? [])));
    } catch {
      return 0;
    }
  }

  /** Whether a card may be posted for `id` now: it waits for a decision, is being decided (wait), or no longer waits. */
  cardAskable(id: string): CardAskable {
    if (this.store.get(id)?.state !== "pending") return "no";
    return this.live.get(id)?.lockedAt !== undefined ? "deciding" : "yes";
  }

  /**
   * Where a waiting record's card stands when no card that can be answered is up (`CardDelivery`); undefined once one
   * is (or while its first post is within `CARD_CONFIRM_MS`), and for a record that no longer waits. Only a card this
   * run confirmed up, and still answerable, counts (`upCards`): a ref its record keeps never does. With none up and none being posted, it is
   * `none`, and can't be resent (nothing in this run knows where a card for it may go).
   */
  cardDelivery(record: StoredApproval): CardDelivery | undefined {
    if (record.state !== "pending") return undefined;
    const now = this.now();
    const last = this.attempts.get(record.id);
    const at = (ms: number) => new Date(ms).toISOString();
    // Only a card confirmed up and answerable now: the refs its record keeps are for closing them later, never proof. A
    // newest post whose answer was lost may be up, and answered by a press: not confirmed.
    if (!last) {
      if (this.upCards.has(record.id)) return undefined;
      const lost = this.lostPost(record);
      if (!lost) return { state: "none", attempts: 0, resendable: false };
      // Not resent: nothing of this run knows when its messenger lets it post again, nor whether its place still takes one.
      return { state: "unconfirmed", problem: "uncertain", attempts: 0, resendable: false };
    }
    const hung = now - last.at >= CARD_CONFIRM_MS;
    if (last.posting) {
      if (last.failed !== undefined) return { state: "failed", ...last.failed, attempts: last.attempt - 1, retrying: true, resendable: hung, ...(hung ? {} : { resendAt: at(last.at + CARD_CONFIRM_MS) }) };
      return hung ? { state: "unconfirmed", attempts: last.attempt, resendable: true } : undefined;
    }
    // A resend no sooner than the gap after it failed, nor than its messenger asked.
    const from = last.at + Math.max(CARD_RESEND_GAP_MS, last.waitMs ?? 0);
    return {
      state: last.problem === "uncertain" ? "unconfirmed" : "failed", problem: last.problem, detail: last.detail, attempts: last.attempt,
      ...(last.retryAt !== undefined ? { retryAt: at(last.retryAt), retrying: true as const } : {}),
      resendable: now >= from, ...(now >= from ? {} : { resendAt: at(from) }),
    };
  }

  /**
   * A fresh card for a waiting record whose card is not up: posted now (its post failed), or in place of a post that
   * hangs past `CARD_CONFIRM_MS` (given up first); never sooner than `cardDelivery` says (`resendAt`), and at most once a
   * `BOT_RESEND_MS` when its bot asks (`by`). Never a decision: whichever card or page decides it, it runs once.
   */
  resendCard(id: string, by: "owner" | "bot" = "owner"): CardResend {
    const record = this.store.get(id);
    if (record?.state !== "pending") return { refused: "It no longer waits for a decision" };
    const delivery = this.cardDelivery(record), last = this.attempts.get(id);
    if (!delivery) return { refused: last ? "Its card is being posted now" : "Its card is up in the chat already" };
    if (!last) return { refused: "No card can be posted for it now: decide it in Approvals (or with house approvals)" };
    // A press is taking a post of it as the card now: that is its card, unless it can't be (then resend).
    if (this.adopting.has(id)) return { refused: "Its card was just pressed: wait a moment" };
    if (!delivery.resendable) return { refused: delivery.resendAt !== undefined ? `Its card can be resent from ${clockSeconds(new Date(delivery.resendAt), this.options.timezone?.())}` : "Its card is being posted now" };
    if (by === "bot") {
      const lastAsked = this.botResends.get(id);
      if (lastAsked !== undefined && this.now() - lastAsked < BOT_RESEND_MS) return { refused: "Its card was resent a moment ago" };
      this.botResends.set(id, this.now());
    }
    // Its current post given up now: a press naming its tag before the fresh one starts is on a replaced card.
    this.superseding.add(id);
    if (last.posting) last.abandon();
    else last.again();
    return { resent: true };
  }

  /** A card of the record had its end written in this run: closed, never closed again after a restart. */
  cardEnded(id: string, ref: string): void {
    const record = this.store.get(id);
    if (!record?.cards.some((card) => card.ref === ref && !card.closed)) return;
    this.store.update(id, [record.state], { cards: record.cards.map((card) => (card.ref === ref ? { ...card, closed: true as const } : card)) }, this.now());
  }

  /** Prepared, now waiting for the owner (policy `approval`). False when it no longer is being prepared. */
  ask(id: string): boolean {
    return this.moveLogged(id, ["preparing"], { state: "pending" }) !== undefined;
  }

  /**
   * A change its connection makes without asking (policy `auto`): claimed and executed now. Its end, as `ended` gives.
   */
  async runAuto(id: string): Promise<ApprovalEnd> {
    const live = this.live.get(id);
    if (!live) throw new HouseholdError("Nothing here can carry this change out now; nothing was done");
    try {
      live.controller.signal.throwIfAborted();
      live.executor.authorize();
    } catch (error) {
      this.end(id, ["preparing"], "cancelled", error instanceof HouseholdError ? error.message : WITHDRAWN, undefined, error);
      return live.ended.promise;
    }
    if (!this.moveLogged(id, ["preparing"], { state: "executing", decidedBy: { via: "policy" }, decidedAt: this.now() }, "policy")) return live.ended.promise;
    void this.execute(id);
    return live.ended.promise;
  }

  /**
   * The owner's decision on a waiting record (p2-design.md §2.5): refused at once when it cannot be taken; a denial
   * ends it; an approval holds it (the deciding lock) while it is checked again, then claims it, with no wait between
   * the last check and the claim, and executes it once. From a chat card (`via: chat`) the card shows the outcome
   * itself; from anywhere else, the card asking for it closes.
   */
  async decide(id: string, decision: Decision, by: DecisionBy): Promise<DecisionResult> {
    const refusal = this.refusal(id, by.fingerprint);
    if (refusal) return refusal;
    const live = this.live.get(id)!;
    const decidedBy: ApprovalDecider = { via: by.via, ...(by.channel !== undefined ? { channel: by.channel } : {}), ...(by.person !== undefined ? { person: by.person } : {}) };
    if (decision === "deny") {
      const denied = this.end(id, ["pending"], "denied", "No owner approval was granted. Nothing changed.", { decidedBy, decidedAt: this.now() });
      if (!denied) return this.refusal(id, by.fingerprint) ?? { refused: "not-waiting", words: "No longer waiting", closed: true };
      if (by.via !== "chat") live.asking.abort();
      return { taken: "denied" };
    }
    // The deciding lock: its expiry, as the decision was taken, is what it is measured at from here on.
    const lockedAt = this.now();
    live.lockedAt = lockedAt;
    try {
      try { await live.executor.recheck?.(live.controller.signal); }
      catch (error) {
        if (this.stopped) return this.stoppedRefusal(id, live);
        // What would carry it out stopped working meanwhile (a plugin failed): refused, it waits as it did.
        const stopped = live.withdrawnWith === undefined && !live.controller.signal.aborted ? live.executor.unavailable?.() : undefined;
        if (stopped !== undefined) return { refused: "unavailable", words: stopped, closed: false };
        const detail = live.withdrawnWith ?? (error instanceof HouseholdError ? error.message : live.controller.signal.aborted ? `access was revoked or the call was cancelled. Nothing changed.` : "Approval could not be completed. Nothing changed.");
        // Withdrawn for a cause of its own (its plugin turned off): its card says that cause.
        const data = live.withdrawnWith !== undefined ? this.store.get(id)?.data : undefined;
        this.end(id, ["pending"], "cancelled", detail, { decidedBy, decidedAt: this.now(), ...(data ? { data: { ...data, cause: true } } : {}) }, error);
        return { ended: "cancelled", detail };
      }
      // From here to the claim, no wait: nothing can come between the last check and the claim.
      if (this.stopped) return this.stoppedRefusal(id, live);
      const record = this.store.get(id);
      if (!record || record.state !== "pending") return this.refusal(id, undefined) ?? { refused: "not-waiting", words: "No longer waiting", closed: true };
      if (live.controller.signal.aborted) {
        const detail = live.withdrawnWith ?? "access was revoked or the call was cancelled. Nothing changed.";
        this.end(id, ["pending"], "cancelled", detail, { decidedBy, decidedAt: this.now(), ...(live.withdrawnWith !== undefined ? { data: { ...record.data, cause: true } } : {}) });
        return { ended: "cancelled", detail };
      }
      const unavailable = live.executor.unavailable?.();
      if (unavailable !== undefined) return { refused: "unavailable", words: unavailable, closed: false };
      try { live.executor.authorize(); }
      catch (error) {
        const detail = error instanceof HouseholdError ? error.message : "Approval could not be completed. Nothing changed.";
        this.end(id, ["pending"], "cancelled", detail, { decidedBy, decidedAt: this.now() }, error);
        return { ended: "cancelled", detail };
      }
      if (record.basis !== undefined && sha256(record.basis) !== record.fingerprint) {
        const detail = "What would be done is no longer what you approved; nothing was done.";
        this.end(id, ["pending"], "cancelled", detail, { decidedBy, decidedAt: this.now() });
        return { ended: "cancelled", detail };
      }
      if (!this.store.claim(id, { fingerprint: record.fingerprint, lockedAt, decidedBy, at: this.now() })) return this.refusal(id, undefined) ?? { refused: "not-waiting", words: "No longer waiting", closed: true };
    } finally {
      live.lockedAt = undefined;
      this.unlocked(id, live);
    }
    this.logMove(this.store.get(id)!, "pending", "executing", by.via);
    if (by.via !== "chat") live.asking.abort();
    void this.execute(id);
    return { taken: "approved" };
  }

  /**
   * Withdrawn by its caller (its bot's cancel, a chat that could not ask, a preparation that failed): cancelled with
   * `detail` while it is prepared or waits and nobody is deciding it. Whether it was.
   */
  cancel(id: string, detail: string, error?: unknown): boolean {
    const live = this.live.get(id);
    if (live?.lockedAt !== undefined) return false;
    return this.end(id, ["preparing", "pending"], "cancelled", detail, undefined, error) !== undefined;
  }

  /**
   * Cancelled for a cause the owner should read on its card too (the connection it was asked on disconnected), as
   * `cancel` cancels it: its record marked so (`data.cause`), its card saying `detail`, not that the request closed.
   */
  cancelFor(id: string, detail: string): boolean {
    const live = this.live.get(id);
    const record = this.store.get(id);
    if (live?.lockedAt !== undefined || !record) return false;
    return this.end(id, ["preparing", "pending"], "cancelled", detail, { data: { ...record.data, cause: true } }) !== undefined;
  }

  /** Expired now if its time is over and nobody is deciding it (a card that closed unanswered at its end, say). */
  expireIfDue(id: string): void {
    const live = this.live.get(id);
    const record = this.store.get(id);
    if (live?.lockedAt === undefined && record?.state === "pending" && this.now() >= record.expiresAt) this.expire(id);
  }

  /**
   * Withdraws it as its call ending would: cancelled now, or by its decision's own check when it is being decided.
   * `stopping`: because Household stops: it ends as a restart ends it (`stop`), its record and card saying so.
   */
  withdraw(id: string, stopping = false, words?: string): void {
    const live = this.live.get(id);
    if (!live) return;
    if (stopping) live.stopping = true;
    if (words !== undefined) live.withdrawnWith = words;
    live.controller.abort();
  }

  /**
   * Cancelled because what would carry it out is gone for good (its plugin turned off or removed by the owner), with
   * `detail` on its record and card: at once while it is prepared, waits (in this run, kept from the run before, or
   * deferred), and by its decision's own check when it is being decided (`withdraw`'s semantics, with these words, so
   * never «isn't working»). Whether it was cancelled now.
   */
  cancelGone(id: string, detail: string): boolean {
    const live = this.live.get(id);
    if (live?.lockedAt !== undefined) { this.withdraw(id, false, detail); return false; }
    if (live) live.withdrawnWith = detail;
    return this.cancelFor(id, detail);
  }

  /** Its end, once it ends (at once for one ended already); undefined for a record this run does not carry. */
  ended(id: string): Promise<ApprovalEnd> | undefined {
    return this.live.get(id)?.ended.promise;
  }

  /**
   * The cards an earlier run posted (a restart in between) ended, each by `close` (its provider's words, its channel's
   * edit): every record's card of another run not closed yet, while its record is no older than a day past its
   * expiry. A card whose channel is not open now stays as it is, tried again at the next call (each reload). Calls run
   * one after another. Never throws; how many were closed.
   */
  closeOldCards(close: (record: StoredApproval, card: StoredCard) => Promise<boolean>): Promise<number> {
    const run = async (): Promise<number> => {
      let closed = 0;
      for (const record of this.store.list()) {
        if (this.now() > record.expiresAt + CARD_GRACE_MS) continue;
        for (const card of record.cards) {
          if (card.run === this.run || card.closed) continue;
          let done = false;
          try { done = await close(record, card); } catch { done = false; }
          if (!done) continue;
          const now = this.store.get(record.id);
          if (now) this.store.update(record.id, [now.state], { cards: now.cards.map((each) => (each.ref === card.ref && each.run === card.run ? { ...each, closed: true as const } : each)) }, this.now());
          closed++;
        }
      }
      if (closed) this.log(`approvals: ${closed} card(s) from before Household restarted closed`);
      return closed;
    };
    this.closing = this.closing.then(run, run);
    return this.closing;
  }

  /**
   * What a press on card `post` of workspace `house` is told once its record no longer waits (decided in the admin, from
   * the CLI, expired…): for every messenger, on its old buttons too. A card an earlier run posted whose record still
   * waits says where to answer now, as its closing line does (`waitingLine`): it decides nothing. Undefined for a post
   * that is no approval's card, or this run's card of one still waiting or being decided (its press goes on to it).
   * `channel`: the key of the channel the press came through; only a card that channel posted is it (D11).
   */
  endedCard(house: string, channel: string, post: string): string | undefined {
    const record = this.store.byCard(house, channel, post);
    if (!record) return undefined;
    if (record.state === "pending" || record.state === "preparing") {
      const card = record.cards.find((each) => isCard(each, channel, post));
      return card !== undefined && card.run !== this.run ? waitingLine(record, this.run) : undefined;
    }
    if (record.state === "executing") return undefined;
    return endedWords(record);
  }

  /** Every record of this run withdrawn and nothing new taken: Household is stopping. Timers stop. */
  stop(): void {
    this.stopped = true;
    this.stopSweep?.();
    for (const [id, live] of [...this.live]) {
      const record = this.store.get(id);
      // A durable one waiting, nobody deciding it, waits on: the next start keeps it. Its call is told so; its card is
      // left as it is (the next run closes it, or posts a fresh one).
      if (record?.durable && record.state === "pending" && live.lockedAt === undefined) {
        this.waitsOn(record, live);
        continue;
      }
      live.controller.abort();
    }
    // Every expiry still scheduled goes too (one being decided or carried out as it stopped kept its timer): none fires
    // into a stopped service, whose store may be closed by then.
    for (const live of this.live.values()) live.cancelExpiry?.();
    for (const held of this.deferred.values()) held.cancelExpiry();
  }

  /**
   * A durable record waiting as Household stops: it waits on (the next start keeps it), this run lets it go. Its call
   * is told so at once; its card is left as it is (the next run closes it, or posts a fresh one).
   */
  private waitsOn(record: StoredApproval, live: Live): void {
    this.attempts.delete(record.id);
    this.upCards.delete(record.id);
    this.botResends.delete(record.id);
    live.cancelExpiry?.();
    live.release();
    this.live.delete(record.id);
    live.ended.resolve({ record, error: new HouseholdError(`Household is stopping; your request is still waiting for approval (${record.id}).`) });
    live.asking.abort();
  }

  /** The daily sweep, from now on: ended records past retention dropped, blobs no open record holds dropped. */
  start(): void {
    // The next one scheduled first: a sweep that fails (its blob file gone, say) is logged, and the next day's still runs.
    const tick = () => {
      if (this.stopped) return;
      this.stopSweep = this.after(SWEEP_MS, tick);
      try { this.sweep(); } catch (error) {
        if (storeGone(error)) return this.storeClosed();
        this.log(`approvals' daily sweep failed (${error instanceof Error ? error.name : "error"}); tried again tomorrow`);
      }
    };
    this.stopSweep = this.after(SWEEP_MS, tick);
  }

  /** One sweep (the daily one): what retention drops, and blobs no open record holds. */
  sweep(): { pruned: string[]; blobs: string[] } {
    const pruned = this.store.prune(this.now());
    const blobs = this.options.blobs?.()?.sweep(this.store.openIds()) ?? [];
    if (pruned.length || blobs.length) this.log(`approvals swept: ${pruned.length} ended record(s) past retention, blobs of ${blobs.length} record(s) no longer waiting`);
    return { pruned, blobs };
  }

  /**
   * How a durable record is carried out: by its operation's bound executor (looked up at each step: a provider made
   * again binds anew), on the content its stored basis holds, parsed with the operation's strict schema, and the blobs
   * kept for it, each hashed again against the basis. Before its claim, its bot's admission as it asked (`admission`)
   * must still hold. Nothing of the call that asked is used.
   */
  private byName(id: string, admission?: Admission): InRunExecutor {
    let prepared: { content: unknown; blobs: ApprovalBlob[] } | undefined;
    /** What its executor's `build` gave right before the claim (a plugin's operation): what is carried out. */
    let built: { value: unknown } | undefined;
    const record = () => this.store.get(id);
    const context = (r: StoredApproval): ApprovalContext => ({
      id: r.id, house: r.house, agent: r.agent, accountId: r.accountId, account: r.account,
      ...(r.incarnation !== undefined ? { incarnation: r.incarnation } : {}), ...(r.connection !== undefined ? { connection: r.connection } : {}),
    });
    const resolve = (r: StoredApproval) => this.bound.get(`${r.provider}/${r.operation}@${r.operationVersion}`);
    const load = (r: StoredApproval, descriptor: ApprovalOperationDescriptor) => {
      try { return this.load(r, descriptor); } catch { throw new HouseholdError(NOT_WHAT_WAS_SHOWN); }
    };
    return {
      unavailable: () => {
        const r = record();
        if (!r) return undefined;
        const found = resolve(r);
        return found ? found.executor.unavailable?.(context(r)) : NOT_WORKING;
      },
      recheck: async (signal) => {
        const r = record();
        const found = r && resolve(r);
        if (!r || !found) throw new HouseholdError(NOT_WORKING);
        prepared = load(r, found.descriptor);
        // A plugin's operation: the request its code makes now is what the owner approved, or nothing is asked of it.
        found.executor.build?.(context(r), prepared.content, prepared.blobs, pinOf(r.data));
        await found.executor.recheck?.(context(r), prepared.content, signal);
      },
      authorize: () => {
        const r = record();
        const found = r && resolve(r);
        if (!r || !found) throw new HouseholdError(NOT_WORKING);
        if (admission && this.options.gate && !this.options.gate.admitted(admission)) throw new HouseholdError("Its bot lost its access meanwhile. Nothing changed.");
        found.executor.authorize(context(r));
        // Built again right before the claim, with no wait in between: what is carried out is exactly this.
        built = undefined;
        if (found.executor.build) {
          prepared ??= load(r, found.descriptor);
          built = { value: found.executor.build(context(r), prepared.content, prepared.blobs, pinOf(r.data)) };
        }
      },
      execute: async (signal) => {
        const r = record();
        const found = r && resolve(r);
        if (!r || !found) throw new NotDone(NOT_WORKING);
        const { content, blobs } = prepared ?? load(r, found.descriptor);
        if (found.executor.build && built === undefined) throw new NotDone(NOT_WHAT_WAS_SHOWN);
        return found.executor.execute(context(r), content, blobs, signal, ...(built ? [built.value] : []));
      },
    };
  }

  /** Its content and blobs, from what is stored, checked: anything not what the owner was shown throws (`MissingBlob` for a blob). */
  private load(r: StoredApproval, descriptor: ApprovalOperationDescriptor): { content: unknown; blobs: ApprovalBlob[] } {
    if (r.basis === undefined || sha256(r.basis) !== r.fingerprint) throw new Error("basis");
    const parsed = descriptor.content.safeParse((JSON.parse(r.basis) as { content?: unknown }).content);
    if (!parsed.success) throw new Error("content");
    const infos: ApprovalBlobInfo[] = basisBlobs(r);
    const blobs = infos.length ? this.options.blobs?.()?.get(r.id) ?? [] : [];
    const same = blobs.length === infos.length && blobs.every((blob, at) => {
      const info = infos[at]!;
      return blob.size === info.size && blob.bytes.length === info.size && blob.sha256 === info.sha256 && chunkedSha256(blob.bytes) === info.sha256 && blob.type === info.type && blob.name === info.name;
    });
    if (!same) throw new MissingBlob();
    return { content: parsed.data, blobs };
  }

  /** Why a decision cannot be taken now, or nothing. Never changes anything. */
  private refusal(id: string, fingerprint: string | undefined): DecisionRefusal | undefined {
    if (this.stopped) return { refused: "stopped", words: "Household is stopping: decide once it runs again", closed: false };
    const record = this.store.get(id);
    if (!record || record.state !== "pending") return { refused: "not-waiting", words: endedWords(record), closed: true };
    if (this.now() >= record.expiresAt) return { refused: "expired", words: "Expired: nothing was done", closed: true };
    // A durable one is decided only on what was shown, from every surface (a card carries the fingerprint it showed).
    if (record.durable && fingerprint === undefined) return { refused: "changed", words: "Decide on what you were shown: look at it again", closed: false };
    if (fingerprint !== undefined && fingerprint !== record.fingerprint) return { refused: "changed", words: "It changed since you saw it: look at it again", closed: false };
    if (this.checking.has(id)) return { refused: "starting", words: "Household is still starting: decide in a moment", closed: false };
    const deferred = this.deferred.get(id);
    if (deferred) return { refused: "unavailable", words: deferred.words, closed: false };
    const live = this.live.get(id);
    if (!live) return { refused: "unavailable", words: "Nothing here can carry it out now", closed: false };
    if (live.lockedAt !== undefined) return { refused: "deciding", words: "It is being decided already", closed: false };
    const unavailable = live.executor.unavailable?.();
    if (unavailable !== undefined) return { refused: "unavailable", words: unavailable, closed: false };
    return undefined;
  }

  /**
   * Household stopped while it was decided: nothing claimed, the record waits as it did (durable: the next start keeps
   * it, and its call is told so). One this run carries out (not durable) ends with its run, as a stop ends it.
   */
  private stoppedRefusal(id: string, live: Live): DecisionRefusal {
    live.lockedAt = undefined;
    const record = this.store.get(id);
    // One this run carries out (not durable) ends as a stop ends it, saying Household restarted (`endStopped`).
    if (record?.durable === false) this.endStopped(id);
    // A durable one being decided as Household stopped (`stop` left it to its decision): let go now, its call told.
    else if (record?.state === "pending" && this.live.get(id) === live) this.waitsOn(record, live);
    return { refused: "stopped", words: "Household is stopping: decide once it runs again", closed: false };
  }

  /** The change, claimed: done, failed (`NotDone`), or unknown. Once. */
  private async execute(id: string): Promise<void> {
    const live = this.live.get(id)!;
    try {
      const outcome = await live.executor.execute(live.controller.signal);
      // Read by their brands (`lib`'s classes, a plugin's executor's as core's own).
      const afterwards = ownValue(outcome, "afterwards");
      if (isBranded(outcome, "DoneThen") && typeof afterwards === "function") return await this.doneThen(id, live, { result: ownValue(outcome, "result"), afterwards: afterwards as DoneThen["afterwards"] } as DoneThen);
      live.result = outcome;
      this.end(id, ["executing"], "done", undefined, { result: outcome });
    } catch (error) {
      const words = ownValue(error, "message");
      if (isBranded(error, "NotDone") && typeof words === "string") this.end(id, ["executing"], "failed", words, undefined, error);
      else this.end(id, ["executing"], "unknown", isBranded(error, "MayHaveHappened") && typeof words === "string" ? words : "The change may have happened. Inspect the account; this request will never execute again.", undefined, error);
    }
  }

  /**
   * It happened, and something follows (`DoneThen`): committed `done` now, before what follows (a crash then leaves it
   * done, never unknown); then the follow-up, whose result and detail (its failure, in Household's words) are kept with
   * it; then its caller is told. A follow-up that throws changes nothing of the record.
   */
  private async doneThen(id: string, live: Live, outcome: DoneThen): Promise<void> {
    const done = this.store.update(id, ["executing"], { state: "done", result: outcome.result }, this.now());
    if (!done) return;
    this.logMove(done, "executing", "done");
    live.result = outcome.result;
    let record = done;
    try {
      const after = await outcome.afterwards();
      if (after && (after.result !== undefined || after.detail !== undefined)) {
        record = this.store.update(id, ["done"], { ...(after.result !== undefined ? { result: after.result } : {}), ...(after.detail !== undefined ? { detail: after.detail } : {}) }, this.now()) ?? record;
        if (after.result !== undefined) live.result = after.result;
      }
    } catch { /* it happened: what followed is not its outcome */ }
    this.closeOut(id, "done", record);
  }

  /** Withdrawn (its signal aborted): cancelled while it is prepared or waits; one being decided ends by its own check. */
  private withdrawn(id: string): void {
    const live = this.live.get(id);
    if (!live || live.lockedAt !== undefined) return;
    // A stop leaves a durable one waiting (the next start keeps it), whichever stops first; anything else withdrawn is cancelled.
    if ((this.stopped || live.stopping) && this.store.get(id)?.durable === true && this.store.get(id)?.state === "pending") return;
    if (this.stopped || live.stopping) return void this.endStopped(id);
    if (live.withdrawnWith !== undefined) { const record = this.store.get(id); this.end(id, ["preparing", "pending"], "cancelled", live.withdrawnWith, record ? { data: { ...record.data, cause: true } } : {}); return; }
    this.end(id, ["preparing", "pending"], "cancelled", WITHDRAWN);
  }

  /**
   * Ended by Household's stop, as a start ends what a crash left (`restartFate`): cancelled, nothing done, its reason
   * recorded (`endReason`), so its record, its card and its bot say Household restarted, whichever way it stopped.
   */
  private endStopped(id: string): void {
    const reason = this.store.get(id)?.state === "preparing" ? "preparing" : "not-durable";
    this.end(id, ["preparing", "pending"], "cancelled", RESTART_DETAIL[reason], { endReason: reason });
  }

  /** Its expiry, scheduled: one waiting expires, one prepared is withdrawn; one being decided is looked at once released. */
  private expireAt(id: string, at: number): void {
    const live = this.live.get(id);
    if (!live) return;
    const wait = Math.max(0, at - this.now());
    live.cancelExpiry = this.after(Math.min(wait, TIMER_MAX), () => {
      if (this.stopped) return;
      if (this.now() < at) return this.expireAt(id, at);
      if (live.lockedAt !== undefined) { live.expiredLocked = true; return; }
      // A timer's work never throws out of it: nothing here waits for it to say so.
      try { this.expire(id); } catch (error) {
        if (storeGone(error)) return this.storeClosed();
        try { this.log(`approval ${id.slice(0, 8)}: its expiry failed (${error instanceof Error ? error.name : "error"}); it is looked at again at the next start`); } catch { /* nothing more to say it with */ }
      }
    });
  }

  /**
   * Its store was closed under it (its database gone, without `stop`: a teardown out of order): the service is over,
   * every timer stops, and nothing more is done or said.
   */
  private storeClosed(): void {
    this.stopped = true;
    this.stopSweep?.();
    for (const live of this.live.values()) live.cancelExpiry?.();
    for (const held of this.deferred.values()) held.cancelExpiry();
  }

  private expire(id: string): void {
    const record = this.store.get(id);
    if (record?.state === "pending") this.end(id, ["pending"], "expired", "Nobody decided in time; nothing was done.");
    else if (record?.state === "preparing") this.live.get(id)?.controller.abort();
  }

  /** Its lock released: an expiry that came meanwhile applies now, unless it was claimed. */
  private unlocked(id: string, live: Live): void {
    if (!live.expiredLocked) return;
    live.expiredLocked = false;
    this.expire(id);
  }

  /** It ends (from one of `from`): moved, logged, its card asked no more, its caller told. The record, or undefined when it was not in `from`. */
  private end(id: string, from: readonly ApprovalState[], to: ApprovalState, detail?: string, change: ApprovalChange = {}, error?: unknown): StoredApproval | undefined {
    const before = this.store.get(id)?.state;
    const record = this.store.update(id, from, { ...change, state: to, ...(detail !== undefined ? { detail } : {}) }, this.now());
    if (!record) return undefined;
    if (ENDED.includes(to)) { this.checking.delete(id); this.deferred.get(id)?.cancelExpiry(); this.deferred.delete(id); }
    this.logMove(record, before, to, change.decidedBy?.via);
    this.closeOut(id, to, record, error);
    return record;
  }

  /** What follows a move to `to`: ended, its files go, its card is asked no more, its caller is told. */
  private closeOut(id: string, to: ApprovalState, record: StoredApproval, error?: unknown): void {
    // Ended: its files go (its basis keeps what they were); nothing ever sends them again.
    if (ENDED.includes(to)) { try { this.options.blobs?.()?.delete(id); } catch { /* the daily sweep takes them */ } }
    if (ENDED.includes(to)) { this.attempts.delete(id); this.upCards.delete(id); this.botResends.delete(id); }
    const live = this.live.get(id);
    if (live && ENDED.includes(to)) {
      if (error !== undefined) live.error = error;
      live.cancelExpiry?.();
      live.release();
      live.asking.abort();
      this.live.delete(id);
      live.ended.resolve({ record, ...(live.result !== undefined ? { result: live.result } : {}), ...(live.error !== undefined ? { error: live.error } : {}) });
      // Its call's continuation stops too (a preparation under way, an execution's late work).
      live.controller.abort();
    }
    this.store.prune(this.now());
  }

  private moveLogged(id: string, from: readonly ApprovalState[], change: ApprovalChange, via?: ApprovalDecider["via"]): StoredApproval | undefined {
    const before = this.store.get(id)?.state;
    const record = this.store.update(id, from, change, this.now());
    if (record && change.state !== undefined) this.logMove(record, before, change.state, via);
    return record;
  }

  /** One line per move: which record, of whom, from what to what, and through what; never what it carries. */
  private logMove(record: StoredApproval, from: ApprovalState | undefined, to: ApprovalState, via?: ApprovalDecider["via"]): void {
    this.log(`approval ${record.id.slice(0, 8)} ${record.provider} ${record.operation} ${record.house}/${record.agent}: ${from ?? "new"} → ${to}${via ? ` (${via})` : ""}`);
  }
}

/** Where a decision was taken, in the owner's words (as the admin and `house approvals` say it): the admin, the CLI. */
export const decidedWhere = (via: ApprovalDecider["via"] | undefined): string | undefined =>
  via === "admin" ? "in the admin" : via === "cli" ? "from the CLI" : undefined;

/**
 * What a card an earlier run posted says of its record still waiting, closed or pressed: answer the fresh card this run
 * (`run`) posted, else decide in the admin.
 */
export const waitingLine = (record: Pick<StoredApproval, "cards">, run: string) =>
  record.cards.some((each) => each.run === run) ? "Household restarted: answer the new card below" : "Household restarted: decide in the admin (Approvals)";

/** What a decision on a record that no longer waits is told: where it was decided, or how it ended. */
function endedWords(record: StoredApproval | undefined): string {
  const where = decidedWhere(record?.decidedBy?.via);
  if (where !== undefined) return `Already decided ${where}`;
  return record?.decidedBy?.via === "chat" ? "Already answered" : record?.state === "expired" ? "Expired: nothing was done" : "No longer waiting";
}

/** The states a record of this run is still under way in. */
export const isOpen = (state: ApprovalState) => OPEN_STATES.includes(state);

/** What the start's check of a kept record asks of who runs now (`restoredCheck`). */
export interface RestoredCheckDeps {
  /** The bot's live incarnation now; none for a bot deleted. */
  incarnation(house: string, agent: string): string | undefined;
  /** Whether the bot is placed and enabled now (a paused workspace places none of its bots). */
  placed(house: string, agent: string): boolean;
  /** Whether the bot's name is usable now (not being deleted). */
  active(house: string, agent: string): boolean;
  revoked(caller: { house: string; pet: string }): boolean;
  /** Why it can't wait on for what it was asked through (the connection it was asked on gone), or nothing. */
  connection?(record: StoredApproval): string | undefined;
}

/** Why a kept record is cancelled at the start's check, in the owner's words (`RESTORED_REFUSALS`). */
export const RESTORED_REFUSALS = {
  replaced: "Its bot was deleted or made again since it asked; nothing was done.",
  notPlaced: "Its bot is not running now (its workspace paused, the bot turned off or unavailable); nothing was done.",
  notActive: "Its bot is being deleted; nothing was done.",
  revoked: "Its bot lost its access while Household restarted; nothing was done.",
} as const;

/**
 * The start's check of a record kept from the run before (`ApprovalService.adopt`), once the first reload placed the
 * bots (p2-design.md §4): it waits on only when the very life of the bot that asked is the one there now, placed and
 * enabled, its name not being deleted, not revoked, and what it was asked through still there (`connection`); else why not.
 */
export function restoredCheck(deps: RestoredCheckDeps): (record: StoredApproval) => string | undefined {
  return (record) => {
    if (record.incarnation === undefined || deps.incarnation(record.house, record.agent) !== record.incarnation) return RESTORED_REFUSALS.replaced;
    if (!deps.placed(record.house, record.agent)) return RESTORED_REFUSALS.notPlaced;
    if (!deps.active(record.house, record.agent)) return RESTORED_REFUSALS.notActive;
    if (deps.revoked({ house: record.house, pet: record.agent })) return RESTORED_REFUSALS.revoked;
    return deps.connection?.(record);
  };
}
