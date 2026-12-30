import { expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexSubscription } from "./codex-source";
import { credentialRoot } from "../../src/app/credential-sources";
import { keySecret } from "../../src/app/gateway";
import { tokenWithdrawnRenewing } from "../../src/app/source-values";
import { INSIDE_RELOAD_WORDS } from "../../src/app/utility-vms";
import { waitFor } from "../helpers";
import { storeText } from "../plugins/codex-chatgpt-kit";
import { fakeCodexUtility } from "./codex-utility-fake";
import { FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * ChatGPT sign-ins renewed in VMs of the Codex image through the whole daemon (P6.4a): the real placement, network
 * reloads on the VM's open and close, `SourceValues`, the gateway's token file, the stop and key removal. The fake Codex
 * in the fake image rotates the store (codex-utility-fake.ts); nothing reaches OpenAI, no real VM boots.
 */

const HOUR = 3_600_000;

/** A ChatGPT key `chatgpt` with store `text`, and a Codex bot on it (a source keeps only keys a placed bot runs on). */
async function codexKey(f: HouseholdFixture, text: string) {
  const home = join(credentialRoot(f.paths.configFile, codexSubscription), "chatgpt");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "auth.json"), text, { mode: 0o600 });
  await f.config.addKey("chatgpt", { provider: "openai", value: "codex-chatgpt:own-account" });
  await f.config.addPet(FIXTURE.house, "coder", { title: "Coder", agent: "codex-app-server", key: "chatgpt" });
  f.runtime.output = () => JSON.stringify({ ready: true, busy: false, dialog: false });
  return home;
}
const storeOf = (home: string) => readFileSync(join(home, "auth.json"), "utf8");
const refreshOf = (home: string) => { try { return String(JSON.parse(storeOf(home)).tokens.refresh_token); } catch { return ""; } };
const gatewayToken = (f: HouseholdFixture) => { try { return readFileSync(join(f.paths.gatewaySecretsDir, keySecret("chatgpt")), "utf8"); } catch { return ""; } };
const renewSpecs = (f: HouseholdFixture) => f.runtime.specs.filter((spec) => spec.env?.HOUSEHOLD_UTILITY === "renew");

test("M1: a due key renews through the real placement: the VM's open and close reloads run, an unrelated reload answers meanwhile, the gateway gets the new token, nothing is left", async () => {
  const f = await householdFixture();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const codex = fakeCodexUtility(f.runtime, { gate: () => held });
  const home = await codexKey(f, storeText({ expiresAt: Date.now() + HOUR, account: "own-account", refresh: "refresh-first" }));
  // No Codex runs on the host for a renewal any more (spies on both ways a process starts).
  const bunSpawn = spyOn(Bun, "spawn");
  const nodeSpawn = spyOn(childProcess, "spawn");
  const daemon = await f.start();
  try {
    // The first look published the store's token, inside the start's reload; the renewal came after it.
    await waitFor(() => codex.inExchange, 10_000);
    const before = gatewayToken(f);
    expect(before.length > 0).toBe(true);
    // Mid-exchange (its VM's network reload done, the store's lock held): an unrelated reload answers.
    const answered = await Promise.race([f.reload().then(() => "answered"), Bun.sleep(8000).then(() => "stuck")]);
    expect(answered).toBe("answered");
    release();
    await waitFor(() => refreshOf(home).startsWith("refresh-rotated-"), 10_000);
    // The keeper woke to the outcome: the gateway has the new token.
    await waitFor(() => gatewayToken(f) === JSON.parse(storeOf(home)).tokens.access_token, 10_000);
    expect(gatewayToken(f)).not.toBe(before);
    // The old token's withdrawal as the candidate entered was the renewal's own step (info), and the renewal settled
    // with its promoted token back: never "token withdrawn" as an error.
    const withdrawn = f.lines.filter((line) => line.includes("key chatgpt: token withdrawn"));
    expect(withdrawn.length).toBeGreaterThan(0);
    expect(withdrawn.filter((line) => line.includes("ERROR") || !line.includes(tokenWithdrawnRenewing("chatgpt")))).toEqual([]);
    // Its VM closed (its subject's reload scheduled), and cleaned up first.
    await waitFor(() => renewSpecs(f).every((spec) => !f.runtime.containers.has(spec.name)), 10_000);
    expect(codex.cleaned).toBe(1);
    expect(codex.exchanges).toBe(1);
    expect(f.lines.join("\n")).not.toContain(INSIDE_RELOAD_WORDS);
    // The store went in by stdin alone: never on a command line.
    expect(codex.argv.flat().join(" ")).not.toContain("refresh-first");
    expect(codex.inputs[0]).toContain("refresh-first");
    const argvs = [...bunSpawn.mock.calls.map((call) => JSON.stringify(call[0])), ...nodeSpawn.mock.calls.map((call) => JSON.stringify([call[0], call[1]]))];
    expect(argvs.filter((argv) => argv.includes("app-server") || /codex/.test(argv))).toEqual([]);
  } finally {
    bunSpawn.mockRestore();
    nodeSpawn.mockRestore();
    release();
    await daemon.stop();
  }
}, 40_000);

