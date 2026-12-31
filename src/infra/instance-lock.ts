import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmdirSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { HouseholdError } from "../core/errors";
import { callControl } from "./control-socket";
import { ageOf, changeIfOwn, readText, takeLockAsync, type Verdict } from "./takeover-lock";

/*
 * The structural single-instance guard (p2-design.md §4; D-66): one daemon per state dir (and no import or migration
 * beside it), decided before anything of it is read or written. A second start fails here, before the database opens
 * (its migration, the backup before it, every service's constructor), so it changes nothing of the running one's.
 *
 * The lock holds its holder's pid, the machine's boot time as the holder saw it, and a random nonce. It never needs
 * removing by hand: a lock is stale, and taken over, when its pid is gone, when the process under that pid is not this
 * user's (EPERM: it cannot be a Household of this state dir), when it was written in another boot (a reboot or a power
 * cut: its pid may be anyone's now), or when it does not read as one at all. How it is made, taken over (one winner)
 * and released (only by its holder): infra/takeover-lock.ts, shared with the backup lock.
 */

/** The lock's file, in the state dir. */
export const instanceLockFile = (stateDir: string) => join(stateDir, "daemon.lock");

/** How far two readings of the boot time may differ and still be one boot (the clock adjusted meanwhile). */
export const SAME_BOOT_MS = 60_000;

const lockSchema = z.strictObject({
  pid: z.number().int().positive(),
  /** When the machine booted, as its holder saw it (ms since the epoch). */
  boot: z.number(),
  nonce: z.string().regex(/^[0-9a-f]{32}$/),
  /**
   * What holds it: the daemon, or a command that must not run beside it (an export or `house parked` with it stopped; a
   * key's removal with no daemon, `signin`, whose deletion of the key's sign-in would race the daemon's renewal of it).
   */
  holder: z.enum(["daemon", "import", "migrate", "export", "parked", "signin", "cli"]),
  started: z.string(),
});
type LockState = z.infer<typeof lockSchema>;

/** What a pid is now: there and this user's, gone, or someone else's (EPERM). */
export type PidState = "alive" | "dead" | "foreign";

export function pidState(pid: number): PidState {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM" ? "foreign" : "dead";
  }
}

/** When this machine booted (ms since the epoch): now less its uptime. */
export const bootTime = (): number => Date.now() - uptime() * 1000;

export interface InstanceLockOptions {
  /** Whether a daemon answers on the control socket (the state dir's, unless given). */
  probe?: () => Promise<boolean>;
  /** Tests only: called under the mutex once the lock is judged stale, before it is written over (a stall injected). */
  onJudged?: () => void | Promise<void>;
  holder?: LockState["holder"];
  /** Make the state dir when it is not there, and remove it on release if it is still empty (a refusal leaves nothing). */
  makeDir?: boolean;
  pid?: number;
  boot?: () => number;
  pidState?: (pid: number) => PidState;
  now?: () => number;
}

/** A held lock: released when its holder is done (a crash leaves it; the next start finds it stale). */
export interface InstanceLock {
  release(): void;
  /** Whether it is still this holder's: not released, and the lock's file still its own (never another's that took it). */
  held(): boolean;
}

/** What the lock's text is: its state, or something that is not a lock. */
function parse(text: string): { state: LockState } | { unreadable: true } {
  try {
    const parsed = lockSchema.safeParse(JSON.parse(text));
    return parsed.success ? { state: parsed.data } : { unreadable: true };
  } catch {
    return { unreadable: true };
  }
}

/**
 * Who holds the state dir's lock now, by the same rules `holdInstanceLock` judges it by: its pid alive and this user's,
 * and written in this boot (within `SAME_BOOT_MS`); none otherwise (no lock, one that does not read as one, or a stale
 * one: a crash's, or another boot's whose pid may be anyone's now). One of another boot whose pid lives is no holder
 * here, as `holdInstanceLock` takes it over unless a daemon answers on the socket.
 */
export function lockHolder(stateDir: string, { boot = bootTime, pidState: stateOf = pidState }: { boot?: () => number; pidState?: (pid: number) => PidState } = {}): Pick<LockState, "pid" | "holder" | "started"> | undefined {
  const text = readText(instanceLockFile(stateDir));
  if (text === undefined) return undefined;
  const there = parse(text);
  if (!("state" in there)) return undefined;
  const { state } = there;
  if (stateOf(state.pid) !== "alive" || Math.abs(state.boot - boot()) > SAME_BOOT_MS) return undefined;
  return { pid: state.pid, holder: state.holder, started: state.started };
}

