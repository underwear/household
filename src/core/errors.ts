/** An expected, user-facing failure. The CLI prints its message without a stack trace. */
export class HouseholdError extends Error {}

/**
 * A failure only the owner may read: its message names host paths or files (the config, a lock, a backup). The web
 * and the CLI show it as they show a `HouseholdError`; a bot is never told it (it is no `HouseholdError`), only
 * that something failed, with a ref to the log.
 */
export class OwnerError extends Error {}
