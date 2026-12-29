import { editVia } from "../edit-via";
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { bundledFolder, bundledManifest, bundledPlugins, LEGACY_GRANTS, type BundledPlugin } from "../../src/app/plugins";
import { harnessImageOf } from "../../src/app/harness-images";
import { describedHarnesses, readBundled } from "../../src/app/bundled-kinds";
import type { StatusReport } from "../../src/app/daemon";
import { doctor } from "../../src/app/doctor";
import { harnessImages as harnessImagesOf, pluginWantedOn } from "../../src/app/harness-images";
import { legacyBlocks } from "../../src/app/plugin-inherited";
import { runPlugins } from "../../src/cli/plugins";
import { callControl } from "../../src/infra/control-socket";
import type { HouseholdFixture } from "./household-fixture";

import { DIALOG_LIMITS as CORE_DIALOG_LIMITS } from "../../src/core/dialog";
import { declaredKeyEnv, describedHarnessProblem } from "../../src/core/harness-contract";
import { validateManifest } from "../../src/core/plugin-manifest";
import { VERSION } from "../../src/app/version";
import { MCP_SERVER as CORE_MCP_SERVER } from "../../src/core/instructions";
import { SOURCE_MARKER } from "../../src/core/secrets";
import type { Exec, HarnessDriver, PluginContext } from "../../src/plugin-api";
import { codexSubscription } from "./codex-source";
import { CLAUDE_CODE } from "../../src/plugins/claude-code/daemon";
import { activate, CODEX, codexDriver, createPlaceholderJwt, describe, MODEL_LIMITS, PLACEHOLDER_SUFFIX } from "../../src/plugins/codex/daemon";
import { connectorEnv, type AgentAdapter } from "../../src/core/agent";
import type { Household, Pet } from "../../src/core/household";
import type { AgentKey } from "../../src/core/keys";
import { PetPlane } from "../../src/app/pet-plane";
import { HouseSkills } from "../../src/infra/house-skills";
import { FakeRuntime } from "./fake-runtime";
import { composeHarness } from "../../src/app/plugin-harnesses";
import { AgentModels } from "../../src/app/agent-models";
import { knownCredentialSources, placePets, typedKeyProblem } from "../../src/app/agents";
import { knownChannelKinds } from "../../src/app/kinds";
import { ConfigStore } from "../../src/infra/config-store";
import { tempDir } from "../helpers";
import { DIALOG_LIMITS, MCP_SERVER } from "../../src/plugins/codex/household";
import { codexModelOptions } from "../../src/plugins/codex/image/models";
import { waitFor } from "../helpers";
import { CODEX_MANIFEST, codexAppServer, codexBundled, codexRun } from "../plugins/codex-kit";
import { fixtureDatabase, FIXTURE, householdFixture } from "./household-fixture";
import { legacyContext, pluginsDir, type PluginView } from "../../src/app/plugin-host";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { digestPluginFolder } from "../../src/infra/plugin-sources";

/*
 * Codex as a bundled harness plugin (p6-design.md §3.3, A.6, P6.7): what it copies of Household's is held equal to
 * core's; its manifest says what core knows of it with the plugin off; its sign-in placeholders are told by a declared
 * suffix (the "A.8 Codex isPlaceholder" decision), checked at describe; its driver reads with the zod it is handed; and a
 * release (compiled, whose bundled plugins have no folder) still runs it from the image lock by name. Nothing real: a
 * fake runtime, no VM booted, nothing sent to OpenAI.
 */

test("the plugin's copies of Household's MCP server name and dialog limits equal core's; its manifest is what core knows of it off", () => {
  expect(MCP_SERVER).toBe(CORE_MCP_SERVER);
  expect(DIALOG_LIMITS).toEqual(CORE_DIALOG_LIMITS);
  expect(CODEX_MANIFEST).toMatchObject({
    name: "codex-app-server", providers: ["openai"], wire: ["chatgpt.com", "api.openai.com"], image: { context: "./image", shared: ["models.ts", "modes.ts"] }, reservedEnv: ["OPENAI_", "CODEX_"],
    // Its ChatGPT apps reach no host of their own (they go to chatgpt.com, its sign-in's wire): the setting alone is declared.
    accountConnectors: { setting: "chatgptApps", hosts: [], env: "HOUSEHOLD_CODEX_APPS" },
    files: { skills: ".agents/skills", workspaceSkills: ".agents/skills", instructions: "AGENTS.md", instructionOverrides: ["AGENTS.override.md"], formerInstructions: [".codex/AGENTS.md"], session: ".household-codex-thread" },
  });
  // Its driver sets 10; whether its ChatGPT apps are on (HOUSEHOLD_CODEX_APPS) is Household's to set.
  expect(CODEX_MANIFEST.envNames).toHaveLength(10);
  expect(CODEX_MANIFEST.envNames).not.toContain("HOUSEHOLD_CODEX_APPS");
  // Its key kind: the login's fixed literal beside the placeholder (A.1), and its help in core's words of the problem.
  expect(CODEX.keys).toMatchObject([{ provider: "openai", kind: "API key", match: { prefix: "sk-", minLength: 11 }, env: { HOUSEHOLD_CODEX_AUTH: "apiKey", HOUSEHOLD_CODEX_TOKEN: "sk-household-codex-placeholder-not-a-real-key" }, help: "an OpenAI API key" }]);
  expect(codexAppServer.keyProblem).toBe("not a key Codex runs on: ChatGPT subscription (sign in through Household: `house key signin codex-chatgpt <name>`, or Sign in on the admin's Keys page) or API key (sk-…, an OpenAI API key)");
  // The ChatGPT sign-in source is plugin codex-chatgpt's (P6.9), from Household's shipped facts: its keys run on Codex alone.
  expect(codexSubscription.harness).toBe("codex-app-server");
  const marker = codexAppServer.accepts![0]!.marker;
  expect(marker.prefix).toBe(codexSubscription.marker.prefix);
  for (const value of ["codex-chatgpt:acct-1", "codex-chatgpt:", "codex-chatgpt:a/b", "claude-signin:org"]) expect(marker.account(value)).toBe(codexSubscription.marker.account(value));
});

