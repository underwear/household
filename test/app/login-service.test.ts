import { expect, test } from "bun:test";
import { createLoginService, TakeOverNeeded, type LoginServiceDeps, type ServiceChange } from "../../src/app/login-service";
import { serviceUnit, SERVICE_LABEL } from "../../src/core/login-service";
import type { Running, ServiceFiles, Supervising, Supervisor, SupervisorState } from "../../src/infra/service-supervisor";
import type { ServiceStop } from "../../src/infra/service-units";

/*
 * The login service's every decision and transition over a fake supervisor, in-memory files and a fake instance lock:
 * nothing runs launchctl or systemctl, nothing touches a home, nothing is signalled. Both reviews' probes are here as
 * regression tests (named by their finding).
 */

const HOME = "/Users/someone";
const HOUSE = `${HOME}/.household/bin/house`;
const PLIST = `${HOME}/Library/LaunchAgents/${SERVICE_LABEL}.plist`;
const UNIT = `${HOME}/.config/systemd/user/household.service`;
const CURRENT = serviceUnit({ manager: "launchd", home: HOME, house: HOUSE }).text;
const CURRENT_UNIT = serviceUnit({ manager: "systemd", home: HOME, house: HOUSE }).text;
const OLDER = CURRENT.replace("(template 1)", "(template 0)");
const BY_HAND = CURRENT.replace(/<!--[^\n]*\n/, "");
const paths = { configFile: `${HOME}/.config/household/household.yaml`, stateDir: `${HOME}/.local/state/household` };

interface Machine {
  platform?: string;
  files?: Record<string, string>;
  /** Files there that can't be read as one (a link, not a regular file). */
  unreadable?: string[];
  state?: SupervisorState;
  holder?: { pid: number; holder: string };
  services?: { user?: ServiceStop[]; system?: ServiceStop[]; unchecked?: string[] };
  owner?: Supervising;
  linger?: boolean;
  unusable?: string;
  tools?: string[];
  /** What a detached step exits with (0: done). */
  exits?: number;
  self?: number;
}

/** A machine: its files, its supervisor (what it was asked, in order), its lock; and the work deferred past answers. */
function machine(options: Machine = {}) {
  const files = new Map(Object.entries(options.files ?? {}));
  const asked: string[] = [];
  const state: SupervisorState = { loaded: false, ...options.state };
  let holder = options.holder ? { ...options.holder, started: "2026-12-29T10:00:00.000Z" } : undefined;
  const exits = (): Running => ({ exited: Promise.resolve(options.exits ?? 0) });
  const which = (file: string) => (files.get(file) === CURRENT || files.get(file) === CURRENT_UNIT ? "current" : "other");
  const supervisor: Supervisor = {
    manager: options.platform === "linux" ? "systemd" : "launchd",
    unusable: async () => options.unusable,
    state: async () => ({ ...state }),
    load: async (file) => { asked.push(`load (${which(file)})`); state.loaded = true; if (options.platform === "linux") { state.enabled = true; state.active = true; } },
    restart: async () => { asked.push("restart"); return exits(); },
    reload: async (file, pid) => { asked.push(`reload (${which(file)}) stopping ${pid ?? "none"}`); return exits(); },
    forget: async (removeFile) => { asked.push("forget"); removeFile(); },
    unload: async (pid) => { asked.push(`unload stopping ${pid ?? "none"}`); state.loaded = false; if ((options.exits ?? 0) === 0 && holder?.pid === pid) holder = undefined; return exits(); },
    supervisorOf: async () => options.owner,
    linger: async () => options.linger,
  };
  const io: ServiceFiles = {
    read: (file) => (options.unreadable?.includes(file) ? undefined : files.get(file)),
    present: (file) => files.has(file) || (options.unreadable?.includes(file) ?? false),
    linked: (file) => options.unreadable?.includes(file) ?? false,
    write: (file, text) => { asked.push("write"); files.set(file, text); },
    remove: (file) => { asked.push("rm"); files.delete(file); },
  };
  const stops: number[] = [];
  const deps: LoginServiceDeps = {
    platform: options.platform ?? "darwin", home: HOME, paths, house: HOUSE, supervisor, files: io,
    services: async () => ({ user: options.services?.user ?? [], system: options.services?.system ?? [], unchecked: options.services?.unchecked ?? [] }),
    holder: () => holder, onPath: (tool) => (options.tools ?? ["python3", "openssl"]).includes(tool),
    ...(options.self === undefined ? {} : { self: { pid: options.self, stop: () => { stops.push(options.self!); asked.push("self stop"); } } }),
  };
  return { deps, files, asked, state, stops, service: createLoginService(deps), setHolder: (next: typeof holder) => { holder = next; } };
}
/** Runs a change's deferred work, as the answer going out does, and lets it finish. */
const answered = async (change: ServiceChange) => { change.after?.(); await Bun.sleep(5); };
const words = (promise: Promise<unknown>) => promise.then(() => "done", (error: Error) => error.message);

