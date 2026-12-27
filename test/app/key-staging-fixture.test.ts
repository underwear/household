import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { placePets, readiness, type HarnessMap, type PlacedPet } from "../../src/app/agents";
import { keeperSources } from "../../src/app/credential-sources";
import { SourceValues, type SourceProvider } from "../../src/app/source-values";
import type { AgentAdapter, SourceUse } from "../../src/core/agent";
import type { KeeperOptions } from "../../src/core/credential-source";
import type { Household, House } from "../../src/core/household";
import type { AgentKey } from "../../src/core/keys";
import type { SourceOut, SourceRef } from "../../src/core/plugin";
import { keySecret } from "../../src/app/gateway";
import { tempDir } from "../helpers";
import { claudeCodeTmux, withClaudeCode } from "../plugins/claude-code-kit";

/*
 * The sign-ins' keys stage byte for byte as they did before `SourceValues` absorbed `SubscriptionKeys` (p6-design.md
 * §10, P6.2: "no visible change"): through a run of reloads and publications (a token, a refresh, a withdrawal, a
 * keeper that finds none, a cancelled reload, an ended sign-in, a renewal under way), what readiness decides, the
 * gateway's rules and values the apply takes (`credentials`), the files the staging writes, its log lines and the
 * changes it tells equal the fixture, written from main before the move, when `SubscriptionKeys` kept them (with
 * keepers by harness, as main had them). Nothing real: fake keepers, a temporary folder.
 */

const FIXTURE = join(import.meta.dir, "..", "fixtures", "key-staging.json");

const wire = [{ target: { host: "api.example.com", port: 443 }, header: "authorization" as const, prefix: "Bearer " }];
const account = (prefix: string) => (value: string) => (value.startsWith(prefix) && value.length > prefix.length ? value.slice(prefix.length) : undefined);
const use = (source: string, prefix: string, withoutToken: SourceUse["withoutToken"]): SourceUse =>
  ({ source, marker: { prefix, account: account(prefix), label: `${source} sign-in` }, kind: "sign-in", env: () => ({}), wire, withoutToken });
const fake = (name: string, prefix: string, withoutToken: SourceUse["withoutToken"]): AgentAdapter => ({ ...claudeCodeTmux, name, accepts: [use(name, prefix, withoutToken)] });

/** The harnesses: Claude Code and Codex as composed from their plugins, and four of no vendor (two whose source keeps no keys). */
const AGENTS: HarnessMap = new Map([...withClaudeCode(), ...[fake("waits", "wait-signin:", "empty"), fake("refuses", "refuse-signin:", "refuse"), fake("orphan", "orphan-signin:", "empty"), fake("orphanr", "orphanr-signin:", "refuse")].map((agent) => [agent.name, agent] as const)]);

const KEYS: AgentKey[] = [
  { name: "claude", provider: "anthropic", value: "claude-signin:org-fixture" },
  { name: "chatgpt", provider: "openai", value: "codex-chatgpt:account-fixture" },
  { name: "api", provider: "anthropic", value: "sk-ant-api03-fixture-0123456789" },
  { name: "wait", provider: "anthropic", value: "wait-signin:org-2" },
  { name: "refuse", provider: "anthropic", value: "refuse-signin:acct-3" },
  { name: "orphan", provider: "anthropic", value: "orphan-signin:acct-4" },
  { name: "orphanr", provider: "anthropic", value: "orphanr-signin:acct-5" },
];

const pet = (name: string, agent: string, key: string, settings?: Record<string, string>) => ({ name, title: name, agent, key, ...(settings ? { settings } : {}) });
const HOUSE = {
  name: "work", channels: [], people: { owners: [] }, network: { allow: [] },
  pets: [
    pet("claude-bot", "claude-code-tmux", "claude"),
    pet("claude-conn", "claude-code-tmux", "claude", { claudeAiConnectors: "true" }),
    pet("codex-bot", "codex-app-server", "chatgpt"),
    pet("api-bot", "claude-code-tmux", "api"),
    pet("wait-bot", "waits", "wait"),
    pet("refuse-bot", "refuses", "refuse"),
    pet("orphan-bot", "orphan", "orphan"),
    pet("orphanr-bot", "orphanr", "orphanr"),
  ],
  secrets: [
    { name: "tool", env: "TOOL_TOKEN", hosts: [{ host: "tool.example.com", port: 443 }], header: "authorization", value: "a-secret-value-1234" },
    { name: "gh", env: "GH_TOKEN", hosts: [{ host: "api.vault-fixture.com", port: 443 }], header: "authorization", value: "household-source:vault:acct-1" },
  ],
} as unknown as House;
const HOUSEHOLD = { daemon: {}, keys: KEYS, houses: [HOUSE] } as unknown as Household;

