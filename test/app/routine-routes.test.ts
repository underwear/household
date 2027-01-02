import { expect, test } from "bun:test";
import { ROUTINE_ROUTES, prefill } from "../../src/app/routine-routes";
import type { ScoutRun } from "../../src/core/scouts";
import { form, routesFixture } from "../routines-helpers";

test("the route table: routines, their drafts, a prefill from a run; one concrete route each", () => {
  expect(ROUTINE_ROUTES.map(({ method, pattern }) => `${method} ${pattern.source.replaceAll("\\/", "/")}`)).toEqual([
    "GET ^/api/houses/[^/]+/routines$", "POST ^/api/houses/[^/]+/routines$", "GET ^/api/houses/[^/]+/routines/[^/]+$", "PUT ^/api/houses/[^/]+/routines/[^/]+$", "DELETE ^/api/houses/[^/]+/routines/[^/]+$",
    "POST ^/api/houses/[^/]+/routines/[^/]+/rename$", "POST ^/api/houses/[^/]+/routines/[^/]+/render$", "POST ^/api/houses/[^/]+/routines/[^/]+/start$",
    "GET ^/api/houses/[^/]+/routine-drafts$", "GET ^/api/houses/[^/]+/routine-drafts/[^/]+$", "POST ^/api/houses/[^/]+/routine-drafts/[^/]+/save$", "DELETE ^/api/houses/[^/]+/routine-drafts/[^/]+$",
    "GET ^/api/houses/[^/]+/scout-runs/[^/]+/routine-prefill$",
  ]);
});

test("routines over the API: made (every enabled bot by default), read, edited at a revision, renamed keeping their history, deleted; an unknown workspace a 404", async () => {
  const f = await routesFixture();
  const made = await f.call("POST", "/api/houses/work/routines", form);
  expect(made.status).toBe(201);
  expect(made.body).toMatchObject({ name: "bus-tickets", revision: 1, bots: [{ name: "assistant", current: true }, { name: "helper", current: true }], runs: 0, secretProblems: ["scouts may not use alsa"], unavailableSecrets: ["alsa"] });
  expect((await f.call("POST", "/api/houses/work/routines", { ...form, name: "x", extra: 1 })).status).toBe(400);
  expect((await f.call("PUT", "/api/houses/work/routines/bus-tickets", { ...form, title: "Buses", revision: 1 })).body).toMatchObject({ revision: 2, title: "Buses" });
  expect((await f.call("PUT", "/api/houses/work/routines/bus-tickets", { ...form, revision: 1 })).body.error).toContain("changed since");
  // A start, then a rename: its runs are counted by its id, whatever its name now.
  f.allowed.add("alsa");
  expect((await f.call("POST", "/api/houses/work/routines/bus-tickets/start", { id: made.body.id, revision: 2, destination: "pet:assistant@c2", params: { date: "2027-01-02", when: "evening" } })).status).toBe(201);
  const renamed = await f.call("POST", "/api/houses/work/routines/bus-tickets/rename", { name: "buses" });
  expect(renamed.body).toMatchObject({ id: made.body.id, name: "buses", revision: 3, runs: 1 });
  // Allowed now: nothing needs attention, by reason or by name.
  expect(renamed.body.secretProblems).toBeUndefined();
  expect(renamed.body.unavailableSecrets).toBeUndefined();
  expect((await f.call("GET", "/api/houses/work/routines/buses")).body).toMatchObject({ runs: 1, lastRun: expect.any(String) });
  expect((await f.call("DELETE", "/api/houses/work/routines/buses?revision=2")).status).toBe(400);
  expect((await f.call("DELETE", "/api/houses/work/routines/buses?revision=3")).status).toBe(200);
  expect((await f.call("GET", "/api/houses/work/routines")).body).toEqual([]);
  expect((await f.call("GET", "/api/houses/nope/routines")).status).toBe(404);
  expect((await f.call("GET", "/api/houses/work/routines/ghost")).status).toBe(404);
});

