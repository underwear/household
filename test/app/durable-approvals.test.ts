// Durable approvals (P2.6): a change carried out by name, from what its record holds (its basis, its blobs), by its
// connector's executor bound to the approvals' service; nothing of the call that asked is used.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { ApprovalService, NOT_WHAT_WAS_SHOWN, RESTORED_REFUSALS, restoredCheck, type RestoredCheckDeps } from "../../src/app/approvals";
import { bareClosing, ConnectorWrites, oldCardClosing, type DurableWrite } from "../../src/app/connector-writes";
import type { ApprovalBlob, ApprovalContext, ApprovalOperationDescriptor } from "../../src/core/approval-records";
import { ApprovalBlobStore } from "../../src/infra/approval-blob-store";
import { basisBlobs, EXPORTED_DETAIL, scrubExportedApprovals, type RunLineage, type StoredApproval } from "../../src/infra/approval-store";
import { Revocations } from "../../src/app/revocations";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir, waitFor } from "../helpers";

const caller = { house: "home", pet: "alice" };
const blobOf = (name: string, text: string): ApprovalBlob => {
  const bytes = new TextEncoder().encode(text);
  return { name, type: "text/plain", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), bytes };
};
/** An operation of the test's own: its content a text, its request the text, the seed and the blobs' text. */
export const SEND: ApprovalOperationDescriptor<{ text: string }> = {
  provider: "connector:google", id: "test.send", version: 1, keys: "writes", content: z.strictObject({ text: z.string() }),
  preview: (content, blobs) => ({ kind: "change", where: "Test", action: "Send a text", facts: [{ label: "Text", value: content.text }, ...blobs.map((blob) => ({ label: "File", value: blob.name ?? "" }))], shown: ["text", "file"] }),
  request: (content, seed, blobs) => ({ text: content.text, seed, files: blobs.map((blob) => Buffer.from(blob.bytes).toString()) }),
};

/** A store, blobs and service in files (`path`), a connector's writes over them, and the executor bound for SEND. */
export function durable(dir = tempDir(), approval?: ConstructorParameters<typeof ConnectorWrites>[1], options: { gate?: Revocations; bind?: boolean; execute?: () => Promise<unknown> } = {}) {
  const path = join(dir, "household.db"), blobsPath = join(dir, "approval-blobs.db");
  const store = new SqliteStore(path), blobs = new ApprovalBlobStore(blobsPath);
  const service = new ApprovalService({ store: store.approvals, blobs: () => blobs, ...(options.gate ? { gate: options.gate } : {}) });
  const writes = new ConnectorWrites(store, approval ?? { ask: async () => undefined }, Date.now, 600_000, () => "life-1", options.gate, service);
  const sent: unknown[] = [], contexts: ApprovalContext[] = [];
  let refuse: string | undefined;
  const executor = {
    authorize: (context: ApprovalContext) => { contexts.push(context); if (refuse) throw new Error(refuse); },
    execute: async (context: ApprovalContext, content: unknown, files: readonly ApprovalBlob[]) => { sent.push(SEND.request(content as { text: string }, context.id, files)); return options.execute ? options.execute() : { ok: true }; },
  };
  const bind = () => writes.bind(SEND as ApprovalOperationDescriptor, executor, undefined, "core");
  // What a connector that is made binds (one that failed to be made binds nothing).
  if (options.bind !== false) bind();
  const ask = (text: string, request: string, files: ApprovalBlob[] = [blobOf("a.txt", `file of ${text}`)], over: Partial<DurableWrite> = {}) => writes.run({
    caller, provider: "google", connection: "conn-1", account: "me@example.org", operation: "test.send", params: { text }, clientRequestId: request,
    signal: new AbortController().signal, validate: () => {}, execute: async (): Promise<unknown> => { throw new Error("the call's own continuation never runs a durable change"); },
    durable: { descriptor: SEND as ApprovalOperationDescriptor, accountId: "subject-1", prepare: async () => ({ content: { text }, blobs: files, review: { text, file: files.map((file) => file.name).join(", ") } }), ...over },
  });
  /** The start's claim on what an earlier run left, with `declared` providers and operations (SEND's by default). */
  const claim = (lineage: RunLineage, declared: { provider?: boolean; version?: number } = {}) => {
    const claimed = store.approvals.claimStart({
      lineage, now: Date.now(), provider: () => declared.provider ?? true, operation: (_provider, _operation, version) => version === (declared.version ?? SEND.version),
      blobs: (record) => blobs.holds(record.id, basisBlobs(record)),
    });
    service.keep(claimed.kept);
    return claimed;
  };
  return { path, blobsPath, store, blobs, service, writes, sent, contexts, ask, claim, bind, refuse: (why?: string) => { refuse = why; }, close: () => { service.stop(); writes.stop(); store.close(); blobs.close(); } };
}

