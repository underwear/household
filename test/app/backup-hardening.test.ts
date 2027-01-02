import { expect, test } from "bun:test";
import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { holdFileLock } from "../../src/infra/file-lock";
import { dirname, join } from "node:path";
import { withBundledKinds } from "../plugins/http-channel-kit";
import { codexSubscription } from "./codex-source";
import { FakeRuntime } from "./fake-runtime";
import { tempDir } from "../helpers";
import { credentialRoot } from "../../src/app/credential-sources";
import { backupContributors, publishTarget, type DataContributor } from "../../src/app/backup-data";
import { knownCredentialSources } from "../../src/app/agents";
import { exportHousehold, secretHolders } from "../../src/app/export";
import { importHousehold } from "../../src/app/import";
import { packDir, unpackFile } from "../../src/infra/tarball";
import { householdConfig } from "../../src/app/kinds";
import { carryParked, listParked, parkedLines, parkedLock, planParked, removeParked, restoreParked, settleParkedRestore, writeParked, type Parking } from "../../src/app/parked";
import { homesRoot } from "../../src/app/homes";
import type { BackupDeps } from "../../src/app/backup";
import { ConfigStore } from "../../src/infra/config-store";
import { houseSkillsRoot } from "../../src/infra/house-skills";
import { resolvePaths } from "../../src/infra/paths";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { BackupLock, readBackupLock } from "../../src/infra/backup-lock";
import { abandonImport, refuseStartForBackup } from "../../src/app/backup-guard";

/*
 * The backup, parked-data and import hardening (P6.3d review: H2, H9, the parked index's temporary file): what is read is
 * what was checked, what is written is whole or not there, and a restore cut off anywhere is finished by running it again.
 */

const CODEX_AUTH = JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "portable-account", access_token: "expired-but-refreshable", refresh_token: "portable-refresh-secret" } });
const RESTORE = "20261223-1200-abcd";
const contributors = () => backupContributors(knownCredentialSources());

const fails = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { return (error as Error).message; }
  throw new Error("it did not fail");
};

/** A Household with no state yet but its config (and an empty database): its paths, a fake runtime, what it logs. */
async function blank(key = true) {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  const runtime = new FakeRuntime();
  runtime.homesDir = homesRoot(paths);
  runtime.skillsDir = houseSkillsRoot(paths.stateDir);
  const config = new ConfigStore(paths.configFile, withBundledKinds, []);
  if (key) await config.addKey("codex", { provider: "openai", value: "codex-chatgpt:portable-account" });
  else await config.createHouse("work");
  new SqliteStore(paths.database).close();
  const lines: string[] = [];
  const deps: BackupDeps = { paths, runtime, log: (line) => lines.push(line) };
  return { paths, deps, lines, auth: join(credentialRoot(paths.configFile, codexSubscription), "codex", "auth.json") };
}

/** `blank`, with key codex's ChatGPT sign-in parked (and, `more`, a second entry beside it in its restore folder). */
async function parkedCodex({ more = false }: { more?: boolean } = {}) {
  const setup = await blank();
  const from = tempDir();
  mkdirSync(join(from, "codex"));
  writeFileSync(join(from, "codex", "auth.json"), CODEX_AUTH);
  const later = join(tempDir(), "later.bin");
  writeFileSync(later, "of a later version");
  const parking: Parking[] = [
    { entry: { name: "codex-chatgpt", label: "Codex subscription", reason: "unknown", data: { id: "codex-chatgpt", version: 1 }, files: ["codex/auth.json"] }, from: { dir: from } },
    ...(more ? [{ entry: { name: "unknown-later.bin", label: "later.bin", reason: "unknown" as const, files: ["later.bin"] }, from: { files: { "later.bin": later } } }] : []),
  ];
  writeParked(setup.paths.stateDir, RESTORE, planParked({ created: "2026-12-23T12:00:00.000Z", household: "0.0.0" }, "2026-12-23T12:00:00.000Z", parking), parking);
  return { ...setup, id: `${RESTORE}/codex-chatgpt`, restoreDir: join(setup.paths.stateDir, "parked", RESTORE) };
}

const keysOf = async (configFile: string) => (await householdConfig(configFile).load()).keys;

/** Runs `parked-restore-crash.ts` in `mode` on `setup`'s entry: it dies (9) at that point. */
async function crashed(mode: string, setup: { paths: { stateDir: string; configFile: string }; id: string }, expected = 9) {
  const child = Bun.spawn(["bun", join(import.meta.dir, "parked-restore-crash.ts"), mode, setup.paths.stateDir, setup.paths.configFile, setup.id], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), 10_000);
  const code = await child.exited;
  clearTimeout(timer);
  if (code !== expected) throw new Error(`the restore did not die where asked (${code}): ${await new Response(child.stderr).text()} ${await new Response(child.stdout).text()}`);
}

// ---- H2: a contributor's file read by its descriptor, as a store reads it ------------------------------------------

test("an export refuses a sign-in file with another name (a hard link): what it carries is the key's own file", async () => {
  const source = await blank();
  mkdirSync(dirname(source.auth), { recursive: true });
  const elsewhere = join(tempDir(), "auth.json");
  writeFileSync(elsewhere, CODEX_AUTH);
  linkSync(elsewhere, source.auth);
  const file = join(tempDir(), "linked.tar.gz");
  expect(await fails(exportHousehold(source.deps, file))).toBe("Codex subscription codex: its auth.json has more than one name (a hard link), so it is not carried");
  expect(existsSync(file)).toBe(false);
});

/** A contributor of one plain file, `blob.txt`, that accepts any text. */
const plain: DataContributor = { id: "plain-data", folder: "plain-data", data: { kind: "files", label: "Plain", version: 1, paths: ["blob.txt"] }, keys: () => [] };

