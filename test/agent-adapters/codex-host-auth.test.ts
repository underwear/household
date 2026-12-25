import { afterEach, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codexAuthEnvironment, CodexRefresher, readLocalCodexAuth, runCodexAuthServer, startCodexRefresh, type RefreshFailures } from "../../src/agent-adapters/codex-app-server/host-auth";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function home() { const dir = await mkdtemp(join(tmpdir(), "household-auth-test-")); dirs.push(dir); return dir; }
const jwt = (exp: number, account = "account-1") => `e30.${Buffer.from(JSON.stringify({ exp, "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.test-signature`;
const auth = (token = jwt(2000), account = "account-1") => ({ auth_mode: "chatgpt", tokens: { account_id: account, access_token: token, refresh_token: "refresh-test-secret" } });
const key = { name: "codex", value: "codex-chatgpt:account-1", home: "/dedicated/auth-1" };

test("managed ChatGPT access token is account-bound and expires at JWT exp, without returning refresh credentials", async () => {
  const dir = await home();
  await writeFile(join(dir, "auth.json"), JSON.stringify(auth()));
  expect(await readLocalCodexAuth("account-1", { home: dir, now: 1000 })).toEqual({ accountId: "account-1", accessToken: jwt(2000), expiresAt: 2_000_000 });
  await expect(readLocalCodexAuth("other", { home: dir, now: 1000 })).rejects.toThrow("authentication is unavailable or invalid");
  await expect(readLocalCodexAuth(undefined, { home: dir, now: 2_000_000 })).rejects.toThrow("authentication is unavailable or invalid");
});

test("API auth, malformed tokens, wrong claims, absent auth and parse errors fail with a fixed secret-free message", async () => {
  const dir = await home();
  const fixtures = [
    JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "api-test-secret", tokens: auth().tokens }),
    JSON.stringify(auth("malformed-token-secret")), JSON.stringify(auth(jwt(2000, "wrong-account"))),
    JSON.stringify(auth(jwt(Infinity))), '{"token":"parse-error-secret', "null",
  ];
  for (const fixture of fixtures) {
    await writeFile(join(dir, "auth.json"), fixture);
    try { await readLocalCodexAuth(undefined, { home: dir, now: 1000 }); throw new Error("unexpected success"); }
    catch (error) { expect((error as Error).message).toBe("Codex ChatGPT authentication is unavailable or invalid; sign in to Codex again"); }
  }
  await unlink(join(dir, "auth.json"));
  await expect(readLocalCodexAuth(undefined, { home: dir })).rejects.toThrow("authentication is unavailable or invalid");
});

test("auth-only process environment discards provider/proxy credentials and configuration", () => {
  expect(codexAuthEnvironment("/isolated", { PATH: "/bin", HOME: "/host", OPENAI_API_KEY: "secret", CODEX_HOME: "/old", OPENAI_BASE_URL: "https://untrusted", HTTPS_PROXY: "http://untrusted", CODEX_ACCESS_TOKEN: "secret" })).toEqual({ CODEX_HOME: "/isolated", PATH: "/bin", HOME: "/host" });
});

test("refresh shares one managed credential file, coalesces concurrent callers, cleans isolated workspace", async () => {
  const dir = await home();
  const source = join(dir, "auth.json");
  await writeFile(source, JSON.stringify(auth()));
  let count = 0;
  let isolated = "";
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  const run = async (tempHome: string, workspace: string) => {
    count++;
    isolated = workspace;
    expect(await readlink(join(tempHome, "auth.json"))).toBe(await realpath(source));
    expect((await lstat(tempHome)).mode & 0o777).toBe(0o700);
    await held;
    await writeFile(join(tempHome, "auth.json"), JSON.stringify(auth(jwt(3000))));
  };
  const refresher = new CodexRefresher(run);
  const a = refresher.refresh(dir);
  const b = refresher.refresh(dir);
  await Bun.sleep(20);
  release();
  await Promise.all([a, b]);
  expect(count).toBe(1);
  expect((await readLocalCodexAuth(undefined, { home: dir, now: 1000 })).accessToken).toBe(jwt(3000));
  expect(await lstat(isolated).catch(() => undefined)).toBeUndefined();
});

