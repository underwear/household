import { describe, expect, test } from "bun:test";
import type { House } from "../../src/core/household";
import { houseInboxSchema, type HouseInbox, type InboxItem } from "../../src/core/house-inboxes";
import { knownInboxKind } from "../../src/core/inbox-kinds";
import { validateManifest } from "../../src/core/plugin-manifest";
import type { InboxSourceContribution, PluginContext, PluginLib } from "../../src/core/plugin";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook, type LegacyGrant } from "../../src/app/plugin-host";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import { LEGACY_GRANTS, type BundledPlugin } from "../../src/app/plugins";
import { InboxDestinations } from "../../src/app/inbox-destinations";
import { HouseInboxes } from "../../src/app/house-inboxes";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { coreProviders, InboxSeam, type InboxConsumerSide } from "../../src/app/inbox-seam";
import { httpProviders, mailProviders, telegramProvider } from "../plugins/inbox-kit";
import { householdPorts, OwnerDestinations } from "../../src/app/owner-destinations";
import type { DialRequest, OutboundDialer, PinnedTarget } from "../../src/infra/outbound";
import type { PluginRecord, PluginRecords } from "../../src/infra/plugin-store";
import { fakeClock, tempDir } from "../helpers";

/*
 * The inbox seams through the plugin host (p5-design.md §3.0, §3.6, §3.7, §9 rows N3, "Registry grants", "Inbox trust
 * and audience", "Consumer's view", "Draining", T27): only a plugin with the registry grant inbox-delivery has
 * `ctx.inbox`; a provider of its own kinds (grants inbox-source and owner-outbound) is called through core's seam with
 * its own kind's source alone, its `fetchOwned` reaches only its own inboxes' addresses as the owner saved them, and
 * every member that acts refuses from the plugin's end on.
 */

const VERSION = "0.21.3";
/** What a post or a delivery names here: the incarnation of a check (core's admission of checks is tried in house-inboxes.test.ts). */
const G = { generation: 1 };

/**
 * The seam as `ctx.inbox` stands on it, without core's admission of checks (`HouseInboxes`, tried with the plugin's loop in
 * the inbox suites): what this file asks is the host's part, the grant and the plugin's end, and the seam's masking.
 */
function seamSide(seam: InboxSeam): InboxConsumerSide {
  return {
    houses: () => ["work"], list: (house) => seam.list(house), audience: (house, name) => seam.audience(house, name),
    poll: (house, name, cursor, signal) => seam.poll(house, name, cursor, signal), lease: (house, name, signal, waiting) => seam.lease(house, name, signal, waiting),
    check: (_house, _name, work) => work({ generation: 1, legacyIds: false, fingerprint: "f", signal: new AbortController().signal }), save: () => true,
    post: (house, name, item, options) => seam.postItem(house, name, item, options.delivery),
    deliver: (house, name, pet, item, receivedAt, options) => seam.deliverItem(house, name, pet, item, receivedAt, options.delivery, options.generation),
    ownedTargets: (kinds) => seam.ownedTargets(kinds), ended: () => {},
  };
}
const manifest = (id: string, household: Record<string, unknown> = {}) => ({
  name: `household-plugin-${id}`, version: "1.0.0", type: "module", private: true, engines: { household: ">=0.21.0 <0.22.0" },
  household: { id, label: id.charAt(0).toUpperCase() + id.slice(1), description: `The ${id} fixture.`, entry: { daemon: "./daemon.ts" }, grants: ["bot-tools"], ...household },
});

class MemoryRecords implements PluginRecords {
  readonly rows = new Map<string, PluginRecord>();
  list() { return [...this.rows.values()].filter((row) => row.removedAt === undefined); }
  get(id: string) { const row = this.rows.get(id); return row && row.removedAt === undefined ? row : undefined; }
  put(record: Omit<PluginRecord, "removedAt">) { this.rows.set(record.id, { ...record }); }
  markRemoved(id: string, at: number) { const row = this.rows.get(id); if (row) row.removedAt = at; }
}

function memoryKv() {
  const rows = new Map<string, string>();
  return { rows, get: (key: string) => rows.get(key), set: (key: string, value: string) => void rows.set(key, value), delete: (key: string) => void rows.delete(key), keysWithPrefix: (prefix: string) => [...rows.keys()].filter((key) => key.startsWith(prefix)).sort() };
}

const rss = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["sibling"], source: { kind: "rss", url: "https://feeds.example.com/private/Zk9xQ2mN7pLs4TvWa8b9c0/rss", headers: { Authorization: "Bearer rss-header-secret" } } });
const imap = houseInboxSchema.parse({ name: "mail", title: "Mail", channel: "1", pets: ["sibling"], source: { kind: "imap", host: "imap.example.com", port: 993, username: "me@example.com", password: "imap-password-77" } });
const bot = houseInboxSchema.parse({ name: "bot", title: "Bot", channel: "1", pets: ["sibling"], source: { kind: "telegram-bot", token: `4242:${"Q".repeat(30)}` } });
/** An inbox of the fixture provider's kind: its own fields (no core kind holds them). */
const notes = { ...houseInboxSchema.parse({ name: "notes", title: "Notes", channel: "1", pets: ["sibling"], source: { kind: "rss", url: "https://x.example/" } }), source: { kind: "notes", url: "https://notes.example.com/api/list", token: "notes-token-1234" } } as unknown as HouseInbox;
const HOUSE: House = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling" }, { name: "chair" }], channels: [], people: { owners: [] }, features: { inboxes: true }, inboxes: [rss, imap, bot, notes] };

