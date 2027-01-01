import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { knownAgents, type HarnessMap } from "../app/agents";
import { configCheck, householdConfig } from "../app/kinds";
import { backUpBeforeMigrating, inspectMigrations, listBackups, migrateHousehold, type ListedBackup, type MigrationReport } from "../app/migrations";
import { abandonMigrationRestore, refuseOnRestoreMarker, restoreMigrationBackup } from "../app/migrate-restore";
import { HouseholdError } from "../core/errors";
import { callControl } from "../infra/control-socket";
import type { Paths } from "../infra/paths";
import { SqliteStore } from "../infra/sqlite-store";
import { holdInstanceLock, InstanceLockHeld, type InstanceLock } from "../infra/instance-lock";
import { installKey, installKeyFile } from "../infra/secrets";
import { say, sayJson } from "./print";
import { noSuchForm } from "./usage";
import { api } from "./commands";
import { refuseMigrationForBackup } from "../app/backup-guard";
import { PAIR } from "../infra/pair-snapshot";
import { LockGate } from "../app/config-writes";
import { canonicalConfigPath } from "../infra/config-count";

export const MIGRATE_USAGE = `  house migrate                  where the config and the database stand against this Household, and what is to run
                                 (the daemon runs it when it starts, after copying both aside)
  house migrate apply            run it now (daemon stopped): the config and the database are copied aside first
  house migrate backups          the copies taken before migrating, newest first
  house migrate restore <backup> put one back (daemon stopped): both files, checked; the current ones are backed up
                                 first (pre-restore-<time>). --database-only puts back the database alone (an older
                                 copy taken before a plugin upgrade): your config stays as it is
  house migrate restore --abandon  after a restore that did not finish: put back what was there before it
  house migrate forget-unreadable  drop the sideworkers' and scout runs' records from before this version that could
                                 not be read (house doctor says how many; Household runs without them)`;

async function daemonRunning(paths: Paths): Promise<boolean> {
  return (await callControl(paths.socket, "/status")) !== undefined;
}

function show(report: MigrationReport, json: boolean | undefined): void {
  if (json) return sayJson(report);
  say(`config     ${report.config ? `version ${report.config.version} of ${report.config.latest}` : "none yet"}`);
  say(`database   ${report.database ? `schema ${report.database.schema} of ${report.database.latest}` : "none yet"}`);
  if (report.pending.length === 0) return say("nothing to migrate");
  say("to run:");
  for (const each of report.pending) say(`  ${each.store === "database" ? "" : `${each.id}. `}${each.name} (${each.store})`);
}

/**
 * The daemon's own lock (`infra/instance-lock.ts`), held while a migration or its restore changes the data; then, in
 * the locks' order (app/backup-guard.ts), the backup lock read: refused (the lock given up again) while a backup or
 * restore runs, or after a restore cut off midway (`house import --force` again, or `--abandon`). `restore`: a migration
 * restore, which finishes or abandons one of its own not finished (`house migrate restore` reads that mark itself);
 * anything else is refused while one is not finished.
 */
async function migrationLock(paths: Paths, { restore = false }: { restore?: boolean } = {}): Promise<InstanceLock> {
  const lock = await holdInstanceLock(paths.stateDir, { holder: "migrate", makeDir: true });
  try { refuseMigrationForBackup(paths.stateDir, undefined, undefined, { restoreMarker: !restore }); } catch (error) { lock.release(); throw error; }
  return lock;
}

/** How a backup is listed: its name, what it holds, and whether it proves its pair. */
function backupLine(backup: ListedBackup): string {
  const held = backup.files.filter((file) => file !== PAIR.proof);
  const what = backup.family === "paired" ? "paired" : held.includes(PAIR.config) ? "older, unverified" : "older, database only (--database-only)";
  return `${backup.name}  ${held.join(", ") || "nothing"}  (${what})`;
}

/**
 * `harnesses`: what the config check judges bots with, and `prepare`, the read that makes them (the CLI's one read of
 * the bundled plugins), awaited before any edit; core's by default.
 */