test("M2: a renewal that leaves the store as it was is one failure: the reloads its own VM causes start no second one", async () => {
  const f = await householdFixture();
  const codex = fakeCodexUtility(f.runtime, { rotate: (input) => input, status: "failed" });
  await codexKey(f, storeText({ expiresAt: Date.now() + HOUR, account: "own-account" }));
  const daemon = await f.start();
  try {
    await waitFor(() => codex.exchanges === 1, 10_000);
    await Bun.sleep(4000);
    await f.reload();
    await Bun.sleep(500);
    expect(codex.exchanges).toBe(1);
    expect(f.lines.some((line) => line.includes("ChatGPT sign-in 'chatgpt': renewal failed; its current token stays in use, next try in 30 s"))).toBe(true);
  } finally {
    await daemon.stop();
  }
}, 40_000);

test("M3: an expired store at a start: its bot waits unplaced (Codex refuses a key without a token), then is placed once the renewal brings one", async () => {
  const f = await householdFixture();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const codex = fakeCodexUtility(f.runtime, { gate: () => held });
  await codexKey(f, storeText({ expiresAt: Date.now() - HOUR, account: "own-account" }));
  const daemon = await f.start();
  const coder = () => f.runtime.specs.some((spec) => spec.labels?.["household.pet"] === "coder");
  try {
    await waitFor(() => codex.inExchange, 10_000);
    expect(coder()).toBe(false);
    release();
    await waitFor(coder, 15_000);
  } finally {
    release();
    await daemon.stop();
  }
}, 40_000);

test("stop: an exchange under way still saves before the stop returns; one past the deadline is said in fixed words", async () => {
  for (const variant of ["saves", "deadline"] as const) {
    const f = await householdFixture();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const codex = fakeCodexUtility(f.runtime, { gate: () => held });
    const home = await codexKey(f, storeText({ expiresAt: Date.now() + HOUR, account: "own-account", refresh: "refresh-first" }));
    const daemon = await f.start({ stopLeaseWaitMs: variant === "saves" ? 10_000 : 1500 });
    let stopped = false;
    try {
      await waitFor(() => codex.inExchange, 10_000);
      const stopping = daemon.stop().then(() => { stopped = true; });
      await Bun.sleep(300);
      expect(stopped).toBe(false);
      if (variant === "saves") {
        release();
        await stopping;
        expect(refreshOf(home)).toStartWith("refresh-rotated-");
        expect(f.runtime.lastingExecs.some((each) => each.includes(": bun -e"))).toBe(true);
      } else {
        await stopping;
        // The plugin's lease ended at the stop's deadline, said in the stop's fixed words (P6.9: the plugin's renewal).
        expect(f.lines.some((line) => line.includes("plugin ChatGPT sign-in: a renewal (renewal of ChatGPT sign-in chatgpt) did not finish before Household stopped; if its bots get no answers, sign in again"))).toBe(true);
        release();
      }
    } finally {
      release();
      if (!stopped) await daemon.stop().catch(() => {});
    }
  }
}, 60_000);