test("a contributor's file is at most what a sign-in store reads (1 MiB), and UTF-8 as it is, never repaired", async () => {
  const source = await blank(false);
  const blob = join(dirname(source.paths.configFile), "plain-data", "blob.txt");
  mkdirSync(dirname(blob));
  writeFileSync(blob, "x".repeat(1_048_576));
  await exportHousehold({ ...source.deps, contributors: [plain] }, join(tempDir(), "whole.tar.gz"));
  writeFileSync(blob, "x".repeat(1_048_577));
  expect(await fails(exportHousehold({ ...source.deps, contributors: [plain] }, join(tempDir(), "large.tar.gz")))).toBe("Plain blob.txt: its blob.txt is larger than a backup carries");
  writeFileSync(blob, Buffer.from([0x61, 0xff, 0xfe, 0x62]));
  expect(await fails(exportHousehold({ ...source.deps, contributors: [plain] }, join(tempDir(), "bytes.tar.gz")))).toBe("Plain blob.txt: its blob.txt is not UTF-8 text, so it is not carried");
});

test("a key's folder is published whole, never over one that came meanwhile", async () => {
  const root = tempDir();
  mkdirSync(join(root, "codex"));
  writeFileSync(join(root, "codex", "auth.json"), "another's");
  const target = { aside: "codex", files: [{ file: { path: "codex/auth.json", aside: "codex" }, content: CODEX_AUTH }] };
  expect(() => publishTarget(root, target)).toThrow("exists");
  expect(readFileSync(join(root, "codex", "auth.json"), "utf8")).toBe("another's");
  expect(readdirSync(root)).toEqual(["codex"]); // nothing of it left beside
});

// ---- The parked index: replaced through a temporary file of its own ------------------------------------------------

test("dropping a parked entry writes its index through a new temporary file of its own, never through what is at a name it could guess", async () => {
  const setup = await parkedCodex({ more: true });
  // What its old predictable temporary name (the process's pid) would have written through.
  const outside = join(tempDir(), "outside.txt");
  writeFileSync(outside, "the owner's");
  symlinkSync(outside, join(setup.restoreDir, `.parked.json.${process.pid}.tmp`));
  await removeParked(setup.paths.stateDir, `${RESTORE}/unknown-later.bin`);
  expect(readFileSync(outside, "utf8")).toBe("the owner's");
  expect(lstatSync(join(setup.restoreDir, "parked.json")).isFile()).toBe(true);
  expect(listParked(setup.paths.stateDir, contributors()).entries.map((entry) => entry.id)).toEqual([setup.id]);
});

// ---- H9: a parked restore cut off anywhere is finished by running it again -----------------------------------------

test("a parked restore cut off while it writes leaves nothing under the key's name: run again, it restores", async () => {
  const setup = await parkedCodex();
  await crashed("write", setup);
  const folder = dirname(dirname(setup.auth));
  expect(existsSync(dirname(setup.auth))).toBe(false);
  expect(readdirSync(folder).every((name) => name.startsWith("."))).toBe(true); // only what it was making, hidden
  expect(await restoreParked(setup.paths.stateDir, setup.paths.configFile, setup.id, await keysOf(setup.paths.configFile), contributors())).toEqual([dirname(setup.auth)]);
  expect(readFileSync(setup.auth, "utf8")).toBe(CODEX_AUTH);
  expect(readdirSync(folder)).toEqual(["codex"]);
  expect(listParked(setup.paths.stateDir, contributors()).entries).toEqual([]);
});

test("a parked restore cut off after it published, before the entry was dropped: run again, the entry goes, nothing is in the way", async () => {
  const setup = await parkedCodex();
  await crashed("published", setup);
  expect(readFileSync(setup.auth, "utf8")).toBe(CODEX_AUTH);
  expect(listParked(setup.paths.stateDir, contributors()).entries).toHaveLength(1);
  expect(await restoreParked(setup.paths.stateDir, setup.paths.configFile, setup.id, await keysOf(setup.paths.configFile), contributors())).toEqual([dirname(setup.auth)]);
  expect(readFileSync(setup.auth, "utf8")).toBe(CODEX_AUTH);
  expect(listParked(setup.paths.stateDir, contributors()).entries).toEqual([]);
  // A key's folder that holds anything else is still in the way.
  const again = await parkedCodex();
  mkdirSync(dirname(again.auth), { recursive: true });
  writeFileSync(again.auth, CODEX_AUTH);
  writeFileSync(join(dirname(again.auth), "other.json"), "{}");
  expect(await fails(restoreParked(again.paths.stateDir, again.paths.configFile, again.id, await keysOf(again.paths.configFile), contributors()))).toStartWith(`in the way: key codex (${dirname(again.auth)});`);
});

for (const mode of ["drop-index", "drop-rm"]) {
  test(`an entry's drop cut off (${mode}) never leaves parked data an export refuses: the next change of it finishes the drop`, async () => {
    const setup = await parkedCodex({ more: true });
    await crashed(mode, setup);
    expect(readFileSync(setup.auth, "utf8")).toBe(CODEX_AUTH);
    const lines: string[] = [];
    expect(carryParked(setup.paths.stateDir, join(tempDir(), "carried"), (line) => lines.push(line))).toEqual([RESTORE]);
    expect(lines).toEqual([]);
    expect(listParked(setup.paths.stateDir, contributors()).entries.map((entry) => entry.id)).toEqual([`${RESTORE}/unknown-later.bin`]);
    expect(readdirSync(setup.restoreDir).sort()).toEqual(["parked.json", "unknown-later.bin"]);
  });
}

// ---- The import journal's takeover (paired-snapshots review H2, H3) ------------------------------------------------

