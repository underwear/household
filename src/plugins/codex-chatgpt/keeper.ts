import { createHash } from "node:crypto";
import type { Cancel, KeyRef, Lease, PluginContext, PluginSigninStore, PluginUtilityVm, SourceOut, SourceRef } from "../../plugin-api/index.ts";
import { DONE_MARKER, EXCHANGE, publishable, RENEW_FOLDER, storeOf, storeOfAccountId, storeTokens, USABLE_MARGIN_MS, type ChatgptStore } from "./facts.ts";

/*
 * Keeps ChatGPT sign-ins fresh (p68-design.md §5, P6.4a's cadence), split as P6.4 split it, on core's store
 * (`ctx.signins`):
 *
 * - A keeper per generation (`keep`) only reads each key's store, publishes its usable token with its usable cutoff and
 *   the revision it was read under, and asks for a renewal when one is due, never before the reload that started it has
 *   finished (the first-look rule). It never waits for a renewal; a renewal's outcome wakes it to read again.
 * - One renewal worker per activation renews one key at a time, first come first served, its failures and retry times
 *   outliving every keeper (30 s doubling to 30 min; a token a keeper published that ran out is renewed at once, even
 *   during a backoff). Its VM is booted before the key's lease is asked for (a lease refused: the VM closed first, then
 *   `whenFree`); under the lease the store is read again, the exchange dispatched once (core checks it at spawn), the
 *   rotated store recovered by the driver's completion marker, put into quarantine at once (`writeCandidate`), and then
 *   decided by its own claims: the marker's account promotes it, another's rejects it (the key ended). Its VM is cleaned
 *   and closed after.
 * - A candidate left waiting by a cut renewal (a restart, a removal undecided) is decided the same way under a verify
 *   lease, by its claims alone: no VM, no command.
 */

const DAY_MS = 24 * 60 * 60_000;
/**
 * Codex's own age of a store that gets a scheduled refresh (`TOKEN_REFRESH_INTERVAL`, 8 days, in
 * codex-rs/login/src/auth/manager.rs). Codex itself refreshes a managed store only when its access token is within
 * 5 minutes of expiry or, for a token without an expiry, when `last_refresh` is older than that.
 */
const CODEX_REFRESH_AGE_MS = 8 * DAY_MS;
/** The first wait after a failed renewal; doubling with each in a row, up to the second. */
export const RETRY_MS = 30_000;
export const MAX_RETRY_MS = 30 * 60_000;
/** Maximum time between reads of a key's store (a read is a file read: it boots nothing and exchanges nothing). */
export const INTERVAL_MS = 60_000;
/** The driver's exec: the guest's deadline, its reaping and Bun's start, with room to spare. */
export const DRIVER_EXEC_MS = 45_000;
/** From the dispatch, how long the marker and the read-backs may take in all: 20 s are kept for the write after. */
export const RECOVERY_MS = 75_000;
/** msb's own margin on every exec (its timeout + 5 s), and a second more. */
const EXEC_MARGIN_MS = 6_000;
/** Kept for the read-backs while the marker is waited for. */
const READS_RESERVE_MS = 20_000;
const POLL_MS = 1_000;
/** How long a job's outcome waits for its keepers to publish what it left: the gateway holds a request 5 s at most. */
const LOOKED_MS = 10_000;
/** The longest a timer waits (a later look re-arms it). */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * When a store is due for a refresh: a day before its access token expires (half its lifetime for a token that
 * lives less than two days), or once Codex's own refresh age has passed since its last refresh, whichever is first.
 * `account/read {refreshToken: true}` exchanges the refresh token unconditionally (a forced refresh, which rotates
 * it), so a renewal is asked for only when this has come.
 */
export function refreshDueAt(auth: Pick<ChatgptStore, "expiresAt" | "issuedAt" | "lastRefreshAt">): number {
  const since = auth.issuedAt ?? auth.lastRefreshAt;
  const lifetime = since !== undefined && since < auth.expiresAt ? auth.expiresAt - since : undefined;
  const due = auth.expiresAt - Math.min(DAY_MS, lifetime === undefined ? DAY_MS : lifetime / 2);
  return auth.lastRefreshAt === undefined ? due : Math.min(due, auth.lastRefreshAt + CODEX_REFRESH_AGE_MS);
}

const waitWords = (ms: number) => (ms < 60_000 ? `${Math.ceil(ms / 1000)} s` : `${Math.ceil(ms / 60_000)} min`);

// ---- the exchange in a renewal VM ---------------------------------------------------------------------------------------

/** The status words the driver prints, and nothing else. */
export type DriverStatus = "undispatched" | "done" | "failed" | "uncertain";

/** The driver's status word in `output`, when it is exactly one. */
export function driverStatus(output: string): DriverStatus | undefined {
  const word = output.trim();
  return word === "undispatched" || word === "done" || word === "failed" || word === "uncertain" ? word : undefined;
}

/** A completion marker's content, when it is one. */
export function parseMarker(text: string): { word: DriverStatus; changed: boolean } | undefined {
  try {
    const marker: unknown = JSON.parse(text);
    if (typeof marker !== "object" || marker === null) return undefined;
    const { word, changed } = marker as { word?: unknown; changed?: unknown };
    const status = typeof word === "string" ? driverStatus(word) : undefined;
    return status && typeof changed === "boolean" ? { word: status, changed } : undefined;
  } catch { return undefined; }
}

/**
 * What a renewal's exchange came to: nothing sent (`dispatched: false`; `refused`: its guard said no, so nothing was
 * spawned; `ran`: the driver ran, so the VM holds a copy of the store to clean up), or possibly sent, with the rotated
 * store read back (`readBack`), or `uncertain`: a rotation may have happened that could not be read back.
 */
export type ExchangeOutcome =
  | { dispatched: false; refused: boolean; ran: boolean }
  | { dispatched: true; readBack?: string; uncertain: boolean };