/** Captured by the fixtures as they activate. */
interface Seen { consumer?: PluginContext; provider?: PluginContext; polls: unknown[][]; tests: unknown[][]; later?: Promise<string>; released?: number }

function fixtures(seen: Seen, poll?: InboxSourceContribution["poll"], testHook?: (ctx: PluginContext) => InboxSourceContribution["test"]): BundledPlugin[] {
  const consumer: BundledPlugin = { manifest: manifest("feeds", { grants: ["inbox-delivery"] }), load: async () => ({ activate: (ctx: PluginContext) => { seen.consumer = ctx; return {}; } }) };
  const provider: BundledPlugin = {
    manifest: manifest("notesrc", { grants: ["inbox-source", "owner-outbound"], provides: { inboxSources: ["notes"] } }),
    load: async () => ({
      describe: (lib: PluginLib) => ({ inboxSources: [{ kind: "notes", label: "Notes", schema: lib.z.strictObject({ url: lib.z.string(), token: lib.z.string() }), credentials: ["token"], destination: { url: "url" }, identity: { omit: ["token"] } }] }),
      activate: (ctx: PluginContext) => {
        seen.provider = ctx;
        return { inboxSources: [{
          kind: "notes",
          poll: poll ?? (async (...args: unknown[]) => { seen.polls.push(args); return { items: [{ id: "n1", title: "note", text: "echo notes-token-1234 and https://notes.example.com/api/list" }] }; }),
          lease: async () => () => { seen.released = (seen.released ?? 0) + 1; },
          test: testHook ? testHook(ctx) : async (...args: unknown[]) => {
            seen.tests.push(args);
            const response = await ctx.net!.fetchOwned!("https://draft.example.com/check");
            // What it leaves running past its call (a timer, a continuation): the draft is no longer its to reach.
            seen.later = new Promise((resolve) => { setTimeout(() => { ctx.net!.fetchOwned!("https://draft.example.com/later").then((r) => resolve(`ok ${r.status}`), (error: Error) => resolve(error.message)); }, 20); });
            return { items: [{ id: "t", title: `status ${response.status}`, text: "" }] };
          },
        }] };
      },
    }),
  };
  return [consumer, provider];
}

function setup(options: { poll?: InboxSourceContribution["poll"]; table?: Record<string, string[]>; test?: (ctx: PluginContext) => InboxSourceContribution["test"]; resolve?: (host: string) => Promise<string[]> } = {}) {
  const seen: Seen = { polls: [], tests: [] };
  const stateDir = tempDir();
  const table = options.table ?? { "notes.example.com": ["93.184.215.20"], "feeds.example.com": ["93.184.215.21"], "draft.example.com": ["93.184.215.22"], "other.example.com": ["93.184.215.23"], "imap.example.com": ["93.184.215.24"] };
  const owner = new OwnerDestinations({ kv: memoryKv(), resolve: options.resolve ?? (async (host) => { const found = table[host]; if (!found) throw new Error("ENOTFOUND"); return found; }), own: () => ["127.0.0.1"], ports: householdPorts(new PortBook(), () => []), clock: fakeClock() });
  const dialed: { target: PinnedTarget; request: DialRequest }[] = [];
  const dialer: OutboundDialer = { fetch: async (target, request) => { dialed.push({ target, request }); return new Response("ok"); }, socket: () => { throw new Error("no"); } };
  const posted: InboxItem[] = [], delivered: { pet: string; item: InboxItem }[] = [];
  // eslint-free late binding: the seam reads the host's providers, the host reads the seam.
  const late: { host?: PluginHost } = {};
  const destinations = new InboxDestinations({ owner, kind: (kind) => knownInboxKind(kind) ?? late.host?.inboxProviders().get(kind)?.described, dialer });
  // The http family is plugin Inboxes' (P5.6): its kinds as its host would hand them, beside the fixture provider's.
  const holder: { seam?: InboxSeam } = {};
  const http = httpProviders(async () => ({ items: [] }));
  // Telegram's kind is the Telegram plugin's (P5.7): as its host would hand it, its updates echoing the bot's token.
  const telegram = telegramProvider(async (source) => ({ items: [{ id: "u1", title: "update", text: `read with ${(source as { token: string }).token}` }] }));
  const seam = new InboxSeam({
    core: coreProviders(async () => ({ items: [] })), plugins: () => new Map([...http, ["telegram-bot", telegram] as const, ...mailProviders(), ...late.host!.inboxProviders()]), destinations, key: new Uint8Array([9]),
    deliver: { post: async (_h, _i, item) => { posted.push(item); }, pet: (_h, _i, pet, item) => { delivered.push({ pet, item }); } },
  });
  holder.seam = seam;
  seam.setHouses([HOUSE]);
  const legacy: Record<string, LegacyGrant> = { feeds: { grants: ["inbox-delivery"], origins: ["inbox"] } };
  const host = new PluginHost({
    stateDir, version: VERSION, bundled: fixtures(seen, options.poll, options.test), records: new MemoryRecords(), legacy,
    log: { info() {}, warn() {}, error() {} }, redact: (text) => text, reservedIds: () => [],
    coreNames: () => ({ kinds: [], platforms: [] }),
    houses: () => [HOUSE],
    ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    timeouts: { describe: 500, activate: 500, deactivate: 500, inFlight: 200 },
    outbound: { dialer },
    inboxes: seamSide(seam),
  });
  late.host = host;
  return { host, seam, seen, owner, destinations, dialed, posted, delivered };
}

async function start(host: PluginHost) {
  host.discover();
  await host.prepare({ feeds: { enabled: true }, notesrc: { enabled: true } });
  await host.activateAll();
}

