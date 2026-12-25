// The stored approvals (P2.2): their table, the moves of the model only, one claim of an execution, retention, the
// start's claim on what an earlier run left, and the durability the claim relies on.
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APPROVAL_STATES, type ApprovalState } from "../../src/core/approval-records";
import { APPROVAL_RETENTION, ApprovalLocked, approvalRunFile, basisBlobs, runLineageFile, type RunLineage, type StoredApproval } from "../../src/infra/approval-store";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

const NOW = Date.parse("2026-12-23T10:00:00Z");
let made = 0;
/** A record as a provider would insert it: pending, durable, this store's run unless said. */
const approval = (store: SqliteStore, over: Partial<StoredApproval> = {}): StoredApproval => ({
  id: `a-${++made}`, provider: "connector:kind", operation: "things.create", operationVersion: 1, house: "home", agent: "alice", incarnation: "inc-1",
  connection: "conn-1", accountId: "subject-1", account: "me@example.org", policy: "approval", durable: true, keyNamespace: "writes",
  idempotencyKey: `key-${made}`, requestHash: "hash", params: { title: "x" }, basis: '{"v":1}', fingerprint: "fp", state: "pending", cards: [],
  run: store.approvals.run, createdAt: NOW, updatedAt: NOW, expiresAt: NOW + 600_000, data: {}, ...over,
});
const memoryLineage = (run?: string): RunLineage & { runs: string[] } => {
  const runs: string[] = [];
  let last = run;
  return { runs, read: () => last, write: (next) => { runs.push(next); last = next; } };
};
const declared = { provider: () => true, operation: () => true, blobs: () => true };

test("a record is kept as given and read back whole; its request id stays used; another provider's or agent's are listed apart", () => {
  const store = new SqliteStore(":memory:");
  const record = approval(store, { cards: [{ channel: "web:admin", place: "p", ref: "r", split: false, format: "html", headline: "h", run: "run-x", reposts: 0 }], decidedBy: { via: "chat", channel: "c" }, result: { ok: 1 }, detail: "d", lockKey: "lock" });
  store.approvals.insert(record);
  expect(store.approvals.get(record.id)).toEqual(record);
  expect(store.approvals.byKey("writes", record.idempotencyKey)).toEqual(record);
  expect(store.approvals.byKey("smtp", record.idempotencyKey)).toBeUndefined();
  expect(store.approvals.used("writes", record.idempotencyKey)).toEqual({ approval: record.id, requestHash: "hash" });
  const bob = approval(store, { agent: "bob", state: "done", endedAt: NOW });
  const work = approval(store, { house: "work" });
  store.approvals.insert(bob);
  store.approvals.insert(work);
  // Those ended first, each part in the order they were made.
  expect(store.approvals.list().map(({ id }) => id)).toEqual([bob.id, record.id, work.id]);
  expect(store.approvals.list({ house: "home", agent: "alice" }).map(({ id }) => id)).toEqual([record.id]);
  expect(store.approvals.openIds()).toEqual([record.id, work.id]);
});

test("a record is found by one of its cards' posts, in its workspace only, by the whole ref", () => {
  const store = new SqliteStore(":memory:");
  const card = (ref: string) => ({ channel: "c", place: "p", ref, split: false, format: "html" as const, headline: "h", run: "run-x", reposts: 0 });
  const one = approval(store, { cards: [card("t.1.5"), card("t.1.9")] });
  store.approvals.insert(one);
  store.approvals.insert(approval(store, { house: "work", cards: [card("t.1.7")] }));
  expect(store.approvals.byCard("home", "c", "t.1.9")?.id).toBe(one.id);
  expect(store.approvals.byCard("home", "c", "t.1.7")).toBeUndefined(); // another workspace's
  expect(store.approvals.byCard("home", "c", "t.1.")).toBeUndefined();
  expect(store.approvals.byCard("home", "c", "%")).toBeUndefined();
});

