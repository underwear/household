// A scheduled task's run follows its message's status (F4): every status change of a cron message moves the run and
// adds an event. This table pins what the trigger `cron_message_status` did (v0.17) and what the run's listener does
// now: the same, transition by transition. Since P5.3b the listener hears a change after it commits (scheduled turns'
// core side, p5-design.md §3.4 M7), never inside core's transaction; since P5.4 it is the scheduled tasks plugin's
// (src/plugins/cron), told through `ctx.turns.on`: a change rolled back is never heard, and one the listener fails to
// follow stays committed, its run caught up by `reconcile`.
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
import { cronKit, tasksAt, type CronKit } from "./cron-kit";

const TASK = { name: "Check build", body: "Inspect yesterday's build.", at: "2026-11-05T12:01:00" };
/** A time SQLite wrote (`strftime('%Y-%m-%dT%H:%M:%fZ')`), or what a column holds. */
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const time = (value: string | null) => (value !== null && TIME.test(value) ? "<time>" : value);

/** A kit (on the database at `path`) with one fired task of `a` (its message: `cron`), a chat message of `a` and a fired task of `b`. */
async function seeded(path?: string) {
  const kit = cronKit(path ? { path } : {});
  await kit.start();
  await kit.call("cron_create", "a", TASK);
  await kit.call("cron_create", "b", TASK);
  kit.tick(60_000);
  const cron = kit.admitted.find((each) => each.bot === "a")!.message;
  const other = kit.admitted.find((each) => each.bot === "b")!.message;
  const chat = kit.store.add("work", "a", { text: "hi", origin: "chat" });
  return { kit, store: kit.store, cron, chat, other };
}

/** What the task's view holds of pet `pet`'s runs and events (times as `<time>`, events oldest first). */
async function cronState(kit: CronKit, pet = "a") {
  const { runs, events } = (await kit.api("GET", tasksAt(pet))).body as { runs: { status: string; delivered: string | null; started: string | null; finished: string | null; result: string | null; error: string | null; message: number }[]; events: { kind: string; detail: string; at: string }[] };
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
  test(`a cron message's status change moves its run: ${row.name}`, async () => {
    const { kit, store, cron, chat, other } = await seeded();
    const before = await cronState(kit, "b");
    const set = row.steps.map(({ status, expected, on = "cron" }) => store.setStatus(on === "cron" ? cron.id : on === "chat" ? chat.id : 999, status, expected));
    expect(set).toEqual(row.set);
    expect(await cronState(kit)).toEqual({
      runs: [{ message: cron.id, status: row.status, delivered: row.delivered, started: null, finished: row.finished, result: null, error: null }],
      events: row.events.map((kind) => ({ kind, detail: `Message ${cron.id}`, at: T })),
    });
    // Another task's run never moves with it.
    expect(await cronState(kit, "b")).toEqual(before);
    expect(other.id).not.toBe(cron.id);
  });
}

test("a deleted bot's queue fails with its scheduled tasks gone, in the records' own deletion (legacy rows, P5.4 review H2); another bot's run stays", async () => {
  const { kit, store, cron, other } = await seeded();
  store.setStatus(cron.id, "dispatching");
  store.setStatus(other.id, "delivered");
  const before = await cronState(kit, "b");
  expect(store.botsWithRecords("work").sort()).toEqual(["a", "b"]);
  // The plugin keeps no bots' data hook of its own: its rows are the records' to count and delete.
  expect(kit.host.botDataHooks().find((each) => each.plugin === "cron")).toBeUndefined();
  store.forgetBot("work", "a");
  expect(store.unfinished("work", "a")).toEqual([]);
  expect([store.hasBotRecords("work", "a"), store.hasBotRecords("work", "b")]).toEqual([false, true]);
  expect(await cronState(kit)).toEqual({ runs: [], events: [] });
  expect(await cronState(kit, "b")).toEqual(before);
  expect(before.runs[0]).toMatchObject({ status: "delivered", delivered: T });
});

