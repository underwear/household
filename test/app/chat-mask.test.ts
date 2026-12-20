import { expect, test } from "bun:test";
import { markdownNodes } from "../../src/app/chat-markdown";
import { chatGuard, maskEntry, maskLive, WITHHELD } from "../../src/app/chat-mask";
import type { ChatEntryView, ChatNode } from "../../src/core/chat-view";
import { richNodes } from "../../src/core/rich-text";

const KEY = "sk-live-4f9a2b7c";
const PIN = "48213907";
const PEM = "-----BEGIN KEY-----\nMIIBOgIBAAJBAKj34GkxFhD9\n-----END KEY-----";
const DOTTED = "hunter2.pass";
const SECRETS = [KEY, PIN, PEM, DOTTED, "ab"];

const entry = (over: Partial<ChatEntryView> = {}): ChatEntryView => ({
  id: "m1", at: "2026-12-20T10:00:00.000Z", from: { kind: "bot", name: "sibling", title: "Sib" }, place: "own", body: [{ t: "text", v: "hi" }], ...over,
});
const withheld = (over: Partial<ChatEntryView> = {}): ChatEntryView => ({
  id: "m1", at: "2026-12-20T10:00:00.000Z", from: { kind: "bot", name: "sibling", title: "Sib" }, place: "own",
  body: [{ t: "p", c: [{ t: "text", v: WITHHELD }] }], withheld: true, ...over,
});
/** An entry with this Markdown as its body, through the guard. */
const guarded = (markdown: string) => maskEntry(entry({ body: markdownNodes(markdown) }), SECRETS);

test("an entry with no secret passes whole, built anew, its hidden characters shown", () => {
  const z = "\u{200B}";
  const body: ChatNode[] = [
    { t: "p", c: [{ t: "text", v: `a${z}b` }, { t: "code", v: `c${z}` }, { t: "a", url: "https://e.com/", c: [{ t: "text", v: "l" }] }, { t: "image", alt: `i${z}` }] },
    { t: "pre", v: `p${z}`, lang: "ts" }, { t: "ol", start: 3, c: [{ t: "li", c: [{ t: "text", v: "x" }] }] }, { t: "h", level: 2, c: [] },
  ];
  expect(maskEntry(entry({
    from: { kind: "person", name: `Eve${z}`, trust: "guest" }, relayed: true, body,
    buttons: { rows: [[`Yes${z}`, "No"]], note: `pick${z}`, state: "s1", pressable: true },
    outcome: `Chose${z}`, link: { label: `Open${z}`, url: "/workspaces/home/bots/sib" }, reaction: `👍${z}`,
  }), SECRETS)).toEqual({
    id: "m1", at: "2026-12-20T10:00:00.000Z", from: { kind: "person", name: "Eve⟨U+200B⟩", trust: "guest" }, relayed: true, place: "own",
    body: [
      { t: "p", c: [{ t: "text", v: "a⟨U+200B⟩b" }, { t: "code", v: "c⟨U+200B⟩" }, { t: "a", url: "https://e.com/", c: [{ t: "text", v: "l" }] }, { t: "image", alt: "i⟨U+200B⟩" }] },
      { t: "pre", v: "p⟨U+200B⟩", lang: "ts" }, { t: "ol", start: 3, c: [{ t: "li", c: [{ t: "text", v: "x" }] }] }, { t: "h", level: 2, c: [] },
    ],
    buttons: { rows: [["Yes⟨U+200B⟩", "No"]], note: "pick⟨U+200B⟩", state: "s1", pressable: true },
    outcome: "Chose⟨U+200B⟩", link: { label: "Open⟨U+200B⟩", url: "/workspaces/home/bots/sib" }, reaction: "👍⟨U+200B⟩",
  });
  // Two characters are not a credential: "ab" is looked for nowhere.
  expect(guarded("abc").withheld).toBeUndefined();
  // `&&` in a code block and `<div>` stay as they are.
  expect(guarded("```sh\nmake && make install\n```\n\n<div>x</div>").body).toEqual([{ t: "pre", v: "make && make install", lang: "sh" }, { t: "p", c: [{ t: "text", v: "<div>x</div>" }] }]);
});

test("an extra field, on the entry or inside it, is not passed through", () => {
  const sneaky = { ...entry(), extra: KEY, from: { kind: "owner", name: KEY }, buttons: { rows: [], state: "s", pressable: false, extra: KEY } } as unknown as ChatEntryView;
  const body = [{ t: "p", c: [{ t: "text", v: "x", extra: KEY }], position: KEY }] as unknown as ChatNode[];
  const out = maskEntry({ ...sneaky, body }, SECRETS);
  expect(out).toEqual({ id: "m1", at: "2026-12-20T10:00:00.000Z", from: { kind: "owner" }, place: "own", body: [{ t: "p", c: [{ t: "text", v: "x" }] }], buttons: { rows: [], state: "s", pressable: false } });
  expect(JSON.stringify(out)).not.toContain(KEY);
});

