import { editVia } from "../edit-via";
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PluginHost, PortBook, RESTART_WORDS, pluginsDir } from "../../src/app/plugin-host";
import { PluginInstalls } from "../../src/app/plugin-installs";
import { pluginRoutes, type PluginsView, type PluginToggleView } from "../../src/app/plugin-routes";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import { knownChannelKinds } from "../../src/app/kinds";
import { ConfigStore } from "../../src/infra/config-store";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { resolvePaths } from "../../src/infra/paths";
import { addPluginChannel, runPlugins } from "../../src/cli/plugins";
import { tempDir } from "../helpers";
import { HouseholdError } from "../../src/core/errors";

/*
 * The plugins' API (§8) as the admin and `house plugin` reach it: the list, adding (CLI only), on and off (a failed one
 * tried again), settings, removing (CLI only); and `house plugin disable` with Household stopped.
 */

const manifest = (id: string, household: Record<string, unknown> = {}) => ({
  name: `household-plugin-${id}`, version: "1.0.0", type: "module", engines: { household: ">=0.21.0 <0.22.0" },
  household: { id, label: "Notes", description: "Keeps notes.", entry: { daemon: "./daemon.ts" }, grants: [], settings: { type: "object", properties: { level: { type: "integer", minimum: 1, maximum: 5, default: 1 }, loud: { type: "boolean" } } }, ...household },
});

