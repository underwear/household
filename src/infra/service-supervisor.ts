import { chmodSync, closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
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
  /** Restarts it with its file as its manager has it: launchd `kill SIGTERM` (`KeepAlive` starts it again), systemd `restart`. */
  restart(): Promise<void>;
  /** No longer loaded (launchd: bootout, waited for until launchd lets it go) or enabled (systemd: disable). Only once its process is gone. */
  unload(): Promise<void>;
  /** systemd: forget a unit file removed or changed (`daemon-reload`); launchd: nothing. */
  reread(): Promise<void>;
  /** The service of this manager that runs `pid` as its own, when one does. */
  supervisorOf(pid: number): Promise<Supervising | undefined>;
  /** systemd: whether the user's services run while they are logged out (lingering); none where it doesn't apply or can't be told. */
  linger(): Promise<boolean | undefined>;
}

export type Run = (command: string[], options?: { timeoutMs?: number }) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
/** How long a stop or restart through systemd may take: the stop's whole bound at the manager, and a margin. */
const STOP_COMMAND_MS = (SERVICE_STOP_TIMEOUT_S + 30) * 1000;

/** launchd's words for a bootstrap of a service it has loaded already. */
const ALREADY_LOADED = /already loaded|service is already|bootstrap failed: 17|bootstrap failed: 37/i;

export interface LaunchdDeps {
  uid: number;
  /** The launchctl to run (a test's stub). */
  launchctl?: string;
  run?: Run;
  wait?: (ms: number) => Promise<void>;
}

export function launchdSupervisor({ uid, launchctl = "/bin/launchctl", run = runCommand, wait = (ms) => Bun.sleep(ms) }: LaunchdDeps): Supervisor {
  const domain = `gui/${uid}`;
  const target = `${domain}/${SERVICE_LABEL}`;
  const failed = (what: string, result: { stderr: string; stdout: string }) => new HouseholdError(`launchctl ${what} failed: ${(result.stderr || result.stdout).trim() || "no reason given"}`);
  const loaded = async () => (await run([launchctl, "print", target], { timeoutMs: 10_000 })).ok;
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
    async stop() {
      const result = await run([launchctl, "kill", "SIGTERM", target], { timeoutMs: 10_000 });
      if (!result.ok) throw failed(`kill SIGTERM ${target}`, result);
    },
    async restart() { await this.stop(); },
    async unload() {
      const result = await run([launchctl, "bootout", target], { timeoutMs: 30_000 });
      // Until launchd lets it go (a bootout may return first), at most a minute.
      for (let waited = 0; await loaded(); waited++) {
        if (waited >= 60) throw failed(`bootout ${target}`, result.ok ? { stdout: "", stderr: "it is still loaded a minute later" } : result);
        await wait(1_000);
      }
    },
    reread: async () => {},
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
    async stop() { await must(["stop", SYSTEMD_UNIT], STOP_COMMAND_MS); },
    async restart() { await must(["restart", SYSTEMD_UNIT], STOP_COMMAND_MS); },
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

/** The service's file. Household writes and removes only its own (`owned`), checked again at the very moment it does. */
export interface ServiceFiles {
  /** Its text; none when nothing is there or it can't be read as a regular file (`present` tells them apart). */
  read(file: string): string | undefined;
  /** Whether anything is at `file` (a link too, broken or not). */
  present(file: string): boolean;
  /**
   * Writes `text` to `file` (mode 644, every byte, synced): when nothing is there, by a link that fails if something
   * came meanwhile (never over it); else by a rename, only if what is there right before is `owned`. Throws otherwise,
   * leaving what is there as it was.
   */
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
 * `ServiceFiles.write`: an exclusive temporary file beside it, every byte, synced, mode 644; then, where nothing is
 * (`there` says), a hard link that fails if anything came meanwhile; else a rename, only if what is there right before
 * is `owned`. The temporary goes either way.
 */
export function writeServiceFile(file: string, text: string, owned: (text: string) => boolean, there: (file: string) => boolean = present): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  const bytes = Buffer.from(text, "utf8");
  const fd = openSync(temporary, "wx", 0o644);
  let open = true;
  try {
    // A write may take fewer bytes than given: until all are there.
    for (let at = 0; at < bytes.length;) at += writeSync(fd, bytes, at, bytes.length - at);
    fsyncSync(fd);
    closeSync(fd);
    open = false;
    chmodSync(temporary, 0o644); // whatever the umask
    if (!there(file)) {
      try { linkSync(temporary, file); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new NotOwned(file); throw error; }
      return;
    }
    const current = serviceText(file);
    if (current === undefined || !owned(current)) throw new NotOwned(file);
    renameSync(temporary, file);
  } finally {
    if (open) closeSync(fd);
    rmSync(temporary, { force: true });
  }
}

export const serviceFiles: ServiceFiles = {
  read: serviceText,
  present,
  write: (file, text, owned) => writeServiceFile(file, text, owned),
  remove(file, owned) {
    const current = serviceText(file);
    if (current === undefined || !owned(current)) return false;
    rmSync(file, { force: true });
    return true;
  },
};
