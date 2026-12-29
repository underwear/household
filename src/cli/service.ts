import { serviceHeadline, serviceNotes, type ServiceOutcome, type ServiceView } from "../core/login-service";
import { HouseholdError } from "../core/errors";
import type { LoginService, StopIdentity } from "../app/login-service";
import type { DaemonState } from "./background-daemon";
import { UnknownOutcome } from "../infra/control-socket";
import { noSuchForm, UsageError } from "./usage";

/*
 * `house service`: Household's login service from the command line, the only place it is changed. `status` asks the
 * running Household (the admin's `GET /api/service`) and looks for itself when none answers, or an older one has no
 * such route. `install`, `remove` and `restart` run here (app/login-service.ts): this process is never the Household
 * they stop. A Household running outside the service is stopped only through its own control socket (`/stop`, its
 * graceful stop), with the owner's word, and started again in the background if the install then fails.
 *
 * After a change it confirms what follows: the Household that ran is gone (its lock let go), and the one that holds the
 * lock now is the process the service runs, answering. What can't be confirmed is said, and the command exits 1.
 */

export const SERVICE_USAGE = `  house service [status] [--json]   whether Household runs as a login service (starts when you log in, and again
                                 whenever it exits), what runs now, and what it lacks
  house service install [--yes]  run Household as a login service: a launchd agent on macOS, a systemd user unit on
                                 Linux. A Household running in a terminal or in the background is stopped first and
                                 started under it (asked first; --yes to go on without asking). Refused while
                                 something else runs Household, or a file Household didn't write is at its place
  house service remove [--yes]   stop Household and remove its service: it no longer starts when you log in (asked
                                 first while the service runs it; --yes to go on without asking)
  house service restart          restart Household through its service (what house update does after it installs a
                                 release); only when the service runs this Household now, and never starting a
                                 service you stopped`;

export interface ServiceValues { yes?: boolean; json?: boolean }

/** A daemon's answer to one `/api` call: its status and body; `absent`: no Household on the control socket. */
export type ApiReply = { status: number; body: unknown } | "absent";

export interface ServiceCommandDeps {
  /** One read of the running Household's `/api`, bounded by `timeoutMs`; throws `UnknownOutcome` when its answer doesn't come whole. */
  call(method: "GET", path: string, body: unknown, timeoutMs: number): Promise<ApiReply>;
  /**
   * Asks the running Household to stop gracefully (its control socket's `/stop`), only if it is `identity`'s: it refuses
   * otherwise (a different Household), and that throws. An answer that doesn't come is no failure (its lock is waited for).
   */
  stopDaemon(identity: StopIdentity): Promise<void>;
  /** Starts Household in the background, as onboarding does. */
  startInBackground(): void;
  /** The login service run here (made once, when first asked for). */
  local(): Promise<LoginService>;
  /** Household on the control socket now (`daemonState`, bounded). */
  state(): Promise<DaemonState>;
  asking: { interactive: boolean; ask(question: string): Promise<string> };
  say(text: string): void;
  /** A line beside the output (stderr): `--json` stays JSON. */
  note(text: string): void;
  sayJson(data: unknown): void;
  /** Sets the command's exit code (1: not done, or not confirmed). */
  exitCode(code: number): void;
  wait?(ms: number): Promise<void>;
  now?(): number;
  /** Where Household's output goes under the service, for a start that doesn't answer. */
  log?: string;
}

const PROGRESS_MS = 15_000;
/** How long a stop may take (the service's stop bound), and a margin for launchd's restart throttle. */
export const STOP_WAIT_MS = 180_000;
/** How long a start may take to answer and finish starting (its first reload boots every bot). */
export const START_WAIT_MS = 5 * 60_000;
/** How long a read of the running Household may take before this command looks for itself. */
const READ_MS = 10_000;

