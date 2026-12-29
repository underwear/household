import { createHash } from "node:crypto";
import type { Cancel, KeyRef, Lease, PluginContext, PluginSigninStore, PluginUtilityVm, SourceOut, SourceRef } from "../../plugin-api/index.ts";
import { DONE_MARKER, EXCHANGE, publishable, RENEW_FOLDER, storeOf, storeOfAccountId, USABLE_MARGIN_MS, type ChatgptStore } from "./facts.ts";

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
/**
 * From the dispatch, the last moment a candidate's write may start (recovery ends at 75 s): under the stop's lease wait
 * of 100 s from its signal, which no dispatch follows.
 */
export const SAVE_MS = 95_000;
/** The driver's exec: the guest's deadline, its reaping and Bun's start, with room to spare. */
export const DRIVER_EXEC_MS = 45_000;
/** From the dispatch, how long the marker and the read-backs may take in all: 20 s are kept for the write after. */
export const RECOVERY_MS = 75_000;
/** msb's own margin on every exec (its timeout + 5 s), and a second more. */
const EXEC_MARGIN_MS = 6_000;
/** Kept for the read-backs while the marker is waited for. */
const READS_RESERVE_MS = 20_000;
const POLL_MS = 1_000;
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
}

/**
 * The exchange in `vm` under `lease` with `input` (the store's bytes, by stdin), and the recovery of what Codex wrote
 * (P6.4a H9). Nothing was sent when core refused the exec right before it ran (`unrun`: its guard at spawn), or when a
 * driver that completed says Codex never started (its exit and word, or its marker). Otherwise the token may have
 * rotated, and it is run once only:
 * - the marker is waited for (bounded): with it, an unchanged store is a certain outcome (nothing to save);
 * - candidates are read back (bounded) until one is `accept`ed, within the deadline: one that isn't (the old bytes,
 *   half a file, nothing) is tried again;
 * - none accepted: `uncertain` (the caller says so in fixed words). A command refused under the lease (it ended: a
 *   removal's cut, its cap) ends it all.
 */
export async function vmExchange(vm: PluginUtilityVm, input: string, lease: Lease, options: ExchangeOptions): Promise<ExchangeOutcome> {
  const folder = options.folder ?? RENEW_FOLDER;
  const now = options.now ?? Date.now;
  const deadline = options.deadline ?? now() + RECOVERY_MS;
  const sleep = (ms: number) => options.sleep(ms);
  const left = () => deadline - now();
  const timeout = (cap: number, reserve = 0) => Math.min(cap, left() - EXEC_MARGIN_MS - reserve);
  let gone = false;
  let ran: { ok: boolean; output: string; unrun?: true } | undefined;
  try {
    ran = await vm.exec([...EXCHANGE.slice(0, 2), exchangeScript(folder)], input, Math.max(1000, timeout(DRIVER_EXEC_MS)), lease, { dispatch: true });
  } catch { ran = undefined; gone = true; }
  if (ran?.unrun) return { dispatched: false, refused: true, ran: false };
  // Refused before it could run (its lease ended, the VM closed): nothing went.
  if (ran === undefined && gone) return { dispatched: false, refused: true, ran: false };
  // Trusted only from a driver that completed (its exit 0 and exactly that word).
  if (ran?.ok && driverStatus(ran.output) === "undispatched") return { dispatched: false, refused: false, ran: true };
  const read = async (path: string, cap: number, reserve = 0) => {
    const ms = timeout(cap, reserve);
    if (ms < 1000 || gone) return undefined;
    try {
      const back = await vm.exec(["cat", path], undefined, ms, lease);
      return back.ok ? back.output : undefined;
    } catch { gone = true; return undefined; }
  };
  let marker: ReturnType<typeof parseMarker>;
  for (let first = true; !marker && !gone && timeout(5000, READS_RESERVE_MS) >= 1000; first = false) {
    if (!first) await sleep(options.pollMs ?? POLL_MS);
    const text = await read(`${folder}/${DONE_MARKER}`, 5000, READS_RESERVE_MS);
    marker = text === undefined ? undefined : parseMarker(text);
  }
  if (marker && !marker.changed) {
    // The driver's own word against its marker's: when they disagree (or its exec failed), when Codex said a forced
    // refresh succeeded yet the file is unchanged, or the exchange timed out (a reaped writer stops the file changing,
    // but the provider may have rotated already): one bounded read looks for a rotated store before cleanup.
    const said = ran?.ok ? driverStatus(ran.output) : undefined;
    if (said !== marker.word || marker.word === "uncertain" || marker.word === "done") {
      const candidate = await read(`${folder}/auth.json`, 10_000);
      if (candidate !== undefined && options.accept(candidate)) return { dispatched: true, readBack: candidate, uncertain: false };
    }
    if (marker.word === "undispatched") return { dispatched: false, refused: false, ran: true };
    // Timed out with nothing recovered: a rotation may have happened that no file shows (said in fixed words).
    return { dispatched: true, uncertain: marker.word === "uncertain" };
  }
  for (let first = true; !gone && timeout(10_000) >= 1000; first = false) {
    if (!first) await sleep(options.pollMs ?? POLL_MS);
    const candidate = await read(`${folder}/auth.json`, 10_000);
    if (candidate !== undefined && options.accept(candidate)) return { dispatched: true, readBack: candidate, uncertain: false };
    // A complete driver whose store changed into something that isn't the rotated store: reading again won't help.
    if (marker && candidate !== undefined) break;
  }
  return { dispatched: true, uncertain: true };
}

