import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import type { House } from "../../src/core/household";
import { houseInboxSchema, type HouseInbox } from "../../src/core/house-inboxes";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";
import { InboxEventStore as V0240InboxEventStore } from "../fixtures/inbox-upgrade/v0.24.0/inbox-event-store";
import { HouseInboxes as V0240HouseInboxes } from "../fixtures/inbox-upgrade/v0.24.0/house-inboxes";
import { inboxHostKit } from "./inbox-host-kit";

/*
 * A downgrade to v0.24.0 after inboxes became a plugin (p5-design.md §5.8): nothing moved. The journal's tables are the
 * same tables (the plugin's step adopts them in place, its owner version a row v0.24.0 does not know), each inbox's state
 * the same key in the same shape, keyed by the fingerprint v0.24.0 computes itself (`sourceIdentity`, copied as it was),
 * and every event the plugin delivered queued under the refs v0.24.0 reads. So v0.24.0's own journal (copied verbatim
 * into test/fixtures/inbox-upgrade/v0.24.0) reads what the plugin recorded, and its checks go on from the plugin's
 * state: nothing again. (v0.24.0's whole Household opening such a database and checking an inbox once was run from its
 * tag for P5.6: it posted only what was new; see the P5.6 report.) Upgraded again: the plugin's step stamped already, the
 * tables untouched.
 */

/** v0.24.0's fingerprint of a source, verbatim (app/house-inboxes.ts `sourceIdentity` at v0.24.0). */
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sourceIdentity = (source: HouseInbox["source"]) => {
  if (source.kind === "telegram-bot") return hash({ kind: source.kind, bot: source.token.split(":")[0] });
  const { password: _p, headers: _h, security: _s, tlsCertificate: _t, ...identity } = source as HouseInbox["source"] & { password?: string; headers?: Record<string, string>; security?: string; tlsCertificate?: string };
  return hash(identity);
};

const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["alice", "bob"], intervalSeconds: 60, initial: "latest", source: { kind: "http", url: "https://example.com/events" } });
const house: House = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "alice" }, { name: "bob" }], channels: [], people: { owners: [] }, features: { inboxes: true }, inboxes: [feed] };

test("v0.24.0 reads what the plugin kept: its journal by name, each state by its own fingerprint, nothing of the plugin's in its way; upgraded again, nothing to adopt", async () => {
  const path = join(tempDir(), "household.db");
  copyFileSync(join(import.meta.dir, "..", "fixtures", "inbox-upgrade", "v0.24.0.db"), path);
  const kit = inboxHostKit({ path, houses: [house], pluginReads: async () => ({ items: [{ id: "e1", title: "One", text: "first" }, { id: "e2", title: "Two", text: "second" }, { id: "e3", title: "Three", text: "third" }], cursor: "c2" }) });
  await kit.start();
  await kit.tick(10 * 24 * 3600_000);
  expect(kit.posted.map((each) => each.item.title)).toContain("Three");
  await kit.host.stopAll();
  kit.store.close();

  // v0.24.0 on the same database: its journal reads every event the plugin recorded, by name, each with its audience.
  const db = new Database(path);
  const old = new V0240InboxEventStore(db);
  expect(old.find("work", "bob", {}).events.map((event) => event.title)).toEqual(["Three", "Two", "One"]);
  expect(old.find("work", "alice", { query: "third" }).events.map((event) => event.title)).toEqual(["Three"]);
  expect(old.list("work", "bob")).toEqual([{ inbox: "feed", events: 3, lastReceived: expect.any(String) }]);
  // Its state, in the shape v0.24.0 keeps, keyed by the fingerprint it computes itself: it goes on, never starts over.
  const state = JSON.parse(db.query<{ value: string }, []>("SELECT value FROM state WHERE key = 'house.inboxes.v1.work/feed'").get()!.value) as { fingerprint: string; initialized: boolean; seen: string[]; pending: unknown[]; cursor: string };
  expect(state.fingerprint).toBe(sourceIdentity(feed.source));
  expect(state).toMatchObject({ initialized: true, pending: [], cursor: "c2" });
  expect(state.seen).toHaveLength(3);
  // The plugin's owner version and core's optional owners are rows it leaves alone.
  expect(db.query<{ version: number }, []>("SELECT version FROM owner_versions WHERE owner = 'inbox'").get()).toEqual({ version: 1 });
  // The events it was given are queued under the refs v0.24.0 reads (`house-inbox:<inbox>:<id>:<bot>`), its origin.
  expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM messages WHERE origin = 'inbox' AND ref NOT LIKE 'house-inbox:feed:%:%'").get()).toEqual({ n: 0 });
  db.close();

  // Upgraded again: its step already stamped; the tables, the journal, the states untouched by the second start.
  const store = new SqliteStore(path);
  const before = store.get("house.inboxes.v1.work/feed");
  store.close();
  const again = inboxHostKit({ path, houses: [house], pluginReads: async () => ({ items: [], cursor: "c2" }) });
  await again.start();
  expect(again.host.list().map((each) => [each.id, each.state])).toEqual([["inbox", "active"]]);
  expect(again.store.get("house.inboxes.v1.work/feed")).toBe(before);
});

