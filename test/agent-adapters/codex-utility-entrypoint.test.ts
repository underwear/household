import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isUtilityVm } from "../../src/plugins/codex/image/entrypoint";
import { tempDir } from "../helpers";

const ENTRYPOINT = join(import.meta.dir, "../../src/plugins/codex/image/entrypoint.ts");

test("a utility VM is told by HOUSEHOLD_UTILITY alone: signin and renew, nothing else", () => {
  expect([isUtilityVm({ HOUSEHOLD_UTILITY: "signin" }), isUtilityVm({ HOUSEHOLD_UTILITY: "renew" })]).toEqual([true, true]);
  expect([isUtilityVm({}), isUtilityVm({ HOUSEHOLD_UTILITY: "" }), isUtilityVm({ HOUSEHOLD_UTILITY: "bot" })]).toEqual([false, false, false]);
});

for (const purpose of ["signin", "renew"]) {
  test(`the Codex image as a ${purpose} VM stays up and runs no bridge (no Codex, no socket); SIGTERM ends it cleanly`, async () => {
    const dir = tempDir();
    const ran = join(dir, "codex-ran");
    const codex = join(dir, "codex");
    writeFileSync(codex, `#!/bin/sh\necho ran > ${JSON.stringify(ran)}\n`, { mode: 0o700 });
    const child = Bun.spawn([process.execPath, ENTRYPOINT], {
      cwd: dir, stdout: "pipe", stderr: "pipe",
      // No placeholder at all: a bot's start would fail at once.
      env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, HOUSEHOLD_UTILITY: purpose },
    });
    try {
      const early = await Promise.race([child.exited.then(() => "exited"), Bun.sleep(1500).then(() => "up")]);
      expect(early).toBe("up");
      expect(existsSync(ran)).toBe(false);
      child.kill("SIGTERM");
      expect(await child.exited).toBe(0);
    } finally {
      child.kill("SIGKILL");
    }
  });
}

test("without HOUSEHOLD_UTILITY the entrypoint is a bot's: no placeholder fails it at once", async () => {
  const dir = tempDir();
  const child = Bun.spawn([process.execPath, ENTRYPOINT], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", HOME: dir } });
  const code = await Promise.race([child.exited, Bun.sleep(10_000).then(() => "hung")]);
  child.kill("SIGKILL");
  expect(code).not.toBe(0);
  expect(code).not.toBe("hung");
});
