// A migration restore, or its abandon, that a test kills at a named step (migrate-restore.test.ts):
// `restore|abandon <config dir> <state dir> <backup|-> <database-only: 1|0> <step|->`. It SIGKILLs itself right after
// that step, so nothing of it runs on (no `finally`, no cleanup): a crash there, as a power-less process sees one.
import { abandonMigrationRestore, restoreMigrationBackup, type RestoreStep } from "../../src/app/migrate-restore";
import { resolvePaths } from "../../src/infra/paths";

const [verb, configDir, stateDir, backup, databaseOnly, killAt] = process.argv.slice(2);
const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: configDir!, HOUSEHOLD_STATE_DIR: stateDir! });
const step = (name: RestoreStep) => { if (name === killAt) process.kill(process.pid, "SIGKILL"); };
try {
  if (verb === "abandon") abandonMigrationRestore({ paths, step });
  else restoreMigrationBackup({ paths, step }, backup!, { databaseOnly: databaseOnly === "1" });
  process.stdout.write("done\n");
} catch (error) {
  process.stdout.write(`error: ${(error as Error).message}\n`);
  process.exitCode = 1;
}
