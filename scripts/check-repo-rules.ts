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
// improvement is locked in and the count can only go down (scripts/ratchet.ts, shared with scripts/lint.ts).
//
// Files: .ts and .tsx under src/ and web/, without tests (*.test.ts[x]) and declarations (*.d.ts). Each is parsed
// with oxc-parser; a file it cannot parse stops the check with the file name.
//
// Matching:
// - Import sites: `import`, `export … from`, `import x = require(…)`, `import(…)` and type-position `import("…")`.
//   Type-only ones (`import type`, all specifiers `type`, `import type x = require`, type positions) count for every
//   import rule except web-no-server-values. An `import(…)` whose specifier is not a literal (a template without
//   substitutions is one) counts against the file's import rule, since nobody can tell where it goes: core, infra,
//   adapter, plugin or web, and adapter-registry-only everywhere else, the registries included. The one exception is
//   the plugin loader (PLUGIN_LOADER): its first computed `import()` is the one that loads a local plugin's checked
//   entry, and is not counted; any other there is. Specifiers resolve to repository paths (an extension, `.ts` say,
//   is part of the path) and compare by whole path segments.
// - Plugins (src/plugins/<id>/, bundled plugins): plugin-imports counts every import of a plugin's file but its own
//   folder by a relative specifier with its extension (`./store.ts`: a local copy of the plugin is loaded by that
//   exact path), `import type` from src/plugin-api, and the node: modules of PLUGIN_NODE_MODULES. Only
//   src/app/plugins.ts imports a plugin (adapter-registry-only), but for a type-only import of a plugin's
//   `api-types.ts` (the response types the web and the CLI show). plugin-api-types-only counts anything in
//   src/plugin-api that is not a type: a value import or export, a statement that runs, a type imported from
//   outside src/core and packages.
// - plugin-ids counts, outside the plugins and src/app/plugins.ts (PLUGIN_ID_EXEMPT), string literals and templates
//   without substitutions that name a bundled plugin: code that branches on a plugin instead of asking its
//   contribution. The names come from src/plugins/*/package.json (its id and `household.provides`); with no plugin
//   there the rule has nothing to count.
//   - Its context tag (`household-<id>`) and its tool names (`<id>_…`, with `-` as `_`) count wherever they are: they
//     are made for the plugin and mean nothing else.
//   - Its id, channel kinds, platforms and features are often common words ("memory", "http"), so they count only
//     where the code says that is what they are: the value of a property, variable, parameter or JSX attribute named
//     for that sort of name (the name ends in kind(s), platform(s), feature(s), plugin(s) or pluginId(s), any case:
//     `kind`, `channelKinds`, `PLATFORMS`, `HOUSE_FEATURES`), a comparison with or an assignment to one
//     (`owner.platform === "http"`), a `case` of a switch on one, an index into one (`features["memory"]`), a list
//     asked whether it holds one (`["http-endpoint"].includes(channel.kind)`, `.has`), through arrays, `new Set(…)`
//     and `new Map(…)`, `as`, `satisfies`, `?:`, `||`/`??` and literal types (`platform: "http" | "web"`). A channel
//     kind counts where a kind is named, a platform where a platform is, a feature where a feature is; the id where
//     any of them is (a feature plugin's switch is named by its id). So an inbox's `source.kind === "http"` is not the platform
//     "http", and a VM's memory backing ("memory" as `root`, `backing`) is not the plugin memory. A name elsewhere (a
//     call's argument, a list in a variable named otherwise) is not counted: the price of keeping common words out of
//     the debt. Patterns that hide a plugin's name from it, so don't write them: a one-letter parameter or variable
//     (`(k) => k === "http-endpoint"`), an id under a generic key (`{ id: "memory" }`), and a constant declared
//     under an unrelated name first and compared later (`const ENDPOINT = "http-endpoint"; … kind === ENDPOINT`).
//   - A line that says why it names a plugin (a `plugin-ids: <reason>` comment on the line, or on a comment line just
//     before) is not counted.
//   - The frozen migration histories (FROZEN_HISTORIES) are not counted: what a past step wrote stays as it was.
// - no-commonjs-loaders: production code is ESM, and a module loader would go around the import rules. Counted:
//   any value import of "node:module" or "module" (static, `import()`, export-from), a use of a `createRequire`
//   imported from it by name, a run-time `import x = require(…)`, every reference to `require` (a call, a value, a
//   declaration of that name), Bun's `import.meta.require` (read, indexed or destructured), and every reference to a
//   `module` the file doesn't declare (`module.require`, `module["require"]`, `const { require } = module`). Methods
//   named `require` on other objects (`this.require(…)`, a class's `require` method) don't count.
//
// - plugin-image counts, for a bundled harness plugin (`household.provides.harnesses[].image` in its package.json: the
//   folder its image is built from, `context`, and the files of it the daemon shares, `shared`; p6-design.md §3.3):
//   - in a daemon file (in the plugin, outside the context), any import that resolves into the context but a shared
//     file named by its exact path with its extension, and any text- or file-import (`with { type: "text" }`) of one;
//   - in a shared file, an import of anything but another shared file (an `import type` from src/plugin-api aside, as
//     plugin-imports has it) and any `node:` module: it runs in the daemon and in the guest alike;
//   - in a guest-only file (in the context, not shared), an import of a repository file outside the context, and a
//     computed `import()` (plugin-imports, which it is not under, would count that);
//   - a link (symlink) anywhere in the context, or the context itself one;
//   - in the context's Dockerfiles, a `FROM` without a digest (`@sha256:`; a stage of its own and `scratch` aside, and
//     `FROM ${NAME}` of a global ARG, declared once before the first FROM, whose default has one), files copied from
//     an image without one (`COPY --from=`, `RUN --mount=…,from=`) and a download piped into a shell (`curl … | sh`);
//   - in .github/workflows/images.yml, a build argument for such an ARG (it would replace the pinned default).
// - scout-image counts, for the standard scout image's folder (src/scout-image: guest files, built FROM a harness's
//   image in images.yml):
//   - any import from src/ or web/ that resolves into it;
//   - a link anywhere in it, or the folder itself one;
//   - in its Dockerfile, a `FROM` not pinned as plugin-image has it, but for `FROM ${AGENT_IMAGE}` of a global ARG
//     declared once with no default (a build without it fails); its last `FROM` not that one (the image is its
//     harness's image plus tools); files taken from an image (`COPY --from=`, `RUN --mount=…,from=`) that is not a
//     stage of its own, scratch or an image by digest (counted in harness images' Dockerfiles too, as plugin-image);
//     an npm install without `--ignore-scripts`; in any of its other files, a download piped into a shell (by logical
//     line: a `\` continues it); in its package.json and package-lock.json, an npm lifecycle script or a package
//     with an install script;
//   - in .github/workflows/images.yml, any AGENT_IMAGE build argument but exactly the parent its scout leg verified
//     (`AGENT_IMAGE=${{ steps.parent.outputs.ref }}`), a build argument for another of its global ARGs, and any
//     `build-contexts` (it would replace an image or a stage a build names).
//
// These rules catch honest mistakes; they are not a security boundary against code written to evade them.
// - vendor-names counts what branches on a vendor, case-insensitive and inside longer words: identifiers
//   (`telegramApi`, `CLAUDE_AUTH_DIR`), string literals and templates without whitespace ("codex",
//   "claude-code-tmux"), regular expressions, and value imports of vendor packages (VENDOR_PACKAGES). Prose (a string
//   or a template with whitespace anywhere in its text, JSX text), comments and module specifiers don't count; the
//   code inside a template's substitutions does. Homes, where a vendor may be named (AGENTS.md's seams): the adapter
//   folders, the six registries, a bundled harness plugin's folder (`src/plugins/claude-code/`: what an agent adapter's
//   folder was, p6-design.md D15), and a folder or file named after the vendor or `<vendor>-connector…` files or folders,
//   or a bundled sign-in plugin's folder `src/plugins/<vendor>-signin/` (p68-design.md §2.1), only there, or a bundled
//   sign-in plugin's folder for its own vendors (`src/plugins/codex-chatgpt/`: a credential source booting a harness's
//   image, P6.9).
// - home-paths counts, outside src/app/homes.ts and src/core/names.ts (where they are defined), every reference to
//   `petVolume` or `homesDirectory` (and the homes module's names outside its allowlist and marked daemon lines),
//   every template or concatenation ending in `.home` or into `homes/`, every `join(…)` or `resolve(…)` with a literal
//   "homes", and every `as HomeVolume` cast. It catches honest mistakes; deliberate evasions (an array's `join`, a
//   generic brand helper, raw `fs` calls on a computed path) are left to code review.
// - module-mutable-state counts top-level `let`/`var`, any `var` outside a function or namespace (it lands in
//   module scope), and a top-level `const x = new Map/Set/WeakMap/WeakSet` that the module changes (`x.set(…)`,
//   `x["add"](…)`, …); a `let` collection already counts as a `let`.
//   A call on a parameter or local of the same name doesn't count; the scope walk treats a `var` as scoped to its
//   block, which only matters for a function-level `var` shadowing a module collection.

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { parseSync } from "oxc-parser";
import { checkRatchet, runRatchet, type Hit as RatchetHit, type Ratchet, type RatchetRun } from "./ratchet";

