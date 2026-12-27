import { expect, test } from "bun:test";
import { claudeCodeTmux } from "../plugins/claude-code-kit";
import { join } from "node:path";
import { subscriptionOf, type PlacedPet } from "../../src/app/agents";
import { namesSource, type CredentialSource } from "../../src/core/credential-source";
import { keyViews, petKeys } from "../../src/app/keys";
import type { Keeper } from "../../src/core/credential-source";
import type { AgentAdapter, KeyUse } from "../../src/core/agent";
import type { Household } from "../../src/core/household";
import { fakeSourceUse, tempDir } from "../helpers";
import { signinValues, stageSignins } from "./signin-values";

// Harnesses of no vendor: what Household does with a marker is what its adapter declares, never its prefix.
const base = claudeCodeTmux;
const account = (prefix: string) => (value: string) => value.startsWith(prefix) && value.length > prefix.length ? value.slice(prefix.length) : undefined;
const waits: AgentAdapter = { ...base, name: "waits", accepts: [fakeSourceUse("waits", { prefix: "wait-signin:", account: account("wait-signin:"), label: "Fake sign-in" }, "empty")] };
const refuses: AgentAdapter = { ...base, name: "refuses", accepts: [fakeSourceUse("refuses", { prefix: "refuse-signin:", account: account("refuse-signin:"), label: "Fake subscription" }, "refuse")] };
const third: AgentAdapter = { ...base, name: "third", accepts: [fakeSourceUse("third", { prefix: "third-signin:", account: account("third-signin:"), label: "Third sign-in" }, "empty")] };
const plain: AgentAdapter = { ...base, name: "plain", accepts: undefined };
const agents = new Map([[waits.name, waits], [refuses.name, refuses], [third.name, third], [plain.name, plain]]);

const keys = [
  { name: "wait", provider: "anthropic" as const, value: "wait-signin:org-1" },
  { name: "refuse", provider: "anthropic" as const, value: "refuse-signin:acct-1" },
  { name: "third", provider: "anthropic" as const, value: "third-signin:acct-3" },
  { name: "pasted", provider: "anthropic" as const, value: "sk-ant-oat01-fixture" },
];
const use: KeyUse = { kind: "sign-in", env: {}, wire: [{ target: { host: "api.example.com", port: 443 }, header: "authorization", prefix: "Bearer " }] };
const placed = (agent: AgentAdapter, key: string): PlacedPet => ({ house: "work", pet: key, agent, key, keyUse: use, model: "opus" });

test("a key names a sign-in when its value starts with an adapter's marker, which also reads its account", () => {
  expect(subscriptionOf(agents, keys[0]!)).toEqual({ agent: waits, marker: waits.accepts![0]!.marker, account: "org-1" });
  expect(subscriptionOf(agents, keys[1]!)).toMatchObject({ agent: refuses, account: "acct-1" });
  // The prefix decides, as before: a malformed account is still a marker, never a credential.
  expect(subscriptionOf(agents, { value: "wait-signin:" })).toMatchObject({ agent: waits, account: undefined });
  expect(subscriptionOf(agents, keys[3]!)).toBeUndefined();
  expect(subscriptionOf(new Map([[plain.name, plain]]), keys[0]!)).toBeUndefined();
});

test("a sign-in belongs to the source whose marker it is: another harness's marker is not one, whatever it declares", () => {
  // As the daemon and a source ask it, for a sign-in's refusal and its reminders.
  const sourceOf = (agent: AgentAdapter) => ({ provider: "anthropic", marker: agent.accepts![0]!.marker });
  expect(keys.filter((key) => namesSource(sourceOf(waits), key)).map(({ name }) => name)).toEqual(["wait"]);
  expect(keys.filter((key) => namesSource(sourceOf(third), key)).map(({ name }) => name)).toEqual(["third"]);
  // A key of another provider is never its sign-in.
  expect(namesSource(sourceOf(waits), { provider: "openai", value: "wait-signin:org-1" })).toBe(false);
});

