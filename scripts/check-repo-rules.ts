#!/usr/bin/env bun
// Checks the mechanical rules of AGENTS.md against src/ and web/ with a per-file ratchet.
//
//   bun scripts/check-repo-rules.ts                  check against scripts/repo-rules-baseline.json
//   bun scripts/check-repo-rules.ts --list           also print every hit as file:line
//   bun scripts/check-repo-rules.ts --write          lock in improvements (rewrite the baseline)
//   bun scripts/check-repo-rules.ts --write --allow-increase
//                                                    also accept higher counts (moved code; say why in the PR)
//
// The baseline holds, per rule, how many hits each file has today. A file may never have more than its baseline
// (a file missing from it has 0). When a file has fewer, the check fails too and asks for --write, so the
// improvement is locked in and the count can only go down.
//
// Files: .ts and .tsx under src/ and web/, without tests (*.test.ts[x]) and declarations (*.d.ts). Each is parsed
// with oxc-parser; a file it cannot parse stops the check with the file name.
//
// Matching:
// - Import sites: `import`, `export … from`, `import x = require(…)`, `import(…)` and type-position `import("…")`.
//   Type-only ones (`import type`, all specifiers `type`, `import type x = require`, type positions) count for every
//   import rule except web-no-server-values. An `import(…)` whose specifier is not a literal (a template without
//   substitutions is one) counts against the file's import rule, since nobody can tell where it goes: core, infra,
//   adapter or web, and adapter-registry-only anywhere else outside the registries. Specifiers resolve to repository
//   paths and compare by whole path segments.
// - no-commonjs-loaders: production code is ESM, and a module loader would go around the import rules. Counted:
//   any value import of "node:module" or "module" (static, `import()`, export-from), a use of a `createRequire`
//   imported from it by name, a run-time `import x = require(…)`, every reference to `require` (a call, a value, a
//   declaration of that name), and every reference to a `module` the file doesn't declare (`module.require`,
//   `module["require"]`, `const { require } = module`). Methods named `require` on other objects
//   (`this.require(…)`, a class's `require` method) don't count.
//
// These rules catch honest mistakes; they are not a security boundary against code written to evade them.
// - vendor-names counts what branches on a vendor, case-insensitive and inside longer words: identifiers
//   (`telegramApi`, `CLAUDE_AUTH_DIR`), string literals and templates without whitespace ("codex",
//   "claude-code-tmux"), regular expressions, and value imports of vendor packages (VENDOR_PACKAGES). Prose (a string
//   or a template with whitespace anywhere in its text, JSX text), comments and module specifiers don't count; the
//   code inside a template's substitutions does. Homes, where a vendor may be named:
//   the adapter folders, the four registries, and a folder or a file named after the vendor or `<vendor>-connector…`.
// - module-mutable-state counts top-level `let`/`var`, any `var` outside a function or namespace (it lands in
//   module scope), and a top-level `const x = new Map/Set/WeakMap/WeakSet` that the module changes (`x.set(…)`,
//   `x["add"](…)`, …); a `let` collection already counts as a `let`.
//   A call on a parameter or local of the same name doesn't count; the scope walk treats a `var` as scoped to its
//   block, which only matters for a function-level `var` shadowing a module collection.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { parseSync } from "oxc-parser";

export const BASELINE_FILE = "scripts/repo-rules-baseline.json";
const COMMAND = "bun scripts/check-repo-rules.ts";

