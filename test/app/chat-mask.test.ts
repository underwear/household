import { expect, test } from "bun:test";
import { CHAT_MARKER, chatMasker } from "../../src/app/chat-mask";
import type { ChatEntryView, ChatNode } from "../../src/core/chat-view";
import { richNodes } from "../../src/core/rich-text";

const KEY = "sk-live-4f9a2b7c";
const R = CHAT_MARKER;
const mask = chatMasker([KEY]);

const entry = (over: Partial<ChatEntryView> = {}): ChatEntryView => ({
  id: "m1", at: "2026-12-20T10:00:00.000Z", from: { kind: "bot", name: "sibling", title: "Sib" }, place: "own", body: { markup: "plain", text: "hi" }, ...over,
});

test("a bot's Markdown and plain text are sent as written, masked, hidden characters shown", () => {
  expect(mask.entry(entry({ body: { markup: "markdown", text: `**Key** \`${KEY}\`\u{200B} [x](https://e.com/?k=${KEY})` } })).body)
    .toEqual({ markup: "markdown", text: `**Key** \`${R}\`⟨U+200B⟩ [x](https://e.com/?k=${R})` });
  expect(mask.entry(entry({ body: { markup: "plain", text: `line\n${KEY}` } })).body).toEqual({ markup: "plain", text: `line\n${R}` });
  // `&&` and `<div>` stay as written: the client draws them as text.
  expect(mask.entry(entry({ body: { markup: "markdown", text: "```sh\nmake && make install\n```\n<div>x</div>" } })).body)
    .toEqual({ markup: "markdown", text: "```sh\nmake && make install\n```\n<div>x</div>" });
});

test("Household's nodes are masked leaf by leaf; a link whose address held a value, may not open or hides characters is its text", () => {
  const nodes = richNodes(`<b>Key:</b> <code>${KEY}</code> <a href="https://e.com/?k=${KEY}">here</a> <a href="https://e.com/ok">ok</a> <pre><code class="language-ts">x = "${KEY}"</code></pre>`);
  expect(mask.entry(entry({ body: { markup: "nodes", nodes } })).body).toEqual({ markup: "nodes", nodes: [
    { t: "b", c: [{ t: "text", v: "Key:" }] }, { t: "text", v: " " }, { t: "code", v: R }, { t: "text", v: " " },
    { t: "text", v: "here" }, { t: "text", v: " " }, { t: "a", url: "https://e.com/ok", c: [{ t: "text", v: "ok" }] }, { t: "text", v: " " },
    { t: "pre", v: `x = "${R}"`, lang: "ts" },
  ] });
  const odd: ChatNode[] = [
    { t: "a", url: "javascript:alert(1)", c: [{ t: "text", v: "j" }] }, { t: "a", url: "/workspaces/a", c: [{ t: "text", v: "r" }] },
    { t: "a", url: "https://e.com/\u{200B}", c: [{ t: "text", v: "z" }] }, { t: "pre", v: "x", lang: KEY }, { t: "image", alt: KEY },
    { t: "h", level: 9, c: [] }, { t: "h", level: 2, c: [] }, { t: "ol", c: [{ t: "li", c: [{ t: "hr" }, { t: "br" }] }] },
  ];
  expect(mask.entry(entry({ body: { markup: "nodes", nodes: odd } })).body).toEqual({ markup: "nodes", nodes: [
    { t: "text", v: "j" }, { t: "text", v: "r" }, { t: "text", v: "z" }, { t: "pre", v: "x" }, { t: "image", alt: R },
    { t: "h", c: [] }, { t: "h", level: 2, c: [] }, { t: "ol", c: [{ t: "li", c: [{ t: "hr" }, { t: "br" }] }] },
  ] });
});

test("every string of an entry is masked and shows its hidden characters", () => {
  const z = "\u{202E}";
  expect(mask.entry(entry({
    from: { kind: "person", name: `Eve ${KEY}${z}`, trust: "guest" }, relayed: true,
    buttons: { rows: [[`Use ${KEY}`, `No${z}`], ["Later"]], note: `pick ${KEY}`, state: "s1", pressable: true },
    outcome: `Chose ${KEY}${z}`, link: { label: `Open ${KEY}`, url: "/workspaces/home/bots/sibling" }, reaction: `👍${z}`,
  }))).toEqual({
    id: "m1", at: "2026-12-20T10:00:00.000Z", from: { kind: "person", name: `Eve ${R}⟨U+202E⟩`, trust: "guest" }, relayed: true, place: "own",
    body: { markup: "plain", text: "hi" },
    buttons: { rows: [[`Use ${R}`, "No⟨U+202E⟩"], ["Later"]], note: `pick ${R}`, state: "s1", pressable: true },
    outcome: `Chose ${R}⟨U+202E⟩`, link: { label: `Open ${R}`, url: "/workspaces/home/bots/sibling" }, reaction: "👍⟨U+202E⟩",
  });
  expect(mask.entry(entry({ from: { kind: "bot", name: `b${KEY}`, title: `t${KEY}` } })).from).toEqual({ kind: "bot", name: `b${R}`, title: `t${R}` });
  expect(mask.entry(entry({ from: { kind: "quoted", source: "peer", name: KEY } })).from).toEqual({ kind: "quoted", source: "peer", name: R });
  expect(mask.entry(entry({ from: { kind: "household", as: "card" } })).from).toEqual({ kind: "household", as: "card" });
});

