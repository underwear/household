import { expect, spyOn, test } from "bun:test";
import { Lapsed } from "../../src/infra/runtime";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { MAIN_JOB_LABEL, FrozenError, ImageMismatch, ImageUnreadable, MicrosandboxRuntime, pinState, type MicrosandboxRun } from "../../src/infra/microsandbox-runtime";
import type { ImageSource, PinnedImage } from "../../src/core/image-lock";
import { FreezeState } from "../../src/infra/freezes";
import { ENVIRONMENT_SETUP_HOST_TIMEOUT_MS, environmentScript } from "../../src/infra/environment-setup";
import { GUEST_SERVICES_INSTALL, GUEST_SERVICES_READY, GUEST_SERVICES_SCRIPT } from "../../src/infra/guest-services";
import { GUEST_TRUST_SETUP } from "../../src/infra/guest-trust";
import { tempDir, fixedStorage, waitFor } from "../helpers";
import type { HomeVolume } from "../../src/core/names";

/** Removes a VM the test owns outright, by name (`removeContainerIf` with nothing to check). */
const removeByName = (runtime: { removeContainerIf(name: string, expected: Readonly<Record<string, string>>): Promise<unknown> }, name: string) => runtime.removeContainerIf(name, {});

function setup() {
  const calls: { command: string[]; options: Parameters<MicrosandboxRun>[1] }[] = [];
  const states = new Map<string, string>();
  const labels = new Map<string, Record<string, string>>();
  const jobStates = new Map<string, string>();
  const volumes = new Set<string>();
  /** msb's listing of volumes (`volume list --quiet`): names, one a line; a test may make it fail. */
  let listVolumes = (): { ok: boolean; stdout: string; stderr: string; code: number } => ({ ok: true, stdout: [...volumes].join("\n"), stderr: "", code: 0 });
  const job = `job_${"a".repeat(32)}`;
  let digest = "sha256:old";
  let version = "0.7.13";
  let cancelled = 0;
  let exports = 0;
  let setupStatus: "complete" | "failed" | "skipped" = "complete";
  let setupTransportFailed = false;
  let guestDocker = false;
  let guestReady = true;
  const builder = { buildImage: async (_tag: string, _context: string, _args?: Readonly<Record<string, string>>) => "sha256:new", exportImage: async (_tag: string, file: string) => { exports++; writeFileSync(file, "fake image"); }, cancel() { cancelled++; } };
  const run: MicrosandboxRun = async (command, options) => {
    calls.push({ command, options });
    if (command.includes(GUEST_SERVICES_INSTALL)) return { ok: true, stdout: guestDocker ? "installed\n" : "skipped\n", stderr: "" };
    if (command.includes(GUEST_SERVICES_READY)) return { ok: guestReady, stdout: "", stderr: "private startup error" };
    if (command.some(arg => arg === environmentScript("setup") || arg === environmentScript("setup", true) || arg === environmentScript("onStart", true))) return setupTransportFailed
      ? { ok: false, stdout: "private fixture output", stderr: "private fixture error", code: 1 }
      : { ok: true, stdout: `${setupStatus}\n`, stderr: "", code: 0 };
    const args = command.slice(1);
    let stdout = "";
    if (args[0] === "--version") stdout = `msb ${version}\n`;
    if (args[0] === "image") stdout = JSON.stringify({ config: { digest } });
    if (args[0] === "load") digest = "sha256:new";
    if (args[0] === "list") stdout = JSON.stringify([...states].map(([name, status]) => ({ name, status })));
    if (args[0] === "create") states.set(args[args.indexOf("--name") + 1]!, "Running");
    if (args[0] === "inspect") stdout = args.includes("--job")
      ? JSON.stringify({ id: args[args.indexOf("--job") + 1], state: jobStates.get(args[args.indexOf("--job") + 1]!) ?? "running" })
      : JSON.stringify({ name: args[1], status: states.get(args[1]!), config: { labels: labels.get(args[1]!) ?? { "household.owner": "test-owner", [MAIN_JOB_LABEL]: job }, runtime: { entrypoint: ["/image-entrypoint"], cmd: ["image-argument"] } } });
    if (args[0] === "modify") {
      const changed = { ...(labels.get(args[1]!) ?? { "household.owner": "test-owner" }) };
      args.forEach((arg, index) => { if (args[index - 1] === "--label") changed[arg.split("=")[0]!] = arg.slice(arg.indexOf("=") + 1); });
      labels.set(args[1]!, changed);
    }
    if (args[0] === "volume") {
      const [, action, name] = args as [string, string, string];
      if (action === "inspect") return { ok: volumes.has(name), stdout: "", stderr: "no such volume", code: volumes.has(name) ? 0 : 1 };
      if (action === "list") return listVolumes();
      if (action === "create") volumes.add(name);
      if (action === "remove") volumes.delete(name);
    }
    if (args[0] === "pause") states.set(args[1]!, "Paused");
    if (args[0] === "resume" || args[0] === "start") states.set(args[1]!, "Running");
    if (args[0] === "stop") states.set(args[1]!, "Stopped");
    if (args[0] === "remove") states.delete(args.at(-1)!);
    if (args[0] === "exec") stdout = args.includes("--detach") ? job : options.stdin ?? "";
    return { ok: true, stdout, stderr: "", code: 0 };
  };
  const homesDir = join(tempDir(), "homes");
  const runtime = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", builder, homesDir, proxyPort: 3128, relayPort: 8080, run });
  return { runtime, homesDir, calls, states, run, labels, jobStates, volumes, job, failVolumeList: (failing: boolean) => { listVolumes = failing ? () => ({ ok: false, stdout: "", stderr: "database is locked", code: 1 }) : () => ({ ok: true, stdout: [...volumes].join("\n"), stderr: "", code: 0 }); }, builder, exports: () => exports, cancelled: () => cancelled, version: (value: string) => { version = value; }, setupStatus: (value: typeof setupStatus) => { setupStatus = value; }, failSetupTransport: () => { setupTransportFailed = true; }, guestDocker: (ready = true) => { guestDocker = true; guestReady = ready; } };
}

test("VM creation is detached and default-deny, exposing only the two House ports with canonical uid-mapped mounts", async () => {
  const env = setup();
  const ro = join(tempDir(), "ca.crt"); writeFileSync(ro, "public CA");
  await env.runtime.runContainer({ name: "household.work.sibling", image: "house-agent:test", env: { HTTPS_PROXY: "http://host.microsandbox.internal:3128" },
    labels: { "household.owner": "test-owner" }, mounts: [{ type: "volume", source: "household.work.sibling.home", target: "/home/agent" }, { type: "bind", source: ro, target: "/etc/household/ca.crt", readOnly: true },
      { type: "disk", source: "household.work.sibling.docker", target: "/var/lib/docker", size: "10G" }], limits: { pids: 512, memory: "1G" } });
  const args = env.calls.find(({ command }) => command[1] === "create")!.command;
  expect(args.slice(0, 3)).toEqual(["msb", "create", "house-agent:test"]);
  expect(env.calls.some(({ command }) => command.join(" ") === "msb exec --detach --no-stdin --no-tty household.work.sibling -- /image-entrypoint image-argument")).toBe(true);
  expect(args).toContain("--no-net");
  // Docker's disk is a named ext4 volume, created before the VM and kept when it goes; no disk is the VM's own.
  expect(env.calls.map(({ command }) => command.join(" "))).toContain("msb volume create household.work.sibling.docker --kind disk --size 10G --quiet");
  expect(args.filter((arg, index) => args[index - 1] === "--mount-named")).toEqual(["household.work.sibling.docker:/var/lib/docker:kind=disk,size=10G"]);
  expect(args).not.toContain("--mount-owned");
  expect(args).toContain("household.env-keys=HTTPS_PROXY");
  expect(args.filter((arg) => arg.startsWith("allow@"))).toEqual(["allow@host:tcp:3128", "allow@host:tcp:8080"]);
  expect(args).not.toContain("--secret");
  expect(args).not.toContain("--proxy");
  expect(args).toContain(`${await realpath(ro)}:/etc/household/ca.crt:ro,uid=1000,gid=1000`);
  const home = await env.runtime.homePath("household.work.sibling.home");
  expect(args).toContain(`${home}:/home/agent:uid=1000,gid=1000`);
  expect(statSync(home).mode & 0o777).toBe(0o700);
  expect(env.runtime.host).toBe("host.microsandbox.internal");
  const setupIndex = env.calls.findIndex(({ command }) => command.some(arg => arg === environmentScript("setup") || arg === environmentScript("setup", true) || arg === environmentScript("onStart", true)));
  const mainIndex = env.calls.findIndex(({ command }) => command.includes("--detach"));
  expect(setupIndex).toBeGreaterThan(0);
  expect(setupIndex).toBeLessThan(mainIndex);
  expect(env.calls[setupIndex]!.options.timeoutMs).toBe(ENVIRONMENT_SETUP_HOST_TIMEOUT_MS);
  expect(env.calls[setupIndex]!.command).toEqual(["msb", "exec", "--stream", "--no-tty", "--timeout", "915s", "household.work.sibling", "--", "sh", "-c", environmentScript("setup", true)]);
});

