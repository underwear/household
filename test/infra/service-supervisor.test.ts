import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { launchdSupervisor, NotOwned, serviceFiles, systemdSupervisor, writeServiceFile } from "../../src/infra/service-supervisor";
import { serviceMarked } from "../../src/core/login-service";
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
  const launchctl = stub(dir, "launchctl", `[ -e "${dir}/broken" ] && { echo "Operation timed out" >&2; exit 1; }\n[ -e "${dir}/loaded" ] || { echo "Could not find service \\"dev.agents-household.house\\" in domain for user gui: 501" >&2; exit 113; }\nprintf '\\tstate = running\\n\\tpid = 4321\\n'`);
  const supervisor = launchdSupervisor({ uid: 501, launchctl });
  expect(await supervisor.state()).toEqual({ loaded: false });
  writeFileSync(join(dir, "loaded"), "");
  expect(await supervisor.state()).toEqual({ loaded: true, pid: 4321 });
  // GPT M: a query that fails is no confirmed absence.
  writeFileSync(join(dir, "broken"), "");
  expect(await supervisor.state()).toEqual({ loaded: false, unknown: "launchctl print gui/501/dev.agents-household.house: Operation timed out" });
});

test("launchd: a bootstrap refused (the I/O error right after a bootout) is tried again; refused every time, said with launchctl's words", async () => {
  const dir = tempDir();
  const launchctl = stub(dir, "launchctl", `n=$(cat "${dir}/n" 2>/dev/null || echo 0); echo $((n + 1)) > "${dir}/n"\n[ "$n" -ge 2 ] && exit 0\necho "Bootstrap failed: 5: Input/output error" >&2; exit 5`);
  await launchdSupervisor({ uid: 501, launchctl, wait: noWait }).load("/x/agent.plist");
  expect(calls(dir)).toEqual(Array(3).fill("bootstrap gui/501 /x/agent.plist"));
  const never = tempDir();
  const refusing = stub(never, "launchctl", 'echo "Bootstrap failed: 5: Input/output error" >&2; exit 5');
  await expect(launchdSupervisor({ uid: 501, launchctl: refusing, wait: noWait }).load("/x/agent.plist")).rejects.toThrow("launchctl bootstrap gui/501 /x/agent.plist failed: Bootstrap failed: 5: Input/output error");
});

test("Opus M1: launchd never kills Household: a stop and a restart are launchctl kill SIGTERM; a bootout is waited for until launchd lets the job go", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "loaded"), "");
  // The job lingers a moment after bootout.
  const launchctl = stub(dir, "launchctl", [
    'case "$1" in',
    `  bootout) echo 2 > "${dir}/left" ;;`,
    `  print) n=$(cat "${dir}/left" 2>/dev/null || echo 9); [ "$n" -le 0 ] && { echo "Could not find service" >&2; exit 113; }; echo $((n - 1)) > "${dir}/left" ;;`,
    "esac",
  ].join("\n"));
  const supervisor = launchdSupervisor({ uid: 501, launchctl, wait: noWait });
  await supervisor.stop();
  await supervisor.restart();
  await supervisor.unload();
  await supervisor.reread();
  expect(calls(dir)).toEqual([
    "kill SIGTERM gui/501/dev.agents-household.house",
    "kill SIGTERM gui/501/dev.agents-household.house",
    "bootout gui/501/dev.agents-household.house",
    "print gui/501/dev.agents-household.house", "print gui/501/dev.agents-household.house", "print gui/501/dev.agents-household.house",
  ]);
  expect(calls(dir).some((line) => line.startsWith("kickstart"))).toBe(false);
  // GPT G: a job that stays loaded after bootout is a failure, never reported as done.
  const stays = tempDir();
  const sticky = stub(stays, "launchctl", "exit 0");
  await expect(launchdSupervisor({ uid: 501, launchctl: sticky, wait: noWait }).unload()).rejects.toThrow("launchctl bootout gui/501/dev.agents-household.house failed: it is still loaded a minute later");
  // A SIGTERM launchd refuses: said.
  const deaf = tempDir();
  await expect(launchdSupervisor({ uid: 501, launchctl: stub(deaf, "launchctl", 'echo "Could not find service" >&2; exit 113') }).stop()).rejects.toThrow("launchctl kill SIGTERM gui/501/dev.agents-household.house failed: Could not find service");
});

