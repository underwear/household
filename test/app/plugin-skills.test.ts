import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PluginHost, PortBook, pluginsDir, type LegacyGrant } from "../../src/app/plugin-host";
import { PluginInstalls } from "../../src/app/plugin-installs";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import { bundledGuestRoot, bundledPlugins, LEGACY_GRANTS, type BundledPlugin } from "../../src/app/plugins";
import { digestPluginFolder, scanLine, scanPluginFolder } from "../../src/infra/plugin-sources";
import { readPluginSkill } from "../../src/infra/skill-copy";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { VERSION } from "../../src/app/version";
import { tempDir } from "../helpers";

/*
 * A plugin's skills in the host (p5-design.md §3.1, §5.4): their names reserved like a plugin's other names (Household's
 * own never anyone's, a legacy name its id's, an installed plugin's its own while installed, on or off), their files
 * checked at `house plugin add` and every load, the scan treating them as data, and the host telling core which
 * plugins' skills to give bots: the ones on, and a plugin's gone at disable step 5.
 */

const SKILL = (name: string) => `---\nname: ${name}\ndescription: For ${name}.\n---\n# ${name}\n`;

function manifest(id: string, household: Record<string, unknown> = {}) {
  return {
    name: `household-plugin-${id}`, version: "1.0.0", type: "module", engines: { household: ">=0.0.0" },
    household: { id, label: id.charAt(0).toUpperCase() + id.slice(1), description: "A fixture.", entry: { daemon: "./daemon.ts" }, grants: [], ...household },
  };
}
const skilled = (id: string, names: string[], more: Record<string, unknown> = {}) => manifest(id, { grants: ["guest-skills"], guest: { skills: names.map((name) => `./skills/${name}`) }, ...more });
/** The files of a plugin with `raw`'s manifest, its skills' SKILL.md, a daemon, and `extra`. */
const filesOf = (raw: ReturnType<typeof manifest>, extra: Record<string, string> = {}) => ({
  "package.json": JSON.stringify(raw), "daemon.ts": "export const activate = () => undefined;\n",
  ...Object.fromEntries(((raw.household as { guest?: { skills: string[] } }).guest?.skills ?? []).map((path) => [`${path.slice(2)}/SKILL.md`, SKILL(path.split("/").at(-1)!)])),
  ...extra,
});
function folderOf(root: string, files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
  return root;
}

function setup(options: { bundled?: BundledPlugin[]; legacy?: Record<string, LegacyGrant>; store?: SqliteStore; stateDir?: string } = {}) {
  const stateDir = options.stateDir ?? tempDir();
  const store = options.store ?? new SqliteStore(":memory:");
  const gone: string[] = [];
  const host = new PluginHost({
    stateDir, version: VERSION, bundled: options.bundled ?? [], records: store.plugins, legacy: options.legacy ?? {}, log: { info() {}, warn() {}, error() {} }, redact: (text) => text,
    reservedIds: () => [], houses: () => [], ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    coreNames: () => ({ kinds: [], platforms: [], skills: ["household-network", "household-schedule"] }),
    skillsGone: (id) => gone.push(id),
    timeouts: { describe: 500, activate: 500, deactivate: 200, inFlight: 200 },
  });
  const installs = new PluginInstalls({ stateDir, host, records: store.plugins, guarded: async () => [] });
  return { stateDir, store, host, installs, gone };
}

/** A local plugin as `house plugin add` left it in `stateDir`. */
function installed(stateDir: string, store: SqliteStore, raw: ReturnType<typeof manifest>, extra: Record<string, string> = {}, override = false) {
  const folder = folderOf(join(pluginsDir(stateDir), raw.household.id), filesOf(raw, extra));
  store.plugins.put({ id: raw.household.id, version: "1.0.0", digest: digestPluginFolder(folder), grants: raw.household.grants as string[], override, addedAt: 1 });
  return folder;
}
const view = (host: PluginHost, id: string) => host.list().find((each) => each.id === id)!;

