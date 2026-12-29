import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchdSupervisor, LAUNCHD_SCRIPT, serviceFiles, spawnDetached, systemdSupervisor } from "../../src/infra/service-supervisor";
import { tempDir } from "../helpers";

/*
 * The supervisors' real commands, run against stub `launchctl`, `systemctl` and `loginctl` scripts in a temporary
 * folder that log their arguments: never the machine's own. The helper script is run for real, its `sleep` a no-op.
 */

/** A stub command at `<dir>/<name>`: logs its arguments to `<dir>/calls`, then runs `body` (sh). */
function stub(dir: string, name: string, body: string): string {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(dir, "calls")}"\n${body}\n`, { mode: 0o755 });
  return file;
}
const calls = (dir: string) => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : []);
const noWait = async () => {};
const ran = { exited: Promise.resolve(0) };

/** Runs the helper script with `sleep` a no-op (its waits are bounded by counts, not time); its exit code and stderr. */
async function runHelper(args: string[]): Promise<{ code: number; stderr: string }> {
  const child = Bun.spawn(["/bin/sh", "-c", `sleep() { :; }\n${LAUNCHD_SCRIPT}`, "household-service", ...args], { stdout: "pipe", stderr: "pipe" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  return { code, stderr };
}

test("launchd: its state from launchctl print; loaded or not, and the pid it runs", async () => {
  const dir = tempDir();
  const launchctl = stub(dir, "launchctl", `[ -e "${dir}/loaded" ] || exit 113\nprintf '\\tstate = running\\n\\tpid = 4321\\n'`);
  const supervisor = launchdSupervisor({ uid: 501, launchctl, log: join(dir, "log") });
  expect(await supervisor.state()).toEqual({ loaded: false });
  writeFileSync(join(dir, "loaded"), "");
  expect(await supervisor.state()).toEqual({ loaded: true, pid: 4321 });
});

test("launchd: a bootstrap refused (the I/O error right after a bootout) is tried again; refused every time, said with launchctl's words", async () => {
  const dir = tempDir();
  const launchctl = stub(dir, "launchctl", `n=$(cat "${dir}/n" 2>/dev/null || echo 0); echo $((n + 1)) > "${dir}/n"\n[ "$n" -ge 2 ] && exit 0\necho "Bootstrap failed: 5: Input/output error" >&2; exit 5`);
  await launchdSupervisor({ uid: 501, launchctl, log: join(dir, "log"), wait: noWait }).load("/x/agent.plist");
  expect(calls(dir)).toEqual(Array(3).fill("bootstrap gui/501 /x/agent.plist"));
  const never = tempDir();
  const refusing = stub(never, "launchctl", 'echo "Bootstrap failed: 5: Input/output error" >&2; exit 5');
  await expect(launchdSupervisor({ uid: 501, launchctl: refusing, log: join(never, "log"), wait: noWait }).load("/x/agent.plist")).rejects.toThrow("launchctl bootstrap gui/501 /x/agent.plist failed: Bootstrap failed: 5: Input/output error");
});

test("Opus M1: launchd never kills Household: a restart is launchctl kill SIGTERM; a reload and a removal are the helper, with the pid to wait for", async () => {
  const dir = tempDir();
  const launchctl = stub(dir, "launchctl", "exit 0");
  const spawned: string[][] = [];
  const supervisor = launchdSupervisor({ uid: 501, launchctl, log: join(dir, "household.log"), spawn: (command) => { spawned.push(command); return ran; } });
  await supervisor.restart();
  expect(calls(dir)).toEqual(["kill SIGTERM gui/501/dev.agents-household.house"]);
  await supervisor.reload("/x/agent.plist", 41);
  await supervisor.unload(41);
  await supervisor.unload(undefined);
  expect(spawned.map((command) => command.slice(4))).toEqual([
    ["reload", launchctl, "gui/501", "dev.agents-household.house", "/x/agent.plist", "41"],
    ["remove", launchctl, "gui/501", "dev.agents-household.house", "", "41"],
    ["remove", launchctl, "gui/501", "dev.agents-household.house", "", ""],
  ]);
  expect(spawned[0]!.slice(0, 3)).toEqual(["/bin/sh", "-c", LAUNCHD_SCRIPT]);
  // forget only removes the file: the job stays loaded until unloaded.
  const order: string[] = [];
  await supervisor.forget(() => order.push("rm"));
  expect(order).toEqual(["rm"]);
});

test("the helper: SIGTERM through launchd, the pid waited for until it is gone, then bootout, a wait until launchd lets it go, then bootstrap again after an I/O error", async () => {
  const dir = tempDir();
  const victim = Bun.spawn(["sleep", "60"]);
  writeFileSync(join(dir, "loaded"), "");
  const launchctl = stub(dir, "launchctl", [
    'case "$1" in',
    `  kill) kill -TERM ${victim.pid} ;;`,
    `  bootout) rm -f "${dir}/loaded" ;;`,
    `  print) [ -e "${dir}/loaded" ] || exit 113 ;;`,
    `  bootstrap) if [ -e "${dir}/refused" ]; then touch "${dir}/loaded"; else touch "${dir}/refused"; echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; fi ;;`,
    "esac",
  ].join("\n"));
  expect((await runHelper(["reload", launchctl, "gui/501", "dev.agents-household.house", "/x/agent.plist", String(victim.pid)])).code).toBe(0);
  await victim.exited;
  expect(calls(dir)).toEqual([
    "kill SIGTERM gui/501/dev.agents-household.house",
    "bootout gui/501/dev.agents-household.house",
    "print gui/501/dev.agents-household.house",
    "bootstrap gui/501 /x/agent.plist",
    "bootstrap gui/501 /x/agent.plist",
  ]);
  // A removal stops at bootout.
  const gone = tempDir();
  const plain = stub(gone, "launchctl", 'case "$1" in print) exit 113 ;; esac');
  expect((await runHelper(["remove", plain, "gui/501", "dev.agents-household.house", "", ""])).code).toBe(0);
  expect(calls(gone)).toEqual(["bootout gui/501/dev.agents-household.house", "print gui/501/dev.agents-household.house"]);
}, 20_000);

test("GPT M2: the helper never leaves the service unloaded unsaid: a pid that doesn't go stops it before bootout (exit 2); a bootstrap that never takes exits 1 with the command", async () => {
  const dir = tempDir();
  const stubborn = Bun.spawn(["sleep", "60"]);
  try {
    const launchctl = stub(dir, "launchctl", "exit 0");
    const stuck = await runHelper(["reload", launchctl, "gui/501", "dev.agents-household.house", "/x/agent.plist", String(stubborn.pid)]);
    expect(stuck.code).toBe(2);
    expect(stuck.stderr).toContain("is still stopping: its service is left as it is");
    expect(calls(dir).filter((line) => line.startsWith("bootout"))).toEqual([]);
  } finally { stubborn.kill(); }
  const never = tempDir();
  const refusing = stub(never, "launchctl", 'case "$1" in print) exit 113 ;; bootstrap) exit 5 ;; esac');
  const failed = await runHelper(["reload", refusing, "gui/501", "dev.agents-household.house", "/x/agent.plist", ""]);
  expect(failed.code).toBe(1);
  expect(failed.stderr).toContain("could not load /x/agent.plist again: run launchctl bootstrap gui/501 /x/agent.plist");
  expect(calls(never).filter((line) => line.startsWith("bootstrap"))).toHaveLength(30);
  // launchd refusing the SIGTERM: nothing more done (exit 3).
  const deaf = tempDir();
  const refuser = stub(deaf, "launchctl", 'case "$1" in kill) exit 1 ;; esac');
  expect((await runHelper(["remove", refuser, "gui/501", "dev.agents-household.house", "", "1"])).code).toBe(3);
  expect(calls(deaf)).toEqual(["kill SIGTERM gui/501/dev.agents-household.house"]);
}, 30_000);

test("launchd: which service runs a pid as its own, from launchctl list", async () => {
  const dir = tempDir();
  const launchctl = stub(dir, "launchctl", "printf 'PID\\tStatus\\tLabel\\n4321\\t0\\tdev.agents-household.house\\n-\\t0\\tcom.other\\n99\\t0\\tlocal.household\\n'");
  const supervisor = launchdSupervisor({ uid: 501, launchctl, log: join(dir, "log") });
  expect([await supervisor.supervisorOf(4321), await supervisor.supervisorOf(99), await supervisor.supervisorOf(7)]).toEqual([{ name: "dev.agents-household.house", scope: "user" }, { name: "local.household", scope: "user" }, undefined]);
});

test("GPT M1: systemd's enabled, running and failed apart; load, restart, reload, forget, unload as systemctl --user commands in order", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "show"), "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\nMainPID=321\n");
  const systemctl = stub(dir, "systemctl", `case "$2" in show) cat "${dir}/show" ;; esac`);
  const supervisor = systemdSupervisor({ user: "someone", systemctl });
  expect(await supervisor.state()).toEqual({ loaded: true, enabled: true, active: true, failed: false, pid: 321 });
  writeFileSync(join(dir, "show"), "ActiveState=inactive\nUnitFileState=enabled\nMainPID=0\n");
  expect(await supervisor.state()).toEqual({ loaded: true, enabled: true, active: false, failed: false });
  writeFileSync(join(dir, "show"), "ActiveState=active\nUnitFileState=disabled\nMainPID=9\n");
  expect(await supervisor.state()).toEqual({ loaded: true, enabled: false, active: true, failed: false, pid: 9 });
  writeFileSync(join(dir, "show"), "ActiveState=failed\nUnitFileState=enabled\nMainPID=0\n");
  expect(await supervisor.state()).toMatchObject({ failed: true, active: false });
  writeFileSync(join(dir, "calls"), "");
  await supervisor.load("/x");
  await supervisor.restart();
  await supervisor.reload("/x", 9);
  const order: string[] = [];
  await supervisor.forget(() => order.push(`rm after ${calls(dir).length} calls`));
  await supervisor.unload(9);
  expect(calls(dir)).toEqual([
    "--user daemon-reload", "--user enable --now household.service",
    "--user restart --no-block household.service",
    "--user daemon-reload", "--user restart --no-block household.service",
    "--user disable household.service", "--user daemon-reload",
    "--user stop --no-block household.service",
  ]);
  expect(order).toEqual(["rm after 6 calls"]); // after disable, before daemon-reload
});

