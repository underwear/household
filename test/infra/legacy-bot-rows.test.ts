import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { SqlitePluginStorage } from "../../src/infra/plugin-sql";
import { forgetLegacyBotRows, hasLegacyBotRows, legacyBotNames, type LegacyBotRows } from "../../src/infra/legacy-bot-rows";

/*
 * Plugins' legacy bot rows as the records count and delete them (P5.4 review H1, H2; re-review M10): the parent table is
 * counted on its own, so a missing dependent never hides a bot's rows from a deletion's checks; a deletion of a bot that
 * has rows whose dependents' table is missing is refused, nothing deleted (it stays pending); a grant whose table is not
 * there at all is no one's.
 */

const ROWS: LegacyBotRows[] = [{ table: "jobs", house: "house", bot: "pet", key: "id", dependents: [{ table: "runs", column: "job" }, { table: "events", column: "job" }] }];

function database(tables: readonly string[]): Database {
  const db = new Database(":memory:");
  if (tables.includes("jobs")) db.run("CREATE TABLE jobs (id TEXT, house TEXT, pet TEXT); INSERT INTO jobs VALUES ('j1', 'work', 'a'), ('j2', 'work', 'b'), ('j3', 'home', 'a')");
  if (tables.includes("runs")) db.run("CREATE TABLE runs (job TEXT); INSERT INTO runs VALUES ('j1'), ('j2'), ('j3')");
  if (tables.includes("events")) db.run("CREATE TABLE events (job TEXT); INSERT INTO events VALUES ('j1'), ('j3')");
  return db;
}
const count = (db: Database, table: string) => db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n;

test("all there: counted, and a bot's rows deleted with their dependents; the same name in another workspace keeps its own", () => {
  const db = database(["jobs", "runs", "events"]);
  expect(legacyBotNames(db, ROWS, "work").sort()).toEqual(["a", "b"]);
  expect(hasLegacyBotRows(db, ROWS, "work", "a")).toBe(true);
  forgetLegacyBotRows(db, ROWS, "work", "a");
  expect([hasLegacyBotRows(db, ROWS, "work", "a"), hasLegacyBotRows(db, ROWS, "home", "a")]).toEqual([false, true]);
  expect([count(db, "jobs"), count(db, "runs"), count(db, "events")]).toEqual([2, 2, 1]);
});

test("a dependent's table missing: the bot still counted; its deletion refused in words, nothing deleted; a bot with no rows goes on", () => {
  const db = database(["jobs", "runs"]);
  expect(legacyBotNames(db, ROWS, "work").sort()).toEqual(["a", "b"]);
  expect(hasLegacyBotRows(db, ROWS, "work", "a")).toBe(true);
  expect(() => forgetLegacyBotRows(db, ROWS, "work", "a")).toThrow("the table events that goes with it is missing: the deletion waits");
  expect([count(db, "jobs"), count(db, "runs")]).toEqual([3, 3]);
  expect(() => forgetLegacyBotRows(db, ROWS, "work", "nobody")).not.toThrow();
});

test("the grant's table not there at all: no one's rows, nothing counted, nothing refused", () => {
  const db = database([]);
  expect(legacyBotNames(db, ROWS, "work")).toEqual([]);
  expect(hasLegacyBotRows(db, ROWS, "work", "a")).toBe(false);
  expect(() => forgetLegacyBotRows(db, ROWS, "work", "a")).not.toThrow();
});

test("names as SQLite resolves them, whatever their case in the catalog (CRON_JOBS, CRON_RUNS): counted and deleted alike (P5.4 re-review M12)", () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE JOBS (id TEXT, house TEXT, pet TEXT); INSERT INTO JOBS VALUES ('j1', 'work', 'a')");
  db.run("CREATE TABLE Runs (job TEXT); INSERT INTO Runs VALUES ('j1')");
  db.run("CREATE TABLE events (job TEXT); INSERT INTO events VALUES ('j1')");
  expect(legacyBotNames(db, ROWS, "work")).toEqual(["a"]);
  expect(hasLegacyBotRows(db, ROWS, "work", "a")).toBe(true);
  forgetLegacyBotRows(db, ROWS, "work", "a");
  expect([count(db, "JOBS"), count(db, "Runs"), count(db, "events")]).toEqual([0, 0, 0]);
});

test("a trigger on any of the tables: the deletion of a bot with rows refused, nothing deleted, nothing of the trigger run; dropped, it goes (P5.4 re-review M9)", () => {
  const db = database(["jobs", "runs", "events"]);
  db.run("CREATE TABLE audit (what TEXT); CREATE TRIGGER audited AFTER DELETE ON RUNS BEGIN INSERT INTO audit VALUES ('run gone'); END");
  expect(() => db.transaction(() => forgetLegacyBotRows(db, ROWS, "work", "a"))()).toThrow("the trigger audited hangs on its tables");
  expect([count(db, "jobs"), count(db, "runs"), count(db, "events"), count(db, "audit")]).toEqual([3, 3, 2, 0]);
  // A bot with no rows: nothing would fire, nothing refused.
  expect(() => forgetLegacyBotRows(db, ROWS, "work", "nobody")).not.toThrow();
  db.run("DROP TRIGGER audited");
  forgetLegacyBotRows(db, ROWS, "work", "a");
  expect([count(db, "jobs"), count(db, "audit")]).toEqual([2, 0]);
});

test("the downgrade warning's count and the triggers' read match names as SQLite does too (M12)", () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE CRON_RUNS (status TEXT); INSERT INTO CRON_RUNS VALUES ('delivered'), ('answered'); CREATE TRIGGER t AFTER DELETE ON CRON_RUNS BEGIN SELECT 1; END");
  const storage = new SqlitePluginStorage(db, () => "aside");
  expect(storage.countIn("cron_runs", "status", ["received", "dispatching", "delivered"])).toBe(1);
  expect(storage.triggersOn(["cron_runs"])).toEqual(["t"]);
});
