import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatNode } from "../src/core/chat-view";
import { bindMarkdownBody, ChatBodyView, ChatNodes, shownTree, type MarkdownBodyState } from "./components/chat-body";
import { MARKDOWN_RENDERER_OPTIONS, MarkdownRenderer, markdownKey, type MarkdownAnswer, type MarkdownPort, type MarkdownRequest } from "./markdown-renderer";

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
  expect(renderToStaticMarkup(<ChatBodyView id="m3" body={{ markup: "nodes", nodes: [{ t: "text", v: "n" }] }} renderer={renderer} recency={0} />)).toBe('<div class="chat-rich chat-lines">n</div>');
});

/** A renderer whose worker answers every message with one paragraph of its text, at once. */
function echoing() {
  return new MarkdownRenderer(echoing0().spawn, { setTimeout: () => 0, clearTimeout: () => {} });
}
function echoing0() {
  return { spawn: () => {
    const port: MarkdownPort = {
      onmessage: null, onerror: null, onmessageerror: null, terminate() {},
      postMessage({ id, text }: MarkdownRequest) { queueMicrotask(() => port.onmessage?.({ data: { id, nodes: [{ t: "p", c: [{ t: "b", c: [{ t: "text", v: text }] }] }] } as MarkdownAnswer })); },
    };
    queueMicrotask(() => port.onmessage?.({ data: { ready: true } }));
    return port;
  } };
}

test("a body starts plain even when its tree is cached, and shows one only for its exact text once granted", async () => {
  const renderer = echoing();
  await renderer.render("m1", "first");
  // Cached, and still plain until the page budget grants it.
  expect(renderToStaticMarkup(<ChatBodyView id="m1" body={{ markup: "markdown", text: "first" }} renderer={renderer} recency={0} />))
    .toBe('<div class="chat-plain">first</div>');
  const body = holder();
  const first = { renderer, id: "m1", text: "first" };
  const bound = bindMarkdownBody(first, markdownKey("m1", "first")!, 0, body.set);
  expect(shownTree(bound.registration, body.state)).toEqual([{ t: "p", c: [{ t: "b", c: [{ t: "text", v: "first" }] }] }]);
  bound.unbind();
  // Edited: a new registration, and its tree is still on its way.
  const edited = { renderer, id: "m1", text: "first, edited" };
  const again = bindMarkdownBody(edited, markdownKey("m1", "first, edited")!, 0, body.set);
  expect(shownTree(again.registration, body.state)).toBeUndefined();
  await renderer.render("m1", "first, edited");
  await Promise.resolve();
  expect(shownTree(again.registration, body.state)).toEqual([{ t: "p", c: [{ t: "b", c: [{ t: "text", v: "first, edited" }] }] }]);
  again.unbind();
});

/** A body's state as the component keeps it, outside React. */
function holder() {
  const body: { state: MarkdownBodyState; set: Parameters<typeof bindMarkdownBody>[3] } = {
    state: {},
    set: { tree: (tree) => { body.state = { ...body.state, tree }; }, grant: (grant) => { body.state = { ...body.state, grant }; } },
  };
  return body;
}
/** A renderer with room for 10 nodes, and a reply of 3 cached in it. */
async function small() {
  const renderer = new MarkdownRenderer(echoing0().spawn, { setTimeout: () => 0, clearTimeout: () => {} }, { ...MARKDOWN_RENDERER_OPTIONS, pageNodes: 10 });
  await renderer.render("m1", "reply");
  return renderer;
}
const newer = (renderer: MarkdownRenderer) => [0, 1].map((recency) => { const entry = renderer.register(`n${recency}`, recency, () => {}); entry.resize(5); return entry; });

test("a grant belongs to one registration: A → B → A into a full budget stays plain until room frees", async () => {
  const a = await small(), b = await small(), body = holder();
  const inA = bindMarkdownBody({ renderer: a, id: "m1", text: "reply" }, markdownKey("m1", "reply")!, 2, body.set);
  expect(shownTree(inA.registration, body.state)).toBeDefined();
  inA.unbind();
  const inB = bindMarkdownBody({ renderer: b, id: "m1", text: "reply" }, markdownKey("m1", "reply")!, 2, body.set);
  inB.unbind();
  // Meanwhile two newer replies fill A.
  const filling = newer(a);
  const back = bindMarkdownBody({ renderer: a, id: "m1", text: "reply" }, markdownKey("m1", "reply")!, 2, body.set);
  expect(shownTree(back.registration, body.state)).toBeUndefined();
  expect(shownTree(inA.registration, body.state)).toBeUndefined(); // the old grant is gone with its registration
  filling[0]!.release();
  expect(shownTree(back.registration, body.state)).toBeDefined();
  back.unbind();
  filling[1]!.release();
});

test("plain → Markdown → plain → Markdown on one renderer never reuses a stale grant", async () => {
  const renderer = await small(), body = holder();
  const once = bindMarkdownBody({ renderer, id: "m1", text: "reply" }, markdownKey("m1", "reply")!, 2, body.set);
  expect(shownTree(once.registration, body.state)).toBeDefined();
  once.unbind(); // the body turns plain
  const filling = newer(renderer);
  const twice = bindMarkdownBody({ renderer, id: "m1", text: "reply" }, markdownKey("m1", "reply")!, 2, body.set);
  expect(shownTree(twice.registration, body.state)).toBeUndefined();
  for (const entry of filling) entry.release();
  expect(shownTree(twice.registration, body.state)).toBeDefined();
  twice.unbind();
});