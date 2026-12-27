import { expect, test } from "bun:test";
import { upgradeAlertCursor } from "../../src/infra/inbox-pollers";
import { houseInboxSchema, type PollResult } from "../../src/core/house-inboxes";
import { pluginLib } from "../../src/app/plugin-host";
import { alertKey, inboxSources, kindFields, transitions } from "../../src/plugins/inbox/sources";

/*
 * The http family of inbox sources as plugin Inboxes reads them (src/plugins/inbox/sources.ts, P5.6), ported from core's
 * pollers' suite: each kind's contribution as Household calls it, its requests over a stand-in for `ctx.net.fetchOwned`
 * that dials the test's local servers directly (a 3xx given back, as fetchOwned gives it). Its source is parsed by the
 * kind's own schema first, as Household hands it. The upgrade's rewrite of kept alert cursors stays core's
 * (`upgradeAlertCursor`), and the plugin reads what it wrote.
 */
const lib = pluginLib();
const contributions = inboxSources((url, init) => fetch(url, { headers: init.headers, signal: init.signal, redirect: "manual" }), lib);
const fields = kindFields(lib.z);
/** One poll of `source` by its kind's contribution, as Household hands it the parsed source. */
async function pollInbox(source: { kind: string } & Record<string, unknown>, cursor: string | undefined, initial: "new" | "latest", signal: AbortSignal, name?: string, scope = ""): Promise<PollResult> {
  const { kind, ...rest } = source;
  // Parsed by its kind's schema where it takes it (its defaults filled); a fixture it would refuse (a URL with a fragment,
  // to show it never comes out) as it is.
  const read = fields[kind as keyof typeof fields].safeParse(rest);
  const parsed = { kind, ...(read.success ? read.data as Record<string, unknown> : rest) };
  return contributions.find((each) => each.kind === kind)!.poll(parsed, cursor, initial, signal, name ?? "", scope);
}

test("HTTP contract sends cursor, limit and authorization; rejects redirects and malformed responses", async () => {
  const requests: { url: string; authorization: string | null }[] = [];
  let mode = "valid";
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    requests.push({ url: request.url, authorization: request.headers.get("authorization") });
    if (mode === "redirect") return Response.redirect("https://example.com/stolen");
    if (mode === "invalid") return Response.json({ version: 1, items: [{ id: "1", text: "missing title" }] });
    if (mode === "large") return new Response("x".repeat(2_000_001));
    if (mode === "error") return new Response("secret echoed", { status: 401 });
    return Response.json({ version: 1, items: [{ id: "1", title: "Test", text: "Body" }], nextCursor: "two" });
  } });
  const source = { kind: "http" as const, url: `http://127.0.0.1:${server.port}/events`, headers: { Authorization: "Bearer host-secret" } };
  try {
    const result = await pollInbox(source, "one + /", "latest", new AbortController().signal);
    expect(result.cursor).toBe("two");
    expect(new URL(requests[0]!.url).searchParams.get("cursor")).toBe("one + /");
    expect(new URL(requests[0]!.url).searchParams.get("limit")).toBe("50");
    expect(requests[0]!.authorization).toBe("Bearer host-secret");
    for (mode of ["redirect", "invalid", "large", "error"]) {
      await expect(pollInbox(source, undefined, "new", new AbortController().signal)).rejects.toThrow();
    }
    // A redirect is never followed, and said as any status is (Opus M1).
    mode = "redirect";
    await expect(pollInbox(source, undefined, "new", new AbortController().signal)).rejects.toThrow("Source returned HTTP 302");
  } finally { server.stop(true); }
});
test("monitor transitions are quiet when unchanged, include recovery, and drain batches over 50", () => {
  const S = "https://grafana.example.com";
  const a = { state: "active", title: "CPU", text: "busy" };
  const first = transitions({ cpu: a }, undefined, S);
  expect(first.items).toHaveLength(1);
  expect(transitions({ cpu: a }, first.cursor, S).items).toHaveLength(0);
  const cleared = transitions({}, first.cursor, S);
  // By its key only: the cursor keeps no title (what a source said is masked as it comes in; the cursor is not).
  expect(cleared.items[0]!.title).toBe("An alert is no longer active");
  expect(cleared.items[0]!.metadata).toMatchObject({ alert: alertKey(S, "cpu"), state: "absent", previousState: "firing" });
  expect(first.cursor).not.toContain("title");
  const reactivated = transitions({ cpu: a }, cleared.cursor, S);
  expect(reactivated.items[0]!.id).not.toBe(first.items[0]!.id);
  const many = Object.fromEntries(Array.from({ length: 120 }, (_, n) => [String(n), a]));
  const one = transitions(many, undefined, S), two = transitions(many, one.cursor, S), three = transitions(many, two.cursor, S);
  expect([one.items.length, two.items.length, three.items.length]).toEqual([50, 50, 20]);
  expect(transitions(many, three.cursor, S).items).toHaveLength(0);
});
test("Grafana baseline and Datadog monitor state use documented API endpoints", async () => {
  let kind = "grafana", state = "Alert";
  const paths: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    paths.push(new URL(request.url).pathname);
    return Response.json(kind === "grafana" ? [{ fingerprint: "one", startsAt: "2026-11-09T00:00:00Z", labels: { alertname: "CPU" }, annotations: { summary: "hot" }, status: { state: "active" } }] : { id: 123, name: "CPU", overall_state: state, message: "check CPU" });
  } });
  try {
    const url = `http://127.0.0.1:${server.port}`, signal = new AbortController().signal;
    const baseline = await pollInbox({ kind: "grafana", url, headers: {} }, undefined, "new", signal);
    expect(baseline.items).toHaveLength(0);
    expect((await pollInbox({ kind: "grafana", url, headers: {} }, baseline.cursor, "new", signal)).items).toHaveLength(0);
    kind = "datadog";
    const source = { kind: "datadog" as const, url, headers: {}, monitor: "123" };
    const previous = await pollInbox(source, undefined, "new", signal);
    state = "OK";
    expect((await pollInbox(source, previous.cursor, "new", signal)).items[0]!.title).toBe("OK: CPU");
    expect(paths).toContain("/api/alertmanager/grafana/api/v2/alerts");
    expect(paths).toContain("/api/v1/monitor/123");
  } finally { server.stop(true); }
});
test("config rejects transport header overrides, embedded URL credentials and unsafe intervals", () => {
  const base = { name: "test", title: "Test", channel: "one", pets: [], source: { kind: "http", url: "https://example.com" } };
  for (const bad of [
    { ...base, intervalSeconds: 1 },
    { ...base, source: { ...base.source, url: "https://user:password@example.com" } },
    { ...base, source: { ...base.source, headers: { Host: "other.example" } } },
    { ...base, source: { ...base.source, headers: { Authorization: "a\r\nb" } } },
  ]) expect(houseInboxSchema.safeParse(bad).success).toBe(false);
});

