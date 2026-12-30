import { describe, expect, test } from "bun:test";
import { secretBinding } from "../../src/app/scout-secret-access";
import { claudeCodeTmux, withClaudeCode } from "../plugins/claude-code-kit";
import { keptSecrets, placedOrRefused, placeEffective, placePets, readiness, subscriptionOf, withHeldWorkspaces, type Agents, type LastGood } from "../../src/app/agents";
import { petKeys } from "../../src/app/keys";
import type { AgentAdapter } from "../../src/core/agent";
import type { AgentKey } from "../../src/core/keys";
import type { Household, Pet } from "../../src/core/household";
import { HouseholdError } from "../../src/core/errors";
import type { ResourceNeed } from "../../src/core/resource-state";
import { fakeSourceUse } from "../helpers";

// A harness of the test's own, built on a real adapter for what placing does not look at.
const base = claudeCodeTmux;
const fake: AgentAdapter = {
  ...base,
  name: "fake",
  models: ["small", "big"],
  defaultModel: "small",
  acceptsModel: undefined,
  acceptsReasoningEffort: (model, effort) => model === "big" && effort === "high",
  modelOptions: (model) => ({ id: model, label: model, ...(model === "big" ? { supportedReasoningEfforts: [{ reasoningEffort: "high", description: "Thorough" }] } : {}) }),
  modes: { options: [{ id: "careful", label: "Careful" }, { id: "free", label: "Free" }], default: "careful" },
  settings: [{ key: "speed", label: "Speed", defaultLabel: "Slow", options: [{ id: "slow", label: "Slow" }, { id: "fast", label: "Fast" }] }],
};
const agents: Agents = new Map([[fake.name, fake]]);
const keys: AgentKey[] = [
  { name: "claude", provider: "anthropic", value: "sk-ant-oat01-fixture" },
  { name: "openai", provider: "openai", value: "sk-fixture" },
  { name: "home-only", provider: "anthropic", value: "sk-ant-oat01-fixture", houses: ["home"] },
  { name: "garbled", provider: "anthropic", value: "not-a-key" },
];
const good: Pet = { name: "good", agent: "fake", key: "claude" };

const household = (...pets: Pet[]): Pick<Household, "houses" | "keys"> => ({
  keys,
  houses: [{ name: "work", network: { kind: "allowlist", allow: [] }, pets, people: { owners: [] }, channels: [] }],
});

test("every bot placed: none unavailable", () => {
  const { placed, unavailable } = placePets(agents, household(good, { ...good, name: "other", model: "big", reasoningEffort: "high", mode: "free", settings: { speed: "fast" } }));
  expect(placed.map(({ pet, model }) => ({ pet, model }))).toEqual([{ pet: "good", model: "small" }, { pet: "other", model: "big" }]);
  expect(unavailable).toEqual([]);
});

