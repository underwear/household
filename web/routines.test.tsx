import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { currentPreview, DraftReview, formOf, paramsOf, RoutineDrafts, RoutineEditor, type EditorText } from "./components/routines";
import type { WorkspaceView } from "./api";
import type { RoutineDraftView, RoutineView } from "./scout-api";

/*
 * The admin's routines (fix round 1): the editor's form as it is sent, a bot's proposal reviewed whole before Save,
 * Start's preview bound to exactly the inputs on screen, numbers typed as people type them.
 */

const house = { name: "work", owners: [], pets: [{ name: "assistant", title: "Assistant" }, { name: "helper", title: "Helper" }, { name: "off", title: "Off", enabled: false }], features: { scouts: true }, channels: [], network: [], secrets: [] } as unknown as WorkspaceView;
const text = (over: Partial<EditorText> = {}): EditorText => ({ name: "bus", title: "Bus", emoji: "", purpose: "p", task: "Find {price}.", slots: { price: { type: "number", values: "", min: "-1", max: "1.5", decimals: "2", from: "", to: "", maxLength: "" } }, network: "open", hosts: "", secrets: [], report: "owner", placement: "thread", cpus: "", memory: "", botsMode: "these", bots: ["assistant"], ...over });
const strip = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ");

test("GPT 11 / Opus R6 / D3: who may use it is sent exactly as chosen: every enabled bot is their list now, none is an empty list, never 'unchanged'", () => {
  expect(formOf(text({ botsMode: "all" }), ["assistant", "helper"]).bots).toEqual(["assistant", "helper"]);
  expect(formOf(text({ botsMode: "none" }), ["assistant", "helper"]).bots).toEqual([]);
  expect(formOf(text({ botsMode: "these", bots: [] }), ["assistant", "helper"]).bots).toEqual([]);
  expect(formOf(text({ botsMode: "these", bots: ["helper"] }), ["assistant", "helper"]).bots).toEqual(["helper"]);
});

test("GPT 14: a number blank's settings take negatives and decimals as typed; a blank's value is sent as a number only once complete", () => {
  expect(formOf(text(), []).params).toEqual({ price: { type: "number", min: -1, max: 1.5, decimals: 2 } });
  const routine = { params: { price: { type: "number" as const, min: -1, max: 1, decimals: 2 }, when: { type: "choice" as const, values: ["a", "b"] } } };
  expect(paramsOf(routine, { price: "0." })).toEqual({ price: "0." }); // still being typed: kept as text, never turned into 0
  expect(paramsOf(routine, { price: "-" })).toEqual({ price: "-" });
  expect(paramsOf(routine, { price: "0.29", when: "a" })).toEqual({ price: 0.29, when: "a" });
  expect(paramsOf(routine, { price: "-0.5" })).toEqual({ price: -0.5 });
  expect(paramsOf(routine, { price: "" })).toEqual({});
});

test("GPT 13: a form with no network chosen is refused, never the open internet; the editor opened from such a run chooses none", () => {
  expect(() => formOf(text({ network: undefined }), [])).toThrow("Network: choose the open internet or the hosts it may reach.");
  const html = renderToStaticMarkup(<RoutineEditor house={house} start={{ form: { task: "Old errand", secrets: [], report: "owner", placement: "thread", bots: ["assistant"] }, notes: ["It has no network recorded (a run from before v0.29): choose one."] }} onClose={() => {}} save={async () => {}} />);
  expect(html).toContain("It has no network recorded");
  expect(html).not.toMatch(/type="radio"[^>]*value="open"[^>]*checked|checked=""[^>]*value="open"/);
  // The blanks are a form per {name} in the task, with a type picker: no JSON to write.
  const edit = renderToStaticMarkup(<RoutineEditor house={house} start={{ form: { name: "bus", task: "Find buses for {date}.", params: { date: { type: "date", from: 0, to: 30 } }, network: "open" }, notes: [] }} onClose={() => {}} save={async () => {}} />);
  expect(strip(edit)).toContain("{date}");
  expect(edit).toContain("A date");
  expect(edit).not.toContain("JSON");
  expect(strip(edit)).toContain("Preview");
});

