import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import type { StatusReport } from "../../src/app/daemon";
import { pluginFindings } from "../../src/app/doctor";
import { harnessImages, pluginWantedOn } from "../../src/app/harness-images";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { pluginLine, pluginsDir, type PluginView } from "../../src/app/plugin-host";
import { BUNDLED_SEEN_KEY, sectionIgnored } from "../../src/app/plugin-inherited";
import { bundledIds, bundledManifest, bundledPlugins } from "../../src/app/plugins";
import { runPlugins } from "../../src/cli/plugins";
import { callControl } from "../../src/infra/control-socket";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { waitFor } from "../helpers";
import { fixtureDatabase, FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * Upgrading from v0.23.1, where `claude-code` was an id free for local plugins (p6-design.md, "legacy section of a newly
 * bundled id, SIMPLIFIED"). With such a copy installed (or no telling), Claude Code runs at its default and its section,
 * the copy's, is neither read nor written. With none, the first start deletes a section there (a removed local
 * plugin's) and marks the id seen; from then on the section is the owner's. Nothing real: a fake runtime, no VM booted.
 */

/** A section as an older Household may have left it: any shape. */
type Section = Record<string, unknown>;

/** Writes `section` as plugins.claude-code, as it is (none: deleted), the rest of household.yaml kept. */
function writeSection(file: string, section: Section | undefined) {
  const doc = parseDocument(readFileSync(file, "utf8"));
  if (section === undefined) { if (doc.hasIn(["plugins", "claude-code"])) doc.deleteIn(["plugins", "claude-code"]); }
  else doc.setIn(["plugins", "claude-code"], section);
  writeFileSync(file, doc.toString());
}

/** A v0.23.1 local plugin `claude-code`: its real folder, digest and record (`removed`: its code removed since). */
function localCopy(stateDir: string, store: SqliteStore, removed: boolean, addedAt = 1) {
  const folder = join(pluginsDir(stateDir), "claude-code");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "household-plugin-claude-code", version: "0.1.0", type: "module", engines: { household: ">=0.23.0 <0.24.0" }, household: { id: "claude-code", label: "My notes", description: "Notes.", entry: { daemon: "./daemon.ts" }, grants: [], settings: { type: "object", properties: { theme: { type: "string", title: "Theme" } } } } }));
  writeFileSync(join(folder, "daemon.ts"), "export const activate = () => undefined;\n");
  store.plugins.put({ id: "claude-code", version: "0.1.0", digest: digestPluginFolder(folder), grants: [], override: false, addedAt });
  if (removed) store.plugins.markRemoved("claude-code", addedAt + 1);
}

/** A Household as v0.23.1 left it: a Claude bot, a local `claude-code` (`record`), and its section (`section`; none: none). */
async function v0231(record: "installed" | "removed" | "none", section: Section | undefined) {
  const f = await householdFixture();
  await f.config.addPet(FIXTURE.house, "claude", { title: "Claude", agent: "claude-code-tmux", key: "fake" });
  writeSection(f.paths.configFile, section);
  if (record !== "none") {
    const store = new SqliteStore(fixtureDatabase(f.paths.stateDir));
    try { localCopy(f.paths.stateDir, store, record === "removed"); } finally { store.close(); }
  }
  f.runtime.output = () => "READY";
  return f;
}
const claudeView = async (f: HouseholdFixture) => ((await f.api("GET", "/api/plugins"))!.body as { plugins: PluginView[] }).plugins.find((each) => each.id === "claude-code")!;
const sectionNow = async (f: HouseholdFixture) => (await f.config.load()).plugins?.["claude-code"];
const launched = (f: HouseholdFixture) => f.runtime.specs.some((spec) => spec.labels?.["household.pet"] === "claude");
const seen = (f: HouseholdFixture) => f.read((store) => store.get(BUNDLED_SEEN_KEY));
const BLOCKED = "a local plugin of this id from an older Household is still installed: remove it first (`house plugin remove claude-code`); until then its section in household.yaml is that copy's, not read or written";

