import { createHash } from "node:crypto";
import { z } from "zod";
import { existsSync } from "node:fs";
import { SqliteStore, type KeyValueStore } from "../infra/sqlite-store";
import type { PluginRecord } from "../infra/plugin-store";

/*
 * A bundled plugin whose id an older Household left to local plugins (`BundledPlugin.since`: Claude Code's
 * `claude-code`, bundled since v0.24.0). A `plugins.<id>` section that was in household.yaml before this Household first
 * ran its own was never about it (Claude Code ran as core's whatever it said), so it doesn't apply: the bundled plugin
 * runs as its manifest's default says (on), as before; the section is left in the file exactly as it was, settings
 * included, for an older Household after a rollback, and nothing of this Household reads, returns or erases those
 * values; a neutral notice says so in status, doctor and the admin, with how to turn the plugin off.
 *
 * Fail closed, share nothing with the old plugin. A note holds digests of what the section held then (its `enabled`, each
 * of its settings, or its settings whole when they are no map), never the values: bounded and stable whatever their size
 * or shape. A part the section no longer holds as it did (an edit) is the owner's again; the owner's own on or off
 * (online, or `house plugin disable` with Household stopped, which records it here) makes its `enabled` theirs. Noted at
 * the first sight of the plugin, or of a local record of its id not seen before (a downgrade that added one, then an
 * upgrade). Both records are validated as they are read: one that doesn't fit notes nothing new, never stopping a start.
 */

/** The bundled plugins' ids this Household has started with (or its owner chose for), and the local records of each id seen (`addedAt`). */
export const BUNDLED_SEEN_KEY = "plugins.bundled-seen.v1";
/** What is noted of each bundled plugin's section from before it first ran here, until it no longer holds. */
export const INHERITED_KEY = "plugins.inherited.v1";

const ID = z.string().max(64);
const DIGEST = z.string().regex(/^[0-9a-f]{64}$/);
const seenSchema = z.strictObject({ ids: z.array(ID).max(256), locals: z.record(ID, z.array(z.number()).max(256)) });
type Seen = z.infer<typeof seenSchema>;
/**
 * `enabled`: the digest of its `enabled` as noted (`"none"`: it had none), present while it is not read. `settings`: the
 * digest of each setting as noted, by name, present while that one is not read; `settingsWhole`: their digest when they
 * were no map, present while they are not read.
 */
const noteSchema = z.strictObject({ enabled: z.union([DIGEST, z.literal("none")]).optional(), settings: z.record(z.string().max(200), DIGEST).optional(), settingsWhole: DIGEST.optional() });
const notesSchema = z.record(ID, noteSchema);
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

/** A value's digest: of its JSON (keys sorted, so the same map is the same digest), bounded whatever its size or shape. */
function digest(value: unknown): string {
  const canonical = (each: unknown): unknown => (Array.isArray(each) ? each.map(canonical) : each && typeof each === "object" ? Object.fromEntries(Object.keys(each).sort().map((key) => [key, canonical((each as Record<string, unknown>)[key])])) : each);
  let text: string;
  try { text = JSON.stringify(canonical(value)) ?? "undefined"; } catch { text = String(value); }
  return createHash("sha256").update(text).digest("hex");
}

const raw = (sections: Readonly<Record<string, unknown>> | undefined, id: string): unknown => (sections && Object.hasOwn(sections, id) ? sections[id] : undefined);
const isMap = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const has = (section: unknown, key: string) => isMap(section) && Object.hasOwn(section, key);

/** What the host reads instead, and what it says: the section without the parts that don't apply, and the notice. */
export interface InheritedNow {
  words?: string;
  /** Its `enabled` is not read: the plugin runs as its default says. */
  ignoreEnabled: boolean;
  /** Its settings not read: `"whole"`, or these names (none: every setting is read). */
  ignoreSettings: "whole" | readonly string[];
}
const NOTHING: InheritedNow = { ignoreEnabled: false, ignoreSettings: [] };

/** `section` without what `now` says is not read (a copy; the file is never changed). */
export function readablePart(section: unknown, now: InheritedNow): unknown {
  if (!isMap(section) || (!now.ignoreEnabled && now.ignoreSettings !== "whole" && now.ignoreSettings.length === 0)) return section;
  const out: Record<string, unknown> = { ...section };
  if (now.ignoreEnabled) delete out.enabled;
  if (now.ignoreSettings === "whole") delete out.settings;
  else if (now.ignoreSettings.length && isMap(out.settings)) {
    const ignored = new Set(now.ignoreSettings);
    const own = Object.fromEntries(Object.entries(out.settings).filter(([name]) => !ignored.has(name)));
    if (Object.keys(own).length) out.settings = own;
    else delete out.settings;
  }
  return out;
}

