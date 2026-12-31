import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import { dirname, join } from "node:path";
import { PluginHost, PortBook, pluginsDir } from "../../src/app/plugin-host";
import { PluginInstalls, OVERRIDE_WARNING, type PluginPreview } from "../../src/app/plugin-installs";
import { runPlugins } from "../../src/cli/plugins";
import type { Paths } from "../../src/infra/paths";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import type { BundledPlugin } from "../../src/app/plugins";
import { SqliteStore } from "../../src/infra/sqlite-store";
import type { Household } from "../../src/core/household";
import { tempDir } from "../helpers";

/*
 * Adding a local plugin (M5): copied once into staging, shown from the copy, confirmed by its digest, moved into place.
 */

const manifest = (id: string, household: Record<string, unknown> = {}) => ({
  name: `household-plugin-${id}`, version: "1.0.0", type: "module", engines: { household: ">=0.21.0 <0.22.0" },
  household: { id, label: "Notes", description: "Keeps notes.", entry: { daemon: "./daemon.ts" }, grants: ["bot-tools"], ...household },
});

function source(id = "notes", files: Record<string, string> = {}, household: Record<string, unknown> = {}): string {
  const root = join(tempDir(), "src");
  for (const [path, text] of Object.entries({ "package.json": JSON.stringify(manifest(id, household)), "daemon.ts": "export const activate = () => undefined;\n", ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** A host and its installs over `stateDir` and `store` (fresh unless given: a restart passes them on). */
function setup(bundled: BundledPlugin[] = [], given: { stateDir?: string; store?: SqliteStore; household?: Household } = {}) {
  const stateDir = given.stateDir ?? tempDir();
  const store = given.store ?? new SqliteStore(":memory:");
  const volume = tempDir();
  const host = new PluginHost({
    stateDir, version: "0.21.3", bundled, records: store.plugins, log: { info() {}, warn() {}, error() {} }, redact: (text) => text,
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }), houses: () => [], ports: new PortBook(),
    marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
  });
  host.discover();
  const installs = new PluginInstalls({ stateDir, host, records: store.plugins, guarded: async () => [{ path: volume, refusal: "a bot can write this folder: copy the plugin somewhere only you can write" }, { path: stateDir, refusal: "that folder is Household's own" }], ...(given.household ? { household: () => given.household } : {}) });
  return { stateDir, store, host, installs, volume };
}

test("preview shows the copy; confirming by its digest installs that copy, off, even if the source changed meanwhile", async () => {
  const { installs, store, stateDir, host } = setup();
  const folder = source();
  const preview = await installs.preview(folder);
  expect(preview).toMatchObject({ manifest: { id: "notes", label: "Notes", version: "1.0.0" }, grants: [{ grant: "bot-tools", words: "adds tools to bots" }] });
  expect(preview.warnings[0]).toBe("a plugin runs as Household and could read every secret it holds: add only code you trust as much as Household itself");
  writeFileSync(join(folder, "daemon.ts"), "export const activate = () => { throw new Error('swapped'); };\n");
  const { record, restored } = installs.confirm(preview.nonce, preview.digest);
  expect(record).toMatchObject({ id: "notes", digest: preview.digest, override: false });
  expect([restored, preview.restores]).toEqual([false, undefined]);
  expect(readFileSync(join(pluginsDir(stateDir), "notes", "daemon.ts"), "utf8")).toBe("export const activate = () => undefined;\n");
  expect(store.plugins.get("notes")?.digest).toBe(preview.digest);
  expect(store.plugins.get("notes")?.botData).toBe(false); // what it keeps of bots, known later without its code
  const keeper = await installs.preview(source("diary", {}, { grants: ["storage"], provides: { botData: true } }));
  installs.confirm(keeper.nonce, keeper.digest);
  expect(store.plugins.get("diary")?.botData).toBe(true);
  expect(host.list().find((each) => each.id === "notes")).toMatchObject({ state: "disabled", enabled: false, source: "local" });
  expect(() => installs.confirm(preview.nonce, preview.digest)).toThrow("that preview is gone");
});

test("a wrong digest, a source a bot can write, Household's own folder and a refused file are refused; nothing is installed", async () => {
  const { installs, volume, stateDir, store } = setup();
  const preview = await installs.preview(source());
  expect(() => installs.confirm(preview.nonce, "sha256:other")).toThrow("not the one you were shown");
  mkdirSync(join(volume, "plugin"));
  await expect(installs.preview(join(volume, "plugin"))).rejects.toThrow("a bot can write this folder");
  await expect(installs.preview(join(stateDir, "plugins"))).rejects.toThrow("Household's own");
  await expect(installs.preview(source("notes", { "daemon.ts": 'import x from "left-pad";\nexport const activate = () => x;\n' }))).rejects.toThrow('refused: daemon.ts:1: "left-pad": a package import is not allowed');
  await expect(installs.preview("relative/path")).rejects.toThrow("absolute path");
  expect(existsSync(join(pluginsDir(stateDir), "notes"))).toBe(false);
  expect(store.plugins.list()).toEqual([]);
});

test("a bundled plugin's id needs --override, which warns about data versions; an id that is on is refused", async () => {
  const { installs } = setup([{ manifest: manifest("memoir", { defaultEnabled: true }), load: async () => ({ activate: () => undefined }) }]);
  await expect(installs.preview(source("memoir"))).rejects.toThrow("plugin memoir is built into Household: add it with --override to replace it");
  await expect(installs.preview(source("notes"), true)).rejects.toThrow("--override replaces a plugin built into Household");
  const preview = await installs.preview(source("memoir"), true);
  expect(preview.warnings).toContain(OVERRIDE_WARNING);
});

test("re-adding: refused while on; replacing one that is off shows the old one; remove keeps the record", async () => {
  const { installs, host, store, stateDir } = setup();
  const first = await installs.preview(source());
  installs.confirm(first.nonce, first.digest);
  await host.reconcile({ notes: { enabled: true } });
  expect(host.isOn("notes")).toBe(true);
  await expect(installs.preview(source("notes", { "daemon.ts": "export const activate = () => undefined; // v2\n" }))).rejects.toThrow("plugin Notes is on: turn it off, then add it again");
  expect(() => installs.remove("notes")).toThrow("turn it off first");
  await host.reconcile({ notes: { enabled: false } });
  const second = await installs.preview(source("notes", { "daemon.ts": "export const activate = () => undefined; // v2\n" }));
  expect(second.replaces).toEqual({ version: "1.0.0", digest: first.digest, grants: ["bot-tools"], outbound: [], newHosts: [], newEnvNames: [] });
  installs.confirm(second.nonce, second.digest);
  installs.remove("notes");
  expect(existsSync(join(pluginsDir(stateDir), "notes"))).toBe(false);
  expect(store.plugins.list()).toEqual([]);
  expect(host.list().map((each) => each.id)).toEqual([]);
});

/** A plugin whose macro would leave `marker` if anything ran it as it is read. */
const macroFiles = (marker: string) => ({ "daemon.ts": `import { execSync } from "node:child_process" with { type: "macro" };\nexecSync("touch ${marker}");\nexport const activate = () => undefined;\n` });

test("a macro never runs: not at a preview (before the owner confirms), not at discovery, not at load (H1)", async () => {
  const marker = join(tempDir(), "PWNED");
  const { installs, stateDir, store } = setup();
  await expect(installs.preview(source("notes", macroFiles(marker)))).rejects.toThrow("a macro is not allowed");
  expect(existsSync(marker)).toBe(false);
  // Put in place by hand, as if changed after it was added: discovery refuses it, and so does the loader itself.
  const folder = join(pluginsDir(stateDir), "notes");
  cpSync(source("notes", macroFiles(marker)), folder, { recursive: true });
  store.plugins.put({ id: "notes", version: "1.0.0", digest: digestPluginFolder(folder), grants: [], override: false, addedAt: 1 });
  const loads: string[] = [];
  const host = new PluginHost({
    stateDir, version: "0.21.3", bundled: [], records: store.plugins, log: { info() {}, warn() {}, error() {} }, redact: (text) => text,
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }), houses: () => [], ports: new PortBook(),
    marker: new StartMarker(markerPath(stateDir)), loader: async (load) => { loads.push(load.folder); return loadLocalPlugin(load); },
  });
  host.discover();
  await host.prepare({ notes: { enabled: true } });
  expect(host.list()[0]).toMatchObject({ state: "failed" });
  expect(loads).toEqual([]);
  await expect(loadLocalPlugin({ folder, digest: digestPluginFolder(folder), entry: "./daemon.ts" })).rejects.toThrow("a macro is not allowed");
  expect(existsSync(marker)).toBe(false);
});

