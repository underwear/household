import { expect, test } from "bun:test";
import type { SourceOut } from "../../src/plugin-api";
import { ChatgptKeeper, INTERVAL_MS, MAX_RETRY_MS, refreshDueAt, RETRY_MS, type KeeperDeps } from "../../src/plugins/codex-chatgpt/keeper";
import { storeOf, USABLE_MARGIN_MS } from "../../src/plugins/codex-chatgpt/facts";
import { ACCOUNT, accessOf, FakeClock, fakeContext, fakeOut, FakeStore, outLog, refOf, settle, storeText, vmScript } from "./codex-chatgpt-kit";
import type { PluginContext } from "../../src/plugin-api";

/*
 * The ChatGPT keeper (P6.9) on a store with core's rules in small: P6.4's cadence (due a day before expiry or 8 days
 * after the last refresh, a 60 s look, 30 s doubling backoff to 30 min, a lapsed token renewed at once), the first-look
 * rule, one renewal at a time, the exchange dispatched once under the key's lease, the rotated store quarantined and
 * decided by its claims, a candidate left waiting decided under a verify lease with no VM.
 */

const DAY = 86_400_000;

function rig(stores: Record<string, string | undefined>, exchange?: KeeperDeps["exchange"]) {
  const clock = new FakeClock();
  const script = vmScript();
  const lines: string[] = [];
  const map = new Map(Object.entries(stores).map(([key, text]) => [key, new FakeStore(key, text)] as const));
  const { ctx, abort, vms, marks } = fakeContext(clock, map, script, lines);
  const keeper = new ChatgptKeeper({ ctx, source: "codex-chatgpt", now: () => clock.now, ...(exchange ? { exchange } : {}) });
  const log = outLog();
  const { out, commit } = fakeOut(log);
  const keep = () => keeper.keep(1, [...map.keys()].map((key) => refOf(key)), out);
  return { clock, script, lines, stores: map, keeper, log, out, commit, keep, abort, vms, marks };
}

/** A store that is due (its token runs out in 12 hours) and one Codex rotates it into (10 days more). */
const dueStore = (clock: FakeClock) => storeText({ expiresAt: clock.now + 12 * 3_600_000, issuedAt: clock.now - 9 * DAY });
const fresh = (clock: FakeClock) => (input: string) => { void input; return storeText({ expiresAt: clock.now + 10 * DAY, issuedAt: clock.now, lastRefreshAt: clock.now }); };

test("the first look publishes the usable token with its cutoff and revision, and renews nothing before the reload is over", async () => {
  const clock = new FakeClock();
  const text = dueStore(clock);
  const r = rig({ chatgpt: text });
  r.clock.now = clock.now;
  r.script.rotate = fresh(r.clock);
  await r.keep();
  expect(r.log.published).toEqual([{ key: "chatgpt", token: accessOf(text), rev: 1, expiresAt: storeOf(text)!.expiresAt - USABLE_MARGIN_MS }]);
  await settle();
  expect(r.script.booted).toBe(0);
  // The reload's end: the due renewal runs, its exchange dispatched once under the lease, the result promoted.
  r.commit();
  await settle();
  await r.keeper.idle();
  await settle();
  expect(r.script.ran.filter((each) => each.dispatch)).toHaveLength(1);
  expect(r.script.ran.find((each) => each.dispatch)!.stdin).toBe(text);
  expect(r.stores.get("chatgpt")!.promoted).toBe(1);
  expect(r.script.closed).toBe(r.script.booted);
  const renewed = r.stores.get("chatgpt")!.text!;
  expect(renewed).not.toBe(text);
  expect(r.log.published.at(-1)).toMatchObject({ key: "chatgpt", token: accessOf(renewed), rev: 3 });
  expect(r.log.renewing).toContain("chatgpt");
});

test("a store not due boots nothing; its next look is at its due time or a minute, whichever is first", async () => {
  const r = rig({});
  const text = storeText({ expiresAt: r.clock.now + 9 * DAY, issuedAt: r.clock.now - DAY });
  r.stores.set("chatgpt", new FakeStore("chatgpt", text));
  await r.keep();
  r.commit();
  await settle();
  expect(r.script.booted).toBe(0);
  expect(r.clock.pending()[0]).toBe(INTERVAL_MS);
  expect(refreshDueAt(storeOf(text)!)).toBe(storeOf(text)!.expiresAt - DAY);
});

test("a failed renewal backs off 30 s, doubling, up to 30 min; its current token stays in use and is said so", async () => {
  const r = rig({});
  r.stores.set("chatgpt", new FakeStore("chatgpt", dueStore(r.clock)));
  r.script.rotate = () => undefined; // Codex writes nothing: failed
  await r.keep();
  r.commit();
  await settle();
  await r.keeper.idle();
  expect(r.keeper.failure(refOf("chatgpt"))).toMatchObject({ count: 1, retryAt: r.clock.now + RETRY_MS });
  expect(r.lines.at(-1)).toBe("ChatGPT sign-in 'chatgpt': renewal failed; its current token stays in use, next try in 30 s");
  await r.clock.advance(RETRY_MS);
  await r.keeper.idle();
  expect(r.keeper.failure(refOf("chatgpt"))!.count).toBe(2);
  expect(r.lines.at(-1)).toContain("next try in 1 min");
  for (let i = 0; i < 10; i++) { await r.clock.advance(MAX_RETRY_MS); await r.keeper.idle(); }
  expect(r.keeper.failure(refOf("chatgpt"))!.retryAt - r.clock.now).toBeLessThanOrEqual(MAX_RETRY_MS);
  expect(r.lines.at(-1)).toContain("next try in 30 min");
});

test("a renewal that comes back for another account is rejected: kept aside, the key ended, said once", async () => {
  const r = rig({});
  r.stores.set("chatgpt", new FakeStore("chatgpt", dueStore(r.clock)));
  r.script.rotate = () => storeText({ expiresAt: r.clock.now + 10 * DAY, account: "someone-else" });
  await r.keep();
  r.commit();
  await settle();
  await r.keeper.idle();
  await settle();
  const store = r.stores.get("chatgpt")!;
  expect(store.rejected).toBe(1);
  expect(store.promoted).toBe(0);
  expect(r.log.ended).toEqual(["chatgpt"]);
  expect(r.lines.filter((line) => line.includes("another account"))).toHaveLength(1);
});

