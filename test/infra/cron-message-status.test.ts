// A scheduled task's run follows its message's status (F4): every status change of a cron message moves the run and
// adds an event. This table pins what the trigger `cron_message_status` did (v0.17) and what the run's listener does
// now: the same, transition by transition. Since P5.3b the listener hears a change after it commits (scheduled turns'
// core side, p5-design.md §3.4 M7), never inside core's transaction: a change rolled back is never heard, and one the
// listener fails to follow stays committed, its run caught up by `reconcile`.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { inspectMigrations } from "../../src/app/migrations";
import type { MessageStatus } from "../../src/core/message";
import { MessageStatusListeners } from "../../src/infra/message-status";
import { CORE_OWNER, MigrationRegistry } from "../../src/infra/migration-registry";
import { CORE_MIGRATIONS } from "../../src/infra/sqlite-schema";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

const START = Date.parse("2026-11-05T12:00:00Z");
const TASK = { name: "Check build", body: "Inspect yesterday's build.", at: "2026-11-05T12:01:00" };
/** A time SQLite wrote (`strftime('%Y-%m-%dT%H:%M:%fZ')`), or what a column holds. */
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const time = (value: string | null) => (value !== null && TIME.test(value) ? "<time>" : value);

/** A store with one fired task of `a` (its message: `cron`), a chat message of `a` and a fired task of `b`. */
function seeded() {
  const store = new SqliteStore(":memory:");
  const cron = store.crons.fire(store.crons.create("work", "a", TASK, START), START + 60_000)!;
  const chat = store.add("work", "a", { text: "hi", origin: "chat" });
  const other = store.crons.fire(store.crons.create("work", "b", TASK, START), START + 60_000)!;
  return { store, cron, chat, other };
}

/** What the task's view holds of pet `pet`'s runs and events (times as `<time>`, events oldest first). */
function cronState(store: SqliteStore, pet = "a") {
  const { runs, events } = store.crons.view("work", pet);
  return {
    // A run's status is its message's, `rejected` too (wider than `CronRun`'s type says).
    runs: runs.map(({ status, delivered, started, finished, result, error, message }) => ({ message, status: status as string, delivered: time(delivered), started, finished: time(finished), result, error })),
    events: events.toReversed().filter(({ kind }) => kind !== "created" && kind !== "queued").map(({ kind, detail, at }) => ({ kind, detail, at: time(at) })),
  };
}

type Step = { status: MessageStatus; expected?: MessageStatus; on?: "cron" | "chat" | "unknown" };
type Row = {
  name: string;
  steps: Step[];
  /** What each `setStatus` returned. */
  set: boolean[];
  status: MessageStatus;
  delivered: string | null;
  finished: string | null;
  /** The status events, oldest first. */
  events: MessageStatus[];
};