export const RULES = {
  "core-imports": "src/core is pure: it imports only src/core and the pure packages zod, tldts and node:url. Put the IO in src/infra behind an interface and pass it in (AGENTS.md, Layers).",
  "infra-no-app": "src/infra never imports src/app, src/cli or an adapter. Move the shared piece down into core or infra, or take it as a parameter (AGENTS.md, Layers).",
  "adapter-imports": "An adapter imports only src/core and its own folder (npm packages are fine), never another adapter, app or infra. Put what it needs into the AgentAdapter or Channel contract in core (AGENTS.md, Layers).",
  "adapter-registry-only": "Only the registries (app/agents.ts, app/kinds.ts, app/channels.ts, app/channel-fields.ts) import adapters. Go through a registry, or add what you need to the AgentAdapter or Channel contract (AGENTS.md, Layers).",
  "web-no-server-values": "web/ reaches the daemon over /api only. From src/ it imports types (`import type`) and IO-free helpers from src/core; add an /api route for the rest (AGENTS.md, Layers).",
  "vendor-names": "Vendor names (telegram, slack, whatsapp, claude, codex, anthropic, openai) and vendor packages belong in the adapters, the registries and modules named after that vendor. Ask the adapter or registry for what differs instead of naming the vendor (AGENTS.md, Layers; Harnesses and messengers).",
  "module-mutable-state": "No mutable module state: no top-level let/var and no module-level Map/Set that code changes. Keep the state in an object and pass it through constructors and parameters (AGENTS.md, Layers).",
  "no-commonjs-loaders": "Use a static `import` or `import()` with a literal specifier; module loaders bypass the layer rules (AGENTS.md, Layers).",
} as const;
export type RuleId = keyof typeof RULES;
const RULE_IDS = Object.keys(RULES) as RuleId[];

export interface Hit { rule: RuleId; file: string; line: number; detail: string }
/** rule → file → count; only non-zero counts. */
export type Counts = Record<RuleId, Record<string, number>>;

// ---------------------------------------------------------------------------------------------------------------
// The syntax tree (ESTree with TypeScript and JSX nodes, as oxc-parser returns it)

// oxc's own node types are a large union; the rules only need a node's type, offsets and named children.
type AstNode = { type: string; start: number; end: number } & Record<string, any>;

const isNode = (v: unknown): v is AstNode => typeof v === "object" && v !== null && typeof (v as { type?: unknown }).type === "string";

function children(node: AstNode): AstNode[] {
  const out: AstNode[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    if (Array.isArray(value)) for (const v of value) { if (isNode(v)) out.push(v); }
    else if (isNode(value)) out.push(value);
  }
  return out;
}

function parse(file: string, src: string): AstNode {
  const result = parseSync(file, src, { sourceType: "module", lang: file.endsWith(".tsx") ? "tsx" : "ts" });
  const error = result.errors.find((e) => e.severity === "Error");
  if (error) {
    const at = error.labels[0]?.start;
    throw new Error(`${file}${at === undefined ? "" : `:${lineAt(src, at)}`}: oxc-parser cannot parse this file: ${error.message}`);
  }
  return result.program as unknown as AstNode;
}

function lineAt(src: string, offset: number): number {
  let line = 1;
  for (let i = src.indexOf("\n"); i !== -1 && i < offset; i = src.indexOf("\n", i + 1)) line++;
  return line;
}

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

/** The names a binding pattern declares. */
function patternNames(node: AstNode | null | undefined): string[] {
  if (!node) return [];
  switch (node.type) {
    case "Identifier": return [node.name];
    case "ObjectPattern": return node.properties.flatMap((p: AstNode) => patternNames(p.type === "RestElement" ? p.argument : p.value));
    case "ArrayPattern": return node.elements.flatMap((e: AstNode | null) => patternNames(e));
    case "AssignmentPattern": return patternNames(node.left);
    case "RestElement": return patternNames(node.argument);
    case "TSParameterProperty": return patternNames(node.parameter);
    default: return [];
  }
}

