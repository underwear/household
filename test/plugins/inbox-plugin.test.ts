import { describe, expect, test } from "bun:test";
import type { House } from "../../src/core/household";
import { houseInboxSchema, type HouseInbox, type InboxItem } from "../../src/core/house-inboxes";
import { HouseholdError } from "../../src/core/errors";
import type { SourceProvider } from "../../src/app/inbox-seam";
import type { Poller } from "../../src/infra/inbox-pollers";
import { inboxHostKit } from "./inbox-host-kit";

/*
 * The inboxes plugin in a plugin host over core's owner side (P5.6, p5-design.md §4.3, §6.1, §9): what it does on,
 * turned off and on again (nothing checked, said in words, nothing retired, nothing lost or sent twice), its journal's
 * reads (a bot's own, in its own workspace, never a predecessor's), the generation on everything it writes and hands
 * core, and the owner's edit and removal racing a check of it.
 */

/** An inbox of a kind core still reads (a mailbox), its reads the test's own (`source`): the plugin's part is the consumer's. */
const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["alice"], intervalSeconds: 60, initial: "latest", source: { kind: "imap", host: "imap.example.com", port: 993, username: "me", password: "mail-password-1" } });
const house = (more: Partial<House> = {}): House => ({ name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "alice" }, { name: "bob" }], channels: [], people: { owners: [] }, features: { inboxes: true }, inboxes: [feed], ...more });
const item = (id: string): InboxItem => ({ id, title: `Event ${id}`, text: "External content" });

/** A source that gives `items()` each time it is read. */
const source = (items: () => InboxItem[]): Poller => async () => ({ items: items(), cursor: "c" });

describe("on", () => {
  test("the loop checks, posts and delivers through core, for the inbox's incarnation; the journal and the status route say what came", async () => {
    let items = [item("one")];
    const kit = inboxHostKit({ houses: [house()], poll: source(() => items) });
    await kit.start();
    expect(kit.host.list().map((each) => [each.id, each.state])).toEqual([["inbox", "active"]]);
    expect(kit.held.has("inbox")).toBe(false);
    await kit.tick();
    expect(kit.posted.map((each) => each.item.title)).toEqual(["Event one"]);
    const generation = kit.store.inboxGeneration("work", "feed");
    expect(kit.delivered.map((each) => [each.pet, each.generation])).toEqual([["alice", generation]]);
    // Its tools: gated by the workspace switch household.yaml has always had (a bot's only), for bots alone.
    const provider = kit.host.toolProviders().find((each) => each.id === "plugin:inbox")!;
    expect(provider.feature as string | undefined).toBe("inboxes");
    expect(JSON.parse(await kit.call("inbox_history", "alice")).events.map((event: { title: string }) => event.title)).toEqual(["Event one"]);
    expect(JSON.parse(await kit.call("inbox_history", "bob")).events).toEqual([]);
    expect(JSON.parse(await kit.call("inbox_list", "alice")).subscriptions).toEqual([{ inbox: "feed", title: "Feed", source: "imap", enabled: true, delivery: "announce", quiet: false }]);
    const status = await kit.api("GET", "/api/plugins/inbox/houses/work/status");
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ inboxes: [{ name: "feed", pendingCount: 0, initialized: true, failures: 0, running: false, available: true }] });
    expect((await kit.api("GET", "/api/plugins/inbox/houses/elsewhere/status")).status).toBe(404);
    // The owner's "Check now" (core's path and answer) runs the plugin's check.
    items = [item("one"), item("two")];
    const view = await kit.inboxes.run("work", "feed");
    expect(view.status.pendingCount).toBe(0);
    expect(kit.posted.map((each) => each.item.title)).toEqual(["Event one", "Event two"]);
  });

  test("an inbox's state is written only through ctx.inbox.save, within a check, for its incarnation", async () => {
    const kit = inboxHostKit({ houses: [house()], poll: source(() => [item("one")]) });
    await kit.start();
    await kit.tick();
    const kv = kit.ctx!.kv!;
    const kept = kv.get("house.inboxes.v1.work/feed")!;
    expect(JSON.parse(kept)).toMatchObject({ initialized: true });
    expect(() => kv.set("house.inboxes.v1.work/feed", "{}")).toThrow("may not write the key");
    expect(() => kv.delete("house.inboxes.v1.work/feed")).toThrow("may not write the key");
    expect(kv.list("house.inboxes.v1.work/").map((row) => row.key)).toEqual(["house.inboxes.v1.work/feed"]);
    // Inboxes' former names: read, never written (a state migration writes them; review m6).
    kit.store.set("inboxes.renames.v1", JSON.stringify([{ house: "work", from: "old", to: "feed" }]));
    expect(kv.get("inboxes.renames.v1")).toContain("old");
    expect(() => kv.set("inboxes.renames.v1", "[]")).toThrow("may not write the key");
    expect(() => kv.delete("inboxes.renames.v1")).toThrow("may not write the key");
    const generation = kit.store.inboxGeneration("work", "feed")!;
    expect(() => kit.ctx!.inbox!.save("work", "feed", generation, kept)).toThrow("within its check");
    // Within a check: only its own incarnation, only a state of its fingerprint.
    await kit.ctx!.inbox!.check("work", "feed", async (check) => {
      expect(check.generation).toBe(generation);
      expect(check.legacyIds).toBe(false);
      expect(() => kit.ctx!.inbox!.save("work", "feed", generation + 1, kept)).toThrow("within its check");
      expect(kit.ctx!.inbox!.save("work", "feed", generation, JSON.stringify({ ...JSON.parse(kept), fingerprint: "another" }))).toBe(false);
      expect(kit.ctx!.inbox!.save("work", "feed", generation, kept)).toBe(true);
      await expect(kit.ctx!.inbox!.post("work", "feed", item("x"), { generation: generation + 1 })).rejects.toThrow("within its check");
      expect(() => kit.ctx!.inbox!.deliver("work", "feed", "alice", item("x"), undefined, { generation: generation + 1 })).toThrow("within its check");
      expect(() => kit.ctx!.inbox!.deliver("work", "feed", "alice", item("x"), undefined, { generation: "1" as unknown as number })).toThrow("names its inbox's incarnation");
    });
    expect(kit.store.get("house.inboxes.v1.work/feed")).toBe(kept);
  });
});

