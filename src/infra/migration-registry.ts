import type { Changes, Database, SQLQueryBindings } from "bun:sqlite";
import { HouseholdError } from "../core/errors";

/*
 * The database's schema, owner by owner (contract §4.3). The history every database had before owners
 * (`PRAGMA user_version`, infra/sqlite-schema.ts) is frozen: its last step made the table `owner_versions` and started
 * `core` there at 0. From then on each owner (Household's core now, each plugin later) has its own ordered list of
 * steps and its own version, the number of its steps a database has had: append only, never renumbered.
 *
 * Each owner's pending steps run in one transaction of their own (`BEGIN IMMEDIATE`), which reads its version, runs
 * them and records the new version: two connections opening the database at once never run a step twice. A step that
 * throws rolls back that owner's steps only, and the owners after it still migrate. A database whose version of an
 * owner is newer than the code's list is refused for that owner only: its data is left as it is, and the database
 * still opens. An owner the database has a version of but the code does not know (a plugin taken out) is left alone.
 */

/**
 * The refusal of a database a newer Household wrote (`what`: its schema, or its own data's version): what to do, in
 * plain words, never a stack. Nothing of it is changed.
 */
export const newerDatabase = (path: string, what: string): HouseholdError =>
  new HouseholdError(`this database (${path}) is from a newer Household (${what}); update Household`);

/** Household's own owner: its schema after the frozen history (infra/sqlite-schema.ts `CORE_MIGRATIONS`). */
export const CORE_OWNER = "core";

/** A statement of a step's handle: usable while the step runs, never after. */
export interface StepStatement<Row> {
  get(...params: SQLQueryBindings[]): Row | null;
  all(...params: SQLQueryBindings[]): Row[];
  run(...params: SQLQueryBindings[]): Changes;
}

/**
 * What a function step is given: the database inside its owner's transaction, and only while the step runs. Once it
 * has returned every call throws (with the statements it made), so nothing it does later can write outside the
 * transaction. Never the connection itself.
 */
export interface StepDatabase {
  run(sql: string, params?: SQLQueryBindings[]): Changes;
  query<Row = unknown>(sql: string): StepStatement<Row>;
  prepare<Row = unknown>(sql: string): StepStatement<Row>;
}

/**
 * One step of an owner's schema: SQL, or code given the database (`StepDatabase`, inside the owner's transaction).
 * Synchronous: the return type `undefined` makes an async function a type error, and a step that returns a promise
 * anyway fails (it could not finish inside the transaction).
 */
export type OwnerMigration = string | ((db: StepDatabase) => undefined);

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
    for (const [index, { owner, required }] of lists.entries()) {
      if (!/^[a-z][a-z0-9-]*$/.test(owner)) throw new Error(`migration owner '${owner}': a lower-case name (letters, digits, -)`);
      if (seen.has(owner)) throw new Error(`migration owner '${owner}' is listed twice`);
      // A required owner's problem stops the rest: none may have migrated before it.
      if (required && lists.slice(0, index).some((other) => !other.required)) throw new Error(`migration owner '${owner}' is required: it comes before the owners that are not`);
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

  /**
   * Brings one owner the registry lists to its latest version (a plugin enabled while Household runs), in its own
   * transaction: what it left behind, or undefined when it is up to date. An owner the registry does not list is refused.
   */
  migrateOne(db: Database, owner: string): OwnerProblem | undefined {
    const list = this.lists.find((each) => each.owner === owner);
    if (!list) throw new Error(`migration owner '${owner}' is not one this registry lists`);
    return this.migrateOwner(db, owner, list.migrations, list.required);
  }

  private migrateOwner(db: Database, owner: string, migrations: readonly OwnerMigration[], required: boolean | undefined): OwnerProblem | undefined {
    const known = migrations.length;
    const data = dataOf(owner, required);
    let version: number | undefined;
    let newer: OwnerProblem | undefined;
    try {
      // The version is read under the write lock it is recorded under: another connection's run is seen whole or not at all.
      db.transaction(() => {
        version = db.query<{ version: number }, [string]>("SELECT version FROM owner_versions WHERE owner = ?").get(owner)?.version ?? 0;
        if (version > known) {
          const error = new HouseholdError(`${data} is version ${version}, newer than this Household knows (${known}): it is left as it is; update Household, or restore a backup from before`);
          newer = { owner, kind: "newer", version, known, error };
          return;
        }
        if (version === known) return;
        for (const step of migrations.slice(version)) {
          if (typeof step === "string") {
            db.run(controlFree(step));
            stillInTransaction(db);
            continue;
          }
          const handle = stepHandle(db);
          let result: unknown;
          try {
            result = step(handle.db);
          } finally {
            handle.expire();
          }
          if (isThenable(result)) {
            result.then(undefined, () => {}); // its own failure is no one's to handle: the step has failed already
            throw new Error("a step returned a promise: steps run synchronously, inside the transaction");
          }
          stillInTransaction(db);
        }
        stillInTransaction(db); // never a version stamped outside the transaction its steps ran in
        db.run("INSERT INTO owner_versions (owner, version) VALUES (?, ?) ON CONFLICT (owner) DO UPDATE SET version = excluded.version", [owner, known]);
      }).immediate();
      return newer;
    } catch (cause) {
      const why = describe(cause);
      const from = version === undefined ? "" : ` from version ${version}`;
      const error = new HouseholdError(`${data} could not be upgraded${from} to ${known} (${why}): it is left as it was; the next start tries again`);
      return { owner, kind: "failed", version: version ?? 0, known, error };
    }
  }
}

