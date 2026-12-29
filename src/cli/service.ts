import { serviceHeadline, serviceNotes, type ServiceOutcome, type ServiceView } from "../core/login-service";
import { HouseholdError } from "../core/errors";
import type { LoginService } from "../app/login-service";
import type { DaemonState } from "./background-daemon";
import { noSuchForm, UsageError } from "./usage";

/*
 * `house service`: Household's login service from the command line. With Household answering, through its own
 * `/api/service` (the admin's routes: the same checks, and a hand-over or removal of the very process that answers is
 * done by it, after its answer); with none answering, the same implementation here (app/login-service.ts). `restart`
 * always runs here: `house update` runs it from the new release, whose settings it writes, while the old one still runs.
 * After a change, it waits for what follows (Household starting, stopping, handed over) and says how it went.
 */

export const SERVICE_USAGE = `  house service [status] [--json]   whether Household runs as a login service (starts when you log in, and again
                                 whenever it exits), what runs now, and what it lacks
  house service install [--yes]  run Household as a login service: a launchd agent on macOS, a systemd user unit on
                                 Linux. One already running in a terminal or in the background is stopped and started
                                 again under it, its bots running on (asked first; --yes to go on without asking).
                                 Refused while something else runs Household (another service, a system service)
  house service remove [--yes]   stop Household and remove its service: it no longer starts when you log in (asked
                                 first while the service runs it; --yes to go on without asking)
  house service restart          restart Household through its service, with this release's settings for it (what
                                 house update does after it installs a release)`;

export interface ServiceValues { yes?: boolean; json?: boolean }

export interface ServiceCommandDeps {
  /** Whether Household answers on the control socket. */
  up(): Promise<boolean>;
  /** Its `/api` (`api` of cli/commands.ts). */
  api<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T>;
  /** The login service run here (made only when asked for: Household doesn't answer, or `restart`). */
  local(): LoginService;
  /** Household on the control socket now (`daemonState`). */
  state(): Promise<DaemonState>;
  /** The pid holding this state folder's lock now, while that process lives. */
  holder(): number | undefined;
  asking: { interactive: boolean; ask(question: string): Promise<string> };
  say(text: string): void;
  sayJson(data: unknown): void;
  wait?(ms: number): Promise<void>;
  now?(): number;
  /** Where Household's output goes under the service, for a start that doesn't answer. */
  log?: string;
}

const PROGRESS_MS = 15_000;
/** How long a stop may take (the service's stop bound) and a margin for launchd's restart throttle. */
const STOP_WAIT_MS = 170_000;
/** How long a start may take to answer and finish starting (its first reload boots every bot). */
const START_WAIT_MS = 5 * 60_000;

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

/** Waits for what follows a change (`next`), saying how it goes; the pid that ran before, for a hand-over or restart. */
export async function waitFor(next: ServiceOutcome["next"], before: number | undefined, deps: ServiceCommandDeps): Promise<void> {
  const wait = deps.wait ?? ((ms: number) => Bun.sleep(ms));
  const now = deps.now ?? Date.now;
  const until = async (what: string, done: () => Promise<boolean>, limitMs: number): Promise<boolean> => {
    const began = now();
    let next = began + PROGRESS_MS;
    while (!(await done())) {
      if (now() - began >= limitMs) return false;
      if (now() >= next) { deps.say(`${what} (${Math.round((now() - began) / 1000)} s)…`); next = now() + PROGRESS_MS; }
      await wait(500);
    }
    return true;
  };
  if (next === undefined) return;
  if (next === "stop") {
    deps.say((await until("Household is stopping", async () => (await deps.state()) === undefined, STOP_WAIT_MS)) ? "✓ Household stopped" : "! Household is still stopping: `house status` says when it has");
    return;
  }
  if ((next === "take-over" || next === "restart") && before !== undefined) {
    if (!(await until("Household is stopping (a sign-in renewal may take up to two minutes to save)", async () => deps.holder() !== before, STOP_WAIT_MS))) {
      deps.say("! Household is still stopping: the service starts it once it has; `house service status` says when");
      return;
    }
  }
  const started = await until("Household is starting under its service", async () => (await deps.state()) === "running" && deps.holder() !== before, START_WAIT_MS);
  deps.say(started ? "✓ Household runs under its login service" : `! Household hasn't answered yet: its service keeps starting it. \`house service status\` says what runs${deps.log ? `; its output: ${deps.log}` : ""}`);
}

