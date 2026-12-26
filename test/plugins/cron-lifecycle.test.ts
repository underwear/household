import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";

import { pluginOwnerApi } from "../../src/app/plugin-routes";
import { CronStore } from "../../src/plugins/cron/store";
import { tempDir } from "../helpers";
import { cronKit, HOUSE, tasksAt, World, type CronKit } from "./cron-kit";

/*
 * Scheduled tasks as a plugin across its life (P5.4, p5-design.md §3.4, §4.2, §9): targets core issues and checks (a
 * bot made again never gets its predecessor's tasks; the owner's task gets the target of the bot on whose path it was
 * made), each bot's tasks its own (n6), the plugin turned off and on (its origin held, nothing fired, the catch-up once,
 * late), the workspace's switch (tasks wait), and the re-enable order (N2): a deleted bot's rows purged (by the records,
 * at its deletion) before the plugin takes the rest over.
 */

const ONCE = { name: "Check build", body: "Inspect yesterday's build.", at: "2026-11-05T12:01:00" };
const EVERY_MINUTE = { name: "Poll", body: "Look at the queue.", cron: "* * * * *" };

const create = async (kit: CronKit, pet: string, fields: object) => JSON.parse(await kit.call("cron_create", pet, fields as Record<string, unknown>));
const fired = (kit: CronKit, body: string) => kit.admitted.filter((each) => each.message.text.includes(body));
const header = (text: string) => JSON.parse(text.split("\n")[2]!).task as { late?: true };
const raw = (kit: CronKit) => (kit.store as unknown as { db: Database }).db;

describe("targets (M1)", () => {
  test("a bot's task stores the target Household issued for it; its tool and the owner's route give the same one; the target is never shown", async () => {
    const kit = cronKit();
    await kit.start();
    const mine = await create(kit, "a", ONCE);
    const owners = (await kit.api("POST", tasksAt("a"), { ...ONCE, name: "The owner's" })).body;
    const targets = raw(kit).query<{ id: string; target: string }, []>("SELECT id, target FROM cron_jobs ORDER BY created, id").all();
    expect(new Set(targets.map((row) => row.target)).size).toBe(1);
    expect(targets[0]!.target).toMatch(/^tt_/);
    expect(kit.store.turnTargets.get(targets[0]!.target)).toMatchObject({ plugin: "cron", house: HOUSE, bot: "a", incarnation: "inc-a-1" });
    expect([mine.target, owners.target]).toEqual([undefined, undefined]);
  });

  test("a bot deleted and made again under its name: its predecessor's task never fires for it, said once; the owner's task of another bot fires for that bot", async () => {
    const kit = cronKit();
    await kit.start();
    await create(kit, "a", ONCE);
    expect((await kit.api("POST", tasksAt("b"), { ...ONCE, name: "B's", body: "For b only." })).status).toBe(201);
    kit.world.remade("a");
    kit.tick(60_000);
    kit.tick(1000);
    expect(fired(kit, ONCE.body)).toHaveLength(0);
    expect(kit.lines.filter((line) => line.includes("its bot is gone"))).toHaveLength(1);
    expect(fired(kit, "For b only.").map((each) => each.bot)).toEqual(["b"]);
  });

  test("a sideworker has no scheduled tasks: its call of cron_create is refused, nothing written", async () => {
    const kit = cronKit();
    await kit.start();
    await expect(kit.call("cron_create", "sw", ONCE)).rejects.toThrow();
    expect(raw(kit).query<{ n: number }, []>("SELECT count(*) AS n FROM cron_jobs").get()!.n).toBe(0);
  });
});

