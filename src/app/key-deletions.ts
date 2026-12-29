import { randomUUID } from "node:crypto";
import type { RenewalHold } from "../core/credential-source";
import { HouseholdError } from "../core/errors";
import type { AgentKey } from "../core/keys";
import type { EditOptions } from "../infra/config-store";
import { removeKeyFolder } from "../infra/key-folders";
import { plainEntryKind } from "../infra/plain-folder";
import { NotFoundError } from "../infra/config-store";
import type { KeyListing, KeyValueStore } from "../infra/sqlite-store";

/*
 * A removed key's sign-in, deleted with it (p6-design.md §4.11, M8).
 * - **Intent with the edit.** A key that is a source's sign-in gets that source's record (`<source>.delete.v1.<key>`,
 *   beside `<source>.reminded.v1.<key>`: a removal id and a time, nothing of the key's value), written under the
 *   config's lock before household.yaml is (`beforeWrite`): a record that can't be written refuses the removal. A pasted
 *   key has no sign-in data: no record.
 * - **The name is not reused meanwhile.** While a record of a name exists, nothing may write sign-in data of that name
 *   or add it to household.yaml (`refusal`: a sign-in's start and save, the config's key adds). A source writes a
 *   sign-in's data and its key in one step under its own lock for the key, the lock its deletion takes: the deletion
 *   always deletes.
 * - **The renewal cut at once.** The key's renewals are held (none starts) and the one under way is ended at once
 *   (waiting for a VM, booting, or running: its tokens belong to a key being deleted); the deletion then takes the
 *   source's lock, which orders it after any save.
 * - **Recovery at a start.** A record whose name household.yaml still has as a sign-in of the same source was never
 *   committed (a crash before the file's write): dropped, the sign-in kept. Any other case (no key, a pasted key, a key
 *   of another source, added while Household was not running) is deleted. A record that can't be parsed is decided the
 *   same way, said once.
 * - Each source's deletion goes on its own; a record is retired only by its own task (one holding its exact text),
 *   once its deletion succeeded, a retirement that fails tried again on its own; a deletion that fails is tried again.
 *   A record that can't be read is never taken for gone.
 */

/** A removed key's pending deletion in source `source`'s records (p6-design.md §4.11). */
export const deletionRecord = (source: string, key: string) => `${source}.delete.v1.${key}`;

/** A source whose sign-ins a removed key's deletion reaches. */
export interface DeletionSource {
  readonly id: string;
  /** Whether a key, as household.yaml has it, is a sign-in of this source (`namesSource`). */
  names(key: Pick<AgentKey, "provider" | "value">): boolean;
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
  /**
   * The keys of household.yaml, read under its lock (never a read half way through an edit), from a read that can tell
   * a key is gone (`ConfigStore.conclusiveKeys`): one that can't (a missing, blank or unreachable file) throws, and is
   * tried again, never taken for "no keys".
   */
  keys(): Promise<readonly Pick<AgentKey, "name" | "provider" | "value">[]>;
  /** Fixed words: never a token. */
  log: { info(text: string): void; warn(text: string): void };
  /** A removal's identity (tests: their own). */
  newId?(): string;
  /** The waits before what failed is tried again in this run: doubling from `base`, at most `max` (ms). */
  retryMs?: { base: number; max: number };
  /**
   * Nothing is tried again in this run (a removal with Household stopped, `removeKeyStopped`): what fails is left, its
   * record kept for the next start's `resume`.
   */
  once?: boolean;
  /**
   * A pending removal decided from household.yaml (a start's record, a removal whose edit failed once its record was
   * written): `kept` (it never committed), `deleted` (its sign-in deleted). What held the name for it lets go then (M4).
   */
  decided?(key: string, outcome: "kept" | "deleted", source: string): void;
}

/** What a sign-in or a key of a name whose removed key's sign-in is still being deleted is told (p6-design.md §4.11). */
export const stillRemovingWords = (key: string) => `key '${key}' is still being removed: try again in a moment, or use another name`;

/** What one is told while the records can't be read: nothing is known to be removed, but it can't be checked. */
export const cantCheckRemovingWords = (key: string) => `whether key '${key}' is still being removed can't be checked right now: try again in a moment`;

