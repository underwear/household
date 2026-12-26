import type { Database } from "bun:sqlite";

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

/** `rows` with every name a plain identifier (they are put in SQL text), and only of tables there are; others left out. */
function usable(db: Database, rows: readonly LegacyBotRows[]): LegacyBotRows[] {
  const tables = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
  const plain = (name: unknown) => typeof name === "string" && IDENTIFIER.test(name);
  return rows.filter((each) => plain(each.table) && plain(each.house) && plain(each.bot) && tables.has(each.table)
    && (each.dependents ?? []).every((dependent) => plain(dependent.table) && plain(dependent.column) && tables.has(dependent.table))
    && (each.dependents === undefined || each.dependents.length === 0 || plain(each.key)));
}

/** The bot names of `house` with rows in the legacy tables. */
export function legacyBotNames(db: Database, rows: readonly LegacyBotRows[], house: string): string[] {
  return [...new Set(usable(db, rows).flatMap((each) => db.query<{ bot: string }, [string]>(`SELECT DISTINCT ${each.bot} AS bot FROM ${each.table} WHERE ${each.house} = ?`).all(house).map((row) => row.bot)))];
}

/** Whether `bot` of `house` has rows in the legacy tables. */
export function hasLegacyBotRows(db: Database, rows: readonly LegacyBotRows[], house: string, bot: string): boolean {
  return usable(db, rows).some((each) => db.query<{ one: number }, [string, string]>(`SELECT 1 AS one FROM ${each.table} WHERE ${each.house} = ? AND ${each.bot} = ? LIMIT 1`).get(house, bot) !== null);
}

/** `bot` of `house`'s rows in the legacy tables, and their dependents', deleted (inside the caller's transaction). */
export function forgetLegacyBotRows(db: Database, rows: readonly LegacyBotRows[], house: string, bot: string): void {
  for (const each of usable(db, rows)) {
    for (const dependent of each.dependents ?? []) {
      db.run(`DELETE FROM ${dependent.table} WHERE ${dependent.column} IN (SELECT ${each.key} FROM ${each.table} WHERE ${each.house} = ? AND ${each.bot} = ?)`, [house, bot]);
    }
    db.run(`DELETE FROM ${each.table} WHERE ${each.house} = ? AND ${each.bot} = ?`, [house, bot]);
  }
}
