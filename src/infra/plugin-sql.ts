import type { Database, SQLQueryBindings } from "bun:sqlite";
import { HouseholdError } from "../core/errors";
import type { PluginMigration, PluginSql } from "../core/plugin";
import { MigrationRegistry, sqlTokens, type OwnerMigration, type OwnerProblem, type StepDatabase } from "./migration-registry";

/*
 * A plugin's storage (p3-design.md §4, grant `storage`): Household's own database, through a guard that lets the plugin
 * name only its own schema objects (`p_<id>_*`, and the legacy names its id keeps), at run time and in its migration
 * steps alike. The guard reads each statement's text as SQLite's tokens (`sqlTokens`) and refuses:
 * - any statement but SELECT, VALUES, WITH, INSERT, REPLACE, UPDATE, DELETE, CREATE, DROP and ALTER (so ATTACH, DETACH,
 *   PRAGMA, VACUUM, ANALYZE, REINDEX, EXPLAIN and transaction control), and ROLLBACK anywhere (`OR ROLLBACK`);
 * - any name of SQLite's own (`sqlite_*`), wherever it stands;
 * - a table read that is not the plugin's: after FROM, JOIN, a comma of a FROM list (a comma join), inside a parenthesised
 *   join, after IN (`x IN table`), in CTE bodies and subqueries; a table-valued function but `json_each`/`json_tree`;
 * - a write or schema change on anything not its own: INSERT/REPLACE INTO, UPDATE, DELETE FROM (a CTE's name never
 *   counts there: SQLite takes the real table), CREATE TABLE/VIRTUAL TABLE/INDEX/TRIGGER/VIEW and what an index or
 *   trigger is ON, DROP, ALTER TABLE and its RENAME TO, REFERENCES, an FTS table's external `content=`;
 * - a CTE named like another's table (the name a read would then fall back to), another database's name (`other.t`),
 *   a virtual table module but FTS3/4/5 and R*Tree, and any character outside ASCII that is not quoted (SQLite reads
 *   one as part of a name, the tokens would not).
 * Every statement of a text split by `;` is checked; `query` takes one. A trigger's body is checked statement by
 * statement. An FTS table's shadow tables (`<fts>_data`, …) are their table's owner's.
 *
 * This catches a plugin's honest mistakes; it is no boundary against a plugin's code, which runs as Household (§7.1).
 */

/** Whose schema objects a plugin's SQL may name. */
export interface SqlScope {
  /** The plugin's label, for the owner's words. */
  label: string;
  /** Its own objects' prefix (`p_<id>_`). */
  prefix: string;
  /** Whether a schema object (its name in lower case) is the plugin's own. */
  own(name: string): boolean;
}

/** A plugin's SQL refused by the guard: what it named, never the statement (which may hold values). */
export class PluginSqlRefused extends HouseholdError {}

/** The shadow tables of FTS3/4/5 and R*Tree tables, by suffix: their virtual table's owner's. */
const SHADOW_SUFFIXES = ["_data", "_idx", "_content", "_docsize", "_config", "_segments", "_segdir", "_stat", "_node", "_rowid", "_parent"];
/** The virtual table modules a plugin may make tables of. */
const MODULES = new Set(["fts3", "fts4", "fts5", "rtree"]);
/** The table-valued functions a plugin may read from. */
const TABLE_FUNCTIONS = new Set(["json_each", "json_tree"]);
/** The statements a plugin may run (their first word, after a WITH clause for the first five). */
const READ_WRITE = new Set(["SELECT", "VALUES", "INSERT", "REPLACE", "UPDATE", "DELETE"]);
const SCHEMA = new Set(["CREATE", "DROP", "ALTER"]);
/** The words that end a FROM list at its own depth (not ON: a comma after a join's constraint joins again, `a JOIN b ON … , c`). */
const FROM_ENDS = new Set(["WHERE", "GROUP", "HAVING", "WINDOW", "ORDER", "LIMIT", "UNION", "INTERSECT", "EXCEPT", "RETURNING"]);

