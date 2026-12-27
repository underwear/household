// Every piece of a bot's state kept by its name is forgotten when the bot is deleted (B6): the schema is scanned for
// tables that name a bot, and each must be one `forgetBot` clears or one kept on purpose; then each table cleared is
// filled by its real producer and seen empty of the bot after `forgetBot`.
import { journalOf } from "../plugins/inbox-kit";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { SenderRef } from "../../src/core/channel";
import { houseInboxSchema } from "../../src/core/house-inboxes";
import { BOT_TABLES, BOT_TABLES_KEPT, SqliteStore } from "../../src/infra/sqlite-store";
import { memoryHost } from "./memory-plugin";
import { cronRows } from "../cron-rows";
import { legacyBotRows } from "../../src/app/plugins";
import type { House } from "../../src/core/household";
import { tempDir } from "../helpers";

/** Columns that name a bot, or a row of one: who, where (its place), and references to its tasks and messages. */
const NAMING = new Set(["pet", "pets", "place", "parent", "job", "message", "incarnation"]);

/** Every table (no views, no full-text index internals) with its columns. */
function tables(db: Database): Map<string, string[]> {
  const names = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'").all().map(({ name }) => name);
  return new Map(names.filter((name) => !/_(data|idx|docsize|config|content)$/.test(name)).map((name) => [name, db.query<{ name: string }, []>(`PRAGMA table_info("${name}")`).all().map((column) => column.name)]));
}

/** What each table holds of the bot `pet` of `house` (messages: those still to deliver). */
function rowsOf(db: Database, house: string, pet: string): Record<string, number> {
  const count = (sql: string, ...args: string[]) => db.query<{ n: number }, string[]>(`SELECT count(*) AS n FROM ${sql}`).get(...args)!.n;
  return {
    messages: count("messages WHERE house = ? AND pet = ? AND status IN ('received', 'dispatching', 'delivered')", house, pet),
    cron_jobs: count("cron_jobs WHERE house = ? AND pet = ?", house, pet),
    cron_runs: count("cron_runs WHERE job IN (SELECT id FROM cron_jobs WHERE house = ? AND pet = ?) OR message IN (SELECT id FROM messages WHERE house = ? AND pet = ? AND origin = 'cron')", house, pet, house, pet),
    cron_events: count("cron_events WHERE job NOT IN (SELECT id FROM cron_jobs)"),
    pet_memory: count("pet_memory WHERE house = ? AND pet = ?", house, pet),
    pet_memory_history: count("pet_memory_history WHERE house = ? AND pet = ?", house, pet),
    chat_journal: count("chat_journal WHERE house = ? AND pet = ?", house, pet),
    inbox_event_pets: count("inbox_event_pets WHERE pet = ? AND event IN (SELECT id FROM inbox_events WHERE house = ?)", pet, house),
    turn_targets: count("turn_targets WHERE house = ? AND bot = ?", house, pet),
    turn_events_kept: count("turn_events_kept WHERE message IN (SELECT id FROM messages WHERE house = ? AND pet = ?)", house, pet),
  };
}

test("every table that names a bot is one a bot's deletion clears, or one it keeps on purpose; a new one fails here until it is either", () => {
  const path = join(tempDir(), "household.db");
  new SqliteStore(path).close();
  const db = new Database(path, { readonly: true });
  try {
    const all = tables(db);
    const naming = [...all].filter(([, columns]) => columns.some((column) => NAMING.has(column))).map(([name]) => name).sort();
    expect(naming).toEqual([...Object.keys(BOT_TABLES), ...Object.keys(BOT_TABLES_KEPT)].sort());
    // And none listed that is no table (a rename would leave a bot's rows behind unseen).
    for (const name of [...Object.keys(BOT_TABLES), ...Object.keys(BOT_TABLES_KEPT)]) expect([name, all.has(name)]).toEqual([name, true]);
  } finally { db.close(); }
});

test("each table a bot's deletion clears, filled by its own producer, holds nothing of the bot after it; another bot's rows stay", async () => {
  const path = join(tempDir(), "household.db");
  const store = new SqliteStore(path);
  const inbox = houseInboxSchema.parse({ name: "alerts", title: "Alerts", channel: "one", pets: ["sibling", "chair"], source: { kind: "http", url: "https://example.com" } });
  // No one listening for the turns' events (the plugin off): an agent's answer is kept by core for it.
  const crons = cronRows(store, { listen: false });
  for (const pet of ["sibling", "chair"]) {
    store.add("work", pet, { origin: "cli", text: `for ${pet}` });
    const job = crons.create("work", pet, { name: "Notes", body: "Read them.", at: "2026-12-20T09:00" }, Date.parse("2026-12-19T09:00:00Z"));
    const turn = crons.fire(job, Date.parse("2026-12-21T09:00:00Z"))!;
    store.turnEvent([turn.id], { kind: "turn-finished", text: "Read.", turn: 1 } as never);
    store.turnTargets.issue("tasks", "work", pet, store.incarnations.ensure("work", pet, "bot")!.id);
    store.remember("work", { refs: [`ref-${pet}`], place: `pet:${pet}@telegram-private:1`, pet, journals: [pet], sender: { kind: "person", ref: "telegram.user.1" as SenderRef, name: "Oleg" }, text: "hi", excerpt: "hi" });
  }
  journalOf(store).recordInbox("work", inbox, { id: "a", title: "CPU spike", text: "high" });
  store.close();
  // Its memory, by memory's own tool (the plugin's, on the same database).
  const houses = [{ name: "work", pets: [{ name: "sibling" }, { name: "chair" }], features: {} }] as unknown as House[];
  const plugin = await memoryHost(path, houses);
  for (const pet of ["sibling", "chair"]) await plugin.tool("memory_set", pet, { key: "core", value: `${pet}'s notes`, revision: 0 }, "work");
  const db = new Database(path, { readonly: true });
  const before = rowsOf(db, "work", "sibling");
  db.close();
  // Each table the scan lists has a row of the bot before (but the events of a task, which follow its runs).
  for (const [table, rows] of Object.entries(before)) if (table !== "cron_events") expect([table, rows > 0]).toEqual([table, true]);
  const again = new SqliteStore(path, undefined, legacyBotRows());
  // The records (scheduled tasks' legacy rows among them, P5.4 review H2), then the keepers of bots' data (memory's
  // hook, the plugin's), as a deletion clears them.
  const [memory] = plugin.host.botDataHooks();
  expect(memory!.holds("work").sort()).toEqual(["chair", "sibling"]);
  for (let i = 0; i < 2; i++) { again.forgetBot("work", "sibling"); await memory!.purge("work", "sibling"); } // idempotent
  expect(memory!.holds("work")).toEqual(["chair"]);
  expect([again.hasBotRecords("work", "sibling"), again.botsWithRecords("work").includes("sibling")]).toEqual([false, false]);
  again.close();
  const after = new Database(path, { readonly: true });
  try {
    expect(rowsOf(after, "work", "sibling")).toEqual(Object.fromEntries(Object.keys(before).map((table) => [table, 0])));
    const other = rowsOf(after, "work", "chair");
    for (const table of ["messages", "cron_jobs", "pet_memory", "pet_memory_history", "chat_journal", "inbox_event_pets", "turn_targets"]) expect([table, other[table]! > 0]).toEqual([table, true]);
    expect(Object.keys(before).sort()).toEqual(Object.keys(BOT_TABLES).sort());
  } finally { after.close(); }
});
