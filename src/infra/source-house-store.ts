import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import type { Database } from "bun:sqlite";
import { openReadOnly } from "./history-store";
import type { OwnerMigrations } from "./migration-registry";

/*
 * Household's records for plugins' credential sources (G2, v4.1), an optional owner of its own, `source-host`: a
 * Household that does not know it leaves its tables alone, so a downgrade still opens the database. Core's own version
 * is never touched by it.
 * - Tracking (`source_houses`): which workspace names each source has (or may have) accounts in, bound to the plugin
 *   that keeps them (the storage owner) as well as the source's id, with a mutation revision: a random token replaced
 *   before every call that may change those accounts (an add, a replacement, a removal), so consent, an account's
 *   version and gateway bindings made before it name them no more. Written before the plugin's first possible write for
 *   a name (a write that fails refuses the call); cleared only after that same plugin listed no account there, whole and
 *   valid. A workspace is never deleted while a record of it stands (but by the owner's "keep them"), and a name with one
 *   is never created.
 * - Workspace revisions (`source_revisions`): per name, a random token replaced at every creation and deletion through
 *   Household, so a request bound to one never lands on a workspace made again under its name. A name never created or
 *   deleted through Household is at `INITIAL_REVISION` (nothing written for it). A bump whose edit was not written is
 *   taken back (`restore`, only while nothing replaced it since), so a refused edit moves nothing.
 * - Account revisions (`source_account_revisions`): per account incarnation, a pending token written before a call
 *   changes that very account (a removal) or as soon as an add names it, and a settled one once that call settled; none
 *   (`INITIAL_REVISION`) until then, and forgotten once the account is gone. What its version and its gateway bindings
 *   are made of: an account is served only at a settled revision, a sibling's change never touches it, and nothing
 *   published while a change was pending carries the settled one.
 */

export const SOURCE_HOST_OWNER = "source-host";

/**
 * The owner's steps: append only. Steps 2–5: the unreleased first table (with its queue of deletions) dropped, v4.1's
 * made (rewritten before release: a development build's database is not upgraded).
 */
export const SOURCE_HOST_MIGRATIONS: readonly string[] = [
  `CREATE TABLE source_houses (
    source TEXT NOT NULL, house TEXT NOT NULL,
    pending INTEGER NOT NULL DEFAULT 0 CHECK (pending IN (0, 1)), created_at INTEGER NOT NULL,
    PRIMARY KEY (source, house));`,
  "DROP TABLE source_houses",
  `CREATE TABLE source_houses (
    owner TEXT NOT NULL, source TEXT NOT NULL, house TEXT NOT NULL, created_at INTEGER NOT NULL, revision TEXT NOT NULL,
    PRIMARY KEY (owner, source, house))`,
  "CREATE TABLE source_revisions (house TEXT PRIMARY KEY, revision TEXT NOT NULL)",
  `CREATE TABLE source_account_revisions (
    owner TEXT NOT NULL, source TEXT NOT NULL, house TEXT NOT NULL, account TEXT NOT NULL, revision TEXT NOT NULL,
    PRIMARY KEY (owner, source, house, account))`,
];

export const sourceHostMigrations = (): OwnerMigrations => ({ owner: SOURCE_HOST_OWNER, migrations: SOURCE_HOST_MIGRATIONS });

/** A workspace name a source has (or may have) accounts in, the plugin that keeps them, and its mutation revision. */
export interface SourceTrack { owner: string; source: string; house: string; createdAt: number; revision: string }

