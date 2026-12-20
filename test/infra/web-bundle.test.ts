import { expect, test } from "bun:test";
import { join } from "node:path";
import { buildWebBundle, readWebBundle, writeWebBundle } from "../../src/infra/web-bundle";
import { SECURITY_HEADERS, serveWeb } from "../../src/infra/web-server";
import { tempDir } from "../helpers";

test("the web bundle carries the Markdown worker as its own hashed script, named in the page, allowed by the CSP", async () => {
  const assets = await buildWebBundle(join(import.meta.dir, "../../web/index.html"));
  const workers = [...assets.keys()].filter((path) => /^\/markdown-worker-[a-z0-9]+\.js$/.test(path));
  expect(workers).toHaveLength(1);
  const page = new TextDecoder().decode(assets.get("/index.html")!.body);
  expect(page).toContain(`<meta name="markdown-worker" content="${workers[0]}"></head>`);
  const worker = new TextDecoder().decode(assets.get(workers[0]!)!.body);
  // One self-contained script with the production parser: no imports to fetch, no development builds.
  expect(worker).not.toMatch(/^import\b|\bimport\s*\(/m);
  expect(worker).not.toContain('("micromark")');
  expect(SECURITY_HEADERS["content-security-policy"]).toContain("worker-src 'self';");
  expect(SECURITY_HEADERS["content-security-policy"]).toContain("script-src 'self';");

  // As a release writes and reads it, and as the server answers it.
  const dir = tempDir();
  await writeWebBundle(assets, dir);
  const read = await readWebBundle(dir);
  expect(read.get(workers[0]!)?.body).toEqual(assets.get(workers[0]!)!.body);
  const web = serveWeb({ port: 0, assets: read, handle: async () => undefined });
  try {
    const origin = `http://127.0.0.1:${web.port}`;
    const served = await fetch(`${origin}${workers[0]}`);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toContain("javascript");
    expect(served.headers.get("cache-control")).toContain("immutable");
    expect(served.headers.get("content-security-policy")).toContain("worker-src 'self'");
    // An old hashed script (a tab open across an upgrade) is 404, never the page.
    const old = await fetch(`${origin}/markdown-worker-0ld0ld.js`);
    expect(old.status).toBe(404);
    expect(old.headers.get("content-type")).not.toContain("html");
    // Any other path still gets the page, which routes in the browser.
    expect((await fetch(`${origin}/workspaces/home`)).headers.get("content-type")).toContain("html");
  } finally {
    await web.stop();
  }
}, 30_000);
