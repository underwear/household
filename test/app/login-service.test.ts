import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { accountOf, createLoginService, type LoginServiceDeps } from "../../src/app/login-service";
import { serviceMarked, serviceUnit, SERVICE_LABEL } from "../../src/core/login-service";
import { serviceFiles, type ServiceFiles, type Supervising, type Supervisor, type SupervisorState } from "../../src/infra/service-supervisor";
import type { ServiceStop } from "../../src/infra/service-units";
import { tempDir } from "../helpers";

/*
 * The login service's decisions over a fake supervisor, in-memory files and a fake lock: nothing runs launchctl or
 * systemctl, nothing touches a home, nothing is signalled. The probes of both reviews that still apply are here as
 * regression tests, named by their finding.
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
  unreadable?: string[];
  state?: SupervisorState;
  holder?: { pid: number; holder: string };
  services?: { user?: ServiceStop[]; system?: ServiceStop[]; unchecked?: string[] };
  owner?: Supervising;
  /** What the load does: start the service's Household (as pid 901), fail, or nothing. */
  load?: "starts" | "fails";
  /** Whether a stopped process goes (the default) or stays. */
  stays?: boolean;
}

/** A machine: its files, its supervisor (what it was asked, in order), its lock and live processes. */
function machine(options: Machine = {}) {
  const files = new Map(Object.entries(options.files ?? {}));
  const asked: string[] = [];
  const state: SupervisorState = { loaded: false, ...options.state };
  let holder = options.holder ? { ...options.holder, started: "" } : undefined;
  const living = new Set<number>([...(holder ? [holder.pid] : []), ...(state.pid ? [state.pid] : [])]);
  const which = (file: string) => (files.get(file) === CURRENT || files.get(file) === CURRENT_UNIT ? "current" : files.has(file) ? "other" : "none");
  const linux = options.platform === "linux";
  const supervisor: Supervisor = {
    manager: linux ? "systemd" : "launchd",
    unusable: async () => undefined,
    state: async () => ({ ...state }),
    load: async (file) => {
      asked.push(`load (${which(file)})`);
      if (options.load === "fails") throw new Error("Bootstrap failed: 5: Input/output error");
      state.loaded = true;
      if (linux) { state.enabled = true; state.active = true; }
      if (options.load === "starts") { state.pid = 901; living.add(901); holder = { pid: 901, holder: "daemon", started: "" }; }
    },
    stop: async () => {
      asked.push("stop");
      if (!options.stays && state.pid !== undefined) { living.delete(state.pid); if (holder?.pid === state.pid) holder = undefined; state.pid = undefined; if (linux) state.active = false; }
    },
    restart: async () => { asked.push("restart"); if (state.pid) { living.delete(state.pid); state.pid = 902; living.add(902); holder = { pid: 902, holder: "daemon", started: "" }; } },
    unload: async () => { asked.push("unload"); state.loaded = false; state.enabled = false; },
    reread: async () => { asked.push("reread"); },
    supervisorOf: async () => options.owner,
    linger: async () => undefined,
  };
  const io: ServiceFiles = {
    read: (file) => (options.unreadable?.includes(file) ? undefined : files.get(file)),
    present: (file) => files.has(file) || (options.unreadable?.includes(file) ?? false),
    write: (file, text, owned) => {
      const there = files.get(file);
      if (there !== undefined && !owned(there)) throw new Error("not owned");
      asked.push(`write (${there === undefined ? "new" : "over its own"})`); files.set(file, text);
    },
    remove: (file, owned) => { const there = files.get(file); if (there === undefined || !owned(there)) return false; asked.push("rm"); files.delete(file); return true; },
  };
  const deps: LoginServiceDeps = {
    platform: options.platform ?? "darwin", home: HOME, paths, house: HOUSE, supervisor, files: io,
    services: async () => ({ user: options.services?.user ?? [], system: options.services?.system ?? [], unchecked: options.services?.unchecked ?? [] }),
    holder: () => holder, alive: (pid) => living.has(pid), onPath: () => true,
    wait: async () => {}, now: (() => { let clock = 0; return () => (clock += 1_000); })(),
  };
  /** A Household outside the service (pid 77), stopped through its API: its lock goes. */
  const takeOver = (pid = 77) => ({ pid, stop: async () => { asked.push("api stop"); if (!options.stays) { holder = undefined; living.delete(77); } }, startAgain: () => { asked.push("started again in the background"); } });
  return { deps, files, asked, state, service: createLoginService(deps), takeOver };
}
const words = (promise: Promise<unknown>) => promise.then(() => "done", (error: Error) => error.message);

