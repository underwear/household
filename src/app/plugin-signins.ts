import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { SourceFlow } from "./source-signins";
import type { SigninRun } from "./plugin-host";
import { HouseholdError } from "../core/errors";
import type { SigninWithheld } from "../core/credential-source";
import type { Household } from "../core/household";
import type { AgentKey } from "../core/keys";
import type { Lease, PluginSigninsApi, PluginSigninStore } from "../core/plugin";
import { canonicalRuns, legacyGeneratedNote, markerValue, metaAccount, metaFields, namesFacts, signinDisplay, signinFactsProblem, signinMarker, type SigninFacts } from "../core/signin-facts";
import { removeKeyFolder } from "../infra/key-folders";
import { CANDIDATE, STAGE } from "../infra/signin-folders";
import type { BackupKey } from "../core/backup-data";
import { sweepLegacy } from "../infra/legacy-sweep";
import { listPlainFolder, plainEntryKind } from "../infra/plain-folder";
import type { DeletionSource } from "./key-deletions";
import type { KeySignin } from "./keys";
import { SigninAttempts, type CodeFlowCall } from "./signin-attempts";
import { LEFT_DATA_WORDS, SigninCommits, type CommitConfig } from "./signin-commits";
import { SigninFences, type Fence } from "./signin-fences";
import { SigninKeys, StoreRevoked, type SigninStoreDef } from "./signin-keys";
import { SigninLives, type LivesRead } from "./signin-lives";
import { SigninSaves } from "./signin-saves";

/*
 * The plugin sign-in coordinator (p68-design.md §3, P6.8a): one per daemon, over the stores Household's registry names
 * (`LegacyGrant.signinSource`). It owns the name fences, the lives, the per-key store primitive, commits, saves and the
 * attempts of each source, and is what the daemon wires them through: `ctx.signins` of the registry's plugin, the
 * guard of commands under its leases, the code flows `SourceSignins` serves, the start order's recovery, the full
 * reloads' reconciliation of lives, the gateway's binding of values to lives, removals, the import refusal, the owner's
 * display, and the stop's count of saves.
 */

export interface PluginSigninsDeps {
  stores: readonly SigninStoreDef[];
  config: CommitConfig;
  /** Key `key` as household.yaml was last read (where an attempt begins). */
  keyNow(key: string): Pick<AgentKey, "name" | "provider" | "value" | "note"> | undefined;
  /** Whether a removed key of this name is still being deleted. */
  deletion(key: string): "missing" | "there" | "unreadable";
  /** Source `source`'s code flow now (its plugin's), or why there is none. */
  flow(source: string): CodeFlowCall | { off: string };
  /** The values a sign-in's answer may not echo (the tokens in force). */
  secrets(): readonly string[];
  /** A code typed back, marked secret for the log's redaction. */
  secret(code: string): void;
  /** A key saved: the full reload that mints its life, retried with backoff (C4). */
  saved(key: string): Promise<void>;
  /** A key's life or revision moved: the gateway drops what it no longer may serve. */
  changed(source: string, key: string): void;
  /** Fixed words for the owner's log. */
  log: { info(text: string): void; warn(text: string): void };
  /** A test's points of a write (a crash, an error). */
  seam?(point: string, key: string): void | Promise<void>;
  /** Every marker prefix Household knows (the built-in sources' too): what no shown field may hold (GPT minor 6). */
  prefixes?(): readonly string[];
}

export class PluginSignins {
  readonly fences: SigninFences;
  readonly lives = new SigninLives();
  readonly keys: SigninKeys;
  readonly commits: SigninCommits;
  readonly saves = new SigninSaves();
  private readonly attempts = new Map<string, SigninAttempts>();
  /** Removals in this run, by key: the operation that suspended its life. */
  private readonly removals = new Map<string, string>();

