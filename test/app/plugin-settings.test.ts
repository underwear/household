import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PluginHost, PortBook } from "../../src/app/plugin-host";
import { pluginRoutes, type PluginSettingsView } from "../../src/app/plugin-routes";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import { knownChannelKinds } from "../../src/app/kinds";
import type { PluginContext } from "../../src/core/plugin";
import { ConfigStore } from "../../src/infra/config-store";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { resolvePaths } from "../../src/infra/paths";
import { runPlugins, settingsLines } from "../../src/cli/plugins";
import { settingsDraft, settingsFromDraft } from "../../web/components/plugins";
import { api } from "../../web/api";
import { tempDir } from "../helpers";

/*
 * A plugin's settings through the API (P3.8), as the admin's form and `house plugin set` reach it: a fixture plugin
 * with each kind of setting the manifest's subset has (text, a choice, a whole number, a switch), its listener told on
 * the reload that applies a change.
 */

const TUNED_SETTINGS = {
  type: "object",
  properties: {
    greeting: { type: "string", title: "Greeting", description: "What it says first.", default: "hi", maxLength: 10 },
    tone: { type: "string", title: "Tone", enum: ["calm", "loud"], default: "calm" },
    level: { type: "integer", title: "Level", minimum: 1, maximum: 5, default: 1 },
    verbose: { type: "boolean", title: "Verbose", default: false },
  },
};

const manifest = (id: string, household: Record<string, unknown> = {}) => ({
  name: `household-plugin-${id}`, version: "1.0.0", type: "module",
  household: { id, label: id === "tuned" ? "Tuned" : "Bare", description: "A fixture.", entry: { daemon: "./daemon.ts" }, grants: [], ...household },
});