test("a card is found only by the channel that posted it (D11); one kept without its channel's key, by the channel its place names", () => {
  const store = new SqliteStore(":memory:");
  const card = (ref: string, channel: string, place = `pet:alice@${channel || "telegram-private:1"}`) => ({ channel, place, ref, split: false, format: "html" as const, headline: "h", run: "run-x", reposts: 0 });
  // Two messengers' cards under one ref, and an old-format one (no key kept) under another.
  const dm = approval(store, { cards: [card("t.1.9", "telegram-private:1")] });
  const other = approval(store, { cards: [card("t.1.9", "fake-messenger:x")] });
  const old = approval(store, { cards: [card("t.1.8", "")] });
  const nowhere = approval(store, { cards: [card("t.1.7", "", "p")] });
  for (const record of [dm, other, old, nowhere]) store.approvals.insert(record);
  expect(store.approvals.byCard("home", "telegram-private:1", "t.1.9")?.id).toBe(dm.id);
  expect(store.approvals.byCard("home", "fake-messenger:x", "t.1.9")?.id).toBe(other.id);
  expect(store.approvals.byCard("home", "slack-private:T1:D1", "t.1.9")).toBeUndefined();
  expect(store.approvals.byCard("home", "telegram-private:1", "t.1.8")?.id).toBe(old.id); // its place's channel
  expect(store.approvals.byCard("home", "fake-messenger:x", "t.1.8")).toBeUndefined();
  expect(store.approvals.byCard("home", "", "t.1.7")).toBeUndefined(); // neither key nor place says: no channel's
  expect(store.approvals.byCard("home", "p", "t.1.7")).toBeUndefined();
});

test("one open record per lock key: a second is refused while the first is open, and allowed once it ended", () => {
  const store = new SqliteStore(":memory:");
  const first = approval(store, { lockKey: "draft:subject/d1", state: "preparing" });
  store.approvals.insert(first);
  expect(() => store.approvals.insert(approval(store, { lockKey: "draft:subject/d1" }))).toThrow(ApprovalLocked);
  // Refused whole: no record, its request id not marked used.
  expect(store.approvals.list()).toHaveLength(1);
  expect(store.approvals.used("writes", `key-${made}`)).toBeUndefined();
  store.approvals.update(first.id, ["preparing"], { state: "cancelled" }, NOW);
  store.approvals.insert(approval(store, { lockKey: "draft:subject/d1" }));
  expect(store.approvals.list().map(({ state }) => state)).toEqual(["cancelled", "pending"]);
});

test("a change is made only from the states it names, by a move the model has; who asked never changes, an incarnation is stamped only where none is", () => {
  const store = new SqliteStore(":memory:");
  const record = approval(store);
  store.approvals.insert(record);
  expect(store.approvals.update(record.id, ["preparing"], { state: "cancelled" }, NOW + 1)).toBeUndefined();
  expect(store.approvals.get(record.id)!.state).toBe("pending");
  expect(() => store.approvals.update(record.id, ["pending"], { state: "done" }, NOW + 1)).toThrow("no move from pending to done");
  const ended = store.approvals.update(record.id, ["pending"], { state: "denied", detail: "No." }, NOW + 2)!;
  expect(ended).toMatchObject({ state: "denied", detail: "No.", updatedAt: NOW + 2, endedAt: NOW + 2 });
  expect(store.approvals.get(record.id)).toEqual(ended);
  expect(() => store.approvals.update(record.id, APPROVAL_STATES, { incarnation: "inc-2" }, NOW + 3)).toThrow("incarnation is recorded already");
  const legacy = approval(store, { incarnation: undefined, state: "done", endedAt: NOW });
  store.approvals.insert(legacy);
  expect(store.approvals.update(legacy.id, APPROVAL_STATES, { incarnation: "retired" }, NOW + 3)!.incarnation).toBe("retired");
});

test("an execution is claimed once: by the record the owner saw, decided before it expired; the claim's commit is forced to the disk, then as before", () => {
  const store = new SqliteStore(join(tempDir(), "household.db"));
  const record = approval(store);
  store.approvals.insert(record);
  const claim = { fingerprint: "fp", lockedAt: NOW, decidedBy: { via: "admin" as const }, at: NOW + 5 };
  expect(store.approvals.claim(record.id, { ...claim, fingerprint: "other" })).toBe(false);
  expect(store.approvals.claim(record.id, { ...claim, lockedAt: record.expiresAt })).toBe(false);
  expect(store.approvals.claim(record.id, claim)).toBe(true);
  expect(store.approvals.claim(record.id, claim)).toBe(false);
  expect(store.approvals.get(record.id)).toMatchObject({ state: "executing", decidedBy: { via: "admin" }, decidedAt: NOW + 5 });
  // Decided in time, claimed late (a slow check in between): still its owner's approval.
  const late = approval(store, { expiresAt: NOW + 10 });
  store.approvals.insert(late);
  expect(store.approvals.claim(late.id, { ...claim, lockedAt: NOW + 9, at: NOW + 60_000 })).toBe(true);
  // A move to executing by `update` (an automatic change) is forced to the disk the same way.
  const auto = approval(store, { policy: "auto", state: "preparing" });
  store.approvals.insert(auto);
  expect(store.approvals.update(auto.id, ["preparing"], { state: "executing", decidedBy: { via: "policy" } }, NOW)!.state).toBe("executing");
  const db = (store as unknown as { db: Database }).db;
  expect(db.query<{ fullfsync: number }, []>("PRAGMA fullfsync").get()!.fullfsync).toBe(0);
  store.close();
});

