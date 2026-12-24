import { z } from "zod";
import { HouseholdError } from "./errors";
import type { PluginManifest, PluginSetting } from "./plugin-manifest";

/*
 * A plugin's settings (p3-design.md §2, P3.8): the manifest's JSON-Schema subset (`string | integer | boolean`, a string
 * with `enum`; `title`, `description`, `default`, `minimum`, `maximum`, `maxLength`; flat, no secrets) turned into zod
 * here, once. The daemon checks household.yaml and the API's bodies with it, the admin's form is drawn from its fields
 * and checks a value before it is sent, and `house plugin set` reads a value typed as text with it. Pure.
 */

/** The longest text a setting takes when its manifest gives no `maxLength`. */
export const SETTING_TEXT_MAX = 1000;

/** One setting as the daemon, the admin's form and the CLI see it: what the manifest declares, named, in words. */
export interface SettingField {
  name: string;
  type: PluginSetting["type"];
  /** Its title, or its name when the manifest gives none: how it is named to the owner. */
  label: string;
  description?: string;
  /** What it takes, in words ("a whole number from 1 to 5"). */
  hint: string;
  default?: string | number | boolean;
  /** A text setting that takes only these. */
  options?: string[];
  minimum?: number;
  maximum?: number;
  /** A text setting's longest value. */
  maxLength?: number;
  required: boolean;
}

/** What a setting takes, in the owner's words. */
function hintOf(setting: PluginSetting): string {
  if (setting.type === "boolean") return "true or false";
  if (setting.type === "integer") {
    const { minimum, maximum } = setting;
    if (minimum !== undefined && maximum !== undefined) return `a whole number from ${minimum} to ${maximum}`;
    if (minimum !== undefined) return `a whole number, at least ${minimum}`;
    if (maximum !== undefined) return `a whole number, at most ${maximum}`;
    return "a whole number";
  }
  if (setting.enum) return `one of ${setting.enum.join(", ")}`;
  return `text, at most ${setting.maxLength ?? SETTING_TEXT_MAX} characters`;
}

/** The settings a manifest declares, in its order, as fields. */
export function settingFields(manifest: Pick<PluginManifest, "settings">): SettingField[] {
  const required = manifest.settings?.required ?? [];
  return Object.entries(manifest.settings?.properties ?? {}).map(([name, setting]) => ({
    name, type: setting.type, label: setting.title ?? name,
    ...(setting.description === undefined ? {} : { description: setting.description }),
    hint: hintOf(setting),
    ...(setting.default === undefined ? {} : { default: setting.default }),
    ...(setting.enum ? { options: setting.enum } : {}),
    ...(setting.minimum === undefined ? {} : { minimum: setting.minimum }),
    ...(setting.maximum === undefined ? {} : { maximum: setting.maximum }),
    ...(setting.type === "string" && !setting.enum ? { maxLength: setting.maxLength ?? SETTING_TEXT_MAX } : {}),
    required: required.includes(name),
  }));
}

type Shape = Pick<PluginSetting, "type" | "enum" | "minimum" | "maximum" | "maxLength">;

/**
 * One setting's value as zod: its refusals say what it takes ("must be at most 5"), to be put after its name or its
 * label. A value left out is "is required" (whether that is a refusal is the object's business: optional or a default).
 */
export function settingZod(setting: Shape): z.ZodType<string | number | boolean> {
  const missing = (words: string) => (issue: { input?: unknown }) => (issue.input === undefined ? "is required" : words);
  if (setting.type === "boolean") return z.boolean({ error: missing("must be true or false") });
  if (setting.type === "integer") {
    // The bounds first: a number far past them (typed with twenty digits) is refused by its bound, not as "not whole".
    let number = z.number({ error: missing("must be a whole number") });
    if (setting.minimum !== undefined) number = number.min(setting.minimum, { error: `must be at least ${setting.minimum}` });
    if (setting.maximum !== undefined) number = number.max(setting.maximum, { error: `must be at most ${setting.maximum}` });
    return number.int({ error: "must be a whole number" });
  }
  if (setting.enum) {
    const options = setting.enum;
    return z.string({ error: missing(`must be one of ${options.join(", ")}`) }).refine((value) => options.includes(value), { error: `must be one of ${options.join(", ")}` });
  }
  const most = setting.maxLength ?? SETTING_TEXT_MAX;
  return z.string({ error: missing("must be text") }).max(most, { error: `must be at most ${most} characters` });
}

