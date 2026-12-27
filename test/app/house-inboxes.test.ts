import { expect, test } from "bun:test";
import { inboxesFor, journalOf } from "../plugins/inbox-kit";
import { activity, Deletions } from "../../src/app/deletions";
import { inboxLinkRedactor, inboxRedactor } from "../../src/app/house-inboxes";
import { defaultInboxTitle, houseInboxSchema, InboxPollError, type InboxItem } from "../../src/core/house-inboxes";
import type { House } from "../../src/core/household";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { pollInbox, type Poller } from "../../src/infra/inbox-pollers";

const inbox = () => houseInboxSchema.parse({ name: "mail", title: "Mail", source: { kind: "http", url: "https://example.com/feed" }, channel: "one", pets: ["alice", "bob"], intervalSeconds: 60 });
const event = (id: string): InboxItem => ({ id, title: "New " + id, text: "External content" });
function setup(poll: Poller, initial: "new" | "latest" = "new", store = new SqliteStore(":memory:")) {
  let now = 1000000;
  const posted: InboxItem[] = [], delivered: string[] = [];
  let fail: string | undefined;
  const source = { ...inbox(), initial };
  const house: House = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "alice" }, { name: "bob" }], channels: [], people: { owners: [] }, features: { inboxes: true }, inboxes: [source] };
  const service = inboxesFor(store, {
    post: async (_h, _i, e) => { if (fail === "post") throw Error("private token"); posted.push(e); },
    pet: (_h, _i, p) => { if (fail === p) throw Error("private token"); delivered.push(p); },
  }, poll, () => now);
  service.setHouses([house]);
  return { service, store, posted, delivered, house, source, fail: (value?: string) => { fail = value; }, advance: () => { now += 60000; } };
}
test("baseline, durable cursor and IDs skip old items across restart", async () => {
  let items = [event("old")];
  const cursors: (string | undefined)[] = [];
  const poll: Poller = async (_s, cursor) => { cursors.push(cursor); return { items, cursor: "next" }; };
  const s = setup(poll);
  await s.service.run("work", "mail");
  expect(s.posted).toHaveLength(0);
  items = [event("old"), event("new")];
  await s.service.run("work", "mail");
  expect(s.posted).toHaveLength(1);
  expect(s.delivered).toEqual(["alice", "bob"]);
  const restarted = setup(poll, "new", s.store);
  await restarted.service.run("work", "mail");
  expect(restarted.posted).toHaveLength(0);
  expect(cursors).toEqual([undefined, "next", "next"]);
});
test("partial fanout retries only the unfinished recipient, without reposting", async () => {
  const s = setup(async () => ({ items: [event("one")], cursor: "1" }), "latest");
  s.fail("bob");
  const failed = await s.service.run("work", "mail");
  expect(s.posted).toHaveLength(1);
  expect(s.delivered).toEqual(["alice"]);
  expect(failed.status.pendingCount).toBe(1);
  expect(failed.status.error).not.toContain("private token");
  s.fail();
  await s.service.run("work", "mail");
  expect(s.posted).toHaveLength(1);
  expect(s.delivered).toEqual(["alice", "bob"]);
  expect(s.service.list("work")[0]!.status.pendingCount).toBe(0);
});
test("channel failure retains events and cursor; credentials echoed by the source are redacted", async () => {
  const s = setup(async () => ({ items: [{ ...event("one"), text: "Bearer super-secret and super-secret" }], cursor: "1" }), "latest");
  s.source.source = { kind: "http", url: "https://example.com/feed", headers: { Authorization: "Bearer super-secret" } };
  s.fail("post");
  await s.service.run("work", "mail");
  expect(s.service.list("work")[0]!.status.pendingCount).toBe(1);
  s.fail();
  await s.service.run("work", "mail");
  expect(JSON.stringify(s.posted)).not.toContain("super-secret");
  expect(s.posted[0]!.text).toContain("[redacted credential]");
});
test("failed first poll does not advance baseline; paused sources cannot run", async () => {
  let broken = true;
  const s = setup(async () => { if (broken) throw Error("server echoed password"); return { items: [event("old")] }; });
  const result = await s.service.run("work", "mail");
  expect(result.status.initialized).toBe(false);
  expect(result.status.error).not.toContain("password");
  broken = false;
  await s.service.run("work", "mail");
  expect(s.posted).toHaveLength(0);
  s.source.enabled = false;
  await expect(s.service.run("work", "mail")).rejects.toThrow("Resume");
});
test("source changes baseline again and connection test never changes durable state", async () => {
  const s = setup(async () => ({ items: [event("one")], cursor: "head" }));
  await s.service.test(s.source);
  expect(s.service.list("work")[0]!.status.initialized).toBe(false);
  await s.service.run("work", "mail");
  s.source.source = { kind: "http", url: "https://other.example/feed", headers: {} };
  expect(s.service.list("work")[0]!.status.initialized).toBe(false);
  await s.service.run("work", "mail");
  expect(s.posted).toHaveLength(0);
});
test("overlap is refused and edits wait for cancellation before deleting state", async () => {
  let started!: () => void;
  const ready = new Promise<void>(r => { started = r; });
  const s = setup(async (_s, _c, _i, signal) => {
    started();
    await new Promise<void>((resolve, reject) => signal.addEventListener("abort", () => reject(Error("cancel")), { once: true }));
    return { items: [] };
  });
  const run = s.service.run("work", "mail"); await ready;
  await expect(s.service.run("work", "mail")).rejects.toThrow("already");
  await s.service.edit("work", "mail", async () => { s.service.removed("work", "mail"); s.service.setHouses([]); });
  await run;
  expect(s.store.get("house.inboxes.v1.work/mail")).toBeUndefined();
});
test("pending events cannot silently move to a different channel", async () => {
  const s = setup(async () => ({ items: [event("one")] }), "latest");
  s.fail("post"); await s.service.run("work", "mail");
  expect(() => s.service.assertChange("work", { ...s.source, channel: "other" })).toThrow("pending");
});
test("paused pets still get a durable queue entry; Delivery owns when their VM may run", async () => {
  const s = setup(async () => ({ items: [event("one")] }), "latest");
  s.house.pets[1]!.enabled = false;
  await s.service.run("work", "mail");
  expect(s.delivered).toEqual(["alice", "bob"]);
  s.source.pets = ["alice"];
  await s.service.run("work", "mail");
  expect(s.delivered).toEqual(["alice", "bob"]);
  expect(s.service.list("work")[0]!.status.pendingCount).toBe(0);
});

