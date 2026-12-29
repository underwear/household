import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rename, rm, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { HouseholdError } from "../core/errors";

/*
 * A plain folder beside the config, walked without following anything (p6-design.md §4.5): the sign-ins' stores core
 * owns (app/signin-stores.ts), what it reads and writes of a key's and deletes of a removed one. Every step is `lstat`ed and must be a plain folder (never a link,
 * a FIFO, a socket), named exactly as asked (a case-insensitive disk would otherwise hand `K/` for `k`); a file is
 * opened with `O_NOFOLLOW` and must still be the one `lstat` saw (its device and inode), a plain file with one name
 * (a hard link is a way to a file outside), at most its size. A write goes to a temporary file made with `wx` (0600),
 * synced, renamed over its name, the folder synced; folders made are 0700. Asynchronous only: the daemon never blocks.
 * Names are checked before they get here (a store's declared names, core/names.ts' key names); `root` is the caller's.
 * The trust assumption (contributing/architecture.md): the config's folder and these stores are the host's and private
 * (no bot mounts them, infra/volume-folders.ts); the checks keep Household from following or clobbering what is not
 * its own there, they do not contain another process of the same user renaming folders under it.
 */

/** A test's way to act between a check and the use it guards (a swap, a crash): never given in production. */
export interface PlainFolderSeams {
  /** After `path` was checked and before it is opened or renamed onto. */
  checked?(path: string, step: "open" | "read" | "rename" | "remove"): void | Promise<void>;
  /** In place of the folder's sync: what the file system answered (a throw is its error). */
  sync?(folder: string): void | Promise<void>;
}

/** How long a temporary file of a write may lie before a later write of that name takes it for one a crash left. */
const STALE_TEMPORARY_MS = 60_000;

const notPlain = (what: string) => new HouseholdError(`${what} is not a plain folder or file: nothing was followed or written there`);

