import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkSignin, type CheckedSignin } from "../../src/core/signin-facts";
import { LEFT_DATA_WORDS, NOT_SAVED_WORDS, RESET_REFUSED_WORDS, SAVE_UNCERTAIN_WORDS, unfinishedSaveWords, type Origin } from "../../src/app/signin-commits";
import type { Fence } from "../../src/app/signin-fences";
import { SaveCut, SigninSaves, type SaveOp } from "../../src/app/signin-saves";
import { sha256Hex } from "../../src/infra/plain-folder";
import { CODE, FIXTURE_FACTS, folderOf, pair, reachedPoint, releaseConfigLock, rig, type Rig } from "./signin-kit";

/*
 * Core's commit, reset and start-order recovery of a plugin sign-in's store (p68-design.md §3.5, §3.8, §3.9, §4 with
 * the final check's H1, H2, M1, M2), over a real household.yaml and store folder. A crash is a step that never returns
 * (nothing after it runs: a process's death), then a fresh set of pieces (a new process) recovers; an exception is a
 * throw at that step, with the operation's own cleanup running. Recovery is killed and rerun too.
 */

const MARKER = (account: string) => `${FIXTURE_FACTS.marker.prefix}${account}`;
const checked = (account: string, token?: string): CheckedSignin => {
  const result = checkSignin(FIXTURE_FACTS, { files: pair(account, token), account }, { code: CODE, secrets: [], prefixes: [] });
  if ("refused" in result) throw new Error(result.refused);
  return result;
};
const fenceOf = (r: Rig, key: string): Fence => {
  const fence = r.fences.take(key, "attempt", { source: FIXTURE_FACTS.id });
  if ("refused" in fence) throw new Error(fence.refused);
  return fence;
};

/** A key added through a commit (the absent-name path), as a sign-in saves it. */
async function added(r: Rig, key: string, account: string, token?: string): Promise<void> {
  const fence = fenceOf(r, key);
  r.fences.move(fence, "saving");
  try { await r.saves.run((op) => r.commits.commit(op, r.def, key, checked(account, token), fence, { present: false })); } finally { r.fences.release(fence); }
}

/** A re-sign-in (reset, then add into the signed-out key), as a sign-in of a present key saves it. */
async function signedInAgain(r: Rig, key: string, account: string, token?: string): Promise<void> {
  const fence = fenceOf(r, key);
  const origin: Origin = { present: true, marker: MARKER(account) };
  r.fences.move(fence, "resetting");
  try {
    await r.saves.run(async (op) => {
      await r.commits.reset(op, r.def, key, fence, origin);
      await r.commits.commit(op, r.def, key, checked(account, token), fence, origin);
    });
  } finally { r.fences.release(fence); }
}

const keyOf = async (r: Rig, key: string) => (await r.config.load()).keys.find((each) => each.name === key);

test("commit adds an absent name: its files installed, the key in household.yaml with its marker and the fixed note, no stage left", async () => {
  const r = rig();
  await added(r, "k", "org-a");
  expect(folderOf(r.root, "k")).toEqual(pair("org-a"));
  expect(await keyOf(r, "k")).toMatchObject({ provider: "anthropic", value: MARKER("org-a"), note: "Fixture sign-in" });
  expect(r.fences.of("k")).toBeUndefined();
});

test("C1: a key folder that is not empty refuses the commit before anything is written, with the way out", async () => {
  const r = rig();
  mkdirSync(join(r.root, "k"), { recursive: true });
  writeFileSync(join(r.root, "k", "credentials.json"), "{}");
  await expect(added(r, "k", "org-a")).rejects.toThrow(LEFT_DATA_WORDS("k"));
  expect(folderOf(r.root, "k")).toEqual({ "credentials.json": "{}" });
  expect(await keyOf(r, "k")).toBeUndefined();
});

