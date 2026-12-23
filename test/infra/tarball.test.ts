import { expect, test } from "bun:test";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { packDir, unpackFile } from "../../src/infra/tarball";
import { tempDir } from "../helpers";

test("an archive is unpacked only once there is room for it (the caller's check, given its size), nothing written before", async () => {
  const from = tempDir();
  writeFileSync(join(from, "file"), "x".repeat(10_000));
  const archive = join(tempDir(), "a.tar.gz");
  await packDir(from, archive);
  const into = tempDir();
  let asked = 0;
  await expect(unpackFile(archive, into, 1e9, undefined, (bytes) => { asked = bytes; throw new Error("no room"); })).rejects.toThrow("no room");
  expect(asked).toBeGreaterThanOrEqual(10_000);
  expect(readdirSync(into)).toEqual([]);
  await unpackFile(archive, into, 1e9, undefined, () => {});
  expect(readdirSync(into)).toEqual(["file"]);
});
