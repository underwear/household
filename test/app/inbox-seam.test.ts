import { expect, test } from "bun:test";
import { countedReal, httpProviders, inboxesFor, mailProviders, telegramProvider } from "../plugins/inbox-kit";
import { z } from "zod";
import { HouseInboxes } from "../../src/app/house-inboxes";
import { InboxDestinations } from "../../src/app/inbox-destinations";
import { MARK } from "../../src/app/inbox-masking";
import { alertScope, coreProviders, InboxSeam, type SourceProvider } from "../../src/app/inbox-seam";
import { householdPorts, OwnerDestinations } from "../../src/app/owner-destinations";
import { PortBook } from "../../src/app/plugin-host";
import { houseInboxSchema, InboxPollError, type HouseInbox, type InboxItem } from "../../src/core/house-inboxes";
import type { House } from "../../src/core/household";
import { knownInboxKind } from "../../src/core/inbox-kinds";
import type { Poller } from "../../src/infra/inbox-pollers";
import type { OutboundDialer } from "../../src/infra/outbound";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { fakeClock, tempDir } from "../helpers";

/*
 * The inbox seams (p5-design.md §3.7, §9 rows "Inbox trust and audience", "Consumer's view", N3, against core-side
 * kinds and a fixture provider): the consumer reads envelopes only, a provider is called with its own kind's source
 * alone, every item is masked before the consumer sees it and again before it is delivered, and only the owner's
 * config at a live incarnation decides who gets an event.
 */

const KEY = new Uint8Array([1, 2, 3, 4]);
const TOKEN = "Zk9xQ2mN7pLs4TvWa8b9c0";
const rss = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["alice", "bob", "carol"], quiet: ["carol"], source: { kind: "rss", url: `https://feeds.example.com/private/${TOKEN}/rss?key=s3cret-v4lue`, headers: { Authorization: "Bearer hdr-secret-123" } } });
const imap = houseInboxSchema.parse({ name: "mail", title: "Mail", channel: "1", pets: ["alice"], source: { kind: "imap", host: "imap.example.com", port: 993, username: "me@example.com", password: "imap-password-9" } });
const bot = houseInboxSchema.parse({ name: "bot", title: "Bot", channel: "1", pets: ["alice"], source: { kind: "telegram-bot", token: `4242:${"T".repeat(30)}` } });
/** An inbox of a kind a plugin provides (no core kind): its own fields, as a plugin describes them. */
const notes = { ...houseInboxSchema.parse({ name: "notes", title: "Notes", channel: "1", pets: ["alice"], source: { kind: "rss", url: "https://x.example/" } }), source: { kind: "notes", server: "notes.example.com", token: "notes-token-55" } } as unknown as HouseInbox;
const work = (inboxes: HouseInbox[], features = { inboxes: true }): House => ({ name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "alice" }, { name: "bob" }, { name: "carol" }], channels: [], people: { owners: [] }, features, inboxes });
const other: House = { name: "other", network: { kind: "allowlist", allow: [] }, pets: [{ name: "cyd" }], channels: [], people: { owners: [] }, features: { inboxes: true }, inboxes: [{ ...rss, pets: ["cyd"], quiet: [] }] };

function seam(options: { poll?: Poller; plugins?: Map<string, SourceProvider>; live?: (id: string) => boolean; telegram?: boolean } = {}) {
  const posted: { inbox: HouseInbox; item: InboxItem }[] = [];
  const delivered: { inbox: HouseInbox; pet: string; item: InboxItem; at?: string }[] = [];
  const holder: { seam?: InboxSeam } = {};
  // The http family is plugin Inboxes' (P5.6): its kinds as the host hands them to the seam, read by the test's poller.
  const http = httpProviders(options.poll ?? (async () => ({ items: [] })));
  // Telegram's kind is the Telegram plugin's (P5.7): on unless the test turns it off.
  const telegram = options.telegram === false ? [] : [["telegram-bot", telegramProvider(options.poll)] as const];
  const instance = new InboxSeam({
    core: coreProviders(options.poll ?? (async () => ({ items: [] }))),
    plugins: () => new Map([...http, ...telegram, ...mailProviders(options.poll ?? (async () => ({ items: [] }))), ...(options.plugins ?? [])]),
    deliver: { post: async (_h, inbox, item) => { posted.push({ inbox, item }); }, pet: (_h, inbox, pet, item, at) => { delivered.push({ inbox, pet, item, ...(at ? { at } : {}) }); } },
    key: KEY,
    incarnations: { of: (house, pet) => `${house}/${pet}#1`, live: options.live ?? (() => true) },
  });
  holder.seam = instance;
  instance.setHouses([work([rss, imap, bot, notes]), other]);
  return { seam: instance, posted, delivered };
}

test("the consumer's view: envelopes only, no URL, host, user, header, password or token; core's fingerprint and availability", () => {
  const { seam: s } = seam();
  const listed = s.list("work");
  expect(listed.map((each) => [each.name, each.kind, each.available])).toEqual([["feed", "rss", true], ["mail", "imap", true], ["bot", "telegram-bot", true], ["notes", "notes", false]]);
  const text = JSON.stringify(listed);
  for (const secret of [TOKEN, "s3cret-v4lue", "hdr-secret-123", "feeds.example.com", "Authorization", "imap.example.com", "me@example.com", "imap-password-9", "T".repeat(30), "4242", "notes.example.com", "notes-token-55", "https:", "url", "headers", "password", "token"]) {
    expect([secret, text.includes(secret)]).toEqual([secret, false]);
  }
  expect(Object.keys(listed[0]!).sort()).toEqual(["available", "channel", "delivery", "enabled", "fingerprint", "initial", "intervalSeconds", "kind", "name", "pets", "quiet", "title"]);
  expect(listed[0]!.fingerprint).toBe(s.fingerprint(rss.source));
  // Another workspace's inboxes: its own list only.
  expect(s.list("other").map((each) => each.name)).toEqual(["feed"]);
  expect(s.list("nowhere")).toEqual([]);
  // Telegram's plugin off: its inbox unavailable, its fingerprint core's all the same (what is kept of it never resets).
  const off = seam({ telegram: false }).seam;
  expect(off.list("work").map((each) => [each.name, each.available])).toEqual([["feed", true], ["mail", true], ["bot", false], ["notes", false]]);
  expect(off.list("work")[2]!.fingerprint).toBe(listed[2]!.fingerprint);
  expect(off.unavailableWords(bot)).toBe("not checked: no plugin on now reads telegram-bot sources; its settings and events are kept");
  // Its plugin installed, off or not working: named, with what brings it back (Opus m3).
  for (const [failed, words] of [[false, "off (Settings → Plugins, or `house plugin enable telegram`)"], [true, "not working"]] as const) {
    const named = new InboxSeam({ core: coreProviders(async () => ({ items: [] })), deliver: { post: async () => {}, pet: () => {} }, key: KEY, needs: (kind) => (kind === "telegram-bot" ? { id: "telegram", label: "Telegram", ...(failed ? { failed: true } : {}) } : undefined) });
    expect(named.unavailableWords(bot)).toBe(`not checked: it needs plugin Telegram, which is ${words}; its settings and events are kept`);
  }
});

