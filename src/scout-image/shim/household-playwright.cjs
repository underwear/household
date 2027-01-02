"use strict";
// household-playwright: the standard scout image's Playwright with Household's defaults (src/scout-image/Dockerfile;
// scouts v2, P1.3). `require("playwright")`, `require("playwright-core")` and their subpaths (`playwright/test`, …)
// from anywhere in a scout's VM, and the `playwright` command, load it first, whatever the harness passes the commands
// it runs:
//  - the browsers are where the image put them (/opt/household/playwright), with no variable needed: a harness may pass
//    its commands a fixed list of variables, and the agent's home is its run's own, empty folder;
//  - every launch of a browser goes through Household's proxy for http:// and https:// alike, with the proxy's
//    credentials from HTTPS_PROXY/HTTP_PROXY (Chromium takes none from the environment), unless it names its own proxy;
//  - Chromium keeps its own sandbox on (Playwright's default is off), unless a launch turns it off: QA saw it start with
//    the sandbox inside the scout's guest on both harnesses. Should a launch (never a server's) fail as the sandbox
//    failing all the same (Playwright's "Chromium sandboxing failed!", or Chromium's own diagnostic in its stderr), the
//    shim says so on stderr (fixed words, where the scout sees it) and launches once more without it; once that
//    starts, the process's later launches go without it too. No scout breaks on it, and the microVM stays the boundary
//    (contributing/architecture.md, "Standard scout images").
// A launch's own options always win: these are defaults only. They are set on Playwright's browser types themselves
// (their launchers, once), so every way into the package (the library, its test runner, its command) gets them.

const BROWSERS = "/opt/household/playwright";
/** Where the real packages are (the image's; a test points it elsewhere). */
const toolsDir = (env) => env.HOUSEHOLD_SCOUT_TOOLS_DIR || "/opt/household/scout-tools";
/** Each launcher of a browser type, and the index of its options argument. */
const LAUNCHERS = { launch: 0, launchServer: 0, launchPersistentContext: 1 };
const PROXY_VARIABLES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];
/** Marks a launcher that has Household's defaults already. */
const PATCHED = Symbol.for("household.playwright.defaults");

