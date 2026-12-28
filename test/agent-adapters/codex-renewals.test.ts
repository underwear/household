import { expect, test } from "bun:test";
import { startCodexRefresh, type CodexRenewals } from "../../src/agent-adapters/codex-app-server/renewals";
import type { SigninVm } from "../../src/core/credential-source";
import { fakeClock, fakeVm, memoryRenewals, storeText } from "./codex-store-fixture";

const key = { name: "codex", value: "codex-chatgpt:account-1" };
const HOUR = 3_600_000, DAY = 24 * HOUR;
/** Codex's rotation, as a fake: a new refresh token and an access token good for ten days from `now`. */
const rotateAt = (now: () => number) => (input: string) => {
  const account = JSON.parse(input).tokens.account_id as string;
  return storeText({ expiresAt: now() + 10 * DAY, issuedAt: now(), lastRefreshAt: now(), account, refresh: `refresh-${now()}` });
};

/** The keeper on `renewals` and `clock`, with its calls recorded. */
async function keeper(renewals: CodexRenewals, stores: Map<string, string>, clock: ReturnType<typeof fakeClock>, extra: Partial<Parameters<typeof startCodexRefresh>[0]> = {}) {
  const published: [string, string | undefined, number | undefined][] = [];
  const renewing: string[] = [];
  const logs: string[] = [];
  const stop = await startCodexRefresh({
    keys: [key], onToken(name, token, expiresAt) { published.push([name, token, expiresAt]); },
    renewing(name, underway) { renewing.push(`${name} ${underway}`); }, log(text) { logs.push(text); },
    ...extra,
  }, { read: async (name) => stores.get(name), renewals, now: clock.now, after: clock.after });
  return { stop: stop.stop, published, renewing, logs };
}
const settle = (renewals: CodexRenewals) => async () => { await Bun.sleep(0); await renewals.idle(); await Bun.sleep(0); };

test("the first look publishes the store's token with its usable cutoff and asks for nothing; a due store is renewed once the reload has finished", async () => {
  const clock = fakeClock(Date.now());
  const stores = new Map([["codex", storeText({ expiresAt: clock.now() + HOUR })]]);
  const { renewals, counts } = memoryRenewals(stores, { now: clock.now, rotate: rotateAt(clock.now) });
  const { promise: reloaded, resolve } = Promise.withResolvers<boolean>();
  const k = await keeper(renewals, stores, clock, { reloaded });
  // Due (an hour left), published as it is, with its cutoff 30 s before it expires: nothing launched inside the look.
  expect(k.published.map(([, , at]) => at)).toEqual([clock.now() + HOUR - 30_000 - (clock.now() % 1000)]);
  await Bun.sleep(10);
  expect(counts.launches).toBe(0);
  resolve(true);
  await settle(renewals)();
  expect([counts.launches, counts.exchanges]).toEqual([1, 1]);
  // The outcome wakes the keeper: the new token goes out at once.
  await Bun.sleep(10);
  expect(k.published.at(-1)![1]).toBe(JSON.parse(stores.get("codex")!).tokens.access_token);
  expect(k.renewing).toEqual(["codex true", "codex false"]);
  k.stop();
});

test("a reload that failed or was replaced: its keeper asks for no renewal, ever", async () => {
  const clock = fakeClock(Date.now());
  const stores = new Map([["codex", storeText({ expiresAt: clock.now() + HOUR })]]);
  const { renewals, counts } = memoryRenewals(stores, { now: clock.now });
  const k = await keeper(renewals, stores, clock, { reloaded: Promise.resolve(false) });
  await clock.advance(2 * HOUR, settle(renewals));
  k.stop();
  expect(counts.launches).toBe(0);
});

