import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bundledFolder, bundledManifest, bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import { harnessImageOf } from "../../src/app/harness-images";
import { DIALOG_LIMITS as CORE_DIALOG_LIMITS } from "../../src/core/dialog";
import { MCP_SERVER as CORE_MCP_SERVER } from "../../src/core/instructions";
import type { Exec, PluginContext } from "../../src/plugin-api";
import { SIGNIN_SCOPES as SOURCE_SCOPES } from "../../src/agent-adapters/claude-code-tmux/signin";
import { readAnthropicAllowance } from "../../src/plugins/claude-code/allowance";
import { activate, CLAUDE_CODE, describe, SIGNIN_SCOPES } from "../../src/plugins/claude-code/daemon";
import { DIALOG_LIMITS, MCP_SERVER } from "../../src/plugins/claude-code/household";
import { waitFor } from "../helpers";
import { CLAUDE_CODE_MANIFEST, claudeCodeBundled, withClaudeCode } from "../plugins/claude-code-kit";
import { fixtureDatabase, FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";
import { BUNDLED_SEEN_KEY, INHERITED_OFF_KEY } from "../../src/app/plugin-inherited";
import { pluginFindings } from "../../src/app/doctor";
import type { StatusReport } from "../../src/app/daemon";
import { pluginLine, type PluginView } from "../../src/app/plugin-host";
import { callControl } from "../../src/infra/control-socket";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { BUILTIN_SKILLS } from "../../src/infra/house-skills";
import { placePets } from "../../src/app/agents";

/*
 * Claude Code as a bundled harness plugin (p6-design.md §3.3, A.5, A.6, P6.6): what it copies of Household's is held
 * equal to core's; its scopes literal is the sign-in source's; its driver waits on its activation's timers; and a release
 * (compiled, whose bundled plugins have no folder) still runs it, and still boots Claude sign-in VMs, from the image lock
 * by name. Nothing real: a fake runtime, no VM booted, nothing sent to Anthropic.
 */

test("the plugin's copies of Household's MCP server name and dialog limits equal core's; its scopes literal is the sign-in source's", () => {
  expect(MCP_SERVER).toBe(CORE_MCP_SERVER);
  expect(DIALOG_LIMITS).toEqual(CORE_DIALOG_LIMITS);
  expect(SIGNIN_SCOPES).toBe(SOURCE_SCOPES);
  expect(CLAUDE_CODE.accepts![0]!.env("org-1")).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: expect.stringContaining("household"), CLAUDE_CODE_OAUTH_SCOPES: "user:inference user:mcp_servers" });
  // Its manifest: what core knows of it with the plugin off.
  expect(CLAUDE_CODE_MANIFEST).toMatchObject({ name: "claude-code-tmux", providers: ["anthropic"], wire: ["api.anthropic.com", "mcp-proxy.anthropic.com"], image: { context: "./image" }, reservedEnv: ["ANTHROPIC_", "CLAUDE_"], files: { skills: ".claude/skills", workspaceSkills: ".claude/skills", instructions: "CLAUDE.md", formerInstructions: [".claude/CLAUDE.md"] } });
  expect(CLAUDE_CODE_MANIFEST.envNames).toHaveLength(20);
  // Its key kinds' help, in core's words of the problem.
  expect(CLAUDE_CODE.keys.map((kind) => [kind.kind, kind.match.prefix, kind.help])).toEqual([["subscription", "sk-ant-oat", "from `claude setup-token`"], ["API key", "sk-ant-api", undefined]]);
});

test("the allowance shim: core's plain record read as the Headers Claude Code's reading takes, the same answer", () => {
  const headers = { "anthropic-ratelimit-unified-5h-utilization": "0.25", "anthropic-ratelimit-unified-5h-reset": "1767225600", "anthropic-ratelimit-unified-5h-status": "allowed", "anthropic-ratelimit-unified-7d-utilization": "0.5", "anthropic-ratelimit-unified-7d-reset": "1767830400" };
  // Read once, and compared at the same instant (each reading is stamped with its own clock).
  const shimmed = CLAUDE_CODE.allowance!.read(headers);
  expect(shimmed).toBeDefined();
  expect(shimmed).toEqual(readAnthropicAllowance(new Headers(headers), shimmed!.at));
  expect(CLAUDE_CODE.allowance!.read({})).toBeUndefined();
});

