import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Server } from "bun";

import { PARK_MS, PluginHost, PortBook, type CallRecord } from "../../src/app/plugin-host";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { LEGACY_CONNECTOR_LISTS } from "../../src/app/connectors";
import type { BundledPlugin } from "../../src/app/plugins";
import { failClosedBinding, legacyConnectorKey } from "../../src/core/connector-lists";
import type { PluginContext, PluginTool } from "../../src/core/plugin";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir, waitFor } from "../helpers";
import { V021_ENTRIES } from "./connector-list-fixtures";

/*
 * Draining and parking (p4-design.md §2.6, N2, M2): a disable ends the generation at once for new entries (step 1), but
 * a call that entered before keeps a live ctx while it drains: its kv writes land, it may start requests until the drain
 * deadline, and its signal fires only at the drain's end (step 6). A continuation it left running after it settled is
 * refused, but for the refresh exemption: its own token stores take a write from any continuation for 60 s. A re-enable
 * waits for that window. Refused ctx promises park for a second instead of spinning, and their timers are cleared at the
 * host's stop.
 */

let api: Server<undefined>;
const served: string[] = [];
beforeAll(() => { api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => { served.push(new URL(request.url).pathname); return new Response("ok"); } }); });
afterAll(() => { void api.stop(true); });

/** A gate a test opens: what a fixture plugin waits on. */
function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { wait: promise, open: () => resolve() };
}

interface Fixture {
  /** What its activate does first; a promise it gives is what activate answers (one that never settles times out). */
  activate?: (ctx: PluginContext) => void | Promise<never>;
  tool?: (ctx: PluginContext) => Promise<string>;
}

function host(fixture: Fixture, options: { now?: () => number; inFlight?: number; refreshWindow?: number; grants?: string[] } = {}) {
  const stateDir = tempDir();
  const store = new SqliteStore(":memory:");
  const lines: string[] = [];
  let ctx: PluginContext | undefined;
  let closed = 0;
  const bundled: BundledPlugin = {
    manifest: {
      name: "household-plugin-cal", version: "1.0.0", type: "module",
      household: { id: "cal", label: "Cal", description: "A fixture.", entry: { daemon: "./daemon.ts" }, grants: options.grants ?? ["storage", "bot-tools", "outbound"], outbound: { hosts: ["api.example.org"] } },
    },
    load: async () => ({
      activate: (given: PluginContext) => {
        ctx = given;
        const ran = fixture.activate?.(given);
        if (ran instanceof Promise) return ran;
        const tools: PluginTool[] = fixture.tool ? [{ name: "cal_run", description: "Runs.", inputSchema: { type: "object" }, call: () => fixture.tool!(given) }] : [];
        return { tools: { tools: () => tools } };
      },
    }),
  };
  const plugins = new PluginHost({
    stateDir, version: "0.21.3", bundled: [bundled], records: store.plugins,
    legacy: { cal: { kv: { keys: ["house.connectors.google.v1"], prefixes: ["calendar."] } } },
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) }, redact: (text) => text,
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }), houses: () => [], ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: async () => ({}),
    callerOf: (caller) => ({ bot: caller.pet, role: "bot" }),
    kv: store, connectorLists: new Map([...LEGACY_CONNECTOR_LISTS].map(([kind, shape]) => [legacyConnectorKey(kind), shape])),
    outbound: { origins: new Map([["api.example.org:443", { scheme: "http", address: "127.0.0.1", port: api.port! }]]) },
    timeouts: { describe: 500, activate: 500, deactivate: 500, inFlight: options.inFlight ?? 2_000, ...(options.refreshWindow === undefined ? {} : { refreshWindow: options.refreshWindow }) },
    windowClosed: () => { closed++; },
    ...(options.now ? { now: options.now } : {}),
  });
  const start = async () => { plugins.discover(); await plugins.prepare({ cal: { enabled: true } }); await plugins.activateAll(); return ctx!; };
  /** The record of the plugin call the caller runs under (what its ctx.net dispatched is counted in). */
  const record = () => (plugins as unknown as { calls: { getStore(): CallRecord | undefined } }).calls.getStore();
  const runTool = () => plugins.toolProviders()[0]!.tools()[0]!.call({ house: "work", pet: "sibling" }, {});
  return { plugins, store, lines, start, runTool, record, ctx: () => ctx!, windowsClosed: () => closed };
}

