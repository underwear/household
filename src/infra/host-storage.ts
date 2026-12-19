import { lstat, open, realpath, stat, statfs } from "node:fs/promises";
import { sep } from "node:path";
import type { DiskUse } from "../core/metrics";
import { collectCommand } from "./process";

/** Whether `path` is `folder` or under it (both already resolved). */
export const within = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/**
 * `path` resolved (links, `..`), only if it is a regular file, not itself a link, that stays inside `folder` (resolved
 * too): a record or an image msb keeps in a VM's or a volume's folder. Undefined otherwise.
 */
export async function containedFile(path: string, folder: string): Promise<string | undefined> {
  try {
    const [info, real, root] = await Promise.all([lstat(path), realpath(path), realpath(folder)]);
    return info.isFile() && real !== root && within(real, root) ? real : undefined;
  } catch { return undefined; }
}

const QCOW2 = Buffer.from([0x51, 0x46, 0x49, 0xfb]);
/**
 * A disk image file on the host: what it takes there (its allocated blocks: a sparse image counts what was written to
 * it) and the size of the disk it holds (a qcow2's virtual size from its header, a raw image's length).
 */
export async function imageUse(path: string): Promise<DiskUse | null> {
  try {
    const info = await lstat(path);
    if (!info.isFile()) return null;
    const handle = await open(path, "r");
    try {
      const header = Buffer.alloc(32);
      const { bytesRead } = await handle.read(header, 0, 32, 0);
      const size = bytesRead === 32 && header.subarray(0, 4).equals(QCOW2) ? Number(header.readBigUInt64BE(24)) : info.size;
      return { bytes: info.blocks * 512, size: Number.isSafeInteger(size) ? size : null };
    } finally { await handle.close(); }
  } catch { return null; }
}

/** Free space for an ordinary user on the volume `path` is on, and that volume's device; null when it is not there. */
export async function freeAt(path: string): Promise<{ free: number; device: number } | null> {
  try {
    const [space, info] = await Promise.all([statfs(path), stat(path)]);
    return { free: space.bavail * space.bsize, device: info.dev };
  } catch { return null; }
}

/** Where msb keeps its VMs' folders and its named volumes (infra/microsandbox-paths.ts finds them). */
export interface MsbDirs { sandboxes: string; volumes: string }

/** A home walk that takes longer than this is given up (a folder of millions of files): "too large to measure". */
export const FOLDER_SIZE_TIMEOUT_MS = 60_000;
export type FolderSize = { bytes: number; partial: boolean } | { tooLarge: true } | null;

/**
 * A folder's size on the host: `du`'s total of allocated blocks, hard links once, links not followed, not crossing into
 * other file systems. Its own process at the lowest priority (`nice`, where there is one), its errors discarded (a
 * folder of unreadable entries can't make the daemon hold megabytes of them), given up after `timeoutMs`: then
 * `tooLarge`. `partial` when du could not read some of it: then the folder takes at least `bytes`. Null when it is not
 * a folder, du is missing or gave no total, or `signal` stopped it.
 */
export async function folderSize(path: string, { timeoutMs = FOLDER_SIZE_TIMEOUT_MS, signal, nice = Bun.which("nice") }: { timeoutMs?: number; signal?: AbortSignal; nice?: string | null } = {}): Promise<FolderSize> {
  const info = await lstat(path).catch(() => undefined);
  if (!info?.isDirectory() || signal?.aborted) return null;
  let child;
  try {
    child = Bun.spawn([...(nice ? [nice, "-n", "19"] : []), "du", "-s", "-k", "-x", "-P", path], { stdin: "ignore", stdout: "pipe", stderr: "ignore", killSignal: "SIGKILL" });
  } catch { return null; }
  const result = await collectCommand(child, { timeoutMs, signal });
  if (!result.ok && result.code === undefined) return result.stderr.startsWith("timed out") ? { tooLarge: true } : null;
  // With -s du prints its one total at the end, a line of digits, a tab and the path.
  const total = /^(\d+)\t/.exec(result.stdout.slice(0, 4096))?.[1];
  const bytes = total === undefined ? NaN : Number(total) * 1024;
  return Number.isSafeInteger(bytes) ? { bytes, partial: !result.ok } : null;
}
