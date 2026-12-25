// One taker of a state dir's lock, as a process of its own (lock-race.ts): `daemon <state dir>` takes daemon.lock,
// `backup <state dir>` backup.lock. Prints won or refused; a winner then holds what it won until its stdin closes (the
// race closes it once every taker has said which), so a taker that starts late, on a loaded machine, still finds it held.
import { BackupLock } from "../../src/infra/backup-lock";
import { holdInstanceLock } from "../../src/infra/instance-lock";

const [kind, dir] = process.argv.slice(2);
let release: () => void;
try {
  release = kind === "daemon" ? (await holdInstanceLock(dir!)).release : (() => { const { lock } = BackupLock.acquire(dir!, "export", "pending"); return () => lock.release(); })();
} catch (error) {
  console.log(`refused: ${(error as Error).message}`);
  process.exit(0);
}
console.log("won");
for await (const _ of Bun.stdin.stream()) { /* held until stdin closes */ }
release();