test("C2 refused (the name added meanwhile, a removal pending): staging dropped, household.yaml unchanged, 'not saved'", async () => {
  const r = rig();
  await r.config.addKey("k", { provider: "anthropic", value: "sk-ant-api03-pasted" });
  await expect(added(r, "k", "org-a")).rejects.toThrow(NOT_SAVED_WORDS("k"));
  expect(folderOf(r.root, "k")).toEqual({});
  const s = rig();
  s.deletions.set("j", "there");
  await expect(added(s, "j", "org-a")).rejects.toThrow(NOT_SAVED_WORDS("j"));
  expect(await keyOf(s, "j")).toBeUndefined();
  expect(folderOf(s.root, "j")).toEqual({});
});

test("re-sign-in: reset moves the old pair aside and removes it, household.yaml keeps the key, then the add installs the new one", async () => {
  const r = rig();
  await added(r, "k", "org-a", "tok-old-0123456789abcdefghijklmn");
  await signedInAgain(r, "k", "org-a", "tok-new-0123456789abcdefghijklmn");
  expect(folderOf(r.root, "k")).toEqual(pair("org-a", "tok-new-0123456789abcdefghijklmn"));
  expect(await keyOf(r, "k")).toMatchObject({ value: MARKER("org-a") });
  expect(readdirSync(r.root).filter((each) => each.startsWith("."))).toEqual([]);
});

test("H1: the reset is authorized only by a conclusive check under the config's lock: a marker changed by hand, a removal pending, or an unreadable config refuse it with the old pair untouched", async () => {
  const r = rig();
  await added(r, "k", "org-a");
  const before = folderOf(r.root, "k");
  // The owner corrected household.yaml to another account while the link was out.
  await r.config.updateKey("k", { value: MARKER("org-b") });
  await expect(signedInAgain(r, "k", "org-a")).rejects.toThrow(RESET_REFUSED_WORDS("k"));
  expect(folderOf(r.root, "k")).toEqual(before);
  await r.config.updateKey("k", { value: MARKER("org-a") });
  r.deletions.set("k", "unreadable");
  await expect(signedInAgain(r, "k", "org-a")).rejects.toThrow(RESET_REFUSED_WORDS("k"));
  expect(folderOf(r.root, "k")).toEqual(before);
  r.deletions.clear();
  writeFileSync(join(r.dir, "household.yaml"), "keys: [this is: not valid");
  await expect(signedInAgain(r, "k", "org-a")).rejects.toThrow();
  expect(folderOf(r.root, "k")).toEqual(before);
});

test("H1: an absent-origin attempt never turns into a reset: a key added meanwhile refuses the add, nothing of its store touched", async () => {
  const r = rig();
  const fence = fenceOf(r, "k");
  r.fences.move(fence, "saving");
  await r.config.addKey("k", { provider: "anthropic", value: MARKER("org-a") });
  await expect(r.saves.run((op) => r.commits.commit(op, r.def, "k", checked("org-a"), fence, { present: false }))).rejects.toThrow(NOT_SAVED_WORDS("k"));
});

// ---- crash rows (§4): kill at each point, a new process recovers -----------------------------------------------

/** Kills an add at `point`; then a new process's recovery, and what it leaves. */
async function killAdd(point: string, after?: (r: Rig) => void) {
  const r = rig();
  r.seams.push({ at: point, how: "kill" });
  const fence = fenceOf(r, "k");
  r.fences.move(fence, "saving");
  void r.saves.run((op) => r.commits.commit(op, r.def, "k", checked("org-a"), fence, { present: false })).catch(() => {});
  await reachedPoint(r, point);
  releaseConfigLock(r.dir);
  after?.(r);
  const next = rig(r.dir);
  await next.commits.recover(next.def);
  return { r, next, files: folderOf(r.root, "k"), key: await keyOf(next, "k") };
}