test("install with nothing running: written where nothing was, loaded; again, nothing", async () => {
  const m = machine({ load: "starts" });
  expect(await m.service.install()).toMatchObject({ done: "installed", next: "start" });
  expect(m.asked).toEqual(["write (new)", "load (current)"]);
  m.asked.length = 0;
  expect(await m.service.install()).toMatchObject({ done: "already" });
  expect(m.asked).toEqual([]);
});

test("a load that fails leaves nothing behind: the file it wrote goes, and it is said", async () => {
  const m = machine({ load: "fails" });
  expect(await words(m.service.install())).toBe("Bootstrap failed: 5: Input/output error");
  expect(m.files.has(PLIST)).toBe(false);
  expect(m.asked).toEqual(["write (new)", "load (current)", "rm"]);
});

test("a running Household that answers: stopped through its API with the owner's word, its lock waited for, then installed", async () => {
  const m = machine({ holder: { pid: 77, holder: "daemon" }, load: "starts" });
  expect(await words(m.service.install())).toStartWith("Household is running (pid 77) outside the service: stop it");
  expect(await words(m.service.install(m.takeOver(78)))).toBe("another Household (pid 77) runs now than the one you confirmed (pid 78): nothing was done, run this again");
  expect(m.asked).toEqual([]);
  expect(await m.service.install(m.takeOver())).toMatchObject({ done: "installed", next: "start", before: 77 });
  expect(m.asked).toEqual(["api stop", "write (new)", "load (current)"]);
});

test("the stop-then-install whose load fails starts Household again in the background: never nothing running", async () => {
  const m = machine({ holder: { pid: 77, holder: "daemon" }, load: "fails" });
  expect(await words(m.service.install(m.takeOver()))).toBe("Bootstrap failed: 5: Input/output error. The Household that ran was started again in the background: nothing else changed");
  expect(m.asked).toEqual(["api stop", "write (new)", "load (current)", "rm", "started again in the background"]);
  expect(m.files.has(PLIST)).toBe(false);
  // One that doesn't stop in time: nothing else done (it stops in its own time).
  const stuck = machine({ holder: { pid: 77, holder: "daemon" }, stays: true });
  expect(await words(stuck.service.install(stuck.takeOver()))).toBe("Household (pid 77) is still stopping: nothing else was done. Run this again once it has stopped (house status no longer finds it)");
  expect(stuck.asked).toEqual(["api stop"]);
});

test("its own older file: what runs stopped and gone first, unloaded, rewritten over its own, loaded; put back if the load fails", async () => {
  const m = machine({ files: { [PLIST]: OLDER }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, load: "starts" });
  expect(await m.service.install()).toMatchObject({ done: "updated", next: "restart", before: 41 });
  expect(m.asked).toEqual(["stop", "unload", "write (over its own)", "reread", "load (current)"]);
  const failing = machine({ files: { [PLIST]: OLDER }, state: { loaded: true }, load: "fails" });
  expect(await words(failing.service.install())).toBe("Bootstrap failed: 5: Input/output error: its earlier settings were put back");
  expect(failing.files.get(PLIST)).toBe(OLDER);
  // Opus M1: launchd's bootout never while it still runs.
  const stuck = machine({ files: { [PLIST]: OLDER }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, stays: true });
  expect(await stuck.service.install()).toMatchObject({ done: "skipped", trouble: "Household didn't stop in time" });
  expect(stuck.asked).toEqual(["stop"]);
  expect(stuck.files.get(PLIST)).toBe(OLDER);
});

