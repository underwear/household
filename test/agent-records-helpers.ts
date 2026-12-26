import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { scoutProjection, sideworkerProjection } from "../src/core/agent-records";
import type { ScoutRun } from "../src/core/scouts";
import type { AgentRecordStore } from "../src/infra/agent-record-store";
import { CORE_OWNER, MigrationRegistry } from "../src/infra/migration-registry";
import { SqliteStore } from "../src/infra/sqlite-store";

/** A fresh database's agents' records (`:memory:`). */
export const memoryAgents = (): AgentRecordStore => new SqliteStore(":memory:").agentRecords;

type Worker = { house: string; name: string; parent?: string; createdAt?: number; cpus?: number; memoryMiB?: number; closing?: boolean; starting?: unknown };
/** A sideworker's record as given: those fields, and any other of `SideworkerRecord`. */
type WorkerInput = Worker | (Worker & Record<string, unknown>);

/** Records as the roles keep them, registered in order: sideworkers' (`SideworkerRecord`), then scout runs' (`ScoutRun`). */
export function seedAgents(records: AgentRecordStore, { sideworkers = [], scouts = [] }: { sideworkers?: readonly WorkerInput[]; scouts?: readonly Partial<ScoutRun>[] }): void {
  for (const worker of sideworkers) {
    records.insert({ agentId: `agt-${randomBytes(6).toString("hex")}`, house: worker.house, name: worker.name, role: "sideworker", ...(worker.parent ? { parent: worker.parent } : {}), created: worker.createdAt ?? 0 }, sideworkerProjection(worker), JSON.stringify(worker));
  }
  for (const run of scouts) {
    records.insert({ agentId: run.id!, house: run.house!, name: run.id!, role: "scout", ...(run.parent ? { parent: run.parent } : {}), created: run.createdAt ?? 0 }, scoutProjection(run), JSON.stringify(run));
  }
}

/** The sideworkers' records as kept (their own data), in order. */
export const storedWorkers = <T = Worker & Record<string, unknown>>(records: Pick<AgentRecordStore, "list">): T[] => records.list("sideworker").map((row) => JSON.parse(row.data) as T);
/** The scout runs as kept, in order. */
export const storedRuns = (records: Pick<AgentRecordStore, "list">): ScoutRun[] => records.list("scout").map((row) => JSON.parse(row.data) as ScoutRun);

/** `records` whose writes of `role`'s records (insert, update, delete) throw while `failing()` says so. */
export function failingAgents(records: AgentRecordStore, failing: (role: string) => boolean): AgentRecordStore {
  const roleOf = (agentId: string) => records.get(agentId)?.role ?? "";
  return {
    list: (role) => records.list(role), live: (house) => records.live(house), get: (id) => records.get(id), identify: (id, ids) => records.identify(id, ids), transaction: (work) => records.transaction(work),
    insert: (identity, projection, data) => { if (failing(identity.role)) throw new Error("disk full"); records.insert(identity, projection, data); },
    update: (id, projection, data) => { if (failing(roleOf(id))) throw new Error("disk full"); return records.update(id, projection, data); },
    delete: (id) => { if (failing(roleOf(id))) throw new Error("disk full"); records.delete(id); },
  };
}

/** A copy of `from`'s records as they are now, in a fresh database (what another start would read). */
export function copyAgents(from: Pick<AgentRecordStore, "list">, to: AgentRecordStore = memoryAgents()): AgentRecordStore {
  for (const { data, agentId, house, name, role, parent, incarnation, parentIncarnation, created, ...projection } of from.list()) {
    to.insert({ agentId, house, name, role, ...(parent ? { parent } : {}), ...(incarnation ? { incarnation } : {}), ...(parentIncarnation ? { parentIncarnation } : {}), created }, projection, data);
  }
  return to;
}

/** The sideworkers' records replaced whole by `workers` (what a write of the old key did). */
export function setWorkers(records: AgentRecordStore, workers: readonly WorkerInput[]): void {
  for (const row of records.list("sideworker")) records.delete(row.agentId);
  seedAgents(records, { sideworkers: workers });
}

/** Every sideworker's record changed by `change` (what an edit of the old key did). */
export function editWorkers(records: AgentRecordStore, change: (worker: Record<string, unknown>) => Record<string, unknown>): void {
  for (const row of records.list("sideworker")) {
    const next = change(JSON.parse(row.data) as Record<string, unknown>);
    records.update(row.agentId, sideworkerProjection(next), JSON.stringify(next));
  }
}

/** Household's core with none of its own steps: a database as v0.16 made it (before the agents' records). */
export const v016Registry = () => new MigrationRegistry([{ owner: CORE_OWNER, migrations: [], required: true }]);

/**
 * A database as v0.16 left it, at `path`: core at 0, no table `agents`, and the records' values given (raw text, as
 * kept under the old keys) written as they are.
 */
export function v016Database(path: string, values: Record<string, string> = {}): void {
  new SqliteStore(path, v016Registry()).close();
  const db = new Database(path);
  try { for (const [key, value] of Object.entries(values)) db.run("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [key, value]); }
  finally { db.close(); }
}

/**
 * The database at `path` (closed) taken back to v0.16's shape, its agents' records under the old keys as they are
 * now: what an upgrade from v0.16 finds (its incarnations, deletions and everything else as they are).
 */
export function backToV016(path: string): void {
  const db = new Database(path);
  try {
    const rows = db.query<{ role: string; data: string }, []>("SELECT role, data FROM agents ORDER BY seq").all();
    const of = (role: string) => `[${rows.filter((row) => row.role === role).map((row) => row.data).join(",")}]`;
    db.transaction(() => {
      db.run("INSERT INTO state (key, value) VALUES ('sideworkers.v1', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [of("sideworker")]);
      db.run("INSERT INTO state (key, value) VALUES ('scouts.runs.v1', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [of("scout")]);
      db.run("DROP TABLE agents");
      db.run("DELETE FROM sqlite_sequence WHERE name = 'agents'");
      db.run("DROP TABLE IF EXISTS approvals"); // core's third step's, made again with the others
      db.run("DROP TABLE IF EXISTS approval_keys");
      db.run("DROP TABLE IF EXISTS inbox_incarnations"); // core's sixth step's (P5.5), made again with the others
      db.run("DELETE FROM sqlite_sequence WHERE name = 'inbox_incarnations'");
      db.run("ALTER TABLE messages DROP COLUMN inbox_generation"); // core's seventh step's (P5.5)
      db.run("UPDATE owner_versions SET version = 0 WHERE owner = 'core'");
    })();
  } finally { db.close(); }
}
