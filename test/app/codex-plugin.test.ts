import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { knownCredentialSources } from "../../src/app/agents";
import { bundledFolder, bundledManifest, bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import { harnessImageOf } from "../../src/app/harness-images";
import { DIALOG_LIMITS as CORE_DIALOG_LIMITS } from "../../src/core/dialog";
import { declaredKeyEnv, describedHarnessProblem } from "../../src/core/harness-contract";
import { MCP_SERVER as CORE_MCP_SERVER } from "../../src/core/instructions";
import { SOURCE_MARKER } from "../../src/core/secrets";
import type { PluginContext } from "../../src/plugin-api";
import { SUBSCRIPTION_MARKER } from "../../src/agent-adapters/codex-app-server/auth";
import { codexSubscription } from "../../src/agent-adapters/codex-app-server/credential-source";
import { CLAUDE_CODE } from "../../src/plugins/claude-code/daemon";
import { activate, CODEX, createPlaceholderJwt, describe, PLACEHOLDER_SUFFIX } from "../../src/plugins/codex/daemon";
import { DIALOG_LIMITS, MCP_SERVER } from "../../src/plugins/codex/household";
import { waitFor } from "../helpers";
import { CODEX_MANIFEST, codexAppServer, codexBundled } from "../plugins/codex-kit";
import { fixtureDatabase, FIXTURE, householdFixture } from "./household-fixture";
import { INHERITED_OFF_KEY } from "../../src/app/plugin-inherited";
import type { PluginView } from "../../src/app/plugin-host";
import { SqliteStore } from "../../src/infra/sqlite-store";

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
    accountConnectors: { setting: "chatgptApps", hosts: [] },
    files: { skills: ".agents/skills", workspaceSkills: ".agents/skills", instructions: "AGENTS.md", instructionOverrides: ["AGENTS.override.md"], formerInstructions: [".codex/AGENTS.md"], session: ".household-codex-thread" },
  });
  expect(CODEX_MANIFEST.envNames).toHaveLength(11);
  // Its key kind: the login's fixed literal beside the placeholder (A.1), and its help in core's words of the problem.
  expect(CODEX.keys).toMatchObject([{ provider: "openai", kind: "API key", match: { prefix: "sk-", minLength: 11 }, env: { HOUSEHOLD_CODEX_AUTH: "apiKey", HOUSEHOLD_CODEX_TOKEN: "sk-household-codex-placeholder-not-a-real-key" }, help: "an OpenAI API key" }]);
  expect(codexAppServer.keyProblem).toBe("not a key Codex runs on: ChatGPT subscription (sign in through Household: `house key signin codex-chatgpt <name>`, or Sign in on the admin's Keys page) or API key (sk-…, an OpenAI API key)");
  // The ChatGPT sign-in source stays core's (src/agent-adapters/codex-app-server/), its harness named as a literal.
  expect({ harness: codexSubscription.harness, marker: codexSubscription.marker }).toEqual({ harness: "codex-app-server", marker: SUBSCRIPTION_MARKER });
  expect(codexAppServer.accepts![0]!.marker).toBe(SUBSCRIPTION_MARKER);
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
});

test("the placeholder suffix is checked at describe: 8 to 128 printable characters, no space, no key's shape, no marker's start", () => {
  const sources = knownCredentialSources();
  const known = { kinds: CLAUDE_CODE.keys.map((kind) => kind.match), markers: [...sources.map((source) => source.marker.prefix), SOURCE_MARKER] };
  const reaches = new Map(sources.map((source) => [source.id, source.harness]));
  const check = (placeholderSuffix: unknown) => describedHarnessProblem({ ...CODEX, placeholderSuffix }, CODEX_MANIFEST, reaches, declaredKeyEnv(), known);
  expect(check(PLACEHOLDER_SUFFIX)).toBeUndefined();
  expect(check(undefined)).toBeUndefined();
  for (const [suffix, words] of [
    ["short", "its placeholderSuffix is 8 to 128 printable characters, no space"],
    ["has a space", "its placeholderSuffix is 8 to 128 printable characters, no space"],
    ["x".repeat(129), "its placeholderSuffix is 8 to 128 printable characters, no space"],
    [7, "its placeholderSuffix is 8 to 128 printable characters, no space"],
    ["sk-ant-oat01-abc", "its placeholderSuffix looks like a key or a sign-in's reference, so it could refuse a real one"],
    ["sk-0123456789", "its placeholderSuffix looks like a key or a sign-in's reference, so it could refuse a real one"],
    ["codex-chatgpt:x", "its placeholderSuffix looks like a key or a sign-in's reference, so it could refuse a real one"],
  ] as const) expect({ suffix, problem: check(suffix) }).toEqual({ suffix, problem: `its harness codex-app-server: ${words}` });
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

test("upgrade from v0.23.1 with a local codex turned off or removed: Household's own Codex stays off, said with the way out, never silently; turning it on settles it", async () => {
  for (const record of ["removed", "installed", "none"] as const) {
    const f = await householdFixture();
    await f.config.addKey("openai", { provider: "openai", value: "sk-proj-fixture-0123456789" });
    await f.config.addPet(FIXTURE.house, "coder", { title: "Coder", agent: "codex-app-server", key: "openai" });
    // As v0.23.1's `house plugin disable codex` left it, when `codex` was free for a local plugin.
    await f.config.setPlugin("codex", { enabled: false });
    const store = new SqliteStore(fixtureDatabase(f.paths.stateDir));
    try {
      if (record !== "none") store.plugins.put({ id: "codex", version: "0.1.0", digest: "f".repeat(64), grants: [], override: false, addedAt: 1 });
      if (record === "removed") store.plugins.markRemoved("codex", 2);
    } finally { store.close(); }
    f.runtime.output = () => JSON.stringify({ ready: true, busy: false, dialog: false });
    const view = async () => ((await f.api("GET", "/api/plugins"))!.body as { plugins: PluginView[] }).plugins.find((each) => each.id === "codex")!;
    const daemon = await f.start();
    try {
      expect({ record, state: (await view()).state }).toEqual({ record, state: "disabled" });
      expect((await view()).inherited).toContain("Turn it on with `house plugin enable codex` (Settings → Plugins), or keep it off with `house plugin disable codex`");
      expect(f.runtime.specs.some((spec) => spec.labels?.["household.pet"] === "coder")).toBe(false);
      if (record !== "removed") continue;
      expect((await f.api("POST", "/api/plugins/codex/enable", {}))!.status).toBe(200);
      expect(await view()).toMatchObject({ state: "active" });
      expect((await view()).inherited).toBeUndefined();
      expect(f.read((store) => JSON.parse(store.get(INHERITED_OFF_KEY) ?? "{}") as unknown)).toEqual({});
      await waitFor(() => f.runtime.specs.some((spec) => spec.labels?.["household.pet"] === "coder"), 10_000);
    } finally {
      await daemon.stop();
    }
  }
}, 60_000);
