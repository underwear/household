import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { nextRestart } from "../../src/app/lifecycle";
import { pluginLib } from "../../src/app/plugin-host";
import { HouseholdError } from "../../src/core/errors";
import { DEFAULT_LIFECYCLE, lifecycleCron, type PetLifecycle } from "../../src/core/lifecycle";
import { scheduleLocal, scheduleNext } from "../../src/infra/schedule";
import { cronRows } from "../cron-rows";
import { SqliteStore } from "../../src/infra/sqlite-store";

/*
 * Household's one reading of a schedule (p5-design.md §3.5, D8): `lib.schedule` for plugins, the same two functions for
 * core's scheduled tasks (`CronStore`) and scheduled restarts (`Lifecycles`), cron-parser pinned exactly behind them.
 */

const AFTER = Date.parse("2026-11-05T12:00:00Z");
const { schedule } = pluginLib();

test("next: the first instant after a time, in the household's zone, as UTC; local: a local datetime's instant", () => {
  expect(schedule.next("0 9 * * 1-5", "Europe/Madrid", AFTER)).toBe("2026-11-06T08:00:00.000Z");
  expect(schedule.next("*/15 * * * *", "UTC", AFTER)).toBe("2026-11-05T12:15:00.000Z");
  // Across a change of the clocks: Madrid leaves summer time on 2026-10-25, 02:30 coming twice (the first one, summer time).
  expect(schedule.next("30 2 * * *", "Europe/Madrid", Date.parse("2026-10-24T12:00:00Z"))).toBe("2026-10-25T00:30:00.000Z");
  expect(schedule.local("2026-11-06T09:00", "Europe/Madrid")).toBe("2026-11-06T08:00:00.000Z");
  expect(schedule.local("2026-11-06T09:00:30.5", "UTC")).toBe("2026-11-06T09:00:30.500Z");
});

test("refusals are a lib.userError in the words scheduled tasks have always used", () => {
  const refused = (fn: () => unknown, words: string) => {
    let error: unknown;
    try { fn(); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(HouseholdError);
    expect((error as Error).message).toBe(words);
  };
  const FIELDS = "cron must have five fields: minute hour day-of-month month day-of-week";
  const INVALID = "Invalid cron schedule or IANA timezone (e.g. Europe/Madrid)";
  refused(() => schedule.next("H 9 * * *", "UTC", AFTER), FIELDS);
  refused(() => schedule.next("0 0 9 * * *", "UTC", AFTER), FIELDS);
  refused(() => schedule.next("0 9 * *", "UTC", AFTER), FIELDS);
  refused(() => schedule.next(42 as unknown as string, "UTC", AFTER), FIELDS);
  refused(() => schedule.next("0 9 * * *", "Mars/Olympus", AFTER), INVALID);
  refused(() => schedule.next("0 9 * * *", "UTC", Number.NaN), INVALID);
  refused(() => schedule.next("0 0 31 2 *", "UTC", AFTER), INVALID);
  refused(() => schedule.next("0 0 1W * *", "UTC", AFTER), INVALID);
  refused(() => schedule.next("61 * * * *", "UTC", AFTER), INVALID);
  refused(() => schedule.local("tomorrow", "UTC"), "Invalid local date");
  refused(() => schedule.local("2026-11-06T09:00", "Mars/Olympus"), "Invalid local date");
});

test("a hostile expression is answered, or refused, within a bound", () => {
  const hostile = [
    "0 0 29 2 *", "0 0 29 2 1", "59 23 31 12 *", "0 0 L 2 *", "0 0 * * 5L", "0 0 * * 1#5", "0 0 30 2 *", "0 0 31 4,6,9,11 *",
    "0-59 0-23 1-31 1-12 0-7", "*/1 */1 */1 */1 */1", `${Array.from({ length: 60 }, (_, i) => i).join(",")} * * * *`, `0 0 ${"1,".repeat(30)}31 * *`,
    "0 0 29 2 0", "59 23 29 2 *",
  ];
  for (const cron of hostile) {
    const started = performance.now();
    try { schedule.next(cron, "Pacific/Chatham", AFTER); } catch (error) { expect(error).toBeInstanceOf(HouseholdError); }
    expect([cron, performance.now() - started < 1000]).toEqual([cron, true]);
  }
});

test("Lifecycles read a schedule as lib.schedule does: the same instant, the same refusal", () => {
  const lifecycles: PetLifecycle[] = [DEFAULT_LIFECYCLE, { ...DEFAULT_LIFECYCLE, every: "weekly", weekday: "sunday", at: "23:30" }, { ...DEFAULT_LIFECYCLE, every: "monthly", day: 31, at: "02:30" }];
  for (const lifecycle of lifecycles) for (const zone of ["UTC", "Europe/Madrid", "America/New_York", "Pacific/Chatham"]) {
    for (const after of [AFTER, Date.parse("2026-03-29T00:30:00Z"), Date.parse("2026-10-25T00:30:00Z")]) {
      expect(nextRestart(lifecycle, zone, after)).toBe(Date.parse(schedule.next(lifecycleCron(lifecycle), zone, after)));
    }
  }
  // A zone no one knows: refused in lib.schedule's words, not the parser's.
  expect(() => nextRestart(DEFAULT_LIFECYCLE, "Mars/Olympus", AFTER)).toThrow("Invalid cron schedule or IANA timezone (e.g. Europe/Madrid)");
});

test("scheduled tasks (the plugin, through lib.schedule) read a schedule with the same two functions", () => {
  const store = new SqliteStore(":memory:");
  try {
    const crons = cronRows(store, { timezone: "Europe/Madrid" });
    const repeating = crons.create("work", "a", { name: "Morning", body: "Review.", cron: "0 9 * * 1-5" }, AFTER);
    expect(repeating.at).toBe(scheduleNext("0 9 * * 1-5", "Europe/Madrid", AFTER));
    const once = crons.create("work", "a", { name: "Once", body: "Check.", at: "2026-11-06T09:00" }, AFTER);
    expect(once.at).toBe(scheduleLocal("2026-11-06T09:00", "Europe/Madrid"));
    expect(() => crons.create("work", "a", { name: "Bad", body: "x", cron: "H 9 * * *" }, AFTER)).toThrow("cron must have five fields");
  } finally { store.close(); }
});

test("cron-parser is imported in one place only, and pinned exactly, its luxon too", () => {
  const importers: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx|mjs|js)$/.test(name) && /from\s+["']cron-parser["']|import\(\s*["']cron-parser["']/.test(readFileSync(path, "utf8"))) importers.push(path);
    }
  };
  walk(join(import.meta.dir, "../../src"));
  walk(join(import.meta.dir, "../../web"));
  expect(importers.map((path) => path.slice(path.lastIndexOf("/src/") + 1))).toEqual(["src/infra/schedule.ts"]);
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8")) as { dependencies: Record<string, string>; overrides?: Record<string, string> };
  expect(manifest.dependencies["cron-parser"]).toMatch(/^\d+\.\d+\.\d+$/);
  // And its zone maths (luxon, which it asks for under a range), held to one exact version.
  expect(manifest.overrides?.luxon).toMatch(/^\d+\.\d+\.\d+$/);
});
