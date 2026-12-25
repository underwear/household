// The approvals' service (P2.3): one place a decision is taken, from a chat card or the admin; the deciding lock and its
// expiry; one claim; an end every way it can come (denied, expired, withdrawn, failed, unknown); nothing of what a
// record carries in the log.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { NotDone } from "../../src/core/approval-records";
import { HouseholdError } from "../../src/core/errors";
import { ApprovalService, CARD_GRACE_MS, chunkedSha256, HASH_CHUNK, SWEEP_MS, WITHDRAWN, type InRunExecutor } from "../../src/app/approvals";
import { connectorWriteCard } from "../../src/app/connector-writes";
import type { StoredApproval } from "../../src/infra/approval-store";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

const NOW = Date.parse("2026-12-23T10:00:00Z");
const SECRET_PARAM = "the-body-of-a-private-email";

/** A clock that stands still, and timers run only when it is moved past them. */
function manualTime() {
  let now = NOW;
  const timers: { at: number; run: () => void; live: boolean }[] = [];
  return {
    now: () => now,
    after: (ms: number, run: () => void) => { const timer = { at: now + ms, run, live: true }; timers.push(timer); return () => { timer.live = false; }; },
    tick(ms: number) { now += ms; for (const timer of [...timers]) if (timer.live && timer.at <= now) { timer.live = false; timer.run(); } },
    /** Time passes, its timers not run yet (a decision that comes before its expiry's timer does). */
    skip(ms: number) { now += ms; },
  };
}

function setup() {
  const store = new SqliteStore(":memory:");
  const time = manualTime();
  const lines: string[] = [];
  const service = new ApprovalService({ store: store.approvals, now: time.now, after: time.after, log: (line) => lines.push(line) });
  let made = 0;
  const record = (over: Partial<StoredApproval> = {}): StoredApproval => {
    const basis = over.durable === false ? undefined : `{"v":1,"n":${++made}}`;
    return {
      id: `rec-${++made}-0000-0000`, provider: "connector:kind", operation: "things.create", operationVersion: 1, house: "home", agent: "alice", incarnation: "inc-1",
      connection: "conn-1", accountId: "subject-1", account: "me@example.org", policy: "approval", durable: true, keyNamespace: "writes", idempotencyKey: `key-${made}`,
      requestHash: "hash", params: { text: SECRET_PARAM }, ...(basis ? { basis, fingerprint: createHash("sha256").update(basis).digest("hex") } : { fingerprint: "" }),
      state: "preparing", cards: [], run: store.approvals.run, createdAt: NOW, updatedAt: NOW, expiresAt: NOW + 600_000, data: {}, ...over,
    };
  };
  /** A record made, asked for (waiting), with its executor counting what it did. */
  const waiting = (executor: Partial<InRunExecutor> = {}, over: Partial<StoredApproval> = {}, signals: AbortSignal[] = []) => {
    const calls = { execute: 0, recheck: 0, authorize: 0 };
    const r = record(over);
    service.create(r, {
      authorize: () => { calls.authorize++; executor.authorize?.(); },
      execute: async (signal) => { calls.execute++; return executor.execute ? executor.execute(signal) : { ok: true }; },
      recheck: async (signal) => { calls.recheck++; await executor.recheck?.(signal); },
      ...(executor.unavailable ? { unavailable: executor.unavailable } : {}),
    }, signals);
    const ended = service.ended(r.id)!;
    expect(service.ask(r.id)).toBe(true);
    return { id: r.id, record: r, calls, ended };
  };
  return { store, time, lines, service, record, waiting };
}