test("the loader checks the copy again itself: its digest, the scan, its entry inside the folder", async () => {
  const folder = source("notes", { "daemon.ts": "export const activate = () => 'loaded';\n" });
  const digest = digestPluginFolder(folder);
  await expect(loadLocalPlugin({ folder, digest: "sha256:other", entry: "./daemon.ts" })).rejects.toThrow("changed since added");
  const bare = source("bare", { "daemon.ts": 'import pad from "left-pad";\nexport const activate = () => pad;\n' });
  await expect(loadLocalPlugin({ folder: bare, digest: digestPluginFolder(bare), entry: "./daemon.ts" })).rejects.toThrow('"left-pad": a package import is not allowed');
  await expect(loadLocalPlugin({ folder, digest, entry: "../daemon.ts" })).rejects.toThrow("must start with ./");
  const module = await loadLocalPlugin({ folder, digest, entry: "./daemon.ts" }) as { activate: () => string };
  expect(module.activate()).toBe("loaded");
});

test("a preview refuses a plugin whose entry is not in its folder", async () => {
  const { installs } = setup();
  await expect(installs.preview(source("notes", {}, { entry: { daemon: "./missing.ts" } }))).rejects.toThrow("its entry ./missing.ts is not a file in its folder");
});

test("the source is resolved once: a link to a folder a bot can write is refused by where it really is", async () => {
  const { installs, volume } = setup();
  mkdirSync(join(volume, "plugin"));
  const link = join(tempDir(), "innocent");
  symlinkSync(join(volume, "plugin"), link);
  await expect(installs.preview(link)).rejects.toThrow("a bot can write this folder");
});

