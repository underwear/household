import type { Contributions, Described, PluginContext } from "../../plugin-api/index.ts";
import { FIELDS } from "./fields.ts";
import { githubAppSource } from "./source.ts";
import { migrations as accountMigrations } from "./store.ts";

/*
 * The GitHub App, a bundled plugin (p4-design.md §5.3, D-77), off by default: a credential source whose values are
 * installation tokens of a GitHub App the owner made, for the workspace secrets that name one of its accounts
 * (Secrets → Add from GitHub App, `house secret add <workspace> <name> --from github-app`). The bots hold only the
 * secret's placeholder; Household's gateway puts the token in on the way to GitHub's hosts. A personal token saved as a
 * secret has nothing to do with this plugin, and works the same whether it is on, off, not working or removed.
 */

export const migrations = accountMigrations;

export function describe(): Described {
  return {
    credentialSources: [{
      id: "github-app",
      label: "GitHub App",
      target: "secret",
      connect: [{ kind: "form", label: "Add an installation of your GitHub App", fields: FIELDS }],
      // What an installation's change takes: its narrowing (its key is changed by removing it and adding it again).
      updatable: ["repositories", "permissions"],
    }],
  };
}

export function activate(ctx: PluginContext): Contributions {
  return { credentialSources: [githubAppSource(ctx)] };
}
