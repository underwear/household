import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { abandonMigrationRestore, restoreMigrationBackup, sweepRestoreTemporaries, type RestoreStep } from "../../src/app/migrate-restore";
import { abandonImport, backupFindings, refuseMigrationForBackup, refuseStartForBackup, takeBackupLock } from "../../src/app/backup-guard";
import { backUpBeforeMigrating, backUpDatabase, backupsDir, listBackups } from "../../src/app/migrations";
import { exportHousehold } from "../../src/app/export";
import { importHousehold } from "../../src/app/import";
import { doctor } from "../../src/app/doctor";
import { runMigrate } from "../../src/cli/migrate";
import { approvalRunFile } from "../../src/infra/approval-store";
import { countFileOf, readConfigCount, replaceConfigWhole } from "../../src/infra/config-count";
import { holdInstanceLock } from "../../src/infra/instance-lock";
import { sha256File } from "../../src/infra/pair-snapshot";
import { resolvePaths, type Paths } from "../../src/infra/paths";
import { readRestoreMarker, restoreMarkerFile, type RestoreMarker } from "../../src/infra/restore-marker";
import { tempDir } from "../helpers";
import { FakeRuntime } from "./fake-runtime";

/*
 * pairs-design-v3.md §4 and §9: a migration restore installs one verified pair under a marker; a crash at any step
 * between the marker and its removal blocks everything else until the restore is run again (the backup's pair) or
 * abandoned (the pair it replaced, lineage and all), each of which can itself be cut off and run again. Every kill is a
 * real SIGKILL of a process of its own (`restore-killed.ts`), right after the step it names; what each step left is
 * checked at the kill, by bytes, before anything opens the database.
 */

const A = "# A's config\nhouses: {}\n";
const B = "# B's config\nhouses: {}\n";
const LINEAGE = "run-00000000-0000-4000-8000-000000000001\n";
const SIDES = ["-wal", "-shm", "-journal"];

/** The database at `path` holding `who` (a WAL database, as the daemon leaves one); `big`: more than one copy chunk. */
function database(path: string, who: string, { big = false } = {}): void {
  const db = new Database(path);
  db.run("PRAGMA journal_mode = WAL");
  db.run("CREATE TABLE IF NOT EXISTS who (name TEXT, padding BLOB)");
  db.run("DELETE FROM who");
  db.run("INSERT INTO who VALUES (?, ?)", [who, big ? new Uint8Array(3 * 1024 * 1024).fill(7) : null]);
  db.close();
}
const whoIn = (path: string) => { const db = new Database(path, { readonly: true }); try { return db.query<{ name: string }, []>("SELECT name FROM who").get()?.name; } finally { db.close(); } };
const sidecars = (path: string) => SIDES.filter((suffix) => existsSync(`${path}${suffix}`));
const proofOf = (paths: Paths, name: string) => JSON.parse(readFileSync(join(backupsDir(paths), name, "pair.json"), "utf8")) as { config: { sha256?: string }; database: { sha256?: string }; lineage?: { sha256?: string } };
const temporaries = (destination: string) => readdirSync(dirname(destination)).filter((name) => name.startsWith(`.${basename(destination)}.restore-`)).map((name) => join(dirname(destination), name));
const mode = (path: string) => statSync(path).mode & 0o777;

/**
 * A Household now at A (config A, database A, approval lineage), with a paired backup of B taken before (`P`, a plugin
 * upgrade's); `configless`: B had no config yet; `big`: B's database is larger than one copy chunk.
 */
function scene({ configless = false, big = false } = {}) {
  const configDir = tempDir(), stateDir = tempDir();
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: configDir, HOUSEHOLD_STATE_DIR: stateDir });
  if (!configless) replaceConfigWhole(paths.configFile, new TextEncoder().encode(B));
  database(paths.database, "B", { big });
  const P = basename(backUpDatabase(paths, "plugin-test", new Date("2026-12-01T00:00:00Z")));
  replaceConfigWhole(paths.configFile, new TextEncoder().encode(A));
  database(paths.database, "A");
  writeFileSync(approvalRunFile(stateDir), LINEAGE);
  return { paths, P, configDir, stateDir };
}

