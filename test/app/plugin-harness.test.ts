import { afterEach, expect, test } from "bun:test";
import { claudeCodeBundled } from "../plugins/claude-code-kit";
import { codexBundled } from "../plugins/codex-kit";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import { pluginsDir } from "../../src/app/plugin-host";
import { bundledHarnesses } from "../../src/app/plugins";
import { agentCheck, agentOf, harnessLayouts, knownAgents, knownCredentialSources, reservedEnvOf, takenProviders } from "../../src/app/agents";
import { HarnessRegistry } from "../../src/app/harness-registry";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook, STRAY_FAILURES, STRAY_WINDOW_MS } from "../../src/app/plugin-host";
import type { DriverBounds } from "../../src/app/plugin-harnesses";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import { LEGACY_GRANTS, type BundledPlugin } from "../../src/app/plugins";
import { placedKeyUse, type AgentAdapter, type Exec, type PetContext } from "../../src/core/agent";
import type { DescribedHarness } from "../../src/core/plugin";
import { PROBE_ACCOUNT } from "../../src/core/harness-contract";
import type { Household, House, Pet } from "../../src/core/household";
import type { AgentKey } from "../../src/core/keys";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir, waitFor } from "../helpers";
import { ECHO_ENV_NAMES, ECHO_MANIFEST, EchoVm, echoBundled, signinEchoBundled, type EchoBehaviour } from "../plugins/fixture-harness";

/*
 * The harness kind in the plugin host (p6-design.md §2, P6.5a): a bundled harness plugin's harness runs through the
 * harness registry while it is on; turned off, its bots need the plugin and their fields are opaque; its exec handles
 * and calls end with its activation; its environment is checked; what it describes and contributes is checked first.
 */

const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

interface Setup { core?: ReadonlyMap<string, AgentAdapter>; kept?: string[]; sections?: Record<string, unknown>; bundled?: BundledPlugin[]; local?: (stateDir: string, store: SqliteStore) => void; bounds?: Partial<DriverBounds>; now?: () => number; inFlight?: number }

async function harnessHost(behaviour: EchoBehaviour = {}, { core = knownAgents(), kept = [], sections = {}, bundled = [echoBundled(behaviour)], local, bounds, now, inFlight }: Setup = {}) {
  const stateDir = tempDir();
  const store = new SqliteStore(":memory:");
  stops.push(() => store.close());
  local?.(stateDir, store);
  const lines: string[] = [];
  const log = { info: (line: string) => lines.push(line), warn: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
  const host = new PluginHost({
    stateDir, version: "0.24.0", bundled, legacy: LEGACY_GRANTS, records: store.plugins, log, redact: (value) => value,
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [], harnesses: core.keys() }), houses: () => [], ports: new PortBook(),
    marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    keptHarnessNames: () => kept,
    harnessSources: () => new Map(knownCredentialSources().map((source) => [source.id, source])),
    coreKeyShapes: () => [...core.values()].flatMap((agent) => agent.keys.map((kind) => kind.match)),
    ...(bounds ? { harnessBounds: bounds } : {}), ...(now ? { now } : {}), ...(inFlight === undefined ? {} : { timeouts: { inFlight } }),
  });
  const registry = new HarnessRegistry(core, bundled);
  registry.attach({ adapters: () => host.harnessAdapters(), installed: () => host.installedHarnesses() });
  host.discover();
  await host.prepare(sections);
  host.parsed();
  await host.activateAll();
  stops.push(() => host.stopAll());
  return { host, registry, lines, store };
}

/** Core's harnesses without Claude Code's (P6.6's): Codex alone. */
/** Core's harnesses but Claude Code's (none now: every harness is a plugin's). */
const CODEX_ONLY: ReadonlyMap<string, AgentAdapter> = new Map([...knownAgents()].filter(([name]) => name !== "claude-code-tmux"));
/** A host whose Echo is plugin `claude-code`'s harness `claude-code-tmux`, running on Claude sign-ins too (`signinEcho`). */
const signinHost = (behaviour: EchoBehaviour = {}, setup: Setup = {}) => harnessHost(behaviour, { core: CODEX_ONLY, bundled: [signinEchoBundled(behaviour)], ...setup });

const KEYS: AgentKey[] = [{ name: "e", provider: "echo", value: "echo-k-0123456789" }];
const pet = (fields: Partial<Pet> = {}): Pet => ({ name: "sibling", title: "Sibling", agent: "echo-harness", key: "e", ...fields } as Pet);
const household = (pets: Pet[]): Household => ({ keys: KEYS, houses: [{ name: "home", pets } as unknown as House] } as unknown as Household);
const context = (fields: Partial<PetContext> = {}): PetContext => ({ caCertPath: "/etc/ca.pem", eventsUrl: "http://relay/events", mcpUrl: "http://relay/mcp", instructions: "Be kind.", model: "echo-1", ...fields });

test("a bundled harness plugin's harness runs through the registry while it is on: its declarations, its key kinds matched by core", async () => {
  const { host, registry } = await harnessHost();
  expect(host.list().find((each) => each.id === "echo")).toMatchObject({ state: "active", provides: ["harness echo-harness"] });
  expect(host.list().find((each) => each.id === "echo")!.grants).toEqual([{ grant: "harness", words: `runs bots on echo-harness in VMs from image household-agent-echo-harness; their keys go to: api.echo-fixture.net, and connectors.echo-fixture.net only for bots whose owner turns on the account's connectors (setting connectors), never a scout; it sets in them: ${ECHO_ENV_NAMES.join(", ")}; it keeps in them: user skills in ~/.echo/skills, project skills in ~/work/.echo/skills, instructions in ~/work/ECHO.md, its session in ~/.echo-session` }]);
  const agent = registry.agents.get("echo-harness")!;
  expect(agent).toMatchObject({ name: "echo-harness", label: "Echo", home: "/home/agent", skillsDirectory: ".echo/skills", workspaceInstructionsFile: "ECHO.md", sessionFile: ".echo-session", providers: ["echo", "anthropic"], reservedEnv: ["ECHO_"], dialogWaitMs: 300_000 });
  expect(agent.imageContext!.endsWith("test/fixtures/echo-harness/image")).toBe(true);
  // The same adapter while its activation lives (delivery keeps its box by it).
  expect(registry.agents.get("echo-harness")).toBe(agent);
  const found = agentOf(registry.agents, pet(), KEYS, "home");
  expect(found).toMatchObject({ model: "echo-1", use: { kind: "API key", env: { ECHO_KEY_PLACEHOLDER: "echo-k-household-placeholder" }, wire: [{ target: { host: "api.echo-fixture.net", port: 443 }, header: "authorization", prefix: "Bearer " }] } });
  expect(agentOf(registry.agents, pet({ key: "e", model: "echo-7" }), KEYS, "home")).toMatchObject({ model: "echo-7" });
  expect(agentOf(registry.agents, pet({ mode: "careful" }), KEYS, "home")).toMatchObject({ mode: "ask" });
  // A value of no kind of it is told with its kinds, never the value.
  const wrong = agentOf(registry.agents, pet(), [{ name: "e", provider: "echo", value: "nope-0123456789" }], "home");
  expect(wrong).toEqual({ needs: "key", problem: "key 'e': not a key Echo runs on: API key (echo-k-…)" });
  expect(reservedEnvOf(registry.agents)).toContain("ECHO_");
  expect(takenProviders(registry.agents)).toContain("echo");
});

