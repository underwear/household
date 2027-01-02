import { withBundledKinds } from "../plugins/http-channel-kit";
import { HouseSkills, houseSkillsRoot } from "../../src/infra/house-skills";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { credentialRoot } from "../../src/app/credential-sources";
import { CLAUDE as claudeSignin } from "../plugins/claude-signin-kit";
import { codexSubscription } from "./codex-source";
import { BACKUP, parseManifest, sizeOf, stamp, type BackupDeps } from "../../src/app/backup";
import { backupRuntime } from "../../src/app/backup-runtime";
import { exportHousehold } from "../../src/app/export";
import { importHousehold } from "../../src/app/import";
import { approvalRunFile, runLineageFile } from "../../src/infra/approval-store";
import { instanceId } from "../../src/app/pet-plane";
import { homesRoot, homeVolume } from "../../src/app/homes";
import { REPO_ROOT, VERSION } from "../../src/app/version";
import { checkoutCommit } from "../../src/infra/git";
import { ConfigStore } from "../../src/infra/config-store";
import { serveControl } from "../../src/infra/control-socket";
import { resolvePaths } from "../../src/infra/paths";
import { runCommand } from "../../src/infra/process";
import { SCHEMA_VERSION, SqliteStore } from "../../src/infra/sqlite-store";
import { packDir, unpackFile } from "../../src/infra/tarball";
import { sha256File } from "../../src/infra/pair-snapshot";
import { readConfigCount } from "../../src/infra/config-count";
import { parseManifestV023 } from "../fixtures/backup-readers/v023";
import { tarArchive, tempDir, waitFor } from "../helpers";
import { FIXTURE, FIXTURE_CHANNEL, householdFixture } from "./household-fixture";
import { channelKey, parsePlaceKey } from "../../src/core/channels";
import { withBuiltinChannels } from "../../src/app/channels";
import { FakeRuntime } from "./fake-runtime";
import { searchHistory } from "../../src/infra/history-store";
import { v22Database } from "../infra/v22-database";
import { setWorkers, storedWorkers } from "../agent-records-helpers";
import { CORE_MIGRATIONS } from "../../src/infra/sqlite-schema";
import { listParked, parkedFindings, parkedLines, parkedLock, planParked, removeParked, restoreParked } from "../../src/app/parked";
import { holdFileLock } from "../../src/infra/file-lock";
import { backupContributors } from "../../src/app/backup-data";
import { knownCredentialSources } from "../../src/app/agents";
import { householdConfig } from "../../src/app/kinds";
import { runParked } from "../../src/cli/parked";
import { approvalBlobsFile } from "../../src/infra/approval-blob-store";
import type { DataContributor } from "../../src/app/backup-data";
import { abandonImport, backupAtDaemonStart, backupFindings, releaseHeld, takeBackupLock, withBackupLocks } from "../../src/app/backup-guard";
import { holdInstanceLock, instanceLockFile } from "../../src/infra/instance-lock";
import { BackupLock, readBackupLock, readFrozen, stagingLeft } from "../../src/infra/backup-lock";
import { dataLines } from "../../src/cli/status";
import { protectedFolderList } from "../../src/infra/volume-folders";
import { bundledPlugins } from "../../src/app/plugins";

const dedicatedAuthRoot = (configFile: string) => credentialRoot(configFile, codexSubscription);

const SIBLING = "household.work.sibling";
const HOME = `${SIBLING}.home`;
const NOW = new Date(2026, 10, 3, 22, 15, 7);
const two = (n: number) => String(n).padStart(2, "0");
/** What an import moves aside is named by when, readably and in UTC: `.bak-20261103T211507Z`. */
const BAK = `.bak-${NOW.getUTCFullYear()}${two(NOW.getUTCMonth() + 1)}${two(NOW.getUTCDate())}T${two(NOW.getUTCHours())}${two(NOW.getUTCMinutes())}${two(NOW.getUTCSeconds())}Z`;
const NEXT = "next: `house doctor`, then `house start`";
const TOKEN = "4242:the-bot-token";
const KEY = "sk-ant-oat01-the-key";

/** A Household with no config or state yet: its paths, a fake Docker, the lines it logs. */
function blank() {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  const runtime = new FakeRuntime();
  runtime.homesDir = homesRoot(paths);
  runtime.skillsDir = houseSkillsRoot(paths.stateDir);
  const lines: string[] = [];
  const deps: BackupDeps = { paths, runtime, log: (line) => lines.push(line), now: () => NOW };
  return { paths, runtime, lines, deps, owner: { "household.owner": instanceId(paths.stateDir) } };
}

/** House work: pet sibling (running, a home with files) and pet stool (never ran), a key and a bot token in the config; its TLS dir. */
async function household() {
  const setup = blank();
  const { paths, runtime } = setup;
  const config = new ConfigStore(paths.configFile, withBundledKinds, []);
  await config.addKey("claude", { provider: "anthropic", value: KEY });
  await config.createHouse("work");
  await config.addPet("work", "sibling", { title: "Sibling", key: "claude" });
  await config.addPet("work", "stool", { key: "claude" });
  await config.addOwner("work", "telegram", "1");
  await config.addChannel("work", { kind: "telegram-private", token: TOKEN, chat: "1" });
  const store = new SqliteStore(paths.database);
  store.set("telegram.offset", "42");
  store.close();
  runtime.volumes.set(HOME, { ".claude.json": "{}", "memory.md": "Oleg loves elephants" });
  runtime.containers.set(SIBLING, { state: "running", labels: setup.owner });
  mkdirSync(join(paths.tlsDir, "leaf"), { recursive: true });
  writeFileSync(join(paths.tlsDir, "ca.crt"), "CA-CERT");
  chmodSync(join(paths.tlsDir, "ca.crt"), 0o644); // a umask would narrow a creation mode
  writeFileSync(join(paths.tlsDir, "ca.key"), "CA-KEY", { mode: 0o600 });
  writeFileSync(join(paths.tlsDir, "leaf", "leaf.key"), "LEAF-KEY", { mode: 0o600 });
  return setup;
}

async function exported() {
  const setup = await household();
  const file = join(tempDir(), "backup.tar.gz");
  await exportHousehold(setup.deps, file);
  setup.runtime.calls = [];
  return { ...setup, file };
}

/**
 * Changes an archive: unpacked into a dir, `change`d there, packed again. Its pair's proof made to match what it then
 * holds (`reseal`, unless off): what such a test checks is another check; one of an older format has none.
 */
async function altered(file: string, change: (dir: string) => void, { reseal = true }: { reseal?: boolean } = {}): Promise<string> {
  const dir = tempDir();
  await unpackFile(file, dir, 1e9);
  change(dir);
  if (reseal) resealed(dir);
  const out = join(tempDir(), "altered.tar.gz");
  await packDir(dir, out);
  return out;
}

/** An unpacked archive's pair record made to match its config and database (none in a format before 5). */
function resealed(dir: string): void {
  const path = join(dir, "manifest.json");
  let manifest: Record<string, unknown>;
  try { manifest = JSON.parse(readFileSync(path, "utf8")); } catch { return; }
  if (!manifest || typeof manifest !== "object" || !("pair" in manifest)) return;
  if (manifest.format !== 5) delete manifest.pair;
  else if (existsSync(join(dir, "household.yaml")) && existsSync(join(dir, "household.db"))) manifest.pair = { config: sha256File(join(dir, "household.yaml")), database: sha256File(join(dir, "household.db")) };
  writeFileSync(path, JSON.stringify(manifest));
}

const fails = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("did not fail");
};

test("export: one archive (mode 600) of the manifest, the config (keys and tokens in it), the database, the CA and the homes; the running pet paused just for its home", async () => {
  const { deps, runtime, lines } = await household();
  const file = join(tempDir(), "backup.tar.gz");
  await exportHousehold(deps, file);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const listing = await runCommand(["tar", "-tzf", file]);
  expect(listing.stdout.split("\n").sort()).toEqual([
    "./",
    "./data/",
    "./household.db",
    "./household.yaml",
    "./manifest.json",
    "./skills/",
    "./tls/",
    "./tls/ca.crt",
    "./tls/ca.key",
    "./volumes/",
    `./volumes/${HOME}.tar`,
  ]);
  expect(runtime.calls).toEqual([`pause ${SIBLING}`, `save ${HOME}`, `unpause ${SIBLING}`]);
  expect(runtime.containers.get(SIBLING)!.state).toBe("running");
  expect(lines).toEqual([
    `database: snapshot, schema ${SCHEMA_VERSION}`,
    "tls: ca.crt, ca.key",
    `bot work/sibling: home ${HOME} (paused while saved)`,
    "bot work/stool: no home yet, skipped",
    expect.stringMatching(/^plugins: claude-code \S+ \(bundled, data version \d+\), claude-signin \S+ \(bundled, data version \d+\), codex \S+ \(bundled, data version \d+\), codex-chatgpt \S+ \(bundled, data version \d+\), cron \S+ \(bundled, data version \d+\), github-app \S+ \(bundled, data version \d+\), google \S+ \(bundled, data version \d+\), http-channel \S+ \(bundled, data version \d+\), inbox \S+ \(bundled, data version \d+\), mail \S+ \(bundled, data version \d+\), memory \S+ \(bundled, data version \d+\), microsoft \S+ \(bundled, data version \d+\), preview \S+ \(bundled, data version \d+\), slack \S+ \(bundled, data version \d+\), slack-connector \S+ \(bundled, data version \d+\), telegram \S+ \(bundled, data version \d+\); a local plugin's code is never in a backup$/),
  ]);
  const dir = tempDir();
  await unpackFile(file, dir, 1e9);
  const manifest = parseManifest(readFileSync(join(dir, "manifest.json"), "utf8"));
  // From a git checkout, its commit; from a plain copy, none.
  expect(manifest).toEqual({
    format: 5, created: NOW.toISOString(), household: { version: VERSION, commit: await checkoutCommit(REPO_ROOT) }, schema: SCHEMA_VERSION,
    // Every contributor of this build: its data (none here: no ChatGPT key), or why a backup leaves it out.
    data: [{ id: "codex-chatgpt", version: 1, label: "Codex subscription", files: [] }],
    excluded: [{ id: "claude-signin", label: "Claude sign-in", why: claudeSignin.backup.kind === "excluded" ? claudeSignin.backup.why : "" }],
    parked: [],
    // The plugins it ships (no local one here), with their data's versions (p4-design.md §7.5).
    plugins: bundledPlugins().map(({ manifest }) => ({ id: (manifest as { household: { id: string } }).household.id, version: (manifest as { version: string }).version, source: "bundled" as const, dataVersion: expect.any(Number) })).sort((a, b) => a.id.localeCompare(b.id)),
    // The pair's proof: the digests of the config and the database as the archive holds them.
    pair: { config: sha256File(join(dir, "household.yaml")), database: sha256File(join(dir, "household.db")), writes: expect.any(Number) },
  });
  expect(statSync(join(dir, "household.yaml")).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "tls", "ca.crt")).mode & 0o777).toBe(0o600);
  // The config's token and key and the CA key are in it, in plain form; the leaf (made again) and an old secret file are not.
  const text = new TextDecoder().decode(Bun.gunzipSync(readFileSync(file)));
  expect([TOKEN, KEY, "CA-KEY", "Oleg loves elephants", "LEAF-KEY"].map((part) => text.includes(part))).toEqual([true, true, true, true, false]);
});

test("portable export/import preserves config-owned setup without relying on a generated home copy", async () => {
  const source = await household();
  const setup = "#!/usr/bin/env bash\n# repeatable source\nprintf '%s\\n' 'Grüß dich $HOME'  \n\n";
  await new ConfigStore(source.paths.configFile, withBundledKinds, []).updatePetEnvironment("work", "sibling", { setup });
  // Deliberately different stale output: configuration must survive independently of materialized files.
  source.runtime.volumes.get(HOME)!["environment/setup.sh"] = "echo stale";
  const file = join(tempDir(), "setup-backup.tar.gz");
  await exportHousehold(source.deps, file);
  const target = blank();
  await importHousehold(target.deps, file);
  const restored = await new ConfigStore(target.paths.configFile, withBundledKinds, []).load();
  expect(restored.houses[0]!.pets[0]!.environment?.setup).toBe(setup);
  expect(target.runtime.volumes.get(HOME)!["environment/setup.sh"]).toBe("echo stale");
  expect(readFileSync(target.paths.configFile, "utf8")).toBe(readFileSync(source.paths.configFile, "utf8"));
});

test("export: the default name is household-<YYYYMMDD-HHMM>.tar.gz in the current dir; a stopped pet is saved as is, a paused one left paused", async () => {
  const { deps, runtime, lines } = await household();
  runtime.containers.get(SIBLING)!.state = "paused";
  const cwd = process.cwd();
  process.chdir(tempDir());
  try {
    const { file, bytes } = await exportHousehold(deps);
    expect(file).toBe(join(process.cwd(), `household-${stamp(NOW)}.tar.gz`));
    expect(bytes).toBe(statSync(file).size);
    expect(stamp(NOW)).toBe("20261103-2215");
  } finally {
    process.chdir(cwd);
  }
  expect(runtime.calls).toEqual([`save ${HOME}`]);
  expect(runtime.containers.get(SIBLING)!.state).toBe("paused");
  expect(lines).toContain(`bot work/sibling: home ${HOME} (it was paused, left so)`);
});

test("export refuses to write over a file, and needs a config and a database", async () => {
  const { deps, paths } = await household();
  const file = join(tempDir(), "taken.tar.gz");
  writeFileSync(file, "mine");
  expect(await fails(exportHousehold(deps, file))).toBe(`${file} exists; give another file name`);
  expect(readFileSync(file, "utf8")).toBe("mine");
  expect(readdirSync(dirname(file))).toEqual(["taken.tar.gz"]); // nothing beside it either
  // One that comes under its name while the export runs is not written over either: the archive is given up.
  const late = join(tempDir(), "late.tar.gz");
  const save = deps.runtime.saveVolume.bind(deps.runtime);
  deps.runtime.saveVolume = async (...args) => { writeFileSync(late, "theirs"); return save(...args); };
  expect(await fails(exportHousehold(deps, late))).toBe(`${late} exists; give another file name`);
  expect(readFileSync(late, "utf8")).toBe("theirs");
  expect(readdirSync(dirname(late))).toEqual(["late.tar.gz"]);
  expect(existsSync(join(paths.stateDir, "backup-staging"))).toBe(false);
  deps.runtime.saveVolume = save;
  rmSync(paths.database);
  expect(await fails(exportHousehold(deps, join(tempDir(), "x.tar.gz")))).toBe(`nothing to export: no database at ${paths.database}`);
});

test("Ctrl-C during the pause or during the save: the pet is unpaused, no archive is left", async () => {
  for (const step of ["pause", "save"] as const) {
    const { deps, runtime } = await household();
    runtime.fail.add(step); // as the cancelled docker call fails; a cut-short pause may have paused already
    const file = join(tempDir(), "x.tar.gz");
    expect(await fails(exportHousehold(deps, file))).toBe("cancelled");
    expect(runtime.calls.at(-1)).toBe(`unpause ${SIBLING}`);
    expect(runtime.containers.get(SIBLING)!.state).toBe("running");
    expect(existsSync(file)).toBe(false);
  }
  const { deps } = await household();
  const stop = new AbortController();
  stop.abort();
  const file = join(tempDir(), "x.tar.gz");
  await fails(exportHousehold(deps, file, stop.signal));
  expect(existsSync(file)).toBe(false);
});

test("round trip: import into an empty Household restores the config (600), the database, TLS (700/600) and the homes of the config's pets", async () => {
  const source = await exported();
  const { deps, paths, runtime, lines } = blank();
  await importHousehold(deps, source.file);
  expect(readFileSync(paths.configFile, "utf8")).toBe(readFileSync(source.paths.configFile, "utf8"));
  const store = new SqliteStore(paths.database);
  expect(store.get("telegram.offset")).toBe("42");
  store.close();
  expect(statSync(paths.database).mode & 0o777).toBe(0o600);
  expect(runtime.volumes.get(HOME)).toEqual(source.runtime.volumes.get(HOME)!);
  expect(runtime.volumes.has("household.work.stool.home")).toBe(false);
  expect(statSync(paths.configFile).mode & 0o777).toBe(0o600);
  // The same CA: pets keep trusting it.
  expect(readFileSync(join(paths.tlsDir, "ca.key"), "utf8")).toBe("CA-KEY");
  expect(readdirSync(paths.tlsDir).sort()).toEqual(["ca.crt", "ca.key"]); // the leaf: made on the next start
  expect(statSync(paths.tlsDir).mode & 0o777).toBe(0o700);
  expect(["ca.crt", "ca.key"].map((name) => statSync(join(paths.tlsDir, name)).mode & 0o777)).toEqual([0o600, 0o600]);
  expect(lines).toEqual([
    expect.stringMatching(new RegExp(`^archive from Household ${VERSION.replaceAll(".", "\\.")}( at \\S+)? \\(schema ${SCHEMA_VERSION}\\), made ${NOW.toISOString()}$`)),
    `config: ${paths.configFile}`,
    `database: ${paths.database} (schema ${SCHEMA_VERSION})`,
    `tls: ${paths.tlsDir}`,
    `volume ${HOME}: restored`,
    NEXT,
  ]);
});

