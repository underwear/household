import { createHash, randomUUID } from "node:crypto";
import type { RenewalHold } from "../core/credential-source";
import { HouseholdError } from "../core/errors";
import type { AgentKey } from "../core/keys";
import { LEASE_CAP_MS } from "../core/stop-bounds";
import type { EditOptions } from "../infra/config-store";
import { removeKeyFolder } from "../infra/key-folders";
import type { KeyListing, KeyValueStore } from "../infra/sqlite-store";

/*
 * A removed key's sign-in, deleted after any renewal of it (p6-design.md §4.11, M8).
 * - **Intent with the edit.** Each source's record (`<source>.delete.v1.<key>`, beside `<source>.reminded.v1.<key>`)
 *   is written under the config's lock, before household.yaml is (`beforeWrite`), naming the key it removes by a digest
 *   of its provider and value: a record that can't be written refuses the removal. At a start, a record whose key is
 *   still in household.yaml as that same key was never committed (a crash before the file's write): dropped, the
 *   sign-in kept. Any other (the key gone, or another key under its name, added while Household was not running) is
 *   deleted. An unreadable record is adopted as a removal of unknown key: deleted unless a key of its name is there.
 * - **The name is not reused meanwhile.** While a record of a name exists, nothing may write sign-in data of that name
 *   or add it to household.yaml (`refusal`: a sign-in's start and save, the config's key edits). A source writes a
 *   sign-in's data and its key in one step under its own lock for the key, the lock its deletion takes: the deletion
 *   always deletes, never deciding whether a key came back.
 * - **One removal, one identity.** A record carries its removal's id and is retired only by its own task (one holding
 *   its exact text), once its deletion has succeeded; a retirement that fails is tried again on its own. A record that
 *   can't be read is never taken for one gone: the name stays refused and the work is tried again.
 * - **The writer stopped first.** The key's renewals are held (none starts; one whose VM boots closes unused); one
 *   under way is waited for, at most the lease cap, then ended (waiting for a VM's place, booting, or running).
 * - A source on deletes through its own `forget`; one off has its declared per-key folder deleted by core. One that
 *   can do neither keeps its record; a deletion that fails is tried again, the waits doubling, then at the next start.
 */

/** A removed key's pending deletion in source `source`'s records (p6-design.md §4.11). */
export const deletionRecord = (source: string, key: string) => `${source}.delete.v1.${key}`;

/** A source whose sign-ins a removed key's deletion reaches. */
export interface DeletionSource {
  readonly id: string;
  /** Whether it is on now: its own `forget` deletes then; off, core deletes `<root>/<key>/` itself. */
  on(): boolean;
  /** Holds the key's renewals for the deletion (`LiveCredentialSource.hold`). */
  hold?(key: string): RenewalHold;
  /** Deletes what it keeps for the key, under its own lock for it (`LiveCredentialSource.forget`). */
  forget?(key: string): Promise<void>;
  /** Its folder, one folder per key in it (`CredentialSource.folder` beside the config). */
  readonly root?: string;
}

export interface KeyDeletionsDeps {
  /** Where the pending records are kept (the daemon's records). */
  records: KeyValueStore & Pick<KeyListing, "keysWithPrefix">;
  /** The sources now, in the registry's order. */
  sources(): readonly DeletionSource[];
  /** Whether a renewal of key `key` is under way now (`SourceValues.renewalUnderway`). */
  renewing(key: string): boolean;
  /** Settles once no renewal of key `key` is under way, or `signal` aborts (`SourceValues.keyQuiet`). */
  quiet(key: string, signal: AbortSignal): Promise<void>;
  /** The keys of household.yaml, read under its lock (never a read half way through an edit). */
  keys(): Promise<readonly Pick<AgentKey, "name" | "provider" | "value">[]>;
  /** Fixed words: never a token. */
  log: { info(text: string): void; warn(text: string): void };
  /** The longest a deletion waits for a renewal before ending it (the lease cap, 3 min). */
  capMs?: number;
  /** A removal's identity (tests: their own). */
  newId?(): string;
  /** The waits before a deletion that failed is tried again in this run: doubling from `base`, at most `max` (ms). */
  retryMs?: { base: number; max: number };
}

/** What a sign-in or a key of a name whose removed key's sign-in is still being deleted is told (p6-design.md §4.11). */
export const stillRemovingWords = (key: string) => `key '${key}' is still being removed: try again in a moment, or use another name`;

