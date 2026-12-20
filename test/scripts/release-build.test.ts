import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RELEASE_BUILD_ENV, releaseBuildArgv } from "../../scripts/release-build-flags";
import { tempDir } from "../helpers";

const REPO = join(import.meta.dir, "../..");
const inputs = (metafile: string) => Object.keys(JSON.parse(readFileSync(metafile, "utf8")).inputs as Record<string, unknown>);

test("the release compiles house in production mode with no development builds of its packages", () => {
  const out = tempDir();
  const argv = releaseBuildArgv({ target: "bun", googleSecret: "", outfile: join(out, "house"), metafile: join(out, "meta.json") });
  expect(argv).toContain("--compile");
  expect(argv).toContain("--production");
  expect(RELEASE_BUILD_ENV.NODE_ENV).toBe("production");
  // The environment the release sets: this test runs under NODE_ENV=test, which alone would bring them back.
  const result = Bun.spawnSync(argv, { cwd: REPO, env: { ...process.env, ...RELEASE_BUILD_ENV }, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).toBe(0);
  expect(existsSync(join(out, "house"))).toBe(true);
  expect(inputs(join(out, "meta.json"))).toContain("src/cli/main.ts");
  expect(inputs(join(out, "meta.json")).filter((path) => /\/dev\/|\/development\.js$/.test(path))).toEqual([]);
}, 60_000);

test("with the release's flags and environment a package resolves to its production build; under another NODE_ENV it would not", () => {
  const out = tempDir();
  mkdirSync(join(out, "node_modules", "fixture"), { recursive: true });
  writeFileSync(join(out, "node_modules", "fixture", "package.json"), JSON.stringify({ name: "fixture", type: "module", exports: { ".": { development: "./development.js", default: "./production.js" } } }));
  writeFileSync(join(out, "node_modules", "fixture", "development.js"), 'export const build = "development";\n');
  writeFileSync(join(out, "node_modules", "fixture", "production.js"), 'export const build = "production";\n');
  writeFileSync(join(out, "entry.ts"), 'import { build } from "fixture";\nconsole.log(build);\n');
  const compile = (env: Record<string, string | undefined>, name: string) => {
    const argv = releaseBuildArgv({ target: "bun", googleSecret: "", outfile: join(out, name), metafile: join(out, `${name}.json`), entry: "entry.ts" });
    expect(Bun.spawnSync(argv, { cwd: out, env, stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0);
    return inputs(join(out, `${name}.json`)).filter((path) => path.includes("fixture"));
  };
  expect(compile({ ...process.env, ...RELEASE_BUILD_ENV }, "release")).toEqual(["node_modules/fixture/production.js"]);
  expect(compile({ ...process.env, NODE_ENV: "development" }, "other")).toEqual(["node_modules/fixture/development.js"]);
}, 60_000);
