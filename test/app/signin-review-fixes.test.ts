import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkSignin } from "../../src/core/signin-facts";
import { SAVE_UNCERTAIN_WORDS } from "../../src/app/signin-commits";
import { sha256Hex } from "../../src/infra/plain-folder";
import { attemptsOf, CODE, dispatched, drainLeases, fakeFlow, FIXTURE_FACTS, folderOf, LINK, pair, reconcileLives, rig, signedInKey, type Rig } from "./signin-kit";

const tokenOf = (text: string): string => (JSON.parse(text) as { token: string }).token;

/*
 * The P6.8a review's reproductions (GPT and Opus reviews of 289f5e81), each as a regression test at the coordinator:
 * the finding's id in each test's name.
 */

const S = FIXTURE_FACTS.id;
const MARKER = (account: string) => `${FIXTURE_FACTS.marker.prefix}${account}`;
const checked = (account: string, token?: string) => {
  const result = checkSignin(FIXTURE_FACTS, { files: pair(account, token), account }, { code: CODE, secrets: [], prefixes: [] });
  if ("refused" in result) throw new Error(result.refused);
  return result;
};
const rotated = (n: number) => JSON.stringify({ token: `tok-rotated-${n}-0123456789abcdefghij`, refresh: `ref-rotated-${n}` });

/** Pauses the seams at `point` until the returned `go` is called. */
function pauseAt(r: Rig, point: string) {
  let go!: () => void;
  const gate = new Promise<void>((resolve) => { go = resolve; });
  const before = r.keys.deps.seam!;
  r.keys.deps.seam = async (at, key) => { if (at === point) await gate; return before(at, key); };
  return { go: () => go() };
}

test("H5: the stop's cutoff before the reset's move never deletes the old sign-in (the move is the save's first rename, guarded right before it)", async () => {
  const r = rig();
  await signedInKey(r);
  const before = folderOf(r.root, "k");
  const paused = pauseAt(r, "reset:dispose");
  const fence = r.fences.take("k", "attempt", { source: S });
  if ("refused" in fence) throw new Error(fence.refused);
  r.fences.move(fence, "resetting");
  const save = r.saves.run(async (op) => {
    await r.commits.reset(op, r.def, "k", fence, { present: true, marker: MARKER("org-a") });
    await r.commits.commit(op, r.def, "k", checked("org-a"), fence, { present: true, marker: MARKER("org-a") });
  });
  await Bun.sleep(50);
  r.saves.close(0);
  paused.go();
  await expect(save).rejects.toThrow();
  expect(folderOf(r.root, "k")).toEqual(before);
  expect(r.lives.of(S, "k")!.state).toBe("live");
});

test("H5: a cutoff after the add's precondition and before its rename leaves household.yaml without the key", async () => {
  const r = rig();
  const add = r.commitConfig.addKey;
  r.commitConfig.addKey = (name, fields, options) => add(name, fields, { ...options, beforeWrite: (evidence) => { options.beforeWrite?.(evidence); r.saves.close(0); } });
  const fence = r.fences.take("k", "saving");
  if ("refused" in fence) throw new Error(fence.refused);
  await expect(r.saves.run((op) => r.commits.commit(op, r.def, "k", checked("org-a"), fence, { present: false }))).rejects.toThrow();
  expect((await r.config.load()).keys.some((each) => each.name === "k")).toBe(false);
  expect(folderOf(r.root, "k")).toEqual({});
});

test("H6: an unreadable canonical file at the start keeps the pending candidate (held), and a start that can read it finds it pending", async () => {
  const r = rig();
  const life = await signedInKey(r);
  const lease = dispatched(r, "k", life.id);
  await r.keys.writeCandidate(S, "k", life.id, rotated(1), lease);
  const canonical = join(r.root, "k", "credentials.json");
  chmodSync(canonical, 0o000);
  try {
    const next = rig(r.dir);
    expect(await next.commits.recover(next.def)).toEqual(["k"]);
    expect(existsSync(join(r.root, "k", ".household-candidate", "credentials.json"))).toBe(true);
  } finally { chmodSync(canonical, 0o600); }
  const again = rig(r.dir);
  expect(await again.commits.recover(again.def)).toEqual([]);
  await reconcileLives(again);
  expect(again.lives.of(S, "k")!.withheld).toBe("pending");
});