for (const point of ["stage:credentials.json", "stage:account.json", "stage:manifest", "config"]) {
  test(`crash: C1 partial or complete, before C2 (${point}): start removes the staging, says so once; household.yaml unchanged`, async () => {
    const { next, files, key } = await killAdd(point);
    expect(files).toEqual({});
    expect(key).toBeUndefined();
    // Nothing staged yet at its first point: nothing to undo or say.
    expect(next.lines).toEqual(point === "stage:credentials.json" ? [] : [unfinishedSaveWords("k")]);
  });
}

for (const point of ["install:account.json", "install:credentials.json", "install:manifest"]) {
  test(`crash: C2 committed, C3 install partial or complete before commit.json goes (${point}): start removes files provably this save's and the staging: the key is signed out`, async () => {
    const { next, files, key } = await killAdd(point);
    expect(files).toEqual({});
    expect(key).toMatchObject({ value: MARKER("org-a") });
    expect(next.lines).toEqual([unfinishedSaveWords("k")]);
  });
}

test("H2: a later writer changed the canonical file after the install (an older release's rotation whose metadata write failed): the start keeps the whole live pair for the legacy decision, removing only staging", async () => {
  const rotated = JSON.stringify({ token: "tok-rotated-by-v026-0123456789abcd", refresh: "ref-rotated" });
  const { next, files } = await killAdd("install:manifest", (r) => writeFileSync(join(r.root, "k", "credentials.json"), rotated));
  expect(files).toEqual({ "credentials.json": rotated, "account.json": pair("org-a")["account.json"] });
  // The pair matches its marker (the rotation's token, the account's metadata): adopted, as A4 adopts legacy pairs.
  expect(await next.commits.withheld(next.def, { source: FIXTURE_FACTS.id, key: "k", marker: MARKER("org-a") })).toBeUndefined();
});

test("H2: an install that got only the metadata in (a prefix) undoes only what is provably its own", async () => {
  const foreign = JSON.stringify({ account: "org-a", email: "someone@else.org" });
  // Killed before the canonical rename; the metadata then replaced by another writer: kept, not ours.
  const { files } = await killAdd("install:credentials.json", (r) => writeFileSync(join(r.root, "k", "account.json"), foreign));
  expect(files).toEqual({ "account.json": foreign });
});

for (const point of ["undo:canonical", "undo:account.json", "undo:stage:credentials.json", "undo:stage:account.json", "undo:manifest"]) {
  test(`recovery killed at ${point} and rerun: the same end (journal kept until the last unlink)`, async () => {
    const r = rig();
    r.seams.push({ at: "install:manifest", how: "kill" });
    const fence = fenceOf(r, "k");
    r.fences.move(fence, "saving");
    void r.saves.run((op) => r.commits.commit(op, r.def, "k", checked("org-a"), fence, { present: false })).catch(() => {});
    await reachedPoint(r, "install:manifest");
    const first = rig(r.dir);
    first.seams.push({ at: point, how: "kill" });
    void first.commits.recover(first.def).catch(() => {});
    await reachedPoint(first, point);
    const again = rig(r.dir);
    await again.commits.recover(again.def);
    expect(folderOf(r.root, "k")).toEqual({});
    expect(again.lines).toEqual([unfinishedSaveWords("k")]);
  });
}

test("crash: reset before or during its move (intact store) and after it (no store, the disposal removed at the start); no record either way", async () => {
  for (const [point, left] of [["reset:dispose", "intact"], ["reset:remove", "none"]] as const) {
    const r = rig();
    await added(r, "k", "org-a");
    const before = folderOf(r.root, "k");
    r.seams.push({ at: point, how: "kill" });
    void signedInAgain(r, "k", "org-a").catch(() => {});
    await reachedPoint(r, point);
    releaseConfigLock(r.dir);
    const next = rig(r.dir);
    await next.commits.recover(next.def);
    expect(folderOf(r.root, "k")).toEqual(left === "intact" ? before : {});
    expect(readdirSync(r.root).filter((each) => each.startsWith("."))).toEqual([]);
    expect(await keyOf(next, "k")).toMatchObject({ value: MARKER("org-a") });
    expect(next.lines).toEqual([]);
  }
});