test("the key list shows a sign-in only for a key that names one", () => {
  const household: Household = { daemon: {}, keys, houses: [] };
  const signin = { email: "owner@example.com", expiresAt: 1 };
  // The sources' table, as the daemon has it: these harnesses' own (a key's source is found there by its marker).
  const sources = [waits, refuses, third].map((agent) => ({ id: agent.accepts![0]!.source, harness: agent.name, provider: "anthropic", marker: agent.accepts![0]!.marker }) as unknown as CredentialSource);
  const views = keyViews(agents, household, undefined, () => signin, undefined, sources);
  expect(views.map(({ name, signin }) => [name, signin?.email ?? null])).toEqual([["wait", "owner@example.com"], ["refuse", "owner@example.com"], ["third", "owner@example.com"], ["pasted", null]]);
  // Its source, by the marker its value names: what the admin signs it in again through (never a vendor's name).
  expect(views.map(({ name, source }) => [name, source])).toEqual([["wait", "waits"], ["refuse", "refuses"], ["third", "third"], ["pasted", null]]);
});

test("the gateway gets the token of the bot's own harness's marker, never the marker: empty while there is none, or refused", () => {
  expect(petKeys([placed(waits, "wait")], keys).secrets).toEqual({ "key.wait": "" });
  expect(petKeys([placed(waits, "wait")], keys, new Map([["wait", "live-token"]])).secrets).toEqual({ "key.wait": "live-token" });
  // Without a token, no credential at all: never the marker (its bot is held back as unready before this).
  expect(petKeys([placed(refuses, "refuse")], keys)).toEqual({ pets: [{ house: "work", pet: "refuse", credentials: [] }], secrets: {} });
  expect(petKeys([placed(refuses, "refuse")], keys, new Map([["refuse", "live-token"]])).secrets).toEqual({ "key.refuse": "live-token" });
  expect(petKeys([placed(plain, "pasted")], keys).secrets).toEqual({ "key.pasted": "sk-ant-oat01-fixture" });
});

test("each source's sign-ins go to the keeper bound to it (by the source the bot's harness's use names), only when a bot runs on them; one with no keeper gets none and still places", async () => {
  const dir = tempDir();
  const given = new Map<string, string[][]>();
  const keeper = (harness: string, token?: string): Keeper => async (options) => {
    given.set(harness, [...(given.get(harness) ?? []), options.keys.map(({ name }) => name)]);
    if (token) for (const { name } of options.keys) await options.onToken(name, token);
    return { stop() {} };
  };
  // These harnesses' sources are named as they are (`fakeSourceUse`): a keeper by source id.
  const manager = signinValues(join(dir, "secrets"), new Map([[waits.name, keeper(waits.name)], [refuses.name, keeper(refuses.name, "host-token")]]));
  const prepared = await stageSignins(manager, [placed(waits, "wait"), placed(refuses, "refuse"), placed(third, "third"), placed(plain, "pasted")], keys);
  expect(Object.fromEntries(given)).toEqual({ waits: [["wait"]], refuses: [["refuse"]] });
  expect(prepared.credentials([placed(waits, "wait"), placed(refuses, "refuse"), placed(third, "third"), placed(plain, "pasted")]).secrets).toEqual({ "key.wait": "", "key.refuse": "host-token", "key.third": "", "key.pasted": "sk-ant-oat01-fixture" });
  prepared.cancel();
  // Bound to the third source, its keeper gets its keys, and only those.
  const bound = signinValues(join(dir, "secrets"), new Map([[third.name, keeper(third.name, "third-token")]]));
  const next = await stageSignins(bound, [placed(third, "third"), placed(plain, "pasted")], keys);
  expect(given.get(third.name)).toEqual([["third"]]);
  expect(next.credentials([placed(third, "third"), placed(plain, "pasted")]).secrets).toEqual({ "key.third": "third-token", "key.pasted": "sk-ant-oat01-fixture" });
});
