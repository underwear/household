import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "oxc-parser";
import { inspectMigrations } from "../../src/app/migrations";
import { HouseholdError } from "../../src/core/errors";
import { controlFree, CORE_OWNER, MigrationRegistry, sqlTokens, type OwnerMigration, type StepDatabase, type StepStatement } from "../../src/infra/migration-registry";
import { CORE_MIGRATIONS, coreMigrations, SCHEMA_HISTORY } from "../../src/infra/sqlite-schema";
import { PLUGIN_HOST_MIGRATIONS } from "../../src/infra/plugin-store";
import { SCHEMA_VERSION, SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";
import { v22Database } from "./v22-database";
import { CONNECTOR_HOST_MIGRATIONS } from "../../src/infra/connector-binding-store";
import { SOURCE_HOST_MIGRATIONS } from "../../src/infra/source-house-store";

/** The last `user_version` v0.15 wrote: the history before its end (the step that made `owner_versions`). */
const V015 = 24;

const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/**
 * The source text of a frozen step or helper, as its meaning: its syntax tree (top-level declaration `name` of
 * infra/sqlite-schema.ts, read from the file so that it does not depend on how Bun prints a function) without
 * positions, raw spellings (`'a'` or `"a"`) or comments; every literal's value exactly. Reformatting it changes nothing
 * here, a string's content does.
 */
function declaration(program: { body: unknown[] }, name: string): string {
  type Node = { type: string; id?: { name?: string }; declaration?: Node; declarations?: { id: { name?: string } }[] };
  const named = (node: Node): boolean =>
    node.id?.name === name || !!node.declarations?.some((each) => each.id.name === name) || (!!node.declaration && named(node.declaration));
  const node = (program.body as Node[]).find(named);
  if (!node) throw new Error(`no declaration ${name} in sqlite-schema.ts`);
  const found = node.declaration && named(node.declaration) ? node.declaration : node; // `export` is no part of it
  return JSON.stringify(found, (key, value: unknown) => (["start", "end", "range", "loc", "raw"].includes(key) ? undefined : value));
}

/**
 * SQL as its meaning (`sqlTokens`): outside quotes ('…', "…", `…`, […]), without comments and with only the spaces that
 * separate two words; quoted text exactly as it is.
 */
function sqlOf(sql: string): string {
  let out = "";
  for (const { text } of sqlTokens(sql)) out += (/[\w$]$/.test(out) && /^[\w$]/.test(text) ? " " : "") + text;
  return out;
}

const schemaSource = () => {
  const path = join(import.meta.dir, "../../src/infra/sqlite-schema.ts");
  return parseSync(path, readFileSync(path, "utf8"), { sourceType: "module", lang: "ts", preserveParens: false }).program;
};

/** The frozen history's steps, by position: SQL by its text, a function by its source (`name:hash`). */
const HISTORY_HASHES = [
  "178fd5ec3d16a90c", "87a1105994289d8f", "2553789e8d951fb7", "f1c11916ab3d6aa5", "b7eb33dd4f9a7f7e",
  "c40e08d919c52350", "placeAndPersonIds:2320bedb2b11c863", "eb5626d640e2bcdc", "d79e3063efe8b878",
  "recordKeysAndSenders:a09797cf4add3e1a", "recordChannels:03e3ea71119c9dbb", "e4263462f11ae12e",
  "journalsAndChannels:b3bda1fdc925ade0", "18285a8c4435f07e", "fea5cc1d63ecaa9d", "40aa77f4e87dd75e",
  "8256990fcdcb6e12", "528552d619d9ed01", "81a6939ed4dc31e1", "d8880d7795414c42", "a585dcc0655223ad",
  "8662f05025807896", "7ccb05ac8b199a98", "7daed1727f4acaed", "f97cdb790efcae43",
];

/**
 * What the history's functions reach: in the same file, and the frozen copies of core's helpers they call
 * (`PREFIX`, `ID`, `makeId`, `parseId`, `parsePlaceKey`). Changing one changes what a past step did.
 */
const HELPER_HASHES: Record<string, string> = {
  mint: "ba84c8531ec96b1f",
  houseOf: "eacc12d534f14a6c",
  CHAT_SEARCH: "50233615658bce1f",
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
  const helpers = Object.fromEntries(Object.keys(HELPER_HASHES).map((name) => [name, sha(declaration(program, name))]));
  const changed = [
    ...hashes.flatMap((hash, at) => (hash === HISTORY_HASHES[at] ? [] : [`step ${at + 1}`])),
    ...(hashes.length === HISTORY_HASHES.length ? [] : [`${hashes.length} steps, not ${HISTORY_HASHES.length}`]),
    ...Object.keys(HELPER_HASHES).flatMap((name) => (helpers[name] === HELPER_HASHES[name] ? [] : [name])),
  ];
  if (changed.length > 0) {
    throw new Error(
      `the frozen history changed (${changed.join(", ")}): a past step never changes, a new one goes into CORE_MIGRATIONS. ` +
        "If only oxc-parser was upgraded (its syntax tree changed), check with git that no step or helper of sqlite-schema.ts changed, then pin the new hashes.",
    );
  }
  expect(SCHEMA_VERSION).toBe(HISTORY_HASHES.length);
  // Nothing the history runs comes from elsewhere: from other files it takes types only (the registry is no step's).
  type Import = { type: string; importKind?: string; source: { value: string } };
  const imported = (program.body as Import[]).filter((node) => node.type === "ImportDeclaration" && node.importKind !== "type").map((node) => node.source.value);
  expect(imported).toEqual(["./migration-registry"]);
});