/** The exchange's script: the pinned one (`EXCHANGE`), or a test's folder. */
const exchangeScript = (folder: string): string => (folder === RENEW_FOLDER ? EXCHANGE[2]! : EXCHANGE[2]!.replaceAll(JSON.stringify(RENEW_FOLDER), JSON.stringify(folder)));

/** What of the store the renewal VM still holds goes (best effort; the VM itself is removed next). */
export async function vmCleanup(vm: PluginUtilityVm, lease: Lease, folder: string = RENEW_FOLDER): Promise<boolean> {
  try { return (await vm.exec(["rm", "-rf", folder], undefined, 10_000, lease)).ok; } catch { return false; }
}

// ---- the keepers and the worker -----------------------------------------------------------------------------------------

/** How a renewal or verification ended. */
export type Outcome = "renewed" | "not-due" | "foreign" | "failed" | "pending" | "unrun" | "held" | "gone" | "stopped" | "waiting";

export interface KeeperDeps {
  ctx: Pick<PluginContext, "signins" | "agents" | "timers" | "log" | "signal">;
  source: string;
  now?: () => number;
  /** The exchange and its recovery (tests give their own deadline or folder). */
  exchange?: (vm: PluginUtilityVm, input: string, lease: Lease, accept: (candidate: string) => boolean) => Promise<ExchangeOutcome>;
}

/** One generation of what core asked to keep (`keep`): its refs, its out, its timers, what it published. */
interface Generation {
  readonly id: number;
  readonly out: SourceOut;
  readonly refs: Map<string, KeyRef>;
  readonly timers: Map<string, Cancel>;
  /** What it last published of each key (a token, or none). */
  readonly published: Map<string, string | undefined>;
  /** Keys whose look is running, and those asked for again meanwhile (one more after, reading afresh). */
  readonly looking: Set<string>;
  readonly again: Set<string>;
  /** Keys whose ended state this generation has said already. */
  readonly said: Set<string>;
  stopped: boolean;
}

/** One renewal asked for: the key's ref and store, and whether it may skip a backoff (a lapsed token). */
interface Ask { ref: KeyRef; store: PluginSigninStore; force: boolean; verify: boolean }

const jobOf = (ref: KeyRef) => `${ref.key}\n${ref.life ?? ""}`;
/** A key's ref with the revision its value was read under (a publication of an older one is ignored by core). */
const withRev = (ref: KeyRef, rev: number): SourceRef => ({ ...ref, rev } as SourceRef);
const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");

