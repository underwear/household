import { expect, test } from "bun:test";
import { fstatSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { BACKGROUND_MARK, ensureDaemon, onboardingDaemon, pluginSetupPath, startDetached, type Spawner } from "../../src/cli/background-daemon";
import { tempDir } from "../helpers";

/*
 * `house onboard` with no Household running (M1): what it asks of one (a plugin's setup, a Claude sign-in's VM) brings
 * one up in the background, never in its own process, waits for it (bounded), and says in plain words when it does not
 * come. The daemon's answer and the starter are injected.
 */

const TELEGRAM = { id: "telegram", label: "Telegram", on: true, kinds: ["telegram-dm", "telegram-group"] };

/** A Household that answers once it was started and asked `after` times since; how often it was started and asked. */
function household(after: number) {
  const state = { started: 0, asked: 0 };
  return {
    state,
    up: async () => { state.asked++; return state.started > 0 && state.asked > after ? "running" as const : undefined; },
    start: () => { state.started++; },
  };
}

test("no Household running: a plugin's setup path starts one in the background, waits until it answers, then goes on", async () => {
  const daemon = household(3);
  const said: string[] = [];
  const ensure = () => ensureDaemon({ up: daemon.up, start: daemon.start, log: "/state/daemon.log", say: (text) => void said.push(text), wait: async () => {} });
  const path = pluginSetupPath([TELEGRAM], ensure);
  expect(await path("telegram-dm", "bot-name")).toBe("/api/plugins/telegram/setup/bot-name");
  expect(daemon.state.started).toBe(1);
  expect(said).toEqual(["Starting Household…"]);
  // Running now: asked, never started again.
  expect(await path("telegram-group", "watch")).toBe("/api/plugins/telegram/setup/watch");
  expect(daemon.state.started).toBe(1);
});

test("a Household started in the background that never answers: a bounded wait, then plain words saying what to do", async () => {
  const daemon = household(Number.POSITIVE_INFINITY);
  let clock = 0;
  const realNow = Date.now;
  Date.now = () => clock;
  try {
    const ensure = ensureDaemon({ up: daemon.up, start: daemon.start, log: "/state/daemon.log", say: () => {}, timeoutMs: 10_000, wait: async (ms) => { clock += ms; } });
    // Never told to start another (it would meet the first one's lock): it may still be starting.
    const said = await ensure.then(() => "", (error: Error) => error.message);
    expect(said).toBe("Household did not answer within 10 s of starting in the background: it may still be starting: check `house status`, or see its log: /state/daemon.log; then run `house onboard --cli` again (what is set up so far is kept)");
    expect(said).not.toContain("house start");
  } finally { Date.now = realNow; }
  expect(daemon.state.started).toBe(1);
});

test("a Household that answers while still starting is waited for until it runs, never started again; one that never runs is said so", async () => {
  let asked = 0, started = 0;
  const said: string[] = [];
  // `starting` (its API and first reload not there yet) for three answers, then `running`.
  const up = async () => (++asked > 3 ? "running" as const : "starting" as const);
  await ensureDaemon({ up, start: () => { started++; }, log: "/state/daemon.log", say: (text) => void said.push(text), wait: async () => {} });
  expect([started, asked, said]).toEqual([0, 4, ["Household is starting: waiting for it…"]]);
  let clock = 0;
  const realNow = Date.now;
  Date.now = () => clock;
  try {
    const never = ensureDaemon({ up: async () => "starting", start: () => { started++; }, log: "/state/daemon.log", say: () => {}, startingMs: 10_000, wait: async (ms) => { clock += ms; } });
    expect(await never.then(() => "", (error: Error) => error.message)).toBe("Household did not finish starting within 10 s: it may still be starting: check `house status`, or see its log: /state/daemon.log; then run `house onboard --cli` again (what is set up so far is kept)");
  } finally { Date.now = realNow; }
  expect(started).toBe(0);
});

test("one that answers in time but takes minutes to finish starting (its first reload boots every bot) is waited for, saying so about every 15 s, and started once", async () => {
  let clock = 0, started = 0;
  const said: string[] = [];
  // Silent for 20 s, then starting for four minutes: past the 60 s it has to answer, within the five once it has.
  const up = async () => (started === 0 || clock < 20_000 ? undefined : clock < 260_000 ? "starting" as const : "running" as const);
  await ensureDaemon({ up, start: () => { started++; }, log: "/state/daemon.log", say: (text) => void said.push(text), wait: async (ms) => { clock += ms; }, now: () => clock });
  expect(started).toBe(1);
  expect(said[0]).toBe("Starting Household…");
  // Said from when it answers (20 s), then every 15 s until it runs (260 s).
  expect(said.slice(1)).toEqual(Array.from({ length: 16 }, (_, n) => `Household is still starting (${20 + 15 * n} s)…`));
  // Past the five minutes once it answered: the existing words, and still no second start.
  clock = 0;
  const stuck = await ensureDaemon({ up: async () => (clock < 20_000 ? undefined : "starting"), start: () => { started++; }, log: "/state/daemon.log", say: () => {}, wait: async (ms) => { clock += ms; }, now: () => clock }).then(() => "", (error: Error) => error.message);
  expect(stuck).toBe("Household did not finish starting within 300 s: it may still be starting: check `house status`, or see its log: /state/daemon.log; then run `house onboard --cli` again (what is set up so far is kept)");
  expect([started, clock]).toEqual([2, 320_000]);
});

test("a plugin off, failed or unknown is said before anything is started", async () => {
  const daemon = household(0);
  const ensure = () => ensureDaemon({ up: daemon.up, start: daemon.start, log: "l", say: () => {}, wait: async () => {} });
  await expect(pluginSetupPath([{ ...TELEGRAM, on: false }], ensure)("telegram-dm", "watch")).rejects.toThrow("plugin Telegram is off: turn it on first (`house plugin enable telegram`)");
  await expect(pluginSetupPath([{ ...TELEGRAM, on: false, failed: true }], ensure)("telegram-dm", "watch")).rejects.toThrow("plugin Telegram is not working");
  await expect(pluginSetupPath([TELEGRAM], ensure)("matrix-room", "watch")).rejects.toThrow("no messenger sets up channels of kind matrix-room");
  expect(daemon.state.started).toBe(0);
});

/** A spawner that records what it would start, and with what. */
function recording() {
  const spawned: { command: string[]; options: Parameters<Spawner>[1]; unref: boolean; mark: string }[] = [];
  const spawn: Spawner = (command, options) => {
    // What descriptor 3 holds as the child would read it (it is closed once the spawn is done).
    const bytes = Buffer.alloc(64);
    const mark = bytes.subarray(0, readSync(options.stdio[3], bytes, 0, 64, 0)).toString("utf8");
    const one = { command, options, unref: false, mark };
    spawned.push(one);
    return { unref: () => { one.unref = true; } };
  };
  return { spawned, spawn };
}

test("startDetached on a first run: the state folder made (0700) before its log is opened (0600), and Household started detached from the terminal", () => {
  const stateDir = join(tempDir(), "fresh", "state"); // not there yet, nor its parent
  const { spawned, spawn } = recording();
  startDetached({ execPath: "/usr/local/bin/house", argv: ["/usr/local/bin/house", "onboard"], env: { HOUSEHOLD_STATE_DIR: stateDir }, stateDir, spawn });
  expect(statSync(stateDir).mode & 0o777).toBe(0o700);
  expect(statSync(join(stateDir, "daemon.log")).mode & 0o777).toBe(0o600);
  expect(spawned).toHaveLength(1);
  // Marked as Household's own background start on descriptor 3 (`house stop` stops only such a one), the given
  // environment as it was, the mark's file already gone.
  expect(spawned[0]!.options).toMatchObject({ detached: true, env: { HOUSEHOLD_STATE_DIR: stateDir } });
  expect(spawned[0]!.options.env).toEqual({ HOUSEHOLD_STATE_DIR: stateDir });
  expect(spawned[0]!.options.stdio[0]).toBe("ignore");
  expect(typeof spawned[0]!.options.stdio[1]).toBe("number");
  expect(spawned[0]!.mark).toBe(BACKGROUND_MARK);
  expect(readdirSync(stateDir)).toEqual(["daemon.log"]);
  expect(() => fstatSync(spawned[0]!.options.stdio[3])).toThrow(); // closed here once handed over
  expect(spawned[0]!.unref).toBe(true);
  // A second start appends to the same log.
  startDetached({ execPath: "/usr/local/bin/house", argv: ["/usr/local/bin/house"], env: {}, stateDir, spawn });
  expect(readFileSync(join(stateDir, "daemon.log"), "utf8")).toBe("");
});

test("startDetached runs `house start` as this command was run: the compiled binary itself, or bun with the checkout's main.ts made absolute", () => {
  const stateDir = tempDir();
  const { spawned, spawn } = recording();
  startDetached({ execPath: "/usr/local/bin/house", argv: ["/usr/local/bin/house", "onboard"], env: {}, stateDir, spawn });
  // A compiled Bun executable's argv[1] is its own path inside its bundle: no script.
  startDetached({ execPath: "/usr/local/bin/house", argv: ["bun", "/$bunfs/root/house", "onboard"], env: {}, stateDir, spawn });
  startDetached({ execPath: "/opt/bun/bin/bun", argv: ["/opt/bun/bin/bun", "src/cli/main.ts", "onboard"], env: {}, stateDir, spawn });
  expect(spawned.map((each) => each.command)).toEqual([
    ["/usr/local/bin/house", "start"],
    ["/usr/local/bin/house", "start"],
    ["/opt/bun/bin/bun", resolve("src/cli/main.ts"), "start"],
  ]);
});

test("onboarding's setup path brings Household up through the background starter, never in its own process, and says nothing as it starts it", async () => {
  let started = 0, up = false;
  const said: string[] = [];
  const daemon = onboardingDaemon({ plugins: [TELEGRAM], up: async () => (up ? "running" : undefined), start: () => { started++; up = true; }, log: "/state/daemon.log", say: (text) => void said.push(text) });
  expect(await daemon.setupPath("telegram-dm", "bot-name")).toBe("/api/plugins/telegram/setup/bot-name");
  expect(started).toBe(1);
  await daemon.ensure();
  expect(started).toBe(1);
  expect(said).toEqual([]);
});

test("onboarding's quiet start names its log only when Household does not come", async () => {
  let clock = 0;
  const said: string[] = [];
  const daemon = onboardingDaemon({ plugins: [TELEGRAM], up: async () => undefined, start: () => {}, log: "/state/daemon.log", say: (text) => void said.push(text) });
  const realNow = Date.now;
  const realSleep = Bun.sleep;
  Date.now = () => clock;
  Bun.sleep = (async (ms: number) => { clock += ms; }) as typeof Bun.sleep;
  try {
    expect(await daemon.ensure().then(() => "", (error: Error) => error.message)).toContain("see its log: /state/daemon.log");
  } finally { Date.now = realNow; Bun.sleep = realSleep; }
  expect(said).toEqual([]);
});

test("main.ts wires house onboard's daemon through onboardingDaemon: runDaemon (Household in this process) only for `house start` and onboarding's last step", () => {
  const main = readFileSync(join(import.meta.dir, "..", "..", "src", "cli", "main.ts"), "utf8");
  const onboarding = main.slice(main.indexOf("async function startOnboarding("), main.indexOf("async function checkUp("));
  expect(onboarding).toContain("onboardingDaemon({");
  expect(onboarding).toContain("startDetached({");
  // In onboarding, Household runs in this process only as its last step ("Start Household now, in this terminal").
  expect([...onboarding.matchAll(/runDaemon\(/g)].length).toBe(1);
  expect(onboarding).toContain("startDaemon: () => runDaemon(paths, undefined, { launch: \"terminal\" }),");
  expect([...main.matchAll(/runDaemon\(/g)].length).toBe(2);
});
