import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createLoginService, type LoginServiceDeps, type StopIdentity } from "../../src/app/login-service";
import { serviceUnit, type ServiceSettings } from "../../src/core/login-service";
import { HouseholdError } from "../../src/core/errors";
import { serveControl, UnknownOutcome } from "../../src/infra/control-socket";
import { instanceLockFile, lockHolder, pidState } from "../../src/infra/instance-lock";
import { resolvePaths } from "../../src/infra/paths";
import { launchdSupervisor, systemdSupervisor, type ServiceFiles, type Supervising, type Supervisor, type SupervisorState } from "../../src/infra/service-supervisor";
import type { ServiceStop } from "../../src/infra/service-units";
import { daemonState } from "../../src/cli/background-daemon";
import { askToStop, probeSocket, stopHousehold, type StopAnswer, type StopCommandDeps } from "../../src/cli/stop";
import { tempDir } from "../helpers";

/*
 * `house stop` over a real daemon process (`house start` over a fake VM runtime, scratch folders, any free ports), its
 * real lock and control socket; over the real launchd and systemd adapters with stub launchctl, systemctl and ps (their
 * output faked, nothing of the machine's run); and over fakes for what a real one can't show here: a daemon from before
 * `/stop`, one that never answers, a lock whose pid is another's now.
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
    probe: () => probeSocket(paths.socket),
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
    expect(said.at(-1)).toMatch(new RegExp(`^! Household \\(pid ${pid}\\) is still running \\d+ s after it was asked to stop: its lock still names it and its process is there\\. .*\`house logs --problems\` says what it was doing; \`kill -9 ${pid}\` ends it at once`));
    expect(codes).toEqual([1]);
    expect(await daemon.proc.exited).toBe(0);
    expect(existsSync(instanceLockFile(daemon.paths.stateDir))).toBe(false);
  } finally {
    daemon.proc.kill();
  }
}, 30_000);

test("nothing running: said, exit 0, nothing asked; a command holding the state folder is no Household (its holder's words); something answering without the lock, or an unclear socket, is not taken for nothing", async () => {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  const asked: StopIdentity[] = [];
  const none = realDeps(paths, { ask: async (identity) => { asked.push(identity); return "asked"; } });
  await stopHousehold(none.deps);
  expect(none.said).toEqual(["Household is not running: nothing to stop"]);
  expect(none.codes).toEqual([]);

  const command = realDeps(paths, { holder: () => ({ pid: 4242, holder: "export", started: "s" }), ask: none.deps.ask });
  await stopHousehold(command.deps);
  expect(command.said).toEqual(["Household is not running: nothing to stop (`house export` is running (pid 4242): wait for it to finish (Household can start once it has))"]);
  const edit = realDeps(paths, { holder: () => ({ pid: 4243, holder: "cli", started: "s" }), ask: none.deps.ask });
  await stopHousehold(edit.deps);
  expect(edit.said).toEqual(["Household is not running: nothing to stop (a `house` command is changing the config (pid 4243): wait for it to finish (Household can start once it has))"]);

  const stray = realDeps(paths, { probe: async () => "answers", ask: none.deps.ask });
  expect(await words(stopHousehold(stray.deps))).toBe("a Household answers on the control socket, but none holds this state folder's lock: which one it is can't be told, so nothing was stopped. `house status` says what runs");
  const unclear = realDeps(paths, { probe: async () => ({ unclear: "it answered 500" }), ask: none.deps.ask });
  expect(await words(stopHousehold(unclear.deps))).toBe("no Household holds this state folder's lock, but its control socket didn't answer clearly (it answered 500): whether one runs can't be told, so nothing was stopped. `house status` says what runs");
  expect(asked).toEqual([]);
});

test("GPT B3: the socket's probe is bounded and abortable: absent only for no socket or a refused connection; an error status, a hang or a foreign answer is unclear, and nothing of it is left running", async () => {
  const dir = tempDir();
  const socket = join(dir, "household.sock");
  expect(await probeSocket(socket, 300)).toBe("absent");
  const serve = (fetch: () => Response | Promise<Response>) => Bun.serve({ unix: socket, fetch });
  let server = serve(() => Response.json({ error: "boom" }, { status: 500 }));
  try { expect(await probeSocket(socket, 300)).toEqual({ unclear: "it answered 500" }); } finally { await server.stop(true); }
  server = serve(() => new Promise<Response>(() => {}));
  try {
    const began = Date.now();
    expect(await probeSocket(socket, 300)).toEqual({ unclear: "no answer within 0 s" });
    expect(Date.now() - began).toBeLessThan(2_000);
  } finally { await server.stop(true); }
  server = serve(() => Response.json({ nothing: true }));
  try { expect(await probeSocket(socket, 300)).toEqual({ unclear: "its answer is not one Household gives" }); } finally { await server.stop(true); }
  server = serve(() => Response.json({ result: { state: "running" } }));
  try { expect(await probeSocket(socket, 300)).toBe("answers"); } finally { await server.stop(true); }
});

test("GPT B3: the real CLI: no lock and a control socket that answers 500, or never: exit 1 with the uncertainty, promptly; no socket at all: not running, exit 0, promptly", async () => {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const paths = resolvePaths(dirs);
  const cli = async () => {
    const began = Date.now();
    const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "..", "src", "cli", "main.ts"), "stop"], { env: { ...process.env, ...dirs }, stdout: "pipe", stderr: "pipe" });
    const output = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then((parts) => parts.join(""));
    return { code: await proc.exited, output: output.trim(), ms: Date.now() - began };
  };
  const nothing = await cli();
  expect([nothing.code, nothing.output]).toEqual([0, "Household is not running: nothing to stop"]);
  expect(nothing.ms).toBeLessThan(4_000); // no 5 s timer left behind
  let server = Bun.serve({ unix: paths.socket, fetch: () => Response.json({ error: "boom" }, { status: 500 }) });
  try {
    const failing = await cli();
    expect([failing.code, failing.output]).toEqual([1, "no Household holds this state folder's lock, but its control socket didn't answer clearly (it answered 500): whether one runs can't be told, so nothing was stopped. `house status` says what runs"]);
  } finally { await server.stop(true); }
  server = Bun.serve({ unix: paths.socket, fetch: () => new Promise<Response>(() => {}) });
  try {
    const hanging = await cli();
    expect([hanging.code, hanging.output]).toEqual([1, "no Household holds this state folder's lock, but its control socket didn't answer clearly (no answer within 5 s): whether one runs can't be told, so nothing was stopped. `house status` says what runs"]);
    expect(hanging.ms).toBeLessThan(9_000);
  } finally { await server.stop(true); }
}, 30_000);

/** A lock, processes and a `/stop` that each test sets; the clock moves only when it waits. */
function fakeWorld(options: {
  ask?: (identity: StopIdentity, count: number) => Promise<StopAnswer>;
  stops?: boolean;
  lingers?: boolean;
  restartedAs?: number;
  /** After the ask, the lock names this pid and start (the same pid, reused by another daemon). */
  replacedBy?: { pid: number; started: string };
  supervising?: StopCommandDeps["supervising"];
} = {}) {
  const started = "2026-12-30T10:00:00.000Z";
  let holder: { pid: number; holder: string; started: string } | undefined = { pid: 77, holder: "daemon", started };
  const living = new Set([77]);
  const said: string[] = [];
  const codes: number[] = [];
  const asked: StopIdentity[] = [];
  let clock = 0;
  const deps: StopCommandDeps = {
    paths: { configFile: "/c/household.yaml", stateDir: "/s" },
    holder: () => holder, alive: (pid) => living.has(pid), probe: async () => "answers",
    supervising: options.supervising ?? (async () => undefined),
    ask: async (identity) => {
      asked.push(identity);
      // It stops (unless told not to) whatever its answer says: an answer cut off may follow a stop begun.
      if (options.stops !== false) {
        // `lingers`: its lock let go, its process not yet exited.
        if (!options.lingers) living.delete(77);
        holder = undefined;
        if (options.restartedAs) { living.add(options.restartedAs); holder = { pid: options.restartedAs, holder: "daemon", started: "later" }; }
        if (options.replacedBy) { living.add(options.replacedBy.pid); holder = { ...options.replacedBy, holder: "daemon" }; }
      }
      return options.ask ? options.ask(identity, asked.length) : "asked";
    },
    say: (text) => said.push(text), exitCode: (code) => codes.push(code),
    wait: async (ms) => { clock += ms; }, now: () => clock,
  };
  return { deps, said, codes, asked, started };
}
const words = (promise: Promise<unknown>) => promise.then(() => "done", (error: Error) => error.message);
const STOPPING = "Household (pid 77) is stopping: work under way is saved first (a sign-in renewal may take up to two minutes)…";