test("GPT H2, A: a file Household didn't write is never replaced or removed: another program's, one set up by hand, one that can't be read", async () => {
  const other = "[Service]\nExecStart=/opt/other/bin/sync\n";
  const cases: [Machine, string][] = [
    [{ platform: "linux", files: { [UNIT]: other } }, `${UNIT} is another program's file: Household never replaces or removes it. Move it away, then run this again`],
    [{ files: { [PLIST]: BY_HAND } }, `${PLIST} is a service set up by hand: Household never replaces or removes a service it didn't write. Keep managing it yourself, or stop it and delete it, then run house service install`],
    [{ unreadable: [PLIST] }, `${PLIST} can't be read as a service file (a link, or not a regular file): Household never writes through or removes it. Move it away, then run this again`],
    // The marker's words in a description are no marker.
    [{ platform: "linux", files: { [UNIT]: `[Unit]\nDescription=${CURRENT_UNIT.split("\n")[0]!.slice(2)}\n[Service]\nExecStart=/bin/true\n` } }, `${UNIT} is another program's file: Household never replaces or removes it. Move it away, then run this again`],
  ];
  for (const [options, refusal] of cases) {
    for (const verb of ["install", "remove"] as const) {
      const m = machine({ ...options, state: { loaded: true } });
      expect(await words(m.service[verb]())).toBe(refusal);
      expect(m.asked).toEqual([]);
    }
  }
});

test("GPT A: a file replaced meanwhile (during the manager's query) is never written over: the real file, checked at the rename", async () => {
  const home = tempDir();
  const file = serviceUnit({ manager: "launchd", home, house: `${home}/.household/bin/house` }).file;
  mkdirSync(dirname(file), { recursive: true });
  const older = serviceUnit({ manager: "launchd", home, house: `${home}/.household/bin/house` }).text.replace("(template 1)", "(template 0)");
  writeFileSync(file, older);
  const m = machine({ state: { loaded: true } });
  const service = createLoginService({ ...m.deps, home, files: serviceFiles, supervisor: { ...m.deps.supervisor!, unload: async () => { writeFileSync(file, "unmarked replacement"); } }, paths: { configFile: join(home, ".config/household/household.yaml"), stateDir: join(home, ".local/state/household") } });
  expect(await words(service.install())).toBe(`${file} changed meanwhile, to a file Household didn't write: it is left as it is, and nothing was written`);
  expect(serviceFiles.read(file)).toBe("unmarked replacement");
});

test("GPT B: nothing is done to a manager's job by its name when Household's own file isn't there", async () => {
  const orphan = machine({ state: { loaded: true, pid: 901 } });
  expect(await orphan.service.remove()).toMatchObject({ done: "not-installed", words: [`nothing to remove: Household's file isn't at ${PLIST}, so the job loaded under its name is left alone (launchctl bootout gui/$(id -u)/${SERVICE_LABEL} stops it, if it is yours)`] });
  expect(orphan.asked).toEqual([]);
  expect(await orphan.service.restart()).toMatchObject({ done: "not-installed" });
  expect(orphan.asked).toEqual([]);
});

test("remove: its own file; what runs stopped and gone, then unloaded, then the file (read again) deleted", async () => {
  const m = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  expect(await m.service.remove()).toMatchObject({ done: "removed", next: "stop", before: 41 });
  expect(m.asked).toEqual(["stop", "unload", "rm", "reread"]);
  const stuck = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, stays: true });
  expect(await stuck.service.remove()).toMatchObject({ done: "skipped", trouble: "Household didn't stop in time" });
  expect(stuck.asked).toEqual(["stop"]);
  expect(stuck.files.has(PLIST)).toBe(true);
  // Replaced by someone else's file right before the delete: left.
  const swapped = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true } });
  const unload = swapped.deps.supervisor!.unload;
  swapped.deps.supervisor!.unload = async () => { swapped.files.set(PLIST, BY_HAND); await unload(); };
  expect(await createLoginService(swapped.deps).remove()).toMatchObject({ done: "skipped", trouble: "its file changed meanwhile" });
  expect(swapped.files.get(PLIST)).toBe(BY_HAND);
});