/** Names a node introduces into the scope it opens (functions, blocks, loops, catch), for shadowing. */
function scopeNames(node: AstNode): string[] | undefined {
  if (FUNCTIONS.has(node.type)) return [...node.params.flatMap(patternNames), ...(node.type === "FunctionExpression" && node.id ? [node.id.name] : [])];
  if (node.type === "BlockStatement" || node.type === "StaticBlock" || node.type === "SwitchStatement") {
    const statements: AstNode[] = node.type === "SwitchStatement" ? node.cases.flatMap((c: AstNode) => c.consequent) : node.body;
    return statements.flatMap((s) => {
      if (s.type === "VariableDeclaration") return s.declarations.flatMap((d: AstNode) => patternNames(d.id));
      if ((s.type === "FunctionDeclaration" || s.type === "ClassDeclaration") && s.id) return [s.id.name];
      return [];
    });
  }
  if (node.type === "ForStatement" || node.type === "ForInStatement" || node.type === "ForOfStatement") {
    const decl = node.type === "ForStatement" ? node.init : node.left;
    return decl?.type === "VariableDeclaration" ? decl.declarations.flatMap((d: AstNode) => patternNames(d.id)) : [];
  }
  if (node.type === "CatchClause") return patternNames(node.param);
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Import sites

export interface ImportSite {
  /** The module specifier, or undefined for a runtime import whose specifier is computed. */
  spec: string | undefined;
  line: number;
  typeOnly: boolean;
  how: string;
}

/** The property name of `a.b` or `a["b"]`, when it is static. */
function memberName(member: AstNode): string | undefined {
  return member.computed ? staticString(member.property) : member.property.type === "Identifier" ? member.property.name : undefined;
}

/** A string literal, or a template literal without substitutions. */
function staticString(node: AstNode | undefined): string | undefined {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

/** The import sites of a module, and the specifier nodes (which vendor-names leaves to the import rules). */
export function importSites(program: AstNode, src: string): { sites: ImportSite[]; specifiers: Set<AstNode> } {
  const sites: ImportSite[] = [];
  const specifiers = new Set<AstNode>();
  const add = (node: AstNode, source: AstNode | undefined, typeOnly: boolean, how: string) => {
    if (source) specifiers.add(source);
    sites.push({ spec: staticString(source), line: lineAt(src, node.start), typeOnly, how });
  };
  const visit = (node: AstNode) => {
    switch (node.type) {
      case "ImportDeclaration": {
        const named: AstNode[] = node.specifiers;
        add(node, node.source, node.importKind === "type" || (named.length > 0 && named.every((s) => s.type === "ImportSpecifier" && s.importKind === "type")), "import");
        break;
      }
      case "ExportNamedDeclaration":
        if (node.source) {
          const named: AstNode[] = node.specifiers;
          add(node, node.source, node.exportKind === "type" || (named.length > 0 && named.every((s) => s.exportKind === "type")), "export from");
        }
        break;
      case "ExportAllDeclaration":
        add(node, node.source, node.exportKind === "type", "export from");
        break;
      case "TSImportEqualsDeclaration":
        if (node.moduleReference?.type === "TSExternalModuleReference") add(node, node.moduleReference.expression, node.importKind === "type", "import = require");
        break;
      case "TSImportType": // `import("./x").T`, `typeof import("./x")`
        add(node, node.source ?? node.argument?.literal, true, "import() type");
        break;
      case "ImportExpression":
        add(node, node.source, false, "import()");
        break;
    }
    for (const child of children(node)) visit(child);
  };
  visit(program);
  return { sites, specifiers };
}

type Target = { repo: string } | { pkg: string };

function target(file: string, spec: string): Target {
  if (spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../")) return { repo: posix.normalize(posix.join(posix.dirname(file), spec)) };
  if (/^(node|bun):/.test(spec)) return { pkg: spec };
  const parts = spec.split("/");
  return { pkg: spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]! };
}

// ---------------------------------------------------------------------------------------------------------------
// Where a file sits

const REGISTRIES = new Set(["src/app/agents.ts", "src/app/kinds.ts", "src/app/channels.ts", "src/app/channel-fields.ts"]);
const CORE_PACKAGES = new Set(["zod", "tldts", "node:url"]);
const ABOVE_INFRA = ["src/app", "src/cli", "src/agent-adapters", "src/channel-adapters"];
const VENDORS = /telegram|slack|whatsapp|claude|codex|anthropic|openai/gi;
/** Packages that are one vendor's client or harness: package name or `@scope/` → vendor. */
export const VENDOR_PACKAGES: Record<string, string> = {
  openai: "openai",
  "@openai/": "openai",
  "@anthropic-ai/": "anthropic",
  "@slack/": "slack",
  baileys: "whatsapp",
};

/** `path` is `dir` or inside it, by whole path segments. */
const under = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);
const isAdapterPath = (path: string) => under(path, "src/agent-adapters") || under(path, "src/channel-adapters");

/** `src/agent-adapters/<name>` for a file in an adapter, else undefined. */
function adapterDir(file: string): string | undefined {
  return /^src\/(agent|channel)-adapters\/[^/]+(?=\/)/.exec(file)?.[0];
}

function vendorOfPackage(pkg: string): string | undefined {
  return Object.entries(VENDOR_PACKAGES).find(([name]) => (name.endsWith("/") ? pkg.startsWith(name) : pkg === name))?.[1];
}

/**
 * Where a vendor's name may appear: anywhere in the adapters and the registries, and in modules named after the
 * vendor: a folder (`infra/slack/`), a file (`infra/inbox-pollers/telegram.ts`) or `<vendor>-connector…`
 * (`app/slack-connectors.ts`, `core/whatsapp-connectors.ts`).
 */
export function vendorHome(file: string, vendor: string): boolean {
  if (isAdapterPath(file) || REGISTRIES.has(file)) return true;
  const segments = file.split("/");
  const base = segments.pop()!.replace(/\.tsx?$/, "");
  return segments.includes(vendor) || base === vendor || base.startsWith(`${vendor}-connector`);
}

// ---------------------------------------------------------------------------------------------------------------
// Rules

const MUTATORS = new Set(["set", "add", "delete", "clear"]);
const COLLECTIONS = new Set(["Map", "Set", "WeakMap", "WeakSet"]);

function importHits(file: string, sites: ImportSite[], hit: (rule: RuleId, line: number, detail: string) => void) {
  const ownAdapter = adapterDir(file);
  // The import rule of the layer the file is in, for imports nobody can resolve. Elsewhere outside the registries,
  // such an import could reach an adapter.
  const layerRule: RuleId | undefined = under(file, "src/core") ? "core-imports"
    : under(file, "src/infra") ? "infra-no-app"
    : ownAdapter ? "adapter-imports"
    : under(file, "web") ? "web-no-server-values"
    : REGISTRIES.has(file) ? undefined
    : "adapter-registry-only";
  for (const site of sites) {
    if (site.spec === undefined) {
      if (layerRule) hit(layerRule, site.line, `${site.how} with a computed specifier`);
      continue;
    }
    const to = target(file, site.spec);
    const detail = site.spec;
    if ("pkg" in to) {
      if (under(file, "src/core") && !CORE_PACKAGES.has(to.pkg)) hit("core-imports", site.line, detail);
      const vendor = vendorOfPackage(to.pkg);
      if (vendor && !site.typeOnly && !vendorHome(file, vendor)) hit("vendor-names", site.line, `${vendor} package "${site.spec}"`);
      continue;
    }
    const repo = to.repo;
    if (under(file, "src/core") && !under(repo, "src/core")) hit("core-imports", site.line, detail);
    if (under(file, "src/infra") && ABOVE_INFRA.some((d) => under(repo, d))) hit("infra-no-app", site.line, detail);
    if (ownAdapter && !under(repo, "src/core") && !under(repo, ownAdapter)) hit("adapter-imports", site.line, detail);
    if (!ownAdapter && !REGISTRIES.has(file) && isAdapterPath(repo)) hit("adapter-registry-only", site.line, detail);
    if (under(file, "web") && !site.typeOnly && under(repo, "src") && !under(repo, "src/core")) hit("web-no-server-values", site.line, detail);
  }
}

function vendorHits(file: string, program: AstNode, specifiers: Set<AstNode>, src: string, hit: (rule: RuleId, line: number, detail: string) => void) {
  const counted = new Set<string>(); // `{ a }` and `import { a }` hold the same identifier twice
  const count = (node: AstNode, kind: string, text: string) => {
    const at = `${node.start}:${node.end}`;
    if (counted.has(at)) return;
    counted.add(at);
    for (const m of text.matchAll(VENDORS)) {
      const vendor = m[0].toLowerCase();
      if (!vendorHome(file, vendor)) hit("vendor-names", lineAt(src, node.start), `${vendor} ${kind} ${JSON.stringify(text.length > 70 ? `${text.slice(0, 67)}...` : text)}`);
    }
  };
  const visit = (node: AstNode) => {
    if (specifiers.has(node)) return;
    if (node.type === "Identifier" || node.type === "JSXIdentifier" || node.type === "PrivateIdentifier") count(node, "identifier", node.name);
    else if (node.type === "Literal" && node.regex) count(node, "regex", `/${node.regex.pattern}/`);
    else if (node.type === "Literal" && typeof node.value === "string" && !/\s/.test(node.value)) count(node, "string", node.value);
    else if (node.type === "TemplateLiteral") {
      // A template is prose when any of its text has whitespace; its substitutions are code either way.
      const texts: string[] = node.quasis.map((q: AstNode) => q.value.cooked ?? q.value.raw);
      if (!texts.some((t) => /\s/.test(t))) node.quasis.forEach((q: AstNode, i: number) => count(q, "template", texts[i]!));
      for (const expression of node.expressions as AstNode[]) visit(expression);
      return;
    }
    for (const child of children(node)) visit(child);
  };
  visit(program);
}

function stateHits(program: AstNode, src: string, hit: (rule: RuleId, line: number, detail: string) => void) {
  const topLevel = new Set<AstNode>();
  const collections = new Map<string, number>();
  for (const statement of program.body as AstNode[]) {
    const decl = statement.type === "VariableDeclaration" ? statement : statement.declaration?.type === "VariableDeclaration" ? statement.declaration : undefined;
    if (!decl || decl.declare) continue;
    topLevel.add(decl);
    if (decl.kind === "let" || decl.kind === "var") {
      hit("module-mutable-state", lineAt(src, decl.start), `${decl.kind} ${decl.declarations.flatMap((d: AstNode) => patternNames(d.id)).join(", ")}`);
    }
    if (decl.kind === "const") for (const d of decl.declarations as AstNode[]) {
      if (d.id.type === "Identifier" && d.init?.type === "NewExpression" && d.init.callee.type === "Identifier" && COLLECTIONS.has(d.init.callee.name)) collections.set(d.id.name, lineAt(src, decl.start));
    }
  }

  const mutated = new Set<string>();
  const scopes: Set<string>[] = [];
  const visit = (node: AstNode, inFunction: boolean) => {
    // A `var` outside any function (or namespace) is module state even inside a block or loop.
    if (node.type === "VariableDeclaration" && node.kind === "var" && !inFunction && !node.declare && !topLevel.has(node)) {
      hit("module-mutable-state", lineAt(src, node.start), `var ${node.declarations.flatMap((d: AstNode) => patternNames(d.id)).join(", ")} outside a function`);
    }
    if (node.type === "CallExpression" && node.callee.type === "MemberExpression" && node.callee.object.type === "Identifier") {
      const name: string = node.callee.object.name;
      const method = memberName(node.callee);
      if (collections.has(name) && method !== undefined && MUTATORS.has(method) && !scopes.some((s) => s.has(name))) mutated.add(name);
    }
    const names = scopeNames(node);
    if (names) scopes.push(new Set(names));
    const fn = inFunction || FUNCTIONS.has(node.type) || node.type === "StaticBlock" || node.type === "TSModuleDeclaration";
    for (const child of children(node)) visit(child, fn);
    if (names) scopes.pop();
  };
  for (const statement of program.body as AstNode[]) visit(statement, false);
  for (const [name, line] of collections) if (mutated.has(name)) hit("module-mutable-state", line, `module-level ${name} is changed at run time`);
}

const NON_COMPUTED_KEYS = new Set(["Property", "MethodDefinition", "PropertyDefinition", "AccessorProperty", "TSPropertySignature", "TSMethodSignature"]);
const MODULE_PACKAGES = new Set(["node:module", "module"]);

/** Every name the module declares anywhere: variables, parameters, functions, classes, imports, catch bindings. */
function declaredNames(program: AstNode): Set<string> {
  const names = new Set<string>();
  const visit = (node: AstNode) => {
    if (node.type === "VariableDeclarator") patternNames(node.id).forEach((n) => names.add(n));
    if (FUNCTIONS.has(node.type)) node.params.flatMap(patternNames).forEach((n: string) => names.add(n));
    if (node.type === "CatchClause") patternNames(node.param).forEach((n) => names.add(n));
    if (/^(Import(Default|Namespace)?Specifier)$/.test(node.type)) names.add(node.local.name);
    if (/^(FunctionDeclaration|FunctionExpression|ClassDeclaration|ClassExpression|TSImportEqualsDeclaration|TSEnumDeclaration|TSModuleDeclaration)$/.test(node.type) && node.id?.type === "Identifier") names.add(node.id.name);
    for (const child of children(node)) visit(child);
  };
  visit(program);
  return names;
}

function loaderHits(program: AstNode, sites: ImportSite[], src: string, hit: (rule: RuleId, line: number, detail: string) => void) {
  // The loader API lives in node:module; importing it at all counts, however it is bound.
  for (const site of sites) if (site.spec !== undefined && MODULE_PACKAGES.has(site.spec) && !site.typeOnly) hit("no-commonjs-loaders", site.line, `imports ${site.spec}`);
  // Uses of `createRequire` imported by name, aliases included (the import itself counted above).
  const createRequireNames = new Set<string>();
  for (const statement of program.body as AstNode[]) {
    if (statement.type !== "ImportDeclaration" || !MODULE_PACKAGES.has(statement.source.value)) continue;
    for (const s of statement.specifiers as AstNode[]) if (s.type === "ImportSpecifier" && (s.imported.name ?? s.imported.value) === "createRequire") createRequireNames.add(s.local.name);
  }
  // ESM has no `module` global: a `module` the file doesn't declare is CommonJS's.
  const freeModule = !declaredNames(program).has("module");
  const counted = new Set<string>(); // one node can be reachable twice (`{ require }`)
  const report = (node: AstNode, detail: string) => {
    const at = `${node.start}:${node.end}`;
    if (counted.has(at)) return;
    counted.add(at);
    hit("no-commonjs-loaders", lineAt(src, node.start), detail);
  };
  const visit = (node: AstNode, skip?: AstNode) => {
    if (node === skip || node.type === "ImportDeclaration") return;
    if (node.type === "TSImportEqualsDeclaration" && node.importKind !== "type" && node.moduleReference?.type === "TSExternalModuleReference") report(node, "import = require");
    if (node.type === "Identifier" && (node.name === "require" || createRequireNames.has(node.name) || (freeModule && node.name === "module"))) report(node, `uses ${node.name}`);
    // A method or property name (`this.require`, `private require(…)`) is not the loader.
    const name = node.type === "MemberExpression" && !node.computed ? node.property : NON_COMPUTED_KEYS.has(node.type) && !node.computed ? node.key : undefined;
    for (const child of children(node)) visit(child, node.type === "Property" && node.shorthand ? undefined : name);
  };
  visit(program);
}

/** Hits of every rule in one file; `file` is relative to the repository root with `/` separators. */
export function checkFile(file: string, src: string): Hit[] {
  const hits: Hit[] = [];
  const hit = (rule: RuleId, line: number, detail: string) => hits.push({ rule, file, line, detail });
  const program = parse(file, src);
  const { sites, specifiers } = importSites(program, src);
  importHits(file, sites, hit);
  vendorHits(file, program, specifiers, src, hit);
  stateHits(program, src, hit);
  loaderHits(program, sites, src, hit);
  return hits.sort((a, b) => a.line - b.line || RULE_IDS.indexOf(a.rule) - RULE_IDS.indexOf(b.rule));
}

/** The production sources the rules cover: .ts and .tsx under src/ and web/, without tests and declarations. */
export function sourceFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (rel: string) => {
    for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
      const path = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && !entry.name.startsWith(".")) walk(path);
      } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        files.push(path);
      }
    }
  };
  for (const dir of ["src", "web"]) if (existsSync(join(root, dir))) walk(dir);
  return files.sort();
}

