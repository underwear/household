import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
  /** Its keys among `keys`, each with the account its marker names (a malformed one is none). */
  keys(keys: readonly AgentKey[]): BackupKey[];
}

/** A contributor whose files a backup carries. */
export type FilesContributor = DataContributor & { readonly data: BackupFiles };

/** The contributors of `sources`, in their order. */
export const backupContributors = (sources: Iterable<Pick<CredentialSource, "id" | "folder" | "backup" | "provider" | "marker">>): DataContributor[] =>
  [...sources].map((source) => ({ id: source.id, folder: source.folder, data: source.backup, keys: (keys) => sourceKeys(source, keys) }));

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

/** A contributor's file larger than this is no data it keeps (they are read whole). */
const MAX_DATA_FILE = 64 * 1024 ** 2;

/** How a message names one of a contributor's files: by its key when it has one, else by its path. */
const named = (contributor: FilesContributor, file: DataFile) => `${contributor.data.label} ${file.key?.name ?? file.path}`;
const last = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/**
 * The file `file` in `root` (a contributor's folder): a plain one, in plain folders, one its declaration accepts. Never
 * follows a link, on either export or restore.
 */
export function readDataFile(contributor: FilesContributor, root: string, file: DataFile): string {
  const segments = file.path.split("/");
  const folders = [root, ...segments.slice(0, -1).map((_, at) => join(root, ...segments.slice(0, at + 1)))];
  const path = join(root, file.path);
  if (!folders.every((folder) => lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
    throw new HouseholdError(`${named(contributor, file)}: a plain dedicated ${last(file.path)} is required for backup`);
  }
  // Read whole: one far larger than any a contributor keeps is not read at all.
  if (lstatSync(path).size > MAX_DATA_FILE) throw new HouseholdError(`${named(contributor, file)}: its ${last(file.path)} is larger than a backup carries`);
  let content: string;
  try { content = readFileSync(path, "utf8"); } catch { content = ""; }
  if (!content || (contributor.data.accept && !contributor.data.accept(file.path, content, file.key))) {
    throw new HouseholdError(`${named(contributor, file)}: dedicated authentication does not match its configured account`);
  }
  return content;
}

/** What a restore of `file` into `root` sets aside first when it is there (`DataFile.aside`: its key's folder, or the file). */
export const dataTarget = (root: string, file: DataFile) => join(root, file.aside);

/** Where `file` goes in `root`: nothing on the way there but plain folders. */
export function assertDataDestination(contributor: FilesContributor, root: string, file: DataFile): void {
  const segments = file.path.split("/");
  for (const path of [root, ...segments.slice(0, -1).map((_, at) => join(root, ...segments.slice(0, at + 1)))]) {
    const present = lstatSync(path, { throwIfNoEntry: false });
    if (present && !present.isDirectory()) throw new HouseholdError(`${named(contributor, file)}: dedicated auth directory must be a plain folder`);
  }
}

/**
 * Writes `file` into `root`, private (folders 700, the file 600); never over one that is there. Each folder it makes is
 * added to `made` (outermost first), for an undo to remove only those.
 */
export function writeDataFile(root: string, file: DataFile, content: string, made: string[] = []): void {
  const missing: string[] = [];
  for (let at = root; !lstatSync(at, { throwIfNoEntry: false }); at = dirname(at)) missing.unshift(at);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  made.push(...missing);
  chmodSync(root, 0o700);
  const segments = file.path.split("/");
  let folder = root;
  for (const segment of segments.slice(0, -1)) {
    folder = join(folder, segment);
    if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) { mkdirSync(folder, { mode: 0o700 }); made.push(folder); }
  }
  const path = join(root, file.path);
  writeFileSync(path, content, { mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
}
