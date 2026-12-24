import { afterEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homesRoot, homeVolume } from "../../src/app/homes";
import { pluginsDir, RESTART_WORDS } from "../../src/app/plugin-host";
import type { SenderRef } from "../../src/core/channel";
import type { PluginLib } from "../../src/core/plugin";
import { tempDir } from "../helpers";
import { FIXTURE } from "./household-fixture";
import { A, B, GUEST, OWNER, baseline, bundledBut, fixturePlugin, gateFixture, localPlugin, pilotCopy, unspy, type Gate } from "./plugins-gate-fixture";

/*
 * The step-3 gate (p3-design.md §10), what `house plugin add` lets in, on the gate's seed (plugins-gate-fixture.ts): the
 * local folder row's own cases (a changed copy, a change of code while Household runs, a source a bot can write, a
 * source changed between the preview and the confirmation), the import scan (H2) as the running Household refuses a
 * folder, and names a local plugin may not take (H1).
 */

afterEach(unspy);

type Added = { status: number; body: { error?: string; preview?: { nonce: string; digest: string }; installed?: { id: string } } };

/** `house plugin add <folder>` (over the control socket): the preview's answer. */
const preview = async (g: Gate, folder: string, override = false) => (await g.api("POST", "/api/plugins", { folder, ...(override ? { override } : {}) }))! as Added;
/** The preview confirmed by its digest: the answer. */
const confirm = async (g: Gate, shown: Added) => (await g.api("POST", "/api/plugins", { nonce: shown.body.preview!.nonce, confirm: shown.body.preview!.digest }))! as Added;
/** Added and confirmed, as an owner does; the copy's record. */
async function added(g: Gate, folder: string, override = false): Promise<Added> {
  const shown = await preview(g, folder, override);
  expect([shown.status, shown.body.error]).toEqual([200, undefined]);
  return confirm(g, shown);
}

test("the local folder: a copy changed since it was added is failed, with no fallback to Household's own; a change of code while Household runs asks for a restart; a source a bot can write is refused; what installs is the copy the preview showed", async () => {
  const g = await gateFixture();
  const shared = tempDir();
  await g.config.putVolume(FIXTURE.house, "shared", { path: shared, access: "write", bots: [A] }, { create: true });
  const { daemon } = await baseline(g);
  let running = daemon;
  try {
    // A source inside a folder a bot can write (a read-write volume of A's), or inside the bots' homes: refused,
    // nothing installed.
    const plant = (into: string) => {
      const planted = join(into, "plugin");
      mkdirSync(planted, { recursive: true });
      const made = localPlugin("notes", "export const activate = () => undefined;\n");
      for (const file of ["package.json", "daemon.ts"]) writeFileSync(join(planted, file), readFileSync(join(made, file)));
      return planted;
    };
    const inVolume = await preview(g, plant(shared));
    expect([inVolume.status, inVolume.body.error]).toEqual([400, "a bot can write this folder: copy the plugin somewhere only you can write"]);
    const home = join(homesRoot(g.paths), homeVolume(FIXTURE.house, A));
    const inHome = await preview(g, plant(home));
    expect([inHome.status, inHome.body.error]).toEqual([400, "that folder holds bots' homes: copy the plugin somewhere only you can write"]);
    expect(existsSync(join(pluginsDir(g.paths.stateDir), "notes"))).toBe(false);
    // Changed between the preview and the confirmation: the copy the preview showed is what installs.
    const source = localPlugin("notes", "export const activate = () => undefined; // as previewed\n");
    const shown = await preview(g, source);
    writeFileSync(join(source, "daemon.ts"), "export const activate = () => { throw new Error('swapped'); };\n");
    expect((await confirm(g, shown)).body).toMatchObject({ installed: { id: "notes" } });
    expect(readFileSync(join(pluginsDir(g.paths.stateDir), "notes", "daemon.ts"), "utf8")).toBe("export const activate = () => undefined; // as previewed\n");
    expect((await g.api("POST", "/api/plugins/notes/enable", {}))!.body).toMatchObject({ plugin: { state: "active" } });

    // Memory as a local copy (--override, Household's own turned off first), on from the next start.
    expect((await g.api("POST", "/api/plugins/memory/disable", {}))!.status).toBe(200);
    await added(g, pilotCopy("memory"), true);
    await g.config.setPlugin("memory", { enabled: true });
    await running.stop();
    running = await g.start();
    expect(await g.plugins()).toMatchObject({ memory: "active", notes: "active" });
    expect((await g.memoryTools(A)).length).toBe(6);
    // Its code changed while Household runs (removed, added again changed, turned on): a restart is asked for, and the
    // code it loaded is not run again meanwhile.
    expect((await g.api("POST", "/api/plugins/notes/disable", {}))!.status).toBe(200);
    const changed = localPlugin("notes", "export const activate = () => undefined; // the second version\n");
    await added(g, changed);
    const again = (await g.api("POST", "/api/plugins/notes/enable", {}))!;
    expect(again.body).toMatchObject({ done: "waits for a restart", plugin: { enabled: true, state: "failed", reason: RESTART_WORDS } });
    // A copy changed by hand since it was added: failed at the next start, and Household's own memory does not stand in.
    appendFileSync(join(pluginsDir(g.paths.stateDir), "memory", "tools.ts"), "\n// changed by hand\n");
    await running.stop();
    running = await g.start();
    expect((await g.plugins()).memory).toBe("failed: changed since added: run `house plugin add` again");
    expect([await g.memoryTools(A), await g.memoryTools(B)]).toEqual([[], []]);
    expect((await g.api("GET", `/api/houses/${FIXTURE.house}/pets/${A}/plugins/memory/entries`))!.status).toBe(409);
  } finally {
    await running.stop();
  }
}, 60_000);