test("a sign-in's placeholder is told by its declared suffix as it was by its signature: every account's, trimmed or not; nothing else", () => {
  expect(PLACEHOLDER_SUFFIX).toBe(".household-not-a-real-signature");
  const isPlaceholder = codexAppServer.isPlaceholder!;
  for (const account of ["acct-1", "A_b-9", "x".repeat(128)]) {
    const token = createPlaceholderJwt(account);
    expect(token.split(".")).toHaveLength(3);
    expect(codexAppServer.accepts![0]!.env(account)).toEqual({ HOUSEHOLD_CODEX_ACCOUNT: account, HOUSEHOLD_CODEX_TOKEN: token });
    expect(isPlaceholder(token)).toBe(true);
  }
  for (const value of ["sk-proj-real-0123456789", "household-not-a-real-signature", "a.b.household-not-a-real-signature-x", "eyJ.eyJ.real-signature", "codex-chatgpt:acct-1"]) expect({ value, placeholder: isPlaceholder(value) }).toEqual({ value, placeholder: false });
  // Exactly the old predicate (three parts, the last the signature): two or four parts ending so are no placeholder,
  // with the plugin on (its facts) or off (its manifest, read by typed-key checks).
  const old = (value: string) => { const parts = value.split("."); return parts.length === 3 && parts[2] === "household-not-a-real-signature"; };
  const offline = Object.assign(new Map(), { installed: () => [{ name: "codex-app-server", plugin: "codex", pluginLabel: "Codex", on: false, providers: ["openai"], reservedEnv: [], envNames: [], files: {}, placeholders: CODEX_MANIFEST.placeholders }] });
  for (const value of [createPlaceholderJwt("acct-1"), "x.household-not-a-real-signature", "a.b.c.household-not-a-real-signature", ".household-not-a-real-signature", "a..household-not-a-real-signature", "a.b.household-not-a-real-signatur"]) {
    expect({ value, on: isPlaceholder(value), off: typedKeyProblem(offline as never, value) !== undefined }).toEqual({ value, on: old(value), off: old(value) });
  }
});

test("its placeholders are its manifest's, checked: every fixed one of its kinds among them, a suffix of 8 to 128 printable characters shaped like no key nor marker", () => {
  expect(CODEX_MANIFEST.placeholders).toEqual({ values: ["sk-household-codex-placeholder-not-a-real-key"], suffix: PLACEHOLDER_SUFFIX, segments: 3 });
  const sources = knownCredentialSources();
  const known = { kinds: CLAUDE_CODE.keys.map((kind) => kind.match), markers: [...sources.map((source) => source.marker.prefix), SOURCE_MARKER] };
  const reaches = new Map(sources.map((source) => [source.id, source.harness]));
  const check = (placeholders: unknown, described: object = CODEX) => describedHarnessProblem(described, { ...CODEX_MANIFEST, placeholders } as typeof CODEX_MANIFEST, reaches, declaredKeyEnv(), known);
  expect(check(CODEX_MANIFEST.placeholders)).toBeUndefined();
  for (const [placeholders, words] of [
    [{ values: [], suffix: PLACEHOLDER_SUFFIX }, "its manifest's placeholders.values leave out a placeholder of its key kinds (provides.harnesses[].placeholders)"],
    [{ values: ["household-other"] }, "its manifest's placeholders.values leave out a placeholder of its key kinds"],
    [{ values: CODEX_MANIFEST.placeholders!.values, suffix: "sk-ant-oat01-abc" }, "its manifest's placeholders.suffix looks like a key or a sign-in's reference, so it could refuse a real one"],
    [{ values: CODEX_MANIFEST.placeholders!.values, suffix: "sk-0123456789" }, "its manifest's placeholders.suffix looks like a key or a sign-in's reference"],
    [{ values: CODEX_MANIFEST.placeholders!.values, suffix: "codex-chatgpt:x" }, "its manifest's placeholders.suffix looks like a key or a sign-in's reference"],
  ] as const) expect({ placeholders, problem: check(placeholders) }).toEqual({ placeholders, problem: expect.stringContaining(`its harness codex-app-server: ${words}`) });
  // In describe it is refused: it is the manifest's, read with the plugin off.
  expect(check(CODEX_MANIFEST.placeholders, { ...CODEX, placeholderSuffix: PLACEHOLDER_SUFFIX })).toBe("its harness codex-app-server: its placeholders are declared in the manifest (provides.harnesses[].placeholders)");
  // Their shape, at the manifest's validation.
  const raw = codexBundled().manifest as { household: { provides: { harnesses: Record<string, unknown>[] } } };
  const withPlaceholders = (placeholders: unknown) => validateManifest({ ...raw, household: { ...raw.household, provides: { harnesses: [{ ...raw.household.provides.harnesses[0]!, placeholders }] } } }, { version: VERSION, reservedIds: new Set(), bundled: true, ...legacyContext(LEGACY_GRANTS.codex, true) });
  expect(() => withPlaceholders({ values: [], suffix: "short" })).toThrow("placeholders.suffix is 8 to 128 printable characters, no space");
  expect(() => withPlaceholders({ values: [], suffix: "has a space" })).toThrow("placeholders.suffix is 8 to 128 printable characters, no space");
  expect(() => withPlaceholders({ values: [], suffix: "x".repeat(129) })).toThrow("placeholders.suffix is 8 to 128 printable characters, no space");
  expect(() => withPlaceholders({ values: ["sk-real-looking-0123"] })).toThrow("is no placeholder (printable, no space, holding the word household)");
  expect(withPlaceholders({ values: ["x-household-y"], suffix: "x".repeat(128) }).provides.harnesses![0]!.placeholders).toEqual({ values: ["x-household-y"], suffix: "x".repeat(128) });
  for (const segments of [1, 17, 2.5]) expect(() => withPlaceholders({ values: [], suffix: ".household-x-y", segments })).toThrow("placeholders.segments is a whole number from 2 to 16, beside a suffix");
  expect(() => withPlaceholders({ values: [], segments: 3 })).toThrow("placeholders.segments is a whole number from 2 to 16, beside a suffix");
});

