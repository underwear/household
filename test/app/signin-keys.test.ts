import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { checkSignin } from "../../src/core/signin-facts";
import type { Life } from "../../src/app/signin-lives";
import { sha256Hex } from "../../src/infra/plain-folder";
import { attemptsOf, CODE, dispatched, drainLeases, fakeFlow, FIXTURE_FACTS, folderOf, LINK, pair, rig, signedInKey, type Rig } from "./signin-kit";

/*
 * The store primitive and its lease slot (p68-design.md §3.3, §3.6, A6 with the final check's M3), lives (§3.2, A8),
 * and attempts (§3.4, A2, O1, O3): over real folders and household.yaml, a fake drain lease and a fake code flow.
 */

const MARKER = (account: string) => `${FIXTURE_FACTS.marker.prefix}${account}`;
const S = FIXTURE_FACTS.id;

/** A key `k` signed in as `account` (an add), and its life minted by a full reload's reconciliation. */
async function signedIn(r: Rig, key = "k", account = "org-a"): Promise<Life> {
  const fence = r.fences.take(key, "saving");
  if ("refused" in fence) throw new Error(fence.refused);
  const checked = checkSignin(FIXTURE_FACTS, { files: pair(account), account }, { secrets: [], prefixes: [] });
  if ("refused" in checked) throw new Error(checked.refused);
  await r.saves.run((op) => r.commits.commit(op, r.def, key, checked, fence, { present: false }));
  r.fences.release(fence);
  await reconcile(r);
  return r.lives.of(S, key)!;
}

async function reconcile(r: Rig): Promise<void> {
  const read = r.lives.read();
  const keys = (await r.config.load()).keys.filter((each) => each.value.startsWith(FIXTURE_FACTS.marker.prefix)).map((each) => ({ source: S, key: each.name, marker: each.value }));
  await r.lives.reconcile(read, keys, (key) => r.fences.of(key) !== undefined, (key) => r.commits.withheld(r.def, key));
}

/** A drain lease as the plugin host makes one: ending it calls its owner's `onEnd`. */
function drain() {
  const made: { ended: boolean; end(): void }[] = [];
  return {
    made,
    take: (onEnd: () => void) => { const lease = { ended: false, end: () => { if (lease.ended) return; lease.ended = true; onEnd(); } }; made.push(lease); return lease; },
  };
}

test("lives: minted only by reconciliation, never over a fenced or suspended name, a marker changed by hand revokes, and a skipped name wakes the next reload", async () => {
  const r = rig();
  const life = await signedIn(r);
  expect(life).toMatchObject({ state: "live", marker: MARKER("org-a"), rev: 1 });
  expect(life.withheld).toBeUndefined();
  // A hand edit of the marker: the old life revoked, the new marker's life withheld (its pair names org-a).
  await r.config.updateKey("k", { value: MARKER("org-b") });
  await reconcile(r);
  const next = r.lives.of(S, "k")!;
  expect([life.state, next.id === life.id, next.withheld]).toEqual(["revoked", false, "mismatch"]);
  // Fenced: skipped, said for the next reload.
  await r.config.updateKey("k", { value: MARKER("org-a") });
  const fence = r.fences.take("k", "adding");
  await reconcile(r);
  expect(r.lives.of(S, "k")!.id).toBe(next.id);
  expect(r.lives.takeSkipped()).toBe(true);
  r.fences.release(fence as never);
  // Changed since the read (a suspension meanwhile): skipped too.
  const read = r.lives.read();
  r.lives.suspend(S, "k", "removal-1");
  await r.lives.reconcile(read, [{ source: S, key: "k", marker: MARKER("org-a") }], () => false, async () => undefined);
  expect(r.lives.of(S, "k")!.state).toBe("suspended");
  expect(r.lives.resume(S, "k", "another")).toBe(false);
  expect(r.lives.resume(S, "k", "removal-1")).toBe(true);
});

test("publication by revision: only the current life and revision of a live, unwithheld key may be served", async () => {
  const r = rig();
  const life = await signedIn(r);
  expect(r.lives.publishable(S, "k", life.id, life.rev)).toBe(true);
  const before = life.rev;
  r.lives.bump(S, "k", "pending");
  expect(r.lives.publishable(S, "k", life.id, before)).toBe(false);
  expect(r.lives.publishable(S, "k", life.id, life.rev)).toBe(false); // withheld
  r.lives.bump(S, "k", null);
  expect(r.lives.publishable(S, "k", life.id, life.rev)).toBe(true);
  expect(r.lives.publishable(S, "k", "forged", life.rev)).toBe(false);
});