test("H7: a foreign verdict on a candidate equal to its base survives the start (never taken for an already promoted one)", async () => {
  const r = rig();
  const life = await signedInKey(r);
  const lease = dispatched(r, "k", life.id);
  const same = pair("org-a")["credentials.json"];
  await r.keys.writeCandidate(S, "k", life.id, same, lease);
  await r.keys.reject(S, "k", life.id, sha256Hex(same), lease);
  const next = rig(r.dir);
  await next.commits.recover(next.def);
  expect(existsSync(join(r.root, "k", ".household-candidate", "verdict.json"))).toBe(true);
  await reconcileLives(next);
  expect(next.lives.of(S, "k")!.withheld).toBe("foreign");
});

test("H10: a promotion whose cleanup fails keeps the key from an exchange until the leftover is resolved; then the next rotation is kept", async () => {
  const r = rig();
  const life = await signedInKey(r);
  const lease = dispatched(r, "k", life.id);
  await r.keys.writeCandidate(S, "k", life.id, rotated(1), lease);
  r.seams.push({ at: "promote:descriptor", how: "throw" });
  await r.keys.promote(S, "k", life.id, sha256Hex(rotated(1)), { account: "org-a" }, lease);
  lease.end();
  const current = r.lives.of(S, "k")!;
  expect(r.keys.lease(S, "k", current.id, drainLeases())).toBeUndefined();
  for (let at = 0; at < 40 && r.keys.lease(S, "k", current.id, drainLeases()) === undefined; at++) await Bun.sleep(100);
  // Resolved: a new rotation goes in and is kept.
  r.keys.cut(S, "k");
  const next = dispatched(r, "k", current.id);
  await r.keys.writeCandidate(S, "k", current.id, rotated(2), next);
  expect(folderOf(r.root, "k")[".household-candidate/credentials.json"]).toBe(rotated(2));
});

test("H10: a lease ended while its candidate is being written leaves the slot unavailable until that write settles", async () => {
  const r = rig();
  const life = await signedInKey(r);
  const lease = dispatched(r, "k", life.id);
  const paused = pauseAt(r, "candidate:prepare");
  const writing = r.keys.writeCandidate(S, "k", life.id, rotated(1), lease).catch(() => undefined);
  await Bun.sleep(30);
  lease.end();
  expect(r.keys.lease(S, "k", life.id, drainLeases())).toBeUndefined();
  paused.go();
  await writing;
});

test("M1: a candidate taken for A under a marker changed to B is withheld as a mismatch, gets no verify lease or verdict, and is pending again under A", async () => {
  const r = rig();
  const life = await signedInKey(r);
  const lease = dispatched(r, "k", life.id);
  await r.keys.writeCandidate(S, "k", life.id, rotated(1), lease);
  lease.end();
  await r.config.updateKey("k", { value: MARKER("org-b") });
  await reconcileLives(r);
  const b = r.lives.of(S, "k")!;
  expect(b.withheld).toBe("mismatch");
  expect(r.keys.verifyLease(S, "k", b.id, drainLeases())).toBeUndefined();
  await r.config.updateKey("k", { value: MARKER("org-a") });
  await reconcileLives(r);
  const a = r.lives.of(S, "k")!;
  expect(a.withheld).toBe("pending");
  expect(existsSync(join(r.root, "k", ".household-candidate", "verdict.json"))).toBe(false);
});

test("M2: a journal made unreadable as an install fails is held (the name stuck, nothing usable): never a pair the next reload serves", async () => {
  const r = rig();
  r.keys.deps.seam = async (point) => { if (point === "install:manifest") { writeFileSync(join(r.root, "k", ".household-next", "commit.json"), "{"); throw new Error("injected"); } };
  const fence = r.fences.take("k", "saving");
  if ("refused" in fence) throw new Error(fence.refused);
  await expect(r.saves.run((op) => r.commits.commit(op, r.def, "k", checked("org-a"), fence, { present: false }))).rejects.toThrow(SAVE_UNCERTAIN_WORDS("k"));
  expect(r.fences.of("k")?.kind).toBe("stuck");
  expect(await r.commits.withheld(r.def, { source: S, key: "k", marker: MARKER("org-a") })).toBe("incomplete");
  const next = rig(r.dir);
  expect(await next.commits.recover(next.def)).toEqual(["k"]);
  expect(existsSync(join(r.root, "k", ".household-next"))).toBe(true);
});

