import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { HouseholdError } from "../core/errors";

/*
 * Turn targets (p5-design.md §3.4 Targets, §5.2, M1, n4): which bot a plugin's scheduled turns are for, issued by core and
 * opaque to the plugin, which keeps only the id. A row is one plugin's target for one bot at one incarnation, so a bot
 * deleted and made again under its name never matches an old one. The table is the optional owner `plugin-host`'s (an
 * older Household leaves it alone and still opens the database); core alone writes it: as it issues a target, at a bot's
 * deletion, and at the host's start (the sweep).
 */

/** One target as core keeps it. */
export interface TurnTargetRow {
  id: string;
  plugin: string;
  house: string;
  bot: string;
  incarnation: string;
  createdAt: number;
}

/**
 * Where a plugin's rows from before targets are (`LegacyGrant.adoptFrom`, Household's registry): a table it was granted,
 * the columns naming a row's workspace and bot, and the one its target goes in (NULL until it has one). Core only reads it.
 */
export interface AdoptFrom {
  table: string;
  house: string;
  bot: string;
  target: string;
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

interface Row { id: string; plugin: string; house: string; bot: string; incarnation: string; created_at: number }

/** The words for a target that cannot be issued: the owner's table could not be made as the database opened. */
const MISSING = "scheduled turns cannot be given a bot now: Household's table of them is missing (see the start's log)";

export class TurnTargetStore {
  constructor(private readonly db: Database, private readonly now: () => number = Date.now) {}

  /** Whether the table is there: its owner's steps may have failed as the database opened (an optional owner). */
  private present(): boolean {
    return this.db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'turn_targets'").get() !== null;
  }

  /**
   * The id of `plugin`'s target for `bot` of `house` at `incarnation`: the one there is, else a new one (`tt_` and 32
   * random bytes, base64url). Idempotent by the table's unique index, so a bot creating and deleting tasks in a loop adds
   * no rows.
   */
  issue(plugin: string, house: string, bot: string, incarnation: string): string {
    if (!this.present()) throw new HouseholdError(MISSING);
    return this.db.transaction(() => {
      this.db.run("INSERT INTO turn_targets (id, plugin, house, bot, incarnation, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (plugin, house, bot, incarnation) DO NOTHING",
        [`tt_${randomBytes(32).toString("base64url")}`, plugin, house, bot, incarnation, this.now()]);
      return this.db.query<{ id: string }, [string, string, string, string]>("SELECT id FROM turn_targets WHERE plugin = ? AND house = ? AND bot = ? AND incarnation = ?").get(plugin, house, bot, incarnation)!.id;
    }).immediate();
  }

  /** The target `id` names, if there is one (none without the table). */
  get(id: string): TurnTargetRow | undefined {
    if (typeof id !== "string" || !this.present()) return undefined;
    const row = this.db.query<Row, [string]>("SELECT * FROM turn_targets WHERE id = ?").get(id);
    return row ? { id: row.id, plugin: row.plugin, house: row.house, bot: row.bot, incarnation: row.incarnation, createdAt: row.created_at } : undefined;
  }

  /**
   * A bot's deletion: every plugin's targets for it gone (core's deletion, in its transaction), of the incarnation the
   * deletion is for when it names one (as the other bot scopes), else of the name. Nothing without the table.
   */
  forget(house: string, bot: string, incarnation?: string): void {
    if (!this.present()) return;
    if (incarnation === undefined) this.db.run("DELETE FROM turn_targets WHERE house = ? AND bot = ?", [house, bot]);
    else this.db.run("DELETE FROM turn_targets WHERE house = ? AND bot = ? AND incarnation = ?", [house, bot, incarnation]);
  }

  /**
   * At the host's start: the rows whose incarnation is no longer live go (retired, or unknown: an older Household's
   * deletions after a downgrade, which did not know the table). A dormant incarnation (a bot from before incarnations,
   * out of the config with its home) is kept: put back, it is the same bot. How many went.
   */
  sweep(): number {
    if (!this.present()) return 0;
    return this.db.run("DELETE FROM turn_targets WHERE incarnation NOT IN (SELECT id FROM incarnations WHERE retired IS NULL)").changes;
  }

  /**
   * Whether `bot` of `house` still has a scheduled row without a target in the table `from` names (read only:
   * `SELECT 1 … WHERE <house> = ? AND <bot> = ? AND <target> IS NULL AND state = 'scheduled' LIMIT 1`). False for a
   * table or column not there, or a name that is no plain identifier: nothing is adopted then.
   */
  targetless(from: AdoptFrom, house: string, bot: string): boolean {
    if (![from.table, from.house, from.bot, from.target].every((name) => typeof name === "string" && IDENTIFIER.test(name))) return false;
    // Bracketed, not double-quoted: a name that is no column is an error (nothing adopted), never a string literal.
    try {
      return this.db.query<{ one: number }, [string, string]>(`SELECT 1 AS one FROM [${from.table}] WHERE [${from.house}] = ? AND [${from.bot}] = ? AND [${from.target}] IS NULL AND state = 'scheduled' LIMIT 1`).get(house, bot) !== null;
    } catch {
      return false;
    }
  }

  /** Every (workspace, bot) pair that still has scheduled rows without a target in `from` (read, never written). */
  targetlessPairs(from: AdoptFrom): { house: string; bot: string }[] {
    if (![from.table, from.house, from.bot, from.target].every((name) => typeof name === "string" && IDENTIFIER.test(name))) return [];
    try {
      return this.db.query<{ workspace: string; bot: string }, []>(`SELECT DISTINCT [${from.house}] AS workspace, [${from.bot}] AS bot FROM [${from.table}] WHERE [${from.target}] IS NULL AND state = 'scheduled' ORDER BY 1, 2`).all().map((row) => ({ house: row.workspace, bot: row.bot }));
    } catch {
      return [];
    }
  }

  /** How many rows there are for `bot` of `house` (tests, doctor). */
  countOf(house: string, bot: string): number {
    if (!this.present()) return 0;
    return this.db.query<{ n: number }, [string, string]>("SELECT count(*) AS n FROM turn_targets WHERE house = ? AND bot = ?").get(house, bot)!.n;
  }
}
