import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
/** Every production source file, with its text. */
function sources(dir = join(ROOT, "src")): { file: string; text: string }[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(entry.name) ? [{ file: relative(ROOT, path), text: readFileSync(path, "utf8") }] : [];
  });
}

/** What may name, locate or run msb other than through `resolveMsbExecutable`: nothing. */
const RAW_LAUNCH = [
  /\b(spawn|spawnSync|runCommand|run|exec|execFile|execSync|Bun\.spawn|Bun\.spawnSync)\s*\(\s*\[?\s*["'`]msb["'`]/, // a bare `msb` started
  /\bwhich\s*\(\s*["'`]msb["'`]/, // looked up on PATH
  /\bmsbCommand\b/, // the old helper that fell back to PATH
];

test("msb is only ever located and run through the one share-aware resolver: no raw `msb` spawn, no PATH lookup of it", () => {
  const found: string[] = [];
  for (const { file, text } of sources()) {
    for (const pattern of RAW_LAUNCH) if (pattern.test(text)) found.push(`${file}: ${pattern}`);
    // Only the resolver reads what names msb; only release.ts reads the variable that can name it.
    if (/\bmsbCandidate\s*\(/.test(text) && !["src/infra/release.ts", "src/infra/microsandbox-paths.ts"].includes(file)) found.push(`${file}: msbCandidate outside the resolver`);
    if (text.includes("HOUSEHOLD_MSB") && file !== "src/infra/release.ts") found.push(`${file}: HOUSEHOLD_MSB outside release.ts`);
  }
  expect(found).toEqual([]);
});

test("the guard catches what it is meant to", () => {
  for (const line of ['runCommand(["msb", "--version"])', 'spawn("msb", ["exec"])', 'Bun.which("msb")', "const x = msbCommand();"]) {
    expect(RAW_LAUNCH.some((pattern) => pattern.test(line))).toBe(true);
  }
  expect(RAW_LAUNCH.some((pattern) => pattern.test('const RUNTIME_FILES = ["msb", "libkrunfw"]'))).toBe(false);
});

test("every msb process starts in the runtime's `launch` or `spawnStream`, after the fence, the pin and the isolation check", () => {
  const files = Object.fromEntries(sources().map(({ file, text }) => [file, text]));
  const runtime = files["src/infra/microsandbox-runtime.ts"]!;
  // The two spawns of msb, each right after `launchable()` (fence, pin, isolation, executable): nothing else spawns.
  expect(runtime.match(/this\.run\(/g)).toHaveLength(1);
  expect(runtime.match(/(?<!\.)\bspawn\(/g)).toHaveLength(1);
  expect(runtime.match(/Bun\.spawn\(/g)).toHaveLength(1); // the default `run`, which only `launch` calls
  expect(/const executable = this\.launchable\(\);\s*return this\.run\(\[executable/.test(runtime)).toBe(true);
  expect(/const executable = this\.launchable\(\);[\s\S]{0,80}return spawn\(executable/.test(runtime)).toBe(true);
  // Nobody else gets hold of the executable to start it, nor spawns from the preview gateway, doctor or setup.
  const found: string[] = [];
  for (const [file, text] of Object.entries(files)) {
    if (file !== "src/infra/microsandbox-runtime.ts" && /\.executable\(\)/.test(text)) found.push(`${file}: takes the msb executable`);
    if (!["src/infra/microsandbox-paths.ts", "src/infra/microsandbox-isolation.ts", "src/app/runtime-services.ts"].includes(file) && /\b(resolveMsbExecutable|locateMsb)\(/.test(text)) found.push(`${file}: resolves msb itself`);
  }
  if (/\bspawn\b/.test(files["src/infra/preview-gateway.ts"]!.replace(/import type[^\n]*\n/g, ""))) found.push("src/infra/preview-gateway.ts: spawns");
  expect(found).toEqual([]);
});