const T0 = Date.parse("2026-11-03T21:15:07.000Z");
const cutOffPhase = { name: "committing" as const, suffix: "S", at: "t", moved: [{ path: "/config", aside: "/config.bak-S", done: true as const }], written: [{ path: "/config", done: true as const }], homes: [] };

/** A state dir with a restore cut off midway: its lock failed, committing. */
function cutOffLock() {
  const stateDir = tempDir();
  const cut = BackupLock.acquire(stateDir, "import", "standalone", { now: () => T0, alive: () => true }).lock;
  cut.update({ phase: cutOffPhase });
  cut.fail();
  return stateDir;
}

test("a restore cut off midway, taken over, keeps its record in the very write that takes it: a taker that dies at once leaves it", () => {
  const stateDir = cutOffLock();
  // An import (a rerun, a forced one, an abandon) takes it over and dies before it writes anything more.
  const { lock, previous } = BackupLock.acquire(stateDir, "import", "pending", { now: () => T0 });
  expect(previous?.phase).toEqual(cutOffPhase);
  expect(lock.state.phase).toEqual(cutOffPhase);
  const there = readBackupLock(stateDir);
  expect(there && "state" in there ? there.state.phase : undefined).toEqual(cutOffPhase);
  // Its process gone: a start is still refused, as after the first.
  expect(() => refuseStartForBackup(stateDir, T0, () => false)).toThrow("a restore stopped midway at t");
});

test("only an import takes a restore cut off midway over: anything else is refused by the taking itself, the record kept", () => {
  for (const kind of ["export", "parked"] as const) {
    const stateDir = cutOffLock();
    const before = readFileSync(join(stateDir, "backup.lock"), "utf8");
    expect(() => BackupLock.acquire(stateDir, kind, "pending", { now: () => T0 })).toThrow("a restore stopped midway at t: run `house import --force <file>` again, or `house import --abandon`");
    expect(readFileSync(join(stateDir, "backup.lock"), "utf8")).toBe(before);
  }
});

test("a taker of a cut-off restore that gives up unfinished leaves its record, failed: stale for every reader at once", () => {
  const stateDir = cutOffLock();
  const { lock } = BackupLock.acquire(stateDir, "import", "pending", { now: () => T0 });
  lock.release();
  const there = readBackupLock(stateDir);
  expect(there && "state" in there ? { phase: there.state.phase, failed: there.state.failed } : undefined).toEqual({ phase: cutOffPhase, failed: true });
  expect(() => refuseStartForBackup(stateDir, T0)).toThrow("a restore stopped midway at t");
});

// ---- M3: what status and doctor say a parked entry needs is what `house parked` says -------------------------------

test("a parked sign-in this Household reads now is said as one to put back, whatever it was parked for; one it can't, why not", async () => {
  const setup = await parkedCodex();
  const where = `in ${join(setup.restoreDir, "codex-chatgpt")}`;
  // Parked by a Household without its contributor ("unknown"); this one has it.
  expect(parkedLines(setup.paths.stateDir, contributors())).toEqual([`parked: Codex subscription (codex-chatgpt v1), 1 file(s) from the backup made 2026-12-23T12:00:00.000Z by Household 0.0.0, ${where}: Household reads it now: put it back with \`house parked restore ${setup.id}\``]);
  expect(listParked(setup.paths.stateDir, contributors()).entries[0]).toMatchObject({ restorable: true });
  expect(parkedLines(setup.paths.stateDir, [])[0]).toEndWith(`${where}: this Household has nothing that uses it: update Household, or remove it`);
  const newer = contributors().map((each) => (each.data.kind === "files" ? { ...each, data: { ...each.data, version: 0 } } : each));
  expect(parkedLines(setup.paths.stateDir, newer)[0]).toEndWith(`${where}: its data is newer than this Household reads: update Household`);
});

// ---- M1: an export meets a key whose sign-in is parked --------------------------------------------------------------

test("an export of a key whose sign-in a restore parked says so, with the way to take it back, instead of an unexplained refusal", async () => {
  const setup = await parkedCodex();
  const file = join(tempDir(), "parked.tar.gz");
  expect(await fails(exportHousehold(setup.deps, file))).toBe(`Codex subscription codex: its data is not where the key uses it, so a backup would be without it; a parked entry holds it (${setup.id}): put it back with \`house parked restore ${setup.id}\` (or sign that key in again, or remove the key), then export`);
  expect(existsSync(file)).toBe(false);
  // Put back, it goes out with the export.
  await restoreParked(setup.paths.stateDir, setup.paths.configFile, setup.id, await keysOf(setup.paths.configFile), contributors());
  await exportHousehold(setup.deps, file);
  expect(existsSync(file)).toBe(true);
});

test("an export reads the keys' sign-ins under the parked store's lock, with the parked data: nothing moves between the two reads", async () => {
  const source = await blank();
  mkdirSync(dirname(source.auth), { recursive: true });
  writeFileSync(source.auth, CODEX_AUTH);
  mkdirSync(source.paths.stateDir, { recursive: true });
  const held = await holdFileLock(parkedLock(source.paths.stateDir));
  const file = join(tempDir(), "waited.tar.gz");
  const exporting = fails(exportHousehold(source.deps, file));
  await Bun.sleep(1000);
  // While it waits for the lock, the key's sign-in goes away (parked, say): what it then reads is what is there.
  rmSync(dirname(source.auth), { recursive: true });
  held.release();
  expect(await exporting).toBe("Codex subscription codex: a plain dedicated auth.json is required for backup");
});

// ---- M2: what a backup says holds secrets follows what it carries --------------------------------------------------

