import { expect, test } from "bun:test";
import { createLoginService, TakeOverNeeded, type LoginServiceDeps } from "../../src/app/login-service";
import { serviceUnit, SERVICE_LABEL } from "../../src/core/login-service";
import type { ServiceFiles, Supervisor } from "../../src/infra/service-supervisor";
import type { ServiceStop } from "../../src/infra/service-units";

/*
 * The login service's every decision over a fake supervisor, in-memory files and a fake instance lock: nothing runs
 * launchctl or systemctl, nothing touches a home.
 */

const HOME = "/Users/someone";
const HOUSE = `${HOME}/.household/bin/house`;
const PLIST = `${HOME}/Library/LaunchAgents/${SERVICE_LABEL}.plist`;
const CURRENT = serviceUnit({ manager: "launchd", home: HOME, house: HOUSE }).text;
const paths = { configFile: `${HOME}/.config/household/household.yaml`, stateDir: `${HOME}/.local/state/household` };

/** A machine: its files, its supervisor (what it was asked, in order), its lock and processes. */
function machine(options: { platform?: string; files?: Record<string, string>; links?: string[]; loaded?: boolean; servicePid?: number; holder?: { pid: number; holder: string }; services?: { user?: ServiceStop[]; system?: ServiceStop[] }; owner?: string; linger?: boolean; unusable?: string; tools?: string[] } = {}) {
  const files = new Map(Object.entries(options.files ?? {}));
  const asked: string[] = [];
  const alive = new Set<number>(options.holder ? [options.holder.pid] : []);
  const sup = { loaded: options.loaded ?? false, pid: options.servicePid };
  let holder = options.holder ? { ...options.holder, started: "2026-12-29T10:00:00.000Z" } : undefined;
  const later: (() => Promise<void>)[] = [];
  const supervisor: Supervisor = {
    manager: options.platform === "linux" ? "systemd" : "launchd",
    unusable: async () => options.unusable,
    state: async () => ({ loaded: sup.loaded, ...(sup.pid ? { pid: sup.pid } : {}) }),
    load: async (file) => { asked.push(`load ${file} (${files.get(file) === CURRENT ? "current" : "other"})`); sup.loaded = true; },
    remove: async (removeFile) => {
      asked.push("remove");
      sup.loaded = false;
      if (sup.pid !== undefined) { alive.delete(sup.pid); if (holder?.pid === sup.pid) holder = undefined; sup.pid = undefined; }
      removeFile();
    },
    removeDetached: async (removeFile, defer) => { asked.push("remove detached"); removeFile(); defer(async () => { asked.push("deferred stop"); }); },
    restartDetached: async (file) => { asked.push(`restart ${file} (${files.get(file) === CURRENT ? "current" : "other"})`); },
    serviceOf: async () => options.owner,
    linger: async () => options.linger,
  };
  const fileIo: ServiceFiles = {
    read: (file) => (options.links?.includes(file) ? undefined : files.get(file)),
    linked: (file) => options.links?.includes(file) ?? false,
    write: (file, text) => { asked.push(`write ${file}`); files.set(file, text); },
    remove: (file) => { asked.push(`rm ${file}`); files.delete(file); },
  };
  let clock = 0;
  const deps: LoginServiceDeps = {
    platform: options.platform ?? "darwin", home: HOME, paths, house: HOUSE, supervisor, files: fileIo,
    services: async () => ({ user: options.services?.user ?? [], system: options.services?.system ?? [] }),
    holder: () => holder, alive: (pid) => alive.has(pid), onPath: (tool) => (options.tools ?? ["python3", "openssl"]).includes(tool),
    wait: async (ms) => { clock += ms; }, now: () => clock,
  };
  return { deps, files, asked, later, sup, alive, setHolder: (next: typeof holder) => { holder = next; } };
}

