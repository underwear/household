import type { Changes, Database, SQLQueryBindings, Statement } from "bun:sqlite";
import { HouseholdError } from "../core/errors";
import type { PluginMigration, PluginSql } from "../core/plugin";
import type { AfterCommit } from "./after-commit";
import { MigrationRegistry, sqlTokens, type OwnerMigration, type OwnerProblem, type StepDatabase } from "./migration-registry";

/*
 * A plugin's storage (p3-design.md §4, grant `storage`): Household's own database, through a guard that lets the plugin
 * name only its own schema objects (`p_<id>__*`, and the legacy names its id keeps), at run time and in its migration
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
 * - `fts3_tokenizer`, and functions that reach files or load code, wherever they are called; `zeroblob`/`randomblob`
 *   but with a literal size of at most `MAX_BLOB_BYTES`; AUTOINCREMENT (its counters live in SQLite's own table);
 * - a CTE named like SQLite's eponymous tables (`pragma_*`, `dbstat`, `json_each`, …), which it would reach out of scope;
 * - in a virtual table's arguments: an R*Tree's anything but column names; an FTS tokenizer SQLite doesn't build in,
 *   FTS4's `compress`/`uncompress` (functions called from the module's own SQL, which no layer sees).
 * Every statement of a text split by `;` is checked; `query` takes one. A trigger's body is checked statement by
 * statement. An FTS table's shadow tables (`<fts>_data`, …) are their table's owner's.
 *
 * That is the first layer. The second (`inspectCompiled`, below) judges what SQLite compiled of each statement, just
 * before it runs, so a statement the tokens misread is still refused for what it does. Both must pass.
 *
 * Plugin code that builds SQL from text a bot gave it is an honest bug, and these layers are what keeps it from
 * reaching Household's own tables (sessions, credentials, approvals, chats). They are no boundary against a plugin's
 * code itself, which runs as Household (§7.1).
 *
 * Known limits, accepted (plugins are trusted code; the guard is for their honest mistakes):
 * - memory a statement makes from sizes computed as it runs (`printf('%.*c', 900000000, 'x')`, `replace`, a recursive
 *   CTE) is not bounded: no heap limit is set on the connection Household shares with its plugins;
 * - Household's core never writes a table a plugin owns (a legacy-granted one included): a trigger the plugin hangs on
 *   it would run inside core's statement, which neither layer judges. The one exception is `LegacyGrant.botRows`
 *   (infra/legacy-bot-rows.ts): rows an older Household reads by name, which core deletes at a bot's deletion. So no
 *   trigger may hang on those tables: refused here (`SqlScope.noTriggers`), and a plugin whose database holds one fails
 *   as it is turned on (`PluginStorage.triggersOn`).
 */

/** Whose schema objects a plugin's SQL may name. */
export interface SqlScope {
  /** The plugin's label, for the owner's words. */
  label: string;
  /** Its own objects' prefix (`p_<id>__`). */
  prefix: string;
  /** Whether a schema object (its name in lower case) is the plugin's own. */
  own(name: string): boolean;
  /** Tables no trigger of it may hang on (lower case): those core deletes rows of (`LegacyGrant.botRows`). */
  noTriggers?: ReadonlySet<string>;
}

/** A plugin's SQL refused by the guard: what it named, never the statement (which may hold values). */
export class PluginSqlRefused extends HouseholdError {}

/** The shadow tables of FTS3/4/5 and R*Tree tables, by suffix: their virtual table's owner's. */
const SHADOW_SUFFIXES = ["_data", "_idx", "_content", "_docsize", "_config", "_segments", "_segdir", "_stat", "_node", "_rowid", "_parent"];
/** The virtual table modules a plugin may make tables of. */
const MODULES = new Set(["fts3", "fts4", "fts5", "rtree"]);
/** The tokenizers SQLite builds into FTS5 and FTS3/4: a plugin's FTS table names one of these only. */
const FTS5_TOKENIZERS = new Set(["unicode61", "ascii", "porter", "trigram"]);
const FTS3_TOKENIZERS = new Set(["simple", "porter", "unicode61"]);
/** The table-valued functions a plugin may read from. */
const TABLE_FUNCTIONS = new Set(["json_each", "json_tree"]);
/** The statements a plugin may run (their first word, after a WITH clause for the first five). */
const READ_WRITE = new Set(["SELECT", "VALUES", "INSERT", "REPLACE", "UPDATE", "DELETE"]);
const SCHEMA = new Set(["CREATE", "DROP", "ALTER"]);
/** The words that end a FROM list at its own depth (not ON: a comma after a join's constraint joins again, `a JOIN b ON … , c`). */
const FROM_ENDS = new Set(["WHERE", "GROUP", "HAVING", "ORDER", "LIMIT", "UNION", "INTERSECT", "EXCEPT", "RETURNING"]);
/**
 * SQL functions no plugin may call, whether this build has them or not: `fts3_tokenizer` (Bun's SQLite has it on macOS
 * and Linux: it hands out a native pointer, and takes one back), those that reach files or load code
 * (`load_extension`: in Bun's Linux build; `readfile`, `writefile`, `edit`: shell extensions), and `rtreecheck` (it reads
 * any R*Tree table it is named).
 */