/** Runs the restore (or its abandon) in a process of its own, under the daemon's lock, killed right after `killAt`: how it ended. */
async function killed(paths: Paths, run: { verb?: "restore" | "abandon"; backup?: string; killAt: string; databaseOnly?: boolean; seed?: boolean; record?: string }): Promise<string> {
  const proc = Bun.spawn(["bun", join(import.meta.dir, "restore-killed.ts"), JSON.stringify({ verb: "restore", ...run, configDir: dirname(paths.configFile), stateDir: paths.stateDir })], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return proc.signalCode === null ? out.trim() : String(proc.signalCode);
}

const fails = (work: () => unknown) => { try { work(); } catch (error) { return (error as Error).message; } throw new Error("did not fail"); };
const failsAsync = async (work: () => Promise<unknown>) => { try { await work(); } catch (error) { return (error as Error).message; } throw new Error("did not fail"); };
const markerOf = (stateDir: string): RestoreMarker => { const there = readRestoreMarker(stateDir); if (!there || !("marker" in there)) throw new Error("no marker"); return there.marker; };

/** Everything else refuses while a restore is not finished, entry points of the library included. */
function blocked(stateDir: string, words: string): void {
  expect(fails(() => refuseStartForBackup(stateDir))).toContain(words);
  expect(fails(() => refuseMigrationForBackup(stateDir))).toContain(words);
  for (const kind of ["export", "import", "parked"] as const) expect(fails(() => takeBackupLock(stateDir, kind))).toContain(words);
  expect(fails(() => abandonImport(stateDir, () => {}))).toContain(words);
  expect(backupFindings(stateDir)[0]).toEqual({ ok: false, text: expect.stringContaining(words) });
}

/** The Household as the backup's pair (B) left it, by bytes before any open, then read. */
function isB(paths: Paths, P: string, { configless = false } = {}): void {
  if (configless) expect(existsSync(paths.configFile)).toBe(false);
  else expect(readFileSync(paths.configFile, "utf8")).toBe(B);
  expect(sidecars(paths.database)).toEqual([]);
  expect(sha256File(paths.database)).toBe(proofOf(paths, P).database.sha256!);
  expect([...temporaries(paths.configFile), ...temporaries(paths.database)]).toEqual([]);
  expect(existsSync(approvalRunFile(paths.stateDir))).toBe(false);
  expect(readRestoreMarker(paths.stateDir)).toBeUndefined();
  expect([mode(paths.database), configless ? 0o600 : mode(paths.configFile)]).toEqual([0o600, 0o600]);
  expect(whoIn(paths.database)).toBe("B");
}

/** The Household as it was before the restore (A): the config's very bytes, the pre-restore copy's database, its lineage back. */
function isA(paths: Paths, Q: string): void {
  expect(readFileSync(paths.configFile, "utf8")).toBe(A);
  expect(sidecars(paths.database)).toEqual([]);
  expect(sha256File(paths.database)).toBe(proofOf(paths, Q).database.sha256!);
  expect([...temporaries(paths.configFile), ...temporaries(paths.database)]).toEqual([]);
  expect(readFileSync(approvalRunFile(paths.stateDir), "utf8")).toBe(LINEAGE);
  expect(readRestoreMarker(paths.stateDir)).toBeUndefined();
  expect(whoIn(paths.database)).toBe("A");
}

/** What each step leaves, at a kill right after it (side files seeded after the pre-restore copy). */
const LEFT: Record<string, { config: "A" | "B"; database: "old" | "P"; sides: boolean; counted: boolean; configCopy: boolean; databaseCopy: boolean; lineage: boolean }> = {
  marker: { config: "A", database: "old", sides: true, counted: false, configCopy: false, databaseCopy: false, lineage: true },
  "config-temp": { config: "A", database: "old", sides: true, counted: false, configCopy: true, databaseCopy: false, lineage: true },
  "config-count": { config: "A", database: "old", sides: true, counted: true, configCopy: true, databaseCopy: false, lineage: true },
  config: { config: "B", database: "old", sides: true, counted: true, configCopy: false, databaseCopy: false, lineage: true },
  "database-temp": { config: "B", database: "old", sides: true, counted: true, configCopy: false, databaseCopy: true, lineage: true },
  sidecars: { config: "B", database: "old", sides: false, counted: true, configCopy: false, databaseCopy: true, lineage: true },
  database: { config: "B", database: "P", sides: false, counted: true, configCopy: false, databaseCopy: false, lineage: true },
  lineage: { config: "B", database: "P", sides: false, counted: true, configCopy: false, databaseCopy: false, lineage: false },
};
const INSIDE = Object.keys(LEFT) as RestoreStep[];

/**
 * Checks what `step` left (see LEFT), by bytes: the config, the database (the very bytes it had once the pre-restore copy
 * was taken, `liveAfterQ`, until it is replaced by P's), its side files, the count, the private copies, the lineage's
 * exact bytes until it goes.
 */
function leftBy(paths: Paths, P: string, step: string, countBefore: number, liveAfterQ: string): void {
  const left = LEFT[step]!;
  const proof = proofOf(paths, P);
  expect([step, readFileSync(paths.configFile, "utf8")]).toEqual([step, left.config === "A" ? A : B]);
  expect([step, sha256File(paths.database)]).toEqual([step, left.database === "P" ? proof.database.sha256! : liveAfterQ]);
  expect([step, sidecars(paths.database).map((suffix) => readFileSync(`${paths.database}${suffix}`, "utf8"))]).toEqual([step, left.sides ? SIDES.map((suffix) => `seeded${suffix}`) : []]);
  expect([step, readConfigCount(paths.configFile)]).toEqual([step, countBefore + (left.counted ? 1 : 0)]);
  const copies = (destination: string, sha: string | undefined, there: boolean) => {
    const found = temporaries(destination);
    expect([step, found.length]).toEqual([step, there ? 1 : 0]);
    for (const copy of found) expect([step, sha256File(copy), mode(copy)]).toEqual([step, sha!, 0o600]);
  };
  copies(paths.configFile, proof.config.sha256, left.configCopy);
  copies(paths.database, proof.database.sha256, left.databaseCopy);
  expect([step, existsSync(approvalRunFile(paths.stateDir)) ? readFileSync(approvalRunFile(paths.stateDir), "utf8") : undefined]).toEqual([step, left.lineage ? LINEAGE : undefined]);
  expect(readRestoreMarker(paths.stateDir)).toEqual({ marker: expect.objectContaining({ backup: P, lineage: "reset" }) });
}

for (const step of INSIDE) {
  test(`restore killed after ${step}: it left exactly that; everything else refuses; run again it installs the backup's pair, abandoned the pair it replaced`, async () => {
    for (const recovery of ["rerun", "abandon"] as const) {
      const { paths, P, stateDir } = scene();
      const count = readConfigCount(paths.configFile);
      const record = join(tempDir(), "live.sha");
      expect(await killed(paths, { backup: P, killAt: step, seed: true, record })).toBe("SIGKILL");
      leftBy(paths, P, step, count, readFileSync(record, "utf8"));
      const Q = markerOf(stateDir).pre;
      blocked(stateDir, `the restore of migration backup ${P} did not finish`);
      if (recovery === "rerun") {
        expect(restoreMigrationBackup({ paths }, P)).toEqual(expect.objectContaining({ resumed: true, pre: Q }));
        isB(paths, P);
      } else {
        abandonMigrationRestore({ paths });
        isA(paths, Q);
      }
      refuseStartForBackup(stateDir);
    }
  });
}

test("killed before the marker (making the pre-restore pair, or with it made): nothing changed, nothing refuses; a partial backup is never listed and goes at the next sweep", async () => {
  const partial = scene();
  expect(await killed(partial.paths, { backup: partial.P, killAt: "pre-restore-partial" })).toBe("SIGKILL");
  expect(listBackups(partial.paths).map((each) => each.name)).toEqual([partial.P]);
  expect(readdirSync(backupsDir(partial.paths)).filter((name) => name.endsWith(".partial"))).toHaveLength(1);
  refuseStartForBackup(partial.stateDir);
  expect(readFileSync(partial.paths.configFile, "utf8")).toBe(A);
  expect(whoIn(partial.paths.database)).toBe("A");
  backUpBeforeMigrating(partial.paths);
  expect(readdirSync(backupsDir(partial.paths)).filter((name) => name.startsWith("."))).toEqual([]);

  const made = scene();
  expect(await killed(made.paths, { backup: made.P, killAt: "pre-restore" })).toBe("SIGKILL");
  expect(listBackups(made.paths).map((each) => each.kind)).toEqual(["pre-restore", "plugin"]);
  expect(readRestoreMarker(made.stateDir)).toBeUndefined();
  refuseStartForBackup(made.stateDir);
  expect(readFileSync(made.paths.configFile, "utf8")).toBe(A);
  expect(readFileSync(approvalRunFile(made.stateDir), "utf8")).toBe(LINEAGE);
  restoreMigrationBackup({ paths: made.paths }, made.P);
  isB(made.paths, made.P);
}, 60_000);

test("killed right after the marker is removed: the restore is committed; nothing to abandon, and restoring again is a new restore with a pre-restore copy of its own", async () => {
  const { paths, P } = scene();
  expect(await killed(paths, { backup: P, killAt: "done", seed: true })).toBe("SIGKILL");
  isB(paths, P);
  expect(fails(() => abandonMigrationRestore({ paths }))).toBe("no migration restore was cut off: nothing to abandon");
  const before = listBackups(paths).filter((each) => each.kind === "pre-restore").map((each) => each.name);
  const again = restoreMigrationBackup({ paths, now: () => new Date("2026-12-09T00:00:00Z") }, P);
  expect(again.resumed).toBe(false);
  expect(before).not.toContain(again.pre);
  isB(paths, P);
}, 60_000);

test("killed midway through copying the database (a partial private copy): blocked; run again the copy is made anew and the backup's pair installed", async () => {
  const { paths, P, stateDir } = scene({ big: true });
  expect(await killed(paths, { backup: P, killAt: "database-copying" })).toBe("SIGKILL");
  const [copy] = temporaries(paths.database);
  expect(statSync(copy!).size).toBeLessThan(statSync(join(backupsDir(paths), P, "household.db")).size);
  expect(mode(copy!)).toBe(0o600);
  blocked(stateDir, "did not finish");
  restoreMigrationBackup({ paths }, P);
  isB(paths, P);
}, 60_000);

test("a rerun killed again at each of its own steps keeps the marker and the first pre-restore copy: run again it installs the backup, abandoned that first copy", async () => {
  const second: string[] = ["config-copying", "config-temp", "config-count", "config", "database-copying", "database-temp", "sidecars", "database", "lineage", "done"];
  for (const step of second) {
    for (const recovery of ["rerun", "abandon"] as const) {
      const { paths, P, stateDir } = scene();
      expect(await killed(paths, { backup: P, killAt: "config", seed: true })).toBe("SIGKILL");
      const Q = markerOf(stateDir).pre;
      expect([step, await killed(paths, { backup: P, killAt: step })]).toEqual([step, "SIGKILL"]);
      if (step === "done") {
        isB(paths, P);
        continue;
      }
      expect([step, markerOf(stateDir).pre, markerOf(stateDir).lineage]).toEqual([step, Q, "reset"]);
      expect(listBackups(paths).filter((each) => each.kind === "pre-restore").map((each) => each.name)).toEqual([Q]);
      if (recovery === "rerun") {
        expect(restoreMigrationBackup({ paths }, P).resumed).toBe(true);
        isB(paths, P);
      } else {
        abandonMigrationRestore({ paths });
        isA(paths, Q);
      }
    }
  }
}, 60_000);

test("an abandon killed at each of its steps is run again to the end; once it names the old pair, the restore itself stays refused; a rerun cut off can still be abandoned", async () => {
  for (const step of ["abandon-marker", "config-copying", "config-temp", "config-count", "config", "database-copying", "database-temp", "sidecars", "database", "lineage", "done"]) {
    const { paths, P, stateDir } = scene();
    expect(await killed(paths, { backup: P, killAt: "database", seed: true })).toBe("SIGKILL");
    const Q = markerOf(stateDir).pre;
    expect([step, await killed(paths, { verb: "abandon", killAt: step })]).toEqual([step, "SIGKILL"]);
    if (step === "done") {
      isA(paths, Q);
      continue;
    }
    blocked(stateDir, "an abandon of a migration restore did not finish");
    expect(fails(() => restoreMigrationBackup({ paths }, P))).toContain("an abandon of a restore did not finish");
    expect(await killed(paths, { backup: P, killAt: "-" })).toContain("an abandon of a restore did not finish");
    abandonMigrationRestore({ paths });
    isA(paths, Q);
  }
  const { paths, P, stateDir } = scene();
  expect(await killed(paths, { backup: P, killAt: "config" })).toBe("SIGKILL");
  const Q = markerOf(stateDir).pre;
  expect(await killed(paths, { backup: P, killAt: "database-temp" })).toBe("SIGKILL");
  abandonMigrationRestore({ paths });
  isA(paths, Q);
}, 60_000);

test("H1: restoring the oldest of a full pool of pre-restore copies keeps it while the new one is made (counted among the five); killed just after, or around a prune, nothing chosen is lost", async () => {
  /** A Household with five pre-restore copies (five restores of P), now at B; its oldest copy holds A. */
  const fullPool = () => {
    const at = scene();
    for (let day = 2; day <= 6; day++) restoreMigrationBackup({ paths: at.paths, now: () => new Date(`2026-12-0${day}T00:00:00Z`) }, at.P);
    const pool = listBackups(at.paths).filter((each) => each.kind === "pre-restore").map((each) => each.name);
    expect(pool).toHaveLength(5);
    return { ...at, oldest: pool.at(-1)!, pool };
  };
  const whole = (paths: Paths, name: string) => {
    const proof = proofOf(paths, name);
    expect(sha256File(join(backupsDir(paths), name, "household.db"))).toBe(proof.database.sha256!);
    expect(sha256File(join(backupsDir(paths), name, "household.yaml"))).toBe(proof.config.sha256!);
  };

  const done = fullPool();
  const restored = restoreMigrationBackup({ paths: done.paths, now: () => new Date("2026-12-10T00:00:00Z") }, done.oldest);
  expect(readFileSync(done.paths.configFile, "utf8")).toBe(A);
  expect(whoIn(done.paths.database)).toBe("A");
  const after = listBackups(done.paths).filter((each) => each.kind === "pre-restore").map((each) => each.name);
  expect(after).toEqual([restored.pre, ...done.pool.slice(0, 3), done.oldest]);
  for (const name of [restored.pre, done.oldest]) whole(done.paths, name);

  const published = fullPool();
  expect(await killed(published.paths, { backup: published.oldest, killAt: "pre-restore" })).toBe("SIGKILL");
  whole(published.paths, published.oldest);
  expect(readRestoreMarker(published.stateDir)).toBeUndefined();
  restoreMigrationBackup({ paths: published.paths, now: () => new Date("2026-12-11T00:00:00Z") }, published.oldest);
  expect(readFileSync(published.paths.configFile, "utf8")).toBe(A);

  for (const recovery of ["rerun", "abandon"] as const) {
    const cut = fullPool();
    expect(await killed(cut.paths, { backup: cut.oldest, killAt: "config" })).toBe("SIGKILL");
    const Q = markerOf(cut.stateDir).pre;
    whole(cut.paths, cut.oldest);
    whole(cut.paths, Q);
    if (recovery === "rerun") {
      restoreMigrationBackup({ paths: cut.paths }, cut.oldest);
      expect([readFileSync(cut.paths.configFile, "utf8"), whoIn(cut.paths.database)]).toEqual([A, "A"]);
    } else {
      abandonMigrationRestore({ paths: cut.paths });
      expect([readFileSync(cut.paths.configFile, "utf8"), whoIn(cut.paths.database)]).toEqual([B, "B"]);
    }
  }

  // Around the one prune: before its rename the victim is whole and listed; after it, only it is gone.
  const before = fullPool();
  expect(await killed(before.paths, { backup: before.oldest, killAt: "prune-before-rename" })).toBe("SIGKILL");
  expect(listBackups(before.paths).filter((each) => each.kind === "pre-restore").map((each) => each.name)).toEqual(expect.arrayContaining(before.pool));
  for (const name of before.pool) whole(before.paths, name);
  const renamed = fullPool();
  expect(await killed(renamed.paths, { backup: renamed.oldest, killAt: "prune-renamed" })).toBe("SIGKILL");
  const listed = listBackups(renamed.paths).map((each) => each.name);
  const victim = renamed.pool[3]!; // the oldest but the one being restored
  expect(listed).not.toContain(victim);
  for (const name of renamed.pool.filter((each) => each !== victim)) whole(renamed.paths, name);
  expect(listed).toContain(renamed.P);
  expect(readdirSync(backupsDir(renamed.paths)).filter((name) => name.startsWith(`.deleting-${victim}-`))).toHaveLength(1);
  restoreMigrationBackup({ paths: renamed.paths, now: () => new Date("2026-12-12T00:00:00Z") }, renamed.oldest);
  expect(readdirSync(backupsDir(renamed.paths)).filter((name) => name.startsWith("."))).toEqual([]);
}, 60_000);

test("GPT's two kills: B installed, then an abandon cut off after A's config: a config of one pair beside a database of the other, and nothing exports, imports, migrates, inspects, parks or starts on it, through the library or the CLI; a mark that cannot be read blocks the same", async () => {
  for (const malformed of [false, true]) {
    const { paths, P, stateDir, configDir } = scene();
    expect(await killed(paths, { backup: P, killAt: "lineage" })).toBe("SIGKILL");
    expect(await killed(paths, { verb: "abandon", killAt: "config" })).toBe("SIGKILL");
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
    // The commands themselves, as the owner runs them.
    const dirs = { HOUSEHOLD_CONFIG_DIR: configDir, HOUSEHOLD_STATE_DIR: stateDir };
    for (const args of [["export", archive], ["import", archive, "--force"], ["import", "--abandon", "--yes"], ["parked", "restore", "x"], ["migrate"], ["migrate", "apply"]]) {
      const ran = await house(dirs, ...args);
      expect([args.join(" "), ran.code, ran.err]).toEqual([args.join(" "), 1, expect.stringContaining(words)]);
    }
    const status = await house(dirs, "status");
    expect(status.out).toContain("daemon: down");
    expect(status.out).toContain(`restore: ${malformed ? "a migration restore did not finish" : "an abandon of a migration restore did not finish"}`);
    expect(existsSync(archive)).toBe(false);
    expect(readdirSync(dirname(archive)).filter((name) => name.includes("partial"))).toEqual([]);
    expect(existsSync(join(stateDir, "backup-staging"))).toBe(false);
    if (malformed) {
      expect(fails(() => restoreMigrationBackup({ paths }, P))).toContain("remove household.db-wal, household.db-shm and household.db-journal");
      expect(fails(() => abandonMigrationRestore({ paths }))).toContain("cannot be read");
    }
  }
}, 60_000);

const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
async function house(dirs: { HOUSEHOLD_CONFIG_DIR: string; HOUSEHOLD_STATE_DIR: string }, ...args: string[]) {
  const proc = Bun.spawn([process.execPath, cli, ...args], { env: { ...process.env, ...dirs }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

test("plain `house migrate` refuses while Household holds its lock, opening nothing; offline, a restore not finished refuses it before either store is opened (its side files as they were)", async () => {
  const running = scene();
  const db = sha256File(running.paths.database);
  const daemon = await holdInstanceLock(running.stateDir);
  try {
    expect(await failsAsync(() => runMigrate(running.paths, "migrate", [], {}))).toBe("Household is running: it migrated when it started; stop it first to see what a migration would run");
  } finally {
    daemon.release();
  }
  expect(sha256File(running.paths.database)).toBe(db);

  const { paths, P, stateDir } = scene();
  expect(await killed(paths, { backup: P, killAt: "marker" })).toBe("SIGKILL");
  // Real WAL frames beside the live database, held open meanwhile (a writer that has not checkpointed).
  const writer = new Database(paths.database);
  writer.run("PRAGMA wal_autocheckpoint = 0");
  writer.run("INSERT INTO who VALUES ('later', NULL)");
  const sides = sidecars(paths.database).map((suffix) => [suffix, sha256File(`${paths.database}${suffix}`)]);
  expect(sides.map(([suffix]) => suffix)).toContain("-wal");
  expect(await failsAsync(() => runMigrate(paths, "migrate", [], {}))).toContain("did not finish");
  expect(sidecars(paths.database).map((suffix) => [suffix, sha256File(`${paths.database}${suffix}`)])).toEqual(sides);
  writer.close();
  expect(readRestoreMarker(stateDir)).toEqual({ marker: expect.objectContaining({ backup: P }) });
}, 60_000);

test("a backup with no config: restoring it removes the config (a counted write), killed at the count or the removal and recovered either way; restoring what it replaced brings it back, counted again", async () => {
  for (const step of ["config-count", "config"] as RestoreStep[]) {
    for (const recovery of ["rerun", "abandon"] as const) {
      const { paths, P, stateDir } = scene({ configless: true });
      const count = readConfigCount(paths.configFile);
      expect(await killed(paths, { backup: P, killAt: step })).toBe("SIGKILL");
      expect([step, existsSync(paths.configFile), readConfigCount(paths.configFile)]).toEqual([step, step === "config-count", count + 1]);
      const Q = markerOf(stateDir).pre;
      if (recovery === "rerun") { restoreMigrationBackup({ paths }, P); isB(paths, P, { configless: true }); } else { abandonMigrationRestore({ paths }); isA(paths, Q); }
    }
  }
  const { paths, P } = scene({ configless: true });
  const before = readConfigCount(paths.configFile);
  const { pre } = restoreMigrationBackup({ paths }, P);
  isB(paths, P, { configless: true });
  expect(readConfigCount(paths.configFile)).toBe(before + 1);
  restoreMigrationBackup({ paths }, pre);
  expect(readFileSync(paths.configFile, "utf8")).toBe(A);
  expect(whoIn(paths.database)).toBe("A");
  expect(readConfigCount(paths.configFile)).toBe(before + 2);
  // An explicit restore of a pre-restore backup resets the lineage as any restore does (only an abandon puts it back).
  expect(existsSync(approvalRunFile(paths.stateDir))).toBe(false);
}, 60_000);

/** An older Household's database-only copy of `from`'s database, before a plugin upgrade. */
function olderDatabaseOnly(paths: Paths, from: string): string {
  const name = "pre-migrate-20261101T000000Z-plugin-notes";
  mkdirSync(join(backupsDir(paths), name), { recursive: true });
  copyFileSync(join(backupsDir(paths), from, "household.db"), join(backupsDir(paths), name, "household.db"));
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
      const before = readConfigCount(again.paths.configFile);
      expect(await killed(again.paths, { backup: name, killAt: step, databaseOnly: true, seed: true })).toBe("SIGKILL");
      expect([readFileSync(again.paths.configFile, "utf8"), readConfigCount(again.paths.configFile)]).toEqual([A, before]);
      const Q = markerOf(again.stateDir).pre;
      expect(markerOf(again.stateDir).mode).toBe("database-only");
      expect(fails(() => restoreMigrationBackup({ paths: again.paths }, name))).toContain(`run \`house migrate restore ${name} --database-only\` again`);
      if (recovery === "rerun") {
        restoreMigrationBackup({ paths: again.paths }, name, { databaseOnly: true });
        expect([readFileSync(again.paths.configFile, "utf8"), readConfigCount(again.paths.configFile)]).toEqual([A, before]);
        expect(sha256File(again.paths.database)).toBe(sha256File(join(backupsDir(again.paths), name, "household.db")));
        expect(sidecars(again.paths.database)).toEqual([]);
        expect(existsSync(approvalRunFile(again.stateDir))).toBe(false);
        expect(readRestoreMarker(again.stateDir)).toBeUndefined();
        expect(whoIn(again.paths.database)).toBe("B");
      } else {
        abandonMigrationRestore({ paths: again.paths });
        isA(again.paths, Q);
      }
    }
  }
}, 60_000);

test("a restore cut off is run again only as it began: the same backup, mode and folders; a backup gone or changed since keeps everything blocked, saying where and what to run", async () => {
  const { paths, P, stateDir, configDir } = scene();
  expect(await killed(paths, { backup: P, killAt: "config" })).toBe("SIGKILL");
  const other = basename(backUpDatabase(paths, "plugin-other", new Date("2026-12-02T00:00:00Z")));
  expect(fails(() => restoreMigrationBackup({ paths }, other))).toContain(`the restore of ${P} did not finish: run \`house migrate restore ${P}\` again`);
  expect(fails(() => restoreMigrationBackup({ paths }, P, { databaseOnly: true }))).toContain(`run \`house migrate restore ${P}\` again`);
  const elsewhere = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: stateDir });
  expect(fails(() => restoreMigrationBackup({ paths: elsewhere }, P))).toContain(`into ${join(realpathSync(configDir), "household.yaml")}`);
  expect(fails(() => abandonMigrationRestore({ paths: elsewhere }))).toContain("run the abandon with that config and state folder");
  const marked = readFileSync(restoreMarkerFile(stateDir), "utf8");
  writeFileSync(join(backupsDir(paths), P, "household.db"), "not the copy");
  const changed = fails(() => restoreMigrationBackup({ paths }, P));
  expect(changed).toContain("has a household.db that changed since it was taken: the restore is not finished");
  expect(changed).toContain(restoreMarkerFile(stateDir));
  expect(changed).toContain("`house migrate restore --abandon`");
  expect(readFileSync(restoreMarkerFile(stateDir), "utf8")).toBe(marked);
  rmSync(join(backupsDir(paths), P), { recursive: true });
  const gone = fails(() => restoreMigrationBackup({ paths }, P));
  expect(gone).toContain(`no migration backup '${P}' (${join(backupsDir(paths), P)}`);
  expect(gone).toContain("`house migrate restore --abandon`");
  blocked(stateDir, "did not finish");
  const Q = markerOf(stateDir).pre;
  abandonMigrationRestore({ paths });
  isA(paths, Q);
}, 60_000);

