import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatNode } from "../src/core/chat-view";
import { bindMarkdownBody, ChatBodyView, ChatNodes, shownTree, type MarkdownBodyState } from "./components/chat-body";
import { MarkdownRenderer, markdownKey, type MarkdownAnswer, type MarkdownPort, type MarkdownRequest } from "./markdown-renderer";

const idle = () => new MarkdownRenderer(() => { throw new Error("no worker in this test"); }, { setTimeout: () => 0, clearTimeout: () => {} });

test("a tree renders as React elements only: text is text, links only http(s) and mailto, images never loaded", () => {
  const nodes: ChatNode[] = [
    { t: "h", level: 2, c: [{ t: "text", v: "<script>alert(1)</script>" }] },
    { t: "p", c: [{ t: "b", c: [{ t: "text", v: "bold" }] }, { t: "a", url: "https://e.com/x", c: [{ t: "text", v: "ok" }] }, { t: "a", url: "javascript:alert(1)", c: [{ t: "text", v: "no" }] }, { t: "image", alt: "cat" }] },
    { t: "ol", start: 3, c: [{ t: "li", c: [{ t: "text", v: "three" }] }] },
    { t: "pre", v: "a && b", lang: "sh" },
    { t: "table", c: [{ t: "row", c: [{ t: "cell", c: [{ t: "text", v: "x" }] }] }] },
  ];
  const html = renderToStaticMarkup(<ChatNodes nodes={nodes} />);
  expect(html).toContain("<h2>&lt;script&gt;alert(1)&lt;/script&gt;</h2>");
  expect(html).toContain('<a href="https://e.com/x" target="_blank" rel="noopener noreferrer nofollow">ok</a>');
  expect(html).not.toContain("javascript:");
  expect(html).not.toContain("<img");
  expect(html).toContain('<ol start="3">');
  expect(html).toContain('<pre data-lang="sh"><code>a &amp;&amp; b</code></pre>');
  expect(html).toContain("<table><tbody><tr><td>x</td></tr></tbody></table>");
});

test("a bot's Markdown shows as plain text until its tree is rendered; plain text as written", () => {
  const renderer = idle();
  expect(renderToStaticMarkup(<ChatBodyView id="m1" body={{ markup: "markdown", text: "**a**\n<b>x</b>" }} renderer={renderer} recency={0} />))
    .toBe('<div class="chat-plain">**a**\n&lt;b&gt;x&lt;/b&gt;</div>');
  expect(renderToStaticMarkup(<ChatBodyView id="m2" body={{ markup: "plain", text: "line" }} renderer={renderer} recency={0} />)).toBe('<div class="chat-plain">line</div>');
  expect(renderToStaticMarkup(<ChatBodyView id="m3" body={{ markup: "nodes", nodes: [{ t: "text", v: "n" }] }} renderer={renderer} recency={0} />)).toBe('<div class="chat-rich">n</div>');
});

/** A renderer whose worker answers every message with one paragraph of its text, at once. */
function echoing() {
  return new MarkdownRenderer(() => {
    const port: MarkdownPort = {
      onmessage: null, onerror: null, onmessageerror: null, terminate() {},
      postMessage({ id, text }: MarkdownRequest) { queueMicrotask(() => port.onmessage?.({ data: { id, nodes: [{ t: "p", c: [{ t: "b", c: [{ t: "text", v: text }] }] }] } as MarkdownAnswer })); },
    };
    queueMicrotask(() => port.onmessage?.({ data: { ready: true } }));
    return port;
  }, { setTimeout: () => 0, clearTimeout: () => {} });
}

test("a body starts plain even when its tree is cached, and shows one only for its exact text once granted", async () => {
  const renderer = echoing();
  await renderer.render("m1", "first");
  // Cached, and still plain until the page budget grants it.
  expect(renderToStaticMarkup(<ChatBodyView id="m1" body={{ markup: "markdown", text: "first" }} renderer={renderer} recency={0} />))
    .toBe('<div class="chat-plain">first</div>');
  let state: MarkdownBodyState = {};
  const set = { tree: (tree: NonNullable<MarkdownBodyState["tree"]>) => { state = { ...state, tree }; }, grant: (grant: NonNullable<MarkdownBodyState["grant"]>) => { state = { ...state, grant }; } };
  const key = markdownKey("m1", "first")!;
  const bound = bindMarkdownBody(renderer, "m1", "first", key, 0, set);
  expect(shownTree(key, state)).toEqual([{ t: "p", c: [{ t: "b", c: [{ t: "text", v: "first" }] }] }]);
  // Edited: the old tree and grant belong to the old text.
  const edited = markdownKey("m1", "first, edited")!;
  expect(shownTree(edited, state)).toBeUndefined();
  bound.unbind();
  const again = bindMarkdownBody(renderer, "m1", "first, edited", edited, 0, set);
  expect(shownTree(edited, state)).toBeUndefined(); // its tree is still on its way
  await renderer.render("m1", "first, edited");
  await Promise.resolve();
  expect(shownTree(edited, state)).toEqual([{ t: "p", c: [{ t: "b", c: [{ t: "text", v: "first, edited" }] }] }]);
  again.unbind();
});
