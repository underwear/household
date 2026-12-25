import { openSync } from "node:fs";
import { HouseholdError } from "../core/errors";

/** How long `house onboard` waits for a Household it started in the background to answer, and how often it asks. */
export const START_WAIT_MS = 60_000;
const ASK_EVERY_MS = 500;

/** What starting Household in the background needs: whether it answers, how to start it, and where its log goes. */
export interface BackgroundStart {
  /** Whether a Household answers on the control socket now. */
  up(): Promise<boolean>;
  /** Starts `house start` detached from this terminal (its output to `log`): it runs on after this command ends. */
  start(): void;
  /** Where the started Household writes what it says, for the owner to look at when it does not answer. */
  log: string;
  /** Said once, as it starts it. */
  say(text: string): void;
  timeoutMs?: number;
  wait?: (ms: number) => Promise<void>;
}

/**
 * A running Household for what `house onboard` must ask of it (a plugin's setup, a Claude sign-in's VM): the one that
 * answers, else one started in the background (never in this process, which onboarding still needs), waited for until
 * it answers, at most `timeoutMs`. One that does not answer in time is said in plain words, with what to do instead.
 */
export async function ensureDaemon({ up, start, log, say, timeoutMs = START_WAIT_MS, wait = (ms) => Bun.sleep(ms) }: BackgroundStart): Promise<void> {
  if (await up()) return;
  say(`Starting Household in the background (its log: ${log})…`);
  start();
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    await wait(ASK_EVERY_MS);
    if (await up()) return;
  }
  throw new HouseholdError(`Household did not answer within ${Math.round(timeoutMs / 1000)} s of starting in the background (its log: ${log}): run \`house start\` in another terminal, then run \`house onboard\` again; what is set up so far is kept`);
}

/**
 * `house start` as this command was run (the compiled `house`, or `bun <main.ts>` in a checkout), detached from this
 * terminal, its output appended to `log`: Household runs on after `house onboard` ends.
 */
export function startDetached(execPath: string, argv: readonly string[], env: Record<string, string | undefined>, log: string): void {
  const script = argv[1];
  const command = script && /\.[cm]?[jt]s$/.test(script) ? [execPath, script, "start"] : [execPath, "start"];
  const out = openSync(log, "a", 0o600);
  const child = Bun.spawn(command, { stdin: "ignore", stdout: out, stderr: out, env, detached: true });
  child.unref();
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
