import { z } from "zod";
import { pluginSection } from "../core/plugin-manifest";
import type { KeyValueStore } from "../infra/sqlite-store";
import type { PluginRecord } from "../infra/plugin-store";

/*
 * A bundled plugin whose id an older Household left to local plugins (`BundledPlugin.since`: Claude Code's
 * `claude-code`, bundled since v0.24.0). What household.yaml's `plugins.<id>` says from before belongs to such a local
 * plugin, not to Household's own: an `enabled: false` (one turned off, removed, or never added in place of Household's
 * own), and its `settings`. Household never silently turns the bundled one on: it keeps it off and says why, with the
 * way out, until the owner turns it on or off themselves; and it keeps the old settings as they are (an older Household
 * reads them again after a rollback) without reading them for its own plugin.
 *
 * Noted when a bundled plugin is seen for the first time, or when a local record of its id appears that was not seen
 * before (a downgrade that added one, then an upgrade). Each note is reconciled with the section at every read: a
 * section no longer off, or with no settings, drops that part. Both records are validated as they are read: a record
 * that doesn't fit is treated as one that notes nothing new, never as a reason not to start.
 */

/** The bundled plugins' ids this Household has started with, and the local records of each id it has seen (`addedAt`). */
export const BUNDLED_SEEN_KEY = "plugins.bundled-seen.v1";
/** What is noted of each bundled plugin's section from before it shipped, until it no longer holds. */
export const INHERITED_KEY = "plugins.inherited.v1";

/** What the records tell of a local plugin of the id: installed (not in place of the built-in one), removed, or nothing. */
export type InheritedLocal = "installed" | "removed" | "unknown";

const seenSchema = z.strictObject({ ids: z.array(z.string().max(64)).max(256), locals: z.record(z.string().max(64), z.array(z.number()).max(256)) });
type Seen = z.infer<typeof seenSchema>;
const noteSchema = z.strictObject({ local: z.enum(["installed", "removed", "unknown"]), off: z.literal(true).optional(), settings: z.literal(true).optional() });
const notesSchema = z.record(z.string().max(64), noteSchema);
type Notes = z.infer<typeof notesSchema>;