test("M3: the owner's start is resolved at submission: the server renders it, records the routine's id and revision, and refuses a revision that moved since it was looked at", async () => {
  const f = await routesFixture();
  await f.call("POST", "/api/houses/work/routines", form);
  await f.call("POST", "/api/houses/work/routines", { ...form, name: "twin" }); // the same text: told apart by id
  const shown = await f.call("POST", "/api/houses/work/routines/bus-tickets/render", { params: { date: "2027-01-05", when: "morning" } });
  expect(shown.body).toMatchObject({ routine: { name: "bus-tickets", revision: 1 }, task: "Find buses for 2027-01-05 (Tuesday), morning.", network: "open", secrets: ["alsa"], secretProblems: ["scouts may not use alsa"] });
  expect((await f.call("POST", "/api/houses/work/routines/bus-tickets/render", { params: { date: "2027-03-05", when: "morning" } })).body.error).toContain("params.date");
  // Edited between its render and its start: refused, nothing started.
  await f.call("PUT", "/api/houses/work/routines/bus-tickets", { ...form, task: "Something else for {date}, {when}." });
  expect((await f.call("POST", "/api/houses/work/routines/bus-tickets/start", { id: shown.body.routine.id, destination: "pet:assistant@c2", params: { date: "2027-01-05", when: "morning" }, revision: 1 })).body.error).toContain("changed since (revision 2 now, not 1)");
  expect(f.started).toEqual([]);
  const twin = f.routines.get("work", "twin")!;
  const started = await f.call("POST", "/api/houses/work/routines/twin/start", { id: twin.id, params: { date: "2027-01-05", when: "morning" }, revision: 1, destination: "pet:assistant@c2" });
  expect(started.status).toBe(201);
  expect(started.body).toMatchObject({ routine: { id: twin.id, name: "twin", revision: 1 }, destination: { bot: "assistant", place: "your private chat with it (Messenger)" }, secrets: [{ name: "alsa", unusable: ["tickets.example.com:443"] }] });
  expect(f.started).toEqual([{ house: "work", input: expect.objectContaining({ task: "Find buses for 2027-01-05 (Tuesday), morning.", network: "open", secrets: ["alsa"], placement: "thread", pet: "assistant" }), routine: { id: twin.id, name: "twin", revision: 1 }, privately: true, expectedPlace: "pet:assistant@c2" }]);
  expect(f.started[0]!.input).not.toHaveProperty("place");
  // A freely edited request is a manual run: the start takes no task of its own.
  expect((await f.call("POST", "/api/houses/work/routines/twin/start", { id: twin.id, revision: 1, destination: "pet:assistant@c2", params: { date: "2027-01-05", when: "morning" }, task: "anything" })).status).toBe(400);
  expect((await f.call("POST", "/api/houses/work/routines/twin/start", { id: twin.id, revision: 1, destination: "pet:assistant@c2", params: { date: "2027-01-05", when: "morning" }, place: "pet:assistant@c1" })).status).toBe(400); // no place of its own
  // A rendered task longer than a bot's is flagged (the owner's start still takes it).
  await f.call("POST", "/api/houses/work/routines", { ...form, name: "long", task: `${"Read it all. ".repeat(70)}{date} {when} {note}`, params: { ...form.params, note: { type: "text", maxLength: 200 } } });
  expect((await f.call("POST", "/api/houses/work/routines/long/render", { params: { date: "2027-01-05", when: "morning", note: "n".repeat(150) } })).body.botProblem).toContain("longer than a bot's run takes");
});

test("drafts over the API: listed with their target, shown, saved (once) and declined", async () => {
  const f = await routesFixture();
  const a = f.routines.propose({ house: "work", pet: "assistant", incarnation: "i-a-1" }, { form: { ...form, report: "owner", placement: "thread", params: form.params } as never }).draft;
  const b = f.routines.propose({ house: "work", pet: "helper", incarnation: "i-h-1" }, { form: { ...form, name: "other", report: "owner", placement: "thread" } as never }).draft;
  const listed = await f.call("GET", "/api/houses/work/routine-drafts");
  expect(listed.body.map((d: { id: string; target: unknown; bot: string }) => [d.id, d.bot, d.target])).toEqual([[a, "assistant", { new: "bus-tickets", stale: false }], [b, "helper", { new: "other", stale: false }]]);
  expect((await f.call("GET", `/api/houses/work/routine-drafts/${a}`)).body).toMatchObject({ id: a, name: "bus-tickets", bots: ["assistant"] });
  expect((await f.call("POST", `/api/houses/work/routine-drafts/${a}/save`)).body).toMatchObject({ name: "bus-tickets", revision: 1, bots: [{ name: "assistant", current: true }] });
  expect((await f.call("POST", `/api/houses/work/routine-drafts/${a}/save`)).body.error).toContain("no longer pending");
  expect((await f.call("DELETE", `/api/houses/work/routine-drafts/${b}`)).status).toBe(200);
  expect((await f.call("GET", "/api/houses/work/routine-drafts")).body).toEqual([]);
});

