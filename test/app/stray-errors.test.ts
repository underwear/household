import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { HouseholdError } from "../../src/core/errors";
import { redactSecrets } from "../../src/core/redact";
import { CRASH_LOOP_LINE, DETAILS_CUT, DETAILS_MAX, guardStrayErrors, strayErrorsLine, type StrayErrorOptions } from "../../src/app/stray-errors";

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

test("a secret in the stack frames is taken out too", () => {
  const { events, lines } = guarded();
  const error = new Error("x");
  error.stack = `Error: x\n    at f (/p/${SECRET}.ts:1:1)`;
  events.emit("unhandledRejection", error);
  events.emit("uncaughtException", error);
  expect(lines).toHaveLength(2);
  for (const line of lines) expect(line).toEndWith(": Error: x (at f (/p/[redacted].ts:1:1)); Household runs on");
  expect(lines.join("\n")).not.toContain(SECRET);
});

test("an error's words and frames are cut to about 2 KB, marked, and redacted before the cut: no part of a secret across it is left", () => {
  const { events, lines } = guarded();
  // The details are `Error: <message> (<frames>)`: the secret begins 15 characters before where the cut falls.
  const at = DETAILS_MAX - DETAILS_CUT.length - 15 - "Error: ".length;
  const error = new Error(`${"a".repeat(at)}${SECRET}${"b".repeat(10_000)}`);
  events.emit("uncaughtException", error);
  const details = /^an unexpected error \(ref [0-9a-f]+, an exception nothing caught\): (.*); Household runs on$/s.exec(lines[0]!)![1]!;
  expect(details).toHaveLength(DETAILS_MAX);
  expect(details).toEndWith(DETAILS_CUT);
  expect(details).toStartWith(`Error: ${"a".repeat(at)}[reda`);
  expect(lines[0]).not.toContain(SECRET.slice(0, 8));
  // A short one is kept whole, unmarked.
  events.emit("uncaughtException", new Error("short"));
  expect(lines[1]).not.toContain(DETAILS_CUT);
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

test("uncaught exceptions: five a minute logged one by one, the rest of that minute one line with their count", () => {
  const { events, guard, lines, advance } = guarded({ limit: 100 });
  for (let each = 0; each < 8; each++) events.emit("uncaughtException", new Error(`number ${each}`));
  expect(lines.map((line) => line.match(/an exception nothing caught\): Error: (number \d)/)?.[1])).toEqual(["number 0", "number 1", "number 2", "number 3", "number 4"]);
  // Each kind has its own five.
  events.emit("unhandledRejection", new Error("rejected"));
  expect(lines[5]).toContain("a promise's rejection nothing handled): Error: rejected");
  advance(60_000);
  expect(lines[6]).toBe("3 more unexpected error(s) (exceptions nothing caught) in a minute, not logged one by one; Household runs on");
  expect(lines).toHaveLength(7);
  expect(guard.handled()).toBe(9);
});

test("once a crash loop stops the daemon, errors are only counted, and the count is said as it exits", async () => {
  const { events, guard, lines, exits, stops } = guarded();
  for (let each = 0; each < 6; each++) events.emit("uncaughtException", new Error("again"));
  // Five one by one, the sixth counted, then the loop said.
  expect(lines.filter((line) => line.includes("an exception nothing caught"))).toHaveLength(5);
  expect(lines.at(-1)).toBe(CRASH_LOOP_LINE);
  const before = lines.length;
  for (let each = 0; each < 20; each++) events.emit("uncaughtException", new Error("while stopping"));
  for (let each = 0; each < 3; each++) events.emit("unhandledRejection", new Error("while stopping"));
  expect(lines).toHaveLength(before);
  expect(guard.handled()).toBe(29);
  await settle();
  stops[0]!();
  await settle();
  expect(exits).toEqual([1]);
  expect(lines.slice(before)).toEqual([
    "1 more unexpected error(s) (exceptions nothing caught) in a minute, not logged one by one; Household runs on",
    "23 more unexpected error(s) while Household stopped, not logged one by one",
  ]);
  // The stop path's own removal of the guard says nothing twice.
  guard.remove();
  expect(lines).toHaveLength(before + 2);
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

test("while Household starts: every error is logged, redacted, and ends it with 1; a plugin's is first recorded as its death", () => {
  const died: string[] = [];
  const { events, lines, exits } = guarded({ started: () => false, attribute: (error) => ((error as Error).message.includes("notes") ? "notes" : undefined), died: (id) => died.push(id), startFailed: () => died.push("(core's)") });
  events.emit("uncaughtException", new Error(`notes broke with ${SECRET}`));
  expect(died).toEqual(["notes"]);
  expect(lines[0]).toMatch(/^an unexpected error while Household starts from plugin notes's code \(ref [0-9a-f]+, an exception nothing caught\): Error: notes broke with \[redacted\] \(at .+\); Household stops$/);
  events.emit("unhandledRejection", new Error("core broke"));
  expect(lines[1]).toMatch(/^an unexpected error while Household starts \(ref [0-9a-f]+, a promise's rejection nothing handled\): Error: core broke/);
  // Core's own error: no plugin in its start is blamed (the marker's pids cleared).
  expect([exits, died]).toEqual([[1, 1], ["notes", "(core's)"]]);
});

test("once started: a plugin's error is one line, redacted, that plugin failed with its ref; it counts toward no crash loop", async () => {
  const failed: [string, string | undefined][] = [];
  const kept: string[][] = [];
  const { events, lines, exits, stops } = guarded({ started: () => true, attribute: (error) => ((error as Error).message.includes("notes") ? "notes" : undefined), failPlugin: (id, ref) => failed.push([id, ref]), exiting: (attributed) => kept.push([...attributed]) });
  events.emit("unhandledRejection", new Error(`notes broke with ${SECRET}`));
  expect(lines).toHaveLength(1);
  const ref = /\(ref ([0-9a-f]+),/.exec(lines[0]!)![1];
  expect(lines[0]).toMatch(/^an unexpected error from plugin notes's code \(ref [0-9a-f]+, a promise's rejection nothing handled\): Error: notes broke with \[redacted\] \(at .+\); the plugin is turned off, Household runs on$/);
  expect(failed).toEqual([["notes", ref]]);
  for (let each = 0; each < 6; each++) events.emit("uncaughtException", new Error("notes again"));
  await settle();
  expect([stops.length, exits]).toEqual([0, []]);
  // An unattributed crash loop still stops Household, and the breaker is told which plugins errors named meanwhile.
  for (let each = 0; each < 6; each++) events.emit("uncaughtException", new Error("core broke"));
  await settle();
  expect(stops).toHaveLength(1);
  expect(kept).toEqual([["notes"]]);
});
