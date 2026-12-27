import { editVia } from "../edit-via";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { placePets } from "../../src/app/agents";
import { describedHarnesses, readBundled } from "../../src/app/bundled-kinds";
import type { StatusReport } from "../../src/app/daemon";
import { doctor, pluginFindings } from "../../src/app/doctor";
import { harnessImages, pluginWantedOn } from "../../src/app/harness-images";
import { localOnAtStart, markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { pluginLine, pluginsDir, type PluginView } from "../../src/app/plugin-host";
import { legacyBlocks } from "../../src/app/plugin-inherited";
import { bundledManifest, bundledPlugins } from "../../src/app/plugins";
import { runPlugins } from "../../src/cli/plugins";
import { onboardingStart } from "../../src/cli/onboard";
import { changeStore, pluginFacts, type Facts } from "../../src/cli/stores";
import { editOrRoute, type EditPlan } from "../../src/app/config-writes";
import type { MeView } from "../../src/app/web-views";
import { offHarnessWords, type SetupCatalog } from "../../src/core/onboarding";
import { holdInstanceLock } from "../../src/infra/instance-lock";
import { CONFIG_VERSION } from "../../src/infra/config-migrations";
import { ConfigStore } from "../../src/infra/config-store";
import { callControl, serveControl } from "../../src/infra/control-socket";
import { resolvePaths, type Paths } from "../../src/infra/paths";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir, waitFor } from "../helpers";
import { withBundledKinds } from "../plugins/http-channel-kit";
import { fixtureDatabase, FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * Upgrading from v0.24.0, where `claude-code` was an id free for local plugins (p6-design.md, "legacy section, FINAL").
 * With such a copy still installed (or records that can't be read), Household's own Claude Code is not started and
 * every write to its section is refused, nothing written or cleared; otherwise its section is its own, read as any
 * plugin's. The daemon, the offline CLI, `house doctor` and `house images` decide alike. Nothing real: a fake runtime,
 * no VM booted, no messenger asked.
 */

const WORDS = "Household's own Claude Code can't start while a local plugin named claude-code from an older Household is installed: remove it (`house plugin remove claude-code`)";
const UNREADABLE = "Household's own Claude Code can't start while Household can't read its local plugins' records to tell whether a local plugin named claude-code from an older Household is installed: make its database readable again (Household's log says what failed), then, if such a plugin is installed, remove it (`house plugin remove claude-code`)";

/** A section as an older Household may have left it: any shape. */
type Section = Record<string, unknown>;

/** Writes `section` as plugins.claude-code, as it is (none: none), the rest of household.yaml kept. */
function writeSection(file: string, section: Section | undefined) {
  if (section === undefined) return;
  const doc = parseDocument(readFileSync(file, "utf8"));
  doc.setIn(["plugins", "claude-code"], section);
  writeFileSync(file, doc.toString());
}

/** A v0.24.0 local plugin `claude-code`: its real folder, digest and record (`removed`: its code removed since). */
function localCopy(stateDir: string, store: SqliteStore, removed: boolean, provides: Record<string, unknown> = {}) {
  const folder = join(pluginsDir(stateDir), "claude-code");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "household-plugin-claude-code", version: "0.1.0", type: "module", engines: { household: ">=0.24.0 <0.25.0" }, household: { id: "claude-code", label: "My notes", description: "Notes.", entry: { daemon: "./daemon.ts" }, grants: [], provides } }));
  writeFileSync(join(folder, "daemon.ts"), "export const activate = () => undefined;\n");
  store.plugins.put({ id: "claude-code", version: "0.1.0", digest: digestPluginFolder(folder), grants: [], override: false, addedAt: 1 });
  if (removed) store.plugins.markRemoved("claude-code", 2);
}

