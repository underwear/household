import { expect, test } from "bun:test";
import { ChatgptKeeper, INTERVAL_MS, MAX_RETRY_MS, refreshDueAt, RETRY_MS } from "../../src/plugins/codex-chatgpt/keeper";
import { storeOf, USABLE_MARGIN_MS } from "../../src/plugins/codex-chatgpt/facts";
import { ACCOUNT, accessOf, FakeClock, fakeContext, fakeOut, FakeStore, outLog, refOf, settle, storeText, vmScript } from "./codex-chatgpt-kit";

/*
 * The ChatGPT keeper (P6.9) on a store with core's rules in small: P6.4's cadence (due a day before expiry or 8 days
 * after the last refresh, a 60 s look, 30 s doubling backoff to 30 min, a lapsed token renewed at once), the first-look
 * rule, one renewal at a time, the exchange dispatched once under the key's lease, the rotated store quarantined and
 * decided by its claims, a candidate left waiting decided under a verify lease with no VM.
 */

const DAY = 86_400_000;

function rig(stores: Record<string, string | undefined>) {
  const clock = new FakeClock();
  const script = vmScript();
  const lines: string[] = [];
  const map = new Map(Object.entries(stores).map(([key, text]) => [key, new FakeStore(key, text)] as const));
  const { ctx, abort, vms } = fakeContext(clock, map, script, lines);
  const keeper = new ChatgptKeeper({ ctx, source: "codex-chatgpt", now: () => clock.now });
  const log = outLog();
  const { out, commit } = fakeOut(log);
  const keep = () => keeper.keep(1, [...map.keys()].map((key) => refOf(key)), out);
  return { clock, script, lines, stores: map, keeper, log, out, commit, keep, abort, vms };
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
  await settle();
  await r.keeper.idle();
  await settle();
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