/** A record as read: missing, there (its exact text), or not readable now (its store failing). */
type RecordRead = { state: "missing" } | { state: "there"; raw: string } | { state: "unreadable" };

/** A removal's part in one source: the source, and its record's exact text (what makes it this removal's). */
interface Part { source: DeletionSource; raw: string }

/** A removed key's sign-in still being deleted in this run, as `house status`, `house doctor` and the Keys page say it. */
export interface SigninDeletion { key: string; source: string; why: string }

/** How `house status`, `house doctor` and `house key rm` say a removed key's sign-in still being deleted. */
export const signinDeletionLine = ({ key, source, why }: SigninDeletion): string => `key ${key}: its sign-in (${source}) is still being deleted: ${why}`;

/** Why a deletion under way is not done yet before anything failed. */
const UNDER_WAY_WORDS = "being deleted now";

export class KeyDeletions {
  /** The deletions under way (deleting, or waiting to try again): the stop waits for them. */
  private readonly running = new Set<Promise<void>>();
  /** Household stopping: nothing is tried again in this run (the next start does). */
  private stopped = false;
  private readonly stopping = new AbortController();
  /** By source and key: the deletions of this run not done yet, and why (core's own words: never a source's). */
  private readonly unfinished = new Map<string, SigninDeletion>();

  constructor(private readonly deps: KeyDeletionsDeps) {}

  /** The removed keys' sign-ins still being deleted in this run, one each (key, source, why), by key. */
  deleting(): SigninDeletion[] {
    return [...this.unfinished.values()].map((each) => ({ ...each })).sort((a, b) => a.key.localeCompare(b.key) || a.source.localeCompare(b.source));
  }

  /** Part `source`/`key`'s deletion is not done, for `why` (none: under way). */
  private note(source: string, key: string, why: string = UNDER_WAY_WORDS): void {
    this.unfinished.set(`${source}\u0000${key}`, { key, source, why });
  }

  /**
   * Removes key `key` through `edit` (the config store's removal, given `options` to pass on). A source's sign-in gets
   * its record written under the config's lock before the file is (one that can't be written refuses the removal); then
   * its renewal is cut and its data deleted in a task of its own (never awaited here: `done`).
   */
  async remove<T>(key: string, edit: (options: EditOptions) => Promise<T>): Promise<{ value: T; done: Promise<void>; signin: boolean }> {
    const sources = this.deps.sources();
    const raw = JSON.stringify({ id: this.deps.newId?.() ?? randomUUID(), at: Date.now() });
    let owner: DeletionSource | undefined;
    /** Its record written (`beforeWrite` ran and the record is there): only then is anything pending. */
    let recorded = false;
    let value: T;
    try {
      value = await edit({
        // The key as the edit finds it (under the lock): whose sign-in it is, if any.
        precondition: (household) => {
          const found = household.keys.find((each) => each.name === key);
          owner = found ? sources.find((source) => source.names(found)) : undefined;
          return undefined;
        },
        beforeWrite: () => { if (owner) { this.deps.records.set(deletionRecord(owner.id, key), raw); recorded = true; } },
      });
    } catch (error) {
      // Refused, or not written: the key is still there with its sign-in, so nothing is pending (its record goes). Should
      // it be gone after all (a failure after the file's write), its deletion goes on. Decided as a start decides it
      // (`resumed`), from household.yaml read again, that read tried again while it fails: never retired unread.
      // A refusal before the write (in use by bots, say) wrote no record: nothing is pending, nothing waits.
      const source = owner;
      if (source && recorded) this.track(this.afterFailedEdit(key, { source, raw }));
      throw error;
    }
    if (!owner) return { value, done: Promise.resolve(), signin: false };
    const done = this.track(this.run(key, [{ source: owner, raw }]));
    return { value, done, signin: true };
  }

  /**
   * The sign-in data of key `key`, a name household.yaml no longer has, deleted from the sources whose folder holds some
   * (`holding`): each source's record written first (a start finishes it if this run doesn't), then deleted in a task of
   * its own (p68-design.md §3.8: `house key rm` of an absent name with data).
   */
  removeData(key: string, holding: readonly string[]): { done: Promise<void> } {
    const parts = this.deps.sources().filter((source) => holding.includes(source.id)).map((source) => {
      const raw = JSON.stringify({ id: this.deps.newId?.() ?? randomUUID(), at: Date.now() });
      this.deps.records.set(deletionRecord(source.id, key), raw);
      return { source, raw };
    });
    return { done: parts.length ? this.track(this.run(key, parts)) : Promise.resolve() };
  }