test("job ownership (n6): no bot reaches another's tasks through its tools, nor a route on another bot's path", async () => {
  const kit = cronKit();
  await kit.start();
  const of_a = await create(kit, "a", ONCE);
  for (const [name, args] of [["cron_get", { id: of_a.id }], ["cron_update", { id: of_a.id, revision: 1, ...ONCE }], ["cron_delete", { id: of_a.id, revision: 1 }]] as const) {
    await expect(kit.call(name, "b", args)).rejects.toThrow("not found");
  }
  expect(JSON.parse(await kit.call("cron_list", "b")).jobs).toEqual([]);
  expect(await kit.api("PUT", tasksAt("b", `/${of_a.id}`), { ...ONCE, revision: 1 })).toMatchObject({ status: 404 });
  expect(await kit.api("DELETE", tasksAt("b", `/${of_a.id}`), { revision: 1 })).toMatchObject({ status: 404 });
  expect((await kit.api("GET", tasksAt("b"))).body.jobs).toEqual([]);
  expect((await kit.api("GET", tasksAt("a"))).body.jobs.map((job: { id: string }) => job.id)).toEqual([of_a.id]);
});

describe("off, then on", () => {
  test("off: its origin held, tools and routes gone (the tasks kept, said so), nothing fires; on: released after its afterDrain, each task due fires once, late (the catch-up)", async () => {
    const path = join(tempDir(), "household.db");
    const kit = cronKit({ path });
    await kit.start();
    expect(kit.world.held.has("cron")).toBe(false);
    await create(kit, "a", ONCE);
    await create(kit, "b", EVERY_MINUTE);
    await kit.set(false);
    expect(kit.world.held.has("cron")).toBe(true);
    expect(kit.toolOf("cron_list")).toBeUndefined();
    expect(await kit.api("GET", tasksAt("a"))).toEqual({ status: 409, body: { error: "plugin Scheduled tasks is off: each bot's list of scheduled tasks is kept; turn it on first (Settings → Plugins, or `house plugin enable cron`)" } });
    expect(await kit.api("GET", `/api/houses/${HOUSE}/pets/a/crons`)).toMatchObject({ status: 409 });
    // Across the one-off's due time and three minutes of the recurring task: nothing fires (no scheduler runs).
    kit.clock.now += 4 * 60_000;
    expect(kit.admitted).toHaveLength(0);
    await kit.set(true);
    expect(kit.world.held.has("cron")).toBe(false);
    kit.tick();
    expect(fired(kit, ONCE.body)).toHaveLength(1);
    expect(fired(kit, EVERY_MINUTE.body)).toHaveLength(1);
    for (const each of kit.admitted) expect(header(each.message.text).late).toBe(true);
    kit.tick(1000);
    expect(kit.admitted).toHaveLength(2);
    // A restart: no duplicate.
    await kit.host.stopAll();
    kit.store.close();
    const again = cronKit({ path });
    again.clock.now = kit.clock.now + 2000;
    await again.start();
    again.tick();
    expect(again.admitted).toHaveLength(0);
  });

  test("a task's turn queued while it is turned off stays held (never rejected) and goes once it is on again", async () => {
    const kit = cronKit();
    await kit.start();
    await create(kit, "a", ONCE);
    kit.tick(60_000);
    const queued = kit.admitted[0]!.message;
    await kit.set(false);
    expect(kit.world.held.has("cron")).toBe(true);
    expect(kit.store.unfinished(HOUSE, "a").map((each) => [each.id, each.status])).toEqual([[queued.id, "received"]]);
    await kit.set(true);
    expect(kit.world.held.has("cron")).toBe(false);
    expect(kit.store.unfinished(HOUSE, "a").map((each) => [each.id, each.status])).toEqual([[queued.id, "received"]]);
    kit.tick(60_000);
    expect(kit.admitted).toHaveLength(1);
  });

  test("the workspace's switch off: its bots lose the tools, their tasks wait unfired; on again, each one due fires once, late", async () => {
    const kit = cronKit();
    await kit.start();
    await create(kit, "a", ONCE);
    kit.world.features.set(HOUSE, { cron: false });
    kit.tick(200_000);
    kit.tick(1000);
    expect(kit.admitted).toHaveLength(0);
    // The owner still sees and edits them.
    expect((await kit.api("GET", tasksAt("a"))).body.jobs).toHaveLength(1);
    kit.world.features.set(HOUSE, { cron: true });
    kit.tick(1000);
    expect(fired(kit, ONCE.body).map((each) => each.bot)).toEqual(["a"]);
    expect(header(kit.admitted[0]!.message.text).late).toBe(true);
  });
});