export const DENIED_FUNCTIONS = new Set(["fts3_tokenizer", "load_extension", "readfile", "writefile", "edit", "rtreecheck"]);
/** Functions that make a blob of a size they are given: only a literal size, at most this. */
const BLOB_FUNCTIONS = new Set(["zeroblob", "randomblob"]);
export const MAX_BLOB_BYTES = 1024 * 1024;

/**
 * Whose a name is, for a plugin: `prefix`'s (`p_<id>__`, which starts no other id's), one of `legacy` (the tables and
 * objects its id keeps from before it was a plugin), or the shadow table of a legacy table.
 */
export function ownership(prefix: string, legacy: readonly string[]): (name: string) => boolean {
  const kept = new Set(legacy.map((name) => name.toLowerCase()));
  return (name) => {
    const lower = name.toLowerCase();
    if (lower.startsWith(prefix)) return true;
    if (kept.has(lower)) return true;
    return SHADOW_SUFFIXES.some((suffix) => lower.endsWith(suffix) && kept.has(lower.slice(0, -suffix.length)));
  };
}

type Token = ReturnType<typeof sqlTokens>[number];

/** Whether the token at `i` comes after `name.`: a column (`new.end`), never a keyword. Only a dot after a name makes one. */
function afterNameDot(tokens: readonly Token[], i: number): boolean {
  const dot = tokens[i - 1], name = tokens[i - 2];
  return dot?.kind === "other" && dot.text === "." && (name?.kind === "word" || name?.kind === "quoted");
}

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
    const word = token.kind === "word" && !afterNameDot(tokens, index) ? token.text.toUpperCase() : undefined;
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
    return token?.kind === "word" && !afterNameDot(this.tokens, i) ? token.text.toUpperCase() : undefined;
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
    for (const [i, token] of tokens.entries()) {
      if (token.kind === "word" && token.text.toUpperCase() === "ROLLBACK") this.refuse("ROLLBACK ends a transaction under Household: use storage.transaction");
      if (token.kind === "word" && token.text.toUpperCase() === "AUTOINCREMENT") this.refuse("AUTOINCREMENT keeps its counters in SQLite's own table: an INTEGER PRIMARY KEY without it numbers rows as well");
      const name = token.kind === "word" || (token.kind === "quoted" && token.text[0] !== "'") ? unquoted(token) : undefined;
      if (name?.startsWith("sqlite_")) this.refuse(`it names ${shown(name)}, SQLite's own`);
      if (name === undefined || !this.is(i + 1, "(")) continue;
      if (DENIED_FUNCTIONS.has(name)) this.refuse(`the function ${shown(name)} is not one a plugin may call`);
      if (BLOB_FUNCTIONS.has(name)) {
        const size = this.tokens[i + 2];
        if (size?.kind !== "number" || !this.is(i + 3, ")") || !/^\d+$/.test(size.text) || Number(size.text) > MAX_BLOB_BYTES) this.refuse(`${shown(name)} takes only a literal size of at most ${MAX_BLOB_BYTES} bytes here`);
      }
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
    // Nor SQLite's eponymous tables (`pragma_*`, `dbstat`, `json_each`, …): out of the CTE's scope, the name would reach them.
    for (const name of this.ctes) if ((this.schema.has(name) && !this.scope.own(name)) || name.startsWith("pragma_")) this.refuse(`its WITH clause names ${shown(name)}, which is another's table`);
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
    if (!this.is(at + 2, "(")) return;
    // Its arguments, split at the commas of its own parentheses, as the module is handed them.
    const close = this.skipParens(at + 2) - 1;
    const args: Token[][] = [[]];
    let depth = 0;
    for (let k = at + 3; k < close; k++) {
      if (this.is(k, "(")) depth++;
      else if (this.is(k, ")")) depth--;
      if (depth === 0 && this.is(k, ",")) { args.push([]); continue; }
      args.at(-1)!.push(this.tokens[k]!);
    }
    for (const arg of args) if (arg.length) this.virtualArgument(module, arg);
  }

  /**
   * One argument of a virtual table: an R*Tree's only ever a column; an FTS table's options held to what Household can
   * judge. Its tokenizer is one SQLite has built in (a module's own code, never a function a plugin names), FTS4's
   * `compress`/`uncompress` (functions its internal SQL calls, which no layer of the guard sees) are refused, and its
   * external `content=` is the plugin's own table, or none.
   */
  private virtualArgument(module: string, arg: Token[]): void {
    if (module === "rtree") {
      if (arg.some((token) => token.kind === "other" && token.text !== "+")) this.refuse("an R*Tree table takes column names only");
      return;
    }
    const key = unquoted(arg[0]);
    const option = arg[1]?.kind === "other" && arg[1].text === "=";
    // FTS3/4 also take `tokenize porter`, with no `=`.
    if (key === "tokenize" && (option || module !== "fts5")) {
      const words = arg.slice(option ? 2 : 1).flatMap((token) => (unquoted(token) ?? token.text).split(/\s+/)).filter(Boolean);
      const known = module === "fts5" ? FTS5_TOKENIZERS : FTS3_TOKENIZERS;
      const named = module === "fts5" && words[0] === "porter" && words.length > 1 ? [words[0], words[1]!] : words.slice(0, 1);
      if (named.length === 0 || named.some((word) => !known.has(word))) this.refuse(`the tokenizer ${shown(named.join(" "))} is not one SQLite has built in (${[...known].join(", ")})`);
      return;
    }
    if (!option) return;
    if (key === "compress" || key === "uncompress") this.refuse(`FTS4's ${key} option calls a function from SQLite's own SQL, which Household can't judge: it is not a plugin's`);
    if (key === "content") {
      const content = unquoted(arg[2]);
      if (content === undefined || arg.length > 3) this.refuse("it is not clear which table its FTS content is");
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
    const table = this.qualified(on + 1)?.name;
    if (table !== undefined && this.scope.noTriggers?.has(table)) this.refuse(`no trigger may hang on the table ${shown(table)}: Household deletes a bot's rows of it itself, as an older Household reads them`);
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
      // WINDOW ends the list only as a clause (`WINDOW w AS (…)`): `FROM t window, u` names a table `window`.
      if (word === "WINDOW" && unquoted(this.tokens[i + 1]) !== undefined && this.word(i + 2) === "AS") { top.from = false; continue; }
      if (word === "IN" && unquoted(this.tokens[i + 1]) !== undefined) i = this.read(i + 1) - 1;
    }
  }
}

