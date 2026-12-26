import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";

import { coreMigrations } from "../../src/infra/sqlite-schema";
import { MigrationRegistry } from "../../src/infra/migration-registry";
import { PLUGIN_HOST_MIGRATIONS, PLUGIN_HOST_OWNER } from "../../src/infra/plugin-store";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

/*
 * Turn targets' table (p5-design.md §3.4 Targets, §5.2, n4): owner `plugin-host`'s appended step, one row per plugin,
 * bot and incarnation (idempotent), a bot's deletion removing its rows, the host's start sweeping dead incarnations'.
 */

test("a target is issued once per plugin, bot and incarnation: a thousand issues leave one row, the same id", () => {
  const store = new SqliteStore(":memory:");
  try {
    const live = store.incarnations.ensure("work", "a", "bot")!.id;
    const first = store.turnTargets.issue("tasks", "work", "a", live);
    expect(first).toMatch(/^tt_[A-Za-z0-9_-]{43}$/);
    for (let i = 0; i < 1000; i++) expect(store.turnTargets.issue("tasks", "work", "a", live)).toBe(first);
    expect(store.turnTargets.countOf("work", "a")).toBe(1);
    expect(store.turnTargets.get(first)).toMatchObject({ id: first, plugin: "tasks", house: "work", bot: "a", incarnation: live });
    // Another plugin, another bot, another workspace, another incarnation: each its own.
    const others = [store.turnTargets.issue("other", "work", "a", live), store.turnTargets.issue("tasks", "work", "b", live), store.turnTargets.issue("tasks", "home", "a", live), store.turnTargets.issue("tasks", "work", "a", "inc-later")];
    expect(new Set([first, ...others]).size).toBe(5);
    expect(store.turnTargets.get("tt_forged")).toBeUndefined();
    expect(store.turnTargets.get(42 as unknown as string)).toBeUndefined();
  } finally { store.close(); }
});

test("a bot's deletion removes its targets, every plugin's, and no one else's", () => {
  const store = new SqliteStore(":memory:");
  try {
    const a = store.incarnations.ensure("work", "a", "bot")!.id;
    const b = store.incarnations.ensure("work", "b", "bot")!.id;
    const mine = [store.turnTargets.issue("tasks", "work", "a", a), store.turnTargets.issue("other", "work", "a", a)];
    const theirs = store.turnTargets.issue("tasks", "work", "b", b);
    store.forgetBot("work", "a");
    for (const id of mine) expect(store.turnTargets.get(id)).toBeUndefined();
    expect(store.turnTargets.get(theirs)).toBeDefined();
  } finally { store.close(); }
});

test("the start's sweep removes targets of retired or unknown incarnations, and keeps live and dormant ones", () => {
  const store = new SqliteStore(":memory:");
  try {
    const live = store.incarnations.ensure("work", "a", "bot")!;
    const retired = store.incarnations.ensure("work", "b", "bot")!;
    store.incarnations.retire(retired.id);
    const dormant = store.incarnations.recordDormant("work", "c");
    const kept = [store.turnTargets.issue("tasks", "work", "a", live.id), store.turnTargets.issue("tasks", "work", "c", dormant.id)];
    const gone = [store.turnTargets.issue("tasks", "work", "b", retired.id), store.turnTargets.issue("tasks", "work", "d", "inc-an-older-household-deleted")];
    expect(store.turnTargets.sweep()).toBe(2);
    for (const id of kept) expect(store.turnTargets.get(id)).toBeDefined();
    for (const id of gone) expect(store.turnTargets.get(id)).toBeUndefined();
    expect(store.turnTargets.sweep()).toBe(0);
  } finally { store.close(); }
});