test("the re-enable order (N2), with the deletion's purge at once (P5.4 review H2): a bot deleted while it is off is purged by the records then, no pending row; made again, on: the new bot gets no target and no turn", async () => {
  const path = join(tempDir(), "household.db");
  const first = cronKit({ path });
  await first.start();
  await create(first, "b", ONCE);
  await first.host.stopAll();
  first.store.close();
  // Rows from before targets: a's and b's.
  const db = new Database(path);
  db.run("UPDATE cron_jobs SET target = NULL");
  db.run("INSERT INTO cron_jobs (id,house,pet,name,body,at,cron,localAt,revision,state,created,updated) VALUES ('old-a',?,?,?,?,?,NULL,?,1,'scheduled',?,?)",
    [HOUSE, "a", "Old a's", "For the old a.", "2026-11-05T12:01:00.000Z", ONCE.at, "2026-11-05T12:00:00.000Z", "2026-11-05T12:00:00.000Z"]);
  db.close();
  const order: string[] = [];
  const kit = cronKit({ path, drain: async (plugin, hook) => { order.push(`drain ${plugin} ${hook ? "with" : "without"} a hook`); } });
  // a deleted (the plugin off: the records' deletion runs all the same) and made again.
  kit.store.forgetBot(HOUSE, "a", "inc-a-1");
  expect(raw(kit).query<{ id: string }, []>("SELECT id FROM cron_jobs WHERE pet = 'a'").all()).toEqual([]);
  expect(kit.store.plugins.pendingOf("cron")).toEqual([]);
  kit.world.remade("a");
  await kit.start();
  expect(order).toEqual(["drain cron without a hook"]);
  expect(kit.lines.filter((line) => line.includes("are taken over"))).toEqual([`info plugin Scheduled tasks: the scheduled tasks of ${HOUSE}/b are taken over (a turn target issued)`]);
  kit.tick(60_000);
  expect(kit.admitted.map((each) => each.bot)).toEqual(["b"]);
  // adopt only inside afterDrain (or the host's adoption pass): from the plugin's own later code, it throws.
  expect(() => kit.ctx!.turns!.adopt(HOUSE, "b")).toThrow("only for");
});

test("a running task's answer, its failure and a failed Household tool while the plugin is off are kept by Household and reach its run once it is on again, across a restart (P5.4 review H3)", async () => {
  const path = join(tempDir(), "household.db");
  const kit = cronKit({ path });
  await kit.start();
  await create(kit, "a", ONCE);
  kit.tick(60_000);
  const id = kit.admitted[0]!.message.id;
  kit.store.turnEvent([id], { kind: "prompt-accepted", text: "x", turn: 1 } as never);
  kit.store.setStatus(id, "delivered");
  await kit.set(false);
  // While it is off: a Household tool fails in the turn, then the turn ends with its answer.
  kit.store.turnEvent([id], { kind: "tool-finished", tool: "reply", failed: true, household: true } as never);
  kit.store.turnEvent([id], { kind: "turn-finished", text: "All green.", turn: 1 } as never);
  kit.store.setStatus(id, "answered");
  await kit.host.stopAll();
  kit.store.close();
  // Restarted, on: told before its afterDrain reconciles; the history says what happened.
  const again = cronKit({ path });
  again.clock.now = kit.clock.now;
  await again.start();
  const run = (await again.api("GET", tasksAt("a"))).body.runs[0];
  expect(run).toMatchObject({ message: id, status: "answered", result: "All green.", error: "reply failed", outcome: { label: "Done, a step failed", tone: "danger" } });
  expect((await again.api("GET", tasksAt("a"))).body.events.map((event: { kind: string }) => event.kind)).toContain("tool-failed");
  // Told once: nothing kept any more.
  expect(raw(again).query<{ n: number }, []>("SELECT count(*) AS n FROM turn_events_kept").get()!.n).toBe(0);
});

