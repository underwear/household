import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { CORE_MIGRATIONS } from "../../src/infra/sqlite-schema";
import { SqliteStore } from "../../src/infra/sqlite-store";

const KEY = (house: string, inbox: string) => `house.inboxes.v1.${house}/${inbox}`;

test("core's sixth step gives every inbox with a polling state kept an incarnation, in key order (P5.5)", () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  for (const key of [KEY("work", "mail"), KEY("home", "feed"), "house.inboxes.v1.broken", "inboxes.renames.v1", KEY("work", "a/b")]) db.run("INSERT INTO state (key, value) VALUES (?, '{}')", [key]);
  const step = CORE_MIGRATIONS[5];
  expect(typeof step).toBe("string");
  db.run(step as string);
  expect(db.query("SELECT generation, house, inbox FROM inbox_incarnations ORDER BY generation").all()).toEqual([
    { generation: 1, house: "home", inbox: "feed" }, { generation: 2, house: "work", inbox: "a/b" }, { generation: 3, house: "work", inbox: "mail" },
  ]);
  db.close();
});

test("an inbox's state is written only while its generation is live; a retirement takes only a generation at most its mark; a new one is higher and clean (P5.5)", () => {
  const store = new SqliteStore(":memory:");
  const first = store.ensureInboxGeneration("work", "feed");
  expect(store.ensureInboxGeneration("work", "feed")).toBe(first);
  expect(store.saveInboxState("work", "feed", first, "{\"failures\":1}")).toBe(true);
  const mark = store.inboxGenerationMark();
  const { generation: second, ended } = store.newInboxGeneration("work", "feed");
  expect(ended).toBe(first);
  expect(second).toBeGreaterThan(mark);
  expect(store.get(KEY("work", "feed"))).toBeUndefined();
  expect(store.saveInboxState("work", "feed", first, "{\"failures\":2}")).toBe(false);
  expect(store.get(KEY("work", "feed"))).toBeUndefined();
  expect(store.retireInbox("work", "feed", mark)).toBeUndefined();
  expect(store.inboxGeneration("work", "feed")).toBe(second);
  store.saveInboxState("work", "feed", second, "{}");
  expect(store.retireInbox("work", "feed", second)).toBe(second);
  expect([store.inboxGeneration("work", "feed"), store.get(KEY("work", "feed"))]).toEqual([undefined, undefined]);
  // Never handed out again.
  expect(store.ensureInboxGeneration("work", "feed")).toBeGreaterThan(second);
  store.close();
});

test("a renamed inbox's incarnation goes with its state (P5.5)", () => {
  const store = new SqliteStore(":memory:");
  const old = store.ensureInboxGeneration("work", "old");
  store.saveInboxState("work", "old", old, "{\"cursor\":\"c1\"}");
  store.renameInbox("work", "old", "new");
  expect([store.inboxGeneration("work", "old"), store.inboxGeneration("work", "new")]).toEqual([undefined, old]);
  expect(store.saveInboxState("work", "new", old, "{\"cursor\":\"c2\"}")).toBe(true);
  // Onto a name with its own already: that one stays, the old one ends.
  const other = store.ensureInboxGeneration("work", "other");
  const kept = store.ensureInboxGeneration("work", "kept");
  store.renameInbox("work", "other", "kept");
  expect([store.inboxGeneration("work", "other"), store.inboxGeneration("work", "kept")]).toEqual([undefined, kept]);
  expect(other).not.toBe(kept);
  store.close();
});

test("core's seventh step gives each inbox event not finished yet its inbox's incarnation; one whose inbox has none, and every other message, stays without (P5.5)", () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.run("CREATE TABLE messages (id INTEGER PRIMARY KEY, house TEXT NOT NULL, pet TEXT NOT NULL, origin TEXT NOT NULL, status TEXT NOT NULL, ref TEXT)");
  db.run("INSERT INTO state (key, value) VALUES (?, '{}')", [KEY("work", "feed")]);
  const rows: [string, string, string | null][] = [
    ["inbox", "received", "house-inbox:feed:e1:alice"], ["inbox", "delivered", "house-inbox:feed:poller-status:x:failed:alice"],
    ["inbox", "answered", "house-inbox:feed:e2:alice"], ["inbox", "rejected", "house-inbox:feed:e3:alice"],
    ["inbox", "received", "house-inbox:gone:e4:alice"], ["chat", "received", "t.1.2"], ["cli", "received", null],
  ];
  for (const [origin, status, ref] of rows) db.run("INSERT INTO messages (house, pet, origin, status, ref) VALUES ('work', 'alice', ?, ?, ?)", [origin, status, ref]);
  db.run(CORE_MIGRATIONS[5] as string);
  db.run(CORE_MIGRATIONS[6] as string);
  expect(db.query("SELECT inbox_generation AS generation FROM messages ORDER BY id").all().map((row) => (row as { generation: number | null }).generation)).toEqual([1, 1, null, null, null, null, null]);
  db.close();
});

test("an inbox given its first generation takes its events queued before generations were kept, not finished yet; a new one made through Household withdraws them (P5.5)", () => {
  const store = new SqliteStore(":memory:");
  const add = (inbox: string, status: "received" | "delivered" | "answered" = "received") => store.add("work", "alice", { text: inbox, origin: "inbox", ref: `house-inbox:${inbox}:e-${status}:alice` as never }, status);
  const [waiting, given, answered] = [add("kept"), add("kept", "delivered"), add("kept", "answered")];
  const generation = store.ensureInboxGeneration("work", "kept");
  expect([waiting, given, answered].map((message) => store.byRef("work", message.ref!)?.inboxGeneration)).toEqual([generation, generation, undefined]);
  const old = add("made");
  store.newInboxGeneration("work", "made");
  expect([store.byRef("work", old.ref!)?.status, store.byRef("work", old.ref!)?.inboxGeneration]).toEqual(["rejected", undefined]);
  store.close();
});