const T = "<time>";
const ROWS: Row[] = [
  { name: "sent and answered (dispatching, delivered, answered)", steps: [{ status: "dispatching" }, { status: "delivered", expected: "dispatching" }, { status: "answered", expected: "delivered" }], set: [true, true, true], status: "answered", delivered: T, finished: T, events: ["dispatching", "delivered", "answered"] },
  { name: "the send refused: back to received", steps: [{ status: "dispatching", expected: "received" }, { status: "received", expected: "dispatching" }], set: [true, true], status: "received", delivered: null, finished: null, events: ["dispatching", "received"] },
  { name: "stuck while dispatching: failed", steps: [{ status: "dispatching" }, { status: "failed", expected: "dispatching" }], set: [true, true], status: "failed", delivered: null, finished: T, events: ["dispatching", "failed"] },
  { name: "delivered, its turn failed", steps: [{ status: "dispatching" }, { status: "delivered" }, { status: "failed", expected: "delivered" }], set: [true, true, true], status: "failed", delivered: T, finished: T, events: ["dispatching", "delivered", "failed"] },
  { name: "withdrawn (refused) before it was sent: rejected", steps: [{ status: "rejected", expected: "received" }], set: [true], status: "rejected", delivered: null, finished: null, events: ["rejected"] },
  { name: "interrupted while received: failed", steps: [{ status: "failed" }], set: [true], status: "failed", delivered: null, finished: T, events: ["failed"] },
  { name: "delivered straight from received", steps: [{ status: "delivered" }], set: [true], status: "delivered", delivered: T, finished: null, events: ["delivered"] },
  { name: "delivered again after a resend", steps: [{ status: "dispatching" }, { status: "delivered" }, { status: "dispatching" }, { status: "delivered" }], set: [true, true, true, true], status: "delivered", delivered: T, finished: null, events: ["dispatching", "delivered", "dispatching", "delivered"] },
  { name: "answered, then failed by a write without an expected status", steps: [{ status: "answered" }, { status: "failed" }], set: [true, true], status: "failed", delivered: null, finished: T, events: ["answered", "failed"] },
  { name: "the status it has already: nothing moves", steps: [{ status: "received" }, { status: "received", expected: "received" }], set: [true, true], status: "received", delivered: null, finished: null, events: [] },
  { name: "an expected status it no longer has: not set, nothing moves", steps: [{ status: "delivered", expected: "dispatching" }, { status: "failed", expected: "delivered" }], set: [false, false], status: "received", delivered: null, finished: null, events: [] },
  { name: "another origin's message: the run stays", steps: [{ status: "dispatching", on: "chat" }, { status: "delivered", on: "chat" }, { status: "answered", on: "chat" }], set: [true, true, true], status: "received", delivered: null, finished: null, events: [] },
  { name: "no such message: nothing set", steps: [{ status: "failed", on: "unknown" }], set: [false], status: "received", delivered: null, finished: null, events: [] },
];

for (const row of ROWS) {
  test(`a cron message's status change moves its run: ${row.name}`, () => {
    const { store, cron, chat, other } = seeded();
    try {
      const before = cronState(store, "b");
      const set = row.steps.map(({ status, expected, on = "cron" }) => store.setStatus(on === "cron" ? cron.id : on === "chat" ? chat.id : 999, status, expected));
      expect(set).toEqual(row.set);
      expect(cronState(store)).toEqual({
        runs: [{ message: cron.id, status: row.status, delivered: row.delivered, started: null, finished: row.finished, result: null, error: null }],
        events: row.events.map((kind) => ({ kind, detail: `Message ${cron.id}`, at: T })),
      });
      // Another task's run never moves with it.
      expect(cronState(store, "b")).toEqual(before);
      expect(other.id).not.toBe(cron.id);
    } finally {
      store.close();
    }
  });
}

test("a deleted bot's queue fails with its scheduled tasks gone; another bot's run stays", () => {
  const { store, cron, other } = seeded();
  try {
    store.setStatus(cron.id, "dispatching");
    store.setStatus(other.id, "delivered");
    const before = cronState(store, "b");
    store.forgetBot("work", "a");
    expect(store.unfinished("work", "a")).toEqual([]);
    expect(cronState(store)).toEqual({ runs: [], events: [] });
    expect(cronState(store, "b")).toEqual(before);
    expect(before.runs[0]).toMatchObject({ status: "delivered", delivered: T });
  } finally {
    store.close();
  }
});

test("a status change rolled back leaves the run as it was", () => {
  const { store, cron } = seeded();
  try {
    store.setStatus(cron.id, "dispatching");
    const before = cronState(store);
    expect(() => store.transaction(() => {
      store.setStatus(cron.id, "delivered");
      // Not heard inside the transaction: only once it commits (P5.3b).
      expect(cronState(store).runs[0]!.status).toBe("dispatching");
      throw new Error("the rest of the work failed");
    })).toThrow("the rest of the work failed");
    expect(store.unfinished("work", "a")[0]!.status).toBe("dispatching");
    expect(cronState(store)).toEqual(before);
  } finally {
    store.close();
  }
});

