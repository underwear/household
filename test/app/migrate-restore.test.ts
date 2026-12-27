import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { abandonMigrationRestore, restoreMigrationBackup, type RestoreStep } from "../../src/app/migrate-restore";
import { backupFindings, refuseMigrationForBackup, refuseStartForBackup, takeBackupLock } from "../../src/app/backup-guard";
import { backUpBeforeMigrating, backUpDatabase, backupsDir, listBackups } from "../../src/app/migrations";
import { exportHousehold } from "../../src/app/export";
import { importHousehold } from "../../src/app/import";
import { doctor } from "../../src/app/doctor";
import { runMigrate } from "../../src/cli/migrate";
import { approvalRunFile } from "../../src/infra/approval-store";
import { countFileOf, readConfigCount, replaceConfigWhole } from "../../src/infra/config-count";
import { resolvePaths, type Paths } from "../../src/infra/paths";
import { readRestoreMarker, restoreMarkerFile } from "../../src/infra/restore-marker";
import { tempDir } from "../helpers";
import { FakeRuntime } from "./fake-runtime";

/*
 * pairs-design-v3.md §4 and §9: a migration restore installs one verified pair under a marker; a crash at any step
 * between the marker and its removal blocks everything else until the restore is run again (the backup's pair) or
 * abandoned (the pair it replaced, lineage and all), each of which can itself be cut off and run again.
 */

const A = "# A's config\nhouses: {}\n";
const B = "# B's config\nhouses: {}\n";
const LINEAGE = "run-00000000-0000-4000-8000-000000000001\n";

/** The database at `path` holding `who` (a WAL database, as the daemon leaves one). */
function database(path: string, who: string): void {
  const db = new Database(path);
  db.run("PRAGMA journal_mode = WAL");
  db.run("CREATE TABLE IF NOT EXISTS who (name TEXT)");
  db.run("DELETE FROM who");
  db.run("INSERT INTO who VALUES (?)", [who]);
  db.close();
}
const whoIn = (path: string) => { const db = new Database(path, { readonly: true }); try { return db.query<{ name: string }, []>("SELECT name FROM who").get()?.name; } finally { db.close(); } };
const sidecars = (path: string) => ["-wal", "-shm", "-journal"].filter((suffix) => existsSync(`${path}${suffix}`));

/**
 * A Household now at A (config A, database A with its side files, approval lineage), with a paired backup of B taken
 * before (`P`, a plugin upgrade's); `configless`: B had no config yet.
 */
function scene({ configless = false } = {}) {
  const configDir = tempDir(), stateDir = tempDir();
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: configDir, HOUSEHOLD_STATE_DIR: stateDir });
  if (!configless) replaceConfigWhole(paths.configFile, new TextEncoder().encode(B));
  database(paths.database, "B");
  const P = basename(backUpDatabase(paths, "plugin-test", new Date("2026-12-01T00:00:00Z")));
  replaceConfigWhole(paths.configFile, new TextEncoder().encode(A));
  database(paths.database, "A");
  writeFileSync(approvalRunFile(stateDir), LINEAGE);
  return { paths, P, configDir, stateDir };
}