test("an app-server atomic auth replacement updates managed store without keeping a credential copy", async () => {
  const dir = await home();
  await writeFile(join(dir, "auth.json"), JSON.stringify(auth()));
  await new CodexRefresher(async (tempHome) => {
    await unlink(join(tempHome, "auth.json"));
    await writeFile(join(tempHome, "auth.json"), JSON.stringify(auth(jwt(3000))));
  }).refresh(dir);
  expect((await readLocalCodexAuth(undefined, { home: dir, now: 1000 })).accessToken).toBe(jwt(3000));
  expect((await lstat(join(dir, "auth.json"))).mode & 0o777).toBe(0o600);
});

test("concurrent external account changes are never overwritten by an isolated atomic refresh", async () => {
  const dir = await home();
  await writeFile(join(dir, "auth.json"), JSON.stringify(auth()));
  await expect(new CodexRefresher(async (tempHome) => {
    await unlink(join(tempHome, "auth.json"));
    await writeFile(join(tempHome, "auth.json"), JSON.stringify(auth(jwt(3000))));
    await writeFile(join(dir, "auth.json"), JSON.stringify(auth(jwt(4000, "different-account"), "different-account")));
  }).refresh(dir)).rejects.toThrow("authentication is unavailable or invalid");
  expect(JSON.parse(await readFile(join(dir, "auth.json"), "utf8")).tokens.account_id).toBe("different-account");
});

test("zero keys starts no auth process; malformed markers and absent dedicated stores have no token, the other keys theirs", async () => {
  let called = false;
  const deps = { refresh: async () => { called = true; }, read: async (accountId: string) => ({ accountId, accessToken: "good-token", expiresAt: Date.now() + 10 * 86_400_000 }) };
  (await startCodexRefresh({ keys: [], onToken() {} }, deps)).stop();
  expect(called).toBe(false);
  for (const bad of [{ ...key, name: "bad", value: "api-key" }, { ...key, name: "bad", home: "" }]) {
    const published: [string, string | undefined][] = [];
    (await startCodexRefresh({ keys: [bad, key], onToken(name, token) { published.push([name, token]); } }, deps)).stop();
    expect(published).toEqual([["bad", undefined], ["codex", "good-token"]]);
  }
  expect(called).toBe(false);
});

test("initial refresh completes before token publication; failed readiness revokes rather than reuses credentials", async () => {
  const calls: string[] = [];
  const callbacks: unknown[] = [];
  const deps = {
    refresh: async () => { calls.push("refresh"); },
    read: async (accountId: string) => { calls.push(accountId); return { accountId, accessToken: "access-test-token", expiresAt: Date.now() + 3_600_000 }; },
  };
  const broker = await startCodexRefresh({ keys: [key], onToken(name, token) { calls.push("publish"); callbacks.push([name, token]); } }, deps);
  broker.stop();
  // A token with an hour left is due: the store is refreshed and read again before anything is published.
  expect(calls).toEqual(["account-1", "refresh", "account-1", "publish"]);
  expect(callbacks).toEqual([["codex", "access-test-token"]]);
  callbacks.length = 0;
  // Not ready at the start: published as having no token, and the keeper still resolves (its key's bots wait).
  (await startCodexRefresh({ keys: [key], onToken(name, token) { callbacks.push([name, token]); } }, { refresh: async () => { throw new Error("secret failure"); } })).stop();
  expect(callbacks).toEqual([["codex", undefined]]);
});