test("M3: a reset whose move fails leaves the old sign-in's life live (still served)", async () => {
  const r = rig();
  const life = await signedInKey(r);
  r.seams.push({ at: "reset:dispose", how: "throw" });
  const fence = r.fences.take("k", "resetting", { source: S });
  if ("refused" in fence) throw new Error(fence.refused);
  await expect(r.saves.run((op) => r.commits.reset(op, r.def, "k", fence, { present: true, marker: MARKER("org-a") }))).rejects.toThrow();
  expect(r.lives.of(S, "k")).toMatchObject({ id: life.id, state: "live" });
  expect(Object.keys(folderOf(r.root, "k")).sort()).toEqual(["account.json", "credentials.json"]);
});

test("M7: a start cancelled in the same turn leaves no reservation behind: the next start works", async () => {
  const r = rig();
  const attempts = attemptsOf(r, () => fakeFlow(() => ({})));
  const first = attempts.start("k", "client-attempt-0001");
  await attempts.cancel("client-attempt-0001");
  await first.catch(() => undefined);
  expect(r.keys.holderOf(S, "k")).toBeUndefined();
  expect((await attempts.start("k")).url).toBe(LINK);
});

test("M6: a cancel by id names that attempt of that key only, and says too late while it saves", async () => {
  const r = rig();
  let hold!: () => void;
  const held = new Promise<void>((resolve) => { hold = resolve; });
  r.keys.deps.seam = async (point) => { if (point === "stage:manifest") await held; };
  const attempts = attemptsOf(r, () => fakeFlow(() => ({ files: pair("org-a"), account: "org-a" })));
  const started = await attempts.start("k", "client-attempt-0002");
  expect(attempts.cancelFor("other", "client-attempt-0002")).toEqual({ tooLate: false });
  expect(attempts.waitingFor("k")?.id).toBe("client-attempt-0002");
  const saving = attempts.finish(started.id, CODE);
  await Bun.sleep(30);
  expect(attempts.cancelFor("k", "client-attempt-0002")).toEqual({ tooLate: true });
  hold();
  await saving;
});

test("m4: an answer whose reading throws ends the attempt: its fence and slot let go", async () => {
  const r = rig();
  const attempts = attemptsOf(r, () => fakeFlow(() => ({ get files() { throw new Error("tok-secret"); } })));
  const started = await attempts.start("k");
  await expect(attempts.finish(started.id, CODE)).rejects.toThrow("did not finish");
  expect([r.fences.of("k"), r.keys.holderOf(S, "k")]).toEqual([undefined, undefined]);
});

test("H9, m1: the account may echo no parsed secret of its own files (an 18-character refresh value); a short code part refuses nothing", () => {
  const refresh = "refresh-18-chars-x";
  const files = { "credentials.json": JSON.stringify({ token: "tok-0123456789abcdefghijklmnop", refresh }), "account.json": JSON.stringify({ account: refresh }) };
  expect(checkSignin(FIXTURE_FACTS, { files, account: refresh }, { code: CODE, secrets: [], prefixes: [] })).toEqual({ refused: "echo" });
  const sales = checkSignin(FIXTURE_FACTS, { files: pair("org-sales", "tok-0123456789abcdefghijklmnopqr"), account: "org-sales" }, { code: "CODEabcdefgh12345678#s", secrets: [], prefixes: [] });
  expect(sales).toMatchObject({ account: "org-sales" });
});

test("m6: a renewal's metadata write keeps the owner-facing fields as they are (it adds no provider text)", async () => {
  const r = rig();
  const life = await signedInKey(r);
  const lease = dispatched(r, "k", life.id);
  await r.keys.writeMeta(S, "k", life.id, JSON.stringify({ account: "org-a", email: "new@else.org", renewedAt: 5 }), lease);
  expect(JSON.parse(folderOf(r.root, "k")["account.json"]!)).toEqual({ account: "org-a", email: "owner@example.org", orgName: "Example Org", renewedAt: 5 });
});