function source(): string {
  const root = join(tempDir(), "notes");
  for (const [path, text] of Object.entries({ "package.json": JSON.stringify(manifest("notes")), "daemon.ts": "export const activate = () => undefined;\n" })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** The routes over a fresh Household, or (`given`) over one's state and config again, as a restart does. */
function setup(given?: { stateDir?: string; configFile?: string; store?: SqliteStore; apply?: () => Promise<unknown> }) {
  const stateDir = given?.stateDir ?? tempDir();
  const configFile = given?.configFile ?? join(tempDir(), "household.yaml");
  if (!given?.configFile) writeFileSync(configFile, "# my household\nplugins:\n  other: {x: 1} # someone else's\n");
  const config = new ConfigStore(configFile, knownChannelKinds, []);
  const store = given?.store ?? new SqliteStore(":memory:");
  const marker = new StartMarker(markerPath(stateDir));
  const host = new PluginHost({
    stateDir, version: "0.21.3", bundled: [], records: store.plugins, log: { info() {}, warn() {}, error() {} }, redact: (text) => text,
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }), houses: () => [], ports: new PortBook(), marker, loader: loadLocalPlugin,
  });
  host.discover();
  const installs = new PluginInstalls({ stateDir, host, records: store.plugins, guarded: async () => [] });
  const log: string[] = [];
  const routes = pluginRoutes({ host, installs, config, apply: async () => { await given?.apply?.(); await host.reconcile((await config.load()).plugins); }, log: (line) => log.push(line) });
  const call = async <T>(method: string, path: string, body?: unknown, surface: "admin" | "cli" = "cli") => {
    const response = (await routes(new Request(`http://household${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) }), surface))!;
    return { status: response.status, body: await response.json() as T };
  };
  return { stateDir, configFile, config, host, call, marker, log, store };
}

test("adding is the CLI's only; enable, settings and disable go through household.yaml and the reload", async () => {
  const { call, configFile } = setup();
  expect((await call("POST", "/api/plugins", { folder: source() }, "admin"))).toEqual({ status: 403, body: { error: "a plugin is added on this computer, with `house plugin add <folder>`" } });
  const preview = await call<{ preview: { nonce: string; digest: string } }>("POST", "/api/plugins", { folder: source() });
  expect(preview.status).toBe(200);
  const installed = await call("POST", "/api/plugins", { nonce: preview.body.preview.nonce, confirm: preview.body.preview.digest });
  expect(installed.body).toEqual({ installed: { id: "notes", version: "1.0.0", digest: preview.body.preview.digest } });
  expect((await call<PluginsView>("GET", "/api/plugins", undefined, "admin")).body.plugins.map(({ id, state, enabled }) => ({ id, state, enabled }))).toEqual([{ id: "notes", state: "disabled", enabled: false }]);

  const on = await call<PluginToggleView>("POST", "/api/plugins/notes/enable", undefined, "admin");
  expect(on.body).toMatchObject({ done: "turned on", plugin: { state: "active", enabled: true } });
  const set = await call<{ values: unknown }>("PUT", "/api/plugins/notes/settings", { settings: { level: 3 }, merge: true }, "admin");
  expect(set.body.values).toEqual({ level: 3 });
  expect((await call("PUT", "/api/plugins/notes/settings", { settings: { level: 9 }, merge: true })).body).toEqual({ error: "plugin Notes: level must be at most 5", field: "level" });
  expect((await call("PUT", "/api/plugins/notes/settings", { settings: { loud: true }, merge: true })).status).toBe(200);
  const off = await call<PluginToggleView>("POST", "/api/plugins/notes/disable", undefined, "admin");
  expect(off.body).toMatchObject({ done: "turned off", plugin: { state: "disabled", enabled: false } });
  expect(readFileSync(configFile, "utf8")).toBe("# my household\nplugins:\n  other: { x: 1 } # someone else's\n  notes:\n    enabled: false\n    settings:\n      level: 3\n      loud: true\n");

  expect((await call("DELETE", "/api/plugins/notes", undefined, "admin")).status).toBe(403);
  expect((await call("DELETE", "/api/plugins/notes")).body).toEqual({ removed: "notes" });
  expect((await call("POST", "/api/plugins/notes/enable")).status).toBe(404);
});

/** A source of "notes" with `code` as its daemon. */
function sourceWith(code: string): string {
  const root = source();
  writeFileSync(join(root, "daemon.ts"), code);
  return root;
}

/** "notes" added, turned on, then Household started again without its copy: failed, code missing, still turned on. */
async function restored(more: { apply?: () => Promise<unknown> } = {}) {
  const first = setup();
  const folder = source();
  const shown = await first.call<{ preview: { nonce: string; digest: string } }>("POST", "/api/plugins", { folder });
  await first.call("POST", "/api/plugins", { nonce: shown.body.preview.nonce, confirm: shown.body.preview.digest });
  expect(first.log).toEqual([`plugin notes 1.0.0 added (${shown.body.preview.digest}), off`]);
  expect((await first.call<PluginToggleView>("POST", "/api/plugins/notes/enable")).body).toMatchObject({ plugin: { state: "active" } });
  await first.host.reconcile({});
  rmSync(join(pluginsDir(first.stateDir), "notes"), { recursive: true });
  const again = setup({ stateDir: first.stateDir, configFile: first.configFile, store: first.store, ...more });
  await again.host.prepare((await again.config.load()).plugins);
  expect(again.host.list()[0]).toMatchObject({ state: "failed", enabled: true, reason: "code missing: run `house plugin add`" });
  return { ...again, folder, digest: shown.body.preview.digest };
}

test("adding says what it did: off, or its approved code back, acknowledged by the client, which starts at the next reload (nothing reloaded by the add); the log the same", async () => {
  const again = await restored();
  const back = await again.call<{ preview: { nonce: string; digest: string; restores?: true } }>("POST", "/api/plugins", { folder: again.folder });
  expect(back.body.preview.restores).toBe(true);
  // An older house command sends no acknowledgement: refused, nothing installed, nothing logged.
  const old = await again.call<{ error: string }>("POST", "/api/plugins", { nonce: back.body.preview.nonce, confirm: back.body.preview.digest });
  expect([old.status, old.body.error]).toEqual([400, expect.stringContaining("update the house command to this Household's version")]);
  expect(again.log).toEqual([]);
  const shown = await again.call<{ preview: { nonce: string; digest: string } }>("POST", "/api/plugins", { folder: again.folder });
  const added = await again.call("POST", "/api/plugins", { nonce: shown.body.preview.nonce, confirm: shown.body.preview.digest, restore: true });
  expect(added.body).toMatchObject({ installed: { id: "notes", version: "1.0.0", digest: again.digest, restored: true }, plugin: { state: "disabled", enabled: true } });
  expect(again.log).toEqual([`plugin notes 1.0.0 added (${again.digest}): its approved code back; turned on, it starts at the next reload`]);
  expect(again.host.isOn("notes")).toBe(false);
  // The owner's enable starts it now.
  expect((await again.call<PluginToggleView>("POST", "/api/plugins/notes/enable")).body).toMatchObject({ plugin: { state: "active" } });
});

test("an enable under way (its reload held in the queue) keeps an add out: at its preview and at its confirmation; an enable saved between the two, too", async () => {
  let release: () => void = () => {};
  let holding = false;
  const held = await restored({ apply: () => (holding ? new Promise<void>((resolve) => { release = resolve; }) : Promise.resolve()) });
  // `house plugin enable notes` tries the missing copy again: its retry done, its write saved, its reload held.
  holding = true;
  const enabling = held.call<PluginToggleView>("POST", "/api/plugins/notes/enable");
  await Bun.sleep(50);
  const other = sourceWith("export const activate = () => undefined; // v2\n");
  const refused = await held.call<{ error: string }>("POST", "/api/plugins", { folder: other });
  expect([refused.status, refused.body.error]).toEqual([400, "plugin notes is being turned on or off right now: once `house plugin ls` shows it settled, add it again"]);
  holding = false;
  release();
  await enabling;
  // Off now; v2 previewed; an enable saved before the confirmation: refused there, as household.yaml says.
  await held.call("POST", "/api/plugins/notes/disable");
  const shown = await held.call<{ preview: { nonce: string; digest: string } }>("POST", "/api/plugins", { folder: other });
  expect(shown.status).toBe(200);
  await held.config.setPlugin("notes", { enabled: true });
  const late = await held.call<{ error: string }>("POST", "/api/plugins", { nonce: shown.body.preview.nonce, confirm: shown.body.preview.digest });
  expect([late.status, late.body.error]).toEqual([400, expect.stringContaining("but still turned on: turn it off first (`house plugin disable notes`), then add it again")]);
  expect(held.log.filter((line) => line.includes("added"))).toEqual([]);
});

test("enable on a plugin the breaker keeps off clears its mark and tries it again, and says so", async () => {
  const { call, host, marker, stateDir } = setup();
  const preview = await call<{ preview: { nonce: string; digest: string } }>("POST", "/api/plugins", { folder: source() });
  await call("POST", "/api/plugins", { nonce: preview.body.preview.nonce, confirm: preview.body.preview.digest });
  for (const pid of [11, 12]) { const earlier = new StartMarker(markerPath(stateDir), pid); earlier.settle(); earlier.enter("notes", "activate"); }
  marker.settle();
  await host.reconcile({ notes: { enabled: true } });
  expect(host.list()[0]).toMatchObject({ state: "failed", breaker: true });
  const answer = await call<PluginToggleView>("POST", "/api/plugins/notes/enable", undefined, "admin");
  expect(answer.body).toMatchObject({ done: "tried again", plugin: { state: "active" } });
});

test("turned on but not running: a restart asked for, or a failure, is said so, never as turned on; turned off, a failed one is off", async () => {
  const { call, stateDir } = setup();
  const add = async (code: string) => {
    const folder = source();
    writeFileSync(join(folder, "daemon.ts"), code);
    const preview = await call<{ preview: { nonce: string; digest: string } }>("POST", "/api/plugins", { folder });
    await call("POST", "/api/plugins", { nonce: preview.body.preview.nonce, confirm: preview.body.preview.digest });
  };
  await add("export const activate = () => { throw new Error('broken'); };\n");
  const failed = await call<PluginToggleView>("POST", "/api/plugins/notes/enable", undefined, "admin");
  expect(failed.body).toMatchObject({ done: "turned on, but it failed", plugin: { state: "failed", enabled: true } });
  const off = await call<PluginToggleView>("POST", "/api/plugins/notes/disable", undefined, "admin");
  expect(off.body).toMatchObject({ done: "turned off", plugin: { state: "disabled", enabled: false } });
  expect(off.body.plugin.reason).toBeUndefined();
  // Other code under its id while Household runs: on, it waits for a restart.
  await add("export const activate = () => undefined; // the second version\n");
  const again = await call<PluginToggleView>("POST", "/api/plugins/notes/enable", undefined, "admin");
  expect(again.body).toMatchObject({ done: "waits for a restart", plugin: { state: "failed", reason: RESTART_WORDS } });
  void stateDir;
});

test("house plugin disable with Household stopped turns it off in household.yaml, comments kept", async () => {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, "# mine\nplugins:\n  notes:\n    enabled: true # on for now\n");
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  expect(await runPlugins(paths, config, "plugin", ["disable", "notes"], {}, undefined, undefined, editVia(paths, config))).toBe(true);
  expect(readFileSync(paths.configFile, "utf8")).toBe("# mine\nplugins:\n  notes:\n    enabled: false # on for now\n");
  await expect(runPlugins(paths, config, "plugin", ["disable", "Bad Id"], {}, undefined, undefined, editVia(paths, config))).rejects.toThrow("is not a plugin's id");
  await expect(runPlugins(paths, config, "plugin", ["enable", "notes"], {})).rejects.toThrow("daemon not running");
});

test("an error answered to the owner names no path", async () => {
  const routes = pluginRoutes({
    host: { list: () => [], retry: () => false, label: (id) => id, knows: () => true, unknownLocal: () => undefined, manifestOf: () => undefined, pending: () => [], pendingDecided: () => {}, isOn: () => false },
    installs: { preview: async () => { throw new HouseholdError("could not read /Users/someone/secret/plugins/notes/daemon.ts"); }, confirm: () => { throw new Error("no"); }, remove: () => {} },
    config: { setPlugin: async () => { throw new Error("no"); }, load: async () => ({ houses: [] }) } as never,
    apply: async () => undefined, log: () => {},
  });
  const response = (await routes(new Request("http://household/api/plugins", { method: "POST", body: JSON.stringify({ folder: "/x" }) }), "cli"))!;
  expect(await response.json()).toEqual({ error: "could not read daemon.ts" });
});

test("house channel add for a plugin's kind: its secret fields never on the command line, asked for instead; the rest as --setting", async () => {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const asked: string[][] = [];
  const deps = {
    api: async <T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> => {
      calls.push({ method, path, ...(body === undefined ? {} : { body }) });
      return (method === "GET" ? { channelKinds: [{ kind: "chat-room", chat: { key: "chat", label: "Room" }, fields: [{ key: "token", label: "Room token", secret: true }, { key: "label", label: "Label" }] }] } : {}) as T;
    },
    secrets: async (fields: { key: string; label: string }[]) => { asked.push(fields.map((field) => field.key)); return { token: "room-1" }; },
  };
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  await expect(addPluginChannel(paths, "work", { kind: "chat-room", chat: "lobby", setting: ["token=room-1"] }, deps)).rejects.toThrow("Room token is a secret: it never goes on the command line");
  expect(calls.filter((call) => call.method === "POST")).toEqual([]);
  expect(await addPluginChannel(paths, "work", { kind: "chat-room", chat: "lobby", setting: ["label=Lobby"], pets: ["sibling"] }, deps)).toBe("workspace 'work' is in chat lobby (bots: sibling)");
  expect(asked).toEqual([["token"]]);
  expect(calls.at(-1)).toEqual({ method: "POST", path: "/api/houses/work/channels", body: { label: "Lobby", token: "room-1", kind: "chat-room", chat: "lobby", pets: ["sibling"] } });
  // A kind the running Household does not list (its plugin off or failed): refused before any field is read or sent.
  const before = calls.length;
  await expect(addPluginChannel(paths, "work", { kind: "other-room", chat: "lobby", setting: ["token=room-9"] }, deps)).rejects.toThrow("channel kind other-room is not one Household knows now: if a plugin brings it, turn the plugin on first");
  expect(calls.slice(before).filter((call) => call.method === "POST")).toEqual([]);
  expect(asked).toEqual([["token"]]);
  // A kind whose callers may be owners (an HTTP endpoint): its own commands ask whom they speak as; nothing asked here.
  const endpoint = { ...deps, api: async <T>(method: "GET" | "POST"): Promise<T> => (method === "GET" ? { channelKinds: [{ kind: "http-endpoint", label: "HTTP endpoint", callerOwner: "chat", chat: { key: "chat", label: "Path" }, fields: [{ key: "token", label: "Token", secret: true }] }] } : {}) as T };
  await expect(addPluginChannel(paths, "work", { kind: "http-endpoint", chat: "homepod" }, endpoint)).rejects.toThrow("a channel of kind http-endpoint (HTTP endpoint) has its own commands, which ask whom its callers speak as: house endpoint add");
  expect(asked).toEqual([["token"]]);
});