test("a new household timezone keeps a task already due as it is: the catch-up fires it once, late, and its next occurrence is in the new zone (P5.4 review M2)", async () => {
  const kit = cronKit();
  await kit.start();
  const daily = await create(kit, "a", { name: "Daily", body: "Review the day.", cron: "0 9 * * *" });
  const later = await create(kit, "b", { name: "Later", body: "Not due yet.", cron: "0 9 * * *" });
  expect(daily.at).toBe("2026-11-06T09:00:00.000Z");
  // Two days on (it fell due, never fired: the plugin off, say), then the zone changes before the next tick.
  kit.clock.now = Date.parse("2026-11-07T12:00:00Z");
  raw(kit).run("UPDATE cron_jobs SET at = '2026-11-08T09:00:00.000Z' WHERE id = ?", [later.id]);
  kit.world.timezone = "Europe/Madrid";
  kit.host.timezoneChanged();
  const rows = () => new Map(raw(kit).query<{ id: string; at: string }, []>("SELECT id, at FROM cron_jobs").all().map((row) => [row.id, row.at]));
  expect(rows().get(daily.id)).toBe("2026-11-06T09:00:00.000Z"); // kept: due
  expect(rows().get(later.id)).toBe("2026-11-08T08:00:00.000Z"); // planned again: 09:00 in Madrid
  kit.tick();
  expect(fired(kit, "Review the day.")).toHaveLength(1);
  expect(header(fired(kit, "Review the day.")[0]!.message.text).late).toBe(true);
  expect(rows().get(daily.id)).toBe("2026-11-08T08:00:00.000Z");
});

test("an owner's request whose body comes slowly, the bot deleted and made again meanwhile: refused, nothing made for the new bot (P5.4 review M6)", async () => {
  const kit = cronKit();
  await kit.start();
  let send: (chunk: Uint8Array) => void = () => {};
  let close: () => void = () => {};
  const body = new ReadableStream<Uint8Array>({ start(controller) { send = (chunk) => controller.enqueue(chunk); close = () => controller.close(); } });
  const answering = kit.owner(new Request(`http://admin${tasksAt("a")}`, { method: "POST", body, headers: { "content-type": "application/json" }, duplex: "half" } as RequestInit));
  await Bun.sleep(20);
  kit.world.remade("a");
  send(new TextEncoder().encode(JSON.stringify(ONCE)));
  close();
  const answer = (await answering)!;
  expect(answer.status).toBe(409);
  expect(((await answer.json()) as { error: string }).error).toContain("was deleted or made again while this request came in");
  expect(raw(kit).query<{ n: number }, []>("SELECT count(*) AS n FROM cron_jobs").get()!.n).toBe(0);
});

test("the view says when the workspace's switch is off (Opus minor 2); a deletion takes the revision alone, by both paths (review m2)", async () => {
  const kit = cronKit();
  await kit.start();
  const job = await create(kit, "a", ONCE);
  expect((await kit.api("GET", tasksAt("a"))).body.paused).toBeUndefined();
  kit.world.features.set(HOUSE, { cron: false });
  expect((await kit.api("GET", tasksAt("a"))).body.paused).toBe("switch");
  expect((await kit.api("GET", `/api/houses/${HOUSE}/pets/a/crons`)).body.paused).toBe("switch");
  kit.world.features.set(HOUSE, { cron: true });
  for (const path of [tasksAt("a", `/${job.id}`), `/api/houses/${HOUSE}/pets/a/crons/${job.id}`]) {
    expect(await kit.api("DELETE", path, { revision: 1, pet: "b" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("by its revision alone") } });
  }
  expect((await kit.api("GET", tasksAt("a"))).body.jobs[0].state).toBe("scheduled");
  expect((await kit.api("DELETE", tasksAt("a", `/${job.id}`), { revision: 1 })).status).toBe(200);
});

