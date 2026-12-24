import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { LEGACY_GRANTS } from "../../src/app/plugins";

/*
 * What a plugin keeps from before it was one (`LEGACY_GRANTS`) is its alone from then on (P3.6). Core never reaches
 * those tables or their triggers again: a statement of core's writing one would run any trigger the plugin hangs on it
 * inside core's own statement, where the storage guard judges nothing (infra/plugin-sql.ts). The frozen schema history
 * (sqlite-schema.ts `MIGRATIONS`), which made them before, is the one place core names them in SQL.
 */

const ROOT = join(import.meta.dir, "..", "..");
const sources = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? sources(path) : /\.tsx?$/.test(name) ? [path] : [];
});

/** The SQL that reaches `name`: a write, a schema change, a trigger or index on it, or a read. */
const reaching = (name: string) => new RegExp(String.raw`\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM|DROP\s+(?:TABLE|TRIGGER|INDEX|VIEW)(?:\s+IF\s+EXISTS)?|ALTER\s+TABLE|ON|FROM|JOIN|INTO|TABLE|TRIGGER|REFERENCES)\s+["'\x60\[]?${name}\b`, "i");

/** A source file's text without the frozen schema history (blanked, lines kept). */
function counted(path: string): string {
  const text = readFileSync(path, "utf8");
  if (!path.endsWith(join("src", "infra", "sqlite-schema.ts"))) return text;
  const start = text.indexOf("\nconst MIGRATIONS:");
  const end = text.indexOf("\n];\n", start);
  expect([start > 0, end > start]).toEqual([true, true]);
  return text.slice(0, start) + text.slice(start, end).replace(/[^\n]/g, " ") + text.slice(end);
}

test("core reaches no table a plugin keeps from before it was one, nor its triggers: only the plugin does, through its storage", () => {
  const names = Object.values(LEGACY_GRANTS).flatMap((grant) => [...(grant.tables ?? []), ...(grant.objects ?? [])]);
  expect(names).toContain("pet_memory");
  const files = [...sources(join(ROOT, "src")), ...sources(join(ROOT, "web"))].filter((path) => !relative(ROOT, path).startsWith(join("src", "plugins")) && !path.includes("node_modules"));
  expect(files.length).toBeGreaterThan(100);
  const hits = files.flatMap((path) => {
    const lines = counted(path).split("\n");
    return lines.flatMap((line, index) => names.filter((name) => reaching(name).test(line)).map((name) => `${relative(ROOT, path)}:${index + 1} ${name}`));
  });
  expect(hits).toEqual([]);
});

test("the check sees core's SQL that would reach one", () => {
  for (const sql of ["DELETE FROM pet_memory WHERE pet=?", "INSERT OR REPLACE INTO pet_memory_history VALUES (1)", "UPDATE pet_memory SET value=?", "SELECT rowid FROM pet_memory_search WHERE pet_memory_search MATCH ?", "DROP TRIGGER IF EXISTS memory_insert", "CREATE TRIGGER t AFTER DELETE ON pet_memory BEGIN SELECT 1; END"]) {
    expect([sql, ["pet_memory", "pet_memory_history", "pet_memory_search", "memory_insert"].some((name) => reaching(name).test(sql))]).toEqual([sql, true]);
  }
  for (const text of ["pet_memory: \"its memory: plugin Memory's\"", "the archive of pet_memory rows", "memory_insert is a trigger"]) expect(reaching("pet_memory").test(text) || reaching("memory_insert").test(text)).toBe(false);
});
