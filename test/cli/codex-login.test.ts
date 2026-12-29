import { configCheck, knownChannelKinds } from "../../src/app/kinds";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { credentialRoot } from "../../src/app/credential-sources";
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
      env: { ...process.env, ...dirs, PATH: `${bin}:${process.env.PATH}`, OPENAI_API_KEY: "unwanted-provider-secret", CODEX_HOME: "/unrelated/cli/login", HTTPS_PROXY: "http://unwanted-proxy" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, out: out + err };
  };
  return { paths, bin, called, fake, run, root: credentialRoot(paths.configFile, codexSubscription) };
}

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
    expect(result.out).toContain("Signing key 'subscription' in to ChatGPT…");
    expect(result.out).toContain(`Open ${DEVICE_URL} on any device, sign in, and enter the code ${DEVICE_CODE}.`);
    expect(result.out).toContain("key 'subscription' signed in");
    expect(readFileSync(setup.paths.configFile, "utf8")).toContain("family plan"); // saved by the daemon, with its note
    expect(daemon.calls.slice(0, 4)).toEqual([
      { method: "GET", path: "/api/sources" },
      { method: "GET", path: "/api/keys" },
      // Its own id, chosen before it asks: a Ctrl-C while the VM comes up cancels exactly this sign-in (M4).
      { method: "POST", path: "/api/sources/codex-chatgpt/signin", body: { key: "subscription", attempt: expect.stringMatching(/^[0-9a-f-]{36}$/), note: "family plan" } },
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
    // With what to allow should ChatGPT refuse device codes: said only now, when it failed.
    expect(result.out).toContain("the ChatGPT sign-in did not finish; no key was saved. If ChatGPT refuses device codes, allow them in its security settings: https://learn.chatgpt.com/docs/auth?surface=cli#login-on-headless-devices");
  } finally { await daemon.stop(); }
}, 20_000);

test("review M7 (GPT's repro): the CLI says a device start's first phase, whatever it is (a cached image goes straight to the boot)", async () => {
  const setup = setupLogin();
  const daemon = await daemonAnswering(setup, { deviceStart: { phase: "booting", ms: 2_600 } });
  try {
    const result = await setup.run("subscription");
    expect(result.code).toBe(0);
    expect(result.out).toContain("Booting the sign-in VM…");
  } finally { await daemon.stop(); }
}, 20_000);
