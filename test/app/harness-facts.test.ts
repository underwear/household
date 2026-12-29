import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentCheck, agentOf, expectedMissesOf, harnessLayouts, keyKind, knownAgents, knownCredentialSources, placePets, setupCatalogOf, typedKeyProblem, type HarnessMap, type PlacedPet } from "../../src/app/agents";
import { describedHarnesses, HarnessHolder, readBundled } from "../../src/app/bundled-kinds";
import { HarnessRegistry } from "../../src/app/harness-registry";
import { harnessImages } from "../../src/app/harness-images";
import { imageSources, imageStatuses, imageStatusLine } from "../../src/app/agent-images";
import { doctor } from "../../src/app/doctor";
import { resolvePaths } from "../../src/infra/paths";
import { keyViews, petKeys } from "../../src/app/keys";
import { configCheck, configWarnings, knownChannelKinds, knownPlatforms } from "../../src/app/kinds";
import { PetPlane, skillLinks } from "../../src/app/pet-plane";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook, pluginsDir } from "../../src/app/plugin-host";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import { bundledHarnesses, bundledManifest, LEGACY_GRANTS, type BundledPlugin } from "../../src/app/plugins";
import { CLAUDE_IMAGE, claudeCodeBundled, claudeCodeTmux, withClaudeCode } from "../plugins/claude-code-kit";
import { CODEX_IMAGE, codexAppServer, codexBundled } from "../plugins/codex-kit";
import { utilityProblem } from "../../src/core/credential-source";
import type { AgentAdapter, HarnessFacts } from "../../src/core/agent";
import type { Household, House, Pet } from "../../src/core/household";
import type { AgentKey } from "../../src/core/keys";
import { CONFIG_VERSION } from "../../src/infra/config-migrations";
import { ConfigStore } from "../../src/infra/config-store";
import { HouseSkills } from "../../src/infra/house-skills";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";
import { ECHO_MANIFEST, echoBundled, type EchoBehaviour } from "../plugins/fixture-harness";
import { FakeRuntime } from "./fake-runtime";

/*
 * Harness facts without the daemon (p6-design.md A.2, P6.5c2's gate rows): what the CLI and house doctor judge with is
 * what the daemon judges with, from the same maker; with a harness's plugin off its manifest still says its names,
 * variables, files and image; credential sources are found by id whatever harness runs.
 */

const stops: (() => unknown)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); });

/** The bundled plugins as Household ships its harnesses (Claude Code's, Codex's), and the Echo fixture beside them. */
const SHIPPED = (): BundledPlugin[] => [claudeCodeBundled(), codexBundled(), echoBundled()];
/** Household's own harness plugins alone. */
const HARNESSES = (): BundledPlugin[] => [claudeCodeBundled(), codexBundled()];

/** The daemon's side: a plugin host with Claude Code's, Codex's and the Echo plugin, their harnesses through a registry over `core`. */
async function daemonSide(bundled: BundledPlugin[] = SHIPPED(), sections: Record<string, unknown> = {}, core: ReadonlyMap<string, AgentAdapter> = knownAgents(), local?: (stateDir: string, store: SqliteStore) => void) {
  const stateDir = tempDir();
  const store = new SqliteStore(":memory:");
  stops.push(() => store.close());
  local?.(stateDir, store);
  const log = { info: () => {}, warn: () => {}, error: () => {} };
  const host = new PluginHost({
    stateDir, version: "0.24.0", bundled, legacy: LEGACY_GRANTS, records: store.plugins, log, redact: (value) => value,
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [], harnesses: core.keys() }), houses: () => [], ports: new PortBook(),
    marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin, keptHarnessNames: () => [],
    harnessSources: () => new Map(knownCredentialSources().map((source) => [source.id, source])),
    coreKeyShapes: () => [...core.values()].flatMap((agent) => agent.keys.map((kind) => kind.match)),
    coreLayouts: () => harnessLayouts(core, []),
  });
  const registry = new HarnessRegistry(core, bundled);
  registry.attach({ adapters: () => host.harnessAdapters(), installed: () => host.installedHarnesses() });
  host.discover();
  await host.prepare(sections);
  host.parsed();
  await host.activateAll();
  stops.push(() => host.stopAll());
  return { host, registry };
}

/** The CLI's side: the bundled plugins read against the config's sections, their facts made (`describedHarnesses`). */
async function offlineSide(bundled: BundledPlugin[] = SHIPPED(), sections: Record<string, unknown> = {}, core: HarnessMap = knownAgents()) {
  return describedHarnesses(await readBundled(sections, bundled), bundled, core);
}


const KEYS: AgentKey[] = [
  { name: "e", provider: "echo", value: "echo-k-0123456789" },
  { name: "short", provider: "echo", value: "echo-k-1" },
  { name: "wrong", provider: "echo", value: "nope-0123456789" },
  { name: "claude", provider: "anthropic", value: "sk-ant-oat01-fixture-0123456789" },
  { name: "signin", provider: "anthropic", value: "claude-signin:org-1" },
  { name: "chatgpt", provider: "openai", value: "codex-chatgpt:acct-1" },
  { name: "openai", provider: "openai", value: "sk-proj-fixture-0123456789" },
];
const pet = (fields: Partial<Pet>): Pet => ({ name: "sibling", title: "Sibling", agent: "echo-harness", key: "e", ...fields } as Pet);
const household = (pets: Pet[], house: Partial<House> = {}): Household => ({ keys: KEYS, houses: [{ name: "home", pets, channels: [], people: { owners: [] }, network: { allow: [] }, ...house } as unknown as House] } as unknown as Household);
/** A placement as both sides tell it: everything but the adapter object. */
const placement = (agents: HarnessMap, given: Household) => {
  const { placed, unavailable } = placePets(agents, given);
  return { placed: placed.map(({ agent, instructions: _instructions, ...rest }: PlacedPet<HarnessFacts>) => ({ harness: agent.name, ...rest })), unavailable };
};
const PETS: Pet[] = [
  pet({ name: "a" }), pet({ name: "b", model: "echo-7" }), pet({ name: "c", model: "nope" }), pet({ name: "d", model: "echo-2", reasoningEffort: "high" }),
  pet({ name: "e2", model: "echo-1", reasoningEffort: "high" }), pet({ name: "f", mode: "careful" }), pet({ name: "g", mode: "loud" }),
  pet({ name: "h", settings: { voice: "loud" } }), pet({ name: "i", settings: { voice: "quiet" } }), pet({ name: "j", key: "short" }), pet({ name: "k", key: "wrong" }),
  pet({ name: "l", key: "signin" }), pet({ name: "m", agent: "claude-code-tmux", key: "claude", model: "opus" }), pet({ name: "n", agent: "codex-app-server", key: "chatgpt" }),
  pet({ name: "o", agent: "nobody-harness" }),
];