test("what was open for the setup closes after it runs and before the agent starts", async () => {
  const env = setup();
  let callsWhenClosed = -1;
  await env.runtime.runContainer({ name: "household.work.scout-1", image: "house-agent:test", environmentSetup: "apt-get update", afterSetup: async () => { callsWhenClosed = env.calls.length; } });
  const setupIndex = env.calls.findIndex(({ command }) => command.includes(environmentScript("setup", true)));
  const mainIndex = env.calls.findIndex(({ command }) => command.includes("--detach"));
  expect(setupIndex).toBeGreaterThan(0);
  expect(callsWhenClosed).toBe(setupIndex + 1); // right after the setup, nothing else between
  expect(mainIndex).toBeGreaterThanOrEqual(callsWhenClosed);
});

test("a launch whose commit guard lapses during its setup's last step starts no agent: its VM is stopped, the launch fails as lapsed", async () => {
  for (const start of [false, true]) {
    const env = setup();
    env.states.set("pet", "Stopped");
    // Its setup's last step (afterSetup: a network republished) is when its bot loses its access.
    let lapsed = false;
    const attempt = start
      ? env.runtime.startContainer("pet", () => false)
      : env.runtime.runContainer({ name: "pet", image: "image", afterSetup: async () => { lapsed = true; }, still: () => !lapsed });
    await expect(attempt).rejects.toBeInstanceOf(Lapsed);
    expect([start, env.calls.some(({ command }) => command.includes("--detach")), env.states.get("pet")]).toEqual([start, false, "Stopped"]);
  }
});

test("the agent's start is asked at its dispatch, after msb's readiness: a lapse while msb gets ready starts nothing", async () => {
  const env = setup();
  let starting = false, lapsed = false;
  // msb's readiness is awaited before every command: the one before the agent's start is when its bot loses its access.
  const internals = env.runtime as unknown as { ready(): Promise<void>; msb(args: string[], ...rest: unknown[]): Promise<unknown> };
  const ready = internals.ready.bind(env.runtime), msb = internals.msb.bind(env.runtime);
  spyOn(internals, "msb").mockImplementation(async (args: string[], ...rest: unknown[]) => { starting = args.includes("--detach"); return msb(args, ...rest); });
  spyOn(internals, "ready").mockImplementation(async () => { await ready(); if (starting) lapsed = true; });
  await expect(env.runtime.runContainer({ name: "pet", image: "image", still: () => !lapsed })).rejects.toBeInstanceOf(Lapsed);
  expect([lapsed, env.calls.some(({ command }) => command.includes("--detach"))]).toEqual([true, false]);
});

test("a key for a bot held while msb gets ready is never sent: an exec's guard is asked at its dispatch, after msb's readiness", async () => {
  const env = setup();
  env.states.set("pet", "Running");
  let held = false;
  const internals = env.runtime as unknown as { ready(): Promise<void> };
  const ready = internals.ready.bind(env.runtime);
  // The hold lands while the runtime awaits msb's readiness, after the adapter's own check passed.
  spyOn(internals, "ready").mockImplementation(async () => { await ready(); held = true; });
  const keys = ["tmux", "send-keys", "-t", "=main:0.0", "Escape"];
  expect(await env.runtime.exec("pet", keys, undefined, 5_000, () => !held)).toEqual({ ok: false, output: "", fenced: true });
  expect(env.calls.some(({ command }) => command.includes("send-keys"))).toBe(false);
  // Not held: it goes.
  held = false;
  expect((await env.runtime.exec("pet", keys, undefined, 5_000, () => true)).fenced).toBeUndefined();
  expect(env.calls.some(({ command }) => command.includes("send-keys"))).toBe(true);
});

test("a removal on a condition asks its commit guard at the remove's dispatch: false, nothing is removed", async () => {
  const env = setup();
  env.states.set("pet", "Running");
  await expect(env.runtime.removeContainerIf("pet", { "household.owner": "test-owner" }, () => false)).rejects.toBeInstanceOf(Lapsed);
  expect([env.calls.some(({ command }) => command[1] === "inspect"), env.calls.some(({ command }) => command[1] === "remove"), env.states.get("pet")]).toEqual([true, false, "Running"]);
});

test("ordinary setup failures still launch the agent on creation and start; transport failure stays fatal and private", async () => {
  for (const start of [false, true]) {
    const env = setup();
    env.setupStatus("failed");
    env.states.set("pet", "Stopped");
    await (start ? env.runtime.startContainer("pet") : env.runtime.runContainer({ name: "pet", image: "image" }));
    expect(env.calls.some(({ command }) => command.includes("--detach"))).toBe(true);
    expect(env.states.get("pet")).toBe("Running");
  }
  const env = setup(); env.failSetupTransport();
  await expect(env.runtime.runContainer({ name: "pet", image: "image" })).rejects.toThrow("microsandbox environment setup execution failed");
  expect(env.calls.some(({ command }) => command.includes("--detach"))).toBe(false);
  expect(env.states.get("pet")).toBe("Stopped");
});

test("setup can be repaired and retried without restarting the VM or live agent", async () => {
  const env = setup(); env.setupStatus("failed");
  expect(env.runtime.environmentSetupResult("pet")).toBeUndefined();
  await env.runtime.runContainer({ name: "pet", image: "image" });
  expect(env.runtime.environmentSetupResult("pet")?.status).toBe("failed");
  for (const status of ["failed", "complete", "skipped"] as const) {
    env.setupStatus(status);
    expect(await env.runtime.runEnvironmentSetup("pet")).toEqual({ status, logPath: "~/environment/setup.log", statusPath: "~/environment/setup.status" });
    expect(env.runtime.environmentSetupResult("pet")?.status).toBe(status);
  }
  expect(env.calls.filter(({ command }) => command[1] === "create")).toHaveLength(1);
  expect(env.calls.filter(({ command }) => command.includes("--detach"))).toHaveLength(1);
  expect(env.calls.some(({ command }) => ["stop", "start", "remove"].includes(command[1]!))).toBe(false);
  await removeByName(env.runtime, "pet");
  expect(env.runtime.environmentSetupResult("pet")).toBeUndefined();
});

test("startup serializes phases and concurrent explicit retries coalesce", async () => {
  const env = setup();
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  const started = new Promise<void>((done) => { entered = done; });
  let invocations = 0;
  const runtime = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", builder: env.builder, homesDir: env.homesDir, proxyPort: 3128, relayPort: 8080, run: async (command, options) => {
    if (command.some(arg => arg === environmentScript("setup") || arg === environmentScript("setup", true) || arg === environmentScript("onStart", true))) {
      invocations++;
      entered();
      await held;
    }
    return env.run(command, options);
  } });
  const launch = runtime.runContainer({ name: "pet", image: "image" });
  await started;
  const retry = runtime.runEnvironmentSetup("pet");
  const duplicate = runtime.runEnvironmentSetup("pet");
  const other = runtime.runEnvironmentSetup("other");
  release();
  await Promise.all([launch, retry, duplicate, other]);
  expect(invocations).toBe(4);
  await runtime.runEnvironmentSetup("pet");
  expect(invocations).toBe(5);
  expect(env.calls.filter(({ command }) => command.includes("--detach"))).toHaveLength(1);
});

test("setup protocol rejects unexpected output without disclosing it and permits a later retry", async () => {
  const env = setup();
  let malformed = true;
  const runtime = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", builder: env.builder, homesDir: env.homesDir, proxyPort: 3128, relayPort: 8080, run: async (command, options) => {
    if (malformed && command.some(arg => arg === environmentScript("setup") || arg === environmentScript("setup", true) || arg === environmentScript("onStart", true))) return { ok: true, stdout: "private fixture output", stderr: "private fixture error", code: 0 };
    return env.run(command, options);
  } });
  await expect(runtime.runEnvironmentSetup("pet")).rejects.toThrow("invalid microsandbox environment setup response");
  malformed = false;
  expect((await runtime.runEnvironmentSetup("pet")).status).toBe("complete");
});

test("homes outside the homes dir, or linked elsewhere, fail rather than weakening isolation", async () => {
  const env = setup();
  await expect(env.runtime.homePath("../outside")).rejects.toThrow("invalid Household home");
  mkdirSync(env.homesDir);
  symlinkSync(tempDir(), join(env.homesDir, "linked"));
  await expect(env.runtime.homePath("linked")).rejects.toThrow("plain host directory");
  expect(env.calls).toEqual([]);
});

test("image production is injected; imported config digest must match builder and repeated build skips export", async () => {
  const env = setup();
  expect(await env.runtime.buildImage("house-agent:test", "/context")).toBe("sha256:new");
  expect(env.exports()).toBe(1);
  const load = env.calls.find(({ command }) => command[1] === "load")!.command;
  const archive = load[load.indexOf("--input") + 1]!;
  expect(existsSync(archive)).toBe(false);
  expect(await env.runtime.buildImage("house-agent:test", "/context")).toBe("sha256:new");
  expect(env.exports()).toBe(1);
});