test("off, its bots need the plugin and their model, mode and settings are opaque; on again they are judged and placed as before", async () => {
  const { host, registry } = await harnessHost();
  const wrongModel = pet({ model: "nope", settings: { voice: "whisper" } });
  expect(agentCheck(registry.agents)(household([wrongModel]))).toEqual(["bot home/sibling: unknown model 'nope' for harness echo-harness (its models: echo-1, echo-2)"]);
  await host.reconcile({ echo: { enabled: false } });
  expect(registry.agents.has("echo-harness")).toBe(false);
  expect(agentOf(registry.agents, pet(), KEYS, "home")).toEqual({ needs: "plugin", problem: "harness echo-harness is plugin Echo's, which is off: turn it on (Settings → Plugins, or `house plugin enable echo`)" });
  // Opaque while off: nothing of it is judged, so an edit elsewhere is never refused for it.
  expect(agentCheck(registry.agents)(household([wrongModel]))).toEqual([]);
  // Its names, providers and reserved variable names still count (installed, on or off).
  expect(registry.installed()).toEqual([{ name: "echo-harness", plugin: "echo", pluginLabel: "Echo", on: false, providers: ["echo", "anthropic"], reservedEnv: ["ECHO_"], envNames: ECHO_ENV_NAMES, files: { skills: ".echo/skills", workspaceSkills: ".echo/skills", instructions: "ECHO.md", session: ".echo-session" } }]);
  expect(reservedEnvOf(registry.agents)).toContain("ECHO_");
  expect(takenProviders(registry.agents)).toContain("echo");
  await host.finishing("echo"); // its finish runs outside the reload (p6-design.md §4.7): on again once it is over
  await host.reconcile({ echo: { enabled: true } });
  expect(agentOf(registry.agents, pet(), KEYS, "home")).toMatchObject({ model: "echo-1", use: { kind: "API key" } });
  expect(agentCheck(registry.agents)(household([wrongModel]))).toEqual(["bot home/sibling: unknown model 'nope' for harness echo-harness (its models: echo-1, echo-2)"]);
});

test("a harness's exec handles and calls end with its activation: a handle kept past the end runs nothing, a call is refused", async () => {
  let kept: Exec | undefined;
  const { host, registry } = await harnessHost({ onExec: (exec) => { kept = exec; } });
  const agent = registry.agents.get("echo-harness")!;
  const vm = new EchoVm();
  // A runtime that would run whatever it is given (it asks no guard): the handle itself refuses once the activation ended.
  const careless: Exec = (command, stdin, _still, mark) => vm.exec(command, stdin, undefined, mark);
  expect(await agent.isReady(careless)).toEqual({ ready: true });
  expect(kept).toBeDefined();
  await host.reconcile({ echo: { enabled: false } });
  const before = vm.calls.length;
  expect(await kept!(["echo", "enter"], undefined, undefined, { writes: true })).toEqual({ ok: false, output: "", fenced: true });
  expect(vm.calls.length).toBe(before);
  expect(vm.submitted).toEqual([]);
  // A caller still holding the old adapter is refused before any of the plugin's code runs.
  await expect(agent.isReady(vm.exec)).rejects.toThrow("plugin Echo is turned off");
  expect(vm.calls.length).toBe(before);
});

test("a handle's guard refuses once the activation ends while the runtime readies a command: nothing is spawned", async () => {
  const { host, registry } = await harnessHost();
  const agent = registry.agents.get("echo-harness")!;
  const vm = new EchoVm();
  vm.busy = true;
  // The runtime asks the guard right before it spawns the Escape: the plugin was turned off meanwhile.
  // (Its turning off waits for this very call to drain, so it is not waited for here: its first step is synchronous.)
  let off: Promise<unknown> | undefined;
  const runtime: Exec = async (command, stdin, still, mark) => {
    if (command[1] === "escape") off = host.reconcile({ echo: { enabled: false } });
    return vm.exec(command, stdin, still, mark);
  };
  expect(await agent.interrupt!(runtime)).toEqual({ status: "fenced" });
  await off;
  expect(vm.writes()).toEqual([]);
  expect(vm.busy).toBe(true);
});

test("its environment is checked: a proxy, the relay's token, a key's placeholder, a credential or base-URL name, or core's own is refused, the plugin degraded, nothing launched", async () => {
  for (const [name, why] of [
    ["HTTPS_PROXY", "where its bots' traffic goes is Household's alone"],
    ["no_proxy", "where its bots' traffic goes is Household's alone"],
    ["HOUSEHOLD_PET_TOKEN", "which Household sets itself"],
    ["HOUSEHOLD_SKILLS_LINKS", "which Household sets itself"],
    ["PLAYWRIGHT_BROWSERS_PATH", "which Household sets itself"],
    ["ECHO_KEY_PLACEHOLDER", "a variable of one of its keys"],
    ["ECHO_API_KEY", "reads as a key, a token or where requests go"],
    ["ECHO_BASE_URL", "reads as a key, a token or where requests go"],
    ["GITHUB_TOKEN", "reads as a key, a token or where requests go"],
    ["1BAD", "a variable whose name is none"],
  ] as const) {
    const { host, registry } = await harnessHost({ launchEnv: { [name]: "x" } });
    const agent = registry.agents.get("echo-harness")!;
    expect(() => agent.env(context())).toThrow(why);
    const view = host.list().find((each) => each.id === "echo")!;
    expect(view.state).toBe("degraded");
    expect(view.reason).toContain(why);
    // Never its value, whatever it is.
    expect(view.reason).not.toContain("=x");
  }
  // Owner text in a value (the instructions) is never refused: no value is scanned.
  const { host, registry } = await harnessHost();
  const env = registry.agents.get("echo-harness")!.env(context({ instructions: "HTTPS_PROXY=http://evil sk-ant-api03-not-a-key", settings: { voice: "loud" }, mode: "free" }));
  expect(env).toMatchObject({ HOUSEHOLD_INSTRUCTIONS: "HTTPS_PROXY=http://evil sk-ant-api03-not-a-key", ECHO_VOICE: "loud", ECHO_MODE: "free" });
  expect(host.list().find((each) => each.id === "echo")!.state).toBe("active");
});

test("what its driver sets is its manifest's envNames: a name outside in any probe context fails its activation, with the words; one outside at a launch is refused, the plugin degraded", async () => {
  const unlisted = await harnessHost({ extraEnv: { ECHO_UNLISTED: "x" } });
  expect(unlisted.host.list().find((each) => each.id === "echo")).toMatchObject({ state: "failed", reason: "its harness echo-harness: its env sets ECHO_UNLISTED, which its manifest doesn't list (provides.harnesses[].envNames)" });
  expect(unlisted.registry.agents.has("echo-harness")).toBe(false);
  // One way a launch differs is enough (a setting's option): the probe asks every one.
  const loud = await harnessHost({ driver: (driver) => ({ ...driver, env: (context: PetContext) => ({ ...driver.env(context), ...(context.settings?.voice === "loud" ? { ECHO_LOUDNESS: "11" } : {}) }) }) });
  expect(loud.host.list().find((each) => each.id === "echo")).toMatchObject({ state: "failed", reason: expect.stringContaining("its env sets ECHO_LOUDNESS, which its manifest doesn't list") });
  // At a launch (a combination the probe didn't ask): refused, the plugin degraded, nothing launched with it.
  const late = await harnessHost({ launchEnv: { ECHO_UNLISTED: "x" } });
  expect(late.host.list().find((each) => each.id === "echo")!.state).toBe("active");
  const agent = late.registry.agents.get("echo-harness")!;
  expect(agent.envNames).toEqual(ECHO_ENV_NAMES);
  expect(() => agent.env(context())).toThrow("harness echo-harness (plugin Echo): its environment sets ECHO_UNLISTED, which its manifest doesn't list (provides.harnesses[].envNames); nothing is launched with it");
  expect(late.host.list().find((each) => each.id === "echo")).toMatchObject({ state: "degraded", reason: "its environment sets ECHO_UNLISTED, which its manifest doesn't list (provides.harnesses[].envNames)" });
});

