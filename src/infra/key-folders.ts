import { basename, dirname, join } from "node:path";
import { HouseholdError } from "../core/errors";
import { assertName } from "../core/names";
import { removePlainEntry } from "./plain-folder";

/*
 * A credential source keeps one folder per key in its own folder beside the config (`CredentialSource.folder`, or a
 * bundled plugin's `data.folders` with `data.perKey`). What Household deletes of it without the source (a key removed
 * while no daemon runs, or while its plugin is off) goes by the same rules as `ctx.files` (infra/plain-folder.ts): the
 * key's name checked before it becomes a path, nothing followed through a link, names matched exactly.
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
  try {
    await removePlainEntry(root, [key], `${root}/${key}`);
  } catch (error) {
    if (error instanceof HouseholdError) throw new HouseholdError(`${root} is not a plain folder: key '${key}'s sign-in was left there; remove it by hand`);
    throw error;
  }
}