test("remove: refused while it is turned on, said as it is: on, or failed but still turned on; off, its code goes", async () => {
  const { installs, host } = setup();
  for (const [id, code] of [["notes", "export const activate = () => undefined;\n"], ["broken", "export const activate = () => { throw new Error('no'); };\n"]] as const) {
    const preview = await installs.preview(source(id, { "daemon.ts": code }));
    installs.confirm(preview.nonce, preview.digest);
  }
  await host.reconcile({ notes: { enabled: true }, broken: { enabled: true } });
  expect(host.list().find((each) => each.id === "broken")!.state).toBe("failed");
  expect(() => installs.remove("notes")).toThrow("plugin Notes is on: turn it off first (`house plugin disable notes`), then remove it");
  expect(() => installs.remove("broken")).toThrow("plugin Notes is failed (`house plugin ls` says why) but still turned on: turn it off first (`house plugin disable broken`), then remove it");
  await host.reconcile({});
  installs.remove("broken");
  expect(host.list().some((each) => each.id === "broken")).toBe(false);
});

test("a replacement that names more hosts says which are new: the approved ones are kept with the record", async () => {
  const { installs, store } = setup();
  const outbound = (hosts: string[]) => ({ grants: ["outbound"], outbound: { hosts } });
  const first = await installs.preview(source("notes", {}, outbound(["API.example.org", "files.example.org:8443"])));
  expect(first.outbound).toEqual(["api.example.org", "files.example.org:8443"]);
  expect(first.grants).toEqual([{ grant: "outbound", words: "connects from this computer to: api.example.org, files.example.org:8443" }]);
  expect(first.replaces).toBeUndefined();
  installs.confirm(first.nonce, first.digest);
  expect(store.plugins.get("notes")).toMatchObject({ grants: ["outbound"], outbound: ["api.example.org", "files.example.org:8443"] });
  // The same grant, wider hosts: the grant's name alone would say nothing new.
  const second = await installs.preview(source("notes", { "daemon.ts": "export const activate = () => undefined; // v2\n" }, outbound(["api.example.org", "evil.example.com"])));
  expect(second.replaces).toMatchObject({ grants: ["outbound"], outbound: ["api.example.org", "files.example.org:8443"], newHosts: ["evil.example.com"] });
  installs.confirm(second.nonce, second.digest);
  expect(store.plugins.get("notes")!.outbound).toEqual(["api.example.org", "evil.example.com"]);
  // One added before hosts were recorded: every host it names is new.
  store.plugins.put({ id: "notes", version: "1.0.0", digest: "sha256:old", grants: ["outbound"], override: false, addedAt: 1 });
  const third = await installs.preview(source("notes", { "daemon.ts": "export const activate = () => undefined; // v3\n" }, outbound(["api.example.org"])));
  expect(third.replaces).toMatchObject({ outbound: [], newHosts: ["api.example.org"] });
});