test("status, off: where its file would go, nothing loaded, no warnings", async () => {
  const view = await machine().service.status();
  expect(view).toMatchObject({ manager: "launchd", file: PLIST, kind: "missing", installed: false, loaded: false, elsewhere: [], missing: [], problems: [] });
  expect(view.commands?.stop).toBe(`launchctl bootout gui/$(id -u)/${SERVICE_LABEL}`);
});

test("install with nothing running writes and loads; again, nothing; the same while the service runs it, nothing", async () => {
  const m = machine();
  expect(await m.service.install()).toMatchObject({ done: "installed", next: "start" });
  expect(m.asked).toEqual(["write", "load (current)"]);
  m.asked.length = 0;
  expect(await m.service.install()).toMatchObject({ done: "already" });
  expect(m.asked).toEqual([]);
  const running = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  expect(await running.service.install()).toMatchObject({ done: "already", words: ["already on: Household runs under its login service"] });
  expect(running.asked).toEqual([]);
});

test("its own older file is rewritten and reloaded, the running Household stopped first by the reload", async () => {
  const m = machine({ files: { [PLIST]: OLDER }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  expect(await m.service.status()).toMatchObject({ kind: "ours", outdated: true, household: { pid: 41, runs: "service" } });
  expect(await m.service.install()).toMatchObject({ done: "updated", next: "restart", before: 41 });
  expect(m.asked).toEqual(["write", "reload (current) stopping 41"]);
  // A reload that can't load it again: said, not taken for done.
  const failing = machine({ files: { [PLIST]: OLDER }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, exits: 1 });
  expect((await failing.service.install()).trouble).toBe(`its service couldn't be loaded again: launchctl bootstrap gui/$(id -u) ${PLIST}`);
});

test("inside the daemon the service runs, its reload runs only after the answer", async () => {
  const m = machine({ files: { [PLIST]: OLDER }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, self: 41 });
  const change = await m.service.install();
  expect(m.asked).toEqual(["write"]);
  await answered(change);
  expect(m.asked).toEqual(["write", "reload (current) stopping 41"]);
});

test("GPT H2: a file Household didn't write is never replaced or removed: another program's, one set up by hand, one that can't be read", async () => {
  const other = "[Service]\nExecStart=/opt/other/bin/sync\n";
  const cases: [Machine, string][] = [
    [{ platform: "linux", files: { [UNIT]: other } }, `${UNIT} is another program's file: Household never replaces or removes it. Move it away first`],
    [{ files: { [PLIST]: BY_HAND } }, `${PLIST} is a service set up by hand: Household never replaces or removes a service it didn't write. Keep managing it yourself, or stop it and delete it, then run house service install`],
    [{ unreadable: [PLIST] }, `${PLIST} can't be read as a service file (a link, or not a regular file): Household never writes through or removes it. Move it away first`],
  ];
  for (const [options, refusal] of cases) {
    for (const verb of ["install", "remove"] as const) {
      const m = machine({ ...options, state: { loaded: true } });
      expect(await words(m.service[verb]())).toBe(refusal);
      expect(m.asked).toEqual([]);
    }
  }
  const hand = machine({ files: { [PLIST]: BY_HAND }, state: { loaded: true } });
  expect(await hand.service.status()).toMatchObject({ kind: "foreign", handMade: true, installed: false });
  expect(await hand.service.restart()).toMatchObject({ done: "skipped", words: ["its service was set up by hand: restart it yourself"] });
  expect(hand.asked).toEqual([]);
});

test("GPT H1: nothing is signalled. A Household outside the service hands itself over (inside the daemon); one this can't ask is refused", async () => {
  // Without the owner's word for that very Household: nothing.
  const refused = machine({ holder: { pid: 77, holder: "daemon" }, self: 77 });
  expect(await words(refused.service.install())).toBe("Household is running (pid 77) outside the service. Installing stops it and starts it again under the service (its bots keep running): confirm to go on");
  await expect(refused.service.install({ takeOver: true, pid: 78 })).rejects.toBeInstanceOf(TakeOverNeeded); // another pid confirmed
  expect(refused.asked).toEqual([]);
  // From the CLI (that Household doesn't answer): refused, nothing written, nothing stopped.
  const cli = machine({ holder: { pid: 77, holder: "daemon" } });
  expect(await words(cli.service.install({ takeOver: true }))).toBe("Household is running (pid 77) but can't be asked to hand itself over from here: stop it (Ctrl-C where it runs), then run this again");
  expect(cli.asked).toEqual([]);
  // Inside the daemon: the service loaded first, then this daemon's own stop, after the answer.
  const daemon = machine({ holder: { pid: 77, holder: "daemon" }, self: 77 });
  const change = await daemon.service.install({ takeOver: true, pid: 77 });
  expect(change).toMatchObject({ done: "installed", next: "take-over", before: 77 });
  expect(daemon.asked).toEqual(["write", "load (current)"]);
  expect(daemon.stops).toEqual([]); // GPT M10: nothing stops before the answer has gone out
  await answered(change);
  expect(daemon.stops).toEqual([77]);
});

test("GPT M2: a loaded job with an older file is reloaded before this Household stops, and a failed reload stops nothing", async () => {
  const ok = machine({ files: { [PLIST]: OLDER }, state: { loaded: true }, holder: { pid: 77, holder: "daemon" }, self: 77 });
  const change = await ok.service.install({ takeOver: true });
  expect(ok.asked).toEqual(["write"]);
  await answered(change);
  expect(ok.asked).toEqual(["write", "reload (current) stopping none", "self stop"]);
  const failed = machine({ files: { [PLIST]: OLDER }, state: { loaded: true }, holder: { pid: 77, holder: "daemon" }, self: 77, exits: 1 });
  const logged: string[] = [];
  const service = createLoginService({ ...failed.deps, log: (line) => logged.push(line) });
  await answered(await service.install({ takeOver: true }));
  expect(failed.stops).toEqual([]);
  expect(logged[0]).toStartWith("not handed over: its service couldn't be loaded again");
});

test("GPT M8: a change after a hand-over was answered cancels its deferred stop; one whose purpose went (the file removed) does nothing", async () => {
  const m = machine({ holder: { pid: 77, holder: "daemon" }, self: 77 });
  const install = await m.service.install({ takeOver: true });
  await m.service.remove();
  await answered(install);
  expect(m.stops).toEqual([]);
  // A newer change came (another hand-over asked): the earlier one's deferred stop is not run, only the newer one's.
  const twice = machine({ holder: { pid: 77, holder: "daemon" }, self: 77 });
  const first = await twice.service.install({ takeOver: true });
  const second = await twice.service.install({ takeOver: true });
  await answered(first);
  expect(twice.stops).toEqual([]);
  await answered(second);
  expect(twice.stops).toEqual([77]);
  // The file removed behind its back, no change through the service: checked again when it runs.
  const behind = machine({ holder: { pid: 77, holder: "daemon" }, self: 77 });
  const change = await behind.service.install({ takeOver: true });
  behind.files.delete(PLIST);
  await answered(change);
  expect(behind.stops).toEqual([]);
});

test("changes run one at a time, whoever asks", async () => {
  const m = machine();
  const order: string[] = [];
  const slow = m.deps.supervisor!.load;
  m.deps.supervisor!.load = async (file) => { order.push("load begins"); await Bun.sleep(20); await slow(file); order.push("load ends"); };
  const service = createLoginService(m.deps);
  await Promise.all([service.install().then(() => order.push("install answered")), service.remove().then(() => order.push("remove answered"))]);
  expect(order).toEqual(["load begins", "load ends", "install answered", "remove answered"]);
});

test("something else runs Household: never a second service, nor while a system file can't be told", async () => {
  const other = (file: string, stateDir?: string): ServiceStop => ({ file, manager: "launchd", set: true, timeoutS: 150, restartsAlways: true, ...(stateDir ? { stateDir } : {}) });
  const cases: [Machine, string][] = [
    [{ services: { system: [other("/Library/LaunchDaemons/local.household.plist", "/Users/household/.local/state/household")] } }, "the system service /Library/LaunchDaemons/local.household.plist"],
    [{ services: { user: [other(`${HOME}/Library/LaunchAgents/my.house.plist`)] } }, `the service ${HOME}/Library/LaunchAgents/my.house.plist`],
    [{ holder: { pid: 77, holder: "daemon" }, owner: { name: "my.own.household", scope: "user" } }, "the launchd service my.own.household"],
    // GPT M5: a system unit of the same name is not this one.
    [{ platform: "linux", holder: { pid: 77, holder: "daemon" }, owner: { name: "household.service", scope: "system" } }, "the systemd system service household.service"],
  ];
  for (const [options, who] of cases) {
    const m = machine({ ...options, self: 77 });
    expect((await m.service.status()).elsewhere).toEqual([who]);
    expect(await words(m.service.install({ takeOver: true }))).toStartWith(`Household already runs under ${who}: one Household at a time, so no second service is installed`);
    expect(m.asked).toEqual([]);
  }
  // Opus R5: a process merely inside some unit (supervisorOf says none) is no supervisor: handed over.
  const inside = machine({ platform: "linux", holder: { pid: 77, holder: "daemon" }, self: 77 });
  expect((await inside.service.status()).elsewhere).toEqual([]);
  // GPT H4: a system file that can't be told.
  const unknown = machine({ services: { unchecked: ["/Library/LaunchDaemons/odd.plist"] } });
  expect(await words(unknown.service.install())).toBe("/Library/LaunchDaemons/odd.plist can't be read here, so Household can't tell whether it runs Household: nothing is installed until it can");
  // Another Household's user service (a dev run on its own state folder) is not this one's.
  const dev = machine({ services: { user: [other(`${HOME}/Library/LaunchAgents/dev.plist`, "/tmp/dev-state")] } });
  expect((await dev.service.status()).elsewhere).toEqual([]);
});

test("GPT H3, Opus R2: restart runs install's guards; never beside a Household outside it, never loads a stopped service, never beside another supervisor", async () => {
  const outside = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 901 }, holder: { pid: 77, holder: "daemon" } });
  expect(await outside.service.restart()).toMatchObject({ done: "skipped", words: ["Household runs outside its service (pid 77): restart it yourself, or `house service install` to hand it over"] });
  const dormant = machine({ files: { [PLIST]: CURRENT } });
  expect(await dormant.service.restart()).toMatchObject({ done: "skipped" });
  const elsewhere = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true }, services: { system: [{ file: "/Library/LaunchDaemons/x.plist", manager: "launchd", set: true, restartsAlways: true }] } });
  expect(await words(elsewhere.service.restart())).toStartWith("Household already runs under the system service /Library/LaunchDaemons/x.plist: one Household at a time, so no second service is started");
  const linked = machine({ unreadable: [PLIST], state: { loaded: true } });
  expect(await words(linked.service.restart())).toStartWith(`${PLIST} can't be read as a service file`);
  for (const each of [outside, dormant, elsewhere, linked]) expect(each.asked).toEqual([]);
});

