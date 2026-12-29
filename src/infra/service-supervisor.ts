import { chmodSync, closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { HouseholdError } from "../core/errors";
import { SERVICE_LABEL, SYSTEMD_UNIT, type ServiceManager } from "../core/login-service";
import { SERVICE_STOP_TIMEOUT_S } from "../core/stop-bounds";
import { runCommand } from "./process";
import { serviceText } from "./service-units";

/*
 * The login service's supervisor, launchd or systemd, behind one small interface (`Supervisor`), and its file
 * (`ServiceFiles`). Every command is async and bounded (`runCommand`); the daemon calls these too. The rules
 * (docs/operating.md):
 * - launchd never kills Household for us: launchd may cut a stop off after its own limit (60 s has been reported,
 *   whatever `ExitTimeOut` says) on `kickstart -k` and `bootout`. So a stop is always `launchctl kill SIGTERM` (the
 *   process's own graceful stop, as long as it takes), and a bootout only once that process is gone. A restart with
 *   the file unchanged is that SIGTERM alone (`KeepAlive` starts it again); one with a changed file, or a removal, is a
 *   helper script: SIGTERM, wait until the pid is gone (at most the stop's bound and a margin, else nothing more is
 *   done), then bootout, and bootstrap tried again a while (a bootstrap right after a bootout may fail with an I/O error).
 * - What stops the service's own process (asked from inside the daemon it runs) outlives that process: the helper is
 *   detached in a session of its own, systemd's steps are jobs of its own (`--no-block`). The caller starts them only
 *   once its answer has gone out (app/login-service.ts).
 */

/** What its manager says of the service now. */
export interface SupervisorState {
  /** launchd: loaded; systemd: enabled or running. */
  loaded: boolean;
  /** The process it runs. */
  pid?: number;
  /** systemd: enabled at login (`UnitFileState=enabled`). */
  enabled?: boolean;
  /** systemd: running or starting (`active`, `activating`, `reloading`). */
  active?: boolean;
  /** systemd: its last start failed (`ActiveState=failed`). */
  failed?: boolean;
}

/** A detached step under way: its exit code once it ends (0: done). */
export interface Running { exited: Promise<number> }

/** The service that runs a process as its own (its main process, or one that runs `house start`), and in which scope. */
export interface Supervising { name: string; scope: "user" | "system" }

export interface Supervisor {
  readonly manager: ServiceManager;
  /** Why it can't be used from here (no systemd user manager answers); none when it can. */
  unusable(): Promise<string | undefined>;
  state(): Promise<SupervisorState>;
  /** Loads the service from `file` and asks for its start (launchd: bootstrap, tried again on a refusal; systemd: daemon-reload, enable --now). */
  load(file: string): Promise<void>;
  /** Restarts it with its file as it is: its process stopped gracefully, its manager starting it again. */
  restart(): Promise<Running>;
  /** Restarts it with a changed `file`: `pid` (its process now, if any) stopped gracefully and gone first; detached. */
  reload(file: string, pid: number | undefined): Promise<Running>;
  /** No longer starts at login: its file goes (`removeFile`, once its manager no longer needs it) and it is disabled. It still runs. */
  forget(removeFile: () => void): Promise<void>;
  /** Stops it and unloads it: `pid` stopped gracefully and gone first, then unloaded; detached. */
  unload(pid: number | undefined): Promise<Running>;
  /** The service of this manager that runs `pid` as its own, when one does. */
  supervisorOf(pid: number): Promise<Supervising | undefined>;
  /** systemd: whether the user's services run while they are logged out (lingering); none where it doesn't apply or can't be told. */
  linger(): Promise<boolean | undefined>;
}

export type Run = (command: string[], options?: { timeoutMs?: number }) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
/** Starts `command` detached from this process (a session of its own), its output appended to `log`. */
export type SpawnDetached = (command: string[], log: string) => Running;

/**
 * Bun's spawn, detached: a new session, so a signal to the caller's process group (the service's) does not reach it.
 * Its log is appended to, never followed through a link.
 */
export const spawnDetached: SpawnDetached = (command, log) => {
  mkdirSync(dirname(log), { recursive: true });
  const out = openSync(log, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const child = Bun.spawn(command, { stdin: "ignore", stdout: out, stderr: out, detached: true });
    child.unref();
    return { exited: child.exited };
  } finally { closeSync(out); }
};

/** How long a stop may take before nothing more is done: the stop's whole bound at the manager, and a margin. */
export const STOP_WAIT_S = SERVICE_STOP_TIMEOUT_S + 20;
const done: Running = { exited: Promise.resolve(0) };

/**
 * The detached helper of a launchd reload or removal. Arguments: the mode (`reload` or `remove`), launchctl, the domain
 * (`gui/<uid>`), the label, the plist, the pid to stop first (empty: none runs). A second ago for the caller's answer;
 * SIGTERM and a wait for that pid (exit 2, nothing more done, when it doesn't go); bootout, a wait until launchd lets
 * the job go; then, for a reload, bootstrap tried again for a minute (exit 1 and the command to run when it can't).
 */
export const LAUNCHD_SCRIPT = [
  'mode="$1"; launchctl="$2"; domain="$3"; label="$4"; plist="$5"; pid="$6"',
  "sleep 1",
  'if [ -n "$pid" ]; then',
  '  if ! "$launchctl" kill SIGTERM "$domain/$label"; then echo "household: could not ask Household to stop: its service is left as it is" >&2; exit 3; fi',
  "  n=0",
  `  while kill -0 "$pid" 2>/dev/null && [ "$n" -lt ${STOP_WAIT_S} ]; do n=$((n + 1)); sleep 1; done`,
  '  if kill -0 "$pid" 2>/dev/null; then echo "household: Household (pid $pid) is still stopping: its service is left as it is" >&2; exit 2; fi',
  "fi",
  '"$launchctl" bootout "$domain/$label" >/dev/null 2>&1 || true',
  "n=0",
  `while "$launchctl" print "$domain/$label" >/dev/null 2>&1 && [ "$n" -lt ${STOP_WAIT_S} ]; do n=$((n + 1)); sleep 1; done`,
  '[ "$mode" = remove ] && exit 0',
  "n=0",
  'while [ "$n" -lt 30 ]; do',
  '  if "$launchctl" bootstrap "$domain" "$plist"; then exit 0; fi',
  "  n=$((n + 1)); sleep 2",
  "done",
  'echo "household: could not load $plist again: run launchctl bootstrap $domain $plist" >&2',
  "exit 1",
].join("\n");

/** launchd's words for a bootstrap of a service it has loaded already. */
const ALREADY_LOADED = /already loaded|service is already|bootstrap failed: 17|bootstrap failed: 37/i;

export interface LaunchdDeps {
  uid: number;
  /** The launchctl to run (a test's stub). */
  launchctl?: string;
  run?: Run;
  spawn?: SpawnDetached;
  /** Where a detached helper's output goes (the agent's log). */
  log: string;
  wait?: (ms: number) => Promise<void>;
}

export function launchdSupervisor({ uid, launchctl = "/bin/launchctl", run = runCommand, spawn = spawnDetached, log, wait = (ms) => Bun.sleep(ms) }: LaunchdDeps): Supervisor {
  const domain = `gui/${uid}`;
  const target = `${domain}/${SERVICE_LABEL}`;
  const failed = (what: string, result: { stderr: string; stdout: string }) => new HouseholdError(`launchctl ${what} failed: ${(result.stderr || result.stdout).trim() || "no reason given"}`);
  const helper = (mode: "reload" | "remove", file: string, pid: number | undefined) => spawn(["/bin/sh", "-c", LAUNCHD_SCRIPT, "household-service", mode, launchctl, domain, SERVICE_LABEL, file, pid === undefined ? "" : String(pid)], log);
  return {
    manager: "launchd",
    unusable: async () => undefined,
    async state() {
      const printed = await run([launchctl, "print", target], { timeoutMs: 10_000 });
      if (!printed.ok) return { loaded: false };
      const pid = Number(/^\s*pid = (\d+)\s*$/m.exec(printed.stdout)?.[1]);
      return { loaded: true, ...(pid > 0 ? { pid } : {}) };
    },
    async load(file) {
      let last = { stdout: "", stderr: "" };
      for (let attempt = 0; attempt < 5; attempt++) {
        if (attempt) await wait(2_000);
        const result = await run([launchctl, "bootstrap", domain, file], { timeoutMs: 30_000 });
        if (result.ok || ALREADY_LOADED.test(result.stderr)) return;
        last = result;
      }
      throw failed(`bootstrap ${domain} ${file}`, last);
    },
    async restart() {
      const result = await run([launchctl, "kill", "SIGTERM", target], { timeoutMs: 10_000 });
      if (!result.ok) throw failed(`kill SIGTERM ${target}`, result);
      return done;
    },
    reload: async (file, pid) => helper("reload", file, pid),
    async forget(removeFile) { removeFile(); },
    unload: async (pid) => helper("remove", "", pid),
    async supervisorOf(pid) {
      const listed = await run([launchctl, "list"], { timeoutMs: 10_000 });
      if (!listed.ok) return undefined;
      for (const line of listed.stdout.split("\n")) {
        const [first, , label] = line.trim().split(/\s+/);
        if (first === String(pid) && label) return { name: label, scope: "user" };
      }
      return undefined;
    },
    linger: async () => undefined,
  };
}

export interface SystemdDeps {
  user: string;
  systemctl?: string;
  loginctl?: string;
  run?: Run;
  /** Reads a process's cgroup file (`/proc/<pid>/cgroup`); none when it can't. */
  cgroup?: (pid: number) => string | undefined;
}

const procCgroup = (pid: number) => { try { return readFileSync(`/proc/${pid}/cgroup`, "utf8"); } catch { return undefined; } };

/** `KEY=VALUE` lines (`systemctl show`) as a map. */
const shown = (text: string) => new Map(text.split("\n").filter((line) => line.includes("=")).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).trim()] as const));

