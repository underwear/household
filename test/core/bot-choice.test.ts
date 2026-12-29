import { expect, test } from "bun:test";
import type { AgentModel } from "../../src/core/agent";
import { botChoice, botModelOptions, effortPicks, modelPicks, type BotHarness } from "../../src/core/onboarding";

/** A harness as setup reads it: two models, the second without efforts. */
const options = (model: string): AgentModel => (model === "big"
  ? { id: "big", label: "Big", defaultReasoningEffort: "medium", supportedReasoningEfforts: ["low", "medium", "high"].map((reasoningEffort) => ({ reasoningEffort, description: reasoningEffort })) }
  : { id: model, label: model });
const harness: BotHarness = {
  label: "Harness H",
  models: ["big", "small"],
  defaultModel: "big",
  modelOptions: options,
  acceptsReasoningEffort: (model, effort) => options(model).supportedReasoningEfforts?.some((each) => each.reasoningEffort === effort) ?? false,
};

test("the models setup offers: the harness's, in its order, each with its efforts and the one it uses unless told", () => {
  expect(botModelOptions(harness.models, options)).toEqual([
    { id: "big", label: "Big", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
    { id: "small", label: "small", efforts: [] },
  ]);
});

test("what setup writes: only what is not a default, so a bot left on them follows its harness's", () => {
  expect(botChoice(harness, {})).toEqual({});
  expect(botChoice(harness, { model: "big", reasoningEffort: "medium" })).toEqual({});
  // An effort of its own is written with the model it was chosen for (the harness's default may change later).
  expect(botChoice(harness, { model: null, reasoningEffort: "high" })).toEqual({ model: "big", reasoningEffort: "high" });
  expect(botChoice(harness, { model: "small" })).toEqual({ model: "small" });
});

test("a model the harness does not declare, or an effort its model does not take, is refused in words", () => {
  expect(botChoice(harness, { model: "huge" })).toEqual({ refused: "Harness H has no model 'huge': choose one of big, small" });
  expect(botChoice(harness, { model: "big", reasoningEffort: "max" })).toEqual({ refused: "model 'big' of Harness H takes no reasoning effort 'max': choose one of low, medium, high" });
  expect(botChoice(harness, { model: "small", reasoningEffort: "low" })).toEqual({ refused: "model 'small' of Harness H takes no reasoning effort: leave it out" });
});

test("the pickers: the default marked; a default that is none of the list, or no effort of the model's own, is a first choice that writes nothing", () => {
  const models = botModelOptions(harness.models, options);
  expect(modelPicks("big", models)).toEqual([{ value: "big", label: "Big", isDefault: true }, { value: "small", label: "small", isDefault: false }]);
  expect(modelPicks("auto", models)).toEqual([{ value: undefined, label: "Harness default (auto)", isDefault: true }, { value: "big", label: "Big", isDefault: false }, { value: "small", label: "small", isDefault: false }]);
  expect(effortPicks(models[0])).toEqual(["low", "medium", "high"].map((value) => ({ value, label: value, isDefault: value === "medium" })));
  expect(effortPicks({ id: "x", label: "x", efforts: ["low", "high"] })).toEqual([{ value: undefined, label: "Harness default", isDefault: true }, { value: "low", label: "low", isDefault: false }, { value: "high", label: "high", isDefault: false }]);
  expect(effortPicks(models[1])).toEqual([]);
});
