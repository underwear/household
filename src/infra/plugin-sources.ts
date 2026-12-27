import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { HouseholdError } from "../core/errors";
import { MANIFEST_MAX_BYTES, SCRIPT_MAX_BYTES } from "../core/plugin-manifest";

/*
 * A local plugin's files (p3-design.md §2.1, §8): copied once from the owner's folder into the state dir (no link
 * followed), digested, and scanned. The scan runs at `add` and again at every load, on the copy whose digest was
 * checked first, so the bytes scanned are the bytes loaded. It allows only what a plugin's own folder holds: relative
 * imports with their extension, inside the folder, and `node:` modules of an allowlist. Anything that would make Bun
 * reach outside it (a bare specifier: Bun would install it from npm; tsconfig `paths`; a `bunfig.toml`; a native
 * addon; `require`; a computed `import()`) is refused, by file and line, and nothing of the plugin is imported.
 */

/** The most files and bytes a plugin's folder may have. */
export const MAX_PLUGIN_FILES = 2000;
export const MAX_PLUGIN_BYTES = 50 * 1024 * 1024;

/** The `node:` modules a plugin may import (grows only by review). */
export const PLUGIN_NODE_MODULES: readonly string[] = ["node:crypto"];

/** A plugin's source files: what the scan transpiles and checks. */
const SOURCE = new Set([".ts", ".tsx", ".js", ".mjs"]);
/** What a relative import may name besides a source file (imported `with { type }`). */
const DATA = new Set([".json", ".md", ".txt"]);
/** Never in a plugin's folder: other module systems, and what changes how Bun resolves or runs it. */
const REFUSED_EXTENSIONS = new Map([[".cjs", "a CommonJS file (.cjs)"], [".cts", "a CommonJS file (.cts)"], [".mts", "a .mts file"], [".jsx", "a .jsx file"], [".node", "a native addon (.node)"]]);
const REFUSED_NAMES = new Map([["tsconfig.json", "a tsconfig.json (its paths reach outside the folder)"], ["jsconfig.json", "a jsconfig.json (its paths reach outside the folder)"], ["bunfig.toml", "a bunfig.toml (it changes how Bun installs and runs code)"]]);

/** A refusal of the scan: the file (relative to the folder), its line when there is one, and what is wrong. */
export interface ScanProblem {
  file: string;
  line?: number;
  what: string;
}

/** The problem as one line: "store.ts:12: a computed import() is not allowed". */
export const scanLine = ({ file, line, what }: ScanProblem) => `${file}${line === undefined ? "" : `:${line}`}: ${what}`;

/** A refused plugin folder: every problem found, the first said. */
export class PluginFolderError extends HouseholdError {
  constructor(readonly problems: readonly ScanProblem[]) {
    super(problems.length ? `${scanLine(problems[0]!)}${problems.length > 1 ? ` (and ${problems.length - 1} more)` : ""}` : "the folder cannot be read");
  }
}

/** One entry of the folder, as walked without following links. */
interface Walked { path: string; rel: string; kind: "file" | "dir" | "other"; size: number }

/** Every entry under `root` (its links refused, not followed), in a stable order; the walk stops at the limits. */
function walk(root: string, problems: ScanProblem[]): Walked[] {
  const out: Walked[] = [];
  let bytes = 0;
  const visit = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const rel = relative(root, path).split(sep).join("/");
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) { problems.push({ file: rel, what: "a link: a plugin's folder holds plain files only" }); continue; }
      if (stat.isDirectory()) {
        if (name.toLowerCase() === "node_modules") { problems.push({ file: rel, what: "a node_modules folder: a plugin imports only its own files" }); continue; }
        out.push({ path, rel, kind: "dir", size: 0 });
        visit(path);
        continue;
      }
      if (!stat.isFile()) { problems.push({ file: rel, what: "not a plain file (a device, a socket or a pipe)" }); continue; }
      if (stat.nlink > 1) { problems.push({ file: rel, what: "a hard link: a plugin's folder holds files of its own only" }); continue; }
      bytes += stat.size;
      out.push({ path, rel, kind: "file", size: stat.size });
      if (out.filter((each) => each.kind === "file").length > MAX_PLUGIN_FILES) throw new PluginFolderError([{ file: ".", what: `more than ${MAX_PLUGIN_FILES} files` }]);
      if (bytes > MAX_PLUGIN_BYTES) throw new PluginFolderError([{ file: ".", what: `more than ${MAX_PLUGIN_BYTES / 1024 / 1024} MiB` }]);
    }
  };
  visit(root);
  return out;
}