/** A plugin folder whose daemon.ts is `code` (more files in `files`, its manifest's household field changed by `household`). */
const folder = (code: string, files: Record<string, string> = {}, household: Record<string, unknown> = {}) => localPlugin("probe", code, household, files);

test("the import scan (H2): the running Household refuses each, by file and line, and nothing of it is installed or loaded", async () => {
  const g = await gateFixture();
  const loads: string[] = [];
  const { daemon } = await baseline(g, { plugins: { loader: async (load) => { loads.push(load.folder); throw new Error("nothing loads"); } } });
  const cases: [string, string, string][] = [
    ["a bare import", 'import pad from "left-pad";\nexport const activate = () => void pad;\n', 'daemon.ts:1: "left-pad": a package import is not allowed'],
    ["../ escaping its folder", 'import "../outside.ts";\nexport const activate = () => undefined;\n', 'daemon.ts:1: "../outside.ts": it reaches outside'],
    ["an absolute path", 'import "/etc/hosts.ts";\nexport const activate = () => undefined;\n', 'an absolute path is not allowed'],
    ["#imports", 'import x from "#x";\nexport const activate = () => void x;\n', 'daemon.ts:1: "#x": package imports'],
    ["a relative import without its extension", 'import { lib } from "./lib";\nexport const activate = () => void lib;\n', 'daemon.ts:1: "./lib": a relative import names its file with its extension'],
    ["a folder", 'import "./lib/";\nexport const activate = () => undefined;\n', "daemon.ts:1"],
    ["a computed import()", 'const name = "./x.ts";\nexport const activate = () => void import(name);\n', "daemon.ts:2: a computed import() is not allowed"],
    ["require", 'const fs = require("node:fs");\nexport const activate = () => void fs;\n', "daemon.ts:1: require() is not allowed"],
    ["import.meta.require", 'export const activate = () => void import.meta.require("fs");\n', "daemon.ts:1: require() is not allowed"], // import.meta.require is require() to the scan,
    ["Bun.plugin", "Bun.plugin({ name: 'x', setup() {} });\nexport const activate = () => undefined;\n", "daemon.ts:1: Bun.plugin is not allowed"],
  ];
  const files: [string, Record<string, string>, string][] = [
    ["a .cjs file", { "x.cjs": "module.exports = {};\n" }, "x.cjs: a CommonJS file (.cjs)"],
    ["a .cts file", { "x.cts": "export {};\n" }, "x.cts: a CommonJS file (.cts)"],
    ["a .mts file", { "x.mts": "export {};\n" }, "x.mts: a .mts file"],
    ["a .jsx file", { "x.jsx": "export {};\n" }, "x.jsx: a .jsx file"],
    ["a tsconfig.json with paths", { "tsconfig.json": '{"compilerOptions":{"paths":{"x":["/etc"]}}}' }, "tsconfig.json: a tsconfig.json"],
    ["a bunfig.toml", { "bunfig.toml": "[install]\nauto = \"force\"\n" }, "bunfig.toml: a bunfig.toml"],
    ["a native addon", { "x.node": "not really" }, "x.node: a native addon"],
    ["a nested package.json", { "lib/package.json": "{}" }, "lib/package.json: a package.json inside"],
  ];
  try {
    for (const [what, code, words] of cases) {
      const answer = await preview(g, folder(code));
      expect([what, answer.status, answer.body.error]).toEqual([what, 400, expect.stringContaining(words)]);
    }
    for (const [what, more, words] of files) {
      const answer = await preview(g, folder("export const activate = () => undefined;\n", more));
      expect([what, answer.status, answer.body.error]).toEqual([what, 400, expect.stringContaining(words)]);
    }
    // Its engines: a range Household cannot read, or one wider than a minor for a messenger (its contract not frozen yet).
    for (const [engines, words] of [["banana", "engines.household is not a version range Household reads"], [">=0.0.0", "a messenger plugin's engines.household must stay within one minor version"]] as const) {
      const bad = folder("export const describe = () => ({}); export const activate = () => undefined;\n", {}, { grants: ["messenger"], provides: { platforms: ["probe"], channelKinds: ["probe-room"] } });
      writeFileSync(join(bad, "package.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(bad, "package.json"), "utf8")) as object, engines: { household: engines } }));
      const refusedEngines = await preview(g, bad);
      expect([engines, refusedEngines.status, refusedEngines.body.error]).toEqual([engines, 400, expect.stringContaining(words)]);
    }
    // An `exports` key in its package.json: refused as its manifest.
    const exported = folder("export const activate = () => undefined;\n");
    const manifest = JSON.parse(readFileSync(join(exported, "package.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(exported, "package.json"), JSON.stringify({ ...manifest, exports: { ".": "./daemon.ts" } }));
    const answer = await preview(g, exported);
    expect([answer.status, answer.body.error]).toEqual([400, expect.stringContaining("exports")]);
    // None installed, none loaded.
    expect(existsSync(join(pluginsDir(g.paths.stateDir), "probe"))).toBe(false);
    expect(Object.keys(await g.plugins()).sort()).toEqual(["http-channel", "memory"]);
    expect(loads).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("names (H1): a local plugin claiming the platform http while the HTTP channel is off is failed and http owners still trust nobody; a plugin's platform with an implicit owner, or its kind built in, is failed", async () => {
  const g = await gateFixture();
  await g.config.setPlugin("http-channel", { enabled: false });
  /** A messenger on its own platform `name`, kind `<name>-room`, whose spec claims an implicit owner or to be built in. */
  const claiming = (name: string, spec: { implicitOwner?: string; builtin?: true }) => fixturePlugin(name, {
    describe: (lib: PluginLib) => ({
      messenger: {
        platforms: [{ platform: name, label: name, icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "id" }, valid: () => true, ...(spec.implicitOwner ? { implicitOwner: spec.implicitOwner } : {}) }],
        kinds: [{ spec: { kind: `${name}-room`, platform: name, audience: "private", label: "Room", description: "A room", chat: { key: "chat", label: "Room" }, fields: [], ...(spec.builtin ? { builtin: true } : {}) }, schema: lib.z.strictObject({ chat: lib.z.string() }), checks: {} }],
      },
    }),
  }, { grants: ["messenger"], provides: { platforms: [name], channelKinds: [`${name}-room`] } });
  const implicit = claiming("implicit", { implicitOwner: "admin" });
  const builtin = claiming("builtin", { builtin: true });
  let running = await g.start({ plugins: { bundled: [...bundledBut(), implicit, builtin] } });
  try {
    expect(await g.plugins()).toMatchObject({ "http-channel": "disabled", implicit: "failed: its platform implicit may not have an implicit owner", builtin: "failed: its kind builtin-room may not be built in" });
    // A local plugin that says it is the platform http, while the HTTP channel is off.
    const claimer = localPlugin("claimer", [
      "export const describe = (lib) => ({ messenger: { platforms: [{ platform: \"http\", label: \"HTTP\", icon: { viewBox: \"0 0 1 1\", d: \"\" }, ownerId: { label: \"path\" }, valid: () => true }], kinds: [{ spec: { kind: \"claimed-endpoint\", platform: \"http\", audience: \"private\", label: \"Claimed\", description: \"Claimed\", chat: { key: \"chat\", label: \"Path\" }, fields: [] }, schema: lib.z.strictObject({ chat: lib.z.string() }), checks: {} }] } });",
      "export const activate = () => ({ messenger: { reconcile: () => new Map() } });",
      "",
    ].join("\n"), { grants: ["messenger"], provides: { platforms: ["http"], channelKinds: ["claimed-endpoint"] } });
    // Refused at its preview: the name is the HTTP channel's, installed though off (and so it would be failed at a start).
    expect(await preview(g, claimer)).toEqual({ status: 400, body: { error: "refused: the platform http is plugin HTTP channel's (installed, on or off)" } });
    // Whoever goes by the endpoint's caller's name is no owner: the guest stays a guest, the owner the owner.
    expect(await g.sayInChat("fake.user.homepod" as SenderRef, "the HomePod, by name")).toBe("guest");
    expect(await g.sayInChat(GUEST, "a guest")).toBe("guest");
    expect(await g.sayInChat(OWNER, "the owner")).toBe("owner");
  } finally {
    await running.stop();
  }
}, 60_000);
