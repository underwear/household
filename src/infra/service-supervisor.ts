import { chmodSync, closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname } from "node:path";
import { HouseholdError } from "../core/errors";
import { SERVICE_LABEL, SYSTEMD_UNIT, type ServiceManager } from "../core/login-service";
import { SERVICE_STOP_TIMEOUT_S } from "../core/stop-bounds";
import { runCommand } from "./process";
import { serviceText } from "./service-units";

/*
 * The login service's supervisor, launchd or systemd, behind one small interface (`Supervisor`), and its file
 * (`ServiceFiles`). Every command is async and bounded (`runCommand`). Only the CLI changes a service, and the CLI is
 * never the process it stops: nothing here is detached or deferred. The rules (docs/operating.md):
 * - launchd never kills Household for us: it may cut a stop off after its own limit (60 s has been reported, whatever
 *   `ExitTimeOut` says) on `kickstart -k` and `bootout`. So a stop is `launchctl kill SIGTERM` (Household's own
 *   graceful stop, as long as it takes), and a bootout comes only once the caller has seen that process gone.
 * - A bootstrap refused right after a bootout (an I/O error) is tried again a moment later.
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
  /**
   * Its manager didn't answer clearly (a query that failed or timed out, not a confirmed "no such job"): what it said.
   * Nothing destructive is done on such a state.
   */
  unknown?: string;
  /**
   * launchd: the user's gui domain doesn't exist (no one logged in at the screen: SSH, `sudo -u`), so no login agent of
   * this user runs. Said beside `unknown` (still no answer for a change), for what only asks whether one supervises.
   */
  noDomain?: true;
}

/** The service that runs a process as its own (its main process, or one that runs `house start`), and in which scope. */
export interface Supervising { name: string; scope: "user" | "system" }

export interface Supervisor {
  readonly manager: ServiceManager;
  /** Why it can't be used from here (no systemd user manager answers); none when it can. */
  unusable(): Promise<string | undefined>;
  state(): Promise<SupervisorState>;
  /** Loads the service from `file` and asks for its start (launchd: bootstrap, tried again on a refusal; systemd: daemon-reload, enable --now). */
  load(file: string): Promise<void>;
  /**
   * Asks its process to stop: launchd `kill SIGTERM` (returns at once; `KeepAlive` would start it again), systemd
   * `stop` (returns once stopped, within the unit's own `TimeoutStopSec`).
   */
  stop(): Promise<void>;
  /**
   * Restarts it with its file as its manager has it, only if it runs: launchd `kill SIGTERM` (`KeepAlive` starts it
   * again), systemd `try-restart` (a stopped unit stays stopped).
   */
  restart(): Promise<void>;
  /**
   * No longer loaded (launchd: bootout, waited for until launchd confirms the job gone) or enabled (systemd: disable).
   * Only once its process is gone. Throws unless that is confirmed.
   */
  unload(): Promise<void>;
  /** systemd: forget a unit file removed or changed (`daemon-reload`); launchd: nothing. */
  reread(): Promise<void>;
  /** The service of this manager that runs `pid` as its own, when one does; `unknown` when its manager didn't answer clearly. */
  supervisorOf(pid: number): Promise<Supervising | "unknown" | undefined>;
  /**
   * The stricter question `house stop` asks: the service of this manager that would start `pid` again if it exited,
   * itself or through a wrapper process above it; `none` only on evidence that none does (launchd: no job of the user's
   * among the process and its parents up to launchd; systemd: the process in no service but the user manager); anything
   * that can't be read is `unknown`, with why (`lasting`: asking again won't tell more).
   */
  supervision(pid: number): Promise<Supervising | "none" | { unknown: string; lasting?: true }>;
  /**
   * The command its manager has for the service of a file Household can't read (a root-only system plist), by the
   * file's name as its label or unit (launchd: `print system/<label>`, or the user's gui domain; systemd: `show`): its
   * program and arguments, as one text; none when its manager doesn't have it under that name or doesn't answer.
   */
  commandOf(file: string): Promise<string | undefined>;
  /** systemd: whether the user's services run while they are logged out (lingering); none where it doesn't apply or can't be told. */
  linger(): Promise<boolean | undefined>;
}

