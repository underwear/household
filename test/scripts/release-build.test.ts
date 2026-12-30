import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { copyPluginSkills, RELEASE_BUILD_ENV, releaseBuildArgv } from "../../scripts/release-build-flags";
import { bundledGuestRoot } from "../../src/app/plugins";
import { missingFromBinary, scoutLockDigests } from "../../scripts/image-lock";
import { formatScoutImageLock, parseScoutImageLock, scoutLockProblem } from "../../src/core/scout-image-lock";
import { formatImageLock, parseImageLock } from "../../src/core/image-lock";
import { tempDir } from "../helpers";
import { statSync, symlinkSync } from "node:fs";
import { archiveProblems, checkReleaseArchive, packRelease } from "../../scripts/release-build-flags";

const REPO = join(import.meta.dir, "../..");
const inputs = (metafile: string) => Object.keys(JSON.parse(readFileSync(metafile, "utf8")).inputs as Record<string, unknown>);

test("the release compiles house in production mode with no development builds of its packages", () => {
  const out = tempDir();
  const argv = releaseBuildArgv({ target: "bun", googleSecret: "", outfile: join(out, "house"), metafile: join(out, "meta.json") });
  expect(argv).toContain("--compile");
  expect(argv).toContain("--production");
  expect(RELEASE_BUILD_ENV.NODE_ENV).toBe("production");
  // The environment the release sets: this test runs under NODE_ENV=test, which alone would bring them back.
  const result = Bun.spawnSync(argv, { cwd: REPO, env: { ...process.env, ...RELEASE_BUILD_ENV }, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).toBe(0);
  expect(existsSync(join(out, "house"))).toBe(true);
  expect(inputs(join(out, "meta.json"))).toContain("src/cli/main.ts");
  expect(inputs(join(out, "meta.json")).filter((path) => /\/dev\/|\/development\.js$/.test(path))).toEqual([]);
  // The Claude Code plugin's daemon code is in it; its image folder (guest files: its Dockerfile's sentinel) is not
  // (p6-design.md §3.3): a release pulls that image by its lock, by name.
  const binary = readFileSync(join(out, "house"));
  expect(inputs(join(out, "meta.json"))).toContain("src/plugins/claude-code/daemon.ts");
  expect(inputs(join(out, "meta.json")).filter((path) => path.startsWith("src/plugins/claude-code/image/"))).toEqual([]);
  expect(readFileSync(join(REPO, "src/plugins/claude-code/image/Dockerfile"), "utf8")).toStartWith("# household-image:claude-code ");
  expect(binary.includes("household-image:claude-code")).toBe(false);
  // The Codex plugin's too, and of its image folder exactly the two files its manifest shares with the guest
  // (`image.shared`: IO-free, imported by its daemon); never a guest-only file (its Dockerfile's sentinel, its bridge).
  expect(inputs(join(out, "meta.json"))).toContain("src/plugins/codex/daemon.ts");
  expect(inputs(join(out, "meta.json")).filter((path) => path.startsWith("src/plugins/codex/image/")).sort()).toEqual(["src/plugins/codex/image/models.ts", "src/plugins/codex/image/modes.ts"]);
  expect(readFileSync(join(REPO, "src/plugins/codex/image/Dockerfile"), "utf8")).toStartWith("# household-image:codex ");
  expect(binary.includes("household-image:codex")).toBe(false);
  // The scout lock ships in it, beside the image lock (src/app/scout-images.ts imports it: what build-release writes the
  // release's over); the scout image's folder (guest files: its Dockerfile's sentinel) does not.
  expect(inputs(join(out, "meta.json"))).toContain("src/app/release-images.json");
  expect(inputs(join(out, "meta.json"))).toContain("src/app/release-scout-images.json");
  expect(inputs(join(out, "meta.json"))).toContain("src/app/scout-images.ts");
  expect(inputs(join(out, "meta.json")).filter((path) => path.startsWith("src/scout-image/"))).toEqual([]);
  expect(readFileSync(join(REPO, "src/scout-image/Dockerfile"), "utf8")).toStartWith("# household-image:scout ");
  expect(binary.includes("household-image:scout")).toBe(false);
  // The step-6 gate's release row (p6-design.md §9): the four bundled plugins of step 6 are compiled in, the two sign-ins'
  // with their keepers and flows (their renewals run in VMs of the harnesses' locked images: no image of their own).
  for (const id of ["claude-code", "claude-signin", "codex", "codex-chatgpt"]) expect(inputs(join(out, "meta.json"))).toContain(`src/plugins/${id}/daemon.ts`);
  for (const id of ["claude-signin", "codex-chatgpt"]) for (const file of ["keeper.ts", "flow.ts", "facts.ts"]) expect(inputs(join(out, "meta.json"))).toContain(`src/plugins/${id}/${file}`);
}, 60_000);

test("with the release's flags and environment a package resolves to its production build; under another NODE_ENV it would not", () => {
  const out = tempDir();
  mkdirSync(join(out, "node_modules", "fixture"), { recursive: true });
  writeFileSync(join(out, "node_modules", "fixture", "package.json"), JSON.stringify({ name: "fixture", type: "module", exports: { ".": { development: "./development.js", default: "./production.js" } } }));
  writeFileSync(join(out, "node_modules", "fixture", "development.js"), 'export const build = "development";\n');
  writeFileSync(join(out, "node_modules", "fixture", "production.js"), 'export const build = "production";\n');
  writeFileSync(join(out, "entry.ts"), 'import { build } from "fixture";\nconsole.log(build);\n');
  const compile = (env: Record<string, string | undefined>, name: string) => {
    const argv = releaseBuildArgv({ target: "bun", googleSecret: "", outfile: join(out, name), metafile: join(out, `${name}.json`), entry: "entry.ts" });
    expect(Bun.spawnSync(argv, { cwd: out, env, stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0);
    return inputs(join(out, `${name}.json`)).filter((path) => path.includes("fixture"));
  };
  expect(compile({ ...process.env, ...RELEASE_BUILD_ENV }, "release")).toEqual(["node_modules/fixture/production.js"]);
  expect(compile({ ...process.env, NODE_ENV: "development" }, "other")).toEqual(["node_modules/fixture/development.js"]);
}, 60_000);

test("a lock imported as JSON is in the compiled binary, every digest of it, and reads back whole", () => {
  const out = tempDir();
  const binary = join(out, "lock-probe");
  const argv = releaseBuildArgv({ target: "bun", googleSecret: "", outfile: binary, entry: "test/fixtures/image-lock/entry.ts" });
  expect(Bun.spawnSync(argv, { cwd: REPO, env: { ...process.env, ...RELEASE_BUILD_ENV }, stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0);
  const lock = parseImageLock(JSON.parse(readFileSync(join(REPO, "test/fixtures/image-lock/release-images.json"), "utf8")));
  expect(missingFromBinary(readFileSync(binary), lock)).toEqual([]);
  // The check build-release makes would catch a binary built with another lock (the placeholder, say).
  expect(missingFromBinary(readFileSync(binary), { ...lock, images: { "household-agent-b": { ...lock.images["household-agent-a"]!, index: `sha256:${"9".repeat(64)}` } } })).toEqual([`sha256:${"9".repeat(64)}`]);
  const run = Bun.spawnSync([binary], { cwd: out, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
  expect({ code: run.exitCode, stdout: run.stdout.toString() }).toEqual({ code: 0, stdout: formatImageLock(lock) });
}, 60_000);

test("a scout lock imported as JSON is in the compiled binary, every digest of it, and reads back whole; it goes with the image lock beside it", () => {
  const out = tempDir();
  const binary = join(out, "scout-lock-probe");
  const argv = releaseBuildArgv({ target: "bun", googleSecret: "", outfile: binary, entry: "test/fixtures/image-lock/scout-entry.ts" });
  expect(Bun.spawnSync(argv, { cwd: REPO, env: { ...process.env, ...RELEASE_BUILD_ENV }, stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0);
  const lock = parseScoutImageLock(JSON.parse(readFileSync(join(REPO, "test/fixtures/image-lock/release-scout-images.json"), "utf8")));
  expect(scoutLockProblem(lock, parseImageLock(JSON.parse(readFileSync(join(REPO, "test/fixtures/image-lock/release-images.json"), "utf8"))))).toBeUndefined();
  expect(missingFromBinary(readFileSync(binary), scoutLockDigests(lock))).toEqual([]);
  expect(missingFromBinary(readFileSync(binary), [`sha256:${"9".repeat(64)}`])).toEqual([`sha256:${"9".repeat(64)}`]);
  const run = Bun.spawnSync([binary], { cwd: out, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
  expect({ code: run.exitCode, stdout: run.stdout.toString() }).toEqual({ code: 0, stdout: formatScoutImageLock(lock) });
}, 60_000);

test("build-release embeds the scout lock it is given beside the image lock, checked against it, and the release requires both", () => {
  const script = readFileSync(join(REPO, "scripts/build-release.ts"), "utf8");
  expect(script).toContain("releaseScoutLock(readFileSync(process.argv[6], \"utf8\"), { version: pkg.version, registry: IMAGE_REGISTRY, revision: head, images: releaseScoutImageNames(), harnessLock: imageLock })");
  expect(script).toContain('embeddedScoutLock(join(root, "src", "app", "release-scout-images.json"), scoutLock)');
  expect(script).toContain('process.argv[5] !== "--scout-image-lock"');
});

/** A plugin folder made for the release-build test: its manifest and `files`. */
function pluginFolder(id: string, files: Record<string, string>): string {
  const root = join(tempDir(), id);
  const all = { "package.json": JSON.stringify({ name: `household-plugin-${id}`, version: "1.0.0", type: "module", engines: { household: ">=0.21.0 <0.22.0" }, household: { id, label: id, description: "A fixture.", entry: { daemon: "./daemon.ts" }, grants: [] } }), ...files };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test("in the compiled binary: a local .ts plugin loads; a refused one never reaches the loader and nothing goes to the network; a bundled plugin's stray error is attributed to it by its source path", async () => {
  expect(releaseBuildArgv({ target: "bun", googleSecret: "", outfile: "x" })).toContain("--sourcemap");
  const out = tempDir();
  const binary = join(out, "plugin-host");
  const argv = releaseBuildArgv({ target: "bun", googleSecret: "", outfile: binary, entry: "test/fixtures/plugin-release/entry.ts" });
  expect(Bun.spawnSync(argv, { cwd: REPO, env: { ...process.env, ...RELEASE_BUILD_ENV }, stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0);
  const notes = pluginFolder("notes", { "daemon.ts": 'import { greeting } from "./lib/greeting.ts";\nexport const activate = () => { void greeting; return undefined; };\n', "lib/greeting.ts": "export const greeting = 'hi';\n" });
  const bare = pluginFolder("bare", { "daemon.ts": 'import pad from "left-pad";\nexport const activate = () => { void pad; return undefined; };\n' });
  // Any request at all (a package registry, through a proxy or not) lands here, and fails the test.
  const requests: string[] = [];
  const sink = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => { requests.push(request.url); return new Response("no", { status: 500 }); } });
  const sinkUrl = `http://127.0.0.1:${sink.port}`;
  const stateDir = tempDir(), report = join(out, "report.json");
  try {
    const run = Bun.spawn([binary, stateDir, notes, bare, report], {
      cwd: tempDir(), // no bunfig.toml where it runs: the scan is what keeps Bun from installing anything
      env: { PATH: process.env.PATH ?? "", HOME: tempDir(), HTTP_PROXY: sinkUrl, HTTPS_PROXY: sinkUrl, http_proxy: sinkUrl, https_proxy: sinkUrl, NPM_CONFIG_REGISTRY: `${sinkUrl}/`, BUN_CONFIG_REGISTRY: `${sinkUrl}/` },
      stdout: "pipe", stderr: "pipe",
    });
    const killer = setTimeout(() => run.kill(), 30_000);
    const code = await run.exited;
    clearTimeout(killer);
    expect({ code, stderr: code === 0 ? "" : await new Response(run.stderr).text() }).toEqual({ code: 0, stderr: "" });
    const shown = JSON.parse(readFileSync(report, "utf8")) as { plugins: { id: string; state: string; reason?: string }[]; addRefused?: string; loaderCalled: string[]; lines: string[] };
    expect(shown.addRefused).toBe('refused: daemon.ts:1: "left-pad": a package import is not allowed (Bun would fetch it from the internet); a plugin imports only its own files');
    expect(shown.plugins.find((each) => each.id === "notes")).toEqual({ id: "notes", state: "active" });
    expect(shown.plugins.find((each) => each.id === "bare")).toMatchObject({ state: "failed", reason: 'daemon.ts:1: "left-pad": a package import is not allowed (Bun would fetch it from the internet); a plugin imports only its own files' });
    expect(shown.loaderCalled).toEqual(["notes"]);
    const ticker = shown.plugins.find((each) => each.id === "ticker")!;
    expect(ticker.state).toBe("failed");
    expect(ticker.reason).toMatch(/^an error nothing handled came from its code \(ref [0-9a-f]{8}\); turn it on again to try it once more$/);
    // Household's guard said it once, the plugin named; notes, another plugin, runs on.
    const said = shown.lines.filter((line) => line.includes("stray from the ticker"));
    expect(said).toHaveLength(1);
    expect(said[0]).toStartWith("an unexpected error from plugin ticker's code");
    expect(said[0]).toContain("src/plugins/ticker/daemon.ts");
    expect(requests).toEqual([]);
  } finally {
    await sink.stop(true);
  }
}, 120_000);

test("the release archive's modes are the same under a strict umask: directories and executables 755, other files 644, links as they are", () => {
  const dist = tempDir(), name = "household-v0.0.0-test";
  const umask = process.umask(0o077);
  let listing: string;
  try {
    mkdirSync(join(dist, name, "bin"), { recursive: true });
    mkdirSync(join(dist, name, "share", "builtin-skills"), { recursive: true });
    writeFileSync(join(dist, name, "bin", "house"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(dist, name, "share", "builtin-skills", "SKILL.md"), "skill\n");
    // A link to a plain file (outside the folder, so nothing else sets its mode back): a chmod through it would make it 755.
    writeFileSync(join(dist, "target"), "plain\n");
    symlinkSync("../../target", join(dist, name, "bin", "link"));
    packRelease(dist, name);
    listing = Bun.spawnSync(["tar", "-tvzf", `${name}.tar.gz`], { cwd: dist, stdout: "pipe" }).stdout.toString();
    expect(statSync(join(dist, "target")).mode & 0o777).toBe(0o600);
  } finally {
    process.umask(umask);
  }
  const modes = Object.fromEntries(listing.trim().split("\n").map((line) => [line.trim().split(/\s+/).find((word) => word.startsWith(name))!.replace(/\/$/, ""), line.slice(0, 10)]));
  expect(modes).toEqual({
    [name]: "drwxr-xr-x",
    [`${name}/bin`]: "drwxr-xr-x",
    [`${name}/bin/house`]: "-rwxr-xr-x",
    [`${name}/bin/link`]: expect.stringMatching(/^l/),
    [`${name}/share`]: "drwxr-xr-x",
    [`${name}/share/builtin-skills`]: "drwxr-xr-x",
    [`${name}/share/builtin-skills/SKILL.md`]: "-rw-r--r--",
  });
});

test("the release copies each bundled plugin's skills into share/plugins/<id>/, by the rules they are copied by at run time; one that breaks them stops the build", () => {
  const share = tempDir();
  expect(copyPluginSkills(join(REPO, "src", "plugins"), share)).toEqual(["cron/skills/household-schedule", "memory/skills/household-memory", "preview/skills/household-preview", "telegram/skills/household-telegram-widgets"]);
  for (const [id, skill] of [["cron", "household-schedule"], ["memory", "household-memory"], ["preview", "household-preview"], ["telegram", "household-telegram-widgets"]] as const) expect(readFileSync(join(share, "plugins", id, "skills", skill, "SKILL.md"), "utf8")).toBe(readFileSync(join(REPO, "src", "plugins", id, "skills", skill, "SKILL.md"), "utf8"));
  // Its assets with it (Telegram's widget page).
  expect(readFileSync(join(share, "plugins", "telegram", "skills", "household-telegram-widgets", "assets", "selector.html"), "utf8")).toBe(readFileSync(join(REPO, "src", "plugins", "telegram", "skills", "household-telegram-widgets", "assets", "selector.html"), "utf8"));
  // A compiled house reads them there (app/plugins.ts `bundledGuestRoot`).
  expect(bundledGuestRoot("memory", true)).toBe(join(dirname(process.execPath), "..", "share", "plugins", "memory"));
  // A skill holding a link is refused: the build stops.
  const plugins = tempDir();
  mkdirSync(join(plugins, "notes", "skills", "household-notes"), { recursive: true });
  writeFileSync(join(plugins, "notes", "package.json"), JSON.stringify({ household: { id: "notes", guest: { skills: ["./skills/household-notes"] } } }));
  writeFileSync(join(plugins, "notes", "skills", "household-notes", "SKILL.md"), "---\nname: household-notes\n---\n");
  symlinkSync("/etc/hosts", join(plugins, "notes", "skills", "household-notes", "hosts.md"));
  expect(() => copyPluginSkills(plugins, tempDir())).toThrow("a link");
});

test("a bundled plugin's script, named by a text import thunk as the registry names it, is in the compiled binary and reads back byte for byte", () => {
  const out = tempDir();
  const binary = join(out, "script-probe");
  const argv = releaseBuildArgv({ target: "bun", googleSecret: "", outfile: binary, entry: "test/fixtures/plugin-script/entry.ts" });
  expect(Bun.spawnSync(argv, { cwd: REPO, env: { ...process.env, ...RELEASE_BUILD_ENV }, stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0);
  const script = readFileSync(join(REPO, "test/fixtures/plugin-script/driver.py"), "utf8");
  expect(readFileSync(binary).includes(script)).toBe(true);
  // Run from elsewhere: the binary carries it, no file beside it is read.
  const run = Bun.spawnSync([binary], { cwd: out, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
  expect({ code: run.exitCode, stdout: run.stdout.toString() }).toEqual({ code: 0, stdout: script });
}, 60_000);

test("P6.4b: no Codex on the host: the release build packs none, package.json pins none (only the Codex image does), nothing names one", async () => {
  const { readFileSync: read } = await import("node:fs");
  const { join: at } = await import("node:path");
  const build = read(at(REPO, "scripts", "build-release.ts"), "utf8");
  expect(build).not.toContain("@openai/codex");
  expect(build).not.toMatch(/"codex"|bin\/codex/);
  const pkg = JSON.parse(read(at(REPO, "package.json"), "utf8"));
  expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((name) => name.includes("codex"))).toEqual([]);
  expect(read(at(REPO, "bun.lock"), "utf8")).not.toContain("@openai/codex");
  expect(JSON.parse(read(at(REPO, "src", "plugins", "codex", "image", "codex", "package.json"), "utf8")).dependencies["@openai/codex"]).toBeDefined();
});

test("review N2: the release build checks the archive as packed, before upload: exactly bin/house under bin/, nothing of Codex", () => {
  const dist = tempDir(), name = "household-v0.0.0-test";
  mkdirSync(join(dist, name, "bin"), { recursive: true });
  mkdirSync(join(dist, name, "share", "plugins", "codex"), { recursive: true });
  writeFileSync(join(dist, name, "bin", "house"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(dist, name, "share", "plugins", "codex", "SKILL.md"), "a bundled plugin's skill\n");
  packRelease(dist, name);
  expect(() => checkReleaseArchive(dist, name)).not.toThrow();
  // A program packed beside house (Codex, say): refused, the archive as tar lists it.
  writeFileSync(join(dist, name, "bin", "codex"), "#!/bin/sh\n", { mode: 0o755 });
  packRelease(dist, name);
  expect(() => checkReleaseArchive(dist, name)).toThrow("bin/ holds");
  expect(archiveProblems([`${name}/`, `${name}/bin/`, `${name}/bin/house`, `${name}/vendor/codex`], name)).toEqual([`${name}/vendor/codex names Codex`]);
  expect(archiveProblems([`${name}/bin/house`, "elsewhere/x"], name)).toEqual(["elsewhere/x is outside household-v0.0.0-test/"]);
  expect(archiveProblems([`${name}/`], name)).toEqual(["bin/ holds nothing, not exactly house"]);
});