test("a rerun is bound to the bytes it began with: an older backup (no proof) whose database is swapped after the cut is refused, the marker kept", async () => {
  const { paths, P, stateDir } = scene();
  const name = "pre-migrate-20261101T000000Z";
  mkdirSync(join(backupsDir(paths), name));
  for (const file of ["household.yaml", "household.db"]) copyFileSync(join(backupsDir(paths), P, file), join(backupsDir(paths), name, file));
  expect(await killed(paths, { backup: name, killAt: "config" })).toBe("SIGKILL");
  const marked = readFileSync(restoreMarkerFile(stateDir), "utf8");
  const other = join(tempDir(), "other.db");
  database(other, "C");
  copyFileSync(other, join(backupsDir(paths), name, "household.db"));
  expect(fails(() => restoreMigrationBackup({ paths }, name))).toContain(`migration backup ${name} (${join(backupsDir(paths), name)}) is not what it was when the restore began: the restore is not finished`);
  expect(readFileSync(restoreMarkerFile(stateDir), "utf8")).toBe(marked);
  abandonMigrationRestore({ paths });
  expect(readFileSync(paths.configFile, "utf8")).toBe(A);
}, 60_000);

test("the marker is read as a whole: a pre-restore name that is not one, an abandon naming another backup, a link (dangling) or a folder in its place all block; a pre-restore copy changed or swapped since it was bound, or saying nothing of the lineage, refuses the abandon with the marker as it was", async () => {
  const mangle = async (change: (marker: Record<string, unknown>) => void) => {
    const { paths, P, stateDir } = scene();
    expect(await killed(paths, { backup: P, killAt: "config" })).toBe("SIGKILL");
    const marker = JSON.parse(readFileSync(restoreMarkerFile(stateDir), "utf8"));
    change(marker);
    writeFileSync(restoreMarkerFile(stateDir), JSON.stringify(marker));
    blocked(stateDir, "cannot be read");
    expect(fails(() => abandonMigrationRestore({ paths }))).toContain("cannot be read");
    return { paths, P };
  };
  await mangle((marker) => { marker.pre = marker.backup; });
  await mangle((marker) => { marker.pre = "paired-20261202T000000Z"; }); // a backup, but no pre-restore copy
  await mangle((marker) => { marker.lineage = "restore"; });
  // An abandon's record naming another backup than its pre-restore pair (its digests the pair's, as bound).
  await mangle((marker) => { marker.lineage = "restore"; marker.digests = { config: (marker.preDigests as Record<string, unknown>).config, database: (marker.preDigests as Record<string, unknown>).database }; });
  await mangle((marker) => { marker.mode = "database-only"; });
  for (const place of ["dangling", "folder"] as const) {
    const stateDir = tempDir();
    if (place === "dangling") symlinkSync(join(stateDir, "nowhere"), restoreMarkerFile(stateDir));
    else mkdirSync(restoreMarkerFile(stateDir));
    expect(fails(() => refuseStartForBackup(stateDir))).toContain("not a plain file");
  }

  for (const swap of ["database", "lineage", "proof without lineage"] as const) {
    const { paths, P, stateDir } = scene();
    expect(await killed(paths, { backup: P, killAt: "config" })).toBe("SIGKILL");
    const Q = markerOf(stateDir).pre;
    const dir = join(backupsDir(paths), Q);
    const proof = JSON.parse(readFileSync(join(dir, "pair.json"), "utf8"));
    if (swap === "database") { copyFileSync(join(backupsDir(paths), P, "household.db"), join(dir, "household.db")); proof.database = { sha256: sha256File(join(dir, "household.db")) }; }
    if (swap === "lineage") { writeFileSync(join(dir, "approvals.run"), "run-00000000-0000-4000-8000-000000000002\n"); proof.lineage = { sha256: sha256File(join(dir, "approvals.run")) }; }
    if (swap === "proof without lineage") { rmSync(join(dir, "approvals.run")); delete proof.lineage; }
    writeFileSync(join(dir, "pair.json"), JSON.stringify(proof)); // a proof that matches its folder: only the marker's binding tells
    const marked = readFileSync(restoreMarkerFile(stateDir), "utf8");
    const refusal = fails(() => abandonMigrationRestore({ paths }));
    expect([swap, refusal]).toEqual([swap, expect.stringContaining(swap === "proof without lineage" ? "does not say what the approval lineage was" : "is not what it was when the restore began")]);
    // Said as the marker on disk stands: the restore of P is what is not finished, and its rerun is offered.
    expect([swap, refusal]).toEqual([swap, expect.stringContaining(`the restore is not finished (${restoreMarkerFile(stateDir)}); fix that, then run \`house migrate restore ${P}\` again`)]);
    expect(readFileSync(restoreMarkerFile(stateDir), "utf8")).toBe(marked);
    // The restore itself can still be finished.
    restoreMigrationBackup({ paths }, P);
    isB(paths, P);
  }
}, 60_000);