/** One statement of a plugin's SQL, as the token check passed it: its text, and whether it changes the schema. */
export interface PlannedStatement {
  text: string;
  ddl: boolean;
}

/**
 * The first layer: the statements of `sql` (its text split by `;`), each passed by the token check, or a
 * `PluginSqlRefused` for the first thing it names that is not the plugin's (see the top of this file). `schema`: the
 * names no CTE may take (`schemaNames`). `one`: a single statement only.
 */
export function planPluginSql(sql: string, scope: SqlScope, schema: ReadonlySet<string>, options: { one?: boolean } = {}): PlannedStatement[] {
  if (typeof sql !== "string") throw new PluginSqlRefused(`plugin ${scope.label}'s SQL is not text`);
  asciiOutsideQuotes(sql);
  const statements = statementsOf(sqlTokens(sql));
  if (statements.length === 0) throw new PluginSqlRefused(`plugin ${scope.label}'s SQL has no statement`);
  if (options.one && statements.length > 1) throw new PluginSqlRefused(`plugin ${scope.label}'s SQL: one statement at a time here (its text has ${statements.length}, split by ;)`);
  return statements.map((tokens) => {
    new StatementCheck(tokens, scope, schema).check(undefined);
    const last = tokens.at(-1)!;
    const first = tokens[0]!;
    return { text: sql.slice(first.at, last.at + last.text.length), ddl: first.kind === "word" && SCHEMA.has(first.text.toUpperCase()) };
  });
}

/** The token check alone (`planPluginSql`), for what only needs its verdict. */
export function checkPluginSql(sql: string, scope: SqlScope, schema: ReadonlySet<string>, options: { one?: boolean } = {}): void {
  planPluginSql(sql, scope, schema, options);
}

/**
 * The names no CTE may take, in lower case: the database's schema objects (main and temp), SQLite's modules as this
 * build lists them (the eponymous ones are tables of that name), and the eponymous tables any build may have, listed or
 * not (`json_each` is never listed; `bytecode` and `dbstat` are build options).
 */
