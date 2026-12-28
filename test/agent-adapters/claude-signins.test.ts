import { expect, test } from "bun:test";
import { keyUse } from "../../src/core/agent";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { claudeSignin, ClaudeSignins, SigninState, SigninStore, startClaudeRefresh } from "../../src/agent-adapters/claude-code-tmux/credential-source";
import { configKeys } from "../../src/app/credential-sources";
import { knownChannelKinds } from "../../src/app/kinds";
import { ConfigStore } from "../../src/infra/config-store";
import type { SigninVm } from "../../src/core/credential-source";
import { credentialsFile, type ClaudeCredentials } from "../../src/agent-adapters/claude-code-tmux/signin";
import { petKeys } from "../../src/app/keys";
import { claudeCodeTmux } from "../plugins/claude-code-kit";
import { decide } from "../../src/core/egress";
import { tempDir, waitFor } from "../helpers";

/**
 * How long a renewal its timer starts (a second at the soonest) may take to be seen done: a busy machine fires timers
 * late and is slow to write the store.
 */
const RENEWED_WITHIN_MS = 4000;

const HOUR = 3_600_000;
const account = { email: "me@example.com", orgId: "org-1", orgName: "Home", subscriptionType: "max" };
const status = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", ...account });
const credentials = (access: string, expiresAt: number, endsAt = Date.now() + 20 * 24 * HOUR): ClaudeCredentials =>
  ({ accessToken: `sk-ant-oat01-${access}`, refreshToken: `sk-ant-ort01-${access}`, expiresAt, refreshTokenExpiresAt: endsAt, scopes: ["user:inference", "user:mcp_servers"] });

