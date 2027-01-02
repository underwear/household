import { expect, test } from "bun:test";
import { keyUse } from "../../src/core/agent";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { codexAppServer } from "../plugins/codex-kit";
import { codexSubscription } from "./codex-source";
import { keeperSource } from "../../src/app/credential-sources";
import type { KeeperOptions } from "../../src/core/credential-source";
import { readiness, type PlacedPet } from "../../src/app/agents";
import { keySecret } from "../../src/app/gateway";
import { tempDir } from "../helpers";
import { signinValues, stageSignins, tick } from "./signin-values";
import { SourceValues, type KeySource, type SourceProvider } from "../../src/app/source-values";
import type { KeyRef, SourceOut } from "../../src/core/plugin";
import { claudeCodeTmux } from "../plugins/claude-code-kit";
import { claudeSignin, SigninState, SigninStore, startClaudeRefresh } from "../fixtures/v0261/credential-source";
import { credentialsFile } from "../fixtures/v0261/signin";
import { waitFor } from "../helpers";

/*
 * The sign-ins' keys through `SourceValues` (p6-design.md §4.3, D8), the suites of the `SubscriptionKeys` it absorbed,
 * ported: a keeper per reload, its tokens staged until the commit, the one in force publishing until a later commit,
 * `outlook` for the gateway's hold. Keepers are by source id now; the key's file is `key.<name>` as ever.
 */

const SOURCE = codexSubscription.id;
const outlook = (values: ReturnType<typeof signinValues>, name: string, signal?: AbortSignal) => values.outlook(keySecret(name), signal);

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
  const manager = signinValues(join(dir, "secrets"), new Map([[SOURCE, refresh]]));
  const first = await stageSignins(manager, [pet], [key]);
  expect(sessions[0]!.options.keys).toEqual([key]);
  const secret = join(dir, "secrets", keySecret("codex"));
  expect(existsSync(secret)).toBe(false);
  expect(Object.values(first.credentials([pet]).secrets)).toEqual(["host-token"]);
  first.commit();
  expect(readFileSync(secret, "utf8")).toBe("host-token");
  const candidate = await stageSignins(manager, [pet], [key]);
  candidate.cancel();
  await tick();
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
  const manager = signinValues(dir, new Map([[SOURCE, async () => ({ stop() {} })]]));
  const staged = await stageSignins(manager, [pet], [key]);
  expect(staged.tokens.size).toBe(0);
  expect(readiness([pet], [key], staged.tokens).unready.map(({ state }) => state.needs)).toEqual(["key"]);
  // Even given the bot, the credentials never carry the marker.
  expect(staged.credentials([pet])).toEqual({ pets: [{ house: "work", pet: "sibling", credentials: [] }], secrets: {} });
  staged.commit();
  expect(readFileSync(join(dir, keySecret("codex")), "utf8")).toBe("");
});

test("a keeper that fails leaves its own keys without a token, never the reload", async () => {
  const logs: string[] = [];
  const manager = signinValues(tempDir(), new Map([[SOURCE, async () => { throw new Error("quoted store: secret"); }]]), { log: (text) => logs.push(text), whose: () => `harness ${codexAppServer.name}` });
  const staged = await stageSignins(manager, [pet], [key]);
  expect(staged.tokens.size).toBe(0);
  expect(logs).toEqual(["the sign-ins of harness codex-app-server could not be checked; their bots wait for the next reload"]);
});

// P6.4's built-in keeper (`codexKeeper`: each key's store read beside the config, one renewal worker shared by its
// keepers) is the plugin's since P6.9: core reads a key's folder through its store handle (P6.8a's signin-keys suites),
// and the shared worker and backoff are test/plugins/codex-chatgpt-keeper.test.ts's.

test("the live tokens the keepers publish are what a provider's error is checked against, current as they republish", async () => {
  const { logSafeAgentEvent } = await import("../../src/app/scout-redaction");
  let publish!: (token: string) => Promise<void>;
  const keeper = async (options: KeeperOptions) => {
    publish = async (token) => { await options.onToken("codex", token); };
    await publish("eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sigXtN9q");
    return { stop() {} };
  };
  const manager = signinValues(join(tempDir(), "secrets"), new Map([[SOURCE, keeper]]));
  (await stageSignins(manager, [pet], [key])).commit();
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
  const manager = signinValues(join(tempDir(), "secrets"), new Map([[SOURCE, keeper]]), { log: (text) => logs.push(text), changed: (name, has) => changes.push([name, has]) });
  const staged = await stageSignins(manager, [pet], [key]);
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
  const gone = await stageSignins(manager, [pet], [key]);
  expect([logs.length, changes.length]).toEqual([1, 3]);
  gone.commit();
  expect(logs).toHaveLength(2);
  expect(changes.at(-1)).toEqual(["codex", false]);
  expect(manager.hasToken("codex")).toBe(false);
  // One that comes back between the snapshot and its commit: told as the commit publishes it.
  const staged2 = await stageSignins(manager, [pet], [key]);
  await options.onToken("codex", "eyJ-meanwhile");
  staged2.commit();
  expect(changes.at(-1)).toEqual(["codex", true]);
  expect(manager.hasToken("codex")).toBe(true);
});