/**
 * Whose a name is, for a plugin: `prefix`'s (but a longer prefix of another installed plugin's: `p_a_b_` is `a-b`'s, not
 * `a`'s), one of `legacy` (the tables and objects its id keeps from before it was a plugin), or the shadow table of a
 * legacy table.
 */
export function ownership(prefix: string, legacy: readonly string[], others: readonly string[] = []): (name: string) => boolean {
  const kept = new Set(legacy.map((name) => name.toLowerCase()));
  const longer = others.map((each) => each.toLowerCase()).filter((each) => each.length > prefix.length && each.startsWith(prefix));
  return (name) => {
    const lower = name.toLowerCase();
    if (lower.startsWith(prefix)) return !longer.some((each) => lower.startsWith(each));
    if (kept.has(lower)) return true;
    return SHADOW_SUFFIXES.some((suffix) => lower.endsWith(suffix) && kept.has(lower.slice(0, -suffix.length)));
  };
}

type Token = ReturnType<typeof sqlTokens>[number];

/** A name as SQLite reads it from a token: a word, or quoted text without its quotes (`'t'` too: SQLite takes it as a name there). */
function unquoted(token: Token | undefined): string | undefined {
  if (!token) return undefined;
  if (token.kind === "word") return token.text.toLowerCase();
  if (token.kind !== "quoted") return undefined;
  const open = token.text[0]!;
  const close = open === "[" ? "]" : open;
  const inner = token.text.slice(1, token.text.endsWith(close) && token.text.length > 1 ? -1 : undefined);
  return (open === "[" ? inner : inner.split(close + close).join(close)).toLowerCase();
}

/** A name as the owner reads it in a refusal: short, printable. */
const shown = (name: string) => JSON.stringify(name.replace(/[^\x20-\x7e]/g, "?").slice(0, 64));

/** Throws when `sql` has a character outside ASCII that is neither quoted nor in a comment (the tokens' rules). */
function asciiOutsideQuotes(sql: string): void {
  let at = 0;
  while (at < sql.length) {
    const char = sql[at]!;
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      const close = char === "[" ? "]" : char;
      let end = at + 1;
      while (end < sql.length && !(sql[end] === close && (close === "]" || sql[end + 1] !== close))) end += sql[end] === close ? 2 : 1;
      at = end + 1;
    } else if (sql.startsWith("--", at)) {
      const end = sql.indexOf("\n", at);
      at = end < 0 ? sql.length : end;
    } else if (sql.startsWith("/*", at)) {
      const end = sql.indexOf("*/", at + 2);
      at = end < 0 ? sql.length : end + 2;
    } else {
      if (char.charCodeAt(0) > 0x7e) throw new PluginSqlRefused("a plugin's SQL has a character outside ASCII that is not quoted: quote such a name, or bind such a value");
      at++;
    }
  }
}

/** The statements of a text: split at `;`, but inside a trigger's BEGIN … END (whose CASE … END nest). */
function statementsOf(tokens: Token[]): Token[][] {
  const out: Token[][] = [];
  let current: Token[] = [];
  let body = false, done = false, depth = 0;
  for (const [index, token] of tokens.entries()) {
    const after = tokens[index - 1]?.text;
    const word = token.kind === "word" && after !== "." ? token.text.toUpperCase() : undefined;
    if (body) {
      current.push(token);
      if (word === "CASE") depth++;
      else if (word === "END" && depth > 0) depth--;
      else if (word === "END") body = false;
      continue;
    }
    if (token.kind === "other" && token.text === ";") {
      if (current.length) out.push(current);
      current = [];
      done = false;
      continue;
    }
    current.push(token);
    if (word === "BEGIN" && !done && isTrigger(current) && after?.toUpperCase() !== "OF" && after !== ",") {
      body = done = true;
      depth = 0;
    }
  }
  if (current.length) out.push(current);
  return out;
}