test("restart (and house update) only on affirmative evidence: its own file, loaded, the lock held by the service's very process", async () => {
  const good = machine({ files: { [PLIST]: OLDER }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  expect(await good.service.restart()).toMatchObject({ done: "restarting", next: "restart", before: 41, words: ["Household restarts through its service", "its settings are older than this release's: run `house service install` to update them"] });
  expect(good.asked).toEqual(["restart"]); // the existing file: no rewrite, no bootout
  const cases: [Machine, string][] = [
    [{ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 901 }, holder: { pid: 77, holder: "daemon" } }, "Household runs outside its service (pid 77): restart it where it runs, or `house service install` to stop it and run it under the service"],
    [{ files: { [PLIST]: CURRENT } }, "its service is not loaded (stopped by hand), so nothing is restarted: `house service install` loads it"],
    // GPT D: enabled, stopped (or failed): never started by a restart.
    [{ platform: "linux", files: { [UNIT]: CURRENT_UNIT }, state: { loaded: true, enabled: true, active: false } }, "its service doesn't run this Household now, so nothing is restarted: `house service status` says what runs"],
    [{ platform: "linux", files: { [UNIT]: CURRENT_UNIT }, state: { loaded: true, enabled: true, active: false, failed: true } }, "its service doesn't run this Household now (its last start failed), so nothing is restarted: `house service status` says what runs"],
    [{ files: { [PLIST]: BY_HAND }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } }, "its service was set up by hand: restart it the way it was set up"],
  ];
  for (const [options, why] of cases) {
    const m = machine(options);
    expect(await m.service.restart()).toMatchObject({ done: "skipped", words: [why] });
    expect(m.asked).toEqual([]);
  }
  // GPT D, H3: another supervisor, or a file that can't be told: refused, nothing done.
  const unknown = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, services: { unchecked: ["/Library/LaunchDaemons/odd.plist"] } });
  expect(await words(unknown.service.restart())).toStartWith("/Library/LaunchDaemons/odd.plist can't be read here");
  const system = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, services: { system: [{ file: "/Library/LaunchDaemons/x.plist", manager: "launchd", set: true, restartsAlways: true }] } });
  expect(await words(system.service.restart())).toStartWith("Household already runs under the system service /Library/LaunchDaemons/x.plist: one Household at a time");
  expect([unknown.asked, system.asked]).toEqual([[], []]);
});

test("something else runs Household, or a file can't be told: never a second service, with what to do (never a bare bootout)", async () => {
  const other = (file: string, stateDir?: string): ServiceStop => ({ file, manager: "launchd", set: true, timeoutS: 150, restartsAlways: true, ...(stateDir ? { stateDir } : {}) });
  const cases: [Machine, string][] = [
    [{ services: { system: [other("/Library/LaunchDaemons/local.household.plist", "/Users/household/.local/state/household")] } }, "the system service /Library/LaunchDaemons/local.household.plist"],
    [{ services: { user: [other(`${HOME}/Library/LaunchAgents/my.house.plist`)] } }, `the service ${HOME}/Library/LaunchAgents/my.house.plist`],
    [{ holder: { pid: 77, holder: "daemon" }, owner: { name: "my.own.household", scope: "user" } }, "the launchd service my.own.household"],
    [{ platform: "linux", holder: { pid: 77, holder: "daemon" }, owner: { name: "household.service", scope: "system" } }, "the systemd system service household.service"],
  ];
  for (const [options, who] of cases) {
    const m = machine(options);
    expect((await m.service.status()).elsewhere).toEqual([who]);
    const refusal = await words(m.service.install(m.takeOver()));
    expect(refusal).toBe(`Household already runs under ${who}: one Household at a time. Keep managing it that way; to let Household's own service run it instead, remove that service the way it was set up (an administrator's, for a system service), then run this again`);
    expect(refusal).not.toContain("bootout");
    expect(m.asked).toEqual([]);
  }
  const unknown = machine({ services: { unchecked: ["/Library/LaunchDaemons/odd.plist"] } });
  expect(await words(unknown.service.install())).toBe("/Library/LaunchDaemons/odd.plist can't be read here, so Household can't tell whether something else runs Household: nothing is done until it can (make it readable, or ask whoever set it up)");
  // Opus R5: a process merely inside some unit is no supervisor.
  expect((await machine({ platform: "linux", holder: { pid: 77, holder: "daemon" } }).service.status()).elsewhere).toEqual([]);
});

