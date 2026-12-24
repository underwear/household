import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { House } from "../../src/core/household";
import type { BotRef, PluginContext } from "../../src/core/plugin";
import { drainWords, PluginHost, PortBook } from "../../src/app/plugin-host";
import { drainPending } from "../../src/app/bot-data";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import type { BundledPlugin } from "../../src/app/plugins";
import { HomeArchive } from "../../src/infra/home-archive";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

/*
 * Deleted bots' data a plugin still keeps (p3-design.md §6.5, the P3.2 re-review): its pending rows drained as it is
 * turned on, before anything of it registers, and at each reload while it is on; a drain that fails as it is turned on
 * fails it, one that fails while it is on makes it not work fully; the owner's choice to finish without the archive
 * tries it again with the rows purged alone.
 */

const manifest = (id: string, household: Record<string, unknown> = {}) => ({
  name: `household-plugin-${id}`, version: "1.0.0", type: "module", private: true, engines: { household: ">=0.21.0 <0.22.0" },
  household: { id, label: id.charAt(0).toUpperCase() + id.slice(1), description: `The ${id} fixture.`, entry: { daemon: "./daemon.ts" }, grants: ["storage", "bot-tools"], provides: { botData: true }, ...household },
});

const stores: SqliteStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

/** A plugin keeping notes per bot, its calls recorded; `fail` decides what of it throws now. */
function notes(calls: string[], fail: { archive?: boolean; purge?: boolean } = {}, host?: () => PluginHost): BundledPlugin {
  const key = (bot: BotRef) => `${bot.house}/${bot.name}`;
  return {
    manifest: manifest("notes"),
    load: async () => ({
      activate: (_ctx: PluginContext) => ({
        tools: { tools: () => [] },
        botData: {
          archive: (bot: BotRef) => {
            calls.push(`archive ${key(bot)}`);
            if (fail.archive) throw new Error("the archive keeps failing");
            return { file: "notes.json", text: `["of ${bot.name}"]` };
          },
          purge: (bot: BotRef) => {
            // Nothing of it is registered while it drains: no bot reaches it yet.
            calls.push(`purge ${key(bot)}${host && host().toolProviders().length === 0 ? " (nothing registered)" : ""}`);
            if (fail.purge) throw new Error("purge broke");
          },
          holds: () => [],
        },
      }),
    }),
  };
}

function setup(bundled: BundledPlugin[]) {
  const stateDir = tempDir();
  const homes = new HomeArchive(join(stateDir, "homes"));
  const store = new SqliteStore(":memory:");
  stores.push(store);
  const lines: string[] = [];
  const records = store.plugins;
  const host = new PluginHost({
    stateDir, version: "0.21.3", bundled, records,
    log: { info: (line) => lines.push(`info ${line}`), warn: (line) => lines.push(`warn ${line}`), error: (line) => lines.push(`error ${line}`) },
    redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }),
    houses: () => [{ name: "work", pets: [{ name: "sibling" }], features: {} } as unknown as House],
    ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: async () => { throw new Error("no local plugins here"); },
    callerOf: (caller) => ({ bot: caller.pet, role: "bot" }),
    drain: async (plugin, hook) => drainPending({
      rows: () => records.pendingOf(plugin), remove: (id) => records.removePending(id), moved: (id, archive) => records.movePending(id, archive),
      homes, inForce: () => false, log: (line) => lines.push(`info ${line}`), now: Date.now,
    }, hook),
    timeouts: { describe: 500, activate: 500, deactivate: 500, inFlight: 200 },
  });
  return { host, records, homes, lines };
}

const view = (host: PluginHost, id: string) => host.list().find((each) => each.id === id)!;
async function start(host: PluginHost, sections: Record<string, unknown>) {
  host.discover();
  await host.prepare(sections);
  await host.activateAll();
}

