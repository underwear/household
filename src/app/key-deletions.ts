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
 *   refuses the removal. A crash before the file's write leaves the key there (its records are dropped at the next
 *   start); after it, the records are there for the next start to finish.
 * - **One removal, one identity.** A record carries its removal's id: a deletion deletes and retires a record only
 *   while it is still its own (a key removed, added back and removed again has two, never mixed up).
 * - **The writer stopped first.** The key's renewals are held (none starts; one whose VM boots closes unused); one
 *   under way is waited for, at most the lease cap, then ended (its VM closed); the deletion runs after it.
 * - **Decided under the source's lock.** The source deletes under its own lock for that key, asking inside it whether
 *   the record is still this removal's and whether household.yaml (read under its lock) has the key back as a sign-in
 *   of that source. A new sign-in of that name calls the deletion off under that same lock (`cancel`, the source's
 *   `claimed`), and so does a sign-in key written to household.yaml (under its lock). A key back as another kind (a
 *   pasted key) does not keep the old sign-in's data.
 * - A source on deletes through its own `forget`; one off has its declared per-key folder deleted by core. One that
 *   can do neither keeps its record. A deletion that fails keeps it, for the next start.
 */

/** A removed key's pending deletion in source `source`'s records (p6-design.md §4.11). */
export const deletionRecord = (source: string, key: string) => `${source}.delete.v1.${key}`;

/** A source whose sign-ins a removed key's deletion reaches. */
export interface DeletionSource {
  readonly id: string;
  /** Whether a key, as household.yaml has it, is a sign-in of this source: back as one, its data is kept. */
  names(key: Pick<AgentKey, "provider" | "value">): boolean;
  /** Whether it is on now: its own `forget` deletes then; off, core deletes `<root>/<key>/` itself. */
  on(): boolean;
  /** Holds the key's renewals for the deletion (`LiveCredentialSource.hold`). */
  hold?(key: string): RenewalHold;
  /** Deletes what it keeps for the key under its own lock, if `still` (asked inside it) says so; whether it did. */
  forget?(key: string, still: () => Promise<boolean>): Promise<boolean>;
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
}

/** What the owner is told when a removed key's sign-in is deleted after the renewal under way (p6-design.md §4.11). */
export const deletedAfterRenewal = (capMs: number = LEASE_CAP_MS) => `its sign-in is deleted once the renewal under way finishes (at most ${Math.ceil(capMs / 60_000)} min)`;

/** A pending deletion's record: its removal's id. */
interface Intent { id: string; at: number }

export class KeyDeletions {
  /** The deletions under way (waiting, or deleting): the stop waits for them. */
  private readonly running = new Set<Promise<void>>();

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
   * A new sign-in of key `key` in source `source` (its `claimed`, under its lock), or a sign-in key of that name written
   * to household.yaml (under its lock): the pending deletion of that name there is called off, whichever removal's.
   */
  cancel(source: string, key: string): void {
    try { this.deps.records.delete(deletionRecord(source, key)); }
    catch { this.say("warn", `key ${key}: its pending deletion in ${source} could not be called off`); }
  }

  /**
   * The deletions a stop or a crash left (each source's records): done now, in tasks of their own; a key back as a
   * sign-in of the source keeps it, its record goes. No renewal of a key absent from household.yaml runs at a start.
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
    for (const [key, of] of keys) this.track(this.run(key, of));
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
      for (const { source, id } of of) await this.deleteIn(key, source, id);
    } finally {
      for (const hold of holds) { try { hold.release(); } catch { /* released as far as it can be */ } }
    }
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

  /** Whether household.yaml (read under its lock) has key `key` back as a sign-in of `source`. */
  private async back(source: DeletionSource, key: string): Promise<boolean> {
    return (await this.deps.keys()).some((each) => each.name === key && source.names(each));
  }

  /**
   * Key `key`'s sign-in deleted in `source` for removal `id`, decided under the source's lock (still this removal's
   * record, the key not back as one of its sign-ins); then the record retired, if still its own. One that can't be
   * deleted (no way to, or a failure) keeps its record for the next start.
   */
  private async deleteIn(key: string, source: DeletionSource, id: string): Promise<void> {
    if (!this.ours(source.id, key, id)) return; // called off (a new sign-in), or another removal's now
    let back = false;
    const still = async () => {
      if (!this.ours(source.id, key, id)) return false;
      back = await this.back(source, key);
      return !back;
    };
    try {
      if (source.on()) {
        if (!source.forget) { this.say("warn", `key ${key}: its sign-in in ${source.id} can't be deleted while it is on; tried again at the next start`); return; }
        await source.forget(key, still);
      } else if (source.root !== undefined) {
        if (await still()) await removeKeyFolder(source.root, key);
      } else {
        this.say("warn", `key ${key}: its sign-in in ${source.id} can't be deleted while it is off; tried again at the next start`);
        return;
      }
    } catch (error) {
      // Core's own words only (a source's may quote its store).
      this.say("warn", `key ${key}: its sign-in in ${source.id} could not be deleted (${error instanceof HouseholdError ? error.message : "error"}); tried again at the next start`);
      return;
    }
    this.retire(source.id, key, id);
    if (back) this.say("info", `key ${key}: signed in again before its old sign-in was deleted; the new one is kept`);
  }

  /** A line that never throws into a deletion. */
  private say(level: "info" | "warn", text: string): void {
    try { this.deps.log[level](text); } catch { /* the log's failure is never the deletion's */ }
  }
}
