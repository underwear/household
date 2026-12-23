import { expect, test } from "bun:test";
import { ConnectorWrites, connectorWriteCard, type ConnectorWriteApproval } from "../../src/app/connector-writes";
import { ApprovalService } from "../../src/app/approvals";
import { connectorWriteTools } from "../../src/app/connector-write-tools";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { Revocations, type CallerGate } from "../../src/app/revocations";
import { listenerCount, tempDir } from "../helpers";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { APPROVAL_RETENTION, type RunLineage } from "../../src/infra/approval-store";

/** A run lineage held in memory: what the state dir's file holds. */
const memoryLineage = (): RunLineage => { let run: string | undefined; return { read: () => run, write: (next) => { run = next; } }; };
/** Every provider and operation declared, no blob missing: what a start knows before any provider runs by name. */
const declared = { provider: () => true, operation: () => true, blobs: () => true };

const caller = { house: "home", pet: "alice" }, accessible = () => true;
function setup(approval?: ConnectorWriteApproval, lifetime = 600_000, gate?: CallerGate) {
  const store = new SqliteStore(":memory:");
  let answer!: (value: "approved" | "denied" | undefined) => void, executions = 0, cards = 0;
  const writes = new ConnectorWrites(store, approval ?? { ask: async () => { cards++; return new Promise(r => { answer = r; }); } }, Date.now, lifetime, undefined, gate);
  const input = { caller, provider: "slack" as const, connection: "account", account: "Team", operation: "chat.postMessage", params: { channel: "C123", text: "hello" }, clientRequestId: "same-change", signal: new AbortController().signal, validate: () => {}, execute: async () => { executions++; return { sent: "123.456" }; } };
  return { store, writes, input, answer: (value: "approved" | "denied" | undefined) => answer(value), executions: () => executions, cards: () => cards };
}

test("approval executes once, joins pending duplicates and replays the durable result", async () => {
  const s = setup(), first = s.writes.run(s.input), duplicate = s.writes.run(s.input);
  expect(s.cards()).toBe(1); expect(s.executions()).toBe(0);
  expect(s.writes.status(caller, accessible)[0]!.state).toBe("pending");
  s.answer("approved");
  expect(await first).toEqual(await duplicate);
  expect(await s.writes.run(s.input)).toEqual({ sent: "123.456" });
  const restarted = new ConnectorWrites(s.store);
  expect(await restarted.run(s.input)).toEqual({ sent: "123.456" });
  expect(s.executions()).toBe(1);
  expect(() => restarted.run({ ...s.input, params: { text: "different" } })).toThrow("different parameters");
});

test("denial, no chat, cancellation, expiry and shutdown fail closed, including late approvals", async () => {
  for (const end of ["denied", "no-chat", "cancel", "abort", "expired", "stop"] as const) {
    const s = setup(undefined, end === "expired" ? 5 : undefined), abort = new AbortController();
    const promise = s.writes.run({ ...s.input, signal: abort.signal });
    void promise.catch(() => {});
    const id = s.writes.status(caller, accessible)[0]!.id;
    if (end === "denied") s.answer("denied");
    if (end === "no-chat") s.answer(undefined);
    if (end === "cancel") expect(s.writes.cancel(caller, id, accessible).cancelled).toBe(true);
    if (end === "abort") abort.abort();
    if (end === "stop") s.writes.stop();
    await expect(promise).rejects.toThrow();
    s.answer("approved"); await Promise.resolve();
    expect(s.executions()).toBe(0);
    expect(s.writes.status(caller, accessible)[0]!.state).toBe(end === "denied" ? "denied" : "cancelled");
    if (end !== "stop") await expect(s.writes.run(s.input)).rejects.toThrow();
  }
});

test("access is checked again after approval; failed validation cannot execute", async () => {
  const s = setup(); let valid = true;
  const pending = s.writes.run({ ...s.input, validate: () => { if (!valid) throw new Error("revoked"); } });
  valid = false; s.answer("approved");
  await expect(pending).rejects.toThrow("cancelled"); expect(s.executions()).toBe(0);
});

