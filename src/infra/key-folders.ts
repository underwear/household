import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { HouseholdError } from "../core/errors";
import { assertName } from "../core/names";
import { readPlainFile, removePlainEntry, writePlainFile } from "./plain-folder";

/*
 * A credential source keeps one folder per key in its own folder beside the config (`CredentialSource.folder`). Every
 * deletion of one, the sources' own `forget` (given this as `CredentialSourceDeps.removeKey`) and core's (a key removed
 * with Household stopped), goes by the rules of infra/plain-folder.ts: the key's name checked before it becomes a path,
 * nothing followed through a link (not even at the source's folder), names matched exactly.
 */

/**
 * Deletes key `key`'s folder in source folder `root` (`<root>/<key>/`), tokens and all: `removed`, or `absent` when
 * nothing of it is there. The name is checked first, so it can only ever be a folder right in `root`; a link in its
 * place goes, never what it points to. Refused, with words, and nothing deleted through it: a `root` that is not a plain
 * folder, and a `root` or key folder named in another case (resolved by hand, never taken as gone).
 */
export async function removeKeyFolder(root: string, key: string): Promise<"removed" | "absent"> {
  assertName("key", key); // before a name can become a path: no `..`, no `/`
  const folder = join(root, key);
  if (dirname(folder) !== root || basename(folder) !== key) throw new HouseholdError(`invalid key name '${key}'`);
  try {
    return await removePlainEntry(root, [key], folder);
  } catch (error) {
    if (error instanceof HouseholdError) throw new HouseholdError(`key '${key}'s sign-in in ${root} was left there: ${error.message}`);
    throw error;
  }
}

/** Key `key`'s folder in `root`, as a path inside it: the name checked before it becomes one. */
function keyInside(root: string, key: string, file: string): string[] {
  assertName("key", key);
  if (!/^[a-z][a-z0-9.-]{0,62}$/.test(file)) throw new HouseholdError(`invalid file name '${file}'`);
  const folder = join(root, key);
  if (dirname(folder) !== root || basename(folder) !== key) throw new HouseholdError(`invalid key name '${key}'`);
  return [key, file];
}

/**
 * File `file` of key `key`'s folder in source folder `root`, read by the rules of infra/plain-folder.ts: the source's
 * folder and the key's plain folders named exactly, the file a plain one with a single name, at most `max` bytes, opened
 * without following a link. Undefined when nothing is there; refused (words naming no content) otherwise.
 */
export async function readKeyFile(root: string, key: string, file: string, max: number): Promise<string | undefined> {
  // Strict UTF-8: a byte that isn't is refused, never repaired into what would be sent (a BOM is kept, for the caller).
  return readPlainFile(root, keyInside(root, key, file), max, `key '${key}'s ${file}`, {}, { strict: true });
}

/** File `file` of key `key`'s folder written whole or not at all (temp, 0600, synced, renamed, the folder synced). */
export async function writeKeyFile(root: string, key: string, file: string, text: string): Promise<void> {
  await writePlainFile(root, keyInside(root, key, file), text, `key '${key}'s ${file}`);
}

/**
 * `readKeyFile`, at once (the key list is built in one go): the same rules (the source's folder and the key's plain,
 * named exactly; the file plain, one name, at most `max` bytes, opened without following a link and still the one
 * looked at; strict UTF-8). Undefined when nothing usable is there: a listing never throws for one key's file.
 */
export function readKeyFileSync(root: string, key: string, file: string, max: number): string | undefined {
  try {
    const inside = keyInside(root, key, file);
    let at = root;
    for (const [index, name] of [basename(root), ...inside].entries()) {
      if (index > 0) at = join(at, name);
      const info = lstatSync(at, { throwIfNoEntry: false });
      if (!info || !readdirSync(dirname(at)).includes(name)) return undefined;
      const last = index === inside.length;
      if (last ? !info.isFile() || info.nlink !== 1 || info.size > max : !info.isDirectory()) return undefined;
    }
    const looked = lstatSync(at);
    const handle = openSync(at, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(handle);
      if (opened.dev !== looked.dev || opened.ino !== looked.ino || !opened.isFile() || opened.nlink !== 1 || opened.size > max) return undefined;
      const buffer = Buffer.alloc(max + 1);
      let length = 0;
      for (let got = readSync(handle, buffer, 0, buffer.length, 0); got > 0; got = readSync(handle, buffer, length, buffer.length - length, length)) {
        length += got;
        if (length > max) return undefined;
      }
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length));
    } finally { closeSync(handle); }
  } catch { return undefined; }
}

/** File `file` of key `key`'s folder removed alone (a link as a link), the folder synced; its siblings and folder stay. */
export async function removeKeyFile(root: string, key: string, file: string): Promise<"removed" | "absent"> {
  return removePlainEntry(root, keyInside(root, key, file), `key '${key}'s ${file}`);
}