test("inventory, owner labels, pause/resume and stop/start match persistent VM state; missing removal is harmless", async () => {
  const env = setup(); env.states.set("pet", "Running");
  expect(await env.runtime.listContainers("household.owner=test-owner")).toMatchObject([{ name: "pet", state: "running", labels: { "household.owner": "test-owner" } }]);
  expect(env.calls.some(({ command }) => command.includes("--label") && command.includes("household.owner=test-owner"))).toBe(true);
  await env.runtime.pause("pet");
  expect((await env.runtime.container("pet"))!.state).toBe("paused");
  await env.runtime.unpause("pet");
  await env.runtime.unpause("pet");
  expect(env.calls.filter(({ command }) => command[1] === "resume")).toHaveLength(1);
  await env.runtime.stopContainer("pet");
  expect(await env.runtime.isRunning("pet")).toBe(false);
  await env.runtime.startContainer("pet");
  expect(await env.runtime.isRunning("pet")).toBe(true);
  await removeByName(env.runtime, "pet");
  await removeByName(env.runtime, "missing");
  expect(env.calls.filter(({ command }) => command[1] === "remove")).toHaveLength(1);
});

test("exec preserves all stdin and stdout whitespace in stream mode; attach alone allocates a terminal", async () => {
  const env = setup();
  const input = "\nfirst\u0000\r\n\nlast\n";
  expect(await env.runtime.exec("pet", ["cat"], input)).toEqual({ ok: true, output: input });
  const execution = env.calls.at(-1)!;
  expect(execution.command).toEqual(["msb", "exec", "--stream", "--no-tty", "--timeout", "5s", "pet", "--", "cat"]);
  expect(execution.options.stdin).toBe(input);
  expect(await env.runtime.attach("pet", ["sh"])).toBe(0);
  expect(env.calls.at(-1)!.options.inherit).toBe(true);
  expect(env.calls.at(-1)!.options.timeoutMs).toBeUndefined();
});

test("version drift refuses work and command failures never echo env credentials", async () => {
  const env = setup(); env.version("0.8.0");
  await expect(env.runtime.exec("pet", ["cat"])).rejects.toThrow("requires microsandbox 0.7.13");
  const runtime = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", builder: env.builder, homesDir: env.homesDir, proxyPort: 3128, relayPort: 8080, run: async (command) => command[1] === "--version" ? { ok: true, stdout: "msb 0.7.13", stderr: "" } : { ok: false, stdout: "", stderr: "HOUSE_TOKEN=private-value" } });
  await expect(runtime.runContainer({ name: "pet", image: "image", env: { HOUSE_TOKEN: "private-value" } })).rejects.toThrow("microsandbox create failed");
});

test("cancel aborts in-flight commands and image work while later commands receive a fresh signal", async () => {
  const env = setup();
  let firstSignal: AbortSignal | undefined;
  let entered!: () => void;
  const started = new Promise<void>((done) => { entered = done; });
  let hold = true;
  const runtime = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", builder: env.builder, homesDir: env.homesDir, proxyPort: 3128, relayPort: 8080, run: async (command, options) => {
    if (command[1] === "--version") return { ok: true, stdout: "msb 0.7.13", stderr: "" };
    if (hold) {
      firstSignal = options.signal; entered();
      await new Promise((done) => options.signal!.addEventListener("abort", done, { once: true }));
      return { ok: false, stdout: "", stderr: "" };
    }
    expect(options.signal!.aborted).toBe(false);
    expect(options.signal).not.toBe(firstSignal);
    return { ok: true, stdout: "later", stderr: "" };
  } });
  const pending = runtime.exec("pet", ["sleep", "100"]);
  await started;
  runtime.cancel();
  expect(await pending).toEqual({ ok: false, output: "" });
  expect(env.cancelled()).toBe(1);
  hold = false;
  expect(await runtime.exec("pet", ["echo", "later"])).toEqual({ ok: true, output: "later" });
});


test("a lasting exec (a renewal's) outlives a stop's cancel, bounded by its own timeout; cancel(true) at the end kills it too", async () => {
  const env = setup();
  const held: { command: string[]; signal: AbortSignal; ended: Promise<void> }[] = [];
  const runtime = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", builder: env.builder, homesDir: env.homesDir, proxyPort: 3128, relayPort: 8080, run: async (command, options) => {
    if (command[1] === "--version") return { ok: true, stdout: "msb 0.7.13", stderr: "" };
    const ended = new Promise<void>((done) => options.signal!.addEventListener("abort", () => done(), { once: true }));
    held.push({ command, signal: options.signal!, ended });
    await ended;
    return { ok: false, stdout: "", stderr: "" };
  } });
  const renewal = runtime.exec("household-utility-u-1", ["sh", "-c", "renew"], "token\n", 60_000, undefined, { lasting: true });
  const other = runtime.exec("pet", ["sleep", "100"]);
  await waitFor(() => held.length === 2);
  const [lasting, plain] = [held.find((each) => each.command.includes("renew"))!, held.find((each) => each.command.includes("sleep"))!];
  expect(lasting.command).toContain("60s"); // its own bound, msb's and the host's
  runtime.cancel();
  expect(await other).toEqual({ ok: false, output: "" });
  expect([plain.signal.aborted, lasting.signal.aborted]).toEqual([true, false]);
  runtime.cancel(true);
  expect(await renewal).toEqual({ ok: false, output: "" });
  expect(lasting.signal.aborted).toBe(true);
});

test("a leased exec (p6-design.md §4.7) runs on its lease's own signal: a stop's cancel spares it, its lease's end stops it, and cancel(true) at the end does too; a lease ended before it starts runs nothing", async () => {
  const env = setup();
  const held: { command: string[]; signal: AbortSignal }[] = [];
  const runtime = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", builder: env.builder, homesDir: env.homesDir, proxyPort: 3128, relayPort: 8080, run: async (command, options) => {
    if (command[1] === "--version") return { ok: true, stdout: "msb 0.7.13", stderr: "" };
    held.push({ command, signal: options.signal! });
    await new Promise<void>((done) => options.signal!.addEventListener("abort", () => done(), { once: true }));
    return { ok: false, stdout: "", stderr: "" };
  } });
  // Its lease ends: it stops; a stop's cancel before that did not.
  const first = new AbortController();
  const leased = runtime.exec("household-utility-u-1", ["sh", "-c", "renew"], "token\n", 60_000, () => true, { lasting: true, signal: first.signal });
  await waitFor(() => held.length === 1);
  runtime.cancel();
  await Bun.sleep(20);
  expect(held[0]!.signal.aborted).toBe(false);
  first.abort();
  expect(await leased).toEqual({ ok: false, output: "" });
  // The process's last cancel(true) ends one still running.
  const second = new AbortController();
  const late = runtime.exec("household-utility-u-1", ["sh", "-c", "renew"], "token\n", 60_000, () => true, { signal: second.signal });
  await waitFor(() => held.length === 2);
  runtime.cancel();
  await Bun.sleep(20);
  expect(held[1]!.signal.aborted).toBe(false);
  runtime.cancel(true);
  expect(await late).toEqual({ ok: false, output: "" });
  // Ended before it is spawned (its guard asked right before): nothing runs.
  expect(await runtime.exec("household-utility-u-1", ["sh", "-c", "renew"], "token\n", 60_000, () => false, { signal: new AbortController().signal })).toMatchObject({ ok: false, fenced: true });
  expect(held.length).toBe(2);
});

test("adoption reports idle/dead-job VMs as exited and managed main jobs survive new runtime instances", async () => {
  const env = setup(); env.states.set("pet", "Running");
  expect(await env.runtime.isRunning("pet")).toBe(true);
  env.labels.set("pet", { "household.owner": "test-owner" });
  expect((await env.runtime.container("pet"))!.state).toBe("exited");
  env.labels.set("pet", { "household.owner": "test-owner", [MAIN_JOB_LABEL]: env.job });
  env.jobStates.set(env.job, "completed");
  expect((await env.runtime.container("pet"))!.state).toBe("exited");
  env.jobStates.set(env.job, "running");
  const adopted = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", builder: env.builder, homesDir: env.homesDir, proxyPort: 3128, relayPort: 8080, run: async (command) => {
    // Reuse the same persistent VM metadata, without creating or launching another image process.
    if (command[1] === "--version") return { ok: true, stdout: "msb 0.7.13", stderr: "" };
    if (command[1] === "list") return { ok: true, stdout: JSON.stringify([{ name: "pet", status: "Running" }]), stderr: "" };
    return command.includes("--job") ? { ok: true, stdout: JSON.stringify({ id: env.job, state: "running" }), stderr: "" } : { ok: true, stdout: JSON.stringify({ name: "pet", status: "Running", config: { labels: { [MAIN_JOB_LABEL]: env.job } } }), stderr: "" };
  } });
  expect(await adopted.isRunning("pet")).toBe(true);
});

test("stopped VM start launches the image command again, but starting a healthy running VM never duplicates it", async () => {
  const env = setup(); env.states.set("pet", "Stopped");
  await env.runtime.startContainer("pet");
  expect(env.calls.filter(({ command }) => command[1] === "exec" && command.includes("--detach"))).toHaveLength(1);
  expect(env.calls.filter(({ command }) => command.some(arg => arg === environmentScript("setup") || arg === environmentScript("setup", true) || arg === environmentScript("onStart", true)))).toHaveLength(2);
  await env.runtime.startContainer("pet");
  expect(env.calls.filter(({ command }) => command[1] === "exec" && command.includes("--detach"))).toHaveLength(1);
});

