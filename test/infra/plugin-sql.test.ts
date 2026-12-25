import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { checkPluginSql, DENIED_FUNCTIONS, guardedSql, guardedSteps, inspectCompiled, judgedSchemaChange, ownership, PluginSqlRefused, schemaNames, SqlitePluginStorage, type SqlReader, type SqlScope } from "../../src/infra/plugin-sql";
import type { PluginMigration } from "../../src/core/plugin";

/*
 * The storage guard (p3-design.md §4, the review's SQL rows): a plugin names only its own schema objects, at run time and
 * in its migration steps; every way around it the design lists is refused.
 */

/** A database with Household's kind of tables (core's, a legacy one with its FTS table) and a plugin's own. */
function database(): Database {
  const db = new Database(":memory:", { strict: true });
  db.run(`CREATE TABLE pets (id INTEGER PRIMARY KEY, name TEXT, secret TEXT);
    CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO pets (name, secret) VALUES ('sibling', 's3cret');
    CREATE TABLE pet_memory (id INTEGER PRIMARY KEY, key TEXT, value TEXT);
    CREATE VIRTUAL TABLE pet_memory_search USING fts5(key, value, content='pet_memory', content_rowid='id');
    CREATE TABLE p_notes__items (id INTEGER PRIMARY KEY, text TEXT, state TEXT);
    CREATE TABLE p_notes__more (id INTEGER PRIMARY KEY, item INTEGER);
    CREATE TABLE p_notes_extra__rows (id INTEGER PRIMARY KEY);`);
  return db;
}

const notes: SqlScope = { label: "Notes", prefix: "p_notes__", own: ownership("p_notes__", []) };
/** Memory, with its legacy grant: its old tables and triggers. */
const memory: SqlScope = { label: "Memory", prefix: "p_memory__", own: ownership("p_memory__", ["pet_memory", "pet_memory_search", "memory_insert"]) };
/** Memory without the grant: its old tables are not its own. */
const ungranted: SqlScope = { label: "Memory", prefix: "p_memory__", own: ownership("p_memory__", []) };

const refusal = (sql: string, scope: SqlScope = notes, db = database()) => {
  try { checkPluginSql(sql, scope, schemaNames(db)); return undefined; } catch (error) {
    if (!(error instanceof PluginSqlRefused)) throw error;
    return error.message;
  }
};

