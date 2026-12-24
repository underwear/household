import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync, existsSync, utimesSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { digestPluginFolder, PluginFolderError, scanLine, scanPluginFolder, sourceOverlap, stagePluginCopy, sweepStaging, STAGING_TTL_MS } from "../../src/infra/plugin-sources";
import { tempDir } from "../helpers";

/** A plugin folder with `files` (relative path → text), and a valid package.json unless one is given. */
function folder(files: Record<string, string>): string {
  const root = tempDir();
  const all = { "package.json": JSON.stringify({ name: "p", version: "1.0.0", type: "module" }), "daemon.ts": "export const activate = () => undefined;\n", ...files };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const problems = (files: Record<string, string>) => scanPluginFolder(folder(files)).map(scanLine);

describe("the import scan (H2)", () => {
  test("its own files by relative path with their extension, node:crypto and type-only imports of Household pass", () => {
    expect(problems({
      "daemon.ts": [
        'import type { PluginContext } from "../../src/plugin-api/index.ts";',
        'import { type Described } from "../../plugin-api/index.ts";',
        'import { store } from "./lib/store.ts";',
        'import notes from "./notes.json" with { type: "json" };',
        'import { createHash } from "node:crypto";',
        'export { more } from "./lib/more.js";',
        'export const activate = async (ctx: PluginContext) => { const extra = await import("./lib/extra.mjs"); return { store, notes, createHash, extra }; };',
      ].join("\n"),
      "lib/store.ts": "export const store = 1;\n",
      "lib/more.js": "export const more = 2;\n",
      "lib/extra.mjs": "export default 3;\n",
      "notes.json": "{}",
      "README.md": "# notes\n",
    })).toEqual([]);
  });

  test("a plugin written to the repo's rules passes as a local copy: its type-only import of Household is erased, never scanned", () => {
    expect(scanPluginFolder(join(import.meta.dir, "../fixtures/plugin-release/src/plugins/ticker"))).toEqual([]);
  });

  test.each([
    ["a bare import", 'import left from "left-pad";\n', 'daemon.ts:1: "left-pad": a package import is not allowed'],
    ["a scoped package", 'export * from "@scope/pkg";\n', 'daemon.ts:1: "@scope/pkg": a package import is not allowed'],
    ["../ escaping the folder", 'import "../outside.ts";\n', 'daemon.ts:1: "../outside.ts": it reaches outside'],
    ["an absolute path", 'import "/etc/hosts.ts";\n', "daemon.ts:1: \"/etc/hosts.ts\": an absolute path"],
    ["#imports", 'import x from "#x";\n', 'daemon.ts:1: "#x": package imports'],
    ["file: URLs", 'import x from "file:///tmp/x.ts";\n', "a file: URL"],
    ["bun: modules", 'import { Database } from "bun:sqlite";\n', "Bun's own modules"],
    ["another node module", 'import { exec } from "node:child_process";\n', "node:child_process is not one of the node modules"],
    ["a relative import without its extension", 'import { store } from "./store";\n', 'daemon.ts:1: "./store": a relative import names its file with its extension'],
    ["a folder", 'import "./lib/";\n', "a relative import names its file"],
    ["a file that is not there", 'import "./missing.ts";\n', "no such file"],
    ["a computed import()", 'const name = "./x.ts";\nexport const load = () => import(name);\n', "daemon.ts:2: a computed import() is not allowed"],
    ["require", 'const fs = require("node:fs");\n', "daemon.ts:1: require() is not allowed"],
    ["require with a computed name", 'const n = "fs";\nexport const fs = require(n);\n', "daemon.ts:2: require() is not allowed"],
    ["import.meta.require", 'export const fs = import.meta.require("fs");\n', "import.meta.require is not allowed"],
    ["Bun.plugin", "Bun.plugin({ name: 'x', setup() {} });\n", "daemon.ts:1: Bun.plugin is not allowed"],
    ["eval", 'export const run = () => eval("imp" + "ort(\'left-pad\')");\n', "daemon.ts:1: eval() is not allowed"],
    ["new Function", 'export const run = new Function("return 1");\n', "daemon.ts:1: Function() (code made from text) is not allowed"],
  ])("refused, by file and line: %s", (_what, code, words) => {
    expect(problems({ "daemon.ts": code }).join("\n")).toContain(words);
  });

  test.each([
    ["a .cjs file", "x.cjs", "a CommonJS file (.cjs)"],
    ["a .cts file", "x.cts", "a CommonJS file (.cts)"],
    ["a .mts file", "x.mts", "a .mts file"],
    ["a .jsx file", "x.jsx", "a .jsx file"],
    ["a native addon", "x.node", "a native addon"],
    ["a tsconfig.json with paths", "tsconfig.json", "a tsconfig.json"],
    ["a jsconfig.json", "jsconfig.json", "a jsconfig.json"],
    ["a bunfig.toml", "bunfig.toml", "a bunfig.toml"],
    ["a nested package.json", "lib/package.json", "a package.json inside"],
    ["node_modules", "node_modules/x/index.js", "a node_modules folder"],
  ])("refused in the folder at all: %s", (_what, path, words) => {
    expect(problems({ [path]: path === "tsconfig.json" ? '{"compilerOptions":{"paths":{"x":["/etc"]}}}' : "export {};\n" }).join("\n")).toContain(words);
  });

  test("a link in the folder is refused, never followed", () => {
    const root = folder({});
    symlinkSync("/etc/hosts", join(root, "hosts.ts"));
    expect(scanPluginFolder(root).map(scanLine)).toEqual(["hosts.ts: a link: a plugin's folder holds plain files only"]);
  });
});

describe("the staging copy and its digest (M5)", () => {
  test("the copy is read once: changing the source afterwards changes neither the copy nor its digest", () => {
    const source = folder({ "lib/store.ts": "export const store = 1;\n" });
    const staging = join(tempDir(), ".staging");
    const { dir, nonce } = stagePluginCopy(source, staging);
    expect(dir).toBe(join(staging, nonce));
    const digest = digestPluginFolder(dir);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(digestPluginFolder(source)).toBe(digest);
    writeFileSync(join(source, "lib/store.ts"), "export const store = 2;\n");
    expect(readFileSync(join(dir, "lib/store.ts"), "utf8")).toBe("export const store = 1;\n");
    expect(digestPluginFolder(dir)).toBe(digest);
    expect(digestPluginFolder(source)).not.toBe(digest);
  });

  test("a source holding a link is refused whole, and nothing is left in staging", () => {
    const source = folder({});
    symlinkSync("/etc/hosts", join(source, "hosts.ts"));
    const staging = join(tempDir(), ".staging");
    expect(() => stagePluginCopy(source, staging)).toThrow(PluginFolderError);
    expect(existsSync(staging) ? readdirSync(staging) : []).toEqual([]);
  });

  test("a source given through a link is copied from where it really is", () => {
    const source = folder({});
    const link = join(tempDir(), "link");
    symlinkSync(source, link);
    const { dir } = stagePluginCopy(link, join(tempDir(), ".staging"));
    expect(digestPluginFolder(dir)).toBe(digestPluginFolder(source));
  });

  test("staging copies older than ten minutes are swept", () => {
    const staging = join(tempDir(), ".staging");
    const old = stagePluginCopy(folder({}), staging);
    const fresh = stagePluginCopy(folder({}), staging);
    const past = (Date.now() - STAGING_TTL_MS - 60_000) / 1000;
    utimesSync(old.dir, past, past);
    sweepStaging(staging, Date.now());
    expect(existsSync(old.dir)).toBe(false);
    expect(existsSync(fresh.dir)).toBe(true);
  });
});

describe("a source that overlaps a folder a bot or Household owns", () => {
  test("inside or holding a guarded folder is refused, compared by real paths", () => {
    const volume = tempDir();
    const guarded = [{ path: volume, refusal: "a bot can write this folder" }];
    mkdirSync(join(volume, "plugin"));
    expect(sourceOverlap(join(volume, "plugin"), guarded)).toBe("a bot can write this folder");
    expect(sourceOverlap(dirname(volume), guarded)).toBe("a bot can write this folder");
    const link = join(tempDir(), "via-link");
    symlinkSync(join(volume, "plugin"), link);
    expect(sourceOverlap(link, guarded)).toBe("a bot can write this folder");
    expect(sourceOverlap(tempDir(), guarded)).toBeUndefined();
  });
});