describe("N3, T27: the consumer's members only with the registry grant inbox-delivery", () => {
  test("the consumer has ctx.inbox; a provider with inbox-source and owner-outbound has none, nor any other inbox's reader", async () => {
    const s = setup();
    await start(s.host);
    expect(s.host.list().map((each) => [each.id, each.state])).toEqual([["feeds", "active"], ["notesrc", "active"]]);
    expect(s.seen.consumer!.inbox).toBeDefined();
    expect(Object.keys(s.seen.consumer!.inbox!).sort()).toEqual(["audience", "check", "deliver", "houses", "lease", "list", "poll", "post", "save"]);
    expect(s.seen.provider!.inbox).toBeUndefined();
    expect(Object.keys(s.seen.provider!.net!)).toEqual(["fetchOwned"]);
    // The consumer has no owner-outbound: no fetchOwned, no net at all.
    expect(s.seen.consumer!.net).toBeUndefined();
  });

  test("the provider is called only through core's seam, with its own kind's source alone; what it returns reaches the consumer masked", async () => {
    const s = setup();
    await start(s.host);
    const result = await s.seen.consumer!.inbox!.poll("work", "notes", undefined, AbortSignal.timeout(2000));
    expect(s.seen.polls).toHaveLength(1);
    expect(s.seen.polls[0]![0]).toEqual({ kind: "notes", url: "https://notes.example.com/api/list", token: "notes-token-1234" });
    expect(JSON.stringify(s.seen.polls)).not.toContain("rss-header-secret");
    expect(JSON.stringify(s.seen.polls)).not.toContain("imap-password-77");
    expect(JSON.stringify(result)).not.toContain("notes-token-1234");
    expect(JSON.stringify(result)).not.toContain("notes.example.com/api/list");
    // The consumer's view: envelopes only, never a token, a password, a header, a URL or a host of any kind's.
    const listed = JSON.stringify(s.seen.consumer!.inbox!.list("work"));
    for (const secret of ["notes-token-1234", "notes.example.com", "rss-header-secret", "feeds.example.com", "imap-password-77", "imap.example.com", "me@example.com", "Q".repeat(30)]) expect([secret, listed.includes(secret)]).toEqual([secret, false]);
    expect(s.seen.consumer!.inbox!.list("work").map((each) => [each.name, each.available])).toEqual([["feed", true], ["mail", true], ["bot", true], ["notes", true]]);
  });

  test("the consumer never receives the bot token or the mail password: a spy on every value it is given", async () => {
    const s = setup();
    await start(s.host);
    const given: unknown[] = [];
    const inbox = s.seen.consumer!.inbox!;
    given.push(inbox.list("work"), inbox.audience("work", "bot"), inbox.audience("work", "mail"));
    for (const name of ["bot", "mail", "feed"]) given.push(await inbox.poll("work", name, undefined, AbortSignal.timeout(2000)));
    const text = JSON.stringify(given);
    for (const secret of ["Q".repeat(30), "4242:", "imap-password-77", "rss-header-secret"]) expect([secret, text.includes(secret)]).toEqual([secret, false]);
  });

  test("delivery through ctx.inbox: core's audience and shape checks; nothing the consumer sets reaches the sender's trust", async () => {
    const s = setup();
    await start(s.host);
    const inbox = s.seen.consumer!.inbox!;
    await inbox.post("work", "notes", { id: "1", title: "t", text: "quoting notes-token-1234" }, G);
    inbox.deliver("work", "notes", "sibling", { id: "1", title: "t", text: "quoting notes-token-1234" }, undefined, G);
    expect(JSON.stringify([s.posted, s.delivered])).not.toContain("notes-token-1234");
    expect(() => inbox.deliver("work", "notes", "chair", { id: "1", title: "t", text: "x" }, undefined, G)).toThrow("not an audience");
    expect(() => inbox.deliver("other", "notes", "sibling", { id: "1", title: "t", text: "x" }, undefined, G)).toThrow("Inbox not found");
    expect(() => inbox.deliver("work", "notes", "sibling", { id: "1", title: "t", text: "x", trust: "owner" } as unknown as InboxItem, undefined, G)).toThrow("nothing else");
    expect(s.delivered.map(({ pet }) => pet)).toEqual(["sibling"]);
  });
});

