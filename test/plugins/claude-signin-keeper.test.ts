import { expect, test } from "bun:test";
import { ClaudeKeeper, RENEW_BEFORE_MS, RETRY_MS, VERIFY_TRIES } from "../../src/plugins/claude-signin/keeper";
import { credentialsFile, EXCHANGE, parseCredentials, RENEW_STATUS, VERIFY } from "../../src/plugins/claude-signin/facts";
import { credentials, FakeClock, fakeContext, fakeOut, FakeStore, ORG, outLog, pairFiles, refOf, settle, statusJson, vmScript } from "./claude-signin-kit";

/*
 * The Claude sign-in keeper (p68-design.md §2.4, §6 "Kept"), ported from the built-in source's suite: the cadence (90
 * minutes before a token runs out, 5 minutes after a failure, hourly once ended), the first-look rule, a lapsed token
 * renewed at once, one job per key's life across keepers, the renewal's steps through core's store (lease, dispatch,
 * candidate, status, promote or reject), a pending candidate's verification every 5 minutes, on a fake clock.
 */

const HOUR = 3_600_000;

function rig(expiresIn: number, extra: { ends?: number } = {}) {
  const clock = new FakeClock();
  const creds = credentials(clock.now + expiresIn, extra.ends === undefined ? {} : { refreshTokenExpiresAt: clock.now + extra.ends });
  const store = new FakeStore("sub", pairFiles(creds));
  const stores = new Map([["sub", store]]);
  const script = vmScript(() => clock.now);
  const lines: string[] = [];
  const { ctx, abort } = fakeContext(clock, stores, script, lines);
  const keeper = new ClaudeKeeper({ ctx, source: "claude-signin", now: () => clock.now });
  return { clock, creds, store, script, lines, keeper, abort };
}

const exchanges = (script: ReturnType<typeof vmScript>) => script.ran.filter((each) => each.command === EXCHANGE.join(" "));

test("the first look publishes what the store has, with its revision and expiry, and boots no VM; the renewal comes 90 minutes before it runs out", async () => {
  const r = rig(5 * HOUR);
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  expect(log.published).toEqual([{ key: "sub", token: r.creds.accessToken, rev: 1, expiresAt: r.creds.expiresAt }]);
  expect(r.script.booted).toBe(0);
  commit();
  expect(r.clock.pending()[0]).toBe(5 * HOUR - RENEW_BEFORE_MS);
  // At that very moment it is not due yet (exactly 90 minutes left): looked at again a second later, renewed then.
  await r.clock.advance(5 * HOUR - RENEW_BEFORE_MS + 2_000);
  expect(exchanges(r.script)).toHaveLength(1);
  // The renewal's steps, in order, each under its lease; the exchange dispatched once, the refresh token by stdin only.
  const ran = r.script.ran.map((each) => each.command);
  expect(ran).toEqual([EXCHANGE.join(" "), "cat /home/agent/.household-renew/.credentials.json", RENEW_STATUS.join(" ")]);
  expect(r.script.ran.every((each) => each.lease)).toBe(true);
  expect(r.script.ran[0]).toMatchObject({ dispatch: true, stdin: `${r.creds.refreshToken}\nuser:inference user:mcp_servers\n` });
  expect(ran.join(" ")).not.toContain(r.creds.refreshToken);
  expect(r.store.promoted).toBe(1);
  // The rotated token published under the new revision; the metadata's renewal time written (its account kept).
  const fresh = parseCredentials(r.store.files["credentials.json"]!)!;
  expect(log.published.at(-1)).toMatchObject({ token: fresh.accessToken, rev: r.store.rev });
  expect(JSON.parse(r.store.metaWrites.at(-1)!)).toMatchObject({ orgId: ORG, renewedAt: expect.any(Number) });
  expect(r.script.closed).toBe(r.script.booted);
  expect(log.renewing).toEqual(["sub"]);
});

test("the first-look rule: a token due at the first look is renewed only once its reload has committed and finished; a reload that failed starts none", async () => {
  const r = rig(30 * 60_000);
  const log = outLog();
  const first = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], first.out);
  await r.clock.advance(10_000);
  expect(r.script.booted).toBe(0);
  first.commit(false);
  await r.clock.advance(10 * 60_000);
  expect(r.script.booted).toBe(0);
  const second = fakeOut(log);
  await r.keeper.keep(2, [refOf("sub")], second.out);
  await r.clock.advance(5_000);
  expect(r.script.booted).toBe(0);
  second.commit(true);
  await r.clock.advance(5_000);
  expect(exchanges(r.script)).toHaveLength(1);
  expect(r.store.promoted).toBe(1);
});

