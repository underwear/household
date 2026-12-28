import { basename, dirname, join } from "node:path";
import { HouseholdError } from "../core/errors";
import { assertName } from "../core/names";
import { removePlainEntry } from "./plain-folder";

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
