/*
 * Dates as Household writes them for people, in the admin and the CLI alike: in English whatever the browser's or the
 * computer's language, the date always there, and a time always with its time zone named.
 */

/** A moment as given: milliseconds, or an ISO string. */
export type Moment = number | string;
/** Its milliseconds when a Date can hold them (±8.64e15, a finite number past them included: NaN then), else NaN. */
const millis = (at: Moment) => new Date(typeof at === "number" ? at : Date.parse(at)).getTime();

const parts = (at: number, options: Intl.DateTimeFormatOptions, timeZone?: string) => {
  const found: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const part of new Intl.DateTimeFormat("en-GB", { ...options, ...(timeZone ? { timeZone } : {}) }).formatToParts(at)) found[part.type] = part.value;
  return found;
};

/** What a moment that can't be read says, rather than an Intl error. */
const UNKNOWN = "an unknown time";

/** A day: «31 Dec 2026». `timeZone`: the zone it is told in (the computer's or the browser's by default). */
export function dayWords(at: Moment, timeZone?: string): string {
  const ms = millis(at);
  if (!Number.isFinite(ms)) return UNKNOWN;
  const { day, month, year } = parts(ms, { day: "numeric", month: "short", year: "numeric" }, timeZone);
  return `${day} ${month} ${year}`;
}

/** A moment: its day, its time and its zone, «31 Dec 2026, 02:01 CET». */
export function momentWords(at: Moment, timeZone?: string): string {
  const ms = millis(at);
  if (!Number.isFinite(ms)) return UNKNOWN;
  const { day, month, year, hour, minute, timeZoneName } = parts(ms, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" }, timeZone);
  return `${day} ${month} ${year}, ${hour}:${minute} ${timeZoneName}`;
}
