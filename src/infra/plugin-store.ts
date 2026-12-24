import type { Database } from "bun:sqlite";
import { HouseholdError } from "../core/errors";
import type { OwnerMigrations } from "./migration-registry";

/*
 * The local plugins' records (p3-design.md §9): an optional owner of its own, `plugin-host`, so an older Household
 * treats its tables as an unknown owner's and leaves them alone. A row is a plugin the owner added: its id, version,
 * digest and grants as they were approved. There is no folder column: a local plugin's code is only ever at
 * `<stateDir>/plugins/<id>/`, never where a row (a restored one, say) would point. Bundled plugins have no row.
 */

export const PLUGIN_HOST_OWNER = "plugin-host";

/** The owner's steps: append only. */
export const PLUGIN_HOST_MIGRATIONS: readonly string[] = [
  `CREATE TABLE plugins (id TEXT PRIMARY KEY, source TEXT NOT NULL CHECK (source IN ('local')), version TEXT NOT NULL,
    digest TEXT NOT NULL, grants TEXT NOT NULL, override INTEGER NOT NULL DEFAULT 0, added_at INTEGER NOT NULL, removed_at INTEGER);
  CREATE TABLE plugin_pending (id INTEGER PRIMARY KEY, plugin TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('bot-data')),
    house TEXT NOT NULL, pet TEXT NOT NULL, incarnation TEXT, archive TEXT, skip_archive INTEGER NOT NULL DEFAULT 0,
    skip_decided_by TEXT, skip_decided_at INTEGER, created_at INTEGER NOT NULL);`,
];

export const pluginHostMigrations = (): OwnerMigrations => ({ owner: PLUGIN_HOST_OWNER, migrations: PLUGIN_HOST_MIGRATIONS });

/** A local plugin as added: what the owner approved. */
export interface PluginRecord {
  id: string;
  version: string;
  digest: string;
  grants: string[];
  /** Added with `--override` over a bundled plugin of the same id. */
  override: boolean;
  addedAt: number;
  /** Its code removed (`house plugin remove`): the row and its data are kept, it is no longer installed. */
  removedAt?: number;
}

/** What the host reads and writes of the records. */
export interface PluginRecords {
  /** The installed ones (not removed), by id. */
  list(): PluginRecord[];
  get(id: string): PluginRecord | undefined;
  put(record: Omit<PluginRecord, "removedAt">): void;
  markRemoved(id: string, at: number): void;
}

interface Row { id: string; version: string; digest: string; grants: string; override: number; added_at: number; removed_at: number | null }

const recordOf = (row: Row): PluginRecord => {
  let grants: string[] = [];
  try { const parsed: unknown = JSON.parse(row.grants); if (Array.isArray(parsed)) grants = parsed.filter((each): each is string => typeof each === "string"); } catch { /* a row written by hand: no grants */ }
  return { id: row.id, version: row.version, digest: row.digest, grants, override: row.override === 1, addedAt: row.added_at, ...(row.removed_at === null ? {} : { removedAt: row.removed_at }) };
};

/** The records in `household.db`; refuses with the owner's words when the `plugin-host` tables could not be made. */
export class SqlitePluginRecords implements PluginRecords {
  constructor(private readonly db: Database) {}

  private ready(): void {
    const table = this.db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'plugins'").get();
    if (!table) throw new HouseholdError("the plugin records cannot be read (their tables are missing): local plugins are unknown until they can be");
  }

  list(): PluginRecord[] {
    this.ready();
    return this.db.query<Row, []>("SELECT * FROM plugins WHERE removed_at IS NULL ORDER BY id").all().map(recordOf);
  }

  get(id: string): PluginRecord | undefined {
    this.ready();
    const row = this.db.query<Row, [string]>("SELECT * FROM plugins WHERE id = ? AND removed_at IS NULL").get(id);
    return row ? recordOf(row) : undefined;
  }

  put(record: Omit<PluginRecord, "removedAt">): void {
    this.ready();
    this.db.run(
      "INSERT INTO plugins (id, source, version, digest, grants, override, added_at, removed_at) VALUES (?, 'local', ?, ?, ?, ?, ?, NULL) ON CONFLICT (id) DO UPDATE SET version = excluded.version, digest = excluded.digest, grants = excluded.grants, override = excluded.override, added_at = excluded.added_at, removed_at = NULL",
      [record.id, record.version, record.digest, JSON.stringify(record.grants), record.override ? 1 : 0, record.addedAt],
    );
  }

  markRemoved(id: string, at: number): void {
    this.ready();
    this.db.run("UPDATE plugins SET removed_at = ? WHERE id = ? AND removed_at IS NULL", [at, id]);
  }
}
