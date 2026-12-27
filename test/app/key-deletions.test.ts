import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deletionRecord, KeyDeletions, type DeletionSource } from "../../src/app/key-deletions";
import { removeKeyFolder } from "../../src/infra/key-folders";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";
import { SourceValues } from "../../src/app/source-values";
import { keyUse } from "../../src/core/agent";
import type { SourceOut } from "../../src/core/plugin";
import { codexAppServer } from "../plugins/codex-kit";
import { stageSignins } from "./signin-values";

/*
 * A removed key's sign-in, deleted after any renewal of it (p6-design.md §4.11, M8): its pending record written first;
 * the deletion waits for the renewal (at most the cap), outside whoever asked; a renewal's late write never brings the
 * tokens back; a source off has its folder deleted by core; a record a crash left is done at the next start, unless
 * the key was added back; a deletion that fails keeps its record.
 */

/** A source keeping one folder per key under `root`, `forget` deleting it (counted), `on` as given. */
function folderSource(root: string, options: { on?: () => boolean; id?: string; failing?: boolean } = {}) {
  const forgotten: string[] = [];
  const source: DeletionSource = {
    id: options.id ?? "fixture-signin",
    on: options.on ?? (() => true),
    forget: async (key) => {
      forgotten.push(key);
      if (options.failing) throw new Error(`could not remove /secret/store/${key}: token sk-ant-oat01-leak`);
      await removeKeyFolder(root, key);
    },
    root,
  };
  return { source, forgotten };
}

/** Key `key`'s sign-in folder under `root`, with its tokens. */
function signedIn(root: string, key: string): string {
  const folder = join(root, key);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, ".credentials.json"), "{\"tokens\":\"old\"}");
  return folder;
}

function rig(options: { present?: (key: string) => boolean; on?: () => boolean; capMs?: number; failing?: boolean } = {}) {
  const root = join(tempDir(), "claude-auth");
  const records = new SqliteStore(":memory:");
  const fixture = folderSource(root, { ...(options.on ? { on: options.on } : {}), ...(options.failing ? { failing: true } : {}) });
  /** The renewal under way, by key: the deletion waits for it. */
  const renewals = new Map<string, Promise<void>>();
  const lines: string[] = [];
  const deletions = new KeyDeletions({
    records, sources: () => [fixture.source],
    renewing: (key) => renewals.has(key),
    quiet: (key, signal) => Promise.race([renewals.get(key) ?? Promise.resolve(), new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))]),
    present: async (key) => options.present?.(key) ?? false,
    log: { info: (text) => lines.push(text), warn: (text) => lines.push(text) },
    ...(options.capMs !== undefined ? { capMs: options.capMs } : {}),
  });
  /** A renewal of `key` under way: once `finish` is called its rotated tokens are written, then it is over. */
  const renewing = (key: string) => {
    let finish!: () => void;
    const over = new Promise<void>((resolve) => { finish = () => { mkdirSync(join(root, key), { recursive: true }); writeFileSync(join(root, key, ".credentials.json"), "{\"tokens\":\"rotated\"}"); renewals.delete(key); resolve(); }; });
    renewals.set(key, over);
    return finish;
  };
  return { root, records, fixture, deletions, lines, renewing };
}

test("removed during a renewal of its sign-in: said at once, its record kept while it waits, deleted only after the renewal wrote its tokens, never brought back", async () => {
  const r = rig();
  const folder = signedIn(r.root, "k");
  const finish = r.renewing("k");
  const { renewing, done } = r.deletions.remove("k");
  expect(renewing).toBe(true);
  // Recorded before it waits (a stop or a crash keeps it).
  expect(r.records.get(deletionRecord("fixture-signin", "k"))).toBeDefined();
  await Bun.sleep(50);
  expect([existsSync(folder), r.fixture.forgotten]).toEqual([true, []]);
  expect(r.deletions.pending()).toBe(1);
  // The renewal writes its rotated tokens, then ends: only now is the folder deleted, with what it wrote.
  finish();
  await done;
  expect([existsSync(folder), r.fixture.forgotten]).toEqual([false, ["k"]]);
  expect(r.records.get(deletionRecord("fixture-signin", "k"))).toBeUndefined();
  expect(r.deletions.pending()).toBe(0);
});

test("removed with no renewal under way: deleted at once, its record gone", async () => {
  const r = rig();
  const folder = signedIn(r.root, "k");
  const { renewing, done } = r.deletions.remove("k");
  expect(renewing).toBe(false);
  await done;
  expect([existsSync(folder), r.records.get(deletionRecord("fixture-signin", "k"))]).toEqual([false, undefined]);
});

test("a source that is off: core deletes the key's folder itself, never asking the source", async () => {
  const r = rig({ on: () => false });
  const folder = signedIn(r.root, "k");
  await r.deletions.remove("k").done;
  expect([existsSync(folder), r.fixture.forgotten]).toEqual([false, []]);
});