test("a database from before W1 (schema 22) goes out and back in as it is, chat history whole, and upgrades when opened; looks recorded since survive another round trip", async () => {
  const setup = await household();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${setup.paths.database}${suffix}`, { force: true });
  const before = v22Database(setup.paths.database);
  const file = join(tempDir(), "backup.tar.gz");
  await exportHousehold(setup.deps, file);
  expect(setup.lines).toContain("database: snapshot, schema 22");
  const { deps, paths, lines } = blank();
  await importHousehold(deps, file);
  expect(lines).toContain(`database: ${paths.database} (schema 22)`);
  const store = new SqliteStore(paths.database); // opened: migrated to this Household's schema
  expect(["m1", "m2", "m3", "m4"].map((id) => store.recordById("work", "c1", id))).toEqual(before);
  expect(["t.1.7.1", "t.1.9", "house-inbox:mail:1"].map((each) => store.recordByRef("work", each)?.id)).toEqual(["m1", "m2", "m4"]);
  expect(["m1", "m2", "m3", "m4"].map((id) => store.inJournal("work", "sibling", "c1", id, 0))).toEqual([true, true, false, true]);
  expect(store.unfinished("work", "sibling")).toMatchObject([{ text: "still queued" }]);
  store.setLook("work", "t.1.9", { outcome: "Tall", choices: [] });
  store.close();
  expect(searchHistory(new Database(paths.database), { house: "work", pet: "sibling", channel: "c1", floor: 0, words: ["giraffe"], limit: 10 }).records.map(({ id }) => id)).toEqual(["m1"]);
  // Upgraded, with a look: the next archive keeps it.
  const again = join(tempDir(), "again.tar.gz");
  await exportHousehold({ ...deps, log: () => {} }, again);
  const last = blank();
  await importHousehold(last.deps, again);
  expect(last.lines).toContain(`database: ${last.paths.database} (schema ${SCHEMA_VERSION})`);
  const restored = new SqliteStore(last.paths.database);
  expect(restored.recordByRef("work", "t.1.8")?.look).toEqual({ outcome: "Tall", choices: [] });
  expect(restored.recordById("work", "c1", "m1")).toEqual(before[0]!);
  restored.close();
});

test("import refuses to replace a config, a database or a home with files unless --force, before any change; an empty home is fine", async () => {
  const { file, deps, paths, runtime } = await exported(); // the same Household: everything is there
  runtime.containers.get(SIBLING)!.state = "exited";
  writeFileSync(`${paths.database}-wal`, "crash leftovers");
  writeFileSync(`${paths.database}-shm`, "crash leftovers");
  const config = readFileSync(paths.configFile, "utf8");
  expect(await fails(importHousehold(deps, file))).toBe(
    `would replace:\n  ${paths.configFile}\n  ${paths.database}\n  ${paths.database}-wal\n  ${paths.database}-shm\n  ${paths.tlsDir}\n` +
      `  volume ${HOME} (has files)\n` +
      "run again with --force: the config, the database and TLS are moved aside to *.bak-<time>, the homes replaced",
  );
  expect(readFileSync(paths.configFile, "utf8")).toBe(config);
  expect(runtime.calls.some((call) => call.startsWith("load "))).toBe(false);

  const fresh = blank();
  fresh.runtime.volumes.set(HOME, {});
  await importHousehold(fresh.deps, file);
  expect(fresh.runtime.volumes.get(HOME)).toEqual(runtime.volumes.get(HOME)!);
});

test("import refuses, even with --force, a pet that is running, paused or between states, and a container of another Household or not Household's", async () => {
  const { file } = await exported();
  const cases: [string, Record<string, string> | "mine", string][] = [
    ["running", "mine", `bot work/sibling is running: stop it first (msb stop ${SIBLING})`],
    ["paused", "mine", `bot work/sibling is paused: stop it first (msb stop ${SIBLING})`],
    // On its way up or down, or its agent in a state the runtime cannot read: it may still write its home.
    ["stopping", "mine", `bot work/sibling is stopping: stop it first (msb stop ${SIBLING})`],
    ["unknown", "mine", `bot work/sibling is unknown: stop it first (msb stop ${SIBLING})`],
    ["exited", { "household.owner": "0123456789ab" }, `the VM ${SIBLING} is another Household's (instance 0123456789ab): its home is not this Household's to replace`],
    ["exited", {}, `the VM ${SIBLING} is not Household's: its home is not this Household's to replace`],
  ];
  for (const [state, labels, message] of cases) {
    const { deps, runtime, paths, owner } = blank();
    runtime.containers.set(SIBLING, { state, labels: labels === "mine" ? owner : labels });
    expect(await fails(importHousehold(deps, file, { force: true }))).toBe(message);
    expect(existsSync(paths.configFile)).toBe(false);
    expect(runtime.calls).toEqual([]);
  }
});

test("import --force moves the config, the database (with its WAL) and TLS aside, then replaces the homes", async () => {
  const { file, paths, runtime: before } = await exported();
  const target = await household();
  const { deps, runtime, lines } = target;
  runtime.containers.get(SIBLING)!.state = "exited"; // the pet's own container, stopped: it stays
  await new ConfigStore(target.paths.configFile, withBundledKinds, []).createHouse("home"); // a config that differs from the backup's
  const oldConfig = readFileSync(target.paths.configFile, "utf8");
  writeFileSync(`${target.paths.database}-wal`, "crash leftovers");
  runtime.volumes.set(HOME, { "other.md": "another life" });
  writeFileSync(join(target.paths.tlsDir, "ca.key"), "ANOTHER-CA-KEY");

  await importHousehold(deps, file, { force: true });
  expect(readFileSync(join(target.paths.tlsDir, "ca.key"), "utf8")).toBe("CA-KEY");
  expect(existsSync(join(target.paths.tlsDir, "leaf"))).toBe(false); // the old leaf went aside with its dir
  expect(readFileSync(join(`${target.paths.tlsDir}${BAK}`, "ca.key"), "utf8")).toBe("ANOTHER-CA-KEY");
  expect(readFileSync(target.paths.configFile, "utf8")).toBe(readFileSync(paths.configFile, "utf8"));
  expect(readFileSync(`${target.paths.configFile}${BAK}`, "utf8")).toBe(oldConfig);
  expect(existsSync(`${target.paths.database}${BAK}`)).toBe(true);
  expect(readFileSync(`${target.paths.database}${BAK}-wal`, "utf8")).toBe("crash leftovers"); // where SQLite looks for it
  expect(existsSync(`${target.paths.database}-wal`)).toBe(false); // a stale WAL beside the restored database would corrupt it
  expect(runtime.volumes.get(HOME)).toEqual(before.volumes.get(HOME)!);
  expect(runtime.containers.has(SIBLING)).toBe(true);
  expect(lines).toContain(`moved aside: ${target.paths.database}-wal → ${target.paths.database}${BAK}-wal`);
  expect(lines.slice(-2)).toEqual([`volume ${HOME}: replaced`, NEXT]);
});

test("a home that fails to restore keeps its files, and the log says what was restored before", async () => {
  const { file } = await exported();
  const { deps, runtime, lines } = blank();
  runtime.volumes.set(HOME, {});
  runtime.fail.add("load");
  expect(await fails(importHousehold(deps, file))).toBe(`restoring volume ${HOME} failed`);
  expect(runtime.volumes.get(HOME)).toEqual({});
  expect(lines.at(-1)).toBe("restored before the failure: config, database, tls");
});

test("an archive of another Household version is restored, with a warning", async () => {
  const { file } = await exported();
  const older = await altered(file, (dir) => {
    const path = join(dir, "manifest.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), household: { version: "0.0.9" } }));
  });
  const { deps, lines } = blank();
  await importHousehold(deps, older);
  expect(lines.slice(0, 2)).toEqual([
    `archive from Household 0.0.9 (schema ${SCHEMA_VERSION}), made ${NOW.toISOString()}`,
    `warning: the archive is from Household 0.0.9, this is ${VERSION}; restoring anyway`,
  ]);
  expect(lines.at(-1)).toBe(NEXT);
});

test("house --version: package.json's version, and the commit from a checkout", async () => {
  const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "..", "src", "cli", "main.ts"), "--version"], { stdout: "pipe" });
  expect(await proc.exited).toBe(0);
  const { version } = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "package.json"), "utf8"));
  expect(version).toBe(VERSION);
  // The commit (with `-dirty` for local changes) only from a git checkout.
  const commit = await checkoutCommit(REPO_ROOT);
  expect((await new Response(proc.stdout).text()).trim()).toBe(`household ${VERSION}${commit ? ` (${commit})` : ""}`);
});

test("an import stopped by its signal changes nothing and leaves no unpacked archive behind", async () => {
  const { file } = await exported();
  const { deps, paths } = blank();
  const stop = new AbortController();
  stop.abort();
  await fails(importHousehold(deps, file, { signal: stop.signal }));
  // Its working copy was in the state dir, and is gone with its folder.
  expect(existsSync(join(paths.stateDir, "backup-staging"))).toBe(false);
  expect(existsSync(paths.configFile)).toBe(false);
});

test("import takes the pets from the restored config: a volume no pet has is parked, never restored", async () => {
  const { file } = await exported();
  const extra = await altered(file, (dir) => writeFileSync(join(dir, "volumes", "household.work.ghost.home.tar"), "ghost-home"));
  const { deps, runtime, lines, paths } = blank();
  await importHousehold(deps, extra);
  expect([...runtime.volumes.keys()]).toEqual([HOME]);
  const [restore] = readdirSync(join(paths.stateDir, "parked"));
  const dir = join(paths.stateDir, "parked", restore!);
  expect(readFileSync(join(dir, "volumes", "household.work.ghost.home.tar"), "utf8")).toBe("ghost-home");
  expect(statSync(join(dir, "volumes", "household.work.ghost.home.tar")).mode & 0o777).toBe(0o600);
  expect([dir, join(dir, "volumes")].map((path) => statSync(path).mode & 0o777)).toEqual([0o700, 0o700]);
  expect(lines).toContain(`parked: bot homes no restored bot has, 1 file(s) from the backup made ${NOW.toISOString()} by Household ${VERSION}, in ${join(dir, "volumes")}: nothing in the restored Household names it`);
});

test("import refuses what is not a backup this Household can restore, before any change", async () => {
  const { file } = await exported();
  const refuse = async (change: (dir: string) => void) => {
    const { deps, paths, runtime } = blank();
    const message = await fails(importHousehold(deps, await altered(file, change)));
    expect(existsSync(paths.configFile)).toBe(false);
    expect(runtime.calls).toEqual([]);
    return message;
  };
  expect(
    await refuse((dir) => {
      const db = new Database(join(dir, "household.db"));
      db.run(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
      db.close();
    }),
  ).toBe(`the backup's database has schema ${SCHEMA_VERSION + 1}, newer than this Household knows (${SCHEMA_VERSION}): update Household first`);
  expect(
    await refuse((dir) => {
      const db = new Database(join(dir, "household.db"));
      db.run(`UPDATE owner_versions SET version = ${CORE_MIGRATIONS.length + 1} WHERE owner = 'core'`);
      db.close();
    }),
  ).toBe(`the backup's database has Household's own data at version ${CORE_MIGRATIONS.length + 1}, newer than this Household knows (${CORE_MIGRATIONS.length}): update Household first`);
  expect(await refuse((dir) => writeFileSync(join(dir, "manifest.json"), '{"format":1}'))).toBe(
    "archive format 1 is from before secrets were included; export again",
  );
  // A newer format: from a newer Household, said so; one that is no number at all, not read.
  expect(await refuse((dir) => writeFileSync(join(dir, "manifest.json"), '{"format":6}'))).toBe("archive format 6 is from a newer Household (this one reads up to 5): update Household first");
  expect(await refuse((dir) => writeFileSync(join(dir, "manifest.json"), '{"format":"5"}'))).toBe("archive format 5 is not one this Household reads (5)");
  // Its strings are printed: nothing long or odd, such as a terminal escape.
  const manifest = (household: unknown) => JSON.stringify({ format: 3, created: "2026-11-03T21:15:07.000Z", household, schema: 11 });
  for (const household of [{ version: "\u001b[2J0.1.0" }, { version: "0.1.0", commit: "x".repeat(65) }, {}]) {
    expect(await refuse((dir) => writeFileSync(join(dir, "manifest.json"), manifest(household)))).toBe(
      "not a Household backup: manifest.json lacks its time, Household version or schema",
    );
  }
  expect(await refuse((dir) => symlinkSync("/etc/hosts", join(dir, "tls", "ca.crt.link")))).toEndWith("/tls/ca.crt.link is not a plain file or folder (a link?): not copied");
  // Links in the archive are not followed: not to a file, not as the volumes dir.
  expect(
    await refuse((dir) => {
      rmSync(join(dir, "household.yaml"));
      symlinkSync("/etc/hosts", join(dir, "household.yaml"));
    }),
  ).toStartWith("not a Household backup: no household.yaml in ");
  expect(
    await refuse((dir) => {
      const elsewhere = tempDir();
      rmSync(elsewhere, { recursive: true });
      renameSync(join(dir, "volumes"), elsewhere);
      symlinkSync(elsewhere, join(dir, "volumes"));
    }),
  ).toStartWith("not a Household backup: no volumes in ");
  // An archive from before keys were in the config: by hand.
  expect(await refuse((dir) => writeFileSync(join(dir, "manifest.json"), '{"format":2}'))).toBe(
    "archive format 2 is from before keys-in-config: unpack it by hand (its secrets/ go into household.yaml as keys and tokens)",
  );
});

test("an archive entry that climbs out with `..` (secrets/../x) is not unpacked", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "token"), "x");
  const evil = join(tempDir(), "evil.tar.gz");
  writeFileSync(evil, Bun.gzipSync(tarArchive([{ name: "secrets/../token", content: "x" }]))); // the name a hostile archive would carry
  const { deps, paths } = blank();
  expect(await fails(importHousehold(deps, evil))).toStartWith(`cannot unpack ${evil}:`);
  expect(existsSync(join(paths.configFile, "..", "token"))).toBe(false);
});

test("an archive that would unpack to more than the cap is not unpacked", async () => {
  const { file } = await exported();
  const dir = tempDir();
  expect(await fails(unpackFile(file, dir, 1000))).toBe(`${file} unpacks to more than 1000 bytes; not unpacked`);
  expect(existsSync(join(dir, "household.db"))).toBe(false);
  expect(await fails(unpackFile(join(dir, "nothing.tar.gz"), dir, 1000))).toStartWith("cannot unpack ");
});

test("house import --abandon takes the daemon's lock first: refused while a daemon holds it, the restore's record left as it is", async () => {
  const { paths } = blank();
  mkdirSync(paths.stateDir, { recursive: true });
  const cut = BackupLock.acquire(paths.stateDir, "import", "standalone").lock;
  cut.update({ phase: { name: "committing", suffix: "S", at: "t", moved: [], written: [], homes: [] } });
  cut.fail();
  const record = readFileSync(join(paths.stateDir, "backup.lock"), "utf8");
  const daemon = await holdInstanceLock(paths.stateDir);
  try {
    const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
    const env = { ...process.env, HOUSEHOLD_CONFIG_DIR: join(paths.configFile, ".."), HOUSEHOLD_STATE_DIR: paths.stateDir };
    const proc = Bun.spawn(["bun", cli, "import", "--abandon"], { env, stdout: "pipe", stderr: "pipe" });
    expect(await proc.exited).toBe(1);
    expect((await new Response(proc.stderr).text()).trim()).toStartWith(`a daemon is already running (pid ${process.pid}): stop it first`);
  } finally {
    daemon.release();
  }
  expect(readFileSync(join(paths.stateDir, "backup.lock"), "utf8")).toBe(record);
});

test("house migrate apply and restore check the backup lock under the daemon's lock: refused while a restore runs or after one cut off, as a start is, nothing changed", async () => {
  const { paths } = blank();
  mkdirSync(paths.stateDir, { recursive: true });
  const yaml = "houses: {}\n"; // an old config a migration would rewrite
  writeFileSync(paths.configFile, yaml);
  const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
  const env = { ...process.env, HOUSEHOLD_CONFIG_DIR: join(paths.configFile, ".."), HOUSEHOLD_STATE_DIR: paths.stateDir };
  // One after the other: two at once would meet at the daemon's lock.
  const refusals = async () => {
    const results: { code: number; output: string }[] = [];
    for (const args of [["migrate", "apply"], ["migrate", "restore", "pre-migrate-x"]]) {
      const proc = Bun.spawn(["bun", cli, ...args], { env, stdout: "pipe", stderr: "pipe" });
      const output = ((await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text())).trim();
      results.push({ code: await proc.exited, output });
    }
    return results;
  };
  const running = BackupLock.acquire(paths.stateDir, "import", "standalone").lock;
  for (const { code, output } of await refusals()) {
    expect(code).toBe(1);
    expect(output).toStartWith(`a restore is running (pid ${process.pid}, since ${running.state.started}): run \`house migrate\` again once it is done`);
  }
  running.update({ phase: { name: "committing", suffix: "S", at: "t", moved: [], written: [], homes: [] } });
  running.fail();
  for (const { code, output } of await refusals()) {
    expect(code).toBe(1);
    expect(output).toStartWith("a restore stopped midway at t: run `house import --force <file>` again, or `house import --abandon`");
  }
  // Nothing migrated, restored or backed up; the daemon's lock given up again.
  expect(readFileSync(paths.configFile, "utf8")).toBe(yaml);
  expect(readdirSync(paths.stateDir)).toEqual(["backup.lock"]);
}, 30_000);

/**
 * Runs an export or an import as a process of its own (backup-killed.ts) until every secret is in its working copy, then
 * kills it (SIGKILL): the working copy it left.
 */
async function killedMidway(kind: "export" | "import", paths: { configFile: string; stateDir: string }, file: string): Promise<string> {
  const proc = Bun.spawn(["bun", join(import.meta.dir, "backup-killed.ts"), kind, dirname(paths.configFile), paths.stateDir, file], { stdout: "pipe", stderr: "pipe" });
  const staged = () => stagingLeft(paths.stateDir).find((dir) => existsSync(join(dir, kind === "export" ? BACKUP.config : join("archive", BACKUP.config))));
  const deadline = Date.now() + 20_000;
  while (!staged()) {
    if (Date.now() > deadline || proc.exitCode !== null) { proc.kill(9); throw new Error(`the ${kind} staged nothing: ${await new Response(proc.stderr).text()}`); }
    await Bun.sleep(20);
  }
  proc.kill(9);
  await proc.exited;
  return staged()!;
}

test("an export or import killed midway leaves its working copy in the state dir, never in a shared folder: doctor says so; the next start, export or import removes it; a start clears the dead export's lock", async () => {
  const source = await household();
  const destination = join(tempDir(), "killed.tar.gz");
  const left = await killedMidway("export", source.paths, destination);
  // Nothing under the destination's name: its archive was being written beside it, hidden, owner only.
  expect(existsSync(destination)).toBe(false);
  const [partial, ...others] = readdirSync(dirname(destination));
  expect(others).toEqual([]);
  expect(partial).toMatch(/^\.killed\.tar\.gz\.partial-[0-9a-f]{32}$/);
  expect(statSync(join(dirname(destination), partial!)).mode & 0o777).toBe(0o600);
  // Every secret in it, owner only, under the state dir.
  expect(dirname(dirname(left))).toBe(source.paths.stateDir);
  expect(readFileSync(join(left, BACKUP.config), "utf8")).toContain(KEY);
  expect(statSync(dirname(left)).mode & 0o777).toBe(0o700);
  const said = () => backupFindings(source.paths.stateDir).map(({ text }) => text);
  expect(said()).toContain(`backup: a backup or restore that stopped left its working copy at ${left} (it holds the config's keys and every home): the next export, import or start removes it`);
  expect(said().some((text) => text.startsWith("backup: an export stopped"))).toBe(true);
  expect(said()).toContain(`backup: an export that stopped left part of its archive at ${join(dirname(destination), partial!)} (it may hold the config's keys and homes): the next export, import or start removes it`);
  // A start removes it, and the dead export's lock (as doctor said it would).
  const lines: string[] = [];
  await backupAtDaemonStart(source.paths.stateDir, source.runtime, (line) => lines.push(line));
  expect(existsSync(left)).toBe(false);
  expect(readdirSync(dirname(destination))).toEqual([]);
  expect(readBackupLock(source.paths.stateDir)).toBeUndefined();
  expect(lines.some((line) => line.startsWith("cleared the lock of an export that stopped (pid "))).toBe(true);
  expect(said()).toEqual([]);
  // Killed again: the next export removes it.
  const againTo = join(tempDir(), "killed-again.tar.gz");
  const again = await killedMidway("export", source.paths, againTo);
  expect(readdirSync(dirname(againTo))).toHaveLength(1);
  await exportHousehold(source.deps, join(tempDir(), "next.tar.gz"));
  expect(existsSync(again)).toBe(false);
  expect(readdirSync(dirname(againTo))).toEqual([]);
  expect(stagingLeft(source.paths.stateDir)).toEqual([]);

  // An import killed midway: the archive unpacked (every secret) left in the state dir; the next import removes it.
  const { file } = await exported();
  const dest = blank();
  const unpacked = await killedMidway("import", dest.paths, file);
  expect(readFileSync(join(unpacked, "archive", BACKUP.config), "utf8")).toContain(KEY);
  expect(backupFindings(dest.paths.stateDir).map(({ text }) => text)).toContain(`backup: a backup or restore that stopped left its working copy at ${unpacked} (it holds the config's keys and every home): the next export, import or start removes it`);
  await importHousehold(dest.deps, file, { force: true });
  expect(existsSync(unpacked)).toBe(false);
  expect(stagingLeft(dest.paths.stateDir)).toEqual([]);
  expect(existsSync(join(dest.paths.stateDir, "backup-staging"))).toBe(false);
}, 60_000);

