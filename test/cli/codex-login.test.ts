import { knownChannelKinds } from "../../src/app/kinds";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configKeys, credentialRoot } from "../../src/app/credential-sources";
import { codexSubscription } from "../../src/agent-adapters/codex-app-server/credential-source";
import { ConfigStore } from "../../src/infra/config-store";
import { resolvePaths } from "../../src/infra/paths";
import { tempDir } from "../helpers";
import { serveControl } from "../../src/infra/control-socket";
import type { ApiCall } from "../../src/app/daemon";

const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
const credential = (exp = Math.floor(Date.now() / 1000) + 3600) => ({ auth_mode: "chatgpt", tokens: {
  account_id: "own-account", access_token: `e30.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.private-signature`, refresh_token: "portable-refresh-secret",
} });

function setupLogin() {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const paths = resolvePaths(dirs);
  const bin = tempDir();
  const called = join(bin, "calls");
  const fake = (body: string) => writeFileSync(join(bin, "codex"), `#!${process.execPath}\n${body}`, { mode: 0o700 });
  const run = async (name = "subscription", more: string[] = []) => {
    const child = Bun.spawn([process.execPath, cli, "key", "codex", name, ...more], {
      env: { ...process.env, ...dirs, PATH: `${bin}:${process.env.PATH}`, HOUSEHOLD_CODEX: join(bin, "codex"), OPENAI_API_KEY: "unwanted-provider-secret", CODEX_HOME: "/unrelated/cli/login", HTTPS_PROXY: "http://unwanted-proxy" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, out: out + err };
  };
  return { paths, bin, called, fake, run, root: credentialRoot(paths.configFile, codexSubscription) };
}

/**
 * The daemon's side of a ChatGPT sign-in (the CLI never runs it): the source's device flow, started as the daemon starts
 * it, with Household's Codex the fake (`HOUSEHOLD_CODEX`, read when it runs) and unwanted variables in this process's
 * environment, each put back after.
 */
async function deviceFlow(setup: ReturnType<typeof setupLogin>, name: string, note?: string) {
  const config = new ConfigStore(setup.paths.configFile, knownChannelKinds, []);
  const live = codexSubscription.start({ root: setup.root, keys: configKeys(config) });
  if (live.mint?.kind !== "device") throw new Error("not a device sign-in");
  const given = { HOUSEHOLD_CODEX: join(setup.bin, "codex"), OPENAI_API_KEY: "unwanted-provider-secret", CODEX_HOME: "/unrelated/cli/login", HTTPS_PROXY: "http://unwanted-proxy" };
  const before = Object.fromEntries(Object.keys(given).map((key) => [key, process.env[key]]));
  Object.assign(process.env, given);
  try {
    return await live.mint.flow.start(name, note);
  } finally {
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

test("the daemon's ChatGPT sign-in: Household's own Codex in the key's own store with a sanitized environment; only an account marker in the config, the store private", async () => {
  const setup = setupLogin();
  setup.fake(`import {writeFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(setup.called)}, JSON.stringify({args:process.argv.slice(2),home:process.env.CODEX_HOME,api:!!process.env.OPENAI_API_KEY,proxy:!!process.env.HTTPS_PROXY}));
console.log('Open https://auth.openai.com/codex/device and enter ABCD-EFGHI');
writeFileSync(process.env.CODEX_HOME+'/auth.json', ${JSON.stringify(JSON.stringify(credential()))}, {mode: 0o644});`);
  const login = await deviceFlow(setup, "subscription", "family plan");
  expect({ url: login.url, code: login.code }).toEqual({ url: "https://auth.openai.com/codex/device", code: "ABCD-EFGHI" });
  await login.done;
  const called = JSON.parse(readFileSync(setup.called, "utf8"));
  expect([called.home, called.api, called.proxy]).toEqual([join(setup.root, "subscription"), false, false]);
  expect(called.args.slice(-2)).toEqual(["login", "--device-auth"]);
  expect(called.args).toContain('cli_auth_credentials_store="file"');
  expect(called.args).toContain('forced_login_method="chatgpt"');
  const written = readFileSync(setup.paths.configFile, "utf8");
  expect(written).toContain("codex-chatgpt:own-account");
  expect(written).toContain("family plan");
  expect(written).not.toContain("portable-refresh-secret");
  const home = join(setup.root, "subscription");
  expect([setup.root, home].map((path) => statSync(path).mode & 0o777)).toEqual([0o700, 0o700]);
  expect(statSync(join(home, "auth.json")).mode & 0o777).toBe(0o600);
});

test("unsafe names and existing API keys fail before credential paths or a sign-in are made", async () => {
  const invalid = setupLogin();
  invalid.fake(`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(invalid.called)}, 'ran');`);
  await expect(deviceFlow(invalid, "../outside")).rejects.toThrow("invalid key name");
  expect([existsSync(invalid.root), existsSync(invalid.called)]).toEqual([false, false]);
  const existing = setupLogin();
  existing.fake(`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(existing.called)}, 'ran');`);
  await new ConfigStore(existing.paths.configFile, knownChannelKinds, []).addKey("subscription", { provider: "openai", value: "sk-api-existing" });
  await expect(deviceFlow(existing, "subscription")).rejects.toThrow("choose another name");
  expect([existsSync(existing.root), existsSync(existing.called)]).toEqual([false, false]);
});

/** A daemon on the setup's control socket answering the sign-in routes by source id, the login ending as `ends`; every /api call recorded. */
async function daemonAnswering(paths: { socket: string }, ends: { status: "done" } | { status: "failed"; error: string }) {
  const calls: ApiCall[] = [];
  const control = await serveControl(paths.socket, {
    "/status": async () => ({ state: "running" }),
    "/reload": async () => ({ warnings: [] }),
    "/api": async (body) => {
      const call = body as ApiCall;
      calls.push(call);
      if (call.method === "GET" && call.path === "/api/keys") return { status: 200, body: { keys: [] } };
      if (call.method === "GET" && call.path === "/api/sources") return { status: 200, body: [{ id: "codex-chatgpt", service: "ChatGPT", flow: "device", about: ["It's Household's own ChatGPT sign-in."] }] };
      if (call.method === "POST" && call.path === "/api/sources/codex-chatgpt/signin") return { status: 201, body: { id: "login-1", key: "subscription", flow: "device", url: "https://auth.openai.com/codex/device", code: "ABCD-EFGHI" } };
      if (call.method === "GET" && call.path === "/api/sources/codex-chatgpt/signin/subscription") return { status: 200, body: { flow: "device", id: "login-1", progress: null, ...ends } };
      return { status: 404, body: { error: "not here" } };
    },
  });
  return { calls, stop: control.stop };
}

test("with a daemon running, the sign-in goes through its routes by source id, as the web's does: no Codex runs here, not even to refresh an expired store", async () => {
  const setup = setupLogin();
  const home = join(setup.root, "subscription");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "auth.json"), JSON.stringify(credential(1))); // expired: the offline path would refresh it here
  setup.fake(`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(setup.called)}, process.argv.slice(2).join(' '));`);
  const daemon = await daemonAnswering(setup.paths, { status: "done" });
  try {
    const result = await setup.run("subscription", ["--note", "family plan"]);
    expect([result.code, existsSync(setup.called)]).toEqual([0, false]);
    expect(result.out).toContain("Starting a new ChatGPT sign-in for key 'subscription'");
    expect(result.out).toContain("https://auth.openai.com/codex/device");
    expect(result.out).toContain("ABCD-EFGHI");
    expect(result.out).toContain("key 'subscription' signed in");
    expect(daemon.calls.slice(0, 4)).toEqual([
      { method: "GET", path: "/api/sources" },
      { method: "GET", path: "/api/keys" },
      { method: "POST", path: "/api/sources/codex-chatgpt/signin", body: { key: "subscription", note: "family plan" } },
      { method: "GET", path: "/api/sources/codex-chatgpt/signin/subscription" },
    ]);
    expect(readFileSync(join(home, "auth.json"), "utf8")).toBe(JSON.stringify(credential(1))); // untouched here
  } finally { await daemon.stop(); }
}, 20_000);

test("with a daemon running, a sign-in that fails there fails the command with its words", async () => {
  const setup = setupLogin();
  setup.fake(`throw new Error('must not start');`);
  const daemon = await daemonAnswering(setup.paths, { status: "failed", error: "the ChatGPT sign-in did not finish; no key was saved" });
  try {
    const result = await setup.run();
    expect(result.code).toBe(1);
    expect(result.out).toContain("the ChatGPT sign-in did not finish; no key was saved");
  } finally { await daemon.stop(); }
}, 20_000);