test("a bot that cannot run is unavailable, with what it needs and why, for each cause", () => {
  const cases: [Pet, ResourceNeed, string][] = [
    [{ name: "b", agent: "gone", key: "claude" }, "harness", "unknown harness 'gone' (known harnesses: fake)"],
    [{ name: "b", agent: "fake", key: "claude", model: "huge" }, "model", "unknown model 'huge' for harness fake (its models: small, big)"],
    [{ name: "b", agent: "fake", key: "claude", model: "big", reasoningEffort: "turbo" }, "reasoning effort", "unsupported reasoning effort 'turbo' for model 'big' of harness fake (its efforts: high)"],
    [{ name: "b", agent: "fake", key: "claude", reasoningEffort: "high" }, "reasoning effort", "unsupported reasoning effort 'high' for model 'small' of harness fake: leave reasoningEffort out"],
    [{ name: "b", agent: "fake", key: "claude", mode: "wild" }, "permission mode", "unknown mode 'wild' for harness fake (its modes: careful, free)"],
    [{ name: "b", agent: "fake", key: "claude", settings: { color: "red" } }, "settings", "unknown setting 'color' for harness fake (its settings: speed)"],
    [{ name: "b", agent: "fake", key: "claude", settings: { speed: "warp" } }, "settings", "unknown value 'warp' for setting 'speed' of harness fake (its values: slow, fast)"],
    [{ name: "b", agent: "fake" }, "key", "no key: name the key it runs on (key:; one of: claude, garbled)"],
    [{ name: "b", agent: "fake", key: "nope" }, "key", "unknown key 'nope' (one of: claude, garbled)"],
    // No harness here takes openai keys: said as of a provider none takes (never by the name the file holds).
    [{ name: "b", agent: "fake", key: "openai" }, "key", "key 'openai' is of a provider no harness of this Household takes"],
    [{ name: "b", agent: "fake", key: "home-only" }, "key", "key 'home-only' is not for workspace 'work' (its workspaces: home)"],
    [{ name: "b", agent: "fake", key: "garbled" }, "key", "key 'garbled': not a key Claude Code runs on: Claude sign-in (sign in through Household: `house key signin claude-signin <name>`, or Sign in on the admin's Keys page), subscription (sk-ant-oat…, from `claude setup-token`) or API key (sk-ant-api…)"],
  ];
  for (const [pet, needs, reason] of cases) {
    expect(placePets(agents, household(pet))).toEqual({ placed: [], unavailable: [{ house: "work", pet: "b", state: { kind: "unavailable", needs, reason } }] });
  }
  // Without modes or settings of its own, a harness says so.
  const plain: Agents = new Map([["fake", { ...fake, modes: undefined, settings: undefined }]]);
  expect(placePets(plain, household({ ...good, mode: "free" })).unavailable[0]!.state).toEqual({ kind: "unavailable", needs: "permission mode", reason: "harness fake has no permission modes: leave mode out" });
  expect(placePets(plain, household({ ...good, settings: { speed: "fast" } })).unavailable[0]!.state).toEqual({ kind: "unavailable", needs: "settings", reason: "harness fake has no settings: leave settings out" });
});

test("several bots unavailable: each listed, in the config's order, not only the first", () => {
  const { placed, unavailable } = placePets(agents, household({ name: "a", agent: "gone", key: "claude" }, { name: "b", agent: "fake" }, { name: "c", agent: "fake", key: "claude", model: "huge" }));
  expect(placed).toEqual([]);
  expect(unavailable.map(({ pet, state }) => [pet, state.kind === "unavailable" && state.needs])).toEqual([["a", "harness"], ["b", "key"], ["c", "model"]]);
});

test("mixed: the bots that can run are placed, the others listed unavailable, across workspaces", () => {
  const both: Pick<Household, "houses" | "keys"> = {
    keys,
    houses: [
      { name: "work", network: { kind: "allowlist", allow: [] }, pets: [good, { name: "lost", agent: "gone", key: "claude" }], people: { owners: [] }, channels: [] },
      { name: "home", network: { kind: "allowlist", allow: [] }, pets: [{ ...good, key: "home-only" }, { name: "keyless", agent: "fake" }], people: { owners: [] }, channels: [] },
    ],
  };
  const { placed, unavailable } = placePets(agents, both);
  expect(placed.map(({ house, pet, key }) => `${house}/${pet} on ${key}`)).toEqual(["work/good on claude", "home/good on home-only"]);
  expect(unavailable.map(({ house, pet, state }) => `${house}/${pet} needs ${state.needs}`)).toEqual(["work/lost needs harness", "home/keyless needs key"]);
});