/** Each fake keeper, by the source whose keys it keeps: every session it was started for, and what it publishes first. */
interface Keeping { sessions: KeeperOptions[]; first: Map<string, string | undefined> }

/** The staging under test, as the daemon drives it: one reload's prepare, then its commit (or cancel). */
interface Staging {
  prepare(placed: PlacedPet[], keys: AgentKey[], houses: readonly House[]): Promise<{ tokens: ReadonlyMap<string, string>; credentials(ready: PlacedPet[]): unknown; commit(published: unknown): void; cancel(): void }>;
  outlook(key: string): unknown;
  hasToken(key: string): boolean;
  hasEnded(key: string): boolean;
  tokens(): string[];
  stop(): void;
}

/** The secret source "vault", as one plugin's source. */
function vault(keeps: SourceOut[]): SourceProvider {
  return {
    plugin: "vault", pluginLabel: "Vault plugin", id: "vault", label: "Vault", hosts: ["api.vault-fixture.com"], active: true, generation: 1, run: (_what, fn) => fn(),
    contribution: { id: "vault", flows: {}, accounts: () => [{ id: "acct-1", account: "acct-1", accountId: "acct-1", services: [], writable: [] }], keep: (_generation, _refs, out) => { keeps.push(out); } },
  };
}

/** The staging: `SourceValues` for both, the sign-ins' keepers by source id (`keeperSources`), as the daemon makes it. */
function sourceStaging(directory: string, keepers: Map<string, Keeping>, lines: string[], changes: [string, boolean][], keeps: SourceOut[]): Staging {
  const keeper = (keeping: Keeping) => async (options: KeeperOptions) => {
    keeping.sessions.push(options);
    for (const { name } of options.keys) await options.onToken(name, keeping.first.get(name));
    return { stop() {} };
  };
  // As main logged them: a key's lines at error (main's `SubscriptionKeys` log), the sources' secrets' at info and warn.
  const values = new SourceValues({
    directory, sources: () => [vault(keeps)], mark: () => {},
    log: { info: (text) => lines.push(`info: ${text}`), warn: (text) => lines.push(`warn: ${text}`), error: (text) => lines.push(text) },
    keySources: keeperSources([], new Map([...keepers].map(([source, keeping]) => [source, keeper(keeping)]))),
    changed: (key, has) => changes.push([key, has]),
  });
  return {
    async prepare(placed, agentKeys, houses) {
      const stage = values.prepare(houses, undefined, undefined, { placed, keys: agentKeys });
      const { tokens, credentials } = await stage.signins;
      return { tokens, credentials, commit: (published) => stage.commit(published as never), cancel: () => stage.cancel() };
    },
    outlook: (key) => values.outlook(keySecret(key)),
    hasToken: (key) => values.hasToken(key),
    hasEnded: (key) => values.hasEnded(key),
    tokens: () => values.tokens(),
    stop: () => values.stop(),
  };
}

