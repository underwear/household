import { expect, test } from "bun:test";
import { dayWords, momentWords } from "../../src/core/when";

test("QA m6: dates in English with the date always there, a time always with its zone named; whatever the language", () => {
  const at = Date.parse("2026-12-31T01:01:00Z");
  expect(dayWords(at, "Europe/Madrid")).toBe("31 Dec 2026");
  expect(momentWords(at, "Europe/Madrid")).toBe("31 Dec 2026, 02:01 CET");
  expect(momentWords(at, "UTC")).toBe("31 Dec 2026, 01:01 UTC");
  expect(momentWords(Date.parse("2026-07-01T10:30:00Z"), "Europe/Madrid")).toBe("1 Jul 2026, 12:30 CEST");
  // Its day where it is told: the zone decides the date too.
  expect(dayWords(at, "America/New_York")).toBe("30 Dec 2026");
  // An ISO string as the API gives it reads the same; one that can't be read says so rather than throwing.
  expect(momentWords("2026-12-31T01:01:00.000Z", "UTC")).toBe("31 Dec 2026, 01:01 UTC");
  expect(momentWords("not a date")).toBe("an unknown time");
  expect(dayWords(Number.NaN)).toBe("an unknown time");
});

test("QA m6 (GPT 6): a finite moment past what a Date holds gives the fallback, never a RangeError; the bounds themselves are dates", () => {
  const MAX = 8_640_000_000_000_000;
  expect(dayWords(MAX, "UTC")).toBe("13 Sep 275760");
  expect(dayWords(-MAX, "UTC")).toMatch(/^20 Apr \d+$/); // a date (its era aside), not the fallback
  for (const past of [MAX + 1, -MAX - 1, Number.MAX_VALUE]) {
    expect(dayWords(past)).toBe("an unknown time");
    expect(momentWords(past)).toBe("an unknown time");
  }
});
