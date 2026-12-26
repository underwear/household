import type { Database } from "bun:sqlite";
import type { OwnerMigrations } from "./migration-registry";

/*
 * Inboxes' incarnations (P5.5): what Household keeps for an inbox (its polling state under `house.inboxes.v1.<house>/
 * <name>`) belongs to one generation of its id, handed out once and never again (AUTOINCREMENT); an inbox event queued
 * for a bot records the generation it came from, in a table of its own keyed by the message (core's `messages` is never
 * altered). An optional owner of its own, `inbox-host`: a Household that does not know it (v0.24 and before) leaves its
 * tables alone and still opens the database; core's own version is never touched by it. Whatever this owner could not
 * upgrade leaves inboxes unavailable, with words (`InboxIncarnationStore.inboxesProblem`), never judged by guesswork.
 */

export const INBOX_HOST_OWNER = "inbox-host";

/** The owner's steps: append only once shipped. */
export const INBOX_HOST_MIGRATIONS: readonly string[] = [
  // Each inbox with a polling state kept gets a generation, in key order; those keep the event ids they had before
  // (`legacy_ids`: the fingerprint and the source's id, no generation), so a continuing inbox never posts an item again.
  `CREATE TABLE inbox_incarnations (
    generation INTEGER PRIMARY KEY AUTOINCREMENT, house TEXT NOT NULL, inbox TEXT NOT NULL,
    legacy_ids INTEGER NOT NULL DEFAULT 0 CHECK (legacy_ids IN (0, 1)), UNIQUE (house, inbox));
  INSERT OR IGNORE INTO inbox_incarnations (house, inbox, legacy_ids)
    SELECT substr(rest, 1, instr(rest, '/') - 1), substr(rest, instr(rest, '/') + 1), 1
    FROM (SELECT key, substr(key, 18) AS rest FROM state WHERE substr(key, 1, 17) = 'house.inboxes.v1.')
    WHERE instr(rest, '/') > 1 AND length(rest) > instr(rest, '/') ORDER BY key;`,
  // The generation each inbox event queued for a bot came from, by message. One with none (queued before, or by an
  // older Household) is taken by its inbox's live generation at a start whose config has the inbox (`adoptLegacy`).
  `CREATE TABLE inbox_message_generations (message INTEGER PRIMARY KEY, generation INTEGER NOT NULL);`,
];

export const inboxHostMigrations = (): OwnerMigrations => ({ owner: INBOX_HOST_OWNER, migrations: INBOX_HOST_MIGRATIONS });

/** Whether the owner's tables are there at this Household's version (its steps ran, and no newer Household's left them). */
export function inboxHostReadable(db: Database): boolean {
  const table = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'owner_versions'").get();
  if (!table) return false;
  const version = db.query<{ version: number }, [string]>("SELECT version FROM owner_versions WHERE owner = ?").get(INBOX_HOST_OWNER)?.version;
  return version === INBOX_HOST_MIGRATIONS.length;
}