test("offline equals daemon: with a bundled harness plugin on, key kinds, typed-key refusals, setup, expected misses, placement and the config check's verdicts are the daemon's", async () => {
  const { registry } = await daemonSide();
  const daemon = registry.agents;
  const offline = await offlineSide();
  expect(offline.has("echo-harness")).toBe(true);
  expect(offline.installed!()).toEqual(daemon.installed!());
  // `house key ls`: each key's kind.
  for (const key of KEYS) expect({ key: key.name, kind: keyKind(offline, key) }).toEqual({ key: key.name, kind: keyKind(daemon, key) });
  // `house key add`: a marker or a placeholder refused, a key taken, the same words.
  for (const value of ["claude-signin:org-9", " codex-chatgpt:acct-2 ", "echo-k-household-placeholder", "echo-k-0123456789", "sk-ant-oat01-household-placeholder", "plain"]) {
    expect({ value, problem: typedKeyProblem(offline, value) }).toEqual({ value, problem: typedKeyProblem(daemon, value) });
  }
  expect(typedKeyProblem(offline, "echo-k-household-placeholder")).toContain("the placeholder Household gives bots");
  // Onboarding's catalog, `house logs`' expected misses.
  expect(setupCatalogOf(offline)).toEqual(setupCatalogOf(daemon));
  expect(setupCatalogOf(offline).providers.map(({ id }) => id)).toContain("echo");
  expect(expectedMissesOf(offline)).toEqual(expectedMissesOf(daemon));
  expect(expectedMissesOf(offline)).toContainEqual({ status: 404, method: "GET", host: "api.echo-fixture.net", path: "/v1/settings" });
  // `house doctor`'s placement lines, over the table.
  const all = household(PETS);
  expect(placement(offline, all)).toEqual(placement(daemon, all));
  expect(placement(offline, all).unavailable.map(({ pet }) => pet)).toEqual(["c", "e2", "g", "i", "j", "k", "l", "o"]);
  // The CLI's config check: a wrong model refused, a right one saved, as the daemon's check says.
  const check = (agents: HarnessMap, given: Household) => configCheck(agents, undefined, knownPlatforms, knownChannelKinds)(given);
  expect(check(offline, household([pet({ model: "nope" })]))).toEqual(check(daemon, household([pet({ model: "nope" })])));
  expect(check(offline, household([pet({ model: "nope" })]))).toEqual(["bot home/sibling: unknown model 'nope' for harness echo-harness (its models: echo-1, echo-2)"]);
  expect(check(offline, household([pet({ model: "echo-7" })]))).toEqual([]);
  expect(check(daemon, household([pet({ model: "echo-7" })]))).toEqual([]);
});

test("offline with the plugin off: its bots opaque to the config check, its image still listed, a typed sign-in refused with no harness accepting it", async () => {
  const offline = await offlineSide(SHIPPED(), { echo: { enabled: false } });
  expect(offline.has("echo-harness")).toBe(false);
  expect(offline.installed!().find((each) => each.plugin === "echo")).toMatchObject({ name: "echo-harness", plugin: "echo", on: false, envNames: expect.arrayContaining(["ECHO_MODE"]), files: { skills: ".echo/skills" } });
  expect(agentOf(offline, pet({ model: "nope" }), KEYS, "home")).toMatchObject({ needs: "plugin" });
  expect(agentCheck(offline)(household([pet({ model: "nope" })]))).toEqual([]);
  // `house images`: every bundled harness's image, on or off.
  expect(harnessImages(knownAgents().values(), SHIPPED(), bundledManifest, () => false)).toEqual([
    { harness: "claude-code-tmux (plugin off)", image: "household-agent-claude-code-tmux", context: CLAUDE_IMAGE },
    { harness: "codex-app-server (plugin off)", image: "household-agent-codex-app-server", context: CODEX_IMAGE },
    { harness: "echo-harness (plugin off)", image: "household-agent-echo-harness", context: expect.stringMatching(/test\/fixtures\/echo-harness\/image$/) },
  ]);
  expect(harnessImages([], [echoBundled()], bundledManifest)[0]!.harness).toBe("echo-harness");
  // No harness accepting Claude's sign-ins here at all (Claude Code's plugin off, Echo off): still refused when typed.
  const none = await offlineSide(SHIPPED(), { "claude-code": { enabled: false }, echo: { enabled: false } });
  expect([...none.keys()]).toEqual(["codex-app-server"]);
  expect(typedKeyProblem(none, "claude-signin:org-1")).toBe("that value is how Household refers to a Claude sign-in it keeps itself, not a key: sign in through Household instead (on the Keys page of the admin, or with the sign-in command `house help` lists)");
  // Its kind is its source's label, as `house key ls` says it.
  expect(keyKind(none, KEYS.find((key) => key.name === "signin")!)).toBe("Claude sign-in");
});

test("a bundled plugin whose describe fails the check reads as failed offline, with the check's words; its harness unknown, its bots kept as the daemon keeps them", async () => {
  const broken: EchoBehaviour = { describe: (described) => ({ ...described, files: { skills: ".echo/skills" } }) };
  const offline = await offlineSide([echoBundled(broken)]);
  expect(offline.has("echo-harness")).toBe(false);
  expect(offline.installed!()).toMatchObject([{ name: "echo-harness", on: false, failed: true, problem: "its harness echo-harness: its files are declared in the manifest now (provides.harnesses[].files)" }]);
  expect(agentOf(offline, pet({}), KEYS, "home")).toMatchObject({ needs: "plugin", kept: "Echo" });
  const { host } = await daemonSide([echoBundled(broken)]);
  expect(host.list()[0]).toMatchObject({ state: "failed", reason: "its harness echo-harness: its files are declared in the manifest now (provides.harnesses[].files)" });
});

test("the CLI's harnesses are read once, before any check: reading them first is a programming error, and an edit awaits the read", async () => {
  const holder = new HarnessHolder();
  expect(() => holder.agents.get("echo-harness")).toThrow("the harnesses were read before the bundled plugins were");
  expect(() => agentCheck(holder.agents)(household([pet({})]))).toThrow("the harnesses were read before the bundled plugins were");
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, `version: ${CONFIG_VERSION}\nkeys: {}\n`);
  // Unprepared, the check throws for the edit; prepared, the read fills the holder first and the edit is judged with it.
  const unprepared = new ConfigStore(path, knownChannelKinds, [], configCheck(holder.agents));
  await expect(unprepared.createHouse("work")).rejects.toThrow("the harnesses were read before the bundled plugins were");
  let reads = 0;
  const prepare = async () => { reads++; if (!holder.filled) holder.fill(await offlineSide()); };
  const store = new ConfigStore(path, knownChannelKinds, [], configCheck(holder.agents), undefined, prepare);
  await store.createHouse("work");
  // An Echo key, written by hand (the CLI and the admin write Anthropic's and OpenAI's until the harnesses move).
  writeFileSync(path, readFileSync(path, "utf8").replace("keys: {}", "keys:\n  e: {provider: echo, value: echo-k-0123456789}"));
  await store.addPet("work", "sibling", { agent: "echo-harness", key: "e", model: "echo-2" });
  await expect(store.updatePet("work", "sibling", { model: "nope" })).rejects.toThrow("bot work/sibling: unknown model 'nope' for harness echo-harness (its models: echo-1, echo-2)");
  expect(reads).toBe(3);
  expect(holder.filled).toBe(true);
});

