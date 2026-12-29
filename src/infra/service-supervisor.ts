import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { HouseholdError } from "../core/errors";
import { SERVICE_LABEL, SYSTEMD_UNIT, type ServiceManager } from "../core/login-service";
import { SERVICE_STOP_TIMEOUT_S } from "../core/stop-bounds";
import { runCommand } from "./process";
import { serviceText } from "./service-units";

/*
 * The login service's supervisor, launchd or systemd, behind one small interface (`Supervisor`), and its file
 * (`ServiceFiles`). Every command is async and bounded (`runCommand`); the daemon calls these too. What the commands
 * are, and in which order, follows docs/operating.md's rules: launchd restarts through bootout and then bootstrap (never
 * `kickstart -k`, which kills Household once launchd's own limit passes), a bootstrap refused right after a bootout
 * (an I/O error) is tried again a moment later, and a step that stops the service's own process (a restart or a removal
 * asked from inside the daemon it runs) is handed to a detached helper or to systemd's own job queue, so it outlives
 * the process that asked.
 */

/** What its manager says of the service now: loaded (launchd), or enabled or running (systemd); the process it runs. */
export interface SupervisorState { loaded: boolean; pid?: number }

export interface Supervisor {
  readonly manager: ServiceManager;
  /** Why it can't be used from here (no systemd user manager answers); none when it can. */
  unusable(): Promise<string | undefined>;
  state(): Promise<SupervisorState>;
  /** Loads the service from `file` and starts it (launchd: bootstrap, tried again on a refusal; systemd: daemon-reload, enable --now). */
  load(file: string): Promise<void>;
  /**
   * Stops the service, waiting for its stop, then unloads it: `removeFile` is called once its manager no longer needs the
   * file (launchd: after bootout; systemd: after disable --now, before a daemon-reload).
   */
  remove(removeFile: () => void): Promise<void>;
  /**
   * The same, asked by the service's own process: the file goes now (`removeFile`) and the service no longer starts at
   * login; the step that stops it is handed to `later` (past the caller's answer), and runs outside the caller (a
   * detached helper, systemd's job queue).
   */
  removeDetached(removeFile: () => void, later: (work: () => Promise<void>) => void): Promise<void>;
  /** Restarts the service with what `file` says now, by steps that outlive the caller (a detached helper, systemd's job queue). */
  restartDetached(file: string): Promise<void>;
  /** The name of the service of this manager that runs `pid`, when one does (its label, its unit). */
  serviceOf(pid: number): Promise<string | undefined>;
  /** systemd: whether the user's services run while they are logged out (lingering); none where it doesn't apply or can't be told. */
  linger(): Promise<boolean | undefined>;
}

export type Run = (command: string[], options?: { timeoutMs?: number }) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
/** Starts `command` detached from this process (its own session), its output appended to `log`. */
export type SpawnDetached = (command: string[], log: string) => void;

/** Bun's spawn, detached: a new session, so a signal to the caller's process group (launchd's bootout) does not reach it. */
export const spawnDetached: SpawnDetached = (command, log) => {
  mkdirSync(dirname(log), { recursive: true });
  const out = openSync(log, "a", 0o600);
  try {
    Bun.spawn(command, { stdin: "ignore", stdout: out, stderr: out, detached: true }).unref();
  } finally { closeSync(out); }
};

/** How long a bootout or a `disable --now` may take: the stop's whole bound at the manager, and a margin. */
const STOP_COMMAND_MS = (SERVICE_STOP_TIMEOUT_S + 30) * 1000;

/**
 * The detached helper of a launchd restart: bootout, wait until launchd has let the job go (its stop may take up to
 * `ExitTimeOut`), then bootstrap, tried again a while (a bootstrap right after a bootout may fail with an I/O error).
 * Arguments: launchctl, the domain (`gui/<uid>`), the label, the plist.
 */
export const LAUNCHD_RESTART_SCRIPT = [
  'launchctl="$1"; domain="$2"; label="$3"; plist="$4"',
  "sleep 1",
  '"$launchctl" bootout "$domain/$label" >/dev/null 2>&1 || true',
  "n=0",
  `while "$launchctl" print "$domain/$label" >/dev/null 2>&1 && [ "$n" -lt ${SERVICE_STOP_TIMEOUT_S + 20} ]; do n=$((n + 1)); sleep 1; done`,
  "n=0",
  'while [ "$n" -lt 30 ]; do',
  '  if "$launchctl" bootstrap "$domain" "$plist"; then exit 0; fi',
  "  n=$((n + 1)); sleep 2",
  "done",
  'echo "household: could not load $plist again: run launchctl bootstrap $domain $plist" >&2',
  "exit 1",
].join("\n");