test("a backup carrying a key's sign-in files says it holds that plugin's secrets, at export and at import, whatever its manifest lists", async () => {
  const source = await blank();
  mkdirSync(dirname(source.auth), { recursive: true });
  writeFileSync(source.auth, CODEX_AUTH);
  const file = join(tempDir(), "signin.tar.gz");
  await exportHousehold(source.deps, file);
  const note = "this backup may hold the secrets of plugin ChatGPT sign-in (codex-chatgpt) (a sign-in's tokens, a GitHub App's private key): keep it as safely as the secrets it already holds";
  expect(source.lines).toContain(note);
  const dir = tempDir();
  await unpackFile(file, dir, 1e9);
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  expect(manifest.pluginsHoldingSecrets).toEqual(["codex-chatgpt"]);
  // An archive of an older Household, which listed none: said all the same, by the files it carries.
  delete manifest.pluginsHoldingSecrets;
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  const older = join(tempDir(), "older.tar.gz");
  await packDir(dir, older);
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  const runtime = new FakeRuntime();
  runtime.homesDir = homesRoot(paths);
  runtime.skillsDir = houseSkillsRoot(paths.stateDir);
  const lines: string[] = [];
  await importHousehold({ paths, runtime, log: (line) => lines.push(line) }, older);
  expect(lines).toContain(note);
  // A key with no sign-in files carried (none configured): nothing said of it.
  const none = await blank(false);
  await exportHousehold(none.deps, join(tempDir(), "none.tar.gz"));
  expect(none.lines.join("\n")).not.toContain("may hold the secrets");
});

test("a local plugin added over a bundled one whose data holds secrets is still said to hold them, whatever its own copy says", () => {
  const bundled = [{ manifest: { name: "household-plugin-keys", version: "1.0.0", household: { id: "keys", data: { holdsSecrets: true } } } }];
  expect(secretHolders([{ id: "keys", version: "1.1.0", source: "local", dataVersion: 1 }], bundled, () => ({ holdsSecrets: false }))).toEqual(["keys"]);
  expect(secretHolders([{ id: "other", version: "1.0.0", source: "local", dataVersion: 1 }], bundled, () => ({ holdsSecrets: false }))).toEqual([]);
});

// ---- H9: a parked entry is restored whole or not at all ------------------------------------------------------------

/** `blank`, with keys `codex` and `other`'s ChatGPT sign-ins parked in one entry; `other` in the config only when `both`. */
async function parkedTwo({ both }: { both: boolean }) {
  const setup = await blank();
  if (both) await new ConfigStore(setup.paths.configFile, withBundledKinds, []).addKey("other", { provider: "openai", value: "codex-chatgpt:portable-account" });
  const from = tempDir();
  for (const key of ["codex", "other"]) {
    mkdirSync(join(from, key));
    writeFileSync(join(from, key, "auth.json"), CODEX_AUTH);
  }
  const parking: Parking[] = [{ entry: { name: "codex-chatgpt", label: "Codex subscription", reason: "unknown", data: { id: "codex-chatgpt", version: 1 }, files: ["codex/auth.json", "other/auth.json"] }, from: { dir: from } }];
  writeParked(setup.paths.stateDir, RESTORE, planParked({ created: "2026-12-23T12:00:00.000Z", household: "0.0.0" }, "2026-12-23T12:00:00.000Z", parking), parking);
  const index = join(setup.paths.stateDir, "parked", RESTORE, "parked.json");
  return { ...setup, id: `${RESTORE}/codex-chatgpt`, index, before: readFileSync(index, "utf8") };
}

test("a parked entry with a key this Household lacks is refused whole, naming the key: nothing restored, the entry as it was", async () => {
  const setup = await parkedTwo({ both: false });
  expect(await fails(restoreParked(setup.paths.stateDir, setup.paths.configFile, setup.id, await keysOf(setup.paths.configFile), contributors()))).toBe(`Codex subscription (${setup.id}) cannot be restored, so nothing was: it holds key other's sign-in, and this Household has no such key of that account (an entry is restored whole or not at all): add that key again, or remove the entry (\`house parked remove ${setup.id}\`)`);
  expect(existsSync(dirname(setup.auth))).toBe(false);
  expect(readFileSync(setup.index, "utf8")).toBe(setup.before);
});

test("a parked entry with one key in the way is refused whole, naming that key: the other key is not restored either", async () => {
  const setup = await parkedTwo({ both: true });
  const other = join(dirname(dirname(setup.auth)), "other");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "auth.json"), "its own");
  expect(await fails(restoreParked(setup.paths.stateDir, setup.paths.configFile, setup.id, await keysOf(setup.paths.configFile), contributors()))).toStartWith(`in the way: key other (${other}); an entry is restored whole or not at all, so nothing was restored.`);
  expect(existsSync(dirname(setup.auth))).toBe(false);
  expect(readFileSync(join(other, "auth.json"), "utf8")).toBe("its own");
  expect(readFileSync(setup.index, "utf8")).toBe(setup.before);
});

test("a lock that cannot be read keeps Household stopped, and the refusal gives the way out: the exact command, and what it keeps aside", () => {
  const stateDir = tempDir();
  writeFileSync(join(stateDir, "backup.lock"), "garbage");
  expect(() => refuseStartForBackup(stateDir, T0)).toThrow(`${join(stateDir, "backup.lock")} cannot be read (not JSON): if no backup or restore runs, run \`house import --abandon --yes\` to clear it, then start: it keeps that file aside as backup.lock.unreadable-<time> and puts nothing back (look for *.bak-* files beside the config and the database)`);
});

// ---- Fix round 1 (GPT H1): finishing cut-off drops deletes only what it can prove is a drop -------------------------

test("an export with a parked root that is a link refuses before it touches anything in it", async () => {
  const setup = await blank();
  const elsewhere = tempDir();
  mkdirSync(join(elsewhere, ".test.12345678.dropping"));
  writeFileSync(join(elsewhere, ".test.12345678.dropping", "sentinel"), "the owner's");
  symlinkSync(elsewhere, join(setup.paths.stateDir, "parked"));
  expect(() => carryParked(setup.paths.stateDir, join(tempDir(), "carried"))).toThrow("cannot be read (it is not a plain folder)");
  expect(readFileSync(join(elsewhere, ".test.12345678.dropping", "sentinel"), "utf8")).toBe("the owner's");
});

