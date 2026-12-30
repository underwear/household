import { HouseholdError } from "../core/errors";
import { STOP_BOUND_MS } from "../core/stop-bounds";
import type { StopIdentity, Supervision } from "../app/login-service";
import { callControlOnce, UnknownOutcome } from "../infra/control-socket";

/*
 * `house stop`: stops the Household of this state folder gracefully, through its control socket's `/stop` (the same
 * stop as Ctrl-C or SIGTERM: the stop's gates shut, work under way saved within its bound, the lock let go), and waits
 * until it is really gone: its process exited and its lock let go. Only the owner's CLI asks: the control socket is a
 * unix socket in a private folder, and `/stop` is no `/api` route, so neither the admin nor a bot's tools reach it.
 *
 * It refuses, and stops nothing, while something supervises that Household and would start it again (its login
 * service's `KeepAlive` and `Restart=always`, another service): a stop that is undone a few seconds later is no stop.
 * The refusal names the command that stops it for good (`house service remove`). It never runs launchctl or systemctl
 * itself: changing a service is `house service`'s, with its own checks.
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

export interface StopCommandDeps {
  /** Its config and state folders, as this command resolves them: the daemon refuses a stop meant for other ones. */
  paths: { configFile: string; stateDir: string };
  /** Who holds the state folder's lock now (`lockHolder`): live, this user's, this boot. */
  holder(): { pid: number; holder: string; started: string } | undefined;
  /** Whether `pid` is a live process of this user. */
  alive(pid: number): boolean;
  /** Whether a Household answers on the control socket (bounded). */
  answers(): Promise<boolean>;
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
  if (supervision.by === "unknown") return `whether a service runs Household (pid ${pid}) can't be told (${supervision.why}), and one would start it again: nothing was stopped. Try again in a moment; \`house service status\` says what runs`;
  if (supervision.by === "other") return `Household (pid ${pid}) runs under ${supervision.name}, which starts it again when it exits: nothing was stopped. Stop it the way that service was set up`;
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
    // No lock held, yet something answers (a lock of another boot, say): what it is can't be told, so it isn't asked.
    if (await deps.answers()) throw new HouseholdError("a Household answers on the control socket, but none holds this state folder's lock: which one it is can't be told, so nothing was stopped. `house status` says what runs");
    deps.say("Household is not running: nothing to stop");
    return;
  }
  if (holder.holder !== "daemon") {
    deps.say(`Household is not running: nothing to stop (\`house ${holder.holder}\`, pid ${holder.pid}, is using its state folder; it ends by itself)`);
    return;
  }
  const { pid } = holder;
  const supervision = await deps.supervising(pid);
  if (supervision) throw new HouseholdError(supervisedWords(pid, supervision));
  let answer: StopAnswer;
  try {
    answer = await deps.ask({ pid, started: holder.started, configFile: deps.paths.configFile, stateDir: deps.paths.stateDir });
  } catch (error) {
    if (!(error instanceof UnknownOutcome)) throw error;
    // Its answer didn't come whole: whether it stops is what the wait below tells.
    deps.say(`Household (pid ${pid}) didn't answer clearly: waiting to see whether it stops`);
    answer = "asked";
  }
  if (answer === "absent") throw new HouseholdError(`Household (pid ${pid}) holds its lock but doesn't answer on its control socket, so it can't be asked to stop from here: if it is still starting, try again in a moment; otherwise \`kill ${pid}\` sends it the same graceful stop (SIGTERM)`);
  if (answer === "unsupported") throw new HouseholdError(`Household (pid ${pid}) runs a release from before \`house stop\`: stop it where it runs (Ctrl-C), or with \`kill ${pid}\`, the same graceful stop (SIGTERM)`);
  deps.say(`Household (pid ${pid}) is stopping: work under way is saved first (a sign-in renewal may take up to two minutes)…`);
  const gone = () => !deps.alive(pid) && deps.holder()?.pid !== pid;
  const began = now();
  let tick = began + PROGRESS_MS;
  while (!gone()) {
    if (now() - began >= limitMs) {
      const holds = deps.holder()?.pid === pid;
      deps.say(`! Household (pid ${pid}) is still running ${Math.round((now() - began) / 1000)} s after it was asked to stop: ${holds ? "its process is there and still holds its lock" : "it let go of its lock, but its process hasn't exited"}. `
        + `That is past its own two-minute stop bound, so something holds it up: \`house logs --problems\` says what it was doing; \`kill -9 ${pid}\` ends it at once (a sign-in renewal under way is then lost)`);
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
