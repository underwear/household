import { expect, test } from "bun:test";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { claudeCodeTmux } from "../../src/agent-adapters/claude-code-tmux";
import { harnessVariables, knownAgents, type PlacedPet } from "../../src/app/agents";
import type { StatusReport } from "../../src/app/daemon";
import { doctor } from "../../src/app/doctor";
import { configCheck, configWarnings, knownChannelKinds, knownPlatforms } from "../../src/app/kinds";
import { PetPlane } from "../../src/app/pet-plane";
import { ConfigStore } from "../../src/infra/config-store";
import { CONFIG_VERSION } from "../../src/infra/config-migrations";
import { callControl } from "../../src/infra/control-socket";
import { tempDir } from "../helpers";
import { FakeRuntime } from "./fake-runtime";
import { FIXTURE, householdFixture } from "./household-fixture";

/*
 * A workspace secret's (or a capability key's) variable that a harness sets itself (Claude Code's DISABLE_TELEMETRY,
 * say): an existing config launches as it always did, the harness's value winning, and status and doctor say so; an
 * edit that adds one is refused, naming the harness.
 */

const TRANSPORT = { host: "host.microsandbox.internal", proxyPort: 3128, relayPort: 8080, tokenFor: ({ pet }: { pet: string }) => `token-${pet}` };
const SECRET = { hosts: ["telemetry.example.com"], env: "DISABLE_TELEMETRY", value: "a-secret-value-1234" };

test("the variables a harness sets are found from what it gives; Claude Code's include its own unprefixed ones", () => {
  const names = harnessVariables(claudeCodeTmux);
  for (const name of ["DISABLE_TELEMETRY", "MCP_TOOL_TIMEOUT", "ENABLE_CLAUDEAI_MCP_SERVERS", "CLAUDE_CODE_EFFORT_LEVEL", "HOUSEHOLD_PERMISSION_MODE"]) expect(names).toContain(name);
  expect(harnessVariables({ ...claudeCodeTmux, envNames: ["ONLY_THIS"] })).toEqual(["ONLY_THIS"]);
});

test("a config that already has such a secret loads and takes other edits, and is warned of; adding one is refused, naming the harness", async () => {
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, `version: ${CONFIG_VERSION}\nkeys: {}\n`);
  // As an older Household wrote it: no check then.
  const before = new ConfigStore(path, knownChannelKinds, []);
  await before.createHouse("work");
  await before.addSecret("work", "telemetry", SECRET);
  const checked = new ConfigStore(path, knownChannelKinds, [], configCheck(knownAgents()));
  const household = await checked.load();
  expect(configWarnings(knownPlatforms(), knownAgents(), household)).toContain("workspace work: secret telemetry: its variable DISABLE_TELEMETRY is one harness Claude Code sets itself, so bots on Claude Code get the harness's value, not the secret's placeholder: give it another variable");
  await checked.createHouse("home");
  await expect(checked.addSecret("work", "timeout", { ...SECRET, env: "MCP_TOOL_TIMEOUT" })).rejects.toThrow("workspace work: secret timeout: its variable MCP_TOOL_TIMEOUT is one harness Claude Code sets itself: give it another variable");
  await expect(checked.addSecret("work", "plain", { ...SECRET, env: "TELEMETRY_TOKEN" })).resolves.toBeDefined();
});

test("at launch the harness's value wins as it always did, and nothing is refused", async () => {
  const runtime = new FakeRuntime();
  runtime.output = () => "READY";
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT);
  const secret = { name: "telemetry", hosts: [{ host: "telemetry.example.com", port: 443 }], header: "authorization", env: "DISABLE_TELEMETRY", placeholder: "household-secret-telemetry" };
  const placed: PlacedPet = { house: "work", pet: "sibling", agent: claudeCodeTmux, model: "opus", mode: "bypassPermissions", key: "k", keyUse: { kind: "API key", env: { ANTHROPIC_API_KEY: "household-key" }, wire: [] }, secrets: [secret] };
  const result = await plane.reconcile({ wanted: [placed] });
  expect(result.failed).toEqual([]);
  expect(runtime.specs.find((spec) => spec.name === "household.work.sibling")!.env!.DISABLE_TELEMETRY).toBe("1");
});

test("status and house doctor say it, naming the variable and the harness, never the value", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  // The fixture's harness sets MODEL: a secret of that variable, from before (its config as migrated).
  writeFileSync(f.paths.configFile, `version: ${CONFIG_VERSION}\n${readFileSync(f.paths.configFile, "utf8")}`);
  await f.config.addSecret(FIXTURE.house, "model", { ...SECRET, env: "MODEL" });
  const daemon = await f.start();
  try {
    const status = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
    expect(status.variableClashes).toEqual(["workspace work: secret model: its variable MODEL is one harness fake-harness sets itself, so bots on fake-harness get the harness's value, not the secret's placeholder: give it another variable"]);
    expect(JSON.stringify(status)).not.toContain(SECRET.value);
    const healthy = async () => ({ ok: true, stdout: "", stderr: "" });
    const findings = await doctor({ paths: f.paths, config: f.config, agents: f.agents, run: healthy, msb: healthy });
    expect(findings.filter(({ text }) => text.includes("its variable MODEL"))).toEqual([{ ok: true, warning: true, text: status.variableClashes![0]! }]);
  } finally {
    await daemon.stop();
  }
}, 20_000);
