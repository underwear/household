import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { HouseholdError } from "../core/errors";
import { shownName } from "../core/backup-data";

/**
 * Copies dir `from` into new dir `to` with only its folders (made 0700) and plain files (0600), dotfiles left
 * out (each told to `dotfile`, relative to `from`). For what an archive brings: a link or anything else is refused, before or midway, so nothing outside
 * `from` is ever read; with `singleLink`, a file with more than one name too. Resolves to the copied files, relative to `from`.
 */
export function copyPlainTree(from: string, to: string, under = "", dotfile: (path: string) => void = () => {}, tick: () => void = () => {}, { singleLink = false }: { singleLink?: boolean } = {}): string[] {
  mkdirSync(to, { mode: 0o700 });
  const copied: string[] = [];
  for (const name of readable(from, () => readdirSync(from)).sort()) {
    if (name.startsWith(".")) {
      dotfile(join(under, name));
      continue;
    }
    const source = join(from, name);
    if (readable(source, () => lstatSync(source)).isDirectory()) {
      copied.push(...copyPlainTree(source, join(to, name), join(under, name), dotfile, tick, { singleLink }));
      continue;
    }
    // Opened without following a link (nor waiting on a fifo), then checked on the open file: what is checked is
    // what is read.
    let fd: number;
    try {
      fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOOP") throw notPlain(source);
      throw cannotRead(source, error);
    }
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) throw notPlain(source);
      // `singleLink`: a file with another name (a hard link) is a way to a file elsewhere: refused, on the open file.
      if (singleLink && info.nlink !== 1) throw new HouseholdError(`${shownName(source)} has more than one name (a hard link): not copied`);
      copyOpen(fd, join(to, name), writeSync, tick);
    } finally {
      closeSync(fd);
    }
    copied.push(join(under, name));
  }
  return copied;
}

/** Copied a chunk at a time (a file of any size: a home's tar may be past 4 GiB), never all of it in memory. */
const CHUNK = 1024 * 1024;

/**
 * Copies open file `fd` into new file `target` (600, never over one there), a chunk at a time; a chunk of zeros is
 * skipped and the size set at the end, so a sparse file stays sparse.
 */
export function copyOpen(fd: number, target: string, write: typeof writeSync = writeSync, tick: () => void = () => {}): void {
  const out = openSync(target, "wx", 0o600);
  try {
    const chunk = Buffer.allocUnsafe(CHUNK);
    const zeros = Buffer.alloc(CHUNK);
    let position = 0;
    for (;;) {
      const read = readSync(fd, chunk, 0, CHUNK, position);
      if (read === 0) break;
      tick();
      // A write may take less than it is given: the rest is written after it, never a hole left.
      if (chunk.compare(zeros, 0, read, 0, read) !== 0) {
        for (let done = 0; done < read;) {
          const wrote = write(out, chunk, done, read - done, position + done);
          if (wrote <= 0) throw new Error(`${target}: nothing could be written`);
          done += wrote;
        }
      }
      position += read;
    }
    ftruncateSync(out, position);
  } finally {
    closeSync(out);
  }
}

/**
 * Whether plain files `a` and `b` hold the same bytes, compared a chunk at a time (a file of any size). Never follows a
 * link: one that is not a plain file is not the same.
 */
export function sameFile(a: string, b: string): boolean {
  const open = (path: string) => { try { return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return undefined; } };
  const left = open(a), right = open(b);
  try {
    if (left === undefined || right === undefined) return false;
    const [one, two] = [fstatSync(left), fstatSync(right)];
    if (!one.isFile() || !two.isFile() || one.size !== two.size) return false;
    const x = Buffer.allocUnsafe(CHUNK), y = Buffer.allocUnsafe(CHUNK);
    for (let position = 0; ;) {
      const read = readSync(left, x, 0, CHUNK, position);
      if (read === 0) return true;
      if (readSync(right, y, 0, read, position) !== read || x.compare(y, 0, read, 0, read) !== 0) return false;
      position += read;
    }
  } finally {
    if (left !== undefined) closeSync(left);
    if (right !== undefined) closeSync(right);
  }
}

/** An OS error of reading `path`, said with the path shown escaped (an archive's names may hold anything). */
const cannotRead = (path: string, error: unknown) => new HouseholdError(`${shownName(path)} cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"})`);
function readable<T>(path: string, read: () => T): T {
  try { return read(); } catch (error) { throw cannotRead(path, error); }
}

const notPlain = (path: string) => new HouseholdError(`${shownName(path)} is not a plain file or folder (a link?): not copied`);
