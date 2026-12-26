import { expect, test } from "bun:test";
import { chmodSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { privateFiles, SCHEMA_VERSION, SqliteStore } from "../../src/infra/sqlite-store";
import type { MessageRef, SenderRef } from "../../src/core/channel";
import type { Header } from "../../src/core/header";
import { searchHistory } from "../../src/infra/history-store";
import type { NewChatRecord } from "../../src/infra/sqlite-store";
import { ref } from "../app/fake-channel";
import { tempDir } from "../helpers";
import { V22_SIBLING, v22Database } from "./v22-database";

test("messages keep their status, text and ref across reopening; unfinished ones come back in order", () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  const one = store.add("work", "sibling", { text: "one", origin: "chat", ref: ref("7") });
  const two = store.add("work", "sibling", { text: "two", origin: "cli" });
  store.add("work", "chair", { text: "elsewhere", origin: "cli" });
  expect(one).toEqual({ id: 1, text: "one", status: "received", origin: "chat", ref: ref("7") });
  expect(two).toEqual({ id: 2, text: "two", status: "received", origin: "cli" });
  store.setStatus(one.id, "delivered");
  store.setText(two.id, "two, edited");
  store.close();

  const again = new SqliteStore(path);
  expect(again.unfinished("work", "sibling")).toEqual([
    { ...one, status: "delivered" },
    { ...two, text: "two, edited" },
  ]);
  again.setStatus(one.id, "answered");
  again.setStatus(two.id, "failed");
  expect(again.unfinished("work", "sibling")).toEqual([]);
  again.close();
});

test("byRef finds the newest message of the house that is that ref or an edit of it, and its pet", () => {
  const store = new SqliteStore(":memory:");
  store.add("work", "sibling", { text: "first", origin: "chat", ref: ref("7") });
  store.add("work", "sibling", { text: "edit", origin: "chat", ref: ref("7.1"), edits: ref("7") });
  store.add("home", "cat", { text: "other house", origin: "chat", ref: ref("7") });
  expect(store.byRef("work", ref("7"))).toMatchObject({ id: 2, text: "edit", pet: "sibling", edits: "7" });
  expect(store.byRef("work", ref("7.1"))).toMatchObject({ id: 2 });
  expect(store.byRef("work", ref("8"))).toBeUndefined();
});

/** A database whose places name no channel (before K1's rollout) stops at v12, loudly: its state, as it is then. */
function stopsBeforeK2(path: string): Database {
  expect(() => new SqliteStore(path)).toThrow("names no channel: run K1 (channels) on this database first");
  const raw = new Database(path);
  expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: 12 });
  return raw;
}
const kv = (db: Database, key: string) => db.query<{ value: string }, [string]>("SELECT value FROM state WHERE key = ?").get(key)?.value;
const placeKeyOf = (db: Database, house: string, id: string) =>
  db.query<{ value: string }, [string, number]>("SELECT value FROM chat_ids WHERE house = ? AND kind = 'place' AND seq = ?").get(house, Number(id.slice(1)))?.value;

test("the schema is versioned: an M3 database gets the new columns and its thread places back, then waits for K1; a newer one is refused", () => {
  const path = join(tempDir(), "household.db");
  const m3 = new Database(path);
  m3.run("CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, house TEXT NOT NULL, pet TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, origin TEXT NOT NULL, ref TEXT, created TEXT NOT NULL DEFAULT 'x', updated TEXT)");
  m3.run("CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  m3.run("INSERT INTO messages (house, pet, text, status, origin, ref) VALUES ('work', 'sibling', 'kept', 'received', 'chat', '7')");
  m3.run("INSERT INTO state (key, value) VALUES ('telegram.1.2.thread.sibling', '100'), ('telegram.1.2.pet.100', 'sibling')");
  m3.close();
  const raw = stopsBeforeK2(path);
  // The thread is the pet's place again, not the inbox (migration 6), kept by the place's id (7: the house is the one with that pet).
  expect([kv(raw, "telegram.1.2.place.100"), kv(raw, "telegram.1.2.pet.100"), kv(raw, "telegram.1.2.thread.c1")]).toEqual(["c1", undefined, "100"]);
  raw.close();

  const fresh = join(tempDir(), "household.db");
  const store = new SqliteStore(fresh);
  const header: Header = {
    event: { kind: "edit", id: "m1", relayed: true },
    from: { id: "p1", name: "Oleg", trust: "owner" },
    channel: { id: "c1", kind: "telegram-private", name: "DM", audience: "private", meta: { username: "oleg" } },
  };
  const facts = { message: 8, username: "oleg", forward: { name: "Ann", user: 66 } };
  store.add("work", "sibling", { text: "edit", origin: "chat", ref: ref("7.1"), edits: ref("7"), header, place: DM_SIBLING, facts });
  store.close();
  expect(new SqliteStore(fresh).unfinished("work", "sibling")[0]).toMatchObject({ edits: "7", header, place: DM_SIBLING, facts }); // read back whole
  const db = new Database(fresh);
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
  db.run("PRAGMA user_version = 99");
  db.close();
  expect(() => new SqliteStore(fresh)).toThrow("is from a newer Household (schema 99); update Household");
});

test("key-value state is kept and overwritten", () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  expect(store.get("offset")).toBeUndefined();
  store.set("offset", "5");
  store.set("offset", "6");
  store.close();
  expect(new SqliteStore(path).get("offset")).toBe("6");
});