test("a failed background refresh keeps a still-valid token, revokes an unusable one; stopped watchers never publish a late refreshed token", async () => {
  const published: unknown[] = [];
  const logs: string[] = [];
  let count = 0;
  const clock = fakeClock(Date.now());
  let expiresAt = clock.now() + 10 * 86_400_000;
  const broker = await startCodexRefresh({ keys: [key], onToken(_name, token) { published.push(token); }, log(text) { logs.push(text); } }, {
    refresh: async () => { count++; throw new Error("secret failure"); },
    read: async (accountId) => ({ accountId, accessToken: "first", expiresAt }),
    now: clock.now, after: clock.after,
  });
  expect([count, published]).toEqual([0, ["first"]]);
  expiresAt = clock.now() + 3_600_000; // now due
  await clock.advance(60_000);
  expect([count, published]).toEqual([1, ["first"]]);
  expect(logs).toEqual(["Codex subscription refresh failed; its current token stays in use, next try in 30 s"]);
  expiresAt = clock.now();
  await clock.advance(30_000);
  broker.stop();
  expect([count, published]).toEqual([2, ["first", undefined]]);
  expect(logs.at(-1)).toBe("Codex subscription refresh failed; its gateway credential was revoked");
  await clock.advance(3_600_000);
  expect(count).toBe(2);

  published.length = 0;
  count = 0;
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((done) => { entered = done; });
  const held = new Promise<void>((done) => { release = done; });
  const lateClock = fakeClock(Date.now());
  const firstExpiry = lateClock.now() + 1.5 * 86_400_000;
  const late = await startCodexRefresh({ keys: [key], onToken(_name, token) { published.push(token); } }, {
    refresh: async () => { count++; entered(); await held; },
    read: async (accountId) => ({ accountId, accessToken: `token-${count}`, expiresAt: count ? lateClock.now() + 10 * 86_400_000 : firstExpiry }),
    now: lateClock.now, after: lateClock.after,
  });
  const running = lateClock.advance(13 * 3_600_000); // past the point a day before its expiry
  await started;
  late.stop();
  release();
  await running;
  expect(published).toEqual(["token-0"]);
});

/** A fake Codex app-server that counts refreshes: each `account/read {refreshToken: true}` rotates the store as Codex does. */
async function countingCodex(dir: string, lifetimeMs = 10 * 86_400_000) {
  const counter = join(dir, "refreshes");
  const script = join(dir, "counting-codex");
  await writeFile(script, `#!${process.execPath}
import {createInterface} from 'node:readline';
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
createInterface({input:process.stdin}).on('line', line => {
  const packet=JSON.parse(line);
  if (packet.id===1) console.log(JSON.stringify({id:1,result:{}}));
  if (packet.id===2) {
    if (packet.params?.refreshToken) {
      appendFileSync(${JSON.stringify(counter)}, 'x');
      const store=join(process.env.CODEX_HOME,'auth.json');
      const auth=JSON.parse(readFileSync(store,'utf8'));
      const now=Date.now();
      const claims={iat:Math.floor(now/1000),exp:Math.floor((now+${lifetimeMs})/1000),'https://api.openai.com/auth':{chatgpt_account_id:auth.tokens.account_id}};
      auth.tokens.access_token='e30.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.rotated';
      auth.tokens.refresh_token='refresh-rotated-'+now;
      auth.last_refresh=new Date(now).toISOString();
      writeFileSync(store, JSON.stringify(auth));
    }
    console.log(JSON.stringify({id:2,result:{account:{type:'chatgpt'}}}));
  }
});`, { mode: 0o700 });
  return { script, refreshes: async () => (await readFile(counter, "utf8").catch(() => "")).length };
}

/** A clock of the test's own and the timers the keeper sets on it: `advance` runs each one that comes due, in order. */
function fakeClock(start: number) {
  let clock = start;
  const timers: { at: number; run: () => Promise<void> }[] = [];
  return {
    now: () => clock,
    after: (ms: number, run: () => Promise<void>) => {
      const timer = { at: clock + ms, run };
      timers.push(timer);
      return () => { timers.splice(timers.indexOf(timer) >>> 0, 1); };
    },
    async advance(ms: number) {
      const until = clock + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > until) break;
        timers.shift();
        clock = next.at;
        await next.run();
      }
      clock = until;
    },
  };
}