test("uncertain execution is never retried, even after restart or switching to full access", async () => {
  const s = setup({ ask: async () => "approved" }); let calls = 0;
  const input = { ...s.input, execute: async () => { calls++; throw new Error("private upstream body"); } };
  await expect(s.writes.run(input)).rejects.toThrow("unknown");
  await expect(new ConnectorWrites(s.store).run({ ...input, requireApproval: false })).rejects.toThrow("unknown");
  expect(calls).toBe(1); expect(JSON.stringify(s.writes.status(caller, accessible))).not.toContain("private upstream");
});

test("a start closes what an earlier run left: approvals being prepared or waiting cancelled, interrupted submissions unknown; nothing runs", async () => {
  for (const state of ["preparing", "pending", "executing"] as const) {
    const path = join(tempDir(), "household.db");
    const before = new SqliteStore(path);
    const lineage = memoryLineage();
    before.approvals.claimStart({ lineage, now: Date.now(), ...declared });
    const earlier = new ConnectorWrites(before, { ask: async () => new Promise(() => {}) });
    void earlier.run({ caller, provider: "slack", connection: "account", account: "Team", operation: "chat.postMessage", params: { text: "hi" }, clientRequestId: "c1", signal: new AbortController().signal, validate: () => {}, execute: async () => ({}) }).catch(() => {});
    await Bun.sleep(5);
    const [record] = before.approvals.list();
    if (state !== "pending") before.approvals.update(record!.id, ["pending"], {}, Date.now());
    if (state === "executing") expect(before.approvals.claim(record!.id, { fingerprint: "", lockedAt: Date.now(), decidedBy: { via: "chat" }, at: Date.now() })).toBe(true);
    if (state === "preparing") new Database(path).run("UPDATE approvals SET state = 'preparing'");
    before.close();
    // The next start: nothing of it changes until the daemon claims them (once it is the only one).
    const store = new SqliteStore(path);
    const writes = new ConnectorWrites(store);
    expect(writes.status(caller, accessible)[0]!.state).toBe(state === "executing" ? "executing" : "pending");
    const claimed = store.approvals.claimStart({ lineage, now: Date.now(), ...declared });
    expect(claimed.ended.map(({ reason }) => reason)).toEqual([state === "pending" ? "not-durable" : state]);
    expect(writes.status(caller, accessible)[0]!.state).toBe(state === "executing" ? "unknown" : "cancelled");
    store.close();
  }
});

test("history and cancellation are restricted to the requesting bot and its current grants", async () => {
  const s = setup(), pending = s.writes.run(s.input), id = s.writes.status(caller, accessible)[0]!.id;
  for (const stranger of [{ ...caller, pet: "bob" }, { ...caller, house: "other" }]) {
    expect(s.writes.status(stranger, accessible)).toEqual([]);
    expect(() => s.writes.cancel(stranger, id, accessible)).toThrow("unavailable");
  }
  expect(s.writes.status(caller, () => false)).toEqual([]);
  expect(() => s.writes.cancel(caller, id, () => false)).toThrow("unavailable");
  const tools = connectorWriteTools(s.writes, c => c.pet === "alice" ? [{ provider: "slack", id: "account" }] : []);
  expect(tools.every(t => t.available!({ ...caller, pet: "bob" }) === false)).toBe(true);
  const status = await tools[0]!.call(caller, {});
  expect(status).toContain(id);
  s.answer("denied"); await expect(pending).rejects.toThrow("denied");
});

test("approval requires a stable id and complete review; large changes cannot silently truncate", () => {
  const s = setup();
  expect(() => s.writes.run({ ...s.input, clientRequestId: undefined })).toThrow("clientRequestId");
  expect(() => s.writes.run({ ...s.input, params: { text: "x".repeat(129 * 1024) } })).toThrow("too large");
  expect(s.cards()).toBe(0); expect(s.executions()).toBe(0);
});

test("pruned history retains a tombstone and cannot execute the same id again", async () => {
  const s = setup({ ask: async () => "approved" });
  for (let i = 0; i <= APPROVAL_RETENTION.perWorkspace; i++) await s.writes.run({ ...s.input, clientRequestId: `id-${i}` });
  expect(s.writes.status(caller, accessible)).toHaveLength(APPROVAL_RETENTION.perWorkspace);
  expect(() => s.writes.run({ ...s.input, clientRequestId: "id-0" })).toThrow("history expired");
  expect(s.executions()).toBe(APPROVAL_RETENTION.perWorkspace + 1);
});

