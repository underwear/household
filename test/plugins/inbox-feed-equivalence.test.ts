import { expect, test } from "bun:test";
import { pluginLib } from "../../src/app/plugin-host";
import { HouseholdError } from "../../src/core/errors";
import { inboxSources, pollFeed, pollHealth, pollJsonWatch } from "../../src/plugins/inbox/sources";
import { pollFeed as before, pollHealth as beforeHealth, pollJsonWatch as beforeJson } from "../fixtures/inbox-pollers-p55/watchers";

/*
 * Plugin Inboxes reads feeds over Household's XML reading (`lib.xml`, an `XmlNode` tree) where core read them over the
 * parser's own object model (P5.6): every feed must come out byte for byte as it did, its items (ids, titles, texts,
 * links, facts) and its cursor, or an upgrade would bring entries again or skip them. A corpus of the shapes feeds take,
 * odd ones included, each read by both, first and then again from the cursor.
 */

const lib = pluginLib();
const answer = (xml: string) => async () => new Response(xml, { headers: { "content-type": "application/xml" } });
const source = { kind: "rss" as const, url: "https://example.com/feed", headers: {} };

const FEEDS: Record<string, string> = {
  rss: `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title><link>https://site.example/</link>
    <item><title>One</title><link>/posts/1.html</link><guid isPermaLink="false">g-1</guid><pubDate>Mon, 02 Nov 2026 10:00:00 GMT</pubDate><description><![CDATA[<p>Hello <b>world</b></p>]]></description><category>a</category><category domain="x">b</category></item>
    <item><title>Two &amp; more</title><link>https://site.example/posts/2.html#frag</link><pubDate>Tue, 03 Nov 2026 10:00:00 GMT</pubDate><description>Plain &lt;i&gt;text&lt;/i&gt;</description><dc:creator xmlns:dc="http://purl.org/dc/elements/1.1/">Ann</dc:creator></item>
    <item><title>No id, no link</title><description>Body</description></item>
  </channel></rss>`,
  atom: `<feed xmlns="http://www.w3.org/2005/Atom" xml:base="https://blog.example/"><title>A</title><link rel="self" href="https://blog.example/feed"/><link href="https://blog.example/"/>
    <entry><id>tag:x,1</id><title type="html">First &lt;post&gt;</title><link rel="alternate" href="p/1"/><link rel="edit" href="e/1"/><updated>2026-11-01T00:00:00Z</updated><summary>S1</summary><author><name>Bo</name><email>bo@example.com</email></author><category term="news"/></entry>
    <entry xml:base="https://other.example/x/"><id>tag:x,2</id><title>Second</title><link href="2"/><published>2026-11-02T00:00:00Z</published><content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">Mixed <b>bold</b> text</div></content></entry>
  </feed>`,
  rdf: `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/"><channel rdf:about="x"><title>R</title><link>https://rdf.example/</link></channel>
    <item rdf:about="https://rdf.example/1"><title>R1</title><link>https://rdf.example/1</link><description>D1</description></item></rdf:RDF>`,
  mixed: `<rss><channel><link rel="x">https://not-plain.example/</link><link>https://plain.example/</link>
    <item><title>Mixed <b>title</b> tail</title><link>a</link><link>b</link><guid>m-1</guid></item>
    <item><title><![CDATA[ CDATA title ]]></title><guid>m-2</guid><description></description><summary>sum</summary></item>
    <item><title/><guid> spaced </guid></item>
    <item>just text</item>
  </channel></rss>`,
  twoChannels: `<rss><channel><item><title>A</title><guid>1</guid></item></channel><channel><item><title>B</title><guid>2</guid></item></channel></rss>`,
  atomLinks: `<feed><entry><id>1</id><link rel="related" href="https://r.example/"/><link href="https://a.example/"/></entry><entry><id>2</id><link>text link</link></entry></feed>`,
  numbers: `<rss><channel><item><title>007</title><guid>0042</guid><pubDate>not a date</pubDate></item></channel></rss>`,
  manyDates: `<rss><channel>${Array.from({ length: 60 }, (_, n) => `<item><title>E${n}</title><guid>e-${n}</guid><pubDate>${new Date(Date.UTC(2026, 0, 1 + n)).toUTCString()}</pubDate></item>`).join("")}</channel></rss>`,
};

for (const [name, xml] of Object.entries(FEEDS)) {
  test(`a feed reads as it always did: ${name}`, async () => {
    for (const initial of ["latest", "new"] as const) {
      const signal = new AbortController().signal;
      const old = await before(source, undefined, initial, signal, undefined, undefined, answer(xml));
      const now = await pollFeed(answer(xml), lib.xml, source, undefined, initial, signal);
      expect([name, initial, JSON.stringify(now)]).toEqual([name, initial, JSON.stringify(old)]);
      // Read again from the cursor, the feed grown by one entry: the same.
      const grown = xml.replace(/<\/(channel|feed|rdf:RDF)>/, (end) => `${end.startsWith("</feed") ? "<entry><id>new</id><title>New</title></entry>" : "<item><title>New</title><guid>new</guid></item>"}${end}`);
      const oldAgain = await before(source, old.cursor, initial, signal, undefined, undefined, answer(grown));
      const nowAgain = await pollFeed(answer(grown), lib.xml, source, now.cursor, initial, signal);
      expect([name, initial, "again", JSON.stringify(nowAgain)]).toEqual([name, initial, "again", JSON.stringify(oldAgain)]);
    }
  });
}

