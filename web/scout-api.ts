import { call } from "./api";
import type { ScoutAgent as ScoutHarness, ScoutImage, ScoutLimits } from "../src/core/scouts";
export type { ScoutHarness, ScoutLimits };
/** A setting as its page reads it: with its revision in the config, which a save gives back. */
export type Revised<T> = T & { revision?: string };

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
  /** The routine it was started from: its id, its name and revision then. */
  fromRoutine?: { id: string; name: string; revision: number };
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
  /** What `report` is written in: `html` (its channel's reply markup); none, plain text as written. */
  reportFormat?: "html";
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
  agent: (h: string) => call<Revised<ScoutHarness> | null>("GET", `${base(h)}/scout-agent`),
  limits: (h: string) => call<Revised<ScoutLimits>>("GET", `${base(h)}/scout-limits`),
  /** `revision`: of the harness as the page showed it ("none": it showed none); a save over a change made since is refused. */
  setHarness: (h: string, value: ScoutHarness, revision?: string) => call<Revised<ScoutHarness>>("PUT", `${base(h)}/scout-agent`, revision === undefined ? value : { ...value, revision }),
  /**
   * Size and harness saved together, each over its revision as the dialog opened on it: one changed since refuses both
   * (409, in words), nothing saved.
   */
  saveSettings: (h: string, value: { limits: ScoutLimits; limitsRevision?: string; agent?: ScoutHarness; agentRevision?: string }) =>
    call<{ limits: Revised<ScoutLimits>; agent: Revised<ScoutHarness> | null }>("PUT", `${base(h)}/scout-settings`, value),
  setLimits: (h: string, value: ScoutLimits, revision?: string) => call<Revised<ScoutLimits>>("PUT", `${base(h)}/scout-limits`, revision === undefined ? value : { ...value, revision }),
  places: (h: string, pet: string) => call<ScoutPlace[]>("GET", `${base(h)}/scout-places?pet=${encodeURIComponent(pet)}`),
  legacy: () => call<OldScoutsView>("GET", "/api/scouts-legacy"),
  dismissLegacy: () => call<void>("POST", "/api/scouts-legacy/dismiss"),
};

/** A routine's slot (its type and domain), as `core/routines.ts` keeps it. */
export type RoutineSlot = import("../src/core/routines").Slot;
/** A routine's fields as the owner writes them (`POST`/`PUT …/routines`); `bots` by name, none: every enabled bot. */
export type RoutineForm = import("../src/core/routines").RoutineForm;
/** A routine as the owner's views show it: its fields, its bots (each still the one listed), its runs. */
export interface RoutineView extends Omit<RoutineForm, "bots"> { id: string; revision: number; bots: { name: string; current: boolean; state?: "current" | "disabled" | "replaced" }[]; createdAt: string; updatedAt: string; runs: number; lastRun?: string; secretProblems?: string[]; unavailableSecrets?: string[] }
/** A bot's proposal, waiting for the owner's Save. */
export interface RoutineDraftView extends Omit<RoutineForm, "bots"> {
  id: string; bot: string; at: string; bots: string[]; from?: string; copied?: string[];
  /** Who it would list, by incarnation against the routine now: kept, added, a new bot under a listed name, replaced and kept off; and who it takes off. */
  members?: { name: string; state: "kept" | "added" | "returning" | "off" | "disabled" }[]; removed?: string[];
  /** The routine it would change, as it is now. */
  current?: Omit<RoutineView, "runs" | "lastRun" | "secretProblems" | "unavailableSecrets">;
  target: { id?: string; name: string | null; revision: number; stale: boolean } | { new: string; stale: boolean };
}
/** A routine rendered for the owner's own start: the request the server would make with these slot values. */
export interface RoutineRendered {
  routine: { id: string; name: string; revision: number }; task: string; masked?: true; hidden?: number; network: "open" | string[]; secrets: string[]; placement: "same" | "thread"; size?: { cpus?: number; memoryMiB?: number }; secretProblems?: string[]; botProblem?: string;
  /** Where it would work: the bot's private place, in words and by id (what a start is bound to); or why there is none. */
  destination?: { bot: string; title: string; place: string; publicOrigin: string } | { problem: string };
}

const routine = (h: string, name: string) => `${base(h)}/routines/${encodeURIComponent(name)}`;
export const routineApi = {
  list: (h: string) => call<RoutineView[]>("GET", `${base(h)}/routines`),
  create: (h: string, value: RoutineForm) => call<RoutineView>("POST", `${base(h)}/routines`, value),
  update: (h: string, name: string, value: RoutineForm, id: string, revision: number) => call<RoutineView>("PUT", routine(h, name), { ...value, id, revision }),
  remove: (h: string, name: string, id: string, revision: number) => call<void>("DELETE", `${routine(h, name)}?id=${encodeURIComponent(id)}&revision=${revision}`),
  render: (h: string, name: string, value: { params: Record<string, unknown>; values?: Record<string, string>; pet?: string }) => call<RoutineRendered>("POST", `${routine(h, name)}/render`, value),
  start: (h: string, name: string, value: { id: string; revision: number; destination: string; pet: string; params: Record<string, unknown>; values?: Record<string, string>; secrets?: string[]; cpus?: number; memoryMiB?: number }) => call<{ id: string; status: string; manual?: true; secrets?: NonNullable<ScoutRunView["secretHosts"]> }>("POST", `${routine(h, name)}/start`, value),
  prefill: (h: string, run: string) => call<{ form: Partial<RoutineForm>; notes: string[] }>("GET", `${base(h)}/scout-runs/${encodeURIComponent(run)}/routine-prefill`),
  drafts: (h: string) => call<RoutineDraftView[]>("GET", `${base(h)}/routine-drafts`),
  save: (h: string, id: string) => call<RoutineView>("POST", `${base(h)}/routine-drafts/${encodeURIComponent(id)}/save`),
  decline: (h: string, id: string) => call<void>("DELETE", `${base(h)}/routine-drafts/${encodeURIComponent(id)}`),
};
