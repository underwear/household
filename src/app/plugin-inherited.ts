import { pluginSection } from "../core/plugin-manifest";
import type { KeyValueStore } from "../infra/sqlite-store";
import type { PluginRecord } from "../infra/plugin-store";

/*
 * A bundled plugin whose id an older Household left to local plugins (Claude Code's `claude-code`, bundled since
 * v0.24.0): a `plugins.<id>.enabled: false` in household.yaml from before is a local plugin's choice (one turned off,
 * removed, or never added in place of Household's own), never the owner's about Household's own. Household doesn't
 * silently turn it on: it keeps it off, and says so, with the way out, until the owner turns it on or off themselves.
 */

/** The bundled plugins' ids this Household has started with (a JSON list). */
export const BUNDLED_SEEN_KEY = "plugins.bundled-seen.v1";
/** The bundled plugins found off by a section from before they shipped, waiting for the owner (`{ id: local }`). */
export const INHERITED_OFF_KEY = "plugins.inherited-off.v1";

/** What an older Household had of the id: a local plugin installed (not in place of the built-in one), removed, or nothing known. */
export type InheritedLocal = "installed" | "removed" | "unknown";

const readJson = <T>(kv: KeyValueStore, key: string, fallback: T): T => {
  try { const text = kv.get(key); return text === undefined ? fallback : JSON.parse(text) as T; } catch { return fallback; }
};

/** Whether the section says `enabled: false` (an unreadable one is the host's to say). */
const sectionOff = (sections: Readonly<Record<string, unknown>> | undefined, id: string): boolean => {
  if (!sections || !Object.hasOwn(sections, id)) return false;
  try { return pluginSection(sections[id]).enabled === false; } catch { return false; }
};

/**
 * At a start, before the plugins' own: each bundled plugin with a `since` seen for the first time whose section says it
 * off is noted as inherited (with what the records tell of a local plugin of its id); then every bundled id is seen.
 * A Household from before this record (an upgrade) sees them all for the first time; only a plugin new since then has
 * a section an older one wrote for a local plugin. Never throws: a record that can't be written leaves nothing noted.
 */
export function noteInheritedSections(kv: KeyValueStore, bundled: readonly { id: string; since?: string }[], sections: Readonly<Record<string, unknown>> | undefined, records: { installed: readonly PluginRecord[]; removed: readonly PluginRecord[] }): void {
  try {
    const seen = new Set(readJson<string[]>(kv, BUNDLED_SEEN_KEY, []));
    const inherited = readJson<Record<string, InheritedLocal>>(kv, INHERITED_OFF_KEY, {});
    let changed = false;
    for (const plugin of bundled) {
      if (seen.has(plugin.id) || plugin.since === undefined || !sectionOff(sections, plugin.id)) continue;
      inherited[plugin.id] = records.installed.some((record) => record.id === plugin.id && !record.override) ? "installed" : records.removed.some((record) => record.id === plugin.id) ? "removed" : "unknown";
      changed = true;
    }
    if (changed) kv.set(INHERITED_OFF_KEY, JSON.stringify(inherited));
    const all = [...new Set([...seen, ...bundled.map((plugin) => plugin.id)])].sort();
    if (all.length !== seen.size) kv.set(BUNDLED_SEEN_KEY, JSON.stringify(all));
  } catch { /* the records can't be read or written: nothing noted */ }
}

/** The owner turned plugin `id` on or off themselves: what an older Household left of it is decided. */
export function settleInherited(kv: KeyValueStore, id: string): void {
  try {
    const inherited = readJson<Record<string, InheritedLocal>>(kv, INHERITED_OFF_KEY, {});
    if (!Object.hasOwn(inherited, id)) return;
    delete inherited[id];
    kv.set(INHERITED_OFF_KEY, JSON.stringify(inherited));
  } catch { /* kept noted: said again until it can be written */ }
}

/**
 * Words for bundled plugin `id` (`label`) kept off by a section from before it shipped, while the section still says
 * off; undefined otherwise.
 */
export function inheritedWords(kv: KeyValueStore, id: string, label: string, sections: Readonly<Record<string, unknown>> | undefined): string | undefined {
  const inherited = readJson<Record<string, InheritedLocal>>(kv, INHERITED_OFF_KEY, {});
  if (!Object.hasOwn(inherited, id) || !sectionOff(sections, id)) return undefined;
  const local = inherited[id] === "installed" ? "a local plugin of the same id an older Household ran, which is still installed but does not replace Household's own"
    : inherited[id] === "removed" ? "a local plugin of the same id an older Household ran, since removed"
      : "an older Household, when this id was a local plugin's";
  return `off because household.yaml's plugins.${id}.enabled: false is left from ${local}, not a choice about Household's own ${label}; anything that runs on it waits. Turn it on with \`house plugin enable ${id}\` (Settings → Plugins), or keep it off with \`house plugin disable ${id}\``;
}
