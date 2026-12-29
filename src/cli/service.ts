import { serviceCommands, serviceHeadline, serviceNotes, type ServiceOutcome, type ServiceView } from "../core/login-service";
import { HouseholdError } from "../core/errors";
import type { LoginService } from "../app/login-service";
import type { TakeOverAnswer } from "../app/login-service-routes";
import type { DaemonState } from "./background-daemon";
import { UnknownOutcome } from "../infra/control-socket";
import { noSuchForm, UsageError } from "./usage";

/*
 * `house service`: Household's login service from the command line. With Household answering, through its own
 * `/api/service` (the admin's routes: the same checks, and a hand-over or removal of the very process that answers is
 * done by it, after its answer); with none answering, or an older one without the route, the same implementation here
 * (app/login-service.ts), which never hands over a Household it can't ask. A write whose answer doesn't come whole is
 * never sent again, nor done here instead. `restart` always runs here: `house update` runs it from the new release,
 * whose settings it writes, while the old one still runs.
 *
 * After a change it waits for what follows and checks it came about: the Household that ran is gone (its lock let
 * go), and the one that holds the lock now is the process the service runs. What can't be confirmed is said, and the
 * command exits 1.
 */

export const SERVICE_USAGE = `  house service [status] [--json]   whether Household runs as a login service (starts when you log in, and again
                                 whenever it exits), what runs now, and what it lacks
  house service install [--yes]  run Household as a login service: a launchd agent on macOS, a systemd user unit on
                                 Linux. One already running in a terminal or in the background hands itself over to it,
                                 its bots running on (asked first; --yes to go on without asking). Refused while
                                 something else runs Household, or a file Household didn't write is at its place
  house service remove [--yes]   stop Household and remove its service: it no longer starts when you log in (asked
                                 first while the service runs it; --yes to go on without asking)
  house service restart          restart Household through its service, with this release's settings for it (what
                                 house update does after it installs a release); never starts a service you stopped,
                                 nor one beside a Household running outside it`;

export interface ServiceValues { yes?: boolean; json?: boolean }

/** A daemon's answer to one `/api` call: its status and body; `absent`: no Household on the control socket. */
export type ApiReply = { status: number; body: unknown } | "absent";