export const BASELINE_FILE = "scripts/repo-rules-baseline.json";
const COMMAND = "bun scripts/check-repo-rules.ts";

export const RULES = {
  "core-imports": "src/core is pure: it imports only src/core and the pure packages zod, tldts and node:url. Put the IO in src/infra behind an interface and pass it in (AGENTS.md, Layers).",
  "infra-no-app": "src/infra never imports src/app, src/cli or an adapter. Move the shared piece down into core or infra, or take it as a parameter (AGENTS.md, Layers).",
  "adapter-imports": "An adapter imports only src/core and its own folder (npm packages are fine), never another adapter, app or infra. Put what it needs into the AgentAdapter or Channel contract in core (AGENTS.md, Layers).",
  "adapter-registry-only": "Only the registries (app/agents.ts, app/kinds.ts, app/channels.ts, app/channel-fields.ts, app/connectors.ts, app/plugins.ts) import adapters, and only app/plugins.ts imports plugins (a view may `import type` a plugin's api-types.ts). Go through a registry, or add what you need to the AgentAdapter or Channel contract or the plugin's contributions (AGENTS.md, Layers).",
  "web-no-server-values": "web/ reaches the daemon over /api only. From src/ it imports types (`import type`) and IO-free helpers from src/core; add an /api route for the rest (AGENTS.md, Layers).",
  "vendor-names": "Vendor names (telegram, slack, whatsapp, claude, codex, anthropic, openai) and vendor packages belong in the adapters, the registries, a bundled harness plugin's folder and modules named after that vendor. Ask the adapter or registry for what differs instead of naming the vendor (AGENTS.md, Layers; Harnesses and messengers).",
  "module-mutable-state": "No mutable module state: no top-level let/var and no module-level Map/Set that code changes. Keep the state in an object and pass it through constructors and parameters (AGENTS.md, Layers).",
  "no-commonjs-loaders": "Use a static `import` or `import()` with a literal specifier; module loaders bypass the layer rules (AGENTS.md, Layers).",
  "plugin-imports": "A plugin (src/plugins/<id>/) imports only its own folder, by a relative path with its extension (`./store.ts`), types from src/plugin-api (`import type`) and node:crypto. What it needs of Household at run time comes through ctx and lib: no other module of the repository, no npm package, nothing a local copy of the plugin could not load (AGENTS.md, Layers).",
  "plugin-api-types-only": "src/plugin-api holds only types (`export type`, interfaces, `import type` from src/core and packages): plugins import nothing from it at run time, so a local plugin needs none of Household's files. Put a value plugins need into PluginLib, handed over in ctx (AGENTS.md, Layers).",
  "plugin-ids": "Core code names no plugin: a plugin's id, the channel kinds, platforms, features and context tag it provides, and its `<id>_` tool names belong in the plugin and src/app/plugins.ts. Ask the registry or the plugin's contribution for what differs (AGENTS.md, Layers; contract P3).",
  "plugin-image": "A harness plugin's image folder (`image.context`) is guest code: the daemon imports from it only the files its manifest shares (`image.shared`, by their exact path), shared files import only each other (no node: module), guest-only files only their folder, and every FROM (and every image files are copied from) is pinned by digest with no download piped into a shell (p6-design.md §3.3; AGENTS.md, Layers).",
  "scout-image": "The standard scout image's folder (src/scout-image) is guest code built FROM a harness's image: nothing in src/ or web/ imports it, it holds no link, Playwright's global module, its core and its command are linked to Household's defaults (src/scout-image/shim: the browsers found with no variable, Chromium through Household's proxy for both schemes), its Dockerfile pins every FROM by digest but its last, `FROM ${AGENT_IMAGE}` of a global ARG with no default, which images.yml passes only as the parent its scout leg verified (`AGENT_IMAGE=${{ steps.parent.outputs.ref }}`) and no other build argument or build context replaces, files come only from its stages or images by digest, npm runs no package scripts, and no download is piped into a shell (scouts v2, P1.0; AGENTS.md, Layers).",
  "home-paths": "Bots' home folders are named only in src/app/homes.ts. Write into a bot's home only through a HomeAccess handle bound to its incarnation (it hands out the HomeVolume the stores take); homeVolume/homesRoot are for the files listed in HOME_NAME_ALLOWED, each with its reason (AGENTS.md, Layers).",
} as const;
export type RuleId = keyof typeof RULES;
const RULE_IDS = Object.keys(RULES) as RuleId[];

export interface Hit extends RatchetHit { rule: RuleId }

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
  /** Its `with { type: … }` attribute (`text`, `file`, `json`), when it has one. */
  as?: string;
}