test("rotating credentials preserves the cursor and pending delivery", async () => {
  const cursors: (string | undefined)[] = [];
  const s = setup(async (_source, cursor) => { cursors.push(cursor); return { items: [event("one")], cursor: "head" }; });
  await s.service.run("work", "mail");
  s.source.source = { kind: "http", url: "https://example.com/feed", headers: { Authorization: "Bearer rotated" } };
  expect(s.service.list("work")[0]!.status.initialized).toBe(true);
  await s.service.run("work", "mail");
  expect(cursors).toEqual([undefined, "head"]);
});

test("failure backoff never polls more often than a long custom interval", async () => {
  const s = setup(async () => { throw Error("unavailable"); });
  s.source.intervalSeconds = 86400;
  const result = await s.service.run("work", "mail");
  expect(result.status.nextCheck - Date.parse(result.status.lastCheck!)).toBe(86400000);
});

test("pending event captures delivery mode across edits and restart", async () => {
  const s = setup(async () => ({items: [event("one")]}), "latest");
  s.source.delivery = "silent";
  s.fail("post");
  await s.service.run("work", "mail");
  const raw = JSON.parse(s.store.get("house.inboxes.v1.work/mail")!);
  expect(raw.pending[0].delivery).toBe("silent");
  s.source.delivery = "announce";
  const modes: string[] = [];
  const restarted = inboxesFor(s.store, {post: async (_h,i) => {modes.push(i.delivery);}, pet: (_h,i) => {modes.push(i.delivery);}}, async () => ({items: []}));
  restarted.setHouses([s.house]);
  await restarted.run("work", "mail");
  expect(modes).toEqual(["silent", "silent", "silent"]);
});

test("poller-owned baseline can alert immediately for a failed health check", async () => {
  const s = setup(async () => ({items: [event("down")], baselineHandled: true}));
  await s.service.run("work", "mail");
  expect(s.posted).toHaveLength(1);
});

test("archive persists redacted content and nested metadata before delivery, survives inbox removal", async () => {
  const s = setup(async () => ({items: []}));
  s.source.initial="latest";
  s.source.source={kind:"telegram-bot",token:"12345:ABCDEFGHIJKLMNOPQRSTUVWXYZ_test"};
  const secret=s.source.source.token;
  const poll: Poller=async()=>({items:[{id:"one",title:"New",text:secret,metadata:{nested:{auth:secret},list:[secret],event:42},occurredAt:"2026-11-08T12:00:00Z"}]});
  const service=inboxesFor(s.store,{post:async()=>{throw Error('offline');},pet:()=>{}},poll,()=>Date.parse("2026-11-09T12:00:00Z"), true);
  service.setHouses([s.house]);
  await Bun.sleep(5); // its bot's lock granted (a source naming a bot is read under it, P5.7)
  await service.run('work','mail');
  const archive=journalOf(s.store).find('work','alice',{});
  expect(archive.events).toHaveLength(1);
  expect(JSON.stringify(archive)).not.toContain(secret);
  expect((archive.events[0]!.metadata as { nested: { auth: string } }).nested.auth).toBe('[redacted credential]');
  expect(service.list('work')[0]!.status.pendingCount).toBe(1);
  await service.run('work','mail');expect(journalOf(s.store).find('work','alice',{}).events).toHaveLength(1);
  await service.edit('work','mail',async()=>{service.removed('work','mail');service.setHouses([]);});
  expect(journalOf(s.store).find('work','alice',{}).events).toHaveLength(1);
});

test("Telegram token rotation preserves cursor and the probe uses its non-consuming test hook", async()=>{
 const cursors:(string|undefined)[]=[];
 const poll:Poller=async(_s,c)=>{cursors.push(c);return {items:[],cursor:'saved'};};
 let probes=0;poll.test=async()=>{probes++;return {items:[]};};
 const s=setup(poll);
 s.source.source={kind:'telegram-bot',token:'12345:ABCDEFGHIJKLMNOPQRSTUVWXYZ_test'};
 await s.service.test(s.source);expect(probes).toBe(1);expect(cursors).toEqual([]);
 // Its bot's lock, asked for the source as it is now (a source naming a bot is read under it, P5.7).
 s.service.setHouses([s.house]); await Bun.sleep(5);
 await s.service.run('work','mail');
 s.source.source={kind:'telegram-bot',token:'12345:ABCDEFGHIJKLMNOPQRSTUVWXYZ_rotated'};
 s.service.setHouses([s.house]); await Bun.sleep(5);
 await s.service.run('work','mail');expect(cursors).toEqual([undefined,'saved']);
});

test("three consecutive failures notify once across restart, recovery and a new incident notify again", async () => {
  let broken = true;
  const poll: Poller = async () => { if (broken) throw Error("secret transport diagnostic"); return { items: [] }; };
  const s = setup(poll);
  await s.service.run("work", "mail"); await s.service.run("work", "mail");
  expect(s.posted).toHaveLength(0);
  await s.service.run("work", "mail");
  expect(s.posted.map(i => i.metadata?.status)).toEqual(["failed"]);
  expect(s.delivered).toEqual(["alice", "bob"]);
  expect(JSON.stringify(s.service.list("work"))).not.toContain("secret transport diagnostic");
  const restarted = setup(poll, "new", s.store);
  await restarted.service.run("work", "mail");
  expect(restarted.posted).toHaveLength(0);
  broken = false; await restarted.service.run("work", "mail");
  expect(restarted.posted.map(i => i.metadata?.status)).toEqual(["recovered"]);
  expect(restarted.service.list("work")[0]!.status.failures).toBe(0);
  expect(restarted.service.list("work")[0]!.status.problemSince).toBeUndefined();
  broken = true;
  for (let n = 0; n < 3; n++) await restarted.service.run("work", "mail");
  expect(restarted.posted.map(i => i.metadata?.status)).toEqual(["recovered", "failed"]);
  expect(restarted.posted[1]!.id).not.toBe(s.posted[0]!.id);
});

test("operational notices bypass blocked channel announcements and archive for offline pets", async () => {
  const s = setup(async () => ({ items: [event("one")] }), "latest");
  const notifications: string[] = [];
  const service = inboxesFor(s.store, {
    post: async (_h, i) => { if (i.delivery !== "silent") throw Error("channel unavailable"); },
    pet: (_h, _i, pet, item) => notifications.push(`${pet}:${item.metadata?.status}`),
  }, async () => ({ items: [event("one")] }), Date.now, true);
  service.setHouses([s.house]);
  for (let n = 0; n < 4; n++) await service.run("work", "mail");
  expect(notifications).toEqual(["alice:failed", "bob:failed"]);
  expect(service.list("work")[0]!.status.pendingCount).toBe(1);
  const history = journalOf(s.store).find("work", "alice", {}).events;
  expect(history.some(e => (e.metadata as Record<string, unknown>).kind === "poller_status" && (e.metadata as Record<string, unknown>).status === "failed")).toBe(true);
});

