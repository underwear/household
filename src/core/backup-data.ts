/*
 * A data contributor's data in backups, as it declares it: what a backup carries of its folder, read and restored by
 * that declaration alone, without running it. Today the credential sources declare theirs (`CredentialSource.backup`);
 * a plugin's manifest will too. Everything in its folder that no declared path names is left out of a backup.
 */

/** One of a contributor's keys in the config, with the account its marker names: what a `{key}` path stands for. */
export interface BackupKey { name: string; account: string }

/** In a declared path, the segment that stands for each of the contributor's keys in the config. */
export const KEY_SEGMENT = "{key}";

/**
 * How a contributor's data is in a backup. `excluded`: never, on purpose (`why`); a restored Household does without it.
 * `files`: the files its `paths` name in its folder, each a plain file, archived and restored as they are.
 */
export type BackupData =
  | { readonly kind: "excluded"; /** What people call one of them, in messages. */ readonly label: string; readonly why: string }
  | {
    readonly kind: "files";
    /** What people call one of them, in messages. */
    readonly label: string;
    /** Its data's layout, from 1: an archive's newer one is set aside (parked), never restored into its folder. */
    readonly version: number;
    /** Files relative to its folder: plain segments, `{key}` for each of its keys (`KEY_SEGMENT`). */
    readonly paths: readonly string[];
    /** Formats 3 and 4 of the archive kept its files at `<folder>/` in the archive's root. */
    readonly legacy?: true;
    /** Whether `content`, the file at `path` (of `key` when its path has one), is one a backup may carry. */
    accept?(path: string, content: string, key?: BackupKey): boolean;
  };

/** The data a backup carries files of. */
export type BackupFiles = Extract<BackupData, { kind: "files" }>;

const SEGMENT = /^[\w@+-][\w .@+-]{0,127}$/;
const MAX_SEGMENTS = 16;

/**
 * Whether `path` is one a backup may name: relative, `/`-separated, each segment printable plain characters (no `.` or
 * `..`, no control character, nothing a terminal or the file system reads as more), at most 16 deep.
 */
export function validRelative(path: string): boolean {
  const segments = path.split("/");
  return segments.length <= MAX_SEGMENTS && segments.every((segment) => SEGMENT.test(segment) && !/^\.+$/.test(segment) && segment.trimEnd() === segment);
}

/**
 * One file of a contributor's: where it is in its folder, the key it is of when its path has one, and what a restore
 * sets aside when something is in its way (`aside`): its path up to its key's segment (the key's own folder), or the
 * file itself for a path without one.
 */
export interface DataFile { path: string; key?: BackupKey; aside: string }

/** The files `data` names for `keys` (its keys in the config): one per path without `{key}`, one per key with it. */
export function expandPaths(data: Pick<BackupFiles, "paths">, keys: readonly BackupKey[]): DataFile[] {
  return data.paths.flatMap((path) => {
    const segments = path.split("/");
    const at = segments.indexOf(KEY_SEGMENT);
    if (at < 0) return [{ path, aside: path }];
    return keys.map((key) => {
      const named = segments.map((segment) => (segment === KEY_SEGMENT ? key.name : segment));
      return { path: named.join("/"), key, aside: named.slice(0, at + 1).join("/") };
    });
  });
}

/** The file `path` as `data` declares it for `keys`, with its key; undefined when it declares no such file. */
export function declaredFile(data: Pick<BackupFiles, "paths">, path: string, keys: readonly BackupKey[]): DataFile | undefined {
  if (!validRelative(path)) return undefined;
  return expandPaths(data, keys).find((file) => file.path === path);
}

/**
 * The key name file `path` stands in for by `data`'s declared paths (the segment at a path's `{key}`), whatever keys the
 * config has; undefined when no declared path with `{key}` matches it.
 */
export function keyOfPath(data: Pick<BackupFiles, "paths">, path: string): string | undefined {
  const segments = path.split("/");
  for (const declared of data.paths) {
    const pattern = declared.split("/");
    const at = pattern.indexOf(KEY_SEGMENT);
    if (at >= 0 && pattern.length === segments.length && pattern.every((segment, index) => index === at || segment === segments[index])) return segments[at];
  }
  return undefined;
}

/**
 * A name from an archive (or a folder of the owner's) as a line shows it: as it is when it is plain, else quoted with
 * every control or non-ASCII character escaped, so nothing in it steers a terminal or hides what it is.
 */
export function shownName(name: string): string {
  if (/^[\w .@+/-]*$/.test(name)) return name;
  return JSON.stringify(name).replace(/[\u007f-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
