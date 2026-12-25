import { expect, test } from "bun:test";
import { ConnectorWrites, connectorWriteCard, connectorWriteResult, type ConnectorProvider, type ConnectorWriteApproval } from "../../src/app/connector-writes";
import { APPROVAL_CAPS, ApprovalService } from "../../src/app/approvals";
import { HouseholdError } from "../../src/core/errors";
import { createHash } from "node:crypto";
import { connectorWriteTools } from "../../src/app/connector-write-tools";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { Revocations, type CallerGate } from "../../src/app/revocations";
import { listenerCount, tempDir, waitFor } from "../helpers";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { APPROVAL_RETENTION, EXPORTED_DETAIL, scrubExportedApprovals, type RunLineage } from "../../src/infra/approval-store";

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

test("a connection removed cancels only what waits on it: never a change on the same connection id in another workspace, or of another connector", async () => {
  const s = setup({ ask: async () => new Promise(() => {}) });
  const ask = (over: Partial<Omit<typeof s.input, "provider">> & { provider?: ConnectorProvider }, key: string) => void s.writes.run({ ...s.input, ...over, clientRequestId: key }).catch(() => {});
  ask({}, "this-one");
  ask({ caller: { house: "elsewhere", pet: "alice" } }, "another-workspace");
  ask({ provider: "google" }, "another-connector");
  ask({ connection: "another-account" }, "another-connection");
  await waitFor(() => s.store.approvals.list().filter((record) => record.state === "pending").length === 4);
  s.writes.connectionRemoved("slack", "home", "account", "Slack");
  const states = Object.fromEntries(s.store.approvals.list().map((record) => [`${record.house} ${record.provider} ${record.connection}`, record.state]));
  expect(states).toEqual({ "home connector:slack account": "cancelled", "elsewhere connector:slack account": "pending", "home connector:google account": "pending", "home connector:slack another-account": "pending" });
});

