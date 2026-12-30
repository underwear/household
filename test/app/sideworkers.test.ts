import { knownChannelKinds } from "../../src/app/kinds";
import { withClaudeCode } from "../plugins/claude-code-kit";
import { agentCheck } from "../../src/app/agents";
import { ConfigStore } from "../../src/infra/config-store";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeSpawnPlace, tempDir } from "../helpers";
import { expect, test } from "bun:test";
import { sideworkerTaskRef, Sideworkers, SIDEWORKER_IDLE_MS, sideworkerTools, type SideworkerDeps } from "../../src/app/sideworkers";
import type { Household } from "../../src/core/household";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { memoryHost } from "./memory-plugin";
import type { House } from "../../src/core/household";
import { HouseholdError } from "../../src/core/errors";
import { memoryOwnerIn, PROFILES } from "../../src/core/agent-profile";
import { workspaceAllocations } from "../../src/core/agent-records";
import { failingAgents, seedAgents, setWorkers, storedWorkers } from "../agent-records-helpers";

function fixture(overrides: Partial<SideworkerDeps> = {}) {
  const store = new SqliteStore(":memory:");
  const config: Household = { daemon: {}, keys: [{name:"openai",provider:"openai",value:"sk-household-fake-key"},{name:"claude",provider:"anthropic",value:"sk-ant-api03-fake-key"}], houses: [{ name: "home", resources: { cpus: 16, memoryMiB: 16384 }, network: { kind: "allowlist", allow: [] }, people: { owners: [] },
    pets: [{ name: "parent", agent: "codex-app-server", model: "gpt-6.1-terra", mode: "auto", key:"openai", environment: { setup: "echo setup" } }, { name: "other" }],
    channels: [{ kind: "telegram-private", token: "dummy", chat: "1", pets: ["parent"] }] }] };
  const sent: { house: string; pet: string; text: string }[] = [], logs: string[] = [];
  let reloads = 0, now = 100, idle = true;
  let failing = false;
  const registry = failingAgents(store.agentRecords, (role) => failing && role === "sideworker");
  const deps: SideworkerDeps = { store, registry, agents: withClaudeCode(), place: fakeSpawnPlace(() => workers.expanded(config)), configured: async () => config, reload: async () => { reloads++; }, resolveDirectory: async (_h, _p, cwd) => cwd, ready: async () => true, dispatch: async (_caller, pet, text) => { sent.push({ house: "home", pet, text }); },
    isIdle: async () => idle, send: (house, pet, text) => { sent.push({ house, pet, text }); }, log: text => logs.push(text), now: () => now, ...overrides };
  // Chat sees the houses with their workers in them (`expanded`), as the daemon gives it.
  const workers: Sideworkers = new Sideworkers(deps);
  return { workers, config, store, sent, deps, logs, fail: (on: boolean) => { failing = on; }, reloads: () => reloads, advance: (ms: number) => { now += ms; }, idle: (value: boolean) => { idle = value; } };
}
const parent = { house: "home", pet: "parent" };
/** Spawns a worker and waits for its background start to settle (up with its task, or rolled back). */
async function spawned(f: { workers: Sideworkers }, caller: typeof parent, input: Parameters<Sideworkers["spawn"]>[1]) {
  const worker = await f.workers.spawn(caller, input);
  await f.workers.started(caller.house, worker.name);
  return worker;
}
const UP = (name: string) => ({ house: "home", pet: "parent", text: expect.stringContaining(`sideworker ${name} is up and has your task`) });
const task = { cwd: "/home/agent/projects/test", task: "Please review the code", name: "sw-review", cpus: 3, memoryMiB: 2048 };

test("workers preserve parent launch settings, share channels without changing default, and restore after daemon restart", async () => {
  const f = fixture();
  const worker = await spawned(f, parent, task);
  expect(worker).toMatchObject({ parent: "parent", cwd: task.cwd, cpus: 3, memoryMiB: 2048 });
  expect(f.sent).toEqual([{ house: "home", pet: "sw-review", text: task.task }, UP("sw-review")]);
  const expanded = f.workers.expanded(f.config);
  expect(expanded.houses[0]!.pets[2]).toMatchObject({ name: "sw-review", model: "gpt-6.1-terra", mode: "bypassPermissions", agent: "codex-app-server", sideworker: { parent: "parent", cwd: task.cwd } });
  expect(expanded.houses[0]!.channels[0]).toMatchObject({ pets: ["parent", "sw-review"], default: "parent" });
  expect(f.config.houses[0]!.pets).toHaveLength(2);
  expect(new Sideworkers(f.deps).list("home")).toEqual([{ ...worker, starting: undefined }]); // up: no longer starting
  expect(f.workers.expanded(f.config).houses[0]!.pets[2]!.memoryMiB).toBe(2048);
  f.store.close();
});

test("spawning takes no bot's name; a bot configured under a worker's name meanwhile is placed by a reload once the worker's record is gone", async () => {
  const f = fixture();
  f.config.houses[0]!.pets.push({ name: "sw-taken" });
  await expect(f.workers.spawn(parent, { ...task, name: "sw-taken" })).rejects.toThrow("in use");
  f.config.houses[0]!.pets.pop();
  await spawned(f, parent, task);
  // A close with no bot under its name reloads once (to remove its VM).
  let before = f.reloads();
  await f.workers.close(parent, task.name);
  expect(f.reloads() - before).toBe(1);
  // One with a bot configured under its name meanwhile (by hand): once its record is gone, another reload places the bot.
  await spawned(f, parent, task);
  f.config.houses[0]!.pets.push({ name: task.name });
  before = f.reloads();
  await f.workers.close(parent, task.name);
  expect(f.reloads() - before).toBe(2);
  expect(f.workers.list("home")).toEqual([]);
  // That reload fails: the daemon logs its error, redacted; here only that the bot waits, never the raw error.
  f.config.houses[0]!.pets.pop();
  await spawned(f, parent, task);
  f.config.houses[0]!.pets.push({ name: task.name });
  let calls = 0;
  f.deps.reload = async () => { if (++calls === 2) throw new Error("reload failed at /Users/someone/private"); };
  await f.workers.close(parent, task.name);
  expect(f.logs.at(-1)).toBe(`bot home/${task.name}: not started after its name was freed (see the reload's error); the next reload starts it`);
  expect(f.logs.join("\n")).not.toContain("/Users/someone");
  f.store.close();
});

test("resource budget is atomic for concurrent spawns; only parent may close, only real enabled pets may spawn", async () => {
  const f = fixture(); f.config.houses[0]!.resources = { cpus: 7, memoryMiB: 8192 };
  const results = await Promise.allSettled([f.workers.spawn(parent, task), f.workers.spawn(parent, { ...task, name: "sw-two" })]);
  expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
  expect(f.reloads()).toBe(1);
  await expect(f.workers.close({ ...parent, pet: "other" }, "sw-review")).rejects.toThrow("own");
  await expect(f.workers.spawn({ ...parent, pet: "sw-review" }, { ...task, name: "sw-child" })).rejects.toThrow("enabled bot");
  await f.workers.close(parent, "sw-review");
  expect(f.workers.list("home")).toEqual([]);
  await spawned(f, parent, { ...task, name: "sw-next" });
  f.config.houses[0]!.pets[0]!.enabled = false;
  expect(f.workers.expanded(f.config).houses[0]!.pets[2]!.enabled).toBe(false);
  f.config.houses[0]!.pets.shift();
  expect(f.workers.expanded(f.config).houses[0]!.pets).toHaveLength(1);
  expect(f.workers.list("home")).toEqual([]);
  f.store.close();
});

test("invalid directories, inputs and failed creation leave no worker reservation", async () => {
  const f = fixture({ resolveDirectory: async () => undefined });
  await expect(f.workers.spawn(parent, task)).rejects.toThrow("existing directory");
  await expect(f.workers.spawn(parent, { ...task, cwd: "relative" })).rejects.toThrow("absolute");
  await expect(f.workers.spawn(parent, { ...task, task: "" })).rejects.toThrow("task");
  expect(f.workers.list("home")).toEqual([]); f.store.close();
  // The VM fails in the background: the spawn itself returned; its parent is told why, and nothing more runs.
  // Why it failed is Household's own trouble (a host path here): the parent gets a ref, the owner's log the error under it.
  const broken = fixture({ reload: async () => { throw new Error("VM failed: /Users/someone/.local/state/household/vm.lock"); } });
  await spawned(broken, parent, task);
  expect(new Sideworkers(broken.deps).list("home")).toMatchObject([{ name: "sw-review", closing: true }]);
  expect(broken.workers.expanded(broken.config).houses[0]!.pets).toHaveLength(2);
  expect(broken.sent).toEqual([{ house: "home", pet: "parent", text: expect.stringMatching(/sideworker sw-review did not start: internal error \(ref [0-9a-f]{8}\)[^.]*\. Cleanup is pending/) }]);
  expect(broken.sent[0]!.text).not.toContain("/Users/");
  const ref = /\(ref ([0-9a-f]{8})\)/.exec(broken.sent[0]!.text)![1]!;
  expect(broken.logs).toContainEqual(expect.stringMatching(new RegExp(`^bot home/parent: the start of sideworker sw-review failed \\(ref ${ref}\\): Error: VM failed: /Users/someone/`)));
  broken.store.close();
});

