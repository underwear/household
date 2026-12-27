import { expect, test } from "bun:test";
import { bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import type { HouseholdPlugin, PluginContext } from "../../src/plugin-api";
import { waitFor } from "../helpers";
import { StopController } from "../../src/app/stop-ladder";
import { FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { resolvePaths } from "../../src/infra/paths";
import { tempDir } from "../helpers";

/*
 * Leases and the stop through the daemon (p6-design.md §4.7, H1c): the stop closes the lease gate at its signal, waits
 * for open leases until signal + 100 s (here a test's shorter wait), counted from the signal however long the steps
 * before took, then ends what is left with its fixed line; a plugin turning off is joined, never disabled twice; the
 * owner's turn-off says when it waits for a renewal; and the rest of the stop is measured. A fake runtime.
 */

interface Signer { ctx?: PluginContext; deactivated: number }

function signerBundled(signer: Signer): BundledPlugin {
  const manifest = {
    name: "household-plugin-signer", version: "1.0.0", type: "module", private: true,
    household: {
      id: "signer", label: "Signer", description: "A fixture key source with sign-in VMs.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true,
      grants: ["credential-source", "storage"],
      provides: { credentialSources: [{ id: "fixture-signin", hosts: ["api.fixture-provider.com"], utility: { image: { harness: "claude-code-tmux" }, home: "/home/agent", hosts: ["login.fixture-provider.com"] } }] },
    },
  };
  const plugin: HouseholdPlugin = {
    describe: () => ({ credentialSources: [{ id: "fixture-signin", label: "Fixture sign-in", target: "key", connect: [] }] }),
    activate: (ctx) => { signer.ctx = ctx; return { credentialSources: [{ id: "fixture-signin", flows: {}, accounts: () => [], keep: () => {} }] }; },
    deactivate: () => { signer.deactivated++; },
  };
  return { manifest, load: async () => plugin };
}

/** The sign-in VMs' renewal command waits until `release` (each such exec counted). */
function holdExchange(f: HouseholdFixture) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let running = 0;
  const exec = f.runtime.exec.bind(f.runtime);
  f.runtime.exec = async (container, command, stdin, timeoutMs, still, options) => {
    const result = await exec(container, command, stdin, timeoutMs, still, options);
    if (container.startsWith("household-utility-") && command.join(" ").startsWith("sh -c")) {
      running++;
      await Promise.race([gate, new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve(), { once: true }))]);
      if (options?.signal?.aborted) return { ok: false, output: "" };
    }
    return result;
  };
  return { release: () => release(), running: () => running };
}

async function started(f: HouseholdFixture, extra: { stopLeaseWaitMs?: number; leaseCap?: number } = {}) {
  f.runtime.output = () => "READY";
  const signer: Signer = { deactivated: 0 };
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), signerBundled(signer)], timeouts: { leaseCap: extra.leaseCap ?? 60_000 } }, ...(extra.stopLeaseWaitMs ? { stopLeaseWaitMs: extra.stopLeaseWaitMs } : {}) });
  return { daemon, signer };
}

test("H1c: a stop during a renewal under a lease waits for its write (the leased exec spared, its tokens stored), and no lease is given once the stop began", async () => {
  const f = await householdFixture();
  const exchange = holdExchange(f);
  const { daemon, signer } = await started(f, { stopLeaseWaitMs: 10_000 });
  let stopped = false;
  try {
    const ctx = signer.ctx!;
    const vm = await ctx.agents!.utility("fixture-signin", "renew");
    const lease = ctx.drain!.lease("renewal of key k")!;
    const renewal = (async () => {
      const ran = await vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
      ctx.kv!.set("p.signer.tokens.k", ran.ok ? "rotated" : "lost");
      lease.end();
      await vm.close();
    })();
    await waitFor(() => exchange.running() === 1, 5000);
    expect(f.runtime.leasedExecs.length).toBe(1);
    const stopping = daemon.stop().then(() => { stopped = true; });
    await Bun.sleep(300);
    // Waiting for it; and no new renewal may start now.
    expect(stopped).toBe(false);
    expect(ctx.drain!.lease("after the signal")).toBeUndefined();
    exchange.release();
    await renewal;
    await stopping;
    expect(f.read((store) => store.get("p.signer.tokens.k"))).toBe("rotated");
  } finally {
    exchange.release();
    if (!stopped) await daemon.stop().catch(() => {});
  }
}, 60_000);