test("its driver waits on its activation's timers (ctx.timers.sleep), never a timer of its own", async () => {
  const slept: number[] = [];
  const ctx = { timers: { sleep: async (ms: number) => { slept.push(ms); } } } as unknown as PluginContext;
  const contributed = activate!(ctx) as { harnesses: { interrupt: (exec: Exec) => Promise<{ status: string }> }[] };
  // A claude at work, which shows its input box again after the Escape.
  let pressed = false;
  const working = "──────────────────────────────\n❯\n──────────────────────────────\n  esc to interrupt";
  const idle = "──────────────────────────────\n❯\n──────────────────────────────\n  ⏵⏵ bypass permissions on";
  const exec: Exec = async (command) => {
    if (command.includes("display-message")) return { ok: true, output: "0" };
    if (command.includes("Escape")) { pressed = true; return { ok: true, output: "" }; }
    return { ok: true, output: pressed ? idle : working };
  };
  expect(await contributed.harnesses[0]!.interrupt(exec)).toEqual({ status: "stopped" });
  expect(slept).toEqual([300]);
  // Its modules hold no timer of their own (Bun.sleep, setTimeout, setInterval): its waits end with the plugin.
  for (const file of ["daemon.ts", "actions.ts", "allowance.ts", "dialogs.ts", "household.ts", "screen-dialog.ts", "translate.ts"]) {
    expect({ file, timers: /Bun\.sleep|setTimeout|setInterval/.test(readFileSync(join(import.meta.dir, "../../src/plugins/claude-code", file), "utf8")) }).toEqual({ file, timers: false });
  }
  expect((describe as unknown as () => { harnesses: unknown[] })().harnesses).toEqual([CLAUDE_CODE]);
});

/** The bundled plugins as a release has them: the same, but none has a folder (its binary holds no source). */
const releaseBundled = (): BundledPlugin[] => bundledPlugins().map(({ folder: _folder, ...rest }) => rest);

test("in a release its plugin has no folder, and its image is the lock's, by name: a checkout without the folder can't say where it is", () => {
  expect(bundledFolder("claude-code", true)).toBeUndefined();
  expect(bundledFolder("claude-code", false)!()).toEndWith(join("src", "plugins", "claude-code"));
  expect(claudeCodeBundled().folder).toBeDefined();
  expect(harnessImageOf("claude-code-tmux", releaseBundled(), bundledManifest, undefined, true)).toEqual({});
  // A release takes the lock whatever folder a plugin names.
  expect(harnessImageOf("claude-code-tmux", bundledPlugins(), bundledManifest, undefined, true)).toEqual({});
  expect(harnessImageOf("claude-code-tmux", bundledPlugins(), bundledManifest, undefined, false)).toEqual({ context: expect.stringMatching(/src\/plugins\/claude-code\/image$/) });
  expect(harnessImageOf("claude-code-tmux", releaseBundled(), bundledManifest, undefined, false)).toEqual({ problem: "Household does not know where its harness claude-code-tmux's image folder is" });
  expect(harnessImageOf("nobody-harness", releaseBundled(), bundledManifest, undefined, true)).toEqual({ problem: "its harness nobody-harness has no image folder Household knows" });
});

