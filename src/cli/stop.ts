import { HouseholdError } from "../core/errors";
import { STOP_BOUND_MS } from "../core/stop-bounds";
import type { StopIdentity, Supervision } from "../app/login-service";
import { callControlOnce, UnknownOutcome } from "../infra/control-socket";
import { heldBy } from "../infra/instance-lock";

/*
 * `house stop`: stops the Household of this state folder gracefully, through its control socket's `/stop` (the same
 * stop as Ctrl-C or SIGTERM: the stop's gates shut, work under way saved within its bound, the lock let go), and waits
 * until it is really gone: its process exited and its lock let go. Only the owner's CLI asks: the control socket is a
 * unix socket in a private folder, and `/stop` is no `/api` route, so neither the admin nor a bot's tools reach it.
 *
 * It asks only when it is sure nothing supervises that Household (`LoginService.supervising`): its login service
 * (`KeepAlive`, `Restart=always`), another service, or anything it can't tell refuses, and stops nothing: a stop undone
 * a few seconds later is no stop. The refusal names what stops it for good (`house service remove`). It never runs
 * launchctl or systemctl to change anything: changing a service is `house service`'s, with its own checks.
 *
 * Which process is which goes by the lock's pid and start together (a pid may be another's later); a command to signal
 * a pid is suggested only for one the daemon itself confirmed, by answering the stop.
 */

export const STOP_USAGE = `  house stop                     stop Household running in the background or in another terminal, as Ctrl-C does:
                                 work under way is saved (up to two minutes), then it waits until Household has exited.
                                 Under its login service: house service remove instead (the service would start it
                                 again)`;

/** How long Household may take to be gone after it was asked: its own hard stop (two minutes), and a margin. */
export const STOP_GONE_MS = STOP_BOUND_MS + 30_000;
const PROGRESS_MS = 15_000;

/** The answer of the control socket's `/stop`: asked; nothing listens; a release whose daemon has no `/stop`. */
export type StopAnswer = "asked" | "absent" | "unsupported";

/** What answers on the control socket: nothing (no socket, a refused connection), a Household, or that can't be told. */
export type SocketProbe = "absent" | "answers" | { unclear: string };

