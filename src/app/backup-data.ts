import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { publishNoClobber, syncFolder, writeNewSynced } from "../infra/durable-files";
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
 * The file `file` in `root` (a contributor's folder): a plain one with one name, in plain folders, at most
 * `MAX_DATA_FILE`, valid UTF-8, one its declaration accepts. Never follows a link, on either export or restore: read
 * through the descriptor it was checked on (never by its name again), so what is checked is what is carried.
 */
export function readDataFile(contributor: FilesContributor, root: string, file: DataFile): string {
  const path = join(root, file.path);
  const required = () => new HouseholdError(`${named(contributor, file)}: a plain dedicated ${last(file.path)} is required for backup`);
  if (!foldersTo(root, file).every((folder) => lstatSync(folder, { throwIfNoEntry: false })?.isDirectory())) throw required();
  let fd: number;
  // Non-blocking: a FIFO there can't hold the open; it is refused by its type below.
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { throw required(); }
  let bytes: Buffer;
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw required();
    if (info.nlink !== 1) throw new HouseholdError(`${named(contributor, file)}: its ${last(file.path)} has more than one name (a hard link), so it is not carried`);
    if (info.size > MAX_DATA_FILE) throw new HouseholdError(`${named(contributor, file)}: its ${last(file.path)} is larger than a backup carries`);
    // Read whole, at most one byte past the bound: one that grew meanwhile is refused, never cut short.
    const buffer = Buffer.alloc(MAX_DATA_FILE + 1);
    let length = 0;
    for (let read; (read = readSync(fd, buffer, length, buffer.length - length, length)) > 0;) length += read;
    if (length > MAX_DATA_FILE) throw new HouseholdError(`${named(contributor, file)}: its ${last(file.path)} is larger than a backup carries`);
    bytes = buffer.subarray(0, length);
  } finally {
    closeSync(fd);
  }
  let content: string;
  // Decoded as it is: bytes that are not UTF-8 are refused, never repaired into others.
  try { content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { content = ""; }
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
/** Whether `entry` is such a name of `name`'s (`stagingName`). */
const stagingOf = (name: string, entry: string) => new RegExp(`^\\.${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.[0-9a-f]{8}\\.restoring$`).test(entry);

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
    publishNoClobber(temporary, path);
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
 * cut off before it said so): each file there, plain, with that text, and (a key's folder) nothing else in it.
 */
export function publishedAlready(root: string, target: TargetFiles): boolean {
  const same = (path: string, content: string) => {
    const info = lstatSync(path, { throwIfNoEntry: false });
    return info?.isFile() === true && info.size === Buffer.byteLength(content) && readFileSync(path, "utf8") === content;
  };
  if (!isFolderTarget(target)) return target.files.every(({ file, content }) => same(join(root, file.path), content));
  const folder = join(root, target.aside);
  if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return false;
  const listed = (dir: string, within: string): string[] => readdirSync(dir).flatMap((name) => {
    const info = lstatSync(join(dir, name));
    return info.isDirectory() ? listed(join(dir, name), `${within}${name}/`) : [`${within}${name}`];
  });
  const expected = target.files.map(({ file }) => file.path.slice(target.aside.length + 1)).sort();
  const there = listed(folder, "").sort();
  return there.length === expected.length && there.every((name, at) => name === expected[at]) && target.files.every(({ file, content }) => same(join(root, file.path), content));
}

/** Removes what a restore cut off left being made beside `target` in `root` (`stagingName`): never a key's or a file's. */
export function sweepStaged(root: string, target: TargetFiles): void {
  const paths = isFolderTarget(target) ? [join(root, target.aside)] : target.files.map(({ file }) => join(root, file.path));
  for (const path of paths) {
    let names: string[];
    try { names = readdirSync(dirname(path)); } catch { continue; }
    for (const name of names.filter((entry) => stagingOf(basename(path), entry))) rmSync(join(dirname(path), name), { recursive: true, force: true });
  }
}

/** What a restore published: where, and which entry it is (its device and inode), so an undo removes only that. */
export interface Published { path: string; dev: number; ino: number }

/**
 * Publishes `target` into `root` whole, never over anything there (`EEXIST`): a file as `writeDataFile` writes it; a key's
 * folder made beside it under a hidden name with all its files (each synced, the folders synced), then renamed into place
 * in one step, so a key's folder is there whole or not at all, whenever this dies. Folders it makes on the way are added
 * to `made`. Resolves to what it published.
 */
export function publishTarget(root: string, target: TargetFiles, made: string[] = []): Published[] {
  const identity = (path: string): Published => { const info = lstatSync(path); return { path, dev: info.dev, ino: info.ino }; };
  if (!isFolderTarget(target)) {
    return target.files.map(({ file, content }) => {
      writeDataFile(root, file, content, made);
      return identity(join(root, file.path));
    });
  }
  const folder = join(root, target.aside);
  makeFolders(root, dirname(folder), made);
  const staged = join(dirname(folder), stagingName(basename(folder)));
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
    // Nothing there now under the key's mutex and the parked store's lock (or with Household stopped): a name that came
    // meanwhile refuses. The rename would take an empty folder's place; anything in one refuses it.
    if (lstatSync(folder, { throwIfNoEntry: false })) throw Object.assign(new Error(`${folder} exists`), { code: "EEXIST" });
    renameSync(staged, folder);
  } catch (error) {
    rmSync(staged, { recursive: true, force: true });
    throw error;
  }
  syncFolder(dirname(folder));
  return [identity(folder)];
}

/** Removes what `publishTarget` published, only while it is still that entry (another's since is left as it is). */
export function unpublish(published: readonly Published[]): void {
  for (const { path, dev, ino } of published) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info && info.dev === dev && info.ino === ino) rmSync(path, { recursive: true, force: true });
  }
}
