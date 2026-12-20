// How the release compiles `house` (scripts/build-release.ts), shared with the test that checks what it bundles
// (test/scripts/release-build.test.ts).
//
// `--production`, with NODE_ENV=production in the build's environment: minified, and packages resolve without the
// `development` export condition. Without them `bun build` bundles packages' development builds (micromark's, for
// one: assertions that throw, and `debug("micromark")`, which writes every character it parses to stderr when DEBUG
// is set); and an environment's NODE_ENV (`test`, `development`) overrides `--production`, so the build sets it
// itself. Both replace `process.env.NODE_ENV` with "production": nothing the daemon bundles reads it
// (src/infra/web-bundle.ts only names it, as a string, for the web build).
export const RELEASE_BUILD_ENV = { NODE_ENV: "production" } as const;

/** The command that compiles `house` (or `entry`, for a test) for `target` (a `bun-…` target, or `bun` for this machine). */
export function releaseBuildArgv(options: { target: string; googleSecret: string; outfile: string; metafile?: string; entry?: string }): string[] {
  return [
    "bun", "build", "--compile", `--target=${options.target}`, "--production",
    "--define", `HOUSEHOLD_BUNDLED_GOOGLE_SECRET=${JSON.stringify(options.googleSecret)}`,
    options.entry ?? "src/cli/main.ts", "--outfile", options.outfile, ...(options.metafile ? [`--metafile=${options.metafile}`] : []),
  ];
}