test("the callers still refuse any unavailable bot with the error of before, word for word, naming every one", () => {
  const all = placePets(agents, household(good));
  expect(placedOrRefused(all)).toBe(all.placed);
  const refuse = (...pets: Pet[]) => { try { placedOrRefused(placePets(agents, household(...pets))); } catch (error) { return error; } return undefined; };
  const one = refuse(good, { name: "lost", agent: "gone", key: "claude" });
  expect(one).toBeInstanceOf(HouseholdError);
  expect((one as Error).message).toBe("bot work/lost: unknown harness 'gone' (known harnesses: fake)");
  const several = refuse({ name: "lost", agent: "gone", key: "claude" }, good, { name: "keyless", agent: "fake" });
  expect(several).toBeInstanceOf(HouseholdError);
  expect((several as Error).message).toBe("bot work/lost: unknown harness 'gone' (known harnesses: fake)\nbot work/keyless: no key: name the key it runs on (key:; one of: claude, garbled)");
});

describe("placing bot by bot (placeEffective)", () => {
  const last = (model: string, reasoningEffort?: string): LastGood => ({ harness: "fake", model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) });
  const lastOf = (good: Record<string, LastGood>) => (_house: string, pet: string) => good[pet];

  test("a bad model runs on the last working one, everything else as configured now, the problem kept to show", () => {
    const pet: Pet = { name: "b", agent: "fake", key: "claude", model: "huge", mode: "free", settings: { speed: "fast" } };
    const { placed, unavailable, onLast } = placeEffective(agents, household(pet), new Map(), lastOf({ b: last("big") }));
    expect(unavailable).toEqual([]);
    expect(placed.map(({ pet, model, mode, settings, key }) => ({ pet, model, mode, settings, key }))).toEqual([{ pet: "b", model: "big", mode: "free", settings: { speed: "fast" }, key: "claude" }]);
    expect(onLast).toEqual([{ house: "work", pet: "b", state: { kind: "unavailable", needs: "model", reason: "unknown model 'huge' for harness fake (its models: small, big)" } }]);
  });

  test("a bad reasoning effort runs on the last working one; a bad model then effort takes both, nothing else", () => {
    const effort = placeEffective(agents, household({ name: "b", agent: "fake", key: "claude", model: "big", reasoningEffort: "turbo" }), new Map(), lastOf({ b: last("big", "high") }));
    expect(effort.placed.map(({ model, reasoningEffort }) => ({ model, reasoningEffort }))).toEqual([{ model: "big", reasoningEffort: "high" }]);
    expect(effort.onLast[0]!.state.needs).toBe("reasoning effort");
    // The effort the config names does not fit the old model: the old model's (none: the native default) is taken.
    const both = placeEffective(agents, household({ name: "b", agent: "fake", key: "claude", model: "huge", reasoningEffort: "high" }), new Map(), lastOf({ b: last("small") }));
    expect(both.placed.map(({ model, reasoningEffort }) => ({ model, reasoningEffort: reasoningEffort ?? null }))).toEqual([{ model: "small", reasoningEffort: null }]);
  });

  test("a typo never brings back authority the owner changed: anything else wrong makes the bot unavailable", () => {
    const lastGood = lastOf({ b: last("big") });
    const cases: [Pet, ResourceNeed][] = [
      // A bad model hiding a key changed to one that does not resolve, a permission mode or settings tightened wrong.
      [{ name: "b", agent: "fake", key: "openai", model: "huge" }, "model"],
      [{ name: "b", agent: "fake", key: "claude", model: "huge", mode: "wild" }, "model"],
      [{ name: "b", agent: "fake", key: "claude", model: "huge", settings: { speed: "warp" } }, "model"],
      // What never falls back.
      [{ name: "b", agent: "fake", key: "claude", mode: "wild" }, "permission mode"],
      [{ name: "b", agent: "fake", key: "claude", settings: { speed: "warp" } }, "settings"],
      [{ name: "b", agent: "fake", key: "nope" }, "key"],
      [{ name: "b", agent: "gone", key: "claude", model: "big" }, "harness"],
    ];
    for (const [pet, needs] of cases) {
      const { placed, unavailable, onLast } = placeEffective(agents, household(pet), new Map(), lastGood);
      expect(placed).toEqual([]);
      expect(onLast).toEqual([]);
      expect(unavailable.map(({ state }) => state.needs)).toEqual([needs]);
    }
    // The last model of another harness is never taken; nor is there one for a bot that never ran.
    expect(placeEffective(agents, household({ name: "b", agent: "fake", key: "claude", model: "huge" }), new Map(), () => ({ harness: "other", model: "big" })).unavailable).toHaveLength(1);
    expect(placeEffective(agents, household({ name: "b", agent: "fake", key: "claude", model: "huge" })).unavailable).toHaveLength(1);
  });

  test("the sideworkers and scout runs of an unavailable bot are unavailable too, whatever their own harness", () => {
    const worker: Pet = { ...good, name: "w", sideworker: { parent: "lost", cwd: "/home/agent/repo" } };
    const { placed, unavailable } = placeEffective(agents, household(good, { name: "lost", agent: "gone", key: "claude" }, worker));
    expect(placed.map(({ pet }) => pet)).toEqual(["good"]);
    expect(unavailable.map(({ pet, state }) => [pet, state.needs, state.reason])).toEqual([["lost", "harness", "unknown harness 'gone' (known harnesses: fake)"], ["w", "bot", "its bot lost is unavailable"]]);
  });
});