test("an abandon checks the write count before it changes anything (the marker, the private copies): damaged or with no room it refuses and the restore can still be finished; one write's room is enough", async () => {
  for (const count of ["many", `${Number.MAX_SAFE_INTEGER}`]) {
    const { paths, P, stateDir, configDir } = scene();
    expect(await killed(paths, { backup: P, killAt: "config" })).toBe("SIGKILL");
    const stray = join(configDir, ".household.yaml.restore-0123456789abcdef");
    writeFileSync(stray, "left");
    const marked = readFileSync(restoreMarkerFile(stateDir), "utf8");
    const real = readFileSync(countFileOf(paths.configFile), "utf8");
    writeFileSync(countFileOf(paths.configFile), count);
    expect(fails(() => abandonMigrationRestore({ paths }))).toContain(count === "many" ? "is damaged" : "is at the largest count Household keeps");
    expect(readFileSync(restoreMarkerFile(stateDir), "utf8")).toBe(marked);
    expect(existsSync(stray)).toBe(true);
    expect(fails(() => restoreMigrationBackup({ paths }, P))).toContain(count === "many" ? "is damaged" : "is at the largest count Household keeps");
    writeFileSync(countFileOf(paths.configFile), real);
    restoreMigrationBackup({ paths }, P);
    isB(paths, P);
  }
  const { paths, P, stateDir } = scene();
  expect(await killed(paths, { backup: P, killAt: "config" })).toBe("SIGKILL");
  const Q = markerOf(stateDir).pre;
  writeFileSync(countFileOf(paths.configFile), `${Number.MAX_SAFE_INTEGER - 1}\n`);
  abandonMigrationRestore({ paths });
  isA(paths, Q);
}, 60_000);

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