test("hidden names like a drop's, without Household's mark, are never removed as leftovers", async () => {
  const setup = await parkedCodex({ more: true });
  writeFileSync(join(setup.restoreDir, ".notes.dropping"), "the owner's notes");
  mkdirSync(join(setup.restoreDir, ".unknown-later.bin.dropping"));
  writeFileSync(join(setup.restoreDir, ".unknown-later.bin.dropping", "kept"), "x");
  mkdirSync(join(setup.paths.stateDir, "parked", ".other.12345678.dropping"));
  const lines: string[] = [];
  carryParked(setup.paths.stateDir, join(tempDir(), "carried"), (line) => lines.push(line));
  expect(readFileSync(join(setup.restoreDir, ".notes.dropping"), "utf8")).toBe("the owner's notes");
  expect(existsSync(join(setup.restoreDir, ".unknown-later.bin.dropping", "kept"))).toBe(true);
  expect(existsSync(join(setup.paths.stateDir, "parked", ".other.12345678.dropping"))).toBe(true);
  // Carried without them (dotfiles are never Household's), said.
  expect(lines.filter((line) => line.includes("dotfile"))).toHaveLength(2);
});

// ---- Fix round 1 (GPT H3): parked data is carried only as files of its own -----------------------------------------

test("an export refuses a parked file with another name (a hard link), as a restore of it does", async () => {
  const setup = await parkedCodex({ more: true });
  linkSync(join(setup.restoreDir, "unknown-later.bin", "later.bin"), join(tempDir(), "elsewhere.bin"));
  expect(() => carryParked(setup.paths.stateDir, join(tempDir(), "carried"))).toThrow("later.bin has more than one name (a hard link): not copied");
});

// ---- Fix round 1 (GPT H2, M5, M6): an abandon puts back only what it can prove, a database with its side files -------

/** A state dir with a cut-off restore whose record is `phase` (moved, written, with suffix S), its lock failed. */
function cutOffWith(phase: { moved: { path: string; aside: string; done?: true }[]; written: { path: string; done?: true }[] }) {
  const stateDir = tempDir();
  const cut = BackupLock.acquire(stateDir, "import", "standalone", { now: () => T0, alive: () => true }).lock;
  cut.update({ phase: { name: "committing", suffix: "S", at: "t", homes: [], ...phase } });
  cut.fail();
  return stateDir;
}
const abandonFails = (stateDir: string, options: { yes?: boolean } = {}) => { try { abandonImport(stateDir, () => {}, { now: T0, alive: () => false, ...options }); } catch (error) { return (error as Error).message; } return undefined; };

test("an abandon never puts an original side file (a WAL) back beside another database: the database and its side files go back together or not at all", () => {
  const dir = tempDir();
  const db = join(dir, "household.db");
  writeFileSync(db, "the restore's database");
  writeFileSync(`${db}.bak-S-wal`, "the original's WAL");
  const stateDir = cutOffWith({ moved: [{ path: db, aside: `${db}.bak-S`, done: true }, { path: `${db}-wal`, aside: `${db}.bak-S-wal`, done: true }], written: [{ path: db, done: true }] });
  expect(abandonFails(stateDir)).toStartWith("1 of what the restore moved aside was not found (above), so Household stays stopped");
  expect(existsSync(`${db}-wal`)).toBe(false);
  expect(readFileSync(`${db}.bak-S-wal`, "utf8")).toBe("the original's WAL");
  // Accepted: still never assembled.
  expect(abandonFails(stateDir, { yes: true })).toBeUndefined();
  expect(existsSync(`${db}-wal`)).toBe(false);
  expect(readFileSync(db, "utf8")).toBe("the restore's database");
  expect(readFileSync(`${db}.bak-S-wal`, "utf8")).toBe("the original's WAL");
});

test("a whole database unit goes back together, and a side file of the restore's (recorded or not) is set aside, never left beside the original", () => {
  const dir = tempDir();
  const db = join(dir, "household.db");
  writeFileSync(db, "the restore's database");
  writeFileSync(`${db}-shm`, "the restore's index");
  writeFileSync(`${db}.bak-S`, "the original");
  writeFileSync(`${db}.bak-S-wal`, "the original's WAL");
  const stateDir = cutOffWith({ moved: [{ path: db, aside: `${db}.bak-S`, done: true }, { path: `${db}-wal`, aside: `${db}.bak-S-wal`, done: true }], written: [{ path: db, done: true }] });
  expect(abandonFails(stateDir)).toBeUndefined();
  expect([readFileSync(db, "utf8"), readFileSync(`${db}-wal`, "utf8"), existsSync(`${db}-shm`)]).toEqual(["the original", "the original's WAL", false]);
  expect(readFileSync(`${db}-shm.abandoned-S`, "utf8")).toBe("the restore's index");
});

test("an original whose move was planned but is neither aside nor in place is missing, never taken as never moved", () => {
  const config = join(tempDir(), "household.yaml");
  const stateDir = cutOffWith({ moved: [{ path: config, aside: `${config}.bak-S` }], written: [{ path: config }] });
  expect(abandonFails(stateDir)).toStartWith("1 of what the restore moved aside was not found (above), so Household stays stopped");
  expect(() => refuseStartForBackup(stateDir, T0, () => false)).toThrow("so Household stays stopped");
});

