import { expect, test } from "bun:test";
import { decodeEntities, plainNodes, richNodes, richText } from "../../src/core/rich-text";

/**
 * The fastest of three runs, in ms: a busy machine can stall one run past a bound, hardly all three, while a scan that
 * is not linear is slow every time. Measured on an Apple M4: these inputs read in 0.02-10 ms; the tag pattern
 * before 51c7be74, quadratic, took about 450 ms on the 60,000-character ones.
 */
function fastest(run: () => unknown): number {
  const time = () => { const started = performance.now(); run(); return performance.now() - started; };
  return Math.min(time(), time(), time());
}

test("the allowlisted tags become nodes, their synonyms the same ones", () => {
  expect(richNodes("<b>a</b><strong>b</strong><i>c</i><em>d</em><u>e</u><ins>f</ins><s>g</s><strike>h</strike><del>i</del>")).toEqual([
    { t: "b", c: [{ t: "text", v: "a" }] }, { t: "b", c: [{ t: "text", v: "b" }] },
    { t: "i", c: [{ t: "text", v: "c" }] }, { t: "i", c: [{ t: "text", v: "d" }] },
    { t: "u", c: [{ t: "text", v: "e" }] }, { t: "u", c: [{ t: "text", v: "f" }] },
    { t: "s", c: [{ t: "text", v: "g" }] }, { t: "s", c: [{ t: "text", v: "h" }] }, { t: "s", c: [{ t: "text", v: "i" }] },
  ]);
  expect(richNodes("Run <code>ls</code><br>then:\n<pre>a\nb</pre><blockquote expandable>said <b>this</b></blockquote>")).toEqual([
    { t: "text", v: "Run " }, { t: "code", v: "ls" }, { t: "br" }, { t: "text", v: "then:\n" },
    { t: "pre", v: "a\nb" }, { t: "quote", c: [{ t: "text", v: "said " }, { t: "b", c: [{ t: "text", v: "this" }] }] },
  ]);
  expect(richNodes('<pre><code class="language-ts">let a = 1;</code></pre>')).toEqual([{ t: "pre", v: "let a = 1;", lang: "ts" }]);
  expect(richNodes('<pre><code class="language-x&quot; onclick=&quot;y">z</code></pre>')).toEqual([{ t: "pre", v: "z" }]);
  expect(richNodes('<span class="tg-spoiler">hidden</span> and <tg-spoiler>more</tg-spoiler>')).toEqual([{ t: "text", v: "hidden and more" }]);
});

test("any other tag, a stray closing tag and an unclosed one are text as written", () => {
  expect(richNodes("<div>x</div>")).toEqual([{ t: "text", v: "<div>x</div>" }]);
  expect(richNodes('<img src="https://e.com/a.png"> <script>alert(1)</script>')).toEqual([{ t: "text", v: '<img src="https://e.com/a.png"> <script>alert(1)</script>' }]);
  expect(richNodes("<span>plain</span>")).toEqual([{ t: "text", v: "<span>plain</span>" }]);
  expect(richNodes("a</b> <i>open")).toEqual([{ t: "text", v: "a</b> <i>open" }]);
  // Inside code, tags are code: only the code's own end closes it.
  expect(richNodes("<code><b>x</b></code>")).toEqual([{ t: "code", v: "<b>x</b>" }]);
  expect(richNodes("<pre><i>a</pre>")).toEqual([{ t: "pre", v: "<i>a" }]);
});

test("entities are decoded once; what is not one stays as written", () => {
  expect(richNodes("a &lt;b&gt; &amp;lt; &quot;q&quot; &#39; &#x41; &nosuch; && &")).toEqual([{ t: "text", v: "a <b> &lt; \"q\" ' A &nosuch; && &" }]);
  expect(richNodes("<code>a &amp;&amp; b</code> <pre>x && y</pre>")).toEqual([{ t: "code", v: "a && b" }, { t: "text", v: " " }, { t: "pre", v: "x && y" }]);
  expect(decodeEntities("&#0; &#xD800; &#x110000;")).toBe("&#0; &#xD800; &#x110000;");
});