test("idle reminder repeats every thirty minutes, resets on activity, survives restart, and is sent only to parent", async () => {
  const f = fixture(); await spawned(f, parent, task); f.sent.length = 0;
  await f.workers.tick(); f.advance(SIDEWORKER_IDLE_MS - 1); await f.workers.tick();
  expect(f.sent).toHaveLength(0);
  f.advance(1); await f.workers.tick();
  expect(f.sent[0]).toMatchObject({ house: "home", pet: "parent", text: expect.stringContaining("30 minutes") });
  const restarted = new Sideworkers(f.deps);
  await restarted.tick(); expect(f.sent).toHaveLength(1);
  f.advance(SIDEWORKER_IDLE_MS); await restarted.tick(); expect(f.sent).toHaveLength(2);
  f.idle(false); await restarted.tick(); f.idle(true); f.advance(SIDEWORKER_IDLE_MS); await restarted.tick();
  expect(f.sent).toHaveLength(2); // newly observed idle, not thirty minutes of continuous idle
  f.store.close();
});

test("worker memory is the parent's versioned memory; other pet and house remain isolated", async () => {
  const f = fixture(); await spawned(f, parent, task);
  // Whose memory each uses, as the daemon has it: from the placement (a sideworker's, its parent's).
  const placedPets = f.workers.expanded(f.config).houses.flatMap(house => house.pets.map(pet => ({ ...pet, house: house.name, pet: pet.name })));
  // The memory plugin's tools, called as the daemon resolves who calls: by the placement (`memoryOwnerIn`).
  const houses = [...f.config.houses, { name: "other", pets: [], features: {} }] as unknown as House[];
  const memory = await memoryHost(":memory:", houses, ({ house, pet }) => (placedPets.some((each) => each.house === house && each.pet === pet) ? { bot: memoryOwnerIn(placedPets, house, pet), role: "bot" } : undefined));
  const get = async (house: string, pet: string) => (await memory.tool("memory_get", pet, { key: "core" }, house)).value;
  await memory.tool("memory_set", "parent", { key: "core", value: "shared", revision: 0 }, "home");
  expect(await get("home", "sw-review")).toBe("shared");
  await memory.tool("memory_set", "sw-review", { key: "core", value: "worker updated", revision: 1 }, "home");
  expect(await get("home", "parent")).toBe("worker updated");
  expect(await get("home", "other")).toBeNull();
  await expect(get("other", "sw-review")).rejects.toThrow("not offered");
  await expect(memory.tool("memory_set", "parent", { key: "core", value: "stale", revision: 1 }, "home")).rejects.toThrow("changed");
  f.store.close();
});

test("worker-only MCP visibility also prevents direct calls of hidden tools", async () => {
  const f = fixture(); await spawned(f, parent, task);
  const { agentRoutes, chatTools } = await import("../../src/app/agent-routes");
  // As the daemon serves them: what a caller may use is its profile's, here a sideworker's for sw-review.
  const handler = agentRoutes({ delivery: { onPayload: async () => ({}) }, profileOfCaller: caller => caller.pet === "sw-review" ? PROFILES.sideworker : PROFILES.bot,
    providers: [{ id: "chat", tools: () => chatTools({ reply: async () => ({ id: "m1", channel: "c1" }), react: async () => ({ id: "m1", reaction: null }) }, { find: async () => ({ messages: [], more: false }) }) }, { id: "sideworkers", tools: () => sideworkerTools(f.workers) }] });
  const rpc = async (pet: string, method: string, params?: unknown) => (await handler({ house: "home", pet }, new Request("http://test/mcp", { method: "POST", body: JSON.stringify({ id: 1, method, params }) }))).json() as any;
  const names = async (pet: string) => (await rpc(pet, "tools/list")).result.tools.map((tool: any) => tool.name).filter((name: string) => !["reply", "react", "history"].includes(name));
  expect(await names("sw-review")).toEqual(["workspace_resources", "sideworkers"]);
  expect(await names("parent")).toHaveLength(5);
  expect((await rpc("sw-review", "tools/call", { name: "sideworker_spawn", arguments: task })).error.code).toBe(-32602);
  f.store.close();
});

test("failed close remains retryable; a closed name may be used again, with a new session in its kept home", async () => {
  const resets: string[] = [];
  const f = fixture({ resetSession: async (house, name, agent) => { resets.push(`${house}/${name}:${agent}`); } });
  await spawned(f, parent, task);
  expect(resets).toEqual([]); // a new name has no earlier session
  f.deps.reload = async () => { throw new Error("reload unavailable"); };
  await expect(f.workers.close(parent, task.name)).rejects.toThrow("reload unavailable");
  expect(new Sideworkers(f.deps).list("home")).toHaveLength(1);
  await expect(f.workers.spawn(parent, task)).rejects.toThrow("in use");
  f.deps.reload = async () => {};
  await f.workers.close(parent, task.name);
  f.sent.length = 0;
  await spawned({ workers: new Sideworkers(f.deps) }, parent, task); // after a daemon restart too
  expect(resets).toEqual(["home/sw-review:codex-app-server"]);
  expect(f.sent).toEqual([{ house: "home", pet: "sw-review", text: task.task }, UP("sw-review")]);
  f.store.close();
});

test("the spawn returns while the VM starts: a second one for the same name is refused, and closing waits for the start", async () => {
  const boot = Promise.withResolvers<void>();
  const f = fixture({ reload: async () => { await boot.promise; } });
  const worker = await f.workers.spawn(parent, task);
  expect(worker).toMatchObject({ name: "sw-review" });
  expect(f.sent).toEqual([]); // no task before it is up
  await expect(f.workers.spawn(parent, task)).rejects.toThrow("still starting");
  const tool = sideworkerTools(f.workers).find(t => t.name === "sideworker_spawn")!;
  expect(JSON.parse(await tool.call(parent, { ...task, name: "sw-other" }) as string)).toMatchObject({ name: "sw-other", status: "starting" });
  await expect(f.workers.close(parent, "sw-review")).rejects.toThrow("still starting"); // the bot is not held for minutes
  const closing = f.workers.closeForOwner("home", "sw-review"); // the owner's close waits for the start
  boot.resolve();
  await closing;
  expect(f.sent).toContainEqual({ house: "home", pet: "sw-review", text: task.task });
  expect(f.workers.list("home").map(w => w.name)).toEqual(["sw-other"]);
  await f.workers.started("home", "sw-other");
  f.store.close();
});

test("a failed destination rolls back the worker without dispatching; the card and the parent say why", async () => {
  const shown: string[] = [];
  // A refusal (a channel's own words, as a HouseholdError): the card and the parent read it as it is.
  const f = fixture({ ensurePlace: async () => { throw new HouseholdError("BOT_TOPIC_WRONG_HOME"); },
    announce: async (_worker, text) => { shown.push(text); return { place: "parent-place", ref: "post-1" as never }; },
    rewrite: async (_worker, _notice, text, link) => { shown.push(`${text}${link ? ` [${link}]` : ""}`); } });
  await spawned(f, parent, task);
  expect(f.workers.list("home")).toHaveLength(0);
  expect(new Sideworkers(f.deps).list("home")).toHaveLength(0);
  expect(f.sent).toEqual([{ house: "home", pet: "parent", text: expect.stringContaining("sideworker sw-review did not start: BOT_TOPIC_WRONG_HOME. Nothing of it is running; you may spawn it again") }]);
  expect(shown).toHaveLength(2);
  expect(shown[0]).toContain("Starting sideworker ⛏️ sw-review");
  expect(shown[1]).toContain("did not start");
  expect(shown[1]).toContain("BOT_TOPIC_WRONG_HOME");
  expect(f.reloads()).toBe(2);
  f.store.close();
});

test("a VM that starts without a ready harness is removed and its task is not dispatched", async () => {
  const f = fixture({ ready: async () => false });
  await spawned(f, parent, task);
  expect(f.workers.list("home")).toHaveLength(0);
  expect(f.sent).toEqual([{ house: "home", pet: "parent", text: expect.stringContaining("did not become ready") }]);
  expect(f.reloads()).toBe(2);
  f.store.close();
});


