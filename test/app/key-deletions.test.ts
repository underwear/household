import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deletionRecord, KeyDeletions, type DeletionSource } from "../../src/app/key-deletions";
import { knownChannelKinds } from "../../src/app/kinds";
import { SourceValues } from "../../src/app/source-values";
import { claudeSignin, ClaudeSignins, SigninState, SigninStore, startClaudeRefresh } from "../../src/agent-adapters/claude-code-tmux/credential-source";
import { credentialsFile } from "../../src/agent-adapters/claude-code-tmux/signin";
import { UtilityVms } from "../../src/app/utility-vms";
import { QueueJobs } from "../../src/app/queue-jobs";
import { keyUse } from "../../src/core/agent";
import type { SourceOut } from "../../src/core/plugin";
import { ConfigStore } from "../../src/infra/config-store";
import { removeKeyFolder } from "../../src/infra/key-folders";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { codexAppServer } from "../plugins/codex-kit";
import { tempDir, waitFor } from "../helpers";
import { stageSignins } from "./signin-values";

/*
 * A removed key's sign-in, deleted after any renewal of it (p6-design.md §4.11, M8), with a real config store: the
 * intent recorded under the config's lock before the file is written (a record that can't be written refuses the
 * removal); the name refused while its record exists (a key added, a sign-in's start and save); the renewal held,
 * waited for at most the cap, then ended (waiting for a VM's place too); the deletion always done under the source's
 * own lock, its record retired by its own task once it succeeded, a failure tried again.
 */

const SIGNIN = "claude-signin:org-1";

