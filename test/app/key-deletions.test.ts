import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deletionRecord, KeyDeletions, type DeletionSource } from "../../src/app/key-deletions";
import { knownChannelKinds } from "../../src/app/kinds";
import { SourceValues } from "../../src/app/source-values";
import { configKeys } from "../../src/app/credential-sources";
import { claudeSignin, SigninState } from "../../src/agent-adapters/claude-code-tmux/credential-source";
import { keyUse } from "../../src/core/agent";
import { namesSource } from "../../src/core/credential-source";
import type { SourceOut } from "../../src/core/plugin";
import { ConfigStore } from "../../src/infra/config-store";
import { removeKeyFolder } from "../../src/infra/key-folders";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { codexAppServer } from "../plugins/codex-kit";
import { tempDir } from "../helpers";
import { stageSignins } from "./signin-values";

/*
 * A removed key's sign-in, deleted after any renewal of it (p6-design.md §4.11, M8), with a real config store: the
 * intent recorded under the config's lock before the file is written (a record that can't be written refuses the
 * removal); each removal its own identity; the renewal held, waited for at most the cap, then ended; the deletion
 * decided under the source's own lock (Claude's `SigninState` here), where a new sign-in calls it off; a key back as a
 * sign-in keeps its data, one back as a pasted key does not.
 */

const SIGNIN = "claude-signin:org-1";

/** A Claude-like source: one folder per key, one job per key at a time (`SigninState`), its renewals held as Claude's. */
function claudeLike(root: string, options: { on?: () => boolean; failing?: boolean; failOnce?: boolean } = {}) {
  const state = new SigninState();
  const forgotten: string[] = [];
  const source: DeletionSource = {
    id: claudeSignin.id,
    names: (key) => namesSource(claudeSignin, key),
    on: options.on ?? (() => true),
    hold: (key) => state.hold(key),
    forget: (key, still) => state.lock(key, async () => {
      if (!(await still())) return false;
      forgotten.push(key);
      if (options.failing || (options.failOnce && forgotten.length === 1)) throw new Error(`could not remove /secret/store/${key}: token sk-ant-oat01-leak`);
      await removeKeyFolder(root, key);
      return true;
    }),
    root,
  };
  return { source, state, forgotten };
}

/** Key `key`'s sign-in folder under `root`, holding `tokens`. */
function signedIn(root: string, key: string, tokens = "old"): string {
  const folder = join(root, key);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, ".credentials.json"), JSON.stringify({ tokens }));
  return folder;
}

const tokensIn = (folder: string) => (existsSync(join(folder, ".credentials.json")) ? (JSON.parse(readFileSync(join(folder, ".credentials.json"), "utf8")) as { tokens: string }).tokens : undefined);

async function rig(options: { on?: () => boolean; capMs?: number; failing?: boolean; failOnce?: boolean; records?: (store: SqliteStore) => SqliteStore; ids?: string[] } = {}) {
  const dir = tempDir();
  const root = join(dir, "claude-auth");
  const config = new ConfigStore(join(dir, "household.yaml"), knownChannelKinds, []);
  await config.addKey("k", { provider: "anthropic", value: SIGNIN });
  const store = new SqliteStore(":memory:");
  const records = options.records ? options.records(store) : store;
  const claude = claudeLike(root, { ...(options.on ? { on: options.on } : {}), ...(options.failing ? { failing: true } : {}), ...(options.failOnce ? { failOnce: true } : {}) });
  /** A renewal of a key under way, by key (its end resolves it): what the deletion waits for. */
  const renewals = new Map<string, Promise<void>>();
  const lines: string[] = [];
  const ids = [...(options.ids ?? [])];
  const deletions = new KeyDeletions({
    records, sources: () => [claude.source],
    renewing: (key) => renewals.has(key),
    quiet: (key, signal) => Promise.race([renewals.get(key) ?? Promise.resolve(), new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))]),
    keys: async () => (await config.load()).keys,
    log: { info: (text) => lines.push(text), warn: (text) => lines.push(text) },
    ...(options.capMs !== undefined ? { capMs: options.capMs } : {}),
    ...(ids.length ? { newId: () => ids.shift()! } : {}),
  });
  /**
   * A renewal of `key` under its lock, as Claude's: held → nothing; its VM's close (`abort`) ends it unwritten; else
   * once `finish` is called its rotated tokens are written, then it is over.
   */
  const renewing = (key: string) => {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    let wrote = false;
    const over = claude.state.lock(key, async () => {
      if (claude.state.held(key)) return;
      if (!existsSync(join(root, key))) return; // its store gone (deleted): nothing to renew, as Claude's
      let closed!: () => void;
      let isClosed = false;
      const vmClosed = new Promise<void>((resolve) => { closed = resolve; });
      const done = claude.state.running(key, { exec: async () => ({ ok: true, output: "" }), close: async () => { isClosed = true; closed(); } });
      try {
        await Promise.race([finished, vmClosed]);
        if (isClosed) return;
        signedIn(root, key, "rotated");
        wrote = true;
      } finally { done(); }
    }).finally(() => { if (renewals.get(key) === over) renewals.delete(key); });
    renewals.set(key, over);
    return { finish, over, wrote: () => wrote };
  };
  const remove = (key = "k") => deletions.remove(key, (edit) => config.removeKey(key, edit));
  return { dir, root, config, records, store, claude, deletions, lines, renewing, remove };
}

