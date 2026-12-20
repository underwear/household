// The web chat's Markdown worker: parses a bot's Markdown off the page's thread (markdown-renderer.ts sends it,
// and stops this worker when it takes too long). Built as its own script by src/infra/web-bundle.ts.
import type { MarkdownAnswer, MarkdownRequest } from "./markdown-renderer";
import { markdownTree } from "./markdown-tree";

/** What this file needs of a dedicated worker's global scope (the page's types know only a window's). */
interface WorkerScope {
  postMessage(message: MarkdownAnswer): void;
  addEventListener(type: "message", listener: (event: { data: MarkdownRequest }) => void): void;
}

const scope = globalThis as unknown as WorkerScope;
scope.addEventListener("message", ({ data }) => {
  // Past its budget, or failing (a stack too deep): plain text.
  try { scope.postMessage({ id: data.id, nodes: markdownTree(data.text) }); }
  catch { scope.postMessage({ id: data.id, plain: true }); }
});
scope.postMessage({ ready: true });
