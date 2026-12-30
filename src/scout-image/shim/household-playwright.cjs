"use strict";
// household-playwright: the standard scout image's Playwright with Household's defaults (src/scout-image/Dockerfile;
// scouts v2, P1.3). `require("playwright")` (and `playwright-core`) from anywhere in a scout's VM loads it, whatever the
// harness passes the commands it runs:
//  - the browsers are where the image put them (/opt/household/playwright), with no variable needed: a harness may pass
//    its commands a fixed list of variables (Codex's bridge does), and the agent's home is its run's own, empty folder;
//  - Chromium goes through Household's proxy for http:// and https:// alike, with the proxy's credentials from
//    HTTPS_PROXY/HTTP_PROXY (Chromium takes none from the environment), unless a launch names its own proxy;
//  - Chromium's own sandbox stays off, as Playwright has it, unless a launch asks for it: the microVM is the boundary
//    (contributing/architecture.md, "Standard scout images").
// A launch's own options always win: these are defaults only.

const BROWSERS = "/opt/household/playwright";
/** Where the real packages are (the image's; a test points it elsewhere). */
const toolsDir = (env) => env.HOUSEHOLD_SCOUT_TOOLS_DIR || "/opt/household/scout-tools";
/** Each launcher of a browser type, and the index of its options argument. */
const LAUNCHERS = { launch: 0, launchServer: 0, launchPersistentContext: 1 };
const PROXY_VARIABLES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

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

/** A browser type whose launchers take Household's defaults; everything else as it is. */
function wrapType(type, env) {
  return new Proxy(type, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (typeof key === "string" && Object.prototype.hasOwnProperty.call(LAUNCHERS, key)) {
        const at = LAUNCHERS[key];
        return (...args) => {
          args[at] = withDefaults(args[at], env);
          return value.apply(target, args);
        };
      }
      return value.bind(target);
    },
  });
}

/** Playwright (`real`) with Household's defaults on each of its browser types. */
function wrap(real, env = process.env) {
  const types = new Map();
  return new Proxy(real, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if ((key === "chromium" || key === "firefox" || key === "webkit") && value && typeof value === "object") {
        if (!types.has(key)) types.set(key, wrapType(value, env));
        return types.get(key);
      }
      return value;
    },
  });
}

/**
 * Package `name` (playwright, playwright-core) with Household's defaults: the browsers' folder set before it loads (it
 * reads it as it loads), unless one is set already.
 */
function load(name, env = process.env) {
  if (!env.PLAYWRIGHT_BROWSERS_PATH) env.PLAYWRIGHT_BROWSERS_PATH = BROWSERS;
  return wrap(require(`${toolsDir(env)}/node_modules/${name}`), env);
}

module.exports = { load, wrap, proxyOf, BROWSERS };