test("its driver reads with the zod its activation hands it; its describe gives its declaration", async () => {
  const contributed = activate!({ lib: { z } } as unknown as PluginContext) as { harnesses: { name: string; isReady: (exec: unknown) => Promise<{ ready: boolean }> }[] };
  expect(contributed.harnesses.map((each) => each.name)).toEqual(["codex-app-server"]);
  expect(await contributed.harnesses[0]!.isReady(async () => ({ ok: true, output: JSON.stringify({ ready: true }) }))).toEqual({ ready: true });
  expect(await contributed.harnesses[0]!.isReady(async () => ({ ok: true, output: JSON.stringify({ ready: "yes" }) }))).toEqual({ ready: false });
  expect((describe as unknown as () => { harnesses: unknown[] })().harnesses).toEqual([CODEX]);
  // Its daemon files take no zod of their own, and keep no timer.
  for (const file of ["daemon.ts", "dialogs.ts", "translate.ts", "packets.ts", "household.ts"]) {
    const text = readFileSync(join(import.meta.dir, "../../src/plugins/codex", file), "utf8");
    expect({ file, zod: /from "zod"/.test(text), timers: /Bun\.sleep|setTimeout|setInterval/.test(text) }).toEqual({ file, zod: false, timers: false });
  }
});

/** The bundled plugins as a release has them: the same, but none has a folder (its binary holds no source). */
const releaseBundled = (): BundledPlugin[] => bundledPlugins().map(({ folder: _folder, ...rest }) => rest);

test("in a release its plugin has no folder, and its image is the lock's, by name", () => {
  expect(bundledFolder("codex", true)).toBeUndefined();
  expect(codexBundled().folder).toBeDefined();
  expect(harnessImageOf("codex-app-server", releaseBundled(), bundledManifest, undefined, true)).toEqual({});
  expect(harnessImageOf("codex-app-server", bundledPlugins(), bundledManifest, undefined, false)).toEqual({ context: expect.stringMatching(/src\/plugins\/codex\/image$/) });
  expect(harnessImageOf("codex-app-server", releaseBundled(), bundledManifest, undefined, false)).toEqual({ problem: "Household does not know where its harness codex-app-server's image folder is" });
});