/** Runs the restore (or its abandon) in a process of its own, killed right after `step`: how it ended. */
async function killed(verb: "restore" | "abandon", paths: Paths, backup: string, step: RestoreStep | "-", databaseOnly = false): Promise<string> {
  const proc = Bun.spawn(["bun", join(import.meta.dir, "restore-killed.ts"), verb, join(paths.configFile, ".."), paths.stateDir, backup, databaseOnly ? "1" : "0", step], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return proc.signalCode === null ? out.trim() : String(proc.signalCode);
}

const fails = (work: () => unknown) => { try { work(); } catch (error) { return (error as Error).message; } throw new Error("did not fail"); };
const failsAsync = async (work: () => Promise<unknown>) => { try { await work(); } catch (error) { return (error as Error).message; } throw new Error("did not fail"); };

/** Everything else refuses while a restore is not finished. */
function blocked(stateDir: string, words: string): void {
  expect(fails(() => refuseStartForBackup(stateDir))).toContain(words);
  expect(fails(() => refuseMigrationForBackup(stateDir))).toContain(words);
  for (const kind of ["export", "import", "parked"] as const) expect(fails(() => takeBackupLock(stateDir, kind))).toContain(words);
  expect(backupFindings(stateDir)[0]).toEqual({ ok: false, text: expect.stringContaining(words) });
}

/** The Household as the backup's pair (B) left it: its bytes, no side files of A's database, no lineage, no marker. */
function isB(paths: Paths, { configless = false } = {}): void {
  if (configless) expect(existsSync(paths.configFile)).toBe(false);
  else expect(readFileSync(paths.configFile, "utf8")).toBe(B);
  expect(sidecars(paths.database)).toEqual([]);
  expect(whoIn(paths.database)).toBe("B");
  expect(existsSync(approvalRunFile(paths.stateDir))).toBe(false);
  expect(readRestoreMarker(paths.stateDir)).toBeUndefined();
}

/** The Household as it was before the restore (A): the config's very bytes, A's records, its lineage back. */
function isA(paths: Paths): void {
  expect(readFileSync(paths.configFile, "utf8")).toBe(A);
  expect(sidecars(paths.database)).toEqual([]);
  expect(whoIn(paths.database)).toBe("A");
  expect(readFileSync(approvalRunFile(paths.stateDir), "utf8")).toBe(LINEAGE);
  expect(readRestoreMarker(paths.stateDir)).toBeUndefined();
}

const INSIDE: RestoreStep[] = ["marker", "config-temp", "config-count", "config", "database-temp", "sidecars", "database", "lineage"];

for (const step of INSIDE) {
  test(`restore killed after ${step}: everything else refuses; run again it installs the backup's pair, abandoned the pair it replaced`, async () => {
    for (const recovery of ["rerun", "abandon"] as const) {
      const { paths, P, stateDir } = scene();
      expect(await killed("restore", paths, P, step)).toBe("SIGKILL");
      expect(readRestoreMarker(stateDir)).toEqual({ marker: expect.objectContaining({ backup: P, lineage: "reset" }) });
      blocked(stateDir, `the restore of migration backup ${P} did not finish`);
      if (recovery === "rerun") {
        expect(restoreMigrationBackup({ paths }, P)).toEqual(expect.objectContaining({ resumed: true }));
        isB(paths);
      } else {
        abandonMigrationRestore({ paths });
        isA(paths);
      }
      // Nothing of a private copy left beside either file; nothing refuses any more.
      expect(readdirSync(join(paths.configFile, "..")).filter((name) => name.includes(".restore-"))).toEqual([]);
      expect(readdirSync(stateDir).filter((name) => name.includes(".restore-"))).toEqual([]);
      refuseStartForBackup(stateDir);
    }
  });
}

test("killed before the marker (making the pre-restore pair, or with it made): nothing changed, nothing refuses; a partial backup is never listed and goes at the next sweep", async () => {
  const partial = scene();
  expect(await killed("restore", partial.paths, partial.P, "pre-restore-partial")).toBe("SIGKILL");
  expect(listBackups(partial.paths).map((each) => each.name)).toEqual([partial.P]);
  expect(readdirSync(backupsDir(partial.paths)).filter((name) => name.endsWith(".partial"))).toHaveLength(1);
  refuseStartForBackup(partial.stateDir);
  expect(readFileSync(partial.paths.configFile, "utf8")).toBe(A);
  expect(whoIn(partial.paths.database)).toBe("A");
  backUpBeforeMigrating(partial.paths);
  expect(readdirSync(backupsDir(partial.paths)).filter((name) => name.startsWith("."))).toEqual([]);

  const made = scene();
  expect(await killed("restore", made.paths, made.P, "pre-restore")).toBe("SIGKILL");
  expect(listBackups(made.paths).map((each) => each.kind)).toEqual(["pre-restore", "plugin"]);
  expect(readRestoreMarker(made.stateDir)).toBeUndefined();
  refuseStartForBackup(made.stateDir);
  expect(readFileSync(made.paths.configFile, "utf8")).toBe(A);
  expect(readFileSync(approvalRunFile(made.stateDir), "utf8")).toBe(LINEAGE);
  // Done, the restore is committed: there is nothing to abandon, and a restore after it is a new one.
  restoreMigrationBackup({ paths: made.paths }, made.P);
  isB(made.paths);
  expect(fails(() => abandonMigrationRestore({ paths: made.paths }))).toBe("no migration restore was cut off: nothing to abandon");
});

test("a rerun killed again at each of its own steps is run again to the end", async () => {
  for (const step of INSIDE.filter((each) => each !== "marker")) {
    const { paths, P } = scene();
    expect(await killed("restore", paths, P, "config")).toBe("SIGKILL");
    expect([step, await killed("restore", paths, P, step)]).toEqual([step, "SIGKILL"]);
    restoreMigrationBackup({ paths }, P);
    isB(paths);
  }
});

test("an abandon killed at each of its steps is run again to the end; once it names the old pair, the restore itself is refused; a rerun cut off can still be abandoned", async () => {
  for (const step of ["abandon-marker", ...INSIDE.filter((each) => each !== "marker")] as RestoreStep[]) {
    const { paths, P } = scene();
    expect(await killed("restore", paths, P, "database")).toBe("SIGKILL");
    expect([step, await killed("abandon", paths, P, step)]).toEqual([step, "SIGKILL"]);
    blocked(paths.stateDir, "an abandon of a migration restore did not finish");
    expect(fails(() => restoreMigrationBackup({ paths }, P))).toContain("an abandon of a restore did not finish");
    abandonMigrationRestore({ paths });
    isA(paths);
  }
  const { paths, P } = scene();
  expect(await killed("restore", paths, P, "config")).toBe("SIGKILL");
  expect(await killed("restore", paths, P, "database-temp")).toBe("SIGKILL");
  abandonMigrationRestore({ paths });
  isA(paths);
});

test("GPT's two kills: B installed, then an abandon cut off after A's config: a config of one pair beside a database of the other, and nothing exports, imports, migrates, inspects, parks or starts on it; a mark that cannot be read blocks the same", async () => {
  for (const malformed of [false, true]) {
    const { paths, P, stateDir } = scene();
    expect(await killed("restore", paths, P, "lineage")).toBe("SIGKILL");
    expect(await killed("abandon", paths, P, "config")).toBe("SIGKILL");
    expect([readFileSync(paths.configFile, "utf8"), whoIn(paths.database)]).toEqual([A, "B"]); // mixed, live
    if (malformed) writeFileSync(restoreMarkerFile(stateDir), "{ not a mark");
    const words = malformed ? "cannot be read" : "an abandon of a migration restore did not finish";
    blocked(stateDir, words);
    const runtime = new FakeRuntime();
    const archive = join(tempDir(), "mixed.tar.gz");
    expect(await failsAsync(() => exportHousehold({ paths, runtime, log: () => {} }, archive))).toContain(words);
    expect(await failsAsync(() => importHousehold({ paths, runtime, log: () => {} }, archive, { force: true }))).toContain(words);
    expect(await failsAsync(() => runMigrate(paths, "migrate", [], {}))).toContain(words);
    expect(await failsAsync(() => runMigrate(paths, "migrate", ["apply"], {}))).toContain(words);
    const found = await doctor({ paths, config: undefined as never, run: async () => ({ ok: false, stdout: "", stderr: "" }) });
    expect(found[0]).toEqual({ ok: false, text: expect.stringContaining(words) });
    expect(existsSync(archive)).toBe(false);
    expect(readdirSync(join(archive, "..")).filter((name) => name.includes("partial"))).toEqual([]);
    expect(existsSync(join(stateDir, "backup-staging"))).toBe(false);
    if (malformed) {
      expect(fails(() => restoreMigrationBackup({ paths }, P))).toContain("cannot be read");
      expect(fails(() => abandonMigrationRestore({ paths }))).toContain("cannot be read");
    }
  }
});

test("a backup with no config: restoring it removes the config (a counted write); restoring what it replaced brings it back, counted again", () => {
  const { paths, P } = scene({ configless: true });
  const before = readConfigCount(paths.configFile);
  const { pre } = restoreMigrationBackup({ paths }, P);
  isB(paths, { configless: true });
  expect(readConfigCount(paths.configFile)).toBe(before + 1);
  restoreMigrationBackup({ paths }, pre);
  expect(readFileSync(paths.configFile, "utf8")).toBe(A);
  expect(whoIn(paths.database)).toBe("A");
  expect(readConfigCount(paths.configFile)).toBe(before + 2);
  // An explicit restore of a pre-restore backup resets the lineage as any restore does (only an abandon puts it back).
  expect(existsSync(approvalRunFile(paths.stateDir))).toBe(false);
});

/** An older Household's database-only copy of B, before a plugin upgrade. */
function olderDatabaseOnly(paths: Paths, stateOf: string): string {
  const name = "pre-migrate-20261101T000000Z-plugin-notes";
  mkdirSync(join(backupsDir(paths), name), { recursive: true });
  copyFileSync(join(backupsDir(paths), stateOf, "household.db"), join(backupsDir(paths), name, "household.db"));
  return name;
}

test("--database-only: an older database-only copy is refused without it, saying what it risks; with it only the database is installed, the config's bytes and count untouched; cut off, abandoned or run again with the same flag", async () => {
  const { paths, P } = scene();
  const older = olderDatabaseOnly(paths, P);
  expect(fails(() => restoreMigrationBackup({ paths }, older))).toContain(`holds only the database (an older Household's copy before a plugin upgrade); your config would stay as it is now, so a workspace or bot deleted and made again since then would see the old one's data (accounts, history). Run \`house migrate restore ${older} --database-only\``);
  expect(listBackups(paths).filter((each) => each.kind === "pre-restore")).toEqual([]);
  const count = readConfigCount(paths.configFile);
  expect(restoreMigrationBackup({ paths }, older, { databaseOnly: true })).toEqual(expect.objectContaining({ unverified: true, databaseOnly: true }));
  expect([readFileSync(paths.configFile, "utf8"), readConfigCount(paths.configFile), whoIn(paths.database)]).toEqual([A, count, "B"]);

  for (const step of ["database-temp", "sidecars", "database", "lineage"] as RestoreStep[]) {
    for (const recovery of ["rerun", "abandon"] as const) {
      const again = scene();
      const name = olderDatabaseOnly(again.paths, again.P);
      expect(await killed("restore", again.paths, name, step, true)).toBe("SIGKILL");
      expect(readFileSync(again.paths.configFile, "utf8")).toBe(A);
      expect(readRestoreMarker(again.stateDir)).toEqual({ marker: expect.objectContaining({ mode: "database-only" }) });
      expect(fails(() => restoreMigrationBackup({ paths: again.paths }, name))).toContain(`run \`house migrate restore ${name} --database-only\` again`);
      if (recovery === "rerun") {
        restoreMigrationBackup({ paths: again.paths }, name, { databaseOnly: true });
        expect([readFileSync(again.paths.configFile, "utf8"), whoIn(again.paths.database)]).toEqual([A, "B"]);
      } else {
        abandonMigrationRestore({ paths: again.paths });
        isA(again.paths);
      }
    }
  }
});

test("a restore cut off is run again only as it began: the same backup, mode and folders; a backup gone or changed since keeps everything blocked, saying where", async () => {
  const { paths, P, stateDir, configDir } = scene();
  expect(await killed("restore", paths, P, "config")).toBe("SIGKILL");
  const other = basename(backUpDatabase(paths, "plugin-other", new Date("2026-12-02T00:00:00Z")));
  expect(fails(() => restoreMigrationBackup({ paths }, other))).toContain(`the restore of ${P} did not finish: run \`house migrate restore ${P}\` again`);
  expect(fails(() => restoreMigrationBackup({ paths }, P, { databaseOnly: true }))).toContain(`run \`house migrate restore ${P}\` again`);
  const elsewhere = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: stateDir });
  expect(fails(() => restoreMigrationBackup({ paths: elsewhere }, P))).toContain(`into ${join(realpathSync(configDir), "household.yaml")}`);
  expect(fails(() => abandonMigrationRestore({ paths: elsewhere }))).toContain("run the abandon with that config and state folder");
  // Its database changed since the restore began: refused, the marker kept.
  writeFileSync(join(backupsDir(paths), P, "household.db"), "not the copy");
  expect(fails(() => restoreMigrationBackup({ paths }, P))).toContain(`has a household.db that changed since it was taken`);
  blocked(stateDir, "did not finish");
  // Gone: refused, saying where it was.
  rmSync(join(backupsDir(paths), P), { recursive: true });
  expect(fails(() => restoreMigrationBackup({ paths }, P))).toContain(`no migration backup '${P}'`);
  blocked(stateDir, "did not finish");
  // The pre-restore pair is still whole: the abandon puts back what was there.
  abandonMigrationRestore({ paths });
  isA(paths);
});