export function collectHits(root: string): Hit[] {
  const errors: string[] = [];
  const hits = sourceFiles(root).flatMap((file) => {
    try {
      return checkFile(file, readFileSync(join(root, file), "utf8"));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      return [];
    }
  });
  if (errors.length) throw new Error(errors.join("\n"));
  return hits;
}

export function countHits(hits: Hit[]): Counts {
  // Without a prototype, so a file named like `__proto__` or `constructor` is just a key.
  const counts = Object.fromEntries(RULE_IDS.map((r) => [r, Object.create(null)])) as Counts;
  for (const h of hits) counts[h.rule][h.file] = (counts[h.rule][h.file] ?? 0) + 1;
  return counts;
}

// ---------------------------------------------------------------------------------------------------------------
// Baseline and report

/** Reads and validates the baseline; a missing file is an empty baseline. */
export function readBaseline(root: string): Counts {
  const path = join(root, BASELINE_FILE);
  const counts = countHits([]);
  if (!existsSync(path)) return counts;
  const fail = (problem: string): never => {
    throw new Error(`${BASELINE_FILE} is not a valid baseline: ${problem}. Fix it, or delete it and run \`${COMMAND} --write --allow-increase\`.`);
  };
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObject(data)) return fail("it is not a JSON object");
  const extra = Object.keys(data).filter((k) => k !== "//" && k !== "rules");
  if (extra.length) fail(`unknown key ${JSON.stringify(extra[0])}`);
  const rules = Object.hasOwn(data, "rules") ? data.rules : {};
  if (!isObject(rules)) return fail('"rules" is not an object');
  for (const [rule, files] of Object.entries(rules)) {
    if (!Object.hasOwn(RULES, rule)) fail(`unknown rule ${JSON.stringify(rule)}`);
    if (!isObject(files)) return fail(`${rule} is not an object of file counts`);
    for (const [file, count] of Object.entries(files)) {
      if (!file || file.includes("\\") || file.startsWith("/") || posix.normalize(file) !== file || file === ".." || file.startsWith("../")) fail(`${rule}: ${JSON.stringify(file)} is not a relative repository path`);
      if (typeof count !== "number" || !Number.isInteger(count) || count < 0) fail(`${rule}: ${file} has ${JSON.stringify(count)}, not a count`);
      if ((count as number) > 0) counts[rule as RuleId][file] = count as number;
    }
  }
  return counts;
}