describe("readiness from one snapshot of the sign-ins' tokens", () => {
  const signin = (withoutToken: "empty" | "refuse"): AgentAdapter => ({ ...fake, accepts: [fakeSourceUse("test-signin", { prefix: "sub:", account: (value) => value.slice(4), label: "Test sign-in" }, withoutToken)] });
  const placedOn = (agent: AgentAdapter, ...pets: Pet[]) => placePets(new Map([["fake", fake]]), household(...pets)).placed.map((pet) => ({ ...pet, agent, key: "sub" }));
  const withSub = [...keys, { name: "sub", provider: "anthropic", value: "sub:acct" } satisfies AgentKey];

  test("a bot on a sign-in its harness never runs without a token is unready without one, and its helpers with it", () => {
    const worker: Pet = { ...good, name: "w", sideworker: { parent: "good", cwd: "/home/agent/repo" } };
    // The sideworker's own key is a plain one: it is held for its bot all the same.
    const pets = [...placedOn(signin("refuse"), good), ...placePets(agents, household(worker)).placed];
    const none = readiness(pets, withSub, new Map());
    expect(none.ready).toEqual([]);
    expect(none.unready.map(({ pet, state }) => [pet, state.needs, state.reason])).toEqual([["good", "key", "key 'sub': Test sign-in is not signed in (no token)"], ["w", "bot", "its bot good is unavailable"]]);
    expect(readiness(pets, withSub, new Map([["sub", "token"]])).ready.map(({ pet }) => pet)).toEqual(["good", "w"]);
  });

  test("a sign-in placed with an empty credential, or a plain key, is always ready", () => {
    expect(readiness(placedOn(signin("empty"), good), withSub, new Map()).unready).toEqual([]);
    expect(readiness(placePets(agents, household(good)).placed, keys, new Map()).unready).toEqual([]);
  });
});

test("a held workspace runs none of its agents: each is unavailable, needing its workspace; the others are as placed", () => {
  const placed = [{ house: "work", pet: "sibling" }, { house: "home", pet: "cat" }] as never[];
  const effective = {
    placed,
    unavailable: [{ house: "work", pet: "chair", state: { kind: "unavailable" as const, needs: "model" as const, reason: "unknown model" } }],
    onLast: [{ house: "work", pet: "sibling", state: { kind: "unavailable" as const, needs: "model" as const, reason: "typo" } }],
    kept: [],
  };
  const held = withHeldWorkspaces(effective, new Map([["work", "an owner on telegram: wrong"]]));
  expect(held.placed).toEqual([{ house: "home", pet: "cat" }] as never[]);
  expect(held.onLast).toEqual([]);
  expect(held.unavailable.map(({ house, pet, state }) => `${house}/${pet}: ${state.needs}: ${state.reason}`).sort()).toEqual([
    "work/chair: workspace: an owner on telegram: wrong",
    "work/sibling: workspace: an owner on telegram: wrong",
  ]);
  expect(withHeldWorkspaces(effective, new Map())).toBe(effective);
});

