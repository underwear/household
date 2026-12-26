import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { House } from "../../src/core/household";
import type { PluginContext } from "../../src/core/plugin";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook, pluginsDir, type LegacyGrant, type PluginHostDeps } from "../../src/app/plugin-host";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import { HOST_PROCESS_CAP, PluginProcesses, type PluginProcessesDeps } from "../../src/app/plugin-processes";
import { householdPorts, OwnerDestinations } from "../../src/app/owner-destinations";
import type { BundledPlugin } from "../../src/app/plugins";
import { runScript, runsDir, type RunOutcome, type RunSpec } from "../../src/infra/plugin-process";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import type { PluginRecord, PluginRecords } from "../../src/infra/plugin-store";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { fakeClock, tempDir, waitFor } from "../helpers";
import { LedgerService, ledgerBundled } from "../plugins/fixture-connector";

/*
 * `ctx.process` through the host (p5-design.md §3.8, §9 "Process (M9, n7)"): the grant (the registry's until P5.9), the
 * scripts read once at activation, a run's input with its screened and pinned destinations, the ownership check before
 * anything starts, the budgets (per program, 16 host-wide) waited for within the deadline, kills at the plugin's end and
 * Household's stop (each child awaited), the ledger, `.run/` swept at the start, and no python3.
 */

const PYTHON = Bun.which("python3");
const VERSION = "0.25.0";

const manifest = (id: string, household: Record<string, unknown> = {}) => ({
  name: `household-plugin-${id}`, version: "1.0.0", type: "module", private: true, engines: { household: ">=0.25.0 <0.26.0" },
  household: { id, label: id.charAt(0).toUpperCase() + id.slice(1), description: `The ${id} fixture.`, entry: { daemon: "./daemon.ts" }, grants: ["process"], ...household },
});

class MemoryRecords implements PluginRecords {
  readonly rows = new Map<string, PluginRecord>();
  list() { return [...this.rows.values()].filter((row) => row.removedAt === undefined); }
  get(id: string) { const row = this.rows.get(id); return row && row.removedAt === undefined ? row : undefined; }
  put(record: Omit<PluginRecord, "removedAt">) { this.rows.set(record.id, { ...record }); }
  markRemoved(id: string, at: number) { const row = this.rows.get(id); if (row) row.removedAt = at; }
}

/** A python script's text that echoes what it read, the code it is told to exit with. */
const ECHO = "import sys, json\ndata = json.loads(sys.stdin.read())\nprint(json.dumps(data, ensure_ascii=False))\nsys.exit(data['input'].get('code', 0))\n";
/** One that writes its pid where its input says, then sleeps. */
const SLEEPER = "import sys, json, os, time\nopen(json.loads(sys.stdin.read())['input']['pid'], 'w').write(str(os.getpid()))\ntime.sleep(60)\n";

interface Fixture { contexts: PluginContext[]; inActivate?: (ctx: PluginContext) => void }

/** A bundled plugin with programs: `programs` id → script text (each concurrency `concurrency`). */
function runner(id: string, programs: Record<string, string>, fixture: Fixture, concurrency?: Record<string, number>): BundledPlugin {
  return {
    manifest: manifest(id, { processes: Object.keys(programs).map((program) => ({ id: program, run: "python3", script: `./${program}.py`, ...(concurrency?.[program] ? { concurrency: concurrency[program] } : {}) })) }),
    load: async () => ({ activate: (ctx: PluginContext) => { fixture.contexts.push(ctx); fixture.inActivate?.(ctx); return undefined; } }),
    scripts: Object.fromEntries(Object.entries(programs).map(([program, text]) => [program, async () => ({ default: text })])),
  };
}

interface Options {
  bundled?: BundledPlugin[];
  legacy?: Record<string, LegacyGrant>;
  records?: MemoryRecords;
  stateDir?: string;
  python?: string | null;
  run?: PluginProcessesDeps["run"];
  resolve?: (host: string) => Promise<string[]>;
  extra?: Partial<PluginHostDeps>;
}