const record = (r: { store: SqliteStore }, key = "k") => r.store.get(deletionRecord(claudeSignin.id, key));

test("the intent is written under the config's lock before the file is: present at the write, the file still naming the key", async () => {
  const r = await rig();
  signedIn(r.root, "k");
  let seen: { record?: string; named?: boolean } = {};
  await r.deletions.remove("k", (options) => r.config.removeKey("k", { ...options, beforeWrite: (evidence) => {
    options.beforeWrite?.(evidence);
    seen = { ...(record(r) === undefined ? {} : { record: record(r)! }), named: readFileSync(join(r.dir, "household.yaml"), "utf8").includes("k:") };
  } }));
  expect(seen.record).toBeDefined();
  expect(seen.named).toBe(true);
});

test("a crash right after household.yaml was written: the next start finds the record and deletes the sign-in", async () => {
  const r = await rig();
  const folder = signedIn(r.root, "k");
  // The edit writes, then the process dies before any deletion runs: modelled by a removal whose task never starts.
  await r.config.removeKey("k", { beforeWrite: () => { r.store.set(deletionRecord(claudeSignin.id, "k"), JSON.stringify({ id: "crashed", at: 1 })); } });
  expect([existsSync(folder), record(r)]).toEqual([true, JSON.stringify({ id: "crashed", at: 1 })]);
  r.deletions.resume();
  await r.deletions.settled(Date.now() + 5000);
  expect([existsSync(folder), record(r)]).toEqual([false, undefined]);
});

test("a record that can't be written refuses the removal (the key stays, nothing pending); a crash between records leaves the key there, and the next start drops what was written", async () => {
  let writes = 0;
  const refusing = await rig({ records: (store) => Object.assign(Object.create(store) as SqliteStore, { set: (key: string, value: string) => { writes++; if (writes > 1) throw new Error("disk full"); store.set(key, value); } }) });
  // Two sources: the second's record can't be written.
  const second: DeletionSource = { ...refusing.claude.source, id: "codex-chatgpt" };
  const deletions = new KeyDeletions({ records: refusing.records, sources: () => [refusing.claude.source, second], renewing: () => false, quiet: async () => {}, keys: async () => (await refusing.config.load()).keys, log: { info: () => {}, warn: () => {} } });
  const folder = signedIn(refusing.root, "k");
  await expect(deletions.remove("k", (options) => refusing.config.removeKey("k", options))).rejects.toThrow("disk full");
  expect((await refusing.config.load()).keys.map(({ name }) => name)).toEqual(["k"]);
  expect([record(refusing), refusing.store.get(deletionRecord("codex-chatgpt", "k"))]).toEqual([undefined, undefined]);
  expect(existsSync(folder)).toBe(true);

  // A crash after the first record, before the file: the key is still there, as a sign-in of the source.
  const crashed = await rig();
  const kept = signedIn(crashed.root, "k");
  crashed.store.set(deletionRecord(claudeSignin.id, "k"), JSON.stringify({ id: "half", at: 1 }));
  crashed.deletions.resume();
  await crashed.deletions.settled(Date.now() + 5000);
  expect([existsSync(kept), record(crashed)]).toEqual([true, undefined]);
});

test("removed during a renewal: said at once, held, deleted only after the renewal wrote its tokens, never brought back", async () => {
  const r = await rig();
  const folder = signedIn(r.root, "k");
  const renewal = r.renewing("k");
  await Bun.sleep(10);
  const { renewing, done } = await r.remove();
  expect(renewing).toBe(true);
  expect(record(r)).toBeDefined();
  await Bun.sleep(50);
  expect([existsSync(folder), r.claude.forgotten]).toEqual([true, []]);
  renewal.finish();
  await done;
  expect(renewal.wrote()).toBe(true);
  expect([existsSync(folder), r.claude.forgotten, record(r)]).toEqual([false, ["k"], undefined]);
  // Held no more once over.
  expect(r.claude.state.held("k")).toBe(false);
});

