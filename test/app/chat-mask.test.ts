import { expect, test } from "bun:test";
import { markdownNodes, mdastNodes } from "../../src/app/chat-markdown";
import { chatMasker, maskEntry, maskLive, maskNodes } from "../../src/app/chat-mask";
import type { ChatEntryView, ChatNode } from "../../src/core/chat-view";
import { richNodes, richText } from "../../src/core/rich-text";

const KEY = "sk-live-4f9a2b7c";
const SECRETS = [KEY, "hunter2pass", "ab"];
const R = "[redacted]";

/** Every string in a tree. */
const strings = (nodes: ChatNode[]): string[] => nodes.flatMap((node) => [
  ...("v" in node ? [node.v] : []), ...("lang" in node && node.lang ? [node.lang] : []), ...("url" in node ? [node.url] : []), ...("alt" in node ? [node.alt] : []),
  ...("c" in node ? strings(node.c) : []),
]);
const shown = (nodes: ChatNode[]) => strings(nodes).join(" ");

test("each leaf is masked: text, code, code blocks, link text and image descriptions", () => {
  const masked = maskNodes(markdownNodes(`Key ${KEY}, \`${KEY}\`, [${KEY}](https://example.com) ![${KEY}](https://e.com/x.png)\n\n\`\`\`\nexport KEY=${KEY}\n\`\`\``), SECRETS);
  expect(shown(masked)).not.toContain(KEY);
  expect(masked).toEqual([
    { t: "p", c: [{ t: "text", v: `Key ${R}, ` }, { t: "code", v: R }, { t: "text", v: ", " }, { t: "a", url: "https://example.com", c: [{ t: "text", v: R }] }, { t: "text", v: " " }, { t: "image", alt: R }] },
    { t: "pre", v: `export KEY=${R}` },
  ]);
  // Two characters are not a credential: "ab" stays.
  expect(maskNodes([{ t: "text", v: "abc" }], SECRETS)).toEqual([{ t: "text", v: "abc" }]);
});

test("a secret in a code block's language is masked, and the language dropped; meta never comes", () => {
  expect(maskNodes(markdownNodes(`\`\`\`${KEY}\nx\n\`\`\``), SECRETS)).toEqual([{ t: "pre", v: "x" }]);
  expect(maskNodes([{ t: "pre", v: "x", lang: KEY }], SECRETS)).toEqual([{ t: "pre", v: "x" }]);
  expect(maskNodes(markdownNodes(`\`\`\`sh ${KEY}\nx\n\`\`\``), SECRETS)).toEqual([{ t: "pre", v: "x", lang: "sh" }]);
});

test("a link whose address holds a secret is its text", () => {
  expect(maskNodes(markdownNodes(`[docs](https://example.com/?key=${KEY})`), SECRETS)).toEqual([{ t: "p", c: [{ t: "text", v: "docs" }] }]);
  expect(maskNodes(markdownNodes(`<https://example.com/${encodeURIComponent(KEY)}>`), SECRETS)).toEqual([{ t: "p", c: [{ t: "text", v: `https://example.com/${R}` }] }]);
  // A link that may not open is no link, whatever made the tree.
  expect(maskNodes([{ t: "a", url: "javascript:alert(1)", c: [{ t: "text", v: "x" }] }], SECRETS)).toEqual([{ t: "text", v: "x" }]);
});