  /** The sources whose folder holds sign-in data of key `key` (its folder there, whatever it is). */
  async holding(key: string): Promise<string[]> {
    const found: string[] = [];
    for (const source of this.deps.sources()) {
      if (source.root === undefined) continue;
      try { if ((await plainEntryKind(source.root, [key], `key '${key}'s sign-in`)) !== "absent") found.push(source.id); } catch { found.push(source.id); }
    }
    return found;
  }

  /**
   * Why nothing of key `key` may be written now: a removed key of that name whose sign-in is still being deleted (a
   * record of it in any source), or the records can't be read now. Asked under the config's lock as a key is added, and
   * by the sources under their own.
   */
  refusal(key: string): string | undefined {
    let unreadable = false;
    for (const source of this.deps.sources()) {
      const read = this.read(deletionRecord(source.id, key));
      if (read.state === "there") return stillRemovingWords(key);
      if (read.state === "unreadable") unreadable = true;
    }
    return unreadable ? cantCheckRemovingWords(key) : undefined;
  }

  /** Household stops: what waits to be tried again waits no more (its records stay for the next start). */
  stop(): void {
    this.stopped = true;
    this.stopping.abort();
  }

  /** The deletions a stop or a crash left (each source's records): taken up in a task of its own (`resumeAll`). */
  resume(): void { this.track(this.resumeAll()); }

  /**
   * Each source's records listed and each record read and decided on its own (`resumed`), what can't be read tried
   * again (the waits doubling): one failing never holds back another's deletion. No renewal of a removed key runs at a
   * start.
   */
  private async resumeAll(): Promise<void> {
    await Promise.all(this.deps.sources().map(async (source) => {
      const prefix = deletionRecord(source.id, "");
      const records = await this.retrying(() => this.deps.records.keysWithPrefix(prefix), `the pending sign-in deletions of ${source.id} could not be read`);
      if (records === undefined) return;
      await Promise.all(records.map(async (record) => {
        const read = await this.retrying(() => {
          const now = this.read(record);
          if (now.state === "unreadable") throw new Error("unreadable");
          return now;
        }, `a pending sign-in deletion of ${source.id} could not be read`);
        if (read?.state === "there") await this.resumed(record.slice(prefix.length), { source, raw: read.raw });
      }));
    }));
  }

  /**
   * A deletion a stop or a crash left, in one source: dropped (its sign-in kept) where household.yaml still has the key
   * as a sign-in of that source (its removal never written); else deleted (no key, a pasted one, another source's).
   */
  private async resumed(key: string, part: Part): Promise<void> {
    const keys = await this.retrying(() => this.deps.keys(), `household.yaml could not be read to finish deleting key ${key}'s sign-in`);
    if (keys === undefined) return;
    const present = keys.find((each) => each.name === key);
    const kept = present !== undefined && part.source.names(present);
    if (!this.parses(part.raw)) this.say("info", `key ${key}: a pending deletion of its sign-in in ${part.source.id} could not be read; ${kept ? "the key is there as that sign-in: kept" : "it is deleted"}`);
    if (kept) await this.retire(part.source.id, key, part.raw);
    else await this.run(key, [part]);
    try { this.deps.decided?.(key, kept ? "kept" : "deleted", part.source.id); } catch { /* its listener's failure is never the deletion's */ }
  }

  /**
   * A removal whose edit failed once its record was written: the key's renewals held while it waits (it may be gone, its
   * tokens a removed key's), then decided as a start decides it (`resumed`), the hold let go after.
   */
  private async afterFailedEdit(key: string, part: Part): Promise<void> {
    let hold: RenewalHold | undefined;
    try { if (part.source.on()) hold = part.source.hold?.(key); } catch { hold = undefined; }
    try { await this.resumed(key, part); } finally {
      try { hold?.release(); } catch { /* released as far as it can be */ }
    }
  }

