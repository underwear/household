import { accessSync, constants } from "node:fs";
import { join, resolve } from "node:path";
import { HouseholdError } from "../core/errors";
import {
  serviceCommands, serviceFile, serviceManagerOf, servicePath, serviceUnit, serviceWarnings, readServiceText, SERVICE_LABEL, SERVICE_TOOLS, SYSTEMD_UNIT, launchdLog,
  type ServiceOutcome, type ServiceView,
} from "../core/login-service";
import { SERVICE_STOP_TIMEOUT_S } from "../core/stop-bounds";
import { lockHolder, pidState } from "../infra/instance-lock";
import { launchdSupervisor, serviceFiles, systemdSupervisor, type ServiceFiles, type Supervisor } from "../infra/service-supervisor";
import { installedServices, systemServices, type ServiceStop } from "../infra/service-units";

/*
 * Household's login service (`house service install | remove | status | restart`, the admin's "Run Household when you
 * log in"): one implementation, which the daemon's `/api/service` routes and the CLI both run (the CLI directly when
 * Household doesn't answer, and always for `restart`, which `house update` runs from the new release). What it writes
 * and checks is core/login-service.ts; launchctl, systemctl and the file are infra/service-supervisor.ts.
 *
 * Its guarantees, every one decided here:
 * - one Household at a time: never installed beside another supervisor of Household (another service of this
 *   Household's, a system service, the service that runs the Household of this state folder now), and the hand-over of
 *   one running outside the service is the service loaded first, then that one stopped (its own graceful stop, or a
 *   verified SIGTERM of exactly its process): the instance lock keeps the service's copy waiting until it is gone;
 * - a step that stops the service's own process (a removal or restart asked from inside the daemon it runs) is handed to
 *   what outlives it (a detached helper, systemd's job queue), and only after its answer;
 * - idempotent: the same file loaded is left as it is; an outdated one is rewritten and restarted through the service.
 */

/** The daemon's own process, when the service runs inside it: its pid, how it stops itself, and work deferred past an answer. */
export interface ServiceSelf {
  pid: number;
  /** Stops the daemon as a signal does (its whole graceful stop). */
  stop(): void;
  /** Runs `work` a moment after the answer under way has gone out. */
  later(work: () => Promise<void>): void;
}

export interface LoginServiceDeps {
  platform: string;
  home: string;
  paths: { configFile: string; stateDir: string };
  /** The installed `house` (install.sh's `<install home>/bin/house`); none: a checkout, which is never installed as a service. */
  house?: string;
  /** None on a system with neither launchd nor systemd. */
  supervisor?: Supervisor;
  files: ServiceFiles;
  /** Every service of `house start` found: the user's (launchd agents, systemd user units) and the system's. */
  services(): Promise<{ user: ServiceStop[]; system: ServiceStop[] }>;
  /** Who holds this state folder's instance lock now (`lockHolder`). */
  holder(): { pid: number; holder: string; started: string } | undefined;
  /** Whether `pid` is a live process of this user. */
  alive(pid: number): boolean;
  /** Whether `tool` is an executable in one of `dirs`. */
  onPath(tool: string, dirs: readonly string[]): boolean;
  /** For `ServiceView.commands`: launchd's domain. */
  uid?: number;
  /** Inside the daemon: its own process. */
  self?: ServiceSelf;
  /**
   * Outside the daemon (the CLI): stops the Household that holds the lock (`holder`), verified to be exactly that
   * process; none when it stopped, else why it wasn't (said to the owner).
   */
  stopOther?(holder: { pid: number; started: string }): Promise<string | undefined>;
  /** Progress, while a stop is waited for. */
  say?(line: string): void;
  wait?(ms: number): Promise<void>;
  now?(): number;
}

/** An install that would stop a Household running outside the service, not confirmed (`takeOver`). */
export class TakeOverNeeded extends HouseholdError {
  constructor(readonly pid: number) {
    super(`Household is running (pid ${pid}) outside the service. Installing stops it and starts it again under the service (its bots keep running): confirm to go on`);
  }
}

