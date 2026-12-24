import { afterEach, describe, expect, test } from "bun:test";
import type { House } from "../../src/core/household";
import type { PluginContext, PluginSql } from "../../src/core/plugin";
import { newerDataWords, PluginHost, PortBook } from "../../src/app/plugin-host";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import type { BundledPlugin } from "../../src/app/plugins";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

/*
 * Plugins' data (p3-design.md §3.2 step 9, §3.3, §4): each plugin's owner migrated at the start and when it is turned
 * on, the database copied aside first; a newer owner fails the plugin; `ctx.storage` reaches its own tables only, and
 * refuses once the plugin is off.
 */

const manifest = (id: string, household: Record<string, unknown> = {}) => ({
  name: `household-plugin-${id}`, version: "1.0.0", type: "module", private: true, engines: { household: ">=0.21.0 <0.22.0" },
  household: { id, label: id.charAt(0).toUpperCase() + id.slice(1), description: `The ${id} fixture.`, entry: { daemon: "./daemon.ts" }, grants: ["storage"], ...household },
});

const stores: SqliteStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function setup(bundled: BundledPlugin[], options: { copyFails?: boolean } = {}) {
  const stateDir = tempDir();
  const lines: string[] = [];
  const store = new SqliteStore(":memory:");
  stores.push(store);
  const events: string[] = [];
  const storage = store.pluginStorage((owner) => {
    events.push(`copy ${owner}`);
    if (options.copyFails) throw new Error("no space left on /Volumes/private/backups");
    return `/backups/pre-migrate-${owner}`;
  });
  const host = new PluginHost({
    stateDir, version: "0.21.3", bundled, records: { list: () => [], get: () => undefined, put: () => {}, markRemoved: () => {} },
    log: { info: (line) => lines.push(`info ${line}`), warn: (line) => lines.push(`warn ${line}`), error: (line) => lines.push(`error ${line}`) },
    redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }),
    houses: () => [{ name: "work", pets: [{ name: "sibling" }], features: {} } as unknown as House],
    ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: async () => { throw new Error("no local plugins here"); },
    storage, timeouts: { describe: 500, activate: 500, deactivate: 500, inFlight: 200 },
  });
  return { host, store, storage, lines, events };
}

const view = (host: PluginHost, id: string) => host.list().find((each) => each.id === id)!;
const on = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { enabled: true }]));
async function start(host: PluginHost, sections: Record<string, unknown>) {
  host.discover();
  await host.prepare(sections);
  await host.activateAll();
}