export interface ExchangeOptions {
  /** Whether a candidate read back is the rotated store: a valid store other than what went in. */
  accept(candidate: string): boolean;
  /** When recovery ends (epoch ms): `RECOVERY_MS` after the dispatch unless given (tests). */
  deadline?: number;
  folder?: string;
  now?(): number;
  pollMs?: number;
  /** How a wait is made (the plugin's timers). */
  sleep(ms: number): Promise<void>;
  /**
   * Whether its lease may still run commands (false once it has surely ended: its key's life revoked, its cap): a
   * command refused while this holds is taken as a transient failure and tried again within the deadline (H2).
   */
  alive?(): boolean;
}

/**
 * The exchange in `vm` under `lease` with `input` (the store's bytes, by stdin), and the recovery of what Codex wrote
 * (P6.4a H9). Nothing was sent only on positive evidence: core refused the exec right before it ran (`unrun`: its guard
 * at spawn), or a driver that completed says Codex never started (its exit and word, or its marker). Anything else (an
 * answer lost, a command that threw) may have rotated the token, and it is run once only, never sent again as recovery:
 * - the marker is waited for (bounded): with it, an unchanged store is a certain outcome (nothing to save);
 * - candidates are read back (bounded) until one is `accept`ed, within the deadline: one that isn't (the old bytes,
 *   half a file, nothing), or a read that failed or was refused while the lease may still run commands, is tried again;
 * - none accepted: `uncertain` (the caller says so in fixed words). A lease that has surely ended ends it all.
 */
export async function vmExchange(vm: PluginUtilityVm, input: string, lease: Lease, options: ExchangeOptions): Promise<ExchangeOutcome> {
  const folder = options.folder ?? RENEW_FOLDER;
  const now = options.now ?? Date.now;
  const deadline = options.deadline ?? now() + RECOVERY_MS;
  const sleep = (ms: number) => options.sleep(ms);
  const alive = () => options.alive?.() ?? true;
  const left = () => deadline - now();
  const timeout = (cap: number, reserve = 0) => Math.min(cap, left() - EXEC_MARGIN_MS - reserve);
  let ran: { ok: boolean; output: string; unrun?: true } | undefined;
  // Its answer lost (a command that threw): possibly dispatched, recovered as any (H2).
  try { ran = await vm.exec([...EXCHANGE.slice(0, 2), exchangeScript(folder)], input, Math.max(1000, timeout(DRIVER_EXEC_MS)), lease, { dispatch: true }); } catch { ran = undefined; }
  if (ran?.unrun) return { dispatched: false, refused: true, ran: false };
  // Trusted only from a driver that completed (its exit 0 and exactly that word).
  if (ran?.ok && driverStatus(ran.output) === "undispatched") return { dispatched: false, refused: false, ran: true };
  // A read's text, `undefined` (it ran and gave none), or `null` (it was refused or its answer lost: transient, H2).
  const read = async (path: string, cap: number, reserve = 0): Promise<string | undefined | null> => {
    const ms = timeout(cap, reserve);
    if (ms < 1000 || !alive()) return undefined;
    try {
      const back = await vm.exec(["cat", path], undefined, ms, lease);
      return back.ok ? back.output : undefined;
    } catch { return null; }
  };
  let marker: ReturnType<typeof parseMarker>;
  for (let first = true; !marker && alive() && timeout(5000, READS_RESERVE_MS) >= 1000; first = false) {
    if (!first) await sleep(options.pollMs ?? POLL_MS);
    const text = await read(`${folder}/${DONE_MARKER}`, 5000, READS_RESERVE_MS);
    marker = typeof text === "string" ? parseMarker(text) : undefined;
  }
  if (marker && !marker.changed) {
    // The driver's own word against its marker's: when they disagree (or its exec failed), when Codex said a forced
    // refresh succeeded yet the file is unchanged, or the exchange timed out (a reaped writer stops the file changing,
    // but the provider may have rotated already): bounded reads look for a rotated store before cleanup.
    const said = ran?.ok ? driverStatus(ran.output) : undefined;
    if (said !== marker.word || marker.word === "uncertain" || marker.word === "done") {
      for (let first = true; alive() && timeout(10_000) >= 1000; first = false) {
        if (!first) await sleep(options.pollMs ?? POLL_MS);
        const candidate = await read(`${folder}/auth.json`, 10_000);
        if (typeof candidate === "string" && options.accept(candidate)) return { dispatched: true, readBack: candidate, uncertain: false };
        // It ran (no file, or no rotation in it): what the marker says stands. Only a refused read is tried again.
        if (candidate !== null) break;
      }
    }
    if (marker.word === "undispatched") return { dispatched: false, refused: false, ran: true };
    // Timed out with nothing recovered: a rotation may have happened that no file shows (said in fixed words).
    return { dispatched: true, uncertain: marker.word === "uncertain" };
  }
  for (let first = true; alive() && timeout(10_000) >= 1000; first = false) {
    if (!first) await sleep(options.pollMs ?? POLL_MS);
    const candidate = await read(`${folder}/auth.json`, 10_000);
    if (typeof candidate === "string" && options.accept(candidate)) return { dispatched: true, readBack: candidate, uncertain: false };
    // A complete driver whose store changed into something that isn't the rotated store: reading again won't help.
    if (marker && typeof candidate === "string") break;
  }
  return { dispatched: true, uncertain: true };
}

/** The exchange's script: the pinned one (`EXCHANGE`), or a test's folder. */
const exchangeScript = (folder: string): string => (folder === RENEW_FOLDER ? EXCHANGE[2]! : EXCHANGE[2]!.replaceAll(JSON.stringify(RENEW_FOLDER), JSON.stringify(folder)));

/** What of the store the renewal VM still holds goes (best effort; the VM itself is removed next). */
export async function vmCleanup(vm: PluginUtilityVm, lease: Lease, folder: string = RENEW_FOLDER): Promise<boolean> {
  try { return (await vm.exec(["rm", "-rf", folder], undefined, 10_000, lease)).ok; } catch { return false; }
}

/**
 * Which of two stores of `account` had its tokens issued later, by their own claims: the access tokens' `iat` when both
 * have one, else their `exp`; undefined when either isn't a store of that account, or they are equal.
 */