test("once the activation ends (turned off, Household stopping) a due token boots no VM and nothing is scheduled", async () => {
  const r = rig(30 * 60_000);
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  r.abort.abort();
  r.keeper.stopAll();
  commit();
  await r.clock.advance(HOUR);
  expect(r.script.booted).toBe(0);
  expect(r.lines).toEqual([]);
});

test("a lease refused (a sign-in's reservation holds the key): the VM is closed first, then the keeper waits for the slot, and starts again from a new VM", async () => {
  const r = rig(30 * 60_000);
  r.store.refuseLeases = 1;
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await r.clock.advance(5_000);
  expect(r.script.booted).toBe(2);
  expect(r.script.closed).toBe(2);
  expect(exchanges(r.script)).toHaveLength(1);
  expect(r.store.promoted).toBe(1);
});

test("a failing renewal holds the token, is said in fixed words, and is tried again in 5 minutes, the backoff shared with a keeper a reload makes meanwhile", async () => {
  const r = rig(60 * 60_000);
  r.script.exchange = () => undefined;
  const log = outLog();
  const first = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], first.out);
  first.commit();
  await r.clock.advance(2_000);
  expect(exchanges(r.script)).toHaveLength(1);
  expect(r.lines.at(-1)).toBe("Claude sign-in 'sub': renewal failed; its token holds for now, retrying in 5 minutes");
  expect(log.published.at(-1)).toMatchObject({ token: r.creds.accessToken });
  // A reload a minute later: its keeper waits for the shared backoff, boots nothing before.
  await r.clock.advance(60_000);
  const second = fakeOut(log);
  await r.keeper.keep(2, [refOf("sub")], second.out);
  second.commit();
  await r.clock.advance(RETRY_MS - 60_000 - 5_000);
  expect(exchanges(r.script)).toHaveLength(1);
  r.script.exchange = () => credentials(r.clock.now + 8 * HOUR);
  await r.clock.advance(10_000);
  expect(exchanges(r.script)).toHaveLength(2);
  expect(r.store.promoted).toBe(1);
  for (const line of r.lines) expect(line).not.toContain("sk-ant-");
});

test("a token that runs out while a failed renewal backs off is withdrawn as it does and renewed at once, not when the backoff ends", async () => {
  const r = rig(2 * 60_000);
  r.script.exchange = () => undefined;
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await r.clock.advance(1_500);
  expect(exchanges(r.script)).toHaveLength(1);
  r.script.exchange = () => credentials(r.clock.now + 8 * HOUR);
  // The token runs out two minutes in, well within the backoff: the look then withdraws it and renews at once.
  await r.clock.advance(2 * 60_000);
  expect(log.withdrawn.length).toBeGreaterThan(0);
  expect(exchanges(r.script)).toHaveLength(2);
  expect(r.store.promoted).toBe(1);
});

test("a renewal that comes back for another organization is rejected (kept with its verdict) and the key ended: its token is never published", async () => {
  const r = rig(30 * 60_000);
  r.script.renewStatus = () => statusJson({ orgId: "org-other-2222" });
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await r.clock.advance(5_000);
  expect(r.store.rejected).toBe(1);
  expect(r.store.withheld()).toBe("foreign");
  expect(log.ended).toContain("sub");
  const candidate = parseCredentials(r.store.candidateText!)!;
  expect(log.published.map((each) => each.token)).not.toContain(candidate.accessToken);
  await r.clock.advance(2 * HOUR);
  expect(exchanges(r.script)).toHaveLength(1);
});

