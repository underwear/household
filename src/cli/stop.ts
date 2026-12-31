import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { HouseholdError } from "../core/errors";
import type { ServiceView } from "../core/login-service";
import { STOP_BOUND_MS } from "../core/stop-bounds";
import { HOUSE_STOP_REASON, type LaunchReport } from "../app/daemon";
import type { StopIdentity } from "../app/login-service";
import { callControlOnce, UnknownOutcome } from "../infra/control-socket";
import { heldBy } from "../infra/instance-lock";
import type { ServiceStop } from "../infra/service-units";

/*
 * `house stop`: stops a Household that Household itself started in the background (onboarding's start, which has no
 * Ctrl-C), gracefully, through its control socket's `/stop` (the same stop as Ctrl-C or SIGTERM: the stop's gates shut,
 * work under way saved within its bound, the lock let go), and waits until it is really gone: the lock no longer names
 * its pid and start, and its process has exited.
 *
 * It doesn't guess who supervises a process. It asks only when both hold:
 * - the daemon says Household's own background start started it (`/launch`: `background`, the mark only
 *   `startDetached` sets), with the lock's pid and start;
 * - the login service's own discovery (what `house service status` reads, unchanged) finds no service for this state
 *   folder: its own file or job, any service file of `house start` for these folders (the user's or the system's), or
 *   one whose command it doesn't read.
 * Anything else is refused, with how to stop it: Ctrl-C in its terminal, `house service remove`, or the way it was
 * started. The daemon checks the mark too (`reason: "house-stop"` on `/stop`), so no CLI stops another kind with it.
 *
 * Only the owner's CLI asks: the control socket is a unix socket in a private folder, and `/stop` is no `/api` route.
 * No command to signal a pid is ever suggested: by the time one would be, the pid may be another process's.
 */

export const STOP_USAGE = `  house stop                     stop a Household that Household started in the background (house onboard does), as
                                 Ctrl-C would: work under way is saved (up to two minutes), then it waits until it has
                                 exited. One started any other way is stopped the way it was started: Ctrl-C in its
                                 terminal, house service remove for its login service`;

/** How long Household may take to be gone after it was asked: its own hard stop (two minutes), and a margin. */
export const STOP_GONE_MS = STOP_BOUND_MS + 30_000;
const PROGRESS_MS = 15_000;
/** How long `/launch` may take. */
const LAUNCH_MS = 5_000;

/** The answer of the control socket's `/stop`: asked (it said it is stopping); nothing listens. */
export type StopAnswer = "asked" | "absent";

/** `/launch`: its report; nothing listens; a release whose daemon doesn't say (before `house stop`). */
export type LaunchAnswer = LaunchReport | "absent" | "unsupported";

/** What answers on the control socket: nothing (no socket, a refused connection), a Household, or that can't be told. */
export type SocketProbe = "absent" | "answers" | { unclear: string };

/** What the login service's discovery finds, for this state folder (`serviceCheck`); or why it can't be told. */
export type ServiceCheck = {
  view: ServiceView;
  /** The services of `house start` found, the user's and the system's, and those whose command isn't read. */
  user: ServiceStop[];
  system: ServiceStop[];
  unclear: string[];
  /** Whether a service's state folder (none: the default) is this Household's. */
  thisState(stateDir: string | undefined): boolean;
} | { unknown: string };

/** `/stop` as `house stop` sends it: the identity, and its reason (refused by a daemon not started in the background). */
export type HouseStopRequest = StopIdentity & { reason: typeof HOUSE_STOP_REASON };

export interface StopCommandDeps {
  /** Its config and state folders, as this command resolves them: the daemon refuses a stop meant for other ones. */
  paths: { configFile: string; stateDir: string };
  /** Who holds the state folder's lock now (`lockHolder`): live, this user's, this boot. */
  holder(): { pid: number; holder: string; started: string } | undefined;
  /** Whether `pid` is a live process of this user. */
  alive(pid: number): boolean;
  /** What answers on the control socket (`probeSocket`: bounded, nothing left running). */
  probe(): Promise<SocketProbe>;
  /** How the daemon on the control socket was started (`askLaunch`). */
  launch(): Promise<LaunchAnswer>;
  /** What the login service's discovery finds (`serviceCheck`): reads only. */
  services(): Promise<ServiceCheck>;
  /** `/stop` over the control socket, once: a refusal throws its words; an answer that isn't the stop's throws `UnknownOutcome`. */
  ask(request: HouseStopRequest): Promise<StopAnswer>;
  say(text: string): void;
  exitCode(code: number): void;
  wait?(ms: number): Promise<void>;
  now?(): number;
  /** How long to wait for it to be gone (`STOP_GONE_MS`). */
  limitMs?: number;
}