test("a link keeps its address only for http(s) and mailto, its first href counting", () => {
  expect(richNodes('<a href="https://example.com/a?b=1&amp;c=2">site</a>')).toEqual([{ t: "a", url: "https://example.com/a?b=1&c=2", c: [{ t: "text", v: "site" }] }]);
  expect(richNodes('<a href="mailto:me@example.com">mail</a>')).toEqual([{ t: "a", url: "mailto:me@example.com", c: [{ t: "text", v: "mail" }] }]);
  expect(richNodes("<a href='/workspaces/home/bots/sib'>bot</a>")).toEqual([{ t: "text", v: "bot" }]);
  expect(richNodes('<a href="https://first.example" href="javascript:x">x</a>')).toEqual([{ t: "a", url: "https://first.example", c: [{ t: "text", v: "x" }] }]);
  expect(richNodes('<a href="javascript:x" href="https://second.example">x</a>')).toEqual([{ t: "text", v: "x" }]);
  for (const href of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,x", " https://e.com", "java&#9;script:x", "//evil.example/x", "tg://resolve", "/other"])
    expect(richNodes(`<a href="${href}">go <b>there</b></a>`)).toEqual([{ t: "text", v: "go " }, { t: "b", c: [{ t: "text", v: "there" }] }]);
  expect(richNodes("<a>no address</a>")).toEqual([{ t: "text", v: "<a>no address</a>" }]);
});

test("richText: the leaves, each block on its own line", () => {
  expect(richText("Done:\n<blockquote>a <b>b</b></blockquote>\nnext <code>c</code>")).toBe("Done:\na b\nnext c");
  expect(richText([{ t: "p", c: [{ t: "text", v: "one" }] }, { t: "table", c: [{ t: "row", c: [{ t: "cell", c: [{ t: "text", v: "a" }] }, { t: "cell", c: [{ t: "text", v: "b" }] }] }] }, { t: "hr" }, { t: "p", c: [{ t: "image", alt: "pic" }, { t: "br" }, { t: "text", v: "two" }] }]))
    .toBe("one\na\tb\n---\npic\ntwo");
});

test("what an outer closing tag passes over unwinds as text, never as formatting", () => {
  expect(richNodes("<b>bold <i>open</b> after")).toEqual([{ t: "b", c: [{ t: "text", v: "bold <i>open" }] }, { t: "text", v: " after" }]);
  expect(richNodes("<blockquote><a href=\"https://e.com\">x</blockquote>")).toEqual([{ t: "quote", c: [{ t: "text", v: '<a href="https://e.com">x' }] }]);
  // A pre's own code closes with it.
  expect(richNodes('<pre><code class="language-ts">x</pre>')).toEqual([{ t: "pre", v: "x", lang: "ts" }]);
  // An unclosed tag's source is decoded like every other text.
  expect(richNodes('<b title="&amp;lt;">x')).toEqual([{ t: "text", v: '<b title="&lt;">x' }]);
});

test("bounded: long input is text as written, deep nesting is text, unterminated tags stay linear", () => {
  const long = "<b>x</b>".repeat(9000);
  expect(richNodes(long)).toEqual([{ t: "text", v: long }]);
  const deep = richNodes("<b>".repeat(40) + "x" + "</b>".repeat(40));
  expect(JSON.stringify(deep)).toContain("<b>");
  for (const input of ["<a ".repeat(20000), '<a href="'.repeat(7000), "<b>".repeat(20000)]) expect(fastest(() => richNodes(input))).toBeLessThan(200);
});

test("attributes read in one pass: a long run of spaces in a tag stays fast", () => {
  for (const input of [`<b${" ".repeat(60_000)}!>`, `<b${" a".repeat(30_000)}!>`, `<a${" href='x'".repeat(6000)}>x</a>`]) expect(fastest(() => richNodes(input))).toBeLessThan(200);
});

test("tags are found in one scan: an unterminated tag with a long name or many quotes stays fast, and stays text", () => {
  for (const input of [`<${"a".repeat(60_000)}`, `<a${"b1".repeat(30_000)} `, `<a x="${"y".repeat(60_000)}`, '<a x="'.repeat(10_000)]) {
    expect(richNodes(input)).toEqual([{ t: "text", v: input }]);
    expect(fastest(() => richNodes(input))).toBeLessThan(200);
  }
  // A quoted `>` stays inside its tag; a `<` never does.
  expect(richNodes('<a href="https://e.com/?q=>">x</a>')).toEqual([{ t: "a", url: "https://e.com/?q=>", c: [{ t: "text", v: "x" }] }]);
  expect(richNodes('<a href="x<y">z</a>')).toEqual([{ t: "text", v: '<a href="x<y">z</a>' }]);
});

test("Household's plain text: a span between backticks is code, the rest as written", () => {
  expect(plainNodes("Usage: `/secret <name> <value>`: the value.\nNext")).toEqual([{ t: "text", v: "Usage: " }, { t: "code", v: "/secret <name> <value>" }, { t: "text", v: ": the value.\nNext" }]);
  expect(plainNodes("no code, a lone ` and <b>tags</b>")).toEqual([{ t: "text", v: "no code, a lone ` and <b>tags</b>" }]);
  expect(plainNodes("`a`")).toEqual([{ t: "code", v: "a" }]);
  expect(plainNodes("")).toEqual([]);
});
