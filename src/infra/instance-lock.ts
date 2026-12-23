import { randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, rmSync, writeSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { HouseholdError } from "../core/errors";

/*
 * The structural single-instance guard (p2-design.md §4; D-66): one daemon per state dir (and no import or migration
 * beside it), decided before anything of it is read or written. A second start fails here, before the database opens
 * (its migration, the backup before it, every service's constructor), so it changes nothing of the running one's.
 *
 * The lock holds its holder's pid, the machine's boot time as the holder saw it, and a random nonce. It never needs
 * removing by hand: a lock is stale, and taken over, when its pid is gone, when the process under that pid is not this
 * user's (EPERM: it cannot be a Household of this state dir), when it was written in another boot (a reboot or a power
 * cut: its pid may be anyone's now), or when it does not read as one at all. A takeover has one winner: a stale lock is
 * removed only under an exclusive mutex and only while it is still stale, then the lock is made exclusively (whoever
 * makes it holds it). No probe of the control socket: a live daemon still starting does not answer it yet.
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
  /** What holds it: the daemon, or a command that must not run beside it (an export or `house parked` with it stopped). */
  holder: z.enum(["daemon", "import", "migrate", "export", "parked"]),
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
}

/** What is in the lock's file: nothing, its state, or something that is not a lock. */
function read(path: string): undefined | { state: LockState } | { unreadable: true } {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return { unreadable: true };
  }
  try {
    const parsed = lockSchema.safeParse(JSON.parse(text));
    return parsed.success ? { state: parsed.data } : { unreadable: true };
  } catch {
    return { unreadable: true };
  }
}

/** Makes `path` (it must not be there) holding `text`; one whose write fails is removed, never left empty. */
function create(path: string, text: string): boolean {
  let fd: number;
  try { fd = openSync(path, "wx", 0o600); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try { writeSync(fd, text); } catch (error) {
    closeSync(fd);
    rmSync(path, { force: true });
    throw error;
  }
  closeSync(fd);
  return true;
}

const nonceIn = (path: string): string | undefined => {
  const there = read(path);
  return there && "state" in there ? there.state.nonce : undefined;
};

/** Who holds it, and what to do, for a refusal: a daemon is stopped; a command is waited for. */
const heldBy = (state: LockState) => (state.holder === "daemon" ? `a daemon is already running (pid ${state.pid}): stop it first`
  : `\`house ${state.holder}\` is running (pid ${state.pid}): wait for it to finish${state.holder === "export" ? " (Household can start once it has)" : ""}`);

/** The lock is held (by `holder`, pid `pid`): a refusal a caller can tell apart (a daemon's, or a command's). */
export class InstanceLockHeld extends HouseholdError {
  constructor(readonly holder: LockState["holder"], readonly pid: number, message: string) { super(message); }
}

/** How long a takeover may hold its mutex: far longer than one takes (a read, a removal); past it, its taker is gone. */
const TAKEOVER_MS = 10_000;

/**
 * Takes the state dir's lock, or refuses saying who holds it. A stale one (see above) is removed only under the
 * takeover's mutex (`daemon.lock.takeover`, made exclusively), and only if it is still stale as read under it: a fresh
 * lock (live, of this boot) is never removed, whoever reads what when. Then whoever makes the lock first holds it, and
 * every other taker finds it held. A file being written this instant reads as no lock for a moment: looked at again
 * shortly, then taken over.
 */
export function holdInstanceLock(stateDir: string, options: InstanceLockOptions = {}): InstanceLock {
  const path = instanceLockFile(stateDir);
  const mutex = `${path}.takeover`;
  const made = options.makeDir === true && !existsSync(stateDir);
  if (made) mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try {
    return withDir(take(path, mutex, options), stateDir, made);
  } catch (error) {
    if (made) removeIfEmpty(stateDir);
    throw error;
  }
}

/** The lock, and on its release the state dir it made, if nothing else is in it. */
function withDir(lock: InstanceLock, stateDir: string, made: boolean): InstanceLock {
  return { release: () => { lock.release(); if (made) removeIfEmpty(stateDir); } };
}

function removeIfEmpty(dir: string): void {
  try { rmdirSync(dir); } catch { /* not empty (what was made in it stays), or gone */ }
}

/** The lock in `path`, taken (`holdInstanceLock`). */
function take(path: string, mutex: string, options: InstanceLockOptions): InstanceLock {
  const now = options.now ?? Date.now;
  const boot = (options.boot ?? bootTime)();
  const stateOf = options.pidState ?? pidState;
  const mine: LockState = { pid: options.pid ?? process.pid, boot, nonce: randomBytes(16).toString("hex"), holder: options.holder ?? "daemon", started: new Date(now()).toISOString() };
  const text = JSON.stringify(mine);
  const age = (file: string) => now() - (lstatSync(file, { throwIfNoEntry: false })?.mtimeMs ?? now());
  /** Whether the lock there now is stale (its refusal when it is held; "wait" while it may be being written). */
  const verdict = (): "gone" | "stale" | "wait" | { held: LockState } => {
    const there = read(path);
    if (there === undefined) return "gone";
    if ("unreadable" in there) return age(path) < 2_000 ? "wait" : "stale";
    const { state } = there;
    return Math.abs(state.boot - boot) <= SAME_BOOT_MS && stateOf(state.pid) === "alive" ? { held: state } : "stale";
  };
  for (let attempt = 0; attempt < 500; attempt++) {
    if (create(path, text)) return held(path, mine.nonce);
    const first = verdict();
    if (typeof first === "object") throw new InstanceLockHeld(first.held.holder, first.held.pid, `${heldBy(first.held)}; this lock clears by itself once its holder is gone (${path})`);
    if (first !== "stale") { if (first === "wait") Bun.sleepSync(20); continue; }
    // Stale: removed under the takeover's mutex, if still stale as read under it.
    if (!create(mutex, String(mine.pid))) {
      // A taker gone mid-takeover left it: moved aside by exactly one (a rename takes the file once), then dropped.
      if (age(mutex) > TAKEOVER_MS) {
        const aside = `${mutex}.${randomBytes(4).toString("hex")}`;
        try { renameSync(mutex, aside); rmSync(aside, { force: true }); } catch { /* another moved it */ }
      } else Bun.sleepSync(10);
      continue;
    }
    try {
      if (verdict() === "stale") rmSync(path, { force: true });
    } finally {
      rmSync(mutex, { force: true });
    }
  }
  throw new HouseholdError(`${path} keeps changing as it is taken: try again`);
}

/** The lock held under `nonce`: released only while it is still this one (never another's that took it over). */
function held(path: string, nonce: string): InstanceLock {
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      if (nonceIn(path) === nonce) rmSync(path, { force: true });
    },
  };
}