test("an alert cursor keeps opaque keys and states of a fixed set: no title, no source's key or words; an old one is read as such, and nothing of it comes out again", () => {
  const S = "https://grafana.example.com";
  const result = transitions({ cpu: { state: "active", title: "CPU", text: "large body".repeat(1000) } }, undefined, S);
  expect(result.cursor!.length).toBeLessThan(200);
  for (const word of ["large body", "CPU", "cpu", "active"]) expect(result.cursor).not.toContain(word);
  expect(JSON.parse(result.cursor!)).toEqual({ v: 2, tag: expect.stringMatching(/^[0-9a-f]{32}$/), entries: { [alertKey(S, "cpu")]: { state: "firing" } }, generation: 1 });
  // Read under another scope (a new install key): nothing of it compares, the alerts now are the baseline, quietly.
  expect(transitions({ mem: { state: "active", title: "Mem", text: "" } }, result.cursor, "another install").items).toEqual([]);
  // The upgrade meeting such a cursor leaves it so: its first poll still takes the baseline quietly, a later change says so.
  const migrated = upgradeAlertCursor(result.cursor!, "another install");
  expect(migrated).toBe(result.cursor!);
  const firing = { mem: { state: "active", title: "Mem", text: "" }, disk: { state: "active", title: "Disk", text: "" } };
  const baseline = transitions(firing, migrated, "another install");
  expect(baseline.items).toEqual([]);
  expect(transitions({ ...firing, disk: { state: "ok", title: "Disk", text: "" } }, baseline.cursor, "another install").items).toHaveLength(1);
  expect(transitions({ cpu: { state: "active", title: "CPU", text: "changed annotation" } }, result.cursor, S).items).toHaveLength(0);
  // A cursor kept before: its key and state hold a credential (a source said them). Read (or upgraded), then cleared.
  const old = JSON.stringify({ entries: { "tok-SECRET123:2026": { state: "Alerting tok-SECRET123", title: "x tok-SECRET123" } }, generation: 4 });
  expect(upgradeAlertCursor(old, S)).not.toContain("SECRET123");
  for (const cursor of [old, upgradeAlertCursor(old, S)]) {
    const cleared = transitions({}, cursor, S);
    expect(cleared.items).toHaveLength(1);
    expect(JSON.stringify(cleared)).not.toContain("SECRET123");
    expect(cleared.items[0]!.metadata).toMatchObject({ state: "absent", previousState: "unknown" });
  }
});

