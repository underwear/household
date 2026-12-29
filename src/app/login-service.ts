import { accessSync, constants, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { HouseholdError } from "../core/errors";
import {
  serviceCommands, serviceFile, serviceManagerOf, serviceMarked, servicePath, serviceUnit, serviceWarnings, readServiceText, SERVICE_LABEL, SERVICE_TOOLS, SYSTEMD_UNIT, launchdLog,
  type ServiceOutcome, type ServiceView,
} from "../core/login-service";
import { lockHolder, pidState } from "../infra/instance-lock";
import { launchdSupervisor, serviceFiles, systemdSupervisor, type Running, type ServiceFiles, type Supervisor, type SupervisorState } from "../infra/service-supervisor";
import { checkedSystemServices, installedServices, type ServiceStop } from "../infra/service-units";

/*
 * Household's login service (`house service install | remove | status | restart`, the admin's "Run Household when you
 * log in"): one implementation, which the daemon's `/api/service` routes and the CLI both run (the CLI itself when
 * Household doesn't answer, and always for `restart`, which `house update` runs from the new release). What it writes
 * and checks is core/login-service.ts; launchctl, systemctl and the file are infra/service-supervisor.ts.
 *
 * It refuses rather than tracks:
 * - one Household at a time: never beside another supervisor of Household (another service of this state folder, any
 *   system service of `house start`, a service that runs the Household of this state folder now as its own), nor while
 *   a system service file can't be told;
 * - only its own files (its marker comment) are ever written over or removed: one of another program's, one set up by
 *   hand, or one that can't be read stays as it is, and the change is refused;
 * - no signal to any process: a Household running outside the service is handed over only by itself (inside the daemon,
 *   asked over its API, its own graceful stop once its answer has gone out); one that can't be asked is refused;
 * - `restart` (and so `house update`) never loads a service the owner unloaded, never starts one beside a Household
 *   running outside it, and never changes which config and state folders the service gives Household.
 * Every change runs alone (one at a time, whoever asks), and work deferred past an answer runs only if no change came
 * since and what it was for still holds.
 */

/** The daemon's own process, when the service runs inside it: its pid, and how it stops itself (as a signal does). */
export interface ServiceSelf { pid: number; stop(): void }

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
  /** Every service of `house start` found: the user's and the system's, and the system's files that couldn't be told. */
  services(): Promise<{ user: ServiceStop[]; system: ServiceStop[]; unchecked: string[] }>;
  /** Who holds this state folder's instance lock now, by the lock's own rules (`lockHolder`): live, this boot. */
  holder(): { pid: number; holder: string; started: string } | undefined;
  /** Whether `tool` is an executable in one of `dirs`. */
  onPath(tool: string, dirs: readonly string[]): boolean;
  /** For `ServiceView.commands`: launchd's domain. */
  uid?: number;
  /** Inside the daemon: its own process. */
  self?: ServiceSelf;
  /** Progress, while a step outside this process is waited for (the CLI). */
  say?(line: string): void;
  /** Where deferred work says what came of it (the daemon's log). */
  log?(line: string): void;
  now?(): number;
}

/** An install that would hand over a Household running outside the service, not confirmed for that very Household (`takeOver`, `pid`). */
export class TakeOverNeeded extends HouseholdError {
  constructor(readonly pid: number) {
    super(`Household is running (pid ${pid}) outside the service. Installing stops it and starts it again under the service (its bots keep running): confirm to go on`);
  }
}

/** What a change came to, and the work to run once its answer has gone out (inside the daemon), if any. */
export type ServiceChange = ServiceOutcome & { after?: () => void };

const PROGRESS_MS = 15_000;

