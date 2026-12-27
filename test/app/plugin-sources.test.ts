import { expect, test } from "bun:test";

import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook, type PluginHostDeps } from "../../src/app/plugin-host";
import type { BundledPlugin } from "../../src/app/plugins";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";
import { vaultBundled, VaultService, type VaultOptions } from "../plugins/fixture-source";

/*
 * A credential source plugin in the host (p4-design.md §5.2): described and contributed by the contract's rules,
 * registered as it is turned on, listed for core's frame with its manifest's hosts; its values withdrawn at once when
 * its run ends (the disable's step 1, before anything drains; its failure), never after.
 */

function host(bundled: BundledPlugin[], extra: Partial<PluginHostDeps> = {}) {
  const stateDir = tempDir();
  const lines: string[] = [];
  const told: string[] = [];
  const plugins = new PluginHost({
    stateDir, version: "0.23.0", bundled, records: new SqliteStore(":memory:").plugins,
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) }, redact: (text) => text,
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [], credentialSources: ["claude-signin", "codex-chatgpt"] }), houses: () => [], ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: async () => ({}),
    timeouts: { describe: 500, activate: 500, deactivate: 500, inFlight: 600 },
    credentialSources: { register: (plugin) => void told.push(`register ${plugin}`), ended: (plugin, how) => told.push(`ended ${plugin} ${how}`) },
    ...extra,
  });
  const start = async (enabled = true) => {
    plugins.discover();
    await plugins.prepare({ vault: { enabled } });
    await plugins.activateAll();
  };
  const state = () => plugins.list().find((plugin) => plugin.id === "vault")!;
  return { plugins, lines, told, start, state };
}

test("a credential source plugin: registered as it is turned on, listed with its manifest's hosts and what it gave; off, it is listed as not on", async () => {
  const service = new VaultService();
  const { plugins, told, start, state } = host([vaultBundled(service)]);
  await start();
  expect(state().state).toBe("active");
  expect(told).toEqual(["register vault"]);
  const [source] = plugins.credentialSources();
  expect(source).toMatchObject({ plugin: "vault", pluginLabel: "Vault plugin", id: "vault", label: "Vault", hosts: ["api.vault-fixture.com", "uploads.vault-fixture.com"], active: true });
  expect(typeof source!.generation).toBe("number");
  // Its code runs as the plugin's: its accounts, through the frame's `run`.
  expect(source!.run("accounts", () => source!.contribution!.accounts("work")).map((account) => account.id)).toEqual(["acct-1", "acct-2"]);
  await plugins.reconcile({ vault: { enabled: false } });
  expect(told).toEqual(["register vault", "ended vault off"]);
  expect(plugins.credentialSources()).toEqual([expect.objectContaining({ id: "vault", label: "Vault plugin", active: false })]);
  expect(plugins.credentialSources()[0]!.contribution).toBeUndefined();
  expect(() => source!.run("accounts", () => source!.contribution!.accounts("work"))).toThrow("plugin Vault plugin is turned off");
});

test("N3: turned off, its values are withdrawn at step 1, before a call still under way has drained; failed, at once", async () => {
  const service = new VaultService();
  const { plugins, told, start, state } = host([vaultBundled(service)]);
  await start();
  const source = plugins.credentialSources()[0]!;
  // A call into its code still under way: the disable drains it (up to its bound) before letting the plugin go.
  let finish = () => {};
  const pending = source.run("keep", () => new Promise<void>((done) => { finish = done; }));
  // The reload returns at step 1 (p6-design.md §4.7): its finish drains outside it.
  await plugins.reconcile({ vault: { enabled: false } });
  await Bun.sleep(50);
  // Still draining (turning off, which counts as off), and its values withdrawn already.
  expect(state().state).toBe("disabling");
  expect(told).toEqual(["register vault", "ended vault off"]);
  finish();
  await pending;
  await plugins.finishing("vault");
  expect(state().state).toBe("disabled");
  expect(told).toEqual(["register vault", "ended vault off"]);
  // On again, then failed (an error nothing handled from its code): withdrawn at once.
  await plugins.reconcile({ vault: { enabled: true } });
  expect(told.at(-1)).toBe("register vault");
  await plugins.strayError("vault", "abcd1234");
  expect(state().state).toBe("failed");
  expect(told.slice(-2)).toEqual(["register vault", "ended vault failed"]);
});

test("N3: the host's failure itself (fail(), whatever path reaches it with the run alive and no disable first) withdraws its values", async () => {
  const service = new VaultService();
  const { plugins, told, start, state } = host([vaultBundled(service)]);
  await start();
  expect(told).toEqual(["register vault"]);
  // Every path today disables first (which withdraws); this is the failure's own guarantee, reached directly.
  const inner = plugins as unknown as { entries: Map<string, unknown>; fail(entry: unknown, reason: string): void };
  inner.fail(inner.entries.get("vault"), "a failure no disable came before");
  expect(state().state).toBe("failed");
  expect(told).toEqual(["register vault", "ended vault failed"]);
  expect(plugins.credentialSources()).toEqual([expect.objectContaining({ id: "vault", active: false })]);
});

test("refused: what it describes or gives off the contract, no describe or activate, a Household that runs no credential sources", async () => {
  const failed = async (options: VaultOptions, household: Record<string, unknown> = {}, extra: Partial<PluginHostDeps> = {}, module?: (bundled: BundledPlugin) => BundledPlugin) => {
    const service = new VaultService();
    const bundled = vaultBundled(service, options, household);
    const { start, state, told } = host([module ? module(bundled) : bundled], extra);
    await start();
    expect(told).toEqual([]);
    return state().reason;
  };
  expect(await failed({ described: () => ({ id: "other", label: "Other", target: "secret", connect: [] }) })).toBe("the credential sources it describes are not the ones its manifest provides");
  expect(await failed({ described: () => ({ id: "vault", label: "Vault", target: "key", connect: [] }) })).toBe('its credential source vault\'s target is "secret": its values fill workspace secrets');
  expect(await failed({ described: () => ({ id: "vault", label: "Vault", target: "secret", connect: [{ kind: "oauth", label: "Sign in" }] }) })).toBe("its credential source vault sends the owner's browser to a sign-in page without naming its hosts (household.connect.browserHosts)");
  expect(await failed({ contributed: (right) => ({ ...right, keep: undefined }) })).toBe("its credential source vault needs keep()");
  expect(await failed({ contributed: (right) => ({ ...right, flows: {} }) })).toBe("its credential source vault's form flow needs submit()");
  expect(await failed({ contributed: (right) => ({ ...right, id: "stranger" }) })).toBe("it contributes a credential source it did not describe");
  expect(await failed({}, {}, { credentialSources: undefined })).toBe("this Household runs no credential sources");
  expect(await failed({}, {}, {}, (bundled) => ({ ...bundled, load: async () => ({ activate: () => undefined }) }))).toBe("it provides credential sources but exports no describe");
  expect(await failed({}, {}, {}, (bundled) => ({ ...bundled, load: async () => { const { describe } = await bundled.load() as { describe: unknown }; return { describe }; } }))).toBe("it describes credential sources but exports no activate");
});

test("a source's id core's sign-ins have is refused at load", async () => {
  const service = new VaultService();
  const claimed = host([vaultBundled(service, {}, { provides: { credentialSources: [{ id: "claude-signin", hosts: ["api.vault-fixture.com"] }] } })]);
  await claimed.start();
  expect(claimed.state().state).toBe("failed");
  expect(claimed.state().reason).toContain("the credential source claude-signin is Household's own");
});
