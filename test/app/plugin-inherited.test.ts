import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseDocument } from "yaml";
import { join } from "node:path";
import type { StatusReport } from "../../src/app/daemon";
import { pluginFindings } from "../../src/app/doctor";
import { BUNDLED_SEEN_KEY, INHERITED_KEY, inheritedEnabled, InheritedSections } from "../../src/app/plugin-inherited";
import { pluginLine, pluginsDir, type PluginView } from "../../src/app/plugin-host";
import { bundledIds, bundledManifest, bundledPlugins } from "../../src/app/plugins";
import { runPlugins } from "../../src/cli/plugins";
import { harnessImages, pluginWantedOn } from "../../src/app/harness-images";
import { callControl } from "../../src/infra/control-socket";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { waitFor } from "../helpers";
import { fixtureDatabase, FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * Upgrading from v0.23.1, where `claude-code` was an id free for local plugins (p6-design.md P6.6, review rounds 2 and
 * 3, and the owner's rule): what household.yaml's `plugins.claude-code` holds from then was such a plugin's, while
 * Claude Code ran as core's whatever it said. So it no longer applies: Claude Code runs (its default), the section stays
 * as it was for a rollback, a neutral notice says so; and turning Claude Code on never makes an older Household run a
 * local copy after a rollback. Nothing real: a fake runtime, no VM booted.
 */

/** A section as an older Household may have left it: any shape (household.yaml keeps a plugin's section as it is). */
type Section = Record<string, unknown>;

/** Writes `section` as plugins.claude-code, as it is (whatever its shape), the rest of household.yaml kept. */
function writeSection(file: string, section: Section | undefined) {
  const doc = parseDocument(readFileSync(file, "utf8"));
  if (section === undefined) doc.deleteIn(["plugins", "claude-code"]);
  else doc.setIn(["plugins", "claude-code"], section);
  writeFileSync(file, doc.toString());
}

/**
 * A Household as v0.23.1 left it, with a local plugin `claude-code` (`record`: still installed, with its real folder,
 * digest and record; removed; or none known) and its section `section`. `seen`: this release ran before (its own
 * Claude Code seen, with these local records).
 */
async function v0231(record: "installed" | "removed" | "none", section: Section, seen = false) {
  const f = await householdFixture();
  await f.config.addPet(FIXTURE.house, "claude", { title: "Claude", agent: "claude-code-tmux", key: "fake" });
  writeSection(f.paths.configFile, section);
  const store = new SqliteStore(fixtureDatabase(f.paths.stateDir));
  try {
    if (record !== "none") {
      // v0.23.1's local plugin of that id: no harness (the name was reserved), its own settings.
      const folder = join(pluginsDir(f.paths.stateDir), "claude-code");
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "household-plugin-claude-code", version: "0.1.0", type: "module", engines: { household: ">=0.23.0 <0.24.0" }, household: { id: "claude-code", label: "My notes", description: "Notes.", entry: { daemon: "./daemon.ts" }, grants: [], settings: { type: "object", properties: { theme: { type: "string", title: "Theme" } } } } }));
      writeFileSync(join(folder, "daemon.ts"), "export const activate = () => undefined;\n");
      store.plugins.put({ id: "claude-code", version: "0.1.0", digest: digestPluginFolder(folder), grants: [], override: false, addedAt: 1 });
      if (record === "removed") store.plugins.markRemoved("claude-code", 2);
    }
    if (seen) store.set(BUNDLED_SEEN_KEY, JSON.stringify({ ids: bundledPlugins().map((plugin) => bundledManifest(plugin)!.id).sort(), locals: { "claude-code": record === "none" ? [] : [1] } }));
  } finally { store.close(); }
  f.runtime.output = () => "READY";
  return f;
}
const claudeView = async (f: HouseholdFixture) => ((await f.api("GET", "/api/plugins"))!.body as { plugins: PluginView[] }).plugins.find((each) => each.id === "claude-code")!;
/** A view's state and its inherited words (none: undefined). */
const stateOf = (view: PluginView) => ({ state: view.state, inherited: view.inherited });
const sectionNow = async (f: HouseholdFixture) => (await f.config.load()).plugins?.["claude-code"];
const recordNow = (f: HouseholdFixture) => f.read((store) => [...store.plugins.list(), ...(store.plugins.removedRecords?.() ?? [])].find((record) => record.id === "claude-code"));