test("status, off: where its file would go, nothing loaded, no warnings", async () => {
  const { deps } = machine();
  const view = await createLoginService(deps).status();
  expect(view).toMatchObject({ manager: "launchd", file: PLIST, installed: false, loaded: false, elsewhere: [], missing: [], problems: [] });
  expect(view.commands?.stop).toBe(`launchctl bootout gui/$(id -u)/${SERVICE_LABEL}`);
});

test("install with nothing running writes the file and loads it; again, it changes nothing", async () => {
  const m = machine();
  const service = createLoginService(m.deps);
  const outcome = await service.install();
  expect(outcome).toMatchObject({ done: "installed", next: "start" });
  expect(m.asked).toEqual([`write ${PLIST}`, `load ${PLIST} (current)`]);
  expect(m.files.get(PLIST)).toBe(CURRENT);
  m.asked.length = 0;
  expect(await service.install()).toMatchObject({ done: "already" });
  expect(m.asked).toEqual([]); // idempotent: nothing written, nothing loaded
  // The same while the service runs Household: nothing restarted.
  const running = machine({ files: { [PLIST]: CURRENT }, loaded: true, servicePid: 41, holder: { pid: 41, holder: "daemon" } });
  expect(await createLoginService(running.deps).install()).toMatchObject({ done: "already", words: ["already on: Household runs under its login service"] });
  expect(running.asked).toEqual([]);
});

test("an outdated file (an older template, or one set up by hand) is rewritten and restarted through the service", async () => {
  for (const old of [CURRENT.replace("(template 1)", "(template 0)"), CURRENT.replace(/<!--[^\n]*\n/, "").replace("  <key>ExitTimeOut</key><integer>150</integer>\n", "")]) {
    const m = machine({ files: { [PLIST]: old }, loaded: true, servicePid: 41, holder: { pid: 41, holder: "daemon" } });
    const service = createLoginService(m.deps);
    const before = await service.status();
    expect(before).toMatchObject({ installed: true, outdated: true, household: { pid: 41, runs: "service" } });
    expect(await service.install()).toMatchObject({ done: "updated", next: "restart" });
    expect(m.asked).toEqual([`write ${PLIST}`, `restart ${PLIST} (current)`]);
  }
});

test("inside the daemon the service runs, a restart that stops it waits for its answer (deferred)", async () => {
  const m = machine({ files: { [PLIST]: CURRENT.replace("(template 1)", "(template 0)") }, loaded: true, servicePid: 41, holder: { pid: 41, holder: "daemon" } });
  const deferred: (() => Promise<void>)[] = [];
  const service = createLoginService({ ...m.deps, self: { pid: 41, stop: () => m.asked.push("self stop"), later: (work) => deferred.push(work) } });
  expect(await service.install()).toMatchObject({ done: "updated", next: "restart" });
  expect(m.asked).toEqual([`write ${PLIST}`]);
  await deferred[0]!();
  expect(m.asked).toEqual([`write ${PLIST}`, `restart ${PLIST} (current)`]);
});

