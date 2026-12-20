import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RELEASE_BUILD_ENV, releaseBuildArgv } from "../../scripts/release-build-flags";
import { tempDir } from "../helpers";

const REPO = join(import.meta.dir, "../..");

test("the release compiles house with no development builds of its packages", () => {
  const out = tempDir();
  const argv = releaseBuildArgv({ target: "bun", googleSecret: "", outfile: join(out, "house"), metafile: join(out, "meta.json") });
  // The environment the release sets: this test runs under NODE_ENV=test, which alone would bring them back.
  const result = Bun.spawnSync(argv, { cwd: REPO, env: { ...process.env, ...RELEASE_BUILD_ENV }, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).toBe(0);
  expect(existsSync(join(out, "house"))).toBe(true);
  const inputs = Object.keys(JSON.parse(readFileSync(join(out, "meta.json"), "utf8")).inputs as Record<string, unknown>);
  expect(inputs).toContain("src/cli/main.ts");
  expect(inputs.filter((path) => /\/dev\/|\/development\.js$/.test(path))).toEqual([]);
}, 60_000);