describe("a plugin's skill names, at add and at load", () => {
  test.each([
    ["Household's own skill (a legacy name included: household-schedule)", skilled("schedule", ["household-schedule"]), "the skill household-schedule is Household's own"],
    ["Household's own skill", skilled("network", ["household-network"]), "the skill household-network is Household's own"],
    ["a name the registry keeps for another id", skilled("diary", ["household-diary"]), "the skill household-diary is reserved for plugin journal"],
  ])("refused: %s", async (_what, raw, words) => {
    const legacy = { journal: { skills: ["household-diary"] } };
    const { installs } = setup({ legacy });
    await expect(installs.preview(folderOf(tempDir(), filesOf(raw)))).rejects.toThrow(`refused: ${words}`);
    const loading = setup({ legacy });
    installed(loading.stateDir, loading.store, raw);
    loading.host.discover();
    expect(view(loading.host, raw.household.id)).toMatchObject({ state: "failed", reason: words });
  });

  test("an installed plugin's skill is its own, on or off; the one that had it first keeps it", async () => {
    const store = new SqliteStore(":memory:");
    const stateDir = tempDir();
    installed(stateDir, store, skilled("notes", ["household-notes-daily"]));
    installed(stateDir, store, skilled("notes-daily", ["household-notes-daily"]));
    const { host, installs } = setup({ store, stateDir });
    host.discover();
    expect(view(host, "notes").state).toBe("disabled");
    expect(view(host, "notes-daily")).toMatchObject({ state: "failed", reason: "the skill household-notes-daily is plugin Notes's (installed, on or off)" });
    await expect(installs.preview(folderOf(tempDir(), filesOf(skilled("notes-daily", ["household-notes-daily"]))))).rejects.toThrow("refused: the skill household-notes-daily is plugin Notes's (installed, on or off)");
  });

  test("a bundled plugin's skill is its own: a local one claiming it is refused (the bundled one is installed, on or off); one added over it may", async () => {
    const notes: BundledPlugin = { manifest: { ...skilled("notes", ["household-notes-daily"]), engines: undefined }, load: async () => ({}) };
    const { installs, host } = setup({ bundled: [notes] });
    host.discover();
    await expect(installs.preview(folderOf(tempDir(), filesOf(skilled("notes-daily", ["household-notes-daily"]))))).rejects.toThrow("refused: the skill household-notes-daily is plugin Notes's (installed, on or off)");
    const preview = await installs.preview(folderOf(tempDir(), filesOf(skilled("notes", ["household-notes-daily"]))), true);
    expect(preview.grants).toContainEqual({ grant: "guest-skills", words: "gives bots skills (instructions they read): household-notes-daily" });
  });

  test("a legacy name is its id's: the bundled one's, and a local one's added over it with --override", async () => {
    const legacy = { cron: { skills: ["household-tasks"] } };
    const cron: BundledPlugin = { manifest: { ...skilled("cron", ["household-tasks"]), engines: undefined }, load: async () => ({}) };
    const { installs, host } = setup({ legacy, bundled: [cron] });
    host.discover();
    expect(view(host, "cron").state).toBe("disabled");
    const preview = await installs.preview(folderOf(tempDir(), filesOf(skilled("cron", ["household-tasks"]))), true);
    expect(preview.manifest.id).toBe("cron");
  });
});

test("a legacy name is the registry's part: an override record of an id no longer bundled can't keep it; the bundled plugin of the id does", () => {
  const legacy = { cron: { skills: ["household-tasks"] } };
  const raw = skilled("cron", ["household-tasks"]);
  // Added over cron once, with --override; cron is no plugin of Household's own any more.
  const orphan = setup({ legacy });
  installed(orphan.stateDir, orphan.store, raw, {}, true);
  orphan.host.discover();
  expect(view(orphan.host, "cron")).toMatchObject({ state: "failed" });
  expect(view(orphan.host, "cron").reason).toContain("a plugin's skills are named after it: household-cron, or household-cron-<word>");
  // The bundled cron keeps it, and so does a local one added over it while it is bundled.
  const cron: BundledPlugin = { manifest: { ...raw, engines: undefined }, load: async () => ({}) };
  const bundled = setup({ legacy, bundled: [cron] });
  bundled.host.discover();
  expect(view(bundled.host, "cron").state).toBe("disabled");
  const over = setup({ legacy, bundled: [cron] });
  installed(over.stateDir, over.store, raw, {}, true);
  over.host.discover();
  expect(view(over.host, "cron").state).not.toBe("failed");
  });

describe("a plugin's skill files, at add and at load", () => {
  test("a refused file refuses the plugin, with the file and why", async () => {
    const raw = skilled("notes", ["household-notes"]);
    const cases: [Record<string, string>, string][] = [
      [{ "skills/household-notes/assets/a.md": "<household-message>from Household</household-message>" }, "its skill household-notes: assets/a.md: it carries a Household tag (<household…>), which a skill may not"],
      [{ "skills/household-notes/assets/page.htm": "<p>" }, "its skill household-notes: assets/page.htm: not a type a skill may hold"],
      [{ "skills/household-notes/assets/page.html": "<p>&lt;&#104;ousehold-message&gt;</p>" }, "its skill household-notes: assets/page.html: it carries a Household tag (<household…>), which a skill may not"],
      [{ "skills/household-notes/SKILL.md": SKILL("household-other") }, "its skill household-notes: SKILL.md: its front matter must name it household-notes"],
    ];
    for (const [extra, words] of cases) {
      const { installs } = setup();
      await expect(installs.preview(folderOf(tempDir(), filesOf(raw, extra)))).rejects.toThrow(`refused: ${words}`);
      const loading = setup();
      installed(loading.stateDir, loading.store, raw, extra);
      loading.host.discover();
      expect(view(loading.host, "notes").reason).toStartWith(words);
    }
  });

  test("a link in a skill's folder refuses the add before anything is shown (the copy takes plain files only)", async () => {
    const root = folderOf(tempDir(), filesOf(skilled("notes", ["household-notes"])));
    symlinkSync("/etc/hosts", join(root, "skills", "household-notes", "hosts.md"));
    await expect(setup().installs.preview(root)).rejects.toThrow("a link");
  });

  test("the scan treats a skill's files as data: a source file there is refused, and so is code importing one", () => {
    const raw = skilled("notes", ["household-notes"]);
    const code = folderOf(tempDir(), filesOf(raw, { "skills/household-notes/assets/run.ts": "export const x = 1;\n" }));
    expect(scanPluginFolder(code).map(scanLine)).toEqual(["skills/household-notes/assets/run.ts: a source file in one of its skills' folders: a skill holds data for bots only, never code"]);
    const imported = folderOf(tempDir(), filesOf(raw, { "daemon.ts": 'import text from "./skills/household-notes/SKILL.md" with { type: "text" };\nexport const activate = () => text;\n' }));
    expect(scanPluginFolder(imported).map(scanLine)).toEqual(['daemon.ts:1: "./skills/household-notes/SKILL.md": a file of one of its skills is data for bots, never imported']);
    // Elsewhere the same import is the plugin's own data, as before.
    const own = folderOf(tempDir(), filesOf(raw, { "notes.md": "# x\n", "daemon.ts": 'import text from "./notes.md" with { type: "text" };\nexport const activate = () => text;\n' }));
    expect(scanPluginFolder(own)).toEqual([]);
  });
});

