import { expect, test } from "bun:test";
import { markdownNodes, mdastNodes } from "../../src/app/chat-markdown";
import type { ChatNode } from "../../src/core/chat-view";

/** Every key of every node: only ChatNode's own fields come out. */
const keys = (nodes: ChatNode[]): string[] => nodes.flatMap((node) => [...Object.keys(node), ...("c" in node ? keys(node.c) : [])]);

test("blocks map to blocks and marks to marks, with no positions or other fields", () => {
  const nodes = markdownNodes("## Plan\n\nSome **bold**, *it*, ~~gone~~ and `code`  \nnext\n\n> quoted\n\n1. one\n2. two\n\n- [x] done\n- [ ] open\n\n---\n\n| a | b |\n|:-|-:|\n| 1 | 2 |");
  expect(nodes).toEqual([
    { t: "h", level: 2, c: [{ t: "text", v: "Plan" }] },
    { t: "p", c: [{ t: "text", v: "Some " }, { t: "b", c: [{ t: "text", v: "bold" }] }, { t: "text", v: ", " }, { t: "i", c: [{ t: "text", v: "it" }] }, { t: "text", v: ", " },
      { t: "s", c: [{ t: "text", v: "gone" }] }, { t: "text", v: " and " }, { t: "code", v: "code" }, { t: "br" }, { t: "text", v: "next" }] },
    { t: "quote", c: [{ t: "p", c: [{ t: "text", v: "quoted" }] }] },
    { t: "ol", c: [{ t: "li", c: [{ t: "p", c: [{ t: "text", v: "one" }] }] }, { t: "li", c: [{ t: "p", c: [{ t: "text", v: "two" }] }] }] },
    { t: "ul", c: [{ t: "li", c: [{ t: "p", c: [{ t: "text", v: "☑ done" }] }] }, { t: "li", c: [{ t: "p", c: [{ t: "text", v: "☐ open" }] }] }] },
    { t: "hr" },
    { t: "table", c: [
      { t: "row", c: [{ t: "cell", c: [{ t: "text", v: "a" }] }, { t: "cell", c: [{ t: "text", v: "b" }] }] },
      { t: "row", c: [{ t: "cell", c: [{ t: "text", v: "1" }] }, { t: "cell", c: [{ t: "text", v: "2" }] }] },
    ] },
  ]);
  expect(new Set(keys(nodes))).toEqual(new Set(["t", "c", "v", "level"]));
});

test("a code block keeps its language only as a plain name, never its meta; `&&` stays `&&`", () => {
  expect(markdownNodes("```ts title=\"x.ts\" {1}\nif (a && b) {}\n```")).toEqual([{ t: "pre", v: "if (a && b) {}", lang: "ts" }]);
  expect(markdownNodes("```c++\nx\n```")).toEqual([{ t: "pre", v: "x", lang: "c++" }]);
  expect(markdownNodes("```<img/src=x>\nx\n```")).toEqual([{ t: "pre", v: "x" }]);
  expect(markdownNodes("```" + "a".repeat(33) + "\nx\n```")).toEqual([{ t: "pre", v: "x" }]);
  expect(markdownNodes("Run `a && b` &amp;&amp; done")).toEqual([{ t: "p", c: [{ t: "text", v: "Run " }, { t: "code", v: "a && b" }, { t: "text", v: " && done" }] }]);
});

test("links only for http(s) and mailto; images as their description", () => {
  expect(markdownNodes('[site](https://example.com "title") <https://auto.example> www.gfm.example me@example.com')).toEqual([{ t: "p", c: [
    { t: "a", url: "https://example.com", c: [{ t: "text", v: "site" }] }, { t: "text", v: " " },
    { t: "a", url: "https://auto.example", c: [{ t: "text", v: "https://auto.example" }] }, { t: "text", v: " " },
    { t: "a", url: "http://www.gfm.example", c: [{ t: "text", v: "www.gfm.example" }] }, { t: "text", v: " " },
    { t: "a", url: "mailto:me@example.com", c: [{ t: "text", v: "me@example.com" }] },
  ] }]);
  for (const url of ["javascript:alert(1)", "data:text/html;base64,PHNjcmlwdD4=", "vbscript:x", "/workspaces/a", "file:///etc/passwd"])
    expect(markdownNodes(`[click **me**](${url})`)).toEqual([{ t: "p", c: [{ t: "text", v: "click " }, { t: "b", c: [{ t: "text", v: "me" }] }] }]);
  expect(markdownNodes("<javascript:alert(1)>")).toEqual([{ t: "p", c: [{ t: "text", v: "javascript:alert(1)" }] }]);
  expect(markdownNodes('![a cat](https://tracker.example/p.png "t")')).toEqual([{ t: "p", c: [{ t: "image", alt: "a cat" }] }]);
});