test("a secret escaped, split by marks or code, or written as references is masked, its block made plain", () => {
  const cases = [
    "sk\\-live\\-4f9a2b7c", // escaped: the parser reads it whole
    "sk-live-**4f9a2b7c**", // split by emphasis
    "sk-live-`4f9a2b7c`", // split by code
    "sk&#45;live&#x2D;4f9a2b7c", // character references
    "s*k*-live-~~4f9a~~2b7c",
  ];
  for (const markdown of cases) {
    const masked = maskNodes(markdownNodes(`Here: ${markdown} ok\n\nClean **line**`), SECRETS);
    expect(richText(masked)).toBe(`Here: ${R} ok\nClean line`);
    expect(masked[1]).toEqual({ t: "p", c: [{ t: "text", v: "Clean " }, { t: "b", c: [{ t: "text", v: "line" }] }] }); // the other block keeps its marks
  }
  // Raw HTML is text as written: its references and escapes are read for the check.
  expect(maskNodes(markdownNodes("<div>\nsk&#45;live-4f9a2b7c\n</div>"), SECRETS)).toEqual([{ t: "p", c: [{ t: "text", v: "<div>" }, { t: "br" }, { t: "text", v: R }, { t: "br" }, { t: "text", v: "</div>" }] }]);
  expect(shown(maskNodes(markdownNodes("<p>sk\\-live\\-4f9a2b7c</p>"), SECRETS))).not.toContain("4f9a2b7c");
  // Household HTML: a run of inline nodes is checked whole and stays inline.
  expect(maskNodes(richNodes("Key: <b>sk-live-</b><i>4f9a2b7c</i>\n<blockquote>fine</blockquote>"), SECRETS)).toEqual([
    { t: "text", v: `Key: ${R}` }, { t: "br" }, { t: "quote", c: [{ t: "text", v: "fine" }] },
  ]);
  expect(maskNodes(richNodes("<code>sk-live-&#52;f9a2b7c</code>"), SECRETS)).toEqual([{ t: "code", v: R }]);
});

test("`&&` in a code block stays `&&`; `<div>` stays text", () => {
  expect(maskNodes(markdownNodes("```sh\nmake && make install\n```\n\n<div>x</div>"), SECRETS)).toEqual([
    { t: "pre", v: "make && make install", lang: "sh" }, { t: "p", c: [{ t: "text", v: "<div>x</div>" }] },
  ]);
  expect(maskNodes(richNodes("<pre>a &amp;&amp; b</pre>"), SECRETS)).toEqual([{ t: "pre", v: "a && b" }]);
});

test("an unknown node becomes its text, masked", () => {
  const tree = { type: "root", children: [{ type: "containerDirective", name: "x", children: [{ type: "text", value: `the key ${KEY}` }] }] } as unknown as Parameters<typeof mdastNodes>[0];
  expect(maskNodes(mdastNodes(tree), SECRETS)).toEqual([{ t: "p", c: [{ t: "text", v: `the key ${R}` }] }]);
});

test("hidden characters show by their code in every string of the tree, after masking", () => {
  const z = "\u{200B}";
  const masked = maskNodes([
    { t: "p", c: [{ t: "text", v: `a${z}b` }, { t: "code", v: `c${z}` }, { t: "a", url: `https://e.com/${z}`, c: [{ t: "text", v: "l" }] }, { t: "image", alt: `i${z}` }] },
    { t: "pre", v: `p${z}`, lang: "ts" },
  ], SECRETS);
  expect(masked).toEqual([
    { t: "p", c: [{ t: "text", v: "a⟨U+200B⟩b" }, { t: "code", v: "c⟨U+200B⟩" }, { t: "a", url: "https://e.com/⟨U+200B⟩", c: [{ t: "text", v: "l" }] }, { t: "image", alt: "i⟨U+200B⟩" }] },
    { t: "pre", v: "p⟨U+200B⟩", lang: "ts" },
  ]);
  // A secret split by a hidden character is a documented limit: it shows, with the character marked.
  expect(maskNodes([{ t: "text", v: `sk-live-${z}4f9a2b7c` }], SECRETS)).toEqual([{ t: "text", v: "sk-live-⟨U+200B⟩4f9a2b7c" }]);
});

const entry = (over: Partial<ChatEntryView> = {}): ChatEntryView => ({
  id: "m1", at: "2026-12-20T10:00:00.000Z", from: { kind: "bot", name: "sibling", title: "Sib" }, place: "own", body: [{ t: "text", v: "hi" }], ...over,
});