describe("off and on", () => {
  test("off: nothing is checked, each inbox says so in words, Check now is refused, none is retired and nothing is lost; on again nothing comes twice", async () => {
    let items = [item("one")];
    const kit = inboxHostKit({ houses: [house()], poll: source(() => items) });
    await kit.start();
    await kit.tick();
    expect(kit.posted).toHaveLength(1);
    const generation = kit.store.inboxGeneration("work", "feed");
    await kit.set(false);
    expect(kit.host.list().map((each) => [each.id, each.state])).toEqual([["inbox", "disabled"]]);
    // Its origin held: events already queued for bots wait.
    expect(kit.held.has("inbox")).toBe(true);
    const view = kit.inboxes.list("work")[0]!;
    expect(view.status.off).toBe("not checked: Inboxes is off; settings and events are kept");
    await expect(kit.inboxes.run("work", "feed")).rejects.toMatchObject({ message: "not checked: Inboxes is off; settings and events are kept", status: 409 });
    // A reload with the plugin off: the inbox is still in the config, so its incarnation and state stay.
    const kept = kit.store.get("house.inboxes.v1.work/feed");
    await kit.inboxes.applied([house()], [house()], kit.inboxes.readPoint());
    expect(kit.store.inboxGeneration("work", "feed")).toBe(generation);
    expect(kit.store.get("house.inboxes.v1.work/feed")).toBe(kept);
    // On again: the next check goes on from where it was; what came before is not posted or delivered again.
    items = [item("one"), item("two")];
    await kit.set(true);
    expect(kit.held.has("inbox")).toBe(false);
    expect(kit.inboxes.list("work")[0]!.status.off).toBeUndefined();
    await kit.tick(61_000);
    expect(kit.posted.map((each) => each.item.title)).toEqual(["Event one", "Event two"]);
    expect(kit.delivered.map((each) => each.item.title)).toEqual(["Event one", "Event two"]);
  });

  test("failed: as off, said so; its events wait held", async () => {
    const kit = inboxHostKit({ houses: [house()], poll: source(() => [item("one")]), failActivate: true });
    await kit.start();
    expect(kit.host.list().map((each) => [each.id, each.state])).toEqual([["inbox", "failed"]]);
    expect(kit.held.has("inbox")).toBe(true);
    expect(kit.inboxes.list("work")[0]!.status.off).toBe("not checked: Inboxes is not working (`house plugin ls` says why); settings and events are kept");
    await expect(kit.inboxes.run("work", "feed")).rejects.toMatchObject({ status: 409 });
    expect(kit.posted).toEqual([]);
  });
});

