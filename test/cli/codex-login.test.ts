import { knownChannelKinds } from "../../src/app/kinds";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { credentialRoot } from "../../src/app/credential-sources";
import { codexSubscription } from "../../src/agent-adapters/codex-app-server/credential-source";
import { ConfigStore } from "../../src/infra/config-store";
import { resolvePaths } from "../../src/infra/paths";
import { tempDir, waitFor } from "../helpers";
import { serveControl } from "../../src/infra/control-socket";
import { holdInstanceLock, InstanceLockHeld } from "../../src/infra/instance-lock";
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
  return { paths, called, fake, run, root: credentialRoot(paths.configFile, codexSubscription) };
}

test("dedicated valid login attaches without running Codex, stores only an account marker and secures credentials", async () => {
  const setup = setupLogin();
  const home = join(setup.root, "subscription");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "auth.json"), JSON.stringify(credential()));
  chmodSync(join(home, "auth.json"), 0o644); // a umask would narrow a creation mode
  setup.fake(`throw new Error('must not start');`);
  const result = await setup.run();
  expect(result.code).toBe(0);
  expect(result.out).toContain("dedicated credentials stay with Household");
  expect(result.out).not.toContain("portable-refresh-secret");
  expect(readFileSync(setup.paths.configFile, "utf8")).toContain("codex-chatgpt:own-account");
  expect(readFileSync(setup.paths.configFile, "utf8")).not.toContain("portable-refresh-secret");
  expect([setup.root, home].map((path) => statSync(path).mode & 0o777)).toEqual([0o700, 0o700]);
  expect(statSync(join(home, "auth.json")).mode & 0o777).toBe(0o600);
  expect((await setup.run()).code).toBe(0); // repeating the command reattaches the same key
});

test("missing dedicated login starts device auth with sanitized env, independent of global CODEX_HOME", async () => {
  const setup = setupLogin();
  setup.fake(`import {writeFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(setup.called)}, JSON.stringify({args:process.argv.slice(2),home:process.env.CODEX_HOME,api:!!process.env.OPENAI_API_KEY,proxy:!!process.env.HTTPS_PROXY}));
writeFileSync(process.env.CODEX_HOME+'/auth.json', ${JSON.stringify(JSON.stringify(credential()))});`);
  const result = await setup.run();
  expect(result.code).toBe(0);
  const called = JSON.parse(readFileSync(setup.called, "utf8"));
  expect(called.home).toBe(join(setup.root, "subscription"));
  expect(called.api).toBe(false);
  expect(called.proxy).toBe(false);
  expect(called.args.slice(-2)).toEqual(["login", "--device-auth"]);
  expect(called.args).toContain('cli_auth_credentials_store="file"');
  expect(called.args).toContain('forced_login_method="chatgpt"');
  expect(result.out).not.toContain("portable-refresh-secret");
});

test("expired dedicated credentials refresh through auth-only app-server before device login is considered", async () => {
  const setup = setupLogin();
  const home = join(setup.root, "subscription");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "auth.json"), JSON.stringify(credential(1)));
  setup.fake(`import {createInterface} from 'node:readline';
import {writeFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(setup.called)}, process.argv.slice(2).join(' '));
createInterface({input:process.stdin}).on('line',line=>{
const p=JSON.parse(line);if(p.id===1)console.log(JSON.stringify({id:1,result:{}}));
if(p.id===2){writeFileSync(process.env.CODEX_HOME+'/auth.json', ${JSON.stringify(JSON.stringify(credential()))});console.log(JSON.stringify({id:2,result:{account:{type:'chatgpt'}}}));}
});`);
  expect((await setup.run()).code).toBe(0);
  expect(readFileSync(setup.called, "utf8")).toContain("app-server --stdio");
  expect(readFileSync(setup.called, "utf8")).not.toContain("--device-auth");
});

test("unsafe names and existing API keys fail before credential paths or login are created", async () => {
  const invalid = setupLogin();
  expect((await invalid.run("../outside")).code).toBe(1);
  expect(existsSync(invalid.root)).toBe(false);
  const existing = setupLogin();
  await new ConfigStore(existing.paths.configFile, knownChannelKinds, []).addKey("subscription", { provider: "openai", value: "sk-api-existing" });
  const result = await existing.run();
  expect(result.code).toBe(1);
  expect(result.out).toContain("choose another name");
  expect(existsSync(existing.root)).toBe(false);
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
    expect(daemon.calls.slice(0, 3)).toEqual([
      { method: "GET", path: "/api/sources" },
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

test("with no daemon, the sign-in here holds the daemon's lock until it ends: a start meanwhile is refused, saying why", async () => {
  const setup = setupLogin();
  const go = join(tempDir(), "go");
  // A device sign-in that waits for the person (here: for the file `go`), then writes its store.
  setup.fake(`import {existsSync,writeFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(setup.called)}, 'started');
while (!existsSync(${JSON.stringify(go)})) await Bun.sleep(20);
writeFileSync(process.env.CODEX_HOME+'/auth.json', ${JSON.stringify(JSON.stringify(credential()))});`);
  const running = setup.run();
  try {
    await waitFor(() => existsSync(setup.called), 10_000);
    const refused = await holdInstanceLock(setup.paths.stateDir).then((lock) => { lock.release(); return undefined; }, (error: Error) => error);
    expect(refused).toBeInstanceOf(InstanceLockHeld);
    expect((refused as InstanceLockHeld).holder).toBe("signin");
    expect(refused!.message).toContain("a sign-in at the terminal (`house key`) is running");
  } finally { writeFileSync(go, ""); }
  expect((await running).code).toBe(0);
  // Done: the lock is given up.
  (await holdInstanceLock(setup.paths.stateDir)).release();
}, 30_000);