test("what the old reading refused, the plugin's refuses with the same words", async () => {
  for (const xml of [`<!DOCTYPE x><rss/>`, `<rss><channel>`, `<html><body>not a feed</body></html>`, `<rss/>`]) {
    const signal = new AbortController().signal;
    const old = await before(source, undefined, "new", signal, undefined, undefined, answer(xml)).then(() => "ok", (error: Error) => error.message);
    const now = await pollFeed(answer(xml), lib.xml, source, undefined, "new", signal).then(() => "ok", (error: Error) => error.message);
    expect([xml, now]).toEqual([xml, old]);
  }
});

test("a source answering with a redirect is judged as any status, as before: never followed, never the plugin's failure (Opus M1)", async () => {
  const redirect = (status: number) => async () => new Response(null, { status, headers: { location: "https://elsewhere.example/" } });
  const signal = new AbortController().signal;
  for (const status of [301, 302, 307, 308]) {
    // A feed and a JSON watcher: "Source returned HTTP <n>", the same words as before.
    const old = await before(source, undefined, "new", signal, undefined, undefined, redirect(status)).then(() => "ok", (error: Error) => error.message);
    const now = await pollFeed(redirect(status), lib.xml, source, undefined, "new", signal).then(() => "ok", (error: Error) => error.message);
    expect([status, now]).toEqual([status, old]);
    const json = { kind: "json-watch" as const, url: "https://example.com/state", headers: {}, pointers: [] };
    const oldJson = await beforeJson(json, undefined, "new", signal, "W", undefined, redirect(status)).then(() => "ok", (error: Error) => error.message);
    const nowJson = await pollJsonWatch(redirect(status), json, undefined, "new", signal, "W").then(() => "ok", (error: Error) => error.message);
    expect([status, nowJson]).toEqual([status, oldJson]);
    // A health check: against its expected status (302 expected: healthy; 200 expected: down, by its status), as before.
    for (const expectedStatus of [302, 200]) {
      const health = { kind: "health" as const, url: "https://example.com/health", headers: {}, timeoutMs: 1000, failures: 1, expectedStatus };
      const strip = (result: { items: { metadata?: Record<string, unknown> }[] }) => JSON.stringify({ ...result, items: result.items.map((item) => ({ ...item, metadata: { ...item.metadata, latencyMs: 0 }, text: "" })) });
      const oldHealth = await beforeHealth(health, undefined, "latest", signal, "Site", undefined, redirect(status));
      const nowHealth = await pollHealth(redirect(status), health, undefined, "latest", signal, "Site");
      expect([status, expectedStatus, strip(nowHealth)]).toEqual([status, expectedStatus, strip(oldHealth)]);
    }
  }
  // Through its contribution (what Household calls): a user error in the owner's words, never another failure.
  const [rss] = inboxSources(redirect(301), lib);
  const error = await rss!.poll({ ...source }, undefined, "new", signal, "Feed", "").then(() => undefined, (failure: unknown) => failure);
  expect(error).toBeInstanceOf(HouseholdError);
  expect((error as Error).message).toBe("Source returned HTTP 301");
});

test("an empty placeholder answer is no feed, as before; one with its metadata and no entries is an empty feed: two polls read as before (P5.6 review M4)", async () => {
  const entries = Array.from({ length: 20 }, (_, n) => `<item><title>Old ${n}</title><guid>old-${n}</guid></item>`).join("");
  const full = `<rss><channel><title>T</title>${entries}</channel></rss>`;
  const atomFull = `<feed>${Array.from({ length: 20 }, (_, n) => `<entry><id>a-${n}</id><title>Old ${n}</title></entry>`).join("")}</feed>`;
  const rdfFull = `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${Array.from({ length: 20 }, (_, n) => `<item><title>Old ${n}</title><link>https://r.example/${n}</link></item>`).join("")}</rdf:RDF>`;
  const cases: [string, string][] = [
    ["<feed/>", atomFull], ["<feed></feed>", atomFull], ["<rss><channel/></rss>", full], ["<rss/>", full], ["<rdf:RDF/>", rdfFull],
    [`<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>`, rdfFull],
    ["<rss><channel><title>Quiet</title><link>https://site.example/</link></channel></rss>", full],
    [`<feed xmlns="http://www.w3.org/2005/Atom"><title>Quiet</title></feed>`, atomFull],
  ];
  const signal = new AbortController().signal;
  for (const [placeholder, then] of cases) for (const initial of ["new", "latest"] as const) {
    const oldFirst = await before(source, undefined, initial, signal, undefined, undefined, answer(placeholder)).then((result) => result, (error: Error) => ({ error: error.message }));
    const nowFirst = await pollFeed(answer(placeholder), lib.xml, source, undefined, initial, signal).then((result) => result, (error: Error) => ({ error: error.message }));
    expect([placeholder, initial, JSON.stringify(nowFirst)]).toEqual([placeholder, initial, JSON.stringify(oldFirst)]);
    // The next answer is the whole feed: from the cursor kept (or none, the first refused), as before.
    const cursorOf = (result: unknown) => (result as { cursor?: string }).cursor;
    const oldThen = await before(source, cursorOf(oldFirst), initial, signal, undefined, undefined, answer(then));
    const nowThen = await pollFeed(answer(then), lib.xml, source, cursorOf(nowFirst), initial, signal);
    expect([placeholder, initial, "then", JSON.stringify(nowThen)]).toEqual([placeholder, initial, "then", JSON.stringify(oldThen)]);
  }
});
