import { describe, expect, test } from "bun:test";
import { validateManifest } from "../../src/core/plugin-manifest";
import { checkSettings, issueWords, pluginSettings, settingFields, settingFromText, settingsZod, shownSettings } from "../../src/core/plugin-settings";

/*
 * A plugin's settings (P3.8): the manifest's subset as zod, once, for the daemon's checks, the admin's form and the
 * CLI. A fixture with each kind of setting the subset has: text, a choice, a whole number, a switch.
 */

const context = { version: "0.21.3", reservedIds: new Set<string>(), bundled: false };
const manifest = validateManifest({
  name: "household-plugin-tuned", version: "1.0.0", type: "module", engines: { household: ">=0.21.0 <0.22.0" },
  household: {
    id: "tuned", label: "Tuned", description: "Has each kind of setting.", entry: { daemon: "./daemon.ts" }, grants: [],
    settings: {
      type: "object",
      properties: {
        greeting: { type: "string", title: "Greeting", description: "What it says first.", default: "hi", maxLength: 10 },
        tone: { type: "string", title: "Tone", enum: ["calm", "loud"], default: "calm" },
        level: { type: "integer", title: "Level", minimum: 1, maximum: 5 },
        verbose: { type: "boolean", title: "Verbose", default: false },
        note: { type: "string" },
      },
      required: ["level"],
    },
  },
}, context);
const fields = settingFields(manifest);

describe("a plugin's settings as fields", () => {
  test("each kind the subset has, in the manifest's order, named in the owner's words", () => {
    expect(fields).toEqual([
      { name: "greeting", type: "string", label: "Greeting", description: "What it says first.", hint: "text, at most 10 characters", default: "hi", maxLength: 10, required: false },
      { name: "tone", type: "string", label: "Tone", hint: "one of calm, loud", default: "calm", options: ["calm", "loud"], required: false },
      { name: "level", type: "integer", label: "Level", hint: "a whole number from 1 to 5", minimum: 1, maximum: 5, required: true },
      { name: "verbose", type: "boolean", label: "Verbose", hint: "true or false", default: false, required: false },
      { name: "note", type: "string", label: "note", hint: "text, at most 1000 characters", maxLength: 1000, required: false },
    ]);
    expect(settingFields({})).toEqual([]);
  });
});

describe("checking settings", () => {
  test("defaults fill in what is left out; a value given is kept", () => {
    expect(checkSettings(fields, { level: 2 })).toEqual({ values: { greeting: "hi", tone: "calm", level: 2, verbose: false } });
    expect(checkSettings(fields, { level: 5, tone: "loud", verbose: true, note: "x", greeting: "" })).toEqual({ values: { greeting: "", tone: "loud", level: 5, verbose: true, note: "x" } });
  });

  test.each([
    [{ level: 9 }, "level", "Level must be at most 5"],
    [{ level: 0 }, "level", "Level must be at least 1"],
    [{ level: 2.5 }, "level", "Level must be a whole number"],
    [{ level: "3" }, "level", "Level must be a whole number"],
    [{ level: 2 ** 60 }, "level", "Level must be at most 5"],
    [{}, "level", "Level is required"],
    [{ level: 1, tone: "shrill" }, "tone", "Tone must be one of calm, loud"],
    [{ level: 1, greeting: "x".repeat(11) }, "greeting", "Greeting must be at most 10 characters"],
    [{ level: 1, greeting: 3 }, "greeting", "Greeting must be text"],
    [{ level: 1, verbose: "yes" }, "verbose", "Verbose must be true or false"],
    [{ level: 1, note: "x".repeat(1001) }, "note", "note must be at most 1000 characters"],
    [{ level: 1, other: 1 }, undefined, 'it has no setting "other"'],
  ])("refused in the setting's own words: %j", (raw, field, words) => {
    const checked = checkSettings(fields, raw);
    if (!("issue" in checked)) throw new Error("accepted");
    expect(checked.issue.field).toBe(field);
    expect(issueWords(fields, checked.issue)).toBe(words);
  });

  test("household.yaml's settings are refused by the name written there", () => {
    expect(pluginSettings(manifest, { level: 2 })).toEqual({ greeting: "hi", tone: "calm", level: 2, verbose: false });
    expect(() => pluginSettings(manifest, {})).toThrow("its setting level is required");
    expect(() => pluginSettings(manifest, { level: 9 })).toThrow("its setting level must be at most 5");
    expect(() => pluginSettings(manifest, { level: 1, other: 1 })).toThrow('it has no setting "other"');
    expect(() => pluginSettings(manifest, "loud")).toThrow("its settings must be a map of names to values");
    expect(() => pluginSettings(manifest, [1])).toThrow("its settings must be a map of names to values");
    expect(pluginSettings({}, undefined)).toEqual({});
  });

  test("only a value of its own counts: an inherited one, or a member every object has, is never read as a setting", () => {
    expect(checkSettings(fields, Object.create({ level: 3 }) as object)).toEqual({ issue: { field: "level", problem: "is required" } });
    // A setting so named only by a manifest that skipped validation (validateManifest refuses the name): still no function read.
    const odd = settingFields({ settings: { type: "object", properties: { constructor: { type: "string" as const }, toString: { type: "boolean" as const, default: true } } } });
    expect(checkSettings(odd, {})).toEqual({ values: { toString: true } });
    expect(checkSettings(odd, { constructor: "x" })).toEqual({ values: { constructor: "x", toString: true } });
  });

  test("the same zod for the whole map: strict, with the defaults", () => {
    expect(settingsZod(fields).parse({ level: 3 })).toEqual({ greeting: "hi", tone: "calm", level: 3, verbose: false });
    expect(settingsZod(fields).safeParse({ level: 3, x: 1 }).success).toBe(false);
  });

  test("shown: the ones written where each is right, else its default, and what is wrong", () => {
    expect(shownSettings(fields, { level: 3 })).toEqual({ values: { greeting: "hi", tone: "calm", level: 3, verbose: false } });
    expect(shownSettings(fields, { level: 9, tone: "loud" })).toEqual({ values: { greeting: "hi", tone: "loud", verbose: false }, problem: "Level must be at most 5" });
  });
});

test("a value typed as text reads as its setting's type; what does not read so is left for the check to refuse", () => {
  expect(settingFromText({ type: "integer" }, " 3 ")).toBe(3);
  expect(settingFromText({ type: "integer" }, "-2")).toBe(-2);
  expect(settingFromText({ type: "integer" }, "three")).toBe("three");
  // Past what a number holds: refused by the setting's bound, in its words.
  for (const digits of ["9".repeat(30), "9".repeat(400)]) {
    const huge = checkSettings(fields, { level: settingFromText({ type: "integer" }, digits) });
    expect("issue" in huge && issueWords(fields, huge.issue)).toBe("Level must be at most 5");
  }
  const negative = checkSettings(fields, { level: settingFromText({ type: "integer" }, `-${"9".repeat(400)}`) });
  expect("issue" in negative && issueWords(fields, negative.issue)).toBe("Level must be at least 1");
  expect(settingFromText({ type: "boolean" }, "true")).toBe(true);
  expect(settingFromText({ type: "boolean" }, "off")).toBe(false);
  expect(settingFromText({ type: "boolean" }, "maybe")).toBe("maybe");
  expect(settingFromText({ type: "string" }, " 3 ")).toBe(" 3 ");
  const level = fields.find((field) => field.name === "level")!;
  const checked = checkSettings(fields, { level: settingFromText(level, "three") });
  expect("issue" in checked && issueWords(fields, checked.issue)).toBe("Level must be a whole number");
});