test("a request may wait for a renewal under way: until its outcome, a token or its own bound; an ended sign-in waits for nothing", async () => {
  let options!: KeeperOptions;
  const keeper = async (given: KeeperOptions) => { options = given; return { stop() {} }; };
  const manager = signinValues(join(tempDir(), "secrets"), new Map([[SOURCE, keeper]]));
  (await stageSignins(manager, [pet], [key])).commit();
  expect(outlook(manager, "codex")).toEqual({});
  options.renewing!("codex", true);
  let settled = 0;
  const wait = () => { const said = outlook(manager, "codex"); if (!("renewal" in said) || !said.renewal) throw new Error("no renewal"); void said.renewal.then(() => settled++); };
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
  const held = outlook(manager, "codex", bound.signal) as { renewal: Promise<void> };
  bound.abort();
  await held.renewal;
  expect((manager as unknown as { keyRenewals: Map<string, { waiting: Set<unknown> }> }).keyRenewals.get("codex")!.waiting.size).toBe(0);
  options.renewing!("codex", false);
  await tick();
  expect(outlook(manager, "codex")).toEqual({});
  // Said ended while it still has a token: not ended (it is withdrawn first, if ever).
  options.ended!("codex");
  await options.onToken("codex", undefined);
  expect(outlook(manager, "codex")).toEqual({});
  // Ended, with no token: no wait at all, until a renewal starts (which lifts it, whatever its outcome) or a token comes.
  options.ended!("codex");
  expect(outlook(manager, "codex")).toEqual({ ended: true });
  options.renewing!("codex", true);
  expect("renewal" in outlook(manager, "codex")).toBe(true);
  options.renewing!("codex", false);
  await tick();
  expect(outlook(manager, "codex")).toEqual({});
  options.ended!("codex");
  await options.onToken("codex", "eyJ-signed-in-again");
  expect(outlook(manager, "codex")).toEqual({});
});

test("a keeper replaced by a later commit publishes nothing more: neither the gateway's file, the live token, nor a change", async () => {
  const dir = join(tempDir(), "secrets");
  const changes: [string, boolean][] = [];
  const kept: KeeperOptions[] = [];
  const keeper = async (given: KeeperOptions) => { kept.push(given); await given.onToken("codex", `eyJ-token-${kept.length}`); return { stop() {} }; };
  const manager = signinValues(dir, new Map([[SOURCE, keeper]]), { changed: (name, has) => changes.push([name, has]) });
  (await stageSignins(manager, [pet], [key])).commit();
  await kept[0]!.onToken("codex", undefined); // while in force: withdrawn
  (await stageSignins(manager, [pet], [key])).commit();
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
  expect(outlook(manager, "codex")).toEqual({});
  kept[1]!.ended!("codex");
  expect(outlook(manager, "codex")).toEqual({ ended: true });
});

/** A key source that records what it is told: each `keep`'s generation, refs and `out`. */
function recordingSource(id: string, options: { active?: () => boolean } = {}) {
  const keeps: { generation: number; refs: readonly KeyRef[]; out: SourceOut; keys: string[] }[] = [];
  let stopped = 0;
  const source: KeySource = {
    id,
    ...(options.active ? { active: options.active } : {}),
    keep: (generation, refs, out, given) => { keeps.push({ generation, refs, out, keys: given.keys.map(({ name }) => name) }); },
    stop: () => { stopped++; },
  };
  return { source, keeps, stopped: () => stopped };
}

test("each reload's outs are told how it ended (committed): true once it committed, false when it failed or a later reload asked first, a secret's and a key's alike", async () => {
  const keyed = recordingSource(SOURCE);
  const keeps: SourceOut[] = [];
  const vault: SourceProvider = {
    plugin: "vault", pluginLabel: "Vault plugin", id: "vault", label: "Vault", hosts: ["api.vault-fixture.com"], active: true, generation: 1, run: (_what, fn) => fn(),
    contribution: { id: "vault", flows: {}, accounts: () => [], keep: (_generation, _refs, out) => { keeps.push(out); } },
  };
  const values = new SourceValues({ directory: tempDir(), sources: () => [vault], log: { info: () => {}, warn: () => {} }, mark: () => {}, keySources: [keyed.source] });
  const outcome = (promise: Promise<boolean>) => Promise.race([promise, Bun.sleep(20).then(() => "pending" as const)]);
  const prepare = () => values.prepare([], undefined, undefined, { placed: [pet], keys: [key] });
  // Committed.
  const first = prepare();
  await first.signins;
  expect(await outcome(keyed.keeps[0]!.out.committed)).toBe("pending");
  first.commit({ pets: [], secrets: {} });
  expect([await outcome(keyed.keeps[0]!.out.committed), await outcome(keeps[0]!.committed)]).toEqual([true, true]);
  // Failed.
  const failed = prepare();
  await failed.signins;
  failed.cancel();
  expect([await outcome(keyed.keeps[1]!.out.committed), await outcome(keeps[1]!.committed)]).toEqual([false, false]);
  // Replaced before it committed: told false at once; its commit, if it ever comes, changes nothing.
  const replaced = prepare();
  await replaced.signins;
  const later = prepare();
  await later.signins;
  expect([await outcome(keyed.keeps[2]!.out.committed), await outcome(keeps[2]!.committed)]).toEqual([false, false]);
  later.commit({ pets: [], secrets: {} });
  expect(await outcome(keyed.keeps[3]!.out.committed)).toBe(true);
  // Each key source was told its keys, a generation each time.
  expect(keyed.keeps.map(({ generation, refs, keys }) => [generation, refs, keys])).toEqual([1, 2, 3, 4].map((generation) => [generation, [{ target: "key", key: "codex", account: "account" }], ["codex"]]));
  values.stop();
  expect(keyed.stopped()).toBe(1);
});