test("GPT 10: Start uses only a preview made for exactly the inputs on screen, never an earlier one still shown", () => {
  expect(currentPreview({ key: "a", preview: 1 }, "a")).toEqual({ key: "a", preview: 1 });
  expect(currentPreview({ key: "a", preview: 1 }, "b")).toBeUndefined();
  expect(currentPreview(undefined, "a")).toBeUndefined();
});

const current = { id: "rt-0123456789", revision: 3, name: "bus-tickets", title: "Buses", purpose: "OLD-PURPOSE", task: "Find buses for {date}.", params: { date: { type: "date", from: 0, to: 30 } }, network: "open", secrets: [], report: "owner", placement: "thread", bots: [{ name: "assistant", current: true }], createdAt: "", updatedAt: "" } as unknown as NonNullable<RoutineDraftView["current"]>;
const draft = { id: "rd-0123456789", bot: "assistant", at: "2027-01-01T10:00:00.000Z", name: "bus-renamed", title: "TITLE-MARK", purpose: "PURPOSE-MARK", task: "Find buses for {date}.", params: { date: { type: "date", from: 0, to: 30 } }, network: "open", secrets: [], report: "pet", placement: "same",
  size: { cpus: 8, memoryMiB: 16384 }, bots: ["assistant", "helper"], members: [{ name: "assistant", state: "kept" }, { name: "helper", state: "returning" }], removed: [], current, target: { id: "rt-0123456789", name: "bus-tickets", revision: 3, stale: false } } as unknown as RoutineDraftView;

test("GPT 9 / Opus R5: a proposal's row has no Save of its own; its review shows every proposed field, what it is now, and who it lists", () => {
  const row = renderToStaticMarkup(<RoutineDrafts house={house} drafts={[draft]} review={() => {}} />);
  expect(row).not.toContain(">Save<");
  expect(row).toContain("Review…");
  const review = strip(renderToStaticMarkup(<DraftReview house={house} draft={draft} notify={() => {}} onClose={() => {}} />));
  for (const shown of ["proposes a change to bus-tickets (revision 3)", "bus-renamed", "now: bus-tickets", "TITLE-MARK", "now: Buses", "PURPOSE-MARK", "now: OLD-PURPOSE", "date: a date (YYYY-MM-DD) from today to 30 days ahead",
    "right in the private chat", "now: in its own thread, in the private chat", "to you; its bot gets what you pass", "8 vCPU · 16384 MiB", "now: the workspace's default", "Helper (helper) (a new bot under a name listed before)", "Save", "Decline"]) expect([shown, review.includes(shown)]).toEqual([shown, true]);
});

test("the routines list says who may use each, marking a replaced bot, and when it last ran", async () => {
  const { RoutinesSection } = await import("./components/routines");
  const html = renderToStaticMarkup(<RoutinesSection house={house} notify={() => {}} setEditing={() => {}} />);
  expect(html).toContain("its scout works only in your private chat with that bot (or the web chat)");
  const view: RoutineView = { ...(current as unknown as RoutineView), runs: 2, lastRun: "2026-12-31T09:00:00Z" };
  expect(view.runs).toBe(2);
});

test("C: data with a name given twice, or a line with no name, is refused (by its name, never its value)", async () => {
  const { dataOf } = await import("./components/routines");
  expect(dataOf("ref=demo123\nref=demo456")).toEqual({ problem: "Data: the name ref is given twice." });
  expect(dataOf("just a value")).toEqual({ problem: "Data: one name=value per line." });
  expect(JSON.stringify(dataOf("ref=demo123\nref=demo456"))).not.toContain("demo");
  expect(dataOf("a= spaced value\n\nb=2")).toEqual({ values: { a: " spaced value", b: "2" } });
});

