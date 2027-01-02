import { createHash } from "node:crypto";
import type { Cancel, KeyRef, Lease, PluginContext, PluginSigninStore, PluginUtilityVm, SourceOut, SourceRef } from "../../plugin-api/index.ts";
import { EXCHANGE, forVerification, metaProblem, parseCredentials, parseProfile, parseStatus, READ_BACK, RENEW_STATUS, SIGNIN_SCOPES, VERIFY, type ClaudeAccount, type ClaudeCredentials } from "./facts.ts";

/*
 * Keeps Claude sign-ins fresh (p68-design.md §2.4): each key's token published as its store has it, renewed in a VM 90
 * minutes before it runs out, through core's store (`ctx.signins`): a lease, the exchange dispatched once, the rotated
 * file into quarantine at once, `claude auth status` on it, then promoted (the marker's organization) or rejected
 * (another's: the key ended). A renewal cut after its exchange leaves its candidate pending: a verification (the
 * provider asked whose the candidate's access token is, its refresh token never handed in) runs after 5 minutes, then
 * less often (up to hourly), and gives up after `VERIFY_TRIES` (the key ended, "sign in again"). A failed renewal is
 * tried again in 5 minutes, the backoff shared by every keeper of the activation; an ended sign-in (its refresh token
 * past its end, or rejected) is looked at hourly. No renewal or verification starts before the reload that started
 * its keeper has handed its keys over and finished (the first-look rule). A token is withdrawn when it runs out (its
 * `expiresAt`), and one this keeper published that ran out during a backoff is renewed at once.
 */

/** Renew this long before a token runs out: a VM boot and Claude's answer fit many times over. */
export const RENEW_BEFORE_MS = 90 * 60_000;
/** A failed renewal, or a verification that couldn't decide, is tried again after this. */
export const RETRY_MS = 5 * 60_000;
/** An ended sign-in is looked at this often (a new sign-in brings a new life and a new keep). */
export const ENDED_LOOK_MS = 60 * 60_000;
/** The budgets from the dispatch: the exchange, its read-back, its status (§2.4). */
export const EXCHANGE_MS = 65_000;
export const READ_BACK_MS = 10_000;
export const STATUS_MS = 35_000;
/** How many verifications of a pending candidate are tried (5, 10, 20, 40 minutes, then hourly) before giving up. */
export const VERIFY_TRIES = 8;
/** The longest a verification waits for the next. */
export const VERIFY_MAX_MS = 60 * 60_000;
/**
 * How long rotated bytes in hand are tried into quarantine (a write that fails for a moment): never given up while the
 * lease may still write them, within its cap (core ends it at 3 minutes past a disable, 100 s past a stop's signal).
 */
export const KEEP_ROTATED_MS = 170_000;
/** The shortest timeout a sign-in VM's command gets (the host's floor): no read starts with less of its budget left. */
const COMMAND_FLOOR_MS = 1_000;
/** The delay after the `n`th failure in a row (5 min doubling, at most hourly). */
const backoff = (n: number) => Math.min(VERIFY_MAX_MS, RETRY_MS * 2 ** Math.max(0, n - 1));
/** The longest a timer waits (a later look re-arms it). */
const MAX_TIMER_MS = 2_147_483_647;

/** How a renewal or verification ended, for the keeper that waits on it. */
export type Outcome = "renewed" | "not-due" | "pending" | "foreign" | "failed" | "lost" | "unrun" | "gone" | "withheld" | "stopped" | "busy";

export interface KeeperDeps {
  ctx: Pick<PluginContext, "signins" | "agents" | "timers" | "log" | "signal"> & Partial<Pick<PluginContext, "secrets">>;
  source: string;
  now?: () => number;
}

/** One generation of what core asked to keep (`keep`): its refs, its out, its timers, what it published. */
interface Generation {
  readonly id: number;
  readonly out: SourceOut;
  readonly refs: Map<string, KeyRef>;
  /** Its one next look per key (a second arming replaces the first). */
  readonly timers: Map<string, Cancel>;
  /** What it last published of each key (a token, or none). */
  readonly published: Map<string, string | undefined>;
  stopped: boolean;
  /** Its reload committed: what it publishes is live (until a successor commits). */
  inForce: boolean;
}

const jobOf = (ref: KeyRef) => `${ref.key}\n${ref.life ?? ""}`;
/** A key's ref with the revision its value was read under (a publication of an older one is ignored by core). */
const withRev = (ref: KeyRef, rev: number): SourceRef => ({ ...ref, rev } as SourceRef);