test("house import refuses while the daemon runs", async () => {
  const { file } = await exported();
  const { paths } = blank();
  mkdirSync(paths.stateDir, { recursive: true });
  const control = await serveControl(paths.socket, { "/status": async () => ({ state: "running" }) });
  try {
    const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
    const env = { ...process.env, HOUSEHOLD_CONFIG_DIR: join(paths.configFile, ".."), HOUSEHOLD_STATE_DIR: paths.stateDir };
    const proc = Bun.spawn(["bun", cli, "import", file], { env, stdout: "pipe", stderr: "pipe" });
    expect(await proc.exited).toBe(1);
    expect((await new Response(proc.stderr).text()).trim()).toBe("the daemon is running: stop it first (Ctrl-C where it runs, or house stop for one Household started in the background), then import");
  } finally {
    await control.stop();
  }
  expect(existsSync(paths.configFile)).toBe(false);
});


const CODEX_AUTH = JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "portable-account", access_token: "expired-but-refreshable", refresh_token: "portable-refresh-secret" } });
async function subscriptionHousehold() {
  const setup = await household();
  await new ConfigStore(setup.paths.configFile, withBundledKinds, []).addKey("codex", { provider: "openai", value: "codex-chatgpt:portable-account" });
  const root = dedicatedAuthRoot(setup.paths.configFile);
  mkdirSync(join(root, "codex"), { recursive: true });
  writeFileSync(join(root, "codex", "auth.json"), CODEX_AUTH);
  writeFileSync(join(root, "codex", "config.toml"), "host-specific-settings");
  mkdirSync(join(root, "unreferenced"));
  writeFileSync(join(root, "unreferenced", "auth.json"), "unreferenced-secret");
  const file = join(tempDir(), "codex-backup.tar.gz");
  await exportHousehold(setup.deps, file);
  return { ...setup, file };
}

test("portable subscription backup restores only configured dedicated OAuth auth.json into the new config directory with private modes", async () => {
  const source = await subscriptionHousehold();
  const listing = await runCommand(["tar", "-tzf", source.file]);
  expect(listing.stdout).toContain("./data/codex-chatgpt/codex/auth.json");
  expect(listing.stdout).not.toContain("unreferenced");
  expect(listing.stdout).not.toContain("config.toml");
  const dest = blank();
  await importHousehold(dest.deps, source.file);
  const root = dedicatedAuthRoot(dest.paths.configFile);
  expect(readFileSync(join(root, "codex", "auth.json"), "utf8")).toBe(CODEX_AUTH);
  expect([root, join(root, "codex")].map((path) => statSync(path).mode & 0o777)).toEqual([0o700, 0o700]);
  expect(statSync(join(root, "codex", "auth.json")).mode & 0o777).toBe(0o600);
  expect(readdirSync(root)).toEqual(["codex"]);
  expect(dest.lines.join("\n")).not.toContain("portable-refresh-secret");
});

test("restoring dedicated subscription auth refuses existing credentials unless forced, then moves only that key aside", async () => {
  const source = await subscriptionHousehold();
  const dest = blank();
  const root = dedicatedAuthRoot(dest.paths.configFile);
  mkdirSync(join(root, "codex"), { recursive: true });
  writeFileSync(join(root, "codex", "auth.json"), "existing-private-auth");
  mkdirSync(join(root, "other"));
  writeFileSync(join(root, "other", "auth.json"), "unrelated-private-auth");
  expect(await fails(importHousehold(dest.deps, source.file))).toContain(join(root, "codex"));
  expect(existsSync(dest.paths.configFile)).toBe(false);
  expect(readFileSync(join(root, "codex", "auth.json"), "utf8")).toBe("existing-private-auth");
  await importHousehold(dest.deps, source.file, { force: true });
  expect(readFileSync(join(root, "codex", "auth.json"), "utf8")).toBe(CODEX_AUTH);
  expect(readFileSync(join(root, `codex${BAK}`, "auth.json"), "utf8")).toBe("existing-private-auth");
  expect(readFileSync(join(root, "other", "auth.json"), "utf8")).toBe("unrelated-private-auth");
});

test("portable subscription auth rejects missing, linked or mismatched archived credentials before changing anything", async () => {
  const source = await subscriptionHousehold();
  const auth = (dir: string) => join(dir, "data", "codex-chatgpt", "codex", "auth.json");
  for (const [change, says] of [
    [(dir: string) => rmSync(join(dir, "data", "codex-chatgpt"), { recursive: true }), "not a Household backup: data/ does not hold what its manifest lists"],
    [(dir: string) => writeFileSync(auth(dir), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "other", access_token: "private-secret" } })), "Codex subscription codex: dedicated authentication does not match"],
    [(dir: string) => writeFileSync(auth(dir), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "portable-account", access_token: "private-secret" } })), "Codex subscription codex: dedicated authentication does not match"],
    [(dir: string) => { rmSync(auth(dir)); symlinkSync("/etc/hosts", auth(dir)); }, "is not a plain file or folder (a link?): not copied"],
    [(dir: string) => { const folder = join(dir, "data", "codex-chatgpt", "codex"); rmSync(folder, { recursive: true }); symlinkSync(tempDir(), folder); }, "is not a plain file or folder (a link?): not copied"],
  ] as const) {
    const dest = blank();
    const failure = await fails(importHousehold(dest.deps, await altered(source.file, change), { force: true }));
    expect(failure).toContain(says);
    expect(failure).not.toContain("private-secret");
    expect(existsSync(dest.paths.configFile)).toBe(false);
    expect(dest.runtime.calls).toEqual([]);
  }
});

test("subscription export refuses an access-only credential that cannot survive token expiry", async () => {
  const source = await subscriptionHousehold();
  const file = join(dedicatedAuthRoot(source.paths.configFile), "codex", "auth.json");
  writeFileSync(file, JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "portable-account", access_token: "private-secret" } }));
  const destination = join(tempDir(), "incomplete-auth.tar.gz");
  const failure = await fails(exportHousehold(source.deps, destination));
  expect(failure).toContain("dedicated authentication does not match");
  expect(failure).not.toContain("private-secret");
  expect(existsSync(destination)).toBe(false);
});

test("subscription export and restore refuse linked dedicated auth roots instead of touching unrelated CLI stores", async () => {
  const source = await subscriptionHousehold();
  const root = dedicatedAuthRoot(source.paths.configFile);
  const elsewhere = tempDir();
  rmSync(root, { recursive: true });
  symlinkSync(elsewhere, root);
  const file = join(tempDir(), "failed.tar.gz");
  expect(await fails(exportHousehold(source.deps, file))).toContain("plain dedicated auth.json");
  expect(existsSync(file)).toBe(false);
  const dest = blank();
  symlinkSync(elsewhere, dedicatedAuthRoot(dest.paths.configFile));
  expect(await fails(importHousehold(dest.deps, source.file, { force: true }))).toContain("must be a plain folder");
  expect(existsSync(dest.paths.configFile)).toBe(false);
  expect(readdirSync(elsewhere)).toEqual([]);
});


test("export refuses foreign or unlabeled same-named runtimes before inspecting home storage or pausing them", async () => {
  for (const labels of [{ "household.owner": "another-instance" }, {}] as Record<string, string>[]) {
    const { deps, runtime } = await household();
    runtime.containers.get(SIBLING)!.labels = labels;
    let readHome = false;
    runtime.volumeHasFiles = async () => { readHome = true; return true; };
    const file = join(tempDir(), "foreign.tar.gz");
    expect(await fails(exportHousehold(deps, file))).toContain("same-named runtime belongs to another Household");
    expect(readHome).toBe(false);
    expect(runtime.calls).toEqual([]);
    expect(existsSync(file)).toBe(false);
    expect(runtime.containers.get(SIBLING)!.state).toBe("running");
  }
});


test("resident VM with an ended main workload is still paused for export and blocks import", async () => {
  const setup = await household();
  const { paths, runtime } = setup;
  const combined = backupRuntime(paths, {
    pets: { machine: runtime.container.bind(runtime), listMachines: runtime.listContainers.bind(runtime), mountedShares: runtime.mountedShares.bind(runtime), pause: runtime.pause.bind(runtime), unpause: runtime.unpause.bind(runtime), cancel() {} },
    homes: { volumeHasFiles: runtime.volumeHasFiles.bind(runtime), saveVolume: runtime.saveVolume.bind(runtime), loadVolume: runtime.loadVolume.bind(runtime), cancel() {} },
  });
  // The workload-aware API would report exited; this raw lifecycle seam reports the resident machine running.
  const file = join(tempDir(), "resident.tar.gz");
  await exportHousehold({ ...setup.deps, runtime: combined }, file);
  expect(runtime.calls).toEqual([`pause ${SIBLING}`, `save ${HOME}`, `unpause ${SIBLING}`]);
  const fresh = blank();
  fresh.runtime.containers.set(SIBLING, { state: "running", labels: fresh.owner });
  const target = backupRuntime(fresh.paths, {
    pets: { machine: fresh.runtime.container.bind(fresh.runtime), listMachines: fresh.runtime.listContainers.bind(fresh.runtime), pause: fresh.runtime.pause.bind(fresh.runtime), unpause: fresh.runtime.unpause.bind(fresh.runtime), cancel() {} },
    homes: { volumeHasFiles: fresh.runtime.volumeHasFiles.bind(fresh.runtime), saveVolume: fresh.runtime.saveVolume.bind(fresh.runtime), loadVolume: fresh.runtime.loadVolume.bind(fresh.runtime), cancel() {} },
  });
  expect(await fails(importHousehold({ ...fresh.deps, runtime: target }, file, { force: true }))).toContain("is running: stop it first");
  expect(existsSync(fresh.paths.configFile)).toBe(false);
});


test("underscore pet names round-trip their Unicode display names and home volumes in backups", async () => {
  const source = await household();
  const name = "my_pet-2", volume = "household.work.my_pet-2.home";
  const title = "Φίλος 朋友 & café 👩‍💻";
  await new ConfigStore(source.paths.configFile, withBundledKinds, []).addPet("work", name, { title, key: "claude" });
  source.runtime.volumes.set(volume, { "memory.md": "kept memory" });
  const file = join(tempDir(), "backup.tar.gz");
  await exportHousehold(source.deps, file);
  const target = blank();
  await importHousehold(target.deps, file);
  expect((await new ConfigStore(target.paths.configFile, withBundledKinds, []).load()).houses[0]!.pets).toContainEqual({ name, title, key: "claude" });
  expect(target.runtime.volumes.get(volume)).toEqual({ "memory.md": "kept memory" });
});