test("oversized task fails before creating a VM; failed cleanup remains tracked but never restarts the worker", async () => {
  const f = fixture();
  await expect(f.workers.spawn(parent, { ...task, task: "a".repeat(32001) })).rejects.toThrow("32000");
  expect(f.reloads()).toBe(0);
  await spawned(f, parent, task);
  f.deps.reload = async () => { throw new Error("unavailable"); };
  await expect(f.workers.close(parent, task.name)).rejects.toThrow("unavailable");
  const restored = new Sideworkers(f.deps);
  expect(restored.list("home")[0]!.closing).toBe(true);
  expect(restored.expanded(f.config).houses[0]!.pets).toHaveLength(2);
  f.deps.reload = async () => {};
  await restored.close(parent, task.name);
  expect(restored.list("home")).toHaveLength(0);
  f.store.close();
});

test("sideworker route hides and refuses all cron CRUD even when called by name (the scheduled tasks plugin's tools, a bot's only)", async () => {
  const { agentRoutes, chatTools } = await import("../../src/app/agent-routes");
  const { cronKit } = await import("../plugins/cron-kit");
  const kit = cronKit();
  await kit.start();
  const routes = agentRoutes({ delivery: { onPayload: async () => ({}) }, featureEnabled: () => true, profileOfCaller: caller => caller.pet === "sw" ? PROFILES.sideworker : PROFILES.bot,
    providers: [{ id: "chat", tools: () => chatTools({ reply: async () => ({ id: "m1", channel: "c1" }), react: async () => ({ id: "m1", reaction: null }) }, { find: async () => ({ messages: [], more: false }) }) }, ...kit.host.toolProviders()] });
  const rpc = async (pet: string, method: string, params?: unknown) => (await routes({ house: "work", pet, incarnation: kit.world.incarnations.get(`work/${pet}`) }, new Request("http://test/mcp", { method: "POST", body: JSON.stringify({ id: 1, method, params }) }))).json() as any;
  const parentList = (await rpc("a", "tools/list")).result.tools.map((tool: any) => tool.name);
  const workerList = (await rpc("sw", "tools/list")).result.tools.map((tool: any) => tool.name);
  expect(parentList).toContain("cron_create");
  expect(workerList.some((name: string) => name.startsWith("cron_"))).toBe(false);
  for (const name of ["cron_create", "cron_list", "cron_get", "cron_update", "cron_delete"]) expect((await rpc("sw", "tools/call", { name, arguments: {} })).error.code).toBe(-32602);
});

test("house profiles allow cross-harness selection, snapshot resolved key/model/mode, and never expose credentials", async () => {
  const f = fixture();
  const house = f.config.houses[0]!;
  house.pets[0]!.reasoningEffort = "high";
  house.sideworkerProfiles = [{ name: "claude", agent: "claude-code-tmux", key: "claude", model: "sonnet" }];
  const choices = await f.workers.profiles(parent);
  expect(choices.inherited).toMatchObject({ agent: "codex-app-server", key: "openai", reasoningEffort: "high" });
  expect(choices.profiles).toEqual([{ name: "claude", agent: "claude-code-tmux", key: "claude", model: "sonnet", mode: "bypassPermissions" }]);
  expect(JSON.stringify(choices)).not.toContain("fake-key");
  const record = await spawned(f, parent, { ...task, profile: "claude" });
  expect(record).toMatchObject({ profile: "claude", parentHome: "/home/agent", launch: choices.profiles[0] && { agent: "claude-code-tmux", key: "claude", model: "sonnet", mode: "bypassPermissions" } });
  expect(JSON.stringify(record)).not.toContain("fake-key");
  let worker = f.workers.expanded(f.config).houses[0]!.pets.at(-1)!;
  expect(worker.agent).toBe("claude-code-tmux"); expect(worker.reasoningEffort).toBeUndefined();
  house.sideworkerProfiles[0]!.model = "opus";
  house.sideworkerProfiles[0]!.mode = "auto";
  house.pets[0]!.model = "gpt-6.1-sol";
  house.pets[0]!.reasoningEffort = "low";
  house.sideworkerProfiles = [];
  worker = new Sideworkers(f.deps).expanded(f.config).houses[0]!.pets.at(-1)!;
  expect(worker).toMatchObject({ agent: "claude-code-tmux", key: "claude", model: "sonnet", mode: "bypassPermissions" });
  expect(worker.reasoningEffort).toBeUndefined();
  f.store.close();
});

test("omitting profile snapshots inherited defaults while legacy worker records remain compatible", async () => {
  const f = fixture();
  const record = await spawned(f, parent, task);
  f.config.houses[0]!.pets[0]!.model = "gpt-6.1-sol";
  expect(f.workers.expanded(f.config).houses[0]!.pets.at(-1)!.model).toBe("gpt-6.1-terra");
  delete record.launch; delete record.parentHome;
  setWorkers(f.store.agentRecords, [record]);
  expect(new Sideworkers(f.deps).expanded(f.config).houses[0]!.pets.at(-1)!.model).toBe("gpt-6.1-sol");
  f.store.close();
});

test("unknown, incompatible or invalid profiles fail before reserving a worker or touching VMs", async () => {
  const f = fixture();
  await expect(f.workers.spawn(parent, { ...task, profile: "unknown" })).rejects.toThrow("Unknown sideworker profile");
  const profile = { name: "wrong", agent: "claude-code-tmux", key: "openai", model: "sonnet", mode: "bypassPermissions" };
  f.config.houses[0]!.sideworkerProfiles = [profile];
  await expect(f.workers.spawn(parent, { ...task, profile: "wrong" })).rejects.toThrow("takes anthropic");
  profile.key = "claude"; profile.model = "missing-model";
  await expect(f.workers.spawn(parent, { ...task, profile: "wrong" })).rejects.toThrow("unknown model");
  profile.model = "sonnet"; profile.mode = "missing-mode";
  await expect(f.workers.spawn(parent, { ...task, profile: "wrong" })).rejects.toThrow("unknown mode");
  profile.mode = "auto"; f.config.keys[1]!.houses = ["elsewhere"];
  await expect(f.workers.spawn(parent, { ...task, profile: "wrong" })).rejects.toThrow("not for workspace");
  expect(f.workers.list("home")).toEqual([]); expect(f.reloads()).toBe(0);
  expect(f.store.get("sideworkers.v1.used-names")).toBeUndefined();
  f.store.close();
});

test("configured profiles validate with adapter contracts, unique names and key removal guards", async () => {
  const file = join(tempDir(), "config.yaml");
  writeFileSync(file, "keys:\n  openai: {provider: openai, value: sk-household-test-key}\n  claude: {provider: anthropic, value: sk-ant-api03-test-key}\nhouses:\n  home:\n    network: {allow: []}\n");
  const config = new ConfigStore(file, knownChannelKinds, [], agentCheck(withClaudeCode()));
  const profiles = [{ name: "codex", agent: "codex-app-server", key: "openai", model: "gpt-6.1-terra" }];
  await config.setSideworkerProfiles("home", profiles);
  expect((await config.load()).houses[0]!.sideworkerProfiles).toEqual(profiles);
  const saved = readFileSync(file, "utf8");
  await expect(config.setSideworkerProfiles("home", [{ ...profiles[0]!, key: "claude" }])).rejects.toThrow("takes openai");
  await expect(config.setSideworkerProfiles("home", [{ ...profiles[0]!, mode: "bad-mode" }])).rejects.toThrow("unknown mode");
  await expect(config.setSideworkerProfiles("home", [profiles[0]!, profiles[0]!])).rejects.toThrow("unique");
  await expect(config.setSideworkerProfiles("home", [{ ...profiles[0]!, reasoningEffort: "banana" }])).rejects.toThrow("unsupported reasoning effort");
  expect(readFileSync(file, "utf8")).toBe(saved);
  await expect(config.removeKey("openai")).rejects.toThrow("sideworker-profile:codex");
});

test("successful close posts once only after reconciliation; retry retains original prepared thread", async () => {
  let captures = 0, notices = 0;
  const f = fixture({ prepareClosedNotice: () => { captures++; return async () => { notices++; }; } });
  await spawned(f, parent, task);
  f.deps.reload = async () => { throw new Error("stop unavailable"); };
  await expect(f.workers.close(parent, task.name)).rejects.toThrow("stop unavailable");
  expect(captures).toBe(1); expect(notices).toBe(0);
  f.deps.reload = async () => {};
  await f.workers.close(parent, task.name);
  expect(captures).toBe(1); expect(notices).toBe(1);
  f.store.close();
});