export class ClaudeKeeper {
  private readonly now: () => number;
  /** When each key's life may be tried again after a failure (the backoff every keeper of this activation shares). */
  private readonly retryAt = new Map<string, number>();
  /**
   * The renewal or verification under way of each key's life: one at a time, whichever keeper asks (they coalesce). Its
   * `abort` gives up what it waits for before its dispatch (a VM's place, image, boot; the key's slot) once no keeper of
   * the activation holds that key's life any more; a dispatched exchange is never cut by it.
   */
  private readonly jobs = new Map<string, { promise: Promise<Outcome>; abort: AbortController }>();
  /** Completed verifications of each key's life's pending candidate that couldn't decide, in a row (the 8-try limit). */
  private readonly verifyFailures = new Map<string, number>();
  /** Verifications that never got to check (a VM that didn't start), in a row: their own retry, no limit (M5). */
  private readonly bootFailures = new Map<string, number>();
  /** Key lives whose verifications were given up (`VERIFY_TRIES` checks that couldn't decide): said ended, none more. */
  private readonly gaveUp = new Set<string>();
  /** The access token a key's life's last promotion made canonical: what a live publication must carry (M1). */
  private readonly expected = new Map<string, string>();
  /**
   * Who waits for a key's life's renewed token to be live at the gateway (a hold on its requests): let go by a
   * publication of it through the keeper in force (whichever that is by then), once no keeper holds the life, at the
   * activation's end, or at a bound. Never by a retired keeper's read (M1). Let go at the bound, it says `publishing`: the
   * token may still come, and the requests already held keep their own bound for it (r4 M1).
   */
  private readonly liveWaits = new Map<string, Set<() => void>>();
  /** The keepers (by generation) whose publication read of a waited-for key life failed since its wait began. */
  private readonly failedReads = new Map<string, Set<number>>();
  /** Each key's life's wait for its renewed token to be live, set before its job wakes any keeper. */
  private readonly liveAfter = new Map<string, Promise<void | "publishing">>();
  /** The generations not stopped yet, newest last. */
  private readonly generations: Generation[] = [];
  private count = 0;

