import { expect, test } from "bun:test";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook } from "../../src/app/plugin-host";
import type { BundledPlugin } from "../../src/app/plugins";
import { QueueJobs } from "../../src/app/queue-jobs";
import { UtilityVms } from "../../src/app/utility-vms";
import { SqliteStore } from "../../src/infra/sqlite-store";
import type { HouseholdPlugin, Lease, PluginContext, PluginUtilityVm } from "../../src/plugin-api";
import type { SourceOut } from "../../src/core/plugin";
import { tempDir, waitFor } from "../helpers";

/*
 * Leases and the disable outside the reload queue (p6-design.md §4.7, H1a, H1b), in the plugin host: a renewal takes a
 * lease right before its refresh token goes in; a disable's step 1 returns in the reload, its finish waits for the lease
 * outside it (what the renewal needs stays alive meanwhile: its VM, exec on it, sleeps, kv writes), at most the lease
 * cap; no lease after step 1 or the stop's signal; a stop joins a disable under way and never waits twice.
 */

const UTILITY = { image: { harness: "claude-code-tmux" }, home: "/home/agent", hosts: ["login.fixture-provider.com"] };

interface Signer { ctx?: PluginContext; deactivated: number; order: string[]; out?: SourceOut }

function signer(seen: Signer, options: { since?: string; outbound?: boolean } = {}): BundledPlugin {
  const plugin: HouseholdPlugin = {
    describe: () => ({ credentialSources: [{ id: "fixture-signin", label: "Fixture sign-in", target: "key", connect: [] }] }),
    activate: (ctx) => { seen.ctx = ctx; return { credentialSources: [{ id: "fixture-signin", flows: {}, accounts: () => [], keep: (_generation, _refs, out) => { seen.out = out; } }] }; },
    deactivate: () => { seen.deactivated++; seen.order.push("deactivate"); },
  };
  return {
    manifest: { name: "household-plugin-signer", version: "1.0.0", type: "module", private: true, household: { id: "signer", label: "Signer", description: "A fixture key source.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true, grants: ["credential-source", "storage", ...(options.outbound ? ["outbound"] : [])], ...(options.outbound ? { outbound: { hosts: ["api.fixture-provider.com"] } } : {}), provides: { credentialSources: [{ id: "fixture-signin", hosts: ["api.fixture-provider.com"], utility: UTILITY }] } } },
    load: async () => plugin,
    ...(options.since ? { since: options.since } : {}),
  };
}

/** A VM core boots for the plugin (a fake): each exec waits for its gate when the test sets one, and sees its lease's signal. */
interface FakeVm { pet: string; closed: boolean; execs: { command: string[]; signal?: AbortSignal; aborted?: boolean }[] }

function rig(options: { leaseCap?: number; inFlight?: number; network?: () => Promise<void>; since?: string; outbound?: boolean; throwingWarn?: boolean; records?: (records: SqliteStore["plugins"]) => SqliteStore["plugins"]; redact?: (text: string) => string; now?: () => number; refreshWindow?: number; bundled?: BundledPlugin[] } = {}) {
  const seen: Signer = { deactivated: 0, order: [] };
  const vms: FakeVm[] = [];
  const lines: string[] = [];
  let gate: Promise<void> | undefined;
  const utility = new UtilityVms({
    jobs: new QueueJobs(), subjects: new Map(), network: options.network ?? (async () => {}), image: (each) => ({ name: each.image, home: each.home }),
    boot: async (_image, identity) => {
      const vm: FakeVm = { pet: identity.pet, closed: false, execs: [] };
      vms.push(vm);
      return {
        exec: async (command, _stdin, _ms, guard) => {
          if (guard?.still && !guard.still()) return { ok: false, output: "" };
          const run = { command, ...(guard?.signal ? { signal: guard.signal } : {}) };
          vm.execs.push(run);
          if (gate) await Promise.race([gate, new Promise<void>((resolve) => guard?.signal?.addEventListener("abort", () => resolve(), { once: true }))]);
          if (guard?.signal?.aborted) { (run as { aborted?: boolean }).aborted = true; return { ok: false, output: "" }; }
          return { ok: true, output: "rotated" };
        },
      };
    },
    remove: async (pet) => { const vm = vms.find((each) => each.pet === pet); if (vm) vm.closed = true; return true; },
  });
  const stateDir = tempDir();
  const store = new SqliteStore(":memory:");
  let reloads = 0;
  const ended: string[] = [];
  const host = new PluginHost({
    stateDir, version: "0.23.0", bundled: [signer(seen, { ...(options.since ? { since: options.since } : {}), ...(options.outbound ? { outbound: true } : {}) }), ...(options.bundled ?? [])], records: options.records ? options.records(store.plugins) : store.plugins, kv: store,
    log: { info: (line) => lines.push(line), warn: (line) => { lines.push(line); if (options.throwingWarn) throw new Error("the log can't be written"); }, error: (line) => lines.push(line) }, redact: options.redact ?? ((text) => text),
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [], credentialSources: [] }), houses: () => [], ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: async () => ({}),
    timeouts: { describe: 500, activate: 500, deactivate: 500, inFlight: options.inFlight ?? 200, refreshWindow: options.refreshWindow ?? 0, leaseCap: options.leaseCap ?? 60_000 },
    credentialSources: { register: () => {}, ended: (plugin, how) => { ended.push(`${plugin}:${how}`); } },
    utilityVms: utility,
    disabled: () => { reloads++; },
    ...(options.now ? { now: options.now } : {}),
  });
  const start = async () => { host.discover(); await host.prepare({}); await host.activateAll(); };
  const state = () => host.list().find((each) => each.id === "signer")!;
  return { host, seen, vms, lines, store, start, state, ended, reloads: () => reloads, hold: (until: Promise<void>) => { gate = until; } };
}

/** The signer's generation now (core's call into its code takes it). */
const genOf = (host: PluginHost) => (host as unknown as { entries: Map<string, { activation: { gen: Parameters<PluginHost["call"]>[1] } }> }).entries.get("signer")!.activation.gen;

const OFF = { signer: { enabled: false } };
const ON = { signer: { enabled: true } };

test("no lease after step 1: one taken before works; from the disable's step 1 none is given, and an exec with an ended lease is refused before it starts", async () => {
  const r = rig();
  await r.start();
  const ctx = r.seen.ctx!;
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  const lease = ctx.drain!.lease("renewal of key k")!;
  expect(lease).toBeDefined();
  expect(await vm.exec(["sh", "-c", "renew"], "token", 30_000, lease)).toEqual({ ok: true, output: "rotated" });
  // Its exec ran on the lease's own signal.
  expect(r.vms[0]!.execs[0]!.signal).toBeDefined();
  lease.end();
  // Ended: refused before anything is spawned.
  await expect(vm.exec(["sh", "-c", "renew"], "token", 30_000, lease)).rejects.toThrow("that renewal's lease has ended");
  expect(r.vms[0]!.execs.length).toBe(1);
  // A lease not its own (a forged object): refused the same.
  await expect(vm.exec(["true"], undefined, undefined, { end: () => {} } as Lease)).rejects.toThrow("not one of its own");
  await r.host.reconcile(OFF);
  expect(ctx.drain!.lease("too late")).toBeUndefined();
  await r.host.finishing("signer");
});

