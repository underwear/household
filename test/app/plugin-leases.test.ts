import { expect, test } from "bun:test";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook } from "../../src/app/plugin-host";
import type { BundledPlugin } from "../../src/app/plugins";
import { QueueJobs } from "../../src/app/queue-jobs";
import { UtilityVms } from "../../src/app/utility-vms";
import { SqliteStore } from "../../src/infra/sqlite-store";
import type { HouseholdPlugin, Lease, PluginContext, PluginUtilityVm } from "../../src/plugin-api";
import { tempDir, waitFor } from "../helpers";

/*
 * Leases and the disable outside the reload queue (p6-design.md §4.7, H1a, H1b), in the plugin host: a renewal takes a
 * lease right before its refresh token goes in; a disable's step 1 returns in the reload, its finish waits for the lease
 * outside it (what the renewal needs stays alive meanwhile: its VM, exec on it, sleeps, kv writes), at most the lease
 * cap; no lease after step 1 or the stop's signal; a stop joins a disable under way and never waits twice.
 */

const UTILITY = { image: { harness: "claude-code-tmux" }, home: "/home/agent", hosts: ["login.fixture-provider.com"] };

interface Signer { ctx?: PluginContext; deactivated: number; order: string[] }

function signer(seen: Signer, options: { since?: string; outbound?: boolean } = {}): BundledPlugin {
  const plugin: HouseholdPlugin = {
    describe: () => ({ credentialSources: [{ id: "fixture-signin", label: "Fixture sign-in", target: "key", connect: [] }] }),
    activate: (ctx) => { seen.ctx = ctx; return { credentialSources: [{ id: "fixture-signin", flows: {}, accounts: () => [], keep: () => {} }] }; },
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

function rig(options: { leaseCap?: number; inFlight?: number; network?: () => Promise<void>; since?: string; outbound?: boolean; throwingWarn?: boolean; records?: (records: SqliteStore["plugins"]) => SqliteStore["plugins"]; redact?: (text: string) => string } = {}) {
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
  const host = new PluginHost({
    stateDir, version: "0.23.0", bundled: [signer(seen, { ...(options.since ? { since: options.since } : {}), ...(options.outbound ? { outbound: true } : {}) })], records: options.records ? options.records(store.plugins) : store.plugins, kv: store,
    log: { info: (line) => lines.push(line), warn: (line) => { lines.push(line); if (options.throwingWarn) throw new Error("the log can't be written"); }, error: (line) => lines.push(line) }, redact: options.redact ?? ((text) => text),
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [], credentialSources: [] }), houses: () => [], ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: async () => ({}),
    timeouts: { describe: 500, activate: 500, deactivate: 500, inFlight: options.inFlight ?? 200, refreshWindow: 0, leaseCap: options.leaseCap ?? 60_000 },
    credentialSources: { register: () => {}, ended: () => {} },
    utilityVms: utility,
    disabled: () => { reloads++; },
  });
  const start = async () => { host.discover(); await host.prepare({}); await host.activateAll(); };
  const state = () => host.list().find((each) => each.id === "signer")!;
  return { host, seen, vms, lines, store, start, state, reloads: () => reloads, hold: (until: Promise<void>) => { gate = until; } };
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
  expect(r.lines.some((line) => line.includes("from a run of it that is turning off; it stays as it is"))).toBe(true);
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

test("lease scope after step 1: bound to the VM it was first used on (never moved), an unleased VM takes no command, and code other than the renewal's gets nothing from it", async () => {
  const r = rig({ leaseCap: 60_000 });
  await r.start();
  const ctx = r.seen.ctx!;
  const other = await ctx.agents!.utility("fixture-signin", "renew");
  const { vm, lease } = await heldRenewal(r);
  // Bound to the first VM: refused on another.
  await expect(other.exec(["true"], undefined, undefined, lease())).rejects.toThrow("for the sign-in VM it was first used on");
  await r.host.reconcile(OFF);
  // After step 1: the unleased VM takes no command; the leased one only for the renewal's own code.
  await expect(other.exec(["true"])).rejects.toThrow("turned off");
  await expect(vm.exec(["cat", "store"])).rejects.toThrow("turned off");
  // Code of the generation that is not the renewal's: nothing from the lease (its kv and storage refused).
  expect(() => ctx.kv!.set("p.signer.other", "x")).toThrow("turned off");
  lease().end();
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
  const idle = await ctx.agents!.utility("fixture-signin", "signin");
  const { lease } = await heldRenewal(r);
  // A second lease, not used on any VM yet: every VM is kept at step 4 (it may be about to be).
  const unused = ctx.drain!.lease("renewal of key j")!;
  await r.host.reconcile(OFF);
  await Bun.sleep(300);
  const idleVm = r.vms.find((each) => each.execs.length === 0)!;
  expect(idleVm.closed).toBe(false);
  unused.end();
  await waitFor(() => idleVm.closed, 2000);
  expect(r.vms.find((each) => each.execs.length === 1)!.closed).toBe(false);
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