/** A sign-in VM that renews to `next` (or, with `org`, for another account); its uses are counted. */
function renewingVm(next: ClaudeCredentials, org = "org-1") {
  const used = { launched: 0, closed: 0 };
  const launch = async (): Promise<SigninVm> => {
    used.launched++;
    return {
      exec: async (command) => {
        const words = command.join(" ");
        if (words.startsWith("sh -c")) return { ok: true, output: "" };
        if (command[0] === "cat") return { ok: true, output: credentialsFile(next) };
        if (words.includes("claude auth status")) return { ok: true, output: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", ...account, orgId: org }) };
        return { ok: false, output: "" };
      },
      close: async () => { used.closed++; },
    };
  };
  return { launch, used };
}

test("a sign-in is kept private (0700 folder, 0600 files), read back whole, and forgotten with its key", async () => {
  const root = join(tempDir(), "claude-auth");
  const store = new SigninStore(root);
  const saved = credentials("a", Date.now() + 8 * HOUR);
  await store.save("claude", saved, account, 123);
  expect(statSync(root).mode & 0o777).toBe(0o700);
  expect(statSync(join(root, "claude", "credentials.json")).mode & 0o777).toBe(0o600);
  expect(await store.credentials("claude")).toEqual(saved);
  expect(store.infoNow("claude")).toEqual({ ...account, renewedAt: 123, expiresAt: saved.expiresAt, endsAt: saved.refreshTokenExpiresAt });
  expect(() => store.folder("../x")).toThrow("invalid key name");
  await store.remove("claude");
  expect(store.infoNow("claude")).toBeUndefined();
  await expect(store.credentials("claude")).rejects.toThrow("sign in again");
});

test("a sign-in: its VM gives the link, the code saves the key as a reference to the account, and the VM goes either way", async () => {
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  let typed = false;
  const closed: string[] = [];
  const saved: { name: string; value: string }[] = [];
  const signins = new ClaudeSignins({
    store,
    state: new SigninState(),
    launch: async () => ({
      exec: async (command) => {
        const words = command.join(" ");
        if (words.startsWith("tmux capture-pane")) return { ok: true, output: "visit: https://claude.com/cai/oauth/authorize?code=true&state=x" };
        if (words.startsWith("tmux send-keys")) { typed = true; return { ok: true, output: "" }; }
        if (command[0] === "cat") return typed ? { ok: true, output: credentialsFile(credentials("a", Date.now() + 8 * HOUR)) } : { ok: false, output: "" };
        if (words.includes("claude auth status")) return { ok: true, output: status };
        return { ok: false, output: "" };
      },
      close: async () => { closed.push("vm"); },
    }),
    saveKey: async (name, value) => { saved.push({ name, value }); },
  });
  const started = await signins.start("claude");
  expect(started.url).toStartWith("https://claude.com/cai/oauth/authorize");
  expect(await signins.finish(started.id, "Abcdefgh1234#Ijklmnop5678")).toEqual(account);
  expect(saved).toEqual([{ name: "claude", value: "claude-signin:org-1" }]);
  expect(store.infoNow("claude")?.email).toBe("me@example.com");
  expect(closed).toEqual(["vm"]);
  await expect(signins.finish(started.id, "Abcdefgh1234#Ijklmnop5678")).rejects.toThrow("start it again");
});

test("keeping sign-ins: the first look publishes what there is without a VM; a due token is renewed by a timer, the new one published", async () => {
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  await store.save("claude", credentials("old", Date.now() + 30 * 60_000), account);
  const vm = renewingVm(credentials("new", Date.now() + 8 * HOUR));
  const published: (string | undefined)[] = [];
  const keeper = await startClaudeRefresh({ keys: [{ name: "claude", value: "claude-signin:org-1" }], onToken: (_, token) => void published.push(token) }, { store, state: new SigninState(), launch: vm.launch });
  // Inside a network reload a VM (which needs one of its own) would wait for it forever: none on the first look.
  expect(vm.used.launched).toBe(0);
  expect(published).toEqual(["sk-ant-oat01-old"]);
  await waitFor(() => published.length === 2, RENEWED_WITHIN_MS);
  expect(vm.used).toEqual({ launched: 1, closed: 1 });
  expect(published).toEqual(["sk-ant-oat01-old", "sk-ant-oat01-new"]);
  expect((await store.credentials("claude")).refreshToken).toBe("sk-ant-ort01-new");
  keeper.stop();
});

test("the first-look rule: a token due at the first look is renewed once the reload it runs in has committed (committed true), never before; a reload that failed or was replaced (false) starts none", async () => {
  const keys = [{ name: "claude", value: "claude-signin:org-1" }];
  // Committed: nothing boots while the reload runs (well past the soonest timer), the renewal follows its commit.
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  await store.save("claude", credentials("old", Date.now() + 30 * 60_000), account);
  const vm = renewingVm(credentials("new", Date.now() + 8 * HOUR));
  const published: (string | undefined)[] = [];
  let commit!: (committed: boolean) => void;
  const keeper = await startClaudeRefresh({ keys, onToken: (_, token) => void published.push(token), committed: new Promise<boolean>((done) => { commit = done; }) }, { store, state: new SigninState(), launch: vm.launch });
  expect(published).toEqual(["sk-ant-oat01-old"]);
  // Past when its timer renews (a second at the soonest; RENEWED_WITHIN_MS on a busy machine).
  await Bun.sleep(RENEWED_WITHIN_MS);
  expect(vm.used.launched).toBe(0);
  commit(true);
  await waitFor(() => published.length === 2, RENEWED_WITHIN_MS);
  expect(vm.used).toEqual({ launched: 1, closed: 1 });
  expect(published).toEqual(["sk-ant-oat01-old", "sk-ant-oat01-new"]);
  keeper.stop();
  // Not committed: nothing is scheduled; the next keeper's first look decides again.
  const other = new SigninStore(join(tempDir(), "claude-auth"));
  await other.save("claude", credentials("old", Date.now() + 30 * 60_000), account);
  const idle = renewingVm(credentials("new", Date.now() + 8 * HOUR));
  const failed = await startClaudeRefresh({ keys, onToken: () => {}, committed: Promise.resolve(false) }, { store: other, state: new SigninState(), launch: idle.launch });
  await Bun.sleep(1500);
  expect(idle.used.launched).toBe(0);
  failed.stop();
}, 15_000);

test("once Household is stopping (mayRenew false) a due token boots no renewal VM, logs no failure and schedules nothing", async () => {
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  await store.save("claude", credentials("old", Date.now() + 30 * 60_000), account);
  const vm = renewingVm(credentials("new", Date.now() + 8 * HOUR));
  const logs: string[] = [];
  const renewing: string[] = [];
  const keeper = await startClaudeRefresh({ keys: [{ name: "claude", value: "claude-signin:org-1" }], onToken: () => {}, log: (text) => logs.push(text), renewing: (name, underway) => renewing.push(`${name} ${underway}`), mayRenew: () => false }, { store, state: new SigninState(), launch: vm.launch });
  await waitFor(() => renewing.length === 2, RENEWED_WITHIN_MS); // its timer's renewal, refused at the gate
  expect([vm.used.launched, logs, renewing]).toEqual([0, [], ["claude true", "claude false"]]);
  expect((await store.credentials("claude")).refreshToken).toBe("sk-ant-ort01-old");
  keeper.stop();
});

test("a stop that begins while the renewal VM boots: the VM closes before the refresh token goes in, logging nothing; one failing after its refresh token went in is said", async () => {
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  await store.save("claude", credentials("old", Date.now() + 30 * 60_000), account);
  let open = true;
  const commands: string[] = [];
  let closed = 0;
  const launch = async (): Promise<SigninVm> => {
    open = false; // the stop's first step, while the VM boots
    return { exec: async (command) => { commands.push(command.join(" ")); return { ok: false, output: "" }; }, close: async () => { closed++; } };
  };
  const logs: string[] = [];
  const keeper = await startClaudeRefresh({ keys: [{ name: "claude", value: "claude-signin:org-1" }], onToken: () => {}, log: (text) => logs.push(text), mayRenew: () => open }, { store, state: new SigninState(), launch });
  await waitFor(() => closed === 1, RENEWED_WITHIN_MS);
  expect([commands, closed, logs]).toEqual([[], 1, []]);
  keeper.stop();
  // Failing after the refresh token went in, Household stopping meanwhile: the old tokens may be dead, so it is said
  // (nothing is scheduled: the next start looks again).
  const failing = new SigninStore(join(tempDir(), "claude-auth"));
  await failing.save("claude", credentials("old", Date.now() + 30 * 60_000), account);
  let stopping = false;
  const quiet: string[] = [];
  const second = await startClaudeRefresh({ keys: [{ name: "claude", value: "claude-signin:org-1" }], onToken: () => {}, log: (text) => quiet.push(text), mayRenew: () => !stopping }, { store: failing, state: new SigninState(), launch: async () => ({ exec: async () => { stopping = true; return { ok: false, output: "" }; }, close: async () => {} }) });
  await waitFor(() => quiet.length > 0, RENEWED_WITHIN_MS);
  await Bun.sleep(100);
  expect(quiet).toEqual(["Claude sign-in 'claude': renewal failed; its token holds for now"]);
  second.stop();
});

test("a keeper ended while its renewal's exchange is under way (its harness turned off, a reload): the exchange goes on; failing, it is said", async () => {
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  await store.save("claude", credentials("old", Date.now() + 30 * 60_000), account);
  let fail!: () => void;
  const failing = new Promise<void>((resolve) => { fail = resolve; });
  let exchanging = false;
  let closed = 0;
  const logs: string[] = [];
  const keeper = await startClaudeRefresh({ keys: [{ name: "claude", value: "claude-signin:org-1" }], onToken: () => {}, log: (text) => logs.push(text) }, {
    store, state: new SigninState(),
    launch: async () => ({ exec: async () => { exchanging = true; await failing; return { ok: false, output: "" }; }, close: async () => { closed++; } }),
  });
  await waitFor(() => exchanging, RENEWED_WITHIN_MS);
  keeper.stop();
  await Bun.sleep(100);
  expect([closed, logs]).toEqual([0, []]); // not cut by its keeper's end
  fail();
  await waitFor(() => logs.length > 0 && closed === 1, 5_000);
  expect(logs).toEqual(["Claude sign-in 'claude': renewal failed; its token holds for now"]);
});

test("a renewal failing as Household stops is said over only after its failure's line, however slow the read that picks its words", async () => {
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  await store.save("claude", credentials("old", Date.now() + 30 * 60_000), account);
  let stopping = false;
  const events: string[] = [];
  const read = store.credentials.bind(store);
  store.credentials = async (name: string) => { if (stopping) await Bun.sleep(300); return read(name); };
  const keeper = await startClaudeRefresh({
    keys: [{ name: "claude", value: "claude-signin:org-1" }], onToken: () => {}, mayRenew: () => !stopping,
    log: (text) => events.push(`log ${text}`), renewing: (name, underway) => events.push(`${name} ${underway}`),
  }, { store, state: new SigninState(), launch: async () => ({ exec: async () => { stopping = true; return { ok: false, output: "" }; }, close: async () => {} }) });
  await waitFor(() => events.includes("claude false"), RENEWED_WITHIN_MS + 2_000);
  expect(events).toEqual(["claude true", "log Claude sign-in 'claude': renewal failed; its token holds for now", "claude false"]);
  keeper.stop();
});

test("a token that runs out while a failed renewal backs off is withdrawn as it does and renewed at once, not when the backoff ends (once its reload has handed it over)", async () => {
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  const old = credentials("old", Date.now() + 1500);
  await store.save("claude", old, account);
  const state = new SigninState();
  state.retryAt.set("claude", Date.now() + 5 * 60_000); // a renewal failed a moment ago
  const vm = renewingVm(credentials("new", Date.now() + 8 * HOUR));
  const published: (string | undefined)[] = [];
  const expiries: (number | undefined)[] = [];
  /** Renewals and publications, in order. */
  const order: string[] = [];
  // Its reload commits after the token ran out (a slow apply): the renewal waits for the commit, the expiry never does.
  let commit!: (committed: boolean) => void;
  const keeper = await startClaudeRefresh({
    keys: [{ name: "claude", value: "claude-signin:org-1" }],
    onToken: (_, token, expiresAt) => { published.push(token); expiries.push(expiresAt); order.push(`token ${token ?? "none"}`); },
    renewing: (_, underway) => void order.push(underway ? "renewing" : "renewed"),
    committed: new Promise<boolean>((done) => { commit = done; }),
  }, { store, state, launch: vm.launch });
  try {
    expect([vm.used.launched, published]).toEqual([0, ["sk-ant-oat01-old"]]);
    // Published with when it runs out: whoever stages it never writes it once that has passed.
    expect(expiries).toEqual([old.expiresAt]);
    await Bun.sleep(2000);
    expect(vm.used.launched).toBe(0);
    commit(true);
    await waitFor(() => order.includes("renewed"), RENEWED_WITHIN_MS);
    expect(vm.used.launched).toBe(1);
    // Withdrawn once its renewal is under way (a request in between is held, not refused): meanwhile requests wait for
    // the new one, never carry the dead one.
    expect(published).toEqual(["sk-ant-oat01-old", undefined, "sk-ant-oat01-new"]);
    expect(order).toEqual(["token sk-ant-oat01-old", "renewing", "token none", "token sk-ant-oat01-new", "renewed"]);
  } finally {
    keeper.stop();
  }
});

test("the first-look rule holds whichever timer reaches the renewal: a token that becomes due while its reload is pending is not renewed before the commit, and never once that reload failed", async () => {
  const keys = [{ name: "claude", value: "claude-signin:org-1" }];
  const run = async (end: boolean) => {
    const store = new SigninStore(join(tempDir(), "claude-auth"));
    // Not due at the first look: due 1.2 s later, through the ordinary timer.
    await store.save("claude", credentials("old", Date.now() + 90 * 60_000 + 1200), account);
    const vm = renewingVm(credentials("new", Date.now() + 8 * HOUR));
    const published: (string | undefined)[] = [];
    let commit!: (committed: boolean) => void;
    const keeper = await startClaudeRefresh({ keys, onToken: (_, token) => void published.push(token), committed: new Promise<boolean>((done) => { commit = done; }) }, { store, state: new SigninState(), launch: vm.launch });
    await Bun.sleep(1650);
    expect(vm.used.launched).toBe(0);
    commit(end);
    return { keeper, vm, published };
  };
  const failed = await run(false);
  await Bun.sleep(1500);
  expect(failed.vm.used.launched).toBe(0);
  failed.keeper.stop();
  const committed = await run(true);
  // Its timer may look again first (publishing the same token): the renewal is what is waited for.
  await waitFor(() => committed.published.includes("sk-ant-oat01-new"), RENEWED_WITHIN_MS);
  expect(committed.vm.used.launched).toBe(1);
  committed.keeper.stop();
}, 15_000);

test("a token that lives longer than a timer can wait (about 24.8 days) is looked at again in steps, never in a loop", async () => {
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  await store.save("claude", credentials("long", Date.now() + 30 * 24 * HOUR, Date.now() + 60 * 24 * HOUR), account);
  const vm = renewingVm(credentials("new", Date.now() + 8 * HOUR));
  const published: (string | undefined)[] = [];
  const keeper = await startClaudeRefresh({ keys: [{ name: "claude", value: "claude-signin:org-1" }], onToken: (_, token) => void published.push(token) }, { store, state: new SigninState(), launch: vm.launch });
  try {
    await Bun.sleep(200);
    expect(published).toEqual(["sk-ant-oat01-long"]);
    expect(vm.used.launched).toBe(0);
  } finally {
    keeper.stop();
  }
});

test("a renewal that comes back for another account is kept but never published, until signed in again", async () => {
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  await store.save("claude", credentials("old", Date.now() + 30 * 60_000), account);
  const vm = renewingVm(credentials("theirs", Date.now() + 8 * HOUR), "org-2");
  const published: (string | undefined)[] = [];
  const logged: string[] = [];
  const keeper = await startClaudeRefresh({ keys: [{ name: "claude", value: "claude-signin:org-1" }], onToken: (_, token) => void published.push(token), log: (text) => logged.push(text) }, { store, state: new SigninState(), launch: vm.launch });
  await waitFor(() => logged.length > 0, RENEWED_WITHIN_MS);
  keeper.stop();
  // The rotated tokens are kept (the old ones are dead), never published.
  expect(published).toEqual(["sk-ant-oat01-old", undefined]);
  expect((await store.credentials("claude")).refreshToken).toBe("sk-ant-ort01-theirs");
  expect(logged[0]).toContain("has no live token");
});

test("a sign-in without a token yet still places its bots, with an empty secret on a managed rule (the gateway answers 503 until it has one)", () => {
  const use = keyUse(claudeCodeTmux, "anthropic", "claude-signin:org-1");
  if ("problem" in use) throw new Error(use.problem);
  const placed = [{ house: "work", pet: "sibling", agent: claudeCodeTmux, key: "claude", keyUse: use, model: "opus" }];
  const keys = [{ name: "claude", provider: "anthropic" as const, value: "claude-signin:org-1" }];
  expect(petKeys(placed, keys).secrets).toEqual({ "key.claude": "" });
  const rules = petKeys(placed, keys).pets[0]!.credentials;
  expect(rules.length).toBeGreaterThan(0);
  expect(rules.every((rule) => rule.managed === true)).toBe(true);
  // A plain key's rules are not: its file missing is a 403.
  const plain = keyUse(claudeCodeTmux, "anthropic", "sk-ant-api03-plain");
  if ("problem" in plain) throw new Error(plain.problem);
  expect(petKeys([{ ...placed[0]!, key: "api", keyUse: plain }], [{ name: "api", provider: "anthropic", value: "sk-ant-api03-plain" }]).pets[0]!.credentials.some((rule) => rule.managed)).toBe(false);
  expect(petKeys(placed, keys, new Map([["claude", "sk-ant-oat01-live"]])).secrets).toEqual({ "key.claude": "sk-ant-oat01-live" });
});

test("Household's own sign-in VM is a subject of its own: its narrow allowlist, never a workspace's", () => {
  const rules = [
    { subject: { kind: "house" as const, name: "household-auth" }, policy: { kind: "allowlist" as const, allow: [{ host: "example.com", port: 443 }] }, intercept: [] },
    { subject: { kind: "agent" as const, house: "household-auth", pet: "u-1", role: "utility" as const }, policy: { kind: "allowlist" as const, allow: [{ host: "platform.claude.com", port: 443 }] }, intercept: [] },
  ];
  expect(decide(rules, { house: "household-auth", pet: "u-1" }, { host: "platform.claude.com", port: 443 })).toMatchObject({ verdict: "allow", intercept: false });
  expect(decide(rules, { house: "household-auth", pet: "u-1" }, { host: "example.com", port: 443 })).toMatchObject({ verdict: "deny" });
});

test("a failing renewal is tried again in 5 minutes whatever reloads come (each makes a keeper of its own); an ended sign-in boots no VM", async () => {
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  const state = new SigninState();
  await store.save("claude", credentials("old", Date.now() + 30 * 60_000), account);
  let launched = 0;
  const failing = async (): Promise<SigninVm> => { launched++; return { exec: async () => ({ ok: false, output: "" }), close: async () => {} }; };
  const keys = [{ name: "claude", value: "claude-signin:org-1" }];
  const first = await startClaudeRefresh({ keys, onToken: () => {} }, { store, state, launch: failing });
  await waitFor(() => state.retryAt.has("claude"), RENEWED_WITHIN_MS); // its renewal failed, the retry set
  expect(launched).toBe(1);
  first.stop();
  // Reloads now and then: each new keeper waits for the retry time instead of renewing at once.
  for (let i = 0; i < 3; i++) (await startClaudeRefresh({ keys, onToken: () => {} }, { store, state, launch: failing })).stop();
  const again = await startClaudeRefresh({ keys, onToken: () => {} }, { store, state, launch: failing });
  await Bun.sleep(1300);
  again.stop();
  expect(launched).toBe(1);
  // Ended: its refresh token is past its end; nothing to renew with.
  const ended = new SigninStore(join(tempDir(), "claude-auth"));
  await ended.save("claude", credentials("old", Date.now() + 30 * 60_000, Date.now() - 1000), account);
  let booted = 0;
  const published: (string | undefined)[] = [];
  const told: string[] = [];
  const keeper = await startClaudeRefresh({ keys, onToken: (_, token) => void published.push(token), ended: (name) => void told.push(name) }, { store: ended, state: new SigninState(), launch: async () => { booted++; return failing(); } });
  await Bun.sleep(1300);
  keeper.stop();
  expect(booted).toBe(0);
  expect(published).toEqual(["sk-ant-oat01-old"]); // its last token still holds until it runs out
  expect(told).toEqual([]); // not ended for the gateway while it has a token
  // Once that one ran out: no token, and none coming (the gateway refuses at once instead of asking to try again).
  const over = new SigninStore(join(tempDir(), "claude-auth"));
  await over.save("claude", credentials("old", Date.now() - 1000, Date.now() - 1000), account);
  const after = await startClaudeRefresh({ keys, onToken: () => {}, ended: (name) => void told.push(name) }, { store: over, state: new SigninState(), launch: failing });
  after.stop();
  expect(told).toEqual(["claude"]);
  // Most of it is real waits (two of 1.3 s, and the retry's): measured 3.6-3.7 s on every run, alone or beside four
  // busy loops, which leaves bun's default 5 s little for the rest on a busier machine.
}, 15_000);

test("a sign-in replaces only a sign-in: another kind of key of that name is refused before a VM boots, and a mistyped code keeps the link", async () => {
  let launched = 0;
  const signins = new ClaudeSignins({
    store: new SigninStore(join(tempDir(), "claude-auth")), state: new SigninState(),
    launch: async () => { launched++; return { exec: async (command) => command[1] === "capture-pane" ? { ok: true, output: "visit: https://claude.com/cai/oauth/authorize?state=x" } : { ok: false, output: "" }, close: async () => {} }; },
    refuse: async (name) => (name === "codex" ? "key 'codex' exists and is not a Claude sign-in: choose another name" : undefined),
    saveKey: async () => {},
  });
  await expect(signins.start("codex")).rejects.toThrow("is not a Claude sign-in");
  expect(launched).toBe(0);
  const started = await signins.start("claude");
  await expect(signins.finish(started.id, "a b")).rejects.toThrow("not the code");
  expect(signins.waitingFor("claude")?.id).toBe(started.id);
  await signins.stop();
});

/** A sign-in VM that gives a link once `release` is called; its launches and closes are counted. */
function slowLinkVm() {
  const used = { launched: 0, closed: 0 };
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  const launch = async (progress?: (phase: "image" | "booting" | "login") => void): Promise<SigninVm> => {
    used.launched++;
    progress?.("image");
    await ready;
    let typed = false;
    return {
      exec: async (command) => {
        const words = command.join(" ");
        if (words.startsWith("tmux capture-pane")) return { ok: true, output: "visit: https://claude.com/cai/oauth/authorize?code=true&state=x" };
        if (words.startsWith("tmux send-keys")) { typed = true; return { ok: true, output: "" }; }
        if (command[0] === "cat") return typed ? { ok: true, output: credentialsFile(credentials("a", Date.now() + 8 * HOUR)) } : { ok: false, output: "" };
        if (words.includes("claude auth status")) return { ok: true, output: status };
        return { ok: false, output: "" };
      },
      close: async () => { used.closed++; },
    };
  };
  return { launch, used, release: () => release() };
}

test("a second start while the first VM still comes up joins it: one VM, one link, its progress readable", async () => {
  const vm = slowLinkVm();
  const signins = new ClaudeSignins({ store: new SigninStore(join(tempDir(), "claude-auth")), state: new SigninState(), launch: vm.launch, saveKey: async () => {} });
  const first = signins.start("claude");
  await Bun.sleep(5);
  expect(signins.progress("claude")?.phase).toBe("image");
  const second = signins.start("claude");
  vm.release();
  const [a, b] = await Promise.all([first, second]);
  expect(a.id).toBe(b.id);
  expect(vm.used.launched).toBe(1);
  expect(signins.progress("claude")).toBeUndefined();
  await signins.finish(a.id, "Abcdefgh1234#Ijklmnop5678");
  expect(vm.used.closed).toBe(1);
});

test("a start cancelled while its VM comes up removes that VM as soon as it is up; one joined meanwhile keeps it", async () => {
  const cancelled = slowLinkVm();
  const signins = new ClaudeSignins({ store: new SigninStore(join(tempDir(), "claude-auth")), state: new SigninState(), launch: cancelled.launch, saveKey: async () => {} });
  const left = signins.start("claude");
  await Bun.sleep(5);
  await signins.cancelKey("claude");
  cancelled.release();
  await expect(left).rejects.toThrow("cancelled");
  expect(cancelled.used).toEqual({ launched: 1, closed: 1 });
  expect(signins.waitingFor("claude")).toBeUndefined();

  const rejoined = slowLinkVm();
  const again = new ClaudeSignins({ store: new SigninStore(join(tempDir(), "claude-auth")), state: new SigninState(), launch: rejoined.launch, saveKey: async () => {} });
  const first = again.start("claude");
  await Bun.sleep(5);
  await again.cancelKey("claude"); // the page went
  const back = again.start("claude"); // and came back
  rejoined.release();
  expect((await back).id).toBe((await first).id);
  expect(rejoined.used).toEqual({ launched: 1, closed: 0 });
  await again.stop();
});

test("finishing closes the VM before the key is saved (saving reloads, which may take long)", async () => {
  const vm = slowLinkVm();
  const order: string[] = [];
  const signins = new ClaudeSignins({
    store: new SigninStore(join(tempDir(), "claude-auth")), state: new SigninState(),
    launch: async (progress) => { const made = await vm.launch(progress); return { exec: made.exec, close: async () => { order.push("close"); await made.close(); } }; },
    saveKey: async () => { order.push("save"); },
  });
  vm.release();
  const started = await signins.start("claude");
  await signins.finish(started.id, "Abcdefgh1234#Ijklmnop5678");
  expect(order).toEqual(["close", "save"]);
});

test("a sign-in's data and its key are saved in one step under the key's lock, refused while its name is being removed (asked under that lock); its start is refused likewise (p6-design.md §4.11)", async () => {
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  const state = new SigninState();
  const order: string[] = [];
  let typed = false;
  let removing: string | undefined;
  const signins = new ClaudeSignins({
    store, state,
    launch: async () => ({
      exec: async (command) => {
        const words = command.join(" ");
        if (words.startsWith("tmux capture-pane")) return { ok: true, output: "visit: https://claude.com/cai/oauth/authorize?code=true&state=x" };
        if (words.startsWith("tmux send-keys")) { typed = true; return { ok: true, output: "" }; }
        if (command[0] === "cat") return typed ? { ok: true, output: credentialsFile(credentials("a", Date.now() + 8 * HOUR)) } : { ok: false, output: "" };
        if (words.includes("claude auth status")) return { ok: true, output: status };
        return { ok: false, output: "" };
      },
      close: async () => {},
    }),
    removing: () => removing,
    saveKey: async (name) => {
      order.push(`key ${name} (data saved: ${store.infoNow(name) !== undefined})`);
      // A job of the key's (a removal's deletion) asked for now runs only once the save's step is over.
      void state.lock(name, async () => { order.push("next job of the key"); });
    },
    apply: async () => { order.push("applied"); },
  });
  const started = await signins.start("claude");
  await signins.finish(started.id, "Abcdefgh1234#Ijklmnop5678");
  await state.idle();
  expect(order.slice(0, 1)).toEqual(["key claude (data saved: true)"]);
  expect(order).toContain("next job of the key");
  expect(order).toContain("applied");
  // The key's name being removed while the save waits for the lock (a renewal holds it): refused there, nothing saved.
  await store.remove("claude");
  order.length = 0;
  typed = false;
  const again = await signins.start("claude");
  let release!: () => void;
  void state.lock("claude", () => new Promise<void>((resolve) => { release = resolve; }));
  const finishing = signins.finish(again.id, "Abcdefgh1234#Ijklmnop5678");
  await Bun.sleep(30);
  removing = "key 'claude' is still being removed: try again in a moment, or use another name";
  release();
  await expect(finishing).rejects.toThrow("key 'claude' is still being removed");
  expect([order, store.infoNow("claude")]).toEqual([[], undefined]);
  await expect(signins.start("claude")).rejects.toThrow("key 'claude' is still being removed");
});

test("a key's renewals held by its deletion: a due token boots no VM; `abort` closes the VM of the one under way", async () => {
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  await store.save("claude", credentials("old", Date.now() + 30 * 60_000), account);
  const state = new SigninState();
  const hold = state.hold("claude");
  const vm = renewingVm(credentials("new", Date.now() + 8 * HOUR));
  const keeper = await startClaudeRefresh({ keys: [{ name: "claude", value: "claude-signin:org-1" }], onToken: () => {}, committed: Promise.resolve(true), reloaded: Promise.resolve(true) }, { store, state, launch: vm.launch });
  // Past when its timer renews (a second at the soonest; RENEWED_WITHIN_MS on a busy machine).
  await Bun.sleep(RENEWED_WITHIN_MS);
  expect(vm.used.launched).toBe(0);
  expect((await store.credentials("claude")).refreshToken).toBe("sk-ant-ort01-old");
  keeper.stop();
  hold.release();
  expect(state.held("claude")).toBe(false);
  // Under way: its VM registered while it runs; `abort` closes it.
  const again = state.hold("claude");
  let closed = 0;
  const done = state.running("claude", () => { closed++; });
  again.abort();
  expect(closed).toBe(1);
  done();
  again.release();
  again.release();
  expect(state.held("claude")).toBe(false);
}, 20_000);

test("a Claude sign-in waiting for its code while a pasted key is put under its name: its save refuses to replace that key, and leaves nothing of the sign-in", async () => {
  const dir = tempDir();
  const config = new ConfigStore(join(dir, "household.yaml"), knownChannelKinds, []);
  let typed = false;
  const live = claudeSignin.start({
    root: join(dir, "claude-auth"), keys: configKeys(config),
    launch: async () => ({
      exec: async (command) => {
        const words = command.join(" ");
        if (words.startsWith("tmux capture-pane")) return { ok: true, output: "visit: https://claude.com/cai/oauth/authorize?code=true&state=x" };
        if (words.startsWith("tmux send-keys")) { typed = true; return { ok: true, output: "" }; }
        if (command[0] === "cat") return typed ? { ok: true, output: credentialsFile(credentials("a", Date.now() + 8 * HOUR)) } : { ok: false, output: "" };
        if (words.includes("claude auth status")) return { ok: true, output: status };
        return { ok: false, output: "" };
      },
      close: async () => {},
    }),
  });
  if (live.mint?.kind !== "code") throw new Error("not a code sign-in");
  const started = await live.mint.flow.start("k");
  await config.addKey("k", { provider: "anthropic", value: "sk-ant-api03-pasted-meanwhile-key-of-the-test" });
  await expect(live.mint.flow.finish(started.id, "Abcdefgh1234#Ijklmnop5678")).rejects.toThrow("key 'k' became another kind of key while it was being signed in");
  expect((await config.load()).keys.map(({ name, value }) => [name, value])).toEqual([["k", "sk-ant-api03-pasted-meanwhile-key-of-the-test"]]);
  expect(live.info("k")).toBeUndefined();
});

/** A Claude sign-in in a scripted VM, its key added through `config` (the real source, the real stores). */
function claudeLive(dir: string, config: ConfigStore) {
  let typed = false;
  const live = claudeSignin.start({
    root: join(dir, "claude-auth"), keys: configKeys(config),
    launch: async () => ({
      exec: async (command) => {
        const words = command.join(" ");
        if (words.startsWith("tmux capture-pane")) return { ok: true, output: "visit: https://claude.com/cai/oauth/authorize?code=true&state=x" };
        if (words.startsWith("tmux send-keys")) { typed = true; return { ok: true, output: "" }; }
        if (command[0] === "cat") return typed ? { ok: true, output: credentialsFile(credentials("a", Date.now() + 8 * HOUR)) } : { ok: false, output: "" };
        if (words.includes("claude auth status")) return { ok: true, output: status };
        return { ok: false, output: "" };
      },
      close: async () => {},
    }),
  });
  if (live.mint?.kind !== "code") throw new Error("not a code sign-in");
  return { live, flow: live.mint.flow };
}

test("review round 2 (GPT's fault injection): a new Claude key whose edit fails after household.yaml was written keeps its sign-in's files; one the config refuses leaves none", async () => {
  const dir = tempDir();
  const config = new ConfigStore(join(dir, "household.yaml"), knownChannelKinds, []);
  // The store's bookkeeping throws once, on the household it just wrote (after the rename, before it says written).
  let armed = false;
  const store = config as unknown as { noted: (household: { keys: { name: string }[] }, ...rest: unknown[]) => unknown };
  const noted = store.noted.bind(config);
  store.noted = (household, ...rest) => {
    if (armed && household.keys.some((key) => key.name === "k") && readFileSync(join(dir, "household.yaml"), "utf8").includes("claude-signin:org-1")) { armed = false; throw new Error("bookkeeping failed"); }
    return noted(household, ...rest);
  };
  const { live, flow } = claudeLive(dir, config);
  const started = await flow.start("k");
  armed = true;
  await expect(flow.finish(started.id, "Abcdefgh1234#Ijklmnop5678")).rejects.toThrow("may or may not have been saved");
  expect((await config.load()).keys.map(({ name, value }) => [name, value])).toEqual([["k", "claude-signin:org-1"]]);
  expect(live.info("k")).toMatchObject({ orgId: "org-1" });
  // Definitely refused (the write count at its largest: household.yaml as it was): nothing of that sign-in is left.
  const { writeFileSync } = await import("node:fs");
  const { countFileOf } = await import("../../src/infra/config-count");
  const otherDir = tempDir();
  const refused = new ConfigStore(join(otherDir, "household.yaml"), knownChannelKinds, []);
  writeFileSync(countFileOf(join(otherDir, "household.yaml")), `${Number.MAX_SAFE_INTEGER}\n`);
  const other = claudeLive(otherDir, refused);
  const again = await other.flow.start("k2");
  await expect(other.flow.finish(again.id, "Abcdefgh1234#Ijklmnop5678")).rejects.toThrow("was not saved");
  expect(other.live.info("k2")).toBeUndefined();
});

test("a keeper whose key is removed during its renewal stays quiet: no line telling the owner to sign in again, nothing scheduled", async () => {
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  await store.save("claude", credentials("old", Date.now() + 30 * 60_000), account);
  const state = new SigninState();
  const said: string[] = [];
  let booting!: () => void;
  const booted = new Promise<void>((resolve) => { booting = resolve; });
  const keeper = await startClaudeRefresh({ keys: [{ name: "claude", value: "claude-signin:org-1" }], onToken: () => {}, log: (text) => said.push(text), committed: Promise.resolve(true), reloaded: Promise.resolve(true) }, {
    store, state, launch: (signal) => { booting(); return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("given up")), { once: true })); },
  });
  await booted;
  // Removed now: its renewal cut, its store deleted under the key's lock.
  const hold = state.hold("claude");
  hold.abort();
  await state.lock("claude", () => store.remove("claude"));
  // Past when a keeper looks again (a second at the soonest; longer on a busy machine).
  await Bun.sleep(RENEWED_WITHIN_MS);
  expect(said).toEqual([]);
  hold.release();
  keeper.stop();
}, 20_000);