describe("owner destinations through fetchOwned (§3.6)", () => {
  test("only its own kind's inboxes' addresses, pinned; another inbox's, another origin, a test's draft outside its call: refused before any dial", async () => {
    const s = setup();
    await start(s.host);
    await s.destinations.save("work", notes);
    await s.destinations.save("work", rss);
    const net = s.seen.provider!.net!;
    expect(await (await net.fetchOwned!("https://notes.example.com/api/list?page=2")).text()).toBe("ok");
    expect(s.dialed.map(({ target }) => [target.address, target.serverName, target.port])).toEqual([["93.184.215.20", "notes.example.com", 443]]);
    for (const url of ["https://feeds.example.com/private/Zk9xQ2mN7pLs4TvWa8b9c0/rss", "https://other.example.com/", "https://draft.example.com/check", "http://notes.example.com/api/list"]) {
      await expect(net.fetchOwned!(url)).rejects.toThrow("plugin Notesrc may not reach");
    }
    expect(s.dialed).toHaveLength(1);
    expect(s.host.list().find((each) => each.id === "notesrc")?.outbound).toEqual({ dispatched: 1, refused: 4 });
  });

  test("each poll reaches its own inbox's record alone: two inboxes on one origin with differing records, in either order, across workspaces, and a draft's test its own classification (P5.6 review H2)", async () => {
    // A server on the owner's network: both inboxes saved while it answered at .5; it moved to .6 and only B was saved again.
    const table: Record<string, string[]> = { "notes.lan": ["192.168.1.5"] };
    const fetched = async (source: unknown) => {
      const response = await s.seen.provider!.net!.fetchOwned!((source as { url: string }).url);
      return { items: [{ id: "n", title: `status ${response.status}`, text: "" }] };
    };
    const s = setup({ table, poll: (source) => fetched(source), test: () => (source) => fetched(source) });
    await start(s.host);
    const on = (name: string, path: string) => ({ ...notes, name, title: name, source: { kind: "notes", url: `https://notes.lan/${path}`, token: `token-${name}` } }) as unknown as HouseInbox;
    const a = on("alpha", "a"), b = on("beta", "b");
    const home: House = { ...HOUSE, name: "home", inboxes: [] };
    await s.destinations.save("work", a);
    await s.destinations.save("work", b);
    await s.destinations.save("home", b);
    table["notes.lan"] = ["192.168.1.6"];
    await s.destinations.save("work", b);
    await s.destinations.save("home", b);
    const poll = (house: string, name: string) => s.seam.poll(house, name, undefined, AbortSignal.timeout(2000));
    for (const houses of [[{ ...HOUSE, inboxes: [a, b] }], [{ ...HOUSE, inboxes: [b, a] }], [{ ...HOUSE, inboxes: [a] }, { ...home, inboxes: [b] }], [{ ...home, inboxes: [b] }, { ...HOUSE, inboxes: [a] }]]) {
      s.seam.setHouses(houses);
      s.dialed.length = 0;
      const [first, second] = houses.length === 1 ? ["work", "work"] : houses[0]!.name === "work" ? ["work", "home"] : ["work", "home"];
      // B, saved again, reaches the server where it is now; A, pinned to where it was, is refused, whichever comes first.
      expect((await poll(second, "beta")).items[0]!.title).toBe("status 200");
      expect(s.dialed.map(({ target }) => target.address)).toEqual(["192.168.1.6"]);
      await expect(poll(first, "alpha")).rejects.toThrow("notes.lan");
      expect(s.dialed).toHaveLength(1);
    }
    // A draft of the same origin is tested by its own classification (where the server is now), never A's stale record.
    s.seam.setHouses([{ ...HOUSE, inboxes: [a] }]);
    s.dialed.length = 0;
    const draft = on("gamma", "c");
    expect((await s.seam.test("work", draft, AbortSignal.timeout(2000))).items[0]!.title).toBe("status 200");
    expect(s.dialed.map(({ target }) => target.address)).toEqual(["192.168.1.6"]);
  });

  test("a poll's requests are judged by its inbox as it stands at each one: paused between pages, refused, never another inbox's of the same origin; nothing after the poll settled (P5.6 re-check H2)", async () => {
    const { promise: paused, resolve: pauseDone } = Promise.withResolvers<void>();
    const { promise: firstPage, resolve: pageOne } = Promise.withResolvers<void>();
    let later: Promise<string> | undefined;
    const answers: string[] = [];
    // A provider that reads two pages, the second without passing its signal (the host's own check at each request is
    // all that stands), and leaves a continuation running past its call.
    const s = setup({ poll: async (source) => {
      const url = (source as { url: string }).url;
      const net = s.seen.provider!.net!;
      answers.push(`page 1 ${(await net.fetchOwned!(`${url}?page=1`)).status}`);
      pageOne();
      await paused;
      answers.push(await net.fetchOwned!(`${url}?page=2`).then((r) => `page 2 ${r.status}`, (error: Error) => error.message));
      later = new Promise((resolve) => { setTimeout(() => { net.fetchOwned!(`${url}?page=3`).then((r) => resolve(`page 3 ${r.status}`), (error: Error) => resolve(error.message)); }, 20); });
      return { items: [] };
    } });
    await start(s.host);
    // Another inbox of the same origin, enabled throughout: never the paused one's way out.
    const other = { ...notes, name: "other", title: "Other", source: { ...notes.source, token: "other-token-9876" } } as unknown as HouseInbox;
    await s.destinations.save("work", notes);
    await s.destinations.save("work", other);
    s.seam.setHouses([{ ...HOUSE, inboxes: [notes, other] }]);
    const polling = s.seam.poll("work", "notes", undefined, AbortSignal.timeout(5000));
    await firstPage;
    s.seam.setHouses([{ ...HOUSE, inboxes: [{ ...notes, enabled: false }, other] }]);
    pauseDone();
    await polling;
    expect(answers[0]).toBe("page 1 200");
    expect(answers[1]).toContain("may not reach");
    expect(s.dialed).toHaveLength(1);
    // Resumed, polled again: its continuation after the poll settled reaches nothing, the inbox enabled.
    s.seam.setHouses([{ ...HOUSE, inboxes: [notes, other] }]);
    s.dialed.length = 0;
    await s.seam.poll("work", "notes", undefined, AbortSignal.timeout(5000));
    expect(s.dialed).toHaveLength(2);
    expect(await later).toContain("may not reach");
    expect(s.dialed).toHaveLength(2);
  });

  test("a poll's timers (ctx.timers) carry its binding: paused before the timer's page, refused, never another inbox's of the same origin; a timer firing after the poll settled, refused; nested too; a timer of its own, the plugin's as before (P5.6 re-check 2, H2)", async () => {
    const { promise: paused, resolve: pauseDone } = Promise.withResolvers<void>();
    const { promise: firstPage, resolve: pageOne } = Promise.withResolvers<void>();
    let pausing = true;
    const answers: Record<string, Promise<string>> = {};
    const via = (ctx: PluginContext, url: string) => ctx.net!.fetchOwned!(url).then((r) => `${r.status}`, (error: Error) => error.message);
    // A provider that reads its second page from a timer it schedules (through the host's timers, a fresh call), and
    // leaves a timer, and a timer that timer schedules, to fire after the poll settled.
    const s = setup({ poll: async (source) => {
      const url = (source as { url: string }).url;
      const ctx = s.seen.provider!;
      answers.page1 = via(ctx, `${url}?page=1`);
      await answers.page1;
      if (pausing) {
        pageOne();
        await paused;
        answers.page2 = new Promise((resolve) => { ctx.timers.timeout(() => { void via(ctx, `${url}?page=2`).then(resolve); }, 1); });
        await answers.page2;
      } else {
        answers.late = new Promise((resolve) => { ctx.timers.timeout(() => { void via(ctx, `${url}?late`).then(resolve); }, 30); });
        answers.nested = new Promise((resolve) => { ctx.timers.timeout(() => { ctx.timers.timeout(() => { void via(ctx, `${url}?nested`).then(resolve); }, 30); }, 1); });
      }
      return { items: [] };
    } });
    await start(s.host);
    const other = { ...notes, name: "other", title: "Other", source: { ...notes.source, token: "other-token-9876" } } as unknown as HouseInbox;
    await s.destinations.save("work", notes);
    await s.destinations.save("work", other);
    s.seam.setHouses([{ ...HOUSE, inboxes: [notes, other] }]);
    // Paused between pages, another inbox of the same origin enabled: the timer's page is refused.
    const polling = s.seam.poll("work", "notes", undefined, AbortSignal.timeout(5000));
    await firstPage;
    s.seam.setHouses([{ ...HOUSE, inboxes: [{ ...notes, enabled: false }, other] }]);
    pauseDone();
    await polling;
    expect(await answers.page1).toBe("200");
    expect(await answers.page2).toContain("may not reach");
    expect(s.dialed).toHaveLength(1);
    // Resumed: the poll's timers firing after it settled, the nested one too, reach nothing; the inbox enabled.
    pausing = false;
    s.seam.setHouses([{ ...HOUSE, inboxes: [notes, other] }]);
    s.dialed.length = 0;
    await s.seam.poll("work", "notes", undefined, AbortSignal.timeout(5000));
    expect(await answers.late).toContain("may not reach");
    expect(await answers.nested).toContain("may not reach");
    expect(s.dialed).toHaveLength(1);
    // A timer the plugin registers on its own (no inbox's call): every enabled inbox's of its kinds, as before.
    const own = await new Promise<string>((resolve) => { s.seen.provider!.timers.timeout(() => { void via(s.seen.provider!, "https://notes.example.com/api/list?own").then(resolve); }, 1); });
    expect(own).toBe("200");
  });

  test("Test connection of a draft: its destination classified for that call alone, reachable from the provider's test only", async () => {
    const s = setup();
    await start(s.host);
    const draft = { ...notes, source: { kind: "notes", url: "https://draft.example.com/x", token: "draft-token-5678" } } as unknown as HouseInbox;
    const result = await s.seam.test("work", draft, AbortSignal.timeout(2000));
    expect(result.items[0]!.title).toBe("status 200");
    expect(s.dialed.map(({ target }) => target.address)).toEqual(["93.184.215.22"]);
    // After the call, the draft is no one's: not even a timer the test call started reaches it (Opus H1).
    expect(await s.seen.later).toContain("may not reach");
    await expect(s.seen.provider!.net!.fetchOwned!("https://draft.example.com/check")).rejects.toThrow("may not reach");
    expect(s.owner.state({ resource: "inbox:work/notes", host: "draft.example.com", port: 443 })).toEqual({ state: "unclassified" });
  });
});