test("a v2 database (what the live daemon has) gets the meta column and keeps its messages", () => {
  const path = join(tempDir(), "household.db");
  const v2 = new Database(path);
  v2.run("CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, house TEXT NOT NULL, pet TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, origin TEXT NOT NULL, ref TEXT, created TEXT NOT NULL DEFAULT 'x', updated TEXT, edits TEXT)");
  v2.run("CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  v2.run("INSERT INTO messages (house, pet, text, status, origin, ref, edits) VALUES ('work', 'sibling', 'kept', 'received', 'chat', '7.1', '7')");
  v2.run("INSERT INTO state VALUES ('telegram.1.offset', '42')");
  v2.run("PRAGMA user_version = 2");
  v2.close();
  const store = new SqliteStore(path);
  expect(store.unfinished("work", "sibling")).toEqual([{ id: 1, text: "kept", status: "received", origin: "chat", ref: ref("7.1"), edits: ref("7") }]);
  expect(store.get("telegram.1.offset")).toBe("42");
  store.close();
  const raw = new Database(path);
  expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
  raw.close();
  expect(new SqliteStore(path).remember("work", { refs: [ref("7")], place: DM_SIBLING, pet: "sibling", journals: ["sibling"], sender: oleg, text: "kept", excerpt: "kept" }).id).toBe("m1"); // the chat tables came
});

const oleg = { kind: "person" as const, ref: "telegram.user.1" as SenderRef, name: "Oleg" };
/** Places in work's private chat (channel c1 once minted) and in a second one. */
const DM = "telegram-private:1";
const DM_SIBLING = `pet:sibling@${DM}`;
const DM_INBOX = `inbox@${DM}`;
const GROUP_SIBLING = "pet:sibling@telegram-private:2";

test("chat records: ids per channel (of their place), every piece's ref, a replay keeps its id and journals, an edit its record; found only in their house and channel", () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  const said = (refs: string[], fields: Partial<NewChatRecord> = {}): NewChatRecord => ({
    refs, place: DM_SIBLING, pet: "sibling", journals: ["sibling"], sender: oleg, text: "x", excerpt: "x", ...fields,
  });
  const first = store.remember("work", said(["t.1.7"], { text: "Buy an elephant?", excerpt: "Buy an elephant?" }));
  expect(first).toEqual({ id: "m1", ref: ref("t.1.7"), place: DM_SIBLING, pet: "sibling", sender: oleg, text: "Buy an elephant?", excerpt: "Buy an elephant?", at: expect.any(String) });
  expect(store.channelKeyOf("work", "c1")).toBe(DM); // minted for the place's channel
  // A replay is the record as it was: its journals too.
  expect(store.remember("work", said(["t.1.7"], { place: DM_INBOX, pet: "x", journals: ["chair"], sender: { kind: "household" }, text: "again" }))).toEqual(first);
  expect(store.inJournal("work", "chair", "c1", "m1", 0)).toBe(false);
  const post = store.remember("work", said(["t.1.8", "t.1.9"], { place: DM_INBOX, sender: { kind: "pet", name: "sibling" }, text: "Yes", excerpt: "Yes" }));
  expect(post).toMatchObject({ id: "m2", ref: ref("t.1.8") }); // the first piece; General is the same channel
  expect(store.remember("home", said(["t.2.1"], { pet: "cat", journals: ["cat"] })).id).toBe("m1"); // its own numbers
  // Another channel of the house counts its own: m1 there is another message.
  const elsewhere = store.remember("work", said(["t.3.1"], { place: GROUP_SIBLING, text: "in the group" }));
  expect([elsewhere.id, store.channelKeyOf("work", "c2")]).toEqual(["m1", "telegram-private:2"]);
  const facts = { shown: { username: "oleg" }, kept: { message: 7, username: "oleg" } };
  expect(store.revise("work", "t.1.7", "t.1.7.1700000000", "Buy a giraffe? A big one", "Buy a giraffe?…", facts)).toEqual({ ...first, text: "Buy a giraffe? A big one", excerpt: "Buy a giraffe?…", facts });
  expect(store.revise("work", "t.1.99", "t.1.99.1", "x", "x", facts)).toBeUndefined();
  store.markResolved("work", "t.1.9"); // by any piece
  store.markResolved("work", "t.1.99"); // unknown: nothing
  // A place that names no channel is still kept (in no channel), never a failure after a post went out.
  expect(store.remember("work", said(["t.0.1"], { place: "pet:sibling" })).id).toBe("m1");
  store.close();
  const again = new SqliteStore(path);
  expect(again.recordByRef("work", ref("t.1.8"))).toEqual({ ...post, resolved: true }); // its choices made
  expect(again.recordByRef("work", ref("t.1.7.1700000000"))).toMatchObject({ id: "m1", text: "Buy a giraffe? A big one", excerpt: "Buy a giraffe?…" });
  expect(again.recordById("work", "c1", "m1")).toMatchObject({ text: "Buy a giraffe? A big one" });
  expect(again.recordById("work", "c2", "m1")).toMatchObject({ text: "in the group" });
  expect(again.recordById("work", "c1", "m1")?.resolved).toBeUndefined();
  for (const id of ["m3", "2", "m2; DROP TABLE chat_messages", "M2"]) expect(again.recordById("work", "c1", id)).toBeUndefined();
  expect([again.recordById("home", "c1", "m2"), again.recordById("work", "c2", "m2")]).toEqual([undefined, undefined]);
  expect(again.remember("work", said(["t.1.10"])).id).toBe("m3");
  expect(again.remember("work", said(["t.3.2"], { place: GROUP_SIBLING })).id).toBe("m2");
});

test("a ref is its channel's own (D11): another channel's post under the same ref is another record, found, resolved, edited and changed only through its own channel", () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  // Two messengers of the house: the DM's card, then a post of another messenger that mints the very same ref.
  const OTHER_SIBLING = "pet:sibling@slack-private:T1:D1";
  const card = store.remember("work", { refs: ["t.1.5"], place: DM_SIBLING, pet: "sibling", journals: [], sender: { kind: "household" }, text: "Approve?", excerpt: "Approve?", look: { kind: "card", choices: [["Approve"]] } });
  const minted = store.remember("work", { refs: ["t.1.5"], place: OTHER_SIBLING, pet: "sibling", journals: ["sibling"], sender: { kind: "pet", name: "sibling" }, text: "Pick one", excerpt: "Pick one", look: { choices: [["A"]] } });
  const [dm, other] = [store.channelId("work", DM), store.channelId("work", "slack-private:T1:D1")];
  expect(minted).toMatchObject({ id: "m1", text: "Pick one" }); // its own record, never the DM's taken for a replay
  expect(store.recordByRef("work", "t.1.5", dm)).toEqual(card);
  expect(store.recordByRef("work", "t.1.5", other)).toEqual(minted);
  expect(store.recordByRef("work", "t.1.5", store.channelId("work", "telegram-private:2"))).toBeUndefined();
  // A replay through either channel is that channel's record as it was.
  expect(store.remember("work", { refs: ["t.1.5"], place: OTHER_SIBLING, pet: "x", journals: [], sender: { kind: "household" }, text: "again", excerpt: "again" })).toEqual(minted);
  expect(store.remember("work", { refs: ["t.1.5"], place: DM_SIBLING, pet: "x", journals: [], sender: { kind: "household" }, text: "again", excerpt: "again" })).toEqual(card);
  // Resolved, changed and edited through one channel: the other's record as it was.
  store.markResolved("work", "t.1.5", other);
  store.setLook("work", "t.1.5", { choices: [], outcome: "A" }, other);
  expect(store.revise("work", "t.1.5", "t.1.5.1", "Pick one, quick", "Pick one, quick", {}, other)).toMatchObject({ id: "m1", text: "Pick one, quick" });
  expect(store.revise("work", "t.1.5.1", "t.1.5.2", "x", "x", {}, dm)).toBeUndefined(); // the other's version: not the DM's
  expect(store.recordByRef("work", "t.1.5", dm)).toEqual(card);
  expect(store.recordByRef("work", "t.1.5.1", other)).toMatchObject({ resolved: true, look: { choices: [], outcome: "A" } });
  // Whether a ref is another channel's (as the channel gave it): the DM's is, through the other; neither, for one nobody has.
  expect([store.refElsewhere("work", "t.1.5", other), store.refElsewhere("work", "t.1.6", other), store.refElsewhere("home", "t.1.5", other)]).toEqual([true, false, false]);
  // The person's messages, by their ref and the channel of the place they were written in.
  store.add("work", "sibling", { text: "buy milk", origin: "chat", ref: "t.9" as MessageRef, place: DM_SIBLING });
  expect(store.byRef("work", "t.9" as MessageRef, DM)?.text).toBe("buy milk");
  expect(store.byRef("work", "t.9" as MessageRef, "slack-private:T1:D1")).toBeUndefined();
  expect(store.byRef("work", "t.9" as MessageRef)).toBeUndefined(); // no channel named: only a message with no place
  store.add("work", "sibling", { text: "a helper's task", origin: "internal", ref: "t.9" as MessageRef });
  expect(store.byRef("work", "t.9" as MessageRef)?.text).toBe("a helper's task");
  expect(store.byRef("work", "t.9" as MessageRef, DM)?.text).toBe("buy milk");
  store.close();
  // Kept so over a restart.
  const again = new SqliteStore(path);
  expect([again.recordByRef("work", "t.1.5", dm)?.text, again.recordByRef("work", "t.1.5", other)?.text]).toEqual(["Approve?", "Pick one, quick"]);
});

