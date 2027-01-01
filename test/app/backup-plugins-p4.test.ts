import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { BACKUP, parseManifest, type BackupDeps } from "../../src/app/backup";
import { exportHousehold } from "../../src/app/export";
import { importHousehold, lackedPlugins } from "../../src/app/import";
import { parseManifestV023 } from "../fixtures/backup-readers/v023";
import { homesRoot } from "../../src/app/homes";
import { pluginsDir } from "../../src/app/plugin-host";
import { bundledPlugins } from "../../src/app/plugins";
import { knownChannelKinds } from "../../src/app/kinds";
import { ConfigStore } from "../../src/infra/config-store";
import { houseSkillsRoot } from "../../src/infra/house-skills";
import { resolvePaths } from "../../src/infra/paths";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { unpackFile } from "../../src/infra/tarball";
import { FakeRuntime } from "./fake-runtime";
import { tempDir } from "../helpers";

/*
 * The archive's plugin list (p4-design.md §7.5): each plugin of the Household that made it, bundled or local, with its
 * data's version; additive within format 5 (its top level is no strict object, so 0.21 and 0.20 read past it). A local
 * plugin's code is never archived; the import says which listed plugin this Household lacks.
 */

const bundled = [
  { manifest: { name: "household-plugin-memo", version: "1.2.0", household: { id: "memo" } } },
  { manifest: { name: "household-plugin-chat", version: "2.0.0", household: { id: "chat" } } },
];

function blank() {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  const runtime = new FakeRuntime();
  runtime.homesDir = homesRoot(paths);
  runtime.skillsDir = houseSkillsRoot(paths.stateDir);
  const lines: string[] = [];
  const deps: BackupDeps = { paths, runtime, log: (line) => lines.push(line), bundled };
  return { paths, runtime, lines, deps };
}

test("export lists every plugin with its data's version: bundled ones, local ones (an override standing for its bundled id), never a removed one", async () => {
  const { paths, deps, lines } = blank();
  await new ConfigStore(paths.configFile, knownChannelKinds, []).createHouse("work");
  const store = new SqliteStore(paths.database);
  store.plugins.put({ id: "notes", version: "0.3.1", digest: "sha256:x", grants: ["storage"], override: false, addedAt: 1 });
  store.plugins.put({ id: "chat", version: "2.1.0-dev", digest: "sha256:y", grants: [], override: true, addedAt: 1 });
  store.plugins.put({ id: "gone", version: "1.0.0", digest: "sha256:z", grants: [], override: false, addedAt: 1 });
  store.plugins.markRemoved("gone", 2);
  store.close();
  const raw = new (await import("bun:sqlite")).Database(paths.database);
  raw.run("INSERT INTO owner_versions (owner, version) VALUES ('notes', 3) ON CONFLICT (owner) DO UPDATE SET version = 3");
  raw.close();
  const file = join(tempDir(), "backup.tar.gz");
  await exportHousehold(deps, file);
  const dir = tempDir();
  await unpackFile(file, dir, 1e9);
  const text = readFileSync(join(dir, BACKUP.manifest), "utf8");
  expect(parseManifest(text).plugins).toEqual([
    { id: "chat", version: "2.1.0-dev", source: "local", dataVersion: 0 },
    { id: "memo", version: "1.2.0", source: "bundled", dataVersion: 0 },
    { id: "notes", version: "0.3.1", source: "local", dataVersion: 3 },
  ]);
  expect(lines).toContain("plugins: chat 2.1.0-dev (local, data version 0), memo 1.2.0 (bundled, data version 0), notes 0.3.1 (local, data version 3); a local plugin's code is never in a backup");
  // An older Household's reader of format 5 (0.21's: its additions read with a non-strict object) reads past the list.
  const v021 = z.object({ data: z.array(z.unknown()), excluded: z.array(z.unknown()), parked: z.array(z.string()) });
  expect(v021.safeParse(JSON.parse(text)).success).toBe(true);
  // The import here: notes has no copy in this state dir and memo... is shipped: only notes is said to be lacking.
  const target = blank();
  await importHousehold({ ...target.deps, bundled: [bundled[0]!] }, file);
  expect(target.lines.filter((line) => line.startsWith("plugin "))).toEqual([
    "plugin chat 2.1.0-dev: this Household lacks it: its data is kept, unread, until you add it",
    "plugin notes 0.3.1: this Household lacks it: its data is kept, unread, until you add it",
  ]);
});

test("lacked: a bundled one this Household ships is not, a local one with its copy here is not; any other is", () => {
  const stateDir = tempDir();
  mkdirSync(join(pluginsDir(stateDir), "notes"), { recursive: true });
  writeFileSync(join(pluginsDir(stateDir), "notes", "package.json"), "{}");
  const listed = [
    { id: "memo", version: "1.2.0", source: "bundled" as const, dataVersion: 1 },
    { id: "old", version: "0.1.0", source: "bundled" as const, dataVersion: 1 },
    { id: "notes", version: "0.3.1", source: "local" as const, dataVersion: 3 },
    { id: "diary", version: "1.0.0", source: "local" as const, dataVersion: 0 },
  ];
  expect(lackedPlugins(listed, bundled, stateDir).map((plugin) => plugin.id)).toEqual(["old", "diary"]);
});