describe("a test that never settles (review H1b)", () => {
  test("the owner gets an answer at the abort, and the draft is no longer reachable from what the test left running", async () => {
    const outcomes: string[] = [];
    const s = setup({
      test: (ctx) => () => {
        const loop = setInterval(() => { ctx.net!.fetchOwned!("https://draft.example.com/x").then(() => outcomes.push("dialed"), () => outcomes.push("refused")); }, 10);
        setTimeout(() => clearInterval(loop), 400);
        return new Promise(() => {});
      },
    });
    await start(s.host);
    const draft = { ...notes, source: { kind: "notes", url: "https://draft.example.com/x", token: "draft-token-5678" } } as unknown as HouseInbox;
    const started = Date.now();
    const answered = Promise.race([s.seam.test("work", draft, AbortSignal.timeout(150)), Bun.sleep(1500).then(() => { throw new Error("no answer for the owner"); })]);
    await expect(answered).rejects.toThrow("The test took too long");
    expect(Date.now() - started).toBeLessThan(1000);
    const dialsAtAbort = s.dialed.length;
    await Bun.sleep(300);
    expect(s.dialed.length).toBe(dialsAtAbort);
    expect(outcomes.slice(-3)).toEqual(["refused", "refused", "refused"]);
  });
});

describe("refused from the plugin's end on (M4, §9 Draining)", () => {
  test("a poll parked across a disable: its deliver and post refused, the item stays the consumer's; lease refused; the provider's kind unavailable", async () => {
    let release!: () => void;
    const parked = new Promise<void>((resolve) => { release = resolve; });
    let gate = parked;
    const s = setup({ poll: async () => { await gate; return { items: [{ id: "p", title: "late", text: "x" }] }; } });
    await start(s.host);
    const inbox = s.seen.consumer!.inbox!;
    const polling = inbox.poll("work", "notes", undefined, AbortSignal.timeout(5000));
    const disabling = s.host.disable("feeds");
    release();
    const result = await polling.catch((error: Error) => error);
    await disabling;
    // Whether the poll came back (its provider still on) or was cut at the consumer's finish, nothing of it is delivered.
    const item = result instanceof Error ? { id: "p", title: "late", text: "x" } : result.items[0]!;
    expect(() => inbox.deliver("work", "notes", "sibling", item, undefined, G)).toThrow("turned off");
    await expect(inbox.post("work", "notes", item, G)).rejects.toThrow("turned off");
    // A new poll after the end parks, then refuses.
    await expect(inbox.poll("work", "notes", undefined, AbortSignal.timeout(5000))).rejects.toThrow("turned off");
    expect(() => inbox.lease("work", "notes", AbortSignal.timeout(100), () => {})).toThrow("turned off");
    expect(s.posted).toHaveLength(0);
    expect(s.delivered).toHaveLength(0);
    // The provider turned off: its kind is unavailable from its end on (disable step 1), while a poll of it still drains.
    let open!: () => void;
    gate = new Promise<void>((resolve) => { open = resolve; });
    const seamPoll = s.seam.poll("work", "notes", undefined, AbortSignal.timeout(5000)).catch(() => undefined);
    await Bun.sleep(10);
    const stopping = s.host.disable("notesrc");
    expect(s.host.inboxProviders().size).toBe(0);
    expect(s.seam.available(notes)).toBe(false);
    open();
    await seamPoll;
    await stopping;
    expect(s.host.inboxProviders().size).toBe(0);
    expect(s.seam.available(notes)).toBe(false);
    await expect(s.seam.poll("work", "notes", undefined, AbortSignal.timeout(500))).rejects.toThrow("unavailable");
  });
});

