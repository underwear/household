import type { Database } from "bun:sqlite";
import { HouseholdError } from "../core/errors";

/*
 * A bot's rows in tables a plugin keeps from before it was one (`LegacyGrant.botRows`, p5-design.md §5.8; the P5.4
 * review's H1 and H2): an older Household still reads them by name, so they are the records' as much as the plugin's.
 * Core lists the names that have such rows (a deletion's leftovers, whether the plugin is on, off, failed or never
 * activated) and deletes a deleted bot's rows at its deletion (`SqliteStore.forgetBot`), in the records' transaction, on
 * or off: no name-wide purge is ever left pending for later, which a downgrade could not honour and an upgrade after it
 * would turn on the new bot of the name.
 */

/**
 * Where a plugin's legacy rows name their bot: a table with a workspace and a bot column; `dependents`, tables whose rows
 * belong to one of its rows by `column` (= its `key`), deleted with them.
 */
export interface LegacyBotRows {
  table: string;
  house: string;
  bot: string;
  key?: string;
  dependents?: readonly { table: string; column: string }[];
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const plain = (name: unknown): name is string => typeof name === "string" && IDENTIFIER.test(name);

/**
 * The tables there are now, by name in lower case: SQLite matches names case-insensitively (ASCII), while its catalog
 * keeps each as it was declared (`CRON_JOBS`), so every lookup here compares lower case (P5.4 re-review, M12).
 */
const tablesOf = (db: Database) => new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name.toLowerCase()));
/** Whether `tables` (lower case) holds `name`, as SQLite resolves it (a registry's names are lower case: `plain`). */
const has = (tables: ReadonlySet<string>, name: string) => tables.has(name);

/**
 * `rows` whose own table is there, its names plain identifiers (they are put in SQL text): what is counted, whatever
 * its dependents (a damaged or changed schema never hides a bot's rows from a deletion's checks). A grant whose table is
 * not there at all is no one's.
 */
function parents(db: Database, rows: readonly LegacyBotRows[]): LegacyBotRows[] {
  const tables = tablesOf(db);
  return rows.filter((each) => plain(each.table) && plain(each.house) && plain(each.bot) && has(tables, each.table));
}

/** The bot names of `house` with rows in the legacy tables. */
export function legacyBotNames(db: Database, rows: readonly LegacyBotRows[], house: string): string[] {
  return [...new Set(parents(db, rows).flatMap((each) => db.query<{ bot: string }, [string]>(`SELECT DISTINCT ${each.bot} AS bot FROM ${each.table} WHERE ${each.house} = ?`).all(house).map((row) => row.bot)))];
}

/** Whether `bot` of `house` has rows in the legacy tables. */
export function hasLegacyBotRows(db: Database, rows: readonly LegacyBotRows[], house: string, bot: string): boolean {
  return parents(db, rows).some((each) => db.query<{ one: number }, [string, string]>(`SELECT 1 AS one FROM ${each.table} WHERE ${each.house} = ? AND ${each.bot} = ? LIMIT 1`).get(house, bot) !== null);
}

/**
 * `bot` of `house`'s rows in the legacy tables, and their dependents', deleted (inside the caller's transaction). When it
 * has rows whose dependents' table is missing or unnamed (a known schema incomplete: damaged, or changed by hand), the
 * deletion is refused in words, nothing deleted, so it stays pending and tried again rather than leave rows a later
 * repair would show a new bot of the name (P5.4 re-review, M10).
 */
export function forgetLegacyBotRows(db: Database, rows: readonly LegacyBotRows[], house: string, bot: string): void {
  const tables = tablesOf(db);
  for (const each of parents(db, rows)) {
    const dependents = each.dependents ?? [];
    const missing = dependents.filter((dependent) => !plain(dependent.table) || !plain(dependent.column) || !has(tables, dependent.table)).map((dependent) => String(dependent.table));
    const keyless = dependents.length > 0 && !plain(each.key);
    if (missing.length || keyless) {
      // Nothing of the bot's there: nothing to delete, nothing left behind.
      if (db.query<{ one: number }, [string, string]>(`SELECT 1 AS one FROM ${each.table} WHERE ${each.house} = ? AND ${each.bot} = ? LIMIT 1`).get(house, bot) === null) continue;
      throw new HouseholdError(`${each.table} holds rows of ${house}/${bot}, but ${missing.length ? `the table${missing.length === 1 ? "" : "s"} ${missing.join(", ")} that go${missing.length === 1 ? "es" : ""} with it ${missing.length === 1 ? "is" : "are"} missing` : "it names no key for the rows that go with it"}: the deletion waits, nothing of it deleted, until the database is repaired (restore a backup, or ask for help)`);
    }
    // A trigger on any of them would run inside this deletion, judged by no guard: refused, nothing deleted, the deletion
    // left waiting until it is dropped (P5.4 re-review, M9). Only when the bot has rows to delete (a trigger fires per row).
    const named = new Set([each.table, ...dependents.map((dependent) => dependent.table)].map((table) => table.toLowerCase()));
    const triggers = db.query<{ name: string; tbl: string }, []>("SELECT name, tbl_name AS tbl FROM sqlite_master WHERE type = 'trigger'").all().filter((row) => named.has(row.tbl.toLowerCase())).map((row) => row.name);
    if (triggers.length && db.query<{ one: number }, [string, string]>(`SELECT 1 AS one FROM ${each.table} WHERE ${each.house} = ? AND ${each.bot} = ? LIMIT 1`).get(house, bot) !== null) {
      throw new HouseholdError(`${each.table} holds rows of ${house}/${bot}, and the trigger${triggers.length === 1 ? "" : "s"} ${triggers.join(", ")} hang${triggers.length === 1 ? "s" : ""} on its tables: Household does not delete them past a trigger it can't judge; the deletion waits, nothing of it deleted, until ${triggers.length === 1 ? "it is" : "they are"} dropped`);
    }
    for (const dependent of dependents) {
      db.run(`DELETE FROM ${dependent.table} WHERE ${dependent.column} IN (SELECT ${each.key} FROM ${each.table} WHERE ${each.house} = ? AND ${each.bot} = ?)`, [house, bot]);
    }
    db.run(`DELETE FROM ${each.table} WHERE ${each.house} = ? AND ${each.bot} = ?`, [house, bot]);
  }
}