/** What a section holds that a note keeps (none: nothing to note). */
function noteOf(section: unknown): Note | undefined {
  if (!isMap(section)) return undefined;
  const settings = section.settings;
  const note: Note = {
    ...(has(section, "enabled") ? { enabled: digest(section.enabled) } : {}),
    ...(has(section, "settings") ? (isMap(settings) ? (Object.keys(settings).length ? { settings: Object.fromEntries(Object.entries(settings).slice(0, 256).map(([name, value]) => [name.slice(0, 200), digest(value)])) } : {}) : { settingsWhole: digest(settings) }) : {}),
  };
  return note.enabled !== undefined || note.settings !== undefined || note.settingsWhole !== undefined ? note : undefined;
}

export class InheritedSections {
  constructor(private readonly kv: KeyValueStore) {}

  /**
   * At a start, before the plugins' own: each bundled plugin with a `since`, seen for the first time or with a local
   * record of its id not seen before, whose section holds something is noted; then every bundled id and local record is
   * seen. Resolves to the plugins seen anew now (their failure history is another plugin's: the caller forgets it). A seen
   * record that can't be read notes nothing new (and is written again). Never throws.
   */
  note(bundled: readonly { id: string; since?: string }[], sections: Readonly<Record<string, unknown>> | undefined, records: { installed: readonly PluginRecord[]; removed: readonly PluginRecord[] }): string[] {
    const fresh: string[] = [];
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
        const known = new Set(seen.locals[plugin.id] ?? []);
        if (seen.ids.includes(plugin.id) && !localsOf(plugin.id).some((record) => !known.has(record.addedAt))) continue;
        fresh.push(plugin.id);
        const note = noteOf(raw(sections, plugin.id));
        if (!note) continue;
        notes[plugin.id] = note;
        changed = true;
      }
      if (changed) this.kv.set(INHERITED_KEY, JSON.stringify(notes));
      this.see(seen, bundled.map((plugin) => plugin.id), (id) => localsOf(id).map((record) => record.addedAt), stored === undefined || unreadable);
    } catch { /* the records can't be read or written: nothing noted */ }
    return fresh;
  }

  /**
   * The owner chose plugin `id`'s `enabled` themselves with Household stopped (`house plugin disable`): their choice,
   * which a first sight honours (the id is seen, its local records too). Throws when it can't be recorded: the caller
   * then writes nothing.
   */
  chosen(id: string, bundled: readonly string[], locals: readonly PluginRecord[]): void {
    const stored = read(this.kv, BUNDLED_SEEN_KEY, seenSchema);
    const seen: Seen = stored ?? { ids: this.kv.get(BUNDLED_SEEN_KEY) !== undefined ? [...bundled] : [], locals: {} };
    this.see(seen, [id], () => locals.filter((record) => record.id === id && !record.override).map((record) => record.addedAt), true);
    this.settle(id);
  }

  private see(seen: Seen, ids: readonly string[], addedAts: (id: string) => number[], write: boolean): void {
    const next: Seen = { ids: [...new Set([...seen.ids, ...ids])].sort(), locals: { ...seen.locals, ...Object.fromEntries(ids.map((id) => [id, [...new Set([...(seen.locals[id] ?? []), ...addedAts(id)])]])) } };
    if (write || JSON.stringify(next) !== JSON.stringify(seen)) this.kv.set(BUNDLED_SEEN_KEY, JSON.stringify(next));
  }

  /** The owner turned plugin `id` on or off themselves: its section's `enabled` is theirs now (old settings stay unread). */
  settle(id: string): void {
    this.update(id, (note) => { const { enabled: _was, ...rest } = note; return rest; });
  }

  /**
   * What is noted of bundled plugin `id` (`label`) now, reconciled with its section (`sections`): a part the section no
   * longer holds as it did (its `enabled`, a setting, or its settings whole, changed or gone since) is the owner's
   * again, and dropped for good (`reconcile`; a read for a diagnostic only looks). `installed`: whether a local copy of
   * its id is installed now. Never throws.
   */
  of(id: string, label: string, sections: Readonly<Record<string, unknown>> | undefined, installed: boolean, reconcile = true): InheritedNow {
    const note = read(this.kv, INHERITED_KEY, notesSchema)?.[id];
    if (!note) return NOTHING;
    const section = raw(sections, id);
    const settings = isMap(section) ? section.settings : undefined;
    const enabled = note.enabled !== undefined && (note.enabled === "none" ? !has(section, "enabled") : has(section, "enabled") && digest((section as Record<string, unknown>).enabled) === note.enabled);
    const whole = note.settingsWhole !== undefined && has(section, "settings") && digest(settings) === note.settingsWhole;
    const kept = Object.entries(note.settings ?? {}).filter(([name, was]) => isMap(settings) && Object.hasOwn(settings, name) && digest(settings[name]) === was);
    const next: Note = { ...(enabled ? { enabled: note.enabled } : {}), ...(kept.length ? { settings: Object.fromEntries(kept) } : {}), ...(whole ? { settingsWhole: note.settingsWhole } : {}) };
    if (reconcile && JSON.stringify(next) !== JSON.stringify(note)) this.update(id, () => next);
    const ignoreSettings: InheritedNow["ignoreSettings"] = whole ? "whole" : kept.map(([name]) => name);
    if (!enabled && ignoreSettings !== "whole" && !ignoreSettings.length) return NOTHING;
    return { words: noticeWords(id, label, enabled, ignoreSettings, installed), ignoreEnabled: enabled, ignoreSettings };
  }

  private update(id: string, change: (note: Note) => Note): void {
    try {
      const notes = read(this.kv, INHERITED_KEY, notesSchema) ?? {};
      const note = notes[id];
      if (!note) return;
      const next = change(note);
      if (next.enabled !== undefined || next.settings !== undefined || next.settingsWhole !== undefined) notes[id] = next;
      else delete notes[id];
      this.kv.set(INHERITED_KEY, JSON.stringify(notes));
    } catch { /* kept as it was: reconciled again at the next read */ }
  }
}