test("denial, cancellation, expiry and shutdown fail closed, including late approvals", async () => {
  for (const end of ["denied", "cancel", "abort", "expired", "stop"] as const) {
    const s = setup(undefined, end === "expired" ? 5 : undefined), abort = new AbortController();
    const promise = s.writes.run({ ...s.input, signal: abort.signal });
    void promise.catch(() => {});
    const id = s.writes.status(caller, accessible)[0]!.id;
    if (end === "denied") s.answer("denied");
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

test("a change waiting as Household stops ends as a restart ends it, whichever stops first: its record and card say Household restarted, as after a crash", async () => {
  for (const first of ["writes", "service", "crash"] as const) {
    const path = join(tempDir(), "household.db");
    const store = new SqliteStore(path);
    const lineage = memoryLineage();
    store.approvals.claimStart({ lineage, now: Date.now(), ...declared });
    const service = new ApprovalService({ store: store.approvals });
    const settled: string[] = [];
    let asked!: () => void;
    const shown = new Promise<void>((resolve) => { asked = resolve; });
    const approval: ConnectorWriteApproval = {
      ask: async (_caller, _write, signal) => { asked(); return new Promise((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true })); },
      settled: (_caller, write) => settled.push(connectorWriteResult(write, new Date()).line),
    };
    const writes = new ConnectorWrites(store, approval, Date.now, 600_000, () => "life", undefined, service);
    const input = { caller, provider: "slack" as const, connection: "account", account: "Team", operation: "chat.postMessage", params: { channel: "C123", text: "hello" }, clientRequestId: `stop-${first}`, signal: new AbortController().signal, validate: () => {}, execute: async () => ({ sent: "1" }) };
    const call = writes.run(input).catch((error: unknown) => error);
    await shown;
    let record;
    if (first === "crash") {
      // Nothing stops: the next start ends what it left.
      const next = new SqliteStore(path);
      next.approvals.claimStart({ lineage, now: Date.now(), ...declared });
      record = next.approvals.list()[0]!;
      next.close();
    } else {
      if (first === "writes") { writes.stop(); service.stop(); } else { service.stop(); writes.stop(); }
      expect(String(await call)).toContain("Household restarted before you decided; nothing was done.");
      expect(settled).toEqual(["Not changed: Household restarted"]);
      record = store.approvals.list()[0]!;
    }
    expect([first, record.state, record.detail, record.endReason]).toEqual([first, "cancelled", "Household restarted before you decided; nothing was done.", "not-durable"]);
    // As the next start reads it back, and closes a card it left.
    const reread = new SqliteStore(path).approvals.list()[0]!;
    expect([first, reread.endReason, writes.closing(reread)!.line]).toEqual([first, "not-durable", "Not changed: Household restarted"]);
  }
});

test("a change cancelled otherwise than by a restart: its old card says its record's reason (exported while it waited), never «the request closed»", async () => {
  const path = join(tempDir(), "household.db");
  const lineage = memoryLineage();
  const before = new SqliteStore(path);
  before.approvals.claimStart({ lineage, now: Date.now(), ...declared });
  void new ConnectorWrites(before, { ask: async () => new Promise(() => {}) }).run({ ...setup().input, clientRequestId: "exported" }).catch(() => {});
  await Bun.sleep(5);
  before.close();
  scrubExportedApprovals(path, Date.now());
  const after = new SqliteStore(path);
  after.approvals.claimStart({ lineage, now: Date.now(), ...declared });
  const [record] = after.approvals.list();
  expect([record!.state, record!.detail]).toEqual(["cancelled", EXPORTED_DETAIL]);
  expect(new ConnectorWrites(after).closing(record!, "UTC")!.line).toBe(`Not changed: ${EXPORTED_DETAIL}`);
  after.close();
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
    if (state === "executing") expect(before.approvals.claim(record!.id, { fingerprint: record!.fingerprint, lockedAt: Date.now(), decidedBy: { via: "chat" }, at: Date.now() })).toBe(true);
    if (state === "preparing") new Database(path).run("UPDATE approvals SET state = 'preparing'");
    before.close();
    // The next start: nothing of it changes until the daemon claims them (once it is the only one).
    const store = new SqliteStore(path);
    const writes = new ConnectorWrites(store);
    expect(writes.status(caller, accessible)[0]!.state).toBe(state === "executing" ? "executing" : "pending");
    const claimed = store.approvals.claimStart({ lineage, now: Date.now(), ...declared });
    expect(claimed.ended.map(({ reason }) => reason)).toEqual([state === "pending" ? "not-durable" : state]);
    expect(writes.status(caller, accessible)[0]!.state).toBe(state === "executing" ? "unknown" : "cancelled");
    // Why it ended is kept with it: a later start, and a card closed then, still says Household restarted.
    expect(store.approvals.get(record!.id)!.endReason).toBe(state === "pending" ? "not-durable" : state);
    store.close();
    const later = new SqliteStore(path);
    expect(later.approvals.claimStart({ lineage, now: Date.now(), ...declared }).ended).toEqual([]);
    const ended = later.approvals.get(record!.id)!;
    expect(ended.endReason).toBe(state === "pending" ? "not-durable" : state);
    const words = new ConnectorWrites(later).closing(ended)!.line;
    if (state === "executing") expect(words).toStartWith("May have");
    else expect(words).toBe("Not changed: Household restarted");
    later.close();
  }
});

test("a change that ended otherwise than by a start keeps no reason of one: its card says how it ended, never that Household restarted", async () => {
  const s = withService({ ask: async () => new Promise(() => {}) });
  const call = s.writes.run(s.input("c1"));
  void call.catch(() => {});
  await Bun.sleep(5);
  const [record] = s.store.approvals.list();
  s.service.withdraw(record!.id);
  await expect(call).rejects.toThrow();
  const ended = s.store.approvals.get(record!.id)!;
  expect([ended.state, ended.endReason]).toEqual(["cancelled", undefined]);
  expect(s.writes.closing(ended)!.line).not.toContain("restarted");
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


/** A ConnectorWrites over its own approvals' service, as the daemon shares one: what the admin decides through. */
function withService(approval?: ConnectorWriteApproval, lifetime = 600_000) {
  const store = new SqliteStore(":memory:");
  const service = new ApprovalService({ store: store.approvals });
  const writes = new ConnectorWrites(store, approval, Date.now, lifetime, undefined, undefined, service);
  let executions = 0;
  const input = (clientRequestId: string, over: Record<string, unknown> = {}) => ({ caller, provider: "slack" as const, connection: "account", account: "Team", operation: "chat.postMessage", params: { channel: "C1", text: clientRequestId }, clientRequestId, signal: new AbortController().signal, validate: () => {}, execute: async () => { executions++; return { sent: clientRequestId }; }, ...over });
  return { store, service, writes, input, executions: () => executions };
}

test("a card decided in the admin or from the CLI ends saying where; a press on it afterwards is told so, a press on a card still waiting goes on", async () => {
  for (const via of ["admin", "cli"] as const) {
    const where = via === "admin" ? "in the admin" : "from the CLI";
    const lines: string[] = [];
    let posted!: () => void;
    const up = new Promise<void>((resolve) => { posted = resolve; });
    const s = withService({
      ask: async (_caller, _write, signal, _at, hooks) => {
        hooks!.posted({ channel: "c", place: "p", ref: `card-${via}`, split: false, format: "html", headline: "h" });
        posted();
        return new Promise((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
      },
      settled: (_caller, write) => lines.push(connectorWriteResult(write, new Date()).line),
    });
    const call = s.writes.run(s.input(`c-${via}`));
    await up;
    const [record] = s.store.approvals.list();
    expect(s.service.endedCard("home", "c", `card-${via}`)).toBeUndefined(); // still waiting: its press goes on to it
    expect(await s.service.decide(record!.id, "approve", { via, fingerprint: record!.fingerprint })).toEqual({ taken: "approved" });
    await call;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(`^Changed ✓ \\d\\d:\\d\\d · decided ${where}$`));
    expect(s.service.endedCard("home", "c", `card-${via}`)).toBe(`Already decided ${where}`);
    expect(s.service.endedCard("elsewhere", "c", `card-${via}`)).toBeUndefined();
    // After a restart, its card closed then says the same.
    expect(s.writes.closing(s.store.approvals.list()[0]!)!.line).toEndWith(`· decided ${where}`);
  }
});

test("no chat to ask in: the change waits on the admin's Approvals until it expires, and is carried out once approved there, on what it shows", async () => {
  const s = withService({ ask: async () => undefined });
  const call = s.writes.run(s.input("c1"));
  await Bun.sleep(5);
  const [record] = s.store.approvals.list();
  expect(record!.state).toBe("pending");
  // What it shows, fingerprinted: the basis is its preview and parameters, its fingerprint their hash.
  expect(createHash("sha256").update(record!.basis!).digest("hex")).toBe(record!.fingerprint);
  expect(JSON.parse(record!.basis!)).toMatchObject({ content: { channel: "C1", text: "c1" }, preview: { kind: "change" } });
  expect(await s.service.decide(record!.id, "approve", { via: "admin", fingerprint: record!.fingerprint })).toEqual({ taken: "approved" });
  expect(await call).toEqual({ sent: "c1" });
  expect(s.executions()).toBe(1);
  // Unanswered: expired, nothing done.
  const short = withService({ ask: async () => undefined }, 20);
  await expect(short.writes.run(short.input("c2"))).rejects.toThrow("Connector change cancelled");
  expect(short.store.approvals.list()[0]!.state).toBe("expired");
  expect(short.executions()).toBe(0);
});

test("a card that cannot be put to the owner at all (too long to show) ends the change now, saying why", async () => {
  const s = withService({ ask: async () => { throw new HouseholdError("Too long to review here; nothing was done."); } });
  await expect(s.writes.run(s.input("c1"))).rejects.toThrow("Too long to review here");
  expect(s.store.approvals.list()[0]!.state).toBe("cancelled");
});

/**
 * What a call refused at once says, or "not refused": a call that went on is let go, never awaited, so a cap that does
 * not hold fails here at once instead of waiting on a card nobody answers.
 */
function refusal(call: () => Promise<unknown>): string {
  try {
    void call().catch(() => {});
    return "not refused";
  } catch (error) {
    return (error as Error).message;
  }
}
/** How a call ended within `ms`: what its refusal said, or "still waiting" (a cap that does not hold, failing fast). */
const within = (call: Promise<unknown>, ms = 1000): Promise<string> =>
  Promise.race([call.then(() => "done", (error: Error) => error.message), Bun.sleep(ms).then(() => "still waiting")]);

test("caps: a bot's sixth change at once is refused, another bot's is not; a workspace's 21st is refused", async () => {
  const s = withService({ ask: async () => new Promise(() => {}) });
  for (let i = 0; i < APPROVAL_CAPS.perBot; i++) void s.writes.run(s.input(`a${i}`)).catch(() => {});
  await Bun.sleep(5);
  expect(refusal(() => s.writes.run(s.input("a-more")))).toContain(`You have ${APPROVAL_CAPS.perBot} changes waiting for approval or under way already`);
  void s.writes.run({ ...s.input("b0"), caller: { house: "home", pet: "bob" } }).catch(() => {});
  await Bun.sleep(5);
  expect(s.store.approvals.list().filter((record) => record.agent === "bob")).toHaveLength(1);
  const crowded = withService({ ask: async () => new Promise(() => {}) });
  for (let pet = 0; pet < 4; pet++) for (let i = 0; i < 5; i++) void crowded.writes.run({ ...crowded.input(`p${pet}-${i}`), caller: { house: "home", pet: `bot${pet}` } }).catch(() => {});
  await Bun.sleep(10);
  expect(refusal(() => crowded.writes.run({ ...crowded.input("late"), caller: { house: "home", pet: "bot9" } }))).toContain(`Your workspace has ${APPROVAL_CAPS.perWorkspace} changes waiting`);
});

test("caps: the bytes uploads hold in memory while they wait count for their workspace; past 64 MiB one is refused, nothing done; another workspace's are its own", async () => {
  const s = withService({ ask: async () => new Promise(() => {}) });
  const mib = 1024 * 1024;
  const upload = (id: string, bytes: number, house = "home", pet = "alice") => s.writes.run({ ...s.input(id), caller: { house, pet }, held: () => bytes });
  void upload("u1", 40 * mib).catch(() => {});
  void upload("u2", 20 * mib, "home", "bob").catch(() => {});
  await Bun.sleep(5);
  expect(await within(upload("u3", 10 * mib, "home", "carol"))).toContain("Your workspace's changes waiting for approval hold 64 MiB of files already");
  expect(s.store.approvals.list().find((record) => record.idempotencyKey && JSON.parse(record.basis ?? "null") === null && record.state === "cancelled")).toBeDefined();
  // Another workspace's own.
  void upload("w1", 50 * mib, "work").catch(() => {});
  await Bun.sleep(5);
  expect(s.store.approvals.list({ house: "work" })[0]!.state).toBe("pending");
  // Cancelled, an upload's bytes are freed: a loop of upload-and-cancel never holds more than the cap.
  const first = s.store.approvals.list({ house: "home", agent: "alice" })[0]!;
  s.service.withdraw(first.id);
  await Bun.sleep(5);
  void upload("u4", 40 * mib, "home", "carol").catch(() => {});
  await Bun.sleep(5);
  expect(s.store.approvals.list({ house: "home", agent: "carol" }).map((record) => record.state)).toEqual(["cancelled", "pending"]);
});

test("caps: past 256 MiB held by every workspace's uploads together, one is refused, nothing done, though its own workspace holds little", async () => {
  const s = withService({ ask: async () => new Promise(() => {}) });
  const mib = 1024 * 1024;
  const upload = (id: string, bytes: number, house: string) => s.writes.run({ ...s.input(id), caller: { house, pet: "alice" }, held: () => bytes });
  for (const house of ["w0", "w1", "w2", "w3"]) void upload(`${house}-u`, 60 * mib, house).catch(() => {});
  await Bun.sleep(5);
  expect(s.store.approvals.list().map((record) => record.state)).toEqual(["pending", "pending", "pending", "pending"]);
  // 240 MiB held; 20 more in a fifth workspace is under its own 64 MiB but over Household's 256.
  expect(await within(upload("w4-u", 20 * mib, "w4"))).toContain(`Changes waiting for approval hold ${APPROVAL_CAPS.totalBytes / mib} MiB of files in all already`);
  expect(s.store.approvals.list({ house: "w4" }).map((record) => record.state)).toEqual(["cancelled"]);
  expect(s.executions()).toBe(0);
  // Within it, it is taken.
  void upload("w4-small", 10 * mib, "w4").catch(() => {});
  await Bun.sleep(5);
  expect(s.store.approvals.list({ house: "w4" }).map((record) => record.state).sort()).toEqual(["cancelled", "pending"]);
});