function setup(options: Options = {}) {
  const stateDir = options.stateDir ?? tempDir();
  const records = options.records ?? new MemoryRecords();
  const lines: string[] = [];
  const kv = new SqliteStore(":memory:");
  const ports = new PortBook(new Set([7341, 8780]));
  const destinations = new OwnerDestinations({ kv, resolve: options.resolve ?? (async () => ["93.184.216.34"]), own: () => [], ports: householdPorts(ports, () => []), clock: fakeClock() });
  const spawned: RunSpec[] = [];
  const processes = new PluginProcesses({
    root: runsDir(pluginsDir(stateDir)), python: options.python === null ? undefined : options.python ?? PYTHON ?? undefined,
    screen: (resource) => destinations.screenResource(resource),
    run: (spec) => { spawned.push(spec); return (options.run ?? runScript)(spec); },
  });
  const host = new PluginHost({
    stateDir, version: VERSION, bundled: options.bundled ?? [], records, legacy: options.legacy ?? {},
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) },
    redact: (text) => text,
    reservedIds: () => [],
    coreNames: () => ({ kinds: [], platforms: [] }),
    houses: () => [{ name: "work", pets: [{ name: "sibling", title: "Sibling" }], features: {} } as unknown as House],
    ports, marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    timeouts: { describe: 2000, activate: 2000, deactivate: 500, inFlight: 300 },
    processes, kv,
    ...options.extra,
  });
  return { host, records, stateDir, lines, processes, destinations, spawned, kv };
}

async function start(host: PluginHost, sections: Record<string, unknown>) {
  host.discover();
  await host.prepare(sections);
  await host.activateAll();
}
const on = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { enabled: true }]));
const view = (host: PluginHost, id: string) => host.list().find((each) => each.id === id)!;
const decoded = (result: { code: number; stdout: Uint8Array }) => ({ code: result.code, out: JSON.parse(new TextDecoder().decode(result.stdout)) as unknown });
const reason = async (promise: Promise<unknown>) => { try { await promise; } catch (error) { return (error as Error).message; } throw new Error("resolved"); };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const REFUSED = "it asks for the grant process, which Household doesn't open to other plugins yet";