test("one path to executing what the owner was asked: claim; update sets it only for a change made without asking, being prepared", () => {
  const store = new SqliteStore(":memory:");
  const asked = approval(store), preparing = approval(store, { state: "preparing" }), auto = approval(store, { state: "preparing", policy: "auto" });
  for (const each of [asked, preparing, auto]) store.approvals.insert(each);
  expect(() => store.approvals.update(asked.id, ["pending"], { state: "executing" }, NOW)).toThrow("claimed (claim), never set");
  expect(() => store.approvals.update(preparing.id, ["preparing"], { state: "executing" }, NOW)).toThrow("claimed (claim), never set");
  expect(store.approvals.update(auto.id, ["preparing"], { state: "executing", decidedBy: { via: "policy" } }, NOW)!.state).toBe("executing");
  expect(store.approvals.get(asked.id)!.state).toBe("pending");
});

test("what is fingerprinted changes only while it is prepared; a durable record is claimed only with its basis and fingerprint", () => {
  const store = new SqliteStore(":memory:");
  const preparing = approval(store, { state: "preparing", basis: undefined, fingerprint: "" });
  store.approvals.insert(preparing);
  expect(store.approvals.update(preparing.id, ["preparing"], { basis: '{"v":1,"x":1}', fingerprint: "fp2" }, NOW)).toMatchObject({ basis: '{"v":1,"x":1}', fingerprint: "fp2" });
  store.approvals.update(preparing.id, ["preparing"], { state: "pending" }, NOW);
  expect(() => store.approvals.update(preparing.id, ["pending"], { basis: '{"v":1,"x":2}' }, NOW)).toThrow("change only while it is prepared");
  expect(() => store.approvals.update(preparing.id, ["pending"], { fingerprint: "fp3" }, NOW)).toThrow("change only while it is prepared");
  const claim = { lockedAt: NOW, decidedBy: { via: "admin" as const }, at: NOW };
  // Durable without a basis, or with an empty fingerprint: never claimed.
  const bare = approval(store, { basis: undefined }), blank = approval(store, { fingerprint: "" });
  store.approvals.insert(bare);
  store.approvals.insert(blank);
  expect(store.approvals.claim(bare.id, { ...claim, fingerprint: "fp" })).toBe(false);
  expect(store.approvals.claim(blank.id, { ...claim, fingerprint: "" })).toBe(false);
  // One this run carries out (not durable) has none until its provider runs it by name: claimed so.
  const inRun = approval(store, { durable: false, basis: undefined, fingerprint: "" });
  store.approvals.insert(inRun);
  expect(store.approvals.claim(inRun.id, { ...claim, fingerprint: "" })).toBe(true);
});

test("a claim's commit is forced to the disk: fullfsync on before its update and off after, also when the update throws", () => {
  const store = new SqliteStore(":memory:");
  const record = approval(store), failing = approval(store);
  store.approvals.insert(record);
  store.approvals.insert(failing);
  const original = Database.prototype.run;
  const calls: string[] = [];
  let throwing = false;
  const run = spyOn(Database.prototype, "run").mockImplementation(function (this: Database, sql: string, ...rest: unknown[]) {
    const text = String(sql).replace(/\s+/g, " ").trim();
    if (text.startsWith("PRAGMA fullfsync") || text.startsWith("UPDATE approvals")) calls.push(text.startsWith("UPDATE") ? "UPDATE" : text);
    if (throwing && text.startsWith("UPDATE approvals")) throw new Error("disk I/O error");
    return (original as (...args: unknown[]) => ReturnType<Database["run"]>).call(this, sql, ...rest);
  } as Database["run"]);
  try {
    expect(store.approvals.claim(record.id, { fingerprint: "fp", lockedAt: NOW, decidedBy: { via: "admin" }, at: NOW })).toBe(true);
    expect(calls).toEqual(["PRAGMA fullfsync = ON", "UPDATE", "PRAGMA fullfsync = OFF"]);
    calls.length = 0;
    throwing = true;
    expect(() => store.approvals.claim(failing.id, { fingerprint: "fp", lockedAt: NOW, decidedBy: { via: "admin" }, at: NOW })).toThrow("disk I/O error");
    expect(calls).toEqual(["PRAGMA fullfsync = ON", "UPDATE", "PRAGMA fullfsync = OFF"]);
  } finally { run.mockRestore(); }
  expect(store.approvals.get(failing.id)!.state).toBe("pending");
});

