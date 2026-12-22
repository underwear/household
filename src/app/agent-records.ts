import { workspaceAllocations } from "../core/agent-records";
import type { ResourceAllocation } from "../core/resources";
import type { AgentRecordStore } from "../infra/agent-record-store";
import { UNREADABLE_AGENTS_KEY } from "../infra/sqlite-schema";
import type { KeyValueStore } from "../infra/sqlite-store";

/**
 * What runs in each workspace besides its configured bots, from the agents' records and the bots' VMs as they run
 * (`resident`): core/agent-records.ts `workspaceAllocations`, the one function every check and view of a budget reads.
 */
export const agentAllocations = (records: Pick<AgentRecordStore, "list">, resident: (house: string) => ResourceAllocation[]) =>
  (house: string): ResourceAllocation[] => workspaceAllocations(records.list(), house, resident(house));

/**
 * The owner's words for the entries from before the agents' records that could not become one (core's first
 * migration set them aside, as they were, under `UNREADABLE_AGENTS_KEY`), or undefined when there are none. How many,
 * never what they hold.
 */
export function unreadableAgents(store: Pick<KeyValueStore, "get">): string | undefined {
  let kept: unknown;
  try { kept = JSON.parse(store.get(UNREADABLE_AGENTS_KEY) ?? "[]"); } catch { kept = undefined; }
  const count = Array.isArray(kept) ? kept.length : 1;
  if (!count) return undefined;
  return `${count} record(s) of sideworkers or scout runs from before this version could not be read (no workspace or name, or a second one for a name): they are kept as they were under ${UNREADABLE_AGENTS_KEY} in the database, and Household runs without them`;
}