describe.if(!!PYTHON)("ctx.process (P5.8)", () => {
  test("a run: its input under input, household.connect empty, stdout and a non-zero code back with no throw; counted in the ledger and shown", async () => {
    const fixture: Fixture = { contexts: [] };
    const { host } = setup({ bundled: [runner("runner", { driver: ECHO }, fixture)], legacy: { runner: { grants: ["process"] } } });
    await start(host, on("runner"));
    expect(view(host, "runner").state).toBe("active");
    expect(view(host, "runner").grants).toEqual([{ grant: "process", words: "runs these programs as you, with your files: python3 driver.py" }]);
    const ctx = fixture.contexts[0]!;
    expect(decoded(await ctx.process!.run("driver", { stdin: { text: "héllo", code: 0 } }))).toEqual({ code: 0, out: { input: { text: "héllo", code: 0 }, household: { connect: [] } } });
    expect((await ctx.process!.run("driver", { stdin: { code: 4 } })).code).toBe(4);
    expect(await reason(ctx.process!.run("nope", { stdin: null }))).toBe('it declares no program "nope" (household.processes)');
    expect(view(host, "runner").processes).toEqual({ runs: 2, stopped: 0, refused: 1, stderrBytes: 0 });
  });

  test("refused in activate (and its continuations): a run belongs to a call, a timer or a route", async () => {
    const refusals: string[] = [];
    const fixture: Fixture = { contexts: [], inActivate: (ctx) => { void ctx.process!.run("driver", { stdin: {} }).catch((error: Error) => refusals.push(error.message)); } };
    const { host, spawned } = setup({ bundled: [runner("runner", { driver: ECHO }, fixture)], legacy: { runner: { grants: ["process"] } } });
    await start(host, on("runner"));
    await waitFor(() => refusals.length === 1);
    expect(refusals).toEqual(["a program runs for a call, a timer or a route, never as the plugin is turned on (activate)"]);
    expect(spawned).toHaveLength(0);
    expect(view(host, "runner").state).toBe("active");
  });

  test("the grant: refused for a local plugin at load, accepted for a local --override of a bundled id the registry gives it (its script read from its copy); a fifth id refused", async () => {
    const stateDir = tempDir();
    const records = new MemoryRecords();
    const addLocal = (id: string, override: boolean) => {
      const folder = join(pluginsDir(stateDir), id);
      const files = { "package.json": JSON.stringify(manifest(id, { processes: [{ id: "driver", run: "python3", script: "./driver.py" }] })), "daemon.ts": "export const activate = (ctx) => { globalThis.__p58ctx = ctx; return undefined; };\n", "driver.py": ECHO };
      for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(folder, path)), { recursive: true }); writeFileSync(join(folder, path), text); }
      records.put({ id, version: "1.0.0", digest: digestPluginFolder(folder), grants: [], override, addedAt: 1 });
    };
    addLocal("squat", false);
    addLocal("runner", true);
    const fixture: Fixture = { contexts: [] };
    const five = { ...runner("fiver", { a: ECHO, b: ECHO, c: ECHO, d: ECHO, e: ECHO }, fixture) };
    const { host } = setup({ stateDir, records, bundled: [runner("runner", { driver: "print('bundled')\n" }, fixture), five], legacy: { runner: { grants: ["process"] }, fiver: { grants: ["process"] } } });
    await start(host, on("squat", "runner", "fiver"));
    expect(view(host, "squat")).toMatchObject({ state: "failed", reason: REFUSED });
    expect(view(host, "fiver")).toMatchObject({ state: "failed" });
    expect(view(host, "fiver").reason).toContain("at most 4 programs");
    expect(view(host, "runner")).toMatchObject({ state: "active", source: "local", override: true });
    const ctx = (globalThis as { __p58ctx?: PluginContext }).__p58ctx!;
    expect(decoded(await ctx.process!.run("driver", { stdin: { code: 0 } })).out).toEqual({ input: { code: 0 }, household: { connect: [] } });
    delete (globalThis as { __p58ctx?: PluginContext }).__p58ctx;
  });

  test("another plugin's connection, or an inbox, is refused before anything starts; its own connection is screened, pinned and handed over; a name rebinding onto this computer is refused, nothing started", async () => {
    let answer = ["93.184.216.34"];
    const fixture: Fixture = { contexts: [] };
    const service = new LedgerService();
    const contexts: PluginContext[] = [];
    const ledger = { ...ledgerBundled(service, { contexts }, { grants: ["connector", "storage", "process"], processes: [{ id: "driver", run: "python3", script: "./driver.py" }] }), scripts: { driver: async () => ({ default: ECHO }) } };
    const { host, spawned, destinations } = setup({
      bundled: [runner("runner", { driver: ECHO }, fixture), ledger], legacy: { runner: { grants: ["process"] }, ledger: { grants: ["process"] } },
      resolve: async () => answer,
      extra: { connectors: { register: async () => () => {}, removed: () => {}, relabel: () => {} } },
    });
    await start(host, on("runner", "ledger"));
    expect(view(host, "ledger").state).toBe("active");
    await destinations.save({ resource: "connector:ledger/work/books", host: "mail.example.test", port: 993 });
    const other = fixture.contexts[0]!;
    for (const resource of ["connector:ledger/work/books", "inbox:work/news"]) {
      expect(await reason(other.process!.run("driver", { stdin: {}, destinations: [{ resource }] }))).toStartWith("the destination ");
    }
    expect(await reason(other.process!.run("driver", { stdin: {}, destinations: [{ resource: "mail.example.test:993" }] }))).toContain("must name its resource");
    const own = contexts[0]!;
    // Its own kind in a workspace that is not there, or a connection with no destination kept: refused all the same.
    expect(await reason(own.process!.run("driver", { stdin: {}, destinations: [{ resource: "connector:ledger/home/books" }] }))).toStartWith("the destination ");
    expect(await reason(own.process!.run("driver", { stdin: {}, destinations: [{ resource: "connector:ledger/work/other" }] }))).toContain("waiting for its address");
    expect(spawned).toHaveLength(0);
    expect(decoded(await own.process!.run("driver", { stdin: { code: 0 }, destinations: [{ resource: "connector:ledger/work/books" }] })).out).toEqual({ input: { code: 0 }, household: { connect: [{ host: "mail.example.test", port: 993, address: "93.184.216.34" }] } });
    expect(spawned).toHaveLength(1);
    // The name now answers with loopback (onto the relay's port, say): refused with the screen's words, nothing started.
    answer = ["127.0.0.1"];
    expect(await reason(own.process!.run("driver", { stdin: {}, destinations: [{ resource: "connector:ledger/work/books" }] }))).toBe("mail.example.test now resolves to an address outside the internet: save the connection again to check it");
    expect(spawned).toHaveLength(1);
    expect(view(host, "runner").processes?.refused).toBe(3);
  });

  test("a sleeping script is killed at its timeout; at disable; at failure; and at Household's stop, each awaited: no direct child survives", async () => {
    const fixture: Fixture = { contexts: [] };
    const { host } = setup({ bundled: [runner("runner", { sleeper: SLEEPER }, fixture, { sleeper: 4 })], legacy: { runner: { grants: ["process"] } } });
    await start(host, on("runner"));
    const sleep = async (ctx: PluginContext, timeoutMs?: number) => {
      const pid = join(tempDir(), "pid");
      const run = ctx.process!.run("sleeper", { stdin: { pid }, ...(timeoutMs ? { timeoutMs } : {}) });
      run.catch(() => {});
      await waitFor(() => existsSync(pid) && readFileSync(pid, "utf8").length > 0, 10_000);
      return { run, pid: Number(readFileSync(pid, "utf8")) };
    };
    // Its timeout.
    const timed = await sleep(fixture.contexts[0]!, 1500);
    expect(await reason(timed.run)).toBe("its program sleeper did not finish within 1.5 s, and was stopped");
    expect(alive(timed.pid)).toBe(false);
    // Turned off: killed at the drain's end, and exited by the time the disable returns.
    const off = await sleep(fixture.contexts[0]!);
    await host.reconcile({ runner: { enabled: false } });
    expect(alive(off.pid)).toBe(false);
    expect(await reason(off.run)).toBe("its program sleeper was stopped");
    // Failed.
    await host.reconcile(on("runner"));
    const failed = await sleep(fixture.contexts[1]!);
    expect(await host.strayError("runner", undefined)).toBe("failed");
    await waitFor(() => !alive(failed.pid), 3000);
    expect(await reason(failed.run)).toBe("its program sleeper was stopped");
    // Household's stop.
    host.retry("runner");
    await host.reconcile(on("runner"));
    const stopped = await sleep(fixture.contexts[2]!);
    await host.stopAll();
    expect(alive(stopped.pid)).toBe(false);
    expect(await reason(stopped.run)).toBe("its program sleeper was stopped");
    expect(view(host, "runner").processes?.stopped).toBe(4);
  });

  test("its standard error, a password in it, never reaches the log", async () => {
    const fixture: Fixture = { contexts: [] };
    const { host, lines } = setup({ bundled: [runner("runner", { driver: "import sys\nsys.stderr.write('Traceback: password hunter2-very-secret\\n')\nsys.exit(1)\n" }, fixture)], legacy: { runner: { grants: ["process"] } } });
    await start(host, on("runner"));
    fixture.contexts[0]!.secrets.mark("password", "hunter2-very-secret");
    expect((await fixture.contexts[0]!.process!.run("driver", { stdin: {} })).code).toBe(1);
    expect(lines.join("\n")).not.toContain("hunter2");
    expect(view(host, "runner").processes?.stderrBytes).toBe("Traceback: password hunter2-very-secret\n".length);
  });

  test("no python3: the plugin works on, degraded with the words; each run refused", async () => {
    const fixture: Fixture = { contexts: [] };
    const { host, spawned } = setup({ python: null, bundled: [runner("runner", { driver: ECHO }, fixture)], legacy: { runner: { grants: ["process"] } } });
    await start(host, on("runner"));
    expect(view(host, "runner")).toMatchObject({ state: "degraded", reason: "python3 is not installed on this computer" });
    expect(await reason(fixture.contexts[0]!.process!.run("driver", { stdin: {} }))).toBe("python3 is not installed on this computer");
    expect(spawned).toHaveLength(0);
  });

  test("run folders a killed daemon left are gone after the next start, before any plugin activates", async () => {
    const stateDir = tempDir();
    const left = join(runsDir(pluginsDir(stateDir)), "runner", "0123456789abcdef");
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, "script.py"), "print(1)\n");
    const { host } = setup({ stateDir });
    host.discover();
    expect(existsSync(runsDir(pluginsDir(stateDir)))).toBe(false);
  });
});

