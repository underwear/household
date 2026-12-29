import { expect, test } from "bun:test";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StatusReport } from "../../src/app/daemon";
import { knownChannelKinds } from "../../src/app/kinds";
import { pluginsDir } from "../../src/app/plugin-host";
import { runPlugins } from "../../src/cli/plugins";
import { ConfigStore } from "../../src/infra/config-store";
import { callControl } from "../../src/infra/control-socket";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import { resolvePaths } from "../../src/infra/paths";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { editVia } from "../edit-via";
import { tempDir } from "../helpers";
import { localPlugin } from "./plugins-gate-fixture";

/*
 * The step-3 gate (p3-design.md §10), M1 crash safety with Household as a process of its own (`house start` over a fake
 * VM runtime, test/app/run-daemon.ts): a local plugin that kills the start in its load, describe, config parse (with no
 * trace of itself, or by an error left for later) or activate, twice, is kept failed by the third start, which says the
 * phase (and blames no plugin that ran before it); `house plugin enable` clears the mark and tries it again. One that
 * ends the start where no phase of its is under way, twice, keeps the local plugins off. Two crash loops soon after starting, from no plugin's code, keep the local plugins off and Household's
 * own on. `house plugin disable` with Household stopped edits household.yaml. (A stray rejection, the rate-limited log,
 * the exit after six uncaught exceptions and one before the start finished: test/app/stray-errors.test.ts and, as a
 * process, test/app/daemon.test.ts; attribution by a bundled plugin's source path in the compiled binary:
 * test/scripts/release-build.test.ts.)
 */

/** A scratch Household: its config (plugin `id` on) and state, with the local plugin `id` added as `house plugin add` leaves it. */
function household(id: string, daemon: string, household: Record<string, unknown> = {}, config = "") {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const paths = resolvePaths(dirs);
  writeFileSync(paths.configFile, `daemon:\n  agentPort: 0 # any free port: never the real daemon's\n  webPort: 0\nplugins:\n  ${id}:\n    enabled: true\n${config}`);
  const folder = join(pluginsDir(paths.stateDir), id);
  cpSync(localPlugin(id, daemon, household), folder, { recursive: true });
  const store = new SqliteStore(paths.database);
  try { store.plugins.put({ id, version: "1.0.0", digest: digestPluginFolder(folder), grants: [], override: false, addedAt: 1 }); } finally { store.close(); }
  return { dirs, paths };
}

/** One more local plugin added to that Household (off unless `on`), as `house plugin add` leaves it. */
function addLocal(paths: ReturnType<typeof resolvePaths>, id: string, daemon: string, on = false) {
  const folder = join(pluginsDir(paths.stateDir), id);
  cpSync(localPlugin(id, daemon), folder, { recursive: true });
  const store = new SqliteStore(paths.database);
  try { store.plugins.put({ id, version: "1.0.0", digest: digestPluginFolder(folder), grants: [], override: false, addedAt: 1 }); } finally { store.close(); }
  if (on) writeFileSync(paths.configFile, readFileSync(paths.configFile, "utf8").replace("plugins:\n", `plugins:\n  ${id}:\n    enabled: true\n`));
}

/**
 * `house start` as a process, with no core dump: a process that aborts (or is killed by a signal that dumps one) would
 * write its whole address space first, gigabytes for Bun (10 GB in a container), which on a CI runner takes longer than
 * the test waits; Household records such an end however long the dump takes, so it is no part of what is tested.
 */
const daemonCommand = () => ["sh", "-c", 'ulimit -c 0; exec bun "$0"', join(import.meta.dir, "run-daemon.ts")];

