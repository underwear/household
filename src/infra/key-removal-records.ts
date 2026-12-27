import type { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import { openReadOnly } from "./history-store";

/*
 * What has no daemon to ask (the CLI's changes while Household is stopped, under its lock): whether a removed key's
 * sign-in is still to be deleted, read from the daemon's records (`<source>.delete.v1.<key>`, app/key-deletions.ts), so a
 * key of that name is refused offline as it is online (p6-design.md §4.11).
 */

/**
 * Whether any of `sources` has a pending deletion of key `key` in database `path`; `unknown` (with why) when that
 * can't be told. No database at all: none.
 */
export function pendingKeyRemoval(path: string, key: string, sources: readonly string[]): { pending: boolean } | { unknown: string } {
  let there: boolean;
  try { there = lstatSync(path, { throwIfNoEntry: false }) !== undefined; } catch { return { unknown: "its database can't be looked up" }; }
  if (!there) {
    const left = ["-wal", "-shm", "-journal"].filter((suffix) => { try { return lstatSync(`${path}${suffix}`, { throwIfNoEntry: false }) !== undefined; } catch { return true; } });
    return left.length ? { unknown: `its database is gone but its ${left.join(", ")} ${left.length === 1 ? "is" : "are"} there` } : { pending: false };
  }
  let db: Database;
  try { db = openReadOnly(path); } catch { return { unknown: "its database can't be opened" }; }
  try {
    if (!db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'state'").get()) return { pending: false };
    const found = db.query<{ key: string }, [string]>("SELECT key FROM state WHERE key = ?");
    return { pending: sources.some((source) => found.get(`${source}.delete.v1.${key}`) !== null) };
  } catch {
    return { unknown: "its database can't be read" };
  } finally { db.close(); }
}