describe("journal reads (T24)", () => {
  test("a bot reads only what it was an audience of in its own workspace; a bot made again under its name reads nothing of its predecessor's", async () => {
    const home: House = { ...house(), name: "home", inboxes: [] };
    const kit = inboxHostKit({ houses: [house(), home], poll: source(() => [item("one")]) });
    await kit.start();
    await kit.tick();
    expect(JSON.parse(await kit.call("inbox_history", "alice")).events).toHaveLength(1);
    expect(JSON.parse(await kit.call("inbox_history", "alice", {}, "home")).events).toEqual([]);
    expect(JSON.parse(await kit.call("inbox_search", "alice", { query: "Event" }, "home")).events).toEqual([]);
    // The bot deleted (core's records, whether the plugin is on or not) and made again under its name: nothing of its
    // predecessor's history is its.
    kit.store.forgetBot("work", "alice");
    expect(JSON.parse(await kit.call("inbox_history", "alice")).events).toEqual([]);
    expect(JSON.parse(await kit.call("inbox_list", "alice")).archives).toEqual([]);
  });
});

describe("the owner's edit and removal racing a check (P5.5 races, through the plugin)", () => {
  test("an edit waits for the check under way, stopped first; a removal during a check: nothing goes out for the old incarnation, nothing is written", async () => {
    let release!: () => void;
    let gate: Promise<void> | undefined;
    const kit = inboxHostKit({ houses: [house()], poll: async (_source, _cursor, _initial, signal) => {
      if (gate) await Promise.race([gate, new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]);
      return { items: [item(`n${Date.now()}`)], cursor: "c" };
    } });
    await kit.start();
    await kit.tick();
    const before = kit.posted.length;
    gate = new Promise<void>((resolve) => { release = resolve; });
    // A check under way (its read held up); the owner's edit stops it and waits for it before it saves anything.
    void kit.inboxes.run("work", "feed").catch(() => {});
    await Bun.sleep(5);
    expect(kit.inboxes.list("work")[0]!.status.running).toBe(true);
    const order: string[] = [];
    await kit.inboxes.edit("work", "feed", async () => { order.push(`edit while running: ${kit.inboxes.list("work")[0]!.status.running}`); });
    expect(order).toEqual(["edit while running: false"]);
    expect(kit.posted).toHaveLength(before);
    // A removal while a check is under way: its incarnation retired, the check stopped; what it read is never posted.
    void kit.inboxes.run("work", "feed").catch(() => {});
    await Bun.sleep(5);
    const kept = kit.store.get("house.inboxes.v1.work/feed");
    expect(kept).toBeDefined();
    kit.inboxes.removed("work", "feed");
    release();
    await Bun.sleep(10);
    expect(kit.posted).toHaveLength(before);
    expect(kit.store.inboxGeneration("work", "feed")).toBeUndefined();
    expect(kit.store.get("house.inboxes.v1.work/feed")).toBeUndefined();
  });
});