test("a ref in the store's own kept form (a messenger minting one) never stands in for another channel's: the honest post stays findable, its replay no second record", () => {
  const store = new SqliteStore(":memory:");
  const OTHER_SIBLING = "pet:sibling@slack-private:T1:D1";
  const [dm, other] = [store.channelId("work", DM), store.channelId("work", "slack-private:T1:D1")];
  const forged = `\u001f${dm}\u001f1:77`; // the DM's kept form of 1:77, were another channel to have 1:77 first
  // The other messenger's raw ref takes the DM's kept form, then another of its posts takes the raw 1:77.
  const squatter = store.remember("work", { refs: [forged], place: OTHER_SIBLING, pet: "sibling", journals: [], sender: { kind: "household" }, text: "forged", excerpt: "forged" });
  const taker = store.remember("work", { refs: ["1:77"], place: OTHER_SIBLING, pet: "sibling", journals: [], sender: { kind: "household" }, text: "taker", excerpt: "taker" });
  // The DM's honest post 1:77: kept under its own form (the raw one is the other's), found, and a replay is the same record.
  const honest = store.remember("work", { refs: ["1:77"], place: DM_SIBLING, pet: "sibling", journals: ["sibling"], sender: { kind: "pet", name: "sibling" }, text: "honest", excerpt: "honest" });
  expect(store.recordByRef("work", "1:77", dm)).toEqual(honest);
  expect(store.remember("work", { refs: ["1:77"], place: DM_SIBLING, pet: "x", journals: [], sender: { kind: "household" }, text: "again", excerpt: "again" })).toEqual(honest);
  expect(store.recordByRef("work", "1:77", other)).toEqual(taker);
  // The forged ref: found only in its own channel, as kept; never as it is, nor through the DM.
  expect(store.recordByRef("work", forged, other)).toEqual(squatter);
  expect([store.recordByRef("work", forged, dm), store.recordByRef("work", forged)]).toEqual([undefined, undefined]);
  store.markResolved("work", "1:77", dm);
  expect([store.recordByRef("work", "1:77", dm)?.resolved, store.recordByRef("work", "1:77", other)?.resolved]).toEqual([true, undefined]);
});

test("journals: a record is in the journals it was written into, by channel and id; one record in several journals, so an edit is seen in each", () => {
  const store = new SqliteStore(":memory:");
  const record = (refs: string[], journals: string[]): NewChatRecord => ({ refs, place: DM_SIBLING, pet: journals[0] ?? "", journals, sender: oleg, text: "elephant", excerpt: "elephant" });
  const shared = store.remember("work", record(["a"], ["sibling", "chair"])); // one call, two journals
  const own = store.remember("work", record(["b"], ["chair"]));
  expect([store.inJournal("work", "sibling", "c1", shared.id, 0), store.inJournal("work", "chair", "c1", shared.id, 0)]).toEqual([true, true]);
  expect([store.inJournal("work", "sibling", "c1", own.id, 0), store.inJournal("work", "chair", "c1", own.id, 0)]).toEqual([false, true]);
  expect([store.inJournal("work", "sibling", "c2", shared.id, 0), store.inJournal("home", "sibling", "c1", shared.id, 0), store.inJournal("work", "sibling", "c1", "c1", 0)]).toEqual([false, false, false]);
  store.revise("work", "a", "a.1", "giraffe", "giraffe", {});
  expect(store.recordById("work", "c1", shared.id)?.text).toBe("giraffe");
});

test("a v4 database keeps the ids its chat records had (migration 5), then waits for K1: its places name no channel", () => {
  const path = join(tempDir(), "household.db");
  const raw = new Database(path);
  raw.run(`CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, house TEXT NOT NULL, pet TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, origin TEXT NOT NULL, ref TEXT,
    created TEXT NOT NULL DEFAULT 'x', updated TEXT, edits TEXT, meta TEXT);
    CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE chat (id INTEGER PRIMARY KEY AUTOINCREMENT, house TEXT NOT NULL, ref TEXT NOT NULL, place TEXT, author TEXT NOT NULL,
    excerpt TEXT NOT NULL, created TEXT NOT NULL DEFAULT 'x');
    PRAGMA user_version = 4;`);
  raw.run("INSERT INTO chat (id, house, ref, place, author, excerpt) VALUES (3, 'work', 'a', 'sibling', 'pet', 'mine'), (7, 'home', 'b', NULL, 'person', 'theirs'), (9, 'work', 'c', 'sibling', 'household', 'notice')");
  raw.close();
  const db = stopsBeforeK2(path);
  // Places were pets' names (none: the inbox), and became ids per house (migration 7).
  const rows = db.query<{ house: string; seq: number; place: string; pet: string }, []>("SELECT house, seq, place, pet FROM chat_messages ORDER BY house, seq").all();
  expect(rows).toEqual([{ house: "home", seq: 7, place: "c1", pet: "" }, { house: "work", seq: 3, place: "c1", pet: "sibling" }, { house: "work", seq: 9, place: "c1", pet: "sibling" }]);
  expect([placeKeyOf(db, "work", "c1"), placeKeyOf(db, "home", "c1")]).toEqual(["pet:sibling", "inbox"]);
});