test("an optional owner's table: an older Household leaves it alone, and its loss never stops a deletion", () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  const live = store.incarnations.ensure("work", "a", "bot")!.id;
  const id = store.turnTargets.issue("tasks", "work", "a", live);
  store.close();
  // A Household from before this step: plugin-host's data is newer than it knows, left as it is; the database opens.
  const older = new SqliteStore(path, new MigrationRegistry([coreMigrations(), { owner: PLUGIN_HOST_OWNER, migrations: PLUGIN_HOST_MIGRATIONS.slice(0, -1) }]));
  try {
    expect(older.dataProblems.map((problem) => [problem.owner, problem.kind])).toEqual([[PLUGIN_HOST_OWNER, "newer"]]);
    expect(older.plugins.list()).toEqual([]);
    expect(older.turnTargets.get(id)?.bot).toBe("a");
  } finally { older.close(); }
  // Its table could not be made: no target is issued, a deletion goes on all the same.
  const failing = new SqliteStore(join(tempDir(), "household.db"), new MigrationRegistry([coreMigrations(), { owner: PLUGIN_HOST_OWNER, migrations: [() => { throw new Error("disk full"); }] }]));
  try {
    expect(() => failing.turnTargets.issue("tasks", "work", "a", "inc")).toThrow("Household's table of them is missing");
    expect(failing.turnTargets.get("tt_x")).toBeUndefined();
    expect(failing.turnTargets.sweep()).toBe(0);
    failing.add("work", "a", { origin: "cli", text: "hi" });
    failing.forgetBot("work", "a");
    expect(failing.unfinished("work", "a")).toEqual([]);
  } finally { failing.close(); }
});

test("the step itself: the table, its indexes, nothing else; an existing database's rows unchanged", () => {
  const path = join(tempDir(), "household.db");
  const before = new SqliteStore(path, new MigrationRegistry([coreMigrations(), { owner: PLUGIN_HOST_OWNER, migrations: PLUGIN_HOST_MIGRATIONS.slice(0, -1) }]));
  before.add("work", "a", { origin: "cli", text: "kept" });
  before.close();
  new SqliteStore(path).close();
  const db = new Database(path, { readonly: true });
  try {
    expect(db.query("SELECT name FROM sqlite_master WHERE tbl_name = 'turn_targets' ORDER BY name").all().map((row) => (row as { name: string }).name))
      .toEqual(["sqlite_autoindex_turn_targets_1", "turn_targets", "turn_targets_bot", "turn_targets_one"]);
    expect(db.query("SELECT text FROM messages").all()).toEqual([{ text: "kept" }]);
    expect(db.query("SELECT version FROM owner_versions WHERE owner = 'plugin-host'").get()).toEqual({ version: PLUGIN_HOST_MIGRATIONS.length });
  } finally { db.close(); }
});

test("a deletion naming its incarnation removes that incarnation's targets only; the rest wait for the start's sweep", () => {
  const store = new SqliteStore(":memory:");
  try {
    const old = store.turnTargets.issue("tasks", "work", "a", "inc-old");
    const now = store.turnTargets.issue("tasks", "work", "a", "inc-now");
    store.forgetBot("work", "a", "inc-now");
    expect([store.turnTargets.get(old)?.id, store.turnTargets.get(now)]).toEqual([old, undefined]);
  } finally { store.close(); }
});

test("only a scheduled row without a target is one to adopt: done, deleted, paused or targeted rows are not", () => {
  const store = new SqliteStore(":memory:");
  try {
    const db = (store as unknown as { db: Database }).db;
    db.run("CREATE TABLE p_tasks__jobs (id TEXT, house TEXT, pet TEXT, target TEXT, state TEXT)");
    const from = { table: "p_tasks__jobs", house: "house", bot: "pet", target: "target" };
    const rows: [string, string | null, string][] = [["done", null, "fired"], ["gone", null, "deleted"], ["paused", null, "paused"], ["mine", "tt_x", "scheduled"]];
    for (const [pet, target, state] of rows) db.run("INSERT INTO p_tasks__jobs VALUES (?, 'work', ?, ?, ?)", [pet, pet, target, state]);
    db.run("INSERT INTO p_tasks__jobs VALUES ('due', 'work', 'due', NULL, 'scheduled')");
    for (const [pet] of rows) expect([pet, store.turnTargets.targetless(from, "work", pet)]).toEqual([pet, false]);
    expect(store.turnTargets.targetless(from, "work", "due")).toBe(true);
    // A name that is no plain identifier, or a column that is not there: nothing adopted.
    expect(store.turnTargets.targetless({ ...from, target: "target; DROP TABLE p_tasks__jobs" }, "work", "due")).toBe(false);
    expect(store.turnTargets.targetless({ ...from, target: "nope" }, "work", "due")).toBe(false);
  } finally { store.close(); }
});
