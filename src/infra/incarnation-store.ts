import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";

/** The roles an incarnation is of: a scout run needs none, its run id is never reused. */
export type IncarnationRole = "bot" | "sideworker";

/**
 * One life of an agent under a name: what binds what it owns (a home, a sideworker, a pending change) to it, not to the
 * name. `historyFloor`: where its chat history starts, the key (`chat_messages.id`) of the newest chat record when it
 * was made; only records after it are its own. 0: all of them (one from before incarnations, or the backfill's).
 * Sound because chat record keys are never reused: no chat record is ever deleted (test/infra/sqlite-store.test.ts).
 */
export interface Incarnation { id: string; house: string; name: string; role: IncarnationRole; parent?: string; created: string; retired?: string; dormant?: true; historyFloor: number }

/** Where a new incarnation's chat history starts: after every record there is (`now`), or at the start (`all`, the backfill's). */
export type HistoryStart = "now" | "all";

interface Row { id: string; house: string; name: string; role: string; parent: string | null; created: string; retired: string | null; dormant: number; history_floor: number }
const toIncarnation = (row: Row): Incarnation => ({ id: row.id, house: row.house, name: row.name, role: row.role as IncarnationRole, ...(row.parent ? { parent: row.parent } : {}), created: row.created, ...(row.retired ? { retired: row.retired } : {}), ...(row.dormant ? { dormant: true as const } : {}), historyFloor: row.history_floor });

/**
 * Agents' incarnations, kept in the database: a name resolves to its live one (`current`); a deletion retires it, and a
 * name taken again gets a new one, never the old. Ids are random and never reused.
 */
export class IncarnationStore {
  constructor(private readonly db: Database) {}

  /** The name's live incarnation, if any. */
  current(house: string, name: string): Incarnation | undefined {
    const row = this.db.query<Row, [string, string]>("SELECT * FROM incarnations WHERE house = ? AND name = ? AND retired IS NULL AND dormant = 0").get(house, name);
    return row ? toIncarnation(row) : undefined;
  }

  /** The name's dormant incarnation, if any (a bot from before incarnations, out of the config). */
  dormant(house: string, name: string): Incarnation | undefined {
    const row = this.db.query<Row, [string, string]>("SELECT * FROM incarnations WHERE house = ? AND name = ? AND retired IS NULL AND dormant = 1").get(house, name);
    return row ? toIncarnation(row) : undefined;
  }

  /** Whether the name had an incarnation that is retired now (it was deleted, or a sideworker under it closed). */
  hasRetired(house: string, name: string): boolean {
    return this.db.query<{ one: number }, [string, string]>("SELECT 1 AS one FROM incarnations WHERE house = ? AND name = ? AND retired IS NOT NULL LIMIT 1").get(house, name) !== null;
  }

  /**
   * Where the chat history of the agent under the name now starts (`Incarnation.historyFloor`): only records with a key
   * above it are its own. Its live (or dormant) incarnation's; 0 for a name that never had one (a scout run: its id is
   * never reused); undefined, so nothing is shown, for a name whose every incarnation is retired (fail closed).
   */
  historyFloor(house: string, name: string): number | undefined {
    const held = this.held(house, name);
    if (held) return held.historyFloor;
    return this.hasRetired(house, name) ? undefined : 0;
  }

  /** The name's live or dormant incarnation: the one a deletion of it targets. */
  held(house: string, name: string): Incarnation | undefined { return this.current(house, name) ?? this.dormant(house, name); }

  /** A bot from before incarnations, out of the config, with its home: recorded dormant (the backfill). */
  recordDormant(house: string, name: string): Incarnation {
    const id = randomBytes(12).toString("hex");
    this.db.run("INSERT INTO incarnations (id, house, name, role, dormant) VALUES (?, ?, ?, 'bot', 1)", [id, house, name]);
    return this.byId(id)!;
  }

  /** A dormant incarnation live again: its bot put back is the same bot, with its home. */
  revive(id: string): void { this.db.run("UPDATE incarnations SET dormant = 0 WHERE id = ? AND retired IS NULL", [id]); }

  /** The name's latest incarnation, live or retired (what the name was last). */
  last(house: string, name: string): Incarnation | undefined {
    const row = this.db.query<Row, [string, string]>("SELECT * FROM incarnations WHERE house = ? AND name = ? ORDER BY created DESC, rowid DESC LIMIT 1").get(house, name);
    return row ? toIncarnation(row) : undefined;
  }