test("a new secret on a variable an installed harness whose plugin is off sets is refused at write, naming it; one already there is warned", async () => {
  const offline = await offlineSide(SHIPPED(), { echo: { enabled: false } });
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, `version: ${CONFIG_VERSION}\nkeys: {}\n`);
  const before = new ConfigStore(path, knownChannelKinds, []);
  await before.createHouse("work");
  await before.addSecret("work", "mode", { hosts: ["mode.example.com"], env: "ECHO_VOICE", value: "a-secret-value-1234" });
  const checked = new ConfigStore(path, knownChannelKinds, [], configCheck(offline));
  await expect(checked.addSecret("work", "other", { hosts: ["mode.example.com"], env: "MCP_TOOL_TIMEOUT", value: "a-secret-value-1234" })).rejects.toThrow("workspace work: secret other: its variable MCP_TOOL_TIMEOUT is one harness Claude Code sets itself: give it another variable");
  await expect(checked.addSecret("work", "echo", { hosts: ["mode.example.com"], env: "ECHO_MODE", value: "a-secret-value-1234" })).rejects.toThrow("workspace work: secret echo: its variable ECHO_MODE is one harness Echo sets itself: give it another variable");
  await expect(checked.addSecret("work", "plain", { hosts: ["mode.example.com"], env: "PLAIN_SETTING", value: "a-secret-value-1234" })).resolves.toBeDefined();
  expect(configWarnings(knownPlatforms(), offline, await checked.load())).toContain("workspace work: secret mode: its variable ECHO_VOICE is one harness Echo sets itself, so bots on Echo get the harness's value, not the secret's placeholder: give it another variable");
  // The daemon's registry with the plugin off says the same.
  const { registry } = await daemonSide(SHIPPED(), { echo: { enabled: false } });
  expect(configWarnings(knownPlatforms(), registry.agents, await checked.load())).toContain("workspace work: secret mode: its variable ECHO_VOICE is one harness Echo sets itself, so bots on Echo get the harness's value, not the secret's placeholder: give it another variable");
});

const TRANSPORT = { host: "host.microsandbox.internal", proxyPort: 3128, relayPort: 8080, tokenFor: ({ pet }: { pet: string }) => `token-${pet}` };

/** A built-in bot's launch, as a fresh plane launches it with the registry's layouts: its env and labels. */
async function builtInLaunch(agents: HarnessMap, bundled: BundledPlugin[] = SHIPPED(), agent: AgentAdapter = claudeCodeTmux) {
  const runtime = new FakeRuntime();
  runtime.output = () => "READY";
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT, new HouseSkills(tempDir()));
  plane.useLayouts(() => harnessLayouts(agents, bundledHarnesses(bundled)));
  const placed: PlacedPet = { house: "work", pet: "sibling", agent, model: "opus", mode: "bypassPermissions", key: "k", keyUse: { kind: "API key", env: { ANTHROPIC_API_KEY: "household-key" }, wire: [] } };
  await plane.reconcile({ wanted: [placed] });
  const spec = runtime.specs.find((each) => each.name === "household.work.sibling")!;
  return { env: spec.env!, launch: spec.labels?.["household.launch"], envLabel: spec.labels?.["household.env"] };
}

test("skill links stable: toggling a harness plugin off and on leaves a built-in bot's launch unchanged; the built-ins' links are main's", async () => {
  // Main's string, from the two built-ins in registry order, which sorting by name keeps.
  expect(skillLinks(".claude/skills", true)).toEqual({ HOUSEHOLD_SKILLS_DIRECTORY: ".claude/skills", HOUSEHOLD_SKILLS_LINKS: ".claude/skills:.agents/skills", HOUSEHOLD_WORKSPACE_SKILLS: "work/.agents/skills", HOUSEHOLD_WORKSPACE_SKILLS_LINKS: "work/.claude/skills" });
  expect((await builtInLaunch(knownAgents(), HARNESSES())).env.HOUSEHOLD_SKILLS_LINKS).toBe(".claude/skills:.agents/skills");
  const { host, registry } = await daemonSide();
  const on = await builtInLaunch(registry.agents);
  // The installed harness's own folders are linked too, sorted by name with the built-ins'.
  expect(on.env.HOUSEHOLD_SKILLS_LINKS).toBe(".claude/skills:.agents/skills:.echo/skills");
  await host.reconcile({ echo: { enabled: false } });
  expect(registry.agents.has("echo-harness")).toBe(false);
  expect(await builtInLaunch(registry.agents)).toEqual(on);
  await host.reconcile({ echo: { enabled: true } });
  expect(registry.agents.has("echo-harness")).toBe(true);
  expect(await builtInLaunch(registry.agents)).toEqual(on);
  expect(on.launch).toBeDefined();
});

test("the Keys page with a sign-in's harness off: its provider taken, its source and sign-in details shown; the setup catalog offers its sign-in", async () => {
  // Claude Code's plugin off: no harness on accepts Claude sign-ins, its manifest takes anthropic.
  const { registry } = await daemonSide([claudeCodeBundled()], { "claude-code": { enabled: false } });
  expect(registry.agents.has("claude-code-tmux")).toBe(false);
  expect(registry.agents.installed!()).toMatchObject([{ name: "claude-code-tmux", on: false, providers: ["anthropic"] }]);
  const signin = { email: "owner@example.com", orgName: "Org", expiresAt: 1 };
  const views = keyViews(registry.agents, { daemon: {}, keys: KEYS.filter((key) => key.name === "signin"), houses: [] } as unknown as Household, undefined, (key) => (key.name === "signin" ? signin : undefined));
  expect(views).toEqual([expect.objectContaining({ name: "signin", provider: "anthropic", kind: "Claude sign-in", source: "claude-signin", signin: expect.objectContaining({ email: "owner@example.com", orgName: "Org" }) })]);
  expect(views[0]!.problem).toBeUndefined();
  const catalog = setupCatalogOf(registry.agents);
  expect(catalog.methods).toContainEqual(expect.objectContaining({ id: "claude-signin", provider: "anthropic", input: expect.objectContaining({ kind: "signin", source: "claude-signin" }) }));
  // Offered under its provider, its steps naming its harness by its plugin's label.
  expect(catalog.providers).toContainEqual(expect.objectContaining({ id: "anthropic", harness: "claude-code-tmux", harnessLabel: "Claude Code" }));
  expect(catalog.methods.find((method) => method.id === "claude-signin")!.steps[0]).toBe("Household starts Claude Code's own sign-in for you and shows its link.");
});