/** Household's core as v0.17 knows it: the agents' records moved (step 1), the trigger still there. */
const v017Registry = () => new MigrationRegistry([{ owner: CORE_OWNER, migrations: CORE_MIGRATIONS.slice(0, 1), required: true }]);
/** Household's core up to its second step (F4), the one these tests are about: later steps are their own tests'. */
const v018Registry = () => new MigrationRegistry([{ owner: CORE_OWNER, migrations: CORE_MIGRATIONS.slice(0, 2), required: true }]);

const read = <T>(path: string, work: (db: Database) => T): T => {
  const db = new Database(path, { readonly: true });
  try { return work(db); } finally { db.close(); }
};
const hasTrigger = (path: string) => read(path, (db) => db.query("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'cron_message_status'").get() !== null);
const coreVersion = (path: string) => read(path, (db) => db.query<{ version: number }, []>("SELECT version FROM owner_versions WHERE owner = 'core'").get()!.version);
/** Everything the tasks and messages hold, row by row. */
const dump = (path: string) => read(path, (db) => {
  const rows = (table: string) => db.query(`SELECT * FROM ${table} ORDER BY rowid`).all();
  return { messages: rows("messages"), cron_jobs: rows("cron_jobs"), cron_runs: rows("cron_runs"), cron_events: rows("cron_events"), agents: rows("agents") };
});

/**
 * A database as v0.17 left it, at `path`: core at 1, the trigger there, and a task's runs in every state the trigger
 * moved them to (written as v0.17 did: a status UPDATE, the trigger doing the rest).
 */
function v017Database(path: string): number[] {
  const seed = new SqliteStore(path, v017Registry());
  const ids = (["received", "dispatching", "delivered", "answered", "failed", "rejected"] as const).map((_, at) =>
    seed.crons.fire(seed.crons.create("work", "a", { ...TASK, name: `Task ${at}` }, START), START + 60_000)!.id);
  seed.add("work", "a", { text: "hi", origin: "chat" });
  seed.close();
  const db = new Database(path);
  try {
    const set = (id: number, ...statuses: MessageStatus[]) => { for (const status of statuses) db.run("UPDATE messages SET status = ? WHERE id = ?", [status, id]); };
    set(ids[1]!, "dispatching");
    set(ids[2]!, "dispatching", "delivered");
    set(ids[3]!, "dispatching", "delivered", "answered");
    set(ids[4]!, "dispatching", "failed");
    set(ids[5]!, "rejected");
  } finally { db.close(); }
  expect(hasTrigger(path)).toBe(true);
  expect(coreVersion(path)).toBe(1);
  return ids;
}

test("core's step 2 drops the trigger of a v0.17 database with data, its rows as they were; reopening changes nothing", () => {
  const path = join(tempDir(), "household.db");
  const ids = v017Database(path);
  const before = dump(path);
  expect(before.cron_runs.map((run) => (run as { status: string }).status)).toEqual(["received", "dispatching", "delivered", "answered", "failed", "rejected"]);
  expect(before.cron_events.length).toBeGreaterThan(12);

  const store = new SqliteStore(path, v018Registry());
  try {
    expect(store.dataProblems).toEqual([]);
    expect(hasTrigger(path)).toBe(false);
    expect(coreVersion(path)).toBe(2);
    expect(dump(path)).toEqual(before);
    // The run moves once, by its listener only: one event, one stamp.
    expect(store.setStatus(ids[2]!, "answered", "delivered")).toBe(true);
    const events = store.crons.view("work", "a").events.filter(({ detail }) => detail === `Message ${ids[2]}`);
    expect(events.map(({ kind }) => kind)).toEqual(["answered", "delivered", "dispatching"]);
  } finally { store.close(); }

  const after = dump(path);
  const schema = read(path, (db) => db.query("SELECT type, name, sql FROM sqlite_master ORDER BY name").all());
  new SqliteStore(path, v018Registry()).close();
  expect(coreVersion(path)).toBe(2);
  expect(dump(path)).toEqual(after);
  expect(read(path, (db) => db.query("SELECT type, name, sql FROM sqlite_master ORDER BY name").all())).toEqual(schema);
});

