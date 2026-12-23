// One taker of a state dir's lock, as a process of its own (takeover-lock.test.ts): `daemon <state dir>` takes
// daemon.lock, `backup <state dir>` backup.lock. Prints won or refused, and holds what it won a while, so every other
// taker finds it held.
import { BackupLock } from "../../src/infra/backup-lock";
import { holdInstanceLock } from "../../src/infra/instance-lock";

const [kind, dir] = process.argv.slice(2);
try {
  const release = kind === "daemon" ? (await holdInstanceLock(dir!)).release : (() => { const { lock } = BackupLock.acquire(dir!, "export", "pending"); return () => lock.release(); })();
  console.log("won");
  await Bun.sleep(600);
  release();
} catch (error) {
  console.log(`refused: ${(error as Error).message}`);
}