test("stopped, the service keeps no timer: an expiry due later touches nothing (its store may be closed by then), whatever its records were doing", async () => {
  const s = setup();
  // One waiting, one being decided (its check held), one being carried out (its execution held).
  s.waiting({}, { durable: false });
  const deciding = s.waiting({ recheck: () => new Promise<void>(() => {}) });
  void s.service.decide(deciding.id, "approve", { via: "admin", fingerprint: deciding.record.fingerprint });
  const executing = s.waiting({ execute: () => new Promise(() => {}) });
  void s.service.decide(executing.id, "approve", { via: "admin", fingerprint: executing.record.fingerprint });
  await Bun.sleep(0);
  s.service.stop();
  s.store.close();
  // Their expiry's time comes: nothing reads the closed store.
  expect(() => s.time.tick(700_000)).not.toThrow();
});

test("its store closed under it, never stopped: an expiry that comes then does nothing and throws nothing, and every other timer stops", async () => {
  const s = setup();
  const first = s.waiting({}, { expiresAt: NOW + 600_000 });
  const second = s.waiting({}, { expiresAt: NOW + 900_000 });
  void first; void second;
  s.service.start(); // its daily sweep too
  const unhandled: unknown[] = [];
  const onError = (error: unknown) => { unhandled.push(error); };
  process.on("uncaughtException", onError);
  process.on("unhandledRejection", onError);
  try {
    s.store.close();
    expect(() => s.time.tick(700_000)).not.toThrow();
    expect(() => s.time.tick(300_000)).not.toThrow();
    expect(() => s.time.tick(2 * 86_400_000)).not.toThrow();
    await Bun.sleep(0);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("uncaughtException", onError);
    process.off("unhandledRejection", onError);
  }
});

test("an approval is claimed once: a second decision meanwhile is refused as being decided, one after it as decided elsewhere; it executes once", async () => {
  const s = setup();
  let release!: () => void;
  const w = s.waiting({ recheck: () => new Promise<void>((resolve) => { release = resolve; }) });
  const admin = s.service.decide(w.id, "approve", { via: "admin", fingerprint: w.record.fingerprint });
  await Promise.resolve();
  // The chat card pressed while the admin's decision is checked: refused, the card stays.
  expect(await s.service.decide(w.id, "approve", { via: "chat", fingerprint: w.record.fingerprint })).toEqual({ refused: "deciding", words: "It is being decided already", closed: false });
  release();
  expect(await admin).toEqual({ taken: "approved" });
  const end = await w.ended;
  expect(end.record).toMatchObject({ state: "done", decidedBy: { via: "admin" }, result: { ok: true } });
  expect(w.calls).toEqual({ execute: 1, recheck: 1, authorize: 1 });
  // A press afterwards: the card shows it was decided in the admin, and closes.
  expect(await s.service.decide(w.id, "approve", { via: "chat", fingerprint: w.record.fingerprint })).toEqual({ refused: "not-waiting", words: "Already decided in the admin", closed: true });
  expect(w.calls.execute).toBe(1);
});

test("a chat card's press goes through the service: claimed shows its working words; decided elsewhere closes it saying so; refused, it stays with why", async () => {
  const s = setup();
  const w = s.waiting();
  const write = { id: w.id, provider: "slack" as const, connection: "c", account: "me", operation: "chat.postMessage", params: { text: "hi" }, state: "pending" as const, expiresAt: new Date(NOW + 600_000).toISOString() };
  // Decided in the admin first: the card's press finds it over.
  expect(await s.service.decide(w.id, "deny", { via: "admin", fingerprint: w.record.fingerprint })).toEqual({ taken: "denied" });
  const decide = (answer: "approved" | "denied") => s.service.decide(w.id, answer === "approved" ? "approve" : "deny", { via: "chat", fingerprint: w.record.fingerprint });
  const card = connectorWriteCard(write, NOW, undefined, decide);
  const state = await card.act!("pending", 0);
  expect(state).toBe("closed");
  expect(card.view(state)).toMatchObject({ outcome: "Already decided in the admin", interim: true });
  // Refused but still waiting (its connector not working): the card stays, its buttons with why under them.
  const other = s.waiting({ unavailable: () => "Its connector is not working now: try again once it works. Nothing was done." });
  const stays = connectorWriteCard({ ...write, id: other.id }, NOW, undefined, (answer) => s.service.decide(other.id, answer === "approved" ? "approve" : "deny", { via: "chat", fingerprint: other.record.fingerprint }));
  const after = await stays.act!("pending", 0);
  expect(after).toBe("pending");
  expect(stays.view(after)).toMatchObject({ choices: [["Approve change"], ["Don't change"]], note: "Its connector is not working now: try again once it works. Nothing was done." });
  // Claimed from the card: Sending…, and the card is the one that shows it (its ask is not closed under it).
  let finishing!: () => void;
  const third = s.waiting({ execute: () => new Promise((resolve) => { finishing = () => resolve({ ok: true }); }) });
  const asking = s.service.askingSignal(third.id);
  const claims = connectorWriteCard({ ...write, id: third.id }, NOW, undefined, (answer) => s.service.decide(third.id, answer === "approved" ? "approve" : "deny", { via: "chat", fingerprint: third.record.fingerprint }));
  const claimed = await claims.act!("pending", 0);
  expect([claimed, claims.view(claimed)]).toEqual(["approved", expect.objectContaining({ outcome: "Changing…", interim: true })]);
  expect(asking.aborted).toBe(false);
  finishing();
  await third.ended;
  expect(asking.aborted).toBe(true);
});

