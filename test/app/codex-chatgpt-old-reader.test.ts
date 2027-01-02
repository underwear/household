import { expect, test } from "bun:test";
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkSignin, type CheckedSignin } from "../../src/core/signin-facts";
import type { Origin } from "../../src/app/signin-commits";
import { sha256Hex } from "../../src/infra/plain-folder";
import { clearAttempts, codexSigninInfo, readLocalCodexAuth, refreshFile } from "../fixtures/v0261-codex/host-auth";
import { storeOf as p64StoreOf } from "../fixtures/p64-codex/auth";
import { tempDir } from "../helpers";
import { ACCOUNT, accessOf, storeText } from "../plugins/codex-chatgpt-kit";
import { CODEX_FACTS as FACTS } from "./codex-source";
import { dispatched, folderOf, reachedPoint, reconcileLives, releaseConfigLock, rig, settleContest, type Rig } from "./signin-kit";

/*
 * The release gate's old-reader fixtures for ChatGPT sign-ins (P6.9; p68-design.md §8, §7): the states this release
 * leaves at each crash point of a save, a re-sign-in and a renewal, frozen, then opened by the two readers before it —
 * v0.26.1's host reader (test/fixtures/v0261-codex) and P6.4's store parser (test/fixtures/p64-codex, the unreleased
 * v0.27) — which must never yield another account's token (they read only `<key>/auth.json`); then re-upgraded after an
 * old reader's own rotation of the store (rewritten in place): this release supersedes its candidate, undoes a stage
 * only where provably its own, and adopts the rewritten store. The provider is faked; the old readers' code is real.
 */

const MARKER = `${FACTS.marker.prefix}${ACCOUNT}`;
const DAY = 86_400_000;
const echo = { secrets: [] as string[], prefixes: [] as string[] };

/** A sign-in's checked answer for ACCOUNT (what core commits), and its token. */
function answer(account = ACCOUNT): { checked: CheckedSignin; token: string } {
  const text = storeText({ expiresAt: Date.now() + 10 * DAY, issuedAt: Date.now(), account });
  const result = checkSignin(FACTS, { files: { "auth.json": text }, account }, echo);
  if ("refused" in result) throw new Error(result.refused);
  return { checked: result, token: accessOf(text) };
}

const codexRig = (dir?: string): Rig => rig(dir, FACTS, "codex-chatgpt");

async function add(r: Rig, key: string, present: boolean, given = answer()): Promise<string> {
  const fence = r.fences.take(key, "attempt", { source: FACTS.id });
  if ("refused" in fence) throw new Error(fence.refused);
  const origin: Origin = present ? { present: true, marker: MARKER } : { present: false };
  r.fences.move(fence, present ? "resetting" : "saving");
  try {
    await r.saves.run(async (op) => {
      if (present) await r.commits.reset(op, r.def, key, fence, origin as Extract<Origin, { present: true }>);
      await r.commits.commit(op, r.def, key, given.checked, fence, origin);
    });
  } finally { r.fences.release(fence); }
  return given.token;
}

/** What each old reader yields for key `key` (only when household.yaml has it, as their keepers read): a token, or none. */
async function oldReaders(r: Rig, key: string): Promise<{ v0261?: string; p64?: string }> {
  if (!(await r.config.load()).keys.some((each) => each.name === key && each.value === MARKER)) return {};
  const v0261 = await readLocalCodexAuth(ACCOUNT, { home: join(r.root, key) }).then((auth) => auth.accessToken, () => undefined);
  let text: string | undefined;
  try { text = readFileSync(join(r.root, key, "auth.json"), "utf8"); } catch { text = undefined; }
  const p64 = p64StoreOf(text, ACCOUNT)?.accessToken;
  return { ...(v0261 === undefined ? {} : { v0261 }), ...(p64 === undefined ? {} : { p64 }) };
}

/** A state frozen at a crash point, its tokens (the old one, the new one, a foreign one), and what the old readers must yield. */
interface Frozen { name: string; dir: string; old?: string; fresh?: string; foreign?: string; serves: "old" | "fresh" | "none" }