/** A file's bytes, opened without following a link (the copy reads each file once); `shown`: its name in a refusal. */
function readNoFollow(path: string, shown: string): Uint8Array {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { throw new PluginFolderError([{ file: shown, what: "it cannot be read (it changed while it was read, or it is a link)" }]); }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink > 1) throw new PluginFolderError([{ file: shown, what: "not a plain file of its own" }]);
    const buffer = new Uint8Array(stat.size);
    let at = 0;
    while (at < buffer.length) {
      const read = readSync(fd, buffer, at, buffer.length - at, at);
      if (read === 0) break;
      at += read;
    }
    return buffer.subarray(0, at);
  } finally {
    closeSync(fd);
  }
}

/**
 * Copies `source` (the owner's folder, its own path resolved) into `<staging>/<nonce>/`: each file read once without
 * following a link, its mode the owner's only. A link, a device or anything past the limits refuses the whole copy
 * (the staging folder removed). What is installed, digested and scanned is this copy, never the source again.
 */
export function stagePluginCopy(source: string, staging: string): { nonce: string; dir: string } {
  const from = realpathSync(source);
  if (!lstatSync(from).isDirectory()) throw new HouseholdError("a plugin is a folder (its package.json and its files)");
  const problems: ScanProblem[] = [];
  const entries = walk(from, problems);
  const links = problems.filter((problem) => /^a link|^not a plain file/.test(problem.what));
  if (links.length) throw new PluginFolderError(links);
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  const nonce = randomBytes(16).toString("hex");
  const dir = join(staging, nonce);
  mkdirSync(dir, { mode: 0o700 });
  try {
    for (const entry of entries) {
      const target = join(dir, ...entry.rel.split("/"));
      if (entry.kind === "dir") mkdirSync(target, { mode: 0o700 });
      else writeFileSync(target, readNoFollow(entry.path, entry.rel), { mode: 0o600, flag: "wx" });
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return { nonce, dir };
}

/** The digest of a folder: every file's path and bytes, in a stable order (`sha256:<hex>`). Links and devices are refused. */
export function digestPluginFolder(dir: string): string {
  const problems: ScanProblem[] = [];
  const entries = walk(dir, problems);
  if (problems.some((problem) => /^a link|^not a plain file/.test(problem.what))) throw new PluginFolderError(problems);
  const hash = createHash("sha256");
  for (const entry of entries) {
    if (entry.kind !== "file") { hash.update(`d\0${entry.rel}\0`); continue; }
    const bytes = readNoFollow(entry.path, entry.rel);
    hash.update(`f\0${entry.rel}\0${bytes.length}\0`).update(bytes);
  }
  return `sha256:${hash.digest("hex")}`;
}

/** The text of the folder's package.json (at most `MANIFEST_MAX_BYTES`), read without following a link. */
export function readPluginManifest(dir: string): string {
  const path = join(dir, "package.json");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new HouseholdError("the folder has no package.json: a plugin is a folder with a package.json that has a household field");
  if (stat.size > MANIFEST_MAX_BYTES) throw new HouseholdError(`its package.json is larger than ${MANIFEST_MAX_BYTES / 1024} KiB`);
  return new TextDecoder().decode(readNoFollow(path, "package.json"));
}

/** The loader Bun's transpiler takes for a source file's extension. */
const loaderOf = (ext: string): "ts" | "tsx" | "js" => (ext === ".tsx" ? "tsx" : ext === ".ts" ? "ts" : "js");

/**
 * Bun's transpiler with macros off: a macro (`import … with { type: "macro" }`) is code run as it transpiles, and
 * nothing of a plugin may run before it passed and the owner confirmed. (`macro: false` is Bun's switch for it; its
 * types only know a map.)
 */
export const pluginTranspiler = (loader: "ts" | "tsx" | "js"): PluginTranspiler => new Bun.Transpiler({ loader, macro: false } as unknown as ConstructorParameters<typeof Bun.Transpiler>[0]);

/** What the scan asks of a transpiler: the imports a file names, and its text transformed (the release's own, in production). */
export interface PluginTranspiler {
  scanImports(code: string): { path: string; kind: string }[];
  transformSync(code: string): string;
}

/** What a module specifier's attributes may say: data imported as data, nothing else (`type: "macro"` runs code). */
const ALLOWED_ATTRIBUTES = new Set(["type:json", "type:text"]);

/**
 * The index past whitespace and comments (block and line) from `at` in `code`, looking at most `ATTRIBUTE_SPAN`
 * characters on: undefined when it would go further (what follows is not looked for, and is refused).
 */
function pastTrivia(code: string, at: number, limit = at + ATTRIBUTE_SPAN): number | undefined {
  for (;;) {
    while (at < code.length && at <= limit && /\s/.test(code[at]!)) at++;
    if (at > limit) return undefined;
    // Each search within the window only (never to the file's end: a match per word would make it quadratic).
    if (code.startsWith("/*", at)) { const end = code.slice(at + 2, limit + 2).indexOf("*/"); if (end < 0) return undefined; at = at + 2 + end + 2; continue; }
    if (code.startsWith("//", at)) { const end = code.slice(at, limit + 1).indexOf("\n"); if (end < 0) return undefined; at = at + end + 1; continue; }
    return at;
  }
}

/**
 * Where the whitespace and comments from `at` end, before a possible attribute's `{`: however long they run (a prose
 * comment ending in "with", then a page of comments, is no attribute unless a `{` follows). Linear over a file: each
 * run's end is kept by where it began (`ends`), so a later look that reaches the same run jumps past it, and every
 * character looked at is charged to the file's `budget`; undefined once that is spent (refused, conservatively).
 */
function triviaEnd(code: string, at: number, ends: Map<number, number>, budget: { left: number }): number | undefined {
  const starts: number[] = [];
  for (;;) {
    const known = ends.get(at);
    if (known !== undefined) { at = known; break; }
    starts.push(at);
    let next = at;
    while (next < code.length && /\s/.test(code[next]!)) next++;
    if (code.startsWith("/*", next)) { const end = code.indexOf("*/", next + 2); next = end < 0 ? code.length : end + 2; }
    else if (code.startsWith("//", next)) { const end = code.indexOf("\n", next); next = end < 0 ? code.length : end + 1; }
    budget.left -= next - at + 1;
    if (budget.left < 0) return undefined;
    if (next === at) break;
    at = next;
  }
  for (const start of starts) ends.set(start, at);
  return at;
}

/**
 * The text of the braces opening at `open` (`{`) up to its `}`, comments taken out, quoted text kept whole; undefined
 * when no `}` closes them within `ATTRIBUTE_SPAN` characters (an attribute is short).
 */
function bracesText(code: string, open: number): string | undefined {
  const limit = open + ATTRIBUTE_SPAN;
  let body = "";
  let at = open + 1;
  while (at < code.length && at <= limit) {
    const next = pastTrivia(code, at, limit);
    if (next === undefined) return undefined;
    if (next > at) { body += " "; at = next; continue; }
    const char = code[at]!;
    if (char === "}") return body;
    if (char === '"' || char === "'" || char === "`") {
      let end = at + 1;
      while (end < code.length && end <= limit && code[end] !== char) end += code[end] === "\\" ? 2 : 1;
      if (end > limit) return undefined;
      body += code.slice(at, end + 1);
      at = end + 1;
      continue;
    }
    body += char;
    at++;
  }
  return undefined;
}

/**
 * The source text's own refusals, checked before anything transpiles it: a macro named anywhere, and any `with` or
 * `assert` followed (past whitespace, comments and line breaks) by braces that say anything but `type: "json"` or
 * `"text"`, in any quotes: an import or export attribute (`type: "ts"` would run a file the scan never read as code,
 * `type: "macro"` runs code as it is read). Wherever the keyword is (a comment before it changes nothing); conservative:
 * one in a string or a comment counts too.
 */
function sourceProblems(file: string, code: string): ScanProblem[] {
  const problems: ScanProblem[] = [];
  for (const match of code.matchAll(/\btype\s*:\s*["'`]macro["'`]/g)) {
    problems.push({ file, line: lineOf(code, match.index), what: "a macro is not allowed: it runs code as the plugin is read" });
    break;
  }
  // The first refused attribute of the file is said; the check stops there. Every `with`/`assert` is looked at, in a
  // string or a comment too (a tokenizer that skipped strings could be fooled into skipping a real attribute); what
  // follows it is skipped once per run of comments (`triviaEnd`), and the braces' own text is short (`bracesText`).
  const ends = new Map<number, number>();
  const budget = { left: 4 * code.length + 4096 };
  for (const match of code.matchAll(/\b(?:with|assert)\b/g)) {
    const open = triviaEnd(code, match.index + match[0].length, ends, budget);
    if (open === undefined) {
      problems.push({ file, line: lineOf(code, match.index), what: `its comments after the words with and assert take too long to read through: shorten them` });
      break;
    }
    if (code[open] !== "{") continue;
    const body = bracesText(code, open);
    const said = body?.replace(/["'`\s]/g, "").replace(/,$/, "");
    if (said !== undefined && ALLOWED_ATTRIBUTES.has(said)) continue;
    problems.push({ file, line: lineOf(code, match.index), what: body === undefined ? `an import attribute that is not short and plain is not allowed: only type "json" or "text"` : `an import attribute ${JSON.stringify(body.replace(/\s+/g, " ").trim().slice(0, 60))} is not allowed: only type "json" or "text"` });
    break;
  }
  return problems;
}

/** The patterns checked in the transpiled output: each a way to load code the import scan does not see. */
const OUTPUT_PATTERNS: readonly { pattern: RegExp; what: string }[] = [
  { pattern: /\brequire\s*\(/g, what: "require() is not allowed: import with a relative path and its extension" },
  { pattern: /import\.meta\.require/g, what: "import.meta.require is not allowed" },
  { pattern: /\bBun\s*\.\s*plugin\b/g, what: "Bun.plugin is not allowed" },
  // Code made from text would hide what it imports from the scan (a bare import Bun would fetch).
  { pattern: /\beval\s*\(/g, what: "eval() is not allowed" },
  { pattern: /\bFunction\s*\(/g, what: "Function() (code made from text) is not allowed" },
];

/** The most one source file may be: it is read whole, and scanned before the owner says anything. */
export const MAX_SOURCE_BYTES = 5 * 1024 * 1024;
/** The most problems a folder's scan collects: past these it stops (each one may be costly to place). */
export const MAX_SCAN_PROBLEMS = 20;
/** How long an attribute's braces' text may be: past it, refused. */
const ATTRIBUTE_SPAN = 200;

/** The 1-based line of offset `at` in `text`: for the few problems reported, never in a loop over a file. */
const lineOf = (text: string, at: number) => {
  let line = 1;
  for (let index = text.indexOf("\n"); index >= 0 && index < at; index = text.indexOf("\n", index + 1)) line++;
  return line;
};

/** The source's line holding what the output's line `line` holds, when it is found there; else the output's. */
function sourceLine(source: string, output: string, outputLine: number, match: string): number {
  const shown = output.split("\n")[outputLine - 1]?.trim();
  const lines = source.split("\n");
  if (shown) {
    const found = lines.findIndex((each) => each.includes(shown));
    if (found >= 0) return found + 1;
  }
  const found = lines.findIndex((each) => each.includes(match));
  return found >= 0 ? found + 1 : outputLine;
}

/**
 * The folders of the plugin's skills its package.json names (`household.guest.skills`, relative, `/`-separated), read
 * leniently: what the scan treats as data for bots (p5-design.md §3.1). The manifest's own check refuses a wrong entry.
 */
export function dataFolders(root: string): string[] {
  let raw: unknown;
  try { raw = JSON.parse(readPluginManifest(root)); } catch { return []; }
  const skills = (raw as { household?: { guest?: { skills?: unknown } } } | null)?.household?.guest?.skills;
  if (!Array.isArray(skills)) return [];
  return skills.flatMap((path) => {
    if (typeof path !== "string" || !path.startsWith("./")) return [];
    const parts = path.slice(2).split("/");
    return parts.every((part) => part && part !== "." && part !== "..") ? [parts.join("/")] : [];
  });
}

/**
 * The scripts of the plugin's programs its package.json declares (`household.processes[].script`, relative,
 * `/`-separated, without `./`), read leniently: the only `.py` files a plugin may hold (p5-design.md §3.8). Data run by
 * Household for it, never transpiled or imported. The manifest's own check refuses a wrong entry.
 */
export function declaredScripts(root: string): string[] {
  let raw: unknown;
  try { raw = JSON.parse(readPluginManifest(root)); } catch { return []; }
  const processes = (raw as { household?: { processes?: unknown } } | null)?.household?.processes;
  if (!Array.isArray(processes)) return [];
  return processes.flatMap((each) => {
    const path = each && typeof each === "object" ? (each as { script?: unknown }).script : undefined;
    if (typeof path !== "string" || !path.startsWith("./")) return [];
    const parts = path.slice(2).split("/");
    return parts.every((part) => part && part !== "." && part !== "..") ? [parts.join("/")] : [];
  });
}

/** Whether `rel` (a path inside the plugin's folder) is in one of the `data` folders. */
const inData = (rel: string, data: readonly string[]) => data.some((folder) => rel === folder || rel.startsWith(`${folder}/`));

/** Why `specifier`, imported from `file` (relative to `root`), is not allowed; undefined when it is. */
function specifierProblem(root: string, file: string, specifier: string, files: ReadonlySet<string>, data: readonly string[] = []): string | undefined {
  if (specifier.startsWith("node:")) return PLUGIN_NODE_MODULES.includes(specifier) ? undefined : `${specifier} is not one of the node modules a plugin may import (${PLUGIN_NODE_MODULES.join(", ")})`;
  const shown = JSON.stringify(specifier.slice(0, 80));
  if (specifier.startsWith("bun:")) return `${shown}: Bun's own modules are not allowed`;
  if (specifier.startsWith("file:")) return `${shown}: a file: URL is not allowed; import with a relative path`;
  if (specifier.startsWith("#")) return `${shown}: package imports (#…) are not allowed`;
  if (specifier.startsWith("/") || /^[A-Za-z]:[\\/]/.test(specifier)) return `${shown}: an absolute path is not allowed; import with a relative path`;
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return `${shown}: a package import is not allowed (Bun would fetch it from the internet); a plugin imports only its own files`;
  if (/[?#\\]/.test(specifier)) return `${shown}: a query, a fragment or a backslash is not allowed in an import`;
  const ext = extname(specifier);
  if (ext.toLowerCase() === ".py") return `${shown}: a script (.py) is run by Household for the plugin (ctx.process), never imported`;
  if (!SOURCE.has(ext) && !DATA.has(ext)) return `${shown}: a relative import names its file with its extension (./store.ts), never a folder`;
  const target = resolve(dirname(join(root, file)), specifier);
  if (target !== root && !target.startsWith(root + sep)) return `${shown}: it reaches outside the plugin's folder`;
  const rel = relative(root, target).split(sep).join("/");
  if (!files.has(rel)) return `${shown}: no such file in the plugin's folder`;
  if (inData(rel, data)) return `${shown}: a file of one of its skills is data for bots, never imported`;
  return undefined;
}

/**
 * Checks every file of a plugin's folder (H2): what may be there at all, then each source file's imports (Bun's
 * transpiler) and its transpiled text. Resolves to every problem, none when it passes. Nothing is run or imported. The
 * folders of its skills (`dataFolders`) are data: no file there is transpiled, none may be imported, and a source file
 * there is refused (what else they may hold is the skills' check, infra/skill-copy.ts).
 */
export function scanPluginFolder(root: string, transpiler: (loader: "ts" | "tsx" | "js") => PluginTranspiler = pluginTranspiler): ScanProblem[] {
  const problems: ScanProblem[] = [];
  const entries = walk(root, problems);
  const data = dataFolders(root);
  const scripts = declaredScripts(root);
  const files = new Set(entries.filter((each) => each.kind === "file").map((each) => each.rel));
  // A script it declares must be there (the run reads it), however its folder is laid out.
  for (const script of scripts) if (!files.has(script)) problems.push({ file: script, what: "a script its manifest declares (household.processes) is not in the plugin's folder" });
  // First what needs no transpiling: names, the source text's own refusals, every file's imports.
  const sources: { rel: string; code: string; reader: PluginTranspiler; imports: { path: string; kind: string }[] }[] = [];
  for (const entry of entries) {
    if (entry.kind !== "file") continue;
    const name = entry.rel.split("/").at(-1)!;
    const ext = extname(name).toLowerCase();
    const refused = REFUSED_EXTENSIONS.get(ext) ?? REFUSED_NAMES.get(name.toLowerCase());
    if (refused) { problems.push({ file: entry.rel, what: `${refused} is not allowed in a plugin` }); continue; }
    if (name.toLowerCase() === "package.json" && entry.rel !== "package.json") { problems.push({ file: entry.rel, what: "a package.json inside the plugin's folder is not allowed: it would change how its files load" }); continue; }
    // A Python file only as a script it declares, run by Household for it (ctx.process), within its size.
    if (ext === ".py") {
      if (!scripts.includes(entry.rel)) problems.push({ file: entry.rel, what: "a .py file is in a plugin only as the script of a program its manifest declares (household.processes)" });
      else if (entry.size > SCRIPT_MAX_BYTES) problems.push({ file: entry.rel, what: `${entry.size} bytes: a script is at most ${SCRIPT_MAX_BYTES / 1024} KiB` });
      continue;
    }
    if (inData(entry.rel, data)) {
      if (SOURCE.has(ext)) problems.push({ file: entry.rel, what: "a source file in one of its skills' folders: a skill holds data for bots only, never code" });
      continue;
    }
    if (!SOURCE.has(ext)) continue;
    if (problems.length >= MAX_SCAN_PROBLEMS) { problems.push({ file: ".", what: "and more problems, not looked at one by one" }); break; }
    if (entry.size > MAX_SOURCE_BYTES) { problems.push({ file: entry.rel, what: `${entry.size} bytes: a source file of a plugin is at most ${MAX_SOURCE_BYTES / 1024 / 1024} MiB` }); continue; }
    const code = new TextDecoder().decode(readNoFollow(entry.path, entry.rel));
    problems.push(...sourceProblems(entry.rel, code));
    const reader = transpiler(loaderOf(ext));
    let imports: { path: string; kind: string }[];
    try {
      imports = reader.scanImports(code);
    } catch (error) {
      problems.push({ file: entry.rel, what: `it does not parse (${String((error as Error)?.message ?? error).split("\n")[0]!.slice(0, 200)})` });
      continue;
    }
    // Its line found only for the one problem said (the check stops at a file's first): linear however many imports.
    const lineOfImport = (specifier: string) => {
      const at = code.indexOf(JSON.stringify(specifier).slice(1, -1));
      return at >= 0 ? lineOf(code, at) : undefined;
    };
    for (const { path, kind } of imports) {
      const problem = kind === "require-call" || kind === "require-resolve" ? "require() is not allowed: import with a relative path and its extension" : specifierProblem(root, entry.rel, path, files, data);
      if (!problem) continue;
      const line = lineOfImport(path);
      problems.push({ file: entry.rel, ...(line ? { line } : {}), what: problem });
      break;
    }
    sources.push({ rel: entry.rel, code, reader, imports });
  }
  // A folder refused so far is never transformed, no file of it: transforming is where Bun would run a macro.
  if (problems.length) return capped(problems);
  for (const { rel, code, reader, imports } of sources) {
    let output: string;
    try {
      output = reader.transformSync(code);
    } catch (error) {
      problems.push({ file: rel, what: `it does not parse (${String((error as Error)?.message ?? error).split("\n")[0]!.slice(0, 200)})` });
      continue;
    }
    for (const { pattern, what } of OUTPUT_PATTERNS) {
      for (const match of output.matchAll(pattern)) {
        problems.push({ file: rel, line: sourceLine(code, output, lineOf(output, match.index), match[0]), what });
        break;
      }
    }
    // Every import() left must have a string literal for its specifier, and be one the scan saw: a computed one is
    // refused even where dead code balances the count.
    const literal = imports.filter((each) => each.kind === "dynamic-import").length;
    const calls = [...output.matchAll(/\bimport\s*\(/g)];
    const computed = calls.find((call) => !/^import\s*\(\s*(["'])[^"'\n]*\1\s*\)/.test(output.slice(call.index, call.index + 300)));
    if (computed || calls.length !== literal) {
      const at = computed ?? calls[0];
      problems.push({ file: rel, line: at ? sourceLine(code, output, lineOf(output, at.index), "import(") : 1, what: "a computed import() is not allowed: import each file by its relative path" });
    }
  }
  return capped(problems);
}

/** At most `MAX_SCAN_PROBLEMS`, then one entry saying there are more (the folder is refused either way). */
function capped(problems: ScanProblem[]): ScanProblem[] {
  return problems.length <= MAX_SCAN_PROBLEMS ? problems : [...problems.slice(0, MAX_SCAN_PROBLEMS), { file: ".", what: "and more problems, not looked at one by one" }];
}

/** A folder Household or a bot owns, that a plugin's source may neither be inside nor hold. */
export interface GuardedFolder {
  path: string;
  /** Why it is refused, in the owner's words. */
  refusal: string;
}

/** The real path of `path`, or of its nearest existing parent with the rest joined: how two folders are compared. */
function realOf(path: string): string {
  try { return realpathSync(path); } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realOf(parent), relative(parent, path));
  }
}

const within = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/**
 * Why `source` may not be added as a plugin, or undefined: it is inside one of `folders`, or holds one. Both sides are
 * compared by their real paths, so a link or a `..` cannot slip past.
 */
export function sourceOverlap(source: string, folders: readonly GuardedFolder[]): string | undefined {
  const real = realOf(source);
  for (const folder of folders) {
    const guarded = realOf(folder.path);
    if (within(real, guarded) || within(guarded, real)) return folder.refusal;
  }
  return undefined;
}

/** Staging copies older than this are removed (`sweepStaging`). */
export const STAGING_TTL_MS = 10 * 60_000;

/** Removes the staging copies older than `STAGING_TTL_MS` (or every one, `all`). */
export function sweepStaging(staging: string, now: number, all = false): void {
  let names: string[];
  try { names = readdirSync(staging); } catch { return; }
  for (const name of names) {
    const path = join(staging, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) continue;
    if (all || now - stat.mtimeMs > STAGING_TTL_MS) rmSync(path, { recursive: true, force: true });
  }
}