test("H1a: a renewal polling with sleeps when the plugin is turned off: the reload returns at step 1, the poll completes, its tokens land in kv, and only then do its grants go and deactivate run", async () => {
  const r = rig();
  await r.start();
  const ctx = r.seen.ctx!;
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  let polled = 0;
  // The renewal is the plugin's own code (a call core made: its record goes with everything it starts), and takes its
  // lease there: only that code may use it after step 1.
  const renewal = r.host.call("signer", genOf(r.host), "a renewal", async () => {
    const lease = ctx.drain!.lease("renewal of key k")!;
    expect((await vm.exec(["sh", "-c", "renew"], "token", 30_000, lease)).ok).toBe(true);
    // The provider has rotated: read back with sleeps until the store shows the new tokens.
    // (Longer than the drain's bound, 200 ms here: only the lease wait keeps it alive past that.)
    for (; polled < 8; polled++) await ctx.timers.sleep(50);
    // A read-back on its VM (no lease given): its lease's, with its signal.
    expect((await vm.exec(["cat", "store"])).ok).toBe(true);
    ctx.kv!.set("p.signer.tokens.k", "rotated");
    r.seen.order.push("stored");
    lease.end();
  });
  await Bun.sleep(30);
  const started = Date.now();
  await r.host.reconcile(OFF);
  // Step 1 only: the reload went on; it is off for everything else, turning off.
  expect(Date.now() - started).toBeLessThan(150);
  expect(r.state().state).toBe("disabling");
  expect(r.state().reason).toMatch(/^turning off: /);
  await renewal;
  await r.host.finishing("signer");
  expect(polled).toBe(8);
  expect(r.vms[0]!.execs.map(({ signal }) => signal !== undefined)).toEqual([true, true]);
  expect(r.store.get("p.signer.tokens.k")).toBe("rotated");
  expect(r.seen.order).toEqual(["stored", "deactivate"]);
  expect(r.state().state).toBe("disabled");
  // Its VM went with its run; a reload was asked for once it was off.
  expect(r.vms[0]!.closed).toBe(true);
  expect(r.reloads()).toBe(1);
});

test("H1b: while a disable waits on a lease, reloads go on and say it is turning off; an unleased sign-in VM closes at step 4; the lease cap ends a renewal that never finishes (its exec aborted, its VM closed, the fixed line), and the disable completes", async () => {
  const r = rig({ leaseCap: 400 });
  await r.start();
  const ctx = r.seen.ctx!;
  const renewing = await ctx.agents!.utility("fixture-signin", "renew");
  const signin = await ctx.agents!.utility("fixture-signin", "signin");
  r.hold(new Promise<void>(() => {})); // the exchange never answers
  const lease = ctx.drain!.lease("renewal of key k")!;
  const exchange = renewing.exec(["sh", "-c", "renew"], "token", 30_000, lease);
  await waitFor(() => r.vms[0]!.execs.length === 1);
  await r.host.reconcile(OFF);
  // Step 4: the sign-in VM (no lease) closed; the leased one kept.
  await waitFor(() => r.vms[1]!.closed);
  expect(r.vms[0]!.closed).toBe(false);
  // Reloads meanwhile return at once (a config edit applies), and say what it waits for.
  const again = Date.now();
  await r.host.reconcile(OFF);
  expect(Date.now() - again).toBeLessThan(100);
  expect(r.state().reason).toMatch(/^turning off: a sign-in renewal is finishing \(\d+ s\)$/);
  // Turned on again during the wait: it waits for the finish (no two generations).
  await r.host.reconcile(ON);
  expect(r.state().state).toBe("disabling");
  // The cap: the lease ended, its exec aborted, its VM closed, said once.
  expect(await exchange).toEqual({ ok: false, output: "" });
  expect(r.vms[0]!.execs[0]!.aborted).toBe(true);
  await r.host.finishing("signer");
  expect(r.vms[0]!.closed).toBe(true);
  expect(r.lines.filter((line) => line.includes("a renewal (renewal of key k) did not finish before the plugin was turned off; if its bots get no answers, sign in again"))).toHaveLength(1);
  expect(r.state().state).toBe("disabled");
  // On again now, by the reload its finish asked for.
  expect(r.reloads()).toBe(1);
  await r.host.reconcile(ON);
  expect(r.state().state).toBe("active");
  void signin;
});

test("a VM's close ends the leases used on it (end() before close() is the contract; one that forgets holds no disable)", async () => {
  const r = rig({ leaseCap: 60_000 });
  await r.start();
  const ctx = r.seen.ctx!;
  const vm: PluginUtilityVm = await ctx.agents!.utility("fixture-signin", "renew");
  const lease = ctx.drain!.lease("renewal of key k")!;
  await vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
  await vm.close();
  await expect(vm.exec(["true"], undefined, undefined, lease)).rejects.toThrow("has ended");
  const started = Date.now();
  await r.host.reconcile(OFF);
  await r.host.finishing("signer");
  expect(Date.now() - started).toBeLessThan(2000);
});

test("Opus F4: a plugin call waiting for its sign-in VM's network (a job behind the reload) when the plugin is turned off: the reload returns at step 1, then the call is refused and the drain ends, with no in-flight deadline waited out", async () => {
  // The queue, modelled: a VM's network job runs only after the reload in progress has returned.
  let queueFree: () => void = () => {};
  let inReload = false;
  const r = rig({ inFlight: 3000, network: () => (inReload ? new Promise<void>((resolve) => { queueFree = resolve; }) : Promise.resolve()) });
  await r.start();
  const ctx = r.seen.ctx!;
  let outcome: string | undefined;
  inReload = true;
  // A call into its code (core calling it: it holds the drain open until it settles) that asks for a VM.
  void r.host.call("signer", genOf(r.host), "a call that asks for a VM", () => ctx.agents!.utility("fixture-signin", "renew").then(() => { outcome = "handed"; }, (error: Error) => { outcome = error.message; }));
  await Bun.sleep(30);
  const started = Date.now();
  await r.host.reconcile(OFF);
  // The reload never waited for the call (it could not settle until the reload was over).
  expect(Date.now() - started).toBeLessThan(500);
  inReload = false;
  queueFree();
  await waitFor(() => outcome !== undefined, 2000);
  expect(outcome).toBe("Fixture sign-in was turned off; start again once it is on");
  await r.host.finishing("signer");
  expect(Date.now() - started).toBeLessThan(2000);
  expect(r.vms).toEqual([]);
});