  constructor(private readonly deps: PluginSigninsDeps, fences: SigninFences = new SigninFences()) {
    this.fences = fences;
    this.keys = new SigninKeys({ stores: () => deps.stores, lives: this.lives, fences, ...(deps.seam ? { seam: deps.seam } : {}) });
    this.commits = new SigninCommits({ keys: this.keys, fences, config: deps.config, deletion: deps.deletion, log: deps.log });
    this.lives.onChange((life) => { try { deps.changed(life.source, life.key); } catch { /* the gateway's follow-up never fails a change */ } });
  }

  /** The stores, each with its facts. */
  defs(): readonly SigninStoreDef[] { return this.deps.stores; }

  /** Store of source `source`, if Household has one. */
  def(source: string): SigninStoreDef | undefined { return this.deps.stores.find((each) => each.facts.id === source); }

  /** Store whose sign-in key `key` (as household.yaml has it) is, if any. */
  defOfKey(key: Pick<AgentKey, "provider" | "value">): SigninStoreDef | undefined {
    return this.deps.stores.find((each) => namesFacts(each.facts, key));
  }

  /** The prefixes no shown field or account may hold: every store's and every other source's Household knows. */
  private prefixes(): string[] {
    let more: readonly string[] = [];
    try { more = this.deps.prefixes?.() ?? []; } catch { more = []; }
    return [...new Set([...this.deps.stores.map((each) => each.facts.marker.prefix), ...more])];
  }

  /** Source `source`'s attempts (made once). */
  attemptsOf(def: SigninStoreDef): SigninAttempts {
    let attempts = this.attempts.get(def.facts.id);
    if (!attempts) {
      attempts = new SigninAttempts({
        def, flow: () => this.deps.flow(def.facts.id), keys: this.keys, fences: this.fences, commits: this.commits, saves: this.saves,
        keyNow: (key) => this.deps.keyNow(key),
        unavailable: () => this.unavailable(def.facts.id),
        echo: () => ({ secrets: this.deps.secrets(), prefixes: this.prefixes() }),
        secret: (code) => this.deps.secret(code),
        saved: (key) => this.deps.saved(key),
      });
      this.attempts.set(def.facts.id, attempts);
    }
    return attempts;
  }

  /** The code flows `SourceSignins` serves, one per store (`house key signin`, the admin's Keys page, setup). */
  flows(): SourceFlow[] {
    // A device source's (P6.9) by its device code; what signing in means, said before one starts (its facts' `about`).
    return this.deps.stores.map((def) => ({
      source: { id: def.facts.id, service: def.facts.service, ...(def.facts.about ? { about: def.facts.about } : {}) },
      mint: def.facts.connect === "device" ? { kind: "device" as const, flow: this.attemptsOf(def).device() } : { kind: "code" as const, flow: this.attemptsOf(def) },
      // Its save reloads (C4, `saved`): the one owner of that reload.
      reloads: true as const,
    }));
  }

  // ---- the start order (§3.9) --------------------------------------------------------------------------------------

