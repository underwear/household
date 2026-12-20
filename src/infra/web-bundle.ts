import { readdir, stat } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { HouseholdError } from "../core/errors";
import type { WebAssets } from "./web-server";

/** The web chat's Markdown worker, next to the HTML entry: a script of its own, as a Worker must be. */
const MARKDOWN_WORKER = "markdown-worker.ts";

/**
 * Bundles the web UI from its HTML entry with Bun's bundler, in memory (its packages come from `web/node_modules`): the page (`/index.html`), its hashed
 * script and stylesheet (fonts inlined in it as data URLs), and the Markdown worker (`MARKDOWN_WORKER`), its own
 * hashed script on the same origin, which the page names in `<meta name="markdown-worker">` (Bun does not bundle a
 * `new Worker(new URL(…))`). Takes a fraction of a second, so the daemon does it at every start: no build step, no
 * build output in the checkout.
 */
export async function buildWebBundle(entry: string): Promise<WebAssets> {
  const assets: WebAssets = new Map();
  // The worker named by its content, as the page's chunks are (they are served as immutable), and built for a worker:
  // under the plain browser condition a package may pick a build that needs `document` (decode-named-character-reference
  // does), which a worker has not.
  const worker = await bundle(join(dirname(entry), MARKDOWN_WORKER), assets, { naming: { entry: "[name]-[hash].[ext]" }, conditions: ["worker"] });
  await bundle(entry, assets);
  const page = assets.get("/index.html");
  if (!page || worker.length !== 1) throw new HouseholdError("the web UI did not build: no page, or no single Markdown worker script");
  const html = new TextDecoder().decode(page.body).replace("</head>", `<meta name="markdown-worker" content="${worker[0]}"></head>`);
  assets.set("/index.html", { body: new TextEncoder().encode(html), type: page.type });
  return assets;
}

/** Bundles `entry` into `assets`; the paths of its scripts. */
async function bundle(entry: string, assets: WebAssets, options: { naming?: { entry: string }; conditions?: string[] } = {}): Promise<string[]> {
  const result = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    minify: true,
    publicPath: "/",
    ...(options.naming ? { naming: options.naming } : {}),
    ...(options.conditions ? { conditions: options.conditions } : {}),
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    throw: false,
  });
  if (!result.success) {
    throw new HouseholdError(`the web UI did not build (its packages installed? \`bun install --cwd web\`):\n${result.logs.map(String).join("\n")}`);
  }
  const scripts: string[] = [];
  for (const output of result.outputs) {
    const path = output.path.replace(/^\.\//, "/");
    assets.set(path, { body: new Uint8Array(await output.arrayBuffer()), type: output.type });
    if (path.endsWith(".js")) scripts.push(path);
  }
  return scripts;
}

const TYPES: Record<string, string> = {
  html: "text/html;charset=utf-8", js: "text/javascript;charset=utf-8", css: "text/css;charset=utf-8",
  svg: "image/svg+xml", json: "application/json;charset=utf-8", png: "image/png", woff2: "font/woff2",
};

/** Writes a bundle to `dir`, file by file, as a release ships it (`share/web`). */
export async function writeWebBundle(assets: WebAssets, dir: string): Promise<void> {
  for (const [path, { body }] of assets) await Bun.write(join(dir, path), body);
}

/** A bundle a release built ahead (`writeWebBundle`): a compiled house has no bundler inputs to build one from. */
export async function readWebBundle(dir: string): Promise<WebAssets> {
  const assets: WebAssets = new Map();
  for (const name of await readdir(dir, { recursive: true })) {
    const file = join(dir, name);
    if (!(await stat(file)).isFile()) continue;
    const type = TYPES[name.split(".").pop() ?? ""] ?? "application/octet-stream";
    assets.set(`/${name.split(sep).join("/")}`, { body: new Uint8Array(await Bun.file(file).arrayBuffer()), type });
  }
  if (!assets.has("/index.html")) throw new HouseholdError(`the web UI is missing from ${dir}: reinstall Household`);
  return assets;
}
