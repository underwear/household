// What waiting approvals carry (P2.2): a file of its own, its owner's alone, never in a backup; each blob what it says;
// what no open record holds swept, and its pages given back.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import type { ApprovalBlob } from "../../src/core/approval-records";
import { ApprovalBlobStore, approvalBlobsFile } from "../../src/infra/approval-blob-store";
import { tempDir } from "../helpers";

const blob = (text: string, name?: string): ApprovalBlob => {
  const bytes = new TextEncoder().encode(text);
  return { ...(name !== undefined ? { name } : {}), type: "text/plain", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), bytes };
};

test("a record's blobs are kept in order, read back byte for byte, and held only as they are", () => {
  const dir = tempDir();
  const store = new ApprovalBlobStore(approvalBlobsFile(dir));
  const blobs = [blob("first", "a.txt"), blob("second")];
  store.put("a-1", blobs);
  expect(store.get("a-1")).toEqual(blobs);
  const infos = blobs.map(({ bytes: _, ...info }) => info);
  expect(store.holds("a-1", infos)).toBe(true);
  expect(store.holds("a-1", infos.slice(0, 1))).toBe(false);
  expect(store.holds("a-1", [infos[1]!, infos[0]!])).toBe(false);
  expect(store.holds("a-1", [{ ...infos[0]!, sha256: "0".repeat(64) }, infos[1]!])).toBe(false);
  expect(store.holds("a-2", [])).toBe(true);
  expect(store.bytes()).toBe(11);
  expect(store.bytes(["a-1", "a-2"])).toBe(11);
  // Put again: refused, the blobs as they were (what the owner approved is what is sent).
  expect(() => store.put("a-1", [blob("third")])).toThrow("has its blobs already: they never change");
  expect(store.get("a-1")).toEqual(blobs);
  store.delete("a-1");
  expect(store.get("a-1")).toEqual([]);
  store.close();
  // Its file is its owner's alone, and of its own: not the database a backup carries.
  expect(statSync(approvalBlobsFile(dir)).mode & 0o777).toBe(0o600);
  expect(approvalBlobsFile(dir)).toBe(join(dir, "approval-blobs.db"));
});

test("a blob that is not what it says is refused, and nothing of the record's is kept", () => {
  const store = new ApprovalBlobStore(":memory:");
  expect(() => store.put("a-1", [blob("good"), { ...blob("bad"), sha256: "0".repeat(64) }])).toThrow("blob 1 of approval a-1 is not what it says");
  expect(() => store.put("a-1", [{ ...blob("bad"), size: 99 }])).toThrow("not what it says");
  expect(store.get("a-1")).toEqual([]);
});

test("a sweep drops what no open record holds and gives the freed pages back; the journal is bounded", () => {
  const path = join(tempDir(), "approval-blobs.db");
  const store = new ApprovalBlobStore(path);
  const big = "x".repeat(256 * 1024);
  store.put("open", [blob(big)]);
  store.put("gone-1", [blob(big)]);
  store.put("gone-2", [blob(big), blob(big)]);
  expect(store.sweep(["open", "never-had-blobs"]).sort()).toEqual(["gone-1", "gone-2"]);
  expect(store.get("open")).toHaveLength(1);
  expect(store.get("gone-1")).toEqual([]);
  // Given back: no free page left after the sweep's incremental vacuum.
  expect(store.freePages()).toBe(0);
  store.close();
  const raw = new Database(path);
  expect(raw.query<{ auto_vacuum: number }, []>("PRAGMA auto_vacuum").get()!.auto_vacuum).toBe(2);
  expect(raw.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()!.journal_mode).toBe("wal");
  raw.close();
  // Opened again: the same schema, nothing lost; one from a newer Household is refused.
  const again = new ApprovalBlobStore(path);
  expect(again.get("open")).toHaveLength(1);
  again.close();
  const newer = new Database(path);
  newer.run("PRAGMA user_version = 9");
  newer.close();
  expect(() => new ApprovalBlobStore(path)).toThrow("from a newer Household");
});

test("without the sweep's vacuum the freed pages would stay: what it gives back is real", () => {
  const path = join(tempDir(), "approval-blobs.db");
  const store = new ApprovalBlobStore(path);
  store.put("gone", [blob("y".repeat(512 * 1024))]);
  store.delete("gone");
  expect(store.freePages()).toBeGreaterThan(0);
  store.sweep([]);
  expect(store.freePages()).toBe(0);
  store.close();
});