/** A Claude-like source: one folder per key, one job per key at a time (`SigninState`), its renewals held as Claude's. */
function claudeLike(root: string, options: { on?: () => boolean; failing?: boolean; failOnce?: boolean } = {}) {
  const state = new SigninState();
  const forgotten: string[] = [];
  const source: DeletionSource = {
    id: claudeSignin.id,
    on: options.on ?? (() => true),
    hold: (key) => state.hold(key),
    forget: (key) => state.lock(key, async () => {
      forgotten.push(key);
      if (options.failing || (options.failOnce && forgotten.length === 1)) throw new Error(`could not remove /secret/store/${key}: token sk-ant-oat01-leak`);
      await removeKeyFolder(root, key);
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


async function rig(options: { on?: () => boolean; capMs?: number; failing?: boolean; failOnce?: boolean; records?: (store: SqliteStore) => SqliteStore; ids?: string[]; retryMs?: { base: number; max: number } } = {}) {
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
    ...(options.retryMs ? { retryMs: options.retryMs } : {}),
  });
  // The name refused while its record exists, to every key added (as the daemon guards its config).
  config.guardKeys((name) => deletions.refusal(name));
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
      const done = claude.state.running(key, () => { isClosed = true; closed(); });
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





test("a source that is off: core deletes the key's folder itself, never asking the source; one that can't delete keeps its record", async () => {
  const r = await rig({ on: () => false });
  const folder = signedIn(r.root, "k");
  await (await r.remove()).done;
  expect([existsSync(folder), r.claude.forgotten]).toEqual([false, []]);

  const nothing = await rig();
  const lines: string[] = [];
  const unable = new KeyDeletions({ records: nothing.store, sources: () => [{ id: claudeSignin.id, on: () => true }], renewing: () => false, quiet: async () => {}, keys: async () => (await nothing.config.load()).keys, log: { info: () => {}, warn: (text) => lines.push(text) } });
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

test("while a removed key's sign-in is being deleted its name is refused, in plain words: a key added (a paste, a source's save) and the sources' sign-ins; once deleted, it can be used again", async () => {
  const r = await rig();
  signedIn(r.root, "k");
  const renewal = r.renewing("k");
  await Bun.sleep(10);
  const { done } = await r.remove();
  expect(r.deletions.refusal("k")).toBe("key 'k' is still being removed: try again in a moment, or use another name");
  await expect(r.config.addKey("k", { provider: "anthropic", value: "sk-ant-api03-pasted-key-of-the-test" })).rejects.toThrow("key 'k' is still being removed: try again in a moment, or use another name");
  await expect(r.config.addKey("k", { provider: "anthropic", value: SIGNIN })).rejects.toThrow("still being removed");
  expect(r.deletions.refusal("other")).toBeUndefined();
  renewal.finish();
  await done;
  expect(r.deletions.refusal("k")).toBeUndefined();
  await r.config.addKey("k", { provider: "anthropic", value: "sk-ant-api03-pasted-key-of-the-test" });
  expect((await r.config.load()).keys.map(({ name }) => name)).toEqual(["k"]);
});

test("a record is retired only by its own removal's task: one no longer its own (another removal's) stays", async () => {
  const r = await rig({ ids: ["first"] });
  const folder = signedIn(r.root, "k");
  const renewal = r.renewing("k");
  await Bun.sleep(10);
  const { done } = await r.remove();
  // Another removal's record of that name now (a later one, after a start's replay, say).
  r.store.set(deletionRecord(claudeSignin.id, "k"), JSON.stringify({ id: "later", at: 2 }));
  renewal.finish();
  await done;
  expect(JSON.parse(record(r)!)).toMatchObject({ id: "later" });
  expect([existsSync(folder), r.claude.forgotten]).toEqual([true, []]);
});

test("a deletion that fails is tried again in the run, the waits doubling, its record kept until it succeeds; one that keeps failing stops at Household's stop, its record left for the next start", async () => {
  const once = await rig({ failOnce: true, retryMs: { base: 50, max: 200 } });
  const folder = signedIn(once.root, "k");
  await (await once.remove()).done;
  expect([existsSync(folder), once.claude.forgotten, record(once)]).toEqual([false, ["k", "k"], undefined]);
  expect(once.lines).toContain("key k: its sign-in in claude-signin could not be deleted (error); tried again");
  expect(once.lines.join("\n")).not.toContain("sk-ant");

  const always = await rig({ failing: true, retryMs: { base: 30, max: 60 } });
  signedIn(always.root, "k");
  const { done } = await always.remove();
  await Bun.sleep(200);
  expect(always.claude.forgotten.length).toBeGreaterThan(2);
  always.deletions.stop();
  await done;
  expect(record(always)).toBeDefined();
  expect(always.deletions.refusal("k")).toBeDefined();
});

test("removed while its Claude sign-in is being saved: the save's key is refused (the name is being removed), its data never left behind; the key absent, the deletion done", async () => {
  const r = await rig();
  // A fresh sign-in of "k" finishing: its key edit (under the key's lock, after its data) waits on the config a moment.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const store = new SigninStore(r.root);
  const signins = new ClaudeSignins({
    store, state: r.claude.state,
    launch: async () => ({
      exec: async (command) => {
        const words = command.join(" ");
        if (words.startsWith("tmux capture-pane")) return { ok: true, output: "visit: https://claude.com/cai/oauth/authorize?code=true&state=x" };
        if (words.startsWith("tmux send-keys")) return { ok: true, output: "" };
        if (command[0] === "cat") return { ok: true, output: credentialsFile({ accessToken: "sk-ant-oat01-fresh", refreshToken: "sk-ant-ort01-fresh", expiresAt: Date.now() + 8 * 3_600_000, refreshTokenExpiresAt: Date.now() + 20 * 24 * 3_600_000, scopes: ["user:inference"] }) };
        if (words.includes("claude auth status")) return { ok: true, output: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "me@example.com", orgId: "org-1", orgName: "Home", subscriptionType: "max" }) };
        return { ok: false, output: "" };
      },
      close: async () => {},
    }),
    removing: (name) => r.deletions.refusal(name),
    saveKey: async (name, value) => {
      await gate;
      if (await r.config.load().then((household) => household.keys.some((key) => key.name === name))) await r.config.updateKey(name, { provider: "anthropic", value });
      else try { await r.config.addKey(name, { provider: "anthropic", value }); } catch (error) { await store.remove(name); throw error; }
    },
  });
  const started = await signins.start("k");
  const finishing = signins.finish(started.id, "Abcdefgh1234#Ijklmnop5678");
  // Its data is saved, its key not yet: the owner removes "k" now.
  await waitFor(() => store.infoNow("k") !== undefined, 5000);
  const { done } = await r.remove();
  // A sign-in of that name started now is refused before anything boots.
  await expect(signins.start("k")).rejects.toThrow("key 'k' is still being removed");
  release();
  await expect(finishing).rejects.toThrow("key 'k' is still being removed");
  await done;
  expect((await r.config.load()).keys.map(({ name }) => name)).toEqual([]);
  expect([store.infoNow("k"), record(r)]).toEqual([undefined, undefined]);
});

test("a renewal waiting for a sign-in VM's place (both taken) is ended at the cap: the deletion is done within its bound, the places still taken", async () => {
  const dir = tempDir();
  const root = join(dir, "claude-auth");
  const store = new SigninStore(root);
  await store.save("k", { accessToken: "sk-ant-oat01-old", refreshToken: "sk-ant-ort01-old", expiresAt: Date.now() + 30 * 60_000, refreshTokenExpiresAt: Date.now() + 20 * 24 * 3_600_000, scopes: ["user:inference"] }, { email: "me@example.com", orgId: "org-1", orgName: "Home", subscriptionType: "max" });
  const utility = new UtilityVms({
    jobs: new QueueJobs(), subjects: new Map(), network: async () => {}, image: (each) => ({ name: each.image, home: each.home }),
    boot: async () => ({ exec: async () => ({ ok: true, output: "" }) }),
    remove: async () => true,
  });
  const ask = (purpose: "signin" | "renew", signal?: AbortSignal) => utility.open({ source: claudeSignin.id, service: "Claude", utility: { image: "claude-code-tmux", home: "/home/agent", env: {} }, hosts: [], purpose, ...(signal ? { signal } : {}) });
  // Two sign-ins hold both places.
  const held = [await ask("signin"), await ask("signin")];
  const state = new SigninState();
  const renewing = new Set<string>();
  const keeper = await startClaudeRefresh({ keys: [{ name: "k", value: SIGNIN }], onToken: () => {}, committed: Promise.resolve(true), reloaded: Promise.resolve(true), renewing: (name, underway) => { if (underway) renewing.add(name); else renewing.delete(name); } }, { store, state, launch: (signal) => ask("renew", signal) });
  await waitFor(() => utility.load(claudeSignin.id).waiting === 1, 5000);
  const config = new ConfigStore(join(dir, "household.yaml"), knownChannelKinds, []);
  await config.addKey("k", { provider: "anthropic", value: SIGNIN });
  const deletions = new KeyDeletions({
    records: new SqliteStore(":memory:"),
    sources: () => [{ id: claudeSignin.id, on: () => true, hold: (key) => state.hold(key), forget: (key) => state.lock(key, () => store.remove(key)), root }],
    renewing: (key) => renewing.has(key),
    quiet: async (key, signal) => { while (renewing.has(key) && !signal.aborted) await Bun.sleep(10); },
    keys: async () => (await config.load()).keys,
    log: { info: () => {}, warn: () => {} },
    capMs: 200,
  });
  const started = Date.now();
  const { renewing: said, done } = await deletions.remove("k", (options) => config.removeKey("k", options));
  expect(said).toBe(true);
  await done;
  expect(Date.now() - started).toBeLessThan(2000);
  expect(store.infoNow("k")).toBeUndefined();
  expect(utility.load(claudeSignin.id)).toEqual({ held: 2, waiting: 0 });
  keeper.stop();
  for (const vm of held) await vm.close();
});
