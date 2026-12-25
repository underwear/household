import { expect, test } from "bun:test";
import { keyUse } from "../../src/core/agent";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SubscriptionKeys } from "../../src/app/subscription-keys";
import { codexAppServer } from "../../src/agent-adapters/codex-app-server";
import { codexKeeper, codexSubscription } from "../../src/agent-adapters/codex-app-server/credential-source";
import { credentialRoot } from "../../src/app/credential-sources";
import { CodexRefresher } from "../../src/agent-adapters/codex-app-server/host-auth";
import type { KeeperOptions } from "../../src/app/subscription-keys";
import { readiness, type PlacedPet } from "../../src/app/agents";
import { keySecret } from "../../src/app/gateway";
import { tempDir } from "../helpers";

const key = { name: "codex", provider: "openai" as const, value: "codex-chatgpt:account" };
const use = keyUse(codexAppServer, key.provider, key.value);
if ("problem" in use) throw new Error(use.problem);
const pet: PlacedPet = { house: "work", pet: "sibling", agent: codexAppServer, key: key.name, keyUse: use, model: "gpt-6.1-terra" };

test("subscription staging isolates dedicated homes and publishes refresh/revocation only after commit", async () => {
  const dir = tempDir();
  const sessions: { options: KeeperOptions; stopped: boolean }[] = [];
  const refresh = async (options: KeeperOptions) => {
    const session = { options, stopped: false };
    sessions.push(session);
    await options.onToken("codex", "host-token");
    return { stop() { session.stopped = true; } };
  };
  const manager = new SubscriptionKeys(join(dir, "secrets"), () => {}, new Map([[codexAppServer.name, refresh]]));
  const first = await manager.prepare([pet], [key]);
  expect(sessions[0]!.options.keys).toEqual([key]);
  const secret = join(dir, "secrets", keySecret("codex"));
  expect(existsSync(secret)).toBe(false);
  expect(Object.values(first.credentials([pet]).secrets)).toEqual(["host-token"]);
  first.commit();
  expect(readFileSync(secret, "utf8")).toBe("host-token");
  const candidate = await manager.prepare([pet], [key]);
  candidate.cancel();
  expect(sessions[1]!.stopped).toBe(true);
  expect(sessions[0]!.stopped).toBe(false);
  await sessions[0]!.options.onToken("codex", "refreshed");
  expect(readFileSync(secret, "utf8")).toBe("refreshed");
  await sessions[0]!.options.onToken("codex", undefined);
  expect(readFileSync(secret, "utf8")).toBe("");
  manager.stop();
  expect(sessions[0]!.stopped).toBe(true);
});

test("failed initial authentication cannot inject a subscription marker as a bearer token: its bot is unready, and nothing fails", async () => {
  const dir = tempDir();
  const manager = new SubscriptionKeys(dir, () => {}, new Map([[codexAppServer.name, async () => ({ stop() {} })]]));
  const staged = await manager.prepare([pet], [key]);
  expect(staged.tokens.size).toBe(0);
  expect(readiness([pet], [key], staged.tokens).unready.map(({ state }) => state.needs)).toEqual(["key"]);
  // Even given the bot, the credentials never carry the marker.
  expect(staged.credentials([pet])).toEqual({ pets: [{ house: "work", pet: "sibling", credentials: [] }], secrets: {} });
  staged.commit();
  expect(readFileSync(join(dir, keySecret("codex")), "utf8")).toBe("");
});

test("a keeper that fails leaves its own keys without a token, never the reload", async () => {
  const logs: string[] = [];
  const manager = new SubscriptionKeys(tempDir(), (text) => logs.push(text), new Map([[codexAppServer.name, async () => { throw new Error("quoted store: secret"); }]]));
  const staged = await manager.prepare([pet], [key]);
  expect(staged.tokens.size).toBe(0);
  expect(logs).toEqual(["the sign-ins of harness codex-app-server could not be checked; their bots wait for the next reload"]);
});

test("the host keeper refreshes each key's dedicated store, beside the config, on the refresher it is given", async () => {
  const dir = tempDir();
  const homes: string[] = [];
  const keeper = codexKeeper(credentialRoot(join(dir, "config", "household.yaml"), codexSubscription), { async refresh(home) { homes.push(home); throw new Error("no store"); } });
  // No store: the key has no token (its bots wait), and the keeper does not fail.
  const published: [string, string | undefined][] = [];
  (await keeper({ keys: [key], onToken(name, token) { published.push([name, token]); } })).stop();
  expect(published).toEqual([["codex", undefined]]);
  expect(homes).toEqual([join(dir, "config", "codex-auth", "codex")]);
});

