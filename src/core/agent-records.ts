import type { ResourceAllocation } from "./resources";

/*
 * The agents a bot spawns (sideworkers, scout runs), one record each, kept by core (contract §3: resource ownership in
 * core). A record is an envelope core reads (who it is, what it holds of the workspace's budget, how far it is) and
 * the role's own data, which core never reads. The envelope's state, resources and launch are projected from the
 * role's data on every write (`sideworkerProjection`, `scoutProjection`), so the two never differ; its identity
 * (`AgentIdentity`) is given once, as it is registered, and never projected again.
 */

/** The roles of a spawned agent. */
export type AgentRole = "sideworker" | "scout";

/**
 * How far an agent is: being started, running, being closed (its VM to go), its cleanup still to be done (a scout run
 * that ended), or ended (a scout run kept as history). Only `ended` holds nothing of its workspace's budget.
 */
export type AgentState = "starting" | "active" | "closing" | "cleanup" | "ended";

/** The harness settings an agent was launched with (captured at its spawn; never a credential's value). */
export interface AgentLaunch { agent: string; key: string; model?: string; reasoningEffort?: string; mode?: string; settings?: Record<string, string> }

/** What a record is about, given as it is registered and never projected again. */
export interface AgentIdentity {
  /** The agent's own id, opaque and never reused: never an incarnation (`IncarnationStore`'s ids are another thing). */
  agentId: string;
  house: string;
  name: string;
  role: AgentRole;
  /** Its bot's name, as it was spawned. */
  parent?: string;
  /** Its own incarnation (a sideworker's, once made); none for a scout run. */
  incarnation?: string;
  /** Its bot's incarnation as it was spawned. */
  parentIncarnation?: string;
  /** When it was spawned (ms since the epoch). */
  created: number;
}

/** What core reads of the role's data, projected from it on every write. */
export interface AgentProjection {
  state: AgentState;
  /** The role's own word for how far it is, shown with its allocation (a scout run's status); none: "allocated". */
  status?: string;
  cpus: number;
  memoryMiB: number;
  launch?: AgentLaunch;
}

/** One record: its envelope, and the role's data as JSON (`data`), the role's alone. */
export interface AgentRecord extends AgentIdentity, AgentProjection { data: string }

/** What a workspace's budget reads of a record: its envelope's name, role, state and resources. */
export type AgentAllocationRow = Pick<AgentRecord, "house" | "name" | "role" | "state" | "status" | "cpus" | "memoryMiB">;

/** A number, or 0 where a record from before has none (a guard: no such record holds a budget). */
const amount = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** A sideworker's envelope, from its record (app/sideworkers.ts `SideworkerRecord`). */
export function sideworkerProjection(worker: { closing?: boolean; starting?: unknown; cpus?: unknown; memoryMiB?: unknown; launch?: AgentLaunch }): AgentProjection {
  return {
    state: worker.closing ? "closing" : worker.starting ? "starting" : "active",
    cpus: amount(worker.cpus), memoryMiB: amount(worker.memoryMiB),
    ...(worker.launch ? { launch: worker.launch } : {}),
  };
}

/** The statuses a scout run ends with. */
const ENDED = ["done", "failed", "cancelled"];

/** A scout run's envelope, from its run (core/scouts.ts `ScoutRun`). */
export function scoutProjection(run: { status?: unknown; cleanupPending?: boolean; definition?: { resources?: { cpus?: unknown; memoryMiB?: unknown }; agent?: unknown; key?: unknown; model?: unknown; reasoningEffort?: unknown; mode?: unknown } }): AgentProjection {
  const status = typeof run.status === "string" ? run.status : "cancelled";
  const definition = run.definition;
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  const agent = text(definition?.agent), key = text(definition?.key);
  return {
    state: run.cleanupPending ? "cleanup" : ENDED.includes(status) ? "ended" : "active",
    status,
    cpus: amount(definition?.resources?.cpus), memoryMiB: amount(definition?.resources?.memoryMiB),
    ...(agent !== undefined && key !== undefined ? { launch: Object.fromEntries(Object.entries({ agent, key, model: text(definition?.model), reasoningEffort: text(definition?.reasoningEffort), mode: text(definition?.mode) }).filter(([, value]) => value !== undefined)) as unknown as AgentLaunch } : {}),
  };
}

/**
 * What runs in a workspace besides its configured bots, as its budget weighs it: its sideworkers, then its scout runs
 * (each in the order it was spawned), except those ended, then `resident` (its bots' VMs as they run, the runtime's).
 * The configured bots themselves are added by `workspaceBudget` and `liveTake`. One function for every check: a save's
 * (`ConfigStore`), a spawn's admission, and what the owner and the bots are shown.
 */
export function workspaceAllocations(records: readonly AgentAllocationRow[], house: string, resident: readonly ResourceAllocation[] = []): ResourceAllocation[] {
  const held = records.filter((record) => record.house === house && record.state !== "ended");
  const of = (role: AgentRole) => held.filter((record) => record.role === role).map((record): ResourceAllocation => ({
    name: record.name, kind: role, cpus: record.cpus, memoryMiB: record.memoryMiB,
    state: record.state === "closing" || record.state === "cleanup" ? record.state : record.status ?? "allocated",
  }));
  return [...of("sideworker"), ...of("scout"), ...resident];
}