test("a candidate left waiting at a start is decided by its claims under a verify lease, after the reload: no VM", async () => {
  const r = rig({});
  const store = new FakeStore("chatgpt", dueStore(r.clock));
  const rotated = storeText({ expiresAt: r.clock.now + 10 * DAY, account: ACCOUNT });
  store.candidateText = rotated;
  r.stores.set("chatgpt", store);
  await r.keep();
  expect(r.log.published).toEqual([]);
  r.commit();
  await settle();
  await r.keeper.idle();
  await settle();
  expect(r.script.booted).toBe(0);
  expect(store.promoted).toBe(1);
  expect(r.log.published.at(-1)).toMatchObject({ token: accessOf(rotated) });
});

test("a lease refused closes the renewal's VM before it waits for the key, then boots again", async () => {
  const r = rig({});
  const store = new FakeStore("chatgpt", dueStore(r.clock));
  store.refuseLeases = 1;
  r.stores.set("chatgpt", store);
  r.script.rotate = fresh(r.clock);
  await r.keep();
  r.commit();
  await drain(r);
  // Waited for outside the worker (M1), then asked for again once the key is free.
  await drain(r);
  expect(r.script.booted).toBe(2);
  expect(r.script.closed).toBe(2);
  expect(store.promoted).toBe(1);
});

test("two keys due renew one at a time (one VM up at once)", async () => {
  const r = rig({});
  r.stores.set("a", new FakeStore("a", dueStore(r.clock)));
  r.stores.set("b", new FakeStore("b", dueStore(r.clock)));
  let release!: () => void;
  r.script.hold = new Promise<void>((resolve) => { release = resolve; });
  r.script.rotate = fresh(r.clock);
  await r.keep();
  r.commit();
  await settle();
  expect(r.script.booted).toBe(1);
  release();
  await r.keeper.idle();
  await settle();
  expect(r.script.booted).toBe(2);
  expect(r.stores.get("a")!.promoted + r.stores.get("b")!.promoted).toBe(2);
});

test("a token this keeper published that ran out during a backoff is withdrawn and renewed at once", async () => {
  const r = rig({});
  const text = storeText({ expiresAt: r.clock.now + 40_000, issuedAt: r.clock.now - 9 * DAY });
  r.stores.set("chatgpt", new FakeStore("chatgpt", text));
  r.script.rotate = () => undefined;
  await r.keep();
  r.commit();
  await settle();
  await r.keeper.idle();
  expect(r.keeper.failure(refOf("chatgpt"))!.count).toBe(1);
  const booted = r.script.booted;
  r.script.rotate = fresh(r.clock);
  // Its cutoff (expiry less the margin) comes before the 30 s backoff ends: withdrawn then, renewed at once.
  await r.clock.advance(15_000);
  await r.keeper.idle();
  await settle();
  expect(r.log.withdrawn.map((each) => each.key)).toContain("chatgpt");
  expect(r.script.booted).toBe(booted + 1);
  expect(r.stores.get("chatgpt")!.promoted).toBe(1);
});

// ---- ported from P6.4's renewal suite (codex-renewals.test.ts), on core's store -------------------------------------------

const HOUR = 3_600_000;
/** Everything under way settled: the worker idle, the keepers' looks done. */
async function drain(r: ReturnType<typeof rig>) { await settle(); await r.keeper.idle(); await settle(); }
const dispatches = (r: ReturnType<typeof rig>) => r.script.ran.filter((each) => each.dispatch).length;

test("refreshDueAt: a day before expiry, half the lifetime of a short-lived token, or 8 days after the last refresh, whichever is first", () => {
  const now = Date.parse("2027-01-10T08:00:00Z");
  expect(refreshDueAt({ expiresAt: now + 10 * DAY })).toBe(now + 9 * DAY);
  expect(refreshDueAt({ expiresAt: now + 10 * DAY, issuedAt: now })).toBe(now + 9 * DAY);
  // A token living 6 hours: due at half of it.
  expect(refreshDueAt({ expiresAt: now + 6 * HOUR, issuedAt: now })).toBe(now + 3 * HOUR);
  // Its last refresh 8 days ago comes first.
  expect(refreshDueAt({ expiresAt: now + 10 * DAY, issuedAt: now, lastRefreshAt: now - 8 * DAY })).toBe(now);
  // An issue time after the expiry (no lifetime to halve): a day before expiry.
  expect(refreshDueAt({ expiresAt: now + 10 * DAY, issuedAt: now + 11 * DAY })).toBe(now + 9 * DAY);
});

test("a reload that failed or was replaced: its keeper asks for no renewal, ever", async () => {
  const r = rig({});
  r.stores.set("chatgpt", new FakeStore("chatgpt", dueStore(r.clock)));
  await r.keep();
  r.commit(false);
  await drain(r);
  await r.clock.advance(2 * HOUR);
  await drain(r);
  expect(r.script.booted).toBe(0);
});

test("no store, one of another account, or a ref without a life: no token, and nothing is ever sent to a VM", async () => {
  const r = rig({});
  r.stores.set("none", new FakeStore("none", undefined));
  r.stores.set("other", new FakeStore("other", storeText({ expiresAt: r.clock.now - HOUR, account: "someone-else" })));
  await r.keep();
  r.commit();
  await drain(r);
  await r.clock.advance(HOUR);
  await drain(r);
  expect(r.script.booted).toBe(0);
  expect(r.log.published).toEqual([]);
  // Not signed in here: said once, never "ended"; another account's store: ended, said once.
  expect(r.lines.filter((line) => line.includes("'none' is not signed in on this Household"))).toHaveLength(1);
  expect(r.log.ended).toEqual(["other"]);
  expect(r.lines.filter((line) => line.includes("'other': its sign-in data doesn't match the key"))).toHaveLength(1);
  // A ref core handed without a life (no stored source's): ignored.
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(2, [{ target: "key", key: "none", account: ACCOUNT }], out);
  commit();
  await drain(r);
  expect([log.published, log.withdrawn, r.script.booted]).toEqual([[], [], 0]);
});

test("an hour on a fresh token exchanges nothing; a token near its expiry is renewed exactly once, its new token published", async () => {
  const r = rig({});
  r.stores.set("chatgpt", new FakeStore("chatgpt", storeText({ expiresAt: r.clock.now + 10 * DAY, issuedAt: r.clock.now })));
  r.script.rotate = fresh(r.clock);
  await r.keep();
  r.commit();
  for (let i = 0; i < 6; i++) { await r.clock.advance(10 * 60_000); await drain(r); }
  expect(r.script.booted).toBe(0);
  // Near its expiry now (edited from outside: read at the next look).
  r.stores.get("chatgpt")!.text = storeText({ expiresAt: r.clock.now + 2 * HOUR, issuedAt: r.clock.now - 9 * DAY });
  await r.clock.advance(INTERVAL_MS);
  await drain(r);
  await r.clock.advance(INTERVAL_MS);
  await drain(r);
  expect(dispatches(r)).toBe(1);
  expect(r.log.published.at(-1)!.token).toBe(accessOf(r.stores.get("chatgpt")!.text!));
});