test("a provider is called with its own kind's source alone, parsed by its schema, and the inbox's scope, never the install key", async () => {
  const calls: unknown[][] = [];
  const provider: SourceProvider = {
    owner: "fixture",
    described: { kind: "notes", label: "Notes", schema: z.strictObject({ server: z.string(), token: z.string() }), credentials: ["token"], identity: { omit: ["token"] } },
    poll: async (...args) => { calls.push(args); return { items: [] }; },
  };
  const core: unknown[][] = [];
  const { seam: s } = seam({ plugins: new Map([["notes", provider]]), poll: async (...args) => { core.push(args); return { items: [] }; } });
  await s.poll("work", "notes", "cursor-1", AbortSignal.timeout(1000));
  expect(calls).toHaveLength(1);
  const [source, cursor, initial, , name, scope] = calls[0]!;
  expect(source).toEqual({ kind: "notes", server: "notes.example.com", token: "notes-token-55" });
  expect([cursor, initial, name]).toEqual(["cursor-1", "new", "Notes"]);
  expect(scope).toBe(alertScope(KEY, "work", "notes"));
  expect(String(scope)).not.toContain("1,2,3,4");
  // Nothing of any other inbox's, and core's pollers untouched.
  expect(JSON.stringify(calls)).not.toContain("feeds.example.com");
  expect(core).toHaveLength(0);
  // Its provider off: unavailable, never polled.
  const off = seam();
  expect(off.seam.available(notes)).toBe(false);
  await expect(off.seam.poll("work", "notes", undefined, AbortSignal.timeout(1000))).rejects.toThrow("unavailable");
});

test("every item a provider gives is masked before the consumer sees it: its URL's token, its headers' values, its password", async () => {
  const echo: Poller = async (source) => ({
    items: [{ id: "1", title: `got ${TOKEN}`, text: `url ${(source as { url?: string }).url ?? ""} auth Bearer hdr-secret-123 pw imap-password-9 me@example.com:imap-password-9`, url: `https://feeds.example.com/private/${TOKEN}/rss?key=s3cret-v4lue`, metadata: { echo: "hdr-secret-123", [TOKEN]: "key" } }],
    cursor: "c",
  });
  const { seam: s } = seam({ poll: echo });
  for (const name of ["feed", "mail"]) {
    const result = await s.poll("work", name, undefined, AbortSignal.timeout(1000));
    const text = JSON.stringify(result.items);
    for (const secret of [...(name === "feed" ? [TOKEN, "s3cret-v4lue", "hdr-secret-123"] : ["imap-password-9"])]) expect([name, secret, text.includes(secret)]).toEqual([name, secret, false]);
    expect(text).toContain(MARK);
    // Masked again at delivery: nothing changes.
    expect(result.items.map((item) => s.masks(s.config("work", name)).again.text(item.text))).toEqual(result.items.map((item) => item.text));
  }
});

test("delivery: only to the audience in the owner's config at a live incarnation; never a non-subscriber, a quiet bot, another workspace's, a recreated bot", async () => {
  let live = new Set(["work/alice#1", "work/bob#1", "work/carol#1"]);
  const { seam: s, delivered } = seam({ live: (id) => live.has(id) });
  const item: InboxItem = { id: "e1", title: "event", text: "body" };
  s.deliverItem("work", "feed", "alice", item, "2026-12-26T10:00:00.000Z");
  expect(delivered.map(({ pet, at }) => [pet, at])).toEqual([["alice", "2026-12-26T10:00:00.000Z"]]);
  expect(s.audience("work", "feed")).toEqual(["alice", "bob", "carol"]);
  for (const [house, inbox, pet, words] of [
    ["work", "feed", "dave", "not an audience"], // not subscribed
    ["work", "feed", "carol", "not an audience"], // quiet: history only, never woken
    ["work", "feed", "cyd", "not an audience"], // another workspace's bot
    ["other", "feed", "alice", "not an audience"], // the same inbox name in another workspace
    ["work", "mail", "bob", "not an audience"],
    ["work", "gone", "alice", "Inbox not found"],
  ] as const) expect(() => s.deliverItem(house, inbox, pet, item)).toThrow(words);
  // A bot deleted (its incarnation no longer live) and made again under its name: nothing, until the next config names it.
  live = new Set(["work/alice#1", "work/carol#1"]);
  expect(s.audience("work", "feed")).toEqual(["alice", "carol"]);
  expect(() => s.deliverItem("work", "feed", "bob", item)).toThrow("not an audience");
  expect(delivered).toHaveLength(1);
});