describe("kinds whose provider is off (P5.6 open items 2 and 3)", () => {
  test("household.yaml keeps a plugin's kind as written; neither it nor the http family with Inboxes off is retired, reset or fingerprinted anew", async () => {
    const { configInboxSchema, houseInboxesSchema } = await import("../../src/core/house-inboxes");
    // A kind no core description knows (a local plugin's): kept opaque, every field as written; one core knows is read
    // by core's schema, its defaults filled, even with its plugin off.
    const notes = configInboxSchema.parse({ name: "notes", title: "Notes", channel: "1", pets: ["alice"], source: { kind: "notes", server: "notes.example.com", token: "notes-token-55", nested: { a: 1 } } });
    expect(notes.source).toEqual({ kind: "notes", server: "notes.example.com", token: "notes-token-55", nested: { a: 1 } } as never);
    const rss = configInboxSchema.parse({ name: "rss", title: "RSS", channel: "1", pets: ["alice"], source: { kind: "rss", url: "https://example.com/feed" } });
    expect(rss.source).toEqual({ kind: "rss", url: "https://example.com/feed", headers: {} });
    // A known kind's fields still refused as before; a kind's name still a kind's name.
    expect(configInboxSchema.safeParse({ ...rss, source: { kind: "rss", url: "ftp://example.com/" } }).success).toBe(false);
    expect(configInboxSchema.safeParse({ ...rss, source: { kind: "Not A Kind" } }).success).toBe(false);
    expect(houseInboxesSchema.safeParse([notes, rss]).success).toBe(true);
    const kit = inboxHostKit({ houses: [house({ inboxes: [feed, notes, rss] })], poll: source(() => [item("one")]) });
    await kit.start();
    await kit.tick();
    // The plugin kind: no one provides it: unavailable, no fingerprint, never checked; its source shown by its kind alone.
    const envelopes = kit.inboxes.consumer.list("work");
    expect(envelopes.map((each) => [each.name, each.available, each.fingerprint === null])).toEqual([["feed", true, false], ["notes", false, true], ["rss", true, false]]);
    expect(kit.inboxes.list("work").find((view) => view.inbox.name === "notes")!.inbox.source).toEqual({ kind: "notes" } as never);
    expect(JSON.stringify(kit.inboxes.list("work"))).not.toContain("notes-token-55");
    await expect(kit.inboxes.consumer.check("work", "notes", async () => undefined)).rejects.toThrow("source (notes) is unavailable");
    // Inboxes off: the http family's fingerprint is still core's (its description is core's), the same as on.
    const before = envelopes.find((each) => each.name === "rss")!.fingerprint;
    const kept = { feed: kit.store.get("house.inboxes.v1.work/feed"), notes: kit.store.get("house.inboxes.v1.work/notes") };
    kit.store.set("house.inboxes.v1.work/notes", JSON.stringify({ fingerprint: "kept-by-an-earlier-run", seen: ["x"] }));
    await kit.set(false);
    expect(kit.inboxes.consumer.list("work").find((each) => each.name === "rss")!.fingerprint).toBe(before);
    // A reload with it off: every inbox's incarnation and state as they were.
    const generations = ["feed", "notes", "rss"].map((name) => kit.store.inboxGeneration("work", name));
    await kit.inboxes.applied([house({ inboxes: [feed, notes, rss] })], [house({ inboxes: [feed, notes, rss] })], kit.inboxes.readPoint());
    expect(["feed", "notes", "rss"].map((name) => kit.store.inboxGeneration("work", name))).toEqual(generations);
    expect(kit.store.get("house.inboxes.v1.work/feed")).toBe(kept.feed);
    expect(kit.store.get("house.inboxes.v1.work/notes")).toBe(JSON.stringify({ fingerprint: "kept-by-an-earlier-run", seen: ["x"] }));
  });
});

describe("notices and locks across the move", () => {
  test("a notice kept from before under `poller-status:<incident>:<status>` is posted and delivered under the ref-shaped id; the kept state is left as it was until saved", async () => {
    const kit = inboxHostKit({ houses: [house()], poll: source(() => []) });
    await kit.start();
    await kit.tick();
    const key = "house.inboxes.v1.work/feed";
    const state = JSON.parse(kit.store.get(key)!) as Record<string, unknown>;
    const notice = { id: "poller-status:1f2e3d4c-aaaa-bbbb-cccc-000000000001:failed", title: "«Feed» needs attention", text: "3 consecutive checks failed.", metadata: { kind: "poller_status", status: "failed" } };
    // As an older Household left it: posted under its old id, delivered to no one yet.
    kit.store.set(key, JSON.stringify({ ...state, notifications: [{ item: notice, channel: "1", pets: ["alice"], delivery: "silent", receivedAt: "2026-12-20T00:00:00.000Z", posted: true, delivered: [] }], nextCheck: 0 }));
    await kit.tick(1000);
    const wire = "poller-status.1f2e3d4c-aaaa-bbbb-cccc-000000000001.failed";
    expect(kit.posted.map((each) => [each.item.id, each.delivery])).toEqual([[wire, "silent"]]);
    expect(kit.delivered.map((each) => [each.item.id, each.pet])).toEqual([[wire, "alice"]]);
    expect((JSON.parse(kit.store.get(key)!) as { notifications: unknown[] }).notifications).toEqual([]);
  });

  test("the lock of a messenger bot an inbox reads is let go while the consumer is off, and taken again once it is on", async () => {
    const { houseInboxSchema: schema } = await import("../../src/core/house-inboxes");
    const { inboxesFor } = await import("./inbox-kit");
    const { SqliteStore } = await import("../../src/infra/sqlite-store");
    const bot = schema.parse({ name: "updates", title: "Updates", channel: "1", pets: ["alice"], source: { kind: "telegram-bot", token: `12345:${"A".repeat(35)}` } });
    let on = true;
    const held: string[] = [];
    const service = inboxesFor(new SqliteStore(":memory:"), { post: async () => {}, pet: () => {} }, async () => ({ items: [] }), Date.now, undefined, new Uint8Array(), undefined,
      () => { held.push("taken"); return Promise.resolve(() => { held.push("let go"); }); },
      { consumer: () => (on ? { state: "on" as const } : { state: "off" as const, words: "not checked: Inboxes is off; settings and events are kept" }) });
    service.setHouses([house({ inboxes: [bot] })]);
    await Bun.sleep(5);
    expect(held).toEqual(["taken"]);
    on = false;
    service.consumerChanged();
    await Bun.sleep(5);
    expect(held).toEqual(["taken", "let go"]);
    on = true;
    service.consumerChanged();
    await Bun.sleep(5);
    expect(held).toEqual(["taken", "let go", "taken"]);
    await service.stop();
  });
});