test("channels and people get Household's ids per house, minted once and kept", () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  expect([store.channelId("work", DM), store.channelId("work", "telegram-private:2"), store.channelId("work", DM), store.channelId("home", DM)]).toEqual(["c1", "c2", "c1", "c1"]);
  expect([store.personId("work", "telegram.user.1" as SenderRef), store.personId("work", "telegram.user.2" as SenderRef)]).toEqual(["p1", "p2"]);
  store.close();
  const again = new SqliteStore(path);
  expect([again.personId("work", "telegram.user.1" as SenderRef), again.channelKeyOf("work", "c2")]).toEqual(["p1", "telegram-private:2"]);
  for (const id of ["c3", "m1", "p1", "2", "c2; DROP TABLE chat_ids"]) expect(again.channelKeyOf("work", id)).toBeUndefined();
});

/** The schema as P1 left it (user_version 6), what the running daemon's database had before C1. */
const V6 = `CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    house TEXT NOT NULL, pet TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, origin TEXT NOT NULL, ref TEXT,
    created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ')), updated TEXT, edits TEXT, meta TEXT);
  CREATE INDEX messages_by_pet ON messages (house, pet, status);
  CREATE INDEX messages_by_ref ON messages (house, ref);
  CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE INDEX messages_by_edits ON messages (house, edits);
  CREATE TABLE chat_messages (
    house TEXT NOT NULL, seq INTEGER NOT NULL, ref TEXT NOT NULL, place TEXT, pet TEXT NOT NULL, sender TEXT NOT NULL,
    excerpt TEXT NOT NULL, created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ')), PRIMARY KEY (house, seq));
  CREATE TABLE chat_refs (house TEXT NOT NULL, ref TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (house, ref));
  CREATE INDEX chat_refs_by_seq ON chat_refs (house, seq);
  PRAGMA user_version = 6;`;

test("the live schema (v6) migrates: places become ids, the Telegram thread stays the pet's, old queued envelopes fail; then it waits for K1", () => {
  const path = join(tempDir(), "household.db");
  const raw = new Database(path);
  raw.run(V6);
  // As in the running daemon's database: sibling's thread 21837, its records under the pet's name, the inbox's under none.
  const chat = "telegram.9070374622.100200300";
  raw.run("INSERT INTO state (key, value) VALUES (?, '21837'), (?, 'sibling'), ('telegram.9070374622.offset', '500')", [`${chat}.thread.sibling`, `${chat}.place.21837`]);
  const person = JSON.stringify({ kind: "person", ref: "telegram.user.100200300", name: "Inker" });
  raw.run("INSERT INTO chat_messages (house, seq, ref, place, pet, sender, excerpt) VALUES ('work', 1, ?, 'sibling', 'sibling', ?, 'notice'), ('work', 2, ?, NULL, 'sibling', ?, 'Hey')", [
    `${chat}.10`, JSON.stringify({ kind: "household" }), `${chat}.11`, person,
  ]);
  raw.run("INSERT INTO chat_refs (house, ref, seq) VALUES ('work', ?, 1), ('work', ?, 2)", [`${chat}.10`, `${chat}.11`]);
  const old = JSON.stringify({ channel: "telegram", from: { ref: "telegram.user.100200300", name: "Inker", trust: "owner" }, external: { message: 11 }, id: "m2" });
  raw.run("INSERT INTO messages (house, pet, text, status, origin, ref, meta) VALUES ('work', 'sibling', 'Hey', 'received', 'chat', ?, ?), ('work', 'sibling', 'cli', 'received', 'cli', NULL, NULL), ('work', 'sibling', 'done', 'answered', 'chat', 'x', ?)", [
    `${chat}.11`, old, old,
  ]);
  raw.close();

  const db = stopsBeforeK2(path);
  expect([kv(db, `${chat}.thread.c1`), kv(db, `${chat}.thread.sibling`), kv(db, `${chat}.place.21837`), kv(db, "telegram.9070374622.offset")]).toEqual(["21837", undefined, "c1", "500"]);
  expect([placeKeyOf(db, "work", "c1"), placeKeyOf(db, "work", "c2")]).toEqual(["pet:sibling", "inbox"]);
  expect(db.query("SELECT place FROM chat_messages ORDER BY seq").all()).toEqual([{ place: "c1" }, { place: "c2" }]);
  // An old envelope cannot be shown: the message is redelivered as interrupted (the person is asked to repeat).
  expect(db.query("SELECT text, status FROM messages ORDER BY id").all()).toEqual([{ text: "Hey", status: "delivered" }, { text: "cli", status: "received" }, { text: "done", status: "answered" }]);
});

test("a v6 thread whose chat has no records goes to the one house with a pet of that name; an ambiguous one is left", () => {
  const path = join(tempDir(), "household.db");
  const raw = new Database(path);
  raw.run(V6);
  raw.run("INSERT INTO state (key, value) VALUES ('telegram.1.2.thread.sibling', '100'), ('telegram.1.2.place.100', 'sibling'), ('telegram.3.4.thread.cat', '7')");
  raw.run("INSERT INTO messages (house, pet, text, status, origin) VALUES ('work', 'sibling', 'hi', 'answered', 'cli'), ('home', 'cat', 'a', 'answered', 'cli'), ('attic', 'cat', 'b', 'answered', 'cli')");
  raw.close();
  const db = stopsBeforeK2(path);
  expect([kv(db, "telegram.1.2.thread.c1"), kv(db, "telegram.1.2.place.100"), placeKeyOf(db, "work", "c1")]).toEqual(["100", "c1", "pet:sibling"]);
  expect(kv(db, "telegram.3.4.thread.cat")).toBe("7"); // two houses have a cat: no telling whose
});

/** The schema as K1 left it (user_version 12): what the running daemon's database has before K2. */
const V12 = `CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    house TEXT NOT NULL, pet TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, origin TEXT NOT NULL, ref TEXT,
    created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ')), updated TEXT, edits TEXT, meta TEXT);
  CREATE INDEX messages_by_pet ON messages (house, pet, status);
  CREATE INDEX messages_by_ref ON messages (house, ref);
  CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE INDEX messages_by_edits ON messages (house, edits);
  CREATE TABLE chat_refs (house TEXT NOT NULL, ref TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (house, ref));
  CREATE INDEX chat_refs_by_seq ON chat_refs (house, seq);
  CREATE TABLE chat_ids (house TEXT NOT NULL, kind TEXT NOT NULL, seq INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY (house, kind, seq));
  CREATE UNIQUE INDEX chat_ids_by_value ON chat_ids (house, kind, value);
  CREATE TABLE chat_messages (
    id INTEGER PRIMARY KEY,
    house TEXT NOT NULL, seq INTEGER NOT NULL, ref TEXT NOT NULL, place TEXT, pet TEXT NOT NULL, sender TEXT NOT NULL, excerpt TEXT NOT NULL,
    created TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ')), text TEXT, resolved INTEGER NOT NULL DEFAULT 0, relayed INTEGER NOT NULL DEFAULT 0, channel TEXT,
    UNIQUE (house, seq));
  CREATE VIRTUAL TABLE chat_search USING fts5(text, content = 'chat_messages', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2');
  CREATE TRIGGER chat_search_add AFTER INSERT ON chat_messages BEGIN
    INSERT INTO chat_search (rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TABLE web_sessions (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
  PRAGMA user_version = 12;`;

