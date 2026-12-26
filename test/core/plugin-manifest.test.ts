import { describe, expect, test } from "bun:test";
import { CORE_TAGS } from "../../src/core/tags";
import { ManifestError, ownTablePrefix, type ManifestContext, PLUGIN_ID, RESERVED_PLUGIN_IDS, parseManifestText, pluginSection, satisfies, sectionWarning, validateManifest, withinOneMinor } from "../../src/core/plugin-manifest";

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
    ["a label with a line break", manifest({ label: "No\ntes" }), "printable text on one line"],
    ["a secret setting", manifest({ settings: { type: "object", properties: { token: { type: "string", secret: true } } } }), "household.settings.properties.token: a plugin's settings can't be secret in this Household"],
    ["a write-only setting", manifest({ settings: { type: "object", properties: { token: { type: "string", writeOnly: true } } } }), "can't be secret in this Household"],
    ["a password setting", manifest({ settings: { type: "object", properties: { token: { type: "string", format: "password" } } } }), "can't be secret in this Household"],
    ["a setting named constructor (every object has one)", manifest({ settings: { type: "object", properties: { constructor: { type: "string" } } } }), "a setting's name may not be one every object already has"],
    ["a setting named valueOf", manifest({ settings: { type: "object", properties: { valueOf: { type: "integer" } } } }), "a setting's name may not be one every object already has"],
    ["a setting named toString", manifest({ settings: { type: "object", properties: { toString: { type: "boolean" } } } }), "a setting's name may not be one every object already has"],
    ["a setting named like a key", manifest({ settings: { type: "object", properties: { apiKey: { type: "string" } } } }), "household.settings.properties.apiKey: its name or title says it holds a secret (a password, token or key); plugin settings are plain text in household.yaml and shown in the admin, so they can't hold one"],
    ["a setting named like a password", manifest({ settings: { type: "object", properties: { adminPassword: { type: "string" } } } }), "says it holds a secret"],
    ["a setting titled like a token", manifest({ settings: { type: "object", properties: { access: { type: "string", title: "Access token" } } } }), "household.settings.properties.access: its name or title says it holds a secret"],
    ["a setting titled like a secret", manifest({ settings: { type: "object", properties: { shared: { type: "string", title: "Shared Secret" } } } }), "says it holds a secret"],
    ...[
      ["passwd"], ["passphrase"], ["apikey"], ["openaiApiKey"], ["token"], ["accessToken"], ["authToken"], ["bearer"], ["privateKey"],
      ["githubToken"], ["apiToken"], ["botToken"], ["credential"], ["credentials"], ["level", "Bot token"], ["level", "API token"], ["level", "Credentials"],
      ["level", "API-Key"], ["level", "api_key"], ["level", "Access token"], ["level", "Auth Token"], ["level", "Bearer"], ["level", "Token"], ["level", "Private key"], ["level", "Passphrase"],
    ].map(([name, title]) => [`a setting ${title === undefined ? `named ${name}` : `titled ${title}`}`, manifest({ settings: { type: "object", properties: { [name!]: { type: "string", ...(title === undefined ? {} : { title }) } } } }), "says it holds a secret (a password, token or key); plugin settings are plain text in household.yaml and shown in the admin, so they can't hold one"] as const),
    ["a default its setting does not take", manifest({ settings: { type: "object", properties: { level: { type: "integer", maximum: 3, default: 9 } } } }), "its default is not one of its values"],
    ["a nested setting", manifest({ settings: { type: "object", properties: { deep: { type: "object" } } } }), "household.settings.properties.deep.type"],
  ])("refused: %s", (_what, raw, words) => {
    expect(refusal(raw)).toContain(words);
  });

  test("a count of tokens is no secret: such settings pass", () => {
    const named = (properties: Record<string, unknown>) => validateManifest(manifest({ settings: { type: "object", properties } }), context).settings?.properties;
    expect(Object.keys(named({ maxTokens: { type: "integer" }, tokens: { type: "integer" }, tokenLimit: { type: "integer" }, keyboard: { type: "string" }, monkey: { type: "string" } })!)).toEqual(["maxTokens", "tokens", "tokenLimit", "keyboard", "monkey"]);
    expect(named({ budget: { type: "integer", title: "Tokens per reply" }, cap: { type: "integer", title: "Token limit" }, most: { type: "integer", title: "Max tokens" } })).toBeDefined();
    expect(named({ replyTokens: { type: "integer" }, tokensPerReply: { type: "integer" } })).toBeDefined();
  });

  test("its own tables, legacy names granted to its id, and an exact-minor messenger pass", () => {
    expect(validateManifest(manifest({ grants: ["storage"], data: { tables: ["p_notes__items"], backup: { kind: "database" } } }), context).data?.tables).toEqual(["p_notes__items"]);
    expect(refusal(manifest({ grants: ["storage"], data: { tables: ["p_notes_items"] } }))).toContain("its tables are named p_notes__…");
    expect(validateManifest(manifest({ grants: ["storage"], data: { tables: ["pet_memory"] } }), { ...context, legacyTables: ["pet_memory"] }).data?.tables).toEqual(["pet_memory"]);
    expect(validateManifest(manifest({ grants: ["messenger", "listen"], provides: { channelKinds: ["x-chat"], platforms: ["x"] } }), context).unstable).toBe(true);
  });

  test("outbound hosts (grant outbound): canonical, each refused as the owner reads it, exact only for a bundled plugin", () => {
    const outbound = (hosts: unknown, own: ManifestContext = context, grants = ["outbound"]) => manifest({ grants, outbound: { hosts } });
    expect(validateManifest(outbound(["API.Example.org.", "files.example.org:8443", "*.example.net", "api.example.org"]), context).outbound).toEqual([
      { host: "api.example.org", port: 443, wildcard: false },
      { host: "files.example.org", port: 8443, wildcard: false },
      { host: "example.net", port: 443, wildcard: true },
    ]);
    expect(refusal(outbound(["api.example.org"], context, ["bot-tools"]))).toBe("it provides outbound hosts without the grant outbound");
    expect(refusal(manifest({ grants: ["outbound"] }))).toBe("it asks for the grant outbound without naming its hosts (household.outbound.hosts)");
    expect(refusal(outbound([]))).toContain("household.outbound.hosts");
    expect(refusal(outbound(Array.from({ length: 33 }, (_, index) => `h${index}.example.org`)))).toContain("at most 32 hosts");
    expect(refusal(outbound(["127.0.0.1"]))).toContain("is an address");
    expect(refusal(outbound(["localhost"]))).toContain("stays on this computer");
    expect(refusal(outbound(["*.ngrok.io"]))).toContain("a public suffix");
    expect(refusal(outbound(["*.example.net"]), { ...context, bundled: true })).toContain("names each host exactly");
    expect(validateManifest(outbound(["api.example.org"]), { ...context, bundled: true }).outbound).toEqual([{ host: "api.example.org", port: 443, wildcard: false }]);
    expect(refusal(manifest({ grants: ["outbound"], outbound: { hosts: ["api.example.org"], ports: [1] } }))).toContain('"ports" is not allowed');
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

describe("a plugin's section in household.yaml", () => {
  test("enabled and settings are read; any other word is kept and unread, said as a warning by name, never a failure", () => {
    expect(pluginSection({ enabled: true, settings: { a: 1 }, other: "x" })).toEqual({ enabled: true, settings: { a: 1 } });
    expect(pluginSection({ enabld: true })).toEqual({});
    expect(sectionWarning({ enabld: true })).toBe("its section in household.yaml has 'enabld', which Household does not read: only enabled and settings");
    expect(sectionWarning({ enabled: true, settings: {}, other: "x", "a b\u001b[2K": 1 })).toBe("its section in household.yaml has 'other', '(a key that is not a plain name)', which Household does not read: only enabled and settings");
    for (const fine of [undefined, null, {}, { enabled: false, settings: { a: 1 } }, "on", ["enabled"]]) expect(sectionWarning(fine)).toBeUndefined();
    expect(pluginSection(undefined)).toEqual({});
    expect(() => pluginSection("on")).toThrow("must be a map");
    expect(() => pluginSection({ enabled: "yes" })).toThrow("true or false");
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

test("a local plugin's id may not fall under a core tool's first word (its tools would pass for Household's own); a bundled one's may; another word is fine", () => {
  const prefixes = { ...context, coreToolPrefixes: new Set(["household", "cron"]) };
  expect(refusal(manifest({ id: "household-connectors-google" }), prefixes)).toBe("the id household-connectors-google would name its tools as Household's own (household_…); choose an id that does not start with household-");
  expect(refusal(manifest({ id: "cron-extra" }), prefixes)).toBe("the id cron-extra would name its tools as Household's own (cron_…); choose an id that does not start with cron-");
  // Without the run time's list, Household's own first words still hold.
  expect(refusal(manifest({ id: "house-tools" }))).toContain("would name its tools as Household's own (house_…)");
  expect(validateManifest(manifest({ id: "household-connectors-google" }), { ...prefixes, bundled: true }).id).toBe("household-connectors-google");
  expect(validateManifest(manifest({ id: "crony" }), prefixes).id).toBe("crony");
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
