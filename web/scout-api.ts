import { call } from "./api";
import type { ScoutAgent as ScoutHarness, ScoutImage, ScoutLimits } from "../src/core/scouts";
export type { ScoutHarness, ScoutLimits };

/** A run as the owner's views show it. Never returned through a harness tool. */
export interface ScoutRunView {
  id: string;
  scout: string;
  /** "🧭 Scout #3" (a run from before v0.29: its scout's title). */
  title: string;
  /** A run from before v0.29: the named scout it was called by, and its capabilities' names. */
  blueprint?: string;
  capabilities?: string[];
  number?: number;
  byOwner?: boolean;
  /** Its network as approved, in words; absent on a run from before v0.29. */
  network?: string;
  /** The workspace secrets it was asked with, and the data its bot passed (names and sizes only). */
  secrets: string[];
  /** Each secret as approved: the hosts it is filled in on and those it is not (`secretHostsWords`); absent before v0.29. */
  secretHosts?: { name: string; hosts: string[]; unusable: string[]; dropped?: true }[];
  values: { name: string; size: number }[];
  image?: ScoutImage;
  parent: string;
  task: string;
  status: string;
  /** "preparing": approved, getting ready (its image, its VM), while its status still reads `waiting_approval`. */
  stage?: "preparing";
  /** Why its start failed (this run of Household only). */
  startFailure?: string;
  steps?: number;
  startedAt?: string;
  endedAt?: string;
  outcome?: string;
  threadUrl?: string;
  report?: string;
}
/** One workspace's scouts from before v0.29, inert: names and counts only. */
export interface OldScoutsWorkspace {
  workspace: string;
  scouts: string[];
  capabilities: string[];
  counts: { scouts: number; capabilities: number; routineLists: number; drafts: number; skillsFolders: number };
}
/** The "Old scouts" list and the one-time notice (`GET /api/scouts-legacy`). */
export interface OldScoutsView {
  workspaces: OldScoutsWorkspace[];
  vmKeys: { workspace: string; capability: string; secret: string }[];
  hiddenSecrets: { workspace: string; secret: string }[];
  notice: { lines: string[] } | null;
}
/** What the owner's own start takes: the same as a bot's, and every port. */
export interface ScoutStart {
  task: string;
  network: "open" | "all-ports" | string[];
  secrets?: string[];
  values?: Record<string, string>;
  pet?: string;
  /** A place of that bot's (`scoutApi.places`), and whether the run talks there (`same`) or in its own thread there. */
  place?: string;
  placement?: "same" | "thread";
  cpus?: number;
  memoryMiB?: number;
}

/** A place a bot may open a scout's thread from, with the placements it takes. */
export interface ScoutPlace { id: string; title: string; channelName?: string; available: boolean; placement: string[] }

const base = (house: string) => `/api/houses/${encodeURIComponent(house)}`;
export const scoutApi = {
  runs: (h: string) => call<ScoutRunView[]>("GET", `${base(h)}/scout-runs`),
  start: (h: string, value: ScoutStart) => call<{ id: string; status: string; place?: string; secrets?: NonNullable<ScoutRunView["secretHosts"]> }>("POST", `${base(h)}/scout-runs`, value),
  stop: (h: string, id: string) => call<void>("DELETE", `${base(h)}/scout-runs/${encodeURIComponent(id)}`),
  agent: (h: string) => call<ScoutHarness | null>("GET", `${base(h)}/scout-agent`),
  limits: (h: string) => call<ScoutLimits>("GET", `${base(h)}/scout-limits`),
  setHarness: (h: string, value: ScoutHarness) => call<ScoutHarness>("PUT", `${base(h)}/scout-agent`, value),
  setLimits: (h: string, value: ScoutLimits) => call<ScoutLimits>("PUT", `${base(h)}/scout-limits`, value),
  places: (h: string, pet: string) => call<ScoutPlace[]>("GET", `${base(h)}/scout-places?pet=${encodeURIComponent(pet)}`),
  legacy: () => call<OldScoutsView>("GET", "/api/scouts-legacy"),
  dismissLegacy: () => call<void>("POST", "/api/scouts-legacy/dismiss"),
};
