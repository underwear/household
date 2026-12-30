import { Deletions } from "../../src/app/deletions";
import { withClaudeCode } from "../plugins/claude-code-kit";
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { placePets, reservedEnvOf } from "../../src/app/agents";
import { channelChecks } from "../../src/app/channel-fields";
import { petKeys } from "../../src/app/keys";
import { CredentialTimes, GeneratedTokens, reconcileCredentials } from "../../src/app/credentials";
import { configCheck, householdConfig } from "../../src/app/kinds";
import { httpFeatures, withHttpChecks, withHttpKinds, withHttpPlatforms } from "../plugins/http-channel-kit";
import { WebAuth } from "../../src/app/web-auth";
import { webRoutes } from "../../src/app/web-routes";
import { ScoutSecretAccess, scoutAccessKey } from "../../src/app/scout-secret-access";
import { envProblem, fillPlaceholder, secretHost } from "../../src/core/secrets";
import { ConfigStore } from "../../src/infra/config-store";
import { EventLog } from "../../src/infra/event-log";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";
import { CONFIG_VERSION } from "../../src/infra/config-migrations";
import type { HouseView } from "../../src/app/web-views";

const KEY = "sk-ant-oat01-secrets-test-key";
const CONFIG = `version: 4\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {key: claude}\n  home:\n    network: {allow: []}\n    pets:\n      cat: {key: claude}\n`;

function store(config = CONFIG) {
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, config);
  return { config: new ConfigStore(path, withHttpKinds, [], configCheck(withClaudeCode(), undefined, withHttpPlatforms)), text: () => readFileSync(path, "utf8") };
}

test("the placeholder is swapped where it stands, or inside Basic credentials; nowhere else", () => {
  expect(fillPlaceholder("token household-secret-gh", "household-secret-gh", "ghp_1")).toBe("token ghp_1");
  const basic = `Basic ${Buffer.from("x-access-token:household-secret-gh").toString("base64")}`;
  expect(fillPlaceholder(basic, "household-secret-gh", "ghp_1")).toBe(`Basic ${Buffer.from("x-access-token:ghp_1").toString("base64")}`);
  expect(fillPlaceholder("Bearer someone-elses", "household-secret-gh", "ghp_1")).toBeUndefined();
  expect(fillPlaceholder(`Basic ${Buffer.from("me:mine").toString("base64")}`, "household-secret-gh", "ghp_1")).toBeUndefined();
});

test("a secret names exact hosts and a variable of its own", () => {
  expect(secretHost("API.GitHub.com")).toEqual({ host: "api.github.com", port: 443 });
  expect(secretHost("*.github.com")).toMatchObject({ problem: expect.stringContaining("never a wildcard") });
  expect(secretHost("*")).toMatchObject({ problem: expect.stringContaining("never a wildcard") });
  expect(secretHost("10.0.0.1")).toMatchObject({ problem: expect.stringContaining("not an IP address") });
  expect(envProblem("GITHUB_TOKEN", reservedEnvOf())).toBeUndefined();
  for (const reserved of ["HTTPS_PROXY", "ANTHROPIC_API_KEY", "HOUSEHOLD_X", "PATH", "NODE_EXTRA_CA_CERTS"]) expect(envProblem(reserved, reservedEnvOf())).toContain("set by Household");
  expect(envProblem("github-token", reservedEnvOf())).toContain("A–Z");
});