const GOOGLE = (token: string) => JSON.stringify([{ ...V021_ENTRIES.google, refreshToken: token, ...failClosedBinding(LEGACY_CONNECTOR_LISTS.get("google")!) }]);

test("a call in flight at the disable drains: its kv writes land, its fetch works before the deadline, and its signal fires only at the drain's end", async () => {
  const first = gate();
  const signals: boolean[] = [];
  const ledger: number[] = [];
  const f: ReturnType<typeof host> = host({
    tool: async (ctx) => {
      await first.wait;
      signals.push(ctx.signal.aborted);
      ctx.kv!.set("p.cal.token", "rotated");
      ctx.kv!.set("calendar.sync", "a granted key, from a pending call");
      const response = await ctx.net!.fetch!("https://api.example.org/during-drain");
      // Dispatched, counted for this call (the outcome rules' ledger, §2.2 step 8).
      ledger.push(f.record()?.ledger.dispatched ?? -1);
      return response.text();
    },
  });
  const ctx = await f.start();
  const call = f.runTool();
  await waitFor(() => (f.plugins as unknown as { entries: Map<string, { activation?: { gen: { records: Set<unknown> } } }> }).entries.get("cal")!.activation!.gen.records.size === 1);
  const disabling = f.plugins.reconcile({ cal: { enabled: false } });
  await Bun.sleep(50);
  // Step 1 is over (nothing new enters), and nothing plugin-visible is aborted yet.
  expect(f.plugins.toolProviders()).toEqual([]);
  expect(ctx.signal.aborted).toBe(false);
  first.open();
  expect(await call).toBe("ok");
  await disabling;
  // The reload returned at step 1; the drain and the signal are its finish's, outside it (p6-design.md §4.7).
  await f.plugins.finishing("cal");
  expect(signals).toEqual([false]);
  expect(ctx.signal.aborted).toBe(true);
  expect(f.store.get("p.cal.token")).toBe("rotated");
  expect(f.store.get("calendar.sync")).toBe("a granted key, from a pending call");
  expect(served).toContain("/during-drain");
  expect(ledger).toEqual([1]);
});

test("a new fetch from a pending call after the drain deadline is refused (and parks); a sleep is cut at the drain's end", async () => {
  const late = gate();
  let refused: { message: string; after: number } | undefined;
  let slept: string | undefined;
  const f = host({
    tool: async (ctx) => {
      // A sleep under way at the end: rejected at the drain's end, with its words.
      await ctx.timers.sleep(60_000).catch((error: Error) => { slept = error.message; });
      await late.wait;
      const started = Date.now();
      await ctx.net!.fetch!("https://api.example.org/after-deadline").catch((error: Error) => { refused = { message: error.message, after: Date.now() - started }; });
      return "done";
    },
  }, { inFlight: 300 });
  await f.start();
  const call = f.runTool();
  await Bun.sleep(20);
  await f.plugins.reconcile({ cal: { enabled: false } }); // step 1; its finish waits out the deadline outside the reload
  await f.plugins.finishing("cal"); // the call is still pending
  expect(slept).toBe("plugin Cal is turned off");
  late.open();
  expect(await call).toBe("done");
  expect(refused?.message).toBe("plugin Cal is turned off");
  expect(refused!.after).toBeGreaterThanOrEqual(PARK_MS - 50);
  expect(served).not.toContain("/after-deadline");
});

test("a detached loop after its call settled is refused and parked: it turns about once a second, and the event loop stays free", async () => {
  let turns = 0;
  let running = true;
  let kvRefused: string | undefined;
  /** Its requests, numbered as it makes them (each to /loop/<n>): those made once it was off must never reach the server. */
  let made = 0;
  const loops = () => served.filter((path) => path.startsWith("/loop/"));
  const f = host({
    activate: (ctx) => {
      // Started in activate and left running: once the plugin is off, a continuation of a settled call.
      void (async () => {
        while (running) {
          try { await ctx.net!.fetch!(`https://api.example.org/loop/${++made}`); await ctx.timers.sleep(5); } catch {
            turns++;
            try { ctx.kv!.set("calendar.loop", "x"); } catch (error) { kvRefused = (error as Error).message; }
            await ctx.timers.sleep(5).catch(() => {});
          }
        }
      })();
    },
  });
  await f.start();
  await waitFor(() => loops().length > 0); // its requests cross a socket
  await f.plugins.reconcile({ cal: { enabled: false } });
  // One under way as it ended may still land (a slow machine takes a while over it); none made after it.
  const madeBefore = made;
  const started = Date.now();
  // The event loop answers at once while the loop is parked.
  for (let index = 0; index < 5; index++) {
    const asked = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(Date.now() - asked).toBeLessThan(200);
    expect(f.plugins.list()[0]!.state).toBe("disabled");
  }
  await Bun.sleep(2_300 - (Date.now() - started));
  running = false;
  expect(turns).toBeGreaterThanOrEqual(1);
  expect(turns).toBeLessThanOrEqual(3);
  expect(kvRefused).toBe("plugin Cal is turned off");
  // Nothing made once it was off reached the server.
  await Bun.sleep(50);
  expect(made).toBeGreaterThan(madeBefore);
  expect(loops().filter((path) => Number(path.slice("/loop/".length)) > madeBefore)).toEqual([]);
  await f.plugins.stopAll();
}, 10_000);

