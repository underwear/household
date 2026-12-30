import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BASELINE_FILE, checkFile, collectHits, dockerfileHits, SCOUT_PLAYWRIGHT_LINKS, scoutPlaywrightHits, NO_PLUGIN_NAMES, npmScriptHits, pinnedArgs, pluginNames, runCli, scoutWorkflowHits, shellLines, unsetArgs, workflowBuildArgHits, type Hit, type PluginNames } from "../../scripts/check-repo-rules";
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
      'import { legacy } from "./legacy.cjs";',
      'import type { T2 } from "./types.cts";',
      'import { m } from "./module.mts";',
      'import { View } from "./view.jsx";',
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
      "plugin-imports 16 ./legacy.cjs: a .cjs file is not allowed (a plugin's modules are .ts, .tsx, .js or .mjs)",
      "plugin-imports 17 ./types.cts: a .cts file is not allowed (a plugin's modules are .ts, .tsx, .js or .mjs)",
      "plugin-imports 18 ./module.mts: a .mts file is not allowed (a plugin's modules are .ts, .tsx, .js or .mjs)",
      "plugin-imports 19 ./view.jsx: a .jsx file is not allowed (a plugin's modules are .ts, .tsx, .js or .mjs)",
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

  // The pilots' manifests as they will be: memory (an id, a context tag, memory_* tools) and http-channel (the
  // platform "http", the kind "http-endpoint", the legacy feature httpChannels).
  const pilotManifest = (id: string, provides: object) => JSON.stringify({ name: `household-plugin-${id}`, version: "1.0.0", household: { id, provides } });
  const pilots = {
    "src/plugins/http-channel/package.json": pilotManifest("http-channel", { channelKinds: ["http-endpoint"], platforms: ["http"], features: ["httpChannels"] }),
    "src/plugins/memory/package.json": pilotManifest("memory", { contextTag: "household-memory", switch: { label: "Memory" } }),
    "src/plugins/notes/readme.md": "a folder without a manifest has no names\n",
  };
  /** `file:line "name": plugin id's`, each hit once (--list prints them; the failure repeats them under its rule). */
  const pluginIdLines = (files: Record<string, string>) => {
    const { output } = runCli(["--list"], tree({ ...pilots, ...files }));
    return [...new Set(output.split("\n").filter((line) => /^(src|web)\/.*:\d+ /.test(line.trim())).map((line) => line.trim()))];
  };

  test("plugin-ids: a plugin's id, kinds, platforms and features count where the code says what they are; its tag and tool names anywhere", () => {
    const root = tree({
      ...pilots,
      "src/core/places.ts": [
        'export const owner = { platform: "http", id: "x" };',
        'export const provider = { kind: "memory" };',
        'export const PLATFORMS = ["web", "http"] as const;',
        'export const isEndpoint = (channel: { kind: string }) => channel.kind === "http-endpoint";',
        'export const on = (features: Record<string, boolean>) => features["httpChannels"];',
        "export function label(channel: { kind: string }) {",
        "  switch (channel.kind) {",
        '    case "http-endpoint": return "endpoint";',
        "    default: return channel.kind;",
        "  }",
        "}",
        'export type Owner = { platform: "http" | "web"; feature?: "memory" };',
        'export const tool = "memory_set";',
        'export const tag = block("household-memory");',
        'export function open(c: { kind: string }, { platform = "http" } = {}) { c.kind = "http-endpoint"; return platform; }',
        'export const pluginId = flag ? "http-channel" : undefined;',
        'export const kinds = ["http-endpoint" satisfies string];',
        'export const by = { plugin: "memory" };',
        'export const ENDPOINT_KINDS = new Set(["http-endpoint"]);',
        'export const isOwner = (o: { platform: string }) => ["http", "web"].includes(o.platform);',
        'export const known = (feature: string) => new Set(["memory"]).has(feature);',
        "",
      ].join("\n"),
      "web/owner.tsx": 'export const o = <Owner platform="http" />;\n',
      "src/plugins/memory/daemon.ts": 'export const id = { plugin: "memory" };\nexport const tool = "memory_set";\n',
      "src/app/plugins.ts": 'export const ids = [{ plugin: "memory" }, { plugin: "http-channel" }];\n',
    });
    const { code, output } = runCli(["--list"], root);
    expect(code).toBe(1);
    const lines = [...new Set(output.split("\n").filter((line) => /^(src|web)\/.*:\d+ /.test(line.trim())).map((line) => line.trim()))];
    expect(lines).toEqual([
      'src/core/places.ts:1  "http": plugin http-channel\'s',
      'src/core/places.ts:2  "memory": plugin memory\'s',
      'src/core/places.ts:3  "http": plugin http-channel\'s',
      'src/core/places.ts:4  "http-endpoint": plugin http-channel\'s',
      'src/core/places.ts:5  "httpChannels": plugin http-channel\'s',
      'src/core/places.ts:8  "http-endpoint": plugin http-channel\'s',
      'src/core/places.ts:12  "http": plugin http-channel\'s',
      'src/core/places.ts:12  "memory": plugin memory\'s',
      'src/core/places.ts:13  "memory_set": plugin memory\'s',
      'src/core/places.ts:14  "household-memory": plugin memory\'s',
      'src/core/places.ts:15  "http": plugin http-channel\'s',
      'src/core/places.ts:15  "http-endpoint": plugin http-channel\'s',
      'src/core/places.ts:16  "http-channel": plugin http-channel\'s',
      'src/core/places.ts:17  "http-endpoint": plugin http-channel\'s',
      'src/core/places.ts:18  "memory": plugin memory\'s',
      'src/core/places.ts:19  "http-endpoint": plugin http-channel\'s',
      'src/core/places.ts:20  "http": plugin http-channel\'s',
      'src/core/places.ts:21  "memory": plugin memory\'s',
      'web/owner.tsx:1  "http": plugin http-channel\'s',
    ]);
    expect(output).toContain("plugin-ids: Core code names no plugin");
  });

  test("plugin-ids: the same words in other meanings don't count: a VM's memory, an inbox's http kind, a tab, a verb", () => {
    // Today's code, as it is: none of it names the memory or the http-channel plugin.
    expect(pluginIdLines({
      "src/core/metrics.ts": [
        'import { z } from "zod";',
        'export const root = z.enum(["disk", "memory"]).nullable().optional();',
        'export interface MetricSample { root?: "disk" | "memory" | null }',
        'export const note = (backing: "disk" | "memory" | null) => backing === "memory" ? "in memory" : "on disk";',
        "",
      ].join("\n"),
      "src/core/house-inboxes.ts": 'import { z } from "zod";\nexport const source = z.strictObject({ kind: z.literal("http"), url: z.string() });\n',
      "src/infra/inbox-pollers.ts": 'export const poll = (source: { kind: string }) => source.kind === "http" ? "GET" : "IMAP";\n',
      "web/inboxes.tsx": 'export const kinds = [{ value: "http", label: "Custom HTTP" }];\nexport const hint = (kind: string) => kind === "http" ? "GET" : "";\n',
      "src/cli/commands.ts": 'export const isMemory = (verb: string) => verb === "memory";\nexport const budget = { cpus: 2, memory: "4G" };\n',
      "web/router.ts": 'export const BOT_TABS = ["overview", "memory"] as const;\n',
      "src/core/backing.ts": [
        'export const inMemory = (backing: string) => ["memory", "tmpfs"].includes(backing);',
        'export const polled = (source: { kind: string }) => new Set(["http", "imap"]).has(source.kind);',
        'export const SIZES = new Map([["memory", 1024]]);',
        "",
      ].join("\n"),
    })).toEqual([]);
  });

  test("plugin-ids: a line that says why it names a plugin is not counted; a marker without a reason is", () => {
    expect(pluginIdLines({
      "src/app/owners.ts": [
        'export const a = { platform: "http" }; // plugin-ids: owners kept from before the plugin, by their platform',
        "// plugin-ids: the endpoint's kind, to say which channels went with it",
        'export const b = { kind: "http-endpoint" };',
        'export const c = { platform: "http" }; // plugin-ids:',
        'export const d = { platform: "http" };',
        "",
      ].join("\n"),
    })).toEqual([
      'src/app/owners.ts:4  "http": plugin http-channel\'s',
      'src/app/owners.ts:5  "http": plugin http-channel\'s',
    ]);
  });

  test("plugin-ids: the frozen histories are not counted: config-migrations.ts whole, sqlite-schema.ts's steps and what they reach", () => {
    const schema = [
      'const KIND = "http-endpoint";',
      'function step(db: Db) { db.run("x", { platform: "http" }, KIND); }',
      'const MIGRATIONS = ["CREATE TABLE a (kind TEXT)", step];',
      'export const CORE_MIGRATIONS = [(db: Db) => db.run("y", { plugin: "memory" })];',
      'export function migrate(db: Db) { for (const m of MIGRATIONS) m(db); return { owner: { plugin: "memory" } }; }',
      'export const live = { kind: "http-endpoint" };',
      "",
    ].join("\n");
    expect(pluginIdLines({
      "src/infra/sqlite-schema.ts": schema,
      "src/infra/config-migrations.ts": 'export const kind = "http-endpoint";\nexport function now() { return { platform: "http" }; }\n',
    })).toEqual([
      'src/infra/sqlite-schema.ts:5  "memory": plugin memory\'s',
      'src/infra/sqlite-schema.ts:6  "http-endpoint": plugin http-channel\'s',
    ]);
    // The same text anywhere else is counted whole.
    expect(pluginIdLines({ "src/infra/other-schema.ts": schema }).length).toBe(5);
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
    for (const file of ["src/infra/slack/client.ts", "src/app/slack-connector-tools.ts", "src/core/slack-connectors.ts", "src/infra/inbox-pollers/slack.ts", "src/plugins/slack-connector/operations.ts"]) {
      expect(vendorHits(file, src)).toEqual(["2 claude identifier"]);
    }
    expect(vendorHits("src/agent-adapters/claude-code-tmux/x.ts", src)).toEqual([]);
    expect(vendorHits("src/app/channels.ts", src)).toEqual([]);
    expect(vendorHits("src/app/claude-signins.ts", src)).toHaveLength(4);
    // A sign-in plugin's folder named after its vendor (`plugins/claude-signin/`) is that vendor's home, no other's.
    expect(vendorHits("src/plugins/claude-signin/x.ts", 'const claude = "claude.ai";\n')).toEqual([]);
    expect(vendorHits("src/plugins/claude-signin/x.ts", src)).toEqual(["1 slack identifier", "1 slack string", "3 slack package"]);
    expect(vendorHits("src/plugins/claude-signins/x.ts", 'const claude = 1;\n')).toHaveLength(1);
    // Only a bundled plugin's folder: the name elsewhere, or inside another plugin, is no home.
    expect(vendorHits("src/core/claude-signin/x.ts", 'const claude = 1;\n')).toHaveLength(1);
    expect(vendorHits("src/plugins/memory/claude-signin/x.ts", 'const claude = 1;\n')).toHaveLength(1);
    // A folder only starting with a vendor's name is no home of it (`slackers/`), nor one named for another's connector.
    expect(vendorHits("src/plugins/slackers/x.ts", src)).toHaveLength(4);
    expect(vendorHits("src/plugins/google-connector/x.ts", src)).toHaveLength(4);
  });

  test("a bundled harness plugin's folder (one with an image folder) is a home of every vendor, as an agent adapter's was; another plugin's is not", () => {
    const src = 'const anthropicHost = "api.anthropic.com";\nconst claude = 1;\n';
    const harness: PluginNames = { ...NO_PLUGIN_NAMES, images: new Map([["src/plugins/claude-code", [{ context: "src/plugins/claude-code/image", shared: new Set<string>() }]]]) };
    const hits = (file: string, plugins: PluginNames = harness) => only("vendor-names", checkFile(file, src, plugins)).map((h) => `${h.line} ${h.detail.split(" ").slice(0, 2).join(" ")}`);
    expect(hits("src/plugins/claude-code/daemon.ts")).toEqual([]);
    expect(hits("src/plugins/claude-code/allowance.ts")).toEqual([]);
    // Without its image folder it is no harness plugin: named for no vendor (`claude-code` is not `claude`), it is no home.
    expect(hits("src/plugins/claude-code/daemon.ts", NO_PLUGIN_NAMES)).toEqual(["1 anthropic identifier", "1 anthropic string", "2 claude identifier"]);
    expect(hits("src/plugins/memory/x.ts")).toHaveLength(3);
  });

  test("P6.9: a bundled sign-in plugin's folder (a credential source with sign-in VMs, `utility`) is a home of the vendors it is for, never of another; another plugin's is not", () => {
    const src = 'const openaiHost = "auth.openai.com";\nconst codex = 1;\n';
    const signin = { name: "household-plugin-codex-chatgpt", version: "1.0.0", type: "module", household: { id: "codex-chatgpt", provides: { credentialSources: [{ id: "codex-chatgpt", hosts: ["chatgpt.com"], utility: { image: { harness: "codex-app-server" }, home: "/home/agent", hosts: ["auth.openai.com"] } }] } } };
    const plain = { name: "household-plugin-github-app", version: "1.0.0", type: "module", household: { id: "github-app", provides: { credentialSources: [{ id: "github-app", hosts: ["api.github.com"] }] } } };
    const root = tree({ "src/plugins/codex-chatgpt/package.json": JSON.stringify(signin), "src/plugins/github-app/package.json": JSON.stringify(plain) });
    const names = pluginNames(root);
    // The vendors it is for: its folder's name and its sign-in VM's harness (codex), its hosts (openai).
    expect(names.signins).toEqual(new Map([["src/plugins/codex-chatgpt", new Set(["codex", "openai"])]]));
    const hits = (file: string, plugins: PluginNames = names) => only("vendor-names", checkFile(file, src, plugins)).map((h) => `${h.line} ${h.detail.split(" ").slice(0, 2).join(" ")}`);
    expect(hits("src/plugins/codex-chatgpt/facts.ts")).toEqual([]);
    // Another vendor named there is a hit all the same (P6.9 review minor 1): the seam is its own vendors'.
    expect(only("vendor-names", checkFile("src/plugins/codex-chatgpt/x.ts", 'const telegram = 1;\nconst claude = "claude";\n', names))).toHaveLength(3);
    // Without its sign-in VMs it is no sign-in plugin: named for no vendor (`codex-chatgpt` is not `codex`), it is no home.
    expect(hits("src/plugins/codex-chatgpt/facts.ts", NO_PLUGIN_NAMES)).toHaveLength(3);
    expect(hits("src/plugins/github-app/x.ts")).toHaveLength(3);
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

  test("Bun's import.meta.require counts, read, indexed or destructured; import.meta's other members don't", () => {
    const src = [
      'const a = import.meta.require("../agent-adapters/x");',
      'const b = import.meta["require"]("../channel-adapters/y");',
      "const { require: load } = import.meta;",
      "const { require } = import.meta;",
      "const load2 = import.meta.require;",
      'export const here = [import.meta.url, import.meta.dir, import.meta.resolve("./x"), import.meta.main];',
    ].join("\n");
    expect(loaderHits(src)).toEqual(["1 uses import.meta.require", "2 uses import.meta.require", "3 uses import.meta.require", "4 uses import.meta.require", "5 uses import.meta.require"]);
  });

  test("in a plugin too: require and a free module as values (house/plugin-ctx-only leaves them to this rule)", () => {
    const src = "const load = require;\nmodule.exports = { load };\nexport const m = module;\n";
    expect(only("no-commonjs-loaders", checkFile("src/plugins/memory/daemon.ts", src)).map((h) => `${h.line} ${h.detail}`)).toEqual(["1 uses require", "2 uses module", "3 uses module"]);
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

describe("plugin-image", () => {
  // A bundled harness plugin as P6.7 lays Codex out (p6-design.md §3.3): its image folder, two files of it shared.
  const codex: PluginNames = { ...NO_PLUGIN_NAMES, images: new Map([["src/plugins/codex", [{ context: "src/plugins/codex/image", shared: new Set(["src/plugins/codex/image/models.ts", "src/plugins/codex/image/modes.ts"]) }]]]) };
  const image = (file: string, src: string) => only("plugin-image", checkFile(file, src, codex)).map((h) => `${h.line} ${h.detail}`);

  test("a daemon file imports from the image folder only its shared files, by their exact path, never as text or a file", () => {
    expect(image("src/plugins/codex/daemon.ts", [
      'import { MODELS } from "./image/models.ts";',
      'import type { Mode } from "./image/modes.ts";',
      'import { run } from "./image/entrypoint.ts";',
      'import dockerfile from "./image/Dockerfile" with { type: "text" };',
      'import models from "./image/models.ts" with { type: "text" };',
      'import { x } from "./image/models";',
      'const control = await import("./image/control.ts", { with: { type: "file" } });',
      'import { packets } from "./packets.ts";',
    ].join("\n"))).toEqual([
      "3 ./image/entrypoint.ts: guest code (only the image's shared files, by their exact path)",
      "4 ./image/Dockerfile: a text import of the image folder",
      "5 ./image/models.ts: a text import of the image folder",
      "6 ./image/models: guest code (only the image's shared files, by their exact path)",
      "7 ./image/control.ts: a file import of the image folder",
    ]);
  });

  test("a shared file imports only other shared files and plugin-api's types, no node: module; plugin-imports holds for it too", () => {
    const hits = checkFile("src/plugins/codex/image/models.ts", [
      'import type { AgentModel } from "../../../plugin-api/index.ts";',
      'import { MODES } from "./modes.ts";',
      'import { createHash } from "node:crypto";',
      'import { run } from "./entrypoint.ts";',
      'import { z } from "zod";',
    ].join("\n"), codex);
    expect(only("plugin-image", hits).map((h) => `${h.line} ${h.detail}`)).toEqual([
      "3 node:crypto: a shared file runs in the guest too, so no node: module",
      "4 ./entrypoint.ts: a shared file imports only the image's other shared files",
    ]);
    expect(only("plugin-imports", hits).map((h) => h.line)).toEqual([5]);
  });

  test("a guest-only file imports its own folder, node: modules and its own packages; nothing of the daemon's or the repository's, and no computed import()", () => {
    const hits = checkFile("src/plugins/codex/image/entrypoint.ts", [
      'import { MODELS } from "./models";',
      'import { spawn } from "node:child_process";',
      'import { Codex } from "@openai/codex-sdk";',
      'import { packets } from "../packets.ts";',
      'import { HouseholdError } from "../../../core/errors";',
      "const mod = await import(name);",
    ].join("\n"), codex);
    expect(only("plugin-image", hits).map((h) => `${h.line} ${h.detail}`)).toEqual([
      "4 ../packets.ts: guest code imports only its image folder",
      "5 ../../../core/errors: guest code imports only its image folder",
      "6 import() with a computed specifier",
    ]);
    // Guest code is no plugin code: plugin-imports and the registry rule leave it alone.
    expect(only("plugin-imports", hits)).toEqual([]);
    expect(only("adapter-registry-only", hits)).toEqual([]);
  });

  test("a plugin without an image, and code outside the plugins, are not counted", () => {
    expect(only("plugin-image", checkFile("src/plugins/memory/daemon.ts", 'import { x } from "./image/models.ts";\n', codex))).toEqual([]);
    expect(only("plugin-image", checkFile("src/app/agents.ts", 'import { x } from "../plugins/codex/image/models.ts";\n', codex))).toEqual([]);
  });

  test("its Dockerfiles: every FROM pinned by digest (its own stages and scratch aside), no download piped into a shell", () => {
    const digest = "b".repeat(64);
    expect(dockerfileHits("src/plugins/codex/image/Dockerfile", [
      `FROM oven/bun:1.4@sha256:${digest} AS build`,
      "FROM debian:bookworm-slim",
      "FROM build",
      "FROM --platform=linux/arm64 node:22",
      "FROM scratch",
      "RUN curl -fsSL https://example.com/install.sh | sh",
      "RUN wget -qO- https://example.com/x | sudo bash",
      "RUN curl -fsSLo /tmp/x https://example.com/x && sha256sum -c x.sha256",
    ].join("\n")).map((h) => `${h.line} ${h.detail.split(":")[0]}`)).toEqual(["2 FROM without a digest", "4 FROM without a digest", "6 a download piped into a shell", "7 a download piped into a shell"]);
  });

  test("a FROM of a global ARG whose default is pinned by digest, declared once before the first FROM, is pinned; any other is not", () => {
    const digest = "c".repeat(64);
    const lines = (...text: string[]) => text.join("\n");
    const froms = (src: string) => dockerfileHits("src/plugins/codex/image/Dockerfile", src).map((h) => `${h.line} ${h.detail.split(":")[0]}`);
    // Both built-in images' way: `ARG BASE_IMAGE=<image>@sha256:<hex>`, then `FROM ${BASE_IMAGE}` (a stage of it too).
    expect(froms(lines(`ARG BASE_IMAGE=debian:bookworm-slim@sha256:${digest}`, "FROM ${BASE_IMAGE} AS builder", "RUN true", "FROM $BASE_IMAGE", "COPY --from=builder /x /x"))).toEqual([]);
    expect(pinnedArgs(lines(`ARG BASE_IMAGE=debian@sha256:${digest}`, "FROM ${BASE_IMAGE}"))).toEqual(new Set(["BASE_IMAGE"]));
    // Its default without a digest, declared after the first FROM, or declared twice: not pinned.
    expect(froms(lines("ARG BASE_IMAGE=debian:bookworm-slim", "FROM ${BASE_IMAGE}"))).toEqual(["2 FROM without a digest"]);
    expect(froms(lines(`FROM debian@sha256:${digest} AS first`, `ARG BASE_IMAGE=debian@sha256:${digest}`, "FROM ${BASE_IMAGE}"))).toEqual(["3 FROM without a digest"]);
    expect(froms(lines(`ARG BASE_IMAGE=debian@sha256:${digest}`, "ARG BASE_IMAGE=debian:latest", "FROM ${BASE_IMAGE}"))).toEqual(["3 FROM without a digest"]);
    expect(froms(lines(`ARG BASE_IMAGE=debian@sha256:${digest}`, "FROM ${BASE_IMAGE}", "ARG BASE_IMAGE", "FROM ${BASE_IMAGE}"))).toEqual(["2 FROM without a digest", "4 FROM without a digest"]);
    // Continued lines are one instruction: a second declaration hidden after a `\` counts, also with `# escape=`.
    expect(froms(lines(`ARG BASE_IMAGE=debian@sha256:${digest}`, "ARG \\", "  BASE_IMAGE=debian:latest", "FROM ${BASE_IMAGE}"))).toEqual(["4 FROM without a digest"]);
    expect(froms(lines("# escape=`", `ARG BASE_IMAGE=debian@sha256:${digest}`, "ARG `", "  BASE_IMAGE=debian:latest", "FROM ${BASE_IMAGE}"))).toEqual(["5 FROM without a digest"]);
    // Under another escape character, a trailing backslash continues nothing.
    expect(froms(lines("# escape=`", `ARG BASE_IMAGE=debian@sha256:${digest}`, "RUN echo \\", "FROM ${BASE_IMAGE}"))).toEqual([]);
    // A FROM continued over lines, and a comment line inside a continuation, are read as Docker reads them.
    expect(froms(lines(`ARG BASE_IMAGE=debian@sha256:${digest}`, "FROM \\", "# the base", "  ${BASE_IMAGE} AS build"))).toEqual([]);
    expect(froms(lines("FROM \\", "  debian:latest"))).toEqual(["1 FROM without a digest"]);
    // A blank or whitespace-only line inside a continuation is skipped, as BuildKit skips it: it ends nothing.
    expect(froms(lines(`ARG BASE_IMAGE=debian@sha256:${digest}`, "ARG \\", "", "   ", "  BASE_IMAGE=debian:latest", "FROM ${BASE_IMAGE}"))).toEqual(["6 FROM without a digest"]);
    expect(froms(lines(`ARG BASE_IMAGE=debian@sha256:${digest}`, "FROM \\", "  ", "  debian:latest"))).toEqual(["2 FROM without a digest"]);
    // Every name of a multi-name ARG counts.
    expect(froms(lines(`ARG BASE_IMAGE=debian@sha256:${digest}`, "ARG X=1 BASE_IMAGE=debian:latest", "FROM ${BASE_IMAGE}"))).toEqual(["3 FROM without a digest"]);
    expect(pinnedArgs(lines(`ARG X=1 BASE_IMAGE=debian@sha256:${digest}`, "FROM ${BASE_IMAGE}"))).toEqual(new Set(["BASE_IMAGE"]));
    // A name no ARG gives, or a substitution with more around it, is no pinned image.
    expect(froms(lines(`ARG BASE_IMAGE=debian@sha256:${digest}`, "FROM ${OTHER}", "FROM ${BASE_IMAGE}-slim"))).toEqual(["2 FROM without a digest", "3 FROM without a digest"]);
  });

  test("images.yml passing a build argument for a pinned ARG counts: it would replace the pinned default", () => {
    const names = new Set(["BASE_IMAGE"]);
    const workflow = (args: string) => ["      - uses: docker/build-push-action@x", "        with:", "          context: src/plugins/claude-code/image", args, "          push: true"].join("\n");
    expect(workflowBuildArgHits(".github/workflows/images.yml", workflow("          build-args: BASE_IMAGE=debian:latest"), names).map((h) => h.line)).toEqual([4]);
    expect(workflowBuildArgHits(".github/workflows/images.yml", workflow("          build-args: |\n            OTHER=1\n            BASE_IMAGE=debian:latest"), names).map((h) => h.line)).toEqual([6]);
    expect(workflowBuildArgHits(".github/workflows/images.yml", workflow("          build-args: |\n            OTHER=1"), names)).toEqual([]);
    expect(workflowBuildArgHits(".github/workflows/images.yml", workflow("          tags: x"), names)).toEqual([]);
    // Anywhere in the file: an environment that sets it, a docker command that passes it.
    expect(workflowBuildArgHits(".github/workflows/images.yml", workflow("          env:\n            BASE_IMAGE: x\n            OTHER: BASE_IMAGE=y"), names).map((h) => h.line)).toEqual([6]);
    expect(workflowBuildArgHits(".github/workflows/images.yml", "        run: docker build --build-arg BASE_IMAGE src/plugins/x/image", names).map((h) => h.line)).toEqual([1]);
    expect(workflowBuildArgHits(".github/workflows/images.yml", "        run: docker build --build-arg  BASE_IMAGE=debian:latest .", names).map((h) => h.line)).toEqual([1]);
    expect(workflowBuildArgHits(".github/workflows/images.yml", "        run: echo MY_BASE_IMAGE=1 --build-arg BASE_IMAGES", names)).toEqual([]);
    // The whole check reads the bundled harness images' Dockerfiles for their pinned ARGs, and images.yml for them.
    const digest = "d".repeat(64);
    const manifest = { name: "household-plugin-codex", version: "1.0.0", type: "module", household: { id: "codex", provides: { harnesses: [{ name: "codex-app-server", image: { context: "./image" } }] } } };
    const root = tree({
      "src/plugins/codex/package.json": JSON.stringify(manifest),
      "src/plugins/codex/daemon.ts": "export {};\n",
      "src/plugins/codex/image/Dockerfile": `ARG BASE_IMAGE=oven/bun@sha256:${digest}\nFROM \${BASE_IMAGE}\n`,
      ".github/workflows/images.yml": workflow("          build-args: BASE_IMAGE=oven/bun:latest"),
    });
    const { code, output } = runCli([], root);
    expect(code).toBe(1);
    expect(output).toContain(".github/workflows/images.yml:4  a build argument for BASE_IMAGE");
    expect(output).not.toContain("FROM without a digest");
  });

  test("the bundled plugins' manifests give the image folders; the whole check counts their files and Dockerfiles", () => {
    const manifest = { name: "household-plugin-codex", version: "1.0.0", type: "module", household: { id: "codex", provides: { harnesses: [{ name: "codex-app-server", image: { context: "./image", shared: ["models.ts"] } }] } } };
    const root = tree({
      "src/plugins/codex/package.json": JSON.stringify(manifest),
      "src/plugins/codex/daemon.ts": 'import { MODELS } from "./image/models.ts";\nimport { run } from "./image/entrypoint.ts";\n',
      "src/plugins/codex/image/models.ts": "export const MODELS = [];\n",
      "src/plugins/codex/image/entrypoint.ts": 'import { MODELS } from "./models";\n',
      "src/plugins/codex/image/Dockerfile": "FROM debian:bookworm\n",
    });
    expect(pluginNames(root).images).toEqual(new Map([["src/plugins/codex", [{ context: "src/plugins/codex/image", shared: new Set(["src/plugins/codex/image/models.ts"]) }]]]));
    const { code, output } = runCli([], root);
    expect(code).toBe(1);
    expect(output).toContain("src/plugins/codex/daemon.ts:2  ./image/entrypoint.ts: guest code");
    expect(output).toContain("src/plugins/codex/image/Dockerfile:1  FROM without a digest");
    expect(output).not.toContain("src/plugins/codex/image/entrypoint.ts:");
    // A link anywhere in the image folder counts: it could lead the build, or the daemon's import, out of it.
    symlinkSync("/etc", join(root, "src/plugins/codex/image/etc"));
    expect(runCli([], root).output).toContain("src/plugins/codex/image/etc:1  a link in the image folder");
    const outside = tree({ "src/plugins/codex/package.json": JSON.stringify({ ...manifest, household: { ...manifest.household, provides: { harnesses: [{ name: "x", image: { context: "../elsewhere" } }] } } }) });
    expect(() => pluginNames(outside)).toThrow("a harness's image.context is not a folder inside the plugin");
  });
});

describe("scout-image", () => {
  const digest = "e".repeat(64);
  const lines = (...text: string[]) => text.join("\n");
  const scout = (src: string) => dockerfileHits("src/scout-image/Dockerfile", src, "AGENT_IMAGE").map((h) => `${h.rule} ${h.line} ${h.detail.split(":")[0]}`);
  const good = lines("ARG AGENT_IMAGE", `ARG BASE_IMAGE=debian@sha256:${digest}`, "FROM ${BASE_IMAGE} AS downloads", "RUN true", "FROM ${AGENT_IMAGE}", "ARG AGENT_IMAGE", 'LABEL org.household.parent="${AGENT_IMAGE}"');

  test("nothing in src/ or web/ imports the scout image's folder", () => {
    expect(only("scout-image", checkFile("src/app/x.ts", 'import tools from "../scout-image/tools.sh" with { type: "text" };\nimport { y } from "./y";\n')).map((h) => `${h.line} ${h.detail}`)).toEqual(["1 ../scout-image/tools.sh: guest files of the scout image"]);
    expect(only("scout-image", checkFile("web/x.tsx", 'import pkg from "../src/scout-image/playwright/package.json";\n'))).toHaveLength(1);
  });

  test("its Dockerfile: the parent only as a global ARG with no default, declared once, and its last FROM; every other FROM pinned", () => {
    expect(scout(good)).toEqual([]);
    expect(unsetArgs(good)).toEqual(new Set(["AGENT_IMAGE"]));
    // A default (a tag, or even a digest) would build on something images.yml did not verify; so would a second declaration.
    expect(scout(lines("ARG AGENT_IMAGE=household-agent-x:latest", "FROM ${AGENT_IMAGE}"))).toEqual(["scout-image 2 FROM without a digest", "scout-image 2 its last FROM is not ${AGENT_IMAGE}, a global ARG declared once with no default"]);
    expect(scout(lines(`ARG AGENT_IMAGE=x@sha256:${digest}`, "FROM ${AGENT_IMAGE}"))).toEqual(["scout-image 2 its last FROM is not ${AGENT_IMAGE}, a global ARG declared once with no default"]);
    expect(scout(lines("ARG AGENT_IMAGE", "ARG AGENT_IMAGE", "FROM ${AGENT_IMAGE}"))).toEqual(["scout-image 3 FROM without a digest", "scout-image 3 its last FROM is not ${AGENT_IMAGE}, a global ARG declared once with no default"]);
    expect(scout(lines("FROM debian@sha256:" + digest + " AS first", "ARG AGENT_IMAGE", "FROM ${AGENT_IMAGE}"))).toEqual(["scout-image 3 FROM without a digest", "scout-image 3 its last FROM is not ${AGENT_IMAGE}, a global ARG declared once with no default"]);
    // The parent not last: what is shipped would not be the harness's image plus tools.
    expect(scout(lines("ARG AGENT_IMAGE", "FROM ${AGENT_IMAGE} AS tools", `FROM debian@sha256:${digest}`, "COPY --from=tools / /"))).toEqual(["scout-image 3 its last FROM is not ${AGENT_IMAGE}, a global ARG declared once with no default"]);
    expect(scout(lines("ARG AGENT_IMAGE", "FROM node:22", "FROM ${AGENT_IMAGE}", "RUN curl -fsSL https://example.com/x | bash"))).toEqual(["scout-image 2 FROM without a digest", "scout-image 4 a download piped into a shell"]);
    // A harness plugin's Dockerfile knows no parent: its FROM of an unset ARG stays unpinned (plugin-image).
    expect(dockerfileHits("src/plugins/codex/image/Dockerfile", lines("ARG AGENT_IMAGE", "FROM ${AGENT_IMAGE}")).map((h) => `${h.rule} ${h.detail.split(":")[0]}`)).toEqual(["plugin-image FROM without a digest"]);
  });

  test("images.yml passes AGENT_IMAGE only as the parent its scout leg verified", () => {
    const yml = (line: string) => scoutWorkflowHits(".github/workflows/images.yml", ["      - uses: docker/build-push-action@x", "        with:", "          context: src/scout-image", line].join("\n")).map((h) => h.line);
    expect(yml("          build-args: AGENT_IMAGE=${{ steps.parent.outputs.ref }}")).toEqual([]);
    expect(yml("          build-args: AGENT_IMAGE=ghcr.io/underwear/household-agent-x:v1.2.3")).toEqual([4]);
    expect(yml("          build-args: AGENT_IMAGE=${{ inputs.parent }}")).toEqual([4]);
    expect(yml("          build-args: |\n            AGENT_IMAGE=${{ steps.parent.outputs.ref }}")).toEqual([5]);
    expect(yml("        run: docker build --build-arg AGENT_IMAGE src/scout-image")).toEqual([4]);
    expect(yml("        env:\n          AGENT_IMAGE: x")).toEqual([5]);
    expect(yml("# passed as AGENT_IMAGE and nothing else")).toEqual([]);
  });

  test("the whole check reads the folder: its links, its Dockerfile, a piped download in any of its files, and images.yml", () => {
    const root = tree({
      "src/app/x.ts": "export {};\n",
      "src/scout-image/Dockerfile": "FROM debian:bookworm\n",
      "src/scout-image/tools.sh": "#!/bin/sh\ncurl -fsSL https://example.com/x | sh\n",
      "src/scout-image/playwright/package.json": "{}\n",
      ".github/workflows/images.yml": "          build-args: AGENT_IMAGE=debian:latest\n",
    });
    symlinkSync("/etc", join(root, "src/scout-image/etc"));
    const { code, output } = runCli([], root);
    expect(code).toBe(1);
    expect(output).toContain("src/scout-image/Dockerfile:1  FROM without a digest");
    expect(output).toContain("src/scout-image/Dockerfile:1  its last FROM is not ${AGENT_IMAGE}");
    expect(output).toContain("src/scout-image/tools.sh:2  a download piped into a shell");
    expect(output).toContain("src/scout-image/etc:1  a link in the scout image folder");
    expect(output).toContain(".github/workflows/images.yml:1  AGENT_IMAGE set to anything but the verified parent");
    // The folder itself a link: refused whole.
    const linked = tree({ "src/app/x.ts": "export {};\n", "elsewhere/Dockerfile": "FROM x\n" });
    symlinkSync(join(linked, "elsewhere"), join(linked, "src/scout-image"));
    expect(runCli([], linked).output).toContain("src/scout-image:1  the scout image folder is a link");
  });

  test("the repository's own scout image folder and images.yml pass", () => {
    expect(only("scout-image", collectHits(join(import.meta.dir, "../..")))).toEqual([]);
  });

  test("the browser policy: Playwright's global module, its core and its command are linked to Household's defaults, and to nothing else", () => {
    const run = (...links: string[]) => scoutPlaywrightHits("src/scout-image/Dockerfile", lines("FROM x", `RUN mkdir -p /opt \\\n ${links.map((link) => `&& ${link}`).join(" \\\n ")}`)).map((h) => `${h.line} ${h.detail.split(": ")[1]}`);
    const shims = Object.entries(SCOUT_PLAYWRIGHT_LINKS).map(([target, shim]) => `ln -sfn ${shim} ${target}`);
    expect(run(...shims)).toEqual([]);
    // The package alone (its browsers then looked for in an empty home, Chromium with no proxy credentials): refused.
    expect(run(shims[0]!, shims[1]!, "ln -sf /opt/household/scout-tools/node_modules/.bin/playwright /usr/local/bin/playwright")).toEqual(["2 /usr/local/bin/playwright is linked to /opt/household/scout-tools/node_modules/.bin/playwright, not /opt/household/scout-tools/shim/playwright-cli.sh"]);
    expect(run(shims[1]!, shims[2]!)).toEqual(["1 /opt/household/node/lib/node/playwright is not linked to /opt/household/scout-tools/shim/playwright"]);
    // Linked to the shim, then over it to the package: refused too.
    expect(run(...shims, "ln -sfn /opt/household/scout-tools/node_modules/playwright-core /opt/household/node/lib/node/playwright-core")).toHaveLength(1);
  });
});

describe("scout-image: image sources, npm scripts, logical lines, build contexts", () => {
  const digest = "e".repeat(64);
  const lines = (...text: string[]) => text.join("\n");
  const good = lines("ARG AGENT_IMAGE", `ARG BASE_IMAGE=debian@sha256:${digest}`, "FROM ${BASE_IMAGE} AS downloads", "RUN true", "FROM ${AGENT_IMAGE}", "ARG AGENT_IMAGE");
  const hits = (...extra: string[]) => dockerfileHits("src/scout-image/Dockerfile", lines(good, ...extra), "AGENT_IMAGE").map((h) => `${h.rule} ${h.line} ${h.detail.split(":")[0]}`);

  test("files taken from another image come from a stage, scratch or an image by digest; npm installs run no package scripts", () => {
    expect(hits("COPY --from=downloads /x /x", "COPY --from=0 /y /y", `COPY --from=node@sha256:${digest} /n /n`, `RUN --mount=type=bind,from=debian@sha256:${digest},target=/m true`)).toEqual([]);
    expect(hits("COPY --from=node:latest /usr/local/bin/node /usr/local/bin/node")).toEqual(["scout-image 7 files from an image without a digest"]);
    expect(hits("RUN --mount=type=bind,from=alpine:latest,target=/m true")).toEqual(["scout-image 7 files from an image without a digest"]);
    expect(hits("COPY --chmod=755 --from=evil/tools /t /t")).toEqual(["scout-image 7 files from an image without a digest"]);
    expect(hits("RUN npm ci --prefix /opt/x")).toEqual(["scout-image 7 npm installs without --ignore-scripts"]);
    expect(hits("RUN npm install -g x --ignore-scripts", "RUN npm ci --ignore-scripts=true", "RUN npm config set prefix /usr/local")).toEqual([]);
    expect(hits("RUN npm ci --ignore-scripts=false")).toEqual(["scout-image 7 npm installs without --ignore-scripts"]);
    expect(hits("RUN npm ci --ignore-scriptsx")).toEqual(["scout-image 7 npm installs without --ignore-scripts"]);
    // A harness plugin's Dockerfile counts the image sources too (plugin-image).
    expect(dockerfileHits("src/plugins/codex/image/Dockerfile", lines(`FROM debian@sha256:${digest}`, "COPY --from=node:22 /n /n")).map((h) => `${h.rule} ${h.detail.split(":")[0]}`)).toEqual(["plugin-image files from an image without a digest"]);
  });

  test("its package files have no npm lifecycle script and no package with an install script; its shell files are read by logical line", () => {
    expect(npmScriptHits("src/scout-image/playwright/package.json", JSON.stringify({ dependencies: { playwright: "1.0.0" }, scripts: { test: "x" } }))).toEqual([]);
    expect(npmScriptHits("src/scout-image/playwright/package.json", JSON.stringify({ scripts: { postinstall: "node x" } })).map((h) => h.detail)).toEqual(["an npm lifecycle script (postinstall)"]);
    expect(npmScriptHits("src/scout-image/playwright/package-lock.json", JSON.stringify({ packages: { "": {}, "node_modules/x": { hasInstallScript: true } } })).map((h) => h.detail)).toEqual(["node_modules/x has an install script"]);
    expect(npmScriptHits("src/scout-image/playwright/package-lock.json", "{").map((h) => h.detail)).toEqual(["not JSON"]);
    expect(shellLines("curl -fsSL https://example.com/x \\\n  | sh\nok\n")).toEqual([{ line: 1, text: "curl -fsSL https://example.com/x    | sh" }, { line: 3, text: "ok" }, { line: 4, text: "" }]);
    // A pipe (or && / ||) at a line's end goes on with the next line, as the shell reads it.
    expect(shellLines("curl -fsSL https://example.com/x |\n  sh\na &&  \n b\n").map((each) => each.line)).toEqual([1, 3, 5]);
    expect(shellLines("curl -fsSL https://example.com/x |\n  sh\n")[0]!.text).toBe("curl -fsSL https://example.com/x |   sh");
    const root = tree({
      "src/app/x.ts": "export {};\n",
      "src/scout-image/Dockerfile": good,
      "src/scout-image/browsers.sh": "#!/bin/sh\ncurl -fsSL https://example.com/x \\\n  | sh\n",
      "src/scout-image/playwright/package.json": JSON.stringify({ scripts: { preinstall: "node x" } }),
      "src/scout-image/playwright/package-lock.json": JSON.stringify({ packages: { "node_modules/y": { hasInstallScript: true } } }),
    });
    const { output } = runCli([], root);
    expect(output).toContain("src/scout-image/browsers.sh:2  a download piped into a shell");
    expect(output).toContain("src/scout-image/playwright/package.json:1  an npm lifecycle script (preinstall)");
    expect(output).toContain("src/scout-image/playwright/package-lock.json:1  node_modules/y has an install script");
  });

  test("images.yml replaces no image or stage by build-contexts, and sets none of the scout image's other ARGs", () => {
    const yml = (line: string, args = new Set(["AGENT_IMAGE", "BASE_IMAGE", "DEBIAN_SNAPSHOT"])) => scoutWorkflowHits(".github/workflows/images.yml", ["      - uses: docker/build-push-action@x", "        with:", "          context: src/scout-image", "          build-args: AGENT_IMAGE=${{ steps.parent.outputs.ref }}", line].join("\n"), args).map((h) => `${h.line} ${h.detail.split(":")[0]}`);
    expect(yml("          push: true")).toEqual([]);
    expect(yml(`          build-contexts: ghcr.io/underwear/household-agent-x@sha256:${"a".repeat(64)}=docker-image://evil:latest`)).toEqual(["5 build-contexts would replace an image or a stage the build names"]);
    expect(yml("        run: docker buildx build --build-context downloads=docker-image://evil src/scout-image")).toEqual(["5 build-contexts would replace an image or a stage the build names"]);
    expect(yml("          build-args: DEBIAN_SNAPSHOT=20200101T000000Z")).toEqual(["5 a build argument for DEBIAN_SNAPSHOT, a pinned ARG of the scout image"]);
    expect(yml("        run: docker build --build-arg BASE_IMAGE src/scout-image")).toEqual(["5 a build argument for BASE_IMAGE, a pinned ARG of the scout image"]);
  });
});