test("a key removed mid-exchange: its renewal is cut (the exec's own signal aborted), nothing is written, its folder goes and stays gone", async () => {
  const f = await householdFixture();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const codex = fakeCodexUtility(f.runtime, { gate: () => held });
  const home = await codexKey(f, storeText({ expiresAt: Date.now() + HOUR, account: "own-account", refresh: "refresh-first" }));
  // Another key for the bot, so the in-use key may be removed (a key a bot names is refused).
  await f.config.addKey("pasted", { provider: "openai", value: "sk-proj-pasted-key-of-the-test-0123456789" });
  const daemon = await f.start();
  try {
    await waitFor(() => codex.inExchange, 10_000);
    // The exchange runs on its own (removal) signal.
    expect(f.runtime.leasedExecs.some((each) => each.includes(": bun -e"))).toBe(true);
    await f.config.updatePet(FIXTURE.house, "coder", { key: "pasted" });
    await f.reload();
    expect(codex.signals[0]?.aborted).toBe(false);
    const removed = await f.api("DELETE", "/api/keys/chatgpt");
    expect(removed!.status).toBeLessThan(300);
    // Cut at once: the exchange's own signal is aborted while it still runs (msb kills it; the fake only records it).
    await waitFor(() => codex.signals[0]?.aborted === true, 5000);
    release();
    await waitFor(() => !existsSync(home), 10_000);
    await Bun.sleep(500);
    expect(existsSync(home)).toBe(false);
  } finally {
    release();
    await daemon.stop();
  }
}, 40_000);

