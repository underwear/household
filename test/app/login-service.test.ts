import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { accountOf, createLoginService, type LoginServiceDeps, type StopIdentity } from "../../src/app/login-service";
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
  services?: { user?: ServiceStop[]; system?: ServiceStop[]; unchecked?: string[]; unclear?: string[]; unseen?: string[] };
  owner?: Supervising;
  /** Which service runs each pid (beside `owner`, asked for any pid). */
  owners?: Record<number, Supervising | "unknown">;
  /** This user's uid (launchd's domain; what a process's owner is compared with). */
  uid?: number;
  /** The running `house start` processes the listing finds; "fails": it can't be listed. */
  processes?: { pid: number; uid: number }[] | "fails";
  /** What the load does: start the service's Household (as pid 901), fail, or nothing. */
  load?: "starts" | "fails";
  /** Whether a stopped process goes (the default) or stays. */
  stays?: boolean;
  /** How many times launchd's KeepAlive starts a new process right after a stop. */
  respawns?: number;
  /** Makes the next N loads fail (after the first `load` option's behaviour). */
  failLoads?: number;
  /** The staged file's commit fails (a full disk). */
  failCommit?: boolean;
}

/** A machine: its files, its supervisor (what it was asked, in order), its lock and live processes. */
function machine(options: Machine = {}) {
  const files = new Map(Object.entries(options.files ?? {}));
  const asked: string[] = [];
  /** What was only looked at (the process listing, which service runs a pid): never a change. */
  const looked: string[] = [];
  const state: SupervisorState = { loaded: false, ...options.state };
  let next = 901, respawns = options.respawns ?? 0, failLoads = options.failLoads ?? 0;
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
      if (options.load === "fails" || (failLoads > 0 && failLoads--)) throw new Error("Bootstrap failed: 5: Input/output error");
      state.loaded = true;
      if (linux) { state.enabled = true; state.active = true; }
      if (options.load === "starts") { const pid = next++; state.pid = pid; living.add(pid); holder = { pid, holder: "daemon", started: "" }; }
    },
    stop: async () => {
      asked.push("stop");
      if (!options.stays && state.pid !== undefined) {
        living.delete(state.pid); if (holder?.pid === state.pid) holder = undefined; state.pid = undefined; if (linux) state.active = false;
        // KeepAlive: a new process at once.
        if (respawns > 0) { respawns--; const pid = next++; state.pid = pid; living.add(pid); holder = { pid, holder: "daemon", started: "" }; }
      }
    },
    restart: async () => { asked.push("restart"); if (state.pid) { living.delete(state.pid); state.pid = 902; living.add(902); holder = { pid: 902, holder: "daemon", started: "" }; } },
    unload: async () => { asked.push("unload"); state.loaded = false; state.enabled = false; },
    reread: async () => { asked.push("reread"); },
    supervisorOf: async (pid) => { looked.push(`supervisor of ${pid}`); return options.owners?.[pid] ?? options.owner; },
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
    stage: (file, text) => {
      asked.push("stage");
      return { commit: (owned) => { if (options.failCommit) throw new Error("No space left on device"); io.write(file, text, owned); }, discard: () => {} };
    },
  };
  const deps: LoginServiceDeps = {
    platform: options.platform ?? "darwin", home: HOME, paths, house: HOUSE, supervisor, files: io,
    services: async () => ({ user: options.services?.user ?? [], system: options.services?.system ?? [], unchecked: options.services?.unchecked ?? [], unclear: options.services?.unclear ?? [], unseen: options.services?.unseen ?? [] }),
    ...(options.uid === undefined ? {} : { uid: options.uid }),
    processes: async () => { looked.push("ps"); return options.processes === "fails" ? undefined : options.processes ?? []; },
    holder: () => holder, alive: (pid) => living.has(pid), onPath: () => true,
    wait: async () => {}, now: (() => { let clock = 0; return () => (clock += 1_000); })(),
  };
  /** A Household outside the service (pid 77), stopped through its API: its lock goes. */
  const stops: StopIdentity[] = [];
  const takeOver = (pid = 77, comesBack = true) => ({
    pid,
    stop: async (identity: StopIdentity) => { stops.push(identity); asked.push("api stop"); if (!options.stays) { holder = undefined; living.delete(77); } },
    startAgain: () => { asked.push("started again in the background"); if (comesBack) { holder = { pid: 77, holder: "daemon", started: "" }; living.add(77); } },
  });
  return { deps, files, asked, looked, state, stops, service: createLoginService(deps), takeOver, setHolder: (pid: number | undefined) => { holder = pid === undefined ? undefined : { pid, holder: "daemon", started: "" }; if (pid) living.add(pid); } };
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
  expect(await words(unknown.service.install())).toBe("/Library/LaunchDaemons/odd.plist can't be read here (no permission, too big, or not a well-formed service file), so Household can't tell whether it runs Household: nothing is done until it can (make it readable, or ask whoever set it up)");
  // QA280 M2: a file read whose command runs `house` some way not read: said so, never "can't be read".
  const unclear = machine({ services: { unclear: ["/Library/LaunchDaemons/odd.plist"] } });
  expect((await unclear.service.status()).unclear).toEqual(["/Library/LaunchDaemons/odd.plist"]);
  expect(await words(unclear.service.install())).toBe("/Library/LaunchDaemons/odd.plist runs `house` some other way than `house start`, so Household can't tell whether it runs Household: nothing is done while it is there (if it does, keep managing it that way; if not, change its command or remove it, or ask whoever set it up)");
  expect(unclear.asked).toEqual([]);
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

