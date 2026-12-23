import { randomBytes } from "node:crypto";
import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, rmSync, writeSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { HouseholdError } from "../core/errors";
import { callControl } from "./control-socket";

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
  /** Whether a daemon answers on the control socket (the state dir's, unless given). */
  probe?: () => Promise<boolean>;
  /** Tests only: called under the mutex once the lock is judged stale, before it is removed (a stall injected). */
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

/** How long a probe of the control socket may take before it counts as no answer. */
const PROBE_MS = 2_000;

/**
 * Takes the state dir's lock, or refuses saying who holds it. A stale one (see above) is removed only under the
 * takeover's mutex (`daemon.lock.takeover`, made exclusively, holding its taker's nonce), and only if it is still stale
 * as read under it; it is removed by renaming it aside and reading that copy: only the very lock judged stale is
 * deleted, anything else (another's fresh lock, made meanwhile by a taker that cleared a mutex its holder stalled on)
 * goes back where it was. Then whoever makes the lock first holds it, and every other taker finds it held. A mutex is
 * removed by its own taker only (its nonce). A file being written this instant reads as no lock for a moment: looked
 * at again shortly, then taken over.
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
  return { release: () => { lock.release(); if (made) removeIfEmpty(stateDir); } };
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
  const mutex = `${path}.takeover`;
  const now = options.now ?? Date.now;
  const boot = (options.boot ?? bootTime)();
  const stateOf = options.pidState ?? pidState;
  const probe = options.probe ?? (() => socketAnswers(stateDir));
  const mine: LockState = { pid: options.pid ?? process.pid, boot, nonce: randomBytes(16).toString("hex"), holder: options.holder ?? "daemon", started: new Date(now()).toISOString() };
  const text = JSON.stringify(mine);
  /** How old a file is; a clock stepped back since it was written (a negative age) counts as old. */
  const age = (file: string) => {
    const at = lstatSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (at === undefined) return 0;
    const elapsed = now() - at;
    return elapsed < 0 ? Number.POSITIVE_INFINITY : elapsed;
  };
  const raw = (file: string): string | undefined => { try { return readFileSync(file, "utf8"); } catch { return undefined; } };
  /** Whether the lock there now is stale (its text, as judged), held (its refusal), or may be being written ("wait"). */
  const verdict = async (): Promise<"gone" | "wait" | { stale: string } | { held: LockState }> => {
    const was = raw(path);
    if (was === undefined) return "gone";
    const there = read(path);
    if (there === undefined) return "gone";
    if ("unreadable" in there) return age(path) < 2_000 ? "wait" : { stale: was };
    const { state } = there;
    const alive = stateOf(state.pid) === "alive";
    if (alive && Math.abs(state.boot - boot) <= SAME_BOOT_MS) return { held: state };
    // Its pid is alive and ours, but it was written in another boot as this boot is read now: stale, unless a daemon
    // answers on the control socket (then it is held). Whether a step of the clock moves `bootTime()` on macOS is not
    // verified, hence this probe and the 60 s (SAME_BOOT_MS); a probe can only keep a lock, never take one.
    if (alive && (await probe())) return { held: state };
    return { stale: was };
  };
  const myMutex = randomBytes(16).toString("hex");
  const releaseMutex = () => { if (raw(mutex) === myMutex) rmSync(mutex, { force: true }); };
  for (let attempt = 0; attempt < 500; attempt++) {
    if (create(path, text)) return held(path, mine.nonce);
    const first = await verdict();
    if (first === "gone") continue;
    if (first === "wait") { Bun.sleepSync(20); continue; }
    if ("held" in first) throw new InstanceLockHeld(first.held.holder, first.held.pid, `${heldBy(first.held)}; this lock clears by itself once its holder is gone (${path})`);
    // Stale: removed under the takeover's mutex, if still stale as read under it.
    if (!create(mutex, myMutex)) {
      // A taker gone (or stalled) mid-takeover left it: moved aside by exactly one (a rename takes the file once).
      if (age(mutex) > TAKEOVER_MS) {
        const aside = `${mutex}.${randomBytes(4).toString("hex")}`;
        try { renameSync(mutex, aside); rmSync(aside, { force: true }); } catch { /* another moved it */ }
      } else Bun.sleepSync(10);
      continue;
    }
    try {
      const again = await verdict();
      if (typeof again !== "object" || !("stale" in again)) continue;
      await options.onJudged?.();
      // Moved aside, then read: deleted only if it is the very lock judged stale; anything else goes back.
      const aside = `${path}.stale-${randomBytes(4).toString("hex")}`;
      try { renameSync(path, aside); } catch { continue; } // gone meanwhile
      if (raw(aside) === again.stale) rmSync(aside, { force: true });
      else {
        try { linkSync(aside, path); } catch { /* another was made meanwhile: that one holds */ }
        rmSync(aside, { force: true });
      }
    } finally {
      releaseMutex();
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
