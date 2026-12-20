import { expect, test } from "bun:test";
import { join } from "node:path";
import { buildWebBundle } from "../../src/infra/web-bundle";
import { SECURITY_HEADERS } from "../../src/infra/web-server";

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
}, 30_000);