test("a key of a provider no harness takes: its bots are unavailable, needing a key, it is never offered, and its value never reaches the gateway", () => {
  const gem: AgentKey = { name: "gem", provider: "gemini", value: "g-not-a-real-key" };
  const config = { ...household(good, { ...good, name: "on-gem", key: "gem" }), keys: [...keys, gem] };
  const { placed, unavailable } = placeEffective(agents, config);
  expect(placed.map(({ pet }) => pet)).toEqual(["good"]);
  // Said without the name its file holds; never among the keys a bot could run on.
  expect(unavailable).toEqual([{ house: "work", pet: "on-gem", state: { kind: "unavailable", needs: "key", reason: "key 'gem' is of a provider no harness of this Household takes" } }]);
  const gateway = petKeys(placed, config.keys);
  expect(JSON.stringify(gateway)).not.toContain(gem.value);
  expect(Object.values(gateway.secrets)).toEqual(["sk-ant-oat01-fixture"]);
  // Nor is it anyone's sign-in, whatever its value looks like.
  expect(subscriptionOf(withClaudeCode(), { provider: "gemini", value: "claude-signin:acct" })).toBeUndefined();
  expect(subscriptionOf(withClaudeCode(), { provider: "anthropic", value: "claude-signin:acct" })?.agent.name).toBe("claude-code-tmux");
  // A key of a provider a harness takes, but not this bot's, is said as before.
  expect(placeEffective(agents, household({ ...good, key: "openai" })).unavailable[0]!.state.reason).toBe("key 'openai' is of a provider no harness of this Household takes");
  expect(placeEffective(withClaudeCode(), household({ name: "x", key: "openai" })).unavailable[0]!.state.reason).toBe("key 'openai' is an openai key, and claude-code-tmux takes anthropic keys");
});

describe("kept as it is (p6-design.md §2.10)", () => {
  // A harness of a plugin that failed: installed, not on, failed (its breaker tripped).
  const failed: Agents = Object.assign(new Map([[fake.name, fake]]), {
    installed: () => [{ name: "plug", plugin: "plug", pluginLabel: "Plug", on: false, failed: true, problem: "5 errors nothing handled came from its code", providers: ["anthropic"], reservedEnv: [], envNames: [], files: {} }],
  });
  const onPlug: Pet = { name: "plugged", agent: "plug", key: "claude", model: "anything" };

  test("a bot whose harness's plugin failed is kept: neither placed nor unavailable, nothing of it judged; the bots on other harnesses, its helpers on them too, run on", () => {
    const helper: Pet = { ...good, name: "helper", sideworker: { parent: "plugged", cwd: "/home/agent" } } as Pet;
    const effective = placeEffective(failed, household(good, onPlug, helper));
    expect(effective.placed.map(({ pet }) => pet)).toEqual(["good", "helper"]);
    expect(effective.unavailable).toEqual([]);
    expect(effective.kept).toEqual([{ house: "work", pet: "plugged", label: "Plug", state: { kind: "kept", reason: "its harness, Plug, is not working (5 errors nothing handled came from its code)" } }]);
    // Turned off instead: unavailable, needing the plugin (its VM stopped), as before.
    const off: Agents = Object.assign(new Map([[fake.name, fake]]), { installed: () => [{ name: "plug", plugin: "plug", pluginLabel: "Plug", on: false, providers: ["anthropic"], reservedEnv: [], envNames: [], files: {} }] });
    const unplaced = placeEffective(off, household(good, onPlug));
    expect(unplaced.kept).toEqual([]);
    expect(unplaced.unavailable.map(({ pet, state }) => `${pet}: ${state.needs}`)).toEqual(["plugged: plugin"]);
  });

  test("a bot its harness's own judging threw on is kept, never unavailable; one it judges is placed", () => {
    let throws = 0;
    const judging: AgentAdapter = { ...fake, name: "judging", label: "Judging", models: ["small"], acceptsModel: (id) => { if (id === "odd") { throws++; return false; } return false; }, judgeFailures: () => throws };
    const agents: Agents = new Map([[judging.name, judging]]);
    const effective = placeEffective(agents, household({ ...good, agent: "judging" }, { ...good, name: "odd", agent: "judging", model: "odd" }, { ...good, name: "typo", agent: "judging", model: "typo" }));
    expect(effective.placed.map(({ pet }) => pet)).toEqual(["good"]);
    expect(effective.kept.map(({ pet, state }) => `${pet}: ${state.reason}`)).toEqual(["odd: its harness, Judging, is not working (what it describes failed as it judged this bot's settings)"]);
    expect(effective.unavailable.map(({ pet, state }) => `${pet}: ${state.needs}`)).toEqual(["typo: model"]);
  });

  test("a kept bot of a paused workspace is unavailable for its workspace, as its other bots are", () => {
    const held = withHeldWorkspaces(placeEffective(failed, household(good, onPlug)), new Map([["work", "an owner on telegram: wrong"]]));
    expect(held.kept).toEqual([]);
    expect(held.unavailable.map(({ pet, state }) => `${pet}: ${state.needs}`).sort()).toEqual(["good: workspace", "plugged: workspace"]);
  });
});