export class ChatgptKeeper {
  private readonly now: () => number;
  /** By key and life: failed renewals in a row and when the next may run (outlives every keeper). */
  private readonly failures = new Map<string, { count: number; retryAt: number }>();
  /** The renewals asked for and not begun, in order, and the one under way: one at a time, whichever keeper asks. */
  private readonly queue: string[] = [];
  private readonly asks = new Map<string, Ask>();
  private readonly underway = new Map<string, Promise<Outcome>>();
  private readonly waiting = new Map<string, { promise: Promise<Outcome>; resolve: (outcome: Outcome) => void }>();
  private running: Promise<void> | undefined;
  /** The generations not stopped yet, newest last. */
  private readonly generations: Generation[] = [];
  private count = 0;

  constructor(private readonly deps: KeeperDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** What core asks to keep from now on (`CredentialSourceContribution.keep`): resolves once each key's first look is done. */
  async keep(_generation: number, refs: readonly SourceRef[], out: SourceOut): Promise<void> {
    const gen: Generation = { id: ++this.count, out, refs: new Map(), timers: new Map(), published: new Map(), looking: new Set(), again: new Set(), said: new Set(), stopped: false };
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

  /** Whether a renewal of key `key`'s life is queued or under way (tests). */
  pending(ref: KeyRef): boolean { return this.asks.has(jobOf(ref)) || this.underway.has(jobOf(ref)); }

  /** Key `ref`'s failure record, if its last renewals failed (tests). */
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

  private publish(gen: Generation, ref: KeyRef, rev: number, store: ChatgptStore | undefined): void {
    if (gen.stopped) return;
    const token = store && publishable(store, this.now()) ? store.accessToken : undefined;
    if (gen.published.has(ref.key) && gen.published.get(ref.key) === token) return;
    try {
      if (token) gen.out.publish(withRev(ref, rev), token, store!.expiresAt - USABLE_MARGIN_MS);
      else gen.out.withdraw(withRev(ref, rev));
    } catch { /* a late generation's out: ignored by core */ }
    gen.published.set(ref.key, token);
  }

  private ended(gen: Generation, ref: KeyRef, words: string): void {
    if (gen.stopped) return;
    try { gen.out.ended(ref); } catch { /* ignored */ }
    if (!gen.said.has(ref.key)) { gen.said.add(ref.key); this.log("warn", words); }
  }

  /** Key `ref`'s look, one at a time per key (one asked for meanwhile runs once more after, reading afresh). */
  private async look(gen: Generation, ref: KeyRef, first: boolean): Promise<void> {
    if (gen.stopped) return;
    if (gen.looking.has(ref.key)) { gen.again.add(ref.key); return; }
    gen.looking.add(ref.key);
    try {
      let firstLook = first;
      do {
        gen.again.delete(ref.key);
        await this.lookOnce(gen, ref, firstLook);
        firstLook = false;
      } while (gen.again.has(ref.key) && !gen.stopped);
    } finally { gen.looking.delete(ref.key); }
  }

  /** Publishes what key `ref`'s store has, asks for its renewal or verification when one is due, schedules the next look. */
  private async lookOnce(gen: Generation, ref: KeyRef, first: boolean): Promise<void> {
    const store = this.store(ref);
    if (!store || !store.current()) return; // its life is gone: a new keep comes with the next one
    const name = ref.key;
    const again = `house key signin ${this.deps.source} ${name}`;
    const job = jobOf(ref);
    try {
      const withheld = store.withheld();
      if (withheld === "pending") {
        // A renewal's candidate waits to be decided: nothing served; decided by its claims once the reload is over (one
        // that couldn't be decided is looked at again after its backoff).
        if (this.underway.has(job) || this.asks.has(job)) return;
        const failing = this.failures.get(job);
        if (failing && this.now() < failing.retryAt) { this.later(gen, failing.retryAt - this.now(), ref); return; }
        this.ask(gen, ref, store, { verify: true });
        return;
      }
      if (withheld === "foreign") { this.ended(gen, ref, `ChatGPT sign-in '${name}' was renewed for another account: it is kept aside and never used; sign in again (${again})`); return; }
      if (withheld !== undefined) { this.ended(gen, ref, `ChatGPT sign-in '${name}': its sign-in data doesn't match the key; its bots get no answers from ChatGPT until it is signed in again (${again})`); return; }
      const read = await store.read("auth.json");
      if (gen.stopped) return;
      // Not signed in on this Household (a re-sign-in cut after its reset, restored without its store): nothing to serve
      // or renew; a sign-in brings a new life and a new keep. Said by status, never "ended".
      if (!read) { if (first) this.log("info", `ChatGPT sign-in '${name}' is not signed in on this Household: its bots get no answers from ChatGPT until it is signed in (${again})`); return; }
      const current = storeOfAccountId(read.text, store.account);
      if (!current) { this.ended(gen, ref, `ChatGPT sign-in '${name}': its sign-in data doesn't match the key; its bots get no answers from ChatGPT until it is signed in again (${again})`); return; }
      const at = this.now();
      const usable = publishable(current, at);
      const due = !usable || at >= refreshDueAt(current);
      // Not due (renewed, signed in anew): nothing failing to wait on any more.
      if (!due) this.failures.delete(job);
      const failing = this.failures.get(job);
      const pending = this.asks.has(job) || this.underway.has(job);
      // A token this keeper handed out that is unusable now: renewed at once, even during a backoff, before it goes.
      const lapsed = gen.published.get(name) !== undefined && !usable;
      if (due && !pending && (!failing || at >= failing.retryAt || lapsed)) this.ask(gen, ref, store, { force: lapsed });
      else if (pending) this.renewing(gen, ref);
      this.publish(gen, ref, read.rev, usable ? current : undefined);
      let wake = at + INTERVAL_MS;
      const wakeAt = (time: number) => { if (time > at) wake = Math.min(wake, time); };
      if (failing) wakeAt(failing.retryAt);
      if (usable) {
        // Its due time only while nothing is asked for it yet (its outcome wakes this keeper).
        if (!failing && !pending) wakeAt(refreshDueAt(current));
        wakeAt(current.expiresAt - USABLE_MARGIN_MS);
      }
      this.later(gen, wake - this.now(), ref);
    } catch {
      // Its life gone or its revision moved while it read (a promotion, a reset, a removal): the store says so, quietly.
      if (!store.current() || gen.stopped) return;
      this.log("warn", "ChatGPT sign-in publication failed");
      this.later(gen, 30_000, ref);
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
    try { gen.out.renewing(ref, promise.then(() => undefined, () => undefined)); } catch { /* ignored */ }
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
        const run = (ask.verify ? this.verify(ask) : this.renew(ask)).catch((): Outcome => "failed");
        this.underway.set(job, run);
        const outcome = await run;
        this.underway.delete(job);
        this.outcome(ask, outcome);
        waiting?.resolve(outcome);
      }
    })().finally(() => { this.running = undefined; if (this.queue.length) this.pump(); });
  }

