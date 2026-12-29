import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchdSupervisor, LAUNCHD_RESTART_SCRIPT, LAUNCHD_STOP_SCRIPT, serviceFiles, systemdSupervisor } from "../../src/infra/service-supervisor";
import { tempDir } from "../helpers";

/*
 * The supervisors' real commands, run against stub `launchctl`, `systemctl` and `loginctl` scripts in a temporary
 * folder that log their arguments: never the machine's own.
 */

/** A stub command at `<dir>/<name>`: logs its arguments to `<dir>/calls`, then runs `body` (sh). */
function stub(dir: string, name: string, body: string): string {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(dir, "calls")}"\n${body}\n`, { mode: 0o755 });
  return file;
}
const calls = (dir: string) => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : []);
const noWait = async () => {};

test("launchd: its state from launchctl print; loaded or not, and the pid it runs", async () => {
  const dir = tempDir();
  const launchctl = stub(dir, "launchctl", `[ -e "${dir}/loaded" ] || exit 113\nprintf '\\tstate = running\\n\\tpid = 4321\\n'`);
  const supervisor = launchdSupervisor({ uid: 501, launchctl, log: join(dir, "log") });
  expect(await supervisor.state()).toEqual({ loaded: false });
  writeFileSync(join(dir, "loaded"), "");
  expect(await supervisor.state()).toEqual({ loaded: true, pid: 4321 });
  expect(calls(dir)).toEqual(["print gui/501/dev.agents-household.house", "print gui/501/dev.agents-household.house"]);
});

test("launchd: a bootstrap refused (the I/O error right after a bootout) is tried again; refused every time, said with launchctl's words", async () => {
  const dir = tempDir();
  // Refused twice, then loaded.
  const launchctl = stub(dir, "launchctl", `n=$(cat "${dir}/n" 2>/dev/null || echo 0); echo $((n + 1)) > "${dir}/n"\n[ "$n" -ge 2 ] && exit 0\necho "Bootstrap failed: 5: Input/output error" >&2; exit 5`);
  await launchdSupervisor({ uid: 501, launchctl, log: join(dir, "log"), wait: noWait }).load("/x/agent.plist");
  expect(calls(dir)).toEqual(Array(3).fill("bootstrap gui/501 /x/agent.plist"));
  const never = tempDir();
  const refusing = stub(never, "launchctl", 'echo "Bootstrap failed: 5: Input/output error" >&2; exit 5');
  await expect(launchdSupervisor({ uid: 501, launchctl: refusing, log: join(never, "log"), wait: noWait }).load("/x/agent.plist")).rejects.toThrow("launchctl bootstrap gui/501 /x/agent.plist failed: Bootstrap failed: 5: Input/output error");
  expect(calls(never)).toHaveLength(5);
});

test("launchd: remove boots it out, then the file goes; one not loaded is no failure", async () => {
  for (const body of ["exit 0", 'echo "Boot-out failed: 3: No such process" >&2; exit 3']) {
    const dir = tempDir();
    const launchctl = stub(dir, "launchctl", body);
    const order: string[] = [];
    await launchdSupervisor({ uid: 501, launchctl, log: join(dir, "log") }).remove(() => order.push("rm"));
    expect(calls(dir)[0]).toBe("bootout gui/501/dev.agents-household.house");
    expect(order).toEqual(["rm"]);
  }
});

test("launchd: from inside the service, the file goes at once and the stop is a detached helper started after the answer", async () => {
  const dir = tempDir();
  const spawned: { command: string[]; log: string }[] = [];
  const deferred: (() => Promise<void>)[] = [];
  const order: string[] = [];
  const supervisor = launchdSupervisor({ uid: 501, launchctl: "/stub/launchctl", log: join(dir, "household.log"), spawn: (command, log) => { spawned.push({ command, log }); } });
  await supervisor.removeDetached(() => order.push("rm"), (work) => deferred.push(work));
  expect(order).toEqual(["rm"]);
  expect(spawned).toEqual([]); // nothing stops before the answer
  await deferred[0]!();
  expect(spawned).toEqual([{ command: ["/bin/sh", "-c", LAUNCHD_STOP_SCRIPT, "household-service-stop", "/stub/launchctl", "gui/501/dev.agents-household.house"], log: join(dir, "household.log") }]);
  await supervisor.restartDetached("/x/agent.plist");
  expect(spawned[1]!.command).toEqual(["/bin/sh", "-c", LAUNCHD_RESTART_SCRIPT, "household-service-restart", "/stub/launchctl", "gui/501", "dev.agents-household.house", "/x/agent.plist"]);
});

test("the restart helper boots out, waits until launchd lets the job go, then bootstraps, again after an I/O error", async () => {
  const dir = tempDir();
  // Loaded until booted out; the first bootstrap after it refused, the second taken.
  writeFileSync(join(dir, "loaded"), "");
  const launchctl = stub(dir, "launchctl", [
    'case "$1" in',
    `  bootout) rm -f "${dir}/loaded" ;;`,
    `  print) [ -e "${dir}/loaded" ] || exit 113 ;;`,
    `  bootstrap) if [ -e "${dir}/refused" ]; then touch "${dir}/loaded"; else touch "${dir}/refused"; echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; fi ;;`,
    "esac",
  ].join("\n"));
  const run = Bun.spawn(["/bin/sh", "-c", LAUNCHD_RESTART_SCRIPT, "household-service-restart", launchctl, "gui/501", "dev.agents-household.house", "/x/agent.plist"], { stdout: "pipe", stderr: "pipe" });
  expect(await run.exited).toBe(0);
  expect(calls(dir)).toEqual([
    "bootout gui/501/dev.agents-household.house",
    "print gui/501/dev.agents-household.house",
    "bootstrap gui/501 /x/agent.plist",
    "bootstrap gui/501 /x/agent.plist",
  ]);
  expect(existsSync(join(dir, "loaded"))).toBe(true);
  // The stop helper: a moment, then bootout.
  const stopDir = tempDir();
  const stopper = stub(stopDir, "launchctl", "exit 0");
  expect(await Bun.spawn(["/bin/sh", "-c", LAUNCHD_STOP_SCRIPT, "household-service-stop", stopper, "gui/501/dev.agents-household.house"]).exited).toBe(0);
  expect(calls(stopDir)).toEqual(["bootout gui/501/dev.agents-household.house"]);
}, 30_000);