test("post and deliver: the workspace's switch (core's own reader), the inbox paused or gone, refuse; a consumer's item is checked and masked", async () => {
  const { seam: s, posted, delivered } = seam();
  await s.postItem("work", "feed", { id: "e1", title: "title", text: `quote ${TOKEN} and Bearer hdr-secret-123` });
  expect(posted).toHaveLength(1);
  expect(JSON.stringify(posted[0]!.item)).not.toContain("hdr-secret-123");
  expect(JSON.stringify(posted[0]!.item)).not.toContain(TOKEN);
  // Nothing beyond an item's own fields: no sender, trust, frame or relay of the consumer's.
  for (const extra of [{ trust: "owner" }, { from: { trust: "owner" } }, { relayed: false }, { frame: "none" }, { text: 1 }]) {
    await expect(s.postItem("work", "feed", { id: "e2", title: "t", text: "x", ...extra })).rejects.toThrow("nothing else");
    expect(() => s.deliverItem("work", "feed", "alice", { id: "e2", title: "t", text: "x", ...extra })).toThrow("nothing else");
  }
  const off = new InboxSeam({ core: coreProviders(async () => ({ items: [] })), deliver: { post: async () => { posted.push({} as never); }, pet: () => { delivered.push({} as never); } }, key: KEY });
  off.setHouses([work([rss], { inboxes: false }), { ...work([{ ...rss, enabled: false }]), name: "paused" }]);
  await expect(off.postItem("work", "feed", { id: "e3", title: "t", text: "x" })).rejects.toThrow("Inboxes are off");
  expect(() => off.deliverItem("work", "feed", "alice", { id: "e3", title: "t", text: "x" })).toThrow("Inboxes are off");
  await expect(off.poll("work", "feed", undefined, AbortSignal.timeout(1000))).rejects.toThrow("Inboxes are off");
  await expect(off.postItem("paused", "feed", { id: "e3", title: "t", text: "x" })).rejects.toThrow("paused");
  expect(posted).toHaveLength(1);
  expect(delivered).toHaveLength(0);
});

test("HouseInboxes reads through the seam: a destination refused stops the poll with the owner's words, and bots never get the address", async () => {
  const store = new SqliteStore(":memory:");
  const owner = new OwnerDestinations({ kv: store, resolve: async () => ["127.0.0.1"], own: () => ["127.0.0.1"], ports: householdPorts(new PortBook(new Set([7080])), () => []), clock: fakeClock() });
  let dials = 0;
  const dialer: OutboundDialer = { fetch: async () => { dials++; throw new Error("never dialed"); }, socket: () => { throw new Error("no"); } };
  const destinations = new InboxDestinations({ owner, kind: knownInboxKind, dialer });
  let polled = 0;
  const notices: InboxItem[] = [];
  const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["alice"], initial: "latest", source: { kind: "rss", url: "https://rebound.example.com/rss" } });
  const service = inboxesFor(store, { post: async (_h, _i, item) => { notices.push(item); }, pet: () => {} }, countedReal(() => { polled++; }), () => Date.now(), undefined, KEY, undefined, undefined, { destinations });
  service.setHouses([work([feed])]);
  for (let n = 0; n < 3; n++) {
    const view = await service.run("work", "feed");
    expect(view.status.error).toMatch(/^(rebound\.example\.com: )?unavailable: use 127\.0\.0\.1 or localhost for this computer$/);
  }
  // Classified at its first request (refused there, before any dial); after that never run at all.
  expect([polled, dials]).toEqual([1, 0]);
  // The problem notice the bots get (after three failures) names no address.
  expect(JSON.stringify(notices)).not.toContain("rebound.example.com");
  expect(notices.at(-1)?.text).toContain("can't be reached as it was saved");
  await service.stop();
});

test("a connection that fails is the source's own failure, said without the address; a rebinding at the request is the destination's", async () => {
  const { pollInbox } = await import("../../src/infra/inbox-pollers");
  const store = new SqliteStore(":memory:");
  const table: Record<string, string[]> = { "feeds.example.com": ["93.184.215.14"] };
  const owner = new OwnerDestinations({ kv: store, resolve: async (host) => table[host]!, own: () => ["127.0.0.1"], ports: householdPorts(new PortBook(), () => []), clock: fakeClock() });
  const dialer: OutboundDialer = { fetch: async () => { throw Object.assign(new Error("connect ECONNREFUSED feeds.example.com"), { code: "ECONNREFUSED" }); }, socket: () => { throw new Error("no"); } };
  const destinations = new InboxDestinations({ owner, kind: knownInboxKind, dialer });
  const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["alice"], source: { kind: "rss", url: "https://feeds.example.com/rss" } });
  await destinations.save("work", feed);
  const service = inboxesFor(store, { post: async () => {}, pet: () => {} }, pollInbox, () => Date.now(), undefined, KEY, undefined, undefined, { destinations });
  service.setHouses([work([feed])]);
  const failed = await service.run("work", "feed");
  expect(failed.status.error).toBe("Poll failed. Check connection, credentials and source format.");
  // The name, saved public, now answers this computer: refused at its request, with the owner's words.
  const rebound = new OwnerDestinations({ kv: store, resolve: async () => ["127.0.0.1"], own: () => ["127.0.0.1"], ports: householdPorts(new PortBook(), () => []), clock: fakeClock() });
  const again = inboxesFor(store, { post: async () => {}, pet: () => {} }, pollInbox, () => Date.now() + 10 ** 9, undefined, KEY, undefined, undefined, { destinations: new InboxDestinations({ owner: rebound, kind: knownInboxKind, dialer }) });
  again.setHouses([work([feed])]);
  const view = await again.run("work", "feed");
  expect(view.status.error).toBe("feeds.example.com now resolves to an address outside the internet: save the inbox again to check it");
  await service.stop();
  await again.stop();
});