/** How long the control socket's `/status` may take before what answers there can't be told. */
export const PROBE_MS = 5_000;

/**
 * Asks `/status` on the control socket at `socket`, within `timeoutMs` for the whole of it: absent only for no socket
 * file or a refused connection; anything else that isn't a whole answer (an error status, a timeout, a cut) is unclear.
 * Aborted at its bound, its timer cleared: nothing of it keeps the process.
 */
export async function probeSocket(socket: string, timeoutMs = PROBE_MS): Promise<SocketProbe> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetch("http://household/status", { unix: socket, method: "POST", signal: abort.signal });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ECONNREFUSED") return "absent";
      return { unclear: abort.signal.aborted ? `no answer within ${Math.round(timeoutMs / 1000)} s` : `the connection failed: ${code ?? (error as Error).name}` };
    }
    let body: unknown;
    try { body = await response.json(); } catch {
      return { unclear: abort.signal.aborted ? `its answer didn't come whole within ${Math.round(timeoutMs / 1000)} s` : "its answer wasn't whole" };
    }
    if (!response.ok) return { unclear: `it answered ${response.status}` };
    return typeof body === "object" && body !== null && "result" in body ? "answers" : { unclear: "its answer is not one Household gives" };
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

/** The control socket's own answer for a route it doesn't have (404): a daemon of an earlier release. */
const notFound = (error: unknown) => error instanceof HouseholdError && !(error instanceof UnknownOutcome) && error.message === "daemon: not found";

/** `/launch` on the control socket at `socket`, within 5 s; an answer that isn't one throws `UnknownOutcome`. */
export async function askLaunch(socket: string): Promise<LaunchAnswer> {
  let answer;
  try {
    answer = await callControlOnce<unknown>(socket, "/launch", {}, { timeoutMs: LAUNCH_MS });
  } catch (error) {
    if (notFound(error)) return "unsupported";
    throw error;
  }
  if ("absent" in answer) return "absent";
  const report = answer.result as Partial<LaunchReport> | null;
  if (typeof report?.pid !== "number" || !["background", "terminal", "other"].includes(report.launch as string) || (report.started !== undefined && typeof report.started !== "string")) {
    throw new UnknownOutcome("its answer to /launch is not one Household gives");
  }
  return report as LaunchReport;
}

/** `/stop` on the control socket at `socket`, once, within 10 s: "asked" only for its own answer (`stopping: true`). */
export async function askToStop(socket: string, request: HouseStopRequest): Promise<StopAnswer> {
  const answer = await callControlOnce<unknown>(socket, "/stop", request, { timeoutMs: 10_000 });
  if ("absent" in answer) return "absent";
  if ((answer.result as { stopping?: unknown } | null)?.stopping !== true) throw new UnknownOutcome("its answer is not the stop's");
  return "asked";
}

/** The same folder (resolved, and its links followed when it exists). */
export function sameFolder(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true;
  try { return realpathSync(a) === realpathSync(b); } catch { return false; }
}

/** What `serviceCheck` reads with: the login service's status and its scans of the service folders (all unchanged). */
export interface ServiceCheckDeps {
  /** The user's home as the user database has it; none when it can't be told. */
  home(): Promise<string | undefined>;
  status(): Promise<ServiceView>;
  installed(home: string): Promise<{ found: ServiceStop[]; unclear: string[] }>;
  system(): Promise<{ found: ServiceStop[]; unclear: string[] }>;
}

/** The login service's discovery for `stateDir`, as `house service status` reads it. */
export async function serviceCheck(stateDir: string, deps: ServiceCheckDeps): Promise<ServiceCheck> {
  const home = await deps.home();
  if (home === undefined) return { unknown: "Household can't tell your home folder from the user database, so it can't look for a service of this Household" };
  const view = await deps.status();
  const [user, system] = [await deps.installed(home), await deps.system()];
  const defaultState = join(home, ".local", "state", "household");
  return { view, user: user.found, system: system.found, unclear: [...user.unclear, ...system.unclear], thisState: (dir) => sameFolder(dir ?? defaultState, stateDir) };
}