describe("the guard table: what a plugin's SQL may name", () => {
  test("its own tables: reads, writes, joins, CTEs, subqueries, its own schema changes", () => {
    for (const sql of [
      "SELECT * FROM p_notes__items",
      "SELECT i.text FROM p_notes__items AS i, p_notes__more m WHERE m.item = i.id",
      "SELECT * FROM p_notes__items JOIN p_notes__more ON p_notes__more.item = p_notes__items.id, p_notes__items AS again",
      "WITH recent AS (SELECT * FROM p_notes__items ORDER BY id DESC LIMIT 5) SELECT * FROM recent",
      "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 3) SELECT x FROM n",
      "INSERT INTO p_notes__items (text) SELECT text FROM p_notes__items WHERE id IN (SELECT item FROM p_notes__more)",
      "INSERT INTO p_notes__items (id, text) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET text = excluded.text",
      "UPDATE p_notes__items SET text = (SELECT count(*) FROM p_notes__more) WHERE state IS DISTINCT FROM 'x'",
      "DELETE FROM p_notes__items WHERE id IN p_notes__more",
      "SELECT value FROM p_notes__items, json_each(p_notes__items.text)",
      "SELECT * FROM (p_notes__items, p_notes__more)",
      "CREATE TABLE IF NOT EXISTS p_notes__tags (id INTEGER PRIMARY KEY, item INTEGER REFERENCES p_notes__items(id))",
      "CREATE UNIQUE INDEX IF NOT EXISTS p_notes__by_text ON p_notes__items (text)",
      "CREATE VIEW p_notes__view AS SELECT * FROM p_notes__items",
      "CREATE VIRTUAL TABLE p_notes__search USING fts5(text, content='p_notes__items', content_rowid='id')",
      "CREATE TRIGGER p_notes__t AFTER UPDATE OF text ON p_notes__items BEGIN UPDATE p_notes__more SET item = CASE WHEN new.id > 0 THEN new.id END WHERE id = old.id; DELETE FROM p_notes__more WHERE item = old.id; END",
      "ALTER TABLE p_notes__items RENAME TO p_notes__entries",
      "ALTER TABLE p_notes__items RENAME COLUMN text TO body",
      "DROP TABLE IF EXISTS p_notes__more",
      "SELECT * FROM main.p_notes__items",
      "SELECT 'sqlite_master is only text here' FROM p_notes__items",
    ]) expect([sql, refusal(sql)]).toEqual([sql, undefined]);
  });

  test("a legacy table only with its id's grant, its FTS shadow tables and its old triggers with it", () => {
    const sql = ["SELECT * FROM pet_memory", "SELECT * FROM pet_memory_search WHERE pet_memory_search MATCH 'x'", "SELECT * FROM pet_memory_search_data", "DROP TRIGGER IF EXISTS memory_insert",
      "CREATE TRIGGER IF NOT EXISTS memory_insert AFTER INSERT ON pet_memory BEGIN INSERT INTO pet_memory_search(rowid, key, value) VALUES (new.id, new.key, new.value); END"];
    for (const each of sql) expect([each, refusal(each, memory)]).toEqual([each, undefined]);
    expect(refusal("SELECT * FROM pet_memory", ungranted)).toBe(`plugin Memory's SQL: the table "pet_memory" is not its own: its tables are named p_memory__…`);
    expect(refusal("SELECT * FROM pet_memory_search_data", ungranted)).toContain(`"pet_memory_search_data" is not its own`);
    expect(refusal("SELECT * FROM pet_memory_search_idx", notes)).toContain(`"pet_memory_search_idx" is not its own`);
  });

  test("every way to another's table the design lists is refused, naming what it named, never the statement", () => {
    const cases: [string, string][] = [
      ["SELECT secret FROM pets", `the table "pets" is not its own`],
      ["SELECT * FROM p_notes__items, pets", `the table "pets" is not its own`], // a comma join
      ["SELECT * FROM p_notes__items JOIN p_notes__more ON 1, pets", `the table "pets" is not its own`], // a comma after a join's constraint
      ["SELECT * FROM (p_notes__items, pets)", `the table "pets" is not its own`], // a parenthesised join
      ["SELECT * FROM p_notes__items LEFT OUTER JOIN pets ON 1", `the table "pets" is not its own`],
      ["WITH x AS (SELECT secret FROM pets) SELECT * FROM x", `the table "pets" is not its own`], // a CTE body
      ["WITH pets AS (SELECT 1) SELECT * FROM pets", `its WITH clause names "pets", which is another's table`], // a CTE taking another's name
      ["WITH p_notes__cte AS (SELECT 1) DELETE FROM state", `the table "state" is not its own`], // a CTE never counts as a DML target
      ["SELECT * FROM p_notes__items WHERE id IN pets", `the table "pets" is not its own`], // IN table
      ["SELECT (SELECT secret FROM pets) FROM p_notes__items", `the table "pets" is not its own`],
      ["INSERT INTO p_notes__items (text) SELECT secret FROM pets", `the table "pets" is not its own`],
      ["INSERT INTO pets (name) VALUES ('x')", `the table "pets" is not its own`],
      ["REPLACE INTO state VALUES ('k', 'v')", `the table "state" is not its own`],
      ["UPDATE OR IGNORE pets SET secret = NULL", `the table "pets" is not its own`],
      ["DELETE FROM state", `the table "state" is not its own`],
      ["SELECT * FROM 'pets'", `the table "pets" is not its own`], // a string SQLite takes as a name
      ["SELECT * FROM \"PETS\"", `the table "pets" is not its own`],
      ["ALTER TABLE pets RENAME TO p_notes__pets", `the table "pets" is not its own`],
      ["ALTER TABLE p_notes__items RENAME TO items", `the new name "items" is not its own`],
      ["CREATE VIEW p_notes__v AS SELECT secret FROM pets", `the table "pets" is not its own`],
      ["CREATE VIEW leak AS SELECT * FROM p_notes__items", `the view "leak" is not its own`],
      ["CREATE TABLE p_notes__copy AS SELECT * FROM pets", `the table "pets" is not its own`],
      ["CREATE INDEX p_notes__i ON pets (name)", `the table "pets" is not its own`],
      ["CREATE INDEX idx_pets ON p_notes__items (text)", `the index "idx_pets" is not its own`],
      ["CREATE TABLE p_notes__t (id INTEGER REFERENCES pets(id))", `the table it references, "pets" is not its own`],
      ["CREATE TRIGGER p_notes__t AFTER DELETE ON pets BEGIN SELECT 1; END", `the table "pets" is not its own`],
      ["CREATE TEMP TRIGGER p_notes__t AFTER INSERT ON p_notes__items BEGIN DELETE FROM pets; END", `the table "pets" is not its own`],
      ["CREATE TRIGGER p_notes__t AFTER INSERT ON p_notes__items BEGIN SELECT CASE WHEN 1 THEN 2 END; UPDATE state SET value = 1; END", `the table "state" is not its own`],
      ["CREATE TRIGGER p_notes__t AFTER INSERT ON p_notes__items WHEN (SELECT 1 FROM pets) BEGIN SELECT 1; END", `the table "pets" is not its own`],
      ["CREATE VIRTUAL TABLE p_notes__s USING fts5(name, content='pets')", `the FTS table's content "pets" is not its own`],
      ["CREATE VIRTUAL TABLE p_notes__s USING dbstat", `the virtual table module "dbstat" is not one a plugin may use`],
      ["SELECT * FROM pet_memory_search_content", `"pet_memory_search_content" is not its own`], // an FTS shadow table of another's
      ["SELECT * FROM p_notes_extra__rows", `the table "p_notes_extra__rows" is not its own`], // plugin notes-extra's: no prefix starts another's
      ["SELECT * FROM pragma_table_info('pets')", `the table-valued function "pragma_table_info" is not one a plugin may read`],
      ["SELECT * FROM dbstat", `the table "dbstat" is not its own`],
      ["SELECT * FROM other.p_notes__items", `it names another database ("other")`],
      ["SELECT name, sql FROM sqlite_master", `it names "sqlite_master", SQLite's own`],
      ["SELECT * FROM \"sqlite_schema\"", `it names "sqlite_schema", SQLite's own`],
      ["SELECT * FROM main.sqlite_temp_master", `it names "sqlite_temp_master", SQLite's own`],
      ["ATTACH DATABASE '/tmp/x.db' AS x", `"ATTACH" statements are not a plugin's`],
      ["DETACH x", `"DETACH" statements are not a plugin's`],
      ["PRAGMA table_info(pets)", `"PRAGMA" statements are not a plugin's`],
      ["VACUUM INTO '/tmp/copy.db'", `"VACUUM" statements are not a plugin's`],
      ["EXPLAIN SELECT * FROM p_notes__items", `"EXPLAIN" statements are not a plugin's`],
      ["ANALYZE", `"ANALYZE" statements are not a plugin's`],
      ["BEGIN", `"BEGIN" statements are not a plugin's`],
      ["INSERT OR ROLLBACK INTO p_notes__items (text) VALUES ('x')", "ROLLBACK ends a transaction under Household"],
      ["SELECT 1 FROM p_notes__items; DELETE FROM pets", `the table "pets" is not its own`], // a statement split by ;
      ["SELECT 1 FROM p_notes__items /* ; */ ; DROP TABLE pets -- the rest", `the table "pets" is not its own`],
      ["SELECT * FROM p_notes__items , pets", "a character outside ASCII that is not quoted"],
      ["CREATE TRIGGER p_notes__t AFTER INSERT ON p_notes__items BEGIN SELECT 1; END; ATTACH 'x' AS y", `"ATTACH" statements are not a plugin's`],
    ];
    for (const [sql, words] of cases) expect([sql, refusal(sql)]).toEqual([sql, expect.stringContaining(words)]);
    // What it says never holds the statement's values.
    expect(refusal("INSERT INTO pets (secret) VALUES ('hunter2')")).not.toContain("hunter2");
  });

  test("a CTE named like a table is no way to another's: DML takes the real table, so a CTE name never counts there", () => {
    const db = database();
    expect(refusal("WITH p_notes__gone AS (SELECT 1) DELETE FROM pets", notes, db)).toContain(`the table "pets" is not its own`);
    expect(refusal("WITH p_notes__gone AS (SELECT * FROM p_notes__items) SELECT * FROM p_notes__gone", notes, db)).toBeUndefined();
    // Even with a schema that does not list the table yet (so no CTE name clashes with it), the DML target is the table.
    expect(() => checkPluginSql("WITH pets AS (SELECT 1) DELETE FROM pets", notes, new Set())).toThrow(`the table "pets" is not its own`);
    expect(() => checkPluginSql("WITH pets AS (SELECT 1) SELECT * FROM pets", notes, new Set())).not.toThrow();
  });
});

