import { editVia } from "../edit-via";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { knownAgents, knownCredentialSources, knownSigninStores, reservedEnvOf } from "../../src/app/agents";
import { deletionRecord, KeyDeletions } from "../../src/app/key-deletions";
import { storeDeletionSources } from "../../src/app/signin-stores";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { SCHEMA_VERSION } from "../../src/infra/sqlite-schema";
import { credentialRoot } from "../../src/app/credential-sources";
import { configCheck, knownChannelKinds } from "../../src/app/kinds";
import { keyRemove, keySignin, type KeyCommandDeps } from "../../src/cli/signin";
import { daemonState, ensureDaemon } from "../../src/cli/background-daemon";
import type { CredentialSource } from "../../src/core/credential-source";
import { ConfigStore } from "../../src/infra/config-store";
import { holdInstanceLock, InstanceLockHeld } from "../../src/infra/instance-lock";
import { resolvePaths, type Paths } from "../../src/infra/paths";
import { tempDir, waitFor } from "../helpers";
import { daemonWithRoutes, type RoutesDaemonOptions } from "./daemon-with-routes";

const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
const stops: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

function household(options: { records?: boolean } = {}) {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const paths = resolvePaths(dirs);
  // Household's records as a Household that has run keeps them (a removal with it stopped records its intent there).
  if (options.records !== false) new SqliteStore(paths.database).close();
  const config = new ConfigStore(paths.configFile, knownChannelKinds, reservedEnvOf(), configCheck(knownAgents()));
  return { dirs, paths, config };
}

/** The built-in sources as spies: what they declare, and a start that throws and is listed in `started` (never, in the CLI). */
function spySources() {
  const started: string[] = [];
  const sources: CredentialSource[] = knownCredentialSources().map((source) => ({
    ...source,
    start: () => {
      started.push(source.id);
      throw new Error(`source ${source.id} started in the CLI`);
    },
  }));
  return { started, sources };
}

/** A daemon serving the real routes on `paths`' socket, its sign-in flows faked (`daemonWithRoutes`); stopped after the test. */
async function fakeDaemon(paths: Paths, config: ConfigStore, options: RoutesDaemonOptions = {}) {
  const daemon = await daemonWithRoutes(paths, config, options);
  stops.push(daemon.stop);
  return daemon;
}

function deps(paths: Paths, config: ConfigStore, sources: CredentialSource[], answers: string[] = [], ensureDaemon: () => Promise<void> = async () => { throw new Error("no Household was to be started"); }) {
  const said: string[] = [];
  const asked: string[] = [];
  const io = { say: (line = "") => { said.push(line); }, ask: async (question: string) => { asked.push(question); return answers.shift() ?? ""; } };
  const keyDeps: KeyCommandDeps = { paths, config, sources: () => sources, stores: () => knownSigninStores(), io, ensureDaemon, edit: editVia(paths, config) };
  return { keyDeps, said, asked };
}

test("with a daemon running, no credential source runs in the CLI: sign-ins of either kind, and a removal, go through its routes", async () => {
  const { paths, config } = household();
  const spies = spySources();
  const daemon = await fakeDaemon(paths, config, { deviceDoneAt: 3 });
  // A code sign-in at the terminal: a line, its link, the code typed back under the sign-in's id; whose it is, and when to
  // sign in again. No paragraph on what a sign-in means (the admin says it).
  const run = deps(paths, config, spies.sources, ["code-from-page"]);
  await keySignin(run.keyDeps, "claude-signin", "fresh", { pollMs: 20 });
  expect(run.said).toEqual([
    "Signing key 'fresh' in to Claude…",
    "Open this on any device and sign in to the account your bots should use:",
    "  https://claude.example/oauth?state=abc",
    "✓ key 'fresh' signed in to Claude: me@example.com · Home · max",
    ...run.said.slice(4).filter((line) => line.startsWith("  Household renews it by itself")),
  ]);
  expect(run.asked).toEqual(["Paste the code Claude shows: "]);
  expect(daemon.calls.find(({ path }) => path === "/api/sources/claude-signin/signin/link-1/code")?.body).toEqual({ code: "code-from-page" });
  // --link prints the link and what to run next; --code gives the code by key.
  const link = deps(paths, config, spies.sources);
  await keySignin(link.keyDeps, "claude-signin", "fresh", { link: true });
  expect(link.said).toContain("https://claude.example/oauth?state=abc");
  expect(link.said).toContain("Then: house key signin claude-signin fresh --code <the code Claude shows>");
  await keySignin(link.keyDeps, "claude-signin", "fresh", { code: "code-by-key" });
  expect(daemon.calls.find(({ path }) => path === "/api/sources/claude-signin/keys/fresh/code")?.body).toEqual({ code: "code-by-key" });
  // A device sign-in: its link and code shown as the web shows them, followed by key until done.
  const device = deps(paths, config, spies.sources);
  await keySignin(device.keyDeps, "codex-chatgpt", "fresh", { note: "family", pollMs: 10 });
  expect(device.said).toEqual([
    "Signing key 'fresh' in to ChatGPT…",
    "A new sign-in replaces the one key 'fresh' has.", // the code sign-in above made it
    "Open https://auth.example/device on any device, sign in, and enter the code WXYZ-12345.",
    "✓ key 'fresh' signed in to ChatGPT",
  ]);
  expect(daemon.calls.find(({ method, path }) => method === "POST" && path === "/api/sources/codex-chatgpt/signin")?.body).toEqual({ key: "fresh", attempt: expect.stringMatching(/^[0-9a-f-]{36}$/), note: "family" });
  // A removal: the daemon's route.
  expect(await keyRemove(device.keyDeps, "fresh")).toBe("daemon");
  expect(daemon.said()).toContain("DELETE /api/keys/fresh");
  expect(spies.started).toEqual([]);
}, 20_000);