  /**
   * Steps 2 and 3 of a start, before the first reload: every store's stages undone and quarantines decided, each key's
   * name held (`startup`) until its store's recovery is over. A store that can't be recovered holds its names.
   */
  async recover(): Promise<void> {
    await Promise.all(this.deps.stores.map(async (def) => {
      const held: Fence[] = [];
      let entries: string[] | undefined;
      try { entries = await listPlainFolder(def.root, [], `sign-in folder ${def.facts.id}`); } catch { entries = undefined; this.broken.add(def.facts.id); }
      try {
        if (!entries && this.broken.has(def.facts.id)) { this.broken.delete(def.facts.id); throw new Error("unlisted"); }
        for (const key of entries ?? []) {
          if (key.startsWith(".") || !/^[a-z][a-z0-9-]{0,30}$/.test(key)) continue;
          if ((await plainEntryKind(def.root, [key], def.facts.id).catch(() => "other" as const)) !== "folder") continue;
          const fence = this.fences.take(key, "startup");
          if (!("refused" in fence)) held.push(fence);
        }
        const undecided = await this.commits.recover(def);
        // What older releases left in its folder (P6.4's attempts and renewal scratch, P6.9), swept by core's checked
        // rules under each key's mutex; a key being removed is left to its deletion. Never fails the start.
        if (def.facts.legacy) {
          await sweepLegacy(def.root, def.facts.legacy, {
            lock: (key, job) => this.keys.locked(def.facts.id, key, job),
            removing: (key) => (this.deps.deletion(key) === "missing" ? undefined : "removing"),
            kept: (key) => this.deps.log.warn(`${def.facts.service} sign-in '${key}': an older renewal left a copy of its sign-in in its folder; Household kept it there`),
          }).catch(() => undefined);
        }
        for (const fence of held) {
          // Evidence it can't decide on keeps its name unavailable until a restart (M2, H6).
          if (undecided.includes(fence.name)) this.fences.move(fence, "stuck");
          else this.fences.release(fence);
        }
      } catch {
        // A store that can't be listed or recovered: none of its keys gets a life until its recovery succeeds, tried
        // again with backoff (M4, round 3 #7); its names wait for it.
        for (const fence of held) this.fences.release(fence);
        this.breakStore(def.facts.id, async () => {
          for (const name of await this.commits.recover(def)) { const fence = this.fences.take(name, "startup"); if (!("refused" in fence)) this.fences.move(fence, "stuck"); }
          return true;
        });
      }
    }));
  }

  /** Stores that could not be listed or recovered at the start: their keys get no life in this run (M4). */
  private readonly broken = new Set<string>();

  /**
   * Store `source` held whole (its records or its folder can't be listed at the start: M4) until `retry` succeeds, tried
   * again with backoff (round 3 #7): its keys get no life and no sign-in of it starts meanwhile; then a reload.
   */
  breakStore(source: string, retry?: () => Promise<boolean> | boolean): void {
    if (!this.broken.has(source)) {
      this.broken.add(source);
      this.deps.log.warn(`the sign-ins of ${this.def(source)?.facts.service ?? source} could not be checked as Household started; none of their keys is served until that succeeds (tried again)`);
    }
    if (!retry) return;
    const again = (wait: number) => {
      const timer = setTimeout(() => {
        void Promise.resolve().then(retry).then((ok) => {
          if (!ok) { again(Math.min(wait * 2, 60_000)); return; }
          this.broken.delete(source);
          void this.deps.saved("").catch(() => undefined);
        }, () => again(Math.min(wait * 2, 60_000)));
      }, wait);
      timer.unref?.();
    };
    again(1000);
  }

  /** Why no sign-in of `source` may start now (its store unavailable this run), or undefined. */
  unavailable(source: string): string | undefined {
    return this.broken.has(source) ? `the sign-ins of ${this.def(source)?.facts.service ?? source} can't be checked right now: try again in a moment` : undefined;
  }

  /**
   * Holds key `key`'s name for a decision taken elsewhere (a removed key's record found at the start, M4): released by
   * the returned function once decided. Undefined when the name is held already.
   */
  holdName(key: string): (() => void) | undefined {
    const fence = this.fences.take(key, "startup");
    return "refused" in fence ? undefined : () => this.fences.release(fence);
  }

  // ---- lives at full reloads (§3.2) --------------------------------------------------------------------------------

  /** The lives as a full reload reads them before household.yaml. */
  livesRead(): LivesRead { return this.lives.read(); }

  /** A full reload's reconciliation of lives with household.yaml as it read it (`read` taken before). */
  async reconcile(read: LivesRead, household: Household): Promise<void> {
    const keys = household.keys.flatMap((key) => {
      const def = this.defOfKey(key);
      return def && signinMarker(def.facts).account(key.value) !== undefined ? [{ source: def.facts.id, key: key.name, marker: key.value }] : [];
    });
    const unavailable = (key: string) => keys.some((each) => each.key === key && this.broken.has(each.source));
    const blocked = (key: string) => this.fences.of(key) !== undefined || unavailable(key);
    // Held for good (stuck, held for a removal's decision, its store unavailable): what lets it go wakes the reload.
    const held = (key: string) => unavailable(key) || this.fences.of(key)?.kind === "stuck" || this.fences.of(key)?.kind === "startup";
    await this.lives.reconcile(read, keys, blocked, (key) => this.commits.withheld(this.def(key.source)!, key), held);
  }

