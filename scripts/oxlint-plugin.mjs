// Household's own lint rules, loaded by oxlint (`jsPlugins` in .oxlintrc.json) and run by `bun run lint`
// (scripts/lint.ts), which counts their hits against scripts/lint-baseline.json like any other rule.
//
// Each rule checks a rule AGENTS.md states (its Build, test, run section lists them) where a syntax check sees it
// with few false positives, and its message says what to do instead. Which files a rule covers is set in
// .oxlintrc.json, not here.
//
// A module, or an export of one, is followed through `import`, `import * as`, a default import and
// `await import(…)` (bound to a name or destructured): `cp.execSync`, `import { spawnSync } from "bun"`,
// `import { env } from "node:process"`, `import { log } from "node:console"`.
//
// The rules catch honest mistakes; they are not a security boundary against code written to evade them. Known gaps,
// by design: a value copied into another name or reached through a global object (`const env = process.env; env.X`,
// `const { env } = process`, `globalThis.process.env.X`, `const log = console.log`) or handed to a callback
// (`import("node:child_process").then((m) => m.execSync(…))`) is not followed; `require` and `import x = require(…)`
// are left to no-commonjs-loaders in scripts/check-repo-rules.ts. house/plugin-ctx-only is stricter, as what a
// plugin may reach is a short list: it reports every reference to the globals it watches (a copy and a callback
// included) and `globalThis`, `self`, `window` and `Bun` used as a value, so no copy is left to follow; modules are
// plugin-imports' (scripts/check-repo-rules.ts), which keeps a plugin's to node:crypto. An inline `oxlint-disable`
// comment would hide a hit from these rules, so scripts/lint.ts counts those comments in the ratchet as well
// (lint/inline-disable).

/** Modules whose exports block, and which: `import { execSync }`, `cp.spawnSync(…)`, `import { spawnSync } from "bun"`. */
const BLOCKING = new Map([
  ["node:child_process", new Set(["execSync", "execFileSync", "spawnSync"])],
  ["child_process", new Set(["execSync", "execFileSync", "spawnSync"])],
  ["bun", new Set(["spawnSync"])],
]);
/** Modules that export the environment as `env`, and how the message names it. */
const ENV_MODULES = new Map([["node:process", "process.env"], ["process", "process.env"], ["bun", "Bun.env"]]);
const CONSOLE_MODULES = new Set(["node:console", "console"]);

/** The name of `a.b`, `a["b"]` or a template without substitutions; undefined when computed. */
function propertyName(member) {
  if (!member.computed) return member.property.type === "Identifier" ? member.property.name : undefined;
  return staticString(member.property);
}

/** A destructured key's name (`{ a }`, `{ a: b }`, `{ "a": b }`); undefined when computed or a rest element. */
function keyName(property) {
  if (property.type !== "Property") return undefined;
  if (!property.computed && property.key.type === "Identifier") return property.key.name;
  return staticString(property.key);
}

function staticString(node) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

/** The binding an identifier refers to, or null for a global (declared nowhere in the file). */
function variableOf(context, identifier) {
  for (let scope = context.sourceCode.getScope(identifier); scope; scope = scope.upper) {
    const variable = scope.set.get(identifier.name);
    if (variable && variable.defs.length > 0) return variable;
  }
  return null;
}

/** `name` used here means the global of that name: nothing in the file declares it. */
const isGlobal = (context, node, name) => node?.type === "Identifier" && node.name === name && variableOf(context, node) === null;

/** The specifier of `import("x")`, awaited or not. */
function dynamicImportSource(node) {
  const inner = node?.type === "AwaitExpression" ? node.argument : node;
  return inner?.type === "ImportExpression" ? staticString(inner.source) : undefined;
}

/**
 * Where an identifier's value comes from, when it is a module or one of its exports: `{ source }` for the module
 * object (`import * as m`, `import m`, `const m = await import("m")`) and `{ source, name }` for an export
 * (`import { name as x }`, `const { name: x } = await import("m")`). Undefined for anything else, a type-only import
 * included.
 */