test("snapshot preparation is deduplicated and approval displays escaped exact parameters", async () => {
  const s = setup(); let prepared = 0;
  const input = { ...s.input, prepare: async () => { prepared++; return { text: "<b>not markup</b>", recipient: "bob" }; } };
  const first = s.writes.run(input), second = s.writes.run(input);
  await Promise.resolve(); await Promise.resolve();
  const write = s.writes.status(caller, accessible)[0]!, card = connectorWriteCard(write);
  expect(card.text).toContain("&lt;b&gt;not markup&lt;/b&gt;"); expect(card.text).toContain("\n\n<i>Expires in 10 min</i>");
  // No words from the connector for it: a change, its parameters listed, the change's buttons.
  expect(card.text).toStartWith("<b>Make this change in Team?</b>");
  expect(card.view("pending")).toMatchObject({ choices: [["Approve change"], ["Don't change"]] });
  expect(card.text).not.toContain(write.id);
  s.answer("approved"); await first; await second; await s.writes.run(input);
  expect(prepared).toBe(1); expect(s.executions()).toBe(1);
});

test("a change is its bot's incarnation's: a bot made again under the name sees none of the deleted one's, nor replays them; the owner's record stays", async () => {
  const store = new SqliteStore(":memory:");
  let incarnation = "first";
  let answer!: (value: "approved" | "denied" | undefined) => void;
  const writes = new ConnectorWrites(store, { ask: async () => new Promise(r => { answer = r; }) }, Date.now, 600_000, (c) => (c.pet === "alice" ? incarnation : "bob-1"));
  const input = { caller, provider: "slack" as const, connection: "account", account: "Team", operation: "chat.postMessage", params: { text: "hello" }, clientRequestId: "same-change", signal: new AbortController().signal, validate: () => {}, execute: async () => ({ sent: "1" }) };
  // One done, one still waiting for approval, and another bot's.
  const done = writes.run(input);
  answer("approved");
  expect(await done).toEqual({ sent: "1" });
  const waiting = writes.run({ ...input, clientRequestId: "second" });
  void waiting.catch(() => {});
  const other = writes.run({ ...input, caller: { house: "home", pet: "bob" }, clientRequestId: "bobs-change" });
  void other.catch(() => {});
  expect(writes.status(caller, accessible).map(({ state }) => state)).toEqual(["succeeded", "pending"]);
  // Deleted: the waiting one withdrawn; then a bot made again under the name, a new incarnation.
  writes.forgetBot("home", "alice", "first");
  await expect(waiting).rejects.toThrow();
  incarnation = "second";
  expect(writes.status(caller, accessible)).toEqual([]);
  expect(() => writes.run(input)).toThrow("clientRequestId was already used; choose another for this change");
  expect(writes.status({ house: "home", pet: "bob" }, accessible).map(({ state }) => state)).toEqual(["pending"]);
  // The owner's record of both stays, under the deleted incarnation.
  const record = store.approvals.list();
  expect(record.filter((w) => w.agent === "alice").map(({ state, incarnation }) => `${state}:${incarnation}`).sort()).toEqual(["cancelled:first", "done:first"]);
  writes.stop();
});

test("changes from before incarnations are their name's until its bot is deleted, then stamped as the deleted one's", async () => {
  const s = setup();
  const pending = s.writes.run(s.input);
  void pending.catch(() => {});
  expect(s.writes.status(caller, accessible)).toHaveLength(1);
  s.writes.forgetBot("home", "alice", "gone");
  await expect(pending).rejects.toThrow();
  const fresh = new ConnectorWrites(s.store, undefined, Date.now, 600_000, () => "new");
  expect(fresh.status(caller, accessible)).toEqual([]);
  expect(s.store.approvals.list().map(({ incarnation }) => incarnation)).toEqual(["gone"]);
  s.writes.stop();
});