  /** The sources whose record of key `key`'s removal is there now (or can't be read: counted, never taken for none). */
  pendingSources(key: string): string[] {
    return this.deps.sources().filter((source) => this.read(deletionRecord(source.id, key)).state !== "missing").map((source) => source.id);
  }

  /**
   * Whether key `key`'s removal is still pending in some source: its record there, or unreadable (a removal with
   * Household stopped says the next start finishes it).
   */
  stillPending(key: string): boolean {
    return this.deps.sources().some((source) => this.read(deletionRecord(source.id, key)).state !== "missing");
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

  /** Whether a record's text reads as a removal (an id and a time): one that doesn't is still decided, said. */
  private parses(raw: string): boolean {
    try {
      const parsed: unknown = JSON.parse(raw);
      return !!parsed && typeof parsed === "object" && typeof (parsed as { id?: unknown }).id === "string";
    } catch { return false; }
  }

  /** `fn`'s outcome, tried again (the waits doubling, `what` said once) while it throws; none once Household stops. */
  private async retrying<T>(fn: () => T | Promise<T>, what: string): Promise<T | undefined> {
    let wait = this.deps.retryMs?.base ?? 1000;
    let said = false;
    for (;;) {
      try { return await fn(); } catch {
        if (this.deps.once) { this.say("warn", `${what}; the next start of Household tries it again`); return undefined; }
        if (!said) { this.say("warn", `${what}; tried again`); said = true; }
        if (this.stopped) return undefined;
        await this.pause(wait);
        // Woken by the stop: nothing more is dispatched in this run (the next start takes it up).
        if (this.stopped) return undefined;
        wait = Math.min(wait * 2, this.deps.retryMs?.max ?? 60_000);
      }
    }
  }

  /**
   * Source `source`'s record of key `key` retired once it is no longer this removal's work (its text `raw`): deleted
   * if it still is, left if another's or gone; one that can't be read or deleted now is tried again (said once).
   * Resolves `true` once that is confirmed (undefined: Household stopped first). `deleted`: its sign-in was deleted, so
   * while the record can't be cleared that is what `deleting` says; a record retired with its sign-in kept (a start's
   * decision) says nothing there.
   */
  private async retire(source: string, key: string, raw: string, deleted = false): Promise<true | undefined> {
    return this.retrying(() => {
      const now = this.read(deletionRecord(source, key));
      if (now.state === "unreadable") {
        if (deleted) this.note(source, key, "deleted, but its record of the deletion can't be read or cleared now: tried again");
        throw new Error("unreadable");
      }
      if (now.state === "there" && now.raw === raw) this.deps.records.delete(deletionRecord(source, key));
      return true as const;
    }, `key ${key}: its pending deletion in ${source} could not be retired; its name stays refused until it is`);
  }

  /**
   * Key `key`'s deletion in each source, each on its own: its renewals held and the one under way ended at once, its
   * data deleted under its lock (tried again while that fails), then its record retired (tried again on its own).
   */
  private async run(key: string, of: readonly Part[]): Promise<void> {
    await Promise.all(of.map(async (part) => {
      const id = `${part.source.id}\u0000${key}`;
      this.note(part.source.id, key);
      /** Over, by what each step confirmed (never one more read): deleted and retired, or no longer this removal's. */
      let over = false;
      let hold: RenewalHold | undefined;
      try { if (part.source.on()) hold = part.source.hold?.(key); } catch { hold = undefined; }
      try {
        try { hold?.abort(); } catch { /* its lock still orders the deletion */ }
        const done = await this.retrying(async () => {
          const outcome = await this.deleteIn(key, part);
          if (outcome === "again") throw new Error("again");
          return outcome;
        }, `key ${key}: its sign-in in ${part.source.id} could not be deleted`);
        if (done === "gone") over = true;
        else if (done === "deleted") over = (await this.retire(part.source.id, key, part.raw, true)) === true;
      } finally {
        try { hold?.release(); } catch { /* released as far as it can be */ }
        // Done once confirmed; else it stays said, with why (a stop before anything failed: the next start finishes it).
        if (over) this.unfinished.delete(id);
        else if (this.unfinished.get(id)?.why === UNDER_WAY_WORDS) this.note(part.source.id, key, "not deleted yet: the next start of Household finishes it");
      }
    }));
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

  /**
   * Key `key`'s sign-in deleted in `part`'s source (always: nothing writes that name meanwhile). `deleted`; `again` when
   * it must be tried again (its record can't be read, the deletion failed); `gone` when it is no longer this removal's
   * (another's, or gone); `left` when it can't be deleted at all (its record kept for the next start).
   */
  private async deleteIn(key: string, { source, raw }: Part): Promise<"deleted" | "again" | "gone" | "left"> {
    const now = this.read(deletionRecord(source.id, key));
    if (now.state === "unreadable") { this.note(source.id, key, "its record of the deletion can't be read now: tried again"); return "again"; }
    if (now.state === "missing" || now.raw !== raw) return "gone";
    try {
      if (source.on()) {
        if (!source.forget) { this.say("warn", `key ${key}: its sign-in in ${source.id} can't be deleted while it is on; tried again at the next start`); this.note(source.id, key, "can't be deleted while its source is on: the next start of Household tries again"); return "left"; }
        await source.forget(key);
      } else if (source.root !== undefined) {
        await removeKeyFolder(source.root, key);
      } else {
        this.say("warn", `key ${key}: its sign-in in ${source.id} can't be deleted while it is off; tried again at the next start`);
        this.note(source.id, key, "can't be deleted while its source is off: the next start of Household tries again");
        return "left";
      }
    } catch (error) {
      // Core's own words only (a source's may quote its store).
      if (error instanceof HouseholdError) this.say("warn", `key ${key}: its sign-in in ${source.id} could not be deleted (${error.message})`);
      this.note(source.id, key, error instanceof HouseholdError ? `could not be deleted (${error.message}): tried again` : "could not be deleted: tried again");
      return "again";
    }
    return "deleted";
  }

  /** A line that never throws into a deletion. */
  private say(level: "info" | "warn", text: string): void {
    try { this.deps.log[level](text); } catch { /* the log's failure is never the deletion's */ }
  }
}

/**
 * `house key rm <key>` with Household stopped (its instance lock held by the caller), as the daemon removes one: the
 * key's record written under the config's lock before household.yaml is (`KeyDeletions.remove`), then its sign-in's
 * folder deleted here by core's checked rules, then the record retired, each tried once. Whatever is left (a folder that
 * can't be deleted now, a record that can't be retired) keeps its record: the next start of Household finishes it
 * (`resume`). Adds of the name are not refused meanwhile (nothing runs to refuse them; the start's decision covers it).
 * Resolves to whether its sign-in's deletion is still pending.
 */
export async function removeKeyStopped(deps: {
  config: { removeKey(name: string, options: EditOptions): Promise<unknown>; conclusiveKeys(): Promise<readonly Pick<AgentKey, "name" | "provider" | "value">[]> };
  records: KeyValueStore & Pick<KeyListing, "keysWithPrefix">;
  sources: readonly DeletionSource[];
  log: { info(text: string): void; warn(text: string): void };
}, key: string): Promise<{ pending: boolean }> {
  const deletions = new KeyDeletions({ records: deps.records, sources: () => deps.sources, keys: () => deps.config.conclusiveKeys(), log: deps.log, once: true });
  let signin = false;
  try {
    let removal: { done: Promise<void>; signin: boolean };
    try {
      removal = await deletions.remove(key, (options) => deps.config.removeKey(key, options));
    } catch (error) {
      // A name household.yaml has not (any more) whose sign-in data is still in a store's folder: that folder alone is
      // recorded and deleted (a second removal after an earlier one stopped half way, say).
      const holding = error instanceof NotFoundError && !(await deps.config.conclusiveKeys()).some((each) => each.name === key) ? await deletions.holding(key) : [];
      if (!holding.length) throw error;
      removal = { ...deletions.removeData(key, holding), signin: true };
    }
    signin = removal.signin;
    await removal.done;
  } finally {
    // A failed edit's decision too (each step tried once): over before this returns or throws.
    await deletions.settled(Date.now() + 30_000);
    deletions.stop();
  }
  // A pasted key has no sign-in: nothing pending, whatever the records say.
  if (!signin) return { pending: false };
  let pending: boolean;
  try { pending = deletions.stillPending(key); } catch { pending = true; }
  return { pending };
}