test("a read is bound to its life and revision: a promotion meanwhile makes it stale (busy), a revoked life refuses it", async () => {
  const r = rig();
  const life = await signedIn(r);
  expect(await r.keys.read(S, "k", life.id, "credentials.json")).toEqual({ text: pair("org-a")["credentials.json"], rev: life.rev });
  await expect(r.keys.read(S, "k", life.id, "../household.yaml")).rejects.toThrow("not one of its sign-in's files");
  r.lives.revoke(S, "k");
  await expect(r.keys.read(S, "k", life.id, "credentials.json")).rejects.toThrow("its sign-in changed");
});

test("leases: one holder; the two-phase guard dispatches once however often it is asked; an exchange lease's first command must dispatch; a dispatched one dispatches no second", async () => {
  const r = rig();
  const life = await signedIn(r);
  const d = drain();
  const lease = r.keys.lease(S, "k", life.id, d.take)!;
  expect(lease).toBeDefined();
  expect(r.keys.lease(S, "k", life.id, d.take)).toBeUndefined();
  expect(r.keys.execGuard(lease, ["cat", "x"], false, () => true)).toEqual({ refused: expect.stringContaining("first command") });
  const guard = r.keys.execGuard(lease, ["fixture", "exchange"], true, () => true) as { still(): boolean; settle(unrun: boolean): void };
  // The runtime asks twice (its precheck, then at spawn): both pass, one dispatch.
  expect([guard.still(), guard.still()]).toEqual([true, true]);
  expect(r.keys.holderOf(S, "k")).toBe("dispatched");
  expect(r.keys.execGuard(lease, ["fixture", "exchange"], true, () => true)).toEqual({ refused: expect.stringContaining("one exchange") });
  expect((r.keys.execGuard(lease, ["cat", "x"], false, () => true) as { still(): boolean }).still()).toBe(true);
  // A late end of an earlier holder never releases a successor.
  (lease as { end(): void }).end();
  const second = r.keys.lease(S, "k", life.id, d.take)!;
  (lease as { end(): void }).end();
  expect(r.keys.holderOf(S, "k")).toBe("provisional");
  void second;
});

test("an exchange whose command was never spawned (unrun) takes its dispatch back; a fence or a candidate at spawn refuses it", async () => {
  const r = rig();
  const life = await signedIn(r);
  const d = drain();
  const lease = r.keys.lease(S, "k", life.id, d.take)!;
  const guard = r.keys.execGuard(lease, ["fixture", "exchange"], true, () => true) as { still(): boolean; settle(unrun: boolean): void };
  expect(guard.still()).toBe(true);
  guard.settle(true);
  expect(r.keys.holderOf(S, "k")).toBe("provisional");
  const again = r.keys.execGuard(lease, ["fixture", "exchange"], true, () => true) as { still(): boolean };
  const fence = r.fences.take("k", "adding");
  expect(again.still()).toBe(false);
  r.fences.release(fence as never);
  expect(again.still()).toBe(true);
  // Its run ended before spawn: refused.
  const other = rig();
  const otherLife = await signedIn(other);
  const l2 = other.keys.lease(S, "k", otherLife.id, drain().take)!;
  expect((other.keys.execGuard(l2, ["fixture", "exchange"], true, () => false) as { still(): boolean }).still()).toBe(false);
});