describe("turned off mid-check (P5.6 review H3)", () => {
  test("a core source's read that comes back after the plugin was turned off is not taken: nothing in the journal, nothing queued; on again it comes once", async () => {
    const { journalOf } = await import("./inbox-kit");
    let release: (() => void) | undefined;
    let gate: Promise<void> | undefined = new Promise<void>((resolve) => { release = resolve; });
    const kit = inboxHostKit({ houses: [house()], poll: async () => { await gate; return { items: [item("late")], cursor: "c" }; } });
    await kit.start();
    kit.scheduler!.tick();
    await Bun.sleep(10);
    expect(kit.inboxes.list("work")[0]!.status.running).toBe(true);
    // Turned off while the read is under way; the read comes back while the plugin drains.
    const off = kit.set(false);
    await Bun.sleep(20);
    release!();
    await off;
    expect(journalOf(kit.store).find("work", "alice", {}).events).toEqual([]);
    const kept = JSON.parse(kit.store.get("house.inboxes.v1.work/feed")!) as { seen: string[]; pending: unknown[]; cursor?: string };
    expect([kept.seen, kept.pending, kept.cursor]).toEqual([[], [], undefined]);
    expect(kit.posted).toEqual([]);
    // On again: read again, posted, delivered and recorded once.
    gate = undefined;
    await kit.set(true);
    await kit.tick(61_000);
    expect(kit.posted.map((each) => each.item.title)).toEqual(["Event late"]);
    expect(kit.delivered.map((each) => each.pet)).toEqual(["alice"]);
    expect(journalOf(kit.store).find("work", "alice", {}).events.map((event) => event.title)).toEqual(["Event late"]);
  });

  test("turned off while a post awaits its messenger: the journal and the pending event stay together; on again it is delivered once", async () => {
    const { journalOf } = await import("./inbox-kit");
    let release: (() => void) | undefined;
    let gate: Promise<void> | undefined = new Promise<void>((resolve) => { release = resolve; });
    const kit = inboxHostKit({ houses: [house()], poll: source(() => [item("slow")]), postGate: () => gate });
    await kit.start();
    kit.scheduler!.tick();
    await Bun.sleep(10);
    const off = kit.set(false);
    await Bun.sleep(20);
    release!();
    await off;
    // Recorded with its state: in the journal, and still pending (its post not counted as done), none delivered.
    expect(journalOf(kit.store).find("work", "alice", {}).events.map((event) => event.title)).toEqual(["Event slow"]);
    const kept = JSON.parse(kit.store.get("house.inboxes.v1.work/feed")!) as { pending: { item: { id: string }; posted?: boolean }[]; seen: string[] };
    expect(kept.pending).toHaveLength(1);
    expect(kept.seen).toEqual([kept.pending[0]!.item.id]);
    expect(kit.delivered).toEqual([]);
    // On again: the post asked again under the same id (Chat's post is idempotent by its ref), the bot told once.
    gate = undefined;
    await kit.set(true);
    await kit.tick(61_000);
    expect(new Set(kit.posted.map((each) => each.item.id))).toEqual(new Set([kept.pending[0]!.item.id]));
    expect(kit.delivered.map((each) => [each.item.id, each.pet])).toEqual([[kept.pending[0]!.item.id, "alice"]]);
    expect(journalOf(kit.store).find("work", "alice", {}).events).toHaveLength(1);
  });
});

