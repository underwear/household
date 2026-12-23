// One taker of the state dir's lock, as a process of its own (instance-lock.test.ts): prints won or refused, and holds
// what it won a while, so every other taker finds it held.
import { holdInstanceLock } from "../../src/infra/instance-lock";

try {
  const lock = await holdInstanceLock(process.argv[2]!);
  console.log("won");
  await Bun.sleep(1500);
  lock.release();
} catch (error) {
  console.log(`refused: ${(error as Error).message}`);
}