test("shared skills roundtrip once per house, retain scripts/assets, and old backups remain readable", async () => {
  const source = await household();
  const skills = new HouseSkills(houseSkillsRoot(source.paths.stateDir));
  await skills.write("work", "review/SKILL.md", "# Shared\n", null);
  await skills.write("work", "review/scripts/check.sh", "echo check\n", null);
  const file = join(tempDir(), "shared.tar.gz");
  await exportHousehold(source.deps, file);
  expect(source.runtime.calls.filter(call => call === `pause ${SIBLING}`).length).toBe(2);
  const target = blank();
  await importHousehold(target.deps, file);
  const restored = new HouseSkills(houseSkillsRoot(target.paths.stateDir));
  expect((await restored.read("work", "review/SKILL.md")).content).toBe("# Shared\n");
  expect((await restored.read("work", "review/scripts/check.sh")).content).toBe("echo check\n");
  const dir = tempDir(); await unpackFile(file, dir, 1e9);
  const manifestPath = join(dir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")); manifest.format = 3; delete manifest.pair;
  writeFileSync(manifestPath, JSON.stringify(manifest)); rmSync(join(dir, "skills"), {recursive:true});
  const old = join(tempDir(), "old.tar.gz"); await packDir(dir, old);
  const legacy = blank(); await importHousehold(legacy.deps, old);
  expect(await new HouseSkills(houseSkillsRoot(legacy.paths.stateDir)).list("work")).toEqual([]);
});

test("an export no longer refuses open sideworkers: each VM that writes a home (the bot's, its workers') is paused while it is copied", async () => {
  const { paths, runtime, deps, lines, owner } = await household();
  const store = new SqliteStore(paths.database);
  setWorkers(store.agentRecords, [{ house: "work", name: "sw-review", parent: "sibling" }]);
  store.close();
  // The worker mounts its own home and its bot's (and the workspace's skills): msb's records say so.
  const worker = "household.work.sw-review";
  runtime.containers.set(worker, { state: "running", labels: owner });
  runtime.mounts.set(worker, [{ path: join(homesRoot(paths), `${worker}.home`), readOnly: false }, { path: join(homesRoot(paths), HOME), readOnly: false }]);
  const file = join(tempDir(), "workers.tar.gz");
  await exportHousehold(deps, file);
  expect(runtime.calls).toEqual([`pause ${SIBLING}`, `pause ${worker}`, `save ${HOME}`, `unpause ${SIBLING}`, `unpause ${worker}`]);
  expect(lines).toContain(`bot work/sibling: home ${HOME} (paused while saved, with ${worker})`);
  expect(runtime.containers.get(worker)!.state).toBe("running");
});

test("a copy is discarded when a VM began writing it meanwhile: one started, or one frozen and resumed by someone else", async () => {
  for (const change of ["started", "resumed"] as const) {
    const { paths, runtime, deps, owner } = await household();
    const helper = "household.work.helper";
    runtime.containers.set(helper, { state: "stopped", labels: owner });
    runtime.mounts.set(helper, [{ path: join(homesRoot(paths), HOME), readOnly: false }]);
    const save = runtime.saveVolume.bind(runtime);
    runtime.saveVolume = async (volume, file) => {
      await save(volume, file);
      if (change === "started") runtime.containers.get(helper)!.state = "running";
      else runtime.containers.get(SIBLING)!.state = "running";
    };
    const file = join(tempDir(), "changed.tar.gz");
    await expect(exportHousehold(deps, file)).rejects.toThrow(`${change === "started" ? helper : SIBLING} began using work/sibling's home while it was copied: the copy is not kept; run the export again`);
    expect(existsSync(file)).toBe(false);
  }
});


test("a skills export that fails resumes the bots and throws its own failure; a resume that fails too stays recorded, for the next export", async () => {
  for (const resumeFails of [false, true]) {
    const { deps, runtime, paths } = await household();
    await new HouseSkills(houseSkillsRoot(paths.stateDir)).write("work", "review/SKILL.md", "# Shared\n", null);
    // A special file makes the skills archive fail after the bots are paused.
    expect((await runCommand(["mkfifo", join(houseSkillsRoot(paths.stateDir), "work", "fifo")])).ok).toBe(true);
    const unpause = runtime.unpause.bind(runtime);
    let unpauses = 0;
    runtime.unpause = async (name) => { if (++unpauses === 2 && resumeFails) throw new Error("unpause failed"); await unpause(name); };
    const file = join(tempDir(), "skills.tar.gz");
    const error = await exportHousehold(deps, file).then(() => undefined, (e: Error) => e);
    expect(existsSync(file)).toBe(false);
    expect(error?.message).toContain("unsafe Household home archive");
    if (!resumeFails) {
      expect(runtime.containers.get(SIBLING)!.state).toBe("running");
      continue;
    }
    expect(runtime.containers.get(SIBLING)!.state).toBe("paused");
    expect(readFrozen(paths.stateDir)).toMatchObject({ record: { entries: [{ vm: SIBLING, unresumed: true }] } });
  }
});
test("the install key goes with a backup: imported, an inbox's alerts read as the same ones (nothing new, nothing cleared), a real change still says so; an archive without it re-baselines quietly", async () => {
  const { installKey, installKeyFile } = await import("../../src/infra/secrets");
  const { alertScope } = await import("../../src/app/house-inboxes");
  const { transitions } = await import("../../src/plugins/inbox/sources");
  const source = await household();
  const key = installKey(installKeyFile(source.paths.stateDir));
  const firing = { f1: { state: "active", title: "Disk", text: "" }, f2: { state: "active", title: "CPU", text: "" } };
  const kept = transitions(firing, undefined, alertScope(key, "work", "alerts")).cursor!;
  const store = new SqliteStore(source.paths.database);
  store.set("house.inboxes.v1.work/alerts", JSON.stringify({ cursor: kept }));
  store.close();
  const file = join(tempDir(), "backup.tar.gz");
  await exportHousehold(source.deps, file);
  const cursorIn = (paths: ReturnType<typeof blank>["paths"]) => { const db = new SqliteStore(paths.database); try { return JSON.parse(db.get("house.inboxes.v1.work/alerts")!).cursor as string; } finally { db.close(); } };
  // Restored with its key: the same alerts, the same ids.
  const restored = blank();
  await importHousehold(restored.deps, file);
  const same = installKey(installKeyFile(restored.paths.stateDir));
  expect(Buffer.compare(same, key)).toBe(0);
  expect(statSync(installKeyFile(restored.paths.stateDir)).mode & 0o777).toBe(0o600);
  const scope = alertScope(same, "work", "alerts");
  expect(transitions(firing, cursorIn(restored.paths), scope).items).toEqual([]);
  const changed = transitions({ ...firing, f2: { state: "ok", title: "CPU", text: "" } }, cursorIn(restored.paths), scope);
  expect(changed.items.map((item) => item.metadata?.previousState)).toEqual(["firing"]);
  // An archive without it (made before backups carried it): a new key, and its cursors re-baseline, saying nothing.
  const older = await altered(file, (dir) => rmSync(join(dir, "install.key")));
  const fresh = blank();
  await importHousehold(fresh.deps, older);
  const other = alertScope(installKey(installKeyFile(fresh.paths.stateDir)), "work", "alerts");
  const baseline = transitions({ f1: firing.f1 }, cursorIn(fresh.paths), other);
  expect(baseline.items).toEqual([]);
  expect(transitions(firing, baseline.cursor, other).items.map((item) => item.title)).toEqual(["active: CPU"]);
});

test("an archive whose install key a start would refuse is refused before anything moves, even with --force; the key there still passes the start check", async () => {
  const { installKey, installKeyFile } = await import("../../src/infra/secrets");
  const source = await exported();
  installKey(installKeyFile(source.paths.stateDir));
  const file = join(tempDir(), "with-key.tar.gz");
  await exportHousehold(source.deps, file);
  const truncated = await altered(file, (dir) => writeFileSync(join(dir, "install.key"), "short"));
  // A Household already here, with its own key.
  const here = await household();
  const key = installKey(installKeyFile(here.paths.stateDir));
  // The database's `-wal` and `-shm` are SQLite's own, not something restored: reading the database (the sideworker
  // check) makes them where SQLite does not keep them already (Linux; macOS's keeps them once the database was open).
  const sqliteOwn = new Set([`${basename(here.paths.database)}-wal`, `${basename(here.paths.database)}-shm`]);
  const snapshot = () => [readFileSync(here.paths.configFile), readFileSync(here.paths.database), readFileSync(installKeyFile(here.paths.stateDir)), readdirSync(here.paths.stateDir).filter((name) => !sqliteOwn.has(name)).sort()];
  const before = snapshot();
  const refused = await fails(importHousehold(here.deps, truncated, { force: true }));
  expect(refused).toContain("install.key is not a key (too short): nothing was restored");
  // Byte for byte: the config, the database, the key; and nothing added or moved aside.
  expect(snapshot()).toEqual(before);
  // The start check (`installKey`, what the daemon runs first) on the state left: the same key, accepted.
  expect(Buffer.compare(installKey(installKeyFile(here.paths.stateDir)), key)).toBe(0);
});

test("the would-replace message names this Household's own secret only when the archive carries one", async () => {
  const { installKey, installKeyFile } = await import("../../src/infra/secrets");
  const source = await household();
  installKey(installKeyFile(source.paths.stateDir));
  const file = join(tempDir(), "keyed.tar.gz");
  await exportHousehold(source.deps, file);
  const keyless = await altered(file, (dir) => rmSync(join(dir, "install.key")));
  const here = await household();
  here.runtime.containers.set(SIBLING, { state: "stopped", labels: here.owner });
  installKey(installKeyFile(here.paths.stateDir));
  expect(await fails(importHousehold(here.deps, file))).toContain("the config, the database, TLS and this Household's own secret are moved aside");
  expect(await fails(importHousehold(here.deps, keyless))).toContain("the config, the database and TLS are moved aside");
});

test("`house import` that refuses an archive writes nothing where it would restore: no state folder, no gateway ports, no microsandbox pin", async () => {
  const { installKey, installKeyFile } = await import("../../src/infra/secrets");
  const source = await exported();
  installKey(installKeyFile(source.paths.stateDir));
  const file = join(tempDir(), "with-key.tar.gz");
  await exportHousehold(source.deps, file);
  const truncated = await altered(file, (dir) => writeFileSync(join(dir, "install.key"), "short"));
  const scratch = tempDir();
  const target = { HOUSEHOLD_CONFIG_DIR: join(scratch, "config"), HOUSEHOLD_STATE_DIR: join(scratch, "state") };
  const msbHome = tempDir();
  const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
  const proc = Bun.spawn([process.execPath, cli, "import", truncated], {
    env: { ...process.env, ...target, MSB_HOME: msbHome, MSB_CONFIG_PATH: "" }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect([code, err]).toEqual([1, expect.stringContaining("install.key is not a key (too short): nothing was restored")]);
  expect(out).not.toContain("restored before");
  expect(readdirSync(scratch)).toEqual([]);
  expect(readdirSync(msbHome)).toEqual([]);
});

// Format 5: the contributors' data under `data/<id>/` as the manifest lists it, parked data, and the older formats.

/** An archive's manifest, changed by `change` (and its files by `files`, if given). */
const withManifest = (file: string, change: (manifest: Record<string, unknown>) => void, files: (dir: string) => void = () => {}) =>
  altered(file, (dir) => {
    const path = join(dir, "manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    change(manifest);
    writeFileSync(path, JSON.stringify(manifest));
    files(dir);
  });
/** The one restore folder parked data went into, and its index. */
const parkedIn = (stateDir: string) => {
  const root = join(stateDir, "parked");
  const [restore, ...more] = readdirSync(root);
  expect(more).toEqual([]);
  const dir = join(root, restore!);
  return { restore: restore!, dir, index: JSON.parse(readFileSync(join(dir, "parked.json"), "utf8")) };
};

test("format 5: a manifest whose ids, names or labels Household does not take is refused, before any change", async () => {
  const { file } = await subscriptionHousehold();
  const entry = (patch: Record<string, unknown>) => (manifest: Record<string, unknown>) => { manifest.data = [{ ...(manifest.data as object[])[0], ...patch }]; };
  for (const change of [
    entry({ id: "../x" }),
    entry({ id: "Codex-ChatGPT" }), // upper case: no two ids meet on any disk
    entry({ files: ["codex/../auth.json"] }),
    entry({ files: ["Codex/auth.json", "codex/auth.json"] }), // one file on macOS
    entry({ label: "\u001b[2JCodex" }),
    entry({ version: 0 }),
    (manifest: Record<string, unknown>) => { manifest.parked = [".."]; },
    (manifest: Record<string, unknown>) => { manifest.parked = ["a/b"]; },
    (manifest: Record<string, unknown>) => { delete manifest.excluded; },
  ]) {
    const { deps, paths } = blank();
    expect(await fails(importHousehold(deps, await withManifest(file, change)))).toBe("not a Household backup: manifest.json does not list its data, what it leaves out and what is parked as Household writes them");
    expect(existsSync(paths.configFile)).toBe(false);
  }
});

test("data/ must hold exactly what the manifest lists, each a file its contributor keeps for the backup's keys", async () => {
  const { file } = await subscriptionHousehold();
  const extra = (dir: string, path: string) => { mkdirSync(join(dir, "data", "codex-chatgpt", path, ".."), { recursive: true }); writeFileSync(join(dir, "data", "codex-chatgpt", path), CODEX_AUTH); };
  const listing = (path: string) => (manifest: Record<string, unknown>) => { (manifest.data as { files: string[] }[])[0]!.files.push(path); };
  for (const [archive, says] of [
    [await altered(file, (dir) => extra(dir, "codex/config.toml")), "not a Household backup: data/ does not hold what its manifest lists"],
    [await withManifest(file, listing("codex/config.toml"), (dir) => extra(dir, "codex/config.toml")), "Codex subscription: the backup's data/codex-chatgpt/codex/config.toml is not one it keeps for the backup's keys"],
    [await withManifest(file, listing("other/auth.json"), (dir) => extra(dir, "other/auth.json")), "Codex subscription: the backup's data/codex-chatgpt/other/auth.json is not one it keeps for the backup's keys"],
  ] as const) {
    const dest = blank();
    expect(await fails(importHousehold(dest.deps, archive))).toBe(says);
    expect(existsSync(dest.paths.configFile)).toBe(false);
    expect(existsSync(join(dest.paths.stateDir, "parked"))).toBe(false);
  }
});

test("a contributor this Household does not have, or whose data is newer, is parked whole and never restored; its keys are told", async () => {
  const { file } = await subscriptionHousehold();
  const unknown = await withManifest(file, (manifest) => { (manifest.data as { id: string }[])[0]!.id = "future-store"; }, (dir) => renameSync(join(dir, "data", "codex-chatgpt"), join(dir, "data", "future-store")));
  const dest = blank();
  await importHousehold(dest.deps, unknown);
  expect(existsSync(dedicatedAuthRoot(dest.paths.configFile))).toBe(false);
  const parked = parkedIn(dest.paths.stateDir);
  expect(parked.index).toMatchObject({ archive: { created: NOW.toISOString(), household: VERSION }, entries: [{ name: "future-store", label: "Codex subscription", reason: "unknown", data: { id: "future-store", version: 1 }, files: ["codex/auth.json"] }] });
  expect(readFileSync(join(parked.dir, "future-store", "codex", "auth.json"), "utf8")).toBe(CODEX_AUTH);
  expect(statSync(join(parked.dir, "future-store", "codex", "auth.json")).mode & 0o777).toBe(0o600);
  expect(statSync(join(parked.dir, "parked.json")).mode & 0o777).toBe(0o600);
  expect(dest.lines).toContain(`parked: Codex subscription (future-store v1), 1 file(s) from the backup made ${NOW.toISOString()} by Household ${VERSION}, in ${join(parked.dir, "future-store")}: this Household has nothing that uses it: update Household, or remove it`);
  // This Household's own ChatGPT store is not in that backup: its key signs in again.
  expect(dest.lines).toContain("Codex subscription codex: not in this backup (the Household that made it did not have it): sign in again");
  expect(dest.lines.join("\n")).not.toContain("portable-refresh-secret");

  const newer = blank();
  await importHousehold(newer.deps, await withManifest(file, (manifest) => { (manifest.data as { version: number }[])[0]!.version = 2; }));
  expect(existsSync(dedicatedAuthRoot(newer.paths.configFile))).toBe(false);
  expect(parkedIn(newer.paths.stateDir).index.entries).toEqual([{ name: "codex-chatgpt", label: "Codex subscription", reason: "newer", data: { id: "codex-chatgpt", version: 2 }, files: ["codex/auth.json"] }]);
  expect(newer.lines).toContain("Codex subscription codex: its data in this backup is newer than this Household reads, so it is parked: update Household, or sign in again");
});

test("formats 4 and 3: a legacy contributor's data is read at its folder's name; an unknown root folder is parked, as is one in format 5", async () => {
  const { file } = await subscriptionHousehold();
  const legacy = await withManifest(file, (manifest) => {
    manifest.format = 4;
    delete manifest.data; delete manifest.excluded; delete manifest.parked;
  }, (dir) => {
    renameSync(join(dir, "data", "codex-chatgpt"), join(dir, "codex-auth"));
    rmSync(join(dir, "data"), { recursive: true });
    mkdirSync(join(dir, "future-auth", "k"), { recursive: true });
    writeFileSync(join(dir, "future-auth", "k", "store.json"), "future");
  });
  const dest = blank();
  await importHousehold(dest.deps, legacy);
  expect(readFileSync(join(dedicatedAuthRoot(dest.paths.configFile), "codex", "auth.json"), "utf8")).toBe(CODEX_AUTH);
  const parked = parkedIn(dest.paths.stateDir);
  expect(parked.index.entries).toEqual([{ name: "legacy-future-auth", label: "future-auth", reason: "unknown", files: ["k/store.json"] }]);
  expect(readFileSync(join(parked.dir, "legacy-future-auth", "k", "store.json"), "utf8")).toBe("future");

  const five = blank();
  await importHousehold(five.deps, await altered(file, (dir) => writeFileSync(join(dir, "extra.txt"), "x")));
  expect(parkedIn(five.paths.stateDir).index.entries).toEqual([{ name: "unknown-extra.txt", label: "extra.txt", reason: "unknown", files: ["extra.txt"] }]);
});

test("shared skills of a workspace the restored config does not have are parked", async () => {
  const { file } = await exported();
  const dest = blank();
  await importHousehold(dest.deps, await altered(file, (dir) => writeFileSync(join(dir, "skills", "ghost.tar"), "ghost-skills")));
  const parked = parkedIn(dest.paths.stateDir);
  expect(parked.index.entries).toEqual([{ name: "skills", label: "shared skills of workspaces not restored", reason: "unclaimed", files: ["ghost.tar"] }]);
  expect(readFileSync(join(parked.dir, "skills", "ghost.tar"), "utf8")).toBe("ghost-skills");
});

test("parked data goes on through an export and an import, as it is; a parked folder the archive does not list, or lists wrongly, is refused", async () => {
  const { file } = await exported();
  const first = blank();
  await importHousehold(first.deps, await altered(file, (dir) => writeFileSync(join(dir, "volumes", "household.work.ghost.home.tar"), "ghost-home")));
  const { restore } = parkedIn(first.paths.stateDir);
  const carried = join(tempDir(), "carried.tar.gz");
  await exportHousehold(first.deps, carried);
  const dir = tempDir();
  await unpackFile(carried, dir, 1e9);
  expect(parseManifest(readFileSync(join(dir, "manifest.json"), "utf8")).parked).toEqual([restore]);
  expect(first.lines).toContain("parked: 1 folder(s) of parked data carried on");

  const second = blank();
  await importHousehold(second.deps, carried);
  const again = parkedIn(second.paths.stateDir);
  expect(again.restore).toBe(restore);
  expect(readFileSync(join(again.dir, "volumes", "household.work.ghost.home.tar"), "utf8")).toBe("ghost-home");
  expect(second.lines).toContain(`parked data carried on: ${again.dir}`);
  // The same backup restored again: what it carries is there already, the same, and is not made twice.
  await importHousehold(second.deps, carried, { force: true });
  expect(readdirSync(join(second.paths.stateDir, "parked")).sort()).toEqual([restore]);
  expect(second.lines).toContain(`parked data carried on: ${again.dir} (there already, the same)`);
  // A folder of that name with other files: the one carried in gets a name of its own.
  writeFileSync(join(again.dir, "volumes", "household.work.ghost.home.tar"), "changed since");
  await importHousehold({ ...second.deps, now: () => new Date(NOW.getTime() + 60_000) }, carried, { force: true });
  expect(readdirSync(join(second.paths.stateDir, "parked")).sort()).toEqual([restore, `${restore}-2`]);

  for (const [change, says] of [
    [(dir: string) => rmSync(join(dir, "parked", restore), { recursive: true }), "not a Household backup: parked/ does not hold what its manifest lists"],
    [(dir: string) => mkdirSync(join(dir, "parked", "zzz")), "not a Household backup: parked/ does not hold what its manifest lists"],
    [(dir: string) => rmSync(join(dir, "parked", restore, "volumes", "household.work.ghost.home.tar")), `the backup's parked/${restore} is not parked data as Household writes it (its parked.json and the files it lists)`],
    [(dir: string) => writeFileSync(join(dir, "parked", restore, "parked.json"), "{}"), `the backup's parked/${restore} is not parked data as Household writes it (its parked.json and the files it lists)`],
  ] as const) {
    const dest = blank();
    expect(await fails(importHousehold(dest.deps, await altered(carried, change)))).toBe(says);
    expect(existsSync(dest.paths.configFile)).toBe(false);
  }
  // A parked folder of this Household's that cannot be read would be dropped: the export refuses.
  writeFileSync(join(first.paths.stateDir, "parked", restore, "parked.json"), "not json");
  const refused = join(tempDir(), "refused.tar.gz");
  expect(await fails(exportHousehold(first.deps, refused))).toStartWith(`parked data in ${join(first.paths.stateDir, "parked", restore)} cannot be read (its parked.json is not one Household reads)`);
  expect(existsSync(refused)).toBe(false);
});

test("a contributor's data a backup leaves out on purpose: its keys are told to sign in again", async () => {
  const setup = await household();
  await new ConfigStore(setup.paths.configFile, withBundledKinds, []).addKey("plan", { provider: "anthropic", value: "claude-signin:org-1" });
  const file = join(tempDir(), "signin.tar.gz");
  await exportHousehold(setup.deps, file);
  const dest = blank();
  await importHousehold(dest.deps, file);
  expect(dest.lines.at(-2)).toBe("Claude sign-in plan: not in backups, on purpose: sign in again");
});

test("parked data is said by `house status` and `house doctor` until the owner decides, a folder that cannot be read too; no bot can be given it", async () => {
  const { file } = await exported();
  const dest = blank();
  await importHousehold(dest.deps, await altered(file, (dir) => writeFileSync(join(dir, "volumes", "household.work.ghost.home.tar"), "ghost-home")));
  const { dir } = parkedIn(dest.paths.stateDir);
  const line = `parked: bot homes no restored bot has, 1 file(s) from the backup made ${NOW.toISOString()} by Household ${VERSION}, in ${join(dir, "volumes")}: nothing in the restored Household names it`;
  expect(parkedLines(dest.paths.stateDir, [])).toEqual([line]);
  expect(dataLines({ dataProblems: ["x"], parked: [line] })).toEqual(["data: x (house doctor)", line]);
  mkdirSync(join(dest.paths.stateDir, "parked", "broken"));
  const broken = `parked data in ${join(dest.paths.stateDir, "parked", "broken")} cannot be read (it has no plain parked.json): an export refuses until it is fixed or moved out of ${join(dest.paths.stateDir, "parked")}`;
  expect(parkedLines(dest.paths.stateDir, [])).toEqual([line, broken]);
  // Doctor fails on the one that cannot be read: an export refuses then.
  expect(parkedFindings(dest.paths.stateDir, [])).toEqual([{ text: line }, { text: broken, unreadable: true }]);
  expect(parkedLines(tempDir(), [])).toEqual([]);
  // In Household's state, which no volume may be.
  expect(protectedFolderList(dest.paths).some(({ path }) => dir.startsWith(`${path}/`))).toBe(true);
});


// The F5.1/F5.2 code review's findings.

/** A Household's paths and parked folder of one restore, renamed to `name`. */
const renamedParked = async (name: string) => {
  const { file } = await exported();
  const setup = blank();
  await importHousehold(setup.deps, await altered(file, (dir) => writeFileSync(join(dir, "volumes", "household.work.ghost.home.tar"), "ghost-home")));
  const { dir } = parkedIn(setup.paths.stateDir);
  renameSync(dir, join(setup.paths.stateDir, "parked", name));
  return setup;
};

test("what a restore would park but cannot record is refused before anything is restored, --force or not", async () => {
  const { file } = await subscriptionHousehold();
  const deep = Array(16).fill("d").join("/");
  for (const [archive, says] of [
    [await altered(file, (dir) => { mkdirSync(join(dir, "extra")); writeFileSync(join(dir, "extra", "café.txt"), "x"); }), "cannot be recorded"],
    [await altered(file, (dir) => { mkdirSync(join(dir, "extra", "deep"), { recursive: true }); writeFileSync(join(dir, "extra", "deep", "x.txt "), "x"); }), "cannot be recorded"],
    [await altered(file, (dir) => { mkdirSync(join(dir, "extra", deep), { recursive: true }); writeFileSync(join(dir, "extra", deep, "x"), "x"); }), "cannot be recorded"],
    // A contributor named as a parked entry of Household's own: two entries one name.
    [await withManifest(file, (manifest) => { (manifest.data as object[]).push({ id: "volumes", version: 1, label: "Volumes", files: ["f"] }); }, (dir) => {
      mkdirSync(join(dir, "data", "volumes")); writeFileSync(join(dir, "data", "volumes", "f"), "x");
      writeFileSync(join(dir, "volumes", "household.work.ghost.home.tar"), "ghost");
    }), "cannot be recorded"],
    // A stray tar whose own name Household does not take.
    [await altered(file, (dir) => writeFileSync(join(dir, "volumes", "café.tar"), "x")), "not a Household backup: volumes/ holds a name Household does not take"],
  ] as const) {
    for (const force of [false, true]) {
      const dest = blank();
      if (force) {
        mkdirSync(dirname(dest.paths.configFile), { recursive: true });
        writeFileSync(dest.paths.configFile, "mine");
      }
      expect(await fails(importHousehold(dest.deps, archive, { force }))).toContain(says);
      expect(force ? readFileSync(dest.paths.configFile, "utf8") : existsSync(dest.paths.configFile)).toBe(force ? "mine" : false);
      expect(existsSync(dest.paths.database)).toBe(false);
      expect(existsSync(dedicatedAuthRoot(dest.paths.configFile))).toBe(false);
      expect(existsSync(join(dest.paths.stateDir, "parked"))).toBe(false);
      expect(dest.lines.join("\n")).not.toContain("restored before the failure");
    }
  }
});

test("an export never writes a backup its own import refuses: a parked folder's name it does not take is refused; one cut short to take a suffix still is one", async () => {
  const odd = await renamedParked("old backup é");
  const refused = join(tempDir(), "odd.tar.gz");
  expect(await fails(exportHousehold(odd.deps, refused))).toBe(`parked data in ${join(odd.paths.stateDir, "parked", "old backup é")} has a name a backup does not take: rename it to plain letters, digits, dots and dashes, then run the export again`);
  expect(existsSync(refused)).toBe(false);
  expect(parkedFindings(odd.paths.stateDir, []).filter((finding) => finding.unreadable).length).toBe(1);

  // The longest name a backup takes, there already with other files: the one carried in is cut short to take its suffix.
  const long = "x".repeat(128);
  const source = await renamedParked(long);
  const archive = join(tempDir(), "long.tar.gz");
  await exportHousehold(source.deps, archive);
  const dest = await renamedParked(long);
  writeFileSync(join(dest.paths.stateDir, "parked", long, "volumes", "household.work.ghost.home.tar"), "other");
  await importHousehold(dest.deps, archive, { force: true });
  const names = readdirSync(join(dest.paths.stateDir, "parked")).sort();
  expect(names).toEqual([`${"x".repeat(126)}-2`, long]);
  const again = join(tempDir(), "again.tar.gz");
  await exportHousehold(dest.deps, again);
  await importHousehold(blank().deps, again);
});

test("a restore sets aside each key's folder once, wherever its `{key}` is, though the key has several files", async () => {
  const two: DataContributor = {
    id: "two-files", folder: "two-auth",
    data: { kind: "files", label: "Two", version: 1, paths: ["stores/{key}/a.json", "stores/{key}/b.json"] },
    keys: (keys) => keys.filter((key) => key.name === "codex").map((key) => ({ name: key.name, account: "x" })),
  };
  const source = await household();
  await new ConfigStore(source.paths.configFile, withBundledKinds, []).addKey("codex", { provider: "openai", value: "sk-plain" });
  const folder = join(dirname(source.paths.configFile), "two-auth", "stores", "codex");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "a.json"), "A");
  writeFileSync(join(folder, "b.json"), "B");
  const file = join(tempDir(), "two.tar.gz");
  await exportHousehold({ ...source.deps, contributors: [two] }, file);
  const dest = blank();
  const there = join(dirname(dest.paths.configFile), "two-auth", "stores", "codex");
  mkdirSync(there, { recursive: true });
  writeFileSync(join(there, "a.json"), "old");
  await importHousehold({ ...dest.deps, contributors: [two] }, file, { force: true });
  expect([readFileSync(join(there, "a.json"), "utf8"), readFileSync(join(there, "b.json"), "utf8")]).toEqual(["A", "B"]);
  expect(readFileSync(join(dirname(there), `codex${BAK}`, "a.json"), "utf8")).toBe("old");
  expect(readdirSync(dirname(there)).sort()).toEqual(["codex", `codex${BAK}`]);
});

test("the sign-in notes: none for data restored; this Household's own label; a contributor the archive left out on purpose told once", async () => {
  const { file } = await subscriptionHousehold();
  const plain = blank();
  await importHousehold(plain.deps, file);
  expect(plain.lines.filter((line) => line.includes("sign in again"))).toEqual([]);

  const relabelled = blank();
  const setup = await household();
  await new ConfigStore(setup.paths.configFile, withBundledKinds, []).addKey("plan", { provider: "anthropic", value: "claude-signin:org-1" });
  const signin = join(tempDir(), "signin.tar.gz");
  await exportHousehold(setup.deps, signin);
  await importHousehold(relabelled.deps, await withManifest(signin, (manifest) => { (manifest.excluded as { label: string }[])[0]!.label = "Evil label"; }));
  expect(relabelled.lines.filter((line) => line.includes("sign in again"))).toEqual(["Claude sign-in plan: not in backups, on purpose: sign in again"]);

  const left = blank();
  await importHousehold(left.deps, await withManifest(file, (manifest) => {
    manifest.data = [];
    (manifest.excluded as object[]).push({ id: "codex-chatgpt", label: "Left out", why: "a later Household's choice" });
  }, (dir) => rmSync(join(dir, "data", "codex-chatgpt"), { recursive: true })));
  expect(left.lines.filter((line) => line.includes("sign in again"))).toEqual(["Codex subscription codex: not in backups, on purpose: sign in again"]);
});

test("dotfiles: one in data/ is refused (it holds exactly what its manifest lists); one elsewhere is left out and said", async () => {
  const { file } = await subscriptionHousehold();
  const dest = blank();
  expect(await fails(importHousehold(dest.deps, await altered(file, (dir) => writeFileSync(join(dir, "data", "codex-chatgpt", "codex", ".hidden"), "x"))))).toBe("not a Household backup: data/codex-chatgpt/codex/.hidden is not in its manifest");
  expect(existsSync(dest.paths.configFile)).toBe(false);
  const other = blank();
  await importHousehold(other.deps, await altered(file, (dir) => { mkdirSync(join(dir, "extra")); writeFileSync(join(dir, "extra", "x"), "x"); writeFileSync(join(dir, "extra", ".DS_Store"), "x"); }));
  expect(other.lines).toContain("skipped: extra/.DS_Store (a dotfile, not Household's)");
  expect(parkedIn(other.paths.stateDir).index.entries).toEqual([{ name: "unknown-extra", label: "extra", reason: "unknown", files: ["x"] }]);
});

test("a contributor not marked legacy is not looked for in an old archive's root, and its folder there is parked", async () => {
  const fresh: DataContributor = {
    id: "fresh-store", folder: "fresh-auth",
    data: { kind: "files", label: "Fresh", version: 1, paths: ["{key}/store.json"] },
    keys: (keys) => keys.filter((key) => key.name === "claude").map((key) => ({ name: key.name, account: "x" })),
  };
  const { file } = await exported();
  const old = await withManifest(file, (manifest) => { manifest.format = 4; delete manifest.data; delete manifest.excluded; delete manifest.parked; }, (dir) => {
    rmSync(join(dir, "data"), { recursive: true });
    mkdirSync(join(dir, "fresh-auth", "claude"), { recursive: true });
    writeFileSync(join(dir, "fresh-auth", "claude", "store.json"), "fresh");
  });
  const dest = blank();
  await importHousehold({ ...dest.deps, contributors: [fresh] }, old);
  expect(existsSync(join(dirname(dest.paths.configFile), "fresh-auth"))).toBe(false);
  expect(parkedIn(dest.paths.stateDir).index.entries).toEqual([{ name: "legacy-fresh-auth", label: "fresh-auth", reason: "unknown", files: ["claude/store.json"] }]);
});

test("export refuses a key's folder that is a link, even to a store of that account", async () => {
  const source = await subscriptionHousehold();
  const root = dedicatedAuthRoot(source.paths.configFile);
  const elsewhere = tempDir();
  writeFileSync(join(elsewhere, "auth.json"), CODEX_AUTH);
  rmSync(join(root, "codex"), { recursive: true });
  symlinkSync(elsewhere, join(root, "codex"));
  const file = join(tempDir(), "linked.tar.gz");
  expect(await fails(exportHousehold(source.deps, file))).toBe("Codex subscription codex: a plain dedicated auth.json is required for backup");
  expect(existsSync(file)).toBe(false);
});

test("format 3: the ChatGPT stores are read at `codex-auth/`, no shared skills expected", async () => {
  const { file } = await subscriptionHousehold();
  const three = await withManifest(file, (manifest) => { manifest.format = 3; delete manifest.data; delete manifest.excluded; delete manifest.parked; }, (dir) => {
    renameSync(join(dir, "data", "codex-chatgpt"), join(dir, "codex-auth"));
    rmSync(join(dir, "data"), { recursive: true });
    rmSync(join(dir, "skills"), { recursive: true });
  });
  const dest = blank();
  await importHousehold(dest.deps, three);
  expect(readFileSync(join(dedicatedAuthRoot(dest.paths.configFile), "codex", "auth.json"), "utf8")).toBe(CODEX_AUTH);
  expect(existsSync(join(dest.paths.stateDir, "parked"))).toBe(false);
});

// F5.3a: one backup or restore at a time; no pause sticks; a restore cut off midway.

test("an export holds the lock: another running refuses it before anything; each VM it pauses is recorded while paused; nothing of either is left after", async () => {
  const setup = await household();
  const other = BackupLock.acquire(setup.paths.stateDir, "import", "standalone").lock;
  const refused = join(tempDir(), "refused.tar.gz");
  expect(await fails(exportHousehold(setup.deps, refused))).toStartWith(`a restore is running (pid ${process.pid}, since ${other.state.started}): wait for it to finish (if none runs, this clears at `);
  expect(existsSync(refused)).toBe(false);
  expect(setup.runtime.calls).toEqual([]);
  other.release();
  const seen: unknown[] = [];
  const save = setup.runtime.saveVolume.bind(setup.runtime);
  setup.runtime.saveVolume = async (volume, file) => { seen.push(readFrozen(setup.paths.stateDir)); return save(volume, file); };
  await exportHousehold(setup.deps, join(tempDir(), "ok.tar.gz"));
  expect(seen).toEqual([{ record: { freezer: "cli", pid: process.pid, nonce: expect.any(String), entries: [{ vm: SIBLING, lineage: expect.any(String), since: NOW.toISOString() }] } }]);
  expect(readFrozen(setup.paths.stateDir)).toBeUndefined();
  expect(readBackupLock(setup.paths.stateDir)).toBeUndefined();
});

test("an export cut off between its pause and the resume leaves the VM recorded; the next export resumes it first", async () => {
  const setup = await household();
  setup.runtime.fail.add("save");
  setup.runtime.fail.add("unpause");
  expect(await fails(exportHousehold(setup.deps, join(tempDir(), "cut.tar.gz")))).toBe("cancelled");
  expect(setup.runtime.containers.get(SIBLING)!.state).toBe("paused");
  expect(backupFindings(setup.paths.stateDir)).toEqual([{ ok: false, text: `backup: bot work/sibling (VM ${SIBLING}) was paused for a backup (since ${NOW.toISOString()}) and could not be resumed: msb resume ${SIBLING} (the next start, export or import tries again)` }]);
  // Its lock given up as usual: the next export resumes it before anything else, every time, not only after a takeover.
  expect(readBackupLock(setup.paths.stateDir)).toBeUndefined();
  setup.runtime.fail.clear();
  setup.runtime.calls = [];
  await exportHousehold(setup.deps, join(tempDir(), "next.tar.gz"));
  expect(setup.runtime.calls.slice(0, 2)).toEqual([`unpause ${SIBLING}`, `pause ${SIBLING}`]);
  expect(setup.lines).toContain(`resumed bot work/sibling (VM ${SIBLING}): a backup paused it (since ${NOW.toISOString()}) and stopped before it resumed it`);
  expect(readFrozen(setup.paths.stateDir)).toBeUndefined();
});

test("an import refuses while any VM of this Household is alive, whatever it is, not only the backup's bots", async () => {
  const { file } = await exported();
  const dest = blank();
  dest.runtime.containers.set("household.work.helper", { state: "running", labels: dest.owner });
  dest.runtime.containers.set("household.work.old", { state: "stopped", labels: dest.owner });
  dest.runtime.containers.set("household.work.someone", { state: "running", labels: { "household.owner": "another" } });
  expect(await fails(importHousehold(dest.deps, file, { force: true }))).toBe("the VM household.work.helper is running: stop it first (msb stop household.work.helper)");
  expect(existsSync(dest.paths.configFile)).toBe(false);
  expect(existsSync(dest.paths.stateDir) && readdirSync(dest.paths.stateDir).length > 0).toBe(false);
});

test("a restore cut off midway keeps its lock, failed, with what it moved aside: Household won't start on it; --abandon puts it back", async () => {
  const { file } = await exported();
  const dest = await household();
  const before = readFileSync(dest.paths.configFile, "utf8");
  dest.runtime.containers.get(SIBLING)!.state = "stopped";
  dest.runtime.fail.add("load");
  expect(await fails(importHousehold(dest.deps, file, { force: true }))).toBe(`restoring volume ${HOME} failed`);
  const there = readBackupLock(dest.paths.stateDir);
  const state = there && "state" in there ? there.state : undefined;
  expect(state).toMatchObject({ kind: "import", failed: true, phase: { name: "committing", homes: [{ path: `volume ${HOME}` }] } });
  expect(state?.phase?.name === "committing" ? state.phase.moved.map(({ path }) => path) : []).toContain(dest.paths.configFile);
  await expect(backupAtDaemonStart(dest.paths.stateDir, dest.runtime, () => {})).rejects.toThrow("a restore stopped midway at");
  const lines: string[] = [];
  abandonImport(dest.paths.stateDir, (line) => lines.push(line));
  expect(readFileSync(dest.paths.configFile, "utf8")).toBe(before);
  expect(lines.at(-1)).toBe("abandoned: Household is as it was before the restore");
  await backupAtDaemonStart(dest.paths.stateDir, dest.runtime, () => {});
  // A refusal before any change leaves no lock behind.
  const clean = blank();
  await fails(importHousehold(clean.deps, await altered(file, (dir) => writeFileSync(join(dir, "manifest.json"), '{"format":9}'))));
  expect(readBackupLock(clean.paths.stateDir)).toBeUndefined();
});

// The verification of 725fe15: big parked files, names shown escaped, the export's own check.

test("a parked home tar past 4 GiB goes out with an export and back in, twice (the second time found there already), never read whole", async () => {
  const source = await renamedParked("20261103T221507Z-big1");
  const tar = join(source.paths.stateDir, "parked", "20261103T221507Z-big1", "volumes", "household.work.ghost.home.tar");
  const grown = await runCommand(["truncate", "-s", "4100M", tar]);
  expect(grown.ok).toBe(true);
  // Its index lists the file by name only: it holds as it is.
  const archive = join(tempDir(), "big.tar.gz");
  await exportHousehold(source.deps, archive);
  const dest = blank();
  await importHousehold(dest.deps, archive);
  const restored = join(dest.paths.stateDir, "parked", "20261103T221507Z-big1", "volumes", "household.work.ghost.home.tar");
  expect(statSync(restored).size).toBe(4100 * 1024 ** 2);
  await importHousehold({ ...dest.deps, now: () => new Date(NOW.getTime() + 60_000) }, archive, { force: true });
  expect(dest.lines).toContain(`parked data carried on: ${join(dest.paths.stateDir, "parked", "20261103T221507Z-big1")} (there already, the same)`);
  expect(readdirSync(join(dest.paths.stateDir, "parked"))).toEqual(["20261103T221507Z-big1"]);
}, 600_000);

test("archive names a line shows are escaped: a dotfile's, one in data/, an odd TLS file's", async () => {
  const { file } = await subscriptionHousehold();
  const odd = ".\u001b[2Jx";
  const dest = blank();
  await importHousehold(dest.deps, await altered(file, (dir) => {
    mkdirSync(join(dir, "extra")); writeFileSync(join(dir, "extra", "x"), "x"); writeFileSync(join(dir, "extra", odd), "x");
    writeFileSync(join(dir, "tls", "ca\u001b.pem"), "x");
  }));
  expect(dest.lines).toContain(`skipped: "extra/.\\u001b[2Jx" (a dotfile, not Household's)`);
  expect(dest.lines).toContain(`ignored: "tls/ca\\u001b.pem" (a backup carries only the CA)`);
  expect(dest.lines.join("\n")).not.toContain("\u001b");
  const refused = blank();
  expect(await fails(importHousehold(refused.deps, await altered(file, (dir) => writeFileSync(join(dir, "data", "codex-chatgpt", odd), "x"))))).toBe(`not a Household backup: "data/codex-chatgpt/.\\u001b[2Jx" is not in its manifest`);
});

test("an export refuses to write a backup its own import would refuse: a contributor's label or reason a manifest does not take", async () => {
  const setup = await household();
  for (const [contributor, what] of [
    [{ id: "long-label", folder: "x", data: { kind: "files", label: "L".repeat(65), version: 1, paths: [] }, keys: () => [] }, "label"],
    [{ id: "long-why", folder: "y", data: { kind: "excluded", label: "Why", why: "w".repeat(301) }, keys: () => [] }, "reason for leaving its data out"],
    [{ id: "Upper", folder: "z", data: { kind: "excluded", label: "Upper", why: "w" }, keys: () => [] }, "id"],
  ] as const) {
    const file = join(tempDir(), "refused.tar.gz");
    expect(await fails(exportHousehold({ ...setup.deps, contributors: [contributor as DataContributor] }, file))).toBe(`this Household made a backup its own import would refuse: contributor ${contributor.id} declares a ${what} a backup does not take; nothing was written`);
    expect(existsSync(file)).toBe(false);
  }
});


// The F5.3a review's findings.

test("an import keeps its lock fresh while it works, and stops at its next step once it finds the lock taken over", async () => {
  const { file } = await exported();
  const dest = blank();
  const lockFile = join(dest.paths.stateDir, "backup.lock");
  const beats: number[] = [];
  const restores: (string | undefined)[] = [];
  const load = dest.runtime.loadVolume.bind(dest.runtime);
  dest.runtime.loadVolume = async (volume, tar, restore) => {
    beats.push(JSON.parse(readFileSync(lockFile, "utf8")).heartbeat);
    // Each home's restore is told which restore it is part of (its record's suffix): its stage is named for it.
    restores.push(restore === JSON.parse(readFileSync(lockFile, "utf8")).phase?.suffix ? "this restore" : restore);
    await Bun.sleep(150);
    beats.push(JSON.parse(readFileSync(lockFile, "utf8")).heartbeat);
    return load(volume, tar);
  };
  await importHousehold({ ...dest.deps, heartbeatMs: 20 }, file);
  expect(beats[1]!).toBeGreaterThan(beats[0]!);
  expect(restores.length).toBeGreaterThan(0);
  expect(new Set(restores)).toEqual(new Set(["this restore"]));
  // Taken over while it checks (it slept past the limit): it stops before it changes anything.
  const other = blank();
  const look = other.runtime.container.bind(other.runtime);
  other.runtime.container = async (name) => {
    const there = JSON.parse(readFileSync(join(other.paths.stateDir, "backup.lock"), "utf8"));
    writeFileSync(join(other.paths.stateDir, "backup.lock"), JSON.stringify({ ...there, nonce: "f".repeat(32) }));
    await Bun.sleep(120);
    return look(name);
  };
  expect(await fails(importHousehold({ ...other.deps, heartbeatMs: 20 }, file))).toBe("this backup's or restore's lock was taken over (it was stopped too long): it stopped here; run it again");
  expect(existsSync(other.paths.configFile)).toBe(false);
});

/** A Household whose restore of `file` was cut off midway (its home's restore failed), its lock left failed. */
async function cutOff(file: string) {
  const dest = await household();
  // Its own config, not the backup's: what an abandon must put back.
  writeFileSync(dest.paths.configFile, `${readFileSync(dest.paths.configFile, "utf8")}# this Household's own\n`);
  const before = readFileSync(dest.paths.configFile, "utf8");
  dest.runtime.containers.get(SIBLING)!.state = "stopped";
  dest.runtime.fail.add("load");
  await fails(importHousehold(dest.deps, file, { force: true }));
  dest.runtime.fail.clear();
  return { ...dest, before };
}

test("running the import again after a restore was cut off, refused before it commits, keeps the record of the cut-off one", async () => {
  const { file } = await exported();
  const dest = await cutOff(file);
  // Run again without --force: refused (finishing it is the owner's explicit say), and the record of the first stays.
  expect(await fails(importHousehold({ ...dest.deps, now: () => new Date(NOW.getTime() + 60_000) }, file))).toStartWith("a restore stopped midway at ");
  const there = readBackupLock(dest.paths.stateDir);
  expect(there && "state" in there ? there.state.phase?.name : undefined).toBe("committing");
  await expect(backupAtDaemonStart(dest.paths.stateDir, dest.runtime, () => {})).rejects.toThrow("a restore stopped midway at");
  // And run again with --force, cut off once more: an abandon still goes back to the first originals.
  dest.runtime.fail.add("load");
  await fails(importHousehold({ ...dest.deps, now: () => new Date(NOW.getTime() + 120_000) }, file, { force: true }));
  abandonImport(dest.paths.stateDir, () => {});
  expect(readFileSync(dest.paths.configFile, "utf8")).toBe(dest.before);
});

test("over a restore cut off midway, an import of another backup (writing other things) is refused, nothing changed, until the cut-off one is abandoned", async () => {
  const { file } = await exported();
  const dest = await cutOff(file);
  // Another backup: without the CA, so it would not write the TLS dir the cut-off one did.
  const other = await altered(file, (dir) => { rmSync(join(dir, "tls", "ca.crt")); rmSync(join(dir, "tls", "ca.key")); });
  const phaseOf = () => { const there = readBackupLock(dest.paths.stateDir); return there && "state" in there ? there.state.phase : undefined; };
  const before = phaseOf();
  const config = readFileSync(dest.paths.configFile, "utf8");
  expect(await fails(importHousehold({ ...dest.deps, now: () => new Date(NOW.getTime() + 60_000) }, other, { force: true }))).toBe(`a restore stopped midway at ${(before as { at: string }).at} of another backup than this one: nothing was changed. Finish that restore with its own backup (\`house import --force <its file>\`), or abandon it first with \`house import --abandon\` (\`house import --abandon --yes\` if it says something it moved aside is missing), then import this one`);
  expect(phaseOf()).toEqual(before);
  expect(readFileSync(dest.paths.configFile, "utf8")).toBe(config);
  // Abandoned, the other backup imports.
  abandonImport(dest.paths.stateDir, () => {});
  await importHousehold({ ...dest.deps, now: () => new Date(NOW.getTime() + 120_000) }, other, { force: true });
});

test("over a restore cut off midway, only the very backup it was installing finishes it: one of the same shape is refused; so is a retry once its abandon began, or when which backup it was is not recorded", async () => {
  const { file } = await exported();
  const dest = await cutOff(file);
  const phaseOf = () => { const there = readBackupLock(dest.paths.stateDir); return there && "state" in there ? there.state.phase : undefined; };
  const before = phaseOf()!;
  // Another backup writing and replacing the very same paths (its config differs): refused, nothing changed.
  const same = await altered(file, (dir) => writeFileSync(join(dir, "household.yaml"), `${readFileSync(join(dir, "household.yaml"), "utf8")}# another\n`));
  expect(await fails(importHousehold({ ...dest.deps, now: () => new Date(NOW.getTime() + 60_000) }, same, { force: true }))).toStartWith(`a restore stopped midway at ${(before as { at: string }).at} of another backup than this one: nothing was changed.`);
  expect(phaseOf()).toEqual(before);
  // Which backup it was not recorded (a Household before this one ran it): refused.
  const identity = join(dest.paths.stateDir, "backup-import.json");
  const kept = readFileSync(identity, "utf8");
  rmSync(identity);
  expect(await fails(importHousehold({ ...dest.deps, now: () => new Date(NOW.getTime() + 60_000) }, file, { force: true }))).toStartWith(`a restore stopped midway at ${(before as { at: string }).at}, and which backup it was installing is not recorded`);
  writeFileSync(identity, kept);
  // An abandon begun (blocked on a missing original): the very same backup is refused, with the way to finish the abandon.
  const moved = (before as { moved: { aside: string }[] }).moved.find((each) => each.aside.includes("household.yaml"))!;
  rmSync(moved.aside);
  expect(() => abandonImport(dest.paths.stateDir, () => {})).toThrow("so Household stays stopped");
  expect(await fails(importHousehold({ ...dest.deps, now: () => new Date(NOW.getTime() + 120_000) }, file, { force: true }))).toStartWith("an abandon of the restore stopped midway at");
  abandonImport(dest.paths.stateDir, () => {}, { yes: true });
  expect(existsSync(identity)).toBe(false);
});

test("a retry never takes what the cut-off restore wrote but never recorded (a partial database) for an original: an abandon leaves nothing of it in place", async () => {
  const { file } = await exported();
  const dest = blank();
  dest.runtime.fail.add("load");
  await fails(importHousehold(dest.deps, file)); // into a Household with nothing yet, cut off at the homes
  // As if cut off midway through copying the database: not recorded written, ten bytes of it there.
  const lock = join(dest.paths.stateDir, "backup.lock");
  const record = JSON.parse(readFileSync(lock, "utf8"));
  record.phase.written = record.phase.written.map((each: { path: string; done?: true }) => (each.path === dest.paths.database ? { path: each.path } : each));
  writeFileSync(lock, JSON.stringify(record));
  writeFileSync(dest.paths.database, "0123456789");
  await fails(importHousehold({ ...dest.deps, now: () => new Date(NOW.getTime() + 60_000) }, file, { force: true }));
  abandonImport(dest.paths.stateDir, () => {});
  // There was neither before the restore: there is neither after its abandon.
  expect(existsSync(dest.paths.database)).toBe(false);
  expect(existsSync(dest.paths.configFile)).toBe(false);
});

test("a restore run again over one cut off right after a move it never recorded keeps that original: an abandon puts it back", async () => {
  const { file } = await exported();
  const dest = await cutOff(file);
  // As if the first restore was cut off right after it moved the config aside, before it recorded that (or wrote the
  // backup's config): its record says the move was not done, and nothing is at the config's name.
  const lock = join(dest.paths.stateDir, "backup.lock");
  const record = JSON.parse(readFileSync(lock, "utf8"));
  const config = dest.paths.configFile;
  record.phase.moved = record.phase.moved.map((each: { path: string; aside: string; done?: true }) => (each.path === config ? { path: each.path, aside: each.aside } : each));
  record.phase.written = record.phase.written.map((each: { path: string; done?: true }) => (each.path === config ? { path: each.path } : each));
  writeFileSync(lock, JSON.stringify(record));
  rmSync(config);
  // Run again, cut off once more: the original stays in the record, and the abandon puts it back.
  dest.runtime.fail.add("load");
  await fails(importHousehold({ ...dest.deps, now: () => new Date(NOW.getTime() + 60_000) }, file, { force: true }));
  abandonImport(dest.paths.stateDir, () => {});
  expect(readFileSync(config, "utf8")).toBe(dest.before);
});

test("a committing lock is never given up but on success: not when saying it failed fails too", async () => {
  const { file } = await exported();
  const dest = await household();
  dest.runtime.containers.get(SIBLING)!.state = "stopped";
  dest.runtime.fail.add("load");
  const held = takeBackupLock(dest.paths.stateDir, "import");
  held.lock.fail = () => {}; // its write failed (a full disk, say): `failed` never recorded
  await fails(importHousehold({ ...dest.deps, lock: held }, file, { force: true }));
  releaseHeld(held, dest.paths.stateDir); // as the CLI does after a failure
  const there = readBackupLock(dest.paths.stateDir);
  expect(there && "state" in there ? there.state.phase?.name : undefined).toBe("committing");
});

test("an import's VM check reads the VMs by their own lifecycle: one running whose main job is over still refuses", async () => {
  const { file } = await exported();
  const fresh = blank();
  const raw = { name: "household.work.helper", state: "running", labels: fresh.owner };
  const runtime = backupRuntime(fresh.paths, {
    pets: { machine: fresh.runtime.container.bind(fresh.runtime), listMachines: async () => [raw], pause: fresh.runtime.pause.bind(fresh.runtime), unpause: fresh.runtime.unpause.bind(fresh.runtime), cancel() {} },
    homes: { volumeHasFiles: fresh.runtime.volumeHasFiles.bind(fresh.runtime), saveVolume: fresh.runtime.saveVolume.bind(fresh.runtime), loadVolume: fresh.runtime.loadVolume.bind(fresh.runtime), cancel() {} },
  });
  expect(await fails(importHousehold({ ...fresh.deps, runtime }, file))).toBe("the VM household.work.helper is running: stop it first (msb stop household.work.helper)");
});

test("what a restore would park is refused, before any change, when its record would be larger than Household reads one", () => {
  const files = Array.from({ length: 20_000 }, (_, at) => [...Array(15).fill("d".repeat(128)), `f${at}`].join("/"));
  expect(() => planParked({ created: "c", household: "h" }, "p", [{ entry: { name: "unknown-x", label: "x", reason: "unknown", files }, from: { dir: "/nowhere" } }])).toThrow("or more names than its record holds); nothing was restored");
});

test("a restore never sets aside over an earlier one of the same second: it takes a suffix of its own", async () => {
  const { file } = await exported();
  const dest = await household();
  dest.runtime.containers.get(SIBLING)!.state = "stopped";
  const mine = readFileSync(dest.paths.configFile, "utf8");
  writeFileSync(`${dest.paths.configFile}${BAK}`, "an earlier restore's aside");
  await importHousehold(dest.deps, file, { force: true });
  expect(readFileSync(`${dest.paths.configFile}${BAK}`, "utf8")).toBe("an earlier restore's aside");
  expect(readFileSync(`${dest.paths.configFile}${BAK}-2`, "utf8")).toBe(mine);
});


// F5.4: every home Household keeps goes into a backup and back, named by the restored database.

/** House work with an open sideworker sw-one (starting, its home with a session), a closed one's kept home sw-old, and a dormant bot's home. */
async function withRecordedHomes() {
  const setup = await household();
  const store = new SqliteStore(setup.paths.database);
  const own = (name: string, role: "bot" | "sideworker", parent?: string) => store.incarnations.claim("work", name, store.incarnations.ensure("work", name, role, parent)!.id);
  const sibling = store.incarnations.ensure("work", "sibling", "bot")!;
  store.incarnations.claim("work", "sibling", sibling.id);
  own("sw-one", "sideworker", sibling.id);
  own("sw-old", "sideworker", sibling.id);
  own("gone-bot", "bot");
  setWorkers(store.agentRecords, [{ house: "work", name: "sw-one", parent: "sibling", cwd: "/home/agent/projects/x", createdAt: 1, cpus: 1, memoryMiB: 512, starting: { task: "review it" } }]);
  store.close();
  for (const name of ["sw-one", "sw-old", "gone-bot"]) setup.runtime.volumes.set(`household.work.${name}.home`, { "session.jsonl": `${name}'s session` });
  return setup;
}

test("an export carries every home Household keeps: its bots', an open sideworker's (its session), a closed one's kept home, a dormant bot's", async () => {
  const setup = await withRecordedHomes();
  const file = join(tempDir(), "homes.tar.gz");
  await exportHousehold(setup.deps, file);
  const listing = (await runCommand(["tar", "-tzf", file])).stdout;
  for (const name of ["sibling", "sw-one", "sw-old", "gone-bot"]) expect(listing).toContain(`./volumes/household.work.${name}.home.tar`);
  expect(setup.lines).toContain("home of work/sw-one: home household.work.sw-one.home (bot not running)");
  // Restored: each home named by the restored database; the starting worker marked, said in the notes.
  const dest = blank();
  await importHousehold(dest.deps, file);
  for (const name of ["sibling", "sw-one", "sw-old", "gone-bot"]) expect(dest.runtime.volumes.has(`household.work.${name}.home`)).toBe(true);
  expect(dest.runtime.volumes.get("household.work.sw-one.home")).toEqual({ "session.jsonl": "sw-one's session" });
  expect(dest.lines).toContain("sideworker work/sw-one was starting when the backup was made: its task is sent again once Household starts (its bot's place says so)");
  const store = new SqliteStore(dest.paths.database);
  expect(storedWorkers(store.agentRecords)[0]).toMatchObject({ name: "sw-one", starting: { task: "review it", restored: true } });
  store.close();
  expect(existsSync(join(dest.paths.stateDir, "parked"))).toBe(false);
});

test("a restore refuses a database whose homes are not its workspaces' own, or a sideworker of a bot its workspace lacks; homes of a workspace not restored are parked", async () => {
  const setup = await withRecordedHomes();
  const file = join(tempDir(), "homes.tar.gz");
  await exportHousehold(setup.deps, file);
  const refuse = async (change: (db: Database) => void, says: string) => {
    const dest = blank();
    expect(await fails(importHousehold(dest.deps, await altered(file, (dir) => { const db = new Database(join(dir, "household.db")); change(db); db.close(); })))).toStartWith(says);
    expect(existsSync(dest.paths.configFile)).toBe(false);
  };
  await refuse((db) => db.run("UPDATE incarnations SET house = 'other' WHERE name = 'sw-old'"), "not a Household backup: its database records the home of work/sw-old as another workspace's bot's");
  await refuse((db) => db.run("UPDATE agents SET parent = 'nobody', data = json_set(data, '$.parent', 'nobody') WHERE name = 'sw-one'"), "not a Household backup: its database records sideworker work/sw-one working for a bot its workspace does not have");
  await refuse((db) => db.run("UPDATE home_owners SET name = 'a/../b' WHERE name = 'sw-old'"), "not a Household backup: its database records a home under a name Household does not take");
  // The worker's record as the service reads it (its data), not only its row (M1): another workspace's bot's, refused.
  await refuse((db) => db.run("UPDATE agents SET data = json_set(data, '$.house', 'other', '$.parent', 'victim') WHERE name = 'sw-one'"), "not a Household backup: its database records sideworker other/sw-one as two different ones (its row and its record)");
  await refuse((db) => db.run("UPDATE agents SET data = json_set(data, '$.parent', 'nobody') WHERE name = 'sw-one'"), "not a Household backup: its database records sideworker work/sw-one as two different ones (its row and its record)");
  await refuse((db) => db.run("UPDATE agents SET data = 'not json' WHERE name = 'sw-one'"), "not a Household backup: its database records a sideworker it cannot read");
  // A table not as Household makes it: refused before anything is restored (item 1).
  await refuse((db) => { db.run("CREATE TABLE agents2 AS SELECT agent_id, house, name, role, parent, incarnation FROM agents"); db.run("DROP TABLE agents"); db.run("ALTER TABLE agents2 RENAME TO agents"); }, "not a Household backup: its database cannot be read as Household reads its records");
  // A home recorded as another bot's of the same workspace (item 2); names Household does not take (item 3).
  await refuse((db) => db.run("UPDATE home_owners SET incarnation = (SELECT id FROM incarnations WHERE name = 'gone-bot') WHERE name = 'sw-old'"), "not a Household backup: its database records the home of work/sw-old as another bot's");
  await refuse((db) => db.run("UPDATE home_owners SET name = 'Sw-Old' WHERE name = 'sw-old'"), "not a Household backup: its database records a home under a name Household does not take");
  // A home its database records in a workspace the restored config does not have: parked, never restored.
  const dest = blank();
  await importHousehold(dest.deps, await altered(file, (dir) => {
    const db = new Database(join(dir, "household.db"));
    db.run("UPDATE home_owners SET house = 'gone' WHERE name = 'gone-bot'");
    db.run("UPDATE incarnations SET house = 'gone' WHERE name = 'gone-bot'");
    db.close();
    renameSync(join(dir, "volumes", "household.work.gone-bot.home.tar"), join(dir, "volumes", "household.gone.gone-bot.home.tar"));
  }));
  expect(dest.runtime.volumes.has("household.gone.gone-bot.home")).toBe(false);
  expect(parkedIn(dest.paths.stateDir).index.entries).toEqual([{ name: "volumes", label: "bot homes no restored bot has", reason: "unclaimed", files: ["household.gone.gone-bot.home.tar"] }]);
});

test("a restore no longer refuses because the current Household has sideworkers: only a VM alive does", async () => {
  const { file } = await exported();
  const target = await household();
  target.runtime.containers.clear();
  const store = new SqliteStore(target.paths.database);
  setWorkers(store.agentRecords, [{ house: "work", name: "sw-review", parent: "sibling" }]);
  store.close();
  await importHousehold(target.deps, file, { force: true });
  expect(target.lines.at(-1)).toBe(NEXT);
});

test("an export bigger than a restore takes is refused before anything is written", async () => {
  const setup = await household();
  // A home saved past what a restore takes, as a sparse file the (fake) runtime makes in the staging folder: nothing of
  // it is ever read or written. Parked data that big would be copied in first, 201 GiB read (two minutes on a CI runner).
  setup.runtime.saveVolume = async (_volume, into) => { writeFileSync(into, ""); truncateSync(into, 201 * 1024 ** 3); };
  const file = join(tempDir(), "huge.tar.gz");
  // 200 GiB at most, whole; with its tar headers counted; the largest homes named.
  expect(await fails(exportHousehold(setup.deps, file))).toMatch(/^this backup would be 20[12] GiB, more than a restore takes \(200 GiB\); the largest homes: household\.work\.sibling\.home 201 GiB: nothing was written$/);
  expect(existsSync(file)).toBe(false);
});

// F5.5: parked data taken back, or removed, by the owner.

test("parked data: listed with whether it can be restored here; restored where its contributor keeps it (never over a file, unless forced); removed for good", async () => {
  const { file } = await subscriptionHousehold();
  // Restored by a Household without the ChatGPT contributor: its data parked, unknown.
  const dest = blank();
  await importHousehold({ ...dest.deps, contributors: [] }, file);
  const contributors = backupContributors(knownCredentialSources());
  const { entries } = listParked(dest.paths.stateDir, contributors);
  expect(entries).toEqual([expect.objectContaining({ label: "Codex subscription", reason: "unknown", data: { id: "codex-chatgpt", version: 1 }, files: 1, restorable: true })]);
  const id = entries[0]!.id;
  // Without the contributor it cannot be: said why.
  expect(listParked(dest.paths.stateDir, []).entries[0]).toMatchObject({ restorable: false, why: "this Household has nothing that uses it: update Household, or remove it" });
  const keys = (await householdConfig(dest.paths.configFile).load()).keys;
  // A file in the way: refused, unless forced (it is moved aside).
  const auth = join(dedicatedAuthRoot(dest.paths.configFile), "codex", "auth.json");
  mkdirSync(dirname(auth), { recursive: true });
  writeFileSync(auth, "in the way");
  expect(await fails(restoreParked(dest.paths.stateDir, dest.paths.configFile, id, keys, contributors))).toStartWith(`in the way: key codex (${dirname(auth)}); an entry is restored whole or not at all, so nothing was restored. With Household stopped,`);
  expect(await restoreParked(dest.paths.stateDir, dest.paths.configFile, id, keys, contributors, { force: true, now: NOW })).toEqual([dirname(auth)]);
  expect(readFileSync(auth, "utf8")).toBe(CODEX_AUTH);
  expect(readdirSync(dirname(dirname(auth))).sort()).toEqual(["codex", `codex${BAK}`]);
  // Restored: no longer parked (its folder gone with its last entry).
  expect(listParked(dest.paths.stateDir, contributors).entries).toEqual([]);
  // Stray homes: only removed here; removed for good.
  const other = blank();
  await importHousehold(other.deps, await altered(file, (dir) => writeFileSync(join(dir, "volumes", "household.work.ghost.home.tar"), "x")));
  const [stray] = listParked(other.paths.stateDir, contributors).entries;
  expect(stray).toMatchObject({ restorable: false, why: "homes and shared skills of bots and workspaces the restored Household does not have: only removed here (or taken by hand)" });
  expect(await fails(restoreParked(other.paths.stateDir, other.paths.configFile, stray!.id, keys, contributors))).toStartWith("bot homes no restored bot has");
  await removeParked(other.paths.stateDir, stray!.id);
  expect(listParked(other.paths.stateDir, contributors).entries).toEqual([]);
  expect(await fails(removeParked(other.paths.stateDir, "../x"))).toBe("no parked entry ../x: name it <folder>/<entry>, as `house parked` lists it");
});

test("`house parked` with Household stopped: lists, restores (--force too) and removes, through the same functions as the admin's", async () => {
  const { file } = await subscriptionHousehold();
  const dest = blank();
  await importHousehold({ ...dest.deps, contributors: [] }, file);
  const said: string[] = [];
  const log = console.log;
  console.log = (line: string) => { said.push(line); };
  try {
    await runParked(dest.paths, "parked", [], {});
    const id = said[0]!.split("  ")[0]!;
    expect(said[0]).toEndWith(": can be restored");
    await runParked(dest.paths, "parked", ["restore", id], { force: true });
    expect(said).toContain(`restored: ${join(dedicatedAuthRoot(dest.paths.configFile), "codex")}`);
    said.length = 0;
    await runParked(dest.paths, "parked", [], {});
    expect(said).toEqual(["nothing parked"]);
  } finally {
    console.log = log;
  }
  await expect(runParked(dest.paths, "parked", ["restore"], {})).rejects.toThrow("usage: house parked [restore <entry> [--force] | remove <entry> [--yes]]");
});


test("a database from before the agents' records: its sideworkers are checked the same, and one still starting is marked restored (item 4)", async () => {
  const { file } = await exported();
  // A database from before them: no agents' table, its sideworkers under the key.
  const legacy = (workers: object[]) => altered(file, (dir) => {
    const db = new Database(join(dir, "household.db"));
    db.run("DROP TABLE agents");
    db.run("INSERT OR REPLACE INTO state (key, value) VALUES ('sideworkers.v1', ?)", [JSON.stringify(workers.map((worker) => ({ cwd: "/home/agent/x", createdAt: 1, cpus: 1, memoryMiB: 512, ...worker })))]);
    db.close();
  });
  const refused = blank();
  expect(await fails(importHousehold(refused.deps, await legacy([{ house: "work", name: "sw-x", parent: "nobody" }])))).toBe("not a Household backup: its database records sideworker work/sw-x working for a bot its workspace does not have");
  expect(existsSync(refused.paths.configFile)).toBe(false);
  const dest = blank();
  await importHousehold(dest.deps, await legacy([{ house: "work", name: "sw-x", parent: "sibling", starting: { task: "go" } }]));
  expect(dest.lines).toContain("sideworker work/sw-x was starting when the backup was made: its task is sent again once Household starts (its bot's place says so)");
});

test("a standalone export saves each home with the restore's limit (20 GiB)", async () => {
  const setup = await household();
  const limits: (number | undefined)[] = [];
  const save = setup.runtime.saveVolume.bind(setup.runtime);
  setup.runtime.saveVolume = async (volume, into, options) => { limits.push(options?.maxBytes); return save(volume, into); };
  await exportHousehold(setup.deps, join(tempDir(), "limits.tar.gz"));
  expect(limits).toEqual([20 * 1024 ** 3]);
});

test("`house parked` with Household stopped holds the backup lock: refused while a restore runs; a start is refused while it runs", async () => {
  const { file } = await subscriptionHousehold();
  const dest = blank();
  await importHousehold({ ...dest.deps, contributors: [] }, file);
  const [entry] = listParked(dest.paths.stateDir, backupContributors(knownCredentialSources())).entries;
  const restoring = BackupLock.acquire(dest.paths.stateDir, "import", "standalone").lock;
  await expect(runParked(dest.paths, "parked", ["restore", entry!.id], {})).rejects.toThrow("a restore is running");
  await expect(runParked(dest.paths, "parked", ["remove", entry!.id], { yes: true })).rejects.toThrow("a restore is running");
  restoring.release();
  const changing = BackupLock.acquire(dest.paths.stateDir, "parked", "standalone").lock;
  await expect(backupAtDaemonStart(dest.paths.stateDir, dest.runtime, () => {})).rejects.toThrow("a change of parked data is running");
  changing.release();
  // Removal asks first: no terminal, no answer, nothing removed; `--yes` removes.
  await expect(runParked(dest.paths, "parked", ["remove", entry!.id], {}, async () => false)).rejects.toThrow("not removed (add --yes to remove without being asked)");
  expect(listParked(dest.paths.stateDir, []).entries).toHaveLength(1);
  const log = console.log;
  console.log = () => {};
  try { await runParked(dest.paths, "parked", ["remove", entry!.id], { yes: true }); } finally { console.log = log; }
  expect(listParked(dest.paths.stateDir, []).entries).toEqual([]);
  expect(readBackupLock(dest.paths.stateDir)).toBeUndefined();
});

test("the locks' order for `house parked`: a daemon's lock means through it (one still starting refuses), another command's refuses; with Household stopped both are held, then given up", async () => {
  const { file } = await subscriptionHousehold();
  const dest = blank();
  await importHousehold({ ...dest.deps, contributors: [] }, file);
  const stateDir = dest.paths.stateDir;
  const [entry] = listParked(stateDir, backupContributors(knownCredentialSources())).entries;
  // A daemon starting: its lock held, its socket not answering yet. Never run beside it; no backup lock taken.
  const daemon = await holdInstanceLock(stateDir);
  await expect(runParked(dest.paths, "parked", ["restore", entry!.id], {})).rejects.toThrow("Household is starting and does not answer yet: run this again once it is up");
  await expect(runParked(dest.paths, "parked", ["restore", entry!.id], { force: true })).rejects.toThrow("replacing what is in the way needs Household stopped");
  expect(readBackupLock(stateDir)).toBeUndefined();
  daemon.release();
  // Another command holding the daemon's lock: refused by it, saying which, before the backup lock.
  const importing = await holdInstanceLock(stateDir, { holder: "import" });
  await expect(runParked(dest.paths, "parked", ["remove", entry!.id], { yes: true })).rejects.toThrow(`\`house import\` is running (pid ${process.pid}): wait for it to finish`);
  expect(readBackupLock(stateDir)).toBeUndefined();
  importing.release();
  const log = console.log;
  console.log = () => {};
  try { await runParked(dest.paths, "parked", ["remove", entry!.id], { yes: true }); } finally { console.log = log; }
  expect(existsSync(instanceLockFile(stateDir))).toBe(false);
  expect(readBackupLock(stateDir)).toBeUndefined();
});

test("the locks' order for an export: against a daemon still starting (its lock held, no answer yet) refused, never run beside it; with Household stopped it holds the daemon's lock, so no start comes meanwhile", async () => {
  const { runDaemon } = await import("../../src/app/daemon");
  const source = await household();
  const { paths } = source;
  const stateDir = paths.stateDir;
  const export_ = (into: string) => withBackupLocks(stateDir, "export", (lock) => exportHousehold({ ...source.deps, lock }, into), { throughDaemon: true });
  const daemon = await holdInstanceLock(stateDir);
  expect(await fails(export_(join(tempDir(), "a.tar.gz")))).toBe("Household is starting and does not answer yet: run `house export` again once it is up");
  expect(readBackupLock(stateDir)).toBeUndefined();
  expect(JSON.parse(readFileSync(instanceLockFile(stateDir), "utf8"))).toMatchObject({ pid: process.pid, holder: "daemon" });
  daemon.release();
  // Stopped: both held, standalone; a start meanwhile refused at the daemon's lock, before it writes anything.
  const built = () => { throw new Error("the runtime was built"); };
  let start: string | undefined;
  const into = join(tempDir(), "b.tar.gz");
  await withBackupLocks(stateDir, "export", async (lock) => {
    expect(lock.lock.state.mode).toBe("standalone");
    start = await runDaemon(paths, built).then(() => "started", (error: Error) => error.message);
    return exportHousehold({ ...source.deps, lock }, into);
  }, { throughDaemon: true });
  expect(start).toStartWith(`\`house export\` is running (pid ${process.pid}): wait for it to finish`);
  expect(existsSync(into)).toBe(true);
  expect(existsSync(instanceLockFile(stateDir))).toBe(false);
  expect(readBackupLock(stateDir)).toBeUndefined();
});

test("a restore of parked data that fails midway undoes what it did: nothing half restored, the entry still parked", async () => {
  const two: DataContributor = {
    id: "two-places", folder: "two-auth",
    data: { kind: "files", label: "Two", version: 1, paths: ["{key}/a.json", "more/c.json", "shared/b.json"] },
    keys: (keys) => keys.filter((key) => key.name === "claude").map((key) => ({ name: key.name, account: "x" })),
  };
  const source = await household();
  const folder = join(dirname(source.paths.configFile), "two-auth");
  mkdirSync(join(folder, "claude"), { recursive: true });
  mkdirSync(join(folder, "shared"));
  mkdirSync(join(folder, "more"));
  writeFileSync(join(folder, "claude", "a.json"), "A");
  writeFileSync(join(folder, "more", "c.json"), "C");
  writeFileSync(join(folder, "shared", "b.json"), "B");
  const file = join(tempDir(), "two.tar.gz");
  await exportHousehold({ ...source.deps, contributors: [two] }, file);
  const dest = blank();
  await importHousehold({ ...dest.deps, contributors: [] }, file);
  const [entry] = listParked(dest.paths.stateDir, [two]).entries;
  const there = join(dirname(dest.paths.configFile), "two-auth");
  mkdirSync(join(there, "shared"), { recursive: true });
  chmodSync(join(there, "shared"), 0o500); // the second file cannot be written
  try {
    const keys = (await householdConfig(dest.paths.configFile).load()).keys;
    await expect(restoreParked(dest.paths.stateDir, dest.paths.configFile, entry!.id, keys, [two])).rejects.toThrow();
  } finally {
    chmodSync(join(there, "shared"), 0o700);
  }
  // Only what it made is gone: its files and its folders (`more` too, no target of its own); `shared` was there.
  expect(readdirSync(there)).toEqual(["shared"]);
  expect(listParked(dest.paths.stateDir, [two]).entries).toHaveLength(1);
});

test("a restore that parks takes the parked store's lock before it changes anything: while another holds it, nothing is committed", async () => {
  const { file } = await subscriptionHousehold();
  const dest = blank();
  mkdirSync(dest.paths.stateDir, { recursive: true });
  const other = await holdFileLock(parkedLock(dest.paths.stateDir));
  const importing = importHousehold({ ...dest.deps, contributors: [] }, file);
  await Bun.sleep(1500);
  // Waiting for the lock, with every check done: no config written, nothing moved, nothing parked yet.
  expect(existsSync(dest.paths.configFile)).toBe(false);
  expect(existsSync(join(dest.paths.stateDir, "parked"))).toBe(false);
  other.release();
  await importing;
  expect(existsSync(dest.paths.configFile)).toBe(true);
  expect(listParked(dest.paths.stateDir, []).entries.length).toBeGreaterThan(0);
});

test("a crash between linking the parked index in place and removing its temporary file leaves nothing in an export's way", async () => {
  const source = await household();
  const crash = Bun.spawn(["bun", join(import.meta.dir, "parked-index-crash.ts"), source.paths.stateDir, tempDir()], { stdout: "pipe", stderr: "pipe" });
  expect(await crash.exited).toBe(9);
  // Cut off before the restore folder was published (M7): only its hidden box, marked, is there.
  const root = join(source.paths.stateDir, "parked");
  expect(readdirSync(root)).toEqual([expect.stringMatching(/^\.20261223-1200-abcd\.[0-9a-f]{8}\.parking$/)]);
  const file = join(tempDir(), "after-crash.tar.gz");
  await exportHousehold(source.deps, file);
  const listing = (await runCommand(["tar", "-tzf", file])).stdout;
  expect(listing).not.toContain("parked/");
  expect(source.lines.filter((line) => line.includes("dotfile"))).toEqual([]);
  // Swept by the export, under the parked store's lock.
  expect(readdirSync(root)).toEqual([]);
});

test("the approvals' blob file is no backup's: an export leaves it out, a restore neither parks nor touches it", async () => {
  const source = await household();
  writeFileSync(approvalBlobsFile(source.paths.stateDir), "blobs");
  const file = join(tempDir(), "blobs.tar.gz");
  await exportHousehold(source.deps, file);
  expect((await runCommand(["tar", "-tzf", file])).stdout).not.toContain("approval-blobs");
  const dest = await household();
  dest.runtime.containers.get(SIBLING)!.state = "stopped";
  writeFileSync(approvalBlobsFile(dest.paths.stateDir), "the destination's");
  await importHousehold(dest.deps, file, { force: true });
  expect(readFileSync(approvalBlobsFile(dest.paths.stateDir), "utf8")).toBe("the destination's");
  expect(existsSync(join(dest.paths.stateDir, "parked"))).toBe(false);
});

// The verification of e643280.

test("a backup with open sideworkers, spawned as a bot spawns them, is restored: every place a spawn records resolves as the service resolves it", async () => {
  const f = await householdFixture();
  // Its exec answers what the spawn asks: each path as itself (realpath), and READY for readiness.
  f.runtime.output = () => {
    const last = f.runtime.execs.at(-1) ?? "";
    return last.includes(" realpath ") ? last.slice(last.lastIndexOf(" ") + 1) : "READY";
  };
  const daemon = await f.start();
  const spawned: Record<string, string> = {};
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    const spawn = async (name: string, extra: { place?: string; placement?: "same" | "thread" } = {}) => {
      const answer = await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "sideworker_spawn", arguments: { name, cwd: "/home/agent/projects/one", task: "Count", cpus: 1, memoryMiB: 512, worktree: false, ...extra } } });
      const record = JSON.parse(answer.result.content[0].text) as { place: string };
      spawned[name] = record.place;
    };
    await spawn("sw-default"); // its own thread, from the bot's home place
    await spawn("sw-same", { placement: "same" }); // the bot's place itself
    await spawn("sw-inbox", { place: "inbox@c1", placement: "same" }); // the chat's inbox
    await spawn("sw-inbox-thread", { place: "inbox@c1" }); // its own thread, from the inbox
    await spawn("sw-web", { place: "pet:sibling@c2" }); // the web chat (built in): always its own place
  } finally {
    await daemon.stop();
  }
  expect(spawned).toEqual({ "sw-default": "pet:sw-default@c1", "sw-same": "pet:sibling@c1", "sw-inbox": "inbox@c1", "sw-inbox-thread": "pet:sw-inbox-thread@c1", "sw-web": "pet:sw-web@c2" });
  // The fixture's VMs are labelled for its test instance: as this state dir's own, which an export copies.
  for (const info of f.runtime.containers.values()) info.labels = { ...info.labels, "household.owner": instanceId(f.paths.stateDir) };
  const file = join(tempDir(), "with-sideworkers.tar.gz");
  await exportHousehold({ paths: f.paths, runtime: f.runtime, log: () => {}, now: () => NOW }, file);
  const dest = blank();
  await importHousehold(dest.deps, file);
  // Restored as they were, each place's channel one of its workspace's, as the service resolves it.
  const store = new SqliteStore(dest.paths.database);
  try {
    const restored = Object.fromEntries(store.agentRecords.list().filter((row) => row.role === "sideworker" && row.name !== FIXTURE.worker).map((row) => [row.name, (JSON.parse(row.data) as { place: string }).place]));
    expect(restored).toEqual(spawned);
    const channels = withBuiltinChannels((await householdConfig(dest.paths.configFile).load()).houses[0]!).channels.map((channel) => channelKey(channel));
    const keys = Object.values(restored).map((place) => store.channelKeyOf(FIXTURE.house, parsePlaceKey(place)!.channel));
    expect(keys.every((key) => key !== undefined && channels.includes(key))).toBe(true);
    expect(keys.filter((key) => key === FIXTURE_CHANNEL)).toHaveLength(4);
  } finally {
    store.close();
  }
}, 30_000);