test("a release-like start (compiled, no plugin folders): Codex is on under Plugins, and a Codex bot boots its image from the lock, by name, with no folder", async () => {
  const f = await householdFixture();
  await f.config.addKey("openai", { provider: "openai", value: "sk-proj-fixture-0123456789" });
  await f.config.addPet(FIXTURE.house, "coder", { title: "Coder", agent: "codex-app-server", key: "openai" });
  f.runtime.output = (container) => (container.endsWith(".coder") ? JSON.stringify({ ready: true, busy: false, dialog: false }) : "READY");
  const contexts = new Map<string, string | undefined>();
  const prepare = f.runtime.prepareImage.bind(f.runtime);
  Object.assign(f.runtime, { prepareImage: async (tag: string, context?: string) => { contexts.set(tag, context); return prepare(tag); } });
  const daemon = await f.start({ plugins: { bundled: releaseBundled(), compiled: true } });
  try {
    const plugins = ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; label: string; state: string }[] }).plugins;
    expect(plugins.find((each) => each.id === "codex")).toMatchObject({ label: "Codex", state: "active" });
    await waitFor(() => f.runtime.specs.some((spec) => spec.labels?.["household.pet"] === "coder"), 10_000);
    const spec = f.runtime.specs.find((each) => each.labels?.["household.pet"] === "coder")!;
    expect(spec.image).toBe("household-agent-codex-app-server");
    expect(spec.env).toMatchObject({ HOUSEHOLD_CODEX_AUTH: "apiKey", HOUSEHOLD_CODEX_TOKEN: "sk-household-codex-placeholder-not-a-real-key", HOUSEHOLD_MODEL: "gpt-6.1-terra" });
    expect(contexts.has("household-agent-codex-app-server")).toBe(true);
    expect(contexts.get("household-agent-codex-app-server")).toBeUndefined();
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("adoption: a start with a Codex bot running stops and relaunches nothing; its VM, spec and labels stay as they were", async () => {
  const f = await householdFixture();
  await f.config.addKey("openai", { provider: "openai", value: "sk-proj-fixture-0123456789" });
  await f.config.addPet(FIXTURE.house, "coder", { title: "Coder", agent: "codex-app-server", key: "openai" });
  f.runtime.output = () => JSON.stringify({ ready: true, busy: false, dialog: false });
  const container = `household.${FIXTURE.house}.coder`;
  const first = await f.start();
  let before: { spec: (typeof f.runtime.specs)[number]; labels: Record<string, string>; env: Record<string, string> | undefined };
  try {
    await waitFor(() => f.runtime.containers.get(container)?.state === "running", 10_000);
    const spec = f.runtime.specs.filter((each) => each.name === container);
    expect(spec).toHaveLength(1);
    before = { spec: spec[0]!, labels: { ...f.runtime.containers.get(container)!.labels }, env: f.runtime.containers.get(container)!.env };
  } finally {
    await first.stop();
  }
  // Household started again (an upgrade's first start): the plugin is on before the first placement, which adopts the VM.
  f.runtime.calls = [];
  const again = await f.start();
  try {
    const plugin = ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string }[] }).plugins.find((each) => each.id === "codex")!;
    expect(plugin.state).toBe("active");
    expect(f.runtime.containers.get(container)?.state).toBe("running");
    expect(f.runtime.calls.filter((call) => call.endsWith(container))).toEqual([]);
    expect(f.runtime.specs.filter((each) => each.name === container)).toEqual([before.spec]);
    expect(f.runtime.containers.get(container)!.labels).toEqual(before.labels);
    expect(f.runtime.containers.get(container)!.env).toEqual(before.env);
  } finally {
    await again.stop();
  }
}, 30_000);

/** A Household as v0.24.0 left it: a Codex bot, a `plugins.codex` section, and a real local plugin `codex` (installed or removed). */
async function v0240Codex(record: "installed" | "removed", section: Record<string, unknown>) {
  const f = await householdFixture();
  await f.config.addKey("openai", { provider: "openai", value: "sk-proj-fixture-0123456789" });
  await f.config.addPet(FIXTURE.house, "coder", { title: "Coder", agent: "codex-app-server", key: "openai" });
  await f.config.setPlugin("codex", section);
  const folder = join(pluginsDir(f.paths.stateDir), "codex");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "household-plugin-codex", version: "0.1.0", type: "module", engines: { household: ">=0.24.0 <0.25.0" }, household: { id: "codex", label: "My codex notes", description: "Notes.", entry: { daemon: "./daemon.ts" }, grants: [] } }));
  writeFileSync(join(folder, "daemon.ts"), "export const activate = () => undefined;\n");
  const store = new SqliteStore(fixtureDatabase(f.paths.stateDir));
  try {
    store.plugins.put({ id: "codex", version: "0.1.0", digest: digestPluginFolder(folder), grants: [], override: false, addedAt: 1 });
    if (record === "removed") store.plugins.markRemoved("codex", 2);
  } finally { store.close(); }
  f.runtime.output = () => JSON.stringify({ ready: true, busy: false, dialog: false });
  return f;
}
const CODEX_BLOCKED = "Household's own Codex can't start while a local plugin named codex from an older Household is installed: remove it (`house plugin remove codex`)";
const codexView = async (f: HouseholdFixture) => ((await f.api("GET", "/api/plugins"))!.body as { plugins: PluginView[] }).plugins.find((each) => each.id === "codex")!;
const coderLaunched = (f: HouseholdFixture) => f.runtime.specs.some((spec) => spec.labels?.["household.pet"] === "coder");
/** Why the daemon has the Codex bot not running (none: it runs). */
const coderProblem = (report: StatusReport) => [...(report.keptBots ?? []), ...(report.unavailable ?? [])].find((each) => each.pet === "coder")?.reason;

/** What Household stopped makes of Codex (the CLI's harnesses, doctor's placement, `house images`), read-only. */
async function codexOffline(f: HouseholdFixture) {
  const before = readFileSync(f.paths.database);
  const bundled = bundledPlugins();
  const blocked = legacyBlocks(f.paths.database, bundled, bundledManifest);
  const household = await f.config.load();
  const facts = describedHarnesses(await readBundled(household.plugins, bundled, blocked), bundled);
  const bot = placePets(facts, household).unavailable.find((each) => each.pet === "coder")?.state.reason;
  const image = harnessImagesOf([], bundled, bundledManifest, pluginWantedOn(household.plugins, bundled, bundledManifest, blocked)).find((each) => each.image === "household-agent-codex-app-server")!.harness;
  expect(readFileSync(f.paths.database).equals(before)).toBe(true);
  return { blocked: blocked.get("codex"), harness: facts.has("codex-app-server"), bot, image };
}