test("Save as routine on a run: a v0.29 row as a form to finish; every port, no network, too many secrets and a long task are said, never silently kept or dropped", async () => {
  const run = (over: Partial<ScoutRun>) => ({ id: "scout-1", house: "work", scout: "scout", parent: "assistant", task: "Find buses", report: "pet", status: "done", outcome: "success", createdAt: 1, steps: 0, actions: [], secretRequests: [], files: [], capabilities: [], placement: "same",
    definition: { name: "scout", description: "", instructions: "", capabilities: [], agent: "codex-app-server", key: "codex", resources: { cpus: 2, memoryMiB: 2048 } }, ...over }) as ScoutRun;
  expect(prefill(run({ parentIncarnation: "i-a-1", network: { mode: "limited", entries: ["tickets.example.com:443"] }, secretNames: ["alsa"], values: [{ name: "passport", size: 9 }] }), () => "i-a-1")).toEqual({
    form: { task: "Find buses", network: ["tickets.example.com:443"], secrets: ["alsa"], report: "pet", placement: "same", size: { cpus: 2, memoryMiB: 2048 }, bots: ["assistant"] },
    notes: ["Its data is not copied: a bot passes data with each run."],
  });
  const allPorts = prefill(run({ network: { mode: "all-ports", entries: ["*:*"] }, byOwner: true, secretNames: Array.from({ length: 9 }, (_, i) => `s${i}`), task: `${"x".repeat(1001)} {}` }));
  expect(allPorts.form).not.toHaveProperty("network");
  expect(allPorts.form).toMatchObject({ secrets: [], report: "owner" });
  expect(allPorts.form.bots).toEqual([]); // the owner's own run: who may use it is chosen, never every bot by default
  expect(allPorts.notes.join(" ")).toMatch(/every port.*9 secrets.*longer than a routine's.*braces/);
  expect(prefill(run({})).notes.join(" ")).toContain("no network recorded");
  const f = await routesFixture();
  f.runs.push(run({ network: { mode: "open", entries: [] } }));
  expect((await f.call("GET", "/api/houses/work/scout-runs/scout-1/routine-prefill")).body.form).toMatchObject({ network: "open" });
  expect((await f.call("GET", "/api/houses/work/scout-runs/nope/routine-prefill")).status).toBe(404);
  // A run from a routine says so in the owner's views (its id, name and revision then).
  const { runView } = await import("../../src/app/scout-routes");
  expect(runView(run({ fromRoutine: { id: "rt-0123456789", name: "buses", revision: 2 } }))).toMatchObject({ fromRoutine: { id: "rt-0123456789", name: "buses", revision: 2 } });
  expect(runView(run({}))).not.toHaveProperty("fromRoutine");
});

test("M4: an unreadable record is said, nothing written over it", async () => {
  const f = await routesFixture();
  f.store.set("scouts.routines.v1.work", "{broken");
  expect((await f.call("GET", "/api/houses/work/routines")).body.error).toContain("can't be read");
  expect((await f.call("POST", "/api/houses/work/routines", form)).status).toBe(400);
  expect(f.store.get("scouts.routines.v1.work")).toBe("{broken");
});

test("GPT 4 / D5: a routine deleted and made again under its name is another one: a start, an edit or a deletion bound to the first is refused", async () => {
  const f = await routesFixture();
  const first = (await f.call("POST", "/api/houses/work/routines", { ...form, network: ["tickets.example.com"] })).body;
  const shown = (await f.call("POST", "/api/houses/work/routines/bus-tickets/render", { params: { date: "2027-01-05", when: "morning" } })).body;
  expect(shown.routine).toEqual({ id: first.id, name: "bus-tickets", revision: 1 });
  await f.call("DELETE", `/api/houses/work/routines/bus-tickets?id=${first.id}&revision=1`);
  const second = (await f.call("POST", "/api/houses/work/routines", { ...form, task: "Something else for {date}, {when}." })).body;
  expect(second.revision).toBe(1);
  const start = await f.call("POST", "/api/houses/work/routines/bus-tickets/start", { id: first.id, revision: 1, destination: "pet:assistant@c2", params: { date: "2027-01-05", when: "morning" } });
  expect(start.body.error).toContain("is not the one you looked at (it was deleted and made again since)");
  expect(f.started).toEqual([]);
  expect((await f.call("PUT", "/api/houses/work/routines/bus-tickets", { ...form, id: first.id, revision: 1 })).body.error).toContain("is not the one you looked at");
  expect((await f.call("DELETE", `/api/houses/work/routines/bus-tickets?id=${first.id}&revision=1`)).body.error).toContain("is not the one you looked at");
  expect(f.routines.get("work", "bus-tickets")!.id).toBe(second.id);
});

test("Opus R4: a guarded delete with a revision that is no number is a 400 in words, nothing deleted", async () => {
  const f = await routesFixture();
  await f.call("POST", "/api/houses/work/routines", form);
  const answer = await f.call("DELETE", "/api/houses/work/routines/bus-tickets?revision=abc");
  expect(answer).toEqual({ status: 400, body: { error: "revision: the revision you looked at, a whole number" } });
  expect(f.routines.get("work", "bus-tickets")).toBeDefined();
});

test("GPT 6 / D4: the preview masks the data it is given, as the run will, and never sends it back", async () => {
  const f = await routesFixture();
  await f.call("POST", "/api/houses/work/routines", { ...form, task: "Find {note}.", params: { note: { type: "text", maxLength: 40 } } });
  const shown = await f.call("POST", "/api/houses/work/routines/bus-tickets/render", { params: { note: "demo123" }, values: { data: "demo123" } });
  expect(shown.body).toMatchObject({ task: "Find [masked].", masked: true, destination: { bot: "assistant", publicOrigin: "pet:assistant@c2" } });
  expect(JSON.stringify(shown.body)).not.toContain("demo123");
});

test("Opus minor 5 / D5: a start that changes the routine's secrets or size is the owner's own manual run, still private; where it would work moving since refuses it", async () => {
  const f = await routesFixture();
  const made = (await f.call("POST", "/api/houses/work/routines", form)).body;
  const params = { date: "2027-01-05", when: "morning" };
  const manual = await f.call("POST", "/api/houses/work/routines/bus-tickets/start", { id: made.id, revision: 1, destination: "pet:assistant@c2", params, secrets: [] });
  expect(manual.body).toMatchObject({ manual: true });
  expect(manual.body).not.toHaveProperty("routine");
  expect(f.started[0]).toMatchObject({ input: { secrets: [] }, privately: true });
  expect(f.started[0]).not.toHaveProperty("routine");
  const sized = await f.call("POST", "/api/houses/work/routines/bus-tickets/start", { id: made.id, revision: 1, destination: "pet:assistant@c2", params, cpus: 4 });
  expect(sized.body.manual).toBe(true);
  f.privatePlaces.set("assistant", "pet:assistant@web"); // its private chat closed: the web chat now
  expect((await f.call("POST", "/api/houses/work/routines/bus-tickets/start", { id: made.id, revision: 1, params, destination: "pet:assistant@c2" })).body.error).toContain("where it would work changed since you looked");
});

test("A: the owner's start must name the place it was shown, and is carried into the run with it", async () => {
  const f = await routesFixture();
  const made = (await f.call("POST", "/api/houses/work/routines", form)).body;
  const params = { date: "2027-01-05", when: "morning" };
  expect((await f.call("POST", "/api/houses/work/routines/bus-tickets/start", { id: made.id, revision: 1, params })).status).toBe(400);
  expect(f.started).toEqual([]);
  expect((await f.call("POST", "/api/houses/work/routines/bus-tickets/start", { id: made.id, revision: 1, params, destination: "pet:assistant@c2" })).status).toBe(201);
  expect(f.started[0]).toMatchObject({ privately: true, expectedPlace: "pet:assistant@c2" });
});

test("B: Save as routine from a run lists its bot only while it is the very bot that ran it; a replacement is left off, and saving lists no one", async () => {
  const f = await routesFixture();
  f.runs.push({ id: "scout-1", house: "work", scout: "scout", parent: "assistant", parentIncarnation: "i-a-0", task: "Find buses", report: "owner", status: "done", outcome: "success", createdAt: 1, steps: 0, actions: [], secretRequests: [], files: [], capabilities: [], network: { mode: "open", entries: [] }, definition: { name: "scout", description: "", instructions: "", capabilities: [], agent: "a", key: "k", resources: { cpus: 2, memoryMiB: 2048 } } } as never);
  const shown = (await f.call("GET", "/api/houses/work/scout-runs/scout-1/routine-prefill")).body;
  expect(shown.form.bots).toEqual([]);
  expect(shown.notes[0]).toContain("Bot assistant is not the one that ran it any more");
  const saved = await f.call("POST", "/api/houses/work/routines", { ...shown.form, name: "again", title: "Again", purpose: "Again." });
  expect(saved.body.bots).toEqual([]);
  expect(f.routines.forCaller({ house: "work", pet: "assistant", incarnation: "i-a-1" }, "again")).toBeUndefined();
  // The very bot that ran it: offered.
  (f.runs[0] as { parentIncarnation: string }).parentIncarnation = "i-a-1";
  expect((await f.call("GET", "/api/houses/work/scout-runs/scout-1/routine-prefill")).body.form.bots).toEqual(["assistant"]);
});

test("J: the preview's verdict on a bot's length is spawn's, on the task before the data is masked in it", async () => {
  const f = await routesFixture();
  await f.call("POST", "/api/houses/work/routines", { ...form, task: "{note}{note}{note}", params: { note: { type: "text", maxLength: 500 } } });
  const note = "n".repeat(400);
  const shown = (await f.call("POST", "/api/houses/work/routines/bus-tickets/render", { params: { note }, values: { data: note } })).body;
  expect(shown.task).toBe("[masked][masked][masked]");
  expect(shown.botProblem).toContain("longer than a bot's run takes");
});
