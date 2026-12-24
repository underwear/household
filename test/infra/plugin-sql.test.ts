import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { checkPluginSql, guardedSql, guardedSteps, ownership, PluginSqlRefused, schemaNames, SqlitePluginStorage, type SqlScope } from "../../src/infra/plugin-sql";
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
    CREATE TABLE p_notes_items (id INTEGER PRIMARY KEY, text TEXT, state TEXT);
    CREATE TABLE p_notes_more (id INTEGER PRIMARY KEY, item INTEGER);
    CREATE TABLE p_notes_extra_rows (id INTEGER PRIMARY KEY);`);
  return db;
}

const notes: SqlScope = { label: "Notes", prefix: "p_notes_", own: ownership("p_notes_", [], ["p_notes_extra_"]) };
/** Memory, with its legacy grant: its old tables and triggers. */
const memory: SqlScope = { label: "Memory", prefix: "p_memory_", own: ownership("p_memory_", ["pet_memory", "pet_memory_search", "memory_insert"]) };
/** Memory without the grant: its old tables are not its own. */
const ungranted: SqlScope = { label: "Memory", prefix: "p_memory_", own: ownership("p_memory_", []) };

const refusal = (sql: string, scope: SqlScope = notes, db = database()) => {
  try { checkPluginSql(sql, scope, schemaNames(db)); return undefined; } catch (error) {
    if (!(error instanceof PluginSqlRefused)) throw error;
    return error.message;
  }
};

describe("the guard table: what a plugin's SQL may name", () => {
  test("its own tables: reads, writes, joins, CTEs, subqueries, its own schema changes", () => {
    for (const sql of [
      "SELECT * FROM p_notes_items",
      "SELECT i.text FROM p_notes_items AS i, p_notes_more m WHERE m.item = i.id",
      "SELECT * FROM p_notes_items JOIN p_notes_more ON p_notes_more.item = p_notes_items.id, p_notes_items AS again",
      "WITH recent AS (SELECT * FROM p_notes_items ORDER BY id DESC LIMIT 5) SELECT * FROM recent",
      "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 3) SELECT x FROM n",
      "INSERT INTO p_notes_items (text) SELECT text FROM p_notes_items WHERE id IN (SELECT item FROM p_notes_more)",
      "INSERT INTO p_notes_items (id, text) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET text = excluded.text",
      "UPDATE p_notes_items SET text = (SELECT count(*) FROM p_notes_more) WHERE state IS DISTINCT FROM 'x'",
      "DELETE FROM p_notes_items WHERE id IN p_notes_more",
      "SELECT value FROM p_notes_items, json_each(p_notes_items.text)",
      "SELECT * FROM (p_notes_items, p_notes_more)",
      "CREATE TABLE IF NOT EXISTS p_notes_tags (id INTEGER PRIMARY KEY, item INTEGER REFERENCES p_notes_items(id))",
      "CREATE UNIQUE INDEX IF NOT EXISTS p_notes_by_text ON p_notes_items (text)",
      "CREATE VIEW p_notes_view AS SELECT * FROM p_notes_items",
      "CREATE VIRTUAL TABLE p_notes_search USING fts5(text, content='p_notes_items', content_rowid='id')",
      "CREATE TRIGGER p_notes_t AFTER UPDATE OF text ON p_notes_items BEGIN UPDATE p_notes_more SET item = CASE WHEN new.id > 0 THEN new.id END WHERE id = old.id; DELETE FROM p_notes_more WHERE item = old.id; END",
      "ALTER TABLE p_notes_items RENAME TO p_notes_entries",
      "ALTER TABLE p_notes_items RENAME COLUMN text TO body",
      "DROP TABLE IF EXISTS p_notes_more",
      "SELECT * FROM main.p_notes_items",
      "SELECT 'sqlite_master is only text here' FROM p_notes_items",
    ]) expect([sql, refusal(sql)]).toEqual([sql, undefined]);
  });

  test("a legacy table only with its id's grant, its FTS shadow tables and its old triggers with it", () => {
    const sql = ["SELECT * FROM pet_memory", "SELECT * FROM pet_memory_search WHERE pet_memory_search MATCH 'x'", "SELECT * FROM pet_memory_search_data", "DROP TRIGGER IF EXISTS memory_insert",
      "CREATE TRIGGER IF NOT EXISTS memory_insert AFTER INSERT ON pet_memory BEGIN INSERT INTO pet_memory_search(rowid, key, value) VALUES (new.id, new.key, new.value); END"];
    for (const each of sql) expect([each, refusal(each, memory)]).toEqual([each, undefined]);
    expect(refusal("SELECT * FROM pet_memory", ungranted)).toBe(`plugin Memory's SQL: the table "pet_memory" is not its own: its tables are named p_memory_…`);
    expect(refusal("SELECT * FROM pet_memory_search_data", ungranted)).toContain(`"pet_memory_search_data" is not its own`);
    expect(refusal("SELECT * FROM pet_memory_search_idx", notes)).toContain(`"pet_memory_search_idx" is not its own`);
  });

  test("every way to another's table the design lists is refused, naming what it named, never the statement", () => {
    const cases: [string, string][] = [
      ["SELECT secret FROM pets", `the table "pets" is not its own`],
      ["SELECT * FROM p_notes_items, pets", `the table "pets" is not its own`], // a comma join
      ["SELECT * FROM p_notes_items JOIN p_notes_more ON 1, pets", `the table "pets" is not its own`], // a comma after a join's constraint
      ["SELECT * FROM (p_notes_items, pets)", `the table "pets" is not its own`], // a parenthesised join
      ["SELECT * FROM p_notes_items LEFT OUTER JOIN pets ON 1", `the table "pets" is not its own`],
      ["WITH x AS (SELECT secret FROM pets) SELECT * FROM x", `the table "pets" is not its own`], // a CTE body
      ["WITH pets AS (SELECT 1) SELECT * FROM pets", `its WITH clause names "pets", which is another's table`], // a CTE taking another's name
      ["WITH p_notes_cte AS (SELECT 1) DELETE FROM state", `the table "state" is not its own`], // a CTE never counts as a DML target
      ["SELECT * FROM p_notes_items WHERE id IN pets", `the table "pets" is not its own`], // IN table
      ["SELECT (SELECT secret FROM pets) FROM p_notes_items", `the table "pets" is not its own`],
      ["INSERT INTO p_notes_items (text) SELECT secret FROM pets", `the table "pets" is not its own`],
      ["INSERT INTO pets (name) VALUES ('x')", `the table "pets" is not its own`],
      ["REPLACE INTO state VALUES ('k', 'v')", `the table "state" is not its own`],
      ["UPDATE OR IGNORE pets SET secret = NULL", `the table "pets" is not its own`],
      ["DELETE FROM state", `the table "state" is not its own`],
      ["SELECT * FROM 'pets'", `the table "pets" is not its own`], // a string SQLite takes as a name
      ["SELECT * FROM \"PETS\"", `the table "pets" is not its own`],
      ["ALTER TABLE pets RENAME TO p_notes_pets", `the table "pets" is not its own`],
      ["ALTER TABLE p_notes_items RENAME TO items", `the new name "items" is not its own`],
      ["CREATE VIEW p_notes_v AS SELECT secret FROM pets", `the table "pets" is not its own`],
      ["CREATE VIEW leak AS SELECT * FROM p_notes_items", `the view "leak" is not its own`],
      ["CREATE TABLE p_notes_copy AS SELECT * FROM pets", `the table "pets" is not its own`],
      ["CREATE INDEX p_notes_i ON pets (name)", `the table "pets" is not its own`],
      ["CREATE INDEX idx_pets ON p_notes_items (text)", `the index "idx_pets" is not its own`],
      ["CREATE TABLE p_notes_t (id INTEGER REFERENCES pets(id))", `the table it references, "pets" is not its own`],
      ["CREATE TRIGGER p_notes_t AFTER DELETE ON pets BEGIN SELECT 1; END", `the table "pets" is not its own`],
      ["CREATE TEMP TRIGGER p_notes_t AFTER INSERT ON p_notes_items BEGIN DELETE FROM pets; END", `the table "pets" is not its own`],
      ["CREATE TRIGGER p_notes_t AFTER INSERT ON p_notes_items BEGIN SELECT CASE WHEN 1 THEN 2 END; UPDATE state SET value = 1; END", `the table "state" is not its own`],
      ["CREATE TRIGGER p_notes_t AFTER INSERT ON p_notes_items WHEN (SELECT 1 FROM pets) BEGIN SELECT 1; END", `the table "pets" is not its own`],
      ["CREATE VIRTUAL TABLE p_notes_s USING fts5(name, content='pets')", `the FTS table's content "pets" is not its own`],
      ["CREATE VIRTUAL TABLE p_notes_s USING dbstat", `the virtual table module "dbstat" is not one a plugin may use`],
      ["SELECT * FROM pet_memory_search_content", `"pet_memory_search_content" is not its own`], // an FTS shadow table of another's
      ["SELECT * FROM p_notes_extra_rows", `the table "p_notes_extra_rows" is not its own`], // a longer prefix is another plugin's
      ["SELECT * FROM pragma_table_info('pets')", `the table-valued function "pragma_table_info" is not one a plugin may read`],
      ["SELECT * FROM dbstat", `the table "dbstat" is not its own`],
      ["SELECT * FROM other.p_notes_items", `it names another database ("other")`],
      ["SELECT name, sql FROM sqlite_master", `it names "sqlite_master", SQLite's own`],
      ["SELECT * FROM \"sqlite_schema\"", `it names "sqlite_schema", SQLite's own`],
      ["SELECT * FROM main.sqlite_temp_master", `it names "sqlite_temp_master", SQLite's own`],
      ["ATTACH DATABASE '/tmp/x.db' AS x", `"ATTACH" statements are not a plugin's`],
      ["DETACH x", `"DETACH" statements are not a plugin's`],
      ["PRAGMA table_info(pets)", `"PRAGMA" statements are not a plugin's`],
      ["VACUUM INTO '/tmp/copy.db'", `"VACUUM" statements are not a plugin's`],
      ["EXPLAIN SELECT * FROM p_notes_items", `"EXPLAIN" statements are not a plugin's`],
      ["ANALYZE", `"ANALYZE" statements are not a plugin's`],
      ["BEGIN", `"BEGIN" statements are not a plugin's`],
      ["INSERT OR ROLLBACK INTO p_notes_items (text) VALUES ('x')", "ROLLBACK ends a transaction under Household"],
      ["SELECT 1 FROM p_notes_items; DELETE FROM pets", `the table "pets" is not its own`], // a statement split by ;
      ["SELECT 1 FROM p_notes_items /* ; */ ; DROP TABLE pets -- the rest", `the table "pets" is not its own`],
      ["SELECT * FROM p_notes_items , pets", "a character outside ASCII that is not quoted"],
      ["CREATE TRIGGER p_notes_t AFTER INSERT ON p_notes_items BEGIN SELECT 1; END; ATTACH 'x' AS y", `"ATTACH" statements are not a plugin's`],
    ];
    for (const [sql, words] of cases) expect([sql, refusal(sql)]).toEqual([sql, expect.stringContaining(words)]);
    // What it says never holds the statement's values.
    expect(refusal("INSERT INTO pets (secret) VALUES ('hunter2')")).not.toContain("hunter2");
  });

  test("a CTE named like a table is no way to another's: DML takes the real table, so a CTE name never counts there", () => {
    const db = database();
    expect(refusal("WITH p_notes_gone AS (SELECT 1) DELETE FROM pets", notes, db)).toContain(`the table "pets" is not its own`);
    expect(refusal("WITH p_notes_gone AS (SELECT * FROM p_notes_items) SELECT * FROM p_notes_gone", notes, db)).toBeUndefined();
    // Even with a schema that does not list the table yet (so no CTE name clashes with it), the DML target is the table.
    expect(() => checkPluginSql("WITH pets AS (SELECT 1) DELETE FROM pets", notes, new Set())).toThrow(`the table "pets" is not its own`);
    expect(() => checkPluginSql("WITH pets AS (SELECT 1) SELECT * FROM pets", notes, new Set())).not.toThrow();
  });
});

