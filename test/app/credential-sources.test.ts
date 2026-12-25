import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { knownAgents, knownCredentialSources, readiness, type PlacedPet } from "../../src/app/agents";
import { codeSignin, configKeys, credentialRoot, deviceSignin, forgetSignin, keepersOf, signinInfo, startCredentialSources } from "../../src/app/credential-sources";
import { keySecret } from "../../src/app/gateway";
import { SubscriptionKeys } from "../../src/app/subscription-keys";
import { claudeSignin } from "../../src/agent-adapters/claude-code-tmux/credential-source";
import { codexSubscription } from "../../src/agent-adapters/codex-app-server/credential-source";
import type { AgentAdapter, KeyUse } from "../../src/core/agent";
import { namesSource, type CredentialSource, type CredentialKeys, type LiveCredentialSource } from "../../src/core/credential-source";
import type { AgentKey } from "../../src/core/keys";
import { fakeSourceUse, tempDir } from "../helpers";

/** The registered source whose sign-in `key` names, as the daemon and the backup tell it (`namesSource`). */
const credentialSourceOf = (sources: readonly CredentialSource[], key: Pick<AgentKey, "provider" | "value">) => sources.find((source) => namesSource(source, key));

const noKeys: CredentialKeys = { find: async () => undefined, add: async () => {}, update: async () => {} };

test("the registry registers each sign-in harness's own source, and only for the harnesses it is given", () => {
  const agents = knownAgents();
  const sources = knownCredentialSources(agents);
  expect(sources).toEqual([claudeSignin, codexSubscription]);
  // Each one's marker is the one its harness's use of it names.
  for (const source of sources) expect(agents.get(source.harness)?.accepts?.find((use) => use.source === source.id)?.marker).toBe(source.marker);
  // A harness this Household does not run has no source here.
  expect(knownCredentialSources(new Map([[claudeSignin.harness, agents.get(claudeSignin.harness)!]]))).toEqual([claudeSignin]);
  expect(knownCredentialSources(new Map())).toEqual([]);
});

test("a key's source is the one whose marker its value is, of its provider; a credential, or a sign-in none registered keeps, has none", () => {
  const sources = knownCredentialSources();
  expect(credentialSourceOf(sources, { provider: "anthropic", value: "claude-signin:org-1" })).toBe(claudeSignin);
  expect(credentialSourceOf(sources, { provider: "openai", value: "codex-chatgpt:account-1" })).toBe(codexSubscription);
  // Pasted credentials: no source.
  expect(credentialSourceOf(sources, { provider: "anthropic", value: "sk-ant-oat01-fixture" })).toBeUndefined();
  expect(credentialSourceOf(sources, { provider: "openai", value: "sk-fixture" })).toBeUndefined();
  // A marker under another provider is nobody's.
  expect(credentialSourceOf(sources, { provider: "openai", value: "claude-signin:org-1" })).toBeUndefined();
  // A sign-in of a harness with no source registered: none.
  const claudeOnly = knownCredentialSources(new Map([[claudeSignin.harness, knownAgents().get(claudeSignin.harness)!]]));
  expect(credentialSourceOf(claudeOnly, { provider: "openai", value: "codex-chatgpt:account-1" })).toBeUndefined();
});

test("started sources are found by what they declare: their keepers by harness, their sign-ins by kind, their folders beside the config", () => {
  const config = join(tempDir(), "config", "household.yaml");
  const roots: string[] = [];
  const started = startCredentialSources(knownCredentialSources(), config, () => ({ keys: noKeys })).map((each) => {
    roots.push(each.source.folder);
    return each;
  });
  expect([...keepersOf(started).keys()]).toEqual([claudeSignin.harness, codexSubscription.harness]);
  expect(codeSignin(started)?.source).toBe(claudeSignin);
  expect(deviceSignin(started)?.source).toBe(codexSubscription);
  expect(roots).toEqual(["claude-auth", "codex-auth"]);
  // Neither holds a sign-in it was never given.
  expect(signinInfo(started, "nobody")).toBeUndefined();
  expect(codeSignin([])).toBeUndefined();
  expect(deviceSignin([])).toBeUndefined();
});

test("a removed key's sign-in is forgotten by every source: its folder goes with it, another key's stays", async () => {
  const config = join(tempDir(), "config", "household.yaml");
  const started = startCredentialSources(knownCredentialSources(), config, () => ({ keys: noKeys }));
  const folder = (source: CredentialSource, key: string) => join(credentialRoot(config, source), key);
  for (const { source } of started) for (const key of ["gone", "kept"]) {
    mkdirSync(folder(source, key), { recursive: true, mode: 0o700 });
    writeFileSync(join(folder(source, key), "login.json"), "{}", { mode: 0o600 });
  }
  await forgetSignin(started, "gone");
  for (const { source } of started) expect([source.id, existsSync(folder(source, "gone")), existsSync(folder(source, "kept"))]).toEqual([source.id, false, true]);
  // A name that is no key's is never a path: each source refuses it on its own.
  for (const { source, live } of started) {
    const other = started.find((each) => each.source !== source)!.source;
    await expect(live.forget!(`../${other.folder}`)).rejects.toThrow();
    expect(existsSync(folder(other, "kept"))).toBe(true);
  }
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
const base = knownAgents().get(claudeSignin.harness)!;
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
  const manager = new SubscriptionKeys(join(dir, "secrets"), () => {}, keepersOf(started));
  const pets = [placed(kept, "kept"), placed(orphanRefuse, "orphan-r"), placed(orphanEmpty, "orphan-e")];
  const staged = await manager.prepare(pets, keys);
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
