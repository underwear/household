import { beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BASELINE_FILE as RULES_BASELINE } from "../../scripts/check-repo-rules";
import { collectLintHits, INLINE_DISABLE, LINT_BASELINE, LINT_CONFIG, oxlintDiagnostics, runLint, runOxlintCheck } from "../../scripts/lint";
import { FS_OPS, writeAll, type Hit, type WriteOps } from "../../scripts/ratchet";
import { tempDir } from "../helpers";

const REPO = join(import.meta.dir, "../..");
const PLUGIN = "scripts/oxlint-plugin.mjs";

function write(root: string, path: string, content: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** A tree with the repository's own .oxlintrc.json and plugin, so the rules and their file scopes are the real ones. */
function tree(files: Record<string, string>): string {
  const root = tempDir();
  for (const path of [LINT_CONFIG, PLUGIN]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(join(REPO, path), join(root, path));
  }
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  return root;
}

const baseline = (root: string) => JSON.parse(readFileSync(join(root, LINT_BASELINE), "utf8")).rules;

describe("project rules (scripts/oxlint-plugin.mjs, scoped by .oxlintrc.json)", () => {
  // One oxlint run over every case; each test reads its own files' hits.
  const files: Record<string, string> = {
    // house/no-blocking-child-process
    "src/app/blocking.ts": [
      'import { execSync, spawnSync as run, spawn } from "node:child_process";',
      'import * as cp from "child_process";',
      'import cpDefault from "node:child_process";',
      'export { execFileSync } from "node:child_process";',
      'cp.execSync("ls");',
      'cpDefault["spawnSync"]("ls");',
      'Bun.spawnSync(["ls"]);',
      "const { execFileSync: e } = cp;",
      'const { spawnSync: s } = await import("node:child_process");',
      '(await import("child_process")).execSync("ls");',
      "const { spawnSync } = Bun;",
      'export * from "node:child_process";',
      "export { execSync, run, spawn, e, s, spawnSync };",
      "",
    ].join("\n"),
    "src/app/blocking-bound.ts": [
      'const cp = await import("node:child_process");',
      'cp.execSync("ls");',
      'const { execFileSync: run } = await import("child_process");',
      'import { spawnSync } from "bun";',
      'import * as bun from "bun";',
      'bun.spawnSync(["ls"]);',
      'export { run, spawnSync };',
      "",
    ].join("\n"),
    "src/app/async-process.ts": [
      'import { spawn, exec, type execSync } from "node:child_process";',
      'import type { SpawnSyncReturns } from "node:child_process";',
      'export type { spawnSync } from "node:child_process";',
      "export function f(Bun: { spawnSync(): void }) { Bun.spawnSync(); }",
      "const cp = { execSync: () => 1 };",
      "cp.execSync();",
      'Bun.spawn(["ls"]);',
      "export type R = SpawnSyncReturns<string> | typeof execSync;",
      "export { spawn, exec };",
      "",
    ].join("\n"),
    "src/cli/blocking.ts": 'import { execSync } from "node:child_process";\nexport const out = execSync("ls");\nBun.spawnSync(["ls"]);\n',
    "test/app/blocking.test.ts": 'import { execSync } from "node:child_process";\nexport const out = execSync("ls");\n',
    "scripts/blocking.ts": 'import { execSync } from "node:child_process";\nexport const out = execSync("ls");\n',

    // house/no-env-read
    "src/infra/env.ts": [
      "export const a = process.env.HOUSEHOLD_A;",
      'export const b = process.env["HOUSEHOLD_B"];',
      "export const c = (name: string) => process.env[name];",
      "const { HOME, USER: u } = process.env;",
      "export const d = Bun.env.HOUSEHOLD_D;",
      'export const e = "X" in process.env;',
      'process.env.TZ = "UTC";',
      "export const f = import.meta.env.MODE;",
      "let g: string | undefined;",
      "({ HOUSEHOLD_G: g } = process.env);",
      "export { HOME, u, g };",
      "",
    ].join("\n"),
    "src/infra/env-bound.ts": [
      'import process from "node:process";',
      'import { env } from "process";',
      'import * as bun from "bun";',
      "export const a = process.env.HOUSEHOLD_A;",
      "export const b = env.HOUSEHOLD_B;",
      "export const c = bun.env.HOUSEHOLD_C;",
      'const { env: e } = await import("node:process");',
      "export const { HOUSEHOLD_D } = e;",
      "",
    ].join("\n"),
    "src/infra/env-ok.ts": [
      "export function resolve(env: Record<string, string | undefined> = process.env) { return env.HOUSEHOLD_X; }",
      'export const child = { ...process.env, A: "1" };',
      "export function g(process: { env: { A?: string } }) { return process.env.A; }",
      "export const keys = Object.keys(process.env);",
      'export const define = { "process.env.NODE_ENV": "production" };',
      "",
    ].join("\n"),
    "src/cli/main.ts": "export const api = process.env.HOUSEHOLD_TELEGRAM_API;\n",
    "src/agent-adapters/codex-app-server/control.ts": 'export const port = process.env.HOUSEHOLD_PORT;\nconsole.log("{}");\n',
    "src/agent-adapters/codex-app-server/entrypoint.ts": 'export const home = process.env.CODEX_HOME;\nconsole.error("bridge failed");\nimport { execSync } from "node:child_process";\nexport const v = execSync("codex --version");\n',
    "src/app/daemon.ts": "export const api = process.env.HOUSEHOLD_TELEGRAM_API;\n",
    "src/cli/other.ts": "export const color = !process.env.NO_COLOR;\n",
    "web/env.ts": "export const mode = process.env.NODE_ENV;\n",
    "test/infra/env.test.ts": "export const on = process.env.E2E_MICROVM;\n",

    // house/no-console
    "src/app/logs.ts": 'console.log("a");\nconsole["warn"]("b");\nconsole.error?.("c");\n',
    "src/app/logs-bound.ts": [
      'import console from "node:console";',
      'import { warn as say } from "console";',
      'import * as c from "node:console";',
      'console.log("a");',
      'say("b");',
      'c.error("c");',
      'const { info } = await import("node:console");',
      'info("d");',
      "",
    ].join("\n"),
    "src/app/logs-ok.ts": [
      "export const sink = console.log;",
      'export function f(console: { log(s: string): void }) { console.log("x"); }',
      'export function g(events: { info(s: string): void }) { events.info("x"); }',
      "",
    ].join("\n"),
    "src/cli/print.ts": 'console.log("for the user");\n',
    "src/agent-adapters/codex-app-server/index.ts": 'console.log("in the daemon");\n',
    "web/log.ts": 'console.log("in the browser");\n',
    "test/app/logs.test.ts": 'console.log("in a test");\n',

    // house/cli-print
    "src/cli/loud.ts": [
      'console.log("a");',
      'process.stdout.write("b");',
      'process.stderr.write("c");',
      'import { error } from "node:console";',
      'error("d");',
      'console["info"]("e");',
      "",
    ].join("\n"),
    "src/cli/quiet.ts": [
      "export const tty = process.stdout.isTTY;",
      'export function f(process: { stdout: { write(s: string): void } }) { process.stdout.write("x"); }',
      'export function g(out: { write(s: string): void }) { out.write("y"); }',
      "",
    ].join("\n"),
    "src/cli/terminal.ts": 'process.stdout.write("a question");\nconsole.log("a coloured line");\n',
    "test/cli/loud.test.ts": 'console.log("in a test");\nprocess.stdout.write("x");\n',

    // house/no-any
    "src/core/any.ts": [
      "export const a = 1 as any;",
      "export function f(x: any): any[] { return [x]; }",
      "export type R = Record<string, any>;",
      "",
    ].join("\n"),
    "src/core/any-ok.ts": [
      "export const a = 1 as unknown as string;",
      "export type Company = { anyone: string };",
      "// any comment",
      'export const s = "any";',
      "",
    ].join("\n"),
    "web/any.tsx": "export const a = 1 as any;\n",
    "src/types.d.ts": "declare const loose: any;\n",
    "test/core/any.test.ts": "export const a = 1 as any;\n",
    "scripts/any.ts": "export const a = 1 as any;\n",

    // house/no-ts-directive
    "src/app/ts.ts": [
      "// @ts-ignore",
      'export const a: number = "x";',
      "/* @ts-expect-error */",
      'export const b: number = "y";',
      "/**",
      " * @ts-ignore",
      " */",
      "export const c = 1;",
      "/// @ts-nocheck",
      "",
    ].join("\n"),
    "src/app/ts-ok.ts": '// see the @ts-ignore docs\nexport const s = "@ts-ignore";\n// @ts-check\n',
    "test/app/ts.test.ts": "// @ts-ignore\nexport const a = 1;\n",

    // lint/inline-disable
    "src/app/disabled.ts": [
      "// oxlint-disable-next-line house/no-any",
      "export const a = 1 as any;",
      "export const b = 2; // eslint-disable-line",
      "/* eslint-disable house/no-any */",
      "export const c = 3 as any;",
      "/* eslint-enable house/no-any */",
      "//oxlint-disable-next-line no-debugger -- why",
      "debugger;",
      "/** eslint-disable-next-line */",
      "",
    ].join("\n"),
    "src/app/not-disabled.ts": '// not an eslint-disable comment\n// eslint-enable\nexport const s = "oxlint-disable";\n// eslint-disabled-thing\n',
    "test/app/disabled.test.ts": "// oxlint-disable-next-line no-debugger\ndebugger;\n",

    // house/plugin-ctx-only (and the daemon rules, which cover plugins too)
    "src/plugins/demo/daemon.ts": [
      'export const a = await fetch("https://example.com");',
      "setTimeout(() => {}, 10);",
      "const id = setInterval(() => {}, 10);",
      "Bun.serve({ port: 1, fetch: () => new Response() });",
      'Bun.spawn(["ls"]);',
      'export const f = Bun.file("/etc/hosts");',
      'await Bun.write("/tmp/x", "x");',
      "const { serve, connect } = Bun;",
      'export const g = await globalThis.fetch("https://example.com");',
      'export const w = new WebSocket("wss://example.com");',
      "export const env = process.env.HOME;",
      'console.log("x");',
      "Bun.$`ls`;",
      "export { id, serve, connect };",
      "",
    ].join("\n"),
    "src/plugins/demo/ok.ts": [
      "export function run(ctx: { timers: { timeout(fn: () => void, ms: number): void } }, fetch: (url: string) => Promise<unknown>) {",
      "  ctx.timers.timeout(() => {}, 10);",
      '  return fetch("https://example.com");',
      "}",
      "export const names = { fetch: 1, setTimeout: 2 };",
      "export const shadow = (Bun: { serve(): void }) => Bun.serve();",
      "export const hash = Bun.hash(\"x\");",
      "",
    ].join("\n"),
    "src/plugins/demo/reached.ts": [
      "const f = fetch;",
      'export const all = ["https://example.com"].map(fetch);',
      "const g = globalThis;",
      "g.setInterval(() => {}, 10);",
      "const B = Bun;",
      'B.file("/etc/hosts");',
      'await globalThis.Bun.write("/tmp/x", "x");',
      "await Bun.sql`select 1`;",
      "export const s3 = new Bun.S3Client();",
      "export const r = Bun.redis;",
      'await Bun.dns.lookup("example.com");',
      'export const files = new Bun.Glob("*").scanSync();',
      'export const w = new Worker("./w.ts");',
      "await Bun.sleep(10);",
      'export const sw = new SharedWorker("./w.ts");',
      'export const bc = new BroadcastChannel("x");',
      "export const xhr = new XMLHttpRequest();",
      'export const es = new EventSource("https://example.com");',
      'export const serve = Bun["serve"];',
      'await self.fetch("https://example.com");',
      "window.setTimeout(() => {}, 10);",
      'export const gf = globalThis["fetch"];',
      "const me = self;",
      "const { fetch: fx, structuredClone } = globalThis;",
      "const { hash, ...rest } = Bun;",
      'export const has = typeof setImmediate === "function";',
      "export const env = Bun.env;",
      "export const any = globalThis[name];",
      "export const opt = Bun?.spawn;",
      "process.exit(1);",
      'process.kill(process.pid, "SIGTERM");',
      'process.on("uncaughtException", () => {});',
      'export const bind = process.binding("fs");',
      'process.dlopen({ exports: {} }, "/tmp/x.node");',
      'process.chdir("/");',
      "export const p = process;",
      "globalThis.process.exit(1);",
      "self.process.abort();",
      'export const pe = process["exit"];',
      "const { argv, process: gp } = globalThis;",
      "exports.x = 1;",
      'export const outside = Function("return this")();',
      'export const e = eval("globalThis");',
      "export const F = Function;",
      "export const cast = fetch as unknown;",
      "export const sure = setTimeout!;",
      "export { f, B, me, fx, structuredClone, hash, rest, argv, gp };",
      "",
    ].join("\n"),
    "src/plugins/demo/pure.ts": [
      'export const h = new Bun.CryptoHasher("sha256").update("x").digest("hex");',
      'export const e = Bun.escapeHTML("<b>") + Bun.inspect({}) + Bun.stringWidth("x");',
      "export const same = Bun.deepEquals({}, {}) && Bun.nanoseconds() > 0;",
      'export const g = globalThis.Bun.hash("x");',
      "export const c = globalThis.structuredClone({ a: 1 });",
      'export const u = [new URL("https://example.com"), new Response("x"), crypto.randomUUID()];',
      "const { hash, escapeHTML } = Bun;",
      "type Fetch = typeof fetch;",
      "type Serve = typeof Bun.serve;",
      "export const timer = (ctx: { timers: { interval(fn: () => void, ms: number): void } }) => ctx.timers.interval(() => {}, 1);",
      "export class Client { fetch() { return 1; } setTimeout = 2; }",
      "export const o = { fetch: 1, Bun: 2, globalThis: 3 };",
      "export const m = new Client().fetch() + o.Bun + o.globalThis;",
      "export function inner(self: { fetch(): void }, Worker: string, fetch: () => void) { self.fetch(); fetch(); return Worker; }",
      "export function stop(process: { exit(code: number): void }, exports: Record<string, number>) { process.exit(0); return exports.x; }",
      "export const shown = { process: 1, exports: 2 };",
      "export function start(x: Worker, channels: { w?: Worker; b: BroadcastChannel[] }): BroadcastChannel { return channels.b[0] ?? (x as unknown as BroadcastChannel); }",
      "export interface Sockets { ws: WebSocket; open(url: string): EventSource; run: Function; timer: ReturnType<typeof setTimeout> }",
      "export type Pool = Map<string, Worker> | Array<SharedWorker> | { [key: string]: XMLHttpRequest };",
      "export class Holder implements Partial<Worker> { w: Worker | undefined; f?: typeof fetch; g = <T extends Worker>(t: T): T => t; }",
      "export const cast = (o: unknown) => o as Worker satisfies Worker;",
      "export type { Fetch, Serve };",
      "export { hash, escapeHTML };",
      "",
    ].join("\n"),
    "src/plugins/demo/daemon.test.ts": 'setTimeout(() => {}, 1);\nexport const a = await fetch("https://example.com");\n',
    "src/app/timers.ts": 'setTimeout(() => {}, 10);\nexport const a = await fetch("https://example.com");\n',
  };
  let hits: Hit[] = [];
  beforeAll(() => {
    hits = collectLintHits(tree(files));
  });
  const at = (file: string, rule?: string) => hits.filter((h) => h.file === file && (!rule || h.rule === rule)).map((h) => `${h.rule} ${h.line}`);

  test("no-blocking-child-process: every way to reach execSync, execFileSync, spawnSync or Bun.spawnSync in the daemon", () => {
    expect(at("src/app/blocking.ts")).toEqual([1, 1, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((line) => `house/no-blocking-child-process ${line}`));
    const message = hits.find((h) => h.file === "src/app/blocking.ts")!.detail;
    expect(message).toContain("blocks the event loop");
    expect(message).toContain("runCommand from src/infra/process.ts");
  });

  test("no-blocking-child-process: a module bound from a dynamic import, and Bun's own spawnSync imported from bun", () => {
    expect(at("src/app/blocking-bound.ts")).toEqual([2, 3, 4, 6].map((line) => `house/no-blocking-child-process ${line}`));
  });

  test("no-blocking-child-process: the message says what blocks in the daemon and in a bot's bridge", () => {
    const message = hits.find((h) => h.file === "src/agent-adapters/codex-app-server/entrypoint.ts" && h.rule === "house/no-blocking-child-process")!.detail;
    expect(message).toContain("in a bot's bridge inside its VM, the bot does");
    expect(message).toContain("Bun.spawn in the bridge");
  });

  test("no-blocking-child-process: async calls, type-only imports and look-alikes don't count; the CLI, tests and scripts are out of scope", () => {
    expect(at("src/app/async-process.ts")).toEqual([]);
    expect(at("src/cli/blocking.ts")).toEqual([]);
    expect(at("test/app/blocking.test.ts")).toEqual([]);
    expect(at("scripts/blocking.ts")).toEqual([]);
  });

  test("no-env-read: reads and writes of process.env, Bun.env and import.meta.env", () => {
    expect(at("src/infra/env.ts")).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 10].map((line) => `house/no-env-read ${line}`));
    const details = hits.filter((h) => h.file === "src/infra/env.ts").map((h) => h.detail);
    expect(details[0]).toContain("Reading process.env.HOUSEHOLD_A here");
    expect(details[0]).toContain("`env = process.env`, as resolvePaths in src/infra/paths.ts does");
    expect(details[2]).toContain("process.env[…]");
    expect(details[3]).toContain("process.env.HOME, USER");
  });

  test("no-env-read: the environment reached through node:process, process or bun imports", () => {
    expect(at("src/infra/env-bound.ts")).toEqual([4, 5, 6, 8].map((line) => `house/no-env-read ${line}`));
    expect(hits.find((h) => h.file === "src/infra/env-bound.ts" && h.line === 6)!.detail).toContain("Reading Bun.env.HOUSEHOLD_C");
  });

  test("no-env-read: the environment passed on whole, a shadowed process and a string don't count; entry points, web/ and tests are out of scope", () => {
    expect(at("src/infra/env-ok.ts")).toEqual([]);
    expect(at("src/cli/main.ts")).toEqual([]);
    expect(at("src/app/daemon.ts")).toEqual([]);
    expect(at("src/agent-adapters/codex-app-server/control.ts")).toEqual([]);
    expect(at("src/agent-adapters/codex-app-server/entrypoint.ts", "house/no-env-read")).toEqual([]);
    expect(at("test/infra/env.test.ts")).toEqual([]);
    expect(at("src/cli/other.ts")).toEqual(["house/no-env-read 1"]);
    // web/ is bundled with process.env.NODE_ENV defined (src/infra/web-bundle.ts): no environment to read there.
    expect(at("web/env.ts")).toEqual([]);
  });

  test("no-console: console calls in daemon code", () => {
    expect(at("src/app/logs.ts")).toEqual(["house/no-console 1", "house/no-console 2", "house/no-console 3"]);
    expect(at("src/agent-adapters/codex-app-server/index.ts")).toEqual(["house/no-console 1"]);
    expect(hits.find((h) => h.file === "src/app/logs.ts")!.detail).toContain("Report through the event log");
  });

  test("no-console: the console module imported whole, by name or dynamically", () => {
    expect(at("src/app/logs-bound.ts")).toEqual([4, 5, 6, 8].map((line) => `house/no-console ${line}`));
    expect(hits.find((h) => h.file === "src/app/logs-bound.ts" && h.line === 5)!.detail).toStartWith("console.warn in the daemon");
  });

  test("no-console: a reference, a shadowed console, the CLI, the bot's VM entry points, web/ and tests don't count", () => {
    expect(at("src/app/logs-ok.ts")).toEqual([]);
    expect(at("src/cli/print.ts")).toEqual([]);
    expect(at("src/agent-adapters/codex-app-server/entrypoint.ts", "house/no-console")).toEqual([]);
    expect(at("src/agent-adapters/codex-app-server/control.ts", "house/no-console")).toEqual([]);
    expect(at("web/log.ts")).toEqual([]);
    expect(at("test/app/logs.test.ts")).toEqual([]);
  });

  test("plugin-ctx-only: a plugin's network, timers, servers, processes, files and shell, as globals or on Bun", () => {
    expect(at("src/plugins/demo/daemon.ts", "house/plugin-ctx-only")).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 8, 9, 10, 11, 13].map((line) => `house/plugin-ctx-only ${line}`));
    const message = hits.find((h) => h.file === "src/plugins/demo/daemon.ts" && h.rule === "house/plugin-ctx-only")!.detail;
    expect(message).toStartWith("fetch in a plugin goes around what Household tracks for it");
    expect(message).toContain("ctx.timers for timers, ctx.net.listen for a listening port");
  });

  test("plugin-ctx-only: any reference to them, copied, passed, through a global object; every member of Bun but its pure helpers; process and exports whole", () => {
    expect(at("src/plugins/demo/reached.ts", "house/plugin-ctx-only")).toEqual(
      [1, 2, 3, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46]
        .map((line) => `house/plugin-ctx-only ${line}`),
    );
    const detail = (line: number) => hits.find((h) => h.file === "src/plugins/demo/reached.ts" && h.rule === "house/plugin-ctx-only" && h.line === line)!.detail;
    expect(detail(3)).toStartWith("globalThis used as a value in a plugin");
    expect(detail(5)).toStartWith("Bun used as a value in a plugin");
    expect(detail(7)).toStartWith("globalThis.Bun.write in a plugin");
    expect(detail(19)).toStartWith("Bun[…] in a plugin");
    expect(detail(24)).toStartWith("globalThis.fetch in a plugin");
    expect(detail(25)).toStartWith("Bun destructured with a computed key or a rest in a plugin");
    expect(detail(1)).toContain("Of Bun, only its pure helpers (Bun.hash, Bun.CryptoHasher");
    expect(detail(30)).toStartWith("process.exit in a plugin");
    expect(detail(36)).toStartWith("process used as a value in a plugin");
    expect(detail(37)).toStartWith("globalThis.process.exit in a plugin");
    expect(detail(38)).toStartWith("self.process.abort in a plugin");
    expect(detail(39)).toStartWith("process.exit in a plugin");
    expect(detail(40)).toStartWith("globalThis.process in a plugin");
    expect(detail(41)).toStartWith("exports.x in a plugin");
    expect(detail(1)).toContain("nothing of process is");
    expect(detail(42)).toStartWith("Function in a plugin");
    expect(detail(43)).toStartWith("eval in a plugin");
    expect(detail(45)).toStartWith("fetch in a plugin");
    expect(detail(1)).toContain("Nor does a plugin build code at run time (eval, Function)");
  });

  test("plugin-ctx-only: Bun's pure helpers, a global object's other members, types, shadowing names and property names don't count", () => {
    expect(at("src/plugins/demo/pure.ts")).toEqual([]);
  });

  test("plugin-ctx-only: the daemon's own rules hold in a plugin too (the environment, the console)", () => {
    expect(at("src/plugins/demo/daemon.ts", "house/no-env-read")).toEqual(["house/no-env-read 11"]);
    expect(at("src/plugins/demo/daemon.ts", "house/no-console")).toEqual(["house/no-console 12"]);
  });

  test("plugin-ctx-only: ctx, a parameter or binding of the same name, a property name and Bun's pure helpers don't count; tests and the rest of src don't", () => {
    expect(at("src/plugins/demo/ok.ts")).toEqual([]);
    expect(at("src/plugins/demo/daemon.test.ts")).toEqual([]);
    expect(at("src/app/timers.ts")).toEqual([]);
  });

  test("cli-print: console calls and process.stdout/stderr.write in the CLI, the console imported or not", () => {
    expect(at("src/cli/loud.ts")).toEqual([1, 2, 3, 5, 6].map((line) => `house/cli-print ${line}`));
    expect(hits.find((h) => h.file === "src/cli/loud.ts" && h.line === 2)!.detail).toStartWith("process.stdout.write prints straight to the owner's terminal");
    expect(hits.find((h) => h.file === "src/cli/loud.ts")!.detail).toContain("Print through src/cli/print.ts");
  });

  test("cli-print: print.ts and terminal.ts themselves, a stream read or shadowed, other writes and tests don't count", () => {
    expect(at("src/cli/print.ts")).toEqual([]);
    expect(at("src/cli/terminal.ts")).toEqual([]);
    expect(at("src/cli/quiet.ts")).toEqual([]);
    expect(at("test/cli/loud.test.ts")).toEqual([]);
  });

  test("no-any: every `any` type in src/ and web/", () => {
    expect(at("src/core/any.ts")).toEqual(["house/no-any 1", "house/no-any 2", "house/no-any 2", "house/no-any 3"]);
    expect(at("web/any.tsx")).toEqual(["house/no-any 1"]);
    expect(hits.find((h) => h.file === "web/any.tsx")!.detail).toContain("parse it with a zod schema");
  });

  test("no-any: `unknown`, words containing any, declarations, tests and scripts don't count", () => {
    expect(at("src/core/any-ok.ts")).toEqual([]);
    expect(at("src/types.d.ts")).toEqual([]);
    expect(at("test/core/any.test.ts")).toEqual([]);
    expect(at("scripts/any.ts")).toEqual([]);
  });

  test("no-ts-directive: @ts-ignore, @ts-expect-error and @ts-nocheck in line, block and doc comments", () => {
    expect(at("src/app/ts.ts")).toEqual(["house/no-ts-directive 1", "house/no-ts-directive 3", "house/no-ts-directive 5", "house/no-ts-directive 9"]);
    expect(hits.find((h) => h.file === "src/app/ts.ts")!.detail).toContain("@ts-ignore hides a type error");
  });

  test("no-ts-directive: a mention inside a comment or a string, @ts-check and tests don't count", () => {
    expect(at("src/app/ts-ok.ts")).toEqual([]);
    expect(at("test/app/ts.test.ts")).toEqual([]);
  });

  test("lint/inline-disable: each disable directive counts, in every linted file, and the hit it hides is gone", () => {
    // Line 9 is a superset: oxlint ignores a directive after `/**`, the count doesn't.
    expect(at("src/app/disabled.ts")).toEqual([1, 3, 4, 7, 9].map((line) => `${INLINE_DISABLE} ${line}`));
    expect(at("test/app/disabled.test.ts")).toEqual([`${INLINE_DISABLE} 1`]);
    expect(at("src/app/not-disabled.ts")).toEqual([]);
  });
});