test("a decision from the admin closes the chat card asking for it; a denial ends it, nothing executed", async () => {
  const s = setup();
  const w = s.waiting();
  const asking = s.service.askingSignal(w.id);
  expect(await s.service.decide(w.id, "deny", { via: "admin", fingerprint: w.record.fingerprint })).toEqual({ taken: "denied" });
  expect(asking.aborted).toBe(true);
  expect((await w.ended).record).toMatchObject({ state: "denied", decidedBy: { via: "admin" }, detail: "No owner approval was granted. Nothing changed." });
  expect(w.calls).toEqual({ execute: 0, recheck: 0, authorize: 0 });
});

test("refused at once, the record as it was: what the owner saw changed, its provider not working, an unknown or ended record", async () => {
  const s = setup();
  const w = s.waiting({ unavailable: () => undefined });
  expect(await s.service.decide(w.id, "approve", { via: "admin", fingerprint: "0".repeat(64) })).toEqual({ refused: "changed", words: "It changed since you saw it: look at it again", closed: false });
  const down = s.waiting({ unavailable: () => "not working" });
  expect(await s.service.decide(down.id, "approve", { via: "admin", fingerprint: down.record.fingerprint })).toEqual({ refused: "unavailable", words: "not working", closed: false });
  expect(await s.service.decide("no-such", "approve", { via: "admin" })).toMatchObject({ refused: "not-waiting", closed: true });
  expect([s.store.approvals.get(w.id)!.state, s.store.approvals.get(down.id)!.state]).toEqual(["pending", "pending"]);
  expect(w.calls.execute + down.calls.execute).toBe(0);
});

test("cancelled for a cause (its connection gone) while nobody decides it; while a decision holds it, refused: the decision goes on, its own checks decide", async () => {
  const s = setup();
  const free = s.waiting();
  expect(s.service.cancelFor(free.id, "its Slack account was disconnected, so this change was cancelled; nothing was done.")).toBe(true);
  expect((await free.ended).record).toMatchObject({ state: "cancelled", data: { cause: true } });
  let release!: () => void;
  const held = s.waiting({ recheck: () => new Promise<void>((resolve) => { release = resolve; }) });
  const deciding = s.service.decide(held.id, "approve", { via: "admin", fingerprint: held.record.fingerprint });
  await Promise.resolve();
  expect(s.service.cancelFor(held.id, "its Slack account was disconnected, so this change was cancelled; nothing was done.")).toBe(false);
  expect(s.store.approvals.get(held.id)).toMatchObject({ state: "pending", data: {} });
  release();
  expect(await deciding).toEqual({ taken: "approved" });
  expect((await held.ended).record.state).toBe("done");
});

