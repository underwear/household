/*
 * Reading a field of a connector list's entry as an older Household wrote it (a bare JSON object): what each kind's
 * re-adoption (`<kind>Adopted`) takes its names and account from. Pure, with no import, so the web's bundle may carry
 * the kinds' modules that use it.
 */

/** The names an entry binds, as written: its `pets`' texts (none when it has no list). */
export const writtenNames = (entry: Readonly<Record<string, unknown>>): string[] =>
  Array.isArray(entry.pets) ? entry.pets.filter((name): name is string => typeof name === "string") : [];

/** A text field of an entry, else `fallback`. */
export const textOf = (entry: Readonly<Record<string, unknown>>, field: string, fallback = ""): string =>
  typeof entry[field] === "string" ? (entry[field] as string) : fallback;