describe("the loop's slots (P5.6 review M1, Opus m5)", () => {
  test("four inboxes waiting for their bots take no slot: a ready fifth is checked; a refused Check now leaves the running check counted", async () => {
    const { houseInboxSchema: schema } = await import("../../src/core/house-inboxes");
    const { inboxesFor } = await import("./inbox-kit");
    const { SqliteStore } = await import("../../src/infra/sqlite-store");
    const bots = [1, 2, 3, 4].map((n) => schema.parse({ name: `bot${n}`, title: `Bot ${n}`, channel: "1", pets: ["alice"], intervalSeconds: 60, source: { kind: "telegram-bot", token: `${n}2345:${"A".repeat(35)}` } }));
    const ready = schema.parse({ name: "ready", title: "Ready", channel: "1", pets: ["alice"], intervalSeconds: 60, source: { kind: "http", url: "https://example.com/feed" } });
    let polls = 0;
    let release: (() => void) | undefined;
    let gate: Promise<void> | undefined;
    const service = inboxesFor(new SqliteStore(":memory:"), { post: async () => {}, pet: () => {} }, async (source) => {
      if (source.kind === "http") { polls++; await gate; }
      return { items: [] };
    }, Date.now, undefined, new Uint8Array(), undefined,
    // Their bots read by someone else: never granted.
    () => new Promise(() => {}), { consumer: () => ({ state: "on" as const }) });
    service.setHouses([house({ inboxes: [...bots, ready] })]);
    service.tick();
    await Bun.sleep(10);
    expect(polls).toBe(1);
    // A check under way, a Check now of it refused: the running one stays counted.
    gate = new Promise<void>((resolve) => { release = resolve; });
    const running = service.scheduler.run("work", "ready").catch(() => {});
    await Bun.sleep(10);
    await expect(service.scheduler.run("work", "ready")).rejects.toThrow("already being checked");
    expect(service.scheduler.status("work").find((each) => each.name === "ready")!.running).toBe(true);
    release!();
    await running;
    expect(service.scheduler.status("work").find((each) => each.name === "ready")!.running).toBe(false);
    await service.stop();
  });
});

describe("a source provider's locks across its activations (P5.6 review M2, M3)", () => {
  const notesKind = async () => {
    const { z } = await import("zod");
    return { kind: "notes", label: "Notes", schema: z.strictObject({ server: z.string(), token: z.string() }), credentials: ["token"], messengerBot: "token", identity: { omit: ["token"] } };
  };
  const notes = { name: "notes", title: "Notes", enabled: true, intervalSeconds: 60, channel: "1", pets: ["alice"], quiet: [], delivery: "announce", initial: "new", source: { kind: "notes", server: "notes.example.com", token: "t-1" } } as never;

  test("a provider turned off and on again with the same settings asks for its own lock: nothing is read under the old activation's", async () => {
    const { inboxesFor } = await import("./inbox-kit");
    const { SqliteStore } = await import("../../src/infra/sqlite-store");
    const described = await notesKind();
    const asked: number[] = [];
    let polls = 0;
    const grants: (() => void)[] = [];
    const provider = (activation: number) => ({
      owner: "notesrc", described,
      poll: async () => { polls++; return { items: [] }; },
      lease: () => { asked.push(activation); return new Promise<(() => void) | undefined>((resolve) => { grants.push(() => resolve(() => {})); }); },
    });
    const providers = new Map([["notes", provider(1)]]);
    const service = inboxesFor(new SqliteStore(":memory:"), { post: async () => {}, pet: () => {} }, async () => ({ items: [] }), Date.now, undefined, new Uint8Array(), undefined, undefined, { plugins: () => providers });
    service.setHouses([house({ inboxes: [notes] })]);
    expect(asked).toEqual([1]);
    grants.shift()!();
    await Bun.sleep(5);
    await service.run("work", "notes");
    expect(polls).toBe(1);
    // Turned off and on again: another activation, the same settings. Its lock is asked anew, and nothing is read before.
    providers.set("notes", provider(2));
    await expect(service.run("work", "notes")).rejects.toThrow("waits for its bot");
    expect(asked).toEqual([1, 2]);
    expect(polls).toBe(1);
    service.setHouses([house({ inboxes: [notes] })]);
    expect(asked).toEqual([1, 2]);
    grants.shift()!();
    await Bun.sleep(5);
    await service.run("work", "notes");
    expect(polls).toBe(2);
    await service.stop();
  });

  test("a kept source its provider no longer takes holds no lock and fails no reload: the other workspace applies, and fixing it asks again", async () => {
    const { inboxesFor } = await import("./inbox-kit");
    const { SqliteStore } = await import("../../src/infra/sqlite-store");
    const { z } = await import("zod");
    // The new version wants a number where the kept settings have text.
    const described = { ...(await notesKind()), schema: z.strictObject({ server: z.number(), token: z.string() }) };
    const asked: unknown[] = [];
    const providers = new Map([["notes", { owner: "notesrc", described, poll: async () => ({ items: [] }), lease: (source: unknown) => { asked.push(source); return Promise.reject(new Error("refused")); } }]]);
    const service = inboxesFor(new SqliteStore(":memory:"), { post: async () => {}, pet: () => {} }, async () => ({ items: [] }), Date.now, undefined, new Uint8Array(), undefined, undefined, { plugins: () => providers, consumer: () => ({ state: "on" as const }) });
    const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["alice"], source: { kind: "http", url: "https://example.com/f" } });
    const other: House = { ...house({ inboxes: [feed] }), name: "home" };
    expect(() => service.setHouses([house({ inboxes: [notes] }), other])).not.toThrow();
    expect(asked).toEqual([]);
    expect(service.list("home").map((view) => view.inbox.name)).toEqual(["feed"]);
    // Fixed (a number now): asked again; refused asynchronously, contained.
    const fixed = { ...(notes as object), source: { kind: "notes", server: 7, token: "t-1" } } as never;
    expect(() => service.setHouses([house({ inboxes: [fixed] }), other])).not.toThrow();
    await Bun.sleep(5);
    expect(asked).toEqual([{ kind: "notes", server: 7, token: "t-1" }]);
    service.setHouses([house({ inboxes: [fixed] }), other]);
    await Bun.sleep(5);
    expect(asked).toHaveLength(2);
    await service.stop();
  });
});