export type Run = (command: string[], options?: { timeoutMs?: number }) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
/** How long a stop or restart through systemd may take: the stop's whole bound at the manager, and a margin. */
const STOP_COMMAND_MS = (SERVICE_STOP_TIMEOUT_S + 30) * 1000;

/** launchd's words for a job it doesn't have (print, bootout): a confirmed absence, unlike a query that fails. */
const NOT_FOUND = /could not find service|no such process|\b113\b/i;
/** A unit's `ExecStart` (systemctl show) that runs `house start`, itself or through a wrapper (`/bin/sh -c house start`). */
const RUNS_HOUSE = /(?:^|[\s/;="'])house['"]?\s+start\b/;

/** launchd's words for a bootstrap of a service it has loaded already. */
const ALREADY_LOADED = /already loaded|service is already|bootstrap failed: 17|bootstrap failed: 37/i;

export interface LaunchdDeps {
  uid: number;
  /** The launchctl to run (a test's stub). */
  launchctl?: string;
  /** The ps to run (a test's stub): the process table, for a job's wrapper above a process. */
  ps?: string;
  run?: Run;
  wait?: (ms: number) => Promise<void>;
}

export function launchdSupervisor({ uid, launchctl = "/bin/launchctl", ps = "/bin/ps", run = runCommand, wait = (ms) => Bun.sleep(ms) }: LaunchdDeps): Supervisor {
  const domain = `gui/${uid}`;
  /** launchctl's exact words for a gui domain that doesn't exist (exit 112): nobody of this uid at the screen. */
  const noDomain = new RegExp(`^Could not find domain for user gui: ${uid}$`, "m");
  const target = `${domain}/${SERVICE_LABEL}`;
  const failed = (what: string, result: { stderr: string; stdout: string }) => new HouseholdError(`launchctl ${what} failed: ${(result.stderr || result.stdout).trim() || "no reason given"}`);
  /** What `launchctl print` says: loaded (and its pid), confirmed absent, or unclear. */
  const print = async (): Promise<SupervisorState> => {
    const printed = await run([launchctl, "print", target], { timeoutMs: 10_000 });
    if (printed.ok) {
      const pid = Number(/^\s*pid = (\d+)\s*$/m.exec(printed.stdout)?.[1]);
      return { loaded: true, ...(pid > 0 ? { pid } : {}) };
    }
    if (NOT_FOUND.test(`${printed.stderr}\n${printed.stdout}`)) return { loaded: false };
    const unknown = `launchctl print ${target}: ${(printed.stderr || printed.stdout).trim() || "no answer"}`;
    if (noDomain.test(`${printed.stderr}\n${printed.stdout}`)) return { loaded: false, unknown, noDomain: true };
    return { loaded: false, unknown };
  };
  /** The user's jobs by the pid they run (`launchctl list`); none when it fails. */
  const jobs = async (): Promise<Map<number, string> | undefined> => {
    const listed = await run([launchctl, "list"], { timeoutMs: 10_000 });
    if (!listed.ok) return undefined;
    const byPid = new Map<number, string>();
    for (const line of listed.stdout.split("\n")) {
      const [first, , label] = line.trim().split(/\s+/);
      if (first && /^\d+$/.test(first) && label) byPid.set(Number(first), label);
    }
    return byPid;
  };
  /** The program and arguments launchd has for the job at `target` (`print`), as one text; none when it can't say. */
  const commandAt = async (target: string): Promise<string | undefined> => {
    const printed = await run([launchctl, "print", target], { timeoutMs: 10_000 });
    if (!printed.ok) return undefined;
    const lines = printed.stdout.split("\n");
    const program = /^\s*program = (.+)$/m.exec(printed.stdout)?.[1]?.trim();
    const start = lines.findIndex((line) => /^\s*arguments = \{\s*$/.test(line));
    const end = start < 0 ? -1 : lines.findIndex((line, at) => at > start && /^\s*\}\s*$/.test(line));
    const args = start < 0 || end < 0 ? [] : lines.slice(start + 1, end).map((line) => line.trim());
    return program || args.length ? [program, ...args].filter(Boolean).join(" ") : undefined;
  };
  return {
    manager: "launchd",
    unusable: async () => undefined,
    state: print,
    async load(file) {
      let last = { stdout: "", stderr: "" };
      for (let attempt = 0; attempt < 5; attempt++) {
        if (attempt) await wait(2_000);
        const result = await run([launchctl, "bootstrap", domain, file], { timeoutMs: 30_000 });
        if (result.ok) return;
        // A job under its name that came meanwhile: someone else's until proven otherwise, never taken for this one.
        if (ALREADY_LOADED.test(`${result.stderr}${result.stdout}`)) throw new HouseholdError(`a job is already loaded under Household's name (${SERVICE_LABEL}) that this didn't load: nothing was taken over`);
        last = result;
      }
      throw failed(`bootstrap ${domain} ${file}`, last);
    },
    async stop() {
      const result = await run([launchctl, "kill", "SIGTERM", target], { timeoutMs: 10_000 });
      if (!result.ok) throw failed(`kill SIGTERM ${target}`, result);
    },
    async restart() { await this.stop(); },
    async unload() {
      const result = await run([launchctl, "bootout", target], { timeoutMs: 30_000 });
      // Until launchd confirms it gone (a bootout may return first), at most a minute; an unclear answer is no "gone".
      for (let waited = 0; ; waited++) {
        const now = await print();
        if (now.unknown) throw failed(`bootout ${target}`, { stdout: "", stderr: `then ${now.unknown}` });
        if (!now.loaded) return;
        if (waited >= 60) throw failed(`bootout ${target}`, result.ok ? { stdout: "", stderr: "it is still loaded a minute later" } : result);
        await wait(1_000);
      }
    },
    reread: async () => {},
    async supervisorOf(pid) {
      const byPid = await jobs();
      if (!byPid) return "unknown";
      const label = byPid.get(pid);
      return label ? { name: label, scope: "user" } : undefined;
    },
    async supervision(pid) {
      const byPid = await jobs();
      if (!byPid) return { unknown: "launchctl list didn't answer" };
      const table = await run([ps, "-axo", "pid=,ppid="], { timeoutMs: 10_000 });
      if (!table.ok) return { unknown: `ps didn't answer: ${(table.stderr || table.stdout).trim() || "no reason given"}` };
      const parent = new Map<number, number>();
      for (const line of table.stdout.split("\n")) {
        const [child, up] = line.trim().split(/\s+/).map(Number);
        if (child && up !== undefined && Number.isInteger(up)) parent.set(child, up);
      }
      // The process, then each parent up to launchd (pid 1): a job of the user's among them whose command runs `house`
      // starts it again (a wrapper shell's pid is what launchctl lists for `sh -c "house start"`). An app Launch Services
      // opened (`application.*`: a terminal, an editor) restarts nothing; any other job whose command doesn't say can't be
      // told.
      const seen = new Set<number>();
      for (let at = pid; at > 1; at = parent.get(at)!) {
        if (seen.has(at)) return { unknown: `the parents of pid ${pid} loop` };
        seen.add(at);
        const label = byPid.get(at);
        if (label === SERVICE_LABEL) return { name: label, scope: "user" };
        if (label && !label.startsWith("application.")) {
          const command = (await commandAt(`${domain}/${label}`)) ?? (await commandAt(`user/${uid}/${label}`));
          if (command === undefined) return { unknown: `the command of the launchd job ${label} above Household (pid ${pid}) can't be read` };
          if (/house/i.test(command)) return { name: label, scope: "user" };
          return { unknown: `Household (pid ${pid}) runs under the launchd job ${label}, whose command doesn't say whether it starts Household again`, lasting: true };
        }
        if (!parent.has(at)) return { unknown: `pid ${at} isn't in the process table (gone meanwhile)` };
      }
      return "none";
    },
    async commandOf(file) {
      if (!file.endsWith(".plist")) return undefined;
      const scope = file.startsWith("/Library/LaunchDaemons/") || file.startsWith("/System/") ? "system" : domain;
      return commandAt(`${scope}/${basename(file, ".plist")}`);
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
      if (!answer.ok) return { loaded: false, unknown: `systemctl --user show ${SYSTEMD_UNIT}: ${(answer.stderr || answer.stdout).trim() || "no answer"}` };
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
    async stop() { await must(["stop", SYSTEMD_UNIT], STOP_COMMAND_MS); },
    async restart() { await must(["try-restart", SYSTEMD_UNIT], STOP_COMMAND_MS); },
    async unload() { await must(["disable", SYSTEMD_UNIT]); },
    async reread() { await must(["daemon-reload"]); },
    async supervisorOf(pid) {
      const text = cgroup(pid);
      // The unified hierarchy's line (`0::/…/household.service`), else any controller's.
      const line = text?.split("\n").find((each) => each.startsWith("0::")) ?? text?.split("\n").find((each) => each.includes(".service"));
      const path = line?.slice(line.indexOf(":", line.indexOf(":") + 1) + 1).trim() ?? "";
      // The innermost service the process is in (`…/household.service/worker` is household.service's), never a user
      // manager's own `user@<uid>.service` unless nothing inside it is one.
      const name = path.split("/").filter((part) => part.endsWith(".service")).at(-1);
      if (!name) return undefined;
      // Inside a user manager (`…/user@<uid>.service/…`), or the system's.
      const scope = /\/user@\d+\.service\/./.test(path) && name !== path.split("/").find((part) => /^user@\d+\.service$/.test(part)) ? "user" : "system";
      const answer = await run([systemctl, `--${scope}`, "show", name, "--property=MainPID,ExecStart"], { timeoutMs: 10_000 });
      if (!answer.ok) return "unknown";
      const values = shown(answer.stdout);
      // Its own process, or a unit that runs `house start` (with a wrapper between): it supervises Household. A
      // process merely inside a unit (a terminal of code-server.service) is not supervised by it.
      const own = Number(values.get("MainPID")) === pid || RUNS_HOUSE.test(values.get("ExecStart") ?? "");
      return own ? { name, scope } : undefined;
    },
    async supervision(pid) {
      const text = cgroup(pid);
      if (text === undefined) return { unknown: `the cgroup of pid ${pid} can't be read` };
      const line = text.split("\n").find((each) => each.startsWith("0::")) ?? text.split("\n").find((each) => each.includes(".service"));
      if (!line) return { unknown: `the cgroup of pid ${pid} says no path` };
      const parts = line.slice(line.indexOf(":", line.indexOf(":") + 1) + 1).trim().split("/");
      const userManager = parts.find((part) => /^user@\d+\.service$/.test(part));
      // In no service but the user manager itself (a login session's scope, an app's scope): nothing restarts it.
      const name = parts.filter((part) => part.endsWith(".service") && part !== userManager).at(-1);
      if (!name) return "none";
      const scope = userManager ? "user" : "system";
      const answer = await run([systemctl, `--${scope}`, "show", name, "--property=MainPID,ExecStart"], { timeoutMs: 10_000 });
      if (!answer.ok) return { unknown: `systemctl --${scope} show ${name}: ${(answer.stderr || answer.stdout).trim() || "no answer"}` };
      const values = shown(answer.stdout);
      if (Number(values.get("MainPID")) === pid || RUNS_HOUSE.test(values.get("ExecStart") ?? "")) return { name, scope };
      // Inside a service that doesn't run `house start` as far as can be read (a script, a terminal of code-server):
      // whether it would start Household again can't be told.
      return { unknown: `Household (pid ${pid}) runs inside ${name}, whose command doesn't say whether it starts Household again`, lasting: true };
    },
    async commandOf(file) {
      if (!file.endsWith(".service")) return undefined;
      const scope = file.startsWith("/etc/") || file.startsWith("/lib/") || file.startsWith("/usr/") ? "system" : "user";
      const answer = await run([systemctl, `--${scope}`, "show", basename(file), "--property=LoadState,ExecStart"], { timeoutMs: 10_000 });
      if (!answer.ok) return undefined;
      const values = shown(answer.stdout);
      return values.get("LoadState") === "loaded" && values.get("ExecStart") ? values.get("ExecStart") : undefined;
    },
    async linger() {
      const answer = await run([loginctl, "show-user", user, "--property=Linger", "--value"], { timeoutMs: 10_000 });
      const value = answer.stdout.trim();
      return answer.ok && (value === "yes" || value === "no") ? value === "yes" : undefined;
    },
  };
}

/** A file written beside its target, not yet in place: put in place (`commit`, as `ServiceFiles.write` checks), or thrown away. */
export interface Staged {
  commit(owned: (text: string) => boolean): void;
  discard(): void;
}

/** The service's file. Household writes and removes only its own (`owned`), checked again at the very moment it does. */
export interface ServiceFiles {
  /** Its text; none when nothing is there or it can't be read as a regular file (`present` tells them apart). */
  read(file: string): string | undefined;
  /** Whether anything is at `file` (a link too, broken or not). */
  present(file: string): boolean;
  /** Writes `text` beside `file` (every byte, synced, mode 644), to be put in place later: what fails to be written fails here. */
  stage(file: string, text: string): Staged;
  /** `stage` and `commit` at once. Throws `NotOwned`, leaving what is there as it was, when it isn't its own. */
  write(file: string, text: string, owned: (text: string) => boolean): void;
  /** Removes `file`, only if what is there right before is `owned`; false when it wasn't (left as it is). */
  remove(file: string, owned: (text: string) => boolean): boolean;
}

/** Someone else's file came to the service's place meanwhile: nothing was written. */
export class NotOwned extends HouseholdError {
  constructor(file: string) { super(`${file} changed meanwhile, to a file Household didn't write: it is left as it is, and nothing was written`); }
}

/** Whether anything is at `file` (a link too, broken or not). */
const present = (file: string) => { try { lstatSync(file); return true; } catch { return false; } };

/**
 * `ServiceFiles.stage`: an exclusive temporary file beside `file`, every byte, synced, mode 644. Its commit: where
 * nothing is (`there` says), a hard link that fails if anything came meanwhile; else a rename, only if what is there right
 * before is `owned`. The temporary goes either way. (The check and the rename are two steps: a file put there between
 * them is a known narrow race, contributing/architecture.md.)
 */
export function stageServiceFile(file: string, text: string, there: (file: string) => boolean = present): Staged {
  mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  const bytes = Buffer.from(text, "utf8");
  const fd = openSync(temporary, "wx", 0o644);
  try {
    // A write may take fewer bytes than given: until all are there.
    for (let at = 0; at < bytes.length;) at += writeSync(fd, bytes, at, bytes.length - at);
    fsyncSync(fd);
    closeSync(fd);
    chmodSync(temporary, 0o644); // whatever the umask
  } catch (error) {
    try { closeSync(fd); } catch { /* closed already */ }
    rmSync(temporary, { force: true });
    throw error;
  }
  return {
    commit(owned) {
      try {
        if (!there(file)) {
          try { linkSync(temporary, file); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new NotOwned(file); throw error; }
          return;
        }
        const current = serviceText(file);
        if (current === undefined || !owned(current)) throw new NotOwned(file);
        renameSync(temporary, file);
      } finally { rmSync(temporary, { force: true }); }
    },
    discard: () => rmSync(temporary, { force: true }),
  };
}

/** `stageServiceFile` and its commit at once. */
export function writeServiceFile(file: string, text: string, owned: (text: string) => boolean, there: (file: string) => boolean = present): void {
  stageServiceFile(file, text, there).commit(owned);
}

export const serviceFiles: ServiceFiles = {
  read: serviceText,
  present,
  stage: (file, text) => stageServiceFile(file, text),
  write: (file, text, owned) => writeServiceFile(file, text, owned),
  remove(file, owned) {
    const current = serviceText(file);
    if (current === undefined || !owned(current)) return false;
    rmSync(file, { force: true });
    return true;
  },
};