  /** Whether the last reconciliation skipped a name (the next full reload is woken for it). */
  skipped(): boolean { return this.lives.takeSkipped(); }

  /** What the gateway binds a stored source's values to (`SourceValuesDeps.keyLives`). */
  keyLives() {
    return {
      stored: (source: string) => this.def(source) !== undefined,
      life: (source: string, key: string) => { const life = this.lives.of(source, key); return life && life.state !== "revoked" ? life.id : undefined; },
      current: (source: string, key: string, life: unknown) => typeof life === "string" && this.lives.isCurrent(source, key, life),
      publishable: (source: string, key: string, life: unknown, rev: unknown) => this.lives.publishable(source, key, life, rev),
      holds: (source: string, key: string, life: unknown, value: string) => {
        const def = this.def(source);
        if (!def || typeof life !== "string") return false;
        const text = this.keys.readNow(source, key, life, def.facts.canonical);
        if (text === undefined) return false;
        // The served value only, when the facts name it (an access token: never a refresh token published by mistake).
        if (def.facts.published) { try { return def.facts.published(text) === value; } catch { return false; } }
        let values: readonly string[] = [];
        try { values = def.facts.secrets({ [def.facts.canonical]: text }); } catch { values = []; }
        return values.includes(value) || text.includes(value);
      },
      checking: (source: string, key: string) => { const life = this.lives.of(source, key); return life !== undefined && life.state !== "revoked" && life.withheld === "pending"; },
    };
  }

  // ---- the plugin's handles (§2.2) ---------------------------------------------------------------------------------

  /** `ctx.signins` of source `source`'s plugin: store handles bound to a key's life and to the issuing run (H3). */
  api(source: string, run: SigninRun): PluginSigninsApi {
    return Object.freeze({ store: (ref: unknown) => this.store(source, ref, run) });
  }