test("raw machine lifecycle stays running when a resident VM's managed workload has ended", async () => {
  const env = setup(); env.states.set("pet", "Running"); env.jobStates.set(env.job, "completed");
  expect((await env.runtime.container("pet"))!.state).toBe("exited");
  expect((await env.runtime.machine("pet"))!.state).toBe("running");
  env.labels.set("pet", { "household.owner": "test-owner" });
  expect((await env.runtime.container("pet"))!.state).toBe("exited");
  expect((await env.runtime.machine("pet"))!.state).toBe("running");
});

test("transient job inspection failures propagate instead of misclassifying a healthy VM for destructive recreation", async () => {
  const env = setup();
  const runtime = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", builder: env.builder, homesDir: env.homesDir, proxyPort: 3128, relayPort: 8080, run: async (command) => {
    if (command[1] === "--version") return { ok: true, stdout: "msb 0.7.13", stderr: "" };
    if (command[1] === "list") return { ok: true, stdout: JSON.stringify([{ name: "pet", status: "Running" }]), stderr: "" };
    if (command.includes("--job")) return { ok: false, stdout: "", stderr: "PRIVATE_TOKEN=do-not-print" };
    return { ok: true, stdout: JSON.stringify({ name: "pet", status: "Running", config: { labels: { [MAIN_JOB_LABEL]: env.job } } }), stderr: "" };
  } });
  await expect(runtime.container("pet")).rejects.toThrow("microsandbox main job inspection failed");
  expect((await runtime.machine("pet"))!.state).toBe("running");
});

test("stop/start preserves the VM identity and runs latest configured setup before relaunching main", async () => {
  const env = setup();
  await env.runtime.runContainer({ name: "pet", image: "image", environmentSetup: "old" });
  env.calls.length = 0;
  env.runtime.configureEnvironmentSetup("pet", "printf latest");
  await env.runtime.stopContainer("pet");
  await env.runtime.startContainer("pet");
  const commands = env.calls.map(({ command }) => command[1]);
  expect(commands).not.toContain("remove");
  expect(commands).not.toContain("create");
  expect(commands.indexOf("stop")).toBeLessThan(commands.indexOf("start"));
  const setupIndex = env.calls.findIndex(({ command }) => command.some(arg => arg === environmentScript("setup") || arg === environmentScript("setup", true) || arg === environmentScript("onStart", true)));
  const mainIndex = env.calls.findIndex(({ command }) => command.includes("--detach"));
  expect(env.calls[setupIndex]!.options.stdin).toBe("printf latest");
  expect(setupIndex).toBeLessThan(mainIndex);
  expect(env.states.get("pet")).toBe("Running");
});


test("guest Docker starts before setup/main and checks ordinary-user socket readiness; failure stops launch", async () => {
  for (const ready of [true, false]) {
    const env = setup(); env.guestDocker(ready);
    const launch = env.runtime.runContainer({ name: "pet", image: "image" });
    if (ready) await launch;
    else await expect(launch).rejects.toThrow("microsandbox exec failed");
    const install = env.calls.findIndex(({ command }) => command.includes(GUEST_SERVICES_INSTALL));
    const trust = env.calls.findIndex(({ command }) => command.includes(GUEST_TRUST_SETUP));
    expect(trust).toBeGreaterThan(-1);
    expect(trust).toBeLessThan(install);
    const daemon = env.calls.findIndex(({ command }) => command.includes("/etc/household/guest-services.sh"));
    const probe = env.calls.findIndex(({ command }) => command.includes(GUEST_SERVICES_READY));
    const setupCall = env.calls.findIndex(({ command }) => command.some(arg => arg === environmentScript("setup") || arg === environmentScript("setup", true) || arg === environmentScript("onStart", true)));
    expect(env.calls[install]!.options.stdin).toBe(GUEST_SERVICES_SCRIPT);
    expect(daemon).toBeGreaterThan(install);
    expect(probe).toBeGreaterThan(daemon);
    expect(env.calls[probe]!.command).not.toContain("sudo");
    if (ready) expect(setupCall).toBeGreaterThan(probe);
    else { expect(setupCall).toBe(-1); expect(env.states.get("pet")).toBe("Stopped"); }
  }
});


test("guest proxy and Docker readiness refresh before restarting an ended main workload", async () => {
  const env = setup(); env.guestDocker(true);
  env.states.set("pet", "Running");
  env.jobStates.set(env.job, "completed");
  await env.runtime.startContainer("pet");
  expect(env.calls.some(({ command }) => command.includes("/etc/household/guest-services.sh"))).toBe(true);
  expect(env.calls.some(({ command }) => command.includes(GUEST_SERVICES_READY))).toBe(true);
  expect(env.calls.filter(({ command }) => command.includes("--detach"))).toHaveLength(2);
});

test("session reset detaches only its pointer, tolerates missing state, and retains native history", async () => {
  const { runtime } = setup();
  const volume = "household.work.sibling.home";
  const home = await runtime.homePath(volume);
  writeFileSync(join(home, ".household-codex-thread"), "old-thread\n");
  writeFileSync(join(home, "history"), "retained");
  await runtime.resetSession(volume as HomeVolume, ".household-codex-thread");
  expect(existsSync(join(home, ".household-codex-thread"))).toBe(false);
  expect(readFileSync(join(home, ".household-codex-thread.before-restart"), "utf8")).toBe("old-thread\n");
  expect(readFileSync(join(home, "history"), "utf8")).toBe("retained");
  await runtime.resetSession(volume as HomeVolume, ".household-codex-thread");
  await expect(runtime.resetSession(volume as HomeVolume, "../outside")).rejects.toThrow("invalid session pointer");
});

test("a session reset whose commit guard lapses while its home is found moves nothing", async () => {
  const { runtime } = setup();
  const volume = "household.work.sibling.home";
  const home = await runtime.homePath(volume);
  writeFileSync(join(home, ".household-codex-thread"), "old-thread\n");
  let lapsed = false;
  const find = runtime.homePath.bind(runtime);
  spyOn(runtime, "homePath").mockImplementation(async (name: string) => { const found = await find(name); lapsed = true; return found; });
  await expect(runtime.resetSession(volume as HomeVolume, ".household-codex-thread", () => !lapsed)).rejects.toBeInstanceOf(Lapsed);
  expect([existsSync(join(home, ".household-codex-thread")), existsSync(join(home, ".household-codex-thread.before-restart"))]).toEqual([true, false]);
});

test("a Docker disk is created once, outlives the VM, and goes only when asked; disk names follow msb's rule", async () => {
  const env = setup();
  const disk = { type: "disk" as const, source: "household.work.sibling.docker", target: "/var/lib/docker", size: "10G" };
  await env.runtime.runContainer({ name: "pet", image: "image", mounts: [disk] });
  await removeByName(env.runtime, "pet");
  await env.runtime.runContainer({ name: "pet", image: "image", mounts: [disk] });
  expect(env.calls.filter(({ command }) => command[1] === "volume" && command[2] === "create")).toHaveLength(1);
  expect([...env.volumes]).toEqual(["household.work.sibling.docker"]);
  // Removed, then gone already: each said as it is.
  expect(await env.runtime.removeDisk("household.work.sibling.docker")).toBe("removed");
  expect(await env.runtime.removeDisk("household.work.sibling.docker")).toBe("absent");
  expect(env.volumes.size).toBe(0);
  expect(env.calls.filter(({ command }) => command[1] === "volume" && command[2] === "remove")).toHaveLength(1);
  await expect(env.runtime.runContainer({ name: "other", image: "image", mounts: [{ ...disk, source: "../escape" }] })).rejects.toThrow("invalid microsandbox disk");
  await expect(env.runtime.removeDisk("-flag")).rejects.toThrow("invalid microsandbox disk");
});

test("a stopped VM's launch configuration replaces Household's environment, dropping the keys it no longer sets", async () => {
  const env = setup();
  await env.runtime.runContainer({ name: "pet", image: "image", env: { MODEL: "small", ANTHROPIC_API_KEY: "placeholder" }, labels: { "household.launch": "old" } });
  env.labels.set("pet", { ...env.labels.get("pet"), "household.env-keys": "MODEL,ANTHROPIC_API_KEY" });
  const launch = { env: { MODEL: "big", CLAUDE_CODE_OAUTH_TOKEN: "placeholder-secret" }, labels: { "household.launch": "new" } };
  await expect(env.runtime.configureLaunch("pet", launch)).rejects.toThrow("stop the bot VM");
  await env.runtime.stopContainer("pet");
  env.calls.length = 0;
  await env.runtime.configureLaunch("pet", launch);
  expect(env.calls.at(-1)!.command).toEqual(["msb", "modify", "pet", "--env", "MODEL=big", "--env", "CLAUDE_CODE_OAUTH_TOKEN=placeholder-secret",
    "--env-rm", "ANTHROPIC_API_KEY", "--label", "household.launch=new", "--label", "household.env-keys=MODEL,CLAUDE_CODE_OAUTH_TOKEN"]);
  expect(env.labels.get("pet")).toMatchObject({ "household.launch": "new", "household.env-keys": "MODEL,CLAUDE_CODE_OAUTH_TOKEN" });
  // A failed modify never echoes the placeholders it carried.
  const failing = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", builder: env.builder, homesDir: env.homesDir, proxyPort: 3128, relayPort: 8080,
    run: async (command, options) => command[1] === "modify" ? { ok: false, stdout: "", stderr: "placeholder-secret" } : env.run(command, options) });
  await expect(failing.configureLaunch("pet", launch)).rejects.toThrow(/^microsandbox modify failed$/);
});