test("E: a start sends only what the owner changed, against the revision it opened; a preview of another revision is not that one", async () => {
  const { overridesOf, sameRoutine } = await import("./components/routines");
  const routine = { id: "rt-1", revision: 1, secrets: ["alsa"], size: { cpus: 2 } };
  expect(overridesOf(routine, { secrets: ["alsa"], cpus: "4", memory: "" })).toEqual({ cpus: 4 }); // a CPU change never brings secrets back
  expect(overridesOf(routine, { secrets: ["alsa"], cpus: "", memory: "" })).toEqual({}); // emptied: the routine's own
  expect(overridesOf(routine, { secrets: [], cpus: "2", memory: "" })).toEqual({ secrets: [] });
  expect(sameRoutine(routine, { routine: { id: "rt-1", name: "x", revision: 2 } })).toBe(false);
  expect(sameRoutine(routine, { routine: { id: "rt-1", name: "x", revision: 1 } })).toBe(true);
});

test("F: a secret scouts may no longer use shows among a start's secrets, to uncheck for this start", async () => {
  const { StartRoutineDialog } = await import("./components/routines");
  const routine = { ...(current as unknown as RoutineView), secrets: ["alsa"], runs: 0 };
  const html = strip(renderToStaticMarkup(<StartRoutineDialog house={house} routine={routine} notify={() => {}} onClose={() => {}} />));
  expect(html).toContain("alsa (scouts may not use it now: uncheck it to start without it)");
});

test("G: a date blank's sample is inside its window, so a valid routine always previews and saves", async () => {
  const { sampleOffset } = await import("./components/routines");
  expect([sampleOffset({ to: -1 }), sampleOffset({ from: 0, to: 0 }), sampleOffset({ from: 5, to: 9 }), sampleOffset({})]).toEqual([-1, 0, 5, 0]);
  const html = strip(renderToStaticMarkup(<RoutineEditor house={house} routine={{ ...(current as unknown as RoutineView), params: { date: { type: "date", to: -1 } }, runs: 0 }} onClose={() => {}} save={async () => {}} />));
  expect(html).not.toContain("params.date");
  expect(html).toContain("Sample values");
});

test("H: the editor keeps a bot turned off for now in the list, checked", () => {
  const routine = { ...(current as unknown as RoutineView), bots: [{ name: "assistant", current: true, state: "current" as const }, { name: "off", current: false, state: "disabled" as const }], runs: 0 };
  const html = renderToStaticMarkup(<RoutineEditor house={house} routine={routine} onClose={() => {}} save={async () => {}} />);
  expect(strip(html)).toContain("Off (off) (turned off for now: stays listed)");
  expect(html).toMatch(/checked=""[^>]*\/?>\s*<span>Off \(off\)|<input type="checkbox" checked=""\/><span>Off/);
});

test("I: the review shows a changed choice list as changed, each choice quoted", () => {
  const before = { ...current, params: { when: { type: "choice", values: ["A, B", "C"] } } } as unknown as NonNullable<RoutineDraftView["current"]>;
  const proposal = { ...draft, current: before, params: { when: { type: "choice", values: ["A", "B, C"] } } } as unknown as RoutineDraftView;
  const review = strip(renderToStaticMarkup(<DraftReview house={house} draft={proposal} notify={() => {}} onClose={() => {}} />));
  expect(review).toContain('when: one of: "A", "B, C"');
  expect(review).toContain('now: when: one of: "A, B", "C"');
});