test("a renewal due at the first look starts only from committed: after the commit through SourceValues, none after a failed reload (Claude's keeper, a fake VM)", async () => {
  const claudeKey = { name: "claude", provider: "anthropic" as const, value: "claude-signin:org-1" };
  const claudeUse = keyUse(claudeCodeTmux, claudeKey.provider, claudeKey.value);
  if ("problem" in claudeUse) throw new Error(claudeUse.problem);
  const claudePet: PlacedPet = { house: "work", pet: "sibling", agent: claudeCodeTmux, key: "claude", keyUse: claudeUse, model: "opus" };
  const account = { email: "me@example.com", orgId: "org-1" };
  const run = async (end: "commit" | "cancel") => {
    const store = new SigninStore(join(tempDir(), "claude-auth"));
    const credentials = (access: string, expiresAt: number) => ({ accessToken: `sk-ant-oat01-${access}`, refreshToken: `sk-ant-ort01-${access}`, expiresAt, refreshTokenExpiresAt: Date.now() + 20 * 24 * 3_600_000, scopes: ["user:inference"] });
    await store.save("claude", credentials("old", Date.now() + 30 * 60_000), account);
    let launched = 0;
    const launch = async () => {
      launched++;
      return {
        exec: async (command: string[]) => {
          const words = command.join(" ");
          if (words.startsWith("sh -c")) return { ok: true, output: "" };
          if (command[0] === "cat") return { ok: true, output: credentialsFile(credentials("new", Date.now() + 8 * 3_600_000)) };
          if (words.includes("claude auth status")) return { ok: true, output: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", ...account }) };
          return { ok: false, output: "" };
        },
        close: async () => {},
      };
    };
    const directory = tempDir();
    const values = signinValues(directory, new Map([[claudeSignin.id, (options: KeeperOptions) => startClaudeRefresh(options, { store, state: new SigninState(), launch })]]));
    const staged = await stageSignins(values, [claudePet], [claudeKey]);
    expect([...staged.tokens]).toEqual([["claude", "sk-ant-oat01-old"]]);
    // The reload runs well past the soonest timer: no VM inside it.
    await Bun.sleep(1500);
    expect(launched).toBe(0);
    if (end === "commit") staged.commit(); else staged.cancel();
    return { values, directory, launched: () => launched };
  };
  const committed = await run("commit");
  await waitFor(() => committed.launched() === 1 && readFileSync(join(committed.directory, keySecret("claude")), "utf8") === "sk-ant-oat01-new", 4000);
  committed.values.stop();
  const cancelled = await run("cancel");
  await Bun.sleep(1500);
  expect(cancelled.launched()).toBe(0);
  cancelled.values.stop();
}, 15_000);

test("a key whose source is off: told nothing, no token from it, its file empty, and the gateway told source-off (403), never a wait; on again, kept as before", async () => {
  let on = false;
  const keyed = recordingSource(SOURCE, { active: () => on });
  const directory = tempDir();
  const values = new SourceValues({ directory, sources: () => [], log: { info: () => {}, warn: () => {} }, mark: () => {}, keySources: [keyed.source] });
  const staged = await stageSignins(values, [pet], [key]);
  expect(keyed.keeps).toEqual([]);
  expect([...staged.tokens]).toEqual([]);
  staged.commit();
  expect(readFileSync(join(directory, keySecret("codex")), "utf8")).toBe("");
  expect(outlook(values, "codex")).toEqual({ ended: "source-off" });
  // A key no source of Household keeps (none registered by its id) is no source's that is off: as before, it may get one.
  const orphan = new SourceValues({ directory: tempDir(), sources: () => [], log: { info: () => {}, warn: () => {} }, mark: () => {}, keySources: [] });
  (await stageSignins(orphan, [pet], [key])).commit();
  expect(outlook(orphan, "codex")).toEqual({});
  // On again: told what to keep, its token published.
  on = true;
  const again = await stageSignins(values, [pet], [key]);
  keyed.keeps[0]!.out.publish({ target: "key", key: "codex", account: "account" }, "eyJ-back-on");
  again.commit();
  expect(readFileSync(join(directory, keySecret("codex")), "utf8")).toBe("eyJ-back-on");
  expect(outlook(values, "codex")).toEqual({});
  values.stop();
});

test("a key source's out is bound to its generation and its keys: a publication for a key it was not handed, or from a generation replaced or failed, goes nowhere", async () => {
  const keyed = recordingSource(SOURCE);
  const directory = tempDir();
  const lines: string[] = [];
  const values = new SourceValues({ directory, sources: () => [], log: { info: (text) => lines.push(text), warn: (text) => lines.push(text) }, mark: () => {}, keySources: [keyed.source] });
  const ref = { target: "key" as const, key: "codex", account: "account" };
  const first = await stageSignins(values, [pet], [key]);
  first.commit();
  keyed.keeps[0]!.out.publish(ref, "eyJ-first");
  expect(readFileSync(join(directory, keySecret("codex")), "utf8")).toBe("eyJ-first");
  // Not handed: ignored, said once.
  keyed.keeps[0]!.out.publish({ target: "key", key: "other", account: "account" }, "eyJ-other");
  keyed.keeps[0]!.out.publish({ target: "secret", house: "work", secret: "codex", account: "account" }, "eyJ-secret");
  expect(values.tokens()).toEqual(["eyJ-first"]);
  expect(lines).toEqual([`credential source ${SOURCE}: what it gave was ignored: it was not asked to keep a value for that key`]);
  // A failed reload's generation: its publications go nowhere, nor do its ends.
  const failed = await stageSignins(values, [pet], [key]);
  failed.cancel();
  keyed.keeps[1]!.out.withdraw(ref);
  keyed.keeps[1]!.out.ended(ref);
  expect([values.tokens(), values.hasEnded("codex")]).toEqual([["eyJ-first"], false]);
  // The one in force still publishes; replaced by a later commit, it publishes nothing more.
  keyed.keeps[0]!.out.publish(ref, "eyJ-still");
  const next = await stageSignins(values, [pet], [key]);
  keyed.keeps[2]!.out.publish(ref, "eyJ-next");
  next.commit();
  keyed.keeps[0]!.out.publish(ref, "eyJ-stale");
  keyed.keeps[0]!.out.withdraw(ref);
  expect(readFileSync(join(directory, keySecret("codex")), "utf8")).toBe("eyJ-next");
  expect(values.tokens()).toEqual(["eyJ-next"]);
  values.stop();
});

/** Claude's real keeper through SourceValues, on a store holding a token that runs out in `expiresIn` ms; a fake renewal VM, its boots counted. */
async function claudeRig(expiresIn: number, options: { backoff?: boolean } = {}) {
  const claudeKey = { name: "claude", provider: "anthropic" as const, value: "claude-signin:org-1" };
  const claudeUse = keyUse(claudeCodeTmux, claudeKey.provider, claudeKey.value);
  if ("problem" in claudeUse) throw new Error(claudeUse.problem);
  const claudePet: PlacedPet = { house: "work", pet: "sibling", agent: claudeCodeTmux, key: "claude", keyUse: claudeUse, model: "opus" };
  const account = { email: "me@example.com", orgId: "org-1" };
  const credentials = (access: string, expiresAt: number) => ({ accessToken: `sk-ant-oat01-${access}`, refreshToken: `sk-ant-ort01-${access}`, expiresAt, refreshTokenExpiresAt: Date.now() + 20 * 24 * 3_600_000, scopes: ["user:inference"] });
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  await store.save("claude", credentials("old", Date.now() + expiresIn), account);
  const state = new SigninState();
  if (options.backoff) state.retryAt.set("claude", Date.now() + 5 * 60_000); // a renewal failed a moment ago
  let launched = 0;
  const launch = async () => {
    launched++;
    return {
      exec: async (command: string[]) => {
        const words = command.join(" ");
        if (words.startsWith("sh -c")) return { ok: true, output: "" };
        if (command[0] === "cat") return { ok: true, output: credentialsFile(credentials("new", Date.now() + 8 * 3_600_000)) };
        if (words.includes("claude auth status")) return { ok: true, output: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", ...account }) };
        return { ok: false, output: "" };
      },
      close: async () => {},
    };
  };
  const directory = tempDir();
  const changes: [string, boolean][] = [];
  const values = signinValues(directory, new Map([[claudeSignin.id, (given: KeeperOptions) => startClaudeRefresh(given, { store, state, launch })]]), { changed: (name, has) => changes.push([name, has]) });
  const file = () => (existsSync(join(directory, keySecret("claude"))) ? readFileSync(join(directory, keySecret("claude")), "utf8") : undefined);
  return { values, file, changes, launched: () => launched, stage: () => stageSignins(values, [claudePet], [claudeKey]) };
}

test("a Claude token that runs out across a slow apply is never written: dropped at the commit, and exactly one renewal starts after it; across a failed reload, none", async () => {
  // A renewal failed a moment ago (its backoff runs 5 min), the token has 1.2 s left, the apply takes 1.65 s.
  const committed = await claudeRig(1200, { backoff: true });
  const staged = await committed.stage();
  expect([...staged.tokens]).toEqual([["claude", "sk-ant-oat01-old"]]);
  await Bun.sleep(1650);
  expect(committed.launched()).toBe(0);
  staged.commit();
  // Ran out before the commit: not written, not in force.
  expect([committed.file(), committed.values.hasToken("claude")]).toEqual(["", false]);
  await waitFor(() => committed.file() === "sk-ant-oat01-new", 4000);
  await Bun.sleep(1200);
  expect(committed.launched()).toBe(1);
  committed.values.stop();
  const cancelled = await claudeRig(1200, { backoff: true });
  const failed = await cancelled.stage();
  await Bun.sleep(1650);
  failed.cancel();
  await Bun.sleep(1500);
  expect(cancelled.launched()).toBe(0);
  cancelled.values.stop();
}, 20_000);

test("a key's token in force is withdrawn as it runs out (its expiresAt), whatever its keeper's timers: the gateway's file emptied, said and told; one run out already when published is none", async () => {
  const lines: string[] = [];
  const changes: [string, boolean][] = [];
  let lifetime = 300;
  const directory = tempDir();
  const values = new SourceValues({
    directory, sources: () => [], mark: () => {}, log: { info: () => {}, warn: () => {}, error: (text) => lines.push(text) },
    keySources: [{ id: SOURCE, keep: (_generation, refs, out) => { out.publish(refs[0]!, "eyJ-short-lived", Date.now() + lifetime); }, stop: () => {} }],
    changed: (name, has) => changes.push([name, has]),
  });
  const staged = await stageSignins(values, [pet], [key]);
  expect([...staged.tokens]).toEqual([["codex", "eyJ-short-lived"]]);
  staged.commit();
  expect([values.hasToken("codex"), readFileSync(join(directory, keySecret("codex")), "utf8")]).toEqual([true, "eyJ-short-lived"]);
  await waitFor(() => !values.hasToken("codex"), 2000);
  expect(readFileSync(join(directory, keySecret("codex")), "utf8")).toBe("");
  expect(lines).toEqual(["key codex: token withdrawn: bots on key codex get no answers until it is renewed or signed in again"]);
  expect(changes).toEqual([["codex", true], ["codex", false]]);
  lifetime = -1;
  const late = await stageSignins(values, [pet], [key]);
  expect([...late.tokens]).toEqual([]);
  values.stop();
});

test("the first-look rule through SourceValues: a Claude token that becomes due while its reload is pending is not renewed before the commit, nor ever once that reload failed", async () => {
  const rig = await claudeRig(90 * 60_000 + 1200);
  const staged = await rig.stage();
  await Bun.sleep(1650);
  staged.cancel();
  await Bun.sleep(1500);
  expect(rig.launched()).toBe(0);
  rig.values.stop();
}, 15_000);

test("a commit stops the keeper it replaces, never its own; a cancel stops its own, never the one in force", async () => {
  const sessions: { stopped: boolean }[] = [];
  const keeper = async (options: KeeperOptions) => {
    const session = { stopped: false };
    sessions.push(session);
    await options.onToken("codex", `eyJ-token-${sessions.length}`);
    return { stop() { session.stopped = true; } };
  };
  const values = signinValues(tempDir(), new Map([[SOURCE, keeper]]));
  (await stageSignins(values, [pet], [key])).commit();
  (await stageSignins(values, [pet], [key])).commit();
  await tick();
  expect(sessions.map(({ stopped }) => stopped)).toEqual([true, false]);
  (await stageSignins(values, [pet], [key])).cancel();
  await tick();
  expect(sessions.map(({ stopped }) => stopped)).toEqual([true, false, true]);
  values.stop();
  expect(sessions.map(({ stopped }) => stopped)).toEqual([true, true, true]);
});

test("a key file that can't be written at the commit leaves the new generation and its keeper in force: said, tried again, and its keeper's refresh reaches the file once it can", async () => {
  const directory = tempDir();
  const sessions: { options: KeeperOptions; stopped: boolean }[] = [];
  const keeper = async (options: KeeperOptions) => {
    const session = { options, stopped: false };
    sessions.push(session);
    await options.onToken("codex", `eyJ-token-${sessions.length}`);
    return { stop() { session.stopped = true; } };
  };
  const lines: string[] = [];
  const values = new SourceValues({ directory, sources: () => [], mark: () => {}, log: { info: () => {}, warn: (text) => lines.push(text), error: () => {} }, keySources: [keeperSource(SOURCE, keeper, "harness codex-app-server")], writeRetryMs: { base: 400, max: 400 } });
  const file = () => readFileSync(join(directory, keySecret("codex")), "utf8");
  (await stageSignins(values, [pet], [key])).commit();
  expect(file()).toBe("eyJ-token-1");
  const next = await stageSignins(values, [pet], [key]);
  // The gateway has the new rules (a reconcile that succeeded); the commit's own write fails.
  const blocker = join(directory, `.${keySecret("codex")}.tmp`);
  mkdirSync(blocker, { recursive: true });
  try {
    expect(() => next.commit()).not.toThrow();
    await tick();
    expect(sessions.map(({ stopped }) => stopped)).toEqual([true, false]);
    expect([values.hasToken("codex"), values.tokens()]).toEqual([true, ["eyJ-token-2"]]);
    expect(values.warnings()).toEqual(["key codex: the gateway's copy of its token could not be written: tried again until it can"]);
    expect(lines).toContain("key codex: the gateway's copy of its token could not be written: tried again until it can");
    expect(file()).toBe("eyJ-token-1");
  } finally { rmSync(blocker, { recursive: true, force: true }); }
  // Tried again on its own once it can.
  await waitFor(() => file() === "eyJ-token-2", 3000);
  expect(values.warnings()).toEqual([]);
  // Its keeper, in force, still publishes.
  await sessions[1]!.options.onToken("codex", "eyJ-refreshed");
  expect(file()).toBe("eyJ-refreshed");
  values.stop();
});

test("a key source turned off: its token in force is refused (source-off) and goes nowhere new; at the next reload it is told nothing, its keeper ends, its file is emptied", async () => {
  let on = true;
  const sessions: { options: KeeperOptions; stopped: boolean }[] = [];
  const keeper = async (options: KeeperOptions) => {
    const session = { options, stopped: false };
    sessions.push(session);
    await options.onToken("codex", "eyJ-live-token");
    return { stop() { session.stopped = true; } };
  };
  const directory = tempDir();
  const source = keeperSource(SOURCE, keeper, "harness codex-app-server");
  const values = new SourceValues({ directory, sources: () => [], mark: () => {}, log: { info: () => {}, warn: () => {} }, keySources: [{ ...source, active: () => on }] });
  (await stageSignins(values, [pet], [key])).commit();
  await tick();
  expect(outlook(values, "codex")).toEqual({});
  on = false;
  expect(outlook(values, "codex")).toEqual({ ended: "source-off" });
  // What its keeper publishes now goes nowhere.
  await sessions[0]!.options.onToken("codex", "eyJ-after-off");
  expect(readFileSync(join(directory, keySecret("codex")), "utf8")).toBe("eyJ-live-token");
  expect(values.tokens()).toEqual(["eyJ-live-token"]);
  const next = await stageSignins(values, [pet], [key]);
  expect([sessions.length, sessions[0]!.stopped]).toEqual([1, true]);
  next.commit();
  expect(readFileSync(join(directory, keySecret("codex")), "utf8")).toBe("");
  expect(outlook(values, "codex")).toEqual({ ended: "source-off" });
  values.stop();
});

test("a cancelled generation never changes what requests are told: the key in force stays ended through a pending token and a stale renewal; a ref of another account is refused", async () => {
  const keyed = recordingSource(SOURCE);
  const values = new SourceValues({ directory: tempDir(), sources: () => [], log: { info: () => {}, warn: () => {} }, mark: () => {}, keySources: [keyed.source] });
  const ref = { target: "key" as const, key: "codex", account: "account" };
  (await stageSignins(values, [pet], [key])).commit();
  keyed.keeps[0]!.out.ended(ref);
  expect(outlook(values, "codex")).toEqual({ ended: true });
  const pending = await stageSignins(values, [pet], [key]);
  keyed.keeps[1]!.out.publish(ref, "eyJ-pending");
  keyed.keeps[1]!.out.renewing(ref, new Promise<void>(() => {}));
  // Still pending: the one in force is what requests are told.
  expect(outlook(values, "codex")).toEqual({ ended: true });
  pending.cancel();
  keyed.keeps[1]!.out.renewing(ref, new Promise<void>(() => {}));
  expect([outlook(values, "codex"), values.hasEnded("codex")]).toEqual([{ ended: true }, true]);
  // The same key, another account: not what it was handed.
  keyed.keeps[0]!.out.publish({ target: "key", key: "codex", account: "someone-else" }, "eyJ-other-account");
  expect(values.tokens()).toEqual([]);
  values.stop();
});

test("a renewal the generation in force has under way is carried into its successor for the same key and account (requests still held), never to another account; a file copy that is not a current token is none", async () => {
  const keyed = recordingSource(SOURCE);
  const values = new SourceValues({ directory: tempDir(), sources: () => [], log: { info: () => {}, warn: () => {} }, mark: () => {}, keySources: [keyed.source] });
  const ref = { target: "key" as const, key: "codex", account: "account" };
  (await stageSignins(values, [pet], [key])).commit();
  keyed.keeps[0]!.out.renewing(ref, new Promise<void>(() => {}));
  expect("renewal" in outlook(values, "codex")).toBe(true);
  // Handed over to the next generation, same key and account: still held.
  (await stageSignins(values, [pet], [key])).commit();
  expect("renewal" in outlook(values, "codex")).toBe(true);
  // The key now names another account: the old account's renewal holds nothing.
  const other = { ...key, value: "codex-chatgpt:other" };
  (await stageSignins(values, [pet], [other])).commit();
  expect(outlook(values, "codex")).toEqual({});
  // What the gateway found in the file is used only while it is a current token of the generation in force.
  keyed.keeps[2]!.out.publish({ target: "key", key: "codex", account: "other" }, "eyJ-current");
  expect(values.outlook(keySecret("codex"), undefined, undefined, "eyJ-current")).toEqual({});
  expect(values.outlook(keySecret("codex"), undefined, undefined, "eyJ-stale-copy")).toEqual({ none: true });
  keyed.keeps[2]!.out.withdraw({ target: "key", key: "codex", account: "other" });
  expect(values.outlook(keySecret("codex"), undefined, undefined, "eyJ-current")).toEqual({ none: true });
  values.stop();
});

test("M5 (P6.8a review): key files a publication is about to write are checked again after its awaits: a token withdrawn meanwhile is written empty, a pasted key's value as it is", async () => {
  const dir = tempDir();
  const sessions: KeeperOptions[] = [];
  const refresh = async (options: KeeperOptions) => { sessions.push(options); await options.onToken("codex", "host-token"); return { stop() {} }; };
  const manager = signinValues(join(dir, "secrets"), new Map([[SOURCE, refresh]]));
  const first = await stageSignins(manager, [pet], [key]);
  const snapshot = { ...first.credentials([pet]).secrets, [keySecret("pasted")]: "sk-ant-api03-pasted" };
  expect(manager.revalidate(snapshot)[keySecret("codex")]).toBe("host-token");
  // Withdrawn between the snapshot and the network's write (a revoked life's rebind, here its keeper's withdrawal).
  await sessions[0]!.onToken("codex", undefined);
  expect(manager.revalidate(snapshot)).toEqual({ [keySecret("codex")]: "", [keySecret("pasted")]: "sk-ant-api03-pasted" });
});

test("P6.8b request binding: a stored source's key is told with its life; asked again with that binding after the key's life changed (signed in again), it is `moved`, never served the successor's value", async () => {
  const claudeKey = { name: "claude", provider: "anthropic" as const, value: "claude-signin:org-1" };
  const claudeUse = keyUse(claudeCodeTmux, claudeKey.provider, claudeKey.value);
  if ("problem" in claudeUse) throw new Error(claudeUse.problem);
  const claudePet: PlacedPet = { house: "work", pet: "sibling", agent: claudeCodeTmux, key: "claude", keyUse: claudeUse, model: "opus" };
  let life = "L1";
  const values = new SourceValues({
    directory: tempDir(), sources: () => [], mark: () => {}, log: { info: () => {}, warn: () => {}, error: () => {} },
    keySources: [{ id: "claude-signin", keep: (_generation, refs, out) => { for (const ref of refs) out.publish({ ...ref, rev: 1 } as KeyRef, `sk-ant-oat01-token-of-${life}`); }, stop: () => {} }],
    keyLives: {
      stored: (id) => id === "claude-signin",
      life: () => life,
      current: (_source, _key, given) => given === life,
      publishable: (_source, _key, given, rev) => given === life && rev === 1,
      holds: () => true,
    },
  });
  const staged = await stageSignins(values, [claudePet], [claudeKey]);
  staged.commit();
  const file = keySecret("claude");
  expect(values.outlook(file, undefined, undefined, "sk-ant-oat01-token-of-L1")).toEqual({ life: "L1" });
  expect(values.outlook(file, undefined, "L1", "sk-ant-oat01-token-of-L1")).toEqual({ life: "L1" });
  // Signed in again: another life. A request bound to L1 is moved (503, tried again); one bound to L2 is told as usual.
  life = "L2";
  expect(values.outlook(file, undefined, "L1", "sk-ant-oat01-token-of-L1")).toEqual({ moved: true });
  expect("moved" in values.outlook(file, undefined, "L2")).toBe(false);
  values.stop();
});

test("GPT M6: a stored source's key with no source registered for it (its plugin missing, or a local copy in its place) is refused as unavailable at once, never told to wait", async () => {
  const claudeKey = { name: "claude", provider: "anthropic" as const, value: "claude-signin:org-1" };
  const claudeUse = keyUse(claudeCodeTmux, claudeKey.provider, claudeKey.value);
  if ("problem" in claudeUse) throw new Error(claudeUse.problem);
  const claudePet: PlacedPet = { house: "work", pet: "sibling", agent: claudeCodeTmux, key: "claude", keyUse: claudeUse, model: "opus" };
  const values = new SourceValues({
    directory: tempDir(), sources: () => [], mark: () => {}, log: { info: () => {}, warn: () => {}, error: () => {} },
    keySources: [],
    keyLives: { stored: (id) => id === "claude-signin", life: () => "L1", current: () => true, publishable: () => true, holds: () => true },
  });
  (await stageSignins(values, [claudePet], [claudeKey])).commit();
  expect(values.outlook(keySecret("claude"))).toEqual({ ended: "source-off" });
  values.stop();
});

/** A stored sign-in's key through `SourceValues`, its keeper's out in hand, the life's revision and check state settable. */
async function storedKey() {
  const claudeKey = { name: "claude", provider: "anthropic" as const, value: "claude-signin:org-1" };
  const claudeUse = keyUse(claudeCodeTmux, claudeKey.provider, claudeKey.value);
  if ("problem" in claudeUse) throw new Error(claudeUse.problem);
  const claudePet: PlacedPet = { house: "work", pet: "sibling", agent: claudeCodeTmux, key: "claude", keyUse: claudeUse, model: "opus" };
  const lines: string[] = [];
  const state = { rev: 1, checking: false };
  let out!: SourceOut;
  let ref!: KeyRef;
  const values = new SourceValues({
    directory: tempDir(), sources: () => [], mark: () => {},
    log: { info: (text) => lines.push(`INFO ${text}`), warn: (text) => lines.push(`WARN ${text}`), error: (text) => lines.push(`ERROR ${text}`) },
    keySources: [{ id: "claude-signin", keep: (_generation, refs, given) => { out = given; ref = refs[0]!; out.publish({ ...ref, rev: state.rev } as KeyRef, "sk-ant-oat01-token-1"); }, stop: () => {} }],
    keyLives: {
      stored: (id) => id === "claude-signin",
      life: () => "L1",
      current: (_source, _key, given) => given === "L1",
      publishable: (_source, _key, given, at) => given === "L1" && at === state.rev,
      holds: () => true,
      checking: () => state.checking,
    },
  });
  (await stageSignins(values, [claudePet], [claudeKey])).commit();
  await tick();
  expect(values.hasToken("claude")).toBe(true);
  const at = () => ({ ...ref, rev: state.rev } as KeyRef);
  return { values, lines, state, out: () => out, at };
}
const WITHDRAWN_INFO = "INFO key claude: token withdrawn while its sign-in is renewed; bots on key claude wait for the renewed one";
const WITHDRAWN_ERROR = "ERROR key claude: token withdrawn: bots on key claude get no answers until it is renewed or signed in again";

test("m1: a renewal's candidate entering withdraws the token at info, and its promoted token coming back says nothing more; a key waiting for its check is told so (m2)", async () => {
  const k = await storedKey();
  const renewal = Promise.withResolvers<void>();
  k.out().renewing(k.at(), renewal.promise);
  // The candidate enters: the life is withheld for its check and its revision moves.
  k.state.checking = true;
  k.state.rev = 2;
  k.values.rebind("claude-signin", "claude");
  expect(k.values.hasToken("claude")).toBe(false);
  expect(k.lines).toEqual([WITHDRAWN_INFO]);
  // Meanwhile the gateway says the renewed sign-in waits for its check, never "being renewed".
  expect(k.values.outlook(keySecret("claude"), AbortSignal.abort())).toEqual({ life: "L1", checking: true });
  // Promoted: the token is back before the renewal settles; nothing more is said.
  k.state.checking = false;
  k.state.rev = 3;
  k.out().publish(k.at(), "sk-ant-oat01-token-2");
  renewal.resolve();
  await tick();
  expect(k.values.outlook(keySecret("claude"), undefined, undefined, "sk-ant-oat01-token-2")).toEqual({ life: "L1" });
  expect(k.lines).toEqual([WITHDRAWN_INFO]);
  expect(k.lines.join("\n")).not.toContain("sk-ant");
  k.values.stop();
});

test("m1 (gate review): a handoff whose renewal settles with no token back is an error after all; a withdrawal that isn't a candidate's entry is an error at once, renewal or not", async () => {
  // The renewal settles with its candidate still waiting (its check failed): the key really has no token.
  const left = await storedKey();
  const renewal = Promise.withResolvers<void>();
  left.out().renewing(left.at(), renewal.promise);
  left.state.checking = true;
  left.state.rev = 2;
  left.values.rebind("claude-signin", "claude");
  expect(left.lines).toEqual([WITHDRAWN_INFO]);
  renewal.resolve();
  await tick();
  expect(left.lines).toEqual([WITHDRAWN_INFO, WITHDRAWN_ERROR]);
  left.values.stop();
  // A revision moving for anything else (no check waiting) during a renewal: an error at once.
  const moved = await storedKey();
  moved.out().renewing(moved.at(), new Promise<void>(() => {}));
  moved.state.rev = 2;
  moved.values.rebind("claude-signin", "claude");
  expect(moved.lines).toEqual([WITHDRAWN_ERROR]);
  moved.values.stop();
  // The source's own withdrawal during a renewal (it lost the token): an error at once.
  const lost = await storedKey();
  lost.out().renewing(lost.at(), new Promise<void>(() => {}));
  lost.out().withdraw(lost.at());
  expect(lost.lines).toEqual([WITHDRAWN_ERROR]);
  lost.values.stop();
});

test("m1 (gate review, GPT's repro): a token that runs out while its renewal's exchange hangs, the exchange then failing, is said as an error when it runs out", async () => {
  const k = await storedKey();
  // Republished with an end 80 ms from now, then a renewal that is still under way when it comes.
  k.out().publish(k.at(), "sk-ant-oat01-token-ending", Date.now() + 80);
  const renewal = Promise.withResolvers<void>();
  k.out().renewing(k.at(), renewal.promise);
  await Bun.sleep(200);
  expect(k.values.hasToken("claude")).toBe(false);
  expect(k.lines).toEqual([WITHDRAWN_ERROR]);
  renewal.resolve(); // the exchange failed: nothing more to say here (its keeper says the failure)
  await tick();
  expect(k.lines).toEqual([WITHDRAWN_ERROR]);
  k.values.stop();
});

test("P6.8b r4 M1: a renewal whose source stopped waiting for its value ('publishing') lets no new request wait, and each one held already keeps its own bound for the token", async () => {
  const k = await storedKey();
  k.out().withdraw(k.at());
  const renewal = Promise.withResolvers<void | "publishing">();
  k.out().renewing(k.at(), renewal.promise);
  // A request held just before the source's shared wait runs out, its own hold's bound still ahead.
  const hold = new AbortController();
  const held = k.values.outlook(keySecret("claude"), hold.signal) as { renewal?: Promise<void> };
  expect(held.renewal).toBeDefined();
  let over = false;
  void held.renewal!.then(() => { over = true; });
  renewal.resolve("publishing");
  await tick();
  // Still waiting: the token may come; a stop no longer waits for it; a request coming now is not held for it.
  expect(over).toBe(false);
  let quiet = false;
  void k.values.settled().then(() => { quiet = true; });
  await tick();
  expect(quiet).toBe(true);
  expect("renewal" in k.values.outlook(keySecret("claude"), new AbortController().signal)).toBe(false);
  // The token comes within the request's own bound: it goes on with it.
  k.state.rev = 2;
  k.out().publish(k.at(), "sk-ant-oat01-token-2");
  await tick();
  expect(over).toBe(true);
  expect(k.values.hasToken("claude")).toBe(true);
  // One that never comes: its own bound ends the wait.
  k.out().withdraw(k.at());
  const again = Promise.withResolvers<void | "publishing">();
  k.out().renewing(k.at(), again.promise);
  const bound = new AbortController();
  const late = k.values.outlook(keySecret("claude"), bound.signal) as { renewal?: Promise<void> };
  let lateOver = false;
  void late.renewal!.then(() => { lateOver = true; });
  again.resolve("publishing");
  await tick();
  expect(lateOver).toBe(false);
  bound.abort();
  await tick();
  expect(lateOver).toBe(true);
  // The last waiter gone, no record is left behind (round 1, GPT minor).
  expect((k.values as unknown as { keyRenewals: Map<string, unknown> }).keyRenewals.has("claude")).toBe(false);
  // A renewal that settles plainly (its outcome, no value to come) lets its requests go at once, as before.
  const plain = Promise.withResolvers<void | "publishing">();
  k.out().renewing(k.at(), plain.promise);
  const request = k.values.outlook(keySecret("claude"), new AbortController().signal) as { renewal?: Promise<void> };
  let plainOver = false;
  void request.renewal!.then(() => { plainOver = true; });
  plain.resolve();
  await tick();
  expect(plainOver).toBe(true);
  k.values.stop();
});

test("round 1 (Opus M2, GPT M4): 'publishing' follows the renewal's current generation: a reload committed during the renewal still keeps a held request waiting for its own bound; a later plain settle lets it go (Opus m4)", async () => {
  const claudeKey = { name: "claude", provider: "anthropic" as const, value: "claude-signin:org-1" };
  const claudeUse = keyUse(claudeCodeTmux, claudeKey.provider, claudeKey.value);
  if ("problem" in claudeUse) throw new Error(claudeUse.problem);
  const claudePet: PlacedPet = { house: "work", pet: "sibling", agent: claudeCodeTmux, key: "claude", keyUse: claudeUse, model: "opus" };
  const outs: SourceOut[] = [];
  let ref!: KeyRef;
  const values = new SourceValues({
    directory: tempDir(), sources: () => [], mark: () => {}, log: { info: () => {}, warn: () => {}, error: () => {} },
    keySources: [{ id: "claude-signin", keep: (_generation, refs, given) => { outs.push(given); ref = refs[0]!; if (outs.length === 1) given.publish({ ...ref, rev: 1 } as KeyRef, "sk-ant-oat01-token-1"); }, stop: () => {} }],
    keyLives: { stored: (id) => id === "claude-signin", life: () => "L1", current: (_s, _k, given) => given === "L1", publishable: (_s, _k, given, at) => given === "L1" && at === 1, holds: () => true, checking: () => false },
  });
  (await stageSignins(values, [claudePet], [claudeKey])).commit();
  await tick();
  const at = () => ({ ...ref, rev: 1 } as KeyRef);
  outs[0]!.withdraw(at());
  const renewal = Promise.withResolvers<void | "publishing">();
  outs[0]!.renewing(at(), renewal.promise);
  // A reload commits while the renewal is under way: the renewal moves into its successor.
  (await stageSignins(values, [claudePet], [claudeKey])).commit();
  await tick();
  const held = values.outlook(keySecret("claude"), new AbortController().signal) as { renewal?: Promise<void> };
  expect(held.renewal).toBeDefined();
  let over = false;
  void held.renewal!.then(() => { over = true; });
  renewal.resolve("publishing");
  await tick();
  expect(over).toBe(false);
  // Another renewal of the generation in force that settles plainly has its outcome: the held request hears it at once.
  const plain = Promise.withResolvers<void | "publishing">();
  outs.at(-1)!.renewing(at(), plain.promise);
  plain.resolve();
  await tick();
  expect(over).toBe(true);
  values.stop();
});

test("round 1 (Opus m4): a renewal of the generation in force that settles plainly after another's 'publishing' has its outcome: a held request hears it at once", async () => {
  const k = await storedKey();
  k.out().withdraw(k.at());
  const first = Promise.withResolvers<void | "publishing">();
  const second = Promise.withResolvers<void | "publishing">();
  k.out().renewing(k.at(), first.promise);
  k.out().renewing(k.at(), second.promise);
  const held = k.values.outlook(keySecret("claude"), new AbortController().signal) as { renewal?: Promise<void> };
  let over = false;
  void held.renewal!.then(() => { over = true; });
  first.resolve("publishing");
  await tick();
  expect(over).toBe(false);
  second.resolve();
  await tick();
  expect(over).toBe(true);
  k.values.stop();
});