test("a restored sideworker's record is checked whole: as its start reads it, its places, channel and key its workspace's", async () => {
  const setup = await withRecordedHomes();
  // A key only another workspace may use.
  const config = new ConfigStore(setup.paths.configFile, withBundledKinds, []);
  await config.createHouse("elsewhere");
  await config.addKey("limited", { provider: "anthropic", value: "sk-ant-oat01-limited", houses: ["elsewhere"] });
  const file = join(tempDir(), "homes.tar.gz");
  await exportHousehold(setup.deps, file);
  const refuse = async (sql: string, says: string) => {
    const dest = blank();
    expect(await fails(importHousehold(dest.deps, await altered(file, (dir) => { const db = new Database(join(dir, "household.db")); db.run(sql); db.close(); })))).toBe(`not a Household backup: its database ${says}`);
    expect(existsSync(dest.paths.configFile)).toBe(false);
  };
  await refuse("UPDATE agents SET data = json_remove(data, '$.cwd') WHERE name = 'sw-one'", "records a sideworker it cannot read");
  await refuse("UPDATE agents SET data = json_remove(data, '$.cpus') WHERE name = 'sw-one'", "records a sideworker it cannot read");
  await refuse("UPDATE agents SET data = json_set(data, '$.cwd', '') WHERE name = 'sw-one'", "records a sideworker it cannot read");
  await refuse("UPDATE agents SET data = json_set(data, '$.launch', json('{\"agent\":\"claude-code-tmux\",\"key\":\"limited\",\"model\":\"opus\"}')) WHERE name = 'sw-one'", "records sideworker work/sw-one running on a key its workspace may not use");
  await refuse("UPDATE agents SET data = json_set(data, '$.starting', json('{}')) WHERE name = 'sw-one'", "records a sideworker it cannot read");
  await refuse("UPDATE agents SET data = json_set(data, '$.place', 'slack:T1/C1#sw-one') WHERE name = 'sw-one'", "records sideworker work/sw-one in a place of a channel its workspace does not have");
  // A place by Household's public id (as spawns record it): one this database never minted, and one it minted for a
  // channel the workspace does not have.
  await refuse("UPDATE agents SET data = json_set(data, '$.place', 'pet:sw-one@c99') WHERE name = 'sw-one'", "records sideworker work/sw-one in a place of a channel its workspace does not have");
  await refuse("INSERT INTO chat_ids (house, kind, seq, value) VALUES ('work', 'channel', 98, 'telegram-private:999'); UPDATE agents SET data = json_set(data, '$.place', 'pet:sw-one@c98') WHERE name = 'sw-one'", "records sideworker work/sw-one in a place of a channel its workspace does not have");
  // A place of another bot's of its workspace (its own thread or its bot's, as a spawn records them; its origin its bot's).
  await refuse(`UPDATE agents SET data = json_set(data, '$.place', 'pet:stool@${FIXTURE_CHANNEL}') WHERE name = 'sw-one'`, "records sideworker work/sw-one in another's place");
  await refuse(`UPDATE agents SET data = json_set(data, '$.originPlace', 'pet:sw-old@${FIXTURE_CHANNEL}') WHERE name = 'sw-one'`, "records sideworker work/sw-one in another's place");
  // An id another workspace minted, even for this workspace's own chat: ids are each workspace's own.
  await refuse(`INSERT INTO chat_ids (house, kind, seq, value) VALUES ('elsewhere', 'channel', 97, '${FIXTURE_CHANNEL}'); UPDATE agents SET data = json_set(data, '$.place', 'pet:sw-one@c97') WHERE name = 'sw-one'`, "records sideworker work/sw-one in a place of a channel its workspace does not have");
  await refuse("UPDATE agents SET data = json_set(data, '$.channel', 'slack:T1/C1') WHERE name = 'sw-one'", "records sideworker work/sw-one on a channel its workspace does not have");
  await refuse("UPDATE agents SET data = json_set(data, '$.launch', json('{\"agent\":\"claude-code-tmux\",\"key\":\"nobodys\",\"model\":\"opus\"}')) WHERE name = 'sw-one'", "records sideworker work/sw-one running on a key its workspace may not use");
  // Its incarnation another workspace's; its name one no bot may have.
  await refuse("INSERT INTO incarnations (id, house, name, role, created, history_floor) VALUES ('inc-other', 'other', 'sw-one', 'sideworker', 't', 0); UPDATE agents SET incarnation = 'inc-other' WHERE name = 'sw-one'", "records sideworker work/sw-one as another workspace's");
  await refuse("UPDATE agents SET name = 'SW-One', data = json_set(data, '$.name', 'SW-One') WHERE name = 'sw-one'", "records a sideworker under a name Household does not take");
});