describe("the guarded handle (ctx.storage)", () => {
  test("runs its own SQL, refuses another's, one statement per query, and a synchronous transaction", () => {
    const db = database();
    const sql = guardedSql(db, notes, () => "plugin Notes is turned off");
    expect(sql.run("INSERT INTO p_notes_items (text) VALUES (?)", ["one"]).changes).toBe(1);
    expect(sql.query<{ text: string }>("SELECT text FROM p_notes_items").all()).toEqual([{ text: "one" }]);
    expect(() => sql.query("SELECT secret FROM pets")).toThrow(`the table "pets" is not its own`);
    expect(() => sql.run("SELECT 1 FROM p_notes_items; SELECT secret FROM pets")).toThrow(`the table "pets" is not its own`);
    expect(() => sql.query("SELECT 1 FROM p_notes_items; SELECT 2 FROM p_notes_items")).toThrow("one statement at a time here");
    expect(() => sql.run("INSERT INTO p_notes_items (text) VALUES (?); DELETE FROM p_notes_items", ["x"])).toThrow("one statement at a time here");
    // A transaction: all of it or none; a promise from it is refused (and nothing of it kept).
    expect(() => sql.transaction(() => { sql.run("INSERT INTO p_notes_items (text) VALUES ('two')"); throw new Error("no"); })).toThrow("no");
    expect(() => sql.transaction(async () => { sql.run("INSERT INTO p_notes_items (text) VALUES ('three')"); })).toThrow("returned a promise");
    expect(sql.transaction(() => sql.run("INSERT INTO p_notes_items (text) VALUES ('four')").changes)).toBe(1);
    expect(db.query("SELECT text FROM p_notes_items ORDER BY id").all()).toEqual([{ text: "one" }, { text: "four" }]);
    expect(db.query("SELECT secret FROM pets").get()).toEqual({ secret: "s3cret" });
  });

  test("closed, it refuses everything, the statements it made too", () => {
    const sql = guardedSql(database(), notes, () => "plugin Notes is turned off");
    const statement = sql.query("SELECT text FROM p_notes_items");
    sql.close();
    expect(() => statement.all()).toThrow("plugin Notes is turned off");
    expect(() => sql.run("SELECT 1 FROM p_notes_items")).toThrow("plugin Notes is turned off");
    expect(() => sql.query("SELECT 1 FROM p_notes_items")).toThrow("plugin Notes is turned off");
    expect(() => sql.transaction(() => 1)).toThrow("plugin Notes is turned off");
  });
});

