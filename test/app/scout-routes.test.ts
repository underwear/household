import { expect, test } from "bun:test";
import { join } from "node:path";
import { ConfigStore } from "../../src/infra/config-store";
import { configParts } from "../../src/core/config-parts";
import { SCOUT_ROUTES, scoutRoutes } from "../../src/app/scout-routes";
import { OldScouts } from "../../src/app/old-scouts";
import type { ScoutRun } from "../../src/core/scouts";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { knownChannelKinds } from "../../src/app/kinds";
import { tempDir } from "../helpers";

/** A legacy run row as v0.28 kept it: its scout's name and its capabilities' scripts. */
const legacyRun = { id: "scout-old", house: "work", scout: "general", blueprint: "general", template: "general", routine: true, parent: "sibling", task: "Old errand", report: "owner", status: "done", createdAt: 1, steps: 3, actions: [], secretRequests: [], files: [],
  capabilities: [{ name: "browser", install: "npm i -g playwright # SECRET-LOOKING-SCRIPT", network: { any: true, allow: [] }, keys: [] }],
  definition: { name: "general", title: "General", emoji: "🧭", description: "x", instructions: "", capabilities: ["browser"], agent: "claude-code-tmux", key: "claude", resources: { cpus: 2, memoryMiB: 2048 } } } as unknown as ScoutRun;

async function fixture(yaml = "houses:\n  work:\n    network: { allow: [] }\n    pets: {}\n    channels: []\n") {
  const root = tempDir(), path = join(root, "config.yaml");
  await Bun.write(path, yaml);
  const config = new ConfigStore(path, knownChannelKinds, []);
  const store = new SqliteStore(join(root, "state.db"));
  const runs: ScoutRun[] = [structuredClone(legacyRun)];
  const started: unknown[] = [];
  const oldScouts = new OldScouts({ store, skillFolders: () => new Map() });
  const routes = scoutRoutes({ config, oldScouts, apply: async () => {},
    places: (house, pet) => [{ id: `${house}:${pet}:place`, title: "Family chat", channelName: "Telegram", available: true, placement: ["same", "thread"], kind: "group" } as never, { id: `${house}:${pet}:endpoint`, title: "Webhook", channelName: "HTTP", available: true, placement: [], kind: "inbox" } as never],
    scouts: { list: (h) => runs.filter((r) => r.house === h), cancel: async (c, id) => { const r = runs.find((r) => r.house === c.house && r.id === id)!; r.status = "cancelled"; return { status: "cancelled" as const }; }, redact: (_h, _r, text) => text,
      ownerSpawn: async (house, input) => { started.push({ house, ...input }); return { id: "scout-new", status: "running" }; } } });
  const call = async (method: string, path: string, data?: unknown) => routes(new Request(`http://local${path}`, { method, ...(data === undefined ? {} : { body: JSON.stringify(data), headers: { "content-type": "application/json" } }) }));
  const json = async (method: string, path: string, data?: unknown) => (await call(method, path, data))!.json();
  return { config, runs, call, json, started, store };
}

test("the route table: runs, the owner's start, the harness and size, where its thread may open, and the old scouts list; nothing of named scouts, capabilities or drafts", () => {
  const listed = SCOUT_ROUTES.map(({ method, pattern }) => `${method} ${pattern.source.replaceAll("\\/", "/")}`);
  expect(listed).toEqual([
    "GET ^/api/houses/[^/]+/scout-runs$", "POST ^/api/houses/[^/]+/scout-runs$", "GET ^/api/houses/[^/]+/scout-runs/[^/]+$", "DELETE ^/api/houses/[^/]+/scout-runs/[^/]+$", "GET ^/api/houses/[^/]+/scout-runs/[^/]+/logs$", "GET ^/api/houses/[^/]+/scout-runs/[^/]+/screen$",
    "GET ^/api/houses/[^/]+/scout-limits$", "PUT ^/api/houses/[^/]+/scout-limits$", "GET ^/api/houses/[^/]+/scout-agent$", "PUT ^/api/houses/[^/]+/scout-agent$", "PUT ^/api/houses/[^/]+/scout-settings$", "GET ^/api/houses/[^/]+/scout-places$",
    "GET ^/api/scouts-legacy$", "POST ^/api/scouts-legacy/dismiss$",
  ]);
});