export interface SourceHouseStore {
  /** Whether its tables are there at this Household's version (its migrations ran, and no newer Household's left them). */
  readable(): boolean;
  tracks(): SourceTrack[];
  /**
   * Plugin `owner`'s source `source` may have accounts in `house` from now on, and they are about to change: recorded
   * (its first time kept), its mutation revision replaced. Resolves to it.
   */
  track(owner: string, source: string, house: string, at: number): string;
  /** Plugin `owner` listed no account of `source` in `house`, whole and valid: its record goes. */
  untrack(owner: string, source: string, house: string): void;
  /** Workspace name `house`'s revision now (`INITIAL_REVISION` while it never had one). Writes nothing. */
  revision(house: string): string;
  /** Every name's revision that is not `INITIAL_REVISION`, at once. */
  revisions(): Map<string, string>;
  /** A new revision for `house`, never one it had: resolves to it. */
  bump(house: string): string;
  /** `house`'s revision back to `to` (`INITIAL_REVISION`: none), only while it is still `from` (a bump not written). */
  restore(house: string, from: string, to: string): void;
  /** Account `account`'s revision now (`INITIAL_REVISION` while it never had one). Writes nothing. */
  accountRevision(owner: string, source: string, house: string, account: string): string;
  /**
   * A new revision for the account, never one it had: `pending` (`PENDING_PREFIX`) while a change of it is under way
   * (written before the plugin's call: nothing is served for it until a settled one replaces it), else settled.
   */
  bumpAccount(owner: string, source: string, house: string, account: string, pending?: boolean): void;
  /** The account is gone: its revision forgotten (one added again later starts unsettled, inheriting nothing). */
  forgetAccount(owner: string, source: string, house: string, account: string): void;
  /** Every account whose revision is pending (`PENDING_PREFIX`): what activation reconciles, status says. */
  pendingAccounts(): { owner: string; source: string; house: string; account: string }[];
  /** The accounts of `owner`'s source `source` in `house` with a revision recorded (pending or settled). */
  recordedAccounts(owner: string, source: string, house: string): string[];
  /** Every account's revision now (pending or settled). */
  accountRevisions(): { owner: string; source: string; house: string; account: string; revision: string }[];
}

/** The revision of a name or an account Household never created, deleted, added or removed: never one a bump makes. */
export const INITIAL_REVISION = "0";

/** A revision: random, never reused. */
export const newRevision = (): string => randomBytes(12).toString("base64url");

/** What an account's revision starts with while a change of it is under way, or its settled one could not be written. */
export const PENDING_PREFIX = "pending:";

interface TrackRow { owner: string; source: string; house: string; created_at: number; revision: string }

/** The records in Household's database (owner `source-host`). */
export class SqliteSourceHouseStore implements SourceHouseStore {
  constructor(private readonly db: Database) {}

  readable(): boolean {
    try {
      const table = this.db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'owner_versions'").get();
      if (!table) return false;
      const version = this.db.query<{ version: number }, [string]>("SELECT version FROM owner_versions WHERE owner = ?").get(SOURCE_HOST_OWNER)?.version;
      if (version !== SOURCE_HOST_MIGRATIONS.length) return false;
      // Its tables as this Household made them (a development build's, at the same version, are not): read, never trusted.
      this.db.query("SELECT owner, source, house, created_at, revision FROM source_houses LIMIT 0").all();
      this.db.query("SELECT owner, source, house, account, revision FROM source_account_revisions LIMIT 0").all();
      this.db.query("SELECT house, revision FROM source_revisions LIMIT 0").all();
      return true;
    } catch { return false; }
  }

  tracks(): SourceTrack[] {
    return this.db.query<TrackRow, []>("SELECT owner, source, house, created_at, revision FROM source_houses ORDER BY house, source, owner").all()
      .map((row) => ({ owner: row.owner, source: row.source, house: row.house, createdAt: row.created_at, revision: row.revision }));
  }

  track(owner: string, source: string, house: string, at: number): string {
    const revision = newRevision();
    this.db.run("INSERT INTO source_houses (owner, source, house, created_at, revision) VALUES (?, ?, ?, ?, ?) ON CONFLICT (owner, source, house) DO UPDATE SET revision = excluded.revision", [owner, source, house, at, revision]);
    return revision;
  }

  untrack(owner: string, source: string, house: string): void {
    this.db.run("DELETE FROM source_houses WHERE owner = ? AND source = ? AND house = ?", [owner, source, house]);
  }