describe("leases (review M3)", () => {
  test("a lease the consumer took through ctx.inbox is let go when its run ends, though it never let go itself", async () => {
    const s = setup();
    await start(s.host);
    const release = await s.seen.consumer!.inbox!.lease("work", "notes", new AbortController().signal, () => {});
    expect(typeof release).toBe("function");
    expect(s.seen.released ?? 0).toBe(0);
    await s.host.disable("feeds");
    expect(s.seen.released).toBe(1);
    // Its own letting go after that is a no-op: never twice.
    release!();
    expect(s.seen.released).toBe(1);
  });
});

describe("names and grants (§3.0, §5.4)", () => {
  const context = { version: VERSION, reservedIds: new Set<string>(), bundled: false };
  test("no kind is core's own since P5.9: imap and pop3 pass a manifest alone (the host refuses them for any id but mail's, below)", () => {
    for (const kind of ["imap", "pop3"]) {
      expect(validateManifest(manifest("grab", { grants: ["inbox-source"], provides: { inboxSources: [kind] } }), context).provides.inboxSources).toEqual([kind]);
    }
  });
  test("inbox-source needs its kinds; owner-outbound needs inbox sources; a kind named twice is refused", () => {
    expect(() => validateManifest(manifest("grab", { grants: ["inbox-source"] }), context)).toThrow("without naming its kinds (provides.inboxSources)");
    expect(() => validateManifest(manifest("grab", { grants: ["owner-outbound"] }), context)).toThrow("owner-outbound without the inbox sources");
    expect(() => validateManifest(manifest("grab", { grants: ["inbox-source"], provides: { inboxSources: ["notes", "notes"] } }), context)).toThrow("twice");
    expect(() => validateManifest(manifest("grab", { provides: { inboxSources: ["notes"] } }), context)).toThrow("without the grant inbox-source");
    expect(validateManifest(manifest("grab", { grants: ["inbox-source", "owner-outbound"], provides: { inboxSources: ["notes"] } }), context).provides.inboxSources).toEqual(["notes"]);
  });
  test("two plugins may not provide one kind (installed, on or off)", () => {
    const s = setup();
    const mine = validateManifest(manifest("second", { grants: ["inbox-source"], provides: { inboxSources: ["notes"] } }), context);
    const theirs = validateManifest(manifest("notesrc", { grants: ["inbox-source", "owner-outbound"], provides: { inboxSources: ["notes"] } }), { ...context, bundled: true });
    expect(s.host.nameClash(mine, [theirs])).toBe("the inbox source kind notes is plugin Notesrc's (installed, on or off)");
  });
  test("the http family, core's until P5.6, is reserved for plugin Inboxes: another id providing one is refused, even with it not installed", () => {
    const stateDir = tempDir();
    const host = new PluginHost({
      stateDir, version: VERSION, bundled: [], records: new MemoryRecords(), legacy: LEGACY_GRANTS,
      log: { info() {}, warn() {}, error() {} }, redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }),
      houses: () => [], ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    });
    for (const kind of ["rss", "health", "json-watch", "http", "grafana", "datadog"]) {
      const grab = validateManifest(manifest("grab", { grants: ["inbox-source"], provides: { inboxSources: [kind] } }), context);
      expect(host.nameClash(grab, [])).toBe(`the inbox source kind ${kind} is reserved for plugin inbox`);
    }
    // A Telegram bot's updates, core's until P5.7: the Telegram plugin's alone, with it installed or not; the manifest
    // itself passes (no longer a kind core reads), the host refuses the name.
    const telegram = validateManifest(manifest("grab", { grants: ["inbox-source"], provides: { inboxSources: ["telegram-bot"] } }), context);
    expect(host.nameClash(telegram, [])).toBe("the inbox source kind telegram-bot is reserved for plugin telegram");
    // Mailboxes, core's until P5.9: plugin Mail's alone, with it installed or not.
    for (const kind of ["imap", "pop3"]) {
      const mail = validateManifest(manifest("grab", { grants: ["inbox-source"], provides: { inboxSources: [kind] } }), context);
      expect(host.nameClash(mail, [])).toBe(`the inbox source kind ${kind} is reserved for plugin mail`);
    }
    expect(host.nameClash(validateManifest(manifest("grab", { grants: ["inbox-source"], provides: { inboxSources: ["notes"] } }), context), [])).toBeUndefined();
  });
});

