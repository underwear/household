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
