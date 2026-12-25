import { lstat, rm, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { HouseholdError } from "../core/errors";
import { assertName } from "../core/names";

/*
 * A credential source keeps one folder per key in its own folder beside the config (`CredentialSource.folder`). What
 * Household deletes of it without the source (a key removed while no daemon runs) goes by the same rules as the
 * source's own removal: the key's name checked before it becomes a path, nothing followed through a link.
 */

/**
 * Deletes key `key`'s folder in source folder `root` (`<root>/<key>/`), tokens and all. The name is checked first, so it
 * can only ever be a folder right in `root`; a link in its place goes, never what it points to; a `root` that is not a
 * plain folder is refused, never followed. Nothing there: nothing to do.
 */
export async function removeKeyFolder(root: string, key: string): Promise<void> {
  assertName("key", key); // before a name can become a path: no `..`, no `/`
  const folder = join(root, key);
  if (dirname(folder) !== root || basename(folder) !== key) throw new HouseholdError(`invalid key name '${key}'`);
  const top = await present(root);
  if (!top) return;
  if (!top.isDirectory()) throw new HouseholdError(`${root} is not a plain folder: key '${key}'s sign-in was left there; remove it by hand`);
  const entry = await present(folder);
  if (!entry) return;
  if (entry.isDirectory()) await rm(folder, { recursive: true, force: true }); // links inside go as links
  else await unlink(folder);
}

async function present(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