test("a sign-in VM's env: a proxy or a credential- or endpoint-like name refused, a relative home refused; one setting HOME or HOUSEHOLD_UTILITY gets core's value", async () => {
  const utility = { image: "claude-code-tmux", home: "/home/agent", env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } };
  expect(utilityProblem(utility)).toBeUndefined();
  // The Claude sign-in plugin's VMs, as its manifest declares them.
  expect(utilityProblem({ image: "claude-code-tmux", home: "/home/agent", env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" } })).toBeUndefined();
  for (const [env, words] of [
    [{ HTTPS_PROXY: "http://elsewhere:3128" }, "its sign-in VM's env names HTTPS_PROXY, which Household sets itself (or which steers its traffic)"],
    [{ no_proxy: "*" }, "its sign-in VM's env names no_proxy, which Household sets itself"],
    [{ HOUSEHOLD_PET_TOKEN: "x" }, "its sign-in VM's env names HOUSEHOLD_PET_TOKEN, which Household sets itself"],
    [{ ANTHROPIC_API_KEY: "household" }, "its sign-in VM's env names ANTHROPIC_API_KEY, which reads as a key, a token or where requests go"],
    [{ ANTHROPIC_BASE_URL: "x" }, "its sign-in VM's env names ANTHROPIC_BASE_URL, which reads as a key, a token or where requests go"],
    [{ "1BAD": "x" }, "its sign-in VM's env names a variable whose name is none"],
    [{ CLAUDE_MODE: "a\nb" }, "its sign-in VM's env's CLAUDE_MODE is not printable text"],
  ] as const) expect(utilityProblem({ ...utility, env })).toStartWith(words);
  expect(utilityProblem({ ...utility, home: "home/agent" })).toBe("its sign-in VM's home is an absolute path in the guest, without ..");
  expect(utilityProblem({ ...utility, home: "/home/../etc" })).toBe("its sign-in VM's home is an absolute path in the guest, without ..");
  // Core's after the source's: HOME, the proxies and HOUSEHOLD_UTILITY are core's whatever the source's env says.
  const runtime = new FakeRuntime();
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT);
  const vm = await plane.runUtility({ name: "claude-code-tmux", context: "/contexts/claude", home: "/home/agent" }, { house: "household-auth", pet: "u-1" }, { HOME: "/elsewhere", HOUSEHOLD_UTILITY: "evil", CLAUDE_MODE: "kept" }, { utility: "renew" });
  const spec = runtime.specs.find((each) => each.name === "household-utility-u-1")!;
  expect(spec.image).toBe("household-agent-claude-code-tmux");
  expect(spec.env).toEqual({ CLAUDE_MODE: "kept", HOME: "/home/agent", HTTPS_PROXY: "http://household:token-u-1@host.microsandbox.internal:3128", https_proxy: "http://household:token-u-1@host.microsandbox.internal:3128", NO_PROXY: "host.microsandbox.internal", no_proxy: "host.microsandbox.internal", HOUSEHOLD_UTILITY: "renew" });
  // One image per harness name: a bot of that harness and its sign-in VMs share it.
  expect(runtime.calls.filter((call) => call === "build household-agent-claude-code-tmux")).toHaveLength(1);
  await vm.close();
});

/** A local plugin in place of the bundled Echo (`--override`), its manifest's harness `declared`, its code `daemon`. */
function localEcho(declared: Record<string, unknown>, daemon = "export const describe = () => ({ harnesses: [{ name: 'echo-harness', label: 'Echo (mine)', home: '/home/agent', models: ['echo-1'], defaultModel: 'echo-1', keys: [{ provider: 'echo', kind: 'API key', match: { prefix: 'echo-k-' }, env: { ECHO_KEY_PLACEHOLDER: 'echo-k-household-placeholder' }, wire: [{ target: 'api.echo-fixture.net', header: 'authorization', prefix: 'Bearer ' }] }], settings: [{ key: 'connectors', label: 'Account connectors', checkbox: true, petOnly: true, needsAccountConnectors: true, options: [{ id: 'true', label: 'Enabled' }, { id: 'false', label: 'Disabled' }], defaultLabel: 'disabled' }], credentialHeaders: [] }] });\nexport const activate = () => ({ harnesses: [{ name: 'echo-harness', env: () => ({ ECHO_MODE: 'mine' }), isReady: async () => ({ ready: true }), translate: () => [], send: async () => ({ status: 'sent' }), dialogVisible: async () => false }] });\n") {
  return (stateDir: string, store: SqliteStore) => {
    const folder = join(pluginsDir(stateDir), "echo");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ ...ECHO_MANIFEST, engines: { household: ">=0.24.0 <0.25.0" }, household: { ...ECHO_MANIFEST.household, label: "Echo (mine)", provides: { harnesses: [declared] } } }));
    writeFileSync(join(folder, "daemon.ts"), daemon);
    store.plugins.put({ id: "echo", version: "1.0.0", digest: digestPluginFolder(folder), grants: ["harness"], override: true, addedAt: 1, harnesses: ["echo-harness"] });
  };
}

test("a local plugin harness's files reach only its own bots: other bots' skill links come from core's and the bundled manifests' alone", async () => {
  // The reviewer's case: an installed harness that is no bundled plugin's, keeping its skills in Claude Code's folder and
  // its project skills in the project's src.
  const mine = { name: "mine-harness", plugin: "mine", pluginLabel: "Mine", on: true, providers: ["echo"], reservedEnv: [], envNames: [], files: { skills: ".claude", workspaceSkills: "src" } };
  const agents: HarnessMap = Object.assign(new Map<string, AgentAdapter>([...knownAgents(), ["mine-harness", { ...claudeCodeTmux, name: "mine-harness", skillsDirectory: ".claude", workspaceSkillsDirectory: "src" }]]), { installed: () => [mine] });
  const builtIn = await builtInLaunch(agents, HARNESSES());
  expect(builtIn.env).toMatchObject({ HOUSEHOLD_SKILLS_LINKS: ".claude/skills:.agents/skills", HOUSEHOLD_WORKSPACE_SKILLS_LINKS: "work/.claude/skills" });
  expect(builtIn).toEqual(await builtInLaunch(knownAgents(), HARNESSES()));
  // Its own bots get its folders, as their own.
  const own = await builtInLaunch(agents, HARNESSES(), agents.get("mine-harness") as AgentAdapter);
  expect(own.env).toMatchObject({ HOUSEHOLD_SKILLS_DIRECTORY: ".claude", HOUSEHOLD_SKILLS_LINKS: ".claude/skills:.agents/skills:.claude", HOUSEHOLD_WORKSPACE_SKILLS_LINKS: "work/.claude/skills:work/src" });
});

test("adding, removing or failing a local harness plugin (an override) leaves a built-in bot's launch unchanged", async () => {
  const { envNames, files } = ECHO_MANIFEST.household.provides.harnesses[0]!;
  const declared = { name: "echo-harness", providers: ["echo"], wire: ["api.echo-fixture.net", "connectors.echo-fixture.net"], reservedEnv: ["ECHO_"], accountConnectors: { setting: "connectors", hosts: ["connectors.echo-fixture.net"] }, envNames, files };
  const bundledOnly = await daemonSide(SHIPPED(), { echo: { enabled: true } });
  const base = await builtInLaunch(bundledOnly.registry.agents);
  const added = await daemonSide(SHIPPED(), { echo: { enabled: true } }, knownAgents(), localEcho(declared));
  expect(added.host.list().find((each) => each.id === "echo")).toMatchObject({ source: "local", state: "active" });
  expect(await builtInLaunch(added.registry.agents)).toEqual(base);
  const failing = await daemonSide(SHIPPED(), { echo: { enabled: true } }, knownAgents(), localEcho(declared, "export const describe = () => { throw new Error('no'); };\n"));
  expect(failing.host.list().find((each) => each.id === "echo")).toMatchObject({ source: "local", state: "failed" });
  expect(await builtInLaunch(failing.registry.agents)).toEqual(base);
  const off = await daemonSide(SHIPPED(), { echo: { enabled: false } }, knownAgents(), localEcho(declared));
  expect(await builtInLaunch(off.registry.agents)).toEqual(base);
});