/** What the owner is told when a removed key's sign-in is deleted after the renewal under way (p6-design.md §4.11). */
export const deletedAfterRenewal = (capMs: number = LEASE_CAP_MS) => `its sign-in is deleted once the renewal under way finishes (at most ${Math.ceil(capMs / 60_000)} min)`;

/** A pending deletion's record: its removal's id, and the digest of the key it removed (`keyDigest`). */
interface Intent { id: string; at: number; key?: string }

/** A key's digest as a record names it: its provider and value, never the value itself (a pasted key's is a secret). */
export const keyDigest = (key: Pick<AgentKey, "provider" | "value">) => createHash("sha256").update(`${key.provider}\n${key.value}`).digest("hex").slice(0, 32);

/** A record as read: missing, there (its exact text), or not readable now (its store failing). */
type RecordRead = { state: "missing" } | { state: "there"; raw: string } | { state: "unreadable" };

/** A removal's part in one source: the source, and its record's exact text (what makes it this removal's). */
interface Part { source: DeletionSource; raw: string }

export class KeyDeletions {
  /** The deletions under way (waiting, deleting, or waiting to try again): the stop waits for them. */
  private readonly running = new Set<Promise<void>>();
  /** Household stopping: no deletion is tried again in this run (the next start does). */
  private stopped = false;
  private readonly stopping = new AbortController();

  constructor(private readonly deps: KeyDeletionsDeps) {}

  private get capMs(): number { return this.deps.capMs ?? LEASE_CAP_MS; }

  /**
   * Removes key `key` through `edit` (the config store's removal, given `options` to pass on): every source's record
   * of this removal (naming the key it removes) written under the config's lock before the file is, refusing the
   * removal if one can't be. Then its sign-in is deleted in a task of its own (never awaited here), after the renewal of
   * it under way, if any. `renewing`: whether one was; `done`: once the deletion is over.
   */
  async remove<T>(key: string, edit: (options: EditOptions) => Promise<T>): Promise<{ value: T; renewing: boolean; done: Promise<void> }> {
    const sources = this.deps.sources();
    const intent: Intent = { id: this.deps.newId?.() ?? randomUUID(), at: Date.now() };
    let raw = JSON.stringify(intent);
    let value: T;
    try {
      value = await edit({
        // The key as the edit finds it (under the lock): what the records say was removed.
        precondition: (household) => {
          const found = household.keys.find((each) => each.name === key);
          raw = JSON.stringify(found ? { ...intent, key: keyDigest(found) } : intent);
          return undefined;
        },
        beforeWrite: () => { for (const source of sources) this.deps.records.set(deletionRecord(source.id, key), raw); },
      });
    } catch (error) {
      // Refused, or not written: the key is still there, so nothing is pending. Should it be gone after all (a failure
      // after the file's write), its deletion goes on.
      let gone = false;
      try { gone = !(await this.deps.keys()).some((each) => each.name === key); } catch { gone = false; }
      if (gone) this.track(this.run(key, sources.map((source) => ({ source, raw }))));
      else for (const source of sources) this.retireOnce(source.id, key, raw);
      throw error;
    }
    const holds = this.holdAll(key, sources);
    // Asked once the renewals are held: one that started meanwhile is waited for as well.
    const renewing = this.deps.renewing(key);
    const done = this.track(this.run(key, sources.map((source) => ({ source, raw })), holds, renewing));
    return { value, renewing, done };
  }

  /**
   * Why nothing of key `key` may be written now: a removed key of that name whose sign-in is still being deleted (a
   * record of it in any source, or one that can't be read). Asked under the config's lock as a key is added, and by the
   * sources under their own.
   */
  refusal(key: string): string | undefined {
    for (const source of this.deps.sources()) if (this.read(deletionRecord(source.id, key)).state !== "missing") return stillRemovingWords(key);
    return undefined;
  }

  /** Household stops: what waits to be tried again waits no more (its records stay for the next start). */
  stop(): void {
    this.stopped = true;
    this.stopping.abort();
  }

