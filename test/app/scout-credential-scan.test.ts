import { knownChannelKinds } from "../../src/app/kinds";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { redactValues } from "../../src/core/redact";
import { SCOUT_ROUTES, scoutRoutes } from "../../src/app/scout-routes";
import { OldScouts } from "../../src/app/old-scouts";
import type { ScoutRun } from "../../src/core/scouts";
import { householdSecrets } from "../../src/core/redact";
import { CONFIG_VERSION } from "../../src/infra/config-migrations";
import { ConfigStore } from "../../src/infra/config-store";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

const KEY = "sk-ant-oat01-scout-scan-key-0123456789";
const SECRET = "ghp_scout-scan-secret-0123456789abcdef";
const VALUE = "passport-scout-scan-value-0123456789";
const LEGACY_KEY = "hrku-scout-scan-legacy-0123456789";

test("write-only credentials: every route of the scout router answers 2xx somewhere in the scan, and no answer carries a stored value", async () => {
  const root = tempDir(), path = join(root, "config.yaml");
  await Bun.write(path, `version: ${CONFIG_VERSION}\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n  work:\n    network: { allow: [] }\n    features: { scouts: true }\n    pets:\n      sibling: {key: claude}\n    secrets:\n      github: {value: ${SECRET}, hosts: [api.github.com], env: GITHUB_TOKEN}\n      heroku: {value: ${LEGACY_KEY}, hosts: [api.heroku.com], env: HEROKU_API_KEY, onlyForCapabilities: [heroku]}\n    capabilities:\n      - { name: heroku, install: "echo ${LEGACY_KEY}", keys: [{ secret: heroku, via: vm, env: HEROKU_API_KEY }] }\n`);
  const config = new ConfigStore(path, knownChannelKinds, []), store = new SqliteStore(join(root, "state.db"));
  // What went into a run's VM comes back out of its logs and its screen: the router masks it.
  const values = () => [...householdSecrets(config.loadSync(), knownChannelKinds()), VALUE];
  const run = { id: "scout-1", house: "work", scout: "scout", parent: "sibling", task: "Look", report: "owner", status: "running", createdAt: 0, startedAt: 0, steps: 0, actions: [], secretRequests: [], files: [], capabilities: [], secretNames: ["github"], values: [{ name: "passport", size: VALUE.length }], definition: { name: "scout", title: "Scout" } } as unknown as ScoutRun;
  const runs: ScoutRun[] = [run];
  const routes = scoutRoutes({
    config, apply: async () => {}, oldScouts: new OldScouts({ store, skillFolders: () => new Map() }),
    scouts: { list: () => runs, cancel: async () => { run.status = "cancelled"; return { status: "cancelled" }; }, redact: (_h, _r, text) => redactValues(text, values(), "[masked]"),
      ownerSpawn: async () => ({ id: "scout-2", status: "running" }) },
    vm: { log: async (_h, _id, source) => ({ source, text: `log ${VALUE}`, cursor: "c", missing: false }), screen: async () => ({ text: `$ echo ${VALUE}` }) },
    places: () => [{ id: "telegram:1:-100:0", title: "Family chat", available: true, placement: ["same", "thread"] }],
  });
  const secrets = [KEY, SECRET, VALUE, LEGACY_KEY];
  const answered: { method: string; path: string; status: number }[] = [];
  const call = async (method: string, at: string, data?: unknown) => {
    const url = at.startsWith("/") ? `http://local${at}` : `http://local/api/houses/work/${at}`;
    const response = (await routes(new Request(url, { method, ...(data === undefined ? {} : { body: JSON.stringify(data), headers: { "content-type": "application/json" } }) })))!;
    const text = await response.text();
    for (const value of secrets) expect([method, at, text.includes(value)]).toEqual([method, at, false]);
    answered.push({ method, path: new URL(url).pathname, status: response.status });
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };
  const ok = async (method: string, at: string, data?: unknown) => {
    const answer = await call(method, at, data);
    expect([method, at, answer.status >= 200 && answer.status < 300, answer.body]).toEqual([method, at, true, answer.body]);
    return answer.body;
  };

  await ok("GET", "scout-limits");
  await ok("PUT", "scout-limits", { maxScouts: 4, cpus: 4, memoryMiB: 4096 });
  await ok("PUT", "scout-agent", { agent: "claude-code-tmux", key: "claude", model: "opus" });
  await ok("GET", "scout-agent");
  await ok("PUT", "scout-settings", { limits: { cpus: 2, memoryMiB: 2048 }, agent: { agent: "claude-code-tmux", key: "claude" } });
  await ok("GET", "scout-places?pet=sibling");
  await ok("POST", "scout-runs", { task: "Check the logs", network: "open", secrets: ["github"], values: { passport: VALUE }, pet: "sibling" });
  // A run: listed, read, its log and screen (what went into it masked), cancelled.
  await ok("GET", "scout-runs");
  await ok("GET", "scout-runs/scout-1");
  expect((await ok("GET", "scout-runs/scout-1/logs?source=setup")).text).toBe("log [masked]");
  expect((await ok("GET", "scout-runs/scout-1/screen")).text).toBe("$ echo [masked]");
  await ok("DELETE", "scout-runs/scout-1");
  // The old scouts: names and counts, the notice dismissed.
  await ok("GET", "/api/scouts-legacy");
  await ok("POST", "/api/scouts-legacy/dismiss");

  // Every route of the table answered 2xx at least once (an error answer was scanned too, but covers nothing).
  const uncovered = SCOUT_ROUTES.filter(({ method, pattern }) => !answered.some((each) => each.method === method && pattern.test(each.path) && each.status >= 200 && each.status < 300));
  expect(uncovered.map(({ method, pattern }) => `${method} ${pattern.source}`)).toEqual([]);
  expect(routes.routes).toBe(SCOUT_ROUTES);
  // One concrete route per entry: a grouped pattern (`(logs|screen)`) would count one 2xx for every route behind it.
  for (const { method, pattern } of SCOUT_ROUTES) expect([method, pattern.source, pattern.source.includes("|")]).toEqual([method, pattern.source, false]);
});
