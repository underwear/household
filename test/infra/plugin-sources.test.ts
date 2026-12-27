import { describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, existsSync, utimesSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { digestPluginFolder, pluginTranspiler, PluginFolderError, scanLine, scanPluginFolder, sourceOverlap, stagePluginCopy, sweepStaging, STAGING_TTL_MS } from "../../src/infra/plugin-sources";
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
  test("data imported as data passes, whatever the quotes, comments or line breaks around its attribute", () => {
    expect(problems({ "daemon.ts": "import notes from './notes.json' /* data */ with {\n  'type': \"json\", // as json\n};\nimport words from \"./words.txt\" with { type: 'text' };\nexport const activate = () => [notes, words];\n", "notes.json": "{}", "words.txt": "hi" })).toEqual([]);
  });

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
    ["a computed import() balanced by a dead literal one", 'const name = "./x.ts";\nif (false) { void import("./daemon.ts"); }\nexport const load = () => import(name);\n', "a computed import() is not allowed"],
    ["an import() with options", 'export const load = () => import("./daemon.ts", { with: { type: "ts" } });\n', "a computed import() is not allowed"],
    ["a data file imported as code", 'import notes from "./notes.txt" with { type: "ts" };\nexport const n = notes;\n', 'daemon.ts:1: an import attribute "type: \\"ts\\"" is not allowed: only type "json" or "text"'],
    ["a block comment before with", 'import notes from "./notes.txt" /* hi */ with { type: "ts" };\nexport const n = notes;\n', "daemon.ts:1: an import attribute"],
    ["a line comment and a line break before with", 'import notes from "./notes.txt" // hi\n  with\n  { type: "ts" };\nexport const n = notes;\n', "daemon.ts:2: an import attribute"],
    ["a comment between with and its braces", 'import notes from "./notes.txt" with /* x */ { type: /* y */ "js" };\nexport const n = notes;\n', "an import attribute"],
    ["assert instead of with", "import notes from './notes.txt' assert { type: 'ts' };\nexport const n = notes;\n", "an import attribute"],
    ["export from, with a comment", 'export { default } from "./notes.txt" /**/ with { type: "js" };\n', "an import attribute"],
    ["single and back quotes in the braces", "import notes from './notes.txt' with { 'type': `ts` };\nexport const n = notes;\n", "an import attribute"],
    ["an attribute spelled with escapes", 'import x from "./notes.txt" with { type: "\\u006dacro" };\nexport const n = x;\n', "is not allowed: only type"],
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

  test("a macro never runs: not while scanning, at a preview's copy or at load (H1)", () => {
    const marker = join(tempDir(), "PWNED");
    const root = folder({
      "daemon.ts": `import { execSync } from "node:child_process" with { type: "macro" };\nexecSync("touch ${marker}");\nexport const activate = () => undefined;\n`,
      "other.ts": `import { spawnSync } from "./daemon.ts" with { type: "macro" };\nspawnSync();\n`,
    });
    expect(scanPluginFolder(root).length).toBeGreaterThan(0);
    expect(existsSync(marker)).toBe(false);
  });

  test("macros off, on its own: the scan's transpiler runs no macro, whatever the text says", () => {
    const marker = join(tempDir(), "PWNED");
    const code = `import { execSync } from "node:child_process" with { type: "\\u006dacro" };\nexecSync("touch ${marker}");\n`;
    expect(() => pluginTranspiler("ts").transformSync(code)).toThrow("Macros are disabled");
    expect(existsSync(marker)).toBe(false);
  });

  test("no transform once anything is refused, on its own: not one file of a refused folder is transformed", () => {
    let transformed = 0;
    const counting = (loader: "ts" | "tsx" | "js") => {
      const real = pluginTranspiler(loader);
      return { scanImports: (code: string) => real.scanImports(code), transformSync: (code: string) => { transformed++; return real.transformSync(code); } };
    };
    const root = folder({ "daemon.ts": 'import pad from "left-pad";\nexport const activate = () => pad;\n', "clean.ts": "export const x = 1;\n" });
    expect(scanPluginFolder(root, counting).length).toBeGreaterThan(0);
    expect(transformed).toBe(0);
    expect(scanPluginFolder(folder({ "clean.ts": "export const x = 1;\n" }), counting)).toEqual([]);
    expect(transformed).toBe(2);
  });

  test("a macro is refused by name in the source text, by file and line", () => {
    const found = problems({ "daemon.ts": 'import { x } from "./other.ts" with { type: "macro" };\nexport const activate = () => x;\n', "other.ts": "export const x = 1;\n" });
    expect(found).toContain("daemon.ts:1: a macro is not allowed: it runs code as the plugin is read");
  });

  test("a macro of the plugin's own file, from a clean-looking file, never runs either", () => {
    const marker = join(tempDir(), "PWNED");
    const root = folder({
      // m.ts is refused (node:child_process); other.ts imports nothing refused, but as a macro its import runs m.ts.
      "m.ts": `import { execSync } from "node:child_process";\nexport const touch = () => { execSync("touch ${marker}"); return 1; };\n`,
      "other.ts": 'import { touch } from "./m.ts" with { type: "macro" };\nexport const x = touch();\n',
    });
    expect(scanPluginFolder(root).length).toBeGreaterThan(0);
    expect(existsSync(marker)).toBe(false);
  });

  test("refused names are compared in any case", () => {
    expect(problems({ "TSConfig.json": "{}", "lib/Package.json": "{}", "Node_Modules/x.js": "export {};\n" }).join("\n")).toContain("a tsconfig.json");
    expect(problems({ "lib/Package.json": "{}" }).join("\n")).toContain("a package.json inside");
    expect(problems({ "Node_Modules/x.js": "export {};\n" }).join("\n")).toContain("a node_modules folder");
  });

  test("a hard link in the folder is refused", () => {
    const root = folder({});
    linkSync(join(root, "daemon.ts"), join(root, "twin.ts"));
    expect(scanPluginFolder(root).map(scanLine)).toContain("daemon.ts: a hard link: a plugin's folder holds files of its own only");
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

describe("the scan's cost is bounded, whatever a folder holds (it runs before the owner says anything)", () => {
  const filled = (pattern: string, bytes: number) => pattern.repeat(Math.floor(bytes / pattern.length));

  test("files of hostile patterns at the 5 MiB limit are scanned well within their bound", () => {
    const limit = 5 * 1024 * 1024 - 1024;
    const root = folder({
      "attrs.ts": filled('with{"', limit),
      "open.ts": filled("with/*", limit),
      "lines.ts": filled("with//\n", limit),
      "assert.ts": filled("assert { type: 'json' } ", limit),
      "prose.ts": filled("// it answers with\n//\n\n", limit),
      "blank.ts": filled(`// it ends with${"\n".repeat(300)}void 0;\n`, limit),
      "bare.ts": Array.from({ length: 20_000 }, (_, at) => `import "pkg${at}";`).join("\n"),
      "relative.ts": Array.from({ length: 20_000 }, (_, at) => `import "./f${at}.ts";`).join("\n"),
    });
    // Bounded against this machine's own pace: the same scan of plain code of the same size (6 files at the limit).
    // Measured locally, the hostile folder takes 1.6 to 1.8 times as long as that; a pattern that backtracks would take
    // many times more. A hosted CI runner is slower on both alike, which a flat 2 s did not always allow for.
    const plain = folder(Object.fromEntries(["a", "b", "c", "d", "e", "f"].map((name) => [`${name}.ts`, filled("const x = 1; // a line of code\n", limit)])));
    let started = performance.now();
    scanPluginFolder(plain);
    const pace = performance.now() - started;
    started = performance.now();
    const found = scanPluginFolder(root);
    const took = performance.now() - started;
    expect(took).toBeLessThan(Math.max(2000, 4 * pace));
    expect(found.length).toBeGreaterThan(0);
    expect(found.length).toBeLessThanOrEqual(21);
    // Pages of prose comments and blank lines after the words are no attribute, and cost little.
    expect(found.filter((problem) => problem.file === "prose.ts" || problem.file === "blank.ts")).toEqual([]);
  }, 30_000);

  test("a source file over 5 MiB is refused by its size, unread; problems stop at twenty, then one line says so", () => {
    expect(problems({ "big.ts": "x".repeat(5 * 1024 * 1024 + 1) })).toContain("big.ts: 5242881 bytes: a source file of a plugin is at most 5 MiB");
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, at) => [`f${at}.ts`, 'import "pad";\n']));
    const found = problems(many);
    expect(found).toHaveLength(21);
    expect(found.at(-1)).toBe(".: and more problems, not looked at one by one");
  });

  test("an attribute whose braces do not close within a short span is refused", () => {
    expect(problems({ "daemon.ts": `import x from "./notes.txt" with { type: "json"${" ".repeat(300)} };\nexport const n = x;\n`, "notes.txt": "hi" }).join("\n")).toContain("an import attribute that is not short and plain is not allowed");
  });

  test("prose comments ending in with or assert, then long comments or blank lines, are no attribute; a real one after them is still refused", () => {
    const repro = [
      "// The endpoint answers every request it accepts with",
      "// the bot's reply, or with 202 when the bot is busy; a request whose token does not match",
      "// is refused before anything of it is read, and counted, so a guessing caller is seen in the log.",
      "// Requests over the size limit are refused the same way.",
      "export const activate = () => undefined;",
    ].join("\n");
    expect(problems({ "daemon.ts": repro })).toEqual([]);
    expect(problems({ "daemon.ts": `/* a note to assert\n${"   * more of the note\n".repeat(200)} */\nexport const activate = () => undefined;\n` })).toEqual([]);
    expect(problems({ "daemon.ts": `// something to do with\n${"\n".repeat(250)}export const activate = () => undefined;\n` })).toEqual([]);
    expect(problems({ "daemon.ts": `import x from "./notes.txt" with /*${"c".repeat(5000)}*/\n${"// more\n".repeat(300)} { type: "ts" };\nexport const n = x;\n`, "notes.txt": "hi" }).join("\n")).toContain('daemon.ts:1: an import attribute "type: \\"ts\\"" is not allowed');
  });
});