  /**
   * The deletions a stop or a crash left (each source's records): done now, in tasks of their own (see `resumed`). No
   * renewal of an absent key runs at a start.
   */
  resume(): void {
    const keys = new Map<string, Part[]>();
    for (const source of this.deps.sources()) {
      const prefix = deletionRecord(source.id, "");
      let records: string[] = [];
      try { records = this.deps.records.keysWithPrefix(prefix); } catch { this.say("warn", `the pending sign-in deletions of ${source.id} could not be read; tried again at the next start`); }
      for (const record of records) {
        const read = this.read(record);
        if (read.state !== "there") continue; // gone meanwhile, or unreadable now: the next start, its name refused meanwhile
        const key = record.slice(prefix.length);
        keys.set(key, [...(keys.get(key) ?? []), { source, raw: read.raw }]);
      }
    }
    for (const [key, of] of keys) this.track(this.resumed(key, of));
  }

  /**
   * A deletion a stop or a crash left, decided from household.yaml as it is (read under its lock): a record naming the
   * very key there now was never committed (dropped, the sign-in kept); a key of that name of another value (added while
   * Household was not running) keeps itself, the old sign-in's data deleted; no key, deleted. A record that can't be
   * read is a removal of unknown key: deleted only with no key of its name there (else dropped, said).
   */
  private async resumed(key: string, of: readonly Part[]): Promise<void> {
    let present: Pick<AgentKey, "name" | "provider" | "value"> | undefined;
    try { present = (await this.deps.keys()).find((each) => each.name === key); } catch {
      this.say("warn", `key ${key}: household.yaml could not be read to finish deleting its sign-in; tried again at the next start`);
      return;
    }
    const kept: Part[] = [];
    const deleted: Part[] = [];
    for (const part of of) {
      const removed = this.intentOf(part.raw)?.key;
      const unknown = this.intentOf(part.raw) === undefined;
      if (unknown) this.say("info", `key ${key}: a pending deletion of its sign-in in ${part.source.id} could not be read; ${present ? "a key of that name is there: its sign-in is kept" : "it is deleted"}`);
      if (present && (unknown || removed === undefined || removed === keyDigest(present))) kept.push(part);
      else deleted.push(part);
    }
    for (const { source, raw } of kept) await this.retire(source.id, key, raw);
    if (deleted.length) await this.run(key, deleted);
  }