/**
 * v0.24.0's own consumer (copied verbatim) over the database: one check of `inbox` with the source giving `items`, each
 * delivery queued as its Chat queued one. Returns the refs it queued.
 */
async function olderCheck(path: string, inbox: HouseInbox, items: { id: string; title: string; text: string }[]): Promise<{ queued: string[]; posted: string[] }> {
  const store = new SqliteStore(path);
  const queued: string[] = [], posted: string[] = [];
  try {
    const db = (store as unknown as { db: Database }).db;
    const consumer = new V0240HouseInboxes(store, {
      post: async (_house, _inbox, item) => { posted.push(item.title); },
      pet: (house, each, pet, item) => {
        const ref = `house-inbox:${each.name}:${item.id}:${pet}`;
        store.add(house, pet, { text: item.title, origin: "inbox", ref: ref as never, place: "pet:x@1" });
        queued.push(ref);
      },
    }, async () => ({ items, cursor: "older" }), () => Date.parse("2027-02-01T00:00:00Z"), new V0240InboxEventStore(db), new Uint8Array([7]));
    consumer.setHouses([{ ...house, inboxes: [inbox] }]);
    await consumer.run("work", inbox.name);
  } finally { store.close(); }
  return { queued, posted };
}

test("v0.24.0's own poll loop over an inbox the upgrade kept (its ids as they were): nothing of what came before comes again, only the new", async () => {
  const path = join(tempDir(), "household.db");
  copyFileSync(join(import.meta.dir, "..", "fixtures", "inbox-upgrade", "v0.24.0.db"), path);
  const items = [{ id: "e1", title: "One", text: "first" }, { id: "e2", title: "Two", text: "second" }, { id: "e3", title: "Three", text: "third" }];
  const kit = inboxHostKit({ path, houses: [house], queue: true, pluginReads: async () => ({ items, cursor: "c2" }) });
  await kit.start();
  await kit.tick(10 * 24 * 3600_000);
  const generation = kit.store.inboxGeneration("work", "feed")!;
  expect(kit.store.inboxLegacyIds(generation)).toBe(true);
  const fingerprint = (JSON.parse(kit.store.get("house.inboxes.v1.work/feed")!) as { fingerprint: string }).fingerprint;
  const plugins = kit.store.unfinished("work", "bob").map((message) => String(message.ref));
  await kit.host.stopAll();
  kit.store.close();
  // The plugin queued for bob what waited and what was new, under the ids v0.24.0 makes itself (no generation in them).
  expect(plugins).toEqual(expect.arrayContaining([`house-inbox:feed:${hash([fingerprint, "e3"])}:bob`]));
  // v0.24.0's check with one entry more: only that one, queued exactly so.
  const older = await olderCheck(path, feed, [...items, { id: "e4", title: "Four", text: "fourth" }]);
  expect(older.posted).toEqual(["Four"]);
  expect(older.queued).toEqual([`house-inbox:feed:${hash([fingerprint, "e4"])}:alice`, `house-inbox:feed:${hash([fingerprint, "e4"])}:bob`]);
});

test("v0.24.0's own poll loop over an inbox made since the upgrade (its ids carry its generation): what it posted comes again, as documented, under v0.24.0's own ids", async () => {
  const path = join(tempDir(), "household.db");
  const fresh = houseInboxSchema.parse({ name: "fresh", title: "Fresh", channel: "1", pets: ["alice"], intervalSeconds: 60, initial: "latest", source: { kind: "http", url: "https://example.com/fresh" } });
  const items = [{ id: "s1", title: "Stable", text: "always on the page" }];
  const kit = inboxHostKit({ path, houses: [{ ...house, inboxes: [fresh] }], queue: true, pluginReads: async () => ({ items, cursor: "c" }) });
  await kit.start();
  await kit.tick();
  const generation = kit.store.inboxGeneration("work", "fresh")!;
  expect(kit.store.inboxLegacyIds(generation)).toBe(false);
  const fingerprint = (JSON.parse(kit.store.get("house.inboxes.v1.work/fresh")!) as { fingerprint: string }).fingerprint;
  const ours = `house-inbox:fresh:${hash([generation, fingerprint, "s1"])}:alice`;
  expect(kit.store.unfinished("work", "alice").map((message) => String(message.ref))).toEqual([ours]);
  await kit.host.stopAll();
  kit.store.close();
  // v0.24.0 can't make the generation's ids: the item still on the page is new to it, posted and queued again under its
  // own id (docs/inboxes.md: a few inbox items may arrive twice after going back).
  const older = await olderCheck(path, fresh, items);
  const theirs = `house-inbox:fresh:${hash([fingerprint, "s1"])}:alice`;
  expect(older.posted).toEqual(["Stable"]);
  expect(older.queued).toEqual([theirs]);
  expect(theirs).not.toBe(ours);
  const store = new SqliteStore(path);
  try { expect(store.unfinished("work", "alice").map((message) => String(message.ref))).toEqual([ours, theirs]); } finally { store.close(); }
});