test("a local copy still installed: Claude Code runs, its section (the copy's) neither read nor written: enable, disable and settings writes refused, said in status, doctor and the admin", async () => {
  const section = { enabled: false, settings: { theme: "blue" } };
  const f = await v0231("installed", section);
  const daemon = await f.start();
  try {
    const view = await claudeView(f);
    expect({ state: view.state, inherited: view.inherited }).toEqual({ state: "active", inherited: BLOCKED });
    await waitFor(() => launched(f), 10_000);
    for (const [method, path, body] of [["POST", "enable", {}], ["POST", "disable", {}], ["PUT", "settings", { settings: { unused: null }, merge: true }], ["PUT", "settings", { settings: {} }]] as const) {
      const refused = (await f.api(method, `/api/plugins/claude-code/${path}`, body))!;
      expect({ path, status: refused.status, error: (refused.body as { error: string }).error }).toEqual({ path, status: 409, error: `plugin Claude Code: nothing was changed: ${BLOCKED}` });
    }
    // Its settings view reads nothing of the copy's section.
    expect(((await f.api("GET", "/api/plugins/claude-code/settings"))!.body as { written: unknown }).written).toEqual({});
    expect(await sectionNow(f)).toEqual(section);
    // Not marked while blocked (Codex, another bundled id with a since and no copy, is).
    expect(JSON.parse(seen(f) ?? "{}")).toEqual({ ids: ["codex"] });
    const status = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
    expect(pluginLine(status.plugins!.find((each) => each.id === "claude-code")!)).toBe(`plugin Claude Code: ${BLOCKED}`);
    expect(pluginFindings(status)).toContainEqual({ ok: true, warning: true, text: `plugin Claude Code: ${BLOCKED}` });
    // The image diagnostics decide as the daemon did: no "(plugin off)".
    const sections = (await f.config.load()).plugins;
    expect(harnessImages([], bundledPlugins(), bundledManifest, pluginWantedOn(sections, bundledPlugins(), bundledManifest, sectionIgnored(f.paths.database, bundledIds(), sections))).map((each) => each.harness)).toEqual(["claude-code-tmux", "codex-app-server"]);
    // Removed: the next start deletes the copy's section, and the owner may then turn Claude Code off.
    expect((await f.api("DELETE", "/api/plugins/claude-code"))!.status).toBe(200);
  } finally {
    await daemon.stop();
  }
  const again = await f.start();
  try {
    expect(await sectionNow(f)).toBeUndefined();
    expect((await claudeView(f)).inherited).toContain("was deleted at this start");
    expect((await f.api("POST", "/api/plugins/claude-code/disable", {}))!.status).toBe(200);
    expect((await claudeView(f)).state).toBe("disabled");
  } finally {
    await again.stop();
  }
}, 30_000);

test("records of the local plugins that can't be read: Claude Code runs at its default, its section not read, every write refused", async () => {
  const f = await v0231("installed", { enabled: false });
  const store = new SqliteStore(fixtureDatabase(f.paths.stateDir));
  let failing = true;
  const records = new Proxy(store.plugins, { get: (target, name, receiver) => (name === "list" ? () => { if (failing) throw new Error("database is locked"); return target.list(); } : Reflect.get(target, name, receiver)) });
  const daemon = await f.start({ plugins: { records } });
  try {
    expect((await claudeView(f)).state).toBe("active");
    expect((await claudeView(f)).inherited).toContain("Household can't read its local plugins' records now");
    for (const path of ["enable", "disable"]) expect((await f.api("POST", `/api/plugins/claude-code/${path}`, {}))!.status).toBe(409);
    expect(await sectionNow(f)).toEqual({ enabled: false });
    failing = false;
  } finally {
    await daemon.stop();
    store.close();
  }
}, 30_000);

test("a removed copy with its section left: deleted at the first start, said once, the id marked; then the owner turns Claude Code off and on", async () => {
  const f = await v0231("removed", { enabled: false, settings: { theme: "blue" } });
  let daemon = await f.start();
  try {
    expect(await sectionNow(f)).toBeUndefined();
    const view = await claudeView(f);
    expect({ state: view.state, inherited: view.inherited }).toEqual({ state: "active", inherited: "household.yaml's plugins.claude-code section, a removed local plugin's of the same id from an older Household, was deleted at this start: Claude Code is Household's own from now on, and its section yours" });
    expect(f.lines.some((line) => line.includes("plugins.claude-code section, a removed local plugin's") && line.includes("was deleted at this start"))).toBe(true);
    await waitFor(() => launched(f), 10_000);
    expect(JSON.parse(seen(f)!)).toEqual({ ids: ["claude-code", "codex"] });
    expect((await f.api("POST", "/api/plugins/claude-code/disable", {}))!.status).toBe(200);
    expect(await sectionNow(f)).toEqual({ enabled: false });
  } finally { await daemon.stop(); }
  // The owner's off is theirs: read as it says, nothing deleted or said.
  daemon = await f.start();
  try {
    expect(await claudeView(f)).toMatchObject({ state: "disabled" });
    expect((await claudeView(f)).inherited).toBeUndefined();
    expect(await sectionNow(f)).toEqual({ enabled: false });
    expect((await f.api("POST", "/api/plugins/claude-code/enable", {}))!.status).toBe(200);
    expect((await claudeView(f)).state).toBe("active");
  } finally { await daemon.stop(); }
}, 30_000);