export function issuedLater(outside: string, candidate: string, account: string): "outside" | "candidate" | undefined {
  const a = storeOfAccountId(outside, account), b = storeOfAccountId(candidate, account);
  if (!a || !b) return undefined;
  const [x, y] = a.issuedAt !== undefined && b.issuedAt !== undefined ? [a.issuedAt, b.issuedAt] : [a.expiresAt, b.expiresAt];
  if (!Number.isFinite(x) || !Number.isFinite(y) || x === y) return undefined;
  return x > y ? "outside" : "candidate";
}

// ---- the keepers and the worker -----------------------------------------------------------------------------------------

/** How a renewal or verification ended. */
export type Outcome =
  | "renewed" // promoted (its new token in use)
  | "not-due" // nothing to do (renewed meanwhile, signed out)
  | "changed" // a sign-in saved from outside while it exchanged: kept, the rotation set aside (H3)
  | "foreign" // rejected: another account's
  | "failed" // a renewal that failed, or a check that couldn't decide
  | "pending" // a candidate written whose promotion couldn't be made now
  | "unrun" // refused right before its dispatch
  | "busy" // the key's slot held (a sign-in's reservation): waited for outside the worker (M1)
  | "held" // withheld (a candidate waits, its data doesn't match)
  | "gone" // its life revoked
  | "stopped" // Household stopping, the plugin turning off, no keeper of it any more
  | "waiting"; // in its backoff

/** A job's outcome, with what its failure is said by (`usable`: whether its current token holds; `why`: the words' kind). */
interface Result { outcome: Outcome; usable?: boolean; why?: "uncertain" | "lost"; stillDue?: boolean }

/** How long rotated bytes in hand are tried into quarantine while the lease may still write them (P6.8b's bound). */
export const KEEP_ROTATED_MS = 170_000;
/** How soon a look that couldn't read (a revision moving under it) looks again, and after how many in a row it says so. */
const LOOK_AGAIN_MS = 5_000;
const LOOK_FAILURES_SAID = 3;

export interface KeeperDeps {
  ctx: Pick<PluginContext, "signins" | "agents" | "timers" | "log" | "signal"> & Partial<Pick<PluginContext, "secrets">>;
  source: string;
  now?: () => number;
  /** The exchange and its recovery (tests give their own deadline or folder). */
  exchange?: (vm: PluginUtilityVm, input: string, lease: Lease, accept: (candidate: string) => boolean, alive: () => boolean) => Promise<ExchangeOutcome>;
}

/** One generation of what core asked to keep (`keep`): its refs, its out, its timers, what it published. */
interface Generation {
  readonly id: number;
  readonly out: SourceOut;
  readonly refs: Map<string, KeyRef>;
  readonly timers: Map<string, Cancel>;
  /** What it last published of each key, under which revision (M3) and until when (M-C: a lapse is that token's own expiry). */
  readonly published: Map<string, { token: string | undefined; rev: number; until?: number }>;
  /** Keys whose look is running (settled once it and any asked for meanwhile are done), and those asked for again meanwhile (one more after, reading afresh). */
  readonly looking: Map<string, Promise<void>>;
  readonly again: Set<string>;
  /** Keys whose ended state this generation has said already. */
  readonly said: Set<string>;
  /** Looks of each key that couldn't read, in a row (m2: said only past a few). */
  readonly lookFailures: Map<string, number>;
  stopped: boolean;
}

/** One renewal asked for: the key's ref and store, and whether it may skip a backoff (a lapsed token). */
interface Ask { ref: KeyRef; store: PluginSigninStore; force: boolean; verify: boolean }

const jobOf = (ref: KeyRef) => `${ref.key}\n${ref.life ?? ""}`;
/** A key's ref with the revision its value was read under (a publication of an older one is ignored by core). */
const withRev = (ref: KeyRef, rev: number): SourceRef => ({ ...ref, rev } as SourceRef);
const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");
const backoff = (count: number) => Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** Math.max(0, count - 1));

export class ChatgptKeeper {
  private readonly now: () => number;
  /** By key and life: failed jobs in a row and when the next may run (outlives every keeper), counted once each. */
  private readonly failures = new Map<string, { count: number; retryAt: number }>();
  /** The renewals asked for and not begun, in order, and the one under way: one at a time, whichever keeper asks. */
  private readonly queue: string[] = [];
  private readonly asks = new Map<string, Ask>();
  private readonly underway = new Map<string, Promise<Outcome>>();
  private readonly waiting = new Map<string, { promise: Promise<Outcome>; resolve: (outcome: Outcome) => void }>();
  /**
   * Outcomes whose keepers' looks ran past their bound (`LOOKED_MS`): the gateway hears `"publishing"` (the token may still
   * come; each request held already keeps its own bound: P6.8b r4 M1, the same as Claude's keeper).
   */
  private readonly lapsed = new WeakSet<Promise<Outcome>>();
  /** Keys' lives whose slot is held by someone else (a sign-in): one waiter each, outside the worker (M1). */
  private readonly waiters = new Set<string>();
  private running: Promise<void> | undefined;
  /** The generations not stopped yet, newest last. */
  private readonly generations: Generation[] = [];
  private count = 0;

