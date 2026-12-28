import { randomUUID } from "node:crypto";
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
  checked?(path: string, step: "open" | "read" | "rename"): void | Promise<void>;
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

/**
 * The folder `root` with `inside` folders under it, each a plain folder named exactly so: its path, or undefined when
 * one is not there. With `make`, the missing ones are made (0700) and every one on the way is made private (0700).
 */
async function folderAt(root: string, inside: readonly string[], make: boolean, shown: string): Promise<string | undefined> {
  let at = root;
  for (const [index, name] of [basename(root), ...inside].entries()) {
    if (index > 0) at = join(at, name);
    let info = await present(at);
    if (info && !(await namedExactly(dirname(at), name))) {
      if (!make) return undefined;
      throw new HouseholdError(`${shown}: what is there is named in another case; nothing was written`);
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
 * File `name` in folder `folder`, read: its text, or undefined when nothing is there. Refused when it is not a plain
 * file with one name, larger than `max`, or no longer the one checked when it is opened.
 */
export async function readPlainFile(root: string, inside: readonly string[], max: number, shown: string, seams: PlainFolderSeams = {}): Promise<string | undefined> {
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
    return buffer.subarray(0, length).toString("utf8");
  } finally {
    await handle.close();
  }
}

/** The temporary files a write of `name` makes beside it: dotfiles, never a name a path may have. */
const temporaryOf = (name: string) => `.${name}.${randomUUID()}.tmp`;
/** Whether `entry` is a temporary file of a write of exactly `name` (its escaped name, a whole UUID). */
const isTemporaryOf = (name: string, entry: string) =>
  new RegExp(`^\\.${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.tmp$`).test(entry);

/** Syncs folder `folder` (the rename in it on disk); a file system that can't is left as it is. */
async function syncFolder(folder: string): Promise<void> {
  let handle;
  try { handle = await open(folder, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_DIRECTORY ?? 0)); } catch { return; }
  try { await handle.sync(); } catch { /* not every file system syncs a folder */ } finally { await handle.close(); }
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
  const entries = await readdir(folder);
  const there = await present(target);
  if (there && !entries.includes(name)) throw new HouseholdError(`${shown}: what is there is named in another case; nothing was written`);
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
    await seams.checked?.(target, "rename");
    const now = await present(target);
    if (now && !now.isFile()) throw notPlain(shown);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  await syncFolder(folder);
}

/**
 * Removes `inside` of `root` (a file or a folder with everything in it; a link goes as a link, never what it points
 * to). Nothing there by that exact name: nothing to do. A folder on the way that is not a plain one is refused.
 */
export async function removePlainEntry(root: string, inside: readonly string[], shown: string): Promise<void> {
  if (inside.length === 0) throw new HouseholdError(`${shown} is one of its folders: remove what is in it`);
  const folder = await folderAt(root, inside.slice(0, -1), false, shown);
  if (folder === undefined) return;
  const name = inside.at(-1)!;
  const path = join(folder, name);
  const info = await present(path);
  if (!info || !(await namedExactly(folder, name))) return;
  if (info.isDirectory()) await rm(path, { recursive: true, force: true }); // links inside go as links
  else await unlink(path);
  // Its removal on disk before anyone takes it as done (a deletion's record is retired after this).
  await syncFolder(folder);
}
