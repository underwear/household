import { configCheck, knownChannelKinds } from "../../src/app/kinds";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configKeys, credentialRoot } from "../../src/app/credential-sources";
import { codexSubscription } from "../../src/agent-adapters/codex-app-server/credential-source";
import { ConfigStore } from "../../src/infra/config-store";
import { resolvePaths } from "../../src/infra/paths";
import { tempDir } from "../helpers";
import { knownAgents, reservedEnvOf } from "../../src/app/agents";
import { daemonWithRoutes, DEVICE_CODE, DEVICE_URL, type RoutesDaemonOptions } from "./daemon-with-routes";

const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
const credential = (exp = Math.floor(Date.now() / 1000) + 3600) => ({ auth_mode: "chatgpt", tokens: {
  account_id: "own-account", access_token: `e30.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.private-signature`, refresh_token: "portable-refresh-secret",
  id_token: `e30.${Buffer.from(JSON.stringify({ email: "owner@example.invalid" })).toString("base64url")}.private-signature`,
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
  // Codex wrote into the attempt's own folder beside the stores (promoted into the key's store once saved, then gone).
  expect(called.home.startsWith(join(setup.root, ".signin-"))).toBe(true);
  expect([existsSync(called.home), called.api, called.proxy]).toEqual([false, false, false]);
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

/** The real routes on the setup's control socket (`daemonWithRoutes`), the ChatGPT sign-in settling at the first poll. */
const daemonAnswering = (setup: ReturnType<typeof setupLogin>, options: RoutesDaemonOptions = {}) =>
  daemonWithRoutes(setup.paths, new ConfigStore(setup.paths.configFile, knownChannelKinds, reservedEnvOf(), configCheck(knownAgents())), { deviceDoneAt: 1, ...options });

test("with a daemon running, the sign-in goes through its routes by source id, as the web's does: no Codex runs here, not even to refresh an expired store", async () => {
  const setup = setupLogin();
  const home = join(setup.root, "subscription");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "auth.json"), JSON.stringify(credential(1))); // expired: the offline path would refresh it here
  setup.fake(`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(setup.called)}, process.argv.slice(2).join(' '));`);
  const daemon = await daemonAnswering(setup);
  try {
    const result = await setup.run("subscription", ["--note", "family plan"]);
    expect([result.code, existsSync(setup.called)]).toEqual([0, false]);
    expect(result.out).toContain("Starting a new ChatGPT sign-in for key 'subscription'");
    expect(result.out).toContain(`Open ${DEVICE_URL} on any device, sign in, and enter the code ${DEVICE_CODE}.`);
    expect(result.out).toContain("key 'subscription' signed in");
    expect(readFileSync(setup.paths.configFile, "utf8")).toContain("family plan"); // saved by the daemon, with its note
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
  const daemon = await daemonAnswering(setup, { deviceFails: "the ChatGPT sign-in did not finish; no key was saved" });
  try {
    const result = await setup.run();
    expect(result.code).toBe(1);
    expect(result.out).toContain("the ChatGPT sign-in did not finish; no key was saved");
  } finally { await daemon.stop(); }
}, 20_000);

/**
 * A fake Codex that prints its prompt, then waits for `<CODEX_HOME>/../go-<tag>` before writing `tokens`' auth.json and
 * exiting; one never let go exits on its own after 20 s (never left behind by a test that failed).
 */
function gatedFake(setup: ReturnType<typeof setupLogin>) {
  setup.fake(`import {existsSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
const home = process.env.CODEX_HOME;
console.log('Open https://auth.openai.com/codex/device and enter ABCD-EFGHI');
writeFileSync(join(home, 'started'), '1');
const go = () => { const tags = ['a', 'b']; for (const tag of tags) if (existsSync(join(dirname(home), 'go-' + tag)) && existsSync(join(home, 'tag-' + tag))) return tag; return undefined; };
const until = Date.now() + 20000;
const wait = async () => { for (;;) { if (Date.now() > until) process.exit(1); const tag = go(); if (tag) { writeFileSync(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'own-account', access_token: 'e30.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url') + '.sig-' + tag, refresh_token: 'refresh-' + tag, id_token: 'e30.e30.sig' } })); return; } await new Promise((r) => setTimeout(r, 20)); } };
await wait();`);
}

/** The attempt folder of the login started last (its `started` file the newest), tagged `tag` for the gated fake. */
async function tagNewest(root: string, tag: string) {
  for (let tries = 0; tries < 250; tries++) {
    const folders = readdirSync(root).filter((each) => each.startsWith(".signin-") && existsSync(join(root, each, "started")) && !readdirSync(join(root, each)).some((file) => file.startsWith("tag-")));
    if (folders.length) {
      const newest = folders.sort((a, b) => statSync(join(root, b, "started")).mtimeMs - statSync(join(root, a, "started")).mtimeMs)[0]!;
      writeFileSync(join(root, newest, `tag-${tag}`), "1");
      return;
    }
    await Bun.sleep(20);
  }
  throw new Error("no attempt started");
}

/** The source started as the daemon does, its sign-ins refused while `removing` says so. */
function source(setup: ReturnType<typeof setupLogin>, removing?: (name: string) => string | undefined) {
  const config = new ConfigStore(setup.paths.configFile, knownChannelKinds, []);
  const live = codexSubscription.start({ root: setup.root, keys: configKeys(config), ...(removing ? { removing } : {}) });
  if (live.mint?.kind !== "device") throw new Error("not a device sign-in");
  const flow = live.mint.flow;
  const start = async (name: string) => {
    const before = process.env.HOUSEHOLD_CODEX;
    process.env.HOUSEHOLD_CODEX = join(setup.bin, "codex");
    try { return await flow.start(name); } finally { if (before === undefined) delete process.env.HOUSEHOLD_CODEX; else process.env.HOUSEHOLD_CODEX = before; }
  };
  return { config, live, start };
}

test("two ChatGPT sign-ins of one key: a second while the first is under way is refused; one started after cancelling the first replaces it, and only the newer's sign-in is saved", async () => {
  const setup = setupLogin();
  gatedFake(setup);
  const { config, start } = source(setup);
  const first = await start("subscription");
  await tagNewest(setup.root, "a");
  await expect(start("subscription")).rejects.toThrow("a ChatGPT sign-in of key 'subscription' is already under way");
  // Replaced (as the admin's "sign in again" does): cancelled first, then started again.
  first.cancel();
  const second = await start("subscription");
  await tagNewest(setup.root, "b");
  writeFileSync(join(setup.root, "go-b"), "1");
  await second.done;
  await expect(first.done).rejects.toThrow();
  const saved = JSON.parse(readFileSync(join(setup.root, "subscription", "auth.json"), "utf8")) as { tokens: { refresh_token: string } };
  expect(saved.tokens.refresh_token).toBe("refresh-b");
  expect((await config.load()).keys.map(({ name }) => name)).toEqual(["subscription"]);
  // No attempt's folder is left beside the stores.
  expect(readdirSync(setup.root).filter((each) => each.startsWith(".signin-"))).toEqual([]);
}, 20_000);

test("a ChatGPT sign-in whose key's name is removed before it is saved: refused as it saves, its output never promoted; one started while the name is being removed is refused at once", async () => {
  const setup = setupLogin();
  gatedFake(setup);
  let removing: string | undefined;
  const { config, start } = source(setup, () => removing);
  // The key exists with its store; its sign-in again is under way.
  await config.addKey("subscription", { provider: "openai", value: "codex-chatgpt:own-account" });
  mkdirSync(join(setup.root, "subscription"), { recursive: true });
  writeFileSync(join(setup.root, "subscription", "auth.json"), JSON.stringify({ old: true }));
  const login = await start("subscription");
  await tagNewest(setup.root, "a");
  // The owner removes the key meanwhile (its deletion pending).
  await config.removeKey("subscription");
  removing = "key 'subscription' is still being removed: try again in a moment, or use another name";
  writeFileSync(join(setup.root, "go-a"), "1");
  await expect(login.done).rejects.toThrow("key 'subscription' is still being removed");
  // The old store is untouched by it (its deletion's to delete); nothing of the attempt went in, no key was added.
  expect(JSON.parse(readFileSync(join(setup.root, "subscription", "auth.json"), "utf8"))).toEqual({ old: true });
  expect((await config.load()).keys.map(({ name }) => name)).toEqual([]);
  await expect(start("subscription")).rejects.toThrow("key 'subscription' is still being removed");
}, 20_000);

test("a ChatGPT sign-in whose setup fails (its folder can't be made) lets go of its attempt: the next one of that key starts", async () => {
  const setup = setupLogin();
  gatedFake(setup);
  // The stores' folder in a place that can't be written to at first (the config's own stays writable).
  const locked = tempDir();
  const root = join(locked, "codex-auth");
  const config = new ConfigStore(setup.paths.configFile, knownChannelKinds, []);
  const live = codexSubscription.start({ root, keys: configKeys(config) });
  if (live.mint?.kind !== "device") throw new Error("not a device sign-in");
  const flow = live.mint.flow;
  const start = async (name: string) => {
    const before = process.env.HOUSEHOLD_CODEX;
    process.env.HOUSEHOLD_CODEX = join(setup.bin, "codex");
    try { return await flow.start(name); } finally { if (before === undefined) delete process.env.HOUSEHOLD_CODEX; else process.env.HOUSEHOLD_CODEX = before; }
  };
  chmodSync(locked, 0o500);
  try {
    await expect(start("subscription")).rejects.toThrow();
  } finally { chmodSync(locked, 0o700); }
  const again = await start("subscription");
  await tagNewest(root, "a");
  writeFileSync(join(root, "go-a"), "1");
  await again.done;
  expect(existsSync(join(root, "subscription", "auth.json"))).toBe(true);
}, 20_000);

test("round 3 (GPT's repro): a sign-in whose store has a byte that isn't UTF-8 is refused before promotion: the key's working store stays as it was", async () => {
  const setup = setupLogin();
  const good = JSON.stringify(credential());
  setup.fake(`import {writeFileSync} from 'node:fs';
console.log('Open https://auth.openai.com/codex/device and enter ABCD-EFGHI');
writeFileSync(process.env.CODEX_HOME+'/auth.json', ${JSON.stringify(good)}, {mode: 0o600});`);
  const first = await deviceFlow(setup, "subscription");
  await first.done;
  const store = join(setup.root, "subscription", "auth.json");
  expect(readFileSync(store, "utf8")).toBe(good);
  // The same sign-in again, its refresh field holding one byte that isn't UTF-8.
  const bad = good.replace("portable-refresh-secret", "portable-refresh-\u0001");
  setup.fake(`import {writeFileSync} from 'node:fs';
console.log('Open https://auth.openai.com/codex/device and enter ABCD-EFGHI');
const text = ${JSON.stringify(bad)};
const at = text.indexOf('\\u0001');
writeFileSync(process.env.CODEX_HOME+'/auth.json', Buffer.concat([Buffer.from(text.slice(0, at)), Buffer.from([0xff]), Buffer.from(text.slice(at + 1))]), {mode: 0o600});`);
  const second = await deviceFlow(setup, "subscription");
  await expect(second.done).rejects.toThrow();
  expect(readFileSync(store, "utf8")).toBe(good);
}, 20_000);
