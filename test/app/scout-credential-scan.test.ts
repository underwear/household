import { knownChannelKinds } from "../../src/app/kinds";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { Capabilities } from "../../src/app/capabilities";
import { CapabilityTests } from "../../src/app/capability-test";
import { redactValues } from "../../src/core/redact";
import { ScoutDrafts } from "../../src/app/scout-drafts";
import { SCOUT_ROUTES, scoutRoutes } from "../../src/app/scout-routes";
import type { ScoutRun } from "../../src/core/scouts";
import { householdSecrets } from "../../src/core/redact";
import { CONFIG_VERSION } from "../../src/infra/config-migrations";
import { ConfigStore } from "../../src/infra/config-store";
import { ScoutStorage } from "../../src/infra/scout-storage";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

const KEY = "sk-ant-oat01-scout-scan-key-0123456789";
const SECRET = "ghp_scout-scan-secret-0123456789abcdef";
const IN_VM = "hrku-scout-scan-in-vm-0123456789";

test("write-only credentials: every route of the scout router answers 2xx somewhere in the scan, and no answer carries a stored value", async () => {
  const root = tempDir(), path = join(root, "config.yaml");
  await Bun.write(path, `version: ${CONFIG_VERSION}\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n  work:\n    network: { allow: [] }\n    features: { scouts: true }\n    pets:\n      sibling: {key: claude}\n    secrets:\n      github: {value: ${SECRET}, hosts: [api.github.com], env: GITHUB_TOKEN}\n`);
  const config = new ConfigStore(path, knownChannelKinds, []), store = new SqliteStore(join(root, "state.db"));
  const capabilities = new Capabilities(config, store, async () => {});
  const drafts = new ScoutDrafts({ config, store, capabilities, applied: async () => {}, announce: async () => ({ place: "p", ref: { id: 1 } as never }), rewrite: async () => {}, send: () => {}, title: (_h, pet) => pet });
  // What went into a run's VM comes back out of its install log, its logs and its screen: the router masks it.
  const values = () => householdSecrets(config.loadSync(), knownChannelKinds());
  const tests = new CapabilityTests({ store, secrets: values, launch: async () => ({ result: async () => ({ ok: true, output: `installed with ${IN_VM}` }), close: async () => {} }) });
  const run = { id: "scout-1", house: "work", scout: "breaker", parent: "sibling", task: "Look", report: "owner", status: "running", createdAt: 0, startedAt: 0, steps: 0, actions: [], secretRequests: [], files: [], capabilities: [], definition: {} } as unknown as ScoutRun;
  const runs: ScoutRun[] = [run];
  const routes = scoutRoutes({
    config, storage: new ScoutStorage(root), capabilities, drafts, tests, apply: async () => {}, applySecrets: async () => {},
    scouts: { list: () => runs, cancel: async () => { run.status = "cancelled"; return { status: "cancelled" }; }, redact: (_h, _r, text) => redactValues(text, values(), "[masked]"),
      ownerSpawn: async () => ({ id: "scout-2", status: "waiting_approval" }) },
    vm: { log: async (_h, _id, source) => ({ source, text: `log ${IN_VM}`, cursor: "c", missing: false }), screen: async () => ({ text: `$ echo ${IN_VM}` }) },
  });
  const secrets = [KEY, SECRET, IN_VM];
  const answered: { method: string; path: string; status: number }[] = [];
  const call = async (method: string, suffix: string, data?: unknown) => {
    const url = `http://local/api/houses/work/${suffix}`;
    const response = (await routes(new Request(url, { method, ...(data === undefined ? {} : { body: JSON.stringify(data), headers: { "content-type": "application/json" } }) })))!;
    const text = await response.text();
    for (const value of secrets) expect([method, suffix, text.includes(value)]).toEqual([method, suffix, false]);
    answered.push({ method, path: new URL(url).pathname, status: response.status });
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };
  const ok = async (method: string, suffix: string, data?: unknown) => {
    const answer = await call(method, suffix, data);
    expect([method, suffix, answer.status >= 200 && answer.status < 300, answer.body]).toEqual([method, suffix, true, answer.body]);
    return answer.body;
  };

  await ok("GET", "scout-limits");
  await ok("PUT", "scout-limits", { maxScouts: 4, cpus: 4, memoryMiB: 4096 });
  await ok("PUT", "scout-agent", { agent: "claude-code-tmux", key: "claude", model: "opus" });
  await ok("GET", "scout-agent");
  await ok("GET", "capability-templates");
  // A capability with a key that goes into its VM: added, edited, restored, duplicated, tested.
  const network = { any: false, allow: ["api.heroku.com"] };
  await ok("POST", "capabilities", { name: "heroku", install: "echo $HEROKU_API_KEY", network });
  await ok("POST", "capabilities/heroku/keys", { secret: "heroku-prod", value: IN_VM, hosts: ["api.heroku.com"], via: "vm", env: "HEROKU_API_KEY" });
  await ok("GET", "capabilities");
  await ok("PUT", "capabilities/heroku", { name: "heroku", install: "echo again", network });
  await ok("POST", "capabilities/heroku/restore", { rev: 1 });
  await ok("POST", "capabilities/heroku/duplicate", { as: "heroku-copy" });
  expect((await ok("POST", "capabilities/heroku/test")).output).toBe("installed with [masked]");
  expect((await ok("GET", "capabilities/heroku")).capability.lastTest.output).toBe("installed with [masked]");
  // Its skills.
  await ok("GET", "capabilities/heroku/skills");
  const file = { path: "notes/SKILL.md", content: "---\nname: notes\ndescription: Notes.\n---\nBody\n" };
  await ok("PUT", "capabilities/heroku/skills/file", { ...file, revision: null });
  const read = await ok("GET", `capabilities/heroku/skills/file?path=${encodeURIComponent(file.path)}`);
  await ok("DELETE", "capabilities/heroku/skills/file", { path: file.path, revision: read.revision });
  // Capability drafts a bot made: one applied, one discarded.
  await capabilities.draft({ house: "work", pet: "sibling" }, { name: "media", install: "pip install yt-dlp" });
  const [first] = await ok("GET", "capability-drafts");
  await ok("POST", `capability-drafts/${first.id}/apply`);
  await capabilities.draft({ house: "work", pet: "sibling" }, { name: "other", install: "true" });
  const [second] = await ok("GET", "capability-drafts");
  await ok("DELETE", `capability-drafts/${second.id}`);
  // A scout: made, read, changed, its own setup and instructions, a run asked for.
  await ok("POST", "scouts", { name: "breaker", description: "Incident response" });
  await ok("GET", "scouts");
  await ok("GET", "scouts/breaker");
  await ok("PATCH", "scouts/breaker", { description: "Incident response, again" });
  const instructions = await ok("GET", "scouts/breaker/instructions");
  await ok("PUT", "scouts/breaker/instructions", { content: "Look first.", revision: instructions.revision });
  await ok("POST", "scouts/breaker/own");
  await ok("POST", "scouts/breaker/runs", { task: "Check the logs", pet: "sibling" });
  // Scouts a bot drafted: one applied as reviewed, one discarded.
  const meter = (name: string) => ({ name, description: "Submits the meter reading", instructions: "Enter it.", setup: { install: "true", network: { any: false, allow: ["meter.example.com"] } }, reason: "A monthly errand." });
  await drafts.draft({ house: "work", pet: "sibling" }, meter("meter"));
  const [waiting] = await ok("GET", "scout-drafts");
  const view = await ok("GET", `scout-drafts/${waiting.id}`);
  await ok("POST", `scout-drafts/${waiting.id}/apply`, { reviewed: view.reviewed });
  await drafts.draft({ house: "work", pet: "sibling" }, meter("reader"));
  const [discard] = await ok("GET", "scout-drafts");
  await ok("DELETE", `scout-drafts/${discard.id}`);
  // A run: listed, read, its log and screen (what went into it masked), cancelled.
  await ok("GET", "scout-runs");
  await ok("GET", "scout-runs/scout-1");
  expect((await ok("GET", "scout-runs/scout-1/logs?source=setup")).text).toBe("log [masked]");
  expect((await ok("GET", "scout-runs/scout-1/screen")).text).toBe("$ echo [masked]");
  await ok("DELETE", "scout-runs/scout-1");
  // Taken apart again.
  await ok("DELETE", "capabilities/heroku/keys/heroku-prod");
  await ok("DELETE", "capabilities/heroku-copy");
  await ok("DELETE", "scouts/breaker");

  // Every route of the table answered 2xx at least once (an error answer was scanned too, but covers nothing).
  const uncovered = SCOUT_ROUTES.filter(({ method, pattern }) => !answered.some((each) => each.method === method && pattern.test(each.path) && each.status >= 200 && each.status < 300));
  expect(uncovered.map(({ method, pattern }) => `${method} ${pattern.source}`)).toEqual([]);
  expect(routes.routes).toBe(SCOUT_ROUTES);
  // One concrete route per entry: a grouped pattern (`(logs|screen)`) would count one 2xx for every route behind it.
  for (const { method, pattern } of SCOUT_ROUTES) expect([method, pattern.source, pattern.source.includes("|")]).toEqual([method, pattern.source, false]);
});