test("refused before anything changes: a config that is a link, a damaged write count, a paired backup missing, holding more, or with a proof missing, unreadable or wrong (with --database-only too), an older config-only one", () => {
  const nothingNew = (paths: Paths) => expect(listBackups(paths).filter((each) => each.kind === "pre-restore")).toEqual([]);
  const linked = scene();
  const real = join(tempDir(), "real.yaml");
  writeFileSync(real, A);
  rmSync(linked.paths.configFile);
  symlinkSync(real, linked.paths.configFile);
  expect(fails(() => restoreMigrationBackup({ paths: linked.paths }, linked.P))).toContain("is a link: a restore replaces the file itself");
  nothingNew(linked.paths);

  const counted = scene();
  writeFileSync(countFileOf(counted.paths.configFile), "many");
  expect(fails(() => restoreMigrationBackup({ paths: counted.paths }, counted.P))).toContain("is damaged");
  nothingNew(counted.paths);

  const cases: [string, (dir: string) => void, string][] = [
    ["missing", (dir) => rmSync(join(dir, "household.yaml")), "does not hold what its pair.json lists"],
    ["extra", (dir) => writeFileSync(join(dir, "notes.txt"), "x"), "does not hold what its pair.json lists"],
    ["no proof", (dir) => rmSync(join(dir, "pair.json")), "has no pair.json: it is not a whole backup"],
    ["bad proof", (dir) => writeFileSync(join(dir, "pair.json"), "{}"), "has a pair.json that cannot be read (not a proof Household writes)"],
    ["wrong digest", (dir) => writeFileSync(join(dir, "household.yaml"), "changed\n"), "has a household.yaml that changed since it was taken"],
  ];
  for (const [what, change, words] of cases) {
    for (const databaseOnly of [false, true]) {
      const { paths, P } = scene();
      change(join(backupsDir(paths), P));
      expect([what, fails(() => restoreMigrationBackup({ paths }, P, { databaseOnly }))]).toEqual([what, expect.stringContaining(words)]);
      nothingNew(paths);
      expect(readFileSync(paths.configFile, "utf8")).toBe(A);
    }
  }
  const { paths } = scene();
  mkdirSync(join(backupsDir(paths), "pre-migrate-20261101T000000Z"));
  writeFileSync(join(backupsDir(paths), "pre-migrate-20261101T000000Z", "household.yaml"), B);
  for (const databaseOnly of [false, true]) expect(fails(() => restoreMigrationBackup({ paths }, "pre-migrate-20261101T000000Z", { databaseOnly }))).toContain("holds the config alone, with no database to go with it");
  nothingNew(paths);
});