export async function runMigrate(paths: Paths, command: string | undefined, args: string[], values: { json?: boolean; abandon?: boolean; "database-only"?: boolean }, harnesses: { agents: HarnessMap; prepare?: () => Promise<unknown> } = { agents: knownAgents() }): Promise<boolean> {
  if (command !== "migrate") return false;
  const [verb, name, ...rest] = args;
  if (!verb) {
    // Under the daemon's lock, held until the database's copy is closed: no restore replaces it meanwhile. A running
    // Household holds it: stopped first (it migrated when it started).
    let lock: InstanceLock;
    try { lock = await holdInstanceLock(paths.stateDir, { holder: "migrate", makeDir: true }); } catch (error) {
      if (error instanceof InstanceLockHeld && error.holder === "daemon") throw new HouseholdError("Household is running: it migrated when it started; stop it first to see what a migration would run");
      throw error;
    }
    try {
      refuseOnRestoreMarker(paths.stateDir);
      const dir = mkdtempSync(join(tmpdir(), "household-migrate-"));
      try {
        show(inspectMigrations(paths, dir), values.json);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      lock.release();
    }
    return true;
  }
  if (verb === "apply" && !name) {
    if (await daemonRunning(paths)) throw new HouseholdError("the daemon is running: it migrated when it started; to run new ones, restart it (or stop it, then house migrate apply)");
    // The daemon's own lock, held while it migrates: no daemon starts beside it. Released as it ends.
    const lock = await migrationLock(paths);
    try {
      const { dir, report } = backUpBeforeMigrating(paths);
      if (!dir) return (show(report, values.json), true);
      if (!values.json) say(`config and database copied to ${dir}`);
      const store = new SqliteStore(paths.database); // its schema migrates as it opens
      try {
        // Its config migrations written only while this command holds the daemon's lock (as every CLI write is).
        const gate = new LockGate(lock, canonicalConfigPath(paths.configFile));
        let ran: Awaited<ReturnType<typeof migrateHousehold>>;
        try {
          ran = await migrateHousehold({ config: householdConfig(paths.configFile, configCheck(harnesses.agents), undefined, undefined, harnesses.prepare, gate), records: store, key: installKey(installKeyFile(paths.stateDir)), log: values.json ? undefined : say });
        } finally {
          await gate.close();
        }
        const dataProblems = store.dataProblems.map((problem) => problem.error.message);
        if (values.json) sayJson({ backup: dir, ran: ran.map(({ id, name, store }) => ({ id, name, store })), database: report.database, ...(dataProblems.length ? { dataProblems } : {}) });
        else {
          // The schema's history, then each owner's tables (`database schema 24 → 25`, `database tables of Household 0 → 1`).
          for (const each of report.pending) if (each.store === "database") say(each.name);
          for (const problem of dataProblems) say(`data: ${problem}`);
        }
      } finally {
        store.close();
      }
      return true;
    } finally {
      lock.release();
    }
  }
  if (verb === "backups" && !name) {
    const backups = listBackups(paths);
    if (values.json) sayJson(backups);
    else if (backups.length === 0) say("no migration backups");
    else for (const backup of backups) say(backupLine(backup));
    return true;
  }
  if (verb === "restore" && values.abandon && !name) {
    if (await daemonRunning(paths)) throw new HouseholdError("the daemon is running: stop it first (Ctrl-C where it runs, or house stop for one Household started in the background), then abandon");
    const lock = await migrationLock(paths, { restore: true });
    let pre: string;
    try { ({ pre } = abandonMigrationRestore({ paths })); } finally { lock.release(); }
    say(`abandoned: the config and database are back as they were before the restore (${pre})`);
    return true;
  }
  if (verb === "restore" && name && rest.length === 0 && !values.abandon) {
    if (await daemonRunning(paths)) throw new HouseholdError("the daemon is running: stop it first (Ctrl-C where it runs, or house stop for one Household started in the background), then restore");
    const lock = await migrationLock(paths, { restore: true });
    let done: ReturnType<typeof restoreMigrationBackup>;
    try { done = restoreMigrationBackup({ paths }, name, { databaseOnly: values["database-only"] === true }); } finally { lock.release(); }
    if (done.unverified) say(`${name} was taken by an older Household: not checked as a pair`);
    say(`${done.resumed ? "finished restoring" : "restored"} ${name}${done.databaseOnly ? " (the database alone: your config stays as it was)" : ""}; what it replaced is backup ${done.pre} (\`house migrate restore ${done.pre}\` puts it back)`);
    if (done.databaseOnly) say("the database is from another moment than your config now: a workspace or bot deleted and made again since then sees the old one's data (its connected accounts, its history). Check your workspaces before you start Household");
    say("changes that were waiting for approval in the restored database are cancelled when Household starts (they are another run's)");
    say("a backup from before an update needs the Household it was taken with: check out that version before you start");
    return true;
  }
  if (verb === "forget-unreadable" && !name) {
    const { forgotten } = await api<{ forgotten: number }>(paths, "DELETE", "/api/unreadable-agents");
    say(forgotten ? `${forgotten} unreadable record(s) dropped` : "no unreadable records");
    return true;
  }
  throw noSuchForm("migrate", args, MIGRATE_USAGE);
}
