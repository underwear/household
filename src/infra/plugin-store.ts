import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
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
  // Whether the plugin keeps bots' data (its manifest's provides.botData as added): known without reading its code, so
  // a deleted bot's data it keeps is left pending for it even when its copy is missing, changed or removed. NULL: added
  // before this was recorded.
  `ALTER TABLE plugins ADD COLUMN bot_data INTEGER;`,
  // The plugin's code gave no way to clear these rows (no botData) the last time it tried: after a restart, a plugin that
  // is off offers its owner the way out (forgetting them) at once.
  `ALTER TABLE plugin_pending ADD COLUMN no_hook INTEGER NOT NULL DEFAULT 0;`,
  // Turn targets (p5-design.md §3.4, §5.2): which bot a plugin's scheduled turns are for, issued by core
  // (infra/turn-targets.ts). One row per plugin, bot and incarnation; a bot's deletion removes its rows, and the host's
  // start sweeps those of incarnations no longer live.
  `CREATE TABLE turn_targets (id TEXT PRIMARY KEY, plugin TEXT NOT NULL, house TEXT NOT NULL, bot TEXT NOT NULL,
    incarnation TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE INDEX turn_targets_bot ON turn_targets (house, bot);
  CREATE UNIQUE INDEX turn_targets_one ON turn_targets (plugin, house, bot, incarnation);`,
  // What the agents did with scheduled turns while no one listened for their origin (its plugin off, failed, not on
  // yet; the P5.4 review's H3): kept, bounded and cut as a TurnEvent carries them, until the plugin is next on, which is
  // told them before its turns.afterDrain (infra/scheduled-turns.ts `replay`); a bot's deletion removes its messages'.
  `CREATE TABLE turn_events_kept (id INTEGER PRIMARY KEY, origin TEXT NOT NULL, message INTEGER NOT NULL, kind TEXT NOT NULL,
    text TEXT, at TEXT NOT NULL);
  CREATE INDEX turn_events_kept_origin ON turn_events_kept (origin, id);`,
];

export const pluginHostMigrations = (): OwnerMigrations => ({ owner: PLUGIN_HOST_OWNER, migrations: PLUGIN_HOST_MIGRATIONS });

/**
 * Whether the database at `path` has a local plugin `id` installed that was not added in place of a bundled one (its
 * override flag decoded as the host decodes it: only 1 is one), read read-only for what has no daemon to ask: never
 * migrated, never written. None installed only when that is known: no database there, nor any of its side files (looked
 * up, not missing for a folder that can't be searched), or one from before the records (no version of their owner).
 * Undefined when it can't tell: a lookup or read that fails, records of a newer Household's (their owner's version past
 * this build's), or the records' table gone while their owner's version says it is there.
 */
export function installedLocalCopy(path: string, id: string): boolean | undefined {
  try {
    if (!statSync(path, { throwIfNoEntry: false })) {
      // None there: none installed, unless its side files are (a database whose file is gone tells nothing).
      return ["-wal", "-shm", "-journal"].some((suffix) => statSync(`${path}${suffix}`, { throwIfNoEntry: false })) ? undefined : false;
    }
  } catch { return undefined; }
  let db: Database;
  // Never made, migrated or written here: read-only, its queries only.
  try { db = new Database(path, { readonly: true }); } catch { return undefined; }
  try {
    const table = (name: string) => db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;
    const version = table("owner_versions") ? db.query<{ version: number }, [string]>("SELECT version FROM owner_versions WHERE owner = ?").get(PLUGIN_HOST_OWNER)?.version : undefined;
    // Records of a newer Household's: their columns may mean something else now, so nothing is concluded from them.
    if (version !== undefined && version > PLUGIN_HOST_MIGRATIONS.length) return undefined;
    if (!table("plugins")) return version ? undefined : false;
    return db.query<Pick<Row, "override">, [string]>("SELECT override FROM plugins WHERE id = ? AND removed_at IS NULL").all(id).some((row) => row.override !== 1);
  } catch { return undefined; } finally { db.close(); }
}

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
  /** Whether it keeps bots' data (`provides.botData` as added); undefined for a row from before this was recorded. */
  botData?: boolean;
  /**
   * The outbound hosts the owner approved (`household.outbound.hosts` as added, canonical); undefined for a row from
   * before this was recorded. Kept inside `grants`' JSON as its one object (`{"outbound": [...]}`), which v0.21 and
   * v0.20 skip as they read only its strings: no schema step, so a downgrade still reads the records.
   */
  outbound?: string[];
  /**
   * The connector kinds it provides (`provides.connectors` as added); undefined for a row from before this was recorded.
   * Kept in the same object of `grants`' JSON (`{"connectors": [...]}`), so the row of a plugin removed keeps owning
   * its kinds (a reinstall of the same id may claim them again), with no schema step: v0.21 and v0.20 skip the object.
   */
  connectors?: string[];
  /**
   * The harness names it provides (`provides.harnesses` as added); undefined for a row from before this was recorded.
   * Kept in the same object of `grants`' JSON (`{"harnesses": [...]}`): a name in the config or an agent record stays
   * this plugin's (p6-design.md §2.1), with no schema step.
   */
  harnesses?: string[];
}