const claimsToken = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify({ ...claims, "https://api.openai.com/auth": { chatgpt_account_id: "account-1" } })).toString("base64url")}.test-signature`;

test("an hour on a fresh token exchanges nothing; a token near its expiry is refreshed exactly once", async () => {
  for (const [label, left, expected] of [["fresh", 10 * 86_400_000, 0], ["near expiry", 2 * 3_600_000, 1]] as const) {
    const dir = await home();
    const store = join(dir, "store");
    await mkdir(store);
    const start = Date.now();
    const token = claimsToken({ iat: Math.floor((start - 8 * 3_600_000) / 1000), exp: Math.floor((start + left) / 1000) });
    await writeFile(join(store, "auth.json"), JSON.stringify({ ...auth(token), last_refresh: new Date(start - 8 * 3_600_000).toISOString() }));
    const codex = await countingCodex(dir);
    const clock = fakeClock(start);
    const refresher = new CodexRefresher((tempHome, cwd) => runCodexAuthServer(tempHome, cwd, codex.script, 5000));
    const published: unknown[] = [];
    const keeper = await startCodexRefresh({ keys: [{ ...key, home: store }], onToken(_name, value) { published.push(value); } }, {
      refresh: (path) => refresher.refresh(path), now: clock.now, after: clock.after,
    });
    await clock.advance(3_600_000);
    keeper.stop();
    expect([label, await codex.refreshes()]).toEqual([label, expected]);
    const now = (await readLocalCodexAuth("account-1", { home: store })).accessToken;
    expect(published).toEqual(expected === 0 ? [token] : [now]);
    if (expected) expect(now).not.toBe(token);
  }
});

test("a store past Codex's own refresh age is refreshed; a refresh that leaves it due backs off instead of retrying every minute", async () => {
  const start = Date.now();
  const clock = fakeClock(start);
  const stale = { accountId: "account-1", accessToken: "stale", expiresAt: start + 30 * 86_400_000, lastRefreshAt: start - 9 * 86_400_000 };
  let refreshes = 0;
  const logs: string[] = [];
  const keeper = await startCodexRefresh({ keys: [key], onToken() {}, log(text) { logs.push(text); } }, {
    // Codex answers account/read even when its refresh failed: the store stays as it was.
    refresh: async () => { refreshes++; },
    read: async () => stale,
    now: clock.now, after: clock.after,
  });
  await clock.advance(3_600_000);
  keeper.stop();
  // At start, then 30 s, 1, 2, 4, 8 and 16 min later; the next would be 32 min after that, past the hour.
  expect(refreshes).toBe(7);
  expect(logs).toHaveLength(7);
  expect(logs.at(-1)).toBe("Codex subscription refresh failed; its current token stays in use, next try in 30 min");
});

test("auth-only child sends only initialization and refresh RPCs and rejects non-subscription auth", async () => {
  const dir = await home();
  const packets = join(dir, "packets.jsonl");
  const script = join(dir, "fake-codex");
  await writeFile(script, `#!${process.execPath}
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
createInterface({input:process.stdin}).on('line', line => {
  const packet=JSON.parse(line);
  appendFileSync(${JSON.stringify(packets)}, line+'\\n');
  if (packet.id===1) console.log(JSON.stringify({id:1,result:{}}));
  if (packet.id===2) console.log(JSON.stringify({id:2,result:{account:{type:'chatgpt'}}}));
});`, { mode: 0o700 });
  await runCodexAuthServer(dir, dir, script, 1000);
  const sent = (await readFile(packets, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  expect(sent.map((packet) => packet.method)).toEqual(["initialize", "initialized", "account/read"]);
  expect(sent[2].params).toEqual({ refreshToken: true });
  await writeFile(script, `#!${process.execPath}