test("through the daemon: a driver that says failed while the store rotated (a real VM, chatgpt.com refused) is a success: no failure said, no retry", async () => {
  const f = await householdFixture();
  const codex = fakeCodexUtility(f.runtime, { status: "failed" });
  const home = await codexKey(f, storeText({ expiresAt: Date.now() + HOUR, account: "own-account", refresh: "refresh-first" }));
  const daemon = await f.start();
  try {
    await waitFor(() => refreshOf(home).startsWith("refresh-rotated-"), 10_000);
    await waitFor(() => gatewayToken(f) === JSON.parse(storeOf(home)).tokens.access_token, 10_000);
    await Bun.sleep(3000);
    expect(codex.exchanges).toBe(1);
    expect(f.lines.filter((line) => line.includes("refresh failed") || line.includes("could not be"))).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 40_000);

test("review M6 (GPT's repro): a queued renewal of a key whose last bot moved to another key is dropped: one account exchanged, not two", async () => {
  const f = await householdFixture();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let first = true;
  const codex = fakeCodexUtility(f.runtime, { gate: () => { if (first) { first = false; return held; } return Promise.resolve(); } });
  await codexKey(f, storeText({ expiresAt: Date.now() + HOUR, account: "own-account" }));
  const second = join(credentialRoot(f.paths.configFile, codexSubscription), "second");
  mkdirSync(second, { recursive: true, mode: 0o700 });
  writeFileSync(join(second, "auth.json"), storeText({ expiresAt: Date.now() + HOUR, account: "other-account" }), { mode: 0o600 });
  await f.config.addKey("second", { provider: "openai", value: "codex-chatgpt:other-account" });
  await f.config.addKey("pasted", { provider: "openai", value: "sk-proj-pasted-key-of-the-test-0123456789" });
  await f.config.addPet(FIXTURE.house, "coder2", { title: "Coder two", agent: "codex-app-server", key: "second" });
  const daemon = await f.start();
  try {
    await waitFor(() => codex.inExchange, 10_000);
    // Both keys are due at once: the worker takes them one at a time, in no promised order (P6.9's keeper asks per key).
    // The other key's only bot moves to a pasted key while its renewal waits behind the first.
    const first = JSON.parse(codex.inputs[0]!).tokens.account_id as string;
    await f.config.updatePet(FIXTURE.house, first === "own-account" ? "coder2" : "coder", { key: "pasted" });
    await f.reload();
    release();
    await Bun.sleep(3000);
    const accounts = codex.inputs.map((input) => JSON.parse(input).tokens.account_id);
    expect(accounts).toEqual([first]);
  } finally {
    release();
    await daemon.stop();
  }
}, 40_000);

const signinStore = () => storeText({ expiresAt: Date.now() + 10 * 86_400_000, issuedAt: Date.now(), account: "own-account", refresh: "refresh-signed-in" });

test("review H3 (GPT's repro), under core's saves (p68-design.md §3.4): a stop that comes while a sign-in's save waits before its first rename waits for it (bounded), then refuses it: neither the key nor its store lands", async () => {
  const f = await householdFixture();
  fakeCodexUtility(f.runtime, { login: { store: signinStore } });
  f.runtime.output = () => JSON.stringify({ ready: true, busy: false, dialog: false });
  // The config's add of the new key is held as the save reaches it.
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const addKey = f.config.addKey.bind(f.config);
  f.config.addKey = async (...args: Parameters<typeof addKey>) => { if (args[0] === "chatgpt") { reached.resolve(); await release.promise; } return addKey(...args); };
  const daemon = await f.start({ stopLeaseWaitMs: 10_000 });
  let stopped = false;
  try {
    const started = await f.api("POST", "/api/sources/codex-chatgpt/signin", { key: "chatgpt" });
    expect(started!.status).toBe(201);
    await reached.promise;
    const stopping = daemon.stop().then(() => { stopped = true; });
    await Bun.sleep(300);
    expect(stopped).toBe(false);
    release.resolve();
    await stopping;
    // Past the stop's cutoff a save that has not issued its first rename is refused (A3): nothing published, no file.
    expect((await f.config.load()).keys.some((key) => key.name === "chatgpt")).toBe(false);
    expect(existsSync(join(credentialRoot(f.paths.configFile, codexSubscription), "chatgpt", "auth.json"))).toBe(false);
  } finally {
    release.resolve();
    if (!stopped) await daemon.stop().catch(() => {});
  }
}, 40_000);

test("review M4, under the name fences (p68-design.md §3.1, A9): a paste of a name a sign-in is under way for is refused, so no pasted key's removal can race its save; the sign-in saves its own key", async () => {
  const f = await householdFixture();
  const finish = Promise.withResolvers<void>();
  fakeCodexUtility(f.runtime, { login: { store: signinStore, finish: () => finish.promise } });
  const daemon = await f.start();
  try {
    const started = await f.api("POST", "/api/sources/codex-chatgpt/signin", { key: "reused" });
    expect(started!.status).toBe(201);
    const pasted = await f.api("POST", "/api/keys", { name: "reused", provider: "openai", value: "sk-proj-pasted-key-of-the-test-0123456789" });
    expect(pasted!.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(pasted!.body)).toContain("a sign-in of key 'reused' is under way");
    finish.resolve();
    await waitFor(() => existsSync(join(credentialRoot(f.paths.configFile, codexSubscription), "reused", "auth.json")), 10_000);
  } finally {
    finish.resolve();
    await daemon.stop();
  }
}, 40_000);

for (const late of [false, true]) {
  test(`review M4 round 2, with the name's own Codex key (Opus m11): a removal holding the config's lock while a re-sign-in saves${late ? ", its confirmation late" : ""}: the save publishes nothing`, async () => {
    const { ConfigStore } = await import("../../src/infra/config-store");
    const f = await householdFixture();
    const finish = Promise.withResolvers<void>();
    fakeCodexUtility(f.runtime, { login: { store: signinStore, finish: () => finish.promise } });
    // The name is a Codex sign-in already (a paste meanwhile is refused now by the sign-in's fence: p68-design.md §3.1).
    await f.config.addKey("reused", { provider: "openai", value: "codex-chatgpt:own-account" });
    const realRemove = ConfigStore.prototype.removeKey;
    const remove = spyOn(ConfigStore.prototype, "removeKey").mockImplementation(async function (this: InstanceType<typeof ConfigStore>, name, options = {}) {
      const written = await realRemove.call(this, name, { ...options, precondition: async (household) => {
        const answer = await options.precondition?.(household);
        if (name === "reused") { finish.resolve(); await Bun.sleep(125); }
        return answer;
      } });
      if (late && name === "reused") await Bun.sleep(1500);
      return written;
    });
    const daemon = await f.start();
    try {
      const started = await f.api("POST", "/api/sources/codex-chatgpt/signin", { key: "reused" });
      expect(started!.status).toBe(201);
      const removed = await f.api("DELETE", "/api/keys/reused");
      expect(removed!.status).toBe(200);
      await Bun.sleep(1500);
      expect((await f.config.load()).keys.some((key) => key.name === "reused")).toBe(false);
      await waitFor(() => !existsSync(join(credentialRoot(f.paths.configFile, codexSubscription), "reused", "auth.json")), 5000);
    } finally {
      remove.mockRestore();
      finish.resolve();
      await daemon.stop();
    }
  }, 40_000);
}