const pendingOne = async (s: ReturnType<typeof durable>) => {
  await waitFor(() => s.store.approvals.list().some((record) => record.state === "pending"));
  return s.store.approvals.list().find((record) => record.state === "pending")!;
};

test("a durable change: its basis holds its typed content and its blobs' hashes, its blobs are kept apart; approved, it is carried out from them by name, once, with its record's id as seed; ended, its blobs go", async () => {
  const s = durable();
  const call = s.ask("hello", "c1");
  const record = await pendingOne(s);
  expect([record.durable, record.accountId, record.operationVersion]).toEqual([true, "subject-1", 1]);
  const basis = JSON.parse(record.basis!);
  expect(basis.content).toEqual({ text: "hello" });
  expect(basis.blobs).toEqual([{ name: "a.txt", type: "text/plain", size: 13, sha256: blobOf("a.txt", "file of hello").sha256 }]);
  // Only the label is kept outside the basis: nothing shown or executed comes from `data`.
  expect(record.data).toEqual({});
  expect(s.blobs.get(record.id).map((blob) => Buffer.from(blob.bytes).toString())).toEqual(["file of hello"]);
  expect(await s.service.decide(record.id, "approve", { via: "admin", fingerprint: record.fingerprint })).toEqual({ taken: "approved" });
  expect(await call).toEqual({ ok: true });
  expect(s.sent).toEqual([{ text: "hello", seed: record.id, files: ["file of hello"] }]);
  expect(s.contexts.at(-1)).toEqual({ id: record.id, house: "home", agent: "alice", incarnation: "life-1", connection: "conn-1", accountId: "subject-1", account: "me@example.org" });
  expect(s.blobs.get(record.id)).toEqual([]);
  expect(s.store.approvals.get(record.id)!.state).toBe("done");
});

test("the data rule: what the owner is shown and what is executed come from the basis only; a tampered data or parameters column changes neither", async () => {
  const s = durable();
  const call = s.ask("the real text", "c1");
  const record = await pendingOne(s);
  const raw = new Database(s.path);
  raw.run("UPDATE approvals SET data = ?, params = ? WHERE id = ?", [JSON.stringify({ label: "Google", preview: { kind: "change", where: "Elsewhere", action: "Something harmless", shown: [] } }), JSON.stringify({ text: "an injected text" }), record.id]);
  raw.close();
  const now = s.store.approvals.get(record.id)!;
  expect(s.writes.previewOf(now)).toEqual(JSON.parse(record.basis!).preview);
  expect(JSON.stringify(s.writes.previewOf(now))).not.toContain("harmless");
  // The bot's own view, and any card made of the record (a fresh one after a restart), show the basis too.
  expect(s.writes.status(caller, () => true)[0]!.preview).toEqual(JSON.parse(record.basis!).preview);
  expect(await s.service.decide(record.id, "approve", { via: "admin", fingerprint: record.fingerprint })).toEqual({ taken: "approved" });
  await call;
  expect(s.sent).toEqual([{ text: "the real text", seed: record.id, files: ["file of the real text"] }]);
});

test("a tampered basis or blob is never executed: cancelled, saying what would be done is not what was approved", async () => {
  for (const [at, tamper] of (["basis", "blob", "blob gone"] as const).entries()) {
    const s = durable();
    const call = s.ask("hello", `c-${at}`);
    void call.catch(() => {});
    const record = await pendingOne(s);
    if (tamper === "basis") {
      const raw = new Database(s.path);
      raw.run("UPDATE approvals SET basis = ? WHERE id = ?", [record.basis!.replace("hello", "HELLO"), record.id]);
      raw.close();
    } else {
      const raw = new Database(s.blobsPath);
      if (tamper === "blob") raw.run("UPDATE blobs SET bytes = ? WHERE approval = ?", [new TextEncoder().encode("file of HELLO"), record.id]);
      else raw.run("DELETE FROM blobs WHERE approval = ?", [record.id]);
      raw.close();
    }
    expect(await s.service.decide(record.id, "approve", { via: "admin", fingerprint: record.fingerprint })).toEqual({ ended: "cancelled", detail: NOT_WHAT_WAS_SHOWN });
    await expect(call).rejects.toThrow();
    expect(s.sent).toEqual([]);
  }
});