const launched = (f: HouseholdFixture) => f.runtime.specs.some((spec) => spec.labels?.["household.pet"] === "claude");

test("a v0.23.1 section no longer applies: Claude Code on, its bot launched, the section as it was, a neutral notice in status, doctor and the admin", async () => {
  // Large valid settings (an old manifest allows 50 of up to 10000 characters) and shapes Household's own would refuse.
  const large = Object.fromEntries(Array.from({ length: 7 }, (_, at) => [`text${at}`, "x".repeat(9500)]));
  for (const [record, section] of [
    ["removed", { enabled: false }],
    ["installed", { enabled: false, settings: { theme: "blue" } }],
    ["none", { enabled: false }],
    ["removed", { enabled: true, settings: { theme: "blue" } }],
    ["removed", { enabled: true, settings: large }],
    ["removed", { enabled: false, settings: large }],
    ["none", { enabled: false, settings: "scalar" }],
    ["none", { enabled: "yes" }],
  ] as const) {
    const f = await v0231(record, section);
    const daemon = await f.start();
    try {
      const view = await claudeView(f);
      expect({ record, section, state: view.state }).toEqual({ record, section, state: "active" });
      expect(view.inherited).toBe(record === "installed" ? `household.yaml's plugins.claude-code section was there before this Household first ran its own Claude Code, so it doesn't apply to it: it is kept as it is (for an older Household) and not read; Claude Code runs as Household's own. Turn it off with \`house plugin disable claude-code\` (Settings → Plugins). A local plugin of the same id is installed: to turn Claude Code on once it is off, remove that copy first (\`house plugin remove claude-code\`)` : `household.yaml's plugins.claude-code section was there before this Household first ran its own Claude Code, so it doesn't apply to it: it is kept as it is (for an older Household) and not read; Claude Code runs as Household's own. Turn it off with \`house plugin disable claude-code\` (Settings → Plugins)`);
      await waitFor(() => launched(f), 10_000);
      // Left exactly as it was, settings included, for an older Household after a rollback.
      expect(await sectionNow(f)).toEqual(section);
      const status = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
      expect(pluginLine(status.plugins!.find((each) => each.id === "claude-code")!)).toBe(`plugin Claude Code: ${view.inherited}`);
      expect(pluginFindings(status)).toContainEqual({ ok: true, warning: true, text: `plugin Claude Code: ${view.inherited}` });
      // The image diagnostics (house images, house doctor) decide as the daemon did: never "(plugin off)" for it.
      const sections = (await f.config.load()).plugins;
      expect(inheritedEnabled(f.paths.database, bundledIds(), sections).has("claude-code")).toBe(true);
      expect(harnessImages([], bundledPlugins(), bundledManifest, pluginWantedOn(sections, bundledPlugins(), bundledManifest, inheritedEnabled(f.paths.database, bundledIds(), sections))).map((each) => each.harness)).toEqual(["claude-code-tmux", "codex-app-server"]);
    } finally {
      await daemon.stop();
    }
    // Started again: the same, the note as it was written read back whole.
    const again = await f.start();
    try {
      expect({ record, section, state: (await claudeView(f)).state }).toEqual({ record, section, state: "active" });
      expect(await sectionNow(f)).toEqual(section);
    } finally {
      await again.stop();
    }
  }
}, 120_000);

