import { expect, test } from "bun:test";
import { checkRoutine, parseParams, parseRoutineForm, renderTask, routineLine, slotWords, todayIn, type RoutineFields, type Slot } from "../../src/core/routines";

const base: RoutineFields = {
  name: "bus-tickets", title: "Bus tickets", purpose: "Find bus tickets for a given day.",
  task: "Find bus tickets for {date}, in the {time_of_day}, under {price} euros; baggage: {bag}. Note: {note}",
  params: { date: { type: "date", from: 0, to: 30 }, time_of_day: { type: "choice", values: ["morning", "evening"] }, price: { type: "number", min: 0, max: 100, decimals: 2 }, bag: { type: "yesno" }, note: { type: "text", maxLength: 20 } },
  network: "open", secrets: [], report: "owner", placement: "thread",
};
const today = "2027-01-01";

test("every slot type takes only its domain; each value as the task shows it", () => {
  const values = parseParams(base.params, { date: "2027-01-05", time_of_day: "morning", price: 0.29, bag: true, note: "window seat" }, today);
  expect(values).toEqual({ date: "2027-01-05 (Tuesday)", time_of_day: "morning", price: "0.29", bag: "yes", note: "window seat" });
  expect(renderTask(base.task, values)).toBe("Find bus tickets for 2027-01-05 (Tuesday), in the morning, under 0.29 euros; baggage: yes. Note: window seat");
  const ok = { date: "2027-01-05", time_of_day: "morning", price: 1, bag: false, note: "x" };
  for (const [slot, value, words] of [
    ["time_of_day", "night", 'params.time_of_day: one of: "morning", "evening"'],
    ["time_of_day", 1, "params.time_of_day: one of"],
    ["price", 0.295, "params.price: a number from 0.00 to 100.00 (at most 2 decimals)"],
    ["price", 101, "params.price"], ["price", "1", "params.price"], ["price", Number.NaN, "params.price"],
    ["date", "2027-02-30", "params.date: a date (YYYY-MM-DD) from today to 30 days ahead"], ["date", "2026-12-31", "params.date"], ["date", "2027-02-01", "params.date"], ["date", "5 Jan", "params.date"],
    ["bag", "yes", "params.bag: true or false"],
    ["note", "a\nb", "params.note: text on one line"], ["note", "a\u2028b", "params.note"], ["note", "a\rb", "params.note"], ["note", "x".repeat(21), "params.note"], ["note", "  ", "params.note"],
  ] as const) expect(() => parseParams(base.params, { ...ok, [slot]: value }, today)).toThrow(words);
  // Exactly the declared keys, each a primitive.
  expect(() => parseParams(base.params, { ...ok, extra: 1 }, today)).toThrow("params: extra is no slot of this routine");
  expect(() => parseParams(base.params, { ...ok, note: { nested: "x" } }, today)).toThrow("params.note");
  const { note: _, ...missing } = ok;
  expect(() => parseParams(base.params, missing, today)).toThrow("params.note is missing");
  expect(() => parseParams(base.params, [ok], today)).toThrow("params: an object");
});

test("a date window counts from today where Household keeps its time, across midnight and daylight saving", () => {
  // 23:30 UTC on 31 December is already 1 January in Madrid: its window starts on the 1st there.
  const now = Date.parse("2026-12-31T23:30:00Z");
  expect(todayIn("UTC", now)).toBe("2026-12-31");
  expect(todayIn("Europe/Madrid", now)).toBe("2027-01-01");
  const slot: Record<string, Slot> = { day: { type: "date", from: 0, to: 1 } };
  expect(() => parseParams(slot, { day: "2026-12-31" }, todayIn("Europe/Madrid", now))).toThrow("params.day");
  expect(parseParams(slot, { day: "2027-01-02" }, todayIn("Europe/Madrid", now))).toEqual({ day: "2027-01-02 (Saturday)" });
  // A window over the spring change (Madrid, 28 March 2027) is calendar days: no hour lost or gained.
  const spring = todayIn("Europe/Madrid", Date.parse("2027-03-27T22:30:00Z"));
  expect(spring).toBe("2027-03-27");
  expect(parseParams(slot, { day: "2027-03-28" }, spring)).toEqual({ day: "2027-03-28 (Sunday)" });
  expect(() => parseParams(slot, { day: "2027-03-29" }, spring)).toThrow("params.day");
});

test("a value is rendered once: braces in it stay text, never another slot", () => {
  expect(renderTask("A {a} and {b}", { a: "{b}", b: "B" })).toBe("A {b} and B");
});

