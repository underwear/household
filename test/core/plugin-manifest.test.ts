import { describe, expect, test } from "bun:test";
import { CORE_TAGS } from "../../src/core/tags";
import { ManifestError, ownTablePrefix, type ManifestContext, PLUGIN_ID, RESERVED_PLUGIN_IDS, parseManifestText, pluginSection, pluginSettings, satisfies, validateManifest, withinOneMinor } from "../../src/core/plugin-manifest";

const context = { version: "0.21.3", reservedIds: new Set(["memory", "scouts"]), bundled: false };

/** A valid manifest, with `household` and the top level changed by the arguments. */
function manifest(household: Record<string, unknown> = {}, top: Record<string, unknown> = {}) {
  return {
    name: "household-plugin-notes", version: "1.0.0", type: "module", private: true,
    engines: { household: ">=0.21.0 <0.22.0" },
    household: { id: "notes", label: "Notes", description: "Keeps notes.", entry: { daemon: "./daemon.ts" }, grants: ["bot-tools"], ...household },
    ...top,
  };
}
const refusal = (raw: unknown, own: ManifestContext = context) => {
  try { validateManifest(raw, own); } catch (error) { expect(error).toBeInstanceOf(ManifestError); return (error as Error).message; }
  throw new Error("accepted");
};