test("JSON watcher compares canonical fields, missing vs null, recurrence and persisted hashes", async () => {
  let body: unknown = { price: 5, status: "open", noise: 1, "a/b": { "~": null } };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(body) });
  const source = { kind: "json-watch" as const, url: `http://127.0.0.1:${server.port}`, headers: {}, pointers: ["/price", "/a~1b/~0"] };
  const poll = (cursor?: string, initial: "new" | "latest" = "new") => pollInbox(source, cursor, initial, new AbortController().signal);
  try {
    const baseline = await poll(); expect(baseline.items).toHaveLength(0);
    expect(baseline.cursor).not.toContain("price");
    body = { noise: 2, "a/b": { "~": null }, status: "closed", price: 5 };
    expect((await poll(baseline.cursor)).items).toHaveLength(0);
    body = { price: 6 };
    const changed = await poll(baseline.cursor);
    expect(changed.items[0]!.text).toContain('/price: 6');
    expect(changed.items[0]!.text).toContain('[missing]');
    const imported = await poll(undefined, "latest");
    expect(imported.items).toHaveLength(1);
    body = { price: 5, "a/b": { "~": null } };
    const again = await poll(changed.cursor);
    expect(again.items).toHaveLength(1);
    expect(again.items[0]!.id).not.toBe(changed.items[0]!.id);
    source.pointers = [];
    const whole = await poll();
    body = { "a/b": { "~": null }, price: 5 };
    expect((await poll(whole.cursor)).items).toHaveLength(0);
    body = { price: [1, 2] };
    const array = await poll(whole.cursor);
    body = { price: [2, 1] };
    expect((await poll(array.cursor)).items).toHaveLength(1);
  } finally { server.stop(true); }
});

test("health checks debounce failure, emit recovery once, and distinguish parent cancellation", async () => {
  let status = 200;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ignored", {status}) });
  const source = {kind: "health" as const, url: `http://127.0.0.1:${server.port}/health?token=secret#x`, headers: {}, failures: 2, timeoutMs: 1000, expectedStatus: 200};
  // Its events name the inbox, never its address (a bot never gets it).
  const poll = (cursor?: string) => pollInbox(source, cursor, "new", new AbortController().signal, "Status page");
  try {
    let result = await poll(); expect(result.items).toHaveLength(0);
    status = 503;
    result = await poll(result.cursor); expect(result.items).toHaveLength(0);
    result = await poll(result.cursor); expect(result.items[0]!.title).toBe("Health check «Status page» is down (HTTP 503)");
    expect(result.items[0]!.url).toBeUndefined();
    expect(result.items[0]!.metadata).toMatchObject({ state: "down", httpStatus: 503 });
    for (const word of ["secret", "127.0.0.1", "/health"]) expect(JSON.stringify(result.items[0])).not.toContain(word);
    result = await poll(result.cursor); expect(result.items).toHaveLength(0);
    status = 200;
    result = await poll(result.cursor); expect(result.items[0]!.title).toBe("Health check «Status page» is back");
    result = await poll(result.cursor); expect(result.items).toHaveLength(0);
    status = 503; source.failures = 1;
    result = await poll(); expect(result.items[0]!.title).toBe("Health check «Status page» is down (HTTP 503)"); expect(result.baselineHandled).toBe(true);
    const controller = new AbortController(); controller.abort();
    await expect(pollInbox(source, result.cursor, "new", controller.signal)).rejects.toThrow("cancelled");
  } finally { server.stop(true); }
});

