import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { HouseholdError } from "../core/errors";
import { CORE_OWNER, newerDatabase } from "./migration-registry";
import { SCHEMA_VERSION } from "./sqlite-schema";
import { householdRegistry, type KeyListing, type KeyValueStore } from "./sqlite-store";

/*
 * Household's key-value records (the database's `state` table) for a command that runs with Household stopped, holding
 * its instance lock (`house key rm`): opened as it is, never created and never migrated (a migration is `house migrate`'s
 * or the daemon's, after its backup). What it writes there is what the daemon reads at its next start.
 */

/** The records at `database`, opened at their first use; closed by `close`. */
export class StateRecords implements KeyValueStore, Pick<KeyListing, "keysWithPrefix"> {
  private db?: Database;

  constructor(private readonly database: string) {}

  private open(): Database {
    if (this.db) return this.db;
    const cant = (why: string) => new HouseholdError(`Household's records (${this.database}) can't be used here (${why}): start Household and do this with it running`);
    if (!existsSync(this.database)) throw cant("there are none yet");
    let db: Database;
    try { db = new Database(this.database, { readwrite: true, create: false, strict: true }); } catch (error) { throw cant((error as NodeJS.ErrnoException).code ?? "they can't be opened"); }
    try {
      db.run("PRAGMA busy_timeout = 5000");
      db.run("PRAGMA synchronous = FULL");
      // One this Household refuses to start on (a newer schema, or Household's own data newer than it knows) is never
      // written here: its next start could not finish what was recorded. Checked as the daemon's start checks it.
      const schema = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
      if (schema > SCHEMA_VERSION) throw newerDatabase(this.database, `schema ${schema}`);
      const registry = householdRegistry();
      const core = registry.pending(registry.versions(db)).find((owner) => owner.newer && owner.owner === CORE_OWNER);
      if (core) throw newerDatabase(this.database, `Household's own data at version ${core.version}`);
      const table = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'state'").get();
      if (!table) throw cant("they hold no records table");
    } catch (error) {
      db.close();
      throw error instanceof HouseholdError ? error : cant("they can't be read");
    }
    this.db = db;
    return db;
  }

  get(key: string): string | undefined {
    return this.open().query<{ value: string }, [string]>("SELECT value FROM state WHERE key = ?").get(key)?.value;
  }

  set(key: string, value: string): void {
    this.open().run("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [key, value]);
  }

  delete(key: string): void {
    this.open().run("DELETE FROM state WHERE key = ?", [key]);
  }

  keysWithPrefix(prefix: string): string[] {
    return this.open().query<{ key: string }, [number, string]>("SELECT key FROM state WHERE substr(key, 1, ?) = ? ORDER BY key").all(prefix.length, prefix).map((row) => row.key);
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }
}