test("references and definitions stay text: never resolved into a link", () => {
  expect(markdownNodes("[full][x], [collapsed][], [x] and ![pic][x]\n\n[x]: https://example.com \"T\"\n[collapsed]: javascript:alert(1)")).toEqual([
    { t: "p", c: [{ t: "text", v: "[full][x], [collapsed][], [x] and ![pic][x]" }] },
    { t: "p", c: [{ t: "text", v: "[x]: https://example.com \"T\"" }] },
    { t: "p", c: [{ t: "text", v: "[collapsed]: javascript:alert(1)" }] },
  ]);
  expect(markdownNodes("Said so[^1].\n\n[^1]: The **source**.")).toEqual([
    { t: "p", c: [{ t: "text", v: "Said so[^1]." }] },
    { t: "p", c: [{ t: "text", v: "[^1]: The " }, { t: "b", c: [{ t: "text", v: "source" }] }, { t: "text", v: "." }] },
  ]);
});

test("raw HTML is text as written: `<div>` stays `<div>`", () => {
  expect(markdownNodes("<div>\n<b>hi</b>\n</div>")).toEqual([{ t: "p", c: [{ t: "text", v: "<div>\n<b>hi</b>\n</div>" }] }]);
  expect(markdownNodes("a <span onclick=\"x\">b</span> <script>c</script>")).toEqual([{ t: "p", c: [{ t: "text", v: "a <span onclick=\"x\">b</span> <script>c</script>" }] }]);
});

test("escapes and character references are read once", () => {
  expect(markdownNodes("sk\\-abc \\*not\\* &#45; &lt;b&gt; &amp;lt;")).toEqual([{ t: "p", c: [{ t: "text", v: "sk-abc *not* - <b> &lt;" }] }]);
});

test("a node the mapper does not know is its plain text, with nothing else of it", () => {
  const tree = { type: "root", children: [
    { type: "mdxJsxFlowElement", name: "Card", attributes: [{ href: "javascript:x" }], children: [{ type: "paragraph", children: [{ type: "text", value: "inside" }] }] },
    { type: "paragraph", children: [{ type: "text", value: "a " }, { type: "mdxTextExpression", value: "1 + 1" }, { type: "text", value: " b" }, { type: "leafDirective", children: [] }] },
  ] } as unknown as Parameters<typeof mdastNodes>[0];
  expect(mdastNodes(tree)).toEqual([{ t: "p", c: [{ t: "text", v: "inside" }] }, { t: "p", c: [{ t: "text", v: "a 1 + 1 b" }] }]);
});

test("an ordered list keeps its first number when it is not 1", () => {
  const item = (v: string): ChatNode => ({ t: "li", c: [{ t: "p", c: [{ t: "text", v }] }] });
  expect(markdownNodes("3. three\n4. four")).toEqual([{ t: "ol", start: 3, c: [item("three"), item("four")] }]);
  expect(markdownNodes("0. zero")).toEqual([{ t: "ol", start: 0, c: [item("zero")] }]);
  expect(markdownNodes("1. one")).toEqual([{ t: "ol", c: [item("one")] }]);
  expect(markdownNodes("- a")).toEqual([{ t: "ul", c: [item("a")] }]);
});

test("a parser that throws leaves the text as one plain paragraph", () => {
  const broken = () => { throw new Error("assertion"); };
  expect(markdownNodes("**a** [b](javascript:x)\n\nc", broken)).toEqual([{ t: "p", c: [{ t: "text", v: "**a** [b](javascript:x)\n\nc" }] }]);
  expect(markdownNodes("", broken)).toEqual([]);
});

test("input the parser could stall or overflow on is one plain paragraph, fast", () => {
  const inputs = [
    "- ".repeat(6000) + "x", ">".repeat(100000) + " x", "x".repeat(64 * 1024 + 1),
    "a_ ".repeat(20000), "]\n".repeat(30000), "a <?".repeat(15000), "[".repeat(30000) + "a" + "](b)".repeat(5000),
    Array.from({ length: 250 }, (_, i) => " ".repeat(i * 2) + "- a").join("\n"),
  ];
  for (const input of inputs) {
    const started = performance.now();
    expect(markdownNodes(input)).toEqual([{ t: "p", c: [{ t: "text", v: input }] }]);
    expect(performance.now() - started).toBeLessThan(200);
  }
  // Within the bounds, Markdown is Markdown.
  expect(markdownNodes("> - 1. deep enough")).toEqual([{ t: "quote", c: [{ t: "ul", c: [{ t: "li", c: [{ t: "ol", c: [{ t: "li", c: [{ t: "p", c: [{ t: "text", v: "deep enough" }] }] }] }] }] }] }]);
});

test("a tree deeper than the mapper goes is its text there; one that overflows is the plain paragraph", () => {
  type Tree = Parameters<typeof mdastNodes>[0];
  const nested = (depth: number) => {
    let node: unknown = { type: "text", value: "deep" };
    for (let level = 0; level < depth; level++) node = { type: "blockquote", children: [node] };
    return { type: "root", children: [node] } as unknown as Tree;
  };
  const shallow = JSON.stringify(mdastNodes(nested(200)));
  expect(shallow).toContain('"v":"deep"');
  expect(shallow.split('"quote"').length - 1).toBeLessThan(100);
  expect(markdownNodes("whatever", () => nested(200000))).toEqual([{ t: "p", c: [{ t: "text", v: "whatever" }] }]);
});