test("the stop: no lease after its signal; a disable under way is joined (never a second one, never a second wait), its lease ended at the stop's lease deadline with the stop's line", async () => {
  const r = rig({ leaseCap: 60_000 });
  await r.start();
  const ctx = r.seen.ctx!;
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  r.hold(new Promise<void>(() => {}));
  const lease = ctx.drain!.lease("renewal of key k")!;
  void vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
  await waitFor(() => r.vms[0]!.execs.length === 1);
  await r.host.reconcile(OFF);
  expect(r.state().state).toBe("disabling");
  // SIGTERM: leases close, the deadline is 300 ms from now.
  r.host.closeLeases(Date.now() + 300);
  const started = Date.now();
  await r.host.stopAll();
  expect(Date.now() - started).toBeLessThan(1500);
  expect(r.seen.deactivated).toBe(1);
  expect(r.lines.filter((line) => line.includes("a renewal (renewal of key k) did not finish before Household stopped; if its bots get no answers, sign in again"))).toHaveLength(1);
  expect(r.lines.filter((line) => line.includes("is off"))).toHaveLength(1);
  // And a plugin still on at the signal takes no lease once it came.
  const s = rig();
  await s.start();
  s.host.closeLeases(Date.now() + 1000);
  expect(s.seen.ctx!.drain!.lease("after the signal")).toBeUndefined();
  await s.host.stopAll();
});

test("disabling is off: from step 1 its source is no source on, its descriptions are gone (its kinds, harnesses, switches), before its finish", async () => {
  const r = rig({ leaseCap: 60_000 });
  await r.start();
  const ctx = r.seen.ctx!;
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  r.hold(new Promise<void>(() => {}));
  const lease = ctx.drain!.lease("renewal of key k")!;
  void vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
  await waitFor(() => r.vms[0]!.execs.length === 1);
  expect(r.host.described().some((each) => each.id === "signer")).toBe(true);
  await r.host.reconcile(OFF);
  expect(r.state().state).toBe("disabling");
  expect(r.host.described().some((each) => each.id === "signer")).toBe(false);
  expect(r.host.isOn("signer")).toBe(false);
  lease.end();
  await r.host.finishing("signer");
});

/** A renewal under a lease, held at its exchange (the provider never answers until the test says): its call's promise. */
async function heldRenewal(r: ReturnType<typeof rig>, gate: Promise<void> = new Promise<void>(() => {})) {
  const ctx = r.seen.ctx!;
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  r.hold(gate);
  let lease: Lease | undefined;
  const call = r.host.call("signer", genOf(r.host), "a renewal", async () => {
    lease = ctx.drain!.lease("renewal of key k")!;
    return vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
  });
  await waitFor(() => r.vms.some((each) => each.execs.length === 1));
  return { vm, call, lease: () => lease! };
}

test("a finishing run is untouchable: its late stray error is said and ignored at once (never joined, never failed), of any kind", async () => {
  const r = rig({ leaseCap: 60_000 });
  await r.start();
  const { lease } = await heldRenewal(r);
  await r.host.reconcile(OFF);
  const started = Date.now();
  expect(await r.host.strayError("signer", "late")).toBeUndefined();
  expect(Date.now() - started).toBeLessThan(100);
  expect(r.state().state).toBe("disabling");
  expect(r.lines.some((line) => line.includes("from a run of it that is not on; it stays as it is"))).toBe(true);
  lease().end();
  await r.host.finishing("signer");
  expect(r.state().state).toBe("disabled");
});

test("a finishing run is untouchable: a broken section, or one turning it on again, waits for its finish (its lease is never cut); the reload after the finish takes it up", async () => {
  const r = rig({ leaseCap: 60_000 });
  await r.start();
  const { call, lease } = await heldRenewal(r);
  await r.host.reconcile(OFF);
  // The owner turns it on again, then a hand edit breaks its section: nothing touches the run turning off.
  await r.host.reconcile(ON);
  await r.host.reconcile({ signer: { enabled: "yes" } });
  expect(r.state().state).toBe("disabling");
  expect(lease()).toBeDefined();
  expect(r.vms[0]!.closed).toBe(false);
  expect(r.vms[0]!.execs[0]!.aborted).toBeUndefined();
  lease().end();
  await call.catch(() => undefined);
  await r.host.finishing("signer");
  // The reload its finish asked for reads the section as it is now: broken, said.
  expect(r.reloads()).toBe(1);
  await r.host.reconcile({ signer: { enabled: "yes" } });
  expect(r.state().state).toBe("failed");
});

test("a finishing run is untouchable: a legacy block found as it is turned off fails it only once its finish is over, its lease never cut", async () => {
  const seen: { records?: { list(): unknown[] } } = {};
  let unreadable = false;
  const r = rig({ leaseCap: 60_000, since: "0.1.0", records: (records) => { seen.records = records; return Object.create(records, { list: { value: () => { if (unreadable) throw new Error("unreadable"); return records.list(); } } }); } });
  await r.start();
  const { call, lease } = await heldRenewal(r);
  unreadable = true; // Household can no longer tell whether an older local copy of its id is installed
  await r.host.reconcile(OFF);
  expect(r.state().state).toBe("disabling");
  expect(r.vms[0]!.execs[0]!.aborted).toBeUndefined();
  lease().end();
  await call.catch(() => undefined);
  await r.host.finishing("signer");
  expect(r.state()).toMatchObject({ state: "failed", reason: expect.stringContaining("can't start while Household can't read its local plugins' records") });
  void seen;
});

test("while its run is turning off its id may not be removed, replaced or added again; its entry is never dropped", async () => {
  const r = rig({ leaseCap: 60_000 });
  await r.start();
  const { lease } = await heldRenewal(r);
  await r.host.reconcile(OFF);
  await waitFor(() => r.state().reason?.includes("a sign-in renewal") === true);
  expect(r.host.stillTurningOff("signer")).toBe("plugin Signer is still turning off (a sign-in renewal is finishing): try again in a moment");
  const { PluginInstalls } = await import("../../src/app/plugin-installs");
  const installs = new PluginInstalls({ host: r.host, records: { get: () => ({ id: "signer" }) } as never, stateDir: tempDir() } as never);
  expect(() => installs.remove("signer")).toThrow("plugin Signer is still turning off (a sign-in renewal is finishing): try again in a moment");
  r.host.removedLocal("signer");
  expect(r.host.list().some((each) => each.id === "signer")).toBe(true);
  lease().end();
  await r.host.finishing("signer");
  expect(r.host.stillTurningOff("signer")).toBeUndefined();
});

