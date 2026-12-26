import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";

import { Crons } from "../../src/app/crons";
import type { Message } from "../../src/core/message";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { fakeClock, tempDir } from "../helpers";

/*
 * Core's scheduled tasks on scheduled turns' core side (P5.3b, p5-design.md §3.4, §4.2, §11 row 1): no INSERT INTO
 * messages of their own and no listener inside core's transaction. A fire's message is admitted after commit; a run
 * follows its message and its agent's events after commit; a missed event is caught up by `reconcile`, once a minute
 * and before the one-unfinished-run check, so a recurring task is never wedged.
 */

const START = Date.parse("2026-11-05T12:00:00Z");
const ONCE = { name: "Check build", body: "Inspect yesterday's build.", at: "2026-11-05T12:01:00" };
const EVERY_MINUTE = { name: "Poll", body: "Look at the queue.", cron: "* * * * *" };

/** A store on a file (so a second connection can break the runs' events), and a scheduler on a clock the test moves. */
function setup() {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  const clock = fakeClock();
  clock.tick(START);
  const admitted: { house: string; pet: string; message: Message; stored: boolean }[] = [];
  const crons = new Crons(store.crons, {
    acceptScheduled: (house, pet, message) => { admitted.push({ house, pet, message, stored: store.unfinished(house, pet).some((each) => each.id === message.id) }); },
  }, () => true, () => {}, clock);
  /** The runs' events refuse every write (a second connection's trigger): the run's listener fails until `heal`. */
  const breakEvents = () => {
    const db = new Database(path);
    db.run("CREATE TRIGGER no_events BEFORE INSERT ON cron_events BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    return () => { db.run("DROP TRIGGER no_events"); db.close(); };
  };
  return { store, clock, crons, admitted, breakEvents };
}

test("a fired task's message is written by scheduled turns' core side and admitted once committed", () => {
  const { store, clock, crons, admitted } = setup();
  try {
    store.crons.create("work", "a", ONCE, START);
    clock.tick(60_000);
    crons.tick();
    expect(admitted).toHaveLength(1);
    expect(admitted[0]).toMatchObject({ house: "work", pet: "a", stored: true, message: { origin: "cron", status: "received" } });
    expect(admitted[0]!.message.text.startsWith("<household-task id=")).toBe(true);
    expect(store.crons.view("work", "a").runs.map((run) => run.message)).toEqual([admitted[0]!.message.id]);
  } finally { store.close(); }
});

test("a run follows its agent's events through the store (started, its answer, a Household tool failed), after commit", () => {
  const { store, clock, crons, admitted } = setup();
  try {
    store.crons.create("work", "a", ONCE, START);
    clock.tick(60_000);
    crons.tick();
    const id = admitted[0]!.message.id;
    store.turnEvent([id], { kind: "prompt-accepted", text: "x", turn: 1 } as never);
    store.turnEvent([id], { kind: "tool-finished", tool: "reply", failed: true, household: true } as never);
    store.turnEvent([id], { kind: "turn-finished", text: "All green.", turn: 1 } as never);
    store.setStatus(id, "delivered");
    store.setStatus(id, "answered");
    const run = store.crons.view("work", "a").runs[0]!;
    expect(run).toMatchObject({ status: "answered", result: "All green.", error: "reply failed" });
    expect(run.started).not.toBeNull();
    expect(store.crons.view("work", "a").events.map((event) => event.kind).toReversed()).toEqual(["created", "queued", "started", "tool-failed", "delivered", "answered"]);
  } finally { store.close(); }
});

test("a recurring task whose finished run's event was missed still fires its next occurrence: caught up before the check", () => {
  const { store, clock, crons, admitted, breakEvents } = setup();
  try {
    store.crons.create("work", "a", EVERY_MINUTE, START);
    // First looked at 12:01:30 (its periodic check then): the 12:01 occurrence fires, the next is due at 12:02.
    clock.tick(90_000);
    crons.tick();
    expect(admitted).toHaveLength(1);
    const first = admitted[0]!.message.id;
    // Its run's listener fails while the turn ends: the message is answered, the run still says delivered.
    store.setStatus(first, "delivered");
    const heal = breakEvents();
    store.setStatus(first, "answered");
    heal();
    expect(store.crons.view("work", "a").runs[0]!.status).toBe("delivered");
    // At 12:02, within the minute, so the periodic check has not run again: the fire's own check catches it up, and it fires.
    clock.tick(30_000);
    crons.tick();
    expect(admitted).toHaveLength(2);
    expect(store.crons.view("work", "a").runs.map((run) => run.status)).toEqual(["received", "answered"]);
  } finally { store.close(); }
});

test("once a minute the scheduler catches every unfinished run up with its message", () => {
  const { store, clock, crons, admitted, breakEvents } = setup();
  try {
    store.crons.create("work", "a", ONCE, START);
    clock.tick(60_000);
    crons.tick();
    const id = admitted[0]!.message.id;
    const heal = breakEvents();
    store.setStatus(id, "failed");
    heal();
    expect(store.crons.view("work", "a").runs[0]!.status).toBe("received");
    clock.tick(30_000);
    crons.tick();
    expect(store.crons.view("work", "a").runs[0]!.status).toBe("received");
    clock.tick(30_000);
    crons.tick();
    expect(store.crons.view("work", "a").runs[0]).toMatchObject({ status: "failed" });
    expect(store.crons.view("work", "a").events[0]).toMatchObject({ kind: "failed", detail: `Message ${id} (caught up)` });
  } finally { store.close(); }
});

test("core's scheduled tasks write no message themselves and listen inside no transaction (p5-design.md §11 row 1)", async () => {
  const source = await Bun.file(join(import.meta.dir, "../../src/infra/cron-store.ts")).text();
  expect(source).not.toMatch(/INSERT\s+INTO\s+messages/i);
  expect(source).not.toContain("MessageStatusListeners");
});

test("a run that cannot follow its message is said in the scheduler's log; caught up straight to answered, it is stamped delivered too, at the scheduler's time", () => {
  const { store, clock, admitted, breakEvents } = setup();
  try {
    const log: string[] = [];
    const crons = new Crons(store.crons, { acceptScheduled: (house, pet, message) => { admitted.push({ house, pet, message, stored: true }); } }, () => true, (line) => { log.push(line); }, clock);
    store.crons.create("work", "a", ONCE, START);
    clock.tick(60_000);
    crons.tick();
    const id = admitted[0]!.message.id;
    const heal = breakEvents();
    store.setStatus(id, "answered");
    heal();
    expect(log.filter((line) => line.startsWith("cron scheduler error:"))).toEqual(["cron scheduler error: disk full"]);
    clock.tick(60_000);
    crons.tick();
    const at = new Date(clock.now()).toISOString();
    expect(store.crons.view("work", "a").runs[0]).toMatchObject({ status: "answered", delivered: at, finished: at });
  } finally { store.close(); }
});

test("the scheduler's error lines go through the daemon's redaction (loggable)", () => {
  const { store, clock, admitted, breakEvents } = setup();
  try {
    const log: string[] = [];
    const crons = new Crons(store.crons, { acceptScheduled: (house, pet, message) => { admitted.push({ house, pet, message, stored: true }); } }, () => true, (line) => { log.push(line); }, clock, () => true, (error) => `[redacted: ${(error as Error).message.length} characters]`);
    store.crons.create("work", "a", ONCE, START);
    clock.tick(60_000);
    crons.tick();
    const heal = breakEvents();
    store.setStatus(admitted[0]!.message.id, "answered");
    heal();
    expect(log.filter((line) => line.startsWith("cron scheduler error:"))).toEqual(["cron scheduler error: [redacted: 9 characters]"]);
  } finally { store.close(); }
});