test("a renewal that outlives the cap is ended (its VM closed) before the deletion: nothing it would write lands", async () => {
  const r = await rig({ capMs: 150 });
  const folder = signedIn(r.root, "k");
  const renewal = r.renewing("k");
  await Bun.sleep(10);
  const { done } = await r.remove();
  await done;
  await renewal.over;
  expect(renewal.wrote()).toBe(false);
  expect(existsSync(folder)).toBe(false);
  expect(r.lines).toContain("key k: its renewal did not finish within 1 min; it is ended, then its sign-in deleted");
  // Its renewal, released too late, writes nothing either.
  renewal.finish();
  await Bun.sleep(10);
  expect(existsSync(folder)).toBe(false);
});

test("a renewal starting after the removal (while the deletion waits for the one under way) is held: it renews nothing, and the deletion goes on", async () => {
  const r = await rig();
  const folder = signedIn(r.root, "k");
  const first = r.renewing("k");
  await Bun.sleep(10);
  const { done } = await r.remove();
  // The keeper tries again meanwhile: queued on the lock behind the first, before the deletion.
  const late = r.renewing("k");
  late.finish();
  first.finish();
  await done;
  await late.over;
  expect([first.wrote(), late.wrote(), existsSync(folder)]).toEqual([true, false, false]);
});

test("each removal has its own identity: removed, added back, removed again while the first still waits; the first neither deletes for the second nor retires its record", async () => {
  const r = await rig({ ids: ["first", "second"], failing: false });
  const folder = signedIn(r.root, "k");
  const renewal = r.renewing("k");
  await Bun.sleep(10);
  const first = await r.remove();
  // Added back (a pasted key keeps the removal pending), then removed again: a second removal, its own record.
  await r.config.addKey("k", { provider: "anthropic", value: "sk-ant-api03-pasted-key-of-the-test" });
  const second = await r.remove();
  expect(JSON.parse(record(r)!)).toMatchObject({ id: "second" });
  renewal.finish();
  await first.done;
  await second.done;
  // Deleted once (by the removal whose record it was), the record gone with it.
  expect([existsSync(folder), r.claude.forgotten, record(r)]).toEqual([false, ["k"], undefined]);
});

test("an older removal never clears a later one's record, nor deletes for it: the later one's deletion failing (once) keeps its record for the next start", async () => {
  const r = await rig({ ids: ["first", "second"], failOnce: true });
  const folder = signedIn(r.root, "k");
  const renewal = r.renewing("k");
  await Bun.sleep(10);
  const first = await r.remove();
  await r.config.addKey("k", { provider: "anthropic", value: "sk-ant-api03-pasted-key-of-the-test" });
  const second = await r.remove();
  renewal.finish();
  await Promise.all([first.done, second.done]);
  // The first removal's task found the record no longer its own: it did nothing. The second's deletion failed (the
  // source's first try): its record stays, the folder with it, for the next start.
  expect(r.claude.forgotten).toEqual(["k"]);
  expect(JSON.parse(record(r)!)).toMatchObject({ id: "second" });
  expect(existsSync(folder)).toBe(true);
  expect(r.lines).toContain("key k: its sign-in in claude-signin could not be deleted (error); tried again at the next start");
  expect(r.lines.join("\n")).not.toContain("sk-ant");
  // The next start finishes it.
  r.deletions.resume();
  await r.deletions.settled(Date.now() + 5000);
  expect([existsSync(folder), record(r)]).toEqual([false, undefined]);
});

test("Claude's ordering: a new sign-in's save under the source's lock, then its key added to household.yaml, racing the deletion: the save calls the deletion off, the new tokens stay", async () => {
  const r = await rig();
  const folder = signedIn(r.root, "k");
  const renewal = r.renewing("k");
  await Bun.sleep(10);
  const { done } = await r.remove();
  // The new sign-in's save queues on the lock behind the renewal; its key is written after the lock, as Claude's finish does.
  const keys = configKeys(r.config, (name) => r.deletions.cancel(claudeSignin.id, name));
  const saved = r.claude.state.lock("k", async () => {
    r.deletions.cancel(claudeSignin.id, "k"); // the source's `claimed`
    signedIn(r.root, "k", "fresh");
  }).then(() => keys.add("k", { provider: "anthropic", value: SIGNIN, note: "Claude sign-in" }));
  renewal.finish();
  await Promise.all([done, saved]);
  expect([tokensIn(folder), r.claude.forgotten, record(r)]).toEqual(["fresh", [], undefined]);
  expect((await r.config.load()).keys.map(({ name }) => name)).toEqual(["k"]);
});

