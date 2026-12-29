import { expect, test } from "bun:test";
import { withClaudeCode } from "../plugins/claude-code-kit";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { knownCredentialSources, readiness, type PlacedPet } from "../../src/app/agents";
import { configKeys, credentialRoot, forgetSignin, keepersOf, signinFlows, signinInfo, startCredentialSources } from "../../src/app/credential-sources";
import { readKeyFile, readKeyFileSync, removeKeyFolder, writeKeyFile } from "../../src/infra/key-folders";
import { keySecret } from "../../src/app/gateway";
import { CLAUDE as claudeSignin } from "../plugins/claude-signin-kit";
import { codexSubscription, startCodexSubscriptions } from "../../src/agent-adapters/codex-app-server/credential-source";
import { CodexRenewals } from "../../src/agent-adapters/codex-app-server/renewals";
import { storeText } from "../agent-adapters/codex-store-fixture";
import { knownChannelKinds } from "../../src/app/kinds";
import { ConfigStore } from "../../src/infra/config-store";
import type { AgentAdapter, KeyUse } from "../../src/core/agent";
import { namesSource, type CredentialSource, type CredentialKeys, type LiveCredentialSource } from "../../src/core/credential-source";
import type { AgentKey } from "../../src/core/keys";
import { fakeSourceUse, tempDir } from "../helpers";
import { signinValues, stageSignins } from "./signin-values";

/** The registered source whose sign-in `key` names, as the daemon and the backup tell it (`namesSource`). */
const credentialSourceOf = (sources: readonly CredentialSource[], key: Pick<AgentKey, "provider" | "value">) => sources.find((source) => namesSource(source, key));

const noKeys: CredentialKeys = { find: async () => undefined, add: async () => {}, update: async () => {} };

test("the registry lists every source this build knows, whatever harnesses run; each one's marker is the one its harness's use names (p6-design.md A.2.5)", () => {
  const agents = withClaudeCode();
  const sources = knownCredentialSources();
  // Claude's from its shipped facts (P6.8: its plugin keeps its keys), Codex's built-in.
  expect(sources.map((source) => source.id)).toEqual([claudeSignin.id, codexSubscription.id]);
  expect(sources[1]).toBe(codexSubscription);
  // Each one's marker is the one its harness's use names (Claude's built from the same facts each time: the same rule).
  for (const source of sources) {
    const marker = agents.get(source.harness)?.accepts?.find((use) => use.source === source.id)?.marker;
    expect([marker?.prefix, marker?.label]).toEqual([source.marker.prefix, source.marker.label]);
    for (const value of [`${source.marker.prefix}acct-1`, `${source.marker.prefix}`, "sk-x"]) expect(marker?.account(value)).toBe(source.marker.account(value));
  }
  // The harness its sign-ins reach is a literal of core's (no import of its adapter's).
  expect(sources.map((source) => source.harness)).toEqual(["claude-code-tmux", "codex-app-server"]);
});

test("a key's source is the one whose marker its value is, of its provider; a credential, or a sign-in none registered keeps, has none", () => {
  const sources = knownCredentialSources();
  expect(credentialSourceOf(sources, { provider: "anthropic", value: "claude-signin:org-1" })?.id).toBe(claudeSignin.id);
  expect(credentialSourceOf(sources, { provider: "openai", value: "codex-chatgpt:account-1" })).toBe(codexSubscription);
  // Pasted credentials: no source.
  expect(credentialSourceOf(sources, { provider: "anthropic", value: "sk-ant-oat01-fixture" })).toBeUndefined();
  expect(credentialSourceOf(sources, { provider: "openai", value: "sk-fixture" })).toBeUndefined();
  // A marker under another provider is nobody's.
  expect(credentialSourceOf(sources, { provider: "openai", value: "claude-signin:org-1" })).toBeUndefined();
  // A sign-in of a source not registered: none.
  expect(credentialSourceOf([claudeSignin], { provider: "openai", value: "codex-chatgpt:account-1" })).toBeUndefined();
});