test("the stop is asked for the very Household that holds the lock: its pid, its lock's start and this command's folders; a refusal (another Household) is its words, and nothing is waited for", async () => {
  const w = fakeWorld();
  await stopHousehold(w.deps);
  expect(w.asked).toEqual([{ pid: 77, started: w.started, configFile: "/c/household.yaml", stateDir: "/s" }]);
  expect(w.said.at(-1)).toBe("✓ Household stopped (pid 77)");
  const refused = fakeWorld({ stops: false, ask: async () => { throw new HouseholdError("daemon: a different Household is running (pid 88) than the one confirmed (pid 77): nothing was stopped"); } });
  expect(await words(stopHousehold(refused.deps))).toBe("daemon: a different Household is running (pid 88) than the one confirmed (pid 77): nothing was stopped");
  expect(refused.said).toEqual([]);
});

test("GPT B2: no socket answering, or a release before the stop request: not stopped, and no command to signal a pid that may be another's", async () => {
  const absent = fakeWorld({ stops: false, ask: async () => "absent" });
  expect(await words(stopHousehold(absent.deps))).toBe("this state folder's lock names pid 77, but nothing answers on its control socket, so nothing was asked to stop: Household may still be starting (try again in a moment), or the lock is left from a process gone since, its pid now another's. `house status` says whether one runs");
  const old = fakeWorld({ stops: false, ask: async () => "unsupported" });
  const oldWords = await words(stopHousehold(old.deps));
  expect(oldWords).toBe("this Household is from a release before the control socket's stop request: nothing was stopped. Stop it where it runs (Ctrl-C), or send its process SIGTERM, the same graceful stop (the lock names pid 77: check that it is `house start` before you signal it)");
  for (const said of [await words(stopHousehold(fakeWorld({ stops: false, ask: async () => "absent" }).deps)), oldWords]) expect(said).not.toContain("`kill");
});