function writeBaseline(root: string, counts: Counts) {
  const rules = Object.fromEntries(RULE_IDS.map((rule) => [rule, Object.fromEntries(Object.entries(counts[rule]).sort(([a], [b]) => (a < b ? -1 : 1)))]));
  const data = { "//": `Per-file counts of known debt, written by \`${COMMAND} --write\`. They may only go down; see CONTRIBUTING.md.`, rules };
  mkdirSync(dirname(join(root, BASELINE_FILE)), { recursive: true });
  writeFileSync(join(root, BASELINE_FILE), `${JSON.stringify(data, null, 2)}\n`);
}

interface Change { rule: RuleId; file: string; live: number; baseline: number }

export function compare(baseline: Counts, live: Counts): { worse: Change[]; better: Change[] } {
  const worse: Change[] = [];
  const better: Change[] = [];
  for (const rule of RULE_IDS) {
    const files = new Set([...Object.keys(baseline[rule]), ...Object.keys(live[rule])]);
    for (const file of [...files].sort()) {
      const change = { rule, file, live: live[rule][file] ?? 0, baseline: baseline[rule][file] ?? 0 };
      if (change.live > change.baseline) worse.push(change);
      else if (change.live < change.baseline) better.push(change);
    }
  }
  return { worse, better };
}