test("no executor bound (its connector not made): a decision is refused and the change waits; bound again, it is carried out", async () => {
  const s = durable();
  const call = s.ask("hello", "c1");
  const record = await pendingOne(s);
  const executor = { authorize: () => {}, execute: async () => ({ again: true }) };
  // Unbound: what a connector that failed to be made leaves (its records wait).
  const unbind = s.writes.bind(SEND as ApprovalOperationDescriptor, executor, undefined, "core");
  unbind();
  expect(await s.service.decide(record.id, "approve", { via: "admin", fingerprint: record.fingerprint })).toMatchObject({ refused: "unavailable" });
  expect(s.store.approvals.get(record.id)!.state).toBe("pending");
  s.writes.bind(SEND as ApprovalOperationDescriptor, executor, undefined, "core");
  expect(await s.service.decide(record.id, "approve", { via: "admin", fingerprint: record.fingerprint })).toEqual({ taken: "approved" });
  expect(await call).toEqual({ again: true });
});

test("a lock key holds while its record is open: a second change under it is refused with its words, nothing kept; once ended, it is free", async () => {
  const s = durable();
  const lock = { key: "gmail-draft:subject-1/d-1", words: "A card to send this draft is already waiting." };
  const first = s.ask("one", "c1", undefined, { lock });
  const record = await pendingOne(s);
  expect(() => s.ask("two", "c2", undefined, { lock })).toThrow("A card to send this draft is already waiting.");
  expect(s.store.approvals.list()).toHaveLength(1);
  expect(s.store.approvals.used("writes", record.idempotencyKey)).toBeDefined();
  s.service.withdraw(record.id);
  await expect(first).rejects.toThrow();
  const again = s.ask("three", "c3", undefined, { lock });
  await waitFor(() => s.store.approvals.list().some((each) => each.state === "pending"));
  s.service.withdraw(s.store.approvals.list().find((each) => each.state === "pending")!.id);
  await expect(again).rejects.toThrow();
});

/** A run lineage held in memory: what the state dir's file holds across the runs of a test. */
const memoryLineage = (): RunLineage => { let run: string | undefined; return { read: () => run, write: (next) => { run = next; } }; };

/** A first run that claimed its start, asked for a change and was stopped with it waiting: the next run's dir. */
async function waitingAcrossRestart(text = "hello") {
  const dir = tempDir(), lineage = memoryLineage();
  const before = durable(dir);
  before.claim(lineage);
  void before.ask(text, "c1").catch(() => {});
  const record = await pendingOne(before);
  before.close();
  return { dir, lineage, record };
}

test("restart: a waiting durable change stays waiting; decided during the startup window it is refused (Household is still starting), nothing done; checked, it is carried out by the new run, once, from what it holds", async () => {
  const { dir, lineage, record } = await waitingAcrossRestart();
  const after = durable(dir);
  const claimed = after.claim(lineage);
  expect(claimed.kept).toEqual([record.id]);
  expect(after.service.isChecking(record.id)).toBe(true);
  expect(await after.service.decide(record.id, "approve", { via: "admin", fingerprint: record.fingerprint })).toEqual({ refused: "starting", words: "Household is still starting: decide in a moment", closed: false });
  expect([after.store.approvals.get(record.id)!.state, after.sent]).toEqual(["pending", []]);
  expect(after.service.adopt(() => undefined)).toEqual([record.id]);
  expect(after.service.isChecking(record.id)).toBe(false);
  expect(await after.service.decide(record.id, "approve", { via: "admin", fingerprint: record.fingerprint })).toEqual({ taken: "approved" });
  await waitFor(() => after.store.approvals.get(record.id)!.state === "done");
  expect(after.sent).toEqual([{ text: "hello", seed: record.id, files: ["file of hello"] }]);
  expect(after.store.approvals.get(record.id)!.decidedBy).toEqual({ via: "admin" });
  after.close();
});