test("a removal whose sign-in is still being deleted when the daemon answers says so, with why", async () => {
  const { paths, config } = household();
  await config.addKey("stuck", { provider: "anthropic", value: "claude-signin:org-1" });
  const why = "could not be deleted (Claude sign-ins must be kept in a plain folder): tried again";
  await fakeDaemon(paths, config, { signinDeletions: [{ key: "other", source: "claude-signin", why: "being deleted now" }, { key: "stuck", source: "claude-signin", why }] });
  const run = deps(paths, config, spySources().sources);
  expect(await keyRemove(run.keyDeps, "stuck")).toEqual({ deleting: why });
}, 20_000);

test("what a sign-in's kind takes no part of, a source none declares, and a name that is no key's are refused before anything is asked", async () => {
  const { paths, config } = household();
  const spies = spySources();
  const daemon = await fakeDaemon(paths, config);
  const run = deps(paths, config, spies.sources);
  await expect(keySignin(run.keyDeps, "codex-chatgpt", "fresh", { link: true })).rejects.toThrow("leave out --link and --code");
  await expect(keySignin(run.keyDeps, "claude-signin", "fresh", { note: "mine" })).rejects.toThrow("leave out --note");
  await expect(keySignin(run.keyDeps, "claude-signin", "fresh", { link: true, code: "x" })).rejects.toThrow("give one of them");
  await expect(keySignin(run.keyDeps, "nope", "fresh")).rejects.toThrow("no sign-in 'nope' in this Household: claude-signin, codex-chatgpt");
  const before = daemon.calls.length;
  for (const bad of ["../codex-auth", "Fresh", "a/b"]) await expect(keySignin(run.keyDeps, "codex-chatgpt", bad)).rejects.toThrow("invalid key name");
  expect(daemon.calls.length).toBe(before); // refused here, before the daemon is asked
  expect(daemon.calls.filter(({ method }) => method === "POST")).toEqual([]);
  expect(spies.started).toEqual([]);
});