test("failed notification fanout retries only unfinished pets and keeps recovery order", async () => {
  let broken = true;
  const s = setup(async () => { if (broken) throw Error("offline"); return {items: []}; });
  s.fail("bob");
  for (let n = 0; n < 3; n++) await s.service.run("work", "mail");
  expect(s.delivered).toEqual(["alice"]);
  broken = false; s.fail();
  await s.service.run("work", "mail");
  expect(s.delivered).toEqual(["alice", "bob", "alice", "bob"]);
  expect(s.posted.map(i => i.metadata?.status)).toEqual(["failed", "recovered"]);
});

test("operator cancellation does not increment failures or raise outage", async () => {
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const s = setup(async (_s, _c, _i, signal) => {
    started(); await new Promise((_, reject) => signal.addEventListener("abort", () => reject(Error("cancelled"))));
    return {items: []};
  });
  const running = s.service.run("work", "mail"); await ready;
  await s.service.stop(); await running;
  expect(s.service.list("work")[0]!.status.failures).toBe(0);
  expect(s.posted).toHaveLength(0);
});

test("a quiet subscriber gets the event in its history without being woken", async () => {
  const s = setup(async () => ({ items: [event("one")], cursor: "1" }), "latest");
  s.source.quiet = ["bob"];
  const woken: string[] = [];
  const service = inboxesFor(s.store, { post: async () => {}, pet: (_h, _i, pet) => woken.push(pet) }, async () => ({ items: [event("one")], cursor: "1" }), Date.now, true);
  service.setHouses([s.house]);
  await service.run("work", "mail");
  expect(woken).toEqual(["alice"]);
  expect(service.list("work")[0]!.status.pendingCount).toBe(0);
  expect(journalOf(s.store).find("work", "bob", {}).events.map(e => e.title)).toEqual(["New one"]);
});
test("quiet pets must be subscribers", () => {
  expect(houseInboxSchema.safeParse({ ...inbox(), quiet: ["carol"] }).success).toBe(false);
  expect(houseInboxSchema.parse({ ...inbox(), quiet: ["bob"] }).quiet).toEqual(["bob"]);
  expect(inbox().quiet).toEqual([]);
});

test("mail TLS mode and certificate changes preserve legacy cursor and pending events", async () => {
  for (const kind of ["imap", "pop3"] as const) {
    const cursors: (string | undefined)[] = [];
    const s = setup(async (_source, cursor) => { cursors.push(cursor); return { items: [event("one")], cursor: "mail-head" }; }, "latest");
    s.source.source = { kind, host: "127.0.0.1", port: 1143, username: "user", password: "old", ...(kind === "imap" ? { mailbox: "INBOX" } : {}) } as typeof s.source.source;
    s.fail("post");
    await s.service.run("work", "mail");
    const before = s.service.list("work")[0]!.status;
    expect(before.pendingCount).toBe(1);
    s.source.source = { ...s.source.source, security: "starttls", tlsCertificate: "-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----", password: "new" } as typeof s.source.source;
    expect(() => s.service.assertChange("work", s.source)).not.toThrow();
    expect(s.service.list("work")[0]!.status.pendingCount).toBe(1);
    expect(s.service.list("work")[0]!.status.initialized).toBe(true);
    s.fail();
    await s.service.run("work", "mail");
    expect(cursors).toEqual([undefined, "mail-head"]);
    expect(s.posted).toHaveLength(1);
    s.source.source = { ...s.source.source, port: 993 } as typeof s.source.source;
    expect(s.service.list("work")[0]!.status.initialized).toBe(false);
  }
});

test("with inboxes off in the workspace nothing is checked, a manual check is refused, and switching off stops a running check", async () => {
  let release!: () => void;
  let polls = 0;
  const poll: Poller = async (_s, _c, _i, signal) => {
    polls++;
    await new Promise<void>((resolve, reject) => { release = resolve; signal?.addEventListener("abort", () => reject(signal.reason)); });
    return { items: [event("one")] };
  };
  const s = setup(poll);
  const running = s.service.run("work", "mail");
  await Bun.sleep(0);
  expect(polls).toBe(1);
  const off = { ...s.house, features: { inboxes: false } };
  s.service.setHouses([off]);
  await running;
  expect(s.posted).toHaveLength(0);
  s.advance(); s.advance();
  s.service.tick();
  await Bun.sleep(0);
  expect(polls).toBe(1);
  await expect(s.service.run("work", "mail")).rejects.toThrow("Inboxes are off");
  s.service.setHouses([{ ...s.house, features: {} }]);
  await expect(s.service.run("work", "mail")).rejects.toThrow("Inboxes are off"); // off by default
  s.service.setHouses([s.house]);
  s.service.tick();
  await Bun.sleep(0);
  expect(polls).toBe(2);
  release();
  await s.service.stop();
});

test("a URL credential that looks like nothing in particular never comes out: not in the view, nor in a title or error a poll stores", async () => {
  const hidden = "alice-private-feed-2024";
  const url = `https://example.com/feeds/${hidden}/rss`;
  let fail = false;
  // The source echoes its own address: in a title, and in the error a poll raises.
  const poll: Poller = async () => { if (fail) throw new InboxPollError(`Feed at example.com/feeds/${hidden}/rss answered 500`); return { items: [event("one"), { id: "two", title: `New post on ${url}`, text: `Read ${encodeURIComponent(hidden)}` }], cursor: "c" }; };
  const s = setup(poll, "latest");
  s.source.source = { kind: "rss", url, headers: {} };
  s.service.setHouses([s.house]);
  await s.service.run("work", "mail");
  fail = true;
  await s.service.run("work", "mail");
  const view = s.service.list("work")[0]!;
  expect(view.inbox.source).toMatchObject({ url: "https://example.com/…/…/…" });
  expect(view.target).toBe("example.com/…/…/…");
  expect(view.urlHidden).toBe(true);
  // The whole URL, as entered and without its scheme, is one unit.
  expect(view.status.recent.map((each) => each.title)).toContain("New post on [redacted credential]");
  expect(view.status.error).toBe("Feed at [redacted credential] answered 500");
  // Stored so, not only shown so.
  const stored = [...Array(1)].map(() => s.store.get("house.inboxes.v1.work/mail")).join("");
  for (const text of [JSON.stringify(view), stored, JSON.stringify(s.posted)]) {
    expect(text).not.toContain(hidden);
    expect(text).not.toContain(encodeURIComponent(hidden).replace(/-/g, "-"));
  }
});