  byId(id: string): Incarnation | undefined {
    const row = this.db.query<Row, [string]>("SELECT * FROM incarnations WHERE id = ?").get(id);
    return row ? toIncarnation(row) : undefined;
  }

  /**
   * The name's live incarnation of `role`, made now when it has none (with `parent`, a sideworker's), its chat history
   * starting as `history` says. One live of another role: undefined.
   */
  ensure(house: string, name: string, role: IncarnationRole, parent?: string, history: HistoryStart = "now"): Incarnation | undefined {
    return this.db.transaction(() => {
      const live = this.current(house, name);
      if (live) return live.role === role ? live : undefined;
      if (this.dormant(house, name)) return undefined; // revived, never replaced
      const id = randomBytes(12).toString("hex");
      const floor = history === "all" ? 0 : this.db.query<{ floor: number }, []>("SELECT COALESCE(MAX(id), 0) AS floor FROM chat_messages").get()!.floor;
      this.db.run("INSERT INTO incarnations (id, house, name, role, parent, history_floor) VALUES (?, ?, ?, ?, ?, ?)", [id, house, name, role, parent ?? null, floor]);
      return this.byId(id)!;
    }).immediate();
  }

  /** A sideworker's incarnation from before incarnations were kept, closed already: recorded retired (the backfill). */
  recordRetired(house: string, name: string, role: IncarnationRole, parent?: string): Incarnation {
    const id = randomBytes(12).toString("hex");
    this.db.run("INSERT INTO incarnations (id, house, name, role, parent, retired) VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ'))", [id, house, name, role, parent ?? null]);
    return this.byId(id)!;
  }

  /** Whether the incarnation is live (neither retired nor dormant). */
  live(id: string): boolean { const found = this.byId(id); return !!found && found.retired === undefined && !found.dormant; }

  /** The incarnation that owns the home under the name, as recorded. */
  owner(house: string, name: string): string | undefined {
    return this.db.query<{ incarnation: string }, [string, string]>("SELECT incarnation FROM home_owners WHERE house = ? AND name = ?").get(house, name)?.incarnation;
  }

  /**
   * The home under the name recorded as `id`'s: when it has no owner, or its owner is retired. A live or dormant other
   * owner keeps it. Resolves to the owner after. Callers never take up a retired owner's home that is still there
   * (the daemon deletes it first, keeping its files): only the record of one gone.
   */
  claim(house: string, name: string, id: string): string {
    return this.db.transaction(() => {
      const owner = this.owner(house, name);
      const holder = owner === undefined ? undefined : this.byId(owner);
      if (owner !== undefined && owner !== id && holder && holder.retired === undefined) return owner; // live or dormant: its own
      this.db.run("INSERT INTO home_owners (house, name, incarnation) VALUES (?, ?, ?) ON CONFLICT (house, name) DO UPDATE SET incarnation = excluded.incarnation", [house, name, id]);
      return id;
    }).immediate();
  }

  /** The home under the name is no longer `id`'s (it was moved into an archive, or set aside): no record. */
  release(house: string, name: string, id: string): void {
    this.db.run("DELETE FROM home_owners WHERE house = ? AND name = ? AND incarnation = ?", [house, name, id]);
  }

  /** Retired for good: the name resolves to it no more (idempotent). */
  retire(id: string): void {
    this.db.run("UPDATE incarnations SET retired = strftime('%Y-%m-%dT%H:%M:%fZ') WHERE id = ? AND retired IS NULL", [id]);
  }

  /** The workspace's live and dormant incarnations. */
  ofHouse(house: string): Incarnation[] {
    return this.db.query<Row, [string]>("SELECT * FROM incarnations WHERE house = ? AND retired IS NULL ORDER BY created, rowid").all(house).map(toIncarnation);
  }
  /** Every live incarnation of the role. */
  liveOf(role: IncarnationRole): Incarnation[] {
    return this.db.query<Row, [string]>("SELECT * FROM incarnations WHERE role = ? AND retired IS NULL AND dormant = 0 ORDER BY created, rowid").all(role).map(toIncarnation);
  }
  /** The sideworker incarnations a parent incarnation spawned, live or retired. */
  children(parent: string): Incarnation[] {
    return this.db.query<Row, [string]>("SELECT * FROM incarnations WHERE parent = ? ORDER BY created, rowid").all(parent).map(toIncarnation);
  }
}