test("in a repository a worker gets its own worktree by default; worktree: false or no repository shares the directory", async () => {
  const asked: string[] = [];
  const f = fixture({ makeWorktree: async (house, from, cwd, name) => {
    asked.push(`${house}/${from}:${cwd}:${name}`);
    return cwd.includes("plain") ? undefined : { cwd: `/home/agent/projects/test/.worktrees/${name}`, branch: `sideworker/${name}`, base: "abc1234" };
  } });
  const own = await spawned(f, parent, task);
  expect(asked).toEqual(["home/parent:/home/agent/projects/test:sw-review"]); // made in the parent's VM
  expect(own).toMatchObject({ cwd: "/home/agent/projects/test/.worktrees/sw-review", worktree: { branch: "sideworker/sw-review", base: "abc1234" } });
  expect(f.workers.expanded(f.config).houses[0]!.pets[2]!.sideworker).toMatchObject({ cwd: own.cwd, branch: "sideworker/sw-review" });
  expect(f.logs.at(-1)).toContain("worktree on sideworker/sw-review from abc1234");
  const shared = await spawned(f, parent, { ...task, name: "sw-live", worktree: false });
  expect(shared.cwd).toBe(task.cwd);
  expect(shared.worktree).toBeUndefined();
  expect(asked).toHaveLength(1); // not asked at all
  await f.workers.close(parent, "sw-live");
  const plain = await spawned(f, parent, { ...task, cwd: "/home/agent/plain", name: "sw-plain" });
  expect(plain).toMatchObject({ cwd: "/home/agent/plain" });
  expect(plain.worktree).toBeUndefined();
  await f.workers.close(parent, "sw-plain");
  await expect(f.workers.spawn(parent, { ...task, name: "sw-odd", worktree: "yes" as unknown as boolean })).rejects.toThrow("worktree must be true or false");
  f.store.close();
});

test("a worktree that cannot be made fails the spawn before any VM, with git's words", async () => {
  const f = fixture({ makeWorktree: async () => { throw new Error("Could not make a git worktree for the sideworker: fatal: invalid reference"); } });
  await expect(f.workers.spawn(parent, task)).rejects.toThrow("invalid reference");
  expect(f.reloads()).toBe(0);
  expect(f.workers.list("home")).toEqual([]);
  f.store.close();
});

test("a worktree that resolves outside the shared home cannot start a VM", async () => {
  const f = fixture({ makeWorktree: async () => ({ cwd: "/home/agent/projects/test/.worktrees/sw-review", branch: "sideworker/sw-review", base: "abcdef0" }),
    resolveDirectory: async (_house, _pet, cwd) => cwd.includes(".worktrees") ? "/tmp/external/sw-review" : cwd });
  await expect(f.workers.spawn(parent, task)).rejects.toThrow("outside the parent's shared home");
  expect(f.workers.list("home")).toEqual([]);
  expect(f.reloads()).toBe(0);
  expect(f.sent).toEqual([]);
});

test("disabled house sideworkers cannot spawn; existing workers pause and resume with the feature", async () => {
  const f = fixture();
  await spawned(f, parent, task);
  f.config.houses[0]!.features = { sideworkers: false };
  expect(f.workers.expanded(f.config).houses[0]!.pets.find(pet => pet.name === task.name)?.enabled).toBe(false);
  await expect(f.workers.spawn(parent, { ...task, name: "sw-disabled" })).rejects.toThrow("disabled in this workspace");
  expect(f.workers.list("home")).toHaveLength(1);
  f.config.houses[0]!.features.sideworkers = true;
  expect(f.workers.expanded(f.config).houses[0]!.pets.find(pet => pet.name === task.name)?.enabled).toBe(true);
  f.config.houses[0]!.pets[0]!.enabled = false;
  expect(f.workers.expanded(f.config).houses[0]!.pets.find(pet => pet.name === task.name)?.enabled).toBe(false);
  await f.workers.close(parent, task.name);
  f.store.close();
});

test("a worker is announced at once in its parent's place, then shown up with its thread; closing keeps the thread, across a restart", async () => {
  const events: string[] = [];
  const f = fixture({
    announce: async (worker, text) => { events.push(`announce ${worker.parent} ${worker.name}: ${text.split("\n")[0]}`); return { place: "parent-place", ref: "post-1" as never }; },
    threadLink: async worker => ({ url: `https://t.me/c/1/${worker.name}`, channel: "telegram-private:1" }),
    rewrite: async (worker, notice, text, link) => { events.push(`${notice.ref} ${worker.name}: ${text.split("\n")[0]} [${link?.url}]`); },
    prepareClosedNotice: (_house, name, remove) => { events.push(`prepare ${name}${remove ? " (remove)" : ""}`); return async () => { events.push(`closed ${name}`); }; },
  });
  await spawned(f, parent, task);
  expect(events).toEqual([
    "announce parent sw-review: <b>⏳ Starting sideworker ⛏️ sw-review…</b>",
    "post-1 sw-review: <b>✅ Spawned new sideworker ⛏️ sw-review</b> [https://t.me/c/1/sw-review]",
  ]);
  expect(f.workers.list("home")[0]!.announcement).toEqual({ place: "parent-place", ref: "post-1" as never });
  events.length = 0;
  await new Sideworkers(f.deps).close(parent, "sw-review");
  // Its thread is not removed: the finished card keeps the button that opens it.
  expect(events).toEqual(["prepare sw-review", "closed sw-review", "post-1 sw-review: <b>⏹ Sideworker ⛏️ sw-review finished</b> [https://t.me/c/1/sw-review]"]);
  f.store.close();
});

test("a failed announcement or spawn: no handle kept; a worker that never came up has its thread removed too", async () => {
  const events: string[] = [];
  const f = fixture({ announce: async () => { throw new Error("chat down"); }, ready: async () => false,
    prepareClosedNotice: (_house, name, remove) => async () => { events.push(`closed ${name}${remove ? " (removed)" : ""}`); } });
  await spawned(f, parent, task);
  expect(events).toEqual(["closed sw-review (removed)"]);
  expect(f.workers.list("home")).toEqual([]);
  const g = fixture({ announce: async () => { throw new Error("chat down"); } });
  await spawned(g, parent, task);
  expect(g.workers.list("home")[0]!.announcement).toBeUndefined();
  f.store.close(); g.store.close();
});

test("a channel removed between the call and its turn in the queue refuses the worker", async () => {
  const f = fixture();
  const spawning = f.workers.spawn(parent, task);
  f.config.houses[0]!.channels = []; // gone before the queue takes the call
  await expect(spawning).rejects.toThrow("The calling conversation is no longer available; spawn the sideworker again");
  expect(f.workers.list("home")).toEqual([]);
  f.store.close();
});

test("a channel the saved config dropped while Chat still has it open (its reload pending) refuses the worker", async () => {
  let applied: Household | undefined;
  const f = fixture({ place: (h, p, place) => fakeSpawnPlace(() => applied!)(h, p, place) });
  applied = structuredClone(f.config); // Chat's view: the channel is still open
  f.config.houses[0]!.channels = []; // the saved household.yaml: gone
  await expect(f.workers.spawn(parent, task)).rejects.toThrow("The calling conversation is no longer available; spawn the sideworker again");
  expect(f.workers.list("home")).toEqual([]);
  f.store.close();
});

test("a channel closed or dropped while the worktree is made refuses the worker at admission", async () => {
  const worktree = { cwd: "/home/agent/projects/test/.worktrees/sw-review", branch: "sideworker/sw-review", base: "abcdef0" };
  // Closed in Chat while git runs: the saved config still has it.
  let closed = false, made = 0;
  const open = fixture({ makeWorktree: async () => { made++; closed = true; return worktree; } });
  const chat = open.deps.place;
  open.deps.place = (h, p, place) => { if (closed) throw new HouseholdError("The requested place is not open"); return chat(h, p, place); };
  await expect(open.workers.spawn(parent, task)).rejects.toThrow("The calling conversation is no longer available; spawn the sideworker again");
  expect(made).toBe(1); // refused after the worktree, at admission
  expect(open.workers.list("home")).toEqual([]);
  // Dropped from the saved config while git runs: Chat still has it open (its reload pending).
  let applied: Household | undefined;
  const saved = fixture({ place: (h, p, place) => fakeSpawnPlace(() => applied!)(h, p, place), makeWorktree: async () => { made++; saved.config.houses[0]!.channels = []; return worktree; } });
  applied = structuredClone(saved.config);
  await expect(saved.workers.spawn(parent, task)).rejects.toThrow("The calling conversation is no longer available; spawn the sideworker again");
  expect(made).toBe(2);
  expect(saved.workers.list("home")).toEqual([]);
  open.store.close(); saved.store.close();
});

test("a channel the saved config drops while admission waits on reservations refuses the worker, and nothing is announced", async () => {
  let applied: Household | undefined, checks = 0;
  const announced: string[] = [];
  const f = fixture({ place: (h, p, place) => fakeSpawnPlace(() => applied!)(h, p, place),
    // The second check is admission's: the saved config drops the channel while it waits; Chat still has it open.
    // A new save is a new object: a read taken before the wait keeps the old one.
    reserved: async () => { if (++checks > 1) f.config.houses = [{ ...f.config.houses[0]!, channels: [] }]; return false; },
    announce: async (_worker, text) => { announced.push(text); return { place: "parent-place", ref: "post-1" as never }; } });
  applied = structuredClone(f.config);
  await expect(f.workers.spawn(parent, task)).rejects.toThrow("The calling conversation is no longer available; spawn the sideworker again");
  expect(checks).toBe(2);
  expect(f.workers.list("home")).toEqual([]);
  expect(announced).toEqual([]);
  f.store.close();
});