async function frozenStates(): Promise<Frozen[]> {
  const states: Frozen[] = [];
  // A new key's save killed at each point of C1–C3 (absent name): before the config's add, and after it (the key there,
  // its store not installed yet; installed, its journal left).
  for (const point of ["stage:auth.json", "stage:manifest", "config", "install:auth.json", "install:manifest"]) {
    const r = codexRig();
    const given = answer();
    r.seams.push({ at: point, how: "kill" });
    void add(r, "k", false, given).catch(() => {});
    await reachedPoint(r, point);
    releaseConfigLock(r.dir);
    states.push({ name: `new key, killed at ${point}`, dir: r.dir, fresh: given.token, serves: point === "install:manifest" ? "fresh" : "none" });
  }
  // A re-sign-in (reset, then add) killed at each point, its disposal folder among them.
  for (const point of ["reset:dispose", "reset:remove", "stage:manifest", "install:auth.json", "install:manifest"]) {
    const r = codexRig();
    const old = await add(r, "k", false);
    const given = answer();
    r.seams.push({ at: point, how: "kill" });
    void add(r, "k", true, given).catch(() => {});
    await reachedPoint(r, point);
    releaseConfigLock(r.dir);
    states.push({ name: `re-sign-in, killed at ${point}`, dir: r.dir, old, fresh: given.token, serves: point === "reset:dispose" ? "old" : point === "install:manifest" ? "fresh" : "none" });
  }
  // A renewal: its candidate pending, its candidate rejected (another account's), a promotion killed half way.
  for (const how of ["pending", "foreign", "promote:descriptor"] as const) {
    const r = codexRig();
    const old = await add(r, "k", false);
    await reconcileLives(r);
    const life = r.lives.of(FACTS.id, "k")!;
    const lease = dispatched(r, "k", life.id);
    const text = storeText({ expiresAt: Date.now() + 10 * DAY, issuedAt: Date.now(), account: how === "foreign" ? "account-2" : ACCOUNT });
    await r.keys.writeCandidate(FACTS.id, "k", life.id, text, lease);
    if (how === "foreign") await r.keys.reject(FACTS.id, "k", life.id, sha256Hex(text), lease);
    if (how === "promote:descriptor") {
      r.seams.push({ at: how, how: "kill" });
      void r.keys.promote(FACTS.id, "k", life.id, sha256Hex(text), { account: ACCOUNT }, lease).catch(() => {});
      await reachedPoint(r, how);
    }
    states.push({ name: `renewal, ${how}`, dir: r.dir, old, ...(how === "foreign" ? { foreign: accessOf(text) } : { fresh: accessOf(text) }), serves: how === "promote:descriptor" ? "fresh" : "old" });
  }
  // A signed-out key (a re-sign-in's reset done, its add never came): the key, no store.
  {
    const r = codexRig();
    await add(r, "k", false);
    const fence = r.fences.take("k", "attempt", { source: FACTS.id });
    if ("refused" in fence) throw new Error(fence.refused);
    r.fences.move(fence, "resetting");
    await r.saves.run((op) => r.commits.reset(op, r.def, "k", fence, { present: true, marker: MARKER }));
    r.fences.release(fence);
    states.push({ name: "signed out (reset, no add)", dir: r.dir, serves: "none" });
  }
  return states;
}

/** A copy of a frozen state (each old reader's action on its own). */
function copyOf(state: Frozen): string {
  const dir = tempDir();
  for (const entry of readdirSync(state.dir)) cpSync(join(state.dir, entry), join(dir, entry), { recursive: true });
  return dir;
}