test("the backoff outlives the keeper that asked: one started by the next reload does not retry at once", async () => {
  const r = rig({});
  r.stores.set("chatgpt", new FakeStore("chatgpt", dueStore(r.clock)));
  await r.keep();
  r.commit();
  await drain(r);
  expect(r.keeper.failure(refOf("chatgpt"))!.count).toBe(1);
  const booted = r.script.booted;
  // The next reload's keeper, in force at once: it sees the backoff, boots nothing until it ends.
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(2, [refOf("chatgpt")], out);
  commit();
  await drain(r);
  await r.clock.advance(RETRY_MS - 1000);
  await drain(r);
  expect(r.script.booted).toBe(booted);
  await r.clock.advance(1000);
  await drain(r);
  expect(r.script.booted).toBe(booted + 1);
  expect(r.keeper.failure(refOf("chatgpt"))!.count).toBe(2);
});

test("once Household is stopping (the activation's signal) nothing is renewed and no failure is said", async () => {
  const r = rig({});
  r.stores.set("chatgpt", new FakeStore("chatgpt", dueStore(r.clock)));
  await r.keep();
  r.abort.abort();
  r.commit();
  await drain(r);
  await r.clock.advance(HOUR);
  await drain(r);
  expect(r.script.booted).toBe(0);
  expect(r.lines.filter((line) => line.includes("failed"))).toEqual([]);
});

test("two due keys keep their own cutoffs while they renew one after the other", async () => {
  const r = rig({});
  const a = storeText({ expiresAt: r.clock.now + 2 * HOUR, issuedAt: r.clock.now - 9 * DAY });
  const b = storeText({ expiresAt: r.clock.now + 5 * HOUR, issuedAt: r.clock.now - 9 * DAY });
  r.stores.set("a", new FakeStore("a", a));
  r.stores.set("b", new FakeStore("b", b));
  await r.keep();
  expect(r.log.published.map(({ key, expiresAt }) => [key, expiresAt])).toEqual([
    ["a", storeOf(a)!.expiresAt - USABLE_MARGIN_MS],
    ["b", storeOf(b)!.expiresAt - USABLE_MARGIN_MS],
  ]);
});

test("H1: a store that changed into another account's while the VM booted is never sent", async () => {
  const r = rig({});
  const store = new FakeStore("chatgpt", dueStore(r.clock));
  r.stores.set("chatgpt", store);
  let boot!: () => void;
  r.script.bootHold = new Promise<void>((resolve) => { boot = resolve; });
  await r.keep();
  r.commit();
  await settle();
  store.text = storeText({ expiresAt: r.clock.now + HOUR, account: "someone-else" });
  boot();
  await drain(r);
  expect(dispatches(r)).toBe(0);
  expect(r.script.closed).toBe(r.script.booted);
});

test("a removal while the VM boots (its life gone) gives the renewal up: no lease, no dispatch, the late VM closed, nothing said", async () => {
  const r = rig({});
  const store = new FakeStore("chatgpt", dueStore(r.clock));
  r.stores.set("chatgpt", store);
  let boot!: () => void;
  r.script.bootHold = new Promise<void>((resolve) => { boot = resolve; });
  await r.keep();
  r.commit();
  await settle();
  store.life = false;
  boot();
  await drain(r);
  expect([dispatches(r), r.script.booted, r.script.closed]).toEqual([0, 1, 1]);
  expect(r.lines).toEqual([]);
  // Its keeper stops quietly from then on (a new life brings a new keep).
  await r.clock.advance(2 * HOUR);
  await drain(r);
  expect([r.script.booted, r.lines]).toEqual([1, []]);
});

test("a stop that comes while the store is being looked at: no VM boots for it", async () => {
  const r = rig({});
  const store = new FakeStore("chatgpt", dueStore(r.clock));
  r.stores.set("chatgpt", store);
  await r.keep();
  // The renewal's own read (before any VM) stalls; the stop comes meanwhile.
  let release!: () => void;
  store.readStall = new Promise<void>((resolve) => { release = resolve; });
  r.commit();
  await settle();
  r.abort.abort();
  release();
  await drain(r);
  expect(r.script.booted).toBe(0);
});

test("a store with no usable token that is repaired from outside is published at the next look, nothing sent for it", async () => {
  const r = rig({});
  const store = new FakeStore("chatgpt", storeText({ expiresAt: r.clock.now - HOUR }));
  r.stores.set("chatgpt", store);
  await r.keep();
  r.commit();
  await drain(r);
  expect(r.keeper.failure(refOf("chatgpt"))!.count).toBe(1);
  const dispatched = dispatches(r);
  store.text = storeText({ expiresAt: r.clock.now + 10 * DAY, issuedAt: r.clock.now });
  await r.clock.advance(RETRY_MS);
  await drain(r);
  expect(dispatches(r)).toBe(dispatched);
  expect(r.log.published.at(-1)!.token).toBe(accessOf(store.text));
  expect(r.keeper.failure(refOf("chatgpt"))).toBeUndefined();
});

test("a real VM's renewal: the driver says failed (chatgpt.com refused) but the store rotated: a success, no failure counted, nothing said", async () => {
  const r = rig({});
  r.stores.set("chatgpt", new FakeStore("chatgpt", dueStore(r.clock)));
  r.script.rotate = fresh(r.clock);
  r.script.word = () => "failed";
  await r.keep();
  r.commit();
  await drain(r);
  expect(r.stores.get("chatgpt")!.promoted).toBe(1);
  expect(r.keeper.failure(refOf("chatgpt"))).toBeUndefined();
  expect(r.lines).toEqual([]);
});

test("review M6: work for a key no keeper holds any more is dropped while its VM boots (the reload that replaced its keeper dropped the key)", async () => {
  const r = rig({});
  r.stores.set("chatgpt", new FakeStore("chatgpt", dueStore(r.clock)));
  let boot!: () => void;
  r.script.bootHold = new Promise<void>((resolve) => { boot = resolve; });
  await r.keep();
  r.commit();
  await settle();
  const { out, commit } = fakeOut(outLog());
  await r.keeper.keep(2, [], out);
  commit();
  await settle();
  boot();
  await drain(r);
  expect([dispatches(r), r.script.closed]).toEqual([0, r.script.booted]);
  expect(r.lines).toEqual([]);
});

