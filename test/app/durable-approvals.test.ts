// Durable approvals (P2.6): a change carried out by name, from what its record holds (its basis, its blobs), by its
// connector's executor bound to the approvals' service; nothing of the call that asked is used.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { ApprovalService, NOT_WHAT_WAS_SHOWN } from "../../src/app/approvals";
import { ConnectorWrites, type DurableWrite } from "../../src/app/connector-writes";
import type { ApprovalBlob, ApprovalContext, ApprovalOperationDescriptor } from "../../src/core/approval-records";
import { ApprovalBlobStore } from "../../src/infra/approval-blob-store";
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
export function durable(dir = tempDir(), approval?: ConstructorParameters<typeof ConnectorWrites>[1]) {
  const path = join(dir, "household.db"), blobsPath = join(dir, "approval-blobs.db");
  const store = new SqliteStore(path), blobs = new ApprovalBlobStore(blobsPath);
  const service = new ApprovalService({ store: store.approvals, blobs: () => blobs });
  const writes = new ConnectorWrites(store, approval ?? { ask: async () => undefined }, Date.now, 600_000, () => "life-1", undefined, service);
  const sent: unknown[] = [], contexts: ApprovalContext[] = [];
  let refuse: string | undefined;
  writes.bind(SEND, {
    authorize: (context) => { contexts.push(context); if (refuse) throw new Error(refuse); },
    execute: async (context, content, files) => { sent.push(SEND.request(content as { text: string }, context.id, files)); return { ok: true }; },
  });
  const ask = (text: string, request: string, files: ApprovalBlob[] = [blobOf("a.txt", `file of ${text}`)], over: Partial<DurableWrite> = {}) => writes.run({
    caller, provider: "google", connection: "conn-1", account: "me@example.org", operation: "test.send", params: { text }, clientRequestId: request,
    signal: new AbortController().signal, validate: () => {}, execute: async (): Promise<unknown> => { throw new Error("the call's own continuation never runs a durable change"); },
    durable: { descriptor: SEND as ApprovalOperationDescriptor, accountId: "subject-1", prepare: async () => ({ content: { text }, blobs: files, review: { text, file: files.map((file) => file.name).join(", ") } }), ...over },
  });
  return { path, blobsPath, store, blobs, service, writes, sent, contexts, ask, refuse: (why?: string) => { refuse = why; } };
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
  const unbind = s.writes.bind(SEND as ApprovalOperationDescriptor, executor);
  unbind();
  expect(await s.service.decide(record.id, "approve", { via: "admin", fingerprint: record.fingerprint })).toMatchObject({ refused: "unavailable" });
  expect(s.store.approvals.get(record.id)!.state).toBe("pending");
  s.writes.bind(SEND as ApprovalOperationDescriptor, executor);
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