test("the deciding lock and the expiry: a lock taken in time claims even if its check outlasts the expiry; one taken after it is refused; the timer leaves a locked one alone", async () => {
  const s = setup();
  let release!: () => void;
  const w = s.waiting({ recheck: () => new Promise<void>((resolve) => { release = resolve; }) }, { expiresAt: NOW + 1000 });
  s.time.tick(999);
  const decision = s.service.decide(w.id, "approve", { via: "admin", fingerprint: w.record.fingerprint });
  await Promise.resolve();
  // Its expiry comes while it is checked: the timer leaves it alone.
  s.time.tick(5000);
  expect(s.store.approvals.get(w.id)!.state).toBe("pending");
  release();
  expect(await decision).toEqual({ taken: "approved" });
  expect((await w.ended).record.state).toBe("done");
  // Taken after its expiry (the timer not run yet): refused, it expires.
  const late = s.waiting({}, { expiresAt: s.time.now() + 1000 });
  s.time.skip(1000);
  expect(await s.service.decide(late.id, "approve", { via: "admin", fingerprint: late.record.fingerprint })).toEqual({ refused: "expired", words: "Expired: nothing was done", closed: true });
  expect(late.calls.recheck).toBe(0);
});

test("an expiry that came while a decision held it, refused after its check: applies once the lock is released", async () => {
  const s = setup();
  let release!: () => void, working = true;
  const w = s.waiting({ recheck: () => new Promise<void>((resolve) => { release = resolve; }), unavailable: () => (working ? undefined : "not working") }, { expiresAt: NOW + 1000 });
  const decision = s.service.decide(w.id, "approve", { via: "admin", fingerprint: w.record.fingerprint });
  await Promise.resolve();
  s.time.tick(2000);
  working = false;
  release();
  expect(await decision).toEqual({ refused: "unavailable", words: "not working", closed: false });
  expect((await w.ended).record).toMatchObject({ state: "expired", detail: "Nobody decided in time; nothing was done." });
  expect(w.calls.execute).toBe(0);
});

test("expiry: one waiting expires; one still being prepared is withdrawn", async () => {
  const s = setup();
  const w = s.waiting({}, { expiresAt: NOW + 1000 });
  const prepared = s.record({ expiresAt: NOW + 1000 });
  s.service.create(prepared, { authorize: () => {}, execute: async () => ({}) });
  const preparedEnd = s.service.ended(prepared.id)!;
  s.time.tick(1000);
  expect((await w.ended).record).toMatchObject({ state: "expired" });
  expect((await preparedEnd).record).toMatchObject({ state: "cancelled", detail: WITHDRAWN });
});

test("its bot's access revoked between the check and the claim: cancelled, nothing executed; refused by authorize: cancelled with why", async () => {
  const s = setup();
  const admission = new AbortController();
  const w = s.waiting({ recheck: async () => { admission.abort(); } }, {}, [admission.signal]);
  expect(await s.service.decide(w.id, "approve", { via: "admin", fingerprint: w.record.fingerprint })).toEqual({ ended: "cancelled", detail: "access was revoked or the call was cancelled. Nothing changed." });
  expect((await w.ended).record).toMatchObject({ state: "cancelled", decidedBy: { via: "admin" } });
  expect(w.calls).toMatchObject({ execute: 0, authorize: 0 });
  const refused = s.waiting({ authorize: () => { throw new HouseholdError("Its bot lost its access meanwhile. Nothing changed."); } });
  expect(await s.service.decide(refused.id, "approve", { via: "chat", fingerprint: refused.record.fingerprint })).toEqual({ ended: "cancelled", detail: "Its bot lost its access meanwhile. Nothing changed." });
  const end = await refused.ended;
  expect(end.error).toBeInstanceOf(HouseholdError);
  expect(refused.calls.execute).toBe(0);
  // Withdrawn while it waits, no decision under way: cancelled at once.
  const call = new AbortController();
  const withdrawn = s.waiting({}, {}, [call.signal]);
  call.abort();
  expect((await withdrawn.ended).record).toMatchObject({ state: "cancelled", detail: WITHDRAWN });
});