test("the stop's lease deadline counts from the signal, however long the steps before it took: a lease that never ends is ended then, said with the stop's line", async () => {
  const f = await householdFixture();
  const exchange = holdExchange(f);
  const { daemon, signer } = await started(f, { stopLeaseWaitMs: 3000 });
  let stopped = false;
  try {
    const ctx = signer.ctx!;
    const vm = await ctx.agents!.utility("fixture-signin", "renew");
    const lease = ctx.drain!.lease("renewal of key k")!;
    const ran = vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
    await waitFor(() => exchange.running() === 1, 5000);
    // The signal came 2 s ago (what stopped first took that long): 1 s of the lease wait is left, not 3.
    const started = Date.now();
    await daemon.stop(Date.now() - 2000);
    stopped = true;
    // About the 1 s left, never the full wait again (3 s).
    expect(Date.now() - started).toBeLessThan(2500);
    expect(await ran).toEqual({ ok: false, output: "" });
    expect(f.lines.filter((line) => line.includes("a renewal (renewal of key k) did not finish before Household stopped; if its bots get no answers, sign in again"))).toHaveLength(1);
  } finally {
    exchange.release();
    if (!stopped) await daemon.stop().catch(() => {});
  }
}, 60_000);

test("stopAll after a disable: turned off while a renewal holds a lease (the owner told it is finishing), then the stop joins that disable: no second one, no second wait, done by its deadline", async () => {
  const f = await householdFixture();
  const exchange = holdExchange(f);
  const { daemon, signer } = await started(f, { stopLeaseWaitMs: 2000, leaseCap: 60_000 });
  let stopped = false;
  try {
    const ctx = signer.ctx!;
    const vm = await ctx.agents!.utility("fixture-signin", "renew");
    const lease = ctx.drain!.lease("renewal of key k")!;
    void vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
    await waitFor(() => exchange.running() === 1, 5000);
    const asked = Date.now();
    const answer = await f.api("POST", "/api/plugins/signer/disable", {});
    expect(Date.now() - asked).toBeLessThan(5000);
    expect((answer!.body as { done: string }).done).toMatch(/^turning off: a sign-in renewal is finishing \(\d+ s\)$/);
    const listed = ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string }[] }).plugins.find((each) => each.id === "signer")!;
    expect(listed.state).toBe("disabling");
    // Turned on again meanwhile: deferred, said so (never "turned on" while it is turning off).
    const again = await f.api("POST", "/api/plugins/signer/enable", {});
    expect(again!.body).toMatchObject({ done: "turns on once its previous run has finished", plugin: { state: "disabling" } });
    await f.api("POST", "/api/plugins/signer/disable", {});
    // A bot edit applies meanwhile (the disable waits outside the queue): a new bot is placed within one reload.
    await f.config.addPet(FIXTURE.house, "helper", { title: "Helper", agent: "fake-harness" as never, key: "fake" });
    const reloading = Date.now();
    await f.reload();
    expect(Date.now() - reloading).toBeLessThan(5000);
    await waitFor(() => f.runtime.specs.some((spec) => spec.labels?.["household.pet"] === "helper"), 5000);
    // A late error of its run turning off is said and ignored at once, never queued.
    const strayed = Date.now();
    await daemon.strayError("signer", "late");
    expect(Date.now() - strayed).toBeLessThan(500);
    expect(((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string }[] }).plugins.find((each) => each.id === "signer")!.state).toBe("disabling");
    const started = Date.now();
    await daemon.stop();
    stopped = true;
    expect(Date.now() - started).toBeLessThan(2000 + 5000);
    expect(signer.deactivated).toBe(1);
    expect(f.lines.filter((line) => line.includes("plugin Signer is off"))).toHaveLength(1);
  } finally {
    exchange.release();
    if (!stopped) await daemon.stop().catch(() => {});
  }
}, 60_000);