test("an abandon cut off right after a put-back finds it done (its original in place, the restore's copy set aside), not missing", () => {
  const config = join(tempDir(), "household.yaml");
  writeFileSync(config, "my config");
  writeFileSync(`${config}.abandoned-S`, "the restore's config");
  const stateDir = cutOffWith({ moved: [{ path: config, aside: `${config}.bak-S`, done: true }], written: [{ path: config, done: true }] });
  expect(abandonFails(stateDir)).toBeUndefined();
  expect(readFileSync(config, "utf8")).toBe("my config");
  expect(readBackupLock(stateDir)).toBeUndefined();
});

test("a lock that is a link (even one leading nowhere) is one that cannot be read: never none; --abandon --yes keeps it aside", () => {
  const stateDir = tempDir();
  symlinkSync(join(tempDir(), "nowhere"), join(stateDir, "backup.lock"));
  expect(readBackupLock(stateDir)).toEqual({ unreadable: "it is not a plain file" });
  expect(() => refuseStartForBackup(stateDir, T0)).toThrow("cannot be read (it is not a plain file)");
  expect(() => BackupLock.acquire(stateDir, "export", "pending", { now: () => T0 })).toThrow("cannot be read (it is not a plain file)");
  abandonImport(stateDir, () => {}, { yes: true, now: T0 });
  expect(readBackupLock(stateDir)).toBeUndefined();
  expect(readdirSync(stateDir)).toEqual(["backup.lock.unreadable-20261103T211507Z"]);
});

test("an abandon right after a taker died holding the takeover's mutex waits only until that mutex is old, with a clock that moves", () => {
  const stateDir = cutOffWith({ moved: [], written: [] });
  writeFileSync(join(stateDir, "backup.lock.takeover"), "a dead taker's");
  const started = performance.now();
  abandonImport(stateDir, () => {}, { alive: () => false, settleMs: 0 });
  expect(performance.now() - started).toBeLessThan(25_000);
  expect(readBackupLock(stateDir)).toBeUndefined();
}, 40_000);


// ---- Fix round 1 (GPT M3): a parked restore is all of its entry or none, whenever it is cut off ----------------------

test("a parked restore cut off once its first key is in place leaves, after the next start's settling, neither key: run again, both", async () => {
  const setup = await parkedTwo({ both: true });
  const other = join(dirname(dirname(setup.auth)), "other", "auth.json");
  await crashed("first-key", setup);
  expect([existsSync(setup.auth), existsSync(other)].filter(Boolean)).toHaveLength(1); // part of it, until settled
  await settleParkedRestore(setup.paths.stateDir);
  expect([existsSync(setup.auth), existsSync(other)]).toEqual([false, false]);
  expect(readFileSync(setup.index, "utf8")).toBe(setup.before);
  await restoreParked(setup.paths.stateDir, setup.paths.configFile, setup.id, await keysOf(setup.paths.configFile), contributors());
  expect([readFileSync(setup.auth, "utf8"), readFileSync(other, "utf8")]).toEqual([CODEX_AUTH, CODEX_AUTH]);
});

test("a parked restore cut off once it said every key was in place is finished, not undone: its entry dropped, its keys kept", async () => {
  const setup = await parkedTwo({ both: true });
  await crashed("completed", setup);
  await settleParkedRestore(setup.paths.stateDir);
  expect(readFileSync(setup.auth, "utf8")).toBe(CODEX_AUTH);
  expect(listParked(setup.paths.stateDir, contributors()).entries).toEqual([]);
});

test("a folder sync that fails after a key is put in place undoes the whole entry's restore (the failure inside the rollback)", async () => {
  const setup = await parkedTwo({ both: true });
  await crashed("eio-publish", setup, 3);
  expect(existsSync(dirname(setup.auth))).toBe(false);
  expect(existsSync(join(dirname(dirname(setup.auth)), "other"))).toBe(false);
  expect(readFileSync(setup.index, "utf8")).toBe(setup.before);
  expect(existsSync(join(setup.paths.stateDir, "parked", ".restoring.json"))).toBe(false);
});

test("a folder sync that fails right after --force moved a key's folder aside puts that folder back", async () => {
  const setup = await parkedCodex();
  mkdirSync(dirname(setup.auth), { recursive: true });
  writeFileSync(setup.auth, "its own");
  await crashed("eio-aside-force", setup, 3);
  expect(readFileSync(setup.auth, "utf8")).toBe("its own");
  expect(readdirSync(dirname(dirname(setup.auth)))).toEqual(["codex"]);
});

// ---- Fix round 1 (GPT M4): a live copy counts as the entry put back only as a store would read it -------------------

test("an identical live sign-in with another name (a hard link) is no entry put back: in the way, the parked copy kept", async () => {
  const setup = await parkedCodex();
  mkdirSync(dirname(setup.auth), { recursive: true });
  writeFileSync(setup.auth, CODEX_AUTH);
  linkSync(setup.auth, join(tempDir(), "elsewhere.json"));
  expect(await fails(restoreParked(setup.paths.stateDir, setup.paths.configFile, setup.id, await keysOf(setup.paths.configFile), contributors()))).toStartWith(`in the way: key codex (${dirname(setup.auth)})`);
  expect(listParked(setup.paths.stateDir, contributors()).entries).toHaveLength(1);
});

/** Whether the disk of `dir` takes a name in another case for the same file (macOS' usual one). */
const caseInsensitive = (dir: string) => { writeFileSync(join(dir, "probe"), ""); return existsSync(join(dir, "PROBE")); };

test("a key's folder named in another case is neither the key's sign-in to export nor the entry put back", async () => {
  const setup = await parkedCodex();
  const root = dirname(dirname(setup.auth));
  mkdirSync(join(root, "CODEX"), { recursive: true });
  writeFileSync(join(root, "CODEX", "auth.json"), CODEX_AUTH);
  if (!caseInsensitive(tempDir())) return; // a disk that tells the cases apart: another folder, nothing to test
  expect(await fails(restoreParked(setup.paths.stateDir, setup.paths.configFile, setup.id, await keysOf(setup.paths.configFile), contributors()))).toStartWith("in the way: key codex");
  expect(listParked(setup.paths.stateDir, contributors()).entries).toHaveLength(1);
  expect(await fails(exportHousehold(setup.deps, join(tempDir(), "cased.tar.gz")))).toStartWith("Codex subscription codex:");
});