/** The `type` of an import's attributes (`with { type: "text" }`), static or in `import()`'s options. */
function attributeType(node: AstNode): string | undefined {
  const attributes: AstNode[] | undefined = node.attributes;
  const declared = attributes?.find((attribute) => (attribute.key?.name ?? attribute.key?.value) === "type");
  if (declared) return staticString(declared.value);
  const options: AstNode | undefined = node.options;
  const within = options?.type === "ObjectExpression" ? (options.properties as AstNode[]).find((property) => keyOf(property) === "with")?.value : undefined;
  const type = within?.type === "ObjectExpression" ? (within.properties as AstNode[]).find((property) => keyOf(property) === "type")?.value : undefined;
  return staticString(type);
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
    const as = attributeType(node);
    sites.push({ spec: staticString(source), line: lineAt(src, node.start), typeOnly, how, ...(as === undefined ? {} : { as }) });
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

export const REGISTRIES: ReadonlySet<string> = new Set(["src/app/agents.ts", "src/app/kinds.ts", "src/app/channels.ts", "src/app/channel-fields.ts", "src/app/connectors.ts", "src/app/plugins.ts"]);
/** The one registry that imports the bundled plugins. */
export const PLUGIN_REGISTRY = "src/app/plugins.ts";
/** The plugin loader: its first computed `import()` loads a local plugin's checked entry, the only one production code has. */
export const PLUGIN_LOADER = "src/app/plugin-loader.ts";
/** The node: modules a plugin may import (each added by review: what a plugin does to the host goes through ctx). */
export const PLUGIN_NODE_MODULES: ReadonlySet<string> = new Set(["node:crypto"]);
/** The extensions a plugin's relative import names (a local copy is loaded by that path, so it is spelled out). */
const PLUGIN_IMPORT_EXTENSIONS = /\.(ts|tsx|js|mjs|json|md|txt)$/;
/** Module files a plugin does not import: CommonJS (`.cjs`, `.cts`), `.mts`, and `.jsx`, which a plugin writes as `.tsx`. */
const PLUGIN_REFUSED_EXTENSIONS = /\.(cjs|cts|mts|jsx)$/;
const PLUGINS = "src/plugins";
const PLUGIN_API = "src/plugin-api";
/** Where plugin-ids does not count: the plugins themselves and their registry. */
export const PLUGIN_ID_EXEMPT: readonly string[] = [PLUGINS, PLUGIN_REGISTRY];
/**
 * The frozen migration histories, where plugin-ids does not count: a whole file, or the top-level lists of steps named
 * and everything of the file they reach (the steps, what they call, the constants they read). config-migrations.ts is
 * all history: its every function is a step or what one calls (app/migrations.ts's inbox renames included).
 * sqlite-schema.ts also holds the live `migrate` and the owners' wiring, which are counted.
 */
export const FROZEN_HISTORIES: Readonly<Record<string, "all" | readonly string[]>> = {
  "src/infra/config-migrations.ts": "all",
  "src/infra/sqlite-schema.ts": ["MIGRATIONS", "CORE_MIGRATIONS"],
};
const CORE_PACKAGES = new Set(["zod", "tldts", "node:url"]);
const ABOVE_INFRA = ["src/app", "src/cli", "src/agent-adapters", "src/channel-adapters", PLUGINS];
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

/** `src/plugins/<id>` for a file in a plugin, else undefined. */
function pluginDir(file: string): string | undefined {
  return /^src\/plugins\/[^/]+(?=\/)/.exec(file)?.[0];
}

/** A plugin's response types for the views (`src/plugins/<id>/api-types`, with or without `.ts`). */
const isPluginApiTypes = (path: string) => /^src\/plugins\/[^/]+\/api-types(\.ts)?$/.test(path);

function vendorOfPackage(pkg: string): string | undefined {
  return Object.entries(VENDOR_PACKAGES).find(([name]) => (name.endsWith("/") ? pkg.startsWith(name) : pkg === name))?.[1];
}

/**
 * Where a vendor's name may appear: anywhere in the adapters and the registries, and in modules named after the
 * vendor: a folder (`infra/slack/`), a file (`infra/inbox-pollers/telegram.ts`) or `<vendor>-connector…`, a file
 * (`app/slack-connectors.ts`, `core/whatsapp-connectors.ts`) or a folder (a connector plugin's, `plugins/slack-connector/`),
 * and a sign-in plugin's folder (`plugins/claude-signin/`, or a bundled one's for its own vendors: `plugins/codex-chatgpt/`).
 */
export function vendorHome(file: string, vendor: string, plugins: PluginNames = NO_PLUGIN_NAMES): boolean {
  if (isAdapterPath(file) || REGISTRIES.has(file)) return true;
  // A bundled harness plugin (one with an image folder): an agent adapter's folder, moved (p6-design.md §3.3, D15).
  const plugin = pluginDir(file);
  if (plugin !== undefined && plugins.images?.has(plugin)) return true;
  // A bundled sign-in plugin (a credential source booting a harness's image): the seam of the vendors it is for (its
  // folder's name, its sign-in VM's harness, its hosts), never of another (P6.9).
  if (plugin !== undefined && plugins.signins?.get(plugin)?.has(vendor)) return true;
  const segments = file.split("/");
  const base = segments.pop()!.replace(/\.tsx?$/, "");
  // A bundled sign-in plugin's own folder (`src/plugins/<vendor>-signin/`): that vendor's home, nowhere else.
  if (segments[0] === "src" && segments[1] === "plugins" && segments[2] === `${vendor}-signin`) return true;
  return segments.some((segment) => segment === vendor || segment.startsWith(`${vendor}-connector`)) || base === vendor || base.startsWith(`${vendor}-connector`);
}

// ---------------------------------------------------------------------------------------------------------------
// Rules

const MUTATORS = new Set(["set", "add", "delete", "clear"]);
const COLLECTIONS = new Set(["Map", "Set", "WeakMap", "WeakSet"]);

function importHits(file: string, sites: ImportSite[], hit: (rule: RuleId, line: number, detail: string) => void, plugins: PluginNames = NO_PLUGIN_NAMES) {
  const ownAdapter = adapterDir(file);
  const pluginFolder = pluginDir(file);
  // A harness plugin's image folder (plugin-image): a guest-only file there is no plugin code (plugin-imports skips it).
  const images = pluginFolder ? plugins.images?.get(pluginFolder) ?? [] : [];
  const image = images.find((each) => under(file, each.context));
  const shared = !!image && image.shared.has(file);
  const guestOnly = !!image && !shared;
  const ownPlugin = guestOnly ? undefined : pluginFolder;
  const inPluginApi = under(file, PLUGIN_API);
  // The import rule of the layer the file is in, for imports nobody can resolve. Everywhere else, the registries too,
  // such an import could reach an adapter or a plugin. In src/plugin-api it is a value, counted with the rest of them.
  const layerRule: RuleId | undefined = under(file, "src/core") ? "core-imports"
    : under(file, "src/infra") ? "infra-no-app"
    : ownAdapter ? "adapter-imports"
    : guestOnly ? "plugin-image"
    : ownPlugin ? "plugin-imports"
    : inPluginApi ? undefined
    : under(file, "web") ? "web-no-server-values"
    : "adapter-registry-only";
  // The loader's one computed import() is the one it is for.
  let loaderSite = file === PLUGIN_LOADER;
  for (const site of sites) {
    if (site.spec === undefined) {
      if (loaderSite && site.how === "import()") {
        loaderSite = false;
        continue;
      }
      if (layerRule) hit(layerRule, site.line, `${site.how} with a computed specifier`);
      continue;
    }
    const to = target(file, site.spec);
    const detail = site.spec;
    imageHits(file, site, to, images, image, hit);
    if ("pkg" in to) {
      if (under(file, "src/core") && !CORE_PACKAGES.has(to.pkg)) hit("core-imports", site.line, detail);
      if (ownPlugin && !PLUGIN_NODE_MODULES.has(to.pkg)) hit("plugin-imports", site.line, detail);
      if (inPluginApi && !site.typeOnly) hit("plugin-api-types-only", site.line, `a value import of ${detail}`);
      const vendor = vendorOfPackage(to.pkg);
      if (vendor && !site.typeOnly && !vendorHome(file, vendor, plugins)) hit("vendor-names", site.line, `${vendor} package "${site.spec}"`);
      continue;
    }
    const repo = to.repo;
    if (under(repo, SCOUT_IMAGE_CONTEXT)) hit("scout-image", site.line, `${detail}: guest files of the scout image`);
    if (under(file, "src/core") && !under(repo, "src/core")) hit("core-imports", site.line, detail);
    if (under(file, "src/infra") && ABOVE_INFRA.some((d) => under(repo, d))) hit("infra-no-app", site.line, detail);
    if (ownAdapter && !under(repo, "src/core") && !under(repo, ownAdapter)) hit("adapter-imports", site.line, detail);
    if (ownPlugin) {
      const own = under(repo, ownPlugin);
      const refused = PLUGIN_REFUSED_EXTENSIONS.exec(site.spec)?.[0];
      if (own && refused) hit("plugin-imports", site.line, `${detail}: a ${refused} file is not allowed (a plugin's modules are .ts, .tsx, .js or .mjs)`);
      else if (own && !PLUGIN_IMPORT_EXTENSIONS.test(site.spec)) hit("plugin-imports", site.line, `${detail} without its extension`);
      else if (!own && !(site.typeOnly && under(repo, PLUGIN_API))) hit("plugin-imports", site.line, detail);
    }
    if (inPluginApi && (!site.typeOnly || !under(repo, "src/core"))) hit("plugin-api-types-only", site.line, site.typeOnly ? `types from ${detail}, outside src/core` : `a value import of ${detail}`);
    if (!ownAdapter && !pluginFolder && !REGISTRIES.has(file) && isAdapterPath(repo)) hit("adapter-registry-only", site.line, detail);
    if (!pluginFolder && file !== PLUGIN_REGISTRY && under(repo, PLUGINS) && !(site.typeOnly && isPluginApiTypes(repo))) hit("adapter-registry-only", site.line, detail);
    if (under(file, "web") && !site.typeOnly && under(repo, "src") && !under(repo, "src/core")) hit("web-no-server-values", site.line, detail);
  }
}

/**
 * plugin-image's import rules for one import site of a file in a bundled plugin (`images`: its harnesses' image folders;
 * `image`: the one the file is in, if any).
 */
function imageHits(file: string, site: ImportSite, to: Target, images: readonly PluginImage[], image: PluginImage | undefined, hit: (rule: RuleId, line: number, detail: string) => void) {
  if (images.length === 0) return;
  const detail = site.spec!;
  if (!image) {
    // A daemon file: from an image folder only a shared file, by its exact path, never as text or a file.
    if (!("repo" in to)) return;
    const into = images.find((each) => under(to.repo, each.context));
    if (!into) return;
    if (site.as === "text" || site.as === "file") hit("plugin-image", site.line, `${detail}: a ${site.as} import of the image folder`);
    else if (!into.shared.has(to.repo)) hit("plugin-image", site.line, `${detail}: guest code (only the image's shared files, by their exact path)`);
    return;
  }
  if (image.shared.has(file)) {
    // A shared file: runs in the daemon and in the guest, so only other shared files (and types from plugin-api).
    if ("pkg" in to) { if (to.pkg.startsWith("node:")) hit("plugin-image", site.line, `${detail}: a shared file runs in the guest too, so no node: module`); return; }
    if (!image.shared.has(to.repo) && !(site.typeOnly && under(to.repo, PLUGIN_API))) hit("plugin-image", site.line, `${detail}: a shared file imports only the image's other shared files`);
    return;
  }
  // A guest-only file: its own folder, node: modules and the guest's packages.
  if ("repo" in to && !under(to.repo, image.context)) hit("plugin-image", site.line, `${detail}: guest code imports only its image folder`);
}

/**
 * A Dockerfile's instructions as Docker reads them: physical lines joined where one ends with the escape character
 * (a backslash, or what a leading `# escape=` directive names), comment lines skipped (inside a continuation too), and
 * blank lines inside a continuation skipped as BuildKit skips them; each with the
 * line it starts on (1-based).
 */
export function dockerInstructions(src: string): { line: number; text: string }[] {
  const lines = src.split("\n");
  let escape = "\\";
  // Parser directives: comment lines at the very top, before anything else.
  for (const line of lines) {
    const directive = /^\s*#\s*([a-z]+)\s*=\s*(\S+)\s*$/i.exec(line);
    if (!directive) break;
    if (directive[1]!.toLowerCase() === "escape" && (directive[2] === "`" || directive[2] === "\\")) escape = directive[2]!;
  }
  const out: { line: number; text: string }[] = [];
  let current: { line: number; text: string } | undefined;
  for (const [index, raw] of lines.entries()) {
    // A comment line (a parser directive included) is no instruction, and continues none.
    if (/^\s*#/.test(raw)) continue;
    // A blank line inside a continuation is skipped, as BuildKit skips it; it ends nothing.
    if (current && raw.trim() === "") continue;
    const continued = raw.trimEnd().endsWith(escape);
    const text = continued ? raw.trimEnd().slice(0, -escape.length) : raw;
    if (current) current.text += ` ${text}`;
    else current = { line: index + 1, text };
    if (!continued) { out.push(current); current = undefined; }
  }
  if (current) out.push(current);
  return out;
}

/**
 * The global ARGs of a Dockerfile (declared before its first `FROM`) whose default is pinned by digest and which it
 * declares only once (every name of a multi-name `ARG` counted, continued lines joined): `FROM ${NAME}` (or `$NAME`) of
 * one is pinned, as no build passes a `--build-arg` for it (checked in images.yml, `workflowBuildArgHits`).
 */
export function pinnedArgs(src: string): Set<string> {
  const declared = new Map<string, number>();
  const pinned = new Set<string>();
  let global = true;
  for (const { text } of dockerInstructions(src)) {
    if (/^\s*FROM\s/i.test(text)) global = false;
    const arg = /^\s*ARG\s+(.*)$/i.exec(text);
    if (!arg) continue;
    for (const word of arg[1]!.trim().split(/\s+/)) {
      const named = /^([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/.exec(word);
      if (!named) continue;
      declared.set(named[1]!, (declared.get(named[1]!) ?? 0) + 1);
      if (global && /@sha256:[0-9a-f]{64}$/.test(named[2] ?? "")) pinned.add(named[1]!);
    }
  }
  for (const name of [...pinned]) if (declared.get(name) !== 1) pinned.delete(name);
  return pinned;
}

/** A download piped into a shell (`curl … | sh`). */
const PIPED_DOWNLOAD = /\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/;

/**
 * plugin-image's Dockerfile rules: every `FROM` pinned by digest (a stage of its own, `scratch`, and a pinned global ARG
 * aside), no download piped into a shell. With `parent` (scout-image's, counted under that rule): `FROM ${<parent>}` of
 * a global ARG declared once with no default is the parent, and the last `FROM` must be it.
 */
export function dockerfileHits(file: string, src: string, parent?: string): Hit[] {
  const hits: Hit[] = [];
  const rule: RuleId = parent === undefined ? "plugin-image" : "scout-image";
  const stages = new Set<string>(["scratch"]);
  const args = pinnedArgs(src);
  const parentArg = parent !== undefined && unsetArgs(src).has(parent) ? parent : undefined;
  let last: { line: number; text: string; parent: boolean } | undefined;
  for (const { line, text } of dockerInstructions(src)) {
    const from = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(text);
    if (from) {
      const image = from[1]!;
      const arg = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(image);
      const name = arg ? arg[1] ?? arg[2]! : undefined;
      const viaArg = name !== undefined && args.has(name);
      const isParent = name !== undefined && name === parentArg;
      if (!stages.has(image.toLowerCase()) && !viaArg && !isParent && !/@sha256:[0-9a-f]{64}$/.test(image)) hit("FROM without a digest", line, text);
      if (from[2]) stages.add(from[2].toLowerCase());
      last = { line, text, parent: isParent };
    }
    if (PIPED_DOWNLOAD.test(text)) hit("a download piped into a shell", line, text);
    // Files taken from another image (`COPY --from=`, `RUN --mount=…,from=`): from a stage of its own, scratch, or an image by digest.
    for (const source of [...text.matchAll(/(?:^|\s)--from=(\S+)/gi), ...text.matchAll(/--mount=\S*?\bfrom=([^,\s]+)/gi)].map((match) => match[1]!)) {
      if (!stages.has(source.toLowerCase()) && !/^\d+$/.test(source) && !/@sha256:[0-9a-f]{64}$/.test(source)) hit("files from an image without a digest", line, text);
    }
    // npm runs packages' install scripts unless told not to: an unreviewed download and run.
    if (parent !== undefined && /\bnpm\s+(?:ci|install|i)\b/.test(text) && !/--ignore-scripts(?:=true)?(?=\s|$)/.test(text)) hit("npm installs without --ignore-scripts", line, text);
  }
  if (parent !== undefined && !last?.parent) hit(`its last FROM is not \${${parent}}, a global ARG declared once with no default`, last?.line ?? 1, last?.text ?? "");
  return hits;
  function hit(detail: string, line: number, text: string) { hits.push({ rule, file, line, detail: `${detail}: ${text.trim().slice(0, 70)}` }); }
}

/** The global ARGs of a Dockerfile (before its first `FROM`) declared once among them, with no default. */
export function unsetArgs(src: string): Set<string> {
  const declared = new Map<string, number>();
  const unset = new Set<string>();
  for (const { text } of dockerInstructions(src)) {
    if (/^\s*FROM\s/i.test(text)) break;
    const arg = /^\s*ARG\s+(.*)$/i.exec(text);
    if (!arg) continue;
    for (const word of arg[1]!.trim().split(/\s+/)) {
      const named = /^([A-Za-z_][A-Za-z0-9_]*)(=.*)?$/.exec(word);
      if (!named) continue;
      declared.set(named[1]!, (declared.get(named[1]!) ?? 0) + 1);
      if (named[2] === undefined) unset.add(named[1]!);
    }
  }
  for (const name of [...unset]) if (declared.get(name) !== 1) unset.delete(name);
  return unset;
}

/** The standard scout image's folder (scout-image): guest files, built FROM a harness's image. */
export const SCOUT_IMAGE_CONTEXT = "src/scout-image";
/** The scout image's parent ARG, and the one way images.yml may pass it: the parent its scout leg verified. */
export const SCOUT_PARENT_ARG = "AGENT_IMAGE";
export const SCOUT_PARENT_BUILD_ARG = "AGENT_IMAGE=${{ steps.parent.outputs.ref }}";

/**
 * scout-image's workflow rule: every line of images.yml that sets or passes AGENT_IMAGE does so as
 * `SCOUT_PARENT_BUILD_ARG`; none sets another of the scout Dockerfile's global ARGs (`args`: its snapshot, its base);
 * and no build replaces an image or a stage by `build-contexts`.
 */
export function scoutWorkflowHits(file: string, src: string, args: ReadonlySet<string> = new Set()): Hit[] {
  const hits: Hit[] = [];
  for (const [index, line] of src.split("\n").entries()) {
    if (/^\s*build-contexts\s*:|--build-context\b/.test(line)) hits.push({ rule: "scout-image", file, line: index + 1, detail: `build-contexts would replace an image or a stage the build names: ${line.trim().slice(0, 70)}` });
    for (const name of args) if (name !== SCOUT_PARENT_ARG && new RegExp(`\\b${name}\\s*[=:]|--build-arg\\s+${name}\\b`).test(line)) hits.push({ rule: "scout-image", file, line: index + 1, detail: `a build argument for ${name}, a pinned ARG of the scout image: ${line.trim().slice(0, 70)}` });
    if (!new RegExp(`\\b${SCOUT_PARENT_ARG}\\b`).test(line)) continue;
    const trimmed = line.trim();
    const sets = new RegExp(`\\b${SCOUT_PARENT_ARG}\\s*[=:]|--build-arg\\s+${SCOUT_PARENT_ARG}\\b`).test(line);
    if (sets && trimmed !== `build-args: ${SCOUT_PARENT_BUILD_ARG}`) hits.push({ rule: "scout-image", file, line: index + 1, detail: `${SCOUT_PARENT_ARG} set to anything but the verified parent: ${trimmed.slice(0, 70)}` });
  }
  return hits;
}

/** The workflow that builds the bundled harnesses' images in CI. */
export const IMAGES_WORKFLOW = ".github/workflows/images.yml";

/**
 * plugin-image's workflow rule: `images.yml` passes no build argument named `names` (the pinned global ARGs a FROM uses):
 * one would replace the digest-pinned default with whatever it says. Any line that sets one (`NAME=…`, in `build-args`
 * or anywhere else) or passes it (`--build-arg NAME`) counts.
 */
export function workflowBuildArgHits(file: string, src: string, names: ReadonlySet<string>): Hit[] {
  const hits: Hit[] = [];
  for (const [index, line] of src.split("\n").entries()) {
    for (const name of names) if (new RegExp(`\\b${name}\\s*=|--build-arg\\s+${name}\\b`).test(line)) hits.push({ rule: "plugin-image", file, line: index + 1, detail: `a build argument for ${name}, a digest-pinned ARG of a harness image: ${line.trim().slice(0, 70)}` });
  }
  return hits;
}

/**
 * What in src/plugin-api is not a type (plugin-api-types-only), besides its imports (`importHits`): a value exported
 * or re-exported without `type`, a statement that runs. Only interfaces, type aliases and type-only exports pass.
 */
function pluginApiHits(file: string, program: AstNode, src: string, hit: (rule: RuleId, line: number, detail: string) => void) {
  if (!under(file, PLUGIN_API)) return;
  const typeDeclaration = (node: AstNode | null | undefined) => node?.type === "TSInterfaceDeclaration" || node?.type === "TSTypeAliasDeclaration";
  for (const statement of program.body as AstNode[]) {
    const line = lineAt(src, statement.start);
    switch (statement.type) {
      case "ImportDeclaration":
      case "TSImportEqualsDeclaration":
        break; // its import site is counted
      case "ExportAllDeclaration":
        break; // an import site too
      case "ExportNamedDeclaration":
        if (statement.source) break; // an import site
        if (statement.declaration ? !typeDeclaration(statement.declaration) : statement.exportKind !== "type" && !(statement.specifiers as AstNode[]).every((s) => s.exportKind === "type")) hit("plugin-api-types-only", line, "exports a value");
        break;
      default:
        if (!typeDeclaration(statement)) hit("plugin-api-types-only", line, statement.type === "ExportDefaultDeclaration" ? "exports a value" : "a statement that runs");
    }
  }
}

/** What sort of name a plugin's manifest gives it, as plugin-ids reads where it stands: its id, a kind, a platform, a feature. */
type NameSort = "id" | "kind" | "platform" | "feature";

/** The names each bundled plugin's manifest gives it (plugin-ids). */
export interface PluginNames {
  /** Its id, channel kinds, platforms and features → the plugin's id and what sorts of name it is there. */
  names: ReadonlyMap<string, { plugin: string; sorts: ReadonlySet<NameSort> }>;
  /** Its context tag → the plugin's id: counted wherever it is. */
  tags: ReadonlyMap<string, string>;
  /** `<id>_`, with `-` as `_`, → the plugin's id: a tool name, counted wherever it is. */
  toolPrefixes: ReadonlyMap<string, string>;
  /** Each bundled harness plugin's image folders (plugin-image): `src/plugins/<id>` → its contexts and their shared files, as repository paths. */
  images?: ReadonlyMap<string, readonly PluginImage[]>;
  /**
   * Each bundled sign-in plugin's folder (`src/plugins/<id>`: one providing a credential source with sign-in VMs,
   * `utility`) → the vendors it is for: those its folder's name, its id, its sign-in VM's harness and its hosts name.
   */
  signins?: ReadonlyMap<string, ReadonlySet<string>>;
}

/** A harness's image folder in a bundled plugin (plugin-image): the context and the files of it the daemon shares, as repository paths. */
export interface PluginImage { context: string; shared: ReadonlySet<string> }

export const NO_PLUGIN_NAMES: PluginNames = { names: new Map(), tags: new Map(), toolPrefixes: new Map() };

/**
 * The names of the bundled plugins under `root` (src/plugins/<id>/package.json, its `household` field): its id and
 * what it provides. A manifest that is not one stops the check with its file and why; a folder without one has none.
 */
export function pluginNames(root: string): PluginNames {
  const dir = join(root, PLUGINS);
  if (!existsSync(dir)) return NO_PLUGIN_NAMES;
  const names = new Map<string, { plugin: string; sorts: Set<NameSort> }>();
  const tags = new Map<string, string>();
  const toolPrefixes = new Map<string, string>();
  const images = new Map<string, PluginImage[]>();
  const signins = new Map<string, Set<string>>();
  // In name order: which of two plugins a clash names does not depend on the file system.
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const path = `${PLUGINS}/${entry.name}/package.json`;
    if (!entry.isDirectory() || !existsSync(join(root, path))) continue;
    const bad = (why: string) => new Error(`${path}: ${why}: plugin-ids reads a bundled plugin's id and the names it provides from it`);
    let manifest: unknown;
    try {
      manifest = JSON.parse(readFileSync(join(root, path), "utf8"));
    } catch (error) {
      throw bad(`not JSON (${error instanceof Error ? error.message : String(error)})`);
    }
    const household = (manifest as { household?: unknown } | null)?.household as { id?: unknown; provides?: unknown } | undefined;
    if (typeof household?.id !== "string" || !household.id) throw bad("no household.id");
    const id = household.id;
    const provides = (household.provides ?? {}) as Record<string, unknown>;
    if (typeof provides !== "object" || provides === null || Array.isArray(provides)) throw bad("household.provides is not an object");
    const given: [string, NameSort | "tag"][] = [[id, "id"]];
    for (const [key, sort] of [["channelKinds", "kind"], ["platforms", "platform"], ["features", "feature"]] as const) {
      const list = provides[key];
      if (list === undefined) continue;
      if (!Array.isArray(list) || !list.every((name) => typeof name === "string" && name)) throw bad(`household.provides.${key} is not a list of names`);
      for (const name of list as string[]) given.push([name, sort]);
    }
    if (provides.contextTag !== undefined) {
      if (typeof provides.contextTag !== "string" || !provides.contextTag) throw bad("household.provides.contextTag is not a name");
      given.push([provides.contextTag, "tag"]);
    }
    for (const [name, sort] of given) {
      const other = names.get(name)?.plugin ?? tags.get(name);
      if (other !== undefined && other !== id) throw bad(`'${name}' is plugin ${other}'s too`);
      if (sort === "tag") tags.set(name, id);
      else names.set(name, { plugin: id, sorts: new Set([...(names.get(name)?.sorts ?? []), sort]) });
    }
    toolPrefixes.set(`${id.replaceAll("-", "_")}_`, id);
    // A sign-in plugin: a credential source whose sign-ins boot a harness's image (`utility`), a vendor's seam (P6.9).
    const sources = provides.credentialSources;
    const signing = Array.isArray(sources) ? (sources as { hosts?: unknown; utility?: { image?: { harness?: unknown }; hosts?: unknown } }[]).filter((source) => source?.utility !== undefined) : [];
    if (signing.length) {
      const named = [entry.name, id, ...signing.flatMap((source) => [source.utility?.image?.harness, ...(Array.isArray(source.utility?.hosts) ? source.utility.hosts : []), ...(Array.isArray(source.hosts) ? source.hosts : [])])].filter((each): each is string => typeof each === "string").join(" ");
      signins.set(`${PLUGINS}/${entry.name}`, new Set([...named.matchAll(VENDORS)].map((match) => match[0].toLowerCase())));
    }
    // Its harnesses' image folders (plugin-image), each a folder of its own and its shared files inside it.
    const harnesses = provides.harnesses;
    if (harnesses !== undefined && !Array.isArray(harnesses)) throw bad("household.provides.harnesses is not a list");
    for (const harness of (harnesses ?? []) as unknown[]) {
      const image = (harness as { image?: unknown } | null)?.image as { context?: unknown; shared?: unknown } | undefined;
      if (image?.context === undefined) continue;
      const folder = `${PLUGINS}/${entry.name}`;
      const context = typeof image.context === "string" ? posix.normalize(posix.join(folder, image.context)) : undefined;
      if (!context || !under(context, folder) || context === folder) throw bad("a harness's image.context is not a folder inside the plugin");
      const shared = image.shared === undefined ? [] : image.shared;
      if (!Array.isArray(shared) || !shared.every((file) => typeof file === "string" && file)) throw bad("a harness's image.shared is not a list of files");
      images.set(folder, [...(images.get(folder) ?? []), { context, shared: new Set((shared as string[]).map((file) => posix.normalize(posix.join(context, file)))) }]);
    }
  }
  return { names, tags, toolPrefixes, images, signins };
}

/** The sort of plugin name a property, variable or parameter of this name holds (`kind`, `channelKinds`, `PLATFORMS`, `pluginId`), if any. */
function sortNamedBy(name: string | undefined): NameSort | undefined {
  const words = name?.toLowerCase().replaceAll("_", "");
  if (words === undefined) return undefined;
  if (/kinds?$/.test(words)) return "kind";
  if (/platforms?$/.test(words)) return "platform";
  if (/features?$/.test(words)) return "feature";
  if (/plugin(id)?s?$/.test(words)) return "id";
  return undefined;
}

/** The name of what an expression reads (`kind`, `owner.platform`, `x?.["feature"]`, `channel!.kind`). */
function nameRead(node: AstNode | null | undefined): string | undefined {
  switch (node?.type) {
    case "Identifier": return node.name;
    case "MemberExpression": return memberName(node);
    case "ChainExpression":
    case "TSNonNullExpression":
    case "ParenthesizedExpression": return nameRead(node.expression);
    default: return undefined;
  }
}

/** A property's, field's or type member's key, when it is static. */
const keyOf = (node: AstNode) => (node.computed ? staticString(node.key) : node.key?.type === "Identifier" ? node.key.name : staticString(node.key));

/** Nodes a name passes through on its way to what names it: arrays, casts, `?:` and `||`, literal and union types. */
/** The collections whose constructor's argument a name passes through (`new Set(["http-endpoint"])`). */
const COLLECTION_CLASSES = new Set(["Set", "Map"]);
/** The methods that ask a list or collection whether it holds a value. */
const MEMBERSHIP = new Set(["includes", "has"]);
const TRANSPARENT = new Set(["ArrayExpression", "TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression", "LogicalExpression", "TSLiteralType", "TSUnionType", "TSTupleType", "TSTypeAnnotation"]);

/**
 * What names the literal at the end of `path` (the root first): the property, variable, parameter or attribute whose
 * value it is, what it is compared with or assigned to, the switch it is a case of, the object it indexes.
 */
function namedBy(path: readonly AstNode[]): string | undefined {
  let child = path.at(-1)!;
  for (let i = path.length - 2; i >= 0; i--) {
    const parent = path[i]!;
    const collection = (parent.type === "NewExpression" && parent.callee.type === "Identifier" && COLLECTION_CLASSES.has(parent.callee.name) && parent.arguments.includes(child));
    if (TRANSPARENT.has(parent.type) || collection || (parent.type === "ConditionalExpression" && parent.test !== child)) {
      child = parent;
      continue;
    }
    switch (parent.type) {
      case "Property": return parent.value === child ? keyOf(parent) : undefined;
      case "PropertyDefinition":
      case "AccessorProperty":
      case "TSPropertySignature": return parent.value === child || parent.typeAnnotation === child ? keyOf(parent) : undefined;
      case "Identifier": return parent.typeAnnotation === child ? parent.name : undefined; // a variable's or parameter's type
      case "VariableDeclarator": return parent.init === child ? nameRead(parent.id) : undefined;
      case "AssignmentPattern":
      case "AssignmentExpression": return parent.right === child ? nameRead(parent.left) : undefined;
      case "BinaryExpression": return ["===", "!==", "==", "!="].includes(parent.operator) ? nameRead(parent.left === child ? parent.right : parent.left) : undefined;
      case "SwitchCase": return parent.test === child ? nameRead(path[i - 1]?.discriminant) : undefined;
      case "MemberExpression": {
        if (parent.computed && parent.property === child) return nameRead(parent.object);
        // A list asked whether it holds one: `[…].includes(channel.kind)`, `new Set([…]).has(platform)`.
        const call = path[i - 1];
        const asks = parent.object === child && MEMBERSHIP.has(memberName(parent) ?? "") && call?.type === "CallExpression" && call.callee === parent;
        return asks ? nameRead(call.arguments[0]) : undefined;
      }
      case "JSXAttribute": return parent.value === child && parent.name?.type === "JSXIdentifier" ? parent.name.name : undefined;
      default: return undefined;
    }
  }
  return undefined;
}

/** The top-level statements of a frozen history (FROZEN_HISTORIES): those of `roots` and all they reach by name. */
function frozenStatements(program: AstNode, roots: readonly string[]): Set<AstNode> {
  const declared = new Map<string, AstNode>();
  for (const statement of program.body as AstNode[]) {
    const declaration = statement.type === "ExportNamedDeclaration" && statement.declaration ? statement.declaration : statement;
    if (declaration.type === "VariableDeclaration") for (const d of declaration.declarations as AstNode[]) for (const name of patternNames(d.id)) declared.set(name, statement);
    if ((declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration") && declaration.id) declared.set(declaration.id.name, statement);
  }
  const frozen = new Set<AstNode>();
  const queue = roots.flatMap((name) => declared.get(name) ?? []);
  const reach = (node: AstNode) => {
    if (node.type === "Identifier" && declared.has(node.name)) queue.push(declared.get(node.name)!);
    for (const child of children(node)) reach(child);
  };
  for (let statement = queue.pop(); statement; statement = queue.pop()) {
    if (frozen.has(statement)) continue;
    frozen.add(statement);
    reach(statement);
  }
  return frozen;
}

/** Literals that name a bundled plugin outside it (plugin-ids). */
function pluginIdHits(file: string, program: AstNode, specifiers: Set<AstNode>, src: string, plugins: PluginNames, hit: (rule: RuleId, line: number, detail: string) => void) {
  const history = FROZEN_HISTORIES[file];
  if ((plugins.names.size === 0 && plugins.tags.size === 0) || PLUGIN_ID_EXEMPT.some((exempt) => under(file, exempt)) || history === "all") return;
  const frozen = history ? frozenStatements(program, history) : new Set<AstNode>();
  const lines = src.split("\n");
  const marked = (line: number) => /plugin-ids:\s*\S/.test(lines[line - 1] ?? "") || (!!lines[line - 2]?.trim().startsWith("//") && /plugin-ids:\s*\S/.test(lines[line - 2]!));
  const count = (path: readonly AstNode[], text: string) => {
    const node = path.at(-1)!;
    const name = plugins.names.get(text);
    const sort = name && sortNamedBy(namedBy(path));
    const plugin = plugins.tags.get(text)
      ?? [...plugins.toolPrefixes].find(([prefix]) => text.startsWith(prefix) && text.length > prefix.length)?.[1]
      ?? (sort && (name.sorts.has(sort) || name.sorts.has("id")) ? name.plugin : undefined);
    const line = lineAt(src, node.start);
    if (plugin !== undefined && !marked(line)) hit("plugin-ids", line, `${JSON.stringify(text)}: plugin ${plugin}'s`);
  };
  const path: AstNode[] = [];
  const visit = (node: AstNode) => {
    if (specifiers.has(node) || frozen.has(node)) return;
    path.push(node);
    if (node.type === "Literal" && typeof node.value === "string") count(path, node.value);
    else if (node.type === "TemplateLiteral" && node.expressions.length === 0) count(path, node.quasis[0]?.value.cooked ?? "");
    for (const child of children(node)) visit(child);
    path.pop();
  };
  visit(program);
}

function vendorHits(file: string, program: AstNode, specifiers: Set<AstNode>, src: string, hit: (rule: RuleId, line: number, detail: string) => void, plugins: PluginNames = NO_PLUGIN_NAMES) {
  const counted = new Set<string>(); // `{ a }` and `import { a }` hold the same identifier twice
  const count = (node: AstNode, kind: string, text: string) => {
    const at = `${node.start}:${node.end}`;
    if (counted.has(at)) return;
    counted.add(at);
    for (const m of text.matchAll(VENDORS)) {
      const vendor = m[0].toLowerCase();
      if (!vendorHome(file, vendor, plugins)) hit("vendor-names", lineAt(src, node.start), `${vendor} ${kind} ${JSON.stringify(text.length > 70 ? `${text.slice(0, 67)}...` : text)}`);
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

const isImportMeta = (node: AstNode | null | undefined) => node?.type === "MetaProperty" && node.meta.name === "import" && node.property.name === "meta";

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
    // Bun's `import.meta.require` (`import.meta["require"]`, `const { require: load } = import.meta`) is require too.
    if (node.type === "MemberExpression" && isImportMeta(node.object) && memberName(node) === "require") report(node, "uses import.meta.require");
    if (node.type === "VariableDeclarator" && isImportMeta(node.init) && node.id.type === "ObjectPattern") {
      for (const p of node.id.properties as AstNode[]) if (p.type === "Property" && (p.computed ? staticString(p.key) : p.key.name ?? p.key.value) === "require") report(p, "uses import.meta.require");
    }
    // A method or property name (`this.require`, `private require(…)`) is not the loader.
    const name = node.type === "MemberExpression" && !node.computed ? node.property : NON_COMPUTED_KEYS.has(node.type) && !node.computed ? node.key : undefined;
    for (const child of children(node)) visit(child, node.type === "Property" && node.shorthand ? undefined : name);
  };
  visit(program);
}

/** The files that name bots' homes (home-paths): where each is defined. */
const HOME_PATH_OWNERS = new Set(["src/app/homes.ts", "src/core/names.ts"]);
/**
 * Where a home's name or the homes' folder may be used without a handle (home-paths), each for a reason that writes
 * into no bot's home outside its placement or deletion. Everything else writes through a `HomeHandle`.
 */
export const HOME_NAME_ALLOWED: Readonly<Record<string, string>> = {
  "src/app/pet-plane.ts": "the VMs' mounts, and a placement's own files, on the reload queue",
  "src/app/bot-data.ts": "a deletion's purge, on the reload queue under the home's lock",
  "src/app/runtime-services.ts": "the folder the runtime mounts homes from",
  "src/app/backup-runtime.ts": "a backup of the homes, the owner's, with the bots paused",
  "src/app/export.ts": "an export reads the homes",
  "src/app/import.ts": "an import restores the homes, the daemon stopped",
  "src/app/monitoring.ts": "reads how big a home is",
  "src/app/web-routes.ts": "shows the owner where a home is",
};
/** The path builders whose literal "homes" argument names the homes' folder by hand (home-paths). */
const PATH_BUILDERS = new Set(["join", "resolve"]);
const HOME_NAMES = new Set(["petVolume", "homesDirectory", "homeVolume", "homesRoot", "placementHome", "scoutInbox"]);
/**
 * Files allowed a home's name only on the lines that say why (a `home-paths: <reason>` comment on the line, or a
 * comment line just before): the composition root, where a new writer must not hide among the readers.
 */
export const HOME_NAME_MARKED: ReadonlySet<string> = new Set(["src/app/daemon.ts"]);

function homePathHits(file: string, program: AstNode, src: string, hit: (rule: RuleId, line: number, detail: string) => void) {
  if (HOME_PATH_OWNERS.has(file)) return;
  const lines = src.split("\n");
  const marked = (line: number) => HOME_NAME_MARKED.has(file) && (!!lines[line - 1]?.includes("home-paths:") || (!!lines[line - 2]?.trim().startsWith("//") && !!lines[line - 2]?.includes("home-paths:")));
  const allowed = (node: AstNode) => file in HOME_NAME_ALLOWED || marked(lineAt(src, node.start));
  const counted = new Set<string>(); // an import's `{ x }` is one name twice (imported and local)
  const visit = (node: AstNode) => {
    const named = node.type === "Identifier" && HOME_NAMES.has(node.name) && (!allowed(node) || node.name === "petVolume" || node.name === "homesDirectory");
    if (named && !counted.has(`${node.start}:${node.end}`)) {
      counted.add(`${node.start}:${node.end}`);
      hit("home-paths", lineAt(src, node.start), `uses ${node.name}`);
    }
    // A home made by a cast: only a handle hands one out.
    if ((node.type === "TSAsExpression" || node.type === "TSTypeAssertion" || node.type === "TSSatisfiesExpression") && node.typeAnnotation?.type === "TSTypeReference" && node.typeAnnotation.typeName?.name === "HomeVolume") hit("home-paths", lineAt(src, node.start), "makes a HomeVolume by a cast");
    if (node.type === "TemplateLiteral" && String((node.quasis as AstNode[]).at(-1)?.value?.raw ?? "").endsWith(".home")) hit("home-paths", lineAt(src, node.start), "builds a home's name");
    // By concatenation too: "household." + house + "." + pet + ".home", or a path into "homes/".
    if (node.type === "BinaryExpression" && node.operator === "+" && [node.left, node.right].some((side: AstNode) => (side.type === "Literal" || side.type === "StringLiteral") && typeof side.value === "string" && (side.value.endsWith(".home") || side.value.includes("homes/") || side.value.endsWith("/homes")))) hit("home-paths", lineAt(src, node.start), "builds a home's path by concatenation");
    if (node.type === "CallExpression" && ((node.callee.type === "Identifier" && PATH_BUILDERS.has(node.callee.name)) || (node.callee.type === "MemberExpression" && PATH_BUILDERS.has(node.callee.property?.name)))
      && (node.arguments as AstNode[]).some((arg) => (arg.type === "Literal" || arg.type === "StringLiteral") && arg.value === "homes")) hit("home-paths", lineAt(src, node.start), "builds the homes' folder");
    for (const child of children(node)) visit(child);
  };
  visit(program);
}

/**
 * Hits of every rule in one file; `file` is relative to the repository root with `/` separators. `plugins`: the bundled
 * plugins' names (`pluginNames`), for plugin-ids.
 */
export function checkFile(file: string, src: string, plugins: PluginNames = NO_PLUGIN_NAMES): Hit[] {
  const hits: Hit[] = [];
  const hit = (rule: RuleId, line: number, detail: string) => hits.push({ rule, file, line, detail });
  const program = parse(file, src);
  const { sites, specifiers } = importSites(program, src);
  importHits(file, sites, hit, plugins);
  pluginApiHits(file, program, src, hit);
  pluginIdHits(file, program, specifiers, src, plugins, hit);
  vendorHits(file, program, specifiers, src, hit, plugins);
  stateHits(program, src, hit);
  loaderHits(program, sites, src, hit);
  homePathHits(file, program, src, hit);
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
  const plugins = pluginNames(root);
  const hits = sourceFiles(root).flatMap((file) => {
    try {
      return checkFile(file, readFileSync(join(root, file), "utf8"), plugins);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      return [];
    }
  });
  // The bundled harness plugins' image folders (plugin-image): no link anywhere in one (it could lead the image's build,
  // or the daemon's import of a shared file, out of the folder), and their Dockerfiles.
  const pinned = new Set<string>();
  for (const image of [...(plugins.images?.values() ?? [])].flat()) {
    if (!existsSync(join(root, image.context))) continue;
    if (lstatSync(join(root, image.context)).isSymbolicLink()) { hits.push({ rule: "plugin-image", file: image.context, line: 1, detail: "the image folder is a link" }); continue; }
    const walk = (rel: string) => {
      for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
        const path = `${rel}/${entry.name}`;
        if (entry.isSymbolicLink()) hits.push({ rule: "plugin-image", file: path, line: 1, detail: "a link in the image folder" });
        else if (entry.isDirectory()) walk(path);
        else if (rel === image.context && /^Dockerfile/.test(entry.name)) {
          const src = readFileSync(join(root, path), "utf8");
          hits.push(...dockerfileHits(path, src));
          for (const name of pinnedArgs(src)) pinned.add(name);
        }
      }
    };
    walk(image.context);
  }
  // The standard scout image's folder (scout-image): no link, its Dockerfile's FROMs, no download piped into a shell.
  const scoutArgs = new Set<string>();
  hits.push(...scoutFolderHits(root, pinned, scoutArgs));
  // A pinned ARG stays pinned only while CI's build passes nothing for it.
  if (existsSync(join(root, IMAGES_WORKFLOW))) {
    const workflow = readFileSync(join(root, IMAGES_WORKFLOW), "utf8");
    hits.push(...workflowBuildArgHits(IMAGES_WORKFLOW, workflow, pinned), ...scoutWorkflowHits(IMAGES_WORKFLOW, workflow, scoutArgs));
  }
  if (errors.length) throw new Error(errors.join("\n"));
  return hits;
}

/**
 * scout-image's folder rules (`SCOUT_IMAGE_CONTEXT` in `root`), adding its Dockerfiles' pinned ARGs to `pinned` and all
 * their global ARGs to `args`.
 */
function scoutFolderHits(root: string, pinned: Set<string>, args: Set<string> = new Set()): Hit[] {
  const hits: Hit[] = [];
  const context = SCOUT_IMAGE_CONTEXT;
  const stat = lstatSync(join(root, context), { throwIfNoEntry: false });
  if (!stat) return hits;
  if (stat.isSymbolicLink()) return [{ rule: "scout-image", file: context, line: 1, detail: "the scout image folder is a link" }];
  const walk = (rel: string) => {
    for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
      const path = `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) hits.push({ rule: "scout-image", file: path, line: 1, detail: "a link in the scout image folder" });
      else if (entry.isDirectory()) walk(path);
      else if (rel === context && /^Dockerfile/.test(entry.name)) {
        const src = readFileSync(join(root, path), "utf8");
        hits.push(...dockerfileHits(path, src, SCOUT_PARENT_ARG), ...scoutPlaywrightHits(path, src));
        for (const name of pinnedArgs(src)) pinned.add(name);
        for (const name of globalArgs(src)) args.add(name);
      } else if (entry.name === "package.json" || entry.name === "package-lock.json") {
        hits.push(...npmScriptHits(path, readFileSync(join(root, path), "utf8")));
      } else if (!/\.json$/.test(entry.name)) {
        for (const { line, text } of shellLines(readFileSync(join(root, path), "utf8"))) {
          if (PIPED_DOWNLOAD.test(text)) hits.push({ rule: "scout-image", file: path, line, detail: `a download piped into a shell: ${text.trim().slice(0, 70)}` });
        }
      }
    }
  };
  walk(context);
  return hits;
}

/**
 * Where the scout image's Playwright is found by a scout (its global module and core, through Node's global folder, and
 * its command), each linked to Household's defaults (`src/scout-image/shim`): the browsers found with no variable (a
 * harness may pass its commands a fixed list of them) and Chromium through Household's proxy for both schemes.
 */
export const SCOUT_PLAYWRIGHT_LINKS: Readonly<Record<string, string>> = {
  "/opt/household/node/lib/node/playwright": "/opt/household/scout-tools/shim/playwright",
  "/opt/household/node/lib/node/playwright-core": "/opt/household/scout-tools/shim/playwright-core",
  "/usr/local/bin/playwright": "/opt/household/scout-tools/shim/playwright-cli.sh",
};

/** scout-image's browser rule: each of `SCOUT_PLAYWRIGHT_LINKS` made, by `ln`, to its shim and to nothing else. */
export function scoutPlaywrightHits(file: string, src: string): Hit[] {
  const hits: Hit[] = [];
  const made = new Map<string, { source: string; line: number }[]>();
  for (const { line, text } of dockerInstructions(src)) {
    if (!/^\s*RUN\s/i.test(text)) continue;
    for (const link of text.matchAll(/\bln\s+(?:-[a-zA-Z]+\s+)*(\S+)\s+(\S+)/g)) {
      const [source, target] = [link[1]!, link[2]!.replace(/\/$/, "")];
      made.set(target, [...(made.get(target) ?? []), { source, line }]);
    }
  }
  for (const [target, shim] of Object.entries(SCOUT_PLAYWRIGHT_LINKS)) {
    const links = made.get(target) ?? [];
    if (!links.length) hits.push({ rule: "scout-image", file, line: 1, detail: `Playwright without Household's defaults (its browsers' folder, the proxy for both schemes): ${target} is not linked to ${shim}` });
    for (const { source, line } of links) if (source !== shim) hits.push({ rule: "scout-image", file, line, detail: `Playwright without Household's defaults (its browsers' folder, the proxy for both schemes): ${target} is linked to ${source}, not ${shim}` });
  }
  return hits;
}

/**
 * A shell file's logical lines: a line ending in `\`, or in a pipe or `&&`/`||` (the shell reads on), goes on with the
 * next, numbered by where it starts.
 */
export function shellLines(src: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  let current: { line: number; text: string } | undefined;
  for (const [index, raw] of src.split("\n").entries()) {
    const escaped = /\\$/.test(raw);
    const continued = escaped || /(?:\|\|?|&&)\s*$/.test(raw);
    const text = escaped ? raw.slice(0, -1) : raw;
    if (current) current.text += ` ${text}`;
    else current = { line: index + 1, text };
    if (!continued) { out.push(current); current = undefined; }
  }
  if (current) out.push(current);
  return out;
}

/** The names of a Dockerfile's global ARGs (before its first FROM). */
function globalArgs(src: string): string[] {
  const names: string[] = [];
  for (const { text } of dockerInstructions(src)) {
    if (/^\s*FROM\s/i.test(text)) break;
    const arg = /^\s*ARG\s+(.*)$/i.exec(text);
    if (arg) for (const word of arg[1]!.trim().split(/\s+/)) { const named = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(word); if (named) names.push(named[1]!); }
  }
  return names;
}

/** npm's lifecycle scripts, which `npm ci` would run. */
const NPM_LIFECYCLE = new Set(["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare", "dependencies"]);

/** scout-image's npm rule: no lifecycle script in the folder's package.json, no package of its lockfile with an install script. */
export function npmScriptHits(file: string, src: string): Hit[] {
  let value: unknown;
  try { value = JSON.parse(src); } catch { return [{ rule: "scout-image", file, line: 1, detail: "not JSON" }]; }
  const hits: Hit[] = [];
  const scripts = (value as { scripts?: Record<string, unknown> } | null)?.scripts ?? {};
  for (const name of Object.keys(scripts)) if (NPM_LIFECYCLE.has(name)) hits.push({ rule: "scout-image", file, line: 1, detail: `an npm lifecycle script (${name})` });
  const packages = (value as { packages?: Record<string, { hasInstallScript?: unknown; scripts?: Record<string, unknown> }> } | null)?.packages ?? {};
  for (const [name, entry] of Object.entries(packages)) {
    if (entry?.hasInstallScript) hits.push({ rule: "scout-image", file, line: 1, detail: `${name || "the package"} has an install script` });
    for (const script of Object.keys(entry?.scripts ?? {})) if (NPM_LIFECYCLE.has(script)) hits.push({ rule: "scout-image", file, line: 1, detail: `${name || "the package"} has an npm lifecycle script (${script})` });
  }
  return hits;
}

// ---------------------------------------------------------------------------------------------------------------
// The ratchet (scripts/ratchet.ts)

export const RATCHET: Ratchet = {
  name: "Repo rules",
  baselineFile: BASELINE_FILE,
  command: COMMAND,
  rules: RULE_IDS,
  explain: (rule) => RULES[rule as RuleId],
  seeAlso: "see AGENTS.md",
};

/** Runs the check as the command line does; returns the exit code and the text to print. */
export function runCli(args: string[], root: string): { code: number; output: string } {
  return runRatchet(RATCHET, args, root, collectHits);
}

/** The check without writing the baseline, for scripts/lint.ts. */
export function checkRules(args: string[], root: string): RatchetRun {
  return checkRatchet(RATCHET, args, root, collectHits);
}

if (import.meta.main) {
  const root = dirname(import.meta.dir);
  const { code, output } = runCli(process.argv.slice(2), root);
  (code === 0 ? process.stdout : process.stderr).write(output);
  process.exit(code);
}