test("launchd: which service runs a pid as its own, from launchctl list", async () => {
  const dir = tempDir();
  const launchctl = stub(dir, "launchctl", "printf 'PID\\tStatus\\tLabel\\n4321\\t0\\tdev.agents-household.house\\n-\\t0\\tcom.other\\n99\\t0\\tlocal.household\\n'");
  const supervisor = launchdSupervisor({ uid: 501, launchctl });
  expect([await supervisor.supervisorOf(4321), await supervisor.supervisorOf(99), await supervisor.supervisorOf(7)]).toEqual([{ name: "dev.agents-household.house", scope: "user" }, { name: "local.household", scope: "user" }, undefined]);
});

test("GPT M1: systemd's enabled, running and failed apart; load, stop, restart, unload, reread as systemctl --user commands", async () => {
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
  await supervisor.stop();
  await supervisor.restart();
  await supervisor.unload();
  await supervisor.reread();
  // P3: try-restart, so a unit stopped meanwhile stays stopped.
  expect(calls(dir)).toEqual(["--user daemon-reload", "--user enable --now household.service", "--user stop household.service", "--user try-restart household.service", "--user disable household.service", "--user daemon-reload"]);
});

test("GPT M5, K, Opus R5: systemd's supervisor of a pid keeps its scope, finds the innermost service of a nested cgroup, and counts only its main process or one running house start", async () => {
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
    82: "0::/system.slice/household.service/worker\n",
  };
  const supervisor = systemdSupervisor({ user: "u", systemctl, cgroup: (pid) => cgroups[pid] });
  expect(await supervisor.supervisorOf(77)).toEqual({ name: "household.service", scope: "system" });
  expect(await supervisor.supervisorOf(78)).toEqual({ name: "household.service", scope: "user" });
  expect(await supervisor.supervisorOf(79)).toBeUndefined();
  expect(await supervisor.supervisorOf(80)).toBeUndefined();
  expect(await supervisor.supervisorOf(81)).toEqual({ name: "wrapper.service", scope: "user" });
  expect(await supervisor.supervisorOf(82)).toEqual({ name: "household.service", scope: "system" }); // runs house start
  expect(calls(dir)).toContain("--system show household.service --property=MainPID,ExecStart");
});

test("systemd: a command that fails says systemctl's words; no user manager; lingering", async () => {
  const dir = tempDir();
  const systemctl = stub(dir, "systemctl", 'echo "Failed to connect to bus: No medium found" >&2; exit 1');
  const loginctl = stub(dir, "loginctl", "echo no");
  const supervisor = systemdSupervisor({ user: "someone", systemctl, loginctl });
  await expect(supervisor.load("/x")).rejects.toThrow("systemctl --user daemon-reload failed: Failed to connect to bus: No medium found");
  expect(await supervisor.unusable()).toBe("no systemd user manager answers here (systemctl --user): run it in your own login session, not through sudo or su");
  expect(await supervisor.state()).toEqual({ loaded: false, unknown: "systemctl --user show household.service: Failed to connect to bus: No medium found" });
  expect(await supervisor.linger()).toBe(false);
});

const MARKED = "# Written by `house service install` (template 1): `house service remove` removes it.\n[Service]\n";

