import { closeSync, constants, fchmodSync, fsyncSync, linkSync, lstatSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";

/*
 * Writes that are on disk before anyone takes them as done (H11: a crash or a power loss leaves the old file or the new
 * one, never an empty or partial one under the name). A file's bytes are synced before it is published under its name;
 * the folder it was published in is synced after, since syncing a file does not persist its name (fsync(2)).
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
 * link, then the temporary name goes, then the folder is synced. Where the file system has no hard links, a rename right
 * after a check that nothing is there (as an export publishes its archive).
 */
export function publishNoClobber(temporary: string, path: string): void {
  let linked = false;
  try {
    linkSync(temporary, path);
    linked = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EOPNOTSUPP" && code !== "EXDEV") throw error;
  }
  if (linked) unlinkSync(temporary);
  else {
    if (lstatSync(path, { throwIfNoEntry: false })) throw Object.assign(new Error(`${path} exists`), { code: "EEXIST" });
    renameSync(temporary, path);
  }
  syncFolder(dirname(path));
}
