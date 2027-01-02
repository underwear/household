import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { linkNoClobber, syncFolder, writeNewSynced } from "../infra/durable-files";
import { expandPaths, type BackupData, type BackupFiles, type BackupKey, type DataFile } from "../core/backup-data";
import type { CredentialSource } from "../core/credential-source";
import { HouseholdError } from "../core/errors";
import type { AgentKey } from "../core/keys";

/*
 * The data contributors of a backup, as each declares its data (core/backup-data.ts): found in the registry by what
 * they declare, never by which they are. Today the credential sources (`knownCredentialSources`), each its folder
 * beside the config. Read and restored by the declaration alone: a plain file only, on export and on restore alike.
 */

/** A contributor: its data's declaration, its folder (beside the config), and its keys among the config's. */
export interface DataContributor {
  /** Its name in an archive (`data/<id>/`) and where its data is parked: never changes. */
  readonly id: string;
  /** Its folder's name, beside the config. */
  readonly folder: string;
  readonly data: BackupData;
  /** The plugin whose data it is (its id), when it has one: what a backup carrying its files says holds secrets. */
  readonly plugin?: string;
  /** Its keys among `keys`, each with the account its marker names (a malformed one is none). */
  keys(keys: readonly AgentKey[]): BackupKey[];
}

/** A contributor whose files a backup carries. */
export type FilesContributor = DataContributor & { readonly data: BackupFiles };

/** The contributors of `sources`, in their order. */
export const backupContributors = (sources: Iterable<Pick<CredentialSource, "id" | "folder" | "backup" | "provider" | "marker"> & { plugin?: string }>): DataContributor[] =>
  [...sources].map((source) => ({ id: source.id, folder: source.folder, data: source.backup, ...(source.plugin ? { plugin: source.plugin } : {}), keys: (keys) => sourceKeys(source, keys) }));

/**
 * The plugins of `contributors` whose files a backup carries (`carried`: whether it carries any of contributor `id`'s, as
 * its data or parked), by id, in order: the sign-ins' tokens in it are those plugins' secrets.
 */
export const carriedHolders = (contributors: readonly DataContributor[], carried: (id: string) => boolean): string[] =>
  [...new Set(contributors.flatMap((contributor) => (contributor.plugin && contributor.data.kind === "files" && carried(contributor.id) ? [contributor.plugin] : [])))];

/** The contributors among `contributors` whose files a backup carries. */
export const filesContributors = (contributors: Iterable<DataContributor>): FilesContributor[] =>
  [...contributors].filter((contributor): contributor is FilesContributor => contributor.data.kind === "files");

/** `source`'s keys among `keys`, each with the account its marker names (a malformed one is none). */
export function sourceKeys(source: Pick<CredentialSource, "provider" | "marker">, keys: readonly AgentKey[]): BackupKey[] {
  return keys.flatMap((key) => {
    const account = key.provider === source.provider ? source.marker.account(key.value) : undefined;
    return account ? [{ name: key.name, account }] : [];
  });
}

/** The files `contributor` has for `keys` (the config's), as it declares them. */
export const contributorFiles = (contributor: FilesContributor, keys: readonly AgentKey[]): DataFile[] => expandPaths(contributor.data, contributor.keys(keys));

/**
 * A contributor's file larger than this is no data it keeps: the most a sign-in store's file may be (core/signin-facts.ts),
 * so what a backup carries, parks and restores is always one the store can read back.
 */
export const MAX_DATA_FILE = 1_048_576;

/** How a message names one of a contributor's files: by its key when it has one, else by its path. */
const named = (contributor: FilesContributor, file: DataFile) => `${contributor.data.label} ${file.key?.name ?? file.path}`;
const last = (path: string) => path.slice(path.lastIndexOf("/") + 1);
/** The folders from `root` down to `file`'s own, outermost first. */
const foldersTo = (root: string, file: DataFile) => {
  const segments = file.path.split("/");
  return [root, ...segments.slice(0, -1).map((_, at) => join(root, ...segments.slice(0, at + 1)))];
};

