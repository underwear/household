import { HouseholdError } from "../core/errors";
import { ago, diskStatusText, roomBoot, sampleOfPlacement, type MetricSample } from "../core/metrics";
import type { PetIdentity } from "../infra/agent-api";
import type { McpTool } from "../infra/mcp-server";
import { METRICS_INTERVAL_MS } from "./monitoring";

export const DISK_STATUS_TOOL = "disk_status";
/** A sample older than this is late: monitoring stalled, rather than not started yet. */
export const DISK_STATUS_LATE_MS = METRICS_INTERVAL_MS * 2;

/** An agent as Household placed it now: its placement (`placementOf`) and its VM's incarnation (null: none known). */
export interface PlacedNow {
  placement: string;
  vm: string | null;
  /** For a sideworker: its parent, and where the parent's home is mounted in its VM. */
  parent?: { pet: string; home: string };
}

/** Where `disk_status` reads a caller's figures: Household's own measurements, never the caller's VM. */
export interface DiskStatusSource {
  /** A pet's last sample, however old (`Monitoring.last`); undefined while monitoring is not running. */
  last(house: string, pet: string): MetricSample | null | undefined;
  /** The agent placed under that name now, and its VM now; undefined when none is. */
  placed(house: string, pet: string): Promise<PlacedNow | undefined>;
  /** Which boot its VM is in now, as the runtime records it on the host (`PetPlane.bootOf`); null when that cannot be told. */
  boot(house: string, pet: string): Promise<string | null>;
  now(): number;
  /** When the next regular sample is due (`Monitoring.nextSampleAt`): read only, it makes none. */
  nextSampleAt?(): number;
}

/**
 * A sample of the agent placed as `now` says, in the VM it runs now: one taken of the agent that had the name before
 * (a closed helper's, say), or of an earlier VM of it, is none; so is any where the VM is not known.
 */
function sampleOf(sample: MetricSample | null | undefined, placed: PlacedNow | undefined): MetricSample | null {
  return sample && placed && placed.vm !== null && sampleOfPlacement(sample, placed.placement) && sample.vm === placed.vm ? sample : null;
}

/**
 * `disk_status`: the caller's storage as the admin and `house bot show` show it (the same rows, `storageRows`), as
 * plain text for a model. Read-only, for the caller's own VM: the identity is the relay's, never an argument.
 */
export function diskStatusTool(source: DiskStatusSource): McpTool<PetIdentity> {
  // Not measured yet is a state, not a failure: an answer that says when to ask again, never a tool error.
  const measuring = (now: number) => {
    // The next regular sample, and a few seconds for it to be taken.
    const next = source.nextSampleAt?.() ?? now + METRICS_INTERVAL_MS;
    const seconds = Math.max(5, Math.ceil((next - now) / 1000) + 5);
    return `No storage figures for you yet: Household measures every ${METRICS_INTERVAL_MS / 1000} s; try again in about ${seconds} s.`;
  };
  return {
    name: DISK_STATUS_TOOL,
    description:
      "How much storage you really have, as Household measures it on the host: your home's size and when it was measured, " +
      "the estimated room left in it until your VM's next restart, your system and Docker disks used of their size, " +
      "and the host's free space. Read-only. Use it instead of df for your home: df there shows a per-boot allowance, not a disk. " +
      "See skill household-storage.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async call({ house, pet }) {
      const last = source.last(house, pet);
      if (last === undefined) throw new HouseholdError("Storage figures are unavailable: Household's measurements are not running. Tell your human if you need them.");
      const placed = await source.placed(house, pet);
      const own = sampleOf(last, placed);
      const now = source.now();
      // None of this VM yet (it has just started): it is measured with the next regular sample; nothing is asked here.
      if (!own) return measuring(now);
      if (now - own.at > DISK_STATUS_LATE_MS) throw new HouseholdError(`Storage figures are late: the last sample was taken ${ago(own.at, now)}, and Household measures every minute. Try again in a few minutes; tell your human if they stay late.`);
      let parent: Parameters<typeof diskStatusText>[2];
      if (placed?.parent) {
        const of = sampleOf(source.last(house, placed.parent.pet), await source.placed(house, placed.parent.pet));
        parent = { home: placed.parent.home, storage: of && now - of.at <= DISK_STATUS_LATE_MS ? of.storage : undefined };
      }
      // The room left in the home is the allowance of the boot it was measured in: a restart since starts a fresh one.
      const boot = own.status === "ok" ? await source.boot(house, pet).catch(() => null) : null;
      const text = diskStatusText(own, now, parent, own.status === "ok" ? roomBoot(own, boot) : undefined);
      if (!text) return measuring(now);
      return text;
    },
  };
}