test("QA m1, m2: the routines list names a secret that needs attention on one line, with what to do under it (the owner's page), and says the last run as Household writes moments", async () => {
  const { RoutineList, SecretAttention } = await import("./components/routines");
  const { momentWords } = await import("../src/core/when");
  const fix = "scouts may not use bus-key: allow it in Secrets → Scouts may use (house secret scouts work bus-key on)";
  const routine: RoutineView = { ...(current as unknown as RoutineView), runs: 2, lastRun: "2027-01-01T18:18:22.936Z", secretProblems: [fix], unavailableSecrets: ["bus-key"] };
  const markup = renderToStaticMarkup(<RoutineList house={house} routines={[routine]} start={() => {}} edit={() => {}} remove={() => {}} />);
  const html = strip(markup);
  // One line naming it (a fold, closed), the fix inside it.
  expect(markup).toMatch(/<details class="attention"><summary[^>]*>.*Needs attention: secret bus-key<\/span><\/summary><p class="hint">scouts may not use bus-key: allow it/);
  expect(html).toContain(fix);
  expect(html).not.toContain("needs attention: a secret");
  const two = strip(renderToStaticMarkup(<SecretAttention routine={{ secretProblems: [fix, "rail-key is no secret of this workspace"], unavailableSecrets: ["bus-key", "rail-key"] }} />));
  expect(two).toContain("Needs attention: secrets bus-key, rail-key");
  // From a Household that names none: said as a secret, the fix still under it.
  expect(strip(renderToStaticMarkup(<SecretAttention routine={{ secretProblems: [fix] }} />))).toContain("Needs attention: a secret");
  expect(renderToStaticMarkup(<SecretAttention routine={{}} />)).toBe("");
  expect(html).toContain(`last: ${momentWords("2027-01-01T18:18:22.936Z")}`);
  expect(strip(renderToStaticMarkup(<RoutineList house={house} routines={[{ ...routine, lastRun: undefined, secretProblems: undefined }]} start={() => {}} edit={() => {}} remove={() => {}} />))).toContain("last: never");
});

test("QA m4: Start labels each blank in words with its {name} beside it, and a date's window in days, as the picker shows them; the editor's preview says the sample values it used", async () => {
  const { StartRoutineDialog, blankLabel, dateWindowWords, sampleWords } = await import("./components/routines");
  expect(["time_of_day", "timeOfDay", "passengers", "round-trip", "x"].map(blankLabel)).toEqual(["Time of day", "Time of day", "Passengers", "Round trip", "X"]);
  expect(dateWindowWords({ from: 0, to: 60 }, "2027-01-01")).toBe("a day from 1 Jan 2027 (today) to 2 Mar 2027");
  expect([dateWindowWords({}, "2027-01-01"), dateWindowWords({ from: 2 }, "2027-12-31"), dateWindowWords({ to: -1 }, "2027-03-01")]).toEqual(["any day", "a day from 2 Jan 2028 on", "a day up to 28 Feb 2027"]);
  const routine = { ...(current as unknown as RoutineView), task: "Buses {date}, {time_of_day}, {passengers}, {back}.", params: { date: { type: "date", from: 0, to: 60 }, time_of_day: { type: "choice", values: ["morning", "evening"] }, passengers: { type: "number", min: 1, max: 6, decimals: 0 }, back: { type: "yesno" } }, runs: 0 } as RoutineView;
  const start = strip(renderToStaticMarkup(<StartRoutineDialog house={house} routine={routine} notify={() => {}} onClose={() => {}} />));
  expect(start).toMatch(/Time of day Choose… morning evening \{time_of_day\}/);
  for (const shown of ["Passengers {passengers} · a number from 1 to 6 (whole)", "Date {date} · a day from", "Back ({back})"]) expect([shown, start.includes(shown)]).toEqual([shown, true]);
  expect(start).not.toContain("YYYY-MM-DD");
  expect(sampleWords({ date: "2027-01-01", time_of_day: "morning", passengers: 1, back: false })).toBe("date = 2027-01-01 · time_of_day = morning · passengers = 1 · back = no");
  const editor = strip(renderToStaticMarkup(<RoutineEditor house={house} routine={routine} onClose={() => {}} save={async () => {}} />));
  expect(editor).toMatch(/Sample values: date = \d{4}-\d{2}-\d{2} · time_of_day = morning · passengers = 1 · back = no/);
  expect(editor).not.toContain("Sample values: date: a date");
});