test("started sources are found by what they declare: their keepers and sign-ins by source id, their folders beside the config; a stored source (Claude's) is never started", () => {
  const config = join(tempDir(), "config", "household.yaml");
  const roots: string[] = [];
  const started = startCredentialSources(knownCredentialSources(), config, () => ({ keys: noKeys })).map((each) => {
    roots.push(each.source.folder);
    return each;
  });
  expect([...keepersOf(started).keys()]).toEqual([codexSubscription.id]);
  // Each flow under its source, of the kind it declares without being started (`connect`).
  expect(signinFlows(started).map(({ source, mint }) => [source.id, mint.kind])).toEqual([[codexSubscription.id, "device"]]);
  for (const { source, mint } of signinFlows(started)) expect(mint.kind).toBe(source.connect!);
  expect(roots).toEqual(["codex-auth"]);
  // Neither holds a sign-in it was never given.
  expect(signinInfo(started, { name: "nobody", provider: "anthropic", value: "claude-signin:org-1" })).toBeUndefined();
  expect(signinFlows([])).toEqual([]);
});

test("a removed key's sign-in is forgotten by every started source: its folder goes with it, another key's stays", async () => {
  const config = join(tempDir(), "config", "household.yaml");
  const started = startCredentialSources(knownCredentialSources(), config, () => ({ keys: noKeys }));
  const folder = (source: CredentialSource, key: string) => join(credentialRoot(config, source), key);
  for (const { source } of started) for (const key of ["gone", "kept"]) {
    mkdirSync(folder(source, key), { recursive: true, mode: 0o700 });
    writeFileSync(join(folder(source, key), "login.json"), "{}", { mode: 0o600 });
  }
  await forgetSignin(started, "gone");
  for (const { source } of started) expect([source.id, existsSync(folder(source, "gone")), existsSync(folder(source, "kept"))]).toEqual([source.id, false, true]);
  // A name that is no key's is never a path: each source refuses it on its own (Claude's folder beside it untouched).
  mkdirSync(folder(claudeSignin, "kept"), { recursive: true, mode: 0o700 });
  for (const { live } of started) {
    await expect(live.forget!(`../${claudeSignin.folder}`)).rejects.toThrow();
    expect(existsSync(folder(claudeSignin, "kept"))).toBe(true);
  }
});