/** The detached helper of a launchd removal asked by the service's own process: a moment for its answer, then bootout. */
export const LAUNCHD_STOP_SCRIPT = ['launchctl="$1"; target="$2"', "sleep 1", 'exec "$launchctl" bootout "$target"'].join("\n");

/** launchd's words for a service it does not have loaded (bootout, print). */
const NOT_LOADED = /could not find service|no such process|not loaded|113:/i;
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
    async remove(removeFile) {
      const result = await run([launchctl, "bootout", target], { timeoutMs: STOP_COMMAND_MS });
      if (!result.ok && !NOT_LOADED.test(`${result.stderr}${result.stdout}`) && (await this.state()).loaded) throw failed(`bootout ${target}`, result);
      removeFile();
    },
    async removeDetached(removeFile, later) {
      removeFile();
      later(async () => spawn(["/bin/sh", "-c", LAUNCHD_STOP_SCRIPT, "household-service-stop", launchctl, target], log));
    },
    async restartDetached(file) {
      spawn(["/bin/sh", "-c", LAUNCHD_RESTART_SCRIPT, "household-service-restart", launchctl, domain, SERVICE_LABEL, file], log);
    },
    async serviceOf(pid) {
      const listed = await run([launchctl, "list"], { timeoutMs: 10_000 });
      if (!listed.ok) return undefined;
      for (const line of listed.stdout.split("\n")) {
        const [first, , label] = line.trim().split(/\s+/);
        if (first === String(pid) && label) return label;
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
      const shown = await run(ctl("show", SYSTEMD_UNIT, "--property=LoadState,ActiveState,UnitFileState,MainPID"), { timeoutMs: 10_000 });
      if (!shown.ok) return { loaded: false };
      const values = new Map(shown.stdout.split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).trim()] as const));
      const pid = Number(values.get("MainPID"));
      const loaded = values.get("UnitFileState") === "enabled" || ["active", "activating", "reloading", "deactivating"].includes(values.get("ActiveState") ?? "");
      return { loaded, ...(pid > 0 ? { pid } : {}) };
    },
    async load() {
      await must(["daemon-reload"]);
      await must(["enable", "--now", SYSTEMD_UNIT]);
    },
    async remove(removeFile) {
      await must(["disable", "--now", SYSTEMD_UNIT], STOP_COMMAND_MS);
      removeFile();
      await must(["daemon-reload"]);
    },
    async removeDetached(removeFile, later) {
      // Its link goes first (disable without --now), then the file, then the stop as a job of systemd's own: it outlives
      // the service's process, which it stops.
      await must(["disable", SYSTEMD_UNIT]);
      removeFile();
      await must(["daemon-reload"]);
      later(() => must(["stop", "--no-block", SYSTEMD_UNIT]));
    },
    async restartDetached() {
      await must(["daemon-reload"]);
      await must(["restart", "--no-block", SYSTEMD_UNIT]);
    },
    async serviceOf(pid) {
      const text = cgroup(pid);
      // The unified hierarchy's line (`0::/…/household.service`), else any controller's: its last part, when a service.
      const line = text?.split("\n").find((each) => each.startsWith("0::")) ?? text?.split("\n").find((each) => each.includes(".service"));
      const last = line?.slice(line.lastIndexOf("/") + 1).trim();
      return last?.endsWith(".service") ? last : undefined;
    },
    async linger() {
      const shown = await run([loginctl, "show-user", user, "--property=Linger", "--value"], { timeoutMs: 10_000 });
      const value = shown.stdout.trim();
      return shown.ok && (value === "yes" || value === "no") ? value === "yes" : undefined;
    },
  };
}

/** The service's file: read (a regular file only), whether it is a link, written atomically (mode 644), removed. */
export interface ServiceFiles {
  read(file: string): string | undefined;
  linked(file: string): boolean;
  write(file: string, text: string): void;
  remove(file: string): void;
}

export const serviceFiles: ServiceFiles = {
  read: serviceText,
  linked: (file) => { try { return lstatSync(file).isSymbolicLink(); } catch { return false; } },
  write(file, text) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
    const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    const fd = openSync(temporary, "wx", 0o644);
    try {
      writeSync(fd, text);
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