function setup(yaml = "# my household\nplugins:\n  tuned:\n    enabled: true # on for now\n    settings:\n      level: 2 # two is enough\n      tone: calm\n") {
  const configFile = join(tempDir(), "household.yaml");
  writeFileSync(configFile, yaml);
  const config = new ConfigStore(configFile, knownChannelKinds, []);
  const heard: Record<string, unknown>[] = [];
  const store = new SqliteStore(":memory:");
  const lines: string[] = [];
  const host = new PluginHost({
    stateDir: tempDir(), version: "0.21.3", records: store.plugins, redact: (text) => text,
    bundled: [
      { manifest: manifest("tuned", { defaultEnabled: false, settings: TUNED_SETTINGS }), load: async () => ({ activate: (ctx: PluginContext) => { ctx.settings.onChange((settings) => { heard.push(settings); }); } }) },
      { manifest: manifest("bare", { defaultEnabled: false }), load: async () => ({ activate: () => undefined }) },
    ],
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) },
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }), houses: () => [], ports: new PortBook(), marker: new StartMarker(markerPath(tempDir())), loader: loadLocalPlugin,
  });
  host.discover();
  const log: string[] = [];
  const routes = pluginRoutes({ host, installs: { preview: async () => { throw new Error("no"); }, confirm: () => { throw new Error("no"); }, remove: () => {} }, config, apply: async () => host.reconcile((await config.load()).plugins), log: (line) => log.push(line) });
  const call = async <T>(method: string, path: string, body?: unknown, surface: "admin" | "cli" = "admin") => {
    const response = (await routes(new Request(`http://household${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) }), surface))!;
    return { status: response.status, body: await response.json() as T };
  };
  return { configFile, config, host, call, heard, log, lines, routes };
}

test("the settings: each field as the manifest declares it, in words; the values household.yaml has, defaults filled in", async () => {
  const { call } = setup();
  const view = await call<PluginSettingsView>("GET", "/api/plugins/tuned/settings");
  expect(view.status).toBe(200);
  expect(view.body.fields.map(({ name, type, label, hint }) => ({ name, type, label, hint }))).toEqual([
    { name: "greeting", type: "string", label: "Greeting", hint: "text, at most 10 characters" },
    { name: "tone", type: "string", label: "Tone", hint: "one of calm, loud" },
    { name: "level", type: "integer", label: "Level", hint: "a whole number from 1 to 5" },
    { name: "verbose", type: "boolean", label: "Verbose", hint: "true or false" },
  ]);
  expect(view.body.values).toEqual({ greeting: "hi", tone: "calm", level: 2, verbose: false });
  expect(view.body.problem).toBeUndefined();
  // Ones household.yaml has wrong: said, and each wrong one shown as its default.
  const wrong = setup("plugins:\n  tuned:\n    settings:\n      level: 9\n");
  expect((await wrong.call<PluginSettingsView>("GET", "/api/plugins/tuned/settings")).body).toMatchObject({ values: { greeting: "hi", tone: "calm", level: 1, verbose: false }, problem: "Level must be at most 5" });
  expect((await call("GET", "/api/plugins/nope/settings")).status).toBe(404);
});

test.each([
  [{ level: 9 }, "level", "plugin Tuned: Level must be at most 5"],
  [{ level: "3" }, "level", "plugin Tuned: Level must be a whole number"],
  [{ tone: "shrill" }, "tone", "plugin Tuned: Tone must be one of calm, loud"],
  [{ greeting: "x".repeat(11) }, "greeting", "plugin Tuned: Greeting must be at most 10 characters"],
  [{ verbose: "yes" }, "verbose", "plugin Tuned: Verbose must be true or false"],
  [{ other: 1 }, undefined, 'plugin Tuned: it has no setting "other"'],
])("a bad value is refused in the setting's own words, and nothing is written: %j", async (settings, field, error) => {
  const { call, configFile, heard } = setup();
  const before = readFileSync(configFile, "utf8");
  const answer = await call("PUT", "/api/plugins/tuned/settings", { settings, merge: true });
  expect(answer).toEqual({ status: 400, body: { error, ...(field === undefined ? {} : { field }) } });
  expect(readFileSync(configFile, "utf8")).toBe(before);
  expect(heard).toEqual([]);
});

test("a change is written in place, household.yaml's comments kept; the plugin is told once; the log names the settings, never their values", async () => {
  const { call, config, configFile, host, heard, log } = setup();
  await host.reconcile((await config.load()).plugins);
  expect(host.list().find((plugin) => plugin.id === "tuned")?.state).toBe("active");
  const set = await call<PluginSettingsView>("PUT", "/api/plugins/tuned/settings", { settings: { level: 4, greeting: "hello" }, merge: true }, "cli");
  expect(set.status).toBe(200);
  expect(set.body.values).toEqual({ greeting: "hello", tone: "calm", level: 4, verbose: false });
  expect(readFileSync(configFile, "utf8")).toBe("# my household\nplugins:\n  tuned:\n    enabled: true # on for now\n    settings:\n      level: 4 # two is enough\n      tone: calm\n      greeting: hello\n");
  expect(heard).toEqual([{ greeting: "hello", tone: "calm", level: 4, verbose: false }]);
  expect(log).toEqual(["plugin tuned: settings changed (level, greeting)"]);
  expect(log.join("\n")).not.toContain("hello");
  // The form sends them all: one left empty (null) goes back to its default, and leaves household.yaml.
  const form = await call<PluginSettingsView>("PUT", "/api/plugins/tuned/settings", { settings: { greeting: null, tone: "loud", level: 4, verbose: true } });
  expect(form.body.values).toEqual({ greeting: "hi", tone: "loud", level: 4, verbose: true });
  expect(readFileSync(configFile, "utf8")).toBe("# my household\nplugins:\n  tuned:\n    enabled: true # on for now\n    settings:\n      level: 4 # two is enough\n      tone: loud\n      verbose: true\n");
  expect(heard).toHaveLength(2);
  // The same again: nothing changed, nobody told.
  await call("PUT", "/api/plugins/tuned/settings", { settings: { tone: "loud" }, merge: true });
  expect(heard).toHaveLength(2);
  // Merged, null removes one too.
  expect((await call<PluginSettingsView>("PUT", "/api/plugins/tuned/settings", { settings: { verbose: null }, merge: true })).body.values).toEqual({ greeting: "hi", tone: "loud", level: 4, verbose: false });
  expect(readFileSync(configFile, "utf8")).not.toContain("verbose");
});

test("settings changed while the plugin is off are written, and its old listener is never told; on again, it reads them", async () => {
  const { call, host, heard } = setup("plugins:\n  tuned:\n    enabled: true\n");
  await host.reconcile({ tuned: { enabled: true } });
  await call("POST", "/api/plugins/tuned/disable");
  const set = await call<PluginSettingsView>("PUT", "/api/plugins/tuned/settings", { settings: { level: 3 }, merge: true });
  expect(set.status).toBe(200);
  expect(heard).toEqual([]);
  expect((await call<PluginSettingsView>("GET", "/api/plugins/tuned/settings")).body.values).toMatchObject({ level: 3 });
});

test("GET gives what household.yaml has written, apart from the values with defaults: a form starts from it", async () => {
  const { call } = setup();
  expect((await call<PluginSettingsView>("GET", "/api/plugins/tuned/settings")).body.written).toEqual({ level: 2, tone: "calm" });
  expect((await setup("plugins: {}\n").call<PluginSettingsView>("GET", "/api/plugins/tuned/settings")).body.written).toEqual({});
});

test("a name written that the plugin no longer has: shown as wrong, dropped (and said so) by the next merged change, or put back by a reset", async () => {
  const { call, configFile, log } = setup("plugins:\n  tuned:\n    settings:\n      level: 2\n      old: 1 # from an earlier version\n");
  expect((await call<PluginSettingsView>("GET", "/api/plugins/tuned/settings")).body.problem).toBe('it has no setting "old"');
  const set = await call<PluginSettingsView>("PUT", "/api/plugins/tuned/settings", { settings: { level: 3 }, merge: true });
  expect(set.status).toBe(200);
  expect(set.body.written).toEqual({ level: 3 });
  expect(set.body.dropped).toEqual(["old"]);
  expect(readFileSync(configFile, "utf8")).toBe("plugins:\n  tuned:\n    settings:\n      level: 3\n");
  expect(log).toEqual(['plugin tuned: settings changed (level); dropped ones it does not take ("old")']);
  // A reset (null) of a name it does not have is taken too.
  const other = setup("plugins:\n  tuned:\n    settings:\n      gone: 1\n");
  const reset = await other.call<PluginSettingsView>("PUT", "/api/plugins/tuned/settings", { settings: { gone: null }, merge: true });
  expect(reset.status).toBe(200);
  expect(readFileSync(other.configFile, "utf8")).toBe("plugins:\n  tuned: {}\n");
  expect(other.log).toEqual(['plugin tuned: settings changed ("gone")']);
});

test("a plugin that failed for its settings works again once they are fixed through the API", async () => {
  const { call, host } = setup("plugins:\n  tuned:\n    enabled: true\n    settings:\n      level: 9\n");
  await host.reconcile({ tuned: { enabled: true, settings: { level: 9 } } });
  expect(host.list().find((plugin) => plugin.id === "tuned")).toMatchObject({ state: "failed", reason: "its settings in household.yaml: its setting level must be at most 5" });
  const set = await call<PluginSettingsView>("PUT", "/api/plugins/tuned/settings", { settings: { level: 3 }, merge: true });
  expect(set.body.plugin).toMatchObject({ state: "active" });
  expect(set.body.plugin.reason).toBeUndefined();
});

test("a value written with a YAML tag or number format is written plainly when changed, and reads back as given", async () => {
  const { call, config, configFile } = setup("plugins:\n  tuned:\n    settings:\n      level: !!str 2 # tagged\n      greeting: !!str hey\n");
  expect((await call("PUT", "/api/plugins/tuned/settings", { settings: { level: 4, greeting: "yo" }, merge: true })).status).toBe(200);
  expect(readFileSync(configFile, "utf8")).toBe("plugins:\n  tuned:\n    settings:\n      level: 4 # tagged\n      greeting: yo\n");
  expect((await config.load()).plugins?.tuned).toEqual({ settings: { level: 4, greeting: "yo" } });
  const hex = setup("plugins:\n  tuned:\n    settings:\n      level: 0x2\n");
  await hex.call("PUT", "/api/plugins/tuned/settings", { settings: { level: 5 }, merge: true });
  expect(readFileSync(hex.configFile, "utf8")).toBe("plugins:\n  tuned:\n    settings:\n      level: 5\n");
});

test("a plugin with no settings has none to change", async () => {
  const { call, host } = setup();
  expect(host.list().map(({ id, hasSettings }) => ({ id, hasSettings }))).toEqual([{ id: "bare", hasSettings: undefined }, { id: "tuned", hasSettings: true }]);
  expect((await call<PluginSettingsView>("GET", "/api/plugins/bare/settings")).body).toMatchObject({ fields: [], values: {} });
  expect(await call("PUT", "/api/plugins/bare/settings", { settings: { level: 1 } })).toEqual({ status: 400, body: { error: "plugin Bare has no settings" } });
});

/** Runs `fn` with the CLI's output lines (console.log, which the CLI's print module writes to) handed to `say`. */
async function captured<T>(say: (line: string) => void, fn: () => Promise<T>): Promise<T> {
  const log = console.log;
  console.log = (...args: unknown[]) => say(args.map(String).join(" "));
  try { return await fn(); } finally { console.log = log; }
}

describe("house plugin settings and set", () => {
  function cli(yaml?: string) {
    const all = setup(yaml);
    const sent: { method: string; path: string; body?: unknown }[] = [];
    const request = async <T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> => {
      sent.push({ method, path, ...(body === undefined ? {} : { body }) });
      const answer = await all.call<T>(method, path, body, "cli");
      if (answer.status !== 200) throw new Error((answer.body as { error: string }).error);
      return answer.body;
    };
    const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
    const said: string[] = [];
    const run = (args: string[], values: { json?: boolean; reset?: boolean } = {}) => captured((line) => said.push(line), () => runPlugins(paths, all.config, "plugin", args, values, async () => false, request));
    return { ...all, sent, said, run };
  }

  test("settings: each one's value, what it takes, its default", async () => {
    const { run, said } = cli();
    expect(await run(["settings", "tuned"])).toBe(true);
    expect(said).toEqual([
      'greeting = "hi"', '  Greeting: text, at most 10 characters; "hi" if not set', "  What it says first.",
      'tone = "calm"', '  Tone: one of calm, loud; "calm" if not set',
      "level = 2", "  Level: a whole number from 1 to 5; 1 if not set",
      "verbose = false", "  Verbose: true or false; false if not set",
    ]);
    said.length = 0;
    await run(["settings", "bare"]);
    expect(said).toEqual(["plugin Bare has no settings"]);
  });

  test("settings: a wrong value shows as written, to fix, with how", async () => {
    const { run, said } = cli("plugins:\n  tuned:\n    settings:\n      level: 9\n");
    await run(["settings", "tuned"]);
    expect(said).toContain("level = 9");
    expect(said.at(-1)).toBe("household.yaml has one wrong: Level must be at most 5; fix it with `house plugin set tuned <name>=<value>`, or put it back with --reset");
  });

  test("set says which names it dropped: ones this version of the plugin doesn't have (a newer one wrote them)", async () => {
    const { run, said, configFile } = cli("plugins:\n  tuned:\n    settings:\n      level: 2\n      fancy: true # from version 2\n");
    await run(["set", "tuned", "level=3"]);
    expect(said).toEqual(['plugin Tuned: settings now greeting="hi", tone="calm", level=3, verbose=false', `dropped "fancy": this version of the plugin doesn't have it (a newer one may have written it)`]);
    expect(readFileSync(configFile, "utf8")).toBe("plugins:\n  tuned:\n    settings:\n      level: 3\n");
  });

  test("the admin's form and the CLI at once: a field the CLI set while the form was open survives the form's save", async () => {
    const { run, call, configFile, routes } = cli();
    const loaded = (await call<PluginSettingsView>("GET", "/api/plugins/tuned/settings")).body;
    const start = { written: loaded.written, draft: settingsDraft(loaded.fields, loaded.written) };
    await run(["set", "tuned", "greeting=hey"]);
    const read = settingsFromDraft(loaded.fields, { ...start.draft, verbose: true }, start);
    if (!("settings" in read)) throw new Error(read.error);
    expect(read.settings).toEqual({ verbose: true });
    // Saved as the admin saves it (web/api.ts), its fetch answered by these routes.
    const fetched = globalThis.fetch;
    globalThis.fetch = (async (path: string, init?: RequestInit) => (await routes(new Request(`http://household${path}`, init)))!) as typeof fetch;
    let saved: PluginSettingsView;
    try { saved = await api.setPluginSettings("tuned", read.settings); } finally { globalThis.fetch = fetched; }
    expect(saved.written).toEqual({ level: 2, tone: "calm", greeting: "hey", verbose: true });
    expect(readFileSync(configFile, "utf8")).toContain("greeting: hey");
  });

  test("set: each value read as its setting's type, checked with the same schema, written merged", async () => {
    const { run, said, configFile } = cli();
    await run(["set", "tuned", "verbose=on", "greeting=hey you"]);
    expect(said).toEqual(['plugin Tuned: settings now greeting="hey you", tone="calm", level=2, verbose=true']);
    expect(readFileSync(configFile, "utf8")).toContain("      level: 2 # two is enough\n      tone: calm\n      verbose: true\n      greeting: hey you\n");
  });

  test("set --reset puts named settings back to their defaults, one the plugin no longer has too", async () => {
    const { run, said, configFile, log } = cli("plugins:\n  tuned:\n    settings:\n      level: 2 # two\n      tone: loud\n      old: x\n");
    await run(["set", "tuned", "tone", "old"], { reset: true });
    expect(said).toEqual(['plugin Tuned: settings now greeting="hi", tone="calm", level=2, verbose=false']);
    expect(readFileSync(configFile, "utf8")).toBe("plugins:\n  tuned:\n    settings:\n      level: 2 # two\n");
    expect(log).toEqual(['plugin tuned: settings changed (tone, "old")']);
    await expect(run(["set", "tuned", "level=3"], { reset: true })).rejects.toThrow("level=3: with --reset, give only the names of the settings to put back to their defaults");
    await expect(run(["set", "tuned", "level"])).rejects.toThrow("level: a setting is <name>=<value> (`--reset` puts named ones back to their defaults)");
    await expect(run(["settings", "tuned"], { reset: true })).rejects.toThrow("--reset is for house plugin set");
  });

  test("a setting's value is its own: a name every object has is never shown as a function", () => {
    const lines = settingsLines({ plugin: { label: "Odd" } as never, fields: [{ name: "constructor", type: "string", label: "constructor", hint: "text, at most 1000 characters", maxLength: 1000, required: false }], values: {}, written: {} });
    expect(lines[0]).toBe("constructor = not set");
  });

  test.each([
    [["level=" + "9".repeat(30)], "plugin Tuned: Level must be at most 5 (a whole number from 1 to 5)"],
    [["level=9"], "plugin Tuned: Level must be at most 5 (a whole number from 1 to 5)"],
    [["level=three"], "plugin Tuned: Level must be a whole number (a whole number from 1 to 5)"],
    [["tone=shrill"], "plugin Tuned: Tone must be one of calm, loud (one of calm, loud)"],
    [["verbose=maybe"], "plugin Tuned: Verbose must be true or false (true or false)"],
    [["greeting=" + "x".repeat(11)], "plugin Tuned: Greeting must be at most 10 characters (text, at most 10 characters)"],
    [["colour=red"], 'plugin Tuned has no setting "colour": `house plugin settings tuned` lists them'],
    [["level"], "level: a setting is <name>=<value>"],
  ])("set refuses a bad value in the setting's words before anything is sent: %j", async (pairs, words) => {
    const { run, sent, configFile } = cli();
    const before = readFileSync(configFile, "utf8");
    await expect(run(["set", "tuned", ...pairs])).rejects.toThrow(words);
    expect(sent.filter((each) => each.method === "PUT")).toEqual([]);
    expect(readFileSync(configFile, "utf8")).toBe(before);
  });
});

