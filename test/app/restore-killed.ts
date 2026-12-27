// A migration restore, or its abandon, that a test kills at a named step (migrate-restore.test.ts), as `house migrate
// restore` runs it (the daemon's lock held): one JSON argument, `{ verb: "restore" | "abandon", configDir, stateDir,
// backup?, databaseOnly?, killAt?, seed? }`. It SIGKILLs itself right after that step (`prune-before-rename`,
// `prune-renamed`: around a backup the pre-restore copy prunes), so nothing of it runs on (no `finally`, no cleanup): a
// crash there. `seed`: side files are put beside the live database right after the pre-restore copy is made (what an
// interrupted writer leaves), for the restore to remove. `record`: a file the live database's digest is written to then.
import { writeFileSync } from "node:fs";
import { abandonMigrationRestore, restoreMigrationBackup, type RestoreStep } from "../../src/app/migrate-restore";
import { holdInstanceLock } from "../../src/infra/instance-lock";
import { sha256File } from "../../src/infra/pair-snapshot";
import { resolvePaths } from "../../src/infra/paths";

const { verb, configDir, stateDir, backup, databaseOnly = false, killAt, seed = false, record } = JSON.parse(process.argv[2]!) as { verb: "restore" | "abandon"; configDir: string; stateDir: string; backup?: string; databaseOnly?: boolean; killAt?: string; seed?: boolean; record?: string };
const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: configDir, HOUSEHOLD_STATE_DIR: stateDir });
const kill = (name: string) => { if (name === killAt) process.kill(process.pid, "SIGKILL"); };
const step = (name: RestoreStep) => {
  if (seed && name === "pre-restore") for (const suffix of ["-wal", "-shm", "-journal"]) writeFileSync(`${paths.database}${suffix}`, `seeded${suffix}`);
  // The live database as it is once the pre-restore copy is taken (its checkpoint, if any, done by then): what every
  // step until its replacement must leave as it is.
  if (record && name === "pre-restore") writeFileSync(record, sha256File(paths.database));
  kill(name);
};
const lock = await holdInstanceLock(stateDir, { holder: "migrate", makeDir: true });
try {
  if (verb === "abandon") abandonMigrationRestore({ paths, step });
  else restoreMigrationBackup({ paths, step, pruneStep: (when) => kill(`prune-${when}`) }, backup!, { databaseOnly });
  process.stdout.write("done\n");
} catch (error) {
  process.stdout.write(`error: ${(error as Error).message}\n`);
  process.exitCode = 1;
} finally {
  lock.release();
}
