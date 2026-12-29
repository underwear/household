import { accessSync, constants, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { HouseholdError } from "../core/errors";
import {
  serviceCommands, serviceFile, serviceManagerOf, serviceMarked, servicePath, serviceUnit, serviceWarnings, readServiceText, SERVICE_LABEL, SERVICE_TOOLS, SYSTEMD_UNIT,
  type ServiceOutcome, type ServiceView,
} from "../core/login-service";
import { SERVICE_STOP_TIMEOUT_S } from "../core/stop-bounds";
import { lockHolder, pidState } from "../infra/instance-lock";
import { runCommand } from "../infra/process";
import { launchdSupervisor, serviceFiles, systemdSupervisor, type ServiceFiles, type Supervisor, type SupervisorState } from "../infra/service-supervisor";
import { checkedInstalledServices, checkedSystemServices, type ServiceStop } from "../infra/service-units";

/*
 * Household's login service: `house service status | install | remove | restart`. The admin and `GET /api/service`
 * only show it (`status`); every change runs in the CLI, which is never the process it stops: no hand-over from inside
 * the daemon, nothing deferred or detached. What it writes and checks is core/login-service.ts; launchctl, systemctl and
 * the file are infra/service-supervisor.ts.
 *
 * It refuses rather than tracks:
 * - one Household at a time: never beside another supervisor of Household (another service of this state folder, any
 *   system service of `house start`, a service that runs the Household of this state folder now as its own), nor while
 *   a service file or folder can't be read;
 * - only its own file (its marker line) is ever written over or removed, checked again at the very moment; nothing is
 *   done to a manager's job by its name when that file isn't there;
 * - a Household running outside the service is stopped only through its own API, with the owner's word, its lock waited
 *   for; if what follows fails, it is started again in the background: never nothing left running;
 * - `restart` (and so `house update`) acts only on affirmative evidence: its own file there, the job loaded, and the
 *   lock held by the very process the service runs; anything else is said, and nothing done;
 * - launchd never kills Household: a stop is `launchctl kill SIGTERM`, and a bootout only once that process is gone.
 */

export interface LoginServiceDeps {
  platform: string;
  /** The user's home, as the user database has it (where launchd and systemd look, and systemd's `%h`). */
  home: string;
  paths: { configFile: string; stateDir: string };
  /** The installed `house` (install.sh's `<install home>/bin/house`); none: a checkout, which is never installed as a service. */
  house?: string;
  /** None on a system with neither launchd nor systemd. */
  supervisor?: Supervisor;
  files: ServiceFiles;
  /** Every service of `house start` found (the user's, the system's), and the files or folders that couldn't be read. */
  services(): Promise<{ user: ServiceStop[]; system: ServiceStop[]; unchecked: string[] }>;
  /** Who holds this state folder's instance lock now, by the lock's own rules (`lockHolder`): live, this boot. */
  holder(): { pid: number; holder: string; started: string } | undefined;
  /** Whether `pid` is a live process of this user. */
  alive(pid: number): boolean;
  /** Whether `tool` is an executable in one of `dirs`. */
  onPath(tool: string, dirs: readonly string[]): boolean;
  /** For `ServiceView.commands`: launchd's domain. */
  uid?: number;
  /** Why it can't be changed from here, whatever else holds (the user's home can't be told). */
  unavailable?: string;
  /** Progress while something is waited for. */
  say?(line: string): void;
  wait?(ms: number): Promise<void>;
  now?(): number;
}

/** How the CLI stops a Household running outside the service, and starts it again if what follows fails. */
export interface TakeOver {
  /** The pid the owner confirmed: refused when another holds the lock now. */
  pid: number;
  /** Asks that Household to stop, through its own API (its graceful stop). */
  stop(): Promise<void>;
  /** Starts Household in the background, as onboarding does. */
  startAgain(): void;
}

const PROGRESS_MS = 15_000;
/** How long a stop may take: the stop's bound at the manager, and a margin. */
const STOP_WAIT_MS = (SERVICE_STOP_TIMEOUT_S + 20) * 1000;

export function createLoginService(deps: LoginServiceDeps) {
  const { home, paths, supervisor, files } = deps;
  const manager = serviceManagerOf(deps.platform);
  const file = manager ? serviceFile(manager, home) : undefined;
  const wait = deps.wait ?? ((ms: number) => Bun.sleep(ms));
  const now = deps.now ?? Date.now;
  /** The same folder (resolved, and its links followed when it exists). */
  const same = (a: string, b: string) => {
    if (resolve(a) === resolve(b)) return true;
    try { return realpathSync(a) === realpathSync(b); } catch { return false; }
  };
  const defaultConfig = join(home, ".config", "household"), defaultState = join(home, ".local", "state", "household");
  const configDir = resolve(paths.configFile, "..");
  /** The folders the service gives Household, only when not the defaults (infra/paths.ts). */
  const folders = {
    ...(same(configDir, defaultConfig) ? {} : { configDir }),
    ...(same(paths.stateDir, defaultState) ? {} : { stateDir: resolve(paths.stateDir) }),
  };
  const expected = () => (manager && deps.house ? serviceUnit({ manager, home, house: deps.house, ...folders }).text : undefined);
  const ownName = manager === "launchd" ? SERVICE_LABEL : SYSTEMD_UNIT;
  const thisState = (stateDir: string | undefined) => same(stateDir ?? defaultState, paths.stateDir);

  /** Waits until `done`, at most `limitMs`, saying `what` every 15 s; whether it came. */
  async function until(what: string, done: () => boolean | Promise<boolean>, limitMs: number): Promise<boolean> {
    const began = now();
    let tick = began + PROGRESS_MS;
    while (!(await done())) {
      if (now() - began >= limitMs) return false;
      if (now() >= tick) { deps.say?.(`${what} (${Math.round((now() - began) / 1000)} s)…`); tick = now() + PROGRESS_MS; }
      await wait(500);
    }
    return true;
  }

  async function look(): Promise<{ view: ServiceView; state: SupervisorState; text?: string }> {
    if (!manager || !supervisor || !file) {
      return { view: { kind: "missing", installed: false, outdated: false, problems: [], loaded: false, elsewhere: [], missing: [], unavailable: "Household runs as a login service on macOS (launchd) and Linux (systemd) only" }, state: { loaded: false } };
    }
    const present = files.present(file);
    const text = files.read(file);
    const kind = !present ? "missing" : text === undefined ? "unreadable" : serviceMarked(text) ? "ours" : "foreign";
    const settings = text === undefined ? undefined : readServiceText(manager, text, home);
    const state = await supervisor.state();
    const holder = deps.holder();
    const household: ServiceView["household"] = !holder ? undefined
      : holder.holder !== "daemon" ? { pid: holder.pid, runs: "command", command: holder.holder }
      : { pid: holder.pid, runs: state.pid === holder.pid ? "service" : "outside" };
    const found = await deps.services();
    const elsewhere = [
      ...found.user.filter((service) => service.file !== file && thisState(service.stateDir)).map((service) => `the service ${service.file}`),
      ...found.system.map((service) => `the system service ${service.file}`),
    ];
    // At run time too: the service that runs this state folder's Household as its own, when it isn't this one.
    if (household && household.runs !== "service") {
      const owner = await supervisor.supervisorOf(household.pid);
      if (owner && !(owner.scope === "user" && owner.name === ownName)) elsewhere.push(`the ${manager} ${owner.scope === "system" ? "system " : ""}service ${owner.name}`);
    }
    // Which Household its own file runs: this one's folders, or another's; one whose command can't be read can't be told.
    let mismatch: string | undefined;
    if (kind === "ours") {
      if (!settings?.program) mismatch = `${file}'s command isn't one Household writes, so which Household it runs can't be told: Household doesn't change it. Remove it by hand (stop the service, delete the file), then house service install`;
      else {
        const installed = { configDir: settings.configDir ?? defaultConfig, stateDir: settings.stateDir ?? defaultState };
        if (!same(installed.configDir, configDir) || !same(installed.stateDir, paths.stateDir)) {
          mismatch = `${file} runs the Household of config ${installed.configDir} and state ${installed.stateDir}, not this one (config ${configDir}, state ${paths.stateDir}): change it from that Household, run with the same HOUSEHOLD_CONFIG_DIR and HOUSEHOLD_STATE_DIR`;
        }
      }
    }
    const unusable = deps.unavailable ?? (deps.house ? await supervisor.unusable() : "this Household runs from a checkout: install a release with install.sh to run it as a login service");
    const linger = manager === "systemd" ? await supervisor.linger() : undefined;
    const want = expected();
    const view: ServiceView = {
      manager, file,
      ...(unusable ? { unavailable: unusable } : {}),
      kind, installed: kind === "ours",
      ...(kind === "foreign" && settings ? { handMade: true } : {}),
      outdated: kind === "ours" && want !== undefined && text !== want,
      ...(mismatch ? { mismatch } : {}),
      problems: settings ? serviceWarnings(settings) : [],
      loaded: state.loaded,
      ...(manager === "systemd" ? { enabled: state.enabled === true, active: state.active === true, failed: state.failed === true } : {}),
      ...(state.pid ? { pid: state.pid } : {}),
      ...(household ? { household } : {}),
      elsewhere,
      ...(found.unchecked.length ? { unchecked: found.unchecked } : {}),
      ...(linger === undefined ? {} : { linger }),
      missing: SERVICE_TOOLS.filter((tool) => !deps.onPath(tool, servicePath(manager))),
      commands: serviceCommands(manager, file, deps.uid),
    };
    return { view, state, ...(text === undefined ? {} : { text }) };
  }

  /**
   * Refuses what no change may go past, each with what to do instead: another system, a checkout, another supervisor of
   * Household, a file or folder that can't be read, a file at its place Household didn't write, another Household's
   * file, a command that holds the lock.
   */
  function refuse(view: ServiceView, what: "install" | "remove" | "restart"): asserts view is ServiceView & { manager: NonNullable<ServiceView["manager"]>; file: string } {
    if (!view.manager || !view.file || !supervisor) throw new HouseholdError(view.unavailable ?? "no login service here");
    if (what !== "remove" && view.unavailable) throw new HouseholdError(view.unavailable);
    if (what !== "remove" && view.elsewhere.length) {
      throw new HouseholdError(`Household already runs under ${view.elsewhere.join(" and ")}: one Household at a time. Keep managing it that way; to let Household's own service run it instead, remove that service the way it was set up (an administrator's, for a system service), then run this again`);
    }
    if (what !== "remove" && view.unchecked?.length) throw new HouseholdError(`${view.unchecked.join(", ")} can't be read here, so Household can't tell whether something else runs Household: nothing is done until it can (make it readable, or ask whoever set it up)`);
    if (view.kind === "foreign") {
      throw new HouseholdError(view.handMade
        ? `${view.file} is a service set up by hand: Household never replaces or removes a service it didn't write. Keep managing it yourself, or stop it and delete it, then run house service install`
        : `${view.file} is another program's file: Household never replaces or removes it. Move it away, then run this again`);
    }
    if (view.kind === "unreadable") throw new HouseholdError(`${view.file} can't be read as a service file (a link, or not a regular file): Household never writes through or removes it. Move it away, then run this again`);
    if (view.mismatch) throw new HouseholdError(view.mismatch);
    if (view.household?.runs === "command") throw new HouseholdError(`\`house ${view.household.command}\` is running (pid ${view.household.pid}): wait for it to finish, then run this again`);
  }

  /** Its own file, as Household's own: written only over its own, or where nothing is. */
  const write = (text: string) => files.write(file!, text, serviceMarked);

  /**
   * Stops what the service runs and waits until it is gone (launchd: SIGTERM, then its pid; systemd: `stop`); whether
   * it went. Nothing more is ever done while it still runs.
   */
  async function stopService(pid: number | undefined): Promise<boolean> {
    await supervisor!.stop();
    if (pid === undefined) return true;
    return until(`Household is stopping (pid ${pid}; a sign-in renewal may take up to two minutes to save)`, () => !deps.alive(pid), STOP_WAIT_MS);
  }

  async function install(takeOver?: TakeOver): Promise<ServiceOutcome> {
    const first = await look();
    refuse(first.view, "install");
    const running = first.view.household;
    let stopped = false;
    if (running?.runs === "outside") {
      if (!takeOver) throw new HouseholdError(`Household is running (pid ${running.pid}) outside the service: stop it, then run this again (from a terminal, house service install offers to stop it for you)`);
      if (takeOver.pid !== running.pid) throw new HouseholdError(`another Household (pid ${running.pid}) runs now than the one you confirmed (pid ${takeOver.pid}): nothing was done, run this again`);
      await takeOver.stop();
      const gone = await until(`Household is stopping (pid ${running.pid}; a sign-in renewal may take up to two minutes to save)`, () => deps.holder()?.pid !== running.pid, STOP_WAIT_MS);
      if (!gone) throw new HouseholdError(`Household (pid ${running.pid}) is still stopping: nothing else was done. Run this again once it has stopped (house status no longer finds it)`);
      stopped = true;
    }
    try {
      return await installStopped(stopped ? (await look()) : first, stopped ? running?.pid : undefined);
    } catch (error) {
      if (!stopped || !takeOver) throw error;
      // The Household that ran was stopped for this: never left with nothing running.
      takeOver.startAgain();
      throw new HouseholdError(`${(error as Error).message}. The Household that ran was started again in the background: nothing else changed`);
    }
  }

  /** The install proper, with no Household running outside the service (none ran, or the one that ran stopped). */
  async function installStopped({ view, state, text: current }: Awaited<ReturnType<typeof look>>, before: number | undefined): Promise<ServiceOutcome> {
    refuse(view, "install");
    if (view.household?.runs === "outside") throw new HouseholdError(`Household is running (pid ${view.household.pid}) outside the service: stop it, then run this again`);
    const text = expected()!;
    const changed = current !== text;
    const running = view.household?.runs === "service" ? view.household.pid : undefined;
    const supervised = view.manager === "systemd" ? state.enabled === true && state.active === true : state.loaded;
    const outcome = (done: ServiceOutcome["done"], next: ServiceOutcome["next"], words: string[]): ServiceOutcome =>
      ({ done, words, ...(next ? { next } : {}), ...((before ?? running) !== undefined ? { before: (before ?? running)! } : {}), view });
    if (!changed && supervised) return { done: "already", words: [running ? "already on: Household runs under its login service" : "already on: the service is loaded, and starts Household again shortly"], view };
    if (!changed) {
      // Its own file, current, not running: loaded and started (systemd: enabled too).
      await supervisor!.load(view.file);
      return outcome("installed", "start", [`loaded ${view.file}: Household starts now, and whenever you log in`]);
    }
    if (view.kind === "missing") {
      write(text);
      try {
        await supervisor!.load(view.file);
      } catch (error) {
        // Nothing left behind of a load that failed: the file it wrote goes.
        files.remove(view.file, (there) => there === text);
        throw error;
      }
      return outcome("installed", "start", [`installed ${view.file}: Household starts now, and whenever you log in`]);
    }
    // Its own older file: stopped (if it runs), unloaded, rewritten and loaded again; put back as it was if that fails.
    if (state.loaded && !(await stopService(running ?? state.pid))) {
      return { ...outcome("skipped", undefined, [`Household (pid ${running ?? state.pid}) is still stopping, so its service was left as it was: run this again once it has stopped`]), trouble: "Household didn't stop in time" };
    }
    if (state.loaded) await supervisor!.unload();
    write(text);
    await supervisor!.reread();
    try {
      await supervisor!.load(view.file);
    } catch (error) {
      if (current !== undefined) {
        write(current);
        await supervisor!.reread();
        await supervisor!.load(view.file).catch(() => {});
      }
      throw new HouseholdError(`${(error as Error).message}: its earlier settings were put back`);
    }
    return outcome("updated", running ? "restart" : "start", [`updated ${view.file}: Household starts with this release's settings`]);
  }

  async function remove(): Promise<ServiceOutcome> {
    const { view, state } = await look();
    if (!view.manager || !view.file || !supervisor) throw new HouseholdError(view.unavailable ?? "no login service here");
    // Never a manager's job by its name alone: without Household's own file at its place, nothing is done.
    if (view.kind === "missing") return { done: "not-installed", words: [view.loaded ? `nothing to remove: Household's file isn't at ${view.file}, so the job loaded under its name is left alone (${view.commands!.stop} stops it, if it is yours)` : "not installed: nothing to remove"], view };
    refuse(view, "remove");
    const running = view.household?.runs === "service" ? view.household.pid : undefined;
    if (state.loaded || view.active) {
      if (!(await stopService(running ?? state.pid))) {
        return { done: "skipped", words: [`Household (pid ${running ?? state.pid}) is still stopping, so its service was left as it is: run this again once it has stopped`], trouble: "Household didn't stop in time", view };
      }
      await supervisor.unload();
    }
    if (!files.remove(view.file, serviceMarked)) return { done: "skipped", words: [`${view.file} changed meanwhile to a file Household didn't write: it is left as it is`], trouble: "its file changed meanwhile", view };
    await supervisor.reread();
    return { done: "removed", ...(running === undefined ? {} : { next: "stop" as const, before: running }), words: [`removed ${view.file}: Household won't start when you log in`], view: (await look()).view };
  }

  async function restart(): Promise<ServiceOutcome> {
    const { view, state } = await look();
    if (!view.manager || !view.file || !supervisor) throw new HouseholdError(view.unavailable ?? "no login service here");
    const skip = (why: string) => ({ done: "skipped" as const, words: [why], view });
    if (view.kind === "missing") return { done: "not-installed", words: ["no login service of Household is installed: restart Household where it runs"], view };
    if (view.kind === "foreign") return skip(view.handMade ? "its service was set up by hand: restart it the way it was set up" : `${view.file} is another program's file: restart Household where it runs`);
    refuse(view, "restart");
    const household = view.household;
    if (household?.runs === "outside") return skip(`Household runs outside its service (pid ${household.pid}): restart it where it runs, or \`house service install\` to stop it and run it under the service`);
    if (!state.loaded) return skip("its service is not loaded (stopped by hand), so nothing is restarted: `house service install` loads it");
    if (household?.runs !== "service" || state.pid !== household.pid) return skip(`its service doesn't run this Household now${view.failed ? " (its last start failed)" : ""}, so nothing is restarted: \`house service status\` says what runs`);
    await supervisor.restart();
    return {
      done: "restarting", next: "restart", before: household.pid, view,
      words: ["Household restarts through its service", ...(view.outdated ? ["its settings are older than this release's: run `house service install` to update them"] : [])],
    };
  }

  /** What the CLI confirms a change by: who holds the lock now, and the process the service runs. */
  async function probe(): Promise<{ holder?: number; servicePid?: number; loaded: boolean }> {
    const holder = deps.holder();
    const state = supervisor ? await supervisor.state() : { loaded: false };
    return { ...(holder?.holder === "daemon" ? { holder: holder.pid } : {}), ...(state.pid ? { servicePid: state.pid } : {}), loaded: state.loaded };
  }

  return { status: async () => (await look()).view, install, remove, restart, probe, file };
}

export type LoginService = ReturnType<typeof createLoginService>;

/** Whether `tool` is an executable file in one of `dirs`. */
export const onPath = (tool: string, dirs: readonly string[]) => dirs.some((dir) => { try { accessSync(join(dir, tool), constants.X_OK); return true; } catch { return false; } });

/**
 * The user's home and name as the user database has them (what launchd and systemd use, whatever HOME says): `dscl`
 * on macOS, `getent passwd` on Linux. None when it can't be told (the login service then is unavailable).
 */
export async function accountOf(platform: string, uid: number, run: typeof runCommand = runCommand): Promise<{ home: string; user: string } | undefined> {
  if (platform === "darwin") {
    const name = (await run(["/usr/bin/id", "-un", String(uid)], { timeoutMs: 5_000 })).stdout.trim();
    if (!name) return undefined;
    const read = await run(["/usr/bin/dscl", ".", "-read", `/Users/${name}`, "NFSHomeDirectory"], { timeoutMs: 5_000 });
    const home = /NFSHomeDirectory:\s*(\/\S.*)$/m.exec(read.stdout)?.[1]?.trim();
    return read.ok && home ? { home, user: name } : undefined;
  }
  if (platform === "linux") {
    const read = await run(["getent", "passwd", String(uid)], { timeoutMs: 5_000 });
    const fields = read.stdout.trim().split(":");
    return read.ok && fields.length >= 7 && fields[5]?.startsWith("/") ? { home: fields[5], user: fields[0]! } : undefined;
  }
  return undefined;
}

/** The login service of this machine, with its real supervisor, files and lock: what the CLI and the daemon's status run. */
export async function machineLoginService(options: {
  platform: NodeJS.Platform;
  uid: number;
  paths: { configFile: string; stateDir: string };
  house?: string;
  /** Where to look when the user database can't say (it is then unavailable). */
  fallbackHome: string;
} & Pick<LoginServiceDeps, "say">): Promise<LoginService> {
  const account = await accountOf(options.platform, options.uid);
  const home = account?.home ?? options.fallbackHome;
  const manager = serviceManagerOf(options.platform);
  const supervisor = manager === "launchd" ? launchdSupervisor({ uid: options.uid }) : manager === "systemd" ? systemdSupervisor({ user: account?.user ?? "" }) : undefined;
  return createLoginService({
    platform: options.platform, home, paths: options.paths, uid: options.uid,
    ...(options.house ? { house: options.house } : {}),
    ...(account ? {} : { unavailable: "Household can't tell your home folder from the user database (dscl on macOS, getent on Linux), so it can't set up a login service from here" }),
    ...(options.say ? { say: options.say } : {}),
    supervisor,
    files: serviceFiles,
    services: async () => {
      const [user, system] = [await checkedInstalledServices(home, options.platform), await checkedSystemServices(options.platform)];
      return { user: user.found, system: system.found, unchecked: [...user.unchecked, ...system.unchecked] };
    },
    holder: () => lockHolder(options.paths.stateDir),
    alive: (pid) => pidState(pid) === "alive",
    onPath,
  });
}