test("a harness's skills folder may overlap no other installed harness's paths or its own folder: refused at load", async () => {
  const echoWith = (files: Record<string, string>, id = "echo", name = "echo-harness", prefix = "ECHO_") => {
    const manifest = { ...ECHO_MANIFEST, name: `household-plugin-${id}`, household: { ...ECHO_MANIFEST.household, id, label: id, provides: { harnesses: [{ ...ECHO_MANIFEST.household.provides.harnesses[0]!, name, providers: ["echo"], reservedEnv: [prefix], files }] } } };
    return echoBundled({ describe: (described) => ({ ...described, name, setup: undefined, keys: [{ ...described.keys[0]!, match: { prefix: `${id}-k-` }, env: { [`${prefix}PLACEHOLDER`]: "household-x" } }] }), driver: (driver) => ({ ...driver, name, env: () => ({}) }) }, manifest);
  };
  for (const [files, words] of [
    [{ skills: ".claude" }, "its harness echo-harness keeps its user skills at .claude, which overlaps where harness claude-code-tmux keeps its files (provides.harnesses[].files.skills)"],
    [{ skills: ".claude/skills" }, "keeps its user skills at .claude/skills, which overlaps where harness claude-code-tmux keeps its files"],
    [{ skills: ".agents/skills/mine" }, "keeps its user skills at .agents/skills/mine, which overlaps where harness codex-app-server keeps its files"],
    [{ workspaceSkills: ".claude" }, "keeps its project skills at .claude, which overlaps where harness claude-code-tmux keeps its files (provides.harnesses[].files.workspaceSkills)"],
    [{ workspaceSkills: "AGENTS.md" }, "keeps its project skills at AGENTS.md, which overlaps where harness"],
  ] as const) {
    const { host } = await daemonSide([...HARNESSES(), echoWith(files)]);
    const echo = host.list().find((each) => each.id === "echo")!;
    expect({ files, state: echo.state, reason: echo.reason }).toEqual({ files, state: "failed", reason: expect.stringContaining(words) });
  }
  // Another plugin's harness, on or off, too; its own name's (an override's) never.
  const { host } = await daemonSide([echoBundled(), echoWith({ skills: ".echo/skills/two" }, "echo-two", "echo-two-harness", "ECHOTWO_")], { echo: { enabled: false } });
  expect(host.list().find((each) => each.id === "echo-two")).toMatchObject({ state: "failed", reason: expect.stringContaining("keeps its user skills at .echo/skills/two, which overlaps where harness echo-harness keeps its files") });
  expect((await daemonSide([echoWith({ skills: ".mine/skills", workspaceSkills: ".mine/skills" })])).host.list()[0]!.state).toBe("active");
});

test("a new secret under a prefix an installed harness keeps is refused at write, its plugin on or off, daemon and CLI alike; one already there is warned", async () => {
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, `version: ${CONFIG_VERSION}\nkeys: {}\n`);
  // Saved before the plugin was installed (no check then).
  const before = new ConfigStore(path, knownChannelKinds, []);
  await before.createHouse("work");
  await before.addSecret("work", "old", { hosts: ["tool.example.com"], env: "ECHO_OLD_SETTING", value: "a-secret-value-1234" });
  const { registry } = await daemonSide();
  for (const [where, agents] of [["daemon", registry.agents], ["CLI, on", await offlineSide()], ["CLI, off", await offlineSide(SHIPPED(), { echo: { enabled: false } })]] as const) {
    const checked = new ConfigStore(path, knownChannelKinds, [], configCheck(agents, undefined, knownPlatforms, knownChannelKinds));
    await expect(checked.addSecret("work", "placeholder", { hosts: ["tool.example.com"], env: "ECHO_PLACEHOLDER", value: "a-secret-value-1234" }), where).rejects.toThrow("workspace work: secret placeholder: its variable ECHO_PLACEHOLDER starts with ECHO_, which harness Echo keeps for itself: give it another variable");
    // The one already there holds up no other edit, and is warned of.
    await checked.createHouse(`other-${where.length}`);
    expect(configWarnings(knownPlatforms(), agents, await checked.load())).toContain("workspace work: secret old: its variable ECHO_OLD_SETTING starts with ECHO_, which harness Echo keeps for itself, so its bots may set it over the secret's placeholder: give it another variable");
  }
});

test("house doctor marks an off plugin's image so; a plugin folder Household doesn't know gives no image context, said in words", async () => {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, `version: ${CONFIG_VERSION}\nkeys: {}\nplugins:\n  echo: {enabled: false}\n`);
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  const healthy = async () => ({ ok: true, stdout: "", stderr: "" });
  const findings = await doctor({ paths, config, run: healthy, msb: healthy, bundled: SHIPPED() });
  expect(findings.map(({ text }) => text)).toContain("images built here: this is a development checkout (claude-code-tmux, codex-app-server, echo-harness (plugin off))");
  // A bundled plugin with no folder (a release's): no context, never a relative ./image.
  const noFolder: BundledPlugin = { ...echoBundled(), folder: undefined };
  expect(harnessImages([], [noFolder], bundledManifest)).toEqual([{ harness: "echo-harness", image: "household-agent-echo-harness" }]);
  const source = await imageSources({ compiled: false })("household-agent-echo-harness", undefined);
  expect(source).toEqual({ kind: "unavailable", reason: "no image context: Household doesn't know where the folder of household-agent-echo-harness is, so it can't build or check it here" });
  const [status] = await imageStatuses(harnessImages([], [noFolder], bundledManifest), imageSources({ compiled: false }), async () => ({ ok: false, stdout: "" }));
  expect(imageStatusLine(status!)).toEqual({ ok: false, text: "image of echo-harness: no image context: Household doesn't know where the folder of household-agent-echo-harness is, so it can't build or check it here" });
});

// ---- the A.7 rows rerun on Claude Code, a bundled plugin (P6.6) ----------------------------------------------------