test("GPT M5, Opus R5: systemd's supervisor of a pid keeps its scope, and counts only when the pid is its main process or it runs house start", async () => {
  const dir = tempDir();
  const systemctl = stub(dir, "systemctl", [
    'case "$3" in',
    '  household.service) printf "MainPID=77\\nExecStart={ path=/home/u/.household/bin/house ; argv[]=/home/u/.household/bin/house start ; }\\n" ;;',
    '  code-server.service) printf "MainPID=12\\nExecStart={ path=/usr/bin/code-server ; argv[]=/usr/bin/code-server ; }\\n" ;;',
    '  wrapper.service) printf "MainPID=30\\nExecStart={ path=/bin/sh ; argv[]=/bin/sh -c /opt/hh/bin/house start ; }\\n" ;;',
    "esac",
  ].join("\n"));
  const cgroups: Record<number, string> = {
    77: "0::/system.slice/household.service\n",
    78: "0::/user.slice/user-1000.slice/user@1000.service/app.slice/household.service\n",
    79: "0::/user.slice/user-1000.slice/user@1000.service/app.slice/code-server.service\n",
    80: "0::/user.slice/user-1000.slice/session-3.scope\n",
    81: "0::/user.slice/user-1000.slice/user@1000.service/app.slice/wrapper.service\n",
  };
  const supervisor = systemdSupervisor({ user: "u", systemctl, cgroup: (pid) => cgroups[pid] });
  expect(await supervisor.supervisorOf(77)).toEqual({ name: "household.service", scope: "system" });
  expect(await supervisor.supervisorOf(78)).toEqual({ name: "household.service", scope: "user" }); // runs house start
  expect(await supervisor.supervisorOf(79)).toBeUndefined(); // a terminal inside code-server.service
  expect(await supervisor.supervisorOf(80)).toBeUndefined();
  expect(await supervisor.supervisorOf(81)).toEqual({ name: "wrapper.service", scope: "user" });
  expect(calls(dir)).toContain("--system show household.service --property=MainPID,ExecStart");
});

