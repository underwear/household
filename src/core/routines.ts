import { z } from "zod";
import { HouseholdError } from "./errors";
import { hiddenCharacter } from "./hidden-text";
import { NAME_PATTERN, PET_NAME_PATTERN } from "./names";
import { scoutNetworkOf, SCOUT_VALUE_NAME } from "./scouts";
import { html } from "./card";

/*
 * Routines (scouts phase 2, v3): a routine is a saved scout brief. It grants nothing: a bot that uses one has Household
 * write the very request its own `scout_spawn` could have made (the task with the bot's slot values filled in, the
 * network, the secret names, the size, where it reports), and that request goes down the same path, onto the same full
 * Run card. Pure: the types, the strict parsers (a routine as saved, its form, a run's slot values) and the rendering.
 */

/** The most routines a workspace keeps, slots a routine has, secrets it names, bots it lists. */
export const ROUTINES_MAX = 64;
export const ROUTINE_SLOTS_MAX = 8;
export const ROUTINE_SECRETS_MAX = 8;
export const ROUTINE_BOTS_MAX = 64;
/** The fixed part of a routine's task fits a bot's task (what its human reads on the Run card). */
export const ROUTINE_TASK_MAX = 1000;
export const ROUTINE_TASK_LINES = 10;
/** A slot's name, as it stands in the task between braces: `{date}`. */
export const SLOT_NAME = SCOUT_VALUE_NAME;
/** A routine's id: given once, kept across a rename. */
export const ROUTINE_ID = /^rt-[0-9a-f]{10}$/;

/**
 * A line break of any kind. A single-line field holding one is refused before anything else is done with it: hidden
 * characters are removed later (`withoutHidden`), but a line feed is not hidden and would start a line of its own.
 */
const LINE_BREAK = /[\r\n\v\f\u0085\u2028\u2029]/;

/** What the owner sets for a slot; what a run's value must be. */
export type Slot =
  | { type: "choice"; values: string[] }
  | { type: "number"; min: number; max: number; decimals: number }
  | { type: "date"; from?: number; to?: number }
  | { type: "yesno" }
  | { type: "text"; maxLength: number };

/** A bot a routine lists, bound to the one life of its name it was listed as (its incarnation). */
export interface RoutineMember { name: string; incarnation: string }

/** What a routine holds, as the owner (or a bot's draft, once saved) wrote it: every field but its identity. */
export interface RoutineFields {
  name: string;
  title: string;
  emoji?: string;
  purpose: string;
  task: string;
  params: Record<string, Slot>;
  network: "open" | string[];
  secrets: string[];
  report: "owner" | "pet";
  placement: "thread" | "same";
  size?: { cpus?: number; memoryMiB?: number };
}

/** A routine as kept: its fields, its id (never reused), its revision (every saved change moves it) and its bots. */
export interface Routine extends RoutineFields {
  id: string;
  revision: number;
  bots: RoutineMember[];
  createdAt: number;
  updatedAt: number;
}

/** A routine's form, as the owner's API, the CLI's YAML and a bot's draft give it: its fields, its bots by name. */
export interface RoutineForm extends RoutineFields { bots?: string[] }

/** What a run of a routine records of it (`ScoutRun.fromRoutine`): which routine and revision, nothing of its values. */
export interface RoutineRef { id: string; name: string; revision: number }

const line = (field: string, max: number) => z.string().min(1, `${field}: write it`).max(max, `${field}: at most ${max} characters`)
  .refine((text) => !LINE_BREAK.test(text), `${field}: one line`)
  .refine((text) => text.trim() === text, `${field}: no spaces at its start or end`);
const slotSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("choice"), values: z.array(line("a choice", 64).refine((text) => !/[{}]/.test(text), "a choice: no braces")).min(2, "a choice slot: at least 2 values").max(32, "a choice slot: at most 32 values") }),
  z.strictObject({ type: z.literal("number"), min: z.number(), max: z.number(), decimals: z.number().int().min(0).max(2) }),
  z.strictObject({ type: z.literal("date"), from: z.number().int().min(-3650).max(3650).optional(), to: z.number().int().min(-3650).max(3650).optional() }),
  z.strictObject({ type: z.literal("yesno") }),
  z.strictObject({ type: z.literal("text"), maxLength: z.number().int().min(1).max(500) }),
]);
const fieldsShape = {
  name: z.string().regex(NAME_PATTERN, "name: lowercase letters, digits and dashes, starting with a letter (at most 31)"),
  title: line("title", 80),
  emoji: line("emoji", 16).optional(),
  purpose: line("purpose", 200),
  task: z.string().min(1, "task: write it").max(ROUTINE_TASK_MAX + ROUTINE_SLOTS_MAX * 34, "task: too long"),
  params: z.record(z.string().regex(SLOT_NAME, "a slot's name: lowercase letters, digits and _, starting with a letter (at most 32)"), slotSchema),
  network: z.union([z.literal("open"), z.array(z.string()).min(1).max(32)], { error: "network: \"open\" (public hosts on ports 443 and 80), or a list of 1–32 hosts" }),
  secrets: z.array(z.string().regex(NAME_PATTERN, "secrets: workspace secret names")).max(ROUTINE_SECRETS_MAX, `secrets: at most ${ROUTINE_SECRETS_MAX}`),
  report: z.enum(["owner", "pet"]),
  placement: z.enum(["thread", "same"]),
  size: z.strictObject({ cpus: z.number().int().min(1).max(1024).optional(), memoryMiB: z.number().int().min(512).multipleOf(128).optional() }).optional(),
};
/** A routine's form, strictly: every key known, the defaults filled (`report` owner, `placement` thread, no secrets). */
export const routineFormSchema = z.strictObject({
  ...fieldsShape,
  params: fieldsShape.params.default({}),
  secrets: fieldsShape.secrets.default([]),
  report: fieldsShape.report.default("owner"),
  placement: fieldsShape.placement.default("thread"),
  bots: z.array(z.string().regex(PET_NAME_PATTERN, "bots: bot names")).max(ROUTINE_BOTS_MAX).optional(),
});
/** A routine as kept (the database's record), strictly. */
export const routineSchema = z.strictObject({
  ...fieldsShape,
  id: z.string().regex(ROUTINE_ID),
  revision: z.number().int().min(1),
  bots: z.array(z.strictObject({ name: z.string().regex(PET_NAME_PATTERN), incarnation: z.string().min(1).max(64) })).max(ROUTINE_BOTS_MAX),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

/** The slots a task names, in order, each once: `{name}` with a slot's name between braces. */
const SLOT_REF = /\{([a-z][a-z0-9_]{0,31})\}/g;
export const slotsIn = (task: string): string[] => [...new Set([...task.matchAll(SLOT_REF)].map((match) => match[1]!))];

/** The task with its slots taken out: what its fixed part is. */
const fixedPart = (task: string) => task.replace(SLOT_REF, "");

/**
 * A routine's fields checked beyond their shape (thrown in words): the task's fixed part fits a bot's task, it shows
 * exactly as written (nothing hidden), every brace is a slot's and every slot is named once at least, each slot's domain
 * holds, the network is one a bot could ask for (`scoutNetworkOf` as a bot's: no every port, no address, no local name),
 * and the secrets are each named once.
 */
export function checkRoutine(fields: RoutineFields): RoutineFields {
  const found = hiddenCharacter(fields.task) ?? hiddenCharacter(fields.title) ?? hiddenCharacter(fields.purpose) ?? (fields.emoji ? hiddenCharacter(fields.emoji) : undefined);
  if (found) throw new HouseholdError(`a routine shows exactly as written: it holds a character that hides or reorders text (${found})`);
  for (const [name, slot] of Object.entries(fields.params)) if (slot.type === "choice") for (const value of slot.values) { const hidden = hiddenCharacter(value); if (hidden) throw new HouseholdError(`slot ${name}: a value holds a character that hides or reorders text (${hidden})`); }
  const fixed = fixedPart(fields.task);
  if (!fields.task.trim()) throw new HouseholdError("task: write it");
  if (fixed.length > ROUTINE_TASK_MAX || fields.task.split("\n").length > ROUTINE_TASK_LINES) throw new HouseholdError(`task: at most ${ROUTINE_TASK_LINES} lines and ${ROUTINE_TASK_MAX} characters besides its slots (a bot's brief, read on the Run card)`);
  if (/[{}]/.test(fixed)) throw new HouseholdError("task: braces stand only around a slot's name, as {date}");
  const named = slotsIn(fields.task), declared = Object.keys(fields.params);
  if (declared.length > ROUTINE_SLOTS_MAX) throw new HouseholdError(`params: at most ${ROUTINE_SLOTS_MAX} slots`);
  const undeclared = named.filter((name) => !declared.includes(name));
  if (undeclared.length) throw new HouseholdError(`task: {${undeclared[0]}} is no slot of params: declare it, or take it out`);
  const unused = declared.filter((name) => !named.includes(name));
  if (unused.length) throw new HouseholdError(`params: slot ${unused[0]} is not in the task: put {${unused[0]}} in it, or take the slot out`);
  for (const [name, slot] of Object.entries(fields.params)) {
    if (slot.type === "choice" && new Set(slot.values).size !== slot.values.length) throw new HouseholdError(`slot ${name}: a value is listed twice`);
    if (slot.type === "number" && (slot.min > slot.max || Number(slot.min.toFixed(slot.decimals)) !== slot.min || Number(slot.max.toFixed(slot.decimals)) !== slot.max)) throw new HouseholdError(`slot ${name}: min is at most max, both with at most ${slot.decimals} decimals`);
    if (slot.type === "date" && slot.from !== undefined && slot.to !== undefined && slot.from > slot.to) throw new HouseholdError(`slot ${name}: from is at most to`);
  }
  scoutNetworkOf(fields.network, false);
  if (new Set(fields.secrets).size !== fields.secrets.length) throw new HouseholdError("secrets: a name is listed twice");
  return fields;
}

/** A routine's form parsed strictly and checked (`checkRoutine`): what a write takes. */
export function parseRoutineForm(input: unknown): RoutineForm {
  const parsed = routineFormSchema.safeParse(input);
  if (!parsed.success) throw new HouseholdError(z.prettifyError(parsed.error));
  const form = parsed.data as RoutineForm;
  checkRoutine(form);
  if (form.bots && new Set(form.bots).size !== form.bots.length) throw new HouseholdError("bots: a name is listed twice");
  return form;
}

/** A routine's fields alone (no identity, no bots), canonical: what two routines are compared by. */
export const fieldsOf = (routine: RoutineFields): RoutineFields => ({
  name: routine.name, title: routine.title, ...(routine.emoji ? { emoji: routine.emoji } : {}), purpose: routine.purpose, task: routine.task,
  params: structuredClone(routine.params), network: structuredClone(routine.network), secrets: [...routine.secrets], report: routine.report, placement: routine.placement,
  ...(routine.size && (routine.size.cpus !== undefined || routine.size.memoryMiB !== undefined) ? { size: { ...routine.size } } : {}),
});

/** The date `days` after `date` (YYYY-MM-DD), on the calendar (no clock, so no daylight saving). */
function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}
/** Today's date where Household keeps its time (`zone`), at `now`: YYYY-MM-DD. */
export function todayIn(zone: string, now: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(now));
  const part = (type: string) => parts.find((each) => each.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** A real calendar date, YYYY-MM-DD, or undefined. */
function realDate(text: string): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return undefined;
  const [y, m, d] = text.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? text : undefined;
}

/** A slot's domain in words, for a bot (the `scouts` tool), an error and a card: "a date from today to 30 days ahead". */
export function slotWords(slot: Slot): string {
  // Each choice quoted: one holding a comma never reads as two.
  if (slot.type === "choice") return `one of: ${slot.values.map((value) => JSON.stringify(value)).join(", ")}`;
  if (slot.type === "number") return `a number from ${slot.min.toFixed(slot.decimals)} to ${slot.max.toFixed(slot.decimals)}${slot.decimals ? ` (at most ${slot.decimals} decimals)` : " (whole)"}`;
  if (slot.type === "date") {
    const day = (n: number) => (n === 0 ? "today" : n > 0 ? `${n} day${n === 1 ? "" : "s"} ahead` : `${-n} day${n === -1 ? "" : "s"} ago`);
    if (slot.from === undefined && slot.to === undefined) return "a date (YYYY-MM-DD)";
    if (slot.to === undefined) return `a date (YYYY-MM-DD) from ${day(slot.from!)} on`;
    if (slot.from === undefined) return `a date (YYYY-MM-DD) up to ${day(slot.to)}`;
    return `a date (YYYY-MM-DD) from ${day(slot.from)} to ${day(slot.to)}`;
  }
  if (slot.type === "yesno") return "true or false";
  return `text on one line, at most ${slot.maxLength} characters`;
}

/**
 * A run's slot values (`params`) parsed strictly against the routine's slots: exactly the declared keys, each a
 * primitive in its slot's domain (a number whose fixed decimals read back exactly, so 0.29 with 2 decimals; a real date
 * in its window, days counted from `today` where Household keeps its time; text on one line). Each as the task shows it.
 * Errors name the slot and its domain.
 */
export function parseParams(slots: Record<string, Slot>, input: unknown, today: string): Record<string, string> {
  const given = input === undefined ? {} : input;
  if (!given || typeof given !== "object" || Array.isArray(given)) throw new HouseholdError("params: an object of the routine's slots, {slot: value}");
  const keys = Object.keys(given), declared = Object.keys(slots);
  const extra = keys.filter((key) => !declared.includes(key));
  if (extra.length) throw new HouseholdError(`params: ${extra[0]} is no slot of this routine (its slots: ${declared.join(", ") || "none"})`);
  const out: Record<string, string> = {};
  for (const [name, slot] of Object.entries(slots)) {
    const value = (given as Record<string, unknown>)[name];
    const wrong = () => new HouseholdError(`params.${name}: ${slotWords(slot)}`);
    if (value === undefined) throw new HouseholdError(`params.${name} is missing: ${slotWords(slot)}`);
    if (slot.type === "choice") { if (typeof value !== "string" || !slot.values.includes(value)) throw wrong(); out[name] = value; continue; }
    if (slot.type === "number") {
      if (typeof value !== "number" || !Number.isFinite(value) || value < slot.min || value > slot.max || Number(value.toFixed(slot.decimals)) !== value) throw wrong();
      out[name] = value.toFixed(slot.decimals); continue;
    }
    if (slot.type === "date") {
      const date = typeof value === "string" ? realDate(value) : undefined;
      if (!date || (slot.from !== undefined && date < addDays(today, slot.from)) || (slot.to !== undefined && date > addDays(today, slot.to))) throw wrong();
      const [y, m, d] = date.split("-").map(Number) as [number, number, number];
      out[name] = `${date} (${WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`; continue;
    }
    if (slot.type === "yesno") { if (typeof value !== "boolean") throw wrong(); out[name] = value ? "yes" : "no"; continue; }
    // Line breaks refused before anything is removed (`withoutHidden` keeps a line feed): a value stays on its line.
    if (typeof value !== "string" || !value.trim() || value.length > slot.maxLength || LINE_BREAK.test(value)) throw wrong();
    out[name] = value;
  }
  return out;
}

/** The task with each slot filled in, in one pass: a value is never read again for slots (braces in one stay text). */
export const renderTask = (task: string, values: Record<string, string>): string => task.replace(SLOT_REF, (whole, name: string) => values[name] ?? whole);

/**
 * The routine line of a Run card, HTML: under Household's own fixed label, only the routine's name (`NAME_PATTERN`) and
 * revision (a number), escaped all the same. No slot value repeats here: the rendered task, below, shows them as the
 * scout gets them (masked and cleaned once, by the same path as any task).
 */
export const routineLine = (ref: Pick<RoutineRef, "name" | "revision">): string => `🔁 Household routine: <code>${html(ref.name)}</code> · revision ${Math.trunc(ref.revision)}`;

/** A routine's network in words: "open internet (ports 443 and 80)", or its hosts. */
export const routineNetworkWords = (network: RoutineFields["network"]): string => (network === "open" ? "open internet (ports 443 and 80)" : `only ${network.join(", ")}`);