/** «yes» to `question` (`fallback` for an empty answer). */
async function confirmed(deps: ServiceCommandDeps, values: ServiceValues, question: string, refusal: string, fallback: boolean): Promise<boolean> {
  if (values.yes) return true;
  if (!deps.asking.interactive) throw new UsageError(refusal);
  const answer = (await deps.asking.ask(`${question} ${fallback ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
  return answer === "" ? fallback : answer === "y" || answer === "yes";
}

/** The status, then its warnings, a line each. */
export function statusLines(view: ServiceView): string[] {
  return [serviceHeadline(view), ...serviceNotes(view).map((note) => `  ! ${note}`)];
}

/**
 * Confirms what follows a change (`next`): the Household that ran (`before`) gone, its lock let go; then, for a start,
 * the lock's new holder the very process the service runs, and answering. Whether it came about.
 */
export async function waitFor(next: ServiceOutcome["next"], before: number | undefined, deps: Pick<ServiceCommandDeps, "local" | "state" | "say" | "wait" | "now" | "log">): Promise<boolean> {
  if (next === undefined) return true;
  const wait = deps.wait ?? ((ms: number) => Bun.sleep(ms));
  const now = deps.now ?? Date.now;
  const service = await deps.local();
  const until = async (what: string, done: () => Promise<boolean>, limitMs: number): Promise<boolean> => {
    const began = now();
    let tick = began + PROGRESS_MS;
    while (!(await done())) {
      if (now() - began >= limitMs) return false;
      if (now() >= tick) { deps.say(`${what} (${Math.round((now() - began) / 1000)} s)…`); tick = now() + PROGRESS_MS; }
      await wait(500);
    }
    return true;
  };
  if (next === "stop") {
    // Stopped: its lock let go, and no process of the service holding it again.
    const stopped = await until("Household is stopping", async () => { const probe = await service.probe(); return probe.holder === undefined || (probe.holder !== before && probe.holder !== probe.servicePid); }, STOP_WAIT_MS);
    deps.say(stopped ? "✓ Household stopped" : `! not confirmed: Household${before ? ` (pid ${before})` : ""} still holds its lock. \`house service status\` says when it has stopped`);
    return stopped;
  }
  if (before !== undefined && !(await until("Household is stopping (a sign-in renewal may take up to two minutes to save)", async () => (await service.probe()).holder !== before, STOP_WAIT_MS))) {
    deps.say(`! not confirmed: Household (pid ${before}) still holds its lock. \`house service status\` says when it has stopped`);
    return false;
  }
  let pid: number | undefined;
  const started = await until("Household is starting under its service", async () => {
    const probe = await service.probe();
    if (probe.holder === undefined || probe.holder !== probe.servicePid || (await deps.state()) !== "running") return false;
    pid = probe.holder;
    return true;
  }, START_WAIT_MS);
  if (started) { deps.say(`✓ Household runs under its login service (pid ${pid})`); return true; }
  deps.say(`! not confirmed: no Household of its service answers yet. \`house service status\` says what runs${deps.log ? `; its output: ${deps.log}` : ""}`);
  return false;
}

/** The status: the running Household's, else this command's own (no Household answers, an older one has no route, or it is silent). */
async function status(deps: ServiceCommandDeps): Promise<ServiceView> {
  let reply: ApiReply;
  try {
    reply = await deps.call("GET", "/api/service", undefined, READ_MS);
  } catch (error) {
    if (!(error instanceof UnknownOutcome)) throw error;
    deps.note(`! Household didn't answer within ${READ_MS / 1000} s: this is what this command sees itself`);
    return (await deps.local()).status();
  }
  if (reply === "absent" || reply.status === 404) return (await deps.local()).status();
  if (reply.status >= 400) throw new HouseholdError((reply.body as { error?: string } | null)?.error ?? `daemon: HTTP ${reply.status}`);
  return reply.body as ServiceView;
}

/** `house service …`; false when the words are none of its forms. */
export async function runService(command: string | undefined, args: string[], values: ServiceValues, deps: ServiceCommandDeps): Promise<boolean> {
  if (command !== "service") return false;
  const [verb = "status", ...rest] = args;
  if (rest.length || !["status", "install", "remove", "restart"].includes(verb)) throw noSuchForm("service", args, SERVICE_USAGE);
  if (verb === "status") {
    const view = await status(deps);
    if (values.json) deps.sayJson(view);
    else for (const line of statusLines(view)) deps.say(line);
    return true;
  }
  const service = await deps.local();
  if (verb === "restart") return report(await service.restart(), deps);
  const view = await service.status();
  if (verb === "install") {
    const running = view.household;
    if (running?.runs !== "outside") return report(await service.install(), deps);
    // Stopped only through its own control socket, with the owner's word: one that doesn't answer is refused.
    if ((await deps.state()) === undefined) throw new HouseholdError(`Household is running (pid ${running.pid}) but not answering: stop it, then run this again`);
    if (!(await confirmed(deps, values, `Household is running (pid ${running.pid}). Stop it and run it under the login service?`,
      `Household is running (pid ${running.pid}) outside the service: pass --yes to stop it and run it under the service`, false))) { deps.say("Nothing changed."); return true; }
    return report(await service.install({ pid: running.pid, stop: deps.stopDaemon, startAgain: deps.startInBackground }), deps);
  }
  // Asked against what the removal finds when it acts, not what was shown before.
  return report(await service.remove((now) => confirmed(deps, values, `This stops Household${now.pid ? ` (pid ${now.pid})` : ""} now, and it won't start when you log in. Remove its login service?`,
    "this stops Household now: pass --yes to remove its login service", false)), deps);
}

/** Says what a change came to, confirms what follows; exit 1 when it wasn't done or can't be confirmed. */
async function report(outcome: ServiceOutcome, deps: ServiceCommandDeps): Promise<true> {
  const done = outcome.done !== "already" && outcome.done !== "not-installed" && outcome.done !== "skipped" && outcome.done !== "declined";
  for (const line of outcome.words) deps.say(done ? `✓ ${line}` : line);
  if (outcome.trouble) { deps.say(`! ${outcome.trouble}`); deps.exitCode(1); }
  else if (outcome.done === "skipped") deps.exitCode(1);
  else if (!(await waitFor(outcome.next, outcome.before, deps))) deps.exitCode(1);
  if (outcome.done !== "removed" && outcome.done !== "not-installed" && outcome.done !== "declined") for (const line of statusLines(await (await deps.local()).status())) deps.say(line);
  return true;
}