test("a manifest's list is checked as the rest: an id that is none, an odd version or source, a negative data version refuse the archive", () => {
  const base = { format: 5, created: "2026-12-25T00:00:00.000Z", household: { version: "0.22.0" }, schema: 30, data: [], excluded: [], parked: [] };
  expect(parseManifest(JSON.stringify(base)).plugins).toBeUndefined();
  for (const plugin of [{ id: "../x", version: "1", source: "local", dataVersion: 0 }, { id: "memo", version: "1 2", source: "local", dataVersion: 0 }, { id: "memo", version: "1", source: "git", dataVersion: 0 }, { id: "memo", version: "1", source: "local", dataVersion: -1 }]) {
    expect(() => parseManifest(JSON.stringify({ ...base, plugins: [plugin] }))).toThrow("not a Household backup");
  }
});

test("a plugin whose data holds secrets (a GitHub App's private keys): listed apart (pluginsHoldingSecrets) once it has data, export and import say to keep the archive as safely as its secrets, and Household 0.22 and 0.23 still read the archive; one that never kept any is not listed", async () => {
  const keeping = [...bundled, { manifest: { name: "household-plugin-keys", version: "1.0.0", household: { id: "keys", label: "Key keeper", data: { holdsSecrets: true } } } }];
  const exported = async (dataVersion: number | undefined, local?: { id: string; holdsSecrets: boolean }) => {
    const { paths, deps, lines } = blank();
    await new ConfigStore(paths.configFile, knownChannelKinds, []).createHouse("work");
    const store = new SqliteStore(paths.database);
    if (local) store.plugins.put({ id: local.id, version: "0.1.0", digest: "sha256:x", grants: ["storage"], override: false, addedAt: 1 });
    store.close();
    if (local) {
      mkdirSync(join(pluginsDir(paths.stateDir), local.id), { recursive: true });
      writeFileSync(join(pluginsDir(paths.stateDir), local.id, "package.json"), JSON.stringify({ name: `household-plugin-${local.id}`, version: "0.1.0", household: { id: local.id, label: "Vault copy", data: { holdsSecrets: local.holdsSecrets } } }));
    }
    const raw = new (await import("bun:sqlite")).Database(paths.database);
    for (const owner of ["keys", local?.id].filter(Boolean)) if (dataVersion !== undefined) raw.run(`INSERT INTO owner_versions (owner, version) VALUES ('${owner}', ${dataVersion}) ON CONFLICT (owner) DO UPDATE SET version = ${dataVersion}`);
    raw.close();
    const file = join(tempDir(), "backup.tar.gz");
    await exportHousehold({ ...deps, bundled: keeping }, file);
    const dir = tempDir();
    await unpackFile(file, dir, 1e9);
    const text = readFileSync(join(dir, BACKUP.manifest), "utf8");
    return { file, lines, text, manifest: parseManifest(text) };
  };
  const note = "this backup may hold the secrets of plugin Key keeper (keys) (a sign-in's tokens, a GitHub App's private key): keep it as safely as the secrets it already holds";
  // Never turned on: no data of it, not marked, nothing said (an older Household reads the list as before).
  const never = await exported(undefined);
  expect(never.manifest.plugins!.find((plugin) => plugin.id === "keys")).toEqual({ id: "keys", version: "1.0.0", source: "bundled", dataVersion: 0 });
  expect(never.manifest.pluginsHoldingSecrets).toBeUndefined();
  expect(never.lines.join("\n")).not.toContain("holds the secrets");
  // With its data: marked, and said at export and at import.
  const kept = await exported(1);
  // Its entry in the strict list stays as 0.22 and 0.23 write and read it; the mark is a top-level key of its own.
  expect(kept.manifest.plugins!.find((plugin) => plugin.id === "keys")).toEqual({ id: "keys", version: "1.0.0", source: "bundled", dataVersion: 1 });
  expect(kept.manifest.pluginsHoldingSecrets).toEqual(["keys"]);
  expect(kept.lines).toContain(note);
  // Household 0.22 and 0.23 (their reader, copied) read this archive: they read past the key.
  expect(parseManifestV023(kept.text)).toMatchObject({ format: 5, plugins: expect.arrayContaining([{ id: "keys", version: "1.0.0", source: "bundled", dataVersion: 1 }]) });
  // What they would have refused: the mark inside a strict entry.
  const inEntry = JSON.parse(kept.text) as { plugins: Record<string, unknown>[] };
  inEntry.plugins = inEntry.plugins.map((plugin) => (plugin.id === "keys" ? { ...plugin, holdsSecrets: true } : plugin));
  expect(() => parseManifestV023(JSON.stringify(inEntry))).toThrow("not a Household backup");
  const target = blank();
  await importHousehold({ ...target.deps, bundled: keeping }, kept.file);
  expect(target.lines).toContain(note);
  // A Household without the plugin says so by its id, and that its data comes back unread.
  const other = blank();
  await importHousehold({ ...other.deps, bundled }, kept.file);
  expect(other.lines).toContain("plugin keys 1.0.0: this Household lacks it: its data is kept, unread, until you add it");
  expect(other.lines).toContain("this backup may hold the secrets of plugin keys (a sign-in's tokens, a GitHub App's private key): keep it as safely as the secrets it already holds");
  // A local plugin: by what its copy here says.
  const local = await exported(2, { id: "vaultcopy", holdsSecrets: true });
  expect(local.manifest.pluginsHoldingSecrets).toEqual(["keys", "vaultcopy"]);
  expect(() => parseManifestV023(local.text)).not.toThrow();
  expect(local.lines).toContain("this backup may hold the secrets of plugins Key keeper (keys), Vault copy (vaultcopy) (a sign-in's tokens, a GitHub App's private key): keep it as safely as the secrets it already holds");
  // Only plugin ids are listed: anything else refuses the archive, as the rest of the manifest.
  expect(() => parseManifest(JSON.stringify({ ...kept.manifest, pluginsHoldingSecrets: ["Not An Id"] }))).toThrow();
});

