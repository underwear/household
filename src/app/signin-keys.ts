import { randomUUID } from "node:crypto";
import { HouseholdError } from "../core/errors";
import { metaAccount, type SigninFacts } from "../core/signin-facts";
import { listPlainFolder, RenamedNotSynced, sha256Hex, type PlainFolderSeams } from "../infra/plain-folder";
import { CANDIDATE, DESCRIPTOR, KeyFolder, parseDescriptor, parseVerdict, VERDICT, type CandidateDescriptor, type CandidateVerdict } from "../infra/signin-folders";
import type { SigninFences } from "./signin-fences";
import type { Life, SigninLives } from "./signin-lives";

/*
 * The per-key store primitive of plugin sign-ins (p68-design.md §3.3, §3.6, with the final check's M3): one per
 * `(source, key)`:
 * - a **mutex** for its file I/O (and at most one config edit under it: core's commit); a write checks its authority
 *   before creating anything, writes a temporary file and syncs it, and runs a final synchronous guard right before its
 *   rename; a deletion waits for the mutex, so a rename already issued completes first;
 * - its **lease slot**: at most one holder, a renewal's exchange lease (provisional until its exchange is dispatched),
 *   a verify-only lease (only while a candidate waits, only the reviewed status command, never an exchange), or a
 *   sign-in attempt's reservation (taken at its begin, waiting for a dispatched holder first, ending a provisional one);
 * - the **quarantine** of a rotation: `writeCandidate` (dispatched exchange only), `promote` and `reject` (bound to that
 *   exact candidate, its base and the marker's account), `writeMeta` (never the account).
 * The plugin reaches it only through a store handle bound to the key's life (`signinStore`); core's commit, reset and
 * recovery use the mutex and folders directly (app/signin-commits.ts).
 */

/** A plugin's sign-in store as core compiled it: the shipped facts, the registry's plugin, its folder beside the config. */
export interface SigninStoreDef { readonly facts: SigninFacts; readonly plugin: string; readonly root: string }

/** A write refused by what its store's key is now (its life revoked, its lease gone): the plugin stops quietly. */
export class StoreRevoked extends HouseholdError {
  constructor(key: string) { super(`key '${key}': its sign-in changed (removed, signed in again or reloaded): nothing was written`); }
}
/** A store busy now (its slot held, a read across a change): try again later. */
export class StoreBusy extends HouseholdError {
  constructor(key: string) { super(`key '${key}': its sign-in is busy right now: try again later`); }
}

/** A lease a plugin holds (core's drain lease): its identity alone matters here. */
export type LeaseToken = object;

interface ExchangeHolder {
  kind: "exchange"; id: string; lease: LeaseToken; life: string; state: "provisional" | "dispatched"; end(): void;
  /** The digest of what its exchange was dispatched with (its stdin), bound at the spawn (P6.9 H3): a candidate's base must be it. */
  input?: string;
  /** The digest of that input's credential (`SigninFacts.credential`, H-A): the same sign-in reformatted is no change. */
  inputCredential?: string;
  /** The digest of that input's sign-in (`signinDigest`, r3 M1): its access token changed beside the same credential is a change. */
  inputSignin?: string;
}
interface VerifyHolder { kind: "verify"; id: string; lease: LeaseToken; life: string; marker: string; candidate: string; end(): void }
interface AttemptHolder { kind: "attempt"; id: string; attempt: string }
type Holder = ExchangeHolder | VerifyHolder | AttemptHolder;

interface KeyState {
  /** The tail of its mutex's queue. */
  tail: Promise<void>;
  holder?: Holder;
  /** Who waits for the slot to be free (or the life gone). */
  waiters: Set<() => void>;
  /** Store writes issued and not settled: the slot stays unavailable to a successor until they have (H10). */
  busy: number;
  /** A quarantine a failed cleanup left (a promotion's, a rejection's): no exchange until it is resolved (H10). */
  dirty?: true;
}

/** How a command under a store lease is guarded (the plugin host asks it for each exec on a leased VM). */
export interface StoreExecGuard {
  /** A precheck with no effect, asked as often as the VM layer likes (H4). */
  precheck(): boolean;
  /** Asked synchronously at the actual spawn: an exchange's dispatch transition happens here, once (false: nothing runs). */
  still(): boolean;
  /** The command's outcome: `unrun` (nothing was spawned) takes a dispatch back. */
  settle(unrun: boolean): void;
}

export interface SigninKeysDeps {
  stores(): readonly SigninStoreDef[];
  lives: SigninLives;
  fences: SigninFences;
  /** A test's point of a write (a crash, an error): never given in production. */
  seam?(point: string, key: string): void | Promise<void>;
  /** A test's folder sync (its answer, or a throw: the file system's error): never given in production. */
  sync?(folder: string): void | Promise<void>;
  /** The clock (ms since the epoch) a freshness comparison reads (r3 M1); the system's when not given. */
  now?(): number;
}

const at = (source: string, key: string) => `${source}\n${key}`;

export class SigninKeys {
  private readonly states = new Map<string, KeyState>();
  /** By lease, its holder: what the plugin host asks a command's guard of. */
  private readonly byLease = new WeakMap<LeaseToken, { source: string; key: string; holder: ExchangeHolder | VerifyHolder }>();
  /** By key, the digest of the candidate waiting (written in this run, or found at a start): what a verify lease binds to. */
  private readonly pending = new Map<string, string>();

  /** The candidate of key `key` waiting now (its digest), as written or found pending at a start; none once decided. */
  notePending(source: string, key: string, digest: string | undefined): void {
    if (digest === undefined) this.pending.delete(at(source, key));
    else this.pending.set(at(source, key), digest);
  }

