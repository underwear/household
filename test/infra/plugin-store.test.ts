import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { householdRegistry, SqliteStore } from "../../src/infra/sqlite-store";
import { MigrationRegistry } from "../../src/infra/migration-registry";
import { coreMigrations } from "../../src/infra/sqlite-schema";
import { PLUGIN_HOST_OWNER, pluginHostMigrations, SqlitePluginRecords } from "../../src/infra/plugin-store";
import { tempDir } from "../helpers";

test("the plugin host's records: an optional owner after core; rows kept on removal, never a folder", () => {
  expect(householdRegistry().owners()).toEqual(["core", PLUGIN_HOST_OWNER, "connector-host", "source-host", "inbox-host"]);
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

test("approved outbound hosts are kept inside the grants' JSON, which an older Household reads as its grants alone", () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  store.plugins.put({ id: "notes", version: "1.0.0", digest: "sha256:a", grants: ["outbound", "storage"], override: false, addedAt: 5, outbound: ["api.example.org", "files.example.org:8443"] });
  expect(store.plugins.get("notes")).toMatchObject({ grants: ["outbound", "storage"], outbound: ["api.example.org", "files.example.org:8443"] });
  const file = new Database(path, { readonly: true });
  const raw = file.query<{ grants: string }, []>("SELECT grants FROM plugins WHERE id = 'notes'").get()!.grants;
  // v0.21's and v0.20's reader (`recordOf`): the array's strings, nothing else.
  const parsed: unknown = JSON.parse(raw);
  expect(Array.isArray(parsed) && parsed.filter((each) => typeof each === "string")).toEqual(["outbound", "storage"]);
  store.plugins.put({ id: "plain", version: "1.0.0", digest: "sha256:b", grants: ["bot-tools"], override: false, addedAt: 5 });
  expect(file.query<{ grants: string }, [string]>("SELECT grants FROM plugins WHERE id = ?").get("plain")!.grants).toBe('["bot-tools"]');
  expect(store.plugins.get("plain")!.outbound).toBeUndefined();
  file.close();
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

test("pending rows: added once (said so), the owner's choice recorded on those not decided yet, an archive moved, removed, listed by workspace", () => {
  const store = new SqliteStore(":memory:");
  try {
    expect(store.plugins.addPending({ plugin: "notes", house: "work", pet: "one", incarnation: "i1", archive: "work/one-20261224T000000Z" }, 1)).toBe(true);
    expect(store.plugins.addPending({ plugin: "notes", house: "work", pet: "one", incarnation: "i1" }, 2)).toBe(false);
    store.plugins.addPending({ plugin: "notes", house: "home", pet: "two", incarnation: "i2" }, 3);
    store.plugins.addPending({ plugin: "diary", house: "work", pet: "three" }, 4);
    expect(store.plugins.pendingIn("work")).toEqual([{ plugin: "diary", pet: "three" }, { plugin: "notes", pet: "one" }]);
    const [one, two] = store.plugins.pendingOf("notes");
    const diary = store.plugins.pendingOf("diary")[0]!.id;
    // Only the rows named, and only the plugin's own: another plugin's row named by mistake is left alone.
    expect(store.plugins.finishWithoutArchive("notes", [one!.id, diary], "cli", 10)).toBe(1);
    expect(store.plugins.pendingOf("notes")[1]!.withoutArchive).toBeUndefined();
    expect(store.plugins.finishWithoutArchive("notes", [one!.id], "admin", 11)).toBe(0); // decided already: the first choice kept
    expect(store.plugins.finishWithoutArchive("notes", [], "admin", 11)).toBe(0);
    expect(store.plugins.pendingOf("notes")[0]).toMatchObject({ pet: "one", withoutArchive: { by: "cli", at: 10 } });
    store.plugins.movePending(one!.id, "work/one-20261225T000000Z");
    expect(store.plugins.pendingOf("notes")[0]!.archive).toBe("work/one-20261225T000000Z");
    store.plugins.removePending(two!.id);
    expect(store.plugins.pendingOf("notes").map((row) => row.pet)).toEqual(["one"]);
    expect(store.plugins.pendingOf("diary")[0]!.withoutArchive).toBeUndefined();
  } finally { store.close(); }
});