// ---- Fix round 1 (Opus M1, GPT M10): one restorability check, and no advice of a restore that is refused --------------

test("an entry holding a key this Household lacks is said as not restorable everywhere: list, status, and no restore advised", async () => {
  const setup = await parkedTwo({ both: false });
  const keys = await keysOf(setup.paths.configFile);
  const why = `it holds key other's sign-in, and this Household has no such key of that account (an entry is restored whole or not at all): add that key again, or remove the entry (\`house parked remove ${setup.id}\`)`;
  expect(listParked(setup.paths.stateDir, contributors(), keys).entries[0]).toMatchObject({ restorable: false, why });
  expect(parkedLines(setup.paths.stateDir, contributors(), keys)[0]).toEndWith(`: ${why}`);
  // The export names the entry and why it can't go back: never a restore it refuses.
  expect(await fails(exportHousehold(setup.deps, join(tempDir(), "x.tar.gz")))).toBe(`Codex subscription codex: its data is not where the key uses it, so a backup would be without it; a parked entry holds it (${setup.id}), but it can't be put back here: ${why}. Or sign that key in again, or remove the key, then export`);
});

test("an export of a key whose parked sign-in is newer than this Household reads says to update, never to restore it", async () => {
  const setup = await parkedCodex();
  const index = join(setup.restoreDir, "parked.json");
  const parsed = JSON.parse(readFileSync(index, "utf8"));
  parsed.entries[0].data.version = 2;
  writeFileSync(index, JSON.stringify(parsed));
  const said = await fails(exportHousehold(setup.deps, join(tempDir(), "x.tar.gz")));
  expect(said).toContain("but it can't be put back here: its data is newer than this Household reads: update Household");
  expect(said).not.toContain("house parked restore");
});

// ---- Fix round 1 (GPT M8): the parked store's lock is never taken from a live holder, nor removed by a former one -------

test("an export whose parked lock was taken over while it read the sign-ins (held up past 30 s) stops, and leaves the new holder's lock", async () => {
  const source = await blank();
  mkdirSync(dirname(source.auth), { recursive: true });
  writeFileSync(source.auth, CODEX_AUTH);
  const lock = `${parkedLock(source.paths.stateDir)}.lock`;
  let taking: Promise<{ release(): void }> | undefined;
  const log = (line: string) => {
    if (!line.includes("dedicated authentication saved") || taking) return;
    const old = new Date(Date.now() - 31_000);
    utimesSync(lock, old, old); // as if its work blocked its timer 31 s: another takes the lock over
    taking = holdFileLock(parkedLock(source.paths.stateDir), 0);
  };
  const file = join(tempDir(), "held.tar.gz");
  expect(await fails(exportHousehold({ ...source.deps, log }, file))).toBe("the parked data's lock was taken over while this export read the sign-ins (it was held up over 30 s): nothing was written; run the export again");
  expect(existsSync(file)).toBe(false);
  expect(existsSync(lock)).toBe(true); // the new holder's, left
  (await taking!).release();
});

test("a holder whose lock file was replaced (taken over) neither refreshes nor removes the new holder's", async () => {
  const dir = tempDir();
  const first = await holdFileLock(join(dir, "store"));
  rmSync(join(dir, "store.lock"));
  const second = await holdFileLock(join(dir, "store"));
  first.release();
  expect(existsSync(join(dir, "store.lock"))).toBe(true);
  second.release();
  expect(existsSync(join(dir, "store.lock"))).toBe(false);
});

// ---- Fix round 1 (GPT M9, Opus m8): an import says whose secrets carried parked data holds --------------------------

test("an older archive whose only sign-in is parked still gets the secret notice at import", async () => {
  const source = await blank(false);
  const from = tempDir();
  mkdirSync(join(from, "one"));
  writeFileSync(join(from, "one", "auth.json"), CODEX_AUTH);
  const parking: Parking[] = [{ entry: { name: "codex-chatgpt", label: "Codex subscription", reason: "unknown", data: { id: "codex-chatgpt", version: 1 }, files: ["one/auth.json"] }, from: { dir: from } }];
  writeParked(source.paths.stateDir, RESTORE, planParked({ created: "2026-12-23T12:00:00.000Z", household: "0.0.0" }, "2026-12-23T12:00:00.000Z", parking), parking);
  const file = join(tempDir(), "parked-only.tar.gz");
  await exportHousehold(source.deps, file);
  const note = "this backup may hold the secrets of plugin ChatGPT sign-in (codex-chatgpt) (a sign-in's tokens, a GitHub App's private key): keep it as safely as the secrets it already holds";
  expect(source.lines).toContain(note);
  const dir = tempDir();
  await unpackFile(file, dir, 1e9);
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  delete manifest.pluginsHoldingSecrets;
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  const older = join(tempDir(), "older.tar.gz");
  await packDir(dir, older);
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  const runtime = new FakeRuntime();
  runtime.homesDir = homesRoot(paths);
  runtime.skillsDir = houseSkillsRoot(paths.stateDir);
  const lines: string[] = [];
  await importHousehold({ paths, runtime, log: (line) => lines.push(line) }, older);
  expect(lines).toContain(note);
});

// ---- Final check (M-A and minors 1, 2, 4, 9) -------------------------------------------------------------------------