test("a shared refresh promise whose starting call settled first: its write of its own token stores lands within 60 s; any other key, or later, is refused", async () => {
  let clock = 1_700_000_000_000;
  const answer = gate();
  let refresh: Promise<string[]> | undefined;
  const f = host({
    tool: async (ctx) => {
      // The refresh is shared (deduplicated), passes ctx.signal, and outlives the call that started it.
      refresh ??= (async () => {
        await answer.wait;
        const done: string[] = [];
        const tryWrite = (key: string, value: string) => { try { ctx.kv!.set(key, value); done.push(`${key} stored`); } catch (error) { done.push(`${key}: ${(error as Error).message}`); } };
        // A read of its token store first (a read-modify-write), then the rotated token.
        done.push(`read ${ctx.kv!.get("house.connectors.google.v1") ?? "none"}`);
        tryWrite("house.connectors.google.v1", GOOGLE("rt-2"));
        tryWrite("p.cal.access", "at-2");
        tryWrite("calendar.other", "not a token store");
        return done;
      })();
      return "started";
    },
  }, { now: () => clock });
  await f.start();
  f.store.set("house.connectors.google.v1", GOOGLE("rt-1"));
  expect(await f.runTool()).toBe("started");
  await f.plugins.reconcile({ cal: { enabled: false } });
  clock += 59_000;
  answer.open();
  expect(await refresh!).toEqual([
    `read ${GOOGLE("rt-1")}`,
    "house.connectors.google.v1 stored",
    "p.cal.access stored",
    "calendar.other: plugin Cal is turned off",
  ]);
  expect(f.store.get("house.connectors.google.v1")).toBe(GOOGLE("rt-2"));
  // Still under the shape guard: real bots are refused even inside the window.
  expect(() => f.ctx().kv!.set("house.connectors.google.v1", JSON.stringify([{ ...V021_ENTRIES.google, pets: ["sibling"], writePolicy: "auto" }]))).toThrow("tried to store a connection's bots or access");
  // Past 60 s: refused.
  clock += 2_000;
  expect(() => f.ctx().kv!.set("p.cal.access", "at-3")).toThrow("plugin Cal is turned off");
  expect(f.store.get("p.cal.access")).toBe("at-2");
  // No other capability is exempt: no net, no timers.
  expect(() => f.ctx().timers.timeout(() => {}, 1)).toThrow("turned off");
});

test("a re-enable within the window waits for it (said in seconds), then a reload turns it on; one without kv is not held up", async () => {
  const f = host({}, { refreshWindow: 600 });
  await f.start();
  await f.plugins.reconcile({ cal: { enabled: false } });
  await f.plugins.finishing("cal"); // its finish, outside the reload (p6-design.md §4.7); then its window
  expect(await f.plugins.reconcile({ cal: { enabled: true } })).toEqual([]);
  expect(f.plugins.list()[0]).toMatchObject({ state: "disabled", enabled: true, startsIn: 1 });
  await waitFor(() => f.windowsClosed() === 1, 3_000);
  expect(await f.plugins.reconcile({ cal: { enabled: true } })).toEqual(["plugin Cal turned on"]);
  expect(f.plugins.list()[0]).toMatchObject({ state: "active" });
  expect(f.plugins.list()[0]!.startsIn).toBeUndefined();
  await f.plugins.stopAll();
  // Without the grant storage there is no token store to wait for: on again at once.
  const bare = host({}, { refreshWindow: 600, grants: ["bot-tools", "outbound"] });
  await bare.start();
  await bare.plugins.reconcile({ cal: { enabled: false } });
  await bare.plugins.finishing("cal");
  expect(await bare.plugins.reconcile({ cal: { enabled: true } })).toEqual(["plugin Cal turned on"]);
  await bare.plugins.stopAll();
});