export function createLoginService(deps: LoginServiceDeps) {
  const { home, paths, supervisor, files } = deps;
  const manager = serviceManagerOf(deps.platform);
  const file = manager ? serviceFile(manager, home) : undefined;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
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
  /** Whether a service gives Household this state folder. */
  const thisState = (stateDir: string | undefined) => same(stateDir ?? defaultState, paths.stateDir);

  /** One change at a time, whoever asks (the admin, the CLI, work deferred past an answer). */
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
    queue = run.catch(() => {});
    return run;
  };
  /** Raised by every change: work deferred by an earlier one no longer runs. */
  let generation = 0;
  /** Work to run after an answer: alone, only if no change came since, and what it says came of it logged. */
  const deferred = (what: string, work: () => Promise<void>): (() => void) => {
    const asked = generation;
    return () => {
      void exclusive(async () => {
        if (generation !== asked) { log(`${what}: not done, another change came since`); return; }
        await work();
      }).catch((error: unknown) => log(`${what} failed: ${(error as Error).message}`));
    };
  };

  /** Waits for a step outside this process (a helper, systemd's job), saying so every 15 s; its exit code. */
  async function settle(running: Running, what: string): Promise<number> {
    const began = now();
    const timer = setInterval(() => deps.say?.(`${what} (${Math.round((now() - began) / 1000)} s)…`), PROGRESS_MS);
    try { return await running.exited; } finally { clearInterval(timer); }
  }

  /** What `settle`'s exit code says went wrong; none for 0. */
  const trouble = (code: number) => (code === 0 ? undefined
    : code === 2 ? "Household didn't stop in time, so its service was left as it was"
    : code === 3 ? "Household couldn't be asked to stop through its service, so the service was left as it was"
    : `its service couldn't be loaded again: ${serviceCommands(manager!, file!, deps.uid).start}`);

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
    const installed = settings ? { configDir: settings.configDir ?? defaultConfig, stateDir: settings.stateDir ?? defaultState } : undefined;
    const otherDirs = installed && (kind === "ours" || settings) && (!same(installed.configDir, configDir) || !same(installed.stateDir, paths.stateDir))
      ? { ...(settings?.configDir ? { configDir: settings.configDir } : {}), ...(settings?.stateDir ? { stateDir: settings.stateDir } : {}) } : undefined;
    const unusable = deps.house ? await supervisor.unusable() : "this Household runs from a checkout: install a release with install.sh to run it as a login service";
    const linger = manager === "systemd" ? await supervisor.linger() : undefined;
    const want = expected();
    const view: ServiceView = {
      manager, file,
      ...(unusable ? { unavailable: unusable } : {}),
      kind, installed: kind === "ours",
      ...(kind === "foreign" && settings ? { handMade: true } : {}),
      outdated: kind === "ours" && want !== undefined && text !== want,
      ...(otherDirs ? { otherDirs } : {}),
      problems: kind === "ours" || kind === "foreign" && settings ? (settings ? serviceWarnings(settings) : [`${file} doesn't run house start`]) : [],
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
   * Refuses what no change may go past: another system, a checkout (for an install), another supervisor of Household or
   * a system file that can't be told, a file at its place that isn't Household's own, another Household's folders, a
   * command that holds the lock.
   */
  function refuse(view: ServiceView, what: "install" | "remove" | "restart"): asserts view is ServiceView & { manager: NonNullable<ServiceView["manager"]>; file: string } {
    if (!view.manager || !view.file || !supervisor) throw new HouseholdError(view.unavailable ?? "no login service here");
    if (what !== "remove" && view.unavailable) throw new HouseholdError(view.unavailable);
    if (what !== "remove" && view.elsewhere.length) {
      throw new HouseholdError(`Household already runs under ${view.elsewhere.join(" and ")}: one Household at a time, so no second service is ${what === "install" ? "installed" : "started"}. Keep managing it that way, or remove that one first`);
    }
    if (what === "install" && view.unchecked?.length) throw new HouseholdError(`${view.unchecked.join(", ")} can't be read here, so Household can't tell whether it runs Household: nothing is installed until it can`);
    if (view.kind === "foreign") {
      throw new HouseholdError(view.handMade
        ? `${view.file} is a service set up by hand: Household never replaces or removes a service it didn't write. Keep managing it yourself, or stop it and delete it, then run house service install`
        : `${view.file} is another program's file: Household never replaces or removes it. Move it away first`);
    }
    if (view.kind === "unreadable") throw new HouseholdError(`${view.file} can't be read as a service file (a link, or not a regular file): Household never writes through or removes it. Move it away first`);
    if (view.otherDirs) throw new HouseholdError(`${view.file} runs the Household of other folders (${Object.values(view.otherDirs).join(", ")}) than this one's: change it from that Household, with the same HOUSEHOLD_CONFIG_DIR and HOUSEHOLD_STATE_DIR`);
    if (view.household?.runs === "command") throw new HouseholdError(`\`house ${view.household.command}\` is running (pid ${view.household.pid}): wait for it to finish, then run this again`);
  }

  /** Is this very process the one the service runs (asked from inside the daemon the service started)? */
  const isSelf = (pid: number | undefined) => deps.self !== undefined && pid === deps.self.pid;

  /**
   * Restarts the service: with its file as it is, its process's own graceful stop; with a changed file, a reload that
   * stops `pid` first. Deferred past the answer when `pid` is this very process; else waited for here.
   */
  async function restartThrough(view: ServiceView, changed: boolean, pid: number | undefined, words: string[]): Promise<ServiceChange> {
    const step = () => (changed || pid === undefined ? supervisor!.reload(view.file!, pid) : supervisor!.restart());
    const before = view.household?.pid;
    if (isSelf(pid)) return { done: changed ? "updated" : "restarting", next: "restart", ...(before === undefined ? {} : { before }), words, view, after: deferred("restart through the login service", async () => { await step(); }) };
    const code = await settle(await step(), "Household is restarting through its service");
    const problem = trouble(code);
    return { done: changed ? "updated" : "restarting", next: "restart", ...(before === undefined ? {} : { before }), words, ...(problem ? { trouble: problem } : {}), view: (await look()).view };
  }

  async function install({ takeOver = false, pid }: { takeOver?: boolean; pid?: number } = {}): Promise<ServiceChange> {
    return exclusive(async () => {
      generation++;
      const { view, state, text: current } = await look();
      refuse(view, "install");
      const text = expected()!;
      const changed = current !== text;
      const running = view.household;
      if (running?.runs === "outside") {
        // Confirmed for this very Household, and asked of it: it stops itself; nothing else is ever signalled.
        if (!takeOver || (pid !== undefined && pid !== running.pid)) throw new TakeOverNeeded(running.pid);
        if (!isSelf(running.pid)) throw new HouseholdError(`Household is running (pid ${running.pid}) but can't be asked to hand itself over from here: stop it (Ctrl-C where it runs), then run this again`);
      }
      if (changed) files.write(view.file, text);
      const supervised = view.manager === "systemd" ? state.enabled === true && state.active === true : state.loaded;
      if (running?.runs === "service") {
        if (changed) return restartThrough(view, true, running.pid, [`updated ${view.file}: Household restarts through its service to use it`]);
        if (view.manager === "systemd" && !state.enabled) {
          await supervisor!.load(view.file);
          return { done: "updated", words: ["enabled: Household now starts when you log in"], view: (await look()).view };
        }
        return { done: "already", words: ["already on: Household runs under its login service"], view };
      }
      if (running?.runs === "outside") {
        // The service first, its start asked for (systemd: enabled and started; launchd: loaded): its Household waits on
        // the instance lock until this one is gone. A launchd job already loaded with an older file is reloaded after
        // the answer, before this one stops; never this one stopped while nothing is set to start it.
        const reloadFirst = view.manager === "launchd" && state.loaded && changed;
        if (view.manager === "systemd" || !state.loaded) await supervisor!.load(view.file);
        const self = deps.self!;
        return {
          done: "installed", next: "take-over", before: running.pid, view: (await look()).view,
          words: [`installed ${view.file}`, "this Household stops now and starts again under the service in a minute or two; its bots keep running"],
          after: deferred("hand-over to the login service", async () => {
            if (reloadFirst) {
              const code = await (await supervisor!.reload(view.file, undefined)).exited;
              if (code !== 0) { log(`not handed over: ${trouble(code)}`); return; }
            }
            // Still what it was for: Household's own file, its service set to start, and this process outside it.
            const { view: after, state: now } = await look();
            const set = after.manager === "systemd" ? now.enabled === true : now.loaded;
            if (after.kind !== "ours" || !set || after.household?.pid !== self.pid || after.household.runs !== "outside") { log("not handed over: the service changed since"); return; }
            self.stop();
          }),
        };
      }
      if (supervised && !changed) {
        return { done: "already", words: ["already on: the service is loaded, and starts Household again shortly"], view };
      }
      if (state.loaded && changed && (view.manager === "launchd" || state.active)) return restartThrough(view, true, state.pid, [`updated ${view.file}: the service restarts with it`]);
      await supervisor!.load(view.file);
      return { done: "installed", next: "start", words: [`${changed ? "installed" : "loaded"} ${view.file}: Household starts now, and whenever you log in`], view: (await look()).view };
    });
  }

  async function remove(): Promise<ServiceChange> {
    return exclusive(async () => {
      generation++;
      const { view } = await look();
      refuse(view, "remove");
      if (view.kind === "missing" && !view.loaded) return { done: "not-installed", words: ["not installed: nothing to remove"], view };
      // Only Household's own file, read again as it goes.
      const removeFile = () => { const now = files.read(view.file); if (now !== undefined && serviceMarked(now)) files.remove(view.file); };
      const running = view.household?.runs === "service" ? view.household.pid : undefined;
      await supervisor!.forget(removeFile);
      if (isSelf(running)) {
        return {
          done: "removed", next: "stop", before: running, view: { ...view, kind: "missing", installed: false },
          words: [`removed ${view.file}: Household stops now and won't start when you log in; \`house start\` runs it again`],
          after: deferred("removal of the login service", async () => { await supervisor!.unload(running); }),
        };
      }
      const code = await settle(await supervisor!.unload(running ?? view.pid), "Household is stopping (a sign-in renewal may take up to two minutes to save)");
      const problem = trouble(code);
      return {
        done: "removed", ...(running === undefined ? {} : { next: "stop" as const, before: running }), ...(problem ? { trouble: problem } : {}),
        words: [`removed ${view.file}: Household won't start when you log in`], view: (await look()).view,
      };
    });
  }

  async function restart(): Promise<ServiceChange> {
    return exclusive(async () => {
      generation++;
      const { view, state } = await look();
      if (!view.manager || !view.file || !supervisor) throw new HouseholdError(view.unavailable ?? "no login service here");
      if (view.kind === "missing") return { done: "not-installed", words: ["no login service of Household is installed: restart Household where it runs"], view };
      if (view.kind === "foreign" && view.handMade) return { done: "skipped", words: ["its service was set up by hand: restart it yourself"], view };
      refuse(view, "restart");
      if (view.household?.runs === "outside") return { done: "skipped", words: [`Household runs outside its service (pid ${view.household.pid}): restart it yourself, or \`house service install\` to hand it over`], view };
      // Never loaded or started here: a service the owner stopped stays stopped.
      if (!state.loaded) return { done: "skipped", words: ["its service is not loaded (stopped by hand), so Household isn't restarted through it: `house service install` loads it"], view };
      const text = expected();
      const changed = view.outdated && text !== undefined;
      if (changed) files.write(view.file, text);
      const words = [...(changed ? [`updated ${view.file} to this release's settings`] : []), "Household restarts through its service"];
      return restartThrough(view, changed, view.household?.runs === "service" ? view.household.pid : state.pid, words);
    });
  }

  /** What the CLI watches while it waits: who holds the lock now, and the process the service runs. */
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

/** The user's home and name as the user database has them (what launchd and systemd use), else the environment's. */
export function accountOf(env: Record<string, string | undefined>): { home: string; user: string } {
  try {
    const info = userInfo();
    return { home: info.homedir, user: info.username };
  } catch { return { home: homedir(), user: env.USER ?? "" }; }
}

/** The login service of this machine, with its real supervisor, files and lock: what the daemon and the CLI run. */
export function machineLoginService(options: {
  platform: NodeJS.Platform;
  home: string;
  user: string;
  uid: number;
  paths: { configFile: string; stateDir: string };
  house?: string;
} & Pick<LoginServiceDeps, "self" | "say" | "log">): LoginService {
  const manager = serviceManagerOf(options.platform);
  const supervisor = manager === "launchd" ? launchdSupervisor({ uid: options.uid, log: launchdLog(options.home) })
    : manager === "systemd" ? systemdSupervisor({ user: options.user }) : undefined;
  return createLoginService({
    ...options,
    supervisor,
    files: serviceFiles,
    services: async () => {
      const system = await checkedSystemServices(options.platform);
      return { user: await installedServices(options.home, options.platform), system: system.found, unchecked: system.unchecked };
    },
    holder: () => lockHolder(options.paths.stateDir),
    onPath,
  });
}

/** Whether `pid` is a live process of this user (the CLI's waits). */
export const alive = (pid: number) => pidState(pid) === "alive";