test("msb's passing VM statuses read as starting and stopping, of the VM and of its workload alike", async () => {
  const env = setup();
  for (const [status, state] of [["Starting", "starting"], ["Draining", "stopping"], ["Crashed", "crashed"]]) {
    env.states.set("pet", status!);
    expect((await env.runtime.container("pet"))!.state).toBe(state!);
    expect((await env.runtime.machine("pet"))!.state).toBe(state!);
  }
});

test("a main job in a state Household does not know shows as unknown without failing the inventory, and starting that VM refuses", async () => {
  const env = setup();
  env.states.set("pet", "Running");
  env.states.set("other", "Running");
  env.jobStates.set(env.job, "lost");
  expect((await env.runtime.listContainers("household.owner=test-owner")).map(({ state }) => state)).toEqual(["unknown", "unknown"]);
  await expect(env.runtime.startContainer("pet")).rejects.toThrow("unknown microsandbox main job state");
  expect(env.calls.some(({ command }) => command.includes("--detach"))).toBe(false);
});

test("a VM this runtime is starting or stopping shows so, its last boot's main job never inspected", async () => {
  const env = setup();
  const old = `job_${"b".repeat(32)}`;
  env.states.set("pet", "Stopped");
  env.labels.set("pet", { "household.owner": "test-owner", [MAIN_JOB_LABEL]: old });
  env.jobStates.set(old, "lost"); // what the new boot would say of it
  const trust = Promise.withResolvers<void>();
  const held = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", builder: env.builder, homesDir: env.homesDir, proxyPort: 3128, relayPort: 8080, run: async (command, options) => {
    if (command.includes(GUEST_TRUST_SETUP)) await trust.promise;
    return env.run(command, options);
  } });
  const starting = held.startContainer("pet");
  await Bun.sleep(5);
  expect(env.states.get("pet")).toBe("Running"); // booted, its agent not launched yet
  expect(await held.listContainers("household.owner=test-owner")).toMatchObject([{ name: "pet", state: "starting" }]);
  expect(env.calls.some(({ command }) => command.includes(old))).toBe(false);
  trust.resolve();
  await starting;
  expect((await held.container("pet"))!.state).toBe("running");

  const stop = Promise.withResolvers<void>();
  const stopping = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", builder: env.builder, homesDir: env.homesDir, proxyPort: 3128, relayPort: 8080, run: async (command, options) => {
    if (command[1] === "stop") await stop.promise;
    return env.run(command, options);
  } });
  const stopped = stopping.stopContainer("pet");
  await Bun.sleep(5);
  expect((await stopping.container("pet"))!.state).toBe("stopping");
  stop.resolve();
  await stopped;
  expect((await stopping.container("pet"))!.state).toBe("stopped");
});

const D = (c: string) => `sha256:${c.repeat(64)}`;
/** The pinned image the tests' lock names: its arch's manifest digest `a…`, config digest `b…`. */
const PIN: PinnedImage = { ref: `ghcr.io/underwear/house-agent@${D("a")}`, manifest: D("a"), config: D("b"), index: D("c") };

/**
 * A runtime whose registry hands out `served` (msb's digest and config digest of what a pull of the pin's reference
 * leaves) on each pull that succeeds; `pulls` say which do. `source`: what `images` says (pinned by default).
 */
function pulling(pulls: { ok: boolean; stderr?: string }[], { source = { kind: "pinned", pin: PIN } as ImageSource, served = { digest: PIN.manifest, config: PIN.config }, held, scout, onPull }: { source?: ImageSource; served?: { digest: string; config: string }; held?: { digest: string; config: string }; scout?: { context?: string; sources: (image: string, contextDir?: string, parentContext?: string) => Promise<ImageSource> }; onPull?: () => void } = {}) {
  const env = setup();
  const cached = new Map<string, { digest: string; config: string }>(held ? [[PIN.ref, held]] : []);
  const outcomes = [...pulls];
  const run: MicrosandboxRun = async (command, options) => {
    if (command[1] === "pull") {
      const outcome = outcomes.shift() ?? { ok: false };
      env.calls.push({ command, options });
      onPull?.();
      if (outcome.ok) cached.set(command.at(-1)!, served);
      return { ok: outcome.ok, stdout: "", stderr: outcome.stderr ?? "", code: outcome.ok ? 0 : 1 };
    }
    if (command[1] === "image" && command[3]?.startsWith("ghcr.io/")) {
      env.calls.push({ command, options });
      if (command[2] === "remove") { cached.delete(command[3]); return { ok: true, stdout: "", stderr: "" }; }
      const image = cached.get(command[3]);
      return image ? { ok: true, stdout: JSON.stringify({ digest: image.digest, config: { digest: image.config } }), stderr: "" } : { ok: false, stdout: "", stderr: "image not found" };
    }
    return env.run(command, options);
  };
  const runtime = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", builder: env.builder, homesDir: env.homesDir, proxyPort: 3128, relayPort: 8080, run, pullRetryMs: 1, images: async () => source, ...(scout ? { scoutImages: scout } : {}) });
  const msbCalls = (verb: string) => env.calls.filter(({ command }) => command[1] === verb || (command[1] === "image" && command[2] === verb));
  return { ...env, runtime, cached, pulls: () => msbCalls("pull").length, pulled: () => msbCalls("pull").map(({ command }) => command.at(-1)) };
}

test("a pinned image is pulled by its digest only, checked, not built; a held one is checked and not pulled again (an offline start)", async () => {
  const env = pulling([{ ok: true }]);
  expect(await env.runtime.prepareImage("house-agent:test", "/context")).toEqual({ ref: PIN.ref, id: PIN.config });
  expect(await env.runtime.prepareImage("house-agent:test", "/context")).toEqual({ ref: PIN.ref, id: PIN.config });
  expect(env.pulled()).toEqual([PIN.ref]);
  expect(env.exports()).toBe(0);
  // Another runtime (a restart) with no network: what msb holds by the digest reference is enough.
  const offline = pulling([], { held: { digest: PIN.manifest, config: PIN.config } });
  expect(await offline.runtime.prepareImage("house-agent:test", "/context")).toEqual({ ref: PIN.ref, id: PIN.config });
  expect(offline.pulls()).toBe(0);
});

test("an image's source is resolved once per process: what a scout's card was shown is what its VM is made from", async () => {
  let asked = 0, source: ImageSource = { kind: "pinned", pin: PIN };
  const env = setup();
  const runtime = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", builder: env.builder, homesDir: env.homesDir, proxyPort: 3128, relayPort: 8080, run: env.run, images: async () => { asked++; return source; } });
  expect(await runtime.imageSource("house-agent:test", "/context")).toEqual({ kind: "pinned", pin: PIN });
  source = { kind: "build" }; // what a later resolution would say: never asked, the first answer holds
  expect(await runtime.imageSource("house-agent:test", "/context")).toEqual({ kind: "pinned", pin: PIN });
  expect(asked).toBe(1);
});

test("a pulled image whose digest or config digest is not the pin's is refused and removed: never booted, never built around", async () => {
  for (const served of [{ digest: PIN.manifest, config: D("e") }, { digest: D("f"), config: PIN.config }]) {
    // A checkout too (buildable): a mismatch is no failure to download, so nothing is built in its place.
    for (const source of [{ kind: "pinned", pin: PIN }, { kind: "pinned", pin: PIN, buildable: true }] as ImageSource[]) {
      const env = pulling([{ ok: true }], { source, served });
      await expect(env.runtime.prepareImage("house-agent:test", "/context")).rejects.toThrow(new ImageMismatch(PIN.ref));
      expect(env.cached.has(PIN.ref)).toBe(false);
      expect(env.exports()).toBe(0);
      expect(env.pulls()).toBe(1);
    }
  }
  // One held that is not the pin's: refused and removed, so the next start pulls it again.
  const held = pulling([{ ok: true }], { held: { digest: PIN.manifest, config: D("e") } });
  await expect(held.runtime.prepareImage("house-agent:test", "/context")).rejects.toThrow(ImageMismatch);
  expect(held.pulls()).toBe(0);
  expect(await held.runtime.prepareImage("house-agent:test", "/context")).toEqual({ ref: PIN.ref, id: PIN.config });
  expect(held.pulled()).toEqual([PIN.ref]);
});

test("a registry's passing refusal is retried", async () => {
  const env = pulling([{ ok: false, stderr: "OCI API error: retry-after" }, { ok: true }]);
  expect((await env.runtime.prepareImage("house-agent:test", "/context")).ref).toBe(PIN.ref);
  expect(env.pulls()).toBe(2);
});

