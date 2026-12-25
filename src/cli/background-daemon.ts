import { closeSync, mkdirSync, openSync } from "node:fs";
import { join, resolve } from "node:path";
import { HouseholdError } from "../core/errors";
import { callControl } from "../infra/control-socket";

/** What `house onboard` says to do when the Household it started does not answer in time. */
const ONBOARD_AGAIN = "run `house onboard` again (what is set up so far is kept)";
/** How long `house onboard` waits for a Household it started in the background to answer, and how often it asks. */
export const START_WAIT_MS = 60_000;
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
  /** Said once, as it starts it. */
  say(text: string): void;
  timeoutMs?: number;
  wait?: (ms: number) => Promise<void>;
  /** What to do once it answers, said when it does not in time (default: `house onboard`'s). */
  again?: string;
}

/**
 * A running Household for what `house onboard` or `house key signin` must ask of it (a plugin's setup, any sign-in): the
 * one that answers, else one started in the background (never in this process, which still needs it), waited for until
 * it answers, at most `timeoutMs`. One that does not answer in time is said in plain words, with what to do instead.
 */
export async function ensureDaemon({ up, start, log, say, timeoutMs = START_WAIT_MS, wait = (ms) => Bun.sleep(ms), again = ONBOARD_AGAIN }: BackgroundStart): Promise<void> {
  const found = await up();
  if (found === "running") return;
  // One answering while it starts (its API, its first reload not there yet) is waited for, never started again.
  if (found === "starting") say("Household is starting: waiting for it…");
  else {
    say(`Starting Household in the background (its log: ${log})…`);
    start();
  }
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    await wait(ASK_EVERY_MS);
    if (await up() === "running") return;
  }
  // Not told to start another: the one started may still be coming up, and a second would meet its lock.
  const what = found === "starting" ? `did not finish starting within ${Math.round(timeoutMs / 1000)} s` : `did not answer within ${Math.round(timeoutMs / 1000)} s of starting in the background`;
  throw new HouseholdError(`Household ${what}: it may still be starting: check \`house status\`, or see its log: ${log}; then ${again}`);
}

/** Where a Household started in the background by `house onboard` writes what it says. */
export const daemonLog = (stateDir: string) => join(stateDir, "daemon.log");

/** What `startDetached` spawns with: Bun's own (`Bun.spawn`), or a test's. */
export type Spawner = (command: string[], options: { stdin: "ignore"; stdout: number; stderr: number; env: Record<string, string | undefined>; detached: true }) => { unref(): void };

/**
 * `house start` as this command was run (the compiled `house` as `[execPath, "start"]`, or in a checkout
 * `[bun, <main.ts, absolute>, "start"]`), detached from this terminal, its output appended to its log in the state folder
 * (made first, 0700, as `house start` makes it, on a first run; the log 0600): Household runs on after `house onboard` ends.
 */
export function startDetached({ execPath, argv, env, stateDir, spawn = (command, options) => Bun.spawn(command, options) }: { execPath: string; argv: readonly string[]; env: Record<string, string | undefined>; stateDir: string; spawn?: Spawner }): void {
  const script = argv[1];
  const command = script && /\.[cm]?[jt]s$/.test(script) ? [execPath, resolve(script), "start"] : [execPath, "start"];
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const out = openSync(daemonLog(stateDir), "a", 0o600);
  try {
    spawn(command, { stdin: "ignore", stdout: out, stderr: out, env, detached: true }).unref();
  } finally {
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
 * background by `start` when none does (`ensureDaemon`), never in this process; and `setupPath`, a plugin's setup path,
 * that Household brought up first (`pluginSetupPath`).
 */
export function onboardingDaemon({ plugins, up, start, log, say }: { plugins: readonly SetupPlugin[]; up(): Promise<DaemonState>; start(): void; log: string; say(text: string): void }) {
  const ensure = () => ensureDaemon({ up, start, log, say });
  return { ensure, setupPath: pluginSetupPath(plugins, ensure) };
}