test("GPT B2, Opus m1: a lost answer is asked again once: a refusal then is said at once (no 150 s wait); a Household that took it is confirmed; still unclear, the stop is unconfirmed until its exit is seen, with no kill advice", async () => {
  const lost = new UnknownOutcome("no answer within 10 s");
  const refusal = new HouseholdError("daemon: a different Household is running (pid 88) than the one confirmed (pid 77): nothing was stopped");
  const refused = fakeWorld({ stops: false, ask: async (_, count) => { throw count === 1 ? lost : refusal; } });
  expect(await words(stopHousehold(refused.deps))).toBe(refusal.message);
  expect(refused.said).toEqual([]);

  const took = fakeWorld({ ask: async (_, count) => { if (count === 1) throw lost; return "asked"; } });
  await stopHousehold(took.deps);
  expect(took.said).toEqual([STOPPING, "✓ Household stopped (pid 77)"]);
  expect(took.asked).toHaveLength(2);

  const unclear = fakeWorld({ ask: async () => { throw lost; } });
  await stopHousehold(unclear.deps);
  expect(unclear.said).toEqual(["Household (pid 77) didn't answer clearly: the stop is unconfirmed until it is seen to exit", STOPPING, "✓ Household stopped (pid 77)"]);
  expect(unclear.codes).toEqual([]);

  const silent = fakeWorld({ stops: false, ask: async () => { throw lost; } });
  await stopHousehold(silent.deps);
  expect(silent.said.at(-1)).toBe("! Household (pid 77) is still running 150 s after it was asked to stop: its lock still names it. Whether that process is still Household can't be told from here: `house status` says whether one answers");
  expect(silent.said.join("\n")).not.toContain("kill");
  expect(silent.codes).toEqual([1]);
});