test("restart: the same file is a graceful stop its manager starts again; an older one of its own is rewritten and reloaded; inside the daemon, after the answer", async () => {
  const same = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  expect(await same.service.restart()).toMatchObject({ done: "restarting", next: "restart", before: 41 });
  expect(same.asked).toEqual(["restart"]);
  const older = machine({ files: { [PLIST]: OLDER }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  await older.service.restart();
  expect(older.asked).toEqual(["write", "reload (current) stopping 41"]);
  // Loaded, nothing running (its start failing): reloaded, no process to stop.
  const idle = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true } });
  await idle.service.restart();
  expect(idle.asked).toEqual(["reload (current) stopping none"]);
  const own = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, self: 41 });
  const change = await own.service.restart();
  expect(own.asked).toEqual([]);
  await answered(change);
  expect(own.asked).toEqual(["restart"]);
});

test("GPT M3: a file of its own that gives Household other folders than this one's is another Household's: refused, never switched", async () => {
  const custom = serviceUnit({ manager: "launchd", home: HOME, house: HOUSE, configDir: "/srv/c", stateDir: "/srv/s" }).text;
  const m = machine({ files: { [PLIST]: custom }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  expect((await m.service.status()).otherDirs).toEqual({ configDir: "/srv/c", stateDir: "/srv/s" });
  for (const verb of ["install", "remove", "restart"] as const) expect(await words(m.service[verb]())).toBe(`${PLIST} runs the Household of other folders (/srv/c, /srv/s) than this one's: change it from that Household, with the same HOUSEHOLD_CONFIG_DIR and HOUSEHOLD_STATE_DIR`);
  expect(m.files.get(PLIST)).toBe(custom);
  expect(m.asked).toEqual([]);
  // From that Household (the same folders): its own.
  const same = createLoginService({ ...m.deps, paths: { configFile: "/srv/c/household.yaml", stateDir: "/srv/s" } });
  expect((await same.status()).otherDirs).toBeUndefined();
});

test("GPT M1: systemd's enabled and running apart: a hand-over asks for both; already on needs both; enabled, not running is started", async () => {
  const stopped = machine({ platform: "linux", files: { [UNIT]: CURRENT_UNIT }, state: { loaded: true, enabled: true, active: false }, holder: { pid: 77, holder: "daemon" }, self: 77 });
  const change = await stopped.service.install({ takeOver: true });
  expect(stopped.asked).toEqual(["load (current)"]); // enabled and started before the stop is even deferred
  await answered(change);
  expect(stopped.stops).toEqual([77]);
  const disabled = machine({ platform: "linux", files: { [UNIT]: CURRENT_UNIT }, state: { loaded: true, enabled: false, active: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  expect(await disabled.service.install()).toMatchObject({ done: "updated", words: ["enabled: Household now starts when you log in"] });
  expect(disabled.asked).toEqual(["load (current)"]);
  const idle = machine({ platform: "linux", files: { [UNIT]: CURRENT_UNIT }, state: { loaded: true, enabled: true, active: false, failed: true } });
  expect(await idle.service.status()).toMatchObject({ enabled: true, active: false, failed: true });
  expect(await idle.service.install()).toMatchObject({ done: "installed", next: "start" });
  expect(idle.asked).toEqual(["load (current)"]);
});

test("remove from the CLI: no longer at login, then stopped and unloaded, and waited for; one that didn't stop is said", async () => {
  const m = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  const outcome = await m.service.remove();
  expect(outcome).toMatchObject({ done: "removed", next: "stop", before: 41, words: [`removed ${PLIST}: Household won't start when you log in`] });
  expect(m.asked).toEqual(["forget", "rm", "unload stopping 41"]);
  const stuck = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, exits: 2 });
  expect((await stuck.service.remove()).trouble).toBe("Household didn't stop in time, so its service was left as it was");
  expect(await machine().service.remove()).toMatchObject({ done: "not-installed" });
});

test("GPT H2: a removal reads the file again as it goes: one replaced meanwhile by a file Household didn't write stays", async () => {
  const m = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true } });
  const forget = m.deps.supervisor!.forget;
  m.deps.supervisor!.forget = async (removeFile) => { m.files.set(PLIST, BY_HAND); await forget(removeFile); };
  await createLoginService(m.deps).remove();
  expect(m.files.get(PLIST)).toBe(BY_HAND);
});