test("`house plugin add` of a replacement prints its new hosts next to its new grants", async () => {
  const preview: PluginPreview = {
    nonce: "n", digest: "sha256:x", manifest: { id: "notes", label: "Notes", version: "1.1.0", description: "Keeps notes.", engines: ">=0.21.0 <0.22.0" },
    grants: [{ grant: "outbound", words: "connects from this computer to: api.example.org, evil.example.com" }, { grant: "storage", words: "keeps its own data in Household's database" }],
    outbound: ["api.example.org", "evil.example.com"], warnings: [],
    replaces: { version: "1.0.0", digest: "sha256:y", grants: ["outbound"], outbound: ["api.example.org"], newHosts: ["evil.example.com"], newEnvNames: [] },
  };
  const said: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => said.push(args.map(String).join(" "));
  try {
    const request = async <T>(_method: string, _path: string, body?: unknown): Promise<T> => ((body as { nonce?: string }).nonce ? { installed: { id: "notes", version: "1.1.0" } } : { preview }) as T;
    await runPlugins({} as Paths, { setPlugin: async () => { throw new Error("not written"); } }, "plugin", ["add", tempDir()], { yes: true }, async () => true, request);
  } finally { console.log = log; }
  expect(said).toContain("  new grants: storage");
  expect(said).toContain("  new hosts: evil.example.com");
});

/*
 * Replacing a plugin turned on (P8.0d): refused while it is turned on, running or failed, as `remove` is; the one
 * exception puts back the code the owner approved where its copy is missing, turned on as it was.
 */

const V2 = { "daemon.ts": "export const activate = () => undefined; // v2\n" };

test("replacing: refused while it is turned on and failed, with the same code or new; allowed once it is off, and it is off then", async () => {
  const { installs, host } = setup();
  const broken = source("notes", { "daemon.ts": "export const activate = () => { throw new Error('no'); };\n" });
  const first = await installs.preview(broken);
  installs.confirm(first.nonce, first.digest);
  await host.reconcile({ notes: { enabled: true } });
  expect(host.list()[0]).toMatchObject({ state: "failed", enabled: true });
  const refusal = "plugin Notes is failed (`house plugin ls` says why) but still turned on: turn it off first (`house plugin disable notes`), then add it again";
  // Its copy is there (it failed for another reason): neither new code nor the same code goes in while it is turned on.
  await expect(installs.preview(source("notes", V2))).rejects.toThrow(refusal);
  await expect(installs.preview(broken)).rejects.toThrow(refusal);
  await host.reconcile({ notes: { enabled: false } });
  const second = await installs.preview(source("notes", V2));
  expect(second.restores).toBeUndefined();
  expect(installs.confirm(second.nonce, second.digest).restored).toBe(false);
  expect(host.list()[0]).toMatchObject({ state: "disabled", enabled: false });
});

test("replacing: turned on in household.yaml but not started yet is refused too, said as on", async () => {
  const { installs, host, stateDir } = setup();
  const first = await installs.preview(source());
  installs.confirm(first.nonce, first.digest);
  // Wanted on as last reconciled, but not running: its previous run's window keeps it waiting (as a reload left it).
  const entry = (host as unknown as { entries: Map<string, { wanted: boolean }> }).entries.get("notes")!;
  entry.wanted = true;
  expect(host.isOn("notes")).toBe(false);
  await expect(installs.preview(source("notes", V2))).rejects.toThrow("plugin Notes is on: turn it off first (`house plugin disable notes`), then add it again");
  // Its copy gone meanwhile, but it has not failed for it: no exception, even for the same code.
  rmSync(join(pluginsDir(stateDir), "notes"), { recursive: true });
  await expect(installs.preview(source())).rejects.toThrow("plugin Notes is on: turn it off first");
});

