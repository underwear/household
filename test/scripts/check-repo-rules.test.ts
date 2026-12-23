import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BASELINE_FILE, checkFile, runCli, type Hit } from "../../scripts/check-repo-rules";
import { tempDir } from "../helpers";

function tree(files: Record<string, string>): string {
  const root = tempDir();
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  return root;
}

function write(root: string, path: string, content: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

const rules = (hits: Hit[]) => hits.map((h) => `${h.rule} ${h.line}`);
const baseline = (root: string) => JSON.parse(readFileSync(join(root, BASELINE_FILE), "utf8")).rules;

describe("the ratchet", () => {
  test("a violation in a file without a baseline fails with its rule, the fix and the line", () => {
    const root = tree({ "src/core/a.ts": 'import { x } from "../infra/x";\nimport YAML from "yaml";\nimport { z } from "zod";\n' });
    const { code, output } = runCli([], root);
    expect(code).toBe(1);
    expect(output).toContain("src/core/a.ts: 2 (baseline 0)");
    expect(output).toContain("src/core/a.ts:1  ../infra/x");
    expect(output).toContain("src/core/a.ts:2  yaml");
    expect(output).toContain("core-imports: src/core is pure");
    expect(output).toContain("AGENTS.md");
  });

  test("the baseline holds today's debt; more in the same file fails, a new file starts at 0", () => {
    const root = tree({ "src/infra/a.ts": 'import { s } from "../app/scouts";\n' });
    expect(runCli(["--write"], root).code).toBe(1); // a first baseline raises counts from 0
    expect(runCli(["--write", "--allow-increase"], root).code).toBe(0);
    expect(baseline(root)["infra-no-app"]).toEqual({ "src/infra/a.ts": 1 });
    expect(runCli([], root)).toEqual({ code: 0, output: expect.stringContaining("Repo rules: OK") });

    write(root, "src/infra/a.ts", 'import { s } from "../app/scouts";\nimport { m } from "../cli/main";\n');
    const worse = runCli([], root);
    expect(worse.code).toBe(1);
    expect(worse.output).toContain("infra-no-app: src/infra never imports src/app");
    expect(worse.output).toContain("src/infra/a.ts: 2 (baseline 1)");

    write(root, "src/infra/a.ts", 'import { s } from "../app/scouts";\n');
    write(root, "src/infra/b.ts", 'import { s } from "../app/scouts";\n');
    const fresh = runCli([], root);
    expect(fresh.code).toBe(1);
    expect(fresh.output).toContain("src/infra/b.ts: 1 (baseline 0)");
  });

  test("an improvement fails until --write locks it in", () => {
    const root = tree({ "src/infra/a.ts": 'import { s } from "../app/scouts";\nlet n = 0;\n' });
    runCli(["--write", "--allow-increase"], root);
    write(root, "src/infra/a.ts", 'import { s } from "../app/scouts";\n');
    const better = runCli([], root);
    expect(better.code).toBe(1);
    expect(better.output).toContain("these files improved");
    expect(better.output).toContain("module-mutable-state  src/infra/a.ts: 0 (baseline 1)");
    expect(better.output).toContain("bun scripts/check-repo-rules.ts --write");
    expect(runCli(["--write"], root).code).toBe(0);
    expect(baseline(root)["module-mutable-state"]).toEqual({});
    expect(runCli([], root).code).toBe(0);
  });

  test("a deleted file's baseline entry counts as an improvement", () => {
    const root = tree({ "src/infra/a.ts": "let n = 0;\n" });
    runCli(["--write", "--allow-increase"], root);
    rmSync(join(root, "src/infra/a.ts"));
    expect(runCli([], root).output).toContain("src/infra/a.ts: 0 (baseline 1)");
  });

  test("--write refuses higher counts unless told they are moved code", () => {
    const root = tree({ "src/infra/a.ts": "export const a = 1;\n" });
    runCli(["--write"], root);
    write(root, "src/infra/a.ts", "export let a = 1;\n");
    const refused = runCli(["--write"], root);
    expect(refused.code).toBe(1);
    expect(refused.output).toContain("not writing the baseline");
    expect(baseline(root)["module-mutable-state"]).toEqual({});
    const raised = runCli(["--write", "--allow-increase"], root);
    expect(raised.code).toBe(0);
    expect(raised.output).toContain("module-mutable-state  src/infra/a.ts: 0 -> 1");
  });

  test("--list prints every hit; tests and declarations are not checked", () => {
    const root = tree({ "src/app/a.ts": "let x = 1;\nlet y = 2;\n", "src/app/a.test.ts": "let z = 1;\n", "web/x.test.tsx": "let z = 1;\n", "src/types.d.ts": "declare let z: number;\n" });
    const { output } = runCli(["--list"], root);
    expect(output).toContain("module-mutable-state (2)");
    expect(output).toContain("  src/app/a.ts:1  let x");
    expect(output).toContain("  src/app/a.ts:2  let y");
    expect(output).not.toContain("test.ts");
    expect(output).not.toContain("d.ts");
  });

  test("unknown arguments are refused", () => {
    expect(runCli(["--wirte"], tree({})).code).toBe(2);
  });
});

const only = (rule: Hit["rule"], hits: Hit[]) => hits.filter((h) => h.rule === rule);

describe("import rules", () => {
  test("core imports only core and the pure packages", () => {
    const src = 'import { a } from "./ids";\nimport type { D } from "bun:sqlite";\nimport { b } from "tldts";\nimport { c } from "node:url";\nimport { e } from "../infra/paths";\nimport { f } from ".";\n';
    expect(rules(checkFile("src/core/x.ts", src))).toEqual(["core-imports 2", "core-imports 5"]);
  });

  test("infra does not import app, cli or adapters, type-only imports included", () => {
    const src = 'import type { A } from "../app/scouts";\nimport { b } from "../core/ids";\nexport { c } from "../agent-adapters/codex-app-server/auth";\nimport { d } from "../app";\n';
    expect(rules(checkFile("src/infra/x.ts", src))).toEqual(["infra-no-app 1", "infra-no-app 3", "adapter-registry-only 3", "infra-no-app 4"]);
  });

  test("an adapter imports core, its own folder and packages, never another adapter or app", () => {
    const src = 'import { a } from "../../core/agent";\nimport { b } from "./auth";\nimport { c } from "@openai/codex";\nimport { d } from "../claude-code-tmux/signin";\nimport { e } from "../../app/keys";\n';
    expect(rules(checkFile("src/agent-adapters/codex-app-server/x.ts", src))).toEqual(["adapter-imports 4", "adapter-imports 5"]);
    expect(checkFile("src/agent-adapters/codex-app-server/sub/y.ts", 'import { x } from "..";\nimport { y } from "../index";\n')).toEqual([]);
  });

  test("only the registries import adapters, also dynamically or in a type position", () => {
    const src = 'import { t } from "../channel-adapters/telegram";\nconst m = await import("../agent-adapters/claude-code-tmux/signin");\ntype T = import("../channel-adapters/slack/kind").K;\ntype U = typeof import("../channel-adapters/http");\n';
    expect(only("adapter-registry-only", checkFile("src/app/agents.ts", src))).toEqual([]);
    expect(only("adapter-registry-only", checkFile("src/app/keys.ts", src)).map((h) => h.line)).toEqual([1, 2, 3, 4]);
  });

  test("import = require counts, type-only or not; web may use the type-only form", () => {
    const src = 'import X = require("../infra/x");\nimport type Y = require("../app/y");\n';
    expect(rules(checkFile("src/core/x.ts", src))).toEqual(["core-imports 1", "no-commonjs-loaders 1", "core-imports 2"]);
    expect(rules(checkFile("web/x.ts", src.replaceAll("../", "../src/")))).toEqual(["web-no-server-values 1", "no-commonjs-loaders 1"]);
  });

  test("template-literal imports are literals; computed ones count against the layer's rule", () => {
    const src = "const a = await import(`../app/scouts`);\nconst b = await import(name);\nconst c = await import(`${dir}/x`);\nconst d = await import(\"../core/ids\");\n";
    expect(checkFile("src/infra/x.ts", src).map((h) => `${h.rule} ${h.line} ${h.detail}`)).toEqual([
      "infra-no-app 1 ../app/scouts",
      "infra-no-app 2 import() with a computed specifier",
      "infra-no-app 3 import() with a computed specifier",
    ]);
    expect(rules(checkFile("src/core/x.ts", src))).toEqual(["core-imports 1", "core-imports 2", "core-imports 3"]);
    expect(rules(checkFile("src/agent-adapters/a/x.ts", src))).toEqual(["adapter-imports 1", "adapter-imports 2", "adapter-imports 3", "adapter-imports 4"]); // ../core is src/agent-adapters/core here
    expect(rules(checkFile("web/x.ts", src.replaceAll("../", "../src/")))).toEqual(["web-no-server-values 1", "web-no-server-values 2", "web-no-server-values 3"]);
    // Outside the registries a computed specifier could reach an adapter.
    expect(rules(checkFile("src/app/x.ts", src))).toEqual(["adapter-registry-only 2", "adapter-registry-only 3"]);
    expect(rules(checkFile("src/cli/x.ts", src))).toEqual(["adapter-registry-only 2", "adapter-registry-only 3"]);
    // The registries too: a registry imports by name.
    expect(rules(checkFile("src/app/kinds.ts", src))).toEqual(["adapter-registry-only 2", "adapter-registry-only 3"]);
  });

  test("the plugin loader's first computed import() is the one it is for; any other counts, and nowhere else is one exempt", () => {
    const src = "export const load = (entry: string) => import(entry);\nexport const again = (entry: string) => import(`${entry}`);\nexport const ok = () => import(\"./plugins\");\n";
    expect(checkFile("src/app/plugin-loader.ts", src).map((h) => `${h.rule} ${h.line} ${h.detail}`)).toEqual(["adapter-registry-only 2 import() with a computed specifier"]);
    expect(rules(checkFile("src/app/plugins.ts", src))).toEqual(["adapter-registry-only 1", "adapter-registry-only 2"]);
    expect(rules(checkFile("src/app/plugin-host.ts", src))).toEqual(["adapter-registry-only 1", "adapter-registry-only 2"]);
  });

  test("a specifier with its .ts extension resolves to the same repository path", () => {
    expect(checkFile("src/core/x.ts", 'import { a } from "./ids.ts";\nimport type { B } from "../core/agent.ts";\n')).toEqual([]);
    expect(rules(checkFile("src/infra/x.ts", 'import { s } from "../app/scouts.ts";\nimport { t } from "../channel-adapters/telegram/index.ts";\n'))).toEqual(["infra-no-app 1", "infra-no-app 2", "adapter-registry-only 2"]);
  });

  test("web may import types from anywhere in src and values only from src/core", () => {
    const src = [
      'import type { BotView } from "../src/app/web-views";',
      'import { type KeyView, type HarnessView } from "../src/app/web-views";',
      'import { covers } from "../src/core/network-policy";',
      'import { useState } from "react";',
      'import { defaults } from "../src/infra/config-schema";',
      'export { thing } from "../src/app/things";',
      'type T = import("../src/app/web-views").BotView;',
      'import { builtin } from "../src/builtin-capabilities";',
      'import { app } from "../src/app";',
      "export const A = () => <div>{covers ? <b>yes</b> : 'no'}</div>;",
    ].join("\n");
    expect(rules(checkFile("web/x.tsx", src))).toEqual(["web-no-server-values 5", "web-no-server-values 6", "web-no-server-values 8", "web-no-server-values 9"]);
  });
});

describe("plugins", () => {
  test("a plugin imports its own folder by path with the extension, types from src/plugin-api and node:crypto, nothing else", () => {
    const src = [
      'import { store } from "./store.ts";',
      'import { tools } from "./tools";',
      'import type { PluginContext } from "../../plugin-api/index.ts";',
      'import { lib } from "../../plugin-api/index.ts";',
      'import { createHash } from "node:crypto";',
      'import { readFileSync } from "node:fs";',
      'import { z } from "zod";',
      'import { kind } from "../http-channel/kind.ts";',
      'import { ids } from "../../core/ids.ts";',
      "const m = await import(name);",
      'import data from "./data.json" with { type: "json" };',
      'import type { T } from "./types";',
      'import { words } from "./sub/words.ts";',
      'import type { Store } from "../../infra/memory-store.ts";',
      'import { serve } from "bun";',
      "",
    ].join("\n");
    expect(checkFile("src/plugins/memory/daemon.ts", src).map((h) => `${h.rule} ${h.line} ${h.detail}`)).toEqual([
      "plugin-imports 2 ./tools without its extension",
      "plugin-imports 4 ../../plugin-api/index.ts",
      "plugin-imports 6 node:fs",
      "plugin-imports 7 zod",
      "plugin-imports 8 ../http-channel/kind.ts",
      "plugin-imports 9 ../../core/ids.ts",
      "plugin-imports 10 import() with a computed specifier",
      "plugin-imports 12 ./types without its extension",
      "plugin-imports 14 ../../infra/memory-store.ts",
      "plugin-imports 15 bun",
    ]);
    expect(rules(checkFile("src/plugins/memory/sub/words.ts", 'import { store } from "../store.ts";\nimport { x } from "..";\n'))).toEqual(["plugin-imports 2"]);
    expect(checkFile("src/plugins/memory/daemon.ts", src).some((h) => h.rule === "adapter-registry-only")).toBe(false);
  });

  test("only app/plugins.ts imports a plugin; a view may import a plugin's api-types.ts as types", () => {
    const src = [
      'import { memory } from "../plugins/memory/daemon.ts";',
      'export const load = () => import("../plugins/http-channel/daemon.ts");',
      'import type { MemoryEntry } from "../plugins/memory/api-types.ts";',
      'import type { Other } from "../plugins/memory/store.ts";',
      'import { entries } from "../plugins/memory/api-types";',
      "",
    ].join("\n");
    expect(rules(checkFile("src/app/plugins.ts", src))).toEqual([]);
    for (const file of ["src/app/agents.ts", "src/app/keys.ts", "src/cli/x.ts"]) expect(rules(checkFile(file, src))).toEqual([1, 2, 4, 5].map((line) => `adapter-registry-only ${line}`));
    expect(rules(checkFile("web/api.ts", 'import type { MemoryEntry } from "../src/plugins/memory/api-types.ts";\nimport { m } from "../src/plugins/memory/api-types.ts";\n'))).toEqual(["adapter-registry-only 2", "web-no-server-values 2"]);
    expect(rules(checkFile("src/infra/x.ts", 'import type { M } from "../plugins/memory/store.ts";\n'))).toEqual(["infra-no-app 1", "adapter-registry-only 1"]);
    expect(rules(checkFile("src/core/x.ts", 'import type { M } from "../plugins/memory/api-types.ts";\n'))).toEqual(["core-imports 1"]);
  });

  test("src/plugin-api holds only types", () => {
    const src = [
      'import type { Channel } from "../core/channel.ts";',
      'import type { z } from "zod";',
      'export type { Place } from "../core/channel.ts";',
      'export type * from "../core/plugin.ts";',
      "export interface Ctx { channel: Channel; schema: typeof z }",
      "export type Id = string;",
      'import { HouseholdError } from "../core/errors.ts";',
      'export { QUEUED_UNAVAILABLE } from "../core/channel.ts";',
      "export const VERSION = 1;",
      "export function f() {}",
      "export default class A {}",
      "export declare const d: number;",
      "export enum E { A }",
      'console.log("x");',
      'import type { Store } from "../infra/memory-store.ts";',
      'export * from "../core/ids.ts";',
      "export { type Id as Name };",
      "export { HouseholdError };",
      "",
    ].join("\n");
    expect(checkFile("src/plugin-api/index.ts", src).map((h) => `${h.rule} ${h.line} ${h.detail}`)).toEqual([
      "plugin-api-types-only 7 a value import of ../core/errors.ts",
      "plugin-api-types-only 8 a value import of ../core/channel.ts",
      "plugin-api-types-only 9 exports a value",
      "plugin-api-types-only 10 exports a value",
      "plugin-api-types-only 11 exports a value",
      "plugin-api-types-only 12 exports a value",
      "plugin-api-types-only 13 exports a value",
      "plugin-api-types-only 14 a statement that runs",
      "plugin-api-types-only 15 types from ../infra/memory-store.ts, outside src/core",
      "plugin-api-types-only 16 a value import of ../core/ids.ts",
      "plugin-api-types-only 18 exports a value",
    ]);
  });

  test("plugin-ids: a bundled plugin's id, what it provides and its tool names, named outside it, count", () => {
    const manifest = (id: string, provides: object) => JSON.stringify({ name: `household-plugin-${id}`, version: "1.0.0", household: { id, provides } });
    const root = tree({
      "src/plugins/http-channel/package.json": manifest("http-channel", { channelKinds: ["http-endpoint"], platforms: ["http"], features: ["httpChannels"] }),
      "src/plugins/memory/package.json": manifest("memory", { contextTag: "household-memory", switch: { label: "Memory" } }),
      "src/plugins/notes/readme.md": "a folder without a manifest has no names\n",
      "src/cli/endpoints.ts": [
        'const KIND = "http-endpoint";',
        "export const on = (f: Record<string, boolean>) => f[`httpChannels`] && f.memory;",
        'export const tool = "memory_set";',
        'export const plugin = "http-channel";',
        'export const prose = "an http-endpoint answers";',
        'export const tag = "household-memory";',
        'export const other = "memoryMiB";',
        "export const t = `${KIND}-x`;",
        'import type { E } from "../plugins/memory/api-types.ts";',
        "",
      ].join("\n"),
      "src/plugins/memory/daemon.ts": 'export const id = "memory";\nexport const tool = "memory_set";\n',
      "src/app/plugins.ts": 'export const ids = ["memory", "http-channel"];\n',
      "src/infra/config-migrations.ts": 'export const kind = "http-endpoint";\n',
      "src/infra/sqlite-schema.ts": 'export const tag = "memory";\n',
      "web/channels.tsx": 'export const offered = (kind: string) => kind !== "http-endpoint" ? <b>http</b> : null;\n',
    });
    const { code, output } = runCli(["--list"], root);
    expect(code).toBe(1);
    // --list prints each hit once; the failure repeats them under its rule.
    const lines = [...new Set(output.split("\n").filter((line) => /^(src|web)\/.*:\d+ /.test(line.trim())).map((line) => line.trim()))];
    expect(lines).toEqual([
      'src/cli/endpoints.ts:1  "http-endpoint": plugin http-channel\'s',
      'src/cli/endpoints.ts:2  "httpChannels": plugin http-channel\'s',
      'src/cli/endpoints.ts:3  "memory_set": plugin memory\'s',
      'src/cli/endpoints.ts:4  "http-channel": plugin http-channel\'s',
      'src/cli/endpoints.ts:6  "household-memory": plugin memory\'s',
      'web/channels.tsx:1  "http-endpoint": plugin http-channel\'s',
    ]);
    expect(output).toContain("plugin-ids: Core code names no plugin");
  });

  test("plugin-ids: with no bundled plugin the rule counts nothing; a manifest that is not one stops the check with its file", () => {
    expect(rules(checkFile("src/cli/x.ts", 'export const k = "http-endpoint";\n'))).toEqual([]);
    const broken = tree({ "src/plugins/memory/package.json": "{ not json", "src/app/a.ts": "export const a = 1;\n" });
    const stops = (root: string, message: string) => expect(runCli([], root)).toEqual({ code: 1, output: expect.stringContaining(`Repo rules: cannot check.\n${message}`) });
    stops(broken, "src/plugins/memory/package.json: not JSON");
    const noId = tree({ "src/plugins/memory/package.json": '{"household": {"provides": {}}}' });
    stops(noId, "src/plugins/memory/package.json: no household.id");
    const badList = tree({ "src/plugins/memory/package.json": '{"household": {"id": "memory", "provides": {"platforms": "http"}}}' });
    stops(badList, "src/plugins/memory/package.json: household.provides.platforms is not a list of names");
    const shared = tree({
      "src/plugins/a/package.json": '{"household": {"id": "a", "provides": {"platforms": ["x"]}}}',
      "src/plugins/b/package.json": '{"household": {"id": "b", "provides": {"platforms": ["x"]}}}',
    });
    stops(shared, "src/plugins/b/package.json: 'x' is plugin a's too");
  });
});

describe("vendor names", () => {
  const vendorHits = (file: string, src: string) => only("vendor-names", checkFile(file, src)).map((h) => `${h.line} ${h.detail.split(" ").slice(0, 2).join(" ")}`);

  test("identifiers, space-free strings and template parts, regexes and vendor packages count", () => {
    const src = [
      'import OpenAI from "openai";',
      'import type { SlackClient } from "@slack/web-api";',
      'import { k } from "../channel-adapters/slack/kind";',
      'const telegramChat = "codex";',
      "const t = `${prefix}-claude-code`;",
      "const r = /^api\\.anthropic\\.com$/;",
      "export const WHATSAPP = 1;",
    ].join("\n");
    expect(vendorHits("src/app/x.ts", src)).toEqual(["1 openai package", "1 openai identifier", "2 slack identifier", "4 telegram identifier", "4 codex string", "5 claude template", "6 anthropic regex", "7 whatsapp identifier"]);
    expect(vendorHits("src/app/y.ts", 'import "openai";\nawait import("@anthropic-ai/sdk");\n')).toEqual(["1 openai package", "2 anthropic package"]);
  });

  test("prose, JSX text, comments and module specifiers don't count", () => {
    const src = [
      "// Telegram and Slack in a comment",
      "/* nor Claude here */",
      'const message = "Sign in to Claude first";',
      "const note = `uses ${x} via OpenAI`;",
      'import { k } from "../channel-adapters/slack/kind";',
      "export const B = () => <p title=\"Connect Slack\">Don't use WhatsApp {/* or Anthropic */}</p>;",
    ].join("\n");
    expect(vendorHits("web/x.tsx", src)).toEqual([]);
  });

  test("a template is prose as a whole; its substitutions are still code", () => {
    const src = ["const a = `Sign into ${account}OpenAI`;", "const b = `${slackTeam}: ${name}`;", "const c = `${kind}-codex`;", "const d = tag`claude${x}`;"].join("\n");
    expect(vendorHits("src/app/x.ts", src)).toEqual(["2 slack identifier", "3 codex template", "4 claude template"]);
  });

  test("homes: adapters, registries and modules named after the vendor", () => {
    const src = 'const slackApi = "slack.com";\nconst claude = 1;\nimport "@slack/web-api";\n';
    for (const file of ["src/infra/slack/client.ts", "src/app/slack-connector-tools.ts", "src/core/slack-connectors.ts", "src/infra/inbox-pollers/slack.ts"]) {
      expect(vendorHits(file, src)).toEqual(["2 claude identifier"]);
    }
    expect(vendorHits("src/agent-adapters/claude-code-tmux/x.ts", src)).toEqual([]);
    expect(vendorHits("src/app/channels.ts", src)).toEqual([]);
    expect(vendorHits("src/app/claude-signins.ts", src)).toHaveLength(4);
  });
});

describe("module state", () => {
  const stateHits = (src: string) => only("module-mutable-state", checkFile("src/app/x.ts", src)).map((h) => `${h.line} ${h.detail}`);

  test("top-level let/var and changed module collections count, constants and locals don't", () => {
    const src = [
      "export let current = 0;",
      "var legacy;",
      'const LOOKUP = new Set(["a", "b"]);',
      "const cache = new Map<string, number>();",
      "export const seen: Set<string> = new Set();",
      "const parse = (x: string) => x;",
      "declare let ambient: number;",
      "export function f(x: number) {",
      "  let local = x;",
      "  for (let i = 0; i < 2; i++) local += i;",
      '  cache.set("k", local);',
      "  seen.add(String(x));",
      '  return LOOKUP.has("a") ? local! / 2 : 0;',
      "}",
      "class C { private n = 0; m() { let y = 1; return y; } }",
    ].join("\n");
    expect(stateHits(src)).toEqual(["1 let current", "2 var legacy", "4 module-level cache is changed at run time", "5 module-level seen is changed at run time"]);
  });

  test("bracket-form mutation counts; a parameter or local of the same name doesn't", () => {
    const src = [
      "const byKey = new Map();",
      "const names = new Set();",
      "const ids = new WeakSet();",
      'export function f() { byKey["set"]("k", 1); }',
      "export function g(names: Set<string>) { names.add(\"x\"); }",
      "export function h() { const ids = new WeakSet(); ids.add({}); }",
    ].join("\n");
    expect(stateHits(src)).toEqual(["1 module-level byKey is changed at run time"]);
  });

  test("a mutated let collection counts once, as a let", () => {
    expect(stateHits('let state = new Map();\nexport function f() { state.set("k", 1); }\n')).toEqual(["1 let state"]);
  });

  test("a var in a block or loop outside a function is module state; inside a function or namespace it isn't", () => {
    const src = ["if (ready) { var flag = true; }", "for (var i = 0; i < 2; i++) {}", "export function f() { var local = 1; return local; }", "namespace N { var inner = 1; }"].join("\n");
    expect(stateHits(src)).toEqual(["1 var flag outside a function", "2 var i outside a function"]);
  });
});

describe("module loaders", () => {
  const loaderHits = (src: string) => only("no-commonjs-loaders", checkFile("src/app/x.ts", src)).map((h) => `${h.line} ${h.detail}`);

  test("require, module.require and createRequire count under any local name; they are not import sites", () => {
    const src = [
      'import { createRequire as makeLoader } from "node:module";',
      "const load = makeLoader(import.meta.url);",
      'const a = load("../agent-adapters/x");',
      'const b = module.require("../channel-adapters/y");',
      'const c = module["require"](name);',
      'const d = require("../agent-adapters/w");',
      "const e = require;",
      'import * as nodeModule from "node:module";',
      "const f = nodeModule.createRequire(import.meta.url);",
    ].join("\n");
    expect(loaderHits(src)).toEqual(["1 imports node:module", "2 uses makeLoader", "4 uses module", "5 uses module", "6 uses require", "7 uses require", "8 imports node:module"]);
    expect(only("adapter-registry-only", checkFile("src/app/x.ts", src))).toEqual([]);
  });

  test("a local function named require counts; a method named require doesn't", () => {
    const src = [
      'export function g() { function require(id: string) { return id; } return require("x"); }',
      "class Runs {",
      "  private require(id: string) { return id; }",
      '  get(id: string) { return this.require(id) ?? other.require(id); }',
      "}",
      "const api = { require: (id: string) => id };",
      "type T = { require(id: string): string };",
    ].join("\n");
    expect(loaderHits(src)).toEqual(["1 uses require", "1 uses require"]);
  });

  test("a run-time import x = require counts; import type x = require doesn't", () => {
    expect(loaderHits('import X = require("./x");\nimport type Y = require("./y");\n')).toEqual(["1 import = require"]);
  });

  test("any value import of node:module counts, however it is bound; a type-only one doesn't", () => {
    const src = [
      'const { createRequire: load } = await import("node:module");',
      'export { builtinModules } from "module";',
      'import type { Module } from "node:module";',
      'import "node:module";',
      'const m = await import(`module`);',
    ].join("\n");
    expect(loaderHits(src)).toEqual(["1 imports node:module", "2 imports module", "4 imports node:module", "5 imports module"]);
  });

  test("a free module identifier counts; a declared one doesn't", () => {
    expect(loaderHits("const { require: load } = module;\nconst r = module.require;\nexport const x = typeof module;\n")).toEqual(["1 uses module", "2 uses module", "3 uses module"]);
    expect(loaderHits("export function f(module: { require(id: string): string }) { return module.require(\"x\"); }\n")).toEqual([]);
    expect(loaderHits('import module from "./module-info";\nexport const v = module.version;\n')).toEqual([]);
    expect(loaderHits("const config = { module: 1 };\nexport const m = config.module;\n")).toEqual([]);
  });
});

describe("parsing", () => {
  test("code a hand-written lexer misreads: regex and JSX after if (…), i++ / 2", () => {
    expect(only("vendor-names", checkFile("src/app/x.ts", "if (a) /slack/.test(b);\nlet i = 0;\nconst half = i++ / 2;\nconst k = \"codex\";\n")).map((h) => h.line)).toEqual([1, 4]);
    const tsx = "export function F({ a }: { a: boolean }) {\n  if (a) return <b>x</b>;\n  if (!a) <i>{telegramName}</i>;\n  return null;\n}\nconst w = \"whatsapp\";\n";
    expect(only("vendor-names", checkFile("web/x.tsx", tsx)).map((h) => h.line)).toEqual([3, 6]);
  });

  test("a file oxc-parser cannot parse stops the check with its name and line", () => {
    expect(() => checkFile("src/app/x.ts", 'const ok = 1;\nconst s = "open\nconst t = 1;\n')).toThrow("src/app/x.ts:2: oxc-parser cannot parse this file");
    const { code, output } = runCli([], tree({ "src/app/x.ts": "const = ;\n" }));
    expect(code).toBe(1);
    expect(output).toContain("Repo rules: cannot check.\nsrc/app/x.ts:1: oxc-parser cannot parse this file");
  });
});

describe("the baseline file", () => {
  const withBaseline = (content: string) => tree({ "src/app/a.ts": "export const a = 1;\n", [BASELINE_FILE]: content });

  test.each([
    ["{ not json", "not a valid baseline"],
    ["[]", "it is not a JSON object"],
    ['{"rules": {"no-such-rule": {}}}', 'unknown rule "no-such-rule"'],
    ['{"rules": {"toString": {}}}', 'unknown rule "toString"'],
    ['{"rules": {"constructor": {}}}', 'unknown rule "constructor"'],
    ['{"rules": null}', '"rules" is not an object'],
    ['{"rules": []}', '"rules" is not an object'],
    ['{"rules": {"vendor-names": null}}', "vendor-names is not an object of file counts"],
    ['{"extra": 1}', 'unknown key "extra"'],
    ['{"rules": {"vendor-names": {"/abs/a.ts": 1}}}', '"/abs/a.ts" is not a relative repository path'],
    ['{"rules": {"vendor-names": {"../a.ts": 1}}}', '"../a.ts" is not a relative repository path'],
    ['{"rules": {"vendor-names": {"src/./a.ts": 1}}}', '"src/./a.ts" is not a relative repository path'],
    ['{"rules": {"vendor-names": {"src/a.ts": -1}}}', "src/a.ts has -1, not a count"],
    ['{"rules": {"vendor-names": {"src/a.ts": 1.5}}}', "src/a.ts has 1.5, not a count"],
    ['{"rules": {"vendor-names": {"src/a.ts": "2"}}}', 'src/a.ts has "2", not a count'],
  ])("a malformed baseline fails clearly: %s", (content, message) => {
    const { code, output } = runCli([], withBaseline(content));
    expect(code).toBe(1);
    expect(output).toContain(`${BASELINE_FILE} is not a valid baseline`);
    expect(output).toContain(message);
  });

  test("a well-formed baseline with zero counts reads", () => {
    expect(runCli([], withBaseline('{"//": "x", "rules": {"vendor-names": {"src/a.ts": 0}}}')).code).toBe(0);
  });
});

describe("home-paths", () => {
  test("only app/homes.ts and core/names.ts name bots' homes: petVolume, homesDirectory, a `.home` template, a join with \"homes\" count elsewhere", () => {
    const src = 'import { petVolume } from "../core/names";\nconst a = petVolume("w", "b");\nconst b = `household.${h}.${p}.home`;\nconst c = join(dir, "homes");\n';
    expect(only("home-paths", checkFile("src/app/x.ts", src)).map((h) => `${h.line} ${h.detail}`)).toEqual(["1 uses petVolume", "2 uses petVolume", "3 builds a home's name", "4 builds the homes' folder"]);
    expect(only("home-paths", checkFile("src/infra/x.ts", src))).toHaveLength(4);
    expect(only("home-paths", checkFile("src/app/homes.ts", src))).toEqual([]);
    expect(only("home-paths", checkFile("src/core/names.ts", src))).toEqual([]);
  });

  test("a new writer that takes a home by its name (homeVolume, homesRoot) or makes a HomeVolume by a cast is caught; the allowlisted readers are not", () => {
    const src = 'import { homeVolume, homesRoot } from "./homes";\nawait files.save(homeVolume(house, pet) as HomeVolume, day, name, bytes);\nconst root = homesRoot(paths);\n';
    expect(only("home-paths", checkFile("src/app/new-writer.ts", src)).map((h) => `${h.line} ${h.detail}`)).toEqual(["1 uses homeVolume", "1 uses homesRoot", "2 makes a HomeVolume by a cast", "2 uses homeVolume", "3 uses homesRoot"]);
    // A file allowlisted (with its reason) may name a home, never make a HomeVolume by a cast.
    expect(only("home-paths", checkFile("src/app/monitoring.ts", src)).map((h) => h.detail)).toEqual(["makes a HomeVolume by a cast"]);
  });

  test("scoutInbox and a home's path built by concatenation are caught; in the daemon, only a use on a line that says why passes", () => {
    const probe = 'import { scoutInbox } from "./homes";\nconst inbox = scoutInbox({ homePath: "/state/" + "homes/" + run });\nconst name = "household." + house + "." + pet + ".home";\n';
    expect(only("home-paths", checkFile("src/app/probe.ts", probe)).map((h) => `${h.line} ${h.detail}`)).toEqual(["1 uses scoutInbox", "2 uses scoutInbox", "2 builds a home's path by concatenation", "3 builds a home's path by concatenation"]);
    const daemon = 'const a = homeVolume(house, pet); // home-paths: names a home to the owner\nconst b = homeVolume(house, pet);\n';
    expect(only("home-paths", checkFile("src/app/daemon.ts", daemon)).map((h) => h.line)).toEqual([2]);
  });

  test("the homes' folder built with resolve is caught too", () => {
    expect(only("home-paths", checkFile("src/app/x.ts", 'const root = resolve(stateDir, "homes");\n')).map((h) => h.detail)).toEqual(["builds the homes' folder"]);
  });
});