test("offline equals daemon on Claude Code: its keys' kinds, typed placeholders and sign-ins, setup, expected misses, placement and the config check, from its plugin on both sides", async () => {
  const { registry } = await daemonSide(HARNESSES());
  const daemon = registry.agents;
  const offline = await offlineSide(HARNESSES());
  // Offered by name, as before it was a plugin: Claude Code before Codex, on both sides.
  expect([...daemon.keys()]).toEqual(["claude-code-tmux", "codex-app-server"]);
  expect([...offline.keys()]).toEqual(["claude-code-tmux", "codex-app-server"]);
  expect(setupCatalogOf(daemon).providers.map(({ id }) => id)).toEqual(["anthropic", "openai"]);
  expect(offline.installed!()).toEqual(daemon.installed!());
  const claudeKeys: AgentKey[] = [
    { name: "sub", provider: "anthropic", value: "sk-ant-oat01-fixture-0123456789" }, { name: "api", provider: "anthropic", value: "sk-ant-api03-fixture-0123456789" },
    { name: "signin", provider: "anthropic", value: "claude-signin:org-1" }, { name: "odd", provider: "anthropic", value: "sk-other-0123456789" },
  ];
  for (const key of claudeKeys) expect({ key: key.name, kind: keyKind(offline, key) }).toEqual({ key: key.name, kind: keyKind(daemon, key) });
  expect(claudeKeys.map((key) => keyKind(offline, key))).toEqual(["subscription", "API key", "sign-in", undefined]);
  for (const value of [`sk-ant-oat01-household-placeholder-${"x".repeat(71)}AA`, `sk-ant-api03-household-placeholder-${"x".repeat(71)}AA`, "claude-signin:org-9", "sk-ant-oat01-real-0123456789"]) {
    expect({ value, problem: typedKeyProblem(offline, value) }).toEqual({ value, problem: typedKeyProblem(daemon, value) });
  }
  expect(typedKeyProblem(offline, `sk-ant-api03-household-placeholder-${"x".repeat(71)}AA`)).toContain("the placeholder Household gives bots");
  expect(setupCatalogOf(offline)).toEqual(setupCatalogOf(daemon));
  expect(expectedMissesOf(offline)).toEqual([{ status: 404, method: "GET", host: "api.anthropic.com", path: "/api/claude_code/settings" }]);
  expect(expectedMissesOf(offline)).toEqual(expectedMissesOf(daemon));
  const claude = (fields: Partial<Pet>) => pet({ agent: "claude-code-tmux", key: "sub", model: "opus", ...fields });
  const pets = [
    claude({ name: "a" }), claude({ name: "b", model: "sonnet", reasoningEffort: "max", mode: "plan" }), claude({ name: "c", model: "nope" }), claude({ name: "d", reasoningEffort: "ultra" }),
    claude({ name: "e", mode: "loud" }), claude({ name: "f", settings: { subagentModel: "haiku" } }), claude({ name: "g", settings: { subagentModel: "nope" } }), claude({ name: "h", key: "signin", settings: { claudeAiConnectors: "true" } }),
    claude({ name: "i", key: "odd" }), claude({ name: "j", key: "api" }),
  ];
  const all = { ...household(pets), keys: claudeKeys } as Household;
  expect(placement(offline, all)).toEqual(placement(daemon, all));
  expect(placement(offline, all).unavailable.map(({ pet }) => pet)).toEqual(["c", "d", "e", "g", "i"]);
  // Its keys' problem in core's words, naming the sign-in command.
  expect(placement(offline, all).unavailable.find(({ pet }) => pet === "i")!.state.reason).toContain("house key signin claude-signin");
  const check = (agents: HarnessMap, given: Household) => configCheck(agents, undefined, knownPlatforms, knownChannelKinds)(given);
  const wrong = { ...household([claude({ model: "nope" })]), keys: claudeKeys } as Household;
  expect(check(offline, wrong)).toEqual(check(daemon, wrong));
  expect(check(offline, wrong)).toEqual(["bot home/sibling: unknown model 'nope' for harness claude-code-tmux (its models: opus, sonnet, haiku, fable)"]);
  const right = { ...household([claude({ model: "sonnet" })]), keys: claudeKeys } as Household;
  expect([check(offline, right), check(daemon, right)]).toEqual([[], []]);
});

/** A Codex bot's launch, as a fresh plane launches it with the registry's layouts: its env and labels. */
async function codexLaunch(agents: HarnessMap) {
  const runtime = new FakeRuntime();
  runtime.output = () => "READY";
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT, new HouseSkills(tempDir()));
  plane.useLayouts(() => harnessLayouts(agents));
  const codex = codexAppServer;
  const placed: PlacedPet = { house: "work", pet: "coder", agent: codex, model: codex.defaultModel, key: "openai", keyUse: { kind: "API key", env: codex.keys[0]!.env, wire: [] } };
  await plane.reconcile({ wanted: [placed] });
  const spec = runtime.specs.find((each) => each.name === "household.work.coder")!;
  return { env: spec.env!, launch: spec.labels?.["household.launch"], envLabel: spec.labels?.["household.env"] };
}

test("Claude Code off, on, failed: a Codex bot's launch is unchanged (its skill links name Claude Code's folders from its manifest whatever its state)", async () => {
  const { host, registry } = await daemonSide(HARNESSES());
  const on = await codexLaunch(registry.agents);
  expect(on.env.HOUSEHOLD_SKILLS_LINKS).toBe(".claude/skills:.agents/skills");
  expect(on.launch).toBeDefined();
  await host.reconcile({ "claude-code": { enabled: false } });
  expect(registry.agents.has("claude-code-tmux")).toBe(false);
  expect(await codexLaunch(registry.agents)).toEqual(on);
  await host.reconcile({ "claude-code": { enabled: true } });
  expect(registry.agents.has("claude-code-tmux")).toBe(true);
  expect(await codexLaunch(registry.agents)).toEqual(on);
  for (let at = 0; at < 5; at++) await host.strayError("claude-code", `r${at}`);
  expect(host.list().find((each) => each.id === "claude-code")!.state).toBe("failed");
  expect(await codexLaunch(registry.agents)).toEqual(on);
  // And a daemon whose plugins have not started (installed from the manifests alone): the same.
  expect(await codexLaunch(new HarnessRegistry(knownAgents(), HARNESSES()).agents)).toEqual(on);
});

// ---- the A.7 rows rerun on Codex, a bundled plugin (P6.7) ----------------------------------------------------------

test("offline equals daemon on Codex: its keys' kinds, typed placeholders and sign-ins, setup, expected misses, placement and the config check, from its plugin on both sides", async () => {
  const { registry } = await daemonSide(HARNESSES());
  const daemon = registry.agents;
  const offline = await offlineSide(HARNESSES());
  expect([...daemon.keys()]).toEqual(["claude-code-tmux", "codex-app-server"]);
  expect(offline.installed!()).toEqual(daemon.installed!());
  const codexKeys: AgentKey[] = [
    { name: "api", provider: "openai", value: "sk-proj-fixture-0123456789" }, { name: "chatgpt", provider: "openai", value: "codex-chatgpt:acct-1" },
    { name: "short", provider: "openai", value: "sk-1234567" }, { name: "odd", provider: "openai", value: "other-0123456789" },
  ];
  for (const key of codexKeys) expect({ key: key.name, kind: keyKind(offline, key) }).toEqual({ key: key.name, kind: keyKind(daemon, key) });
  expect(codexKeys.map((key) => keyKind(offline, key))).toEqual(["API key", "subscription", undefined, undefined]);
  // Its placeholders typed as keys (the API key's, by its value; a sign-in's, by its declared suffix), its marker, a real key.
  const jwt = codexAppServer.accepts![0]!.env("acct-9").HOUSEHOLD_CODEX_TOKEN!;
  for (const value of ["sk-household-codex-placeholder-not-a-real-key", jwt, ` ${jwt}\n`, "codex-chatgpt:acct-9", "sk-proj-real-0123456789"]) {
    expect({ value, problem: typedKeyProblem(offline, value) }).toEqual({ value, problem: typedKeyProblem(daemon, value) });
  }
  expect(typedKeyProblem(offline, jwt)).toBe("that value is the placeholder Household gives bots in place of a key, not a key: give the key itself");
  expect(typedKeyProblem(offline, "sk-proj-real-0123456789")).toBeUndefined();
  expect(setupCatalogOf(offline)).toEqual(setupCatalogOf(daemon));
  expect(expectedMissesOf(offline)).toEqual(expectedMissesOf(daemon));
  const codex = (fields: Partial<Pet>) => pet({ agent: "codex-app-server", key: "api", ...fields });
  const pets = [
    codex({ name: "a" }), codex({ name: "b", model: "gpt-6.2-sol", reasoningEffort: "high", mode: "readOnly" }), codex({ name: "c", model: "nope model" }), codex({ name: "d", model: "gpt-6-luna", reasoningEffort: "ultra" }),
    codex({ name: "e", mode: "loud" }), codex({ name: "f", mode: "auto" }), codex({ name: "g", key: "chatgpt", settings: { chatgptApps: "true" } }), codex({ name: "h", settings: { chatgptApps: "maybe" } }),
    codex({ name: "i", key: "odd" }), codex({ name: "j", model: "gpt-7-new", reasoningEffort: "minimal" }),
  ];
  const all = { ...household(pets), keys: codexKeys } as Household;
  expect(placement(offline, all)).toEqual(placement(daemon, all));
  expect(placement(offline, all).unavailable.map(({ pet }) => pet)).toEqual(["c", "d", "e", "h", "i"]);
  // Its keys' problem in core's words, naming the sign-in command.
  expect(placement(offline, all).unavailable.find(({ pet }) => pet === "i")!.state.reason).toContain("house key signin codex-chatgpt");
  const check = (agents: HarnessMap, given: Household) => configCheck(agents, undefined, knownPlatforms, knownChannelKinds)(given);
  const wrong = { ...household([codex({ model: "nope model" })]), keys: codexKeys } as Household;
  expect(check(offline, wrong)).toEqual(check(daemon, wrong));
  expect(check(offline, wrong)[0]).toStartWith("bot home/sibling: unknown model 'nope model' for harness codex-app-server");
  const right = { ...household([codex({ model: "gpt-6.2-sol" })]), keys: codexKeys } as Household;
  expect([check(offline, right), check(daemon, right)]).toEqual([[], []]);
});