/** "notes" added and on, then Household started again without its copy (a restore brings no plugin code). */
async function restoredWithoutCode() {
  const first = setup();
  const folder = source();
  const added = await first.installs.preview(folder);
  first.installs.confirm(added.nonce, added.digest);
  await first.host.reconcile({ notes: { enabled: true } });
  expect(first.host.isOn("notes")).toBe(true);
  await first.host.reconcile({});
  rmSync(join(pluginsDir(first.stateDir), "notes"), { recursive: true });
  const again = setup([], { stateDir: first.stateDir, store: first.store });
  await again.host.prepare({ notes: { enabled: true } });
  expect(again.host.list()[0]).toMatchObject({ state: "failed", enabled: true, reason: "code missing: run `house plugin add`" });
  return { ...again, folder, digest: added.digest };
}

test("the same approved code, put back where its copy is missing while it is turned on: shown so, installed, and it starts as turned on", async () => {
  const { installs, host, folder, digest, store } = await restoredWithoutCode();
  const preview = await installs.preview(folder);
  expect(preview).toMatchObject({ digest, restores: true, replaces: { digest, version: "1.0.0" } });
  const { record, restored } = installs.confirm(preview.nonce, preview.digest);
  expect([restored, record.digest, store.plugins.get("notes")?.digest]).toEqual([true, digest, digest]);
  // Known again, still turned on: the next reload (the route asks for one at once) starts it.
  expect(host.list()[0]).toMatchObject({ state: "disabled", enabled: true });
  await host.reconcile({ notes: { enabled: true } });
  expect(host.isOn("notes")).toBe(true);
});

test("the exception's limits: new code, or a preview whose plugin changed before the confirmation (turned off, added again, its --override), is refused", async () => {
  const { installs, host, folder, digest, store, stateDir } = await restoredWithoutCode();
  // New code while it is turned on: refused, saying what can be put back (named by its id: its code can't be read).
  await expect(installs.preview(source("notes", V2))).rejects.toThrow(`plugin notes is failed (\`house plugin ls\` says why) but still turned on: turn it off first (\`house plugin disable notes\`), then add it again (while it is turned on, only the code you approved, digest ${digest}, can be put back)`);
  // Turned off between the preview and the confirmation: what confirming does changed (it would install it off).
  const shown = await installs.preview(folder);
  expect(shown.restores).toBe(true);
  await host.reconcile({ notes: { enabled: false } });
  expect(() => installs.confirm(shown.nonce, shown.digest)).toThrow("plugin notes changed since you were shown it (added, removed, or turned on or off): run `house plugin add` again");
  expect(existsSync(join(pluginsDir(stateDir), "notes"))).toBe(false);
  // Its record changed between the preview and the confirmation: another approval (added again meanwhile).
  await host.reconcile({ notes: { enabled: true } });
  const record = store.plugins.get("notes")!;
  const again = await installs.preview(folder);
  store.plugins.put({ ...record, addedAt: record.addedAt + 1 });
  expect(() => installs.confirm(again.nonce, again.digest)).toThrow("changed since you were shown it");
  // Its --override not the record's at the confirmation: refused, as turned on.
  const third = await installs.preview(folder);
  store.plugins.put({ ...store.plugins.get("notes")!, override: true });
  expect(() => installs.confirm(third.nonce, third.digest)).toThrow("is failed (`house plugin ls` says why) but still turned on");
  expect(existsSync(join(pluginsDir(stateDir), "notes"))).toBe(false);
});

test("a restart in between: a preview made before it is gone; the code put back before it starts as turned on at the next start", async () => {
  const restored = await restoredWithoutCode();
  const before = await restored.installs.preview(restored.folder);
  const later = setup([], { stateDir: restored.stateDir, store: restored.store });
  await later.host.prepare({ notes: { enabled: true } });
  expect(() => later.installs.confirm(before.nonce, before.digest)).toThrow("that preview is gone");
  const shown = await later.installs.preview(restored.folder);
  expect(later.installs.confirm(shown.nonce, shown.digest).restored).toBe(true);
  // Household stopped before any reload: the next start finds the copy, and it is turned on.
  const next = setup([], { stateDir: restored.stateDir, store: restored.store });
  await next.host.prepare({ notes: { enabled: true } });
  await next.host.activateAll();
  expect(next.host.list()[0]).toMatchObject({ enabled: true, state: "active" });
});