test("what is executed ends done, failed when nothing happened (NotDone), unknown otherwise; never executed again", async () => {
  const s = setup();
  const failed = s.waiting({ execute: async () => { throw new NotDone("The connection was removed; nothing was sent."); } });
  await s.service.decide(failed.id, "approve", { via: "admin", fingerprint: failed.record.fingerprint });
  expect((await failed.ended).record).toMatchObject({ state: "failed", detail: "The connection was removed; nothing was sent." });
  const unknown = s.waiting({ execute: async () => { throw new Error("socket hang up"); } });
  await s.service.decide(unknown.id, "approve", { via: "admin", fingerprint: unknown.record.fingerprint });
  expect((await unknown.ended).record).toMatchObject({ state: "unknown", detail: "The change may have happened. Inspect the account; this request will never execute again." });
  expect(await s.service.decide(unknown.id, "approve", { via: "admin", fingerprint: unknown.record.fingerprint })).toMatchObject({ refused: "not-waiting" });
  expect([failed.calls.execute, unknown.calls.execute]).toEqual([1, 1]);
});

test("Household stopping while a decision is checked: no claim; a durable record stays waiting, one of this run ends with it", async () => {
  for (const durable of [true, false]) {
    const s = setup();
    let release!: () => void;
    const w = s.waiting({ recheck: () => new Promise<void>((resolve) => { release = resolve; }) }, { durable });
    const decision = s.service.decide(w.id, "approve", { via: "admin", fingerprint: w.record.fingerprint });
    await Promise.resolve();
    s.service.stop();
    release();
    expect(await decision).toEqual({ refused: "stopped", words: "Household is stopping: decide once it runs again", closed: false });
    expect({ durable, state: s.store.approvals.get(w.id)!.state, executed: w.calls.execute }).toEqual({ durable, state: durable ? "pending" : "cancelled", executed: 0 });
    expect(await s.service.decide(w.id, "approve", { via: "admin", fingerprint: w.record.fingerprint })).toMatchObject({ refused: "stopped" });
  }
});

test("a change made without asking: claimed by its policy and executed at once; refused by authorize, cancelled", async () => {
  const s = setup();
  let executed = 0;
  const auto = s.record({ policy: "auto" });
  s.service.create(auto, { authorize: () => {}, execute: async () => { executed++; return { ok: 1 }; } });
  expect((await s.service.runAuto(auto.id)).record).toMatchObject({ state: "done", decidedBy: { via: "policy" } });
  const refused = s.record({ policy: "auto" });
  s.service.create(refused, { authorize: () => { throw new HouseholdError("Writing is disabled"); }, execute: async () => { executed++; return {}; } });
  expect((await s.service.runAuto(refused.id)).record).toMatchObject({ state: "cancelled", detail: "Writing is disabled" });
  expect(executed).toBe(1);
});

test("a card posted is kept with its record; every move is logged by id, provider and who, never what it carries", async () => {
  const s = setup();
  const w = s.waiting();
  s.service.cardPosted(w.id, { channel: "telegram-private:1", place: "p", ref: "r", split: false, format: "html", headline: "Send a message?" });
  expect(s.store.approvals.get(w.id)!.cards).toEqual([{ channel: "telegram-private:1", place: "p", ref: "r", split: false, format: "html", headline: "Send a message?", run: s.store.approvals.run, reposts: 0 }]);
  await s.service.decide(w.id, "approve", { via: "admin", fingerprint: w.record.fingerprint });
  await w.ended;
  expect(s.lines).toEqual([
    `approval ${w.id.slice(0, 8)} connector:kind things.create home/alice: new → preparing`,
    `approval ${w.id.slice(0, 8)} connector:kind things.create home/alice: preparing → pending`,
    `approval ${w.id.slice(0, 8)} connector:kind things.create home/alice: pending → executing (admin)`,
    `approval ${w.id.slice(0, 8)} connector:kind things.create home/alice: executing → done`,
  ]);
  expect(s.lines.join("\n")).not.toContain(SECRET_PARAM);
  expect(s.lines.join("\n")).not.toContain(w.record.fingerprint);
});