/** Why a service found for this state folder (or one that can't be told) keeps `house stop` from asking; none when none is. */
export function serviceRefusal(pid: number, check: ServiceCheck): string | undefined {
  const nothing = "nothing was stopped";
  if ("unknown" in check) return `${check.unknown}: ${nothing}`;
  const { view } = check;
  if (view.uncertain) return `whether a service runs Household (pid ${pid}) can't be told (its manager didn't answer clearly: ${view.uncertain}): ${nothing}. Try again in a moment; \`house service status\` says what runs`;
  if (view.household?.runs === "service") return `Household (pid ${pid}) runs under its login service: ${nothing}. \`house service remove\` stops it and keeps it from starting again; \`house service restart\` restarts it`;
  if (view.strangerJob) return `a job is loaded under Household's name without Household's file at ${view.file}, so what it starts can't be told: ${nothing}. Stop Household the way it was started`;
  if (view.kind === "ours") return `Household's login service is set up (${view.file}), and may start Household again once this one (pid ${pid}) stops: ${nothing}. \`house service remove\` stops Household and turns the service off`;
  if (view.handMade || view.kind === "unreadable") return `a service set up by hand is at ${view.file}, and may start Household again: ${nothing}. Stop Household the way it was started`;
  const here = [
    ...check.user.filter((service) => service.file !== view.file && check.thisState(service.stateDir)).map((service) => `the service ${service.file}`),
    ...check.system.filter((service) => check.thisState(service.stateDir)).map((service) => `the system service ${service.file}`),
  ];
  if (here.length) return `${here.join(" and ")} ${here.length === 1 ? "runs" : "run"} Household for this state folder, and may start it again: ${nothing}. Stop Household the way it was started`;
  if (check.unclear.length) return `${check.unclear.join(", ")} ${check.unclear.length === 1 ? "runs" : "run"} \`house\` some way Household doesn't read, so whether ${check.unclear.length === 1 ? "it starts" : "one starts"} this Household can't be told: ${nothing}. Stop Household the way it was started`;
  return undefined;
}

/** Why the daemon answering isn't one `house stop` stops, by how it was started; none for Household's own background start. */
function launchRefusal(pid: number, started: string, launch: LaunchAnswer): string | undefined {
  if (launch === "absent") return `this state folder's lock names pid ${pid}, but nothing answers on its control socket, so nothing was asked to stop: Household may still be starting (try again in a moment), or the lock is left from a process gone since. \`house status\` says whether one runs`;
  if (launch === "unsupported") return "this Household is from a release before house stop, which doesn't say how it was started: nothing was stopped. Stop it the way it was started: Ctrl-C where it runs in a terminal, or, for one setup started in the background, SIGTERM to its process (the same graceful stop)";
  if (launch.pid !== pid || launch.started !== started) return `the Household answering on the control socket (pid ${launch.pid}) isn't the one holding this state folder's lock (pid ${pid}): nothing was stopped. \`house status\` says what runs`;
  if (launch.launch === "terminal") return `Household (pid ${pid}) runs in a terminal: nothing was stopped. Stop it with Ctrl-C where it runs`;
  if (launch.launch === "other") return `Household (pid ${pid}) wasn't started in the background by Household (a service, a script, some other way): nothing was stopped. Stop it the way it was started`;
  return undefined;
}