test("the rest of the stop after its lease wait is measured, and well within the ladder's margin (signal + 100 s to + 120 s)", async () => {
  const f = await householdFixture();
  const { daemon } = await started(f);
  await waitFor(() => f.runtime.specs.some((spec) => spec.labels?.["household.pet"] !== undefined), 10_000).catch(() => {});
  await daemon.stop();
  const line = f.lines.find((each) => each.includes("stopping: the rest of the stop took"))!;
  const ms = Number(/took (\d+) ms/.exec(line)![1]);
  // The measurement the ladder's margin is set from (core/stop-bounds.ts), on the gate fixture.
  console.info(`the rest of the stop took ${ms} ms`);
  expect(ms).toBeLessThan(20_000);
}, 60_000);

/** A second fixture plugin, counting its activations: what a reload after the stop would start again. */
function watcherBundled(count: { activations: number; deactivations: number }, id = "watcher", deactivate?: () => Promise<void>): BundledPlugin {
  const plugin: HouseholdPlugin = { activate: () => { count.activations++; return undefined; }, deactivate: async () => { count.deactivations++; await deactivate?.(); } };
  return { manifest: { name: `household-plugin-${id}`, version: "1.0.0", type: "module", private: true, household: { id, label: id === "watcher" ? "Watcher" : "Slow", description: "A fixture.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true, grants: [] } }, load: async () => plugin };
}

test("no reload after the stop has begun: a finish's reload waiting for the config lock when SIGTERM comes turns nothing on again once it gets the lock", async () => {
  const f = await householdFixture();
  const exchange = holdExchange(f);
  f.runtime.output = () => "READY";
  const signer: Signer = { deactivated: 0 };
  const watcher = { activations: 0, deactivations: 0 };
  // A plugin whose deactivate is slow: the stop is still turning plugins off when the waiting reload gets the lock.
  let letSlowGo = () => {};
  const slowGate = new Promise<void>((resolve) => { letSlowGo = resolve; });
  const slow = { activations: 0, deactivations: 0 };
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), signerBundled(signer), watcherBundled(watcher), watcherBundled(slow, "slow", () => slowGate)], timeouts: { leaseCap: 60_000, deactivate: 4000 } } });
  let stopped = false;
  let unlock = () => {};
  try {
    const ctx = signer.ctx!;
    const vm = await ctx.agents!.utility("fixture-signin", "renew");
    const lease = ctx.drain!.lease("renewal of key k")!;
    void vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
    await waitFor(() => exchange.running() === 1, 5000);
    await f.api("POST", "/api/plugins/signer/disable", {});
    // The config lock held: the reload the finish asks for waits for it.
    const locked = new Promise<void>((resolve) => { unlock = resolve; });
    void f.config.withCurrent(() => locked);
    lease.end();
    await waitFor(() => f.lines.some((line) => line.includes("plugin Signer is off")), 5000);
    // SIGTERM now: the stop turns the watcher off; then the lock is free and the waiting reload runs.
    const stopping = daemon.stop().then(() => { stopped = true; });
    await waitFor(() => watcher.deactivations === 1 && slow.deactivations === 1, 10_000);
    unlock();
    await Bun.sleep(500);
    letSlowGo();
    await stopping;
    await Bun.sleep(300);
    expect(watcher.activations).toBe(1);
  } finally {
    unlock();
    letSlowGo();
    exchange.release();
    if (!stopped) await daemon.stop().catch(() => {});
  }
}, 60_000);

test("the signal alone ends open leases at its deadline, whatever the daemon is doing (no stop called yet), and shuts the lease gate", async () => {
  const f = await householdFixture();
  const exchange = holdExchange(f);
  const stopControl = new StopController();
  f.runtime.output = () => "READY";
  const signer: Signer = { deactivated: 0 };
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), signerBundled(signer)], timeouts: { leaseCap: 60_000 } }, stopLeaseWaitMs: 400, stopControl });
  try {
    const ctx = signer.ctx!;
    const vm = await ctx.agents!.utility("fixture-signin", "renew");
    const lease = ctx.drain!.lease("renewal of key k")!;
    const ran = vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
    await waitFor(() => exchange.running() === 1, 5000);
    stopControl.begin(Date.now());
    expect(ctx.drain!.lease("after the signal")).toBeUndefined();
    expect(await ran).toEqual({ ok: false, output: "" });
    expect(f.lines.filter((line) => line.includes("did not finish before Household stopped"))).toHaveLength(1);
  } finally {
    exchange.release();
    await daemon.stop();
  }
}, 60_000);