test("lease scope: the call's that took it alone, bound to the renewal VM it is first used on (never a sign-in VM, never moved); after step 1 an unleased VM takes no command and other code gets nothing from it", async () => {
  const r = rig({ leaseCap: 60_000 });
  await r.start();
  const ctx = r.seen.ctx!;
  // (Two places per source: a sign-in VM and the renewal VM.)
  const signin = await ctx.agents!.utility("fixture-signin", "signin");
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  r.hold(new Promise<void>(() => {}));
  let lease!: Lease;
  const refusals: string[] = [];
  const call = r.host.call("signer", genOf(r.host), "a renewal", async () => {
    lease = ctx.drain!.lease("renewal of key k")!;
    // Never on a sign-in VM.
    await signin.exec(["true"], undefined, undefined, lease).catch((error: Error) => refusals.push(error.message));
    const ran = vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
    // Bound to its first VM: refused on another.
    await signin.exec(["true"], undefined, undefined, lease).catch((error: Error) => refusals.push(error.message));
    return ran;
  });
  await waitFor(() => refusals.length === 2);
  expect(refusals).toEqual(["plugin Signer: a renewal's lease is for a renewal VM", "plugin Signer: a renewal's lease is for the sign-in VM it was first used on"]);
  // Another call may not use it, nor run a command on its VM.
  await expect(r.host.call("signer", genOf(r.host), "other code", () => vm.exec(["true"], undefined, undefined, lease))).rejects.toThrow("for the code of the call that took it");
  await expect(r.host.call("signer", genOf(r.host), "other code", () => vm.exec(["cat", "store"]))).rejects.toThrow("under another call's renewal");
  await r.host.reconcile(OFF);
  // After step 1: the sign-in VM is closed (step 4, whatever lease is open) and takes no command; code other than the
  // renewal's gets nothing (its kv refused).
  await waitFor(() => r.vms[0]!.closed);
  await expect(signin.exec(["true"])).rejects.toThrow("turned off");
  expect(() => ctx.kv!.set("p.signer.other", "x")).toThrow("turned off");
  lease.end();
  await call.catch(() => undefined);
  await r.host.finishing("signer");
});

test("lease scope after step 1: the renewal's own code may not start a network request (no fall-through to a pending call's drain)", async () => {
  const r = rig({ leaseCap: 60_000, outbound: true });
  await r.start();
  const ctx = r.seen.ctx!;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let fetched: string | undefined;
  const call = r.host.call("signer", genOf(r.host), "a renewal", async () => {
    const lease = ctx.drain!.lease("renewal of key k")!;
    await held;
    // Still pending (its call has not settled) and under its lease: no new request all the same.
    fetched = await ctx.net!.fetch!("https://api.fixture-provider.com/token").then(() => "fetched", (error: Error) => error.message);
    ctx.kv!.set("p.signer.tokens.k", "stored");
    lease.end();
  });
  await Bun.sleep(20);
  await r.host.reconcile(OFF);
  release();
  await call;
  expect(fetched).toBe("plugin Signer is turned off");
  expect(r.store.get("p.signer.tokens.k")).toBe("stored");
  await r.host.finishing("signer");
});

test("cleanup can't be skipped: a log that throws at the cap still ends the lease, lets the run go and asks for the reload", async () => {
  const r = rig({ leaseCap: 300, throwingWarn: true });
  await r.start();
  const { call } = await heldRenewal(r);
  await r.host.reconcile(OFF);
  await r.host.finishing("signer");
  expect(await call).toEqual({ ok: false, output: "" });
  expect(r.state().state).toBe("disabled");
  expect(r.reloads()).toBe(1);
  expect(r.seen.deactivated).toBe(1);
});

test("the signal's lease deadline ends open leases on its own, whatever the stop is doing (no stopAll needed), and shuts the gate", async () => {
  const r = rig({ leaseCap: 60_000 });
  await r.start();
  const { call } = await heldRenewal(r);
  r.host.closeLeases(Date.now() + 200);
  expect(r.seen.ctx!.drain!.lease("after the signal")).toBeUndefined();
  expect(await call).toEqual({ ok: false, output: "" });
  expect(r.lines.filter((line) => line.includes("did not finish before Household stopped"))).toHaveLength(1);
  await r.host.stopAll();
});

test("at a stop a claimed change's execute drains no further than the stop's drain cut", async () => {
  const r = rig({ inFlight: 100 });
  await r.start();
  // An execute in flight (its drain is 30 s), with a lease open beside it.
  const gen = genOf(r.host);
  void r.host.call("signer", gen, "an execute", () => new Promise(() => {}), { drainMs: 30_000 });
  r.host.closeLeases(Date.now() + 100, Date.now() + 400);
  const started = Date.now();
  await r.host.stopAll();
  expect(Date.now() - started).toBeLessThan(2000);
});

test("step 4 runs again as leases end: an idle VM kept while a lease not yet used was open closes once that lease ends, the leased one kept", async () => {
  const r = rig({ leaseCap: 60_000 });
  await r.start();
  const ctx = r.seen.ctx!;
  const idle = await ctx.agents!.utility("fixture-signin", "renew");
  const { lease } = await heldRenewal(r);
  // A second lease, not used on any VM yet: every VM is kept at step 4 (it may be about to be).
  const unused = ctx.drain!.lease("renewal of key j")!;
  await r.host.reconcile(OFF);
  await Bun.sleep(300);
  // The idle renewal VM kept while the unused lease may bind to it.
  const idleVm = r.vms[0]!;
  expect(idleVm.closed).toBe(false);
  unused.end();
  await waitFor(() => idleVm.closed, 2000);
  expect(r.vms[1]!.closed).toBe(false);
  lease().end();
  await r.host.finishing("signer");
  void idle;
});

test("a lease's label is redacted whole before it is clipped: a marked value in it never shows in part", async () => {
  const secret = "sk-fixture-0123456789abcdefghijklmnopqrstuvwxyz0123456789abcdefghij";
  const r = rig({ leaseCap: 300, redact: (text) => text.replaceAll(secret, "[redacted]") });
  await r.start();
  const ctx = r.seen.ctx!;
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  r.hold(new Promise<void>(() => {}));
  const lease = ctx.drain!.lease(`key ${secret}`)!;
  void vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
  await waitFor(() => r.vms[0]!.execs.length === 1);
  await r.host.reconcile(OFF);
  await r.host.finishing("signer");
  const line = r.lines.find((each) => each.includes("did not finish before the plugin was turned off"))!;
  expect(line).toContain("a renewal (key [redacted])");
  expect(line).not.toContain(secret.slice(0, 12));
});

test("a stale error is judged against the run it came from: one pinned to an earlier run, or arriving while none is on, is said and dropped (any kind)", async () => {
  const r = rig({ leaseCap: 60_000 });
  await r.start();
  const before = r.host.liveRun("signer")!;
  expect(before).toBeDefined();
  await r.host.reconcile(OFF);
  await r.host.finishing("signer");
  // Off now (not turning off): an error attributed to it changes nothing.
  expect(await r.host.strayError("signer", "late")).toBeUndefined();
  expect(r.state().state).toBe("disabled");
  await r.host.reconcile(ON);
  expect(r.state().state).toBe("active");
  // An error pinned to the earlier run, handled once the new one is on: dropped; one of the live run counts.
  expect(await r.host.strayError("signer", "old", before)).toBeUndefined();
  expect(r.state().state).toBe("active");
  // (A key source's stray error only degrades it, as a harness's: p6-design.md §2.10.)
  expect(await r.host.strayError("signer", "now", r.host.liveRun("signer"))).toBe("degraded");
});