test("GPT P, P2: a running Household that answers is stopped only as the one confirmed: its pid, its lock's start and this command's folders go with the stop; then installed and confirmed", async () => {
  const m = machine({ holder: { pid: 77, holder: "daemon" }, load: "starts" });
  expect(await words(m.service.install())).toStartWith("Household is running (pid 77) outside the service: stop it");
  expect(await words(m.service.install(m.takeOver(78)))).toBe("another Household (pid 77) runs now than the one you confirmed (pid 78): nothing was done, run this again");
  expect(m.asked).toEqual([]);
  const outcome = await m.service.install(m.takeOver());
  expect(outcome).toMatchObject({ done: "installed", before: 77, words: [`installed ${PLIST}: Household starts now, and whenever you log in`, "Household runs under its login service (pid 901)"] });
  expect(outcome.next).toBeUndefined(); // confirmed here already
  expect(m.asked).toEqual(["api stop", "write (new)", "load (current)"]);
  expect(m.stops).toEqual([{ pid: 77, started: "", configFile: paths.configFile, stateDir: paths.stateDir }]);
  // The lock changed hands after the owner confirmed (P): nothing is asked of the new one.
  const swapped = machine({ holder: { pid: 77, holder: "daemon" } });
  const services = swapped.deps.services;
  const service = createLoginService({ ...swapped.deps, services: async () => { swapped.setHolder(88); return services(); } });
  expect(await words(service.install(swapped.takeOver(77)))).toBe("another Household (pid 88) runs now than the one you confirmed (pid 77): nothing was done, run this again");
  expect(swapped.asked).toEqual([]);
  // The daemon refuses (it isn't the one confirmed: 409): nothing is done.
  const refused = machine({ holder: { pid: 77, holder: "daemon" } });
  const take = { ...refused.takeOver(), stop: async () => { throw new Error("daemon: a different Household is running (pid 88) than the one confirmed (pid 77): nothing was stopped"); } };
  expect(await words(refused.service.install(take))).toBe("Household (pid 77) wasn't asked to stop: daemon: a different Household is running (pid 88) than the one confirmed (pid 77): nothing was stopped. Nothing was done");
  expect(refused.asked).toEqual([]);
});

