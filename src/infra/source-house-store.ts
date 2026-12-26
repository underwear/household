import type { Database } from "bun:sqlite";
import type { OwnerMigrations } from "./migration-registry";

/*
 * Household's records of which workspaces each plugin's credential source has accounts in (G2), so a removed workspace's
 * accounts (a GitHub App's private keys among them) are deleted through their plugin, at once while it runs, else as soon
 * as it runs again; until then a workspace of the same name never sees them (`pending`). An optional owner of its own,
 * `source-host`: a Household that does not know it leaves its table alone, so a downgrade still opens the database.
 * Core's own version is never touched by it.
 */

export const SOURCE_HOST_OWNER = "source-host";

/** The owner's steps: append only. */
export const SOURCE_HOST_MIGRATIONS: readonly string[] = [
  `CREATE TABLE source_houses (
    source TEXT NOT NULL, house TEXT NOT NULL,
    pending INTEGER NOT NULL DEFAULT 0 CHECK (pending IN (0, 1)), created_at INTEGER NOT NULL,
    PRIMARY KEY (source, house));`,
];

export const sourceHostMigrations = (): OwnerMigrations => ({ owner: SOURCE_HOST_OWNER, migrations: SOURCE_HOST_MIGRATIONS });

/** A workspace a source has (or had) accounts in; `pending`: the workspace was removed and they are still to be deleted. */
export interface SourceHouse { source: string; house: string; pending: boolean; createdAt: number }

export interface SourceHouseStore {
  /** Whether its table is there at this Household's version (its migration ran, and no newer Household's left it). */
  readable(): boolean;
  list(): SourceHouse[];
  /** Source `source` has accounts in `house` (kept as it is when known). */
  seen(source: string, house: string, at: number): void;
  /** `house` was removed: its accounts of `source` are still to be deleted, and never shown meanwhile. */
  markPending(source: string, house: string): void;
  /** Its accounts of `source` deleted: nothing is kept of it. */
  delete(source: string, house: string): void;
}

interface Row { source: string; house: string; pending: number; created_at: number }

/** The records in Household's database (owner `source-host`). */
export class SqliteSourceHouseStore implements SourceHouseStore {
  constructor(private readonly db: Database) {}

  readable(): boolean {
    const table = this.db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'owner_versions'").get();
    if (!table) return false;
    const version = this.db.query<{ version: number }, [string]>("SELECT version FROM owner_versions WHERE owner = ?").get(SOURCE_HOST_OWNER)?.version;
    return version === SOURCE_HOST_MIGRATIONS.length;
  }

  list(): SourceHouse[] {
    return this.db.query<Row, []>("SELECT source, house, pending, created_at FROM source_houses ORDER BY source, house").all()
      .map((row) => ({ source: row.source, house: row.house, pending: row.pending === 1, createdAt: row.created_at }));
  }

  seen(source: string, house: string, at: number): void {
    this.db.run("INSERT INTO source_houses (source, house, pending, created_at) VALUES (?, ?, 0, ?) ON CONFLICT (source, house) DO NOTHING", [source, house, at]);
  }

  markPending(source: string, house: string): void {
    this.db.run("UPDATE source_houses SET pending = 1 WHERE source = ? AND house = ?", [source, house]);
  }

  delete(source: string, house: string): void {
    this.db.run("DELETE FROM source_houses WHERE source = ? AND house = ?", [source, house]);
  }
}