test("crash: after reset, before C1 or before C3's install: the key present and signed out; staging dropped at the start", async () => {
  const r = rig();
  await added(r, "k", "org-a");
  // The seams the first add reached are forgotten: the wait below is the re-sign-in's own, reached after its reset
  // (round 1, the backup coder's race: an earlier add's record let recovery run while the reset was still in flight).
  r.reached.length = 0;
  const kill = { at: "stage:manifest", how: "kill" as const };
  r.seams.push(kill);
  void signedInAgain(r, "k", "org-a").catch(() => {});
  await reachedPoint(r, "stage:manifest");
  expect(r.reached).toContain("reset:dispose");
  expect((kill as { times?: number }).times).toBe(0); // the kill consumed: the re-sign-in is frozen there
  const next = rig(r.dir);
  await next.commits.recover(next.def);
  expect(folderOf(r.root, "k")).toEqual({});
  expect(await keyOf(next, "k")).toMatchObject({ value: MARKER("org-a") });
});

// ---- exceptions with the daemon still running (M2) -----------------------------------------------------------

test("M2: an install that throws has the start's undo run before the fence goes: nothing served that the next start would undo; told it may not be saved", async () => {
  const r = rig();
  r.seams.push({ at: "install:credentials.json", how: "throw" });
  await expect(added(r, "k", "org-a")).rejects.toThrow(SAVE_UNCERTAIN_WORDS("k"));
  expect(folderOf(r.root, "k")).toEqual({});
  expect(r.fences.of("k")).toBeUndefined();
  // And a restart after that decision finds nothing to undo.
  const next = rig(r.dir);
  await next.commits.recover(next.def);
  expect(next.lines).toEqual([]);
});

test("M2: an install that throws and an undo that throws too leave the name unavailable to every add and attempt; an owner's removal may take it over (round 3 #7); a restart recovers it", async () => {
  const r = rig();
  r.seams.push({ at: "install:credentials.json", how: "throw" }, { at: "undo:account.json", how: "throw" });
  const fence = fenceOf(r, "k");
  r.fences.move(fence, "saving");
  await expect(r.saves.run((op) => r.commits.commit(op, r.def, "k", checked("org-a"), fence, { present: false }))).rejects.toThrow(SAVE_UNCERTAIN_WORDS("k"));
  expect(r.fences.of("k")?.kind).toBe("stuck");
  r.fences.release(fence);
  expect(r.fences.of("k")?.kind).toBe("stuck");
  expect(r.fences.addRefusal("k")).toContain("remove the key (house key rm k) or sign it in again");
  expect(r.fences.take("k", "adding")).toEqual({ refused: expect.stringContaining("remove the key") });
  // A removal takes it over; let go unrepaired, the name is stuck again.
  const removal = r.fences.take("k", "removing");
  expect("refused" in removal).toBe(false);
  r.fences.release(removal as never);
  expect(r.fences.of("k")?.kind).toBe("stuck");
  const next = rig(r.dir);
  await next.commits.recover(next.def);
  expect(folderOf(r.root, "k")).toEqual({});
});

test("C2 uncertain: one conclusive read decides; present with the marker installs, anything else drops the stage with 'may or may not be saved'", async () => {
  for (const landed of [true, false]) {
    const r = rig();
    const fence = fenceOf(r, "k");
    r.fences.move(fence, "saving");
    const config = r.commitConfig;
    // The rename asked for and not told done: published, then the store throws.
    config.addKey = async (name, fields, options) => {
      if (landed) await r.config.addKey(name, fields, {});
      options.publishing?.();
      throw new Error("not told done");
    };
    const done = r.saves.run((op) => r.commits.commit(op, r.def, "k", checked("org-a"), fence, { present: false }));
    if (landed) { await done; expect(folderOf(r.root, "k")).toEqual(pair("org-a")); }
    else { await expect(done).rejects.toThrow(SAVE_UNCERTAIN_WORDS("k")); expect(folderOf(r.root, "k")).toEqual({}); }
  }
});

