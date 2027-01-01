/*
 * Dates as Household writes them for people, in the admin and the CLI alike: in English whatever the browser's or the
 * computer's language, the date always there, and a time always with its zone, as its offset from UTC.
 *
 * Built from numbers alone, never from the platform's names: Intl gives the day, month, year and time as numbers in the
 * zone asked for, and the words come from here. Month and zone names differ between ICU builds (Linux's says "Sept",
 * CLDR's zone abbreviations come and go), so the same moment reads the same on every computer and in every browser.
 */

/** A moment as given: milliseconds, or an ISO string. */
export type Moment = number | string;
/** Its milliseconds when a Date can hold them (±8.64e15, a finite number past them included: NaN then), else NaN. */
const millis = (at: Moment) => new Date(typeof at === "number" ? at : Date.parse(at)).getTime();

/** The months as these words name them, whatever the platform's data says. */
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** What a moment that can't be read says, rather than an Intl error. */
const UNKNOWN = "an unknown time";

/** The wall clock at `at` in `timeZone` (the computer's or the browser's by default), as numbers. */
function wallClock(at: number, timeZone?: string) {
  const found: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  const format = new Intl.DateTimeFormat("en-US", { era: "short", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23", numberingSystem: "latn", ...(timeZone ? { timeZone } : {}) });
  for (const part of format.formatToParts(at)) found[part.type] = part.value;
  const number = (type: Intl.DateTimeFormatPartTypes) => Number(found[type]);
  // Before the common era the year counts back from 1 (1 BC is year 0); an hour "24" some engines give is midnight.
  const year = /^b/i.test(found.era ?? "") ? 1 - number("year") : number("year");
  return { year, month: number("month"), day: number("day"), hour: number("hour") % 24, minute: number("minute"), second: number("second") };
}

const two = (n: number) => String(n).padStart(2, "0");

/** `timeZone`'s offset from UTC at `at` in minutes (that wall clock read as UTC, less the moment), or NaN past a Date's range. */
function offsetMinutes(at: number, wall: ReturnType<typeof wallClock>): number {
  const asUtc = new Date(0);
  asUtc.setUTCFullYear(wall.year, wall.month - 1, wall.day);
  asUtc.setUTCHours(wall.hour, wall.minute, wall.second, 0);
  return Math.round((asUtc.getTime() - Math.floor(at / 1000) * 1000) / 60_000);
}

/** An offset as a zone's name: «UTC», «UTC+1», «UTC-5», «UTC+5:30». */
export function offsetWords(minutes: number): string {
  if (!Number.isFinite(minutes)) return "UTC?";
  if (minutes === 0) return "UTC";
  const sign = minutes < 0 ? "-" : "+", whole = Math.abs(minutes);
  return `UTC${sign}${Math.floor(whole / 60)}${whole % 60 ? `:${two(whole % 60)}` : ""}`;
}

/** A day: «31 Dec 2026». `timeZone`: the zone it is told in (the computer's or the browser's by default). */
export function dayWords(at: Moment, timeZone?: string): string {
  const ms = millis(at);
  if (!Number.isFinite(ms)) return UNKNOWN;
  const { day, month, year } = wallClock(ms, timeZone);
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

/** A moment: its day, its time and its zone's offset, «31 Dec 2026, 02:01 UTC+1». */
export function momentWords(at: Moment, timeZone?: string): string {
  const ms = millis(at);
  if (!Number.isFinite(ms)) return UNKNOWN;
  const wall = wallClock(ms, timeZone);
  return `${wall.day} ${MONTHS[wall.month - 1]} ${wall.year}, ${two(wall.hour)}:${two(wall.minute)} ${offsetWords(offsetMinutes(ms, wall))}`;
}