test("an approval pending as its bot is revoked never executes, even once the same bot is admitted again", async () => {
  const revocations = new Revocations();
  // No cancellation reaches it from the connector (its update failed, say): only its own admission fences it.
  const ask = { ask: async (_caller: unknown, _view: unknown, _signal: AbortSignal) => new Promise<"approved">(r => { approve = r; }) };
  let approve!: (value: "approved") => void;
  const s = setup(ask as unknown as ConnectorWriteApproval, 600_000, revocations);
  const pending = s.writes.run(s.input).catch((error: unknown) => error);
  await Bun.sleep(5);
  revocations.revoke([caller]);
  // Cancelled at once, its card with it.
  await Bun.sleep(5);
  expect(s.writes.status(caller, accessible)[0]!.state).toBe("cancelled");
  revocations.lift([caller]);
  approve("approved");
  expect(await pending).toBeInstanceOf(Error);
  expect(s.executions()).toBe(0);
});

test("an approval is executed only if its admission still holds as it executes, whatever its signal", async () => {
  // A gate whose signal never aborts: the execution's own check alone must refuse.
  let holds = true;
  const gate: CallerGate = { revoked: () => false, admit: (who) => ({ ...who, generation: 1, signal: new AbortController().signal }), admitted: () => holds, fence: (_who, signal) => ({ signal: signal ?? new AbortController().signal, release: () => {} }), fenced: (_admission, signal) => ({ signal: signal ?? new AbortController().signal, release: () => {} }) };
  const s = setup(undefined, 600_000, gate);
  const pending = s.writes.run(s.input);
  await Bun.sleep(5);
  holds = false;
  s.answer("approved");
  await expect(pending).rejects.toThrow("lost its access");
  expect(s.executions()).toBe(0);
});

test("an approval is not decided while its connector is not working: refused, it waits, and is approved once the connector works again", async () => {
  const revocations = new Revocations();
  let working = true;
  // The connector's gate, as `buildConnectors` makes it: the shared one, and none admitted while it is not working.
  const own: CallerGate = { revoked: (who) => !working || revocations.revoked(who), admit: (who) => revocations.admit(who), admitted: (admission) => working && revocations.admitted(admission), fence: (who, signal) => revocations.fence(who, signal), fenced: (admission, signal) => revocations.fenced(admission, signal) };
  const store = new SqliteStore(":memory:");
  const service = new ApprovalService({ store: store.approvals });
  let answer!: (value: "approved") => void, executions = 0, rechecks = 0;
  const writes = new ConnectorWrites(store, { ask: async () => new Promise(r => { answer = r; }) }, Date.now, 600_000, undefined, revocations, service);
  const pending = writes.run({ caller, provider: "slack", connection: "account", account: "Team", operation: "chat.postMessage", params: { text: "hi" }, clientRequestId: "c1", signal: new AbortController().signal, validate: () => {}, gate: own,
    recheck: async () => { rechecks++; if (rechecks === 1) working = false; }, execute: async () => { executions++; return { sent: 1 }; } });
  await Bun.sleep(5);
  const [record] = store.approvals.list();
  // It stops working while the owner's approval is checked again: no claim, it waits (Q11).
  expect(await service.decide(record!.id, "approve", { via: "admin" })).toEqual({ refused: "unavailable", words: "Its connector is not working now: try again once it works. Nothing was done.", closed: false });
  expect(store.approvals.get(record!.id)!.state).toBe("pending");
  // The chat's answer meanwhile: refused the same, at once.
  answer("approved");
  await Bun.sleep(5);
  expect([store.approvals.get(record!.id)!.state, rechecks, executions]).toEqual(["pending", 1, 0]);
  // Working again: approved, executed once.
  working = true;
  expect(await service.decide(record!.id, "approve", { via: "admin" })).toEqual({ taken: "approved" });
  expect(await pending).toEqual({ sent: 1 });
  expect([executions, store.approvals.get(record!.id)!.decidedBy]).toEqual([1, { via: "admin" }]);
});

test("a change that is over leaves nothing on its bot's admission signal", async () => {
  const revocations = new Revocations();
  const s = setup(undefined, 600_000, revocations);
  const held = listenerCount(revocations.admit(caller).signal);
  const done = s.writes.run({ ...s.input, requireApproval: false });
  expect(held()).toBe(1);
  await done;
  expect([held(), s.executions()]).toEqual([0, 1]);
});