test("an older Household's two-file backup (readable by others) is restored, said as not checked as a pair; every private copy and installed file is the owner's alone", async () => {
  const older = (paths: Paths, P: string) => {
    const name = "pre-migrate-20261101T000000Z";
    mkdirSync(join(backupsDir(paths), name));
    for (const file of ["household.yaml", "household.db"]) {
      copyFileSync(join(backupsDir(paths), P, file), join(backupsDir(paths), name, file));
      chmodSync(join(backupsDir(paths), name, file), 0o644);
    }
    return name;
  };
  const { paths, P } = scene();
  expect(restoreMigrationBackup({ paths }, older(paths, P))).toEqual(expect.objectContaining({ unverified: true, databaseOnly: false }));
  isB(paths, P);
  for (const step of ["config-temp", "database-temp"] as RestoreStep[]) {
    const cut = scene();
    const name = older(cut.paths, cut.P);
    expect(await killed(cut.paths, { backup: name, killAt: step })).toBe("SIGKILL");
    const [copy] = temporaries(step === "config-temp" ? cut.paths.configFile : cut.paths.database);
    expect([step, mode(copy!)]).toEqual([step, 0o600]);
    restoreMigrationBackup({ paths: cut.paths }, name);
    isB(cut.paths, cut.P);
  }
}, 60_000);