import {createInterface} from 'node:readline';
createInterface({input:process.stdin}).on('line', line => {
 const packet=JSON.parse(line);
 if(packet.id===1) console.log(JSON.stringify({id:1,result:{}}));
 if(packet.id===2) console.log(JSON.stringify({id:2,result:{account:{type:'apiKey'}}}));
});`);
  await expect(runCodexAuthServer(dir, dir, script, 1000)).rejects.toThrow("authentication is unavailable or invalid");
});

test("auth-only child startup failure and timeout terminate cleanly without exposing raw protocol errors", async () => {
  const dir = await home();
  await expect(runCodexAuthServer(dir, dir, join(dir, "missing-command"), 1000)).rejects.toThrow("authentication is unavailable or invalid");
  const script = join(dir, "stalled-codex");
  await writeFile(script, `#!${process.execPath}
process.on('SIGTERM',()=>{});setInterval(()=>{},1000);`, { mode: 0o700 });
  const start = Date.now();
  await expect(runCodexAuthServer(dir, dir, script, 50)).rejects.toThrow("authentication is unavailable or invalid");
  expect(Date.now() - start).toBeLessThan(2000);
});


test("dedicated homes support distinct portable subscriptions without consulting a global CLI login", async () => {
  await expect(readLocalCodexAuth()).rejects.toThrow("authentication is unavailable or invalid");
  const homes: string[] = [];
  const tokens: unknown[] = [];
  const broker = await startCodexRefresh({
    keys: [key, { name: "second", value: "codex-chatgpt:account-2", home: "/dedicated/auth-2" }],
    onToken(name, token) { tokens.push([name, token]); },
  }, {
    refresh: async (home) => { homes.push(home); },
    read: async (accountId, home) => ({ accountId, accessToken: home, expiresAt: Date.now() + 3_600_000 }),
  });
  broker.stop();
  expect(homes).toEqual(["/dedicated/auth-1", "/dedicated/auth-2"]);
  expect(tokens).toEqual([["codex", "/dedicated/auth-1"], ["second", "/dedicated/auth-2"]]);
});

test("a store fixed from outside while its refresh backs off is read at the usual pace again, never once a second", async () => {
  const start = Date.now();
  const clock = fakeClock(start);
  let fixed = false, reads = 0, refreshes = 0;
  const keeper = await startCodexRefresh({ keys: [key], onToken() {} }, {
    refresh: async () => { refreshes++; }, // Codex answers, the store stays as it was
    read: async (accountId) => {
      reads++;
      return fixed ? { accountId, accessToken: "fresh", expiresAt: clock.now() + 10 * 86_400_000, lastRefreshAt: clock.now() }
        : { accountId, accessToken: "stale", expiresAt: start + 30 * 86_400_000, lastRefreshAt: start - 9 * 86_400_000 };
    },
    now: clock.now, after: clock.after,
  });
  expect(refreshes).toBe(1); // failed: it backs off
  fixed = true; // renewed by another process
  reads = 0;
  await clock.advance(10 * 60_000);
  keeper.stop();
  expect(refreshes).toBe(1);
  expect(reads).toBeLessThanOrEqual(11); // a read a minute
});

test("a keeper started again (a reload) while its store's refresh backs off does not retry at once", async () => {
  const { codexKeeper, codexSubscription } = await import("../../src/agent-adapters/codex-app-server/credential-source");
  const { credentialRoot } = await import("../../src/app/credential-sources");
  const config = await home();
  const store = join(config, "codex-auth", "codex");
  await mkdir(store, { recursive: true });
  // Valid for two more hours: due, and still usable while the refresh fails.
  const now = Date.now();
  await writeFile(join(store, "auth.json"), JSON.stringify(auth(claimsToken({ iat: Math.floor((now - 8 * 3_600_000) / 1000), exp: Math.floor((now + 2 * 3_600_000) / 1000) }))));
  let refreshes = 0;
  const refresher = new CodexRefresher(async () => { refreshes++; });
  const keeper = codexKeeper(credentialRoot(join(config, "household.yaml"), codexSubscription), refresher);
  const keys = [{ name: "codex", provider: "openai" as const, value: key.value }];
  const first = await keeper({ keys, onToken() {} });
  first.stop();
  expect(refreshes).toBe(1);
  const again = await keeper({ keys, onToken() {} });
  again.stop();
  expect(refreshes).toBe(1);
});

test("keepers rebuilt during a backoff on a store whose token expired try nothing more; the running keeper renews at once as its token lapses, then backs off", async () => {
  const clock = fakeClock(Date.now());
  const failures: RefreshFailures = new Map();
  let refreshes = 0, expiresAt = clock.now() + 3_600_000; // due, still usable
  const deps = {
    refresh: async () => { refreshes++; }, // the store stays as it was
    read: async (accountId: string) => ({ accountId, accessToken: "token", expiresAt, lastRefreshAt: clock.now() - 86_400_000 }),
    now: clock.now, after: clock.after, failures, retryMs: 5 * 60_000,
  };
  const running = await startCodexRefresh({ keys: [key], onToken() {} }, deps);
  expect(refreshes).toBe(1); // failed: five minutes' backoff
  expiresAt = clock.now() + 30_000; // now expired for the keepers that start
  const refreshed: number[] = [];
  for (let i = 0; i < 3; i++) {
    await clock.advance(40_000);
    // Each starts with no token for its key (its bots wait), and refreshes nothing during the backoff.
    const before = refreshes;
    const published: (string | undefined)[] = [];
    (await startCodexRefresh({ keys: [key], onToken(_name, token) { published.push(token); } }, deps)).stop();
    expect(published).toEqual([undefined]);
    expect(refreshes).toBe(before);
    refreshed.push(refreshes);
  }
  // The running keeper had handed the token out: at its next look (a minute in) it found it unusable and tried once.
  expect(refreshed).toEqual([1, 2, 2]);
  // That one failed too: ten minutes' backoff now, never a retry every minute.
  await clock.advance(5 * 60_000);
  expect(refreshes).toBe(2);
  await clock.advance(5 * 60_000);
  running.stop();
  expect(refreshes).toBe(3);
});

test("a token that runs out while its store's refresh backs off is renewed at once, said in the log; a renewal that brings one back keeps it", async () => {
  for (const outcome of ["fails", "renews"] as const) {
    const clock = fakeClock(Date.now());
    const start = clock.now();
    let refreshes = 0;
    let token = { accessToken: "first", expiresAt: start + 20 * 60_000 }; // due, still usable for 20 minutes
    const published: (string | undefined)[] = [];
    const logs: string[] = [];
    const renewals: [string, boolean][] = [];
    const keeper = await startCodexRefresh({
      keys: [key], onToken(_name, value) { published.push(value); }, log(text) { logs.push(text); },
      renewing(name, underway) { renewals.push([name, underway]); },
    }, {
      // The first refresh fails (its store stays due): a 30-minute backoff. The next renews, when it may.
      refresh: async () => { refreshes++; if (refreshes > 1 && outcome === "renews") token = { accessToken: "second", expiresAt: clock.now() + 10 * 86_400_000 }; },
      read: async (accountId) => ({ accountId, ...token, lastRefreshAt: start - 86_400_000 }),
      now: clock.now, after: clock.after, retryMs: 30 * 60_000, intervalMs: 3_600_000,
    });
    expect([refreshes, published]).toEqual([1, ["first"]]);
    // Its token runs out inside the backoff: the keeper wakes as it goes and tries at once, not 10 minutes later.
    await clock.advance(20 * 60_000);
    keeper.stop();
    expect([outcome, refreshes]).toEqual([outcome, 2]);
    expect(renewals).toEqual([["codex", true], ["codex", false], ["codex", true], ["codex", false]]);
    if (outcome === "fails") {
      expect(published).toEqual(["first", undefined]);
      expect(logs.at(-1)).toBe("Codex subscription refresh failed; its gateway credential was revoked");
    } else {
      expect(published).toEqual(["first", "second"]);
    }
  }
});

test("a keeper started between a refresh and its recorded outcome waits for that outcome: one exchange, not two", async () => {
  const clock = fakeClock(Date.now());
  let refreshes = 0, gated = false;
  let entered!: () => void, release!: () => void;
  const inGap = new Promise<void>((done) => { entered = done; });
  const gate = new Promise<void>((done) => { release = done; });
  const deps = {
    // Codex answers, the store stays as it was (still due): the outcome is a backoff.
    refresh: async () => { refreshes++; },
    read: async (accountId: string) => {
      // The renewing keeper's read of the store after its refresh: held, so a reload lands in that gap.
      if (refreshes === 1 && !gated) { gated = true; entered(); await gate; }
      return { accountId, accessToken: "token", expiresAt: clock.now() + 3_600_000, lastRefreshAt: clock.now() - 86_400_000 };
    },
    now: clock.now, after: clock.after, failures: new Map(), reservations: new Map(),
  };
  const first = startCodexRefresh({ keys: [key], onToken() {} }, deps);
  await inGap;
  const second = startCodexRefresh({ keys: [key], onToken() {} }, deps);
  release();
  (await first).stop();
  (await second).stop();
  expect(refreshes).toBe(1);
  expect(deps.failures.get(key.home)?.count).toBe(1);
});

test("a reload that would read the store while another keeper checks it waits for that check: it never reads the token being exchanged", async () => {
  const clock = fakeClock(Date.now());
  let refreshes = 0, fresh = false;
  const token = (accountId: string, isFresh: boolean) => isFresh
    ? { accountId, accessToken: "new", expiresAt: clock.now() + 10 * 86_400_000, lastRefreshAt: clock.now() }
    : { accountId, accessToken: "old", expiresAt: clock.now() + 3_600_000, lastRefreshAt: clock.now() - 86_400_000 };
  const shared = { now: clock.now, after: clock.after, failures: new Map(), reservations: new Map(),
    refresh: async () => { refreshes++; fresh = true; } }; // the exchange works: a new token
  const running = startCodexRefresh({ keys: [key], onToken() {} }, { ...shared, read: async (accountId: string) => token(accountId, fresh) });
  // The reload's read: what the store holds when it reads, handed back only once the other keeper is done.
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const reload = startCodexRefresh({ keys: [key], onToken() {} }, { ...shared, read: async (accountId: string) => { const seen = fresh; await gate; return token(accountId, seen); } });
  (await running).stop();
  release();
  (await reload).stop();
  expect(refreshes).toBe(1);
});

test("once Household is stopping (mayRenew false) a due store starts no refresh, schedules nothing and says no failure; before, it refreshes", async () => {
  const clock = fakeClock(Date.now());
  let open = true, refreshes = 0;
  const logs: string[] = [];
  const renewing: string[] = [];
  const broker = await startCodexRefresh({ keys: [key], onToken() {}, log(text) { logs.push(text); }, renewing(name, underway) { renewing.push(`${name} ${underway}`); }, mayRenew: () => open }, {
    refresh: async () => { refreshes++; },
    read: async (accountId) => ({ accountId, accessToken: "first", expiresAt: clock.now() + 3_600_000 }), // due, every time
    now: clock.now, after: clock.after,
  });
  expect(refreshes).toBe(1); // due at the first look: refreshed while it may
  open = false;
  await clock.advance(10 * 60_000);
  expect([refreshes, logs.filter((line) => !line.includes("next try")), renewing]).toEqual([1, [], ["codex true", "codex false"]]);
  open = true;
  await clock.advance(60 * 60_000);
  expect(refreshes).toBe(1); // it scheduled nothing more: the stop that closed it stops it
  broker.stop();
});