test("systemd: a command that fails says systemctl's words; no user manager; lingering", async () => {
  const dir = tempDir();
  const systemctl = stub(dir, "systemctl", 'echo "Failed to connect to bus: No medium found" >&2; exit 1');
  const loginctl = stub(dir, "loginctl", "echo no");
  const supervisor = systemdSupervisor({ user: "someone", systemctl, loginctl });
  await expect(supervisor.load("/x")).rejects.toThrow("systemctl --user daemon-reload failed: Failed to connect to bus: No medium found");
  expect(await supervisor.unusable()).toBe("no systemd user manager answers here (systemctl --user): run it in your own login session, not through sudo or su");
  expect(await supervisor.state()).toEqual({ loaded: false });
  expect(await supervisor.linger()).toBe(false);
});

test("the service's file: written whole and atomically, mode 644 whatever the umask; a link or a non-file is there but never read", () => {
  const dir = tempDir();
  const file = join(dir, "Library", "LaunchAgents", "dev.agents-household.house.plist");
  const umask = process.umask(0o077);
  try {
    serviceFiles.write(file, "first");
    serviceFiles.write(file, "second ".repeat(50_000));
  } finally { process.umask(umask); }
  expect(readFileSync(file, "utf8")).toBe("second ".repeat(50_000));
  expect(statSync(file).mode & 0o777).toBe(0o644);
  expect(readdirSync(join(dir, "Library", "LaunchAgents"))).toEqual(["dev.agents-household.house.plist"]);
  expect([serviceFiles.present(file), serviceFiles.linked(file)]).toEqual([true, false]);
  const link = join(dir, "linked.plist");
  symlinkSync(join(dir, "nowhere"), link);
  expect([serviceFiles.read(link), serviceFiles.present(link), serviceFiles.linked(link)]).toEqual([undefined, true, true]);
  serviceFiles.remove(file);
  expect([serviceFiles.read(file), serviceFiles.present(file)]).toEqual([undefined, false]);
});

test("a detached helper's log is appended to, never written through a link", async () => {
  const dir = tempDir();
  const log = join(dir, "household.log");
  expect(await spawnDetached(["/bin/sh", "-c", "echo said"], log).exited).toBe(0);
  expect(readFileSync(log, "utf8")).toBe("said\n");
  const linked = join(dir, "linked.log");
  symlinkSync(join(dir, "elsewhere.log"), linked);
  expect(() => spawnDetached(["/bin/true"], linked)).toThrow();
  expect(existsSync(join(dir, "elsewhere.log"))).toBe(false);
});