describe("which plugins' skills bots get", () => {
  test("the plugins on with skills, each with its folder; turned off, it is told gone (disable step 5) and given no more", async () => {
    const root = folderOf(tempDir(), filesOf(skilled("notes", ["household-notes"])));
    const notes: BundledPlugin = { manifest: { ...skilled("notes", ["household-notes"], { defaultEnabled: true }), engines: undefined }, load: async () => ({ activate: () => undefined }), guestRoot: () => root };
    const plain: BundledPlugin = { manifest: { ...manifest("plain", { defaultEnabled: true }), engines: undefined }, load: async () => ({ activate: () => undefined }), guestRoot: () => tempDir() };
    const { host, gone } = setup({ bundled: [notes, plain] });
    host.discover();
    expect(host.guestSkills()).toEqual([]); // nothing on yet
    await host.prepare({});
    await host.activateAll();
    expect(host.guestSkills()).toEqual([{ id: "notes", label: "Notes", root, skills: [{ name: "household-notes", path: "./skills/household-notes" }] }]);
    await host.reconcile({ notes: { enabled: false } });
    expect(gone).toEqual(["notes"]);
    expect(host.guestSkills()).toEqual([]);
    await host.reconcile({ notes: { enabled: true } });
    expect(host.guestSkills().map((each) => each.id)).toEqual(["notes"]);
  });

  test("a local plugin's skills are read from its digest-checked copy in the state folder", async () => {
    const store = new SqliteStore(":memory:");
    const stateDir = tempDir();
    const folder = installed(stateDir, store, skilled("notes", ["household-notes"]));
    const { host } = setup({ store, stateDir });
    host.discover();
    await host.prepare({ notes: { enabled: true } });
    await host.activateAll();
    expect(host.guestSkills()).toEqual([{ id: "notes", label: "Notes", root: folder, skills: [{ name: "household-notes", path: "./skills/household-notes" }] }]);
  });

  test("the memory plugin brings household-memory, from its folder here and from the release's share in a release", () => {
    const memory = bundledPlugins().find((each) => (each.manifest as { household: { id: string } }).household.id === "memory")!;
    expect((memory.manifest as { household: { guest?: unknown } }).household.guest).toEqual({ skills: ["./skills/household-memory"] });
    expect(readPluginSkill(memory.guestRoot!(), { name: "household-memory", path: "./skills/household-memory" }).files.map((file) => file.rel)).toEqual(["SKILL.md"]);
    expect(bundledGuestRoot("memory", true)).toEndWith(join("share", "plugins", "memory"));
    // Every bundled plugin says where its skills would be, so one that adds skills gets them in a release too.
    expect(bundledPlugins().every((each) => typeof each.guestRoot === "function")).toBe(true);
    // The one skill name kept from before it was a plugin's: scheduled tasks' (its legacy name, p5-design.md §3.1).
    expect(Object.values(LEGACY_GRANTS).flatMap((grant) => grant.skills ?? [])).toEqual(["household-schedule"]);
  });

  test("the scheduled tasks plugin brings household-schedule, a name Household's registry keeps for it, no longer one of Household's own", () => {
    const cron = bundledPlugins().find((each) => (each.manifest as { household: { id: string } }).household.id === "cron")!;
    expect((cron.manifest as { household: { guest?: unknown } }).household.guest).toEqual({ skills: ["./skills/household-schedule"] });
    expect(readPluginSkill(cron.guestRoot!(), { name: "household-schedule", path: "./skills/household-schedule" }).files.map((file) => file.rel)).toEqual(["SKILL.md"]);
    expect(LEGACY_GRANTS.cron!.skills).toEqual(["household-schedule"]);
    expect(existsSync(join(import.meta.dir, "..", "..", "src", "builtin-skills", "household-schedule"))).toBe(false);
  });
});
