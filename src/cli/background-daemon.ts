import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { HouseholdError } from "../core/errors";
import { callControl } from "../infra/control-socket";

/** What `house onboard` says to do when the Household it started does not answer in time. */
const ONBOARD_AGAIN = "run `house onboard --cli` again (what is set up so far is kept)";
/** How long a Household started in the background has to answer at all (its control socket). */
export const START_WAIT_MS = 60_000;
/**
 * How long one that answers may then take to finish starting: its first reload boots every bot, which with several
 * takes minutes. Said every `PROGRESS_EVERY_MS` meanwhile.
 */
export const STARTING_WAIT_MS = 5 * 60_000;
const PROGRESS_EVERY_MS = 15_000;
const ASK_EVERY_MS = 500;

/**
 * A Household on the control socket: `running` once it has started (its API and first reload are there), `starting`
 * while it answers `/status` but has not yet; undefined when none answers.
 */
export type DaemonState = "running" | "starting" | undefined;

/** The Household on `socket`, as its `/status` says. */
export async function daemonState(socket: string): Promise<DaemonState> {
  const status = await callControl<{ state?: unknown }>(socket, "/status");
  if (status === undefined) return undefined;
  return status?.state === "running" ? "running" : "starting";
}

/** What starting Household in the background needs: whether it answers, how to start it, and where its log goes. */
export interface BackgroundStart {
  /** The Household on the control socket now (`daemonState`). */
  up(): Promise<DaemonState>;
  /** Starts `house start` detached from this terminal (its output to `log`): it runs on after this command ends. */
  start(): void;
  /** Where the started Household writes what it says, for the owner to look at when it does not answer. */
  log: string;
  /** Where its lines go: as it starts it (unless `quiet`), while it is slow to come up. */
  say(text: string): void;
  /** Nothing said as it starts it (`house onboard`: it goes on to what it asked); its log is named only if it does not come. */
  quiet?: boolean;
  /** How long it has to answer at all (default `START_WAIT_MS`). */
  timeoutMs?: number;
  /** How long, once it answers, it may take to finish starting (default `STARTING_WAIT_MS`). */
  startingMs?: number;
  /** How often a line says it is still starting (default 15 s). */
  progressMs?: number;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
  /** What to do once it answers, said when it does not in time (default: `house onboard`'s). */
  again?: string;
}

/**
 * A running Household for what `house onboard` or `house key signin` must ask of it (a plugin's setup, any sign-in): the
 * one that runs, else one started in the background (never in this process, which still needs it). Waited for in two
 * steps: until it answers, at most `timeoutMs`; then, while it says it is starting (its first reload boots every bot),
 * at most `startingMs`, a line said every `progressMs`. Never started twice: one that answers while starting is only
 * waited for. One that does not come in time is said in plain words, with what to do instead.
 */
export async function ensureDaemon({ up, start, log, say, quiet = false, timeoutMs = START_WAIT_MS, startingMs = STARTING_WAIT_MS, progressMs = PROGRESS_EVERY_MS, wait = (ms) => Bun.sleep(ms), now = () => Date.now(), again = ONBOARD_AGAIN }: BackgroundStart): Promise<void> {
  const found = await up();
  if (found === "running") return;
  const began = now();
  // One answering while it starts (its API, its first reload not there yet) is waited for, never started again.
  if (found === "starting") say("Household is starting: waiting for it…");
  else {
    if (!quiet) say("Starting Household…");
    start();
  }
  let answered = found === "starting" ? began : undefined;
  let progress = began + progressMs;
  // Not told to start another at either limit: the one started may still be coming up, and a second would meet its lock.
  const late = (what: string) => new HouseholdError(`Household ${what}: it may still be starting: check \`house status\`, or see its log: ${log}; then ${again}`);
  for (;;) {
    await wait(ASK_EVERY_MS);
    const state = await up();
    if (state === "running") return;
    const at = now();
    if (answered === undefined && state === "starting") answered = at;
    if (answered === undefined) {
      if (at - began >= timeoutMs) throw late(`did not answer within ${Math.round(timeoutMs / 1000)} s of starting in the background`);
      continue;
    }
    if (at - answered >= startingMs) throw late(`did not finish starting within ${Math.round(startingMs / 1000)} s`);
    if (at >= progress) {
      say(`Household is still starting (${Math.round((at - began) / 1000)} s)…`);
      progress = at + progressMs;
    }
  }
}

/** Where a Household started in the background by `house onboard` writes what it says. */
export const daemonLog = (stateDir: string) => join(stateDir, "daemon.log");

/**
 * What `startDetached` spawns with: Bun's own (`Bun.spawn`), or a test's. Its stdio: no stdin, the log twice, and the
 * mark of Household's own background start as descriptor 3 (`BACKGROUND_MARK`).
 */
export type Spawner = (command: string[], options: { stdio: ["ignore", number, number, number]; env: Record<string, string | undefined>; detached: true }) => { unref(): void };