describe("a plugin's data at the start", () => {
  test("its owner is migrated after it described itself, the database copied aside first; ctx.storage reaches its tables", async () => {
    const seen: { sql?: PluginSql; count?: unknown; refused?: string } = {};
    const { host, storage, lines, events } = setup([{
      manifest: manifest("notes"),
      load: async () => ({
        migrations: [
          "CREATE TABLE p_notes__items (id INTEGER PRIMARY KEY, text TEXT)",
          (sql: PluginSql) => { events.push("step 2"); sql.run("INSERT INTO p_notes__items (text) VALUES (?)", ["welcome"]); return undefined; },
        ],
        activate: (ctx: PluginContext) => {
          seen.sql = ctx.storage;
          seen.count = ctx.storage!.query<{ n: number }>("SELECT count(*) AS n FROM p_notes__items").get();
          try { ctx.storage!.query("SELECT * FROM messages"); } catch (error) { seen.refused = (error as Error).message; }
          return undefined;
        },
      }),
    }]);
    await start(host, on("notes"));
    expect(view(host, "notes")).toMatchObject({ state: "active" });
    expect(events).toEqual(["copy notes", "step 2"]);
    expect(storage.version("notes")).toBe(2);
    expect(seen.count).toEqual({ n: 1 });
    expect(seen.refused).toBe(`plugin Notes's SQL: the table "messages" is not its own: its tables are named p_notes__…`);
    expect(lines).toContain("info plugin Notes: the database is copied aside to /backups/pre-migrate-notes before its data is upgraded (0 → 2)");
  });

  test("a migration that copies and drops its own tables runs through the host's storage: nothing the guard compiled holds a lock", async () => {
    const { host, storage } = setup([{ manifest: manifest("notes"), load: async () => ({
      migrations: ["CREATE TABLE p_notes__old (x)", "INSERT INTO p_notes__old VALUES (1); CREATE TABLE p_notes__new AS SELECT * FROM p_notes__old; DROP TABLE p_notes__old"],
      activate: () => undefined,
    }) }]);
    await start(host, on("notes"));
    expect(view(host, "notes").state).toBe("active");
    expect([...storage.schema()].filter((name) => name.startsWith("p_notes__"))).toEqual(["p_notes__new"]);
  });

  test("up to date, nothing is copied aside; a plugin with no migrations records no version", async () => {
    const { host, storage, events } = setup([
      { manifest: manifest("notes"), load: async () => ({ migrations: ["CREATE TABLE p_notes__items (id INTEGER)"], activate: () => undefined }) },
      { manifest: manifest("plain", { grants: [] }), load: async () => ({ activate: () => undefined }) },
    ]);
    storage.migrate("notes", ["CREATE TABLE p_notes__items (id INTEGER)"]); // an earlier start migrated it
    await start(host, on("notes", "plain"));
    expect(events).toEqual([]);
    expect(view(host, "notes").state).toBe("active");
    expect(view(host, "plain").state).toBe("active");
    expect(storage.version("plain")).toBe(0);
  });

  test("an owner newer than its code knows fails the plugin with the owner's words; nothing runs, nothing is copied", async () => {
    let activated = false;
    const plugin = { manifest: manifest("notes"), load: async () => ({ migrations: ["CREATE TABLE p_notes__items (id INTEGER)"], activate: () => { activated = true; return undefined; } }) };
    const { host, storage, events } = setup([plugin]);
    storage.migrate("notes", ["CREATE TABLE p_notes__items (id INTEGER)", "ALTER TABLE p_notes__items ADD COLUMN text TEXT", "SELECT 1"]);
    await start(host, on("notes"));
    expect(view(host, "notes")).toMatchObject({ state: "failed", reason: newerDataWords({ version: 3, known: 1 }) });
    expect(view(host, "notes").reason).toBe("its data is version 3, newer than this version of it knows (1): its data is left as it is; update the plugin (or Household), or restore a backup from before");
    expect(activated).toBe(false);
    expect(events).toEqual([]);
    expect(storage.version("notes")).toBe(3);
  });

  test("a step the guard refuses fails the plugin before it activates, its data as it was", async () => {
    let activated = false;
    const { host, storage } = setup([{ manifest: manifest("notes"), load: async () => ({ migrations: ["CREATE TABLE p_notes__items (id INTEGER)", "DELETE FROM messages"], activate: () => { activated = true; return undefined; } }) }]);
    await start(host, on("notes"));
    expect(view(host, "notes").state).toBe("failed");
    expect(view(host, "notes").reason).toContain(`the table "messages" is not its own`);
    expect(activated).toBe(false);
    expect(storage.version("notes")).toBe(0);
    expect(storage.schema().has("p_notes__items")).toBe(false);
  });

  test("a function step that throws is the plugin's failure, with a ref, its words only in the log", async () => {
    const { host, lines } = setup([{ manifest: manifest("notes"), load: async () => ({ migrations: [() => { throw new Error("broken step"); }], activate: () => undefined }) }]);
    await start(host, on("notes"));
    expect(view(host, "notes").reason).toMatch(/^the data of notes could not be upgraded from version 0 to 1 \(plugin Notes: its migration step 1 failed \(ref [^)]+\)\): it is left as it was/);
    expect(lines.some((line) => line.startsWith("error plugin notes: its migration step 1 failed") && line.endsWith("broken step"))).toBe(true);
  });

  test("when the database cannot be copied aside, nothing is migrated and the plugin fails", async () => {
    const { host, storage } = setup([{ manifest: manifest("notes"), load: async () => ({ migrations: ["CREATE TABLE p_notes__items (id INTEGER)"], activate: () => undefined }) }], { copyFails: true });
    await start(host, on("notes"));
    expect(view(host, "notes")).toMatchObject({ state: "failed" });
    expect(view(host, "notes").reason).toMatch(/^its data is not upgraded: copying the database aside first failed \(ref [^)]+\); its data is left as it is$/);
    expect(storage.version("notes")).toBe(0);
  });

  test("migrations without the grant storage fail the plugin; without the grant it has no ctx.storage", async () => {
    let storageGiven: unknown = "unset";
    const { host } = setup([
      { manifest: manifest("notes", { grants: [] }), load: async () => ({ migrations: ["CREATE TABLE p_notes__items (id INTEGER)"], activate: () => undefined }) },
      { manifest: manifest("plain", { grants: [] }), load: async () => ({ activate: (ctx: PluginContext) => { storageGiven = ctx.storage; return undefined; } }) },
    ]);
    await start(host, on("notes", "plain"));
    expect(view(host, "notes")).toMatchObject({ state: "failed", reason: "it has migrations without the grant storage" });
    expect(storageGiven).toBeUndefined();
  });
});

describe("turned on while Household runs, and off", () => {
  test("turned on, its pending steps run after the database is copied aside; turned off, ctx.storage refuses (its statements too)", async () => {
    const seen: { sql?: PluginSql; statement?: { all(): unknown[] } } = {};
    const { host, storage, events } = setup([{
      manifest: manifest("notes"),
      load: async () => ({
        migrations: ["CREATE TABLE p_notes__items (id INTEGER PRIMARY KEY, text TEXT)"],
        activate: (ctx: PluginContext) => { seen.sql = ctx.storage; seen.statement = ctx.storage!.query("SELECT * FROM p_notes__items"); return undefined; },
      }),
    }]);
    await start(host, {});
    expect(events).toEqual([]);
    expect(storage.version("notes")).toBe(0);
    expect(await host.reconcile(on("notes"))).toEqual(["plugin Notes turned on"]);
    expect(events).toEqual(["copy notes"]);
    expect(storage.version("notes")).toBe(1);
    seen.sql!.run("INSERT INTO p_notes__items (text) VALUES ('x')");
    expect(seen.statement!.all()).toEqual([{ id: 1, text: "x" }]);
    await host.reconcile({ notes: { enabled: false } });
    expect(() => seen.sql!.run("INSERT INTO p_notes__items (text) VALUES ('y')")).toThrow("plugin Notes is turned off");
    expect(() => seen.sql!.query("SELECT * FROM p_notes__items")).toThrow("plugin Notes is turned off");
    expect(() => seen.sql!.transaction(() => 1)).toThrow("plugin Notes is turned off");
    expect(() => seen.statement!.all()).toThrow("plugin Notes is turned off");
    // Its data stays as it was, for when it is on again.
    expect(storage.version("notes")).toBe(1);
  });
});