test("an inbox whose kind's provider is off is never checked, and what it kept stays as it is until the provider is back (review M1)", async () => {
  const store = new SqliteStore(":memory:");
  const cursors: (string | undefined)[] = [];
  const provider: SourceProvider = {
    owner: "fixture",
    described: { kind: "notes", label: "Notes", schema: z.strictObject({ server: z.string(), token: z.string() }), credentials: ["token"], identity: { omit: ["token"] } },
    poll: async (_source, cursor) => { cursors.push(cursor); return { items: [], cursor: "kept-cursor" }; },
  };
  const providers = new Map<string, SourceProvider>([["notes", provider]]);
  let now = 1_000_000;
  const service = inboxesFor(store, { post: async () => {}, pet: () => {} }, async () => ({ items: [] }), () => now, undefined, KEY, undefined, undefined, { plugins: () => providers });
  service.setHouses([work([notes])]);
  await service.run("work", "notes");
  const kept = store.get("house.inboxes.v1.work/notes");
  expect(JSON.parse(kept!)).toMatchObject({ initialized: true, cursor: "kept-cursor" });
  // Off: not checked by the tick, refused by a manual check, its state read and left as kept.
  providers.clear();
  now += 10 ** 9;
  service.tick();
  await Bun.sleep(20);
  await expect(service.run("work", "notes")).rejects.toThrow("unavailable now");
  expect(service.list("work")[0]!.status.initialized).toBe(true);
  expect(store.get("house.inboxes.v1.work/notes")).toBe(kept);
  expect(cursors).toEqual([undefined]);
  // Back: it goes on from its cursor, not from a new baseline.
  providers.set("notes", provider);
  await service.run("work", "notes");
  expect(cursors).toEqual([undefined, "kept-cursor"]);
  await service.stop();
});

test("a name that fails to resolve for one check of a classified health check is a failed check: down, then back, with no dial (review GPT 3)", async () => {
  const { pollInbox } = await import("../../src/infra/inbox-pollers");
  const store = new SqliteStore(":memory:");
  let resolving = true, lookups = 0;
  const owner = new OwnerDestinations({ kv: store, resolve: async () => { lookups++; if (!resolving) throw new Error("queryA ETIMEOUT"); return ["93.184.215.14"]; }, own: () => ["127.0.0.1"], ports: householdPorts(new PortBook(), () => []), clock: fakeClock() });
  let dials = 0;
  const dialer: OutboundDialer = { fetch: async () => { dials++; return new Response(null, { status: 200 }); }, socket: () => { throw new Error("no"); } };
  const destinations = new InboxDestinations({ owner, kind: knownInboxKind, dialer });
  const monitor = houseInboxSchema.parse({ name: "site", title: "Site", channel: "1", pets: ["alice"], intervalSeconds: 60, source: { kind: "health", url: "https://status.example.com/health", failures: 1 } });
  await destinations.save("work", monitor);
  const posted: string[] = [];
  let now = 1_000_000;
  const service = inboxesFor(store, { post: async (_h, _i, item) => { posted.push(item.title); }, pet: () => {} }, pollInbox, () => now, undefined, KEY, undefined, undefined, { destinations });
  service.setHouses([work([monitor])]);
  lookups = 0;
  await service.run("work", "site");
  expect([posted, dials]).toEqual([[], 1]);
  // One lookup a check, at its request (within the check's own time and latency), none before it.
  expect(lookups).toBe(1);
  resolving = false;
  now += 60_000;
  const down = await service.run("work", "site");
  expect(down.status.error).toBeUndefined();
  expect(posted).toEqual(["Health check «Site» is down (no answer)"]);
  expect(dials).toBe(1);
  // Checked again at its own interval, not a retry backoff.
  expect(down.status.nextCheck).toBe(now + 60_000);
  resolving = true;
  now += 60_000;
  await service.run("work", "site");
  expect(posted).toEqual(["Health check «Site» is down (no answer)", "Health check «Site» is back"]);
  expect(dials).toBe(2);
  // Its name moved onto this computer: a refusal, not a site down: the owner's words, no event for the bots.
  const moved = new OwnerDestinations({ kv: store, resolve: async () => ["127.0.0.1"], own: () => ["127.0.0.1"], ports: householdPorts(new PortBook(), () => []), clock: fakeClock() });
  const watching = inboxesFor(store, { post: async (_h, _i, item) => { posted.push(item.title); }, pet: () => {} }, pollInbox, () => now + 60_000, undefined, KEY, undefined, undefined, { destinations: new InboxDestinations({ owner: moved, kind: knownInboxKind, dialer }) });
  watching.setHouses([work([monitor])]);
  expect((await watching.run("work", "site")).status.error).toBe("status.example.com now resolves to an address outside the internet: save the inbox again to check it");
  expect(posted).toHaveLength(2);
  await watching.stop();
  await service.stop();
});

test("a test's answer is masked as a poll's is (MH); a delivery's receivedAt must be a time (ML)", async () => {
  const echo: Poller = Object.assign(async () => ({ items: [] }), { test: async () => ({ items: [{ id: "t", title: `echo ${TOKEN} hdr-secret-123`, text: "Bearer hdr-secret-123" }] }) });
  const { seam: s, delivered } = seam({ poll: echo });
  const result = await s.test(undefined, rss, AbortSignal.timeout(1000));
  expect(JSON.stringify(result)).not.toContain(TOKEN);
  expect(JSON.stringify(result)).not.toContain("hdr-secret-123");
  for (const at of ["yesterday", "x".repeat(50), 5 as unknown as string]) expect(() => s.deliverItem("work", "feed", "alice", { id: "e", title: "t", text: "x" }, at)).toThrow("receivedAt is a time");
  expect(delivered).toHaveLength(0);
});