test("the daily sweep: ended records past retention and blobs no open record holds; scheduled every day once started", () => {
  const store = new SqliteStore(":memory:");
  const time = manualTime();
  const swept: string[][] = [];
  const service = new ApprovalService({ store: store.approvals, now: time.now, after: time.after, blobs: () => ({ put: () => {}, get: () => [], delete: () => {}, sweep: (open) => { swept.push([...open]); return ["gone"]; } }) });
  service.start();
  time.tick(SWEEP_MS - 1);
  expect(swept).toEqual([]);
  time.tick(1);
  time.tick(SWEEP_MS);
  expect(swept).toEqual([[], []]);
  service.stop();
  time.tick(SWEEP_MS);
  expect(swept).toHaveLength(2);
});

test("a durable record is decided only on the fingerprint of what was shown, from every surface; one of this run's (none yet) as it is", async () => {
  const s = setup();
  const durable = s.waiting();
  for (const via of ["chat", "admin", "cli"] as const) {
    expect(await s.service.decide(durable.id, "approve", { via })).toEqual({ refused: "changed", words: "Decide on what you were shown: look at it again", closed: false });
  }
  expect(s.store.approvals.get(durable.id)!.state).toBe("pending");
  const inRun = s.waiting({}, { durable: false });
  expect(await s.service.decide(inRun.id, "approve", { via: "chat" })).toEqual({ taken: "approved" });
});

test("a basis tampered with since the owner saw it: cancelled at the claim, nothing executed", async () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  const service = new ApprovalService({ store: store.approvals });
  const basis = '{"v":1,"content":{"to":"ann@example.org"}}';
  const fingerprint = createHash("sha256").update(basis).digest("hex");
  let executed = 0;
  service.create({
    id: "tampered-0000", provider: "connector:kind", operation: "things.create", operationVersion: 1, house: "home", agent: "alice", incarnation: "inc-1", accountId: "s", account: "me",
    policy: "approval", durable: true, keyNamespace: "writes", idempotencyKey: "k", requestHash: "h", params: {}, basis, fingerprint, state: "preparing", cards: [], run: store.approvals.run,
    createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 600_000, data: {},
  }, { authorize: () => {}, execute: async () => { executed++; return {}; } });
  const ended = service.ended("tampered-0000")!;
  service.ask("tampered-0000");
  // Changed in the database behind the service's back (never through it: what is fingerprinted is frozen there).
  const raw = new Database(path);
  raw.run("UPDATE approvals SET basis = ? WHERE id = ?", ['{"v":1,"content":{"to":"mallory@example.org"}}', "tampered-0000"]);
  raw.close();
  expect(await service.decide("tampered-0000", "approve", { via: "admin", fingerprint })).toEqual({ ended: "cancelled", detail: "What would be done is no longer what you approved; nothing was done." });
  expect((await ended).record.state).toBe("cancelled");
  expect(executed).toBe(0);
});

test("a stop leaves a durable record waiting, nobody deciding it; one of this run's ends with it, saying Household restarted as a crash's start would", async () => {
  const s = setup();
  const durable = s.waiting();
  const inRun = s.waiting({}, { durable: false });
  s.service.stop();
  expect(s.store.approvals.get(durable.id)!.state).toBe("pending");
  expect((await inRun.ended).record).toMatchObject({ state: "cancelled", detail: "Household restarted before you decided; nothing was done.", endReason: "not-durable" });
  expect(durable.calls.execute + inRun.calls.execute).toBe(0);
  // Withdrawn for the stop before the service stops (its connector stops first): a durable one waits all the same.
  const first = setup();
  const kept = first.waiting();
  const ends = first.waiting({}, { durable: false });
  first.service.withdraw(kept.id, true);
  first.service.withdraw(ends.id, true);
  expect(first.store.approvals.get(kept.id)!.state).toBe("pending");
  expect((await ends.ended).record).toMatchObject({ state: "cancelled", endReason: "not-durable" });
});