test("Codex off, on, failed: a Claude bot's launch is unchanged (its skill links name Codex's folders from its manifest whatever its state)", async () => {
  const { host, registry } = await daemonSide(HARNESSES());
  const on = await builtInLaunch(registry.agents, HARNESSES());
  expect(on.env.HOUSEHOLD_SKILLS_LINKS).toBe(".claude/skills:.agents/skills");
  expect(on.launch).toBeDefined();
  await host.reconcile({ codex: { enabled: false } });
  expect(registry.agents.has("codex-app-server")).toBe(false);
  expect(registry.agents.installed!().find((each) => each.name === "codex-app-server")).toMatchObject({ on: false, plugin: "codex" });
  expect(await builtInLaunch(registry.agents, HARNESSES())).toEqual(on);
  await host.reconcile({ codex: { enabled: true } });
  expect(registry.agents.has("codex-app-server")).toBe(true);
  expect(await builtInLaunch(registry.agents, HARNESSES())).toEqual(on);
  for (let at = 0; at < 5; at++) await host.strayError("codex", `r${at}`);
  expect(host.list().find((each) => each.id === "codex")!.state).toBe("failed");
  expect(await builtInLaunch(registry.agents, HARNESSES())).toEqual(on);
  // And a daemon whose plugins have not started (installed from the manifests alone): the same.
  expect(await builtInLaunch(new HarnessRegistry(knownAgents(), HARNESSES()).agents, HARNESSES())).toEqual(on);
});

test("offline with Codex off: its bots opaque to the config check, its image still listed, a typed ChatGPT sign-in refused with no harness accepting it", async () => {
  const offline = await offlineSide(HARNESSES(), { codex: { enabled: false } });
  expect([...offline.keys()]).toEqual(["claude-code-tmux"]);
  expect(offline.installed!().find((each) => each.plugin === "codex")).toMatchObject({ name: "codex-app-server", on: false, providers: ["openai"], envNames: expect.arrayContaining(["HOUSEHOLD_PERMISSION_MODE"]), files: { skills: ".agents/skills", session: ".household-codex-thread" } });
  const bot = pet({ agent: "codex-app-server", key: "openai", model: "nope model" });
  expect(agentOf(offline, bot, KEYS, "home")).toMatchObject({ needs: "plugin" });
  expect(agentCheck(offline)(household([bot]))).toEqual([]);
  expect(harnessImages(knownAgents().values(), HARNESSES(), bundledManifest, (id) => id !== "codex").map((each) => each.harness)).toEqual(["claude-code-tmux", "codex-app-server (plugin off)"]);
  expect(typedKeyProblem(offline, "codex-chatgpt:acct-9")).toContain("how Household refers to a ChatGPT subscription it keeps itself");
  // Its placeholders are its manifest's: refused with it off as with it on (no plugin code asked).
  const words = "that value is the placeholder Household gives bots in place of a key, not a key: give the key itself";
  expect(typedKeyProblem(offline, codexAppServer.accepts![0]!.env("acct-9").HOUSEHOLD_CODEX_TOKEN!)).toBe(words);
  expect(typedKeyProblem(offline, "sk-household-codex-placeholder-not-a-real-key")).toBe(words);
  // Claude Code's too, with both off.
  const none = await offlineSide(HARNESSES(), { codex: { enabled: false }, "claude-code": { enabled: false } });
  expect([...none.keys()]).toEqual([]);
  for (const value of [`sk-ant-oat01-household-placeholder-${"x".repeat(71)}AA`, `sk-ant-api03-household-placeholder-${"x".repeat(71)}AA`, "sk-household-codex-placeholder-not-a-real-key", ` ${codexAppServer.accepts![0]!.env("acct-1").HOUSEHOLD_CODEX_TOKEN!} `]) expect({ value, problem: typedKeyProblem(none, value) }).toEqual({ value, problem: words });
  expect(typedKeyProblem(none, "sk-proj-real-0123456789")).toBeUndefined();
});

test("a daemon with Codex off or failed refuses its placeholders typed as keys, from its manifest", async () => {
  const words = "that value is the placeholder Household gives bots in place of a key, not a key: give the key itself";
  const jwt = codexAppServer.accepts![0]!.env("acct-9").HOUSEHOLD_CODEX_TOKEN!;
  const off = await daemonSide(HARNESSES(), { codex: { enabled: false } });
  expect(off.registry.agents.has("codex-app-server")).toBe(false);
  for (const value of [jwt, "sk-household-codex-placeholder-not-a-real-key"]) expect(typedKeyProblem(off.registry.agents, value)).toBe(words);
  const failed = await daemonSide(HARNESSES());
  for (let at = 0; at < 5; at++) await failed.host.strayError("codex", `r${at}`);
  expect(failed.host.list().find((each) => each.id === "codex")!.state).toBe("failed");
  expect(failed.registry.agents.has("codex-app-server")).toBe(false);
  for (const value of [jwt, "sk-household-codex-placeholder-not-a-real-key"]) expect(typedKeyProblem(failed.registry.agents, value)).toBe(words);
});

// ---- the account's connectors: declared in the manifest, decided by core (P6.6 review) -------------------------------