/** A Household as v0.24.0 left it: a Claude bot, a local `claude-code` (`record`), and its section (none: none). */
async function v0240(record: "installed" | "removed" | "none", section: Section | undefined) {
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
const status = async (f: HouseholdFixture) => (await callControl<StatusReport>(f.paths.socket, "/status"))!;
/** Why the daemon has the Claude bot not running, kept as it was or stopped (none: it runs). */
const botProblem = (report: StatusReport) => [...(report.keptBots ?? []), ...(report.unavailable ?? [])].find((each) => each.pet === "claude")?.reason;

/**
 * What has no daemon to ask makes of it (Household stopped): the words of what can't start (`house plugin` and
 * `house images` read them so), Claude Code's harness, the Claude bot's problem (none: placed) as `house doctor` judges
 * it, and the image list's label. Reads its database read-only: never migrated, byte for byte as it was.
 */
async function offline(paths: Pick<Paths, "database">, config: Pick<ConfigStore, "load">) {
  const before = readFileSync(paths.database);
  const bundled = bundledPlugins();
  const blocked = legacyBlocks(paths.database, bundled, bundledManifest);
  const household = await config.load();
  const read = await readBundled(household.plugins, bundled, blocked);
  const facts = describedHarnesses(read, bundled);
  const bot = placePets(facts, household).unavailable.find((each) => each.pet === "claude")?.state.reason;
  const image = harnessImages([], bundled, bundledManifest, pluginWantedOn(household.plugins, bundled, bundledManifest, blocked)).find((each) => each.image === "household-agent-claude-code-tmux")!.harness;
  expect(readFileSync(paths.database).equals(before)).toBe(true);
  return { blocked: blocked.get("claude-code"), harness: facts.has("claude-code-tmux"), bot, image };
}

test("a local copy still installed: Claude Code not started, said in status, doctor, the admin and the log; every write refused with the same words, nothing written; removed, it starts at once", async () => {
  const section = { enabled: true };
  const f = await v0240("installed", section);
  const daemon = await f.start();
  try {
    expect(await claudeView(f)).toMatchObject({ state: "failed", reason: WORDS });
    expect(launched(f)).toBe(false);
    expect(f.lines.some((line) => line.includes(`plugin Claude Code: ${WORDS}`))).toBe(true);
    for (const [method, path, body] of [["POST", "enable", {}], ["POST", "disable", {}], ["PUT", "settings", { settings: { unused: null }, merge: true }], ["PUT", "settings", { settings: {} }]] as const) {
      const refused = (await f.api(method, `/api/plugins/claude-code/${path}`, body))!;
      expect({ path, status: refused.status, error: (refused.body as { error: string }).error }).toEqual({ path, status: 409, error: WORDS });
    }
    expect(await sectionNow(f)).toEqual(section);
    const report = await status(f);
    expect(pluginLine(report.plugins!.find((each) => each.id === "claude-code")!)).toBe(`plugin Claude Code: failed: ${WORDS}`);
    expect(pluginFindings(report)).toContainEqual({ ok: false, text: `plugin Claude Code: failed: ${WORDS}` });
    expect(botProblem(report)).toContain(WORDS);
    // Removing the copy is the way out: Claude Code is tried at once, its section read as its own.
    expect((await f.api("DELETE", "/api/plugins/claude-code"))!.status).toBe(200);
    expect((await claudeView(f)).state).toBe("active");
    await waitFor(() => launched(f), 10_000);
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("offline, a local copy still installed: the CLI's harnesses, doctor's placement, house images and an offline disable decide as the daemon does, read-only", async () => {
  const f = await v0240("installed", { enabled: true });
  const daemon = await f.start();
  let daemonBot: string | undefined;
  try { daemonBot = botProblem(await status(f)); } finally { await daemon.stop(); }
  const seen = await offline(f.paths, f.config);
  expect(seen).toEqual({ blocked: WORDS, harness: false, bot: daemonBot, image: "claude-code-tmux (plugin failed)" });
  await expect(runPlugins(f.paths, f.config, "plugin", ["disable", "claude-code"], {}, undefined, undefined, editVia(f.paths, f.config))).rejects.toThrow(WORDS);
  expect(await sectionNow(f)).toEqual({ enabled: true });
});

test("house onboard offers what Household decides: a local copy still installed, Claude is not offered as runnable, its way out removing the copy; with Household running (its own catalog) and stopped (read under its lock, the database too) alike", async () => {
  const f = await v0240("installed", { enabled: true });
  const facts = new WeakMap<ConfigStore, Facts>();
  const edit = <T,>(plan: EditPlan<T>) => editOrRoute({ paths: f.paths, store: async (gate) => {
    const fresh = await pluginFacts(f.paths.configFile, f.paths.database);
    const store = changeStore(f.paths.configFile, fresh, gate);
    facts.set(store, fresh);
    return store;
  } }, plan);
  const claude = (setup: SetupCatalog) => setup.providers.find((each) => each.id === "anthropic")!;
  const daemon = await f.start();
  const lock = await holdInstanceLock(f.paths.stateDir);
  let running: SetupCatalog;
  try {
    running = (await onboardingStart(edit, (scope) => facts.get(scope)!, () => pluginFacts(f.paths.configFile), async () => ((await f.api("GET", "/api/me"))!.body as MeView).setup)).setup;
  } finally { lock.release(); await daemon.stop(); }
  const stopped = (await onboardingStart(edit, (scope) => facts.get(scope)!, async () => { throw new Error("read apart from the lock"); }, async () => { throw new Error("asked a Household that is stopped"); })).setup;
  for (const [when, setup] of [["running", running], ["stopped", stopped]] as const) {
    expect([when, claude(setup)]).toEqual([when, expect.objectContaining({ runnable: false, plugin: "claude-code", problem: WORDS })]);
    expect([when, offHarnessWords(claude(setup))]).toEqual([when, `Claude Code does not run bots now: ${WORDS}; then set up the bot.`]);
  }
  expect(await sectionNow(f)).toEqual({ enabled: true });
}, 30_000);

test("house doctor with Household stopped says Claude Code can't start, in the daemon's words, and leaves the database as it was", async () => {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, `version: ${CONFIG_VERSION}\nkeys: {}\nplugins:\n  claude-code: {enabled: true, colour: red}\n`);
  const store = new SqliteStore(paths.database);
  try { localCopy(paths.stateDir, store, false); } finally { store.close(); }
  const before = readFileSync(paths.database);
  const healthy = async () => ({ ok: true, stdout: "", stderr: "" });
  const findings = await doctor({ paths, config: new ConfigStore(paths.configFile, withBundledKinds, []), run: healthy, msb: healthy });
  expect(findings).toContainEqual({ ok: false, text: `plugin Claude Code: failed: ${WORDS}` });
  // Its section not read, as the daemon has it: nothing said of what it holds.
  expect(findings.filter(({ text }) => text.includes("colour"))).toEqual([]);
  expect(findings.map(({ text }) => text).find((text) => text.startsWith("images built here"))).toContain("claude-code-tmux (plugin failed)");
  expect(readFileSync(paths.database).equals(before)).toBe(true);
});

test("records of the local plugins that can't be read: not started, every write refused; read again, it starts at the next reload. Offline, a database that can't be opened: the same", async () => {
  const f = await v0240("none", undefined);
  const store = new SqliteStore(fixtureDatabase(f.paths.stateDir));
  let failing = true;
  const records = new Proxy(store.plugins, { get: (target, name, receiver) => (name === "list" ? () => { if (failing) throw new Error("database is locked"); return target.list(); } : Reflect.get(target, name, receiver)) });
  const daemon = await f.start({ plugins: { records } });
  try {
    expect(await claudeView(f)).toMatchObject({ state: "failed", reason: UNREADABLE });
    for (const path of ["enable", "disable"]) expect((await f.api("POST", `/api/plugins/claude-code/${path}`, {}))!).toMatchObject({ status: 409, body: { error: UNREADABLE } });
    expect(await sectionNow(f)).toBeUndefined();
    failing = false;
    await f.reload();
    expect((await claudeView(f)).state).toBe("active");
    await waitFor(() => launched(f), 10_000);
    // Running, a read that fails stops nothing.
    failing = true;
    await f.reload();
    expect((await claudeView(f)).state).toBe("active");
  } finally {
    await daemon.stop();
    store.close();
  }
  const folder = join(f.paths.stateDir, "not-a-database");
  mkdirSync(folder);
  expect(legacyBlocks(folder, bundledPlugins(), bundledManifest).get("claude-code")).toBe(UNREADABLE);
  await expect(runPlugins({ ...f.paths, database: folder }, f.config, "plugin", ["disable", "claude-code"], {}, undefined, undefined, editVia(f.paths, f.config))).rejects.toThrow(UNREADABLE);
}, 30_000);

test("a removed copy's `enabled: false` left behind: Claude Code off with the usual notice, daemon and offline alike; the owner turns it on", async () => {
  const f = await v0240("removed", { enabled: false });
  const daemon = await f.start();
  try {
    expect(await claudeView(f)).toMatchObject({ state: "disabled" });
    const daemonBot = botProblem(await status(f));
    expect(daemonBot).toContain("off");
    expect(launched(f)).toBe(false);
    expect(await offline(f.paths, f.config)).toEqual({ blocked: undefined, harness: false, bot: daemonBot, image: "claude-code-tmux (plugin off)" });
    expect((await f.api("POST", "/api/plugins/claude-code/enable", {}))!.status).toBe(200);
    expect((await claudeView(f)).state).toBe("active");
    await waitFor(() => launched(f), 10_000);
    expect(await sectionNow(f)).toEqual({ enabled: true });
  } finally {
    await daemon.stop();
  }
  // With no copy, an offline write is the owner's as any plugin's.
  expect(await runPlugins(f.paths, f.config, "plugin", ["disable", "claude-code"], {}, undefined, undefined, editVia(f.paths, f.config))).toBe(true);
  expect(await sectionNow(f)).toEqual({ enabled: false });
}, 30_000);

test("words its section holds that Claude Code doesn't read, left by the removed copy: warned, never fatal, daemon and offline alike", async () => {
  const f = await v0240("removed", { colour: "red" });
  const daemon = await f.start();
  try {
    expect(await claudeView(f)).toMatchObject({ state: "active", warning: "its section in household.yaml has 'colour', which Household does not read: only enabled and settings" });
    await waitFor(() => launched(f), 10_000);
  } finally {
    await daemon.stop();
  }
  expect(await offline(f.paths, f.config)).toEqual({ blocked: undefined, harness: true, bot: undefined, image: "claude-code-tmux" });
}, 30_000);

const SETTINGS = "its settings in household.yaml: it has no setting \"theme\"";

test("a setting Claude Code doesn't have, left by the removed copy: the generic rule (its settings refused, said why), and the owner's settings write is the way out", async () => {
  const f = await v0240("removed", { settings: { theme: "blue" } });
  const daemon = await f.start();
  try {
    expect(await claudeView(f)).toMatchObject({ state: "failed", reason: SETTINGS });
    // Offline, the same: not working, with the same words, the bot's problem the daemon's, the image marked failed.
    const daemonBot = botProblem(await status(f));
    expect(daemonBot).toContain(SETTINGS);
    expect(await offline(f.paths, f.config)).toEqual({ blocked: undefined, harness: false, bot: daemonBot, image: "claude-code-tmux (plugin failed)" });
    expect((await f.api("PUT", "/api/plugins/claude-code/settings", { settings: {} }))!.status).toBe(200);
    expect((await claudeView(f)).state).toBe("active");
    await waitFor(() => launched(f), 10_000);
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("the breaker is untouched: crash history under the id is left as it was while the copy blocks, another id's too", async () => {
  const f = await v0240("installed", undefined);
  const marker = new StartMarker(markerPath(f.paths.stateDir));
  for (const id of ["claude-code", "claude-code", "telegram", "telegram"]) marker.died(id);
  const daemon = await f.start();
  try { expect(await claudeView(f)).toMatchObject({ state: "failed", reason: WORDS }); } finally { await daemon.stop(); }
  expect(marker.stopped("claude-code")).toBeDefined();
  expect(marker.stopped("telegram")).toBeDefined();
}, 30_000);

test("the offline check never migrates: an empty database, one of an older schema with no records' table, and none at all", () => {
  const dir = tempDir();
  const empty = join(dir, "empty.db");
  new Database(empty).close();
  const old = join(dir, "old.db");
  const db = new Database(old);
  db.run("PRAGMA user_version = 3; CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)");
  db.close();
  for (const path of [empty, old]) {
    const before = readFileSync(path);
    expect(legacyBlocks(path, bundledPlugins(), bundledManifest).size).toBe(0);
    expect(readFileSync(path).equals(before)).toBe(true);
  }
  expect(legacyBlocks(join(dir, "none.db"), bundledPlugins(), bundledManifest).size).toBe(0);
});

test("house doctor with Household stopped says why Claude Code's settings fail it, with no bot at all", async () => {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, `version: ${CONFIG_VERSION}\nkeys: {}\nplugins:\n  claude-code: {settings: {theme: blue}}\n`);
  const healthy = async () => ({ ok: true, stdout: "", stderr: "" });
  const findings = await doctor({ paths, config: new ConfigStore(paths.configFile, withBundledKinds, []), run: healthy, msb: healthy });
  expect(findings).toContainEqual({ ok: false, text: `plugin Claude Code: failed: ${SETTINGS}` });
  expect(findings.map(({ text }) => text).find((text) => text.startsWith("images built here"))).toContain("claude-code-tmux (plugin failed)");
});

test("a setting that refers to itself through an alias: Claude Code fails for it alone, the daemon starts; read again it stays failed, corrected it starts", async () => {
  const f = await v0240("none", undefined);
  writeFileSync(f.paths.configFile, `${readFileSync(f.paths.configFile, "utf8")}plugins:\n  claude-code:\n    settings: &prefs {theme: *prefs}\n`);
  const daemon = await f.start();
  try {
    expect(await claudeView(f)).toMatchObject({ state: "failed", reason: SETTINGS });
    await f.reload();
    expect(await claudeView(f)).toMatchObject({ state: "failed", reason: SETTINGS });
    const doc = parseDocument(readFileSync(f.paths.configFile, "utf8"));
    doc.setIn(["plugins", "claude-code"], { settings: {} });
    writeFileSync(f.paths.configFile, doc.toString());
    await f.reload();
    expect((await claudeView(f)).state).toBe("active");
    await waitFor(() => launched(f), 10_000);
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("offline, records that can't be told are unknown, never none: a state folder that can't be searched, the records' table gone under its owner's version; an override flag that isn't 1 is no override, as the daemon reads it", async () => {
  const f = await v0240("installed", { enabled: true });
  const blocks = () => legacyBlocks(f.paths.database, bundledPlugins(), bundledManifest).get("claude-code");
  chmodSync(f.paths.stateDir, 0o000);
  try {
    expect(blocks()).toBe(UNREADABLE);
    // Its state folder unsearchable: not even the daemon's lock can be taken there, so nothing is written.
    await expect(runPlugins(f.paths, f.config, "plugin", ["disable", "claude-code"], {}, undefined, undefined, editVia(f.paths, f.config))).rejects.toThrow("the daemon's lock can't be taken");
  } finally { chmodSync(f.paths.stateDir, 0o700); }
  expect(await sectionNow(f)).toEqual({ enabled: true });
  const raw = (sql: string) => { const db = new Database(f.paths.database); try { db.run(sql); } finally { db.close(); } };
  raw("UPDATE plugins SET override = 2 WHERE id = 'claude-code'");
  expect(blocks()).toBe(WORDS);
  const daemon = await f.start();
  try { expect(await claudeView(f)).toMatchObject({ state: "failed", reason: WORDS }); } finally { await daemon.stop(); }
  raw("DROP TABLE plugins");
  expect(blocks()).toBe(UNREADABLE);
  await expect(runPlugins(f.paths, f.config, "plugin", ["disable", "claude-code"], {}, undefined, undefined, editVia(f.paths, f.config))).rejects.toThrow(UNREADABLE);
  expect(await sectionNow(f)).toEqual({ enabled: true });
}, 30_000);

test("a start's local plugins that could run leave out a copy of a bundled plugin's id not added in place of it: interrupted starts never lay deaths to it", () => {
  const sections = { "claude-code": { enabled: true }, notes: { enabled: true }, telegram: { enabled: true }, idle: { enabled: false } };
  const bundled = new Set(["claude-code", "telegram"]);
  expect(localOnAtStart([{ id: "claude-code", override: false }, { id: "notes", override: false }, { id: "telegram", override: true }, { id: "idle", override: false }], sections, bundled)).toEqual(["notes", "telegram"]);
});

test("house doctor leaves the blocking copy's names out: a workspace feature only it provided is warned as the daemon warns it", async () => {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, `version: ${CONFIG_VERSION}\nkeys: {}\nplugins:\n  claude-code: {enabled: true}\n`);
  const config = new ConfigStore(paths.configFile, withBundledKinds, []);
  await config.createHouse("work");
  await config.setHouseFeatures("work", { features: { "claude-code": true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }, ["claude-code"]);
  const store = new SqliteStore(paths.database);
  try { localCopy(paths.stateDir, store, false, { switch: { label: "Notes", description: "Notes", default: true } }); } finally { store.close(); }
  const healthy = async () => ({ ok: true, stdout: "", stderr: "" });
  const findings = await doctor({ paths, config, run: healthy, msb: healthy });
  expect(findings.filter((finding) => finding.text.includes("feature")).map(({ text }) => text)).toEqual(["workspace work: feature 'claude-code' is none this Household has (one removed, or the config is from a newer Household): it is kept as written, and ignored"]);
});

test("a copy found while Claude Code is off (records unreadable at a reload): failed with the refusal, not off with a way to turn it on", async () => {
  const f = await v0240("none", { enabled: false });
  const store = new SqliteStore(fixtureDatabase(f.paths.stateDir));
  let failing = false;
  const records = new Proxy(store.plugins, { get: (target, name, receiver) => (name === "list" ? () => { if (failing) throw new Error("database is locked"); return target.list(); } : Reflect.get(target, name, receiver)) });
  const daemon = await f.start({ plugins: { records } });
  try {
    expect((await claudeView(f)).state).toBe("disabled");
    writeSection(f.paths.configFile, { enabled: true });
    failing = true;
    await f.reload();
    expect(await claudeView(f)).toMatchObject({ state: "failed", reason: UNREADABLE });
    expect(botProblem(await status(f))).toContain(UNREADABLE);
    expect((await f.api("POST", "/api/plugins/claude-code/enable", {}))!).toMatchObject({ status: 409, body: { error: UNREADABLE } });
    failing = false;
    await f.reload();
    expect((await claudeView(f)).state).toBe("active");
  } finally {
    await daemon.stop();
    store.close();
  }
}, 30_000);

test("house doctor with Household running: a settings edit it refused leaves the plugin and its bot as they run, said apart as a problem for the next start", async () => {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, `version: ${CONFIG_VERSION}\nkeys: {}\nplugins:\n  claude-code: {settings: {theme: blue}}\n`);
  const config = new ConfigStore(paths.configFile, withBundledKinds, []);
  await config.addKey("claude", { provider: "anthropic", value: "sk-ant-oat01-doctor-test" });
  await config.createHouse("work");
  await config.addPet("work", "claude", { title: "Claude", agent: "claude-code-tmux", key: "claude" });
  const healthy = async () => ({ ok: true, stdout: "", stderr: "" });
  const control = await serveControl(paths.socket, { "/status": async () => ({ state: "running", subjects: [], pets: [{ house: "work", pet: "claude", agent: "claude-code-tmux", container: "household.work.claude", state: "running" }], plugins: [] }) });
  try {
    const texts = (await doctor({ paths, config, run: healthy, msb: healthy })).map(({ text }) => text);
    expect(texts.find((text) => text.startsWith("images built here"))).toContain("claude-code-tmux,");
    expect(texts.find((text) => text.startsWith("config: valid"))).toContain("bots: 1 (");
    expect(texts).toContain(`plugin Claude Code: ${SETTINGS}: it runs on as it was, and fails at Household's next start until this is fixed`);
    expect(texts.filter((text) => text.includes("failed: its settings"))).toEqual([]);
  } finally { await control.stop(); }
});

test("settings that are a number JSON can't write (.inf): failed for them; the owner's empty replacement through the API starts it", async () => {
  const f = await v0240("none", undefined);
  writeFileSync(f.paths.configFile, `${readFileSync(f.paths.configFile, "utf8")}plugins:\n  claude-code:\n    settings: .inf\n`);
  const daemon = await f.start();
  try {
    expect((await claudeView(f)).state).toBe("failed");
    expect((await f.api("PUT", "/api/plugins/claude-code/settings", { settings: {} }))!.status).toBe(200);
    expect((await claudeView(f)).state).toBe("active");
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("settings that refer to themselves: the settings view answers, cut where they refer back, with what is wrong", async () => {
  const f = await v0240("none", undefined);
  writeFileSync(f.paths.configFile, `${readFileSync(f.paths.configFile, "utf8")}plugins:\n  claude-code:\n    settings: &prefs {theme: *prefs}\n`);
  const daemon = await f.start();
  try {
    const view = (await f.api("GET", "/api/plugins/claude-code/settings"))!;
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ written: { theme: { theme: "(refers back to itself)" } }, problem: expect.stringContaining("theme") });
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("turned off while running as the records can't be read: failed with the refusal once its turn-off is over (its run untouchable meanwhile), never off with a way to turn it on", async () => {
  const f = await v0240("none", undefined);
  const store = new SqliteStore(fixtureDatabase(f.paths.stateDir));
  let failing = false;
  const records = new Proxy(store.plugins, { get: (target, name, receiver) => (name === "list" ? () => { if (failing) throw new Error("database is locked"); return target.list(); } : Reflect.get(target, name, receiver)) });
  const daemon = await f.start({ plugins: { records } });
  try {
    expect((await claudeView(f)).state).toBe("active");
    failing = true;
    writeSection(f.paths.configFile, { enabled: false });
    await f.reload();
    // Its run turning off is untouchable (p6-design.md §4.7): failed with why as its finish ends, never cut.
    for (const until = Date.now() + 10_000; (await claudeView(f)).state !== "failed" && Date.now() < until;) await Bun.sleep(50);
    expect(await claudeView(f)).toMatchObject({ state: "failed", reason: UNREADABLE });
    expect(botProblem(await status(f))).toContain(UNREADABLE);
  } finally {
    await daemon.stop();
    store.close();
  }
}, 30_000);

test("a block that clears on a plugin the breaker stopped: the stop's reason again, the stop kept; while blocked, no retry advice the guard refuses", async () => {
  const f = await v0240("none", undefined);
  const marker = new StartMarker(markerPath(f.paths.stateDir));
  marker.died("claude-code");
  marker.died("claude-code");
  const reason = marker.stopped("claude-code")!.reason;
  const store = new SqliteStore(fixtureDatabase(f.paths.stateDir));
  let failing = false;
  const records = new Proxy(store.plugins, { get: (target, name, receiver) => (name === "list" ? () => { if (failing) throw new Error("database is locked"); return target.list(); } : Reflect.get(target, name, receiver)) });
  const daemon = await f.start({ plugins: { records } });
  try {
    expect(await claudeView(f)).toMatchObject({ state: "failed", reason, breaker: true });
    failing = true;
    await f.reload();
    const blocked = await claudeView(f);
    expect({ reason: blocked.reason, breaker: blocked.breaker }).toEqual({ reason: UNREADABLE, breaker: undefined });
    expect(pluginLine(blocked)).not.toContain("plugin enable");
    failing = false;
    await f.reload();
    expect(await claudeView(f)).toMatchObject({ state: "failed", reason, breaker: true });
    expect(marker.stopped("claude-code")).toBeDefined();
  } finally {
    await daemon.stop();
    store.close();
  }
}, 30_000);

test("house doctor never reads the blocking copy's manifest, whatever id it names; a folder whose manifest names another id counts for nothing, as the daemon has it", async () => {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, `version: ${CONFIG_VERSION}\nkeys: {}\n`);
  const config = new ConfigStore(paths.configFile, withBundledKinds, []);
  await config.createHouse("work");
  await config.setHouseFeatures("work", { features: { notes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }, ["notes"]);
  const store = new SqliteStore(paths.database);
  try { localCopy(paths.stateDir, store, false); } finally { store.close(); }
  const notes = (folder: string) => {
    mkdirSync(join(pluginsDir(paths.stateDir), folder), { recursive: true });
    writeFileSync(join(pluginsDir(paths.stateDir), folder, "package.json"), JSON.stringify({ name: "household-plugin-notes", version: "1.0.0", type: "module", engines: { household: ">=0.0.0" }, household: { id: "notes", label: "Notes", description: "Notes", entry: { daemon: "./daemon.ts" }, grants: [], provides: { switch: { label: "Notes", description: "Notes", default: true } } } }));
  };
  notes("claude-code");
  notes("stray");
  const healthy = async () => ({ ok: true, stdout: "", stderr: "" });
  const findings = await doctor({ paths, config, run: healthy, msb: healthy });
  expect(findings.filter((finding) => finding.text.includes("feature")).map(({ text }) => text)).toEqual(["workspace work: feature 'notes' is none this Household has (one removed, or the config is from a newer Household): it is kept as written, and ignored"]);
});