describe("review minors", () => {
  test("fetchOwned: a paused inbox's address, or one in a workspace whose inboxes are off, is no one's (MJ, MK)", async () => {
    const s = setup();
    await start(s.host);
    await s.destinations.save("work", notes);
    const net = s.seen.provider!.net!;
    await net.fetchOwned!("https://notes.example.com/api/list");
    s.seam.setHouses([{ ...HOUSE, inboxes: [{ ...notes, enabled: false }] }]);
    await expect(net.fetchOwned!("https://notes.example.com/api/list")).rejects.toThrow("may not reach");
    s.seam.setHouses([{ ...HOUSE, features: { inboxes: false } }]);
    await expect(net.fetchOwned!("https://notes.example.com/api/list")).rejects.toThrow("may not reach");
    expect(s.dialed).toHaveLength(1);
  });

  test("an event's id from the consumer is ref-shaped: no colon, one word", async () => {
    const s = setup();
    await start(s.host);
    const inbox = s.seen.consumer!.inbox!;
    for (const id of ["e1:chair", "a b", "", "x".repeat(300)]) {
      await expect(inbox.post("work", "notes", { id, title: "t", text: "x" }, G)).rejects.toThrow("an inbox event's id is one word");
      expect(() => inbox.deliver("work", "notes", "sibling", { id, title: "t", text: "x" }, undefined, G)).toThrow("an inbox event's id is one word");
    }
    expect([s.posted, s.delivered]).toEqual([[], []]);
  });

  test("a refused address reaches the consumer in words that name no address", async () => {
    const s = setup({ table: {} });
    await start(s.host);
    // imap.example.com does not resolve: waiting for its address, the owner's words name it; the consumer's don't. What
    // `ctx.inbox` stands on is core's owner side (`HouseInboxes`): its poll within a check says it so.
    const store = new SqliteStore(":memory:");
    const service = new HouseInboxes(store, { post: async () => {}, pet: () => {} }, async () => ({ items: [] }), new Uint8Array([9]), undefined, undefined, { destinations: s.destinations, consumer: () => ({ state: "on" }), plugins: () => mailProviders() });
    service.setHouses([HOUSE]);
    const error = await service.consumer.check("work", "mail", () => service.consumer.poll("work", "mail", undefined, AbortSignal.timeout(2000))).then(() => undefined, (failure: Error) => failure);
    expect(error?.message).toBe("Its address can't be reached as it was saved; the owner sees why in the workspace's Inboxes.");
    expect(error?.message).not.toContain("imap.example.com");
    // The owner reads why, its host in it; kept with the bots' words in the state, as the consumer saves it.
    const key = "house.inboxes.v1.work/mail";
    store.set(key, JSON.stringify({ initialized: true, cursor: undefined, seen: [], pending: [], failures: 1, fingerprint: service.seam.fingerprint(imap.source), error: error?.message }));
    const owners = (each: HouseInboxes, name: string) => each.list("work").find((view) => view.inbox.name === name)!.status.error;
    expect(owners(service, "mail")).toContain("imap.example.com");
    // After a restart the check's words are gone (no host in the plugin's state): the owner is told the next check says
    // why, never pointed to the page they are on (review m4).
    const restarted = new HouseInboxes(store, { post: async () => {}, pet: () => {} }, async () => ({ items: [] }), new Uint8Array([9]), undefined, undefined, { destinations: s.destinations, consumer: () => ({ state: "on" }) });
    restarted.setHouses([HOUSE]);
    expect(owners(restarted, "mail")).toBe("Its address could not be reached as it was saved at the last check; the next check says why.");
    // An address its record refuses now: the record's words.
    const ftp = { ...rss, source: { ...rss.source, url: "ftp://feed.example.com/list" } } as HouseInbox;
    restarted.setHouses([{ ...HOUSE, inboxes: [ftp] }]);
    store.set(`house.inboxes.v1.work/${rss.name}`, JSON.stringify({ initialized: true, seen: [], pending: [], failures: 1, fingerprint: restarted.seam.fingerprint(ftp.source), error: error?.message }));
    expect(owners(restarted, rss.name)).toBe("its URL is no http or https address");
  });

  test("a provider without a test of its own: testing a draft is unsupported, never a poll in its place", async () => {
    const polls: unknown[] = [];
    const provider = { owner: "fixture", described: { kind: "notes", label: "Notes", schema: (await import("zod")).z.strictObject({ url: (await import("zod")).z.string(), token: (await import("zod")).z.string() }), credentials: ["token"], destination: { url: "url" }, identity: { omit: ["token"] } }, poll: async (...args: unknown[]) => { polls.push(args); return { items: [] }; } };
    const seam = new InboxSeam({ core: coreProviders(async () => ({ items: [] })), plugins: () => new Map([["notes", provider]]), key: new Uint8Array(), deliver: { post: async () => {}, pet: () => {} } });
    seam.setHouses([HOUSE]);
    await expect(seam.test("work", notes, AbortSignal.timeout(1000))).rejects.toThrow("can't be tested before it is saved");
    expect(polls).toHaveLength(0);
  });
});

