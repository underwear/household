import { randomUUID } from "node:crypto";
import { HouseholdError } from "../core/errors";
import type { SigninFacts } from "../core/signin-facts";
import { sha256Hex, type PlainFolderSeams } from "../infra/plain-folder";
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

interface ExchangeHolder { kind: "exchange"; id: string; lease: LeaseToken; life: string; state: "provisional" | "dispatched"; end(): void }
interface VerifyHolder { kind: "verify"; id: string; lease: LeaseToken; life: string; marker: string; candidate: string; end(): void }
interface AttemptHolder { kind: "attempt"; id: string; attempt: string }
type Holder = ExchangeHolder | VerifyHolder | AttemptHolder;

interface KeyState {
  /** The tail of its mutex's queue. */
  tail: Promise<void>;
  holder?: Holder;
  /** Who waits for the slot to be free (or the life gone). */
  waiters: Set<() => void>;
}

/** How a command under a store lease is guarded (the plugin host asks it for each exec on a leased VM). */
export interface StoreExecGuard {
  /** Repeatable precheck, and at its first pass the dispatch transition (an exchange's): false, nothing runs. */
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
    if (!state) this.states.set(at(source, key), (state = { tail: Promise.resolve(), waiters: new Set() }));
    return state;
  }

  /** `job` under key `key`'s mutex (file I/O, at most one config edit): one at a time, in order. */
  locked<T>(source: string, key: string, job: () => Promise<T>): Promise<T> {
    const state = this.state(source, key);
    const run = state.tail.then(job, job);
    state.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Key `key`'s folder in its store, with `guard` asked synchronously right before every rename in it. */
  folder(def: SigninStoreDef, key: string, guard?: () => void): KeyFolder {
    const seams: PlainFolderSeams = guard ? { checked: (_path, step) => { if (step === "rename") guard(); } } : {};
    return new KeyFolder(def.root, key, seams);
  }

  /** A test's point (a crash, an error) before a step of key `key`'s; nothing in production. */
  async seam(point: string, key: string): Promise<void> { await this.deps.seam?.(point, key); }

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
    if (!now || now.id !== life || now.state !== "live" || now.withheld !== undefined || state.holder || this.deps.fences.of(key)) return undefined;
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
    if (!now || now.id !== life || now.state !== "live" || now.withheld !== "pending" || candidate === undefined || state.holder || this.deps.fences.of(key)) return undefined;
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
        if (gone || (!state.holder && now.state === "live" && !this.deps.fences.of(key))) { state.waiters.delete(check); clearInterval(poll); resolve(); }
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
      if (!holder) break;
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
  execGuard(lease: LeaseToken, command: readonly string[], dispatch: boolean, alive: () => boolean): StoreExecGuard | { refused: string } | undefined {
    const found = this.byLease.get(lease);
    if (!found) return undefined;
    const { source, key, holder } = found;
    const facts = this.def(source)?.facts;
    if (this.state(source, key).holder !== holder) return { refused: "that lease no longer holds its key" };
    if (holder.kind === "verify") {
      if (dispatch) return { refused: "a verify-only lease never runs an exchange" };
      if (!facts || command.length !== facts.status.length || command.some((part, index) => part !== facts.status[index])) return { refused: "a verify-only lease runs only the status check" };
      return {
        still: () => {
          const life = this.deps.lives.of(source, key);
          return alive() && this.state(source, key).holder === holder && life?.id === holder.life && life.state !== "revoked" && life.withheld === "pending";
        },
        settle: () => {},
      };
    }
    if (holder.state === "provisional" && !dispatch) return { refused: "a renewal's first command under its lease is its exchange (dispatch)" };
    if (holder.state === "dispatched" && dispatch) return { refused: "a renewal's lease dispatches one exchange" };
    let mine = false;
    return {
      still: () => {
        if (!alive() || this.state(source, key).holder !== holder) return false;
        const life = this.deps.lives.of(source, key);
        if (!life || life.id !== holder.life || life.state === "revoked") return false;
        if (!dispatch) return true;
        if (mine) return life.state === "live" && life.withheld === undefined && !this.deps.fences.of(key);
        if (holder.state !== "provisional" || life.state !== "live" || life.withheld !== undefined || this.deps.fences.of(key)) return false;
        holder.state = "dispatched";
        mine = true;
        return true;
      },
      settle: (unrun) => { if (mine && unrun && holder.state === "dispatched") { holder.state = "provisional"; mine = false; } },
    };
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
   */
  async writeCandidate(source: string, key: string, life: string, text: string, lease: unknown): Promise<void> {
    const def = this.need(source);
    const holder = this.holding(source, key, lease, life);
    if (!holder || holder.kind !== "exchange") throw new HouseholdError(`key '${key}': a candidate is written under the dispatched exchange's lease only`);
    const spec = def.facts.files.find((each) => each.name === def.facts.canonical)!;
    if (typeof text !== "string" || text.includes("\u0000") || !text.isWellFormed() || new TextEncoder().encode(text).length > spec.maxBytes || spec.check(text) !== undefined) throw new HouseholdError(`key '${key}': that candidate is not its sign-in's file`);
    const guard = () => { if (!this.alive(source, key, life) || this.holding(source, key, lease, life) !== holder) throw new StoreRevoked(key); };
    await this.locked(source, key, async () => {
      guard();
      const folder = this.folder(def, key, guard);
      const base = await folder.read([def.facts.canonical], spec.maxBytes);
      if (!base) throw new StoreRevoked(key);
      if ((await folder.kind([CANDIDATE])) !== "absent") throw new HouseholdError(`key '${key}': a candidate waits already`);
      const marker = this.deps.lives.of(source, key)!.marker;
      const account = marker.slice(def.facts.marker.prefix.length);
      const candidate = sha256Hex(text);
      this.deps.lives.bump(source, key, "pending");
      this.notePending(source, key, candidate);
      try {
        await this.seam("candidate:descriptor", key);
        await folder.write([CANDIDATE, DESCRIPTOR], JSON.stringify({ v: 1, base: base.digest, candidate, account }));
        await this.seam("candidate:file", key);
        await folder.write([CANDIDATE, def.facts.canonical], text);
      } catch (error) {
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
    });
  }

  /**
   * The candidate promoted (§3.6): bound to that exact candidate (its digest the descriptor's and the file's), its base
   * still the canonical file, the account checked the marker's; by the dispatched exchange's lease or the verify lease
   * issued for it. A removal still undecided (the life suspended) is waited for. The rename is checked at both ends;
   * the descriptor goes last.
   */
  async promote(source: string, key: string, life: string, digest: string, verified: { account: string }, lease: unknown): Promise<void> {
    const def = this.need(source);
    for (;;) {
      const holder = this.holding(source, key, lease, life);
      if (!holder || (holder.kind === "verify" && holder.candidate !== digest)) throw new HouseholdError(`key '${key}': a candidate is promoted under its exchange's or its verify lease only`);
      const now = this.alive(source, key, life);
      if (!now) throw new StoreRevoked(key);
      if (now.state !== "suspended") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const account = verified && typeof verified === "object" ? verified.account : undefined;
    const guard = () => {
      const now = this.alive(source, key, life);
      if (!now || now.state !== "live" || !this.holding(source, key, lease, life)) throw new StoreRevoked(key);
    };
    await this.locked(source, key, async () => {
      guard();
      const now = this.deps.lives.of(source, key)!;
      if (account !== now.marker.slice(def.facts.marker.prefix.length)) throw new HouseholdError(`key '${key}': that candidate is another account's: not promoted`);
      const folder = this.folder(def, key, guard);
      const found = await this.quarantine(def, folder);
      const spec = def.facts.files.find((each) => each.name === def.facts.canonical)!;
      const base = await folder.read([def.facts.canonical], spec.maxBytes);
      if (!found.descriptor || !found.candidate || found.descriptor.candidate !== digest || found.candidate.digest !== digest || found.descriptor.account !== account) throw new HouseholdError(`key '${key}': that is not the candidate waiting: not promoted`);
      if (found.verdict?.candidate === digest) throw new HouseholdError(`key '${key}': that candidate was found another account's: not promoted`);
      if (!base || base.digest !== found.descriptor.base) throw new HouseholdError(`key '${key}': its sign-in changed since the candidate: not promoted`);
      await this.seam("promote:rename", key);
      await folder.replace([CANDIDATE, def.facts.canonical], [def.facts.canonical], { source: digest, destination: base.digest, max: spec.maxBytes });
      this.notePending(source, key, undefined);
      this.deps.lives.bump(source, key, null);
      await this.seam("promote:descriptor", key);
      await folder.remove([CANDIDATE, DESCRIPTOR]);
      await folder.remove([CANDIDATE]);
    });
  }

  /** The candidate found another account's (§3.6): a verdict bound to it, the key ended (withheld), kept across restarts. */
  async reject(source: string, key: string, life: string, digest: string, lease: unknown): Promise<void> {
    const def = this.need(source);
    const holder = this.holding(source, key, lease, life);
    if (!holder || (holder.kind === "verify" && holder.candidate !== digest)) throw new HouseholdError(`key '${key}': a candidate is rejected under its exchange's or its verify lease only`);
    const guard = () => { if (!this.alive(source, key, life) || !this.holding(source, key, lease, life)) throw new StoreRevoked(key); };
    await this.locked(source, key, async () => {
      guard();
      const folder = this.folder(def, key, guard);
      const found = await this.quarantine(def, folder);
      if (!found.descriptor || !found.candidate || found.descriptor.candidate !== digest || found.candidate.digest !== digest) throw new HouseholdError(`key '${key}': that is not the candidate waiting`);
      await this.seam("reject:verdict", key);
      await folder.write([CANDIDATE, VERDICT], JSON.stringify({ v: 1, candidate: digest, verdict: "foreign" }));
      this.deps.lives.bump(source, key, "foreign");
    });
  }

  /** The metadata file rewritten (a renewal's time, say) by the dispatched exchange's or the verify lease: never its account. */
  async writeMeta(source: string, key: string, life: string, text: string, lease: unknown): Promise<void> {
    const def = this.need(source);
    if (!this.holding(source, key, lease, life)) throw new HouseholdError(`key '${key}': its metadata is written under its renewal's lease only`);
    const spec = def.facts.files.find((each) => each.name === def.facts.meta.file)!;
    if (typeof text !== "string" || text.includes("\u0000") || !text.isWellFormed() || new TextEncoder().encode(text).length > spec.maxBytes || spec.check(text) !== undefined) throw new HouseholdError(`key '${key}': that is not its sign-in's metadata`);
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    const marker = this.deps.lives.of(source, key)?.marker ?? "";
    if (!parsed || typeof parsed !== "object" || (parsed as Record<string, unknown>)[def.facts.meta.account] !== marker.slice(def.facts.marker.prefix.length)) throw new HouseholdError(`key '${key}': its metadata keeps its account`);
    const guard = () => { if (!this.alive(source, key, life) || !this.holding(source, key, lease, life)) throw new StoreRevoked(key); };
    await this.locked(source, key, async () => {
      guard();
      await this.folder(def, key, guard).write([def.facts.meta.file], text);
    });
  }

  private need(source: string): SigninStoreDef {
    const def = this.def(source);
    if (!def) throw new HouseholdError(`no sign-in store of ${String(source).slice(0, 60)} here`);
    return def;
  }
}

/** Ends lease `lease` (core's drain lease: its `end`). */
function endOf(lease: LeaseToken): void {
  try { (lease as { end?: () => void }).end?.(); } catch { /* ended as far as it can be */ }
}