test("removed routes are no routes of this router: named scouts, capabilities, templates, drafts, a scout's own runs", async () => {
  const f = await fixture();
  for (const [method, path] of [["GET", "scouts"], ["POST", "scouts"], ["PATCH", "scouts/general"], ["POST", "scouts/general/runs"], ["POST", "scouts/general/own"], ["GET", "scouts/general/instructions"], ["GET", "capabilities"], ["POST", "capabilities/browser/test"], ["GET", "capability-templates"], ["GET", "capability-drafts"], ["GET", "scout-drafts"]] as const) {
    expect([method, path, await f.call(method, `/api/houses/work/${path}`)]).toEqual([method, path, undefined]);
  }
});

test("runs: a new one shows its network, secrets by name and data by name and size; an old one keeps its scout's and capabilities' names, never their scripts", async () => {
  const f = await fixture();
  f.runs.push({ ...structuredClone(legacyRun), id: "scout-new", scout: "scout", blueprint: undefined, routine: undefined, capabilities: [], number: 2, network: { mode: "limited", entries: ["api.github.com", "*.example.org:8443"] }, secretNames: ["github-token"], values: [{ name: "passport_number", size: 9 }],
    image: { label: "Claude Code image", release: "0.29.0", digest: "sha256:0123456789ab" }, definition: { ...legacyRun.definition, name: "scout", title: "Scout", capabilities: [] } } as unknown as ScoutRun);
  const runs = await f.json("GET", "/api/houses/work/scout-runs");
  expect(runs).toEqual([
    expect.objectContaining({ id: "scout-old", title: "🧭 General", blueprint: "general", capabilities: ["browser"], secrets: [], values: [] }),
    expect.objectContaining({ id: "scout-new", title: "🧭 Scout #2", network: "only api.github.com, *.example.org:8443", secrets: ["github-token"], values: [{ name: "passport_number", size: 9 }], image: { label: "Claude Code image", release: "0.29.0", digest: "sha256:0123456789ab" } }),
  ]);
  expect(JSON.stringify(runs)).not.toContain("SECRET-LOOKING-SCRIPT");
  expect(runs[0]).not.toHaveProperty("routine");
  expect((await f.json("GET", "/api/houses/work/scout-runs/scout-old")).tools).toEqual({});
  expect((await f.call("DELETE", "/api/houses/work/scout-runs/scout-new"))!.status).toBe(200);
  expect((await f.call("GET", "/api/houses/work/scout-runs/nope"))!.status).toBe(404);
});

test("the owner's start takes the same fields as a bot's, every port too; a named scout's body is refused", async () => {
  const f = await fixture();
  const start = await f.call("POST", "/api/houses/work/scout-runs", { task: "Find tickets", network: "all-ports", secrets: ["github-token"], values: { passport_number: "X1234567" }, pet: "sibling", cpus: 2, memoryMiB: 2048 });
  expect(start!.status).toBe(201);
  expect(f.started).toEqual([{ house: "work", task: "Find tickets", network: "all-ports", secrets: ["github-token"], values: { passport_number: "X1234567" }, pet: "sibling", cpus: 2, memoryMiB: 2048 }]);
  expect((await f.call("POST", "/api/houses/work/scout-runs", { task: "x", network: ["api.github.com"] }))!.status).toBe(201);
  for (const old of [{ task: "x", scout: "general", network: "open" }, { task: "x" }, { task: "x", network: "anything" }, { task: "x", network: "open", capabilities: ["browser"] }]) {
    expect((await f.call("POST", "/api/houses/work/scout-runs", old))!.status).toBe(400);
  }
});

test("where the owner's own run may open its thread: a bot's places a run can open in (no one-way channel's), with their placements; by default the bot it opens beside; an unknown or turned-off bot is a 404", async () => {
  const f = await fixture("houses:\n  work:\n    network: { allow: [] }\n    pets:\n      off: { enabled: false }\n      sibling: {}\n    channels: []\n");
  expect(await f.json("GET", "/api/houses/work/scout-places?pet=sibling")).toEqual([{ id: "work:sibling:place", title: "Family chat", channelName: "Telegram", available: true, placement: ["same", "thread"] }]);
  expect(await f.json("GET", "/api/houses/work/scout-places")).toEqual([{ id: "work:sibling:place", title: "Family chat", channelName: "Telegram", available: true, placement: ["same", "thread"] }]); // the first enabled bot
  expect((await f.call("GET", "/api/houses/work/scout-places?pet=nobody"))!.status).toBe(404);
  expect((await f.call("GET", "/api/houses/work/scout-places?pet=off"))!.status).toBe(404); // turned off: no thread beside it
});

