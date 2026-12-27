import type { Database } from "bun:sqlite";
import { HouseholdError } from "../core/errors";
import type { StoredEventRow } from "./sqlite-store";

/*
 * The inbox events' journal (`inbox_events`, its audience `inbox_event_pets`, its search index `inbox_event_search`) is
 * plugin Inboxes' since P5.6, adopted in place (`LEGACY_GRANTS.inbox`): core never reaches it in its own work. These are
 * the only statements of core's that still do (P3.6, test/app/plugin-legacy.test.ts names this file), each for a reason
 * the plugin cannot carry:
 * - a deleted bot's audience rows, in the records' transaction, whether the plugin is on or not, and the names that have
 *   any (what a deletion's discovery counts, so a bot gone from the config by hand with nothing else left is still
 *   found: P5.6 review H4): releases through v0.25
 *   read them by name, so a purge left pending for the plugin, which a downgrade could not honour, would hand them to a
 *   new bot of the name (as the scheduled tasks' rows, `LegacyGrant.botRows`, P5.4 review H1, H2); never past a trigger
 *   hung on that table, which would run inside this statement judged by no guard;
 * - the upgrade's one-time state migrations from releases before inbox ids and texts were neutral (app/migrations.ts:
 *   an inbox's history moved with its renamed id, what was kept of an inbox suppressed), which run with household.yaml's
 *   own migration, before any plugin is on, and never again once done.
 */

/** A deleted bot's audience rows in the journal (its events stay the workspace's): refused in words past a trigger. */
export function forgetInboxAudience(db: Database, house: string, pet: string): void {
  const triggers = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'trigger' AND lower(tbl_name) = 'inbox_event_pets'").all();
  if (triggers.length && db.query<{ one: number }, [string, string]>("SELECT 1 AS one FROM inbox_event_pets WHERE pet = ? AND event IN (SELECT id FROM inbox_events WHERE house = ?) LIMIT 1").get(pet, house) !== null) {
    throw new HouseholdError(`inbox_event_pets holds rows of ${house}/${pet}, and the trigger${triggers.length === 1 ? "" : "s"} ${triggers.map((row) => row.name).join(", ")} hang${triggers.length === 1 ? "s" : ""} on it: Household does not delete them past a trigger it can't judge; the deletion waits, nothing of it deleted, until ${triggers.length === 1 ? "it is" : "they are"} dropped`);
  }
  db.run("DELETE FROM inbox_event_pets WHERE pet = ? AND event IN (SELECT id FROM inbox_events WHERE house = ?)", [pet, house]);
}

/** The bot names of workspace `house` that are an audience of any of its events (the event's workspace, never another's). */
export function inboxAudienceNames(db: Database, house: string): string[] {
  return db.query<{ pet: string }, [string]>("SELECT DISTINCT p.pet AS pet FROM inbox_event_pets p JOIN inbox_events e ON e.id = p.event WHERE e.house = ?").all(house).map((row) => row.pet);
}

/** Whether `pet` of `house` is an audience of any of its workspace's events. */
export function hasInboxAudience(db: Database, house: string, pet: string): boolean {
  return db.query<{ one: number }, [string, string]>("SELECT 1 AS one FROM inbox_event_pets p JOIN inbox_events e ON e.id = p.event WHERE p.pet = ? AND e.house = ? LIMIT 1").get(pet, house) !== null;
}

/** The upgrade's rename: inbox `from`'s history moved to `to` (inside the caller's transaction). */
export function renameInboxEvents(db: Database, house: string, from: string, to: string): void {
  db.run("UPDATE inbox_events SET inbox = ? WHERE house = ? AND inbox = ?", [to, house, from]);
}

/**
 * The upgrade's suppression of one inbox's events, a page at a time (`rewrite`: each row's fields as they are to be), the
 * search index following for those rows only (the old entry out, by the text it was indexed with, the new one in).
 */
export function suppressInboxEvents(db: Database, house: string, inbox: string, rewrite: (row: StoredEventRow) => StoredEventRow, page: number): number {
  let count = 0;
  type Event = StoredEventRow & { id: number };
  for (let after = 0; ;) {
    const rows = db.query<Event, [string, string, number, number]>("SELECT id, inbox_title, title, text, metadata, url FROM inbox_events WHERE house = ? AND inbox = ? AND id > ? ORDER BY id LIMIT ?").all(house, inbox, after, page);
    if (rows.length === 0) break;
    for (const row of rows) {
      const next = rewrite(row);
      // An external-content FTS entry is removed by the text it was indexed with: the row's current one, read above, so
      // the index must always follow the row in the same step.
      db.run("INSERT INTO inbox_event_search (inbox_event_search, rowid, title, text, metadata) VALUES ('delete', ?, ?, ?, ?)", [row.id, row.title, row.text, row.metadata]);
      db.run("UPDATE inbox_events SET inbox_title = ?, title = ?, text = ?, metadata = ?, url = ? WHERE id = ?", [next.inbox_title, next.title, next.text, next.metadata, next.url, row.id]);
      db.run("INSERT INTO inbox_event_search (rowid, title, text, metadata) VALUES (?, ?, ?, ?)", [row.id, next.title, next.text, next.metadata]);
      count++;
    }
    after = rows.at(-1)!.id;
  }
  return count;
}

/** What an inbox's latest archived event says of it (its kind, its title then), for the upgrade's renames. */
export function archivedInbox(db: Database, house: string, inbox: string): { kind: string; title: string } | undefined {
  return db.query<{ kind: string; title: string }, [string, string]>("SELECT source AS kind, inbox_title AS title FROM inbox_events WHERE house = ? AND inbox = ? ORDER BY id DESC LIMIT 1").get(house, inbox) ?? undefined;
}

/** Every inbox (by workspace and name) the journal holds events of, for the upgrade's renames and suppression. */
export function journalInboxes(db: Database): { house: string; inbox: string }[] {
  return db.query<{ house: string; inbox: string }, []>("SELECT DISTINCT house, inbox FROM inbox_events").all();
}