test("GPT F1, D2: a failed hand-over brings the Household that ran back, said only once it answers; else that nothing runs", async () => {
  const m = machine({ holder: { pid: 77, holder: "daemon" }, load: "fails" });
  expect(await words(m.service.install(m.takeOver()))).toBe("Bootstrap failed: 5: Input/output error. The Household that ran was started again in the background (pid 77): nothing else changed");
  expect(m.asked).toEqual(["api stop", "write (new)", "load (current)", "rm", "started again in the background"]);
  expect(m.files.has(PLIST)).toBe(false);
  const lost = machine({ holder: { pid: 77, holder: "daemon" }, load: "fails" });
  expect(await words(lost.service.install(lost.takeOver(77, false)))).toBe("Bootstrap failed: 5: Input/output error. Household is not running: start it with house start");
  // D2: the load answers, but nothing comes up under it: taken away again, and the one that ran comes back.
  const silent = machine({ holder: { pid: 77, holder: "daemon" } });
  expect(await words(silent.service.install(silent.takeOver()))).toBe("its service didn't start Household (`house service status` says what is there). The Household that ran was started again in the background (pid 77): nothing else changed");
  expect(silent.asked).toEqual(["api stop", "write (new)", "load (current)", "unload", "rm", "reread", "started again in the background"]);
  // A current loaded file (its job waiting on the lock): after the stop, its Household is waited for as ever.
  const loaded = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true }, holder: { pid: 77, holder: "daemon" } });
  const quiet = await words(loaded.service.install(loaded.takeOver()));
  expect(quiet).toStartWith("its service didn't start Household");
  expect(loaded.asked).toEqual(["api stop", "started again in the background"]);
  // One that doesn't stop in time: nothing else done.
  const stuck = machine({ holder: { pid: 77, holder: "daemon" }, stays: true });
  expect(await words(stuck.service.install(stuck.takeOver()))).toBe("Household (pid 77) is still stopping: nothing else was done. Run this again once it has stopped (house status no longer finds it)");
  expect(stuck.asked).toEqual(["api stop"]);
});