test("harness and default size: read and set; an unknown workspace is a 404", async () => {
  const f = await fixture();
  expect(await f.json("GET", "/api/houses/work/scout-limits")).toEqual({ cpus: 2, memoryMiB: 2048, revision: "none" });
  expect((await f.call("PUT", "/api/houses/work/scout-limits", { maxScouts: 4, cpus: 4, memoryMiB: 4096 }))!.status).toBe(200);
  expect(await f.json("GET", "/api/houses/work/scout-limits")).toEqual({ cpus: 4, memoryMiB: 4096, revision: expect.stringMatching(/^[0-9a-f]{16}$/) });
  expect(await f.json("GET", "/api/houses/work/scout-agent")).toBeNull();
  expect((await f.call("PUT", "/api/houses/work/scout-agent", { agent: "claude-code-tmux", key: "claude", model: "opus" }))!.status).toBe(200);
  expect((await f.config.load()).houses[0]!.scoutAgent).toEqual({ agent: "claude-code-tmux", key: "claude", model: "opus" });
  expect(await f.json("GET", "/api/houses/work/scout-agent")).toEqual({ agent: "claude-code-tmux", key: "claude", model: "opus", revision: expect.stringMatching(/^[0-9a-f]{16}$/) });
  expect((await f.call("GET", "/api/houses/nope/scout-runs"))!.status).toBe(404);
});

test("harness and default size saved from a stale view: refused (409) in words, nothing written; the revision read now, or none given, saves", async () => {
  const f = await fixture();
  const limits = await f.json("GET", "/api/houses/work/scout-limits");
  // Another page (or command) saves a size meanwhile: the first page's save would write it over.
  const other = await f.json("PUT", "/api/houses/work/scout-limits", { cpus: 4, memoryMiB: 4096, revision: limits.revision });
  expect(other).toEqual({ cpus: 4, memoryMiB: 4096, revision: expect.stringMatching(/^[0-9a-f]{16}$/) });
  const stale = await f.call("PUT", "/api/houses/work/scout-limits", { cpus: 1, memoryMiB: 1024, revision: limits.revision });
  expect(stale!.status).toBe(409);
  expect((await stale!.json()).error).toBe("The scout size of workspace 'work' changed since you looked (another change, or Household restarted): nothing was saved. Look at it again, then make your change.");
  expect((await f.config.load()).houses[0]!.scoutLimits).toEqual({ cpus: 4, memoryMiB: 4096 });
  expect((await f.call("PUT", "/api/houses/work/scout-limits", { cpus: 1, memoryMiB: 1024, revision: other.revision }))!.status).toBe(200);
  expect((await f.call("PUT", "/api/houses/work/scout-limits", { cpus: 2, memoryMiB: 2048 }))!.status).toBe(200); // an older client's save
  expect((await f.call("PUT", "/api/houses/work/scout-limits", { cpus: 2, memoryMiB: 2048, revision: "not-one" }))!.status).toBe(400);
  // The harness: a page that saw none ("none") is refused once one was set meanwhile.
  expect((await f.call("PUT", "/api/houses/work/scout-agent", { agent: "claude-code-tmux", key: "claude", revision: "none" }))!.status).toBe(200);
  const late = await f.call("PUT", "/api/houses/work/scout-agent", { agent: "codex", key: "openai", revision: "none" });
  expect(late!.status).toBe(409);
  expect((await late!.json()).error).toContain("The scout harness of workspace 'work' changed since you looked");
  expect((await f.config.load()).houses[0]!.scoutAgent).toEqual({ agent: "claude-code-tmux", key: "claude" });
  // A revision is this store's own: another store (Household restarted) reads it as changed.
  const restarted = new ConfigStore((f.config as unknown as { path: string }).path, knownChannelKinds, []);
  const now = (await f.json("GET", "/api/houses/work/scout-agent")).revision;
  expect(restarted.partRevision(configParts.scoutAgent("work"), await restarted.load())).not.toBe(now);
});