test("a renewal that never ends is waited for at most the cap: then the sign-in is deleted, said", async () => {
  const r = rig({ capMs: 200 });
  const folder = signedIn(r.root, "k");
  r.renewing("k");
  const started = Date.now();
  await r.deletions.remove("k").done;
  expect(Date.now() - started).toBeGreaterThanOrEqual(150);
  expect(existsSync(folder)).toBe(false);
  expect(r.lines).toContain("key k: its renewal did not finish within 1 min; its sign-in is deleted now");
});

test("a crash with a deletion pending: the next start deletes the sign-in of a key still absent, keeps that of one added back; the record goes either way", async () => {
  const absent = rig();
  const folder = signedIn(absent.root, "gone");
  absent.records.set(deletionRecord("fixture-signin", "gone"), "1");
  absent.deletions.resume();
  await absent.deletions.settled(Date.now() + 5000);
  expect([existsSync(folder), absent.records.get(deletionRecord("fixture-signin", "gone"))]).toEqual([false, undefined]);

  const back = rig({ present: (key) => key === "again" });
  const kept = signedIn(back.root, "again");
  back.records.set(deletionRecord("fixture-signin", "again"), "1");
  back.deletions.resume();
  await back.deletions.settled(Date.now() + 5000);
  expect([existsSync(kept), back.fixture.forgotten, back.records.get(deletionRecord("fixture-signin", "again"))]).toEqual([true, [], undefined]);
  expect(back.lines).toContain("key again: added again before its old sign-in was deleted; the new one is kept");
});

test("added back while its deletion waited for a renewal: the new sign-in is kept", async () => {
  let present = false;
  const r = rig({ present: () => present });
  const folder = signedIn(r.root, "k");
  const finish = r.renewing("k");
  const { done } = r.deletions.remove("k");
  present = true;
  finish();
  await done;
  expect([existsSync(folder), r.fixture.forgotten]).toEqual([true, []]);
});

test("a deletion that fails keeps its record for the next start, said in core's words (never the source's)", async () => {
  const r = rig({ failing: true });
  signedIn(r.root, "k");
  await r.deletions.remove("k").done;
  expect(r.records.get(deletionRecord("fixture-signin", "k"))).toBeDefined();
  expect(r.lines).toEqual(["key k: its sign-in in fixture-signin could not be deleted (error); tried again at the next start"]);
  expect(r.lines.join("\n")).not.toContain("sk-ant");
});

test("the stop waits for deletions under way until its deadline, never past it", async () => {
  const r = rig();
  signedIn(r.root, "k");
  const finish = r.renewing("k");
  void r.deletions.remove("k");
  const started = Date.now();
  await r.deletions.settled(Date.now() + 200);
  expect(Date.now() - started).toBeLessThan(1000);
  // Left for the next start: its record stays.
  expect(r.records.get(deletionRecord("fixture-signin", "k"))).toBeDefined();
  finish();
  await r.deletions.settled(Date.now() + 5000);
  expect(r.records.get(deletionRecord("fixture-signin", "k"))).toBeUndefined();
});

test("wired to SourceValues as the daemon does: the deletion waits for the key's renewal a source said is under way, whichever generation said it", async () => {
  const key = { name: "k", provider: "openai" as const, value: "codex-chatgpt:account" };
  const use = keyUse(codexAppServer, key.provider, key.value);
  if ("problem" in use) throw new Error(use.problem);
  const outs: SourceOut[] = [];
  const values = new SourceValues({ directory: tempDir(), sources: () => [], mark: () => {}, log: { info: () => {}, warn: () => {} }, keySources: [{ id: "codex-chatgpt", keep: (_generation, _refs, out) => { outs.push(out); }, stop: () => {} }] });
  (await stageSignins(values, [{ house: "work", pet: "sibling", agent: codexAppServer, key: "k", keyUse: use, model: "gpt-6.1-terra" }], [key])).commit();
  const root = join(tempDir(), "codex-auth");
  const folder = signedIn(root, "k");
  const fixture = folderSource(root);
  const deletions = new KeyDeletions({ records: new SqliteStore(":memory:"), sources: () => [fixture.source], renewing: (name) => values.renewalUnderway(name), quiet: (name, signal) => values.keyQuiet(name, signal), present: async () => false, log: { info: () => {}, warn: () => {} } });
  let finish!: () => void;
  outs[0]!.renewing({ target: "key", key: "k", account: "account" }, new Promise<void>((resolve) => { finish = resolve; }));
  const { renewing, done } = deletions.remove("k");
  expect(renewing).toBe(true);
  await Bun.sleep(30);
  expect(existsSync(folder)).toBe(true);
  finish();
  await done;
  expect(existsSync(folder)).toBe(false);
  values.stop();
});
