import { HouseholdError } from "../core/errors";
import { LEASE_CAP_MS } from "../core/stop-bounds";
import { removeKeyFolder } from "../infra/key-folders";
import type { KeyListing, KeyValueStore } from "../infra/sqlite-store";

/*
 * A removed key's sign-in, deleted after any renewal of it (p6-design.md §4.11, M8). The key leaves household.yaml
 * under the config's lock and the reload hands it to no source, so no new renewal starts for it; one already under way
 * may still write its rotated tokens. So the deletion waits for that renewal, outside the reload queue and the config's
 * lock, at most the lease cap, and only then deletes: a late write can never bring a removed key's tokens back.
 * - Before it waits, a record per source (`<source>.delete.v1.<key>`, beside `<source>.reminded.v1.<key>`) says it is
 *   pending: the stop waits for the deletions after its lease wait, and one a crash left is done at the next start, if
 *   the key is still absent from household.yaml; then its record goes.
 * - A source on deletes through its own `forget`; one off, core deletes its declared per-key folder itself
 *   (`<folder>/<key>/`, the name checked, no link followed).
 * - A key added back meanwhile keeps its new sign-in: nothing is deleted, the record goes.
 */

/** A removed key's pending deletion in source `source`'s records (p6-design.md §4.11). */
export const deletionRecord = (source: string, key: string) => `${source}.delete.v1.${key}`;

/** A source whose sign-ins a removed key's deletion reaches. */
export interface DeletionSource {
  readonly id: string;
  /** Whether it is on now: its own `forget` deletes then; off, core deletes `<root>/<key>/` itself. */
  on(): boolean;
  /** Deletes what it keeps for a removed key (after any renewal of it), refusing a name that is no key's. */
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
  /** Whether key `key` is in household.yaml now (added back since): its sign-in then is a new one, never deleted. */
  present(key: string): Promise<boolean>;
  /** Fixed words: never a token. */
  log: { info(text: string): void; warn(text: string): void };
  /** The longest a deletion waits for a renewal (the lease cap, 3 min). */
  capMs?: number;
}

/** What the owner is told when a removed key's sign-in is deleted after the renewal under way (p6-design.md §4.11). */
export const deletedAfterRenewal = (capMs: number = LEASE_CAP_MS) => `its sign-in is deleted once the renewal under way finishes (at most ${Math.ceil(capMs / 60_000)} min)`;

export class KeyDeletions {
  /** The deletions under way (waiting, or deleting): the stop waits for them. */
  private readonly running = new Set<Promise<void>>();

  constructor(private readonly deps: KeyDeletionsDeps) {}

  private get capMs(): number { return this.deps.capMs ?? LEASE_CAP_MS; }

  /**
   * Key `key`, just removed from household.yaml: its pending records written, then its sign-in deleted in a task of its
   * own (never awaited by the caller), after the renewal of it under way, if any (at most the cap). `renewing`: whether
   * one was under way (the owner is told the deletion finishes after it); `done`: when the deletion is over.
   */
  remove(key: string): { renewing: boolean; done: Promise<void> } {
    const sources = this.deps.sources();
    const renewing = this.deps.renewing(key);
    for (const source of sources) {
      try { this.deps.records.set(deletionRecord(source.id, key), String(Date.now())); }
      catch { this.say("warn", `key ${key}: its pending deletion could not be recorded; if Household stops before it is done, its sign-in stays`); }
    }
    const done = this.track((async () => {
      if (renewing) await this.waitQuiet(key);
      await this.deleteNow(key, sources);
    })());
    return { renewing, done };
  }

  /**
   * The deletions a stop or a crash left (each source's records): done now, in tasks of their own, for each key still
   * absent from household.yaml; a key added back keeps its sign-in, its record goes. No renewal of an absent key can be
   * under way at a start (no source is told to keep it).
   */
  resume(): void {
    const keys = new Map<string, DeletionSource[]>();
    for (const source of this.deps.sources()) {
      const prefix = deletionRecord(source.id, "");
      let records: string[] = [];
      try { records = this.deps.records.keysWithPrefix(prefix); } catch { this.say("warn", `the pending sign-in deletions of ${source.id} could not be read; tried again at the next start`); }
      for (const record of records) {
        const key = record.slice(prefix.length);
        keys.set(key, [...(keys.get(key) ?? []), source]);
      }
    }
    for (const [key, sources] of keys) this.track(this.deleteNow(key, sources));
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

  /** Until no renewal of `key` is under way, at most the cap: said when the cap cut it short. */
  private async waitQuiet(key: string): Promise<void> {
    const cap = new AbortController();
    const timer = setTimeout(() => cap.abort(), this.capMs);
    timer.unref?.();
    try { await this.deps.quiet(key, cap.signal); }
    catch { /* waited as far as it could be */ }
    finally { clearTimeout(timer); }
    if (cap.signal.aborted) this.say("warn", `key ${key}: its renewal did not finish within ${Math.ceil(this.capMs / 60_000)} min; its sign-in is deleted now`);
  }

  /** Key `key`'s sign-in deleted in each of `sources`, then its record there gone; one that fails stays for the next start. */
  private async deleteNow(key: string, sources: readonly DeletionSource[]): Promise<void> {
    let back: boolean;
    try { back = await this.deps.present(key); } catch {
      this.say("warn", `key ${key}: household.yaml could not be read to delete its sign-in; tried again at the next start`);
      return;
    }
    for (const source of sources) {
      try {
        if (!back) {
          if (source.on()) await source.forget?.(key);
          else if (source.root !== undefined) await removeKeyFolder(source.root, key);
        }
        this.deps.records.delete(deletionRecord(source.id, key));
      } catch (error) {
        // Core's own words only (a source's may quote its store).
        this.say("warn", `key ${key}: its sign-in in ${source.id} could not be deleted (${error instanceof HouseholdError ? error.message : "error"}); tried again at the next start`);
      }
    }
    if (back) this.say("info", `key ${key}: added again before its old sign-in was deleted; the new one is kept`);
  }

  /** A line that never throws into a deletion. */
  private say(level: "info" | "warn", text: string): void {
    try { this.deps.log[level](text); } catch { /* the log's failure is never the deletion's */ }
  }
}