test("a kept bot keeps of its workspace secrets only those its config still gives it as they were: never one hidden from bots; a scout run only those still bound as approved and still allowed for scouts", () => {
  const placed = (secrets: { name: string; hosts?: unknown }[]) => secrets.map((each) => ({ name: each.name, hosts: [{ host: "api.example.com", port: 443 }], header: "authorization", env: `${each.name.toUpperCase()}_TOKEN`, placeholder: `household-${each.name}` }));
  const configured = (name: string, extra: Record<string, unknown> = {}) => ({ name, value: "v", hosts: [{ host: "api.example.com", port: 443 }], header: "authorization", env: `${name.toUpperCase()}_TOKEN`, ...extra });
  const last = { house: "work", pet: "kept", agent: fake, model: "small", key: "claude", keyUse: { kind: "API key", env: {}, wire: [] }, secrets: placed([{ name: "same" }, { name: "gone" }, { name: "moved" }, { name: "restricted" }]) } as unknown as Parameters<typeof keptSecrets>[0];
  const house = { name: "work", secrets: [configured("same"), configured("moved", { hosts: [{ host: "elsewhere.example.com", port: 443 }] }), configured("restricted", { onlyForCapabilities: ["meter"] })] } as unknown as Parameters<typeof keptSecrets>[1];
  expect(keptSecrets(last, house).map(({ name }) => name)).toEqual(["same"]);
  expect(keptSecrets(last, undefined)).toEqual([]);
  // A scout run: only the secrets it was approved with, still bound as they were (a hidden one too: scouts may use it).
  const bound = (name: string) => secretBinding(house!.secrets!.find((each) => each.name === name)!);
  const scout = { ...last, scout: { definition: "scout" }, secrets: last.secrets!.map((each) => ({ ...each, ...(["same", "restricted", "moved"].includes(each.name) ? { binding: each.name === "moved" ? "an-older-binding" : bound(each.name) } : {}) })) } as unknown as Parameters<typeof keptSecrets>[0];
  expect(keptSecrets(scout, house, () => true).map(({ name }) => name)).toEqual(["same", "restricted"]);
  // And only those its owner still lets scouts use now, as a fresh placement asks: one opted out of goes, bound or not;
  // with no such answer, none (fail closed).
  expect(keptSecrets(scout, house, (_house, secret) => secret.name !== "same").map(({ name }) => name)).toEqual(["restricted"]);
  expect(keptSecrets(scout, house)).toEqual([]);
});