/** What the host reads and writes of the records. */
export interface PluginRecords {
  /** The installed ones (not removed), by id. */
  list(): PluginRecord[];
  get(id: string): PluginRecord | undefined;
  put(record: Omit<PluginRecord, "removedAt">): void;
  markRemoved(id: string, at: number): void;
  /**
   * `id` claimed connector kinds `kinds` (added with them): every other row, removed ones included, names them no more,
   * so a kind is one plugin's alone (D15: an old row never takes back a kind another plugin's accounts now use).
   */
  claimConnectors?(id: string, kinds: readonly string[]): void;
  /** The plugins whose code was removed (their rows and data kept). */
  removedRecords?(): PluginRecord[];
  /**
   * Records that a deleted bot's data `plugin` keeps is still to clear (its plugin off when the deletion reached it, or its
   * purge failing for a day): a `plugin_pending` row, once per plugin and incarnation. The plugin drains its rows as it is
   * turned on, before it registers anything, and at each reload while it is on (archive, then purge). Resolves to whether
   * a row was added (false: one was there).
   */
  addPending?(row: PendingBotData): boolean;
  /** The rows still pending for `plugin`, oldest first. */
  pendingOf?(plugin: string): PendingRow[];
  /** A row drained: gone. */
  removePending?(id: number): void;
  /** A row's archive was moved or deleted: its plugin's export goes into this one instead. */
  movePending?(id: number, archive: string): void;
  /**
   * The owner's confirmed choice (`house plugin pending <id> --finish-without-archive`): the rows of `plugin` they were
   * shown and confirmed (`ids`), and no other, are drained without their archive (purged alone) when it is next on.
   * Resolves to how many rows it recorded the choice on (one decided before keeps its first choice).
   */
  finishWithoutArchive?(plugin: string, ids: readonly number[], by: string, at: number): number;
  /** Whether `plugin`'s code gave a way to clear its rows the last time it drained them (`noHook` on each). */
  markUnclearable?(plugin: string, unclearable: boolean): void;
  /** The rows of a workspace (its deleted bots' names, by plugin). */
  pendingIn?(house: string): { plugin: string; pet: string }[];
}

/** A deleted bot's data a plugin still keeps (`plugin_pending`, kind `bot-data`). */
export interface PendingBotData {
  plugin: string;
  house: string;
  pet: string;
  incarnation?: string;
  /** The archive its home went into (files kept), where its plugin's export belongs when it is drained. */
  archive?: string;
}

/** A pending row as it is kept: its id and when it was made, and the owner's choice to finish it without its archive. */
export interface PendingRow extends PendingBotData {
  id: number;
  createdAt: number;
  /** The owner chose to finish it without its archive: who (the admin or the CLI) and when. */
  withoutArchive?: { by: string; at: number };
  /** Its plugin gave no way to clear it (no botData) the last time it tried. */
  noHook?: true;
}

interface PendingTableRow { id: number; plugin: string; house: string; pet: string; incarnation: string | null; archive: string | null; skip_archive: number; skip_decided_by: string | null; skip_decided_at: number | null; created_at: number; no_hook?: number }

const pendingOf = (row: PendingTableRow): PendingRow => ({
  id: row.id, plugin: row.plugin, house: row.house, pet: row.pet, ...(row.incarnation === null ? {} : { incarnation: row.incarnation }), ...(row.archive === null ? {} : { archive: row.archive }), createdAt: row.created_at,
  ...(row.skip_archive === 1 ? { withoutArchive: { by: row.skip_decided_by ?? "the owner", at: row.skip_decided_at ?? 0 } } : {}),
  ...(row.no_hook === 1 ? { noHook: true as const } : {}),
});

interface Row { id: string; version: string; digest: string; grants: string; override: number; added_at: number; removed_at: number | null; bot_data?: number | null }

const recordOf = (row: Row): PluginRecord => {
  let grants: string[] = [];
  let outbound: string[] | undefined;
  let connectors: string[] | undefined;
  let harnesses: string[] | undefined;
  const strings = (list: unknown) => (Array.isArray(list) ? list.filter((each): each is string => typeof each === "string") : undefined);
  try {
    const parsed: unknown = JSON.parse(row.grants);
    if (Array.isArray(parsed)) {
      grants = parsed.filter((each): each is string => typeof each === "string");
      const objects = parsed.filter((each): each is Record<string, unknown> => !!each && typeof each === "object" && !Array.isArray(each));
      outbound = strings(objects.find((each) => "outbound" in each)?.outbound);
      connectors = strings(objects.find((each) => "connectors" in each)?.connectors);
      harnesses = strings(objects.find((each) => "harnesses" in each)?.harnesses);
    }
  } catch { /* a row written by hand: no grants */ }
  return { id: row.id, version: row.version, digest: row.digest, grants, override: row.override === 1, addedAt: row.added_at, ...(row.removed_at === null ? {} : { removedAt: row.removed_at }), ...(row.bot_data === null || row.bot_data === undefined ? {} : { botData: row.bot_data === 1 }), ...(outbound ? { outbound } : {}), ...(connectors ? { connectors } : {}), ...(harnesses ? { harnesses } : {}) };
};