test("the worker's origin is checked again by the place it captured, not the bot's turn now", async () => {
  const asked: (string | undefined)[] = [];
  const f = fixture();
  const chat = f.deps.place;
  f.deps.place = (h, p, place) => { asked.push(place); return chat(h, p, place); };
  await spawned(f, parent, task);
  expect(asked).toEqual([undefined, "pet:parent@c1", "pet:parent@c1"]); // the call, its turn in the queue, admission
  f.store.close();
});

test("worker placement is captured before asynchronous setup, stays in one channel, and survives reload", async () => {
  // The bot's turn (no place named) moves to Telegram while the worker is set up; a place named is resolved as it is.
  let selected = { channel: "slack-private:T:D", origin: "inbox@slack-private:T:D", publicOrigin: "inbox@c2" };
  const f = fixture({ place: (h, p, place) => place === undefined ? { ...selected } : fakeSpawnPlace(() => f.config)(h, p, place), resolveDirectory: async (_h, _p, cwd) => { selected = { channel: "telegram-private:1", origin: "inbox@telegram-private:1", publicOrigin: "inbox@c1" }; return cwd; } });
  f.config.houses[0]!.channels.push({ kind: "slack-private", chat: "T:D", token: "test", fields: { appToken: "test" }, pets: ["parent"] });
  const worker = await spawned(f, parent, { ...task, placement: "same" });
  expect(worker).toMatchObject({ channel: "slack-private:T:D", originPlace: "inbox@slack-private:T:D", place: "inbox@c2", placement: "same" });
  const resumed = new Sideworkers(f.deps);
  const house = resumed.expanded(f.config).houses[0]!;
  expect(house.channels[0]!.pets).not.toContain(worker.name);
  expect(house.channels[1]!.pets).toContain(worker.name);
  expect(house.pets.find(p => p.name === worker.name)?.chatPlace).toBe("inbox@slack-private:T:D");
  f.config.houses[0]!.channels.pop();
  expect(resumed.expanded(f.config).houses[0]!.channels[0]!.pets).not.toContain(worker.name);
  const schema = sideworkerTools(f.workers).find(t => t.name === "sideworker_spawn")!.inputSchema as any;
  expect(schema.properties.place.type).toBe("string");
  expect(schema.properties.placement.enum).toEqual(["same", "thread"]);
  f.store.close();
});


test("Claude connectors are captured from the parent, including profile launches, and never leak to another adapter", async () => {
  const f = fixture();
  const house = f.config.houses[0]!;
  Object.assign(house.pets[0]!, { agent: "claude-code-tmux", key: "claude", model: "opus", mode: "auto", settings: { claudeAiConnectors: "true" } });
  house.sideworkerProfiles = [{ name: "small", agent: "claude-code-tmux", key: "claude", model: "haiku" }, { name: "codex", agent: "codex-app-server", key: "openai" }];
  for (const profile of [undefined, "small"]) {
    const worker = await spawned(f, parent, { ...task, name: profile ? "sw-small" : "sw-default", profile });
    expect(worker.launch?.settings).toEqual({ claudeAiConnectors: "true" });
  }
  house.pets[0]!.settings = {};
  const restored = new Sideworkers(f.deps).expanded(f.config);
  expect(restored.houses[0]!.pets.slice(2).map(pet => pet.settings)).toEqual([{ claudeAiConnectors: "true" }, { claudeAiConnectors: "true" }]);
  house.pets[0]!.settings = { claudeAiConnectors: "true" };
  await spawned(f, parent, { ...task, name: "sw-codex", profile: "codex" });
  expect(f.workers.expanded(f.config).houses[0]!.pets.at(-1)!.settings).toBeUndefined();
  f.store.close();
});

test("bot-selected VM sizes share the pool with scouts; failed cleanup retains allocation", async () => {
  const f = fixture();
  seedAgents(f.store.agentRecords, { scouts: [{ id: "scout-one", house: "home", parent: "other", status: "running", createdAt: 1, definition: { resources: { cpus: 2, memoryMiB: 2048 } } as never }] });
  f.config.houses[0]!.resources = { cpus: 8, memoryMiB: 8192 };
  const { cpus: _cpus, memoryMiB: _memory, ...unsized } = task;
  await expect(f.workers.spawn(parent, unsized)).rejects.toThrow("Choose cpus and memoryMiB");
  await expect(f.workers.spawn(parent, { ...unsized, cpus: 1 })).rejects.toThrow("workspace_resources");
  const worker = await spawned(f, parent, { ...task, cpus: 1, memoryMiB: 512 });
  expect(worker).toMatchObject({ cpus: 1, memoryMiB: 512 });
  expect(await f.workers.resources(parent)).toMatchObject({ available: { cpus: 1, memoryMiB: 3584 } });
  await expect(f.workers.spawn(parent, { ...task, name: "sw-too-big", cpus: 2 })).rejects.toThrow("available 1 vCPU");
  f.deps.reload = async () => { throw new Error("cleanup failed"); };
  await expect(f.workers.close(parent, task.name)).rejects.toThrow("cleanup failed");
  expect((await f.workers.resources(parent)).available.cpus).toBe(1);
  f.deps.reload = async () => {};
  await f.workers.close(parent, task.name);
  expect((await f.workers.resources(parent)).available.cpus).toBe(2);
  f.store.close();
});

