import { knownChannelKinds } from "../../src/app/kinds";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { attachPet } from "../../src/app/attach";
import { backupRuntime } from "../../src/app/backup-runtime";
import { exportHousehold } from "../../src/app/export";
import { askDaemonMicrosandbox } from "../../src/app/runtime-services";
import { ConfigStore } from "../../src/infra/config-store";
import { serveControl } from "../../src/infra/control-socket";
import { MicrosandboxStorageWatch } from "../../src/infra/microsandbox-paths";
import { resolvePaths } from "../../src/infra/paths";
import { tempDir } from "../helpers";

const MOVED = "microsandbox's storage moved while Household runs (sandboxes /old → /new (managed config)); restart Household after stopping its bots";
const stops: (() => Promise<void>)[] = [];
afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); }); // last set, first undone

/** Sets an environment variable for this test only. */
function setEnv(name: string, value: string | undefined) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  stops.push(async () => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
}

/**
 * A Household with workspace `work` and bot `sibling`, msb kept off this machine's config (its own empty home), and
 * msb itself a stand-in that logs each call's pin and lists no VM. `status`: how a daemon answers `/status` (none: no daemon).
 */
async function household(status?: () => Promise<unknown>) {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, "keys:\n  fake: {provider: anthropic, value: sk-ant-api03-fixture-key}\n");
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "fake" });
  writeFileSync(paths.database, "");
  setEnv("MSB_HOME", tempDir()); setEnv("MSB_CONFIG_PATH", undefined);
  const log = join(tempDir(), "msb.log"), fake = join(tempDir(), "msb");
  writeFileSync(fake, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "msb 0.7.13"; else echo "[]"; fi\necho "$MSB_HOME|$MSB_CONFIG_PATH" >> ${log}\n`, { mode: 0o755 });
  setEnv("HOUSEHOLD_MSB", fake);
  if (status) {
    const control = await serveControl(paths.socket, { "/status": status });
    stops.push(control.stop);
  }
  const pins = () => readFileSync(log, "utf8").trim().split("\n").map((line) => line.split("|")[1]);
  return { paths, pins };
}
const running = (extra: object = {}) => async () => ({ state: "running", subjects: [], pets: [], ...extra });
const noRuntime = { pets: { machine: async () => undefined, listMachines: async () => [], pause: async () => {}, unpause: async () => {}, cancel() {} } };

test("a fenced daemon: attach and export refuse with its reason, before anything is written", async () => {
  const { paths } = await household(running({ storageMoved: MOVED }));
  await expect(askDaemonMicrosandbox(paths)).rejects.toThrow(MOVED);
  await expect(attachPet(paths, "work", "sibling")).rejects.toThrow(MOVED);
  const file = join(tempDir(), "out.tar.gz");
  await expect(exportHousehold({ paths, runtime: backupRuntime(paths, noRuntime), log: () => {} }, file)).rejects.toThrow(MOVED);
  expect(existsSync(file)).toBe(false);
});

test("a daemon that cannot say whether msb is safe to use (no answer, an error, an answer not understood) refuses them too", async () => {
  const hung = await household(async () => { await Bun.sleep(400); return {}; }); // answers, but long after the wait
  await expect(askDaemonMicrosandbox(hung.paths, 100)).rejects.toThrow("could not ask the running daemon whether microsandbox is safe to use: no answer in 0.1 s");
  const failing = await household(async () => { throw new Error("internal failure"); });
  await expect(askDaemonMicrosandbox(failing.paths)).rejects.toThrow("could not ask the running daemon whether microsandbox is safe to use:");
  const garbled = await household(running({ storageMoved: 42 }));
  await expect(askDaemonMicrosandbox(garbled.paths)).rejects.toThrow("could not ask the running daemon whether microsandbox is safe to use: its answer was not understood");
  await expect(attachPet(garbled.paths, "work", "sibling")).rejects.toThrow("could not ask the running daemon");
});

test("no daemon (no socket, or a socket nobody listens on): attach runs on a snapshot of its own, pinned in the state dir", async () => {
  const { paths, pins } = await household();
  expect(await askDaemonMicrosandbox(paths)).toEqual({ running: false });
  const stopped = await serveControl(paths.socket, { "/status": running() });
  await stopped.stop(); // a daemon gone: its socket refuses, or is not there
  expect(await askDaemonMicrosandbox(paths)).toEqual({ running: false });
  await expect(attachPet(paths, "work", "sibling")).rejects.toThrow("is not running");
  const own = readdirSync(paths.stateDir).filter((name) => /^msb-config\.[0-9a-f]{16}\.json$/.test(name));
  expect(own).toHaveLength(1);
  for (const pin of pins()) expect(pin).toBe(join(paths.stateDir, own[0]!));
});

test("a running daemon, not fenced: attach and export use its validated storage, its pin, never a snapshot of their own", async () => {
  const daemonState = tempDir();
  const daemonWatch = new MicrosandboxStorageWatch({ env: { MSB_HOME: tempDir() }, options: { managedFile: null }, pinDir: daemonState });
  let daemonPin = { ...daemonWatch.msbEnv!, identities: daemonWatch.identities()!, executable: "", reach: { roots: [] as { path: string; id?: string }[] } };
  const { paths, pins } = await household(async () => ({ state: "running", subjects: [], pets: [], msbPin: daemonPin }));
  daemonPin = { ...daemonPin, executable: realpathSync(process.env.HOUSEHOLD_MSB!) }; // the daemon's msb: the stand-in
  expect(await askDaemonMicrosandbox(paths)).toEqual({ running: true, pin: { ...daemonPin } });
  await expect(attachPet(paths, "work", "sibling")).rejects.toThrow("is not running");
  for (const pin of pins()) expect(pin).toBe(daemonPin.MSB_CONFIG_PATH);
  expect(readdirSync(paths.stateDir).some((name) => name.startsWith("msb-config"))).toBe(false); // nothing of its own written
  const runtime = backupRuntime(paths, { pinned: daemonPin });
  await runtime.container("household.work.sibling");
  expect(pins().at(-1)).toBe(daemonPin.MSB_CONFIG_PATH);
});

test("a standalone attach's pin survives a daemon's start, and stays fresh while it runs msb", async () => {
  const { paths } = await household(undefined);
  // An attach on its own config (another snapshot than the daemon's), running msb now.
  setEnv("MSB_HOME", tempDir());
  await expect(attachPet(paths, "work", "sibling")).rejects.toThrow("is not running");
  const own = readdirSync(paths.stateDir).filter((name) => /^msb-config\.[0-9a-f]{16}\.json$/.test(name)).map((name) => join(paths.stateDir, name));
  expect(own).toHaveLength(1);
  // The daemon starts on its own snapshot (another msb home): it cleans stale pins, never one in use.
  setEnv("MSB_HOME", tempDir());
  const { runtimeServices } = await import("../../src/app/runtime-services");
  const daemon = runtimeServices(paths).runtime.msbEnv().MSB_CONFIG_PATH;
  expect(daemon).not.toBe(own[0]);
  expect(existsSync(own[0]!)).toBe(true);
  expect(existsSync(daemon!)).toBe(true);
});

test("a daemon that answers without a result, or without a pin (an older version), is refused: never taken for no daemon", async () => {
  const { paths } = await household();
  const server = Bun.serve({ unix: paths.socket, fetch: () => Response.json({ notResult: true }) });
  stops.push(async () => { server.stop(true); });
  await expect(askDaemonMicrosandbox(paths)).rejects.toThrow("could not ask the running daemon whether microsandbox is safe to use: its answer has no result");
  await expect(attachPet(paths, "work", "sibling")).rejects.toThrow("its answer has no result");
  const old = await household(running());
  await expect(askDaemonMicrosandbox(old.paths)).rejects.toThrow("could not ask the running daemon whether microsandbox is safe to use: it gave no microsandbox pin, so it is of an older version: restart the daemon");
  await expect(attachPet(old.paths, "work", "sibling")).rejects.toThrow("restart the daemon");
});

test("attach and export hold to the daemon's view of what bots reach: its verdict, its folders as they were; none given, refused", async () => {
  const daemonWatch = new MicrosandboxStorageWatch({ env: { MSB_HOME: tempDir() }, options: { managedFile: null }, pinDir: tempDir() });
  const homes = realpathSync(tempDir());
  let reach: { roots: { path: string; id?: string }[]; verdict?: string } | undefined = { roots: [{ path: homes, id: "0:0" }] };
  const pin = () => ({ ...daemonWatch.msbEnv!, identities: daemonWatch.identities()!, executable: realpathSync(process.env.HOUSEHOLD_MSB!), ...(reach ? { reach } : {}) });
  const { paths } = await household(async () => ({ state: "running", subjects: [], pets: [], msbPin: pin() }));
  // A reachable folder that is not the one the daemon reported (another identity): refused.
  await expect(attachPet(paths, "work", "sibling")).rejects.toThrow(`${homes}, a folder bots can reach, is not the one the daemon reported`);
  // The daemon's own verdict: refused with it.
  reach = { roots: [], verdict: "microsandbox's msb /x is in a folder bots can write to or that is shared (/y)" };
  await expect(attachPet(paths, "work", "sibling")).rejects.toThrow("microsandbox's msb /x is in a folder bots can write to");
  // A daemon that gives no view (an older one): refused, never guessed.
  reach = undefined;
  await expect(attachPet(paths, "work", "sibling")).rejects.toThrow("could not ask the running daemon whether microsandbox is safe to use: its answer was not understood");
  // Its folders, as they were: attach goes ahead (to its own next check).
  const { reachOf } = await import("../../src/infra/microsandbox-isolation");
  reach = reachOf([homes]);
  await expect(attachPet(paths, "work", "sibling")).rejects.toThrow("is not running");
});

test("attach and export count the mounts VMs have when they launch, not only those the daemon reported: one made after is refused", async () => {
  const msbHome = tempDir();
  const daemonWatch = new MicrosandboxStorageWatch({ env: { MSB_HOME: msbHome }, options: { managedFile: null }, pinDir: tempDir() });
  const { reachOf } = await import("../../src/infra/microsandbox-isolation");
  const pin = () => ({ ...daemonWatch.msbEnv!, identities: daemonWatch.identities()!, executable: realpathSync(process.env.HOUSEHOLD_MSB!), reach: reachOf([]) });
  const { paths } = await household(async () => ({ state: "running", subjects: [], pets: [], msbPin: pin() }));
  await expect(attachPet(paths, "work", "sibling")).rejects.toThrow("is not running"); // nothing reaches msb: it runs
  // After the daemon answered, a VM is made mounting (read-only) the folder that holds msb.
  const msbDir = dirname(realpathSync(process.env.HOUSEHOLD_MSB!));
  mkdirSync(join(msbHome, "sandboxes", "household.work.owl"), { recursive: true });
  writeFileSync(join(msbHome, "sandboxes", "household.work.owl", "external-mounts.json"), JSON.stringify({ mounts: [`volumes_nas_1:${msbDir}:ro,uid=1000,gid=1000`] }));
  await expect(attachPet(paths, "work", "sibling")).rejects.toThrow(`is in a folder bots can write to or that is shared (${msbDir})`);
  // Export's msb, on the daemon's pin (as the CLI gives it), likewise.
  const daemon = await askDaemonMicrosandbox(paths);
  if (!daemon.running) throw new Error("the daemon answers");
  await expect(backupRuntime(paths, { pinned: daemon.pin }).container("household.work.sibling")).rejects.toThrow(`is in a folder bots can write to or that is shared (${msbDir})`);
  // Its record unreadable: what bots reach is not known, so neither runs msb.
  writeFileSync(join(msbHome, "sandboxes", "household.work.owl", "external-mounts.json"), "{not json");
  await expect(attachPet(paths, "work", "sibling")).rejects.toThrow("what bots can reach is not known: the mounts of VM household.work.owl cannot be read");
});

test("attach to a bot on a plugin's harness asks the running daemon for its command (/api/me); one the daemon doesn't list is said unknown", async () => {
  const daemonWatch = new MicrosandboxStorageWatch({ env: { MSB_HOME: tempDir() }, options: { managedFile: null }, pinDir: tempDir() });
  const { reachOf } = await import("../../src/infra/microsandbox-isolation");
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, "keys:\n  fake: {provider: anthropic, value: sk-ant-api03-fixture-key}\n");
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  await config.createHouse("work");
  await config.addPet("work", "cousin", { key: "fake", agent: "echo-harness" });
  writeFileSync(paths.database, "");
  setEnv("MSB_HOME", tempDir()); setEnv("MSB_CONFIG_PATH", undefined);
  const fake = join(tempDir(), "msb");
  writeFileSync(fake, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "msb 0.7.13"; else echo "[]"; fi\n`, { mode: 0o755 });
  setEnv("HOUSEHOLD_MSB", fake);
  const asked: string[] = [];
  let listed: object[] = [{ name: "echo-harness", attach: ["echo", "attach"] }];
  const pin = () => ({ ...daemonWatch.msbEnv!, identities: daemonWatch.identities()!, executable: realpathSync(fake), reach: reachOf([]) });
  const control = await serveControl(paths.socket, {
    "/status": async () => ({ state: "running", subjects: [], pets: [], msbPin: pin() }),
    "/api": async (body) => { asked.push((body as { path: string }).path); return { status: 200, body: { agents: listed } }; },
  });
  stops.push(control.stop);
  // The daemon's command found, attach goes on to the VM (none runs here).
  await expect(attachPet(paths, "work", "cousin")).rejects.toThrow("bot work/cousin is not running");
  expect(asked).toEqual(["/api/me"]);
  // A harness the daemon doesn't run now (its plugin off, or gone): no command, said in words.
  listed = [];
  await expect(attachPet(paths, "work", "cousin")).rejects.toThrow("bot work/cousin: unknown harness 'echo-harness'");
});
