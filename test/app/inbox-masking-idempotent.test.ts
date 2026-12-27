import { expect, test } from "bun:test";
import { cutMasked, inboxMasks, ingestItem, MARK, remaskItem } from "../../src/app/inbox-masking";
import { pollSourceSchema, type InboxItem } from "../../src/core/house-inboxes";

/*
 * Masking is idempotent by construction (p5-design.md §3.7 b, m2): the mask at delivery splits its input on the
 * markers, masks each piece and rejoins them, and ingestion runs to that mask's fixed point. So masking again (at
 * delivery, of an item the seam masked) changes nothing, one-character credentials included, and no marker, or a
 * credential inside one, is ever masked twice; and nothing of a credential is left once masked.
 */

const sources = [
  { kind: "imap", host: "imap.example.com", port: 993, username: "me", password: "e" },
  { kind: "imap", host: "imap.example.com", port: 993, username: "me", password: "]" },
  { kind: "imap", host: "imap.example.com", port: 993, username: "me", password: "[" },
  { kind: "pop3", host: "mail.example.com", port: 995, username: "alice@example.com", password: "red" },
  { kind: "http", url: "https://example.com/feeds/abc", headers: { "X-Key": "e" } },
  { kind: "http", url: "https://example.com/hook/a8f3k2m9x7?key=ab9&page=2", headers: { Authorization: "Bearer d" } },
  { kind: "rss", url: "https://example.com/feed?auth=true&key=ab", headers: { Cookie: " " } },
  { kind: "grafana", url: "https://grafana.example.com/base", headers: { Authorization: "Bearer cr" } },
  { kind: "datadog", url: "https://api.datadoghq.com", headers: { "DD-API-KEY": "a", "DD-APPLICATION-KEY": "t" }, monitor: "1" },
  { kind: "telegram-bot", token: `4242:${"x".repeat(30)}` },
].map((raw) => pollSourceSchema.parse(raw));

const corpus = [
  "",
  "plain text with nothing in it",
  MARK,
  `${MARK}${MARK}`,
  `e ${MARK} e`,
  `see ${MARK} and ]`,
  "[redacted credential",
  "redacted credential]",
  "[[[]]] eee ddd ttt aaa",
  "at https://example.com/feeds/abc now, and https://example.com/feeds/abc/more",
  "https://example.com/hook/a8f3k2m9x7?key=ab9&page=2 and key=ab9 alone, ?key=ab9.",
  "base https://grafana.example.com/base/api/alertmanager/grafana/api/v2/alerts",
  "me:e me:] alice@example.com:red Bearer d",
  `token 4242:${"x".repeat(30)} and bot4242:${"x".repeat(30)}/getUpdates`,
  "\u0000 a NUL and \u0000\u0000",
  "%5D%5B e%20e",
  "abc]abc[abcabc",
];

test("masking twice changes nothing: ingest then again, again then again, for every source and text", () => {
  for (const source of sources) {
    const { ingest, again } = inboxMasks(source);
    for (const text of corpus) {
      const once = ingest.text(text);
      expect([source.kind, text, again.text(once)]).toEqual([source.kind, text, once]);
      const delivered = again.text(text);
      expect([source.kind, text, again.text(delivered)]).toEqual([source.kind, text, delivered]);
      const link = ingest.link(text);
      expect(again.link(link)).toBe(link);
    }
  }
});

test("a marker is never looked into again: a one-character credential inside one leaves Household's markers whole", () => {
  const short = inboxMasks(sources[0]!); // password "e"
  const once = short.ingest.text("one e three");
  expect(once).toBe(`on${MARK} ${MARK} thr${MARK}${MARK}`);
  expect(short.again.text(once)).toBe(once);
  // What is left between markers holds no credential.
  for (const source of sources.slice(0, 3)) {
    const { ingest } = inboxMasks(source);
    const credential = (source as { password: string }).password;
    for (const text of corpus) expect(ingest.text(text).split(MARK).join("")).not.toContain(credential);
  }
});