test("the turn-off's latest wish wins during a finish, both ways: off, on, off ends wanted off (as the list says); a broken section keeps the wish before it", async () => {
  const r = rig({ leaseCap: 60_000 });
  await r.start();
  const { lease } = await heldRenewal(r);
  await r.host.reconcile(OFF);
  await r.host.reconcile(ON);
  expect(r.state().enabled).toBe(true);
  await r.host.reconcile(OFF);
  expect(r.state()).toMatchObject({ state: "disabling", enabled: false });
  lease().end();
  await r.host.finishing("signer");
  await r.host.reconcile(OFF);
  expect(r.state()).toMatchObject({ state: "disabled", enabled: false });
});

test("lease rules before the live-generation shortcut: its holder never reaches the network, on or not", async () => {
  const r = rig({ leaseCap: 60_000, outbound: true });
  await r.start();
  const ctx = r.seen.ctx!;
  const outcome = await r.host.call("signer", genOf(r.host), "a renewal", async () => {
    const lease = ctx.drain!.lease("renewal of key k")!;
    const fetched = await ctx.net!.fetch!("https://api.fixture-provider.com/token").then(() => "fetched", (error: Error) => error.message);
    lease.end();
    return fetched;
  });
  expect(outcome).toBe("plugin Signer is turned off");
});

test("a lease's absolute deadline is checked by the clock at admission and right before dispatch, whatever the timers did: past it, refused and said once", async () => {
  let clock = Date.now();
  const r = rig({ leaseCap: 60_000, now: () => clock });
  await r.start();
  const ctx = r.seen.ctx!;
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  let refused: string | undefined;
  await r.host.call("signer", genOf(r.host), "a renewal", async () => {
    const lease = ctx.drain!.lease("renewal of key k")!;
    await vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
    // The stop's deadline passes with its timer not run yet (the loop blocked): the clock decides.
    r.host.closeLeases(clock + 50_000);
    clock += 60_000;
    refused = await vm.exec(["cat", "store"], undefined, undefined, lease).then(() => "ran", (error: Error) => error.message);
  });
  expect(refused).toBe("plugin Signer: that renewal's lease has ended");
  expect(r.lines.filter((line) => line.includes("did not finish before Household stopped"))).toHaveLength(1);
  expect(r.vms[0]!.execs.length).toBe(1);
  await r.host.stopAll();
});

test("step 4 runs again when the last unbound lease binds: an idle renewal VM it no longer may bind to closes", async () => {
  const r = rig({ leaseCap: 60_000 });
  await r.start();
  const ctx = r.seen.ctx!;
  const idle = await ctx.agents!.utility("fixture-signin", "renew");
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  let bind!: () => void;
  const later = new Promise<void>((resolve) => { bind = resolve; });
  let lease!: Lease;
  const call = r.host.call("signer", genOf(r.host), "a renewal", async () => {
    lease = ctx.drain!.lease("renewal of key k")!;
    await later;
    return vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
  });
  await Bun.sleep(20);
  await r.host.reconcile(OFF);
  await Bun.sleep(300);
  // Unbound: both renewal VMs kept.
  expect([r.vms[0]!.closed, r.vms[1]!.closed]).toEqual([false, false]);
  bind();
  await waitFor(() => r.vms[0]!.closed, 2000);
  expect(r.vms[1]!.closed).toBe(false);
  await call;
  lease.end();
  await r.host.finishing("signer");
  void idle;
});

test("a read-back on a leased VM carries that lease's guard and signal while the plugin is on too", async () => {
  const r = rig({ leaseCap: 60_000 });
  await r.start();
  const ctx = r.seen.ctx!;
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  await r.host.call("signer", genOf(r.host), "a renewal", async () => {
    const lease = ctx.drain!.lease("renewal of key k")!;
    await vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
    await vm.exec(["cat", "store"]);
    lease.end();
  });
  expect(r.vms[0]!.execs.map(({ signal }) => signal !== undefined)).toEqual([true, true]);
  await r.host.stopAll();
});

test("a sign-in VM closes at step 4 even while a lease not used yet is open; the renewal VM it may bind to is kept", async () => {
  const r = rig({ leaseCap: 60_000 });
  await r.start();
  const ctx = r.seen.ctx!;
  const signin = await ctx.agents!.utility("fixture-signin", "signin");
  const renewal = await ctx.agents!.utility("fixture-signin", "renew");
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const call = r.host.call("signer", genOf(r.host), "a renewal", async () => {
    const lease = ctx.drain!.lease("renewal of key k")!;
    await held;
    lease.end();
  });
  await Bun.sleep(20);
  await r.host.reconcile(OFF);
  await waitFor(() => r.vms[0]!.closed, 2000);
  expect(r.vms[1]!.closed).toBe(false);
  release();
  await call;
  await r.host.finishing("signer");
  void signin;
  void renewal;
});

test("one VM, one lease: a VM another call's lease is bound to refuses a command under a second lease (no binding moves to it)", async () => {
  const r = rig({ leaseCap: 60_000 });
  await r.start();
  const ctx = r.seen.ctx!;
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  const a = await r.host.call("signer", genOf(r.host), "renewal A", async () => {
    const lease = ctx.drain!.lease("renewal of key a")!;
    await vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
    return lease;
  });
  const refused = await r.host.call("signer", genOf(r.host), "renewal B", async () => {
    const lease = ctx.drain!.lease("renewal of key b")!;
    return vm.exec(["sh", "-c", "renew"], "token", 30_000, lease).then(() => "ran", (error: Error) => error.message).finally(() => lease.end());
  });
  expect(refused).toBe("plugin Signer: this sign-in VM is under another renewal's lease");
  expect(r.vms[0]!.execs.length).toBe(1);
  a.end();
  await r.host.stopAll();
});

test("a lease ended at its deadline retires the VM it was used on: a read-back after that runs nothing", async () => {
  const r = rig({ leaseCap: 60_000 });
  await r.start();
  const ctx = r.seen.ctx!;
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  let release!: () => void;
  const later = new Promise<void>((resolve) => { release = resolve; });
  const call = r.host.call("signer", genOf(r.host), "a renewal", async () => {
    const lease = ctx.drain!.lease("renewal of key k")!;
    await vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
    await later;
    return vm.exec(["cat", "store"]);
  });
  await waitFor(() => r.vms[0]!.execs.length === 1);
  r.host.closeLeases(Date.now() + 100);
  await waitFor(() => r.vms[0]!.closed, 2000);
  release();
  expect(await call).toEqual({ ok: false, output: "" });
  expect(r.vms[0]!.execs.length).toBe(1);
  await r.host.stopAll();
});

