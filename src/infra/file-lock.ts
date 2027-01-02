import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { OwnerError } from "../core/errors";

/**
 * How far ahead of `Date.now()` a file's time may be and still be now: a file written this instant is often a fraction of
 * a millisecond ahead (its time is finer than the clock read). Further ahead, the clock was stepped back since.
 */
export const CLOCK_LEEWAY_MS = 1_000;

/**
 * How long ago `at` was, as of `now`: a time a little ahead (within CLOCK_LEEWAY_MS) is now (0). One clearly ahead (the
 * clock stepped back since) is long ago when `aheadIsOld` (what has no other way to be found gone, a mutex, must not
 * wait on it for good), else now (what is found gone otherwise, a pid, or ages out once the clock passes it).
 */
export function elapsedSince(at: number, now: number = Date.now(), aheadIsOld = true): number {
  const elapsed = now - at;
  if (elapsed < -CLOCK_LEEWAY_MS && aheadIsOld) return Number.POSITIVE_INFINITY;
  return Math.max(0, elapsed);
}

/** A lock older than this is left over: an edit holds it for milliseconds. */
const STALE_MS = 30_000;

/**
 * Runs `work` while holding `<path>.lock`, a file created with O_EXCL that holds the holder's pid, so editors in
 * different processes (the CLI, the daemon) and concurrent edits in one take turns. A lock whose holder is gone
 * (no such pid, or older than STALE_MS) is removed. A holder refreshes and removes only its own lock file, and can ask
 * whether it still holds it (`still`: one whose work blocked its timer past STALE_MS may have been taken over, M8).
 * Waits up to `timeoutMs` for a live holder.
 * Not covered: two editors removing the same stale lock at the same instant (only after a crash, rare enough).
 */
export async function withFileLock<T>(path: string, work: (refresh: () => void, still: () => boolean) => Promise<T>, timeoutMs = 5000, refreshMs = STALE_MS / 3): Promise<T> {
  const held = await holdFileLock(path, timeoutMs, refreshMs);
  try {
    return await work(held.refresh, held.still);
  } finally {
    held.release();
  }
}

/** `<path>.lock` held, as `withFileLock` holds it, for work that is no one callback: given up by `release`. */
export interface FileLockHold {
  /** Keeps it fresh from work that runs long without yielding (a copy calls it as it goes; at most once in `refreshMs`). */
  refresh(): void;
  /** Whether its lock file is still this holder's (not taken over while its work blocked its timer). */
  still(): boolean;
  release(): void;
}

/** Takes `<path>.lock` (see `withFileLock`): waits up to `timeoutMs` for a live holder, then refuses. */
export async function holdFileLock(path: string, timeoutMs = 5000, refreshMs = STALE_MS / 3): Promise<FileLockHold> {
  const lock = `${path}.lock`;
  const deadline = Date.now() + timeoutMs;
  while (!tryCreate(lock)) {
    const holder = holderOf(lock);
    if (holder === "stale") {
      rmSync(lock, { force: true });
      continue;
    }
    if (Date.now() > deadline) {
      throw new OwnerError(`${path} is being edited by another process (pid ${holder ?? "?"}): try again; if no one is, remove ${lock}`);
    }
    await Bun.sleep(20);
  }
  // This holder's lock file, by its device and inode (M8): only it is kept fresh and removed, never one another made
  // after taking it over.
  const made = statSync(lock);
  const mine = () => { const now = statSync(lock, { throwIfNoEntry: false }); return now !== undefined && now.dev === made.dev && now.ino === made.ino; };
  // Kept fresh while held, so a long hold (a big copy) never reads as left over: on a timer, and through `refresh`.
  let refreshed = Date.now();
  const keepFresh = () => { refreshed = Date.now(); try { if (mine()) { const now = new Date(); utimesSync(lock, now, now); } } catch { /* gone: nothing to keep */ } };
  const timer = setInterval(keepFresh, refreshMs);
  timer.unref?.();
  let released = false;
  return {
    refresh: () => { if (!released && Date.now() - refreshed >= refreshMs) keepFresh(); },
    still: () => !released && mine(),
    release: () => {
      if (released) return;
      released = true;
      clearInterval(timer);
      if (mine()) rmSync(lock, { force: true });
    },
  };
}