test("simultaneous scout and sideworker spawns cannot spend the same remaining CPU", async () => {
  const { Scouts } = await import("../../src/app/scouts");
  const f = fixture();
  const house = f.config.houses[0]!;
  house.resources = { cpus: 6, memoryMiB: 8192 };
  house.features = { scouts: true, sideworkers: true };
  house.scoutAgent = { agent: "codex-app-server", key: "openai" };
  const scouts = new Scouts({
    registry: f.store.agentRecords, place: f.deps.place, configured: f.deps.configured,
    choose: async () => "yes", prepare: async (run, decision) => ({ definition: run.scout, parent: run.parent, homePath: "/tmp/test", instructions: "", network: { kind: "allowlist", allow: decision.network.entries } }),
    harness: () => ({ label: "Codex", providers: [], image: { label: "Codex image", release: "0.29.0", digest: "sha256:0123456789ab" } }), access: { eligible: () => ({ ok: false as const, reason: "none" }), allowed: () => false },
    launch: async () => {}, ready: async () => true, remove: async () => {}, closedNotice: () => async () => {}, notice: async () => {}, send: () => {}, secret: async () => {}, log: () => {},
  });
  const results = await Promise.allSettled([
    f.workers.spawn(parent, { ...task, cpus: 2, memoryMiB: 1024 }),
    scouts.spawn(parent, { network: "open", task: "Check", cpus: 2, memoryMiB: 1024 }),
  ]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
  expect((await f.workers.resources(parent)).available.cpus).toBe(0);
  await scouts.stop();
  for (const worker of f.workers.list("home")) await f.workers.close(parent, worker.name);
  expect((await f.workers.resources(parent)).available.cpus).toBe(2);
  f.store.close();
});

test("a worker whose VM starts again after its spawn is told so; not on its first start, nor once closing", async () => {
  const during: (string | undefined)[] = [];
  let workers: Sideworkers;
  const f = fixture({ reload: async () => { during.push(workers?.restartNotice("home", "sw-review")); } });
  workers = f.workers;
  await spawned(f, parent, task);
  expect(during).toEqual([undefined]); // the spawn's own reload: no restart, the task comes next
  const notice = f.workers.restartNotice("home", "sw-review")!;
  expect(notice).toContain("your VM was restarted");
  expect(notice).toContain(`working directory ${task.cwd}`);
  expect(notice).toContain("parent parent");
  expect(notice).toContain("not a new task");
  expect(new Sideworkers(f.deps).restartNotice("home", "sw-review")).toBe(notice); // after a daemon restart too
  expect(f.workers.restartNotice("home", "parent")).toBeUndefined();
  expect(f.workers.restartNotice("home", "sw-nobody")).toBeUndefined();
  await f.workers.close(parent, "sw-review");
  expect(f.workers.restartNotice("home", "sw-review")).toBeUndefined();
  f.store.close();
});

test("a start a Household restart cut off is resumed: the worker gets its task, its parent and the card are told", async () => {
  const boot = Promise.withResolvers<void>();
  const shown: string[] = [];
  const f = fixture({ reload: async () => { await boot.promise; },
    announce: async (_worker, text) => { shown.push(text.split("\n")[0]!); return { place: "parent-place", ref: "post-1" as never }; },
    rewrite: async (_worker, _notice, text) => { shown.push(text.split("\n")[0]!); } });
  await f.workers.spawn(parent, task);
  await Bun.sleep(0);
  expect(shown).toEqual(["<b>⏳ Starting sideworker ⛏️ sw-review…</b>"]);
  // Household restarts while the VM boots: nothing of the start is in memory any more.
  f.deps.reload = async () => {};
  const restarted = new Sideworkers(f.deps);
  expect(restarted.restartNotice("home", "sw-review")).toBeUndefined(); // it never had its task: no "restarted" story
  expect(await sideworkerTools(restarted).find(t => t.name === "sideworkers")!.call(parent, {})).not.toContain("Please review");
  restarted.start();
  await restarted.started("home", "sw-review");
  restarted.stop();
  expect(f.sent).toEqual([{ house: "home", pet: "sw-review", text: task.task }, UP("sw-review")]);
  expect(shown).toEqual(["<b>⏳ Starting sideworker ⛏️ sw-review…</b>", "<b>✅ Spawned new sideworker ⛏️ sw-review</b>"]); // not announced twice
  expect(new Sideworkers(f.deps).list("home")[0]!.starting).toBeUndefined();
  expect(new Sideworkers(f.deps).restartNotice("home", "sw-review")).toContain("your VM was restarted");
  // (The cut-off start of the first instance never resumes: its VM boot never ends here, as in a real restart.)
  f.store.close();
});

test("a reused name whose start fails keeps the earlier worker's thread; another bot cannot take the name", async () => {
  const removals: boolean[] = [];
  const f = fixture({ prepareClosedNotice: (_house, _name, remove) => { removals.push(!!remove); return async () => {}; } });
  f.config.houses[0]!.channels[0]!.pets.push("other");
  Object.assign(f.config.houses[0]!.pets[1]!, { agent: "codex-app-server", model: "gpt-6.1-terra", key: "openai" });
  await spawned(f, parent, task);
  await f.workers.close(parent, task.name);
  f.deps.ready = async () => false;
  await spawned(f, parent, task);
  expect(removals).toEqual([false, false]); // closed: kept; reused and failed: kept too
  await spawned(f, parent, { ...task, name: "sw-fresh" });
  expect(removals).toEqual([false, false, true]); // a new name that never came up: its own new thread goes
  await expect(f.workers.spawn({ house: "home", pet: "other" }, task)).rejects.toThrow("used by parent's sideworker");
  f.store.close();
});

test("a name from before Household kept who used it is not handed over, to any bot", async () => {
  const f = fixture();
  f.store.set("sideworkers.v1.used-names", JSON.stringify(["home/sw-review"])); // state written by an older Household
  const workers = new Sideworkers(f.deps);
  await expect(workers.spawn(parent, task)).rejects.toThrow("whose bot is not known");
  expect(workers.list("home")).toEqual([]);
  f.store.close();
});

test("a scout spawned while a reused name's old session is reset cannot spend the same remaining CPU", async () => {
  const { Scouts } = await import("../../src/app/scouts");
  let scoutSpawn: Promise<unknown> | undefined;
  let scouts: InstanceType<typeof Scouts> | undefined;
  // The scout asks exactly while the reused worker's old session is being reset.
  const f = fixture({ resetSession: async () => { scoutSpawn = scouts!.spawn(parent, { network: "open", task: "Check", cpus: 2, memoryMiB: 1024 }); await scoutSpawn.catch(() => {}); } });
  const house = f.config.houses[0]!;
  house.resources = { cpus: 6, memoryMiB: 8192 };
  house.features = { scouts: true, sideworkers: true };
  house.scoutAgent = { agent: "codex-app-server", key: "openai" };
  await spawned(f, parent, { ...task, cpus: 2, memoryMiB: 1024 });
  await f.workers.close(parent, task.name);
  scouts = new Scouts({
    registry: f.store.agentRecords, place: f.deps.place, configured: f.deps.configured,
    choose: async () => "yes", prepare: async (run, decision) => ({ definition: run.scout, parent: run.parent, homePath: "/tmp/test", instructions: "", network: { kind: "allowlist", allow: decision.network.entries } }),
    harness: () => ({ label: "Codex", providers: [], image: { label: "Codex image", release: "0.29.0", digest: "sha256:0123456789ab" } }), access: { eligible: () => ({ ok: false as const, reason: "none" }), allowed: () => false },
    launch: async () => {}, ready: async () => true, remove: async () => {}, closedNotice: () => async () => {}, notice: async () => {}, send: () => {}, secret: async () => {}, log: () => {},
  });
  const free = (await f.workers.resources(parent)).available.cpus;
  const worker = await Promise.allSettled([f.workers.spawn(parent, { ...task, cpus: free, memoryMiB: 1024 })]);
  const results = [worker[0]!, ...(await Promise.allSettled([scoutSpawn!]))];
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1); // one of them, never both
  expect((await f.workers.resources(parent)).available.cpus).toBe(free - (results[0]!.status === "fulfilled" ? free : 2));
  await scouts.stop();
  await f.workers.started("home", task.name);
  f.store.close();
});


test("startup keeps its delivery gate until the task is durable, then releases it", async () => {
  const dispatch = Promise.withResolvers<void>();
  let taskRef: unknown;
  const released: string[] = [];
  const f = fixture({
    dispatch: async (_caller, _name, _task, ref) => { taskRef = ref; await dispatch.promise; },
    releaseDelivery: (house, name) => {
      expect(f.workers.worker(house, name)?.starting).toBeUndefined();
      released.push(name);
    },
  });
  try {
    await f.workers.spawn(parent, task);
    await new Promise(resolve => setTimeout(resolve, 0));
    const worker = f.workers.worker("home", task.name)!;
    expect(worker.starting).toBeDefined();
    expect(taskRef).toBe(sideworkerTaskRef(worker));
    expect(released).toEqual([]);
    dispatch.resolve();
    await f.workers.started("home", task.name);
    expect(released).toEqual([task.name]);
  } finally { f.store.close(); }
});

test("failed startup reports retained messages and never releases delivery", async () => {
  let released = false;
  const f = fixture({ ready: async () => false, pendingMessages: () => 4, releaseDelivery: () => { released = true; } });
  try {
    await spawned(f, parent, task);
    expect(released).toBe(false);
    expect(f.sent).toEqual([{ house: "home", pet: "parent", text: expect.stringContaining("4 queued message(s) remain undelivered and are kept for the next spawn with the same name") }]);
  } finally { f.store.close(); }
});

test("a worker never starts in its parent's working directory, where the parent's instructions and skills are", async () => {
  const links: Record<string, string> = { "/home/agent/projects/linked": "/home/agent/work/app" };
  const f = fixture({ resolveDirectory: async (_h, _p, cwd) => links[cwd] ?? cwd });
  for (const cwd of ["/home/agent/work", "/home/agent/work/app", "/home/agent/projects/linked"]) {
    await expect(f.workers.spawn(parent, { ...task, cwd })).rejects.toThrow("inside your working directory /home/agent/work");
  }
  expect(f.workers.list("home")).toEqual([]);
  expect(await spawned(f, parent, { ...task, cwd: "/home/agent/workshop" })).toMatchObject({ cwd: "/home/agent/workshop" });
  f.store.close();
});

test("a name kept for a VM the owner keeps, or taken by a deletion not carried out yet, is no worker's", async () => {
  const f = fixture({ reserved: (house, name) => house === "home" && name === "sw-kept" });
  await expect(f.workers.spawn(parent, { ...task, name: "sw-kept" })).rejects.toThrow("taken by a VM or an agent");
  expect(f.workers.list("home")).toEqual([]);
  expect(f.reloads()).toBe(0);
  await spawned(f, parent, task);
});

test("a close asks to delete the worker's VM only while its record is the worker's; one whose VM could not go then finishes once a reload deletes it", async () => {
  let pending = true;
  const asked: string[] = [];
  const f = fixture({ discard: (house, name, parentName) => { asked.push(`${house}/${name} of ${parentName}`); }, discarding: () => pending });
  await spawned(f, parent, task);
  await expect(f.workers.closeForOwner("home", task.name)).rejects.toThrow("could not be removed yet");
  expect(asked).toEqual(["home/sw-review of parent"]);
  expect(f.workers.list("home")).toMatchObject([{ name: task.name, closing: true }]);
  // A reload deleted it later: the close finishes by itself.
  pending = false;
  f.workers.vmDeleted("home", task.name);
  expect(f.workers.list("home")).toEqual([]);
  expect(f.logs).toContain("sideworker home/sw-review closed: its VM was deleted on a later reload");
  // A restart finds a record closing: it asks again.
  setWorkers(f.store.agentRecords, [{ house: "home", name: "sw-old", parent: "parent", cwd: "/x", createdAt: 1, cpus: 1, memoryMiB: 512, closing: true }]);
  new Sideworkers(f.deps);
  expect(asked).toEqual(["home/sw-review of parent", "home/sw-old of parent"]);
});

