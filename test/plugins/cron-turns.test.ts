import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";

import { tempDir } from "../helpers";
import { cronKit, HOUSE, tasksAt, type CronKit } from "./cron-kit";

/*
 * Scheduled tasks on scheduled turns (P5.3b, then the plugin, P5.4; p5-design.md §3.4, §4.2, §11 row 1): no INSERT INTO
 * messages of their own and no listener inside core's transaction. A fire's message is admitted after commit; a run
 * follows its message and its agent's events after commit; a missed event is caught up by `reconcile`, once a minute
 * and before the one-unfinished-run check, so a recurring task is never wedged.
 */

const ONCE = { name: "Check build", body: "Inspect yesterday's build.", at: "2026-11-05T12:01:00" };
const EVERY_MINUTE = { name: "Poll", body: "Look at the queue.", cron: "* * * * *" };

/** A kit on a file (so a second connection can break the runs' events). */
async function setup() {
  const path = join(tempDir(), "household.db");
  const kit = cronKit({ path });
  await kit.start();
  /** The runs' events refuse every write (a second connection's trigger): the run's listener fails until `heal`. */
  const breakEvents = () => {
    const db = new Database(path);
    db.run("CREATE TRIGGER no_events BEFORE INSERT ON cron_events BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    return () => { db.run("DROP TRIGGER no_events"); db.close(); };
  };
  return { kit, store: kit.store, breakEvents };
}
const runs = async (kit: CronKit) => (await kit.api("GET", tasksAt("a"))).body.runs as { status: string; message: number; result: string | null; error: string | null; started: string | null; delivered: string | null; finished: string | null }[];
const events = async (kit: CronKit) => (await kit.api("GET", tasksAt("a"))).body.events as { kind: string; detail: string }[];

test("a fired task's message is written by scheduled turns' core side and admitted once committed", async () => {
  const { kit, store } = await setup();
  const admitted: boolean[] = [];
  // What was stored when it was admitted: the message, committed.
  const realPush = kit.admitted.push.bind(kit.admitted);
  kit.admitted.push = (...items) => { for (const item of items) admitted.push(store.unfinished(item.house, item.bot).some((each) => each.id === item.message.id)); return realPush(...items); };
  await kit.call("cron_create", "a", ONCE);
  kit.tick(60_000);
  expect(kit.admitted).toHaveLength(1);
  expect(kit.admitted[0]).toMatchObject({ house: HOUSE, bot: "a", message: { origin: "cron", status: "received" } });
  expect(admitted).toEqual([true]);
  expect(kit.admitted[0]!.message.text.startsWith("<household-task id=")).toBe(true);
  expect((await runs(kit)).map((run) => run.message)).toEqual([kit.admitted[0]!.message.id]);
});

test("a run follows its agent's events through the store (started, its answer, a Household tool failed), after commit", async () => {
  const { kit, store } = await setup();
  await kit.call("cron_create", "a", ONCE);
  kit.tick(60_000);
  const id = kit.admitted[0]!.message.id;
  store.turnEvent([id], { kind: "prompt-accepted", text: "x", turn: 1 } as never);
  store.turnEvent([id], { kind: "tool-finished", tool: "reply", failed: true, household: true } as never);
  store.turnEvent([id], { kind: "turn-finished", text: "All green.", turn: 1 } as never);
  store.setStatus(id, "delivered");
  store.setStatus(id, "answered");
  const run = (await runs(kit))[0]!;
  expect(run).toMatchObject({ status: "answered", result: "All green.", error: "reply failed" });
  expect(run.started).not.toBeNull();
  expect((await events(kit)).map((event) => event.kind).toReversed()).toEqual(["created", "queued", "started", "tool-failed", "delivered", "answered"]);
});

test("a recurring task whose finished run's event was missed still fires its next occurrence: caught up before the check", async () => {
  const { kit, store, breakEvents } = await setup();
  await kit.call("cron_create", "a", EVERY_MINUTE);
  // First looked at 12:01:30 (its periodic check then): the 12:01 occurrence fires, the next is due at 12:02.
  kit.tick(90_000);
  expect(kit.admitted).toHaveLength(1);
  const first = kit.admitted[0]!.message.id;
  // Its run's listener fails while the turn ends: the message is answered, the run still says delivered.
  store.setStatus(first, "delivered");
  const heal = breakEvents();
  store.setStatus(first, "answered");
  heal();
  expect((await runs(kit))[0]!.status).toBe("delivered");
  // At 12:02, within the minute, so the periodic check has not run again: the fire's own check catches it up, and it fires.
  kit.tick(30_000);
  expect(kit.admitted).toHaveLength(2);
  expect((await runs(kit)).map((run) => run.status)).toEqual(["received", "answered"]);
});

test("once a minute the scheduler catches every unfinished run up with its message", async () => {
  const { kit, store, breakEvents } = await setup();
  await kit.call("cron_create", "a", ONCE);
  kit.tick(60_000);
  const id = kit.admitted[0]!.message.id;
  const heal = breakEvents();
  store.setStatus(id, "failed");
  heal();
  expect((await runs(kit))[0]!.status).toBe("received");
  kit.tick(30_000);
  expect((await runs(kit))[0]!.status).toBe("received");
  kit.tick(30_000);
  expect((await runs(kit))[0]).toMatchObject({ status: "failed" });
  expect((await events(kit))[0]).toMatchObject({ kind: "failed", detail: `Message ${id} (caught up)` });
});

test("scheduled tasks write no message themselves and listen inside no transaction (p5-design.md §11 row 1)", async () => {
  for (const file of ["store.ts", "scheduler.ts", "daemon.ts"]) {
    const source = await Bun.file(join(import.meta.dir, "../../src/plugins/cron", file)).text();
    expect(source).not.toMatch(/INSERT\s+INTO\s+messages/i);
    expect(source).not.toContain("MessageStatusListeners");
  }
});

test("a run that cannot follow its message makes the plugin not work fully, its error under a reference (never its words); caught up straight to answered, it is stamped delivered too, at the scheduler's time", async () => {
  const { kit, store, breakEvents } = await setup();
  await kit.call("cron_create", "a", ONCE);
  kit.tick(60_000);
  const id = kit.admitted[0]!.message.id;
  const heal = breakEvents();
  store.setStatus(id, "answered");
  heal();
  const state = kit.host.list().find((each) => each.id === "cron")!;
  expect(state.state).toBe("degraded");
  expect(state.reason).not.toContain("disk full");
  kit.tick(60_000);
  const at = new Date(kit.clock.now).toISOString();
  expect((await runs(kit))[0]).toMatchObject({ status: "answered", delivered: at, finished: at });
});