test("the save through the stop: before its first rename it is refused (staging dropped); one past it settles within the grace", async () => {
  // The saves' clock stands still: the grace is decided by the cutoff alone, never by how slow the machine is. Each save
  // is paused at a seam it is known to have reached (no sleeps): the cutoff comes exactly there.
  const now = () => 0;
  const r = rig();
  const saves = new SigninSaves(now);
  const fence = fenceOf(r, "k");
  r.fences.move(fence, "saving");
  // Paused at C2 (its stage written, the config's rename not issued yet): the stop's cutoff comes; then it goes on and
  // is refused at its first rename.
  const atConfig = Promise.withResolvers<SaveOp>();
  const resume = Promise.withResolvers<void>();
  let op1!: SaveOp;
  const seamed = r.keys.deps.seam!;
  r.keys.deps.seam = async (point, key) => { if (point === "config") { atConfig.resolve(op1); await resume.promise; } return seamed(point, key); };
  const save = saves.run((op) => { op1 = op; return r.commits.commit(op, r.def, "k", checked("org-a"), fence, { present: false }); });
  expect((await atConfig.promise).renamed).toBe(false);
  expect(Object.keys(folderOf(r.root, "k"))).toContain(".household-next/commit.json");
  saves.close(1000);
  resume.resolve();
  await expect(save).rejects.toThrow(NOT_SAVED_WORDS("k"));
  expect(await keyOf(r, "k")).toBeUndefined();
  expect(folderOf(r.root, "k")).toEqual({});
  await expect(saves.run(async () => {})).rejects.toBeInstanceOf(SaveCut);
  // One past its first rename (the config's) when the cutoff comes: finishes within the grace.
  const s = rig();
  const saves2 = new SigninSaves(now);
  const f2 = fenceOf(s, "k");
  s.fences.move(f2, "saving");
  const atInstall = Promise.withResolvers<SaveOp>();
  const held = Promise.withResolvers<void>();
  let op2!: SaveOp;
  s.keys.deps.seam = async (point) => { if (point === "install:account.json") { atInstall.resolve(op2); await held.promise; } };
  const save2 = saves2.run((op) => { op2 = op; return s.commits.commit(op, s.def, "k", checked("org-a"), f2, { present: false }); });
  expect((await atInstall.promise).renamed).toBe(true);
  saves2.close(5000);
  held.resolve();
  await save2;
  expect(folderOf(s.root, "k")).toEqual(pair("org-a"));
  expect(await keyOf(s, "k")).toMatchObject({ value: MARKER("org-a") });
});

// ---- quarantine decided at a start (§3.6) -----------------------------------------------------------------------

/** Key `k` of `r` with a live pair and quarantine parts as given. */
function quarantined(r: Rig, parts: { descriptor?: "ok" | "malformed"; file?: "candidate" | "other"; verdict?: boolean; canonical?: "base" | "candidate" | "neither" }) {
  const base = pair("org-a")["credentials.json"];
  const candidate = JSON.stringify({ token: "tok-candidate-0123456789abcdefghijk", refresh: "ref-c" });
  const dir = join(r.root, "k");
  mkdirSync(join(dir, ".household-candidate"), { recursive: true });
  const canonical = parts.canonical === "candidate" ? candidate : parts.canonical === "neither" ? JSON.stringify({ token: "tok-v026-0123456789abcdefghijklmn", refresh: "r" }) : base;
  writeFileSync(join(dir, "credentials.json"), canonical);
  writeFileSync(join(dir, "account.json"), pair("org-a")["account.json"]);
  if (parts.descriptor === "ok") writeFileSync(join(dir, ".household-candidate", "candidate.json"), JSON.stringify({ v: 1, base: sha256Hex(base), candidate: sha256Hex(candidate), account: "org-a" }));
  if (parts.descriptor === "malformed") writeFileSync(join(dir, ".household-candidate", "candidate.json"), "{");
  if (parts.file) writeFileSync(join(dir, ".household-candidate", "credentials.json"), parts.file === "candidate" ? candidate : "{\"token\":\"x\",\"refresh\":\"y\"}");
  if (parts.verdict) writeFileSync(join(dir, ".household-candidate", "verdict.json"), JSON.stringify({ v: 1, candidate: sha256Hex(candidate), verdict: "foreign" }));
  return { base, candidate };
}