test("a gate row (Opus minor 3): one name in two workspaces, a ghost with tasks from before targets in the second; tools, routes and adoption keep to each workspace", async () => {
  const path = join(tempDir(), "household.db");
  const first = cronKit({ path });
  await first.start();
  const mine = await create(first, "a", ONCE);
  await first.host.stopAll();
  first.store.close();
  // As an older Household left them: work/a's task without a target, and the ghost home/a's (home configures no a).
  const db = new Database(path);
  db.run("UPDATE cron_jobs SET target = NULL");
  db.run("INSERT INTO cron_jobs (id,house,pet,name,body,at,cron,localAt,revision,state,created,updated) VALUES ('ghost-a','home','a','Ghost a','For home/a.','2026-11-05T12:01:00.000Z',NULL,'2026-11-05T12:01:00',1,'scheduled','2026-11-05T12:00:00.000Z','2026-11-05T12:00:00.000Z')");
  db.close();
  const kit = cronKit({ path });
  await kit.start();
  // Taken over: work/a only.
  expect(kit.lines.filter((line) => line.includes("are taken over"))).toEqual([`info plugin Scheduled tasks: the scheduled tasks of ${HOUSE}/a are taken over (a turn target issued)`]);
  expect(raw(kit).query<{ target: string | null }, []>("SELECT target FROM cron_jobs WHERE id = 'ghost-a'").get()!.target).toBeNull();
  // work/a's tools and routes see work/a's task alone; home/a has no path.
  expect(JSON.parse(await kit.call("cron_list", "a")).jobs.map((job: { id: string }) => job.id)).toEqual([mine.id]);
  await expect(kit.call("cron_get", "a", { id: "ghost-a" })).rejects.toThrow("not found");
  expect((await kit.api("GET", tasksAt("a"))).body.jobs.map((job: { id: string }) => job.id)).toEqual([mine.id]);
  expect((await kit.api("GET", tasksAt("a", "", "home"))).status).toBe(404);
  expect((await kit.api("PUT", tasksAt("a", "/ghost-a"), { ...ONCE, revision: 1 })).status).toBe(404);
  // Only work/a's task fires, its run work/a's alone; the ghost's task has none.
  kit.tick(60_000);
  expect(kit.admitted.map((each) => `${each.house}/${each.bot}`)).toEqual([`${HOUSE}/a`]);
  expect((await kit.api("GET", tasksAt("a"))).body.runs.map((run: { job: string }) => run.job)).toEqual([mine.id]);
  expect(JSON.parse(await kit.call("cron_list", "a")).runs.map((run: { job: string }) => run.job)).toEqual([mine.id]);
  expect(raw(kit).query<{ n: number }, []>("SELECT count(*) AS n FROM cron_runs WHERE job = 'ghost-a'").get()!.n).toBe(0);
});

test("a deletion row (Opus 4): a bot's deletion takes its tasks and runs; the same name in another workspace keeps its own", async () => {
  const kit = cronKit({ world: new World([{ house: HOUSE, pet: "a" }, { house: "home", pet: "a" }]) });
  await kit.start();
  const work = await create(kit, "a", ONCE);
  const home = JSON.parse(await kit.call("cron_create", "a", ONCE, "home"));
  kit.tick(60_000);
  expect(kit.admitted.map((each) => `${each.house}/${each.bot}`).sort()).toEqual(["home/a", `${HOUSE}/a`]);
  kit.store.forgetBot(HOUSE, "a", "inc-a-1");
  const left = raw(kit).query<{ id: string }, []>("SELECT id FROM cron_jobs").all().map((row) => row.id);
  expect(left).toEqual([home.id]);
  expect(raw(kit).query<{ job: string }, []>("SELECT job FROM cron_runs").all().map((row) => row.job)).toEqual([home.id]);
  expect(left).not.toContain(work.id);
  expect((await kit.api("GET", tasksAt("a", "", "home"))).body.runs).toHaveLength(1);
});