test("a name is checked again as the worker is published: one taken meanwhile (a VM, an agent still placed) is refused, nothing reserved", async () => {
  let checks = 0;
  const f = fixture({ reserved: async () => ++checks > 1 });
  await expect(f.workers.spawn(parent, task)).rejects.toThrow("taken by a VM or an agent");
  expect(checks).toBe(2);
  expect(f.workers.list("home")).toEqual([]);
  expect(workspaceAllocations(f.store.agentRecords.list(), "home")).toEqual([]);
  expect(f.reloads()).toBe(0);
});

test("a live worker whose VM a confirmed removal deleted is closed for good: its record goes, its bot is told", async () => {
  const f = fixture();
  await spawned(f, parent, task);
  f.workers.vmDeleted("home", task.name);
  expect(f.workers.list("home")).toEqual([]);
  expect(new Sideworkers(f.deps).list("home")).toEqual([]);
  expect(f.workers.expanded(f.config).houses[0]!.pets.map(({ name }) => name)).toEqual(["parent", "other"]);
  expect(f.sent.at(-1)).toEqual({ house: "home", pet: "parent", text: expect.stringContaining(`your sideworker ${task.name} was removed by your human: its VM was deleted`) });
  expect(f.logs).toContain(`sideworker home/${task.name} closed: its VM was deleted (your human removed it)`);
});

test("the store decides what to retire: a record there that memory does not hold is retired all the same", async () => {
  const f = fixture();
  const blind = new Sideworkers(f.deps); // made before the worker: its memory has none
  await spawned(f, parent, task);
  blind.vmDeleted("home", task.name);
  expect(storedWorkers(f.store.agentRecords)).toEqual([]);
});

test("a record change that cannot be written leaves memory as it was", async () => {
  const f = fixture();
  await spawned(f, parent, task);
  f.fail(true);
  // A prune (its bot gone from the config) that cannot be written: the worker stays, in memory and on disk.
  const without = { ...f.config, houses: f.config.houses.map((house) => ({ ...house, pets: house.pets.filter((pet) => pet.name !== "parent") })) };
  expect(() => f.workers.expanded(without)).toThrow("disk full");
  expect(f.workers.list("home").map(({ name }) => name)).toEqual([task.name]);
  // Nor a close.
  await expect(f.workers.closeForOwner("home", task.name)).rejects.toThrow("disk full");
  expect(f.workers.list("home")).toMatchObject([{ name: task.name }]);
  expect(f.workers.list("home")[0]!.closing).toBeUndefined();
  f.fail(false);
  expect(storedWorkers(f.store.agentRecords).map(({ name }) => name)).toEqual([task.name]);
});

test("a deleted bot's sideworker names are never handed back to a bot made again under its name (nor to any other)", async () => {
  const f = fixture();
  await spawned(f, parent, task);
  await f.workers.close(parent, task.name);
  expect(f.workers.formerOf("home", parent.pet)).toEqual([task.name]);
  f.workers.forgetBot("home", parent.pet);
  expect(f.workers.formerOf("home", parent.pet)).toEqual([]);
  // The same name, by a bot made again under the parent's: refused, in this run and the next.
  await expect(f.workers.spawn(parent, task)).rejects.toThrow("whose bot is not known");
  await expect(new Sideworkers(f.deps).spawn(parent, task)).rejects.toThrow("whose bot is not known");
  f.store.close();
});

test("a start that ends as the daemon stops (its mailbox closed) settles quietly: its parent's notice is logged as not delivered, nothing rejects", async () => {
  const f = fixture({ send: () => { throw new Error("the database is closed"); } });
  const worker = await f.workers.spawn(parent, task);
  await f.workers.started(parent.house, worker.name);
  expect(f.logs.some((line) => line.includes("sideworker notice to home/parent not delivered: the database is closed"))).toBe(true);
  f.store.close();
});

test("a spawn is bound to the bot that asked: deleted and made again while the spawn prepares, no worker is published for the new one", async () => {
  let identity: string | undefined = "first";
  let preparing!: () => void;
  const prepared = new Promise<void>((resolve) => { preparing = resolve; });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const incarnated: string[] = [];
  const f = fixture({
    parentIdentity: () => identity,
    resolveDirectory: async (_h, _p, cwd) => { preparing(); await held; return cwd; },
    incarnate: (_house, name) => { incarnated.push(name); },
  });
  const spawning = f.workers.spawn(parent, task);
  await prepared;
  identity = "second"; // its bot deleted and made again meanwhile
  release();
  await expect(spawning).rejects.toThrow("Your bot was deleted or replaced while this sideworker was being prepared");
  expect([f.workers.list("home"), incarnated]).toEqual([[], []]);
  // A bot being deleted spawns nothing at all.
  identity = undefined;
  await expect(f.workers.spawn(parent, task)).rejects.toThrow("Your bot is being deleted");
  f.store.close();
});

test("a spawn queued behind a slow one is bound to the bot as it asked: deleted and made again meanwhile, neither publishes a worker nor writes into the new one's home", async () => {
  let identity: string | undefined = "first";
  let preparing!: () => void;
  const prepared = new Promise<void>((resolve) => { preparing = resolve; });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let slow = true;
  const worktrees: string[] = [];
  const f = fixture({
    parentIdentity: () => identity,
    resolveDirectory: async (_h, _p, cwd) => { if (slow) { slow = false; preparing(); await held; } return cwd; },
    makeWorktree: async (_house, _pet, _cwd, name) => { worktrees.push(name); return undefined; },
  });
  const first = f.workers.spawn(parent, task);
  await prepared;
  const second = f.workers.spawn(parent, { ...task, name: "sw-queued" }); // asked by the first bot, waits behind
  identity = "second"; // that bot deleted and made again meanwhile
  release();
  await expect(first).rejects.toThrow("deleted");
  await expect(second).rejects.toThrow("deleted");
  expect([f.workers.list("home"), worktrees]).toEqual([[], []]);
  f.store.close();
});