test("with the agents' records there, an old key of sideworkers is no record of anything: no note of a task sent again", async () => {
  const setup = await withRecordedHomes();
  const file = join(tempDir(), "homes.tar.gz");
  await exportHousehold(setup.deps, file);
  const dest = blank();
  await importHousehold(dest.deps, await altered(file, (dir) => {
    const db = new Database(join(dir, "household.db"));
    db.run("INSERT OR REPLACE INTO state (key, value) VALUES ('sideworkers.v1', ?)", [JSON.stringify([{ house: "work", name: "sw-ghost", parent: "sibling", starting: { task: "old" } }])]);
    db.close();
  }));
  expect(dest.lines.filter((line) => line.includes("was starting when the backup was made"))).toEqual(["sideworker work/sw-one was starting when the backup was made: its task is sent again once Household starts (its bot's place says so)"]);
});

test("a restore checks there is room: to unpack the backup, then for the homes where they go; nothing restored without", async () => {
  const { file } = await exported();
  const tight = blank();
  expect(await fails(importHousehold({ ...tight.deps, freeBytes: () => 0 }, file))).toStartWith("not enough free space to unpack this backup:");
  expect(existsSync(tight.paths.configFile)).toBe(false);
  const homes = blank();
  // Where it unpacks: its working copy, in the state dir (backup-staging/import-*).
  const unpacking = (path: string) => path.includes("/backup-staging/import-");
  expect(await fails(importHousehold({ ...homes.deps, freeBytes: (path) => (unpacking(path) ? 1e15 : 0) }, file))).toStartWith("not enough free space to restore the bots' homes and parked data:");
  expect(existsSync(homes.paths.configFile)).toBe(false);
  // What it parks counts too: room for the homes (and the margin), not for a big file of no use here, parked.
  const parking = await altered(file, (dir) => writeFileSync(join(dir, "from-a-later-version.bin"), Buffer.alloc(4 * 1024 ** 2, 1)));
  const parked = blank();
  expect(await fails(importHousehold({ ...parked.deps, freeBytes: (path) => (unpacking(path) ? 1e15 : 1024 ** 3 + 2 * 1024 ** 2) }, parking))).toStartWith("not enough free space to restore the bots' homes and parked data:");
  expect(existsSync(parked.paths.configFile)).toBe(false);
  // The same backup without it fits.
  const fits = blank();
  await importHousehold({ ...fits.deps, freeBytes: (path) => (unpacking(path) ? 1e15 : 1024 ** 3 + 2 * 1024 ** 2) }, file);
  expect(existsSync(fits.paths.configFile)).toBe(true);
});