/**
 * The neutral notice: only what the records establish (the section, or these settings, were there before this Household
 * first ran its own plugin), that it is kept as it was and not read, how to turn the plugin off, and what an installed
 * local copy of its id means now.
 */
function noticeWords(id: string, label: string, enabled: boolean, settings: InheritedNow["ignoreSettings"], installed: boolean): string {
  const before = `before this Household first ran its own ${label}`;
  const main = enabled
    ? `household.yaml's plugins.${id} section was there ${before}, so it doesn't apply to it: it is kept as it is (for an older Household) and not read; ${label} runs as Household's own. Turn it off with \`house plugin disable ${id}\` (Settings → Plugins)`
    : `${settings === "whole" ? `the settings under plugins.${id}` : `settings under plugins.${id} (${settings.slice(0, 8).join(", ")}${settings.length > 8 ? ", …" : ""})`} in household.yaml were there ${before}: kept as they are (for an older Household) and not read`;
  return installed ? `${main}. A local plugin of the same id is installed: to turn ${label} on once it is off, remove that copy first (\`house plugin remove ${id}\`)` : main;
}

/**
 * For a diagnostic with no daemon to ask (`house images`, `house doctor`): the bundled plugins whose section's `enabled`
 * the daemon doesn't read, or wouldn't at its next start (a section there before it first runs them), as it decides.
 * Only looked at, never reconciled. Records that can't be read leave it unresolved: those with a section are counted
 * (no "off" said for them).
 */
export function inheritedEnabled(database: string, bundled: readonly { id: string; label: string; since?: string }[], sections: Readonly<Record<string, unknown>> | undefined): Set<string> {
  const candidates = bundled.filter((plugin) => plugin.since !== undefined && has(raw(sections, plugin.id), "enabled"));
  if (!candidates.length) return new Set();
  if (!existsSync(database)) return new Set(candidates.map((plugin) => plugin.id));
  try {
    const store = new SqliteStore(database);
    try {
      const seen = read(store, BUNDLED_SEEN_KEY, seenSchema);
      if (!seen && store.get(BUNDLED_SEEN_KEY) !== undefined) return new Set(candidates.map((plugin) => plugin.id));
      const notes = new InheritedSections(store);
      return new Set(candidates.filter((plugin) => !seen?.ids.includes(plugin.id) || notes.of(plugin.id, plugin.label, sections, false, false).ignoreEnabled).map((plugin) => plugin.id));
    } finally { store.close(); }
  } catch { return new Set(candidates.map((plugin) => plugin.id)); }
}