/** A small fixed-seed generator: the same corpus every run. */
function random(seed: number) {
  let state = seed;
  return () => { state = (state * 1103515245 + 12345) % 2 ** 31; return state / 2 ** 31; };
}

test("a generated corpus of marker fragments, credential characters and URL pieces: always idempotent", () => {
  const next = random(5);
  const pieces = ["e", "]", "[", " ", "red", "acted", "cred", "ential", MARK, "[redacted", "credential]", "d", "t", "a", "/", "?", "=", "&", "key=ab9", "https://example.com/feeds/abc", "abc", "me:", "\u0000", "%5D", "Bearer "];
  for (let n = 0; n < 1500; n++) {
    const text = Array.from({ length: 1 + Math.floor(next() * 12) }, () => pieces[Math.floor(next() * pieces.length)]).join("");
    const source = sources[Math.floor(next() * sources.length)]!;
    const { ingest, again } = inboxMasks(source);
    const once = ingest.text(text);
    if (again.text(once) !== once) throw new Error(`not idempotent for ${source.kind}: ${JSON.stringify(text)} → ${JSON.stringify(once)} → ${JSON.stringify(again.text(once))}`);
    const delivered = again.text(text);
    if (again.text(delivered) !== delivered) throw new Error(`again is not idempotent for ${source.kind}: ${JSON.stringify(text)}`);
  }
});

test("items: masked again after the seam, nothing changes; a consumer's own item is masked; metadata keys and numbers too", () => {
  for (const source of sources) {
    const masks = inboxMasks(source);
    for (const text of corpus) {
      const item: InboxItem = { id: `id-${text.length}`, title: text.slice(0, 300), text, url: "https://example.com/feeds/abc", metadata: { [text.slice(0, 20) || "k"]: text, e: 7, nested: { t: [text, 1, true] } } };
      const kept = ingestItem(item, masks);
      expect([source.kind, remaskItem(kept, masks)]).toEqual([source.kind, kept]);
      // The id is the item's identity: never masked.
      expect(kept.id).toBe(item.id);
      const again = remaskItem(item, masks);
      expect(remaskItem(again, masks)).toEqual(again);
    }
  }
});

test("a cut never halves a marker: a title at its limit ends before the marker the cut would split", () => {
  const masks = inboxMasks(sources[0]!);
  const title = `${"x".repeat(290)}e tail`;
  const kept = ingestItem({ id: "1", title, text: "" }, masks);
  expect(kept.title.length).toBeLessThanOrEqual(300);
  expect(kept.title).toBe("x".repeat(290));
  expect(remaskItem(kept, masks)).toEqual(kept);
  expect(cutMasked(`ab${MARK}cd`, 5)).toBe("ab");
  expect(cutMasked(`ab${MARK}cd`, 2 + MARK.length)).toBe(`ab${MARK}`);
  expect(cutMasked("abcdef", 3)).toBe("abc");
});

test("nothing of a credential survives ingestion, in any field (a metadata key too), as written, URL-encoded or in base64", () => {
  const source = pollSourceSchema.parse({ kind: "http", url: "https://example.com/hook/Zk9xQ2mN7pLs4TvWa8b9c0?token=Tk-49f8a7c6", headers: { Authorization: "Bearer sk-live-9f8a7c6b5d4e" } });
  const masks = inboxMasks(source);
  const secrets = ["sk-live-9f8a7c6b5d4e", "Zk9xQ2mN7pLs4TvWa8b9c0", "Tk-49f8a7c6"];
  // A credential's value as written, URL-encoded and in base64; its URL's secrets as written and URL-encoded.
  const forms = [...secrets.flatMap((secret) => [secret, encodeURIComponent(secret)]), Buffer.from(secrets[0]!).toString("base64")];
  const item: InboxItem = {
    id: "x", title: `got ${forms.join(" ")}`, text: forms.join("\n"), url: `https://other.example/?q=${secrets[0]}`,
    metadata: { echo: forms.join(","), [secrets[1]!]: "key named by a secret", list: forms },
  };
  const kept = JSON.stringify(ingestItem(item, masks));
  for (const form of forms) expect(kept).not.toContain(form);
});