test("what a backup is counted as: each entry's tar header, each file rounded up to a block", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "one"), "x");
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "two"), "y".repeat(513));
  expect(sizeOf(dir)).toBe(512 + 512 + 512 + 512 + 1024);
});

test("export: no change waiting for approval leaves with it: in the archive's database one waiting or being prepared is cancelled, one under way unknown, none keeps its basis; ended ones are kept as they were; the household's own records are untouched", async () => {
  const setup = await household();
  const store = new SqliteStore(setup.deps.paths.database);
  const now = Date.now();
  const record = (id: string, state: "preparing" | "pending" | "executing" | "done") => ({
    id, provider: "connector:google", operation: "gmail.drafts.send", operationVersion: 1, house: "work", agent: "sibling", incarnation: "life-1", connection: "c1",
    accountId: "subject-1", account: "me@example.org", policy: "approval" as const, durable: true, keyNamespace: "writes" as const, idempotencyKey: `key-${id}`, requestHash: "h",
    params: { text: `params-of-${id}` }, basis: `{"v":1,"marker":"basis-of-${id}","pad":"${"x".repeat(6000)}","tail":"end-of-${id}","blobs":[{"type":"text/plain","size":1,"sha256":"x"}]}`, fingerprint: "fp", state, cards: [], run: store.approvals.run,
    createdAt: now, updatedAt: now, expiresAt: now + 600_000, data: { preview: { kind: "message", what: "an email", to: "ann", text: `preview-of-${id}`, shown: [] }, label: "Gmail" },
  });
  for (const [id, state] of [["a-preparing", "preparing"], ["a-pending", "pending"], ["a-executing", "executing"], ["a-done", "done"]] as const) store.approvals.insert(record(id, state));
  store.close();
  const file = join(tempDir(), "backup.tar.gz");
  await exportHousehold(setup.deps, file);
  const dir = tempDir();
  await unpackFile(file, dir, 1e9);
  const db = new Database(join(dir, "household.db"), { readonly: true });
  const rows = db.query<{ id: string; state: string; basis: string | null; detail: string | null; params: string; data: string }, []>("SELECT id, state, basis, detail, params, data FROM approvals ORDER BY id").all();
  db.close();
  // Nor what it would send in any other column: its parameters and its preview are gone too.
  expect(rows.map(({ id, params, data }) => [id, params, data])).toEqual([
    ["a-done", JSON.stringify({ text: "params-of-a-done" }), expect.stringContaining("preview-of-a-done")],
    ["a-executing", "null", "{}"], ["a-pending", "null", "{}"], ["a-preparing", "null", "{}"],
  ]);
  expect(rows.map(({ id, state, basis }) => [id, state, basis === null])).toEqual([["a-done", "done", false], ["a-executing", "unknown", true], ["a-pending", "cancelled", true], ["a-preparing", "cancelled", true]]);
  expect(rows.find(({ id }) => id === "a-pending")!.detail).toContain("Exported while it waited");
  // Nothing of a scrubbed basis is left in the copy's bytes (free pages included); an ended one keeps its own.
  const bytes = readFileSync(join(dir, "household.db")).toString("latin1");
  expect(bytes).toContain("basis-of-a-done");
  for (const id of ["a-preparing", "a-pending", "a-executing"]) for (const piece of [`basis-of-${id}`, `end-of-${id}`, `params-of-${id}`, `preview-of-${id}`]) expect(bytes).not.toContain(piece);
  // Blobs are never in an export: their store is not in the archive.
  expect(readdirSync(dir)).not.toContain("approval-blobs.db");
  // The household it was exported from keeps its own as they are.
  const own = new SqliteStore(setup.deps.paths.database);
  expect(own.approvals.get("a-pending")!.state).toBe("pending");
  own.close();
});