  private store(source: string, raw: unknown, run: SigninRun): PluginSigninStore {
    const def = this.def(source);
    const ref = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const key = ref.key, account = ref.account, life = ref.life;
    if (!run.alive()) throw new HouseholdError("its run is over: its sign-in stores are closed");
    if (!def || ref.target !== "key" || typeof key !== "string" || typeof account !== "string" || typeof life !== "string") throw new HouseholdError("a sign-in store is opened with a key's ref (its key, account and life) as core handed it");
    const now = this.lives.of(source, key);
    if (!now || now.id !== life || now.state === "revoked" || now.marker !== `${def.facts.marker.prefix}${account}`) throw new StoreRevoked(key);
    const keys = this.keys;
    const label = (text: unknown) => (typeof text === "string" ? text : "a renewal");
    // Reads and new leases while the run is on; after its step 1, only the finishing holder's writes, by its own code,
    // under its open lease, until the cap (H3).
    const on = <T>(fn: () => T): T => { if (!run.alive()) throw new StoreRevoked(key); return fn(); };
    const held = <T>(lease: unknown, fn: () => T): T => { if (!run.admits(lease)) throw new StoreRevoked(key); return fn(); };
    return Object.freeze({
      key, account,
      current: () => run.alive() && this.lives.isCurrent(source, key, life),
      withheld: () => { const now = this.lives.of(source, key); return run.alive() && now?.id === life ? now.withheld : undefined; },
      read: async (file: string) => { const read = await on(() => keys.read(source, key, life, file)); if (!run.alive()) throw new StoreRevoked(key); return read; },
      readNow: (file: string) => (run.alive() ? keys.readNow(source, key, life, file) : undefined),
      candidate: async () => { const found = await on(() => keys.candidate(source, key, life)); if (!run.alive()) throw new StoreRevoked(key); return found; },
      lease: (text: string) => (run.alive() ? keys.lease(source, key, life, (onEnd) => run.lease(label(text), onEnd)) as Lease | undefined : undefined),
      verifyLease: (text: string) => (run.alive() ? keys.verifyLease(source, key, life, (onEnd) => run.lease(label(text), onEnd)) as Lease | undefined : undefined),
      whenFree: () => on(() => keys.whenFree(source, key, life)),
      // The holder's lease as the host and the store see it now: never a guess from `current()`, which a draining run
      // turns false while its dispatched lease may still write.
      leaseState: (lease: Lease) => (!run.admits(lease) || !keys.leaseHolds(source, key, life, lease) ? "ended" as const : run.alive() ? "live" as const : "closing" as const),
      writeCandidate: (text: string, lease: Lease) => held(lease, () => keys.writeCandidate(source, key, life, text, lease)),
      promote: (digest: string, verified: { account: string; outside?: "unverified" }, lease: Lease) => held(lease, () => keys.promote(source, key, life, digest, verified, lease)),
      keepOutside: (digest: string, lease: Lease) => held(lease, () => keys.keepOutside(source, key, life, digest, lease)),
      holdBoth: (digest: string, lease: Lease) => held(lease, () => keys.holdBoth(source, key, life, digest, lease)),
      choose: (digest: string, pick: "outside" | "candidate", lease: Lease) => held(lease, () => keys.choose(source, key, life, digest, pick, lease)),
      reserve: async () => { const found = await on(() => keys.kept(source, key, life)); if (!run.alive()) throw new StoreRevoked(key); return found; },
      fallBack: (lease: Lease) => held(lease, () => keys.fallBack(source, key, life, lease)),
      reserveFailed: (lease: Lease) => held(lease, () => keys.reserveFailed(source, key, life, lease)),
      reject: (digest: string, lease: Lease) => held(lease, () => keys.reject(source, key, life, digest, lease)),
      writeMeta: (text: string, lease: Lease) => held(lease, () => keys.writeMeta(source, key, life, text, lease)),
    });
  }

  /** The guard of a command under a store's lease (the plugin host's exec), or undefined when it is no store's lease. */
  execGuard(lease: object, command: readonly string[], dispatch: boolean, alive: () => boolean, stdin?: string) {
    return this.keys.execGuard(lease, command, dispatch, alive, stdin);
  }

  /** Plugin `plugin`'s run ended (a disable's step 1, a failure, the stop's signal): provisional leases end, attempts end. */
  runEnded(plugin: string): void {
    for (const def of this.deps.stores) {
      if (def.plugin !== plugin) continue;
      this.keys.endProvisional(def.facts.id);
      this.attempts.get(def.facts.id)?.endAll();
    }
  }

  // ---- removals (§3.8) ---------------------------------------------------------------------------------------------

  /** A removal of key `key` begins: its name's `removing` fence (an attempt of another action ended), or the words refusing it. */
  beginRemoval(key: string): Fence | { refused: string } {
    return this.fences.take(key, "removing");
  }

  /** The removal's edit is publishing (under the config's lock): the key's life suspended, by this removal alone. */
  removalPublishing(key: string, op: string): void {
    this.removals.set(key, op);
    for (const def of this.deps.stores) this.lives.suspend(def.facts.id, key, op);
  }

  /** The removal's outcome: committed revokes; refused resumes (by its own suspension only); the fence goes. */
  removalDone(key: string, fence: Fence, committed: boolean): void {
    const op = this.removals.get(key);
    this.removals.delete(key);
    for (const def of this.deps.stores) {
      if (committed) this.lives.revoke(def.facts.id, key);
      else if (op !== undefined) this.lives.resume(def.facts.id, key, op);
    }
    // A committed removal deletes whatever a stuck save left (a repair: round 3 #7).
    if (committed) this.fences.repaired(fence);
    this.fences.release(fence);
    // A resumed key's value comes back with a reload (its keeper publishes again under the new revision: M4).
    if (!committed && op !== undefined) void this.deps.saved(key).catch(() => undefined);
  }