test("with no daemon, a key's removal starts no source: it holds the daemon's lock, records its intent as the daemon does, the key leaves the config, and only its own source's folder goes", async () => {
  const { paths, config } = household();
  const spies = spySources();
  await config.addKey("gone", { provider: "anthropic", value: "claude-signin:org-1" });
  await config.addKey("kept", { provider: "openai", value: "codex-chatgpt:account-1" });
  const folder = (source: CredentialSource, key: string) => join(credentialRoot(paths.configFile, source), key);
  for (const source of spies.sources) for (const key of ["gone", "kept"]) {
    mkdirSync(folder(source, key), { recursive: true });
    writeFileSync(join(folder(source, key), "tokens.json"), "{}");
  }
  // While it removes, a daemon's start is refused: the lock is the removal's; and its intent is recorded before the write.
  let refused: unknown;
  let recordAtWrite: string | undefined;
  const watched = new Proxy(config, {
    get(target, property) {
      if (property === "removeKey") {
        return async (name: string, options: Parameters<ConfigStore["removeKey"]>[1] = {}) => {
          refused = await holdInstanceLock(paths.stateDir).then((lock) => { lock.release(); return undefined; }, (error: Error) => error);
          return target.removeKey(name, { ...options, beforeWrite: (evidence) => {
            options.beforeWrite?.(evidence);
            const records = new SqliteStore(paths.database);
            recordAtWrite = records.get(deletionRecord("claude-signin", name));
            records.close();
          } });
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const run = deps(paths, watched, spies.sources);
  expect(await keyRemove(run.keyDeps, "gone")).toBe("here");
  expect(refused).toBeInstanceOf(InstanceLockHeld);
  expect((refused as InstanceLockHeld).holder).toBe("cli");
  expect(Object.keys(JSON.parse(recordAtWrite!)).sort()).toEqual(["at", "id"]);
  expect((await config.load()).keys.map(({ name }) => name)).toEqual(["kept"]);
  // Its own source's folder (as the daemon deletes it), never another source's folder of that name.
  expect([existsSync(folder(spies.sources[0]!, "gone")), existsSync(folder(spies.sources[1]!, "gone"))]).toEqual([false, true]);
  for (const source of spies.sources) expect(existsSync(folder(source, "kept"))).toBe(true);
  const records = new SqliteStore(paths.database);
  expect(records.keysWithPrefix("claude-signin.delete.v1.")).toEqual([]); // retired once done
  records.close();
  (await holdInstanceLock(paths.stateDir)).release(); // given up once done
  // A name that would leave a source's folder is refused before the config is touched.
  await expect(keyRemove(run.keyDeps, "../codex-auth")).rejects.toThrow("invalid key name");
  for (const source of spies.sources) expect(existsSync(folder(source, "kept"))).toBe(true);
  expect(spies.started).toEqual([]);
});

test("with no daemon, a sign-in folder that can't be deleted now (its source's folder a link): the key is removed, the intent kept, said; the next start finishes it through resume", async () => {
  const { paths, config } = household();
  const spies = spySources();
  await config.addKey("gone", { provider: "anthropic", value: "claude-signin:org-1" });
  await config.addKey("other", { provider: "openai", value: "codex-chatgpt:account-1" });
  const claudeRoot = credentialRoot(paths.configFile, spies.sources[0]!);
  const codexRoot = credentialRoot(paths.configFile, spies.sources[1]!);
  // Claude's folder a link to Codex's: Codex's folder of that name (a successor's, say) must never go through it.
  mkdirSync(join(codexRoot, "gone"), { recursive: true });
  writeFileSync(join(codexRoot, "gone", "auth.json"), "codex");
  symlinkSync(codexRoot, claudeRoot);
  const run = deps(paths, config, spies.sources);
  expect(await keyRemove(run.keyDeps, "gone")).toBe("pending");
  expect(run.said.join("\n")).toContain("the next start of Household tries it again");
  expect((await config.load()).keys.map(({ name }) => name)).toEqual(["other"]);
  expect(readFileSync(join(codexRoot, "gone", "auth.json"), "utf8")).toBe("codex");
  const records = new SqliteStore(paths.database);
  expect(records.keysWithPrefix("claude-signin.delete.v1.")).toEqual(["claude-signin.delete.v1.gone"]);
  // Fixed by hand (a plain folder again, with the left sign-in in it), the next start's resume finishes it.
  renameSync(claudeRoot, `${claudeRoot}.link`);
  mkdirSync(join(claudeRoot, "gone"), { recursive: true });
  writeFileSync(join(claudeRoot, "gone", "credentials.json"), "{}");
  const deletions = new KeyDeletions({ records, sources: () => storeDeletionSources(knownSigninStores(), paths.configFile), keys: () => config.conclusiveKeys(), log: { info: () => {}, warn: () => {} }, retryMs: { base: 10, max: 20 } });
  deletions.resume();
  await deletions.settled(Date.now() + 5000);
  expect([existsSync(join(claudeRoot, "gone")), records.keysWithPrefix("claude-signin.delete.v1.")]).toEqual([false, []]);
  expect(readFileSync(join(codexRoot, "gone", "auth.json"), "utf8")).toBe("codex");
  records.close();
});

test("with no daemon and no records yet, a sign-in key's removal is refused (its intent can't be recorded), nothing changed; a pasted key goes as before", async () => {
  const { paths, config } = household({ records: false });
  await config.addKey("signed", { provider: "anthropic", value: "claude-signin:org-1" });
  await config.addKey("pasted", { provider: "anthropic", value: "sk-ant-api03-pasted-key-of-the-test" });
  const run = deps(paths, config, spySources().sources);
  await expect(keyRemove(run.keyDeps, "signed")).rejects.toThrow("can't be used here (there are none yet)");
  expect(await keyRemove(run.keyDeps, "pasted")).toBe("here");
  expect((await config.load()).keys.map(({ name }) => name)).toEqual(["signed"]);
  expect(existsSync(paths.database)).toBe(false); // never made here
});

test("with no daemon, a sign-in of either kind starts Household in the background first and goes through it: no source starts in the CLI", async () => {
  const { paths, config } = household();
  const spies = spySources();
  let ensured = 0;
  let daemon: Awaited<ReturnType<typeof fakeDaemon>> | undefined;
  // As `ensureDaemon` does: a Household brought up (here, the fake one), then the sign-in asks it.
  const ensure = async () => { ensured++; daemon ??= await fakeDaemon(paths, config, { deviceDoneAt: 2 }); };
  const code = deps(paths, config, spies.sources, ["code-from-page"], ensure);
  await keySignin(code.keyDeps, "claude-signin", "fresh", { pollMs: 20 });
  expect(code.said).toContain("✓ key 'fresh' signed in to Claude: me@example.com · Home · max");
  expect(ensured).toBe(1);
  await daemon!.stop();
  daemon = undefined;
  const device = deps(paths, config, spies.sources, [], ensure);
  await keySignin(device.keyDeps, "codex-chatgpt", "fresh", { note: "family", pollMs: 10 });
  expect(device.said).toContain("Open https://auth.example/device on any device, sign in, and enter the code WXYZ-12345.");
  expect(ensured).toBe(2);
  expect(daemon!.said()).toContain("POST /api/sources/codex-chatgpt/signin");
  await daemon!.stop();
  // What it asks is checked first, against the declarations: a typo or a wrong option starts no Household.
  const refused = deps(paths, config, spies.sources, [], ensure);
  await expect(keySignin(refused.keyDeps, "nope", "fresh")).rejects.toThrow("no sign-in 'nope' in this Household: claude-signin, codex-chatgpt");
  await expect(keySignin(refused.keyDeps, "codex-chatgpt", "fresh", { link: true })).rejects.toThrow("leave out --link and --code");
  await expect(keySignin(refused.keyDeps, "claude-signin", "fresh", { note: "x" })).rejects.toThrow("leave out --note");
  expect(ensured).toBe(2);
  // A Household that does not come up: said in ensureDaemon's words, with what to do.
  const late = deps(paths, config, spies.sources, [], () => ensureDaemon({ up: async () => undefined, start: () => {}, log: "/state/daemon.log", say: () => {}, timeoutMs: 30, wait: () => Bun.sleep(5), again: "run this again" }));
  await expect(keySignin(late.keyDeps, "codex-chatgpt", "fresh")).rejects.toThrow("Household did not answer within 0 s of starting in the background: it may still be starting: check `house status`, or see its log: /state/daemon.log; then run this again");
  expect(spies.started).toEqual([]);
});

test("a Household still starting is waited for until it runs, never started again: the sign-in then goes through; one that never runs is said in ensureDaemon's words", async () => {
  const { paths, config } = household();
  const spies = spySources();
  await config.addKey("fresh", { provider: "openai", value: "codex-chatgpt:old-account" });
  const daemon = await fakeDaemon(paths, config, { startingFor: 3, deviceDoneAt: 1 });
  let started = 0;
  const said: string[] = [];
  const ensure = () => ensureDaemon({ up: () => daemonState(paths.socket), start: () => { started++; }, log: "/state/daemon.log", say: (text) => void said.push(text), timeoutMs: 10_000, wait: () => Bun.sleep(5), again: "run this again" });
  const run = deps(paths, config, spies.sources, [], ensure);
  await keySignin(run.keyDeps, "codex-chatgpt", "fresh", { pollMs: 5 });
  expect([started, said]).toEqual([0, ["Household is starting: waiting for it…"]]);
  expect(run.said).toContain("✓ key 'fresh' signed in to ChatGPT");
  // The key exists: the new sign-in is said to replace its sign-in.
  expect(run.said).toContain("A new sign-in replaces the one key 'fresh' has.");
  expect(daemon.calls.filter(({ method }) => method === "POST").map(({ path }) => path)).toEqual(["/api/sources/codex-chatgpt/signin"]);
  await daemon.stop();
  // One that answers but never runs: the bounded wait, then its words; nothing started.
  await fakeDaemon(paths, config, { startingFor: Infinity });
  const stuck = deps(paths, config, spies.sources, [], () => ensureDaemon({ up: () => daemonState(paths.socket), start: () => { started++; }, log: "/state/daemon.log", say: () => {}, startingMs: 50, wait: () => Bun.sleep(5), again: "run this again" }));
  await expect(keySignin(stuck.keyDeps, "codex-chatgpt", "fresh")).rejects.toThrow("Household did not finish starting within 0 s: it may still be starting: check `house status`, or see its log: /state/daemon.log; then run this again");
  expect(started).toBe(0);
  expect(spies.started).toEqual([]);
});

test("with no daemon running, --code is refused before Household is started: no sign-in can be waiting for it", async () => {
  const { paths, config } = household();
  const spies = spySources();
  let ensured = 0;
  const run = deps(paths, config, spies.sources, [], async () => { ensured++; });
  await expect(keySignin(run.keyDeps, "claude-signin", "fresh", { code: "a-code" })).rejects.toThrow("no sign-in waits for a code: start one with house key signin claude-signin fresh --link");
  expect([ensured, spies.started]).toEqual([0, []]);
});

/** `house …` in a child process of its own, killed whatever happens to the test. */
function house(dirs: Record<string, string>, ...args: string[]) {
  const bin = tempDir();
  const ran = join(bin, "ran");
  // Any harness binary the CLI would run notes it: nothing may.
  writeFileSync(join(bin, "codex"), `#!${process.execPath}\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(ran)}, 'ran');`, { mode: 0o700 });
  const child = Bun.spawn([process.execPath, cli, ...args], {
    env: { ...process.env, ...dirs, PATH: `${bin}:${process.env.PATH}` },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  stops.push(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  let out = "";
  const read = async (stream: ReadableStream<Uint8Array>) => { for await (const chunk of stream) out += new TextDecoder().decode(chunk); };
  const reading = Promise.all([read(child.stdout), read(child.stderr)]);
  return { child, out: () => out, ran: () => existsSync(ran), done: async () => { const code = await child.exited; await reading; return code; } };
}

test("house key signin: a code sign-in shows its link as the web does, and Ctrl-C ends it in the daemon (DELETE of that sign-in)", async () => {
  const { dirs, paths, config } = household();
  const daemon = await fakeDaemon(paths, config);
  const run = house(dirs, "key", "signin", "claude-signin", "fresh");
  await waitFor(() => run.out().includes("Paste the code Claude shows"), 15_000);
  expect(run.out()).toContain("https://claude.example/oauth?state=abc");
  run.child.kill("SIGINT");
  expect(await run.done()).toBe(130);
  expect(daemon.said()).toContain("DELETE /api/sources/claude-signin/signin/fresh?id=link-1");
  expect(run.ran()).toBe(false);
}, 30_000);

test("house key signin: a device sign-in shows its link and code as the web does, and Ctrl-C ends it in the daemon", async () => {
  const { dirs, paths, config } = household();
  const daemon = await fakeDaemon(paths, config);
  const run = house(dirs, "key", "signin", "codex-chatgpt", "fresh");
  await waitFor(() => run.out().includes("WXYZ-12345"), 15_000);
  expect(run.out()).toContain("Open https://auth.example/device on any device, sign in, and enter the code WXYZ-12345.");
  run.child.kill("SIGINT");
  expect(await run.done()).toBe(130);
  expect(daemon.started).toHaveLength(1);
  expect(daemon.said()).toContain(`DELETE /api/sources/codex-chatgpt/signin/fresh?id=${daemon.started[0]}`);
  expect(run.ran()).toBe(false);
}, 30_000);

test("the old commands are aliases: house key claude --link and --code, and house key codex, use the routes by source id", async () => {
  const { dirs, paths, config } = household();
  const daemon = await fakeDaemon(paths, config, { deviceDoneAt: 1 });
  const link = house(dirs, "key", "claude", "fresh", "--link");
  expect(await link.done()).toBe(0);
  expect(link.out()).toContain("https://claude.example/oauth?state=abc");
  const code = house(dirs, "key", "claude", "fresh", "--code", "code-by-key");
  expect(await code.done()).toBe(0);
  expect(code.out()).toContain("✓ key 'fresh' signed in to Claude: me@example.com · Home · max");
  const device = house(dirs, "key", "codex", "fresh");
  expect(await device.done()).toBe(0);
  expect(device.out()).toContain("✓ key 'fresh' signed in to ChatGPT");
  expect(daemon.said().filter((call) => !call.startsWith("GET"))).toEqual([
    "POST /api/sources/claude-signin/signin",
    "POST /api/sources/claude-signin/keys/fresh/code",
    "POST /api/sources/codex-chatgpt/signin",
  ]);
  expect(device.ran()).toBe(false);
}, 40_000);

test("house key rm with no daemon deletes that key's sign-in folder, and only it", async () => {
  const { dirs, paths, config } = household();
  await config.addKey("gone", { provider: "anthropic", value: "claude-signin:org-1" });
  await config.addKey("kept", { provider: "anthropic", value: "claude-signin:org-2" });
  const folder = (key: string) => join(credentialRoot(paths.configFile, knownCredentialSources()[0]!), key);
  for (const key of ["gone", "kept"]) { mkdirSync(folder(key), { recursive: true }); writeFileSync(join(folder(key), "credentials.json"), "{}"); }
  const run = house(dirs, "key", "rm", "gone");
  expect(await run.done()).toBe(0);
  expect(run.out()).toContain("key 'gone' removed");
  expect([existsSync(folder("gone")), existsSync(folder("kept"))]).toEqual([false, true]);
  expect(readFileSync(paths.configFile, "utf8")).not.toContain("org-1");
}, 30_000);

test("with no daemon, a name no longer in the config whose store folder holds data: that folder alone is recorded and deleted (p68-design.md §3.8); a name with no data anywhere is an unknown key", async () => {
  const { paths } = household();
  const config = new ConfigStore(paths.configFile, knownChannelKinds, reservedEnvOf(), configCheck(knownAgents()));
  await config.addKey("kept", { provider: "openai", value: "codex-chatgpt:account-1" });
  const spies = spySources();
  const folder = join(credentialRoot(paths.configFile, spies.sources[0]!), "leftover");
  mkdirSync(folder, { recursive: true });
  const run = deps(paths, config, spies.sources);
  await keyRemove(run.keyDeps, "leftover");
  expect(existsSync(folder)).toBe(false);
  expect((await config.load()).keys.map((key) => key.name)).toEqual(["kept"]);
  await expect(keyRemove(run.keyDeps, "nowhere")).rejects.toThrow("unknown key 'nowhere'");
});

test("with no daemon, records this Household would refuse to start on (a newer schema, or its own data newer than it knows) are never written: the removal is refused in the start's words, household.yaml, the folder and the records untouched", async () => {
  for (const newer of ["schema", "core"] as const) {
    const { paths, config } = household();
    const { Database } = await import("bun:sqlite");
    const db = new Database(paths.database);
    if (newer === "schema") db.run(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    else db.run("UPDATE owner_versions SET version = version + 1 WHERE owner = 'core'");
    db.close();
    await config.addKey("gone", { provider: "anthropic", value: "claude-signin:org-1" });
    const folder = join(credentialRoot(paths.configFile, knownCredentialSources()[0]!), "gone");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "credentials.json"), "{}");
    const before = readFileSync(paths.configFile, "utf8");
    const run = deps(paths, config, spySources().sources);
    await expect(keyRemove(run.keyDeps, "gone")).rejects.toThrow(newer === "schema" ? `is from a newer Household (schema ${SCHEMA_VERSION + 1}); update Household` : "is from a newer Household (Household's own data at version");
    expect([readFileSync(paths.configFile, "utf8") === before, existsSync(join(folder, "credentials.json"))]).toEqual([true, true]);
    const check = new Database(paths.database, { readonly: true });
    expect(check.query("SELECT key FROM state WHERE key LIKE '%.delete.v1.%'").all()).toEqual([]);
    check.close();
  }
});

test("with no daemon, older records (an early schema, no owner versions yet) are used as they are, never migrated here", async () => {
  const { paths, config } = household({ records: false });
  const { Database } = await import("bun:sqlite");
  const db = new Database(paths.database);
  db.run("CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.run("PRAGMA user_version = 1");
  db.close();
  await config.addKey("gone", { provider: "anthropic", value: "claude-signin:org-1" });
  const folder = join(credentialRoot(paths.configFile, knownCredentialSources()[0]!), "gone");
  mkdirSync(folder, { recursive: true });
  const run = deps(paths, config, spySources().sources);
  expect(await keyRemove(run.keyDeps, "gone")).toBe("here");
  expect(existsSync(folder)).toBe(false);
  const check = new Database(paths.database, { readonly: true });
  expect([check.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version, check.query("SELECT name FROM sqlite_master WHERE name = 'owner_versions'").all()]).toEqual([1, []]);
  check.close();
});