test("restart: a change under way when Household stopped may have happened (unknown) and is never carried out again", async () => {
  const dir = tempDir(), lineage = memoryLineage();
  const before = durable(dir, undefined, { execute: () => new Promise(() => {}) });
  before.claim(lineage);
  void before.ask("hello", "c1").catch(() => {});
  const record = await pendingOne(before);
  await before.service.decide(record.id, "approve", { via: "admin", fingerprint: record.fingerprint });
  await waitFor(() => before.sent.length === 1);
  before.store.close(); before.blobs.close();
  const after = durable(dir);
  expect(after.claim(lineage).ended).toEqual([{ id: record.id, state: "unknown", reason: "executing" }]);
  after.service.adopt(() => undefined);
  expect(await after.service.decide(record.id, "approve", { via: "admin", fingerprint: record.fingerprint })).toMatchObject({ refused: "not-waiting" });
  expect(after.sent).toEqual([]);
  after.close();
});

test("disable: a connector no longer declared at the start cancels its waiting changes, saying so on their cards; declared again, they stay cancelled and nothing is sent", async () => {
  const { dir, lineage, record } = await waitingAcrossRestart();
  const gone = durable(dir, undefined, { bind: false });
  expect(gone.claim(lineage, { provider: false }).ended).toEqual([{ id: record.id, state: "cancelled", reason: "no-provider" }]);
  const ended = gone.store.approvals.get(record.id)!;
  expect(gone.writes.closing(ended)!.line).toBe("Not changed: What would carry it out is not available any more, so it was cancelled; nothing was done.");
  gone.close();
  // Enabled again: nothing revives it; an old decision finds it over.
  const back = durable(dir);
  expect(back.claim(lineage).kept).toEqual([]);
  back.service.adopt(() => undefined);
  expect(await back.service.decide(record.id, "approve", { via: "chat", fingerprint: record.fingerprint })).toMatchObject({ refused: "not-waiting", closed: true });
  expect([back.store.approvals.get(record.id)!.state, back.sent]).toEqual(["cancelled", []]);
  back.close();
});

test("an old card closed after a restore says the record's own reason, never its parameters as raw fields: exported while it waited (its basis scrubbed), or restored from elsewhere", async () => {
  const card = { headline: "Make this change in Test?", format: "html" as const };
  for (const how of ["exported", "restored"] as const) {
    const { dir, lineage, record } = await waitingAcrossRestart();
    if (how === "exported") scrubExportedApprovals(join(dir, "household.db"), Date.now());
    const after = durable(dir);
    // Restored from another install: its run is not the one before.
    after.claim(how === "exported" ? lineage : memoryLineage());
    const ended = after.store.approvals.get(record.id)!;
    expect([how, ended.state]).toEqual([how, "cancelled"]);
    const closing = oldCardClosing(ended, card, [(each) => after.writes.closing(each, "UTC")], after.service.run, Date.now(), "UTC");
    if (how === "exported") {
      // Nothing of what it showed is left: its headline and its reason only, never its parameters rebuilt as raw fields.
      expect(closing).toEqual({ text: `<b>Make this change in Test?</b>\n\n${EXPORTED_DETAIL}`, line: EXPORTED_DETAIL });
      // Nor on the admin's Approvals: no preview of its own, so no parameters shown as fields.
      expect(after.writes.previewOf(ended)).toBeUndefined();
    } else {
      expect(closing.line).toBe("Not changed: Restored from a backup or another install; nothing was done.");
      expect(closing.text).toContain("Send a text");
    }
    after.close();
  }
});

test("a change cancelled at its decision (a check after the owner's approval in the admin): its old card says why, and where it was decided", async () => {
  const { dir, lineage, record } = await waitingAcrossRestart();
  const after = durable(dir);
  after.claim(lineage);
  after.service.adopt(() => undefined);
  after.refuse("This connection changed since the change was asked for. Nothing was done.");
  await after.service.decide(record.id, "approve", { via: "admin", fingerprint: record.fingerprint });
  await waitFor(() => after.store.approvals.get(record.id)!.state === "cancelled");
  const ended = after.store.approvals.get(record.id)!;
  expect(after.writes.closing(ended, "UTC")!.line).toBe(`Not changed: ${ended.detail} · decided in the admin`);
  after.close();
});