test("a release's pinned image that cannot be downloaded leaves its bots unavailable with words: no build, no tag", async () => {
  const env = pulling([{ ok: false, stderr: "offline\nmore" }, { ok: false, stderr: "offline" }, { ok: false, stderr: "offline" }]);
  await expect(env.runtime.prepareImage("house-agent:test", "/context")).rejects.toThrow(`could not download the image ${PIN.ref} (offline): bots on it cannot start until it can be downloaded`);
  expect(env.pulled()).toEqual([PIN.ref, PIN.ref, PIN.ref]);
  expect(env.exports()).toBe(0);
  // Not obtainable at all (a compiled Household without its lock): said, and msb is not even asked.
  const none = pulling([], { source: { kind: "unavailable", reason: "this Household was compiled without its image lock" } });
  await expect(none.runtime.prepareImage("house-agent:test", "/context")).rejects.toThrow("this Household was compiled without its image lock");
  expect(none.pulls()).toBe(0);
  expect(none.exports()).toBe(0);
});

test("a checkout's pinned image that cannot be pulled is built here; one with no lock is built without trying", async () => {
  const failing = pulling([], { source: { kind: "pinned", pin: PIN, buildable: true } });
  expect(await failing.runtime.prepareImage("house-agent:test", "/context")).toEqual({ ref: "house-agent:test", id: "sha256:new" });
  expect(failing.pulls()).toBe(3);
  const local = pulling([], { source: { kind: "build" } });
  expect(await local.runtime.prepareImage("house-agent:test", "/context")).toEqual({ ref: "house-agent:test", id: "sha256:new" });
  expect(local.pulls()).toBe(0);
});

test("an image Household has no folder for (a release's bundled harness plugin's): pulled by its pin and nothing else; never built, and said why", async () => {
  const env = pulling([{ ok: true }]);
  let built = 0;
  env.builder.buildImage = async () => { built++; return "sha256:new"; };
  expect(await env.runtime.prepareImage("house-agent:test", undefined)).toEqual({ ref: PIN.ref, id: PIN.config });
  expect(env.pulled()).toEqual([PIN.ref]);
  // Nothing pinned for it: nothing to build from, nothing built.
  const local = pulling([], { source: { kind: "build" } });
  local.builder.buildImage = async () => { built++; return "sha256:new"; };
  await expect(local.runtime.prepareImage("house-agent:test", undefined)).rejects.toThrow("no image context: Household doesn't know where the folder of house-agent:test is, so it can't build it here");
  const failing = pulling([], { source: { kind: "pinned", pin: PIN, buildable: true } });
  failing.builder.buildImage = async () => { built++; return "sha256:new"; };
  await expect(failing.runtime.prepareImage("house-agent:test", undefined)).rejects.toThrow("building it here failed too: no image context");
  expect(built).toBe(0);
});

test("when neither the pull nor the build works in a checkout, the error says both", async () => {
  const env = pulling([{ ok: false, stderr: "denied\nmore" }, { ok: false, stderr: "denied" }, { ok: false, stderr: "denied" }], { source: { kind: "pinned", pin: PIN, buildable: true } });
  env.builder.buildImage = async () => { throw new Error("docker build  failed: no docker"); };
  await expect(env.runtime.prepareImage("house-agent:test", "/context")).rejects.toThrow(`could not download the image ${PIN.ref} (denied): bots on it cannot start until it can be downloaded; building it here failed too: docker build  failed: no docker`);
});

test("pinState: verified only when both digests are the pin's; nothing held is absent; anything else a mismatch", () => {
  const answer = (value: unknown) => ({ ok: true, stdout: JSON.stringify(value) });
  expect(pinState(answer({ digest: PIN.manifest, config: { digest: PIN.config } }), PIN)).toBe("verified");
  expect(pinState({ ok: false, stdout: "" }, PIN)).toBe("absent");
  expect(pinState(answer({ digest: PIN.manifest, config: { digest: D("e") } }), PIN)).toBe("mismatch");
  expect(pinState(answer({ digest: D("e"), config: { digest: PIN.config } }), PIN)).toBe("mismatch");
  // An answer that says neither (not JSON, or without both digests) is no mismatch: it tells nothing.
  expect(pinState(answer({ config: { digest: PIN.config } }), PIN)).toBe("unreadable");
  expect(pinState(answer({ digest: PIN.manifest, config: null }), PIN)).toBe("unreadable");
  expect(pinState(answer([]), PIN)).toBe("unreadable");
  expect(pinState({ ok: true, stdout: "not json" }, PIN)).toBe("unreadable");
});

test("an image msb describes in a way not understood is refused in plain words, nothing of it removed, nothing built around it", async () => {
  for (const source of [{ kind: "pinned", pin: PIN }, { kind: "pinned", pin: PIN, buildable: true }] as ImageSource[]) {
    // Held already, or just pulled: either way the answer is not understood.
    for (const held of [true, false]) {
      const env = pulling([{ ok: true }], { source, served: { digest: undefined, config: PIN.config } as unknown as { digest: string; config: string }, ...(held ? { held: { digest: undefined, config: PIN.config } as unknown as { digest: string; config: string } } : {}) });
      await expect(env.runtime.prepareImage("house-agent:test", "/context")).rejects.toThrow(new ImageUnreadable(PIN.ref));
      expect(env.calls.filter(({ command }) => command[2] === "remove")).toEqual([]);
      expect(env.cached.has(PIN.ref)).toBe(true);
      expect(env.exports()).toBe(0);
    }
  }
});

test("resident maxima survive staged shrink and a new runtime instance; stopped VMs release them", async () => {
  const { ACTIVE_RESOURCES_LABEL } = await import("../../src/infra/microsandbox-runtime");
  const item = { name: "household.work.pet", status: "Running", config: { labels: { "household.owner": "me" } as Record<string,string>, resources: { cpus: 6, memory_mib: 6144 } } };
  const backend: MicrosandboxRun = async command => {
    const args = command.slice(1);
    if (args[0] === "--version") return { ok: true, stdout: "msb 0.7.13", stderr: "" };
    if (args[0] === "list") return { ok: true, stdout: JSON.stringify([{ name: item.name }]), stderr: "" };
    if (args[0] === "inspect") return { ok: true, stdout: JSON.stringify(item), stderr: "" };
    if (args[0] === "modify") {
      if (args.includes("--label")) {
        const label = args[args.indexOf("--label") + 1]!;
        item.config.labels[label.slice(0,label.indexOf("="))] = label.slice(label.indexOf("=")+1);
      }
      if (args.includes("--cpus")) item.config.resources.cpus = Number(args[args.indexOf("--cpus")+1]);
      if (args.includes("--memory")) item.config.resources.memory_mib = parseFloat(args[args.indexOf("--memory")+1]!);
    }
    if (args[0] === "stop") item.status = "Stopped";
    return { ok: true, stdout: "", stderr: "" };
  };
  const options = { storage: fixedStorage(), msb: "msb", homesDir: tempDir(), proxyPort: 3128, relayPort: 8080, builder: { buildImage: async () => "", exportImage: async () => {}, cancel() {} }, run: backend };
  const runtime = new MicrosandboxRuntime(options);
  await runtime.configureResources(item.name, { cpus: 2, memoryMiB: 1024 });
  expect(item.config.resources.cpus).toBe(2);
  expect(JSON.parse(item.config.labels[ACTIVE_RESOURCES_LABEL]!)).toEqual({ cpus: 6, memoryMiB: 6144 });
  const adopted = new MicrosandboxRuntime(options);
  expect((await adopted.machine(item.name))!.resources).toEqual({ cpus: 6, memoryMiB: 6144 });
  await adopted.configureResources(item.name, { cpus: 1, memoryMiB: 512 });
  expect((await adopted.machine(item.name))!.resources!.cpus).toBe(6);
  await adopted.stopContainer(item.name);
  expect((await adopted.machine(item.name))!.resources).toBeUndefined();
});

test("an msb answer whose entries or resource label are of another shape fails as an invalid response, never a TypeError", async () => {
  const { ACTIVE_RESOURCES_LABEL } = await import("../../src/infra/microsandbox-runtime");
  const name = "household.work.pet";
  let item: object = {};
  const backend: MicrosandboxRun = async command => {
    const args = command.slice(1);
    if (args[0] === "--version") return { ok: true, stdout: "msb 0.7.13", stderr: "" };
    if (args[0] === "list") return { ok: true, stdout: JSON.stringify([{ name }]), stderr: "" };
    if (args[0] === "inspect") return { ok: true, stdout: JSON.stringify(item), stderr: "" };
    return { ok: true, stdout: "", stderr: "" };
  };
  const runtime = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", homesDir: tempDir(), proxyPort: 3128, relayPort: 8080, builder: { buildImage: async () => "", exportImage: async () => {}, cancel() {} }, run: backend });
  const vm = (config: object) => ({ name, status: "Stopped", config: { labels: { "household.owner": "me" }, ...config } });
  for (const config of [{ env: [null] }, { env: [{ value: "no key" }] }, { env: "HOUSEHOLD_SKILLS_DIRECTORY" }]) {
    item = vm(config);
    await expect(runtime.container(name)).rejects.toThrow("invalid microsandbox response");
    await expect(runtime.startContainer(name)).rejects.toThrow("invalid microsandbox response");
  }
  for (const label of ["not json", JSON.stringify({ cpus: "6", memoryMiB: 6144 }), "null"]) {
    item = { name, status: "Running", config: { labels: { "household.owner": "me", [ACTIVE_RESOURCES_LABEL]: label } } };
    await expect(runtime.listContainers("household.owner")).rejects.toThrow("invalid microsandbox response");
  }
  item = vm({ env: [{ key: "HOME", value: "/home/agent" }], resources: { cpus: 2, memory_mib: 1024 } });
  expect(await runtime.container(name)).toEqual({ name, state: "stopped", labels: { "household.owner": "me" } });
});