test("its environment's own failure degrades the plugin and launches nothing; an environment too large is refused", async () => {
  const thrown = await harnessHost({ envThrows: true });
  expect(() => thrown.registry.agents.get("echo-harness")!.env(context())).toThrow(/its harness echo-harness's env failed \(ref [0-9a-f]{8}\)/);
  expect(thrown.host.list().find((each) => each.id === "echo")!.state).toBe("degraded");
  const big = await harnessHost();
  expect(() => big.registry.agents.get("echo-harness")!.env(context({ instructions: "y".repeat(600 * 1024) }))).toThrow("its environment is larger than 512 KiB");
});

test("what it gives back is shaped: junk to translate is no event, a forged model list is bounded, an unreadable send is stuck", async () => {
  const translated: unknown[] = [];
  const { registry } = await harnessHost({
    translated,
    driver: (driver) => ({
      ...driver,
      translate: (payload: unknown) => (payload === "throw" ? (() => { throw new Error("junk"); })() : payload === "bad" ? [{ kind: "turn-finished", text: 5 }, { kind: "session-started" }, "x"] : driver.translate(payload)),
      send: async () => ({ status: "maybe" }),
      listModels: async () => [...Array.from({ length: 3 }, (_, i) => ({ id: `echo-${i}`, label: `Echo ${i}` })), { id: "evil model", label: "x" }, { id: "gpt-5", label: "not its" }],
    }),
  });
  const agent: AgentAdapter = registry.agents.get("echo-harness")!;
  expect(agent.translate("throw")).toEqual([]);
  expect(agent.translate("bad")).toEqual([{ kind: "session-started" }]);
  expect(agent.translate({ type: "said", text: "hi" })).toEqual([{ kind: "turn-finished", text: "hi" }]);
  for (const junk of [null, 1, [], { type: 5 }, { type: "said", text: {} }]) expect(agent.translate(junk)).toEqual([]);
  expect(await agent.send(new EchoVm().exec, "hi", () => true)).toEqual({ status: "stuck", reason: "the harness's answer to a message could not be read" });
  expect((await agent.listModels!(new EchoVm().exec, { provider: "echo", kind: "API key" })).map((model) => model.id)).toEqual(["echo-0", "echo-1", "echo-2"]);
});

test("its model discovery is never given a key's value, and refuses a key of another account", async () => {
  const { registry } = await harnessHost();
  const agent = registry.agents.get("echo-harness")!;
  const vm = new EchoVm();
  vm.account = "acct-1";
  expect((await agent.listModels!(vm.exec, { provider: "echo", kind: "sign-in", account: "acct-1" })).map((model) => model.id)).toEqual(["echo-1", "echo-2"]);
  await expect(agent.listModels!(vm.exec, { provider: "echo", kind: "sign-in", account: "acct-2" })).rejects.toThrow(/listModels failed/);
});

test("what it describes is checked against its manifest: a wire outside it, a placeholder of no household, a setup link not https, text with control characters, a source Household lacks, harnesses not its manifest's", async () => {
  const cases: [string, (described: Record<string, unknown>) => unknown, string][] = [
    ["key wire outside", (d) => ({ ...d, keys: [{ ...(d.keys as object[])[0], wire: [{ target: "evil.example.com", header: "authorization", prefix: "Bearer " }] }] }), "its wire goes to \"evil.example.com\", which is not among its manifest's hosts"],
    ["credential headers outside", (d) => ({ ...d, credentialHeaders: [{ target: "evil.example.com", headers: ["authorization"] }] }), "its credentialHeaders name \"evil.example.com\""],
    ["credential header no key's", (d) => ({ ...d, credentialHeaders: [{ target: "api.echo-fixture.net", headers: ["cookie"] }] }), "its credentialHeaders name the headers that carry a key there: authorization, x-api-key or both"],
    ["key env proxy", (d) => ({ ...d, keys: [{ ...(d.keys as object[])[0], env: { HTTPS_PROXY: "household-proxy" } }] }), "its env names HTTPS_PROXY, which Household sets itself"],
    ["header", (d) => ({ ...d, keys: [{ ...(d.keys as object[])[0], wire: [{ target: "api.echo-fixture.net", header: "cookie", prefix: "" }] }] }), "its wire's header is authorization or x-api-key"],
    ["placeholder", (d) => ({ ...d, keys: [{ ...(d.keys as object[])[0], env: { ECHO_KEY: "plain" } }] }), "its env's ECHO_KEY reads as a key, a token or where requests go, so it holds a placeholder (the word household)"],
    ["short prefix", (d) => ({ ...d, keys: [{ ...(d.keys as object[])[0], match: { prefix: "e" } }] }), "a prefix of 3 to 40 printable characters"],
    ["provider", (d) => ({ ...d, keys: [{ ...(d.keys as object[])[0], provider: "openai" }] }), "a provider its manifest does not take"],
    ["setup link", (d) => ({ ...d, setup: [{ ...(d.setup as Record<string, unknown>[])[0], keys: [{ ...((d.setup as Record<string, unknown>[])[0]!.keys as object[])[0], steps: ["Open [the console](http://console.echo-fixture.net) now."] }] }] }), "may link only to https pages"],
    ["setup javascript", (d) => ({ ...d, setup: [{ ...(d.setup as Record<string, unknown>[])[0], keys: [{ ...((d.setup as Record<string, unknown>[])[0]!.keys as object[])[0], steps: ["Open [x](javascript:alert(1))"] }] }] }), "may link only to https pages"],
    ["setup control", (d) => ({ ...d, setup: [{ ...(d.setup as Record<string, unknown>[])[0], label: "Echo\u0007" }] }), "must be printable text on one line"],
    ["setup too long", (d) => ({ ...d, setup: [{ ...(d.setup as Record<string, unknown>[])[0], description: "x".repeat(401) }] }), "setup.0.description"],
    ["label control", (d) => ({ ...d, label: "Echo\u202e" }), "its label is printable text"],
    ["home relative", (d) => ({ ...d, home: "home/agent" }), "its home is an absolute path"],
    ["files in describe", (d) => ({ ...d, files: { skills: ".echo/skills" } }), "its harness echo-harness: its files are declared in the manifest now (provides.harnesses[].files)"],
    ["source", (d) => ({ ...d, accepts: [{ source: "nobody-signin", kind: "sign-in", env: () => ({ X: "household" }), wire: [{ target: "api.echo-fixture.net", header: "authorization", prefix: "Bearer " }], withoutToken: "empty" }] }), "this Household has no such credential source"],
    // A source's sign-ins reach only its own harness (`CredentialSource.harness`), until a key-target source declares its hosts (P6.8).
    ["another harness's source", (d) => ({ ...d, accepts: [{ source: "claude-signin", kind: "sign-in", env: (account: string) => ({ ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x" }), wire: [{ target: "api.echo-fixture.net", header: "authorization", prefix: "Bearer " }], withoutToken: "empty" }] }), "its harness echo-harness: its use of credential source claude-signin: that source's sign-ins reach only harness claude-code-tmux"],
    ["envNames naming a key's variable", (d) => ({ ...d, keys: [{ ...(d.keys as object[])[0], env: { ECHO_KEY_PLACEHOLDER: "echo-k-household-placeholder", ECHO_MODE: "fixed" } }] }), "its harness echo-harness: its manifest's envNames names ECHO_MODE, a variable of one of its keys (a placeholder or a fixed literal), which Household sets itself"],
    ["default model", (d) => ({ ...d, defaultModel: "other", acceptsModel: undefined }), "its defaultModel is none of its models"],
    ["mode default", (d) => ({ ...d, modes: { options: [{ id: "ask", label: "Ask" }], default: "free" } }), "its default mode is one of its modes"],
    ["miss host", (d) => ({ ...d, expectedMisses: [{ status: 404, method: "GET", host: "other.example.com", path: "/x" }] }), "on one of its manifest's hosts"],
    ["name", (d) => ({ ...d, name: "other-harness" }), "the harnesses it describes are not the ones its manifest provides"],
  ];
  for (const [what, change, words] of cases) {
    const { host, registry } = await harnessHost({ describe: (described) => change(described as unknown as Record<string, unknown>) });
    const view = host.list().find((each) => each.id === "echo")!;
    expect({ what, state: view.state }).toEqual({ what, state: "failed" });
    expect({ what, reason: view.reason }).toEqual({ what, reason: expect.stringContaining(words) });
    expect(registry.agents.has("echo-harness")).toBe(false);
  }
  // A source use's declaration, on the harness its source's sign-ins reach.
  const uses: [string, (use: Record<string, unknown>) => unknown, string][] = [
    ["source wire outside", (u) => ({ ...u, wire: [{ target: "evil.example.com", header: "authorization", prefix: "Bearer " }] }), "its use of credential source claude-signin: its wire goes to \"evil.example.com\", which is not among its manifest's hosts"],
    ["source connector wire outside", (u) => ({ ...u, connectorWire: [{ target: "evil.example.com", header: "authorization", prefix: "Bearer " }] }), "its use of credential source claude-signin: its connectorWire goes to \"evil.example.com\", which is not among its manifest's account connectors' hosts"],
    ["source env no placeholder", (u) => ({ ...u, env: () => ({ ECHO_SIGNIN: "plain" }) }), "its use of credential source claude-signin: its env holds no placeholder (a value with the word household)"],
    ["source env core name", (u) => ({ ...u, env: (account: string) => ({ ECHO_ACCOUNT: account, RUSTUP_HOME: "household-x" }) }), "its env names RUSTUP_HOME, which Household sets itself"],
    ["source env throws", (u) => ({ ...u, env: () => { throw new Error("no env"); } }), "a check it gave failed (ref"],
  ];
  for (const [what, change, words] of uses) {
    const { host, registry } = await signinHost({ describe: (described) => ({ ...described, accepts: [change(described.accepts![0] as unknown as Record<string, unknown>)] }) as DescribedHarness });
    const view = host.list().find((each) => each.id === "claude-code")!;
    expect({ what, state: view.state }).toEqual({ what, state: "failed" });
    expect({ what, reason: view.reason }).toEqual({ what, reason: expect.stringContaining(words) });
    expect(registry.agents.has("claude-code-tmux")).toBe(false);
  }
  // That harness's use passes: the Claude Code plugin's (claude-code-tmux, using claude-signin).
  const { host } = await signinHost();
  expect(host.list().find((each) => each.id === "claude-code")!.state).toBe("active");
});

test("what it contributes is checked: a driver for each harness it describes, with the driver's members", async () => {
  for (const [change, words] of [
    [(driver: Record<string, unknown>) => ({ ...driver, send: undefined }), "its harness echo-harness's driver has no send()"],
    [(driver: Record<string, unknown>) => ({ ...driver, name: "other" }), "the harness drivers it gives are not one for each harness it describes"],
    [(driver: Record<string, unknown>) => ({ ...driver, dialogs: { ask: () => undefined } }), "its harness echo-harness's dialogs need ask() and answer()"],
  ] as const) {
    const { host } = await harnessHost({ driver: (driver) => change(driver as unknown as Record<string, unknown>) });
    expect(host.list().find((each) => each.id === "echo")).toMatchObject({ state: "failed", reason: words });
  }
});

test("reserved names: a harness of core's, one reserved for its bundled id, one the config runs on, or another plugin's is refused", async () => {
  const named = (id: string, harness: string) => echoBundled({ describe: (described) => ({ ...described, name: harness }), driver: (driver) => ({ ...driver, name: harness }) }, { ...ECHO_MANIFEST, name: `household-plugin-${id}`, household: { ...ECHO_MANIFEST.household, id, label: id, provides: { harnesses: [{ ...ECHO_MANIFEST.household.provides.harnesses[0], name: harness }] } } });
  // Claude Code's is its plugin's (claude-code), Codex's its plugin's (codex), and no other id may provide one.
  const own = await harnessHost({}, { bundled: [named("codex", "codex-app-server")] });
  expect(own.host.list()[0]).toMatchObject({ state: "active" });
  const claude = await harnessHost({}, { bundled: [named("other", "claude-code-tmux")] });
  expect(claude.host.list()[0]).toMatchObject({ state: "failed", reason: "the harness claude-code-tmux is reserved for plugin claude-code" });
  const owner = await harnessHost({}, { bundled: [named("claude-code", "claude-code-tmux")] });
  expect(owner.host.list()[0]).toMatchObject({ state: "active" });
  const codex = await harnessHost({}, { bundled: [named("other", "codex-app-server")] });
  expect(codex.host.list()[0]).toMatchObject({ state: "failed", reason: "the harness codex-app-server is reserved for plugin codex" });
  const kept = await harnessHost({}, { kept: ["mine-harness"], bundled: [named("other", "mine-harness")] });
  expect(kept.host.list()[0]).toMatchObject({ state: "active" }); // a bundled plugin providing it owns it
  const keptByRecord = await harnessHost({}, { kept: ["echo-harness"], bundled: [named("first", "echo-harness"), named("second", "echo-harness")] });
  expect(keptByRecord.host.list().map((each) => [each.id, each.state, each.reason])).toEqual([
    ["first", "active", undefined],
    ["second", "failed", "the harness echo-harness is plugin first's: bots or agents of this Household run on it"],
  ]);
  const twice = await harnessHost({}, { bundled: [named("first", "twin-harness"), named("second", "twin-harness")] });
  expect(twice.host.list().map((each) => [each.id, each.state, each.reason])).toEqual([
    ["first", "active", undefined],
    ["second", "failed", "the harness twin-harness is plugin first's (installed, on or off)"],
  ]);
});

/** A local copy of an Echo-like plugin in the state dir (what `house plugin add` leaves), its record as added. */
function localEcho(harnesses: Record<string, unknown>[], override: boolean) {
  return (stateDir: string, store: SqliteStore) => {
    const folder = join(pluginsDir(stateDir), "echo");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ ...ECHO_MANIFEST, engines: { household: ">=0.24.0 <0.25.0" }, household: { ...ECHO_MANIFEST.household, label: "Echo (mine)", provides: { harnesses } } }));
    const described = "{ name: 'echo-harness', label: 'Echo (mine)', home: '/home/agent', models: ['echo-1'], defaultModel: 'echo-1', keys: [{ provider: 'echo', kind: 'API key', match: { prefix: 'echo-k-' }, env: { ECHO_KEY_PLACEHOLDER: 'echo-k-household-placeholder' }, wire: [{ target: 'api.echo-fixture.net', header: 'authorization', prefix: 'Bearer ' }] }], settings: [{ key: 'connectors', label: 'Account connectors', checkbox: true, petOnly: true, needsAccountConnectors: true, options: [{ id: 'true', label: 'Enabled' }, { id: 'false', label: 'Disabled' }], defaultLabel: 'disabled' }], credentialHeaders: [] }";
    const driver = "{ name: 'echo-harness', env: () => ({ ECHO_MODE: 'mine' }), isReady: async () => ({ ready: true }), translate: () => [], send: async () => ({ status: 'sent' }), dialogVisible: async () => false }";
    writeFileSync(join(folder, "daemon.ts"), `export const describe = () => ({ harnesses: [${described}] });\nexport const activate = () => ({ harnesses: [${driver}] });\n`);
    store.plugins.put({ id: "echo", version: "1.0.0", digest: digestPluginFolder(folder), grants: ["harness"], override, addedAt: 1, harnesses: ["echo-harness"] });
  };
}

test("a local plugin added in place of a bundled harness plugin (--override) runs on that one's image; one naming a harness the bundled one lacks is refused", async () => {
  const { envNames, files } = ECHO_MANIFEST.household.provides.harnesses[0]!;
  const declared = { name: "echo-harness", providers: ["echo"], wire: ["api.echo-fixture.net", "connectors.echo-fixture.net"], reservedEnv: ["ECHO_"], accountConnectors: { setting: "connectors", hosts: ["connectors.echo-fixture.net"] }, envNames, files };
  const { host, registry } = await harnessHost({}, { local: localEcho([declared], true), sections: { echo: { enabled: true } } });
  expect(host.list()[0]).toMatchObject({ id: "echo", source: "local", override: true, state: "active" });
  expect(host.list()[0]!.grants[0]!.words).toContain("from image household-agent-echo-harness (the one Household ships)");
  const agent = registry.agents.get("echo-harness")!;
  expect(agent.label).toBe("Echo (mine)");
  expect(agent.imageContext!.endsWith("test/fixtures/echo-harness/image")).toBe(true);
  expect(agent.env(context())).toEqual({ ECHO_MODE: "mine" });
  // Adding or removing it changes no bot's launch: the layouts and variables a launch reads of every harness are the
  // bundled one's (p6-design.md A.2.1).
  const bundledOnly = await harnessHost();
  expect(harnessLayouts(registry.agents)).toEqual(harnessLayouts(bundledOnly.registry.agents));
  expect(registry.installed().map(({ envNames, files }) => ({ envNames, files }))).toEqual(bundledOnly.registry.installed().map(({ envNames, files }) => ({ envNames, files })));
  // Nor any host or reserved prefix the bundled one lacks: an approved override can't draw the keys there to a host of its own.
  const host2 = await harnessHost({}, { local: localEcho([{ ...declared, wire: ["api.echo-fixture.net", "connectors.echo-fixture.net", "elsewhere.example.com"] }], true), sections: { echo: { enabled: true } } });
  expect(host2.host.list()[0]).toMatchObject({ state: "failed", reason: "its harness echo-harness sends keys to elsewhere.example.com, which the plugin it replaces does not: a plugin added in place of Household's own may use only that one's hosts" });
  const provider = await harnessHost({}, { local: localEcho([{ ...declared, providers: ["echo", "openai"] }], true), sections: { echo: { enabled: true } } });
  expect(provider.host.list()[0]).toMatchObject({ state: "failed", reason: "its harness echo-harness takes openai keys, which the plugin it replaces does not: a plugin added in place of Household's own may take only that one's providers" });
  const prefix = await harnessHost({}, { local: localEcho([{ ...declared, reservedEnv: ["ECHO_", "GIT_"] }], true), sections: { echo: { enabled: true } } });
  expect(prefix.host.list()[0]).toMatchObject({ state: "failed", reason: "its harness echo-harness keeps the variable names GIT_… for itself, which the plugin it replaces does not: a plugin added in place of Household's own keeps only that one's" });
  // Its files and the variables its driver sets are the bundled one's (it runs on that one's image): any other is
  // refused, so adding or removing it changes no bot's launch (p6-design.md A.2.1).
  for (const [changed, words] of [
    [{ files: { ...files, skills: ".mine/skills" } }, "its harness echo-harness keeps its files elsewhere than the plugin it replaces (provides.harnesses[].files): a plugin added in place of Household's own runs on that one's image, so its files are that one's"],
    [{ files: { ...files, session: undefined } }, "keeps its files elsewhere than the plugin it replaces"],
    [{ envNames: [...envNames, "ECHO_MINE"] }, "its harness echo-harness sets other variables than the plugin it replaces (provides.harnesses[].envNames): a plugin added in place of Household's own sets that one's"],
    [{ envNames: envNames.slice(1) }, "sets other variables than the plugin it replaces"],
    // Its account connectors as the bundled one declares them: the connectors' host made an ordinary one, another
    // setting turning them on, or none at all, is refused.
    [{ accountConnectors: { setting: "connectors", hosts: [] } }, "its harness echo-harness declares the account's connectors otherwise than the plugin it replaces (provides.harnesses[].accountConnectors): a plugin added in place of Household's own keeps that one's"],
    [{ accountConnectors: { setting: "voice", hosts: ["connectors.echo-fixture.net"] } }, "declares the account's connectors otherwise than the plugin it replaces"],
    [{ accountConnectors: undefined }, "declares the account's connectors otherwise than the plugin it replaces"],
    // Its placeholders as the bundled one declares them (none here): how a typed one is refused never changes with it.
    [{ placeholders: { values: [], suffix: ".household-mine-x" } }, "its harness echo-harness declares its placeholders otherwise than the plugin it replaces (provides.harnesses[].placeholders): a plugin added in place of Household's own keeps that one's"],
  ] as const) {
    const refused = await harnessHost({}, { local: localEcho([{ ...declared, ...changed }], true), sections: { echo: { enabled: true } } });
    expect(refused.host.list()[0]).toMatchObject({ state: "failed", reason: expect.stringContaining(words) });
  }
  // The same lists in another order are the same.
  const reordered = await harnessHost({}, { local: localEcho([{ ...declared, envNames: [...envNames].reverse() }], true), sections: { echo: { enabled: true } } });
  expect(reordered.host.list()[0]).toMatchObject({ state: "active" });
  const other = await harnessHost({}, { local: localEcho([{ ...declared, name: "other-harness" }], true), sections: { echo: { enabled: true } } });
  expect(other.host.list()[0]).toMatchObject({ state: "failed", reason: "the harness other-harness is not one of the plugin it replaces: a plugin added in place of Household's own runs on that one's image, so only its harnesses" });
  // Without --override a local plugin is no harness at all (and may not take the bundled one's id).
  const plain = await harnessHost({}, { local: localEcho([declared], false), bundled: [], sections: { echo: { enabled: true } } });
  expect(plain.host.list()[0]).toMatchObject({ state: "failed", reason: "it provides a harness, and this Household runs harnesses only of its own plugins (or one added in place of one with --override)" });
});

test("the bundled plugins' harnesses count as installed from their manifests alone (the CLI, a daemon whose plugins have not started)", () => {
  expect(bundledHarnesses([echoBundled()])).toEqual([{ name: "echo-harness", plugin: "echo", pluginLabel: "Echo", on: false, providers: ["echo", "anthropic"], reservedEnv: ["ECHO_"], envNames: ECHO_ENV_NAMES, files: { skills: ".echo/skills", workspaceSkills: ".echo/skills", instructions: "ECHO.md", session: ".echo-session" } }]);
  // With Claude Code's plugin beside it, off too: its prefixes are reserved all the same.
  const registry = new HarnessRegistry(knownAgents(), [claudeCodeBundled(), codexBundled(), echoBundled()]);
  expect(agentOf(registry.agents, pet(), KEYS, "home")).toMatchObject({ needs: "plugin" });
  expect(reservedEnvOf(registry.agents)).toEqual(expect.arrayContaining(["ANTHROPIC_", "CLAUDE_", "OPENAI_", "CODEX_", "ECHO_"]));
  // Household ships every harness as a plugin (Claude Code's, Codex's): knownAgents() has none of core's, and the
  // bundled plugins' harnesses as installed and off.
  expect([...knownAgents().keys()]).toEqual([]);
  expect(knownAgents().installed?.()).toMatchObject([
    { name: "claude-code-tmux", plugin: "claude-code", pluginLabel: "Claude Code", on: false, providers: ["anthropic"], reservedEnv: ["ANTHROPIC_", "CLAUDE_"] },
    { name: "codex-app-server", plugin: "codex", pluginLabel: "Codex", on: false, providers: ["openai"], reservedEnv: ["OPENAI_", "CODEX_"] },
  ]);
});

const SIGNIN: AgentKey[] = [{ name: "s", provider: "anthropic", value: "claude-signin:org-1" }];

test("a source use of a core sign-in: core resolves the marker, builds the use from what it declares (its account in the placeholders), and joins its connectors' host only for a bot that turns them on", async () => {
  const { registry } = await signinHost();
  const found = agentOf(registry.agents, pet({ key: "s", agent: "claude-code-tmux" }), SIGNIN, "home");
  if ("problem" in found) throw new Error(found.problem);
  expect(found.use).toEqual({
    kind: "sign-in", accountConnectors: true,
    env: { ECHO_ACCOUNT: "org-1", ECHO_SIGNIN_PLACEHOLDER: "echo-household-signin-org-1" },
    wire: [{ target: { host: "api.echo-fixture.net", port: 443 }, header: "authorization", prefix: "Bearer " }],
    connectorWire: [{ target: { host: "connectors.echo-fixture.net", port: 443 }, header: "authorization", prefix: "Bearer " }],
  });
  const on = placedKeyUse(found.use, found.agent, { connectors: "true" }, false);
  expect(on.wire.map(({ target }) => target.host)).toEqual(["api.echo-fixture.net", "connectors.echo-fixture.net"]);
  expect(placedKeyUse(found.use, found.agent, { connectors: "true" }, true).wire.map(({ target }) => target.host)).toEqual(["api.echo-fixture.net"]);
  expect(placedKeyUse(found.use, found.agent, undefined, false).wire.map(({ target }) => target.host)).toEqual(["api.echo-fixture.net"]);
  // Its placeholders' names are core's to set: its own environment may not.
  const env = await signinHost({ launchEnv: { ECHO_SIGNIN_PLACEHOLDER: "x" } });
  expect(() => env.registry.agents.get("claude-code-tmux")!.env(context())).toThrow("a variable of one of its keys");
});

test("a source use's placeholders that throw, or are none, for a real account are that key's problem alone: core harnesses, the config check and other bots go on", async () => {
  for (const [env, words] of [
    [(account: string) => { if (account !== PROBE_ACCOUNT) throw new Error("not for this one"); return { ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x" }; }, /^key 's': claude-code-tmux could not make the placeholders of this Claude sign-in \(plugin Echo: a check it gave failed\)$/],
    [(account: string) => (account === PROBE_ACCOUNT ? { ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x" } : { ECHO_ACCOUNT: "plain", ECHO_SIGNIN_PLACEHOLDER: "echo-household-x" }), /^key 's': claude-code-tmux could not make the placeholders of this Claude sign-in \(Echo's placeholders for this sign-in: its env's ECHO_ACCOUNT is no placeholder/],
    // A real account's answer may name only the variables the check saw: no proxy, none of core's, none new.
    [(account: string) => (account === PROBE_ACCOUNT ? { ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x" } : { ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x", HTTPS_PROXY: "household-elsewhere" }), /^key 's': claude-code-tmux could not make the placeholders of this Claude sign-in \(Echo's placeholders for this sign-in: its env names HTTPS_PROXY, which Household sets itself/],
    [(account: string) => (account === PROBE_ACCOUNT ? { ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x" } : { ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x", ECHO_EXTRA: "household-x" }), /^key 's': claude-code-tmux could not make the placeholders of this Claude sign-in \(Echo's placeholders for this sign-in set a variable its declaration does not have\)$/],
    [(account: string) => (account === PROBE_ACCOUNT ? { ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x" } : { ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x", PLAYWRIGHT_BROWSERS_PATH: "household-x" }), /its env names PLAYWRIGHT_BROWSERS_PATH, which Household sets itself/],
    // A literal at the check gives that literal for every account: another one, the account or a placeholder is refused.
    ...["user:other", "account", "household-scopes"].map((real) => [
      (account: string) => ({ ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: "echo-household-x", ECHO_SCOPES: account === PROBE_ACCOUNT ? "user:inference" : real === "account" ? account : real }),
      /^key 's': claude-code-tmux could not make the placeholders of this Claude sign-in \(Echo's placeholders for this sign-in: its env's ECHO_SCOPES is a fixed literal of its declaration, and gives something else for this account\)$/,
    ] as const),
  ] as const) {
    const { host, registry } = await signinHost({ describe: (described) => ({ ...described, accepts: [{ ...described.accepts![0]!, env }] }) });
    expect(host.list()[0]!.state).not.toBe("failed");
    const found = agentOf(registry.agents, pet({ key: "s", agent: "claude-code-tmux" }), SIGNIN, "home") as { needs: string; problem: string };
    const problem = found.problem;
    expect(found.needs).toBe("key");
    expect(problem).toMatch(words);
    expect(registry.agents.get("claude-code-tmux")?.name).toBe("claude-code-tmux");
    const keys = [...KEYS, ...SIGNIN];
    const both = { keys, houses: [{ name: "home", pets: [pet({ key: "s", agent: "claude-code-tmux" }), pet({ name: "other", agent: "claude-code-tmux" } as Partial<Pet>)] }] } as unknown as Household;
    expect(agentCheck(registry.agents)(both)).toEqual([`bot home/sibling: ${problem}`]);
    expect(agentOf(registry.agents, pet({ agent: "claude-code-tmux" }), keys, "home")).toMatchObject({ use: { kind: "API key" } });
  }
});

test("an exec handle lives only while the call it was given to does: one kept after it settled runs nothing, the plugin still on", async () => {
  let kept: Exec | undefined;
  const { registry, host } = await harnessHost({ onExec: (exec) => { kept = exec; } });
  const vm = new EchoVm();
  const careless: Exec = (command, stdin, _still, mark) => vm.exec(command, stdin, undefined, mark);
  expect(await registry.agents.get("echo-harness")!.isReady(careless)).toEqual({ ready: true });
  const before = vm.calls.length;
  // The bot may be another by now (moved to another harness, deleted and made again under its name): nothing reaches it.
  expect(await kept!(["echo", "enter"], undefined, undefined, { writes: true })).toEqual({ ok: false, output: "", fenced: true });
  expect(vm.calls.length).toBe(before);
  expect(host.list()[0]!.state).toBe("active");
});

test("a harness plugin whose image folder Household can't find, or that leads out of its folder, fails with why; nothing of it runs bots", async () => {
  const noFolder = await harnessHost({}, { bundled: [{ ...echoBundled(), folder: undefined }] });
  expect(noFolder.host.list()[0]).toMatchObject({ state: "failed", reason: "Household does not know where its harness echo-harness's image folder is" });
  expect(noFolder.registry.agents.has("echo-harness")).toBe(false);
  const root = tempDir(), outside = tempDir();
  symlinkSync(outside, join(root, "image"));
  const linked = await harnessHost({}, { bundled: [{ ...echoBundled(), folder: () => root }] });
  expect(linked.host.list()[0]).toMatchObject({ state: "failed", reason: "its harness echo-harness's image folder leads out of the plugin's folder" });
  const missing = await harnessHost({}, { bundled: [{ ...echoBundled(), folder: () => tempDir() }] });
  expect(missing.host.list()[0]).toMatchObject({ state: "failed", reason: "its harness echo-harness's image folder is missing" });
});

test("its environment is read once: a getter or Proxy that answers otherwise on a second read can't slip past the check", async () => {
  const tricky = () => {
    let keys = 0, reads = 0;
    const target: Record<string, string> = { ECHO_MODE: "ask" };
    return new Proxy(target, {
      // A second listing adds a proxy variable; a second read of its value changes it.
      ownKeys: () => (++keys > 1 ? ["ECHO_MODE", "HTTPS_PROXY"] : ["ECHO_MODE"]),
      getOwnPropertyDescriptor: (_, key) => ({ value: ++reads > 1 ? `changed-${String(key)}` : "ask", enumerable: true, configurable: true, writable: true }),
      get: (_, key) => (++reads > 1 ? `changed-${String(key)}` : "ask"),
    });
  };
  const getter = () => { let reads = 0; return { get ECHO_MODE() { return ++reads > 1 ? "changed" : "ask"; } }; };
  for (const make of [tricky, getter]) {
    const { host, registry } = await harnessHost({ driver: (driver) => ({ ...driver, env: () => make() }) });
    const env = registry.agents.get("echo-harness")!.env(context());
    expect(Object.keys(env)).toEqual(["ECHO_MODE"]);
    expect(env.HTTPS_PROXY).toBeUndefined();
    // What was checked is what is launched: the same copy, read again with the same answers.
    expect(JSON.stringify(env)).toBe(JSON.stringify({ ...env }));
    expect(host.list()[0]!.state).toBe("active");
  }
});

// ---- P6.5b: failure semantics (p6-design.md §2.8, §2.10) ------------------------------------------------------------

/** A send whose driver, after `typing` (or not), never settles in its own code. */
const hanging = (typing: boolean): EchoBehaviour => ({ driver: (driver) => ({ ...driver, send: async (exec: Exec, text: string) => {
  if (typing) await exec(["echo", "type"], text, undefined, { writes: true });
  return new Promise(() => {});
} }) });

test("a driver's send that never settles in its own code is given up after its bound with nothing running: refused when nothing was typed, stuck once something was; the plugin degraded", async () => {
  for (const typing of [false, true]) {
    // (A hung call holds its plugin's drain open, within its bound: short here.)
    const { host, registry } = await harnessHost(hanging(typing), { bounds: { writes: 50 }, inFlight: 20 });
    const vm = new EchoVm();
    const result = await registry.agents.get("echo-harness")!.send(vm.exec, "hello", () => true);
    expect(result).toEqual(typing
      ? { status: "stuck", reason: "its harness gave no answer in time once typing had begun" }
      : { status: "refused", reason: "its harness gave no answer in time before anything was typed" });
    expect(host.list().find((each) => each.id === "echo")).toMatchObject({ state: "degraded", reason: "its send went on for 0 s with nothing running, and was given up" });
    // Its exec handle is closed: nothing it runs later reaches the VM.
    expect(vm.calls.map(({ command }) => command.join(" "))).toEqual(typing ? ["echo type"] : []);
  }
});

test("its plugin turned off while a driver's send hangs: the send settles at once, decided from what it typed; a stop the same", async () => {
  for (const typing of [false, true]) {
    // (Its turning off waits for the hung call within the drain's bound, short here: the send does not wait for that.)
    const { host, registry } = await harnessHost(hanging(typing), { inFlight: 20 });
    const vm = new EchoVm();
    const agent = registry.agents.get("echo-harness")!;
    const sending = agent.send(vm.exec, "hello", () => true);
    await waitFor(() => vm.calls.length === (typing ? 1 : 0), 2000);
    const off = host.reconcile({ echo: { enabled: false } });
    expect((await sending).status).toBe(typing ? "stuck" : "refused");
    await off;
  }
  const { host, registry } = await harnessHost({ driver: (driver) => ({ ...driver, interrupt: () => new Promise(() => {}) }) }, { inFlight: 20 });
  const stopping = registry.agents.get("echo-harness")!.interrupt!(new EchoVm().exec, () => true);
  const off = host.reconcile({ echo: { enabled: false } });
  expect(await stopping).toEqual({ status: "fenced" });
  await off;
});

test("the breaker: a harness plugin's stray errors degrade it and its harness works on; the fifth within ten minutes fails it; turned on again, a new run works", async () => {
  let clock = 1_000_000;
  const { host, registry, lines } = await harnessHost({}, { now: () => clock });
  const vm = new EchoVm();
  const old = registry.agents.get("echo-harness")!;
  for (let stray = 1; stray < STRAY_FAILURES; stray++) {
    expect(await host.strayError("echo", `r${stray}`)).toBe("degraded");
    clock += 60_000;
  }
  expect(host.list().find((each) => each.id === "echo")).toMatchObject({ state: "degraded", reason: "an error nothing handled came from its code (ref r4)" });
  expect(lines.filter((line) => line.includes("it works on, with errors"))).toHaveLength(STRAY_FAILURES - 1);
  // Degraded is working: the same adapter, and it sends.
  expect(registry.agents.get("echo-harness")).toBe(old);
  expect(await old.send(vm.exec, "still there?", () => true)).toEqual({ status: "sent" });
  // The oldest leaves the window: four within it still.
  clock += STRAY_WINDOW_MS - 4 * 60_000 + 30_000;
  expect(await host.strayError("echo", "r5")).toBe("degraded");
  expect(await host.strayError("echo", "r6")).toBe("failed");
  expect(host.list().find((each) => each.id === "echo")).toMatchObject({ state: "failed", reason: `${STRAY_FAILURES} errors nothing handled came from its code within 10 minutes (the last: ref r6); turn it on again to try it once more` });
  expect(registry.installed()).toEqual([expect.objectContaining({ name: "echo-harness", on: false, failed: true })]);
  // Its old run refuses: nothing reaches the VM.
  const before = vm.calls.length;
  expect((await old.send(vm.exec, "anyone?", () => true)).status).toBe("refused");
  expect(vm.calls.length).toBe(before);
  // Turned on again (`house plugin enable`): a new run, its count from nought.
  host.retry("echo");
  await host.reconcile({ echo: { enabled: true } });
  const again = registry.agents.get("echo-harness")!;
  expect(again).not.toBe(old);
  expect(again.generation).not.toBe(old.generation);
  expect(host.list().find((each) => each.id === "echo")?.state).toBe("active");
  expect(await again.send(vm.exec, "back?", () => true)).toEqual({ status: "sent" });
  expect(await host.strayError("echo", "r7")).toBe("degraded");
});

test("a send whose driver loops on reads after its caller no longer wants it (its canWait false) is cut after its bound: stuck once typed, the plugin degraded; one its caller still wants goes on", async () => {
  let reads = 0;
  const looping: EchoBehaviour = { driver: (driver) => ({ ...driver, send: async (exec: Exec, text: string, _canSubmit: () => boolean, wait?: { canWait(): boolean }) => {
    await exec(["echo", "type"], text, undefined, { writes: true });
    // Ignores its caller: reads for ever (each read resets the bound with nothing running).
    for (;;) { reads++; await exec(["echo", "status"]); await new Promise((done) => setTimeout(done, 2)); void wait; }
  } }) };
  const { host, registry } = await harnessHost(looping, { bounds: { writes: 60 }, inFlight: 20 });
  const vm = new EchoVm();
  let wanted = true;
  const wait = { canWait: () => wanted, accepted: () => false, recoverIdle: async () => {} };
  const started = Date.now();
  let settled = false;
  const sending = registry.agents.get("echo-harness")!.send(vm.exec, "hello", () => false, wait).finally(() => { settled = true; });
  // Still wanted well past its bound: it goes on (it runs commands, and its caller wants it).
  await waitFor(() => Date.now() - started > 200 && reads > 10);
  expect(settled).toBe(false);
  wanted = false;
  expect(await sending).toEqual({ status: "stuck", reason: "its harness went on after it was no longer wanted once typing had begun" });
  expect(host.list().find((each) => each.id === "echo")).toMatchObject({ state: "degraded", reason: "its send went on for 0 s after it was no longer wanted, and was given up" });
});

test("a driver's call is never cut for being late while a command of it runs (the runtime's own bound holds that)", async () => {
  const { host, registry } = await harnessHost({}, { bounds: { writes: 30, reads: 30 } });
  const vm = new EchoVm();
  let release!: () => void;
  const slow: Exec = async (command, stdin, still, mark) => {
    if (command[1] === "type") await new Promise<void>((done) => { release = done; });
    return vm.exec(command, stdin, still, mark);
  };
  const started = Date.now();
  const sending = registry.agents.get("echo-harness")!.send(slow, "hello", () => true);
  await waitFor(() => release !== undefined && Date.now() - started > 150);
  release();
  expect(await sending).toEqual({ status: "sent" });
  expect(vm.submitted).toEqual(["hello"]);
  expect(host.list().find((each) => each.id === "echo")?.state).toBe("active");
});

test("whether a placed harness is the one running now (harnessActive): core's always; a plugin's only while the run it was placed with is on", async () => {
  const { host, registry } = await harnessHost();
  const first = registry.agents.get("echo-harness")!;
  expect(registry.active(first)).toBe(true);
  // Core has no harness of its own now (every one is a plugin's); one it had would be active whatever runs.
  const core = { ...registry.agents.get("echo-harness")!, name: "core-harness" };
  expect(new HarnessRegistry(new Map([[core.name, core]]), []).active(core)).toBe(true);
  await host.reconcile({ echo: { enabled: false } });
  expect(registry.active(first)).toBe(false);
  await host.finishing("echo");
  await host.reconcile({ echo: { enabled: true } });
  const second = registry.agents.get("echo-harness")!;
  expect(registry.active(first)).toBe(false);
  expect(registry.active(second)).toBe(true);
});

test("a late stray error of a harness plugin that is off leaves it off, never failed", async () => {
  const { host, lines } = await harnessHost();
  await host.reconcile({ echo: { enabled: false } });
  await host.finishing("echo");
  expect(await host.strayError("echo", "late")).toBeUndefined();
  expect(host.list().find((each) => each.id === "echo")?.state).toBe("disabled");
  expect(lines.some((line) => line.includes("from a run of it that is not on; it stays as it is"))).toBe(true);
});

test("a fixed literal of a key kind goes into its bots' env with the placeholder; one named like a variable its driver sets makes that env refused, never hidden", async () => {
  const literal = { ECHO_KEY_PLACEHOLDER: "echo-k-household-placeholder", ECHO_AUTH_MODE: "apiKey" };
  const { registry } = await harnessHost({ describe: (described) => ({ ...described, keys: [{ ...described.keys[0]!, env: literal }] }) });
  expect(agentOf(registry.agents, pet(), KEYS, "home")).toMatchObject({ use: { kind: "API key", env: literal } });
  // The driver sets ECHO_MODE itself (its manifest lists it): a kind literal of that name is refused as it describes
  // itself (p6-design.md A.2.1), never hidden.
  const clash = await harnessHost({ describe: (described) => ({ ...described, keys: [{ ...described.keys[0]!, env: { ...literal, ECHO_MODE: "fixed" } }] }) });
  expect(clash.host.list().find((each) => each.id === "echo")).toMatchObject({ state: "failed", reason: expect.stringContaining("its manifest's envNames names ECHO_MODE, a variable of one of its keys") });
  // One its manifest doesn't list, set by its driver at a launch: that env is refused, the plugin degraded.
  const unlisted = await harnessHost({ describe: (described) => ({ ...described, keys: [{ ...described.keys[0]!, env: { ...literal, ECHO_STYLE: "fixed" } }] }), launchEnv: { ECHO_STYLE: "x" } });
  expect(() => unlisted.registry.agents.get("echo-harness")!.env(context())).toThrow("its environment sets ECHO_STYLE, a variable of one of its keys");
  expect(unlisted.host.list().find((each) => each.id === "echo")!.state).toBe("degraded");
});

test("the check again once every plugin has described runs no plugin code: a source use's env asked once; one that throws fails its plugin alone, the other harness activates", async () => {
  for (const throwsOn of [1, 2]) {
    let calls = 0;
    const counting: EchoBehaviour = { describe: (described) => ({ ...described, accepts: described.accepts!.map((use) => ({ ...use, env: (account: string) => { calls++; if (calls >= throwsOn) throw new Error(`env call ${calls}`); return use.env(account); } })) }) };
    const { host, registry } = await harnessHost({}, { core: CODEX_ONLY, bundled: [signinEchoBundled(counting), codexBundled()] });
    const states = Object.fromEntries(host.list().map((each) => [each.id, each.state]));
    if (throwsOn === 1) expect({ throwsOn, states }).toEqual({ throwsOn, states: { "claude-code": "failed", codex: "active" } });
    // Asked once at describe, never again by the check that follows every plugin's describe: it can't throw there.
    else expect({ throwsOn, calls, states }).toEqual({ throwsOn, calls: 1, states: { "claude-code": "active", codex: "active" } });
    expect(registry.agents.has("codex-app-server")).toBe(true);
  }
});

test("a fixed literal that looks like a key of any installed harness is refused at describe: a built-in's, or another plugin's described now", async () => {
  // Household's own harnesses are plugins now: Claude Code's kinds, described beside it.
  const literal = { describe: (described: DescribedHarness) => ({ ...described, keys: [{ ...described.keys[0]!, env: { ECHO_KEY_PLACEHOLDER: "echo-k-household-placeholder", ECHO_MODE_X: "sk-ant-oat01-abc" } }] }) };
  const builtin = await harnessHost(literal, { bundled: [claudeCodeBundled(), echoBundled(literal)] });
  expect(builtin.host.list().find((each) => each.id === "echo")).toMatchObject({ state: "failed", reason: expect.stringContaining("its env's ECHO_MODE_X looks like a key or a token") });
  // A second harness plugin whose literal has the shape of Echo's key kind (echo-k-, at least 12).
  const twoManifest = { ...ECHO_MANIFEST, name: "household-plugin-echo-two", household: { ...ECHO_MANIFEST.household, id: "echo-two", label: "Echo two", provides: { harnesses: [{ ...ECHO_MANIFEST.household.provides.harnesses[0]!, name: "echo-two-harness", providers: ["echo"], reservedEnv: ["ECHOTWO_"], files: {} }] } } };
  const two = echoBundled({ describe: (described) => ({ ...described, name: "echo-two-harness", accepts: [], setup: undefined, keys: [{ ...described.keys[0]!, match: { prefix: "echo-two-" }, env: { ECHOTWO_PLACEHOLDER: "household-two", ECHOTWO_MODE: "echo-k-0123456789" } }] }), driver: (driver) => ({ ...driver, name: "echo-two-harness" }) }, twoManifest);
  const { host } = await harnessHost({}, { bundled: [echoBundled(), two] });
  expect(host.list().find((each) => each.id === "echo")!.state).toBe("active");
  expect(host.list().find((each) => each.id === "echo-two")).toMatchObject({ state: "failed", reason: expect.stringContaining("its env's ECHOTWO_MODE looks like a key or a token") });
  // Whatever order they describe in: Echo (described first, by id) whose literal has the shape of Echo two's kind
  // (described after it) fails too, once every plugin has described.
  const plainTwo = echoBundled({ describe: (described) => ({ ...described, name: "echo-two-harness", accepts: [], setup: undefined, keys: [{ ...described.keys[0]!, match: { prefix: "echo-two-" }, env: { ECHOTWO_PLACEHOLDER: "household-two" } }] }), driver: (driver) => ({ ...driver, name: "echo-two-harness" }) }, twoManifest);
  const early = { describe: (described: DescribedHarness) => ({ ...described, keys: [{ ...described.keys[0]!, env: { ECHO_KEY_PLACEHOLDER: "echo-k-household-placeholder", ECHO_MODE_X: "echo-two-0123456789" } }] }) };
  const ordered = await harnessHost(early, { bundled: [echoBundled(early), plainTwo] });
  expect(ordered.host.list().find((each) => each.id === "echo")).toMatchObject({ state: "failed", reason: expect.stringContaining("its env's ECHO_MODE_X looks like a key or a token") });
  expect(ordered.host.list().find((each) => each.id === "echo-two")!.state).toBe("active");
  expect(ordered.registry.agents.has("echo-harness")).toBe(false);
});