test("as a process: a stop that ends past its hard bound (held up by work its timer could not interrupt) is no clean stop: exit 1, said", async () => {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const paths = resolvePaths(dirs);
  writeFileSync(paths.configFile, "daemon:\n  agentPort: 0 # any free port: never the real daemon's\n  webPort: 0\n");
  const env = { ...process.env, ...dirs, HOUSEHOLD_TELEGRAM_API: undefined, STOP_BOUND_MS: "400", BLOCK_STOP_MS: "800" };
  const proc = Bun.spawn(["bun", join(import.meta.dir, "run-daemon.ts")], { env, stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then((parts) => parts.join(""));
  try {
    const deadline = Date.now() + 10_000;
    const { callControl } = await import("../../src/infra/control-socket");
    while ((await callControl<{ state: string }>(paths.socket, "/status").catch(() => undefined))?.state !== "running") {
      if (Date.now() > deadline) throw new Error("not running");
      await Bun.sleep(20);
    }
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(1);
    expect(await output).toContain("stopping: not done 120 s after the signal: exiting now");
  } finally {
    if (proc.exitCode === null) proc.kill("SIGKILL");
  }
}, 30_000);

/** A plugin with one bot tool whose call never answers: a call in flight when the stop comes (it drains to its bound). */
function hangingBundled(): BundledPlugin {
  const plugin: HouseholdPlugin = { activate: () => ({ tools: { tools: () => [{ name: "hanger_wait", description: "Waits.", inputSchema: { type: "object" }, call: () => new Promise<string>(() => {}) }] } }) };
  return { manifest: { name: "household-plugin-hanger", version: "1.0.0", type: "module", private: true, household: { id: "hanger", label: "Hanger", description: "A fixture.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true, grants: ["bot-tools"] } }, load: async () => plugin };
}

test("the rest of the stop, busy (a lease open until the deadline, a plugin call in flight draining to its bound), measured: within the ladder's margin", async () => {
  const f = await householdFixture();
  const exchange = holdExchange(f);
  f.runtime.output = () => "READY";
  const signer: Signer = { deactivated: 0 };
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), signerBundled(signer), hangingBundled()], timeouts: { leaseCap: 60_000 } }, stopLeaseWaitMs: 1000 });
  let stopped = false;
  try {
    const ctx = signer.ctx!;
    const vm = await ctx.agents!.utility("fixture-signin", "renew");
    void vm.exec(["sh", "-c", "renew"], "token", 30_000, ctx.drain!.lease("renewal of key k")!);
    await waitFor(() => exchange.running() === 1, 5000);
    void f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "hanger_wait", arguments: {} } }).catch(() => undefined);
    await Bun.sleep(300);
    const started = Date.now();
    await daemon.stop();
    stopped = true;
    const line = f.lines.find((each) => each.includes("stopping: the rest of the stop took"))!;
    const ms = Number(/took (\d+) ms/.exec(line)![1]);
    console.info(`busy: the rest of the stop took ${ms} ms (the whole stop ${Date.now() - started} ms)`);
    // The call drains to its 5 s bound, then deactivate: inside the 20 s between the lease wait and the hard stop.
    expect(ms).toBeLessThan(20_000);
    expect(f.lines.filter((each) => each.includes("did not finish before Household stopped"))).toHaveLength(1);
  } finally {
    exchange.release();
    if (!stopped) await daemon.stop().catch(() => {});
  }
}, 60_000);