/** Whether a statement's first words are CREATE [TEMP|TEMPORARY] TRIGGER. */
function isTrigger(tokens: Token[]): boolean {
  const words = tokens.slice(0, 3).map((token) => (token.kind === "word" ? token.text.toUpperCase() : ""));
  return words[0] === "CREATE" && (words[1] === "TRIGGER" || ((words[1] === "TEMP" || words[1] === "TEMPORARY") && words[2] === "TRIGGER"));
}

/** One statement's check, with its tokens' helpers. */
class StatementCheck {
  private readonly ctes = new Set<string>();

  constructor(private readonly tokens: Token[], private readonly scope: SqlScope, private readonly schema: ReadonlySet<string>) {}

  private refuse(words: string): never {
    throw new PluginSqlRefused(`plugin ${this.scope.label}'s SQL: ${words}`);
  }

  /** The keyword at `i` in upper case (a word, not after a dot: `new.end` is a column). */
  private word(i: number): string | undefined {
    const token = this.tokens[i];
    return token?.kind === "word" && this.tokens[i - 1]?.text !== "." ? token.text.toUpperCase() : undefined;
  }

  private is(i: number, text: string): boolean {
    const token = this.tokens[i];
    return token?.kind === "other" && token.text === text;
  }

  /** The name at `i`, maybe `schema.name` (main or temp only): the name, and the index after it. */
  private qualified(i: number): { name: string; next: number } | undefined {
    const first = unquoted(this.tokens[i]);
    if (first === undefined) return undefined;
    if (this.is(i + 1, ".")) {
      const second = unquoted(this.tokens[i + 2]);
      if (second === undefined) return undefined;
      if (first !== "main" && first !== "temp") this.refuse(`it names another database (${shown(first)}): a plugin reaches only Household's`);
      return { name: second, next: i + 3 };
    }
    return { name: first, next: i + 1 };
  }

  /** The index after the parentheses opening at `i`. */
  private skipParens(i: number): number {
    let depth = 0;
    for (let at = i; at < this.tokens.length; at++) {
      if (this.is(at, "(")) depth++;
      else if (this.is(at, ")") && --depth === 0) return at + 1;
    }
    return this.tokens.length;
  }

  private ownOnly(name: string, what: string): void {
    if (!this.scope.own(name)) this.refuse(`${what} ${shown(name)} is not its own: its tables are named ${this.scope.prefix}…`);
  }

  /** A name a statement writes or changes, at `i`: the plugin's own, whatever a CTE is called. */
  private target(i: number, what: string): number {
    const found = this.qualified(i);
    if (!found) this.refuse(`it is not clear which ${what} it means`);
    this.ownOnly(found.name, what);
    return found.next;
  }

  /** A table read at `i` (after FROM, JOIN, a comma join, IN): its own, or a CTE's; a table-valued function of the few. */
  private read(i: number): number {
    const found = this.qualified(i)!;
    if (this.is(found.next, "(")) {
      if (!TABLE_FUNCTIONS.has(found.name)) this.refuse(`the table-valued function ${shown(found.name)} is not one a plugin may read (json_each, json_tree)`);
    } else if (!this.ctes.has(found.name)) this.ownOnly(found.name, "the table");
    return found.next;
  }