/**
 * The mark of Household's own background start: the one line `startDetached` hands the `house start` it spawns, and
 * only it, as descriptor 3, a file of its own already unlinked (written, opened to be read, removed before the spawn).
 * It is bound to that one spawn: no environment value (which every child inherits, whatever deletes it), no file by
 * name. `house start` reads it once and closes it (`takeBackgroundMark`), so nothing it starts has it.
 */
export const BACKGROUND_MARK = "household-background-start\n";

/**
 * Whether descriptor `fd` (3) is Household's background mark: a regular file (never a pipe, a socket or a terminal,
 * which could block or be someone else's: a service's socket activation passes one there) holding exactly its line.
 * Read once from its start, bounded, then closed when it is a file, so nothing this process starts inherits it.
 */
export function takeBackgroundMark(fd = 3): boolean {
  let file: boolean;
  try { file = fstatSync(fd).isFile(); } catch { return false; }
  if (!file) return false;
  try {
    const bytes = Buffer.alloc(BACKGROUND_MARK.length + 1);
    const read = readSync(fd, bytes, 0, bytes.length, 0);
    return bytes.subarray(0, read).toString("utf8") === BACKGROUND_MARK;
  } catch { return false; } finally {
    try { closeSync(fd); } catch { /* closed already */ }
  }
}

/** How `house start` was started: a terminal (whatever else), Household's own background start (its mark), or else. */
export function launchOf(terminal: boolean, marked: boolean): "background" | "terminal" | "other" {
  return terminal ? "terminal" : marked ? "background" : "other";
}

/**
 * `house start` as this command was run (the compiled `house` as `[execPath, "start"]`, or in a checkout
 * `[bun, <main.ts, absolute>, "start"]`), detached from this terminal, its output appended to its log in the state folder
 * (made first, 0700, as `house start` makes it, on a first run; the log 0600): Household runs on after `house onboard`
 * ends. It is handed the background mark as descriptor 3 (`BACKGROUND_MARK`).
 */
export function startDetached({ execPath, argv, env, stateDir, spawn = (command, options) => Bun.spawn(command, options) }: { execPath: string; argv: readonly string[]; env: Record<string, string | undefined>; stateDir: string; spawn?: Spawner }): void {
  const script = argv[1];
  const command = script && /\.[cm]?[jt]s$/.test(script) ? [execPath, resolve(script), "start"] : [execPath, "start"];
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const out = openSync(daemonLog(stateDir), "a", 0o600);
  // The mark: a file of its own (exclusive, 0600) written, opened to be read, and removed before the spawn, so only the
  // descriptor handed to this one child is left of it.
  const markFile = join(stateDir, `.background-mark-${randomBytes(8).toString("hex")}`);
  let mark: number | undefined;
  try {
    const writing = openSync(markFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try { writeSync(writing, BACKGROUND_MARK); } finally { closeSync(writing); }
    mark = openSync(markFile, constants.O_RDONLY);
    rmSync(markFile, { force: true });
    spawn(command, { stdio: ["ignore", out, out, mark], env, detached: true }).unref();
  } finally {
    rmSync(markFile, { force: true });
    if (mark !== undefined) closeSync(mark);
    closeSync(out);
  }
}

/** A bundled plugin as the CLI reads it (`readBundled`): what `pluginSetupPath` asks of it. */
export interface SetupPlugin { id: string; label: string; on: boolean; failed?: true; kinds: readonly string[] }

/**
 * Where the setup of the plugin whose kind `kind` is answers `what` (`/api/plugins/<id>/setup/…`): a messenger plugin's
 * setup runs in the daemon (its token asked of its service there), which `ensure` brings up first when it does not run.
 * A plugin off, failed or unknown is said before anything is started.
 */
export const pluginSetupPath = (plugins: readonly SetupPlugin[], ensure: () => Promise<void>) => async (kind: string, what: string): Promise<string> => {
  const plugin = plugins.find((each) => each.kinds.includes(kind));
  if (!plugin?.on) throw new HouseholdError(plugin ? `plugin ${plugin.label} is ${plugin.failed ? "not working (`house plugin ls` says why)" : `off: turn it on first (\`house plugin enable ${plugin.id}\`)`}` : `no messenger sets up channels of kind ${kind}`);
  await ensure();
  return `/api/plugins/${encodeURIComponent(plugin.id)}/setup/${what}`;
};

/**
 * What `house onboard` asks of a running Household, wired (main.ts): `ensure`, a Household that answers, started in the
 * background by `start` when none does (`ensureDaemon`, quietly: the step goes on to what it asked, and its log is named
 * only if it does not come), never in this process; and `setupPath`, a plugin's setup path, that Household brought up
 * first (`pluginSetupPath`).
 */
export function onboardingDaemon({ plugins, up, start, log, say }: { plugins: readonly SetupPlugin[]; up(): Promise<DaemonState>; start(): void; log: string; say(text: string): void }) {
  const ensure = () => ensureDaemon({ up, start, log, say, quiet: true });
  return { ensure, setupPath: pluginSetupPath(plugins, ensure) };
}
