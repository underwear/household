import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { BACKUP, parseManifest, type BackupDeps } from "../../src/app/backup";
import { exportHousehold } from "../../src/app/export";
import { importHousehold, lackedPlugins } from "../../src/app/import";
import { homesRoot } from "../../src/app/homes";
import { pluginsDir } from "../../src/app/plugin-host";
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

test("a plugin whose data holds secrets (a GitHub App's private keys): marked in the list once it has data, and export and import say to keep the archive as safely as its secrets; one that never kept any is not marked", async () => {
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
    return { file, lines, manifest: parseManifest(readFileSync(join(dir, BACKUP.manifest), "utf8")) };
  };
  const note = "this backup holds the secrets of plugin Key keeper (keys) (a GitHub App's private key, say): keep it as safely as the secrets it already holds";
  // Never turned on: no data of it, not marked, nothing said (an older Household reads the list as before).
  const never = await exported(undefined);
  expect(never.manifest.plugins!.find((plugin) => plugin.id === "keys")).toEqual({ id: "keys", version: "1.0.0", source: "bundled", dataVersion: 0 });
  expect(never.lines.join("\n")).not.toContain("holds the secrets");
  // With its data: marked, and said at export and at import.
  const kept = await exported(1);
  expect(kept.manifest.plugins!.find((plugin) => plugin.id === "keys")).toEqual({ id: "keys", version: "1.0.0", source: "bundled", dataVersion: 1, holdsSecrets: true });
  expect(kept.lines).toContain(note);
  const target = blank();
  await importHousehold({ ...target.deps, bundled: keeping }, kept.file);
  expect(target.lines).toContain(note);
  // A Household without the plugin says so by its id, and that its data comes back unread.
  const other = blank();
  await importHousehold({ ...other.deps, bundled }, kept.file);
  expect(other.lines).toContain("plugin keys 1.0.0: this Household lacks it: its data is kept, unread, until you add it");
  expect(other.lines).toContain("this backup holds the secrets of plugin keys (a GitHub App's private key, say): keep it as safely as the secrets it already holds");
  // A local plugin: by what its copy here says.
  const local = await exported(2, { id: "vaultcopy", holdsSecrets: true });
  expect(local.manifest.plugins!.find((plugin) => plugin.id === "vaultcopy")).toMatchObject({ source: "local", holdsSecrets: true });
  expect(local.lines).toContain("this backup holds the secrets of plugins Key keeper (keys), Vault copy (vaultcopy) (a GitHub App's private key, say): keep it as safely as the secrets it already holds");
  // Only `true` is a mark: anything else refuses the archive, as the rest of the list.
  const text = JSON.stringify({ ...kept.manifest, plugins: [{ id: "keys", version: "1.0.0", source: "bundled", dataVersion: 1, holdsSecrets: false }] });
  expect(() => parseManifest(text)).toThrow();
});