  check(allowed: ReadonlySet<string> | undefined): void {
    const { tokens } = this;
    for (const token of tokens) {
      if (token.kind === "word" && token.text.toUpperCase() === "ROLLBACK") this.refuse("ROLLBACK ends a transaction under Household: use storage.transaction");
      const name = token.kind === "word" || (token.kind === "quoted" && token.text[0] !== "'") ? unquoted(token) : undefined;
      if (name?.startsWith("sqlite_")) this.refuse(`it names ${shown(name)}, SQLite's own`);
    }
    this.collectCtes();
    let start = 0;
    if (this.word(0) === "WITH") start = this.afterWith(0);
    const verb = this.word(start);
    if (verb === undefined || !(READ_WRITE.has(verb) || (start === 0 && SCHEMA.has(verb))) || (allowed && !allowed.has(verb))) {
      this.refuse(`${verb === undefined ? "a statement it cannot read" : `${shown(verb)} statements`} are not a plugin's: it reaches only its own tables`);
    }
    for (let i = 0; i < tokens.length; i++) if (this.word(i) === "REFERENCES") this.target(i + 1, "the table it references,");
    if (verb === "CREATE" && isTrigger(tokens)) { this.trigger(); return; }
    this.statement(verb, start);
    this.reads(0, tokens.length);
  }

  /** Every CTE name of the statement (any WITH, at any depth): none may be another's table's name. */
  private collectCtes(): void {
    for (let i = 0; i < this.tokens.length; i++) {
      if (this.word(i) !== "WITH") continue;
      this.afterWith(i);
    }
    for (const name of this.ctes) if (this.schema.has(name) && !this.scope.own(name)) this.refuse(`its WITH clause names ${shown(name)}, which is another's table`);
  }

  /** The index after the CTE list of the WITH at `i`, its names collected. */
  private afterWith(i: number): number {
    let at = i + 1;
    if (this.word(at) === "RECURSIVE") at++;
    for (;;) {
      const name = unquoted(this.tokens[at]);
      if (name === undefined) return at;
      this.ctes.add(name);
      at++;
      if (this.is(at, "(")) at = this.skipParens(at);
      if (this.word(at) !== "AS") return at;
      at++;
      if (this.word(at) === "NOT") at++;
      if (this.word(at) === "MATERIALIZED") at++;
      if (this.is(at, "(")) at = this.skipParens(at);
      if (!this.is(at, ",")) return at;
      at++;
    }
  }

  private ifNotExists(at: number): number {
    return this.word(at) === "IF" && this.word(at + 1) === "NOT" && this.word(at + 2) === "EXISTS" ? at + 3 : at;
  }

  /** What a statement writes or changes, by its verb at `i`. */
  private statement(verb: string, i: number): void {
    if (verb === "INSERT" || verb === "REPLACE") {
      let at = i + 1;
      if (verb === "INSERT" && this.word(at) === "OR") at += 2;
      if (this.word(at) !== "INTO") this.refuse("it is not clear which table it writes");
      this.target(at + 1, "the table");
    } else if (verb === "UPDATE") {
      this.target(this.word(i + 1) === "OR" ? i + 3 : i + 1, "the table");
    } else if (verb === "DELETE") {
      if (this.word(i + 1) !== "FROM") this.refuse("it is not clear which table it deletes from");
      this.target(i + 2, "the table");
    } else if (verb === "CREATE") {
      let at = i + 1;
      if (this.word(at) === "TEMP" || this.word(at) === "TEMPORARY") at++;
      if (this.word(at) === "UNIQUE") at++;
      const kind = this.word(at);
      if (kind === "TABLE" || kind === "VIEW") this.target(this.ifNotExists(at + 1), kind === "TABLE" ? "the table" : "the view");
      else if (kind === "INDEX") {
        const next = this.target(this.ifNotExists(at + 1), "the index");
        if (this.word(next) !== "ON") this.refuse("it is not clear which table the index is on");
        this.target(next + 1, "the table");
      } else if (kind === "VIRTUAL" && this.word(at + 1) === "TABLE") this.virtual(this.target(this.ifNotExists(at + 2), "the table"));
      else this.refuse(`CREATE ${kind === undefined ? "of that" : shown(kind)} is not a plugin's`);
    } else if (verb === "DROP") {
      const kind = this.word(i + 1);
      if (kind !== "TABLE" && kind !== "INDEX" && kind !== "TRIGGER" && kind !== "VIEW") this.refuse(`DROP ${kind === undefined ? "of that" : shown(kind)} is not a plugin's`);
      let at = i + 2;
      if (this.word(at) === "IF" && this.word(at + 1) === "EXISTS") at += 2;
      this.target(at, `the ${kind.toLowerCase()}`);
    } else if (verb === "ALTER") {
      if (this.word(i + 1) !== "TABLE") this.refuse("ALTER of anything but its own tables is not a plugin's");
      const next = this.target(i + 2, "the table");
      if (this.word(next) === "RENAME" && this.word(next + 1) === "TO") this.target(next + 2, "the new name");
    }
  }