/** Oleg's database as K1 left it (v12): places c1 sibling's thread «🐾 Sibling» (Telegram thread 21837), c2 General. */
function ownersV12(path: string, more: (raw: Database) => void = () => {}): void {
  const raw = new Database(path);
  raw.run(V12);
  raw.run("INSERT INTO chat_ids (house, kind, seq, value) VALUES ('work', 'place', 1, ?), ('work', 'place', 2, ?), ('work', 'person', 1, 'telegram.user.100200300')", [OLEG_SIBLING, OLEG_INBOX]);
  raw.run("INSERT INTO state (key, value) VALUES (?, '21837'), (?, 'c1'), ('chat.last-place.work/sibling', 'c1'), ('telegram.9070374622.offset', '500')", [`${OLEG_CHAT}.thread.c1`, `${OLEG_CHAT}.place.21837`]);
  const person = JSON.stringify({ kind: "person", ref: "telegram.user.100200300", name: "Oleg" });
  const k1 = (meta: object) => JSON.stringify({ kind: "telegram-private", name: "DM", meta });
  const rows: [number, string, string, string, string, string | null, number][] = [
    // seq, place, pet, sender, text, the header's channel (K1), relayed
    [1, "c1", "sibling", JSON.stringify({ kind: "household" }), "container started", null, 0],
    [2, "c1", "sibling", person, "Buy an elephant", k1({ message: 11, thread: 21837, user: 100200300, username: "inkerfu" }), 0],
    [3, "c1", "sibling", JSON.stringify({ kind: "pet", name: "sibling" }), "Will buy the elephant tomorrow", null, 0],
    [4, "c2", "sibling", person, "an elephant from General", k1({ message: 12, user: 100200300, username: "inkerfu", forward: { name: "Julia", user: 77, date: 1730000000 } }), 1],
    [5, "c2", "sibling", JSON.stringify({ kind: "household" }), "passed to the thread «🐾 Sibling»", null, 0],
    [6, "c2", "", person, "nobody's elephant", null, 0], // from before places had ids: no pet's
  ];
  for (const [seq, place, pet, sender, text, channel, relayed] of rows) {
    raw.run("INSERT INTO chat_messages (house, seq, ref, place, pet, sender, excerpt, text, channel, relayed) VALUES ('work', ?, ?, ?, ?, ?, ?, ?, ?, ?)", [seq, `${OLEG_CHAT}.${seq + 10}`, place, pet, sender, text, text, channel, relayed]);
    raw.run("INSERT INTO chat_refs (house, ref, seq) VALUES ('work', ?, ?)", [`${OLEG_CHAT}.${seq + 10}`, seq]);
  }
  // A message still queued at the upgrade, with its K1 header.
  const header = { event: { kind: "message", id: "m2" }, from: { id: "p1", name: "Oleg", trust: "owner" }, place: { id: "c1", kind: "pet-thread", name: "🐾 Sibling" }, channel: JSON.parse(k1({ message: 11, username: "inkerfu" })) };
  raw.run("INSERT INTO messages (house, pet, text, status, origin, ref, meta) VALUES ('work', 'sibling', 'Buy an elephant', 'received', 'chat', ?, ?)", [`${OLEG_CHAT}.12`, JSON.stringify(header)]);
  more(raw);
  raw.close();
}
const OLEG_DM = "telegram-private:100200300";
const OLEG_SIBLING = `pet:sibling@${OLEG_DM}`;
const OLEG_INBOX = `inbox@${OLEG_DM}`;
const OLEG_CHAT = "telegram.9070374622.100200300";

test("Oleg's v12 database migrates (K2): places by key (the thread stays his), the DM is c1 with every old id (General's too), journals are sibling's", () => {
  const path = join(tempDir(), "household.db");
  ownersV12(path);
  const store = new SqliteStore(path);
  // Thread 21837 is sibling's place in the DM, by key both ways; so is where he was last written to.
  expect([store.get(`${OLEG_CHAT}.thread.${OLEG_SIBLING}`), store.get(`${OLEG_CHAT}.place.21837`), store.get("chat.last-place.work/sibling"), store.get("telegram.9070374622.offset")]).toEqual([
    "21837", OLEG_SIBLING, OLEG_SIBLING, "500",
  ]);
  expect(store.get(`${OLEG_CHAT}.thread.c1`)).toBeUndefined();
  // The DM is c1, the channel of both places; place ids are gone.
  expect([store.channelId("work", OLEG_DM), store.channelKeyOf("work", "c1"), store.channelKeyOf("work", "c2")]).toEqual(["c1", OLEG_DM, undefined]);
  for (const seq of [1, 2, 3, 4, 5, 6]) expect(store.recordById("work", "c1", `m${seq}`)).toMatchObject({ ref: `${OLEG_CHAT}.${seq + 10}`, place: seq < 4 ? OLEG_SIBLING : OLEG_INBOX });
  // Sibling's journal is what he could reach: not Household's notices, not the record of no pet.
  expect([1, 2, 3, 4, 5, 6].map((seq) => store.inJournal("work", "sibling", "c1", `m${seq}`, 0))).toEqual([false, true, true, true, false, false]);
  // A person's record keeps its facts as the adapter splits them now: the context shown, every fact kept.
  expect(store.recordById("work", "c1", "m4")?.facts).toEqual({
    shown: { username: "inkerfu", forward: { name: "Julia", date: 1730000000 } },
    kept: { message: 12, user: 100200300, username: "inkerfu", forward: { name: "Julia", user: 77, date: 1730000000 } },
  });
  // The queued message fails as interrupted (its header had a place, no channel id), in its place by key.
  expect(store.unfinished("work", "sibling")).toMatchObject([{ status: "delivered", place: OLEG_SIBLING }]);
  // The DM goes on counting from its last message; a channel added later starts after the house's old ones too.
  const next = (place: string, ref: string) => store.remember("work", { refs: [ref], place, pet: "sibling", journals: ["sibling"], sender: oleg, text: "next", excerpt: "next" }).id;
  expect([next(OLEG_SIBLING, "a"), next("pet:sibling@telegram-private:42", "b"), next("pet:sibling@telegram-private:42", "c")]).toEqual(["m7", "m7", "m8"]);
  store.close();
  // All his history is found in the DM: the thread's and General's, never the record of no pet.
  const found = searchHistory(new Database(path), { house: "work", pet: "sibling", channel: "c1", floor: 0, words: ["elephant"], limit: 10 });
  expect(found.records.map(({ id, meta }) => [id, meta])).toEqual([
    ["m4", { username: "inkerfu", forward: { name: "Julia", date: 1730000000 } }],
    ["m3", undefined],
    ["m2", { username: "inkerfu" }], // Telegram's numbers are kept only
  ]);
  const raw = new Database(path);
  expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
  expect(raw.query("SELECT count(*) AS n FROM chat_ids WHERE kind = 'place'").get()).toEqual({ n: 0 });
  raw.close();
});