export interface StopCommandDeps {
  /** Its config and state folders, as this command resolves them: the daemon refuses a stop meant for other ones. */
  paths: { configFile: string; stateDir: string };
  /** Who holds the state folder's lock now (`lockHolder`): live, this user's, this boot. */
  holder(): { pid: number; holder: string; started: string } | undefined;
  /** Whether `pid` is a live process of this user. */
  alive(pid: number): boolean;
  /** What answers on the control socket (`probeSocket`: bounded, nothing left running). */
  probe(): Promise<SocketProbe>;
  /** What supervises the Household of `pid`, and would start it again (`LoginService.supervising`): reads only. */
  supervising(pid: number): Promise<Supervision | undefined>;
  /** `/stop` over the control socket, once: a refusal (another Household than `identity`'s) throws its words; an unclear answer throws `UnknownOutcome`. */
  ask(identity: StopIdentity): Promise<StopAnswer>;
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

/** `/stop` on the control socket at `socket`, once, within 10 s (`StopCommandDeps.ask`). */
export async function askToStop(socket: string, identity: StopIdentity): Promise<StopAnswer> {
  try {
    return "absent" in (await callControlOnce(socket, "/stop", identity, { timeoutMs: 10_000 })) ? "absent" : "asked";
  } catch (error) {
    // The control socket's own answer for a route it doesn't have (404): a daemon of a release from before `/stop`.
    if (error instanceof HouseholdError && !(error instanceof UnknownOutcome) && error.message === "daemon: not found") return "unsupported";
    throw error;
  }
}

/** Why a supervised Household isn't stopped from here, with what stops it for good. */
function supervisedWords(pid: number, supervision: Supervision): string {
  if (supervision.by === "unknown") {
    return `whether a service runs Household (pid ${pid}) can't be told (${supervision.why}), and one would start it again: nothing was stopped. ${supervision.passing ? "Try again in a moment; " : ""}\`house service status\` says what runs`;
  }
  if (supervision.by === "other") return `Household (pid ${pid}) runs under ${supervision.name}, which starts it again when it exits: nothing was stopped. Stop it the way that service was set up`;
  if (supervision.outside) {
    return `Household's login service is loaded for this Household and starts it again as soon as the one running now (pid ${pid}, outside the service) stops: nothing was stopped. \`house service remove\` turns the service off${supervision.ours ? "" : " (it was set up by hand: stop it the way it was set up)"}; then \`house stop\` stops this one. \`house service install\` runs it under the service instead`;
  }
  if (!supervision.ours) return `Household (pid ${pid}) runs under a login service set up by hand, which starts it again when it exits: nothing was stopped. Stop it the way that service was set up`;
  return `Household (pid ${pid}) runs under its login service, which starts it again whenever it exits: nothing was stopped. \`house service remove\` stops it and keeps it from starting again (\`house service install\` turns it back on); \`house service restart\` restarts it`;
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
  const supervision = await deps.supervising(pid);
  if (supervision) throw new HouseholdError(supervisedWords(pid, supervision));
  const identity = { pid, started, configFile: deps.paths.configFile, stateDir: deps.paths.stateDir };
  // Whether the very process the lock names is the Household that took the stop: only its own answer says so (it checks
  // its pid and its lock's start). Without it, no command to signal a pid is ever suggested (the pid may be another's).
  let confirmed = false;
  let answer: StopAnswer;
  try {
    answer = await deps.ask(identity);
    confirmed = answer === "asked";
  } catch (error) {
    if (!(error instanceof UnknownOutcome)) throw error;
    // Its answer was lost. Asked again once (a stop asked twice is one stop): a refusal then is clear, and so is a
    // Household that took it; a socket gone means it is stopping. Otherwise the stop is unconfirmed until its exit is seen.
    await wait(2_000);
    try {
      answer = await deps.ask(identity);
      confirmed = answer === "asked";
      if (answer === "absent") answer = "asked";
    } catch (again) {
      if (!(again instanceof UnknownOutcome)) throw again;
      answer = "asked";
    }
    if (!confirmed) deps.say(`Household (pid ${pid}) didn't answer clearly: the stop is unconfirmed until it is seen to exit`);
  }
  if (answer === "absent") throw new HouseholdError(`this state folder's lock names pid ${pid}, but nothing answers on its control socket, so nothing was asked to stop: Household may still be starting (try again in a moment), or the lock is left from a process gone since, its pid now another's. \`house status\` says whether one runs`);
  if (answer === "unsupported") throw new HouseholdError(`this Household is from a release before the control socket's stop request: nothing was stopped. Stop it where it runs (Ctrl-C), or send its process SIGTERM, the same graceful stop (the lock names pid ${pid}: check that it is \`house start\` before you signal it)`);
  deps.say(`Household (pid ${pid}) is stopping: work under way is saved first (a sign-in renewal may take up to two minutes)…`);
  /** The lock still the one of the Household asked (its pid and its start). */
  const holds = () => { const now = deps.holder(); return now?.pid === pid && now.started === started; };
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
      const still = holds();
      const what = still ? `its lock still names it${confirmed ? " and its process is there" : ""}` : "it let go of its lock, but a process with its pid is still there";
      const signal = confirmed && still ? `; \`kill -9 ${pid}\` ends it at once, without the rest of its stop` : "";
      deps.say(`! Household (pid ${pid}) is still running ${Math.round((now() - began) / 1000)} s after it was asked to stop: ${what}. `
        + (confirmed ? `That is past its own two-minute stop bound, so something holds it up: \`house logs --problems\` says what it was doing${signal}` : "Whether that process is still Household can't be told from here: `house status` says whether one answers"));
      deps.exitCode(1);
      return;
    }
    if (now() >= tick) { deps.say(`Household is stopping (${Math.round((now() - began) / 1000)} s)…`); tick = now() + PROGRESS_MS; }
    await wait(250);
  }
  const next = deps.holder();
  if (next?.holder === "daemon") {
    // Something started another meanwhile (a supervisor this command couldn't see, a `house start`): said, not hidden.
    deps.say(`! Household (pid ${pid}) stopped, but another Household runs now (pid ${next.pid}): \`house status\` says what runs`);
    deps.exitCode(1);
    return;
  }
  deps.say(`✓ Household stopped (pid ${pid})`);
}