test("review minor 10: a driver that ran and sent nothing is cleaned up too (under the lease, before it ends), and it is one failure", async () => {
  const r = rig({});
  r.stores.set("chatgpt", new FakeStore("chatgpt", dueStore(r.clock)));
  r.script.word = () => "undispatched";
  await r.keep();
  r.commit();
  await drain(r);
  const rm = r.script.ran.find((each) => each.command.startsWith("rm "));
  expect(rm).toMatchObject({ lease: true });
  expect(r.keeper.failure(refOf("chatgpt"))!.count).toBe(1);
  // A rotation's VM is cleaned up as well.
  const r2 = rig({});
  r2.stores.set("chatgpt", new FakeStore("chatgpt", dueStore(r2.clock)));
  r2.script.rotate = fresh(r2.clock);
  await r2.keep();
  r2.commit();
  await drain(r2);
  expect(r2.script.ran.filter((each) => each.command.startsWith("rm "))).toHaveLength(1);
});

test("review M7: looks run one at a time: an older, slower read never publishes over the outcome's", async () => {
  const r = rig({});
  const store = new FakeStore("chatgpt", dueStore(r.clock));
  r.stores.set("chatgpt", store);
  r.script.rotate = fresh(r.clock);
  let boot!: () => void;
  r.script.bootHold = new Promise<void>((resolve) => { boot = resolve; });
  await r.keep();
  r.commit();
  await settle();
  // A timer's look reads the old store and stalls; meanwhile the renewal lands and asks for a look of its own.
  let release!: () => void;
  store.readStall = new Promise<void>((resolve) => { release = resolve; });
  await r.clock.advance(INTERVAL_MS);
  boot();
  await drain(r);
  release();
  await drain(r);
  expect(store.promoted).toBe(1);
  expect(r.log.published.at(-1)!.token).toBe(accessOf(store.text!));
});

test("review M7: a due key whose renewal is booting is read once a minute, not every second", async () => {
  const r = rig({});
  const store = new FakeStore("chatgpt", dueStore(r.clock));
  r.stores.set("chatgpt", store);
  r.script.bootHold = new Promise<void>(() => {});
  await r.keep();
  r.commit();
  await settle();
  store.reads = 0;
  for (let i = 0; i < 60; i++) await r.clock.advance(1000);
  expect(store.reads).toBeLessThanOrEqual(2);
});

test("round 3 (two generations): a successor's first look that read the old store while the renewal landed reads again: it never stays on the old token", async () => {
  const r = rig({});
  const store = new FakeStore("chatgpt", storeText({ expiresAt: r.clock.now - HOUR }));
  r.stores.set("chatgpt", store);
  r.script.rotate = fresh(r.clock);
  let boot!: () => void;
  r.script.bootHold = new Promise<void>((resolve) => { boot = resolve; });
  await r.keep();
  r.commit();
  await settle();
  // The successor's first look takes its snapshot (expired) and stalls.
  let release!: () => void;
  store.readStall = new Promise<void>((resolve) => { release = resolve; });
  const log = outLog();
  const { out, commit } = fakeOut(log);
  const successor = r.keeper.keep(2, [refOf("chatgpt")], out);
  await settle();
  boot();
  await drain(r);
  release();
  await successor;
  commit();
  await drain(r);
  expect(store.promoted).toBe(1);
  expect(log.published.at(-1)!.token).toBe(accessOf(store.text!));
});

test("a renewal whose new token is still due (a short-lived one) backs off as a failure would, never looping", async () => {
  const r = rig({});
  r.stores.set("chatgpt", new FakeStore("chatgpt", dueStore(r.clock)));
  r.script.rotate = () => storeText({ expiresAt: r.clock.now + 10 * DAY, lastRefreshAt: r.clock.now - 9 * DAY });
  await r.keep();
  r.commit();
  await drain(r);
  expect(r.stores.get("chatgpt")!.promoted).toBe(1);
  expect(r.keeper.failure(refOf("chatgpt"))!.count).toBe(1);
  await r.clock.advance(RETRY_MS - 1000);
  await drain(r);
  expect(dispatches(r)).toBe(1);
});

test("an exchange that may have rotated and could not be read back is said in fixed words, and is one failure", async () => {
  const r = rig({}, async () => ({ dispatched: true, uncertain: true }));
  r.stores.set("chatgpt", new FakeStore("chatgpt", dueStore(r.clock)));
  await r.keep();
  r.commit();
  await drain(r);
  expect(r.lines).toContain("ChatGPT sign-in 'chatgpt': a renewal may have rotated its token and it could not be read back; if its bots get no answers, sign in again (house key signin codex-chatgpt chatgpt)");
  expect(r.keeper.failure(refOf("chatgpt"))!.count).toBe(1);
});

test("H1: a rotation whose candidate can't be written is tried again, the same bytes, until the lease can't write any more (170 s); only then said plainly", async () => {
  const r = rig({});
  const store = new FakeStore("chatgpt", dueStore(r.clock));
  store.failWrites = 1_000_000;
  r.clock.sleepsAdvance = true;
  r.stores.set("chatgpt", store);
  r.script.rotate = fresh(r.clock);
  await r.keep();
  r.commit();
  await drain(r);
  expect(store.candidateText).toBeUndefined();
  expect(r.lines).toContain("ChatGPT sign-in 'chatgpt': a renewal rotated its token and it could not be saved; if its bots get no answers, sign in again (house key signin codex-chatgpt chatgpt)");
  expect(r.keeper.failure(refOf("chatgpt"))!.count).toBe(1);
  // Written on its second try: promoted, nothing said.
  const r2 = rig({});
  const store2 = new FakeStore("chatgpt", dueStore(r2.clock));
  store2.failWrites = 1;
  r2.stores.set("chatgpt", store2);
  r2.script.rotate = fresh(r2.clock);
  await r2.keep();
  r2.commit();
  await drain(r2);
  expect([store2.promoted, r2.lines]).toEqual([1, []]);
});

test("an exchange refused right before it ran (a removal, a reset, the stop: unrun) is no failure, and is looked at again in a while, not at once", async () => {
  let asked = 0;
  const r = rig({}, async () => { asked++; return { dispatched: false, refused: true, ran: false }; });
  r.stores.set("chatgpt", new FakeStore("chatgpt", dueStore(r.clock)));
  await r.keep();
  r.commit();
  await drain(r);
  expect(asked).toBe(1);
  expect(r.keeper.failure(refOf("chatgpt"))).toBeUndefined();
  expect(r.lines).toEqual([]);
  await r.clock.advance(RETRY_MS - 1000);
  await drain(r);
  expect(asked).toBe(1);
  await r.clock.advance(1000);
  await drain(r);
  expect(asked).toBe(2);
});