test("keepers built through codexKeeper share their refresher's reservations and failures: one renewal of a store at a time, one backoff", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const config = join(tempDir(), "config");
  const store = join(config, "codex-auth", "codex");
  mkdirSync(store, { recursive: true });
  // Valid two more hours: due, still usable.
  const now = Date.now();
  const claims = { iat: Math.floor((now - 8 * 3_600_000) / 1000), exp: Math.floor((now + 2 * 3_600_000) / 1000), "https://api.openai.com/auth": { chatgpt_account_id: "account-1" } };
  writeFileSync(join(store, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "account-1", access_token: `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`, refresh_token: "refresh-test" } }));
  const held: boolean[] = [];
  // The store stays as it was: the renewal fails, a backoff is recorded.
  const refresher: CodexRefresher = new CodexRefresher(async () => { held.push(refresher.reservations.has(store)); });
  const keeper = codexKeeper(credentialRoot(join(config, "household.yaml"), codexSubscription), refresher);
  const subscription = { name: "codex", provider: "openai" as const, value: "codex-chatgpt:account-1" };
  (await keeper({ keys: [subscription], onToken() {} })).stop();
  // Its renewal was held in the refresher's own map, and its outcome recorded there.
  expect(held).toEqual([true]);
  expect(refresher.reservations.size).toBe(0);
  expect(refresher.failures.get(store)?.count).toBe(1);
  // A second keeper for the store sees that backoff: no exchange of its own.
  (await keeper({ keys: [subscription], onToken() {} })).stop();
  expect(held).toEqual([true]);
});

test("the live tokens the keepers publish are what a provider's error is checked against, current as they republish", async () => {
  const { logSafeAgentEvent } = await import("../../src/app/scout-redaction");
  let publish!: (token: string) => Promise<void>;
  const keeper = async (options: KeeperOptions) => {
    publish = async (token) => { await options.onToken("codex", token); };
    await publish("eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sigXtN9q");
    return { stop() {} };
  };
  const manager = new SubscriptionKeys(join(tempDir(), "secrets"), () => {}, new Map([[codexAppServer.name, keeper]]));
  (await manager.prepare([pet], [key])).commit();
  // As the daemon redacts a failed turn: the marker from the config, and the keepers' live tokens.
  const shown = (error: string) => logSafeAgentEvent({ kind: "turn-failed", error }, (text) => text, () => [key.value, ...manager.tokens()]);
  const hidden = "The model provider refused the request (HTTP 401). Its message may have quoted part of a key, so it is not shown.";
  expect(shown("status 401: token eyJhbG…tN9q expired")).toEqual({ kind: "turn-failed", error: hidden });
  await publish("eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIyIn0.sigZpW7k");
  expect(manager.tokens()).toEqual(["eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIyIn0.sigZpW7k"]);
  expect(shown("status 401: token …ZpW7k expired")).toEqual({ kind: "turn-failed", error: hidden });
  expect(shown("status 401: token expired")).toEqual({ kind: "turn-failed", error: "status 401: token expired" });
});

test("a live token that goes is said in the log (never the token) and told, as is one that comes back: by its keeper's publication, or as a commit publishes what its staging found", async () => {
  const logs: string[] = [];
  const changes: [string, boolean][] = [];
  let options!: KeeperOptions;
  let found: string | undefined = "eyJ-live-token";
  const keeper = async (given: KeeperOptions) => { options = given; await given.onToken("codex", found); return { stop() {} }; };
  const manager = new SubscriptionKeys(join(tempDir(), "secrets"), (text) => logs.push(text), new Map([[codexAppServer.name, keeper]]), (name, has) => changes.push([name, has]));
  const staged = await manager.prepare([pet], [key]);
  await options.onToken("codex", undefined); // before its commit: the placement goes by the snapshot
  await options.onToken("codex", "eyJ-live-token");
  expect([logs, changes]).toEqual([[], []]);
  staged.commit(); // its first: a token where the gateway had none
  expect(changes).toEqual([["codex", true]]);
  await options.onToken("codex", "eyJ-refreshed"); // a refresh: still a token
  await options.onToken("codex", undefined);
  await options.onToken("codex", undefined);
  await options.onToken("codex", "eyJ-back");
  expect(changes).toEqual([["codex", true], ["codex", false], ["codex", true]]);
  expect(logs).toEqual(["key codex: token withdrawn: bots on key codex get no answers until it is renewed or signed in again"]);
  expect(logs.join("\n")).not.toContain("eyJ");
  // A staging that finds it gone: said and told as it is committed (the gateway's file goes then), not before.
  found = undefined;
  const gone = await manager.prepare([pet], [key]);
  expect([logs.length, changes.length]).toEqual([1, 3]);
  gone.commit();
  expect(logs).toHaveLength(2);
  expect(changes.at(-1)).toEqual(["codex", false]);
  expect(manager.hasToken("codex")).toBe(false);
  // One that comes back between the snapshot and its commit: told as the commit publishes it.
  const staged2 = await manager.prepare([pet], [key]);
  await options.onToken("codex", "eyJ-meanwhile");
  staged2.commit();
  expect(changes.at(-1)).toEqual(["codex", true]);
  expect(manager.hasToken("codex")).toBe(true);
});

