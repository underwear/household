// A home restore killed between its two renames (backup-guard.test.ts): `<homes root> <volume> <tar> [<restore>]`. The live home
// is moved aside into its stage (`previous`), then the process dies before the restored one is moved in.
import { rename } from "node:fs/promises";
import { HostHomeStorage } from "../../src/infra/home-storage";

const [root, volume, tar, restore] = process.argv.slice(2);
let moves = 0;
const storage = new HostHomeStorage(root!, async (from, to) => {
  if (++moves === 2) process.exit(9);
  await rename(from, to);
});
await storage.loadVolume(volume!, tar!, restore);