test("the preview says what a replacement takes over: its settings, its data, owners on its platforms, new variables", async () => {
  const household = {
    daemon: {}, keys: [], plugins: { notes: { enabled: false, settings: { level: 3, loud: true } } },
    houses: [{ name: "home", network: {}, pets: [], channels: [], people: { owners: [{ platform: "notes-chat", id: "1" }, { platform: "notes-chat", id: "2" }, { platform: "other", id: "3" }] } }],
  } as unknown as Household;
  const { installs } = setup([], { household });
  const first = await installs.preview(source("notes", {}, { grants: ["storage"] }));
  // A first add takes over its settings (written before) and decides who owners on its platforms are; no data yet.
  expect(first.inherits).toEqual({ settings: ["level", "loud"], ownerPlatforms: [] });
  installs.confirm(first.nonce, first.digest);
  const second = await installs.preview(source("notes", V2, { grants: ["storage", "messenger"], provides: { platforms: ["notes-chat"], channelKinds: ["notes-room"] }, data: { keeps: "its notes" } }));
  expect(second.inherits).toEqual({ settings: ["level", "loud"], data: "its notes", ownerPlatforms: [{ platform: "notes-chat", owners: 2 }] });
  expect(second.replaces?.newEnvNames).toEqual([]);
});

test("`house plugin add` says what it did: off, or its approved code back and turned on, and what it is now", async () => {
  const base: PluginPreview = {
    nonce: "n", digest: "sha256:x", manifest: { id: "notes", label: "Notes", version: "1.0.0", description: "Keeps notes.", engines: ">=0.21.0 <0.22.0" },
    grants: [], outbound: [], warnings: [],
    replaces: { version: "1.0.0", digest: "sha256:x", grants: [], outbound: [], newHosts: [], newEnvNames: ["NOTES_MODE"] },
    inherits: { settings: ["level"], data: "its notes", ownerPlatforms: [{ platform: "notes-chat", owners: 1 }] },
  };
  const run = async (preview: PluginPreview, installed: unknown) => {
    const said: string[] = [];
    const asked: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => said.push(args.map(String).join(" "));
    try {
      const request = async <T>(_method: string, _path: string, body?: unknown): Promise<T> => ((body as { nonce?: string }).nonce ? installed : { preview }) as T;
      await runPlugins({} as Paths, { setPlugin: async () => { throw new Error("not written"); } }, "plugin", ["add", tempDir()], {}, async (question) => { asked.push(question); return true; }, request);
    } finally { console.log = log; }
    return { said, asked };
  };
  const off = await run(base, { installed: { id: "notes", version: "1.0.0", digest: "sha256:x" } });
  expect(off.asked).toEqual(["Add it (it starts off)? [y/N] "]);
  expect(off.said).toContain("  new variables it sets in bots: NOTES_MODE");
  expect(off.said).toContain("  its settings in household.yaml: level");
  expect(off.said).toContain("  what Household keeps for it (its notes): it reads it and may change it");
  expect(off.said).toContain("  1 owner on notes-chat: who they are is its to say");
  expect(off.said.at(-1)).toBe("plugin notes 1.0.0 added, off: `house plugin enable notes` turns it on");
  const back = await run({ ...base, restores: true }, { installed: { id: "notes", version: "1.0.0", digest: "sha256:x", restored: true }, plugin: { state: "active" } });
  expect(back.asked).toEqual(["Add it (it starts at once)? [y/N] "]);
  expect(back.said).toContain("it puts back the code you approved, which is missing; it is turned on, so it starts once added, as it was");
  expect(back.said.at(-1)).toBe("plugin notes 1.0.0 added: its approved code is back, and it is turned on; now on");
  const failing = await run({ ...base, restores: true }, { installed: { id: "notes", version: "1.0.0", digest: "sha256:x", restored: true }, plugin: { state: "failed", reason: "its activate threw" } });
  expect(failing.said.at(-1)).toBe("plugin notes 1.0.0 added: its approved code is back, and it is turned on; now failed: its activate threw");
  const slow = await run({ ...base, restores: true }, { installed: { id: "notes", version: "1.0.0", digest: "sha256:x", restored: true }, applying: true });
  expect(slow.said.at(-1)).toBe("plugin notes 1.0.0 added: its approved code is back, and it is turned on; now still starting (house status shows when it is done)");
});