test("short URL credentials are masked as units with their delimiters, a mailbox's 1-character password at any length, and ordinary feeds stay readable", async () => {
  // A query pair and a user's password of two characters, echoed by the source in a title and an error.
  let fail = false;
  const url = "https://u:pw@example.com/feed?k=ab";
  const poll: Poller = async () => { if (fail) throw new InboxPollError("GET example.com/feed?k=ab as u:pw@ failed"); return { items: [{ id: "one", title: "Fetched with k=ab via u:pw@example.com", text: "the query was ?k=ab" }], cursor: "c" }; };
  const s = setup(poll, "latest");
  s.source.source = { kind: "http", url, headers: {} };
  s.service.setHouses([s.house]);
  await s.service.run("work", "mail");
  fail = true;
  await s.service.run("work", "mail");
  const view = s.service.list("work")[0]!;
  const stored = s.store.get("house.inboxes.v1.work/mail")!;
  for (const text of [JSON.stringify(view.status), stored, JSON.stringify(s.posted)]) for (const unit of ["k=ab", "u:pw@"]) expect(text).not.toContain(unit);
  expect(view.status.recent[0]!.title).toBe("Fetched with [redacted credential] via [redacted credential]example.com");

  // A mailbox password of one character, in the error a poll raises.
  const mail = setup(async () => { throw new InboxPollError("login refused: password Q is wrong"); });
  mail.source.source = { kind: "imap", host: "imap.example.com", port: 993, username: "me@example.com", password: "Q", mailbox: "INBOX" };
  mail.service.setHouses([mail.house]);
  await mail.service.run("work", "mail");
  expect(mail.service.list("work")[0]!.status.error).toBe("login refused: password [redacted credential] is wrong");

  // A public releases feed, a health check and a JSON watch: their own words come through as they are.
  for (const [source, title, text] of [
    [{ kind: "rss", url: "https://github.com/oven-sh/bun/releases.atom", headers: {} }, "Bun v1.2.0", "New in github.com/oven-sh/bun/releases: the releases page"],
    [{ kind: "health", url: "https://example.com/health", headers: {}, timeoutMs: 1000, failures: 1, expectedStatus: 200 }, "example.com/… is healthy", "health checked"],
    [{ kind: "json-watch", url: "https://example.com/api/status", headers: {}, pointers: ["/status"] }, "JSON changed · example.com/…/…", "/status: \"up\""],
  ] as const) {
    const plain = setup(async () => ({ items: [{ id: "x", title, text }], cursor: "c" }), "latest");
    plain.source.source = source as never;
    plain.service.setHouses([plain.house]);
    await plain.service.run("work", "mail");
    expect([source.kind, plain.posted[0]?.title, plain.posted[0]?.text]).toEqual([source.kind, title, text]);
  }
});

test("an inbox's default name is its kind and a number; a health check's events name the inbox, never its address, nor does the connection test", async () => {
  const hidden = "alice-private-feed-2024";
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("down", { status: 500 }) });
  try {
    const url = `http://127.0.0.1:${server.port}/feeds/${hidden}/health`;
    const source = { kind: "health" as const, url, headers: {}, timeoutMs: 2000, failures: 1, expectedStatus: 200 };
    expect(defaultInboxTitle("health")).toBe("Health check 1");
    expect(defaultInboxTitle("health", ["Health check 1", "RSS feed 1"])).toBe("Health check 2");
    expect(defaultInboxTitle("rss", ["Health check 1"])).toBe("RSS feed 1");
    const s = setup(pollInbox, "latest");
    Object.assign(s.source, { title: defaultInboxTitle("health"), source });
    s.service.setHouses([s.house]);
    const tested = await s.service.test(s.source);
    await s.service.run("work", "mail");
    expect(s.posted[0]!.title).toBe("Health check «Health check 1» is down (HTTP 500)");
    expect(tested.message).toStartWith("Health check «Health check 1» is down (HTTP 500)");
    const toBots = [JSON.stringify(tested), JSON.stringify(s.posted), s.store.get("house.inboxes.v1.work/mail")!];
    for (const text of toBots) { expect(text).not.toContain(hidden); expect(text).not.toContain("/feeds/"); expect(text).not.toContain(`127.0.0.1:${server.port}`); }
  } finally { server.stop(true); }
});

/** An inbox polling a real feed on a local server (its links resolved as a reader would), with its history kept. */
async function feedInbox(path: string, xml: string) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(xml, { headers: { "content-type": "application/rss+xml" } }) });
  const port = server.port;
  const store = new SqliteStore(":memory:");
  const s = setup(pollInbox, "latest", store);
  const url = `http://127.0.0.1:${port}${path}`;
  Object.assign(s.source, { source: { kind: "rss", url, headers: {} } });
  const service = inboxesFor(store, { post: async (_h, _i, e) => { s.posted.push(e); }, pet: () => {} }, pollInbox, () => 1_000_000, true);
  service.setHouses([s.house]);
  await service.run("work", "mail");
  server.stop(true);
  const history = journalOf(store).find("work", "alice", {}).events;
  return { url, port, service, posted: s.posted, history, everything: JSON.stringify([s.posted, service.list("work"), history, store.get("house.inboxes.v1.work/mail")]) };
}
const rss = (items: string, site = "") => `<rss version="2.0"><channel><title>Feed</title>${site ? `<link>${site}</link>` : ""}${items}</channel></rss>`;

test("a feed's relative links resolve against the site it declares, never against its own address; with none declared they are dropped", async () => {
  const hidden = "alice-private-feed-2024";
  const items = `<item><guid>1</guid><title>First</title><pubDate>Mon, 30 Nov 2026 12:00:00 GMT</pubDate><link>post1.html</link></item><item><guid>2</guid><title>Second</title><pubDate>Mon, 30 Nov 2026 12:00:00 GMT</pubDate><link>https://blog.example.org/about</link></item>`;
  const declared = await feedInbox(`/${hidden}/feed.xml`, rss(items, "https://blog.example.org/posts/"));
  expect(declared.posted.map((item) => item.url).sort()).toEqual(["https://blog.example.org/about", "https://blog.example.org/posts/post1.html"]);
  const undeclared = await feedInbox(`/${hidden}/feed.xml`, rss(items));
  expect(undeclared.posted.map((item) => item.url ?? null).sort()).toEqual(["https://blog.example.org/about", null]);
  // What bots get (the events, the history): nothing of the feed's own address. (Its owner's list shows its host.)
  for (const feed of [declared, undeclared]) { const toBots = JSON.stringify([feed.posted, feed.history]); expect(toBots).not.toContain(hidden); expect(toBots).not.toContain(`127.0.0.1:${feed.port}`); }
  // Atom: its own `xml:base` or alternate link, the same.
  const atom = await feedInbox(`/${hidden}/feed.atom`, `<feed xmlns="http://www.w3.org/2005/Atom" xml:base="https://site.example.net/news/"><title>F</title><entry><id>a</id><title>A</title><link href="a.html"/></entry></feed>`);
  expect(atom.posted.map((item) => item.url)).toEqual(["https://site.example.net/news/a.html"]);
});