test("every frozen state opened by v0.26.1's and P6.4's readers: never another account's token (only the old one, this save's, or none)", async () => {
  const states = await frozenStates();
  expect(states.some((state) => state.name.includes("reset:remove"))).toBe(true);
  for (const state of states) {
    const r = codexRig(copyOf(state));
    const served = await oldReaders(r, "k");
    for (const reader of ["v0261", "p64"] as const) {
      expect({ state: state.name, reader, foreign: served[reader] !== undefined && served[reader] === state.foreign }).toEqual({ state: state.name, reader, foreign: false });
      const want = state.serves === "old" ? state.old : state.serves === "fresh" ? state.fresh : undefined;
      expect({ state: state.name, reader, served: served[reader] }).toEqual({ state: state.name, reader, served: want });
    }
    // v0.26.1's own key list reads auth.json alone: never a candidate's or a stage's.
    const info = codexSigninInfo(r.root, "k");
    if (info) expect(state.serves).not.toBe("none");
  }
}, 60_000);

/** v0.26.1's own refresh of key `key`'s store (its host refresher, the host Codex faked): the rotated store, written through its link. */
async function v0261Rotate(r: Rig, key: string): Promise<string> {
  // Issued after the downgrade: a minute after the frozen state's own tokens (claims have seconds, the states are set up within one).
  const rotated = storeText({ expiresAt: Date.now() + 10 * DAY, issuedAt: Date.now() + 60_000, lastRefreshAt: Date.now(), refresh: "refresh-v0261" });
  await clearAttempts(r.root);
  await refreshFile(join(r.root, key, "auth.json"), async (home) => { writeFileSync(join(home, "auth.json"), rotated); });
  return rotated;
}

/** P6.4's own renewal write (its writeKeyFile: a temporary file renamed over the store). */
function p64Rotate(r: Rig, key: string): string {
  // Issued after the downgrade: a minute after the frozen state's own tokens (claims have seconds, the states are set up within one).
  const rotated = storeText({ expiresAt: Date.now() + 10 * DAY, issuedAt: Date.now() + 60_000, lastRefreshAt: Date.now(), refresh: "refresh-p64" });
  const temporary = join(r.root, key, ".auth.json.tmp-p64");
  writeFileSync(temporary, rotated, { mode: 0o600 });
  renameSync(temporary, join(r.root, key, "auth.json"));
  return rotated;
}

test("re-upgrade after an old reader rotated a frozen state's store in place: its rotation, the newer issuance, is adopted and served; a candidate of this release's beside it is kept aside (never deleted, round 1); a stage undone by what is provably ours", async () => {
  let renewed = 0, contested = 0;
  for (const state of await frozenStates()) {
    if (state.serves === "none") continue; // signed out there: the old reader renews nothing
    for (const who of ["v0261", "p64"] as const) {
      const dir = copyOf(state);
      const before = codexRig(dir);
      const rotated = who === "v0261" ? await v0261Rotate(before, "k") : p64Rotate(before, "k");
      renewed++;
      const next = codexRig(dir);
      await next.commits.recover(next.def);
      await reconcileLives(next);
      // A contested candidate: ChatGPT's keeper uses the copy issued later (the old reader's, just now).
      const decided = await settleContest(next, "k", "issuance");
      if (decided) contested++;
      const life = next.lives.of(FACTS.id, "k");
      expect({ state: state.name, who, live: life?.state, withheld: life?.withheld }).toEqual({ state: state.name, who, live: "live", withheld: undefined });
      expect({ state: state.name, who, canonical: folderOf(next.root, "k")["auth.json"] }).toEqual({ state: state.name, who, canonical: rotated });
      const left = Object.keys(folderOf(next.root, "k")).filter((name) => name.startsWith(".household-")).sort();
      expect({ state: state.name, who, left }).toEqual({ state: state.name, who, left: decided ? [".household-reserve/auth.json", ".household-reserve/reserve.json"] : [] });
      // And the store adopted is what the old reader reads back after a downgrade.
      expect(await readLocalCodexAuth(ACCOUNT, { home: join(next.root, "k") }).then((auth) => auth.accessToken)).toBe(accessOf(rotated));
    }
  }
  expect(renewed).toBe(12);
  expect(contested).toBeGreaterThan(0);
}, 60_000);

