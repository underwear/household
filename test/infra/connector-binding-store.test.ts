import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { CONNECTOR_HOST_MIGRATIONS, CONNECTOR_HOST_OWNER, connectorHostMigrations, type StoredBinding } from "../../src/infra/connector-binding-store";
import { MigrationRegistry } from "../../src/infra/migration-registry";
import { pluginHostMigrations } from "../../src/infra/plugin-store";
import { coreMigrations } from "../../src/infra/sqlite-schema";
import { householdRegistry, SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

/*
 * The connectors' bindings (p4-design.md §3.2, §7.2): an optional owner of its own, after core and the plugin host, so
 * Household 0.21 and 0.20 still open the database after a downgrade, leaving its tables and version alone. Core's own
 * version is never touched. Household 0.21's owners are core and plugin-host (its `householdRegistry`); 0.20's, core
 * alone; core's steps and the schema's history are the same in both as here (`git diff v0.20.2 HEAD --
 * src/infra/sqlite-schema.ts` is empty), and the registry's handling of an owner it does not know is unchanged since
 * 0.20.2 (its diff adds `migrateOne` and number tokens only).
 */

const V021 = () => new MigrationRegistry([coreMigrations(), pluginHostMigrations()]);
const V020 = () => new MigrationRegistry([coreMigrations()]);
const versions = (path: string) => {
  const db = new Database(path, { readonly: true });
  try { return Object.fromEntries(db.query<{ owner: string; version: number }, []>("SELECT owner, version FROM owner_versions").all().map(({ owner, version }) => [owner, version])); } finally { db.close(); }
};
const binding = (connection: string, extra: Partial<StoredBinding> = {}): StoredBinding => ({
  provider: "google", house: "work", connection, account: "me@example.org", accountId: "s-1", pets: [{ name: "sibling", incarnation: "inc-1" }], writePolicy: "approval", createdAt: 1, updatedAt: 2, ...extra,
});

test("an optional owner after core and the plugin host: both tables made once, its version 1, core's untouched", () => {
  expect(householdRegistry().owners()).toEqual(["core", "plugin-host", CONNECTOR_HOST_OWNER, "source-host", "inbox-host"]);
  expect(connectorHostMigrations().required).toBeUndefined();
  const path = join(tempDir(), "household.db");
  new SqliteStore(path).close();
  const before = versions(path);
  expect(before[CONNECTOR_HOST_OWNER]).toBe(CONNECTOR_HOST_MIGRATIONS.length);
  // Opened again: nothing runs again.
  const store = new SqliteStore(path);
  expect(store.dataProblems).toEqual([]);
  expect(store.connectorBindings.readable()).toBe(true);
  store.close();
  expect(versions(path)).toEqual(before);
});

test("v0.21 and v0.20 open a database v0.22 left, its bindings' owner left alone (version and rows); v0.22 opens it again as it was", () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  store.connectorBindings.put(binding("c1"));
  store.connectorBindings.addPending({ provider: "google", house: "gone", connection: "c2", createdAt: 3 });
  const core = versions(path).core;
  store.close();
  for (const older of [V021, V020]) {
    const opened = new SqliteStore(path, older());
    expect(opened.dataProblems).toEqual([]);
    opened.close();
    expect(versions(path)).toMatchObject({ core, [CONNECTOR_HOST_OWNER]: CONNECTOR_HOST_MIGRATIONS.length });
  }
  const again = new SqliteStore(path);
  expect(again.dataProblems).toEqual([]);
  expect(again.connectorBindings.list()).toEqual([binding("c1")]);
  expect(again.connectorBindings.pending()).toEqual([{ provider: "google", house: "gone", connection: "c2", createdAt: 3 }]);
  again.close();
});

test("a database an older Household made gets the owner on upgrade; one whose migration fails is unreadable (fail-closed), the database still opens", () => {
  const path = join(tempDir(), "household.db");
  new SqliteStore(path, V021()).close();
  expect(versions(path)[CONNECTOR_HOST_OWNER]).toBeUndefined();
  // A table in the way: its step fails, rolled back, the version not stamped.
  const db = new Database(path);
  db.run("CREATE TABLE connector_pending (x TEXT)");
  db.close();
  const failed = new SqliteStore(path);
  expect(failed.dataProblems.map((problem) => [problem.owner, problem.kind])).toEqual([[CONNECTOR_HOST_OWNER, "failed"]]);
  expect(failed.connectorBindings.readable()).toBe(false);
  failed.close();
  const check = new Database(path, { readonly: true });
  expect(check.query("SELECT name FROM sqlite_master WHERE name = 'connector_bindings'").all()).toEqual([]);
  check.close();
  // Fixed, the next start makes it.
  const fix = new Database(path);
  fix.run("DROP TABLE connector_pending");
  fix.close();
  const fixed = new SqliteStore(path);
  expect([fixed.dataProblems, fixed.connectorBindings.readable()]).toEqual([[], true]);
  fixed.close();
});

test("a newer Household's records are not read (fail-closed), and left as they are", () => {
  const path = join(tempDir(), "household.db");
  new SqliteStore(path).close();
  const db = new Database(path);
  db.run("UPDATE owner_versions SET version = 9 WHERE owner = ?", [CONNECTOR_HOST_OWNER]);
  db.close();
  const store = new SqliteStore(path);
  expect(store.dataProblems.map((problem) => [problem.owner, problem.kind])).toEqual([[CONNECTOR_HOST_OWNER, "newer"]]);
  expect(store.connectorBindings.readable()).toBe(false);
  store.close();
  expect(versions(path)[CONNECTOR_HOST_OWNER]).toBe(9);
});

test("rows round-trip; one that can't be read is read fail-closed (no bots, read only, no fields); a policy outside the three is refused by the table", () => {
  const store = new SqliteStore(":memory:");
  const records = store.connectorBindings;
  records.put(binding("c1", { fields: { sendPolicy: "auto", allowManage: true } }));
  records.put(binding("c1", { writePolicy: "auto", updatedAt: 5, createdAt: 99 }));
  // An update keeps when it was made.
  expect(records.get("google", "work", "c1")).toEqual(binding("c1", { writePolicy: "auto", updatedAt: 5 }));
  records.put(binding("c2", { accountId: undefined }));
  expect(records.list("google").map((row) => row.connection)).toEqual(["c1", "c2"]);
  expect(records.get("google", "work", "c2")!.accountId).toBeUndefined();
  const db = (store as unknown as { db: Database }).db;
  db.run("UPDATE connector_bindings SET pets = 'not json', fields = '[1]' WHERE connection = 'c2'");
  expect(records.get("google", "work", "c2")).toMatchObject({ pets: [] });
  expect(records.get("google", "work", "c2")!.fields).toBeUndefined();
  db.run("UPDATE connector_bindings SET pets = ? WHERE connection = 'c2'", [JSON.stringify([{ name: "a" }])]);
  expect(records.get("google", "work", "c2")!.pets).toEqual([]);
  expect(() => db.run("UPDATE connector_bindings SET write_policy = 'everything' WHERE connection = 'c2'")).toThrow();
  records.delete("google", "work", "c2");
  expect(records.get("google", "work", "c2")).toBeUndefined();
  // In one transaction: all or nothing.
  expect(() => records.atomically(() => { records.put(binding("c3")); throw new Error("boom"); })).toThrow("boom");
  expect(records.get("google", "work", "c3")).toBeUndefined();
  store.close();
});