/** Whether a step's result is a promise (or any thenable): what a synchronous step never returns. */
const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === "object" || typeof value === "function") && value !== null && typeof (value as { then?: unknown }).then === "function";

/** What a thrown value says, always a string: formatting it never throws (a symbol for a message, a getter that throws). */
function describe(cause: unknown): string {
  try {
    return String(cause instanceof Error ? cause.message : cause);
  } catch {
    return "an unknown error";
  }
}

/**
 * Throws when SQLite has ended the owner's transaction under it (a conflict clause `OR ROLLBACK`, `RAISE(ROLLBACK)`):
 * whatever ran after that wrote in autocommit, and the owner must fail, its version not stamped.
 */
function stillInTransaction(db: Database): void {
  if (!db.inTransaction) throw new Error("the owner's transaction ended under its steps (SQLite rolled it back): nothing more is written, and its version is not recorded");
}

/** A token of SQL: a word (a keyword, a name, a parameter), quoted text exactly as written, a number, any other character. */
export interface SqlToken {
  kind: "word" | "quoted" | "number" | "other";
  text: string;
  /** Where it starts in the text. */
  at: number;
}

/**
 * SQL split into what it says, as SQLite's tokenizer reads it: words, quoted text (exactly as written), numbers (`1`,
 * `1.`, `.5`, `1e5`, `0x1f`: one token, so `1.` never makes the next word look like a column; a number running into
 * a word is one token, which SQLite refuses as unrecognized), other characters; no whitespace, no comments.
 */
export function sqlTokens(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let at = 0;
  while (at < sql.length) {
    const char = sql[at]!;
    const close = char === "[" ? "]" : char;
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      let end = at + 1;
      // A quote doubled inside its quotes is the quote itself ('it''s').
      while (end < sql.length && !(sql[end] === close && (close === "]" || sql[end + 1] !== close))) end += sql[end] === close ? 2 : 1;
      tokens.push({ kind: "quoted", text: sql.slice(at, end + 1), at });
      at = end + 1;
    } else if (sql.startsWith("--", at)) {
      const end = sql.indexOf("\n", at);
      at = end < 0 ? sql.length : end;
    } else if (sql.startsWith("/*", at)) {
      const end = sql.indexOf("*/", at + 2);
      at = end < 0 ? sql.length : end + 2;
    } else if (/\s/.test(char)) {
      at++;
    } else if (/\d/.test(char) || (char === "." && /\d/.test(sql[at + 1] ?? ""))) {
      const number = /^(?:0[xX][0-9a-fA-F]*|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)[\w$]*/.exec(sql.slice(at))![0];
      tokens.push({ kind: "number", text: number, at });
      at += number.length;
    } else if (/[\w$]/.test(char)) {
      const word = /^[\w$]+/.exec(sql.slice(at))![0];
      tokens.push({ kind: "word", text: word, at });
      at += word.length;
    } else {
      tokens.push({ kind: "other", text: char, at });
      at++;
    }
  }
  return tokens;
}