test("a name reused resets the session of its home as recorded when the spawn was asked: one taken since is not the one reset", async () => {
  let owner = "former", gating = false;
  const resets: (string | undefined)[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let preparing!: () => void;
  const prepared = new Promise<void>((resolve) => { preparing = resolve; });
  const f = fixture({
    homeOwner: () => owner,
    resolveDirectory: async (_h, _p, cwd) => { if (gating) { preparing(); await held; } return cwd; },
    resetSession: async (_house, _name, _agent, recorded) => { resets.push(recorded); },
  });
  await spawned(f, parent, task);
  await f.workers.close(parent, task.name); // the name is used: spawning it again reuses its home
  gating = true;
  const again = f.workers.spawn(parent, task);
  await prepared;
  owner = "another"; // its home taken since
  release();
  await again;
  expect(resets).toEqual(["former"]);
  f.store.close();
});

test("a worker spawned from the web chat gets its own place there, even asked to share: no config lists that channel", async () => {
  const web = { channel: "web:admin", origin: "pet:parent@web:admin", publicOrigin: "pet:parent@c9", ownPlace: true as const };
  const f = fixture({ place: () => ({ ...web }) });
  const worker = await spawned(f, parent, { ...task, placement: "same" });
  expect(worker).toMatchObject({ channel: "web:admin", originPlace: "pet:parent@web:admin", place: "pet:sw-review@c9", placement: "thread" });
  expect(new Sideworkers(f.deps).expanded(f.config).houses[0]!.pets.find((pet) => pet.name === worker.name)?.chatPlace).toBeUndefined();
  f.store.close();
});

test("a worker whose bot becomes unavailable as it starts waits, kept, never rolled back nor deleted; it starts once a reload places them again, after a restart too", async () => {
  let held = false;
  const discarded: string[] = [];
  // The reload its start runs makes its bot unavailable (a harness gone, a sign-in lost): it is not placed, so not ready.
  let reloads = 0;
  const f = fixture({ held: () => held, placed: () => !held, reload: async () => { reloads++; held = true; }, ready: async () => !held, discard: (house, name) => { discarded.push(`${house}/${name}`); } });
  await spawned(f, parent, task);
  expect(f.workers.list("home")).toMatchObject([{ name: task.name }]);
  expect(storedWorkers(f.store.agentRecords)).toMatchObject([{ name: task.name, starting: expect.anything() }]);
  expect([discarded, f.sent.filter(({ text }) => text.includes("did not start"))]).toEqual([[], []]);
  expect(f.logs).toContain(`sideworker home/${task.name}: its start waits: its bot can't run right now (it goes on once it can)`);
  // A restart meanwhile: its start resumes, and waits again.
  const restarted = new Sideworkers(f.deps);
  restarted.start();
  await restarted.started("home", task.name);
  restarted.stop();
  expect([discarded, restarted.list("home").map(({ name }) => name)]).toEqual([[], [task.name]]);
  // Placed again: the reload's end resumes it from that placement (no reload of its own), and it gets its task.
  held = false;
  const before = reloads;
  restarted.resumeStarts();
  await restarted.started("home", task.name);
  expect(reloads).toBe(before);
  expect(f.sent).toEqual([{ house: "home", pet: task.name, text: task.task }, UP(task.name)]);
  expect(discarded).toEqual([]);
});

test("a spawn whose bot loses its access while it is prepared makes no worktree, and publishes no worker", async () => {
  for (const when of ["before its worktree", "while its worktree is made"] as const) {
    const call = new AbortController();
    const made: string[] = [];
    const f = fixture({
      resolveDirectory: async (_h, _p, cwd) => { if (when === "before its worktree") call.abort(); return cwd; },
      makeWorktree: async (_house, _from, cwd, name) => { made.push(name); if (when === "while its worktree is made") call.abort(); return { cwd: `${cwd}/.worktrees/${name}`, branch: `sideworker/${name}`, base: "abcdef0" }; },
    });
    await expect(f.workers.spawn(parent, task, call.signal)).rejects.toThrow("lost its access");
    expect([when, made, f.workers.list("home"), f.reloads()]).toEqual([when, when === "before its worktree" ? [] : [task.name], [], 0]);
  }
});

test("sideworker_spawn passes its call's fenced signal on: a call whose bot lost its access spawns nothing", async () => {
  const f = fixture();
  const spawn = sideworkerTools(f.workers).find((tool) => tool.name === "sideworker_spawn")!;
  await expect(spawn.call(parent, task, AbortSignal.abort())).rejects.toThrow("lost its access");
  expect(f.workers.list("home")).toEqual([]);
});

test("a name reused: its bot losing its access while the former home's lock is waited for resets nothing and spawns nothing", async () => {
  const resets: string[] = [];
  const call = new AbortController();
  let revokeWhileWaiting = false;
  // As the daemon does: wait for the home's lock, then, under it, check the spawn still stands, then reset.
  const f = fixture({ resetSession: async (house, name, _agent, _owner, stillAsked) => {
    if (revokeWhileWaiting) call.abort();
    await Bun.sleep(1);
    stillAsked?.();
    resets.push(`${house}/${name}`);
  } });
  await spawned(f, parent, task);
  await f.workers.close(parent, task.name);
  revokeWhileWaiting = true;
  await expect(f.workers.spawn(parent, task, call.signal)).rejects.toThrow("lost its access");
  expect([resets, f.workers.list("home")]).toEqual([[], []]);
});

test("a worker's record is registered with its incarnation and its bot's, in one transaction with its name; a restart reads the same records, the same expansion and budget", async () => {
  const incarnated: string[] = [];
  const f = fixture({ parentIdentity: () => "inc-parent", incarnate: (house, name, parent) => { incarnated.push(`${house}/${name} of ${parent}`); return "inc-worker"; } });
  await spawned(f, parent, task);
  expect(incarnated).toEqual(["home/sw-review of parent"]);
  const [row] = f.store.agentRecords.list("sideworker");
  expect(row).toMatchObject({ house: "home", name: "sw-review", role: "sideworker", parent: "parent", incarnation: "inc-worker", parentIncarnation: "inc-parent", state: "active", cpus: 3, memoryMiB: 2048 });
  expect(row!.agentId).toMatch(/^agt-[0-9a-f]{24}$/);
  // A change of its own (it idles) keeps its id, its identity and its place in the order.
  f.idle(true); await f.workers.tick();
  expect(f.store.agentRecords.list("sideworker")).toMatchObject([{ agentId: row!.agentId, incarnation: "inc-worker" }]);
  const restarted = new Sideworkers(f.deps);
  expect(restarted.list("home")).toEqual(f.workers.list("home"));
  expect(restarted.expanded(f.config)).toEqual(f.workers.expanded(f.config));
  expect(await restarted.resources(parent)).toEqual(await f.workers.resources(parent));
  // Closed: its record goes, as before (a closed worker keeps no record; its name history stays).
  await restarted.close(parent, task.name);
  expect(f.store.agentRecords.list("sideworker")).toEqual([]);
  expect(JSON.parse(f.store.get("sideworkers.v1.used-names")!)).toEqual(["home/sw-review"]);
  f.store.close();
});

test("a worker's admission is one write: its record, its name history and its incarnation go together or not at all", async () => {
  // Its incarnation cannot be made: nothing of it is written, nothing kept in memory.
  const f = fixture({ incarnate: () => { throw new Error("database is locked"); } });
  await expect(f.workers.spawn(parent, task)).rejects.toThrow("database is locked");
  expect([f.workers.list("home"), f.store.agentRecords.list(), f.store.get("sideworkers.v1.used-names"), f.store.get("sideworkers.v1.used-by")]).toEqual([[], [], undefined, undefined]);
  f.store.close();
  // Its record cannot be written: no name marked used either.
  const g = fixture();
  g.fail(true);
  await expect(g.workers.spawn(parent, task)).rejects.toThrow("disk full");
  expect([g.workers.list("home"), g.store.get("sideworkers.v1.used-names")]).toEqual([[], undefined]);
  g.fail(false);
  await spawned(g, parent, task);
  expect(g.workers.list("home").map(({ name }) => name)).toEqual([task.name]);
  g.store.close();
});

test("a prune of several workers is one write: one that cannot be removed keeps them all, in memory and in the records", async () => {
  const f = fixture();
  await spawned(f, parent, task);
  await spawned(f, parent, { ...task, name: "sw-second", cpus: 1, memoryMiB: 512 });
  let deletes = 0;
  const remove = f.store.agentRecords.delete.bind(f.store.agentRecords);
  f.deps.registry.delete = (agentId) => { if (++deletes === 2) throw new Error("disk full"); remove(agentId); };
  const without = { ...f.config, houses: f.config.houses.map((house) => ({ ...house, pets: house.pets.filter((pet) => pet.name !== "parent") })) };
  expect(() => f.workers.expanded(without)).toThrow("disk full");
  expect(f.workers.list("home").map(({ name }) => name)).toEqual([task.name, "sw-second"]);
  expect(storedWorkers(f.store.agentRecords).map(({ name }) => name)).toEqual([task.name, "sw-second"]);
  f.store.close();
});

test("no sideworker spawns while a backup copies its bot's home or its workspace's skills: refused, said as a moment's wait", async () => {
  let held = true;
  const f = fixture({ backupHeld: (house, parent) => held && house === "home" && parent === "parent" });
  await expect(f.workers.spawn(parent, task)).rejects.toThrow("Your home is being backed up for a moment: spawn the sideworker again shortly");
  expect(f.workers.list("home")).toEqual([]);
  held = false;
  await spawned(f, parent, task);
  expect(f.workers.list("home")).toHaveLength(1);
});


test("a worker restored from a backup while it was starting: its bot's place hears that its task goes again, once; then it starts as ever", async () => {
  const announced: string[] = [];
  const f = fixture({ announce: async (_worker, text) => { announced.push(text); return undefined; }, placed: () => true });
  setWorkers(f.store.agentRecords, [{ house: "home", name: "sw-review", parent: "parent", cwd: task.cwd, createdAt: 1, cpus: 1, memoryMiB: 512, starting: { task: task.task, restored: true } }]);
  const restored = new Sideworkers(f.deps);
  restored.resumeStarts();
  await restored.started("home", "sw-review");
  expect(announced.filter((text) => text.includes("was restored from a backup"))).toHaveLength(1);
  expect(f.sent).toContainEqual({ house: "home", pet: "sw-review", text: task.task });
  expect(storedWorkers(f.store.agentRecords)[0]!.starting).toBeUndefined();
});

test("a readiness or idleness asked of a VM frozen for a backup draws no verdict from its silence: not yet, asked again", async () => {
  const { frozenAsError, unlessFrozen } = await import("../../src/app/wiring/sideworkers");
  const frozen = frozenAsError(async () => ({ ok: false, output: "", frozen: true }));
  await expect(frozen(["true"])).rejects.toThrow("its VM is paused for a backup");
  expect(await frozen(["true"]).catch(unlessFrozen("not now"))).toBe("not now");
  // Any other failure is as it was.
  await expect(Promise.reject(new Error("msb failed")).catch(unlessFrozen("not now"))).rejects.toThrow("msb failed");
});

test("a restored worker's notice is posted once, whatever restarts come before its task is given (its mark cleared as it is posted)", async () => {
  const announced: string[] = [];
  const f = fixture({ announce: async (_worker, text) => { announced.push(text); return undefined; }, placed: () => true, ready: () => new Promise<boolean>(() => {}) });
  setWorkers(f.store.agentRecords, [{ house: "home", name: "sw-review", parent: "parent", cwd: task.cwd, createdAt: 1, cpus: 1, memoryMiB: 512, starting: { task: task.task, restored: true } }]);
  new Sideworkers(f.deps).resumeStarts();
  await Bun.sleep(30); // its notice posted; its start waits for a ready that never comes
  // Household restarts before the task is given: the restarted start does not say it again.
  new Sideworkers(f.deps).resumeStarts();
  await Bun.sleep(30);
  expect(announced.filter((text) => text.includes("was restored from a backup"))).toHaveLength(1);
});
