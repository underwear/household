import { expect, test } from "bun:test";
import type { AgentModel } from "../../src/core/agent";
import { botChoice, botModelOptions, type BotHarness } from "../../src/core/onboarding";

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
  expect(botChoice(harness, { model: null, reasoningEffort: "high" })).toEqual({ reasoningEffort: "high" });
  expect(botChoice(harness, { model: "small" })).toEqual({ model: "small" });
});

test("a model the harness does not declare, or an effort its model does not take, is refused in words", () => {
  expect(botChoice(harness, { model: "huge" })).toEqual({ refused: "Harness H has no model 'huge': choose one of big, small" });
  expect(botChoice(harness, { model: "big", reasoningEffort: "max" })).toEqual({ refused: "model 'big' of Harness H takes no reasoning effort 'max': choose one of low, medium, high" });
  expect(botChoice(harness, { model: "small", reasoningEffort: "low" })).toEqual({ refused: "model 'small' of Harness H takes no reasoning effort: leave it out" });
});