test("a routine's fields: braces only around declared slots, every slot used, the fixed part a bot's task, nothing hidden", () => {
  expect(checkRoutine(base)).toBe(base);
  expect(() => checkRoutine({ ...base, task: `${base.task} {other}` })).toThrow("task: {other} is no slot of params");
  expect(() => checkRoutine({ ...base, params: { ...base.params, unused: { type: "yesno" } } })).toThrow("params: slot unused is not in the task");
  expect(() => checkRoutine({ ...base, task: `${base.task} {Not-a-slot}` })).toThrow("task: braces stand only around a slot's name");
  expect(() => checkRoutine({ ...base, task: `${base.task} {` })).toThrow("braces");
  expect(() => checkRoutine({ ...base, task: `${"x".repeat(1001)} {date}{time_of_day}{price}{bag}{note}` })).toThrow("at most 10 lines and 1000 characters besides its slots");
  expect(() => checkRoutine({ ...base, task: `${"line\n".repeat(10)}{date}{time_of_day}{price}{bag}{note}` })).toThrow("at most 10 lines");
  expect(() => checkRoutine({ ...base, title: "Bus\u200Btickets" })).toThrow("hides or reorders text (U+200B)");
  expect(() => checkRoutine({ ...base, params: { ...base.params, time_of_day: { type: "choice", values: ["a", "a"] } } })).toThrow("a value is listed twice");
  expect(() => checkRoutine({ ...base, params: { ...base.params, price: { type: "number", min: 0.5, max: 1, decimals: 0 } } })).toThrow("slot price: min is at most max");
  expect(() => checkRoutine({ ...base, params: { ...base.params, date: { type: "date", from: 5, to: 1 } } })).toThrow("from is at most to");
});

test("the form: strict, its defaults filled; a choice with braces, a line break in a one-line field, a network a bot could not ask for: refused", () => {
  const form = parseRoutineForm({ name: "bus", title: "Bus", purpose: "p", task: "Go", network: "open" });
  expect(form).toEqual({ name: "bus", title: "Bus", purpose: "p", task: "Go", network: "open", params: {}, secrets: [], report: "owner", placement: "thread" } as never);
  expect(() => parseRoutineForm({ name: "bus", title: "Bus", purpose: "p", task: "Go" })).toThrow("network: \"open\"");
  expect(() => parseRoutineForm({ name: "bus", title: "Bus", purpose: "p", task: "Go", network: "open", extra: 1 })).toThrow("extra");
  expect(() => parseRoutineForm({ ...base, params: { ...base.params, time_of_day: { type: "choice", values: ["{a}", "b"] } } })).toThrow("a choice: no braces");
  expect(() => parseRoutineForm({ ...base, params: { ...base.params, time_of_day: { type: "choice", values: ["a", "b"], more: 1 } } })).toThrow();
  expect(() => parseRoutineForm({ ...base, title: "Bus\ntickets" })).toThrow("title: one line");
  expect(() => parseRoutineForm({ ...base, purpose: "a\u2029b" })).toThrow("purpose: one line");
  expect(() => parseRoutineForm({ ...base, network: "all-ports" })).toThrow();
  // And as a bot's request, whatever reaches the check: every port is the owner's own start only.
  expect(() => checkRoutine({ ...base, network: "all-ports" as never })).toThrow("\"all-ports\" is for your human's own start only");
  expect(() => parseRoutineForm({ ...base, network: ["192.168.1.10"] })).toThrow("is an address");
  expect(() => parseRoutineForm({ ...base, network: ["localhost"] })).toThrow("this machine or the local network");
  expect(() => parseRoutineForm({ ...base, network: ["*"] })).toThrow("the whole internet");
  // A host is one line, refused before it is trimmed (a bot's scout_spawn alike).
  expect(() => parseRoutineForm({ ...base, network: ["example.com\n"] })).toThrow("network: each host is on one line");
  expect(() => parseRoutineForm({ ...base, network: ["example.com\u2028"] })).toThrow("network: each host is on one line");
  expect(() => parseRoutineForm({ ...base, secrets: ["a", "a"] })).toThrow("a name is listed twice");
  expect(() => parseRoutineForm({ ...base, secrets: Array.from({ length: 9 }, (_, i) => `s${i}`) })).toThrow("at most 8");
  expect(() => parseRoutineForm({ ...base, params: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`s${i}`, { type: "yesno" }])) })).toThrow();
});

test("the card's routine line: Household's fixed label, the name and revision only, escaped", () => {
  expect(routineLine({ name: "bus-tickets", revision: 3 })).toBe("🔁 Household routine: <code>bus-tickets</code> · revision 3");
  expect(routineLine({ name: "<b>x</b>", revision: 1.5 })).toBe("🔁 Household routine: <code>&lt;b&gt;x&lt;/b&gt;</code> · revision 1");
  expect(slotWords({ type: "date", from: 0, to: 30 })).toBe("a date (YYYY-MM-DD) from today to 30 days ahead");
});
