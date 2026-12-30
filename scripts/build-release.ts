#!/usr/bin/env bun
// Builds a release archive of Household for one platform: dist/household-v<version>-<platform>.tar.gz, holding
//   bin/house                the compiled CLI and daemon (bun build --compile)
//   msb/                     microsandbox, the pinned version, as its release ships it (msb is signed: untouched)
//   share/builtin-skills     mounted into bots' VMs, so a real directory
//   share/plugins/<id>/…     each bundled plugin's skills, copied into that folder for bots' VMs
//   share/web                the web UI, built here (a compiled house has no bundler inputs)
// Usage: bun scripts/build-release.ts <darwin-arm64|linux-x64|linux-arm64> --image-lock <release-images.json> --scout-image-lock <release-scout-images.json>
// The image lock (the digests the release's images job pushed, scripts/image-lock.ts), of this version and this commit,
// with every harness's image (core's adapters' and every bundled harness plugin's, on or off: a release's plugins have
// no folder, so their images come from it alone, by name),
// is embedded in bin/house: written over the committed placeholder (src/app/release-images.json) for the compile only,
// the placeholder put back, then checked to be in the binary (`compileWithLocks`). So is the scout lock (the standard
// scout images' digests, the same job's, a file of its own: src/app/release-scout-images.json), which must lock exactly
// every harness's scout image, each built on the harness image the image lock pins (`releaseScoutLock`).
// A darwin binary is built on macOS, which signs it (ad hoc); Apple silicon runs nothing unsigned.
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { buildWebBundle, writeWebBundle } from "../src/infra/web-bundle";
import pkg from "../package.json" with { type: "json" };
import { MICROSANDBOX_VERSION } from "../src/infra/microsandbox-runtime";
import { digestPluginFolder } from "../src/infra/plugin-sources";
import { checkReleaseArchive, copyPluginSkills, packRelease, RELEASE_BUILD_ENV, releaseBuildArgv, releaseImageNames, releaseScoutImageNames } from "./release-build-flags";
import { compileWithLocks, embeddedImageLock, embeddedScoutLock, releaseLock, releaseScoutLock } from "./image-lock";
import { IMAGE_REGISTRY } from "../src/app/agent-images";

const TARGETS: Record<string, { bun: string; msb: string; msbSha256: string }> = {
  "darwin-arm64": { bun: "bun-darwin-arm64", msb: "darwin-aarch64", msbSha256: "5eb53ca1d6beb36caa64d19602284b9ce37872eff340a8db0542ab91b5808c96" },
  "linux-x64": { bun: "bun-linux-x64", msb: "linux-x86_64", msbSha256: "c41aeefc050e97f42cd55ce55cc139efc13c6ee2dc371e8d30c325a305a5c3b1" },
  "linux-arm64": { bun: "bun-linux-arm64", msb: "linux-aarch64", msbSha256: "bd95fbc51954c2c20077c782262157bf5aed17b3717c5d4494d9d34035f3432c" },
};

const platform = process.argv[2] ?? "";
const target = TARGETS[platform];
const usage = `usage: bun scripts/build-release.ts <${Object.keys(TARGETS).join("|")}> --image-lock <release-images.json> --scout-image-lock <release-scout-images.json>`;
if (!target || process.argv[3] !== "--image-lock" || !process.argv[4] || process.argv[5] !== "--scout-image-lock" || !process.argv[6]) throw new Error(usage);
const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: join(import.meta.dir, ".."), stdout: "pipe" }).stdout.toString().trim();
const imageLock = releaseLock(readFileSync(process.argv[4], "utf8"), { version: pkg.version, registry: IMAGE_REGISTRY, revision: head, images: releaseImageNames() });
const scoutLock = releaseScoutLock(readFileSync(process.argv[6], "utf8"), { version: pkg.version, registry: IMAGE_REGISTRY, revision: head, images: releaseScoutImageNames(), harnessLock: imageLock });
if (platform.startsWith("darwin") && process.platform !== "darwin") throw new Error("build darwin releases on macOS: it signs the binary");

const root = join(import.meta.dir, "..");
const name = `household-v${pkg.version}-${platform}`;
const dist = join(root, "dist");
const out = join(dist, name);
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "bin"), { recursive: true });

const run = (command: string[], cwd = root, env: Record<string, string | undefined> = process.env) => {
  const result = Bun.spawnSync(command, { cwd, env, stdout: "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error(`${command[0]} failed (${result.exitCode})`);
};

console.log(`house for ${platform}`);
// Each bundled plugin's files' digest, as the daemon digests a folder: its build, with the version.
const pluginFiles = Object.fromEntries(readdirSync(join(root, "src", "plugins"), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => [entry.name, digestPluginFolder(join(root, "src", "plugins", entry.name))]));
await compileWithLocks({
  locks: [embeddedImageLock(join(root, "src", "app", "release-images.json"), imageLock), embeddedScoutLock(join(root, "src", "app", "release-scout-images.json"), scoutLock)],
  binary: join(out, "bin", "house"),
  compile: () => run(releaseBuildArgv({ target: target.bun, googleSecret: process.env.HOUSEHOLD_GOOGLE_CLIENT_SECRET ?? "", outfile: join(out, "bin", "house"), pluginFiles }), root, { ...process.env, ...RELEASE_BUILD_ENV }),
});
rmSync(join(out, "bin", "house.map"), { force: true }); // embedded in the binary already (--sourcemap)

console.log(`msb ${MICROSANDBOX_VERSION}`);
const msbTarball = new Uint8Array(await (await fetch(`https://github.com/superradcompany/microsandbox/releases/download/v${MICROSANDBOX_VERSION}/microsandbox-${target.msb}.tar.gz`)).arrayBuffer());
if (new Bun.CryptoHasher("sha256").update(msbTarball).digest("hex") !== target.msbSha256) throw new Error(`microsandbox ${MICROSANDBOX_VERSION} for ${platform}: the download does not match its pinned sha256`);
mkdirSync(join(out, "msb"));
await Bun.write(join(out, "msb", "msb.tgz"), msbTarball);
run(["tar", "-xzf", "msb.tgz"], join(out, "msb"));
rmSync(join(out, "msb", "msb.tgz"));
// libkrunfw is found beside msb under its ABI names (as microsandbox's own install.sh and brew formula link it).
for (const file of readdirSync(join(out, "msb"))) {
  const linux = /^libkrunfw\.so\.(\d+)\.\d+\.\d+$/.exec(file);
  if (linux) { symlinkSync(file, join(out, "msb", `libkrunfw.so.${linux[1]}`)); symlinkSync(file, join(out, "msb", "libkrunfw.so")); }
  const mac = /^libkrunfw\.\d+\.dylib$/.exec(file);
  if (mac) symlinkSync(file, join(out, "msb", "libkrunfw.dylib"));
}

console.log("share");
cpSync(join(root, "src", "builtin-skills"), join(out, "share", "builtin-skills"), { recursive: true });
cpSync(join(root, "src", "scout-skills"), join(out, "share", "scout-skills"), { recursive: true });
for (const skill of copyPluginSkills(join(root, "src", "plugins"), join(out, "share"))) console.log(`  plugin skill ${skill}`);
await writeWebBundle(await buildWebBundle(join(root, "web", "index.html")), join(out, "share", "web"));

run(["chmod", "755", join(out, "bin", "house")]);
packRelease(dist, name);
// The archive as actually packed, before anything uploads it: exactly bin/house under bin/, nothing of Codex.
checkReleaseArchive(dist, name);
console.log(`dist/${name}.tar.gz`);