describe("a plugin's manifest", () => {
  test("a valid one passes; a local plugin starts off whatever it says, a bundled one by its defaultEnabled", () => {
    const local = validateManifest(manifest({ defaultEnabled: true }), context);
    expect(local).toMatchObject({ id: "notes", version: "1.0.0", grants: ["bot-tools"], defaultEnabled: false, unstable: false });
    expect(validateManifest(manifest({ defaultEnabled: true }), { ...context, bundled: true }).defaultEnabled).toBe(true);
  });

  test.each([
    ["an unknown top-level key", manifest({}, { exports: "./x.js" }), '"exports" is not allowed'],
    ["dependencies", manifest({}, { dependencies: { left: "1" } }), '"dependencies" is not allowed'],
    ["scripts", manifest({}, { scripts: { postinstall: "x" } }), '"scripts" is not allowed'],
    ["imports", manifest({}, { imports: { "#x": "./x.js" } }), '"imports" is not allowed'],
    ["main", manifest({}, { main: "./x.js" }), '"main" is not allowed'],
    ["a CommonJS package", manifest({}, { type: "commonjs" }), 'must be "module"'],
    ["no engines", manifest({}, { engines: undefined }), "engines.household"],
    ["engines for another Household", manifest({}, { engines: { household: ">=0.22.0 <0.23.0" } }), "made for Household >=0.22.0 <0.23.0, and this is 0.21.3"],
    ["engines that are not a range", manifest({}, { engines: { household: "latest" } }), "not a version range"],
    ["a version that is not semver", manifest({}, { version: "1.0" }), "not a semantic version"],
    ["an unknown household key", manifest({ extra: 1 }), '"extra" is not allowed'],
    ["hosts", manifest({ hosts: ["example.com"] }), "household.hosts is not supported by this Household"],
    ["mounts", manifest({ mounts: [] }), "household.mounts is not supported"],
    ["env", manifest({ env: {} }), "household.env is not supported"],
    ["guest", manifest({ guest: {} }), "household.guest is not supported"],
    ["an id with capitals", manifest({ id: "Notes" }), "household.id must be"],
    ["an id too short", manifest({ id: "ab" }), "household.id must be"],
    ["an id ending in a dash", manifest({ id: "notes-" }), "household.id must be"],
    ["an id with two dashes in a row (its table prefix would start another's)", manifest({ id: "notes--x" }), "household.id must be"],
    ["a core id", manifest({ id: "plugin-host" }), "the id plugin-host is reserved"],
    ["a run-time reserved id (a feature, a core tool's prefix)", manifest({ id: "scouts" }), "the id scouts is reserved"],
    ["an entry outside the folder", manifest({ entry: { daemon: "./../x.ts" } }), "inside the plugin's folder"],
    ["an absolute entry", manifest({ entry: { daemon: "/tmp/x.ts" } }), "must start with ./"],
    ["an entry that is not a source file", manifest({ entry: { daemon: "./x.cjs" } }), ".ts, .js or .mjs"],
    ["an unknown grant", manifest({ grants: ["secrets"] }), "household.grants.0"],
    ["kinds without the messenger grant", manifest({ provides: { channelKinds: ["x-chat"] } }), "without the grant messenger"],
    ["a context tag not its own", manifest({ grants: ["bot-context"], provides: { contextTag: "household-memory" } }), "household-notes"],
    ["bots' data without storage", manifest({ provides: { botData: true } }), "without the grant storage"],
    ["a table not its own", manifest({ grants: ["storage"], data: { tables: ["pet_memory"] } }), "is not its own"],
    ["a legacy feature not granted", manifest({ provides: { features: ["httpChannels"] } }), "not one this plugin may bring"],
    ["a messenger allowed on any minor", manifest({ grants: ["messenger"], provides: { channelKinds: ["x-chat"], platforms: ["x"] } }, { engines: { household: ">=0.21.0 <1.0.0" } }), "within one minor version"],
    ["a label with a line break", manifest({ label: "No\ntes" }), "printable text on one line"],
    ["a secret setting", manifest({ settings: { type: "object", properties: { token: { type: "string", secret: true } } } }), '"secret" is not allowed'],
    ["a nested setting", manifest({ settings: { type: "object", properties: { deep: { type: "object" } } } }), "household.settings.properties.deep.type"],
  ])("refused: %s", (_what, raw, words) => {
    expect(refusal(raw)).toContain(words);
  });

  test("its own tables, legacy names granted to its id, and an exact-minor messenger pass", () => {
    expect(validateManifest(manifest({ grants: ["storage"], data: { tables: ["p_notes__items"], backup: { kind: "database" } } }), context).data?.tables).toEqual(["p_notes__items"]);
    expect(refusal(manifest({ grants: ["storage"], data: { tables: ["p_notes_items"] } }))).toContain("its tables are named p_notes__…");
    expect(validateManifest(manifest({ grants: ["storage"], data: { tables: ["pet_memory"] } }), { ...context, legacyTables: ["pet_memory"] }).data?.tables).toEqual(["pet_memory"]);
    expect(validateManifest(manifest({ grants: ["messenger", "listen"], provides: { channelKinds: ["x-chat"], platforms: ["x"] } }), context).unstable).toBe(true);
  });

  test("package.json is read whole, at most 64 KiB, as JSON", () => {
    expect(() => parseManifestText("{")).toThrow("not JSON");
    expect(() => parseManifestText(" ".repeat(64 * 1024 + 1))).toThrow("larger than 64 KiB");
    expect(refusal(parseManifestText("[]"))).toContain("not an object");
  });

  test("version ranges", () => {
    expect(satisfies("0.21.3", ">=0.21.0 <0.22.0")).toBe(true);
    expect(satisfies("0.22.0", ">=0.21.0 <0.22.0")).toBe(false);
    expect(satisfies("0.21.3", "^0.21.0")).toBe(true);
    expect(satisfies("0.22.0", "^0.21.0")).toBe(false);
    expect(satisfies("1.4.0", "^1.2.0")).toBe(true);
    expect(satisfies("0.21.3", "~0.21.1")).toBe(true);
    expect(satisfies("0.21.3", "0.21.3")).toBe(true);
    expect(satisfies("0.21.3", "0.21.3 || 1.0.0")).toBe(false);
    expect(withinOneMinor(">=0.21.0 <0.22.0")).toBe(true);
    expect(withinOneMinor("^0.21.0")).toBe(true);
    expect(withinOneMinor("~1.2.0")).toBe(true);
    expect(withinOneMinor("1.2.3")).toBe(true);
    expect(withinOneMinor("^1.2.0")).toBe(false);
    expect(withinOneMinor(">=0.21.0 <0.23.0")).toBe(false);
    expect(withinOneMinor(">=0.21.0")).toBe(false);
  });
});

