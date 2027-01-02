import { closeSync, constants, fchmodSync, fsyncSync, linkSync, openSync, unlinkSync, writeSync } from "node:fs";

/*
 * Writes that are on disk before anyone takes them as done (H11: a crash leaves the old file or the new one, never an
 * empty or partial one under the name). A file's bytes are synced before it is published under its name; the folder it
 * was published in is synced after, since syncing a file does not persist its name (fsync(2)). On macOS these are plain
 * fsync(2), not F_FULLFSYNC: they survive a crash of Household or the system, not necessarily a power cut (the drive may
 * still hold them in its cache), as SQLite's default does.
 */

/** What a file system answers when it cannot sync a folder at all: taken as nothing to do. */
const SYNC_UNSUPPORTED = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP"]);

/** Syncs folder `dir` to disk: the names made, renamed or removed in it last. One that cannot be synced at all is left. */
export function syncFolder(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_DIRECTORY ?? 0));
  try {
    fsyncSync(fd);
  } catch (error) {
    if (!SYNC_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
  } finally {
    closeSync(fd);
  }
}

/** Syncs file `path` (written already, by a copy) to disk. */
export function syncFile(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/**
 * Makes new file `path` (exclusively, never through a link, `mode`) holding `bytes`, synced to disk before it is closed.
 * A short write is written on; one that fails leaves the file for the caller to remove (it made it).
 */
export function writeNewSynced(path: string, bytes: string | Uint8Array, mode = 0o600): void {
  const data = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    for (let done = 0; done < data.length;) done += writeSync(fd, data, done, data.length - done);
    fchmodSync(fd, mode); // past the umask
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Puts the whole file `temporary` under name `path` (in the same folder), never over anything there (`EEXIST`): a hard
 * link, then the temporary name goes. Where the file system has no hard links it is refused, never a check and a
 * replacing rename (something may come under the name between the two). The folder is the caller's to sync.
 */
export function linkNoClobber(temporary: string, path: string): void {
  try {
    linkSync(temporary, path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EXDEV") throw Object.assign(new Error(`${path}: this file system cannot put a file in place without risking replacing one (it has no hard links): not written`), { code: "ENOTSUP" });
    throw error;
  }
  unlinkSync(temporary);
}
