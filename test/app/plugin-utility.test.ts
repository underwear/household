import { expect, test } from "bun:test";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook } from "../../src/app/plugin-host";
import type { BundledPlugin } from "../../src/app/plugins";
import type { UtilityAsk, UtilityVm } from "../../src/app/utility-vms";
import { SqliteStore } from "../../src/infra/sqlite-store";
import type { HouseholdPlugin, PluginContext } from "../../src/plugin-api";
import { tempDir } from "../helpers";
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

/** A VM as the fake core hands it out: its closes counted. */
const fakeVm = () => { const vm = { closed: 0, exec: async () => ({ ok: true, output: "out" }), close: async () => { vm.closed++; } }; return vm; };

test("what core is asked to boot is the manifest's alone, for the plugin's own source; its VMs are closed at its finish; it is no secrets' provider; a plugin declaring none has no ctx.agents", async () => {
  const seen: { ctx?: PluginContext } = {};
  const asks: UtilityAsk[] = [];
  const vms: ReturnType<typeof fakeVm>[] = [];
  const service = new VaultService();
  const { plugins, start } = host([signer(seen), vaultBundled(service)], async (ask) => { asks.push(ask); const vm = fakeVm(); vms.push(vm); return vm; });
  await start();
  expect(plugins.list().find((each) => each.id === "signer")!.state).toBe("active");
  // Its source fills keys: never among the secrets' providers (the vault's is).
  expect(plugins.credentialSources().map((each) => each.id)).toEqual(["vault"]);
  const renew = await seen.ctx!.agents!.utility("fixture-signin", "renew");
  await seen.ctx!.agents!.utility("fixture-signin", "signin");
  expect(asks.map(({ alive: _alive, progress: _progress, ...rest }) => rest)).toEqual([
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