  /** Settles once every deletion under way is over, or at `deadline` (ms since the epoch): the stop's. */
  async settled(deadline: number): Promise<void> {
    if (!this.running.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const left = new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())); });
    try { await Promise.race([Promise.allSettled([...this.running]).then(() => undefined), left]); }
    finally { clearTimeout(timer); }
  }

  /** How many deletions are under way now. */
  pending(): number { return this.running.size; }

  private track(task: Promise<void>): Promise<void> {
    const settled = task.catch(() => {});
    this.running.add(settled);
    void settled.finally(() => this.running.delete(settled));
    return settled;
  }

  /** Record `record` as it is now: missing, there (its text), or unreadable (never taken for missing). */
  private read(record: string): RecordRead {
    try {
      const raw = this.deps.records.get(record);
      return raw === undefined ? { state: "missing" } : { state: "there", raw };
    } catch { return { state: "unreadable" }; }
  }

  /** A record's text as a removal's intent, if it reads as one (an older or damaged one: none). */
  private intentOf(raw: string): Intent | undefined {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || typeof (parsed as { id?: unknown }).id !== "string") return undefined;
      const digest = (parsed as { key?: unknown }).key;
      return { id: (parsed as Intent).id, at: Number((parsed as { at?: unknown }).at) || 0, ...(typeof digest === "string" ? { key: digest } : {}) };
    } catch { return undefined; }
  }

  /**
   * Source `source`'s record of key `key` retired if it is still this removal's (its text `raw`): `true` once it is
   * (or is another's, or gone), `false` when that can't be done now (unreadable, or its deletion failed).
   */
  private retireOnce(source: string, key: string, raw: string): boolean {
    const now = this.read(deletionRecord(source, key));
    if (now.state === "unreadable") return false;
    if (now.state === "missing" || now.raw !== raw) return true;
    try { this.deps.records.delete(deletionRecord(source, key)); return true; } catch { return false; }
  }

  /** `retireOnce`, tried again (the waits doubling, said once) until it is done or Household stops. */
  private async retire(source: string, key: string, raw: string): Promise<void> {
    let wait = this.deps.retryMs?.base ?? 1000;
    let said = false;
    while (!this.retireOnce(source, key, raw)) {
      if (!said) { this.say("warn", `key ${key}: its pending deletion in ${source} could not be retired; its name stays refused until it is, tried again`); said = true; }
      if (this.stopped) return;
      await this.pause(wait);
      wait = Math.min(wait * 2, this.deps.retryMs?.max ?? 60_000);
    }
  }

  /** Every source on holds the key's renewals (none starts from here). */
  private holdAll(key: string, sources: readonly DeletionSource[]): RenewalHold[] {
    const holds: RenewalHold[] = [];
    for (const source of sources) {
      try { if (source.on() && source.hold) holds.push(source.hold(key)); } catch { /* a source that can't hold: its own lock still orders its deletion */ }
    }
    return holds;
  }

  /**
   * Key `key`'s deletion in each source (each with its record's text): after the renewal under way (held; at most the
   * cap, then ended), then in each source under its lock, a failure tried again; the holds let go at the end.
   */
  private async run(key: string, of: readonly Part[], holds: RenewalHold[] = this.holdAll(key, of.map(({ source }) => source)), renewing = this.deps.renewing(key)): Promise<void> {
    try {
      if (renewing || this.deps.renewing(key)) {
        const cut = await this.waitQuiet(key);
        if (cut) for (const hold of holds) { try { hold.abort(); } catch { /* its lock still orders the deletion */ } }
      }
      let left = [...of];
      let wait = this.deps.retryMs?.base ?? 1000;
      for (;;) {
        const failed: Part[] = [];
        for (const each of left) if (!(await this.deleteIn(key, each))) failed.push(each);
        left = failed;
        if (!left.length || this.stopped) break;
        // Tried again in this run (the name stays refused meanwhile), the waits doubling.
        await this.pause(wait);
        wait = Math.min(wait * 2, this.deps.retryMs?.max ?? 60_000);
      }
    } finally {
      for (const hold of holds) { try { hold.release(); } catch { /* released as far as it can be */ } }
    }
  }

  /** `ms`, or until Household stops. */
  private pause(ms: number): Promise<void> {
    const signal = this.stopping.signal;
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
      timer = setTimeout(done, ms);
      timer.unref?.();
      signal.addEventListener("abort", done, { once: true });
    });
  }

  /** Until no renewal of `key` is under way, at most the cap: whether the cap cut it short (said). */
  private async waitQuiet(key: string): Promise<boolean> {
    const cap = new AbortController();
    const timer = setTimeout(() => cap.abort(), this.capMs);
    timer.unref?.();
    try { await this.deps.quiet(key, cap.signal); }
    catch { /* waited as far as it could be */ }
    finally { clearTimeout(timer); }
    if (!cap.signal.aborted && !this.deps.renewing(key)) return false;
    this.say("warn", `key ${key}: its renewal did not finish within ${Math.ceil(this.capMs / 60_000)} min; it is ended, then its sign-in deleted`);
    return true;
  }

  /**
   * Key `key`'s sign-in deleted in `part`'s source (always: nothing writes that name meanwhile), then its record retired
   * (tried again on its own if that fails). Whether it is done: `false` when it must be tried again (its record can't be
   * read, the deletion failed); one that can't be deleted at all keeps its record for the next start.
   */
  private async deleteIn(key: string, { source, raw }: Part): Promise<boolean> {
    const now = this.read(deletionRecord(source.id, key));
    if (now.state === "unreadable") return false;
    if (now.state === "missing" || now.raw !== raw) return true; // another removal's now: nothing of this one's left
    try {
      if (source.on()) {
        if (!source.forget) { this.say("warn", `key ${key}: its sign-in in ${source.id} can't be deleted while it is on; tried again at the next start`); return true; }
        await source.forget(key);
      } else if (source.root !== undefined) {
        await removeKeyFolder(source.root, key);
      } else {
        this.say("warn", `key ${key}: its sign-in in ${source.id} can't be deleted while it is off; tried again at the next start`);
        return true;
      }
    } catch (error) {
      // Core's own words only (a source's may quote its store).
      this.say("warn", `key ${key}: its sign-in in ${source.id} could not be deleted (${error instanceof HouseholdError ? error.message : "error"}); tried again`);
      return false;
    }
    await this.retire(source.id, key, raw);
    return true;
  }

  /** A line that never throws into a deletion. */
  private say(level: "info" | "warn", text: string): void {
    try { this.deps.log[level](text); } catch { /* the log's failure is never the deletion's */ }
  }
}