  /**
   * A job's outcome recorded (its backoff) and told: every keeper holding that key's life reads its store again. A
   * candidate that couldn't be decided backs off quietly (never a loop); a renewal refused right before its dispatch
   * (a sign-in or removal taking the key) is looked at again in a while, not at once.
   */
  private outcome(ask: Ask, outcome: Outcome): void {
    const job = jobOf(ask.ref);
    if (outcome === "renewed" && !ask.verify) { /* its backoff is the renewal's own (`decide`) */ }
    else if (outcome === "renewed" || outcome === "not-due" || outcome === "foreign") this.failures.delete(job);
    if (outcome === "pending" || (ask.verify && outcome === "failed")) {
      const count = (this.failures.get(job)?.count ?? 0) + 1;
      this.failures.set(job, { count, retryAt: this.now() + Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** (count - 1)) });
    }
    for (const gen of [...this.generations]) {
      const held = gen.refs.get(ask.ref.key);
      if (!held || held.life !== ask.ref.life || gen.stopped || outcome === "gone" || outcome === "stopped") continue;
      if (outcome === "unrun") this.later(gen, RETRY_MS, held);
      else void this.look(gen, held, false);
    }
  }

  /** A failed renewal of key `ref` recorded: the next waits longer (30 s doubling, at most 30 min); said in fixed words. */
  private failed(ref: KeyRef, usable: boolean): void {
    const job = jobOf(ref);
    const count = (this.failures.get(job)?.count ?? 0) + 1;
    const wait = Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** (count - 1));
    this.failures.set(job, { count, retryAt: this.now() + wait });
    this.log("warn", usable
      ? `ChatGPT sign-in '${ref.key}': renewal failed; its current token stays in use, next try in ${waitWords(wait)}`
      : `ChatGPT sign-in '${ref.key}': renewal failed; it has no live token, so its bots get no answers from ChatGPT; next try in ${waitWords(wait)} (or sign in again: house key signin ${this.deps.source} ${ref.key})`);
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
   * (none: the VM closed first, then `whenFree`, then from the VM again); under the lease the exchange and what follows.
   * Before the dispatch it is given up quietly once the key isn't wanted (no keeper of its life, Household stopping).
   */
  private async renew(ask: Ask): Promise<Outcome> {
    const { ref, store } = ask;
    const mayGo = () => store.current() && !this.deps.ctx.signal.aborted && this.wanted(ref);
    if (!mayGo()) return store.current() ? "stopped" : "gone";
    const failing = this.failures.get(jobOf(ref));
    if (failing && this.now() < failing.retryAt && !ask.force) return "waiting";
    // Its store as it is now, no lease held: nothing eligible boots nothing.
    const snapshot = storeOfAccountId((await store.read("auth.json").catch(() => undefined))?.text, store.account);
    if (!snapshot || !this.due(snapshot)) return "not-due";
    for (let round = 0; ; round++) {
      if (!mayGo()) return store.current() ? "stopped" : "gone";
      const vm = await this.vm();
      if (!vm) {
        if (!mayGo()) return store.current() ? "stopped" : "gone";
        this.failed(ref, publishable(snapshot, this.now()));
        return "failed";
      }
      const lease = mayGo() ? store.lease(`renewal of ChatGPT sign-in ${ref.key}`) : undefined;
      if (!lease) {
        // Its VM goes before it waits (its place passes on: an attempt reserving this key boots its own).
        await vm.close().catch(() => {});
        if (!store.current()) return "gone";
        if (store.withheld() !== undefined) return "held";
        if (!mayGo()) return "stopped";
        if (round >= 3) { this.failed(ref, publishable(snapshot, this.now())); return "failed"; }
        await store.whenFree();
        continue;
      }
      let ran = false;
      try {
        const outcome = await this.underLease(ref, store, vm, lease, mayGo, (did) => { ran = did; });
        if (ran && !(await vmCleanup(vm, lease))) this.log("warn", `ChatGPT sign-in '${ref.key}': its renewal VM's copy of the sign-in could not be cleaned up; the VM is removed now`);
        return outcome;
      } finally {
        lease.end();
        // Its removal is never waited for here (its place passes on once it is gone).
        void vm.close().catch(() => {});
      }
    }
  }

  /** Under the key's lease: the store read again, the exchange dispatched once, the rotated store quarantined and decided. */
  private async underLease(ref: KeyRef, store: PluginSigninStore, vm: PluginUtilityVm, lease: Lease, mayGo: () => boolean, ranIt: (ran: boolean) => void): Promise<Outcome> {
    const read = await store.read("auth.json");
    const input = read?.text;
    const current = storeOfAccountId(input, store.account);
    // Gone, malformed, another account's: never sent. Renewed meanwhile: nothing to do.
    if (input === undefined) return store.current() ? "not-due" : "gone";
    if (!current) return "held";
    if (!this.due(current)) return "not-due";
    const dispatchedAt = this.now();
    const accept = (candidate: string) => candidate !== input && storeOf(candidate) !== undefined;
    const outcome = await (this.deps.exchange ?? ((on, text, held, ok) => vmExchange(on, text, held, { accept: ok, now: this.now, sleep: (ms) => this.deps.ctx.timers.sleep(ms).catch(() => {}) })))(vm, input, lease, accept);
    ranIt(outcome.dispatched || outcome.ran);
    if (!outcome.dispatched) {
      // Refused right before it ran (a removal, a reset, Household stopping, its guard at spawn): no failure. Anything else is one.
      if (outcome.refused || !mayGo()) return "unrun";
      this.failed(ref, publishable(current, this.now()));
      return "failed";
    }
    if (outcome.readBack === undefined) {
      if (outcome.uncertain) this.log("warn", `ChatGPT sign-in '${ref.key}': a renewal may have rotated its token and it could not be read back; if its bots get no answers, sign in again (house key signin ${this.deps.source} ${ref.key})`);
      this.failed(ref, publishable(current, this.now()));
      return "failed";
    }
    // The old refresh token is spent from here: the rotated store goes into quarantine at once, retried within the budget.
    const text = outcome.readBack;
    let written = false;
    for (let tries = 0; !written && this.now() < dispatchedAt + SAVE_MS; tries++) {
      try { await store.writeCandidate(text, lease); written = true; } catch (error) {
        if (!store.current() || tries >= 2) { if (!store.current()) return "gone"; break; }
        void error;
        await this.deps.ctx.timers.sleep(200 * (tries + 1)).catch(() => {});
      }
    }
    if (!written) {
      this.log("warn", `ChatGPT sign-in '${ref.key}': a renewal rotated its token and it could not be saved; if its bots get no answers, sign in again (house key signin ${this.deps.source} ${ref.key})`);
      this.failed(ref, false);
      return "failed";
    }
    return this.decide(ref, store, lease, text, digestOf(text), true);
  }

  /**
   * Whose a candidate (`text`, of digest `digest`) is decides it, by its own claims: the marker's account promotes it,
   * another's rejects it (the key ended). Core checks the digest is the waiting candidate's, under its lease (the narrow
   * right: a turned-off run's finishing holder too). A promotion that can't be made leaves it pending (decided later).
   */
  private async decide(ref: KeyRef, store: PluginSigninStore, lease: Lease, text: string, digest: string, renewal: boolean): Promise<Outcome> {
    const candidate = storeOf(text);
    try {
      if (!candidate || candidate.accountId !== store.account) {
        // Said by its keepers' next look (the key ended), once.
        await store.reject(digest, lease);
        return "foreign";
      }
      await store.promote(digest, { account: candidate.accountId }, lease);
    } catch {
      return store.current() ? "pending" : "gone";
    }
    // A renewal whose new token is still due (a short-lived one) backs off as a failure would, never looping.
    if (renewal && this.due(candidate)) this.failed(ref, publishable(candidate, this.now()));
    else this.failures.delete(jobOf(ref));
    return "renewed";
  }

  /** A candidate left waiting (a cut renewal), decided by its claims under a verify-only lease: no VM, no command. */
  private async verify(ask: Ask): Promise<Outcome> {
    const { ref, store } = ask;
    if (!store.current()) return "gone";
    if (this.deps.ctx.signal.aborted) return "stopped";
    const candidate = await store.candidate();
    if (!candidate) return "not-due";
    if (candidate.verdict === "foreign") return "foreign";
    const lease = store.verifyLease(`check of ChatGPT sign-in ${ref.key}`);
    if (!lease) return store.current() ? "failed" : "gone";
    try { return await this.decide(ref, store, lease, candidate.text, candidate.digest, false); } finally { lease.end(); }
  }
}