test("GPT F2: its own older file: staged first, what runs stopped and gone, unloaded, put in place, loaded and confirmed; any failure after the stop puts the earlier file back and confirms it", async () => {
  const m = machine({ files: { [PLIST]: OLDER }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, load: "starts" });
  expect(await m.service.install()).toMatchObject({ done: "updated", before: 41, words: [`updated ${PLIST}: Household runs with this release's settings`, "Household runs under its login service (pid 901)"] });
  expect(m.asked).toEqual(["stage", "stop", "unload", "write (over its own)", "reread", "load (current)"]);
  // The commit fails (a full disk): the earlier file loaded again and confirmed.
  const full = machine({ files: { [PLIST]: OLDER }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, load: "starts", failCommit: true });
  expect(await words(full.service.install())).toBe("No space left on device: its earlier settings were put back, and Household runs under them again");
  expect(full.files.get(PLIST)).toBe(OLDER);
  expect(full.asked.slice(-3)).toEqual(["write (over its own)", "reread", "load (other)"]);
  // The new file's load fails, the earlier one's too: both said, with where things stand and how to bring them back.
  const both = machine({ files: { [PLIST]: OLDER }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, load: "starts", failLoads: 2 });
  expect(await words(both.service.install())).toBe(`Bootstrap failed: 5: Input/output error. Putting its earlier settings back failed too: Bootstrap failed: 5: Input/output error. Household isn't running under its service now, and ${PLIST} holds its earlier settings. To bring it back: launchctl bootstrap gui/$(id -u) ${PLIST}, or house start`);
  // Staging fails: nothing stopped.
  const nowhere = machine({ files: { [PLIST]: OLDER }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  nowhere.deps.files.stage = () => { throw new Error("EACCES: permission denied"); };
  expect(await words(createLoginService(nowhere.deps).install())).toBe("EACCES: permission denied");
  expect(nowhere.asked).toEqual([]);
  // Opus M1: never past the stop while it still runs.
  const stuck = machine({ files: { [PLIST]: OLDER }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, stays: true });
  expect(await stuck.service.install()).toMatchObject({ done: "skipped", trouble: "its service was left as it was" });
  expect(stuck.asked).toEqual(["stage", "stop"]);
  expect(stuck.files.get(PLIST)).toBe(OLDER);
});

test("GPT A: a file replaced meanwhile (during the manager's query) is never written over: the real file, checked at the commit", async () => {
  const home = tempDir();
  const unit = serviceUnit({ manager: "launchd", home, house: `${home}/.household/bin/house` });
  mkdirSync(dirname(unit.file), { recursive: true });
  writeFileSync(unit.file, unit.text.replace("(template 1)", "(template 0)"));
  const m = machine({ state: { loaded: true }, load: "starts" });
  const service = createLoginService({ ...m.deps, home, files: serviceFiles, supervisor: { ...m.deps.supervisor!, unload: async () => { writeFileSync(unit.file, "unmarked replacement"); } }, paths: { configFile: join(home, ".config/household/household.yaml"), stateDir: join(home, ".local/state/household") } });
  expect(await words(service.install())).toStartWith(`${unit.file} changed meanwhile, to a file Household didn't write: it is left as it is, and nothing was written`);
  expect(serviceFiles.read(unit.file)).toBe("unmarked replacement");
});

test("GPT B: a job loaded under Household's name without its file is never taken over: install refuses, then remove and restart leave it alone", async () => {
  for (const options of [{ state: { loaded: true, pid: 901 } }, { platform: "linux", state: { loaded: true, active: true, enabled: false, pid: 901 } }] as Machine[]) {
    const m = machine(options);
    expect((await m.service.status()).strangerJob).toBe(true);
    expect(await words(m.service.install())).toStartWith("a job is already loaded under Household's name");
    expect(m.files.size).toBe(0);
    expect(await m.service.remove()).toMatchObject({ done: "not-installed" });
    expect(await m.service.restart()).toMatchObject({ done: "not-installed" });
    expect(m.asked).toEqual([]);
  }
});

test("remove: asked against what it finds when it acts; stopped (KeepAlive's new process too) and confirmed gone, unloaded and confirmed, the file read again and deleted", async () => {
  const m = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, respawns: 1 });
  const shown: (number | undefined)[] = [];
  expect(await m.service.remove(async (now) => { shown.push(now.pid); return true; })).toMatchObject({ done: "removed", next: "stop", before: 41 });
  expect(shown).toEqual([41]);
  expect(m.asked).toEqual(["stop", "stop", "unload", "rm", "reread"]); // G: the replacement stopped too, before bootout
  // P4: declined against what runs now.
  const declined = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  expect(await declined.service.remove(async () => false)).toMatchObject({ done: "declined", words: ["Nothing changed."] });
  expect(declined.asked).toEqual([]);
  const stuck = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, stays: true });
  expect(await stuck.service.remove()).toMatchObject({ done: "skipped", trouble: "its service was left as it is" });
  expect(stuck.files.has(PLIST)).toBe(true);
  const swapped = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true } });
  const unload = swapped.deps.supervisor!.unload;
  swapped.deps.supervisor!.unload = async () => { swapped.files.set(PLIST, BY_HAND); await unload(); };
  expect(await createLoginService(swapped.deps).remove()).toMatchObject({ done: "skipped", trouble: "its file changed meanwhile" });
  expect(swapped.files.get(PLIST)).toBe(BY_HAND);
  // G: an unload its manager doesn't confirm: not "removed", the file kept.
  const sticky = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true } });
  sticky.deps.supervisor!.unload = async () => { throw new Error("launchctl bootout gui/501/dev.agents-household.house failed: it is still loaded a minute later"); };
  expect(await createLoginService(sticky.deps).remove()).toMatchObject({ done: "skipped", trouble: "its job wasn't confirmed gone" });
  expect(sticky.files.has(PLIST)).toBe(true);
});

test("GPT G, M: on a state its manager doesn't answer clearly, nothing destructive is done", async () => {
  const m = machine({ files: { [PLIST]: CURRENT }, state: { loaded: false, unknown: "launchctl print gui/501/dev.agents-household.house: timed out" }, holder: { pid: 77, holder: "daemon" } });
  expect((await m.service.status()).uncertain).toBe("launchctl print gui/501/dev.agents-household.house: timed out");
  for (const verb of ["install", "remove", "restart"] as const) expect(await words(m.service[verb]())).toStartWith("its manager didn't answer clearly (launchctl print gui/501/dev.agents-household.house: timed out): nothing was done");
  const list = machine({ holder: { pid: 77, holder: "daemon" }, owner: "unknown" as unknown as Supervising });
  expect(await words(list.service.install(list.takeOver()))).toStartWith("its manager didn't answer clearly (which service runs Household (pid 77) can't be told)");
  expect([m.asked, list.asked]).toEqual([[], []]);
});