test("every commit is synced, every checkpoint with a full barrier: set as the database opens, and read back", () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  const db = (store as unknown as { db: Database }).db;
  expect(db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()!.synchronous).toBe(2);
  expect(db.query<{ checkpoint_fullfsync: number }, []>("PRAGMA checkpoint_fullfsync").get()!.checkpoint_fullfsync).toBe(1);
  store.close();
  // Set, never left to a build's default (Apple's SQLite has checkpoint_fullfsync on, others off).
  const run = spyOn(Database.prototype, "run");
  try {
    new SqliteStore(":memory:").close();
    const pragmas = run.mock.calls.map(([sql]) => String(sql)).filter((sql) => sql.startsWith("PRAGMA"));
    expect(pragmas).toContain("PRAGMA synchronous = FULL");
    expect(pragmas).toContain("PRAGMA checkpoint_fullfsync = ON");
  } finally { run.mockRestore(); }
});

test("retention: an ended record goes after 30 days, or past its workspace's newest 200; an open one never; its request id stays used", () => {
  const store = new SqliteStore(":memory:");
  const old = approval(store, { state: "done", endedAt: NOW - APPROVAL_RETENTION.ms - 1 });
  const waiting = approval(store, { createdAt: NOW - 90 * 86400_000 });
  store.approvals.insert(old);
  store.approvals.insert(waiting);
  const ended = Array.from({ length: APPROVAL_RETENTION.perWorkspace + 1 }, (_, at) => approval(store, { state: "denied", endedAt: NOW - 1000 + at }));
  for (const each of ended) store.approvals.insert(each);
  // Another workspace's are counted apart.
  const other = approval(store, { house: "work", state: "done", endedAt: NOW - 5000 });
  store.approvals.insert(other);
  expect(store.approvals.prune(NOW).sort()).toEqual([old.id, ended[0]!.id].sort());
  expect(store.approvals.get(waiting.id)?.state).toBe("pending");
  expect(store.approvals.get(other.id)?.state).toBe("done");
  expect(store.approvals.list({ house: "home" }).filter(({ state }) => state === "denied")).toHaveLength(APPROVAL_RETENTION.perWorkspace);
  expect(store.approvals.used("writes", old.idempotencyKey)).toEqual({ approval: old.id, requestHash: "hash" });
});

test("the start's claim: what an earlier run left meets its fate; a waiting record is kept only on the same lineage; this run's own are untouched; the lineage written last", () => {
  const path = join(tempDir(), "household.db");
  const before = new SqliteStore(path);
  const lineage = memoryLineage();
  expect(before.approvals.claimStart({ lineage, now: NOW, ...declared })).toEqual({ run: before.approvals.run, kept: [], ended: [] });
  const states: ApprovalState[] = ["preparing", "pending", "executing", "done"];
  const records = Object.fromEntries(states.map((state) => [state, approval(before, { state, policy: state === "preparing" ? "auto" : "approval" })]));
  for (const record of Object.values(records)) before.approvals.insert(record);
  const notDurable = approval(before, { durable: false });
  before.approvals.insert(notDurable);
  before.close();

  const store = new SqliteStore(path);
  // Written by this run before its claim (none should be): its own, never a restart's business.
  const own = approval(store, { durable: false });
  store.approvals.insert(own);
  const claimed = store.approvals.claimStart({ lineage, now: NOW + 1, ...declared });
  expect(claimed).toEqual({
    run: store.approvals.run, lastRun: before.approvals.run, kept: [records.pending!.id],
    ended: [{ id: records.preparing!.id, state: "cancelled", reason: "preparing" }, { id: records.executing!.id, state: "unknown", reason: "executing" }, { id: notDurable.id, state: "cancelled", reason: "not-durable" }],
  });
  expect(store.approvals.get(records.pending!.id)).toMatchObject({ state: "pending", run: store.approvals.run });
  expect(store.approvals.get(own.id)).toMatchObject({ state: "pending", run: store.approvals.run });
  expect(store.approvals.get(records.done!.id)).toMatchObject({ state: "done", run: before.approvals.run });
  expect(lineage.runs).toEqual([before.approvals.run, store.approvals.run]);
  store.close();

  // Restored elsewhere (another lineage): what waited is cancelled, never decided again.
  const restored = new SqliteStore(path);
  const elsewhere = restored.approvals.claimStart({ lineage: memoryLineage("run-00000000-0000-0000-0000-000000000000"), now: NOW + 2, ...declared });
  expect(elsewhere.ended).toEqual([{ id: records.pending!.id, state: "cancelled", reason: "lineage" }, { id: own.id, state: "cancelled", reason: "lineage" }]);
  restored.close();
});