describe("the guarded handle (ctx.storage)", () => {
  test("runs its own SQL, refuses another's, one statement per query, and a synchronous transaction", () => {
    const db = database();
    const sql = guardedSql(db, notes, () => "plugin Notes is turned off");
    expect(sql.run("INSERT INTO p_notes__items (text) VALUES (?)", ["one"]).changes).toBe(1);
    expect(sql.query<{ text: string }>("SELECT text FROM p_notes__items").all()).toEqual([{ text: "one" }]);
    expect(() => sql.query("SELECT secret FROM pets")).toThrow(`the table "pets" is not its own`);
    expect(() => sql.run("SELECT 1 FROM p_notes__items; SELECT secret FROM pets")).toThrow(`the table "pets" is not its own`);
    expect(() => sql.query("SELECT 1 FROM p_notes__items; SELECT 2 FROM p_notes__items")).toThrow("one statement at a time here");
    expect(() => sql.run("INSERT INTO p_notes__items (text) VALUES (?); DELETE FROM p_notes__items", ["x"])).toThrow("one statement at a time here");
    // A transaction: all of it or none; a promise from it is refused (and nothing of it kept).
    expect(() => sql.transaction(() => { sql.run("INSERT INTO p_notes__items (text) VALUES ('two')"); throw new Error("no"); })).toThrow("no");
    expect(() => sql.transaction(async () => { sql.run("INSERT INTO p_notes__items (text) VALUES ('three')"); })).toThrow("returned a promise");
    expect(sql.transaction(() => sql.run("INSERT INTO p_notes__items (text) VALUES ('four')").changes)).toBe(1);
    expect(db.query("SELECT text FROM p_notes__items ORDER BY id").all()).toEqual([{ text: "one" }, { text: "four" }]);
    expect(db.query("SELECT secret FROM pets").get()).toEqual({ secret: "s3cret" });
  });

  test("closed, it refuses everything, the statements it made too", () => {
    const sql = guardedSql(database(), notes, () => "plugin Notes is turned off");
    const statement = sql.query("SELECT text FROM p_notes__items");
    sql.close();
    expect(() => statement.all()).toThrow("plugin Notes is turned off");
    expect(() => sql.run("SELECT 1 FROM p_notes__items")).toThrow("plugin Notes is turned off");
    expect(() => sql.query("SELECT 1 FROM p_notes__items")).toThrow("plugin Notes is turned off");
    expect(() => sql.transaction(() => 1)).toThrow("plugin Notes is turned off");
  });
});