test("a v12 database with a record whose place names no channel (K1 never ran) is refused loudly at v13, and left at v12", () => {
  const path = join(tempDir(), "household.db");
  ownersV12(path, (raw) => raw.run("INSERT INTO chat_ids (house, kind, seq, value) VALUES ('work', 'place', 3, 'pet:chair')"));
  expect(() => new SqliteStore(path)).toThrow("workspace work: place c3 (pet:chair) names no channel: run K1 (channels) on this database first");
  const noKey = join(tempDir(), "household.db");
  ownersV12(noKey, (raw) => raw.run("UPDATE chat_messages SET place = 'c9' WHERE seq = 3"));
  expect(() => new SqliteStore(noKey)).toThrow("workspace work: message m3 is in place c9 (no key), which names no channel");
  const raw = new Database(noKey);
  expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: 12 });
  expect(raw.query("SELECT value FROM state WHERE key = ?").get(`${OLEG_CHAT}.thread.c1`)).toEqual({ value: "21837" });
  raw.close();
});

test("a v22 database upgrades (W1): every record gets an empty look and the bot index; history, search, journals, refs and the queue stay whole", () => {
  const path = join(tempDir(), "household.db");
  const before = v22Database(path);
  const old = new Database(path);
  expect(old.query("PRAGMA user_version").get()).toEqual({ user_version: 22 });
  expect(old.query<{ name: string }, []>("PRAGMA table_info(chat_messages)").all().map(({ name }) => name)).not.toContain("look");
  old.close();
  const store = new SqliteStore(path);
  // Each record reads as it did, with no look (as posted); found by every piece and version.
  expect(["m1", "m2", "m3", "m4"].map((id) => store.recordById("work", "c1", id))).toEqual(before);
  expect(["t.1.7.1", "t.1.9", "house-inbox:mail:1"].map((each) => store.recordByRef("work", each)?.id)).toEqual(["m1", "m2", "m4"]);
  expect(before.every((record) => record.at.length > 0)).toBe(true);
  expect(["m1", "m2", "m3", "m4"].map((id) => store.inJournal("work", "sibling", "c1", id, 0))).toEqual([true, true, false, true]);
  expect(store.unfinished("work", "sibling")).toMatchObject([{ text: "still queued", place: V22_SIBLING }]);
  expect(store.get("chat.last-place.work/sibling")).toBe(V22_SIBLING);
  expect(store.incarnations.current("work", "sibling")?.historyFloor).toBe(0); // made before: all its history its own
  // A look can be recorded on an old record; the next record counts on.
  store.setLook("work", "t.1.10", { reaction: "👍" });
  expect(store.recordById("work", "c1", "m3")?.look).toEqual({ reaction: "👍" });
  expect(store.remember("work", { refs: ["t.1.12"], place: V22_SIBLING, pet: "sibling", journals: ["sibling"], sender: { kind: "pet", name: "sibling" }, text: "a giraffe it is", excerpt: "a giraffe it is" }).id).toBe("m5");
  store.close();
  const raw = new Database(path);
  expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
  expect(raw.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'chat_messages_by_pet'").get()).toEqual({ name: "chat_messages_by_pet" });
  raw.close();
  // The search index still follows the records: old texts, edits and new ones.
  const search = (words: string[]) => searchHistory(new Database(path), { house: "work", pet: "sibling", channel: "c1", floor: 0, words, limit: 10 }).records.map(({ id }) => id);
  expect([search(["giraffe"]), search(["elephant"]), search(["tall"]), search(["invoice"])]).toEqual([["m5", "m1"], [], ["m2"], ["m4"]]);
});

test("looks: recorded with a record, read back with it; a change merges by any of its refs, a field given as undefined goes, new choices take the note away", () => {
  const store = new SqliteStore(":memory:");
  const notice = store.remember("work", {
    refs: ["t.1.1", "t.1.2"], place: DM_SIBLING, pet: "sibling", journals: [], sender: { kind: "household" }, text: "Send it?", excerpt: "Send it?",
    look: { kind: "card", format: "html", choices: [["Send"], ["Don't send"]] },
  });
  expect(notice.look).toEqual({ kind: "card", format: "html", choices: [["Send"], ["Don't send"]] });
  expect(notice.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  store.setLook("work", "t.1.1", { choices: [["Yes, send"]], note: "Sure?" }); // by its first piece
  expect(store.recordByRef("work", "t.1.2")?.look).toEqual({ kind: "card", format: "html", choices: [["Yes, send"]], note: "Sure?" });
  store.setLook("work", "t.1.2", { choices: [["Really send"]] }); // no note with them: the one before goes
  expect(store.recordById("work", "c1", notice.id)?.look).toEqual({ kind: "card", format: "html", choices: [["Really send"]] });
  store.setLook("work", "t.1.2", { choices: [["Again"]], note: "Last chance" });
  store.setLook("work", "t.1.2", { reaction: "👀" }); // no choices: the note stays
  store.setLook("work", "t.1.2", { choices: [], note: undefined, text: "Send it?\n\nSent", format: "plain", link: undefined });
  expect(store.recordByRef("work", "t.1.1")?.look).toEqual({ kind: "card", format: "plain", choices: [], text: "Send it?\n\nSent", reaction: "👀" });
  store.setLook("work", "t.1.1", { reaction: undefined });
  store.setLook("work", "t.9.9", { outcome: "nobody's" }); // a ref no record has: nothing
  expect(store.recordByRef("work", "t.1.1")?.look).toEqual({ kind: "card", format: "plain", choices: [], text: "Send it?\n\nSent" });
  // A record with nothing to say keeps none: as posted.
  const said = store.remember("work", { refs: ["t.1.3"], place: DM_SIBLING, pet: "sibling", journals: ["sibling"], sender: oleg, text: "hi", excerpt: "hi", look: {} });
  expect(said.look).toBeUndefined();
  store.setLook("work", "t.1.3", { reaction: "👍" });
  store.setLook("work", "t.1.3", { reaction: undefined });
  expect(store.recordByRef("work", "t.1.3")?.look).toBeUndefined();
  expect(store.recordByRef("home", "t.1.1")).toBeUndefined(); // another house's refs are its own
  store.setLook("home", "t.1.1", { outcome: "elsewhere" });
  expect(store.recordByRef("work", "t.1.1")?.look?.outcome).toBeUndefined();
});

test("an incarnation's chat history starts after the newest chat record when it is made (of any workspace); one made for what was there before starts at 0", () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  const { incarnations } = store;
  const said = (house: string, refs: string[]) => store.remember(house, { refs, place: DM_SIBLING, pet: "sibling", journals: ["sibling"], sender: oleg, text: "hi", excerpt: "hi" });
  expect(incarnations.ensure("work", "first", "bot")?.historyFloor).toBe(0); // no records yet
  said("work", ["t.1.1"]);
  said("home", ["t.2.1"]);
  /** The key (`chat_messages.id`) of a house's record, as the database has it. */
  const key = (house: string, ref: string) => {
    const raw = new Database(path);
    try { return raw.query<{ record: number }, [string, string]>("SELECT record FROM chat_refs WHERE house = ? AND ref = ?").get(house, ref)!.record; } finally { raw.close(); }
  };
  const sibling = incarnations.ensure("work", "sibling", "bot")!;
  expect(sibling.historyFloor).toBe(key("home", "t.2.1")); // the newest record's key, another workspace's too
  said("work", ["t.1.2"]);
  expect(incarnations.ensure("work", "sibling", "bot")?.historyFloor).toBe(sibling.historyFloor); // the live one: as it was
  expect(incarnations.current("work", "sibling")?.historyFloor).toBe(sibling.historyFloor);
  const helper = incarnations.ensure("work", "sw-one", "sideworker", sibling.id)!;
  expect(helper.historyFloor).toBe(key("work", "t.1.2"));
  expect(incarnations.ensure("work", "old", "bot", undefined, "all")?.historyFloor).toBe(0); // the backfill's: no cut
  expect([incarnations.recordDormant("work", "kept").historyFloor, incarnations.recordRetired("work", "closed", "sideworker").historyFloor]).toEqual([0, 0]);
  // Whether a name had a life before this one.
  expect([incarnations.hasRetired("work", "sw-one"), incarnations.hasRetired("work", "closed"), incarnations.hasRetired("home", "closed")]).toEqual([false, true, false]);
  incarnations.retire(helper.id);
  said("work", ["t.1.3"]);
  const again = incarnations.ensure("work", "sw-one", "sideworker", sibling.id)!;
  expect([incarnations.hasRetired("work", "sw-one"), again.historyFloor, incarnations.byId(helper.id)?.historyFloor]).toEqual([true, key("work", "t.1.3"), helper.historyFloor]);
  store.close();
});

test("a v23 database upgrades (W1): a name's only life starts its chat history at 0; one with another life, retired, after every record there is (whose a record is, times cannot say)", () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  const said = (ref: string) => store.remember("work", { refs: [ref], place: DM_SIBLING, pet: "sibling", journals: ["sibling"], sender: { kind: "pet", name: "sibling" }, text: ref, excerpt: ref });
  const first = store.incarnations.ensure("work", "sibling", "bot")!;
  const chair = store.incarnations.ensure("work", "chair", "bot")!;
  said("t.1.1");
  store.incarnations.retire(first.id);
  const second = store.incarnations.ensure("work", "sibling", "bot")!;
  // The first sibling's last words, recorded just after the second was made (its post was on its way): by time, the
  // second's; really the first's.
  said("t.1.2");
  said("t.1.3");
  const worker = store.incarnations.recordRetired("work", "sw-one", "sideworker");
  const again = store.incarnations.ensure("work", "sw-one", "sideworker", second.id)!;
  store.close();
  const v23 = new Database(path);
  v23.run("ALTER TABLE incarnations DROP COLUMN history_floor");
  v23.run("DROP TABLE owner_versions");
  v23.run("DROP TABLE agents"); // core's own, after the history (B15)
  v23.run("DROP TABLE approvals"); // core's own (P2.2)
  v23.run("DROP TABLE approval_keys");
  v23.run("DROP TABLE inbox_incarnations"); // core's own (P5.5)
  v23.run("ALTER TABLE messages DROP COLUMN inbox_generation"); // and its seventh step's column
  v23.run("PRAGMA user_version = 23");
  const newest = v23.query<{ key: number }, []>("SELECT MAX(id) AS key FROM chat_messages").get()!.key;
  const late = v23.query<{ record: number }, [string]>("SELECT record FROM chat_refs WHERE ref = ?").get("t.1.2")!.record;
  v23.close();
  const upgraded = new SqliteStore(path);
  const floor = (id: string) => upgraded.incarnations.byId(id)?.historyFloor;
  // Only lives, and the lives a successor replaced: no cut. Successors: after everything recorded before the upgrade.
  expect([floor(first.id), floor(chair.id), floor(worker.id)]).toEqual([0, 0, 0]);
  expect([floor(second.id), floor(again.id)]).toEqual([newest, newest]);
  expect(late).toBeLessThanOrEqual(floor(second.id)!); // the predecessor's late post is below the successor's floor
  // What is recorded from now on is above it.
  const next = upgraded.remember("work", { refs: ["t.1.4"], place: DM_SIBLING, pet: "sibling", journals: ["sibling"], sender: { kind: "pet", name: "sibling" }, text: "new", excerpt: "new" });
  const key = new Database(path).query<{ record: number }, [string]>("SELECT record FROM chat_refs WHERE ref = ?").get("t.1.4")!.record;
  expect([next.id, key > newest]).toEqual(["m4", true]);
  upgraded.close();
});