/** What the staging under test does through a run of reloads and publications, as one record. */
async function stagingRun(make: (directory: string, keepers: Map<string, Keeping>, lines: string[], changes: [string, boolean][], keeps: SourceOut[]) => Staging): Promise<Record<string, unknown>> {
  const directory = tempDir();
  const lines: string[] = [];
  const changes: [string, boolean][] = [];
  const keeps: SourceOut[] = [];
  const keepers = new Map<string, Keeping>(["claude-signin", "codex-chatgpt", "waits", "refuses"].map((source) => [source, { sessions: [], first: new Map() }]));
  const keeping = (source: string) => keepers.get(source)!;
  keeping("claude-signin").first.set("claude", "claude-token-0123456789");
  keeping("codex-chatgpt").first.set("chatgpt", "codex-token-0123456789");
  keeping("refuses").first.set("refuse", "refuse-token-0123456789");
  const staging = make(directory, keepers, lines, changes, keeps);
  const { placed, unavailable } = placePets(AGENTS as HarnessMap<never>, HOUSEHOLD);
  expect(unavailable).toEqual([]);
  const files = () => Object.fromEntries(readdirSync(directory).filter((name) => !name.startsWith(".")).sort().map((name) => [name, readFileSync(join(directory, name), "utf8")]));
  const session = (source: string) => keeping(source).sessions.at(-1)!;
  const outlooks = () => Object.fromEntries(KEYS.map(({ name }) => {
    const said = staging.outlook(name) as { ended?: true; renewal?: Promise<void> };
    return [name, "ended" in said ? "ended" : "renewal" in said && said.renewal ? "renewal" : "none"];
  }));
  const state = () => ({ files: files(), tokens: [...staging.tokens()].sort(), has: KEYS.filter(({ name }) => staging.hasToken(name)).map(({ name }) => name), ended: KEYS.filter(({ name }) => staging.hasEnded(name)).map(({ name }) => name), outlooks: outlooks(), lines: [...lines], changes: [...changes] });
  const record: Record<string, unknown> = {};
  /** One reload: prepare, readiness, the credentials, and its commit (or cancel). */
  const reload = async (step: string, end: "commit" | "cancel", between?: () => Promise<void> | void) => {
    const stage = await staging.prepare(placed as PlacedPet[], KEYS, [HOUSE]);
    const { ready, unready } = readiness(placed as PlacedPet[], KEYS, stage.tokens);
    const credentials = stage.credentials(ready);
    const before = files();
    await between?.();
    if (end === "commit") stage.commit(credentials); else stage.cancel();
    record[step] = {
      given: Object.fromEntries([...keepers].map(([source, { sessions }]) => [source, sessions.at(-1)?.keys.map(({ name }) => name) ?? null])),
      snapshot: Object.fromEntries([...stage.tokens].sort()),
      ready: ready.map(({ pet }) => pet),
      unready: unready.map(({ pet, state: { needs, reason } }) => ({ pet, needs, reason })),
      credentials,
      before,
      after: state(),
    };
  };
  const ref: SourceRef = { target: "secret", house: "work", secret: "gh", account: "acct-1" };
  await reload("first", "commit");
  keeps.at(-1)!.publish(ref, "vault-token-0123456789");
  record["vault published"] = state();
  await session("claude-signin").onToken("claude", "claude-token-refreshed-0123");
  record["claude refreshed"] = state();
  await session("codex-chatgpt").onToken("chatgpt", undefined);
  record["codex withdrawn"] = state();
  session("codex-chatgpt").renewing!("chatgpt", true);
  record["codex renewing"] = state();
  await session("codex-chatgpt").onToken("chatgpt", "codex-token-renewed-0123");
  session("codex-chatgpt").renewing!("chatgpt", false);
  // A renewal's end is what settles its promise (`SourceOut.renewing`): a moment later, never at a request's pace.
  await Bun.sleep(0);
  record["codex renewed"] = state();
  // A reload whose keepers find the Claude sign-in and the refusing one gone, and a token that comes meanwhile: cancelled.
  keeping("claude-signin").first.delete("claude");
  keeping("refuses").first.delete("refuse");
  await reload("cancelled", "cancel", async () => { await session("waits").onToken("wait", "wait-token-meanwhile-0123"); });
  // The one in force goes on publishing.
  await keepers.get("claude-signin")!.sessions[0]!.onToken("claude", "claude-token-after-cancel");
  record["after cancel"] = state();
  // The same, committed: what it found is what the gateway has, a token that came meanwhile among it.
  await reload("gone", "commit", async () => { await session("waits").onToken("wait", "wait-token-meanwhile-0123"); });
  // The keeper replaced publishes nothing more; the one in force ends its sign-in.
  await keepers.get("claude-signin")!.sessions[0]!.onToken("claude", "claude-token-stale-0123");
  session("claude-signin").ended!("claude");
  record["claude ended"] = state();
  // Signed in again: back.
  keeping("claude-signin").first.set("claude", "claude-token-again-0123");
  keeping("refuses").first.set("refuse", "refuse-token-again-0123");
  await reload("back", "commit");
  staging.stop();
  record["stopped"] = { files: files() };
  // Never a marker in a file or a rule.
  expect(JSON.stringify(record)).not.toContain("signin:");
  return record;
}

test("the sign-ins' keys stage byte for byte as before: readiness, the gateway's rules and values, the files written, the log and the changes equal the fixture", async () => {
  const run = await stagingRun(sourceStaging);
  if (process.env.WRITE_KEY_STAGING_FIXTURE === "1" && !existsSync(FIXTURE)) writeFileSync(FIXTURE, `${JSON.stringify(run, null, 2)}\n`);
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, unknown>;
  expect(Object.keys(run)).toEqual(Object.keys(fixture));
  for (const step of Object.keys(fixture)) expect({ step, run: run[step] }).toEqual({ step, run: fixture[step] });
});