test("no marker, or a store of another account or none at all: no token, and nothing is ever sent to a VM", async () => {
  const clock = fakeClock(Date.now());
  const stores = new Map([["other", storeText({ expiresAt: clock.now() + HOUR, account: "account-2" })], ["bad", "{not json"]]);
  const { renewals, counts } = memoryRenewals(stores, { now: clock.now });
  const published: [string, string | undefined][] = [];
  const k = await startCodexRefresh({
    keys: [{ name: "plain", value: "sk-not-a-marker" }, { name: "other", value: "codex-chatgpt:account-1" }, { name: "bad", value: "codex-chatgpt:account-1" }, { name: "none", value: "codex-chatgpt:account-1" }],
    onToken(name, token) { published.push([name, token]); },
  }, { read: async (name) => stores.get(name), renewals, now: clock.now, after: clock.after });
  await clock.advance(HOUR, settle(renewals));
  k.stop();
  expect(published).toEqual([["plain", undefined], ["other", undefined], ["bad", undefined], ["none", undefined]]);
  expect(counts.launches).toBe(0);
});

test("an hour on a fresh token exchanges nothing; a token near its expiry is renewed exactly once, its new token published", async () => {
  for (const [label, left, expected] of [["fresh", 10 * DAY, 0], ["near expiry", 2 * HOUR, 1]] as const) {
    const clock = fakeClock(Date.now());
    const before = storeText({ expiresAt: clock.now() + left, issuedAt: clock.now() - 8 * HOUR, lastRefreshAt: clock.now() - 8 * HOUR });
    const stores = new Map([["codex", before]]);
    const { renewals, counts } = memoryRenewals(stores, { now: clock.now, rotate: rotateAt(clock.now) });
    const k = await keeper(renewals, stores, clock);
    await clock.advance(HOUR, settle(renewals));
    k.stop();
    expect([label, counts.exchanges]).toEqual([label, expected]);
    const tokens = k.published.map(([, token]) => token);
    expect(tokens).toEqual(expected === 0 ? [JSON.parse(before).tokens.access_token] : [JSON.parse(before).tokens.access_token, JSON.parse(stores.get("codex")!).tokens.access_token]);
  }
});

test("a renewal that leaves the store due backs off: 30 s, then doubling to 30 min, never every minute (cadence unchanged)", async () => {
  const clock = fakeClock(Date.now());
  const stores = new Map([["codex", storeText({ expiresAt: clock.now() + 30 * DAY, lastRefreshAt: clock.now() - 9 * DAY })]]);
  const { renewals, counts } = memoryRenewals(stores, { now: clock.now }); // Codex answers, the store stays as it was
  const k = await keeper(renewals, stores, clock);
  await clock.advance(HOUR, settle(renewals));
  k.stop();
  // Right after the first look, then 30 s, 1, 2, 4, 8 and 16 min later; the next would be 32 min after that.
  expect(counts.exchanges).toBe(7);
  expect(k.logs.at(-1)).toBe("Codex subscription refresh failed; its current token stays in use, next try in 30 min");
});

test("the backoff outlives the keeper that asked: one started by the next reload (the launch's own) does not retry at once", async () => {
  const clock = fakeClock(Date.now());
  const stores = new Map([["codex", storeText({ expiresAt: clock.now() + 2 * HOUR, issuedAt: clock.now() - 8 * HOUR })]]);
  const { renewals, counts } = memoryRenewals(stores, { now: clock.now });
  const first = await keeper(renewals, stores, clock);
  await clock.advance(1000, settle(renewals));
  expect([counts.exchanges, renewals.failure("codex")?.count]).toEqual([1, 1]);
  // The VM's network reload replaced the keeper: its successor sees the backoff, asks nothing for 30 s.
  first.stop();
  const second = await keeper(renewals, stores, clock);
  await clock.advance(20_000, settle(renewals));
  expect(counts.exchanges).toBe(1);
  await clock.advance(15_000, settle(renewals));
  second.stop();
  expect(counts.exchanges).toBe(2);
});

test("a token that runs out while its renewal backs off is renewed at once (forced), and withdrawn when nothing renews it", async () => {
  for (const outcome of ["fails", "renews"] as const) {
    const clock = fakeClock(Date.now());
    const start = clock.now();
    const stores = new Map([["codex", storeText({ expiresAt: start + 20 * 60_000, lastRefreshAt: start - DAY })]]);
    let tries = 0;
    const { renewals, counts } = memoryRenewals(stores, { now: clock.now, retryMs: 30 * 60_000, rotate: (input) => (++tries > 1 && outcome === "renews" ? rotateAt(clock.now)(input) : undefined) });
    const k = await keeper(renewals, stores, clock);
    await clock.advance(1000, settle(renewals));
    expect(counts.exchanges).toBe(1);
    await clock.advance(20 * 60_000, settle(renewals));
    k.stop();
    expect([outcome, counts.exchanges]).toEqual([outcome, 2]);
    expect([outcome, k.published.at(-1)![1] === undefined]).toEqual([outcome, outcome === "fails"]);
  }
});