describe("budgets: per program and 16 host-wide, waited for within the deadline", () => {
  /** A runner that holds each run until `release` resolves (no real process: the budgets are core's). */
  function held() {
    const release = Promise.withResolvers<void>();
    let running = 0, most = 0;
    const run = async (spec: RunSpec): Promise<RunOutcome> => {
      running++; most = Math.max(most, running);
      try {
        await Promise.race([release.promise, new Promise((resolve) => { spec.signal.addEventListener("abort", resolve, { once: true }); })]);
        return spec.signal.aborted ? { ended: "stopped", why: "signal", stderrBytes: 0 } : { ended: "exited", code: 0, stdout: new Uint8Array(), stderrBytes: 0 };
      } finally { running--; }
    };
    return { run, release: () => release.resolve(), running: () => running, most: () => most };
  }

  test("17 runs across plugins: 16 run, the 17th waits within its deadline, then refuses; one waiting longer runs once a slot frees", async () => {
    const io = held();
    const a: Fixture = { contexts: [] }, b: Fixture = { contexts: [] };
    const four = { p1: ECHO, p2: ECHO, p3: ECHO, p4: ECHO };
    const { host } = setup({ python: "/usr/bin/python3", run: io.run, bundled: [runner("alpha", four, a, { p1: 4, p2: 4, p3: 4, p4: 4 }), runner("beta", { p1: ECHO }, b)], legacy: { alpha: { grants: ["process"] }, beta: { grants: ["process"] } } });
    await start(host, on("alpha", "beta"));
    const runs = Object.keys(four).flatMap((id) => Array.from({ length: 4 }, () => a.contexts[0]!.process!.run(id, { stdin: {} })));
    await waitFor(() => io.running() === HOST_PROCESS_CAP);
    const started = Date.now();
    expect(await reason(b.contexts[0]!.process!.run("p1", { stdin: {}, timeoutMs: 400 }))).toBe(`its program p1 found no free slot within 0.4 s (at most ${HOST_PROCESS_CAP} programs run at once on this computer)`);
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    const waiting = b.contexts[0]!.process!.run("p1", { stdin: {}, timeoutMs: 5000 });
    await Bun.sleep(100);
    expect(io.running()).toBe(HOST_PROCESS_CAP);
    io.release();
    expect((await waiting).code).toBe(0);
    await Promise.all(runs);
    expect(io.most()).toBe(HOST_PROCESS_CAP);
  });

  test("a program's own concurrency: a slow program at its limit never blocks another of the plugin's; its next run waits, and a signal ends the wait", async () => {
    const io = held();
    const f: Fixture = { contexts: [] };
    const { host, spawned } = setup({ python: "/usr/bin/python3", run: io.run, bundled: [runner("mail", { inbox: ECHO, driver: ECHO }, f, { inbox: 2, driver: 1 })], legacy: { mail: { grants: ["process"] } } });
    await start(host, on("mail"));
    const ctx = f.contexts[0]!;
    const polls = [ctx.process!.run("inbox", { stdin: {} }), ctx.process!.run("inbox", { stdin: {} })];
    await waitFor(() => io.running() === 2);
    // The other program runs at once.
    const call = ctx.process!.run("driver", { stdin: {} });
    await waitFor(() => io.running() === 3);
    // A third poll waits; its signal ends the wait, nothing started.
    const controller = new AbortController();
    const third = ctx.process!.run("inbox", { stdin: {}, signal: controller.signal });
    await Bun.sleep(50);
    expect(spawned).toHaveLength(3);
    controller.abort();
    expect(await reason(third)).toBe("its program inbox was stopped before it started");
    io.release();
    await Promise.all([...polls, call]);
    expect(spawned).toHaveLength(3);
  });

  test("bounds: a timeout past 180 s and an output cap past 64 MiB are clamped; a bad one or an input that is no JSON or past 16 MiB is refused before anything starts", async () => {
    const io = held();
    io.release();
    const f: Fixture = { contexts: [] };
    const { host, spawned } = setup({ python: "/usr/bin/python3", run: io.run, bundled: [runner("runner", { driver: ECHO }, f)], legacy: { runner: { grants: ["process"] } } });
    await start(host, on("runner"));
    const ctx = f.contexts[0]!;
    const before = Date.now();
    await ctx.process!.run("driver", { stdin: {}, timeoutMs: 10 * 60_000, maxStdout: 1024 ** 3 });
    expect(spawned[0]!.deadline - before).toBeLessThanOrEqual(180_000 + 1000);
    expect(spawned[0]!.maxStdout).toBe(64 * 1024 * 1024);
    expect(await reason(ctx.process!.run("driver", { stdin: {}, timeoutMs: -1 }))).toBe("timeoutMs must be a positive number");
    expect(await reason(ctx.process!.run("driver", { stdin: 10n }))).toBe("its stdin must be a JSON value");
    expect(await reason(ctx.process!.run("driver", { stdin: "x".repeat(16 * 1024 * 1024) }))).toBe("its stdin is larger than 16 MiB");
    expect(spawned).toHaveLength(1);
  });
});