describe("an unreadable source as the owner sees it (P5.6 review M6)", () => {
  test("its provider off: not checked, said so, its kind named as it is, its waiting events counted, Check now refused", async () => {
    const { configInboxSchema } = await import("../../src/core/house-inboxes");
    const notes = configInboxSchema.parse({ name: "notes", title: "Notes", channel: "1", pets: ["alice"], source: { kind: "notes", server: "notes.example.com", token: "notes-token-55" } });
    const kit = inboxHostKit({ houses: [house({ inboxes: [feed, notes] })], poll: source(() => []) });
    await kit.start();
    // Kept by a run of its provider before: two events waiting.
    const pending = (id: string) => ({ item: item(id), channel: "1", pets: ["alice"], delivered: [] });
    kit.store.set("house.inboxes.v1.work/notes", JSON.stringify({ fingerprint: "kept", initialized: true, seen: [], pending: [pending("a"), pending("b")], recent: [], nextCheck: 0, failures: 0 }));
    const view = kit.inboxes.list("work").find((each) => each.inbox.name === "notes")!;
    expect(view.status.unavailable).toBe("not checked: no plugin on now reads notes sources; its settings and events are kept");
    expect(view.status.pendingCount).toBe(2);
    expect(view.inbox.source.kind as string).toBe("notes");
    expect(kit.inboxes.list("work").find((each) => each.inbox.name === "feed")!.status.unavailable).toBeUndefined();
    const status = await kit.api("GET", "/api/plugins/inbox/houses/work/status");
    expect((status.body as { inboxes: { name: string; pendingCount: number; available: boolean }[] }).inboxes.find((each) => each.name === "notes")).toMatchObject({ pendingCount: 2, available: false });
    await expect(kit.inboxes.run("work", "notes")).rejects.toThrow("source (notes) is unavailable");
  });

  test("its provider upgraded to settings the kept source does not fit: its pending event still counted, kept, and a source replaced while it waits is refused (P5.6 re-check M6)", async () => {
    const { inboxesFor } = await import("./inbox-kit");
    const { SqliteStore } = await import("../../src/infra/sqlite-store");
    const { z } = await import("zod");
    const v1 = { kind: "notes", label: "Notes", schema: z.strictObject({ server: z.string(), format: z.string(), token: z.string() }), credentials: ["token"], identity: { omit: ["token"] } };
    // The new version wants a number where the kept settings have text, and leaves that field out of the fingerprint.
    const v2 = { ...v1, schema: z.strictObject({ server: z.string(), format: z.number(), token: z.string() }), identity: { omit: ["token", "format"] } };
    const providers = new Map<string, SourceProvider>([["notes", { owner: "notesrc", described: v1, poll: async () => ({ items: [{ id: "n1", title: "Waiting news", text: "x" }] }) }]]);
    const store = new SqliteStore(":memory:");
    let failing = true;
    const service = inboxesFor(store, { post: async () => { if (failing) throw new HouseholdError("the channel is down"); }, pet: () => {} }, async () => ({ items: [] }), Date.now, undefined, new Uint8Array(), undefined, undefined, { plugins: () => providers });
    const notes = { name: "notes", title: "Notes", enabled: true, intervalSeconds: 60, channel: "1", pets: ["alice"], quiet: [], delivery: "announce", initial: "latest", source: { kind: "notes", server: "notes.example.com", format: "atom", token: "t-1" } } as unknown as HouseInbox;
    service.setHouses([house({ inboxes: [notes] })]);
    // Its post failed: one event waits.
    await service.run("work", "notes");
    const view = () => service.list("work").find((each) => each.inbox.name === "notes")!;
    expect(view().status.pendingCount).toBe(1);
    const kept = store.get("house.inboxes.v1.work/notes");
    // Only the provider changes: the yaml, and what is kept, stay.
    providers.set("notes", { ...providers.get("notes")!, described: v2 });
    expect(view().status.unavailable).toContain("not ones Notes takes now");
    expect(view().status.pendingCount).toBe(1);
    // The consumer reads it with no fingerprint: what is kept is left as it is, counted as kept.
    expect(service.consumer.list("work").find((each) => each.name === "notes")!.fingerprint).toBeNull();
    // Replacing its source while its event waits is refused: another kind's, or its own fixed in the very field the new
    // version leaves out of the fingerprint (saved, its kept state, of the old fingerprint, would read as a new one).
    const mail = { ...(notes as object), source: { kind: "imap", host: "imap.example.com", port: 993, username: "me@example.com", password: "p-1", tls: true } } as unknown as HouseInbox;
    const fixed = { ...(notes as object), source: { kind: "notes", server: "notes.example.com", format: 1, token: "t-1" } } as unknown as HouseInbox;
    for (const replacement of [mail, fixed]) expect(() => service.assertChange("work", replacement)).toThrow("Deliver pending events");
    // Its channel kept, its settings as they were: no refusal.
    expect(() => service.assertChange("work", notes)).not.toThrow();
    service.tick();
    await Bun.sleep(10);
    expect(store.get("house.inboxes.v1.work/notes")).toBe(kept);
    failing = false;
    await service.stop();
  });
});