test("what a feed echoes of its own address is masked: the whole URL, its encoded forms, its path and query, a token in an item's link (the link dropped)", async () => {
  const token = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
  const path = `/acme/secretword/releases.atom`;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => {
    const url = request.url;
    return new Response(rss(`<item><guid>1</guid><title>Fetched ${url}</title><link>https://github.com/acme/repo/releases?access_token=${token}</link><description>Encoded ${encodeURIComponent(url)} and escaped ${JSON.stringify(url).slice(1, -1).replace(/\//g, "\\/")} and path ${path}?access_token=${token}</description></item>`, "https://github.com/acme/repo"));
  } });
  try {
    const store = new SqliteStore(":memory:");
    const s = setup(pollInbox, "latest", store);
    Object.assign(s.source, { source: { kind: "rss", url: `http://127.0.0.1:${server.port}${path}?access_token=${token}`, headers: {} } });
    const service = inboxesFor(store, { post: async (_h, _i, e) => { s.posted.push(e); }, pet: () => {} }, pollInbox, () => 1_000_000, true);
    service.setHouses([s.house]);
    await service.run("work", "mail");
    const everything = JSON.stringify([s.posted, journalOf(store).find("work", "alice", {}), store.get("house.inboxes.v1.work/mail")]);
    for (const word of ["secretword", token, `127.0.0.1:${server.port}`, encodeURIComponent(path)]) expect(everything).not.toContain(word);
    expect(s.posted[0]!.url).toBeUndefined();
  } finally { server.stop(true); }
});

test("units are masked only with their delimiters: a feed's own URL never eats its site's other paths", () => {
  const redact = (url: string, text: string) => inboxRedactor({ source: { kind: "rss", url, headers: {} } })(text);
  // The feed's own URL never eats its site's other pages, its own pages under it neither (exact echoes only).
  expect(redact("https://site.com/blog?format=rss", "Read site.com/blog/my-post and https://site.com/blog/my-post")).toBe("Read site.com/blog/my-post and https://site.com/blog/my-post");
  expect(redact("https://site.com/feed", "Comments at /feedback-wanted")).toBe("Comments at /feedback-wanted");
  // Another path's query with the same plain pair (`page=1`): whole (a value goes anywhere only when it could be a secret).
  expect(redact("https://site.com/x?page=1", "Next: https://site.com/list?page=1")).toBe("Next: https://site.com/list?page=1");
  // The units themselves still go, with their delimiters.
  expect(redact("https://site.com/blog?format=rss", "from site.com/blog?format=rss and more")).toBe("from [redacted credential] and more");
  expect(redact("https://site.com/blog?format=rss", "ends with site.com/blog?format=rss.")).not.toContain("format=rss");
});

test("an inbox's URL is masked however text carries it: before punctuation, in brackets or a link, with a slash after, percent-encoded, partly encoded, JSON-escaped", () => {
  const url = "https://example.com/feeds/alice-private";
  const redact = inboxRedactor({ source: { kind: "rss", url, headers: {} } });
  const cases: [string, string][] = [
    [`See ${url}.`, "See [redacted credential]."],
    [`(${url})`, "([redacted credential])"],
    [`[feed](${url}), next`, "[feed]([redacted credential]), next"],
    [`${url}/`, "[redacted credential]/"],
    [`go to ${encodeURIComponent(url)} now`, "go to [redacted credential] now"],
    [`path=feeds%2Falice-private&x=1`, "path=[redacted credential]&x=1"],
    [`{"link":"${url.replace(/\//g, "\\/")}"}`, `{"link":"[redacted credential]"}`],
  ];
  for (const [text, masked] of cases) expect([text, redact(text)]).toEqual([text, masked]);
  for (const [text] of cases) expect(redact(text)).not.toContain("alice-private");
});

test("masking happens once, from the text as it came: a marker the source wrote itself is text like any other, a 1-character credential beside it masked", () => {
  const redact = inboxRedactor({ source: { kind: "imap", host: "imap.example.com", port: 993, username: "me", password: "]", mailbox: "INBOX" } });
  // The source's own `[redacted credential]` hides no `]` of it; and no marker Household puts in is looked into again.
  expect(redact("see [redacted credential] and ]")).toBe("see [redacted credential[redacted credential] and [redacted credential]");
  const short = inboxRedactor({ source: { kind: "imap", host: "imap.example.com", port: 993, username: "me", password: "e", mailbox: "INBOX" } });
  expect(short("e [redacted credential]")).toBe("[redacted credential] [r[redacted credential]dact[redacted credential]d cr[redacted credential]d[redacted credential]ntial]");
  expect(short("one")).toBe("on[redacted credential]");
  // Its URL's units and its values in one pass too: no value is looked for inside the marker a unit put in.
  const both = inboxRedactor({ source: { kind: "http", url: "https://example.com/feeds/abc", headers: { "X-Key": "e" } } });
  const out = both("at https://example.com/feeds/abc now");
  expect(out).not.toContain("abc");
  expect(out.replaceAll("[redacted credential]", "")).not.toMatch(/[[\]]/);
});

test("masking touches content only: a 1-character credential in an id's digest leaves every id as it was; a metadata key holding it goes whole", async () => {
  // A mailbox password of one character: `e`, as in any 64-digit hex digest, and as a key of the source's metadata.
  const poll: Poller = async () => ({ items: [{ id: "event-7", title: "Login e ok", text: "body", metadata: { e: "x e", a: { b: ["e", "c"] } } }], cursor: "c" });
  const store = new SqliteStore(":memory:");
  const s = setup(poll, "latest", store);
  s.source.source = { kind: "imap", host: "imap.example.com", port: 993, username: "me", password: "e", mailbox: "INBOX" };
  const service = inboxesFor(store, { post: async (_h, _i, e) => { s.posted.push(e); }, pet: (_h, _i, p) => { s.delivered.push(p); } }, poll, () => 1_000_000, true);
  service.setHouses([s.house]);
  await service.run("work", "mail");
  await service.run("work", "mail"); // seen already: nothing new, nothing doubled
  // Its id: the digest Household gave it, `e` among its digits, never masked.
  const given = s.posted[0]!.id;
  expect(given).toMatch(/^[0-9a-f]{64}$/);
  expect(given).toContain("e");
  const masked = "[redacted credential]";
  // The key that is the credential is no content to rewrite: that entry goes, the rest masked in place.
  expect(s.posted.map((item) => [item.title, item.metadata])).toEqual([[`Login ${masked} ok`, { a: { b: [masked, "c"] } }]]);
  const archive = journalOf(store).find("work", "alice", {}).events;
  expect(archive).toHaveLength(1);
  expect(archive[0]!.metadata).toEqual({ a: { b: [masked, "c"] } });
  const state = JSON.parse(store.get("house.inboxes.v1.work/mail")!);
  expect(state.recent.map((each: { id: string; status: string }) => [each.id, each.status])).toEqual([[given, "delivered"]]); // the mark on the original row
  expect(s.delivered).toEqual(["alice", "bob"]);
});