test("GPT D1: systemd running, only not enabled at login: enabled, and nothing waited for; already on needs both; a lock held by a command refuses", async () => {
  const both = machine({ platform: "linux", files: { [UNIT]: CURRENT_UNIT }, state: { loaded: true, enabled: true, active: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  expect(await both.service.install()).toMatchObject({ done: "already" });
  const disabled = machine({ platform: "linux", files: { [UNIT]: CURRENT_UNIT }, state: { loaded: true, enabled: false, active: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  const enabled = await disabled.service.install();
  expect(enabled).toMatchObject({ done: "updated", words: ["enabled: Household now starts when you log in"] });
  expect([enabled.next, enabled.before]).toEqual([undefined, undefined]);
  expect(disabled.asked).toEqual(["load (current)"]);
  const stopped = machine({ platform: "linux", files: { [UNIT]: CURRENT_UNIT }, state: { loaded: true, enabled: true, active: false } });
  expect(await stopped.service.install()).toMatchObject({ done: "installed", next: "start" });
  expect(await words(machine({ holder: { pid: 5, holder: "export" } }).service.install())).toBe("`house export` is running (pid 5): wait for it to finish, then run this again");
});

test("GPT P3, Q: restart re-reads what runs right before acting, and never restarts another installation's service", async () => {
  const m = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  const state = m.deps.supervisor!.state;
  let calls = 0;
  const service = createLoginService({ ...m.deps, supervisor: { ...m.deps.supervisor!, state: async () => (++calls === 2 ? { loaded: true } : state()) } });
  expect(await service.restart()).toMatchObject({ done: "skipped", words: ["what runs changed meanwhile, so nothing is restarted: `house service status` says what runs"] });
  expect(m.asked).toEqual([]);
  const other = serviceUnit({ manager: "launchd", home: HOME, house: `${HOME}/previous/bin/house` }).text;
  const elsewhere = machine({ files: { [PLIST]: other }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  expect((await elsewhere.service.status()).otherInstall).toBe(`${HOME}/previous/bin/house`);
  expect(await elsewhere.service.restart()).toMatchObject({ done: "skipped", words: [`this service runs another installation (${HOME}/previous/bin/house), not this one's (${HOUSE}): nothing is restarted, as it wouldn't run this release`] });
  expect(elsewhere.asked).toEqual([]);
});

test("GPT I: with the user's home not known, nothing changes, a removal neither", async () => {
  const m = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" } });
  const service = createLoginService({ ...m.deps, unavailable: "Household can't tell your home folder from the user database" });
  for (const verb of ["install", "remove", "restart"] as const) expect(await words(service[verb]())).toBe("Household can't tell your home folder from the user database");
  expect(m.asked).toEqual([]);
  expect(await accountOf("darwin", 501, async (command) => ({ ok: command[0] !== "/usr/bin/id", stdout: command[0] === "/usr/bin/id" ? "u" : "NFSHomeDirectory: /Users/u", stderr: "" }))).toBeUndefined();
});

test("GPT G: \"removed\" only once its manager confirms the job gone after the unload", async () => {
  const m = machine({ files: { [PLIST]: CURRENT }, state: { loaded: true } });
  m.deps.supervisor!.unload = async () => { m.asked.push("unload (still listed)"); };
  expect(await createLoginService(m.deps).remove()).toMatchObject({ done: "skipped", trouble: "its job wasn't confirmed gone" });
});

test("M3: a system service file this user may not open (Tailscale's root-only plist) with no Household of another user or service running is a warning, not a block: install, restart and onboarding's offer go on", async () => {
  const TAILSCALE = "/Library/LaunchDaemons/com.tailscale.tailscaled.plist";
  // Idle: nothing but this user's own Household outside the service (the takeover's) runs `house start`.
  const idle = machine({ uid: 501, load: "starts", holder: { pid: 77, holder: "daemon" }, services: { unseen: [TAILSCALE] }, processes: [{ pid: 77, uid: 501 }] });
  const view = await idle.service.status();
  expect([view.unchecked, view.unseen, view.elsewhere]).toEqual([undefined, [TAILSCALE], []]);
  const notes = (await import("../../src/core/login-service")).serviceNotes(view);
  expect(notes).toContain(`${TAILSCALE} can't be read by your user (no permission), so Household can't see what it runs; no Household runs as another user or under another service now, so this doesn't stop an install or a restart. If it does run Household, keep managing it that way`);
  expect(await idle.service.install(idle.takeOver())).toMatchObject({ done: "installed" });
  expect(idle.looked).toContain("ps");
  // The lock holder is judged by its own check, not asked twice; restart goes on too.
  const running = machine({ uid: 501, files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, services: { unseen: [TAILSCALE] }, processes: [{ pid: 41, uid: 501 }] });
  expect(await running.service.restart()).toMatchObject({ done: "restarting" });
  expect(running.looked).toEqual(["ps"]);
  // This user's other Household in a terminal (no service runs it): no block either.
  const terminal = machine({ uid: 501, load: "starts", services: { unseen: [TAILSCALE] }, processes: [{ pid: 300, uid: 501 }] });
  expect(await terminal.service.install()).toMatchObject({ done: "installed" });
  expect(terminal.looked).toEqual(["ps", "supervisor of 300"]);
  // With no unseen file, the processes aren't even listed.
  const plain = machine({ uid: 501, load: "starts" });
  await plain.service.status();
  expect(plain.looked).toEqual([]);
});

test("M3: a system service file this user may not open blocks once a Household runs as another user, or one of this user's runs under a system service; the processes not listed, it blocks as before", async () => {
  const TAILSCALE = "/Library/LaunchDaemons/com.tailscale.tailscaled.plist";
  const refusal = (who: string) => `Household already runs under ${who}: one Household at a time. Keep managing it that way; to let Household's own service run it instead, remove that service the way it was set up (an administrator's, for a system service), then run this again`;
  // Another user's `house start` (a dedicated user's, run by a daemon whose plist can't be read): refused, nothing done.
  const other = machine({ uid: 501, load: "starts", services: { unseen: [TAILSCALE] }, processes: [{ pid: 610, uid: 502 }] });
  expect((await other.service.status()).elsewhere).toEqual(["another user's `house start` (pid 610, uid 502)"]);
  expect(await words(other.service.install())).toBe(refusal("another user's `house start` (pid 610, uid 502)"));
  expect(other.asked).toEqual([]);
  const restart = machine({ uid: 501, files: { [PLIST]: CURRENT }, state: { loaded: true, pid: 41 }, holder: { pid: 41, holder: "daemon" }, services: { unseen: [TAILSCALE] }, processes: [{ pid: 41, uid: 501 }, { pid: 610, uid: 502 }] });
  expect(await words(restart.service.restart())).toBe(refusal("another user's `house start` (pid 610, uid 502)"));
  expect(restart.asked).toEqual([]);
  // Onboarding doesn't offer the service then.
  const { onboardingOffer } = await import("../../src/cli/service");
  const offered = await onboardingOffer({ local: async () => other.service, state: async () => "stopped" } as unknown as Parameters<typeof onboardingOffer>[0]).offer();
  expect(offered).toBeUndefined();
  // One of this user's run by a system service (systemd says so): refused.
  const system = machine({ platform: "linux", uid: 501, load: "starts", services: { unseen: ["/etc/systemd/system/vendor.service"] }, processes: [{ pid: 300, uid: 501 }], owners: { 300: { name: "household-alt.service", scope: "system" } } });
  expect(await words(system.service.install())).toBe(refusal("the systemd system service household-alt.service"));
  // Which service runs it can't be told: nothing done, try again.
  const unsure = machine({ uid: 501, load: "starts", services: { unseen: [TAILSCALE] }, processes: [{ pid: 300, uid: 501 }], owners: { 300: "unknown" } });
  expect(await words(unsure.service.install())).toStartWith("its manager didn't answer clearly (which service runs the `house start` of pid 300 can't be told)");
  // The processes can't be listed, or this user's uid isn't known: the file blocks as any unreadable one (fail closed).
  for (const options of [{ uid: 501, processes: "fails" as const }, {}]) {
    const blind = machine({ ...options, load: "starts", services: { unseen: [TAILSCALE] } });
    expect((await blind.service.status()).unchecked).toEqual([TAILSCALE]);
    expect(await words(blind.service.install())).toStartWith(`${TAILSCALE} can't be read here`);
    expect(blind.asked).toEqual([]);
  }
});