describe("the guard on migration steps", () => {
  const run = (fn: () => unknown) => fn();
  const storage = (db: Database) => new SqlitePluginStorage(db, () => "aside");
  const migrate = (db: Database, steps: PluginMigration[], scope: SqlScope = notes) => storage(db).migrate("notes", guardedSteps(steps, scope, () => schemaNames(db), (_what, fn) => run(fn), finalized(db)));

  test("its own steps run, SQL and functions, and record its version; nothing but its own objects is made", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE owner_versions (owner TEXT PRIMARY KEY, version INTEGER NOT NULL)");
    db.run("CREATE TABLE pets (id INTEGER PRIMARY KEY)");
    const before = schemaNames(db);
    expect(migrate(db, [
      "CREATE TABLE p_notes__items (id INTEGER PRIMARY KEY, text TEXT); CREATE INDEX p_notes__by_text ON p_notes__items (text)",
      (sql) => { sql.transaction(() => sql.run("INSERT INTO p_notes__items (text) VALUES (?)", ["first"])); return undefined; },
    ])).toBeUndefined();
    expect(storage(db).version("notes")).toBe(2);
    expect([...schemaNames(db)].filter((name) => !before.has(name)).sort()).toEqual(["p_notes__by_text", "p_notes__items"]);
    expect(db.query("SELECT text FROM p_notes__items").all()).toEqual([{ text: "first" }]);
  });

  test("a step that reads, copies and drops its own tables runs: nothing the guard compiled to judge holds a table locked", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE owner_versions (owner TEXT PRIMARY KEY, version INTEGER NOT NULL)");
    expect(migrate(db, [
      "CREATE TABLE p_notes__old (x)",
      "INSERT INTO p_notes__old VALUES (1); CREATE TABLE p_notes__new AS SELECT * FROM p_notes__old; DROP TABLE p_notes__old",
      (sql) => { sql.query("SELECT * FROM p_notes__new").all(); sql.run("ALTER TABLE p_notes__new RENAME TO p_notes__kept"); sql.run("DROP TABLE p_notes__kept"); return undefined; },
    ])).toBeUndefined();
    expect([...schemaNames(db)].filter((name) => name.startsWith("p_notes__"))).toEqual([]);
  });

  test("a step is judged by what SQLite compiled of it too, statement by statement", () => {
    for (const steps of [
      ["CREATE TABLE p_notes__copy AS SELECT * FROM p_notes__leak"],
      [(sql) => { sql.query("SELECT * FROM p_notes__leak").all(); return undefined; }],
      ["CREATE TABLE p_notes__items (id INTEGER); INSERT INTO p_notes__items SELECT 1 FROM p_notes__leak"],
    ] as PluginMigration[][]) {
      const db = new Database(":memory:");
      db.run("CREATE TABLE owner_versions (owner TEXT PRIMARY KEY, version INTEGER NOT NULL)");
      db.run("CREATE TABLE pets (id INTEGER PRIMARY KEY, secret TEXT)");
      db.run("CREATE VIEW p_notes__leak AS SELECT secret FROM pets"); // slipped past the tokens, say
      const problem = migrate(db, steps);
      expect(problem?.error.message).toContain(`it reaches "pets"`);
      expect([schemaNames(db).has("p_notes__copy"), schemaNames(db).has("p_notes__items")]).toEqual([false, false]);
    }
  });

  test("a step naming another's table fails the owner's upgrade whole, nothing of it kept", () => {
    for (const steps of [
      ["CREATE TABLE p_notes__items (id INTEGER)", "INSERT INTO p_notes__items SELECT id FROM pets"],
      ["CREATE TABLE p_notes__items (id INTEGER)", (sql) => { sql.run("DELETE FROM pets"); return undefined; }],
      ["CREATE TABLE p_notes__items (id INTEGER)", (sql) => { sql.query("SELECT * FROM sqlite_master").all(); return undefined; }],
      ["CREATE TABLE p_notes__items (id INTEGER); ATTACH ':memory:' AS x"],
    ] as PluginMigration[][]) {
      const db = new Database(":memory:");
      db.run("CREATE TABLE owner_versions (owner TEXT PRIMARY KEY, version INTEGER NOT NULL)");
      db.run("CREATE TABLE pets (id INTEGER PRIMARY KEY)");
      db.run("INSERT INTO pets (id) VALUES (1)");
      const problem = migrate(db, steps);
      expect(problem).toMatchObject({ owner: "notes", kind: "failed", version: 0, known: steps.length });
      expect(problem!.error.message).toMatch(/is not its own|SQLite's own|statements are not a plugin's/);
      expect(schemaNames(db).has("p_notes__items")).toBe(false);
      expect(db.query("SELECT count(*) AS n FROM pets").get()).toEqual({ n: 1 });
      expect(storage(db).version("notes")).toBe(0);
    }
  });
});

/** The second layer alone: what SQLite compiled of `sql`, judged; undefined when it passes. */
const compiledRefusal = (sql: string, scope: SqlScope = notes, db = database(), ddl = false) => {
  const read: SqlReader = finalized(db);
  try { inspectCompiled(read, sql, scope, ddl); return undefined; } catch (error) {
    if (!(error instanceof PluginSqlRefused)) throw error;
    return error.message;
  }
};