test("adoption only for a live incarnation whose name the daemon's checks cleared: none made there, none past an unfinished deletion (P5.4 re-review H4)", async () => {
  const path = join(tempDir(), "household.db");
  const first = cronKit({ path });
  await first.start();
  await create(first, "a", ONCE);
  await create(first, "b", ONCE);
  await first.host.stopAll();
  first.store.close();
  new Database(path).run("UPDATE cron_jobs SET target = NULL");
  const kit = cronKit({ path });
  kit.world.uncleared.add(`${HOUSE}/a`); // a deletion of the name still in force
  kit.world.incarnations.delete(`${HOUSE}/b`); // no live identity yet (a name put back)
  await kit.start();
  expect(kit.lines.filter((line) => line.includes("are taken over"))).toEqual([]);
  expect(kit.world.incarnations.has(`${HOUSE}/b`)).toBe(false);
  // Cleared and given an identity by the daemon (its reload), the adoption pass takes them over.
  kit.world.uncleared.clear();
  kit.world.incarnations.set(`${HOUSE}/b`, "inc-b-2");
  await kit.host.adoptTargetless();
  expect(kit.lines.filter((line) => line.includes("are taken over")).length).toBe(2);
});

test("no trigger may hang on the tables Household deletes a bot's rows of: refused through ctx.storage; one already there fails the plugin as it comes on (P5.4 re-review M9)", async () => {
  const path = join(tempDir(), "household.db");
  const kit = cronKit({ path });
  await kit.start();
  for (const table of ["cron_jobs", "cron_runs", "cron_events"]) {
    expect(() => kit.ctx!.storage!.run(`CREATE TRIGGER p_cron__t_${table} AFTER DELETE ON ${table} BEGIN SELECT 1; END`)).toThrow(`no trigger may hang on the table "${table}"`);
  }
  await kit.host.stopAll();
  kit.store.close();
  // One made behind its back (an older copy of an override, say): the plugin fails as it comes on, nothing of it runs.
  new Database(path).run("CREATE TRIGGER sneaky AFTER DELETE ON cron_runs BEGIN SELECT 1; END");
  const again = cronKit({ path });
  await again.start();
  expect(again.host.list().find((each) => each.id === "cron")).toMatchObject({ state: "failed", reason: expect.stringContaining("the trigger sneaky hangs on its tables from before") });
  expect(again.toolOf("cron_list")).toBeUndefined();
});

test("a configured bot with no live incarnation yet: its tasks are still listed (paused read without one), and the switch still said (re-review Opus 2)", async () => {
  const kit = cronKit();
  await kit.start();
  kit.world.incarnations.delete(`${HOUSE}/a`);
  expect(await kit.api("GET", tasksAt("a"))).toMatchObject({ status: 200, body: { jobs: [] } });
  kit.world.features.set(HOUSE, { cron: false });
  expect((await kit.api("GET", tasksAt("a"))).body.paused).toBe("switch");
});

test("an owner's request whose config read waits, the bot deleted and made again meanwhile: refused, nothing made for the new bot (P5.4 re-review M6)", async () => {
  const kit = cronKit();
  await kit.start();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const owner = pluginOwnerApi({ host: kit.host, config: { load: async () => { await gate; return { houses: kit.world.configured() } as never; } } });
  const answering = owner(new Request(`http://admin${tasksAt("a")}`, { method: "POST", body: JSON.stringify(ONCE), headers: { "content-type": "application/json" } }));
  await Bun.sleep(20);
  kit.world.remade("a");
  release();
  const answer = (await answering)!;
  expect(answer.status).toBe(409);
  expect(((await answer.json()) as { error: string }).error).toContain("was deleted or made again while this request came in");
  expect(raw(kit).query<{ n: number }, []>("SELECT count(*) AS n FROM cron_jobs").get()!.n).toBe(0);
});