test("one stop controller: a harness's breaker retry waiting for the config lock when SIGTERM comes turns nothing on again once it gets the lock", async () => {
  const { echoBundled } = await import("../plugins/fixture-harness");
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const watcher = { activations: 0, deactivations: 0 };
  let letSlowGo = () => {};
  const slowGate = new Promise<void>((resolve) => { letSlowGo = resolve; });
  const slow = { activations: 0, deactivations: 0 };
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), echoBundled(), watcherBundled(watcher), watcherBundled(slow, "slow", () => slowGate)], timeouts: { deactivate: 4000 } } });
  let stopped = false;
  let unlock = () => {};
  try {
    // The config lock held: the reload the breaker's failure asks for waits for it.
    const locked = new Promise<void>((resolve) => { unlock = resolve; });
    void f.config.withCurrent(() => locked);
    for (let at = 0; at < 5; at++) await daemon.strayError("echo", `r${at}`);
    expect(((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string }[] }).plugins.find((each) => each.id === "echo")!.state).toBe("failed");
    const stopping = daemon.stop().then(() => { stopped = true; });
    await waitFor(() => watcher.deactivations === 1 && slow.deactivations === 1, 10_000);
    unlock();
    await Bun.sleep(500);
    letSlowGo();
    await stopping;
    await Bun.sleep(300);
    expect(watcher.activations).toBe(1);
  } finally {
    unlock();
    letSlowGo();
    if (!stopped) await daemon.stop().catch(() => {});
  }
}, 60_000);

test("one stop controller: a built-in keeper running in the start sees mayRenew false right after the signal (synchronously)", async () => {
  const { SigninStore: Store, claudeSignin: source } = await import("../../src/agent-adapters/claude-code-tmux/credential-source");
  const { credentialRoot } = await import("../../src/app/credential-sources");
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  await new Store(credentialRoot(f.paths.configFile, source)).save("sub", { accessToken: "sk-ant-oat01-fixture", refreshToken: "sk-ant-ort01-fixture", expiresAt: Date.now() + 8 * 3_600_000, refreshTokenExpiresAt: Date.now() + 20 * 86_400_000, scopes: ["user:inference"] }, { orgId: "org-1" }, Date.now());
  await f.config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub" });
  const stopControl = new StopController();
  const seen: boolean[] = [];
  const keepers = new Map([["claude-signin", async (options: import("../../src/core/credential-source").KeeperOptions) => {
    seen.push(options.mayRenew!());
    // The signal comes while the start is still in this first look.
    stopControl.begin(Date.now());
    seen.push(options.mayRenew!());
    for (const { name } of options.keys) await options.onToken(name, "sk-ant-oat01-fixture");
    return { stop() {} };
  }]]);
  const daemon = await f.start({ keepers, stopControl });
  try {
    expect(seen).toEqual([true, false]);
  } finally {
    await daemon.stop();
  }
}, 60_000);

