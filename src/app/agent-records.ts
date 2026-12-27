import { workspaceAllocations } from "../core/agent-records";
import type { Household } from "../core/household";
import type { ResourceAllocation } from "../core/resources";
import type { AgentRecordStore } from "../infra/agent-record-store";
import type { ConfigStore } from "../infra/config-store";
import { UNREADABLE_AGENTS_KEY } from "../infra/sqlite-schema";
import type { KeyValueStore } from "../infra/sqlite-store";
import { householdConfig, type ChannelKinds, type KnownBots } from "./kinds";

/**
 * What runs in each workspace besides its configured bots, from the agents' records (those not ended) and the bots'
 * VMs as they run (`resident`): core/agent-records.ts `workspaceAllocations`, the one function every check and view of
 * a budget reads.
 */
export const agentAllocations = (records: Pick<AgentRecordStore, "live">, resident: (house: string) => ResourceAllocation[]) =>
  (house: string): ResourceAllocation[] => workspaceAllocations(records.live(house), house, resident(house));

/**
 * household.yaml as the daemon edits it: each save checked against what runs now (`agentAllocations`), from the agents'
 * records of the database open now (`records`: none while none is, then nothing runs besides the bots).
 */
export function daemonConfig(path: string, records: () => Pick<AgentRecordStore, "live"> | undefined, resident: (house: string) => ResourceAllocation[], check?: (household: Household) => string[], kinds?: () => ChannelKinds, known?: KnownBots): ConfigStore {
  return householdConfig(path, check, (house) => {
    const open = records();
    return open ? agentAllocations(open, resident)(house) : [];
  }, kinds, undefined, undefined, known);
}

/** How many entries from before the agents' records could not become one (core's first migration set them aside). */
export function unreadableAgentCount(store: Pick<KeyValueStore, "get">): number {
  let kept: unknown;
  try { kept = JSON.parse(store.get(UNREADABLE_AGENTS_KEY) ?? "[]"); } catch { kept = undefined; }
  return Array.isArray(kept) ? kept.length : 1;
}

/** The owner's words for `count` entries set aside (`house doctor`): how many, never what they hold, and what to do. */
export const unreadableAgentsLine = (count: number): string =>
  `${count} record(s) of sideworkers or scout runs from before this version could not be read (no workspace or name, a second one for a name, or no list at all): they are kept as they were under ${UNREADABLE_AGENTS_KEY} in the database, and Household runs without them; once you have looked, \`house migrate forget-unreadable\` drops them`;

/** Drops the entries set aside (the owner looked at them): how many there were. */
export function forgetUnreadableAgents(store: Pick<KeyValueStore, "get" | "delete">): number {
  const count = unreadableAgentCount(store);
  store.delete(UNREADABLE_AGENTS_KEY);
  return count;
}