test("one renewal of a key at a time across keepers: a successor keeper looking while the first's VM boots starts none; removing the key ends that one and frees the key at once", async () => {
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  await store.save("claude", credentials("old", Date.now() + 30 * 60_000), account);
  const state = new SigninState();
  const signals: AbortSignal[] = [];
  const launch = (signal?: AbortSignal) => {
    signals.push(signal!);
    return new Promise<SigninVm>((_, reject) => signal?.addEventListener("abort", () => reject(new Error("given up")), { once: true }));
  };
  const options = { keys: [{ name: "claude", value: "claude-signin:org-1" }], onToken: () => {}, committed: Promise.resolve(true), reloaded: Promise.resolve(true) };
  const first = await startClaudeRefresh(options, { store, state, launch });
  await waitFor(() => signals.length === 1, RENEWED_WITHIN_MS);
  // A reload's successor keeper (the first not stopped yet), past its own first look and renewal timer.
  const second = await startClaudeRefresh(options, { store, state, launch });
  await Bun.sleep(RENEWED_WITHIN_MS);
  expect(signals.length).toBe(1);
  // The key removed: its renewal ended (the one boot given up), the key's lock free at once.
  const hold = state.hold("claude");
  hold.abort();
  expect(signals[0]!.aborted).toBe(true);
  const started = Date.now();
  await state.lock("claude", () => store.remove("claude"));
  expect(Date.now() - started).toBeLessThan(500);
  await Bun.sleep(200);
  expect(signals.length).toBe(1);
  hold.release();
  first.stop();
  second.stop();
}, 20_000);

