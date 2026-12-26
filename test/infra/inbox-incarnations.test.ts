import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { INBOX_HOST_MIGRATIONS, INBOX_HOST_OWNER } from "../../src/infra/inbox-host-store";
import { CORE_OWNER, MigrationRegistry } from "../../src/infra/migration-registry";
import { CORE_MIGRATIONS, coreMigrations } from "../../src/infra/sqlite-schema";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { connectorHostMigrations } from "../../src/infra/connector-binding-store";
import { pluginHostMigrations } from "../../src/infra/plugin-store";
import { sourceHostMigrations } from "../../src/infra/source-house-store";
import { tempDir } from "../helpers";

const KEY = (house: string, inbox: string) => `house.inboxes.v1.${house}/${inbox}`;

test("the inbox owner's first step gives every inbox with a polling state kept an incarnation, in key order, each keeping the event ids it had (P5.5)", () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  for (const key of [KEY("work", "mail"), KEY("home", "feed"), "house.inboxes.v1.broken", "inboxes.renames.v1", KEY("work", "a/b")]) db.run("INSERT INTO state (key, value) VALUES (?, '{}')", [key]);
  db.run(INBOX_HOST_MIGRATIONS[0]!);
  expect(db.query("SELECT generation, house, inbox, legacy_ids FROM inbox_incarnations ORDER BY generation").all()).toEqual([
    { generation: 1, house: "home", inbox: "feed", legacy_ids: 1 }, { generation: 2, house: "work", inbox: "a/b", legacy_ids: 1 }, { generation: 3, house: "work", inbox: "mail", legacy_ids: 1 },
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

test("an inbox made through Household withdraws its id's events with no generation not finished yet, waiting or given and unanswered; one that goes on takes them at a start (P5.5)", () => {
  const store = new SqliteStore(":memory:");
  const add = (inbox: string, status: "received" | "delivered" | "answered" = "received") => store.add("work", "alice", { text: inbox, origin: "inbox", ref: `house-inbox:${inbox}:e-${status}:alice` as never }, status);
  // Going on: a start's sweep gives them its live generation (not the answered one); a first generation alone takes nothing.
  const [waiting, given, answered] = [add("kept"), add("kept", "delivered"), add("kept", "answered")];
  const generation = store.ensureInboxGeneration("work", "kept");
  expect([waiting, given, answered].map((message) => store.messageInboxGeneration(message.id))).toEqual([undefined, undefined, undefined]);
  expect(store.adoptLegacyInboxEvents("work", "kept", generation)).toBe(2);
  expect([waiting, given, answered].map((message) => store.messageInboxGeneration(message.id))).toEqual([generation, generation, undefined]);
  // Made through Household: both unfinished ones withdrawn, the answered one as it was, nothing taken.
  const [oldWaiting, oldGiven, oldAnswered] = [add("made"), add("made", "delivered"), add("made", "answered")];
  const made = store.newInboxGeneration("work", "made").generation;
  expect([oldWaiting, oldGiven, oldAnswered].map((message) => store.byRef("work", message.ref!)?.status)).toEqual(["rejected", "rejected", "answered"]);
  expect(store.adoptLegacyInboxEvents("work", "made", made)).toBe(0);
  store.close();
});

test("a database this Household wrote opens in v0.24 and v0.23 (core at their five steps; the inbox owner unknown to them), and comes back up again (P5.5)", () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  const generation = store.ensureInboxGeneration("work", "feed");
  store.add("work", "alice", { text: "of feed", origin: "inbox", ref: "house-inbox:feed:e1:alice" as never, inboxGeneration: generation });
  store.close();
  expect(CORE_MIGRATIONS.length).toBe(5);
  // v0.24 and v0.23: core's five steps, and the optional owners they knew (the inbox owner none of them).
  const core = { owner: CORE_OWNER, migrations: CORE_MIGRATIONS.slice(0, 5), required: true as const };
  for (const older of [() => new MigrationRegistry([core, pluginHostMigrations(), connectorHostMigrations(), sourceHostMigrations()]), () => new MigrationRegistry([core, pluginHostMigrations(), sourceHostMigrations()])]) {
    const opened = new SqliteStore(path, older());
    expect(opened.dataProblems).toEqual([]);
    // What it queues for a bot meanwhile has no generation.
    opened.add("work", "alice", { text: "queued by the older one", origin: "inbox", ref: `house-inbox:feed:e${Math.random()}:alice` as never });
    opened.close();
  }
  const again = new SqliteStore(path);
  expect([again.dataProblems, again.inboxesProblem(), again.inboxGeneration("work", "feed")]).toEqual([[], undefined, generation]);
  const legacy = again.unfinished("work", "alice").filter((message) => again.messageInboxGeneration(message.id) === undefined);
  expect(legacy).toHaveLength(2);
  // Back up: a start's sweep gives them the live generation (`HouseInboxes.adoptLegacy`), so none is dropped.
  expect(again.adoptLegacyInboxEvents("work", "feed", generation)).toBe(2);
  again.close();
});

test("the inbox owner's steps failing leave inboxes unavailable, with words; the database still opens (P5.5)", () => {
  const store = new SqliteStore(":memory:", new MigrationRegistry([coreMigrations(), { owner: INBOX_HOST_OWNER, migrations: [() => { throw new Error("disk full"); }] }]));
  expect(store.dataProblems.map(({ owner }) => owner)).toEqual([INBOX_HOST_OWNER]);
  expect(store.inboxesProblem()).toContain("Inboxes are unavailable");
  store.close();
});
