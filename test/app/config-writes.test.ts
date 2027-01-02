import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DENY_WRITES, editOrRoute, LockGate, type ConfigWriteDeps, type EditPlan, type Routed } from "../../src/app/config-writes";
import { runVolumes } from "../../src/cli/volumes";
import { runPlugins } from "../../src/cli/plugins";
import { knownChannelKinds } from "../../src/app/kinds";
import { canonicalConfigPath } from "../../src/infra/config-count";
import { ConfigStore, type WriteGate } from "../../src/infra/config-store";
import { serveControl, UnknownOutcome } from "../../src/infra/control-socket";
import type { ApiCall } from "../../src/app/daemon";
import { holdInstanceLock, type InstanceLock } from "../../src/infra/instance-lock";
import { resolvePaths, type Paths } from "../../src/infra/paths";
import { restoreMarkerFile } from "../../src/infra/restore-marker";
import { SCHEMA_VERSION, SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";
import { readingStore } from "../../src/cli/stores";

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

test("an edit is admitted before anything of it runs: one under way (stalled in its preparation) keeps the lock until it settles, then lands; one begun after the command ended is refused before anything of it runs", async () => {
  const { paths } = household();
  let release!: () => void;
  let prepared!: () => void;
  const stalled = new Promise<void>((resolve) => { release = resolve; });
  const preparing = new Promise<void>((resolve) => { prepared = resolve; });
  let prepares = 0;
  const store = (gate?: WriteGate) => new ConfigStore(paths.configFile, knownChannelKinds, [], undefined, undefined, async () => { prepares++; prepared(); await stalled; }, gate);
  let kept: ConfigStore | undefined;
  // The command starts an edit and returns without waiting for it: the edit is admitted, and stalls in its preparation.
  const command = editOrRoute({ paths, store }, { daemon: "unused", here: async (config) => { kept = config; void config.createHouse("lab"); } });
  await preparing;
  // Meanwhile the lock is still the command's: a second holder can't enter.
  expect((await failsAsync(() => holdInstanceLock(paths.stateDir, { holder: "cli" }))).message).toContain("a `house` command is changing the config");
  release();
  await command;
  expect(houses(paths)).toContain("lab:");
  (await holdInstanceLock(paths.stateDir, { holder: "cli" })).release(); // given up once the edit settled
  // Begun after the command ended: refused before its preparation runs, nothing written.
  const before = prepares;
  expect((await failsAsync(() => kept!.createHouse("late"))).message).toContain("this change of the config is over");
  expect(prepares).toBe(before);
  expect(houses(paths)).not.toContain("late:");
});

test("the CLI's own store reads only: an edit through it is refused before its preparation, a folder made or a creation check", async () => {
  const configFile = join(tempDir(), "not-yet", "household.yaml");
  let prepared = 0, checked = 0;
  const reading = readingStore(configFile, () => [], knownChannelKinds, async () => { prepared++; });
  reading.onCreate(() => { checked++; });
  expect((await failsAsync(() => reading.createHouse("lab"))).message).toContain("this store reads the config only");
  expect([prepared, checked, existsSync(dirname(configFile))]).toEqual([0, 0, false]);
});

test("with Household holding the lock, a command goes to it once: an answer that does not come (a silent listener) or comes cut is said as unknown and never sent again nor done here; no listener yet, starting; a command with no route, refused in its words", async () => {
  const { paths, deps } = household();
  const daemon = await holdInstanceLock(paths.stateDir); // a running Household's
  try {
    let here = 0;
    const plan = (route: string) => ({ daemon: async (send: (call: Routed) => Promise<unknown>) => send({ method: "POST", path: route, expects: "house" }), here: async () => { here++; } });
    // None listening yet: it is starting; nothing done.
    expect((await failsAsync(() => editOrRoute(deps(), plan("/api/houses")))).message).toContain("Household holds its lock but does not answer (it is starting, or stopping)");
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

test("an answer pointing elsewhere (a redirect) is never followed: one request, an unknown outcome, nothing done here", async () => {
  const { paths, deps } = household();
  const daemon = await holdInstanceLock(paths.stateDir);
  let first = 0, second = 0;
  const otherSocket = join(tempDir(), "other.sock");
  const other = Bun.serve({ unix: otherSocket, fetch: () => { second++; return Response.json({ result: { status: 201, body: { house: {} } } }); } });
  const redirecting = Bun.serve({ unix: paths.socket, fetch: () => { first++; return new Response(null, { status: 307, headers: { location: "http://household/elsewhere" } }); } });
  let here = 0;
  try {
    const refused = await failsAsync(() => editOrRoute(deps(), { daemon: async (send) => send({ method: "POST", path: "/api/houses", body: { name: "lab" }, expects: "house" }), here: async () => { here++; return {}; } }));
    expect(refused).toBeInstanceOf(UnknownOutcome);
    expect(refused.message).toContain("pointing elsewhere");
  } finally {
    redirecting.stop(true);
    other.stop(true);
    daemon.release();
  }
  expect([first, second, here]).toEqual([1, 0, 0]);
});

test("an answer is taken only as Household gives one: a final status, the route's own answer on success, its words on a refusal; anything else (a 5xx, a status but no body, no status, a refusal without words) is an unknown outcome", async () => {
  const { paths, deps } = household();
  const daemon = await holdInstanceLock(paths.stateDir);
  const send = (reply: () => Response) => {
    const server = Bun.serve({ unix: paths.socket, fetch: reply });
    return failsAsync(() => editOrRoute(deps(), { daemon: async (call) => call({ method: "POST", path: "/api/houses", body: { name: "lab" }, expects: "house" }), here: async () => { throw new Error("done here"); } })).finally(() => server.stop(true));
  };
  try {
    const unknown = [
      () => Response.json({ result: { status: 201 } }),
      () => Response.json({ result: { status: 0, body: null } }),
      () => Response.json({ result: { status: 200, body: { keys: [] } } }),
      () => Response.json({ result: { status: 500, body: { error: "it broke after writing" } } }),
      () => Response.json({ result: { status: 400, body: {} } }),
      () => Response.json({ result: "yes" }),
      () => Response.json({}, { status: 500 }),
      () => Response.json({ error: "internal" }, { status: 500 }),
      () => new Response("not json"),
      // A refusal's status with a result beside its error (it may have done it): unknown, never a plain refusal.
      () => Response.json({ error: "not created", result: { status: 201, body: { house: { name: "lab", pets: [], channels: [] } } } }, { status: 409 }),
    ];
    for (const [index, reply] of unknown.entries()) expect([index, await send(reply)]).toEqual([index, expect.any(UnknownOutcome)]);
    expect((await send(() => Response.json({ result: { status: 400, body: { error: "workspace 'lab' exists already" } } }))).message).toBe("workspace 'lab' exists already");
    // Saved but not applied (the web routes' own 500 that says so): done, in its words, never "may or may not" (GPT 4).
    const saved = await send(() => Response.json({ result: { status: 500, body: { error: "saved in household.yaml, but the daemon could not apply it: see its log; scouts may no longer use it" } } }));
    expect(saved).not.toBeInstanceOf(UnknownOutcome);
    expect(saved.message).toBe("saved in household.yaml, but the daemon could not apply it: see its log; scouts may no longer use it");
    // The control layer's own refusal, its error alone: its words.
    expect((await send(() => Response.json({ error: "bad request" }, { status: 400 }))).message).toBe("daemon: bad request");
  } finally {
    daemon.release();
  }
});

test("`house create` says it is done only on an answer that is one: a result with an error beside it, a success with no workspace, or one saying a refusal, is unknown, sent once, nothing done here", async () => {
  const { paths } = household();
  const daemon = await holdInstanceLock(paths.stateDir);
  try {
    for (const reply of [
      { result: { status: 201, body: { house: null } } },
      { error: "failed", result: { status: 201, body: { house: { name: "lab", pets: [], channels: [] } } } },
      { result: { status: 201, body: { error: "refused", house: false } } },
      { result: { status: 201, body: { house: { name: "other", pets: [], channels: [] } } } },
    ]) {
      let asked = 0;
      const server = Bun.serve({ unix: paths.socket, fetch: () => { asked++; return Response.json(reply); } });
      try {
        const created = await run(tempDir(), { HOUSEHOLD_CONFIG_DIR: dirname(paths.configFile), HOUSEHOLD_STATE_DIR: paths.stateDir }, "create", "lab");
        expect([JSON.stringify(reply), created.code, created.out, created.err, asked]).toEqual([JSON.stringify(reply), 1, "", expect.stringContaining("Household did not answer clearly"), 1]);
      } finally { server.stop(true); }
    }
    expect(houses(paths)).toBe(CONFIG);
  } finally {
    daemon.release();
  }
}, 30_000);

test("`house plugin disable` says the plugin is off only on the disable route's own answer for that plugin: another plugin's, one without what is shown, or an id alone, is unknown, sent once, nothing done here", async () => {
  const { paths, store } = household();
  const daemon = await holdInstanceLock(paths.stateDir);
  const said: string[] = [];
  const log = console.log;
  console.log = (...words: unknown[]) => { said.push(words.join(" ")); };
  try {
    for (const reply of [
      { plugin: { id: "slack", label: "Slack", state: "disabled" }, done: "turned off" },
      { plugin: { id: "telegram", label: "Telegram" } },
      { plugin: { id: "telegram" } },
      { plugin: { id: "telegram", label: "Telegram", state: "disabled" }, done: "turned on" },
    ]) {
      let asked = 0;
      const server = Bun.serve({ unix: paths.socket, fetch: () => { asked++; return Response.json({ result: { status: 200, body: reply } }); } });
      try {
        const config = store();
        const failed = await failsAsync(() => runPlugins(paths, config, "plugin", ["disable", "telegram"], {}, undefined, undefined, (plan) => editOrRoute({ paths, store: () => config }, plan)));
        expect([JSON.stringify(reply), failed, asked]).toEqual([JSON.stringify(reply), expect.any(UnknownOutcome), 1]);
      } finally { server.stop(true); }
    }
    expect([said, houses(paths)]).toEqual([[], CONFIG]);
  } finally {
    console.log = log;
    daemon.release();
  }
});

test("M2: `house plugin disable` while a sign-in renewal finishes takes the route's turning-off answer and says it plainly, sent once, nothing done here; a turning-off answer of another shape is still unknown", async () => {
  const { paths, store } = household();
  const daemon = await holdInstanceLock(paths.stateDir);
  const said: string[] = [];
  const log = console.log;
  console.log = (...words: unknown[]) => { said.push(words.join(" ")); };
  const reason = "turning off: a sign-in renewal is finishing (at most 180 s)";
  const answered = async (reply: unknown) => {
    let asked = 0;
    const server = Bun.serve({ unix: paths.socket, fetch: () => { asked++; return Response.json({ result: { status: 200, body: reply } }); } });
    try {
      const config = store();
      const outcome = await runPlugins(paths, config, "plugin", ["disable", "telegram"], {}, undefined, undefined, (plan) => editOrRoute({ paths, store: () => config }, plan)).catch((error: unknown) => error);
      return { outcome, asked };
    } finally { server.stop(true); }
  };
  try {
    expect(await answered({ plugin: { id: "telegram", label: "Telegram", state: "disabling", reason }, done: reason })).toEqual({ outcome: true, asked: 1 });
    expect(await answered({ plugin: { id: "telegram", label: "Telegram", state: "active" }, done: "turning off: once the reload under way gets to it" })).toEqual({ outcome: true, asked: 1 });
    expect(said).toEqual([
      "plugin Telegram: turning off: a sign-in renewal is finishing (at most 180 s); `house plugin ls` shows when it is off",
      "plugin Telegram: turning off: once the reload under way gets to it; `house plugin ls` shows when it is off",
    ]);
    for (const done of ["turning off", "turning off: ", "turning off: a\nsecond line", "turning on: soon", `turning off: ${"x".repeat(301)}`]) {
      const { outcome, asked } = await answered({ plugin: { id: "telegram", label: "Telegram", state: "disabling" }, done });
      expect([done, outcome, asked]).toEqual([done, expect.any(UnknownOutcome), 1]);
    }
    expect([said.length, houses(paths)]).toEqual([2, CONFIG]);
  } finally {
    console.log = log;
    daemon.release();
  }
});

test("another command's lock is tried again only within the wait: a try is never begun past it, and a wait never sleeps past it", async () => {
  const { paths, deps } = household();
  const other = await holdInstanceLock(paths.stateDir, { holder: "cli" });
  let clock = 0;
  const slept: number[] = [];
  // The clock jumps past the wait during the first sleep, and the other command lets go then: no try is begun after it.
  const sleep = async (ms: number) => { slept.push(ms); clock = 5_100; other.release(); };
  const refused = await failsAsync(() => editOrRoute(deps({ now: () => clock, sleep }), { daemon: "unused", here: (config) => config.createHouse("lab") }));
  expect(refused.message).toContain("a `house` command is changing the config");
  expect(houses(paths)).toBe(CONFIG);
  // Near the end of the wait, a sleep is cut to what is left.
  const again = await holdInstanceLock(paths.stateDir, { holder: "cli" });
  clock = 0;
  slept.length = 0;
  // The first sleep ends 50 ms before the wait does: the next is cut to those 50 ms, and no try follows it.
  await failsAsync(() => editOrRoute(deps({ now: () => clock, sleep: async (ms) => { slept.push(ms); clock = slept.length === 1 ? 4_950 : clock + ms; } }), { daemon: "unused", here: (config) => config.createHouse("lab") }));
  expect(slept).toEqual([100, 50]);
  again.release();
});

test("the first change of a config whose folder isn't there yet, named by a relative path or through a link among its folders, is this command's own (one path before and after its folder is made)", async () => {
  // A relative folder, from where the command runs.
  const cwd = tempDir();
  const relative = await run(cwd, { HOUSEHOLD_CONFIG_DIR: "rel/cfg", HOUSEHOLD_STATE_DIR: join(cwd, "state") }, "create", "lab");
  expect([relative.code, relative.err]).toEqual([0, ""]);
  expect(readFileSync(join(cwd, "rel", "cfg", "household.yaml"), "utf8")).toContain("lab:");
  // Through a link to a folder elsewhere, the config's own folder not made yet.
  const real = tempDir(), links = tempDir();
  symlinkSync(real, join(links, "linked"));
  const linked = await run(tempDir(), { HOUSEHOLD_CONFIG_DIR: join(links, "linked", "new"), HOUSEHOLD_STATE_DIR: join(tempDir(), "state") }, "create", "lab");
  expect([linked.code, linked.err]).toEqual([0, ""]);
  expect(readFileSync(join(real, "new", "household.yaml"), "utf8")).toContain("lab:");
}, 30_000);

test("a scope begun before the config's folder is there admits its later changes after it is made: through a link among its folders, or by a relative path, one path for both", async () => {
  const real = tempDir(), links = tempDir();
  symlinkSync(real, join(links, "linked"));
  const cwd = tempDir();
  for (const [dir, written] of [[join(links, "linked", "new"), join(real, "new", "household.yaml")], ["rel/cfg", join(cwd, "rel", "cfg", "household.yaml")]] as const) {
    const before = process.cwd();
    process.chdir(cwd);
    try {
      const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: dir, HOUSEHOLD_STATE_DIR: join(tempDir(), "state") });
      const path = canonicalConfigPath(paths.configFile);
      await editOrRoute({ paths, store: (gate) => new ConfigStore(paths.configFile, knownChannelKinds, [], undefined, undefined, undefined, gate) }, { daemon: "unused", here: async (config) => {
        await config.createHouse("lab"); // makes the folder
        await config.createHouse("den"); // admitted after it is there
      } });
      expect([dir, canonicalConfigPath(paths.configFile)]).toEqual([dir, path]);
      expect(readFileSync(written, "utf8")).toMatch(/lab:[\s\S]*den:/);
    } finally { process.chdir(before); }
  }
}, 30_000);

async function run(cwd: string, dirs: Record<string, string>, ...args: string[]) {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "..", "src", "cli", "main.ts"), ...args], { cwd, env: { ...process.env, ...dirs }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

test("G2's offline check fails closed: a name is free only when its records say so for certain; their owner's row missing or older, side files with no database, or tables not of this build's shape refuse the creation", async () => {
  const cases: [string, (database: string) => void, string][] = [
    ["owner row missing", (database) => { const db = new Database(database); db.run("DELETE FROM owner_versions WHERE owner = 'source-host'"); db.close(); }, "no records of credential sources yet"],
    ["owner older", (database) => { const db = new Database(database); db.run("UPDATE owner_versions SET version = 3 WHERE owner = 'source-host'"); db.close(); }, "an older Household's"],
    ["tables reshaped", (database) => { const db = new Database(database); db.run("ALTER TABLE source_houses RENAME COLUMN revision TO kept"); db.close(); }, "not as this Household keeps them"],
    ["side files, no database", (database) => { rmSync(database); for (const suffix of ["-shm", "-journal"]) rmSync(`${database}${suffix}`, { force: true }); writeFileSync(`${database}-wal`, "left"); }, "its database is gone but its -wal is there"],
  ];
  for (const [what, damage, words] of cases) {
    const { paths } = household();
    const store = new SqliteStore(paths.database);
    store.sourceHouses.track("github-app", "github-app", "lab", 1);
    store.close();
    damage(paths.database);
    const refused = await house(paths, "create", "lab");
    expect([what, refused.code, refused.err]).toEqual([what, 1, expect.stringContaining(words)]);
    expect(houses(paths)).toBe(CONFIG);
  }
}, 60_000);

test("with a restore not finished, a command reads nothing of the database before it refuses: its side files as they were, bytes and all (no -shm made)", async () => {
  const { paths } = household();
  const db = new Database(paths.database);
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA wal_autocheckpoint = 0");
  db.run("CREATE TABLE marks (name TEXT)");
  db.run("INSERT INTO marks VALUES ('kept')");
  // Its WAL as a writer killed midway leaves it: there, its index not.
  const wal = readFileSync(`${paths.database}-wal`);
  const main = readFileSync(paths.database);
  db.close();
  writeFileSync(`${paths.database}-wal`, wal);
  writeFileSync(paths.database, main);
  rmSync(`${paths.database}-shm`, { force: true });
  writeFileSync(restoreMarkerFile(paths.stateDir), "{ not finished");
  const sides = () => ["", "-wal", "-shm", "-journal"].map((suffix) => [suffix, existsSync(`${paths.database}${suffix}`) ? readFileSync(`${paths.database}${suffix}`).toString("base64") : null]);
  const before = sides();
  for (const args of [["key", "add", "spare", "--provider", "anthropic", "--value", "sk-ant-api03-a-key-0123456789"], ["secret", "add", "work", "token", "--host", "api.example.com", "--env", "TOKEN", "--value", "v"], ["secret", "set", "work", "token", "--env", "TOKEN2"], ["create", "lab"]]) {
    const ran = await house(paths, ...args);
    expect([args.join(" "), ran.code, ran.err]).toEqual([args.join(" "), 1, expect.stringContaining("a migration restore did not finish")]);
  }
  expect(sides()).toEqual(before);
  expect(houses(paths)).toBe(CONFIG);
}, 60_000);

test("offline `plugin disable` reads the plugins' records only when it can tell them: a newer Household's (their owner past this build's) refuses it, nothing written", async () => {
  const { paths } = household();
  new SqliteStore(paths.database).close();
  const db = new Database(paths.database);
  db.run("UPDATE owner_versions SET version = 999 WHERE owner = 'plugin-host'");
  db.close();
  const refused = await house(paths, "plugin", "disable", "claude-code");
  expect([refused.code, refused.err]).toEqual([1, expect.stringContaining("can't read its local plugins' records")]);
  expect(houses(paths)).toBe(CONFIG);
}, 30_000);

test("volume set through a running Household: sent with the revision of the volume it answered with, only when that volume holds what the question was asked on; one changed there since is refused, nothing sent", async () => {
  const { paths, store } = household();
  const folder = tempDir();
  mkdirSync(join(folder, "data"));
  await store().putVolume("work", "data", { path: join(folder, "data"), access: "read", bots: [] }, { create: true });
  const view = (bots: string[]) => ({ volumes: [{ name: "data", path: join(folder, "data"), access: "read", bots, note: null, target: "/volumes/data", present: true, problem: null, revision: "0123456789abcdef" }], homes: [] });
  let shown = view([]);
  const control = await serveControl(paths.socket, { "/api": async (body) => ((body as ApiCall).method === "GET" ? { status: 200, body: shown } : { status: 500, body: null }) });
  try {
    const sent: Routed[] = [];
    const edit = async <T,>(plan: EditPlan<T>) => {
      if (typeof plan.daemon === "string") throw new Error(plan.daemon);
      return { via: "daemon" as const, value: await plan.daemon(async (call) => { sent.push(call); return { house: { name: "work", pets: [], channels: [] } }; }) };
    };
    await runVolumes(paths, store(DENY_WRITES), edit, async () => {}, ["set", "work", "data"], { note: "mine" });
    expect(sent).toEqual([{ method: "PUT", path: "/api/houses/work/volumes/data", body: { path: join(folder, "data"), access: "read", bots: [], note: "mine", revision: "0123456789abcdef" }, expects: "house", of: "work" }]);
    // The running Household's volume holds another bot now (a save there since this command read the file): refused.
    shown = view(["sibling"]);
    expect((await failsAsync(() => runVolumes(paths, store(DENY_WRITES), edit, async () => {}, ["set", "work", "data"], { note: "mine" }))).message).toContain("volume 'work/data' changed while you were answering");
    expect(sent).toHaveLength(1);
    // Household not answering the read (starting, stopping): said as that, never as a change made meanwhile.
    await control.stop();
    const silent = await failsAsync(() => runVolumes(paths, store(DENY_WRITES), edit, async () => {}, ["set", "work", "data"], { note: "mine" }));
    expect(silent.message).toContain("does not answer");
    expect(silent.message).not.toContain("changed while you were answering");
    expect(sent).toHaveLength(1);
  } finally { await control.stop(); }
});

test("volume set: the volume as shown is the one changed: changed meanwhile (between the question and the lock), refused, nothing written over", async () => {
  const { paths, store } = household();
  const folder = tempDir();
  mkdirSync(join(folder, "data"));
  await store().putVolume("work", "data", { path: join(folder, "data"), access: "read", bots: [] }, { create: true });
  const before = houses(paths);
  const edit = async <T,>(plan: EditPlan<T>) => {
    // Another editor changes it after it was read for the question, before this command's lock.
    await store().putVolume("work", "data", { path: join(folder, "data"), access: "read", bots: [], note: "changed meanwhile" });
    return editOrRoute({ paths, store }, plan);
  };
  expect((await failsAsync(() => runVolumes(paths, store(DENY_WRITES), edit, async () => {}, ["set", "work", "data"], { note: "mine" }))).message).toContain("volume 'work/data' changed while you were answering");
  expect(houses(paths)).not.toBe(before);
  expect(houses(paths)).toContain("changed meanwhile");
  expect(houses(paths)).not.toContain("mine");
});

test("volume set with Household stopped, against another command's change from another state folder after its read: refused by the write itself, under the file's lock; the removed bot gets nothing back (GPT r2 H3)", async () => {
  const configDir = tempDir();
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: configDir, HOUSEHOLD_STATE_DIR: tempDir() });
  const other = resolvePaths({ HOUSEHOLD_CONFIG_DIR: configDir, HOUSEHOLD_STATE_DIR: tempDir() });
  writeFileSync(paths.configFile, "houses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {}\n      helper: {}\n");
  const store = (gate?: WriteGate) => new ConfigStore(paths.configFile, knownChannelKinds, [], undefined, undefined, undefined, gate);
  const folder = tempDir();
  await store().putVolume("work", "data", { path: folder, access: "read", bots: ["sibling", "helper"] }, { create: true });
  // This command's write, held at its entry (after its own read and check) while a command of another state folder
  // (its own lock, the same file) takes helper off.
  const edit = async <T,>(plan: EditPlan<T>) => editOrRoute({ paths, store: (gate) => {
    const held = store(gate);
    const put = held.putVolume.bind(held);
    held.putVolume = async (...args: Parameters<typeof held.putVolume>) => {
      await editOrRoute({ paths: other, store: (otherGate) => store(otherGate) }, { daemon: "unused", here: async (theirs) => { await theirs.putVolume("work", "data", { path: folder, access: "read", bots: ["sibling"] }); } });
      return put(...args);
    };
    return held;
  } }, plan);
  const refused = await failsAsync(() => runVolumes(paths, store(DENY_WRITES), edit, async () => {}, ["set", "work", "data"], { note: "mine" }));
  expect(refused.message).toContain("The volume changed");
  const written = readFileSync(paths.configFile, "utf8");
  expect(written).not.toContain("mine");
  expect((await store().load()).houses[0]!.volumes).toEqual([{ name: "data", path: folder, access: "read", bots: ["sibling"] }]);
});