function tryCreate(lock: string): boolean {
  if (!createWhole(lock, String(process.pid))) return false;
  sweepTemporaries(lock);
  return true;
}

/**
 * A temporary file beside `path` (`.<name>.<8 hex>.<kind>`): a dotfile, so nothing that lists a folder's files as its own
 * (a parked restore folder's copy, which skips dotfiles) ever takes one a crash left for one of them.
 */
export const temporaryOf = (path: string, kind: "new" | "tmp" | "aside") => join(dirname(path), `.${basename(path)}.${randomBytes(4).toString("hex")}.${kind}`);

/**
 * Makes `path` holding `text` whole (600), or false when it is there: written into a temporary file beside it, then
 * hard-linked in place (EEXIST: it is there), the temporary file removed. A crash at any point leaves no empty or partial
 * `path`, at most a temporary dotfile (`sweepTemporaries`).
 */
export function createWhole(path: string, text: string): boolean {
  const temporary = temporaryOf(path, "new");
  try {
    writeSynced(temporary, text);
    linkSync(temporary, path);
    syncFolderQuietly(dirname(path));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** How old a temporary file of `path`'s must be to be a crash's leftover: far longer than a write takes. */
const LEFTOVER_MS = 60_000;

/** Writes `text` (or bytes, as they are) to `path` whole (600): a temporary file beside it, then renamed over it; one that fails leaves nothing. */
export function writeWhole(path: string, text: string | Uint8Array): void {
  const temporary = temporaryOf(path, "tmp");
  try {
    writeSynced(temporary, text);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  syncFolderQuietly(dirname(path));
}

/**
 * New file `path` (exclusive, 600) with `text`, synced before it is closed: what a lock, a restore's record or the
 * config's count holds is on disk before it takes its name (Opus m4).
 */
function writeSynced(path: string, text: string | Uint8Array): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    const bytes = typeof text === "string" ? Buffer.from(text, "utf8") : text;
    for (let done = 0; done < bytes.length;) done += writeSync(fd, bytes, done, bytes.length - done);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Its folder synced after a rename or link published it, as far as it can be: the record is in place already. */
function syncFolderQuietly(dir: string): void {
  try { const fd = openSync(dir, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } } catch { /* in place; a folder that can't be synced is left */ }
}

/**
 * Removes the temporary files a crash left beside `path` (`temporaryOf`; and the names before they were dotfiles), each
 * older than `olderThanMs` (a minute: far longer than a write takes; 0 where whoever writes them is shut out).
 */
export function sweepTemporaries(path: string, olderThanMs = LEFTOVER_MS): void {
  const dir = dirname(path);
  const leftover = new RegExp(`^\\.?${basename(path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.[0-9a-f]{8}\\.(new|tmp|aside)$`);
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names.filter((each) => leftover.test(each))) {
    try { if (elapsedSince(statSync(join(dir, name)).mtimeMs, Date.now(), false) >= olderThanMs) rmSync(join(dir, name), { force: true }); } catch { /* gone meanwhile */ }
  }
}

/** The pid holding the lock, "stale" when it is left over, undefined when it cannot be told (yet). */
function holderOf(lock: string): number | "stale" | undefined {
  let pid: number;
  let age: number;
  try {
    age = elapsedSince(statSync(lock).mtimeMs, Date.now(), false);
    pid = Number(readFileSync(lock, "utf8"));
  } catch {
    return undefined; // removed meanwhile: the next try takes it
  }
  if (age > STALE_MS) return "stale"; // its pid says if it is gone
  if (!Number.isInteger(pid) || pid <= 0) return undefined; // created, its pid not written yet
  try {
    process.kill(pid, 0);
    return pid;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "stale" : pid; // EPERM: alive, someone else's
  }
}
