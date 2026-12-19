import { lstat, mkdir, opendir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, normalize, sep } from "node:path";
import { HouseholdError } from "../core/errors";
import { COMPILED, releaseBin } from "./release";
export { linksOnTheWay } from "./microsandbox-isolation";
import { volumePathProblem } from "../core/volumes";

/** What Household found at a volume's host folder: never its file names, only how many files it holds. */
export interface FolderInfo {
  /** The folder as it is kept: absolute, `~` expanded, links resolved where it exists. */
  path: string;
  exists: boolean;
  /** Files under it (not directories), counted up to `FILE_COUNT_CAP` or `FILE_COUNT_MS`. */
  files: number;
  /** The count stopped early: there are at least `files`. */
  capped: boolean;
  /** Why sharing it deserves a second look (a credentials folder, say); none when nothing stands out. */
  warning?: string;
}

export const FILE_COUNT_CAP = 10_000;
const FILE_COUNT_MS = 2_000;

/**
 * A folder (or a file: then no folder holding it) no bot may get, and what it is, in the owner's words. `entryOnly`:
 * a link on the way to one: what must not be shared is the entry (its folder resolved, its name not), not its target.
 */
export interface ProtectedFolder { path: string; what: string; entryOnly?: true }
/** How `protectedFolders` writes an entry-only one among plain paths. */
const ENTRY_ONLY = "entry:";
/** A protected list as the plain paths `inspectFolder` and `mountable` take (entry-only ones marked). */
export const protectedPaths = (list: readonly ProtectedFolder[]) => list.map(({ path, entryOnly }) => (entryOnly ? `${ENTRY_ONLY}${path}` : path));

/**
 * Household's own folders, which no bot may get: its state, config and install, and the release it runs from. (That no
 * share reaches microsandbox's files, either way, is `msbIsolation`'s, in infra/microsandbox-isolation.ts.)
 */
export function protectedFolderList(paths: { stateDir: string; configFile: string }, env: Record<string, string | undefined> = process.env): ProtectedFolder[] {
  return [
    { path: paths.stateDir, what: "Household's state" }, { path: dirname(paths.configFile), what: "Household's config" },
    { path: env.HOUSEHOLD_HOME || join(homedir(), ".household"), what: "Household's install" },
    // The release this daemon runs from, wherever it was installed.
    ...(COMPILED ? [{ path: dirname(releaseBin()), what: "Household's release" }] : []),
  ];
}

/** `protectedFolderList`'s paths. */
export function protectedFolders(paths: { stateDir: string; configFile: string }, env: Record<string, string | undefined> = process.env): string[] {
  return protectedPaths(protectedFolderList(paths, env));
}

/** Folders that hold credentials or what runs on the host: allowed, but the owner is told so. */
const SENSITIVE = [".claude", ".codex", ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".config", ".local", "Library", ".zshrc", ".bashrc", ".profile"];

/** `~/x` as an absolute path, normalized; refused when it is not a path a VM can mount. */
export function expandFolder(input: string): string {
  const text = input.trim();
  const expanded = text === "~" ? homedir() : text.startsWith("~/") ? join(homedir(), text.slice(2)) : text;
  const problem = volumePathProblem(expanded);
  if (problem) throw new HouseholdError(problem);
  const path = normalize(expanded);
  return path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path;
}

const inside = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/**
 * The nearest existing (readable) ancestor's real path, with the rest appended: where a missing folder would be made.
 * The path is taken as the file system takes it: a `..` after a link is the link target's parent.
 */