async function present(path: string): Promise<Stats | undefined> {
  try { return await lstat(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** Whether folder `parent` holds an entry named exactly `name` (not one a case-insensitive disk would take for it). */
async function namedExactly(parent: string, name: string): Promise<boolean> {
  return (await readdir(parent)).includes(name);
}

/** What a folder or file named in another case than asked is to a caller: not there (a read), or a conflict (a change). */
type Alias = "absent" | "conflict";

const otherCase = (shown: string) => new HouseholdError(`${shown}: what is there is named in another case; nothing was changed there`);

/**
 * The folder `root` with `inside` folders under it, each a plain folder named exactly so: its path, or undefined when
 * one is not there (or, with `alias` "absent", only there in another case). With `make`, the missing ones are made
 * (0700) and every one on the way is made private (0700); one in another case is always a conflict then.
 */
async function folderAt(root: string, inside: readonly string[], make: boolean, shown: string, alias: Alias = "absent"): Promise<string | undefined> {
  let at = root;
  for (const [index, name] of [basename(root), ...inside].entries()) {
    if (index > 0) at = join(at, name);
    let info = await present(at);
    if (info && !(await namedExactly(dirname(at), name))) {
      if (!make && alias === "absent") return undefined;
      throw otherCase(shown);
    }
    if (!info) {
      if (!make) return undefined;
      try { await mkdir(at, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      info = await present(at);
    }
    if (!info?.isDirectory()) throw notPlain(shown);
    if (make) await chmod(at, 0o700);
  }
  return at;
}

/**
 * File `inside` of `root`, read: its text, or undefined when nothing is there. Refused when it is not a plain file with
 * one name, larger than `max`, or no longer the one checked when it is opened. `strict`: it must be valid UTF-8 (refused
 * otherwise, never repaired), a byte order mark kept as it is for the caller to refuse.
 */
export async function readPlainFile(root: string, inside: readonly string[], max: number, shown: string, seams: PlainFolderSeams = {}, { strict = false }: { strict?: boolean } = {}): Promise<string | undefined> {
  const bytes = await readPlainBytes(root, inside, max, shown, seams);
  if (bytes === undefined) return undefined;
  if (!strict) return bytes.toString("utf8");
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { throw new HouseholdError(`${shown} is not UTF-8 text: not read`); }
}

/** File `inside` of `root`, read as its bytes, by `readPlainFile`'s rules; undefined when nothing is there. */
export async function readPlainBytes(root: string, inside: readonly string[], max: number, shown: string, seams: PlainFolderSeams = {}): Promise<Buffer | undefined> {
  if (inside.length === 0) throw new HouseholdError(`${shown} is a folder: read a file in it`);
  const folder = await folderAt(root, inside.slice(0, -1), false, shown);
  if (folder === undefined) return undefined;
  const name = inside.at(-1)!;
  const path = join(folder, name);
  const info = await present(path);
  if (!info) return undefined;
  if (!(await namedExactly(folder, name))) return undefined;
  if (!info.isFile()) throw notPlain(shown);
  if (info.nlink !== 1) throw new HouseholdError(`${shown} has more than one name (a hard link): not read`);
  if (info.size > max) throw new HouseholdError(`${shown} is larger than ${max} bytes: not read`);
  await seams.checked?.(path, "open");
  let handle;
  // Non-blocking: a FIFO put there since the check can't hold the open; it is refused by its type below.
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw notPlain(shown);
  }
  try {
    const opened = await handle.stat();
    if (opened.dev !== info.dev || opened.ino !== info.ino || !opened.isFile() || opened.nlink !== 1) throw new HouseholdError(`${shown} changed while it was read: not read`);
    if (opened.size > max) throw new HouseholdError(`${shown} is larger than ${max} bytes: not read`);
    await seams.checked?.(path, "read");
    const buffer = Buffer.alloc(max + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > max) throw new HouseholdError(`${shown} is larger than ${max} bytes: not read`);
    }
    return Buffer.from(buffer.subarray(0, length));
  } finally {
    await handle.close();
  }
}

/**
 * The entries of folder `inside` of `root`, every folder on the way and it a plain one named exactly (never through a
 * link): undefined when it is not there. Refused (words) when one is not a plain folder.
 */
export async function listPlainFolder(root: string, inside: readonly string[], shown: string): Promise<string[] | undefined> {
  const folder = await folderAt(root, inside, false, shown);
  return folder === undefined ? undefined : readdir(folder);
}

/** What `inside` of `root` is, looked at without following it (every folder on the way plain, named exactly). */
export async function plainEntryKind(root: string, inside: readonly string[], shown: string): Promise<"absent" | "link" | "folder" | "file" | "other"> {
  if (inside.length === 0) return "folder";
  const folder = await folderAt(root, inside.slice(0, -1), false, shown);
  if (folder === undefined) return "absent";
  const name = inside.at(-1)!;
  const info = await present(join(folder, name));
  if (!info || !(await namedExactly(folder, name))) return "absent";
  return info.isSymbolicLink() ? "link" : info.isDirectory() ? "folder" : info.isFile() ? "file" : "other";
}

/** Renames entry `inside` of `root` to `to` in the same folder (never through a link; `to` must be free), the folder synced. */
export async function renamePlainEntry(root: string, inside: readonly string[], to: string, shown: string, seams: PlainFolderSeams = {}): Promise<void> {
  if (inside.length === 0 || !/^[A-Za-z0-9._-]{1,128}$/.test(to) || to === "." || to === "..") throw new HouseholdError(`${shown}: not renamed`);
  const folder = await folderAt(root, inside.slice(0, -1), false, shown, "conflict");
  if (folder === undefined) throw new HouseholdError(`${shown} is not there`);
  const name = inside.at(-1)!;
  if (!(await present(join(folder, name))) || !(await namedExactly(folder, name))) throw new HouseholdError(`${shown} is not there`);
  if (await present(join(folder, to))) throw new HouseholdError(`${shown}: ${to} is taken`);
  // The caller's final guard, synchronously right before the rename (no other check after it).
  { const pending = guardNow(seams, join(folder, to)); if (pending) await pending; }
  await rename(join(folder, name), join(folder, to));
  // Moved, its folder not synced: told apart from a move not done (P6.8a review M3).
  try { await syncFolder(folder, shown, seams); } catch (error) { throw new RenamedNotSynced(shown, error); }
}

/**
 * The caller's final guard before a rename or a removal (`checked`): called synchronously; its own answer is returned,
 * so a call site awaits only a promise (a test's) and a synchronous guard and the syscall's submission run in the same
 * turn, nothing of anyone's between them (P6.8a review E).
 */
function guardNow(seams: PlainFolderSeams, path: string, step: "rename" | "remove" = "rename"): void | Promise<void> {
  return seams.checked?.(path, step);
}

/** The temporary files a write of `name` makes beside it: dotfiles, never a name a path may have. */
const temporaryOf = (name: string) => `.${name}.${randomUUID()}.tmp`;
/** Whether `entry` is a temporary file of a write of exactly `name` (its escaped name, a whole UUID). */
const isTemporaryOf = (name: string, entry: string) =>
  new RegExp(`^\\.${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.tmp$`).test(entry);

/** The answers of a file system that can't sync a folder at all: only these are taken as nothing to do. */
const SYNC_UNSUPPORTED = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP"]);

/**
 * Syncs folder `folder` (a rename or a removal in it on disk). A file system that can't sync a folder is left as it is;
 * any other failure throws words (what asked must not take the change as done).
 */
async function syncFolder(folder: string, shown: string, seams: PlainFolderSeams): Promise<void> {
  const failed = (error: unknown) => new HouseholdError(`${shown}: its folder could not be synced to disk (${(error as NodeJS.ErrnoException).code ?? "error"})`);
  let handle;
  try { handle = await open(folder, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_DIRECTORY ?? 0)); } catch (error) { throw failed(error); }
  try {
    try { await (seams.sync ? seams.sync(folder) : handle.sync()); } catch (error) { if (!SYNC_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? "")) throw failed(error); }
  } finally {
    await handle.close();
  }
}

/**
 * Writes `text` as file `inside` in `root`, whole or not at all: a temporary file beside it (`wx`, 0600, synced), then
 * renamed over it, and the folder synced. Missing folders are made 0700 (the ones there made 0700); what is there under
 * that name must be a plain file (its other hard links, if any, keep their content: the name is replaced, never written
 * through). A temporary file a crash left of that name goes first.
 */
export async function writePlainFile(root: string, inside: readonly string[], text: string, shown: string, seams: PlainFolderSeams = {}): Promise<void> {
  if (inside.length === 0) throw new HouseholdError(`${shown} is a folder: write a file in it`);
  const folder = (await folderAt(root, inside.slice(0, -1), true, shown))!;
  const name = inside.at(-1)!;
  const target = join(folder, name);
  // What is there first, then its name read afresh: a write of the same name that publishes meanwhile is no case conflict.
  const there = await present(target);
  const entries = await readdir(folder);
  if (there && !entries.includes(name)) throw otherCase(shown);
  if (there && !there.isFile()) throw notPlain(shown);
  for (const entry of entries) {
    if (!isTemporaryOf(name, entry)) continue;
    const info = await present(join(folder, entry));
    if (info?.isFile() && Date.now() - info.mtimeMs > STALE_TEMPORARY_MS) await unlink(join(folder, entry)).catch(() => {});
  }
  const temporary = join(folder, temporaryOf(name));
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    const now = await present(target);
    if (now && !now.isFile()) throw notPlain(shown);
    // The caller's final guard right before the rename: every file system check is behind it (H5).
    { const pending = guardNow(seams, target); if (pending) await pending; }
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  await syncFolder(folder, shown, seams);
}

/**
 * Removes `inside` of `root` (a file or a folder with everything in it; a link goes as a link, never what it points
 * to): `removed`, or `absent` when nothing is there by any name. Refused (words): a folder on the way that is not a plain
 * one, and anything on the way or at the end named in another case (a conflict to resolve by hand, never taken as
 * gone). The folder it was in is synced, also when nothing was there (an earlier removal's may not have been).
 */
export async function removePlainEntry(root: string, inside: readonly string[], shown: string, seams: PlainFolderSeams = {}): Promise<"removed" | "absent"> {
  if (inside.length === 0) throw new HouseholdError(`${shown} is one of its folders: remove what is in it`);
  const folder = await folderAt(root, inside.slice(0, -1), false, shown, "conflict");
  if (folder === undefined) return "absent";
  const name = inside.at(-1)!;
  const path = join(folder, name);
  const info = await present(path);
  if (info && !(await namedExactly(folder, name))) throw otherCase(shown);
  // The caller's final guard right before the removal (a save's grace: H5), nothing awaited after it but the removal.
  if (info) { const pending = guardNow(seams, path, "remove"); if (pending) await pending; }
  if (info?.isDirectory()) await rm(path, { recursive: true, force: true }); // links inside go as links
  else if (info) await unlink(path);
  // Its removal on disk before anyone takes it as done (a deletion's record is retired after this).
  await syncFolder(folder, shown, seams);
  return info ? "removed" : "absent";
}

/** What a checked rename (`replacePlainEntry`) expects at each end: the source's bytes by digest, the destination absent or by digest. */
export interface ReplaceExpect {
  /** The source's bytes' SHA-256 (hex): read and compared before the rename. */
  source: string;
  /** The destination: `"absent"` (nothing there by any case), or the SHA-256 (hex) of the bytes it must hold. */
  destination: "absent" | string;
  /** The most bytes either end may hold. */
  max: number;
}

/** A file's bytes' SHA-256, hex. */
export const sha256Hex = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

/**
 * Renames file `from` of `root` to `to` of `root` (folders of their own, possibly different), checked at both ends
 * (p68-design.md §3.3): the source a plain file with one name whose bytes have the expected digest, the destination
 * absent (nothing there by any case) or a plain file with one name holding the expected digest; nothing followed through
 * a link, every folder on the way plain and named exactly, a name in another case at either end a conflict. Both folders
 * synced after. The caller holds the key's lock throughout (nothing of Household's own writes there meanwhile): the
 * checks keep a crash's leftovers or another writer's file from being taken for what was meant, not a concurrent
 * process of the same user. Refused with words before anything is renamed; a rename asked for and not told done throws
 * the file system's error (`renamed` says which).
 */
export async function replacePlainEntry(root: string, from: readonly string[], to: readonly string[], expect: ReplaceExpect, shown: string, seams: PlainFolderSeams = {}): Promise<void> {
  if (!from.length || !to.length) throw new HouseholdError(`${shown}: not renamed`);
  const fromFolder = await folderAt(root, from.slice(0, -1), false, shown, "conflict");
  const toFolder = await folderAt(root, to.slice(0, -1), false, shown, "conflict");
  if (fromFolder === undefined || toFolder === undefined) throw new HouseholdError(`${shown} is not there`);
  const bytes = await readPlainBytes(root, from, expect.max, shown, seams);
  if (bytes === undefined) throw new HouseholdError(`${shown} is not there`);
  if (sha256Hex(bytes) !== expect.source) throw new HouseholdError(`${shown} is not the file that was checked: not renamed`);
  const fromName = from.at(-1)!, toName = to.at(-1)!;
  const target = join(toFolder, toName);
  const there = await present(target);
  if (there && !(await namedExactly(toFolder, toName))) throw otherCase(shown);
  if (!there && (await readdir(toFolder)).some((entry) => entry.toLowerCase() === toName.toLowerCase())) throw otherCase(shown);
  if (expect.destination === "absent") {
    if (there) throw new HouseholdError(`${shown}: something is already there: not renamed`);
  } else {
    if (!there) throw new HouseholdError(`${shown}: what it replaces is not there: not renamed`);
    const current = await readPlainBytes(root, to, expect.max, shown, seams);
    if (current === undefined || sha256Hex(current) !== expect.destination) throw new HouseholdError(`${shown}: what it replaces changed: not renamed`);
  }
  // The source checked again: still the plain file with one name that was read; then the caller's final guard.
  const source = await present(join(fromFolder, fromName));
  if (!source?.isFile() || source.nlink !== 1) throw new HouseholdError(`${shown} changed before it was renamed: not renamed`);
  { const pending = guardNow(seams, target); if (pending) await pending; }
  await rename(join(fromFolder, fromName), target);
  try {
    await syncFolder(toFolder, shown, seams);
    if (fromFolder !== toFolder) await syncFolder(fromFolder, shown, seams);
  } catch (error) {
    throw new RenamedNotSynced(shown, error);
  }
}

/** A checked rename that was done, whose folders could not be synced after: told apart from one not done. */
export class RenamedNotSynced extends HouseholdError {
  constructor(shown: string, readonly reason: unknown) { super(`${shown}: renamed, but its folder could not be synced to disk`); }
}