  constructor(private readonly deps: KeeperDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** What core asks to keep from now on (`CredentialSourceContribution.keep`): resolves once each key's first look is done. */
  async keep(_generation: number, refs: readonly SourceRef[], out: SourceOut): Promise<void> {
    const gen: Generation = { id: ++this.count, out, refs: new Map(), timers: new Map(), published: new Map(), looking: new Map(), again: new Set(), said: new Set(), lookFailures: new Map(), stopped: false };
    for (const ref of refs) if (ref.target === "key" && ref.life && ref.account && ref.key) gen.refs.set(ref.key, ref);
    this.generations.push(gen);
    // In force once its reload committed: the ones before stop; never in force (failed, replaced first): it stops.
    void out.committed.then((inForce) => {
      if (!inForce) { this.stop(gen); return; }
      for (const other of [...this.generations]) if (other.id < gen.id) this.stop(other);
    }, () => this.stop(gen));
    // One key after another, in the order core gave them (P6.4's first look): their renewals are asked for in that order.
    for (const ref of gen.refs.values()) await this.look(gen, ref, true);
  }

  /** Every generation stopped (the activation is ending). */
  stopAll(): void { for (const gen of [...this.generations]) this.stop(gen); }

  /** Whether a renewal of key `key`'s life is queued, under way, or waiting for its key (tests). */
  pending(ref: KeyRef): boolean { const job = jobOf(ref); return this.asks.has(job) || this.underway.has(job) || this.waiters.has(job); }

  /** Key `ref`'s failure record, if its last jobs failed (tests). */
  failure(ref: KeyRef): { count: number; retryAt: number } | undefined { return this.failures.get(jobOf(ref)); }

  /** Every renewal queued or under way has ended (tests). */
  async idle(): Promise<void> { while (this.running) await this.running; }

  private stop(gen: Generation): void {
    gen.stopped = true;
    for (const cancel of gen.timers.values()) cancel();
    gen.timers.clear();
    const at = this.generations.indexOf(gen);
    if (at >= 0) this.generations.splice(at, 1);
  }

  private later(gen: Generation, ms: number, ref: KeyRef): void {
    if (gen.stopped || this.deps.ctx.signal.aborted) return;
    gen.timers.get(ref.key)?.();
    let cancel: Cancel | undefined;
    try {
      cancel = this.deps.ctx.timers.timeout(() => { if (gen.timers.get(ref.key) === cancel) gen.timers.delete(ref.key); void this.look(gen, ref, false); }, Math.min(MAX_TIMER_MS, Math.max(1000, ms)));
    } catch { return; /* the activation ended */ }
    gen.timers.set(ref.key, cancel);
  }

  private store(ref: KeyRef): PluginSigninStore | undefined {
    try { return this.deps.ctx.signins?.store(ref); } catch { return undefined; }
  }

  private log(level: "info" | "warn", text: string): void {
    try { this.deps.ctx.log[level](text); } catch { /* never the keeper's failure */ }
  }

  /**
   * Store `text`'s tokens marked for the log's redaction (minor 2), each in a slot of the key's life (a value replaced
   * stays redacted for a while): read from its store, read back from a renewal, or waiting as a candidate.
   */
  private mark(ref: KeyRef, text: string | undefined, as: "store" | "candidate" = "store"): void {
    const tokens = storeTokens(text);
    if (!tokens) return;
    try {
      const slot = `${jobOf(ref)}:${as}`;
      this.deps.ctx.secrets?.mark(`${slot}:access`, tokens.access, Math.max(tokens.expiresAt, this.now() + 3_600_000));
      this.deps.ctx.secrets?.mark(`${slot}:refresh`, tokens.refresh);
      this.deps.ctx.secrets?.mark(`${slot}:id`, tokens.id);
    } catch { /* a mark never fails */ }
  }

  /**
   * Whether the dispatched lease may still write (core's `leaseState`, H1): `live`, or `closing` (a disable's or a stop's
   * drain: its finishing holder keeps its narrow right until the host ends the lease); never once it has `ended` (ended,
   * past its cap, its life revoked). The host still checks every write.
   */
  private leaseMayWrite(store: PluginSigninStore, lease: Lease): boolean {
    try { return store.leaseState(lease) !== "ended"; } catch { return false; }
  }

  /** Its life revoked while its run is on (a removal, a sign-in anew): nothing of a rotation to say for it. */
  private revoked(store: PluginSigninStore): boolean {
    return !store.current() && !this.deps.ctx.signal.aborted;
  }

  private publish(gen: Generation, ref: KeyRef, rev: number, store: ChatgptStore | undefined): void {
    if (gen.stopped) return;
    const token = store && publishable(store, this.now()) ? store.accessToken : undefined;
    const last = gen.published.get(ref.key);
    if (last && last.token === token && last.rev === rev) return;
    try {
      if (token) gen.out.publish(withRev(ref, rev), token, store!.expiresAt - USABLE_MARGIN_MS);
      else gen.out.withdraw(withRev(ref, rev));
      // Recorded only once it went (M3), with its usable cutoff.
      gen.published.set(ref.key, token ? { token, rev, until: store!.expiresAt - USABLE_MARGIN_MS } : { token, rev });
    } catch { /* a late generation's out: ignored by core */ }
  }

  private ended(gen: Generation, ref: KeyRef, words: string): void {
    if (gen.stopped) return;
    try { gen.out.ended(ref); } catch { /* ignored */ }
    if (!gen.said.has(ref.key)) { gen.said.add(ref.key); this.log("warn", words); }
  }

  /**
   * Key `ref`'s look, one at a time per key (one asked for meanwhile runs once more after, reading afresh). Settles once
   * the look running, and the one asked for meanwhile, are done.
   */
  private look(gen: Generation, ref: KeyRef, first: boolean): Promise<void> {
    if (gen.stopped) return Promise.resolve();
    const running = gen.looking.get(ref.key);
    if (running) { gen.again.add(ref.key); return running; }
    const done = Promise.withResolvers<void>();
    gen.looking.set(ref.key, done.promise);
    void (async () => {
      try {
        let firstLook = first;
        do {
          gen.again.delete(ref.key);
          await this.lookOnce(gen, ref, firstLook);
          firstLook = false;
        } while (gen.again.has(ref.key) && !gen.stopped);
      } finally { gen.looking.delete(ref.key); done.resolve(); }
    })();
    return done.promise;
  }

  /** Publishes what key `ref`'s store has, asks for its renewal or verification when one is due, schedules the next look. */
  private async lookOnce(gen: Generation, ref: KeyRef, first: boolean): Promise<void> {
    const store = this.store(ref);
    if (!store || !store.current()) return; // its life is gone: a new keep comes with the next one
    const name = ref.key;
    const again = `house key signin ${this.deps.source} ${name}`;
    const job = jobOf(ref);
    const pending = () => this.asks.has(job) || this.underway.has(job) || this.waiters.has(job);
    try {
      const withheld = store.withheld();
      if (withheld === "pending") {
        // A renewal's candidate waits to be decided: nothing served; decided by its claims once the reload is over (one
        // that couldn't be decided is looked at again after its backoff).
        if (pending()) return;
        const failing = this.failures.get(job);
        if (failing && this.now() < failing.retryAt) { this.later(gen, failing.retryAt - this.now(), ref); return; }
        this.ask(gen, ref, store, { verify: true });
        return;
      }
      if (withheld === "foreign") { this.ended(gen, ref, `ChatGPT sign-in '${name}' was renewed for another account: it is kept aside and never used; sign in again (${again})`); return; }
      if (withheld === "incomplete") { this.ended(gen, ref, `ChatGPT sign-in '${name}': a crash or an older release left its sign-in data unfinished; its bots get no answers from ChatGPT until it is signed in again (${again}) or removed`); return; }
      if (withheld === "diverged") {
        // The two copies refused in turn (round 1's fallback), or two it couldn't tell apart: each said as it is.
        const refused = (await store.reserve().catch(() => undefined)) === "failed";
        this.ended(gen, ref, refused
          ? `ChatGPT sign-in '${name}': ChatGPT refused its sign-in and then the other sign-in Household kept aside for it; its bots get no answers from ChatGPT until it is signed in again (${again}) or removed`
          : `ChatGPT sign-in '${name}': another sign-in was saved for it outside Household while it was renewed, and Household can't confirm which of the two still works: both are kept, and its bots get no answers from ChatGPT until it is signed in again (${again}) or removed`);
        return;
      }
      if (withheld !== undefined) { this.ended(gen, ref, `ChatGPT sign-in '${name}': its sign-in data doesn't match the key; its bots get no answers from ChatGPT until it is signed in again (${again})`); return; }
      const read = await store.read("auth.json");
      if (gen.stopped) return;
      gen.lookFailures.delete(name);
      // Not signed in on this Household (a re-sign-in cut after its reset, restored without its store): nothing to serve
      // or renew; a sign-in brings a new life and a new keep. Said by status, never "ended".
      if (!read) { if (first) this.log("info", `ChatGPT sign-in '${name}' is not signed in on this Household: its bots get no answers from ChatGPT until it is signed in (${again})`); return; }
      const current = storeOfAccountId(read.text, store.account);
      if (!current) { this.ended(gen, ref, `ChatGPT sign-in '${name}': its sign-in data doesn't match the key; its bots get no answers from ChatGPT until it is signed in again (${again})`); return; }
      this.mark(ref, read.text);
      const at = this.now();
      const usable = publishable(current, at);
      const due = !usable || at >= refreshDueAt(current);
      // Not due (renewed, signed in anew): nothing failing to wait on any more.
      if (!due) this.failures.delete(job);
      const failing = this.failures.get(job);
      const asked = pending();
      // A token this keeper handed out that has itself run out: renewed at once, even during a backoff, before it goes
      // (M-C: never because a newer revision's token is unusable, which its own backoff covers).
      const last = gen.published.get(name);
      // That very revision (round 3 M2): a cutoff of an older one, passed while a promotion ran, isn't the current token's.
      const lapsed = last?.token !== undefined && last.until !== undefined && last.until <= at && last.rev === read.rev;
      if (due && !asked && (!failing || at >= failing.retryAt || lapsed)) this.ask(gen, ref, store, { force: lapsed });
      else if (asked) this.renewing(gen, ref);
      this.publish(gen, ref, read.rev, usable ? current : undefined);
      let wake = at + INTERVAL_MS;
      const wakeAt = (time: number) => { if (time > at) wake = Math.min(wake, time); };
      if (failing) wakeAt(failing.retryAt);
      if (usable) {
        // Its due time only while nothing is asked for it yet (its outcome wakes this keeper).
        if (!failing && !asked) wakeAt(refreshDueAt(current));
        wakeAt(current.expiresAt - USABLE_MARGIN_MS);
      }
      this.later(gen, wake - this.now(), ref);
    } catch {
      // Its life gone (quietly), or its revision moving while it read (a promotion, a removal deciding: m2): looked at
      // again shortly, said only when it keeps failing.
      if (!store.current() || gen.stopped) return;
      const failed = (gen.lookFailures.get(name) ?? 0) + 1;
      gen.lookFailures.set(name, failed);
      if (failed === LOOK_FAILURES_SAID) this.log("warn", `ChatGPT sign-in '${name}': its sign-in couldn't be read just now; Household keeps trying`);
      this.later(gen, failed < LOOK_FAILURES_SAID ? LOOK_AGAIN_MS : 30_000, ref);
    }
  }

  /**
   * Asks for key `ref`'s renewal (or verification) once the reload that started `gen` has handed its keys over and
   * finished (the first-look rule), while `gen` is current; never inside a look's own turn. Joins one queued or under way.
   */
  private ask(gen: Generation, ref: KeyRef, store: PluginSigninStore, how: { force?: boolean; verify?: boolean }): void {
    void gen.out.reloaded.then((ok) => {
      if (!ok || gen.stopped) return;
      const outcome = this.request({ ref, store, force: how.force === true, verify: how.verify === true });
      this.renewing(gen, ref, outcome);
    }, () => {});
  }

  /** Says key `ref`'s renewal is under way at `gen`'s gateway until its outcome (requests on it wait a moment). */
  private renewing(gen: Generation, ref: KeyRef, outcome?: Promise<Outcome>): void {
    const promise = outcome ?? this.underway.get(jobOf(ref)) ?? this.waiting.get(jobOf(ref))?.promise;
    if (!promise || gen.stopped) return;
    try { gen.out.renewing(ref, promise.then(() => (this.lapsed.has(promise) ? "publishing" as const : undefined), () => undefined)); } catch { /* ignored */ }
  }

  /** Queues a renewal (joined when one is queued or under way already): its outcome. */
  private request(ask: Ask): Promise<Outcome> {
    const job = jobOf(ask.ref);
    const under = this.underway.get(job);
    if (under) return under;
    const queued = this.asks.get(job);
    if (queued) {
      this.asks.set(job, { ...queued, force: queued.force || ask.force, verify: queued.verify || ask.verify, store: ask.store });
      return this.waiting.get(job)!.promise;
    }
    this.asks.set(job, ask);
    const settled = Promise.withResolvers<Outcome>();
    this.waiting.set(job, settled);
    this.queue.push(job);
    this.pump();
    return settled.promise;
  }

  private pump(): void {
    if (this.running) return;
    this.running = (async () => {
      for (let job = this.queue.shift(); job !== undefined; job = this.queue.shift()) {
        const ask = this.asks.get(job);
        this.asks.delete(job);
        const waiting = this.waiting.get(job);
        this.waiting.delete(job);
        if (!ask) { waiting?.resolve("gone"); continue; }
        // A job that threw: a failure (counted once, below), or its life gone.
        const run = (ask.verify ? this.verify(ask) : this.renew(ask)).catch((): Result => ({ outcome: ask.store.current() ? "failed" : "gone" }));
        // What the gateway is told is under way (`renewing`) settles only once the keepers have read the store again and
        // published what the job left (bounded), as Claude's keeper holds its renewal until its token is live: a promoted
        // token's withdrawal is then the renewal's handoff, never a renewal over with no token back (said as an error),
        // and a request held on the renewal finds the new token.
        const over = Promise.withResolvers<Outcome>();
        this.underway.set(job, over.promise);
        const result = await run;
        // Its backoff recorded before anyone may ask again; then the keepers told; its words last.
        const say = this.record(ask, result);
        this.underway.delete(job);
        void this.within(this.tell(ask, result), LOOKED_MS).then((why) => {
          if (why === "publishing") { this.lapsed.add(over.promise); if (waiting) this.lapsed.add(waiting.promise); }
          over.resolve(result.outcome);
          waiting?.resolve(result.outcome);
        });
        await say?.().catch(() => {});
      }
    })().finally(() => { this.running = undefined; if (this.queue.length) this.pump(); });
  }

  /**
   * A job's outcome recorded at the worker's boundary, exactly once (M2): a renewal's failure backs off and is said; a
   * check that couldn't decide backs off quietly; only a renewal or a rejection clears the backoff (a check's "not due"
   * never does). A key whose slot is held is waited for outside the worker (M1). Then every keeper holding that key's
   * life reads its store again; one refused right before its dispatch looks again in a while, not at once.
   */
  private record(ask: Ask, result: Result): (() => Promise<void>) | undefined {
    const job = jobOf(ask.ref);
    const { outcome } = result;
    if (ask.verify) {
      if (outcome === "renewed" || outcome === "foreign") this.failures.delete(job);
      else if (outcome === "failed" || outcome === "pending") this.backOff(job);
      return undefined;
    }
    if (outcome === "failed") { const wait = this.backOff(job); return () => this.failed(ask, result, wait); }
    if (outcome === "renewed" && result.stillDue) { const wait = this.backOff(job); return () => this.failed(ask, { outcome, usable: result.usable === true }, wait); }
    if (outcome === "pending") this.backOff(job);
    else if (outcome === "renewed" || outcome === "not-due" || outcome === "foreign" || outcome === "changed") this.failures.delete(job);
    return undefined;
  }

  /**
   * A job's outcome told: a busy key waited for outside the worker; every keeper of its life reads its store again.
   * Settles once those looks are done (what the job left published).
   */
  private tell(ask: Ask, result: Result): Promise<void> {
    const { outcome } = result;
    if (outcome === "busy") { this.wait(ask); return Promise.resolve(); }
    const looks: Promise<void>[] = [];
    for (const gen of [...this.generations]) {
      const held = gen.refs.get(ask.ref.key);
      if (!held || held.life !== ask.ref.life || gen.stopped || outcome === "gone" || outcome === "stopped") continue;
      if (outcome === "unrun") this.later(gen, RETRY_MS, held);
      else looks.push(this.look(gen, held, false));
    }
    return Promise.all(looks).then(() => {});
  }

  /**
   * Settles once `work` has, after `ms` (`ctx.timers`: then with `"publishing"`, the work still under way), or once the
   * activation's signal aborts, whichever is first (the host cancels its timers as a turn-off begins: a read stalled then
   * would otherwise hold it for good); at once when the activation has ended. Its listener and timer go on every one.
   */
  private within(work: Promise<void>, ms: number): Promise<void | "publishing"> {
    const { signal } = this.deps.ctx;
    return new Promise((resolve) => {
      let cancel: Cancel | undefined;
      let over = false;
      const done = (why?: "publishing") => {
        if (over) return;
        over = true;
        signal.removeEventListener("abort", aborted);
        cancel?.();
        resolve(why);
      };
      const aborted = () => done();
      if (signal.aborted) { done(); return; }
      signal.addEventListener("abort", aborted, { once: true });
      try { cancel = this.deps.ctx.timers.timeout(() => done("publishing"), ms); } catch { done(); return; }
      void work.then(() => done(), () => done());
    });
  }

  private backOff(job: string): number {
    const count = (this.failures.get(job)?.count ?? 0) + 1;
    const wait = backoff(count);
    this.failures.set(job, { count, retryAt: this.now() + wait });
    return wait;
  }

  /** A failed renewal (its backoff `wait` recorded already) said in fixed words: whether its token still holds. */
  private async failed(ask: Ask, result: Result, wait: number): Promise<void> {
    const { ref, store } = ask;
    if (result.why === "uncertain") this.log("warn", `ChatGPT sign-in '${ref.key}': a renewal may have rotated its token and it could not be read back; if its bots get no answers, sign in again (house key signin ${this.deps.source} ${ref.key})`);
    if (result.why === "lost") this.log("warn", `ChatGPT sign-in '${ref.key}': a renewal rotated its token and it could not be saved; if its bots get no answers, sign in again (house key signin ${this.deps.source} ${ref.key})`);
    let usable = result.usable;
    if (usable === undefined) {
      const now = storeOfAccountId((await store.read("auth.json").catch(() => undefined))?.text, store.account);
      usable = now !== undefined && publishable(now, this.now());
    }
    this.log("warn", usable
      ? `ChatGPT sign-in '${ref.key}': renewal failed; its current token stays in use, next try in ${waitWords(wait)}`
      : `ChatGPT sign-in '${ref.key}': renewal failed; it has no live token, so its bots get no answers from ChatGPT; next try in ${waitWords(wait)} (or sign in again: house key signin ${this.deps.source} ${ref.key})`);
  }

  /**
   * Key `ask`'s slot is held by someone else (a sign-in's reservation while its owner is on ChatGPT's page): one waiter
   * per key and life, outside the worker (M1: other keys renew meanwhile). Once it is free (or its life gone) the
   * renewal is asked for again, once, if a keeper still wants it; its backoff is rechecked by the renewal itself.
   */
  private wait(ask: Ask): void {
    const job = jobOf(ask.ref);
    if (this.waiters.has(job)) return;
    this.waiters.add(job);
    void ask.store.whenFree().catch(() => undefined).then(() => {
      this.waiters.delete(job);
      if (!ask.store.current() || this.deps.ctx.signal.aborted || !this.wanted(ask.ref)) return;
      const outcome = this.request({ ...ask, force: false, verify: false });
      for (const gen of this.generations) if (gen.refs.get(ask.ref.key)?.life === ask.ref.life) this.renewing(gen, ask.ref, outcome);
    });
  }

  /** Whether some keeper still holds key `ref`'s life (work for no keeper is dropped before its dispatch). */
  private wanted(ref: KeyRef): boolean {
    return this.generations.some((gen) => !gen.stopped && gen.refs.get(ref.key)?.life === ref.life);
  }

  private due(store: ChatgptStore): boolean { return !publishable(store, this.now()) || this.now() >= refreshDueAt(store); }

  private async vm(): Promise<PluginUtilityVm | undefined> {
    const agents = this.deps.ctx.agents;
    if (!agents || this.deps.ctx.signal.aborted) return undefined;
    try { return await agents.utility(this.deps.source, "renew"); } catch { return undefined; }
  }

  /**
   * Key `ask`'s renewal: nothing eligible (its store gone, malformed, not due) boots nothing; a VM, then the key's lease
   * (none: the VM closed first, then the key waited for outside the worker); under the lease the exchange and what
   * follows. Before the dispatch it is given up quietly once the key isn't wanted (no keeper of its life, stopping).
   */
  private async renew(ask: Ask): Promise<Result> {
    const { ref, store } = ask;
    const mayGo = () => store.current() && !this.deps.ctx.signal.aborted && this.wanted(ref);
    const quiet = (): Result => ({ outcome: store.current() ? "stopped" : "gone" });
    if (!mayGo()) return quiet();
    const failing = this.failures.get(jobOf(ref));
    if (failing && this.now() < failing.retryAt && !ask.force) return { outcome: "waiting" };
    // Its store as it is now, no lease held: nothing eligible boots nothing. A read that fails is a failure (M2).
    const read = await store.read("auth.json");
    if (read === undefined) return { outcome: "not-due" };
    const snapshot = storeOfAccountId(read.text, store.account);
    if (!snapshot) return { outcome: "held" };
    if (!this.due(snapshot)) return { outcome: "not-due" };
    if (!mayGo()) return quiet();
    const vm = await this.vm();
    if (!vm) return mayGo() ? { outcome: "failed", usable: publishable(snapshot, this.now()) } : quiet();
    const lease = mayGo() ? store.lease(`renewal of ChatGPT sign-in ${ref.key}`) : undefined;
    if (!lease) {
      // Its VM goes before it waits (its place passes on: an attempt reserving this key boots its own).
      await vm.close().catch(() => {});
      if (!store.current()) return { outcome: "gone" };
      if (store.withheld() !== undefined) return { outcome: "held" };
      return mayGo() ? { outcome: "busy" } : quiet();
    }
    let ran = false;
    try {
      const result = await this.underLease(ref, store, vm, lease, mayGo, (did) => { ran = did; });
      if (ran && !(await vmCleanup(vm, lease))) this.log("warn", `ChatGPT sign-in '${ref.key}': its renewal VM's copy of the sign-in could not be cleaned up; the VM is removed now`);
      return result;
    } finally {
      lease.end();
      // Its removal is never waited for here (its place passes on once it is gone).
      void vm.close().catch(() => {});
    }
  }

  /** Under the key's lease: the store read again, the exchange dispatched once, the rotated store quarantined and decided. */
  private async underLease(ref: KeyRef, store: PluginSigninStore, vm: PluginUtilityVm, lease: Lease, mayGo: () => boolean, ranIt: (ran: boolean) => void): Promise<Result> {
    const read = await store.read("auth.json");
    const input = read?.text;
    const current = storeOfAccountId(input, store.account);
    // Gone, malformed, another account's: never sent. Renewed meanwhile: nothing to do.
    if (input === undefined) return { outcome: store.current() ? "not-due" : "gone" };
    if (!current) return { outcome: "held" };
    // What goes out is marked before it does (a file changed since the last look included).
    this.mark(ref, input);
    if (!this.due(current)) return { outcome: "not-due" };
    const usable = () => publishable(current, this.now());
    const accept = (candidate: string) => candidate !== input && storeOf(candidate) !== undefined;
    const alive = () => this.leaseMayWrite(store, lease);
    const outcome = await (this.deps.exchange ?? ((on, text, held, ok, live) => vmExchange(on, text, held, { accept: ok, alive: live, now: this.now, sleep: (ms) => this.deps.ctx.timers.sleep(ms).catch(() => {}) })))(vm, input, lease, accept, alive);
    ranIt(outcome.dispatched || outcome.ran);
    if (!outcome.dispatched) {
      // Refused right before it ran (a removal, a reset, Household stopping, its guard at spawn): no failure. Anything else is one.
      if (outcome.refused || !mayGo()) return { outcome: "unrun" };
      return { outcome: "failed", usable: usable() };
    }
    if (outcome.readBack === undefined) {
      // Its key removed meanwhile (its life revoked while the run is on): nothing to say of a rotation it can't keep.
      if (!this.leaseMayWrite(store, lease) && this.revoked(store)) return { outcome: "gone" };
      // Refused for certain (the exchange completed, nothing rotated): a copy kept aside by a contest takes its place once
      // and is renewed next; the one fallen back to refused too holds the key back (round 1).
      if (!outcome.uncertain && this.leaseMayWrite(store, lease)) {
        const kept = await store.reserve().catch(() => undefined);
        if (kept === "ready" && (await store.fallBack(lease).catch(() => false))) {
          this.log("warn", `ChatGPT sign-in '${ref.key}': its renewal was refused; Household switched to the other sign-in it kept aside and renews that one now`);
          return { outcome: "changed" };
        }
        if (kept === "used") {
          try { await store.reserveFailed(lease); return { outcome: "held" }; } catch { /* said as a failure below */ }
        }
      }
      return { outcome: "failed", usable: usable(), ...(outcome.uncertain ? { why: "uncertain" as const } : {}) };
    }
    // The old refresh token is spent from here: the rotated store goes into quarantine at once, the same bytes tried
    // again as P6.8b's keeper does (core's `leaseState`): `closing` (a disable's or a stop's drain) keeps trying until the
    // host ends the lease, `ended` stops at once, `live` within KEEP_ROTATED_MS (H1). Never "lost" while they can be kept.
    const text = outcome.readBack;
    this.mark(ref, text, "candidate");
    const keepUntil = this.now() + KEEP_ROTATED_MS;
    const lost = (): Result => (this.revoked(store) ? { outcome: "gone" } : { outcome: "failed", usable: false, why: "lost" });
    for (;;) {
      let wrote: void | "redundant" | "contested" | "conflict";
      try { wrote = await store.writeCandidate(text, lease); } catch {
        const state = (() => { try { return store.leaseState(lease); } catch { return "ended" as const; } })();
        if (state === "ended" || (state === "live" && this.now() >= keepUntil)) return lost();
        await this.deps.ctx.timers.sleep(500).catch(() => {});
        if (!this.leaseMayWrite(store, lease)) return lost();
        continue;
      }
      if (wrote === "redundant") {
        // A copy of the same sign-in (its refresh token the rotation's own), saved from outside while it exchanged, with a
        // token at least as fresh: kept; the renewal's result adds nothing (round 1, GPT M3: said at info, once).
        this.log("info", `ChatGPT sign-in '${ref.key}': a copy of the same sign-in was saved while it was renewed, with a token at least as fresh; Household kept that copy`);
        return { outcome: "changed" };
      }
      if (wrote === "contested") {
        // Another sign-in (a refresh token of its own) saved from outside while it exchanged: decided by issuance (`contest`).
        const outside = (await store.candidate().catch(() => undefined))?.outside;
        return this.contest(ref, store, lease, { text, digest: digestOf(text) }, outside);
      }
      if (wrote === "conflict") {
        // H-A: its store turned into no sign-in of the key (half a file, another account's) while it exchanged: the
        // renewal's result is kept beside it and the key withheld for repair, neither chosen; never sent again at once.
        this.log("warn", `ChatGPT sign-in '${ref.key}': its stored sign-in changed into something unusable while it was renewed; Household kept both and holds the key back: sign in again (house key signin ${this.deps.source} ${ref.key}) or remove it`);
        return { outcome: "held" };
      }
      break;
    }
    return this.decide(store, lease, text, digestOf(text), true);
  }

  /**
   * Whose a candidate (`text`, of digest `digest`) is decides it, by its own claims: the marker's account promotes it,
   * another's rejects it (the key ended). Core checks the digest is the waiting candidate's, under its lease (the narrow
   * right: a turned-off run's finishing holder too). A promotion that can't be made leaves it pending (decided later).
   */
  private async decide(store: PluginSigninStore, lease: Lease, text: string, digest: string, renewal: boolean): Promise<Result> {
    const candidate = storeOf(text);
    try {
      if (!candidate || candidate.accountId !== store.account) {
        // Said by its keepers' next look (the key ended), once.
        await store.reject(digest, lease);
        return { outcome: "foreign" };
      }
      await store.promote(digest, { account: candidate.accountId }, lease);
    } catch {
      return { outcome: store.current() ? "pending" : "gone" };
    }
    // A renewal whose new token is still due (a short-lived one) backs off as a failure would, never looping; said with
    // whether that new token is usable at all (M-C).
    return { outcome: "renewed", ...(renewal && this.due(candidate) ? { stillDue: true, usable: publishable(candidate, this.now()) } : {}) };
  }

  /**
   * A contested candidate (round 1: another sign-in beside it with a refresh token of its own). ChatGPT's check reads only
   * the claims, which can't tell which still works, so the copy whose tokens were issued later is used, by the two
   * files' own claims (never this computer's clock), and the other kept aside for one fallback (never deleted); claims
   * that can't be read or are equal hold both (`diverged`). One line says which.
   */
  private async contest(ref: KeyRef, store: PluginSigninStore, lease: Lease, candidate: { text: string; digest: string }, outside: string | undefined): Promise<Result> {
    const pick = outside === undefined ? undefined : issuedLater(outside, candidate.text, store.account);
    try {
      if (pick === undefined) { await store.holdBoth(candidate.digest, lease); return { outcome: "held" }; }
      await store.choose(candidate.digest, pick, lease);
    } catch {
      return { outcome: store.current() ? "pending" : "gone" };
    }
    this.log("info", `ChatGPT sign-in '${ref.key}': another sign-in was saved for it outside Household; Household uses the one issued later (${pick === "outside" ? "the one saved outside" : "its own renewal"}) and keeps the other aside in case that one is refused`);
    return { outcome: "changed" };
  }

  /**
   * A candidate left waiting (a cut renewal), decided by its claims under a verify-only lease: no VM, no command. None
   * readable while the key is still pending is a check that couldn't decide (it backs off: Opus M1).
   */
  private async verify(ask: Ask): Promise<Result> {
    const { ref, store } = ask;
    if (!store.current()) return { outcome: "gone" };
    if (this.deps.ctx.signal.aborted) return { outcome: "stopped" };
    const candidate = await store.candidate();
    if (!candidate) return { outcome: store.withheld() === "pending" ? "failed" : "not-due" };
    if (candidate.verdict === "foreign") return { outcome: "foreign" };
    this.mark(ref, candidate.text, "candidate");
    const lease = store.verifyLease(`check of ChatGPT sign-in ${ref.key}`);
    if (!lease) return { outcome: store.current() ? "failed" : "gone" };
    try {
      // Contested by another sign-in beside it (round 1): decided by issuance (`contest`).
      if (candidate.outside !== undefined) {
        this.mark(ref, candidate.outside);
        return await this.contest(ref, store, lease, candidate, candidate.outside);
      }
      return await this.decide(store, lease, candidate.text, candidate.digest, false);
    } finally { lease.end(); }
  }
}
