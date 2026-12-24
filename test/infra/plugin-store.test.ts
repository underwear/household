import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { householdRegistry, SqliteStore } from "../../src/infra/sqlite-store";
import { MigrationRegistry } from "../../src/infra/migration-registry";
import { coreMigrations } from "../../src/infra/sqlite-schema";
import { PLUGIN_HOST_OWNER, pluginHostMigrations, SqlitePluginRecords } from "../../src/infra/plugin-store";
import { tempDir } from "../helpers";

test("the plugin host's records: an optional owner after core; rows kept on removal, never a folder", () => {
  expect(householdRegistry().owners()).toEqual(["core", PLUGIN_HOST_OWNER]);
  const store = new SqliteStore(":memory:");
  expect(store.plugins.list()).toEqual([]);
  store.plugins.put({ id: "notes", version: "1.0.0", digest: "sha256:a", grants: ["bot-tools"], override: false, addedAt: 5 });
  expect(store.plugins.get("notes")).toEqual({ id: "notes", version: "1.0.0", digest: "sha256:a", grants: ["bot-tools"], override: false, addedAt: 5 });
  store.plugins.markRemoved("notes", 9);
  expect(store.plugins.list()).toEqual([]);
  store.plugins.put({ id: "notes", version: "1.1.0", digest: "sha256:b", grants: [], override: true, addedAt: 10 });
  expect(store.plugins.get("notes")).toMatchObject({ version: "1.1.0", override: true });
  store.close();
});

test("when the plugin host's tables cannot be made, core still opens and the records say so", () => {
  const path = join(tempDir(), "household.db");
  const failing = new MigrationRegistry([coreMigrations(), { owner: PLUGIN_HOST_OWNER, migrations: [() => { throw new Error("disk full"); }] }]);
  const store = new SqliteStore(path, failing);
  expect(store.dataProblems.map((problem) => problem.owner)).toEqual([PLUGIN_HOST_OWNER]);
  expect(() => store.plugins.list()).toThrow("the plugin records cannot be read");
  store.close();
});

test("migrateOne brings one owner up to date, in its own transaction", () => {
  const path = join(tempDir(), "household.db");
  new SqliteStore(path, new MigrationRegistry([coreMigrations()])).close();
  const file = new Database(path);
  const registry = new MigrationRegistry([coreMigrations(), pluginHostMigrations(), { owner: "notes", migrations: ["CREATE TABLE p_notes_items (a TEXT)"] }]);
  expect(registry.migrateOne(file, "notes")).toBeUndefined();
  expect(registry.versions(file).get("notes")).toBe(1);
  expect(registry.versions(file).get(PLUGIN_HOST_OWNER)).toBeUndefined();
  expect(() => registry.migrateOne(file, "other")).toThrow("not one this registry lists");
  expect(() => new SqlitePluginRecords(file).list()).toThrow("cannot be read");
  file.close();
});

test("a deleted bot's data a plugin still keeps is one pending row per plugin and incarnation, kept for its next activation", () => {
  const store = new SqliteStore(":memory:");
  try {
    store.plugins.addPending({ plugin: "notes", house: "work", pet: "sibling", incarnation: "i1", archive: "work/sibling-20261224T000000Z" }, 5);
    store.plugins.addPending({ plugin: "notes", house: "work", pet: "sibling", incarnation: "i1" }, 6); // a deletion step run again
    store.plugins.addPending({ plugin: "notes", house: "work", pet: "sibling", incarnation: "i2" }, 7);
    store.plugins.addPending({ plugin: "diary", house: "work", pet: "sibling" }, 8);
    expect(store.plugins.pendingOf("notes").map(({ id: _id, ...row }) => row)).toEqual([
      { plugin: "notes", house: "work", pet: "sibling", incarnation: "i1", archive: "work/sibling-20261224T000000Z", createdAt: 5 },
      { plugin: "notes", house: "work", pet: "sibling", incarnation: "i2", createdAt: 7 },
    ]);
    expect(store.plugins.pendingOf("diary")).toMatchObject([{ house: "work", pet: "sibling", createdAt: 8 }]);
  } finally { store.close(); }
});
