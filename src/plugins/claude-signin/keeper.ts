import { createHash } from "node:crypto";
import type { Cancel, KeyRef, Lease, PluginContext, PluginSigninStore, PluginUtilityVm, SourceOut, SourceRef } from "../../plugin-api/index.ts";
import { EXCHANGE, forVerification, metaProblem, parseCredentials, parseStatus, READ_BACK, RENEW_STATUS, SIGNIN_SCOPES, VERIFY, type ClaudeCredentials } from "./facts.ts";

/*
 * Keeps Claude sign-ins fresh (p68-design.md §2.4): each key's token published as its store has it, renewed in a VM 90
 * minutes before it runs out, through core's store (`ctx.signins`): a lease, the exchange dispatched once, the rotated
 * file into quarantine at once, `claude auth status` on it, then promoted (the marker's organization) or rejected
 * (another's: the key ended). A renewal cut after its exchange leaves its candidate pending: a verification (the status
 * check alone, on the candidate without its refresh token) runs every 5 minutes until it decides. A failed renewal is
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
/** The longest a timer waits (a later look re-arms it). */
const MAX_TIMER_MS = 2_147_483_647;

/** How a renewal or verification ended, for the keeper that waits on it. */
export type Outcome = "renewed" | "not-due" | "pending" | "foreign" | "failed" | "lost" | "unrun" | "gone" | "withheld" | "stopped";

export interface KeeperDeps {
  ctx: Pick<PluginContext, "signins" | "agents" | "timers" | "log" | "signal">;
  source: string;
  now?: () => number;
}

/** One generation of what core asked to keep (`keep`): its refs, its out, its timers, what it published. */
interface Generation {
  readonly id: number;
  readonly out: SourceOut;
  readonly refs: Map<string, KeyRef>;
  readonly timers: Set<Cancel>;
  /** What it last published of each key (a token, or none). */
  readonly published: Map<string, string | undefined>;
  stopped: boolean;
}

const jobOf = (ref: KeyRef) => `${ref.key}\n${ref.life ?? ""}`;
/** A key's ref with the revision its value was read under (a publication of an older one is ignored by core). */
const withRev = (ref: KeyRef, rev: number): SourceRef => ({ ...ref, rev } as SourceRef);

export class ClaudeKeeper {
  private readonly now: () => number;
  /** When each key's life may be tried again after a failure (the backoff every keeper of this activation shares). */
  private readonly retryAt = new Map<string, number>();
  /** The renewal or verification under way of each key's life: one at a time, whichever keeper asks (they coalesce). */
  private readonly jobs = new Map<string, Promise<Outcome>>();
  /** The generations not stopped yet, newest last. */
  private readonly generations: Generation[] = [];
  private count = 0;