test("a waiting candidate that can't be decided now (its verify lease refused) backs off quietly: never a loop", async () => {
  const r = rig({});
  const store = new FakeStore("chatgpt", dueStore(r.clock));
  store.candidateText = storeText({ expiresAt: r.clock.now + 10 * DAY });
  store.refuseLeases = 2;
  r.stores.set("chatgpt", store);
  await r.keep();
  r.commit();
  await drain(r);
  expect(store.verifyAsks).toBe(1);
  await r.clock.advance(RETRY_MS - 1000);
  await drain(r);
  expect(store.verifyAsks).toBe(1);
  await r.clock.advance(1000);
  await drain(r);
  expect(store.verifyAsks).toBe(2);
  // Its next backoff doubles; then decided.
  await r.clock.advance(2 * RETRY_MS);
  await drain(r);
  expect([store.verifyAsks, store.promoted, r.script.booted, r.lines]).toEqual([3, 1, 0, []]);
});

test("a waiting candidate of another account is rejected under its verify lease: the key ended, said once", async () => {
  const r = rig({});
  const store = new FakeStore("chatgpt", dueStore(r.clock));
  store.candidateText = storeText({ expiresAt: r.clock.now + 10 * DAY, account: "someone-else" });
  r.stores.set("chatgpt", store);
  await r.keep();
  r.commit();
  await drain(r);
  expect([store.rejected, store.promoted, r.script.booted]).toEqual([1, 0, 0]);
  expect(r.log.ended).toEqual(["chatgpt"]);
  expect(r.lines.filter((line) => line.includes("another account"))).toHaveLength(1);
});

// ---- P6.9 fix round 1 ----------------------------------------------------------------------------------------------

test("M1 (Opus R2, GPT blocked): one key's slot held by a sign-in stalls no other key's renewal; the held key renews once its slot is free", async () => {
  const r = rig({});
  const a = new FakeStore("a", dueStore(r.clock));
  const b = new FakeStore("b", dueStore(r.clock));
  r.stores.set("a", a);
  r.stores.set("b", b);
  r.script.rotate = fresh(r.clock);
  const holding = a.lease("a sign-in's reservation")!;
  await r.keep();
  r.commit();
  await drain(r);
  await drain(r);
  expect([b.promoted, a.promoted]).toEqual([1, 0]);
  // One waiter for A, outside the worker: no busy loop of VMs meanwhile.
  const booted = r.script.booted;
  for (let i = 0; i < 3; i++) { await r.clock.advance(60_000); await drain(r); }
  expect(r.script.booted).toBe(booted);
  holding.end();
  await drain(r);
  await drain(r);
  expect(a.promoted).toBe(1);
});

test("M2 (GPT error): a read that throws inside a renewal is one failure, recorded once: no second boot before its 30 s backoff", async () => {
  const r = rig({});
  const store = new FakeStore("chatgpt", dueStore(r.clock));
  const read = store.read.bind(store);
  let n = 0;
  store.read = async (file: string) => { if (++n === 3) throw new Error("transient"); return read(file); };
  r.stores.set("chatgpt", store);
  r.script.rotate = fresh(r.clock);
  await r.keep();
  r.commit();
  await drain(r);
  expect(r.keeper.failure(refOf("chatgpt"))?.count).toBe(1);
  expect(r.script.booted).toBe(1);
  await r.clock.advance(RETRY_MS - 1000);
  await drain(r);
  expect(r.script.booted).toBe(1);
  await r.clock.advance(1000);
  await drain(r);
  expect([r.script.booted, store.promoted]).toEqual([2, 1]);
  expect(r.keeper.failure(refOf("chatgpt"))).toBeUndefined();
});

test("M3 (GPT revision): a renewal that rotates only the refresh token publishes the same token again under the new revision", async () => {
  const r = rig({});
  const text = dueStore(r.clock);
  const store = new FakeStore("chatgpt", text);
  r.stores.set("chatgpt", store);
  r.script.rotate = (input) => input.replace("refresh-fake-1", "refresh-rotated");
  await r.keep();
  r.commit();
  await drain(r);
  expect(store.promoted).toBe(1);
  expect(r.log.published.at(-1)).toMatchObject({ token: accessOf(text), rev: store.rev });
});

test("Opus R1: a pending key with no readable candidate backs off (no loop of checks); the backoff is never cleared by a check", async () => {
  const r = rig({});
  class DescriptorOnly extends FakeStore {
    calls = 0;
    withheld() { return "pending" as const; }
    // A real read takes a turn of the event loop (as Opus's repro has it): a loop of checks shows as calls piling up.
    async candidate() { this.calls++; await new Promise<void>((resolve) => setImmediate(resolve)); return undefined; }
  }
  const store = new DescriptorOnly("chatgpt", dueStore(r.clock));
  r.stores.set("chatgpt", store);
  await r.keep();
  r.commit();
  await drain(r);
  await drain(r);
  expect(store.calls).toBe(1);
  expect(r.keeper.failure(refOf("chatgpt"))!.count).toBe(1);
  await r.clock.advance(RETRY_MS);
  await drain(r);
  expect([store.calls, r.keeper.failure(refOf("chatgpt"))!.count]).toEqual([2, 2]);
  expect(r.script.booted).toBe(0);
});

test("Opus R3: a look whose read races a revision moving is quiet and looks again shortly; only one that keeps failing is said", async () => {
  const r = rig({});
  const store = new FakeStore("chatgpt", storeText({ expiresAt: r.clock.now + 9 * DAY, issuedAt: r.clock.now - DAY }));
  const read = store.read.bind(store);
  let busy = 0;
  store.read = async (file: string) => { if (busy > 0) { busy--; throw new Error("busy"); } return read(file); };
  r.stores.set("chatgpt", store);
  await r.keep();
  r.commit();
  busy = 1;
  await r.clock.advance(INTERVAL_MS);
  await drain(r);
  expect(r.lines).toEqual([]);
  expect(r.clock.pending()[0]).toBeLessThanOrEqual(5_000);
  busy = 10;
  for (let i = 0; i < 4; i++) { await r.clock.advance(30_000); await drain(r); }
  expect(r.lines.filter((line) => line.includes("couldn't be read just now"))).toHaveLength(1);
});

test("round 1 (GPT M3): a copy of the same sign-in saved from outside while the exchange ran, at least as fresh (core answers redundant): kept and published, said once at info, no failure", async () => {
  const r = rig({});
  const store = new FakeStore("chatgpt", dueStore(r.clock));
  const outside = storeText({ expiresAt: r.clock.now + 9 * DAY, issuedAt: r.clock.now });
  store.changedUnder = { text: outside, as: "redundant" };
  r.stores.set("chatgpt", store);
  r.script.rotate = fresh(r.clock);
  await r.keep();
  r.commit();
  await drain(r);
  expect([store.candidateText, store.promoted, r.keeper.failure(refOf("chatgpt")), store.text]).toEqual([undefined, 0, undefined, outside]);
  expect(r.log.published.at(-1)).toMatchObject({ token: accessOf(outside), rev: store.rev });
  expect(r.lines).toEqual(["ChatGPT sign-in 'chatgpt': a copy of the same sign-in was saved while it was renewed, with a token at least as fresh; Household kept that copy"]);
});