/** What `house update` asks once a release is current (`UpdateOptions.restartService`). */
export interface AfterUpdateDeps {
  /** Whether a file is at the login service's place (Household's own or not: the new release's restart says which). */
  installed(): Promise<boolean>;
  /** Runs `command` with this terminal's output; its exit code. */
  run(command: string[]): Promise<number>;
  /** This release's login service, for a release that has no `house service` (going back to one from before it). */
  local(): Promise<LoginService>;
  say(text: string): void;
  commands?: Pick<ServiceCommandDeps, "local" | "state" | "say" | "wait" | "now" | "log">;
}

/**
 * Restarts Household through its login service after `house update` made `house` (the new release's) current: by that
 * release's own `house service restart`, which acts only when the service runs this Household now; with this release's
 * restart when the new one has no such command (exit 2, going back to a release from before it). Whether a service was
 * there (if not, the owner is told to restart Household as before). What wasn't done is said with what to do.
 */
export async function restartAfterUpdate(house: string, deps: AfterUpdateDeps): Promise<boolean> {
  if (!(await deps.installed())) return false;
  deps.say("Restarting Household through its login service…");
  const code = await deps.run([house, "service", "restart"]);
  if (code === 0) return true;
  if (code !== 2) {
    deps.say("! Household was not restarted through its login service (above, why): restart it the way it runs now to use the new release");
    return true;
  }
  // A release from before `house service`: this one restarts it; what to do by hand is said without `house service`,
  // which that release doesn't have.
  try {
    const outcome = await (await deps.local()).restart();
    for (const line of outcome.words) deps.say(outcome.done === "restarting" ? `✓ ${line}` : line);
    if (outcome.done === "restarting" && (!deps.commands || await waitFor(outcome.next, outcome.before, deps.commands))) return true;
  } catch (error) {
    if (!(error instanceof HouseholdError)) throw error;
    deps.say(`! ${error.message}`);
  }
  deps.say("! Household was not restarted through its login service: restart it the way it runs now to use that release (the release you went back to has no `house service`)");
  return true;
}

/** What `house onboard --cli` offers at its end: Household run as a login service (`OnboardDeps.loginService`). */
export interface LoginServiceOffer {
  /**
   * Whether to ask: no service of Household's here, nothing else running Household, and what runs now either nothing
   * or a Household that answers; with the pid of that one. None: not asked.
   */
  offer(): Promise<{ running?: number } | undefined>;
  /** `house service install`'s own path (the owner's yes is the confirmation for `running`): whether it came about, and its words when it didn't. */
  install(running: number | undefined): Promise<{ ok: true } | { ok: false; words: string[] }>;
}

/** Onboarding's offer, unless `--yes` (setup then asks nothing more of the owner): `make` called only when offered. */
export const offerUnlessYes = (yes: boolean | undefined, make: () => LoginServiceOffer): LoginServiceOffer | undefined => (yes ? undefined : make());

/**
 * The login service as onboarding offers it, over `house service install`'s own path: a Household onboarding started
 * in the background is stopped through its control socket (as the one confirmed), the service installed, loaded and
 * confirmed, and that Household started again in the background if it fails. Progress and the install's lines are
 * kept to say only on failure: onboarding says success its own way.
 */
export function onboardingOffer(deps: ServiceCommandDeps): LoginServiceOffer {
  return {
    async offer() {
      const view = await (await deps.local()).status();
      const clear = view.kind === "missing" && !view.strangerJob && !view.unavailable && !view.uncertain && !view.mismatch && view.elsewhere.length === 0 && !view.unchecked?.length && !view.unclear?.length;
      if (!clear) return undefined;
      const running = view.household;
      if (running === undefined) return {};
      // Only one that answers can be asked to stop; a command holding the lock is waited for elsewhere.
      if (running.runs !== "outside" || (await deps.state()) !== "running") return undefined;
      return { running: running.pid };
    },
    async install(running) {
      const said: string[] = [];
      const quiet: ServiceCommandDeps = { ...deps, say: (text) => said.push(text) };
      try {
        const service = await deps.local();
        const outcome = await service.install(running === undefined ? undefined : { pid: running, stop: deps.stopDaemon, startAgain: deps.startInBackground });
        if (outcome.trouble || (outcome.done !== "installed" && outcome.done !== "updated" && outcome.done !== "already")) return { ok: false, words: [...outcome.words, ...(outcome.trouble ? [outcome.trouble] : [])] };
        if (!(await waitFor(outcome.next, outcome.before, quiet))) return { ok: false, words: said.filter((line) => line.startsWith("!")).map((line) => line.replace(/^! /, "")) };
        return { ok: true };
      } catch (error) {
        if (!(error instanceof HouseholdError)) throw error;
        return { ok: false, words: [error.message] };
      }
    },
  };
}