/** A kit with a's task fired and taken by its agent, then turned off: what follows happens while it is off. */
async function offWithTurn() {
  const kit = cronKit();
  await kit.start();
  await create(kit, "a", ONCE);
  kit.tick(60_000);
  const id = kit.admitted[0]!.message.id;
  kit.store.turnEvent([id], { kind: "prompt-accepted", text: "x", turn: 1 } as never);
  kit.store.setStatus(id, "delivered");
  await kit.set(false);
  return { kit, id };
}
const keptCount = (kit: CronKit) => raw(kit).query<{ n: number }, []>("SELECT count(*) AS n FROM turn_events_kept").get()!.n;

test("a replayed event is taken out only with its success: a handler failing midway keeps it and the rest, the next activation tells them once, nothing doubled (P5.4 re-review M8)", async () => {
  const { kit, id } = await offWithTurn();
  kit.store.turnEvent([id], { kind: "tool-finished", tool: "reply", failed: true, household: true } as never);
  kit.store.turnEvent([id], { kind: "turn-finished", text: "All green.", turn: 1 } as never);
  kit.store.setStatus(id, "answered");
  expect(keptCount(kit)).toBe(2);
  // Its handler fails on the second kept event, once.
  const real = CronStore.prototype.turnEvent;
  let calls = 0;
  const spy = spyOn(CronStore.prototype, "turnEvent").mockImplementation(function (this: CronStore, event) {
    if (++calls === 2) throw new Error("disk full");
    return real.call(this, event);
  });
  try {
    await kit.set(true);
  } finally { spy.mockRestore(); }
  expect(keptCount(kit)).toBe(1);
  // The activation failed (M11), its origin still held; tried again, it tells the rest.
  expect(kit.host.list().find((each) => each.id === "cron")).toMatchObject({ state: "failed", reason: expect.stringContaining("could not be told") });
  expect(kit.world.held.has("cron")).toBe(true);
  kit.host.retry("cron");
  await kit.set(true);
  expect(kit.host.list().find((each) => each.id === "cron")!.state).toBe("active");
  expect(keptCount(kit)).toBe(0);
  const run = (await kit.api("GET", tasksAt("a"))).body.runs[0];
  expect(run).toMatchObject({ result: "All green.", error: "reply failed", outcome: { label: "Done, a step failed" } });
  expect((await kit.api("GET", tasksAt("a"))).body.events.filter((event: { kind: string }) => event.kind === "tool-failed")).toHaveLength(1);
});

test("live events while kept ones wait to be told are kept behind them: the order holds (P5.4 re-review m4)", async () => {
  const path = join(tempDir(), "household.db");
  const first = cronKit({ path });
  await first.start();
  await create(first, "a", ONCE);
  first.tick(60_000);
  const id = first.admitted[0]!.message.id;
  first.store.setStatus(id, "delivered");
  await first.set(false);
  first.store.turnEvent([id], { kind: "tool-finished", tool: "first", failed: true, household: true } as never);
  await first.host.stopAll();
  first.store.close();
  // As it comes on again, after its listener is live and before its kept events are told (its drain), a second one.
  const holder: { kit?: CronKit } = {};
  const kit = cronKit({ path, drain: async () => { holder.kit!.store.turnEvent([id], { kind: "tool-finished", tool: "second", failed: true, household: true } as never); } });
  holder.kit = kit;
  await kit.start();
  expect((await kit.api("GET", tasksAt("a"))).body.runs[0].error).toBe("first failed; second failed");
  expect(keptCount(kit)).toBe(0);
});