for (const newer of ["outside", "candidate", "equal"] as const) {
  test(`round 1 rule 3 (ChatGPT): another sign-in saved from outside while the exchange ran (core answers contested): ${newer === "equal" ? "tokens issued at the same time: both kept, the key held back in one message" : `the copy issued later (${newer === "outside" ? "the outside one" : "the renewal's"}) is used, the other kept aside, said once at info`}`, async () => {
    const r = rig({});
    const store = new FakeStore("chatgpt", dueStore(r.clock));
    const rotated = storeText({ expiresAt: r.clock.now + 10 * DAY, issuedAt: r.clock.now - 3_600_000 });
    const outside = storeText({ expiresAt: r.clock.now + 9 * DAY, issuedAt: newer === "outside" ? r.clock.now : newer === "equal" ? r.clock.now - 3_600_000 : r.clock.now - 2 * 3_600_000, refresh: "refresh-outside" });
    store.changedUnder = { text: outside, as: "contested" };
    r.stores.set("chatgpt", store);
    r.script.rotate = () => rotated;
    await r.keep();
    r.commit();
    await drain(r);
    expect(store.promoted).toBe(0);
    if (newer === "equal") {
      expect([store.heldBoth, store.text, r.log.ended]).toEqual([true, outside, ["chatgpt"]]);
      expect(r.lines).toHaveLength(1);
      expect(r.lines[0]).toContain("can't confirm which of the two still works");
      return;
    }
    const used = newer === "outside" ? outside : rotated, aside = newer === "outside" ? rotated : outside;
    expect([store.heldBoth, store.chosen, store.text === used, store.kept === aside, store.keptState]).toEqual([false, newer, true, true, "ready"]);
    expect(r.log.published.at(-1)).toMatchObject({ token: accessOf(used), rev: store.rev });
    expect(r.lines).toEqual([`ChatGPT sign-in 'chatgpt': another sign-in was saved for it outside Household; Household uses the one issued later (${newer === "outside" ? "the one saved outside" : "its own renewal"}) and keeps the other aside in case that one is refused`]);
  });
}

test("round 1 rule 3 (ChatGPT): a contested candidate found at a start is decided by issuance too, never promoted by its claims alone", async () => {
  const r = rig({});
  const outside = storeText({ expiresAt: r.clock.now + 9 * DAY, issuedAt: r.clock.now, refresh: "refresh-outside" });
  const store = new FakeStore("chatgpt", outside);
  const candidate = storeText({ expiresAt: r.clock.now + 9 * DAY, issuedAt: r.clock.now - 60_000, refresh: "rotated-fake" });
  store.candidateText = candidate;
  store.outside = outside;
  r.stores.set("chatgpt", store);
  await r.keep();
  r.commit();
  for (let i = 0; i < 5 && store.chosen === undefined; i++) { await r.clock.advance(60_000); await drain(r); }
  expect([store.promoted, store.chosen, store.text === outside, store.kept === candidate]).toEqual([0, "outside", true, true]);
});

for (const second of ["renews", "refused"] as const) {
  test(`round 1 rule 3 (ChatGPT fallback): the copy in use refused at its next renewal falls back once to the copy kept aside, which ${second === "renews" ? "then renews and is used (nothing kept aside any more)" : "refused too holds the key back in its own words"}`, async () => {
    const r = rig({});
    const store = new FakeStore("chatgpt", dueStore(r.clock));
    const kept = storeText({ expiresAt: r.clock.now + 12 * 3_600_000, issuedAt: r.clock.now - 8 * DAY, refresh: "refresh-kept" });
    store.kept = kept;
    store.keptState = "ready";
    r.stores.set("chatgpt", store);
    let exchanges = 0;
    // The first exchange (the copy in use) refused; the second (the kept copy) rotates or is refused too.
    r.script.rotate = () => (++exchanges === 1 || second === "refused" ? undefined : fresh(r.clock)(""));
    await r.keep();
    r.commit();
    await drain(r);
    for (let i = 0; i < 5 && exchanges < 2; i++) { await r.clock.advance(60_000); await drain(r); }
    expect(exchanges).toBe(2);
    expect(r.lines.filter((line) => line.includes("switched to the other sign-in it kept aside"))).toHaveLength(1);
    if (second === "renews") {
      expect([store.promoted, store.keptState, store.withheld()]).toEqual([1, undefined, undefined]);
    } else {
      expect([store.promoted, store.keptState, store.withheld(), r.log.ended] as unknown[]).toEqual([0, "failed", "diverged", ["chatgpt"]]);
      expect(r.lines.filter((line) => line.includes("ChatGPT refused its sign-in and then the other sign-in Household kept aside"))).toHaveLength(1);
    }
  });
}

test("minor 2: the tokens of every store it reads, read back or checks are marked for the log's redaction, the refresh and id tokens too", async () => {
  const r = rig({});
  const text = dueStore(r.clock);
  r.stores.set("chatgpt", new FakeStore("chatgpt", text));
  let rotated = "";
  r.script.rotate = (input) => { rotated = fresh(r.clock)(input); return rotated; };
  await r.keep();
  r.commit();
  await drain(r);
  const values = new Set(r.marks.map((mark) => mark.value));
  for (const stored of [text, rotated]) {
    const tokens = JSON.parse(stored).tokens as Record<string, string>;
    for (const token of [tokens.access_token!, tokens.refresh_token!, tokens.id_token!]) expect(values.has(token)).toBe(true);
  }
});

// ---- P6.9 fix round 2 (GPT's probes B) ------------------------------------------------------------------------------

for (const mode of ["expired", "seconds"] as const) {
  test(`round 2 M-C (${mode}): a rotation whose new token is already unusable is said as having no live token, withdrawn, and not exchanged again before its backoff`, async () => {
    const r = rig({});
    r.clock.sleepsAdvance = true;
    const store = new FakeStore("k", storeText({ expiresAt: r.clock.now + 120_000 }));
    r.stores.set("k", store);
    let exchanges = 0;
    const fresh = storeText({ expiresAt: r.clock.now + (mode === "expired" ? -1000 : 15_000), refresh: "rotated-fake" });
    r.script.rotate = () => (++exchanges === 1 ? fresh : undefined);
    await r.keep();
    r.commit();
    await drain(r);
    const at = r.clock.now;
    expect(exchanges).toBe(1);
    expect(r.log.withdrawn.map((each) => each.key)).toEqual(["k"]);
    expect(r.lines.join(" ")).not.toContain("stays in use");
    expect(r.lines.some((line) => line.includes("it has no live token") && line.includes("next try in 30 s"))).toBe(true);
    expect(r.keeper.failure(refOf("k"))!.retryAt).toBe(at + RETRY_MS);
  });
}