/** A record read as `schema` says, or undefined when it is missing, unreadable or of another shape. */
function read<T>(kv: KeyValueStore, key: string, schema: z.ZodType<T>): T | undefined {
  try {
    const text = kv.get(key);
    if (text === undefined) return undefined;
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}

const raw = (sections: Readonly<Record<string, unknown>> | undefined, id: string): unknown => (sections && Object.hasOwn(sections, id) ? sections[id] : undefined);
/** Whether the section says `enabled: false` (an unreadable one is the host's to say). */
const sectionOff = (section: unknown): boolean => { try { return pluginSection(section).enabled === false; } catch { return false; } };
/** Whether the section holds settings (as a plugin's section holds them: an object with at least one). */
const sectionSettings = (section: unknown): boolean => {
  const settings = section && typeof section === "object" ? (section as { settings?: unknown }).settings : undefined;
  return !!settings && typeof settings === "object" && Object.keys(settings).length > 0;
};

/** What a bundled plugin's view and the host take of a note: why it is off (or what of its section isn't read), and whether to read its settings. */
export interface InheritedNow { words?: string; ignoreSettings: boolean }

export class InheritedSections {
  constructor(private readonly kv: KeyValueStore) {}

  /**
   * At a start, before the plugins' own: each bundled plugin with a `since`, seen for the first time or with a local
   * record of its id not seen before, whose section says it off or holds settings, is noted (with what the records
   * tell); then every bundled id and local record is seen. A Household from before these records (an upgrade) sees
   * them all for the first time; only a plugin new since then has a section an older one wrote for a local plugin.
   * A seen record that can't be read notes nothing new (and is written again). Never throws.
   */
  note(bundled: readonly { id: string; since?: string }[], sections: Readonly<Record<string, unknown>> | undefined, records: { installed: readonly PluginRecord[]; removed: readonly PluginRecord[] }): void {
    try {
      const stored = read(this.kv, BUNDLED_SEEN_KEY, seenSchema);
      const unreadable = stored === undefined && this.kv.get(BUNDLED_SEEN_KEY) !== undefined;
      const localsOf = (id: string) => [...records.installed, ...records.removed].filter((record) => record.id === id && !record.override);
      // Unreadable: as if everything here now had been seen (no note is made from a record we can't read).
      const seen: Seen = stored ?? { ids: unreadable ? bundled.map((plugin) => plugin.id) : [], locals: unreadable ? Object.fromEntries(bundled.map((plugin) => [plugin.id, localsOf(plugin.id).map((record) => record.addedAt)])) : {} };
      const notes = read(this.kv, INHERITED_KEY, notesSchema) ?? {};
      let changed = false;
      for (const plugin of bundled) {
        if (plugin.since === undefined) continue;
        const locals = localsOf(plugin.id);
        const known = new Set(seen.locals[plugin.id] ?? []);
        const fresh = !seen.ids.includes(plugin.id) || locals.some((record) => !known.has(record.addedAt));
        const section = raw(sections, plugin.id);
        if (!fresh || !(sectionOff(section) || sectionSettings(section))) continue;
        const local: InheritedLocal = locals.some((record) => record.removedAt === undefined) ? "installed" : locals.length ? "removed" : "unknown";
        notes[plugin.id] = { local, ...(sectionOff(section) ? { off: true as const } : {}), ...(sectionSettings(section) ? { settings: true as const } : {}) };
        changed = true;
      }
      if (changed) this.kv.set(INHERITED_KEY, JSON.stringify(notes));
      const next: Seen = { ids: [...new Set([...seen.ids, ...bundled.map((plugin) => plugin.id)])].sort(), locals: { ...seen.locals, ...Object.fromEntries(bundled.filter((plugin) => plugin.since !== undefined).map((plugin) => [plugin.id, [...new Set([...(seen.locals[plugin.id] ?? []), ...localsOf(plugin.id).map((record) => record.addedAt)])]])) } };
      if (unreadable || JSON.stringify(next) !== JSON.stringify(stored)) this.kv.set(BUNDLED_SEEN_KEY, JSON.stringify(next));
    } catch { /* the records can't be read or written: nothing noted */ }
  }

  /** The owner turned plugin `id` on or off themselves: its section's `enabled` is theirs now (its old settings stay noted). */
  settle(id: string): void {
    this.update(id, (note) => { const { off: _off, ...rest } = note; return rest; });
  }

  /**
   * What is noted of bundled plugin `id` (`label`) now, reconciled with its section (`sections`): a part the section no
   * longer holds (no longer off, no settings) is dropped for good. Never throws.
   */
  of(id: string, label: string, sections: Readonly<Record<string, unknown>> | undefined): InheritedNow {
    const notes = read(this.kv, INHERITED_KEY, notesSchema);
    const note = notes?.[id];
    if (!note) return { ignoreSettings: false };
    const section = raw(sections, id);
    const off = !!note.off && sectionOff(section), settings = !!note.settings && sectionSettings(section);
    if (off !== !!note.off || settings !== !!note.settings) this.update(id, () => ({ local: note.local, ...(off ? { off: true as const } : {}), ...(settings ? { settings: true as const } : {}) }));
    const words = [
      ...(off ? [offWords(id, label, note.local)] : []),
      ...(settings ? [`the settings under plugins.${id} in household.yaml are ${note.local === "unknown" ? "from before Household shipped its own" : "the old local plugin's"}: kept as they are, and not read for Household's own`] : []),
    ];
    return { ...(words.length ? { words: words.join("; ") } : {}), ignoreSettings: settings };
  }

  private update(id: string, change: (note: Notes[string]) => Notes[string]): void {
    try {
      const notes = read(this.kv, INHERITED_KEY, notesSchema) ?? {};
      const note = notes[id];
      if (!note) return;
      const next = change(note);
      if (next.off || next.settings) notes[id] = next;
      else delete notes[id];
      this.kv.set(INHERITED_KEY, JSON.stringify(notes));
    } catch { /* kept as it was: reconciled again at the next read */ }
  }
}

/** Why it is off, with the way out; neutral where the records tell nothing of a local plugin of its id. */
function offWords(id: string, label: string, local: InheritedLocal): string {
  if (local === "installed") return `off because household.yaml's plugins.${id}.enabled: false is a local plugin's of the same id, still installed but not replacing Household's own ${label}; anything that runs on it waits. Remove the local copy first (\`house plugin remove ${id}\`), then turn it on (\`house plugin enable ${id}\`, or Settings → Plugins); or keep it off with \`house plugin disable ${id}\``;
  const from = local === "removed" ? `left from a local plugin of the same id an older Household ran, since removed` : `from before Household shipped its own ${label}, when the id could be a local plugin's`;
  return `off because household.yaml's plugins.${id}.enabled: false is ${from}; anything that runs on it waits. Turn it on with \`house plugin enable ${id}\` (Settings → Plugins), or keep it off with \`house plugin disable ${id}\``;
}