  constructor(private readonly deps: KeeperDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** What core asks to keep from now on (`CredentialSourceContribution.keep`): resolves once each key's first look is done. */
  async keep(_generation: number, refs: readonly SourceRef[], out: SourceOut): Promise<void> {
    const gen: Generation = { id: ++this.count, out, refs: new Map(), timers: new Map(), published: new Map(), stopped: false, inForce: false };
    for (const ref of refs) if (ref.target === "key" && ref.life && ref.account && ref.key) gen.refs.set(ref.key, ref);
    this.generations.push(gen);
    // In force once its reload committed: the ones before stop; never in force (failed, replaced first): it stops.
    void out.committed.then((inForce) => {
      if (!inForce) { this.stop(gen); return; }
      gen.inForce = !gen.stopped;
      // What it published while pending is live now: whoever waited for it is let go (M1).
      if (gen.inForce) for (const ref of gen.refs.values()) { const token = gen.published.get(ref.key); if (token) this.live(jobOf(ref), token); }
      for (const other of [...this.generations]) if (other.id < gen.id) this.stop(other);
    }, () => this.stop(gen));
    await Promise.all([...gen.refs.values()].map((ref) => this.look(gen, ref, true)));
  }

  /** Every generation stopped (the activation is ending). */
  stopAll(): void { for (const gen of [...this.generations]) this.stop(gen); }

  private stop(gen: Generation): void {
    gen.stopped = true;
    for (const cancel of gen.timers.values()) cancel();
    gen.timers.clear();
    const at = this.generations.indexOf(gen);
    if (at >= 0) this.generations.splice(at, 1);
    // What no keeper holds any more (its key removed, or no bot runs on it): its job given up before its dispatch, its
    // backoff and failures forgotten.
    const held = (id: string) => this.generations.some((each) => [...each.refs.values()].some((ref) => jobOf(ref) === id));
    for (const [id, job] of this.jobs) if (!held(id)) job.abort.abort();
    for (const map of [this.retryAt, this.verifyFailures, this.bootFailures, this.expected]) for (const id of [...map.keys()]) if (!held(id) && !this.jobs.has(id)) map.delete(id);
    for (const id of [...this.gaveUp]) if (!held(id) && !this.jobs.has(id)) this.gaveUp.delete(id);
    // A wait for a token no keeper holds any more is over (cancellation settles it).
    for (const id of [...this.liveWaits.keys()]) if (!held(id)) this.release(id);
  }

  private later(gen: Generation, ms: number, ref: KeyRef): void {
    if (gen.stopped || this.deps.ctx.signal.aborted) return;
    gen.timers.get(ref.key)?.();
    gen.timers.delete(ref.key);
    let cancel: Cancel | undefined;
    try {
      cancel = this.deps.ctx.timers.timeout(() => { if (gen.timers.get(ref.key) === cancel) gen.timers.delete(ref.key); void this.look(gen, ref, false); }, Math.min(MAX_TIMER_MS, Math.max(1000, ms)));
    } catch { return; /* the activation ended */ }
    gen.timers.set(ref.key, cancel);
  }

  /** Tokens this keeper handled marked for the log's redaction (replaced per key's life: AGENTS.md). */
  private mark(ref: KeyRef, credentials: ClaudeCredentials | undefined): void {
    if (!credentials) return;
    try {
      this.deps.ctx.secrets?.mark(`${jobOf(ref)}:access`, credentials.accessToken, credentials.expiresAt);
      this.deps.ctx.secrets?.mark(`${jobOf(ref)}:refresh`, credentials.refreshToken);
    } catch { /* a mark never fails */ }
  }

  private store(ref: KeyRef): PluginSigninStore | undefined {
    try { return this.deps.ctx.signins?.store(ref); } catch { return undefined; }
  }

  private log(level: "info" | "warn", text: string): void {
    try { this.deps.ctx.log[level](text); } catch { /* never the keeper's failure */ }
  }

  private publish(gen: Generation, ref: KeyRef, rev: number, credentials: ClaudeCredentials | undefined): void {
    if (gen.stopped) return;
    const token = credentials && credentials.expiresAt > this.now() ? credentials.accessToken : undefined;
    try {
      if (token) gen.out.publish(withRev(ref, rev), token, credentials!.expiresAt);
      else gen.out.withdraw(withRev(ref, rev));
    } catch { /* a late generation's out: ignored by core */ }
    gen.published.set(ref.key, token);
    if (token && gen.inForce) this.live(jobOf(ref), token);
  }

  /** A token of key life `id` live at the gateway: who waits for it (its expected token, or any when none) is let go. */
  private live(id: string, token: string): void {
    const want = this.expected.get(id);
    if (want !== undefined && want !== token) return;
    this.release(id);
  }

  private release(id: string): void {
    const waits = this.liveWaits.get(id);
    this.liveWaits.delete(id);
    this.failedReads.delete(id);
    for (const done of waits ?? []) done();
  }

  /**
   * A keeper's publication read of key life `ref` failed: once every keeper holding that life has failed since the wait
   * began, the wait is over at once (a definite failure: the rotation is on disk, each keeper's retry republishes later).
   */
  private readFailed(gen: Generation, ref: KeyRef): void {
    const id = jobOf(ref);
    const failed = this.failedReads.get(id);
    if (!failed || !this.liveWaits.has(id)) return;
    failed.add(gen.id);
    const holders = this.generations.filter((each) => !each.stopped && each.refs.get(ref.key)?.life === ref.life);
    if (holders.every((each) => failed.has(each.id))) this.release(id);
  }

  /**
   * Waits for key life `id`'s renewed token to be live (see `liveWaits`); at once when no keeper holds it. Resolves
   * `publishing` at its bound: the gateway then holds no new request for it, and lets each one it holds already wait out
   * its own 5 s (one that came just before the bound keeps the rest of it: r4 M1).
   */
  private waitLive(ref: KeyRef): Promise<void | "publishing"> {
    const id = jobOf(ref);
    if (this.deps.ctx.signal.aborted || !this.generations.some((each) => each.refs.get(ref.key)?.life === ref.life)) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void | "publishing">();
    let cancel: Cancel | undefined;
    const aborted = () => done();
    const quit = () => { this.deps.ctx.signal.removeEventListener("abort", aborted); cancel?.(); };
    const done = (why?: "publishing") => {
      quit();
      const left = this.liveWaits.get(id);
      left?.delete(done);
      if (left?.size === 0) { this.liveWaits.delete(id); this.failedReads.delete(id); }
      resolve(why);
    };
    if (!this.failedReads.has(id)) this.failedReads.set(id, new Set());
    const waits = this.liveWaits.get(id) ?? new Set();
    waits.add(done);
    this.liveWaits.set(id, waits);
    this.deps.ctx.signal.addEventListener("abort", aborted, { once: true });
    // Bounded (a stop waits for it): past it, the token's publication is no longer waited for here.
    try { cancel = this.deps.ctx.timers.timeout(() => done("publishing"), 10_000); } catch { done(); }
    return promise;
  }

  private ended(gen: Generation, ref: KeyRef, words: string | undefined): void {
    if (gen.stopped) return;
    try { gen.out.ended(ref); } catch { /* ignored */ }
    if (words !== undefined) this.log("warn", words);
  }

  /** Key `ref`'s look: publish what its store has, then renew, verify, or schedule the next look. */
  private async look(gen: Generation, ref: KeyRef, first: boolean): Promise<void> {
    if (gen.stopped) return;
    const store = this.store(ref);
    if (!store || !store.current()) { for (const map of [this.retryAt, this.verifyFailures, this.bootFailures, this.expected]) map.delete(jobOf(ref)); this.gaveUp.delete(jobOf(ref)); return; } // its life is gone: a new keep comes with the next one
    const name = ref.key;
    const again = `(house key signin ${this.deps.source} ${name})`;
    try {
      const withheld = store.withheld();
      if (withheld === "pending") { await this.pending(gen, ref, store, first); return; }
      if (withheld === "foreign") { this.ended(gen, ref, `Claude sign-in '${name}' was renewed for another account: it is kept aside and never used; sign in again ${again}`); return; }
      if (withheld === "incomplete") { this.ended(gen, ref, `Claude sign-in '${name}': a crash left its sign-in data unfinished; its bots get no answers from Claude until it is signed in again ${again}`); return; }
      if (withheld === "diverged") { this.ended(gen, ref, `Claude sign-in '${name}': another sign-in was saved for it outside Household while it was renewed, and neither it nor Household's renewal could be confirmed with Claude: both are kept, and its bots get no answers from Claude until it is signed in again ${again}`); return; }
      if (withheld !== undefined) { this.ended(gen, ref, `Claude sign-in '${name}': its sign-in data doesn't match the key; its bots get no answers from Claude until it is signed in again ${again}`); return; }
      const read = await store.read("credentials.json");
      let credentials = read ? parseCredentials(read.text) : undefined;
      // Not signed in on this Household (restored from a backup, a re-sign-in cut after its reset): nothing to serve or
      // renew; a sign-in brings a new life and a new keep. Said by status, never "ended".
      if (!read) { if (first) this.log("info", `Claude sign-in '${name}' is not signed in on this Household: its bots get no answers from Claude until it is signed in ${again}`); return; }
      if (!credentials) { this.ended(gen, ref, `Claude sign-in '${name}': its sign-in data doesn't match the key; its bots get no answers from Claude until it is signed in again ${again}`); return; }
      let rev = read.rev;
      const now = this.now();
      const over = credentials.refreshTokenExpiresAt !== undefined && credentials.refreshTokenExpiresAt <= now;
      const due = credentials.expiresAt - now < RENEW_BEFORE_MS && !over;
      const wait = (this.retryAt.get(jobOf(ref)) ?? 0) - now;
      const usable = credentials.expiresAt > now;
      // A token this keeper published that ran out during a backoff: withdrawn, and renewed at once.
      const lapsed = gen.published.get(name) !== undefined && !usable;
      if (due && (first || (wait > 0 && !lapsed))) {
        this.publish(gen, ref, rev, credentials);
        // Looked at again when the backoff ends or the token runs out, whichever comes first.
        this.later(gen, Math.max(0, this.within(wait, credentials)), ref);
        return;
      }
      // The first-look rule: no renewal before the reload this keeper runs in has handed its keys over and finished.
      if (due && !(await gen.out.reloaded.catch(() => false))) return;
      if (gen.stopped) return;
      if (due) {
        // A token that ran out goes once its renewal is under way: meanwhile requests wait for the new one.
        if (gen.published.get(name) !== undefined && !usable) this.publish(gen, ref, rev, undefined);
        // The gateway holds requests on the key until this keeper has published what the renewal left (M1): its
        // notification settles once that is done or the renewal definitely failed, never at the job's bare outcome.
        const { outcome, settle } = await this.renewal(gen, ref, store);
        try {
          if (gen.stopped) return;
          if (outcome === "gone" || outcome === "stopped") return;
          if (outcome === "pending") { this.later(gen, RETRY_MS, ref); return; }
          if (outcome === "foreign" || outcome === "withheld") { void this.look(gen, ref, false); return; }
          if (outcome === "failed" || outcome === "lost" || outcome === "unrun") {
            const now2 = await store.read("credentials.json").catch(() => undefined);
            const stored = now2 ? parseCredentials(now2.text) : undefined;
            const alive = stored && stored.expiresAt > this.now();
            if (now2) this.publish(gen, ref, now2.rev, stored);
            this.later(gen, this.within(RETRY_MS, alive ? stored : undefined), ref);
            return;
          }
          // Renewed (or renewed meanwhile by another keeper): the store looked at again, published before the hold ends.
          const fresh = await store.read("credentials.json");
          credentials = fresh ? parseCredentials(fresh.text) : undefined;
          if (!fresh || !credentials) { void this.look(gen, ref, false); return; }
          rev = fresh.rev;
          this.publish(gen, ref, rev, credentials);
        } finally { settle(); }
      }
      this.publish(gen, ref, rev, credentials);
      const ended = credentials.refreshTokenExpiresAt !== undefined && credentials.refreshTokenExpiresAt <= this.now();
      if (ended) {
        if (!(credentials.expiresAt > this.now())) this.ended(gen, ref, `Claude sign-in '${name}' has ended: its bots get no answers from Claude until it is signed in again ${again}`);
        this.later(gen, this.within(ENDED_LOOK_MS, credentials), ref);
      } else {
        this.later(gen, credentials.expiresAt - RENEW_BEFORE_MS - this.now(), ref);
      }
    } catch {
      // Its life gone or its revision moved while it read (a promotion, a reset, a removal): the store says so, quietly.
      if (!store.current() || gen.stopped) return;
      this.readFailed(gen, ref);
      this.later(gen, RETRY_MS, ref);
    }
  }

  /** How long until the token goes (it is withdrawn then, and a renewal tried at once), at most `ms`. */
  private within(ms: number, credentials: ClaudeCredentials | undefined): number {
    const now = this.now();
    return credentials && credentials.expiresAt > now ? Math.min(ms, credentials.expiresAt - now) : ms;
  }

  /**
   * A key whose renewal's candidate waits: nothing served; a verification after the first look, then after 5, 10, 20,
   * 40 minutes and hourly; after `VERIFY_TRIES` completed checks that couldn't decide, none any more: the key is said
   * ended, to be signed in again (Opus M2). A verification whose VM never started is retried on its own delay and counts
   * for nothing (M5). Each outcome is counted and scheduled once, in the shared job (`job`), whatever keeper waits.
   */
  private async pending(gen: Generation, ref: KeyRef, store: PluginSigninStore, first: boolean): Promise<void> {
    const id = jobOf(ref);
    if (this.gaveUp.has(id)) { this.ended(gen, ref, undefined); return; }
    const wait = (this.retryAt.get(id) ?? 0) - this.now();
    if (first || wait > 0) { this.later(gen, Math.max(0, wait), ref); return; }
    if (!(await gen.out.reloaded.catch(() => false)) || gen.stopped) return;
    const outcome = await this.job(gen, ref, (signal) => this.verify(ref, store, signal), "verify");
    if (gen.stopped || outcome === "gone" || outcome === "stopped") return;
    if (outcome === "renewed" || outcome === "foreign" || outcome === "not-due" || outcome === "withheld") { void this.look(gen, ref, false); return; }
    if (this.gaveUp.has(id)) { this.ended(gen, ref, undefined); return; }
    this.later(gen, Math.max(0, (this.retryAt.get(id) ?? 0) - this.now()), ref);
  }

  /** A verification's outcome, counted once (in its job, before any keeper is woken): the next delay, or the give-up. */
  private counted(ref: KeyRef, outcome: Outcome): void {
    const id = jobOf(ref);
    if (outcome === "renewed" || outcome === "foreign" || outcome === "not-due") {
      for (const map of [this.retryAt, this.verifyFailures, this.bootFailures]) map.delete(id);
      return;
    }
    if (outcome === "pending") {
      // A completed check that couldn't decide.
      this.bootFailures.delete(id);
      const n = (this.verifyFailures.get(id) ?? 0) + 1;
      this.verifyFailures.set(id, n);
      if (n >= VERIFY_TRIES) {
        this.gaveUp.add(id);
        this.retryAt.delete(id);
        this.log("warn", `Claude sign-in '${ref.key}': couldn't confirm the account after its renewal; its bots get no answers from Claude until it is signed in again (house key signin ${this.deps.source} ${ref.key})`);
        return;
      }
      this.retryAt.set(id, this.now() + backoff(n));
      // One line per check that couldn't decide (m2): the owner sees a key held back while it is, not only at the give-up.
      this.log("warn", `Claude sign-in '${ref.key}': its renewed sign-in couldn't be checked yet (check ${n} of ${VERIFY_TRIES}); its bots get no answers from Claude meanwhile; checking again in ${Math.round(backoff(n) / 60_000)} minutes`);
      return;
    }
    if (outcome === "failed" || outcome === "lost" || outcome === "busy") {
      // No check at all (its VM didn't start, or its slot was taken): its own delay, never the limit; said as it is (M3).
      const n = (this.bootFailures.get(id) ?? 0) + 1;
      this.bootFailures.set(id, n);
      this.retryAt.set(id, this.now() + backoff(n));
      const why = outcome === "busy" ? "another check of this key is running" : "the check's VM didn't start";
      this.log("warn", `Claude sign-in '${ref.key}': its renewal's new tokens couldn't be checked (${why}); its bots get no answers from Claude meanwhile; trying again in ${Math.round(backoff(n) / 60_000)} minutes`);
    }
  }

  /**
   * One job of a key's life at a time: one under way is joined (its outcome), never a second VM beside it. Its failure's
   * backoff is recorded before anyone waiting on it is let go, and the current keeper, when another than `gen`, is woken
   * on its outcome (it publishes what the store has then).
   */
  private job(gen: Generation, ref: KeyRef, run: (signal: AbortSignal) => Promise<Outcome>, kind: "renewal" | "verify" = "renewal"): Promise<Outcome> {
    const id = jobOf(ref);
    const under = this.jobs.get(id);
    if (under) return under.promise.then((outcome) => (outcome === "renewed" ? "not-due" : outcome));
    const abort = new AbortController();
    const quit = () => abort.abort();
    this.deps.ctx.signal.addEventListener("abort", quit, { once: true });
    // Given up before its dispatch (no keeper holds the key's life, the activation ended), it says "stopped" itself: no
    // failure to say. One given up after it dispatched is said as it ended (its tokens may have rotated).
    const promise: Promise<Outcome> = run(abort.signal).catch((): Outcome => "failed").then(async (outcome) => {
      this.deps.ctx.signal.removeEventListener("abort", quit);
      // Said once per job, whatever became of the keeper that started it (a reload's successor, turned off meanwhile).
      // A verification's outcome is said by its count (`counted`): one line per check that couldn't decide, with its
      // delay as it is, and the give-up; never a renewal's words (M3).
      if (kind === "renewal") await this.said(ref, outcome);
      if (this.jobs.get(id)?.promise === promise) this.jobs.delete(id);
      if (kind === "verify") this.counted(ref, outcome);
      else if (outcome === "failed" || outcome === "lost" || outcome === "pending") this.retryAt.set(id, this.now() + RETRY_MS);
      else if (outcome === "renewed" || outcome === "foreign") { this.retryAt.delete(id); this.verifyFailures.delete(id); this.bootFailures.delete(id); }
      // Its hold ends once the renewed token is live through whichever keeper is in force by then (set before any keeper
      // is woken, so no publication is missed), never on a keeper's read alone (M1).
      if (outcome === "renewed" || outcome === "not-due") {
        const wait = this.waitLive(ref);
        this.liveAfter.set(id, wait);
        void wait.then(() => { if (this.liveAfter.get(id) === wait) this.liveAfter.delete(id); });
      }
      if (outcome !== "gone" && outcome !== "stopped") {
        // Every other keeper holding the key's life looks again (the one in force publishes it; a pending successor stages it).
        for (const each of this.generations) if (each !== gen && !each.stopped && each.refs.get(ref.key)?.life === ref.life) void this.look(each, each.refs.get(ref.key)!, false);
      }
      return outcome;
    });
    this.jobs.set(id, { promise, abort });
    return promise;
  }

  /** A job's outcome in fixed words (never what Claude or the VM said): a failure, or a candidate left to be checked. */
  private async said(ref: KeyRef, outcome: Outcome): Promise<void> {
    const name = ref.key;
    if (outcome === "pending") {
      this.log("warn", `Claude sign-in '${name}': its renewal's tokens wait to be checked; its bots get no answers from Claude meanwhile (checked again in 5 minutes)`);
      return;
    }
    if (outcome !== "failed" && outcome !== "lost") return;
    // A turned-off run's handle reads nothing: then said without claiming either way (m10).
    let read: { text: string } | undefined | "unread";
    try { read = await this.store(ref)?.read("credentials.json") ?? "unread"; } catch { read = "unread"; }
    if (read === "unread") { this.log("warn", `Claude sign-in '${name}': renewal failed; retrying in 5 minutes`); return; }
    const stored = read ? parseCredentials(read.text) : undefined;
    this.log("warn", stored && stored.expiresAt > this.now()
      ? `Claude sign-in '${name}': renewal failed; its token holds for now, retrying in 5 minutes`
      : `Claude sign-in '${name}' has no live token: its bots get no answers from Claude; retrying in 5 minutes (or sign in again (house key signin ${this.deps.source} ${name}))`);
  }

  /**
   * Key `ref`'s renewal (§2.4), said under way at the gateway while it runs (requests on it wait a moment), until
   * `settle` is called: once its keeper has published what it left, or it definitely failed (M1).
   */
  private async renewal(gen: Generation, ref: KeyRef, store: PluginSigninStore): Promise<{ outcome: Outcome; settle: () => void }> {
    const held = Promise.withResolvers<void | "publishing">();
    const promise = this.job(gen, ref, (signal) => this.renew(ref, store, signal));
    try { gen.out.renewing(ref, held.promise); } catch { /* ignored */ }
    const outcome = await promise;
    // Renewed: the hold ends when the token is live (whichever keeper publishes it); anything else ends it at `settle`.
    const live = outcome === "renewed" || outcome === "not-due" ? this.liveAfter.get(jobOf(ref)) : undefined;
    if (live) void live.then((why) => held.resolve(why));
    return { outcome, settle: () => { if (!live) held.resolve(); } };
  }

  private async vm(signal: AbortSignal): Promise<PluginUtilityVm | undefined> {
    const agents = this.deps.ctx.agents;
    if (!agents || signal.aborted) return undefined;
    try {
      const vm = await agents.utility(this.deps.source, "renew", undefined, signal);
      if (signal.aborted) { void vm.close().catch(() => {}); return undefined; }
      return vm;
    } catch { return undefined; }
  }

  /**
   * Retries `step` until it gives something or `until` (epoch ms) has passed: no try begins past it, each told what is
   * left (the host gives a command at least its floor, so the last one may end a moment after). What a try gives is taken
   * whenever it comes: valid rotated bytes are never thrown away for arriving late (H1).
   */
  private async retrying(until: number, step: (left: number) => Promise<string | undefined>): Promise<string | undefined> {
    for (;;) {
      const left = until - this.now();
      if (left <= 0) return undefined;
      const got = await step(Math.max(left, COMMAND_FLOOR_MS)).catch(() => undefined);
      if (got !== undefined) return got;
      const rest = until - this.now();
      if (rest <= 0) return undefined;
      await this.deps.ctx.timers.sleep(Math.min(500, rest)).catch(() => {});
    }
  }

  /**
   * The renewal: a VM booted; the key's lease (none: the VM closed first, then `whenFree`, then from the start); the
   * store read; the exchange dispatched once; the new file read back and into quarantine at once; whose it is; then
   * promoted, rejected, or left pending. The lease ends and the VM goes, its removal not waited for.
   */
  private async renew(ref: KeyRef, store: PluginSigninStore, signal: AbortSignal): Promise<Outcome> {
    for (let round = 0; ; round++) {
      if (!store.current()) return "gone";
      if (signal.aborted) return "stopped";
      const vm = await this.vm(signal);
      if (!vm) return signal.aborted ? "stopped" : "failed";
      const lease = signal.aborted ? undefined : store.lease(`renewal of Claude sign-in ${ref.key}`);
      if (!lease) {
        await vm.close().catch(() => {});
        if (signal.aborted) return "stopped";
        if (!store.current()) return "gone";
        if (store.withheld() !== undefined) return "withheld";
        if (round >= 3) return "failed";
        await Promise.race([store.whenFree(), new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))]);
        continue;
      }
      return await this.exchange(ref, store, vm, lease, signal).finally(() => { lease.end(); void vm.close().catch(() => {}); });
    }
  }

  private async exchange(ref: KeyRef, store: PluginSigninStore, vm: PluginUtilityVm, lease: Lease, signal: AbortSignal): Promise<Outcome> {
    // Read under its lease: the exchange is dispatched only while the file is still this very read (r2 H3).
    const read = await store.read("credentials.json", lease);
    // No keeper holds the key's life any more (its last bot gone, M2): nothing is dispatched.
    if (signal.aborted) return "stopped";
    const current = read ? parseCredentials(read.text) : undefined;
    if (!current) return "failed";
    const now = this.now();
    if (current.expiresAt - now >= RENEW_BEFORE_MS) return "not-due"; // renewed meanwhile
    if (current.refreshTokenExpiresAt !== undefined && current.refreshTokenExpiresAt <= now) return "not-due"; // ended
    const scopes = current.scopes.length ? current.scopes.join(" ") : SIGNIN_SCOPES;
    // The job's signal goes to the final dispatch check too: given up before the spawn, nothing runs (M2); once
    // dispatched it is ignored (the exchange finishes, its tokens saved).
    const exchanged = await vm.exec([...EXCHANGE], `${current.refreshToken}\n${scopes}\n`, EXCHANGE_MS, lease, { dispatch: true, signal });
    if (exchanged.unrun) return signal.aborted ? "stopped" : "unrun"; // nothing went: its guard said no
    if (!exchanged.ok) return "failed"; // Claude refused (ended, signed out): the tokens before may still hold
    // The old tokens are dead from here: the new ones are read back within one budget (no read starts without the
    // host's floor left; one that comes back late is still taken) and put into quarantine at once.
    const until = this.now() + READ_BACK_MS;
    const text = await this.retrying(until, async (left) => {
      const back = await vm.exec([...READ_BACK], undefined, left, lease);
      return back.ok && parseCredentials(back.output) ? back.output : undefined;
    });
    if (text === undefined) return "lost";
    this.mark(ref, parseCredentials(text));
    // Valid rotated bytes in hand: tried into quarantine until written, its life revoked, or the lease's cap (H1). Never
    // "lost" while they could still be kept.
    // The lease's own state decides (core's `leaseState`): `closing` (a disable's or a stop's drain) keeps trying until
    // the host ends the lease, `ended` stops at once, `live` within `KEEP_ROTATED_MS` (H1, M2).
    const keepUntil = this.now() + KEEP_ROTATED_MS;
    let wrote: void | "redundant" | "stale" | "contested" | "conflict";
    for (;;) {
      try { wrote = await store.writeCandidate(text, lease); break; } catch {
        const state = store.leaseState(lease);
        if (state === "ended" || (state === "live" && this.now() >= keepUntil)) return "lost";
        await this.deps.ctx.timers.sleep(500).catch(() => {});
        if (store.leaseState(lease) === "ended") return "lost";
      }
    }
    // Its digest is the one core gave it (the text it wrote): asked of no read, which a turned-off run may no longer make.
    const digest = createHash("sha256").update(text).digest("hex");
    // The credentials file changed while it exchanged (core compares it with the file the exchange went out with: round 1
    // H2). A copy of the same sign-in with a token at least as fresh: kept, the rotation adds nothing (said once, at info).
    if (wrote === "redundant") {
      this.log("info", `Claude sign-in '${ref.key}': a copy of the same sign-in was saved while it was renewed, with a token at least as fresh; Household kept that copy`);
      return "not-due";
    }
    // The exchange brought nothing newer than the file it renews (its own refresh token, no fresher access: r2 M6): a failed
    // renewal, the file kept as it is.
    if (wrote === "stale") return "failed";
    // A file that is no sign-in of the key any more: the rotation kept beside it for repair (said by the next look).
    if (wrote === "conflict") return "withheld";
    // Another sign-in beside it (a refresh token of its own): both checked with Claude before either goes.
    if (wrote === "contested") return this.contest(ref, store, vm, lease, { text, digest }, await this.outside(store));
    const status = await vm.exec([...RENEW_STATUS], undefined, STATUS_MS, lease);
    return this.decide(ref, store, lease, status.ok ? parseStatus(status.output) : undefined, digest, text, true);
  }

  /** The live copy a contested candidate waits beside (core's `candidate().outside`), or undefined. */
  private async outside(store: PluginSigninStore): Promise<string | undefined> {
    try { return (await store.candidate())?.outside; } catch { return undefined; }
  }

  /**
   * A contested candidate (round 1): the copy beside it and the candidate each checked with Claude (the reviewed `VERIFY`,
   * its access token alone). The outside copy that verifies is kept (the candidate set aside, also when both verify);
   * else the candidate that verifies is promoted over it; else both are kept and the key held back (`diverged`), checked
   * again at the next start. Never either deleted on local evidence.
   */
  private async contest(ref: KeyRef, store: PluginSigninStore, vm: PluginUtilityVm, lease: Lease, candidate: { text: string; digest: string }, outside: string | undefined): Promise<Outcome> {
    // The outside copy is always checked first: one that couldn't be read now leaves the decision for its check (r2 M3).
    if (outside === undefined) return "pending";
    const check = async (text: string | undefined): Promise<boolean> => {
      const stdin = text === undefined ? undefined : forVerification(text);
      if (stdin === undefined) return false;
      this.mark(ref, parseCredentials(text!));
      const status = await vm.exec([...VERIFY], stdin, STATUS_MS, lease).catch(() => undefined);
      return status?.ok === true && parseProfile(status.output)?.orgId === store.account;
    };
    if (await check(outside)) {
      await store.keepOutside(candidate.digest, lease);
      this.log("info", `Claude sign-in '${ref.key}': another sign-in saved for it outside Household was confirmed with Claude; Household kept it and set its own renewal aside`);
      const token = parseCredentials(outside!)?.accessToken;
      if (token) this.expected.set(jobOf(ref), token);
      return "renewed";
    }
    if (await check(candidate.text)) {
      await store.promote(candidate.digest, { account: store.account, outside: "unverified" }, lease);
      this.log("info", `Claude sign-in '${ref.key}': another copy saved for it outside Household couldn't be confirmed with Claude; Household kept its own renewed sign-in`);
      const token = parseCredentials(candidate.text)?.accessToken;
      if (token) this.expected.set(jobOf(ref), token);
      return "renewed";
    }
    await store.holdBoth(candidate.digest, lease);
    return "withheld";
  }

  /**
   * Whose the candidate (of digest `digest`) is decides it: the marker's organization promotes it, another's rejects it,
   * none leaves it pending. Core checks the digest is the waiting candidate's, under its lease (the narrow right: a
   * turned-off run's finishing holder too).
   */
  private async decide(ref: KeyRef, store: PluginSigninStore, lease: Lease, account: Pick<ClaudeAccount, "orgId"> | undefined, digest: string, text: string, renewal: boolean): Promise<Outcome> {
    if (!account) return "pending";
    if (account.orgId !== store.account) {
      await store.reject(digest, lease);
      return "foreign";
    }
    await store.promote(digest, { account: account.orgId }, lease);
    // What a live publication of it must carry (M1).
    const token = parseCredentials(text)?.accessToken;
    if (token) this.expected.set(jobOf(ref), token);
    if (renewal) await this.renewedAt(store, lease).catch(() => {});
    return "renewed";
  }

  /** When it was last renewed, in its metadata (core keeps its account and shown fields as they are). */
  private async renewedAt(store: PluginSigninStore, lease: Lease): Promise<void> {
    const read = await store.read("account.json");
    if (!read || metaProblem(read.text) !== undefined) return;
    const meta = JSON.parse(read.text) as Record<string, unknown>;
    await store.writeMeta(`${JSON.stringify({ ...meta, renewedAt: this.now() }, null, 2)}\n`, lease);
  }

  /**
   * A verification (§3.6, M3): the reviewed check alone (`VERIFY`: the provider's profile for the candidate's access
   * token, its refresh token never handed in), under a verify-only lease (it can never run the exchange); then promoted,
   * rejected or left pending.
   */
  private async verify(ref: KeyRef, store: PluginSigninStore, signal: AbortSignal): Promise<Outcome> {
    if (!store.current()) return "gone";
    const candidate = await store.candidate();
    // None to decide while the key still waits for a check (a contested copy that changed again, say): a check that
    // couldn't decide, backed off, never looked at again at once (r2 M4); a start decides it anew.
    if (!candidate) return store.withheld() === "pending" ? "pending" : "not-due";
    if (candidate.verdict === "foreign") return "foreign";
    if (candidate.outside !== undefined) {
      const vm = await this.vm(signal);
      if (!vm) return signal.aborted ? "stopped" : "failed";
      const lease = store.verifyLease(`check of Claude sign-in ${ref.key}`);
      if (!lease) { await vm.close().catch(() => {}); return store.current() ? "busy" : "gone"; }
      try { return await this.contest(ref, store, vm, lease, candidate, candidate.outside); } finally {
        lease.end();
        void vm.close().catch(() => {});
      }
    }
    const stdin = forVerification(candidate.text);
    if (stdin === undefined) return "failed";
    this.mark(ref, parseCredentials(candidate.text));
    const vm = await this.vm(signal);
    if (!vm) return signal.aborted ? "stopped" : "failed";
    const lease = store.verifyLease(`check of Claude sign-in ${ref.key}`);
    if (!lease) { await vm.close().catch(() => {}); return store.current() ? "busy" : "gone"; }
    try {
      const status = await vm.exec([...VERIFY], stdin, STATUS_MS, lease);
      return await this.decide(ref, store, lease, status.ok ? parseProfile(status.output) : undefined, candidate.digest, candidate.text, false);
    } finally {
      lease.end();
      void vm.close().catch(() => {});
    }
  }
}