test("a stop that doesn't come in time is said once its bound is over, with progress meanwhile; a lock let go with the pid still there is no exit; another Household after it, by pid or by start, is said, exit 1", async () => {
  const stuck = fakeWorld({ stops: false });
  await stopHousehold(stuck.deps);
  expect(stuck.said.filter((line) => line.startsWith("Household is stopping ("))).toHaveLength(9); // every 15 s of 150 s
  expect(stuck.said.at(-1)).toBe("! Household (pid 77) is still running 150 s after it was asked to stop: its lock still names it and its process is there. That is past its own two-minute stop bound, so something holds it up: `house logs --problems` says what it was doing; `kill -9 77` ends it at once, without the rest of its stop");
  expect(stuck.codes).toEqual([1]);
  // Its lock let go is not gone yet: the process must have exited too. Its pid may be another's by then: no kill advice.
  const lingering = fakeWorld({ lingers: true });
  await stopHousehold(lingering.deps);
  expect(lingering.said.at(-1)).toBe("! Household (pid 77) is still running 150 s after it was asked to stop: it let go of its lock, but a process with its pid is still there. That is past its own two-minute stop bound, so something holds it up: `house logs --problems` says what it was doing");
  expect(lingering.codes).toEqual([1]);
  const replaced = fakeWorld({ restartedAs: 91 });
  await stopHousehold(replaced.deps);
  expect(replaced.said.at(-1)).toBe("! Household (pid 77) stopped, but another Household runs now (pid 91): `house status` says what runs");
  expect(replaced.codes).toEqual([1]);
  // GPT B2: the same pid with another start is another Household: the one asked has exited, and no kill -9 is advised for the new one.
  const reused = fakeWorld({ replacedBy: { pid: 77, started: "2026-12-30T10:05:00.000Z" } });
  await stopHousehold(reused.deps);
  expect(reused.said).toEqual([STOPPING, "! Household (pid 77) stopped, but another Household runs now (pid 77): `house status` says what runs"]);
  expect(reused.codes).toEqual([1]);
});