/**
 * `grants`' JSON: the grants' names, then one object with what else was approved, when there is any: the outbound hosts
 * the connector kinds and the harness names.
 */
const grantsJson = (record: Pick<PluginRecord, "grants" | "outbound" | "connectors" | "harnesses">) => {
  const more = { ...(record.outbound?.length ? { outbound: record.outbound } : {}), ...(record.connectors?.length ? { connectors: record.connectors } : {}), ...(record.harnesses?.length ? { harnesses: record.harnesses } : {}) };
  return JSON.stringify([...record.grants, ...(Object.keys(more).length ? [more] : [])]);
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
      "INSERT INTO plugins (id, source, version, digest, grants, override, added_at, removed_at, bot_data) VALUES (?, 'local', ?, ?, ?, ?, ?, NULL, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version, digest = excluded.digest, grants = excluded.grants, override = excluded.override, added_at = excluded.added_at, removed_at = NULL, bot_data = excluded.bot_data",
      [record.id, record.version, record.digest, grantsJson(record), record.override ? 1 : 0, record.addedAt, record.botData === undefined ? null : record.botData ? 1 : 0],
    );
  }

  claimConnectors(id: string, kinds: readonly string[]): void {
    this.ready();
    if (kinds.length === 0) return;
    this.db.transaction(() => {
      for (const row of this.db.query<Row, [string]>("SELECT * FROM plugins WHERE id != ?").all(id)) {
        const record = recordOf(row);
        if (!record.connectors?.some((kind) => kinds.includes(kind))) continue;
        const connectors = record.connectors.filter((kind) => !kinds.includes(kind));
        this.db.run("UPDATE plugins SET grants = ? WHERE id = ?", [grantsJson({ ...record, connectors }), record.id]);
      }
    }).immediate();
  }

  markRemoved(id: string, at: number): void {
    this.ready();
    this.db.run("UPDATE plugins SET removed_at = ? WHERE id = ? AND removed_at IS NULL", [at, id]);
  }

  removedRecords(): PluginRecord[] {
    this.ready();
    return this.db.query<Row, []>("SELECT * FROM plugins WHERE removed_at IS NOT NULL ORDER BY id").all().map(recordOf);
  }

  addPending(row: PendingBotData, at = Date.now()): boolean {
    this.ready();
    return this.db.transaction(() => {
      const there = this.db.query<{ id: number }, [string, string, string, string | null]>("SELECT id FROM plugin_pending WHERE plugin = ? AND kind = 'bot-data' AND house = ? AND pet = ? AND incarnation IS ?")
        .get(row.plugin, row.house, row.pet, row.incarnation ?? null);
      if (there) return false;
      this.db.run("INSERT INTO plugin_pending (plugin, kind, house, pet, incarnation, archive, created_at) VALUES (?, 'bot-data', ?, ?, ?, ?, ?)", [row.plugin, row.house, row.pet, row.incarnation ?? null, row.archive ?? null, at]);
      return true;
    }).immediate();
  }

  pendingOf(plugin: string): PendingRow[] {
    this.ready();
    return this.db.query<PendingTableRow, [string]>("SELECT * FROM plugin_pending WHERE plugin = ? AND kind = 'bot-data' ORDER BY id").all(plugin).map(pendingOf);
  }

  removePending(id: number): void {
    this.ready();
    this.db.run("DELETE FROM plugin_pending WHERE id = ?", [id]);
  }

  movePending(id: number, archive: string): void {
    this.ready();
    this.db.run("UPDATE plugin_pending SET archive = ? WHERE id = ?", [archive, id]);
  }

  finishWithoutArchive(plugin: string, ids: readonly number[], by: string, at: number): number {
    this.ready();
    const wanted = [...new Set(ids)].filter((id) => Number.isSafeInteger(id));
    if (wanted.length === 0) return 0;
    return this.db.run(`UPDATE plugin_pending SET skip_archive = 1, skip_decided_by = ?, skip_decided_at = ? WHERE plugin = ? AND kind = 'bot-data' AND skip_archive = 0 AND id IN (${wanted.map(() => "?").join(", ")})`, [by, at, plugin, ...wanted]).changes;
  }

  markUnclearable(plugin: string, unclearable: boolean): void {
    this.ready();
    this.db.run("UPDATE plugin_pending SET no_hook = ? WHERE plugin = ? AND kind = 'bot-data'", [unclearable ? 1 : 0, plugin]);
  }

  pendingIn(house: string): { plugin: string; pet: string }[] {
    this.ready();
    return this.db.query<{ plugin: string; pet: string }, [string]>("SELECT DISTINCT plugin, pet FROM plugin_pending WHERE house = ? AND kind = 'bot-data' ORDER BY plugin, pet").all(house);
  }
}