describe("draining as a plugin is turned on", () => {
  test("its rows are archived and cleared, oldest first, before anything of it registers", async () => {
    const calls: string[] = [];
    let host: PluginHost | undefined;
    const made = setup([notes(calls, {}, () => host!)]);
    host = made.host;
    const { records, homes } = made;
    await homes.writeArchived("work/old-20261201T000000Z", "memory.md", "kept");
    records.addPending({ plugin: "notes", house: "work", pet: "old", incarnation: "i1", archive: "work/old-20261201T000000Z" }, 1);
    records.addPending({ plugin: "notes", house: "work", pet: "older", incarnation: "i2" }, 2);
    host.discover();
    expect(view(host, "notes").pending).toEqual([{ house: "work", pet: "old", since: 1, archive: "work/old-20261201T000000Z" }, { house: "work", pet: "older", since: 2 }]);
    await host.prepare({ notes: { enabled: true } });
    await host.activateAll();
    expect(view(host, "notes").state).toBe("active");
    expect(calls).toEqual(["archive work/old", "purge work/old (nothing registered)", "purge work/older (nothing registered)"]);
    expect(readFileSync(join(homes.where("work/old-20261201T000000Z"), "notes.json"), "utf8")).toBe('["of old"]');
    expect(records.pendingOf("notes")).toEqual([]);
    expect(view(host, "notes").pending).toBeUndefined();
    expect(host.toolProviders()).toHaveLength(1);
  });

  test("a drain that keeps failing fails it, rows kept, nothing registered; finished without the archive, it is tried again and purges alone", async () => {
    const calls: string[] = [];
    const fail = { archive: true };
    const { host, records, homes, lines } = setup([notes(calls, fail)]);
    await homes.writeArchived("work/old-20261201T000000Z", "memory.md", "kept");
    records.addPending({ plugin: "notes", house: "work", pet: "old", incarnation: "i1", archive: "work/old-20261201T000000Z" }, 1);
    await start(host, { notes: { enabled: true } });
    const failed = view(host, "notes");
    expect(failed.state).toBe("failed");
    const ref = /\(ref ([^)]+)\)/.exec(failed.reason ?? "")?.[1];
    expect(failed.reason).toBe(drainWords("notes", `its bots' data (archive) failed (ref ${ref})`));
    expect(failed.reason).toContain("`house plugin pending notes` lists what waits, and finishing it without its archive is the way out");
    expect(host.toolProviders()).toEqual([]);
    expect(records.pendingOf("notes")).toHaveLength(1);
    // A reload alone does not try a plugin that failed again.
    await host.reconcile({ notes: { enabled: true } });
    expect(view(host, "notes").state).toBe("failed");
    // The owner's confirmed choice is recorded on the rows; the plugin is tried again at the next reload.
    expect(records.finishWithoutArchive("notes", "cli", 5)).toBe(1);
    host.pendingDecided("notes");
    expect(view(host, "notes").pending).toEqual([{ house: "work", pet: "old", since: 1, archive: "work/old-20261201T000000Z", withoutArchive: { by: "cli", at: 5 } }]);
    expect(await host.reconcile({ notes: { enabled: true } })).toEqual(["plugin Notes turned on"]);
    expect(view(host, "notes").state).toBe("active");
    expect(calls).toEqual(["archive work/old", "purge work/old"]);
    expect(existsSync(join(homes.where("work/old-20261201T000000Z"), "notes.json"))).toBe(false);
    expect(records.pendingOf("notes")).toEqual([]);
    expect(lines).toContain("info bot work/old: its data in plugin Notes deleted without its archive, as you chose");
  });

  test("the owner's choice tries again only a plugin its drain failed, never one failed for another reason", async () => {
    let activations = 0;
    const { host } = setup([{ manifest: manifest("notes"), load: async () => ({ activate: () => { activations++; throw new Error("broken"); } }) }]);
    await start(host, { notes: { enabled: true } });
    expect(view(host, "notes").state).toBe("failed");
    host.pendingDecided("notes");
    expect(await host.reconcile({ notes: { enabled: true } })).toEqual([]);
    expect([view(host, "notes").state, activations]).toEqual(["failed", 1]);
  });
});

describe("while a plugin is on", () => {
  test("rows left for it (a purge that gave up) drain at each reload; a failure keeps them and makes it not work fully", async () => {
    const calls: string[] = [];
    const fail = { purge: true };
    const { host, records } = setup([notes(calls, fail)]);
    await start(host, { notes: { enabled: true } });
    records.addPending({ plugin: "notes", house: "work", pet: "gone", incarnation: "i1" }, 1);
    await host.reconcile({ notes: { enabled: true } });
    expect(view(host, "notes").state).toBe("degraded");
    expect(view(host, "notes").reason).toContain("could not finish a deleted bot's data");
    expect(records.pendingOf("notes")).toHaveLength(1);
    fail.purge = false;
    await host.reconcile({ notes: { enabled: true } });
    expect(records.pendingOf("notes")).toEqual([]);
    expect(calls).toEqual(["purge work/gone", "purge work/gone"]);
  });

  test("the keepers of bots' data that are not on now: off and failed ones, never one on or one that clashed", async () => {
    const { host } = setup([
      notes([]),
      { manifest: manifest("diary"), load: async () => ({ activate: () => { throw new Error("broken"); } }) },
      { manifest: manifest("quiet"), load: async () => ({ activate: () => undefined }) },
      { manifest: manifest("plain", { provides: {} }), load: async () => ({ activate: () => undefined }) },
    ]);
    await start(host, { notes: { enabled: true }, diary: { enabled: true } });
    expect(host.botDataKeepersOff()).toEqual(["diary", "quiet"]);
    await host.reconcile({ notes: { enabled: false }, diary: { enabled: true } });
    expect(host.botDataKeepersOff()).toEqual(["diary", "notes", "quiet"]);
  });
});
