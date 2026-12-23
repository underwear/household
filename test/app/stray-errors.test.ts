import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { HouseholdError } from "../../src/core/errors";
import { redactSecrets } from "../../src/core/redact";
import { CRASH_LOOP_LINE, guardStrayErrors, strayErrorsLine, type StrayErrorOptions } from "../../src/app/stray-errors";

const SECRET = "correct-horse-battery-staple";

/** A guard on an emitter of its own, with a clock and timers the test moves. */
function guarded(more: Partial<StrayErrorOptions> = {}) {
  const events = new EventEmitter();
  const lines: string[] = [];
  const exits: number[] = [];
  let at = 0;
  let timers: { due: number; fn: () => void; cancelled: boolean }[] = [];
  const stops: (() => void)[] = [];
  const guard = guardStrayErrors({
    events,
    log: (line) => lines.push(line),
    redact: (text) => redactSecrets(text, [SECRET]),
    stop: () => new Promise<void>((resolve) => stops.push(resolve)),
    exit: (code) => exits.push(code),
    now: () => at,
    schedule: (fn, ms) => { const timer = { due: at + ms, fn, cancelled: false }; timers.push(timer); return () => { timer.cancelled = true; }; },
    ...more,
  });
  const advance = (ms: number) => {
    at += ms;
    const due = timers.filter((timer) => !timer.cancelled && timer.due <= at);
    timers = timers.filter((timer) => !due.includes(timer));
    for (const timer of due) timer.fn();
  };
  return { events, guard, lines, exits, stops, advance };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a rejection nothing handled is logged under a ref with its kind and its words redacted, and nothing stops", async () => {
  const { events, guard, lines, exits, stops } = guarded();
  events.emit("unhandledRejection", new TypeError(`fetch failed with the password ${SECRET}`));
  events.emit("unhandledRejection", `a bare value with ${SECRET}`);
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatch(/^an unexpected error \(ref [0-9a-f]+, a promise's rejection nothing handled\): TypeError: fetch failed with the password \[redacted\] \(at .+\); Household runs on$/);
  expect(lines[1]).toMatch(/^an unexpected error \(ref [0-9a-f]+, a promise's rejection nothing handled\): a value thrown: a bare value with \[redacted\]; Household runs on$/);
  expect(lines.join("\n")).not.toContain(SECRET);
  expect(guard.handled()).toBe(2);
  await settle();
  expect([stops.length, exits]).toEqual([0, []]);
});

test("when the error's words cannot be redacted, the line has its kind and why, never its words", () => {
  const { events, lines } = guarded({ redact: () => { throw new HouseholdError("the saved secrets cannot be read"); } });
  events.emit("unhandledRejection", new RangeError(`out of range: ${SECRET}`));
  events.emit("uncaughtException", { toString: () => { throw new Error("no text"); } });
  expect(lines[0]).toEndWith("RangeError; details withheld: the saved secrets cannot be read]; Household runs on");
  expect(lines[1]).toEndWith("[an error; details withheld: the saved secrets cannot be read]; Household runs on");
  expect(lines.join("\n")).not.toContain(SECRET);
});

test("rejections: five a minute logged one by one, the rest of that minute one line with their count, said when the minute ends", () => {
  const { events, guard, lines, advance } = guarded();
  for (let each = 0; each < 8; each++) events.emit("unhandledRejection", new Error(`number ${each}`));
  expect(lines.map((line) => line.match(/: Error: (number \d)/)?.[1])).toEqual(["number 0", "number 1", "number 2", "number 3", "number 4"]);
  advance(59_999);
  expect(lines).toHaveLength(5);
  advance(1);
  expect(lines[5]).toBe("3 more unexpected error(s) (promise rejections nothing handled) in a minute, not logged one by one; Household runs on");
  // A new minute: one by one again.
  events.emit("unhandledRejection", new Error("number 8"));
  expect(lines[6]).toContain("Error: number 8");
  expect(guard.handled()).toBe(9);
  // Counted and unsaid when the guard is removed: said then.
  for (let each = 0; each < 6; each++) events.emit("unhandledRejection", new Error("again"));
  expect(lines).toHaveLength(11);
  guard.remove();
  expect(lines[11]).toStartWith("2 more unexpected error(s)");
});

test("an uncaught exception is logged and the daemon runs on; five within a minute stop nothing", async () => {
  const { events, guard, lines, exits, stops } = guarded();
  for (let each = 0; each < 5; each++) events.emit("uncaughtException", new Error(`thrown with ${SECRET}`));
  expect(lines).toHaveLength(5);
  expect(lines.every((line) => /^an unexpected error \(ref [0-9a-f]+, an exception nothing caught\): Error: thrown with \[redacted\]/.test(line))).toBe(true);
  expect(guard.handled()).toBe(5);
  await settle();
  expect([stops.length, exits]).toEqual([0, []]);
});

test("six uncaught exceptions within a minute: said once, the daemon's stop runs, then it exits with 1", async () => {
  const { events, lines, exits, stops, advance } = guarded();
  for (let each = 0; each < 6; each++) { if (each) advance(10_000); events.emit("uncaughtException", new Error("again")); }
  expect(lines.filter((line) => line === CRASH_LOOP_LINE)).toHaveLength(1);
  await settle();
  expect([stops.length, exits]).toEqual([1, []]); // the stop runs; no exit until it is done
  events.emit("uncaughtException", new Error("once more")); // a seventh asks for no second stop
  stops[0]!();
  await settle();
  expect(exits).toEqual([1]);
  expect(stops).toHaveLength(1);
  expect(lines.filter((line) => line === CRASH_LOOP_LINE)).toHaveLength(1);
});

test("a stop for a crash loop that hangs still ends in an exit with 1 once its time is up", async () => {
  const { events, exits, stops, advance } = guarded();
  for (let each = 0; each < 6; each++) events.emit("uncaughtException", new Error("again"));
  await settle();
  expect(stops).toHaveLength(1);
  advance(4_999);
  await settle();
  expect(exits).toEqual([]);
  advance(1);
  await settle();
  expect(exits).toEqual([1]);
});

test("a stop that fails exits with 1 too", async () => {
  const { events, exits } = guarded({ stop: () => Promise.reject(new Error("could not stop")) });
  for (let each = 0; each < 6; each++) events.emit("uncaughtException", new Error("again"));
  await settle();
  expect(exits).toEqual([1]);
});

test("six uncaught exceptions spread over more than a minute stop nothing", async () => {
  const { events, lines, exits, stops, advance } = guarded();
  for (let each = 0; each < 6; each++) { events.emit("uncaughtException", new Error("again")); advance(12_100); }
  for (let each = 0; each < 6; each++) { events.emit("uncaughtException", new Error("again")); advance(12_100); }
  await settle();
  expect(lines.filter((line) => line === CRASH_LOOP_LINE)).toEqual([]);
  expect([stops.length, exits]).toEqual([0, []]);
});

test("removed, the guard listens no more: the process's own handling applies again", () => {
  const { events, guard, lines } = guarded();
  expect([events.listenerCount("unhandledRejection"), events.listenerCount("uncaughtException")]).toEqual([1, 1]);
  guard.remove();
  expect([events.listenerCount("unhandledRejection"), events.listenerCount("uncaughtException")]).toEqual([0, 0]);
  expect(() => events.emit("uncaughtException", new Error("unheard"))).not.toThrow();
  expect(lines).toEqual([]);
});

test("a log that fails costs the daemon nothing", () => {
  const { events, guard } = guarded({ log: () => { throw new Error("disk full"); } });
  expect(() => events.emit("unhandledRejection", new Error("x"))).not.toThrow();
  expect(() => events.emit("uncaughtException", new Error("x"))).not.toThrow();
  expect(guard.handled()).toBe(2);
});

test("status and doctor say the count in words", () => {
  expect(strayErrorsLine(3)).toBe("3 unexpected error(s) since Household started, each in its log under a ref; it runs on");
});