  /**
   * Each store as `KeyDeletions` deletes from it: always core's own (whatever its plugin's state), under the key's mutex,
   * its dispatched holder cut at the deletion's cap (`hold().abort`).
   */
  deletionSources(): DeletionSource[] {
    return this.deps.stores.map((def) => ({
      id: def.facts.id, root: def.root,
      names: (key) => namesFacts(def.facts, key),
      on: () => true,
      hold: (key) => ({ abort: () => this.keys.cut(def.facts.id, key), release: () => {} }),
      forget: async (key) => { await this.keys.locked(def.facts.id, key, async () => { this.lives.revoke(def.facts.id, key); await removeKeyFolder(def.root, key); }); },
    }));
  }

  /**
   * Why key `key` may not be added now (H8): a store still holds sign-in data of that name. Asked synchronously under the
   * config's lock; a store that can't be looked at refuses too.
   */
  holdingNow(key: string): string | undefined {
    for (const def of this.deps.stores) {
      try { if (lstatSync(join(def.root, key), { throwIfNoEntry: false }) !== undefined) return LEFT_DATA_WORDS(key); } catch { return LEFT_DATA_WORDS(key); }
    }
    return undefined;
  }

  /** The stores holding sign-in data of key `key` (its folder there): what removing a name absent from household.yaml deletes. */
  async holding(key: string): Promise<SigninStoreDef[]> {
    const found: SigninStoreDef[] = [];
    for (const def of this.deps.stores) if ((await plainEntryKind(def.root, [key], def.facts.id).catch(() => "absent" as const)) !== "absent") found.push(def);
    return found;
  }

  // ---- a parked restore (P6.9) --------------------------------------------------------------------------------------