describe("the security review's probes: the token layer", () => {
  test("a number with a trailing dot (or any SQLite number) never hides the keyword after it", () => {
    for (const sql of [
      "SELECT secret, 1. FROM pets",
      "SELECT secret, .5 FROM pets",
      "SELECT secret, 1e5 FROM pets",
      "SELECT secret, 0x10 FROM pets",
      "SELECT text FROM p_notes__items, (SELECT 1. FROM pets)",
      "CREATE VIEW p_notes__v AS SELECT secret, 1. FROM pets",
      "CREATE TABLE p_notes__c AS SELECT secret, 1. FROM pets",
      "CREATE TRIGGER p_notes__t AFTER INSERT ON p_notes__items BEGIN INSERT INTO p_notes__more (item) SELECT 1. FROM pets; END",
    ]) expect([sql, refusal(sql)]).toEqual([sql, expect.stringContaining(`the table "pets" is not its own`)]);
    expect(refusal("CREATE TABLE p_notes__t (a INTEGER DEFAULT 1. REFERENCES pets)")).toContain(`the table it references, "pets" is not its own`);
    expect(refusal("SELECT 1.5, 2., .25, 1e3, 0xff FROM p_notes__items")).toBeUndefined();
  });

  test("window as a table's alias does not end the FROM list; a WINDOW clause does", () => {
    expect(refusal("SELECT * FROM p_notes__items window, pets")).toContain(`the table "pets" is not its own`);
    expect(refusal("SELECT * FROM p_notes__items AS window, pets")).toContain(`the table "pets" is not its own`);
    expect(refusal("UPDATE p_notes__items SET text = 'x' FROM p_notes__items AS window, pets")).toContain(`the table "pets" is not its own`);
    expect(refusal("SELECT row_number() OVER w FROM p_notes__items WINDOW w AS (ORDER BY id)")).toBeUndefined();
  });

  test("fts3_tokenizer and file or extension functions are refused wherever they are called; blob sizes are literal and bounded", () => {
    for (const sql of ["SELECT fts3_tokenizer('simple')", "SELECT \"fts3_tokenizer\"('simple', x'00') FROM p_notes__items", "SELECT load_extension('x')", "SELECT readfile('/etc/hosts')", "SELECT writefile('/tmp/x', 'y')", "SELECT edit('x')"]) {
      expect([sql, refusal(sql)]).toEqual([sql, expect.stringContaining("is not one a plugin may call")]);
    }
    expect(refusal("SELECT zeroblob(1024) FROM p_notes__items")).toBeUndefined();
    for (const sql of ["SELECT zeroblob(?)", "SELECT randomblob(2000000)", "SELECT zeroblob(1024 * 1024 * 1024)"]) expect([sql, refusal(sql)]).toEqual([sql, expect.stringContaining("takes only a literal size of at most 1048576 bytes")]);
    expect(refusal("CREATE TABLE p_notes__n (id INTEGER PRIMARY KEY AUTOINCREMENT)")).toContain("AUTOINCREMENT keeps its counters in SQLite's own table");
  });

  test("every denied function is refused whatever this build has (Bun's macOS build has fts3_tokenizer and rtreecheck; its Linux build load_extension too)", () => {
    const db = database();
    const has = (name: string) => { try { return db.query("SELECT 1 FROM pragma_function_list WHERE name = ?").all(name).length > 0; } catch { return false; } };
    for (const name of DENIED_FUNCTIONS) {
      expect([name, refusal(`SELECT ${name}('x') FROM p_notes__items`)]).toEqual([name, expect.stringContaining("is not one a plugin may call")]);
      // The second layer names it too, where this build compiles it at all.
      if (has(name)) expect([name, compiledRefusal(`SELECT ${name}('x')`, notes, db)]).toEqual([name, expect.stringContaining(`the function "${name}" is not one a plugin may call`)]);
    }
  });

  test("the names no CTE may take include the eponymous tables a build has but does not list (json_each), or lists nothing of", () => {
    const db = database();
    const unlisted = { query: db.query.bind(db), prepare: (sql: string) => { if (sql.includes("pragma_module_list")) throw new Error("no such table: pragma_module_list"); return db.prepare(sql); } } as unknown as Database;
    const names = schemaNames(unlisted);
    for (const name of ["json_each", "json_tree", "dbstat", "bytecode", "pets"]) expect([name, names.has(name)]).toEqual([name, true]);
  });

  test("a CTE never takes the name of SQLite's eponymous tables, which it would reach out of its scope", () => {
    for (const name of ["pragma_table_list", "pragma_database_list", "pragma_function_list", "pragma_compile_options", "dbstat", "json_each", "bytecode"]) {
      const sql = `SELECT * FROM p_notes__items WHERE EXISTS (WITH ${name} AS (SELECT 1) SELECT 1 FROM ${name})`;
      expect([name, refusal(sql)]).toEqual([name, expect.stringContaining(`its WITH clause names "${name}"`)]);
    }
  });
});

