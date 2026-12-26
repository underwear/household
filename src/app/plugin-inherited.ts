import { z } from "zod";
import type { KeyValueStore } from "../infra/sqlite-store";
import type { PluginRecord } from "../infra/plugin-store";

/*
 * A bundled plugin whose id an older Household left to local plugins (`BundledPlugin.since`: Claude Code's
 * `claude-code`, bundled since v0.24.0). What household.yaml's `plugins.<id>` held then was such a local plugin's,
 * never a choice about Household's own (Claude Code ran as core's then, whatever that section said). So that section
 * no longer applies: the bundled plugin runs as its manifest's default says (on), as before; the section is left in the
 * file exactly as it was, settings included, for an older Household after a rollback; and a neutral notice says so in
 * status, doctor and the admin, with how to turn the plugin off.
 *
 * Noted when a bundled plugin is seen for the first time, or when a local record of its id appears that was not seen
 * before (a downgrade that added one, then an upgrade). The note holds what the section said then (its `enabled`, its
 * settings): the section is the owner's again, and read, once it says otherwise (an edit), or once the owner turns the
 * plugin on or off themselves (settled; its old settings stay unread until they change). Both records are validated as
 * they are read: one that doesn't fit notes nothing new, never stopping a start.
 */

/** The bundled plugins' ids this Household has started with, and the local records of each id it has seen (`addedAt`). */
export const BUNDLED_SEEN_KEY = "plugins.bundled-seen.v1";
/** What is noted of each bundled plugin's section from before it shipped, until it no longer holds. */
export const INHERITED_KEY = "plugins.inherited.v1";

/** What the records tell of a local plugin of the id: installed (not in place of the built-in one), removed, or nothing. */
export type InheritedLocal = "installed" | "removed" | "unknown";

const seenSchema = z.strictObject({ ids: z.array(z.string().max(64)).max(256), locals: z.record(z.string().max(64), z.array(z.number()).max(256)) });
type Seen = z.infer<typeof seenSchema>;
/**
 * `enabledFrom`: the section's `enabled` as noted (`"none"`: it had none), present while it is not read; `settingsFrom`:
 * its settings as noted (JSON), present while they are not read.
 */
const noteSchema = z.strictObject({ local: z.enum(["installed", "removed", "unknown"]), enabledFrom: z.enum(["true", "false", "none"]).optional(), settingsFrom: z.string().max(65_536).optional() });
const notesSchema = z.record(z.string().max(64), noteSchema);
type Note = z.infer<typeof noteSchema>;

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
const field = (section: unknown, key: string): unknown => (section && typeof section === "object" ? (section as Record<string, unknown>)[key] : undefined);
/** A section's `enabled` as a note holds it. */
const enabledOf = (section: unknown): "true" | "false" | "none" => { const value = field(section, "enabled"); return value === true ? "true" : value === false ? "false" : "none"; };
/** A section's settings as a note holds them (none: it has none). */
const settingsOf = (section: unknown): string | undefined => {
  const settings = field(section, "settings");
  if (!settings || typeof settings !== "object" || Object.keys(settings).length === 0) return undefined;
  try { return JSON.stringify(settings); } catch { return undefined; }
};

/** What a bundled plugin's view and the host take of a note: a notice, and which parts of its section not to read. */
export interface InheritedNow { words?: string; ignoreEnabled: boolean; ignoreSettings: boolean }
const NOTHING: InheritedNow = { ignoreEnabled: false, ignoreSettings: false };

export class InheritedSections {
  constructor(private readonly kv: KeyValueStore) {}