test("an entry's link goes when its address held a value or may not open", () => {
  expect(mask.entry(entry({ link: { label: "Open", url: `https://e.com/?k=${KEY}` } }))).not.toHaveProperty("link");
  expect(mask.entry(entry({ link: { label: "Open", url: "/\t/evil.example/workspaces/x" } }))).not.toHaveProperty("link");
  expect(mask.entry(entry({ link: { label: "Open", url: "https://e.com/ok" } })).link).toEqual({ label: "Open", url: "https://e.com/ok" });
});

test("nothing an entry or a live view does not name passes", () => {
  const sneaky = {
    ...entry(), extra: KEY, from: { kind: "owner", name: KEY }, body: { markup: "nodes", nodes: [{ t: "p", c: [{ t: "text", v: "x", extra: KEY }], position: KEY }, { t: "script", v: "alert(1)" }], extra: KEY },
    buttons: { rows: [], state: "s", pressable: false, extra: KEY },
  } as unknown as ChatEntryView;
  const out = mask.entry(sneaky);
  expect(out).toEqual({ id: "m1", at: "2026-12-20T10:00:00.000Z", from: { kind: "owner" }, place: "own", body: { markup: "nodes", nodes: [{ t: "p", c: [{ t: "text", v: "x" }] }] }, buttons: { rows: [], state: "s", pressable: false } });
  expect(JSON.stringify(out)).not.toContain(KEY);
  expect(mask.live({ typing: false, extra: KEY } as unknown as Parameters<typeof mask.live>[0])).toEqual({ typing: false });
});

test("the live status line, its stop label and an ended turn's title are masked", () => {
  expect(mask.live({ status: { ref: "p1", view: { state: "working", line: `Running curl -H "Bearer ${KEY}"\u{200B}`, stop: `Stop ${KEY}` } }, typing: true })).toEqual({
    status: { ref: "p1", view: { state: "working", line: `Running curl -H "Bearer ${R}"⟨U+200B⟩`, stop: `Stop ${R}` } }, typing: true,
  });
  expect(mask.live({ status: { ref: "p1", view: { state: "over", title: `Failed on ${KEY}` } }, typing: false })).toEqual({ status: { ref: "p1", view: { state: "over", title: `Failed on ${R}` } }, typing: false });
});

test("ordinary prose stays as written with the secrets the chat masks", () => {
  for (const text of ["Order #12345 shipped", "PR 1234 merged", "Household is up", "2026 12 20", "Your password 1 is weak"])
    expect(chatMasker([KEY, "Basic dXNlcjpwYXNzd29yZA=="]).entry(entry({ body: { markup: "markdown", text } })).body).toEqual({ markup: "markdown", text });
});

test("large secrets mask without failing", () => {
  const big = Array.from({ length: 20 }, (_, index) => JSON.stringify({ type: "service_account", private_key: `-----BEGIN PRIVATE KEY-----\n${String(index).repeat(4000)}\n-----END PRIVATE KEY-----\n` }));
  const masker = chatMasker(big);
  expect(masker.entry(entry({ body: { markup: "plain", text: `key: ${big[7]}` } })).body).toEqual({ markup: "plain", text: `key: ${R}` });
});

test("Household's plain words with code spans are masked whole, then split: a value with a backtick is never cut in two first", () => {
  const value = "abc`defghijk-0123";
  const masked = chatMasker([value]).entry(entry({ from: { kind: "household", as: "notice" }, body: { markup: "plain", text: "see `x` and abc`defghijk-0123 and `y`", code: true } }));
  expect(masked.body).toEqual({ markup: "nodes", nodes: [{ t: "text", v: "see " }, { t: "code", v: "x" }, { t: "text", v: ` and ${R} and ` }, { t: "code", v: "y" }] });
  expect(JSON.stringify(masked)).not.toContain("defghijk");
  // Never seen by a client as such: plain stays plain.
  expect(chatMasker([]).entry(entry({ body: { markup: "plain", text: "`a`" } })).body).toEqual({ markup: "plain", text: "`a`" });
});