test("a renewal whose status fails leaves its candidate pending (nothing served); verifications (after 5, then 5, 10, 20 minutes, doubling) run the status check alone, without the refresh token, and never an exchange", async () => {
  const r = rig(30 * 60_000);
  // The renewal's tokens last 40 minutes: they run out while the verifications go on.
  r.script.exchange = () => credentials(r.clock.now + 40 * 60_000, { refreshTokenExpiresAt: r.clock.now + 20 * 24 * HOUR });
  r.script.renewStatus = () => undefined;
  r.script.verifyStatus = () => undefined;
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await r.clock.advance(5_000);
  expect(r.store.withheld()).toBe("pending");
  expect(r.lines.at(-1)).toContain("wait to be checked");
  // The candidate's access token runs out: Claude Code, given the refresh token, would refresh (counted by the fake).
  await r.clock.advance(78 * 60_000);
  const verifications = r.script.ran.filter((each) => each.command === VERIFY.join(" "));
  expect(verifications).toHaveLength(4);
  // Each said nothing on its own (one line for the renewal's pending candidate, none per try).
  expect(r.lines.filter((line) => line.includes("wait to be checked"))).toHaveLength(1);
  for (const each of verifications) {
    expect(each.lease).toBe(true);
    expect(each.dispatch).toBeUndefined();
    expect(each.stdin).not.toContain('"refreshToken"');
    expect(each.stdin).not.toContain("sk-ant-ort");
  }
  expect(r.script.implicitExchanges).toBe(0);
  expect(exchanges(r.script)).toHaveLength(1);
  // Status answers again: promoted; its token has run out meanwhile, so it is renewed at once, and that published.
  r.script.verifyStatus = () => statusJson({ orgId: ORG });
  r.script.renewStatus = () => statusJson({ orgId: ORG });
  r.script.exchange = () => credentials(r.clock.now + 8 * HOUR, { refreshTokenExpiresAt: r.clock.now + 20 * 24 * HOUR });
  await r.clock.advance(41 * 60_000);
  expect(r.store.withheld()).toBeUndefined();
  expect(r.store.promoted).toBe(2);
  expect(exchanges(r.script)).toHaveLength(2);
  expect(log.published.at(-1)).toMatchObject({ token: parseCredentials(r.store.files["credentials.json"]!)!.accessToken, rev: r.store.rev });
});

test("a pending candidate found at a restart's first look waits for the reload, then is verified; another organization's is rejected", async () => {
  const r = rig(30 * 60_000);
  r.store.candidateText = credentialsFile(credentials(r.clock.now - 60_000));
  r.script.verifyStatus = () => statusJson({ orgId: "org-other-2222" });
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  await r.clock.advance(5_000);
  expect(r.script.booted).toBe(0);
  commit();
  await r.clock.advance(5_000);
  expect(r.store.rejected).toBe(1);
  expect(log.ended).toContain("sub");
  expect(r.script.implicitExchanges).toBe(0);
});

test("an ended sign-in (its refresh token past its end) boots no VM, is said ended once its token is gone, and is looked at hourly", async () => {
  const r = rig(-60_000, { ends: -1000 });
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await r.clock.advance(3 * HOUR);
  expect(r.script.booted).toBe(0);
  expect(log.ended).toContain("sub");
  expect(r.lines).toContain("Claude sign-in 'sub' has ended: its bots get no answers from Claude until it is signed in again (house key signin claude-signin sub)");
});

test("a token that lives longer than a timer can wait is looked at again in steps, never in a loop", async () => {
  const r = rig(40 * 24 * HOUR);
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await settle();
  expect(r.clock.pending()).toEqual([2_147_483_647]);
  await r.clock.advance(2_147_483_647);
  expect(r.script.booted).toBe(0);
  expect(r.clock.pending()).toHaveLength(1);
});

test("one job per key's life across keepers: a reload's keeper looking while the renewal runs boots no second VM, and publishes the outcome", async () => {
  const r = rig(30 * 60_000);
  const gate = Promise.withResolvers<void>();
  r.script.hold = gate.promise;
  const log = outLog();
  const first = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], first.out);
  first.commit();
  await r.clock.advance(2_000);
  expect(exchanges(r.script)).toHaveLength(1);
  // A reload mid-renewal: its keeper's first look publishes the old token; once in force it boots nothing beside.
  const secondLog = outLog();
  const second = fakeOut(secondLog);
  await r.keeper.keep(2, [refOf("sub")], second.out);
  second.commit();
  await r.clock.advance(5_000);
  expect(r.script.booted).toBe(1);
  gate.resolve();
  await r.clock.advance(1_000);
  expect(exchanges(r.script)).toHaveLength(1);
  expect(r.store.promoted).toBe(1);
  // The current keeper (the reload's) is woken on the outcome: it publishes the rotated token.
  expect(secondLog.published.at(-1)).toMatchObject({ token: parseCredentials(r.store.files["credentials.json"]!)!.accessToken, rev: r.store.rev });
  // One next look for the key (GPT minor 3: the join and the wake never arm two).
  expect(r.clock.pending()).toHaveLength(1);
});

