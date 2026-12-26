import { existsSync } from "node:fs";
import { SqliteStore, type KeyValueStore } from "../infra/sqlite-store";
import type { PluginRecord } from "../infra/plugin-store";

/*
 * A bundled plugin whose id an older Household left to local plugins (`BundledPlugin.since`: Claude Code's
 * `claude-code`, bundled since v0.24.0; p6-design.md, "legacy section of a newly bundled id, SIMPLIFIED"). Its
 * `plugins.<id>` section in household.yaml may be such a local plugin's, never a choice about Household's own:
 *
 * - While a local plugin of its id is installed (not in place of the bundled one), or the records can't tell, the
 *   bundled plugin runs at its default (on), its section is never read, and every write to it is refused: the section is
 *   that copy's, which an older Household would read after a rollback. Status, doctor and the admin say so.
 * - Otherwise, at the first sight of the plugin (this marker lacks its id), a section there belonged to a removed local
 *   plugin: the daemon deletes it from household.yaml (said in the log and once in the plugin's view), forgets that id's
 *   crash history, then writes the marker. From then on the section is the owner's like any plugin's.
 *
 * A marker that can't be read counts as lacking the ids it can't vouch for, never stopping a start.
 */

/** The ids of the bundled plugins with a `since` this Household has started with (`{ ids: [...] }`). */
export const BUNDLED_SEEN_KEY = "plugins.bundled-seen.v1";

/** The ids the marker vouches for: those it lists as strings; none from a record it can't read. Never throws. */
export function seenIds(kv: KeyValueStore): Set<string> {
  try {
    const text = kv.get(BUNDLED_SEEN_KEY);
    const value: unknown = text === undefined ? undefined : JSON.parse(text);
    const ids = value && typeof value === "object" ? (value as { ids?: unknown }).ids : undefined;
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id.length <= 64) : []);
  } catch { return new Set(); }
}

/** Adds `id` to the marker (its other ids kept, as far as they can be read). */
export function markSeen(kv: KeyValueStore, id: string): void {
  kv.set(BUNDLED_SEEN_KEY, JSON.stringify({ ids: [...new Set([...seenIds(kv), id])].sort() }));
}

/** Whether a local plugin of `id` is installed, not in place of the bundled one; undefined when the records can't be read. */
export function localCopyOf(id: string, list: () => readonly PluginRecord[]): boolean | undefined {
  try { return list().some((record) => record.id === id && !record.override); } catch { return undefined; }
}

/** Why bundled plugin `id`'s section is not read and can't be written now (a local copy installed, or no telling); undefined when it can. */
export function legacyBlock(id: string, copy: boolean | undefined): string | undefined {
  if (copy === false) return undefined;
  return copy === undefined
    ? `Household can't read its local plugins' records now, so it can't tell whether a local plugin of this id from an older Household is still installed: its section in household.yaml is not read or written until it can (\`house doctor\` says why)`
    : `a local plugin of this id from an older Household is still installed: remove it first (\`house plugin remove ${id}\`); until then its section in household.yaml is that copy's, not read or written`;
}

/**
 * For a diagnostic with no daemon to ask (`house images`, `house doctor`): the bundled plugins with a `since` whose section
 * the daemon doesn't read now, or deletes at its next start (a local copy installed or no telling, or not yet seen): they
 * run at their default, as it decides. Records that can't be read count every one with a section.
 */
export function sectionIgnored(database: string, bundled: readonly { id: string; since?: string }[], sections: Readonly<Record<string, unknown>> | undefined): Set<string> {
  const candidates = bundled.filter((plugin) => plugin.since !== undefined && !!sections && Object.hasOwn(sections, plugin.id)).map((plugin) => plugin.id);
  if (!candidates.length || !existsSync(database)) return new Set(candidates);
  try {
    const store = new SqliteStore(database);
    try {
      const seen = seenIds(store);
      return new Set(candidates.filter((id) => !seen.has(id) || localCopyOf(id, () => store.plugins.list()) !== false));
    } finally { store.close(); }
  } catch { return new Set(candidates); }
}