test("the narrow right: a dispatched holder writes its candidate (the value withheld at once), then promotes it; another account's is rejected with a verdict bound to it", async () => {
  const r = rig();
  const life = await signedIn(r);
  const lease = r.keys.lease(S, "k", life.id, drain().take)!;
  const rotated = JSON.stringify({ token: "tok-rotated-0123456789abcdefghijk", refresh: "ref-rot" });
  // Provisional: no candidate.
  await expect(r.keys.writeCandidate(S, "k", life.id, rotated, lease)).rejects.toThrow("dispatched exchange");
  (r.keys.execGuard(lease, ["fixture", "exchange"], true, () => true) as { still(): boolean }).still();
  // A removal undecided meanwhile (suspended): the candidate is still written (A6)…
  r.lives.suspend(S, "k", "removal-1");
  await r.keys.writeCandidate(S, "k", life.id, rotated, lease);
  expect(r.lives.of(S, "k")!.withheld).toBe("pending");
  const candidate = (await r.keys.candidate(S, "k", life.id))!;
  expect(candidate.digest).toBe(sha256Hex(rotated));
  // …and the promotion waits until the removal is decided (refused: resumed).
  const promoting = r.keys.promote(S, "k", life.id, candidate.digest, { account: "org-a" }, lease);
  await Bun.sleep(150);
  expect(folderOf(r.root, "k")["credentials.json"]).toBe(pair("org-a")["credentials.json"]);
  r.lives.resume(S, "k", "removal-1");
  await promoting;
  expect(folderOf(r.root, "k")).toEqual({ ...pair("org-a"), "credentials.json": rotated });
  expect(r.lives.of(S, "k")!.withheld).toBeUndefined();
  // Another account's: rejected, bound to its digest; the key ended.
  const s = rig();
  const l = await signedIn(s);
  const lease2 = s.keys.lease(S, "k", l.id, drain().take)!;
  (s.keys.execGuard(lease2, ["fixture", "exchange"], true, () => true) as { still(): boolean }).still();
  await s.keys.writeCandidate(S, "k", l.id, rotated, lease2);
  await expect(s.keys.promote(S, "k", l.id, sha256Hex(rotated), { account: "org-b" }, lease2)).rejects.toThrow("another account's");
  await s.keys.reject(S, "k", l.id, sha256Hex(rotated), lease2);
  expect(s.lives.of(S, "k")!.withheld).toBe("foreign");
  expect((await s.keys.candidate(S, "k", l.id))!.verdict).toBe("foreign");
  await expect(s.keys.promote(S, "k", l.id, sha256Hex(rotated), { account: "org-a" }, lease2)).rejects.toThrow();
});

test("a revoked life ends its holder and refuses every write of it (a late verdict after a reset included)", async () => {
  const r = rig();
  const life = await signedIn(r);
  const lease = r.keys.lease(S, "k", life.id, drain().take)! as { ended: boolean };
  (r.keys.execGuard(lease, ["fixture", "exchange"], true, () => true) as { still(): boolean }).still();
  await r.keys.writeCandidate(S, "k", life.id, JSON.stringify({ token: "tok-x-0123456789abcdefghijklmnopq", refresh: "r" }), lease);
  r.lives.revoke(S, "k");
  expect(lease.ended).toBe(true);
  await expect(r.keys.reject(S, "k", life.id, "0".repeat(64), lease)).rejects.toThrow();
});

test("M3: a verify-only lease exists only while a candidate waits, runs only the reviewed status command, never an exchange, and promotes only that candidate", async () => {
  const r = rig();
  const life = await signedIn(r);
  expect(r.keys.verifyLease(S, "k", life.id, drain().take)).toBeUndefined();
  const lease = r.keys.lease(S, "k", life.id, drain().take)! as { end(): void };
  (r.keys.execGuard(lease, ["fixture", "exchange"], true, () => true) as { still(): boolean }).still();
  const rotated = JSON.stringify({ token: "tok-pending-0123456789abcdefghijk", refresh: "r" });
  await r.keys.writeCandidate(S, "k", life.id, rotated, lease);
  lease.end(); // cut before its status (a restart's case, in this run)
  // A normal exchange is refused while the candidate waits.
  expect(r.keys.lease(S, "k", life.id, drain().take)).toBeUndefined();
  const digest = sha256Hex(rotated);
  const verify = r.keys.verifyLease(S, "k", life.id, drain().take)!;
  expect(r.keys.execGuard(verify, ["fixture", "exchange"], true, () => true)).toEqual({ refused: expect.stringContaining("never runs an exchange") });
  expect(r.keys.execGuard(verify, ["sh", "-c", "exchange"], false, () => true)).toEqual({ refused: expect.stringContaining("only the status check") });
  expect((r.keys.execGuard(verify, ["fixture", "status"], false, () => true) as { still(): boolean }).still()).toBe(true);
  await expect(r.keys.writeCandidate(S, "k", life.id, rotated, verify)).rejects.toThrow();
  await expect(r.keys.promote(S, "k", life.id, "1".repeat(64), { account: "org-a" }, verify)).rejects.toThrow();
  await r.keys.promote(S, "k", life.id, digest, { account: "org-a" }, verify);
  expect(folderOf(r.root, "k")["credentials.json"]).toBe(rotated);
});

test("M3 across a restart: a pending candidate's new life is withheld (no value, no exchange) and takes a verify-only lease; a foreign verdict takes precedence", async () => {
  const r = rig();
  const life = await signedIn(r);
  const lease = r.keys.lease(S, "k", life.id, drain().take)!;
  (r.keys.execGuard(lease, ["fixture", "exchange"], true, () => true) as { still(): boolean }).still();
  const rotated = JSON.stringify({ token: "tok-pending-0123456789abcdefghijk", refresh: "r" });
  await r.keys.writeCandidate(S, "k", life.id, rotated, lease);
  const next = rig(r.dir);
  await next.commits.recover(next.def);
  await reconcile(next);
  const minted = next.lives.of(S, "k")!;
  expect(minted.withheld).toBe("pending");
  expect(next.lives.publishable(S, "k", minted.id, minted.rev)).toBe(false);
  expect(next.keys.lease(S, "k", minted.id, drain().take)).toBeUndefined();
  expect(next.keys.verifyLease(S, "k", minted.id, drain().take)).toBeDefined();
});