function importedFrom(context, identifier) {
  if (identifier?.type !== "Identifier") return undefined;
  const def = variableOf(context, identifier)?.defs[0];
  if (def?.type === "ImportBinding") {
    const declaration = def.parent;
    if (declaration?.type !== "ImportDeclaration" || declaration.importKind === "type" || def.node.importKind === "type") return undefined;
    if (def.node.type !== "ImportSpecifier") return { source: declaration.source.value };
    return { source: declaration.source.value, name: def.node.imported.name ?? def.node.imported.value };
  }
  if (def?.type !== "Variable" || def.node.type !== "VariableDeclarator") return undefined;
  const source = dynamicImportSource(def.node.init);
  if (source === undefined) return undefined;
  if (def.node.id.type === "Identifier") return { source };
  if (def.node.id.type !== "ObjectPattern") return undefined;
  const property = def.node.id.properties.find((p) => {
    const value = p.type === "Property" && (p.value.type === "AssignmentPattern" ? p.value.left : p.value);
    return value && value.start === def.name.start;
  });
  const name = property && keyName(property);
  return name === undefined ? undefined : { source, name };
}

/** The module `node` is the module object of (`m` bound as above, or an inline `await import("m")`). */
function moduleOf(context, node) {
  const inline = dynamicImportSource(node);
  if (inline !== undefined) return inline;
  const from = importedFrom(context, node);
  return from && from.name === undefined ? from.source : undefined;
}

const noBlockingChildProcess = {
  meta: { type: "problem", docs: { description: "No blocking child processes in the daemon or a bot's bridge." } },
  create(context) {
    const report = (node, name) => context.report({
      node,
      message: `${name} blocks the event loop until the command exits: in the daemon, every bot, the web admin and the gateway wait for it; in a bot's bridge inside its VM, the bot does. Use runCommand from src/infra/process.ts (async, with a timeout) in the daemon, Bun.spawn in the bridge, and await it.`,
    });
    /** The blocking functions that `object.x` or `const { x } = object` could reach. */
    const blockingOf = (object) => (isGlobal(context, object, "Bun") ? BLOCKING.get("bun") : BLOCKING.get(moduleOf(context, object)));
    return {
      ImportDeclaration(node) {
        const blocking = BLOCKING.get(node.source.value);
        if (!blocking || node.importKind === "type") return;
        for (const s of node.specifiers) {
          const imported = s.type === "ImportSpecifier" ? (s.imported.name ?? s.imported.value) : undefined;
          if (imported && s.importKind !== "type" && blocking.has(imported)) report(s, imported);
        }
      },
      ExportNamedDeclaration(node) {
        const blocking = node.source && BLOCKING.get(node.source.value);
        if (!blocking || node.exportKind === "type") return;
        for (const s of node.specifiers) {
          const local = s.local.name ?? s.local.value;
          if (s.exportKind !== "type" && blocking.has(local)) report(s, local);
        }
      },
      ExportAllDeclaration(node) {
        const blocking = BLOCKING.get(node.source.value);
        if (blocking && node.exportKind !== "type") report(node, `Re-exporting ${node.source.value} (${[...blocking].join(", ")})`);
      },
      MemberExpression(node) {
        const name = propertyName(node);
        if (name && blockingOf(node.object)?.has(name)) report(node, isGlobal(context, node.object, "Bun") ? `Bun.${name}` : name);
      },
      VariableDeclarator(node) {
        if (node.id.type !== "ObjectPattern") return;
        const blocking = blockingOf(node.init);
        if (!blocking) return;
        for (const p of node.id.properties) {
          const name = keyName(p);
          if (name && blocking.has(name)) report(p, name);
        }
      },
    };
  },
};

/**
 * How the message names the environment object `node` is: `process.env`, `Bun.env` or `import.meta.env` with the
 * globals not shadowed, the same reached through an import of node:process or bun (`m.env`), or an imported `env`.
 */
function envObject(context, node) {
  if (node?.type === "Identifier") {
    const from = importedFrom(context, node);
    return from?.name === "env" ? ENV_MODULES.get(from.source) : undefined;
  }
  if (node?.type !== "MemberExpression" || propertyName(node) !== "env") return undefined;
  if (isGlobal(context, node.object, "process")) return "process.env";
  if (isGlobal(context, node.object, "Bun")) return "Bun.env";
  if (node.object.type === "MetaProperty" && node.object.meta.name === "import" && node.object.property.name === "meta") return "import.meta.env";
  return ENV_MODULES.get(moduleOf(context, node.object));
}