/** A field's value as zod (`settingZod` of what it declares). */
export const fieldZod = (field: SettingField) => settingZod({ ...field, ...(field.options ? { enum: field.options } : {}) });

/**
 * All of a plugin's settings as zod: no name it does not declare, a required one given (or its default), each value
 * one its setting takes; a default fills in what is left out.
 */
export function settingsZod(fields: readonly SettingField[]) {
  return z.strictObject(Object.fromEntries(fields.map((field) => {
    const value = fieldZod(field);
    return [field.name, field.default !== undefined ? value.default(field.default) : field.required ? value : value.optional()];
  })), { error: (issue) => (issue.code === "invalid_type" ? "must be a map of names to values" : undefined) });
}

/** The first thing wrong with settings: the setting it is about (none: the whole map), and what. */
export interface SettingIssue {
  field?: string;
  /** "must be at most 5", "is required"; for no setting of that name, the whole sentence. */
  problem: string;
}

/** Settings checked: each declared one's value (its default where none is given), or the first thing wrong. */
export function checkSettings(fields: readonly SettingField[], raw: unknown): { values: Record<string, unknown> } | { issue: SettingIssue } {
  // Read from a copy with no prototype: a name no setting has is never one every object inherits.
  const own = raw && typeof raw === "object" && !Array.isArray(raw) ? Object.assign(Object.create(null) as Record<string, unknown>, raw) : raw ?? {};
  const parsed = settingsZod(fields).safeParse(own);
  if (parsed.success) return { values: Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== undefined)) };
  const issue = parsed.error.issues[0]!;
  if (issue.code === "unrecognized_keys") return { issue: { problem: `it has no setting ${JSON.stringify(String(issue.keys[0]).slice(0, 40))}` } };
  const field = issue.path[0];
  if (typeof field !== "string") return { issue: { problem: issue.message } };
  return { issue: { field, problem: issue.message } };
}

/** An issue as the owner reads it where the settings are a form or a command: the setting by its label. */
export function issueWords(fields: readonly SettingField[], issue: SettingIssue): string {
  const field = fields.find((each) => each.name === issue.field);
  return field ? `${field.label} ${issue.problem}` : issue.problem;
}

/**
 * A plugin's settings as household.yaml has them (`plugins.<id>.settings`), checked against its manifest: each known
 * one's value, its default where none is written. An unknown name, a wrong value or a missing required one is refused,
 * named by its setting (the name written there).
 */
export function pluginSettings(manifest: Pick<PluginManifest, "settings">, raw: unknown): Record<string, unknown> {
  if (raw !== undefined && raw !== null && (typeof raw !== "object" || Array.isArray(raw))) throw new HouseholdError("its settings must be a map of names to values");
  const checked = checkSettings(settingFields(manifest), raw);
  if ("values" in checked) return checked.values;
  throw new HouseholdError(checked.issue.field === undefined ? checked.issue.problem : `its setting ${checked.issue.field} ${checked.issue.problem}`);
}

/**
 * The settings to show: those written where each is one its setting takes, else its default; and what is wrong with
 * the ones written, if anything (the plugin then failed, or keeps the ones it had).
 */
export function shownSettings(fields: readonly SettingField[], raw: unknown): { values: Record<string, unknown>; problem?: string } {
  const checked = checkSettings(fields, raw);
  if ("values" in checked) return { values: checked.values };
  const given = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const values: Record<string, unknown> = {};
  for (const field of fields) {
    const written = Object.hasOwn(given, field.name) ? given[field.name] : undefined;
    const value = written !== undefined && fieldZod(field).safeParse(written).success ? written : field.default;
    if (value !== undefined) values[field.name] = value;
  }
  return { values, problem: issueWords(fields, checked.issue) };
}

/**
 * A value typed as text (`house plugin set <id> level=3`) as its setting's type: a whole number, true or false (on and
 * off too); text as it is. What does not read so is left as text, for the check to refuse in the setting's words.
 */
export function settingFromText(field: Pick<SettingField, "type">, text: string): string | number | boolean {
  const trimmed = text.trim();
  if (field.type === "integer" && /^-?\d+$/.test(trimmed)) {
    // Past what a number holds: the largest there is, for the setting's bound to refuse in its words.
    const number = Number(trimmed);
    return Number.isFinite(number) ? number : Math.sign(number) * Number.MAX_VALUE;
  }
  if (field.type === "boolean" && /^(true|on|yes)$/i.test(trimmed)) return true;
  if (field.type === "boolean" && /^(false|off|no)$/i.test(trimmed)) return false;
  return text;
}