test("a health check's budget covers its first classification; a wait on a mailbox's lookup is cut by the poll's signal (GPT re-check minor 3)", async () => {
  const { pollInbox } = await import("../../src/infra/inbox-pollers");
  const store = new SqliteStore(":memory:");
  let dials = 0;
  const owner = new OwnerDestinations({ kv: store, resolve: async () => { await Bun.sleep(270); return ["93.184.215.14"]; }, own: () => ["127.0.0.1"], ports: householdPorts(new PortBook(), () => []), clock: fakeClock() });
  const dialer: OutboundDialer = { fetch: async () => { dials++; return new Response(null, { status: 200 }); }, socket: () => { throw new Error("no"); } };
  const destinations = new InboxDestinations({ owner, kind: knownInboxKind, dialer });
  const monitor = houseInboxSchema.parse({ name: "site", title: "Site", channel: "1", pets: ["alice"], source: { kind: "health", url: "https://slow.example.com/health", failures: 1, timeoutMs: 100 } });
  const posted: string[] = [];
  const service = inboxesFor(store, { post: async (_h, _i, item) => { posted.push(item.title); }, pet: () => {} }, pollInbox, () => Date.now(), undefined, KEY, undefined, undefined, { destinations });
  service.setHouses([work([monitor])]);
  const started = Date.now();
  await service.run("work", "site");
  // Its first lookup is inside its 100 ms: a check that took too long, with no dial.
  expect(Date.now() - started).toBeLessThan(250);
  expect(posted).toEqual(["Health check «Site» is down (no answer)"]);
  expect(dials).toBe(0);
  await service.stop();
  // A mailbox's (screened before its helper runs): the poll's abort cuts the wait.
  const hanging = new OwnerDestinations({ kv: new SqliteStore(":memory:"), resolve: () => new Promise(() => {}), own: () => ["127.0.0.1"], ports: householdPorts(new PortBook(), () => []), clock: fakeClock() });
  const seamed = new InboxSeam({ core: coreProviders(async () => ({ items: [] })), plugins: () => mailProviders(), destinations: new InboxDestinations({ owner: hanging, kind: knownInboxKind, dialer }), key: KEY, deliver: { post: async () => {}, pet: () => {} } });
  seamed.setHouses([work([imap])]);
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 50);
  const cut = Date.now();
  await expect(seamed.poll("work", "mail", undefined, abort.signal)).rejects.toThrow("Poll cancelled");
  expect(Date.now() - cut).toBeLessThan(500);
});

test("a plugin kind's poll failure is counted with its masks: a rejected poll, and a provider stopping while it polls (GPT re-check minor 4)", async () => {
  const store = new SqliteStore(":memory:");
  let gate: (() => void) | undefined;
  const provider: SourceProvider = {
    owner: "fixture",
    described: { kind: "notes", label: "Notes", schema: z.strictObject({ server: z.string(), token: z.string() }), credentials: ["token"], identity: { omit: ["token"] } },
    poll: async () => {
      if (gate) await new Promise<void>((resolve) => { gate = resolve; });
      throw new InboxPollError("the server said notes-token-55 is wrong");
    },
  };
  const providers = new Map<string, SourceProvider>([["notes", provider]]);
  let now = 1_000_000;
  const service = inboxesFor(store, { post: async () => {}, pet: () => {} }, async () => ({ items: [] }), () => now, undefined, KEY, undefined, undefined, { plugins: () => providers });
  service.setHouses([work([notes])]);
  const failed = await service.run("work", "notes");
  expect(failed.status.failures).toBe(1);
  expect(failed.status.error).toBe("the server said [redacted credential] is wrong");
  // Its provider stops while it polls: still counted, with the masks taken for the run.
  gate = () => {};
  now += 10 ** 9;
  const running = service.run("work", "notes");
  await Bun.sleep(10);
  providers.clear();
  gate!();
  await running;
  expect(JSON.parse(store.get("house.inboxes.v1.work/notes")!)).toMatchObject({ failures: 2, error: "the server said [redacted credential] is wrong" });
  await service.stop();
});

test("a mailbox's server is screened before its helper runs: a rebinding onto this computer or the LAN is refused, a failed lookup is a failed check, and the helper never runs (Opus re-check minors 1, 2)", async () => {
  const store = new SqliteStore(":memory:");
  let answer: string[] | undefined = ["93.184.215.24"];
  const owner = new OwnerDestinations({ kv: store, resolve: async () => { if (!answer) throw new Error("queryA ETIMEOUT"); return answer; }, own: () => ["127.0.0.1", "192.168.1.5"], ports: householdPorts(new PortBook(), () => []), clock: fakeClock() });
  const destinations = new InboxDestinations({ owner, kind: knownInboxKind, dialer: { fetch: async () => new Response("ok"), socket: () => { throw new Error("no"); } } });
  await destinations.save("work", imap);
  let helper = 0;
  let now = 1_000_000;
  const service = inboxesFor(store, { post: async () => {}, pet: () => {} }, async () => { helper++; return { items: [] }; }, () => now, undefined, KEY, undefined, undefined, { destinations });
  service.setHouses([work([imap])]);
  await service.run("work", "mail");
  expect(helper).toBe(1);
  for (const [rebound, words] of [[["127.0.0.1"], "imap.example.com now resolves to an address outside the internet"], [["192.168.1.20"], "imap.example.com now resolves to an address outside the internet"]] as const) {
    answer = [...rebound];
    now += 10 ** 9;
    expect((await service.run("work", "mail")).status.error).toContain(words);
  }
  answer = undefined;
  now += 10 ** 9;
  const failed = await service.run("work", "mail");
  expect(failed.status.error).toBe("The server's name could not be found just now; it is checked again at the next check.");
  expect(failed.status.failures).toBe(3);
  expect(helper).toBe(1);
  await service.stop();
});

test("with pending events, a source change is refused while its kind's provider is off, though its fingerprint can't be read (Opus re-check minor 3)", async () => {
  const store = new SqliteStore(":memory:");
  const provider: SourceProvider = {
    owner: "fixture",
    described: { kind: "notes", label: "Notes", schema: z.strictObject({ server: z.string(), token: z.string() }), credentials: ["token"], identity: { omit: ["token"] } },
    poll: async () => ({ items: [{ id: "n1", title: "note", text: "x" }] }),
  };
  const providers = new Map<string, SourceProvider>([["notes", provider]]);
  const service = inboxesFor(store, { post: async () => { throw new Error("channel down"); }, pet: () => {} }, async () => ({ items: [] }), () => 1_000_000, undefined, KEY, undefined, undefined, { plugins: () => providers });
  const latest = { ...notes, initial: "latest" as const };
  service.setHouses([work([latest])]);
  await service.run("work", "notes");
  expect(service.list("work")[0]!.status.pendingCount).toBe(1);
  providers.clear();
  const moved = { ...latest, source: { kind: "notes", server: "other.example.com", token: "notes-token-55" } } as unknown as HouseInbox;
  expect(() => service.assertChange("work", moved)).toThrow("Deliver pending events before changing the source");
  // The same source (its title edited): allowed.
  expect(() => service.assertChange("work", { ...latest, title: "Notes 2" })).not.toThrow();
  await service.stop();
});