test("private copies a crash left beside the config and the database go before the next restore installs, and at a start's check", async () => {
  const { paths, P, configDir, stateDir } = scene();
  expect(await killed(paths, { backup: P, killAt: "config-temp" })).toBe("SIGKILL");
  expect(readdirSync(configDir).filter((name) => name.includes(".restore-"))).toHaveLength(1);
  restoreMigrationBackup({ paths }, P);
  expect(readdirSync(configDir).filter((name) => name.includes(".restore-"))).toEqual([]);
  writeFileSync(join(stateDir, ".household.db.restore-0123456789abcdef"), "left");
  sweepRestoreTemporaries(paths);
  expect(lstatSync(join(stateDir, ".household.db.restore-0123456789abcdef"), { throwIfNoEntry: false })).toBeUndefined();
}, 60_000);

test("a private copy that does not come out whole (cut short after it was written) is never installed: the restore refuses, the marker kept, the live database as it was; run again it is copied anew", () => {
  const { paths, P, stateDir } = scene();
  const live = sha256File(paths.database);
  const step = (name: RestoreStep) => { if (name === "database-copying") for (const copy of temporaries(paths.database)) writeFileSync(copy, "broken"); };
  expect(fails(() => restoreMigrationBackup({ paths, step }, P))).toContain("does not match its digest (or its copy did not come out whole)");
  expect(markerOf(stateDir).backup).toBe(P);
  expect(sha256File(paths.database)).toBe(live);
  expect(temporaries(paths.database)).toEqual([]);
  restoreMigrationBackup({ paths }, P);
  isB(paths, P);
});