test("the frozen hashes ignore formatting and comments, not meaning", () => {
  const parse = (source: string) => parseSync("x.ts", source, { sourceType: "module", lang: "ts", preserveParens: false }).program;
  const base = declaration(parse("function f(db: D) {\n  db.run(`SELECT 1;`);\n}"), "f");
  expect(declaration(parse("// a note\nexport function f(db: D) { /* why */ db.run('SELECT 1;') }"), "f")).not.toBe(base); // a template is no string
  expect(declaration(parse("// a note\nexport function f( db : D ) { /* why */ db.run(`SELECT 1;`,) }"), "f")).toBe(base);
  expect(declaration(parse("function f(db: D) { db.run(`SELECT  1;`); }"), "f")).not.toBe(base);
  expect(declaration(parse("function f(db: D) { db.run(`SELECT 2;`); }"), "f")).not.toBe(base);
  expect(sqlOf("CREATE TABLE t (a);\n  -- a note\n  CREATE INDEX i ON t(a);")).toBe(sqlOf("CREATE TABLE t(a); /* why */ CREATE  INDEX i ON t ( a );"));
  // Whitespace inside a JavaScript string, or inside a quoted SQL value, is meaning.
  const placeKey = (source: string) => sha(declaration(parse(source), "parsePlaceKey"));
  const frozen = readFileSync(join(import.meta.dir, "../../src/infra/sqlite-schema.ts"), "utf8");
  expect(placeKey(frozen)).toBe(HELPER_HASHES.parsePlaceKey!);
  expect(frozen).toContain('key?.indexOf("@")');
  expect(placeKey(frozen.replace('key?.indexOf("@")', 'key?.indexOf(" @ ")'))).not.toBe(HELPER_HASHES.parsePlaceKey!);
  expect(sqlOf("INSERT INTO owner_versions VALUES ('core', 0)")).not.toBe(sqlOf("INSERT INTO owner_versions VALUES ('core ', 0)"));
  expect(sqlOf("SELECT 'a -- b', \"x  y\" FROM t")).toBe("SELECT'a -- b',\"x  y\"FROM t");
  expect(sqlOf("SELECT 'it''s  here'")).toBe("SELECT'it''s  here'");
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

/** Core's seventh step's column on the history's `messages` (P5.5): left out where the history is compared, and checked apart. */
const CORE_COLUMN = ", inbox_generation INTEGER)";
const historyOnly = (rows: SchemaRow[]) => rows.map((row) => (row.type === "table" && row.name === "messages" && row.sql?.endsWith(CORE_COLUMN) ? { ...row, sql: `${row.sql.slice(0, -CORE_COLUMN.length)})` } : row));
const historyRows = (rows: string[] | undefined) => (rows ?? []).map((row) => { const { inbox_generation: generation, ...rest } = JSON.parse(row) as Record<string, unknown>; expect(generation).toBeNull(); return JSON.stringify(rest); }).sort();

/** Every row of every table, each table's rows in a stable order. */
function contents(db: Database): Record<string, string[]> {
  return Object.fromEntries(tables(db).map((name) => [name, db.query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`).all().map((row) => JSON.stringify(row, (_, value) => (value instanceof Uint8Array ? [...value] : value))).sort()]));
}

/** A registry with Household's core (given steps, or today's) and the owners given. */
const registryOf = (core: readonly OwnerMigration[], ...owners: { owner: string; migrations: OwnerMigration[] }[]) =>
  new MigrationRegistry([{ owner: CORE_OWNER, migrations: core, required: true }, ...owners]);

/**
 * Core's own tables after the frozen history: the agents' records (B15), the stored approvals and their request ids
 * (P2.2); and the plugin host's (P3.4, its turn targets P5.3b, the turn events it keeps P5.4) and the connectors' bindings (P4.4), optional owners'.
 */
const CORE_TABLES = ["agents", "approvals", "approval_keys", "plugins", "plugin_pending", "turn_targets", "turn_events_kept", "connector_bindings", "connector_pending", "source_houses", "inbox_incarnations"];

test("a database v0.15 left (user_version 24, with data) upgrades: nothing changes but owner_versions and core's own steps (B15: the agents' records, none here; P2.2: the approvals, none here)", () => {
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
  expect(schemaOf(upgraded).find((row) => row.name === "messages")?.sql).toEndWith(CORE_COLUMN);
  expect(historyOnly(schemaOf(upgraded).filter((row) => row.tbl_name !== "owner_versions" && !CORE_TABLES.includes(row.tbl_name)))).toEqual(schema);
  const { owner_versions: versions, agents, approvals, approval_keys: keys, plugins, plugin_pending: pending, turn_targets: targets, turn_events_kept: kept, connector_bindings: bindings, connector_pending: forgets, source_houses: sourceHouses, inbox_incarnations: inboxes, ...rest } = contents(upgraded);
  // Core's sixth step's AUTOINCREMENT counter (none handed out: 0) is the one new row of `sqlite_sequence`.
  expect(rest.sqlite_sequence).toContain(JSON.stringify({ name: "inbox_incarnations", seq: 0 }));
  rest.sqlite_sequence = rest.sqlite_sequence!.filter((row) => row !== JSON.stringify({ name: "inbox_incarnations", seq: 0 }));
  // Each message as it was, with core's seventh step's column empty (no generation: queued before they were kept).
  rest.messages = historyRows(rest.messages);
  expect(rest).toEqual(data);
  expect([agents, approvals, keys, plugins, pending, targets, kept, bindings, forgets, sourceHouses, inboxes]).toEqual([[], [], [], [], [], [], [], [], [], [], []]);
  expect(versions).toEqual([JSON.stringify({ owner: "connector-host", version: CONNECTOR_HOST_MIGRATIONS.length }), JSON.stringify({ owner: "core", version: CORE_MIGRATIONS.length }), JSON.stringify({ owner: "plugin-host", version: PLUGIN_HOST_MIGRATIONS.length }), JSON.stringify({ owner: "source-host", version: SOURCE_HOST_MIGRATIONS.length })]);
  upgraded.close();
});

test("a fresh database's schema is v0.15's plus owner_versions and core's own steps (B15: the agents' records; F4: no cron trigger; P2.2: the approvals)", () => {
  const old = new Database(":memory:");
  historyTo(old, V015);
  const path = join(tempDir(), "household.db");
  new SqliteStore(path).close();
  const fresh = new Database(path);
  // v0.15's trigger moving a cron run with its message's status: core's second step (F4) dropped it.
  const cronTrigger = (row: SchemaRow) => row.type === "trigger" && row.name === "cron_message_status";
  expect(schemaOf(old).filter(cronTrigger)).toHaveLength(1);
  expect(historyOnly(schemaOf(fresh).filter((row) => row.tbl_name !== "owner_versions" && !CORE_TABLES.includes(row.tbl_name)))).toEqual(schemaOf(old).filter((row) => !cronTrigger(row)));
  expect(schemaOf(fresh).filter((row) => row.tbl_name === "owner_versions").map(({ type, name }) => [type, name])).toEqual([["index", "sqlite_autoindex_owner_versions_1"], ["table", "owner_versions"]]);
  expect(schemaOf(fresh).filter((row) => row.tbl_name === "agents").map(({ type, name }) => [type, name])).toEqual([["index", "agents_by_name"], ["index", "sqlite_autoindex_agents_1"], ["table", "agents"]]);
  expect(schemaOf(fresh).filter((row) => row.tbl_name === "approvals" || row.tbl_name === "approval_keys").map(({ type, name }) => [type, name])).toEqual([
    ["index", "approvals_agent"], ["index", "approvals_key"], ["index", "approvals_lock"], ["index", "approvals_open"],
    ["index", "sqlite_autoindex_approval_keys_1"], ["index", "sqlite_autoindex_approvals_1"], ["table", "approval_keys"], ["table", "approvals"],
  ]);
  expect(ownerVersions(fresh)).toEqual([{ owner: "connector-host", version: CONNECTOR_HOST_MIGRATIONS.length }, { owner: "core", version: CORE_MIGRATIONS.length }, { owner: "plugin-host", version: PLUGIN_HOST_MIGRATIONS.length }, { owner: "source-host", version: SOURCE_HOST_MIGRATIONS.length }]);
  expect(schemaOf(fresh).filter((row) => row.tbl_name === "source_houses").map(({ type, name }) => [type, name])).toEqual([["index", "sqlite_autoindex_source_houses_1"], ["table", "source_houses"]]);
  expect(schemaOf(fresh).filter((row) => row.tbl_name === "plugins" || row.tbl_name === "plugin_pending").map(({ type, name }) => [type, name])).toEqual([["index", "sqlite_autoindex_plugins_1"], ["table", "plugin_pending"], ["table", "plugins"]]);
  expect(schemaOf(fresh).filter((row) => row.tbl_name === "connector_bindings" || row.tbl_name === "connector_pending").map(({ type, name }) => [type, name])).toEqual([["index", "sqlite_autoindex_connector_bindings_1"], ["index", "sqlite_autoindex_connector_pending_1"], ["table", "connector_bindings"], ["table", "connector_pending"]]);
  // The bridge: core starts at 0 where the history ends; its first step (B15) made the agents' records, its second (F4)
  // dropped the cron trigger, its third (P2.2) made the stored approvals, its fourth (P2.5) their end's reason, its
  // fifth (P2.7) moved the emails sent into them, its sixth (P5.5) made inboxes' incarnations, its seventh (P5.5) the
  // generation a queued inbox event came from.
  expect(schemaOf(fresh).filter((row) => row.tbl_name === "inbox_incarnations").map(({ type, name }) => [type, name])).toEqual([["index", "sqlite_autoindex_inbox_incarnations_1"], ["table", "inbox_incarnations"]]);
  expect(schemaOf(fresh).find((row) => row.name === "messages")?.sql).toEndWith(CORE_COLUMN);
  expect(CORE_MIGRATIONS.length).toBe(7);
  fresh.close();
  old.close();
});

test("an owner newer than the code is refused for itself only: the database opens, core and the others still migrate", () => {
  const path = join(tempDir(), "household.db");
  new SqliteStore(path, registryOf([])).close();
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
  expect(ownerVersions(db)).toEqual([{ owner: "connector-host", version: CONNECTOR_HOST_MIGRATIONS.length }, { owner: "core", version: CORE_MIGRATIONS.length }, { owner: "notes", version: 1 }, { owner: "plugin-host", version: PLUGIN_HOST_MIGRATIONS.length }, { owner: "source-host", version: SOURCE_HOST_MIGRATIONS.length }]);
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
  let late: unknown;
  const later = (async (db: StepDatabase) => {
    db.run("INSERT INTO p_seen VALUES ('in the transaction')");
    await Promise.resolve();
    try {
      db.run("INSERT INTO p_seen VALUES ('after it')"); // outside any transaction, were it allowed
    } catch (error) {
      late = error;
    }
  }) as unknown as OwnerMigration;
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path, registryOf([], { owner: "first", migrations: ["CREATE TABLE p_seen (a TEXT)"] }, { owner: "notes", migrations: ["CREATE TABLE p_notes (a TEXT)", later] }, { owner: "after", migrations: ["CREATE TABLE p_after (a TEXT)"] }));
  expect(store.dataProblems.map(({ owner, kind, error }) => ({ owner, kind, message: error.message }))).toEqual([
    { owner: "notes", kind: "failed", message: "the data of notes could not be upgraded from version 0 to 2 (a step returned a promise: steps run synchronously, inside the transaction): it is left as it was; the next start tries again" },
  ]);
  await Bun.sleep(0); // the step goes on after its await, the store still open
  expect((late as Error).message).toBe("a migration step's database is used after the step returned: its transaction has ended");
  store.close();
  const db = new Database(path);
  expect(db.query("SELECT a FROM p_seen").all()).toEqual([]); // neither its write in the transaction nor the late one
  expect(ownerVersions(db)).toEqual([{ owner: "after", version: 1 }, { owner: "core", version: 0 }, { owner: "first", version: 1 }]);
  expect(tables(db)).not.toContain("p_notes");
  db.close();
});

test("a step's handle and its statements stop working when the step returns", () => {
  let kept: { db?: StepDatabase; statement?: StepStatement<{ a: string }> } = {};
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path, registryOf([], { owner: "notes", migrations: ["CREATE TABLE p_notes (a TEXT)", (db) => {
    const statement = db.query<{ a: string }>("SELECT a FROM p_notes");
    db.prepare("INSERT INTO p_notes VALUES (?)").run("one");
    expect(statement.all()).toEqual([{ a: "one" }]);
    kept = { db, statement };
    return undefined;
  }] }));
  expect(store.dataProblems).toEqual([]);
  const ended = "a migration step's database is used after the step returned: its transaction has ended";
  expect(() => kept.db!.run("INSERT INTO p_notes VALUES ('two')")).toThrow(ended);
  expect(() => kept.db!.query("SELECT 1")).toThrow(ended);
  expect(() => kept.statement!.get()).toThrow(ended);
  store.close();
});

test("SQLite rolling an owner's transaction back under a step (a conflict, caught): nothing it writes after stays, no version is stamped", () => {
  const path = join(tempDir(), "household.db");
  new SqliteStore(path, registryOf([])).close();
  // Sol's case, with the ROLLBACK where a step's SQL cannot say it (\`INSERT OR ROLLBACK\` itself is refused: next test):
  // a table's own conflict clause. The conflict ends the transaction; the step catches it and writes on.
  const raw = new Database(path);
  raw.run("CREATE TABLE p_seen (a TEXT); CREATE TABLE p_strict (a TEXT UNIQUE ON CONFLICT ROLLBACK); INSERT INTO p_strict VALUES ('taken')");
  raw.close();
  let afterwards: unknown;
  const rolling = (db: StepDatabase) => {
    db.run("INSERT INTO p_seen VALUES ('in the transaction')");
    try {
      db.prepare("INSERT INTO p_strict VALUES (?)").run("taken"); // SQLite rolls the whole transaction back
    } catch { /* caught */ }
    try {
      db.run("INSERT INTO p_seen VALUES ('after it')"); // in autocommit, were it allowed
    } catch (error) {
      afterwards = error;
    }
    return undefined;
  };
  const store = new SqliteStore(path, registryOf([], { owner: "notes", migrations: [rolling] }, { owner: "after", migrations: ["CREATE TABLE p_after (a TEXT)"] }));
  const ended = "the owner's transaction ended under its steps (SQLite rolled it back): nothing more is written, and its version is not recorded";
  expect(store.dataProblems.map(({ owner, error }) => [owner, error.message])).toEqual([
    ["notes", `the data of notes could not be upgraded from version 0 to 1 (${ended}): it is left as it was; the next start tries again`],
  ]);
  expect((afterwards as Error).message).toBe(ended);
  store.close();
  const db = new Database(path);
  expect(db.query("SELECT a FROM p_seen").all()).toEqual([]);
  expect(db.query("SELECT a FROM p_strict").all()).toEqual([{ a: "taken" }]);
  expect(ownerVersions(db)).toEqual([{ owner: "after", version: 1 }, { owner: "core", version: 0 }]);
  db.close();
});

test("a step that swallows SQLite's rollback and writes nothing more still fails: no version is stamped outside its transaction", () => {
  const path = join(tempDir(), "household.db");
  new SqliteStore(path, registryOf([])).close();
  const raw = new Database(path);
  raw.run("CREATE TABLE p_strict (a TEXT UNIQUE ON CONFLICT ROLLBACK); INSERT INTO p_strict VALUES ('taken')");
  raw.close();
  const quiet = (db: StepDatabase) => {
    try {
      db.run("INSERT INTO p_strict VALUES ('taken')");
    } catch { /* caught */ }
    return undefined;
  };
  const store = new SqliteStore(path, registryOf([], { owner: "notes", migrations: [quiet, "CREATE TABLE p_notes (a TEXT)"] }));
  expect(store.dataProblems.map(({ owner, kind }) => [owner, kind])).toEqual([["notes", "failed"]]);
  store.close();
  const db = new Database(path);
  expect(ownerVersions(db)).toEqual([{ owner: "core", version: 0 }]);
  expect(tables(db)).not.toContain("p_notes");
  db.close();
});

test("a step's SQL neither opens nor ends a transaction (outside quotes); a trigger's own BEGIN … END is fine", () => {
  for (const sql of ["BEGIN", "commit", "END TRANSACTION", "ROLLBACK", "SAVEPOINT s", "RELEASE s", "SELECT 1; COMMIT; BEGIN", "INSERT OR ROLLBACK INTO t VALUES (1)", "UPDATE OR ROLLBACK t SET a = 1", "CREATE TABLE t (a UNIQUE ON CONFLICT ROLLBACK)", "CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT RAISE(ROLLBACK, 'no'); END"]) {
    expect(() => controlFree(sql), sql).toThrow("only the registry");
  }
  const fine = [
    "CREATE TABLE t (a TEXT); INSERT INTO t VALUES ('BEGIN; COMMIT; ROLLBACK'); -- ROLLBACK\n/* COMMIT */ SELECT \"end\" FROM t",
    "CREATE TRIGGER g AFTER INSERT ON t BEGIN INSERT INTO u VALUES (new.a); UPDATE u SET b = CASE WHEN b THEN 1 ELSE 0 END; END; CREATE INDEX i ON t (a)",
  ];
  for (const sql of fine) expect(controlFree(sql)).toBe(sql);
  // Trigger-body mode is a CREATE TRIGGER statement's only: words named so elsewhere never open it.
  for (const sql of [
    "CREATE TABLE t (trigger TEXT, begin INT); COMMIT",
    "CREATE TABLE t (begin INT, trigger TEXT); COMMIT",
    "SELECT begin FROM t; COMMIT",
    "CREATE TABLE t (begin INT); END",
    "CREATE TABLE t (trigger TEXT, begin INT, end INT); END",
    "SELECT trigger, begin FROM t; BEGIN",
    "CREATE INDEX trigger ON t (begin); SAVEPOINT s",
    "CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT CASE WHEN 1 THEN 2 END; END; COMMIT",
    "CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; COMMIT; END",
  ]) {
    expect(() => controlFree(sql), sql).toThrow("only the registry opens and ends its transaction");
  }
  for (const sql of [
    "CREATE TEMP TRIGGER IF NOT EXISTS g AFTER UPDATE OF begin ON t WHEN new.begin > 0 BEGIN UPDATE u SET a = CASE new.begin WHEN 1 THEN CASE WHEN new.end THEN 2 END ELSE 0 END; INSERT INTO u VALUES (CASE WHEN 1 THEN 1 END); END; CREATE TABLE v (trigger TEXT, begin INT)",
    "CREATE TEMPORARY TRIGGER g BEFORE DELETE ON t BEGIN DELETE FROM u WHERE a = old.a; END",
  ]) {
    expect(controlFree(sql)).toBe(sql);
  }
  for (const step of SCHEMA_HISTORY) if (typeof step === "string") expect(controlFree(step)).toBe(step); // every trigger of the history
  // Refused as a string step, and through a step's handle; the owner fails, nothing of it stays.
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path, registryOf([],
    { owner: "plain", migrations: ["CREATE TABLE p_plain (a TEXT); COMMIT; INSERT INTO p_plain VALUES ('x')"] },
    { owner: "coded", migrations: ["CREATE TABLE p_coded (a TEXT)", (db) => { db.run("INSERT OR ROLLBACK INTO p_coded VALUES ('x')"); return undefined; }] },
  ));
  expect(store.dataProblems.map(({ owner, error }) => [owner, error.message])).toEqual([
    ["plain", "the data of plain could not be upgraded from version 0 to 1 (a step's SQL says COMMIT: only the registry opens and ends its transaction): it is left as it was; the next start tries again"],
    ["coded", "the data of coded could not be upgraded from version 0 to 2 (a step's SQL says ROLLBACK: only the registry ends its transaction): it is left as it was; the next start tries again"],
  ]);
  store.close();
  const db = new Database(path);
  expect(tables(db)).not.toContain("p_plain");
  expect(tables(db)).not.toContain("p_coded");
  db.close();
});

test("a step that throws what is not an Error (null, an object with no prototype) fails its owner only: the database opens, the others migrate", () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path, registryOf([],
    { owner: "odd", migrations: [() => { throw null; }] },
    { owner: "bare", migrations: [() => { throw Object.create(null); }] },
    { owner: "symbol", migrations: [() => { throw Object.assign(new Error(), { message: Symbol("why") }); }] },
    { owner: "after", migrations: ["CREATE TABLE p_after (a TEXT)"] },
  ));
  expect(store.dataProblems.map(({ owner, error }) => [owner, error.message])).toEqual([
    ["odd", "the data of odd could not be upgraded from version 0 to 1 (null): it is left as it was; the next start tries again"],
    ["bare", "the data of bare could not be upgraded from version 0 to 1 (an unknown error): it is left as it was; the next start tries again"],
    ["symbol", "the data of symbol could not be upgraded from version 0 to 1 (Symbol(why)): it is left as it was; the next start tries again"],
  ]);
  store.close();
  const db = new Database(path);
  expect(ownerVersions(db)).toEqual([{ owner: "after", version: 1 }, { owner: "core", version: 0 }]);
  db.close();
});

test("the store waits for another opener's lock only while it migrates: then its connection waits for none, as before", () => {
  const store = new SqliteStore(join(tempDir(), "household.db"));
  expect((store as unknown as { db: Database }).db.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 0 });
  store.close();
});

/** Waits (without blocking) until file `path` exists. */
async function until(path: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await Bun.file(path).exists())) {
    if (Date.now() > deadline) throw new Error(`${path} never came`);
    await Bun.sleep(2);
  }
}

/**
 * A process that waits for file `go`, then runs `body` (TypeScript, given `path`, `Database`, `MigrationRegistry`,
 * `migrate`, `coreMigrations`, `notes`: an owner of one step that inserts a seed, and `ready()`, which writes file
 * `ready`: called once it has opened the database, just before it tries for the lock) and prints what it left behind.
 */
async function second(path: string, files: { go: string; ready: string }, body: string) {
  const src = (file: string) => JSON.stringify(join(import.meta.dir, "../../src/infra", file));
  const script = join(tempDir(), "open.ts");
  await Bun.write(script, `
    import { Database } from "bun:sqlite";
    import { existsSync, writeFileSync } from "node:fs";
    import { MigrationRegistry } from ${src("migration-registry.ts")};
    import { coreMigrations, migrate } from ${src("sqlite-schema.ts")};
    const path = ${JSON.stringify(path)};
    const notes = { owner: "notes", migrations: [(db) => { db.run("INSERT INTO p_notes_seeds VALUES (1)"); return undefined; }] };
    const ready = () => writeFileSync(${JSON.stringify(files.ready)}, "");
    while (!existsSync(${JSON.stringify(files.go)})) Bun.sleepSync(2);
    ${body}
  `);
  const run = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
  return async () => ({ code: await run.exited, out: (await new Response(run.stdout).text()).trim(), err: await new Response(run.stderr).text() });
}

const CLEAN = { code: 0, out: "[]", err: "" };

test("two connections migrating an owner at once: its version is read under the write lock, so its step runs exactly once", async () => {
  const dir = tempDir();
  const path = join(dir, "household.db"), files = { go: join(dir, "go"), ready: join(dir, "ready") };
  const store = new SqliteStore(path, registryOf([], { owner: "seeds", migrations: ["CREATE TABLE p_notes_seeds (n INTEGER)"] }));
  store.close();
  // The other connection starts its migration while this one is inside its step, holding the write lock, and only then
  // does this one commit: the other must read the version this one records, never the one before.
  const other = await second(path, files, `
    const db = new Database(path);
    db.run("PRAGMA busy_timeout = 5000");
    const registry = new MigrationRegistry([notes]);
    ready();
    console.log(JSON.stringify(registry.migrate(db).map((problem) => problem.error.message)));
    db.close();
  `);
  const db = new Database(path);
  const waitForOther = (step: StepDatabase) => {
    step.run("INSERT INTO p_notes_seeds VALUES (1)");
    writeFileSync(files.go, "");
    const deadline = Date.now() + 10_000;
    while (!existsSync(files.ready)) {
      if (Date.now() > deadline) throw new Error("the other connection never came");
      Bun.sleepSync(2);
    }
    Bun.sleepSync(20); // past its file, into its migration
    return undefined;
  };
  expect(new MigrationRegistry([{ owner: "notes", migrations: [waitForOther] }]).migrate(db)).toEqual([]);
  db.close();
  expect(await other()).toEqual(CLEAN);
  const after = new Database(path);
  expect(after.query("SELECT count(*) AS n FROM p_notes_seeds").get()).toEqual({ n: 1 });
  expect(ownerVersions(after).find(({ owner }) => owner === "notes")).toEqual({ owner: "notes", version: 1 });
  after.close();
});

test("two connections migrating the frozen history at once: each step runs exactly once", async () => {
  const dir = tempDir();
  const path = join(dir, "household.db"), files = { go: join(dir, "go"), ready: join(dir, "ready") };
  const db = new Database(path);
  db.run("PRAGMA journal_mode = WAL");
  historyTo(db, V015 - 1);
  // This connection holds the write lock while the other starts opening at 23, then runs step 24 itself and commits.
  db.run("BEGIN IMMEDIATE");
  const other = await second(path, files, `
    // As \`SqliteStore\` opens it (the file is in WAL mode already), with the signal between opening and migrating.
    const db = new Database(path, { strict: true });
    db.run("PRAGMA busy_timeout = 5000");
    db.query("SELECT count(*) FROM sqlite_master").get();
    const registry = new MigrationRegistry([coreMigrations()]);
    ready();
    console.log(JSON.stringify(migrate(db, registry)));
    db.close();
  `);
  writeFileSync(files.go, "");
  await until(files.ready);
  await Bun.sleep(20); // past its file, into its migration
  const step = SCHEMA_HISTORY[V015 - 1]!;
  if (typeof step === "string") db.run(step);
  else step(db);
  db.run(`PRAGMA user_version = ${V015}`);
  db.run("COMMIT");
  db.close();
  expect(await other()).toEqual(CLEAN);
  const after = new Database(path);
  expect(after.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
  expect(ownerVersions(after)).toEqual([{ owner: "core", version: CORE_MIGRATIONS.length }]);
  after.close();
});

test("house migrate lists an owner's steps still to run, backs up for them, and never refuses a database for a plugin's newer data", () => {
  const dir = tempDir();
  const paths = { configFile: join(dir, "household.yaml"), database: join(dir, "household.db") };
  new SqliteStore(paths.database, registryOf([])).close();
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
  // Today's: core's own steps (B15's agents' records).
  expect(inspectMigrations(paths, tempDir()).pending.filter((each) => each.store === "database")).toEqual([
    { id: CORE_MIGRATIONS.length, store: "database", name: `database tables of Household 0 → ${CORE_MIGRATIONS.length}` },
    { id: PLUGIN_HOST_MIGRATIONS.length, store: "database", name: `database tables of plugin-host 0 → ${PLUGIN_HOST_MIGRATIONS.length}` },
    { id: CONNECTOR_HOST_MIGRATIONS.length, store: "database", name: `database tables of connector-host 0 → ${CONNECTOR_HOST_MIGRATIONS.length}` },
    { id: SOURCE_HOST_MIGRATIONS.length, store: "database", name: `database tables of source-host 0 → ${SOURCE_HOST_MIGRATIONS.length}` },
  ]);

  const core = new Database(paths.database);
  core.run("UPDATE owner_versions SET version = 4 WHERE owner = 'core'");
  core.close();
  expect(() => inspectMigrations(paths, tempDir(), undefined, registry)).toThrow("is from a newer Household (Household's own data at version 4); update Household");
});

test("a step's statements are finalized as it returns: the store's connection then closes whole, its write-ahead log checkpointed", () => {
  const path = join(tempDir(), "household.db");
  const step = (db: StepDatabase): undefined => {
    db.run("CREATE TABLE p_notes (a TEXT)");
    db.prepare("INSERT INTO p_notes VALUES (?)").run("kept");
    db.query<{ n: number }>("SELECT count(*) AS n FROM p_notes").get();
    return undefined;
  };
  new SqliteStore(path, registryOf([], { owner: "notes", migrations: [step] })).close();
  // What a crash leaves beside it is never needed to read it (a backup's import reads it so).
  writeFileSync(`${path}-wal`, "crash leftovers");
  const db = new Database(path, { readonly: true });
  try { expect(db.query("SELECT a FROM p_notes").all()).toEqual([{ a: "kept" }]); } finally { db.close(); }
});
