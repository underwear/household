import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deletionRecord, KeyDeletions, type DeletionSource } from "../../src/app/key-deletions";
import { knownChannelKinds } from "../../src/app/kinds";
import { claudeSignin, ClaudeSignins, SigninState, SigninStore, startClaudeRefresh } from "../../src/agent-adapters/claude-code-tmux/credential-source";
import { codexSubscription } from "../../src/agent-adapters/codex-app-server/credential-source";
import { credentialsFile } from "../../src/agent-adapters/claude-code-tmux/signin";
import { UtilityVms } from "../../src/app/utility-vms";
import { QueueJobs } from "../../src/app/queue-jobs";
import { namesSource } from "../../src/core/credential-source";
import { ConfigStore } from "../../src/infra/config-store";
import { removeKeyFolder } from "../../src/infra/key-folders";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir, waitFor } from "../helpers";

/*
 * A removed key's sign-in, deleted with it (p6-design.md §4.11, M8), with a real config store: a sign-in's record
 * written under the config's lock before the file is (none for a pasted key; one that can't be written refuses the
 * removal); the name refused while its record exists; any renewal cut at once; each source's deletion on its own under
 * its own lock, its record retired by its own task once it succeeded; a start's recovery decided from household.yaml.
 */

const SIGNIN = "claude-signin:org-1";