export function schemaNames(db: Pick<Database, "query" | "prepare">): Set<string> {
  return namesVia(oneShot(db));
}

const EPONYMOUS = ["json_each", "json_tree", "dbstat", "bytecode", "tables_used", "sqlite_dbpage", "sqlite_stmt", "generate_series", "carray", "completion", "pragma_module_list"];

function namesVia(read: SqlReader): Set<string> {
  const names = new Set([...EPONYMOUS, ...read<{ name: string }>("SELECT lower(name) AS name FROM sqlite_schema UNION SELECT lower(name) FROM sqlite_temp_schema").map((row) => row.name)]);
  try { for (const row of read<{ name: string }>("SELECT lower(name) AS name FROM pragma_module_list")) names.add(row.name); } catch { /* a build without the list: the known ones above */ }
  return names;
}

/** Runs a query as Household's on `db`, prepared for the one call and finalized (never Bun's cache, which keeps every text). */
function oneShot(db: Pick<Database, "prepare">): SqlReader {
  return (sql, ...params) => {
    const statement = db.prepare(sql);
    try { return statement.all(...params) as never; } finally { statement.finalize(); }
  };
}

/*
 * The second layer: what SQLite compiled of a statement (the program `EXPLAIN <stmt>` lists, which every build has, its
 * triggers' programs listed after it), so a statement the tokens misread is still judged by what it does:
 * - every b-tree it opens or clears (`OpenRead`, `OpenWrite`, `ReopenIdx`, `Clear`, `Destroy`, by root page and
 *   database) is one of the plugin's own tables or their indexes (`sqlite_schema`'s `tbl_name` its own): never
 *   SQLite's schema (page 1) outside a schema change, never another database;
 * - every virtual table it opens or writes (`VOpen`, `VUpdate`, …, named only by a pointer) is one of the plugin's own
 *   (FTS, R*Tree), or `json_each`/`json_tree`: the pointers SQLite gives those when they are compiled alone;
 * - every function it calls by name (`Function`, `PureFunc`, `Agg*`) is none of `DENIED_FUNCTIONS`, and outside a
 *   schema change none of SQLite's own (`sqlite_*`).
 * A schema change (CREATE, DROP, ALTER) runs in a transaction of its own (a savepoint inside the plugin's), and is
 * judged by what it changed too: every row of `sqlite_schema` it added, removed or rewrote is the plugin's own by name
 * and table, and a view it made reads only what the plugin may (its query compiled and judged as above).
 *
 * Its limits: functions SQLite compiles inline (`coalesce`, `iif`, `likely`, …) never show, and none of those reach
 * a table; a trigger's body is judged when a statement that fires it is compiled (it is part of that program), not as
 * it is made; what an FTS table reads of its external content is the module's own SQL (the token check holds its
 * `content=` to the plugin's tables); a size a function computes at run time (`printf` widths, `replace`) is not
 * bounded here.
 */

/** What the second layer reads of the database: a query run as Household's, never through the guard. */
export type SqlReader = <Row>(sql: string, ...params: SQLQueryBindings[]) => Row[];

interface CompiledOp { opcode: string; p1: number; p2: number; p3: number; p4: string | null; p5: number }

/** The opcodes that open a b-tree by its root page (P2) in a database (P3). */
const ROOT_OPENS = new Set(["OpenRead", "OpenWrite", "ReopenIdx"]);
/** The opcodes that call a function named in P4 (`name(args)`). */
const FUNCTION_OPS = new Set(["Function", "PureFunc", "AggStep", "AggStep1", "AggFinal", "AggValue", "AggInverse"]);
/**
 * The opcodes that name a virtual table by its pointer in P4 (`vtab:…`): only theirs is one, never another opcode's
 * P4 (a string literal `'vtab:x'` is a `String8`'s).
 */
const VTAB_OPS = new Set(["VBegin", "VCreate", "VDestroy", "VOpen", "VCheck", "VInitIn", "VFilter", "VColumn", "VNext", "VRename", "VUpdate"]);
/** The virtual table an op names by its pointer, when it is one of `VTAB_OPS`. */
const vtabOf = (op: { opcode: string; p4: unknown }): string | undefined => (VTAB_OPS.has(op.opcode) && typeof op.p4 === "string" && op.p4.startsWith("vtab:") ? op.p4 : undefined);
/** OPFLAG_P2ISREG: the root page is in a register (a b-tree made by the same statement, a schema change only). */
const P2_IS_REGISTER = 0x10;