test("a disk counts as gone only when a listing that worked says so, and once removed it is checked gone", async () => {
  const env = setup();
  env.volumes.add("household.work.sibling.w1.docker");
  // The listing cannot be read: a failure, never "no such disk"; nothing is removed.
  env.failVolumeList(true);
  await expect(env.runtime.removeDisk("household.work.sibling.w1.docker")).rejects.toThrow("microsandbox volume failed");
  expect(env.volumes.has("household.work.sibling.w1.docker")).toBe(true);
  env.failVolumeList(false);
  const removeCalls = () => env.calls.filter(({ command }) => command[1] === "volume" && command[2] === "remove").length;
  await env.runtime.removeDisk("household.work.sibling.w1.docker");
  expect(env.volumes.has("household.work.sibling.w1.docker")).toBe(false);
  expect(removeCalls()).toBe(1);
  // Listed absent: nothing to do.
  await env.runtime.removeDisk("household.work.sibling.w1.docker");
  expect(removeCalls()).toBe(1);
});

test("a VM is removed on a condition: only the one with the labels expected, and only said removed once it is gone", async () => {
  const env = setup();
  await env.runtime.runContainer({ name: "household.work.sibling", image: "image", labels: { "household.owner": "test-owner", "household.vm": "v1" } });
  env.labels.set("household.work.sibling", { "household.owner": "test-owner", "household.vm": "v1" });
  expect(await env.runtime.removeContainerIf("household.work.sibling", { "household.vm": "v2" })).toBe("mismatch");
  expect(env.states.has("household.work.sibling")).toBe(true);
  expect(await env.runtime.removeContainerIf("household.work.sibling", { "household.owner": "test-owner", "household.vm": "v1" })).toBe("removed");
  expect(env.states.has("household.work.sibling")).toBe(false);
  expect(await env.runtime.removeContainerIf("household.work.sibling", { "household.vm": "v1" })).toBe("absent");
});

test("a VM of other labels under the name right after the conditional removal is reported, never taken for ours", async () => {
  const env = setup();
  await env.runtime.runContainer({ name: "household.work.sibling", image: "image" });
  env.labels.set("household.work.sibling", { "household.owner": "test-owner", "household.vm": "v1" });
  // Between the remove and the check after it, another instance makes a VM of the same name.
  const runtime = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", builder: env.builder, homesDir: env.homesDir, proxyPort: 3128, relayPort: 8080, run: async (command, options) => {
    const result = await env.run(command, options);
    if (command[1] === "remove") { env.states.set("household.work.sibling", "Running"); env.labels.set("household.work.sibling", { "household.owner": "someone-else" }); }
    return result;
  } });
  expect(await runtime.removeContainerIf("household.work.sibling", { "household.owner": "test-owner", "household.vm": "v1" })).toBe("replaced");
  // The check is the inspect right before the remove.
  const commands = env.calls.map(({ command }) => command.slice(1).join(" "));
  const removeAt = commands.indexOf("remove --force household.work.sibling");
  expect(commands[removeAt - 1]).toBe("inspect household.work.sibling --format json");
});

test("a command into a VM a backup froze is not run, and one that ran across a freeze is `frozen`, never a failure (N2); a stream into one is refused", async () => {
  const env = setup();
  const freezes = new FreezeState();
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((done) => { entered = done; });
  const held = new Promise<void>((done) => { release = done; });
  const runtime = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", builder: env.builder, homesDir: env.homesDir, proxyPort: 3128, relayPort: 8080, freezes, run: async (command, options) => {
    if (command.includes("slow")) { entered(); await held; return { ok: false, stdout: "", stderr: "timed out", code: 1 }; }
    return env.run(command, options);
  } });
  freezes.freeze("pet");
  const before = env.calls.length;
  expect(await runtime.exec("pet", ["true"])).toEqual({ ok: false, output: "", frozen: true, unrun: true });
  expect(env.calls.length).toBe(before); // nothing spawned, and it says so (`unrun`): a send may be retried
  expect(() => runtime.spawnStream(["exec", "pet"], "pet")).toThrow(FrozenError);
  freezes.thaw("pet");
  // In flight as the freeze came: as hung as the VM, said `frozen`, whatever msb said.
  const running = runtime.exec("pet", ["slow"]);
  await started;
  expect(freezes.inFlight("pet")).toBe(1);
  freezes.freeze("pet");
  release();
  expect(await running).toEqual({ ok: false, output: "", frozen: true }); // spawned: no `unrun`, its input may have landed
  expect(freezes.inFlight("pet")).toBe(0);
});

test("a scout's VM (decision P3): created with --pull never, no disk, no guest services, and no setup or on-start exec, its wrappers included; a bot's keeps them", async () => {
  const env = setup();
  env.guestDocker();
  const ca = join(tempDir(), "ca.crt"); writeFileSync(ca, "public CA");
  await env.runtime.runContainer({ name: "household.work.scout-a", image: "household-scout-x", env: { HTTP_PROXY: "http://proxy" }, labels: { "household.owner": "test-owner" }, mounts: [{ type: "bind", source: ca, target: "/etc/household/ca.crt", readOnly: true }], noGuestServices: true, noEnvironmentPhases: true });
  const lines = env.calls.map(({ command }) => command);
  const create = lines.find((command) => command[1] === "create")!;
  expect(create.slice(create.indexOf("--pull"), create.indexOf("--pull") + 2)).toEqual(["--pull", "never"]);
  expect(create).not.toContain("--mount-named");
  expect(lines.some((command) => command[1] === "volume")).toBe(false);
  expect(lines.some((command) => command.includes(GUEST_SERVICES_INSTALL))).toBe(false);
  expect(lines.some((command) => command.some((arg) => arg === environmentScript("setup", true) || arg === environmentScript("onStart", true)))).toBe(false);
  // What it still runs: Household's CA trusted, then its agent.
  expect(lines.some((command) => command.includes(GUEST_TRUST_SETUP))).toBe(true);
  expect(lines.some((command) => command.join(" ") === "msb exec --detach --no-stdin --no-tty household.work.scout-a -- /image-entrypoint image-argument")).toBe(true);
  // A bot's VM made after it, by the same runtime: its services and both phases, as before.
  env.calls.length = 0;
  await env.runtime.runContainer({ name: "household.work.sibling", image: "household-agent-x", labels: { "household.owner": "test-owner" }, mounts: [{ type: "disk", source: "household.work.sibling.docker", target: "/var/lib/docker", size: "10G" }] });
  const bot = env.calls.map(({ command }) => command);
  expect(bot.some((command) => command.includes(GUEST_SERVICES_INSTALL))).toBe(true);
  expect(bot.filter((command) => command.some((arg) => arg === environmentScript("setup", true) || arg === environmentScript("onStart", true)))).toHaveLength(2);
});

const SCOUT_PIN: PinnedImage = { ref: `ghcr.io/underwear/household-scout-x@${D("1")}`, manifest: D("1"), config: D("4"), index: D("5") };

test("a scout's standard image, pinned: pulled by its digest and checked, its source asked once with its folder and its harness image's", async () => {
  const asked: unknown[][] = [];
  const env = pulling([{ ok: true }], { served: { digest: SCOUT_PIN.manifest, config: SCOUT_PIN.config }, scout: { context: "/repo/src/scout-image", sources: async (...args) => { asked.push(args); return { kind: "pinned", pin: SCOUT_PIN }; } } });
  expect(await env.runtime.prepareScoutImage("household-scout-x", "household-agent-x", "/repo/adapters/x")).toEqual({ kind: "pinned", ref: SCOUT_PIN.ref, id: SCOUT_PIN.config, pin: SCOUT_PIN });
  expect(await env.runtime.scoutImageSource("household-scout-x", "/repo/adapters/x")).toEqual({ kind: "pinned", pin: SCOUT_PIN });
  expect(asked).toEqual([["household-scout-x", "/repo/src/scout-image", "/repo/adapters/x"]]);
  expect(env.pulled()).toEqual([SCOUT_PIN.ref]);
  expect(env.exports()).toBe(0);
  // What microsandbox holds of it now: a look within a bound, never a pull.
  expect(await env.runtime.inspectImage({ kind: "pinned", ref: SCOUT_PIN.ref, id: SCOUT_PIN.config, pin: SCOUT_PIN }, 1000)).toBe("verified");
  env.cached.delete(SCOUT_PIN.ref);
  expect(await env.runtime.inspectImage({ kind: "pinned", ref: SCOUT_PIN.ref, id: SCOUT_PIN.config, pin: SCOUT_PIN }, 1000)).toBe("absent");
  expect(env.pulls()).toBe(1);
});