const totals = (counts: Counts) => RULE_IDS.map((r) => `${r} ${Object.values(counts[r]).reduce((a, b) => a + b, 0)}`).join(", ");

function describeWorse(worse: Change[], hits: Hit[]): string[] {
  const out: string[] = [];
  for (const rule of RULE_IDS) {
    const changes = worse.filter((c) => c.rule === rule);
    if (!changes.length) continue;
    out.push(`${rule}: ${RULES[rule]}`);
    for (const c of changes) {
      out.push(`  ${c.file}: ${c.live} (baseline ${c.baseline})`);
      for (const h of hits.filter((h) => h.rule === rule && h.file === c.file)) out.push(`    ${h.file}:${h.line}  ${h.detail}`);
    }
  }
  return out;
}

/** Runs the check as the command line does; returns the exit code and the text to print. */
export function runCli(args: string[], root: string): { code: number; output: string } {
  const write = args.includes("--write");
  const allowIncrease = args.includes("--allow-increase");
  const unknown = args.filter((a) => !["--write", "--allow-increase", "--list"].includes(a));
  if (unknown.length) return { code: 2, output: `Unknown arguments: ${unknown.join(" ")}\nUsage: ${COMMAND} [--list] [--write [--allow-increase]]\n` };

  let hits: Hit[];
  let baseline: Counts;
  try {
    hits = collectHits(root);
    baseline = readBaseline(root);
  } catch (error) {
    return { code: 1, output: `Repo rules: cannot check.\n${error instanceof Error ? error.message : String(error)}\n` };
  }
  const live = countHits(hits);
  const { worse, better } = compare(baseline, live);
  const out: string[] = [];

  if (args.includes("--list")) {
    for (const rule of RULE_IDS) {
      const ruleHits = hits.filter((h) => h.rule === rule);
      out.push(`${rule} (${ruleHits.length})`);
      for (const h of ruleHits) out.push(`  ${h.file}:${h.line}  ${h.detail}`);
    }
    out.push("");
  }

  if (write) {
    if (worse.length && !allowIncrease) {
      out.push("Repo rules: not writing the baseline, these counts went up. Fix them; if you only moved existing code, rerun with --allow-increase and say so in the PR.", ...describeWorse(worse, hits));
      return { code: 1, output: `${out.join("\n")}\n` };
    }
    writeBaseline(root, live);
    out.push(`Repo rules: wrote ${BASELINE_FILE} (${totals(live)}).`);
    if (worse.length) out.push("Raised for:", ...worse.map((c) => `  ${c.rule}  ${c.file}: ${c.baseline} -> ${c.live}`));
    return { code: 0, output: `${out.join("\n")}\n` };
  }

  if (!worse.length && !better.length) {
    out.push(`Repo rules: OK (${totals(live)}).`);
    return { code: 0, output: `${out.join("\n")}\n` };
  }
  if (worse.length) {
    out.push("Repo rules: these files have more hits than their baseline (see AGENTS.md):", ...describeWorse(worse, hits));
  }
  if (better.length) {
    if (worse.length) out.push("");
    out.push(`Repo rules: these files improved. Lock it in with \`${COMMAND} --write\` and commit ${BASELINE_FILE}:`);
    for (const c of better) out.push(`  ${c.rule}  ${c.file}: ${c.live} (baseline ${c.baseline})`);
  }
  return { code: 1, output: `${out.join("\n")}\n` };
}

if (import.meta.main) {
  const root = dirname(import.meta.dir);
  const { code, output } = runCli(process.argv.slice(2), root);
  (code === 0 ? process.stdout : process.stderr).write(output);
  process.exit(code);
}