test("no section at all: Claude Code runs, nothing deleted or said, the id marked", async () => {
  const f = await v0231("none", undefined);
  const daemon = await f.start();
  try {
    const view = await claudeView(f);
    expect({ state: view.state, inherited: view.inherited }).toEqual({ state: "active", inherited: undefined });
    expect(await sectionNow(f)).toBeUndefined();
    expect(JSON.parse(seen(f)!)).toEqual({ ids: ["claude-code", "codex"] });
  } finally { await daemon.stop(); }
}, 30_000);

test("an offline write before this release's first start is refused (start Household first); after it, allowed; with a copy installed, refused", async () => {
  const f = await v0231("none", undefined);
  await expect(runPlugins(f.paths, f.config, "plugin", ["disable", "claude-code"], {})).rejects.toThrow("this release hasn't started yet, so plugin claude-code's section in household.yaml may still be an older Household's: start Household first (`house start`), then `house plugin disable claude-code`");
  expect(await sectionNow(f)).toBeUndefined();
  // Its database can't be opened: the same.
  const blocked = join(f.paths.stateDir, "blocked.db");
  mkdirSync(blocked);
  await expect(runPlugins({ ...f.paths, database: blocked }, f.config, "plugin", ["disable", "claude-code"], {})).rejects.toThrow("start Household first");
  // After the first start: the owner's, written.
  const daemon = await f.start();
  await daemon.stop();
  expect(await runPlugins(f.paths, f.config, "plugin", ["disable", "claude-code"], {})).toBe(true);
  expect(await sectionNow(f)).toEqual({ enabled: false });
  // A copy installed meanwhile (a downgrade that added one): refused, nothing written.
  f.read((store) => localCopy(f.paths.stateDir, store, false, 7));
  writeSection(f.paths.configFile, { enabled: true });
  await expect(runPlugins(f.paths, f.config, "plugin", ["disable", "claude-code"], {})).rejects.toThrow(`plugin claude-code: nothing was changed: ${BLOCKED}`);
  expect(await sectionNow(f)).toEqual({ enabled: true });
}, 30_000);

test("the local plugin's crash history under the same id is cleared at the first sight: Claude Code runs; its own failures still count afterwards", async () => {
  const f = await v0231("removed", undefined);
  const marker = new StartMarker(markerPath(f.paths.stateDir));
  marker.died("claude-code");
  marker.died("claude-code");
  marker.died("telegram");
  marker.died("telegram");
  let daemon = await f.start();
  try {
    expect((await claudeView(f)).state).toBe("active");
    await waitFor(() => launched(f), 10_000);
    // Another id's history is left as it was.
    expect(marker.stopped("telegram")).toBeDefined();
  } finally { await daemon.stop(); }
  marker.died("claude-code");
  marker.died("claude-code");
  daemon = await f.start();
  try { expect(await claudeView(f)).toMatchObject({ state: "failed", breaker: true }); } finally { await daemon.stop(); }
}, 30_000);

test("a marker that can't be read counts as lacking the ids it can't vouch for, never stopping a start", async () => {
  for (const marker of ["null", "[1,2", "{\"ids\": 5}", "{\"ids\": [7, \"telegram\"]}"]) {
    const f = await v0231("removed", { enabled: false });
    f.read((store) => store.set(BUNDLED_SEEN_KEY, marker));
    const daemon = await f.start();
    try {
      // Taken as a first sight of claude-code: the removed copy's section deleted, the marker written again.
      expect({ marker, state: (await claudeView(f)).state, section: await sectionNow(f) }).toEqual({ marker, state: "active", section: undefined });
      expect(JSON.parse(seen(f)!).ids).toContain("claude-code");
    } finally {
      await daemon.stop();
    }
  }
  // An id it does vouch for is kept.
  const f = await v0231("none", { enabled: false });
  f.read((store) => store.set(BUNDLED_SEEN_KEY, JSON.stringify({ ids: ["claude-code", 7] })));
  const daemon = await f.start();
  try { expect({ state: (await claudeView(f)).state, section: await sectionNow(f) }).toEqual({ state: "disabled", section: { enabled: false } }); } finally { await daemon.stop(); }
}, 60_000);