test("GPT M3, I: a file of its own for other folders, or whose command can't be read, is another Household's (or can't be told): refused, effective folders said", async () => {
  const custom = serviceUnit({ manager: "launchd", home: HOME, house: HOUSE, configDir: "/srv/c", stateDir: "/srv/s" }).text;
  const m = machine({ files: { [PLIST]: custom }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  const refusal = `${PLIST} runs the Household of config /srv/c and state /srv/s, not this one (config ${HOME}/.config/household, state ${HOME}/.local/state/household): change it from that Household, run with the same HOUSEHOLD_CONFIG_DIR and HOUSEHOLD_STATE_DIR`;
  for (const verb of ["install", "remove", "restart"] as const) expect(await words(m.service[verb]())).toBe(refusal);
  expect(m.asked).toEqual([]);
  // Default folders in the file, other ones here: the effective ones said, never empty parentheses.
  const here = createLoginService({ ...machine({ files: { [PLIST]: CURRENT } }).deps, paths: { configFile: "/srv/c/household.yaml", stateDir: "/srv/s" } });
  expect((await here.status()).mismatch).toBe(`${PLIST} runs the Household of config ${HOME}/.config/household and state ${HOME}/.local/state/household, not this one (config /srv/c, state /srv/s): change it from that Household, run with the same HOUSEHOLD_CONFIG_DIR and HOUSEHOLD_STATE_DIR`);
  const unreadable = machine({ files: { [PLIST]: serviceUnit({ manager: "launchd", home: HOME, house: HOUSE, stateDir: "/other" }).text.replace("bin/house", "bin/other") }, state: { loaded: true } });
  expect(await words(unreadable.service.restart())).toStartWith(`${PLIST}'s command isn't one Household writes, so which Household it runs can't be told`);
  expect(unreadable.asked).toEqual([]);
});

test("GPT M1: systemd's enabled and running apart: already on needs both; enabled, not running is loaded (enable --now); a lock held by a command refuses", async () => {
  const both = machine({ platform: "linux", files: { [UNIT]: CURRENT_UNIT }, state: { loaded: true, enabled: true, active: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  expect(await both.service.install()).toMatchObject({ done: "already" });
  for (const state of [{ loaded: true, enabled: true, active: false }, { loaded: true, enabled: false, active: true }]) {
    const m = machine({ platform: "linux", files: { [UNIT]: CURRENT_UNIT }, state });
    expect(await m.service.install()).toMatchObject({ done: "installed", next: "start" });
    expect(m.asked).toEqual(["load (current)"]);
  }
  expect(await words(machine({ holder: { pid: 5, holder: "export" } }).service.install())).toBe("`house export` is running (pid 5): wait for it to finish, then run this again");
});

test("refused: another system, a checkout, the user's home not known", async () => {
  expect(await words(machine({ platform: "win32" }).service.install())).toBe("Household runs as a login service on macOS (launchd) and Linux (systemd) only");
  const m = machine();
  expect(await words(createLoginService({ ...m.deps, house: undefined }).install())).toBe("this Household runs from a checkout: install a release with install.sh to run it as a login service");
  expect(await words(createLoginService({ ...m.deps, unavailable: "no home" }).install())).toBe("no home");
});

test("GPT I: the user's home from the user database, not HOME (macOS dscl, Linux getent); none when it can't say", async () => {
  const runs: string[][] = [];
  const answers: Record<string, string> = { "/usr/bin/id": "someone\n", "/usr/bin/dscl": "NFSHomeDirectory: /Users/someone\n", getent: "someone:x:1000:1000::/home/someone:/bin/bash\n" };
  const run = async (command: string[]) => { runs.push(command); return { ok: true, stdout: answers[command[0]!] ?? "", stderr: "" }; };
  expect(await accountOf("darwin", 501, run)).toEqual({ home: "/Users/someone", user: "someone" });
  expect(await accountOf("linux", 1000, run)).toEqual({ home: "/home/someone", user: "someone" });
  expect(runs).toEqual([["/usr/bin/id", "-un", "501"], ["/usr/bin/dscl", ".", "-read", "/Users/someone", "NFSHomeDirectory"], ["getent", "passwd", "1000"]]);
  expect(await accountOf("linux", 1000, async () => ({ ok: false, stdout: "", stderr: "" }))).toBeUndefined();
  expect(await accountOf("win32", 1, run)).toBeUndefined();
});

test("probe: who holds the lock, and the process the service runs (what the CLI confirms a change by)", async () => {
  const m = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  expect(await m.service.probe()).toEqual({ holder: 41, servicePid: 41, loaded: true });
  expect(serviceMarked(m.files.get(PLIST)!)).toBe(true);
});