/**
 * The bytes of file `path` (relative, `/`-separated) in `root`: every folder on the way a plain folder and it a plain file,
 * each named exactly so (never one a case-insensitive disk takes for it: M4), the file with one name and at most
 * `MAX_DATA_FILE`, read through the descriptor it was checked on. Or why not.
 */
export function readPlainData(root: string, path: string): Buffer | "absent" | "not plain" | "linked" | "large" {
  const segments = path.split("/");
  let at = root;
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return "absent";
  for (const [index, segment] of segments.entries()) {
    let names: string[];
    try { names = readdirSync(at); } catch { return "not plain"; }
    if (!names.includes(segment)) return lstatSync(join(at, segment), { throwIfNoEntry: false }) ? "not plain" : "absent";
    at = join(at, segment);
    if (index < segments.length - 1 && !lstatSync(at).isDirectory()) return "not plain";
  }
  let fd: number;
  // Non-blocking: a FIFO there can't hold the open; it is refused by its type below.
  try { fd = openSync(at, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return "not plain"; }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return "not plain";
    if (info.nlink !== 1) return "linked";
    if (info.size > MAX_DATA_FILE) return "large";
    // Read whole, at most one byte past the bound: one that grew meanwhile is refused, never cut short.
    const buffer = Buffer.alloc(MAX_DATA_FILE + 1);
    let length = 0;
    for (let read; (read = readSync(fd, buffer, length, buffer.length - length, length)) > 0;) length += read;
    return length > MAX_DATA_FILE ? "large" : buffer.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

/**
 * The file `file` in `root` (a contributor's folder): a plain one with one name, in plain folders, at most
 * `MAX_DATA_FILE`, valid UTF-8, one its declaration accepts. Never follows a link, on either export or restore: read
 * through the descriptor it was checked on (never by its name again), so what is checked is what is carried.
 */
export function readDataFile(contributor: FilesContributor, root: string, file: DataFile): string {
  const required = () => new HouseholdError(`${named(contributor, file)}: a plain dedicated ${last(file.path)} is required for backup`);
  const read = readPlainData(root, file.path);
  if (read === "absent" || read === "not plain") throw required();
  if (read === "linked") throw new HouseholdError(`${named(contributor, file)}: its ${last(file.path)} has more than one name (a hard link), so it is not carried`);
  if (read === "large") throw new HouseholdError(`${named(contributor, file)}: its ${last(file.path)} is larger than a backup carries`);
  let content: string;
  // Decoded as it is: bytes that are not UTF-8 are refused, never repaired into others, and said as such (Opus m2).
  try { content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read); } catch { throw new HouseholdError(`${named(contributor, file)}: its ${last(file.path)} is not UTF-8 text, so it is not carried`); }
  if (!content || (contributor.data.accept && !contributor.data.accept(file.path, content, file.key))) {
    throw new HouseholdError(`${named(contributor, file)}: dedicated authentication does not match its configured account`);
  }
  return content;
}

/** What a restore of `file` into `root` sets aside first when it is there (`DataFile.aside`: its key's folder, or the file). */
export const dataTarget = (root: string, file: DataFile) => join(root, file.aside);

/** Where `file` goes in `root`: nothing on the way there but plain folders. */
export function assertDataDestination(contributor: FilesContributor, root: string, file: DataFile): void {
  for (const path of foldersTo(root, file)) {
    const present = lstatSync(path, { throwIfNoEntry: false });
    if (present && !present.isDirectory()) throw new HouseholdError(`${named(contributor, file)}: dedicated auth directory must be a plain folder`);
  }
}

/** A name of what a write or a restore is making beside `name` until it is whole: hidden, never a key's or a file's. */
const stagingName = (name: string) => `.${name}.${randomBytes(4).toString("hex")}.restoring`;

/** Makes the folders from `root` to `folder` that are not there (0700), each added to `made` (outermost first), their parents synced. */
function makeFolders(root: string, folder: string, made: string[]): void {
  const missing: string[] = [];
  for (let at = folder; !lstatSync(at, { throwIfNoEntry: false }); at = dirname(at)) missing.unshift(at);
  for (const path of missing) {
    mkdirSync(path, { mode: 0o700 });
    made.push(path);
    syncFolder(dirname(path));
  }
  chmodSync(root, 0o700);
}

/**
 * Writes `file` into `root`, private (folders 700, the file 600); never over one that is there, and never partly: its
 * bytes go to a hidden file beside it, synced, then take its name (`publishNoClobber`), the folder synced. Each folder it
 * makes is added to `made` (outermost first), for an undo to remove only those.
 */
export function writeDataFile(root: string, file: DataFile, content: string, made: string[] = []): void {
  const path = join(root, file.path);
  makeFolders(root, dirname(path), made);
  const temporary = join(dirname(path), stagingName(last(file.path)));
  try {
    writeNewSynced(temporary, content);
    linkNoClobber(temporary, path);
    syncFolder(dirname(path));
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** The files of one target of a restore (`DataFile.aside`: a key's folder, or a file), each with its text. */
export interface TargetFiles { aside: string; files: readonly { file: DataFile; content: string }[] }

/** `files` grouped by what each restores into (`DataFile.aside`), in their order. */
export function byTarget(files: readonly { file: DataFile; content: string }[]): TargetFiles[] {
  const groups = new Map<string, { file: DataFile; content: string }[]>();
  for (const each of files) groups.set(each.file.aside, [...(groups.get(each.file.aside) ?? []), each]);
  return [...groups].map(([aside, files]) => ({ aside, files }));
}

/** Whether target `aside` in `root` is a key's folder (a file's path goes on below it), not a file. */
const isFolderTarget = ({ aside, files }: TargetFiles) => files.some(({ file }) => file.path !== aside);

/**
 * Whether `target` in `root` holds exactly what it would be restored with already (a restore that published it and was
 * cut off before it said so): each file there read as a store reads it (exact names, a plain file with one name, through
 * its descriptor: M4) with those very bytes, and (a key's folder) nothing else in it. Anything uncertain is no.
 */
export function publishedAlready(root: string, target: TargetFiles): boolean {
  const same = (path: string, content: string) => { const there = readPlainData(root, path); return Buffer.isBuffer(there) && there.equals(Buffer.from(content, "utf8")); };
  if (!target.files.every(({ file, content }) => same(file.path, content))) return false;
  if (!isFolderTarget(target)) return true;
  const listed = (dir: string, within: string): string[] => readdirSync(dir).flatMap((name) => {
    const info = lstatSync(join(dir, name));
    return info.isDirectory() ? listed(join(dir, name), `${within}${name}/`) : [`${within}${name}`];
  });
  const expected = target.files.map(({ file }) => file.path.slice(target.aside.length + 1)).sort();
  const there = listed(join(root, target.aside), "").sort();
  return there.length === expected.length && there.every((name, at) => name === expected[at]);
}

/**
 * Removes what a publication of `path` a crash cut off left beside it (`stageTarget`'s hidden `.<name>.<8 hex>.restoring`,
 * a folder or a file, tokens in it: Opus m6), only under an import's or an abandon's locks (Household stopped): nothing
 * but a plain folder or file of exactly that form, on the folder's own disk.
 */
export function sweepStagedBeside(path: string): void {
  const dir = dirname(path);
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info?.isDirectory()) return;
  const form = new RegExp(`^\\.${basename(path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.[0-9a-f]{8}\\.restoring$`);
  for (const name of readdirSync(dir).filter((each) => form.test(each))) {
    const there = lstatSync(join(dir, name), { throwIfNoEntry: false });
    if (there && (there.isDirectory() || there.isFile()) && there.dev === info.dev) rmSync(join(dir, name), { recursive: true, force: true });
  }
}

/** What a restore published: where, and which entry it is (its device and inode), so an undo removes only that. */
export interface Published { path: string; dev: number; ino: number }

/** A publication made ready under a hidden name (`staged`): where it goes (`path`), whether a folder, and its identity (kept by its rename or link). */
export interface Staged { staged: string; path: string; folder: boolean; dev: number; ino: number }

/**
 * Makes `target`'s publication ready in `root`: a file written under a hidden name beside its own (synced), a key's
 * folder made beside it under a hidden name with all its files (each synced, the folders synced). `onStage` is told
 * each hidden name before it is made (a journal's). Folders it makes on the way are added to `made`. Nothing is at a
 * name anyone reads yet.
 */
export function stageTarget(root: string, target: TargetFiles, made: string[] = [], onStage: (staged: string) => void = () => {}): Staged[] {
  const identity = (staged: string, path: string, folder: boolean): Staged => { const info = lstatSync(staged); return { staged, path, folder, dev: info.dev, ino: info.ino }; };
  if (!isFolderTarget(target)) {
    return target.files.map(({ file, content }) => {
      const path = join(root, file.path);
      makeFolders(root, dirname(path), made);
      const temporary = join(dirname(path), stagingName(last(file.path)));
      onStage(temporary);
      try { writeNewSynced(temporary, content); } catch (error) { rmSync(temporary, { force: true }); throw error; }
      return identity(temporary, path, false);
    });
  }
  const folder = join(root, target.aside);
  makeFolders(root, dirname(folder), made);
  const staged = join(dirname(folder), stagingName(basename(folder)));
  onStage(staged);
  mkdirSync(staged, { mode: 0o700 });
  try {
    const inner: string[] = [];
    for (const { file, content } of target.files) {
      const at = join(staged, file.path.slice(target.aside.length + 1));
      makeFolders(staged, dirname(at), inner);
      writeNewSynced(at, content);
    }
    for (const dir of [...inner].reverse()) syncFolder(dir);
    syncFolder(staged);
  } catch (error) {
    rmSync(staged, { recursive: true, force: true });
    throw error;
  }
  return [identity(staged, folder, true)];
}

/**
 * Puts a staged publication under its name, never over anything there (`EEXIST`): a folder in one rename (nothing there
 * under the key's mutex and the parked store's lock, or with Household stopped: a name that came meanwhile refuses; the
 * rename would take an empty folder's place, anything in one refuses it), a file by a hard link (where the file system
 * has none: refused, never a check and a replacing rename). Its folder is synced by the caller.
 */
export function commitStaged(each: Staged): void {
  if (each.folder) {
    if (lstatSync(each.path, { throwIfNoEntry: false })) throw Object.assign(new Error(`${each.path} exists`), { code: "EEXIST" });
    renameSync(each.staged, each.path);
    return;
  }
  linkNoClobber(each.staged, each.path);
}

/**
 * Publishes `target` into `root` whole, never over anything there (`stageTarget`, then `commitStaged`, each folder synced):
 * a key's folder is there whole or not at all, whenever this dies. Resolves to what it published.
 */
export function publishTarget(root: string, target: TargetFiles, made: string[] = []): Published[] {
  const staged = stageTarget(root, target, made);
  const published: Published[] = [];
  try {
    for (const each of staged) {
      commitStaged(each);
      published.push({ path: each.path, dev: each.dev, ino: each.ino });
      syncFolder(dirname(each.path));
    }
  } catch (error) {
    for (const each of staged) rmSync(each.staged, { recursive: true, force: true });
    throw error;
  }
  return published;
}

/** Removes what `publishTarget` published, only while it is still that entry (another's since is left as it is). */
export function unpublish(published: readonly Published[]): void {
  for (const { path, dev, ino } of published) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info && info.dev === dev && info.ino === ino) rmSync(path, { recursive: true, force: true });
  }
}