test("a status change rolled back leaves the run as it was", async () => {
  const { kit, store, cron } = await seeded();
  store.setStatus(cron.id, "dispatching");
  const before = await cronState(kit);
  const runStatus = () => (store as unknown as { db: Database }).db.query<{ status: string }, [number]>("SELECT status FROM cron_runs WHERE message=?").get(cron.id)!.status;
  expect(() => store.transaction(() => {
    store.setStatus(cron.id, "delivered");
    // Not heard inside the transaction: only once it commits (P5.3b).
    expect(runStatus()).toBe("dispatching");
    throw new Error("the rest of the work failed");
  })).toThrow("the rest of the work failed");
  expect(store.unfinished("work", "a")[0]!.status).toBe("dispatching");
  expect(await cronState(kit)).toEqual(before);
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
  // Six fired tasks, as v0.17 fired one: the task, its message (origin cron) and its run, in one go.
  const ids = (["received", "dispatching", "delivered", "answered", "failed", "rejected"] as const).map((_, at) => {
    const message = seed.add("work", "a", { text: `Task ${at}`, origin: "cron" });
    const db = (seed as unknown as { db: Database }).db;
    db.run("INSERT INTO cron_jobs (id,house,pet,name,body,at,cron,localAt,revision,state,created,updated) VALUES (?,?,?,?,?,?,NULL,?,2,'fired',?,?)",
      [`job-${at}`, "work", "a", `Task ${at}`, TASK.body, "2026-11-05T12:01:00.000Z", TASK.at, "2026-11-05T12:00:00.000Z", "2026-11-05T12:01:00.000Z"]);
    db.run("INSERT INTO cron_runs (job,name,body,scheduled,queued,message,status) VALUES (?,?,?,?,?,?,'received')", [`job-${at}`, `Task ${at}`, TASK.body, "2026-11-05T12:01:00.000Z", "2026-11-05T12:01:00.000Z", message.id]);
    db.run("INSERT INTO cron_events (job,at,kind,detail) VALUES (?,?,'queued',?)", [`job-${at}`, "2026-11-05T12:01:00.000Z", `Message ${message.id}`]);
    return message.id;
  });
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
    // With no trigger, a status change moves the message alone (the plugin's listener moves the run: the rows above).
    expect(store.setStatus(ids[2]!, "answered", "delivered")).toBe(true);
    expect(read(path, (db) => db.query("SELECT status FROM cron_runs WHERE message = ?").get(ids[2]!))).toEqual({ status: "delivered" });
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

test("a listener that fails never rolls the status change back: nothing of its own is written, and reconcile catches the run up", async () => {
  const path = join(tempDir(), "household.db");
  const { kit, store, cron } = await seeded(path);
  store.setStatus(cron.id, "dispatching");
  const before = dump(path);
  // The task's events refuse every write: its listener throws as it adds the event, after it moved the run.
  const db = new Database(path);
  db.run("CREATE TRIGGER no_events BEFORE INSERT ON cron_events BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  expect(store.setStatus(cron.id, "delivered", "dispatching")).toBe(true);
  expect(store.unfinished("work", "a")[0]!.status).toBe("delivered");
  const after = dump(path);
  expect({ ...after, messages: before.messages }).toEqual(before);
  // Its listener failing makes the plugin not work fully; it goes on.
  expect(kit.host.list().find((each) => each.id === "cron")!.state).toBe("degraded");
  // Its events writable again: the next check (once a minute) catches the run up, once, saying so.
  db.run("DROP TRIGGER no_events");
  db.close();
  kit.tick(60_000);
  expect((await cronState(kit)).runs[0]).toMatchObject({ status: "delivered", delivered: T });
  expect((await cronState(kit)).events.at(-1)).toEqual({ kind: "delivered", detail: `Message ${cron.id} (caught up)`, at: T });
  kit.tick(60_000);
  expect((await cronState(kit)).events.filter((each) => each.kind === "delivered")).toHaveLength(1);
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