test("once Household is stopping (mayRenew false) nothing is renewed and no failure is said; renewing stays balanced", async () => {
  const clock = fakeClock(Date.now());
  const stores = new Map([["codex", storeText({ expiresAt: clock.now() + HOUR })]]);
  let open = true;
  const { renewals, counts, logs } = memoryRenewals(stores, { now: clock.now });
  const { promise: reloaded, resolve } = Promise.withResolvers<boolean>();
  const k = await keeper(renewals, stores, clock, { mayRenew: () => open, reloaded });
  // The stop's signal comes while the reload still runs: once it has finished, nothing is asked for any more.
  open = false;
  resolve(true);
  await clock.advance(10 * 60_000, settle(renewals));
  k.stop();
  expect([counts.launches, logs, k.renewing]).toEqual([0, [], []]);
});

test("two due keys are renewed one after the other; each key's token keeps its own cutoff meanwhile", async () => {
  const clock = fakeClock(Date.now());
  const stores = new Map([["a", storeText({ expiresAt: clock.now() + HOUR })], ["b", storeText({ expiresAt: clock.now() + 2 * HOUR, account: "account-2" })]]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let active = 0, most = 0;
  const { renewals } = memoryRenewals(stores, {
    now: clock.now,
    launch: async () => { active++; most = Math.max(most, active); await gate; return fakeVm(); },
    rotate: (input) => { active--; return rotateAt(clock.now)(input); },
  });
  const published: [string, number | undefined][] = [];
  const k = await startCodexRefresh({ keys: [{ name: "a", value: "codex-chatgpt:account-1" }, { name: "b", value: "codex-chatgpt:account-2" }], onToken(name, _token, at) { published.push([name, at]); } },
    { read: async (name) => stores.get(name), renewals, now: clock.now, after: clock.after });
  // Both published at once with their own cutoffs, whatever the renewals do.
  expect(published.map(([name]) => name)).toEqual(["a", "b"]);
  expect(published[0]![1]! < published[1]![1]!).toBe(true);
  await Bun.sleep(20);
  release();
  await settle(renewals)();
  await Bun.sleep(20);
  await settle(renewals)();
  k.stop();
  expect(most).toBe(1);
  expect([JSON.parse(stores.get("a")!).tokens.refresh_token, JSON.parse(stores.get("b")!).tokens.refresh_token].every((token: string) => token.startsWith("refresh-"))).toBe(true);
});

test("M1: no store lock is held while the VM boots or closes: the store can be locked meanwhile (a reload's first look, a removal)", async () => {
  const stores = new Map([["codex", storeText({ expiresAt: Date.now() + HOUR })]]);
  let booted!: (vm: SigninVm) => void;
  const closing = Promise.withResolvers<void>();
  const vm = { exec: async () => ({ ok: true, output: "" }), close: () => closing.promise };
  const { renewals, counts } = memoryRenewals(stores, { launch: () => new Promise<SigninVm>((resolve) => { booted = resolve; }) });
  renewals.request("codex", "account-1");
  await Bun.sleep(10);
  // Booting: the store's lock is free.
  expect(await Promise.race([renewals.lock("codex", async () => "locked"), Bun.sleep(200).then(() => "stuck")])).toBe("locked");
  booted(vm);
  await renewals.idle();
  expect(counts.exchanges).toBe(1);
  // Closing (its removal not confirmed yet): the lock is free too.
  expect(await Promise.race([renewals.lock("codex", async () => "locked"), Bun.sleep(200).then(() => "stuck")])).toBe("locked");
  closing.resolve();
});

test("H1: input that isn't the key's account's eligible store is never sent: no VM at all, or none used when it changed while booting", async () => {
  const stores = new Map([["codex", storeText({ expiresAt: Date.now() + HOUR, account: "account-2" })]]);
  const { renewals, counts } = memoryRenewals(stores);
  renewals.request("codex", "account-1");
  await renewals.idle();
  expect(counts.launches).toBe(0);
  // Eligible at the snapshot, another account's at the locked reread: the VM boots, nothing is sent.
  stores.set("codex", storeText({ expiresAt: Date.now() + HOUR }));
  let launched = 0;
  const swap = memoryRenewals(stores, { launch: async () => { launched++; stores.set("codex", storeText({ expiresAt: Date.now() + HOUR, account: "account-2" })); return fakeVm(); } });
  swap.renewals.request("codex", "account-1");
  await swap.renewals.idle();
  expect([launched, swap.counts.exchanges]).toEqual([1, 0]);
});

test("Q4/H9: a rotation whose exchange then failed is saved; none read back is said in fixed words; never over a store changed from outside", async () => {
  const now = Date.now();
  const stores = new Map([["codex", storeText({ expiresAt: now + HOUR })]]);
  const rotated = storeText({ expiresAt: now + 10 * DAY, issuedAt: now, refresh: "refresh-rotated" });
  const failedAfter = memoryRenewals(stores, { outcome: () => ({ dispatched: true, readBack: rotated }) });
  failedAfter.renewals.request("codex", "account-1");
  await failedAfter.renewals.idle();
  expect(stores.get("codex")).toBe(rotated);
  // Nothing read back after a possible dispatch.
  stores.set("codex", storeText({ expiresAt: now + HOUR }));
  const lost = memoryRenewals(stores, { outcome: () => ({ dispatched: true }) });
  lost.renewals.request("codex", "account-1");
  await lost.renewals.idle();
  expect(lost.logs).toContain("ChatGPT sign-in 'codex': a renewal may have rotated its token and it could not be read back; if its bots get no answers, sign in again");
  // Changed from outside while it exchanged: that change is kept.
  const before = storeText({ expiresAt: now + HOUR });
  stores.set("codex", before);
  const outside = storeText({ expiresAt: now + 5 * DAY, refresh: "refresh-outside", issuedAt: now });
  const raced = memoryRenewals(stores, { outcome: () => { stores.set("codex", outside); return { dispatched: true, readBack: rotated }; } });
  raced.renewals.request("codex", "account-1");
  await raced.renewals.idle();
  expect(stores.get("codex")).toBe(outside);
  expect(raced.logs).toContain("ChatGPT sign-in 'codex': its store changed while it was renewed; the change was kept");
});

test("H5: a hold stops a dispatch; an exchange already dispatched still saves under a hold; only abort (a confirmed removal) discards it", async () => {
  const now = Date.now();
  const rotated = storeText({ expiresAt: now + 10 * DAY, issuedAt: now, refresh: "refresh-rotated" });
  for (const how of ["hold-before", "hold-after", "abort-after"] as const) {
    const stores = new Map([["codex", storeText({ expiresAt: now + HOUR })]]);
    const dispatched = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const { renewals, counts } = memoryRenewals(stores, {
      outcome: () => undefined,
      exchange: async (_vm, _input, guard) => {
        if (!guard.still()) return { dispatched: false, refused: true };
        counts.exchanges++;
        dispatched.resolve();
        await answer.promise;
        return { dispatched: true, readBack: rotated };
      },
    });
    let hold: ReturnType<CodexRenewals["hold"]> | undefined;
    if (how === "hold-before") hold = renewals.hold("codex");
    renewals.request("codex", "account-1");
    if (how !== "hold-before") {
      await dispatched.promise;
      hold = renewals.hold("codex");
      if (how === "abort-after") hold.abort();
    }
    answer.resolve();
    await renewals.idle();
    hold?.release();
    expect([how, counts.exchanges, stores.get("codex") === rotated]).toEqual([how, how === "hold-before" ? 0 : 1, how === "hold-after"]);
  }
});

test("a removal while the VM boots gives the renewal up at once; the VM that comes later is closed", async () => {
  const stores = new Map([["codex", storeText({ expiresAt: Date.now() + HOUR })]]);
  let boot!: (vm: SigninVm) => void;
  const { renewals, counts } = memoryRenewals(stores, { launch: () => new Promise((resolve) => { boot = resolve; }) });
  renewals.request("codex", "account-1");
  await Bun.sleep(10);
  const hold = renewals.hold("codex");
  hold.abort();
  await renewals.idle();
  const late = fakeVm();
  boot(late);
  await Bun.sleep(10);
  hold.release();
  expect([counts.exchanges, late.closed]).toEqual([0, 1]);
});

test("a stop that comes while the store is being looked at: no VM boots for it (asked again right before the launch)", async () => {
  const stores = new Map([["codex", storeText({ expiresAt: Date.now() + HOUR })]]);
  const reading = Promise.withResolvers<void>();
  let open = true;
  const { renewals, counts } = memoryRenewals(stores, { readStore: async (name) => { await reading.promise; return stores.get(name); } });
  renewals.request("codex", "account-1", { mayRenew: () => open });
  await Bun.sleep(10);
  open = false;
  reading.resolve();
  await renewals.idle();
  expect(counts.launches).toBe(0);
});

test("a publication that fails as an outcome lands is tried again; the outcome itself is kept for whoever reads next", async () => {
  const clock = fakeClock(Date.now());
  const stores = new Map([["codex", storeText({ expiresAt: clock.now() + HOUR })]]);
  const { renewals } = memoryRenewals(stores, { now: clock.now, rotate: rotateAt(clock.now) });
  let failing = false;
  const published: (string | undefined)[] = [];
  const logs: string[] = [];
  const k = await startCodexRefresh({ keys: [key], onToken(_name, token) { if (failing) throw new Error("gateway file"); published.push(token); }, log: (text) => logs.push(text) },
    { read: async (name) => stores.get(name), renewals, now: clock.now, after: clock.after });
  failing = true;
  await clock.advance(1000, settle(renewals));
  expect(logs).toContain("Codex credential publication failed");
  expect(renewals.failure("codex")).toBeUndefined();
  failing = false;
  await clock.advance(30_000, settle(renewals));
  k.stop();
  expect(published.at(-1)).toBe(JSON.parse(stores.get("codex")!).tokens.access_token);
});

test("a store with no usable token that is repaired from outside is published at the next look, nothing sent for it", async () => {
  const clock = fakeClock(Date.now());
  const stores = new Map<string, string>();
  const { renewals, counts } = memoryRenewals(stores, { now: clock.now });
  const k = await keeper(renewals, stores, clock);
  expect(k.published.map(([, token]) => token)).toEqual([undefined]);
  const fixed = storeText({ expiresAt: clock.now() + 10 * DAY, issuedAt: clock.now(), lastRefreshAt: clock.now() });
  stores.set("codex", fixed);
  await clock.advance(60_000, settle(renewals));
  k.stop();
  expect(k.published.at(-1)![1]).toBe(JSON.parse(fixed).tokens.access_token);
  expect(counts.launches).toBe(0);
});

test("a real VM's renewal: the driver says failed (chatgpt.com refused) but the store rotated: a success, no failure counted, nothing said, the next not before it is due", async () => {
  const clock = fakeClock(Date.now());
  const stores = new Map([["codex", storeText({ expiresAt: clock.now() + HOUR })]]);
  let exchanges = 0;
  // What vmExchange gives for a driver that printed `failed` after Codex wrote the rotated store: dispatched, read back.
  const { renewals, logs } = memoryRenewals(stores, { now: clock.now, outcome: (input) => { exchanges++; return { dispatched: true, readBack: rotateAt(clock.now)(input) }; } });
  const k = await keeper(renewals, stores, clock);
  await clock.advance(1000, settle(renewals));
  expect([exchanges, renewals.failure("codex"), logs, k.logs]).toEqual([1, undefined, [], []]);
  expect(k.published.at(-1)![1]).toBe(JSON.parse(stores.get("codex")!).tokens.access_token);
  // Ten days of token: nothing more for the next hours.
  await clock.advance(6 * HOUR, settle(renewals));
  k.stop();
  expect(exchanges).toBe(1);
});