test("core's step 2 upgrades a v0.17 database that has no trigger the same", () => {
  const path = join(tempDir(), "household.db");
  v017Database(path);
  const db = new Database(path);
  db.run("DROP TRIGGER cron_message_status");
  db.close();
  const before = dump(path);
  new SqliteStore(path, v018Registry()).close();
  expect(coreVersion(path)).toBe(2);
  expect(dump(path)).toEqual(before);
});

test("a crash in core's upgrade after the drop leaves the trigger and core's version as they were", () => {
  const path = join(tempDir(), "household.db");
  v017Database(path);
  const before = dump(path);
  const crashing = new MigrationRegistry([{ owner: CORE_OWNER, migrations: [...CORE_MIGRATIONS.slice(0, 2), () => { throw new Error("power cut"); }], required: true }]);
  expect(() => new SqliteStore(path, crashing)).toThrow("Household's own data could not be upgraded from version 1");
  expect(hasTrigger(path)).toBe(true);
  expect(coreVersion(path)).toBe(1);
  expect(dump(path)).toEqual(before);
  // The next start upgrades it.
  new SqliteStore(path, v018Registry()).close();
  expect(hasTrigger(path)).toBe(false);
  expect(coreVersion(path)).toBe(2);
});

test("v0.17 refuses the upgraded database in plain words: as it opens and at a start's check; its rows stay", () => {
  const path = join(tempDir(), "household.db");
  v017Database(path);
  new SqliteStore(path, v018Registry()).close();
  const before = dump(path);
  expect(() => new SqliteStore(path, v017Registry())).toThrow("Household's own data is version 2, newer than this Household knows (1)");
  expect(() => inspectMigrations({ configFile: join(tempDir(), "household.yaml"), database: path }, tempDir(), undefined, v017Registry()))
    .toThrow("is from a newer Household (Household's own data at version 2); update Household");
  expect(dump(path)).toEqual(before);
  expect(coreVersion(path)).toBe(2);
});

test("a listener that fails never rolls the status change back: nothing of its own is written, and reconcile catches the run up", () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  try {
    const cron = store.crons.fire(store.crons.create("work", "a", TASK, START), START + 60_000)!;
    store.setStatus(cron.id, "dispatching");
    const before = dump(path);
    // The task's events refuse every write: its listener throws as it adds the event, after it moved the run.
    const db = new Database(path);
    db.run("CREATE TRIGGER no_events BEFORE INSERT ON cron_events BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(store.setStatus(cron.id, "delivered", "dispatching")).toBe(true);
    expect(store.unfinished("work", "a")[0]!.status).toBe("delivered");
    const after = dump(path);
    expect({ ...after, messages: before.messages }).toEqual(before);
    // Its events writable again: the next check catches the run up, once, saying so.
    db.run("DROP TRIGGER no_events");
    db.close();
    expect(store.crons.reconcile()).toBe(1);
    expect(store.crons.reconcile()).toBe(0);
    expect(cronState(store).runs[0]).toMatchObject({ status: "delivered", delivered: T });
    expect(cronState(store).events.at(-1)).toEqual({ kind: "delivered", detail: `Message ${cron.id} (caught up)`, at: T });
  } finally { store.close(); }
});

test("status listeners hear their own origin's changes only, in the order they were registered", () => {
  const listeners = new MessageStatusListeners();
  const heard: string[] = [];
  listeners.on("cron", ({ id, from, to }) => { heard.push(`first ${id} ${from}>${to}`); return undefined; });
  listeners.on("inbox", ({ id }) => { heard.push(`inbox ${id}`); return undefined; });
  listeners.on("cron", ({ id }) => { heard.push(`second ${id}`); return undefined; });
  listeners.notify({ id: 1, origin: "cron", from: "received", to: "delivered" });
  listeners.notify({ id: 2, origin: "chat", from: "received", to: "failed" });
  expect(heard).toEqual(["first 1 received>delivered", "second 1"]);
});