test("§3.6 at a start: each state decided under the mutex, idempotent, and what a life minted then is withheld for", async () => {
  const withheld = (r: Rig) => r.commits.withheld(r.def, { source: FIXTURE_FACTS.id, key: "k", marker: MARKER("org-a") });
  const cases: { parts: Parameters<typeof quarantined>[1]; left: boolean; state: string | undefined; canonical?: "base" | "candidate" }[] = [
    { parts: { descriptor: "ok" }, left: false, state: undefined }, // descriptor, no file: nothing saved
    { parts: { descriptor: "ok", file: "candidate", canonical: "base" }, left: true, state: "pending" },
    { parts: { descriptor: "ok", file: "candidate", canonical: "candidate" }, left: false, state: undefined }, // already promoted
    { parts: { descriptor: "ok", file: "candidate", canonical: "neither" }, left: true, state: "pending" }, // an older release's write: contested (both checked, round 1)
    { parts: { descriptor: "ok", file: "candidate", verdict: true, canonical: "base" }, left: true, state: "foreign" }, // verdict over pending
    // A third copy after a foreign verdict, beside metadata that is the old sign-in's: its identity uncertain, contested
    // (checked before served), the verdict gone (r2 H4).
    { parts: { descriptor: "ok", file: "candidate", verdict: true, canonical: "neither" }, left: true, state: "pending" },
    { parts: { file: "candidate" }, left: true, state: "incomplete" }, // a file without a descriptor
    { parts: { descriptor: "malformed", file: "candidate" }, left: true, state: "incomplete" },
    { parts: { descriptor: "ok", file: "other", canonical: "base" }, left: true, state: "incomplete" }, // truncated or foreign staging
  ];
  for (const each of cases) {
    const r = rig();
    // The key as household.yaml names it now: what a third digest is checked against (P6.9 M-A).
    await r.config.addKey("k", { provider: FIXTURE_FACTS.provider, value: MARKER("org-a") });
    quarantined(r, each.parts);
    await r.commits.recover(r.def);
    expect([existsSync(join(r.root, "k", ".household-candidate")), (await withheld(r)) as string | undefined]).toEqual([each.left, each.state]);
    // Idempotent: a second start decides the same.
    await rig(r.dir).commits.recover(r.def);
    expect([existsSync(join(r.root, "k", ".household-candidate")), (await withheld(r)) as string | undefined]).toEqual([each.left, each.state]);
  }
});

test("A4 at mint: a pair one of whose files is missing, or whose metadata names another account, is withheld (never served)", async () => {
  const r = rig();
  const withheld = (marker: string) => r.commits.withheld(r.def, { source: FIXTURE_FACTS.id, key: "k", marker });
  expect(await withheld(MARKER("org-a"))).toBeUndefined(); // no store: signed out
  mkdirSync(join(r.root, "k"), { recursive: true });
  writeFileSync(join(r.root, "k", "credentials.json"), pair("org-a")["credentials.json"]);
  expect(await withheld(MARKER("org-a"))).toBe("mismatch");
  writeFileSync(join(r.root, "k", "account.json"), pair("org-b")["account.json"]);
  expect(await withheld(MARKER("org-a"))).toBe("mismatch");
  expect(await withheld(MARKER("org-b"))).toBeUndefined();
});