  constructor(readonly deps: SigninKeysDeps) {
    // A life revoked or suspended ends a provisional lease at once, and a revoked one any lease (its writes count no more).
    deps.lives.onChange((life) => {
      const holder = this.state(life.source, life.key).holder;
      if (!holder || holder.kind === "attempt") return;
      if (life.state === "revoked" || life.id !== holder.life || (holder.kind === "exchange" && holder.state === "provisional" && life.state !== "live")) holder.end();
    });
  }

  /** The store of source `source`, if core has one. */
  def(source: string): SigninStoreDef | undefined {
    return this.deps.stores().find((each) => each.facts.id === source);
  }

  private state(source: string, key: string): KeyState {
    let state = this.states.get(at(source, key));
    if (!state) this.states.set(at(source, key), (state = { tail: Promise.resolve(), waiters: new Set(), busy: 0 }));
    return state;
  }

  /** Whether Household's stop has begun: no exchange dispatches any more, no provisional lease is held (H4). */
  private closed = false;

  /** The stop's signal: every provisional lease ends, and none dispatches from now on (a dispatched one finishes). */
  close(): void {
    this.closed = true;
    for (const [name] of this.states) { const [source, key] = name.split("\n") as [string, string]; this.endProvisional(source, key); }
  }

  /** `write` as a store write issued for key `key`: the slot unavailable to a successor until it settles (H10). */
  private async issued<T>(source: string, key: string, write: () => Promise<T>): Promise<T> {
    const state = this.state(source, key);
    state.busy++;
    try { return await write(); } finally {
      state.busy--;
      if (state.busy === 0) for (const wake of [...state.waiters]) wake();
    }
  }

  /** Wakes whoever waits on key `key`'s slot (a dispatch taken back, a write settled). */
  private wake(source: string, key: string): void {
    for (const wake of [...this.state(source, key).waiters]) wake();
  }

