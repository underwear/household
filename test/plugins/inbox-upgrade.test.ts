import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import type { House } from "../../src/core/household";
import { houseInboxSchema, type InboxItem } from "../../src/core/house-inboxes";
import { tempDir } from "../helpers";
import { inboxHostKit } from "./inbox-host-kit";

/*
 * Inboxes brought under plugin Inboxes on upgrade (P5.6, p5-design.md §5.3): from a database v0.24.0 wrote (no
 * incarnations yet) and from one P5.5 wrote (with them). Each fixture (test/fixtures/inbox-upgrade, written by those
 * releases' own HouseInboxes: scratch generator in the P5.6 handoff) holds two inboxes of workspace work, their events in
 * the journal, and their polling states, one with an event still to post and one half delivered (bob was away). The
 * plugin's step adopts the journal's tables in place: every row, the search index, every state byte and every
 * incarnation the same after it; and its first check goes on from where the old one stopped: what was half delivered
 * finishes, nothing is posted or delivered again, and what is new comes once.
 */

const feed = houseInboxSchema.parse({ name: "feed", title: "Feed", channel: "1", pets: ["alice", "bob"], intervalSeconds: 60, initial: "latest", source: { kind: "http", url: "https://example.com/events" } });
const news = houseInboxSchema.parse({ name: "news", title: "News", channel: "1", pets: ["alice"], intervalSeconds: 60, initial: "latest", source: { kind: "rss", url: "https://example.com/rss", headers: { Authorization: "Bearer t0ken-secret" } } });
const house: House = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "alice" }, { name: "bob" }], channels: [], people: { owners: [] }, features: { inboxes: true }, inboxes: [feed, news] };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** What the database holds of inboxes, as text to compare whole. */
function snapshot(path: string) {
  const db = new Database(path);
  try {
    const all = (sql: string) => JSON.stringify(db.query(sql).all());
    const tables = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
    return {
      events: all("SELECT * FROM inbox_events ORDER BY id"),
      audience: all("SELECT * FROM inbox_event_pets ORDER BY event, pet"),
      search: all("SELECT rowid FROM inbox_event_search WHERE inbox_event_search MATCH 'first OR second OR body' ORDER BY rowid"),
      states: all("SELECT key, value FROM state WHERE key LIKE 'house.inboxes.v1.%' OR key = 'inboxes.renames.v1' ORDER BY key"),
      generations: tables.has("inbox_incarnations") ? all("SELECT * FROM inbox_incarnations ORDER BY generation") : undefined,
      schema: all("SELECT type, name, sql FROM sqlite_master WHERE name LIKE 'inbox_event%' ORDER BY name"),
    };
  } finally { db.close(); }
}

for (const fixture of ["v0.24.0", "p5.5"] as const) {
  test(`upgraded from a database ${fixture} wrote: the journal, the states and the incarnations as they were; the first check finishes what waited, posts nothing again, skips nothing`, async () => {
    const path = join(tempDir(), "household.db");
    copyFileSync(join(import.meta.dir, "..", "fixtures", "inbox-upgrade", `${fixture}.db`), path);
    const before = snapshot(path);
    expect(JSON.parse(before.events)).toHaveLength(3);
    // The sources read what they read before, and one entry more each.
    const items: Record<string, InboxItem[]> = {
      http: [{ id: "e1", title: "One", text: "first" }, { id: "e2", title: "Two", text: "second" }, { id: "e3", title: "Three", text: "third" }],
      rss: [{ id: "n1", title: "Post", text: "body" }, { id: "n2", title: "Post 2", text: "body 2" }],
    };
    const kit = inboxHostKit({ path, houses: [house], pluginReads: async (source) => ({ items: items[source.kind] ?? [], cursor: "c2" }) });
    // Opened by this version, the plugin on: its step adopts the tables (nothing of them changes).
    await kit.start();
    expect(kit.host.list().map((each) => [each.id, each.state])).toEqual([["inbox", "active"]]);
    const adopted = snapshot(path);
    expect(adopted.events).toBe(before.events);
    expect(adopted.audience).toBe(before.audience);
    expect(adopted.search).toBe(before.search);
    expect(adopted.states).toBe(before.states);
    expect(adopted.schema).toBe(before.schema);
    // Incarnations: P5.5's as they were; v0.24.0's given by this version's first open, one per inbox with a state, each
    // keeping the event ids it had (`legacy_ids`).
    if (fixture === "p5.5") expect(adopted.generations).toBe(before.generations);
    else expect(JSON.parse(adopted.generations!)).toEqual([{ generation: 1, house: "work", inbox: "feed", legacy_ids: 1 }, { generation: 2, house: "work", inbox: "news", legacy_ids: 1 }]);
    const kept = Object.fromEntries((JSON.parse(before.states) as { key: string; value: string }[]).map(({ key, value }) => [key, JSON.parse(value) as { fingerprint: string; pending: { item: { id: string } }[] }]));
    const feedState = kept["house.inboxes.v1.work/feed"]!;
    const [half, waiting] = feedState.pending.map((each) => each.item.id) as [string, string];
    // The first check: due now (the clock past its next check).
    await kit.tick(10 * 24 * 3600_000);
    const generation = kit.store.inboxGeneration("work", "feed")!;
    const legacy = kit.store.inboxLegacyIds(generation);
    expect(legacy).toBe(fixture === "v0.24.0");
    const fresh = legacy ? hash([feedState.fingerprint, "e3"]) : hash([generation, feedState.fingerprint, "e3"]);
    // What was half delivered finishes (bob), what waited is posted and delivered, e3 comes once; e1 never again.
    const feedPosts = kit.posted.filter((each) => each.inbox === "feed").map((each) => each.item.id);
    expect(feedPosts).toEqual([waiting, fresh]);
    expect(kit.delivered.filter((each) => each.inbox === "feed").map((each) => [each.item.id, each.pet])).toEqual([[half, "bob"], [waiting, "alice"], [waiting, "bob"], [fresh, "alice"], [fresh, "bob"]]);
    const newsPosts = kit.posted.filter((each) => each.inbox === "news").map((each) => each.item.title);
    expect(newsPosts).toEqual(["Post 2"]);
    // Every delivery for the inbox's incarnation, which the upgrade kept.
    expect(new Set(kit.delivered.map((each) => each.generation))).toEqual(new Set([kit.store.inboxGeneration("work", "feed"), kit.store.inboxGeneration("work", "news")]));
    // The journal goes on: the new events recorded once, with their audience; the old ones untouched.
    const after = snapshot(path);
    expect(JSON.parse(after.events)).toHaveLength(5);
    expect(after.events.startsWith(before.events.slice(0, -1))).toBe(true);
    expect(JSON.parse(await kit.call("inbox_history", "bob")).events.map((event: { title: string }) => event.title)).toEqual(["Three", "Two", "One"]);
  });
}