test("the old daemon's control socket: a route it doesn't have is a release before the stop request; no socket at all is absent", async () => {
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

const HOME = "/Users/a";
const HOUSE = `${HOME}/.household/bin/house`;
const PATHS = { configFile: `${HOME}/.config/household/household.yaml`, stateDir: `${HOME}/.local/state/household` };
const PLIST = serviceUnit({ manager: "launchd", home: HOME, house: HOUSE }).text;
/** A service file of `house start` as the scan finds it (`services()`), for these folders unless `stateDir` says. */
const found = (file: string, more: Partial<ServiceSettings> = {}): ServiceStop => ({ file, manager: "launchd", program: HOUSE, set: true, timeoutS: 150, restartsAlways: true, ...more });

/** The real login service over `supervisor` and these files (nothing runs launchctl or systemctl): its `supervising`. */
function serviceOver(supervisor: Supervisor, options: { file?: string; services?: Awaited<ReturnType<LoginServiceDeps["services"]>>; platform?: string } = {}) {
  const asked: string[] = [];
  const files: ServiceFiles = {
    read: () => options.file, present: () => options.file !== undefined,
    write: () => { asked.push("write"); }, remove: () => { asked.push("rm"); return false; }, stage: () => ({ commit: () => { asked.push("write"); }, discard: () => {} }),
  };
  const service = createLoginService({
    platform: options.platform ?? "darwin", home: HOME, paths: PATHS, house: HOUSE,
    supervisor, files, services: async () => options.services ?? { user: [], system: [], unchecked: [], unclear: [] },
    holder: () => ({ pid: 77, holder: "daemon", started: "" }), alive: () => true, onPath: () => true,
  });
  return { service, asked };
}

/** A fake supervisor: its state, and who supervises a pid (`supervision`, `none` by default). */
function fakeSupervisor(state: SupervisorState, owner?: Supervising | "unknown", supervision: Awaited<ReturnType<Supervisor["supervision"]>> = "none", commands: Record<string, string> = {}) {
  const asked: string[] = [];
  const supervisor: Supervisor = {
    manager: "launchd", unusable: async () => undefined, state: async () => ({ ...state }), supervisorOf: async () => owner, supervision: async () => supervision, linger: async () => undefined,
    commandOf: async (file) => commands[file],
    load: async () => { asked.push("load"); }, stop: async () => { asked.push("stop"); }, restart: async () => { asked.push("restart"); },
    unload: async () => { asked.push("unload"); }, reread: async () => { asked.push("reread"); },
  };
  return { supervisor, asked };
}

/** `house stop` over `service`: what it refuses with, or the last line it said; and that nothing was asked or changed. */
async function stopOver(service: ReturnType<typeof serviceOver>, supervisorAsked: string[] = []) {
  const w = fakeWorld({ supervising: (pid) => service.service.supervising(pid) });
  const refusal = await stopHousehold(w.deps).then(() => undefined, (error: Error) => error.message);
  expect([...service.asked, ...supervisorAsked]).toEqual([]); // no supervisor command, no file changed
  if (refusal !== undefined) expect(w.asked).toEqual([]); // refused before anything is asked
  return refusal ?? w.said.at(-1);
}

test("under its login service: refused, naming house service remove; a service set up by hand, another service, or one that can't be told: refused too; nothing is asked to stop, no supervisor command runs", async () => {
  const cases: [SupervisorState, string | undefined, Supervising | "unknown" | undefined, Awaited<ReturnType<Supervisor["supervision"]>>, string][] = [
    [{ loaded: true, pid: 77 }, PLIST, undefined, "none", "Household (pid 77) runs under its login service, which starts it again whenever it exits: nothing was stopped. `house service remove` stops it and keeps it from starting again (`house service install` turns it back on); `house service restart` restarts it"],
    [{ loaded: true, pid: 77 }, PLIST.replace(/<!--[^\n]*\n/, ""), undefined, "none", "Household (pid 77) runs under a login service set up by hand, which starts it again when it exits: nothing was stopped. Stop it the way that service was set up"],
    [{ loaded: false }, undefined, undefined, { name: "my.own.household", scope: "user" }, "Household (pid 77) runs under the launchd service my.own.household, which starts it again when it exits: nothing was stopped. Stop it the way that service was set up"],
    [{ loaded: false, unknown: "launchctl timed out" }, undefined, undefined, "none", "whether a service runs Household (pid 77) can't be told (launchctl timed out), and one would start it again: nothing was stopped. Try again in a moment; `house service status` says what runs"],
    [{ loaded: false }, undefined, undefined, { unknown: "ps didn't answer: no reason given" }, "whether a service runs Household (pid 77) can't be told (ps didn't answer: no reason given), and one would start it again: nothing was stopped. Try again in a moment; `house service status` says what runs"],
  ];
  for (const [state, file, owner, supervision, refusal] of cases) {
    const { supervisor, asked } = fakeSupervisor(state, owner, supervision);
    expect(await stopOver(serviceOver(supervisor, { file }), asked)).toBe(refusal);
  }
});

test("Opus B-M1: Household's own service loaded for this state folder while a Household outside it holds the lock (the service failing on the lock, no pid or another): refused, naming the service; one loaded for other folders, or not loaded, isn't this one's", async () => {
  const outside = "Household's login service is loaded for this Household and starts it again as soon as the one running now (pid 77, outside the service) stops: nothing was stopped. `house service remove` turns the service off; then `house stop` stops this one. `house service install` runs it under the service instead";
  for (const state of [{ loaded: true }, { loaded: true, pid: 901 }]) {
    const { supervisor, asked } = fakeSupervisor(state);
    expect(await stopOver(serviceOver(supervisor, { file: PLIST }), asked)).toBe(outside);
  }
  // A loaded job under its name whose file can't tell which Household it runs: can't be told.
  const stranger = fakeSupervisor({ loaded: true });
  expect(await stopOver(serviceOver(stranger.supervisor), stranger.asked)).toBe("whether a service runs Household (pid 77) can't be told (a job is loaded under Household's name (dev.agents-household.house) without a file at /Users/a/Library/LaunchAgents/dev.agents-household.house.plist, so which Household it starts can't be told), and one would start it again: nothing was stopped. `house service status` says what runs");
  // Its file for other folders (another Household's): not this one's supervisor.
  const elsewhere = fakeSupervisor({ loaded: true, pid: 901 });
  const otherFolders = serviceUnit({ manager: "launchd", home: HOME, house: HOUSE, stateDir: "/srv/other-state" }).text;
  expect(await stopOver(serviceOver(elsewhere.supervisor, { file: otherFolders }), elsewhere.asked)).toBe("✓ Household stopped (pid 77)");
  // Its file for this one, not loaded (stopped by hand): nothing starts it.
  const unloaded = fakeSupervisor({ loaded: false });
  expect(await stopOver(serviceOver(unloaded.supervisor, { file: PLIST }), unloaded.asked)).toBe("✓ Household stopped (pid 77)");
});

test("Opus B-M2: a service file of house start for this state folder elsewhere (a system LaunchDaemon, another of the user's): refused, naming it; one for other folders isn't; one that can't be read or read how it runs house can't be told", async () => {
  const none = fakeSupervisor({ loaded: false });
  const services = (more: Partial<Awaited<ReturnType<LoginServiceDeps["services"]>>>) => ({ user: [], system: [], unchecked: [], unclear: [], ...more });
  expect(await stopOver(serviceOver(none.supervisor, { services: services({ system: [found("/Library/LaunchDaemons/local.household.plist")] }) }), none.asked))
    .toBe("Household (pid 77) runs under the system service /Library/LaunchDaemons/local.household.plist, which starts it again when it exits: nothing was stopped. Stop it the way that service was set up");
  expect(await stopOver(serviceOver(none.supervisor, { services: services({ user: [found(`${HOME}/Library/LaunchAgents/local.mine.plist`)] }) }), none.asked))
    .toBe(`Household (pid 77) runs under the service ${HOME}/Library/LaunchAgents/local.mine.plist, which starts it again when it exits: nothing was stopped. Stop it the way that service was set up`);
  expect(await stopOver(serviceOver(none.supervisor, { services: services({ system: [found("/Library/LaunchDaemons/other.plist", { stateDir: "/srv/other-state" })] }) }), none.asked)).toBe("✓ Household stopped (pid 77)");
  const unreadable = "whether a service runs Household (pid 77) can't be told (/Library/LaunchDaemons/com.vendor.plist can't be read here, so whether it runs this Household can't be told), and one would start it again: nothing was stopped. `house service status` says what runs";
  expect(await stopOver(serviceOver(none.supervisor, { services: services({ unchecked: ["/Library/LaunchDaemons/com.vendor.plist"] }) }), none.asked)).toBe(unreadable);
  // A root-only file its manager has under its name (a VPN's daemon, say): told by that command; one naming house is not.
  const vendor = (command: string) => fakeSupervisor({ loaded: false }, undefined, "none", { "/Library/LaunchDaemons/com.vendor.plist": command });
  const vpn = vendor("/usr/local/bin/vpnd /usr/local/bin/vpnd");
  expect(await stopOver(serviceOver(vpn.supervisor, { services: services({ unchecked: ["/Library/LaunchDaemons/com.vendor.plist"] }) }), vpn.asked)).toBe("✓ Household stopped (pid 77)");
  const ours = vendor(`/bin/sh -c exec ${HOUSE} start`);
  expect(await stopOver(serviceOver(ours.supervisor, { services: services({ unchecked: ["/Library/LaunchDaemons/com.vendor.plist"] }) }), ours.asked)).toBe(unreadable);
  expect(await stopOver(serviceOver(none.supervisor, { services: services({ unclear: [`${HOME}/Library/LaunchAgents/runner.plist`] }) }), none.asked))
    .toBe(`whether a service runs Household (pid 77) can't be told (${HOME}/Library/LaunchAgents/runner.plist runs \`house\` some way Household doesn't read, so whether it runs this Household can't be told), and one would start it again: nothing was stopped. \`house service status\` says what runs`);
});

/** A stub command at `<dir>/<name>` running `body` (sh): the adapters' real commands over faked output. */
function stub(dir: string, name: string, body: string): string {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}
const NOT_LOADED = `print) echo 'Could not find service "dev.agents-household.house" in domain for user gui: 501' >&2; exit 113;;`;

test("GPT B1, through the real launchd adapter (stub launchctl and ps): a job of the user's above the Household as a wrapper refuses; a process only under launchd is clear; launchctl list or ps failing can't be told", async () => {
  const dir = tempDir();
  // Its own job not loaded; local.wrapper runs `sh -c "house start"`.
  const launchctl = (list: string) => stub(dir, `launchctl-${Math.random().toString(36).slice(2)}`, `[ "$2" = gui/501/local.wrapper ] && { printf '\\targuments = {\\n\\t\\t/bin/sh\\n\\t\\t-c\\n\\t\\thouse start\\n\\t}\\n'; exit 0; }\ncase "$1" in\n ${NOT_LOADED}\n list) ${list}; exit 0;;\nesac\nexit 1`);
  const ps = (table: string) => stub(dir, `ps-${Math.random().toString(36).slice(2)}`, `printf '${table}'`);
  const over = (list: string, table: string) => serviceOver(launchdSupervisor({ uid: 501, launchctl: launchctl(list), ps: ps(table) }));
  const wrapped = "printf 'PID\\tStatus\\tLabel\\n30\\t0\\tlocal.wrapper\\n-\\t0\\tcom.other\\n'";
  // 77's parent is 30, the wrapper shell launchd runs as local.wrapper.
  expect(await stopOver(over(wrapped, "    1     0\\n   30     1\\n   77    30\\n"))).toBe("Household (pid 77) runs under the launchd service local.wrapper, which starts it again when it exits: nothing was stopped. Stop it the way that service was set up");
  // Household's own label as the wrapper (a pid the service runs that isn't 77): its own service.
  expect(await stopOver(over("printf 'PID\\tStatus\\tLabel\\n30\\t0\\tdev.agents-household.house\\n'", "    1     0\\n   30     1\\n   77    30\\n"))).toStartWith("Household (pid 77) runs under a login service set up by hand");
  // Reparented to launchd, no job of the user's above it (onboarding's background start): stopped.
  expect(await stopOver(over(wrapped, "    1     0\\n   30     1\\n   77     1\\n"))).toBe("✓ Household stopped (pid 77)");
  // In a terminal window: only the terminal app's job above it, which restarts nothing.
  expect(await stopOver(over("printf 'PID\\tStatus\\tLabel\\n40\\t0\\tapplication.com.apple.Terminal.1.2\\n'", "    1     0\\n   40     1\\n   41    40\\n   77    41\\n"))).toBe("✓ Household stopped (pid 77)");
  expect(await stopOver(over("exit 1", "   77     1\\n"))).toBe("whether a service runs Household (pid 77) can't be told (launchctl list didn't answer), and one would start it again: nothing was stopped. Try again in a moment; `house service status` says what runs");
  const psFails = serviceOver(launchdSupervisor({ uid: 501, launchctl: launchctl(wrapped), ps: stub(dir, "ps-fails", "echo 'ps: no' >&2; exit 1") }));
  expect(await stopOver(psFails)).toBe("whether a service runs Household (pid 77) can't be told (ps didn't answer: ps: no), and one would start it again: nothing was stopped. Try again in a moment; `house service status` says what runs");
  expect(await stopOver(over(wrapped, "    1     0\\n"))).toStartWith("whether a service runs Household (pid 77) can't be told (pid 77 isn't in the process table (gone meanwhile))");
});

test("Opus B-M3, through the real launchd adapter: no gui domain (SSH, sudo -u: launchctl's exact words, exit 112) is no login agent, so clear; a system daemon of this state folder still refuses; any other print failure can't be told", async () => {
  const dir = tempDir();
  const noDomain = stub(dir, "launchctl", `case "$1" in\n print) echo 'Bad request.'; echo 'Could not find domain for user gui: 501'; exit 112;;\n list) printf 'PID\\tStatus\\tLabel\\n';;\nesac`);
  const ps = stub(dir, "ps", "printf '    1     0\\n   77     1\\n'");
  const supervisor = launchdSupervisor({ uid: 501, launchctl: noDomain, ps });
  expect(await supervisor.state()).toEqual({ loaded: false, noDomain: true, unknown: "launchctl print gui/501/dev.agents-household.house: Bad request.\nCould not find domain for user gui: 501" });
  expect(await stopOver(serviceOver(supervisor))).toBe("✓ Household stopped (pid 77)");
  expect(await stopOver(serviceOver(supervisor, { services: { user: [], system: [found("/Library/LaunchDaemons/local.household.plist")], unchecked: [], unclear: [] } })))
    .toStartWith("Household (pid 77) runs under the system service /Library/LaunchDaemons/local.household.plist");
  // Another uid's domain in the words, or another failure: no confirmed absence.
  const otherUid = stub(dir, "launchctl-other", `case "$1" in\n print) echo 'Could not find domain for user gui: 502'; exit 112;;\n list) printf 'PID\\tStatus\\tLabel\\n';;\nesac`);
  expect(await stopOver(serviceOver(launchdSupervisor({ uid: 501, launchctl: otherUid, ps })))).toStartWith("whether a service runs Household (pid 77) can't be told (launchctl print gui/501/dev.agents-household.house: Could not find domain for user gui: 502)");
});

test("GPT B1, through the real systemd adapter (stub systemctl, faked cgroups): a wrapper shell running house start as the unit's main process refuses; a cgroup that can't be read, or a unit whose command doesn't say, can't be told; a login session is clear", async () => {
  const dir = tempDir();
  const systemctl = stub(dir, "systemctl", [
    'case "$4" in',
    // Its own unit's state: not there.
    '  --property=LoadState*) printf "LoadState=not-found\\nActiveState=inactive\\nUnitFileState=\\nMainPID=0\\n"; exit 0 ;;',
    "esac",
    'case "$3" in',
    '  household.service) printf "MainPID=30\\nExecStart={ path=/bin/sh ; argv[]=/bin/sh -c house start; exit 0 ; }\\n" ;;',
    '  code-server.service) printf "MainPID=12\\nExecStart={ path=/usr/bin/code-server ; argv[]=/usr/bin/code-server ; }\\n" ;;',
    "esac",
  ].join("\n"));
  const over = (cgroup: string | undefined) => serviceOver(systemdSupervisor({ user: "a", systemctl, cgroup: () => cgroup }), { platform: "linux" });
  const user = "0::/user.slice/user-501.slice/user@501.service/app.slice";
  // The unit named as Household's own, its file not at its place: one set up by hand.
  expect(await stopOver(over(`${user}/household.service\n`))).toBe("Household (pid 77) runs under a login service set up by hand, which starts it again when it exits: nothing was stopped. Stop it the way that service was set up");
  expect(await stopOver(over(undefined))).toBe("whether a service runs Household (pid 77) can't be told (the cgroup of pid 77 can't be read), and one would start it again: nothing was stopped. Try again in a moment; `house service status` says what runs");
  expect(await stopOver(over(`${user}/code-server.service\n`))).toBe("whether a service runs Household (pid 77) can't be told (Household (pid 77) runs inside code-server.service, whose command doesn't say whether it starts Household again), and one would start it again: nothing was stopped. `house service status` says what runs");
  expect(await stopOver(over("0::/user.slice/user-501.slice/session-3.scope\n"))).toBe("✓ Household stopped (pid 77)");
  expect(await stopOver(over(`0::/user.slice/user-501.slice/user@501.service/app.slice/tmux-spawn-1.scope\n`))).toBe("✓ Household stopped (pid 77)");
});