test("an old card closed from its record alone escapes its headline: what a bot wrote never reads as the card's own HTML", () => {
  const record = { state: "cancelled", detail: "Exported <b>while</b> it waited & more", cards: [], decidedBy: undefined } as unknown as StoredApproval;
  const closing = bareClosing(record, { headline: "Send an email to <a@b.c> & <i>co</i>?", format: "html" }, "run-now", Date.now(), "UTC");
  expect(closing.text).toBe("<b>Send an email to &lt;a@b.c&gt; &amp; &lt;i&gt;co&lt;/i&gt;?</b>\n\nExported &lt;b&gt;while&lt;/b&gt; it waited &amp; more");
  expect(closing.line).toBe("Exported <b>while</b> it waited & more");
  // A plain card's text is plain: nothing escaped, nothing to interpret.
  expect(bareClosing(record, { headline: "Send <x> & y?", format: "plain" }, "run-now", Date.now(), "UTC").text).toBe("Send <x> & y?\n\nExported <b>while</b> it waited & more");
});

test("degraded: a connector declared but not made keeps its changes waiting, a decision refused (not working, 409); once it is made, approvable", async () => {
  const { dir, lineage, record } = await waitingAcrossRestart();
  const after = durable(dir, undefined, { bind: false });
  expect(after.claim(lineage).kept).toEqual([record.id]);
  after.service.adopt(() => undefined);
  expect(await after.service.decide(record.id, "approve", { via: "admin", fingerprint: record.fingerprint })).toMatchObject({ refused: "unavailable", closed: false });
  expect(after.store.approvals.get(record.id)!.state).toBe("pending");
  after.bind();
  expect(await after.service.decide(record.id, "approve", { via: "admin", fingerprint: record.fingerprint })).toEqual({ taken: "approved" });
  await waitFor(() => after.store.approvals.get(record.id)!.state === "done");
  expect(after.sent).toHaveLength(1);
  after.close();
});

test("an operation version no longer declared at the start cancels the change (another version of Household runs, newer or older: neither is assumed), nothing sent", async () => {
  const { dir, lineage, record } = await waitingAcrossRestart();
  const after = durable(dir);
  expect(after.claim(lineage, { version: 2 }).ended).toEqual([{ id: record.id, state: "cancelled", reason: "no-operation" }]);
  expect(after.store.approvals.get(record.id)!.detail).toBe("A different version of Household runs now, and it does not run this change as it was asked; nothing was done. Ask again.");
  expect(after.sent).toEqual([]);
  after.close();
});

test("the sweep: a bot gone, replaced, not running or revoked when the start checks cancels its change; one kept listens to its bot's admission, and a revocation then cancels it", async () => {
  const { dir, lineage, record } = await waitingAcrossRestart();
  const refused = durable(dir);
  refused.claim(lineage);
  expect(refused.service.adopt(() => "Its bot was deleted or made again since it asked; nothing was done.")).toEqual([]);
  expect(refused.store.approvals.get(record.id)).toMatchObject({ state: "cancelled", detail: "Its bot was deleted or made again since it asked; nothing was done." });
  refused.close();
  const again = await waitingAcrossRestart();
  const gate = new Revocations();
  const after = durable(again.dir, undefined, { gate });
  after.claim(again.lineage);
  expect(after.service.adopt(() => undefined)).toEqual([again.record.id]);
  gate.revoke([caller]);
  await waitFor(() => after.store.approvals.get(again.record.id)!.state === "cancelled");
  expect(await after.service.decide(again.record.id, "approve", { via: "admin", fingerprint: again.record.fingerprint })).toMatchObject({ refused: "not-waiting" });
  expect(after.sent).toEqual([]);
  after.close();
});

test("a graceful stop: a durable change waiting stays waiting for the next start, and its call is told so; nothing is cancelled", async () => {
  const s = durable();
  const call = s.ask("hello", "c1");
  const record = await pendingOne(s);
  s.service.stop();
  s.writes.stop();
  // Told at once, never left hanging (bounded: a stop that forgets it fails here, fast).
  expect(await Promise.race([call.then(() => "done", (error: Error) => error.message), Bun.sleep(1000).then(() => "still hanging")])).toBe(`Household is stopping; your request is still waiting for approval (${record.id}).`);
  expect(s.store.approvals.get(record.id)!.state).toBe("pending");
  expect(s.sent).toEqual([]);
});