test("round 2 minor (second input): a store read under the lease that differs from the last look's is marked before it goes out", async () => {
  const r = rig({});
  const store = new FakeStore("k", storeText({ expiresAt: r.clock.now + 120_000 }));
  r.stores.set("k", store);
  const read = store.read.bind(store);
  store.read = async (file: string) => {
    if (store.reads === 2) store.text = storeText({ expiresAt: r.clock.now + 120_000, refresh: "different-fake" });
    return read(file);
  };
  r.script.rotate = () => storeText({ expiresAt: r.clock.now + 9e8, refresh: "rotated-fake" });
  await r.keep();
  r.commit();
  await drain(r);
  expect(r.script.ran.some((each) => each.dispatch && each.stdin?.includes("different-fake"))).toBe(true);
  expect(r.marks.some((mark) => mark.value === "different-fake")).toBe(true);
});

test("round 2 H-B (sync-budget): a candidate folder whose sync keeps failing still keeps the rotation, through core's real store", async () => {
  const { mkdirSync, writeFileSync, readFileSync, existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { rig: coreRig, dispatched, reconcileLives } = await import("../app/signin-kit");
  const { CODEX_FACTS: F } = await import("../app/codex-source");
  const r = rig({});
  r.clock.sleepsAdvance = true;
  const old = storeText({ expiresAt: r.clock.now + 120_000 });
  const a = new FakeStore("k", old);
  r.stores.set("k", a);
  const fresh = storeText({ expiresAt: r.clock.now + 9e8, refresh: "rotated-fake" });
  let exchanges = 0;
  r.script.rotate = () => (++exchanges === 1 ? fresh : undefined);
  const c = coreRig(undefined, F, F.id), dir = join(c.root, "k"), path = join(dir, "auth.json");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, old, { mode: 0o600 });
  await c.config.addKey("k", { provider: F.provider, value: `${F.marker.prefix}account-1` });
  await reconcileLives(c);
  const id = c.lives.of(F.id, "k")!.id, lease = dispatched(c, "k", id, old);
  c.syncs.fail = (folder) => { if (folder.endsWith(".household-candidate")) throw new Error("sync failed"); };
  a.writeCandidate = async (text: string) => c.keys.writeCandidate(F.id, "k", id, text, lease);
  a.promote = async (digest: string, verified: { account: string }) => c.keys.promote(F.id, "k", id, digest, verified, lease);
  a.read = async (file: string) => c.keys.read(F.id, "k", id, file);
  await r.keep();
  r.commit();
  await drain(r);
  r.keeper.stopAll();
  lease.end();
  expect(readFileSync(path, "utf8") === fresh || existsSync(join(dir, ".household-candidate", "auth.json"))).toBe(true);
  expect(exchanges).toBe(1);
  expect(r.lines.join(" ")).not.toContain("could not be saved");
}, 30_000);

// ---- P6.9 round 3 (GPT's probes) -------------------------------------------------------------------------------------

for (const mode of ["missing", "truncated"] as const) {
  test(`round 3 H1 (${mode}): through the keeper and core's real store, a live file ${mode === "missing" ? "moved away" : "cut mid-character"} before the first write keeps the rotation, one write, one exchange`, async () => {
    const { mkdirSync, writeFileSync, readFileSync, existsSync, renameSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { rig: coreRig, dispatched, reconcileLives } = await import("../app/signin-kit");
    const { CODEX_FACTS: F } = await import("../app/codex-source");
    const r = rig({});
    r.clock.sleepsAdvance = true;
    const old = storeText({ expiresAt: r.clock.now - 60_000 });
    const a = new FakeStore("k", old);
    r.stores.set("k", a);
    const fresh = storeText({ expiresAt: r.clock.now + 9e8, refresh: "rotated-fake" });
    let exchanges = 0, writes = 0;
    r.script.rotate = () => (++exchanges === 1 ? fresh : undefined);
    const c = coreRig(undefined, F, F.id), dir = join(c.root, "k"), path = join(dir, "auth.json");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, old, { mode: 0o600 });
    await c.config.addKey("k", { provider: F.provider, value: `${F.marker.prefix}account-1` });
    await reconcileLives(c);
    const id = c.lives.of(F.id, "k")!.id, lease = dispatched(c, "k", id, old);
    a.read = async (file: string) => c.keys.read(F.id, "k", id, file);
    a.writeCandidate = async (text: string) => {
      if (!writes++) { if (mode === "missing") renameSync(path, `${path}.old`); else writeFileSync(path, Buffer.from([123, 34, 195])); }
      return c.keys.writeCandidate(F.id, "k", id, text, lease);
    };
    await r.keep();
    r.commit();
    await drain(r);
    r.keeper.stopAll();
    lease.end();
    const candidate = join(dir, ".household-candidate", "auth.json");
    expect(existsSync(candidate) && readFileSync(candidate, "utf8") === fresh).toBe(true);
    expect([exchanges, writes]).toEqual([1, 1]);
    expect(r.lines.join(" ")).not.toContain("could not be saved");
  }, 30_000);
}

test("round 3 M2 (lapse): an older revision's cutoff passed while the promotion ran is no lapse of the current token: one dispatch, its 30 s backoff honoured", async () => {
  const r = rig({});
  r.clock.sleepsAdvance = true;
  const store = new FakeStore("k", storeText({ expiresAt: r.clock.now + 31_000 }));
  r.stores.set("k", store);
  const times: number[] = [];
  let exchanges = 0;
  const fresh = storeText({ expiresAt: r.clock.now + 15_000, refresh: "rotated-fake" });
  r.script.rotate = () => { times.push(r.clock.now); return ++exchanges === 1 ? fresh : undefined; };
  const promote = store.promote.bind(store);
  store.promote = async (...args: Parameters<typeof promote>) => { if (!store.promoted) await r.clock.advance(2000); return promote(...args); };
  await r.keep();
  r.commit();
  await drain(r);
  expect(store.text).toBe(fresh);
  expect(exchanges).toBe(1);
  const retryAt = r.keeper.failure(refOf("k"))!.retryAt;
  await r.clock.advance(retryAt - r.clock.now - 1000);
  await drain(r);
  expect(exchanges).toBe(1);
  await r.clock.advance(1000);
  await drain(r);
  expect(exchanges).toBe(2);
});