  /** `job` under key `key`'s mutex (file I/O, at most one config edit): one at a time, in order. */
  locked<T>(source: string, key: string, job: () => Promise<T>): Promise<T> {
    const state = this.state(source, key);
    const run = state.tail.then(job, job);
    state.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Key `key`'s folder in its store, with `guard` asked synchronously right before every rename in it. */
  folder(def: SigninStoreDef, key: string, guard?: () => void, options: { removals?: boolean } = {}): KeyFolder {
    // `removals`: the guard before each removal too (a save's journal and undo: they change what a key publishes).
    const seams: PlainFolderSeams = {
      ...(guard ? { checked: (_path: string, step: string) => { if (step === "rename" || (step === "remove" && options.removals)) guard(); } } : {}),
      ...(this.deps.sync ? { sync: this.deps.sync } : {}),
    };
    return new KeyFolder(def.root, key, seams);
  }

  /** A test's point (a crash, an error) before a step of key `key`'s; nothing in production. */
  async seam(point: string, key: string): Promise<void> { await this.deps.seam?.(point, key); }

  /** The clock a freshness comparison reads (ms since the epoch). */
  now(): number { return this.deps.now ? this.deps.now() : Date.now(); }

  // ---- the slot -----------------------------------------------------------------------------------------------------

  /** Who holds key `key`'s slot now: `exchange` (provisional or dispatched), `verify`, `attempt`, or none. */
  holderOf(source: string, key: string): "provisional" | "dispatched" | "verify" | "attempt" | undefined {
    const holder = this.state(source, key).holder;
    return holder?.kind === "exchange" ? holder.state : holder?.kind;
  }

  private free(source: string, key: string, holder: Holder): void {
    const state = this.state(source, key);
    if (state.holder !== holder) return; // a late end never releases a successor
    state.holder = undefined;
    for (const wake of [...state.waiters]) wake();
  }

  /**
   * A renewal's exchange lease on key `key` of life `life` (provisional), or undefined: the slot held or reserved, the
   * life not live (or withheld: a candidate waits, the pair doesn't match), a fence on the name, or no lease to be had
   * (`drain`: the plugin's run ending, Household stopping).
   */
  lease(source: string, key: string, life: string, drain: (onEnd: () => void) => LeaseToken | undefined): LeaseToken | undefined {
    const now = this.deps.lives.of(source, key);
    const state = this.state(source, key);
    if (this.closed || !now || now.id !== life || now.state !== "live" || now.withheld !== undefined || state.holder || state.busy || state.dirty || this.deps.fences.of(key)) return undefined;
    let holder: ExchangeHolder | undefined;
    const lease = drain(() => { if (holder) this.free(source, key, holder); });
    if (lease === undefined) return undefined;
    holder = { kind: "exchange", id: randomUUID(), lease, life, state: "provisional", end: () => endOf(lease) };
    state.holder = holder;
    this.byLease.set(lease, { source, key, holder });
    return lease;
  }

  /**
   * A verify-only lease on key `key`: only while a candidate waits (its life withheld `pending`), the slot free, bound at
   * issue to the marker and the candidate's digest; it runs only the reviewed status command and never an exchange.
   */
  verifyLease(source: string, key: string, life: string, drain: (onEnd: () => void) => LeaseToken | undefined): LeaseToken | undefined {
    const now = this.deps.lives.of(source, key);
    const state = this.state(source, key);
    const candidate = this.pending.get(at(source, key));
    if (this.closed || !now || now.id !== life || now.state !== "live" || now.withheld !== "pending" || candidate === undefined || state.holder || state.busy || state.dirty || this.deps.fences.of(key)) return undefined;
    let holder: VerifyHolder | undefined;
    const lease = drain(() => { if (holder) this.free(source, key, holder); });
    if (lease === undefined) return undefined;
    holder = { kind: "verify", id: randomUUID(), lease, life, marker: now.marker, candidate, end: () => endOf(lease) };
    state.holder = holder;
    this.byLease.set(lease, { source, key, holder });
    return lease;
  }

  /** Settles once key `key`'s slot is free and its life `life` live, or that life is gone. */
  whenFree(source: string, key: string, life: string): Promise<void> {
    const state = this.state(source, key);
    return new Promise<void>((resolve) => {
      const check = () => {
        const now = this.deps.lives.of(source, key);
        const gone = !now || now.id !== life || now.state === "revoked";
        if (gone || (!state.holder && !state.busy && !state.dirty && now.state === "live" && !this.deps.fences.of(key))) { state.waiters.delete(check); clearInterval(poll); resolve(); }
      };
      // Lives and fences change without the slot: looked at again now and then too.
      const poll = setInterval(check, 1000);
      poll.unref?.();
      state.waiters.add(check);
      check();
    });
  }

  /**
   * A sign-in attempt's reservation of key `key`'s slot (§3.4): a provisional lease is ended at once; a dispatched one
   * (or a verify) is waited for first (`waiting` told while it is). Resolves to the reservation's release, or rejects
   * when `signal` aborts first.
   */
  async reserve(source: string, key: string, attempt: string, signal: AbortSignal, waiting?: () => void): Promise<() => void> {
    const state = this.state(source, key);
    for (let told = false; ;) {
      if (signal.aborted) throw new HouseholdError("this sign-in was cancelled");
      const holder = state.holder;
      if (!holder && !state.busy) break;
      if (!holder) {
        if (!told) { told = true; try { waiting?.(); } catch { /* a listener's failure is never the wait's */ } }
        await new Promise<void>((resolve) => {
          const wake = () => { state.waiters.delete(wake); signal.removeEventListener("abort", wake); resolve(); };
          state.waiters.add(wake);
          signal.addEventListener("abort", wake, { once: true });
        });
        continue;
      }
      if (holder.kind === "exchange" && holder.state === "provisional") { holder.end(); this.free(source, key, holder); continue; }
      if (holder.kind === "attempt") throw new HouseholdError(`a sign-in of key '${key}' is under way: finish or cancel it first`);
      if (!told) { told = true; try { waiting?.(); } catch { /* a listener's failure is never the wait's */ } }
      await new Promise<void>((resolve) => {
        const wake = () => { state.waiters.delete(wake); signal.removeEventListener("abort", wake); resolve(); };
        state.waiters.add(wake);
        signal.addEventListener("abort", wake, { once: true });
      });
    }
    const holder: AttemptHolder = { kind: "attempt", id: randomUUID(), attempt };
    state.holder = holder;
    return () => this.free(source, key, holder);
  }

  /** Ends every provisional lease of `source`'s keys (its plugin's run ended: a disable, a failure, a stop's signal). */
  endProvisional(source: string, key?: string): void {
    for (const [name, state] of this.states) {
      const [of, each] = name.split("\n") as [string, string];
      if (of !== source || (key !== undefined && each !== key)) continue;
      const holder = state.holder;
      if (holder?.kind === "exchange" && holder.state === "provisional") holder.end();
    }
  }

  /** Ends whatever lease holds key `key` (a reset or removal cutting a dispatched holder at its cap). */
  cut(source: string, key: string): void {
    const holder = this.state(source, key).holder;
    if (holder && holder.kind !== "attempt") holder.end();
  }

  /**
   * The guard of a command under lease `lease` (the plugin host's exec), or why it may not run, or undefined when the
   * lease is no store's. An exchange lease's first command is its exchange (`dispatch` asked): the final transition at
   * spawn checks the life live and not withheld, no fence on the name, its run alive (`alive`), no candidate, first
   * dispatch, and marks it dispatched; after that, read-backs run without `dispatch`. A verify lease runs only the
   * reviewed status command, never `dispatch`.
   */
  execGuard(lease: LeaseToken, command: readonly string[], dispatch: boolean, alive: () => boolean, stdin?: string): StoreExecGuard | { refused: string } | undefined {
    const found = this.byLease.get(lease);
    if (!found) return undefined;
    const { source, key, holder } = found;
    const facts = this.def(source)?.facts;
    // An empty pinned command matches none (a source whose verification runs no command: P6.9).
    const same = (want: readonly string[] | undefined) => want !== undefined && want.length > 0 && command.length === want.length && command.every((part, index) => part === want[index]);
    if (this.state(source, key).holder !== holder) return { refused: "that lease no longer holds its key" };
    if (holder.kind === "verify") {
      if (dispatch) return { refused: "a verify-only lease never runs an exchange" };
      if (!same(facts?.status)) return { refused: "a verify-only lease runs only the status check" };
      const ok = () => {
        const life = this.deps.lives.of(source, key);
        return alive() && !this.closed && this.state(source, key).holder === holder && life?.id === holder.life && life.marker === holder.marker && life.state !== "revoked" && life.withheld === "pending";
      };
      return { precheck: ok, still: ok, settle: () => {} };
    }
    // The exchange is the shipped command, dispatched once (m2): never another command first, never a second time.
    if (holder.state === "provisional" && !dispatch) return { refused: "a renewal's first command under its lease is its exchange (dispatch)" };
    if (dispatch && !same(facts?.exchange)) return { refused: "a renewal's exchange is its source's own exchange command" };
    if (holder.state === "dispatched" && (dispatch || same(facts?.exchange))) return { refused: "a renewal's lease dispatches one exchange" };
    if (!dispatch) {
      // The dispatched holder's read-back and status (H2): through a disable or a failure too, until its life is revoked;
      // the host bounds it by the lease's cap.
      const ok = () => {
        const life = this.deps.lives.of(source, key);
        return this.state(source, key).holder === holder && life !== undefined && life.id === holder.life && life.state !== "revoked";
      };
      return { precheck: ok, still: ok, settle: () => {} };
    }
    let mine = false;
    const ready = () => {
      if (!alive() || this.closed || this.state(source, key).holder !== holder) return false;
      const life = this.deps.lives.of(source, key);
      return life !== undefined && life.id === holder.life && life.state === "live" && life.withheld === undefined && !this.deps.fences.of(key);
    };
    return {
      precheck: () => ready() && (mine || holder.state === "provisional"),
      still: () => {
        if (!ready()) return false;
        if (mine) return true;
        if (holder.state !== "provisional") return false;
        holder.state = "dispatched";
        // What it goes out with, bound to the lease (H3): its candidate is kept only over that very file.
        if (facts?.exchangeStdin === "canonical") {
          holder.input = sha256Hex(stdin ?? "");
          const credential = credentialDigest(facts, stdin ?? "");
          if (credential === undefined) delete holder.inputCredential;
          else holder.inputCredential = credential;
          const signin = signinDigest(facts, stdin ?? "");
          if (signin === undefined) delete holder.inputSignin;
          else holder.inputSignin = signin;
        } else { delete holder.input; delete holder.inputCredential; delete holder.inputSignin; }
        mine = true;
        return true;
      },
      settle: (unrun) => {
        if (!(mine && unrun && holder.state === "dispatched")) return;
        holder.state = "provisional";
        delete holder.input;
        delete holder.inputCredential;
        delete holder.inputSignin;
        mine = false;
        // Taken back: whoever waits (a sign-in's reservation) is woken, and ends the provisional lease now (m3).
        this.wake(source, key);
      },
    };
  }

  /** Whether `lease` is key `key`'s dispatched exchange or verify lease of life `life`, that life not revoked. */
  leaseHolds(source: string, key: string, life: string, lease: unknown): boolean {
    return this.holding(source, key, lease, life) !== undefined && this.alive(source, key, life) !== undefined;
  }

  /** The holder lease `lease` is of key `key`, when it is that key's dispatched exchange or verify lease. */
  private holding(source: string, key: string, lease: unknown, life: string): ExchangeHolder | VerifyHolder | undefined {
    if (!lease || typeof lease !== "object") return undefined;
    const found = this.byLease.get(lease);
    if (!found || found.source !== source || found.key !== key || this.state(source, key).holder !== found.holder || found.holder.life !== life) return undefined;
    if (found.holder.kind === "exchange" && found.holder.state !== "dispatched") return undefined;
    return found.holder;
  }

  // ---- what a store handle reads and writes -------------------------------------------------------------------------

  /** Whether life `life` is key `key`'s and not revoked. */
  private alive(source: string, key: string, life: string): Life | undefined {
    const now = this.deps.lives.of(source, key);
    return now && now.id === life && now.state !== "revoked" ? now : undefined;
  }

  /** File `file` of key `key` under life `life`: its text and the revision it was read under (rechecked after). */
  async read(source: string, key: string, life: string, file: string): Promise<{ text: string; rev: number } | undefined> {
    const def = this.need(source);
    const spec = def.facts.files.find((each) => each.name === file);
    if (!spec) throw new HouseholdError(`key '${key}': ${String(file).slice(0, 40)} is not one of its sign-in's files`);
    const before = this.alive(source, key, life);
    if (!before) throw new StoreRevoked(key);
    const rev = before.rev;
    const read = await this.folder(def, key).read([file], spec.maxBytes);
    const after = this.alive(source, key, life);
    if (!after) throw new StoreRevoked(key);
    if (after.rev !== rev) throw new StoreBusy(key);
    return read === undefined ? undefined : { text: read.text, rev };
  }

  /** `read`, at once (the key list is built in one go): undefined when nothing usable is there or the life is gone. */
  readNow(source: string, key: string, life: string, file: string): string | undefined {
    const def = this.need(source);
    const spec = def.facts.files.find((each) => each.name === file);
    if (!spec || !this.alive(source, key, life)) return undefined;
    return this.folder(def, key).readNow(file, spec.maxBytes);
  }

  /** The candidate waiting on key `key`, if any: its text, digest, and verdict when a check found it another account's. */
  async candidate(source: string, key: string, life: string): Promise<{ text: string; digest: string; verdict?: "foreign" } | undefined> {
    const def = this.need(source);
    if (!this.alive(source, key, life)) throw new StoreRevoked(key);
    const folder = this.folder(def, key);
    const found = await this.quarantine(def, folder);
    // Checked again on return (H3): a life revoked while it was read hands nothing out.
    if (!this.alive(source, key, life)) throw new StoreRevoked(key);
    if (!found.descriptor || !found.candidate || found.candidate.digest !== found.descriptor.candidate) return undefined;
    return { text: found.candidate.text, digest: found.candidate.digest, ...(found.verdict?.candidate === found.descriptor.candidate ? { verdict: "foreign" as const } : {}) };
  }

  /** What key `key`'s quarantine holds now (each part parsed; an unreadable part as none). */
  async quarantine(def: SigninStoreDef, folder: KeyFolder): Promise<{ descriptor?: CandidateDescriptor; candidate?: { text: string; digest: string }; verdict?: CandidateVerdict; malformed: boolean }> {
    const canonical = def.facts.files.find((each) => each.name === def.facts.canonical)!;
    const descriptorRead = await folder.read([CANDIDATE, DESCRIPTOR]);
    const candidateRead = await folder.read([CANDIDATE, def.facts.canonical], canonical.maxBytes);
    const verdictRead = await folder.read([CANDIDATE, VERDICT]);
    const descriptor = descriptorRead ? parseDescriptor(descriptorRead.text) : undefined;
    const verdict = verdictRead ? parseVerdict(verdictRead.text) : undefined;
    return {
      ...(descriptor ? { descriptor } : {}),
      ...(candidateRead ? { candidate: candidateRead } : {}),
      ...(verdict ? { verdict } : {}),
      malformed: (descriptorRead !== undefined && !descriptor) || (verdictRead !== undefined && !verdict),
    };
  }

  /**
   * A rotated canonical file held in quarantine (§3.6): by the dispatched exchange lease alone (its narrow right holds
   * through a removal, a reset or a failure until its life is revoked). The descriptor first (its base: the canonical
   * file now; the marker's account), the revision moved before it (no value served from here on), then the candidate.
   * The slot stays unavailable to a successor until this write has settled (H10).
   */
  async writeCandidate(source: string, key: string, life: string, text: string, lease: unknown): Promise<void | "changed" | "conflict"> {
    const def = this.need(source);
    const holder = this.holding(source, key, lease, life);
    if (!holder || holder.kind !== "exchange") throw new HouseholdError(`key '${key}': a candidate is written under the dispatched exchange's lease only`);
    const spec = def.facts.files.find((each) => each.name === def.facts.canonical)!;
    if (typeof text !== "string" || text.includes("\u0000") || !text.isWellFormed() || new TextEncoder().encode(text).length > spec.maxBytes || spec.check(text) !== undefined) throw new HouseholdError(`key '${key}': that candidate is not its sign-in's file`);
    const guard = () => { if (!this.alive(source, key, life) || this.holding(source, key, lease, life) !== holder) throw new StoreRevoked(key); };
    return this.issued(source, key, () => this.locked(source, key, async (): Promise<void | "changed" | "conflict"> => {
      await this.seam("candidate:prepare", key);
      guard();
      const folder = this.folder(def, key, guard);
      // A quarantine a failed cleanup left is resolved first (H10), never taken for one waiting.
      await this.settleLeftover(def, key, folder);
      // The live file as it is now. For an exchange bound to its input, one that is gone or can't be read (an outside
      // writer cut off: P6.9 round 3 H1) is no reason to lose the rotation: kept as a conflict below, its base evidence
      // the input the exchange went out with. Never into a key folder that is gone (a removed key is never recreated).
      let base: { text: string; digest: string } | undefined;
      try { base = await folder.read([def.facts.canonical], spec.maxBytes); } catch (error) { if (holder.input === undefined) throw error; base = undefined; }
      if (!base && (holder.input === undefined || (await folder.entries()) === undefined)) throw new StoreRevoked(key);
      guard();
      const marker = this.deps.lives.of(source, key)!.marker;
      const account = marker.slice(def.facts.marker.prefix.length);
      const baseDigest = base?.digest ?? holder.input!;
      const baseCredential = base ? credentialDigest(def.facts, base.text) : holder.inputCredential;
      const baseSignin = base ? signinDigest(def.facts, base.text) : holder.inputSignin;
      // Not the file its exchange went out with (H3), decided by credential, never bytes (H-A): the same sign-in (its
      // credential and what it serves, r3 M1) reformatted or rewritten goes on; a complete sign-in of the key's account
      // with another credential (one saved meanwhile from outside) is kept and the rotation discarded (said by the caller,
      // nothing of either file in the words); anything else (half a file, another account's, or the same credential beside
      // another access token, whose freshness against the rotation nothing here can tell) keeps the rotation beside it for
      // repair, neither chosen, neither lost.
      let conflict = base === undefined;
      let diverged = false;
      if (base !== undefined && holder.input !== undefined && base.digest !== holder.input) {
        const same = baseCredential !== undefined && baseCredential === holder.inputCredential;
        if (!same) {
          if (def.facts.credential === undefined) return "changed";
          if (baseCredential !== undefined && (await this.completeSignin(def, folder, base.text, account))) return "changed";
          conflict = true;
        } else if (baseSignin === undefined) conflict = true;
        else if (baseSignin !== holder.inputSignin) {
          // The same credential beside another access token: the outside copy kept, the rotation set aside, when the
          // rotation holds nothing it lacks (its refresh token the same, its access token no fresher); otherwise both kept,
          // the owner told which case it is (`diverged`).
          if (await this.completeSignin(def, folder, base.text, account) && supersedes(def.facts, base.text, text, this.now())) return "changed";
          conflict = true;
          diverged = true;
        }
      }
      if ((await folder.kind([CANDIDATE])) !== "absent") throw new HouseholdError(`key '${key}': a candidate waits already`);
      const candidate = sha256Hex(text);
      this.deps.lives.bump(source, key, conflict ? (diverged ? "diverged" : "incomplete") : "pending");
      if (!conflict) this.notePending(source, key, candidate);
      const expected = { v: 1, base: baseDigest, candidate, account, ...(baseCredential === undefined ? {} : { baseCredential }), ...(baseSignin === undefined ? {} : { baseSignin }), ...(conflict ? { conflict: true as const } : {}), ...(diverged ? { diverged: true as const } : {}) };
      const descriptor = JSON.stringify(expected);
      // The descriptor read back is this one, every field of it.
      const isOurs = (there: CandidateDescriptor | undefined) => there !== undefined && there.base === expected.base && there.candidate === candidate && there.account === account && there.baseCredential === expected.baseCredential && there.baseSignin === expected.baseSignin && (there.conflict === true) === conflict && (there.diverged === true) === diverged;
      // A write renamed into place whose folder's sync failed is written (m3): taken as done, never retried as missing.
      const landed = async (write: () => Promise<unknown>) => { try { await write(); } catch (error) { if (!(error instanceof RenamedNotSynced)) throw error; } };
      try {
        await this.seam("candidate:descriptor", key);
        // A descriptor renamed into place whose folder's sync then failed (H-B): this exact descriptor read back goes on.
        await this.writeOrLanded(folder, [CANDIDATE, DESCRIPTOR], descriptor, async () => {
          return isOurs((await this.quarantine(def, folder)).descriptor);
        });
        await this.seam("candidate:file", key);
        await landed(() => folder.write([CANDIDATE, def.facts.canonical], text));
        if (conflict) return "conflict";
      } catch (error) {
        // Written all the same (m3: renamed into place, its folder's sync failing after): this very candidate under its own
        // descriptor is taken as written, never retried as missing.
        try {
          const there = await this.quarantine(def, folder);
          if (isOurs(there.descriptor) && there.candidate?.digest === candidate) return conflict ? "conflict" : undefined;
        } catch { /* decided below */ }
        // Nothing of the candidate kept (a descriptor without its file is nothing saved): the key is as it was.
        try {
          if ((await folder.kind([CANDIDATE, def.facts.canonical])) === "absent") {
            await folder.remove([CANDIDATE]);
            this.notePending(source, key, undefined);
            if (this.alive(source, key, life)) this.deps.lives.bump(source, key, null);
          }
        } catch { /* left for the next start's decision (§3.6) */ }
        throw error;
      }
    }));
  }

  /** `text` written as `inside`; one that threw is taken as written when `landed` reads it back exactly (H-B). */
  private async writeOrLanded(folder: KeyFolder, inside: readonly string[], text: string, landed: () => Promise<boolean>): Promise<void> {
    try { await folder.write(inside, text); } catch (error) {
      if (error instanceof RenamedNotSynced) return;
      let there = false;
      try { there = await landed(); } catch { there = false; }
      if (!there) throw error;
    }
  }

  /** Whether `canonical` (and the metadata beside it) is a complete sign-in of `account` as the source reads it. */
  async completeSignin(def: SigninStoreDef, folder: KeyFolder, canonical: string, account: string): Promise<boolean> {
    const { facts } = def;
    try {
      if (facts.files.find((file) => file.name === facts.canonical)!.check(canonical) !== undefined) return false;
      const metaSpec = facts.files.find((file) => file.name === facts.meta.file)!;
      const meta = facts.meta.file === facts.canonical ? canonical : (await folder.read([facts.meta.file], metaSpec.maxBytes))?.text;
      return meta !== undefined && metaSpec.check(meta) === undefined && metaAccount(facts, meta) === account;
    } catch { return false; }
  }

  /**
   * A quarantine left by a promotion or rejection whose cleanup failed (H10), resolved under the mutex: the canonical
   * file already the candidate (and no verdict on it), the descriptor and the folder go; anything else is left as it is.
   */
  private async settleLeftover(def: SigninStoreDef, key: string, folder: KeyFolder): Promise<void> {
    const state = this.state(def.facts.id, key);
    if (!state.dirty) return;
    const found = await this.quarantine(def, folder);
    const spec = def.facts.files.find((each) => each.name === def.facts.canonical)!;
    const live = await folder.read([def.facts.canonical], spec.maxBytes);
    if (found.descriptor && live?.digest === found.descriptor.candidate && found.verdict?.candidate !== found.descriptor.candidate) {
      await folder.remove([CANDIDATE, def.facts.canonical]);
      await folder.remove([CANDIDATE, DESCRIPTOR]);
      await folder.remove([CANDIDATE]);
    } else if (!found.descriptor && !found.candidate && !found.verdict && !found.malformed) {
      // Its descriptor already gone (the cleanup failed later): an empty or temporary-only folder, removed (round 3 #1).
      const left = await listPlainFolder(def.root, [key, CANDIDATE], def.facts.id);
      if (!left?.some((entry) => !entry.startsWith("."))) await folder.remove([CANDIDATE]);
    }
    if ((await folder.kind([CANDIDATE])) === "absent") { delete state.dirty; this.wake(def.facts.id, key); }
  }

  /** Resolves a quarantine a failed cleanup left (H10), retried until it can be: no exchange of the key meanwhile. */
  private resolveLater(def: SigninStoreDef, key: string, wait = 1000): void {
    const timer = setTimeout(() => {
      void this.locked(def.facts.id, key, () => this.settleLeftover(def, key, this.folder(def, key))).then(
        () => { if (this.state(def.facts.id, key).dirty) this.resolveLater(def, key, Math.min(wait * 2, 60_000)); else this.wake(def.facts.id, key); },
        () => this.resolveLater(def, key, Math.min(wait * 2, 60_000)),
      );
    }, wait);
    timer.unref?.();
  }

  /**
   * The candidate promoted (§3.6): bound to that exact candidate (its digest the descriptor's and the file's), its base
   * still the canonical file, the account checked the marker's; by the dispatched exchange's lease or the verify lease
   * issued for it. A removal still undecided (the life suspended) is waited for, before the mutex and inside it. The
   * rename is checked at both ends; once it is done (synced or not) the revision moves; the descriptor goes last, and a
   * failure removing it leaves the key unavailable to an exchange until that is resolved (H10).
   */
  async promote(source: string, key: string, life: string, digest: string, verified: { account: string }, lease: unknown): Promise<void> {
    this.need(source);
    const holder = this.holding(source, key, lease, life);
    if (!holder || (holder.kind === "verify" && holder.candidate !== digest)) throw new HouseholdError(`key '${key}': a candidate is promoted under its exchange's or its verify lease only`);
    const account = verified && typeof verified === "object" ? verified.account : undefined;
    const undecided = async () => {
      for (;;) {
        if (!this.holding(source, key, lease, life)) throw new HouseholdError(`key '${key}': a candidate is promoted under its exchange's or its verify lease only`);
        const now = this.alive(source, key, life);
        if (!now) throw new StoreRevoked(key);
        if (now.state !== "suspended") return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    // A removal undecided when the final guard looks (a suspension arriving during its reads) is waited for outside the
    // mutex, then the promotion tried again (round 3 #1): never a refusal that leaves the rotation unpromoted.
    const guard = () => {
      const now = this.alive(source, key, life);
      if (!now || !this.holding(source, key, lease, life)) throw new StoreRevoked(key);
      if (now.state === "suspended") throw new Undecided();
      if (now.state !== "live") throw new StoreRevoked(key);
    };
    for (;;) {
      await undecided();
      try { await this.promoteOnce(source, key, life, digest, account, lease, holder, guard); return; } catch (error) { if (!(error instanceof Undecided)) throw error; }
    }
  }

  private async promoteOnce(source: string, key: string, life: string, digest: string, account: string | undefined, lease: unknown, holder: ExchangeHolder | VerifyHolder, guard: () => void): Promise<void> {
    const def = this.need(source);
    await this.issued(source, key, () => this.locked(source, key, async () => {
      guard();
      const now = this.deps.lives.of(source, key)!;
      if (holder.kind === "verify" && holder.marker !== now.marker) throw new HouseholdError(`key '${key}': its marker changed since the check began: not promoted`);
      if (account !== now.marker.slice(def.facts.marker.prefix.length)) throw new HouseholdError(`key '${key}': that candidate is another account's: not promoted`);
      const folder = this.folder(def, key, guard);
      const found = await this.quarantine(def, folder);
      const spec = def.facts.files.find((each) => each.name === def.facts.canonical)!;
      const base = await folder.read([def.facts.canonical], spec.maxBytes);
      if (!found.descriptor || !found.candidate || found.descriptor.candidate !== digest || found.candidate.digest !== digest || found.descriptor.account !== account) throw new HouseholdError(`key '${key}': that is not the candidate waiting: not promoted`);
      if (found.descriptor.conflict) throw new HouseholdError(`key '${key}': that candidate waits beside a sign-in that changed: kept for repair, not promoted`);
      if (found.verdict?.candidate === digest) throw new HouseholdError(`key '${key}': that candidate was found another account's: not promoted`);
      if (!base || base.digest !== found.descriptor.base) throw new HouseholdError(`key '${key}': its sign-in changed since the candidate: not promoted`);
      // The live pair checked against the marker before withholding is cleared (round 3 #3): metadata missing or naming
      // another account keeps the key withheld as a mismatch, for repair, its candidate untouched and no verdict.
      const metaSpec = def.facts.files.find((each) => each.name === def.facts.meta.file)!;
      const meta = await folder.read([def.facts.meta.file], metaSpec.maxBytes);
      if (metaAccount(def.facts, meta?.text) !== account) {
        this.deps.lives.bump(source, key, "mismatch");
        throw new HouseholdError(`key '${key}': its sign-in's metadata names another account: not promoted; sign in again`);
      }
      await this.seam("promote:rename", key);
      try {
        await folder.replace([CANDIDATE, def.facts.canonical], [def.facts.canonical], { source: digest, destination: base.digest, max: spec.maxBytes });
      } catch (error) {
        // Renamed, its folder not synced: the rename is done, and is taken as done (never as a candidate still waiting).
        if (!(error instanceof RenamedNotSynced)) throw error;
      }
      this.notePending(source, key, undefined);
      this.deps.lives.bump(source, key, null);
      try {
        await this.seam("promote:descriptor", key);
        await folder.remove([CANDIDATE, DESCRIPTOR]);
        await this.seam("promote:folder", key);
        await folder.remove([CANDIDATE]);
      } catch {
        // The descriptor left over a promoted canonical file: no new exchange until it is resolved (H10).
        this.state(source, key).dirty = true;
        this.resolveLater(def, key);
      }
    }));
  }

  /**
   * The candidate found another account's (§3.6): a verdict bound to it, the key ended (withheld), kept across restarts.
   * Only under the marker its candidate was taken for (M1): a verdict reached under another marker never condemns it.
   */
  async reject(source: string, key: string, life: string, digest: string, lease: unknown): Promise<void> {
    const def = this.need(source);
    const holder = this.holding(source, key, lease, life);
    if (!holder || (holder.kind === "verify" && holder.candidate !== digest)) throw new HouseholdError(`key '${key}': a candidate is rejected under its exchange's or its verify lease only`);
    const guard = () => { if (!this.alive(source, key, life) || !this.holding(source, key, lease, life)) throw new StoreRevoked(key); };
    await this.issued(source, key, () => this.locked(source, key, async () => {
      guard();
      const now = this.deps.lives.of(source, key)!;
      if (holder.kind === "verify" && holder.marker !== now.marker) throw new HouseholdError(`key '${key}': its marker changed since the check began: no verdict`);
      const folder = this.folder(def, key, guard);
      const found = await this.quarantine(def, folder);
      if (!found.descriptor || !found.candidate || found.descriptor.candidate !== digest || found.candidate.digest !== digest) throw new HouseholdError(`key '${key}': that is not the candidate waiting`);
      if (found.descriptor.account !== now.marker.slice(def.facts.marker.prefix.length)) throw new HouseholdError(`key '${key}': that candidate was taken for another account than its key's marker now: no verdict`);
      await this.seam("reject:verdict", key);
      await folder.write([CANDIDATE, VERDICT], JSON.stringify({ v: 1, candidate: digest, verdict: "foreign" }));
      this.deps.lives.bump(source, key, "foreign");
    }));
  }

  /**
   * The metadata file rewritten (a renewal's time, say) by the dispatched exchange's or the verify lease: never its
   * account, and its owner-facing fields only as they are kept now (m6, H9: a renewal adds no provider text).
   */
  async writeMeta(source: string, key: string, life: string, text: string, lease: unknown): Promise<void> {
    const def = this.need(source);
    if (!this.holding(source, key, lease, life)) throw new HouseholdError(`key '${key}': its metadata is written under its renewal's lease only`);
    // Metadata read from the canonical file itself (P6.9: ChatGPT's store) is never written apart from it: only a promotion changes it.
    if (def.facts.meta.file === def.facts.canonical) throw new HouseholdError(`key '${key}': its metadata is its sign-in's own file: only a promotion changes it`);
    const spec = def.facts.files.find((each) => each.name === def.facts.meta.file)!;
    if (typeof text !== "string" || text.includes("\u0000") || !text.isWellFormed() || new TextEncoder().encode(text).length > spec.maxBytes || spec.check(text) !== undefined) throw new HouseholdError(`key '${key}': that is not its sign-in's metadata`);
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    const marker = this.deps.lives.of(source, key)?.marker ?? "";
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed as Record<string, unknown>)[def.facts.meta.account] !== marker.slice(def.facts.marker.prefix.length)) throw new HouseholdError(`key '${key}': its metadata keeps its account`);
    const guard = () => { if (!this.alive(source, key, life) || !this.holding(source, key, lease, life)) throw new StoreRevoked(key); };
    await this.issued(source, key, () => this.locked(source, key, async () => {
      guard();
      const folder = this.folder(def, key, guard);
      const current = await folder.read([def.facts.meta.file], spec.maxBytes);
      let kept: Record<string, unknown> = {};
      try { const value: unknown = current ? JSON.parse(current.text) : {}; if (value && typeof value === "object" && !Array.isArray(value)) kept = value as Record<string, unknown>; } catch { kept = {}; }
      const next = { ...(parsed as Record<string, unknown>) };
      // The owner-facing fields (an older release's email field too, M4) stay as they are: never the plugin's to change.
      for (const field of [def.facts.meta.email, def.facts.meta.orgName, def.facts.meta.legacyEmail]) {
        if (field === undefined) continue;
        if (Object.hasOwn(kept, field)) next[field] = kept[field];
        else delete next[field];
      }
      const projected = JSON.stringify(next);
      if (spec.check(projected) !== undefined || new TextEncoder().encode(projected).length > spec.maxBytes) throw new HouseholdError(`key '${key}': that is not its sign-in's metadata`);
      await folder.write([def.facts.meta.file], projected);
    }));
  }

  private need(source: string): SigninStoreDef {
    const def = this.def(source);
    if (!def) throw new HouseholdError(`no sign-in store of ${String(source).slice(0, 60)} here`);
    return def;
  }
}

/** A promotion's final guard saw a removal undecided: it waits outside the mutex and tries again. */
class Undecided extends Error {}

/** Ends lease `lease` (core's drain lease: its `end`). */
function endOf(lease: LeaseToken): void {
  try { (lease as { end?: () => void }).end?.(); } catch { /* ended as far as it can be */ }
}

/**
 * The digest of the sign-in canonical file `text` holds as its source parses it (P6.9 r3 M1): what the gateway serves of
 * it (`SigninFacts.published`) and its credential together, or undefined when either is missing. The same sign-in only
 * reformatted keeps it; an access token changed beside the same refresh token (a file saved from outside) does not.
 */
export function signinDigest(facts: Pick<SigninFacts, "published" | "credential">, text: string): string | undefined {
  let published: string | undefined, credential: string | undefined;
  try { published = facts.published?.(text); credential = facts.credential?.(text); } catch { return undefined; }
  return typeof published === "string" && published.length > 0 && typeof credential === "string" && credential.length > 0 ? sha256Hex(JSON.stringify([published, credential])) : undefined;
}

/**
 * Whether canonical file `live` makes a candidate `candidate` redundant (r3 M1): both carry the same credential (the
 * candidate holds no refresh token the live file lacks) and the live access token is the fresher, expiring later than
 * the candidate's or the candidate's run out already at `now`. False whenever either's times or credential can't be read.
 */
export function supersedes(facts: Pick<SigninFacts, "credential" | "times">, live: string, candidate: string, now: number): boolean {
  const credential = credentialDigest(facts, live);
  if (credential === undefined || credential !== credentialDigest(facts, candidate)) return false;
  let liveExpires: unknown, candidateExpires: unknown;
  try { liveExpires = facts.times?.(live)?.expiresAt; candidateExpires = facts.times?.(candidate)?.expiresAt; } catch { return false; }
  if (typeof liveExpires !== "number" || typeof candidateExpires !== "number" || !Number.isFinite(liveExpires) || !Number.isFinite(candidateExpires) || liveExpires <= 0 || candidateExpires <= 0) return false;
  return liveExpires > candidateExpires || candidateExpires <= now;
}

/** The digest of the credential canonical file `text` carries (`SigninFacts.credential`), or undefined. */
export function credentialDigest(facts: Pick<SigninFacts, "credential">, text: string): string | undefined {
  let credential: string | undefined;
  try { credential = facts.credential?.(text); } catch { credential = undefined; }
  return typeof credential === "string" && credential.length > 0 ? sha256Hex(credential) : undefined;
}