test("an older Household's two-file backup is restored, said as not checked as a pair", () => {
  const { paths, P } = scene();
  const name = "pre-migrate-20261101T000000Z";
  mkdirSync(join(backupsDir(paths), name));
  for (const file of ["household.yaml", "household.db"]) copyFileSync(join(backupsDir(paths), P, file), join(backupsDir(paths), name, file));
  expect(restoreMigrationBackup({ paths }, name)).toEqual(expect.objectContaining({ unverified: true, databaseOnly: false }));
  isB(paths);
});

test("private copies a crash left beside the config and the database go before the next restore installs, and at a start's check", async () => {
  const { paths, P, configDir, stateDir } = scene();
  expect(await killed("restore", paths, P, "config-temp")).toBe("SIGKILL");
  expect(readdirSync(configDir).filter((name) => name.includes(".restore-"))).toHaveLength(1);
  restoreMigrationBackup({ paths }, P);
  expect(readdirSync(configDir).filter((name) => name.includes(".restore-"))).toEqual([]);
  // One left with no restore marked (a copy made, the process gone before the marker): a start sweeps it.
  writeFileSync(join(stateDir, ".household.db.restore-0123456789abcdef"), "left");
  const { sweepRestoreTemporaries } = await import("../../src/app/migrate-restore");
  sweepRestoreTemporaries(paths);
  expect(lstatSync(join(stateDir, ".household.db.restore-0123456789abcdef"), { throwIfNoEntry: false })).toBeUndefined();
});