/** Who holds it, and what to do, for a refusal: a daemon is stopped; a command is waited for. */
export const heldBy = (state: { holder: string; pid: number }) => (state.holder === "daemon" ? `a daemon is already running (pid ${state.pid}): stop it first`
  : state.holder === "signin" ? `\`house key rm\` is removing a key's sign-in (pid ${state.pid}): wait for it to finish (Household can start once it has)`
  : state.holder === "cli" ? `a \`house\` command is changing the config (pid ${state.pid}): wait for it to finish (Household can start once it has)`
  : `\`house ${state.holder}\` is running (pid ${state.pid}): wait for it to finish${state.holder === "export" ? " (Household can start once it has)" : ""}`);

/** The lock is held (by `holder`, pid `pid`): a refusal a caller can tell apart (a daemon's, or a command's). */
export class InstanceLockHeld extends HouseholdError {
  constructor(readonly holder: LockState["holder"], readonly pid: number, message: string) { super(message); }
}

/** How long a probe of the control socket may take before it counts as no answer. */
const PROBE_MS = 2_000;

/**
 * Takes the state dir's lock, or refuses saying who holds it. A stale one (see above) is written over under the takeover's
 * mutex, only while it is the very lock judged stale (infra/takeover-lock.ts). A file being written this instant reads
 * as no lock for a moment: looked at again shortly, then taken over.
 */
export async function holdInstanceLock(stateDir: string, options: InstanceLockOptions = {}): Promise<InstanceLock> {
  const path = instanceLockFile(stateDir);
  const made = options.makeDir === true && !existsSync(stateDir);
  if (made) mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try {
    return withDir(await take(stateDir, path, options), stateDir, made);
  } catch (error) {
    if (made) removeIfEmpty(stateDir);
    throw error;
  }
}

/** The lock, and on its release the state dir it made, if nothing else is in it. */
function withDir(lock: InstanceLock, stateDir: string, made: boolean): InstanceLock {
  return { release: () => { lock.release(); if (made) removeIfEmpty(stateDir); }, held: () => lock.held() };
}

function removeIfEmpty(dir: string): void {
  try { rmdirSync(dir); } catch { /* not empty (what was made in it stays), or gone */ }
}

/** Whether a daemon answers on the state dir's control socket now (within `PROBE_MS`). */
async function socketAnswers(stateDir: string): Promise<boolean> {
  const answer = callControl(join(stateDir, "household.sock"), "/status").then((status) => status !== undefined, () => false);
  return Promise.race([answer, Bun.sleep(PROBE_MS).then(() => false)]);
}

/** The lock in `path`, taken (`holdInstanceLock`). */
async function take(stateDir: string, path: string, options: InstanceLockOptions): Promise<InstanceLock> {
  const now = options.now ?? Date.now;
  const boot = (options.boot ?? bootTime)();
  const stateOf = options.pidState ?? pidState;
  const probe = options.probe ?? (() => socketAnswers(stateDir));
  const mine: LockState = { pid: options.pid ?? process.pid, boot, nonce: randomBytes(16).toString("hex"), holder: options.holder ?? "daemon", started: new Date(now()).toISOString() };
  /** The lock there now: held (by whom), stale (its text), or none; one that is no lock and young may be being written. */
  const judge = async (): Promise<Verdict<LockState>> => {
    const text = readText(path);
    if (text === undefined) return "gone";
    const there = parse(text);
    if ("unreadable" in there) return ageOf(path, now) < 2_000 ? "wait" : { stale: text };
    const { state } = there;
    const alive = stateOf(state.pid) === "alive";
    if (alive && Math.abs(state.boot - boot) <= SAME_BOOT_MS) return { held: state };
    // Its pid is alive and ours, but it was written in another boot as this boot is read now: stale, unless a daemon
    // answers on the control socket (then it is held). Whether a step of the clock moves `bootTime()` on macOS is not
    // verified, hence this probe and the 60 s (SAME_BOOT_MS); a probe can only keep a lock, never take one.
    if (alive && (await probe())) return { held: state };
    return { stale: text };
  };
  const taking = await takeLockAsync(path, JSON.stringify(mine), judge, { now, ...(options.onJudged ? { onJudged: options.onJudged } : {}) });
  if ("held" in taking) throw new InstanceLockHeld(taking.held.holder, taking.held.pid, `${heldBy(taking.held)}; this lock clears by itself once its holder is gone (${path})`);
  return held(path, mine.nonce);
}

/** The lock held under `nonce`: released only while it is still this one (never another's that took it over). */
function held(path: string, nonce: string): InstanceLock {
  let released = false;
  return {
    held: () => {
      if (released) return false;
      const text = readText(path);
      if (text === undefined) return false;
      const there = parse(text);
      return "state" in there && there.state.nonce === nonce;
    },
    release: () => {
      if (released) return;
      released = true;
      changeIfOwn(path, (text) => { const there = parse(text); return "state" in there && there.state.nonce === nonce; }, undefined);
    },
  };
}