const PROGRESS_MS = 15_000;

export function createLoginService(deps: LoginServiceDeps) {
  const { home, paths, supervisor, files } = deps;
  const manager = serviceManagerOf(deps.platform);
  const file = manager ? serviceFile(manager, home) : undefined;
  const wait = deps.wait ?? ((ms: number) => Bun.sleep(ms));
  const now = deps.now ?? Date.now;
  /** The folders the service gives Household, only when not the defaults (infra/paths.ts). */
  const configDir = resolve(paths.configFile, "..");
  const folders = {
    ...(configDir === join(home, ".config", "household") ? {} : { configDir }),
    ...(resolve(paths.stateDir) === join(home, ".local", "state", "household") ? {} : { stateDir: resolve(paths.stateDir) }),
  };
  const expected = () => (manager && deps.house ? serviceUnit({ manager, home, house: deps.house, ...folders }).text : undefined);
  const ownName = manager === "launchd" ? SERVICE_LABEL : SYSTEMD_UNIT;
  /** Whether a service gives Household this state folder. */
  const ours = (stateDir: string | undefined) => resolve(stateDir ?? join(home, ".local", "state", "household")) === resolve(paths.stateDir);

  async function status(): Promise<ServiceView> {
    if (!manager || !supervisor || !file) return { installed: false, ours: false, outdated: false, problems: [], loaded: false, elsewhere: [], missing: [], unavailable: "Household runs as a login service on macOS (launchd) and Linux (systemd) only" };
    const text = files.read(file);
    const linked = files.linked(file);
    const settings = text === undefined ? undefined : readServiceText(manager, text, home);
    const want = expected();
    const state = await supervisor.state();
    const holder = deps.holder();
    const live = holder && deps.alive(holder.pid) ? holder : undefined;
    const household: ServiceView["household"] = !live ? undefined
      : live.holder !== "daemon" ? { pid: live.pid, runs: "command", command: live.holder }
      : { pid: live.pid, runs: state.pid === live.pid ? "service" : "outside" };
    const found = await deps.services();
    const elsewhere = [
      ...found.user.filter((service) => service.file !== file && ours(service.stateDir)).map((service) => `the service ${service.file}`),
      ...found.system.map((service) => `the system service ${service.file}`),
    ];
    // The Household running now, when another service of this manager runs it (one of another name, a system job).
    if (household?.runs === "outside") {
      const owner = await supervisor.serviceOf(household.pid);
      if (owner && owner !== ownName) elsewhere.push(`the ${manager} service ${owner}`);
    }
    const unusable = deps.house ? await supervisor.unusable() : "this Household runs from a checkout: install a release with install.sh to run it as a login service";
    const linger = manager === "systemd" ? await supervisor.linger() : undefined;
    return {
      manager, file,
      ...(unusable ? { unavailable: unusable } : {}),
      installed: text !== undefined || linked,
      ours: settings?.template !== undefined,
      outdated: text !== undefined && want !== undefined && text !== want,
      problems: [
        ...(linked ? [`${file} is a link: Household never writes through it; remove it to install Household's own`] : []),
        ...(text !== undefined && !settings ? [`${file} doesn't run house start`] : []),
        ...(settings ? serviceWarnings(settings) : []),
      ],
      loaded: state.loaded,
      ...(state.pid ? { pid: state.pid } : {}),
      ...(household ? { household } : {}),
      elsewhere,
      ...(linger === undefined ? {} : { linger }),
      missing: SERVICE_TOOLS.filter((tool) => !deps.onPath(tool, servicePath(manager))),
      commands: serviceCommands(manager, file, deps.uid),
    };
  }

  /** Refuses what no install or removal may go past: another system, another supervisor of Household, a link. */
  function refuse(view: ServiceView, what: "install" | "remove"): asserts view is ServiceView & { manager: NonNullable<ServiceView["manager"]>; file: string } {
    if (!view.manager || !view.file || !supervisor) throw new HouseholdError(view.unavailable ?? "no login service here");
    if (what === "install" && view.unavailable) throw new HouseholdError(view.unavailable);
    if (what === "install" && view.elsewhere.length) {
      throw new HouseholdError(`Household already runs under ${view.elsewhere.join(" and ")}: one Household at a time, so no second service is installed. Keep managing it that way, or remove that one first`);
    }
    if (files.linked(view.file)) throw new HouseholdError(`${view.file} is a link: Household never writes through it; remove it first`);
    if (view.household?.runs === "command") throw new HouseholdError(`\`house ${view.household.command}\` is running (pid ${view.household.pid}): wait for it to finish, then again`);
  }

  /** `work`, and a line every 15 s while it runs (a timer cleared at its end: nothing keeps the CLI waiting after it). */
  async function saying<T>(what: string, work: Promise<T>): Promise<T> {
    const began = now();
    const timer = setInterval(() => deps.say?.(`${what} (${Math.round((now() - began) / 1000)} s)…`), PROGRESS_MS);
    try { return await work; } finally { clearInterval(timer); }
  }

  /** Waits until `pid` is gone, at most the service's stop bound; whether it went. */
  async function gone(pid: number): Promise<boolean> {
    const until = now() + SERVICE_STOP_TIMEOUT_S * 1000;
    let next = now() + PROGRESS_MS;
    while (deps.alive(pid)) {
      if (now() >= until) return false;
      if (now() >= next) { deps.say?.(`Household is still stopping (pid ${pid})…`); next = now() + PROGRESS_MS; }
      await wait(500);
    }
    return true;
  }

  /** Restarts the service with its file as it is now: deferred past the answer when the service runs this very process. */
  async function restartThrough(view: ServiceView): Promise<void> {
    const own = deps.self && view.household?.runs === "service" && view.household.pid === deps.self.pid;
    if (own) deps.self!.later(() => supervisor!.restartDetached(file!));
    else await supervisor!.restartDetached(file!);
  }

  async function install({ takeOver = false }: { takeOver?: boolean } = {}): Promise<ServiceOutcome> {
    const view = await status();
    refuse(view, "install");
    const text = expected()!;
    const changed = files.read(view.file) !== text;
    const running = view.household;
    if (running?.runs === "outside" && !takeOver) throw new TakeOverNeeded(running.pid);
    if (changed) files.write(view.file, text);
    const after = async () => status();
    if (running?.runs === "service") {
      if (!changed) return { done: "already", words: ["already on: Household runs under its login service"], view };
      await restartThrough(view);
      return { done: "updated", next: "restart", words: [`updated ${view.file}: Household restarts through its service to use it`], view: await after() };
    }
    if (running?.runs === "outside") {
      // The service first: its Household waits on the instance lock until the one running now is gone, then starts
      // (KeepAlive, Restart=always). Never the other way round, which would leave no Household if loading failed.
      if (!view.loaded) await supervisor!.load(view.file);
      else if (changed) await supervisor!.restartDetached(view.file);
      const words = [`installed ${view.file}`];
      if (deps.self && running.pid === deps.self.pid) {
        deps.self.later(async () => deps.self!.stop());
        words.push("this Household stops now and starts again under the service in a minute or two; its bots keep running");
      } else {
        const holder = deps.holder();
        const why = holder && holder.pid === running.pid ? await (deps.stopOther?.(holder) ?? Promise.resolve("it can't be stopped from here")) : undefined;
        if (why) throw new HouseholdError(`the service is installed and loaded, but the Household running now (pid ${running.pid}) was not stopped: ${why}. Stop it yourself (Ctrl-C where it runs): the service starts Household once it is gone`);
        words.push(`stopped the Household that ran outside it (pid ${running.pid}); the service starts it again shortly; its bots keep running`);
      }
      return { done: "installed", next: "take-over", words, view: await after() };
    }
    if (view.loaded) {
      if (!changed) return { done: "already", words: ["already on: the service is loaded, and starts Household again shortly"], view };
      await supervisor!.restartDetached(view.file);
      return { done: "updated", next: "restart", words: [`updated ${view.file}: the service restarts with it`], view: await after() };
    }
    await supervisor!.load(view.file);
    return { done: "installed", next: "start", words: [`${changed ? "installed" : "loaded"} ${view.file}: Household starts now, and whenever you log in`], view: await after() };
  }

  async function remove(): Promise<ServiceOutcome> {
    const view = await status();
    refuse(view, "remove");
    if (!view.installed && !view.loaded) return { done: "not-installed", words: ["not installed: nothing to remove"], view };
    const removeFile = () => files.remove(view.file);
    const running = view.household?.runs === "service" ? view.household.pid : undefined;
    if (deps.self && running === deps.self.pid) {
      // This very process is the service's: its file goes now, the stop after this answer (outside this process).
      await supervisor!.removeDetached(removeFile, deps.self.later);
      return { done: "removed", next: "stop", words: [`removed ${view.file}: Household stops now and won't start when you log in; \`house start\` runs it again`], view: { ...view, installed: false, loaded: false } };
    }
    await saying("Household is stopping (a sign-in renewal may take up to two minutes to save)", supervisor!.remove(removeFile));
    const words = [`removed ${view.file}: Household won't start when you log in`];
    if (running !== undefined) words.push((await gone(running)) ? `Household stopped (pid ${running}); \`house start\` runs it again` : `Household (pid ${running}) is still stopping`);
    return { done: "removed", words, view: await status() };
  }

  async function restart(): Promise<ServiceOutcome> {
    const view = await status();
    if (!view.installed || !view.manager || !view.file || !supervisor) return { done: "not-installed", words: ["no login service of Household is installed: restart Household where it runs"], view };
    if (view.unavailable) throw new HouseholdError(view.unavailable);
    const text = expected();
    const words: string[] = [];
    // An outdated file of `house service install` is rewritten first; one set up by hand is restarted as it is.
    if (view.ours && view.outdated && text !== undefined && !files.linked(view.file)) {
      files.write(view.file, text);
      words.push(`updated ${view.file} to this release's settings`);
    }
    if (!view.loaded) {
      await supervisor.load(view.file);
      return { done: "restarting", next: "start", words: [...words, "loaded the service: Household starts now"], view: await status() };
    }
    await restartThrough(view);
    return { done: "restarting", next: "restart", words: [...words, "Household restarts through its service"], view };
  }

  return { status, install, remove, restart, file };
}

export type LoginService = ReturnType<typeof createLoginService>;

/** Whether `tool` is an executable file in one of `dirs`. */
export const onPath = (tool: string, dirs: readonly string[]) => dirs.some((dir) => { try { accessSync(join(dir, tool), constants.X_OK); return true; } catch { return false; } });

/** The login service of this machine, with its real supervisor, files and lock: what the daemon and the CLI run. */
export function machineLoginService(options: {
  platform: NodeJS.Platform;
  home: string;
  user: string;
  uid: number;
  paths: { configFile: string; stateDir: string };
  house?: string;
} & Pick<LoginServiceDeps, "self" | "stopOther" | "say">): LoginService {
  const manager = serviceManagerOf(options.platform);
  const supervisor = manager === "launchd" ? launchdSupervisor({ uid: options.uid, log: launchdLog(options.home) })
    : manager === "systemd" ? systemdSupervisor({ user: options.user }) : undefined;
  return createLoginService({
    ...options,
    supervisor,
    files: serviceFiles,
    services: async () => ({ user: await installedServices(options.home, options.platform), system: await systemServices(options.platform) }),
    holder: () => lockHolder(options.paths.stateDir),
    alive: (pid) => pidState(pid) === "alive",
    onPath,
  });
}