  /** A virtual table's module (FTS3/4/5, R*Tree) and an FTS table's external content (its own, or none). */
  private virtual(at: number): void {
    if (this.word(at) !== "USING") this.refuse("it is not clear which module the virtual table uses");
    const module = unquoted(this.tokens[at + 1]);
    if (module === undefined || !MODULES.has(module)) this.refuse(`the virtual table module ${shown(module ?? "")} is not one a plugin may use (fts3, fts4, fts5, rtree)`);
    for (let k = at + 2; k < this.tokens.length; k++) {
      if (unquoted(this.tokens[k]) !== "content" || !this.is(k + 1, "=")) continue;
      const content = unquoted(this.tokens[k + 2]);
      if (content === undefined) this.refuse("it is not clear which table its FTS content is");
      if (content !== "") this.ownOnly(content, "the FTS table's content");
    }
  }

  /** CREATE TRIGGER: its name and table its own, its header's reads, each statement of its body checked as one. */
  private trigger(): void {
    const { tokens } = this;
    let at = this.word(1) === "TRIGGER" ? 2 : 3;
    at = this.target(this.ifNotExists(at), "the trigger");
    let depth = 0, on = -1, begin = -1;
    for (let k = at; k < tokens.length; k++) {
      if (this.is(k, "(")) depth++;
      else if (this.is(k, ")")) depth--;
      else if (depth === 0 && on < 0 && this.word(k) === "ON") on = k;
      else if (depth === 0 && on >= 0 && this.word(k) === "BEGIN") { begin = k; break; }
    }
    if (on < 0 || begin < 0 || this.word(tokens.length - 1) !== "END") this.refuse("it is not clear which table the trigger is on, or where its body ends");
    this.target(on + 1, "the table");
    this.reads(0, begin);
    let body: Token[] = [];
    let caseDepth = 0;
    const flush = () => {
      if (body.length) new StatementCheck(body, this.scope, this.schema).check(READ_WRITE);
      body = [];
    };
    for (let k = begin + 1; k < tokens.length - 1; k++) {
      const word = this.word(k);
      if (word === "CASE") caseDepth++;
      else if (word === "END" && caseDepth > 0) caseDepth--;
      if (this.is(k, ";") && caseDepth === 0) { flush(); continue; }
      body.push(tokens[k]!);
    }
    flush();
  }

  /**
   * The tables the tokens `[from, to)` read: each name after FROM (not `IS DISTINCT FROM`), JOIN, a comma of a FROM
   * list (at its own depth, until the list ends), the first of a parenthesised join, and after IN; each its own or a CTE's.
   */
  private reads(from: number, to: number): void {
    const stack: { from: boolean; expect: boolean }[] = [{ from: false, expect: false }];
    for (let i = from; i < to; i++) {
      const top = stack.at(-1)!;
      if (this.is(i, "(")) {
        // A parenthesised join or a subquery where a table is expected (a subquery says SELECT, VALUES or WITH next).
        stack.push(top.expect ? { from: true, expect: true } : { from: false, expect: false });
        top.expect = false;
        continue;
      }
      if (this.is(i, ")")) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const word = this.word(i);
      if (top.expect) {
        top.expect = false;
        if (word === "SELECT" || word === "VALUES" || word === "WITH") { top.from = false; continue; }
        if (unquoted(this.tokens[i]) !== undefined) { i = this.read(i) - 1; continue; }
      }
      if (word === "FROM" && !(this.word(i - 1) === "DISTINCT" && (this.word(i - 2) === "IS" || this.word(i - 2) === "NOT"))) { top.from = top.expect = true; continue; }
      if (word === "JOIN") { top.from = top.expect = true; continue; }
      if (this.is(i, ",") && top.from) { top.expect = true; continue; }
      if (word !== undefined && FROM_ENDS.has(word)) { top.from = false; continue; }
      if (word === "IN" && unquoted(this.tokens[i + 1]) !== undefined) i = this.read(i + 1) - 1;
    }
  }
}