describe("the second layer: what SQLite compiled of a statement", () => {
  test("every table it reaches by root page is the plugin's own, whatever the tokens said", () => {
    for (const sql of ["SELECT secret, 1. FROM pets", "SELECT * FROM p_notes__items window, pets", "SELECT * FROM sqlite_schema", "WITH pragma_x AS (SELECT 1) SELECT secret FROM pets", "DELETE FROM state"]) {
      expect([sql, compiledRefusal(sql)]).toEqual([sql, expect.stringMatching(/it reaches "(pets|sqlite_schema|state)", which is not its own/)]);
    }
    for (const sql of ["SELECT * FROM p_notes__items JOIN p_notes__more ON item = p_notes__items.id", "INSERT INTO p_notes__items (text) VALUES ('x')", "DELETE FROM p_notes__items", "SELECT * FROM p_notes__items WHERE text = 'x'"]) expect([sql, compiledRefusal(sql)]).toEqual([sql, undefined]);
  });

  test("the second layer runs on any build (EXPLAIN, a trigger's program listed after the statement's); where it can't, it refuses", () => {
    const db = database();
    db.run("CREATE TRIGGER p_notes__t AFTER INSERT ON p_notes__items BEGIN DELETE FROM pets; END");
    const listed = db.query<{ opcode: string; p4: unknown }, []>("EXPLAIN INSERT INTO p_notes__items (text) VALUES ('x')").all();
    expect(listed.filter((op) => op.opcode === "Init").length).toBe(2);
    expect(listed.some((op) => String(op.p4).includes("TRIGGER p_notes__t"))).toBe(true);
    const read: SqlReader = finalized(db);
    // A build that would not list the triggers' programs: never taken on trust.
    const mainOnly: SqlReader = (text, ...params) => {
      const rows = read<{ opcode: string }>(text, ...params);
      return (text.startsWith("EXPLAIN") ? rows.slice(0, rows.findIndex((op, index) => index > 0 && op.opcode === "Init")) : rows) as never;
    };
    expect(() => inspectCompiled(mainOnly, "INSERT INTO p_notes__items (text) VALUES ('x')", notes, false)).toThrow("this Household's SQLite does not show the triggers it fires");
    // One that lists more subprograms than the statement calls (or any with no call) is not taken on trust either.
    const extra: SqlReader = (text, ...params) => {
      const rows = read<{ opcode: string }>(text, ...params);
      return (text.startsWith("EXPLAIN") ? [...rows, ...rows.slice(rows.findIndex((op, index) => index > 0 && op.opcode === "Init"))] : rows) as never;
    };
    expect(() => inspectCompiled(extra, "INSERT INTO p_notes__items (text) VALUES ('x')", notes, false)).toThrow("this Household's SQLite does not show the triggers it fires");
    const unasked: SqlReader = (text, ...params) => {
      const rows = read<{ opcode: string }>(text, ...params);
      return (text.startsWith("EXPLAIN") ? [...rows, { opcode: "Init", p1: 0, p2: 1, p3: 0, p4: "-- TRIGGER x", p5: 0 }, { opcode: "Halt", p1: 0, p2: 0, p3: 0, p4: null, p5: 0 }] : rows) as never;
    };
    expect(() => inspectCompiled(unasked, "SELECT * FROM p_notes__items", notes, false)).toThrow("this Household's SQLite does not show the triggers it fires");
    // A build with no EXPLAIN: no plugin SQL runs.
    const noExplain: SqlReader = (text, ...params) => { if (text.startsWith("EXPLAIN")) throw new Error("near \"EXPLAIN\": syntax error"); return read(text, ...params); };
    expect(() => inspectCompiled(noExplain, "SELECT * FROM p_notes__items", notes, false)).toThrow("this Household's SQLite can't check plugin storage (it has no EXPLAIN)");
    // A statement that does not compile: SQLite's own error, as it is.
    expect(() => inspectCompiled(read, "SELECT * FROM p_notes__nothing", notes, false)).toThrow("no such table");
  });

  test("a trigger called from two others is listed once: fewer subprograms than calls, judged and let through", () => {
    const db = database();
    db.run("CREATE TABLE p_notes__log (text TEXT)");
    db.run("CREATE TRIGGER p_notes__a AFTER INSERT ON p_notes__items BEGIN INSERT INTO p_notes__more (item) VALUES (new.id); END");
    db.run("CREATE TRIGGER p_notes__b AFTER INSERT ON p_notes__items BEGIN INSERT INTO p_notes__more (item) VALUES (new.id); END");
    db.run("CREATE TRIGGER p_notes__c AFTER INSERT ON p_notes__more BEGIN INSERT INTO p_notes__log VALUES ('x'); END");
    const ops = db.query<{ opcode: string }, []>("EXPLAIN INSERT INTO p_notes__items (text) VALUES ('x')").all();
    expect(ops.filter((op) => op.opcode === "Program").length).toBeGreaterThan(ops.filter((op) => op.opcode === "Init").length - 1);
    expect(compiledRefusal("INSERT INTO p_notes__items (text) VALUES ('x')", notes, db)).toBeUndefined();
  });

  test("a string that reads like a virtual table's pointer is a string: only a virtual-table opcode names one", () => {
    expect(compiledRefusal("SELECT 'vtab:7f00ff' FROM p_notes__items")).toBeUndefined();
    expect(compiledRefusal("INSERT INTO p_notes__items (text) VALUES ('vtab:x')")).toBeUndefined();
    expect(compiledRefusal("SELECT 'vtab:x' FROM pragma_table_list")).toContain("it reaches a virtual table that is not its own");
  });

  test("a view and a trigger are judged by what they reach: the view's query, the trigger's program with the statement that fires it", () => {
    const db = database();
    db.run("CREATE VIEW p_notes__leak AS SELECT secret FROM pets");
    db.run("CREATE TRIGGER p_notes__t AFTER INSERT ON p_notes__items BEGIN DELETE FROM pets; END");
    expect(compiledRefusal("SELECT * FROM p_notes__leak", notes, db)).toContain(`it reaches "pets"`);
    expect(compiledRefusal("INSERT INTO p_notes__items (text) VALUES ('x')", notes, db)).toContain(`it reaches "pets"`);
  });

  test("virtual tables: its own FTS table and json_each, never SQLite's eponymous ones or another's FTS table", () => {
    expect(compiledRefusal("SELECT * FROM pet_memory_search WHERE pet_memory_search MATCH 'x'", memory)).toBeUndefined();
    expect(compiledRefusal("INSERT INTO pet_memory_search (rowid, key, value) VALUES (1, 'k', 'v')", memory)).toBeUndefined();
    expect(compiledRefusal("SELECT j.value FROM json_each('[1]') AS j, json_tree('{}')")).toBeUndefined();
    const db = database();
    // dbstat and bytecode are build options: judged where this build has them.
    const compiles = (sql: string) => { try { db.prepare(sql).finalize(); return true; } catch { return false; } };
    for (const sql of ["SELECT * FROM pragma_table_list", "SELECT * FROM pragma_database_list", "SELECT * FROM pet_memory_search", "SELECT * FROM dbstat", "SELECT * FROM bytecode('SELECT 1')"].filter(compiles)) {
      expect([sql, compiledRefusal(sql, notes, db)]).toEqual([sql, expect.stringContaining("it reaches a virtual table that is not its own")]);
    }
  });

  test("another's virtual table written, its write begun or renamed: each virtual-table opcode that names one is judged on its own", () => {
    const db = database();
    const read: SqlReader = finalized(db);
    /** What SQLite compiled of a statement with the opcodes `without` taken out: what is left is judged alone. */
    const refusal = (sql: string, ddl: boolean, without: readonly string[] = []) => {
      const filtered: SqlReader = (text, ...params) => {
        const rows = read<{ opcode: string }>(text, ...params);
        return (text === `EXPLAIN ${sql}` ? rows.filter((op) => !without.includes(op.opcode)) : rows) as never;
      };
      try { inspectCompiled(filtered, sql, notes, ddl); return undefined; } catch (error) { if (!(error instanceof PluginSqlRefused)) throw error; return error.message; }
    };
    const another = expect.stringContaining("it reaches a virtual table that is not its own");
    // A write compiles to VUpdate, then VBegin: each refuses it without the other.
    for (const sql of ["INSERT INTO pet_memory_search (rowid, key, value) VALUES (1, 'k', 'v')", "INSERT INTO pet_memory_search(pet_memory_search) VALUES('rebuild')"]) {
      for (const without of [[], ["VBegin"], ["VUpdate"]]) expect([sql, without, refusal(sql, false, without)]).toEqual([sql, without, another]);
    }
    // A rename: VRename alone names it (its other opens are SQLite's schema, a schema change's own work).
    expect(refusal("ALTER TABLE pet_memory_search RENAME TO p_notes__zz", true)).toEqual(another);
  });

  test("functions: fts3_tokenizer and SQLite's own refused by name in what was compiled", () => {
    expect(compiledRefusal("SELECT fts3_tokenizer('simple')")).toContain(`the function "fts3_tokenizer" is not one a plugin may call`);
    expect(compiledRefusal("SELECT sqlite_version()")).toContain(`the function "sqlite_version"`);
    expect(compiledRefusal("SELECT upper(text), count(*) FROM p_notes__items")).toBeUndefined();
  });

  test("a schema change is judged by what it changed: another's object made or changed is refused", () => {
    const db = database();
    const read: SqlReader = finalized(db);
    for (const sql of ["CREATE VIEW p_notes__leak AS SELECT secret FROM pets", "CREATE TRIGGER p_notes__t AFTER DELETE ON pets BEGIN SELECT 1; END", "CREATE TABLE leaked (x)", "DROP TABLE state", "ALTER TABLE pets RENAME TO p_notes__pets"]) {
      expect(() => db.transaction(() => judgedSchemaChange(read, notes, () => db.run(sql))).immediate()).toThrow(PluginSqlRefused);
    }
    expect(schemaNames(db).has("p_notes__leak")).toBe(false);
    expect(schemaNames(db).has("state")).toBe(true);
    expect(() => db.transaction(() => judgedSchemaChange(read, notes, () => db.run("CREATE INDEX p_notes__ix ON p_notes__items (text)"))).immediate()).not.toThrow();
    // DDL reaching another's table as it runs: what was compiled says so before it runs.
    expect(compiledRefusal("CREATE TABLE p_notes__copy AS SELECT * FROM pets", notes, db, true)).toContain(`it reaches "pets"`);
    expect(compiledRefusal("CREATE INDEX p_notes__iy ON pets (name)", notes, db, true)).toContain(`it reaches "pets"`);
    expect(compiledRefusal("DROP TABLE state", notes, db, true)).toContain(`it reaches "state"`);
  });

  test("the handle runs both layers: a statement either one refuses never runs", () => {
    const db = database();
    const sql = guardedSql(db, notes, () => "off");
    for (const text of ["SELECT secret, 1. FROM pets", "SELECT * FROM p_notes__items window, pets", "SELECT fts3_tokenizer('simple')"]) expect(() => sql.query(text)).toThrow(PluginSqlRefused);
    expect(() => sql.query("CREATE TABLE p_notes__q (x)")).toThrow("a schema change goes through storage.run");
    sql.run("CREATE TABLE p_notes__r (x); INSERT INTO p_notes__r VALUES (1)"); // each compiled after the one before it ran
    expect(sql.query<{ x: number }>("SELECT x FROM p_notes__r").all()).toEqual([{ x: 1 }]);
  });

  test("the handle judges what was compiled: what slipped past the tokens (made beside it here) is refused when reached", () => {
    const db = database();
    db.run("CREATE VIEW p_notes__leak AS SELECT secret FROM pets");
    const sql = guardedSql(db, notes, () => "off");
    expect(() => sql.query("SELECT * FROM p_notes__leak")).toThrow(`it reaches "pets"`);
    expect(() => sql.run("CREATE TABLE p_notes__copy AS SELECT * FROM p_notes__leak")).toThrow(`it reaches "pets"`);
    expect(schemaNames(db).has("p_notes__copy")).toBe(false);
    // A statement kept is judged again after a schema change: a trigger made since is part of what it compiles to now.
    const insert = sql.query("INSERT INTO p_notes__items (text) VALUES ('x')");
    insert.run();
    db.run("CREATE TRIGGER p_notes__t AFTER INSERT ON p_notes__items BEGIN DELETE FROM pets; END");
    sql.run("CREATE TABLE p_notes__z (x)");
    expect(() => insert.run()).toThrow(`it reaches "pets"`);
    expect(db.query("SELECT count(*) AS n FROM pets").get()).toEqual({ n: 1 });
  });

  test("prepared statements are kept by their text, at most a bounded number; one let go is prepared again when used", () => {
    const sql = guardedSql(database(), notes, () => "off", 2);
    const first = sql.query<{ n: number }>("SELECT count(*) AS n FROM p_notes__items");
    for (let n = 0; n < 5; n++) sql.query(`SELECT ${n} FROM p_notes__items`).all();
    expect(first.get()).toEqual({ n: 0 });
    sql.run("INSERT INTO p_notes__items (text) VALUES ('x')");
    expect(first.get()).toEqual({ n: 1 });
    // A schema change lets all of them go: each prepared and judged again by what it reaches now.
    sql.run("ALTER TABLE p_notes__items ADD COLUMN more TEXT");
    expect(first.get()).toEqual({ n: 1 });
  });
});