/** The proxy a browser is launched through, from the environment, as Playwright takes it; none when it names none. */
function proxyOf(env) {
  const given = PROXY_VARIABLES.map((name) => env[name]).find((value) => typeof value === "string" && value !== "");
  if (!given) return undefined;
  let url;
  try { url = new URL(given); } catch { return undefined; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  const proxy = { server: `${url.protocol}//${url.host}` };
  if (url.username) proxy.username = decodeURIComponent(url.username);
  if (url.password) proxy.password = decodeURIComponent(url.password);
  const bypass = env.NO_PROXY || env.no_proxy;
  if (bypass) proxy.bypass = bypass;
  return proxy;
}

/** A launch's options with Household's proxy under them. */
function withDefaults(options, env) {
  const out = Object.assign({}, options);
  if (out.proxy === undefined) {
    const proxy = proxyOf(env);
    if (proxy) out.proxy = proxy;
  }
  return out;
}

/** Playwright's own rewrite of a Chromium launch whose sandbox failed (its browser log said so), on a line of its own. */
const SANDBOX_REWRITE = "Chromium sandboxing failed!";
/** A line of the browser's own stderr as Playwright quotes it (browser logs, or its call log's `  - ` bullet). */
const BROWSER_ERR = /^(?:- )?\[pid=\d+\]\[err\] (.*)$/;
/** Chromium's own diagnostics when its sandbox cannot start: its words, its zygote's or its sandbox's FATAL line. */
const SANDBOX_DIAGNOSTIC = /No usable sandbox!|Failed to move to new namespace|:FATAL:(?:zygote|[a-z_]*sandbox)[a-z_]*\.cc\(/;
/**
 * Whether a failed launch is Chromium's sandbox failing: Playwright's own rewrite of it, or Chromium's own diagnostic
 * on a line of the browser's stderr. Never a word elsewhere in the error: the command line it launched (both
 * `<launching>` forms, with the proxy's host among its flags), what the launch was given (an option's value), a
 * timeout, a listener's error. Anything else is the launch's own failure, passed on untried.
 */
function sandboxFailure(error) {
  const text = String((error && error.message) || error);
  return text.split("\n").some((line) => {
    if (line.trim() === SANDBOX_REWRITE) return true;
    const quoted = BROWSER_ERR.exec(line.trim());
    return !!quoted && SANDBOX_DIAGNOSTIC.test(quoted[1]);
  });
}
/** Fixed words only: a launch's error can quote what the launch was given (a storage state, say), never repeated. */
const RETRYING = "household-playwright: Chromium did not start with its sandbox on; starting it again with the sandbox off. The scout's VM stays the boundary.\n";
const STARTED = "household-playwright: Chromium started with its sandbox off; this process's later launches go without it too.\n";

/**
 * Chromium's launch `original` with the sandbox on, unless the launch chose (`chosen`). Should it fail as the sandbox
 * failing, it is said on stderr (fixed words) and made once more without it; only a launch that then starts turns the
 * sandbox off for the process's later ones (`sandbox.off`). The retry's own error, if it fails too, is the caller's;
 * any other failure is passed on as it is, untried. A launch's own choice is never retried, nor a server's (`retry`
 * false: its browser starts before it listens, so a failure can come after one was started, with no handle to it).
 */
function withSandbox(original, self, args, at, chosen, sandbox, stderr, retry) {
  if (chosen) return original.apply(self, args);
  const unsandboxed = () => {
    const again = args.slice();
    again[at] = Object.assign({}, args[at], { chromiumSandbox: false });
    return original.apply(self, again);
  };
  if (sandbox.off) return unsandboxed();
  const started = (value) => {
    if (!sandbox.off) stderr.write(STARTED);
    sandbox.off = true;
    return value;
  };
  const failed = (error) => {
    if (!retry || !sandboxFailure(error)) throw error;
    stderr.write(RETRYING);
    const retried = unsandboxed();
    return retried && typeof retried.then === "function" ? retried.then(started) : started(retried);
  };
  const sandboxed = args.slice();
  sandboxed[at] = Object.assign({}, args[at], { chromiumSandbox: true });
  let result;
  try { result = original.apply(self, sandboxed); } catch (error) { return failed(error); }
  return result && typeof result.then === "function" ? result.then(undefined, failed) : result;
}

/**
 * Household's defaults on browser type `type`'s launchers: on its class (every instance of it), or itself. Chromium
 * (`chromium`) gets its sandbox on too.
 */
function patchType(type, env, chromium, stderr) {
  const proto = Object.getPrototypeOf(type);
  const target = proto && proto !== Object.prototype && typeof proto.launch === "function" ? proto : type;
  /** Whether a launch started without the sandbox after it failed with it, in this process: later ones go without it. */
  const sandbox = { off: false };
  for (const [name, at] of Object.entries(LAUNCHERS)) {
    const original = target[name];
    if (typeof original !== "function" || original[PATCHED]) continue;
    const patched = function (...args) {
      args[at] = withDefaults(args[at], env);
      // Only Chromium has this sandbox: a class shared by the browser types asks each instance which it is.
      const isChromium = this === chromium || (!!this && typeof this.name === "function" && this.name() === "chromium");
      if (!isChromium) return original.apply(this, args);
      return withSandbox(original, this, args, at, args[at].chromiumSandbox !== undefined, sandbox, stderr, name !== "launchServer");
    };
    patched[PATCHED] = true;
    target[name] = patched;
  }
}

/** Household's defaults on each browser type of `core` (playwright-core as loaded). */
function patch(core, env = process.env, stderr = process.stderr) {
  for (const name of ["chromium", "firefox", "webkit"]) if (core && core[name] && typeof core[name] === "object") patchType(core[name], env, name === "chromium" ? core[name] : undefined, stderr);
  return core;
}

/** `name` (a package or a subpath of one) as the real packages resolve it, their own exports honoured. */
const resolveReal = (name, env) => require.resolve(name, { paths: [toolsDir(env)] });

/**
 * `name` (playwright, playwright-core or a subpath of either) with Household's defaults: the browsers' folder set
 * before anything of the package loads (it reads it as it loads), unless one is set already; then its browser types
 * patched; then `name` itself.
 */
function load(name, env = process.env) {
  if (!env.PLAYWRIGHT_BROWSERS_PATH) env.PLAYWRIGHT_BROWSERS_PATH = BROWSERS;
  patch(require(resolveReal("playwright-core", env)), env);
  return require(resolveReal(name, env));
}

module.exports = { load, patch, proxyOf, BROWSERS };