test("secrets live inside a house; values and headers change in place", async () => {
  const { config, text } = store();
  await config.addSecret("work", "github", { value: " ghp_one ", hosts: ["github.com", "api.github.com"], env: "GITHUB_TOKEN" });
  expect(text()).toContain("    secrets:");
  expect(text()).not.toMatch(/^secrets:/m);
  await config.updateSecret("work", "github", { value: "ghp_two", header: "x-token" });
  const [secret] = (await config.load()).houses[0]!.secrets!;
  expect(secret).toEqual({ name: "github", value: "ghp_two", hosts: [{ host: "github.com", port: 443 }, { host: "api.github.com", port: 443 }], header: "x-token", env: "GITHUB_TOKEN" });
  await expect(config.addSecret("work", "github", { value: "x", hosts: ["a.com"], env: "A" })).rejects.toThrow("already exists");
  await expect(config.addSecret("work", "wild", { value: "x", hosts: ["*.github.com"], env: "A" })).rejects.toThrow("never a wildcard");
  await expect(config.addSecret("work", "proxy", { value: "x", hosts: ["a.com"], env: "HTTPS_PROXY" })).rejects.toThrow("set by Household");
  // A name a harness keeps for itself, as the Household's config store has them (`householdConfig`): in a secret,
  // or written into the file by hand.
  const live = householdConfig(join(tempDir(), "household.yaml"));
  await live.createHouse("work");
  await expect(live.addSecret("work", "harness", { value: "x", hosts: ["a.com"], env: "ANTHROPIC_BASE_URL" })).rejects.toThrow("ANTHROPIC_BASE_URL is set by Household or the agent itself");
  await expect(live.addSecret("work", "harness", { value: "x", hosts: ["a.com"], env: "CODEX_HOME" })).rejects.toThrow("set by Household");
  await expect(config.updateSecret("mars", "github", { note: "unknown" })).rejects.toThrow("unknown workspace 'mars'");
  await config.removeSecret("work", "github");
  expect((await config.load()).houses[0]!.secrets ?? []).toEqual([]);
  // A whole header value (Basic credentials, `Token token=…`) holds a space; its ends are trimmed, control characters refused.
  await config.addSecret("work", "jira", { value: " Basic dXNlcjp0b2tlbg== ", hosts: ["a.com"], env: "JIRA" });
  expect((await config.load()).houses[0]!.secrets![0]!.value).toBe("Basic dXNlcjp0b2tlbg==");
  await expect(config.addSecret("work", "tabbed", { value: "a\tb", hosts: ["a.com"], env: "TABBED" })).rejects.toThrow("a secret's value is printable ASCII");
});

test("a key for some houses only: their pets may run on it, another house's pet is refused", async () => {
  const { config } = store();
  await expect(config.updateKey("claude", { houses: ["work"] })).rejects.toThrow("bot home/cat: key 'claude' is not for workspace 'home' (its workspaces: work)");
  await config.addKey("home-key", { provider: "anthropic", value: "sk-ant-oat01-home", houses: ["home"] });
  await config.updatePet("home", "cat", { key: "home-key" });
  await config.updateKey("claude", { houses: ["work"] });
  expect((await config.load()).keys.map(({ name, houses }) => [name, houses])).toEqual([["claude", ["work"]], ["home-key", ["home"]]]);
});

test("a house's pets get its secrets: a placeholder in their VM, a gateway rule per host that only swaps it", async () => {
  const { config } = store();
  await config.addSecret("work", "github", { value: "ghp_real", hosts: ["github.com"], env: "GITHUB_TOKEN" });
  const household = await config.load();
  const placed = placePets(withClaudeCode(), household).placed;
  const sibling = placed.find(({ pet }) => pet === "sibling")!;
  expect(sibling.secrets).toEqual([{ name: "github", hosts: [{ host: "github.com", port: 443 }], header: "authorization", env: "GITHUB_TOKEN", placeholder: "household-secret-github" }]);
  expect(placed.find(({ pet }) => pet === "cat")!.secrets).toEqual([]); // another house
  const { pets, secrets } = petKeys(placed, household.keys, new Map(), household.houses);
  expect(secrets["secret.work.github"]).toBe("ghp_real");
  expect(pets.find(({ pet }) => pet === "sibling")!.credentials).toContainEqual({ target: { host: "github.com", port: 443 }, header: "authorization", prefix: "", secret: "secret.work.github", strip: [], match: "household-secret-github" });
  expect(JSON.stringify(pets.find(({ pet }) => pet === "cat"))).not.toContain("github");
});

