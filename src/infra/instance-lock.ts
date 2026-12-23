import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { HouseholdError } from "../core/errors";

/*
 * The structural single-instance guard (p2-design.md §4, re-review item 7): one daemon per state dir, decided before
 * anything of it is read or written. A second start fails here, before the database opens (its migration, the backup
 * before it, every service's constructor), so it changes nothing of the running one's, whatever a constructor does.
 * The control socket stays the guard of the running daemon's interface; this one comes first.
 */

/** The lock's file, in the state dir: its holder's pid. */
export const instanceLockFile = (stateDir: string) => join(stateDir, "daemon.lock");

/** A held lock: released when the daemon stops (a crash leaves it; the next start finds its holder gone). */
export interface InstanceLock {
  release(): void;
}

/**
 * Takes the state dir's lock: a file created exclusively (O_EXCL), holding this process's pid. One whose holder is
 * gone (no such process, or no pid in it: a crash while it was written) is taken over; a live holder refuses the start,
 * saying so. Not covered: a pid reused by another program since a crash (the lock reads as held: its message says
 * which file to remove), and two starts taking over the same left-over lock at one instant.
 */
export function holdInstanceLock(stateDir: string, pid = process.pid, alive: (pid: number) => boolean = processAlive): InstanceLock {
  const path = instanceLockFile(stateDir);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (create(path, pid)) {
      let released = false;
      return { release: () => { if (released) return; released = true; if (holder(path) === pid) rmSync(path, { force: true }); } };
    }
    const held = holder(path);
    if (held !== undefined && held !== pid && alive(held)) throw new HouseholdError(`a daemon is already running (pid ${held}); if none is, remove ${path}`);
    rmSync(path, { force: true }); // left over: its holder is gone
  }
  throw new HouseholdError(`another start is taking ${path} at the same moment: try again`);
}

function create(path: string, pid: number): boolean {
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try { writeSync(fd, String(pid)); } finally { closeSync(fd); }
  return true;
}

/** The pid in the lock, or undefined when it holds none (gone, empty, not a pid). */
function holder(path: string): number | undefined {
  try {
    const pid = Number(readFileSync(path, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"; // alive, someone else's
  }
}