/** The root pages of the plugin's own tables and their indexes, as `db:root` (0 main, 1 temp). */
function ownRoots(read: SqlReader, scope: SqlScope): Set<string> {
  const rows = read<{ db: number; rootpage: number; tbl: string }>("SELECT 0 AS db, rootpage, tbl_name AS tbl FROM sqlite_schema WHERE rootpage > 0 UNION ALL SELECT 1, rootpage, tbl_name FROM sqlite_temp_schema WHERE rootpage > 0");
  return new Set(rows.filter((row) => scope.own(row.tbl)).map((row) => `${row.db}:${row.rootpage}`));
}

/** The name of the table at a root page (an index's table), for the owner's words. */
function rootName(read: SqlReader, db: number, root: number): string {
  const table = db === 1 ? "sqlite_temp_schema" : "sqlite_schema";
  return read<{ name: string }>(`SELECT tbl_name AS name FROM ${table} WHERE rootpage = ?`, root)[0]?.name ?? (root === 1 ? "sqlite_schema" : `page ${root}`);
}

/** The pointers SQLite names the virtual tables a plugin may reach by: its own, `json_each` and `json_tree`. */
function ownVirtualTables(read: SqlReader, scope: SqlScope): Set<string> {
  const own = read<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND rootpage = 0 AND sql LIKE 'CREATE VIRTUAL TABLE%'").map((row) => row.name).filter((name) => scope.own(name));
  const pointers = new Set<string>();
  for (const sql of [...own.map((name) => `SELECT * FROM main."${name.replaceAll('"', '""')}"`), "SELECT * FROM json_each(NULL)", "SELECT * FROM json_tree(NULL)"]) {
    try { for (const row of read<{ opcode: string; p4: unknown }>(`EXPLAIN ${sql}`)) { const pointer = vtabOf(row); if (pointer) pointers.add(pointer); } } catch { /* one that does not compile reaches nothing */ }
  }
  return pointers;
}

/**
 * The program SQLite compiles of `sql` (`EXPLAIN`). Should this SQLite have no EXPLAIN (a build without it), no plugin
 * SQL runs: refused, never let through unjudged. A statement that does not compile throws SQLite's own error.
 */
function compiled(read: SqlReader, sql: string, refuse: (words: string) => never): CompiledOp[] {
  try {
    return read<CompiledOp>(`EXPLAIN ${sql}`);
  } catch (error) {
    let explains = true;
    try { read("EXPLAIN SELECT 1"); } catch { explains = false; }
    if (!explains) refuse("this Household's SQLite can't check plugin storage (it has no EXPLAIN)");
    throw error;
  }
}