test("m2, m3, H4: a dispatched lease runs no second exchange; a dispatch taken back wakes a waiting sign-in; the stop's signal ends provisional leases and refuses dispatch", async () => {
  const r = rig();
  const life = await signedInKey(r);
  const lease = dispatched(r, "k", life.id);
  expect(r.keys.execGuard(lease, ["fixture", "exchange"], false, () => true)).toEqual({ refused: expect.stringContaining("one exchange") });
  lease.end();
  // Taken back: a reservation waiting for the dispatched holder is granted at once (the lease is provisional again).
  const again = r.keys.lease(S, "k", life.id, drainLeases())! as { ended: boolean };
  const guard = r.keys.execGuard(again, ["fixture", "exchange"], true, () => true) as { still(): boolean; settle(unrun: boolean): void };
  guard.still();
  const reserving = r.keys.reserve(S, "k", "a1", new AbortController().signal);
  await Bun.sleep(20);
  guard.settle(true);
  const release = await reserving;
  expect(again.ended).toBe(true);
  release();
  // The stop.
  const provisional = r.keys.lease(S, "k", life.id, drainLeases())! as { ended: boolean };
  r.keys.close();
  expect(provisional.ended).toBe(true);
  expect(r.keys.lease(S, "k", life.id, drainLeases())).toBeUndefined();
});

test("permit scope: a commit's permit passes only for its own source's fence", () => {
  const r = rig();
  const fence = r.fences.take("k", "attempt", { source: S });
  if ("refused" in fence) throw new Error(fence.refused);
  r.fences.move(fence, "saving");
  expect(r.fences.addRefusal("k", { fence, source: S, name: "k", marker: MARKER("org-a") })).toBeUndefined();
  expect(r.fences.addRefusal("k", { fence, source: "other", name: "k", marker: MARKER("org-a") })).toContain("still being saved");
});

test("A3 with a candidate: the import's stage check finds a quarantine too", async () => {
  const { pendingKeys } = await import("../../src/infra/signin-folders");
  const r = rig();
  mkdirSync(join(r.root, "k", ".household-candidate"), { recursive: true });
  expect(await pendingKeys(r.root)).toEqual({ pending: ["k"], unreadable: [] });
});

// ---- round 3 (GPT re-check of b8f5cec7) -------------------------------------------------------------------------

test("round 3 #1 (H10): an empty candidate folder a failed cleanup left is removed and the key reopens; whenFree waits for it", async () => {
  const r = rig();
  const life = await signedInKey(r);
  const lease = dispatched(r, "k", life.id);
  await r.keys.writeCandidate(S, "k", life.id, rotated(1), lease);
  r.seams.push({ at: "promote:folder", how: "throw" });
  await r.keys.promote(S, "k", life.id, sha256Hex(rotated(1)), { account: "org-a" }, lease);
  lease.end();
  expect(existsSync(join(r.root, "k", ".household-candidate", "candidate.json"))).toBe(false);
  const current = r.lives.of(S, "k")!;
  let free = false;
  const waiting = r.keys.whenFree(S, "k", current.id).then(() => { free = true; });
  await Bun.sleep(20);
  expect([free, r.keys.lease(S, "k", current.id, drainLeases())]).toEqual([false, undefined]);
  await waiting;
  expect(existsSync(join(r.root, "k", ".household-candidate"))).toBe(false);
  expect(r.keys.lease(S, "k", current.id, drainLeases())).toBeDefined();
});

test("round 3 #1 (H10): a suspension arriving at the promotion's final guard is waited for, then the promotion completes", async () => {
  const r = rig();
  const life = await signedInKey(r);
  const lease = dispatched(r, "k", life.id);
  await r.keys.writeCandidate(S, "k", life.id, rotated(1), lease);
  const before = r.keys.deps.seam!;
  let suspended = false;
  r.keys.deps.seam = async (point, key) => { if (point === "promote:rename" && !suspended) { suspended = true; r.lives.suspend(S, "k", "removal-1"); setTimeout(() => r.lives.resume(S, "k", "removal-1"), 100); } return before(point, key); };
  await r.keys.promote(S, "k", life.id, sha256Hex(rotated(1)), { account: "org-a" }, lease);
  expect(folderOf(r.root, "k")["credentials.json"]).toBe(rotated(1));
  expect(r.lives.of(S, "k")!.withheld).toBeUndefined();
});

