import { expect, test } from "bun:test";
import { existsSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { HOUSE_STOP_REASON } from "../../src/app/daemon";
import { serviceUnit, type ServiceView } from "../../src/core/login-service";
import { createLoginService } from "../../src/app/login-service";
import type { ServiceFiles, Supervising, Supervisor, SupervisorState } from "../../src/infra/service-supervisor";
import { HouseholdError } from "../../src/core/errors";
import { serveControl, UnknownOutcome } from "../../src/infra/control-socket";
import { instanceLockFile, lockHolder, pidState } from "../../src/infra/instance-lock";
import { resolvePaths } from "../../src/infra/paths";
import { checkedInstalledServices, type ServiceStop } from "../../src/infra/service-units";
import { BACKGROUND_MARK, daemonState, launchOf, startDetached, takeBackgroundMark } from "../../src/cli/background-daemon";
import { askLaunch, askToStop, probeSocket, serviceCheck, serviceRefusal, stopHousehold, type HouseStopRequest, type LaunchAnswer, type ServiceCheck, type SocketProbe, type StopAnswer, type StopCommandDeps } from "../../src/cli/stop";
import { tempDir } from "../helpers";

/*
 * `house stop` over a real daemon process (`house start` over a fake VM runtime, scratch folders, any free ports), its
 * real lock and control socket, started by Household's own background start (`startDetached`) or not; and over fakes
 * for what a real one can't show here: the login service's discovery finding a service, a daemon from before `house
 * stop`, an answer lost or not the stop's, a lock whose pid is another's now. Nothing runs launchctl or systemctl.
 */

const RUN_DAEMON = join(import.meta.dir, "..", "app", "run-daemon.ts");
const CONFIG = "daemon:\n  agentPort: 0 # any free port: never the real daemon's\n  webPort: 0\n";

/** `house start` (over a fake VM runtime) as a process of its own, in scratch folders, on any free ports: not marked. */
function daemonProcess(more: Record<string, string> = {}) {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const paths = resolvePaths(dirs);
  writeFileSync(paths.configFile, CONFIG);
  const proc = Bun.spawn(["bun", RUN_DAEMON], { env: { ...process.env, ...dirs, HOUSEHOLD_TELEGRAM_API: undefined, ...more }, stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then((parts) => parts.join(""));
  return { paths, proc, output };
}

/** The same, started the way onboarding starts Household (`startDetached`, which marks it); its pid from its lock once up. */
async function backgroundDaemon(more: Record<string, string> = {}) {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const paths = resolvePaths(dirs);
  writeFileSync(paths.configFile, CONFIG);
  startDetached({ execPath: process.execPath, argv: [process.execPath, RUN_DAEMON], env: { ...process.env, ...dirs, HOUSEHOLD_TELEGRAM_API: undefined, ...more }, stateDir: paths.stateDir });
  const deadline = Date.now() + 10_000;
  while ((await daemonState(paths.socket).catch(() => undefined)) !== "running") {
    if (Date.now() > deadline) throw new Error(`the daemon did not start: ${existsSync(join(paths.stateDir, "daemon.log")) ? readFileSync(join(paths.stateDir, "daemon.log"), "utf8") : ""}`);
    await Bun.sleep(20);
  }
  const pid = lockHolder(paths.stateDir)!.pid;
  /** Its exact pid only, if a check failed and it still runs. */
  const kill = () => { if (pidState(pid) === "alive" && lockHolder(paths.stateDir)?.pid === pid) process.kill(pid, "SIGTERM"); };
  return { paths, pid, kill };
}

async function running(socket: string, proc: Bun.Subprocess): Promise<void> {
  const deadline = Date.now() + 10_000;
  while ((await daemonState(socket).catch(() => undefined)) !== "running") {
    if (Date.now() > deadline || proc.exitCode !== null) throw new Error("the daemon did not start");
    await Bun.sleep(20);
  }
}

const VIEW: ServiceView = { kind: "missing", installed: false, outdated: false, problems: [], loaded: false, elsewhere: [], missing: [], manager: "launchd", file: "/Users/a/Library/LaunchAgents/dev.agents-household.house.plist" };
/** The discovery finding nothing for this state folder. */
const NO_SERVICE: ServiceCheck = { view: VIEW, user: [], system: [], unchecked: [], unclear: [], thisState: (dir) => dir === undefined };

/** `house stop`'s deps over the real lock and control socket of `paths`; the discovery finds nothing unless `services` says. */
function realDeps(paths: ReturnType<typeof resolvePaths>, extra: Partial<StopCommandDeps> = {}) {
  const said: string[] = [];
  const codes: number[] = [];
  const deps: StopCommandDeps = {
    paths: { configFile: resolve(paths.configFile), stateDir: resolve(paths.stateDir) },
    holder: () => lockHolder(paths.stateDir),
    alive: (pid) => pidState(pid) === "alive",
    probe: () => probeSocket(paths.socket),
    launch: () => askLaunch(paths.socket),
    services: async () => NO_SERVICE,
    ask: (request) => askToStop(paths.socket, request),
    say: (text) => said.push(text),
    exitCode: (code) => codes.push(code),
    ...extra,
  };
  return { deps, said, codes };
}
const words = (promise: Promise<unknown>) => promise.then(() => "done", (error: Error) => error.message);
const stopping = (pid: number) => `Household (pid ${pid}) is stopping: work under way is saved first (a sign-in renewal may take up to two minutes)…`;

test("a daemon Household started in the background itself (startDetached, as onboarding does): /launch says so with its lock's pid and start; house stop stops it gracefully, waits until it has exited and let go of its lock; then nothing is running", async () => {
  const daemon = await backgroundDaemon();
  try {
    const holder = lockHolder(daemon.paths.stateDir)!;
    expect(await askLaunch(daemon.paths.socket)).toEqual({ pid: daemon.pid, started: holder.started, launch: "background" });
    const { deps, said, codes } = realDeps(daemon.paths);
    await stopHousehold(deps);
    expect(said).toEqual([stopping(daemon.pid), `✓ Household stopped (pid ${daemon.pid})`]);
    expect(codes).toEqual([]);
    expect(pidState(daemon.pid)).not.toBe("alive");
    expect(existsSync(instanceLockFile(daemon.paths.stateDir))).toBe(false);
    expect(existsSync(daemon.paths.socket)).toBe(false);
    // The graceful stop, as SIGTERM's: its stop line and the end of its stop, in the log it was started with.
    const log = readFileSync(daemon.paths.eventLog, "utf8");
    expect(log).toContain("asked to stop (house stop): stopping");
    expect(log).toContain("stopping: the rest of the stop took");
    expect(log).toContain("\"message\":\"stopped\"");
    const again = realDeps(daemon.paths);
    await stopHousehold(again.deps);
    expect(again.said).toEqual(["Household is not running: nothing to stop"]);
    expect(again.codes).toEqual([]);
  } finally {
    daemon.kill();
  }
}, 30_000);

test("a daemon started any other way (not marked): house stop refuses before asking; sent the stop with house stop's reason anyway, the daemon refuses itself; it runs on", async () => {
  const daemon = daemonProcess();
  try {
    await running(daemon.paths.socket, daemon.proc);
    const pid = daemon.proc.pid;
    const holder = lockHolder(daemon.paths.stateDir)!;
    expect(await askLaunch(daemon.paths.socket)).toEqual({ pid, started: holder.started, launch: "other" });
    const asked: HouseStopRequest[] = [];
    const { deps } = realDeps(daemon.paths, { ask: async (request) => { asked.push(request); return "asked"; } });
    expect(await words(stopHousehold(deps))).toBe(`Household (pid ${pid}) wasn't started in the background by Household (a service, a script, some other way): nothing was stopped. Stop it the way it was started: \`house service status\` says whether its login service runs it (then \`house service remove\`)`);
    expect(asked).toEqual([]);
    // An older or another CLI sending it anyway: the daemon's own check.
    const request = { pid, started: holder.started, configFile: resolve(daemon.paths.configFile), stateDir: resolve(daemon.paths.stateDir), reason: HOUSE_STOP_REASON } as const;
    expect(await words(askToStop(daemon.paths.socket, request))).toBe("daemon: this Household wasn't started in the background by Household (a service, a script): house stop doesn't stop it; stop it the way it was started. Nothing was stopped");
    await Bun.sleep(200);
    expect(await daemonState(daemon.paths.socket)).toBe("running");
    expect(daemon.proc.exitCode).toBeNull();
  } finally {
    daemon.proc.kill(); // exact PID: only this test daemon
  }
}, 30_000);

test("a real background daemon that doesn't exit in time: said with what is still running, exit 1, and no command to signal its pid; it stops on its own after", async () => {
  // Its stop ends with a 3 s pause nothing interrupts (the gateway's stop): its lock is held until it is over.
  const daemon = await backgroundDaemon({ BLOCK_STOP_MS: "3000" });
  try {
    const { deps, said, codes } = realDeps(daemon.paths, { limitMs: 500 });
    await stopHousehold(deps);
    expect(said[0]).toBe(stopping(daemon.pid));
    expect(said.at(-1)).toMatch(new RegExp(`^! Household \\(pid ${daemon.pid}\\) is still running \\d+ s after it was asked to stop: its lock still names it\\. That is past its own two-minute stop bound, so something holds it up: \`house logs --problems\` says what it was doing$`));
    expect(codes).toEqual([1]);
    const deadline = Date.now() + 10_000;
    while (existsSync(instanceLockFile(daemon.paths.stateDir)) && Date.now() < deadline) await Bun.sleep(50);
    expect(existsSync(instanceLockFile(daemon.paths.stateDir))).toBe(false);
  } finally {
    daemon.kill();
  }
}, 30_000);

test("the mark is bound to the one spawn (descriptor 3): a real launcher -> child -> grandchild, each by Bun's default inheritance: only the child startDetached spawned is background; a marked start in a terminal is a terminal one; a daemon the marked child starts is not background", async () => {
  const dir = tempDir();
  const out = join(dir, "launches");
  writeFileSync(out, "");
  const probe = join(import.meta.dir, "launch-probe.ts");
  const read = async (lines: number) => {
    const deadline = Date.now() + 10_000;
    while (readFileSync(out, "utf8").trim().split("\n").filter(Boolean).length < lines && Date.now() < deadline) await Bun.sleep(20);
    return readFileSync(out, "utf8").trim().split("\n").sort();
  };
  startDetached({ execPath: process.execPath, argv: [process.execPath, probe], env: { ...process.env, PROBE_OUT: out }, stateDir: join(dir, "a") });
  expect(await read(2)).toEqual(["child: background", "grandchild: other"]);
  writeFileSync(out, "");
  startDetached({ execPath: process.execPath, argv: [process.execPath, probe], env: { ...process.env, PROBE_OUT: out, PROBE_TERMINAL: "1" }, stateDir: join(dir, "b") });
  expect(await read(2)).toEqual(["child: terminal", "grandchild: other"]);
  // Not spawned by startDetached at all, a descriptor 3 left as it comes: not background.
  writeFileSync(out, "");
  await Bun.spawn([process.execPath, probe], { env: { ...process.env, PROBE_OUT: out } }).exited;
  expect(await read(2)).toEqual(["child: other", "grandchild: other"]);

  // GPT's reproduction: a daemon the marked child starts, inheriting all it can, reports `other` on /launch.
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const paths = resolvePaths(dirs);
  writeFileSync(paths.configFile, CONFIG);
  writeFileSync(out, "");
  startDetached({ execPath: process.execPath, argv: [process.execPath, probe], env: { ...process.env, ...dirs, HOUSEHOLD_TELEGRAM_API: undefined, PROBE_OUT: out, PROBE_DAEMON: "1" }, stateDir: join(dir, "c") });
  let pid: number | undefined;
  try {
    const deadline = Date.now() + 10_000;
    while ((await daemonState(paths.socket).catch(() => undefined)) !== "running" && Date.now() < deadline) await Bun.sleep(20);
    pid = lockHolder(paths.stateDir)?.pid;
    expect(await askLaunch(paths.socket)).toMatchObject({ pid, launch: "other" });
    const { deps } = realDeps(paths);
    expect(await words(stopHousehold(deps))).toStartWith(`Household (pid ${pid}) wasn't started in the background by Household`);
  } finally {
    if (pid !== undefined && lockHolder(paths.stateDir)?.pid === pid) process.kill(pid, "SIGTERM"); // its exact pid only
  }
}, 40_000);

test("takeBackgroundMark: only a regular file holding exactly the mark, read once and closed; a terminal wins over it", () => {
  const dir = tempDir();
  const file = (text: string) => { const path = join(dir, `m${Math.random()}`); writeFileSync(path, text); return openSync(path, "r"); };
  const marked = file(BACKGROUND_MARK);
  expect(takeBackgroundMark(marked)).toBe(true);
  expect(() => fstatSync(marked)).toThrow(); // closed: nothing started after inherits it
  expect(takeBackgroundMark(file("household-background-start"))).toBe(false);
  expect(takeBackgroundMark(file(`${BACKGROUND_MARK}more`))).toBe(false);
  expect(takeBackgroundMark(1_000_000)).toBe(false); // not open (never a number this process may be using: it would be closed)
  expect([launchOf(true, true), launchOf(false, true), launchOf(true, false), launchOf(false, false)]).toEqual(["terminal", "background", "terminal", "other"]);
});

test("nothing running: said, exit 0, nothing asked; a command holding the state folder is no Household (its holder's words); something answering without the lock, or an unclear socket, is not taken for nothing", async () => {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  const asked: HouseStopRequest[] = [];
  const none = realDeps(paths, { ask: async (request) => { asked.push(request); return "asked"; } });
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

/** A lock, processes, `/launch`, the discovery and `/stop`, each a test's; the clock moves only when it waits. */
function fakeWorld(options: {
  ask?: (request: HouseStopRequest, count: number) => Promise<StopAnswer>;
  launch?: () => Promise<LaunchAnswer>;
  services?: () => Promise<ServiceCheck>;
  stops?: boolean;
  /** It stops only from this ask on (a first request lost on its way). */
  stopsAt?: number;
  lingers?: boolean;
  restartedAs?: number;
  /** After the ask, the lock names this pid and start (the same pid, reused by another daemon). */
  replacedBy?: { pid: number; started: string };
  /** What happens during the wait before a retry. */
  meanwhile?: (world: { setHolder(holder: { pid: number; holder: string; started: string } | undefined): void }) => void;
} = {}) {
  const started = "2026-12-30T10:00:00.000Z";
  let holder: { pid: number; holder: string; started: string } | undefined = { pid: 77, holder: "daemon", started };
  const living = new Set([77]);
  const said: string[] = [];
  const codes: number[] = [];
  const asked: HouseStopRequest[] = [];
  let launches = 0, checks = 0;
  let clock = 0;
  const deps: StopCommandDeps = {
    paths: { configFile: "/c/household.yaml", stateDir: "/s" },
    holder: () => holder, alive: (pid) => living.has(pid), probe: async () => "answers",
    launch: async () => { launches++; return options.launch ? options.launch() : { pid: 77, started, launch: "background" }; },
    services: async () => { checks++; return options.services ? options.services() : NO_SERVICE; },
    ask: async (request) => {
      asked.push(request);
      // It stops (unless told not to) whatever its answer says: an answer cut off may follow a stop begun.
      if (options.stops !== false && asked.length >= (options.stopsAt ?? 1)) {
        if (!options.lingers) living.delete(77);
        holder = undefined;
        if (options.restartedAs) { living.add(options.restartedAs); holder = { pid: options.restartedAs, holder: "daemon", started: "later" }; }
        if (options.replacedBy) { living.add(options.replacedBy.pid); holder = { ...options.replacedBy, holder: "daemon" }; }
      }
      return options.ask ? options.ask(request, asked.length) : "asked";
    },
    say: (text) => said.push(text), exitCode: (code) => codes.push(code),
    wait: async (ms) => { if (ms === 2_000) options.meanwhile?.({ setHolder: (next) => { holder = next; } }); clock += ms; }, now: () => clock,
  };
  return { deps, said, codes, asked, started, counts: () => ({ launches, checks }) };
}
const STOPPING = stopping(77);

test("the stop is asked for the very Household that holds the lock, with house stop's reason: its pid, its lock's start, this command's folders; a refusal is its words, and nothing is waited for", async () => {
  const w = fakeWorld();
  await stopHousehold(w.deps);
  expect(w.asked).toEqual([{ pid: 77, started: w.started, configFile: "/c/household.yaml", stateDir: "/s", reason: "house-stop" }]);
  expect(w.said).toEqual([STOPPING, "✓ Household stopped (pid 77)"]);
  const refused = fakeWorld({ stops: false, ask: async () => { throw new HouseholdError("daemon: a different Household is running (pid 88) than the one confirmed (pid 77): nothing was stopped"); } });
  expect(await words(stopHousehold(refused.deps))).toBe("daemon: a different Household is running (pid 88) than the one confirmed (pid 77): nothing was stopped");
  expect(refused.said).toEqual([]);
});

test("refused before anything is asked: a Household in a terminal (Ctrl-C there), one started some other way, one whose /launch is another's than the lock's, one from before house stop, nothing answering", async () => {
  const cases: [LaunchAnswer, string][] = [
    [{ pid: 77, started: "2026-12-30T10:00:00.000Z", launch: "terminal" }, "Household (pid 77) runs in a terminal: nothing was stopped. Stop it with Ctrl-C where it runs"],
    [{ pid: 77, started: "2026-12-30T10:00:00.000Z", launch: "other" }, "Household (pid 77) wasn't started in the background by Household (a service, a script, some other way): nothing was stopped. Stop it the way it was started: `house service status` says whether its login service runs it (then `house service remove`)"],
    [{ pid: 78, started: "2026-12-30T10:00:00.000Z", launch: "background" }, "the Household answering on the control socket (pid 78) isn't the one holding this state folder's lock (pid 77), as far as it can tell: nothing was stopped. `house status` says what runs"],
    [{ pid: 77, started: "2026-12-30T11:00:00.000Z", launch: "background" }, "the Household answering on the control socket (pid 77) isn't the one holding this state folder's lock (pid 77), as far as it can tell: nothing was stopped. `house status` says what runs"],
    [{ pid: 77, launch: "background" }, "the Household answering on the control socket (pid 77) isn't the one holding this state folder's lock (pid 77), as far as it can tell: nothing was stopped. `house status` says what runs"],
    ["unsupported", "this Household is from a release before house stop, which doesn't say how it was started: nothing was stopped. Stop it the way it was started: Ctrl-C where it runs in a terminal, or, for one setup started in the background, SIGTERM to its process (the same graceful stop)"],
    ["absent", "this state folder's lock names pid 77, but nothing answers on its control socket, so nothing was asked to stop: Household may still be starting (try again in a moment), or the lock is left from a process gone since. `house status` says whether one runs"],
  ];
  for (const [launch, refusal] of cases) {
    const w = fakeWorld({ stops: false, launch: async () => launch });
    const said = await words(stopHousehold(w.deps));
    expect(said).toBe(refusal);
    expect(said).not.toContain("kill");
    expect(w.asked).toEqual([]);
  }
});

test("a service the login service's discovery finds for this state folder refuses before anything is asked, saying how to stop it; services of other state folders, and unreadable files elsewhere, don't; a job running the process, or a file at the service's own place that can't be read, does", async () => {
  const OWN = VIEW.file!;
  const found = (file: string, more: Partial<ServiceStop> = {}): ServiceStop => ({ file, manager: "launchd", program: "/Users/a/.household/bin/house", set: true, timeoutS: 150, restartsAlways: true, ...more });
  const check = (more: Partial<Extract<ServiceCheck, { view: ServiceView }>>, view: Partial<ServiceView> = {}): ServiceCheck => ({ ...NO_SERVICE, ...more, view: { ...VIEW, ...view } } as ServiceCheck);
  const ownService = (loaded: boolean) => `Household's login service is set up for this Household (${OWN}${loaded ? "" : ", turned off for now"}) and may start it again once this one (pid 77) stops: nothing was stopped. Turn it off with \`house service remove\`, then run \`house stop\` again`;
  const cases: [ServiceCheck, string | undefined][] = [
    [NO_SERVICE, undefined],
    [check({}, { household: { pid: 77, runs: "service" } }), "Household (pid 77) runs under its login service: nothing was stopped. `house service remove` stops it and keeps it from starting again; `house service restart` restarts it"],
    // GPT 2: a loaded job running this very process, its file gone: positive evidence. A system file elsewhere isn't.
    [check({}, { elsewhere: ["the launchd service local.runner"] }), "Household (pid 77) runs under the launchd service local.runner, which may start it again: nothing was stopped. Stop it the way that service was set up"],
    [check({}, { elsewhere: ["the system service /Library/LaunchDaemons/other.plist"] }), undefined],
    // Its own file, by its decoded state folder (a binary plist status reads as foreign, too), on or off.
    [check({ user: [found(OWN)] }, { kind: "ours", installed: true, loaded: true }), ownService(true)],
    [check({ user: [found(OWN)] }, { kind: "ours", installed: true, loaded: false }), ownService(false)],
    [check({ user: [found(OWN)] }, { kind: "foreign" }), `a service set up by hand at ${OWN} runs Household for this state folder and may start it again: nothing was stopped. Stop it the way it was set up, then run \`house stop\` again`],
    // GPT 3: Household's login service for another state folder doesn't block this one.
    [check({ user: [found(OWN, { stateDir: "/srv/state-b" })] }, { kind: "ours", installed: true, loaded: true, mismatch: "runs another Household" }), undefined],
    // At its own place, a file that can't be read: said so.
    [check({}, { kind: "unreadable" }), `the file at the login service's place (${OWN}) couldn't be read, so whether it starts this Household can't be told: nothing was stopped. \`house service status\` says what is there; make it readable or move it away, then run \`house stop\` again`],
    [check({ unchecked: [OWN] }, { kind: "foreign" }), `the file at the login service's place (${OWN}) couldn't be read, so whether it starts this Household can't be told: nothing was stopped. \`house service status\` says what is there; make it readable or move it away, then run \`house stop\` again`],
    [check({}, { kind: "ours", installed: true }), `Household's login service file (${OWN}) has a command Household doesn't read, so which Household it starts can't be told: nothing was stopped. \`house service status\` says what is there`],
    // Another program's file at its place (it runs no `house`) is no service of Household's; unreadable files elsewhere don't block.
    [check({}, { kind: "foreign" }), undefined],
    [check({ unchecked: ["/Library/LaunchDaemons/com.vendor.vpnd.plist"] }), undefined],
    [check({}, { strangerJob: true }), `a job is loaded under Household's name without Household's file at ${OWN}, so what it starts can't be told: nothing was stopped. Stop Household the way it was started`],
    [check({}, { uncertain: "launchctl timed out" }), "whether a service runs Household (pid 77) can't be told (its manager didn't answer clearly: launchctl timed out): nothing was stopped. Try again in a moment; `house service status` says what runs"],
    [check({ system: [found("/Library/LaunchDaemons/local.household.plist")] }), "the system service /Library/LaunchDaemons/local.household.plist runs Household for this state folder, and may start it again: nothing was stopped. Stop Household the way it was started"],
    [check({ user: [found("/Users/a/Library/LaunchAgents/local.mine.plist")] }), "the service /Users/a/Library/LaunchAgents/local.mine.plist runs Household for this state folder, and may start it again: nothing was stopped. Stop Household the way it was started"],
    [check({ system: [found("/Library/LaunchDaemons/other.plist", { stateDir: "/srv/other" })] }), undefined],
    [check({ unclear: ["/Users/a/Library/LaunchAgents/runner.plist"] }), "/Users/a/Library/LaunchAgents/runner.plist runs `house` some way Household doesn't read, so whether it starts this Household can't be told: nothing was stopped. Stop Household the way it was started"],
    [{ unknown: "Household can't tell your home folder from the user database, so it can't look for a service of this Household" }, "Household can't tell your home folder from the user database, so it can't look for a service of this Household: nothing was stopped"],
  ];
  for (const [found, refusal] of cases) {
    expect(serviceRefusal(77, found)).toBe(refusal as string);
    const w = fakeWorld({ services: async () => found });
    if (refusal === undefined) {
      await stopHousehold(w.deps);
      expect(w.said.at(-1)).toBe("✓ Household stopped (pid 77)");
    } else {
      expect(await words(stopHousehold(w.deps))).toBe(refusal);
      expect(w.asked).toEqual([]);
    }
  }
});

test("serviceCheck: the login service's status and scans, for this state folder (the default one when a service names none); no home known can't be told", async () => {
  const stateDir = join(tempDir(), "state");
  const deps = (home: string | undefined) => ({
    home: async () => home, status: async () => VIEW,
    installed: async () => ({ found: [], unchecked: ["/u/big.plist"], unclear: ["/u/x.plist"] }), system: async () => ({ found: [], unchecked: [], unclear: [] }),
  });
  expect(await serviceCheck(stateDir, deps(undefined))).toEqual({ unknown: "Household can't tell your home folder from the user database, so it can't look for a service of this Household" });
  const check = await serviceCheck(stateDir, deps("/Users/a"));
  if ("unknown" in check) throw new Error("unexpected");
  expect([check.unclear, check.thisState(stateDir), check.thisState(undefined), check.thisState("/elsewhere")]).toEqual([["/u/x.plist"], true, false, false]);
  const home = tempDir();
  const byDefault = await serviceCheck(join(home, ".local", "state", "household"), deps(home));
  if ("unknown" in byDefault) throw new Error("unexpected");
  expect(byDefault.thisState(undefined)).toBe(true);
});

test("GPT R6: a lost answer is asked again only once the holder, its mark and the discovery are checked afresh: a service found meanwhile, or another holder, is said (it may be stopping) and not asked again; a socket gone means it is stopping; still clear, asked again", async () => {
  const lost = new UnknownOutcome("no answer within 10 s");
  let found: ServiceCheck = NO_SERVICE;
  const service = fakeWorld({ stops: false, ask: async () => { throw lost; }, services: async () => found, meanwhile: () => { found = { ...NO_SERVICE, user: [{ file: VIEW.file!, manager: "launchd", program: "/Users/a/.household/bin/house", set: true, restartsAlways: true }], view: { ...VIEW, kind: "ours", installed: true, loaded: true } }; } });
  expect(await words(stopHousehold(service.deps))).toBe("the first stop request may have reached Household (pid 77), so it may be exiting: Household's login service is set up for this Household (/Users/a/Library/LaunchAgents/dev.agents-household.house.plist) and may start it again once this one (pid 77) stops: no second request was sent. Turn it off with `house service remove`, then run `house stop` again");
  expect(service.asked).toHaveLength(1);
  expect(service.counts()).toEqual({ launches: 2, checks: 2 });

  const replaced = fakeWorld({ stops: false, ask: async () => { throw lost; }, meanwhile: ({ setHolder }) => setHolder({ pid: 91, holder: "daemon", started: "later" }) });
  expect(await words(stopHousehold(replaced.deps))).toBe("the first stop request may have reached Household (pid 77), so it may be exiting: the Household holding this state folder's lock changed meanwhile (pid 91 now): no second request was sent. `house status` says what runs");
  expect(replaced.asked).toHaveLength(1);

  let up = true;
  const closing = fakeWorld({ ask: async () => { throw lost; }, launch: async () => (up ? { pid: 77, started: "2026-12-30T10:00:00.000Z", launch: "background" } : "absent"), meanwhile: () => { up = false; } });
  await stopHousehold(closing.deps);
  expect(closing.asked).toHaveLength(1);
  expect(closing.said).toEqual(["Household (pid 77) didn't answer clearly: the stop is unconfirmed until it is seen to exit", "Waiting to see whether Household (pid 77) exits…", "✓ Household stopped (pid 77)"]);

  const took = fakeWorld({ stopsAt: 2, ask: async (_, count) => { if (count === 1) throw lost; return "asked"; } });
  await stopHousehold(took.deps);
  expect(took.asked).toHaveLength(2);
  expect(took.counts()).toEqual({ launches: 2, checks: 2 });
  expect(took.said.at(-1)).toBe("✓ Household stopped (pid 77)");

  const refusal = new HouseholdError("daemon: a different Household is running (pid 88) than the one confirmed (pid 77): nothing was stopped");
  const refused = fakeWorld({ stops: false, ask: async (_, count) => { throw count === 1 ? lost : refusal; } });
  expect(await words(stopHousehold(refused.deps))).toBe(`the first stop request may have reached Household (pid 77), so it may be exiting; the second request was refused: ${refusal.message}`);
});

test("GPT R7: an answer to /stop that isn't the stop's (stopping: true) is no confirmation: unconfirmed, and at the bound no kill advice; nor after a real one", async () => {
  const dir = tempDir();
  const socket = join(dir, "household.sock");
  const request = { pid: 77, started: "s", configFile: "/c", stateDir: "/s", reason: HOUSE_STOP_REASON } as const;
  const liar = await serveControl(socket, { "/stop": async () => ({ stopping: false }) });
  try { expect(await words(askToStop(socket, request))).toBe(new UnknownOutcome("its answer is not the stop's").message); } finally { await liar.stop(); }
  const honest = await serveControl(socket, { "/stop": async () => ({ stopping: true }) });
  try { expect(await askToStop(socket, request)).toBe("asked"); } finally { await honest.stop(); }

  const unconfirmed = fakeWorld({ stops: false, ask: async () => { throw new UnknownOutcome("its answer is not the stop's"); } });
  await stopHousehold(unconfirmed.deps);
  expect(unconfirmed.said.at(-1)).toBe("! Household (pid 77) is still running 150 s after the stop request whose answer was lost: its lock still names it. Whether that process is still Household can't be told from here: `house status` says whether one answers");
  expect(unconfirmed.said.join("\n")).not.toContain("kill");
  const stuck = fakeWorld({ stops: false });
  await stopHousehold(stuck.deps);
  expect(stuck.said.at(-1)).toBe("! Household (pid 77) is still running 150 s after it was asked to stop: its lock still names it. That is past its own two-minute stop bound, so something holds it up: `house logs --problems` says what it was doing");
  expect(stuck.said.join("\n")).not.toContain("kill");
});

test("a stop that doesn't come in time is said once its bound is over, with progress meanwhile; a lock let go with the pid still there is no exit; another Household after it, by pid or by start, is said, exit 1", async () => {
  const stuck = fakeWorld({ stops: false });
  await stopHousehold(stuck.deps);
  expect(stuck.said.filter((line) => line.startsWith("Household is stopping ("))).toHaveLength(9); // every 15 s of 150 s
  expect(stuck.codes).toEqual([1]);
  const lingering = fakeWorld({ lingers: true });
  await stopHousehold(lingering.deps);
  expect(lingering.said.at(-1)).toBe("! Household (pid 77) is still running 150 s after it was asked to stop: it let go of its lock, but a process with its pid is still there. That is past its own two-minute stop bound, so something holds it up: `house logs --problems` says what it was doing");
  expect(lingering.codes).toEqual([1]);
  const replaced = fakeWorld({ restartedAs: 91 });
  await stopHousehold(replaced.deps);
  expect(replaced.said.at(-1)).toBe("! Household (pid 77) stopped, but another Household runs now (pid 91): `house status` says what runs");
  expect(replaced.codes).toEqual([1]);
  // The same pid with another start is another Household: the one asked has exited.
  const reused = fakeWorld({ replacedBy: { pid: 77, started: "2026-12-30T10:05:00.000Z" } });
  await stopHousehold(reused.deps);
  expect(reused.said).toEqual([STOPPING, "! Household (pid 77) stopped, but another Household runs now (pid 77): `house status` says what runs"]);
  expect(reused.codes).toEqual([1]);
});

test("an older daemon's control socket: no /launch is a release before house stop; an answer to /launch that isn't one is unclear; no socket is absent", async () => {
  const dir = tempDir();
  const socket = join(dir, "household.sock");
  expect(await askLaunch(socket)).toBe("absent");
  const old = await serveControl(socket, { "/status": async () => ({ state: "running" }), "/stop": async () => ({ stopping: true }) });
  try { expect(await askLaunch(socket)).toBe("unsupported"); } finally { await old.stop(); }
  const odd = await serveControl(socket, { "/launch": async () => ({ pid: "77", launch: "background" }) });
  try { expect(await words(askLaunch(socket))).toBe(new UnknownOutcome("its answer to /launch is not one Household gives").message); } finally { await odd.stop(); }
});

test("GPT 4: a lock that goes away before anything is asked: not running only once the socket is surely silent and the pid gone; a Household still answering, a pid still there, or an unclear socket is no proof, and nothing is sent", async () => {
  const cases: [SocketProbe, boolean, string | undefined][] = [
    ["absent", false, undefined],
    ["answers", false, "Household (pid 77) let go of its lock meanwhile, but a Household still answers on its control socket: nothing was asked. `house status` says what runs"],
    ["absent", true, "Household (pid 77) let go of its lock meanwhile, but a process with its pid is still there (it may be exiting): nothing was asked. `house status` says what runs"],
    [{ unclear: "it answered 500" }, false, "Household (pid 77) let go of its lock meanwhile, but its control socket didn't answer clearly (it answered 500): nothing was asked. `house status` says what runs"],
  ];
  for (const [probe, alive, refusal] of cases) {
    const w = fakeWorld();
    let reads = 0;
    const holder = w.deps.holder;
    const asked: HouseStopRequest[] = [];
    const deps: StopCommandDeps = { ...w.deps, holder: () => (++reads === 1 ? holder() : undefined), probe: async () => probe, alive: () => alive, ask: async (request) => { asked.push(request); return "asked"; } };
    if (refusal === undefined) {
      await stopHousehold(deps);
      expect(w.said).toEqual(["Household is not running: nothing to stop"]);
    } else expect(await words(stopHousehold(deps))).toBe(refusal);
    expect(asked).toEqual([]);
  }
});

/** The real login service (its status, unchanged) over a fake supervisor and files: nothing runs launchctl or systemctl. */
function loginServiceOver(options: { file?: string; owner?: Supervising; state?: SupervisorState }) {
  const home = "/Users/a";
  const supervisor: Supervisor = {
    manager: "launchd", unusable: async () => undefined, state: async () => options.state ?? { loaded: false }, supervisorOf: async () => options.owner, linger: async () => undefined,
    load: async () => {}, stop: async () => {}, restart: async () => {}, unload: async () => {}, reread: async () => {},
  };
  const files: ServiceFiles = { read: () => options.file, present: () => options.file !== undefined, write: () => {}, remove: () => false, stage: () => ({ commit: () => {}, discard: () => {} }) };
  return createLoginService({
    platform: "darwin", home, paths: { configFile: `${home}/.config/household/household.yaml`, stateDir: `${home}/.local/state/household` }, house: `${home}/.household/bin/house`,
    supervisor, files, services: async () => ({ user: [], system: [], unchecked: [], unclear: [] }),
    holder: () => ({ pid: 77, holder: "daemon", started: "2026-12-30T10:00:00.000Z" }), alive: () => true, onPath: () => true,
  });
}

test("GPT 2, 3 through the real login service's status and the real scan of the user's service folder: a loaded job running the process with no file refuses; Household's own plist at its place, binary (status reads it as foreign) and decoded by the scan, refuses for this state folder and doesn't for another", async () => {
  const home = "/Users/a";
  const stateDir = `${home}/.local/state/household`;
  const checkWith = async (service: ReturnType<typeof loginServiceOver>, scanHome: string, toXml?: (file: string, bytes: Uint8Array) => Promise<string | undefined>) => serviceCheck(stateDir, {
    home: async () => home, status: () => service.status(),
    installed: () => checkedInstalledServices(scanHome, "darwin", toXml), system: async () => ({ found: [], unchecked: [], unclear: [] }),
  });
  const empty = tempDir();
  const running = await checkWith(loginServiceOver({ owner: { name: "local.runner", scope: "user" } }), empty);
  expect(serviceRefusal(77, running)).toBe("Household (pid 77) runs under the launchd service local.runner, which may start it again: nothing was stopped. Stop it the way that service was set up");

  // A binary plist at the service's own place: the scan decodes it (a converter standing in for plutil).
  const binary = (forState?: string) => {
    const scan = tempDir();
    const agents = join(scan, "Library", "LaunchAgents");
    mkdirSync(agents, { recursive: true });
    const xml = serviceUnit({ manager: "launchd", home, house: `${home}/.household/bin/house`, ...(forState ? { stateDir: forState } : {}) }).text;
    writeFileSync(join(agents, "dev.agents-household.house.plist"), "bplist00 (binary)");
    return { scan, toXml: async () => xml };
  };
  // status() sees the user database's home; the scan, the test's folder: the file named the same in both.
  const own = binary();
  const sameFolder = await checkWith(loginServiceOver({ file: "bplist00 (binary)" }), own.scan, own.toXml);
  if ("unknown" in sameFolder) throw new Error("unexpected");
  sameFolder.view.file = sameFolder.user[0]?.file;
  expect(sameFolder.view.kind).toBe("foreign");
  expect(serviceRefusal(77, sameFolder)).toBe(`a service set up by hand at ${sameFolder.user[0]!.file} runs Household for this state folder and may start it again: nothing was stopped. Stop it the way it was set up, then run \`house stop\` again`);
  const other = binary("/srv/state-b");
  const otherFolder = await checkWith(loginServiceOver({ file: "bplist00 (binary)" }), other.scan, other.toXml);
  if ("unknown" in otherFolder) throw new Error("unexpected");
  otherFolder.view.file = otherFolder.user[0]?.file;
  expect(serviceRefusal(77, otherFolder)).toBeUndefined();
  // GPT 3, as text: Household's own file for state B (status: ours, a mismatch) doesn't block stopping this Household.
  const textB = serviceUnit({ manager: "launchd", home, house: `${home}/.household/bin/house`, stateDir: "/srv/state-b" }).text;
  const scan = tempDir();
  mkdirSync(join(scan, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(join(scan, "Library", "LaunchAgents", "dev.agents-household.house.plist"), textB);
  const forB = await checkWith(loginServiceOver({ file: textB }), scan);
  if ("unknown" in forB) throw new Error("unexpected");
  expect([forB.view.kind, forB.view.mismatch !== undefined]).toEqual(["ours", true]);
  forB.view.file = forB.user[0]?.file;
  expect(serviceRefusal(77, forB)).toBeUndefined();
});