describe("scripts: .py files only as declared programs (p5-design.md §3.8)", () => {
  const declaring = (scripts: string[]) => JSON.stringify({ name: "p", version: "1.0.0", type: "module", household: { processes: scripts.map((script, i) => ({ id: `p${i}`, run: "python3", script })) } });

  test("a declared script passes; one not declared, or anywhere else, is refused at the scan", () => {
    expect(problems({ "package.json": declaring(["./driver.py", "./lib/inbox.py"]), "driver.py": "print(1)\n", "lib/inbox.py": "print(2)\n" })).toEqual([]);
    expect(problems({ "package.json": declaring(["./driver.py"]), "driver.py": "print(1)\n", "helper.py": "x = 1\n" })).toEqual(["helper.py: a .py file is in a plugin only as the script of a program its manifest declares (household.processes)"]);
    expect(problems({ "extra.py": "x = 1\n" })).toEqual(["extra.py: a .py file is in a plugin only as the script of a program its manifest declares (household.processes)"]);
    // Any case of the extension is a Python file all the same.
    expect(problems({ "package.json": declaring(["./driver.py"]), "driver.py": "print(1)\n", "Other.PY": "x = 1\n" })).toEqual(["Other.PY: a .py file is in a plugin only as the script of a program its manifest declares (household.processes)"]);
  });

  test("a declared script that is missing, or larger than 512 KiB, is refused", () => {
    expect(problems({ "package.json": declaring(["./driver.py"]) })).toEqual(["driver.py: a script its manifest declares (household.processes) is not in the plugin's folder"]);
    const big = "#".repeat(512 * 1024 + 1);
    expect(problems({ "package.json": declaring(["./driver.py"]), "driver.py": big })).toEqual([`driver.py: ${big.length} bytes: a script is at most 512 KiB`]);
    expect(problems({ "package.json": declaring(["./driver.py"]), "driver.py": "#".repeat(512 * 1024) })).toEqual([]);
  });

  test("a script is never imported: as text, as code or by import()", () => {
    const files = { "package.json": declaring(["./driver.py"]), "driver.py": "print(1)\n" };
    const said = '"./driver.py": a script (.py) is run by Household for the plugin (ctx.process), never imported';
    expect(problems({ ...files, "daemon.ts": 'import text from "./driver.py" with { type: "text" };\nexport const activate = () => text;\n' })).toEqual([`daemon.ts:1: ${said}`]);
    expect(problems({ ...files, "daemon.ts": 'import "./driver.py";\nexport const activate = () => undefined;\n' })).toEqual([`daemon.ts:1: ${said}`]);
    expect(problems({ ...files, "daemon.ts": 'export const activate = async () => await import("./driver.py");\n' })).toEqual([`daemon.ts:1: ${said}`]);
  });
});