const noEnvRead = {
  meta: { type: "suggestion", docs: { description: "Read environment variables through a parameter, not process.env in place." } },
  create(context) {
    const report = (node, env, name) => context.report({
      node,
      message: `Reading ${env}${name ? `.${name}` : "[…]"} here ties this code to the machine it runs on, so tests and dev runs cannot give it their own value. Take the environment as a parameter (\`env = process.env\`, as resolvePaths in src/infra/paths.ts does) and read env${name ? `.${name}` : "[…]"}, or read it where the program starts (src/cli/main.ts, src/app/daemon.ts) and pass the value in.`,
    });
    return {
      // process.env.X, process.env["X"], process.env[name], and writes to them.
      MemberExpression(node) {
        const env = envObject(context, node.object);
        if (env) report(node, env, propertyName(node));
      },
      // const { X } = process.env
      VariableDeclarator(node) {
        const env = node.id.type === "ObjectPattern" && envObject(context, node.init);
        if (env) report(node.id, env, node.id.properties.map(keyName).filter(Boolean).join(", "));
      },
      // ({ X } = process.env)
      AssignmentExpression(node) {
        const env = node.left.type === "ObjectPattern" && envObject(context, node.right);
        if (env) report(node.left, env, node.left.properties.map(keyName).filter(Boolean).join(", "));
      },
      // "X" in process.env
      BinaryExpression(node) {
        const env = node.operator === "in" && envObject(context, node.right);
        if (env) report(node, env, staticString(node.left));
      },
    };
  },
};

const noConsole = {
  meta: { type: "suggestion", docs: { description: "The daemon reports through the event log, not the console." } },
  create(context) {
    return {
      CallExpression(node) {
        const name = consoleMethod(context, node.callee);
        if (name === undefined) return;
        context.report({
          node,
          message: `console.${name} in the daemon reaches only the service's stdout, not \`house logs\`. Report through the event log: take an EventLog (src/infra/event-log.ts) or the service's \`log\` function as a parameter and call it. Redact secrets and tokens first (AGENTS.md, Security invariants).`,
        });
      },
    };
  },
};

/** `console.x(…)` on the global or an imported console module, or `x(…)` imported from one by name: `x`, else undefined. */
function consoleMethod(context, callee) {
  if (callee.type === "MemberExpression") {
    const console = isGlobal(context, callee.object, "console") || CONSOLE_MODULES.has(moduleOf(context, callee.object));
    return console ? propertyName(callee) ?? "[…]" : undefined;
  }
  const from = importedFrom(context, callee);
  return from?.name !== undefined && CONSOLE_MODULES.has(from.source) ? from.name : undefined;
}

/** `process.stdout.write` or `process.stderr.write` (the global `process`): the stream's name, else undefined. */
function streamWrite(context, callee) {
  if (callee.type !== "MemberExpression" || propertyName(callee) !== "write") return undefined;
  const stream = callee.object;
  if (stream.type !== "MemberExpression" || !isGlobal(context, stream.object, "process")) return undefined;
  const name = propertyName(stream);
  return name === "stdout" || name === "stderr" ? `process.${name}.write` : undefined;
}

const cliPrint = {
  meta: { type: "problem", docs: { description: "The CLI prints through src/cli/print.ts, which shows terminal controls as their codes." } },
  create(context) {
    return {
      CallExpression(node) {
        const method = consoleMethod(context, node.callee);
        const name = method === undefined ? streamWrite(context, node.callee) : `console.${method}`;
        if (name === undefined) return;
        context.report({
          node,
          message: `${name} prints straight to the owner's terminal: text from a bot, its VM or a third party could move the cursor, hide or forge lines, or write the clipboard (OSC 52). Print through src/cli/print.ts: say or write (stdout), note, warn or writeError (stderr), sayJson for --json; put a value from outside into a coloured line with inline.`,
        });
      },
    };
  },
};

const noAny = {
  meta: { type: "suggestion", docs: { description: "No `any` in production code." } },
  create(context) {
    return {
      TSAnyKeyword(node) {
        context.report({
          node,
          message: "`any` switches type checking off for this value and everything it reaches. At a boundary, parse it with a zod schema (AGENTS.md: parse and validate at boundaries); elsewhere use `unknown` and narrow it, or name the real type. For a library with loose types, cast once through `unknown` to the type it really has.",
        });
      },
    };
  },
};

