import type { Database } from "bun:sqlite";
import type { AgentAllocationRow, AgentIdentity, AgentLaunch, AgentProjection, AgentRecord, AgentRole, AgentState } from "../core/agent-records";

/**
 * The spawned agents' records (core/agent-records.ts), kept in the database's table `agents` (made by core's first
 * migration, infra/sqlite-schema.ts). Rows keep the order they were registered in (`seq`): an update never moves one.
 */
export interface AgentRecordStore {
  /** Every record (of `role`), in the order they were registered. */
  list(role?: AgentRole): AgentRecord[];
  get(agentId: string): AgentRecord | undefined;
  /**
   * What the workspace's budget reads of its agents not ended, in the order they were registered: their envelope only
   * (no role's data, no scout run kept as history).
   */
  live(house: string): AgentAllocationRow[];
  /** A new record: its identity, as given, and its envelope projected from `data` (JSON). */
  insert(identity: AgentIdentity, projection: AgentProjection, data: string): void;
  /** The record's envelope and data, by its id; its identity stays. None by that id: nothing changes (false). */
  update(agentId: string, projection: AgentProjection, data: string): boolean;
  delete(agentId: string): void;
  /** Its incarnation and its bot's, where none is recorded yet: once recorded, never changed. */
  identify(agentId: string, ids: { incarnation?: string; parentIncarnation?: string }): void;
  /** `work` in one transaction of this database (its key-value records and incarnations included). */
  transaction<T>(work: () => T): T;
}

interface Row {
  agent_id: string; house: string; name: string; role: string; parent: string | null; incarnation: string | null; parent_incarnation: string | null;
  state: string; status: string | null; cpus: number; memory_mib: number; launch: string | null; created: number; data: string;
}

const toRecord = (row: Row): AgentRecord => ({
  agentId: row.agent_id, house: row.house, name: row.name, role: row.role as AgentRole,
  ...(row.parent !== null ? { parent: row.parent } : {}),
  ...(row.incarnation !== null ? { incarnation: row.incarnation } : {}),
  ...(row.parent_incarnation !== null ? { parentIncarnation: row.parent_incarnation } : {}),
  created: row.created, state: row.state as AgentState, ...(row.status !== null ? { status: row.status } : {}),
  cpus: row.cpus, memoryMiB: row.memory_mib, ...(row.launch !== null ? { launch: JSON.parse(row.launch) as AgentLaunch } : {}), data: row.data,
});

export class SqliteAgentRecords implements AgentRecordStore {
  constructor(private readonly db: Database) {}

  list(role?: AgentRole): AgentRecord[] {
    const rows = role === undefined
      ? this.db.query<Row, []>("SELECT * FROM agents ORDER BY seq").all()
      : this.db.query<Row, [string]>("SELECT * FROM agents WHERE role = ? ORDER BY seq").all(role);
    return rows.map(toRecord);
  }

  live(house: string): AgentAllocationRow[] {
    return this.db.query<{ house: string; name: string; role: string; state: string; status: string | null; cpus: number; memory_mib: number }, [string]>(
      "SELECT house, name, role, state, status, cpus, memory_mib FROM agents WHERE house = ? AND state != 'ended' ORDER BY seq",
    ).all(house).map((row) => ({ house: row.house, name: row.name, role: row.role as AgentRole, state: row.state as AgentState, ...(row.status !== null ? { status: row.status } : {}), cpus: row.cpus, memoryMiB: row.memory_mib }));
  }

  get(agentId: string): AgentRecord | undefined {
    const row = this.db.query<Row, [string]>("SELECT * FROM agents WHERE agent_id = ?").get(agentId);
    return row ? toRecord(row) : undefined;
  }

  insert(identity: AgentIdentity, projection: AgentProjection, data: string): void {
    this.db.run(
      "INSERT INTO agents (agent_id, house, name, role, parent, incarnation, parent_incarnation, created, state, status, cpus, memory_mib, launch, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [identity.agentId, identity.house, identity.name, identity.role, identity.parent ?? null, identity.incarnation ?? null, identity.parentIncarnation ?? null, identity.created,
        projection.state, projection.status ?? null, projection.cpus, projection.memoryMiB, projection.launch ? JSON.stringify(projection.launch) : null, data],
    );
  }

  update(agentId: string, projection: AgentProjection, data: string): boolean {
    return this.db.run("UPDATE agents SET state = ?, status = ?, cpus = ?, memory_mib = ?, launch = ?, data = ? WHERE agent_id = ?",
      [projection.state, projection.status ?? null, projection.cpus, projection.memoryMiB, projection.launch ? JSON.stringify(projection.launch) : null, data, agentId]).changes > 0;
  }

  delete(agentId: string): void {
    this.db.run("DELETE FROM agents WHERE agent_id = ?", [agentId]);
  }

  identify(agentId: string, { incarnation, parentIncarnation }: { incarnation?: string; parentIncarnation?: string }): void {
    this.db.run("UPDATE agents SET incarnation = COALESCE(incarnation, ?), parent_incarnation = COALESCE(parent_incarnation, ?) WHERE agent_id = ?",
      [incarnation ?? null, parentIncarnation ?? null, agentId]);
  }

  transaction<T>(work: () => T): T {
    return this.db.transaction(work)();
  }
}