test("a draft's test: a mailbox at one of Household's ports refused before its helper runs; a plugin's draft cut at the abort, its hook never run (re-check 2)", async () => {
  let helper = 0;
  const owner = new OwnerDestinations({ kv: new SqliteStore(":memory:"), resolve: async () => { await Bun.sleep(200); return ["93.184.215.24"]; }, own: () => ["127.0.0.1"], ports: householdPorts(new PortBook(new Set([7080])), () => []), clock: fakeClock() });
  const destinations = new InboxDestinations({ owner, kind: (kind) => knownInboxKind(kind) ?? (kind === "notes" ? hosted.described : undefined), dialer: { fetch: async () => new Response("ok"), socket: () => { throw new Error("no"); } } });
  let hooks = 0;
  const hosted: SourceProvider = {
    owner: "fixture",
    described: { kind: "notes", label: "Notes", schema: z.strictObject({ host: z.string(), port: z.number(), token: z.string() }), credentials: ["token"], destination: { host: "host", port: "port" }, identity: { omit: ["token"] } },
    poll: async () => ({ items: [] }),
    test: async () => { hooks++; return { items: [] }; },
  };
  // Mailboxes are plugin Mail's (P5.9): its provider stands for its helper.
  const mail = mailProviders(Object.assign(async () => { helper++; return { items: [] }; }, { test: async () => { helper++; return { items: [] }; } }));
  const s = new InboxSeam({ core: coreProviders(async () => ({ items: [] })), plugins: () => new Map([...mail, ["notes", hosted]]), destinations, key: KEY, deliver: { post: async () => {}, pet: () => {} } });
  s.setHouses([work([])]);
  const bridge = houseInboxSchema.parse({ name: "bridge", title: "Bridge", channel: "1", pets: [], source: { kind: "imap", host: "127.0.0.1", port: 7080, username: "me", password: "pw" } });
  await expect(s.test("work", bridge, AbortSignal.timeout(2000))).rejects.toThrow("port 7080 on this computer is Household's own");
  expect(helper).toBe(0);
  const draft = { ...bridge, name: "n", source: { kind: "notes", host: "notes.example.com", port: 993, token: "t" } } as unknown as HouseInbox;
  const started = Date.now();
  await expect(s.test("work", draft, AbortSignal.timeout(25))).rejects.toThrow("The test took too long");
  expect(Date.now() - started).toBeLessThan(150);
  await Bun.sleep(300);
  expect(hooks).toBe(0);
});

/** As a completed reload applies `inboxes` (what it could see of generations taken before its read). */
const reloaded = (service: HouseInboxes, inboxes: HouseInbox[], read = service.readPoint()) => void service.applied([work(inboxes)], [work(inboxes)], read);

test("once an inbox's removal is written, its old running config checks nothing more and keeps nothing; made again, it starts clean (GPT re-check 5, round 7)", async () => {
  const store = new SqliteStore(":memory:");
  let polls = 0;
  const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["alice"], source: { kind: "rss", url: "https://feeds.example.com/rss" } });
  const service = inboxesFor(store, { post: async () => {}, pet: () => {} }, async () => { polls++; throw new InboxPollError("Source returned HTTP 503"); }, () => 1_000_000, undefined, KEY);
  reloaded(service, [feed]);
  await service.run("work", "feed");
  expect(JSON.parse(store.get("house.inboxes.v1.work/feed")!)).toMatchObject({ failures: 1 });
  // Removed (as the route does, under the config's lock): its incarnation and state gone at once, its reload pending.
  await service.edit("work", "feed", async () => service.removed("work", "feed"));
  expect([store.inboxGeneration("work", "feed"), store.get("house.inboxes.v1.work/feed")]).toEqual([undefined, undefined]);
  // The running config still has it: a tick checks it no more, and a manual check is refused.
  service.tick();
  await Bun.sleep(20);
  expect(polls).toBe(1);
  await expect(service.run("work", "feed")).rejects.toThrow("This inbox was just removed or made again");
  expect(store.get("house.inboxes.v1.work/feed")).toBeUndefined();
  // Made again under its id, then applied: it starts clean, checked at once.
  service.created("work", "feed");
  reloaded(service, [feed]);
  const status = service.list("work")[0]!.status;
  expect([status.failures, status.error, status.nextCheck, status.initialized]).toEqual([0, undefined, 0, false]);
  await service.stop();
});

test("a check under way when its inbox is retired, or made again, saves nothing after (GPT re-check 6, round 7)", async () => {
  for (const how of ["retired", "made again"] as const) {
    const store = new SqliteStore(":memory:");
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["alice"], source: { kind: "rss", url: "https://feeds.example.com/rss" } });
    const service = inboxesFor(store, { post: async () => {}, pet: () => {} }, async () => { await gate; throw new InboxPollError("Source returned HTTP 503"); }, () => 1_000_000, undefined, KEY);
    reloaded(service, [feed]);
    const running = service.run("work", "feed").catch(() => undefined);
    await Bun.sleep(10);
    // Its generation ends while it runs, without the abort a route's edit gives it (a reload's retirement races it).
    if (how === "retired") store.retireInbox("work", "feed", Number.MAX_SAFE_INTEGER);
    else store.newInboxGeneration("work", "feed");
    open();
    await running;
    expect(store.get("house.inboxes.v1.work/feed")).toBeUndefined();
    await service.stop();
  }
});

