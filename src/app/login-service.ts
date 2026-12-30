import { accessSync, constants, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { HouseholdError } from "../core/errors";
import {
  serviceCommands, serviceFile, serviceManagerOf, serviceMarked, servicePath, serviceUnit, serviceWarnings, readServiceText, SERVICE_LABEL, SERVICE_TOOLS, SYSTEMD_UNIT, unclearWords, uncheckedWords,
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
  services(): Promise<{ user: ServiceStop[]; system: ServiceStop[]; unchecked: string[]; unclear?: string[] }>;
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
  /** Whether a Household answers on the control socket (what confirms one is up, beside its lock). */
  answers?(): Promise<boolean>;
  /** Progress while something is waited for. */
  say?(line: string): void;
  wait?(ms: number): Promise<void>;
  now?(): number;
}

/** Which Household a stop is for: it refuses when it isn't that one (its pid, its lock's start, its folders). */
export interface StopIdentity { pid: number; started: string; configFile: string; stateDir: string }

/** How the CLI stops a Household running outside the service, and starts it again if what follows fails. */
export interface TakeOver {
  /** The pid the owner confirmed: refused when another holds the lock now. */
  pid: number;
  /** Asks that Household to stop, through its own control socket (its graceful stop), only if it is `identity`'s. */
  stop(identity: StopIdentity): Promise<void>;
  /** Starts Household in the background, as onboarding does. */
  startAgain(): void;
}

const PROGRESS_MS = 15_000;
/** How long a stop may take: the stop's bound at the manager, and a margin. */
const STOP_WAIT_MS = (SERVICE_STOP_TIMEOUT_S + 20) * 1000;
/** How long a start under the service may take to answer (its first reload boots every bot). */
const START_WAIT_MS = 5 * 60_000;
/** How long the Household started again in the background may take to answer. */
const RECOVER_WAIT_MS = 3 * 60_000;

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
    let uncertain = state.unknown;
    // At run time too: the service that runs this state folder's Household as its own, when it isn't this one.
    if (household && household.runs !== "service") {
      const owner = await supervisor.supervisorOf(household.pid);
      if (owner === "unknown") uncertain ??= `which service runs Household (pid ${household.pid}) can't be told`;
      else if (owner && !(owner.scope === "user" && owner.name === ownName)) elsewhere.push(`the ${manager} ${owner.scope === "system" ? "system " : ""}service ${owner.name}`);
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
      ...(kind === "ours" && settings?.program && deps.house && !same(settings.program, deps.house) ? { otherInstall: settings.program } : {}),
      // Its name taken by a job that isn't from Household's file here (another path, an earlier setup).
      ...(kind === "missing" && (state.loaded || state.active) ? { strangerJob: true } : {}),
      ...(uncertain ? { uncertain } : {}),
      problems: settings ? serviceWarnings(settings) : [],
      loaded: state.loaded,
      ...(manager === "systemd" ? { enabled: state.enabled === true, active: state.active === true, failed: state.failed === true } : {}),
      ...(state.pid ? { pid: state.pid } : {}),
      ...(household ? { household } : {}),
      elsewhere,
      ...(found.unchecked.length ? { unchecked: found.unchecked } : {}),
      ...(found.unclear?.length ? { unclear: found.unclear } : {}),
      ...(linger === undefined ? {} : { linger }),
      missing: SERVICE_TOOLS.filter((tool) => !deps.onPath(tool, servicePath(manager))),
      commands: serviceCommands(manager, file, deps.uid),
    };
    return { view, state, ...(text === undefined ? {} : { text }) };
  }

  /**
   * Refuses what no change may go past, each with what to do instead: another system, a checkout or an account it can't
   * tell, its manager not answering clearly, another supervisor of Household, a file or folder that can't be read, a file
   * at its place Household didn't write, a job under its name that isn't Household's, another Household's file, a command
   * that holds the lock.
   */
  function refuse(view: ServiceView, what: "install" | "remove" | "restart"): asserts view is ServiceView & { manager: NonNullable<ServiceView["manager"]>; file: string } {
    if (!view.manager || !view.file || !supervisor) throw new HouseholdError(view.unavailable ?? "no login service here");
    // The user's home not known: no change at all, a removal neither (another home's copy may be what is found).
    if (deps.unavailable) throw new HouseholdError(deps.unavailable);
    if (what !== "remove" && view.unavailable) throw new HouseholdError(view.unavailable);
    if (view.uncertain) throw new HouseholdError(`its manager didn't answer clearly (${view.uncertain}): nothing was done. Try again in a moment`);
    if (what !== "remove" && view.elsewhere.length) {
      throw new HouseholdError(`Household already runs under ${view.elsewhere.join(" and ")}: one Household at a time. Keep managing it that way; to let Household's own service run it instead, remove that service the way it was set up (an administrator's, for a system service), then run this again`);
    }
    if (what !== "remove" && view.unchecked?.length) throw new HouseholdError(uncheckedWords(view.unchecked, "nothing is done until it can"));
    if (what !== "remove" && view.unclear?.length) throw new HouseholdError(unclearWords(view.unclear, "nothing is done while it is there"));
    if (what === "install" && view.strangerJob) throw new HouseholdError(`a job is already loaded under Household's name (${view.manager === "launchd" ? SERVICE_LABEL : SYSTEMD_UNIT}) without Household's file at ${view.file}: Household never takes it over. Remove it the way it was set up, then run this again`);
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
   * Stops what the service runs and waits until it is gone, its pid re-read after each stop: a process its manager
   * started again meanwhile (launchd's KeepAlive) is stopped too, three rounds at most. `stopped` only once the manager
   * confirms nothing of it runs; otherwise nothing more may be done.
   */
  async function stopFully(pid: number | undefined): Promise<"stopped" | "running" | "unknown" | "respawning"> {
    let current = pid;
    for (let round = 0; round < 3; round++) {
      const before = await supervisor!.state();
      if (before.unknown) return "unknown";
      if (current === undefined && before.pid === undefined && !before.active) return "stopped";
      await supervisor!.stop();
      const target = current ?? before.pid;
      if (target !== undefined && !(await until(`Household is stopping (pid ${target}; a sign-in renewal may take up to two minutes to save)`, () => !deps.alive(target), STOP_WAIT_MS))) return "running";
      const after = await supervisor!.state();
      if (after.unknown) return "unknown";
      if (after.pid === undefined && !after.active) return "stopped";
      current = after.pid;
    }
    return "respawning";
  }
  const stopWords = (result: "running" | "unknown" | "respawning", pid: number | undefined) =>
    result === "running" ? `Household (pid ${pid}) is still stopping, so nothing more was done: run this again once it has stopped`
    : result === "unknown" ? "its manager didn't answer clearly while Household stopped, so nothing more was done: `house service status` says what is there"
    : "its manager keeps starting Household again, so nothing more was done: `house service status` says what is there";

  /** Waits until the lock's holder is the very process the service runs, and answers; its pid when it came. */
  async function confirmService(): Promise<number | undefined> {
    let pid: number | undefined;
    const came = await until("Household is starting under its service", async () => {
      const holder = deps.holder();
      const state = await supervisor!.state();
      if (!holder || holder.holder !== "daemon" || holder.pid !== state.pid || (deps.answers && !(await deps.answers()))) return false;
      pid = holder.pid;
      return true;
    }, START_WAIT_MS);
    return came ? pid : undefined;
  }

  async function install(takeOver?: TakeOver): Promise<ServiceOutcome> {
    const first = await look();
    refuse(first.view, "install");
    const running = first.view.household;
    if (running?.runs !== "outside") return installStopped(first, undefined);
    if (!takeOver) throw new HouseholdError(`Household is running (pid ${running.pid}) outside the service: stop it, then run this again (from a terminal, house service install offers to stop it for you)`);
    // The very Household the owner confirmed, as the lock says right now; it checks that itself too, before it stops.
    const holder = deps.holder();
    if (takeOver.pid !== running.pid || holder?.pid !== takeOver.pid) throw new HouseholdError(`another Household (pid ${holder?.pid ?? running.pid}) runs now than the one you confirmed (pid ${takeOver.pid}): nothing was done, run this again`);
    try {
      await takeOver.stop({ pid: holder.pid, started: holder.started, configFile: resolve(paths.configFile), stateDir: resolve(paths.stateDir) });
    } catch (error) {
      throw new HouseholdError(`Household (pid ${holder.pid}) wasn't asked to stop: ${(error as Error).message}. Nothing was done`);
    }
    const gone = await until(`Household is stopping (pid ${holder.pid}; a sign-in renewal may take up to two minutes to save)`, () => deps.holder()?.pid !== holder.pid, STOP_WAIT_MS);
    if (!gone) throw new HouseholdError(`Household (pid ${holder.pid}) is still stopping: nothing else was done. Run this again once it has stopped (house status no longer finds it)`);
    const before = (await look()).view;
    let outcome: ServiceOutcome;
    try {
      outcome = await installStopped(await look(), holder.pid);
      // A load that answered but whose job doesn't come up is a failure too: the Household that ran comes back.
      if (outcome.done === "skipped") throw new HouseholdError(outcome.words.join(" "));
      if (outcome.next !== undefined || outcome.done === "already") {
        const pid = await confirmService();
        if (pid === undefined) throw new HouseholdError("its service didn't start Household (`house service status` says what is there)");
        outcome = { ...outcome, next: undefined, words: [...outcome.words, `Household runs under its login service (pid ${pid})`] };
      }
      return outcome;
    } catch (error) {
      const undone = await undo(before);
      takeOver.startAgain();
      const back = await until("Household is starting again in the background", async () => deps.holder() !== undefined && (!deps.answers || (await deps.answers())), RECOVER_WAIT_MS);
      throw new HouseholdError(`${(error as Error).message}${undone}. ${back ? `The Household that ran was started again in the background (pid ${deps.holder()?.pid}): nothing else changed` : "Household is not running: start it with house start"}`);
    }
  }

  /** After a failed hand-over: what this install put in place taken away again (a new file, its job); what of that failed, in words. */
  async function undo(before: ServiceView): Promise<string> {
    if (before.kind !== "missing") return "";
    const { view, state } = await look();
    if (view.kind !== "ours") return "";
    const problems: string[] = [];
    try {
      if (state.loaded || state.active) {
        const stopped = await stopFully(state.pid);
        if (stopped !== "stopped") throw new HouseholdError(stopWords(stopped, state.pid));
        await supervisor!.unload();
      }
      if (!files.remove(view.file!, serviceMarked)) problems.push(`${view.file} changed meanwhile and was left`);
      await supervisor!.reread();
    } catch (error) { problems.push((error as Error).message); }
    return problems.length ? `; taking the new service away again didn't finish (${problems.join("; ")}): \`house service status\` says what is there` : "";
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
    if (!changed && view.manager === "systemd" && state.active && !state.enabled) {
      // Running, only not enabled at login: enabled, and the Household it runs goes on (nothing to wait for).
      await supervisor!.load(view.file);
      return { done: "updated", words: ["enabled: Household now starts when you log in"], view };
    }
    if (!changed) {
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
    return rewrite(view, state, current!, text, before ?? running);
  }

  /**
   * Its own older file replaced: the new one staged first (nothing stopped if that fails), then what runs stopped and
   * gone, unloaded, the new file put in place, loaded and confirmed. Any failure after the stop puts the earlier file
   * back, loads and confirms it; if that fails too, both are said, with where things stand and how to bring them back.
   */
  async function rewrite(view: ServiceView & { file: string }, state: SupervisorState, current: string, text: string, before: number | undefined): Promise<ServiceOutcome> {
    const staged = files.stage(view.file, text);
    const target = state.pid;
    if (state.loaded || state.active) {
      const stopped = await stopFully(target);
      if (stopped !== "stopped") { staged.discard(); return { done: "skipped", words: [stopWords(stopped, target)], trouble: "its service was left as it was", view }; }
    }
    const load = async () => {
      await supervisor!.reread();
      await supervisor!.load(view.file);
      const pid = await confirmService();
      if (pid === undefined) throw new HouseholdError("its service didn't start Household");
      return pid;
    };
    try {
      if (state.loaded) await supervisor!.unload();
      staged.commit(serviceMarked);
      const pid = await load();
      return { done: "updated", words: [`updated ${view.file}: Household runs with this release's settings`, `Household runs under its login service (pid ${pid})`], ...(before === undefined ? {} : { before }), view };
    } catch (error) {
      staged.discard();
      try {
        write(current);
        await load();
      } catch (again) {
        const there = files.read(view.file);
        const holds = there === current ? "its earlier settings" : there === text ? "this release's settings" : there === undefined ? "nothing (it is missing)" : "a file Household didn't write";
        throw new HouseholdError(`${(error as Error).message}. Putting its earlier settings back failed too: ${(again as Error).message}. Household isn't running under its service now, and ${view.file} holds ${holds}. To bring it back: ${view.commands!.start}, or house start`);
      }
      throw new HouseholdError(`${(error as Error).message}: its earlier settings were put back, and Household runs under them again`);
    }
  }

  async function remove(confirm?: (view: ServiceView) => Promise<boolean>): Promise<ServiceOutcome> {
    const { view, state } = await look();
    if (!view.manager || !view.file || !supervisor) throw new HouseholdError(view.unavailable ?? "no login service here");
    if (view.uncertain) throw new HouseholdError(`its manager didn't answer clearly (${view.uncertain}): nothing was done. Try again in a moment`);
    // Never a manager's job by its name alone: without Household's own file at its place, nothing is done.
    if (view.kind === "missing") return { done: "not-installed", words: [view.strangerJob ? `nothing to remove: Household's file isn't at ${view.file}, so the job loaded under its name is left alone (remove it the way it was set up)` : "not installed: nothing to remove"], view };
    refuse(view, "remove");
    const runs = state.pid !== undefined || state.active === true;
    // Asked against what is there now, not what was shown before.
    if (runs && confirm && !(await confirm(view))) return { done: "declined", words: ["Nothing changed."], view };
    const running = view.household?.runs === "service" ? view.household.pid : undefined;
    if (state.loaded || state.active) {
      const stopped = await stopFully(state.pid);
      if (stopped !== "stopped") return { done: "skipped", words: [stopWords(stopped, state.pid)], trouble: "its service was left as it is", view };
      try { await supervisor.unload(); } catch (error) {
        return { done: "skipped", words: [`${(error as Error).message}: its file is kept, \`house service status\` says what is there`], trouble: "its job wasn't confirmed gone", view };
      }
    }
    if (!files.remove(view.file, serviceMarked)) return { done: "skipped", words: [`${view.file} changed meanwhile to a file Household didn't write: it is left as it is`], trouble: "its file changed meanwhile", view };
    await supervisor.reread();
    const after = await supervisor.state();
    if (after.unknown || after.loaded) return { done: "skipped", words: [`removed ${view.file}, but its manager ${after.unknown ? "didn't answer clearly" : "still has the job"}: \`house service status\` says what is there`], trouble: "its job wasn't confirmed gone", view };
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
    if (view.otherInstall) return skip(`this service runs another installation (${view.otherInstall}), not this one's (${deps.house}): nothing is restarted, as it wouldn't run this release`);
    // Right before acting, again: the same process still holds the lock under the same job.
    const now = await supervisor.state();
    const holder = deps.holder();
    if (now.unknown || !now.loaded || now.pid !== household.pid || holder?.pid !== household.pid) return skip("what runs changed meanwhile, so nothing is restarted: `house service status` says what runs");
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

  /**
   * What would start the Household of `pid` again if it stopped by itself (`house stop`), or that it can't be told.
   * None only when it is sure nothing does; reads only, nothing is changed. In order:
   * - its own job: running that pid; or loaded (launchd) or running (systemd) with its file for this state folder,
   *   starting Household as soon as the one outside it lets go of the lock (`outside`);
   * - any other service file of `house start` for this state folder, the user's or the system's (a system launchd
   *   daemon is in no `launchctl list` of the user's), and files that can't be read or whose command isn't read;
   * - the process's own supervisor, itself or a wrapper above it (`Supervisor.supervision`).
   * Its manager not answering is unknown, but for launchd's "no gui domain" (no login agent of the user can run).
   */
  async function supervising(pid: number): Promise<Supervision | undefined> {
    if (!manager || !supervisor || !file) return undefined;
    // Its home not known: its own file, and the user's services, can't be found.
    if (deps.unavailable) return { by: "unknown", why: deps.unavailable };
    const name = (scope: "user" | "system", label: string) => `the ${manager} ${scope === "system" ? "system " : ""}service ${label}`;
    const state = await supervisor.state();
    if (state.unknown && !state.noDomain) return { by: "unknown", why: state.unknown, passing: true };
    const text = files.read(file);
    const ours = text !== undefined && serviceMarked(text);
    if (!state.noDomain) {
      if (state.pid === pid) return { by: "service", ours };
      const runs = manager === "launchd" ? state.loaded : state.active === true;
      if (runs) {
        const settings = text === undefined ? undefined : readServiceText(manager, text, home);
        if (!settings?.program) {
          return { by: "unknown", why: `a job is loaded under Household's name (${ownName})${text === undefined ? ` without a file at ${file}` : `, and its file's command isn't one Household reads`}, so which Household it starts can't be told` };
        }
        if (thisState(settings.stateDir)) return { by: "service", ours, outside: true };
      }
    }
    const found = await deps.services();
    const here = [
      ...found.user.filter((service) => service.file !== file && thisState(service.stateDir)).map((service) => `the service ${service.file}`),
      ...found.system.filter((service) => thisState(service.stateDir)).map((service) => `the system service ${service.file}`),
    ];
    if (here.length) return { by: "other", name: here.join(" and ") };
    if (found.unclear?.length) return { by: "unknown", why: `${found.unclear.join(", ")} ${found.unclear.length === 1 ? "runs" : "run"} \`house\` some way Household doesn't read, so whether ${found.unclear.length === 1 ? "it runs" : "one runs"} this Household can't be told` };
    // A file it can't read (a root-only system plist) is told by what its manager has for it under its name: a command
    // that never names `house` is someone else's. Not found, or one that does: can't be told.
    const untold: string[] = [];
    for (const each of found.unchecked) {
      const command = await supervisor.commandOf(each);
      if (command === undefined || /house/i.test(command)) untold.push(each);
    }
    if (untold.length) return { by: "unknown", why: `${untold.join(", ")} can't be read here, so whether ${untold.length === 1 ? "it runs" : "one runs"} this Household can't be told` };
    const owner = await supervisor.supervision(pid);
    if (owner === "none") return undefined;
    if ("unknown" in owner) return { by: "unknown", why: owner.unknown, ...(owner.lasting ? {} : { passing: true as const }) };
    if (owner.scope === "user" && owner.name === ownName) return { by: "service", ours };
    return { by: "other", name: name(owner.scope, owner.name) };
  }

  return { status: async () => (await look()).view, install, remove, restart, probe, supervising, file };
}

/**
 * What runs a Household as its supervisor, and so starts it again when it exits (`LoginService.supervising`): its own
 * login service (`ours`: Household's own file at its place; `outside`: loaded for this state folder while the Household
 * that runs is outside it), another service (named), or that it can't be told (`passing`: its manager or the process
 * table didn't answer, which may pass).
 */
export type Supervision = { by: "service"; ours: boolean; outside?: true } | { by: "other"; name: string } | { by: "unknown"; why: string; passing?: true };

export type LoginService = ReturnType<typeof createLoginService>;

/** Whether `tool` is an executable file in one of `dirs`. */
export const onPath = (tool: string, dirs: readonly string[]) => dirs.some((dir) => { try { accessSync(join(dir, tool), constants.X_OK); return true; } catch { return false; } });

/**
 * The user's home and name as the user database has them (what launchd and systemd use, whatever HOME says): `dscl`
 * on macOS, `getent passwd` on Linux. None when it can't be told (the login service then is unavailable).
 */
export async function accountOf(platform: string, uid: number, run: typeof runCommand = runCommand): Promise<{ home: string; user: string } | undefined> {
  if (platform === "darwin") {
    const id = await run(["/usr/bin/id", "-un", String(uid)], { timeoutMs: 5_000 });
    const name = id.ok ? id.stdout.trim() : "";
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
} & Pick<LoginServiceDeps, "say" | "answers">): Promise<LoginService> {
  const account = await accountOf(options.platform, options.uid);
  const home = account?.home ?? options.fallbackHome;
  const manager = serviceManagerOf(options.platform);
  const supervisor = manager === "launchd" ? launchdSupervisor({ uid: options.uid }) : manager === "systemd" ? systemdSupervisor({ user: account?.user ?? "" }) : undefined;
  return createLoginService({
    platform: options.platform, home, paths: options.paths, uid: options.uid,
    ...(options.house ? { house: options.house } : {}),
    ...(account ? {} : { unavailable: "Household can't tell your home folder from the user database (dscl on macOS, getent on Linux), so it can't set up a login service from here" }),
    ...(options.say ? { say: options.say } : {}),
    ...(options.answers ? { answers: options.answers } : {}),
    supervisor,
    files: serviceFiles,
    services: async () => {
      const [user, system] = [await checkedInstalledServices(home, options.platform), await checkedSystemServices(options.platform)];
      return { user: user.found, system: system.found, unchecked: [...user.unchecked, ...system.unchecked], unclear: [...user.unclear, ...system.unclear] };
    },
    holder: () => lockHolder(options.paths.stateDir),
    alive: (pid) => pidState(pid) === "alive",
    onPath,
  });
}