/** What a step's SQL may not say: it runs inside its owner's transaction, which only the registry opens and ends. */
const TRANSACTION_STATEMENTS = new Set(["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE"]);

/**
 * `sql`, when it neither opens nor ends a transaction: no BEGIN, COMMIT, END, ROLLBACK, SAVEPOINT or RELEASE statement,
 * and no ROLLBACK anywhere (`INSERT OR ROLLBACK`, `ON CONFLICT ROLLBACK`, `RAISE(ROLLBACK, …)`), outside quoted text.
 * The one BEGIN … END allowed is the body of a `CREATE [TEMP|TEMPORARY] TRIGGER` statement: it ends at its matching
 * END (a CASE … END inside it nests), and its own statements are held to the same rule.
 */
export function controlFree(sql: string): string {
  const refuse = (word: string) => {
    throw new Error(`a step's SQL says ${word}: only the registry opens and ends its transaction`);
  };
  /** The statement's tokens so far (words in upper case), outside a trigger's body. */
  let statement: string[] = [];
  let body = false, bodyDone = false, depth = 0, innerStart = false, previous: string | undefined;
  for (const { kind, text } of sqlTokens(sql)) {
    const after = previous;
    previous = kind === "word" ? text.toUpperCase() : text;
    // A word after a dot is a column (`new.end`), never a keyword.
    const word = kind === "word" && after !== "." ? text.toUpperCase() : undefined;
    if (kind === "word" && text.toUpperCase() === "ROLLBACK") throw new Error("a step's SQL says ROLLBACK: only the registry ends its transaction");
    if (body) {
      if (text === ";") innerStart = true;
      else {
        if (word === "CASE") depth++;
        else if (word === "END" && depth > 0) depth--;
        else if (word === "END") body = false; // the trigger's own END
        else if (innerStart && word !== undefined && TRANSACTION_STATEMENTS.has(word)) refuse(word);
        innerStart = false;
      }
      continue;
    }
    if (text === ";") {
      statement = [];
      bodyDone = false;
      continue;
    }
    if (statement.length === 0 && word !== undefined && TRANSACTION_STATEMENTS.has(word)) refuse(word);
    const trigger = statement[0] === "CREATE" && (statement[1] === "TRIGGER" || ((statement[1] === "TEMP" || statement[1] === "TEMPORARY") && statement[2] === "TRIGGER"));
    // Its body's BEGIN: not a column of `UPDATE OF a, begin`.
    if (trigger && !bodyDone && word === "BEGIN" && after !== "OF" && after !== ",") {
      body = bodyDone = innerStart = true;
      depth = 0;
    }
    statement.push(previous);
  }
  return sql;
}

/** `db` for one step, until `expire`: then it and its statements throw. */
function stepHandle(db: Database): { db: StepDatabase; expire(): void } {
  let live = true;
  /** The statements the step prepared: finalized as it ends (one left open keeps the connection from closing whole). */
  const made: { finalize(): void }[] = [];
  const check = () => {
    if (!live) throw new Error("a migration step's database is used after the step returned: its transaction has ended");
    stillInTransaction(db);
  };
  const statement = <Row>(sql: string): StepStatement<Row> => {
    check();
    const prepared = db.prepare<Row, SQLQueryBindings[]>(controlFree(sql));
    made.push(prepared);
    return {
      get: (...params) => (check(), prepared.get(...params)),
      all: (...params) => (check(), prepared.all(...params)),
      run: (...params) => (check(), prepared.run(...params)),
    };
  };
  return {
    db: {
      run: (sql, params = []) => (check(), db.run(controlFree(sql), params)),
      query: statement,
      prepare: statement,
    },
    expire: () => {
      live = false;
      for (const prepared of made) prepared.finalize();
    },
  };
}
