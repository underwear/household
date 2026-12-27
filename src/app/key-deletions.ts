import { randomUUID } from "node:crypto";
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
 *   is written under the config's lock, before household.yaml is (`beforeWrite`): a record that can't be written
 *   refuses the removal. So a crash leaves either the key (the removal never written: the next start drops the records)
 *   or the records (the next start deletes).
 * - **The name is not reused meanwhile.** While a record of a name exists, nothing may write sign-in data of that name
 *   or add it to household.yaml (`refusal`: a sign-in's start and save, the config's key edits). A source writes a
 *   sign-in's data and its key in one step under its own lock for the key, the lock its deletion takes: the deletion
 *   always deletes, never deciding whether a key came back.
 * - **One removal, one identity.** A record carries its removal's id and is retired only by its own task, once its
 *   deletion has succeeded.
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
  keys(): Promise<readonly Pick<AgentKey, "name">[]>;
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

/** A pending deletion's record: its removal's id. */
interface Intent { id: string; at: number }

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
   * of this removal written under the config's lock before the file is, refusing the removal if one can't be. Then its
   * sign-in is deleted in a task of its own (never awaited here), after the renewal of it under way, if any.
   * `renewing`: whether one was (the owner is told the deletion finishes after it); `done`: once the deletion is over.
   */
  async remove<T>(key: string, edit: (options: EditOptions) => Promise<T>): Promise<{ value: T; renewing: boolean; done: Promise<void> }> {
    const sources = this.deps.sources();
    const intent: Intent = { id: this.deps.newId?.() ?? randomUUID(), at: Date.now() };
    let value: T;
    try {
      value = await edit({ beforeWrite: () => { for (const source of sources) this.deps.records.set(deletionRecord(source.id, key), JSON.stringify(intent)); } });
    } catch (error) {
      // Refused, or not written: the key is still there, so nothing is pending. Should it be gone after all (a failure
      // after the file's write), its deletion goes on.
      let gone = false;
      try { gone = !(await this.deps.keys()).some((each) => each.name === key); } catch { gone = false; }
      if (gone) this.track(this.run(key, sources.map((source) => ({ source, id: intent.id }))));
      else for (const source of sources) this.retire(source.id, key, intent.id);
      throw error;
    }
    const holds = this.holdAll(key, sources);
    // Asked once the renewals are held: one that started meanwhile is waited for as well.
    const renewing = this.deps.renewing(key);
    const done = this.track(this.run(key, sources.map((source) => ({ source, id: intent.id })), holds, renewing));
    return { value, renewing, done };
  }

  /**
   * Why nothing of key `key` may be written now: a removed key of that name whose sign-in is still being deleted (a
   * record of it in any source). Asked under the config's lock as a key is added, and by the sources under their own.
   */
  refusal(key: string): string | undefined {
    for (const source of this.deps.sources()) {
      try { if (this.deps.records.get(deletionRecord(source.id, key)) !== undefined) return stillRemovingWords(key); }
      catch { return stillRemovingWords(key); } // can't tell: never risk writing into a deletion
    }
    return undefined;
  }

  /** Household stops: what waits to be tried again waits no more (its records stay for the next start). */
  stop(): void {
    this.stopped = true;
    this.stopping.abort();
  }

  /**
   * The deletions a stop or a crash left (each source's records): done now, in tasks of their own, for each key absent
   * from household.yaml. A key still there was never removed (a crash before the file was written; nothing adds a name
   * while its records exist): its records go, its sign-in stays. No renewal of an absent key runs at a start.
   */
  resume(): void {
    const keys = new Map<string, { source: DeletionSource; id: string }[]>();
    for (const source of this.deps.sources()) {
      const prefix = deletionRecord(source.id, "");
      let records: string[] = [];
      try { records = this.deps.records.keysWithPrefix(prefix); } catch { this.say("warn", `the pending sign-in deletions of ${source.id} could not be read; tried again at the next start`); }
      for (const record of records) {
        const id = this.idOf(record);
        if (id === undefined) continue;
        const key = record.slice(prefix.length);
        keys.set(key, [...(keys.get(key) ?? []), { source, id }]);
      }
    }
    for (const [key, of] of keys) this.track(this.resumed(key, of));
  }

  /** A deletion a stop or a crash left: done unless household.yaml (read under its lock) still has the key. */
  private async resumed(key: string, of: readonly { source: DeletionSource; id: string }[]): Promise<void> {
    let present: boolean;
    try { present = (await this.deps.keys()).some((each) => each.name === key); } catch {
      this.say("warn", `key ${key}: household.yaml could not be read to finish deleting its sign-in; tried again at the next start`);
      return;
    }
    if (present) { for (const { source, id } of of) this.retire(source.id, key, id); return; }
    await this.run(key, of);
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

  /** The removal id record `record` holds, if it is one (a record that can't be read: none). */
  private idOf(record: string): string | undefined {
    let raw: string | undefined;
    try { raw = this.deps.records.get(record); } catch { return undefined; }
    if (raw === undefined) return undefined;
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === "object" && typeof (parsed as { id?: unknown }).id === "string" ? (parsed as Intent).id : undefined;
    } catch { return undefined; }
  }

  /** Whether source `source`'s record of key `key` is still removal `id`'s. */
  private ours(source: string, key: string, id: string): boolean { return this.idOf(deletionRecord(source, key)) === id; }

  /** Retires source `source`'s record of key `key` if it is still removal `id`'s (never a later removal's). */
  private retire(source: string, key: string, id: string): void {
    if (!this.ours(source, key, id)) return;
    try { this.deps.records.delete(deletionRecord(source, key)); } catch { /* kept: the next start retires it */ }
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
   * Key `key`'s deletion in each source (each with its removal's id): after the renewal under way (held; at most the
   * cap, then ended), then in each source under its lock; the holds let go at the end.
   */
  private async run(key: string, of: readonly { source: DeletionSource; id: string }[], holds: RenewalHold[] = this.holdAll(key, of.map(({ source }) => source)), renewing = this.deps.renewing(key)): Promise<void> {
    try {
      if (renewing || this.deps.renewing(key)) {
        const cut = await this.waitQuiet(key);
        if (cut) for (const hold of holds) { try { hold.abort(); } catch { /* its lock still orders the deletion */ } }
      }
      let left = [...of];
      let wait = this.deps.retryMs?.base ?? 1000;
      for (;;) {
        const failed: typeof left = [];
        for (const each of left) if (!(await this.deleteIn(key, each.source, each.id))) failed.push(each);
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
   * Key `key`'s sign-in deleted in `source` for removal `id` (always: nothing writes that name meanwhile), then its
   * record retired if still its own. Whether it is done; one that can't be deleted (no way to, a failure) keeps its record.
   */
  private async deleteIn(key: string, source: DeletionSource, id: string): Promise<boolean> {
    if (!this.ours(source.id, key, id)) return true; // another removal's now: nothing of this one's left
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
    this.retire(source.id, key, id);
    return true;
  }

  /** A line that never throws into a deletion. */
  private say(level: "info" | "warn", text: string): void {
    try { this.deps.log[level](text); } catch { /* the log's failure is never the deletion's */ }
  }
}
