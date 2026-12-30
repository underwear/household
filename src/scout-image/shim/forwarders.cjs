"use strict";
// household-playwright-forwarders: makes the global `playwright` and `playwright-core` of the standard scout image
// (src/scout-image/Dockerfile; scouts v2, P1.3), each a package of its own under <shim>: every export of the real
// package (its `exports`) as a forwarder that loads it with Household's defaults (household-playwright.cjs), patterns
// (`./lib/*`) and types left to the real package through a link (`real`). Its package.json keeps the real one's name and
// version, so `require("playwright/package.json").version` says the truth.
//   node forwarders.cjs <shim dir> <tools dir> <package>...
const { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const [shim, tools, ...packages] = process.argv.slice(2);
if (!shim || !tools || !packages.length) { process.stderr.write("usage: node forwarders.cjs <shim dir> <tools dir> <package>...\n"); process.exit(2); }
const loader = join(shim, "household-playwright.cjs");

/** Whether an export's target is code a `require` can load (not only types). */
const runtime = (target) => typeof target === "string" ? !target.endsWith(".d.ts") : !!target && typeof target === "object" && Object.entries(target).some(([condition, value]) => condition !== "types" && runtime(value));
/** `target` with each path under the `real` link. */
const underReal = (target) => typeof target === "string" ? `./real/${target.replace(/^\.\//, "")}` : target && typeof target === "object" ? Object.fromEntries(Object.entries(target).map(([condition, value]) => [condition, underReal(value)])) : target;

for (const name of packages) {
  const real = join(tools, "node_modules", name);
  const meta = JSON.parse(readFileSync(join(real, "package.json"), "utf8"));
  const out = join(shim, name);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "forward"), { recursive: true });
  symlinkSync(real, join(out, "real"));
  const given = meta.exports && typeof meta.exports === "object" && !Array.isArray(meta.exports) && Object.keys(meta.exports).every((key) => key.startsWith(".")) ? meta.exports : { ".": meta.main || "./index.js" };
  const exportsMap = {};
  let n = 0;
  for (const [key, target] of Object.entries(given)) {
    if (key.includes("*") || !runtime(target)) { exportsMap[key] = underReal(target); continue; }
    const file = `./forward/${n++}.cjs`;
    const what = key === "./package.json" ? `require(${JSON.stringify(join(real, "package.json"))})` : `require(${JSON.stringify(loader)}).load(${JSON.stringify(key === "." ? name : `${name}/${key.slice(2)}`)})`;
    writeFileSync(join(out, file), `"use strict";\n// ${name}${key === "." ? "" : key.slice(1)} with Household's defaults (${loader}).\nmodule.exports = ${what};\n`);
    exportsMap[key] = file;
  }
  writeFileSync(join(out, "package.json"), `${JSON.stringify({ name: meta.name, version: meta.version, private: true, description: `${name} with Household's defaults, for the standard scout image (household-playwright.cjs)`, ...(exportsMap["."] ? { main: exportsMap["."] } : {}), exports: exportsMap }, null, 2)}\n`);
}