test("launchd: which service runs a pid, from launchctl list", async () => {
  const dir = tempDir();
  const launchctl = stub(dir, "launchctl", "printf 'PID\\tStatus\\tLabel\\n4321\\t0\\tdev.agents-household.house\\n-\\t0\\tcom.other\\n99\\t0\\tlocal.household\\n'");
  const supervisor = launchdSupervisor({ uid: 501, launchctl, log: join(dir, "log") });
  expect([await supervisor.serviceOf(4321), await supervisor.serviceOf(99), await supervisor.serviceOf(7)]).toEqual(["dev.agents-household.house", "local.household", undefined]);
});

test("systemd: state, load, remove, the detached removal and restart, as systemctl --user commands in order", async () => {
  const dir = tempDir();
  const systemctl = stub(dir, "systemctl", 'case "$2" in show) printf "LoadState=loaded\\nActiveState=active\\nUnitFileState=enabled\\nMainPID=321\\n" ;; esac');
  const supervisor = systemdSupervisor({ user: "someone", systemctl });
  expect(await supervisor.state()).toEqual({ loaded: true, pid: 321 });
  await supervisor.load("/home/someone/.config/systemd/user/household.service");
  const order: string[] = [];
  await supervisor.remove(() => order.push(`rm after ${calls(dir).length} calls`));
  const deferred: (() => Promise<void>)[] = [];
  await supervisor.removeDetached(() => order.push(`rm after ${calls(dir).length} calls`), (work) => deferred.push(work));
  const beforeStop = calls(dir).length;
  await deferred[0]!();
  await supervisor.restartDetached("/home/someone/.config/systemd/user/household.service");
  expect(calls(dir)).toEqual([
    "--user show household.service --property=LoadState,ActiveState,UnitFileState,MainPID",
    "--user daemon-reload", "--user enable --now household.service",
    "--user disable --now household.service", "--user daemon-reload",
    "--user disable household.service", "--user daemon-reload", "--user stop --no-block household.service",
    "--user daemon-reload", "--user restart --no-block household.service",
  ]);
  // Its file goes after the stop (remove), and before the daemon-reload; the detached stop only after the answer.
  expect(order).toEqual(["rm after 4 calls", "rm after 6 calls"]);
  expect(beforeStop).toBe(7);
});

test("systemd: a command that fails says systemctl's words; no user manager, lingering and the unit of a pid", async () => {
  const dir = tempDir();
  const systemctl = stub(dir, "systemctl", 'echo "Failed to connect to bus: No medium found" >&2; exit 1');
  const loginctl = stub(dir, "loginctl", 'echo no');
  const cgroups: Record<number, string> = {
    1: "0::/user.slice/user-1000.slice/user@1000.service/app.slice/household.service\n",
    2: "0::/user.slice/user-1000.slice/session-3.scope\n",
    3: "0::/user.slice/user-1000.slice/user@1000.service/app.slice/my-household.service\n",
  };
  const supervisor = systemdSupervisor({ user: "someone", systemctl, loginctl, cgroup: (pid) => cgroups[pid] });
  await expect(supervisor.load("/x")).rejects.toThrow("systemctl --user daemon-reload failed: Failed to connect to bus: No medium found");
  expect(await supervisor.unusable()).toBe("no systemd user manager answers here (systemctl --user): run it in your own login session, not through sudo or su");
  expect(await supervisor.state()).toEqual({ loaded: false });
  expect(await supervisor.linger()).toBe(false);
  expect(calls(dir).at(-1)).toBe("show-user someone --property=Linger --value");
  expect([await supervisor.serviceOf(1), await supervisor.serviceOf(2), await supervisor.serviceOf(3), await supervisor.serviceOf(4)]).toEqual(["household.service", undefined, "my-household.service", undefined]);
});

test("the service's file: written whole and atomically, mode 644 whatever the umask; read as a regular file only, never through a link", () => {
  const dir = tempDir();
  const file = join(dir, "Library", "LaunchAgents", "dev.agents-household.house.plist");
  const umask = process.umask(0o077);
  try {
    serviceFiles.write(file, "first");
    serviceFiles.write(file, "second");
  } finally { process.umask(umask); }
  expect(readFileSync(file, "utf8")).toBe("second");
  expect(statSync(file).mode & 0o777).toBe(0o644);
  expect(readdirSync(join(dir, "Library", "LaunchAgents"))).toEqual(["dev.agents-household.house.plist"]); // no temporary left
  expect(serviceFiles.read(file)).toBe("second");
  expect(serviceFiles.linked(file)).toBe(false);
  const link = join(dir, "linked.plist");
  symlinkSync(file, link);
  expect(serviceFiles.read(link)).toBeUndefined();
  expect(serviceFiles.linked(link)).toBe(true);
  serviceFiles.remove(file);
  expect(existsSync(file)).toBe(false);
  expect(serviceFiles.read(file)).toBeUndefined();
});
