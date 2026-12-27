import { knownChannelKinds } from "../../src/app/kinds";
import { expect, test } from "bun:test";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { holdInstanceLock } from "../../src/infra/instance-lock";
import { resolvePaths } from "../../src/infra/paths";
import { tempDir } from "../helpers";

const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
const KEY = "sk-ant-oat01-cli-resources-test-key";

/** `house pet set` on a config of one pet, no daemon running. */
async function petSet(...flags: string[]) {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const { configFile } = resolvePaths(dirs);
  writeFileSync(configFile, `keys:\n  claude: {provider: anthropic, value: ${KEY}}\nhouses:\n  work:\n    network: {allow: []}\n    pets:\n      owl: {key: claude}\n`);
  const proc = Bun.spawn([process.execPath, cli, "pet", "set", "work", "owl", ...flags], { env: { ...process.env, ...dirs }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out: out + err, config: readFileSync(configFile, "utf8") };
}

test("pet set --cpus and --memory: up to this host's, not past it", async () => {
  const cpus = availableParallelism();
  const memoryGiB = Math.floor(totalmem() / 1024 ** 3);
  const tooMany = await petSet("--cpus", String(cpus + 1));
  expect(tooMany.code).toBe(1);
  expect(tooMany.out).toContain(`bot work/owl: ${cpus + 1} vCPU, more than this host's ${cpus}`);
  expect(tooMany.config).not.toContain("cpus");
  const tooMuch = await petSet("--memory", String(memoryGiB + 1));
  expect(tooMuch.code).toBe(1);
  expect(tooMuch.out).toContain("of RAM, more than this host's");
  const fits = await petSet("--cpus", String(cpus), "--memory", "0.5");
  expect(fits.code).toBe(0);
  expect(fits.config).toContain(`owl: { key: claude, cpus: ${cpus}, memoryMiB: 512 }`);
});

test("online pet edits use daemon reservations and never fall back to direct YAML on rejection", async () => {
  const { serveControl } = await import("../../src/infra/control-socket");
  const { ConfigStore } = await import("../../src/infra/config-store");
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const paths = resolvePaths(dirs);
  writeFileSync(paths.configFile, "houses:\n  work:\n    resources: {cpus: 8, memoryMiB: 8192}\n    network: {allow: []}\n    pets:\n      parent: {cpus: 2, memoryMiB: 1024}\n");
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  const seen: string[] = [];
  const server = await serveControl(paths.socket, { "/api": async (input: any) => {
    seen.push(input.method);
    try {
      if (input.method === "PATCH") await config.updatePet("work", "parent", input.body);
      else await config.addPet("work", input.body.name, input.body);
      return { status: 200, body: { house: { name: "work", pets: [], channels: [] } } };
    } catch (error) { return { status: 400, body: { error: (error as Error).message } }; }
  } });
  // The daemon's lock, as a running Household holds it: the command goes through its `/api`.
  const daemonLock = await holdInstanceLock(paths.stateDir);
  try {
    for (const args of [["set", "work", "parent", "--cpus", "10"], ["add", "work", "another", "--cpus", "7"]]) {
      const before = readFileSync(paths.configFile, "utf8");
      const proc = Bun.spawn([process.execPath, cli, "pet", ...args], { env: { ...process.env, ...dirs }, stdout: "pipe", stderr: "pipe" });
      const output = await new Response(proc.stderr).text();
      expect(await proc.exited).toBe(1);
      expect(output).toContain("its enabled bots take");
      expect(readFileSync(paths.configFile, "utf8")).toBe(before);
    }
    expect(seen).toEqual(["PATCH", "POST"]);
  } finally { await server.stop(); daemonLock.release(); }
});

test("bot set --home goes through the daemon's PATCH: web, a chat, or default (null); never written without the daemon", async () => {
  const { serveControl } = await import("../../src/infra/control-socket");
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const paths = resolvePaths(dirs);
  writeFileSync(paths.configFile, "houses:\n  work:\n    network: {allow: []}\n    pets:\n      parent: {}\n");
  const run = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, cli, "bot", ...args], { env: { ...process.env, ...dirs }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out: out + err };
  };
  // No daemon: refused, the file untouched.
  const before = readFileSync(paths.configFile, "utf8");
  expect(await run("set", "work", "parent", "--home", "web")).toMatchObject({ code: 1, out: expect.stringContaining("daemon not running") });
  expect(readFileSync(paths.configFile, "utf8")).toBe(before);
  const seen: unknown[] = [];
  const server = await serveControl(paths.socket, { "/api": async (input: any) => {
    seen.push([input.method, input.path, input.body]);
    return input.body.home === "nope" ? { status: 400, body: { error: "home must be web or the chat of one of parent's channels" } } : { status: 200, body: { house: { name: "work", pets: [], channels: [] } } };
  } });
  // The daemon's lock, as a running Household holds it: the command goes through its `/api`.
  const daemonLock = await holdInstanceLock(paths.stateDir);
  try {
    expect((await run("set", "work", "parent", "--home", "web")).code).toBe(0);
    expect((await run("set", "work", "parent", "--home=-5560911573")).code).toBe(0); // a group's negative id: with =
    expect((await run("set", "work", "parent", "--home", "default")).code).toBe(0);
    expect(await run("set", "work", "parent", "--home", "nope")).toMatchObject({ code: 1, out: expect.stringContaining("home must be web") });
    expect(seen).toEqual([
      ["PATCH", "/api/houses/work/pets/parent", { home: "web" }],
      ["PATCH", "/api/houses/work/pets/parent", { home: "-5560911573" }],
      ["PATCH", "/api/houses/work/pets/parent", { home: null }],
      ["PATCH", "/api/houses/work/pets/parent", { home: "nope" }],
    ]);
    expect(await run("add", "work", "other", "--home", "web")).toMatchObject({ code: 2, out: expect.stringContaining("--home is for `house bot set`") });
  } finally {
    await server.stop();
    daemonLock.release();
  }
  expect(readFileSync(paths.configFile, "utf8")).toBe(before);
});