/**
 * Throws a `PluginSqlRefused` when `sql` names anything but the plugin's own (see the top of this file). `schema`: the
 * names (lower case) of the database's schema objects now, which no CTE may take. `one`: a single statement only.
 */
export function checkPluginSql(sql: string, scope: SqlScope, schema: ReadonlySet<string>, options: { one?: boolean } = {}): void {
  if (typeof sql !== "string") throw new PluginSqlRefused(`plugin ${scope.label}'s SQL is not text`);
  asciiOutsideQuotes(sql);
  const statements = statementsOf(sqlTokens(sql));
  if (statements.length === 0) throw new PluginSqlRefused(`plugin ${scope.label}'s SQL has no statement`);
  if (options.one && statements.length > 1) throw new PluginSqlRefused(`plugin ${scope.label}'s SQL: one statement at a time here (its text has ${statements.length}, split by ;)`);
  for (const statement of statements) new StatementCheck(statement, scope, schema).check(undefined);
}

/** The names of the database's schema objects (main and temp), in lower case. */
export function schemaNames(db: Pick<Database, "query">): Set<string> {
  return new Set(db.query<{ name: string }, []>("SELECT lower(name) AS name FROM sqlite_schema UNION SELECT lower(name) FROM sqlite_temp_schema").all().map((row) => row.name));
}

/** A promise (or any thenable): what a transaction's function never returns. */
const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === "object" || typeof value === "function") && value !== null && typeof (value as { then?: unknown }).then === "function";

/** Refuses a promise from a transaction's function: its work would run after the transaction ended. */
function synchronous<T>(result: T): T {
  if (isThenable(result)) {
    result.then(undefined, () => {}); // its own failure is no one's to handle: the transaction has failed already
    throw new PluginSqlRefused("storage.transaction's function returned a promise: it runs synchronously, all of its work inside the transaction");
  }
  return result;
}

/** A plugin's storage handle as the host holds it: `close` ends it (every call, every statement made, refuses after). */
export interface GuardedSql extends PluginSql {
  close(): void;
}

/**
 * `db` for one plugin, through the guard: `run` (a statement, or several without parameters), `query` (one statement,
 * prepared afresh: never Bun's cache, which core's statements share), and a synchronous `transaction` (`IMMEDIATE`; a
 * nested one is a savepoint). `closed` gives the words once the handle is closed.
 */
export function guardedSql(db: Database, scope: SqlScope, closed: () => string): GuardedSql {
  let live = true;
  const made = new Set<{ finalize(): void }>();
  const alive = () => { if (!live) throw new HouseholdError(closed()); };
  const checked = (sql: string, one: boolean) => { alive(); checkPluginSql(sql, scope, schemaNames(db), { one }); return sql; };
  return {
    run: (sql, params = []) => {
      const changes = db.run(checked(sql, params.length > 0), params as SQLQueryBindings[]);
      return { changes: changes.changes, lastInsertRowid: changes.lastInsertRowid } as { changes: number };
    },
    query: (sql) => {
      const statement = db.prepare<never, SQLQueryBindings[]>(checked(sql, true));
      made.add(statement);
      return {
        get: (...params) => { alive(); return statement.get(...(params as SQLQueryBindings[])); },
        all: (...params) => { alive(); return statement.all(...(params as SQLQueryBindings[])); },
        run: (...params) => { alive(); const changes = statement.run(...(params as SQLQueryBindings[])); return { changes: changes.changes, lastInsertRowid: changes.lastInsertRowid } as { changes: number }; },
      };
    },
    transaction: (fn) => {
      alive();
      if (typeof fn !== "function") throw new PluginSqlRefused("storage.transaction takes a function");
      return db.transaction(() => synchronous(fn())).immediate();
    },
    close: () => {
      live = false;
      for (const statement of made) { try { statement.finalize(); } catch { /* finalized already */ } }
      made.clear();
    },
  };
}