test("a disable's lease cap counts from step 1: during the drain before the lease wait, a command past the cap is refused, said once", async () => {
  const r = rig({ leaseCap: 300, inFlight: 3000 });
  await r.start();
  const ctx = r.seen.ctx!;
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  let release!: () => void;
  const later = new Promise<void>((resolve) => { release = resolve; });
  // The renewal is a pending call: the finish drains it (up to 3 s) before the lease wait.
  const call = r.host.call("signer", genOf(r.host), "a renewal", async () => {
    const lease = ctx.drain!.lease("renewal of key k")!;
    await later;
    return vm.exec(["sh", "-c", "renew"], "token", 30_000, lease).then(() => "ran", (error: Error) => error.message);
  });
  await Bun.sleep(20);
  await r.host.reconcile(OFF);
  await Bun.sleep(400);
  release();
  expect(await call).toBe("plugin Signer: that renewal's lease has ended");
  expect(r.vms[0]!.execs.length).toBe(0);
  expect(r.lines.filter((line) => line.includes("did not finish before the plugin was turned off"))).toHaveLength(1);
  await r.host.finishing("signer");
});

test("a plugin that exports only describe has a run: its errors are judged (counted against it), pinned to that run", async () => {
  const stateDir = tempDir();
  const store = new SqliteStore(":memory:");
  const bundled: BundledPlugin = { manifest: { name: "household-plugin-plain", version: "1.0.0", type: "module", private: true, household: { id: "plain", label: "Plain", description: "Describes only.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true, grants: [] } }, load: async () => ({ describe: () => ({}) }) };
  const host = new PluginHost({
    stateDir, version: "0.23.0", bundled: [bundled], records: store.plugins,
    log: { info: () => {}, warn: () => {}, error: () => {} }, redact: (text) => text,
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [], credentialSources: [] }), houses: () => [], ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: async () => ({}),
  });
  host.discover();
  await host.prepare({});
  await host.activateAll();
  expect(host.list().find((each) => each.id === "plain")!.state).toBe("active");
  const run = host.liveRun("plain");
  expect(run).toBeDefined();
  expect(await host.strayError("plain", "now", run)).toBe("failed");
});

/** The signer's stray errors until its breaker trips (p6-design.md §2.10): degraded four times, then failed. */
async function tripBreaker(r: ReturnType<typeof rig>): Promise<number> {
  const run = r.host.liveRun("signer")!;
  for (let at = 0; at < 4; at++) expect(await r.host.strayError("signer", `r${at}`, run)).toBe("degraded");
  expect(r.state().state).toBe("degraded");
  const started = Date.now();
  expect(await r.host.strayError("signer", "r4", run)).toBe("failed");
  return Date.now() - started;
}

test("N3: the breaker trips mid-renewal: the failure returns at its step 1, the lease is waited for outside the queue (a reload applies meanwhile), the rotated tokens land, then the run finishes; nothing new starts", async () => {
  const r = rig({ inFlight: 100 });
  await r.start();
  const ctx = r.seen.ctx!;
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  let polled = 0;
  const renewal = r.host.call("signer", genOf(r.host), "a renewal", async () => {
    const lease = ctx.drain!.lease("renewal of key k")!;
    expect((await vm.exec(["sh", "-c", "renew"], "token", 30_000, lease)).ok).toBe(true);
    // The provider has rotated; the write is delayed (longer than any drain): only its lease keeps it alive.
    for (; polled < 8; polled++) await ctx.timers.sleep(50);
    expect((await vm.exec(["cat", "store"])).ok).toBe(true);
    ctx.kv!.set("p.signer.tokens.k", "rotated");
    lease.end();
  });
  await waitFor(() => r.vms[0]!.execs.length === 1);
  // A stray error only degrades a key source; the fifth within ten minutes fails it, returning at once (its step 1).
  expect(await tripBreaker(r)).toBeLessThan(150);
  expect(r.state().state).toBe("failed");
  expect(r.state().reason).toMatch(/^5 errors nothing handled came from its code within 10 minutes/);
  // Its values were told it failed (held, never dropped as at a turn-off).
  expect(r.ended).toEqual(["signer:failed"]);
  // No renewal starts and no VM boots any more; what its lease keeps alive goes on.
  expect(ctx.drain!.lease("another renewal")).toBeUndefined();
  await expect(ctx.agents!.utility("fixture-signin", "renew")).rejects.toThrow();
  // A reload meanwhile (a bot edited) is never held up by the wait.
  const reloading = Date.now();
  await r.host.reconcile(ON);
  expect(Date.now() - reloading).toBeLessThan(150);
  // A failure is never a second one: a later error of that run is said and dropped, the renewal goes on.
  expect(await r.host.strayError("signer", "r5")).toBeUndefined();
  expect(r.seen.deactivated).toBe(0);
  await renewal;
  await r.host.finishing("signer");
  expect(polled).toBe(8);
  expect(r.store.get("p.signer.tokens.k")).toBe("rotated");
  // Then the run finished: deactivated, its VM closed, still failed with why, and a reload asked for.
  expect(r.seen.deactivated).toBe(1);
  expect(r.vms[0]!.closed).toBe(true);
  expect(r.state().state).toBe("failed");
  expect(r.reloads()).toBe(1);
  expect(r.lines.some((line) => line.includes("not working: a sign-in renewal is finishing"))).toBe(true);
});

test("N3: a failure's lease wait is capped as a turn-off's: a renewal that never ends is ended at the cap, said with the failure's words, and the run finishes", async () => {
  const r = rig({ leaseCap: 400 });
  await r.start();
  const { call, lease } = await heldRenewal(r);
  await tripBreaker(r);
  expect(r.state().reason).toMatch(/a sign-in renewal is finishing \(\d+ s\)$/);
  await r.host.finishing("signer");
  expect(lease()).toBeDefined();
  expect(await call).toEqual({ ok: false, output: "" });
  expect(r.lines.filter((line) => line.includes("a renewal (renewal of key k) did not finish before the plugin stopped working; if its bots get no answers, sign in again"))).toHaveLength(1);
  expect(r.state().state).toBe("failed");
});

test("N3: a failed key source turned off during its lease wait: its values go at once, it shows turning off, and it is off once the finish is over; off then on again tries it again", async () => {
  const r = rig();
  await r.start();
  const { lease } = await heldRenewal(r);
  await tripBreaker(r);
  await r.host.reconcile(OFF);
  // Dropped now (told off), never waiting for the run's finish.
  expect(r.ended).toEqual(["signer:failed", "signer:off"]);
  expect(r.state()).toMatchObject({ state: "disabling", enabled: false });
  expect(r.state().reason).toMatch(/^turning off: a sign-in renewal is finishing/);
  lease().end();
  await r.host.finishing("signer");
  expect(r.state()).toMatchObject({ state: "disabled", enabled: false });
  expect(r.state().reason).toBeUndefined();

  const again = rig();
  await again.start();
  const held = await heldRenewal(again);
  await tripBreaker(again);
  await again.host.reconcile(OFF);
  await again.host.reconcile(ON);
  held.lease().end();
  await again.host.finishing("signer");
  // Off then on while it finished: off at its end, then the reload it asks for turns it on.
  expect(again.reloads()).toBe(1);
  await again.host.reconcile(ON);
  expect(again.state().state).toBe("active");
});

test("N3: a failure while a lease is open, from any path (a section of its own that breaks), waits for it the same; with none open it finishes at once", async () => {
  const r = rig();
  await r.start();
  const { lease } = await heldRenewal(r);
  const started = Date.now();
  await r.host.reconcile({ signer: { enabled: "maybe" } });
  expect(Date.now() - started).toBeLessThan(150);
  expect(r.state().state).toBe("failed");
  expect(r.seen.deactivated).toBe(0);
  lease().end();
  await r.host.finishing("signer");
  expect(r.seen.deactivated).toBe(1);
  // The host's failure itself, reached directly with a lease open (no disable before it): the same wait.
  const direct = rig();
  await direct.start();
  const held = await heldRenewal(direct);
  const inner = direct.host as unknown as { entries: Map<string, unknown>; fail(entry: unknown, reason: string): void };
  inner.fail(inner.entries.get("signer"), "a failure no disable came before");
  expect(direct.state().state).toBe("failed");
  expect(direct.ended).toEqual(["signer:failed"]);
  expect(direct.seen.deactivated).toBe(0);
  // Its renewal goes on: never aborted, its VM open.
  await Bun.sleep(50);
  expect([direct.vms[0]!.execs[0]!.aborted, direct.vms[0]!.closed]).toEqual([undefined, false]);
  held.lease().end();
  await direct.host.finishing("signer");
  expect(direct.seen.deactivated).toBe(1);
  // No lease open: the failure's finish is over by the time it is waited for.
  const none = rig();
  await none.start();
  await tripBreaker(none);
  await none.host.finishing("signer");
  expect(none.seen.deactivated).toBe(1);
  // Failed and over, then turned off: its values go then (told off), and it is off.
  await none.host.reconcile(OFF);
  expect(none.ended).toEqual(["signer:failed", "signer:off"]);
  expect(none.state()).toMatchObject({ state: "disabled", enabled: false });
});

test("the plugins' key sources: one per source with sign-in VMs, known by its plugin, on while its run is, told what to keep through its code", async () => {
  const r = rig();
  await r.start();
  const [source, ...rest] = r.host.keySources();
  expect(rest).toEqual([]);
  expect([source!.id, source!.plugin, source!.active?.()]).toEqual(["fixture-signin", { id: "signer", label: "Signer" }, true]);
  // Its keep reaches the plugin's contribution (a fixture keeping nothing) under its run.
  expect(await source!.keep(1, [], { publish: () => {}, withdraw: () => {}, renewing: () => {}, ended: () => {}, committed: Promise.resolve(true), reloaded: Promise.resolve(true) }, { keys: [], log: () => {}, mayRenew: () => true })).toBeUndefined();
  await r.host.reconcile(OFF);
  expect(source!.active?.()).toBe(false);
  await r.host.finishing("signer");
  expect(r.host.keySources().map((each) => each.active?.())).toEqual([false]);
});

test("N3: the owner tries a failed key source again while its lease is waited for: said as turning on once its previous run has finished, then on by the reload that finish asks for", async () => {
  const r = rig();
  await r.start();
  const { lease } = await heldRenewal(r);
  await tripBreaker(r);
  r.host.retry("signer");
  await r.host.reconcile(ON);
  // Still its old run finishing: never two runs at once; said as turning on once it has.
  expect(r.state().state).toBe("disabling");
  expect(r.state().reason).toMatch(/^turning on once its previous run has finished \(a sign-in renewal is finishing, \d+ s\)$/);
  expect(r.state().finishing).toBe(true);
  expect(r.seen.deactivated).toBe(0);
  lease().end();
  await r.host.finishing("signer");
  expect(r.reloads()).toBe(1);
  await r.host.reconcile(ON);
  expect(r.state().state).toBe("active");
  expect(r.seen.deactivated).toBe(1);
});

test("N3: a failure refuses every other call of the run at once (no drain, no refresh window); only the leased renewal's own code goes on, and not once its lease has ended", async () => {
  const r = rig({ inFlight: 5000, refreshWindow: 60_000 });
  await r.start();
  const ctx = r.seen.ctx!;
  const { lease } = await heldRenewal(r);
  // Another call of the run, parked across the failure.
  let release!: () => void;
  const parked = new Promise<void>((resolve) => { release = resolve; });
  const other = r.host.call("signer", genOf(r.host), "another call", async () => {
    await parked;
    const said: string[] = [];
    try { ctx.kv!.set("p.signer.other", "late"); said.push("kv"); } catch { said.push("kv refused"); }
    try { await ctx.timers.sleep(1); said.push("sleep"); } catch { said.push("sleep refused"); }
    return said;
  });
  await tripBreaker(r);
  release();
  expect(await other).toEqual(["kv refused", "sleep refused"]);
  expect(r.store.get("p.signer.other")).toBeUndefined();
  lease().end();
  await r.host.finishing("signer");
});

test("N3: after a key source's failure its id waits out the refresh window before it runs again (its renewal wrote until its lease ended)", async () => {
  const r = rig({ refreshWindow: 400 });
  await r.start();
  const { lease } = await heldRenewal(r);
  await tripBreaker(r);
  lease().end();
  await r.host.finishing("signer");
  r.host.retry("signer");
  await r.host.reconcile(ON);
  expect(r.state().state).not.toBe("active");
  await Bun.sleep(500);
  await r.host.reconcile(ON);
  expect(r.state().state).toBe("active");
});

test("N3: an explicit off during the wait drops the held values at once, whatever was wanted before (a broken section that failed it)", async () => {
  const r = rig();
  await r.start();
  const { lease } = await heldRenewal(r);
  await r.host.reconcile({ signer: { enabled: "maybe" } });
  expect(r.ended).toEqual(["signer:failed"]);
  await r.host.reconcile(OFF);
  expect(r.ended).toEqual(["signer:failed", "signer:off"]);
  lease().end();
  await r.host.finishing("signer");
  expect(r.state()).toMatchObject({ state: "disabled", enabled: false });
});

test("N3: what a failed key source's run says to its keys counts only from its leased renewal's code: a stale continuation's publication goes nowhere", async () => {
  const r = rig();
  await r.start();
  const [source] = r.host.keySources();
  const told: string[] = [];
  const out = { publish: (_ref: unknown, value: string) => { told.push(value); }, withdraw: () => { told.push("withdrawn"); }, renewing: () => {}, ended: () => {}, committed: Promise.resolve(true), reloaded: Promise.resolve(true) };
  // The plugin keeps the out it was given (its keep), as a source does.
  await source!.keep(1, [], out, { keys: [], log: () => {}, mayRenew: () => true });
  const kept = r.seen.out;
  const ref = { target: "key" as const, key: "k", account: "" };
  kept!.publish(ref, "while on");
  const ctx = r.seen.ctx!;
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  let open!: () => void;
  r.hold(new Promise<void>((resolve) => { open = resolve; }));
  const renewal = r.host.call("signer", genOf(r.host), "a renewal", async () => {
    const lease = ctx.drain!.lease("renewal of key k")!;
    await vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
    // Its own code, its lease still open: counts.
    kept!.publish(ref, "from the lease");
    lease.end();
  });
  await waitFor(() => r.vms[0]!.execs.length === 1);
  await tripBreaker(r);
  // A continuation outside the lease (a stale timer): nothing.
  kept!.publish(ref, "stale");
  kept!.withdraw(ref);
  expect(told).toEqual(["while on"]);
  open();
  await renewal;
  await r.host.finishing("signer");
  expect(told).toEqual(["while on", "from the lease"]);
});

/** A plain plugin (no key source): its deactivate waits for `gate.wait`. */
function plain(gate: { wait?: Promise<void> }, seen: { deactivated: number }): BundledPlugin {
  const plugin: HouseholdPlugin = { describe: () => ({}), activate: () => ({}), deactivate: async () => { await gate.wait; seen.deactivated++; } };
  return { manifest: { name: "household-plugin-plain", version: "1.0.0", type: "module", private: true, household: { id: "plain", label: "Plain", description: "A plain fixture.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true, grants: ["storage"], provides: {} } }, load: async () => plugin };
}

test("any other plugin's failure is turning off until its finish is over (never failed before it); the owner trying it again meanwhile turns it on after, never as if turned off", async () => {
  let open!: () => void;
  const gate = { wait: new Promise<void>((resolve) => { open = resolve; }) };
  const seen = { deactivated: 0 };
  const r = rig({ bundled: [plain(gate, seen)] });
  await r.start();
  const shown = () => r.host.list().find((each) => each.id === "plain")!;
  const failing = r.host.strayError("plain", "r0", r.host.liveRun("plain"));
  await waitFor(() => shown().state === "disabling");
  r.host.retry("plain");
  expect(shown()).toMatchObject({ state: "disabling", reason: "turning on once its previous run has finished" });
  open();
  expect(await failing).toBe("failed");
  expect(seen.deactivated).toBe(1);
  // Off now, a reload asked for, which turns it on.
  expect(shown().state).toBe("disabled");
  expect(r.reloads()).toBe(1);
  await r.host.reconcile({ ...ON, plain: { enabled: true } });
  expect(shown().state).toBe("active");
  // Not tried again: failed once its finish is over, as before.
  const again = r.host.strayError("plain", "r1", r.host.liveRun("plain"));
  expect(await again).toBe("failed");
  expect(shown().state).toBe("failed");
});

test("N3: an explicit off after a retry within its window (shown off, not running) still withdraws the held values, once", async () => {
  const r = rig({ refreshWindow: 400 });
  await r.start();
  const { lease } = await heldRenewal(r);
  await tripBreaker(r);
  lease().end();
  await r.host.finishing("signer");
  expect(r.ended).toEqual(["signer:failed"]);
  r.host.retry("signer");
  await r.host.reconcile(ON);
  expect(r.state().state).toBe("disabled"); // waiting for its window
  await r.host.reconcile(OFF);
  expect(r.ended).toEqual(["signer:failed", "signer:off"]);
  await r.host.reconcile(OFF);
  expect(r.ended).toEqual(["signer:failed", "signer:off"]);
});

test("N3: a broken section fixed while the failure's window is open turns it on once the window closes", async () => {
  const r = rig({ refreshWindow: 300 });
  await r.start();
  const { lease } = await heldRenewal(r);
  await r.host.reconcile({ signer: { enabled: "maybe" } });
  lease().end();
  await r.host.finishing("signer");
  expect(r.state().state).toBe("failed");
  // Fixed within the window: kept for its end.
  await r.host.reconcile(ON);
  expect(r.state().state).not.toBe("active");
  await Bun.sleep(400);
  await r.host.reconcile(ON);
  expect(r.state().state).toBe("active");
});

for (const write of ["kv", "out"] as const) {
  test(`N3: past its absolute lease deadline, a failed run's renewal can write nothing (${write === "kv" ? "its kv" : "its source's out"}), whatever the wait's timers have done yet`, async () => {
    let clock = Date.now();
    const r = rig({ leaseCap: 1000, now: () => clock });
    await r.start();
    const ctx = r.seen.ctx!;
    const [source] = r.host.keySources();
    const told: string[] = [];
    await source!.keep(1, [], { publish: (_ref, value) => { told.push(value); }, withdraw: () => {}, renewing: () => {}, ended: () => {}, committed: Promise.resolve(true), reloaded: Promise.resolve(true) }, { keys: [], log: () => {}, mayRenew: () => true });
    const out = r.seen.out!;
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const wrote: string[] = [];
    const renewal = r.host.call("signer", genOf(r.host), "a renewal", async () => {
      ctx.drain!.lease("renewal of key k");
      await gate;
      if (write === "kv") { try { ctx.kv!.set("p.signer.late", "x"); wrote.push("kv"); } catch { wrote.push("kv refused"); } }
      else out.publish({ target: "key", key: "k", account: "" }, "late");
    });
    await Bun.sleep(10);
    await tripBreaker(r);
    clock += 2000;
    resume();
    await renewal;
    if (write === "kv") expect([wrote, r.store.get("p.signer.late")]).toEqual([["kv refused"], undefined]);
    else expect(told).toEqual([]);
    await r.host.finishing("signer");
  });
}

test("a retry asked while a broken section's failure was seen through is no retry of a later failure: that one stays failed", async () => {
  let open!: () => void;
  const gate = { wait: new Promise<void>((resolve) => { open = resolve; }) };
  const seen = { deactivated: 0 };
  const r = rig({ bundled: [plain(gate, seen)] });
  await r.start();
  const shown = () => r.host.list().find((each) => each.id === "plain")!;
  const broken = r.host.reconcile({ ...ON, plain: { enabled: "maybe" } });
  await waitFor(() => shown().state === "disabling");
  r.host.retry("plain");
  open();
  await broken;
  expect(shown().state).toBe("failed");
  await r.host.reconcile({ ...ON, plain: { enabled: true } });
  expect(shown().state).toBe("active");
  const reloads = r.reloads();
  expect(await r.host.strayError("plain", "later", r.host.liveRun("plain"))).toBe("failed");
  expect(shown().state).toBe("failed");
  expect(r.reloads()).toBe(reloads);
});
