import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { tempDir } from "../helpers";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { recordedSources, SOURCE_HOST_MIGRATIONS } from "../../src/infra/source-house-store";

/*
 * `house workspace create` with Household stopped (G2 v4.1): household.db read without writing; a name a workspace
 * deleted keeping its credential source accounts still has records of is refused; one it can't tell about (a newer
 * Household's database, one that can't be read) is refused with "start Household first". With Household running, the
 * daemon's create refuses (test/app/github-app-daemon.test.ts, test/cli/secret-sources.test.ts).
 */

const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");

async function house(dirs: { HOUSEHOLD_CONFIG_DIR: string; HOUSEHOLD_STATE_DIR: string }, ...args: string[]) {
  const proc = Bun.spawn([process.execPath, cli, ...args], { env: { ...process.env, ...dirs }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

test("Household stopped: a name with records of kept accounts is refused, one the database can't tell about says start Household first, any other is created", async () => {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const config = join(dirs.HOUSEHOLD_CONFIG_DIR, "household.yaml");
  writeFileSync(config, "houses:\n  work:\n    network: {allow: []}\n");
  const database = join(dirs.HOUSEHOLD_STATE_DIR, "household.db");
  // No database yet: created.
  expect(recordedSources(database, "lab")).toEqual({ sources: [] });
  expect((await house(dirs, "workspace", "create", "lab")).code).toBe(0);
  // A new workspace: scouts and sideworkers written out off, even in a config Household has not started on yet.
  expect(readFileSync(config, "utf8")).toContain("  lab:\n    resources:\n      cpus: 8\n      memoryMiB: 8192\n    network:\n      allow: []\n    features:\n      scouts: false\n      sideworkers: false\n");
  // A workspace "den" deleted keeping its GitHub App accounts: refused, saying how; nothing written.
  const store = new SqliteStore(database);
  store.sourceHouses.track("github-app", "github-app", "den", 1);
  store.close();
  expect(recordedSources(database, "den")).toEqual({ sources: ["github-app"] });
  const refused = await house(dirs, "workspace", "create", "den");
  expect([refused.code, refused.err]).toEqual([1, expect.stringContaining("a workspace named den was deleted keeping its accounts of github-app: prune them first (start Household, then house secret source prune den), or add the workspace back to household.yaml by hand to keep them")]);
  expect(readFileSync(config, "utf8")).not.toContain("den:");
  // A newer Household's records: it can't tell, so it refuses.
  const db = new Database(database);
  db.run("UPDATE owner_versions SET version = ? WHERE owner = 'source-host'", [SOURCE_HOST_MIGRATIONS.length + 1]);
  db.close();
  const newer = await house(dirs, "workspace", "create", "fox");
  expect([newer.code, newer.err]).toEqual([1, expect.stringContaining("whether a workspace named fox left credential source accounts behind can't be told (its database is a newer Household's): start Household first (house start), then create it")]);
  // A database that can't be read at all: likewise.
  writeFileSync(database, "not a database at all, long enough to be read as one 0123456789");
  expect(recordedSources(database, "fox")).toEqual({ unknown: expect.stringMatching(/its database can't be (opened|read)/) });
  expect((await house(dirs, "workspace", "create", "fox")).code).toBe(1);
}, 30_000);

test("GPT 7 / D3: a workspace created with Household stopped never inherits the routines or drafts an earlier one of its name left", async () => {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  writeFileSync(join(dirs.HOUSEHOLD_CONFIG_DIR, "household.yaml"), "houses:\n  work:\n    network: {allow: []}\n");
  const database = join(dirs.HOUSEHOLD_STATE_DIR, "household.db");
  // An earlier "lab" left its records (removed by hand, never reconciled), at the revision a new one would have too.
  const store = new SqliteStore(database);
  store.set("scouts.routines.v1.lab", JSON.stringify({ workspace: "0", routines: [] }));
  store.set("scouts.routine-drafts.v1.lab", JSON.stringify({ workspace: "0", drafts: [], ledger: [] }));
  store.set("scouts.routines.v1.work", JSON.stringify({ workspace: "0", routines: [] }));
  store.close();
  expect((await house(dirs, "workspace", "create", "lab")).code).toBe(0);
  const after = new SqliteStore(database);
  try {
    expect([after.get("scouts.routines.v1.lab"), after.get("scouts.routine-drafts.v1.lab")]).toEqual([undefined, undefined]);
    expect(after.get("scouts.routines.v1.work")).toBeDefined(); // another workspace's records stay
  } finally { after.close(); }
}, 30_000);
