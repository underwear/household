// How the release compiles `house` and packs its archive (scripts/build-release.ts), shared with the test that checks
// what it bundles and packs (test/scripts/release-build.test.ts).
import { chmodSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

// `--production`, with NODE_ENV=production in the build's environment: minified, and packages resolve without the
// `development` export condition. Without them `bun build` bundles packages' development builds (micromark's, for
// one: assertions that throw, and `debug("micromark")`, which writes every character it parses to stderr when DEBUG
// is set); and an environment's NODE_ENV (`test`, `development`) overrides `--production`, so the build sets it
// itself. Both replace `process.env.NODE_ENV` with "production": nothing the daemon bundles reads it
// (src/infra/web-bundle.ts only names it, as a string, for the web build).
//
// `--sourcemap`: the source map is embedded in the binary, so an error's stack names the source file it came from
// (`src/plugins/<id>/daemon.ts`), not an offset in the bundle: what attributes a bundled plugin's error to it
// (app/plugin-breaker.ts `pluginOfStack`). The build also writes it beside the binary; the release leaves that out.
export const RELEASE_BUILD_ENV = { NODE_ENV: "production" } as const;

/** The command that compiles `house` (or `entry`, for a test) for `target` (a `bun-…` target, or `bun` for this machine). */
// `HOUSEHOLD_BUNDLED_PLUGIN_FILES`: the digest of each bundled plugin's files (src/plugins/<id>/), by id, as JSON. The
// binary has no source folder to digest, and a bundled plugin's build (p4-design.md §3.7, what a waiting change is
// pinned to) is its version and this digest.
export function releaseBuildArgv(options: { target: string; googleSecret: string; outfile: string; metafile?: string; entry?: string; pluginFiles?: Readonly<Record<string, string>> }): string[] {
  return [
    "bun", "build", "--compile", `--target=${options.target}`, "--production", "--sourcemap",
    "--define", `HOUSEHOLD_BUNDLED_GOOGLE_SECRET=${JSON.stringify(options.googleSecret)}`,
    "--define", `HOUSEHOLD_BUNDLED_PLUGIN_FILES=${JSON.stringify(JSON.stringify(options.pluginFiles ?? {}))}`,
    options.entry ?? "src/cli/main.ts", "--outfile", options.outfile, ...(options.metafile ? [`--metafile=${options.metafile}`] : []),
  ];
}

/**
 * The release's files with the same modes whatever the umask of the machine that built it (a strict one, 077, would
 * leave everything but what the build chmods 600 or 700, and tar keeps that): directories and executables (any
 * execute bit) 755, every other file 644. Links are left as they are.
 */
export function normalizeReleaseModes(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) { chmodSync(path, 0o755); normalizeReleaseModes(path); }
    else chmodSync(path, lstatSync(path).mode & 0o111 ? 0o755 : 0o644);
  }
  chmodSync(dir, 0o755);
}

/** Packs the release folder `dist/name` into `dist/<name>.tar.gz`, its modes made the same first (`normalizeReleaseModes`). */
export function packRelease(dist: string, name: string, platform: NodeJS.Platform = process.platform): void {
  normalizeReleaseModes(join(dist, name));
  // macOS tar would add its extended attributes, which Linux tar warns about.
  const tar = ["tar", ...(platform === "darwin" ? ["--no-xattrs", "--no-mac-metadata"] : []), "-czf", `${name}.tar.gz`, name];
  const result = Bun.spawnSync(tar, { cwd: dist, stdout: "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error(`tar failed (${result.exitCode})`);
}