test("RSS/Atom baseline consumes the whole feed; latest brings its newest 50 once; a burst arrives whole, oldest first; namespaces, CDATA and links work", async () => {
  // The feed declares its site: its relative links resolve against it (never against the address it is fetched from).
  let xml = '<rss version="2.0"><channel><title>Feed</title><link>https://site.example/</link>' + Array.from({length: 120}, (_,i) => `<item><guid>${i}</guid><title>Entry ${i}</title><description><![CDATA[<b>Hello</b> world]]></description><link>/item/${i}</link></item>`).join("") + '</channel></rss>';
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(xml) });
  const source = { kind: "rss" as const, url: `http://127.0.0.1:${server.port}/feed`, headers: {} };
  const poll = (cursor?: string, initial: "new" | "latest" = "new") => pollInbox(source, cursor, initial, new AbortController().signal);
  try {
    const baseline = await poll(); expect(baseline.items).toHaveLength(0);
    expect((await poll(baseline.cursor)).items).toHaveLength(0);
    // "Deliver what is there now (up to 50)": the newest 50 (first in the feed when it gives no dates), oldest first,
    // and nothing more of what was there.
    const a = await poll(undefined, "latest"), b = await poll(a.cursor);
    expect([a.items.length, b.items.length]).toEqual([50, 0]);
    expect(a.items.map(item => item.title)).toEqual(Array.from({ length: 50 }, (_, i) => `Entry ${49 - i}`));
    expect(a.items.at(-1)!.text).toBe("Hello world");
    expect(a.items.at(-1)!.url).toBe("https://site.example/item/0");
    // 120 entries new since the last check: all of them, 50 a check, oldest first.
    xml = xml.replace("<title>Feed</title>", "<title>Feed</title>" + Array.from({length: 120}, (_,i) => `<item><guid>n${i}</guid><title>New ${i}</title><pubDate>${new Date(Date.UTC(2026, 10, 30, 12, 0, 120 - i)).toUTCString()}</pubDate></item>`).join(""));
    const n1 = await poll(b.cursor), n2 = await poll(n1.cursor), c = await poll(n2.cursor);
    expect([n1.items.length, n2.items.length, c.items.length]).toEqual([50, 50, 20]);
    expect([n1.items[0]!.title, n2.items[0]!.title, c.items.at(-1)!.title]).toEqual(["New 119", "New 69", "New 0"]);
    xml = '<atom:feed xmlns:atom="http://www.w3.org/2005/Atom" xml:base="https://site.example/"><atom:title>Atom</atom:title><atom:entry><atom:id>new</atom:id><atom:title>A &amp; B</atom:title><atom:summary>Summary</atom:summary><atom:link rel="self" href="/api"/><atom:link rel="alternate" href="/article"/><atom:updated>2026-11-09T12:00:00Z</atom:updated></atom:entry></atom:feed>';
    const atom = await poll(c.cursor);
    expect(atom.items[0]!.title).toBe("A & B"); expect(atom.items[0]!.url).toEndWith("/article");
    expect(atom.items[0]!.occurredAt).toBe("2026-11-09T12:00:00.000Z");
    expect((await poll(atom.cursor)).items).toHaveLength(0);
    for (xml of ['<!DOCTYPE rss [<!ENTITY secret SYSTEM "file:///etc/passwd">]><rss/>', '<rss><channel>', '<html/>']) await expect(poll()).rejects.toThrow();
  } finally { server.stop(true); }
});

test("silent mode requires subscribers and watch configuration is bounded", () => {
  const base = { name: "test", title: "Test", channel: "one", pets: [], source: {kind: "json-watch", url: "https://example.com"} };
  expect(houseInboxSchema.parse(base).delivery).toBe("announce");
  expect(houseInboxSchema.safeParse({...base, delivery: "silent"}).success).toBe(false);
  expect(houseInboxSchema.safeParse({...base, delivery: "silent", pets: ["alice"]}).success).toBe(true);
  for (const pointers of [["price"], ["/bad~2escape"], ["/x", "/x"]]) expect(houseInboxSchema.safeParse({...base, source: {...base.source, pointers}}).success).toBe(false);
});

test("a feed's archive never pours in: an earlier cursor, ids that change on every fetch, or a feed past the memory of what was seen", async () => {
  const items = (from: number, count: number, prefix = "e") => Array.from({ length: count }, (_, i) => `<item><guid>${prefix}${from + i}</guid><title>T${from + i}</title></item>`).join("");
  let xml = `<rss version="2.0"><channel><title>Feed</title>${items(0, 300)}</channel></rss>`;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(xml) });
  const source = { kind: "rss" as const, url: `http://127.0.0.1:${server.port}/feed`, headers: {} };
  const poll = (cursor?: string, initial: "new" | "latest" = "new") => pollInbox(source, cursor, initial, new AbortController().signal);
  try {
    // A cursor an earlier Household wrote (no version): taken as a first check again, quietly.
    const legacy = await poll(JSON.stringify({ seen: [] }), "latest");
    expect(legacy.items).toHaveLength(0);
    expect((await poll(legacy.cursor)).items).toHaveLength(0);
    // Every id new on every fetch: nothing recognised of a long feed is not 300 new entries, 50 a check.
    xml = `<rss version="2.0"><channel><title>Feed</title>${items(0, 300, "regenerated-")}</channel></rss>`;
    const regenerated = await poll(legacy.cursor);
    expect(regenerated.items).toHaveLength(0);
    expect((await poll(regenerated.cursor)).items).toHaveLength(0);
    // A sliding feed of 3,000: 3,000 new entries over time, 50 at a check, and never one of the old ones again.
    xml = `<rss version="2.0"><channel><title>Feed</title>${items(0, 3000)}</channel></rss>`;
    let cursor = (await poll()).cursor;
    const delivered: string[] = [];
    for (let round = 1; round <= 60; round++) {
      xml = `<rss version="2.0"><channel><title>Feed</title>${Array.from({ length: round * 50 }, (_, i) => `<item><guid>n${i}</guid><title>N${i}</title></item>`).join("")}${items(0, Math.max(0, 3000 - round * 50))}</channel></rss>`;
      const result = await poll(cursor);
      delivered.push(...result.items.map(item => item.title));
      cursor = result.cursor;
    }
    expect(delivered.filter(title => title.startsWith("T"))).toEqual([]);
    expect(delivered).toHaveLength(3000);
  } finally { server.stop(true); }
  // CPU-bound by design (60 checks of a 3,000-entry feed, past the 5,000 ids a cursor keeps), not waiting on anything:
  // measured 0.7 s alone on an M-series Mac, 3.1 s on its efficiency cores beside four busy loops, and 5.8-6.0 s when the
  // process gets a tenth of the CPU (stopped 2.7 s of every 3 s), past bun's default of 5 s.
}, 30_000);

