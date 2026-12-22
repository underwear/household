import type { Database } from "bun:sqlite";
import { HouseholdError } from "../core/errors";

/*
 * The database's schema, owner by owner (contract §4.3). The history every database had before owners
 * (`PRAGMA user_version`, infra/sqlite-schema.ts) is frozen: its last step made the table `owner_versions` and started
 * `core` there at 0. From then on each owner (Household's core now, each plugin later) has its own ordered list of
 * steps and its own version, the number of its steps a database has had: append only, never renumbered.
 *
 * Each owner's pending steps run in one transaction of their own, and its version is recorded in it: a step that
 * throws rolls back that owner's steps only, and the owners after it still migrate. A database whose version of an
 * owner is newer than the code's list is refused for that owner only: its data is left as it is, and the database
 * still opens. An owner the database has a version of but the code does not know (a plugin taken out) is left alone.
 */

/** Household's own owner: its schema after the frozen history (infra/sqlite-schema.ts `CORE_MIGRATIONS`). */
export const CORE_OWNER = "core";

/** One step of an owner's schema: SQL, or code given the database (inside the owner's transaction). */
export type OwnerMigration = string | ((db: Database) => void);

/** An owner's steps, in order. */
export interface OwnerMigrations {
  owner: string;
  migrations: readonly OwnerMigration[];
  /** Nothing runs without this owner's data (Household's core): a problem with it stops the database from opening. */
  required?: true;
}

/** What the registry left of an owner's data, and why: a newer version than the code knows, or a failed upgrade. */
export interface OwnerProblem {
  owner: string;
  kind: "newer" | "failed";
  /** The owner's version in the database, as it stays. */
  version: number;
  /** The version the code knows for it. */
  known: number;
  /** What to tell the owner, in their words. */
  error: HouseholdError;
}

/** How the owner's data is named to people: Household's own, or the part it belongs to. */
const dataOf = (owner: string, required: boolean | undefined) => (required ? "Household's own data" : `the data of ${owner}`);

export class MigrationRegistry {
  private readonly lists: readonly OwnerMigrations[];

  constructor(lists: readonly OwnerMigrations[]) {
    const seen = new Set<string>();
    for (const { owner } of lists) {
      if (!/^[a-z][a-z0-9-]*$/.test(owner)) throw new Error(`migration owner '${owner}': a lower-case name (letters, digits, -)`);
      if (seen.has(owner)) throw new Error(`migration owner '${owner}' is listed twice`);
      seen.add(owner);
    }
    this.lists = lists;
  }

  /** The owners, in the order they migrate. */
  owners(): string[] {
    return this.lists.map(({ owner }) => owner);
  }

  /** Each owner's version the database records (none before the frozen history made the table). */
  versions(db: Database): Map<string, number> {
    const table = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'owner_versions'").get();
    if (!table) return new Map();
    return new Map(db.query<{ owner: string; version: number }, []>("SELECT owner, version FROM owner_versions").all().map(({ owner, version }) => [owner, version]));
  }

  /**
   * What is to run for databases at `versions`, owner by owner: those behind the code. An owner ahead of it is
   * `newer` (nothing runs for it).
   */
  pending(versions: ReadonlyMap<string, number>): { owner: string; version: number; latest: number; newer?: true }[] {
    return this.lists.flatMap(({ owner, migrations }) => {
      const version = versions.get(owner) ?? 0;
      if (version === migrations.length) return [];
      return [{ owner, version, latest: migrations.length, ...(version > migrations.length ? { newer: true as const } : {}) }];
    });
  }

  /**
   * Brings every owner the code knows to its latest version, in order, each in its own transaction (the table
   * `owner_versions` is there: the frozen history's last step made it). Resolves to what it left behind; throws the
   * problem of a `required` owner (nothing after it runs).
   */
  migrate(db: Database): OwnerProblem[] {
    const problems: OwnerProblem[] = [];
    for (const { owner, migrations, required } of this.lists) {
      const problem = this.migrateOwner(db, owner, migrations, required);
      if (!problem) continue;
      if (required) throw problem.error;
      problems.push(problem);
    }
    return problems;
  }

  private migrateOwner(db: Database, owner: string, migrations: readonly OwnerMigration[], required: boolean | undefined): OwnerProblem | undefined {
    const version = db.query<{ version: number }, [string]>("SELECT version FROM owner_versions WHERE owner = ?").get(owner)?.version ?? 0;
    const known = migrations.length;
    const data = dataOf(owner, required);
    if (version > known) {
      const error = new HouseholdError(`${data} is version ${version}, newer than this Household knows (${known}): it is left as it is; update Household, or restore a backup from before`);
      return { owner, kind: "newer", version, known, error };
    }
    if (version === known) return undefined;
    try {
      db.transaction(() => {
        for (const step of migrations.slice(version)) {
          if (typeof step === "string") db.run(step);
          else step(db);
        }
        db.run("INSERT INTO owner_versions (owner, version) VALUES (?, ?) ON CONFLICT (owner) DO UPDATE SET version = excluded.version", [owner, known]);
      })();
      return undefined;
    } catch (cause) {
      const error = new HouseholdError(`${data} could not be upgraded from version ${version} to ${known} (${(cause as Error).message}): it is left as it was; the next start tries again`);
      return { owner, kind: "failed", version, known, error };
    }
  }
}