test("core's checked removal of a key's folder in each source's declared folder, no source started: only that key's, a link goes as a link, a name is never a path", async () => {
  const dir = tempDir();
  const config = join(dir, "config", "household.yaml");
  const sources = knownCredentialSources();
  const started: string[] = [];
  // Spies: removal reads the declarations alone, it never starts a source.
  const spies = sources.map((source) => ({ ...source, start: () => { started.push(source.id); throw new Error("started"); } }));
  const folder = (source: CredentialSource, key: string) => join(credentialRoot(config, source), key);
  const outside = join(dir, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep.json"), "{}");
  for (const source of sources) for (const key of ["gone", "kept", "gone-too"]) {
    mkdirSync(folder(source, key), { recursive: true, mode: 0o700 });
    writeFileSync(join(folder(source, key), "auth.json"), "{}", { mode: 0o600 });
  }
  // A link inside the key's folder goes as a link: what it points to stays.
  symlinkSync(outside, join(folder(claudeSignin, "gone"), "elsewhere"));
  for (const source of spies) await removeKeyFolder(credentialRoot(config, source), "gone");
  for (const source of sources) expect([source.id, existsSync(folder(source, "gone")), existsSync(folder(source, "kept")), existsSync(folder(source, "gone-too"))]).toEqual([source.id, false, true, true]);
  expect(existsSync(join(outside, "keep.json"))).toBe(true);
  // A link in the key's place goes, never what it points to.
  symlinkSync(outside, folder(codexSubscription, "linked"));
  for (const source of spies) await removeKeyFolder(credentialRoot(config, source), "linked");
  expect([lstatSync(folder(codexSubscription, "linked"), { throwIfNoEntry: false }), existsSync(join(outside, "keep.json"))]).toEqual([undefined, true]);
  // Names that would leave the key's folder are refused before anything is deleted.
  for (const name of ["..", "../codex-auth", "kept/../..", "/etc", "", "Kept", "a".repeat(40)]) {
    for (const source of spies) await expect(removeKeyFolder(credentialRoot(config, source), name)).rejects.toThrow("invalid key name");
  }
  for (const source of sources) expect(existsSync(folder(source, "kept"))).toBe(true);
  // Nothing there: nothing to do (a pasted key's removal); a source folder that is a link is refused, not followed.
  for (const source of spies) expect(await removeKeyFolder(credentialRoot(join(dir, "fresh", "household.yaml"), source), "gone")).toBe("absent");
  const linkedRoot = join(dir, "linked-root", "household.yaml");
  mkdirSync(join(dir, "linked-root"));
  symlinkSync(outside, join(dir, "linked-root", claudeSignin.folder));
  mkdirSync(join(outside, "gone"));
  await expect(removeKeyFolder(credentialRoot(linkedRoot, claudeSignin), "gone")).rejects.toThrow("not a plain folder");
  expect(existsSync(join(outside, "gone"))).toBe(true);
  expect(started).toEqual([]);
});

test("the backup declarations: the Claude sign-ins excluded on purpose, the ChatGPT stores carried per key at the same paths", () => {
  expect(claudeSignin.backup.kind).toBe("excluded");
  expect(codexSubscription.backup).toMatchObject({ kind: "files", label: "Codex subscription", version: 1, paths: ["{key}/auth.json"], legacy: true });
  expect(codexSubscription.folder).toBe("codex-auth");
});

test("configKeys reads and saves the config's keys", async () => {
  const calls: string[] = [];
  const keys = configKeys({
    load: async () => ({ daemon: {}, houses: [], keys: [{ name: "a", provider: "openai", value: "v" }] }),
    addKey: async (name) => { calls.push(`add ${name}`); return { daemon: {}, houses: [], keys: [] }; },
    updateKey: async (name) => { calls.push(`update ${name}`); return { daemon: {}, houses: [], keys: [] }; },
  });
  expect(await keys.find("a")).toMatchObject({ name: "a" });
  expect(await keys.find("b")).toBeUndefined();
  await keys.add("b", { provider: "openai", value: "v", note: "n" });
  await keys.update("a", { provider: "openai", value: "v", note: "n" });
  expect(calls).toEqual(["add b", "update a"]);
});

// Harnesses of no vendor, each with a sign-in marker; only one has a source registered.
const base = withClaudeCode().get(claudeSignin.harness)!;
const account = (prefix: string) => (value: string) => value.startsWith(prefix) ? value.slice(prefix.length) || undefined : undefined;
const kept: AgentAdapter = { ...base, name: "kept", accepts: [fakeSourceUse("kept", { prefix: "kept-signin:", account: account("kept-signin:"), label: "Kept sign-in" }, "refuse")] };
const orphanRefuse: AgentAdapter = { ...base, name: "orphan-refuse", accepts: [fakeSourceUse("orphan-refuse", { prefix: "orphan-r:", account: account("orphan-r:"), label: "Orphan subscription" }, "refuse")] };
const orphanEmpty: AgentAdapter = { ...base, name: "orphan-empty", accepts: [fakeSourceUse("orphan-empty", { prefix: "orphan-e:", account: account("orphan-e:"), label: "Orphan sign-in" }, "empty")] };
const use: KeyUse = { kind: "sign-in", env: {}, wire: [{ target: { host: "api.example.com", port: 443 }, header: "authorization", prefix: "Bearer " }] };
const placed = (agent: AgentAdapter, key: string): PlacedPet => ({ house: "work", pet: key, agent, key, keyUse: use, model: "opus" });
const keys = [
  { name: "kept", provider: "anthropic" as const, value: "kept-signin:acct-1" },
  { name: "orphan-r", provider: "anthropic" as const, value: "orphan-r:acct-2" },
  { name: "orphan-e", provider: "anthropic" as const, value: "orphan-e:acct-3" },
];
const keptSource: CredentialSource = {
  id: "kept", harness: kept.name, marker: kept.accepts![0]!.marker, provider: "anthropic", service: "Kept", folder: "kept-auth",
  backup: { kind: "excluded", label: "Kept sign-in", why: "test" },
  start: (): LiveCredentialSource => ({
    refresh: async (options) => { for (const { name } of options.keys) await options.onToken(name, "kept-token"); return { stop() {} }; },
    info: () => undefined,
  }),
};

test("a sign-in key no registered source keeps fails closed: no token, no credential on its hosts, its bot unready or refused there", async () => {
  const dir = tempDir();
  expect(credentialSourceOf([keptSource], keys[1]!)).toBeUndefined();
  expect(credentialSourceOf([keptSource], keys[2]!)).toBeUndefined();
  const started = startCredentialSources([keptSource], join(dir, "config", "household.yaml"), () => ({ keys: noKeys }));
  const manager = signinValues(join(dir, "secrets"), keepersOf(started));
  const pets = [placed(kept, "kept"), placed(orphanRefuse, "orphan-r"), placed(orphanEmpty, "orphan-e")];
  const staged = await stageSignins(manager, pets, keys);
  // Only the registered source's key has a token.
  expect([...staged.tokens]).toEqual([["kept", "kept-token"]]);
  // A bot whose harness never runs without a token is held back; the others place.
  const { ready, unready } = readiness(pets, keys, staged.tokens);
  expect(ready.map(({ pet }) => pet)).toEqual(["kept", "orphan-e"]);
  expect(unready.map(({ pet, state }) => [pet, state.reason])).toEqual([["orphan-r", "key 'orphan-r': Orphan subscription is not signed in (no token)"]]);
  // The gateway: the kept key's token; an empty value for the one placed without (the provider refuses it); never the marker.
  const credentials = staged.credentials(pets);
  expect(credentials.secrets).toEqual({ [keySecret("kept")]: "kept-token", [keySecret("orphan-e")]: "" });
  expect(credentials.pets.find(({ pet }) => pet === "orphan-r")?.credentials).toEqual([]);
  expect(JSON.stringify(credentials)).not.toContain("orphan-r:acct-2");
  staged.commit();
  // What the gateway reads: the kept key's token, the orphans' empty (no key for their hosts), never a marker.
  const secret = (name: string) => readFileSync(join(dir, "secrets", keySecret(name)), "utf8");
  expect(secret("kept")).toBe("kept-token");
  expect(secret("orphan-r")).toBe("");
  expect(secret("orphan-e")).toBe("");
  expect(manager.tokens()).toEqual(["kept-token"]);
  manager.stop();
});

test("each built-in source (Codex's) deletes a removed key's sign-in under its own lock for the key, and holds its renewals while asked", async () => {
  const config = join(tempDir(), "config", "household.yaml");
  const started = startCredentialSources(knownCredentialSources(), config, () => ({ keys: noKeys }));
  const folder = (source: CredentialSource, key: string) => join(credentialRoot(config, source), key);
  for (const { source, live } of started) {
    mkdirSync(folder(source, "k"), { recursive: true, mode: 0o700 });
    writeFileSync(join(folder(source, "k"), "login.json"), "{}", { mode: 0o600 });
    await live.forget!("k");
    expect(existsSync(folder(source, "k"))).toBe(false);
    // Each holds its key's renewals while asked to, and lets go.
    const hold = live.hold!("k");
    hold.abort();
    hold.release();
  }
});

test("a ChatGPT store is deleted only once a renewal's locked step is over, and a held store is never renewed", async () => {
  const root = join(tempDir(), "codex-auth");
  const now = Date.now();
  mkdirSync(join(root, "k"), { recursive: true });
  writeFileSync(join(root, "k", "auth.json"), storeText({ expiresAt: now + 3_600_000 }));
  const answer = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let exchanges = 0;
  const deps = { root, keys: noKeys, readKeyFile: (key: string, file: string, max: number) => readKeyFile(root, key, file, max), writeKeyFile: (key: string, file: string, text: string) => writeKeyFile(root, key, file, text), removeKey: async (key: string) => { await removeKeyFolder(root, key); } };
  const renewals = new CodexRenewals({
    readStore: (name) => readKeyFile(root, name, "auth.json", 65_536), writeStore: (name, text) => writeKeyFile(root, name, "auth.json", text),
    launch: async () => ({ exec: async () => ({ ok: true, output: "" }), close: async () => {} }),
    exchange: async (_vm, _input) => { exchanges++; entered.resolve(); await answer.promise; return { dispatched: true, uncertain: false }; },
  });
  const live = startCodexSubscriptions(deps, renewals);
  renewals.watch("k", { accountId: "account-1", renewing() {}, landed() {} }); renewals.request("k", "account-1");
  await entered.promise;
  // The exchange holds the store: the deletion waits for it.
  let deleted = false;
  const forgetting = live.forget!("k").then(() => { deleted = true; });
  await Bun.sleep(30);
  expect([deleted, existsSync(join(root, "k"))]).toEqual([false, true]);
  answer.resolve();
  await forgetting;
  expect([deleted, existsSync(join(root, "k"))]).toEqual([true, false]);
  // A due store a removal holds: nothing of it is looked at or renewed.
  mkdirSync(join(root, "due"), { recursive: true });
  writeFileSync(join(root, "due", "auth.json"), storeText({ expiresAt: now + 3_600_000 }));
  const hold = live.hold!("due");
  const published: (string | undefined)[] = [];
  const keeper = await live.refresh({ keys: [{ name: "due", provider: "openai", value: "codex-chatgpt:account-1" }], onToken(_name, token) { published.push(token); } });
  await Bun.sleep(30);
  await renewals.idle();
  keeper.stop();
  hold.release();
  expect([exchanges, published]).toEqual([1, []]);
});

test("a source's update of its key is asked again under the config's lock: another kind of key there now is never replaced", async () => {
  const config = new ConfigStore(join(tempDir(), "household.yaml"), knownChannelKinds, []);
  await config.addKey("k", { provider: "anthropic", value: "sk-ant-api03-pasted-key-of-the-test" });
  const keys = configKeys(config);
  await expect(keys.update("k", { provider: "anthropic", value: "claude-signin:org-1", note: "Claude sign-in" }, (current) => namesSource(claudeSignin, current))).rejects.toThrow("became another kind of key");
  expect((await config.load()).keys[0]!.value).toBe("sk-ant-api03-pasted-key-of-the-test");
  // Its own kind: replaced.
  await keys.update("k", { provider: "anthropic", value: "sk-ant-api03-another-pasted-key-test", note: "pasted" }, () => true);
  expect((await config.load()).keys[0]!.value).toBe("sk-ant-api03-another-pasted-key-test");
});

test("H2: a built-in source's forget deletes through core's checked removal, under its own lock: a source folder that is a link to the other's is refused, and the other source's sign-in of that name survives; both directions", async () => {
  // Codex's the built-in one now; Claude's folder the other (its store is core's: P6.8).
  for (const [linked, other] of [[codexSubscription, claudeSignin]] as const) {
    const dir = tempDir();
    const config = join(dir, "household.yaml");
    const otherRoot = join(dir, other.folder);
    mkdirSync(join(otherRoot, "k"), { recursive: true });
    writeFileSync(join(otherRoot, "k", "successor.json"), "the other source's sign-in");
    symlinkSync(otherRoot, join(dir, linked.folder));
    const started = startCredentialSources(knownCredentialSources(), config, () => ({ keys: noKeys }));
    const live = started.find(({ source }) => source.id === linked.id)!.live;
    await expect(live.forget!("k")).rejects.toThrow("not a plain folder");
    expect(readFileSync(join(otherRoot, "k", "successor.json"), "utf8")).toBe("the other source's sign-in");
    for (const each of started) await each.live.stop?.();
  }
});

test("a built-in source's forget refuses a key folder named in another case (never taken as gone), and says removed or absent otherwise", async () => {
  const dir = tempDir();
  const config = join(dir, "household.yaml");
  const root = join(dir, codexSubscription.folder);
  mkdirSync(join(root, "K"), { recursive: true });
  writeFileSync(join(root, "K", "credentials.json"), "{}");
  const insensitive = existsSync(join(root, "k"));
  const started = startCredentialSources([codexSubscription], config, () => ({ keys: noKeys }));
  if (insensitive) await expect(started[0]!.live.forget!("k")).rejects.toThrow("named in another case");
  else await started[0]!.live.forget!("k");
  expect(existsSync(join(root, "K", "credentials.json"))).toBe(true);
  expect(await removeKeyFolder(root, "absent")).toBe("absent");
  mkdirSync(join(root, "here"));
  expect(await removeKeyFolder(root, "here")).toBe("removed");
  for (const each of started) await each.live.stop?.();
});

test("review M5: a ChatGPT sign-in's details are read by core's checked rules and shown only for the account its key names", async () => {
  const root = join(tempDir(), "codex-auth");
  mkdirSync(join(root, "k"), { recursive: true });
  writeFileSync(join(root, "k", "auth.json"), storeText({ expiresAt: Date.now() + 3_600_000 }));
  const live = startCodexSubscriptions({ root, keys: noKeys, readKeyFileSync: (key, file, max) => readKeyFileSync(root, key, file, max) });
  expect(live.info("k", "codex-chatgpt:account-1")).toMatchObject({ email: "owner@example.invalid", subscriptionType: "plus" });
  // A stale marker (another account's key of that name): nothing of this store's account is shown.
  expect(live.info("k", "codex-chatgpt:account-2")).toBeUndefined();
  // Too large, or not a plain file: nothing, and no throw.
  writeFileSync(join(root, "k", "auth.json"), "x".repeat(70_000));
  expect(live.info("k", "codex-chatgpt:account-1")).toBeUndefined();
});

test("round 3 (GPT's repro): the key list asks the source the key's marker names, for that account only: a Claude store under a ChatGPT key's name is not shown", async () => {
  const configFile = join(tempDir(), "household.yaml");
  const started = startCredentialSources(knownCredentialSources(), configFile, () => ({ keys: noKeys }));
  const now = Date.now();
  // A Claude store of that name (v0.26's pair): no started source reads it (its plugin and core do).
  mkdirSync(join(credentialRoot(configFile, claudeSignin), "k"), { recursive: true });
  writeFileSync(join(credentialRoot(configFile, claudeSignin), "k", "account.json"), JSON.stringify({ orgId: "org-1", email: "claude@example.invalid" }));
  const codexRoot = credentialRoot(configFile, codexSubscription);
  mkdirSync(join(codexRoot, "k"), { recursive: true });
  writeFileSync(join(codexRoot, "k", "auth.json"), storeText({ expiresAt: now + 3_600_000 }));
  expect(signinInfo(started, { name: "k", provider: "openai", value: "codex-chatgpt:account-1" })).toMatchObject({ email: "owner@example.invalid" });
  expect(signinInfo(started, { name: "k", provider: "anthropic", value: "claude-signin:org-1" })).toBeUndefined();
});