test("a Household running outside the service: refused until confirmed, then the service loaded first and that one stopped", async () => {
  // Without the owner's word: nothing written, nothing loaded.
  const refused = machine({ holder: { pid: 77, holder: "daemon" } });
  await expect(createLoginService(refused.deps).install()).rejects.toThrow(TakeOverNeeded);
  expect(refused.asked).toEqual([]);
  // Inside the daemon (the admin's switch): it stops itself after its answer.
  const daemon = machine({ holder: { pid: 77, holder: "daemon" } });
  const deferred: (() => Promise<void>)[] = [];
  const own = createLoginService({ ...daemon.deps, self: { pid: 77, stop: () => daemon.asked.push("self stop"), later: (work) => deferred.push(work) } });
  const outcome = await own.install({ takeOver: true });
  expect(outcome).toMatchObject({ done: "installed", next: "take-over" });
  expect(outcome.words[1]).toBe("this Household stops now and starts again under the service in a minute or two; its bots keep running");
  expect(daemon.asked).toEqual([`write ${PLIST}`, `load ${PLIST} (current)`]);
  await deferred[0]!();
  expect(daemon.asked.at(-1)).toBe("self stop");
  // From the CLI: a verified stop of exactly that process, after the load.
  const cli = machine({ holder: { pid: 77, holder: "daemon" } });
  const stopped: number[] = [];
  const outside = createLoginService({ ...cli.deps, stopOther: async (holder) => { cli.asked.push(`stop ${holder.pid}`); stopped.push(holder.pid); return undefined; } });
  expect(await outside.install({ takeOver: true })).toMatchObject({ done: "installed", next: "take-over" });
  expect(cli.asked).toEqual([`write ${PLIST}`, `load ${PLIST} (current)`, "stop 77"]);
  // A stop refused (not verified): the service stays loaded, and the owner is told to stop that Household.
  const wary = machine({ holder: { pid: 77, holder: "daemon" } });
  const left = createLoginService({ ...wary.deps, stopOther: async () => "pid 77 doesn't look like Household now, so it was left alone" });
  await expect(left.install({ takeOver: true })).rejects.toThrow("the service is installed and loaded, but the Household running now (pid 77) was not stopped: pid 77 doesn't look like Household now, so it was left alone. Stop it yourself");
  expect(wary.sup.loaded).toBe(true);
});

test("something else runs Household: never a second service, whatever is confirmed", async () => {
  const other = (file: string, stateDir?: string): ServiceStop => ({ file, manager: "launchd", set: true, timeoutS: 150, restartsAlways: true, ...(stateDir ? { stateDir } : {}) });
  const cases = [
    { services: { system: [other("/Library/LaunchDaemons/local.household.plist", "/Users/household/.local/state/household")] } },
    { services: { user: [other(`${HOME}/Library/LaunchAgents/my.house.plist`)] } },
    { holder: { pid: 77, holder: "daemon" }, owner: "my.own.household" },
  ];
  const said: string[] = [];
  for (const each of cases) {
    const m = machine(each);
    const service = createLoginService(m.deps);
    const view = await service.status();
    expect(view.elsewhere.length).toBe(1);
    await service.install({ takeOver: true }).catch((error: Error) => said.push(error.message));
    expect(m.asked).toEqual([]);
  }
  expect(said).toEqual([
    "Household already runs under the system service /Library/LaunchDaemons/local.household.plist: one Household at a time, so no second service is installed. Keep managing it that way, or remove that one first",
    `Household already runs under the service ${HOME}/Library/LaunchAgents/my.house.plist: one Household at a time, so no second service is installed. Keep managing it that way, or remove that one first`,
    "Household already runs under the launchd service my.own.household: one Household at a time, so no second service is installed. Keep managing it that way, or remove that one first",
  ]);
  // Another Household's user service (a dev run on its own state folder) is not this one's.
  const dev = machine({ services: { user: [other(`${HOME}/Library/LaunchAgents/dev.plist`, "/tmp/dev-state")] } });
  expect((await createLoginService(dev.deps).status()).elsewhere).toEqual([]);
});

test("refused: another system, a checkout, no systemd user manager, a link at its place, a command holding the lock", async () => {
  const words = async (options: Parameters<typeof machine>[0], extra: Partial<LoginServiceDeps> = {}) => {
    const m = machine(options);
    return createLoginService({ ...m.deps, ...extra }).install({ takeOver: true }).then(() => "installed", (error: Error) => error.message);
  };
  expect(await words({ platform: "win32" })).toBe("Household runs as a login service on macOS (launchd) and Linux (systemd) only");
  expect(await words({}, { house: undefined })).toBe("this Household runs from a checkout: install a release with install.sh to run it as a login service");
  expect(await words({ platform: "linux", unusable: "no systemd user manager answers here" })).toBe("no systemd user manager answers here");
  expect(await words({ links: [PLIST] })).toBe(`${PLIST} is a link: Household never writes through it; remove it first`);
  expect(await words({ holder: { pid: 5, holder: "export" } })).toBe("`house export` is running (pid 5): wait for it to finish, then again");
});

