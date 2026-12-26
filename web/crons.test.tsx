import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { BotCrons, cronInWords, relative, whenIn } from "./components/bot-crons";
import { TimezoneSettings } from "./components/timezone-settings";

test("a common cron expression in words; any other stays as it is (null)", () => {
  expect(cronInWords("0 9 * * *")).toBe("Every day at 09:00");
  expect(cronInWords("30 7 * * 1-5")).toBe("Weekdays at 07:30");
  expect(cronInWords("0 10 * * 6,0")).toBe("Weekends at 10:00");
  expect(cronInWords("30 22 * * 0")).toBe("Every Sunday at 22:30");
  expect(cronInWords("0 8 1 * *")).toBe("Monthly on day 1 at 08:00");
  expect(cronInWords("*/15 * * * *")).toBe("Every 15 minutes");
  expect(cronInWords("5 * * * *")).toBe("Every hour at :05");
  expect(cronInWords("0 9 * 1 *")).toBeNull(); // January only: not said in words
  expect(cronInWords("0 9 * *")).toBeNull();
});

test("times: in the Household zone, and how far off", () => {
  expect(whenIn("2026-11-05T08:00:00Z", "Europe/Madrid")).toBe("Thu 5 Nov, 09:00");
  const now = Date.parse("2026-11-05T08:00:00Z");
  expect(relative("2026-11-05T08:20:00Z", now)).toBe("in 20 min");
  expect(relative("2026-11-05T11:00:00Z", now)).toBe("in 3 h");
  expect(relative("2026-11-08T08:00:00Z", now)).toBe("in 3 days");
  expect(relative("2026-11-05T07:55:00Z", now)).toBe("5 min ago");
});

test("a bot's tasks section and the time zone setting render in the design's parts", () => {
  const tasks = renderToStaticMarkup(<BotCrons house="work" pet="sibling" crons={{ view: undefined, error: "", now: 0, refresh: async () => {} }} />);
  expect(tasks).toContain('<h2 class="h2">Scheduled tasks</h2>');
  expect(tasks).toContain('<button class="btn small" disabled="">+ New task</button>'); // until the tasks come
  expect(tasks).toContain("Loading…");
  // The scheduled tasks plugin off: its refusal shown (the tasks are kept), no endless "Loading…", no new task.
  const off = renderToStaticMarkup(<BotCrons house="work" pet="sibling" crons={{ view: undefined, error: "plugin Scheduled tasks is off: each bot's list of scheduled tasks is kept; turn it on first", now: 0, refresh: async () => {} }} />);
  expect(off).toContain("plugin Scheduled tasks is off: each bot&#x27;s list of scheduled tasks is kept");
  expect(off).not.toContain("Loading…");
  expect(off).toContain('<button class="btn small" disabled="">+ New task</button>');
  const zone = renderToStaticMarkup(<TimezoneSettings />);
  expect(zone).toContain('<h2 class="h2">Time zone</h2>');
  expect(zone).toContain('class="control"'); // a select of zones, not a free text field
});

test("a run's outcome is shown in the words and tone the API gives it (the plugin's), never worked out again here", () => {
  const run = { id: 1, job: "j1", name: "Water the plants", body: "Water them.", scheduled: "2026-11-05T08:00:00Z", queued: "2026-11-05T08:00:01Z", message: 7, status: "answered" as const, started: null, delivered: null, finished: null, result: null, error: "reply failed", outcome: { label: "Done, a step failed", tone: "danger" as const } };
  const view = { timezone: "UTC", jobs: [], runs: [run], events: [] };
  const markup = renderToStaticMarkup(<BotCrons house="work" pet="sibling" crons={{ view, error: "", now: 0, refresh: async () => {} }} />);
  expect(markup).toContain('<span class="dot danger"></span>');
  expect(markup).toContain('<span class="run-state">Done, a step failed</span>');
});

test("a poll refused because the plugin is off drops the last view (nothing stale to act on); another failure keeps it (review m1)", async () => {
  const { cronsAfter } = await import("./components/bot-crons");
  const { ApiError } = await import("./api");
  const view = { timezone: "UTC", jobs: [], runs: [], events: [] };
  expect(cronsAfter(view, new ApiError("plugin Scheduled tasks is off", 409, {}))).toBeUndefined();
  expect(cronsAfter(view, new Error("network down"))).toBe(view);
  expect(cronsAfter(view, new ApiError("internal error", 500, {}))).toBe(view);
});

test("the workspace's switch off is said above the tasks (Opus minor 2)", () => {
  const view = { timezone: "UTC", paused: "switch" as const, jobs: [], runs: [], events: [] };
  const markup = renderToStaticMarkup(<BotCrons house="work" pet="sibling" crons={{ view, error: "", now: 0, refresh: async () => {} }} />);
  expect(markup).toContain("Scheduled tasks are off in this workspace: these tasks wait, and each one due fires once, late, when it is on again.");
  const on = renderToStaticMarkup(<BotCrons house="work" pet="sibling" crons={{ view: { ...view, paused: undefined }, error: "", now: 0, refresh: async () => {} }} />);
  expect(on).not.toContain("Scheduled tasks are off in this workspace");
});

test("the view gone unavailable closes both dialogs, the editor's task and a cancel's confirmation, so neither reopens from an old snapshot (re-review m1)", async () => {
  const { dialogsAfter } = await import("./components/bot-crons");
  const view = { timezone: "UTC", jobs: [], runs: [], events: [] };
  const job = { id: "j1" };
  // The editor open on a task, then a cancel's confirmation open: kept while there is a view, both gone without one.
  expect(dialogsAfter(view, { editing: job, confirming: false })).toEqual({ editing: job, confirming: false });
  expect(dialogsAfter(undefined, { editing: job, confirming: false })).toEqual({ editing: undefined, confirming: false });
  expect(dialogsAfter(view, { editing: undefined, confirming: true })).toEqual({ editing: undefined, confirming: true });
  expect(dialogsAfter(undefined, { editing: undefined, confirming: true })).toEqual({ editing: undefined, confirming: false });
  expect(dialogsAfter(undefined, { editing: "new" as const, confirming: true })).toEqual({ editing: undefined, confirming: false });
});