test("a key back as a sign-in of the source when the deletion runs keeps its data; back as a pasted key, the old sign-in's data still goes", async () => {
  const asSignin = await rig();
  const kept = signedIn(asSignin.root, "k");
  const renewal = asSignin.renewing("k");
  await Bun.sleep(10);
  const first = await asSignin.remove();
  // Written by hand (no source's save): back as a sign-in of this source.
  await asSignin.config.addKey("k", { provider: "anthropic", value: SIGNIN });
  renewal.finish();
  await first.done;
  expect([existsSync(kept), asSignin.claude.forgotten, record(asSignin)]).toEqual([true, [], undefined]);
  expect(asSignin.lines).toContain("key k: signed in again before its old sign-in was deleted; the new one is kept");

  const asPasted = await rig();
  const old = signedIn(asPasted.root, "k");
  const again = asPasted.renewing("k");
  await Bun.sleep(10);
  const second = await asPasted.remove();
  await asPasted.config.addKey("k", { provider: "anthropic", value: "sk-ant-api03-pasted-key-of-the-test" });
  again.finish();
  await second.done;
  expect([existsSync(old), record(asPasted)]).toEqual([false, undefined]);
});

test("a source that is off: core deletes the key's folder itself, never asking the source; one that can't delete keeps its record", async () => {
  const r = await rig({ on: () => false });
  const folder = signedIn(r.root, "k");
  await (await r.remove()).done;
  expect([existsSync(folder), r.claude.forgotten]).toEqual([false, []]);

  const nothing = await rig();
  const lines: string[] = [];
  const unable = new KeyDeletions({ records: nothing.store, sources: () => [{ id: claudeSignin.id, names: () => false, on: () => true }], renewing: () => false, quiet: async () => {}, keys: async () => (await nothing.config.load()).keys, log: { info: () => {}, warn: (text) => lines.push(text) } });
  await (await unable.remove("k", (options) => nothing.config.removeKey("k", options))).done;
  expect(record(nothing)).toBeDefined();
  expect(lines).toEqual(["key k: its sign-in in claude-signin can't be deleted while it is on; tried again at the next start"]);
});

test("removed with no renewal under way: deleted at once, its record gone", async () => {
  const r = await rig();
  const folder = signedIn(r.root, "k");
  const { renewing, done } = await r.remove();
  expect(renewing).toBe(false);
  await done;
  expect([existsSync(folder), record(r)]).toEqual([false, undefined]);
});

test("the stop waits for deletions under way until its deadline, never past it; one left keeps its record", async () => {
  const r = await rig();
  signedIn(r.root, "k");
  const renewal = r.renewing("k");
  await Bun.sleep(10);
  void (await r.remove());
  const started = Date.now();
  await r.deletions.settled(Date.now() + 200);
  expect(Date.now() - started).toBeLessThan(1000);
  expect(record(r)).toBeDefined();
  renewal.finish();
  await r.deletions.settled(Date.now() + 5000);
  expect(record(r)).toBeUndefined();
});

test("wired to SourceValues as the daemon does: the deletion waits for the key's renewal a source said is under way, whichever generation said it", async () => {
  const key = { name: "k", provider: "openai" as const, value: "codex-chatgpt:account" };
  const use = keyUse(codexAppServer, key.provider, key.value);
  if ("problem" in use) throw new Error(use.problem);
  const outs: SourceOut[] = [];
  const values = new SourceValues({ directory: tempDir(), sources: () => [], mark: () => {}, log: { info: () => {}, warn: () => {} }, keySources: [{ id: "codex-chatgpt", keep: (_generation, _refs, out) => { outs.push(out); }, stop: () => {} }] });
  (await stageSignins(values, [{ house: "work", pet: "sibling", agent: codexAppServer, key: "k", keyUse: use, model: "gpt-6.1-terra" }], [key])).commit();
  const r = await rig();
  const folder = signedIn(r.root, "k");
  const deletions = new KeyDeletions({ records: r.store, sources: () => [r.claude.source], renewing: (name) => values.renewalUnderway(name), quiet: (name, signal) => values.keyQuiet(name, signal), keys: async () => (await r.config.load()).keys, log: { info: () => {}, warn: () => {} } });
  let finish!: () => void;
  outs[0]!.renewing({ target: "key", key: "k", account: "account" }, new Promise<void>((resolve) => { finish = resolve; }));
  const { renewing, done } = await deletions.remove("k", (options) => r.config.removeKey("k", options));
  expect(renewing).toBe(true);
  await Bun.sleep(30);
  expect(existsSync(folder)).toBe(true);
  finish();
  await done;
  expect(existsSync(folder)).toBe(false);
  values.stop();
});
