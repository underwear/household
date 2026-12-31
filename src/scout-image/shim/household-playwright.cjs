"use strict";
// household-playwright: the standard scout image's Playwright with Household's defaults (src/scout-image/Dockerfile;
// scouts v2, P1.3). `require("playwright")`, `require("playwright-core")` and their subpaths (`playwright/test`, …)
// from anywhere in a scout's VM, and the `playwright` command, load it first, whatever the harness passes the commands
// it runs:
//  - the browsers are where the image put them (/opt/household/playwright), with no variable needed: a harness may pass
//    its commands a fixed list of variables, and the agent's home is its run's own, empty folder;
//  - every launch of a browser goes through Household's proxy for http:// and https:// alike, with the proxy's
//    credentials from HTTPS_PROXY/HTTP_PROXY (Chromium takes none from the environment), unless it names its own proxy;
//  - Chromium's own sandbox stays off, as Playwright has it, unless a launch asks for it: the microVM is the boundary
//    (contributing/architecture.md, "Standard scout images"; not tested in a live guest yet).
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

/** A launch's options with Household's defaults under them. */
function withDefaults(options, env) {
  const out = Object.assign({}, options);
  if (out.proxy === undefined) {
    const proxy = proxyOf(env);
    if (proxy) out.proxy = proxy;
  }
  if (out.chromiumSandbox === undefined) out.chromiumSandbox = false;
  return out;
}

/** Household's defaults on browser type `type`'s launchers: on its class (every instance of it), or itself. */
function patchType(type, env) {
  const proto = Object.getPrototypeOf(type);
  const target = proto && proto !== Object.prototype && typeof proto.launch === "function" ? proto : type;
  for (const [name, at] of Object.entries(LAUNCHERS)) {
    const original = target[name];
    if (typeof original !== "function" || original[PATCHED]) continue;
    const patched = function (...args) {
      args[at] = withDefaults(args[at], env);
      return original.apply(this, args);
    };
    patched[PATCHED] = true;
    target[name] = patched;
  }
}

/** Household's defaults on each browser type of `core` (playwright-core as loaded). */
function patch(core, env = process.env) {
  for (const name of ["chromium", "firefox", "webkit"]) if (core && core[name] && typeof core[name] === "object") patchType(core[name], env);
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
