import { expect, test } from "bun:test";
import { knownCredentialSources } from "../../src/app/agents";
import { backupContributors } from "../../src/app/backup-data";
import { UTILITY_SUBJECT } from "../../src/app/credential-sources";
import { credentialRoot } from "../../src/app/credential-sources";
import { bundledManifest, bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import { claudeSignin, SigninStore } from "../../src/agent-adapters/claude-code-tmux/credential-source";
import type { HouseholdPlugin } from "../../src/plugin-api";
import { waitFor } from "../helpers";
import { decide } from "../../src/core/egress";
import { credentialsOf } from "../../src/infra/gateway-policy";
import { echoBundled } from "../plugins/fixture-harness";
import { codexSubscription } from "../../src/agent-adapters/codex-app-server/credential-source";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../helpers";
import { FIXTURE, householdFixture } from "./household-fixture";

/*
 * Credential sources and their sign-in VMs without their harness (p6-design.md A.2.5, A.3, P6.5c2's gate rows, rerun on
 * Claude Code in P6.6): with Claude Code off, or failed, the daemon still starts Claude's source, and a sign-in or a
 * renewal boots the bundled, locked image of that harness, its user's home, with no lookup in the registry. (Off, its bots
 * are unavailable, and a source renews only keys placed bots run on: the next turn-on renews them, A.3.) Nothing real: a
 * fake runtime, no VM booted.
 */

/** The bundled plugins with Claude Code's failing as it is turned on (its activation throws): not working, its bots kept. */
const claudeFailing = (): BundledPlugin[] => bundledPlugins().map((plugin) => (bundledManifest(plugin)?.id !== "claude-code" ? plugin : {
  ...plugin,
  load: async () => ({ ...(await plugin.load() as HouseholdPlugin), activate: () => { throw new Error("Claude Code would not start"); } }),
}));

for (const variant of ["off", "failed"] as const) {
  test(`sources without harnesses: with Claude Code ${variant}, both sources are known, Claude's is started, a backup declares it left out with its words, and a sign-in boots the bundled image with no registry asked`, async () => {
    expect(knownCredentialSources().map((source) => source.id)).toEqual(["claude-signin", "codex-chatgpt"]);
    expect(backupContributors(knownCredentialSources()).find((each) => each.id === "claude-signin")!.data).toEqual({ kind: "excluded", label: "Claude sign-in", why: "each renewal (every few hours) kills the tokens before it, so a copy is dead within hours" });
    const f = await householdFixture();
    expect(f.agents.has("claude-code-tmux")).toBe(false);
    f.runtime.output = (container) => (container.startsWith("household-utility-") ? "https://claude.ai/oauth/authorize?code=true&state=fixture" : "READY");
    const contexts = new Map<string, string | undefined>();
    const prepare = f.runtime.prepareImage.bind(f.runtime);
    Object.assign(f.runtime, { prepareImage: async (tag: string, context?: string) => { contexts.set(tag, context); return prepare(tag); } });
    // What the registry is asked by name: the live map's core part is the fixture's map.
    const asked: string[] = [];
    const get = f.agents.get.bind(f.agents);
    f.agents.get = (name: string) => { asked.push(name); return get(name); };
    const daemon = await f.start({ plugins: { bundled: variant === "off" ? bundledPlugins() : claudeFailing() } });
    try {
      // Off by the owner.
      if (variant === "off") expect((await f.api("POST", "/api/plugins/claude-code/disable", {}))!.status).toBe(200);
      const plugin = ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string }[] }).plugins.find((each) => each.id === "claude-code")!;
      expect(plugin.state).toBe(variant === "off" ? "disabled" : "failed");
      asked.length = 0;
      // The source was started (its sign-in flow is there), and a code sign-in boots its VM.
      const signin = await f.api("POST", "/api/sources/claude-signin/signin", { key: "claude-fixture" });
      expect(signin!.status).toBe(201);
      await waitFor(() => f.runtime.specs.some((spec) => spec.name.startsWith("household-utility-")), 5000);
      const vm = { spec: f.runtime.specs.find((spec) => spec.name.startsWith("household-utility-"))! };
      // The bundled plugin's image of that harness, from its folder (a release pulls it by the lock's digest, by name).
      expect(vm.spec.image).toBe("household-agent-claude-code-tmux");
      expect(contexts.get("household-agent-claude-code-tmux")).toMatch(/src\/plugins\/claude-code\/image$/);
      // Its source's home and env, core's after them.
      expect(vm.spec.env).toMatchObject({ HOME: "/home/agent", HOUSEHOLD_UTILITY: "signin", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" });
      expect(vm.spec.env!.HTTPS_PROXY).toContain("household:");
      // It went to no registry for it.
      expect(asked).not.toContain("claude-code-tmux");
      expect(f.gateway.policy.tokens.some((entry) => entry.house === UTILITY_SUBJECT)).toBe(true);
      expect(claudeSignin.utility).toEqual({ image: "claude-code-tmux", home: "/home/agent", env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" } });
    } finally {
      await daemon.stop();
    }
  }, 30_000);
}

test("a renewal armed while Claude Code ran still renews once it has failed (its bot kept): the bundled image, with no harness of that name running", async () => {
  const f = await householdFixture();
  // A sign-in due for renewal: the keeper's first look publishes it, its timer renews it a second later.
  await new SigninStore(credentialRoot(f.paths.configFile, claudeSignin)).save("sub", { accessToken: "sk-ant-oat01-due", refreshToken: "sk-ant-ort01-due", expiresAt: Date.now() + 30 * 60_000, refreshTokenExpiresAt: Date.now() + 20 * 86_400_000, scopes: ["user:inference"] }, { orgId: "org-1" }, Date.now());
  await f.config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub" });
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  try {
    await waitFor(() => f.runtime.specs.some((spec) => spec.labels?.["household.pet"] === "chair"), 10_000);
    // Claude Code fails (its breaker: five errors nothing handled): the bot is kept as it is, the key with it.
    for (let at = 0; at < 5; at++) await daemon.strayError("claude-code", `r${at}`);
    expect(((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string }[] }).plugins.find((each) => each.id === "claude-code")!.state).toBe("failed");
    // No harness of that name runs now (core has none, its plugin failed): the renewal's image can come only from the
    // bundled plugin's manifest and folder.
    expect((await f.api("GET", "/api/me"))!.body).toMatchObject({ agents: expect.not.arrayContaining([expect.objectContaining({ name: "claude-code-tmux" })]) });
    await waitFor(() => f.runtime.execs.some((exec) => exec.startsWith("household-utility-") && exec.includes(".household-renew")), 10_000);
    const vm = f.runtime.specs.find((spec) => spec.name.startsWith("household-utility-"))!;
    expect(vm.image).toBe("household-agent-claude-code-tmux");
    expect(vm.env).toMatchObject({ HOME: "/home/agent", HOUSEHOLD_UTILITY: "renew" });
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("the admin is told every installed harness's reserved prefixes, its plugin on or off (/api/me)", async () => {
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), echoBundled()] } });
  try {
    const me = (await f.api("GET", "/api/me"))!.body as { reservedEnv: string[] };
    expect(me.reservedEnv).toEqual(expect.arrayContaining(["ANTHROPIC_", "CLAUDE_", "OPENAI_", "CODEX_", "ECHO_"]));
    // (The refusal itself is the config check's, over this registry: harness-facts.test.ts; the fixture's store runs none.)
    await f.config.setPlugin("echo", { enabled: false });
    await f.reload();
    expect(((await f.api("GET", "/api/me"))!.body as { reservedEnv: string[] }).reservedEnv).toContain("ECHO_");
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("a kept bot (its harness failed) loses the account connectors' host at once when its owner turns them off; turning them on waits for the harness to work again", async () => {
  const f = await householdFixture();
  await f.config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub", settings: { claudeAiConnectors: "true" } });
  f.runtime.output = () => "READY";
  const chair = { house: FIXTURE.house, pet: "chair" };
  const proxy = { host: "mcp-proxy.anthropic.com", port: 443 };
  /** What the gateway was last told of the chair: whether it may reach the connectors' host, and whether its key goes there. */
  const published = () => {
    const policy = f.gateway.policy;
    return { reach: decide(policy.rules, chair, proxy).verdict === "allow", credential: credentialsOf(policy, chair).some((rule) => rule.target.host === proxy.host) };
  };
  const setConnectors = async (on: boolean) => { await f.config.updatePet(FIXTURE.house, "chair", { settings: { claudeAiConnectors: on ? "true" : "false" } }); await f.reload(); };
  const daemon = await f.start();
  try {
    await waitFor(() => f.runtime.specs.some((spec) => spec.labels?.["household.pet"] === "chair"), 10_000);
    expect(published()).toEqual({ reach: true, credential: true });
    // Claude Code fails (five errors nothing handled): the chair is kept as it is, with what it had.
    for (let at = 0; at < 5; at++) await daemon.strayError("claude-code", `r${at}`);
    await f.reload();
    expect(published()).toEqual({ reach: true, credential: true });
    // Its owner turns the connectors off: withdrawn at once, though its harness doesn't work.
    await setConnectors(false);
    expect(published()).toEqual({ reach: false, credential: false });
    // Turned on again meanwhile: nothing widens until its harness works again.
    await setConnectors(true);
    expect(published()).toEqual({ reach: false, credential: false });
    await setConnectors(false);
    // Claude Code works again: placed as the config says (off), then on once turned on.
    expect((await f.api("POST", "/api/plugins/claude-code/enable", {}))!.status).toBe(200);
    await waitFor(() => ((f.gateway.policy.tokens.some((entry) => entry.pet === "chair"))), 5000);
    expect(published()).toEqual({ reach: false, credential: false });
    await setConnectors(true);
    expect(published()).toEqual({ reach: true, credential: true });
  } finally {
    await daemon.stop();
  }
}, 30_000);

// ---- the A.7 rows rerun on Codex, a bundled plugin (P6.7) ----------------------------------------------------------

/** The bundled plugins with Codex's failing as it is turned on (its activation throws): not working, its bots kept. */
const codexFailing = (): BundledPlugin[] => bundledPlugins().map((plugin) => (bundledManifest(plugin)?.id !== "codex" ? plugin : {
  ...plugin,
  load: async () => ({ ...(await plugin.load() as HouseholdPlugin), activate: () => { throw new Error("Codex would not start"); } }),
}));


/**
 * Household's Codex on the host, faked (`HOUSEHOLD_CODEX`, read when it runs): a device sign-in writes a store; its app
 * server renews one (`account/read {refreshToken: true}`), counted. Nothing reaches OpenAI.
 */
function fakeHostCodex(): { path: string; refreshes: () => number } {
  const dir = tempDir();
  const counter = join(dir, "refreshes");
  const path = join(dir, "codex");
  writeFileSync(path, `#!${process.execPath}
import {createInterface} from 'node:readline';
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
const store = join(process.env.CODEX_HOME, 'auth.json');
const token = (exp) => 'e30.' + Buffer.from(JSON.stringify({exp, 'https://api.openai.com/auth': {chatgpt_account_id: 'own-account'}})).toString('base64url') + '.private-signature';
if (process.argv.includes('--device-auth')) {
  console.log('Open https://auth.openai.com/codex/device and enter ABCD-EFGHI');
  writeFileSync(store, JSON.stringify({auth_mode: 'chatgpt', tokens: {account_id: 'own-account', access_token: token(Math.floor(Date.now() / 1000) + 10 * 86400), refresh_token: 'refresh-signed-in'}, last_refresh: new Date().toISOString()}), {mode: 0o600});
} else {
  createInterface({input: process.stdin}).on('line', (line) => {
    const packet = JSON.parse(line);
    if (packet.id === 1) console.log(JSON.stringify({id: 1, result: {}}));
    if (packet.id === 2) {
      if (packet.params?.refreshToken) {
        const auth = JSON.parse(readFileSync(store, 'utf8'));
        auth.tokens.access_token = token(Math.floor(Date.now() / 1000) + 10 * 86400);
        auth.tokens.refresh_token = 'refresh-rotated-' + Date.now();
        auth.last_refresh = new Date().toISOString();
        writeFileSync(store, JSON.stringify(auth));
        // Counted once the store is written (a reader that waits on the count finds it whole).
        appendFileSync(${JSON.stringify(counter)}, 'x');
      }
      console.log(JSON.stringify({id: 2, result: {account: {type: 'chatgpt'}}}));
    }
  });
}
`, { mode: 0o700 });
  return { path, refreshes: () => { try { return readFileSync(counter, "utf8").length; } catch { return 0; } } };
}

/** Waits until `ready` says so (at most 10 s). */
async function until(ready: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(20);
  }
}

/** `HOUSEHOLD_CODEX` named for `run`, put back after (Household reads it when it runs Codex). */
async function withHostCodex<T>(path: string, run: () => Promise<T>): Promise<T> {
  const before = process.env.HOUSEHOLD_CODEX;
  process.env.HOUSEHOLD_CODEX = path;
  try { return await run(); } finally { if (before === undefined) delete process.env.HOUSEHOLD_CODEX; else process.env.HOUSEHOLD_CODEX = before; }
}

for (const variant of ["off", "failed"] as const) {
  test(`a ChatGPT sign-in with Codex ${variant}: the source is started, a device sign-in saves its key, and signing in again over it renews it; no harness asked`, async () => {
    const codex = fakeHostCodex();
    const f = await householdFixture();
    const asked: string[] = [];
    const get = f.agents.get.bind(f.agents);
    f.agents.get = (name: string) => { asked.push(name); return get(name); };
    await withHostCodex(codex.path, async () => {
      const daemon = await f.start({ plugins: { bundled: variant === "off" ? bundledPlugins() : codexFailing() } });
      try {
        // Off by the owner (a section from before this release would not apply to it: test/app/plugin-inherited.test.ts).
        if (variant === "off") expect((await f.api("POST", "/api/plugins/codex/disable", {}))!.status).toBe(200);
        expect(((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string }[] }).plugins.find((each) => each.id === "codex")!.state).toBe(variant === "off" ? "disabled" : "failed");
        asked.length = 0;
        for (const round of ["first", "again"]) {
          const started = await f.api("POST", "/api/sources/codex-chatgpt/signin", { key: "chatgpt" });
          expect({ round, status: started!.status, body: started!.body }).toMatchObject({ round, status: 201, body: { url: "https://auth.openai.com/codex/device", code: "ABCD-EFGHI" } });
          await until(async () => ((await f.api("GET", "/api/sources/codex-chatgpt/signin/chatgpt"))!.body as { status: string }).status === "done");
          expect((await f.config.load()).keys).toMatchObject([{ name: "fake" }, { name: "chatgpt", provider: "openai", value: "codex-chatgpt:own-account" }]);
        }
        expect(JSON.parse(readFileSync(join(credentialRoot(f.paths.configFile, codexSubscription), "chatgpt", "auth.json"), "utf8")).tokens.refresh_token).toBe("refresh-signed-in");
        expect(asked).not.toContain("codex-app-server");
      } finally {
        await daemon.stop();
      }
    });
  }, 30_000);
}