test("a re-sign-in's disposal folder left at the root is removed by this release's start, never read as a key", async () => {
  const state = (await frozenStates()).find((each) => each.name === "re-sign-in, killed at reset:remove")!;
  const dir = copyOf(state);
  const r = codexRig(dir);
  expect(readdirSync(r.root).some((name) => name.startsWith(".household-disposal-"))).toBe(true);
  expect(await oldReaders(r, "k")).toEqual({});
  await r.commits.recover(r.def);
  expect(readdirSync(r.root).some((name) => name.startsWith(".household-disposal-"))).toBe(false);
  expect(existsSync(join(r.root, "k", "auth.json"))).toBe(false);
}, 30_000);

test("H4 (GPT partial legacy rewrite): v0.26.1's refresher cut after writing a brace through its link leaves no sign-in; re-upgrade keeps the waiting candidate beside it and withholds the key for repair", async () => {
  const { mkdirSync } = await import("node:fs");
  const r = rig(undefined, FACTS, FACTS.id);
  const dir = join(r.root, "k");
  const live = join(dir, "auth.json");
  mkdirSync(dir, { recursive: true });
  writeFileSync(live, storeText({ expiresAt: Date.now() - 1e5 }), { mode: 0o600 });
  await r.config.addKey("k", { provider: FACTS.provider, value: `${FACTS.marker.prefix}${ACCOUNT}` });
  await reconcileLives(r);
  const life = r.lives.of(FACTS.id, "k")!.id;
  const lease = dispatched(r, "k", life);
  const rotated = storeText({ expiresAt: Date.now() + 9e8, refresh: "new-fake" });
  await r.keys.writeCandidate(FACTS.id, "k", life, rotated, lease);
  lease.end();
  const candidate = join(dir, ".household-candidate", "auth.json");
  await refreshFile(live, async (home) => { writeFileSync(join(home, "auth.json"), "{"); throw new Error("cut"); }).catch(() => {});
  const next = rig(r.dir, FACTS, FACTS.id);
  await next.commits.recover(next.def);
  await reconcileLives(next);
  expect(existsSync(candidate) && readFileSync(candidate, "utf8") === rotated).toBe(true);
  expect(next.lives.of(FACTS.id, "k")?.withheld).toBe("incomplete");
});

test("round 2 M-A: an older release's re-login of a key to another ChatGPT account (household.yaml's marker changed with it) supersedes this release's waiting candidate: the new store adopted, nothing withheld", async () => {
  const { mkdirSync } = await import("node:fs");
  const r = rig(undefined, FACTS, FACTS.id);
  const dir = join(r.root, "k");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "auth.json"), storeText({ expiresAt: Date.now() - 1e5 }), { mode: 0o600 });
  await r.config.addKey("k", { provider: FACTS.provider, value: `${FACTS.marker.prefix}${ACCOUNT}` });
  await reconcileLives(r);
  const life = r.lives.of(FACTS.id, "k")!.id;
  const lease = dispatched(r, "k", life);
  await r.keys.writeCandidate(FACTS.id, "k", life, storeText({ expiresAt: Date.now() + 9e8, refresh: "new-fake" }), lease);
  lease.end();
  // The older release signs the key in again, to another account: its store and its marker both change.
  const other = storeText({ expiresAt: Date.now() + 9e8, account: "account-2", refresh: "other-fake" });
  writeFileSync(join(dir, "auth.json"), other);
  await r.config.updateKey("k", { provider: FACTS.provider, value: `${FACTS.marker.prefix}account-2` });
  const next = rig(r.dir, FACTS, FACTS.id);
  await next.commits.recover(next.def);
  await reconcileLives(next);
  expect(existsSync(join(dir, ".household-candidate"))).toBe(false);
  expect(readFileSync(join(dir, "auth.json"), "utf8")).toBe(other);
  const now = next.lives.of(FACTS.id, "k")!;
  expect([now.marker, now.withheld]).toEqual([`${FACTS.marker.prefix}account-2`, undefined]);
});
