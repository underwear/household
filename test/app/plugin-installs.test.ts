import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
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

function setup(bundled: BundledPlugin[] = []) {
  const stateDir = tempDir();
  const store = new SqliteStore(":memory:");
  const volume = tempDir();
  const host = new PluginHost({
    stateDir, version: "0.21.3", bundled, records: store.plugins, log: { info() {}, warn() {}, error() {} }, redact: (text) => text,
    reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }), houses: () => [], ports: new PortBook(),
    marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
  });
  host.discover();
  const installs = new PluginInstalls({ stateDir, host, records: store.plugins, guarded: async () => [{ path: volume, refusal: "a bot can write this folder: copy the plugin somewhere only you can write" }, { path: stateDir, refusal: "that folder is Household's own" }] });
  return { stateDir, store, host, installs, volume };
}

test("preview shows the copy; confirming by its digest installs that copy, off, even if the source changed meanwhile", async () => {
  const { installs, store, stateDir, host } = setup();
  const folder = source();
  const preview = await installs.preview(folder);
  expect(preview).toMatchObject({ manifest: { id: "notes", label: "Notes", version: "1.0.0" }, grants: [{ grant: "bot-tools", words: "adds tools to bots" }] });
  expect(preview.warnings[0]).toBe("a plugin runs as Household and could read every secret it holds: add only code you trust as much as Household itself");
  writeFileSync(join(folder, "daemon.ts"), "export const activate = () => { throw new Error('swapped'); };\n");
  const record = installs.confirm(preview.nonce, preview.digest);
  expect(record).toMatchObject({ id: "notes", digest: preview.digest, override: false });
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
  expect(second.replaces).toEqual({ version: "1.0.0", digest: first.digest, grants: ["bot-tools"], outbound: [], newHosts: [] });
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
    replaces: { version: "1.0.0", digest: "sha256:y", grants: ["outbound"], outbound: ["api.example.org"], newHosts: ["evil.example.com"] },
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
