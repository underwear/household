import { pidState } from "./instance-lock";
import { runCommand } from "./process";

/*
 * A verified stop of a Household outside this process: the pid its instance lock names is signalled only once `ps` says
 * it is that process (a `house … start`, started when the lock says, within a minute), never a pid reused by another
 * program since. SIGTERM only, and then a wait for its own graceful stop: never SIGKILL, which could cut a sign-in
 * renewal off before it saves its new tokens (core/stop-bounds.ts: Household exits by itself within its bound).
 */

/** What `ps` says of a process: its command line and when it started (ms since the epoch). */
export interface ProcessIdentity { command: string; startedAt: number }

/** `ps`'s elapsed time (`[[dd-]hh:]mm:ss`) in seconds; undefined when it isn't one. */
export function elapsedSeconds(text: string): number | undefined {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text.trim());
  if (!match) return undefined;
  const [, days = "0", hours = "0", minutes, seconds] = match;
  return ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
}

/** `pid`'s command line and start, as `ps` says (on macOS and Linux alike); none when it can't say. */
export async function processIdentity(pid: number, run = runCommand, now = Date.now): Promise<ProcessIdentity | undefined> {
  const shown = await run(["ps", "-o", "etime=", "-o", "command=", "-p", String(pid)], { timeoutMs: 10_000 });
  const line = shown.ok ? shown.stdout.trim().split("\n")[0]?.trim() : undefined;
  const match = line ? /^(\S+)\s+(.*)$/.exec(line) : undefined;
  const elapsed = match ? elapsedSeconds(match[1]!) : undefined;
  return match && elapsed !== undefined ? { command: match[2]!, startedAt: now() - elapsed * 1000 } : undefined;
}

/** A Household daemon's command line: the compiled `…/house start`, or a checkout's `bun …/main.ts start`. */
export const looksLikeHousehold = (command: string) => /(?:^|\/)house\s+start(?:\s|$)|\/src\/cli\/main\.ts\s+start(?:\s|$)/.test(command);

/** How far a process's start, as `ps` gives it (to the second), may be from the lock's and still be the same. */
const SAME_START_MS = 60_000;

export interface VerifiedStop {
  pid: number;
  /** When the lock says its holder started (ISO). */
  started: string;
  /** How long its own stop may take before this gives up waiting. */
  timeoutMs: number;
  identity?: (pid: number) => Promise<ProcessIdentity | undefined>;
  alive?: (pid: number) => boolean;
  signal?: (pid: number) => void;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Said every 15 s while it stops. */
  say?: (line: string) => void;
}

/** Stops it (see above): none when it stopped or was gone already; else why it wasn't stopped, in words. */
export async function stopVerified({ pid, started, timeoutMs, identity = (each) => processIdentity(each), alive = (each) => pidState(each) === "alive", signal = (each) => process.kill(each, "SIGTERM"), wait = (ms) => Bun.sleep(ms), now = Date.now, say }: VerifiedStop): Promise<string | undefined> {
  if (!alive(pid)) return undefined;
  const seen = await identity(pid);
  const startedAt = Date.parse(started);
  if (!seen || !looksLikeHousehold(seen.command)) return `pid ${pid} doesn't look like Household now, so it was left alone`;
  if (Number.isNaN(startedAt) || Math.abs(seen.startedAt - startedAt) > SAME_START_MS) return `pid ${pid} started at another time than the Household its lock names, so it was left alone`;
  try { signal(pid); } catch { return alive(pid) ? `pid ${pid} could not be signalled` : undefined; }
  const began = now();
  let next = began + 15_000;
  while (alive(pid)) {
    if (now() - began >= timeoutMs) return `it is still stopping after ${Math.round(timeoutMs / 1000)} s`;
    if (now() >= next) { say?.(`Household is still stopping (pid ${pid}, ${Math.round((now() - began) / 1000)} s)…`); next = now() + 15_000; }
    await wait(500);
  }
  return undefined;
}