test("round 3 #3 (M1): a pending candidate over metadata naming another account (or none) is withheld as a mismatch; a promotion then refuses", async () => {
  for (const meta of [JSON.stringify({ account: "org-b" }), undefined]) {
    const r = rig();
    const life = await signedInKey(r);
    const lease = dispatched(r, "k", life.id);
    await r.keys.writeCandidate(S, "k", life.id, rotated(1), lease);
    const file = join(r.root, "k", "account.json");
    if (meta) writeFileSync(file, meta); else (await import("node:fs")).rmSync(file);
    await expect(r.keys.promote(S, "k", life.id, sha256Hex(rotated(1)), { account: "org-a" }, lease)).rejects.toThrow("metadata names another account");
    expect(r.lives.of(S, "k")!.withheld).toBe("mismatch");
    const next = rig(r.dir);
    await next.commits.recover(next.def);
    await reconcileLives(next);
    expect(next.lives.of(S, "k")!.withheld).toBe("mismatch");
    expect(existsSync(join(r.root, "k", ".household-candidate", "verdict.json"))).toBe(false);
  }
});

test("round 3 #4 (H5): a grace that runs out right before the journal's unlink leaves the journal (the start undoes the pair)", async () => {
  const r = rig();
  const paused = pauseAt(r, "install:manifest");
  const fence = r.fences.take("k", "saving");
  if ("refused" in fence) throw new Error(fence.refused);
  const save = r.saves.run((op) => r.commits.commit(op, r.def, "k", checked("org-a"), fence, { present: false }));
  await Bun.sleep(50);
  r.saves.close(0);
  paused.go();
  await expect(save).rejects.toThrow();
  expect(existsSync(join(r.root, "k", ".household-next", "commit.json"))).toBe(true);
  const next = rig(r.dir);
  await next.commits.recover(next.def);
  expect(folderOf(r.root, "k")).toEqual({});
});

test("round 3 #5 (M3): a reset whose move is done and whose folder sync fails counts as moved: the old life revoked", async () => {
  const r = rig();
  const life = await signedInKey(r);
  r.syncs.fail = (folder) => { if (folder === r.root) throw Object.assign(new Error("io"), { code: "EIO" }); };
  const fence = r.fences.take("k", "resetting", { source: S });
  if ("refused" in fence) throw new Error(fence.refused);
  await r.saves.run((op) => r.commits.reset(op, r.def, "k", fence, { present: true, marker: MARKER("org-a") }));
  expect(existsSync(join(r.root, "k"))).toBe(false);
  expect(r.lives.of(S, "k")).toMatchObject({ id: life.id, state: "revoked" });
});

test("round 3 #6: a completed add whose empty stage folder can't be removed is usable (not withheld), and a start removes the folder quietly", async () => {
  const r = rig();
  r.seams.push({ at: "install:stage", how: "throw", times: 2 });
  const life = await signedInKey(r);
  expect(existsSync(join(r.root, "k", ".household-next"))).toBe(true);
  expect(life.withheld).toBeUndefined();
  const next = rig(r.dir);
  await next.commits.recover(next.def);
  expect(existsSync(join(r.root, "k", ".household-next"))).toBe(false);
  expect(next.lines).toEqual([]);
});

