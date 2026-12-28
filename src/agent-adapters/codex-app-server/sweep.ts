import { lstat, readdir, readFile, rm, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";

/*
 * What older builds left beside the ChatGPT stores (P6.4a H8), swept conservatively at a source's start:
 * - sign-in attempts (`.signin-*` in the source's folder), never promoted;
 * - the host refresher's scratch (`.household-auth-refresh-*` in a key's folder, before P6.4a). It held a link to the
 *   store, and Codex could replace that link with a regular file holding the newly rotated store before the host moved
 *   it back: a crash then left the only live refresh token there.
 * Only verified legacy names under plain folders named exactly are touched. Links go as links, never followed. Empty
 * scratch, and scratch whose store is byte-identical to the key's, goes. A distinct regular store is kept where it is,
 * said once in fixed words: never adopted over the key's store, never resurrecting a removed key.
 */

export const ATTEMPT_PREFIX = ".signin-";
export const LEGACY_REFRESH_PREFIX = ".household-auth-refresh-";
const NAME = /^[a-z][a-z0-9-]{0,62}$/;
const LEGACY = /^\.household-auth-refresh-[A-Za-z0-9]{6}$/;
const ATTEMPT = /^\.signin-[A-Za-z0-9]{6}$/;
const STORE_MAX = 64 * 1024;

/** `path`, when it is a plain folder (never through a link). */
async function plainFolder(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => undefined);
  return info !== undefined && info.isDirectory() && !info.isSymbolicLink();
}

/** Whether `name` is exactly an entry of `folder` (no other case of it). */
async function namedExactly(folder: string, name: string): Promise<boolean> {
  try { return (await readdir(folder)).includes(name); } catch { return false; }
}

/** A plain regular file's text, at most `STORE_MAX` bytes, one name only; undefined otherwise. */
async function plainText(path: string): Promise<string | undefined> {
  const info = await lstat(path).catch(() => undefined);
  if (!info?.isFile() || info.nlink !== 1 || info.size > STORE_MAX) return undefined;
  return readFile(path, "utf8").catch(() => undefined);
}

/** Removes folder `path`'s links (never followed) and then the folder if it is empty; false when anything else is in it. */
async function emptyOfLinks(path: string): Promise<boolean> {
  for (const entry of await readdir(path).catch(() => [] as string[])) {
    const inner = join(path, entry);
    const info = await lstat(inner).catch(() => undefined);
    if (info?.isSymbolicLink()) await unlink(inner).catch(() => {});
    else if (info?.isDirectory() && await emptyOfLinks(inner)) continue;
    else if (info) return false;
  }
  await rmdir(path).catch(() => {});
  return !(await lstat(path).catch(() => undefined));
}

export interface SweepDeps {
  /** Holding key `name`'s store (the renewals' lock): the sweep never runs beside its renewal, promotion or deletion. */
  lock<T>(name: string, job: () => Promise<T>): Promise<T>;
  /** Why key `name` is being removed (its deletion record): its folder is core's to delete, the sweep leaves it. */
  removing?(name: string): string | undefined;
  /** Fixed words only. */
  log?(text: string): void;
}

/** One legacy refresh scratch folder of key `name`: links unlinked, empty or redundant scratch removed, a distinct store kept. */
async function sweepScratch(keyFolder: string, scratch: string, canonical: string | undefined): Promise<"removed" | "kept"> {
  const path = join(keyFolder, scratch);
  const info = await lstat(path).catch(() => undefined);
  if (!info) return "removed";
  if (info.isSymbolicLink()) { await unlink(path).catch(() => {}); return "removed"; }
  if (!info.isDirectory()) return "kept";
  const store = join(path, "home", "auth.json");
  const storeInfo = await lstat(store).catch(() => undefined);
  if (storeInfo?.isFile()) {
    const text = await plainText(store);
    // The very bytes of the key's store: nothing of its own. Anything else (a rotation the crash cut off) is kept.
    if (text === undefined || canonical === undefined || text !== canonical) return "kept";
    await rm(store, { force: true });
  }
  return (await emptyOfLinks(path)) ? "removed" : "kept";
}

/** The source folder `root` swept of what older builds left (see above). Never throws; never follows a link. */
export async function sweepLegacy(root: string, deps: SweepDeps): Promise<void> {
  try {
    if (!(await plainFolder(root))) return;
    for (const entry of await readdir(root)) {
      const path = join(root, entry);
      if (ATTEMPT.test(entry)) {
        const info = await lstat(path).catch(() => undefined);
        if (info?.isSymbolicLink()) await unlink(path).catch(() => {});
        else if (info?.isDirectory()) await rm(path, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      if (!NAME.test(entry) || deps.removing?.(entry) || !(await plainFolder(path)) || !(await namedExactly(root, entry))) continue;
      await deps.lock(entry, async () => {
        if (deps.removing?.(entry) || !(await plainFolder(path))) return;
        const scratches = (await readdir(path).catch(() => [] as string[])).filter((name) => LEGACY.test(name));
        if (!scratches.length) return;
        const canonical = await plainText(join(path, "auth.json"));
        let kept = false;
        for (const scratch of scratches) if ((await sweepScratch(path, scratch, canonical).catch(() => "kept" as const)) === "kept") kept = true;
        if (kept) deps.log?.(`ChatGPT sign-in '${entry}': an older renewal left a copy of its sign-in in its folder; Household kept it`);
      });
    }
  } catch { /* the next start sweeps again */ }
}
