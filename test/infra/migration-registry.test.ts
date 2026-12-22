import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
 * A top-level declaration of infra/sqlite-schema.ts as written there (its doc comment aside): the source a frozen
 * step runs, read from the file so that it does not depend on how Bun prints a function.
 */
function declaration(source: string, name: string): string {
  const start = /^(?:export )?(?:function|const|type) (\w+)/;
  const lines = source.split("\n");
  const at = lines.findIndex((line) => start.exec(line)?.[1] === name);
  if (at < 0) throw new Error(`no declaration ${name} in sqlite-schema.ts`);
  let end = at + 1;
  while (end < lines.length && !start.test(lines[end]!) && !/^(\/\*\*|\/\/)/.test(lines[end]!)) end++;
  return lines.slice(at, end).join("\n").trimEnd();
}

/** The frozen history's steps, by position: SQL by its text, a function by its source (`name:hash`). */
const HISTORY_HASHES = [
  "33684c65c0f4c4f0", "ffb25ad52826e7d8", "2553789e8d951fb7", "514d109592a6e62e", "b8fc28de51ffdb56",
  "05b5503f56d06950", "placeAndPersonIds:a015cf80e2335989", "d20f4a51a9a7980f", "7490981319e7f6a0",
  "recordKeysAndSenders:b075093f776ab4ad", "recordChannels:c379e08e8898b67f", "33796a5a81531ea3",
  "journalsAndChannels:4909d982ac2b1858", "4b5747affd774bd2", "138be36c648e2b98", "40aa77f4e87dd75e",
  "8256990fcdcb6e12", "6ef50701c8e7ecf6", "db4755f3a1bea60f", "a191af21f5f10f49", "6dcded1474daf0a3",
  "8662f05025807896", "ba6b48ffbd9d0394", "55f09a0f07978ea3", "bf646be5f4208401",
];

/** What the history's functions reach in the same file: changing one changes what a past step did. */
const HELPER_HASHES: Record<string, string> = {
  mint: "9af823dfc4759e31",
  houseOf: "63c2b1c13cdb94df",
  CHAT_SEARCH: "f58cc402a36bdb32",
  CHANNEL_MAX: "a6c9da38e57611db",
  OldChannel: "54846ddec9ec037d",
  channelColumn: "fdd41f8396d674cc",
  factsColumn: "c7a7fe8d40fb6ff3",
  QueuedMeta: "f15410d7e7c5ac9c",
  channelOf: "d80a474dc8ace236",
  shownOf: "a582773cb30e30e4",
  floorKey: "66954bd22ddbb641",
};

test("the shared history is frozen: no step is edited, moved or added (a new one goes into CORE_MIGRATIONS)", () => {
  const source = readFileSync(join(import.meta.dir, "../../src/infra/sqlite-schema.ts"), "utf8");
  const hashes = SCHEMA_HISTORY.map((step) => (typeof step === "string" ? sha(step) : `${step.name}:${sha(declaration(source, step.name))}`));
  expect(hashes).toEqual(HISTORY_HASHES);
  expect(SCHEMA_VERSION).toBe(HISTORY_HASHES.length);
  expect(Object.fromEntries(Object.keys(HELPER_HASHES).map((name) => [name, sha(declaration(source, name))]))).toEqual(HELPER_HASHES);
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

test("owners are named once each, in lower case", () => {
  expect(() => new MigrationRegistry([coreMigrations(), coreMigrations()])).toThrow("listed twice");
  expect(() => new MigrationRegistry([{ owner: "Notes", migrations: [] }])).toThrow("lower-case");
  expect(new MigrationRegistry([coreMigrations()]).owners()).toEqual(["core"]);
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