for (const removed of [false, true]) {
  test(`a replay failing once fails the activation, its origin held; another bot's turn meanwhile is kept, and the next activation tells everything in order, then live events flow${removed ? ", the first backlog's bot deleted meanwhile" : ""} (P5.4 re-review M11)`, async () => {
    const kit = cronKit();
    await kit.start();
    await create(kit, "a", ONCE);
    await create(kit, "b", ONCE);
    kit.tick(60_000);
    const [ofA, ofB] = ["a", "b"].map((pet) => kit.admitted.find((each) => each.bot === pet)!.message.id) as [number, number];
    for (const id of [ofA, ofB]) kit.store.setStatus(id, "delivered");
    await kit.set(false);
    kit.store.turnEvent([ofA], { kind: "turn-finished", text: "a done.", turn: 1 } as never);
    const real = CronStore.prototype.turnEvent;
    let calls = 0;
    const spy = spyOn(CronStore.prototype, "turnEvent").mockImplementation(function (this: CronStore, event) {
      if (++calls === 1) throw new Error("disk full");
      return real.call(this, event);
    });
    try { await kit.set(true); } finally { spy.mockRestore(); }
    expect(kit.host.list().find((each) => each.id === "cron")!.state).toBe("failed");
    expect(kit.world.held.has("cron")).toBe(true);
    if (removed) kit.store.forgetBot(HOUSE, "a", "inc-a-1");
    // b's turn ends while it is failed: kept, nothing lost.
    kit.store.turnEvent([ofB], { kind: "tool-finished", tool: "reply", failed: true, household: true } as never);
    kit.store.turnEvent([ofB], { kind: "turn-finished", text: "b done.", turn: 1 } as never);
    kit.store.setStatus(ofB, "answered");
    kit.host.retry("cron");
    await kit.set(true);
    expect(kit.host.list().find((each) => each.id === "cron")!.state).toBe("active");
    expect(keptCount(kit)).toBe(0);
    expect((await kit.api("GET", tasksAt("b"))).body.runs[0]).toMatchObject({ status: "answered", result: "b done.", error: "reply failed", outcome: { label: "Done, a step failed" } });
    if (!removed) expect((await kit.api("GET", tasksAt("a"))).body.runs[0].result).toBe("a done.");
    // From now on live: a new event applied at once, nothing kept, statuses told.
    await create(kit, "b", { ...ONCE, name: "Again", at: "2026-11-05T12:30:00" });
    kit.tick(30 * 60_000);
    const again = kit.admitted.at(-1)!.message.id;
    kit.store.setStatus(again, "delivered");
    kit.store.turnEvent([again], { kind: "turn-finished", text: "again done.", turn: 1 } as never);
    expect(keptCount(kit)).toBe(0);
    const run = (await kit.api("GET", tasksAt("b"))).body.runs.find((each: { message: number }) => each.message === again);
    expect(run).toMatchObject({ status: "delivered", result: "again done." });
  });
}

for (const state of ["off", "failed"] as const) {
  test(`a trigger on its tables, the plugin ${state}: a bot's deletion refused inside the records' transaction, rolled back whole, nothing of the trigger run; dropped, the deletion goes (P5.4 re-review M9)`, async () => {
    const path = join(tempDir(), "household.db");
    const first = cronKit({ path });
    await first.start();
    await create(first, "a", ONCE);
    first.tick(60_000);
    if (state === "off") await first.set(false);
    await first.host.stopAll();
    first.store.close();
    new Database(path).run("CREATE TABLE audit (what TEXT); CREATE TRIGGER audited AFTER DELETE ON cron_runs BEGIN INSERT INTO audit VALUES ('run gone'); END");
    const kit = cronKit({ path });
    if (state === "off") await kit.start({ cron: { enabled: false } });
    else await kit.start();
    expect(kit.host.list().find((each) => each.id === "cron")!.state).toBe(state === "off" ? "disabled" : "failed");
    const counts = () => ["cron_jobs", "cron_runs", "audit"].map((table) => raw(kit).query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n);
    const queued = () => kit.store.unfinished(HOUSE, "a").map((message) => message.status);
    expect(counts()).toEqual([1, 1, 0]);
    expect(() => kit.store.forgetBot(HOUSE, "a", "inc-a-1")).toThrow("the trigger audited hangs on its tables");
    // Rolled back whole: the tasks, the run, the queued turn as they were; the trigger never ran.
    expect(counts()).toEqual([1, 1, 0]);
    expect(queued()).toEqual(["received"]);
    raw(kit).run("DROP TRIGGER audited");
    kit.store.forgetBot(HOUSE, "a", "inc-a-1");
    expect(counts()).toEqual([0, 0, 0]);
    expect(queued()).toEqual([]);
  });
}