/** A local plugin in place of the bundled Claude Code (`--override`), its manifest's harness changed by `manifest`, its describe's source use by `use`. */
function localClaude(manifest: (harness: Record<string, unknown>) => Record<string, unknown>, use: string) {
  return (stateDir: string, store: SqliteStore) => {
    const folder = join(pluginsDir(stateDir), "claude-code");
    mkdirSync(folder, { recursive: true });
    const bundled = claudeCodeBundled().manifest as { household: { provides: { harnesses: Record<string, unknown>[] } } };
    writeFileSync(join(folder, "package.json"), JSON.stringify({ ...bundled, engines: { household: ">=0.24.0 <0.25.0" }, household: { ...bundled.household, label: "Claude Code (mine)", provides: { harnesses: [manifest({ ...bundled.household.provides.harnesses[0]!, image: undefined })] } } }));
    const setting = "{ key: 'claudeAiConnectors', label: 'Claude.ai connectors', checkbox: true, petOnly: true, needsAccountConnectors: true, options: [{ id: 'true', label: 'Enabled' }, { id: 'false', label: 'Disabled' }], defaultLabel: 'disabled' }";
    const described = `{ name: 'claude-code-tmux', label: 'Claude Code', home: '/home/agent', models: ['opus'], defaultModel: 'opus', settings: [${setting}], keys: [{ provider: 'anthropic', kind: 'API key', match: { prefix: 'sk-ant-api' }, env: { ANTHROPIC_API_KEY: 'sk-ant-api03-household-placeholder-${"x".repeat(71)}AA' }, wire: [{ target: 'api.anthropic.com', header: 'x-api-key', prefix: '' }] }], accepts: [${use}], credentialHeaders: [] }`;
    const driver = "{ name: 'claude-code-tmux', env: () => ({}), isReady: async () => ({ ready: true }), translate: () => [], send: async () => ({ status: 'sent' }), dialogVisible: async () => false }";
    writeFileSync(join(folder, "daemon.ts"), `export const describe = () => ({ harnesses: [${described}] });\nexport const activate = () => ({ harnesses: [${driver}] });\n`);
    store.plugins.put({ id: "claude-code", version: "1.0.0", digest: digestPluginFolder(folder), grants: ["harness"], override: true, addedAt: 1, harnesses: ["claude-code-tmux"] });
  };
}

const SIGNIN_USE = (wire: string, connectorWire = "") => `{ source: 'claude-signin', kind: 'sign-in', withoutToken: 'empty', accountConnectors: true, env: () => ({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-household-mine' }), wire: [${wire}]${connectorWire ? `, connectorWire: [${connectorWire}]` : ""} }`;
const ANTHROPIC_WIRE = "{ target: 'api.anthropic.com', header: 'authorization', prefix: 'Bearer ' }";
const PROXY_WIRE = "{ target: 'mcp-proxy.anthropic.com', header: 'authorization', prefix: 'Bearer ' }";

/** Three Claude bots on one sign-in: connectors off, turned on, and a scout whose setting says on. */
function connectorHousehold(): Household {
  const signin: AgentKey[] = [{ name: "signin", provider: "anthropic", value: "claude-signin:org-1" }];
  const claude = (fields: Partial<Pet>) => pet({ agent: "claude-code-tmux", key: "signin", model: "opus", ...fields });
  const scout = { definition: "meter", parent: "on", homePath: "/tmp/scout-home", instructions: "Read it.", network: { kind: "allowlist" as const, allow: [] } };
  return { ...household([claude({ name: "off" }), claude({ name: "on", settings: { claudeAiConnectors: "true" } }), claude({ name: "s-meter", settings: { claudeAiConnectors: "true" }, scout } as Partial<Pet>)]), keys: signin } as Household;
}

/** Each placed bot's hosts its key goes to, and the gateway's credential rules' hosts for it. */
function effective(agents: HarnessMap, given: Household): Record<string, { wire: string[]; credentials: string[] }> {
  const { placed } = placePets(agents, given);
  const keys = petKeys(placed as PlacedPet[], given.keys, new Map([["signin", "token"]]), given.houses);
  return Object.fromEntries(placed.map((each) => [each.pet, {
    wire: each.keyUse.wire.map(({ target }) => target.host).sort(),
    credentials: (keys.pets.find((one) => one.pet === each.pet)?.credentials ?? []).map(({ target }) => target.host).sort(),
  }]));
}

test("account connectors: the connectors' host reaches a sign-in's token only for a bot that turned them on, never a scout; a replacement that would reclassify it is refused; a driver that slipped it into its wire gets it stripped", async () => {
  const declared = { setting: "claudeAiConnectors", hosts: ["mcp-proxy.anthropic.com"] };
  // The stock plugin, as the daemon has it.
  const { registry } = await daemonSide([claudeCodeBundled()]);
  expect(registry.agents.get("claude-code-tmux")!.accountConnectors).toEqual({ setting: "claudeAiConnectors", hosts: [{ host: "mcp-proxy.anthropic.com", port: 443 }] });
  const stock = effective(registry.agents, connectorHousehold());
  expect(stock).toEqual({
    off: { wire: ["api.anthropic.com"], credentials: ["api.anthropic.com"] },
    on: { wire: ["api.anthropic.com", "mcp-proxy.anthropic.com"], credentials: ["api.anthropic.com", "mcp-proxy.anthropic.com"] },
    "s-meter": { wire: ["api.anthropic.com"], credentials: ["api.anthropic.com"] },
  });
  // Replacements (`--override`) that would make the connectors' host an ordinary one, by their manifest or their describe:
  // refused, so no bot runs on them (their bots wait for the plugin) and nobody's key reaches that host.
  for (const [what, local, words] of [
    ["manifest: no account connectors", localClaude((harness) => ({ ...harness, accountConnectors: undefined }), SIGNIN_USE(`${ANTHROPIC_WIRE}, ${PROXY_WIRE}`)), "declares the account's connectors otherwise than the plugin it replaces"],
    ["manifest: the host made ordinary", localClaude((harness) => ({ ...harness, accountConnectors: { ...declared, hosts: [] } }), SIGNIN_USE(`${ANTHROPIC_WIRE}, ${PROXY_WIRE}`)), "declares the account's connectors otherwise than the plugin it replaces"],
    ["manifest: another setting", localClaude((harness) => ({ ...harness, accountConnectors: { ...declared, setting: "always" } }), SIGNIN_USE(ANTHROPIC_WIRE, PROXY_WIRE)), "declares the account's connectors otherwise than the plugin it replaces"],
    ["describe: the host in the use's wire", localClaude((harness) => harness, SIGNIN_USE(`${ANTHROPIC_WIRE}, ${PROXY_WIRE}`)), "its wire goes to mcp-proxy.anthropic.com, which its manifest keeps for the account's connectors"],
  ] as const) {
    const side = await daemonSide([claudeCodeBundled()], { "claude-code": { enabled: true } }, knownAgents(), local);
    const plugin = side.host.list().find((each) => each.id === "claude-code")!;
    expect({ what, state: plugin.state, reason: plugin.reason }).toEqual({ what, state: "failed", reason: expect.stringContaining(words) });
    expect({ what, rules: effective(side.registry.agents, connectorHousehold()) }).toEqual({ what, rules: {} });
  }
  // One that keeps the classification runs, and core places as for the stock plugin.
  const kept = await daemonSide([claudeCodeBundled()], { "claude-code": { enabled: true } }, knownAgents(), localClaude((harness) => harness, SIGNIN_USE(ANTHROPIC_WIRE, PROXY_WIRE)));
  expect(kept.host.list().find((each) => each.id === "claude-code")).toMatchObject({ source: "local", state: "active" });
  expect(effective(kept.registry.agents, connectorHousehold())).toEqual(stock);
  // A driver's declaration that got the host into its use's ordinary wire anyway: core strips it but where the owner
  // turned the connectors on.
  const use = claudeCodeTmux.accepts![0]!;
  const slipped: AgentAdapter = { ...claudeCodeTmux, accepts: [{ ...use, wire: [...use.wire, ...use.connectorWire!] }] };
  expect(effective(withClaudeCode(knownAgents(), slipped), connectorHousehold())).toEqual(stock);
});
