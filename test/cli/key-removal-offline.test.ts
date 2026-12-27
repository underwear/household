import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { deletionRecord } from "../../src/app/key-deletions";
import { claudeSignin } from "../../src/agent-adapters/claude-code-tmux/credential-source";
import { pendingKeyRemoval } from "../../src/infra/key-removal-records";
import { CONFIG_VERSION } from "../../src/infra/config-migrations";
import { resolvePaths, type Paths } from "../../src/infra/paths";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

/*
 * With Household stopped, a key of a name whose removed key's sign-in is still to be deleted is refused as the daemon
 * refuses it (p6-design.md §4.11): read from the daemon's records under its lock, in the same words.
 */

const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
async function house(paths: Paths, args: string[]) {
  const proc = Bun.spawn([process.execPath, cli, ...args], { env: { ...process.env, HOUSEHOLD_CONFIG_DIR: dirname(paths.configFile), HOUSEHOLD_STATE_DIR: paths.stateDir }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out: out + err };
}

test("the daemon's records read with Household stopped: no database, none pending; a record of the name in any source, pending", () => {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  expect(pendingKeyRemoval(paths.database, "k", [claudeSignin.id])).toEqual({ pending: false });
  mkdirSync(dirname(paths.database), { recursive: true });
  const store = new SqliteStore(paths.database);
  store.set(deletionRecord(claudeSignin.id, "k"), JSON.stringify({ id: "x", at: 1 }));
  store.close();
  expect(pendingKeyRemoval(paths.database, "k", [claudeSignin.id])).toEqual({ pending: true });
  expect(pendingKeyRemoval(paths.database, "other", [claudeSignin.id])).toEqual({ pending: false });
});

test("house key add with Household stopped: refused while a removed key of that name is still being deleted, in the daemon's words; another name is added", async () => {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  mkdirSync(dirname(paths.configFile), { recursive: true });
  writeFileSync(paths.configFile, `version: ${CONFIG_VERSION}\nhouses:\n  work:\n    network: {allow: []}\n`);
  mkdirSync(dirname(paths.database), { recursive: true });
  const store = new SqliteStore(paths.database);
  store.set(deletionRecord(claudeSignin.id, "claude"), JSON.stringify({ id: "crashed", at: 1 }));
  store.close();
  const refused = await house(paths, ["key", "add", "claude", "--provider", "anthropic", "--value", "sk-ant-api03-offline-key-of-the-test"]);
  expect(refused.code).not.toBe(0);
  expect(refused.out).toContain("key 'claude' is still being removed: try again in a moment, or use another name");
  const added = await house(paths, ["key", "add", "spare", "--provider", "anthropic", "--value", "sk-ant-api03-offline-key-of-the-test"]);
  expect(added.code).toBe(0);
}, 30_000);
