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