test("remove from the CLI: stops it through its manager, waits for that Household to go, removes the file", async () => {
  const m = machine({ files: { [PLIST]: CURRENT }, loaded: true, servicePid: 41, holder: { pid: 41, holder: "daemon" } });
  const outcome = await createLoginService(m.deps).remove();
  expect(outcome.done).toBe("removed");
  expect(outcome.words).toEqual([`removed ${PLIST}: Household won't start when you log in`, "Household stopped (pid 41); `house start` runs it again"]);
  expect(m.asked).toEqual(["remove", `rm ${PLIST}`]);
  expect(m.files.has(PLIST)).toBe(false);
  // Nothing there: nothing to do.
  const none = machine();
  expect(await createLoginService(none.deps).remove()).toMatchObject({ done: "not-installed" });
  expect(none.asked).toEqual([]);
});

test("remove inside the daemon the service runs: the file goes now, the stop after the answer", async () => {
  const m = machine({ files: { [PLIST]: CURRENT }, loaded: true, servicePid: 41, holder: { pid: 41, holder: "daemon" } });
  const deferred: (() => Promise<void>)[] = [];
  const outcome = await createLoginService({ ...m.deps, self: { pid: 41, stop: () => {}, later: (work) => deferred.push(work) } }).remove();
  expect(outcome).toMatchObject({ done: "removed", next: "stop" });
  expect(m.asked).toEqual(["remove detached", `rm ${PLIST}`]);
  await deferred[0]!();
  expect(m.asked.at(-1)).toBe("deferred stop");
});

test("restart (after an update): an outdated file of its own rewritten, one set up by hand kept; not loaded: loaded", async () => {
  const ownOld = machine({ files: { [PLIST]: CURRENT.replace("(template 1)", "(template 0)") }, loaded: true, servicePid: 41, holder: { pid: 41, holder: "daemon" } });
  expect(await createLoginService(ownOld.deps).restart()).toMatchObject({ done: "restarting", next: "restart" });
  expect(ownOld.asked).toEqual([`write ${PLIST}`, `restart ${PLIST} (current)`]);
  const byHand = machine({ files: { [PLIST]: CURRENT.replace(/<!--[^\n]*\n/, "") }, loaded: true });
  await createLoginService(byHand.deps).restart();
  expect(byHand.asked).toEqual([`restart ${PLIST} (other)`]);
  const unloaded = machine({ files: { [PLIST]: CURRENT } });
  expect(await createLoginService(unloaded.deps).restart()).toMatchObject({ next: "start" });
  expect(unloaded.asked).toEqual([`load ${PLIST} (current)`]);
  const none = machine();
  expect(await createLoginService(none.deps).restart()).toMatchObject({ done: "not-installed" });
});

test("Linux: lingering off and tools its PATH lacks are in the status", async () => {
  const m = machine({ platform: "linux", linger: false, tools: ["openssl"] });
  const view = await createLoginService(m.deps).status();
  expect(view).toMatchObject({ manager: "systemd", file: `${HOME}/.config/systemd/user/household.service`, linger: false, missing: ["python3"] });
  expect(view.commands?.start).toBe("systemctl --user daemon-reload && systemctl --user enable --now household");
});

test("other config and state folders than the defaults go into the file, so the service runs this Household", async () => {
  const m = machine();
  const service = createLoginService({ ...m.deps, paths: { configFile: "/srv/hh/config/household.yaml", stateDir: "/srv/hh/state" } });
  await service.install();
  expect(m.files.get(PLIST)).toContain("<key>HOUSEHOLD_CONFIG_DIR</key><string>/srv/hh/config</string>");
  expect(m.files.get(PLIST)).toContain("<key>HOUSEHOLD_STATE_DIR</key><string>/srv/hh/state</string>");
});