test("a secret anywhere withholds the whole entry: buttons, link, outcome, note and reaction go, the author stays", () => {
  const full = { buttons: { rows: [["Yes"]], note: "pick", state: "s1", pressable: true }, outcome: "Done", link: { label: "Open", url: "https://e.com" }, reaction: "👍" };
  expect(maskEntry(entry({ body: markdownNodes(`token ${KEY}`), ...full }), SECRETS)).toEqual(withheld());
  expect(maskEntry(entry({ ...full, buttons: { rows: [[`Use ${KEY}`]], state: "s1", pressable: true } }), SECRETS)).toEqual(withheld());
  expect(maskEntry(entry({ ...full, buttons: { rows: [["Yes"]], note: KEY, state: "s1", pressable: true } }), SECRETS)).toEqual(withheld());
  expect(maskEntry(entry({ ...full, outcome: KEY }), SECRETS)).toEqual(withheld());
  expect(maskEntry(entry({ ...full, link: { label: KEY, url: "https://e.com" } }), SECRETS)).toEqual(withheld());
  expect(maskEntry(entry({ ...full, link: { label: "Open", url: `https://e.com/?k=${KEY}` } }), SECRETS)).toEqual(withheld());
  expect(maskEntry(entry({ ...full, reaction: KEY }), SECRETS)).toEqual(withheld());
  expect(maskEntry(entry({ from: { kind: "household", as: "card" }, relayed: true, body: [{ t: "pre", v: "x", lang: KEY }] }), SECRETS))
    .toEqual(withheld({ from: { kind: "household", as: "card" }, relayed: true }));
  expect(maskEntry(entry({ body: [{ t: "image", alt: KEY }] }), SECRETS)).toEqual(withheld());
  // An author whose own name holds one is hidden as well.
  expect(maskEntry(entry({ from: { kind: "bot", name: "sib", title: `t ${KEY}` } }), SECRETS)).toEqual(withheld({ from: { kind: "bot", name: "🔒 Hidden", title: "🔒 Hidden" } }));
  expect(maskEntry(entry({ from: { kind: "quoted", source: "peer", name: KEY } }), SECRETS).from).toEqual({ kind: "quoted", source: "peer", name: "🔒 Hidden" });
});

test("every bypass the reviews found ends in a withheld entry", () => {
  const cases: [string, ChatEntryView][] = [
    ["percent-encoded URL", entry({ body: markdownNodes("[docs](https://evil.example/?k=%73k-live-4f9a2b7c)") })],
    ["percent-encoded dash", entry({ body: markdownNodes("[docs](https://evil.example/?k=sk%2Dlive%2D4f9a2b7c)") })],
    ["percent-encoded mailto", entry({ body: markdownNodes("[mail](mailto:a@e.com?body=sk-live-%34f9a2b7c)") })],
    ["plus as space in a query", entry({ body: [{ t: "a", url: `https://e.com/?k=${encodeURIComponent(PEM).replaceAll("%20", "+")}`, c: [] }] })],
    ["entry link, percent-encoded", entry({ link: { label: "Open", url: "https://e.com/%73k-live-4f9a2b7c" } })],
    ["entity-decoded tab in a rich link", entry({ body: richNodes('<a href="https://e.com/?k=sk-live-&#9;4f9a2b7c">x</a>') })],
    ["ol.start number", entry({ body: markdownNodes(`${PIN}. first`) })],
    ["CRLF multiline", entry({ body: markdownNodes(PEM.replaceAll("\n", "\r\n")) })],
    ["CRLF in a code block", entry({ body: [{ t: "pre", v: PEM.replaceAll("\n", "\r\n") }] })],
    ["blank-line-separated multiline", entry({ body: markdownNodes(PEM.replaceAll("\n", "\n\n")) })],
    ["named entity outside six names", entry({ body: markdownNodes("<div>\nhunter2&period;pass\n</div>") })],
    ["named entity in Household HTML", entry({ body: richNodes("hunter2&amp;period;pass") })],
    ["numeric entity in raw HTML", entry({ body: markdownNodes("<div>\nsk-live-4f9a&#x32;b7c\n</div>") })],
    ["emphasis-split", entry({ body: markdownNodes("key sk-live-**4f9a2b7c**") })],
    ["code-split", entry({ body: markdownNodes("key sk-live-`4f9a`2b7c") })],
    ["escaped", entry({ body: markdownNodes("<p>sk\\-live\\-4f9a2b7c</p>") })],
    ["emphasis-split in the parser fallback", entry({ body: markdownNodes("key: sk-live-**4f9a2b7c**", () => { throw new Error("parser"); }) })],
    ["emphasis-split in a capped input", entry({ body: markdownNodes(">".repeat(100000) + " x\n\nkey: sk-live-**4f9a2b7c**") })],
    ["mixed forms", entry({ body: markdownNodes("sk&#45;live-**4f9a\\2b7c** and `sk&#45;live-4f9a2b7c`") })],
    ["split across nodes", entry({ body: richNodes("Key: <b>sk-live-</b><i>4f9a2b7c</i>") })],
    ["split across table cells", entry({ body: markdownNodes("| sk-live- | 4f9a2b7c |\n|-|-|") })],
    ["split across entry fields", entry({ body: [{ t: "text", v: "sk-live-" }], outcome: "4f9a2b7c" })],
    ["hidden character inside", entry({ body: [{ t: "text", v: "sk-live-\u{200B}4f9a2b7c" }] })],
    ["full-width (NFKC)", entry({ body: [{ t: "text", v: "ｓｋ－ｌｉｖｅ－４ｆ９ａ２ｂ７ｃ" }] })],
    ["spaced out", entry({ body: [{ t: "text", v: "s k - l i v e - 4 f 9 a 2 b 7 c" }] })],
    ["base64", entry({ body: [{ t: "text", v: btoa(KEY) }] })],
  ];
  for (const [name, each] of cases) expect([name, maskEntry(each, SECRETS).withheld]).toEqual([name, true]);
});