/** A Claude-like source: one folder per key, one job per key at a time (`SigninState`), its renewals held as Claude's. */
function claudeLike(root: string, options: { on?: () => boolean; failing?: boolean; failOnce?: boolean; id?: string; gate?: Promise<void> } = {}) {
  const state = new SigninState();
  const forgotten: string[] = [];
  const source: DeletionSource = {
    id: options.id ?? claudeSignin.id,
    names: (key) => namesSource(options.id === codexSubscription.id ? codexSubscription : claudeSignin, key),
    on: options.on ?? (() => true),
    hold: (key) => state.hold(key),
    forget: (key) => state.lock(key, async () => {
      await options.gate;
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

async function rig(options: { on?: () => boolean; failing?: boolean; failOnce?: boolean; records?: (store: SqliteStore) => SqliteStore; ids?: string[]; retryMs?: { base: number; max: number }; gate?: Promise<void>; unreadableKeys?: () => boolean } = {}) {
  const dir = tempDir();
  const root = join(dir, "claude-auth");
  const config = new ConfigStore(join(dir, "household.yaml"), knownChannelKinds, []);
  await config.addKey("k", { provider: "anthropic", value: SIGNIN });
  const store = new SqliteStore(":memory:");
  const records = options.records ? options.records(store) : store;
  const claude = claudeLike(root, { ...(options.on ? { on: options.on } : {}), ...(options.failing ? { failing: true } : {}), ...(options.failOnce ? { failOnce: true } : {}), ...(options.gate ? { gate: options.gate } : {}) });
  const lines: string[] = [];
  const ids = [...(options.ids ?? [])];
  const deletions = new KeyDeletions({
    records, sources: () => [claude.source],
    keys: async () => { if (options.unreadableKeys?.()) throw new Error("household.yaml can't be read"); return config.conclusiveKeys(); },
    log: { info: (text) => lines.push(text), warn: (text) => lines.push(text) },
    ...(ids.length ? { newId: () => ids.shift()! } : {}),
    retryMs: options.retryMs ?? { base: 20, max: 80 },
  });
  // The name refused while its record exists, to every key added (as the daemon guards its config).
  config.guardKeys((name) => deletions.refusal(name));
  const remove = (key = "k") => deletions.remove(key, (edit) => config.removeKey(key, edit));
  return { dir, root, config, records, store, claude, deletions, lines, remove };
}

const record = (r: { store: SqliteStore }, key = "k", source: string = claudeSignin.id) => r.store.get(deletionRecord(source, key));

test("a sign-in's record is written under the config's lock before the file is (present at the write, the file still naming the key); it holds an id and a time, nothing of the key", async () => {
  const r = await rig();
  signedIn(r.root, "k");
  let seen: { record?: string; named?: boolean } = {};
  await r.deletions.remove("k", (options) => r.config.removeKey("k", { ...options, beforeWrite: (evidence) => {
    options.beforeWrite?.(evidence);
    seen = { ...(record(r) === undefined ? {} : { record: record(r)! }), named: readFileSync(join(r.dir, "household.yaml"), "utf8").includes("k:") };
  } }));
  expect(seen.named).toBe(true);
  expect(Object.keys(JSON.parse(seen.record!)).sort()).toEqual(["at", "id"]);
  expect(seen.record).not.toContain("org-1");
});

test("a pasted key's removal writes no record and never refuses its name: nothing of a sign-in to delete", async () => {
  const r = await rig();
  await r.config.addKey("pasted", { provider: "anthropic", value: "sk-ant-api03-pasted-key-of-the-test" });
  const { done } = await r.remove("pasted");
  await done;
  expect([record(r, "pasted"), r.deletions.refusal("pasted"), r.claude.forgotten]).toEqual([undefined, undefined, []]);
  await r.config.addKey("pasted", { provider: "anthropic", value: "sk-ant-api03-pasted-again-key-test" });
});

test("a crash right after household.yaml was written: the next start finds the record and deletes the sign-in", async () => {
  const r = await rig();
  const folder = signedIn(r.root, "k");
  await r.config.removeKey("k", { beforeWrite: () => { r.store.set(deletionRecord(claudeSignin.id, "k"), JSON.stringify({ id: "crashed", at: 1 })); } });
  r.deletions.resume();
  await r.deletions.settled(Date.now() + 5000);
  expect([existsSync(folder), record(r)]).toEqual([false, undefined]);
});

test("a crash before household.yaml was written (the key still there as that source's sign-in): the next start keeps the login and drops the record", async () => {
  const r = await rig();
  const folder = signedIn(r.root, "k");
  r.store.set(deletionRecord(claudeSignin.id, "k"), JSON.stringify({ id: "uncommitted", at: 1 }));
  r.deletions.resume();
  await r.deletions.settled(Date.now() + 5000);
  expect([existsSync(folder), record(r), r.claude.forgotten]).toEqual([true, undefined, []]);
});

test("a crash after household.yaml was written, then a pasted key (or another source's sign-in) of that name added while Household was not running: the next start deletes the old sign-in and keeps the new key", async () => {
  for (const value of ["sk-ant-api03-pasted-key-of-the-test", "codex-chatgpt:account-1"]) {
    const r = await rig();
    const folder = signedIn(r.root, "k");
    await r.config.removeKey("k", { beforeWrite: () => { r.store.set(deletionRecord(claudeSignin.id, "k"), JSON.stringify({ id: "crashed", at: 1 })); } });
    const offline = new ConfigStore(join(r.dir, "household.yaml"), knownChannelKinds, []);
    await offline.addKey("k", { provider: value.startsWith("codex") ? "openai" : "anthropic", value });
    r.deletions.resume();
    await r.deletions.settled(Date.now() + 5000);
    expect([existsSync(folder), record(r)]).toEqual([false, undefined]);
    expect((await r.config.load()).keys.map((each) => each.value)).toEqual([value]);
  }
});

test("a record that can't be parsed is still decided: deleted with no key of its name there, kept with the key there as that source's sign-in; said once each", async () => {
  const gone = await rig();
  const folder = signedIn(gone.root, "old");
  gone.store.set(deletionRecord(claudeSignin.id, "old"), "1700000000000");
  gone.deletions.resume();
  await gone.deletions.settled(Date.now() + 5000);
  expect([existsSync(folder), record(gone, "old")]).toEqual([false, undefined]);
  expect(gone.lines).toContain("key old: a pending deletion of its sign-in in claude-signin could not be read; it is deleted");
  const there = await rig();
  const kept = signedIn(there.root, "k");
  there.store.set(deletionRecord(claudeSignin.id, "k"), "{\"id\":");
  there.deletions.resume();
  await there.deletions.settled(Date.now() + 5000);
  expect([existsSync(kept), record(there)]).toEqual([true, undefined]);
  expect(there.lines).toContain("key k: a pending deletion of its sign-in in claude-signin could not be read; the key is there as that sign-in: kept");
});

test("a record that can't be written refuses the removal: the key stays, nothing pending", async () => {
  const r = await rig({ records: (store) => Object.assign(Object.create(store) as SqliteStore, { set: () => { throw new Error("disk full"); } }) });
  const folder = signedIn(r.root, "k");
  await expect(r.remove()).rejects.toThrow("disk full");
  expect((await r.config.load()).keys.map(({ name }) => name)).toEqual(["k"]);
  expect([record(r), existsSync(folder)]).toEqual([undefined, true]);
});

test("an edit that fails after its record was written (the key still there): the record is retired, tried again while that fails (said), and the login kept", async () => {
  let fails = 1;
  const r = await rig({ records: (store) => Object.assign(Object.create(store) as SqliteStore, { delete: (key: string) => { if (fails-- > 0) throw new Error("busy"); store.delete(key); } }) });
  const folder = signedIn(r.root, "k");
  await expect(r.deletions.remove("k", (options) => r.config.removeKey("k", { ...options, beforeWrite: (evidence) => { options.beforeWrite?.(evidence); throw new Error("the file can't be written"); } }))).rejects.toThrow("the file can't be written");
  await r.deletions.settled(Date.now() + 5000);
  expect([record(r), r.deletions.refusal("k"), existsSync(folder)]).toEqual([undefined, undefined, true]);
  expect(r.lines).toContain("key k: its pending deletion in claude-signin could not be retired; its name stays refused until it is; tried again");
});

test("while a removed key's sign-in is being deleted its name is refused, in plain words; once deleted, it can be used again; records that can't be read say it can't be checked", async () => {
  let release!: () => void;
  const r = await rig({ gate: new Promise<void>((resolve) => { release = resolve; }) });
  signedIn(r.root, "k");
  const { done } = await r.remove();
  expect(r.deletions.refusal("k")).toBe("key 'k' is still being removed: try again in a moment, or use another name");
  await expect(r.config.addKey("k", { provider: "anthropic", value: "sk-ant-api03-pasted-key-of-the-test" })).rejects.toThrow("key 'k' is still being removed");
  expect(r.deletions.refusal("other")).toBeUndefined();
  release();
  await done;
  expect(r.deletions.refusal("k")).toBeUndefined();
  await r.config.addKey("k", { provider: "anthropic", value: "sk-ant-api03-pasted-key-of-the-test" });
  const broken = await rig({ records: (store) => Object.assign(Object.create(store) as SqliteStore, { get: () => { throw new Error("locked"); } }) });
  expect(broken.deletions.refusal("anything")).toBe("whether key 'anything' is still being removed can't be checked right now: try again in a moment");
});

test("a removal during a renewal cuts it at once: the deletion is done within moments, nothing the renewal would write lands", async () => {
  const r = await rig();
  const folder = signedIn(r.root, "k");
  // A renewal under way (its exchange waits; ended through the key's hold, as Claude's is).
  let wrote = false;
  let cut = false;
  const stop = r.claude.state.running("k", () => { cut = true; });
  const started = Date.now();
  const { done } = await r.remove();
  await done;
  stop();
  if (!cut) { signedIn(r.root, "k", "rotated"); wrote = true; }
  expect(Date.now() - started).toBeLessThan(1000);
  expect([cut, wrote, existsSync(folder), record(r)]).toEqual([true, false, false, undefined]);
});

test("a deletion that fails is tried again; one that keeps failing stops at Household's stop, its record left for the next start", async () => {
  const once = await rig({ failOnce: true });
  const folder = signedIn(once.root, "k");
  await (await once.remove()).done;
  expect([existsSync(folder), once.claude.forgotten, record(once)]).toEqual([false, ["k", "k"], undefined]);
  expect(once.lines.join("\n")).not.toContain("sk-ant");
  const always = await rig({ failing: true });
  signedIn(always.root, "k");
  const { done } = await always.remove();
  await Bun.sleep(200);
  expect(always.claude.forgotten.length).toBeGreaterThan(2);
  always.deletions.stop();
  await done;
  expect(record(always)).toBeDefined();
});

test("a deletion not over is listed with why (house status, house doctor, the Keys page) until it is; a source's own words never", async () => {
  const r = await rig({ retryMs: { base: 50, max: 50 } });
  // Its store a link (not Household's to delete through): refused in core's words, tried again.
  const real = join(r.dir, "elsewhere");
  mkdirSync(real);
  symlinkSync(real, r.root);
  signedIn(r.root, "k");
  const { done } = await r.remove();
  await waitFor(() => r.deletions.deleting()[0]?.why.startsWith("could not be deleted (") === true, 2_000);
  const [stuck] = r.deletions.deleting();
  expect([r.deletions.deleting().length, stuck!.key, stuck!.source, stuck!.why.endsWith("): tried again")]).toEqual([1, "k", claudeSignin.id, true]);
  // The link gone: deleted at the next try, and no longer listed.
  rmSync(r.root);
  await done;
  expect([r.deletions.deleting(), record(r)]).toEqual([[], undefined]);
  // A source's own failure (its words may quote its store): listed in core's words only.
  const leaky = await rig({ failing: true, retryMs: { base: 50, max: 50 } });
  signedIn(leaky.root, "k");
  const removal = await leaky.remove();
  await waitFor(() => leaky.deletions.deleting()[0]?.why === "could not be deleted: tried again", 2_000);
  leaky.deletions.stop();
  await removal.done;
  expect(leaky.deletions.deleting()).toEqual([{ key: "k", source: claudeSignin.id, why: "could not be deleted: tried again" }]);
});

/** `store`, whose read of record `key` throws at the reads `failing` names (1: its first), each once. */
const flakyReads = (failing: (read: number, value: string | undefined) => boolean, key = deletionRecord(claudeSignin.id, "k")) => (store: SqliteStore) => {
  let reads = 0;
  return Object.assign(Object.create(store) as SqliteStore, {
    get: (name: string) => {
      if (name !== key) return store.get(name);
      const value = store.get(name);
      if (failing(++reads, value)) throw new Error("busy");
      return value;
    },
  });
};

test("a record retired with its sign-in kept (a start's decision) is never listed as being deleted, a read of it failing on the way or not", async () => {
  // The record's second read (the retirement's) fails once: retried, retired; the sign-in kept, nothing listed.
  const r = await rig({ records: flakyReads((read) => read === 2), retryMs: { base: 20, max: 20 } });
  const folder = signedIn(r.root, "k");
  r.store.set(deletionRecord(claudeSignin.id, "k"), JSON.stringify({ id: "uncommitted", at: 1 }));
  r.deletions.resume();
  const seen: unknown[] = [];
  for (const until = Date.now() + 1_000; record(r) !== undefined && Date.now() < until; await Bun.sleep(5)) seen.push(...r.deletions.deleting());
  await r.deletions.settled(Date.now() + 2_000);
  expect([record(r), existsSync(folder), r.claude.forgotten, seen, r.deletions.deleting()]).toEqual([undefined, true, [], [], []]);
});

test("a deletion is over once its steps confirmed it: a read failing during its retirement, or after it, never leaves it listed", async () => {
  // Its retirement's first read fails (once its folder is gone): retried, then confirmed; listed meanwhile with why.
  const during = await rig({ records: flakyReads((read) => read === 2), retryMs: { base: 50, max: 50 } });
  signedIn(during.root, "k");
  await (await during.remove()).done;
  expect([record(during), during.deletions.deleting()]).toEqual([undefined, []]);
  // Any read of the record once it is gone fails: nothing more is read to decide it, so it is not left "not deleted yet".
  const after = await rig({ records: flakyReads((read, value) => read > 2 && value === undefined), retryMs: { base: 20, max: 20 } });
  const folder = signedIn(after.root, "k");
  await (await after.remove()).done;
  expect([record(after), existsSync(folder), after.deletions.deleting()]).toEqual([undefined, false, []]);
});

test("each source's deletion goes on its own: one's retirement failing never holds back the other's folder, nor repeats its own deletion", async () => {
  const dir = tempDir();
  const config = new ConfigStore(join(dir, "household.yaml"), knownChannelKinds, []);
  const claude = claudeLike(join(dir, "claude-auth"));
  const codex = claudeLike(join(dir, "codex-auth"), { id: codexSubscription.id });
  const store = new SqliteStore(":memory:");
  let stuck = true;
  const records = Object.assign(Object.create(store) as SqliteStore, { delete: (key: string) => { if (stuck && key.startsWith(claudeSignin.id)) throw new Error("busy"); store.delete(key); } });
  for (const source of [claudeSignin.id, codexSubscription.id]) store.set(deletionRecord(source, "k"), JSON.stringify({ id: "left", at: 1 }));
  const first = signedIn(join(dir, "claude-auth"), "k");
  const second = signedIn(join(dir, "codex-auth"), "k");
  const deletions = new KeyDeletions({ records, sources: () => [claude.source, codex.source], keys: async () => (await config.load()).keys, log: { info: () => {}, warn: () => {} }, retryMs: { base: 10, max: 20 } });
  deletions.resume();
  await waitFor(() => !existsSync(second) && store.get(deletionRecord(codexSubscription.id, "k")) === undefined, 3000);
  await Bun.sleep(100);
  // The first's folder deleted once, its record still being retired.
  expect([existsSync(first), claude.forgotten, store.get(deletionRecord(claudeSignin.id, "k")) !== undefined]).toEqual([false, ["k"], true]);
  stuck = false;
  await deletions.settled(Date.now() + 3000);
  expect(store.get(deletionRecord(claudeSignin.id, "k"))).toBeUndefined();
});

test("a start whose read of the records fails once tries it again: the deletion is still done", async () => {
  let fails = 1;
  const r = await rig({ records: (store) => Object.assign(Object.create(store) as SqliteStore, { keysWithPrefix: (prefix: string) => { if (fails-- > 0) throw new Error("busy"); return store.keysWithPrefix(prefix); } }) });
  const folder = signedIn(r.root, "old");
  r.store.set(deletionRecord(claudeSignin.id, "old"), JSON.stringify({ id: "left", at: 1 }));
  r.deletions.resume();
  await waitFor(() => !existsSync(folder) && record(r, "old") === undefined, 3000);
  expect(r.lines).toContain("the pending sign-in deletions of claude-signin could not be read; tried again");
});

test("a record is retired only by its own removal's task: one no longer its own stays", async () => {
  let release!: () => void;
  const r = await rig({ ids: ["first"], gate: new Promise<void>((resolve) => { release = resolve; }) });
  const folder = signedIn(r.root, "k");
  const { done } = await r.remove();
  r.store.set(deletionRecord(claudeSignin.id, "k"), JSON.stringify({ id: "later", at: 2 }));
  release();
  await done;
  // Its deletion was decided while the record was its own; the later one's record is never retired by it.
  expect(JSON.parse(record(r)!)).toMatchObject({ id: "later" });
  expect(existsSync(folder)).toBe(false);
});

test("a source that is off: core deletes the key's folder itself, never asking the source; one that can't delete keeps its record", async () => {
  const r = await rig({ on: () => false });
  const folder = signedIn(r.root, "k");
  await (await r.remove()).done;
  expect([existsSync(folder), r.claude.forgotten]).toEqual([false, []]);
  const nothing = await rig();
  const lines: string[] = [];
  const unable = new KeyDeletions({ records: nothing.store, sources: () => [{ id: claudeSignin.id, names: (key) => namesSource(claudeSignin, key), on: () => true }], keys: async () => (await nothing.config.load()).keys, log: { info: () => {}, warn: (text) => lines.push(text) } });
  await (await unable.remove("k", (options) => nothing.config.removeKey("k", options))).done;
  expect(record(nothing)).toBeDefined();
  expect(lines).toEqual(["key k: its sign-in in claude-signin can't be deleted while it is on; tried again at the next start"]);
});

test("the stop waits for deletions under way until its deadline, never past it; one left keeps its record", async () => {
  let release!: () => void;
  const r = await rig({ gate: new Promise<void>((resolve) => { release = resolve; }) });
  signedIn(r.root, "k");
  void (await r.remove());
  const started = Date.now();
  await r.deletions.settled(Date.now() + 200);
  expect(Date.now() - started).toBeLessThan(1000);
  expect(record(r)).toBeDefined();
  release();
  await r.deletions.settled(Date.now() + 5000);
  expect(record(r)).toBeUndefined();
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

/**
 * Claude's real keeper renewing key "k" through real utility VMs (fake boots: `boot`, `remove`), and a deletion of "k":
 * the renewal under way when the removal comes, cut at once.
 */
async function renewalRig(options: { boot?: (still: () => boolean) => Promise<{ exec: () => Promise<{ ok: boolean; output: string }> }>; remove?: () => Promise<boolean>; occupy?: number }) {
  const dir = tempDir();
  const root = join(dir, "claude-auth");
  const store = new SigninStore(root);
  await store.save("k", { accessToken: "sk-ant-oat01-old", refreshToken: "sk-ant-ort01-old", expiresAt: Date.now() + 30 * 60_000, refreshTokenExpiresAt: Date.now() + 20 * 24 * 3_600_000, scopes: ["user:inference"] }, { email: "me@example.com", orgId: "org-1", orgName: "Home", subscriptionType: "max" });
  let booting = 0;
  const utility = new UtilityVms({
    jobs: new QueueJobs(), subjects: new Map(), network: async () => {}, image: (each) => ({ name: each.image, home: each.home }),
    boot: async (_image, _identity, _env, given) => { booting++; return booting <= (options.occupy ?? 0) || !options.boot ? { exec: async () => ({ ok: true, output: "" }) } : options.boot(() => given?.still?.() ?? true); },
    remove: async () => (booting <= (options.occupy ?? 0) || !options.remove ? true : options.remove()),
  });
  const ask = (purpose: "signin" | "renew", signal?: AbortSignal) => utility.open({ source: claudeSignin.id, service: "Claude", utility: { image: "claude-code-tmux", home: "/home/agent", env: {} }, hosts: [], purpose, ...(signal ? { signal } : {}) });
  const held: Awaited<ReturnType<typeof ask>>[] = [];
  for (let at = 0; at < (options.occupy ?? 0); at++) held.push(await ask("signin"));
  const state = new SigninState();
  const renewing = new Set<string>();
  const keeper = await startClaudeRefresh({ keys: [{ name: "k", value: SIGNIN }], onToken: () => {}, committed: Promise.resolve(true), reloaded: Promise.resolve(true), renewing: (name, underway) => { if (underway) renewing.add(name); else renewing.delete(name); } }, { store, state, launch: (signal) => ask("renew", signal) });
  const config = new ConfigStore(join(dir, "household.yaml"), knownChannelKinds, []);
  await config.addKey("k", { provider: "anthropic", value: SIGNIN });
  const deletions = new KeyDeletions({
    records: new SqliteStore(":memory:"),
    sources: () => [{ id: claudeSignin.id, names: (key) => namesSource(claudeSignin, key), on: () => true, hold: (key) => state.hold(key), forget: (key) => state.lock(key, () => store.remove(key)), root }],
    keys: async () => (await config.load()).keys,
    log: { info: () => {}, warn: () => {} },
  });
  const removeWithin = async (bound: number) => {
    const started = Date.now();
    const { done } = await deletions.remove("k", (edit) => config.removeKey("k", edit));
    await done;
    expect(Date.now() - started).toBeLessThan(bound);
    expect(store.infoNow("k")).toBeUndefined();
  };
  return { utility, store, renewing, keeper, held, removeWithin };
}

test("a renewal waiting for a sign-in VM's place (both taken) is cut at once: the deletion is done within moments, the places still taken", async () => {
  const r = await renewalRig({ occupy: 2 });
  await waitFor(() => r.utility.load(claudeSignin.id).waiting === 1, 5000);
  await r.removeWithin(1000);
  expect(r.utility.load(claudeSignin.id)).toEqual({ held: 2, waiting: 0 });
  r.keeper.stop();
  for (const vm of r.held) await vm.close();
});

test("a renewal whose VM's boot stalls, or whose image takes long to get, is cut at once: the deletion is done within moments, the boot left to core", async () => {
  const stalled = await renewalRig({ boot: () => new Promise(() => {}) });
  await waitFor(() => stalled.renewing.has("k"), 5000);
  await Bun.sleep(50);
  await stalled.removeWithin(1000);
  stalled.keeper.stop();
  const slow = await renewalRig({ boot: async (still) => { await Bun.sleep(3000); if (!still()) throw new Error("given up"); return { exec: async () => ({ ok: true, output: "" }) }; } });
  await waitFor(() => slow.renewing.has("k"), 5000);
  await Bun.sleep(50);
  await slow.removeWithin(1000);
  slow.keeper.stop();
}, 20_000);

test("a renewal whose VM's first removal stalls (cut mid-exchange, or closing after it) is never waited for by the deletion: done within moments, the removal left to core", async () => {
  const r = await renewalRig({ boot: async () => ({ exec: () => new Promise(() => {}) }), remove: () => new Promise(() => {}) });
  await waitFor(() => r.renewing.has("k"), 5000);
  await Bun.sleep(50);
  await r.removeWithin(1000);
  r.keeper.stop();
});


test("a renewal already closing its VM (the exchange over, its removal stalled) never holds the key's lock: the deletion is done within moments", async () => {
  let closing = false;
  const r = await renewalRig({ boot: async () => ({ exec: async () => ({ ok: true, output: "" }) }), remove: () => { closing = true; return new Promise(() => {}); } });
  await waitFor(() => closing, 5000);
  await r.removeWithin(1000);
  r.keeper.stop();
});

test("a start's records decided each on its own: one whose read keeps failing never holds back another name's deletion, in its source or another", async () => {
  const dir = tempDir();
  const config = new ConfigStore(join(dir, "household.yaml"), knownChannelKinds, []);
  const claude = claudeLike(join(dir, "claude-auth"));
  const codex = claudeLike(join(dir, "codex-auth"), { id: codexSubscription.id });
  const store = new SqliteStore(":memory:");
  let blocked = true;
  const records = Object.assign(Object.create(store) as SqliteStore, { get: (key: string) => { if (blocked && key === deletionRecord(claudeSignin.id, "first")) throw new Error("locked"); return store.get(key); } });
  store.set(deletionRecord(claudeSignin.id, "first"), JSON.stringify({ id: "a", at: 1 }));
  store.set(deletionRecord(claudeSignin.id, "next"), JSON.stringify({ id: "c", at: 1 }));
  store.set(deletionRecord(codexSubscription.id, "second"), JSON.stringify({ id: "b", at: 1 }));
  const kept = signedIn(join(dir, "claude-auth"), "first");
  const same = signedIn(join(dir, "claude-auth"), "next");
  const gone = signedIn(join(dir, "codex-auth"), "second");
  const deletions = new KeyDeletions({ records, sources: () => [claude.source, codex.source], keys: async () => (await config.load()).keys, log: { info: () => {}, warn: () => {} }, retryMs: { base: 10, max: 20 } });
  deletions.resume();
  await waitFor(() => !existsSync(gone) && !existsSync(same) && store.get(deletionRecord(codexSubscription.id, "second")) === undefined && store.get(deletionRecord(claudeSignin.id, "next")) === undefined, 3000);
  expect(existsSync(kept)).toBe(true);
  blocked = false;
  await deletions.settled(Date.now() + 3000);
  expect([existsSync(kept), store.get(deletionRecord(claudeSignin.id, "first"))]).toEqual([false, undefined]);
});

test("a start's kept login whose record can't be retired never holds back another source's deletion of that name", async () => {
  const dir = tempDir();
  const config = new ConfigStore(join(dir, "household.yaml"), knownChannelKinds, []);
  await config.addKey("k", { provider: "anthropic", value: SIGNIN });
  const claude = claudeLike(join(dir, "claude-auth"));
  const codex = claudeLike(join(dir, "codex-auth"), { id: codexSubscription.id });
  const store = new SqliteStore(":memory:");
  let stuck = true;
  const records = Object.assign(Object.create(store) as SqliteStore, { delete: (key: string) => { if (stuck && key === deletionRecord(claudeSignin.id, "k")) throw new Error("busy"); store.delete(key); } });
  for (const source of [claudeSignin.id, codexSubscription.id]) store.set(deletionRecord(source, "k"), JSON.stringify({ id: "left", at: 1 }));
  const login = signedIn(join(dir, "claude-auth"), "k");
  const old = signedIn(join(dir, "codex-auth"), "k");
  const deletions = new KeyDeletions({ records, sources: () => [claude.source, codex.source], keys: async () => (await config.load()).keys, log: { info: () => {}, warn: () => {} }, retryMs: { base: 10, max: 20 } });
  deletions.resume();
  await waitFor(() => !existsSync(old) && store.get(deletionRecord(codexSubscription.id, "k")) === undefined, 3000);
  // The live Claude sign-in kept, its record still being retired.
  expect([existsSync(login), store.get(deletionRecord(claudeSignin.id, "k")) !== undefined]).toEqual([true, true]);
  stuck = false;
  await deletions.settled(Date.now() + 3000);
  expect([existsSync(login), store.get(deletionRecord(claudeSignin.id, "k"))]).toEqual([true, undefined]);
});

test("H11 row 3: an edit that threw, then household.yaml unreadable: the removal's record is kept (never retired unread) and decided once it reads: deleted when the key is gone, kept when it is there", async () => {
  for (const written of [true, false]) {
    let unreadable = false;
    const r = await rig({ unreadableKeys: () => unreadable, retryMs: { base: 10, max: 20 } });
    const folder = signedIn(r.root, "k");
    const removal = r.deletions.remove("k", (options) => r.config.removeKey("k", {
      ...options,
      // The file written (or not), then the edit fails, and the config can't be read back for a while.
      afterWrite: written ? () => { unreadable = true; throw new Error("failed after the write"); } : undefined,
      beforeWrite: (evidence) => { options.beforeWrite?.(evidence); if (!written) { unreadable = true; throw new Error("failed before the write"); } },
    }));
    await expect(removal).rejects.toThrow(written ? "failed after the write" : "failed before the write");
    await Bun.sleep(80);
    // Not decided while unreadable: the record stays, the sign-in too.
    expect([record(r) !== undefined, existsSync(folder)]).toEqual([true, true]);
    unreadable = false;
    await r.deletions.settled(Date.now() + 5000);
    expect([record(r), existsSync(folder)]).toEqual([undefined, !written]);
  }
});

test("H11 row 3 with a successor added meanwhile: decided by the same provider-plus-prefix test as a start's (a pasted successor keeps its key and the old sign-in goes; a sign-in of the same source is left alone)", async () => {
  for (const successor of [{ provider: "anthropic", value: "sk-ant-api03-pasted-key-of-the-test", folderKept: false }, { provider: "anthropic", value: "claude-signin:org-2", folderKept: true }] as const) {
    let unreadable = false;
    const r = await rig({ unreadableKeys: () => unreadable, retryMs: { base: 10, max: 20 } });
    const folder = signedIn(r.root, "k");
    await expect(r.deletions.remove("k", (options) => r.config.removeKey("k", { ...options, afterWrite: () => { unreadable = true; throw new Error("failed after the write"); } }))).rejects.toThrow("failed after the write");
    // Added while the decision waits (as an offline edit would: no guard).
    const offline = new ConfigStore(join(r.dir, "household.yaml"), knownChannelKinds, []);
    await offline.addKey("k", { provider: successor.provider, value: successor.value });
    await Bun.sleep(40);
    unreadable = false;
    await r.deletions.settled(Date.now() + 5000);
    expect([record(r), existsSync(folder)]).toEqual([undefined, successor.folderKept]);
    expect((await r.config.load()).keys.map((each) => each.value)).toEqual([successor.value]);
  }
});

test("H1: a read of household.yaml that can't tell (its link's target unreachable, missing, blank, a folder) is never taken for 'no keys': the failed removal's record and sign-in are kept until it reads, then decided", async () => {
  const cases: [string, (yaml: string, dir: string) => () => void][] = [
    ["unreachable link target", (yaml, dir) => {
      // household.yaml a link into a folder that, for a while, can't be searched (GPT's repro).
      const real = join(dir, "real");
      mkdirSync(real);
      renameSync(yaml, join(real, "household.yaml"));
      symlinkSync(join(real, "household.yaml"), yaml);
      chmodSync(real, 0o000);
      return () => chmodSync(real, 0o700);
    }],
    ["missing", (yaml) => { renameSync(yaml, `${yaml}.away`); return () => renameSync(`${yaml}.away`, yaml); }],
    ["blank", (yaml) => { const text = readFileSync(yaml, "utf8"); writeFileSync(yaml, "  \n"); return () => writeFileSync(yaml, text); }],
    ["a folder", (yaml) => { renameSync(yaml, `${yaml}.away`); mkdirSync(yaml); return () => { rmSync(yaml, { recursive: true }); renameSync(`${yaml}.away`, yaml); }; }],
  ];
  for (const [what, break_] of cases) {
    const r = await rig({ retryMs: { base: 10, max: 20 } });
    const folder = signedIn(r.root, "k");
    const yaml = join(r.dir, "household.yaml");
    let fix = () => {};
    await expect(r.deletions.remove("k", (options) => r.config.removeKey("k", { ...options, beforeWrite: (evidence) => {
      options.beforeWrite?.(evidence);
      fix = break_(yaml, r.dir);
      throw new Error("failed before the write");
    } }))).rejects.toThrow("failed before the write");
    await Bun.sleep(80);
    expect([what, record(r) !== undefined, existsSync(folder)]).toEqual([what, true, true]);
    fix();
    await r.deletions.settled(Date.now() + 5000);
    // The key was never removed: kept, its record retired.
    expect([what, record(r), existsSync(folder), (await r.config.load()).keys.map((key) => key.name)]).toEqual([what, undefined, true, ["k"]]);
  }
});

test("H1: a genuine removal of the last key reads as conclusive (a file with no keys left): its sign-in is deleted", async () => {
  const r = await rig();
  const folder = signedIn(r.root, "k");
  const { done } = await r.remove();
  await done;
  expect((await r.config.conclusiveKeys()).length).toBe(0);
  expect([record(r), existsSync(folder)]).toEqual([undefined, false]);
  // And a start with the record left (as a crash would) decides the same from that file.
  signedIn(r.root, "k");
  r.store.set(deletionRecord(claudeSignin.id, "k"), JSON.stringify({ id: "crashed", at: 1 }));
  r.deletions.resume();
  await r.deletions.settled(Date.now() + 5000);
  expect([record(r), existsSync(folder)]).toEqual([undefined, false]);
});

test("m2: a refusal before the write (the key in use by a bot) writes no record and starts no wait; a failed edit after its record holds the key's renewals until it is decided", async () => {
  const refused = await rig();
  const folder = signedIn(refused.root, "k");
  await expect(refused.deletions.remove("k", (options) => refused.config.removeKey("k", { ...options, precondition: (household) => { options.precondition?.(household); return "in use by work/bot"; } }))).rejects.toThrow("in use by work/bot");
  expect([record(refused), refused.deletions.pending(), refused.lines, existsSync(folder)]).toEqual([undefined, 0, [], true]);

  let unreadable = false;
  const held = await rig({ unreadableKeys: () => unreadable, retryMs: { base: 10, max: 20 } });
  signedIn(held.root, "k");
  await expect(held.deletions.remove("k", (options) => held.config.removeKey("k", { ...options, afterWrite: () => { unreadable = true; throw new Error("failed after the write"); } }))).rejects.toThrow("failed after the write");
  await Bun.sleep(40);
  expect(held.claude.state.held("k")).toBe(true);
  unreadable = false;
  await held.deletions.settled(Date.now() + 5000);
  expect(held.claude.state.held("k")).toBe(false);
});

test("m1: a stop while a decision waits to be tried again dispatches nothing more: the record stays for the next start", async () => {
  let unreadable = false;
  const r = await rig({ unreadableKeys: () => unreadable, retryMs: { base: 60_000, max: 60_000 } });
  const folder = signedIn(r.root, "k");
  await expect(r.deletions.remove("k", (options) => r.config.removeKey("k", { ...options, afterWrite: () => { unreadable = true; throw new Error("failed after the write"); } }))).rejects.toThrow("failed after the write");
  await waitFor(() => r.lines.some((line) => line.includes("tried again")));
  unreadable = false;
  r.deletions.stop();
  await r.deletions.settled(Date.now() + 2000);
  expect([record(r) !== undefined, existsSync(folder)]).toEqual([true, true]);
});