test("a release-like start (compiled, no plugin folders): Claude Code is on under Plugins, a Claude bot and a Claude sign-in VM boot its image from the lock, by name, with no folder", async () => {
  const f = await householdFixture();
  await f.config.addPet(FIXTURE.house, "claude", { title: "Claude", agent: "claude-code-tmux", key: "fake" });
  f.runtime.output = (container) => (container.startsWith("household-utility-") ? "https://claude.ai/oauth/authorize?code=true&state=fixture" : "READY");
  const contexts = new Map<string, string | undefined>();
  const prepare = f.runtime.prepareImage.bind(f.runtime);
  Object.assign(f.runtime, { prepareImage: async (tag: string, context?: string) => { contexts.set(tag, context); return prepare(tag); } });
  const daemon = await f.start({ plugins: { bundled: releaseBundled(), compiled: true } });
  try {
    const plugins = ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; label: string; state: string; reason?: string }[] }).plugins;
    expect(plugins.find((each) => each.id === "claude-code")).toMatchObject({ label: "Claude Code", state: "active" });
    await waitFor(() => f.runtime.specs.some((spec) => spec.labels?.["household.pet"] === "claude"), 10_000);
    expect(f.runtime.specs.find((spec) => spec.labels?.["household.pet"] === "claude")!.image).toBe("household-agent-claude-code-tmux");
    expect(contexts.has("household-agent-claude-code-tmux")).toBe(true);
    expect(contexts.get("household-agent-claude-code-tmux")).toBeUndefined();
    contexts.clear();
    // A sign-in boots the same image, by its name alone.
    expect((await f.api("POST", "/api/sources/claude-signin/signin", { key: "claude-fixture" }))!.status).toBe(201);
    await waitFor(() => f.runtime.specs.some((spec) => spec.name.startsWith("household-utility-")), 5000);
    const vm = f.runtime.specs.find((spec) => spec.name.startsWith("household-utility-"))!;
    expect(vm.image).toBe("household-agent-claude-code-tmux");
    expect(vm.env).toMatchObject({ HOME: "/home/agent", HOUSEHOLD_UTILITY: "signin" });
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("without the lock-first path a start whose bundled plugins have no folder (a checkout's copy without its source) has Claude Code fail, in words; its bots kept, never launched", async () => {
  const f = await householdFixture();
  await f.config.addPet(FIXTURE.house, "claude", { title: "Claude", agent: "claude-code-tmux", key: "fake" });
  const daemon = await f.start({ plugins: { bundled: releaseBundled(), compiled: false } });
  try {
    const plugins = ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; reason?: string }[] }).plugins;
    expect(plugins.find((each) => each.id === "claude-code")).toMatchObject({ state: "failed", reason: expect.stringContaining("Household does not know where its harness claude-code-tmux's image folder is") });
    expect(f.runtime.specs.some((spec) => spec.labels?.["household.pet"] === "claude")).toBe(false);
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("adoption (A.5): a start with a Claude bot running stops and relaunches nothing; its VM, spec and labels stay as they were", async () => {
  const f = await householdFixture();
  await f.config.addPet(FIXTURE.house, "claude", { title: "Claude", agent: "claude-code-tmux", key: "fake" });
  f.runtime.output = () => "READY";
  const container = `household.${FIXTURE.house}.claude`;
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
    // The start has made its first placement by now (startDaemon resolves after it).
    const plugin = ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string }[] }).plugins.find((each) => each.id === "claude-code")!;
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

/** A Household from v0.23.1 whose `claude-code` was a local plugin's id: its section says off; its record as `record` says. */
async function inheritedFixture(record: "removed" | "installed" | "none", seen = false) {
  const f = await householdFixture();
  await f.config.addPet(FIXTURE.house, "claude", { title: "Claude", agent: "claude-code-tmux", key: "fake" });
  // As v0.23.1's `house plugin disable claude-code` left it (its plugin-routes wrote this section for the local plugin).
  await f.config.setPlugin("claude-code", { enabled: false });
  const store = new SqliteStore(fixtureDatabase(f.paths.stateDir));
  try {
    if (record !== "none") store.plugins.put({ id: "claude-code", version: "0.1.0", digest: "f".repeat(64), grants: [], override: false, addedAt: 1 });
    if (record === "removed") store.plugins.markRemoved("claude-code", 2);
    // A Household that ran this release already, and whose owner turned Claude Code off themselves.
    if (seen) store.set(BUNDLED_SEEN_KEY, JSON.stringify(bundledPlugins().map((plugin) => bundledManifest(plugin)!.id).sort()));
  } finally { store.close(); }
  f.runtime.output = () => "READY";
  return f;
}
const claudeView = async (f: HouseholdFixture) => ((await f.api("GET", "/api/plugins"))!.body as { plugins: PluginView[] }).plugins.find((each) => each.id === "claude-code")!;

