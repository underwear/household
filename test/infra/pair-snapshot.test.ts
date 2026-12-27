import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { countFileOf, readConfigCount } from "../../src/infra/config-count";
import { snapshotPair, type PairStep } from "../../src/infra/pair-snapshot";
import { tempDir } from "../helpers";

/** A live config and a WAL database with a `marks` table, and an empty folder to snapshot into. */
function live() {
  const dir = tempDir();
  const paths = { configFile: join(dir, "household.yaml"), database: join(dir, "household.db") };
  const db = new Database(paths.database);
  db.run("PRAGMA journal_mode = WAL");
  db.run("CREATE TABLE marks (name TEXT)");
  return { paths, db, into: tempDir() };
}
const marks = (path: string) => { const db = new Database(path, { readonly: true }); try { return db.query<{ name: string }, []>("SELECT name FROM marks ORDER BY name").all().map((row) => row.name); } finally { db.close(); } };
/** A store's write: the count first, then the file whole (renamed over it). */
const storeWrite = (path: string, text: string) => { writeFileSync(countFileOf(path), `${readConfigCount(path) + 1}\n`); writeFileSync(`${path}.tmp`, text); renameSync(`${path}.tmp`, path); };

test("H1: a writer that had counted, landing B (a marker in the database), then A again under a new count between the fourth read and the fifth, is never a pair: the first try is dropped, the next is A with no marker", () => {
  const { paths, db, into } = live();
  writeFileSync(paths.configFile, "A\n");
  writeFileSync(countFileOf(paths.configFile), "8\n"); // writer 1 counted before the snapshot began, then stalled
  const seen: [PairStep, number][] = [];
  let reads = 0;
  const step = (name: PairStep, attempt: number) => {
    seen.push([name, attempt]);
    if (attempt !== 1) return;
    reads++;
    // By position, whatever read takes it: with the reads in the right order the fourth sees B, the fifth the new count;
    // with the last two swapped, the fourth would see the old count and the fifth the bytes of A again, and pass.
    if (reads === 2) { // writer 1 lands B (no new count: it counted before), and B's marker goes in
      writeFileSync(`${paths.configFile}.tmp`, "B\n"); renameSync(`${paths.configFile}.tmp`, paths.configFile);
      db.run("INSERT INTO marks VALUES ('B')");
    }
    if (reads === 4) { // B's marker goes; writer 2 puts the very bytes of A back, counted
      db.run("DELETE FROM marks");
      storeWrite(paths.configFile, "A\n");
    }
  };
  const staged = snapshotPair(paths, into, { step });
  expect(staged.config?.toString()).toBe("A\n");
  expect(staged.writes).toBe(9);
  expect(readFileSync(join(into, "household.yaml"), "utf8")).toBe("A\n");
  expect(marks(join(into, "household.db"))).toEqual([]);
  expect(seen.map(([name, attempt]) => `${attempt}:${name}`)).toEqual(["count-1", "config-1", "database", "config-2", "count-2"].flatMap((name) => [`1:${name}`]).concat(["count-1", "config-1", "database", "config-2", "count-2"].map((name) => `2:${name}`)));
  db.close();
});

test("a write landing between the reads, counted or by hand (other bytes, no count), drops the try; a stable one after it is kept", () => {
  for (const change of ["counted", "hand"] as const) {
    const { paths, db, into } = live();
    writeFileSync(paths.configFile, "A\n");
    let tries = 0;
    const staged = snapshotPair(paths, into, {
      step: (name, attempt) => {
        tries = attempt;
        if (attempt === 1 && name === "database") {
          if (change === "counted") storeWrite(paths.configFile, "A\n"); // the same bytes, counted: a write all the same
          else writeFileSync(paths.configFile, "A, by hand\n");
        }
      },
    });
    expect([change, tries]).toEqual([change, 2]);
    expect(staged.config?.toString()).toBe(change === "counted" ? "A\n" : "A, by hand\n");
    db.close();
  }
});

test("a config that keeps changing is refused after three tries, nothing left behind", () => {
  const { paths, db, into } = live();
  writeFileSync(paths.configFile, "A\n");
  let n = 0;
  expect(() => snapshotPair(paths, into, { step: (name) => { if (name === "database") storeWrite(paths.configFile, `A${n++}\n`); } })).toThrow("the config kept changing while it was copied with the database (3 tries)");
  expect(readdirSync(into)).toEqual([]);
  db.close();
});

test("a store not there is recorded as none; side files with no database, or a damaged count, refuse", () => {
  const { paths, db, into } = live();
  db.run("INSERT INTO marks VALUES ('x')");
  const staged = snapshotPair(paths, into);
  expect(staged.config).toBeUndefined();
  expect(readdirSync(into)).toEqual(["household.db"]);
  expect(marks(join(into, "household.db"))).toEqual(["x"]);
  db.close();

  const lonely = tempDir();
  writeFileSync(join(lonely, "household.yaml"), "A\n");
  writeFileSync(join(lonely, "household.db-wal"), "left");
  expect(() => snapshotPair({ configFile: join(lonely, "household.yaml"), database: join(lonely, "household.db") }, tempDir())).toThrow("there is no");
  const none = snapshotPair({ configFile: join(tempDir(), "household.yaml"), database: join(tempDir(), "household.db") }, tempDir());
  expect([none.config, none.database]).toEqual([undefined, undefined]);

  writeFileSync(countFileOf(join(lonely, "household.yaml")), "x");
  expect(() => snapshotPair({ configFile: join(lonely, "household.yaml"), database: join(tempDir(), "household.db") }, tempDir())).toThrow("is damaged");
});