test("a request may wait for a renewal under way: until its outcome, a token or its own bound; an ended sign-in waits for nothing", async () => {
  let options!: KeeperOptions;
  const keeper = async (given: KeeperOptions) => { options = given; return { stop() {} }; };
  const manager = new SubscriptionKeys(join(tempDir(), "secrets"), () => {}, new Map([[codexAppServer.name, keeper]]));
  (await manager.prepare([pet], [key])).commit();
  expect(manager.outlook("codex")).toEqual({});
  options.renewing!("codex", true);
  let settled = 0;
  const wait = () => { const outlook = manager.outlook("codex"); if (!("renewal" in outlook) || !outlook.renewal) throw new Error("no renewal"); void outlook.renewal.then(() => settled++); };
  wait();
  await Bun.sleep(10);
  expect(settled).toBe(0);
  await options.onToken("codex", "eyJ-renewed"); // the token is there: whoever waits goes on
  await Bun.sleep(10);
  expect(settled).toBe(1);
  wait();
  options.renewing!("codex", false); // its outcome, a token or none
  await Bun.sleep(10);
  expect(settled).toBe(2);
  // A wait its caller gives up on goes at once, and is not kept.
  options.renewing!("codex", true);
  const bound = new AbortController();
  const outlook = manager.outlook("codex", bound.signal) as { renewal: Promise<void> };
  bound.abort();
  await outlook.renewal;
  expect((manager as unknown as { renewals: Map<string, { waiting: Set<unknown> }> }).renewals.get("codex")!.waiting.size).toBe(0);
  options.renewing!("codex", false);
  expect(manager.outlook("codex")).toEqual({});
  // Said ended while it still has a token: not ended (it is withdrawn first, if ever).
  options.ended!("codex");
  await options.onToken("codex", undefined);
  expect(manager.outlook("codex")).toEqual({});
  // Ended, with no token: no wait at all, until a renewal starts (which lifts it, whatever its outcome) or a token comes.
  options.ended!("codex");
  expect(manager.outlook("codex")).toEqual({ ended: true });
  options.renewing!("codex", true);
  expect("renewal" in manager.outlook("codex")).toBe(true);
  options.renewing!("codex", false);
  expect(manager.outlook("codex")).toEqual({});
  options.ended!("codex");
  await options.onToken("codex", "eyJ-signed-in-again");
  expect(manager.outlook("codex")).toEqual({});
});

test("a keeper replaced by a later commit publishes nothing more: neither the gateway's file, the live token, nor a change", async () => {
  const dir = join(tempDir(), "secrets");
  const changes: [string, boolean][] = [];
  const kept: KeeperOptions[] = [];
  const keeper = async (given: KeeperOptions) => { kept.push(given); await given.onToken("codex", `eyJ-token-${kept.length}`); return { stop() {} }; };
  const manager = new SubscriptionKeys(dir, () => {}, new Map([[codexAppServer.name, keeper]]), (name, has) => changes.push([name, has]));
  (await manager.prepare([pet], [key])).commit();
  await kept[0]!.onToken("codex", undefined); // while in force: withdrawn
  (await manager.prepare([pet], [key])).commit();
  expect(changes).toEqual([["codex", true], ["codex", false], ["codex", true]]);
  // Replaced: what it publishes now goes nowhere.
  await kept[0]!.onToken("codex", undefined);
  expect(readFileSync(join(dir, keySecret("codex")), "utf8")).toBe("eyJ-token-2");
  await kept[0]!.onToken("codex", "eyJ-stale");
  expect(readFileSync(join(dir, keySecret("codex")), "utf8")).toBe("eyJ-token-2");
  expect([manager.hasToken("codex"), manager.tokens()]).toEqual([true, ["eyJ-token-2"]]);
  expect(changes).toHaveLength(3);
  // Its successor still publishes.
  await kept[1]!.onToken("codex", undefined);
  expect(readFileSync(join(dir, keySecret("codex")), "utf8")).toBe("");
  expect(changes.at(-1)).toEqual(["codex", false]);
  // Nor may it say the key ended: only the keeper in force does.
  kept[0]!.ended!("codex");
  expect(manager.outlook("codex")).toEqual({});
  kept[1]!.ended!("codex");
  expect(manager.outlook("codex")).toEqual({ ended: true });
});
