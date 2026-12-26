import { expect, test } from "bun:test";
import { pluginLib } from "../../src/app/plugin-host";
import { placedKeyUse, type AgentSetting, type KeyUse } from "../../src/core/agent";
import { describedHarnessProblem } from "../../src/core/harness-contract";
import type { DescribedHarness } from "../../src/core/plugin";
import type { ManifestHarness } from "../../src/core/plugin-manifest";
import { echoDescribed } from "../plugins/fixture-harness";

/*
 * Where a key's value goes for one bot, as core decides it for a harness that declares its account connectors in its
 * manifest (`accountConnectors`, P6.6 review): the declared setting alone turns them on, never for a scout, and the
 * declared hosts reach the value only through the use's `connectorWire`, whatever else its driver declared. Harness-agnostic.
 */

const API = { target: { host: "api.example.org", port: 443 }, header: "authorization", prefix: "Bearer " };
const CONNECTORS = { target: { host: "connectors.example.org", port: 443 }, header: "authorization", prefix: "Bearer " };
const toggle = (key: string, needs = true): AgentSetting => ({ key, label: key, checkbox: true, petOnly: true, needsAccountConnectors: needs, options: [{ id: "true", label: "Enabled" }, { id: "false", label: "Disabled" }], defaultLabel: "disabled" });
const declared = { settings: [toggle("connectors"), toggle("other")], accountConnectors: { setting: "connectors", hosts: [CONNECTORS.target] } };
const use: KeyUse = { kind: "sign-in", env: {}, wire: [API], connectorWire: [CONNECTORS], accountConnectors: true };
const hosts = (placed: KeyUse) => placed.wire.map(({ target }) => target.host);

test("the declared setting turns the connectors' hosts on, for a bot and never a scout; another setting flagged as turning them on does not", () => {
  expect(hosts(placedKeyUse(use, declared, undefined, false))).toEqual(["api.example.org"]);
  expect(hosts(placedKeyUse(use, declared, { connectors: "true" }, false))).toEqual(["api.example.org", "connectors.example.org"]);
  expect(hosts(placedKeyUse(use, declared, { connectors: "true" }, true))).toEqual(["api.example.org"]);
  expect(hosts(placedKeyUse(use, declared, { other: "true" }, false))).toEqual(["api.example.org"]);
  expect(placedKeyUse(use, declared, { connectors: "true" }, false).connectorWire).toBeUndefined();
});

test("a connectors' host in the use's ordinary wire is stripped but where the connectors are on; a connectorWire host not declared never joins", () => {
  const slipped: KeyUse = { ...use, wire: [API, CONNECTORS], connectorWire: [CONNECTORS, { ...API, target: { host: "elsewhere.example.org", port: 443 } }] };
  expect(hosts(placedKeyUse(slipped, declared, undefined, false))).toEqual(["api.example.org"]);
  expect(hosts(placedKeyUse(slipped, declared, { connectors: "true" }, true))).toEqual(["api.example.org"]);
  expect(hosts(placedKeyUse(slipped, declared, { connectors: "true" }, false))).toEqual(["api.example.org", "connectors.example.org"]);
});

test("a harness that declares none (a built-in): its flagged setting and its connectorWire, as before", () => {
  const builtIn = { settings: [toggle("apps")] };
  expect(hosts(placedKeyUse(use, builtIn, { apps: "true" }, false))).toEqual(["api.example.org", "connectors.example.org"]);
  expect(hosts(placedKeyUse(use, builtIn, { apps: "true" }, true))).toEqual(["api.example.org"]);
  expect(hosts(placedKeyUse(use, builtIn, undefined, false))).toEqual(["api.example.org"]);
});

test("the describe check holds a harness to its manifest's account connectors: the flagged setting is the declared one, and the connectors' hosts take only a use's connectorWire", () => {
  const sources = new Map([["claude-signin", "echo-harness"]]);
  const manifest: ManifestHarness = { name: "echo-harness", providers: ["echo"], wire: ["api.echo-fixture.net", "connectors.echo-fixture.net"], image: { context: "./image" }, reservedEnv: ["ECHO_"], accountConnectors: { setting: "connectors", hosts: ["connectors.echo-fixture.net"] }, envNames: [], files: {} };
  const described = echoDescribed(pluginLib());
  const use = { source: "claude-signin", kind: "sign-in", withoutToken: "empty" as const, accountConnectors: true, env: (account: string) => ({ ECHO_SIGNIN: `echo-household-${account}` }), wire: [{ target: "api.echo-fixture.net", header: "authorization" as const, prefix: "Bearer " }], connectorWire: [{ target: "connectors.echo-fixture.net", header: "authorization" as const, prefix: "Bearer " }] };
  const check = (harness: DescribedHarness, given: ManifestHarness = manifest) => describedHarnessProblem(harness, given, sources);
  expect(check({ ...described, accepts: [use] })).toBeUndefined();
  // Another setting flagged as turning them on; the declared one missing; a manifest declaring none.
  expect(check({ ...described, settings: described.settings!.map((setting) => (setting.key === "voice" ? { ...setting, needsAccountConnectors: true } : setting)) })).toBe("its harness echo-harness: its setting voice turns the account's connectors on, which its manifest doesn't say (provides.harnesses[].accountConnectors.setting)");
  expect(check({ ...described, settings: described.settings!.filter((setting) => setting.key !== "connectors") })).toBe("its harness echo-harness: its manifest turns the account's connectors on by setting connectors, which it describes as no such setting (needsAccountConnectors)");
  const { accountConnectors: _none, ...without } = manifest;
  expect(check(described, without)).toBe("its harness echo-harness: its setting connectors turns the account's connectors on, which its manifest doesn't say (provides.harnesses[].accountConnectors.setting)");
  // The connectors' host in a kind's wire or a use's ordinary wire; a connectorWire to an ordinary host.
  expect(check({ ...described, keys: [{ ...described.keys[0]!, wire: [{ target: "connectors.echo-fixture.net", header: "authorization", prefix: "Bearer " }] }] })).toBe("its harness echo-harness: its key kind 1: its wire goes to connectors.echo-fixture.net, which its manifest keeps for the account's connectors (provides.harnesses[].accountConnectors.hosts): only a source use's connectorWire goes there");
  expect(check({ ...described, accepts: [{ ...use, wire: [...use.wire, ...use.connectorWire] }] })).toContain("its use of credential source claude-signin: its wire goes to connectors.echo-fixture.net, which its manifest keeps for the account's connectors");
  expect(check({ ...described, accepts: [{ ...use, connectorWire: use.wire }] })).toContain("its use of credential source claude-signin: its connectorWire goes to \"api.echo-fixture.net\", which is not among its manifest's account connectors' hosts");
});