test("a local copy still installed: turning Claude Code off is fine, turning it on again is refused with nothing written (an older Household would run that copy); once removed, turned on", async () => {
  const f = await v0231("installed", { enabled: false, settings: { theme: "blue" } });
  const daemon = await f.start();
  try {
    expect((await claudeView(f)).state).toBe("active");
    // Asked to turn on while on: nothing to write, nothing written.
    expect((await f.api("POST", "/api/plugins/claude-code/enable", {}))!.status).toBe(200);
    expect(await sectionNow(f)).toEqual({ enabled: false, settings: { theme: "blue" } });
    // Off: the owner's choice, written; the old settings kept and still unread.
    expect((await f.api("POST", "/api/plugins/claude-code/disable", {}))!.status).toBe(200);
    expect(stateOf(await claudeView(f))).toEqual({ state: "disabled", inherited: "settings under plugins.claude-code (theme) in household.yaml were there before this Household first ran its own Claude Code: kept as they are (for an older Household) and not read. A local plugin of the same id is installed: to turn Claude Code on once it is off, remove that copy first (`house plugin remove claude-code`)" });
    // On again: refused while the copy is installed, nothing written; what v0.23.1 would read stays as it was.
    const refused = (await f.api("POST", "/api/plugins/claude-code/enable", {}))!;
    expect(refused.status).toBe(409);
    expect((refused.body as { error: string }).error).toBe("plugin Claude Code is not turned on: a local plugin of the same id is still installed (an older Household's, not added in place of Household's own Claude Code): turning Claude Code on would turn that copy on too for an older Household after a rollback. Remove the local copy first (`house plugin remove claude-code`), then turn it on; nothing was changed");
    expect(await sectionNow(f)).toEqual({ enabled: false, settings: { theme: "blue" } });
    expect(recordNow(f)).toMatchObject({ override: false, digest: expect.any(String) });
    expect(recordNow(f)!.removedAt).toBeUndefined();
    // Removed (its record kept, removed), then turned on: its old settings still unread, so it works.
    expect((await f.api("DELETE", "/api/plugins/claude-code"))!.status).toBe(200);
    expect(recordNow(f)!.removedAt).toBeDefined();
    expect((await f.api("POST", "/api/plugins/claude-code/enable", {}))!.status).toBe(200);
    expect((await claudeView(f)).state).toBe("active");
    expect(await sectionNow(f)).toEqual({ enabled: true, settings: { theme: "blue" } });
    // Said as the records say now: no copy installed any more (the same, started again).
    expect((await claudeView(f)).inherited).toBe("settings under plugins.claude-code (theme) in household.yaml were there before this Household first ran its own Claude Code: kept as they are (for an older Household) and not read");
  } finally {
    await daemon.stop();
  }
  const again = await f.start();
  try { expect((await claudeView(f)).inherited).not.toContain("is installed"); } finally { await again.stop(); }
}, 30_000);

test("records of the local plugins that can't be read: turning Claude Code on is refused, nothing written (a rollback finds the copy off as it was)", async () => {
  const f = await v0231("installed", { enabled: false, settings: { theme: "blue" } });
  // The daemon's plugin records, over a connection of the test's own, failing to list when told to.
  const store = new SqliteStore(fixtureDatabase(f.paths.stateDir));
  let failing = false;
  const records = new Proxy(store.plugins, { get: (target, name, receiver) => (name === "list" ? () => { if (failing) throw new Error("database is locked"); return target.list(); } : Reflect.get(target, name, receiver)) });
  const daemon = await f.start({ plugins: { records } });
  try {
    expect((await f.api("POST", "/api/plugins/claude-code/disable", {}))!.status).toBe(200);
    failing = true;
    const refused = (await f.api("POST", "/api/plugins/claude-code/enable", {}))!;
    expect(refused.status).toBe(409);
    expect((refused.body as { error: string }).error).toBe("plugin Claude Code is not turned on: Household can't read its local plugins' records now, so it can't tell whether a local plugin of the same id is installed (which an older Household would then run after a rollback): try again once they can be read (`house doctor` says why); nothing was changed");
    failing = false;
    // What v0.23.1 would read after a rollback: its copy installed and off, its settings as they were.
    expect(await sectionNow(f)).toEqual({ enabled: false, settings: { theme: "blue" } });
    expect(recordNow(f)!.removedAt).toBeUndefined();
  } finally {
    await daemon.stop();
    store.close();
  }
}, 30_000);

test("a local plugin's crash history under the same id is its own: Claude Code runs at the upgrade; its own failures still count afterwards", async () => {
  const f = await v0231("installed", { enabled: true });
  // v0.23.1 recorded two deaths of the local claude-code at its starts (the breaker would keep it off).
  const marker = new StartMarker(markerPath(f.paths.stateDir));
  marker.died("claude-code");
  marker.died("claude-code");
  expect(marker.stopped("claude-code")).toBeDefined();
  let daemon = await f.start();
  try {
    expect(await claudeView(f)).toMatchObject({ state: "active" });
    expect((await claudeView(f)).breaker).toBeUndefined();
    await waitFor(() => launched(f), 10_000);
  } finally { await daemon.stop(); }
  // Two deaths of Claude Code itself, once it is this Household's: its breaker keeps it off as for any plugin.
  marker.died("claude-code");
  marker.died("claude-code");
  daemon = await f.start();
  try { expect(await claudeView(f)).toMatchObject({ state: "failed", breaker: true }); } finally { await daemon.stop(); }
}, 30_000);