// TypeScript reads `@ts-ignore` and `@ts-expect-error` at the start of a comment (after any `/` and `*`) and
// `@ts-nocheck` at the top of a file; any line of a comment that starts that way counts.
const TS_DIRECTIVE = /^[\s/*]*@(ts-ignore|ts-expect-error|ts-nocheck)\b/m;

const noTsDirective = {
  meta: { type: "suggestion", docs: { description: "No @ts-ignore, @ts-expect-error or @ts-nocheck in production code." } },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const directive = TS_DIRECTIVE.exec(comment.value)?.[1];
          if (!directive) continue;
          context.report({
            loc: comment.loc,
            message: `@${directive} hides a type error instead of fixing it. Fix the types; if a library's types are wrong, cast once through \`unknown\` to the type it really has and say why in a comment.`,
          });
        }
      },
    };
  },
};

/** Globals a plugin reaches the host with only through ctx (house/plugin-ctx-only): network, timers, workers, eval. */
const PLUGIN_GLOBALS = new Set([
  "fetch", "setTimeout", "setInterval", "setImmediate",
  "WebSocket", "XMLHttpRequest", "EventSource", "Worker", "SharedWorker", "BroadcastChannel",
  // Code built at run time, which no rule reads: `Function("return this")()` is the global object.
  "Function", "eval",
]);
/**
 * The members of `Bun` a plugin may read: pure helpers that reach nothing outside the plugin (hashing, escaping,
 * comparing, formatting, parsing, compressing, the clock). Every other member (servers, sockets, processes, files, the shell, SQL,
 * S3, Redis, DNS, globs, sleep, the environment) is reported, and so are a computed member and `Bun` as a value.
 */
const PLUGIN_BUN_PURE = new Set([
  "hash", "CryptoHasher", "SHA1", "SHA224", "SHA256", "SHA384", "SHA512", "SHA512_256", "MD4", "MD5",
  "escapeHTML", "deepEquals", "deepMatch", "inspect", "nanoseconds", "stringWidth", "stripANSI", "peek",
  "semver", "TOML", "randomUUIDv7", "version", "revision",
  // Compression in memory, nothing reached: Telegram's widgets are measured as zlib compresses them.
  "deflateSync",
]);
/** The global objects: a member read of one is the global of that name; one used as a value reaches them all. */
const GLOBAL_OBJECTS = new Set(["globalThis", "self", "window"]);
/**
 * Host objects of which a plugin may use nothing, no member allowed: `process` (exit, kill, on("uncaughtException"),
 * binding, dlopen, chdir, env: the daemon's own process) and CommonJS's `exports`. `require` and a free `module` are
 * no-commonjs-loaders' in scripts/check-repo-rules.ts, which counts every reference to them in a plugin too.
 */
const PLUGIN_HOST_OBJECTS = new Set(["process", "exports"]);
const PLUGIN_WATCHED = new Set([...PLUGIN_GLOBALS, ...GLOBAL_OBJECTS, ...PLUGIN_HOST_OBJECTS, "Bun"]);

/** TypeScript nodes whose child may be a value (`fetch as F`, `fetch!`, `<F>fetch`, an enum member's initializer). */
const TS_VALUE_HOLDERS = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion", "TSInstantiationExpression", "TSEnumMember", "TSExportAssignment", "TSParameterProperty"]);

/**
 * `id` stands in a type (`x: Worker`, `{ w?: Worker }`, a return type, `typeof fetch` in a type, an interface or a
 * type alias): the first TypeScript node above it, past those that hold values, is a type.
 */
function inType(id) {
  for (let node = id.parent; node; node = node.parent) {
    if (TS_VALUE_HOLDERS.has(node.type)) continue;
    return node.type.startsWith("TS");
  }
  return false;
}

/**
 * Every reference to a global, not shadowed by a binding of the file, whose name `names` has: its identifier. A type
 * (`x: Worker`, `typeof fetch` in a type) is not a reference to the value.
 */
function globalReferences(context, names) {
  const found = [];
  for (const scope of context.sourceCode.scopeManager.scopes) {
    for (const ref of scope.references) {
      const id = ref.identifier;
      if (!names.has(id.name) || (ref.resolved && ref.resolved.defs.length > 0)) continue;
      if (!ref.isValueReference || inType(id)) continue;
      found.push(id);
    }
  }
  return found;
}

/** `node` is the object `parent` reads a member of (`node.x`, `node["x"]`, `node?.x`). */
const isObjectOf = (parent, node) => parent?.type === "MemberExpression" && parent.object === node;

const pluginCtxOnly = {
  meta: { type: "problem", docs: { description: "A plugin reaches the host (network, files, processes, timers) only through ctx." } },
  create(context) {
    const report = (node, name) => context.report({
      node,
      message: `${name} in a plugin goes around what Household tracks for it: what it opens is not closed when the plugin is turned off, and its traffic and files are nobody's to account for. Use ctx: ctx.timers for timers, ctx.net.listen for a listening port. A plugin has no outbound network, files or processes of its own (there is no ctx.http: where traffic may go is the gateway's call). Of Bun, only its pure helpers (Bun.hash, Bun.CryptoHasher, Bun.escapeHTML, Bun.deepEquals, …) are a plugin's; nothing of process is: the daemon's process is not a plugin's to exit, signal or hook. Nor does a plugin build code at run time (eval, Function): its code is what review and these rules read (AGENTS.md, Layers).`,
    });
    /**
     * What `name`, the global that `node` evaluates to, is used for; reports it when that reaches the host. A member
     * of a global object is the global of that name, followed on; a destructured one too.
     */
    const check = (node, name, shown) => {
      const parent = node.parent;
      if (GLOBAL_OBJECTS.has(name)) {
        if (isObjectOf(parent, node)) {
          const member = propertyName(parent);
          if (member === undefined) report(parent, `${shown}[…]`);
          else check(parent, member, `${shown}.${member}`);
        } else if (parent?.type === "VariableDeclarator" && parent.init === node && parent.id.type === "ObjectPattern") {
          destructured(parent.id, shown, (key, property) => {
            if (PLUGIN_GLOBALS.has(key) || PLUGIN_HOST_OBJECTS.has(key)) report(property, `${shown}.${key}`);
            else if (key === "Bun" || GLOBAL_OBJECTS.has(key)) report(property, `${shown}.${key} used as a value`);
          });
        } else report(node, `${shown} used as a value`);
        return;
      }
      if (PLUGIN_GLOBALS.has(name)) {
        report(node, shown);
        return;
      }
      if (PLUGIN_HOST_OBJECTS.has(name)) {
        // No member allowed: name the one used (`process.exit`), else the object itself.
        const member = isObjectOf(parent, node) ? propertyName(parent) : undefined;
        if (isObjectOf(parent, node)) report(parent, `${shown}${member === undefined ? "[…]" : `.${member}`}`);
        else report(node, `${shown} used as a value`);
        return;
      }
      if (name !== "Bun") return; // any other global, `globalThis.structuredClone` say
      if (isObjectOf(parent, node)) {
        const member = parent.computed ? undefined : propertyName(parent);
        if (member === undefined) report(parent, `${shown}[…]`);
        else if (!PLUGIN_BUN_PURE.has(member)) report(parent, `${shown}.${member}`);
      } else if (parent?.type === "VariableDeclarator" && parent.init === node && parent.id.type === "ObjectPattern") {
        destructured(parent.id, shown, (key, property) => {
          if (!PLUGIN_BUN_PURE.has(key)) report(property, `${shown}.${key}`);
        });
      } else report(node, `${shown} used as a value`);
    };
    /** Each key of `const { a, b: c } = x`; a computed key or a rest element is reported, as `x` whole. */
    const destructured = (pattern, shown, each) => {
      for (const property of pattern.properties) {
        const key = keyName(property);
        if (key === undefined || property.computed) report(property, `${shown} destructured with a computed key or a rest`);
        else each(key, property);
      }
    };
    return {
      "Program:exit"() {
        for (const id of globalReferences(context, PLUGIN_WATCHED)) check(id, id.name, id.name);
      },
    };
  },
};

export default {
  meta: { name: "house" },
  rules: {
    "no-blocking-child-process": noBlockingChildProcess,
    "no-env-read": noEnvRead,
    "no-console": noConsole,
    "no-any": noAny,
    "no-ts-directive": noTsDirective,
    "cli-print": cliPrint,
    "plugin-ctx-only": pluginCtxOnly,
  },
};