test("upgrade from v0.23.1 with a local claude-code turned off or removed: Household's own Claude Code stays off, said in status, doctor and the admin with the way out; the owner's own choice settles it", async () => {
  for (const [record, words] of [["removed", "a local plugin of the same id an older Household ran, since removed"], ["installed", "which is still installed but does not replace Household's own"], ["none", "an older Household, when this id was a local plugin's"]] as const) {
    const f = await inheritedFixture(record);
    const daemon = await f.start();
    try {
      // Not silently turned on: off, its bot waiting for it.
      const view = await claudeView(f);
      expect({ record, state: view.state, enabled: view.enabled }).toEqual({ record, state: "disabled", enabled: false });
      expect(view.inherited).toContain(words);
      expect(view.inherited).toContain("Turn it on with `house plugin enable claude-code` (Settings → Plugins), or keep it off with `house plugin disable claude-code`");
      expect(f.runtime.specs.some((spec) => spec.labels?.["household.pet"] === "claude")).toBe(false);
      const status = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
      const line = status.plugins!.find((each) => each.id === "claude-code")!;
      expect(pluginLine(line)).toBe(`plugin Claude Code: ${view.inherited}`);
      expect(pluginFindings(status)).toContainEqual({ ok: true, warning: true, text: `plugin Claude Code: ${view.inherited}` });
    } finally {
      await daemon.stop();
    }
    if (record !== "removed") continue;
    // Said again at the next start, until the owner decides.
    const again = await f.start();
    try {
      expect((await claudeView(f)).inherited).toContain(words);
      // The owner turns it on: on, nothing more said; turned off afterwards, it is their choice: nothing said either.
      expect((await f.api("POST", "/api/plugins/claude-code/enable", {}))!.status).toBe(200);
      expect(await claudeView(f)).toMatchObject({ state: "active" });
      expect((await claudeView(f)).inherited).toBeUndefined();
      // Settled by the owner's turning it on: a later off, even one written with Household stopped, is theirs.
      expect(f.read((store) => JSON.parse(store.get(INHERITED_OFF_KEY) ?? "{}") as unknown)).toEqual({});
      expect((await f.api("POST", "/api/plugins/claude-code/disable", {}))!.status).toBe(200);
      expect((await claudeView(f)).inherited).toBeUndefined();
    } finally {
      await again.stop();
    }
  }
}, 60_000);

test("a Household that ran Claude Code as its own already: an owner's enabled: false is theirs, nothing said", async () => {
  const f = await inheritedFixture("removed", true);
  const daemon = await f.start();
  try {
    const view = await claudeView(f);
    expect({ state: view.state, inherited: view.inherited }).toEqual({ state: "disabled", inherited: undefined });
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("upgrade from v0.23.1, whose VMs mounted the release's built-in skills directly: the Claude bot's VM is recreated for the new mount, its home and its Docker disk kept", async () => {
  const f = await householdFixture({ houseSkills: true });
  await f.config.addPet(FIXTURE.house, "claude", { title: "Claude", agent: "claude-code-tmux", key: "fake" });
  f.runtime.output = () => "READY";
  const container = `household.${FIXTURE.house}.claude`;
  // The VM as v0.23.1 launched it: the built-in skills mounted from the release's own folder (not the assembled one).
  const household = await f.config.load();
  const placed = placePets(withClaudeCode(), household).placed.filter((each) => each.pet === "claude");
  expect(placed).toHaveLength(1);
  f.pets.builtinSkillsFrom(() => BUILTIN_SKILLS);
  await f.pets.reconcile({ wanted: placed });
  const before = f.runtime.specs.find((each) => each.name === container)!;
  expect(before.mounts!.find((mount) => mount.target === "/opt/household/builtin-skills")!.source).toBe(BUILTIN_SKILLS);
  const homeOf = (spec: typeof before) => spec.mounts!.find((mount) => mount.target === "/home/agent");
  f.runtime.calls = [];
  const daemon = await f.start();
  try {
    await waitFor(() => f.runtime.specs.filter((each) => each.name === container).length === 2, 10_000);
    const after = f.runtime.specs.filter((each) => each.name === container).at(-1)!;
    // Recreated: the skills mount is the assembled folder now, so its identity is another.
    expect(after.mounts!.find((mount) => mount.target === "/opt/household/builtin-skills")!.source).not.toBe(BUILTIN_SKILLS);
    expect(after.labels?.["household.identity"]).not.toBe(before.labels?.["household.identity"]);
    // Kept: its home (the same volume) and its Docker disk (the same disk, never removed).
    expect(homeOf(after)).toEqual(homeOf(before));
    expect(homeOf(after)!.source).toBe(`household.${FIXTURE.house}.claude.home`);
    expect(after.labels?.["household.disk"]).toBe(before.labels?.["household.disk"]);
    expect(after.mounts!.find((mount) => mount.source === before.labels?.["household.disk"])).toBeDefined();
    expect(f.runtime.calls.filter((call) => call.startsWith("rm disk"))).toEqual([]);
    expect(f.runtime.containers.get(container)?.state).toBe("running");
  } finally {
    await daemon.stop();
  }
}, 30_000);
