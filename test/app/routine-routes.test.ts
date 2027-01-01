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
  expect(made.body).toMatchObject({ name: "bus-tickets", revision: 1, bots: [{ name: "assistant", current: true }, { name: "helper", current: true }], runs: 0, secretProblems: ["scouts may not use alsa"] });
  expect((await f.call("POST", "/api/houses/work/routines", { ...form, name: "x", extra: 1 })).status).toBe(400);
  expect((await f.call("PUT", "/api/houses/work/routines/bus-tickets", { ...form, title: "Buses", revision: 1 })).body).toMatchObject({ revision: 2, title: "Buses" });
  expect((await f.call("PUT", "/api/houses/work/routines/bus-tickets", { ...form, revision: 1 })).body.error).toContain("changed since");
  // A start, then a rename: its runs are counted by its id, whatever its name now.
  f.allowed.add("alsa");
  expect((await f.call("POST", "/api/houses/work/routines/bus-tickets/start", { params: { date: "2027-01-02", when: "evening" } })).status).toBe(201);
  const renamed = await f.call("POST", "/api/houses/work/routines/bus-tickets/rename", { name: "buses" });
  expect(renamed.body).toMatchObject({ id: made.body.id, name: "buses", revision: 3, runs: 1 });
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
  expect((await f.call("POST", "/api/houses/work/routines/bus-tickets/start", { params: { date: "2027-01-05", when: "morning" }, revision: 1 })).body.error).toContain("changed since (revision 2 now, not 1)");
  expect(f.started).toEqual([]);
  const started = await f.call("POST", "/api/houses/work/routines/twin/start", { params: { date: "2027-01-05", when: "morning" }, revision: 1, secrets: [] });
  expect(started.status).toBe(201);
  const twin = f.routines.get("work", "twin")!;
  expect(f.started).toEqual([{ house: "work", input: expect.objectContaining({ task: "Find buses for 2027-01-05 (Tuesday), morning.", network: "open", secrets: [], placement: "thread" }), routine: { id: twin.id, name: "twin", revision: 1 } }]);
  // A freely edited request is a manual run: the start takes no task of its own.
  expect((await f.call("POST", "/api/houses/work/routines/twin/start", { params: { date: "2027-01-05", when: "morning" }, task: "anything" })).status).toBe(400);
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
  expect(prefill(run({ network: { mode: "limited", entries: ["tickets.example.com:443"] }, secretNames: ["alsa"], values: [{ name: "passport", size: 9 }] }))).toEqual({
    form: { task: "Find buses", network: ["tickets.example.com:443"], secrets: ["alsa"], report: "pet", placement: "same", size: { cpus: 2, memoryMiB: 2048 }, bots: ["assistant"] },
    notes: ["Its data is not copied: a bot passes data with each run."],
  });
  const allPorts = prefill(run({ network: { mode: "all-ports", entries: ["*:*"] }, byOwner: true, secretNames: Array.from({ length: 9 }, (_, i) => `s${i}`), task: `${"x".repeat(1001)} {}` }));
  expect(allPorts.form).not.toHaveProperty("network");
  expect(allPorts.form).toMatchObject({ secrets: [], report: "owner" });
  expect(allPorts.form).not.toHaveProperty("bots");
  expect(allPorts.notes.join(" ")).toMatch(/every port.*9 secrets.*longer than a routine's.*braces/);
  expect(prefill(run({})).notes[0]).toContain("no network recorded");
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
