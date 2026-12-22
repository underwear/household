import { expect, test } from "bun:test";
import { knownAgents, placedOrRefused, placePets, type Agents } from "../../src/app/agents";
import type { AgentAdapter } from "../../src/core/agent";
import type { AgentKey } from "../../src/core/keys";
import type { Household, Pet } from "../../src/core/household";
import { HouseholdError } from "../../src/core/errors";
import type { ResourceNeed } from "../../src/core/resource-state";

// A harness of the test's own, built on a real adapter for what placing does not look at.
const base = knownAgents().get("claude-code-tmux")!;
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
    [{ name: "b", agent: "fake", key: "openai" }, "key", "key 'openai' is an openai key, and fake takes anthropic keys"],
    [{ name: "b", agent: "fake", key: "home-only" }, "key", "key 'home-only' is not for workspace 'work' (its workspaces: home)"],
    [{ name: "b", agent: "fake", key: "garbled" }, "key", "key 'garbled': not an Anthropic key: a Household sign-in (`house key claude`), a subscription token (sk-ant-oat01-…, from `claude setup-token`) or an API key (sk-ant-api03-…)"],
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