test("GPT A: the file is written whole (mode 644 whatever the umask), only where nothing is or over its own, checked at the very moment", () => {
  const dir = tempDir();
  const file = join(dir, ".config", "systemd", "user", "household.service");
  const umask = process.umask(0o077);
  try {
    serviceFiles.write(file, MARKED, serviceMarked);
    serviceFiles.write(file, `${MARKED}${"x".repeat(300_000)}\n`, serviceMarked);
  } finally { process.umask(umask); }
  expect(readFileSync(file, "utf8")).toBe(`${MARKED}${"x".repeat(300_000)}\n`);
  expect(statSync(file).mode & 0o777).toBe(0o644);
  expect(readdirSync(dirname(file))).toEqual(["household.service"]); // no temporary left
  // Someone else's file there now: never written over, and the temporary goes.
  writeFileSync(file, "[Service]\nExecStart=/opt/other\n");
  expect(() => serviceFiles.write(file, MARKED, serviceMarked)).toThrow(NotOwned);
  expect(readFileSync(file, "utf8")).toBe("[Service]\nExecStart=/opt/other\n");
  expect(readdirSync(dirname(file))).toEqual(["household.service"]);
  // A link there (to nothing): never written through.
  const linked = join(dir, "linked.service");
  symlinkSync(join(dir, "nowhere"), linked);
  expect(() => serviceFiles.write(linked, MARKED, serviceMarked)).toThrow(NotOwned);
  expect(existsSync(join(dir, "nowhere"))).toBe(false);
  expect([serviceFiles.read(linked), serviceFiles.present(linked)]).toEqual([undefined, true]);
});

test("GPT A: a file that appears where nothing was, between the check and the write, is never written over (the link fails)", () => {
  const dir = tempDir();
  const file = join(dir, "household.service");
  mkdirSync(dir, { recursive: true });
  // The check says nothing is there; by the write, someone's file is.
  writeFileSync(file, "theirs\n");
  expect(() => writeServiceFile(file, MARKED, serviceMarked, () => false)).toThrow(NotOwned);
  expect(readdirSync(dir)).toEqual(["household.service"]);
  expect(readFileSync(file, "utf8")).toBe("theirs\n");
});

test("removal only of its own file, read again as it goes", () => {
  const dir = tempDir();
  const file = join(dir, "household.service");
  writeFileSync(file, "[Service]\nExecStart=/opt/other\n");
  expect(serviceFiles.remove(file, serviceMarked)).toBe(false);
  expect(existsSync(file)).toBe(true);
  writeFileSync(file, MARKED);
  expect(serviceFiles.remove(file, serviceMarked)).toBe(true);
  expect([existsSync(file), serviceFiles.present(file), serviceFiles.remove(file, serviceMarked)]).toEqual([false, false, false]);
});

test("GPT B, G, M: a bootstrap that finds a job under its name already is a collision, never success; an unload whose job can't be confirmed gone fails; a failed list is unknown", async () => {
  const dir = tempDir();
  const taken = stub(dir, "launchctl", 'echo "Bootstrap failed: 37: Operation already in progress" >&2; exit 37');
  await expect(launchdSupervisor({ uid: 501, launchctl: taken, wait: noWait }).load("/x.plist")).rejects.toThrow("a job is already loaded under Household's name (dev.agents-household.house) that this didn't load: nothing was taken over");
  expect(calls(dir)).toEqual(["bootstrap gui/501 /x.plist"]);
  const unclear = tempDir();
  const silent = stub(unclear, "launchctl", 'case "$1" in print) echo "Operation timed out" >&2; exit 1 ;; list) exit 1 ;; esac');
  const supervisor = launchdSupervisor({ uid: 501, launchctl: silent, wait: noWait });
  await expect(supervisor.unload()).rejects.toThrow("launchctl bootout gui/501/dev.agents-household.house failed: then launchctl print gui/501/dev.agents-household.house: Operation timed out");
  expect(await supervisor.supervisorOf(77)).toBe("unknown");
  const sd = systemdSupervisor({ user: "u", systemctl: stub(tempDir(), "systemctl", "exit 1"), cgroup: () => "0::/user.slice/user-1000.slice/user@1000.service/app.slice/x.service\n" });
  expect(await sd.supervisorOf(77)).toBe("unknown");
});

