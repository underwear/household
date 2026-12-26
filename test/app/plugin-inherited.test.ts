import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StatusReport } from "../../src/app/daemon";
import { pluginFindings } from "../../src/app/doctor";
import { BUNDLED_SEEN_KEY, INHERITED_KEY, InheritedSections } from "../../src/app/plugin-inherited";
import { pluginLine, pluginsDir, type PluginView } from "../../src/app/plugin-host";
import { bundledManifest, bundledPlugins } from "../../src/app/plugins";
import { runPlugins } from "../../src/cli/plugins";
import { callControl } from "../../src/infra/control-socket";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { fixtureDatabase, FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * Upgrading from v0.23.1, where `claude-code` was an id free for local plugins (p6-design.md P6.6, review rounds 2 and
 * 3): what household.yaml's `plugins.claude-code` holds from then is such a plugin's. Household's own Claude Code is
 * never turned on silently by it, nor read with that plugin's settings, and turning it on never makes an older Household
 * run a local copy after a rollback. Nothing real: a fake runtime, no VM booted.
 */

type Section = { enabled?: boolean; settings?: Record<string, unknown> };

/**
 * A Household as v0.23.1 left it, with a local plugin `claude-code` (`record`: still installed, with its real folder,
 * digest and record; removed; or none known) and its section `section`. `seen`: this release ran before (its own
 * Claude Code seen, with these local records).
 */
async function v0231(record: "installed" | "removed" | "none", section: Section, seen = false) {
  const f = await householdFixture();
  await f.config.addPet(FIXTURE.house, "claude", { title: "Claude", agent: "claude-code-tmux", key: "fake" });
  await f.config.setPlugin("claude-code", section);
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

test("off from v0.23.1: kept off and said in status, doctor and the admin with the way out; neutral where nothing is known of a local plugin", async () => {
  for (const [record, words] of [
    ["removed", "left from a local plugin of the same id an older Household ran, since removed"],
    ["installed", "is a local plugin's of the same id, still installed but not replacing Household's own Claude Code; anything that runs on it waits. Remove the local copy first (`house plugin remove claude-code`), then turn it on"],
    ["none", "is from before Household shipped its own Claude Code, when the id could be a local plugin's"],
  ] as const) {
    const f = await v0231(record, { enabled: false });
    const daemon = await f.start();
    try {
      const view = await claudeView(f);
      expect({ record, state: view.state, enabled: view.enabled }).toEqual({ record, state: "disabled", enabled: false });
      expect(view.inherited).toContain(words);
      expect(f.runtime.specs.some((spec) => spec.labels?.["household.pet"] === "claude")).toBe(false);
      const status = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
      expect(pluginLine(status.plugins!.find((each) => each.id === "claude-code")!)).toBe(`plugin Claude Code: ${view.inherited}`);
      expect(pluginFindings(status)).toContainEqual({ ok: true, warning: true, text: `plugin Claude Code: ${view.inherited}` });
    } finally {
      await daemon.stop();
    }
  }
}, 60_000);

test("a local copy still installed: turning Household's own on is refused and nothing is written (an older Household would run that copy); once it is removed, turned on", async () => {
  const f = await v0231("installed", { enabled: false, settings: { theme: "blue" } });
  const daemon = await f.start();
  try {
    const refused = (await f.api("POST", "/api/plugins/claude-code/enable", {}))!;
    expect(refused.status).toBe(409);
    expect((refused.body as { error: string }).error).toBe("plugin Claude Code is not turned on: a local plugin of the same id is still installed (an older Household's, not added in place of Household's own Claude Code): turning Claude Code on would turn that copy on too for an older Household after a rollback. Remove the local copy first (`house plugin remove claude-code`), then turn it on; nothing was changed");
    // What v0.23.1 would read after a rollback: its copy installed, still off, its settings as they were.
    expect(await sectionNow(f)).toEqual({ enabled: false, settings: { theme: "blue" } });
    expect(recordNow(f)).toMatchObject({ override: false, digest: expect.any(String) });
    expect(recordNow(f)!.removedAt).toBeUndefined();
    expect((await claudeView(f)).state).toBe("disabled");
    // The owner removes the copy (its record kept, removed), then turns Household's own on.
    expect((await f.api("DELETE", "/api/plugins/claude-code"))!.status).toBe(200);
    expect(recordNow(f)!.removedAt).toBeDefined();
    const enabled = (await f.api("POST", "/api/plugins/claude-code/enable", {}))!;
    expect(enabled.status).toBe(200);
    expect(await claudeView(f)).toMatchObject({ state: "active" });
    // Its settings stay the old plugin's, kept for an older Household, not read: Claude Code works without them.
    expect(await sectionNow(f)).toEqual({ enabled: true, settings: { theme: "blue" } });
    expect((await claudeView(f)).inherited).toContain("the settings under plugins.claude-code in household.yaml are the old local plugin's: kept as they are, and not read for Household's own");
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("an old section's settings are kept and never read for Household's own: off (removed copy) then turned on, and an old section already on at the first start", async () => {
  // Off, its copy removed, with settings: said; turned on, it works (not failed for a setting it doesn't have).
  const off = await v0231("removed", { enabled: false, settings: { theme: "blue" } });
  let daemon = await off.start();
  try {
    expect((await claudeView(off)).inherited).toContain("left from a local plugin of the same id an older Household ran, since removed");
    expect((await claudeView(off)).inherited).toContain("the settings under plugins.claude-code in household.yaml are the old local plugin's");
    expect((await off.api("POST", "/api/plugins/claude-code/enable", {}))!.status).toBe(200);
    expect(await claudeView(off)).toMatchObject({ state: "active" });
    expect(await sectionNow(off)).toEqual({ enabled: true, settings: { theme: "blue" } });
  } finally {
    await daemon.stop();
  }
  // Already on in v0.23.1 (its copy removed since), with settings: Household's own runs at the first start, the settings unread.
  for (const record of ["removed", "none"] as const) {
    const on = await v0231(record, { enabled: true, settings: { theme: "blue" } });
    daemon = await on.start();
    try {
      const view = await claudeView(on);
      expect({ record, state: view.state }).toEqual({ record, state: "active" });
      expect(view.inherited).toContain("the settings under plugins.claude-code in household.yaml are");
      expect(view.inherited).not.toContain("off because");
      expect(await sectionNow(on)).toEqual({ enabled: true, settings: { theme: "blue" } });
    } finally {
      await daemon.stop();
    }
  }
}, 60_000);

test("reconciled with the section: a YAML enable drops the note for good (a later YAML disable is the owner's); an offline house plugin disable settles it; the owner's choice online too", async () => {
  // A YAML edit to enabled: true, then back to false: nothing said after.
  const yaml = await v0231("removed", { enabled: false });
  let daemon = await yaml.start();
  try {
    expect((await claudeView(yaml)).inherited).toBeDefined();
    await yaml.config.setPlugin("claude-code", { enabled: true });
    await yaml.reload();
    expect(stateOf(await claudeView(yaml))).toEqual({ state: "active", inherited: undefined });
    await yaml.config.setPlugin("claude-code", { enabled: false });
    await yaml.reload();
    expect(stateOf(await claudeView(yaml))).toEqual({ state: "disabled", inherited: undefined });
  } finally {
    await daemon.stop();
  }
  // Household stopped: `house plugin disable claude-code` is the owner's choice; nothing said at the next start.
  const offline = await v0231("none", { enabled: false });
  daemon = await offline.start();
  try { expect((await claudeView(offline)).inherited).toBeDefined(); } finally { await daemon.stop(); }
  expect(await runPlugins(offline.paths, offline.config, "plugin", ["disable", "claude-code"], {})).toBe(true);
  daemon = await offline.start();
  try { expect(stateOf(await claudeView(offline))).toEqual({ state: "disabled", inherited: undefined }); } finally { await daemon.stop(); }
  // Online: turned off through Household, the same.
  const online = await v0231("none", { enabled: false });
  daemon = await online.start();
  try {
    expect((await online.api("POST", "/api/plugins/claude-code/disable", {}))!.status).toBe(200);
    expect((await claudeView(online)).inherited).toBeUndefined();
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("this release ran already: an owner's enabled: false is theirs; but a downgrade that added a local copy, then an upgrade, is said again", async () => {
  const f = await v0231("none", { enabled: false }, true);
  let daemon = await f.start();
  try { expect(stateOf(await claudeView(f))).toEqual({ state: "disabled", inherited: undefined }); } finally { await daemon.stop(); }
  // Back on v0.23.1 the owner added a local `claude-code` and turned it off; then upgraded again.
  const folder = join(pluginsDir(f.paths.stateDir), "claude-code");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "household-plugin-claude-code", version: "0.2.0", type: "module", engines: { household: ">=0.23.0 <0.24.0" }, household: { id: "claude-code", label: "Mine", description: "Mine.", entry: { daemon: "./daemon.ts" }, grants: [] } }));
  writeFileSync(join(folder, "daemon.ts"), "export const activate = () => undefined;\n");
  f.read((store) => store.plugins.put({ id: "claude-code", version: "0.2.0", digest: digestPluginFolder(folder), grants: [], override: false, addedAt: 5 }));
  daemon = await f.start();
  try { expect((await claudeView(f)).inherited).toContain("still installed but not replacing Household's own Claude Code"); } finally { await daemon.stop(); }
}, 60_000);

test("a record of these notes that doesn't fit never stops a start: read as noting nothing new, written again", async () => {
  for (const [seen, notes] of [["null", "null"], ["[1,2", "{\"claude-code\": 3}"], ["{\"ids\": 5}", "{\"claude-code\": {\"local\": \"elsewhere\"}}"]] as const) {
    const f = await v0231("removed", { enabled: false, settings: { theme: "blue" } });
    f.read((store) => { store.set(BUNDLED_SEEN_KEY, seen); store.set(INHERITED_KEY, notes); });
    const daemon = await f.start();
    try {
      const view = await claudeView(f);
      // Nothing new noted from a record it can't read: off as the section says, nothing claimed of its provenance.
      expect({ seen, state: view.state, inherited: view.inherited }).toEqual({ seen, state: "disabled", inherited: undefined });
      expect(() => JSON.parse(f.read((store) => store.get(BUNDLED_SEEN_KEY))!)).not.toThrow();
    } finally {
      await daemon.stop();
    }
  }
  // And the class itself, over a store whose reads throw.
  const broken = { get: () => { throw new Error("locked"); }, set: () => { throw new Error("locked"); }, delete: () => {} };
  const sections = new InheritedSections(broken);
  expect(() => sections.note([{ id: "claude-code", since: "0.24.0" }], { "claude-code": { enabled: false } }, { installed: [], removed: [] })).not.toThrow();
  expect(sections.of("claude-code", "Claude Code", { "claude-code": { enabled: false } })).toEqual({ ignoreSettings: false });
  expect(() => sections.settle("claude-code")).not.toThrow();
}, 60_000);