test("a renewal armed while Codex ran still renews once it has failed (its bot kept): Household's host Codex, with no harness of that name running", async () => {
  const codex = fakeHostCodex();
  const f = await householdFixture();
  // A ChatGPT store usable now (40 s left) and due for renewal in 8 s (half its 64 s lifetime before its end).
  const now = Math.floor(Date.now() / 1000);
  const home = join(credentialRoot(f.paths.configFile, codexSubscription), "chatgpt");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const claims = { iat: now - 24, exp: now + 40, "https://api.openai.com/auth": { chatgpt_account_id: "own-account" } };
  writeFileSync(join(home, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "own-account", access_token: `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.private-signature`, refresh_token: "refresh-first" } }), { mode: 0o600 });
  await f.config.addKey("chatgpt", { provider: "openai", value: "codex-chatgpt:own-account" });
  await f.config.addPet(FIXTURE.house, "coder", { title: "Coder", agent: "codex-app-server", key: "chatgpt" });
  f.runtime.output = () => JSON.stringify({ ready: true, busy: false, dialog: false });
  await withHostCodex(codex.path, async () => {
    const daemon = await f.start();
    try {
      await waitFor(() => f.runtime.specs.some((spec) => spec.labels?.["household.pet"] === "coder"), 10_000);
      // Codex fails (its breaker: five errors nothing handled): the bot is kept as it is, the key with it.
      for (let at = 0; at < 5; at++) await daemon.strayError("codex", `r${at}`);
      expect(((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string }[] }).plugins.find((each) => each.id === "codex")!.state).toBe("failed");
      expect((await f.api("GET", "/api/me"))!.body).toMatchObject({ agents: expect.not.arrayContaining([expect.objectContaining({ name: "codex-app-server" })]) });
      expect(codex.refreshes()).toBe(0);
      // Renewed when due, with Codex failed, by the host's Codex alone.
      // The outcome itself: the store, whole, holding the rotated token (its refresh is counted as it is written, and
      // Household moves the store back after Codex answers).
      const rotated = async () => { try { return String(JSON.parse(readFileSync(join(home, "auth.json"), "utf8")).tokens.refresh_token); } catch { return ""; } };
      await until(async () => (await rotated()).startsWith("refresh-rotated-"));
      expect(codex.refreshes()).toBeGreaterThanOrEqual(1);
      expect(await rotated()).toStartWith("refresh-rotated-");
      expect(f.runtime.specs.filter((spec) => spec.labels?.["household.pet"] === "coder")).toHaveLength(1);
    } finally {
      await daemon.stop();
    }
  });
}, 30_000);