test("a renewal is said over at the gateway only once its keeper has published the promoted token: its handoff is never taken for a renewal that left no token", async () => {
  const r = rig({});
  const store = new FakeStore("chatgpt", dueStore(r.clock));
  r.stores.set("chatgpt", store);
  r.script.rotate = fresh(r.clock);
  const old = accessOf(store.text!);
  // What the gateway hears, in order: each token published, and each renewal it was told of settling.
  const heard: string[] = [];
  const out: SourceOut = {
    ...r.out,
    publish: (ref, value, expiresAt) => { heard.push(value === old ? "old token" : "new token"); r.out.publish(ref, value, expiresAt); },
    renewing: (ref, underway) => { r.out.renewing(ref, underway); void underway?.then(() => heard.push("over")); },
  };
  // The keeper's read right after the promotion is slow (it reads the store from disk).
  let release!: () => void;
  const promote = store.promote.bind(store);
  store.promote = async (...args) => { await promote(...args); store.readStall = new Promise<void>((resolve) => { release = resolve; }); };
  await r.keeper.keep(1, [refOf("chatgpt")], out);
  r.commit();
  await drain(r);
  expect(store.promoted).toBe(1);
  // Promoted, its new token not published yet: still under way at the gateway (requests wait for it).
  expect(heard).toEqual(["old token"]);
  release();
  await drain(r);
  expect(heard[1]).toBe("new token");
  expect(heard.slice(2).length).toBeGreaterThan(0);
  expect(heard.slice(2).every((each) => each === "over")).toBe(true);
  expect(r.log.published.at(-1)!.token).toBe(accessOf(store.text!));
});

test("turned off while the read after a promotion is stalled: the renewal is said over at the activation's end (its timers cancelled first, as the host does), its wait's timer and listener gone", async () => {
  const clock = new FakeClock();
  const script = vmScript();
  const store = new FakeStore("chatgpt", dueStore(clock));
  const { ctx, abort } = fakeContext(clock, new Map([["chatgpt", store]]), script);
  script.rotate = fresh(clock);
  // The host's timers: each cancelled as the turn-off begins (step 1), before the signal fires (step 6).
  const cancels = new Set<() => void>();
  const timers = { ...ctx.timers, timeout: (fn: () => void, ms: number) => { const cancel = ctx.timers.timeout(fn, ms); cancels.add(cancel); return () => { cancels.delete(cancel); cancel(); }; } };
  const listeners = new Set<unknown>();
  const signal = abort.signal;
  const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
  Object.assign(signal, {
    addEventListener: (type: string, fn: () => void, options?: AddEventListenerOptions) => { listeners.add(fn); add(type, fn, options); },
    removeEventListener: (type: string, fn: () => void) => { listeners.delete(fn); remove(type, fn); },
  });
  const keeper = new ChatgptKeeper({ ctx: { ...ctx, timers } as unknown as Pick<PluginContext, "signins" | "agents" | "timers" | "log" | "signal">, source: "codex-chatgpt", now: () => clock.now });
  signal.addEventListener("abort", () => keeper.stopAll(), { once: true });
  const log = outLog();
  const { out, commit } = fakeOut(log);
  let over = 0;
  const watched: SourceOut = { ...out, renewing: (ref, underway) => { out.renewing(ref, underway); void underway?.then(() => { over++; }); } };
  const promote = store.promote.bind(store);
  store.promote = async (...args) => { await promote(...args); store.readStall = new Promise<void>(() => {}); }; // never answers
  await keeper.keep(1, [refOf("chatgpt")], watched);
  commit();
  await settle();
  await keeper.idle();
  await settle();
  expect(store.promoted).toBe(1);
  expect(clock.pending()).toContain(10_000); // the wait's bound, armed
  expect(over).toBe(0);
  for (const cancel of [...cancels]) cancel(); // the turn-off begins: every timer of the activation cancelled
  await clock.advance(101_000);
  expect(over).toBe(0); // still waiting on the stalled read
  const before = listeners.size;
  abort.abort(); // the activation's end
  await settle();
  expect(over).toBeGreaterThan(0);
  expect(listeners.size).toBeLessThan(before); // its listener removed
  expect(clock.pending()).not.toContain(10_000);
});

test("a renewal's wait settled by its keepers' looks leaves no timer or listener behind", async () => {
  const r = rig({});
  const store = new FakeStore("chatgpt", dueStore(r.clock));
  r.stores.set("chatgpt", store);
  r.script.rotate = fresh(r.clock);
  const signal = r.abort.signal;
  let listening = 0;
  const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
  Object.assign(signal, {
    addEventListener: (type: string, fn: () => void, options?: AddEventListenerOptions) => { listening++; add(type, fn, options); },
    removeEventListener: (type: string, fn: () => void) => { listening--; remove(type, fn); },
  });
  await r.keep();
  r.commit();
  await drain(r);
  expect(store.promoted).toBe(1);
  expect(r.clock.pending()).not.toContain(10_000);
  expect(listening).toBe(0);
});

test("round 1 (Opus M3, GPT M5): a publication read stalled past the keeper's 10 s bound ends the renewal saying 'publishing' (each held request keeps its own bound), the same as Claude's keeper", async () => {
  const clock = new FakeClock();
  const script = vmScript();
  const store = new FakeStore("chatgpt", storeText({ expiresAt: clock.now + 12 * 3_600_000, issuedAt: clock.now - 9 * DAY }));
  const { ctx } = fakeContext(clock, new Map([["chatgpt", store]]), script);
  script.rotate = () => storeText({ expiresAt: clock.now + 10 * DAY, issuedAt: clock.now, lastRefreshAt: clock.now });
  const keeper = new ChatgptKeeper({ ctx, source: "codex-chatgpt", now: () => clock.now });
  const log = outLog();
  const { out, commit } = fakeOut(log);
  const said: unknown[] = [];
  const watched: SourceOut = { ...out, renewing: (ref, underway) => { out.renewing(ref, underway); void underway?.then((why) => said.push(why ?? "plain")); } };
  const promote = store.promote.bind(store);
  store.promote = async (...args: Parameters<typeof promote>) => { await promote(...args); store.readStall = new Promise<void>(() => {}); };
  await keeper.keep(1, [refOf("chatgpt")], watched);
  commit();
  await settle();
  await keeper.idle();
  await settle();
  expect(store.promoted).toBe(1);
  expect(said).toEqual([]);
  await clock.advance(9_000);
  await settle();
  expect(said).toEqual([]);
  await clock.advance(1_500);
  await settle();
  expect(said).toEqual(["publishing"]);
  keeper.stopAll();
});