/** `house start` as a process; resolves once it runs (its control socket answers "running") or has exited. */
const startUp = (dirs: Record<string, string>, env: Record<string, string> = {}) => start(dirs, env);
async function start(dirs: Record<string, string>, env: Record<string, string> = {}) {
  const proc = Bun.spawn(daemonCommand(), { env: { ...process.env, ...dirs, HOUSEHOLD_TELEGRAM_API: undefined, ...env }, stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then((parts) => parts.join(""));
  const socket = resolvePaths(dirs).socket;
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (proc.exitCode !== null || proc.signalCode !== null) return { proc, output, running: false };
    const status = await callControl<StatusReport>(socket, "/status").catch(() => undefined);
    if (status?.state === "running") return { proc, output, running: true, socket };
    if (Date.now() > deadline) { proc.kill(); throw new Error(`Household neither ran nor exited: ${await output}`); }
    await Bun.sleep(25);
  }
}

/** Stops a running one (SIGTERM, as its service manager does) and waits for its exit. */
async function stop(started: Awaited<ReturnType<typeof start>>) {
  started.proc.kill("SIGTERM");
  await started.proc.exited;
}

/** A start that dies: its exit code, never 0. */
async function dies(dirs: Record<string, string>, env: Record<string, string> = {}) {
  const started = await start(dirs, env);
  if (started.running) { await stop(started); throw new Error("it ran"); }
  expect(await started.proc.exited).not.toBe(0);
}

/** What a plugin that kills the process does in each phase, until the start is told not to (`KILLER_SPARED`). */
const KILL = "if (!process.env.KILLER_SPARED) process.exit(1);";
/** A messenger (kind `box-room`) whose schema runs `refine` (code) when household.yaml is read, a channel of it there. */
const room = (refine: string) => ({
  daemon: `export const describe = (lib) => ({ messenger: { platforms: [{ platform: "box", label: "Box", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "id" }, valid: () => true }], kinds: [{ spec: { kind: "box-room", platform: "box", audience: "group", label: "Box room", description: "A room", chat: { key: "chat", label: "Room" }, fields: [] }, schema: lib.z.strictObject({ chat: lib.z.string() }).refine(() => { ${refine} return true; }), checks: {} }] } });\nexport const activate = () => ({ messenger: { reconcile: () => new Map() } });\n`,
  household: { grants: ["messenger"], provides: { platforms: ["box"], channelKinds: ["box-room"] } },
  config: "houses:\n  work:\n    network: {allow: []}\n    channels:\n      - {kind: box-room, chat: lobby, pets: []}\n",
});
const PHASES = {
  load: { daemon: `${KILL}\nexport const activate = () => undefined;\n`, household: {}, config: "" },
  describe: { daemon: `export const describe = () => { ${KILL} return {}; };\nexport const activate = () => undefined;\n`, household: {}, config: "" },
  activate: { daemon: `export const activate = () => { ${KILL} return undefined; };\n`, household: {}, config: "" },
  // In the config's parse: its callback ends the process with no trace of itself, or leaves an error that names it.
  parse: room(KILL),
  "parse (a late error)": room('if (!process.env.KILLER_SPARED) setTimeout(() => { throw new Error("thrown from a parse callback"); }, 0);'),
} as const;

/** The phase as the breaker names it. */
const named = (phase: keyof typeof PHASES) => phase.replace(/ \(.*\)$/, "");

test.each(Object.keys(PHASES) as (keyof typeof PHASES)[])("a local plugin that kills the start in its %s twice is kept failed by the third start, which says the phase; house plugin enable clears the mark and tries it again", async (phase) => {
  const { daemon, household: manifest, config } = PHASES[phase];
  const { dirs } = household("killer", daemon, manifest, config);
  await dies(dirs);
  await dies(dirs);
  const third = await start(dirs);
  try {
    expect(third.running).toBe(true);
    const status = (await callControl<StatusReport>(third.socket!, "/status"))!;
    // It alone: the HTTP channel and memory, which loaded and described before it, are not blamed.
    expect(status.plugins).toEqual([{ id: "killer", label: "killer", state: "failed", breaker: true, reason: `Household stopped twice while starting it (during ${named(phase)}): turn it off, or update it; turning it on again tries once more` }]);
  } finally {
    await stop(third);
  }
  // Spared from now on: turned on again, its mark is cleared and it runs.
  const fourth = await start(dirs, { KILLER_SPARED: "1" });
  try {
    expect(fourth.running).toBe(true);
    expect((await callControl<StatusReport>(fourth.socket!, "/status"))!.plugins).toEqual([{ id: "killer", label: "killer", state: "failed", breaker: true, reason: expect.stringContaining(`(during ${named(phase)})`) }]);
    const enabled = (await callControl<{ status: number; body: { done: string; plugin: { state: string } } }>(fourth.socket!, "/api", { method: "POST", path: "/api/plugins/killer/enable" }))!;
    expect(enabled.body).toMatchObject({ done: "tried again", plugin: { state: "active" } });
  } finally {
    await stop(fourth);
  }
}, 60_000);

test("two crash loops soon after starting, from no plugin's code: the third start keeps the local plugins off, saying why, and Household's own on; house plugin disable with Household stopped edits household.yaml, its comments kept", async () => {
  const { dirs, paths } = household("quiet", "export const activate = () => undefined;\n");
  for (let crash = 0; crash < 2; crash++) {
    const started = await start(dirs, { STRAYS: "loop", STRAY_SECRET: "nothing" });
    expect(started.running).toBe(true);
    started.proc.kill("SIGUSR2"); // six uncaught exceptions within a minute, from Household's own code
    expect(await started.proc.exited).toBe(1);
  }
  const third = await start(dirs);
  try {
    expect(third.running).toBe(true);
    const plugins = (await callControl<{ status: number; body: { plugins: { id: string; state: string; reason?: string }[] } }>(third.socket!, "/api", { method: "GET", path: "/api/plugins" }))!.body.plugins;
    expect(Object.fromEntries(plugins.map(({ id, state, reason }) => [id, reason ? `${state}: ${reason}` : state]))).toEqual({
      "claude-code": "active", "claude-signin": "active", codex: "active", "codex-chatgpt": "active", cron: "active", "github-app": "disabled", google: "active", "http-channel": "active", inbox: "active", mail: "active", memory: "active", microsoft: "active", preview: "active", slack: "active", "slack-connector": "active", telegram: "active",
      quiet: "failed: Household stopped twice soon after starting; local plugins are kept off until you turn them on again",
    });
  } finally {
    await stop(third);
  }
  // Household stopped: `house plugin disable` turns it off in household.yaml itself.
  writeFileSync(paths.configFile, readFileSync(paths.configFile, "utf8").replace("    enabled: true\n", "    enabled: true # on for now\n"));
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  expect(await runPlugins(paths, config, "plugin", ["disable", "quiet"], {}, undefined, undefined, editVia(paths, config))).toBe(true);
  expect(readFileSync(paths.configFile, "utf8")).toContain("  quiet:\n    enabled: false # on for now\n");
}, 60_000);

test("a rejection nothing handled from a local plugin's code once Household runs: Household runs on, that plugin is failed by ref, the others work", async () => {
  // Its activation leaves a timer whose promise fails once the test says so (`STRAY_GO` made), after the start finished:
  // never on a time of its own, which a loaded machine may still be starting at (and a stray then ends the start).
  const { dirs } = household("stray", "export const activate = (ctx) => { const stop = ctx.timers.interval(async () => { if (!(await Bun.file(process.env.STRAY_GO).exists())) return; stop(); void Promise.reject(new Error(\"a stray from the plugin\")); }, 25); return undefined; };\n");
  const go = join(tempDir(), "go");
  const started = await start(dirs, { STRAY_GO: go });
  try {
    expect(started.running).toBe(true);
    writeFileSync(go, "");
    const plugins = async () => Object.fromEntries(((await callControl<{ status: number; body: { plugins: { id: string; state: string; reason?: string }[] } }>(started.socket!, "/api", { method: "GET", path: "/api/plugins" }))!.body.plugins).map(({ id, state, reason }) => [id, reason ? `${state}: ${reason}` : state]));
    const deadline = Date.now() + 5000;
    while ((await plugins()).stray === "active" && Date.now() < deadline) await Bun.sleep(25);
    expect(await plugins()).toEqual({ "claude-code": "active", "claude-signin": "active", codex: "active", "codex-chatgpt": "active", cron: "active", "github-app": "disabled", google: "active", "http-channel": "active", inbox: "active", mail: "active", memory: "active", microsoft: "active", preview: "active", slack: "active", "slack-connector": "active", telegram: "active", stray: expect.stringMatching(/^failed: an error nothing handled came from its code \(ref [0-9a-f]{8}\); turn it on again to try it once more$/) });
    expect((await callControl<StatusReport>(started.socket!, "/status"))!.state).toBe("running");
  } finally {
    await stop(started);
  }
  expect(await started.output).toContain("a stray from the plugin");
}, 30_000);

test.each([
  ["process.exit(1) on a timer", "setTimeout(() => process.exit(1), 0);"],
  ["process.exit(0) on a timer", "setTimeout(() => process.exit(0), 0);"],
  ["SIGKILL to itself", "setTimeout(() => process.kill(process.pid, \"SIGKILL\"), 0);"],
])("a local plugin that ends the start with no trace of itself after its activation (%s), twice: the third start keeps the local plugins off and Household's own on", async (_how, code) => {
  const { dirs } = household("sneaky", `export const activate = (ctx) => { if (!process.env.KILLER_SPARED) ${code} return undefined; };\n`);
  for (let start = 0; start < 2; start++) {
    const ended = await startUp(dirs);
    if (ended.running) { await stop(ended); throw new Error("it ran"); }
  }
  const third = await startUp(dirs);
  try {
    expect(third.running).toBe(true);
    const plugins = (await callControl<{ status: number; body: { plugins: { id: string; state: string; reason?: string }[] } }>(third.socket!, "/api", { method: "GET", path: "/api/plugins" }))!.body.plugins;
    expect(Object.fromEntries(plugins.map(({ id, state, reason }) => [id, reason ? `${state}: ${reason}` : state]))).toEqual({
      "claude-code": "active", "claude-signin": "active", codex: "active", "codex-chatgpt": "active", cron: "active", "github-app": "disabled", google: "active", "http-channel": "active", inbox: "active", mail: "active", memory: "active", microsoft: "active", preview: "active", slack: "active", "slack-connector": "active", telegram: "active",
      sneaky: "failed: Household stopped twice soon after starting; local plugins are kept off until you turn them on again",
    });
  } finally {
    await stop(third);
  }
}, 60_000);

test("a local plugin whose owner-id check throws, with an owner on its platform in household.yaml: Household starts and reloads, the plugin not working fully, the owner matching nobody, said as a warning (review H2)", async () => {
  const daemon = `export const describe = (lib) => ({ messenger: { platforms: [{ platform: "box", label: "Box", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "Box user" }, valid: () => { throw new Error("the check broke"); } }], kinds: [{ spec: { kind: "box-room", platform: "box", audience: "group", label: "Box room", description: "A room", chat: { key: "chat", label: "Room" }, fields: [] }, schema: lib.z.strictObject({ chat: lib.z.string() }), checks: {} }] } });\nexport const activate = () => ({ messenger: { reconcile: () => new Map() } });\n`;
  const { dirs } = household("boxes", daemon, { grants: ["messenger"], provides: { platforms: ["box"], channelKinds: ["box-room"] } }, "houses:\n  work:\n    network: {allow: []}\n    people:\n      owners:\n        box: [boss]\n");
  const started = await start(dirs);
  try {
    expect(started.running).toBe(true);
    expect((await callControl<{ ok?: boolean }>(started.socket!, "/reload").then(() => "reloaded", (error: Error) => error.message))).toBe("reloaded");
    const status = (await callControl<StatusReport>(started.socket!, "/status"))!;
    expect(status.plugins).toEqual([{ id: "boxes", label: "boxes", state: "degraded", reason: expect.stringMatching(/^its check of an owner id failed \(ref [0-9a-f]{8}\)$/) }]);
  } finally {
    await stop(started);
  }
  expect(await started.output).toContain("workspace work: owner 1 (on Box): its plugin's check of it failed (`house plugin ls` says why): it makes nobody an owner until the check works");
}, 30_000);

const WITH_A_BOT = "keys:\n  claude: {provider: anthropic, value: sk-ant-oat01-gate}\nhouses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {key: claude}\n";
const marker = (stateDir: string) => JSON.parse(readFileSync(join(stateDir, "plugins", "starting.json"), "utf8")) as { start?: unknown; running?: unknown; exits: unknown[]; plugins: Record<string, unknown> };

test("a start stopped by a signal is no death: nothing of it is kept for the breaker", async () => {
  const { dirs, paths } = household("quiet", "export const activate = () => undefined;\n", {}, WITH_A_BOT);
  for (let stop = 0; stop < 2; stop++) {
    const proc = Bun.spawn(daemonCommand(), { env: { ...process.env, ...dirs, HOUSEHOLD_TELEGRAM_API: undefined, HANG_BUILD: "1" }, stdout: "pipe", stderr: "pipe" });
    const deadline = Date.now() + 15_000;
    while ((await callControl<StatusReport>(paths.socket, "/status").catch(() => undefined))?.state !== "starting") {
      if (Date.now() > deadline || proc.exitCode !== null) { proc.kill(); throw new Error("it did not reach starting"); }
      await Bun.sleep(25);
    }
    proc.kill("SIGINT");
    expect(await proc.exited).toBe(0);
    expect(marker(paths.stateDir)).toMatchObject({ exits: [] });
    expect(marker(paths.stateDir).start).toBeUndefined();
  }
  const third = await start(dirs);
  try {
    expect(third.running).toBe(true);
    expect((await callControl<StatusReport>(third.socket!, "/status"))!.plugins).toBeUndefined(); // quiet runs
  } finally {
    await stop(third);
  }
}, 60_000);

test("Household going on stopping soon after starting with the local plugins kept off: house status says the cause is not a local plugin", async () => {
  const { dirs } = household("quiet", "export const activate = () => undefined;\n", {}, WITH_A_BOT);
  // Four starts that end on an error of Household's own code, not a plugin's: after two the fallback keeps quiet off.
  for (let crash = 0; crash < 4; crash++) {
    const ended = await start(dirs, { THROW_AT_START: "1" });
    if (ended.running) { await stop(ended); throw new Error("it ran"); }
  }
  const fifth = await start(dirs);
  try {
    expect(fifth.running).toBe(true);
    expect((await callControl<StatusReport>(fifth.socket!, "/status"))!.plugins).toEqual([
      { id: "quiet", label: "quiet", state: "failed", breaker: true, reason: "Household stopped twice soon after starting; local plugins are kept off until you turn them on again" },
      { id: "local", label: "local plugins", state: "failed", reason: "Household kept stopping soon after starting even with the local plugins kept off: the cause is not a local plugin (`house logs` says what stopped it); they stay off until you turn them on again" },
    ]);
  } finally {
    await stop(fifth);
  }
}, 60_000);

test("a SIGKILL that follows a slow SIGTERM during a start, twice, counts for nothing: every plugin stays on", async () => {
  // Its load waits (a top-level await): the start is in its phase when the signals come.
  const { dirs, paths } = household("slow", "await new Promise((resolve) => setTimeout(resolve, process.env.SLOW_SPARED ? 0 : 60_000));\nexport const activate = () => undefined;\n");
  for (let kill = 0; kill < 2; kill++) {
    const proc = Bun.spawn(daemonCommand(), { env: { ...process.env, ...dirs, HOUSEHOLD_TELEGRAM_API: undefined }, stdout: "pipe", stderr: "pipe" });
    const deadline = Date.now() + 15_000;
    const loading = () => { try { return (marker(paths.stateDir).plugins.slow as { phase?: string; pid?: number } | undefined)?.pid === proc.pid; } catch { return false; } };
    while (!loading()) {
      if (Date.now() > deadline || proc.exitCode !== null) { proc.kill(); throw new Error("it never loaded the plugin"); }
      await Bun.sleep(20);
    }
    proc.kill("SIGTERM");
    // Its stop waits for the load: the SIGKILL comes once the SIGTERM is recorded (never on a time: a loaded machine
    // may not have handled it yet, and a SIGKILL alone is a death).
    const signalled = () => { try { return (marker(paths.stateDir).start as { signalled?: boolean } | undefined)?.signalled === true; } catch { return false; } };
    while (!signalled()) {
      if (Date.now() > deadline || proc.exitCode !== null) { proc.kill(); throw new Error("its SIGTERM was never recorded"); }
      await Bun.sleep(20);
    }
    proc.kill("SIGKILL");
    await proc.exited;
    expect(proc.signalCode).toBe("SIGKILL");
  }
  const third = await start(dirs, { SLOW_SPARED: "1" });
  try {
    expect(third.running).toBe(true);
    expect((await callControl<StatusReport>(third.socket!, "/status"))!.plugins).toBeUndefined();
    const plugins = (await callControl<{ status: number; body: { plugins: { id: string; state: string }[] } }>(third.socket!, "/api", { method: "GET", path: "/api/plugins" }))!.body.plugins;
    expect(Object.fromEntries(plugins.map(({ id, state }) => [id, state]))).toEqual({ "claude-code": "active", "claude-signin": "active", codex: "active", "codex-chatgpt": "active", cron: "active", "github-app": "disabled", google: "active", "http-channel": "active", inbox: "active", mail: "active", memory: "active", microsoft: "active", preview: "active", slack: "active", "slack-connector": "active", telegram: "active", slow: "active" });
  } finally {
    await stop(third);
  }
}, 60_000);

test.each([
  ["process.exit(0)", "process.exit(0)"],
  ["SIGKILL to itself", "process.kill(process.pid, \"SIGKILL\")"],
  ["abort()", "process.abort()"],
])("a local plugin that ends Household with no trace of itself after its start finished (%s), twice: the third start keeps the local plugins off (D-75)", async (_how, code) => {
  // It ends Household once the test says so (`END_GO` made), after its start finished: never on a time of its own, which
  // a loaded machine may still be starting at.
  const { dirs, paths } = household("later", `export const activate = (ctx) => { const go = process.env.END_GO; if (go) ctx.timers.interval(async () => { if (await Bun.file(go).exists()) ${code}; }, 25); return undefined; };\n`);
  for (let run = 0; run < 2; run++) {
    const go = join(tempDir(), "go");
    const started = await start(dirs, { END_GO: go });
    try {
      expect(started.running).toBe(true); // its start finished: the plugin ends it afterwards
      expect(marker(paths.stateDir).running).toMatchObject({ pid: started.proc.pid, local: ["later"] });
    } finally {
      writeFileSync(go, ""); // ended whatever was found: never a daemon left running
    }
    // Its end, waited for as it comes (the test's own time bounds it).
    await started.proc.exited;
  }
  const third = await start(dirs);
  try {
    expect(third.running).toBe(true);
    expect((await callControl<StatusReport>(third.socket!, "/status"))!.plugins).toEqual([
      { id: "later", label: "later", state: "failed", breaker: true, reason: "Household stopped twice soon after starting; local plugins are kept off until you turn them on again" },
    ]);
  } finally {
    await stop(third);
  }
  // Stopped in order (SIGTERM): its run record goes with it, nothing kept for the next start.
  expect(marker(paths.stateDir).running).toBeUndefined();
}, 90_000);

/** The local plugins' states as the running Household lists them. */
const localStates = async (socket: string) => Object.fromEntries(((await callControl<{ status: number; body: { plugins: { id: string; state: string; source: string }[] } }>(socket, "/api", { method: "GET", path: "/api/plugins" }))!.body.plugins).filter(({ source }) => source === "local").map(({ id, state }) => [id, state]));

test.each(["SIGHUP", "SIGQUIT"] as const)("%s (its terminal closed, a quit from the keyboard) is a stop asked for: twice soon after starting, and the local plugin stays on", async (signal) => {
  const { dirs, paths } = household("steady", "export const activate = () => undefined;\n");
  for (let stop = 0; stop < 2; stop++) {
    const started = await start(dirs);
    expect(started.running).toBe(true);
    started.proc.kill(signal);
    expect(await started.proc.exited).toBe(0);
    expect(marker(paths.stateDir)).toMatchObject({ exits: [] });
    expect(marker(paths.stateDir).running).toBeUndefined();
  }
  const third = await start(dirs);
  try {
    expect(await localStates(third.socket!)).toEqual({ steady: "active" });
  } finally {
    await stop(third);
  }
}, 60_000);

test("one crash loop leaves one exit and no run record; the next start keeps the local plugin on", async () => {
  const { dirs, paths } = household("steady", "export const activate = () => undefined;\n");
  const looping = await start(dirs, { STRAYS: "loop", STRAY_SECRET: "nothing" });
  looping.proc.kill("SIGUSR2");
  expect(await looping.proc.exited).toBe(1);
  const left = marker(paths.stateDir);
  expect([left.exits.length, left.running]).toEqual([1, undefined]);
  const next = await start(dirs);
  try {
    expect(await localStates(next.socket!)).toEqual({ steady: "active" });
  } finally {
    await stop(next);
  }
}, 60_000);

test("a run past the quick-stop window forgets its run record and the exits before it: killed after it, twice, it counts nothing", async () => {
  const { dirs, paths } = household("steady", "export const activate = () => undefined;\n");
  for (let kill = 0; kill < 2; kill++) {
    const started = await start(dirs, { QUICK_STOP_MS: "800" });
    expect(marker(paths.stateDir).running).toMatchObject({ pid: started.proc.pid });
    const deadline = Date.now() + 10_000;
    while (marker(paths.stateDir).running !== undefined && Date.now() < deadline) await Bun.sleep(50);
    expect(marker(paths.stateDir)).toMatchObject({ exits: [] });
    expect(marker(paths.stateDir).running).toBeUndefined();
    started.proc.kill("SIGKILL");
    await started.proc.exited;
  }
  const third = await start(dirs);
  try {
    expect(await localStates(third.socket!)).toEqual({ steady: "active" });
  } finally {
    await stop(third);
  }
}, 60_000);

test("the run record names the local plugins running, not merely turned on, and follows one turned on while Household runs", async () => {
  const { dirs, paths } = household("steady", "export const activate = () => undefined;\n");
  addLocal(paths, "broken", "export const activate = () => { throw new Error('no'); };\n", true);
  addLocal(paths, "spare", "export const activate = () => undefined;\n");
  const started = await start(dirs);
  try {
    expect(await localStates(started.socket!)).toEqual({ steady: "active", broken: "failed", spare: "disabled" });
    expect(marker(paths.stateDir).running).toMatchObject({ local: ["steady"] });
    expect((await callControl<{ status: number }>(started.socket!, "/api", { method: "POST", path: "/api/plugins/spare/enable" }))!.status).toBe(200);
    expect((marker(paths.stateDir).running as { local: string[] }).local.sort()).toEqual(["spare", "steady"]);
  } finally {
    await stop(started);
  }
}, 60_000);
