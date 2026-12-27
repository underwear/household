import { expect, test } from "bun:test";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook } from "../../src/app/plugin-host";
import type { BundledPlugin } from "../../src/app/plugins";
import { UtilityVms, type UtilityAsk, type UtilityVm } from "../../src/app/utility-vms";
import { QueueJobs } from "../../src/app/queue-jobs";
import { SqliteStore } from "../../src/infra/sqlite-store";
import type { HouseholdPlugin, PluginContext } from "../../src/plugin-api";
import { tempDir, waitFor } from "../helpers";
import { vaultBundled, VaultService } from "../plugins/fixture-source";

/*
 * `ctx.agents.utility` in the plugin host (p6-design.md §4.4): what core is asked to boot comes from the manifest alone
 * (the harness's image, the home, the hosts, the env), for the plugin's own declared source; a VM is never handed to a
 * generation that has ended, even one that ended in the turn between core's last check and the hand-over; the VMs it
 * holds are closed at its finish. A source declaring sign-in VMs fills keys: it is no secrets' provider.
 */

const UTILITY = { image: { harness: "claude-code-tmux" }, home: "/home/agent", hosts: ["login.fixture-provider.com", "api.fixture-provider.com:8443"], env: { FIXTURE_QUIET: "1" } };

function signer(seen: { ctx?: PluginContext }): BundledPlugin {
  const plugin: HouseholdPlugin = {
    describe: () => ({ credentialSources: [{ id: "fixture-signin", label: "Fixture sign-in", target: "key", connect: [] }] }),
    activate: (ctx) => { seen.ctx = ctx; return { credentialSources: [{ id: "fixture-signin", flows: {}, accounts: () => [], keep: () => {} }] }; },
  };
  return {
    manifest: { name: "household-plugin-signer", version: "1.0.0", type: "module", private: true, household: { id: "signer", label: "Signer", description: "A fixture key source.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true, grants: ["credential-source"], provides: { credentialSources: [{ id: "fixture-signin", hosts: ["api.fixture-provider.com"], utility: UTILITY }] } } },
    load: async () => plugin,
  };
}

function host(bundled: BundledPlugin[], open: (ask: UtilityAsk) => Promise<UtilityVm>) {
  const stateDir = tempDir();
  const plugins = new PluginHost({
    stateDir, version: "0.23.0", bundled, records: new SqliteStore(":memory:").plugins,
    log: { info: () => {}, warn: () => {}, error: () => {} }, redact: (text) => text,
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [], credentialSources: [] }), houses: () => [], ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: async () => ({}),
    timeouts: { describe: 500, activate: 500, deactivate: 500, inFlight: 200 },
    credentialSources: { register: () => {}, ended: () => {} },
    utilityVms: { open },
  });
  const start = async () => { plugins.discover(); await plugins.prepare({}); await plugins.activateAll(); };
  return { plugins, start };
}

/** A VM as the fake core hands it out: its closes counted, its asker told it closed (as `UtilityVms` tells it). */
const fakeVm = (ask?: UtilityAsk) => { const vm = { closed: 0, exec: async () => ({ ok: true, output: "out" }), close: async () => { vm.closed++; ask?.closed?.(); } }; return vm; };

test("what core is asked to boot is the manifest's alone, for the plugin's own source; its VMs are closed at its finish; it is no secrets' provider; a plugin declaring none has no ctx.agents", async () => {
  const seen: { ctx?: PluginContext } = {};
  const asks: UtilityAsk[] = [];
  const vms: ReturnType<typeof fakeVm>[] = [];
  const service = new VaultService();
  const { plugins, start } = host([signer(seen), vaultBundled(service)], async (ask) => { asks.push(ask); const vm = fakeVm(ask); vms.push(vm); return vm; });
  await start();
  expect(plugins.list().find((each) => each.id === "signer")!.state).toBe("active");
  // Its source fills keys: never among the secrets' providers (the vault's is).
  expect(plugins.credentialSources().map((each) => each.id)).toEqual(["vault"]);
  const renew = await seen.ctx!.agents!.utility("fixture-signin", "renew");
  await seen.ctx!.agents!.utility("fixture-signin", "signin");
  expect(asks.map(({ alive: _alive, progress: _progress, closed: _closed, ...rest }) => rest)).toEqual([
    { source: "fixture-signin", service: "Fixture sign-in", utility: { image: "claude-code-tmux", home: "/home/agent", env: { FIXTURE_QUIET: "1" } }, hosts: [{ host: "login.fixture-provider.com", port: 443 }, { host: "api.fixture-provider.com", port: 8443 }], purpose: "renew", gone: "Fixture sign-in was turned off; start again once it is on", lasting: true },
    { source: "fixture-signin", service: "Fixture sign-in", utility: { image: "claude-code-tmux", home: "/home/agent", env: { FIXTURE_QUIET: "1" } }, hosts: [{ host: "login.fixture-provider.com", port: 443 }, { host: "api.fixture-provider.com", port: 8443 }], purpose: "signin", gone: "Fixture sign-in was turned off; start again once it is on", lasting: false },
  ]);
  expect(asks[0]!.alive!()).toBe(true);
  expect(await renew.exec(["true"])).toEqual({ ok: true, output: "out" });
  // Closed by it: closed once, not again at its finish.
  await renew.close();
  await plugins.reconcile({ signer: { enabled: false } });
  expect(vms.map(({ closed }) => closed)).toEqual([1, 1]);
  expect(asks[0]!.alive!()).toBe(false);
  // A plugin with no declared sign-in VMs gets no ctx.agents (the vault).
  expect(service.contexts.at(-1)!.agents).toBeUndefined();
});