describe("the guard on migration steps", () => {
  const run = (fn: () => unknown) => fn();
  const storage = (db: Database) => new SqlitePluginStorage(db, () => "aside");
  const migrate = (db: Database, steps: PluginMigration[], scope: SqlScope = notes) => storage(db).migrate("notes", guardedSteps(steps, scope, () => schemaNames(db), (_what, fn) => run(fn)));

  test("its own steps run, SQL and functions, and record its version; nothing but its own objects is made", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE owner_versions (owner TEXT PRIMARY KEY, version INTEGER NOT NULL)");
    db.run("CREATE TABLE pets (id INTEGER PRIMARY KEY)");
    const before = schemaNames(db);
    expect(migrate(db, [
      "CREATE TABLE p_notes_items (id INTEGER PRIMARY KEY, text TEXT); CREATE INDEX p_notes_by_text ON p_notes_items (text)",
      (sql) => { sql.transaction(() => sql.run("INSERT INTO p_notes_items (text) VALUES (?)", ["first"])); return undefined; },
    ])).toBeUndefined();
    expect(storage(db).version("notes")).toBe(2);
    expect([...schemaNames(db)].filter((name) => !before.has(name)).sort()).toEqual(["p_notes_by_text", "p_notes_items"]);
    expect(db.query("SELECT text FROM p_notes_items").all()).toEqual([{ text: "first" }]);
  });

  test("a step naming another's table fails the owner's upgrade whole, nothing of it kept", () => {
    for (const steps of [
      ["CREATE TABLE p_notes_items (id INTEGER)", "INSERT INTO p_notes_items SELECT id FROM pets"],
      ["CREATE TABLE p_notes_items (id INTEGER)", (sql) => { sql.run("DELETE FROM pets"); return undefined; }],
      ["CREATE TABLE p_notes_items (id INTEGER)", (sql) => { sql.query("SELECT * FROM sqlite_master").all(); return undefined; }],
      ["CREATE TABLE p_notes_items (id INTEGER); ATTACH ':memory:' AS x"],
    ] as PluginMigration[][]) {
      const db = new Database(":memory:");
      db.run("CREATE TABLE owner_versions (owner TEXT PRIMARY KEY, version INTEGER NOT NULL)");
      db.run("CREATE TABLE pets (id INTEGER PRIMARY KEY)");
      db.run("INSERT INTO pets (id) VALUES (1)");
      const problem = migrate(db, steps);
      expect(problem).toMatchObject({ owner: "notes", kind: "failed", version: 0, known: steps.length });
      expect(problem!.error.message).toMatch(/is not its own|SQLite's own|statements are not a plugin's/);
      expect(schemaNames(db).has("p_notes_items")).toBe(false);
      expect(db.query("SELECT count(*) AS n FROM pets").get()).toEqual({ n: 1 });
      expect(storage(db).version("notes")).toBe(0);
    }
  });
});
