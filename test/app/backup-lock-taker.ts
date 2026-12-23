// One taker of the backup lock, as a process of its own (backup-guard.test.ts): prints won or refused, and holds what
// it won a while, so every other taker finds it held.
import { BackupLock } from "../../src/infra/backup-lock";

try {
  const { lock } = BackupLock.acquire(process.argv[2]!, "export", "pending");
  console.log("won");
  await Bun.sleep(1000);
  lock.release();
} catch (error) {
  console.log(`refused: ${(error as Error).message}`);
}