  /**
   * A parked restore's writes into store `source`'s folders of `keys` (each with the account it was found for), as a
   * running Household makes them: after the parked store's lock (the caller's), each name fenced (`adding`: refused
   * while a sign-in, save or removal holds it), then each key's mutex in name order; under them household.yaml read
   * conclusively and each key found exactly as the restore began (this source's, that account), no removal pending,
   * no stage or candidate in its folder (A3). Then `write`; the keys' lives end, so the reload that follows mints them
   * afresh from what was restored (checked as any adopted sign-in is). Another contributor's writes run as they are.
   */
  async restoring(source: string, keys: readonly BackupKey[], write: () => Promise<void>, files: readonly { path: string; key?: string; content: string }[] = []): Promise<void> {
    const def = this.def(source);
    if (!def) return write();
    const sorted = [...new Map(keys.map((key) => [key.name, key] as const)).values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    // Preflight (P6.9 M6): every key's files whole, each by the live source's own reading, naming the key's account; one
    // that isn't leaves the parked entry as it is (nothing written), said why.
    for (const key of sorted) {
      const of = (name: string) => files.find((file) => file.path === `${key.name}/${name}`)?.content;
      const whole = def.facts.files.every((file) => { const text = of(file.name); return text !== undefined && file.check(text) === undefined; });
      if (!whole || metaAccount(def.facts, of(def.facts.meta.file)) !== key.account) throw new HouseholdError(`key '${key.name}': the parked ${def.facts.service} sign-in is not one this Household can use (incomplete, or not of its account): nothing was restored; sign in again instead`);
    }
    const fences: Fence[] = [];
    try {
      for (const key of sorted) {
        const fence = this.fences.take(key.name, "adding");
        if ("refused" in fence) throw new HouseholdError(fence.refused);
        fences.push(fence);
      }
      const under = async (at: number): Promise<void> => {
        if (at < sorted.length) return this.keys.locked(source, sorted[at]!.name, () => under(at + 1));
        const now = await this.deps.config.conclusiveKeys();
        for (const key of sorted) {
          const there = now.find((each) => each.name === key.name);
          if (!there || !namesFacts(def.facts, there) || there.value !== markerValue(def.facts, key.account)) throw new HouseholdError(`key '${key.name}' changed since the restore began: nothing was restored`);
          if (this.deps.deletion(key.name) !== "missing") throw new HouseholdError(`key '${key.name}' is still being removed: nothing was restored`);
          const folder = this.keys.folder(def, key.name);
          if ((await folder.kind([STAGE])) !== "absent" || (await folder.kind([CANDIDATE])) !== "absent") throw new HouseholdError(`key '${key.name}' has a sign-in being saved or checked: nothing was restored; try again in a moment`);
        }
        await write();
        for (const key of sorted) this.lives.revoke(source, key.name);
      };
      await under(0);
    } finally {
      for (const fence of fences) this.fences.release(fence);
    }
    // The reload that mints the new lives is its caller's (the restore route asks for one): one owner.
  }

  // ---- the import refusal (A3) and the stop ------------------------------------------------------------------------

  /**
   * The stop's signal (H4, H5): every provisional lease ends and none dispatches any more; saves past the cutoff (none
   * renamed yet: refused; renamed: until the grace, never past `until`); every attempt not saving ends.
   */
  close(graceMs: number, until?: number): void {
    this.keys.close();
    this.saves.close(graceMs, until);
    for (const attempts of this.attempts.values()) attempts.endAll(true);
  }

  /** Settles once every save is over, or at `deadline`. */
  settled(deadline: number): Promise<void> { return this.saves.settled(deadline); }

  // ---- the owner's display (§2.3, M4) -----------------------------------------------------------------------------

  /**
   * Key `key`'s sign-in as its owner is shown it (§2.3, m7): its email and org name, each checked again now; its plan
   * (allowlisted), when its token runs out and the sign-in ends (the canonical file's times), when it was last renewed;
   * and why it is withheld, when it is. None when not a store's key, or when its store has nothing of it.
   */
  display(key: Pick<AgentKey, "name" | "provider" | "value">): KeySignin | undefined {
    const def = this.defOfKey(key);
    if (!def) return undefined;
    const account = signinMarker(def.facts).account(key.value);
    if (account === undefined) return undefined;
    if (this.fences.of(key.name)?.kind === "stuck") return { expiresAt: 0, withheld: "stuck" };
    const life = this.lives.of(def.facts.id, key.name);
    if (!life || life.state === "revoked") return undefined;
    const meta = this.keys.readNow(def.facts.id, key.name, life.id, def.facts.meta.file);
    const canonical = this.keys.readNow(def.facts.id, key.name, life.id, def.facts.canonical);
    if (meta === undefined && canonical === undefined) return life.withheld ? { expiresAt: 0, withheld: life.withheld } : undefined;
    // The canonical file's token-shaped runs (C0's rule: the account's own text only for a store embedding it).
    // And the secret values of its files as the source parses them (M4: what C0 checked a shown field against).
    let parsed: readonly string[] = [];
    try { parsed = def.facts.secrets({ ...(canonical === undefined ? {} : { [def.facts.canonical]: canonical }), ...(meta === undefined ? {} : { [def.facts.meta.file]: meta }) }).filter((value) => typeof value === "string" && value.length > 0); } catch { parsed = []; }
    const shown = signinDisplay(def.facts, meta, account, { secrets: [...this.deps.secrets(), ...canonicalRuns(def.facts, canonical ?? "", account), ...parsed], prefixes: this.prefixes() });
    let times: { expiresAt?: number; endsAt?: number } | undefined;
    try { times = canonical === undefined ? undefined : def.facts.times?.(canonical); } catch { times = undefined; }
    const fields = (() => { const value = metaFields(def.facts, meta); return value && value[def.facts.meta.account] === account ? value : {}; })();
    const plan = typeof fields.subscriptionType === "string" && (def.facts.plans ?? []).includes(fields.subscriptionType) ? fields.subscriptionType : undefined;
    const renewedAt = typeof fields.renewedAt === "number" && Number.isFinite(fields.renewedAt) ? fields.renewedAt : undefined;
    return {
      ...shown,
      ...(plan === undefined ? {} : { subscriptionType: plan }),
      expiresAt: typeof times?.expiresAt === "number" && Number.isFinite(times.expiresAt) ? times.expiresAt : 0,
      ...(typeof times?.endsAt === "number" && Number.isFinite(times.endsAt) ? { endsAt: times.endsAt } : {}),
      ...(renewedAt === undefined ? {} : { renewedAt }),
      ...(life.withheld ? { withheld: life.withheld } : {}),
      ...this.offNow(def),
    };
  }

  /** Whether source `source`'s plugin runs its sign-ins now (a reminder to sign in again says to turn it on first otherwise). */
  flowOn(source: string): boolean {
    try { return !("off" in this.deps.flow(source)); } catch { return false; }
  }

  /** Why no plugin runs source `def`'s flow now (off, failed, missing, overridden), as its view says it (GPT M6). */
  private offNow(def: SigninStoreDef): { unavailable?: string } {
    try { const flow = this.deps.flow(def.facts.id); return "off" in flow ? { unavailable: flow.off } : {}; } catch { return {}; }
  }

  /** Why store key `key` (as household.yaml has it) is withheld now, if it is (status and doctor say it, m7). */
  withheld(key: Pick<AgentKey, "name" | "provider" | "value">): SigninWithheld | undefined {
    const def = this.defOfKey(key);
    if (!def) return undefined;
    if (this.fences.of(key.name)?.kind === "stuck") return "stuck";
    const life = this.lives.of(def.facts.id, key.name);
    return life && life.state !== "revoked" ? life.withheld : undefined;
  }

  /**
   * Each store key's times as reminders read them (its sign-in's end), from its canonical file: a key held back only for a
   * renewal's check too (its canonical file is still its own sign-in, Opus m4); none for any other key held back (another
   * account's tokens, a pair that doesn't match, a crash's, two copies neither confirmed: round 1, Opus m5), whose own
   * words already ask for a new sign-in.
   */
  times(key: Pick<AgentKey, "name" | "provider" | "value">): { endsAt?: number } | undefined {
    const def = this.defOfKey(key);
    const life = def && this.lives.of(def.facts.id, key.name);
    if (!def || !life || life.state === "revoked" || (life.withheld !== undefined && life.withheld !== "pending")) return undefined;
    const canonical = this.keys.readNow(def.facts.id, key.name, life.id, def.facts.canonical);
    try { return canonical === undefined ? undefined : def.facts.times?.(canonical); } catch { return undefined; }
  }

  /** The note a store's key is shown with: an older release's generated note shows as the fixed one (M4), an owner's as written. */
  shownNote(key: Pick<AgentKey, "provider" | "value" | "note">): string | undefined {
    const def = this.defOfKey(key);
    if (!def) return key.note;
    return legacyGeneratedNote(def.facts, key.note) ? def.facts.note : key.note;
  }

  /** A new removal's id. */
  static operation(): string { return randomUUID(); }
}

/** The stores of the registry's grants with shipped facts, each in its folder beside household.yaml. */
export function signinStoreDefs(grants: Readonly<Record<string, { signinSource?: SigninFacts }>>, configDir: string, join: (...parts: string[]) => string): SigninStoreDef[] {
  const defs = Object.entries(grants).flatMap(([plugin, grant]) => (grant.signinSource ? [{ facts: grant.signinSource, plugin, root: join(configDir, grant.signinSource.folder) }] : []));
  // A build's mistake, never an owner's: facts that can't be a source's, or two stores sharing an id, folder or marker.
  for (const def of defs) { const problem = signinFactsProblem(def.facts); if (problem) throw new Error(`sign-in source of ${def.plugin}: ${problem}`); }
  for (const of of [(def: SigninStoreDef) => def.facts.id, (def: SigninStoreDef) => def.facts.folder, (def: SigninStoreDef) => def.facts.marker.prefix]) {
    const seen = defs.map(of);
    if (new Set(seen).size !== seen.length) throw new Error("two sign-in sources share an id, a folder or a marker");
  }
  return defs;
}
