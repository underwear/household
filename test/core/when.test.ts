import { afterEach, expect, test } from "bun:test";
import { dayWords, momentWords, MONTHS, offsetWords } from "../../src/core/when";

const RealFormat = Intl.DateTimeFormat;
afterEach(() => { Intl.DateTimeFormat = RealFormat; });

test("QA m6: dates in English with the date always there, a time always with its zone's offset; whatever the language", () => {
  const at = Date.parse("2026-12-31T01:01:00Z");
  expect(dayWords(at, "Europe/Madrid")).toBe("31 Dec 2026");
  expect(momentWords(at, "Europe/Madrid")).toBe("31 Dec 2026, 02:01 UTC+1");
  expect(momentWords(at, "UTC")).toBe("31 Dec 2026, 01:01 UTC");
  expect(momentWords(Date.parse("2026-07-01T10:30:00Z"), "Europe/Madrid")).toBe("1 Jul 2026, 12:30 UTC+2");
  // Its day where it is told: the zone decides the date too.
  expect(dayWords(at, "America/New_York")).toBe("30 Dec 2026");
  expect(momentWords(at, "America/New_York")).toBe("30 Dec 2026, 20:01 UTC-5");
  // Offsets of half and three quarters of an hour, and past twelve.
  expect(momentWords(at, "Asia/Kolkata")).toBe("31 Dec 2026, 06:31 UTC+5:30");
  expect(momentWords(at, "Asia/Kathmandu")).toBe("31 Dec 2026, 06:46 UTC+5:45");
  expect(momentWords(at, "Pacific/Kiritimati")).toBe("31 Dec 2026, 15:01 UTC+14");
  // Midnight is 00, never 24.
  expect(momentWords(Date.parse("2026-12-31T00:00:00Z"), "UTC")).toBe("31 Dec 2026, 00:00 UTC");
  // An ISO string as the API gives it reads the same; one that can't be read says so rather than throwing.
  expect(momentWords("2026-12-31T01:01:00.000Z", "UTC")).toBe("31 Dec 2026, 01:01 UTC");
  expect(momentWords("not a date")).toBe("an unknown time");
  expect(dayWords(Number.NaN)).toBe("an unknown time");
});

test("CI (Linux ICU says Sept): every month's name comes from Household's own table, never the platform's data", () => {
  expect(MONTHS).toEqual(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);
  const days = MONTHS.map((_, month) => Date.UTC(2026, month, 15, 12, 0));
  const expected = MONTHS.map((name) => [`15 ${name} 2026`, `15 ${name} 2026, 12:00 UTC`]);
  expect(days.map((at) => [dayWords(at, "UTC"), momentWords(at, "UTC")])).toEqual(expected);
  // A platform whose month and zone names differ (Linux's ICU: "Sept"; another CLDR's zone abbreviations, another
  // language's words): the same words here, since only numbers are read from it.
  class OtherNames extends RealFormat {
    override formatToParts(date?: Date | number): Intl.DateTimeFormatPart[] {
      return super.formatToParts(date).map((part) => (part.type === "month" && !/^\d+$/.test(part.value) ? { ...part, value: "Sept" } : part.type === "timeZoneName" ? { ...part, value: "XYZT" } : part));
    }
    override format(date?: Date | number): string { return `${super.format(date)} Sept XYZT`; }
  }
  Intl.DateTimeFormat = OtherNames as unknown as typeof Intl.DateTimeFormat;
  expect(days.map((at) => [dayWords(at, "UTC"), momentWords(at, "UTC")])).toEqual(expected);
  expect(momentWords(Date.parse("2026-09-03T01:01:00Z"), "Europe/Madrid")).toBe("3 Sep 2026, 03:01 UTC+2");
});

test("a zone's offset as its name: UTC, whole hours, and minutes when it has them", () => {
  expect(offsetWords(0)).toBe("UTC");
  expect(offsetWords(60)).toBe("UTC+1");
  expect(offsetWords(-300)).toBe("UTC-5");
  expect(offsetWords(330)).toBe("UTC+5:30");
  expect(offsetWords(-570)).toBe("UTC-9:30");
  expect(offsetWords(825)).toBe("UTC+13:45");
});

test("QA m6 (GPT 6): a finite moment past what a Date holds gives the fallback, never a RangeError; the bounds themselves are dates", () => {
  const MAX = 8_640_000_000_000_000;
  expect(dayWords(MAX, "UTC")).toBe("13 Sep 275760");
  expect(dayWords(-MAX, "UTC")).toBe("20 Apr -271821"); // before the common era, as JavaScript counts it (1 BC is 0)
  expect(momentWords(MAX, "UTC")).toBe("13 Sep 275760, 00:00 UTC");
  for (const past of [MAX + 1, -MAX - 1, Number.MAX_VALUE]) {
    expect(dayWords(past)).toBe("an unknown time");
    expect(momentWords(past)).toBe("an unknown time");
  }
});