test("an approval from the admin closes the chat card asking for it, as a denial does", async () => {
  const s = setup();
  const w = s.waiting();
  const asking = s.service.askingSignal(w.id);
  expect(await s.service.decide(w.id, "approve", { via: "admin", fingerprint: w.record.fingerprint })).toEqual({ taken: "approved" });
  expect(asking.aborted).toBe(true);
  expect((await w.ended).record.state).toBe("done");
});

test("its bot's cancel while the owner's decision is checked: no claim, cancelled, nothing executed", async () => {
  const s = setup();
  let release!: () => void;
  const w = s.waiting({ recheck: () => new Promise<void>((resolve) => { release = resolve; }) });
  const decision = s.service.decide(w.id, "approve", { via: "admin", fingerprint: w.record.fingerprint });
  await Promise.resolve();
  // The bot withdraws it (its cancel tool): nothing happens yet, the decision's own check ends it.
  s.service.withdraw(w.id);
  expect(s.store.approvals.get(w.id)!.state).toBe("pending");
  release();
  expect(await decision).toEqual({ ended: "cancelled", detail: "access was revoked or the call was cancelled. Nothing changed." });
  expect(w.calls.execute).toBe(0);
});

test("closing old cards: only another run's, not closed yet, while its record is within a day past its expiry; each closed is marked; a pass after another", async () => {
  const s = setup();
  const card = (run: string, ref: string, closed = false) => ({ channel: "telegram-private:1", place: "p", ref, split: false, format: "html" as const, headline: "h", run, reposts: 0, ...(closed ? { closed: true as const } : {}) });
  const old = s.record({ state: "cancelled", endedAt: NOW, cards: [card("run-old", "r1"), card("run-old", "r2", true), card(s.store.approvals.run, "r3")] });
  const stale = s.record({ state: "cancelled", endedAt: NOW, expiresAt: NOW - CARD_GRACE_MS - 1, cards: [card("run-old", "r4")] });
  const refused = s.record({ state: "cancelled", endedAt: NOW, cards: [card("run-old", "r5")] });
  for (const each of [old, stale, refused]) s.store.approvals.insert(each);
  const asked: string[] = [];
  const close = async (_record: StoredApproval, each: { ref: string }) => { asked.push(each.ref); if (each.ref === "r5") throw new Error("channel gone"); return true; };
  const [first, second] = await Promise.all([s.service.closeOldCards(close), s.service.closeOldCards(close)]);
  expect([first, second]).toEqual([1, 0]);
  expect(asked).toEqual(["r1", "r5", "r5"]);
  expect(s.store.approvals.get(old.id)!.cards.map((each) => [each.ref, each.closed ?? false])).toEqual([["r1", true], ["r2", true], ["r3", false]]);
  expect(s.store.approvals.get(refused.id)!.cards[0]!.closed).toBeUndefined();
  expect(s.lines).toContain("approvals: 1 card(s) from before Household restarted closed");
});

test("a daily sweep that fails is logged and never stops the next day's: nothing escapes its timer", () => {
  const store = new SqliteStore(":memory:");
  const time = manualTime();
  const lines: string[] = [];
  let sweeps = 0;
  const service = new ApprovalService({ store: store.approvals, now: time.now, after: time.after, log: (line) => lines.push(line), blobs: () => ({ put: () => {}, get: () => [], delete: () => {}, sweep: () => { sweeps++; throw new Error("the blobs' file is gone /private/path"); } }) });
  service.start();
  expect(() => time.tick(SWEEP_MS)).not.toThrow();
  expect(() => time.tick(SWEEP_MS)).not.toThrow();
  expect(sweeps).toBe(2);
  expect(lines).toEqual(["approvals' daily sweep failed (Error); tried again tomorrow", "approvals' daily sweep failed (Error); tried again tomorrow"]);
  service.stop();
});

