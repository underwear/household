/** An expected, user-facing failure. The CLI prints its message without a stack trace. */
export class HouseholdError extends Error {}

/**
 * A failure only the owner may read: its message names host paths or files (the config, a lock, a backup). The web
 * and the CLI show it as they show a `HouseholdError`; a bot is never told it (it is no `HouseholdError`), only
 * that something failed, with a ref to the log.
 */
export class OwnerError extends Error {}

/**
 * The mark of the error classes Household hands plugins (`lib`, p4-design.md §2.5): core reads what a channel or an
 * executor threw by it, never by `instanceof`, so a plugin's error means the same whichever copy of the class made it.
 */
export const HOUSEHOLD_BRAND: unique symbol = Symbol.for("household.brand");
export type Brand = "RateLimited" | "StatusGone" | "DownloadRefused" | "NotDone" | "MayHaveHappened" | "DoneThen";

/** Whether `value` carries `brand` (an instance of that class of `lib`'s, or of core's own). */
export function isBranded(value: unknown, brand: Brand): boolean {
  return !!value && typeof value === "object" && (value as { [HOUSEHOLD_BRAND]?: unknown })[HOUSEHOLD_BRAND] === brand;
}