test("a healthy inbox loses nothing on upgrade; a feed turned over whole brings what is newer; the cursor stays bounded", async () => {
  const dated = (from: number, count: number, minute: number) => Array.from({ length: count }, (_, i) => `<item><guid>d${from + i}</guid><title>D${from + i}</title><pubDate>${new Date(Date.UTC(2026, 10, 30, 0, minute + count - i)).toUTCString()}</pubDate></item>`).join("");
  let xml = `<rss version="2.0"><channel><title>Feed</title>${dated(0, 100, 0)}</channel></rss>`;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(xml) });
  const source = { kind: "rss" as const, url: `http://127.0.0.1:${server.port}/feed`, headers: {} };
  const poll = (cursor?: string, initial: "new" | "latest" = "new") => pollInbox(source, cursor, initial, new AbortController().signal);
  try {
    // An earlier cursor with no backlog: its few new entries come as on any check.
    const old = await poll();
    const legacy = JSON.stringify({ seen: (JSON.parse(old.cursor!) as { seen: string[] }).seen.slice(3) });
    expect((await poll(legacy)).items.map(item => item.title)).toEqual(["D2", "D1", "D0"]);
    // The whole window replaced by 100 newer entries between two checks: the newest 50 of them, oldest first.
    xml = `<rss version="2.0"><channel><title>Feed</title>${dated(1000, 100, 500)}</channel></rss>`;
    const turned = await poll(old.cursor);
    expect(turned.items).toHaveLength(50);
    expect([turned.items[0]!.title, turned.items.at(-1)!.title]).toEqual(["D1049", "D1000"]);
    expect((await poll(turned.cursor)).items).toHaveLength(0);
    // A feed of exactly 5,000: what the cursor remembers stays at 5,000 however many leave it.
    const many = (from: number) => `<rss version="2.0"><channel><title>Feed</title>${Array.from({ length: 5000 }, (_, i) => `<item><guid>m${from + i}</guid><title>M</title></item>`).join("")}</channel></rss>`;
    xml = many(0);
    let cursor = (await poll()).cursor;
    for (const from of [10, 20]) { xml = many(from); cursor = (await poll(cursor)).cursor; }
    expect((JSON.parse(cursor!) as { seen: string[] }).seen.length).toBeLessThanOrEqual(5000);
  } finally { server.stop(true); }
});

test("a watched URL never reaches an event, a token in its path least of all: not its title, link or facts", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ ok: true, result: [] }) });
  const url = `http://127.0.0.1:${server.port}/bot123456:AAHsecretsecretsecret/getUpdates?offset=1`;
  try {
    const watch = await pollInbox({ kind: "json-watch" as const, url, headers: {}, pointers: [] }, undefined, "latest", new AbortController().signal, "Updates");
    const health = await pollInbox({ kind: "health" as const, url, headers: {}, failures: 1, timeoutMs: 1000, expectedStatus: 500 }, undefined, "new", new AbortController().signal, "Updates");
    for (const item of [...watch.items, ...health.items]) {
      for (const word of ["AAHsecret", "127.0.0.1", "getUpdates", "offset"]) expect(JSON.stringify(item)).not.toContain(word);
      expect(item.title).toContain("«Updates»");
      expect(item.url).toBeUndefined();
    }
    expect(watch.items.length + health.items.length).toBe(2);
  } finally { server.stop(true); }
});