test("remove inside the daemon the service runs: no longer at login now, the stop after the answer", async () => {
  const m = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, self: 41 });
  const change = await m.service.remove();
  expect(change).toMatchObject({ done: "removed", next: "stop" });
  expect(m.asked).toEqual(["forget", "rm"]);
  await answered(change);
  expect(m.asked).toEqual(["forget", "rm", "unload stopping 41"]);
});

test("refused: another system, a checkout, no systemd user manager, a command holding the lock", async () => {
  const say = async (options: Machine, extra: Partial<LoginServiceDeps> = {}) => {
    const m = machine(options);
    return words(createLoginService({ ...m.deps, ...extra }).install({ takeOver: true }));
  };
  expect(await say({ platform: "win32" })).toBe("Household runs as a login service on macOS (launchd) and Linux (systemd) only");
  expect(await say({}, { house: undefined })).toBe("this Household runs from a checkout: install a release with install.sh to run it as a login service");
  expect(await say({ platform: "linux", unusable: "no systemd user manager answers here" })).toBe("no systemd user manager answers here");
  expect(await say({ holder: { pid: 5, holder: "export" } })).toBe("`house export` is running (pid 5): wait for it to finish, then run this again");
});

test("Linux: lingering off and tools its PATH lacks are in the status; other folders than the defaults go into the file", async () => {
  const view = await machine({ platform: "linux", linger: false, tools: ["openssl"] }).service.status();
  expect(view).toMatchObject({ manager: "systemd", file: UNIT, linger: false, missing: ["python3"] });
  const m = machine();
  await createLoginService({ ...m.deps, paths: { configFile: "/srv/hh/config/household.yaml", stateDir: "/srv/hh/state" } }).install();
  expect(m.files.get(PLIST)).toContain("<key>HOUSEHOLD_CONFIG_DIR</key><string>/srv/hh/config</string>");
  expect(m.files.get(PLIST)).toContain("<key>HOUSEHOLD_STATE_DIR</key><string>/srv/hh/state</string>");
});

test("probe: who holds the lock, and the process the service runs (what the CLI checks a change by)", async () => {
  const m = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  expect(await m.service.probe()).toEqual({ holder: 41, servicePid: 41, loaded: true });
  m.setHolder({ pid: 5, holder: "export", started: "" });
  expect(await m.service.probe()).toEqual({ servicePid: 41, loaded: true });
});
