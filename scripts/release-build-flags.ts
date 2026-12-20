// How the release compiles `house` (scripts/build-release.ts), shared with the test that checks what it bundles
// (test/scripts/release-build.test.ts).
//
// `--production`, with NODE_ENV=production in the build's environment: minified, and packages resolve without the
// `development` export condition. Without them `bun build` bundles development builds (micromark's: assertions that
// throw, and `debug("micromark")`, which writes every character of a parsed message to stderr when DEBUG is set);
// and an environment's NODE_ENV (`test`, `development`) overrides `--production`, so the build sets it itself.
// Both replace `process.env.NODE_ENV` with "production": nothing the daemon bundles reads it (src/infra/web-bundle.ts
// only names it, as a string, for the web build).
export const RELEASE_BUILD_FLAGS = ["--production"] as const;
export const RELEASE_BUILD_ENV = { NODE_ENV: "production" } as const;