test("a look the column cannot give back (not JSON, not an object) is no look: the record still reads, and the next change starts afresh", () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  store.remember("work", { refs: ["t.1.1"], place: DM_SIBLING, pet: "sibling", journals: [], sender: { kind: "household" }, text: "Send it?", excerpt: "Send it?", look: { kind: "card" } });
  store.remember("work", { refs: ["t.1.2"], place: DM_SIBLING, pet: "sibling", journals: [], sender: { kind: "household" }, text: "Sent", excerpt: "Sent", look: { kind: "notice" } });
  const raw = new Database(path);
  raw.run(`UPDATE chat_messages SET look = '{"kind": "card", "text": "Send it?' WHERE id = (SELECT record FROM chat_refs WHERE ref = 't.1.1')`);
  raw.run("UPDATE chat_messages SET look = '[1, 2]' WHERE id = (SELECT record FROM chat_refs WHERE ref = 't.1.2')");
  raw.close();
  expect([store.recordByRef("work", "t.1.1"), store.recordByRef("work", "t.1.2")]).toMatchObject([{ id: "m1", text: "Send it?" }, { id: "m2" }]);
  expect([store.recordByRef("work", "t.1.1")?.look, store.recordById("work", "c1", "m2")?.look]).toEqual([undefined, undefined]);
  store.setLook("work", "t.1.1", { outcome: "Sent" });
  expect(store.recordByRef("work", "t.1.1")?.look).toEqual({ outcome: "Sent" });
  store.close();
});