export interface ServiceCommandDeps {
  /**
   * One call of the running Household's `/api`, bounded by `timeoutMs`; throws `UnknownOutcome` when its answer
   * doesn't come whole (never sent again).
   */
  call(method: "GET" | "POST" | "DELETE", path: string, body: unknown, timeoutMs: number): Promise<ApiReply>;
  /** The login service run here (made only when asked for). */
  local(): LoginService;
  /** Household on the control socket now (`daemonState`, bounded). */
  state(): Promise<DaemonState>;
  asking: { interactive: boolean; ask(question: string): Promise<string> };
  say(text: string): void;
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
/** How long a change asked of the running Household may take to answer (its hand-over answers before it stops). */
const WRITE_MS = 90_000;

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
 * Waits for what follows a change (`next`) and checks it came about: the Household that ran (`before`) gone, its lock
 * let go; then, for a start, the lock's new holder the very process the service runs, and answering. Whether it did.
 */
export async function waitFor(next: ServiceOutcome["next"], before: number | undefined, deps: ServiceCommandDeps): Promise<boolean> {
  if (next === undefined) return true;
  const wait = deps.wait ?? ((ms: number) => Bun.sleep(ms));
  const now = deps.now ?? Date.now;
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
  const holder = async () => (await deps.local().probe()).holder;
  if (before !== undefined && !(await until("Household is stopping (a sign-in renewal may take up to two minutes to save)", async () => (await holder()) !== before, STOP_WAIT_MS))) {
    deps.say(`! not confirmed: Household (pid ${before}) still holds its lock. \`house service status\` says when it has stopped`);
    return false;
  }
  if (next === "stop") { deps.say("✓ Household stopped"); return true; }
  let pid: number | undefined;
  const started = await until("Household is starting under its service", async () => {
    const probe = await deps.local().probe();
    if (probe.holder === undefined || probe.holder !== probe.servicePid || (await deps.state()) !== "running") return false;
    pid = probe.holder;
    return true;
  }, START_WAIT_MS);
  if (started) { deps.say(`✓ Household runs under its login service (pid ${pid})`); return true; }
  deps.say(`! not confirmed: no Household of its service answers yet. \`house service status\` says what runs${deps.log ? `; its output: ${deps.log}` : ""}`);
  return false;
}

/** How this command reaches the service: through the running Household, or here (none answers, or an older one without the route). */
type Way = { routed: true; view: ServiceView } | { routed: false; view: ServiceView; older?: true; silent?: true };

async function way(deps: ServiceCommandDeps): Promise<Way> {
  let reply: ApiReply;
  try {
    reply = await deps.call("GET", "/api/service", undefined, READ_MS);
  } catch (error) {
    if (!(error instanceof UnknownOutcome)) throw error;
    // A read only: what this command sees itself, said so.
    return { routed: false, view: await deps.local().status(), silent: true };
  }
  if (reply === "absent") return { routed: false, view: await deps.local().status() };
  if (reply.status === 404) return { routed: false, view: await deps.local().status(), older: true };
  if (reply.status >= 400) throw new HouseholdError((reply.body as { error?: string } | null)?.error ?? `daemon: HTTP ${reply.status}`);
  return { routed: true, view: reply.body as ServiceView };
}

/** A change asked of the running Household, once: its outcome, or its refusal; an answer that doesn't come whole is said, never sent again. */
async function change(deps: ServiceCommandDeps, method: "POST" | "DELETE", body: unknown): Promise<ServiceOutcome | TakeOverAnswer> {
  let reply: ApiReply;
  try {
    reply = await deps.call(method, "/api/service", body, WRITE_MS);
  } catch (error) {
    if (!(error instanceof UnknownOutcome)) throw error;
    throw new HouseholdError(`${error.message}. Nothing is sent again: \`house service status\` says what is there`);
  }
  if (reply === "absent") throw new HouseholdError("Household stopped before it answered: nothing was asked of it. Run this again");
  const answer = reply.body as { error?: string; takeOver?: true } | null;
  if (reply.status === 409 && answer?.takeOver) return answer as TakeOverAnswer;
  if (reply.status >= 400) throw new HouseholdError(answer?.error ?? `daemon: HTTP ${reply.status}`);
  return reply.body as ServiceOutcome;
}

/** `house service …`; false when the words are none of its forms. */
export async function runService(command: string | undefined, args: string[], values: ServiceValues, deps: ServiceCommandDeps): Promise<boolean> {
  if (command !== "service") return false;
  const [verb = "status", ...rest] = args;
  if (rest.length || !["status", "install", "remove", "restart"].includes(verb)) throw noSuchForm("service", args, SERVICE_USAGE);
  if (verb === "restart") return report(await deps.local().restart(), deps);
  const reached = await way(deps);
  const { view } = reached;
  if (!reached.routed && reached.silent) deps.say(`! Household didn't answer within ${READ_MS / 1000} s: this is what this command sees itself`);
  if (verb === "status") {
    if (values.json) deps.sayJson(view);
    else for (const line of statusLines(view)) deps.say(line);
    return true;
  }
  if (verb === "install") {
    const running = view.household;
    if (running?.runs === "outside" && !view.unavailable && !view.elsewhere.length && view.kind !== "foreign" && view.kind !== "unreadable") {
      // Only the running Household hands itself over, asked over its API: one this command can't ask is refused here.
      if (!reached.routed) {
        throw new HouseholdError(reached.older
          ? `the Household running now (pid ${running.pid}) is an older release, without this command: stop it, then run this again`
          : `Household is running (pid ${running.pid}) but not answering: stop it, then run this again`);
      }
      const ask = (pid: number) => confirmed(deps, values, `Household is running (pid ${pid}) in a terminal or in the background. Stop it and run it under the login service? Its bots keep running.`,
        `Household is running (pid ${pid}) outside the service: pass --yes to stop it and run it under the service`, true);
      if (!(await ask(running.pid))) { deps.say("Nothing changed."); return true; }
      let answer = await change(deps, "POST", { takeOver: true, pid: running.pid });
      // Another Household runs now than the one confirmed: asked again, for that one.
      if ("takeOver" in answer) {
        if (!(await ask(answer.pid))) { deps.say("Nothing changed."); return true; }
        answer = await change(deps, "POST", { takeOver: true, pid: answer.pid });
        if ("takeOver" in answer) throw new HouseholdError(answer.error);
      }
      return report(answer, deps);
    }
    if (!reached.routed) return report(await deps.local().install(), deps);
    const answer = await change(deps, "POST", {});
    if ("takeOver" in answer) throw new HouseholdError(`${answer.error}: run this again`);
    return report(answer, deps);
  }
  if (view.household?.runs === "service" && !(await confirmed(deps, values, "This stops Household now, and it won't start when you log in. Remove its login service?",
    "this stops Household now: pass --yes to remove its login service", false))) { deps.say("Nothing changed."); return true; }
  if (!reached.routed) return report(await deps.local().remove(), deps);
  const answer = await change(deps, "DELETE", undefined);
  if ("takeOver" in answer) throw new HouseholdError(answer.error);
  return report(answer, deps);
}

/** Says what a change came to, waits for what follows and checks it; exit 1 when it wasn't done or can't be confirmed. */
async function report(outcome: ServiceOutcome, deps: ServiceCommandDeps): Promise<true> {
  const done = outcome.done !== "already" && outcome.done !== "not-installed" && outcome.done !== "skipped";
  for (const line of outcome.words) deps.say(done ? `✓ ${line}` : line);
  if (outcome.trouble) { deps.say(`! ${outcome.trouble}`); deps.exitCode(1); }
  else if (outcome.done === "skipped" || (outcome.done === "not-installed" && outcome.next === undefined && outcome.words[0]?.startsWith("no login service"))) deps.exitCode(1);
  else if (!(await waitFor(outcome.next, outcome.before, deps))) deps.exitCode(1);
  if (outcome.done !== "removed" && outcome.done !== "not-installed") {
    // As it is now, whatever was waited for.
    for (const line of statusLines(await deps.local().status())) deps.say(line);
  }
  return true;
}

/** What `house update` asks once a release is current (`UpdateOptions.restartService`). */
export interface AfterUpdateDeps {
  /** Whether a file is at the login service's place (Household's own or not: the new release's restart says which). */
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
 * not, the owner is told to restart Household as before). What wasn't done, or can't be confirmed, is said with what
 * to do: in that release's own commands.
 */
export async function restartAfterUpdate(house: string, deps: AfterUpdateDeps): Promise<boolean> {
  if (!(await deps.installed())) return false;
  deps.say("Restarting Household through its login service…");
  const code = await deps.run([house, "service", "restart"]);
  if (code === 0) return true;
  if (code !== 2) {
    deps.say("! Household was not restarted through its login service (above, why): restart it yourself, or `house service install` to hand it over");
    return true;
  }
  // A release from before `house service`: this one restarts it, and what to do by hand is said in commands that
  // release has (launchctl's, systemctl's), never `house service`.
  try {
    const outcome = await deps.local().restart();
    for (const line of outcome.words) deps.say(outcome.done === "restarting" || outcome.done === "updated" ? `✓ ${line}` : line);
    const confirmed = !outcome.trouble && (outcome.done === "restarting" || outcome.done === "updated") && (!deps.commands || await waitFor(outcome.next, outcome.before, deps.commands));
    if (confirmed) return true;
    if (outcome.trouble) deps.say(`! ${outcome.trouble}`);
  } catch (error) {
    if (!(error instanceof HouseholdError)) throw error;
    deps.say(`! ${error.message}`);
  }
  const view = await deps.local().status();
  const commands = view.manager && view.file ? serviceCommands(view.manager, view.file) : undefined;
  deps.say(`! Household was not restarted through its login service: restart it yourself${commands ? ` (${commands.stop}, then ${commands.start})` : ""}`);
  return true;
}