  revision(house: string): string {
    return this.db.query<{ revision: string }, [string]>("SELECT revision FROM source_revisions WHERE house = ?").get(house)?.revision ?? INITIAL_REVISION;
  }

  revisions(): Map<string, string> {
    return new Map(this.db.query<{ house: string; revision: string }, []>("SELECT house, revision FROM source_revisions").all().map((row) => [row.house, row.revision]));
  }

  bump(house: string): string {
    const revision = newRevision();
    this.db.run("INSERT INTO source_revisions (house, revision) VALUES (?, ?) ON CONFLICT (house) DO UPDATE SET revision = excluded.revision", [house, revision]);
    return revision;
  }

  restore(house: string, from: string, to: string): void {
    if (to === INITIAL_REVISION) this.db.run("DELETE FROM source_revisions WHERE house = ? AND revision = ?", [house, from]);
    else this.db.run("UPDATE source_revisions SET revision = ? WHERE house = ? AND revision = ?", [to, house, from]);
  }

  accountRevision(owner: string, source: string, house: string, account: string): string {
    return this.db.query<{ revision: string }, [string, string, string, string]>("SELECT revision FROM source_account_revisions WHERE owner = ? AND source = ? AND house = ? AND account = ?").get(owner, source, house, account)?.revision ?? INITIAL_REVISION;
  }

  bumpAccount(owner: string, source: string, house: string, account: string, pending = false): void {
    this.db.run("INSERT INTO source_account_revisions (owner, source, house, account, revision) VALUES (?, ?, ?, ?, ?) ON CONFLICT (owner, source, house, account) DO UPDATE SET revision = excluded.revision", [owner, source, house, account, `${pending ? PENDING_PREFIX : ""}${newRevision()}`]);
  }

  forgetAccount(owner: string, source: string, house: string, account: string): void {
    this.db.run("DELETE FROM source_account_revisions WHERE owner = ? AND source = ? AND house = ? AND account = ?", [owner, source, house, account]);
  }

  pendingAccounts(): { owner: string; source: string; house: string; account: string }[] {
    return this.db.query<{ owner: string; source: string; house: string; account: string }, [string]>("SELECT owner, source, house, account FROM source_account_revisions WHERE revision LIKE ? || '%' ORDER BY house, source, account").all(PENDING_PREFIX);
  }

  recordedAccounts(owner: string, source: string, house: string): string[] {
    return this.db.query<{ account: string }, [string, string, string]>("SELECT account FROM source_account_revisions WHERE owner = ? AND source = ? AND house = ? ORDER BY account").all(owner, source, house).map((row) => row.account);
  }

  accountRevisions(): { owner: string; source: string; house: string; account: string; revision: string }[] {
    return this.db.query<{ owner: string; source: string; house: string; account: string; revision: string }, []>("SELECT owner, source, house, account, revision FROM source_account_revisions").all();
  }
}