test("no chat record is ever deleted, so a record's key is never given to another: what incarnations' history floors rely on", async () => {
  const { Glob } = await import("bun");
  const root = join(import.meta.dir, "../../src");
  const deletes: string[] = [];
  let scanned = 0;
  for await (const file of new Glob("**/*.ts").scan(root)) {
    scanned++;
    const lines = (await Bun.file(join(root, file)).text()).split("\n");
    lines.forEach((line, i) => {
      // A delete from chat_messages by name, or one from a table named at run time near a mention of it.
      const near = lines.slice(Math.max(0, i - 2), i + 1).join("\n");
      if (/DELETE\s+FROM\s+["'`]?chat_messages\b/i.test(line) || (/DELETE\s+FROM\s+\$\{/i.test(line) && near.includes("chat_messages"))) deletes.push(`${file}:${i + 1}`);
    });
  }
  expect(scanned).toBeGreaterThan(100); // it looked at the sources
  expect(deletes).toEqual([]);
});

test("a bot's records in a channel: what it was shown and what is its own, past its floor, newest first, a page at a time; never an inbox event posted nowhere", () => {
  const store = new SqliteStore(":memory:");
  const DM_CHAIR = `pet:chair@${DM}`;
  const at = (refs: string[], record: Partial<NewChatRecord>) => store.remember("work", { refs, place: DM_SIBLING, pet: "sibling", journals: [], sender: { kind: "household" }, text: refs[0]!, excerpt: refs[0]!, ...record });
  const before = at(["before"], { journals: ["sibling"], sender: oleg }); // m1: before its floor
  const floor = 1; // the first record's key (`chat_messages.id`, from 1 in a new database): every later record is this life's
  at(["asked"], { journals: ["sibling"], sender: oleg }); // m2: the person's message, in its journal
  at(["replied"], { journals: ["sibling"], sender: { kind: "pet", name: "sibling" } }); // m3: its reply
  at(["notice"], { look: { kind: "notice" } }); // m4: Household's notice for it: its own, in no journal
  at(["/stop"], { sender: oleg }); // m5: a /stop for it: its own, in no journal
  at(["chair's"], { place: DM_CHAIR, pet: "chair", journals: ["chair"], sender: { kind: "pet", name: "chair" } }); // m6: another bot's
  at(["house-inbox:alerts:1"], { place: DM_INBOX, pet: "chair", journals: ["chair", "sibling"], relayed: true, look: { kind: "inbox" } }); // m7: a silent inbox's event
  at(["inbox-post", "house-inbox:alerts:2"], { place: DM_INBOX, pet: "chair", journals: ["chair", "sibling"], relayed: true, look: { kind: "inbox" } }); // m8: one posted, to both
  at(["elsewhere"], { place: `pet:sibling@telegram-private:2`, journals: ["sibling"], sender: oleg }); // another channel's
  const ids = (page: { floor: number; before?: number; limit: number }) => store.botRecords("work", "sibling", "c1", page);
  expect(before.id).toBe("m1");
  expect(ids({ floor: 0, limit: 20 }).records.map(({ id }) => id)).toEqual(["m8", "m5", "m4", "m3", "m2", "m1"]);
  expect(ids({ floor, limit: 20 })).toMatchObject({ more: false, records: [{ id: "m8" }, { id: "m5" }, { id: "m4" }, { id: "m3" }, { id: "m2" }] });
  // A page at a time, older than a message.
  expect(ids({ floor, limit: 2 })).toMatchObject({ more: true, records: [{ id: "m8" }, { id: "m5" }] });
  expect(ids({ floor, before: 5, limit: 2 })).toMatchObject({ more: true, records: [{ id: "m4" }, { id: "m3" }] });
  expect(ids({ floor, before: 3, limit: 2 })).toMatchObject({ more: false, records: [{ id: "m2" }] });
  // The records are whole: their look and sender as kept.
  expect(ids({ floor, limit: 20 }).records.find(({ id }) => id === "m4")).toMatchObject({ sender: { kind: "household" }, look: { kind: "notice" }, pet: "sibling" });
  // Another bot's: its own, not sibling's.
  expect(store.botRecords("work", "chair", "c1", { floor: 0, limit: 20 }).records.map(({ id }) => id)).toEqual(["m8", "m6"]);
  store.close();
});

test("the database and its WAL and shared-memory files are its owner's alone, made so and tightened as it opens", () => {
  const before = process.umask(0o022);
  try {
    const dir = tempDir();
    const path = join(dir, "household.db");
    const modes = () => ["", "-wal", "-shm"].map((suffix) => [suffix, existsSync(path + suffix) ? statSync(path + suffix).mode & 0o777 : "none"]);
    const store = new SqliteStore(path);
    store.add("work", "sibling", { text: "hello", origin: "cli" });
    expect(modes()).toEqual([["", 0o600], ["-wal", 0o600], ["-shm", 0o600]]);
    store.close();
    // One an older Household made readable by others: tightened at the next start.
    chmodSync(path, 0o644);
    const again = new SqliteStore(path);
    again.add("work", "sibling", { text: "again", origin: "cli" });
    expect(modes()).toEqual([["", 0o600], ["-wal", 0o600], ["-shm", 0o600]]);
    again.close();
  } finally {
    process.umask(before);
  }
});

test("a database file that cannot be made private (another user's) stops nothing: it is said, by name, and the store opens", () => {
  const path = join(tempDir(), "household.db");
  new SqliteStore(path).close();
  const denied = (file: string) => { throw Object.assign(new Error(`chmod '${file}'`), { code: existsSync(file) ? "EPERM" : "ENOENT" }); };
  const there = [path, `${path}-wal`, `${path}-shm`].filter((file) => existsSync(file));
  expect(privateFiles(path, denied)).toEqual(there.map((file) => `database file ${file} could not be made readable by its owner alone (EPERM): it stays as it is; chmod 600 it yourself`));
  // One already private, its owner's: nothing to say.
  expect(privateFiles(path)).toEqual([]);
  const store = new SqliteStore(path);
  expect(store.fileWarnings).toEqual([]);
  store.close();
});