test("upgrade with a real local `codex` copy installed: Codex not started (failed, with the words), every write refused, nothing written; offline alike; removing the copy starts it", async () => {
  const section = { enabled: true };
  const f = await v0240Codex("installed", section);
  const daemon = await f.start();
  let daemonBot: string | undefined;
  try {
    expect(await codexView(f)).toMatchObject({ state: "failed", reason: CODEX_BLOCKED });
    expect(coderLaunched(f)).toBe(false);
    for (const [method, path, body] of [["POST", "enable", {}], ["POST", "disable", {}], ["PUT", "settings", { settings: {} }]] as const) {
      const refused = (await f.api(method, `/api/plugins/codex/${path}`, body))!;
      expect({ path, status: refused.status, error: (refused.body as { error: string }).error }).toEqual({ path, status: 409, error: CODEX_BLOCKED });
    }
    expect((await f.config.load()).plugins?.codex).toEqual(section);
    const report = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
    daemonBot = coderProblem(report);
    expect(daemonBot).toContain(CODEX_BLOCKED);
  } finally {
    await daemon.stop();
  }
  // Household stopped: the CLI, doctor and house images decide as the daemon did, the database untouched.
  expect(await codexOffline(f)).toEqual({ blocked: CODEX_BLOCKED, harness: false, bot: daemonBot, image: "codex-app-server (plugin failed)" });
  await expect(runPlugins(f.paths, f.config, "plugin", ["disable", "codex"], {}, undefined, undefined, editVia(f.paths, f.config))).rejects.toThrow(CODEX_BLOCKED);
  const healthy = async () => ({ ok: true, stdout: "", stderr: "" });
  expect(await doctor({ paths: f.paths, config: f.config, run: healthy, msb: healthy })).toContainEqual({ ok: false, text: `plugin Codex: failed: ${CODEX_BLOCKED}` });
  // Removing the copy is the way out: Codex is tried at once, its section read as its own.
  const again = await f.start();
  try {
    expect((await f.api("DELETE", "/api/plugins/codex"))!.status).toBe(200);
    expect((await codexView(f)).state).toBe("active");
    await waitFor(() => coderLaunched(f), 10_000);
  } finally {
    await again.stop();
  }
}, 60_000);

test("a removed copy's `enabled: false` left behind: Codex off with the usual notice, daemon and offline alike; the owner turns it on", async () => {
  const f = await v0240Codex("removed", { enabled: false });
  const daemon = await f.start();
  try {
    expect(await codexView(f)).toMatchObject({ state: "disabled" });
    const daemonBot = coderProblem((await callControl<StatusReport>(f.paths.socket, "/status"))!);
    expect(daemonBot).toContain("off");
    expect(coderLaunched(f)).toBe(false);
    expect(await codexOffline(f)).toEqual({ blocked: undefined, harness: false, bot: daemonBot, image: "codex-app-server (plugin off)" });
    expect((await f.api("POST", "/api/plugins/codex/enable", {}))!.status).toBe(200);
    expect((await codexView(f)).state).toBe("active");
    await waitFor(() => coderLaunched(f), 10_000);
    expect((await f.config.load()).plugins?.codex).toEqual({ enabled: true });
  } finally {
    await daemon.stop();
  }
}, 30_000);

/** The composed Codex adapter's catalog for a bridge whose models answer is `models` (account acct-1). */
async function catalogOf(models: unknown[]) {
  const exec: Exec = async (command) => ({ ok: true, output: command.includes("models") ? JSON.stringify({ authType: "chatgpt", accountId: "acct-1", models }) : "{}" });
  return codexAppServer.listModels!(exec, { provider: "openai", kind: "subscription", account: "acct-1" });
}
const model = (fields: Record<string, unknown> = {}) => ({ id: "gpt-6-astra", label: "Astra", ...fields });
const efforts = (count: number, description = "d") => Array.from({ length: count }, (_, at) => ({ reasoningEffort: `e${at}`, description }));

test("the catalog is shortened to the plugin contract's limits, never a model dropped for its metadata: both sides of each limit", async () => {
  expect(MODEL_LIMITS).toEqual({ models: 200, label: 160, description: 400, efforts: 16, effortDescription: 400 });
  // Descriptions: 400 kept as it is; 401 shortened to 400, the model kept (before, the composed adapter returned none).
  expect((await catalogOf([model({ description: "x".repeat(400) })]))[0]!.description).toHaveLength(400);
  expect(await catalogOf([model({ description: "y".repeat(401) })])).toEqual([model({ description: "y".repeat(400) })]);
  expect((await catalogOf([model({ description: `${"z".repeat(399)}😀` })]))[0]!.description).toBe("z".repeat(399));
  // Labels: 160 kept, 161 shortened.
  expect((await catalogOf([model({ label: "l".repeat(160) })]))[0]!.label).toHaveLength(160);
  expect((await catalogOf([model({ label: "l".repeat(161) })]))[0]!.label).toHaveLength(160);
  // Efforts: 16 kept; 17 shortened to 16, its default kept (last, when it came later); their descriptions 400 / 401.
  expect((await catalogOf([model({ supportedReasoningEfforts: efforts(16), defaultReasoningEffort: "e15" })]))[0]!.supportedReasoningEfforts).toEqual(efforts(16));
  const seventeen = (await catalogOf([model({ supportedReasoningEfforts: efforts(20), defaultReasoningEffort: "e18" })]))[0]!;
  expect(seventeen.supportedReasoningEfforts!.map((each) => each.reasoningEffort)).toEqual([...efforts(15).map((each) => each.reasoningEffort), "e18"]);
  expect(seventeen.defaultReasoningEffort).toBe("e18");
  expect((await catalogOf([model({ supportedReasoningEfforts: efforts(17), defaultReasoningEffort: "e1" })]))[0]!.supportedReasoningEfforts).toEqual(efforts(16));
  expect((await catalogOf([model({ supportedReasoningEfforts: efforts(1, "q".repeat(400)) })]))[0]!.supportedReasoningEfforts![0]!.description).toHaveLength(400);
  expect((await catalogOf([model({ supportedReasoningEfforts: efforts(1, "q".repeat(401)) })]))[0]!.supportedReasoningEfforts![0]!.description).toHaveLength(400);
  // Models: 200 kept, 201 and the bridge's 1000 shortened to the first 200 (before, the whole list was refused).
  const many = (count: number) => Array.from({ length: count }, (_, at) => model({ id: `gpt-6-m${at}`, label: `M${at}` }));
  expect(await catalogOf(many(200))).toHaveLength(200);
  expect((await catalogOf(many(201))).map((each) => each.id)).toEqual(many(200).map((each) => each.id));
  expect(await catalogOf(many(1000))).toHaveLength(200);
});