export async function resolvedPath(path: string): Promise<string> { return resolved(path); }
async function resolved(path: string): Promise<string> {
  try { return await realpath(path); } catch {
    const parent = dirname(path);
    if (parent === path) return path;
    return join(await resolved(parent), path.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
  }
}

/**
 * A protected path in both the forms that matter: the entry itself (its folder resolved, its last part not: a link
 * there, an msb launcher or a config file that is a link) and what it finally resolves to. A share may hold neither.
 */
async function bothForms(given: string | ProtectedFolder): Promise<string[]> {
  const raw = typeof given === "string" ? given : given.entryOnly ? `${ENTRY_ONLY}${given.path}` : given.path;
  const entryOnly = raw.startsWith(ENTRY_ONLY), path = entryOnly ? raw.slice(ENTRY_ONLY.length) : raw;
  const parent = dirname(path);
  const entry = parent === path ? path : join(await resolved(parent), basename(path));
  if (entryOnly) return [entry];
  const target = await resolved(path);
  return entry === target ? [target] : [entry, target];
}

/**
 * Checks a host folder for a volume: absolute, not the file system's root, not one of `protectedFolders` nor holding
 * one nor inside one (links resolved on both sides), a folder where it exists, and, given `msbIsolation`, one whose
 * sharing keeps msb's files from the bots. Counts its files.
 */
export async function inspectFolder(input: string, protectedDirs: readonly string[], msbIsolation?: (share: string) => string | undefined): Promise<FolderInfo> {
  const path = await resolved(expandFolder(input));
  if (path === sep) throw new HouseholdError("the file system's root cannot be shared");
  // What is shared is the folder itself, as resolved (through a link, say): held to what a VM can mount too.
  const problem = volumePathProblem(path);
  if (problem) throw new HouseholdError(`That folder cannot be shared: ${problem} (it is ${path}).`);
  // Share time: msb's files kept from every folder bots can reach, this one counted (`msbIsolation`).
  const isolation = msbIsolation?.(path);
  if (isolation) throw new HouseholdError(`That folder cannot be shared: ${isolation}.`);
  for (const folder of (await Promise.all(protectedDirs.map(bothForms))).flat()) {
    if (inside(path, folder)) throw new HouseholdError("That folder is part of Household's or microsandbox's own data (bot homes, keys, VMs): it cannot be shared.");
    if (inside(folder, path)) throw new HouseholdError("That folder holds Household's or microsandbox's own data (bot homes, keys, VMs): share a folder inside it that does not.");
  }
  const found = await lstat(path).catch((error) => { if (error.code === "ENOENT") return undefined; throw error; });
  if (found && !found.isDirectory()) throw new HouseholdError("That path is a file, not a folder.");
  const home = await resolved(homedir());
  const sensitive = SENSITIVE.find((name) => inside(path, join(home, name)));
  const warning = path === home ? "this is your whole home folder" : sensitive ? `~/${sensitive} can hold credentials or what runs on your machine` : undefined;
  const { files, capped } = found ? await countFiles(path) : { files: 0, capped: false };
  return { path, exists: !!found, files, capped, ...(warning ? { warning } : {}) };
}

/**
 * The protected folder `path` overlaps (is inside, or holds), both resolved against the file system; undefined when
 * none. A folder already shared that now overlaps one (msb's storage moved under it, say) must not be mounted.
 */
export async function overlapOf(path: string, folders: readonly ProtectedFolder[]): Promise<ProtectedFolder | undefined> {
  const real = await resolved(path);
  for (const folder of folders) {
    for (const other of await bothForms(folder)) if (inside(real, other) || inside(other, real)) return folder;
  }
  return undefined;
}

/** The words for a bot not started because its volume overlaps a protected folder: the reload's, doctor's and the log's. */
export const volumeOverlap = (house: string, role: string, pet: string, volume: { name: string; path: string }, folder: ProtectedFolder) =>
  `workspace ${house}: ${role} ${pet} is not started: its volume ${volume.name} (${volume.path}) overlaps ${folder.what} (${folder.path}); stop sharing that folder`;

/** Files under `root`, links not followed, up to the cap or the time limit. Unreadable folders are skipped. */
export async function countFiles(root: string, cap = FILE_COUNT_CAP, ms = FILE_COUNT_MS): Promise<{ files: number; capped: boolean }> {
  const deadline = Date.now() + ms;
  const stack = [root];
  let files = 0;
  while (stack.length) {
    const dir = stack.pop()!;
    let handle;
    try { handle = await opendir(dir); } catch { continue; }
    for await (const entry of handle) {
      if (entry.isDirectory()) stack.push(join(dir, entry.name));
      else files++;
      if (files >= cap || Date.now() > deadline) return { files, capped: true };
    }
  }
  return { files, capped: false };
}

/** Makes the folder when it is missing (for a volume just approved or added); a file in its place is refused. */
export async function ensureFolder(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o755 });
  if (!(await stat(path)).isDirectory()) throw new HouseholdError("That path is a file, not a folder.");
}

/** Whether a volume's folder is there to mount now (an unplugged disk's is not). */
export async function folderPresent(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined))?.isDirectory() ?? false;
}

/**
 * Whether a volume's folder may be mounted now: there (`missing` when not), still the plain folder it was when it
 * was shared (its path resolves to itself: no part of it was swapped for a link since; `unsafe` otherwise), and
 * nothing of Household's or microsandbox's own, nor holding any (`protected` otherwise).
 */
export async function mountable(path: string, protectedDirs: readonly string[]): Promise<"ok" | "missing" | "unsafe" | "protected"> {
  if (!(await folderPresent(path))) return "missing";
  const real = await realpath(path).catch(() => undefined);
  if (real !== path) return "unsafe";
  for (const folder of (await Promise.all(protectedDirs.map(bothForms))).flat()) if (inside(real, folder) || inside(folder, real)) return "protected";
  return "ok";
}