test("a parked root that is not a folder never stops a start or a change of parked data with a raw error", async () => {
  const setup = await blank();
  writeFileSync(join(setup.paths.stateDir, "parked"), "not a folder");
  await settleParkedRestore(setup.paths.stateDir);
  expect(await fails(removeParked(setup.paths.stateDir, `${RESTORE}/codex-chatgpt`))).toBe(`no parked entry ${RESTORE}/codex-chatgpt`);
  expect(await fails(restoreParked(setup.paths.stateDir, setup.paths.configFile, `${RESTORE}/codex-chatgpt`, await keysOf(setup.paths.configFile), contributors()))).toBe(`no parked entry ${RESTORE}/codex-chatgpt`);
});

test("a parked sign-in of another account than its key now names is not offered a restore, anywhere", async () => {
  const setup = await parkedCodex();
  await new ConfigStore(setup.paths.configFile, withBundledKinds, []).removeKey("codex");
  await new ConfigStore(setup.paths.configFile, withBundledKinds, []).addKey("codex", { provider: "openai", value: "codex-chatgpt:another-account" });
  const keys = await keysOf(setup.paths.configFile);
  const [view] = listParked(setup.paths.stateDir, contributors(), keys).entries;
  expect(view).toMatchObject({ restorable: false });
  expect(view!.why).toStartWith("Codex subscription codex: dedicated authentication does not match its configured account: sign that key in again, or remove the entry");
  expect(parkedLines(setup.paths.stateDir, contributors(), keys)[0]).not.toContain("put it back with");
  const said = await fails(exportHousehold(setup.deps, join(tempDir(), "x.tar.gz")));
  expect(said).toContain("but it can't be put back here: Codex subscription codex: dedicated authentication does not match its configured account");
  expect(said).not.toContain("house parked restore");
});

test("a parked sign-in with a file larger than a sign-in keeps is not offered a restore, and an export refuses to carry it, saying how", async () => {
  const setup = await blank(false);
  const from = tempDir();
  mkdirSync(join(from, "one"));
  writeFileSync(join(from, "one", "auth.json"), `${CODEX_AUTH}${" ".repeat(1_048_577)}`);
  const parking: Parking[] = [{ entry: { name: "codex-chatgpt", label: "Codex subscription", reason: "unknown", data: { id: "codex-chatgpt", version: 1 }, files: ["one/auth.json"] }, from: { dir: from } }];
  writeParked(setup.paths.stateDir, RESTORE, planParked({ created: "2026-12-23T12:00:00.000Z", household: "0.0.0" }, "2026-12-23T12:00:00.000Z", parking), parking);
  await new ConfigStore(setup.paths.configFile, withBundledKinds, []).addKey("one", { provider: "openai", value: "codex-chatgpt:portable-account" });
  expect(listParked(setup.paths.stateDir, contributors(), await keysOf(setup.paths.configFile)).entries[0]).toMatchObject({ restorable: false, why: expect.stringContaining("is larger than a backup carries") });
  await new ConfigStore(setup.paths.configFile, withBundledKinds, []).removeKey("one");
  const file = join(tempDir(), "large.tar.gz");
  expect(await fails(exportHousehold(setup.deps, file))).toBe(`parked Codex subscription ${RESTORE}/codex-chatgpt holds one/auth.json, larger than a sign-in keeps (1 MiB), so no restore could take it back: remove it (\`house parked remove ${RESTORE}/codex-chatgpt\`), then export`);
  expect(existsSync(file)).toBe(false);
});

test("an import removes what a cut-off one left being made beside a key's folder (its tokens), and nothing else hidden there", async () => {
  const source = await blank();
  mkdirSync(dirname(source.auth), { recursive: true });
  writeFileSync(source.auth, CODEX_AUTH);
  const file = join(tempDir(), "codex.tar.gz");
  await exportHousehold(source.deps, file);
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  const root = credentialRoot(paths.configFile, codexSubscription);
  mkdirSync(join(root, ".codex.1a2b3c4d.restoring"), { recursive: true });
  writeFileSync(join(root, ".codex.1a2b3c4d.restoring", "auth.json"), "a cut-off import's tokens");
  writeFileSync(join(root, ".codex.notes"), "the owner's");
  const runtime = new FakeRuntime();
  runtime.homesDir = homesRoot(paths);
  runtime.skillsDir = houseSkillsRoot(paths.stateDir);
  await importHousehold({ paths, runtime, log: () => {} }, file);
  expect(readdirSync(root).sort()).toEqual([".codex.notes", "codex"]);
});

test("dropping an entry removes only the folder it moved: an unmarked hidden name like a drop's is left, even where the entry's folder is missing", async () => {
  const setup = await parkedCodex({ more: true });
  rmSync(join(setup.restoreDir, "unknown-later.bin"), { recursive: true });
  mkdirSync(join(setup.restoreDir, ".unknown-later.bin.dropping"));
  writeFileSync(join(setup.restoreDir, ".unknown-later.bin.dropping", "kept"), "the owner's");
  await removeParked(setup.paths.stateDir, `${RESTORE}/unknown-later.bin`);
  expect(readFileSync(join(setup.restoreDir, ".unknown-later.bin.dropping", "kept"), "utf8")).toBe("the owner's");
  expect(listParked(setup.paths.stateDir, contributors()).entries.map((entry) => entry.id)).toEqual([setup.id]);
});

test("an abandon removes what the cut-off restore left being made beside a key's folder it was writing", () => {
  const root = join(tempDir(), "codex-auth");
  mkdirSync(join(root, ".codex.1a2b3c4d.restoring"), { recursive: true });
  writeFileSync(join(root, ".codex.1a2b3c4d.restoring", "auth.json"), "tokens");
  const stateDir = cutOffWith({ moved: [], written: [{ path: join(root, "codex") }] });
  expect(abandonFails(stateDir)).toBeUndefined();
  expect(readdirSync(root)).toEqual([]);
});