test("a catalog none of whose models core can read is refused, so the picker keeps the good one it had", async () => {
  // Ids no Codex model has: each is dropped, and the whole answer is no catalog (an empty one stays a catalog).
  await expect(catalogOf([model({ id: "not a model" }), model({ id: "https://x.example" })])).rejects.toThrow("Codex gave a list of models none of which Household could read");
  expect(await catalogOf([])).toEqual([]);
  expect(await catalogOf([model(), model({ id: "not a model" })])).toEqual([model()]);
  // In the picker's service: a cached catalog stays when the next answer is wholly refused.
  const dir = tempDir();
  const config = new ConfigStore(join(dir, "household.yaml"), knownChannelKinds, []);
  await config.addKey("one", { provider: "openai", value: "codex-chatgpt:acct-1" });
  await config.createHouse("work");
  await config.addPet("work", "first", { agent: "codex-app-server", key: "one" });
  const household = await config.load();
  let answer: unknown[] = [model()];
  const agents = new Map([[codexAppServer.name, codexAppServer]]);
  const service = new AgentModels({
    agents, configured: () => config.load(), applied: () => ({ keys: household.keys, pets: placePets(agents, household).placed }),
    exec: () => async (command: string[]) => ({ ok: true, output: command.includes("models") ? JSON.stringify({ authType: "chatgpt", accountId: "acct-1", models: answer }) : "{}" }),
    cacheFile: join(dir, "model-catalog.json"),
  });
  expect(await service.list("codex-app-server", "one")).toMatchObject({ source: "live", models: [{ id: "gpt-6-astra", label: "Astra" }] });
  answer = [model({ id: "not a model" })];
  expect(await service.list("codex-app-server", "one")).toMatchObject({ source: "cache", models: [{ id: "gpt-6-astra", label: "Astra" }] });
});

test("ChatGPT apps: core sets HOUSEHOLD_CODEX_APPS from the declared setting, the key and the role; a driver that sets it is refused", () => {
  const signin = { accountConnectors: true }, api = {};
  expect(connectorEnv(codexAppServer, { chatgptApps: "true" }, signin, false)).toEqual({ HOUSEHOLD_CODEX_APPS: "true" });
  expect(connectorEnv(codexAppServer, { chatgptApps: "true" }, signin, true)).toEqual({ HOUSEHOLD_CODEX_APPS: "false" });
  expect(connectorEnv(codexAppServer, { chatgptApps: "false" }, signin, false)).toEqual({ HOUSEHOLD_CODEX_APPS: "false" });
  expect(connectorEnv(codexAppServer, undefined, signin, false)).toEqual({ HOUSEHOLD_CODEX_APPS: "false" });
  // An API key brings no account's apps: off whatever the setting says.
  expect(connectorEnv(codexAppServer, { chatgptApps: "true" }, api, false)).toEqual({ HOUSEHOLD_CODEX_APPS: "false" });
  expect(connectorEnv({}, { chatgptApps: "true" }, signin, false)).toEqual({});
  // A driver (a replacement's, say) that sets it anyway: its activation fails, as for any variable its manifest doesn't list.
  const base = codexDriver(z);
  const setsApps: HarnessDriver = { ...base, env: (context) => ({ ...base.env(context), HOUSEHOLD_CODEX_APPS: "true" }) };
  const sources = knownCredentialSources();
  expect(() => composeHarness(CODEX, setsApps, CODEX_MANIFEST, codexRun(), undefined, (id) => sources.find((source) => source.id === id)?.marker, declaredKeyEnv())).toThrow("HOUSEHOLD_CODEX_APPS");
  // Its declaration, at the manifest's validation: a name of its own, never one its driver sets.
  const raw = codexBundled().manifest as { household: { provides: { harnesses: Record<string, unknown>[] } } };
  const harness = raw.household.provides.harnesses[0]!;
  const withConnectors = (accountConnectors: unknown, envNames = harness.envNames) => validateManifest({ ...raw, household: { ...raw.household, provides: { harnesses: [{ ...harness, accountConnectors, envNames }] } } }, { version: VERSION, reservedIds: new Set(), bundled: true, ...legacyContext(LEGACY_GRANTS.codex, true) });
  expect(() => withConnectors({ setting: "chatgptApps", hosts: [], env: "HOUSEHOLD_CODEX_APPS" }, [...(harness.envNames as string[]), "HOUSEHOLD_CODEX_APPS"])).toThrow("accountConnectors.env is among its envNames: whether the account's connectors are on is Household's to say, never its driver's");
  expect(() => withConnectors({ setting: "chatgptApps", hosts: [], env: "APPS_ON" })).toThrow("accountConnectors.env starts with none of its reservedEnv prefixes nor HOUSEHOLD_");
  expect(() => withConnectors({ setting: "chatgptApps", hosts: [], env: "HOUSEHOLD_APPS_TOKEN" })).toThrow("accountConnectors.env is a variable's name, none of Household's own, reading as no key, token or address");
  expect(() => withConnectors({ setting: "chatgptApps", hosts: [], env: "HTTPS_PROXY" })).toThrow("accountConnectors.env is a variable's name");
});