test("a key whose files don't match it (withheld: mismatch) is ended at once and never renewed", async () => {
  const r = rig(30 * 60_000);
  r.store.withheldAs = "mismatch";
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await r.clock.advance(HOUR);
  expect(log.ended).toEqual(["sub"]);
  expect(log.published).toEqual([]);
  expect(r.script.booted).toBe(0);
});

test("a key whose life is gone (removed, signed in again) stays quiet: nothing published, nothing said, nothing scheduled", async () => {
  const r = rig(30 * 60_000);
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  r.store.life = false;
  commit();
  await r.clock.advance(HOUR);
  expect(r.script.booted).toBe(0);
  expect(r.lines).toEqual([]);
});

test("Opus M2: verifications that can't decide back off to hourly and give up after VERIFY_TRIES: the key ended with honest words, no VM boots any more", async () => {
  const r = rig(30 * 60_000);
  r.script.renewStatus = () => undefined;
  r.script.verifyStatus = () => undefined;
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await r.clock.advance(5_000);
  await r.clock.advance(12 * HOUR);
  expect(r.script.ran.filter((each) => each.command === VERIFY.join(" "))).toHaveLength(VERIFY_TRIES);
  expect(log.ended).toContain("sub");
  expect(r.lines.filter((line) => line.includes("couldn't confirm the account after its renewal"))).toHaveLength(1);
  const booted = r.script.booted;
  await r.clock.advance(6 * HOUR);
  expect(r.script.booted).toBe(booted);
});

test("GPT M1: the gateway's hold on a renewal ends only once the renewed token is published (never at the job's bare outcome)", async () => {
  const r = rig(30 * 60_000);
  const log = outLog();
  const { out, commit } = fakeOut(log);
  const holds: Promise<void>[] = [];
  const renewing = out.renewing;
  out.renewing = (ref, underway) => { if (underway) holds.push(underway); renewing(ref, underway); };
  await r.keeper.keep(1, [refOf("sub")], out);
  // The store's reads after the promotion are slow (a busy disk): the hold must outlast them.
  const read = r.store.read.bind(r.store);
  r.store.read = async (file: string) => { if (r.store.promoted > 0) await new Promise((resolve) => setTimeout(resolve, 30)); return read(file); };
  commit();
  const settled: (string | undefined)[] = [];
  const watch = setInterval(() => {}, 5);
  try {
    for (let i = 0; i < 50 && holds.length === 0; i++) await r.clock.advance(200);
    expect(holds).toHaveLength(1);
    void holds[0]!.then(() => { settled.push(log.published.at(-1)?.token); });
    for (let i = 0; i < 40 && settled.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  } finally { clearInterval(watch); }
  const seenAtSettle = settled[0];
  expect(seenAtSettle).toBe(parseCredentials(r.store.files["credentials.json"]!)!.accessToken);
});

test("GPT M2: a renewal waiting for its VM is given up once no keeper holds the key's life (its key removed): no exchange after the boot", async () => {
  const r = rig(30 * 60_000);
  const gate = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const utility = (r.keeper as unknown as { deps: { ctx: { agents: { utility: (...args: unknown[]) => Promise<unknown> } } } }).deps.ctx.agents;
  const boot = utility.utility;
  utility.utility = async (...args: unknown[]) => { signals.push(args[3] as AbortSignal); await gate.promise; return boot(...args); };
  const log = outLog();
  const first = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], first.out);
  first.commit();
  await r.clock.advance(2_000);
  expect(signals).toHaveLength(1);
  // A reload without the key (removed, or no bot on it any more) commits: the waiting renewal is given up.
  const second = fakeOut(outLog());
  await r.keeper.keep(2, [], second.out);
  second.commit();
  await settle();
  expect(signals[0]!.aborted).toBe(true);
  gate.resolve();
  await r.clock.advance(2_000);
  expect(exchanges(r.script)).toHaveLength(0);
  expect(r.lines.filter((line) => line.includes("renewal failed"))).toEqual([]);
});
