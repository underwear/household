/**
 * Where a resource of the config (a bot, for now) stands: in the config only, able to run, held back by something it
 * needs, or deleted by its owner.
 *
 * - `configured`: in the config; whether it can run is not known yet.
 * - `runnable`: what it runs on resolves (its harness, model, key and the rest): it can be placed.
 * - `unavailable`: it cannot run until what it `needs` is put right; `reason` says what is wrong, naming what would do.
 * - `kept`: what it runs on is not working (its harness's plugin failed): it is kept exactly as it was last placed, its
 *   VM neither started, stopped nor relaunched, what reaches it waiting, until that works again (p6-design.md §2.10).
 * - `deleted`: its owner deleted it.
 *
 * A reload places the rest: an unavailable bot is stopped with its data, session and queue kept, and status, the web
 * admin and the CLI show "unavailable: needs its <needs>".
 */
export type ResourceState =
  | { kind: "configured" }
  | { kind: "runnable" }
  | Unavailable
  | Kept
  | { kind: "deleted" };

/** A resource kept as it was while what it runs on is not working, and why (in the owner's words). */
export interface Kept {
  kind: "kept";
  reason: string;
}

/** A resource kept as it is for `reason`. */
export const kept = (reason: string): Kept => ({ kind: "kept", reason });

/** A resource that cannot run, and why. */
export interface Unavailable {
  kind: "unavailable";
  needs: ResourceNeed;
  /** What is wrong, in the owner's words, naming what would do. */
  reason: string;
}

/**
 * What an unavailable bot is missing, as its owner names it: a harness this build has, a model of its harness, a
 * reasoning effort its model takes, a permission mode of its harness, settings its harness has, a key it can run on;
 * for a sideworker or a scout run, its bot (unavailable itself); for any agent of a workspace whose config cannot apply
 * (an owner its platform cannot have, more than its budget: the workspace is paused), that workspace; for an agent whose
 * harness is a plugin's that is not on, that plugin.
 */
export const RESOURCE_NEEDS = ["harness", "model", "reasoning effort", "permission mode", "settings", "key", "bot", "workspace", "plugin"] as const;
export type ResourceNeed = (typeof RESOURCE_NEEDS)[number];

/** A resource unavailable until `needs` is put right, for `reason`. */
export const unavailable = (needs: ResourceNeed, reason: string): Unavailable => ({ kind: "unavailable", needs, reason });

/** How `house status` and `house doctor` start their line on a bot (or other agent) that can't run as configured. */
export const unavailablePrefix = (house: string, pet: string) => `bot ${house}/${pet}: unavailable: needs its `;

/**
 * A bot that can't run as configured as `house status` and `house doctor` both say it: what it needs, why, and what
 * comes of it. `lastWorking`: said from the config alone (Household not asked), of a model or effort that is wrong: one
 * that has run since Household started runs on its last working one meanwhile.
 */
export const unavailableLine = (house: string, pet: string, needs: string, reason: string, lastWorking = false) =>
  `${unavailablePrefix(house, pet)}${needs}: ${reason} (stopped; its messages, memory and grants are kept until this is fixed${lastWorking ? `; one that has run since Household last started runs on its last working ${needs} meanwhile` : ""})`;

/**
 * A paused workspace (its config cannot apply: an owner its platform cannot have, more than its budget) as its owner is
 * told, after "workspace <name> " or "This workspace ": why, and what comes of it.
 */
export const pausedWords = (reason: string) => `is paused: ${reason}. Its bots wait; fix it and it starts.`;