test("a sign-in's reservation ends a provisional lease at once and waits for a dispatched one (phase renewal), then boots", async () => {
  const r = rig();
  const life = await signedIn(r);
  const provisional = r.keys.lease(S, "k", life.id, drain().take)! as { ended: boolean };
  const release = await r.keys.reserve(S, "k", "a1", new AbortController().signal);
  expect(provisional.ended).toBe(true);
  expect(r.keys.holderOf(S, "k")).toBe("attempt");
  release();
  const dispatched = r.keys.lease(S, "k", life.id, drain().take)! as { end(): void };
  (r.keys.execGuard(dispatched, ["fixture", "exchange"], true, () => true) as { still(): boolean }).still();
  let told = false;
  const reserving = r.keys.reserve(S, "k", "a2", new AbortController().signal, () => { told = true; });
  await Bun.sleep(30);
  expect([told, r.keys.holderOf(S, "k")]).toEqual([true, "dispatched"]);
  dispatched.end();
  (await reserving)();
});

test("whenFree: VM places released before the wait (the caller's), resolves once the slot is free and the life live, or the life gone", async () => {
  const r = rig();
  const life = await signedIn(r);
  const release = await r.keys.reserve(S, "k", "a1", new AbortController().signal);
  let free = false;
  const waiting = r.keys.whenFree(S, "k", life.id).then(() => { free = true; });
  await Bun.sleep(20);
  expect(free).toBe(false);
  release();
  await waiting;
  expect(free).toBe(true);
  r.lives.revoke(S, "k");
  await r.keys.whenFree(S, "k", life.id);
});

// ---- attempts --------------------------------------------------------------------------------------------------

test("an attempt: its fence and reservation from begin; the link by its pin; the code's shape; the answer checked; the key added; everything let go", async () => {
  const r = rig();
  const flow = fakeFlow(() => ({ files: pair("org-a"), account: "org-a", plan: "pro" }));
  const saved: string[] = [];
  const attempts = attemptsOf(r, () => flow, (key) => saved.push(key));
  const pending = await attempts.start("k");
  expect(pending.url).toBe(LINK);
  expect(r.fences.of("k")?.kind).toBe("attempt");
  expect(r.keys.holderOf(S, "k")).toBe("attempt");
  await expect(attempts.finish(pending.id, "short")).rejects.toThrow("not the code");
  const account = await attempts.finish(pending.id, CODE);
  expect(account).toEqual({ orgId: "org-a", email: "owner@example.org", orgName: "Example Org" });
  expect(flow.finishes).toEqual([CODE]);
  expect(saved).toEqual(["k"]);
  expect(folderOf(r.root, "k")).toEqual(pair("org-a"));
  expect([r.fences.of("k"), r.keys.holderOf(S, "k")]).toEqual([undefined, undefined]);
});

test("A2/O1/O3: a sign-in of a present key runs to its checked result first; another account's is refused before the reset (old sign-in untouched); its own resets then adds", async () => {
  const r = rig();
  await signedIn(r);
  const before = folderOf(r.root, "k");
  const other = attemptsOf(r, () => fakeFlow(() => ({ files: pair("org-b"), account: "org-b" })));
  const started = await other.start("k");
  await expect(other.finish(started.id, CODE)).rejects.toThrow("of another account than key 'k'");
  expect(folderOf(r.root, "k")).toEqual(before);
  const fresh = pair("org-a", "tok-fresh-0123456789abcdefghijklmn");
  const same = attemptsOf(r, () => fakeFlow(() => ({ files: fresh, account: "org-a" })));
  const again = await same.start("k");
  await same.finish(again.id, CODE);
  expect(folderOf(r.root, "k")).toEqual(fresh);
});

