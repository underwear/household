/**
 * Where a resource of the config (a bot, for now) stands: in the config only, able to run, held back by something it
 * needs, or deleted by its owner.
 *
 * - `configured`: in the config; whether it can run is not known yet.
 * - `runnable`: what it runs on resolves (its harness, model, key and the rest): it can be placed.
 * - `unavailable`: it cannot run until what it `needs` is put right; `reason` says what is wrong, naming what would do.
 * - `deleted`: its owner deleted it.
 *
 * Today placing the bots (`placePets`) tells which are unavailable, and every caller still refuses the whole config for
 * any of them. Next (B9): a reload places the rest, keeps an unavailable bot stopped with its data and session, and
 * status, the web admin and the CLI show "unavailable: needs its <needs>".
 */
export type ResourceState =
  | { kind: "configured" }
  | { kind: "runnable" }
  | Unavailable
  | { kind: "deleted" };

/** A resource that cannot run, and why. */
export interface Unavailable {
  kind: "unavailable";
  needs: ResourceNeed;
  /** What is wrong, in the owner's words, naming what would do. */
  reason: string;
}

/**
 * What an unavailable bot is missing, as its owner names it: a harness this build has, a model of its harness, a
 * reasoning effort its model takes, a permission mode of its harness, settings its harness has, a key it can run on.
 */
export const RESOURCE_NEEDS = ["harness", "model", "reasoning effort", "permission mode", "settings", "key"] as const;
export type ResourceNeed = (typeof RESOURCE_NEEDS)[number];

/** A resource unavailable until `needs` is put right, for `reason`. */
export const unavailable = (needs: ResourceNeed, reason: string): Unavailable => ({ kind: "unavailable", needs, reason });
