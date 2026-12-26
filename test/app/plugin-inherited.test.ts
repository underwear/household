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
import { waitFor } from "../helpers";
import { fixtureDatabase, FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * Upgrading from v0.23.1, where `claude-code` was an id free for local plugins (p6-design.md P6.6, review rounds 2 and
 * 3, and the owner's rule): what household.yaml's `plugins.claude-code` holds from then was such a plugin's, while
 * Claude Code ran as core's whatever it said. So it no longer applies: Claude Code runs (its default), the section stays
 * as it was for a rollback, a neutral notice says so; and turning Claude Code on never makes an older Household run a
 * local copy after a rollback. Nothing real: a fake runtime, no VM booted.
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

const launched = (f: HouseholdFixture) => f.runtime.specs.some((spec) => spec.labels?.["household.pet"] === "claude");

test("a v0.23.1 section no longer applies: Claude Code on, its bot launched, the section as it was, a neutral notice in status, doctor and the admin", async () => {
  for (const [record, section, whose] of [
    ["removed", { enabled: false }, "a local plugin's of the same id that an older Household ran (since removed)"],
    ["installed", { enabled: false, settings: { theme: "blue" } }, "a local plugin's of the same id that an older Household ran"],
    ["none", { enabled: false }, "from before Household shipped its own Claude Code"],
    ["removed", { enabled: true, settings: { theme: "blue" } }, "a local plugin's of the same id that an older Household ran (since removed)"],
  ] as const) {
    const f = await v0231(record, section);
    const daemon = await f.start();
    try {
      const view = await claudeView(f);
      expect({ record, section, state: view.state }).toEqual({ record, section, state: "active" });
      expect(view.inherited).toStartWith(`household.yaml's plugins.claude-code section is ${whose}: it no longer applies, and is kept as it is for an older Household; Claude Code runs as Household's own. Turn it off with \`house plugin disable claude-code\` (Settings → Plugins)`);
      if (record === "installed") expect(view.inherited).toEndWith("That local copy is still installed: to turn Claude Code on again once it is off, remove the copy first (`house plugin remove claude-code`)");
      await waitFor(() => launched(f), 10_000);
      // Left exactly as it was, settings included, for an older Household after a rollback.
      expect(await sectionNow(f)).toEqual(section);
      const status = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
      expect(pluginLine(status.plugins!.find((each) => each.id === "claude-code")!)).toBe(`plugin Claude Code: ${view.inherited}`);
      expect(pluginFindings(status)).toContainEqual({ ok: true, warning: true, text: `plugin Claude Code: ${view.inherited}` });
    } finally {
      await daemon.stop();
    }
  }
}, 60_000);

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
    expect(stateOf(await claudeView(f))).toEqual({ state: "disabled", inherited: "the settings under plugins.claude-code in household.yaml are a local plugin's of the same id that an older Household ran: they no longer apply, and are kept as they are for an older Household. That local copy is still installed: to turn Claude Code on again once it is off, remove the copy first (`house plugin remove claude-code`)" });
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
    expect(view.inherited).toBe("the settings under plugins.claude-code in household.yaml are a local plugin's of the same id that an older Household ran (since removed): they no longer apply, and are kept as they are for an older Household");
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
    expect(view.inherited).toContain("That local copy is still installed");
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
  expect(sections.of("claude-code", "Claude Code", { "claude-code": { enabled: false } })).toEqual({ ignoreEnabled: false, ignoreSettings: false });
  expect(() => sections.settle("claude-code")).not.toThrow();
}, 60_000);
