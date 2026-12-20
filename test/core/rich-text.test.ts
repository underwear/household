import { expect, test } from "bun:test";
import { decodeEntities, richNodes, richText } from "../../src/core/rich-text";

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

test("a link keeps its address only for http(s), mailto or the admin's own paths", () => {
  expect(richNodes('<a href="https://example.com/a?b=1&amp;c=2">site</a>')).toEqual([{ t: "a", url: "https://example.com/a?b=1&c=2", c: [{ t: "text", v: "site" }] }]);
  expect(richNodes('<a href="mailto:me@example.com">mail</a>')).toEqual([{ t: "a", url: "mailto:me@example.com", c: [{ t: "text", v: "mail" }] }]);
  expect(richNodes("<a href='/workspaces/home/bots/sib'>bot</a>")).toEqual([{ t: "a", url: "/workspaces/home/bots/sib", c: [{ t: "text", v: "bot" }] }]);
  for (const href of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,x", " https://e.com", "java&#9;script:x", "//evil.example/x", "tg://resolve", "/other"])
    expect(richNodes(`<a href="${href}">go <b>there</b></a>`)).toEqual([{ t: "text", v: "go " }, { t: "b", c: [{ t: "text", v: "there" }] }]);
  expect(richNodes("<a>no address</a>")).toEqual([{ t: "text", v: "<a>no address</a>" }]);
});

test("richText: the leaves, each block on its own line", () => {
  expect(richText("Done:\n<blockquote>a <b>b</b></blockquote>\nnext <code>c</code>")).toBe("Done:\na b\nnext c");
  expect(richText([{ t: "p", c: [{ t: "text", v: "one" }] }, { t: "table", c: [{ t: "row", c: [{ t: "cell", c: [{ t: "text", v: "a" }] }, { t: "cell", c: [{ t: "text", v: "b" }] }] }] }, { t: "hr" }, { t: "p", c: [{ t: "image", alt: "pic" }, { t: "br" }, { t: "text", v: "two" }] }]))
    .toBe("one\na\tb\n---\npic\ntwo");
});