test("a VM is never handed to a generation that ended in the turn between core's last check and the hand-over: closed, and the call rejects with the words", async () => {
  const seen: { ctx?: PluginContext } = {};
  const vm = fakeVm();
  let plugins!: PluginHost;
  ({ plugins } = host([signer(seen)], async () => {
    // Core checked `alive` and is handing it over; the plugin is turned off in that very turn (its step 1 is synchronous).
    void plugins.disable("signer");
    return vm;
  }));
  plugins.discover();
  await plugins.prepare({});
  await plugins.activateAll();
  await expect(seen.ctx!.agents!.utility("fixture-signin", "renew")).rejects.toThrow("Fixture sign-in was turned off; start again once it is on");
  expect(vm.closed).toBe(1);
});

/** A plugin host over core's real `UtilityVms` (fake boot and removal, a controlled clock), with the signer. */
function realVms() {
  const seen: { ctx?: PluginContext } = {};
  const timers: { fn: () => void; ms: number }[] = [];
  const removals: string[] = [];
  const vms = new UtilityVms({
    jobs: new QueueJobs(), subjects: new Map(), network: async () => {}, image: (utility) => ({ name: utility.image, home: utility.home }),
    boot: async (_image, _identity, _env, options) => { options.progress?.("booting"); return { exec: async () => ({ ok: true, output: "" }) }; },
    remove: async (pet) => { removals.push(pet); return true; },
    timers: { set: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; }, clear: () => {} },
  });
  // What the host itself closes (the generation's finish, the plugin's own close), apart from a VM's expiry.
  const hostCloses: number[] = [];
  const { plugins, start } = host([signer(seen)], async (ask) => {
    const vm = await vms.open(ask);
    return { exec: vm.exec, close: () => { hostCloses.push(1); return vm.close(); } };
  });
  return { seen, timers, removals, plugins, start, hostCloses };
}

test("a VM that expires is no longer the generation's: its finish closes nothing again (every close, expiry included, tells the host)", async () => {
  const { seen, timers, removals, plugins, start, hostCloses } = realVms();
  await start();
  // Two at once (its source's places), each expiring, then two more.
  for (let i = 0; i < 2; i++) await seen.ctx!.agents!.utility("fixture-signin", "renew");
  expect(removals.length).toBe(0);
  // Every one's lifetime comes.
  for (const timer of timers.splice(0)) timer.fn();
  await waitFor(() => removals.length === 2);
  for (let i = 0; i < 2; i++) await seen.ctx!.agents!.utility("fixture-signin", "renew");
  for (const timer of timers.splice(0)) timer.fn();
  await waitFor(() => removals.length === 4);
  await plugins.reconcile({ signer: { enabled: false } });
  await Bun.sleep(20);
  // Its finish found none of them still held: the host closed none, nothing removed twice.
  expect(hostCloses).toEqual([]);
  expect(removals.length).toBe(4);
  expect(new Set(removals).size).toBe(4);
});

test("a progress listener that throws, or whose promise rejects, changes nothing: the VM is handed over, and no error goes unhandled", async () => {
  const { seen, start } = realVms();
  await start();
  const sync = await seen.ctx!.agents!.utility("fixture-signin", "renew", () => { throw new Error("listener failed"); });
  const async = await seen.ctx!.agents!.utility("fixture-signin", "renew", async () => { await Bun.sleep(1); throw new Error("listener failed later"); });
  await Bun.sleep(20);
  expect(await sync.exec(["true"])).toEqual({ ok: true, output: "" });
  expect(await async.exec(["true"])).toEqual({ ok: true, output: "" });
});
