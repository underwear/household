import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "..", "..");

/** Every module under src/cli, at any depth. */
function cliModules(dir = join(root, "src", "cli")): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return cliModules(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

test("no CLI module starts the credential sources: the daemon makes every sign-in (p6-design P6.1b)", () => {
  const modules = cliModules();
  expect(modules.length).toBeGreaterThan(10);
  // Neither the helper that starts them all, nor one source's own start (`source.start({ root, … })`).
  const starting = modules.filter((path) => /\bstartCredentialSources\b|\.start\(\s*\{\s*root\b/.test(readFileSync(path, "utf8"))).map((path) => relative(root, path));
  expect(starting).toEqual([]);
});