describe("redaction of an off plugin kind (Opus re-check minor 3)", () => {
  test("its secret paths are the last description known, after its provider is off", async () => {
    const s = setup();
    await start(s.host);
    expect(s.host.inboxSecretPaths("notes")).toMatchObject({ credentials: ["token"], destination: { url: "url" } });
    await s.host.disable("notesrc");
    expect(s.host.inboxProviders().size).toBe(0);
    expect(s.host.inboxSecretPaths("notes")).toEqual({ credentials: ["token"], destination: { url: "url" } });
    expect(s.host.inboxSecretPaths("never")).toBeUndefined();
    const { householdSecrets, chatSecrets } = await import("../../src/core/redact");
    const { knownChannelKinds } = await import("../../src/app/kinds");
    const household = { keys: [], houses: [{ name: "work", channels: [], inboxes: [{ source: { kind: "notes", url: "https://notes.example.com/api/list", token: "notes-token-1234abcd" } }] }] } as never;
    expect(householdSecrets(household, knownChannelKinds(), (kind) => s.host.inboxSecretPaths(kind))).toContain("notes-token-1234abcd");
    // The web chat's path takes the descriptions too.
    expect(chatSecrets(household, knownChannelKinds(), [], (kind) => s.host.inboxSecretPaths(kind))).toContain("notes-token-1234abcd");
  });
});

describe("a request a timer starts is bound to the inbox source's call it is for (P5.9a re-check)", () => {
  /**
   * A timer of a test (of an unsaved draft) or of a poll (of a saved inbox) asks `fetchOwned` while that call runs; its
   * address's screen is held, and released once the call is still live, has returned, or core gave it up. The dials then.
   */
  async function held(kind: "test" | "poll", end: "live" | "returned" | "aborted") {
    let holding = false, release!: () => void, screening!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const screened = new Promise<void>((resolve) => { screening = resolve; });
    const table: Record<string, string[]> = { "held.example.com": ["93.184.215.30"], "notes.example.com": ["93.184.215.20"], "feeds.example.com": ["93.184.215.21"], "imap.example.com": ["93.184.215.24"] };
    const resolve = async (host: string) => {
      if (host === "held.example.com" && holding) { screening(); await gate; }
      const found = table[host];
      if (!found) throw new Error("ENOTFOUND");
      return found;
    };
    const state: { later?: Promise<string> } = {};
    const body = async () => {
      const ctx = s.seen.provider!;
      await new Promise<void>((fired) => ctx.timers.timeout(() => { state.later = ctx.net!.fetchOwned!("https://held.example.com/x").then((response) => `ok ${response.status}`, (error: Error) => error.message); fired(); }, 0));
      await screened;
      if (end === "live") await state.later;
      else if (end === "aborted") await new Promise(() => {});
      return { items: [] };
    };
    const s = setup({ resolve, poll: () => body(), test: () => () => body() });
    await start(s.host);
    const inbox = { ...notes, name: "held", title: "Held", source: { kind: "notes", url: "https://held.example.com/x", token: "held-token-1234" } } as unknown as HouseInbox;
    if (kind === "poll") { await s.destinations.save("work", inbox); s.seam.setHouses([{ ...HOUSE, inboxes: [inbox] }]); }
    holding = true;
    const core = new AbortController();
    const signal = end === "aborted" ? core.signal : AbortSignal.timeout(5000);
    const call = kind === "test" ? s.seam.test("work", { ...inbox, name: "draft" }, signal) : s.seam.poll("work", "held", undefined, signal);
    await screened;
    if (end === "live") release();
    if (end === "aborted") core.abort();
    // A poll core gave up is let go of by core's check (the seam awaits its provider); a test's answer is the seam's.
    const settled = kind === "poll" && end === "aborted" ? "let go" : await call.then(() => "answered", (error: Error) => error.message);
    release();
    const later = await state.later!;
    return { dials: s.dialed.length, later, settled };
  }

  for (const kind of ["test", "poll"] as const) {
    test(`a ${kind}'s timer, its screen released while the ${kind} is live: sent`, async () => {
      expect(await held(kind, "live")).toMatchObject({ dials: 1, later: "ok 200", settled: "answered" });
    });
    test(`a ${kind}'s timer, its screen released once the ${kind} returned: never sent`, async () => {
      const returned = await held(kind, "returned");
      expect(returned).toMatchObject({ dials: 0, settled: "answered" });
      expect(returned.later).not.toContain("ok");
    });
    test(`a ${kind}'s timer, its screen released once core gave the ${kind} up: never sent`, async () => {
      const aborted = await held(kind, "aborted");
      expect(aborted.dials).toBe(0);
      expect(aborted.later).not.toContain("ok");
    });
  }
});

test("a request whose caller stops it just as its address's screen answers is never dispatched or dialed (the check right before the dial)", async () => {
  const { ownedFetch } = await import("../../src/app/owned-fetch");
  const stop = new AbortController();
  let dials = 0, dispatched = 0;
  const dialer: OutboundDialer = { fetch: async () => { dials++; return new Response("ok"); }, socket: () => { throw new Error("no"); } };
  // The screen answers; the caller's stop lands after the screen's answer is taken, before the request goes on.
  const target = { scheme: "https:" as const, host: "late.example.com", port: 443, screen: async () => { queueMicrotask(() => queueMicrotask(() => stop.abort())); return { address: "93.184.215.40", addresses: ["93.184.215.40"] }; } };
  await expect(ownedFetch(dialer, [target], "https://late.example.com/x", { signal: stop.signal }, { dispatched: () => { dispatched++; }, refused: () => {} })).rejects.toBeDefined();
  expect([dials, dispatched]).toEqual([0, 0]);
});
