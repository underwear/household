import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DENY_WRITES, editOrRoute, LockGate, type ConfigWriteDeps, type Routed } from "../../src/app/config-writes";
import { knownChannelKinds } from "../../src/app/kinds";
import { canonicalConfigPath } from "../../src/infra/config-count";
import { ConfigStore, type WriteGate } from "../../src/infra/config-store";
import { UnknownOutcome } from "../../src/infra/control-socket";
import { withFileLock } from "../../src/infra/file-lock";
import { holdInstanceLock, type InstanceLock } from "../../src/infra/instance-lock";
import { resolvePaths, type Paths } from "../../src/infra/paths";
import { restoreMarkerFile } from "../../src/infra/restore-marker";
import { SCHEMA_VERSION, SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

/*
 * pairs-design-v3 §5 (amended): a `house` command's change of the config takes the daemon's lock first; a running
 * Household holding it is asked once through its route (an answer that is not whole never replayed, nor done here);
 * otherwise the change is made under the lock, through a store whose writes that lock admits, for its file, until the
 * command ends.
 */

const CONFIG = "houses:\n  work:\n    network: {allow: []}\n";

function household() {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, CONFIG);
  const store = (gate?: WriteGate) => new ConfigStore(paths.configFile, knownChannelKinds, [], undefined, undefined, undefined, gate);
  const deps = (more: Partial<ConfigWriteDeps> = {}): ConfigWriteDeps => ({ paths, store, ...more });
  return { paths, store, deps };
}
const houses = (paths: Paths) => readFileSync(paths.configFile, "utf8");
const failsAsync = async (work: () => Promise<unknown>) => { try { await work(); } catch (error) { return error as Error; } throw new Error("did not fail"); };

test("another command holding the daemon's lock is waited for: one done within 5 s lets this one in; one that stays refuses it, naming it, nothing written", async () => {
  const { paths, deps } = household();
  // A clock that moves 100 ms each wait, and the other command done at its second wait: no real time passes.
  let clock = 0, waits = 0;
  let other: InstanceLock | undefined = await holdInstanceLock(paths.stateDir, { holder: "cli" });
  const sleep = async (ms: number) => { clock += ms; if (++waits === 2) { other!.release(); other = undefined; } };
  const done = await editOrRoute(deps({ now: () => clock, sleep }), { daemon: "unused", here: async (store) => store.createHouse("lab") });
  expect(done.via).toBe("here");
  expect(houses(paths)).toContain("lab:");
  // One that stays past 5 s: refused, in its words.
  clock = 0;
  const stays = await holdInstanceLock(paths.stateDir, { holder: "cli" });
  try {
    const refused = await failsAsync(() => editOrRoute(deps({ now: () => clock, sleep: async (ms) => { clock += ms; } }), { daemon: "unused", here: async (store) => store.createHouse("den") }));
    expect(refused.message).toContain("a `house` command is changing the config");
    expect(clock).toBeGreaterThanOrEqual(5_000);
    expect(houses(paths)).not.toContain("den:");
  } finally {
    stays.release();
  }
});

test("a command's store writes only within its scope, for its file, while its lock is held: after the command, for another file, without the lock, or the CLI's own store, nothing is written", async () => {
  const { paths, store, deps } = household();
  let kept: ConfigStore | undefined;
  await editOrRoute(deps(), { daemon: "unused", here: async (config) => { kept = config; await config.createHouse("lab"); } });
  // Its scope over: refused.
  expect((await failsAsync(() => kept!.createHouse("late"))).message).toContain("this change of the config is over");
  // A store made for another file: refused.
  const other = join(tempDir(), "household.yaml");
  writeFileSync(other, CONFIG);
  const wrong = await failsAsync(() => editOrRoute(deps({ store: (gate) => new ConfigStore(other, knownChannelKinds, [], undefined, undefined, undefined, gate) }), { daemon: "unused", here: (config) => config.createHouse("x") }));
  expect(wrong.message).toContain(`this change holds the daemon's lock for ${canonicalConfigPath(paths.configFile)}`);
  expect(readFileSync(other, "utf8")).toBe(CONFIG);
  // The lock not this command's any more: refused.
  const lock = await holdInstanceLock(paths.stateDir, { holder: "cli" });
  const gate = new LockGate(lock, canonicalConfigPath(paths.configFile));
  lock.release();
  expect((await failsAsync(() => store(gate).createHouse("y"))).message).toContain("the daemon's lock is no longer this command's");
  // The CLI's own store: it reads, never writes.
  expect((await failsAsync(() => store(DENY_WRITES).createHouse("z"))).message).toContain("this store reads the config only");
  expect((await store(DENY_WRITES).load()).houses.map((house) => house.name)).toEqual(["work", "lab"]);
  expect(houses(paths)).not.toMatch(/late:|x:|y:|z:/);
});

