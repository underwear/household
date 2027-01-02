import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../helpers";

/*
 * H11 (P6.3d review): household.yaml is on disk before it takes its name, and its folder after, in both writers (an edit,
 * and an import's or a migration restore's whole replacement), and so is its write count: a crash leaves the old file or
 * the new one. A folder sync that fails (not one the file system can't do at all) is said, the change in place (M11).
 */

async function run(mode: string, dir: string, failCode?: string): Promise<{ events: string[]; error?: string }> {
  const child = Bun.spawn(["bun", join(import.meta.dir, "config-sync-order.ts"), mode, dir, ...(failCode ? [failCode] : [])], { stdout: "pipe", stderr: "pipe" });
  expect(await child.exited).toBe(0);
  return JSON.parse(await new Response(child.stdout).text());
}

for (const mode of ["store", "replace"]) {
  test(`the config's writer (${mode}) syncs the new file before its rename and the folder after it`, async () => {
    const { events, error } = await run(mode, tempDir());
    expect(error).toBeUndefined();
    expect(events.slice(-3)).toEqual(["sync .household.yaml.<tmp>", "rename .household.yaml.<tmp> household.yaml", "sync <folder>"]);
  });

  test(`the config's writer (${mode}) says a folder sync that fails, the change in place; one the file system can't do is nothing`, async () => {
    const failed = tempDir();
    const { error } = await run(mode, failed, "EIO");
    expect(error).toMatch(/household\.yaml was (saved|written), but its folder could not be synced to disk \(EIO\): the change is in place, but a power cut could still undo it; check the disk$/);
    expect(existsSync(join(failed, "household.yaml"))).toBe(true);
    expect((await run(mode, tempDir(), "EINVAL")).error).toBeUndefined();
  });
}

test("the config's write count is synced before its rename, and its folder after", async () => {
  const dir = tempDir();
  const { events, error } = await run("count", dir);
  expect(error).toBeUndefined();
  expect(events).toEqual(["sync .household.yaml.writes.<tmp>", "rename .household.yaml.writes.<tmp> household.yaml.writes", "sync <folder>"]);
  expect(readFileSync(join(dir, "household.yaml.writes"), "utf8")).toBe("1\n");
});