test("an offline house plugin disable before the first start is the owner's: Claude Code stays off; one it can't record is refused, nothing written", async () => {
  // A Household that never ran this release, no section: the owner turns Claude Code off with Household stopped.
  const f = await v0231("none", {});
  writeSection(f.paths.configFile, undefined);
  expect(await runPlugins(f.paths, f.config, "plugin", ["disable", "claude-code"], {})).toBe(true);
  expect(await sectionNow(f)).toEqual({ enabled: false });
  const daemon = await f.start();
  try {
    expect(stateOf(await claudeView(f))).toEqual({ state: "disabled", inherited: undefined });
    expect(launched(f)).toBe(false);
  } finally { await daemon.stop(); }
  // Its records can't be written (the database is no file): refused, household.yaml as it was.
  const g = await v0231("none", {});
  writeSection(g.paths.configFile, undefined);
  const blocked = join(g.paths.stateDir, "blocked.db");
  mkdirSync(blocked);
  await expect(runPlugins({ ...g.paths, database: blocked }, g.config, "plugin", ["disable", "claude-code"], {})).rejects.toThrow("start Household first (`house start`), then `house plugin disable claude-code`");
  expect(await sectionNow(g)).toBeUndefined();
}, 30_000);

test("the settings API never reads, returns or erases the earlier settings: its view leaves them out, a reset of another name and a full save keep them", async () => {
  const f = await v0231("removed", { enabled: true, settings: { theme: "blue" } });
  const daemon = await f.start();
  try {
    const view = (await f.api("GET", "/api/plugins/claude-code/settings"))!.body as { written: Record<string, unknown>; problem?: string };
    expect(view.written).toEqual({});
    expect(view.problem).toBeUndefined();
    expect((await f.api("PUT", "/api/plugins/claude-code/settings", { settings: { unused: null }, merge: true }))!.status).toBe(200);
    expect(await sectionNow(f)).toEqual({ enabled: true, settings: { theme: "blue" } });
    expect((await f.api("PUT", "/api/plugins/claude-code/settings", { settings: { theme: null }, merge: true }))!.status).toBe(200);
    expect(await sectionNow(f)).toEqual({ enabled: true, settings: { theme: "blue" } });
    expect((await f.api("PUT", "/api/plugins/claude-code/settings", { settings: {} }))!.status).toBe(200);
    expect(await sectionNow(f)).toEqual({ enabled: true, settings: { theme: "blue" } });
    expect((await claudeView(f)).state).toBe("active");
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("the owner's own: turning it off settles the section's enabled (online, or with Household stopped); an edit makes the section theirs again", async () => {
  // Online off, then a restart: off, nothing said.
  const online = await v0231("none", { enabled: false });
  let daemon = await online.start();
  try {
    expect((await claudeView(online)).state).toBe("active");
    expect((await online.api("POST", "/api/plugins/claude-code/disable", {}))!.status).toBe(200);
    expect(stateOf(await claudeView(online))).toEqual({ state: "disabled", inherited: undefined });
  } finally { await daemon.stop(); }
  daemon = await online.start();
  try { expect(stateOf(await claudeView(online))).toEqual({ state: "disabled", inherited: undefined }); } finally { await daemon.stop(); }
  // With Household stopped, `house plugin disable claude-code` (the section already said off): settled all the same.
  const offline = await v0231("none", { enabled: false });
  daemon = await offline.start();
  try { expect((await claudeView(offline)).state).toBe("active"); } finally { await daemon.stop(); }
  expect(await runPlugins(offline.paths, offline.config, "plugin", ["disable", "claude-code"], {})).toBe(true);
  daemon = await offline.start();
  try { expect(stateOf(await claudeView(offline))).toEqual({ state: "disabled", inherited: undefined }); } finally { await daemon.stop(); }
  // An edit of the section in household.yaml: theirs again, read as it says.
  const edited = await v0231("removed", { enabled: true });
  daemon = await edited.start();
  try {
    expect((await claudeView(edited)).inherited).toBeDefined();
    await edited.config.setPlugin("claude-code", { enabled: false });
    await edited.reload();
    expect(stateOf(await claudeView(edited))).toEqual({ state: "disabled", inherited: undefined });
  } finally { await daemon.stop(); }
}, 60_000);

test("old settings are kept and never read for Household's own until they change: through the owner's off and on, they stay unread", async () => {
  const f = await v0231("removed", { enabled: true, settings: { theme: "blue" } });
  const daemon = await f.start();
  try {
    expect((await claudeView(f)).state).toBe("active");
    expect((await f.api("POST", "/api/plugins/claude-code/disable", {}))!.status).toBe(200);
    expect((await f.api("POST", "/api/plugins/claude-code/enable", {}))!.status).toBe(200);
    // Not failed for a setting it doesn't have: the old plugin's, kept for an older Household, said.
    const view = await claudeView(f);
    expect(view.state).toBe("active");
    expect(view.inherited).toBe("settings under plugins.claude-code (theme) in household.yaml were there before this Household first ran its own Claude Code: kept as they are (for an older Household) and not read");
    expect(await sectionNow(f)).toEqual({ enabled: true, settings: { theme: "blue" } });
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("this release ran already: an owner's enabled: false is theirs; a downgrade that added a local copy, then an upgrade, is noted again", async () => {
  const f = await v0231("none", { enabled: false }, true);
  let daemon = await f.start();
  try { expect(stateOf(await claudeView(f))).toEqual({ state: "disabled", inherited: undefined }); } finally { await daemon.stop(); }
  // Back on v0.23.1 the owner added a local `claude-code` (its section still says off); then upgraded again.
  const folder = join(pluginsDir(f.paths.stateDir), "claude-code");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "household-plugin-claude-code", version: "0.2.0", type: "module", engines: { household: ">=0.23.0 <0.24.0" }, household: { id: "claude-code", label: "Mine", description: "Mine.", entry: { daemon: "./daemon.ts" }, grants: [] } }));
  writeFileSync(join(folder, "daemon.ts"), "export const activate = () => undefined;\n");
  f.read((store) => store.plugins.put({ id: "claude-code", version: "0.2.0", digest: digestPluginFolder(folder), grants: [], override: false, addedAt: 5 }));
  daemon = await f.start();
  try {
    const view = await claudeView(f);
    expect(view.state).toBe("active");
    expect(view.inherited).toContain("A local plugin of the same id is installed");
  } finally { await daemon.stop(); }
}, 60_000);

test("a record of these notes that doesn't fit never stops a start: read as noting nothing new (the section read as it says), written again", async () => {
  for (const [seen, notes] of [["null", "null"], ["[1,2", "{\"claude-code\": 3}"], ["{\"ids\": 5}", "{\"claude-code\": {\"local\": \"elsewhere\"}}"]] as const) {
    const f = await v0231("removed", { enabled: false });
    f.read((store) => { store.set(BUNDLED_SEEN_KEY, seen); store.set(INHERITED_KEY, notes); });
    const daemon = await f.start();
    try {
      expect({ seen, ...stateOf(await claudeView(f)) }).toEqual({ seen, state: "disabled", inherited: undefined });
      expect(() => JSON.parse(f.read((store) => store.get(BUNDLED_SEEN_KEY))!)).not.toThrow();
    } finally {
      await daemon.stop();
    }
  }
  // And the class itself, over a store whose reads and writes throw.
  const broken = { get: () => { throw new Error("locked"); }, set: () => { throw new Error("locked"); }, delete: () => {} };
  const sections = new InheritedSections(broken);
  expect(() => sections.note([{ id: "claude-code", since: "0.24.0" }], { "claude-code": { enabled: false } }, { installed: [], removed: [] })).not.toThrow();
  expect(sections.of("claude-code", "Claude Code", { "claude-code": { enabled: false } }, false)).toEqual({ ignoreEnabled: false, ignoreSettings: [] });
  expect(() => sections.settle("claude-code")).not.toThrow();
}, 60_000);