test("an edit still under way when the command ends (thrown) is admitted no more: the lock goes, and it never writes; a write admitted is waited for before the lock goes", async () => {
  const { paths, deps } = household();
  // The config's own lock held here: the command's edit waits on it, never admitted before the command ends.
  let release!: () => void;
  const configLock = new Promise<void>((resolve) => { release = resolve; });
  const holding = withFileLock(canonicalConfigPath(paths.configFile), () => configLock, 5_000);
  let dangling: Promise<unknown> | undefined;
  const thrown = await failsAsync(() => editOrRoute(deps(), { daemon: "unused", here: async (config) => { dangling = config.createHouse("late").catch((error: Error) => error); throw new Error("the command failed"); } }));
  expect(thrown.message).toBe("the command failed");
  // The daemon's lock is free again: another takes it at once.
  (await holdInstanceLock(paths.stateDir, { holder: "cli" })).release();
  release();
  await holding;
  expect(((await dangling) as Error).message).toContain("this change of the config is over");
  expect(houses(paths)).toBe(CONFIG);
  // A write admitted: closing waits for it, and only then does the command give its lock up.
  const lock = await holdInstanceLock(paths.stateDir, { holder: "cli" });
  const gate = new LockGate(lock, canonicalConfigPath(paths.configFile));
  const ticket = gate.admit(canonicalConfigPath(paths.configFile));
  let closed = false;
  const closing = gate.close().then(() => { closed = true; });
  await Promise.resolve();
  await Promise.resolve();
  expect(closed).toBe(false);
  ticket.done();
  await closing;
  expect(closed).toBe(true);
  lock.release();
});

test("with Household holding the lock, a command goes to it once: an answer that does not come (a silent listener) or comes cut is said as unknown and never sent again nor done here; no listener yet, starting; a command with no route, refused in its words", async () => {
  const { paths, deps } = household();
  const daemon = await holdInstanceLock(paths.stateDir); // a running Household's
  try {
    let here = 0;
    const plan = (route: string) => ({ daemon: async (send: (call: Routed) => Promise<unknown>) => send({ method: "POST", path: route, expects: "house" }), here: async () => { here++; } });
    // None listening yet: it is starting; nothing done.
    expect((await failsAsync(() => editOrRoute(deps(), plan("/api/houses")))).message).toContain("Household is starting and does not answer yet");
    // A silent listener: no answer within the bound.
    let calls = 0;
    const silent = Bun.serve({ unix: paths.socket, fetch: () => { calls++; return new Promise<Response>(() => {}); } });
    try {
      const unknown = await failsAsync(() => editOrRoute(deps({ answerMs: 200 }), plan("/api/houses")));
      expect(unknown).toBeInstanceOf(UnknownOutcome);
      expect(unknown.message).toContain("it may or may not have done it");
    } finally {
      silent.stop(true);
    }
    expect(calls).toBe(1);
    // One that did the change, then its answer was cut midway: unknown, sent once, never done here.
    let writes = 0;
    const cut = Bun.serve({ unix: paths.socket, fetch: () => {
      writes++;
      writeFileSync(paths.configFile, `${CONFIG}  lab:\n    network: {allow: []}\n`);
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"result": {"sta')); controller.error(new Error("cut")); } }));
    } });
    try {
      expect(await failsAsync(() => editOrRoute(deps({ answerMs: 2_000 }), plan("/api/houses")))).toBeInstanceOf(UnknownOutcome);
    } finally {
      cut.stop(true);
    }
    expect(writes).toBe(1);
    expect(here).toBe(0);
    // A command no route takes with its meaning: refused, nothing sent.
    expect((await failsAsync(() => editOrRoute(deps(), { daemon: "refused in these words", here: async () => { here++; } }))).message).toBe("refused in these words");
    expect(here).toBe(0);
  } finally {
    daemon.release();
  }
});

test("an offline change is refused while a migration restore is not finished: nothing written", async () => {
  const { paths, deps } = household();
  writeFileSync(restoreMarkerFile(paths.stateDir), "{ a restore not finished");
  const refused = await failsAsync(() => editOrRoute(deps(), { daemon: "unused", here: (config) => config.createHouse("lab") }));
  expect(refused.message).toContain("a migration restore did not finish");
  expect(houses(paths)).toBe(CONFIG);
});

const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
async function house(paths: Paths, ...args: string[]) {
  const proc = Bun.spawn([process.execPath, cli, ...args], { env: { ...process.env, HOUSEHOLD_CONFIG_DIR: dirname(paths.configFile), HOUSEHOLD_STATE_DIR: paths.stateDir }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

test("the commands themselves: refused while a restore is not finished; an older database read for G2's check stays as it was (never migrated), the name refused", async () => {
  const marked = household();
  writeFileSync(restoreMarkerFile(marked.paths.stateDir), "{ not finished");
  for (const args of [["create", "lab"], ["allow", "work", "example.com"], ["secret", "rm", "work", "x"]]) {
    const ran = await house(marked.paths, ...args);
    expect([args.join(" "), ran.code, ran.err]).toEqual([args.join(" "), 1, expect.stringContaining("a migration restore did not finish")]);
  }
  expect(houses(marked.paths)).toBe(CONFIG);

  const older = household();
  const store = new SqliteStore(older.paths.database);
  store.sourceHouses.track("github-app", "github-app", "den", 1);
  store.close();
  const db = new Database(older.paths.database);
  db.run(`PRAGMA user_version = ${SCHEMA_VERSION - 1}`);
  db.close();
  const versions = () => { const read = new Database(older.paths.database, { readonly: true }); try { return [read.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version, read.query("SELECT owner, version FROM owner_versions ORDER BY owner").all()]; } finally { read.close(); } };
  const before = versions();
  const refused = await house(older.paths, "create", "den");
  expect([refused.code, refused.err]).toEqual([1, expect.stringContaining("a workspace named den was deleted keeping its accounts of github-app")]);
  expect(versions()).toEqual(before);
  expect(before[0]).toBe(SCHEMA_VERSION - 1);
  expect(houses(older.paths)).toBe(CONFIG);
}, 30_000);