test("an inbox made through Household starts clean whatever was kept under its id: a hand deletion no reload applied yet (round 7)", async () => {
  const store = new SqliteStore(":memory:");
  const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["alice"], source: { kind: "rss", url: "https://feeds.example.com/rss" } });
  const service = inboxesFor(store, { post: async () => {}, pet: () => {} }, async () => { throw new InboxPollError("Source returned HTTP 503"); }, () => 1_000_000, undefined, KEY);
  reloaded(service, [feed]);
  await service.run("work", "feed");
  const before = store.inboxGeneration("work", "feed")!;
  // Deleted by hand (no reload yet), then made through Household: a new generation, nothing of the old state.
  service.created("work", "feed");
  expect(store.inboxGeneration("work", "feed")).toBeGreaterThan(before);
  expect(store.get("house.inboxes.v1.work/feed")).toBeUndefined();
  const status = service.list("work")[0]!.status;
  expect([status.failures, status.nextCheck]).toEqual([0, 0]);
  await service.stop();
});

test("the first reload after a restart retires what the config no longer has, from what is stored alone; never a generation handed out after its read (round 7)", async () => {
  const path = `${tempDir()}/household.sqlite`;
  const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["alice"], source: { kind: "rss", url: "https://feeds.example.com/rss" } });
  const other = { ...feed, name: "other", title: "Other" };
  const failing = async () => { throw new InboxPollError("Source returned HTTP 503"); };
  const first = new SqliteStore(path);
  const owner = new OwnerDestinations({ kv: first, resolve: async () => ["93.184.215.14"], own: () => [], ports: householdPorts(new PortBook(), () => []), clock: fakeClock() });
  const destinations = new InboxDestinations({ owner, kind: knownInboxKind, dialer: {} as OutboundDialer });
  const before = inboxesFor(first, { post: async () => {}, pet: () => {} }, failing, () => 1_000_000, undefined, KEY, undefined, undefined, { destinations });
  reloaded(before, [feed, other]);
  await before.run("work", "feed");
  await destinations.save("work", feed);
  // And a record for an inbox no incarnation stands for (removed by hand before they were kept).
  await destinations.save("work", { ...feed, name: "gone" });
  expect(first.inboxGeneration("work", "gone")).toBeUndefined();
  expect(JSON.parse(first.get("house.inboxes.v1.work/feed")!)).toMatchObject({ failures: 1 });
  // Deleted by hand; Household stops before any reload applies it.
  await before.stop();
  first.close();
  const second = new SqliteStore(path);
  const ownerAgain = new OwnerDestinations({ kv: second, resolve: async () => ["93.184.215.14"], own: () => [], ports: householdPorts(new PortBook(), () => []), clock: fakeClock() });
  const after = inboxesFor(second, { post: async () => {}, pet: () => {} }, failing, () => 1_000_000, undefined, KEY, undefined, undefined, { destinations: new InboxDestinations({ owner: ownerAgain, kind: knownInboxKind, dialer: {} as OutboundDialer }) });
  // Its first reload marks, reads the config without it; "other" is made again through Household before it applies.
  const read = after.readPoint();
  const mark = read.mark;
  after.created("work", "other");
  reloaded(after, [], read);
  expect([second.inboxGeneration("work", "feed"), second.get("house.inboxes.v1.work/feed"), second.get("destinations.v1.inbox:work/feed")]).toEqual([undefined, undefined, undefined]);
  expect(second.get("destinations.v1.inbox:work/gone")).toBeUndefined();
  expect(second.inboxGeneration("work", "other")).toBeGreaterThan(mark);
  // Made again later, it starts clean.
  after.created("work", "feed");
  reloaded(after, [feed, other]);
  const status = after.list("work").find((view) => view.inbox.name === "feed")!.status;
  expect([status.failures, status.error, status.nextCheck]).toEqual([0, undefined, 0]);
  await after.stop();
  second.close();
});

test("removed through Household, an old check fails, the reload fails, Household restarts and applies the config without it, then it is made again: nothing inherited (GPT round 7)", async () => {
  const path = `${tempDir()}/household.sqlite`;
  const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["alice"], source: { kind: "rss", url: "https://feeds.example.com/rss" } });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const poll = async () => { if (++calls > 1) await gate; throw new InboxPollError("Source returned HTTP 503"); };
  const first = new SqliteStore(path);
  const before = inboxesFor(first, { post: async () => {}, pet: () => {} }, poll, () => 1_000_000, undefined, KEY);
  reloaded(before, [feed]);
  await before.run("work", "feed");
  // An old check under way as the removal is written: it ends after (its generation retired meanwhile).
  const old = before.run("work", "feed").catch(() => undefined);
  await Bun.sleep(10);
  before.removed("work", "feed");
  release();
  await old;
  before.tick();
  await Bun.sleep(20);
  // Its reload fails (nothing applied); Household restarts on the same database and applies the config without it.
  await before.stop();
  first.close();
  const second = new SqliteStore(path);
  const after = inboxesFor(second, { post: async () => {}, pet: () => {} }, poll, () => 1_000_000, undefined, KEY);
  reloaded(after, []);
  after.created("work", "feed");
  reloaded(after, [feed]);
  const status = after.list("work")[0]!.status;
  expect([status.failures, status.error, status.nextCheck, status.problemSince]).toEqual([0, undefined, 0, undefined]);
  await after.stop();
  second.close();
});

test("the old running inbox, bound to the generation its read could see, checks nothing once its id is made again, whether its entry came before or by a read from before the removal (GPT round 8)", async () => {
  for (const variant of ["running entry", "stale read applied after"] as const) {
    const store = new SqliteStore(":memory:");
    let polls = 0;
    const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["alice"], intervalSeconds: 60, source: { kind: "rss", url: "https://feeds.example.com/rss" } });
    const service = inboxesFor(store, { post: async () => {}, pet: () => {} }, async () => { polls++; throw new InboxPollError("Source returned HTTP 503"); }, () => 1_000_000, undefined, KEY);
    reloaded(service, [feed]);
    // A reload reads the config before the removal (its read point taken), and applies after the inbox was made again.
    const stale = service.readPoint();
    service.removed("work", "feed");
    service.created("work", "feed");
    if (variant === "stale read applied after") reloaded(service, [feed], stale);
    service.tick();
    await Bun.sleep(20);
    expect([variant, polls]).toEqual([variant, 0]);
    await expect(service.run("work", "feed")).rejects.toThrow("This inbox was just removed or made again");
    expect(store.get("house.inboxes.v1.work/feed")).toBeUndefined();
    // Its own reload binds the new one: checked, its failure its own.
    reloaded(service, [{ ...feed, title: "Feed again" }]);
    await service.run("work", "feed");
    expect([polls, JSON.parse(store.get("house.inboxes.v1.work/feed")!).failures]).toEqual([1, 1]);
    await service.stop();
  }
});

