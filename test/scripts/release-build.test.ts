import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RELEASE_BUILD_ENV, RELEASE_BUILD_FLAGS } from "../../scripts/release-build-flags";
import { tempDir } from "../helpers";

const REPO = join(import.meta.dir, "../..");

test("the release build bundles no development builds: no throwing assertions, no debug logging of messages", () => {
  const out = tempDir();
  const result = Bun.spawnSync(["bun", "build", "--target=bun", ...RELEASE_BUILD_FLAGS, "src/app/chat-markdown.ts", "--outfile", join(out, "bundle.js"), `--metafile=${join(out, "meta.json")}`], { cwd: REPO, env: { ...process.env, ...RELEASE_BUILD_ENV }, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).toBe(0);
  const inputs = Object.keys(JSON.parse(readFileSync(join(out, "meta.json"), "utf8")).inputs as Record<string, unknown>);
  expect(inputs.some((path) => path.includes("micromark/index.js"))).toBe(true);
  expect(inputs.filter((path) => /\/dev\/|devlop\/lib\/development|node_modules\/debug\/|index\.dom\.js/.test(path))).toEqual([]);
  expect(readFileSync(join(out, "bundle.js"), "utf8")).not.toContain('("micromark")');
  // The release script compiles with these flags and this environment (this test runs under NODE_ENV=test, which
  // alone would bring the development builds back).
  const script = readFileSync(join(REPO, "scripts/build-release.ts"), "utf8");
  expect(script).toContain("...RELEASE_BUILD_FLAGS");
  expect(script).toContain("...RELEASE_BUILD_ENV");
});
