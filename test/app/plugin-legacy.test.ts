import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { LEGACY_GRANTS } from "../../src/app/plugins";

/*
 * What a plugin keeps from before it was one (`LEGACY_GRANTS`) is its alone from then on (P3.6). Core never reaches
 * those tables or their triggers again: a statement of core's writing one would run any trigger the plugin hangs on it
 * inside core's own statement, where the storage guard judges nothing (infra/plugin-sql.ts). The frozen schema history
 * (sqlite-schema.ts `MIGRATIONS`), which made them before, is the one place core names them in SQL.
 *
 * Checked in the source, as the other repo rules are: a runtime watch (a trigger on `pet_memory` logging every write)
 * cannot be hung there, as the storage guard refuses the plugin's own statements once a trigger of theirs reaches a
 * table that is not the plugin's (which is the point of the guard).
 */

const ROOT = join(import.meta.dir, "..", "..");
const sources = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  if (name === "node_modules") return [];
  return statSync(path).isDirectory() ? sources(path) : /\.tsx?$/.test(name) ? [path] : [];
});

/**
 * Where a granted name may be written: the plugins themselves and their registry; and the one module of core's that
 * still reaches the inboxes' journal, each statement for a reason it says (a deleted bot's audience rows, which an older
 * Household reads by name; the upgrade's one-time state migrations from before the plugin), P5.6.
 */
const EXEMPT = [join("src", "plugins") + sep, join("src", "app", "plugins.ts"), join("src", "infra", "inbox-journal-rows.ts")];
const SCHEMA = join("src", "infra", "sqlite-schema.ts");

/**
 * The SQL that reaches `name`, its schema named or not (`main.pet_memory`), quoted or not (a quote escaped in a string
 * too): a write, a schema change, a trigger or index on it, a read.
 */
const reaching = (name: string) => new RegExp(String.raw`\b(?:INSERT(?: OR \w+)? INTO|REPLACE INTO|UPDATE(?: OR \w+)?|DELETE FROM|DROP (?:TABLE|TRIGGER|INDEX|VIEW)(?: IF EXISTS)?|ALTER TABLE|ON|FROM|JOIN|INTO|TABLE|TRIGGER|REFERENCES) (?:\\?["'\x60\[]?\w+\\?["'\x60\]]?\.)?\\?["'\x60\[]?${name}\b`, "i");
/** A string literal that is exactly `name` (a table name kept in a variable, put into SQL later). */
const literal = (name: string) => new RegExp(String.raw`(["'\x60])${name}\1`);

/** A source's text as the check reads it: the frozen schema history blanked, and every run of white space one space. */
function scanned(path: string, text: string): string {
  let out = text;
  if (path === SCHEMA) {
    const start = text.indexOf("\nconst MIGRATIONS:");
    const end = text.indexOf("\n];\n", start);
    expect([start > 0, end > start]).toEqual([true, true]);
    out = text.slice(0, start) + text.slice(end);
  }
  return out.replace(/\s+/g, " ");
}

/** What in `text` (a source at `path`, relative to the repository) reaches one of `names`. */
function hits(path: string, text: string, names: readonly string[]): string[] {
  const flat = scanned(path, text);
  return names.flatMap((name) => [
    ...(reaching(name).test(flat) ? [`${path}: SQL reaching ${name}`] : []),
    ...(literal(name).test(flat) ? [`${path}: the name ${name}`] : []),
  ]);
}

const NAMES = Object.values(LEGACY_GRANTS).flatMap((grant) => [...(grant.tables ?? []), ...(grant.objects ?? [])]);

test("core reaches no table a plugin keeps from before it was one, nor its triggers, nor names one: only the plugin does, through its storage", () => {
  expect(NAMES).toEqual(expect.arrayContaining(["pet_memory", "pet_memory_history", "pet_memory_search", "memory_insert"]));
  const files = [...sources(join(ROOT, "src")), ...sources(join(ROOT, "web"))].map((path) => relative(ROOT, path)).filter((path) => !EXEMPT.some((exempt) => path === exempt || path.startsWith(exempt)));
  expect(files.length).toBeGreaterThan(100);
  expect(files).toContain(SCHEMA);
  expect(files.flatMap((path) => hits(path, readFileSync(join(ROOT, path), "utf8"), NAMES))).toEqual([]);
});

test("the check sees core's SQL that would reach one, however it is written", () => {
  const at = join("src", "infra", "some-store.ts");
  for (const source of [
    'db.run("DELETE FROM pet_memory WHERE pet=?")',
    "db.run(`DELETE FROM\n      pet_memory\n      WHERE house=?`)",
    'db.run("delete   from main.pet_memory where pet=?")',
    'db.run("UPDATE \\"main\\".\\"pet_memory\\" SET value=?")',
    'const TABLE = "pet_memory";\ndb.run(`DELETE FROM ${TABLE}`)',
    "const watch = ['memory_insert'];",
    'db.run("INSERT OR REPLACE INTO pet_memory_history VALUES (1)")',
    'db.query("SELECT rowid FROM pet_memory_search WHERE pet_memory_search MATCH ?")',
    'db.run("DROP TRIGGER IF EXISTS memory_insert")',
    'db.run("CREATE TRIGGER t AFTER DELETE ON\n pet_memory BEGIN SELECT 1; END")',
  ]) expect([source, hits(at, source, NAMES).length > 0]).toEqual([source, true]);
  // Prose, object keys and other names are not SQL.
  for (const source of ['pet_memory: "its memory: plugin Memory\'s",', "// the archive of pet_memory rows", '"pet_memory_x"', "const memory_insert_count = 1;"]) {
    expect([source, hits(at, source, NAMES)]).toEqual([source, []]);
  }
  // The frozen history may name them; the rest of sqlite-schema.ts may not.
  const schema = 'x\nconst MIGRATIONS: string[] = [\n  "CREATE TABLE pet_memory (id)",\n];\nconst LATER = "DELETE FROM pet_memory";\n';
  expect(hits(SCHEMA, schema, NAMES)).toEqual([`${SCHEMA}: SQL reaching pet_memory`]);
});