test("settings replaced whole from a stale view are refused with a revision: a setting another client added since is never dropped; a save without one is as before (GPT coverage)", async () => {
  const { call, config } = setup();
  await config.load();
  const shown = await call<PluginSettingsView>("GET", "/api/plugins/tuned/settings");
  expect(shown.body.revision).toMatch(/^[0-9a-f]{16}$/);
  // Another client merges a setting in.
  const other = await call<PluginSettingsView>("PUT", "/api/plugins/tuned/settings", { settings: { verbose: true }, merge: true, revision: shown.body.revision });
  expect(other.status).toBe(200);
  // The first view replaces them all from what it showed: refused, `verbose` kept.
  const stale = await call<{ error: string }>("PUT", "/api/plugins/tuned/settings", { settings: { level: 3, tone: "calm" }, revision: shown.body.revision });
  expect(stale.status).toBe(409);
  expect(stale.body.error).toContain("The settings of plugin 'tuned' changed since you looked");
  expect((await call<PluginSettingsView>("GET", "/api/plugins/tuned/settings")).body.written).toMatchObject({ verbose: true, level: 2 });
  expect((await call("PUT", "/api/plugins/tuned/settings", { settings: { level: 3, tone: "calm", verbose: true }, revision: other.body.revision })).status).toBe(200);
});