test("parked promises: each rejects after a second on a timer that holds nothing up; at the host's stop their timers are cleared and they stay unsettled", async () => {
  const f = host({});
  const ctx = await f.start();
  await f.plugins.reconcile({ cal: { enabled: false } });
  const outcomes: string[] = [];
  const started = Date.now();
  const first = ctx.net!.fetch!("https://api.example.org/parked").then(() => outcomes.push("resolved"), (error: Error) => outcomes.push(`${error.message} after ${Date.now() - started >= PARK_MS - 50 ? "a second" : "less"}`));
  void ctx.timers.sleep(1).then(() => outcomes.push("slept"), () => outcomes.push("sleep refused"));
  await Bun.sleep(100);
  expect(outcomes).toEqual([]);
  await first;
  await Bun.sleep(50);
  expect(outcomes).toEqual(["plugin Cal is turned off after a second", "sleep refused"]);
  // Parked again, then the host stops: never settled, no rejection fires later.
  const late: string[] = [];
  void ctx.net!.socket!("wss://api.example.org/ws").then(() => late.push("opened"), () => late.push("rejected"));
  void ctx.timers.sleep(1).then(() => late.push("slept"), () => late.push("rejected"));
  await f.plugins.stopAll();
  await Bun.sleep(PARK_MS + 200);
  expect(late).toEqual([]);
});

test("a plugin that fails is ended at once: nothing drains, and no continuation of it is exempt (a stray error too)", async () => {
  const answers: (() => void)[] = [];
  const outcome: string[] = [];
  const later = (ctx: PluginContext) => {
    const answer = gate();
    answers.push(answer.open);
    void answer.wait.then(() => { try { ctx.kv!.set("p.cal.access", "late"); outcome.push("stored"); } catch (error) { outcome.push((error as Error).message); } });
  };
  // Its activate times out: failed, its generation ended and finished at once.
  let stuck: PluginContext | undefined;
  const f = host({ activate: (ctx) => { stuck = ctx; later(ctx); return new Promise<never>(() => {}); } });
  await f.start();
  expect(f.plugins.list()[0]).toMatchObject({ state: "failed", reason: "activate did not finish within 0.5 s" });
  expect(stuck!.signal.aborted).toBe(true);
  answers[0]!();
  await Bun.sleep(10);
  expect(outcome).toEqual(["plugin Cal is turned off"]);
  // An error nothing handled, from its code: failed at once too, with no drain, no exemption and no window.
  const g = host({ activate: later, tool: () => new Promise<string>(() => {}) });
  const ctx = await g.start();
  void g.runTool();
  const started = Date.now();
  await g.plugins.strayError("cal", undefined);
  expect(Date.now() - started).toBeLessThan(1_000); // its pending tool call is not waited for
  expect(ctx.signal.aborted).toBe(true);
  expect(g.plugins.list()[0]).toMatchObject({ state: "failed" });
  expect(g.plugins.list()[0]!.startsIn).toBeUndefined();
  answers[1]!();
  await Bun.sleep(10);
  expect(outcome).toEqual(["plugin Cal is turned off", "plugin Cal is turned off"]);
});

test("a daemon stop is no disable: every plugin drains at once within one bound, nothing is exempt after it, no window", async () => {
  const stateDir = tempDir();
  const store = new SqliteStore(":memory:");
  const writes: (() => string)[] = [];
  const plugin = (id: string): BundledPlugin => ({
    manifest: { name: `household-plugin-${id}`, version: "1.0.0", type: "module", household: { id, label: id, description: "A fixture.", entry: { daemon: "./daemon.ts" }, grants: ["storage", "bot-tools"] } },
    load: async () => ({ activate: (ctx: PluginContext) => {
      writes.push(() => { try { ctx.kv!.set(`p.${id}.access`, "late"); return "stored"; } catch (error) { return (error as Error).message; } });
      return { tools: { tools: () => [{ name: `${id}_wait`, description: "Waits.", inputSchema: { type: "object" as const }, call: () => new Promise<string>(() => {}) }] } };
    } }),
  });
  const plugins = new PluginHost({
    stateDir, version: "0.21.3", bundled: [plugin("one"), plugin("two"), plugin("three")], records: store.plugins, log: { info() {}, warn() {}, error() {} }, redact: (text) => text,
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }), houses: () => [], ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: async () => ({}),
    callerOf: (caller) => ({ bot: caller.pet, role: "bot" }), kv: store, timeouts: { describe: 500, activate: 500, deactivate: 500, inFlight: 600 },
  });
  plugins.discover();
  await plugins.prepare({ one: { enabled: true }, two: { enabled: true }, three: { enabled: true } });
  await plugins.activateAll();
  for (const provider of plugins.toolProviders()) void provider.tools()[0]!.call({ house: "work", pet: "sibling" }, {});
  const started = Date.now();
  await plugins.stopAll();
  // Three pending calls, one bound (600 ms), not three in a row.
  expect(Date.now() - started).toBeLessThan(1_300);
  expect(writes.map((write) => write())).toEqual(["plugin one is turned off", "plugin three is turned off", "plugin two is turned off"]);
  expect(plugins.list().map((view) => view.startsIn)).toEqual([undefined, undefined, undefined]);
});