/** `SigninState` that says whether a job of a key's lock is running now (`inside`). */
class ProbedState extends SigninState {
  inside = false;
  override lock<T>(key: string, job: () => Promise<T>): Promise<T> {
    return super.lock(key, async () => { this.inside = true; try { return await job(); } finally { this.inside = false; } });
  }
}

test("a removal that begins while a keeper reads the store under the key's lock: that keeper starts no renewal; the name signed in again for another organization renews, and a reload publishes its new token", async () => {
  const root = join(tempDir(), "claude-auth");
  const state = new ProbedState();
  let pause: Promise<void> | undefined;
  let paused = false;
  class PausedStore extends SigninStore {
    override async credentials(name: string): Promise<ClaudeCredentials> {
      if (pause && state.inside) { paused = true; await pause; }
      return super.credentials(name);
    }
  }
  const store = new PausedStore(root);
  await store.save("claude", credentials("a", Date.now() + 30 * 60_000), account);
  let release!: () => void;
  pause = new Promise<void>((resolve) => { release = resolve; });
  const vm = renewingVm(credentials("fresh", Date.now() + 8 * HOUR), "org-2");
  const old = await startClaudeRefresh({ keys: [{ name: "claude", value: "claude-signin:org-1" }], onToken: () => {}, committed: Promise.resolve(true), reloaded: Promise.resolve(true) }, { store, state, launch: vm.launch });
  await waitFor(() => paused, RENEWED_WITHIN_MS);
  // Removed now: its renewals held (nothing registered to end yet), its store deleted under the lock once it is free.
  const hold = state.hold("claude");
  hold.abort();
  const removed = state.lock("claude", () => store.remove("claude"));
  pause = undefined;
  release();
  await removed;
  hold.release();
  // Signed in again under that name, for another organization, its token already due.
  const other = { ...account, orgId: "org-2" };
  await store.save("claude", credentials("b", Date.now() + 30 * 60_000), other);
  state.reset("claude");
  const published: (string | undefined)[] = [];
  const keeper = await startClaudeRefresh({ keys: [{ name: "claude", value: "claude-signin:org-2" }], onToken: (_, token) => void published.push(token), committed: Promise.resolve(true), reloaded: Promise.resolve(true) }, { store, state, launch: vm.launch });
  await waitFor(() => published.includes("sk-ant-oat01-fresh"), RENEWED_WITHIN_MS * 2);
  // One boot: the new sign-in's; none of the removed key's keeper.
  expect(vm.used.launched).toBe(1);
  expect(state.foreign.has("claude")).toBe(false);
  // A reload's keeper publishes the new token.
  const again: (string | undefined)[] = [];
  const reloaded = await startClaudeRefresh({ keys: [{ name: "claude", value: "claude-signin:org-2" }], onToken: (_, token) => void again.push(token), committed: Promise.resolve(true), reloaded: Promise.resolve(true) }, { store, state, launch: vm.launch });
  expect(again).toEqual(["sk-ant-oat01-fresh"]);
  old.stop();
  keeper.stop();
  reloaded.stop();
}, 30_000);

test("a renewal of another sign-in under the same name (a removed key's, still unwinding) is never waited for: the new sign-in renews", async () => {
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  await store.save("claude", credentials("b", Date.now() + 30 * 60_000), { ...account, orgId: "org-2" });
  const state = new SigninState();
  // The removed key's renewal, for organization org-1, not over yet.
  const obsolete = state.running("claude", () => {}, "org-1");
  const vm = renewingVm(credentials("fresh", Date.now() + 8 * HOUR), "org-2");
  const published: (string | undefined)[] = [];
  const keeper = await startClaudeRefresh({ keys: [{ name: "claude", value: "claude-signin:org-2" }], onToken: (_, token) => void published.push(token), committed: Promise.resolve(true), reloaded: Promise.resolve(true) }, { store, state, launch: vm.launch });
  await waitFor(() => published.includes("sk-ant-oat01-fresh"), RENEWED_WITHIN_MS * 2);
  expect(vm.used.launched).toBe(1);
  obsolete();
  keeper.stop();
}, 30_000);