test("round 3 #7: a name held for good wakes no reload loop; an owner's re-sign-in repairs it (the reset moves the evidence aside); a store being retried refuses sign-ins", async () => {
  const r = rig();
  await signedInKey(r);
  const stuck = r.fences.take("k", "startup");
  if ("refused" in stuck) throw new Error(stuck.refused);
  r.fences.move(stuck, "stuck");
  r.lives.takeSkipped();
  await r.config.updateKey("k", { value: MARKER("org-b") });
  const read = r.lives.read();
  const keys = [{ source: S, key: "k", marker: MARKER("org-b") }];
  await r.lives.reconcile(read, keys, () => true, async () => undefined, (key) => r.fences.of(key)?.kind === "stuck");
  expect(r.lives.takeSkipped()).toBe(false);
  await r.config.updateKey("k", { value: MARKER("org-a") });
  // The owner's re-sign-in takes the stuck name over; its reset moves the old data aside: repaired.
  const attempts = attemptsOf(r, () => fakeFlow(() => ({ files: pair("org-a", "tok-repaired-0123456789abcdefghij"), account: "org-a" })));
  const started = await attempts.start("k");
  await attempts.finish(started.id, CODE);
  expect(r.fences.of("k")).toBeUndefined();
  expect(tokenOf(folderOf(r.root, "k")["credentials.json"]!)).toBe("tok-repaired-0123456789abcdefghij");
  // Cancelled before any reset: stuck again.
  const again = r.fences.take("k", "startup");
  if ("refused" in again) throw new Error(again.refused);
  r.fences.move(again, "stuck");
  const second = await attempts.start("k");
  await attempts.cancel(second.id);
  expect(r.fences.of("k")?.kind).toBe("stuck");
  // A store being retried refuses a new sign-in.
  const unavailable = new (await import("../../src/app/signin-attempts")).SigninAttempts({ ...(attempts as unknown as { deps: object }).deps, unavailable: () => "the sign-ins of Fixture can't be checked right now: try again in a moment" } as never);
  await expect(unavailable.start("j")).rejects.toThrow("can't be checked right now");
});

test("round 3 #2 (M4): a name held for removals in two sources is let go only once both are decided; another source's decision never releases it", async () => {
  const { RemovalHolds } = await import("../../src/app/removal-holds");
  const holds = new RemovalHolds();
  const released: boolean[] = [];
  holds.hold("sub", ["fixture-signin"], (deleted) => released.push(deleted));
  expect(holds.decided("sub", "deleted", "claude-signin")).toBe(false);
  expect(holds.has("sub")).toBe(true);
  expect(holds.decided("sub", "kept", "fixture-signin")).toBe(true);
  expect(released).toEqual([false]);
  holds.hold("two", ["a", "b"], (deleted) => released.push(deleted));
  expect(holds.decided("two", "deleted", "a")).toBe(false);
  expect(holds.decided("two", "kept", "b")).toBe(true);
  expect(released).toEqual([false, true]);
});

test("round 3 #9 (M6): a cancel by key while the key saves says too late", async () => {
  const r = rig();
  let hold!: () => void;
  const held = new Promise<void>((resolve) => { hold = resolve; });
  r.keys.deps.seam = async (point) => { if (point === "stage:manifest") await held; };
  const attempts = attemptsOf(r, () => fakeFlow(() => ({ files: pair("org-a"), account: "org-a" })));
  const started = await attempts.start("k");
  const saving = attempts.finish(started.id, CODE);
  await Bun.sleep(30);
  expect(attempts.cancelKeyFor("k")).toEqual({ tooLate: true });
  hold();
  await saving;
});

test("review E: a synchronous final guard and the journal's unlink run in the same turn (a clock moved by a queued task never lands between them)", async () => {
  const fsp = await import("node:fs/promises");
  const { spyOn } = await import("bun:test");
  const { SigninSaves } = await import("../../src/app/signin-saves");
  let t = 0;
  let nextRead: number | undefined;
  const clock = () => {
    if (nextRead !== undefined) { const value = nextRead; nextRead = undefined; queueMicrotask(() => { t = 20; }); t = value; }
    return t;
  };
  const r = rig();
  const saves = new SigninSaves(clock);
  const journal = join(r.root, "k", ".household-next", "commit.json");
  const issuedAt: number[] = [];
  const realUnlink = fsp.unlink;
  const unlinks = spyOn(fsp, "unlink").mockImplementation(async (path) => { if (String(path) === journal) issuedAt.push(t); return realUnlink(path); });
  try {
    const before = r.keys.deps.seam!;
    r.keys.deps.seam = async (point, key) => {
      if (point === "install:manifest") { saves.close(15); nextRead = 10; }
      return before(point, key);
    };
    const fence = r.fences.take("k", "saving");
    if ("refused" in fence) throw new Error(fence.refused);
    await saves.run((op) => r.commits.commit(op, r.def, "k", checked("org-a"), fence, { present: false })).catch(() => undefined);
    // Issued by the check that passed at 10, in that turn: never at 20, past the deadline (15).
    expect(issuedAt).toEqual([10]);
  } finally { unlinks.mockRestore(); }
});