/** A migration step's database for a plugin's function step: the same guard, its transaction the owner's own. */
function stepSql(db: StepDatabase, scope: SqlScope, schema: () => ReadonlySet<string>): PluginSql {
  const checked = (sql: string, one: boolean) => { checkPluginSql(sql, scope, schema(), { one }); return sql; };
  return {
    run: (sql, params = []) => db.run(checked(sql, params.length > 0), params as SQLQueryBindings[]),
    query: (sql) => {
      const statement = db.query(checked(sql, true));
      return {
        get: (...params) => statement.get(...(params as SQLQueryBindings[])) as never,
        all: (...params) => statement.all(...(params as SQLQueryBindings[])) as never,
        run: (...params) => statement.run(...(params as SQLQueryBindings[])),
      };
    },
    // The step runs inside its owner's transaction already: its function is part of it.
    transaction: (fn) => synchronous(fn()),
  };
}

/**
 * A plugin's migration steps (B14, owner `<id>`) as the registry runs them, each through the guard: an SQL step is
 * checked whole before it runs, a function step is given the guarded step database. `call` runs a function step as the
 * plugin's code (its failure attributed, with a ref).
 */
export function guardedSteps(steps: readonly PluginMigration[], scope: SqlScope, schema: () => ReadonlySet<string>, call: (what: string, fn: () => unknown) => unknown): OwnerMigration[] {
  return steps.map((step, index): OwnerMigration => {
    if (typeof step === "string") {
      return (db) => {
        checkPluginSql(step, scope, schema());
        db.run(step);
        return undefined;
      };
    }
    return (db) => call(`its migration step ${index + 1}`, () => step(stepSql(db, scope, schema))) as undefined;
  });
}

/** Household's database as the plugin host uses it for plugins' data. */
export interface PluginStorage {
  /** The version of `owner`'s data the database records (0: none). */
  version(owner: string): number;
  /** Brings `owner`'s data to its latest version (its own transaction): what was left, if anything. */
  migrate(owner: string, steps: readonly OwnerMigration[]): OwnerProblem | undefined;
  /** Copies the database aside before `owner`'s data is upgraded: where it went, for the log. */
  snapshot(owner: string): string;
  /** The schema objects' names now (lower case). */
  schema(): Set<string>;
  /** A guarded handle for one plugin (`ctx.storage`). */
  open(scope: SqlScope, closed: () => string): GuardedSql;
}

/** Plugins' data in `household.db` (the daemon's own connection), with how a copy is taken aside. */
export class SqlitePluginStorage implements PluginStorage {
  constructor(private readonly db: Database, private readonly copyAside: (owner: string) => string) {}

  version(owner: string): number {
    return this.db.query<{ version: number }, [string]>("SELECT version FROM owner_versions WHERE owner = ?").get(owner)?.version ?? 0;
  }

  migrate(owner: string, steps: readonly OwnerMigration[]): OwnerProblem | undefined {
    return new MigrationRegistry([{ owner, migrations: steps }]).migrateOne(this.db, owner);
  }

  snapshot(owner: string): string { return this.copyAside(owner); }

  schema(): Set<string> { return schemaNames(this.db); }

  open(scope: SqlScope, closed: () => string): GuardedSql { return guardedSql(this.db, scope, closed); }
}