test("a cleanup keeps what the config as written now has, read under its lock: a record with no incarnation for an inbox put back by hand (GPT round 8)", async () => {
  const store = new SqliteStore(":memory:");
  const owner = new OwnerDestinations({ kv: store, resolve: async () => ["93.184.215.14"], own: () => [], ports: householdPorts(new PortBook(), () => []), clock: fakeClock() });
  const destinations = new InboxDestinations({ owner, kind: knownInboxKind, dialer: {} as OutboundDialer });
  const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["alice"], source: { kind: "rss", url: "https://feeds.example.com/rss" } });
  let written: House[] = [work([feed])];
  const service = inboxesFor(store, { post: async () => {}, pet: () => {} }, async () => ({ items: [] }), () => 1_000_000, undefined, KEY, undefined, undefined, { destinations, current: async (work) => work(written) });
  await destinations.save("work", feed);
  expect(store.inboxGeneration("work", "feed")).toBeUndefined();
  // A reload read the config without it; as it applies, the config as written has it (put back by hand): kept.
  await service.applied([work([])], [work([])], service.readPoint());
  expect(store.get("destinations.v1.inbox:work/feed")).toBeDefined();
  // Not there now either: it goes.
  written = [work([])];
  await service.applied([work([])], [work([])], service.readPoint());
  expect(store.get("destinations.v1.inbox:work/feed")).toBeUndefined();
  await service.stop();
});

test("an inbox that goes on through the upgrade keeps the event ids it had, so an item it saw is never posted again even once gone from its recent list; one made since has its generation's (GPT round 10)", async () => {
  const { createHash } = await import("node:crypto");
  const { inboxFingerprint } = await import("../../src/app/house-inboxes");
  const { MigrationRegistry } = await import("../../src/infra/migration-registry");
  const { coreMigrations } = await import("../../src/infra/sqlite-schema");
  const path = `${tempDir()}/household.sqlite`;
  const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["alice"], initial: "latest", source: { kind: "rss", url: "https://feeds.example.com/rss" } });
  const fingerprint = inboxFingerprint(knownInboxKind("rss")!, feed.source);
  const legacy = (id: string) => createHash("sha256").update(JSON.stringify([fingerprint, id])).digest("hex");
  // Its state as an older Household kept it (its ids the fingerprint and the source's id), before the inbox owner's steps.
  const older = new SqliteStore(path, new MigrationRegistry([coreMigrations()]));
  older.set("house.inboxes.v1.work/feed", JSON.stringify({ fingerprint, initialized: true, seen: [legacy("1")], pending: [], recent: [], nextCheck: 0, failures: 0 }));
  older.close();
  const store = new SqliteStore(path);
  const generation = store.inboxGeneration("work", "feed")!;
  expect(store.inboxLegacyIds(generation)).toBe(true);
  const posted: string[] = [];
  let items = [{ id: "1", title: "seen before", text: "x" }, { id: "2", title: "new", text: "y" }];
  const service = inboxesFor(store, { post: async (_h, _i, item) => { posted.push(`${item.title}:${item.id}`); }, pet: () => {} }, async () => ({ items, cursor: "c" }), () => 1_000_000, undefined, KEY);
  reloaded(service, [feed]);
  await service.run("work", "feed");
  // The new item has the id it would always have had: the one its channel post and history know it by.
  expect(posted).toEqual([`new:${legacy("2")}`]);
  // Even gone from the state's seen list, the item seen before is the same id its post was made by: never a new one.
  expect(JSON.parse(store.get("house.inboxes.v1.work/feed")!).seen).toContain(legacy("2"));
  // Made again through Household: its generation's ids, never the removed one's.
  service.created("work", "feed");
  reloaded(service, [feed]);
  items = [{ id: "2", title: "new", text: "y" }];
  await service.run("work", "feed");
  const fresh = store.inboxGeneration("work", "feed")!;
  expect(store.inboxLegacyIds(fresh)).toBe(false);
  expect(posted.at(-1)).toBe(`new:${createHash("sha256").update(JSON.stringify([fresh, fingerprint, "2"])).digest("hex")}`);
  store.close();
  await service.stop();
});

test("inboxes whose records could not be upgraded are unavailable, with words: nothing checked, polled, saved or retired (round 10)", async () => {
  const { MigrationRegistry } = await import("../../src/infra/migration-registry");
  const { coreMigrations } = await import("../../src/infra/sqlite-schema");
  const { INBOX_HOST_OWNER } = await import("../../src/infra/inbox-host-store");
  const store = new SqliteStore(":memory:", new MigrationRegistry([coreMigrations(), { owner: INBOX_HOST_OWNER, migrations: [() => { throw new Error("disk full"); }] }]));
  let polls = 0;
  const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["alice"], source: { kind: "rss", url: "https://feeds.example.com/rss" } });
  const service = inboxesFor(store, { post: async () => {}, pet: () => {} }, async () => { polls++; return { items: [] }; }, () => 1_000_000, undefined, KEY);
  await service.applied([work([feed])], [work([feed])], service.readPoint());
  service.tick();
  await Bun.sleep(20);
  expect(polls).toBe(0);
  await expect(service.run("work", "feed")).rejects.toThrow("Inboxes are unavailable");
  await expect(service.edit("work", "feed", async () => {})).rejects.toThrow("Inboxes are unavailable");
  expect(service.list("work")[0]!.status.error).toContain("Inboxes are unavailable");
  await service.stop();
});