  constructor(private readonly deps: KeeperDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** What core asks to keep from now on (`CredentialSourceContribution.keep`): resolves once each key's first look is done. */
  async keep(_generation: number, refs: readonly SourceRef[], out: SourceOut): Promise<void> {
    const gen: Generation = { id: ++this.count, out, refs: new Map(), timers: new Set(), published: new Map(), stopped: false };
    for (const ref of refs) if (ref.target === "key" && ref.life && ref.account && ref.key) gen.refs.set(ref.key, ref);
    this.generations.push(gen);
    // In force once its reload committed: the ones before stop; never in force (failed, replaced first): it stops.
    void out.committed.then((inForce) => {
      if (!inForce) { this.stop(gen); return; }
      for (const other of [...this.generations]) if (other.id < gen.id) this.stop(other);
    }, () => this.stop(gen));
    await Promise.all([...gen.refs.values()].map((ref) => this.look(gen, ref, true)));
  }

  /** Every generation stopped (the activation is ending). */
  stopAll(): void { for (const gen of [...this.generations]) this.stop(gen); }

  private stop(gen: Generation): void {
    gen.stopped = true;
    for (const cancel of gen.timers) cancel();
    gen.timers.clear();
    const at = this.generations.indexOf(gen);
    if (at >= 0) this.generations.splice(at, 1);
  }

  private later(gen: Generation, ms: number, ref: KeyRef): void {
    if (gen.stopped || this.deps.ctx.signal.aborted) return;
    let cancel: Cancel | undefined;
    try {
      cancel = this.deps.ctx.timers.timeout(() => { if (cancel) gen.timers.delete(cancel); void this.look(gen, ref, false); }, Math.min(MAX_TIMER_MS, Math.max(1000, ms)));
    } catch { return; /* the activation ended */ }
    gen.timers.add(cancel);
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
  }

  private ended(gen: Generation, ref: KeyRef, words: string): void {
    if (gen.stopped) return;
    try { gen.out.ended(ref); } catch { /* ignored */ }
    this.log("warn", words);
  }

  /** Key `ref`'s look: publish what its store has, then renew, verify, or schedule the next look. */
  private async look(gen: Generation, ref: KeyRef, first: boolean): Promise<void> {
    if (gen.stopped) return;
    const store = this.store(ref);
    if (!store || !store.current()) return; // its life is gone: a new keep comes with the next one
    const name = ref.key;
    const again = `(house key signin ${this.deps.source} ${name})`;
    try {
      const withheld = store.withheld();
      if (withheld === "pending") { await this.pending(gen, ref, store, first); return; }
      if (withheld === "foreign") { this.ended(gen, ref, `Claude sign-in '${name}' was renewed for another account: it is kept aside and never used; sign in again ${again}`); return; }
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
        const outcome = await this.renewal(gen, ref, store);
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
        // Renewed (or renewed meanwhile by another keeper): the store looked at again.
        const fresh = await store.read("credentials.json");
        credentials = fresh ? parseCredentials(fresh.text) : undefined;
        if (!fresh || !credentials) { void this.look(gen, ref, false); return; }
        rev = fresh.rev;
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
      this.later(gen, RETRY_MS, ref);
    }
  }

  /** How long until the token goes (it is withdrawn then, and a renewal tried at once), at most `ms`. */
  private within(ms: number, credentials: ClaudeCredentials | undefined): number {
    const now = this.now();
    return credentials && credentials.expiresAt > now ? Math.min(ms, credentials.expiresAt - now) : ms;
  }

  /** A key whose renewal's candidate waits: nothing served; a verification after the first look, every 5 minutes. */
  private async pending(gen: Generation, ref: KeyRef, store: PluginSigninStore, first: boolean): Promise<void> {
    const wait = (this.retryAt.get(jobOf(ref)) ?? 0) - this.now();
    if (first || wait > 0) { this.later(gen, Math.max(0, wait), ref); return; }
    if (!(await gen.out.reloaded.catch(() => false)) || gen.stopped) return;
    const outcome = await this.job(gen, ref, () => this.verify(ref, store));
    if (gen.stopped || outcome === "gone" || outcome === "stopped") return;
    if (outcome === "renewed" || outcome === "foreign" || outcome === "not-due") { void this.look(gen, ref, false); return; }
    this.later(gen, RETRY_MS, ref);
  }

  /**
   * One job of a key's life at a time: one under way is joined (its outcome), never a second VM beside it. Its failure's
   * backoff is recorded before anyone waiting on it is let go, and the current keeper, when another than `gen`, is woken
   * on its outcome (it publishes what the store has then).
   */
  private job(gen: Generation, ref: KeyRef, run: () => Promise<Outcome>): Promise<Outcome> {
    const id = jobOf(ref);
    const under = this.jobs.get(id);
    if (under) return under.then((outcome) => (outcome === "renewed" ? "not-due" : outcome));
    const promise = run().catch((): Outcome => "failed").then(async (outcome) => {
      // Said once per job, whatever became of the keeper that started it (a reload's successor, turned off meanwhile).
      await this.said(ref, outcome);
      if (this.jobs.get(id) === promise) this.jobs.delete(id);
      if (outcome === "failed" || outcome === "lost" || outcome === "pending") this.retryAt.set(id, this.now() + RETRY_MS);
      else if (outcome === "renewed" || outcome === "foreign") this.retryAt.delete(id);
      const current = this.generations[this.generations.length - 1];
      const held = current?.refs.get(ref.key);
      if (current && current !== gen && held && held.life === ref.life && !current.stopped && outcome !== "gone" && outcome !== "stopped") void this.look(current, held, false);
      return outcome;
    });
    this.jobs.set(id, promise);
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
    const read = await this.store(ref)?.read("credentials.json").catch(() => undefined);
    const stored = read ? parseCredentials(read.text) : undefined;
    this.log("warn", stored && stored.expiresAt > this.now()
      ? `Claude sign-in '${name}': renewal failed; its token holds for now, retrying in 5 minutes`
      : `Claude sign-in '${name}' has no live token: its bots get no answers from Claude; retrying in 5 minutes (or sign in again (house key signin ${this.deps.source} ${name}))`);
  }

  /** Key `ref`'s renewal (§2.4), said under way at the gateway while it runs (requests on it wait a moment). */
  private renewal(gen: Generation, ref: KeyRef, store: PluginSigninStore): Promise<Outcome> {
    const promise = this.job(gen, ref, () => this.renew(ref, store));
    try { gen.out.renewing(ref, promise.then(() => undefined)); } catch { /* ignored */ }
    return promise;
  }

  private async vm(): Promise<PluginUtilityVm | undefined> {
    const agents = this.deps.ctx.agents;
    if (!agents || this.deps.ctx.signal.aborted) return undefined;
    try { return await agents.utility(this.deps.source, "renew"); } catch { return undefined; }
  }

  /** Retries `step` until it gives something or `budgetMs` (from now) has passed. */
  private async retrying(budgetMs: number, step: () => Promise<string | undefined>): Promise<string | undefined> {
    const until = this.now() + budgetMs;
    for (;;) {
      const got = await step().catch(() => undefined);
      if (got !== undefined || this.now() >= until) return got;
      await this.deps.ctx.timers.sleep(500).catch(() => {});
    }
  }

  /**
   * The renewal: a VM booted; the key's lease (none: the VM closed first, then `whenFree`, then from the start); the
   * store read; the exchange dispatched once; the new file read back and into quarantine at once; whose it is; then
   * promoted, rejected, or left pending. The lease ends and the VM goes, its removal not waited for.
   */
  private async renew(ref: KeyRef, store: PluginSigninStore): Promise<Outcome> {
    for (let round = 0; ; round++) {
      if (!store.current()) return "gone";
      if (this.deps.ctx.signal.aborted) return "stopped";
      const vm = await this.vm();
      if (!vm) return this.deps.ctx.signal.aborted ? "stopped" : "failed";
      const lease = store.lease(`renewal of Claude sign-in ${ref.key}`);
      if (!lease) {
        await vm.close().catch(() => {});
        if (!store.current()) return "gone";
        if (store.withheld() !== undefined) return "withheld";
        if (this.deps.ctx.signal.aborted || round >= 3) return round >= 3 ? "failed" : "stopped";
        await store.whenFree();
        continue;
      }
      return await this.exchange(ref, store, vm, lease).finally(() => { lease.end(); void vm.close().catch(() => {}); });
    }
  }

  private async exchange(ref: KeyRef, store: PluginSigninStore, vm: PluginUtilityVm, lease: Lease): Promise<Outcome> {
    const read = await store.read("credentials.json");
    const current = read ? parseCredentials(read.text) : undefined;
    if (!current) return "failed";
    const now = this.now();
    if (current.expiresAt - now >= RENEW_BEFORE_MS) return "not-due"; // renewed meanwhile
    if (current.refreshTokenExpiresAt !== undefined && current.refreshTokenExpiresAt <= now) return "not-due"; // ended
    const scopes = current.scopes.length ? current.scopes.join(" ") : SIGNIN_SCOPES;
    const exchanged = await vm.exec([...EXCHANGE], `${current.refreshToken}\n${scopes}\n`, EXCHANGE_MS, lease, { dispatch: true });
    if (exchanged.unrun) return "unrun"; // nothing went: its guard said no
    if (!exchanged.ok) return "failed"; // Claude refused (ended, signed out): the tokens before may still hold
    // The old tokens are dead from here: the new ones are read back and put into quarantine at once.
    const text = await this.retrying(READ_BACK_MS, async () => {
      const back = await vm.exec([...READ_BACK], undefined, READ_BACK_MS, lease);
      return back.ok && parseCredentials(back.output) ? back.output : undefined;
    });
    if (text === undefined) return "lost";
    const written = await this.retrying(READ_BACK_MS, async () => { await store.writeCandidate(text, lease); return "written"; });
    if (written === undefined) return "lost";
    const status = await vm.exec([...RENEW_STATUS], undefined, STATUS_MS, lease);
    // Its digest is the one core gave it (the text it wrote): asked of no read, which a turned-off run may no longer make.
    return this.decide(store, lease, status.ok ? status.output : undefined, createHash("sha256").update(text).digest("hex"), true);
  }

  /**
   * Whose the candidate (of digest `digest`) is decides it: the marker's organization promotes it, another's rejects it,
   * none leaves it pending. Core checks the digest is the waiting candidate's, under its lease (the narrow right: a
   * turned-off run's finishing holder too).
   */
  private async decide(store: PluginSigninStore, lease: Lease, said: string | undefined, digest: string, renewal: boolean): Promise<Outcome> {
    const account = said === undefined ? undefined : parseStatus(said);
    if (!account) return "pending";
    if (account.orgId !== store.account) {
      await store.reject(digest, lease);
      return "foreign";
    }
    await store.promote(digest, { account: account.orgId }, lease);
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
   * A verification (§3.6, M3): the reviewed status check alone, on the candidate without its refresh token, under a
   * verify-only lease (it can never run the exchange); then promoted, rejected or left pending.
   */
  private async verify(ref: KeyRef, store: PluginSigninStore): Promise<Outcome> {
    if (!store.current()) return "gone";
    const candidate = await store.candidate();
    if (!candidate) return "not-due";
    if (candidate.verdict === "foreign") return "foreign";
    const stdin = forVerification(candidate.text);
    if (stdin === undefined) return "failed";
    const vm = await this.vm();
    if (!vm) return this.deps.ctx.signal.aborted ? "stopped" : "failed";
    const lease = store.verifyLease(`check of Claude sign-in ${ref.key}`);
    if (!lease) { await vm.close().catch(() => {}); return store.current() ? "failed" : "gone"; }
    try {
      const status = await vm.exec([...VERIFY], stdin, STATUS_MS, lease);
      return await this.decide(store, lease, status.ok ? status.output : undefined, candidate.digest, false);
    } finally {
      lease.end();
      void vm.close().catch(() => {});
    }
  }
}