test("a blob is hashed a chunk at a time, to the same sha256 as whole, at every size around a chunk's edge", () => {
  for (const size of [0, 1, HASH_CHUNK - 1, HASH_CHUNK, HASH_CHUNK + 1, Math.floor(2.5 * HASH_CHUNK)]) {
    const bytes = new Uint8Array(size).map((_, at) => (at * 31 + 7) % 251);
    expect({ size, hash: chunkedSha256(bytes) }).toEqual({ size, hash: createHash("sha256").update(bytes).digest("hex") });
  }
});

test("deferred at the start's adopt (a plugin's kind not carried over yet): refused with its words, no executor; it expires at its time; adopted once carried over, it is decided as any", async () => {
  const s = setup();
  const late = s.record({ state: "pending", expiresAt: NOW + 60_000 });
  const kept = s.record({ state: "pending" });
  s.store.approvals.insert(late);
  s.store.approvals.insert(kept);
  s.service.keep([late.id, kept.id]);
  const words = "Ledger isn't working now: this change can't be decided until it is";
  expect(s.service.adopt(() => undefined, () => words)).toEqual([]);
  expect(s.service.isDeferred(kept.id)).toBe(true);
  expect(s.service.isChecking(kept.id)).toBe(false);
  expect(await s.service.decide(kept.id, "approve", { via: "admin", fingerprint: kept.fingerprint })).toEqual({ refused: "unavailable", words, closed: false });
  // Its time runs out while it waits: expired, as any waiting record.
  s.time.tick(60_000);
  expect(s.store.approvals.get(late.id)!.state).toBe("expired");
  expect(s.service.isDeferred(late.id)).toBe(false);
  // Carried over: checked against who runs now, then decided (no executor bound here: refused as not working).
  expect(s.service.adoptDeferred(() => true, () => undefined)).toEqual([kept.id]);
  expect(s.service.isDeferred(kept.id)).toBe(false);
  expect(await s.service.decide(kept.id, "approve", { via: "admin", fingerprint: kept.fingerprint })).toMatchObject({ refused: "unavailable", words: "Its connector is not working now: try again once it works. Nothing was done." });
  // A deferred one whose bot is gone by then: cancelled at its adoption.
  const gone = s.record({ state: "pending" });
  s.store.approvals.insert(gone);
  s.service.keep([gone.id]);
  s.service.adopt(() => undefined, () => words);
  s.service.adoptDeferred(() => true, () => "Its bot was deleted or made again since it asked; nothing was done.");
  expect(s.store.approvals.get(gone.id)).toMatchObject({ state: "cancelled", detail: "Its bot was deleted or made again since it asked; nothing was done." });
});

test("cancelGone: a waiting record cancelled with its words (its card's cause); one being decided by its decision's own check, with the same words, never executed", async () => {
  const s = setup();
  const waiting = s.waiting();
  expect(s.service.cancelGone(waiting.id, "the Ledger plugin was turned off, so this change was cancelled; nothing was done")).toBe(true);
  expect(s.store.approvals.get(waiting.id)).toMatchObject({ state: "cancelled", detail: "the Ledger plugin was turned off, so this change was cancelled; nothing was done", data: { cause: true } });
  let release: () => void = () => {};
  const held = s.waiting({ recheck: () => new Promise<void>((resolve) => { release = resolve; }) });
  const deciding = s.service.decide(held.id, "approve", { via: "admin", fingerprint: held.record.fingerprint });
  await Bun.sleep(0);
  expect(s.service.cancelGone(held.id, "turned off")).toBe(false);
  release();
  expect(await deciding).toEqual({ ended: "cancelled", detail: "turned off" });
  expect(held.calls.execute).toBe(0);
  expect(s.store.approvals.get(held.id)).toMatchObject({ state: "cancelled", detail: "turned off", data: { cause: true } });
});