test("the old scouts list: names and counts per workspace, the notice until it is dismissed; nothing when nothing is left", async () => {
  const f = await fixture("houses:\n  work:\n    network: { allow: [] }\n    pets: {}\n    channels: []\n    capabilities:\n      - { name: heroku-cli, install: SECRET-LOOKING-SCRIPT, keys: [{ secret: heroku, via: vm, env: HEROKU_API_KEY }] }\n    scouts:\n      - { name: prod-ops, description: \"DO NOT SHOW\", routine: [sibling] }\n    secrets:\n      heroku: { value: synthetic-heroku, hosts: [api.heroku.com], env: HEROKU_API_KEY, onlyForCapabilities: [heroku-cli] }\n  clean:\n    network: { allow: [] }\n    pets: {}\n    channels: []\n");
  f.store.set("scouts.drafts.v1.work", JSON.stringify([{ id: "d1", pet: "sibling", reason: "DO NOT SHOW EITHER" }]));
  const view = await f.json("GET", "/api/scouts-legacy");
  expect(view.workspaces).toEqual([{ workspace: "work", scouts: ["prod-ops"], capabilities: ["heroku-cli"], counts: { scouts: 1, capabilities: 1, routineLists: 1, drafts: 1, skillsFolders: 0 } }]);
  expect(view.vmKeys).toEqual([{ workspace: "work", capability: "heroku-cli", secret: "heroku" }]);
  expect(view.hiddenSecrets).toEqual([{ workspace: "work", secret: "heroku" }]);
  expect(view.notice.lines.join("\n")).toContain("work/heroku-cli → heroku");
  expect(view.notice.lines.join("\n")).toContain("Routines take their place");
  expect(JSON.stringify(view)).not.toMatch(/SECRET-LOOKING|DO NOT SHOW/);
  expect((await f.call("POST", "/api/scouts-legacy/dismiss"))!.status).toBe(200);
  const after = await f.json("GET", "/api/scouts-legacy");
  expect(after.notice).toBeNull();
  expect(after.workspaces).toHaveLength(1); // the list stays
  const none = await fixture();
  expect(await none.json("GET", "/api/scouts-legacy")).toEqual({ workspaces: [], vmKeys: [], hiddenSecrets: [], notice: null });
});

test("size and harness saved as one: a change made since to either refuses both, nothing saved; the revisions read now save both (GPT M2, Opus m2)", async () => {
  const f = await fixture();
  await f.call("PUT", "/api/houses/work/scout-agent", { agent: "claude-code-tmux", key: "claude" });
  const limits = await f.json("GET", "/api/houses/work/scout-limits"), agent = await f.json("GET", "/api/houses/work/scout-agent");
  // Another page changes the harness meanwhile.
  expect((await f.call("PUT", "/api/houses/work/scout-agent", { agent: "claude-code-tmux", key: "claude", model: "opus", revision: agent.revision }))!.status).toBe(200);
  const stale = await f.call("PUT", "/api/houses/work/scout-settings", { limits: { cpus: 4, memoryMiB: 4096 }, limitsRevision: limits.revision, agent: { agent: "claude-code-tmux", key: "claude", model: "sonnet" }, agentRevision: agent.revision });
  expect(stale!.status).toBe(409);
  expect((await stale!.json()).error).toContain("The scout harness of workspace 'work' changed since you looked");
  const house = (await f.config.load()).houses[0]!;
  expect([house.scoutLimits, house.scoutAgent]).toEqual([undefined, { agent: "claude-code-tmux", key: "claude", model: "opus" }]); // the size not saved either
  const now = await f.json("GET", "/api/houses/work/scout-agent");
  const saved = await f.json("PUT", "/api/houses/work/scout-settings", { limits: { cpus: 4, memoryMiB: 4096 }, limitsRevision: limits.revision, agent: { agent: "claude-code-tmux", key: "claude", model: "sonnet" }, agentRevision: now.revision });
  expect(saved).toEqual({ limits: { cpus: 4, memoryMiB: 4096, revision: expect.stringMatching(/^[0-9a-f]{16}$/) }, agent: { agent: "claude-code-tmux", key: "claude", model: "sonnet", revision: expect.stringMatching(/^[0-9a-f]{16}$/) } });
  expect((await f.call("PUT", "/api/houses/work/scout-settings", {}))!.status).toBe(400);
});
