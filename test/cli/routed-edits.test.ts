import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { knownAgents, reservedEnvOf } from "../../src/app/agents";
import { configCheck, knownChannelKinds } from "../../src/app/kinds";
import { ConfigStore } from "../../src/infra/config-store";
import { CONFIG_VERSION } from "../../src/infra/config-migrations";
import { resolvePaths, type Paths } from "../../src/infra/paths";
import { tempDir } from "../helpers";
import { daemonWithRoutes } from "./daemon-with-routes";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { ScoutSecretAccess, scoutAccessKey } from "../../src/app/scout-secret-access";

/*
 * pairs-design-v3 §5 (amended): with Household running (its lock held, its real routes on the control socket), each
 * command that changes household.yaml goes once through the route the admin uses: what it writes is the daemon's edit,
 * never this process's. One no route takes with its meaning (`secret set --keep-value --host`) is refused in words.
 */

const stops: (() => Promise<void>)[] = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
async function house(paths: Paths, args: string[], stdin?: string) {
  const proc = Bun.spawn([process.execPath, cli, ...args], { env: { ...process.env, HOUSEHOLD_CONFIG_DIR: dirname(paths.configFile), HOUSEHOLD_STATE_DIR: paths.stateDir }, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

test("with Household running, each command goes through its route: the daemon's edit is what lands; --keep-value with --host is refused, nothing sent", async () => {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, `version: ${CONFIG_VERSION}\nhouses:\n  work:\n    network: {allow: []}\n`);
  const config = new ConfigStore(paths.configFile, knownChannelKinds, reservedEnvOf(), configCheck(knownAgents()));
  const daemon = await daemonWithRoutes(paths, config);
  stops.push(daemon.stop);
  const ok = async (args: string[], stdin?: string) => {
    const ran = await house(paths, args, stdin);
    expect([args.join(" "), ran.code, ran.err]).toEqual([args.join(" "), 0, ""]);
    return ran.out;
  };
  expect(await ok(["create", "lab"])).toBe("workspace 'lab' created\n");
  await ok(["key", "add", "spare", "--provider", "anthropic"], "sk-ant-api03-routed-key-0123456789\n");
  // Both flags at once: both changed, in one request (never one dropped).
  expect(await ok(["key", "set", "spare", "--allow-overage", "on", "--workspaces", "lab"])).toBe("key 'spare': its bots go on past its allowance, billed apart\nkey 'spare' is for lab only\n");
  await ok(["secret", "add", "lab", "token", "--host", "api.example.com,api2.example.com", "--env", "EXAMPLE_TOKEN", "--value", "routed-secret-value"]);
  await ok(["secret", "set", "lab", "token", "--env", "EXAMPLE_KEY"]);
  // What became of that one entry, as the daemon normalised it: allowed, then already allowed.
  expect(await ok(["allow", "lab", "Docs.Example.com"])).toBe("workspace 'lab' allows docs.example.com\n");
  expect(await ok(["allow", "lab", "docs.example.com"])).toBe("workspace 'lab' already allows docs.example.com\n");
  await ok(["allow", "lab", "*.example.com"]);
  let read = await config.load();
  const lab = read.houses.find((each) => each.name === "lab")!;
  expect(lab.features).toEqual({ scouts: false, sideworkers: false }); // a new workspace's, by the daemon's create
  expect(read.keys.find((each) => each.name === "spare")).toMatchObject({ provider: "anthropic", allowOverage: true, houses: ["lab"] });
  expect(lab.secrets).toMatchObject([{ name: "token", env: "EXAMPLE_KEY" }]);
  expect(lab.network.allow.map((entry) => entry.host)).toContain("docs.example.com");
  // No route takes the owner's word that a saved value goes to another host: refused, nothing sent.
  const before = daemon.calls.length;
  const keep = await house(paths, ["secret", "set", "lab", "token", "--host", "other.example.com", "--keep-value"]);
  expect([keep.code, keep.err]).toEqual([1, expect.stringContaining("--keep-value for a host the secret did not go to is taken only with Household stopped")]);
  expect(daemon.calls.length).toBe(before);
  // Narrowing its hosts (no new host) is the admin's change too: through.
  await ok(["secret", "set", "lab", "token", "--host", "api.example.com", "--keep-value"]);
  expect((await config.load()).houses.find((each) => each.name === "lab")!.secrets).toMatchObject([{ hosts: [expect.objectContaining({ host: "api.example.com" })] }]);
  expect((await config.load()).houses.find((each) => each.name === "lab")!.secrets![0]!.hosts).toHaveLength(1);
  // More hosts than a secret takes: refused here, as the route would.
  const many = await house(paths, ["secret", "set", "lab", "token", "--host", Array.from({ length: 21 }, (_, n) => `h${n}.example.com`).join(",")]);
  expect([many.code, many.err]).toEqual([1, expect.stringContaining("a secret goes to at most 20 hosts")]);
  // The exact entry removed: said as that entry, never as the host no longer reachable (a wildcard still lets it through).
  expect(await ok(["disallow", "lab", "docs.example.com"])).toBe("workspace 'lab' no longer has the allowlist entry docs.example.com\n");
  expect(await ok(["disallow", "lab", "docs.example.com"])).toBe("workspace 'lab' has no allowlist entry docs.example.com\n");
  await ok(["secret", "rm", "lab", "token"]);
  read = await config.load();
  expect(read.houses.find((each) => each.name === "lab")!.secrets ?? []).toEqual([]);
  expect(read.houses.find((each) => each.name === "lab")!.network.allow.map((entry) => entry.host)).not.toContain("docs.example.com");
  // Each went through the daemon's routes, once.
  expect(daemon.said().filter((line) => !line.startsWith("GET"))).toEqual([
    "POST /api/houses", "POST /api/keys", "PATCH /api/keys/spare", "POST /api/houses/lab/secrets",
    "PATCH /api/houses/lab/secrets/token", "POST /api/houses/lab/allow", "POST /api/houses/lab/allow", "POST /api/houses/lab/allow",
    "PATCH /api/houses/lab/secrets/token", "DELETE /api/houses/lab/allow/docs.example.com", "DELETE /api/houses/lab/allow/docs.example.com", "DELETE /api/houses/lab/secrets/token",
  ]);
  // A refusal of the daemon's is said in its words: nothing done here.
  const taken = await house(paths, ["create", "lab"]);
  expect([taken.code, taken.err]).toEqual([1, expect.stringContaining("lab")]);
  expect(readFileSync(paths.configFile, "utf8").match(/^ {2}lab:/gm)).toHaveLength(1);
}, 60_000);

test("secrets: added hidden from bots and allowed for scouts in one request; one an old scout used is shown or removed only with --yes, said why", async () => {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, `version: ${CONFIG_VERSION}\nhouses:\n  work:\n    network: {allow: []}\n    secrets:\n      heroku: {value: synthetic-heroku, hosts: [api.heroku.com], env: HEROKU_API_KEY, onlyForCapabilities: [heroku-cli]}\n    capabilities:\n      - name: heroku-cli\n        network: {any: false, allow: [api.heroku.com]}\n        keys: [{secret: heroku, via: gateway}]\n`);
  const config = new ConfigStore(paths.configFile, knownChannelKinds, reservedEnvOf(), configCheck(knownAgents()));
  const daemon = await daemonWithRoutes(paths, config);
  stops.push(daemon.stop);
  const added = await house(paths, ["secret", "add", "work", "token", "--host", "api.example.com", "--env", "TOKEN", "--value", "synthetic-token", "--hide-from-bots", "--scouts"]);
  expect([added.code, added.out, added.err]).toEqual([0, "secret 'work/token' added: hidden from bots and sideworkers; scouts may use it, filled in on its hosts\n", ""]);
  expect(daemon.calls.at(-1)).toMatchObject({ method: "POST", path: "/api/houses/work/secrets", body: { name: "token", hidden: true, scouts: true } });
  const token = (await config.load()).houses[0]!.secrets!.find((each) => each.name === "token")!;
  expect(token.onlyForCapabilities).toEqual([]);
  expect(daemon.scoutAccess.allowed("work", token)).toBe(true);
  // QA m9: house ls lists both switches beside each secret (whether scouts may use it, as the running Household says).
  const listed = await house(paths, ["ls"]);
  expect(listed.out).toMatch(/secret work\/token  TOKEN  api\.example\.com  .*  hidden from bots, scouts may use it/);
  expect(listed.out).toMatch(/secret work\/heroku  HEROKU_API_KEY  api\.heroku\.com  .*  hidden from bots, scouts may not use it/);
  // QA m7: a header change turns "Scouts may use" off: said, with how to allow it again; a rotation says nothing of it.
  const rotated = await house(paths, ["secret", "set", "work", "token", "--value", "synthetic-token-2"]);
  expect([rotated.code, rotated.out]).toEqual([0, "secret 'work/token' changed\n"]);
  const header = await house(paths, ["secret", "set", "work", "token", "--header", "x-other"]);
  expect([header.code, header.out, header.err]).toEqual([0, "secret 'work/token' changed\nscouts may no longer use it: its hosts, header or variable changed, which turns \"Scouts may use\" off; allow it again with house secret scouts work token on\n", ""]);
  // Without --yes: refused, saying what going back would do; with it, done.
  for (const args of [["secret", "bots", "work", "heroku", "show"], ["secret", "rm", "work", "heroku"]]) {
    const refused = await house(paths, args);
    expect([refused.code, refused.err]).toEqual([1, expect.stringContaining("An old scout used secret heroku (its capability heroku-cli). Household no longer runs it, but going back to v0.28 would pause workspace work until that is fixed.")]);
    expect(refused.err).toContain("--yes");
  }
  const variable = await house(paths, ["secret", "set", "work", "heroku", "--env", "OTHER_KEY"]);
  expect([variable.code, variable.err]).toEqual([1, expect.stringContaining("Its variable may then clash there. To change its variable anyway, confirm it (house secret set with --yes).")]);
  expect((await house(paths, ["secret", "set", "work", "heroku", "--env", "OTHER_KEY", "--yes"])).code).toBe(0);
  expect(daemon.calls.at(-1)).toMatchObject({ method: "PATCH", body: { env: "OTHER_KEY", confirm: "old-scouts" } });
  expect((await house(paths, ["secret", "bots", "work", "heroku", "show", "--yes"])).code).toBe(0);
  expect((await config.load()).houses[0]!.secrets!.find((each) => each.name === "heroku")!.onlyForCapabilities).toBeUndefined();
  expect((await house(paths, ["secret", "rm", "work", "heroku", "--yes"])).code).toBe(0);
  expect(daemon.said().slice(-2)).toEqual(["PUT /api/houses/work/secrets/heroku/bots", "DELETE /api/houses/work/secrets/heroku?confirm=old-scouts"]);
  expect(daemon.calls.at(-2)).toMatchObject({ body: { visible: true, confirm: "old-scouts" } });
});

test("with Household stopped, an edit here keeps “Scouts may use” in line: a header changed and changed back loses it; a rotation keeps it; a workspace gone takes its record", async () => {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, `version: ${CONFIG_VERSION}\nhouses:\n  work:\n    network: {allow: []}\n    secrets:\n      token: {value: synthetic-token, hosts: [api.example.com], env: TOKEN}\n      other: {value: synthetic-other, hosts: [api.example.com], env: OTHER}\n      multi: {value: synthetic-multi, hosts: [a.example.com, b.example.com], env: MULTI}\n  lab:\n    network: {allow: []}\n    secrets:\n      token: {value: synthetic-token, hosts: [api.example.com], env: TOKEN}\n`);
  const config = new ConfigStore(paths.configFile, knownChannelKinds, reservedEnvOf(), configCheck(knownAgents()));
  const secretOf = async (house: string, name: string) => (await config.load()).houses.find((each) => each.name === house)!.secrets!.find((each) => each.name === name)!;
  const state = new SqliteStore(paths.database);
  const access = new ScoutSecretAccess(state);
  for (const [house, name] of [["work", "token"], ["work", "other"], ["work", "multi"], ["lab", "token"]] as const) access.set(house, await secretOf(house, name), true);
  state.close();
  const ok = async (args: string[]) => { const ran = await house(paths, args); expect([args.join(" "), ran.code, ran.err]).toEqual([args.join(" "), 0, ""]); return ran.out; };
  const stopped = "daemon not running; changes apply on next `house start`\n";
  // QA m7 (GPT 1): with Household stopped, said only when this edit's write voided it: the same variable, a header
  // written otherwise, the same hosts in another order bind it as before, and say nothing of it.
  for (const args of [["--env", "TOKEN"], ["--header", "Authorization"]]) expect(await ok(["secret", "set", "work", "token", ...args])).toBe(`secret 'work/token' changed\n${stopped}`);
  expect(await ok(["secret", "set", "work", "multi", "--host", "b.example.com,a.example.com"])).toBe(`secret 'work/multi' changed\n${stopped}`);
  const still = new SqliteStore(paths.database);
  try {
    expect(new ScoutSecretAccess(still).allowed("work", await secretOf("work", "token"))).toBe(true);
    expect(new ScoutSecretAccess(still).allowed("work", await secretOf("work", "multi"))).toBe(true);
  } finally { still.close(); }
  // A real change: said, as it is.
  expect(await ok(["secret", "set", "work", "token", "--header", "x-other"])).toBe(`secret 'work/token' changed\nscouts may no longer use it: its hosts, header or variable changed, which turns "Scouts may use" off; allow it again with house secret scouts work token on\n${stopped}`);
  // Changed back: it was off already, so nothing more to say.
  expect(await ok(["secret", "set", "work", "token", "--header", "authorization"])).toBe(`secret 'work/token' changed\n${stopped}`);
  // A workspace taken out of the config by hand: the next edit here takes its record.
  writeFileSync(paths.configFile, readFileSync(paths.configFile, "utf8").replace(/\n  lab:\n[\s\S]*$/, "\n"));
  expect(await ok(["secret", "set", "work", "other", "--value", "rotated-other"])).toBe("secret 'work/other' changed\ndaemon not running; changes apply on next `house start`\n");
  const after = new SqliteStore(paths.database);
  try {
    const now = new ScoutSecretAccess(after);
    expect(now.allowed("work", await secretOf("work", "token"))).toBe(false); // changed and changed back: void for good
    expect(now.allowed("work", await secretOf("work", "other"))).toBe(true); // a rotation keeps it
    expect(after.get(scoutAccessKey("lab"))).toBeUndefined();
  } finally { after.close(); }
});