describe("guards of the consumer's side (P5.6 review, Opus m1, m2)", () => {
  test("a check whose work never settles is let go at the plugin's finish: the owner's edit goes on, and Check now is not stuck", async () => {
    const kit = inboxHostKit({ houses: [house()], poll: source(() => []), timeouts: { inFlight: 100 } });
    await kit.start();
    void kit.ctx!.inbox!.check("work", "feed", () => new Promise<void>(() => {})).catch(() => {});
    await Bun.sleep(5);
    expect(kit.inboxes.list("work")[0]!.status.running).toBe(true);
    await kit.set(false);
    // Its run over: its check is core's to let go; the edit runs, nothing says it is still being checked.
    const edited = await Promise.race([kit.inboxes.edit("work", "feed", async () => "edited"), Bun.sleep(2000).then(() => "stuck")]);
    expect(edited).toBe("edited");
    expect(kit.inboxes.list("work")[0]!.status.running).toBe(false);
  });

  test("a post or a delivery for an incarnation no longer live is refused by core itself, the check still registered", async () => {
    const kit = inboxHostKit({ houses: [house()], poll: source(() => []) });
    await kit.start();
    const inbox = kit.ctx!.inbox!;
    await inbox.check("work", "feed", async (check) => {
      // Removed by the owner while it runs: its incarnation retired at once.
      kit.inboxes.removed("work", "feed");
      await expect(inbox.post("work", "feed", item("late"), { generation: check.generation })).rejects.toThrow("removed or made again");
      expect(() => inbox.deliver("work", "feed", "alice", item("late"), undefined, { generation: check.generation })).toThrow("removed or made again");
    }).catch(() => {});
    expect(kit.posted).toEqual([]);
    expect(kit.delivered).toEqual([]);
  });

  test("a delivery mode other than announce or silent is refused; save, as every acting member, refuses after the plugin's end", async () => {
    const kit = inboxHostKit({ houses: [house()], poll: source(() => []) });
    await kit.start();
    await kit.tick();
    const inbox = kit.ctx!.inbox!;
    const generation = kit.store.inboxGeneration("work", "feed")!;
    await inbox.check("work", "feed", async (check) => {
      await expect(inbox.post("work", "feed", item("x"), { generation: check.generation, delivery: "loud" as never })).rejects.toThrow("announce or silent");
      expect(() => inbox.deliver("work", "feed", "alice", item("x"), undefined, { generation: check.generation, delivery: "loud" as never })).toThrow("announce or silent");
    });
    const kept = kit.store.get("house.inboxes.v1.work/feed")!;
    await kit.set(false);
    expect(() => inbox.save("work", "feed", generation, kept)).toThrow("turned off");
    expect(kit.posted).toEqual([]);
  });
});