test("GPT B1: launchd's supervision of a pid: a job of the user's at the pid or at a parent above it (a wrapper shell) whose command runs house; an app's job (a terminal) is no supervisor; another job that doesn't say can't be told; none only once the parents reach launchd; list or ps failing, or a pid not in the table, is unknown", async () => {
  const dir = tempDir();
  const launchctl = stub(dir, "launchctl", [
    'case "$1 $2" in',
    "  list*) printf 'PID\\tStatus\\tLabel\\n30\\t0\\tlocal.wrapper\\n4321\\t0\\tdev.agents-household.house\\n-\\t0\\tcom.other\\n40\\t0\\tapplication.com.apple.Terminal.1.2\\n50\\t0\\tlocal.tmux\\n60\\t0\\tlocal.silent\\n' ;;",
    "  'print gui/501/local.wrapper') printf '\\tprogram = /bin/sh\\n\\targuments = {\\n\\t\\t/bin/sh\\n\\t\\t-c\\n\\t\\t/Users/a/.household/bin/house start\\n\\t}\\n' ;;",
    "  'print gui/501/local.tmux') printf '\\targuments = {\\n\\t\\t/opt/homebrew/bin/tmux\\n\\t}\\n' ;;",
    "  *) echo 'Could not find service' >&2; exit 113 ;;",
    "esac",
  ].join("\n"));
  const ps = stub(dir, "ps", "printf '    1     0\\n   30     1\\n   77    30\\n   78     1\\n 4321     1\\n   90    91\\n   91    90\\n   40     1\\n   41    40\\n   42    41\\n   50     1\\n   51    50\\n   60     1\\n   61    60\\n'");
  const supervisor = launchdSupervisor({ uid: 501, launchctl, ps });
  expect(await supervisor.supervision(4321)).toEqual({ name: "dev.agents-household.house", scope: "user" });
  expect(await supervisor.supervision(77)).toEqual({ name: "local.wrapper", scope: "user" });
  expect(await supervisor.supervision(78)).toBe("none");
  // `house start` in a terminal window: the terminal app's job above it restarts nothing.
  expect(await supervisor.supervision(42)).toBe("none");
  expect(await supervisor.supervision(51)).toEqual({ unknown: "Household (pid 51) runs under the launchd job local.tmux, whose command doesn't say whether it starts Household again", lasting: true });
  expect(await supervisor.supervision(61)).toEqual({ unknown: "the command of the launchd job local.silent above Household (pid 61) can't be read" });
  expect(await supervisor.supervision(55)).toEqual({ unknown: "pid 55 isn't in the process table (gone meanwhile)" });
  expect(await supervisor.supervision(90)).toEqual({ unknown: "the parents of pid 90 loop" });
  expect(calls(dir)).toContain("-axo pid=,ppid=");
  const silent = launchdSupervisor({ uid: 501, launchctl: stub(tempDir(), "launchctl", "exit 1"), ps });
  expect(await silent.supervision(78)).toEqual({ unknown: "launchctl list didn't answer" });
});

test("Opus B-M3: launchd's print of a gui domain that doesn't exist (exit 112, its exact words for this uid) is no domain, still unknown for a change", async () => {
  const dir = tempDir();
  const launchctl = stub(dir, "launchctl", "echo 'Bad request.'; echo 'Could not find domain for user gui: 501'; exit 112");
  expect(await launchdSupervisor({ uid: 501, launchctl }).state()).toEqual({ loaded: false, noDomain: true, unknown: "launchctl print gui/501/dev.agents-household.house: Bad request.\nCould not find domain for user gui: 501" });
  expect(await launchdSupervisor({ uid: 5010, launchctl }).state()).toEqual({ loaded: false, unknown: "launchctl print gui/5010/dev.agents-household.house: Bad request.\nCould not find domain for user gui: 501" });
});