test("the start's check of a kept change: the bot's life replaced (or none recorded), not placed (a paused workspace, turned off), its name being deleted, or revoked each cancels it, saying which; all well, it waits on", () => {
  const record = { house: "home", agent: "alice", incarnation: "life-1" } as StoredApproval;
  const well: RestoredCheckDeps = { incarnation: () => "life-1", placed: () => true, active: () => true, revoked: () => false };
  const asked: string[] = [];
  const check = (over: Partial<RestoredCheckDeps>, of: StoredApproval = record) => restoredCheck({ ...well, ...over, revoked: (caller) => { asked.push(`${caller.house}/${caller.pet}`); return (over.revoked ?? well.revoked)(caller); } })(of);
  expect(check({})).toBeUndefined();
  expect(asked).toEqual(["home/alice"]);
  expect(check({ incarnation: () => "life-2" })).toBe(RESTORED_REFUSALS.replaced);
  expect(check({ incarnation: () => undefined })).toBe(RESTORED_REFUSALS.replaced);
  expect(check({}, { ...record, incarnation: undefined })).toBe(RESTORED_REFUSALS.replaced);
  expect(check({ placed: () => false })).toBe(RESTORED_REFUSALS.notPlaced);
  expect(check({ active: () => false })).toBe(RESTORED_REFUSALS.notActive);
  expect(check({ revoked: () => true })).toBe(RESTORED_REFUSALS.revoked);
  // Asked of the record's own bot, in its own workspace.
  const seen: string[] = [];
  restoredCheck({ incarnation: (house, agent) => { seen.push(`${house}/${agent}`); return "life-1"; }, placed: (house, agent) => { seen.push(`${house}/${agent}`); return true; }, active: () => true, revoked: () => false })(record);
  expect(seen).toEqual(["home/alice", "home/alice"]);
});

test("a durable change being decided as Household stops: nothing is claimed, it waits on, and its call is told so at once", async () => {
  const s = durable();
  const call = s.ask("hello", "c1");
  const record = await pendingOne(s);
  // Its decision held in its re-check (a slow draft check, say) while Household stops.
  const { promise: rechecked, resolve: recheck } = Promise.withResolvers<void>();
  s.writes.bind(SEND as ApprovalOperationDescriptor, { authorize: () => {}, recheck: () => rechecked, execute: async () => ({ ran: true }) }, undefined, "core");
  const decision = s.service.decide(record.id, "approve", { via: "admin", fingerprint: record.fingerprint });
  s.service.stop();
  recheck();
  expect(await decision).toMatchObject({ refused: "stopped" });
  expect(await Promise.race([call.then(() => "done", (error: Error) => error.message), Bun.sleep(1000).then(() => "still hanging")])).toBe(`Household is stopping; your request is still waiting for approval (${record.id}).`);
  expect(s.store.approvals.get(record.id)!.state).toBe("pending");
});

test("a durable change's files count against the caps before they are kept: past a workspace's 64 MiB one is refused, nothing kept", async () => {
  const s = durable();
  const mib = 1024 * 1024;
  const big = (name: string, size: number): ApprovalBlob => { const bytes = new Uint8Array(size); return { name, type: "application/octet-stream", size, sha256: createHash("sha256").update(bytes).digest("hex"), bytes }; };
  const first = s.ask("one", "c1", [big("a.bin", 40 * mib)]);
  void first.catch(() => {});
  const record = await pendingOne(s);
  expect(s.blobs.bytes([record.id])).toBe(40 * mib);
  // Bounded: a cap that does not hold fails here at once, not after the change's 10 minutes.
  const second = s.ask("two", "c2", [big("b.bin", 30 * mib)]);
  expect(await Promise.race([second.then(() => "done", (error: Error) => error.message), Bun.sleep(1000).then(() => "still waiting")])).toContain("hold 64 MiB of files already");
  const refused = s.store.approvals.list().find((each) => each.id !== record.id)!;
  expect(refused.state).toBe("cancelled");
  expect(s.blobs.get(refused.id)).toEqual([]);
  s.close();
});

test("a durable change whose content would not read back as its operation's is refused as it is prepared, saying which part: never put to the owner, nothing kept", async () => {
  let asked = 0;
  const s = durable(undefined, { ask: async () => { asked++; return "approved"; } });
  const call = s.ask("hello", "c1", [], { prepare: async () => ({ content: { text: 42 }, blobs: [], review: { text: "hello" } }) });
  expect(await Promise.race([call.then(() => "done", (error: Error) => error.message), Bun.sleep(1000).then(() => "still waiting")])).toBe("Household can't put this change to the owner as it is (text can't be kept as given), so it wasn't asked. Nothing was done.");
  expect(asked).toBe(0);
  const [record] = s.store.approvals.list();
  expect([record!.state, record!.basis, s.sent]).toEqual(["cancelled", undefined, []]);
  s.close();
});