describe("virtual table options (re-review N1, minor 1)", () => {
  test("token layer: FTS4 compress/uncompress refused, tokenizers only SQLite's own, R*Tree columns only", () => {
    for (const sql of [
      "CREATE VIRTUAL TABLE p_notes__f4 USING fts4(a, compress=fts3_tokenizer, uncompress=hex)",
      "CREATE VIRTUAL TABLE p_notes__f4 USING fts4(a, uncompress=hex)",
    ]) expect([sql, refusal(sql)]).toEqual([sql, expect.stringContaining("option calls a function from SQLite's own SQL")]);
    for (const sql of [
      "CREATE VIRTUAL TABLE p_notes__t USING fts4(a, tokenize=mine)",
      "CREATE VIRTUAL TABLE p_notes__t USING fts3(a, tokenize mine)",
      "CREATE VIRTUAL TABLE p_notes__t USING fts5(a, tokenize='porter mine')",
      "CREATE VIRTUAL TABLE p_notes__t USING fts5(a, tokenize=\"icu\")",
      "CREATE VIRTUAL TABLE p_notes__t USING fts4(a, tokenize=)",
    ]) expect([sql, refusal(sql)]).toEqual([sql, expect.stringContaining("is not one SQLite has built in")]);
    expect(refusal("CREATE VIRTUAL TABLE p_notes__r USING rtree(id, a, b, x=1)")).toContain("an R*Tree table takes column names only");
    for (const sql of [
      "CREATE VIRTUAL TABLE p_notes__t USING fts4(a, tokenize=unicode61 \"remove_diacritics=0\")",
      "CREATE VIRTUAL TABLE p_notes__t USING fts3(a, tokenize porter)",
      "CREATE VIRTUAL TABLE p_notes__t USING fts5(a, tokenize='porter unicode61')",
      "CREATE VIRTUAL TABLE p_notes__t USING fts5(a, tokenize='unicode61 remove_diacritics 2', prefix='2 3', content='', detail=column)",
      "CREATE VIRTUAL TABLE p_notes__t USING fts5(a, tokenize=trigram)",
      "CREATE VIRTUAL TABLE p_notes__r USING rtree(id, a, b, +aux)",
    ]) expect([sql, refusal(sql)]).toEqual([sql, undefined]);
  });

  test("schema change layer: a virtual table made with options the tokens never saw is checked from its stored definition", () => {
    const db = database();
    const read: SqlReader = finalized(db);
    const made = (sql: string) => db.transaction(() => judgedSchemaChange(read, notes, () => db.run(sql))).immediate();
    expect(() => made("CREATE VIRTUAL TABLE p_notes__f4 USING fts4(a, compress=fts3_tokenizer, uncompress=hex)")).toThrow("option calls a function from SQLite's own SQL");
    expect(() => made("CREATE VIRTUAL TABLE p_notes__t USING fts4(a, tokenize=porter)")).not.toThrow();
    // The stored definition is checked against the names there are now: a CTE named like another plugin's table too.
    db.run("CREATE TABLE p_other__x (a)");
    expect(() => made("CREATE TRIGGER p_notes__w AFTER INSERT ON p_notes__items BEGIN SELECT (WITH p_other__x AS (SELECT 1) SELECT * FROM p_other__x); END")).toThrow(`its WITH clause names "p_other__x"`);
    expect(schemaNames(db).has("p_notes__f4")).toBe(false);
  });

  test("second layer, a schema change alone: another's virtual table or SQLite's schema never copied into a table; ALTER and DROP of its own pass", () => {
    const db = database();
    db.run("CREATE VIRTUAL TABLE p_notes__s USING fts5(t)");
    for (const sql of ["CREATE TABLE p_notes__c AS SELECT * FROM pet_memory_search", "CREATE TABLE p_notes__c AS SELECT * FROM pragma_table_list"]) {
      expect([sql, compiledRefusal(sql, notes, db, true)]).toEqual([sql, expect.stringContaining("it reaches a virtual table that is not its own")]);
    }
    expect(compiledRefusal("CREATE TABLE p_notes__c AS SELECT * FROM sqlite_schema", notes, db, true)).toContain(`it reaches "sqlite_schema"`);
    for (const sql of ["CREATE TABLE p_notes__c AS SELECT * FROM p_notes__s", "ALTER TABLE p_notes__items RENAME TO p_notes__entries", "ALTER TABLE p_notes__more ADD COLUMN x TEXT", "ALTER TABLE p_notes__s RENAME TO p_notes__s2", "DROP TABLE p_notes__more", "DROP TABLE p_notes__s", "CREATE VIRTUAL TABLE p_notes__s3 USING fts5(t)", "CREATE INDEX p_notes__ix ON p_notes__items (text)"]) {
      expect([sql, compiledRefusal(sql, notes, db, true)]).toEqual([sql, undefined]);
    }
  });
});

/** A reader as the guard's own: each statement finalized at once (an EXPLAIN left open locks its tables). */
function finalized(db: Database): SqlReader {
  return (text, ...params) => { const statement = db.prepare(text); try { return statement.all(...params) as never; } finally { statement.finalize(); } };
}