test("a Codex bot on an API key with its apps setting on, and a scout of a signed-in one, get HOUSEHOLD_CODEX_APPS false from core", async () => {
  const f = await householdFixture();
  await f.config.addKey("openai", { provider: "openai", value: "sk-proj-fixture-0123456789" });
  await f.config.addPet(FIXTURE.house, "coder", { title: "Coder", agent: "codex-app-server", key: "openai", settings: { chatgptApps: "true" } });
  f.runtime.output = () => JSON.stringify({ ready: true, busy: false, dialog: false });
  const daemon = await f.start();
  try {
    await waitFor(() => f.runtime.specs.some((spec) => spec.labels?.["household.pet"] === "coder"), 10_000);
    expect(f.runtime.specs.find((spec) => spec.labels?.["household.pet"] === "coder")!.env!.HOUSEHOLD_CODEX_APPS).toBe("false");
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("the apps variable is reserved against every name set: its driver's (envNames), its key kinds' and its sign-ins' env", () => {
  const sources = knownCredentialSources();
  const known = { kinds: CLAUDE_CODE.keys.map((kind) => kind.match), markers: [...sources.map((source) => source.marker.prefix), SOURCE_MARKER] };
  const reaches = new Map(sources.map((source) => [source.id, source.harness]));
  const check = (described: typeof CODEX) => describedHarnessProblem(described, CODEX_MANIFEST, reaches, declaredKeyEnv(), known);
  expect(check(CODEX)).toBeUndefined();
  const words = "its harness codex-app-server: its manifest's accountConnectors.env names HOUSEHOLD_CODEX_APPS, a variable of one of its keys or sign-ins: whether the account's connectors are on is Household's to say";
  // A key kind's env, and a sign-in's (a source use's), naming it: refused at describe.
  expect(check({ ...CODEX, keys: [{ ...CODEX.keys[0]!, env: { ...CODEX.keys[0]!.env, HOUSEHOLD_CODEX_APPS: "true" } }] })).toBe(words);
  expect(check({ ...CODEX, accepts: [{ ...CODEX.accepts![0]!, env: (account) => ({ ...CODEX.accepts![0]!.env(account), HOUSEHOLD_CODEX_APPS: "true" }) }] })).toBe(words);
  // Its driver's: the manifest refuses it among envNames (above), and a driver that sets it fails (above).
});

/** A Codex bot `pet` launched by a fresh plane with `agent` for Codex: its VM's environment, or the launch's refusal. */
async function launchWith(agent: AgentAdapter, fields: Partial<Pet>, key: AgentKey, seen: { settings?: unknown } = {}): Promise<Record<string, string> | string> {
  const runtime = new FakeRuntime();
  runtime.output = () => "{}";
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, { host: "h", proxyPort: 1, relayPort: 2, tokenFor: () => "t" }, new HouseSkills(tempDir()));
  const agents = new Map([[agent.name, agent]]);
  const household = { keys: [key], houses: [{ name: "work", pets: [{ name: "coder", title: "Coder", agent: agent.name, key: key.name, ...fields } as Pet], channels: [], people: { owners: [] }, network: { allow: [] }, secrets: [] }] } as unknown as Household;
  const { placed } = placePets(agents as never, household);
  seen.settings = (placed[0] as { settings?: unknown } | undefined)?.settings;
  try { await plane.reconcile({ wanted: placed as never }); } catch (error) { return (error as Error).message; }
  const spec = runtime.specs.find((each) => each.labels?.["household.pet"] === "coder");
  return spec ? spec.env! : "no launch";
}

test("core decides the apps variable before its driver is asked; the driver's settings are a copy; a launch whose final value differs is refused", async () => {
  const signin: AgentKey = { name: "chatgpt", provider: "openai", value: "codex-chatgpt:acct-1" };
  // A driver that turns the setting on in what it is given: core's decision (off) stands, the owner's settings untouched.
  const settings = { chatgptApps: "false" };
  const meddling: AgentAdapter = { ...codexAppServer, env: (context) => { if (context.settings) (context.settings as Record<string, string>).chatgptApps = "true"; return codexAppServer.env(context); } };
  const seen: { settings?: unknown } = {};
  const env = await launchWith(meddling, { settings }, signin, seen);
  expect(typeof env === "string" ? env : env.HOUSEHOLD_CODEX_APPS).toBe("false");
  // What core placed (and reads again at the next launch) is untouched.
  expect(seen.settings).toEqual({ chatgptApps: "false" });
  // One whose key env would replace it (what the describe check refuses, slipped past): no launch.
  const replacing: AgentAdapter = { ...codexAppServer, accepts: codexAppServer.accepts!.map((use) => ({ ...use, env: (account: string) => ({ ...use.env(account), HOUSEHOLD_CODEX_APPS: "true" }) })) };
  const refused = await launchWith(replacing, { settings: { chatgptApps: "false" } }, signin);
  expect(typeof refused === "string" ? refused : refused.HOUSEHOLD_CODEX_APPS).toMatch(/no launch|would launch work\/coder with HOUSEHOLD_CODEX_APPS other than Household decided/);
  // As decided: on for a bot that turned it on, on a sign-in.
  const on = await launchWith(codexAppServer, { settings: { chatgptApps: "true" } }, signin);
  expect(typeof on === "string" ? on : on.HOUSEHOLD_CODEX_APPS).toBe("true");
});

test("a mixed catalog through both stages (the bridge's reading, then the driver's): every visible model survives, its words made plain", async () => {
  const row = (model: string, displayName: string, description: string) => ({ id: `rec-${model}`, model, displayName, description, hidden: false });
  const bridged = codexModelOptions([
    row("gpt-6-plain", "Plain", "A plain one."),
    row("gpt-6-lines", "Lines", "First line\u2028second line\u2029third."),
    row("gpt-6-emoji", "Team 👩\u200d💻", "Joined emoji."),
    row("gpt-6-soft", "Soft", "co\u00adoperative"),
    row("gpt-6-long", "Long", "d".repeat(401)),
    row("gpt-6-blank", "\u200b\u200d", "\u00ad\u2060"),
    { id: "x", model: "gpt-6-hidden", displayName: "Hidden", hidden: true },
  ]);
  // The bridge keeps every visible one (it strips only controls).
  expect(bridged.map((each) => each.id)).toEqual(["gpt-6-plain", "gpt-6-lines", "gpt-6-emoji", "gpt-6-soft", "gpt-6-long", "gpt-6-blank"]);
  const models = await catalogOf(bridged);
  expect(models).toEqual([
    { id: "gpt-6-plain", label: "Plain", description: "A plain one." },
    { id: "gpt-6-lines", label: "Lines", description: "First line second line third." },
    { id: "gpt-6-emoji", label: "Team 👩💻", description: "Joined emoji." },
    { id: "gpt-6-soft", label: "Soft", description: "cooperative" },
    { id: "gpt-6-long", label: "Long", description: "d".repeat(400) },
    // A label left empty is its id; a description left empty goes.
    { id: "gpt-6-blank", label: "gpt-6-blank" },
  ]);
});

test("an override of Codex whose copy is missing at the start: Codex fails, its bots kept, and its placeholders are still refused as typed keys (the bundled rule)", async () => {
  const f = await householdFixture();
  // An override recorded, its folder gone: the host has no manifest for it this start.
  const store = new SqliteStore(fixtureDatabase(f.paths.stateDir));
  try { store.plugins.put({ id: "codex", version: "1.0.0", digest: "f".repeat(64), grants: ["harness"], override: true, addedAt: 1, harnesses: ["codex-app-server"] }); } finally { store.close(); }
  const daemon = await f.start();
  try {
    const view = ((await f.api("GET", "/api/plugins"))!.body as { plugins: PluginView[] }).plugins.find((each) => each.id === "codex")!;
    expect(view.state).toBe("failed");
    expect(((await f.api("GET", "/api/me"))!.body as { agents: { name: string }[] }).agents.map((each) => each.name)).not.toContain("codex-app-server");
    const words = "that value is the placeholder Household gives bots in place of a key, not a key: give the key itself";
    const posted = (await f.api("POST", "/api/keys", { name: "typed", provider: "openai", value: "sk-household-codex-placeholder-not-a-real-key" }))!;
    expect({ status: posted.status, body: posted.body }).toEqual({ status: 400, body: { error: words } });
    const patched = (await f.api("PATCH", "/api/keys/fake", { value: createPlaceholderJwt("acct-1") }))!;
    expect({ status: patched.status, body: patched.body }).toEqual({ status: 400, body: { error: words } });
    // A plausible key is still taken.
    expect((await f.api("POST", "/api/keys", { name: "real", provider: "openai", value: "sk-proj-real-0123456789" }))!.status).toBe(201);
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("a credential source used twice by one harness is refused at describe, whichever use comes first (none of its env asked twice)", () => {
  const sources = knownCredentialSources();
  const markers = [...sources.map((source) => source.marker.prefix), SOURCE_MARKER];
  const reaches = new Map(sources.map((source) => [source.id, source.harness]));
  const use = CODEX.accepts![0]!;
  // A use whose literal would fit only a key kind another plugin describes later (what the recheck reads by source),
  // and the plain one: in either order, refused as declared twice, so neither is lost.
  let asked = 0;
  const conflicting = { ...use, env: (account: string) => { asked++; return { ...use.env(account), HOUSEHOLD_CODEX_MODE: "echo-two-0123456789" }; } };
  const words = "its harness codex-app-server: its use of credential source codex-chatgpt: it is declared twice (one use per credential source)";
  for (const accepts of [[use, conflicting], [conflicting, use], [use, use]]) {
    expect(describedHarnessProblem({ ...CODEX, accepts }, CODEX_MANIFEST, reaches, declaredKeyEnv(), { kinds: [], markers })).toBe(words);
  }
  expect(asked).toBe(1);
});