test("a short query secret is masked wherever a query carries it, a link of another path included (the link dropped); the address without its query too, never a page under it", () => {
  const redact = inboxRedactor({ source: { kind: "rss", url: "https://example.com/feed?key=abc123", headers: {} } });
  const link = inboxLinkRedactor({ source: { kind: "rss", url: "https://example.com/feed?key=abc123", headers: {} } });
  expect(link("https://example.com/other?key=abc123")).toBe("");
  expect(redact("see https://example.com/other?key=abc123 and https://cdn.example.net/x?sig=zz9&token=t0k")).toBe("see https://example.com/other?key=[redacted credential] and https://cdn.example.net/x?sig=[redacted credential]&token=[redacted credential]");
  // The address without its query, as the source names itself: masked; a page it publishes under it: whole.
  expect(redact("Feed at example.com/feed, item at example.com/feed/item-1")).toBe("Feed at [redacted credential], item at example.com/feed/item-1");
  expect(link("https://example.com/feed")).toBe("");
  expect(link("https://example.com/feed/item-1")).toBe("https://example.com/feed/item-1");
});

test("the upgrade makes an alert snapshot's kept cursor opaque (its keys, states and titles said by the source), and a cleared alert then says nothing of it; any other cursor is kept byte for byte", async () => {
  const { suppressPreUpgradeInboxText } = await import("../../src/app/migrations");
  let alerts: unknown[] = [{ fingerprint: "f1", startsAt: "2026-12-01T00:00:00Z", labels: { alertname: "Disk full" }, annotations: {}, status: { state: "active" } }];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(alerts) });
  try {
    const store = new SqliteStore(":memory:");
    const s = setup(pollInbox, "latest", store);
    const url = `http://127.0.0.1:${server.port}`;
    Object.assign(s.source, { source: { kind: "grafana", url, headers: { Authorization: "Bearer graf-token-0001" } } });
    const service = inboxesFor(store, { post: async (_h, _i, e) => { s.posted.push(e); }, pet: () => {} }, pollInbox, () => 1_000_000, true);
    service.setHouses([s.house]);
    await service.run("work", "mail");
    const key = "house.inboxes.v1.work/mail";
    // As this Household's previous version kept it: the source's own key, state and title (a credential in them, say).
    const state = JSON.parse(store.get(key)!);
    state.cursor = JSON.stringify({ entries: { "f1:2026-12-01T00:00:00Z": { state: "active graf-token-0001", title: "Disk full on graf-token-0001" } }, generation: 1 });
    store.set(key, JSON.stringify(state));
    // A custom HTTP source's own cursor, with an `entries` object of its own: not an alert snapshot.
    const custom = JSON.stringify({ entries: { a: { state: "x", title: "keep me" } }, next: 7 });
    store.set("house.inboxes.v1.work/custom", JSON.stringify({ fingerprint: "f", cursor: custom }));
    const http = { ...s.source, name: "custom", source: { kind: "http" as const, url: "https://example.com/inbox", headers: {} } };
    journalOf(store).recordInbox("work", http, { id: "x", title: "t", text: "t" });
    await suppressPreUpgradeInboxText({ records: store, config: { load: async () => ({ houses: [{ ...s.house, inboxes: [s.source, http] }], keys: [] }) as never, document: async () => { throw new Error("unused"); }, renameInbox: async () => {} }, key: new Uint8Array(32) });
    for (const word of ["Disk full", "graf-token-0001", "f1:2026"]) expect(store.get(key)).not.toContain(word);
    expect(JSON.parse(store.get("house.inboxes.v1.work/custom")!).cursor).toBe(custom);
    alerts = [];
    await service.run("work", "mail");
    expect(s.posted.at(-1)!.title).toBe("An alert is no longer active");
    expect(s.posted.at(-1)!.metadata).toMatchObject({ state: "absent", previousState: "unknown" });
    expect(JSON.stringify(s.posted.slice(1))).not.toContain("graf-token-0001");
    expect(JSON.stringify(s.posted.slice(1))).not.toContain("Disk full");
  } finally { server.stop(true); }
});

test("a subscription's query value goes anywhere only when it could be a secret; plain ones stay masked as their own pair, credential-named ones anywhere", () => {
  const redact = (url: string, text: string) => inboxRedactor({ source: { kind: "http", url, headers: {} } })(text);
  const link = (url: string, text: string) => inboxLinkRedactor({ source: { kind: "rss", url, headers: {} } })(text);
  // Plain values (`lang=en`, `page=1`, `limit=50`): an ordinary link, a count, survive.
  expect(link("https://site.com/feed?lang=en", "https://site.com/post/1?lang=en")).toBe("https://site.com/post/1?lang=en");
  expect(redact("https://api.example.com/events?page=1&limit=50", "count=1, total=50")).toBe("count=1, total=50");
  // As their own pair, standing alone: masked still.
  expect(redact("https://api.example.com/events?page=1&limit=50", "asked with limit=50")).toBe("asked with [redacted credential]");
  // A value that could be a secret, under a neutral name: masked in another link too.
  expect(redact("https://site.com/feed?u=a8f3k2m9", "see https://site.com/other?ref=a8f3k2m9")).toBe("see https://site.com/other?ref=[redacted credential]");
  // A credential-named one: anywhere, at any length.
  expect(redact("https://site.com/feed?key=ab", "see https://cdn.example.net/x?key=ab")).toBe("see https://cdn.example.net/x?key=[redacted credential]");
});