  /**
   * At a start, before the plugins' own: each bundled plugin with a `since`, seen for the first time or with a local
   * record of its id not seen before, that has a section (its `enabled` or settings) is noted (with what the records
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
        const settingsFrom = settingsOf(section);
        if (!fresh || (enabledOf(section) === "none" && settingsFrom === undefined)) continue;
        const local: InheritedLocal = locals.some((record) => record.removedAt === undefined) ? "installed" : locals.length ? "removed" : "unknown";
        notes[plugin.id] = { local, enabledFrom: enabledOf(section), ...(settingsFrom === undefined ? {} : { settingsFrom }) };
        changed = true;
      }
      if (changed) this.kv.set(INHERITED_KEY, JSON.stringify(notes));
      const next: Seen = { ids: [...new Set([...seen.ids, ...bundled.map((plugin) => plugin.id)])].sort(), locals: { ...seen.locals, ...Object.fromEntries(bundled.filter((plugin) => plugin.since !== undefined).map((plugin) => [plugin.id, [...new Set([...(seen.locals[plugin.id] ?? []), ...localsOf(plugin.id).map((record) => record.addedAt)])]])) } };
      if (unreadable || JSON.stringify(next) !== JSON.stringify(stored)) this.kv.set(BUNDLED_SEEN_KEY, JSON.stringify(next));
    } catch { /* the records can't be read or written: nothing noted */ }
  }

  /** The owner turned plugin `id` on or off themselves: its section's `enabled` is theirs now (old settings stay unread). */
  settle(id: string): void {
    this.update(id, (note) => { const { enabledFrom: _was, ...rest } = note; return rest; });
  }

  /**
   * What is noted of bundled plugin `id` (`label`) now, reconciled with its section (`sections`): a part the section no
   * longer holds as it did (an `enabled` or settings changed since) is the owner's again, and dropped for good. Never
   * throws.
   */
  of(id: string, label: string, sections: Readonly<Record<string, unknown>> | undefined): InheritedNow {
    const note = read(this.kv, INHERITED_KEY, notesSchema)?.[id];
    if (!note) return NOTHING;
    const section = raw(sections, id);
    const ignoreEnabled = note.enabledFrom !== undefined && enabledOf(section) === note.enabledFrom;
    const ignoreSettings = note.settingsFrom !== undefined && settingsOf(section) === note.settingsFrom;
    if (ignoreEnabled !== (note.enabledFrom !== undefined) || ignoreSettings !== (note.settingsFrom !== undefined)) {
      this.update(id, () => ({ local: note.local, ...(ignoreEnabled ? { enabledFrom: note.enabledFrom } : {}), ...(ignoreSettings ? { settingsFrom: note.settingsFrom } : {}) }));
    }
    if (!ignoreEnabled && !ignoreSettings) return NOTHING;
    return { words: noticeWords(id, label, note.local, ignoreEnabled), ignoreEnabled, ignoreSettings };
  }

  private update(id: string, change: (note: Note) => Note): void {
    try {
      const notes = read(this.kv, INHERITED_KEY, notesSchema) ?? {};
      const note = notes[id];
      if (!note) return;
      const next = change(note);
      if (next.enabledFrom !== undefined || next.settingsFrom !== undefined) notes[id] = next;
      else delete notes[id];
      this.kv.set(INHERITED_KEY, JSON.stringify(notes));
    } catch { /* kept as it was: reconciled again at the next read */ }
  }
}

/** The neutral notice: what of the section no longer applies, that it is kept as it was, and how to turn the plugin off. */
function noticeWords(id: string, label: string, local: InheritedLocal, enabled: boolean): string {
  const what = enabled ? `household.yaml's plugins.${id} section` : `the settings under plugins.${id} in household.yaml`;
  const whose = local === "unknown" ? `from before Household shipped its own ${label}` : `a local plugin's of the same id that an older Household ran${local === "removed" ? " (since removed)" : ""}`;
  const off = enabled ? `; ${label} runs as Household's own. Turn it off with \`house plugin disable ${id}\` (Settings → Plugins)` : "";
  const copy = local === "installed" ? `. That local copy is still installed: to turn ${label} on again once it is off, remove the copy first (\`house plugin remove ${id}\`)` : "";
  return enabled ? `${what} is ${whose}: it no longer applies, and is kept as it is for an older Household${off}${copy}` : `${what} are ${whose}: they no longer apply, and are kept as they are for an older Household${copy}`;
}