describe("a plugin's section and settings in household.yaml", () => {
  const declared = { settings: { type: "object" as const, properties: { greeting: { type: "string" as const, default: "hi", maxLength: 10 }, count: { type: "integer" as const, minimum: 1, maximum: 5 }, loud: { type: "boolean" as const } }, required: ["count"] } };

  test("enabled and settings are read; anything else is the plugin's", () => {
    expect(pluginSection({ enabled: true, settings: { a: 1 }, other: "x" })).toEqual({ enabled: true, settings: { a: 1 } });
    expect(pluginSection(undefined)).toEqual({});
    expect(() => pluginSection("on")).toThrow("must be a map");
    expect(() => pluginSection({ enabled: "yes" })).toThrow("true or false");
  });

  test("settings are checked against the manifest, with defaults", () => {
    expect(pluginSettings(declared, { count: 2 })).toEqual({ greeting: "hi", count: 2 });
    expect(() => pluginSettings(declared, {})).toThrow("its setting count is required");
    expect(() => pluginSettings(declared, { count: 9 })).toThrow("its setting count must be at most 5");
    expect(() => pluginSettings(declared, { count: 1, greeting: "x".repeat(11) })).toThrow("at most 10 characters");
    expect(() => pluginSettings(declared, { count: 1, other: 1 })).toThrow('it has no setting "other"');
    expect(() => pluginSettings(declared, { count: 1, loud: "yes" })).toThrow("must be true or false");
  });
});

test("no plugin id is the name of one of Household's own tags: its context tag would be Household's structure", () => {
  expect(CORE_TAGS.length).toBeGreaterThan(5);
  for (const tag of CORE_TAGS) {
    const id = tag.replace(/^household-/, "");
    expect([tag, RESERVED_PLUGIN_IDS.includes(id)]).toEqual([tag, true]);
    if (id.length >= 3) expect(refusal(manifest({ id }), { ...context, reservedIds: new Set() })).toBe(`the id ${id} is reserved for Household`);
  }
});

test("memory's id, the name of a tag of Household's own, only with its legacy grant of that very tag; no other reserved id that way", () => {
  const memory = manifest({ id: "memory", grants: ["bot-context"], provides: { contextTag: "household-memory" } });
  const free = { ...context, reservedIds: new Set<string>() };
  expect(refusal(memory, free)).toBe("the id memory is reserved for Household");
  expect(refusal(memory, { ...free, legacyTag: "household-scouts" })).toBe("the id memory is reserved for Household");
  expect(validateManifest(memory, { ...free, legacyTag: "household-memory" }).id).toBe("memory");
  // Run-time reservations (a core tool's prefix, a feature) still hold over it; names never a tag's stay reserved.
  expect(refusal(memory, { ...context, legacyTag: "household-memory" })).toBe("the id memory is reserved for Household");
  expect(refusal(manifest({ id: "plugin-host" }), { ...free, legacyTag: "household-plugin-host" })).toBe("the id plugin-host is reserved for Household");
  expect(CORE_TAGS).toContain("household-memory"); // the tag itself stays Household's own, refused in what bots send
});

test("what a plugin keeps is named in the owner's words (data.keeps): short printable text on one line", () => {
  expect(validateManifest(manifest({ grants: ["storage"], data: { tables: ["p_notes__items"], keeps: "the bots' notes" } }), context).data).toEqual({ tables: ["p_notes__items"], keeps: "the bots' notes" });
  expect(refusal(manifest({ grants: ["storage"], data: { keeps: "notes\u202e" } }))).toContain("data.keeps: must be printable text on one line");
  expect(refusal(manifest({ grants: ["storage"], data: { keeps: "x".repeat(81) } }))).toContain("data.keeps");
});

test("no plugin's table prefix starts another's: what one id makes is never another's when that one is added later", () => {
  const ids = ["abc", "abc-d", "abc-de", "abc-d-e", "ab-cd", "abcd", "a1b", "a1b-2"];
  expect(ids.every((id) => PLUGIN_ID.test(id))).toBe(true);
  for (const one of ids) for (const other of ids) {
    if (one !== other) expect([one, other, `${ownTablePrefix(other)}notes`.startsWith(ownTablePrefix(one))]).toEqual([one, other, false]);
  }
  expect(PLUGIN_ID.test("abc--d")).toBe(false);
});