test("the backup of a Household that used the GitHub App (an account there, or its table emptied since): Household 0.22 and 0.23 still read it, and export and import say it may hold the App's keys", async () => {
  for (const rows of [1, 0]) {
  const { paths, deps, lines } = blank();
  await new ConfigStore(paths.configFile, knownChannelKinds, []).createHouse("work");
  new SqliteStore(paths.database).close();
  // Its data, as its first migration leaves it (owner github-app at 1, its table with an account).
  const raw = new (await import("bun:sqlite")).Database(paths.database);
  raw.run("INSERT INTO owner_versions (owner, version) VALUES ('github-app', 1)");
  raw.run("CREATE TABLE p_github_app__accounts (workspace TEXT, id TEXT, private_key TEXT)");
  if (rows) raw.run("INSERT INTO p_github_app__accounts VALUES ('work', '2000002', '-----BEGIN RSA PRIVATE KEY-----')");
  raw.close();
  const file = join(tempDir(), "backup.tar.gz");
  await exportHousehold({ ...deps, bundled: bundledPlugins() }, file);
  const dir = tempDir();
  await unpackFile(file, dir, 1e9);
  const text = readFileSync(join(dir, BACKUP.manifest), "utf8");
  expect(parseManifest(text).pluginsHoldingSecrets).toEqual(["github-app"]);
  expect(lines).toContain("this backup may hold the secrets of plugin GitHub App (github-app) (a sign-in's tokens, a GitHub App's private key): keep it as safely as the secrets it already holds");
  expect(parseManifestV023(text)).toMatchObject({ format: 5, plugins: expect.arrayContaining([{ id: "github-app", version: "1.0.0", source: "bundled", dataVersion: 1 }]) });
  const target = blank();
  await importHousehold({ ...target.deps, bundled: bundledPlugins() }, file);
  expect(target.lines).toContain("this backup may hold the secrets of plugin GitHub App (github-app) (a sign-in's tokens, a GitHub App's private key): keep it as safely as the secrets it already holds");
  }
});

test("an export into a folder that isn't there, or isn't a folder, says so plainly and writes nothing", async () => {
  const { paths, deps } = blank();
  await new ConfigStore(paths.configFile, knownChannelKinds, []).createHouse("work");
  new SqliteStore(paths.database).close();
  const missing = join(tempDir(), "no-such-folder", "house.tar.gz");
  await expect(exportHousehold(deps, missing)).rejects.toThrow(`no folder ${join(missing, "..")}: make it first, or give a file in a folder that exists; nothing was written`);
  const file = join(tempDir(), "a-file");
  writeFileSync(file, "x");
  await expect(exportHousehold(deps, join(file, "house.tar.gz"))).rejects.toThrow(`${file} is not a folder`);
});

test("an export into a folder reached by a link is written there; into a folder it can't write, said so", async () => {
  const { paths, deps } = blank();
  await new ConfigStore(paths.configFile, knownChannelKinds, []).createHouse("work");
  new SqliteStore(paths.database).close();
  const real = tempDir();
  const link = join(tempDir(), "link");
  symlinkSync(real, link);
  const done = await exportHousehold(deps, join(link, "house.tar.gz"));
  expect(done.bytes).toBeGreaterThan(0);
  const locked = tempDir();
  chmodSync(locked, 0o500);
  try {
    await expect(exportHousehold(deps, join(locked, "house.tar.gz"))).rejects.toThrow(`${locked} can't be written to (no permission)`);
  } finally { chmodSync(locked, 0o700); }
});