test("a scout image's download ends when its waiter leaves: no further try, said as such; a release's that cannot be had is never built", async () => {
  const scout = { sources: async () => ({ kind: "pinned" as const, pin: SCOUT_PIN }) };
  // Its waiter leaves while the first try is under way.
  const left = new AbortController();
  const env = pulling([{ ok: false, stderr: "slow" }, { ok: false }, { ok: false }], { scout, onPull: () => left.abort() });
  await expect(env.runtime.prepareScoutImage("household-scout-x", "household-agent-x", undefined, left.signal)).rejects.toBeInstanceOf(Lapsed);
  expect(env.pulls()).toBe(1);
  // Each pull ran on the waiter's signal (with the stop's): leaving kills the one under way.
  expect(env.calls.find(({ command }) => command[1] === "pull")!.options.signal?.aborted).toBe(true);
  // A release's pin (not buildable) that cannot be downloaded: refused with words, nothing built.
  let built = 0;
  env.builder.buildImage = async () => { built++; return "sha256:new"; };
  const release = pulling([{ ok: false, stderr: "offline" }, { ok: false }, { ok: false }], { scout: { ...scout, context: "/repo/src/scout-image" } });
  release.builder.buildImage = env.builder.buildImage;
  await expect(release.runtime.prepareScoutImage("household-scout-x", "household-agent-x", undefined)).rejects.toThrow("could not download the standard scout image household-scout-x");
  expect(built).toBe(0);
  const none = pulling([], { scout: { sources: async () => ({ kind: "unavailable", reason: "release v1.0.0 has no standard scout image household-scout-x for arm64" }) } });
  await expect(none.runtime.prepareScoutImage("household-scout-x", "household-agent-x", undefined)).rejects.toThrow("release v1.0.0 has no standard scout image household-scout-x for arm64");
  expect(none.pulls()).toBe(0);
});

test("a checkout builds the scout image from its folder FROM its harness image as resolved: the one built here, or the pinned one by its digest", async () => {
  const builds: { tag: string; context: string; args?: Readonly<Record<string, string>> }[] = [];
  const recording = (env: ReturnType<typeof pulling>) => { env.builder.buildImage = async (tag: string, context: string, args?: Readonly<Record<string, string>>) => { builds.push({ tag, context, ...(args ? { args } : {}) }); return "sha256:new"; }; return env; };
  // The harness image built here: built first, then the scout image on it.
  const local = recording(pulling([], { source: { kind: "build" }, scout: { context: "/repo/src/scout-image", sources: async () => ({ kind: "build" }) } }));
  expect(await local.runtime.prepareScoutImage("household-scout-x", "household-agent-x", "/repo/adapters/x")).toEqual({ kind: "built", ref: "household-scout-x", id: "sha256:new" });
  expect(builds).toEqual([{ tag: "household-agent-x", context: "/repo/adapters/x" }, { tag: "household-scout-x", context: "/repo/src/scout-image", args: { AGENT_IMAGE: "household-agent-x" } }]);
  expect(await local.runtime.inspectImage({ kind: "built", ref: "household-scout-x", id: "sha256:new" }, 1000)).toBe("verified");
  expect(await local.runtime.inspectImage({ kind: "built", ref: "household-scout-x", id: "sha256:other" }, 1000)).toBe("mismatch");
  // The harness image pinned (a clean release tag): the scout image built on that very digest, the harness never built.
  builds.length = 0;
  const pinned = recording(pulling([], { source: { kind: "pinned", pin: PIN, buildable: true }, scout: { context: "/repo/src/scout-image", sources: async () => ({ kind: "build" }) } }));
  expect((await pinned.runtime.prepareScoutImage("household-scout-x", "household-agent-x", "/repo/adapters/x")).kind).toBe("built");
  expect(builds).toEqual([{ tag: "household-scout-x", context: "/repo/src/scout-image", args: { AGENT_IMAGE: PIN.ref } }]);
  // A clean release-tag checkout's published scout pin that cannot be pulled: refused after its tries, never built here
  // (its runs' cards name the pin; a build here would only be refused after it).
  builds.length = 0;
  const fallback = recording(pulling([], { source: { kind: "build" }, scout: { context: "/repo/src/scout-image", sources: async () => ({ kind: "pinned", pin: SCOUT_PIN, buildable: true }) } }));
  await expect(fallback.runtime.prepareScoutImage("household-scout-x", "household-agent-x", "/repo/adapters/x")).rejects.toThrow("could not download the standard scout image household-scout-x");
  expect(fallback.pulls()).toBe(3);
  expect(builds).toEqual([]);
  // No folder for it (none known): nothing to build from, said so.
  const nowhere = pulling([], { scout: { sources: async () => ({ kind: "build" }) } });
  await expect(nowhere.runtime.prepareScoutImage("household-scout-x", "household-agent-x", "/repo/adapters/x")).rejects.toThrow("Household doesn't know where the folder of household-scout-x is");
});

test("a checkout's scout build runs on its preparation's own signal: its last waiter leaving stops the build and nothing after it, never a bot's build", async () => {
  const env = pulling([], { source: { kind: "build" }, scout: { context: "/repo/src/scout-image", sources: async () => ({ kind: "build" }) } });
  const builds: { tag: string; signal?: AbortSignal }[] = [];
  let finishBot!: () => void;
  const botHeld = new Promise<void>((resolve) => { finishBot = resolve; });
  env.builder.buildImage = async (tag: string, _context: string, _args?: Readonly<Record<string, string>>, signal?: AbortSignal) => {
    builds.push({ tag, ...(signal ? { signal } : {}) });
    if (tag === "house-agent:bot") { await botHeld; return "sha256:new"; }
    // A build that finishes all the same as its signal aborts (docker was done): nothing after it starts.
    if (tag === "household-scout-x") await new Promise<void>((resolve) => signal?.addEventListener("abort", () => setTimeout(resolve, 5), { once: true }));
    return "sha256:new";
  };
  let exported = 0;
  env.builder.exportImage = async () => { exported++; };
  // A bot's build under way, and the scout's.
  const bot = env.runtime.prepareImage("house-agent:bot", "/adapters/bot");
  const left = new AbortController();
  const scout = env.runtime.prepareScoutImage("household-scout-x", "household-agent-x", "/repo/adapters/x", left.signal);
  await waitFor(() => builds.some((each) => each.tag === "household-scout-x"));
  left.abort();
  await expect(scout).rejects.toThrow();
  expect(builds.find((each) => each.tag === "household-scout-x")!.signal!.aborted).toBe(true);
  expect(builds.find((each) => each.tag === "household-agent-x")!.signal).toBeDefined(); // its parent's build on it too
  expect(exported).toBe(0); // nothing after the build: no export, no import
  expect(env.calls.some(({ command }) => command[1] === "load")).toBe(false);
  // The bot's build is not stopped by it.
  expect(builds.find((each) => each.tag === "house-agent:bot")!.signal).toBeUndefined();
  finishBot();
  expect((await bot).ref).toBe("house-agent:bot");
});

test("what a VM was made with (no guest services, no phases) goes with it: one made again under the name runs its own", async () => {
  const env = setup();
  env.guestDocker();
  await env.runtime.runContainer({ name: "household.work.scout-r", image: "household-scout-x", labels: { "household.owner": "test-owner" }, noGuestServices: true, noEnvironmentPhases: true });
  expect(await removeByName(env.runtime, "household.work.scout-r")).toBe("removed");
  env.calls.length = 0;
  // Started again under that name without the flags (another VM's launch, through a start, not a create).
  env.states.set("household.work.scout-r", "Stopped");
  env.labels.set("household.work.scout-r", { "household.owner": "test-owner" });
  await env.runtime.startContainer("household.work.scout-r");
  const lines = env.calls.map(({ command }) => command);
  expect(lines.some((command) => command.includes(GUEST_SERVICES_INSTALL))).toBe(true);
  expect(lines.some((command) => command.some((arg) => arg === environmentScript("setup", true)))).toBe(true);
});

test("an image look that took its whole time is unknown, never gone; a scout's failed download says so in a scout's words", async () => {
  const env = setup();
  const slow: MicrosandboxRun = async (command, options) => {
    if (command[1] === "image") { await Bun.sleep(30); return { ok: false, stdout: "", stderr: "", code: 1 }; }
    return env.run(command, options);
  };
  const runtime = new MicrosandboxRuntime({ storage: fixedStorage(), msb: "msb", builder: env.builder, homesDir: env.homesDir, proxyPort: 3128, relayPort: 8080, run: slow });
  expect(await runtime.inspectImage({ kind: "built", ref: "household-scout-x", id: "sha256:x" }, 20)).toBe("unknown");
  const failing = pulling([{ ok: false, stderr: "offline" }, { ok: false, stderr: "offline" }, { ok: false, stderr: "offline" }], { scout: { sources: async () => ({ kind: "pinned", pin: SCOUT_PIN }) } });
  await expect(failing.runtime.prepareScoutImage("household-scout-x", "household-agent-x", undefined)).rejects.toThrow("could not download the standard scout image household-scout-x (offline): scouts cannot start until it can be downloaded");
});