export function systemdSupervisor({ user, systemctl = "systemctl", loginctl = "loginctl", run = runCommand, cgroup = procCgroup }: SystemdDeps): Supervisor {
  const ctl = (...args: string[]) => [systemctl, "--user", ...args];
  const must = async (args: string[], timeoutMs = 30_000) => {
    const result = await run(ctl(...args), { timeoutMs });
    if (!result.ok) throw new HouseholdError(`systemctl --user ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim() || "no reason given"}`);
  };
  return {
    manager: "systemd",
    async unusable() {
      if ((await run(ctl("show-environment"), { timeoutMs: 10_000 })).ok) return undefined;
      return "no systemd user manager answers here (systemctl --user): run it in your own login session, not through sudo or su";
    },
    async state() {
      const answer = await run(ctl("show", SYSTEMD_UNIT, "--property=LoadState,ActiveState,UnitFileState,MainPID"), { timeoutMs: 10_000 });
      if (!answer.ok) return { loaded: false };
      const values = shown(answer.stdout);
      const pid = Number(values.get("MainPID"));
      const enabled = values.get("UnitFileState") === "enabled";
      const active = ["active", "activating", "reloading"].includes(values.get("ActiveState") ?? "");
      const failed = values.get("ActiveState") === "failed";
      return { loaded: enabled || active, enabled, active, failed, ...(pid > 0 ? { pid } : {}) };
    },
    async load() {
      await must(["daemon-reload"]);
      await must(["enable", "--now", SYSTEMD_UNIT]);
    },
    async restart() {
      await must(["restart", "--no-block", SYSTEMD_UNIT]);
      return done;
    },
    async reload() {
      await must(["daemon-reload"]);
      await must(["restart", "--no-block", SYSTEMD_UNIT]);
      return done;
    },
    async forget(removeFile) {
      // Its link goes first (disable, no stop), then the file, then systemd forgets it (it keeps running until stopped).
      await must(["disable", SYSTEMD_UNIT]);
      removeFile();
      await must(["daemon-reload"]);
    },
    async unload() {
      // A job of systemd's own: it outlives the process that asks, which it may stop. `KillMode=mixed` and
      // `TimeoutStopSec` give that process its whole stop.
      await must(["stop", "--no-block", SYSTEMD_UNIT]);
      return done;
    },
    async supervisorOf(pid) {
      const text = cgroup(pid);
      // The unified hierarchy's line (`0::/…/household.service`), else any controller's.
      const line = text?.split("\n").find((each) => each.startsWith("0::")) ?? text?.split("\n").find((each) => each.includes(".service"));
      const path = line?.slice(line.indexOf(":", line.indexOf(":") + 1) + 1).trim() ?? "";
      const name = path.slice(path.lastIndexOf("/") + 1);
      if (!name.endsWith(".service")) return undefined;
      // Inside a user manager (`…/user@<uid>.service/…`), or the system's.
      const scope = /\/user@\d+\.service\//.test(path) ? "user" : "system";
      const answer = await run([systemctl, `--${scope}`, "show", name, "--property=MainPID,ExecStart"], { timeoutMs: 10_000 });
      if (!answer.ok) return undefined;
      const values = shown(answer.stdout);
      // Its own process, or a unit that runs `house start` (with a wrapper between): it supervises Household. A
      // process merely inside a unit (a terminal of code-server.service) is not supervised by it.
      const own = Number(values.get("MainPID")) === pid || /house\S*\s*;\s*argv\[\]=\S*house start\b|\/house start\b/.test(values.get("ExecStart") ?? "");
      return own ? { name, scope } : undefined;
    },
    async linger() {
      const answer = await run([loginctl, "show-user", user, "--property=Linger", "--value"], { timeoutMs: 10_000 });
      const value = answer.stdout.trim();
      return answer.ok && (value === "yes" || value === "no") ? value === "yes" : undefined;
    },
  };
}

