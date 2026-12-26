import { installedLocalCopy } from "../infra/plugin-store";
import type { PluginManifest } from "../core/plugin-manifest";
import type { BundledPlugin } from "./plugins";

/*
 * A bundled plugin whose id an older Household left to local plugins (`BundledPlugin.since`: Claude Code's
 * `claude-code`, bundled since v0.25.0; p6-design.md, "legacy section, FINAL"). It is an ordinary bundled plugin, its
 * `plugins.<id>` section read as its own, except while a local plugin of its id from an older Household is still
 * installed (a record not added in place of it), or the records can't be read: then it is not started (the copy isn't
 * either: discovery skips it), every write to its section is refused with the same words (removing the copy is the way
 * out), and nothing is written or cleared. The daemon (`PluginHost.legacyBlocked`), the offline CLI, `house doctor` and
 * `house images` (`legacyBlocks`, read-only) decide alike.
 */

/**
 * Why Household's own `label` (bundled plugin `id`, with a `since`) can't start; undefined when it can. `copy`: whether a
 * local plugin of `id` not added in place of it is installed; undefined when the records can't be read.
 */
export function legacyBlock(id: string, label: string, copy: boolean | undefined): string | undefined {
  if (copy === false) return undefined;
  return copy === undefined
    ? `Household's own ${label} can't start while Household can't read its local plugins' records to tell whether a local plugin named ${id} from an older Household is installed: make its database readable again (Household's log says what failed), then, if such a plugin is installed, remove it (\`house plugin remove ${id}\`)`
    : `Household's own ${label} can't start while a local plugin named ${id} from an older Household is installed: remove it (\`house plugin remove ${id}\`)`;
}

/**
 * For what has no daemon to ask (the CLI, `house doctor`, `house images`): each bundled plugin with a `since` that can't
 * start now, with why (`legacyBlock`). Reads `database` read-only and never migrates it: none there, nothing installed.
 */
export function legacyBlocks(database: string, bundled: readonly BundledPlugin[], manifestOf: (plugin: BundledPlugin) => PluginManifest | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const plugin of bundled) {
    const manifest = plugin.since === undefined ? undefined : manifestOf(plugin);
    if (!manifest) continue;
    const words = legacyBlock(manifest.id, manifest.label, installedLocalCopy(database, manifest.id));
    if (words) out.set(manifest.id, words);
  }
  return out;
}