test("the web API lists, adds, changes and removes secrets; secret hosts do not appear as network grants", async () => {
  const { config } = store();
  const handler = webRoutes({
    auth: new WebAuth(new SqliteStore(":memory:")), config, agents: withClaudeCode(), channelKinds: withHttpKinds(), platforms: withHttpPlatforms(),
    checks: withHttpChecks(channelChecks()), features: httpFeatures(), apply: async () => {}, petStates: async () => [], channelProblem: () => undefined,
    removal: { deletions: new Deletions(new SqliteStore(":memory:")), kept: () => [], vm: () => undefined, vms: () => [], heldByHelper: () => false, roleOf: () => "bot", homeRefusal: async () => undefined, sideworkersOf: () => [], leftBehind: async () => false, leftNames: async () => [], incarnation: () => undefined, nameRole: () => undefined, nameInUse: () => undefined, exclusive: (job) => job(), outcome: (_id, pet) => ({ pet, vm: "pending" as const, disk: "pending" as const }) },
    state: () => "running", version: "0.1.0", events: new EventLog(join(tempDir(), "events.jsonl"), () => {}),
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await handler.local(new Request(`http://household${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }));
    return { status: response.status, body: await response.json() };
  };
  const added = await call("POST", "/api/houses/work/secrets", { name: "npm", value: "npm_x", hosts: ["registry.npmjs.org"], env: "NPM_TOKEN" });
  expect(added.status).toBe(201);
  expect((await call("GET", "/api/secrets")).status).toBe(404);
  expect((await call("GET", "/api/houses/home/secrets")).body).toEqual([]);
  expect((await call("GET", "/api/houses/missing/secrets")).status).toBe(404);
  expect((await call("PATCH", "/api/houses/home/secrets/npm", { value: "wrong" })).status).toBe(404);
  expect((await call("DELETE", "/api/houses/home/secrets/npm")).status).toBe(404);
  expect((await call("PATCH", "/api/houses/work/secrets/npm", { houses: ["home"] })).status).toBe(400);
  expect((await call("POST", "/api/houses/home/secrets", { name: "npm", value: "home-token", hosts: ["registry.npmjs.org"], env: "NPM_TOKEN" })).status).toBe(201);
  // Write-only: never the value, only what tells it apart (a short one: its length alone).
  expect(added.body.secrets).toEqual([{ name: "npm", credential: { last4: null, length: "under 16", fingerprint: null }, createdAt: null, updatedAt: null, hosts: ["registry.npmjs.org"], header: "authorization", env: "NPM_TOKEN", placeholder: "household-secret-npm", hiddenFromBots: false, scouts: "off", note: null }]);
  const work = (await call("GET", "/api/houses/work")).body;
  expect(work.allow.some((entry: { host: string }) => entry.host === "registry.npmjs.org")).toBe(false);
  expect((await call("GET", "/api/houses/home")).body.allow.some((entry: { bySecret?: string }) => entry.bySecret)).toBe(false);
  expect((await call("PATCH", "/api/houses/work/secrets/npm", { note: "CI" })).body.secrets[0].note).toBe("CI");
  // A kept value goes only where it went: a host added without the value is refused, nothing written; a blank value keeps.
  for (const value of [undefined, "", "  "]) for (const hosts of [["evil.example.net"], ["registry.npmjs.org", "evil.example.net"], ["registry.npmjs.org:8443"]]) {
    expect(await call("PATCH", "/api/houses/work/secrets/npm", { hosts, value })).toEqual({ status: 400, body: { error: "Enter the value again to change where this secret goes" } });
  }
  expect((await config.load()).houses.find((house) => house.name === "work")!.secrets![0]!).toMatchObject({ value: "npm_x", hosts: [{ host: "registry.npmjs.org", port: 443 }] });
  // The same hosts written another way, or one removed, keep it; a host added with the value given goes.
  expect((await call("PATCH", "/api/houses/work/secrets/npm", { hosts: ["npm.example.com", "registry.npmjs.org"], value: "npm_y" })).status).toBe(200);
  expect((await call("PATCH", "/api/houses/work/secrets/npm", { hosts: [" Registry.npmjs.org:443 ", "NPM.example.com"], value: " ", env: "NPM_TOKEN" })).status).toBe(200);
  expect((await call("PATCH", "/api/houses/work/secrets/npm", { hosts: ["registry.npmjs.org"] })).status).toBe(200);
  expect((await config.load()).houses.find((house) => house.name === "work")!.secrets![0]!).toMatchObject({ value: "npm_y", hosts: [{ host: "registry.npmjs.org", port: 443 }] });
  expect((await call("PATCH", "/api/houses/work/secrets/npm", { value: "npm_x" })).status).toBe(200);
  expect((await config.load()).houses.find((house) => house.name === "work")!.secrets![0]!.value).toBe("npm_x"); // no value given: kept
  expect((await call("POST", "/api/houses/work/secrets", { name: "bad", value: "x", hosts: ["*"], env: "X" })).status).toBe(400);
  expect((await call("DELETE", "/api/houses/work/secrets/npm")).body.secrets).toEqual([]);
  expect((await call("DELETE", "/api/houses/work/secrets/npm")).status).toBe(404);
  expect((await call("GET", "/api/houses/home/secrets")).body[0]).not.toHaveProperty("value");
  expect(JSON.stringify((await call("GET", "/api/houses/home/secrets")).body)).not.toContain("home-token");
});

test("the web API adds a secret hidden from bots and allowed for scouts in one request; one an old scout used is shown or removed only when confirmed", async () => {
  const legacy = `${CONFIG.replace("version: 4", `version: ${CONFIG_VERSION}`).replace("    pets:\n      sibling: {key: claude}\n", "    pets:\n      sibling: {key: claude}\n    secrets:\n      heroku: {value: synthetic-heroku, hosts: [api.heroku.com], env: HEROKU_API_KEY, onlyForCapabilities: [heroku-cli]}\n      spare: {value: synthetic-spare, hosts: [api.spare.example], env: SPARE, onlyForCapabilities: [heroku-cli]}\n    capabilities:\n      - name: heroku-cli\n        network: {any: false, allow: [api.heroku.com]}\n        keys: [{secret: heroku, via: gateway}]\n")}`;
  const { config, text } = store(legacy);
  const access = new ScoutSecretAccess(new SqliteStore(":memory:"));
  const handler = webRoutes({
    auth: new WebAuth(new SqliteStore(":memory:")), config, agents: withClaudeCode(), channelKinds: withHttpKinds(), platforms: withHttpPlatforms(),
    checks: withHttpChecks(channelChecks()), features: httpFeatures(), apply: async () => {}, petStates: async () => [], channelProblem: () => undefined, scoutAccess: access,
    removal: { deletions: new Deletions(new SqliteStore(":memory:")), kept: () => [], vm: () => undefined, vms: () => [], heldByHelper: () => false, roleOf: () => "bot", homeRefusal: async () => undefined, sideworkersOf: () => [], leftBehind: async () => false, leftNames: async () => [], incarnation: () => undefined, nameRole: () => undefined, nameInUse: () => undefined, exclusive: (job) => job(), outcome: (_id, pet) => ({ pet, vm: "pending" as const, disk: "pending" as const }) },
    state: () => "running", version: "0.1.0", events: new EventLog(join(tempDir(), "events.jsonl"), () => {}),
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await handler.local(new Request(`http://household${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }));
    return { status: response.status, body: await response.json() };
  };
  // Hidden from the first write: the config never held it visible; and allowed for scouts, bound as saved.
  const before = text();
  const added = await call("POST", "/api/houses/work/secrets", { name: "token", value: "synthetic-token", hosts: ["api.example.com"], env: "TOKEN", hidden: true, scouts: true });
  expect(added.status).toBe(201);
  expect(added.body.secrets.find((each: { name: string }) => each.name === "token")).toMatchObject({ hiddenFromBots: true, scouts: "on" });
  expect(text()).toContain("onlyForCapabilities: []");
  expect(before).not.toContain("token:");
  // A credential source's never reaches a scout: refused before anything is written.
  expect((await call("POST", "/api/houses/work/secrets", { name: "x", hosts: ["api.example.com"], env: "X", scouts: true, from: { source: "vault", revision: "0", account: "a", version: "1" } })).status).toBe(400);
  // The old scout's secret: the view names its capability; show and delete refused in words, then done when confirmed.
  const heroku = () => call("GET", "/api/houses/work/secrets").then((answer) => answer.body.find((each: { name: string }) => each.name === "heroku"));
  expect((await heroku()).oldScouts).toEqual(["heroku-cli"]);
  // Restricted to an old capability, but named by no key of it: its variable is tied there (a new one is confirmed),
  // but showing or deleting it pauses nothing in v0.28, so neither warns or asks.
  const spare = await call("GET", "/api/houses/work/secrets").then((answer) => answer.body.find((each: { name: string }) => each.name === "spare"));
  expect([spare.oldScouts, spare.oldScoutTies]).toEqual([undefined, ["heroku-cli"]]);
  expect((await call("PATCH", "/api/houses/work/secrets/spare", { env: "SPARE_KEY" })).status).toBe(400);
  expect((await call("DELETE", "/api/houses/work/secrets/spare")).status).toBe(200);
  const shown = await call("PUT", "/api/houses/work/secrets/heroku/bots", { visible: true });
  expect(shown.status).toBe(400);
  expect(shown.body.error).toContain("An old scout used secret heroku (its capability heroku-cli)");
  expect((await call("DELETE", "/api/houses/work/secrets/heroku")).status).toBe(400);
  expect((await heroku()).hiddenFromBots).toBe(true);
  // Its variable: refused alike, then changed (and back) when confirmed.
  expect((await call("PATCH", "/api/houses/work/secrets/heroku", { env: "OTHER_KEY" })).body.error).toContain("Its variable may then clash there.");
  expect((await call("PATCH", "/api/houses/work/secrets/heroku", { env: "OTHER_KEY", confirm: "old-scouts" })).status).toBe(200);
  expect((await heroku()).env).toBe("OTHER_KEY");
  expect((await call("PUT", "/api/houses/work/secrets/heroku/bots", { visible: true, confirm: "old-scouts" })).status).toBe(200);
  expect((await heroku()).hiddenFromBots).toBe(false);
  expect((await call("DELETE", "/api/houses/work/secrets/heroku?confirm=old-scouts")).status).toBe(200);
  expect(await heroku()).toBeUndefined();
});

test("a new secret with Scouts may use: refused before anything is saved when its record can't take it; a failure after the save is said as what it is, and the save applied", async () => {
  const { config } = store();
  const kv = new SqliteStore(":memory:");
  const access = new ScoutSecretAccess(kv);
  let failAfter = false, applied = 0;
  const scoutAccess = { allowed: access.allowed.bind(access), assertCanAllow: access.assertCanAllow.bind(access), set: (...args: Parameters<ScoutSecretAccess["set"]>) => { if (failAfter) throw new Error("disk full"); access.set(...args); } };
  const handler = webRoutes({
    auth: new WebAuth(new SqliteStore(":memory:")), config, agents: withClaudeCode(), channelKinds: withHttpKinds(), platforms: withHttpPlatforms(),
    checks: withHttpChecks(channelChecks()), features: httpFeatures(), apply: async () => { applied++; }, petStates: async () => [], channelProblem: () => undefined, scoutAccess,
    removal: { deletions: new Deletions(new SqliteStore(":memory:")), kept: () => [], vm: () => undefined, vms: () => [], heldByHelper: () => false, roleOf: () => "bot", homeRefusal: async () => undefined, sideworkersOf: () => [], leftBehind: async () => false, leftNames: async () => [], incarnation: () => undefined, nameRole: () => undefined, nameInUse: () => undefined, exclusive: (job) => job(), outcome: (_id, pet) => ({ pet, vm: "pending" as const, disk: "pending" as const }) },
    state: () => "running", version: "0.1.0", events: new EventLog(join(tempDir(), "events.jsonl"), () => {}),
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await handler.local(new Request(`http://household${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }));
    return { status: response.status, body: await response.json() };
  };
  const names = async () => ((await config.load()).houses.find((house) => house.name === "work")!.secrets ?? []).map((secret) => secret.name);
  kv.set(scoutAccessKey("work"), "{not json");
  const refused = await call("POST", "/api/houses/work/secrets", { name: "sample", value: "synthetic-sample", hosts: ["api.example.com"], env: "SAMPLE", hidden: true, scouts: true });
  expect(refused.status).toBe(400);
  expect(refused.body.error).toContain("What scouts may use in workspace work can't be read");
  expect(await names()).toEqual([]); // nothing saved
  kv.delete(scoutAccessKey("work"));
  failAfter = true;
  const before = applied;
  const added = await call("POST", "/api/houses/work/secrets", { name: "sample", value: "synthetic-sample", hosts: ["api.example.com"], env: "SAMPLE", hidden: true, scouts: true });
  expect(added.status).toBe(201);
  expect(added.body.warning).toBe("Secret sample was added, but scouts may not use it yet: it could not be recorded. Turn on Scouts may use for it again.");
  expect(added.body.secrets.find((each: { name: string }) => each.name === "sample")).toMatchObject({ hiddenFromBots: true, scouts: "off" });
  expect(await names()).toEqual(["sample"]);
  expect(applied).toBeGreaterThan(before);
  // Its record unreadable once the secret is saved (a storage failure): saved, said, and scouts shown unavailable.
  failAfter = false;
  const get = kv.get.bind(kv);
  config.onWrite(() => { kv.get = () => { throw new Error("I/O failure"); }; });
  const broken = await call("POST", "/api/houses/work/secrets", { name: "other", value: "synthetic-other", hosts: ["api.example.com"], env: "OTHER", hidden: true, scouts: true });
  kv.get = get;
  expect(broken.status).toBe(201);
  expect(broken.body.warning).toContain("Secret other was added, but scouts may not use it yet");
  expect(broken.body.secrets.find((each: { name: string }) => each.name === "other")).toMatchObject({ scouts: "unavailable" });
});

test("placeholder names sharing a prefix select only their own token, including Basic credentials", () => {
  const short = "household-secret-github", long = "household-secret-github-atlas";
  for (const names of [[short, long], [long, short]]) {
    for (const selected of [short, long]) {
      const sent = `Bearer ${selected}`;
      let outgoing = sent;
      for (const name of names) outgoing = fillPlaceholder(sent, name, name === short ? "SHORT_TOKEN" : "LONG_TOKEN") ?? outgoing;
      expect(outgoing).toBe(`Bearer ${selected === short ? "SHORT_TOKEN" : "LONG_TOKEN"}`);
    }
  }
  const basic = `Basic ${Buffer.from(`user:${long}`).toString("base64")}`;
  expect(fillPlaceholder(basic, short, "WRONG_TOKEN")).toBeUndefined();
  expect(fillPlaceholder(basic, long, "$&VALUE")).toBe(`Basic ${Buffer.from("user:$&VALUE").toString("base64")}`);
  expect(fillPlaceholder(`Bearer prefix-${short}`, short, "WRONG_TOKEN")).toBeUndefined();
});

test("secret names and env variables are house-local; concurrent additions cannot overwrite", async () => {
  const { config } = store();
  const fields = { value: "first", hosts: ["github.com"], env: "GITHUB_TOKEN" };
  await config.addSecret("work", "github", fields);
  await config.addSecret("home", "github", { ...fields, value: "second" });
  await expect(config.addSecret("work", "other", fields)).rejects.toThrow("same environment variable");
  const results = await Promise.allSettled([
    config.addSecret("work", "atlas-one", { ...fields, env: "ATLAS_TOKEN" }),
    config.addSecret("work", "atlas-two", { ...fields, env: "ATLAS_TOKEN" }),
  ]);
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  const household = await config.load();
  const credentials = petKeys(placePets(withClaudeCode(), household).placed, household.keys, new Map(), household.houses);
  expect(credentials.secrets["secret.work.github"]).toBe("first");
  expect(credentials.secrets["secret.home.github"]).toBe("second");
  expect(credentials.pets.find(pet => pet.house === "work")!.credentials.some(rule => rule.secret === "secret.home.github")).toBe(false);
  await config.updateSecret("work", "github", { value: "changed" });
  expect((await config.load()).houses[1]!.secrets![0]!.value).toBe("second");
  await config.removeSecret("work", "github");
  expect((await config.load()).houses[1]!.secrets![0]!.name).toBe("github");
});

test("approved secret metadata changes preserve values and reject stale updates and deletes at write time", async () => {
  const { config } = store();
  await config.addSecret("work", "weather", { value: "SYNTHETIC_PRIVATE", hosts: ["api.example.com"], env: "WEATHER_TOKEN" });
  const original = (await config.load()).houses[0]!.secrets![0]!;
  await config.updateSecret("work", "weather", { header: "x-api-key" }, { expected: original, keptFor: "owner card" });
  const updated = (await config.load()).houses[0]!.secrets![0]!;
  expect(updated).toEqual({ ...original, header: "x-api-key" });
  await expect(config.updateSecret("work", "weather", { header: "another-key" }, { expected: original, keptFor: "owner card" })).rejects.toThrow("changed while awaiting approval");
  await expect(config.removeSecret("work", "weather", original)).rejects.toThrow("changed while awaiting approval");
  expect((await config.load()).houses[0]!.secrets![0]).toEqual(updated);
  await config.removeSecret("work", "weather", updated);
  expect((await config.load()).houses[0]!.secrets ?? []).toEqual([]);
});

test("keys and secrets carry when they were added and last replaced, as Household saw them; never their values", async () => {
  const { config } = store();
  let now = 1_000;
  const kv = new SqliteStore(":memory:");
  const times = new CredentialTimes(kv, new Uint8Array(32).fill(1), withHttpKinds, () => now);
  // As the daemon does: noted at start and at every write, under the config's lock (never on a read).
  await reconcileCredentials(config, times, new GeneratedTokens(kv, new Uint8Array(32).fill(1), withHttpKinds)).now();
  const handler = webRoutes({
    auth: new WebAuth(new SqliteStore(":memory:")), config, agents: withClaudeCode(), channelKinds: withHttpKinds(), platforms: withHttpPlatforms(),
    checks: withHttpChecks(channelChecks()), features: httpFeatures(), apply: async () => {}, petStates: async () => [], channelProblem: () => undefined,
    removal: { deletions: new Deletions(new SqliteStore(":memory:")), kept: () => [], vm: () => undefined, vms: () => [], heldByHelper: () => false, roleOf: () => "bot", homeRefusal: async () => undefined, sideworkersOf: () => [], leftBehind: async () => false, leftNames: async () => [], incarnation: () => undefined, nameRole: () => undefined, nameInUse: () => undefined, exclusive: (job) => job(), outcome: (_id, pet) => ({ pet, vm: "pending" as const, disk: "pending" as const }) },
    state: () => "running", version: "0.1.0", events: new EventLog(join(tempDir(), "events.jsonl"), () => {}),
    credentialTimes: times,
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await handler.local(new Request(`http://household${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }));
    return response.json();
  };
  // The key there before Household kept times: none.
  expect((await call("GET", "/api/keys"))[0]).toMatchObject({ name: "claude", createdAt: null, updatedAt: null });
  now = 2_000;
  const added = await call("POST", "/api/houses/work/secrets", { name: "github", value: "ghp_times-test-value-0123", hosts: ["api.github.com"], env: "GITHUB_TOKEN" });
  expect(added.secrets[0]).toMatchObject({ createdAt: 2_000, updatedAt: 2_000 });
  now = 3_000;
  expect((await call("PATCH", "/api/houses/work/secrets/github", { note: "CI" })).secrets[0]).toMatchObject({ createdAt: 2_000, updatedAt: 2_000 }); // the value kept
  now = 4_000;
  const replaced = await call("PATCH", "/api/houses/work/secrets/github", { value: "ghp_times-test-value-4567" });
  expect(replaced.secrets[0]).toMatchObject({ createdAt: 2_000, updatedAt: 4_000 });
  expect(JSON.stringify(replaced)).not.toContain("ghp_times-test-value");
  expect((await call("PATCH", "/api/keys/claude", { value: "sk-ant-oat01-times-test-rotated" })).keys[0]).toMatchObject({ createdAt: null, updatedAt: 4_000 });
});

test("the destination rule lives in the config's locked update: a key's provider, a secret's added host; an owner's card or --keep-value keeps it", async () => {
  const { config } = store();
  const SPARE = "sk-ant-api03-spare-kept-value";
  await config.addKey("spare", { provider: "anthropic", value: SPARE });
  const spare = async () => (await config.load()).keys.find((key) => key.name === "spare");
  await expect(config.updateKey("spare", { provider: "openai" })).rejects.toThrow("Enter the value again to change the key's provider");
  await expect(config.updateKey("spare", { provider: "openai", value: "  " })).rejects.toThrow("Enter the value again to change the key's provider");
  await config.updateKey("spare", { provider: "anthropic", value: " ", note: "same provider" }); // blank: kept
  expect(await spare()).toMatchObject({ provider: "anthropic", value: SPARE, note: "same provider" });
  await config.updateKey("spare", { provider: "openai", value: "sk-moved-with-its-value" });
  expect(await spare()).toMatchObject({ provider: "openai", value: "sk-moved-with-its-value" });

  await config.addSecret("work", "weather", { value: "SYNTHETIC_PRIVATE", hosts: ["api.example.com"], env: "WEATHER_TOKEN" });
  await expect(config.updateSecret("work", "weather", { hosts: ["api.example.com", "evil.example.net"] })).rejects.toThrow("Enter the value again to change where this secret goes");
  // The owner saw the new host (a card in chat, or --keep-value at the terminal): kept, and said why.
  await config.updateSecret("work", "weather", { hosts: ["api.example.com", "cdn.example.com"] }, { keptFor: "owner card" });
  await config.updateSecret("work", "weather", { hosts: ["api.example.com", "cdn.example.com", "eu.example.com"], value: "" }, { keptFor: "command line" });
  expect((await config.load()).houses[0]!.secrets![0]).toMatchObject({ value: "SYNTHETIC_PRIVATE", hosts: [{ host: "api.example.com", port: 443 }, { host: "cdn.example.com", port: 443 }, { host: "eu.example.com", port: 443 }] });
});

test("a slow write's answer never erases what a newer write noted: views only read, notes follow writes under the config's lock", async () => {
  const TYPED = "typed-endpoint-token-0123456789";
  const { config } = store(`version: ${CONFIG_VERSION}\nkeys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n  work:\n    network: {allow: []}\n    features: {httpChannels: true}\n    pets:\n      sibling: {key: claude}\n    channels:\n      - {kind: http-endpoint, chat: homepod, token: ${TYPED}, port: 8790, replyText: "Got it.", pets: []}\n`);
  const kv = new SqliteStore(":memory:"), key = new Uint8Array(32).fill(2);
  const times = new CredentialTimes(kv, key, withHttpKinds), tokens = new GeneratedTokens(kv, key, withHttpKinds);
  await reconcileCredentials(config, times, tokens).now();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const handler = webRoutes({
    auth: new WebAuth(new SqliteStore(":memory:")), config, agents: withClaudeCode(), channelKinds: withHttpKinds(), platforms: withHttpPlatforms(),
    checks: withHttpChecks(channelChecks()), features: httpFeatures(), apply: () => gate, applyWaitMs: 60_000, petStates: async () => [], channelProblem: () => undefined,
    removal: { deletions: new Deletions(new SqliteStore(":memory:")), kept: () => [], vm: () => undefined, vms: () => [], heldByHelper: () => false, roleOf: () => "bot", homeRefusal: async () => undefined, sideworkersOf: () => [], leftBehind: async () => false, leftNames: async () => [], incarnation: () => undefined, nameRole: () => undefined, nameInUse: () => undefined, exclusive: (job) => job(), outcome: (_id, pet) => ({ pet, vm: "pending" as const, disk: "pending" as const }) },
    state: () => "running", version: "0.1.0", events: new EventLog(join(tempDir(), "events.jsonl"), () => {}),
    credentialTimes: times, generatedTokens: tokens,
  });
  const call = (method: string, path: string, body?: unknown) => handler.local(new Request(`http://household${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }));
  // A slow write: saved (its config still has the typed token), its answer waits on the reload.
  const slow = call("PATCH", "/api/houses/work/channels/homepod", { note: "slow" });
  await Bun.sleep(30);
  // Meanwhile a generated token is saved: the write that saves it notes it, under the lock.
  const { token } = await (await call("POST", "/api/endpoint-token")).json() as { token: string };
  await config.updateChannel("work", "homepod", { token });
  release();
  expect((await slow).status).toBe(200); // the slow answer, made from its older config
  const view = await (await call("GET", "/api/houses/work")).json() as HouseView;
  expect(view.channels.find((channel) => channel.chat === "homepod")!.secrets.token).toMatchObject({ last4: token.slice(-4), fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) });
});