test("GPT B1: systemd's supervision of a pid: a unit whose main process it is, or that runs house start through a shell (`sh -c house start`); none in no service but the user manager; an unreadable cgroup, a failing show, or a unit that doesn't say is unknown", async () => {
  const dir = tempDir();
  const systemctl = stub(dir, "systemctl", [
    'case "$3" in',
    '  household.service) printf "MainPID=30\\nExecStart={ path=/bin/sh ; argv[]=/bin/sh -c house start; exit 0 ; }\\n" ;;',
    '  code-server.service) printf "MainPID=12\\nExecStart={ path=/usr/bin/code-server ; argv[]=/usr/bin/code-server ; }\\n" ;;',
    '  householder.service) printf "MainPID=40\\nExecStart={ path=/usr/bin/householder ; argv[]=/usr/bin/householder start ; }\\n" ;;',
    "  broken.service) exit 1 ;;",
    "esac",
  ].join("\n"));
  const user = "0::/user.slice/user-501.slice/user@501.service/app.slice";
  const cgroups: Record<number, string> = {
    77: `${user}/household.service\n`, 78: `${user}/code-server.service\n`, 79: "0::/user.slice/user-501.slice/session-3.scope\n",
    80: "0::/user.slice/user-501.slice/user@501.service/init.scope\n", 81: `${user}/broken.service\n`, 82: `${user}/householder.service\n`, 83: "1:name=x:/\n",
  };
  const supervisor = systemdSupervisor({ user: "a", systemctl, cgroup: (pid) => cgroups[pid] });
  expect(await supervisor.supervision(77)).toEqual({ name: "household.service", scope: "user" });
  // The bare `house start` through a shell is read by the older question too.
  expect(await supervisor.supervisorOf(77)).toEqual({ name: "household.service", scope: "user" });
  expect(await supervisor.supervision(78)).toEqual({ unknown: "Household (pid 78) runs inside code-server.service, whose command doesn't say whether it starts Household again", lasting: true });
  expect(await supervisor.supervision(79)).toBe("none");
  expect(await supervisor.supervision(80)).toBe("none");
  expect(await supervisor.supervision(81)).toEqual({ unknown: "systemctl --user show broken.service: no answer" });
  expect(await supervisor.supervision(82)).toEqual({ unknown: "Household (pid 82) runs inside householder.service, whose command doesn't say whether it starts Household again", lasting: true });
  expect(await supervisor.supervision(83)).toEqual({ unknown: "the cgroup of pid 83 says no path" });
  expect(await supervisor.supervision(99)).toEqual({ unknown: "the cgroup of pid 99 can't be read" });
});

test("commandOf: what its manager has for a file Household can't read, by the file's name (launchd: the system domain for a LaunchDaemon, the gui domain otherwise; systemd: show), read only", async () => {
  const dir = tempDir();
  const launchctl = stub(dir, "launchctl", [
    'case "$2" in',
    "  system/com.vendor.vpnd) printf 'system/com.vendor.vpnd = {\\n\\tactive count = 1\\n\\tstate = running\\n\\tprogram = /usr/local/bin/vpnd\\n\\targuments = {\\n\\t\\t/usr/local/bin/vpnd\\n\\t\\t--state=/var/lib/vpnd\\n\\t}\\n\\tpid = 747\\n}\\n' ;;",
    "  gui/501/local.mine) printf '\\targuments = {\\n\\t\\t/bin/sh\\n\\t\\t-c\\n\\t\\thouse start\\n\\t}\\n' ;;",
    "  *) echo 'Could not find service' >&2; exit 113 ;;",
    "esac",
  ].join("\n"));
  const launchd = launchdSupervisor({ uid: 501, launchctl });
  expect(await launchd.commandOf("/Library/LaunchDaemons/com.vendor.vpnd.plist")).toBe("/usr/local/bin/vpnd /usr/local/bin/vpnd --state=/var/lib/vpnd");
  expect(await launchd.commandOf("/Users/a/Library/LaunchAgents/local.mine.plist")).toBe("/bin/sh -c house start");
  expect(await launchd.commandOf("/Library/LaunchDaemons/other-label.plist")).toBeUndefined();
  expect(calls(dir)).toEqual(["print system/com.vendor.vpnd", "print gui/501/local.mine", "print system/other-label"]);
  const sd = tempDir();
  const systemctl = stub(sd, "systemctl", 'case "$3" in\n  vpnd.service) printf "LoadState=loaded\\nExecStart={ path=/usr/sbin/vpnd ; argv[]=/usr/sbin/vpnd ; }\\n" ;;\n  *) printf "LoadState=not-found\\nExecStart=\\n" ;;\nesac');
  const systemd = systemdSupervisor({ user: "a", systemctl });
  expect(await systemd.commandOf("/etc/systemd/system/vpnd.service")).toBe("{ path=/usr/sbin/vpnd ; argv[]=/usr/sbin/vpnd ; }");
  expect(await systemd.commandOf("/etc/systemd/system/gone.service")).toBeUndefined();
  expect(calls(sd)).toEqual(["--system show vpnd.service --property=LoadState,ExecStart", "--system show gone.service --property=LoadState,ExecStart"]);
});
