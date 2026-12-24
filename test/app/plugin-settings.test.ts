import { expect, test } from "bun:test";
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
  const config = new ConfigStore(configFile, knownChannelKinds);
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
  return { configFile, config, host, call, heard, log, lines };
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
  expect(log).toEqual(["plugin tuned: settings changed (greeting, level)"]);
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

test("a plugin with no settings has none to change", async () => {
  const { call } = setup();
  expect((await call<PluginSettingsView>("GET", "/api/plugins/bare/settings")).body).toMatchObject({ fields: [], values: {} });
  expect(await call("PUT", "/api/plugins/bare/settings", { settings: { level: 1 } })).toEqual({ status: 400, body: { error: "plugin Bare has no settings" } });
});
