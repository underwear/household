import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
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
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import { pluginsDir } from "../../src/app/plugin-host";
import type { BotDataHook } from "../../src/app/bot-data";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import type { PluginRecords } from "../../src/infra/plugin-store";
import { writeFileSync } from "node:fs";
import { knownChannelKinds } from "../../src/app/kinds";
import { pluginRoutes, type PluginFinishView, type PluginPendingView } from "../../src/app/plugin-routes";
import { pendingLine, runPlugins } from "../../src/cli/plugins";
import { ConfigStore } from "../../src/infra/config-store";
import { resolvePaths } from "../../src/infra/paths";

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

function setup(bundled: BundledPlugin[], options: { records?: PluginRecords; storage?: boolean; drain?: (plugin: string, hook: BotDataHook | undefined) => Promise<unknown> } = {}) {
  const stateDir = tempDir();
  const homes = new HomeArchive(join(stateDir, "homes"));
  const store = new SqliteStore(":memory:");
  stores.push(store);
  const lines: string[] = [];
  const records = store.plugins;
  const host = new PluginHost({
    stateDir, version: "0.21.3", bundled, records: options.records ?? records,
    ...(options.storage ? { storage: store.pluginStorage(() => "aside") } : {}),
    log: { info: (line) => lines.push(`info ${line}`), warn: (line) => lines.push(`warn ${line}`), error: (line) => lines.push(`error ${line}`) },
    redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }),
    houses: () => [{ name: "work", pets: [{ name: "sibling" }], features: {} } as unknown as House],
    ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    callerOf: (caller) => ({ bot: caller.pet, role: "bot" }),
    drain: options.drain ?? (async (plugin, hook) => drainPending({
      rows: () => records.pendingOf(plugin), remove: (id) => records.removePending(id), moved: (id, archive) => records.movePending(id, archive),
      homes, inForce: () => false, log: (line) => lines.push(`info ${line}`), now: Date.now,
    }, hook)),
    timeouts: { describe: 500, activate: 500, deactivate: 500, inFlight: 200 },
  });
  return { host, records, homes, lines, store, stateDir };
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
    expect(view(host, "notes").pending?.map(({ id: _id, ...row }) => row)).toEqual([{ house: "work", pet: "old", since: 1, archive: "work/old-20261201T000000Z" }, { house: "work", pet: "older", since: 2 }]);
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
    const [row] = records.pendingOf("notes");
    expect(records.finishWithoutArchive("notes", [row!.id], "cli", 5)).toBe(1);
    host.pendingDecided("notes");
    expect(view(host, "notes").pending).toEqual([{ id: row!.id, house: "work", pet: "old", since: 1, archive: "work/old-20261201T000000Z", withoutArchive: { by: "cli", at: 5 } }]);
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

  test("the keepers of bots' data that are not on now: off and failed ones, never one on", async () => {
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

describe("the owner's way out: finishing without the archive (API and CLI)", () => {
  /** A plugin whose archive keeps failing, with a deleted bot's data waiting; the routes and `house plugin` over them. */
  async function failing() {
    const calls: string[] = [];
    const made = setup([notes(calls, { archive: true })]);
    const { host, records, homes } = made;
    await homes.writeArchived("work/old-20261201T000000Z", "memory.md", "kept");
    records.addPending({ plugin: "notes", house: "work", pet: "old", incarnation: "i1", archive: "work/old-20261201T000000Z" }, Date.UTC(2026, 11, 1));
    const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
    writeFileSync(paths.configFile, "plugins:\n  notes:\n    enabled: true\n");
    const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
    await start(host, (await config.load()).plugins ?? {});
    expect(view(host, "notes").state).toBe("failed");
    const log: string[] = [];
    const queue: string[] = [];
    // The reload queue: the owner's choice is recorded on it, before the reload it asks for.
    const queued = async <T>(job: () => Promise<T>) => { queue.push("choice"); return job(); };
    const routes = pluginRoutes({ host, installs: { preview: async () => { throw new Error("no"); }, confirm: () => { throw new Error("no"); }, remove: () => {} }, config, records, now: () => 99, queued, apply: async () => { queue.push("reload"); return host.reconcile((await config.load()).plugins); }, log: (line) => log.push(line) });
    const call = async <T>(method: string, path: string, body?: unknown, surface: "admin" | "cli" = "admin") => {
      const response = (await routes(new Request(`http://household${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) }), surface))!;
      return { status: response.status, body: await response.json() as T };
    };
    return { ...made, calls, paths, config, call, log, queue };
  }

  test("API: the rows listed; finishing needs the explicit choice naming the rows shown, records it (who, when), and the reload tries the plugin again", async () => {
    const { call, calls, records, host, log, queue } = await failing();
    const listed = await call<PluginPendingView>("GET", "/api/plugins/notes/pending");
    const [row] = listed.body.pending;
    expect(listed.body.pending).toEqual([{ id: row!.id, house: "work", pet: "old", since: Date.UTC(2026, 11, 1), archive: "work/old-20261201T000000Z" }]);
    expect(listed.body.plugin).toMatchObject({ id: "notes", state: "failed", pendingFailing: true });
    for (const body of [undefined, {}, { withoutArchive: false, rows: [row!.id] }, { withoutArchive: true }, { withoutArchive: true, rows: [] }, { withoutArchive: true, rows: [row!.id], more: 1 }]) {
      expect(await call("POST", "/api/plugins/notes/pending/finish", body)).toEqual({ status: 400, body: { error: "confirm deleting their data without the archive, naming the ones you were shown: { withoutArchive: true, rows: [ids] }" } });
    }
    expect(records.pendingOf("notes")[0]!.withoutArchive).toBeUndefined();
    // A bot deleted after the owner looked: its row is not among those they confirmed, and stays as it is.
    records.addPending({ plugin: "notes", house: "work", pet: "later", incarnation: "i9", archive: "work/later-20261202T000000Z" }, 2);
    const done = await call<PluginFinishView>("POST", "/api/plugins/notes/pending/finish", { withoutArchive: true, rows: [row!.id] });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ recorded: 1 });
    expect(queue).toEqual(["choice", "reload"]);
    // Tried again: the one confirmed purged alone; the later one's archive still fails, so it stays, and so does the failure.
    expect(calls).toEqual(["archive work/old", "purge work/old", "archive work/later"]);
    expect(records.pendingOf("notes").map((each) => [each.pet, each.withoutArchive !== undefined])).toEqual([["later", false]]);
    expect(view(host, "notes").state).toBe("failed");
    expect(log).toContain("plugin notes: the owner chose to finish 1 deleted bot's data without the archive (admin)");
    // Asked again for rows no longer waiting: said so, nothing recorded.
    expect(await call("POST", "/api/plugins/notes/pending/finish", { withoutArchive: true, rows: [row!.id] })).toEqual({ status: 409, body: { error: "none of those is waiting for plugin Notes any more: `house plugin pending notes` shows what is" } });
    expect((await call("GET", "/api/plugins/ghost/pending")).status).toBe(404);
  });

  test("turned off, a plugin whose drain failed is off: its drain's failure is said no more while it is off", async () => {
    const { config, host } = await failing();
    expect(view(host, "notes")).toMatchObject({ state: "failed", pendingFailing: true });
    await config.setPlugin("notes", { enabled: false });
    await host.reconcile((await config.load()).plugins);
    expect(view(host, "notes").state).toBe("disabled");
    expect(view(host, "notes").pendingFailing).toBeUndefined();
  });

  test("the plugin off: the choice is only recorded; its rows wait for it to be turned on", async () => {
    const { call, config, records, host } = await failing();
    await config.setPlugin("notes", { enabled: false });
    await host.reconcile((await config.load()).plugins);
    const [row] = records.pendingOf("notes");
    const done = await call<PluginFinishView>("POST", "/api/plugins/notes/pending/finish", { withoutArchive: true, rows: [row!.id] }, "cli");
    expect(done.body).toMatchObject({ recorded: 1, pending: [{ pet: "old", withoutArchive: { by: "cli", at: 99 } }] });
    expect(records.pendingOf("notes")).toHaveLength(1);
  });

  test("CLI: house plugin pending lists them; --finish-without-archive names the bots, asks first, and records only those shown", async () => {
    const { call, paths, config, records, calls } = await failing();
    const said: string[] = [];
    const say = (line: string) => said.push(line);
    let between: (() => void) | undefined;
    const request = async <T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> => {
      if (method === "POST") between?.();
      const answer = await call<T>(method, path, body, "cli");
      if (answer.status !== 200) throw new Error((answer.body as { error: string }).error);
      return answer.body;
    };
    const run = (values: Record<string, boolean>, confirm: (question: string) => Promise<boolean>) => runPlugins(paths, config, "plugin", ["pending", "notes"], values, confirm, request);
    const out = await captured(say, () => run({}, async () => { throw new Error("not asked"); }));
    expect(out).toBe(true);
    const [row] = records.pendingOf("notes");
    expect(said).toEqual([
      "plugin Notes still keeps data of a deleted bot: finished when it is next on",
      pendingLine({ id: row!.id, house: "work", pet: "old", since: Date.UTC(2026, 11, 1), archive: "work/old-20261201T000000Z" }),
      "finishing it keeps failing: if its archive is what fails, `house plugin pending notes --finish-without-archive` deletes that data without it",
    ]);
    expect(said[1]).toBe("  work/old  since 2026-12-01 00:00 UTC: archived into work/old-20261201T000000Z, then cleared");
    const asked: string[] = [];
    await expect(run({ "finish-without-archive": true }, async (question) => { asked.push(question); return false; })).rejects.toThrow("nothing changed (add --yes to finish it without being asked)");
    expect(asked).toEqual(["Delete what Notes kept of work/old without archiving it? It is gone for good. [y/N] "]);
    expect(records.pendingOf("notes")[0]!.withoutArchive).toBeUndefined();
    said.length = 0;
    // A bot deleted between the list and the answer: not named, not recorded.
    between = () => { records.addPending({ plugin: "notes", house: "work", pet: "later", incarnation: "i9", archive: "work/later-20261202T000000Z" }, 3); between = undefined; };
    await captured(say, () => run({ "finish-without-archive": true }, async () => true));
    expect(said.at(-1)).toBe("plugin Notes: recorded for work/old; their data is cleared, without the archive");
    expect(records.pendingOf("notes").map((each) => [each.pet, each.withoutArchive])).toEqual([["later", undefined]]);
    expect(calls).toEqual(["archive work/old", "purge work/old", "archive work/later"]);
  });
});

/** Runs `fn` with the CLI's output lines (console.log, which the CLI's print module writes to) handed to `say`. */
async function captured<T>(say: (line: string) => void, fn: () => Promise<T>): Promise<T> {
  const log = console.log;
  console.log = (...args: unknown[]) => say(args.map(String).join(" "));
  try { return await fn(); } finally { console.log = log; }
}

/** A local plugin's copy in the state dir, as `house plugin add` leaves it; resolves to its folder and digest. */
function localCopy(stateDir: string, id: string, daemon: string, household: Record<string, unknown> = {}): { folder: string; digest: string } {
  const folder = join(pluginsDir(stateDir), id);
  for (const [path, text] of Object.entries({ "package.json": JSON.stringify(manifest(id, household)), "daemon.ts": daemon })) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  return { folder, digest: digestPluginFolder(folder) };
}

/** A local plugin that clears a bot's data, saying so on a list the test reads (its code is loaded from its file). */
const LOCAL_NOTES = "export const activate = () => ({ botData: { purge: (bot) => { globalThis.p35Purged?.push(`${bot.house}/${bot.name}`); }, holds: () => [] } });\n";

describe("plugins that keep bots' data but can't run now still get their pending rows (review H4)", () => {
  test("code missing, changed, refused by the scan, an invalid manifest, a clashing name, removed: each is asked", async () => {
    const { host, records, stateDir } = setup([{ manifest: manifest("chatty", { grants: ["storage", "messenger"], provides: { botData: true, platforms: ["chat"] } }), load: async () => ({ describe: () => ({}) }) }]);
    const put = (id: string, digest: string, botData: boolean | undefined) => records.put({ id, version: "1.0.0", digest, grants: ["storage"], override: false, addedAt: 1, ...(botData === undefined ? {} : { botData }) });
    put("gone", "sha256:x", true);
    put("changed", localCopy(stateDir, "changed", LOCAL_NOTES).digest, true);
    writeFileSync(join(pluginsDir(stateDir), "changed", "daemon.ts"), "export const activate = () => undefined;\n");
    put("refused", localCopy(stateDir, "refused", 'import pad from "left-pad";\nexport const activate = () => pad;\n').digest, true);
    put("badman", localCopy(stateDir, "badman", LOCAL_NOTES, { hosts: ["example.com"] }).digest, true);
    put("clasher", localCopy(stateDir, "clasher", LOCAL_NOTES, { grants: ["storage", "messenger"], provides: { botData: true, platforms: ["chat"] } }).digest, false);
    put("plain", localCopy(stateDir, "plain", "export const activate = () => undefined;\n", { grants: [], provides: {} }).digest, false);
    put("removed", "sha256:y", true);
    records.markRemoved("removed", 2);
    put("gone-plain", "sha256:z", false);
    host.discover();
    for (const id of ["gone", "changed", "refused", "badman", "clasher"]) expect([id, view(host, id).state]).toEqual([id, "failed"]);
    expect(host.botDataKeepersOff()).toEqual(["badman", "changed", "chatty", "clasher", "gone", "refused", "removed"]);
    // As a removal says them: the one whose code was removed is said to be removed; one whose copy is missing is off.
    const later = host.laterKeepers();
    expect(later.filter((each) => each.removed).map((each) => each.id)).toEqual(["removed"]);
    expect(later.find((each) => each.id === "gone")).toEqual({ id: "gone", label: "gone" });
  });

  test("a record from before what it keeps was recorded: a keeper when it has data in the database", async () => {
    const { host, records, store } = setup([], { storage: true });
    records.put({ id: "old-one", version: "1.0.0", digest: "sha256:x", grants: ["storage"], override: false, addedAt: 1 });
    records.put({ id: "old-two", version: "1.0.0", digest: "sha256:x", grants: ["storage"], override: false, addedAt: 1 });
    store.pluginStorage(() => "aside").migrate("old-one", ["CREATE TABLE p_old_one__notes (x)"]);
    host.discover();
    expect(host.botDataKeepersOff()).toEqual(["old-one"]);
  });

  test("while the plugin records cannot be read, which local plugins keep bots' data is unknown: the deletion waits", () => {
    const broken: PluginRecords = { list: () => { throw new Error("the plugin records cannot be read"); }, get: () => undefined, put: () => {}, markRemoved: () => {} };
    const { host } = setup([], { records: broken });
    host.discover();
    expect(() => host.botDataKeepersOff()).toThrow("a bot's deletion waits until they can be");
  });

  test("restored without its code: a deleted bot's row waits; added again, it clears that data before anything of it runs for a new bot", async () => {
    const purged: string[] = [];
    (globalThis as { p35Purged?: string[] }).p35Purged = purged;
    try {
      const { host, records, stateDir } = setup([]);
      const copy = localCopy(stateDir, "diary", LOCAL_NOTES);
      rmSync(copy.folder, { recursive: true, force: true });
      records.put({ id: "diary", version: "1.0.0", digest: copy.digest, grants: ["storage"], override: false, addedAt: 1, botData: true });
      await start(host, { diary: { enabled: true } });
      expect(view(host, "diary").reason).toBe("code missing: run `house plugin add`");
      expect(host.botDataKeepersOff()).toEqual(["diary"]); // so the deletion of work/x leaves it a row:
      records.addPending({ plugin: "diary", house: "work", pet: "x", incarnation: "old" });
      // A new work/x is made meanwhile; the plugin is added again.
      const again = localCopy(stateDir, "diary", LOCAL_NOTES);
      records.put({ id: "diary", version: "1.0.0", digest: again.digest, grants: ["storage"], override: false, addedAt: 2, botData: true });
      host.installedLocal(records.get("diary")!);
      host.retry("diary");
      await host.reconcile({ diary: { enabled: true } });
      expect(view(host, "diary").state).toBe("active");
      expect(purged).toEqual(["work/x"]);
      expect(records.pendingOf("diary")).toEqual([]);
    } finally { delete (globalThis as { p35Purged?: string[] }).p35Purged; }
  });
});

describe("a plugin that no longer clears bots' data, with rows waiting (review M3, re-review N2)", () => {
  /** Such a plugin, failed on its rows, with the routes over it. */
  async function noHook(before?: () => Promise<unknown>) {
    const made = setup([{ manifest: manifest("notes"), load: async () => ({ activate: () => ({ tools: { tools: () => [] } }) }) }]);
    const { host, records } = made;
    records.addPending({ plugin: "notes", house: "work", pet: "old", incarnation: "i1" });
    await start(host, { notes: { enabled: true } });
    const log: string[] = [];
    const routes = pluginRoutes({ host, installs: { preview: async () => { throw new Error("no"); }, confirm: () => { throw new Error("no"); }, remove: () => {} }, config: { setPlugin: async () => {}, load: async () => ({ plugins: { notes: { enabled: true } } }) } as never, records, queued: async (job) => { await before?.(); return job(); }, apply: async () => host.reconcile({ notes: { enabled: true } }), log: (line) => log.push(line) });
    const finish = async (rows: number[]) => {
      const response = (await routes(new Request("http://household/api/plugins/notes/pending/finish", { method: "POST", body: JSON.stringify({ withoutArchive: true, rows }) }), "cli"))!;
      return { status: response.status, body: await response.json() as PluginFinishView & { error?: string } };
    };
    return { ...made, log, finish };
  }

  test("it fails saying the way out; while it is off, finishing forgets the rows (the data stays in its tables), and it runs again", async () => {
    const { host, records, log, finish } = await noHook();
    expect(view(host, "notes")).toMatchObject({ state: "failed", pendingFailing: true, pendingUnclearable: true });
    expect(view(host, "notes").reason).toContain("gives no way to clear it (botData); turned off, finishing it forgets the deletion, and that data stays in its tables");
    const done = await finish(records.pendingOf("notes").map((row) => row.id));
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ recorded: 1, forgotten: true, pending: [] });
    expect(view(host, "notes").state).toBe("active");
    expect(log).toContain("plugin notes: the owner chose to forget 1 pending deletion(s); what the plugin kept of those bots stays in its tables (cli)");
  });

  test("never as it is turned on, nor while it is on: a row chosen to finish without the archive still holds it back, and on, it must be turned off first", async () => {
    const { host, records } = await noHook();
    const [row] = records.pendingOf("notes");
    records.finishWithoutArchive("notes", [row!.id], "cli", 1);
    host.pendingDecided("notes");
    await host.reconcile({ notes: { enabled: true } });
    expect(view(host, "notes").state).toBe("failed");
    expect(records.pendingOf("notes")).toHaveLength(1);
    // On, with a row left for it since: the drain at each reload fails, and finishing is refused until it is off.
    const { host: running, records: rows, finish: finishing } = await (async () => {
      const made = await noHook();
      made.records.removePending(made.records.pendingOf("notes")[0]!.id);
      made.host.retry("notes");
      await made.host.reconcile({ notes: { enabled: true } });
      made.records.addPending({ plugin: "notes", house: "work", pet: "later", incarnation: "i2" });
      await made.host.reconcile({ notes: { enabled: true } });
      return made;
    })();
    expect(view(running, "notes")).toMatchObject({ state: "degraded", pendingUnclearable: true });
    const refused = await finishing(rows.pendingOf("notes").map((each) => each.id));
    expect([refused.status, refused.body.error]).toEqual([409, "plugin Notes gives no way to clear a bot's data: turn it off first; finishing then forgets those deletions, and what it kept stays in its tables"]);
    expect(rows.pendingOf("notes")).toHaveLength(1);
  });

  test("after a restart, the plugin off: its rows still say it gave no way to clear them, so the way out is offered at once", async () => {
    const { records } = await noHook();
    expect(records.pendingOf("notes").map((row) => row.noHook)).toEqual([true]);
    const restarted = setup([{ manifest: manifest("notes"), load: async () => ({ activate: () => ({ tools: { tools: () => [] } }) }) }], { records });
    await start(restarted.host, {});
    expect(view(restarted.host, "notes")).toMatchObject({ state: "disabled", pendingUnclearable: true });
    expect(view(restarted.host, "notes").pendingFailing).toBeUndefined();
  });

  test("what the plugin is when the choice is recorded decides, read on the reload queue: turned off meanwhile, its rows are forgotten", async () => {
    let made: Awaited<ReturnType<typeof noHook>> | undefined;
    made = await noHook(async () => { await made!.host.reconcile({ notes: { enabled: false } }); });
    const { host, records, finish } = made;
    records.removePending(records.pendingOf("notes")[0]!.id);
    host.retry("notes");
    await host.reconcile({ notes: { enabled: true } });
    records.addPending({ plugin: "notes", house: "work", pet: "later", incarnation: "i2" });
    await host.reconcile({ notes: { enabled: true } });
    expect(view(host, "notes")).toMatchObject({ state: "degraded", pendingUnclearable: true });
    const done = await finish(records.pendingOf("notes").map((row) => row.id));
    expect([done.status, done.body.forgotten]).toEqual([200, true]);
    expect(records.pendingOf("notes")).toEqual([]);
  });

  test("CLI: the prompt says the deletions are forgotten and the data stays, where a new bot of the name may see it", async () => {
    const { records, finish } = await noHook();
    const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
    const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
    const asked: string[] = [];
    const said: string[] = [];
    const request = async <T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> => {
      if (method === "POST") { const done = await finish((body as { rows: number[] }).rows); return done.body as T; }
      return { plugin: { id: "notes", label: "Notes", state: "failed", pendingFailing: true, pendingUnclearable: true }, pending: records.pendingOf("notes").map((row) => ({ id: row.id, house: row.house, pet: row.pet, since: row.createdAt })) } as T;
    };
    await captured((line) => said.push(line), () => runPlugins(paths, config, "plugin", ["pending", "notes"], { "finish-without-archive": true }, async (question) => { asked.push(question); return true; }, request));
    expect(asked).toEqual(["Notes gives no way to clear a bot's data. Forget the pending deletions of work/old? What it kept of them is NOT deleted: it stays in its tables, and a new bot of the same name may see it once the plugin is on again. [y/N] "]);
    expect(said.at(-1)).toBe("plugin Notes: the pending deletions of work/old are forgotten; what it kept of them stays in its tables");
    expect(records.pendingOf("notes")).toEqual([]);
  });
});

describe("one drain at a time (review minor 3)", () => {
  test("a drain that timed out goes on; until it ends, another is refused, so no two work on the same rows", async () => {
    let release: (() => void) | undefined;
    let runs = 0;
    const drain = async () => { runs++; await new Promise<void>((resolve) => { release = resolve; }); };
    const { host, records } = setup([notes([])], { drain });
    records.addPending({ plugin: "notes", house: "work", pet: "old", incarnation: "i1" });
    await start(host, { notes: { enabled: true } });
    expect(view(host, "notes").reason).toContain("it did not finish within 0.5 s");
    host.pendingDecided("notes");
    host.retry("notes");
    await host.reconcile({ notes: { enabled: true } });
    expect(view(host, "notes").reason).toContain("an earlier attempt to finish them is still running");
    expect(runs).toBe(1);
    release!();
    await Bun.sleep(10);
    host.retry("notes");
    await host.reconcile({ notes: { enabled: true } });
    expect(runs).toBe(2);
  });
});
