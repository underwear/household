import { expect, test } from "bun:test";
import { MarkdownBudgetExceeded, markdownTree as markdownNodes } from "./markdown-tree";
import type { ChatNode } from "../src/core/chat-view";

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
      { t: "row", c: [{ t: "cell", c: [{ t: "text", v: "a" }] }, { t: "cell", c: [{ t: "text", v: "b" }] }], head: true },
      { t: "row", c: [{ t: "cell", c: [{ t: "text", v: "1" }] }, { t: "cell", c: [{ t: "text", v: "2" }] }] },
    ] },
  ]);
  expect(new Set(keys(nodes))).toEqual(new Set(["t", "c", "v", "level", "head"]));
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

test("raw HTML is skipped", () => {
  expect(markdownNodes("<div>\n<b>hi</b>\n</div>\n\nafter")).toEqual([{ t: "p", c: [{ t: "text", v: "after" }] }]);
  expect(markdownNodes("a <span onclick=\"x\">b</span> <script>c</script>")).toEqual([{ t: "p", c: [{ t: "text", v: "a b c" }] }]);
});

test("escapes and character references are read once", () => {
  expect(markdownNodes("sk\\-abc \\*not\\* &#45; &lt;b&gt; &amp;lt;")).toEqual([{ t: "p", c: [{ t: "text", v: "sk-abc *not* - <b> &lt;" }] }]);
});

test("an ordered list keeps its first number when it is not 1", () => {
  const item = (v: string): ChatNode => ({ t: "li", c: [{ t: "p", c: [{ t: "text", v }] }] });
  expect(markdownNodes("3. three\n4. four")).toEqual([{ t: "ol", start: 3, c: [item("three"), item("four")] }]);
  expect(markdownNodes("1. one")).toEqual([{ t: "ol", c: [item("one")] }]);
});

test("past its output budget the tree is refused: a wide sparse table, too many nodes", () => {
  expect(() => markdownNodes(`${"|a".repeat(7500)}\n${"|-".repeat(7500)}\n${"a\n".repeat(1990)}`)).toThrow(MarkdownBudgetExceeded);
  expect(() => markdownNodes("**a** ".repeat(10_001))).toThrow(MarkdownBudgetExceeded);
  // Rows keep their own cells: a wide header with short rows is no bigger than it is written.
  const table = markdownNodes(`${"|a".repeat(500)}\n${"|-".repeat(500)}\n${"a\n".repeat(500)}`);
  const row = table[0]?.t === "table" ? table[0].c[1] : undefined;
  expect(row?.t === "row" ? row.c.length : 0).toBe(1);
  expect(() => markdownNodes("x", { nodes: 0, cells: 0 })).toThrow(MarkdownBudgetExceeded);
});

test("character references cannot bring back hidden or bidi characters: every string shows them by their code", () => {
  const nodes = markdownNodes("invoice&#x202E;fdp.exe a&ZeroWidthSpace;b&shy;c &#xE0041; **x &zwj; y** [l&#x200B;ink](https://e.com/) ![a&#8238;lt](x) `c​ode`\n\n[r&#x202E;ef][d]\n\n[d]: https://e.com/&#x202E; \"t\"\n\n```\npre​x\n```");
  const strings = JSON.stringify(nodes);
  for (const code of ["202E", "200B", "00AD", "E0041", "200D"]) expect(strings).toContain(`⟨U+${code}⟩`);
  expect(strings).not.toMatch(/[​-‍‪-‮­]|\u{E0041}/u);
  // A link whose address hides a character is its text.
  expect(markdownNodes("[x](https://e.com/a​b)")).toEqual([{ t: "p", c: [{ t: "text", v: "x" }] }]);
  // Joiners that writing needs stay as they are.
  expect(markdownNodes("👩&zwj;💻 می&zwnj;خواهم")).toEqual([{ t: "p", c: [{ t: "text", v: "👩‍💻 می‌خواهم" }] }]);
});