test("a credential-named query value of the subscription is masked anywhere, at any length, even alone, as a whole token only", async () => {
  const redact = inboxRedactor({ source: { kind: "rss", url: "https://example.com/feed?key=ab9", headers: {} } });
  expect(redact("your key is ab9, abba stays, xab9y too")).toBe("your key is [redacted credential], abba stays, xab9y too");
  // In an event's metadata value too, as it comes in.
  const poll: Poller = async () => ({ items: [{ id: "x", title: "t", text: "key ab9", metadata: { k: "ab9", band: "abba" } }], cursor: "c" });
  const store = new SqliteStore(":memory:");
  const s = setup(poll, "latest", store);
  s.source.source = { kind: "rss", url: "https://example.com/feed?key=ab9", headers: {} };
  s.service.setHouses([s.house]);
  await s.service.run("work", "mail");
  expect(s.posted.map((item) => [item.text, item.metadata])).toEqual([["key [redacted credential]", { k: "[redacted credential]", band: "abba" }]]);
});

test("an alert's id is the install key's, per workspace and inbox: the same alert differs between inboxes and installs, and stays across a credential rotation", async () => {
  const { alertScope } = await import("../../src/app/house-inboxes");
  const alerts = [{ fingerprint: "f1", startsAt: "2026-12-01T00:00:00Z", labels: { alertname: "Disk" }, annotations: {}, status: { state: "active" } }];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(alerts) });
  try {
    const url = `http://127.0.0.1:${server.port}`;
    const alertOf = async (key: Uint8Array, name: string, token: string) => {
      const s = setup(pollInbox, "latest");
      Object.assign(s.source, { name, source: { kind: "grafana", url, headers: { Authorization: `Bearer ${token}` } } });
      const service = inboxesFor(s.store, { post: async (_h, _i, e) => { s.posted.push(e); }, pet: () => {} }, pollInbox, () => 1_000_000, undefined, key);
      service.setHouses([s.house]);
      await service.run("work", name);
      return String(s.posted[0]!.metadata!.alert);
    };
    const one = new Uint8Array(32).fill(1), two = new Uint8Array(32).fill(2);
    const first = await alertOf(one, "alerts", "token-a");
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(await alertOf(one, "alerts", "token-b")).toBe(first); // a credential rotated: the same alert
    expect(await alertOf(one, "other-alerts", "token-a")).not.toBe(first); // another inbox
    expect(await alertOf(two, "alerts", "token-a")).not.toBe(first); // another install
    // Not of the address: the same inbox under another URL keeps its scope (what keys it is the install's and the inbox's).
    expect(alertScope(one, "work", "alerts")).not.toContain(url);
  } finally { server.stop(true); }
});

test("the upgrade converts a kept alert cursor with the ids its polls make: an alert still firing brings no event", async () => {
  const { suppressPreUpgradeInboxText } = await import("../../src/app/migrations");
  const alerts = [{ fingerprint: "f1", startsAt: "2026-12-01T00:00:00Z", labels: { alertname: "Disk" }, annotations: {}, status: { state: "active" } }];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(alerts) });
  try {
    const key = new Uint8Array(32).fill(7);
    const store = new SqliteStore(":memory:");
    const s = setup(pollInbox, "latest", store);
    Object.assign(s.source, { source: { kind: "grafana", url: `http://127.0.0.1:${server.port}`, headers: {} } });
    const service = inboxesFor(store, { post: async (_h, _i, e) => { s.posted.push(e); }, pet: () => {} }, pollInbox, () => 1_000_000, true, key);
    service.setHouses([s.house]);
    await service.run("work", "mail");
    // As the previous version kept it: the alert by the source's own key and state.
    const state = JSON.parse(store.get("house.inboxes.v1.work/mail")!);
    state.cursor = JSON.stringify({ entries: { "f1:2026-12-01T00:00:00Z": { state: "active", title: "Disk" } }, generation: 3 });
    store.set("house.inboxes.v1.work/mail", JSON.stringify(state));
    await suppressPreUpgradeInboxText({ records: store, config: { load: async () => ({ houses: [s.house], keys: [] }) as never, document: async () => { throw new Error("unused"); }, renameInbox: async () => {} }, key });
    const before = s.posted.length;
    await service.run("work", "mail");
    expect(s.posted.slice(before)).toEqual([]);
  } finally { server.stop(true); }
});

test("a numeric credential of the subscription a source sends back as a JSON number is masked by its text; a switch's word stays", async () => {
  const poll: Poller = async () => ({ items: [{ id: "x", title: "t", text: "pin 482913, auth true", metadata: { pin: 482913, other: 7, ok: true, list: [482913] } }], cursor: "c" });
  const s = setup(poll, "latest");
  s.source.source = { kind: "http", url: "https://example.com/events?pin=482913&auth=true", headers: {} };
  s.service.setHouses([s.house]);
  await s.service.run("work", "mail");
  expect(s.posted.map((item) => [item.text, item.metadata])).toEqual([["pin [redacted credential], auth true", { pin: "[redacted credential]", other: 7, ok: true, list: ["[redacted credential]"] }]]);
  // A switch's word (`auth=true`) is masked only as its own pair; a short credential still anywhere.
  const redact = inboxRedactor({ source: { kind: "rss", url: "https://example.com/feed?auth=true&key=ab", headers: {} } });
  expect(redact("true story: ab, see ?auth=true")).toBe("true story: [redacted credential], see ?auth=[redacted credential]");
});

test("a deleted bot is no longer an audience of the events still to deliver: a bot of its name, subscribed again, gets none of them", async () => {
  const s = setup(async () => ({ items: [event("one")], cursor: "1" }), "latest");
  // Delivered to no one yet (the channel is down): pending for alice and bob.
  s.fail("post");
  await s.service.run("work", "mail");
  expect(s.service.list("work")[0]!.status.pendingCount).toBe(1);
  await s.service.forgetBot("work", "alice", ["mail", "gone"]);
  await s.service.forgetBot("work", "alice", ["mail"]); // again: nothing more
  // Back up, alice made again (still subscribed by the config): only bob is told of the event from before.
  s.fail();
  await s.service.run("work", "mail");
  expect(s.delivered).toEqual(["bob"]);
});