/** `house service …`; false when the words are none of its forms. */
export async function runService(command: string | undefined, args: string[], values: ServiceValues, deps: ServiceCommandDeps): Promise<boolean> {
  if (command !== "service") return false;
  const [verb = "status", ...rest] = args;
  if (rest.length || !["status", "install", "remove", "restart"].includes(verb)) throw noSuchForm("service", args, SERVICE_USAGE);
  const routed = verb !== "restart" && await deps.up();
  const status = async () => (routed ? deps.api<ServiceView>("GET", "/api/service") : deps.local().status());
  if (verb === "status") {
    const view = await status();
    if (values.json) deps.sayJson(view);
    else for (const line of statusLines(view)) deps.say(line);
    return true;
  }
  const view = await status();
  const before = view.household?.pid;
  let outcome: ServiceOutcome;
  if (verb === "install") {
    let takeOver = false;
    if (view.household?.runs === "outside" && !view.unavailable && !view.elsewhere.length) {
      const pid = view.household.pid;
      takeOver = await confirmed(deps, values, `Household is running (pid ${pid}) in a terminal or in the background. Stop it and run it under the login service? Its bots keep running.`,
        `Household is running (pid ${pid}) outside the service: pass --yes to stop it and run it under the service`, true);
      if (!takeOver) { deps.say("Nothing changed."); return true; }
    }
    outcome = routed ? await deps.api<ServiceOutcome>("POST", "/api/service", { takeOver }) : await deps.local().install({ takeOver });
  } else if (verb === "remove") {
    if (view.household?.runs === "service" && !(await confirmed(deps, values, "This stops Household now, and it won't start when you log in. Remove its login service?",
      "this stops Household now: pass --yes to remove its login service", false))) { deps.say("Nothing changed."); return true; }
    outcome = routed ? await deps.api<ServiceOutcome>("DELETE", "/api/service") : await deps.local().remove();
  } else {
    outcome = await deps.local().restart();
  }
  for (const line of outcome.words) deps.say(outcome.done === "already" || outcome.done === "not-installed" ? line : `✓ ${line}`);
  await waitFor(outcome.next, before, deps);
  if (outcome.done !== "removed" && outcome.done !== "not-installed") {
    const after = (await deps.up()) ? await deps.api<ServiceView>("GET", "/api/service").catch(() => undefined) : undefined;
    // As it is now, whatever the wait saw: a service its manager failed to load again says so here, with what to run.
    for (const line of statusLines(after ?? (outcome.next ? await deps.local().status() : outcome.view))) deps.say(line);
  }
  return true;
}

/** What `house update` asks once a release is current (`UpdateOptions.restartService`). */
export interface AfterUpdateDeps {
  /** Whether one of Household's login services is installed for this user. */
  installed(): Promise<boolean>;
  /** Runs `command` with this terminal's output; its exit code. */
  run(command: string[]): Promise<number>;
  /** This release's login service, for a release that has no `house service` (going back to one from before it). */
  local(): LoginService;
  say(text: string): void;
  commands?: ServiceCommandDeps;
}

/**
 * Restarts Household through its login service after `house update` made `house` (the new release's) current: by that
 * release's own `house service restart`, which writes its settings for the service; with this release's restart when
 * the new one has no such command (exit 2, going back to a release from before it). Whether a service was there (if
 * not, the owner is told to restart Household as before). It never leaves the service unloaded: a restart that can't
 * be done is said, with the command to do it.
 */
export async function restartAfterUpdate(house: string, deps: AfterUpdateDeps): Promise<boolean> {
  if (!(await deps.installed())) return false;
  deps.say("Restarting Household through its login service…");
  try {
    const code = await deps.run([house, "service", "restart"]);
    if (code === 0) return true;
    if (code !== 2) {
      deps.say("! Household's login service was not restarted: run `house service restart` (`house service status` says what runs)");
      return true;
    }
    const outcome = await deps.local().restart();
    for (const line of outcome.words) deps.say(`✓ ${line}`);
    if (deps.commands) await waitFor(outcome.next, outcome.view.household?.pid, deps.commands);
  } catch (error) {
    if (!(error instanceof HouseholdError)) throw error;
    deps.say(`! Household's login service was not restarted: ${error.message}. Run \`house service restart\``);
  }
  return true;
}