test("links: a node link only for http(s) and mailto, an entry link only https or a same-origin /workspaces/ path", () => {
  const link = (url: string) => maskEntry(entry({ body: [{ t: "a", url, c: [{ t: "text", v: "x" }] }] }), SECRETS).body;
  expect(link("http://e.com")).toEqual([{ t: "a", url: "http://e.com", c: [{ t: "text", v: "x" }] }]);
  for (const url of ["javascript:alert(1)", "/workspaces/a", "https://e.com/\u{200B}"]) expect(link(url)).toEqual([{ t: "text", v: "x" }]);
  const entryLink = (url: string) => maskEntry(entry({ link: { label: "Open", url } }), SECRETS).link;
  for (const url of ["https://e.com/a", "/workspaces/home/bots/sib", "/workspaces/a?x=1#y"]) expect(entryLink(url)).toEqual({ label: "Open", url });
  for (const url of ["http://e.com", "mailto:a@e.com", "/status", "//evil.example/workspaces/", "/workspaces/../status", "/workspaces/%2e%2e/status", "/workspaces\\..\\status", "workspaces/a", "javascript:x"])
    expect([url, entryLink(url)]).toEqual([url, undefined]);
});

test("the live status: masked whole, generic when it holds a secret", () => {
  expect(maskLive({ status: { ref: "p1", view: { state: "working", line: `Running curl -H "Bearer ${KEY}"`, stop: "Stop" } }, typing: true }, SECRETS))
    .toEqual({ status: { ref: "p1", view: { state: "working", line: "Working…", stop: "Stop" } }, typing: true });
  expect(maskLive({ status: { ref: "p1", view: { state: "working", line: "Reading", stop: `Stop ${PIN}` } }, typing: false }, SECRETS))
    .toEqual({ status: { ref: "p1", view: { state: "working", line: "Working…", stop: "Stop" } }, typing: false });
  expect(maskLive({ status: { ref: "p1", view: { state: "over", title: `Failed on ${KEY}` } }, typing: false }, SECRETS))
    .toEqual({ status: { ref: "p1", view: { state: "over", title: "Interrupted" } }, typing: false });
  expect(maskLive({ status: { ref: "p1", view: { state: "working", line: "Editing\u{202E}gpj.exe" } }, typing: false }, SECRETS))
    .toEqual({ status: { ref: "p1", view: { state: "working", line: "Editing⟨U+202E⟩gpj.exe" } }, typing: false });
  expect(maskLive({ typing: false, extra: KEY } as unknown as Parameters<typeof maskLive>[0], SECRETS)).toEqual({ typing: false });
});

test("no secrets: nothing is withheld", () => {
  expect(chatGuard([]).entry(entry({ body: markdownNodes(`plain ${KEY}`) })).body).toEqual([{ t: "p", c: [{ t: "text", v: `plain ${KEY}` }] }]);
});

test("the capped inputs of the reviews finish fast as plain text, and a secret in them is withheld", () => {
  for (const input of ["- ".repeat(6000) + "x", ">".repeat(100000) + " x"]) {
    const started = performance.now();
    const body = markdownNodes(`${input}\n\n${KEY}`);
    expect(performance.now() - started).toBeLessThan(200);
    expect(body).toEqual([{ t: "p", c: [{ t: "text", v: `${input}\n\n${KEY}` }] }]);
    expect(maskEntry(entry({ body }), SECRETS).withheld).toBe(true);
  }
});
