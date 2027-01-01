import { expect, test } from "bun:test";
import { join } from "node:path";
import { tempDir } from "../helpers";

/*
 * H11 (P6.3d review): household.yaml is on disk before it takes its name, and its folder after, in both writers (an edit,
 * and an import's or a migration restore's whole replacement): a power loss leaves the old file or the new one.
 */

for (const mode of ["store", "replace"]) {
  test(`the config's writer (${mode}) syncs the new file before its rename and the folder after it`, async () => {
    const child = Bun.spawn(["bun", join(import.meta.dir, "config-sync-order.ts"), mode, tempDir()], { stdout: "pipe", stderr: "pipe" });
    expect(await child.exited).toBe(0);
    const events = JSON.parse(await new Response(child.stdout).text()) as string[];
    expect(events.slice(-3)).toEqual(["sync .household.yaml.<tmp>", "rename .household.yaml.<tmp> household.yaml", "sync <folder>"]);
  });
}