describe("the lint ratchet", () => {
  test("a hit in a file without a baseline fails with its rule, the file and line, and the fix", () => {
    const root = tree({ "src/app/a.ts": 'export const x = 1;\nconsole.log("x");\n' });
    const { code, output } = runOxlintCheck([], root);
    expect(code).toBe(1);
    expect(output).toContain("Lint: these files have more hits than their baseline");
    expect(output).toContain("house/no-console: a Household rule (scripts/oxlint-plugin.mjs)");
    expect(output).toContain("src/app/a.ts: 1 (baseline 0)");
    expect(output).toContain("src/app/a.ts:2  console.log in the daemon");
  });

  test("built-in rules count the same way and point to their documentation", () => {
    const root = tree({ "test/a.test.ts": "debugger;\n" });
    const { code, output } = runOxlintCheck([], root);
    expect(code).toBe(1);
    expect(output).toContain("eslint/no-debugger: see https://oxc.rs/docs/guide/usage/linter/rules/eslint/no-debugger.html");
    expect(output).toContain("test/a.test.ts:1");
  });

  test("the baseline holds today's debt; more in the same file fails, a new file starts at 0", () => {
    const root = tree({ "src/app/a.ts": 'console.log("x");\n' });
    expect(runOxlintCheck(["--write"], root).code).toBe(1); // a first baseline raises counts from 0
    expect(runOxlintCheck(["--write", "--allow-increase"], root).code).toBe(0);
    expect(baseline(root)).toEqual({ "house/no-console": { "src/app/a.ts": 1 } });
    expect(runOxlintCheck([], root)).toEqual({ code: 0, output: expect.stringContaining("Lint: OK (house/no-console 1)") });

    write(root, "src/app/a.ts", 'console.log("x");\nconsole.log("y");\n');
    const worse = runOxlintCheck([], root);
    expect(worse.code).toBe(1);
    expect(worse.output).toContain("src/app/a.ts: 2 (baseline 1)");

    write(root, "src/app/a.ts", 'console.log("x");\n');
    write(root, "src/app/b.ts", 'console.log("x");\n');
    expect(runOxlintCheck([], root).output).toContain("src/app/b.ts: 1 (baseline 0)");
  });

  test("an improvement fails until --write locks it in; a rule that stopped reporting drops out", () => {
    const root = tree({ "src/app/a.ts": 'console.log("x");\nexport const a = 1 as any;\n' });
    runOxlintCheck(["--write", "--allow-increase"], root);
    write(root, LINT_BASELINE, JSON.stringify({ rules: { ...baseline(root), "eslint/no-retired-rule": { "src/app/a.ts": 2 } } }));
    write(root, "src/app/a.ts", "export const a = 1 as any;\n");
    const better = runOxlintCheck([], root);
    expect(better.code).toBe(1);
    expect(better.output).toContain("Lint: these files improved. Lock it in with `bun scripts/lint.ts --write`");
    expect(better.output).toContain("house/no-console  src/app/a.ts: 0 (baseline 1)");
    expect(better.output).toContain("eslint/no-retired-rule  src/app/a.ts: 0 (baseline 2)");
    expect(runOxlintCheck(["--write"], root).code).toBe(0);
    expect(baseline(root)).toEqual({ "house/no-any": { "src/app/a.ts": 1 } });
    expect(runOxlintCheck([], root).code).toBe(0);
  });

  test("--write refuses higher counts unless told they are moved code", () => {
    const root = tree({ "src/app/a.ts": "export const a = 1;\n" });
    expect(runOxlintCheck(["--write"], root).code).toBe(0);
    write(root, "src/app/a.ts", "// eslint-disable-next-line no-debugger\nexport const a = 1;\n");
    const refused = runOxlintCheck(["--write"], root);
    expect(refused.code).toBe(1);
    expect(refused.output).toContain("Lint: not writing the baseline");
    expect(refused.output).toContain("lint/inline-disable: An inline disable comment hides a hit");
    const raised = runOxlintCheck(["--write", "--allow-increase"], root);
    expect(raised.code).toBe(0);
    expect(raised.output).toContain("lint/inline-disable  src/app/a.ts: 0 -> 1");
  });

  test("--list prints every hit in file and line order", () => {
    const root = tree({ "src/app/b.ts": 'console.log("b");\n', "src/app/a.ts": 'export const x = 1;\nconsole.log("a");\nconsole.log("a2");\n' });
    const { output } = runOxlintCheck(["--list"], root);
    expect(output).toContain("house/no-console (3)\n  src/app/a.ts:2  console.log");
    expect(output.indexOf("src/app/a.ts:3")).toBeLessThan(output.indexOf("src/app/b.ts:1"));
  });

  test("a root reached through a symlink gets the same overrides (oxlint would otherwise apply none of them)", () => {
    const root = tree({ "src/app/a.ts": 'console.log("x");\n' });
    const link = join(tempDir(), "link");
    symlinkSync(root, link);
    expect(collectLintHits(link).map((h) => `${h.rule} ${h.file}:${h.line}`)).toEqual(["house/no-console src/app/a.ts:1"]);
  });

  test("a file oxlint cannot parse stops the check with its name; it is never counted away", () => {
    const { code, output } = runOxlintCheck([], tree({ "src/app/x.ts": "const = ;\n" }));
    expect(code).toBe(1);
    expect(output).toContain("Lint: cannot check.\noxlint could not check these files:\nsrc/app/x.ts:1:");
  });

  test("a crashing plugin rule stops the check", () => {
    const root = tree({ "src/app/x.ts": "export const a = 1;\n" });
    write(root, PLUGIN, 'export default { meta: { name: "house" }, rules: { "no-any": { create() { return { Program() { throw new Error("kaboom"); } }; } } } };\n');
    const config = JSON.parse(readFileSync(join(root, LINT_CONFIG), "utf8"));
    config.overrides = [{ files: ["src/**"], rules: { "house/no-any": "error" } }];
    write(root, LINT_CONFIG, JSON.stringify(config));
    const { code, output } = runOxlintCheck([], root);
    expect(code).toBe(1);
    expect(output).toContain("oxlint could not check these files:\nsrc/app/x.ts:1: Error running JS plugin.");
    expect(output).toContain("kaboom");
  });

  test("oxlint's report is read strictly: an abnormal exit or a report out of shape stops the check", () => {
    const diagnostic = { message: "m", code: "eslint(no-debugger)", severity: "error", filename: "src/a.ts", labels: [{ span: { line: 3 } }] };
    const report = (diagnostics: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ diagnostics, number_of_files: 1, number_of_rules: 1, ...extra });
    const run = (code: number | null, stdout: string, signal?: string) => ({ code, signal, stdout, stderr: "" });
    expect(oxlintDiagnostics(run(1, report([diagnostic])))).toEqual([{ message: "m", severity: "error", code: "eslint(no-debugger)", help: undefined, filename: "src/a.ts", line: 3 }]);
    expect(oxlintDiagnostics(run(0, report([]))).length).toBe(0);
    // A killed run is a failure, whatever it printed.
    expect(() => oxlintDiagnostics(run(null, report([diagnostic]), "SIGKILL"))).toThrow("oxlint did not finish (oxlint killed by SIGKILL)");
    expect(() => oxlintDiagnostics(run(2, report([diagnostic])))).toThrow("oxlint failed (oxlint exited with 2)");
    // Exit 1 needs an error; exit 0 needs no diagnostics.
    expect(() => oxlintDiagnostics(run(1, report([])))).toThrow("oxlint failed");
    expect(() => oxlintDiagnostics(run(0, report([diagnostic])))).toThrow("oxlint failed (oxlint exited with 0)");
    // Every rule is an error: a warning means the config broke that, and stops the check.
    expect(() => oxlintDiagnostics(run(0, report([{ ...diagnostic, severity: "warning" }])))).toThrow('eslint(no-debugger) reports as a warning (src/a.ts): every rule in .oxlintrc.json is an error');
    expect(() => oxlintDiagnostics(run(1, report([{ ...diagnostic, severity: "advice" }])))).toThrow('diagnostic 0\'s severity "advice"');
    expect(() => oxlintDiagnostics(run(1, report([{ ...diagnostic, severity: undefined }])))).toThrow("diagnostic 0's severity undefined");
    expect(() => oxlintDiagnostics(run(1, "{ cut sho"))).toThrow("oxlint did not lint");
    expect(() => oxlintDiagnostics(run(1, JSON.stringify({ diagnostics: [diagnostic] })))).toThrow("no file or rule count");
    expect(() => oxlintDiagnostics(run(1, report([{ ...diagnostic, filename: "" }])))).toThrow("diagnostic 0");
    expect(() => oxlintDiagnostics(run(1, report([{ ...diagnostic, code: 7 }])))).toThrow("diagnostic 0");
    expect(() => oxlintDiagnostics(run(1, report([{ ...diagnostic, labels: [{ span: { line: 0 } }] }])))).toThrow("diagnostic 0's labels");
    expect(() => oxlintDiagnostics(run(1, report([{ ...diagnostic, labels: undefined }])))).toThrow("diagnostic 0's labels");
  });

  test("the repository's config sets every rule to error or off, so no hit is a warning", () => {
    const levels: unknown[] = [];
    const collect = (rules: Record<string, unknown> = {}) => Object.values(rules).forEach((v) => levels.push(Array.isArray(v) ? v[0] : v));
    const config = JSON.parse(readFileSync(join(REPO, LINT_CONFIG), "utf8"));
    collect(config.rules);
    for (const o of config.overrides ?? []) collect(o.rules);
    Object.values(config.categories ?? {}).forEach((v) => levels.push(v));
    expect(levels.length).toBeGreaterThan(10);
    expect([...new Set(levels)].sort()).toEqual(["error", "off"]);
  });

  test("a rule set to warn stops the check instead of being counted quietly", () => {
    const root = tree({ "src/app/a.ts": "debugger;\n" });
    write(root, LINT_CONFIG, JSON.stringify({ rules: { "eslint/no-debugger": "warn" } }));
    const { code, output } = runOxlintCheck([], root);
    expect(code).toBe(1);
    expect(output).toContain("Lint: cannot check.\neslint(no-debugger) reports as a warning");
  });

  test("a missing or broken config stops the check with what oxlint said", () => {
    const missing = tree({ "src/app/x.ts": "export const a = 1;\n" });
    rmSync(join(missing, LINT_CONFIG));
    expect(runOxlintCheck([], missing).output).toContain(`Lint: cannot check.\n${LINT_CONFIG} is missing`);

    const broken = tree({ "src/app/x.ts": "export const a = 1;\n", [LINT_CONFIG]: '{ "rules": { "nope/x": "error" } }' });
    const { code, output } = runOxlintCheck([], broken);
    expect(code).toBe(1);
    expect(output).toContain("oxlint did not lint");
    expect(output).toContain("Plugin 'nope' not found");
  });

  test.each([
    ["{ not json", "not a valid baseline"],
    ['{"rules": {"no-plugin-prefix": {}}}', 'unknown rule "no-plugin-prefix"'],
    ['{"rules": {"house/no any": {}}}', 'unknown rule "house/no any"'],
    ['{"rules": {"house/no-any": {"../a.ts": 1}}}', '"../a.ts" is not a relative repository path'],
    ['{"rules": {"house/no-any": {"src/a.ts": -1}}}', "src/a.ts has -1, not a count"],
    ['{"extra": 1}', 'unknown key "extra"'],
  ])("a malformed baseline fails clearly: %s", (content, message) => {
    const { code, output } = runOxlintCheck([], tree({ "src/app/a.ts": "export const a = 1;\n", [LINT_BASELINE]: content }));
    expect(code).toBe(1);
    expect(output).toContain(`${LINT_BASELINE} is not a valid baseline`);
    expect(output).toContain(message);
    expect(output).toContain("bun scripts/lint.ts --write --allow-increase");
  });

  test("--write writes both baselines or neither: a malformed repo-rules baseline leaves the lint baseline as it was", () => {
    const root = tree({ "src/app/a.ts": 'console.log("x");\n', [RULES_BASELINE]: "{ not json" });
    const { code, output } = runLint(["--write", "--allow-increase"], root);
    expect(code).toBe(1);
    expect(output).toContain("Repo rules: cannot check.");
    expect(output).toContain("Baseline not written: the other check cannot write its own.");
    expect(existsSync(join(root, LINT_BASELINE))).toBe(false);
    expect(readFileSync(join(root, RULES_BASELINE), "utf8")).toBe("{ not json");
  });

  test("--write writes neither when one check's counts went up without --allow-increase", () => {
    const root = tree({ "src/app/a.ts": 'console.log("a");\nexport const a = 1;\n' });
    expect(runLint(["--write", "--allow-increase"], root).code).toBe(0);
    const before = readFileSync(join(root, LINT_BASELINE), "utf8");
    // Lint improves (its baseline would be rewritten); the repo rules get worse (module-mutable-state).
    write(root, "src/app/a.ts", "export let a = 1;\n");
    const { code, output } = runLint(["--write"], root);
    expect(code).toBe(1);
    expect(output).toContain("Repo rules: not writing the baseline");
    expect(output).toContain("Baseline not written");
    expect(readFileSync(join(root, LINT_BASELINE), "utf8")).toBe(before);
    expect(baseline(root)).toEqual({ "house/no-console": { "src/app/a.ts": 1 } });
  });

  test("--write is atomic across both files: when the second rename fails, the first baseline gets its old text back", () => {
    const root = tree({ "src/app/a.ts": 'console.log("a");\nexport let n = 0;\n' });
    expect(runLint(["--write", "--allow-increase"], root).code).toBe(0);
    const lintBefore = readFileSync(join(root, LINT_BASELINE), "utf8");
    const rulesBefore = readFileSync(join(root, RULES_BASELINE), "utf8");
    write(root, "src/app/a.ts", "export const n = 0;\n"); // both improve, so both baselines would change
    const failing: WriteOps = { ...FS_OPS, rename: (from, to) => {
      if (to.endsWith(RULES_BASELINE)) throw Object.assign(new Error(`EACCES: permission denied, rename '${to}'`), { code: "EACCES" });
      FS_OPS.rename(from, to);
    } };
    const { code, output } = runLint(["--write"], root, failing);
    expect(code).toBe(1);
    expect(output).toContain("Lint: wrote neither baseline: EACCES: permission denied");
    expect(readFileSync(join(root, LINT_BASELINE), "utf8")).toBe(lintBefore);
    expect(readFileSync(join(root, RULES_BASELINE), "utf8")).toBe(rulesBefore);
    expect(readdirSync(join(root, "scripts")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(runLint(["--write"], root).code).toBe(0); // and with working writes, both go in
    expect(baseline(root)).toEqual({});
  });

  test("the second rename and a temporary file's removal both fail: the first baseline is restored, and the leftover is named", () => {
    const root = tree({ "src/app/a.ts": 'console.log("a");\nexport let n = 0;\n' });
    expect(runLint(["--write", "--allow-increase"], root).code).toBe(0);
    const lintBefore = readFileSync(join(root, LINT_BASELINE), "utf8");
    const rulesBefore = readFileSync(join(root, RULES_BASELINE), "utf8");
    write(root, "src/app/a.ts", "export const n = 0;\n");
    const failing: WriteOps = {
      ...FS_OPS,
      rename: (from, to) => {
        if (to.endsWith(RULES_BASELINE)) throw new Error("EACCES: permission denied");
        FS_OPS.rename(from, to);
      },
      remove: (path) => {
        if (path.endsWith(".tmp") && path.includes("repo-rules-baseline")) throw new Error("EPERM");
        FS_OPS.remove(path);
      },
    };
    const { code, output } = runLint(["--write"], root, failing);
    expect(code).toBe(1);
    expect(output).toContain("Lint: wrote neither baseline: EACCES: permission denied");
    expect(output).toMatch(/Lint: warning: could not remove the temporary file \S*repo-rules-baseline\.json\.[\w-]+\.tmp; delete it\./);
    expect(readFileSync(join(root, LINT_BASELINE), "utf8")).toBe(lintBefore);
    expect(readFileSync(join(root, RULES_BASELINE), "utf8")).toBe(rulesBefore);
    expect(readdirSync(join(root, "scripts")).filter((f) => f.endsWith(".tmp"))).toEqual([expect.stringMatching(/^repo-rules-baseline\.json\./)]);
  });

  test("when the restore fails too, the output says which baseline still has the new text, never \"wrote neither\"", () => {
    const root = tree({ "src/app/a.ts": 'console.log("a");\nexport let n = 0;\n' });
    expect(runLint(["--write", "--allow-increase"], root).code).toBe(0);
    const lintBefore = readFileSync(join(root, LINT_BASELINE), "utf8");
    write(root, "src/app/a.ts", "export const n = 0;\n");
    const failing: WriteOps = { ...FS_OPS, rename: (from, to) => {
      if (to.endsWith(RULES_BASELINE) || from.endsWith(".restore.tmp")) throw new Error("EACCES: permission denied");
      FS_OPS.rename(from, to);
    } };
    const { code, output } = runLint(["--write"], root, failing);
    expect(code).toBe(1);
    expect(output).not.toContain("wrote neither");
    expect(output).toContain(`Lint: the write failed (EACCES: permission denied) and could not be undone:\n  ${join(root, LINT_BASELINE)} still has the new text; the previous text is in `);
    expect(baseline(root)).toEqual({}); // the new lint baseline is in place
    // The restore file is the only copy of the previous text: kept, named, and holding exactly the old baseline.
    const kept = readdirSync(join(root, "scripts")).filter((f) => f.endsWith(".tmp"));
    expect(kept).toEqual([expect.stringMatching(/^lint-baseline\.json\.[\w-]+\.restore\.tmp$/)]);
    expect(output).toContain(`the previous text is in ${join(root, "scripts", kept[0]!)}: move it back over ${join(root, LINT_BASELINE)}.`);
    expect(readFileSync(join(root, "scripts", kept[0]!), "utf8")).toBe(lintBefore);
  });

  test("writeAll removes a file it created when a later write fails, and leaves no temporary files", () => {
    const dir = tempDir();
    write(dir, "b.json", "old b");
    const failing: WriteOps = { ...FS_OPS, rename: (from, to) => {
      if (to.endsWith("b.json")) throw new Error("read-only");
      FS_OPS.rename(from, to);
    } };
    expect(() => writeAll([{ path: join(dir, "a.json"), text: "new a" }, { path: join(dir, "b.json"), text: "new b" }], failing)).toThrow("read-only");
    expect(readdirSync(dir)).toEqual(["b.json"]);
    expect(readFileSync(join(dir, "b.json"), "utf8")).toBe("old b");
  });

  test("--only=oxlint or --only=rules runs and writes only that check", () => {
    const root = tree({ "src/app/a.ts": 'console.log("x");\nexport let n = 0;\n' });
    const oxlintOnly = runLint(["--only=oxlint", "--write", "--allow-increase"], root);
    expect(oxlintOnly.code).toBe(0);
    expect(oxlintOnly.output).not.toContain("Repo rules");
    expect(baseline(root)).toEqual({ "house/no-console": { "src/app/a.ts": 1 } });
    expect(existsSync(join(root, RULES_BASELINE))).toBe(false);
    const rulesOnly = runLint(["--only=rules"], root);
    expect(rulesOnly.code).toBe(1);
    expect(rulesOnly.output).toStartWith("Repo rules: these files have more hits");
    expect(runLint(["--only=oxlint"], root).code).toBe(0);
    expect(runLint(["--only=eslint"], root)).toEqual({ code: 2, output: expect.stringContaining("--only takes one of: oxlint, rules") });
    expect(runLint(["--only=oxlint", "--only=rules"], root).code).toBe(2);
  });

  test("bun run lint runs oxlint and the repo rules with the same arguments; unknown arguments are refused", () => {
    const root = tree({ "src/app/a.ts": 'console.log("x");\nexport let n = 0;\n' });
    const first = runLint([], root);
    expect(first.code).toBe(1);
    expect(first.output).toContain("Lint: these files have more hits");
    expect(first.output).toContain("Repo rules: these files have more hits");
    expect(runLint(["--write", "--allow-increase"], root).code).toBe(0);
    const ok = runLint([], root);
    expect(ok.code).toBe(0);
    expect(ok.output).toContain("Lint: OK (house/no-console 1)");
    expect(ok.output).toContain("Repo rules: OK (");
    expect(runLint(["--wirte"], root).code).toBe(2);
  });
});

