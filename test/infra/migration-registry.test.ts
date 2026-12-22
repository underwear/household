import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "oxc-parser";
import { inspectMigrations } from "../../src/app/migrations";
import { HouseholdError } from "../../src/core/errors";
import { CORE_OWNER, MigrationRegistry, type OwnerMigration } from "../../src/infra/migration-registry";
import { CORE_MIGRATIONS, coreMigrations, SCHEMA_HISTORY } from "../../src/infra/sqlite-schema";
import { SCHEMA_VERSION, SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";
import { v22Database } from "./v22-database";

/** The last `user_version` v0.15 wrote: the history before its end (the step that made `owner_versions`). */
const V015 = 24;

const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/**
 * The source text of a frozen step or helper, as its meaning: its syntax tree (top-level declaration `name` of
 * infra/sqlite-schema.ts, read from the file so that it does not depend on how Bun prints a function) without
 * positions, raw spellings or comments, whitespace in its strings collapsed. Reformatting it changes nothing here.
 */
function declaration(program: { body: unknown[] }, name: string): string {
  type Node = { type: string; id?: { name?: string }; declaration?: Node; declarations?: { id: { name?: string } }[] };
  const named = (node: Node): boolean =>
    node.id?.name === name || !!node.declarations?.some((each) => each.id.name === name) || (!!node.declaration && named(node.declaration));
  const node = (program.body as Node[]).find(named);
  if (!node) throw new Error(`no declaration ${name} in sqlite-schema.ts`);
  const found = node.declaration && named(node.declaration) ? node.declaration : node; // `export` is no part of it
  return JSON.stringify(found, (key, value: unknown) =>
    ["start", "end", "range", "loc", "raw"].includes(key) ? undefined : typeof value === "string" ? value.replace(/\s+/g, " ").trim() : value,
  );
}

/** SQL as its meaning: without `--` comments, whitespace collapsed. */
const sqlOf = (sql: string) => sql.replace(/--[^\n]*/g, " ").replace(/\s+/g, " ").trim();

const schemaSource = () => {
  const path = join(import.meta.dir, "../../src/infra/sqlite-schema.ts");
  return parseSync(path, readFileSync(path, "utf8"), { sourceType: "module", lang: "ts", preserveParens: false }).program;
};

/** The frozen history's steps, by position: SQL by its text, a function by its source (`name:hash`). */
const HISTORY_HASHES = [
  "78c2f2f1a624c3eb", "bc80066fa617934a", "2553789e8d951fb7", "1e448548da982765", "22ef38e8a2be28f1",
  "ca665c7586a9331e", "placeAndPersonIds:36df8bf0eca30b97", "85642da896ef7f39", "3ff0da4b9e4cf6f8",
  "recordKeysAndSenders:1f0b81bf2c45f9a3", "recordChannels:574d4a4c2987ed76", "33796a5a81531ea3",
  "journalsAndChannels:e2ec9d5b31ca256b", "bdeb2c8ebc0ce57e", "5701298cbe15f3d5", "40aa77f4e87dd75e",
  "8256990fcdcb6e12", "94737dee1ad7897e", "e64d484ad815aa9e", "c65211760209b297", "6dcded1474daf0a3",
  "8662f05025807896", "5dc00745eb04a98e", "a55fd90c580333e4", "b73c48966fb952d6",
];

/**
 * What the history's functions reach: in the same file, and the frozen copies of core's helpers they call
 * (`PREFIX`, `ID`, `makeId`, `parseId`, `parsePlaceKey`). Changing one changes what a past step did.
 */
const HELPER_HASHES: Record<string, string> = {
  mint: "ba84c8531ec96b1f",
  houseOf: "eacc12d534f14a6c",
  CHAT_SEARCH: "3d407449586cb1df",
  CHANNEL_MAX: "3f55202992054da8",
  OldChannel: "5d93b0bfe2ebd976",
  channelColumn: "721476faeb321d6c",
  factsColumn: "4115d00072675fb3",
  QueuedMeta: "fe8a684d72ce1b78",
  channelOf: "4140d0ce85348f77",
  shownOf: "fd56e74db3461bc4",
  floorKey: "9406097c62dda0e7",
  PREFIX: "a006a1d263bd2688",
  ID: "e7f8fa592a395685",
  makeId: "bc8d1043af039c9e",
  parseId: "d4cfb35ffbb77841",
  parsePlaceKey: "809006c93e0f315a",
};

test("the shared history is frozen: no step is edited, moved or added (a new one goes into CORE_MIGRATIONS)", () => {
  const program = schemaSource();
  const hashes = SCHEMA_HISTORY.map((step) => (typeof step === "string" ? sha(sqlOf(step)) : `${step.name}:${sha(declaration(program, step.name))}`));
  expect(hashes).toEqual(HISTORY_HASHES);
  expect(SCHEMA_VERSION).toBe(HISTORY_HASHES.length);
  expect(Object.fromEntries(Object.keys(HELPER_HASHES).map((name) => [name, sha(declaration(program, name))]))).toEqual(HELPER_HASHES);
  // Nothing the history runs comes from elsewhere: from other files it takes types only (the registry is no step's).
  type Import = { type: string; importKind?: string; source: { value: string } };
  const imported = (program.body as Import[]).filter((node) => node.type === "ImportDeclaration" && node.importKind !== "type").map((node) => node.source.value);
  expect(imported).toEqual(["./migration-registry"]);
});

test("the frozen hashes ignore formatting and comments, not meaning", () => {
  const parse = (source: string) => parseSync("x.ts", source, { sourceType: "module", lang: "ts", preserveParens: false }).program;
  const base = declaration(parse("function f(db: D) {\n  db.run(`SELECT  1;`);\n}"), "f");
  expect(declaration(parse("// a note\nexport function f(db: D) { /* why */ db.run(`SELECT 1;`) }"), "f")).toBe(base);
  expect(declaration(parse("function f(db: D) { db.run(`SELECT 2;`); }"), "f")).not.toBe(base);
  expect(sqlOf("CREATE TABLE t (a);\n  -- a note\n  CREATE INDEX i ON t(a);")).toBe(sqlOf("CREATE TABLE t (a); CREATE INDEX i ON t(a);"));
});

/** Runs the history's steps up to `version` as the Household of that version did (one transaction each). */
function historyTo(db: Database, version: number): void {
  const { user_version: from } = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
  SCHEMA_HISTORY.slice(from, version).forEach((step, i) =>
    db.transaction(() => {
      if (typeof step === "string") db.run(step);
      else step(db);
      db.run(`PRAGMA user_version = ${from + i + 1}`);
    })(),
  );
}

type SchemaRow = { type: string; name: string; tbl_name: string; sql: string | null };
const schemaOf = (db: Database) => db.query<SchemaRow, []>("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
const ownerVersions = (db: Database) => db.query<{ owner: string; version: number }, []>("SELECT owner, version FROM owner_versions ORDER BY owner").all();
const tables = (db: Database) => db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(({ name }) => name);

/** Every row of every table, each table's rows in a stable order. */
function contents(db: Database): Record<string, string[]> {
  return Object.fromEntries(tables(db).map((name) => [name, db.query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`).all().map((row) => JSON.stringify(row, (_, value) => (value instanceof Uint8Array ? [...value] : value))).sort()]));
}

/** A registry with Household's core (given steps, or today's) and the owners given. */
const registryOf = (core: readonly OwnerMigration[], ...owners: { owner: string; migrations: OwnerMigration[] }[]) =>
  new MigrationRegistry([{ owner: CORE_OWNER, migrations: core, required: true }, ...owners]);

test("a database v0.15 left (user_version 24, with data) upgrades: nothing changes but owner_versions, core at 0", () => {
  const path = join(tempDir(), "household.db");
  v22Database(path);
  const old = new Database(path);
  historyTo(old, V015);
  old.run("INSERT INTO state (key, value) VALUES ('telegram.1.offset', '42')");
  old.run("INSERT INTO web_sessions (hash, expires) VALUES ('h', 99)");
  const schema = schemaOf(old), data = contents(old);
  expect(tables(old)).not.toContain("owner_versions");
  old.close();

  const store = new SqliteStore(path);
  expect(store.dataProblems).toEqual([]);
  expect(store.unfinished("work", "sibling")).toMatchObject([{ text: "still queued" }]);
  expect(store.get("telegram.1.offset")).toBe("42");
  store.close();
  const upgraded = new Database(path);
  expect(upgraded.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
  expect(schemaOf(upgraded).filter((row) => row.tbl_name !== "owner_versions")).toEqual(schema);
  const { owner_versions: versions, ...rest } = contents(upgraded);
  expect(rest).toEqual(data);
  expect(versions).toEqual([JSON.stringify({ owner: "core", version: 0 })]);
  upgraded.close();
});

test("a fresh database's schema is v0.15's plus owner_versions, core at 0", () => {
  const old = new Database(":memory:");
  historyTo(old, V015);
  const path = join(tempDir(), "household.db");
  new SqliteStore(path).close();
  const fresh = new Database(path);
  expect(schemaOf(fresh).filter((row) => row.tbl_name !== "owner_versions")).toEqual(schemaOf(old));
  expect(schemaOf(fresh).filter((row) => row.tbl_name === "owner_versions").map(({ type, name }) => [type, name])).toEqual([["index", "sqlite_autoindex_owner_versions_1"], ["table", "owner_versions"]]);
  expect(ownerVersions(fresh)).toEqual([{ owner: "core", version: CORE_MIGRATIONS.length }]);
  expect(CORE_MIGRATIONS.length).toBe(0); // the bridge: core starts where the history ends
  fresh.close();
  old.close();
});

test("an owner newer than the code is refused for itself only: the database opens, core and the others still migrate", () => {
  const path = join(tempDir(), "household.db");
  new SqliteStore(path).close();
  const seed = new Database(path);
  seed.run("CREATE TABLE p_notes_items (text TEXT); INSERT INTO p_notes_items VALUES ('kept'); INSERT INTO owner_versions VALUES ('notes', 3)");
  seed.close();

  const registry = registryOf(["CREATE TABLE core_next (a TEXT)"], { owner: "notes", migrations: ["DROP TABLE p_notes_items"] }, { owner: "later", migrations: ["CREATE TABLE p_later (a TEXT)"] });
  const store = new SqliteStore(path, registry);
  expect(store.dataProblems.map(({ owner, kind, version, known }) => ({ owner, kind, version, known }))).toEqual([{ owner: "notes", kind: "newer", version: 3, known: 1 }]);
  const [problem] = store.dataProblems;
  expect(problem!.error).toBeInstanceOf(HouseholdError);
  expect(problem!.error.message).toBe("the data of notes is version 3, newer than this Household knows (1): it is left as it is; update Household, or restore a backup from before");
  store.set("still", "works");
  store.close();
  const db = new Database(path);
  expect(ownerVersions(db)).toEqual([{ owner: "core", version: 1 }, { owner: "later", version: 1 }, { owner: "notes", version: 3 }]);
  expect(tables(db)).toContain("core_next");
  expect(tables(db)).toContain("p_later");
  expect(db.query("SELECT text FROM p_notes_items").all()).toEqual([{ text: "kept" }]); // its data as it was
  db.close();
});

test("an owner whose migration throws rolls back its own steps only; the next start tries again", () => {
  const path = join(tempDir(), "household.db");
  let broken = true;
  const steps = (): OwnerMigration[] => ["CREATE TABLE p_b (x INTEGER)", "INSERT INTO p_b VALUES (1)", () => { if (broken) throw new Error("boom"); }];
  const registry = () => registryOf([], { owner: "a", migrations: ["CREATE TABLE p_a (x INTEGER)"] }, { owner: "b", migrations: steps() }, { owner: "c", migrations: ["CREATE TABLE p_c (x INTEGER)"] });
  const store = new SqliteStore(path, registry());
  expect(store.dataProblems.map(({ owner, kind, version, known, error }) => ({ owner, kind, version, known, message: error.message }))).toEqual([
    { owner: "b", kind: "failed", version: 0, known: 3, message: "the data of b could not be upgraded from version 0 to 3 (boom): it is left as it was; the next start tries again" },
  ]);
  store.close();
  const db = new Database(path);
  expect(ownerVersions(db)).toEqual([{ owner: "a", version: 1 }, { owner: "c", version: 1 }, { owner: "core", version: 0 }]);
  expect(tables(db)).not.toContain("p_b"); // its first steps went with the one that failed
  expect(tables(db)).toEqual(expect.arrayContaining(["p_a", "p_c"]));
  db.close();

  broken = false;
  const again = new SqliteStore(path, registry());
  expect(again.dataProblems).toEqual([]);
  again.close();
  const fixed = new Database(path);
  expect(ownerVersions(fixed).find(({ owner }) => owner === "b")).toEqual({ owner: "b", version: 3 });
  expect(fixed.query("SELECT x FROM p_b").all()).toEqual([{ x: 1 }]);
  fixed.close();
});

test("Household's own core is required: newer than the code, or failing, the database does not open and nothing after it runs", () => {
  const newer = join(tempDir(), "household.db");
  new SqliteStore(newer).close();
  const seed = new Database(newer);
  seed.run("UPDATE owner_versions SET version = 2 WHERE owner = 'core'");
  seed.close();
  expect(() => new SqliteStore(newer, registryOf(["CREATE TABLE core_next (a TEXT)"]))).toThrow("Household's own data is version 2, newer than this Household knows (1)");

  const failing = join(tempDir(), "household.db");
  const registry = registryOf(["CREATE TABLE core_next (a TEXT)", "NOT SQL"], { owner: "later", migrations: ["CREATE TABLE p_later (a TEXT)"] });
  expect(() => new SqliteStore(failing, registry)).toThrow(HouseholdError);
  const db = new Database(failing);
  expect(ownerVersions(db)).toEqual([{ owner: "core", version: 0 }]);
  expect(tables(db)).not.toContain("core_next");
  expect(tables(db)).not.toContain("p_later");
  db.close();
});

test("an owner the code no longer knows (a plugin taken out) keeps its version and data", () => {
  const path = join(tempDir(), "household.db");
  new SqliteStore(path, registryOf([], { owner: "notes", migrations: ["CREATE TABLE p_notes (a TEXT)"] })).close();
  const store = new SqliteStore(path);
  expect(store.dataProblems).toEqual([]);
  store.close();
  const db = new Database(path);
  expect(ownerVersions(db)).toEqual([{ owner: "core", version: 0 }, { owner: "notes", version: 1 }]);
  expect(tables(db)).toContain("p_notes");
  db.close();
});

test("owners are named once each, in lower case, the required ones first", () => {
  expect(() => new MigrationRegistry([coreMigrations(), coreMigrations()])).toThrow("listed twice");
  expect(() => new MigrationRegistry([{ owner: "Notes", migrations: [] }])).toThrow("lower-case");
  expect(() => new MigrationRegistry([{ owner: "notes", migrations: [] }, coreMigrations()])).toThrow("migration owner 'core' is required: it comes before the owners that are not");
  expect(new MigrationRegistry([coreMigrations(), { owner: "notes", migrations: [] }]).owners()).toEqual(["core", "notes"]);
});

test("a step is synchronous: an async one does not type-check, and one that returns a promise fails, its owner's version not stamped", async () => {
  // @ts-expect-error: a step returns undefined, never a promise
  const typed: OwnerMigration = async () => {};
  expect(typeof typed).toBe("function");
  let finished = false;
  const later = (async (db: Database) => {
    await Promise.resolve();
    db.run("INSERT INTO p_notes VALUES ('too late')");
    finished = true;
  }) as unknown as OwnerMigration;
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path, registryOf([], { owner: "notes", migrations: ["CREATE TABLE p_notes (a TEXT)", later] }, { owner: "after", migrations: ["CREATE TABLE p_after (a TEXT)"] }));
  expect(store.dataProblems.map(({ owner, kind, error }) => ({ owner, kind, message: error.message }))).toEqual([
    { owner: "notes", kind: "failed", message: "the data of notes could not be upgraded from version 0 to 2 (a step returned a promise: steps run synchronously, inside the transaction): it is left as it was; the next start tries again" },
  ]);
  await Bun.sleep(0);
  store.close();
  expect(finished).toBe(false); // what it did after the transaction found the connection closed
  const db = new Database(path);
  expect(ownerVersions(db)).toEqual([{ owner: "after", version: 1 }, { owner: "core", version: 0 }]);
  expect(tables(db)).not.toContain("p_notes");
  db.close();
});

test("a step that throws what is not an Error (null) fails its owner only: the database opens, the others migrate", () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path, registryOf([], { owner: "odd", migrations: [() => { throw null; }] }, { owner: "after", migrations: ["CREATE TABLE p_after (a TEXT)"] }));
  expect(store.dataProblems.map(({ owner, error }) => [owner, error.message])).toEqual([
    ["odd", "the data of odd could not be upgraded from version 0 to 1 (null): it is left as it was; the next start tries again"],
  ]);
  store.close();
  const db = new Database(path);
  expect(ownerVersions(db)).toEqual([{ owner: "after", version: 1 }, { owner: "core", version: 0 }]);
  db.close();
});

/**
 * Two processes running `body` (TypeScript, given `path`, `MigrationRegistry`, `SqliteStore`, `Database`, `coreMigrations`
 * and `notes`: an owner whose second step holds its transaction 400 ms, so the other comes while it runs) on the
 * database at `path` at once; each prints what it left behind.
 */
async function twice(path: string, body: string): Promise<{ code: number; out: string; err: string }[]> {
  const src = (file: string) => JSON.stringify(join(import.meta.dir, "../../src/infra", file));
  const script = join(tempDir(), "open.ts");
  await Bun.write(script, `
    import { Database } from "bun:sqlite";
    import { SqliteStore } from ${src("sqlite-store.ts")};
    import { MigrationRegistry } from ${src("migration-registry.ts")};
    import { coreMigrations } from ${src("sqlite-schema.ts")};
    const path = process.argv[2];
    const slow = (db) => { db.run("INSERT INTO p_notes_seeds VALUES (1)"); Bun.sleepSync(400); return undefined; };
    const notes = { owner: "notes", migrations: ["CREATE TABLE IF NOT EXISTS p_notes_seeds (n INTEGER)", slow] };
    ${body}
  `);
  const runs = [0, 1].map(() => Bun.spawn([process.execPath, script, path], { stdout: "pipe", stderr: "pipe" }));
  return Promise.all(runs.map(async (run) => ({ code: await run.exited, out: (await new Response(run.stdout).text()).trim(), err: await new Response(run.stderr).text() })));
}

const CLEAN = { code: 0, out: "[]", err: "" };

test("two connections migrating an owner at once: its version is read under the write lock, so its steps run exactly once", async () => {
  const path = join(tempDir(), "household.db");
  new SqliteStore(path).close(); // the history and core done: only the owner's steps are left to race
  const results = await twice(path, `
    const db = new Database(path);
    db.run("PRAGMA busy_timeout = 5000");
    const problems = new MigrationRegistry([coreMigrations(), notes]).migrate(db);
    console.log(JSON.stringify(problems.map((problem) => problem.error.message)));
    db.close();
  `);
  expect(results).toEqual([CLEAN, CLEAN]);
  const db = new Database(path);
  expect(db.query("SELECT count(*) AS n FROM p_notes_seeds").get()).toEqual({ n: 1 });
  expect(ownerVersions(db)).toEqual([{ owner: "core", version: 0 }, { owner: "notes", version: 2 }]);
  db.close();
});

test("two stores opening a new database at once: each step of the history and of an owner runs exactly once", async () => {
  const path = join(tempDir(), "household.db");
  const results = await twice(path, `
    const store = new SqliteStore(path, new MigrationRegistry([coreMigrations(), notes]));
    console.log(JSON.stringify(store.dataProblems.map((problem) => problem.error.message)));
    store.close();
  `);
  expect(results).toEqual([CLEAN, CLEAN]);
  const db = new Database(path);
  expect(db.query("SELECT count(*) AS n FROM p_notes_seeds").get()).toEqual({ n: 1 });
  expect(ownerVersions(db)).toEqual([{ owner: "core", version: 0 }, { owner: "notes", version: 2 }]);
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
  db.close();
});

test("house migrate lists an owner's steps still to run, backs up for them, and never refuses a database for a plugin's newer data", () => {
  const dir = tempDir();
  const paths = { configFile: join(dir, "household.yaml"), database: join(dir, "household.db") };
  new SqliteStore(paths.database).close();
  const seed = new Database(paths.database);
  seed.run("INSERT INTO owner_versions VALUES ('notes', 5)");
  seed.close();
  const registry = registryOf(["CREATE TABLE core_next (a TEXT)"], { owner: "notes", migrations: [] }, { owner: "later", migrations: ["CREATE TABLE p_later (a TEXT)"] });
  const report = inspectMigrations(paths, tempDir(), undefined, registry);
  expect(report.database).toEqual({ schema: SCHEMA_VERSION, latest: SCHEMA_VERSION });
  expect(report.pending.filter((each) => each.store === "database")).toEqual([
    { id: 1, store: "database", name: "database tables of Household 0 → 1" },
    { id: 1, store: "database", name: "database tables of later 0 → 1" },
  ]);
  expect(inspectMigrations(paths, tempDir()).pending.filter((each) => each.store === "database")).toEqual([]); // today's: none

  const core = new Database(paths.database);
  core.run("UPDATE owner_versions SET version = 4 WHERE owner = 'core'");
  core.close();
  expect(() => inspectMigrations(paths, tempDir(), undefined, registry)).toThrow("Household's own data at version 4, newer than this Household knows (1)");
});