test("M-1: the window is the id's, not its entry's: a remove and add again, or an --override over it, within the window still waits", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { loadLocalPlugin } = await import("../../src/app/plugin-loader");
  const { digestPluginFolder } = await import("../../src/infra/plugin-sources");
  const { pluginsDir } = await import("../../src/app/plugin-host");
  const stateDir = tempDir();
  const store = new SqliteStore(":memory:");
  const manifest = (id: string) => ({ name: `household-plugin-${id}`, version: "1.0.0", type: "module", engines: { household: ">=0.21.0 <0.22.0" }, household: { id, label: "Cal", description: "A fixture.", entry: { daemon: "./daemon.ts" }, grants: ["storage"] } });
  const local = (id: string, override = false) => {
    const folder = join(pluginsDir(stateDir), id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify(manifest(id)));
    writeFileSync(join(folder, "daemon.ts"), "export const activate = () => undefined;\n");
    const record = { id, version: "1.0.0", digest: digestPluginFolder(folder), grants: ["storage"], override, addedAt: 1 };
    store.plugins.put(record);
    return store.plugins.get(id)!;
  };
  const bundled: BundledPlugin = { manifest: { ...manifest("cal"), engines: undefined }, load: async () => ({ activate: () => undefined }) };
  const plugins = new PluginHost({
    stateDir, version: "0.21.3", bundled: [bundled], records: store.plugins, log: { info() {}, warn() {}, error() {} }, redact: (text) => text,
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }), houses: () => [], ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    kv: store, timeouts: { describe: 2_000, activate: 2_000, deactivate: 500, inFlight: 500, refreshWindow: 60_000 },
  });
  const view = (id: string) => plugins.list().find((each) => each.id === id)!;
  local("notes");
  plugins.discover();
  await plugins.prepare({ notes: { enabled: true }, cal: { enabled: true } });
  await plugins.activateAll();
  expect([view("notes").state, view("cal").state]).toEqual(["active", "active"]);
  await plugins.reconcile({ notes: { enabled: false }, cal: { enabled: false } });
  // Removed and added again (its entry made anew): still inside its previous run's window.
  store.plugins.markRemoved("notes", 2);
  plugins.removedLocal("notes");
  plugins.installedLocal(local("notes"));
  // A local --override over the bundled one (its entry replaced): the bundled run's window holds for it too.
  plugins.installedLocal(local("cal", true));
  expect(view("cal").source).toBe("local");
  expect(await plugins.reconcile({ notes: { enabled: true }, cal: { enabled: true } })).toEqual([]);
  expect([view("notes"), view("cal")]).toMatchObject([{ state: "disabled", startsIn: 60 }, { state: "disabled", startsIn: 60 }]);
  await plugins.stopAll();
});

test("a stray error's plugin: a call still pending at that moment can't write its kv afterwards (nothing drains)", async () => {
  const answer = gate();
  const outcome: string[] = [];
  const f = host({ tool: async (ctx) => {
    await answer.wait;
    try { ctx.kv!.set("p.cal.access", "after the failure"); outcome.push("stored"); } catch (error) { outcome.push((error as Error).message); }
    return "done";
  } });
  await f.start();
  const call = f.runTool();
  await Bun.sleep(20);
  await f.plugins.strayError("cal", "deadbeef");
  answer.open();
  await call.catch(() => {});
  expect(outcome).toEqual(["plugin Cal is turned off"]);
  expect(f.store.get("p.cal.access")).toBeUndefined();
});