/** The second layer for one statement (see above): throws a `PluginSqlRefused` for the first thing it reaches that is not the plugin's. */
export function inspectCompiled(read: SqlReader, sql: string, scope: SqlScope, ddl: boolean): void {
  const refuse = (words: string): never => { throw new PluginSqlRefused(`plugin ${scope.label}'s SQL: ${words}`); };
  // SQLite's own schema: a schema change writes it, and ALTER and DROP read it to rewrite it; a CREATE only ever writes
  // it, so a CREATE that reads it (`CREATE TABLE … AS SELECT * FROM sqlite_schema`) would copy it into a table.
  const verb = sqlTokens(sql)[0]?.text.toUpperCase();
  const readsSchema = ddl && (verb === "ALTER" || verb === "DROP");
  const ops = compiled(read, sql, refuse);
  // A trigger it fires is a subprogram (`Program`), listed once after the main program however often it is called,
  // each from an `Init`: as many listed as there are subprograms called, or it is never taken on trust. EXPLAIN shows
  // every Program's subprogram as «program», so which one each calls can't be read: the subprograms listed must be at
  // least one and at most the calls (each listed one is called), and none without a call.
  const listed = ops.filter((op) => op.opcode === "Init").length - 1, calls = ops.filter((op) => op.opcode === "Program").length;
  if (calls === 0 ? listed > 0 : listed < 1 || listed > calls) refuse("this Household's SQLite does not show the triggers it fires, so its storage can't be checked");
  let roots: Set<string> | undefined;
  let virtual: Set<string> | undefined;
  const root = (db: number, page: number, writes: boolean) => {
    if (db > 1) refuse("it reaches another database: a plugin reaches only Household's");
    if (page === 1 && (writes ? ddl : readsSchema)) return; // a schema change's own work on SQLite's schema; what it wrote is judged after it ran
    roots ??= ownRoots(read, scope);
    if (!roots.has(`${db}:${page}`)) refuse(`it reaches ${shown(rootName(read, db, page))}, which is not its own: its tables are named ${scope.prefix}…`);
  };
  for (const op of ops) {
    if (ROOT_OPENS.has(op.opcode)) {
      if (op.p5 & P2_IS_REGISTER) { if (!ddl) refuse("it opens a table SQLite cannot name"); continue; }
      root(op.p3, op.p2, op.opcode === "OpenWrite");
    } else if (op.opcode === "Clear") root(op.p2, op.p1, false);
    else if (op.opcode === "Destroy") root(op.p3, op.p1, false);
    else if (FUNCTION_OPS.has(op.opcode)) {
      const name = String(op.p4 ?? "").replace(/\(.*$/, "").toLowerCase();
      if (DENIED_FUNCTIONS.has(name) || (!ddl && name.startsWith("sqlite_"))) refuse(`the function ${shown(name)} is not one a plugin may call`);
    }
    // A schema change too: the only virtual tables one of the plugin's own reaches are its own.
    const pointer = vtabOf(op);
    if (pointer) {
      virtual ??= ownVirtualTables(read, scope);
      if (!virtual.has(pointer)) refuse("it reaches a virtual table that is not its own (only its own FTS and R*Tree tables, json_each and json_tree)");
    }
  }
}

interface SchemaRow { db: number; type: string; name: string; tbl: string; sql: string | null }

/** Every row of SQLite's schema (main and temp), by database, type and name. */
function schemaRows(read: SqlReader): Map<string, SchemaRow> {
  const rows = read<SchemaRow>("SELECT 0 AS db, type, name, tbl_name AS tbl, sql FROM sqlite_schema UNION ALL SELECT 1, type, name, tbl_name, sql FROM sqlite_temp_schema");
  return new Map(rows.map((row) => [`${row.db}:${row.type}:${row.name.toLowerCase()}`, row]));
}

/**
 * Runs a schema change (`run`) and judges what it changed: every row of SQLite's schema it added, removed or rewrote the
 * plugin's own, each view it made judged by what its query reaches. The caller holds the transaction it rolls back in.
 */
export function judgedSchemaChange<T>(read: SqlReader, scope: SqlScope, run: () => T): T {
  const before = schemaRows(read);
  const result = run();
  inspectSchemaChange(read, before, scope);
  return result;
}

/** After a schema change: every row it added, removed or rewrote the plugin's own (see above), each view it made judged. */
function inspectSchemaChange(read: SqlReader, before: Map<string, SchemaRow>, scope: SqlScope): void {
  const after = schemaRows(read);
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const was = before.get(key), now = after.get(key);
    if (was && now && was.sql === now.sql && was.tbl === now.tbl) continue;
    const row = (now ?? was)!;
    const own = row.name.toLowerCase().startsWith("sqlite_autoindex_") ? scope.own(row.tbl) : scope.own(row.name) && scope.own(row.tbl);
    if (!own) throw new PluginSqlRefused(`plugin ${scope.label}'s SQL: it changed ${shown(row.name)}, which is not its own: its tables are named ${scope.prefix}…`);
    // A virtual table or trigger it made or rewrote: its stored definition checked again (module, options, body), so
    // what it holds never rests on how the statement that made it was read.
    if (now?.sql && (now.type === "trigger" || /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(now.sql))) checkPluginSql(now.sql, scope, namesVia(read));
    if (now?.type === "view") inspectCompiled(read, `SELECT * FROM ${now.db === 1 ? "temp" : "main"}."${now.name.replaceAll('"', '""')}"`, scope, false);
  }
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

/** A prepared statement as the guard runs it. */
interface Runnable {
  get(...params: SQLQueryBindings[]): unknown;
  all(...params: SQLQueryBindings[]): unknown[];
  run(...params: SQLQueryBindings[]): Changes;
}

/** Where a plugin's statements run: a connection (`guardedSql`) or a migration step's database (`stepSql`). */
interface Runner {
  read: SqlReader;
  /** A prepared statement of `sql`, passed by the second layer (a schema change is not prepared here). */
  statement(sql: string): Runnable;
  /** Runs a schema change: in a transaction of its own, judged by what it changed. */
  schemaChange(sql: string, params: SQLQueryBindings[]): Changes;
}

const changesOf = (changes: Changes) => ({ changes: changes.changes, lastInsertRowid: changes.lastInsertRowid }) as { changes: number };

/** Runs `sql` statement by statement, each through both layers (a statement compiled after those before it ran). */
function runAll(runner: Runner, scope: SqlScope, schema: () => ReadonlySet<string>, sql: string, params: SQLQueryBindings[]): { changes: number } {
  let result: Changes = { changes: 0, lastInsertRowid: 0 };
  for (const statement of planPluginSql(sql, scope, schema(), { one: params.length > 0 })) {
    result = statement.ddl ? runner.schemaChange(statement.text, params) : runner.statement(statement.text).run(...params);
  }
  return changesOf(result);
}

/** One statement of `sql` for `query`: through the token check; never a schema change (that goes through `run`). */
function queryText(scope: SqlScope, schema: ReadonlySet<string>, sql: string): string {
  const [statement] = planPluginSql(sql, scope, schema, { one: true });
  if (statement!.ddl) throw new PluginSqlRefused(`plugin ${scope.label}'s SQL: a schema change goes through storage.run`);
  return statement!.text;
}

/** A plugin's storage handle as the host holds it: `close` ends it (every call, every statement made, refuses after). */
export interface GuardedSql extends PluginSql {
  close(): void;
}

/** How many prepared statements one plugin's handle keeps (the least used finalized first). */
export const STATEMENT_CACHE = 256;

/**
 * `db` for one plugin, through both layers: `run` (a statement, or several without parameters, run one by one),
 * `query` (one statement, never a schema change), and a synchronous `transaction` (`IMMEDIATE`; a nested one is a
 * savepoint). Prepared statements are its own (never Bun's cache, which core's share), kept by their text, at most
 * `STATEMENT_CACHE` (the least used finalized, prepared and judged again when used again), all dropped after a schema
 * change. `closed` gives the words once the handle is closed.
 */
export function guardedSql(db: Database, scope: SqlScope, closed: () => string, cacheSize = STATEMENT_CACHE, commits?: Pick<AfterCommit, "run">): GuardedSql {
  let live = true;
  const cache = new Map<string, Statement>();
  const alive = () => { if (!live) throw new HouseholdError(closed()); };
  const read = oneShot(db);
  const drop = () => { for (const statement of cache.values()) { try { statement.finalize(); } catch { /* finalized already */ } } cache.clear(); };
  const statement = (sql: string): Statement => {
    const kept = cache.get(sql);
    if (kept) { cache.delete(sql); cache.set(sql, kept); return kept; }
    inspectCompiled(read, sql, scope, false);
    const made = db.prepare(sql);
    cache.set(sql, made);
    if (cache.size > cacheSize) {
      const [oldest, evicted] = cache.entries().next().value!;
      cache.delete(oldest);
      try { evicted.finalize(); } catch { /* finalized already */ }
    }
    return made;
  };
  const runner: Runner = {
    read,
    statement,
    schemaChange: (sql, params) => db.transaction(() => {
      inspectCompiled(read, sql, scope, true);
      drop(); // what the cached statements read may change: each is prepared and judged again when used again
      return judgedSchemaChange(read, scope, () => {
        const made = db.prepare(sql);
        try { return made.run(...params); } finally { made.finalize(); }
      });
    }).immediate(),
  };
  return {
    run: (sql, params = []) => { alive(); return runAll(runner, scope, () => schemaNames(db), sql, params as SQLQueryBindings[]); },
    query: (sql) => {
      alive();
      const text = queryText(scope, schemaNames(db), sql);
      statement(text);
      return {
        get: (...params) => { alive(); return statement(text).get(...(params as SQLQueryBindings[])) as never; },
        all: (...params) => { alive(); return statement(text).all(...(params as SQLQueryBindings[])) as never; },
        run: (...params) => { alive(); return changesOf(statement(text).run(...(params as SQLQueryBindings[]))); },
      };
    },
    transaction: (fn) => {
      alive();
      if (typeof fn !== "function") throw new PluginSqlRefused("storage.transaction takes a function");
      // Through the connection's queue: nested in it, a savepoint; what core deferred inside (a scheduled turn's
      // admission) runs once the outermost commits, and not at all when it rolls back.
      return commits ? commits.run(() => synchronous(fn())) : db.transaction(() => synchronous(fn())).immediate();
    },
    close: () => {
      live = false;
      drop();
    },
  };
}

/** A migration step's database for a plugin's steps: the same two layers, its transaction the owner's own. */
function stepRunner(db: StepDatabase, scope: SqlScope, read: SqlReader): Runner {
  return {
    read,
    statement: (sql) => { inspectCompiled(read, sql, scope, false); return db.prepare(sql); },
    // The step runs inside its owner's transaction: a schema change refused after it ran fails the whole upgrade.
    schemaChange: (sql, params) => {
      inspectCompiled(read, sql, scope, true);
      return judgedSchemaChange(read, scope, () => db.prepare(sql).run(...params));
    },
  };
}

function stepSql(db: StepDatabase, scope: SqlScope, schema: () => ReadonlySet<string>, read: SqlReader): PluginSql {
  const runner = stepRunner(db, scope, read);
  return {
    run: (sql, params = []) => runAll(runner, scope, schema, sql, params as SQLQueryBindings[]),
    query: (sql) => {
      const statement = runner.statement(queryText(scope, schema(), sql));
      return {
        get: (...params) => statement.get(...(params as SQLQueryBindings[])) as never,
        all: (...params) => statement.all(...(params as SQLQueryBindings[])) as never,
        run: (...params) => changesOf(statement.run(...(params as SQLQueryBindings[]))),
      };
    },
    // The step runs inside its owner's transaction already: its function is part of it.
    transaction: (fn) => synchronous(fn()),
  };
}

/**
 * A plugin's migration steps (B14, owner `<id>`) as the registry runs them, each through both layers: an SQL step is
 * checked whole by the tokens, then run statement by statement, each compiled and judged before it runs; a function
 * step is given the guarded step database. `call` runs a function step as the plugin's code (its failure attributed,
 * with a ref).
 */
export function guardedSteps(steps: readonly PluginMigration[], scope: SqlScope, schema: () => ReadonlySet<string>, call: (what: string, fn: () => unknown) => unknown, read: SqlReader): OwnerMigration[] {
  return steps.map((step, index): OwnerMigration => {
    if (typeof step === "string") {
      return (db) => {
        runAll(stepRunner(db, scope, read), scope, schema, step, []);
        return undefined;
      };
    }
    return (db) => call(`its migration step ${index + 1}`, () => step(stepSql(db, scope, schema, read))) as undefined;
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
  /**
   * What the guard reads as Household's (schema, compiled programs), each statement finalized at once: an EXPLAIN left
   * open would hold its tables locked against a schema change. Used inside a migration step's transaction too.
   */
  reader(): SqlReader;
  /** A guarded handle for one plugin (`ctx.storage`). */
  open(scope: SqlScope, closed: () => string): GuardedSql;
  /** The triggers that hang on any of `tables` (their names, lower case). */
  triggersOn(tables: readonly string[]): string[];
  /** How many rows of `table` have `column` among `values` (0 for a table not there; names plain identifiers only). */
  countIn(table: string, column: string, values: readonly string[]): number;
}

/** Plugins' data in `household.db` (the daemon's own connection), with how a copy is taken aside. */
export class SqlitePluginStorage implements PluginStorage {
  constructor(private readonly db: Database, private readonly copyAside: (owner: string) => string, private readonly commits?: AfterCommit) {}

  version(owner: string): number {
    return this.db.query<{ version: number }, [string]>("SELECT version FROM owner_versions WHERE owner = ?").get(owner)?.version ?? 0;
  }

  migrate(owner: string, steps: readonly OwnerMigration[]): OwnerProblem | undefined {
    return new MigrationRegistry([{ owner, migrations: steps }]).migrateOne(this.db, owner);
  }

  snapshot(owner: string): string { return this.copyAside(owner); }

  schema(): Set<string> { return schemaNames(this.db); }

  reader(): SqlReader { return oneShot(this.db); }

  open(scope: SqlScope, closed: () => string): GuardedSql { return guardedSql(this.db, scope, closed, STATEMENT_CACHE, this.commits); }

  countIn(table: string, column: string, values: readonly string[]): number {
    const plain = /^[a-z_][a-z0-9_]*$/;
    if (!plain.test(table) || !plain.test(column) || values.length === 0) return 0;
    // Matched as SQLite resolves names: ASCII case-insensitively (the catalog keeps the declared spelling, M12).
    if (this.db.query<{ one: number }, [string]>("SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE").get(table) === null) return 0;
    return this.db.query<{ n: number }, string[]>(`SELECT count(*) AS n FROM ${table} WHERE ${column} IN (${values.map(() => "?").join(",")})`).get(...values)!.n;
  }

  triggersOn(tables: readonly string[]): string[] {
    if (tables.length === 0) return [];
    const wanted = new Set(tables.map((table) => table.toLowerCase()));
    return this.db.query<{ name: string; table: string }, []>("SELECT name, tbl_name AS \"table\" FROM sqlite_master WHERE type = 'trigger'").all()
      .filter((row) => wanted.has(row.table.toLowerCase())).map((row) => row.name.toLowerCase());
  }
}