test("every string of an entry is masked and shows its hidden characters", () => {
  const z = "\u{202E}";
  const masked = maskEntry(entry({
    from: { kind: "person", name: `Eve ${KEY}${z}`, trust: "guest" },
    body: markdownNodes(`token ${KEY}`),
    buttons: { rows: [[`Use ${KEY}`, `No${z}`], ["Later"]], note: `pick ${KEY}${z}`, state: "s1", pressable: true },
    outcome: `Chose ${KEY}${z}`,
    link: { label: `Open ${KEY}${z}`, url: "/workspaces/home/bots/sibling" },
    reaction: `👍${z}`,
  }), SECRETS);
  expect(masked).toEqual({
    id: "m1", at: "2026-12-20T10:00:00.000Z", from: { kind: "person", name: `Eve ${R}⟨U+202E⟩`, trust: "guest" }, place: "own",
    body: [{ t: "p", c: [{ t: "text", v: `token ${R}` }] }],
    buttons: { rows: [[`Use ${R}`, "No⟨U+202E⟩"], ["Later"]], note: `pick ${R}⟨U+202E⟩`, state: "s1", pressable: true },
    outcome: `Chose ${R}⟨U+202E⟩`,
    link: { label: `Open ${R}⟨U+202E⟩`, url: "/workspaces/home/bots/sibling" },
    reaction: "👍⟨U+202E⟩",
  });
  expect(JSON.stringify(masked)).not.toContain(KEY);
  expect(maskEntry(entry({ from: { kind: "bot", name: `b${KEY}`, title: `t${KEY}` } }), SECRETS).from).toEqual({ kind: "bot", name: `b${R}`, title: `t${R}` });
  expect(maskEntry(entry({ from: { kind: "quoted", source: "peer", name: KEY } }), SECRETS).from).toEqual({ kind: "quoted", source: "peer", name: R });
  expect(maskEntry(entry({ from: { kind: "household", as: "card" } }), SECRETS).from).toEqual({ kind: "household", as: "card" });
});

test("an entry's link goes when its address held a secret or may not open", () => {
  expect(maskEntry(entry({ link: { label: "Open", url: `https://example.com/?k=${KEY}` } }), SECRETS)).not.toHaveProperty("link");
  expect(maskEntry(entry({ link: { label: "Open", url: "javascript:alert(1)" } }), SECRETS)).not.toHaveProperty("link");
  expect(maskEntry(entry({ link: { label: "Open", url: "https://example.com/ok" } }), SECRETS).link).toEqual({ label: "Open", url: "https://example.com/ok" });
});

test("the live status line, its stop label and an ended turn's title are masked", () => {
  expect(maskLive({ status: { ref: "p1", view: { state: "working", line: `Running curl -H "Bearer ${KEY}"\u{200B}`, stop: `Stop ${KEY}` } }, typing: true }, SECRETS)).toEqual({
    status: { ref: "p1", view: { state: "working", line: `Running curl -H "Bearer ${R}"⟨U+200B⟩`, stop: `Stop ${R}` } }, typing: true,
  });
  expect(maskLive({ status: { ref: "p1", view: { state: "over", title: `Failed on ${KEY}` } }, typing: false }, SECRETS)).toEqual({
    status: { ref: "p1", view: { state: "over", title: `Failed on ${R}` } }, typing: false,
  });
  expect(maskLive({ typing: false }, SECRETS)).toEqual({ typing: false });
});

test("encoded forms of a value are masked too, and no secrets mask nothing", () => {
  expect(chatMasker(SECRETS).text(`b64 ${btoa(KEY)}`)).toBe(`b64 ${R}`);
  expect(chatMasker([]).nodes(markdownNodes(`plain ${KEY}`))).toEqual([{ t: "p", c: [{ t: "text", v: `plain ${KEY}` }] }]);
});

test("an ordered list's start survives masking", () => {
  expect(maskNodes(markdownNodes(`5. ${KEY}`), SECRETS)).toEqual([{ t: "ol", start: 5, c: [{ t: "li", c: [{ t: "p", c: [{ t: "text", v: R }] }] }] }]);
});

test("when the parser throws, the plain paragraph is masked all the same", () => {
  const broken = () => { throw new Error("assertion"); };
  expect(maskNodes(markdownNodes(`key ${KEY}\u{200B} **b**`, broken), SECRETS)).toEqual([{ t: "p", c: [{ t: "text", v: `key ${R}⟨U+200B⟩ **b**` }] }]);
  // Written escaped, it is read for the block's check.
  expect(maskNodes(markdownNodes("key sk\\-live\\-4f9a2b7c", broken), SECRETS)).toEqual([{ t: "p", c: [{ t: "text", v: `key ${R}` }] }]);
});
