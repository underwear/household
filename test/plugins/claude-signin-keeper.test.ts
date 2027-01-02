import { expect, test } from "bun:test";
import { ClaudeKeeper, RENEW_BEFORE_MS, RETRY_MS, VERIFY_TRIES } from "../../src/plugins/claude-signin/keeper";
import { credentialsFile, EXCHANGE, parseCredentials, READ_BACK, RENEW_STATUS, VERIFY } from "../../src/plugins/claude-signin/facts";
import type { PluginUtilityVm } from "../../src/plugin-api";
import { credentials, FakeClock, fakeContext, fakeOut, FakeStore, ORG, outLog, pairFiles, curlOutput, profileAnswer, profileJson, refOf, settle, statusJson, vmScript } from "./claude-signin-kit";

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

test("a renewal whose status fails leaves its candidate pending (nothing served); verifications (after 5, then 5, 10, 20 minutes, doubling) run the profile check alone, without the refresh token, and never an exchange; each that couldn't decide says so (m2)", async () => {
  const r = rig(30 * 60_000);
  // The renewal's tokens last 40 minutes: they run out while the verifications go on.
  r.script.exchange = () => credentials(r.clock.now + 40 * 60_000, { refreshTokenExpiresAt: r.clock.now + 20 * 24 * HOUR });
  r.script.renewStatus = () => undefined;
  r.script.verifyProfile = () => undefined;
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
  // One line for the renewal's pending candidate, then one per check that couldn't decide, with its count and delay (m2).
  expect(r.lines.filter((line) => line.includes("wait to be checked"))).toHaveLength(1);
  const tries = r.lines.filter((line) => line.includes("couldn't be checked yet"));
  expect(tries).toHaveLength(4);
  expect(tries[0]).toContain("(check 1 of 8)");
  expect(tries[0]).toContain("checking again in 5 minutes");
  expect(tries[3]).toContain("(check 4 of 8)");
  expect(tries[3]).toContain("checking again in 40 minutes");
  for (const line of r.lines) expect(line).not.toMatch(/sk-ant/);
  for (const each of verifications) {
    expect(each.lease).toBe(true);
    expect(each.dispatch).toBeUndefined();
    expect(each.stdin).not.toContain('"refreshToken"');
    expect(each.stdin).not.toContain("sk-ant-ort");
  }
  expect(r.script.implicitExchanges).toBe(0);
  expect(exchanges(r.script)).toHaveLength(1);
  // Status answers again: promoted; its token has run out meanwhile, so it is renewed at once, and that published.
  r.script.verifyProfile = () => profileAnswer(ORG);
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
  r.script.verifyProfile = () => profileAnswer("org-other-2222");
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

test("v0.28 gate review: only a clean 200 with a top-level organization decides a verification; a redirect, an explicit error, a key twice, a nested decoy or a refusal stays pending, never promoted, never foreign", async () => {
  const A = ORG, B = "org-other-2222";
  const cases: [string, string | undefined, "promoted" | "foreign" | "pending"][] = [
    ["clean 200, A", curlOutput(profileJson(A)), "promoted"],
    ["clean 200, B", curlOutput(profileJson(B)), "foreign"],
    ["200, top-level B, a nested A", curlOutput(JSON.stringify({ organization: { uuid: B }, nested: { organization: { uuid: A } } })), "foreign"],
    ["200, only a nested A", curlOutput(JSON.stringify({ nested: { organization: { uuid: A } } })), "pending"],
    ["302 with A (curl exits 0)", curlOutput(JSON.stringify({ organization: { uuid: A } }), 302), "pending"],
    ["302 with B", curlOutput(JSON.stringify({ organization: { uuid: B } }), 302), "pending"],
    ["200 error body with A", curlOutput(JSON.stringify({ type: "error", error: { type: "authentication_error" }, organization: { uuid: A } })), "pending"],
    ["200, uuid B then A", curlOutput(`{"organization":{"uuid":"${B}","uuid":"${A}"}}`), "pending"],
    ["401 with A (as printed, had curl exited 0)", curlOutput(JSON.stringify({ organization: { uuid: A } }), 401), "pending"],
    ["401 or 407: curl fails (--fail, or the proxy's refusal)", undefined, "pending"],
  ];
  for (const [what, printed, expected] of cases) {
    const r = rig(30 * 60_000);
    r.store.candidateText = credentialsFile(credentials(r.clock.now + 8 * HOUR));
    r.script.verifyProfile = () => printed;
    const log = outLog();
    const { out, commit } = fakeOut(log);
    await r.keeper.keep(1, [refOf("sub")], out);
    commit();
    await r.clock.advance(5_000);
    const got = r.store.promoted ? "promoted" : r.store.rejected ? "foreign" : r.store.withheld() === "pending" ? "pending" : "other";
    expect([what, got, r.store.promoted + r.store.rejected]).toEqual([what, expected, expected === "pending" ? 0 : 1]);
    if (expected !== "promoted") expect(log.published.map((each) => each.token)).not.toContain(parseCredentials(r.store.candidateText ?? r.store.files["credentials.json"]!)?.accessToken ?? "-");
  }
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

test("r3 M1: a key kept beside a copy saved outside Household (withheld: diverged) is ended at once in its own words, never a crash's, and never renewed", async () => {
  const r = rig(30 * 60_000);
  r.store.withheldAs = "diverged";
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await r.clock.advance(HOUR);
  expect(log.ended).toEqual(["sub"]);
  expect(log.published).toEqual([]);
  expect(r.script.booted).toBe(0);
  expect(r.lines.filter((line) => line.includes("another sign-in was saved for it outside Household"))).toHaveLength(1);
  expect(r.lines.join("\n")).not.toContain("a crash");
});

for (const mode of ["outside", "candidate", "neither"] as const) {
  test(`round 1 rule 3: a renewal contested by another sign-in saved meanwhile checks both with Claude: ${mode === "outside" ? "the outside copy verifies: kept (the rotation set aside) and published" : mode === "candidate" ? "only the rotation verifies: promoted over the outside copy" : "neither verifies: both kept, the key held back in its own words"}`, async () => {
    const r = rig(30 * 60_000);
    const outside = credentialsFile(credentials(r.clock.now + 9 * HOUR));
    const outsideAccess = parseCredentials(outside)!.accessToken;
    r.store.answer = "contested";
    r.store.outside = outside;
    r.script.verifyProfile = (stdin) => {
      const forOutside = (stdin ?? "").includes(outsideAccess);
      if (mode === "outside") return profileAnswer(ORG);
      if (mode === "candidate") return forOutside ? curlOutput("{}", 401) : profileAnswer(ORG);
      return curlOutput("{}", 401);
    };
    const log = outLog();
    const { out, commit } = fakeOut(log);
    await r.keeper.keep(1, [refOf("sub")], out);
    commit();
    for (let i = 0; i < 20 && r.store.keptOutside + r.store.promoted === 0 && !r.store.heldBoth; i++) await r.clock.advance(1_000);
    await settle();
    expect(exchanges(r.script)).toHaveLength(1);
    if (mode === "outside") {
      expect([r.store.keptOutside, r.store.promoted, r.store.heldBoth]).toEqual([1, 0, false]);
      expect(log.published.at(-1)?.token).toBe(outsideAccess);
    } else if (mode === "candidate") {
      expect([r.store.keptOutside, r.store.promoted, r.store.heldBoth]).toEqual([0, 1, false]);
      expect(log.published.at(-1)?.token).toBe(parseCredentials(r.store.files["credentials.json"]!)!.accessToken);
    } else {
      expect([r.store.keptOutside, r.store.promoted, r.store.heldBoth, log.ended]).toEqual([0, 0, true, ["sub"]]);
      expect(r.lines.filter((line) => line.includes("neither it nor Household's renewal could be confirmed"))).toHaveLength(1);
    }
    // Never a run-out token published for the outside copy or the rotation, nothing of either in the words.
    expect(r.lines.join("\n")).not.toContain("sk-ant-o");
  });
}

test("round 1 rule 2: a renewal whose rotation a copy of the same sign-in saved meanwhile makes redundant: nothing promoted, said once at info, the copy published", async () => {
  const r = rig(30 * 60_000);
  r.store.answer = "redundant";
  const copy = credentialsFile(credentials(r.clock.now + 9 * HOUR));
  r.store.outside = copy;
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await r.clock.advance(5_000);
  await settle();
  expect([exchanges(r.script).length, r.store.promoted, r.store.candidateText]).toEqual([1, 0, undefined]);
  expect(r.lines.filter((line) => line.includes("a copy of the same sign-in was saved while it was renewed"))).toHaveLength(1);
  expect(r.lines.filter((line) => line.includes("renewal failed"))).toEqual([]);
  expect(log.published.at(-1)?.token).toBe(parseCredentials(copy)!.accessToken);
});

test("round 1 H2: a renewal whose credentials file turned into no sign-in of the key meanwhile (core answers conflict): nothing promoted, the key held back for repair", async () => {
  const r = rig(30 * 60_000);
  r.store.answer = "conflict";
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await r.clock.advance(5_000);
  await settle();
  expect([exchanges(r.script).length, r.store.promoted, log.ended]).toEqual([1, 0, ["sub"]]);
  expect(r.lines.filter((line) => line.includes("unfinished"))).toHaveLength(1);
});

test("r2 M3 (GPT): a contested renewal whose outside copy can't be read right now is left for its check: nothing checked, nothing promoted over it", async () => {
  const r = rig(30 * 60_000);
  r.store.answer = "contested";
  r.store.outside = credentialsFile(credentials(r.clock.now + 9 * HOUR));
  const candidate = r.store.candidate.bind(r.store);
  let failedReads = 0;
  r.store.candidate = async () => { if (failedReads++ === 0) throw new Error("EIO"); return candidate(); };
  let checks = 0;
  r.script.verifyProfile = () => { checks++; return profileAnswer(ORG); };
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await r.clock.advance(5_000);
  await settle();
  expect([exchanges(r.script).length, failedReads, checks, r.store.promoted, r.store.keptOutside]).toEqual([1, 1, 0, 0, 0]);
  // Its check later reads both and checks the outside copy first (confirmed: kept).
  await r.clock.advance(RETRY_MS + 60_000);
  await settle();
  expect([r.store.promoted, r.store.keptOutside, checks]).toEqual([0, 1, 1]);
});

test("r2 M4 (GPT): a check that finds no candidate to decide while the key still waits (a contested copy changed again) backs off, never loops", async () => {
  const r = rig(30 * 60_000);
  r.store.candidateText = credentialsFile(credentials(r.clock.now + 8 * HOUR));
  let reads = 0;
  // Bounded: a loop (the old behaviour) ends once its life is revoked at the eighth read.
  r.store.candidate = async () => { if (++reads >= 8) r.store.life = false; return undefined; };
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  for (let i = 0; i < 5; i++) { await r.clock.advance(1_000); await settle(); }
  expect(reads).toBeLessThanOrEqual(1);
  expect(r.store.life).toBe(true);
});

test("r2 M6: a renewal that brings nothing newer (core answers stale) is a failed renewal: nothing promoted, backed off, the current token kept", async () => {
  const r = rig(30 * 60_000);
  r.store.answer = "stale";
  const before = r.store.files["credentials.json"];
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  for (let i = 0; i < 5; i++) { await r.clock.advance(1_000); await settle(); }
  expect([exchanges(r.script).length, r.store.promoted, r.store.files["credentials.json"] === before]).toEqual([1, 0, true]);
  expect(r.lines.filter((line) => line.includes("renewal failed"))).toHaveLength(1);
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
  r.script.verifyProfile = () => undefined;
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
  const holds: Promise<void | "publishing">[] = [];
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

// ---- fix round 3 (GPT re-check of 57b09fd0) -------------------------------------------------------------------------

/** The rig's VM boots through `wrap` (each VM's exec seen first by it). */
function wrapVms(r: ReturnType<typeof rig>, wrap: (exec: PluginUtilityVm["exec"], command: string[], stdin?: string, timeoutMs?: number, lease?: unknown, options?: unknown) => ReturnType<PluginUtilityVm["exec"]>) {
  const agents = (r.keeper as unknown as { deps: { ctx: { agents: { utility: (...args: unknown[]) => Promise<PluginUtilityVm> } } } }).deps.ctx.agents;
  const boot = agents.utility;
  agents.utility = async (...args: unknown[]) => {
    const vm = await boot(...args);
    return { exec: (command, stdin, timeoutMs, lease, options) => wrap(vm.exec.bind(vm), command, stdin, timeoutMs, lease, options), close: () => vm.close() };
  };
  return agents;
}

test("H1: a read-back that succeeds past the 10 s budget (first read failing at 9 s, the second at 10.2 s) is kept: the candidate written and promoted, never 'lost' with the rotated bytes in hand", async () => {
  const r = rig(30 * 60_000);
  let reads = 0;
  const timeouts: number[] = [];
  wrapVms(r, async (exec, command, stdin, timeoutMs, lease, options) => {
    if (command.join(" ") === READ_BACK.join(" ")) {
      reads++;
      timeouts.push(timeoutMs ?? 0);
      if (reads === 1) { r.clock.now += 9_000; return { ok: false, output: "" }; }
      r.clock.now += 1_201;
    }
    return exec(command, stdin, timeoutMs, lease as never, options as never);
  });
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await r.clock.advance(2_000);
  expect(reads).toBe(2);
  expect(timeouts[1]).toBeGreaterThanOrEqual(1_000);
  expect(r.store.promoted).toBe(1);
  expect(r.lines.filter((line) => line.includes("renewal failed") || line.includes("no live token"))).toEqual([]);
});

test("H1: no read begins past the 10 s budget (failing reads of 5.2 s: a third never starts), and each is given at least the host's floor", async () => {
  const r = rig(30 * 60_000);
  let reads = 0;
  wrapVms(r, async (exec, command, stdin, timeoutMs, lease, options) => {
    if (command.join(" ") === READ_BACK.join(" ")) { reads++; expect(timeoutMs ?? 0).toBeGreaterThanOrEqual(1_000); r.clock.now += 5_200; return { ok: false, output: "" }; }
    return exec(command, stdin, timeoutMs, lease as never, options as never);
  });
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await r.clock.advance(2_000);
  // 5.2 s, 10.4 s: past the budget, no third read; the renewal said lost (no rotated bytes ever came).
  expect(reads).toBe(2);
});

test("GPT M1: a keeper superseded mid-renewal (a successor in force, a newer one still pending): the hold ends only after the one in force published the rotated token", async () => {
  const r = rig(30 * 60_000);
  const gate = Promise.withResolvers<void>();
  r.script.hold = gate.promise;
  const firstLog = outLog();
  const first = fakeOut(firstLog);
  const holds: Promise<void | "publishing">[] = [];
  const renewing = first.out.renewing;
  first.out.renewing = (ref, underway) => { if (underway) holds.push(underway); renewing(ref, underway); };
  await r.keeper.keep(1, [refOf("sub")], first.out);
  first.commit();
  for (let i = 0; i < 20 && holds.length === 0; i++) await r.clock.advance(200);
  expect(holds).toHaveLength(1);
  // The renewal VM's network reload: a successor commits (in force), then another starts (pending, never committed).
  const inForceLog = outLog();
  const inForce = fakeOut(inForceLog);
  await r.keeper.keep(2, [refOf("sub")], inForce.out);
  inForce.commit();
  const pendingLog = outLog();
  const pending = fakeOut(pendingLog);
  await r.keeper.keep(3, [refOf("sub")], pending.out);
  await settle();
  const seen: (string | undefined)[] = [];
  void holds[0]!.then(() => { seen.push(inForceLog.published.at(-1)?.token); });
  gate.resolve();
  for (let i = 0; i < 20 && seen.length === 0; i++) await r.clock.advance(100);
  expect(seen).toEqual([parseCredentials(r.store.files["credentials.json"]!)!.accessToken]);
});

test("GPT M2: the last keeper leaving while the renewal's lease is provisional (its store read paused) dispatches nothing", async () => {
  const r = rig(30 * 60_000);
  const gate = Promise.withResolvers<void>();
  let paused = false;
  const read = r.store.read.bind(r.store);
  r.store.read = async (file: string) => { if (r.store.holder && !paused) { paused = true; await gate.promise; } return read(file); };
  const log = outLog();
  const first = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], first.out);
  first.commit();
  for (let i = 0; i < 20 && !paused; i++) await r.clock.advance(200);
  expect(paused).toBe(true);
  // Its only bot removed: a reload hands the keeper no ref of the key any more.
  const second = fakeOut(outLog());
  await r.keeper.keep(2, [], second.out);
  second.commit();
  await settle();
  gate.resolve();
  await r.clock.advance(2_000);
  expect(exchanges(r.script)).toEqual([]);
  expect(r.store.holder).toBeUndefined();
});

test("Opus M2 (re-check): verifications whose VM's network reload replaces the keeper each time are still counted once each: the backoff grows and the limit is reached", async () => {
  const r = rig(30 * 60_000);
  r.store.candidateText = credentialsFile(credentials(r.clock.now + 6 * HOUR));
  r.script.verifyProfile = () => undefined;
  let n = 1;
  const agents = (r.keeper as unknown as { deps: { ctx: { agents: { utility: (...args: unknown[]) => Promise<PluginUtilityVm> } } } }).deps.ctx.agents;
  const boot = agents.utility;
  agents.utility = async (...args: unknown[]) => {
    // Each VM's network reload: a successor keeper commits before the verification's outcome.
    const next = fakeOut(outLog());
    await r.keeper.keep(++n, [refOf("sub")], next.out);
    next.commit();
    return boot(...args);
  };
  const log = outLog();
  const first = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], first.out);
  first.commit();
  await r.clock.advance(31 * 60_000);
  const verifies = () => r.script.ran.filter((each) => each.command === VERIFY.join(" ")).length;
  // At 5, 10, 20 minutes (a flat 5 minutes would be 6).
  expect(verifies()).toBe(3);
  await r.clock.advance(12 * HOUR);
  expect(verifies()).toBe(VERIFY_TRIES);
  expect(r.lines.filter((line) => line.includes("couldn't confirm the account after its renewal"))).toHaveLength(1);
});

test("M5 (re-check): eight VM boot failures never end a healthy key: they retry on their own delay, and once VMs start again the candidate is verified and promoted", async () => {
  const r = rig(30 * 60_000);
  r.store.candidateText = credentialsFile(credentials(r.clock.now + 8 * HOUR, { refreshTokenExpiresAt: r.clock.now + 20 * 24 * HOUR }));
  let failing = 8;
  const agents = (r.keeper as unknown as { deps: { ctx: { agents: { utility: (...args: unknown[]) => Promise<PluginUtilityVm> } } } }).deps.ctx.agents;
  const boot = agents.utility;
  agents.utility = async (...args: unknown[]) => { if (failing > 0) { failing--; throw new Error("the VM did not start"); } return boot(...args); };
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await r.clock.advance(7 * HOUR);
  expect(failing).toBe(0);
  expect(r.script.ran.filter((each) => each.command === VERIFY.join(" ")).length).toBeGreaterThanOrEqual(1);
  expect(r.store.promoted).toBeGreaterThanOrEqual(1);
  expect(r.store.withheld()).toBeUndefined();
  expect(log.ended).toEqual([]);
  expect(r.lines.filter((line) => line.includes("couldn't confirm"))).toEqual([]);
  // M3 (round 3): each said as it is (its VM didn't start, its actual delay), never "its token holds".
  const said = r.lines.filter((line) => line.includes("the check's VM didn't start"));
  expect(said.map((line) => line.match(/trying again in (\d+) minutes/)?.[1])).toEqual(["5", "10", "20", "40", "60", "60", "60", "60"]);
  expect(r.lines.filter((line) => line.includes("token holds"))).toEqual([]);
});

test("H1 (write): rotated bytes in hand are tried into quarantine past a write's transient failures (the old budget's ten seconds gone), then checked and promoted", async () => {
  const r = rig(30 * 60_000);
  let failures = 3;
  const write = r.store.writeCandidate.bind(r.store);
  r.store.writeCandidate = async (text, lease) => { if (failures > 0) { failures--; r.clock.now += 6_000; throw new Error("busy disk"); } return write(text, lease); };
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await r.clock.advance(2_000);
  expect(failures).toBe(0);
  expect(r.store.promoted).toBe(1);
});

// ---- fix round 4 -----------------------------------------------------------------------------------------------------

/** A rig whose renewal's exchange is held, a successor in force and a newer one pending, and the reads after the promotion paused one by one. */
async function handover() {
  const r = rig(30 * 60_000);
  const gate = Promise.withResolvers<void>();
  r.script.hold = gate.promise;
  const firstLog = outLog();
  const first = fakeOut(firstLog);
  const holds: Promise<void | "publishing">[] = [];
  const renewing = first.out.renewing;
  first.out.renewing = (ref, underway) => { if (underway) holds.push(underway); renewing(ref, underway); };
  await r.keeper.keep(1, [refOf("sub")], first.out);
  first.commit();
  for (let i = 0; i < 20 && holds.length === 0; i++) await r.clock.advance(200);
  const secondLog = outLog();
  const second = fakeOut(secondLog);
  await r.keeper.keep(2, [refOf("sub")], second.out);
  second.commit();
  const thirdLog = outLog();
  const third = fakeOut(thirdLog);
  await r.keeper.keep(3, [refOf("sub")], third.out);
  await settle();
  // Every read after the promotion waits for its own release, in the order they come (the second keeper's, the third's).
  const reads: (() => void)[] = [];
  const read = r.store.read.bind(r.store);
  r.store.read = async (file: string) => { if (r.store.promoted > 0 && file === "credentials.json") await new Promise<void>((resolve) => reads.push(resolve)); return read(file); };
  let released = false;
  void holds[0]!.then(() => { released = true; });
  gate.resolve();
  // No clock moves: only the job's outcome wakes the keepers (their own timers stay asleep).
  for (let i = 0; i < 20 && reads.length < 2; i++) await settle();
  return { r, reads, third, secondLog, thirdLog, released: () => released };
}

test("GPT M1 (round 3, retired read first): the in-force keeper retired during its read publishes nothing, and the hold waits for the new one's live publication", async () => {
  const h = await handover();
  expect(h.reads).toHaveLength(2);
  // The third keeper's reload commits: the second is retired with its read still out.
  h.third.commit();
  await settle();
  h.reads[0]!();
  await settle();
  expect(h.released()).toBe(false);
  h.reads[1]!();
  await settle();
  expect(h.released()).toBe(true);
  expect(h.thirdLog.published.at(-1)?.token).toBe(parseCredentials(h.r.store.files["credentials.json"]!)!.accessToken);
});

test("GPT M1 (round 3, retired read held): the hold ends with the new keeper's live publication, never waiting for the retired one's read; the activation's end settles every wait", async () => {
  const h = await handover();
  h.third.commit();
  await settle();
  h.reads[1]!();
  await settle();
  expect(h.released()).toBe(true);
  // A wait left is settled when no keeper holds the key's life any more (a reload without it), and by the activation's end.
  const waitLive = (h.r.keeper as unknown as { waitLive: (ref: unknown) => Promise<void> }).waitLive.bind(h.r.keeper);
  let over = 0;
  void waitLive(refOf("sub")).then(() => { over++; });
  const without = fakeOut(outLog());
  await h.r.keeper.keep(4, [], without.out);
  without.commit();
  await settle();
  expect(over).toBe(1);
  const fresh = fakeOut(outLog());
  void h.r.keeper.keep(5, [refOf("sub")], fresh.out);
  void waitLive(refOf("sub")).then(() => { over++; });
  h.r.abort.abort();
  await settle();
  expect(over).toBe(2);
});

test("GPT M1 (round 3): a successor that published the renewed token while still pending lets the hold go the moment its reload commits", async () => {
  const h = await handover();
  // The second keeper's read stays out; the third (pending) publishes, staged only.
  h.reads[1]!();
  await settle();
  expect(h.thirdLog.published.at(-1)?.token).toBe(parseCredentials(h.r.store.files["credentials.json"]!)!.accessToken);
  expect(h.released()).toBe(false);
  h.third.commit();
  await settle();
  expect(h.released()).toBe(true);
});

test("round 4 (H1/M2 in the keeper): a draining run's dispatched lease (closing) keeps the write trying past the 170 s; an ended lease stops it at once", async () => {
  const r = rig(30 * 60_000);
  let attempts = 0;
  const write = r.store.writeCandidate.bind(r.store);
  r.store.writeCandidate = async (text, lease) => { attempts++; if (attempts === 1) { r.store.closing = true; r.clock.now += 200_000; throw new Error("refused once"); } return write(text, lease); };
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await r.clock.advance(2_000);
  expect(attempts).toBe(2);
  expect(r.store.promoted).toBe(1);
  // An ended lease: no second attempt.
  const s = rig(30 * 60_000);
  let tries = 0;
  s.store.writeCandidate = async (_text, lease) => { tries++; lease.end(); throw new Error("refused"); };
  const second = fakeOut(outLog());
  await s.keeper.keep(1, [refOf("sub")], second.out);
  second.commit();
  await s.clock.advance(2_000);
  expect(tries).toBe(1);
});

test("final round: a refused verification slot is said as such ('another check of this key is running'), never as a VM that didn't start, with the same retry", async () => {
  const r = rig(30 * 60_000);
  r.store.candidateText = credentialsFile(credentials(r.clock.now + 6 * HOUR));
  r.store.refuseLeases = 1;
  const log = outLog();
  const { out, commit } = fakeOut(log);
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await r.clock.advance(6 * 60_000);
  expect(r.lines.filter((line) => line.includes("another check of this key is running") && line.includes("trying again in 5 minutes"))).toHaveLength(1);
  expect(r.lines.filter((line) => line.includes("VM didn't start"))).toEqual([]);
  await r.clock.advance(6 * 60_000);
  expect(r.store.promoted).toBe(1);
});

test("P6.8b r4 M1: a hold whose publication reads stall past the keeper's 10 s bound ends saying 'publishing' (the gateway lets each held request wait out its own bound), then the token is published once the reads come back", async () => {
  const r = rig(30 * 60_000);
  const log = outLog();
  const { out, commit } = fakeOut(log);
  const holds: Promise<void | "publishing">[] = [];
  const renewing = out.renewing;
  out.renewing = (ref, underway) => { if (underway) holds.push(underway); renewing(ref, underway); };
  await r.keeper.keep(1, [refOf("sub")], out);
  const gate = Promise.withResolvers<void>();
  const read = r.store.read.bind(r.store);
  // The canonical file's reads after the promotion stall (a busy disk): the keeper's publication read among them.
  r.store.read = async (file: string) => { if (r.store.promoted > 0 && file === "credentials.json") await gate.promise; return read(file); };
  commit();
  for (let i = 0; i < 50 && holds.length === 0; i++) await r.clock.advance(200);
  expect(holds).toHaveLength(1);
  let said: unknown = "waiting";
  void holds[0]!.then((why) => { said = why; });
  for (let i = 0; i < 50 && r.store.promoted === 0; i++) await r.clock.advance(200);
  await settle();
  expect(said).toBe("waiting");
  await r.clock.advance(9_000);
  await settle();
  expect(said).toBe("waiting");
  await r.clock.advance(1_500);
  await settle();
  expect(said).toBe("publishing");
  gate.resolve();
  await settle();
  expect(log.published.at(-1)?.token).toBe(parseCredentials(r.store.files["credentials.json"]!)!.accessToken);
});

test("final round: a wait that times out leaves no empty entry behind", async () => {
  const r = rig(5 * HOUR);
  const { out, commit } = fakeOut(outLog());
  await r.keeper.keep(1, [refOf("sub")], out);
  commit();
  await settle(); // its commit's handover done (what it published is live): the wait below hears no publication
  const keeper = r.keeper as unknown as { waitLive: (ref: unknown) => Promise<void | "publishing">; liveWaits: Map<string, Set<unknown>> };
  let over: unknown = false;
  void keeper.waitLive(refOf("sub")).then((why) => { over = why; });
  expect(keeper.liveWaits.size).toBe(1);
  await r.clock.advance(10_500);
  expect(over).toBe("publishing");
  expect(keeper.liveWaits.size).toBe(0);
});