/** `house stop`. Exit 0: stopped, or nothing was running; 1 (or an error): not stopped, or not confirmed gone in time. */
export async function stopHousehold(deps: StopCommandDeps): Promise<void> {
  const wait = deps.wait ?? ((ms: number) => Bun.sleep(ms));
  const now = deps.now ?? Date.now;
  const limitMs = deps.limitMs ?? STOP_GONE_MS;
  const holder = deps.holder();
  if (!holder) {
    // No lock held: nothing runs only when nothing answers either, for sure. Something answering (a lock of another
    // boot, say) or an answer that can't be told is not taken for nothing.
    const found = await deps.probe();
    if (found === "absent") { deps.say("Household is not running: nothing to stop"); return; }
    if (found === "answers") throw new HouseholdError("a Household answers on the control socket, but none holds this state folder's lock: which one it is can't be told, so nothing was stopped. `house status` says what runs");
    throw new HouseholdError(`no Household holds this state folder's lock, but its control socket didn't answer clearly (${found.unclear}): whether one runs can't be told, so nothing was stopped. \`house status\` says what runs`);
  }
  if (holder.holder !== "daemon") {
    deps.say(`Household is not running: nothing to stop (${heldBy(holder)})`);
    return;
  }
  const { pid, started } = holder;
  /** Everything that must hold before a stop is asked, read afresh: the lock's holder, how it was started, no service. */
  const refusal = async (): Promise<{ absent: true } | { words: string } | undefined> => {
    const current = deps.holder();
    // The lock let go: it is stopping or gone (what the wait below tells); not asked.
    if (!current) return { absent: true };
    if (current.pid !== pid || current.started !== started) return { words: `the Household holding this state folder's lock changed meanwhile (pid ${current.pid} now): nothing more was asked. \`house status\` says what runs` };
    const launch = await deps.launch();
    if (launch === "absent") return { absent: true };
    const words = launchRefusal(pid, started, launch) ?? serviceRefusal(pid, await deps.services());
    return words ? { words } : undefined;
  };
  const first = await refusal();
  if (first && "words" in first) throw new HouseholdError(first.words);
  if (first) {
    if (!deps.holder()) { deps.say("Household is not running: nothing to stop"); return; }
    throw new HouseholdError(launchRefusal(pid, started, "absent")!);
  }
  const request: HouseStopRequest = { pid, started, configFile: deps.paths.configFile, stateDir: deps.paths.stateDir, reason: HOUSE_STOP_REASON };
  // Whether Household itself answered that it is stopping; otherwise the stop is unconfirmed until its exit is seen.
  let confirmed = false;
  try {
    confirmed = (await deps.ask(request)) === "asked";
    if (!confirmed) throw new HouseholdError(launchRefusal(pid, started, "absent")!);
  } catch (error) {
    if (!(error instanceof UnknownOutcome)) throw error;
    // Its answer was lost: the first request may have reached it. Asked again only once everything is checked afresh;
    // a socket gone by then means it is stopping.
    deps.say(`Household (pid ${pid}) didn't answer clearly: the stop is unconfirmed until it is seen to exit`);
    await wait(2_000);
    const again = await refusal();
    if (again && "words" in again) throw new HouseholdError(`the first stop request may have reached Household (pid ${pid}), so it may be stopping; it wasn't asked again: ${again.words}`);
    if (!again) {
      try {
        confirmed = (await deps.ask(request)) === "asked";
      } catch (retry) {
        if (!(retry instanceof UnknownOutcome)) throw new HouseholdError(`the first stop request may have reached Household (pid ${pid}), so it may be stopping: ${(retry as Error).message}`);
      }
    }
  }
  deps.say(`Household (pid ${pid}) is stopping: work under way is saved first (a sign-in renewal may take up to two minutes)…`);
  /** The lock still the one of the Household asked (its pid and its start). */
  const holds = () => { const current = deps.holder(); return current?.pid === pid && current.started === started; };
  const gone = () => {
    if (holds()) return false;
    // Its pid holding the lock with another start: that pid is a new process, so the one asked has exited.
    if (deps.holder()?.pid === pid) return true;
    return !deps.alive(pid);
  };
  const began = now();
  let tick = began + PROGRESS_MS;
  while (!gone()) {
    if (now() - began >= limitMs) {
      const what = holds() ? "its lock still names it" : "it let go of its lock, but a process with its pid is still there";
      deps.say(`! Household (pid ${pid}) is still running ${Math.round((now() - began) / 1000)} s after it was asked to stop: ${what}. `
        + (confirmed ? "That is past its own two-minute stop bound, so something holds it up: `house logs --problems` says what it was doing" : "Whether that process is still Household can't be told from here: `house status` says whether one answers"));
      deps.exitCode(1);
      return;
    }
    if (now() >= tick) { deps.say(`Household is stopping (${Math.round((now() - began) / 1000)} s)…`); tick = now() + PROGRESS_MS; }
    await wait(250);
  }
  const next = deps.holder();
  if (next?.holder === "daemon") {
    // Something started another meanwhile (a `house start`, a service it couldn't see): said, not hidden.
    deps.say(`! Household (pid ${pid}) stopped, but another Household runs now (pid ${next.pid}): \`house status\` says what runs`);
    deps.exitCode(1);
    return;
  }
  deps.say(`✓ Household stopped (pid ${pid})`);
}