test("a row that does not parse is never handed out, and a start ends it as one under way would: waiting cancelled, executing unknown", () => {
  const path = join(tempDir(), "household.db");
  const before = new SqliteStore(path);
  const waiting = approval(before), executing = approval(before, { state: "executing" }), fine = approval(before);
  for (const each of [waiting, executing, fine]) before.approvals.insert(each);
  before.close();
  const raw = new Database(path);
  raw.run("UPDATE approvals SET params = '{not json' WHERE id = ?", [waiting.id]);
  raw.run("UPDATE approvals SET cards = '[{\"channel\":1}]' WHERE id = ?", [executing.id]);
  raw.close();
  const store = new SqliteStore(path);
  expect(store.approvals.get(waiting.id)).toBeUndefined();
  expect(store.approvals.list().map(({ id }) => id)).toEqual([fine.id]);
  expect(store.approvals.unreadable()).toEqual([waiting.id, executing.id]);
  const claimed = store.approvals.claimStart({ lineage: memoryLineage(before.approvals.run), now: NOW, ...declared });
  expect(claimed.ended).toEqual([{ id: waiting.id, state: "cancelled", reason: "unreadable" }, { id: executing.id, state: "unknown", reason: "unreadable" }]);
  expect(claimed.kept).toEqual([fine.id]);
  // Why each ended is kept with it, so a card closed later still says Household restarted.
  const states = new Database(path).query<{ id: string; state: string; end_reason: string | null }, []>("SELECT id, state, end_reason FROM approvals ORDER BY rowid").all();
  expect(states).toEqual([{ id: waiting.id, state: "cancelled", end_reason: "unreadable" }, { id: executing.id, state: "unknown", end_reason: "unreadable" }, { id: fine.id, state: "pending", end_reason: null }]);
  store.close();
});

test("the lineage file: none when missing or not a run's id; written whole, its owner's alone", () => {
  const dir = tempDir();
  const lineage = runLineageFile(approvalRunFile(dir));
  expect(lineage.read()).toBeUndefined();
  writeFileSync(approvalRunFile(dir), "garbage\n");
  expect(lineage.read()).toBeUndefined();
  const run = "run-0f8fad5b-d9cb-469f-a165-70867728950e";
  lineage.write(run);
  expect(lineage.read()).toBe(run);
  expect(readFileSync(approvalRunFile(dir), "utf8")).toBe(`${run}\n`);
  expect(statSync(approvalRunFile(dir)).mode & 0o777).toBe(0o600);
  expect(existsSync(`${approvalRunFile(dir)}.${process.pid}.tmp`)).toBe(false);
});

test("the blobs a basis says its record carries; none without one, or from one that does not say", () => {
  expect(basisBlobs({ basis: undefined })).toEqual([]);
  expect(basisBlobs({ basis: "{not json" })).toEqual([]);
  expect(basisBlobs({ basis: '{"v":1}' })).toEqual([]);
  expect(basisBlobs({ basis: JSON.stringify({ v: 1, blobs: [{ name: "a.pdf", type: "application/pdf", size: 3, sha256: "ab" }, { type: "message/rfc822", size: 9, sha256: "cd" }] }) }))
    .toEqual([{ name: "a.pdf", type: "application/pdf", size: 3, sha256: "ab" }, { type: "message/rfc822", size: 9, sha256: "cd" }]);
});