test("an attempt's link that is not the pin's, an answer that echoes the code, or a flow that throws: nothing saved, in core's words only", async () => {
  const r = rig();
  const bad = attemptsOf(r, () => fakeFlow(() => ({}), () => `Open ${LINK.replace("login.", "evil.")}`));
  await expect(bad.start("k")).rejects.toThrow("not where this sign-in goes");
  expect(r.fences.of("k")).toBeUndefined();
  const echo = attemptsOf(r, () => fakeFlow(() => ({ files: pair("abcdefgh"), account: "abcdefgh" })));
  const p = await echo.start("k");
  await expect(echo.finish(p.id, "CODE-abcdefgh-12345678")).rejects.toThrow("repeated its code or a token");
  const throwing = attemptsOf(r, () => ({ start: async () => ({ prompt: LINK }), finish: async () => { throw new Error(`token sk-secret-${CODE}`); } }));
  const t = await throwing.start("k");
  const said = await throwing.finish(t.id, CODE).catch((error: Error) => error.message);
  expect(said).toBe("the sign-in did not finish; nothing was saved");
  const refused = attemptsOf(r, () => ({ start: async () => ({ prompt: LINK }), finish: async () => { throw Object.assign(new Error("x"), { signinRefused: "code-rejected" }); } }));
  const c = await refused.start("k");
  expect(await refused.finish(c.id, CODE).catch((error: Error) => error.message)).toContain("the code was not accepted");
  expect(existsSync(join(r.root, "k"))).toBe(false);
});

test("client attempt ids: a cancel by the client's id before the start answers ends it; the id is never started again", async () => {
  const r = rig();
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const attempts = attemptsOf(r, () => ({ start: async (attempt) => { await gate; if (attempt.signal.aborted) throw new Error("aborted"); return { prompt: LINK }; }, finish: async () => ({}) }));
  const starting = attempts.start("k", "client-attempt-1");
  await attempts.cancel("client-attempt-1");
  open();
  await expect(starting).rejects.toThrow();
  expect(r.fences.of("k")).toBeUndefined();
  await expect(attempts.start("k", "client-attempt-1")).rejects.toThrow("started or cancelled already");
  // A cancel by an id not seen yet: that POST never starts.
  await attempts.cancel("client-attempt-2");
  await expect(attempts.start("k", "client-attempt-2")).rejects.toThrow("started or cancelled already");
});

test("fences across operations: an add or another source's begin is refused while an attempt holds the name; a removal ends the attempt; once saving, a removal is refused", async () => {
  const r = rig();
  let release!: () => void;
  const finishing = new Promise<void>((resolve) => { release = resolve; });
  const attempts = attemptsOf(r, () => ({ start: async () => ({ prompt: LINK }), finish: async () => { await finishing; return { files: pair("org-a"), account: "org-a" }; } }));
  const first = await attempts.start("k");
  expect(r.fences.addRefusal("k")).toContain("a sign-in of key 'k' is under way");
  expect(r.fences.foreignRefusal("k", "codex-chatgpt")).toContain("under way");
  // A removal (another owner action) ends it.
  const removal = r.fences.take("k", "removing");
  expect("refused" in removal).toBe(false);
  expect(attempts.waitingFor("k")).toBeUndefined();
  r.fences.release(removal as never);
  const second = await attempts.start("k");
  const saving = attempts.finish(second.id, CODE);
  await Bun.sleep(20);
  release();
  await saving;
  void first;
  // While saving, the removal is refused (tested with a save held open).
  const s = rig();
  let hold!: () => void;
  const held = new Promise<void>((resolve) => { hold = resolve; });
  s.keys.deps.seam = async (point) => { if (point === "stage:manifest") await held; };
  const a = attemptsOf(s, () => fakeFlow(() => ({ files: pair("org-a"), account: "org-a" })));
  const p = await a.start("k");
  const done = a.finish(p.id, CODE);
  await Bun.sleep(30);
  expect(s.fences.take("k", "removing")).toEqual({ refused: "key 'k' is still being saved: try again in a moment" });
  hold();
  await done;
});

test("core: leaseHolds tells a dispatched holder of a live life apart from a provisional lease, an ended one and a revoked life", async () => {
  const r = rig();
  const life = await signedInKey(r, "k");
  const provisional = r.keys.lease(S, "k", life.id, drainLeases())! as { end(): void };
  expect(r.keys.leaseHolds(S, "k", life.id, provisional)).toBe(false);
  provisional.end();
  const lease = dispatched(r, "k", life.id);
  expect(r.keys.leaseHolds(S, "k", life.id, lease)).toBe(true);
  expect(r.keys.leaseHolds(S, "k", "another-life", lease)).toBe(false);
  r.lives.revoke(S, "k");
  expect(r.keys.leaseHolds(S, "k", life.id, lease)).toBe(false);
  lease.end();
  expect(r.keys.leaseHolds(S, "k", life.id, lease)).toBe(false);
});