/** The service's file: read (a regular file only; `unreadable`: there, but not one), whether it is a link, written atomically (mode 644), removed. */
export interface ServiceFiles {
  /** Its text; none when nothing is there or it can't be read as a regular file (`present` tells them apart). */
  read(file: string): string | undefined;
  /** Whether anything is at `file` (a link too, broken or not). */
  present(file: string): boolean;
  linked(file: string): boolean;
  write(file: string, text: string): void;
  remove(file: string): void;
}

export const serviceFiles: ServiceFiles = {
  read: serviceText,
  present: (file) => { try { lstatSync(file); return true; } catch { return false; } },
  linked: (file) => { try { return lstatSync(file).isSymbolicLink(); } catch { return false; } },
  write(file, text) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
    const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    const bytes = Buffer.from(text, "utf8");
    const fd = openSync(temporary, "wx", 0o644);
    try {
      // A write may take fewer bytes than given: until all are there.
      for (let at = 0; at < bytes.length;) at += writeSync(fd, bytes, at, bytes.length - at);
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      rmSync(temporary, { force: true });
      throw error;
    }
    closeSync(fd);
    try {
      chmodSync(temporary, 0o644); // whatever the umask
      renameSync(temporary, file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  },
  remove: (file) => rmSync(file, { force: true }),
};