/** `house start` as a process (over a fake runtime), with `env` added: its paths, the process, its output. */
function daemonProcess(config: string, env: Record<string, string>) {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const paths = resolvePaths(dirs);
  writeFileSync(paths.configFile, config);
  const proc = Bun.spawn(["bun", join(import.meta.dir, "run-daemon.ts")], { env: { ...process.env, ...dirs, HOUSEHOLD_TELEGRAM_API: undefined, ...env }, stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then((parts) => parts.join(""));
  return { paths, proc, output };
}

async function reaches(socket: string, proc: Bun.Subprocess, state: string): Promise<void> {
  const { callControl } = await import("../../src/infra/control-socket");
  const deadline = Date.now() + 10_000;
  while ((await callControl<{ state: string }>(socket, "/status").catch(() => undefined))?.state !== state) {
    if (Date.now() > deadline || proc.exitCode !== null) throw new Error(`the daemon did not reach ${state}`);
    await Bun.sleep(20);
  }
}

const PLAIN = "daemon:\n  agentPort: 0 # any free port: never the real daemon's\n  webPort: 0\n";
const WITH_PET = "daemon:\n  agentPort: 0\n  webPort: 0\nkeys:\n  claude: {provider: anthropic, value: sk-ant-oat01-process}\nhouses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {key: claude}\n";

test("as a process: a signal whose log line can't be written still stops gracefully (exit 0, stopped)", async () => {
  const run = daemonProcess(PLAIN, { THROW_SIGNAL_LOG: "1" });
  try {
    await reaches(run.paths.socket, run.proc, "running");
    run.proc.kill("SIGTERM");
    expect(await run.proc.exited).toBe(0);
    expect(await run.output).toContain("stopped");
  } finally {
    if (run.proc.exitCode === null) run.proc.kill("SIGKILL");
  }
}, 30_000);

test("as a process: a start interrupted by the signal whose cleanup ends past the hard bound exits 1, said, never as a clean stop", async () => {
  // A bound the cleanup before its last line never reaches (only the blocked line takes it past).
  const run = daemonProcess(WITH_PET, { HANG_BUILD: "1", STOP_BOUND_MS: "3000", BLOCK_STARTING_LOG_MS: "4000" });
  try {
    await reaches(run.paths.socket, run.proc, "starting");
    run.proc.kill("SIGTERM");
    expect(await run.proc.exited).toBe(1);
    expect(await run.output).toContain("stopping: not done 120 s after the signal: exiting now");
  } finally {
    if (run.proc.exitCode === null) run.proc.kill("SIGKILL");
  }
}, 30_000);

test("a start that fails on its own begins the stop before any cleanup (no renewal may start from there), and a renewal already under way saves before the start rejects", async () => {
  const { EventLog } = await import("../../src/infra/event-log");
  const { ApprovalService } = await import("../../src/app/approvals");
  const { SigninStore: Store, claudeSignin: source } = await import("../../src/agent-adapters/claude-code-tmux/credential-source");
  const { credentialRoot } = await import("../../src/app/credential-sources");
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  await new Store(credentialRoot(f.paths.configFile, source)).save("sub", { accessToken: "sk-ant-oat01-fixture", refreshToken: "sk-ant-ort01-fixture", expiresAt: Date.now() + 8 * 3_600_000, refreshTokenExpiresAt: Date.now() + 20 * 86_400_000, scopes: ["user:inference"] }, { orgId: "org-1" }, Date.now());
  await f.config.addKey("sub", { provider: "anthropic", value: "claude-signin:org-1" });
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub" });
  let keeper: import("../../src/core/credential-source").KeeperOptions | undefined;
  let savedAt = 0;
  const keepers = new Map([["claude-signin", async (options: import("../../src/core/credential-source").KeeperOptions) => {
    keeper = options;
    for (const { name } of options.keys) await options.onToken(name, "sk-ant-oat01-fixture");
    // A renewal already under way (its exchange handed the refresh token in): its new tokens save 600 ms from now.
    options.renewing!("sub", true);
    setTimeout(() => { savedAt = Date.now(); options.renewing!("sub", false); }, 600);
    return { stop() {} };
  }]]);
  // The start fails on its own after placement (its log write throws), with no signal; what the first cleanup step sees.
  const info = EventLog.prototype.info;
  const stopApprovals = ApprovalService.prototype.stop;
  let mayRenewAtCleanup: boolean | undefined;
  EventLog.prototype.info = function (this: InstanceType<typeof EventLog>, message: string) {
    if (message.startsWith("reconciled:")) throw new Error("the log can't be written");
    return info.call(this, message);
  };
  ApprovalService.prototype.stop = function (this: InstanceType<typeof ApprovalService>) {
    mayRenewAtCleanup ??= keeper?.mayRenew?.();
    return stopApprovals.call(this);
  };
  let rejectedAt = 0;
  try {
    await f.start({ keepers }).then(() => { throw new Error("started"); }, (error: Error) => { rejectedAt = Date.now(); expect(error.message).toContain("the log can't be written"); });
  } finally {
    EventLog.prototype.info = info;
    ApprovalService.prototype.stop = stopApprovals;
  }
  // Every gate closed before the first cleanup step; the renewal under way saved before the start rejected.
  expect(mayRenewAtCleanup).toBe(false);
  expect(savedAt).toBeGreaterThan(0);
  expect(rejectedAt).toBeGreaterThanOrEqual(savedAt);
}, 60_000);