test("import: what an archive left waiting for approval is never decided after it: the run lineage goes, so the next start cancels it, even restoring this install's own backup", async () => {
  const { file } = await exported();
  const target = await household();
  // This install's lineage, as its daemon wrote it; and an archive (not an export: unscrubbed) with a change waiting on it.
  const lineage = runLineageFile(approvalRunFile(target.paths.stateDir));
  lineage.write("run-00000000-0000-4000-8000-000000000001");
  const archive = await altered(file, (dir) => {
    const store = new SqliteStore(join(dir, "household.db"));
    const now = Date.now(), basis = '{"v":1}';
    store.approvals.insert({
      id: "a-waiting", provider: "connector:google", operation: "calendar.events.insert", operationVersion: 1, house: "work", agent: "sibling", incarnation: "life-1",
      accountId: "s", account: "me@example.org", policy: "approval", durable: true, keyNamespace: "writes", idempotencyKey: "k", requestHash: "h", params: {},
      basis, fingerprint: "f", state: "pending", cards: [], run: "run-00000000-0000-4000-8000-000000000001", createdAt: now, updatedAt: now, expiresAt: now + 600_000, data: {},
    });
    store.close();
    // Back to a single file, as an export writes it: a backup never holds a database's side files.
    const single = new Database(join(dir, "household.db"));
    single.run("PRAGMA journal_mode = DELETE");
    single.close();
    for (const suffix of ["-wal", "-shm"]) rmSync(join(dir, `household.db${suffix}`), { force: true }); // left empty by the switch
  });
  target.runtime.containers.get(SIBLING)!.state = "exited";
  await importHousehold(target.deps, archive, { force: true });
  expect(existsSync(approvalRunFile(target.paths.stateDir))).toBe(false);
  const store = new SqliteStore(target.paths.database);
  const claimed = store.approvals.claimStart({ lineage, now: Date.now(), provider: () => true, operation: () => true, blobs: () => true });
  expect(claimed.ended).toEqual([{ id: "a-waiting", state: "cancelled", reason: "lineage" }]);
  store.close();
});

// Paired snapshots (pairs-design-v3.md §2): the config and the database at one instant, everything else named by them.

test("export names everything by its staged pair: what changed before the snapshot (a bot, a workspace's skills, a key's dedicated sign-in, a home only the database records) is what is copied, not what a read before it saw; what changed after it is not", async () => {
  const setup = await household();
  const { paths, runtime, deps } = setup;
  const config = new ConfigStore(paths.configFile, withBundledKinds, []);
  for (const pet of ["second", "third", "ghost"]) runtime.volumes.set(homeVolume("work", pet), { "memory.md": `${pet}'s` });
  const root = dedicatedAuthRoot(paths.configFile);
  mkdirSync(join(root, "codex"), { recursive: true });
  writeFileSync(join(root, "codex", "auth.json"), CODEX_AUTH);
  const owners = (change: (db: Database) => void) => { const db = new Database(paths.database); try { change(db); } finally { db.close(); } };
  const file = join(tempDir(), "staged.tar.gz");
  await exportHousehold({
    ...deps,
    step: async (name) => {
      if (name === "before-snapshot") { // B: what is copied
        await config.addPet("work", "second", { key: "claude" });
        await config.createHouse("lab");
        await new HouseSkills(houseSkillsRoot(paths.stateDir)).write("lab", "notes/SKILL.md", "# Lab\n", null);
        await config.addKey("codex", { provider: "openai", value: "codex-chatgpt:portable-account" });
        owners((db) => db.run("INSERT INTO home_owners (house, name, incarnation) VALUES ('work', 'ghost', 'life-ghost')"));
      }
      if (name === "snapshot") { // C: after it, in the live files only
        await config.removePet("work", "second");
        await config.addPet("work", "third", { key: "claude" });
        await config.deleteHouse("lab");
        await config.removeKey("codex");
        owners((db) => db.run("DELETE FROM home_owners WHERE name = 'ghost'"));
      }
    },
  }, file);
  const dir = tempDir();
  await unpackFile(file, dir, 1e9);
  const archived = readFileSync(join(dir, "household.yaml"), "utf8");
  expect([archived.includes("second"), archived.includes("third"), archived.includes("lab:"), archived.includes("codex-chatgpt:portable-account")]).toEqual([true, false, true, true]);
  expect(readdirSync(join(dir, "volumes")).sort()).toEqual([homeVolume("work", "ghost"), homeVolume("work", "second"), HOME].map((volume) => `${volume}.tar`).sort());
  expect(readdirSync(join(dir, "skills"))).toEqual(["lab.tar"]);
  expect(readFileSync(join(dir, "data", "codex-chatgpt", "codex", "auth.json"), "utf8")).toBe(CODEX_AUTH);
});

test("a hot rollback journal beside the database an import replaces goes aside with it: never applied to the database restored; a journal inside an archive refuses it before anything opens", async () => {
  const { file } = await exported();
  const target = blank();
  mkdirSync(target.paths.stateDir, { recursive: true });
  // A writer in rollback mode killed with its changes spilled into the file: a hot journal SQLite would roll back.
  const writer = Bun.spawn(["bun", join(import.meta.dir, "hot-journal.ts"), target.paths.database], { stdout: "pipe", stderr: "pipe" });
  await writer.exited;
  expect(writer.signalCode).toBe("SIGKILL");
  expect(statSync(`${target.paths.database}-journal`).size).toBeGreaterThan(0);
  expect(await fails(importHousehold(target.deps, file))).toContain(`${target.paths.database}-journal`);
  await importHousehold(target.deps, file, { force: true });
  expect(existsSync(`${target.paths.database}-journal`)).toBe(false);
  expect(existsSync(`${target.paths.database}${BAK}-journal`)).toBe(true);
  const db = new Database(target.paths.database);
  try {
    expect(db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'outgoing'").get()).toBeNull();
    expect(db.query<{ value: string }, []>("SELECT value FROM state WHERE key = 'telegram.offset'").get()?.value).toBe("42");
  } finally {
    db.close();
  }
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    const archive = await altered(file, (dir) => writeFileSync(join(dir, `household.db${suffix}`), "stale"));
    const fresh = blank();
    expect([suffix, await fails(importHousehold(fresh.deps, archive))]).toEqual([suffix, `not a Household backup: it holds household.db${suffix} beside its database, which a backup never does`]);
    expect(existsSync(fresh.paths.configFile)).toBe(false);
  }
});

test("a forced import over a config that is a link refuses before anything moves; over a plain one it restores, counted", async () => {
  const { file } = await exported();
  const linked = await household();
  const real = join(tempDir(), "real.yaml");
  writeFileSync(real, readFileSync(linked.paths.configFile));
  rmSync(linked.paths.configFile);
  symlinkSync(real, linked.paths.configFile);
  linked.runtime.containers.get(SIBLING)!.state = "exited";
  expect(await fails(importHousehold(linked.deps, file, { force: true }))).toContain(`the config ${linked.paths.configFile} is a link: a restore replaces the file itself`);
  expect(lstatSync(linked.paths.configFile).isSymbolicLink()).toBe(true);
  expect(readdirSync(dirname(linked.paths.configFile)).filter((name) => name.includes(".bak-"))).toEqual([]);
  expect(readdirSync(linked.paths.stateDir).filter((name) => name.includes(".bak-"))).toEqual([]);
  const plain = await household();
  plain.runtime.containers.get(SIBLING)!.state = "exited";
  const before = readConfigCount(plain.paths.configFile);
  await importHousehold(plain.deps, file, { force: true });
  expect(readConfigCount(plain.paths.configFile)).toBe(before + 1);
});

test("a change waiting for approval goes out scrubbed and the archive still imports: its database's digest is of what the archive holds", async () => {
  const { paths, deps } = await household();
  const store = new SqliteStore(paths.database);
  const now = Date.now();
  store.approvals.insert({
    id: "a-waiting", provider: "connector:google", operation: "calendar.events.insert", operationVersion: 1, house: "work", agent: "sibling", incarnation: "life-1",
    accountId: "s", account: "me@example.org", policy: "approval", durable: true, keyNamespace: "writes", idempotencyKey: "k", requestHash: "h", params: {},
    basis: '{"v":1}', fingerprint: "f", state: "pending", cards: [], run: "run-00000000-0000-4000-8000-000000000001", createdAt: now, updatedAt: now, expiresAt: now + 600_000, data: {},
  });
  store.close();
  const file = join(tempDir(), "scrubbed.tar.gz");
  await exportHousehold(deps, file);
  const target = blank();
  await importHousehold(target.deps, file);
  expect(target.lines.some((line) => line.includes("not checked as one"))).toBe(false);
});

test("import checks the pair's proof before any change: an archive whose config or database is not the one exported refuses; a proof not as Household writes it, or on format 4, is no backup; one made before proofs imports, said", async () => {
  const { file } = await exported();
  const untouched = async (archive: string) => {
    const target = blank();
    const message = await fails(importHousehold(target.deps, archive));
    expect(existsSync(target.paths.configFile)).toBe(false);
    return message;
  };
  const swapped = await altered(file, (dir) => writeFileSync(join(dir, "household.yaml"), `${readFileSync(join(dir, "household.yaml"), "utf8")}# by hand\n`), { reseal: false });
  expect(await untouched(swapped)).toBe("not a Household backup as it was made: its config and database are not the pair it was exported with (one was changed or replaced since); nothing was restored");
  const otherDb = await altered(file, (dir) => { const db = new Database(join(dir, "household.db")); db.run("CREATE TABLE extra (x)"); db.close(); }, { reseal: false });
  expect(await untouched(otherDb)).toContain("not the pair it was exported with");
  for (const pair of [{ config: "x", database: "y" }, { config: "0".repeat(64) }, null, "pair"]) {
    const archive = await altered(file, (dir) => { const path = join(dir, "manifest.json"); writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), pair })); }, { reseal: false });
    expect(await untouched(archive)).toBe("not a Household backup: manifest.json has a pair record that is not one Household writes");
  }
  const four = await altered(file, (dir) => {
    const path = join(dir, "manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.format = 4; delete manifest.data; delete manifest.excluded; delete manifest.parked;
    writeFileSync(path, JSON.stringify(manifest));
  }, { reseal: false });
  expect(await untouched(four)).toBe("not a Household backup: manifest.json has a pair record that is not one Household writes");
  const before = await withManifest(file, (manifest) => { delete manifest.pair; });
  const target = blank();
  await importHousehold(target.deps, before);
  expect(target.lines).toContain("this archive was made before Household recorded its config and database as a pair: they are not checked as one");
});

test("an archive made now is read by Household 0.22 to 0.23 (it reads past the pair's proof)", async () => {
  const { file } = await exported();
  const dir = tempDir();
  await unpackFile(file, dir, 1e9);
  const text = readFileSync(join(dir, "manifest.json"), "utf8");
  expect(JSON.parse(text).pair).toBeDefined();
  expect(parseManifestV023(text)).toMatchObject({ format: 5 });
  expect(parseManifestV023(text)).not.toHaveProperty("pair");
});

test("an export stopped long past its heartbeat is not taken over while its process is there: it goes on and publishes its archive, once", async () => {
  const { paths, deps } = await household();
  const file = join(tempDir(), "slept.tar.gz");
  let refusal = "";
  await exportHousehold({
    ...deps,
    step: (name) => {
      if (name !== "snapshot") return;
      // Hours later, by its clock: another backup or restore tries to take the lock, and is refused.
      try { BackupLock.acquire(paths.stateDir, "import", "pending", { now: () => Date.now() + 10 * 60 * 60_000, settleMs: 0 }); } catch (error) { refusal = (error as Error).message; }
    },
  }, file);
  expect(refusal).toContain("a backup is running");
  expect(existsSync(file)).toBe(true);
  expect(readdirSync(join(file, "..")).filter((name) => name.includes("partial"))).toEqual([]);
});
