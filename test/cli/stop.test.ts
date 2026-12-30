import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createLoginService, type StopIdentity } from "../../src/app/login-service";
import { serviceUnit } from "../../src/core/login-service";
import { HouseholdError } from "../../src/core/errors";
import { serveControl, UnknownOutcome } from "../../src/infra/control-socket";
import { instanceLockFile, lockHolder, pidState } from "../../src/infra/instance-lock";
import { resolvePaths } from "../../src/infra/paths";
import type { ServiceFiles, Supervising, Supervisor, SupervisorState } from "../../src/infra/service-supervisor";
import { daemonState } from "../../src/cli/background-daemon";
import { askToStop, stopHousehold, type StopAnswer, type StopCommandDeps } from "../../src/cli/stop";
import { tempDir } from "../helpers";

/*
 * `house stop` over a real daemon process (`house start` over a fake VM runtime, scratch folders, any free ports), its
 * real lock and control socket; and over fakes for what a real one can't show here: a login service (a fake
 * supervisor: nothing runs launchctl or systemctl), a daemon from before `/stop`, one that never answers.
 */

const RUN_DAEMON = join(import.meta.dir, "..", "app", "run-daemon.ts");

/** `house start` (over a fake VM runtime) as a process of its own, in scratch folders, on any free ports. */
function daemonProcess(more: Record<string, string> = {}) {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const paths = resolvePaths(dirs);
  writeFileSync(paths.configFile, "daemon:\n  agentPort: 0 # any free port: never the real daemon's\n  webPort: 0\n");
  const proc = Bun.spawn(["bun", RUN_DAEMON], { env: { ...process.env, ...dirs, HOUSEHOLD_TELEGRAM_API: undefined, ...more }, stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then((parts) => parts.join(""));
  return { paths, proc, output };
}

async function running(socket: string, proc: Bun.Subprocess): Promise<void> {
  const deadline = Date.now() + 10_000;
  while ((await daemonState(socket).catch(() => undefined)) !== "running") {
    if (Date.now() > deadline || proc.exitCode !== null) throw new Error("the daemon did not start");
    await Bun.sleep(20);
  }
}

/** `house stop`'s deps over the real lock and control socket of `paths`; nothing supervises it unless `supervising` says. */
function realDeps(paths: ReturnType<typeof resolvePaths>, extra: Partial<StopCommandDeps> = {}) {
  const said: string[] = [];
  const codes: number[] = [];
  const deps: StopCommandDeps = {
    paths: { configFile: resolve(paths.configFile), stateDir: resolve(paths.stateDir) },
    holder: () => lockHolder(paths.stateDir),
    alive: (pid) => pidState(pid) === "alive",
    answers: async () => (await daemonState(paths.socket)) !== undefined,
    supervising: async () => undefined,
    ask: (identity) => askToStop(paths.socket, identity),
    say: (text) => said.push(text),
    exitCode: (code) => codes.push(code),
    ...extra,
  };
  return { deps, said, codes };
}

test("a real daemon: house stop asks it over its control socket, it runs its graceful stop (as a signal does), exits 0 and lets go of its lock; then nothing is running", async () => {
  const daemon = daemonProcess();
  try {
    await running(daemon.paths.socket, daemon.proc);
    const pid = daemon.proc.pid;
    expect(lockHolder(daemon.paths.stateDir)).toMatchObject({ pid, holder: "daemon" });
    const { deps, said, codes } = realDeps(daemon.paths);
    await stopHousehold(deps);
    expect(said).toEqual([`Household (pid ${pid}) is stopping: work under way is saved first (a sign-in renewal may take up to two minutes)…`, `✓ Household stopped (pid ${pid})`]);
    expect(codes).toEqual([]);
    // Really gone when it says so: the process exited cleanly, the lock and the socket are gone.
    expect(await daemon.proc.exited).toBe(0);
    expect(existsSync(instanceLockFile(daemon.paths.stateDir))).toBe(false);
    expect(existsSync(daemon.paths.socket)).toBe(false);
    // The graceful stop, as SIGTERM's: its stop line and the end of its stop.
    const log = readFileSync(daemon.paths.eventLog, "utf8");
    expect(log).toContain("asked to stop over the control socket (house stop or house service install): stopping");
    expect(log).toContain("stopping: the rest of the stop took");
    expect(log).toContain("\"message\":\"stopped\"");
    // Again: nothing is running, exit 0.
    const again = realDeps(daemon.paths);
    await stopHousehold(again.deps);
    expect(again.said).toEqual(["Household is not running: nothing to stop"]);
    expect(again.codes).toEqual([]);
  } finally {
    daemon.proc.kill(); // exact PID: only this test daemon, if a check above failed
  }
}, 30_000);

test("a real daemon that doesn't exit in time: said with what is still running (its process, its lock), exit 1; it stops on its own after", async () => {
  // Its stop ends with a 3 s pause nothing interrupts (the gateway's stop): its lock is held until it is over.
  const daemon = daemonProcess({ BLOCK_STOP_MS: "3000" });
  try {
    await running(daemon.paths.socket, daemon.proc);
    const pid = daemon.proc.pid;
    const { deps, said, codes } = realDeps(daemon.paths, { limitMs: 500 });
    await stopHousehold(deps);
    expect(said[0]).toBe(`Household (pid ${pid}) is stopping: work under way is saved first (a sign-in renewal may take up to two minutes)…`);
    expect(said.at(-1)).toMatch(new RegExp(`^! Household \\(pid ${pid}\\) is still running \\d+ s after it was asked to stop: its process is there and still holds its lock\\. .*\`house logs --problems\` says what it was doing; \`kill -9 ${pid}\` ends it at once`));
    expect(codes).toEqual([1]);
    expect(await daemon.proc.exited).toBe(0);
    expect(existsSync(instanceLockFile(daemon.paths.stateDir))).toBe(false);
  } finally {
    daemon.proc.kill();
  }
}, 30_000);

test("nothing running: said, exit 0, nothing asked; a command holding the state folder is no Household; something answering without the lock is not asked", async () => {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  const asked: StopIdentity[] = [];
  const none = realDeps(paths, { ask: async (identity) => { asked.push(identity); return "asked"; } });
  await stopHousehold(none.deps);
  expect(none.said).toEqual(["Household is not running: nothing to stop"]);
  expect(none.codes).toEqual([]);

  const command = realDeps(paths, { holder: () => ({ pid: 4242, holder: "export", started: "s" }), ask: none.deps.ask });
  await stopHousehold(command.deps);
  expect(command.said).toEqual(["Household is not running: nothing to stop (`house export`, pid 4242, is using its state folder; it ends by itself)"]);

  const stray = realDeps(paths, { answers: async () => true, ask: none.deps.ask });
  expect(await stopHousehold(stray.deps).then(() => "done", (error: Error) => error.message)).toBe("a Household answers on the control socket, but none holds this state folder's lock: which one it is can't be told, so nothing was stopped. `house status` says what runs");
  expect(asked).toEqual([]);
});

/** A lock, processes and a `/stop` that each test sets; the clock moves only when it waits. */
function fakeWorld(options: { ask?: (identity: StopIdentity) => Promise<StopAnswer>; stops?: boolean; lingers?: boolean; restartedAs?: number; supervising?: StopCommandDeps["supervising"] } = {}) {
  let holder: { pid: number; holder: string; started: string } | undefined = { pid: 77, holder: "daemon", started: "2026-12-30T10:00:00.000Z" };
  const living = new Set([77]);
  const said: string[] = [];
  const codes: number[] = [];
  const asked: StopIdentity[] = [];
  let clock = 0;
  const deps: StopCommandDeps = {
    paths: { configFile: "/c/household.yaml", stateDir: "/s" },
    holder: () => holder, alive: (pid) => living.has(pid), answers: async () => true,
    supervising: options.supervising ?? (async () => undefined),
    ask: async (identity) => {
      asked.push(identity);
      // It stops (unless told not to) whatever its answer says: an answer cut off may follow a stop begun.
      if (options.stops !== false) {
        // `lingers`: its lock let go, its process not yet exited.
        if (!options.lingers) living.delete(77);
        holder = undefined;
        if (options.restartedAs) { living.add(options.restartedAs); holder = { pid: options.restartedAs, holder: "daemon", started: "later" }; }
      }
      return options.ask ? options.ask(identity) : "asked";
    },
    say: (text) => said.push(text), exitCode: (code) => codes.push(code),
    wait: async (ms) => { clock += ms; }, now: () => clock,
  };
  return { deps, said, codes, asked };
}
const words = (promise: Promise<unknown>) => promise.then(() => "done", (error: Error) => error.message);

test("the stop is asked for the very Household that holds the lock: its pid, its lock's start and this command's folders; a refusal (another Household) is its words, and nothing is waited for", async () => {
  const w = fakeWorld();
  await stopHousehold(w.deps);
  expect(w.asked).toEqual([{ pid: 77, started: "2026-12-30T10:00:00.000Z", configFile: "/c/household.yaml", stateDir: "/s" }]);
  expect(w.said.at(-1)).toBe("✓ Household stopped (pid 77)");
  const refused = fakeWorld({ stops: false, ask: async () => { throw new HouseholdError("daemon: a different Household is running (pid 88) than the one confirmed (pid 77): nothing was stopped"); } });
  expect(await words(stopHousehold(refused.deps))).toBe("daemon: a different Household is running (pid 88) than the one confirmed (pid 77): nothing was stopped");
  expect(refused.said).toEqual([]);
});

test("one that doesn't answer on its socket, one from a release before house stop: not stopped, with what to do; an unclear answer is waited out by its lock", async () => {
  const absent = fakeWorld({ stops: false, ask: async () => "absent" });
  expect(await words(stopHousehold(absent.deps))).toBe("Household (pid 77) holds its lock but doesn't answer on its control socket, so it can't be asked to stop from here: if it is still starting, try again in a moment; otherwise `kill 77` sends it the same graceful stop (SIGTERM)");
  const old = fakeWorld({ stops: false, ask: async () => "unsupported" });
  expect(await words(stopHousehold(old.deps))).toBe("Household (pid 77) runs a release from before `house stop`: stop it where it runs (Ctrl-C), or with `kill 77`, the same graceful stop (SIGTERM)");
  const unclear = fakeWorld({ ask: async () => { throw new UnknownOutcome("no answer within 10 s"); } });
  await stopHousehold(unclear.deps);
  expect(unclear.said).toEqual(["Household (pid 77) didn't answer clearly: waiting to see whether it stops", "Household (pid 77) is stopping: work under way is saved first (a sign-in renewal may take up to two minutes)…", "✓ Household stopped (pid 77)"]);
  expect(unclear.codes).toEqual([]);
});

test("a stop that doesn't come in time is said once its bound is over, with progress meanwhile; another Household holding the lock after it is said, exit 1", async () => {
  const stuck = fakeWorld({ stops: false });
  await stopHousehold(stuck.deps);
  expect(stuck.said.filter((line) => line.startsWith("Household is stopping ("))).toHaveLength(9); // every 15 s of 150 s
  expect(stuck.said.at(-1)).toStartWith("! Household (pid 77) is still running 150 s after it was asked to stop: its process is there and still holds its lock.");
  expect(stuck.codes).toEqual([1]);
  // Its lock let go is not gone yet: the process must have exited too.
  const lingering = fakeWorld({ lingers: true });
  await stopHousehold(lingering.deps);
  expect(lingering.said.at(-1)).toStartWith("! Household (pid 77) is still running 150 s after it was asked to stop: it let go of its lock, but its process hasn't exited.");
  expect(lingering.codes).toEqual([1]);
  const replaced = fakeWorld({ restartedAs: 91 });
  await stopHousehold(replaced.deps);
  expect(replaced.said.at(-1)).toBe("! Household (pid 77) stopped, but another Household runs now (pid 91): `house status` says what runs");
  expect(replaced.codes).toEqual([1]);
});

test("the old daemon's control socket: a route it doesn't have is a release from before house stop; no socket at all is absent", async () => {
  const dir = tempDir();
  const socket = join(dir, "household.sock");
  const identity = { pid: 1, started: "s", configFile: "/c", stateDir: "/s" };
  expect(await askToStop(socket, identity)).toBe("absent");
  const old = await serveControl(socket, { "/status": async () => ({ state: "running" }) });
  try {
    expect(await askToStop(socket, identity)).toBe("unsupported");
  } finally { await old.stop(); }
  const refusing = await serveControl(socket, { "/stop": async () => Response.json({ error: "a different Household is running" }, { status: 409 }) });
  try {
    expect(await words(askToStop(socket, identity))).toBe("daemon: a different Household is running");
  } finally { await refusing.stop(); }
});

/** The real login service over a fake supervisor and files (nothing runs launchctl or systemctl): its `supervising`. */
function serviceOf(state: SupervisorState, file: string | undefined, owner?: Supervising | "unknown") {
  const home = "/Users/a";
  const asked: string[] = [];
  const supervisor: Supervisor = {
    manager: "launchd", unusable: async () => undefined, state: async () => ({ ...state }), supervisorOf: async () => owner, linger: async () => undefined,
    load: async () => { asked.push("load"); }, stop: async () => { asked.push("stop"); }, restart: async () => { asked.push("restart"); },
    unload: async () => { asked.push("unload"); }, reread: async () => { asked.push("reread"); },
  };
  const files: ServiceFiles = {
    read: () => file, present: () => file !== undefined,
    write: () => { asked.push("write"); }, remove: () => { asked.push("rm"); return false; }, stage: () => ({ commit: () => { asked.push("write"); }, discard: () => {} }),
  };
  const service = createLoginService({
    platform: "darwin", home, paths: { configFile: `${home}/.config/household/household.yaml`, stateDir: `${home}/.local/state/household` }, house: `${home}/.household/bin/house`,
    supervisor, files, services: async () => ({ user: [], system: [], unchecked: [], unclear: [] }),
    holder: () => ({ pid: 77, holder: "daemon", started: "" }), alive: () => true, onPath: () => true,
  });
  return { service, asked };
}

test("under its login service (a fake supervisor): refused, naming house service remove; a service set up by hand, another service, or one that can't be told: refused too; nothing is asked to stop, no supervisor command runs", async () => {
  const plist = serviceUnit({ manager: "launchd", home: "/Users/a", house: "/Users/a/.household/bin/house" }).text;
  const cases: [ReturnType<typeof serviceOf>, string][] = [
    [serviceOf({ loaded: true, pid: 77 }, plist), "Household (pid 77) runs under its login service, which starts it again whenever it exits: nothing was stopped. `house service remove` stops it and keeps it from starting again (`house service install` turns it back on); `house service restart` restarts it"],
    [serviceOf({ loaded: true, pid: 77 }, plist.replace(/<!--[^\n]*\n/, "")), "Household (pid 77) runs under a login service set up by hand, which starts it again when it exits: nothing was stopped. Stop it the way that service was set up"],
    [serviceOf({ loaded: false }, undefined, { name: "my.own.household", scope: "user" }), "Household (pid 77) runs under the launchd service my.own.household, which starts it again when it exits: nothing was stopped. Stop it the way that service was set up"],
    [serviceOf({ loaded: false, unknown: "launchctl timed out" }, undefined), "whether a service runs Household (pid 77) can't be told (launchctl timed out), and one would start it again: nothing was stopped. Try again in a moment; `house service status` says what runs"],
  ];
  for (const [{ service, asked: supervisorAsked }, refusal] of cases) {
    const w = fakeWorld({ stops: false, supervising: (pid) => service.supervising(pid) });
    expect(await words(stopHousehold(w.deps))).toBe(refusal);
    expect(w.asked).toEqual([]);
    expect(supervisorAsked).toEqual([]);
  }
  // Its own job loaded but running another process (another Household's folders): this one isn't supervised, and stops.
  const other = serviceOf({ loaded: true, pid: 901 }, plist);
  const w = fakeWorld({ supervising: (pid) => other.service.supervising(pid) });
  await stopHousehold(w.deps);
  expect(w.said.at(-1)).toBe("✓ Household stopped (pid 77)");
});