/** The same records held in memory (tests, and a Household with no database). */
export class MemorySourceHouseStore implements SourceHouseStore {
  private readonly rows = new Map<string, SourceTrack>();
  private readonly names = new Map<string, string>();
  readable(): boolean { return true; }
  tracks(): SourceTrack[] { return [...this.rows.values()].sort((a, b) => a.house.localeCompare(b.house) || a.source.localeCompare(b.source) || a.owner.localeCompare(b.owner)); }
  track(owner: string, source: string, house: string, at: number): string {
    const key = `${owner}\n${source}\n${house}`;
    const revision = newRevision();
    this.rows.set(key, { owner, source, house, createdAt: this.rows.get(key)?.createdAt ?? at, revision });
    return revision;
  }
  untrack(owner: string, source: string, house: string): void { this.rows.delete(`${owner}\n${source}\n${house}`); }
  revision(house: string): string { return this.names.get(house) ?? INITIAL_REVISION; }
  revisions(): Map<string, string> { return new Map(this.names); }
  bump(house: string): string { const revision = newRevision(); this.names.set(house, revision); return revision; }
  restore(house: string, from: string, to: string): void {
    if (this.names.get(house) !== from) return;
    if (to === INITIAL_REVISION) this.names.delete(house); else this.names.set(house, to);
  }
  private readonly accounts = new Map<string, string>();
  accountRevision(owner: string, source: string, house: string, account: string): string { return this.accounts.get(`${owner}\n${source}\n${house}\n${account}`) ?? INITIAL_REVISION; }
  bumpAccount(owner: string, source: string, house: string, account: string, pending = false): void { this.accounts.set(`${owner}\n${source}\n${house}\n${account}`, `${pending ? PENDING_PREFIX : ""}${newRevision()}`); }
  forgetAccount(owner: string, source: string, house: string, account: string): void { this.accounts.delete(`${owner}\n${source}\n${house}\n${account}`); }
  pendingAccounts(): { owner: string; source: string; house: string; account: string }[] {
    return [...this.accounts].filter(([, revision]) => revision.startsWith(PENDING_PREFIX)).map(([key]) => { const [owner, source, house, account] = key.split("\n") as [string, string, string, string]; return { owner, source, house, account }; });
  }
  recordedAccounts(owner: string, source: string, house: string): string[] {
    return [...this.accounts.keys()].filter((key) => key.startsWith(`${owner}\n${source}\n${house}\n`)).map((key) => key.split("\n")[3]!).sort();
  }
  accountRevisions(): { owner: string; source: string; house: string; account: string; revision: string }[] {
    return [...this.accounts].map(([key, revision]) => { const [owner, source, house, account] = key.split("\n") as [string, string, string, string]; return { owner, source, house, account, revision }; });
  }
}

/**
 * Which credential sources Household's records say may have accounts in workspace name `house`, read from the database at
 * `path` for what has no daemon to ask (the CLI, holding the daemon's lock): never created, migrated or written. Fails
 * closed: none only when that is certain (no database, nor any of its side files: nothing was ever recorded); anything
 * that can't be told is `unknown`, said why (side files with no database, a database that can't be opened or read, the
 * records' owner missing, older or newer than this build's, its tables not of this build's shape).
 */
export function recordedSources(path: string, house: string): { sources: string[] } | { unknown: string } {
  let there: boolean;
  try { there = lstatSync(path, { throwIfNoEntry: false }) !== undefined; } catch { return { unknown: "its database can't be looked up" }; }
  if (!there) {
    const left = ["-wal", "-shm", "-journal"].filter((suffix) => { try { return lstatSync(`${path}${suffix}`, { throwIfNoEntry: false }) !== undefined; } catch { return true; } });
    return left.length ? { unknown: `its database is gone but its ${left.join(", ")} ${left.length === 1 ? "is" : "are"} there` } : { sources: [] };
  }
  let db: Database;
  // Opened as the history process opens it (read-write, its queries only): a database in WAL mode is read with its log
  // on every platform, where `readonly` can't open one whose shared memory isn't there yet.
  try { db = openReadOnly(path); } catch { return { unknown: "its database can't be opened" }; }
  try {
    if (!db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'owner_versions'").get()) return { unknown: "its database has no records of their owners (a Household from before them, never started since)" };
    const version = db.query<{ version: number }, [string]>("SELECT version FROM owner_versions WHERE owner = ?").get(SOURCE_HOST_OWNER)?.version;
    if (version === undefined) return { unknown: "its database has no records of credential sources yet (Household was not started since they came)" };
    if (version > SOURCE_HOST_MIGRATIONS.length) return { unknown: "its database is a newer Household's" };
    if (version < SOURCE_HOST_MIGRATIONS.length) return { unknown: "its database's records of credential sources are an older Household's (Household was not started since)" };
    // Its tables as this build makes them, or nothing is concluded from them.
    if (!new SqliteSourceHouseStore(db).readable()) return { unknown: "its records of credential sources are not as this Household keeps them" };
    return { sources: db.query<{ source: string }, [string]>("SELECT DISTINCT source FROM source_houses WHERE house = ? ORDER BY source").all(house).map((row) => row.source) };
  } catch {
    return { unknown: "its database can't be read" };
  } finally { db.close(); }
}
