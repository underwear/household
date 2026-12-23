import { realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { HouseholdError } from "../core/errors";
import { entryProblem } from "../core/plugin-manifest";
import { digestPluginFolder, PluginFolderError, scanPluginFolder } from "../infra/plugin-sources";

/*
 * The one computed `import()` of production code (AGENTS.md, Layers; scripts/check-repo-rules.ts PLUGIN_LOADER): it
 * loads a local plugin's daemon entry from its copy in the state dir, and only after that copy's digest is the one the
 * owner approved and its every file passed the import scan (infra/plugin-sources.ts). Nothing else imports a local
 * plugin, and nothing loads one from anywhere but `<stateDir>/plugins/<id>/`.
 */

/** What a local plugin is loaded by: its folder (in the state dir), its approved digest and its daemon entry. */
export interface LocalLoad {
  folder: string;
  digest: string;
  entry: string;
}

/** Loads a local plugin's daemon entry, once its copy is checked again; throws a `HouseholdError` saying why it is not. */
export async function loadLocalPlugin({ folder, digest, entry }: LocalLoad): Promise<unknown> {
  if (digestPluginFolder(folder) !== digest) throw new HouseholdError("changed since added: run `house plugin add` again");
  const problems = scanPluginFolder(folder);
  if (problems.length) throw new PluginFolderError(problems);
  const problem = entryProblem(entry);
  if (problem) throw new HouseholdError(problem);
  const root = realpathSync(folder);
  const file = realpathSync(join(root, entry));
  if (!file.startsWith(root + sep)) throw new HouseholdError("entry.daemon must stay inside the plugin's folder");
  return import(pathToFileURL(file).href);
}