test("an event's audience is each subscriber's incarnation as the config was taken: a bot being deleted gets nothing from its deletion's start, nor does a replacement made under its name before the config names it again", async () => {
  const store = new SqliteStore(":memory:");
  const incarnations = store.incarnations;
  const alice = incarnations.ensure("work", "alice", "bot")!;
  incarnations.ensure("work", "bob", "bot");
  const woken: string[] = [];
  const s = setup(async () => ({ items: [] }), "latest", store);
  let items = [event("one")];
  const service = inboxesFor(store, { post: async () => {}, pet: (_h, _i, pet) => woken.push(pet) }, async () => ({ items, cursor: String(items.length) }), Date.now, true, undefined, { of: (house, pet) => incarnations.current(house, pet)?.id, live: (id) => incarnations.live(id) });
  service.setHouses([s.house]); // alice subscribed, as she was
  // Her deletion starts (retired), and a replacement under her name is live before the config is taken again.
  incarnations.retire(alice.id);
  incarnations.ensure("work", "alice", "bot");
  await service.run("work", "mail");
  expect(woken).toEqual(["bob"]);
  expect(journalOf(store).find("work", "alice", {}).events).toEqual([]);
  // Once the config is taken again, the replacement is an audience of what comes after.
  service.setHouses([s.house]);
  items = [event("one"), event("two")];
  await service.run("work", "mail");
  expect(woken).toEqual(["bob", "alice", "bob"]);
  expect(journalOf(store).find("work", "alice", {}).events.map((e) => e.title)).toEqual(["New two"]);
});

test("a bot whose deletion is in force takes no inbox event in, its identity still live until its VM is gone; one whose deletion is over or never came takes them", async () => {
  const store = new SqliteStore(":memory:");
  const incarnations = store.incarnations;
  incarnations.ensure("work", "alice", "bot");
  incarnations.ensure("work", "bob", "bot");
  const deletions = new Deletions(store);
  const woken: string[] = [];
  const s = setup(async () => ({ items: [] }), "latest", store);
  let items = [event("one")];
  const service = inboxesFor(store, { post: async () => {}, pet: (_h, _i, pet) => woken.push(pet) }, async () => ({ items, cursor: String(items.length) }), Date.now, true, undefined, { of: (house, pet) => incarnations.current(house, pet)?.id, live: activity(incarnations, deletions).incarnation });
  service.setHouses([s.house]);
  // Her deletion asked (in force), her VM not gone yet: still live, but nothing more comes in.
  const id = deletions.requestFiles("work", "alice", "delete");
  await service.run("work", "mail");
  expect([woken, incarnations.current("work", "alice") !== undefined]).toEqual([["bob"], true]);
  // The deletion dropped (none in force): she takes what comes after.
  deletions.done(id);
  items = [event("one"), event("two")];
  await service.run("work", "mail");
  expect(woken).toEqual(["bob", "alice", "bob"]);
});

test("forgetting a bot waits for an inbox's settings being saved, instead of failing", async () => {
  const s = setup(async () => ({ items: [event("one")], cursor: "1" }), "latest");
  s.fail("post");
  await s.service.run("work", "mail");
  let release!: () => void;
  const saved = new Promise<void>((resolve) => { release = resolve; });
  const saving = s.service.edit("work", "mail", () => saved);
  const forgetting = s.service.forgetBot("work", "alice", ["mail"]);
  release();
  await saving;
  await forgetting;
  s.fail();
  await s.service.run("work", "mail");
  expect(s.delivered).toEqual(["bob"]);
});

test("shutdown fences the inboxes: a check started while it drains is refused, no bot is read without its lock, and no lock is taken after", async () => {
  const { BotReservations } = await import("../../src/app/bot-reservations");
  const reservations = new BotReservations(50);
  const lockOf = () => reservations.holderOf("telegram:12345")?.kind;
  /** Each read, with whether the inbox held its bot's lock as it began; the first is slow, ignoring the stop. */
  const reads: string[] = [];
  let first = true;
  const poll: Poller = async () => {
    reads.push(lockOf() ?? "no lock");
    if (first) { first = false; await Bun.sleep(150); }
    return { items: [] };
  };
  const bot = houseInboxSchema.parse({ name: "updates", title: "Updates", source: { kind: "telegram-bot", token: "12345:ABCDEFGHIJKLMNOPQRSTUVWXYZ_test" }, channel: "one", pets: [], intervalSeconds: 60 });
  const house: House = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [], channels: [], people: { owners: [] }, features: { inboxes: true }, inboxes: [bot] };
  const service = inboxesFor(new SqliteStore(":memory:"), { post: async () => {}, pet: () => {} }, poll, Date.now, undefined, new Uint8Array(), undefined,
    (_source, inbox, signal, waiting) => reservations.hold("telegram:12345", { kind: "inbox", words: () => `workspace ${inbox.house}'s inbox ${inbox.name}` }, signal, waiting));
  service.setHouses([house]);
  await Bun.sleep(5);
  expect(lockOf()).toBe("inbox");
  const slow = service.run("work", "updates"); // under way, slow
  await Bun.sleep(20);
  const stopping = service.stop();
  // A check asked for while the shutdown drains: refused, nothing read.
  await expect(service.run("work", "updates")).rejects.toThrow("Household is stopping");
  await slow;
  await stopping;
  expect(reads).toEqual(["inbox"]); // the one read, under the lock
  expect(lockOf()).toBeUndefined(); // let go once it settled
  // A reload still under way after stop takes no lock again, and nothing is checked.
  service.setHouses([house]);
  service.tick();
  await Bun.sleep(80);
  expect(lockOf()).toBeUndefined();
  expect(reads).toEqual(["inbox"]);
});

test("an inbox reads its bot only under the bot's lock, held for that very source: none without it", async () => {
  const { BotReservations } = await import("../../src/app/bot-reservations");
  const reservations = new BotReservations(50);
  const reads: string[] = [];
  const poll: Poller = async () => { reads.push("read"); return { items: [] }; };
  const bot = houseInboxSchema.parse({ name: "updates", title: "Updates", source: { kind: "telegram-bot", token: "12345:ABCDEFGHIJKLMNOPQRSTUVWXYZ_test" }, channel: "one", pets: [], intervalSeconds: 60 });
  const house: House = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [], channels: [], people: { owners: [] }, features: { inboxes: true }, inboxes: [bot] };
  // Another reader holds the bot: the inbox waits, and a check is refused, never read.
  const other = new AbortController();
  const release = await reservations.hold("telegram:12345", { kind: "channel", words: () => "workspace work's channel DM" }, other.signal);
  const service = inboxesFor(new SqliteStore(":memory:"), { post: async () => {}, pet: () => {} }, poll, Date.now, undefined, new Uint8Array(), undefined,
    (_source, inbox, signal, waiting) => reservations.hold("telegram:12345", { kind: "inbox", words: () => `workspace ${inbox.house}'s inbox ${inbox.name}` }, signal, waiting));
  service.setHouses([house]);
  await expect(service.run("work", "updates")).rejects.toThrow("waits for its bot");
  expect(reads).toEqual([]);
  release!();
  await Bun.sleep(5);
  await service.run("work", "updates");
  expect(reads).toEqual(["read"]);
  await service.stop();
});
