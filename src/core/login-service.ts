import { SERVICE_STOP_TIMEOUT_S, STOP_BOUND_MS, STOP_LEASE_WAIT_MS } from "./stop-bounds";

/*
 * Household's login service, as one definition: the launchd agent (macOS) and the systemd user unit (Linux) that run
 * `house start` (`house service install` writes them), what a service of `house start` must set (`house doctor` checks
 * every one it finds against the same list), and how such a file reads. Pure: the files and the supervisors are
 * infra's (infra/service-units.ts, infra/service-supervisor.ts), the decisions app's (app/login-service.ts).
 *
 * The rules behind each setting (docs/operating.md, contributing/architecture.md "Login service"):
 * - launchd starts it through `/bin/sh`: macOS ties a background service to the exact program it starts, and
 *   `/bin/sh` stays the same across updates, so the service restarts on the first try after one;
 * - it starts again whenever it exits, a clean exit too (`KeepAlive`, `Restart=always`);
 * - it gets the stop's whole bound and a margin before it is killed (`ExitTimeOut`, `TimeoutStopSec`: core/stop-bounds.ts),
 *   and systemd sends the stop to Household alone (`KillMode=mixed`), never to the renewal it waits for;
 * - it runs `<install home>/bin/house`, install.sh's link to the current release, so an update changes nothing in it.
 */

/** The launchd label, and the name of its plist. */
export const SERVICE_LABEL = "dev.agents-household.house";
/** The systemd user unit's name. */
export const SYSTEMD_UNIT = "household.service";
/**
 * The version of the files written here: raised whenever what is written changes, so a file an older Household wrote
 * reads as outdated, and `house service install` (or the restart after `house update`) rewrites it.
 */
export const SERVICE_TEMPLATE = 1;
/** What marks a file as written by `house service install` (in a comment), with its template's version. */
const MARK = "Written by `house service install`";
const MARK_LINE = (template: number) => `${MARK} (template ${template}): \`house service remove\` removes it.`;
const MARK_PATTERN = /Written by `house service install` \(template (\d+)\)/;

export type ServiceManager = "launchd" | "systemd";

/** The PATH the launchd agent gives Household: Homebrew's (Apple silicon, then Intel) and the system's. */
export const LAUNCHD_PATH = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"] as const;
/** The PATH a systemd user service gets from its manager when its unit sets none (systemd's default). */
export const SYSTEMD_PATH = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"] as const;
/** What Household runs from its service's PATH (the bots' VMs, their certificates): said when the PATH lacks one. */
export const SERVICE_TOOLS = ["python3", "openssl"] as const;

/** Where a login service runs on `platform`: launchd on macOS, systemd on Linux; none elsewhere. */
export const serviceManagerOf = (platform: string): ServiceManager | undefined => (platform === "darwin" ? "launchd" : platform === "linux" ? "systemd" : undefined);

/** Where `house service install` writes its file for the user whose home is `home`. */
export const serviceFile = (manager: ServiceManager, home: string): string =>
  manager === "launchd" ? `${home}/Library/LaunchAgents/${SERVICE_LABEL}.plist` : `${home}/.config/systemd/user/${SYSTEMD_UNIT}`;

/** Where the launchd agent writes Household's output (systemd's goes to the journal). */
export const launchdLog = (home: string): string => `${home}/Library/Logs/household.log`;

/** The PATH the service's Household runs with, folder by folder. */
export const servicePath = (manager: ServiceManager): readonly string[] => (manager === "launchd" ? LAUNCHD_PATH : SYSTEMD_PATH);

/** What the service's file is made from. */
export interface ServiceInputs {
  manager: ServiceManager;
  home: string;
  /** The installed `house`: install.sh's `<install home>/bin/house`, a link to the current release. */
  house: string;
  /** The config and state folders, only when they are not the default ones (`HOUSEHOLD_CONFIG_DIR`, `HOUSEHOLD_STATE_DIR`). */
  configDir?: string;
  stateDir?: string;
}

/** A service's file, as `house service install` writes it. */
export interface ServiceUnit { manager: ServiceManager; file: string; text: string }

const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
/** A word for `/bin/sh -c`, inside double quotes. */
const shQuoted = (value: string) => `"${value.replace(/["\\$`]/g, "\\$&")}"`;
/** A word of a systemd command line or assignment: `%` and `$` doubled, quoted only when it must be. */
const systemdWord = (value: string) => {
  const escaped = value.replaceAll("%", "%%").replaceAll("$", "$$$$");
  return /[\s"'\\]/.test(escaped) ? `"${escaped.replace(/["\\]/g, "\\$&")}"` : escaped;
};

/** The variables the service sets for Household: the PATH (launchd) and the folders only when not the default. */
const variables = ({ manager, configDir, stateDir }: ServiceInputs): [string, string][] => [
  ...(manager === "launchd" ? [["PATH", LAUNCHD_PATH.join(":")] as [string, string]] : []),
  ...(configDir === undefined ? [] : [["HOUSEHOLD_CONFIG_DIR", configDir] as [string, string]]),
  ...(stateDir === undefined ? [] : [["HOUSEHOLD_STATE_DIR", stateDir] as [string, string]]),
];

/** The file `house service install` writes for `inputs`: the same inputs, the same text, byte for byte. */
export function serviceUnit(inputs: ServiceInputs): ServiceUnit {
  const { manager, home, house } = inputs;
  const file = serviceFile(manager, home);
  if (manager === "launchd") {
    const log = xml(launchdLog(home));
    const text = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- ${MARK_LINE(SERVICE_TEMPLATE)} -->
<plist version="1.0">
<dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>${xml(`exec ${shQuoted(house)} start`)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${variables(inputs).map(([name, value]) => `    <key>${name}</key><string>${xml(value)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ExitTimeOut</key><integer>${SERVICE_STOP_TIMEOUT_S}</integer>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict>
</plist>
`;
    return { manager, file, text };
  }
  // `%h` is the user's home: the file reads the same for whoever's home it is in, as the documented example did.
  const program = house.startsWith(`${home}/`) ? `%h/${systemdWord(house.slice(home.length + 1))}` : systemdWord(house);
  const text = `# ${MARK_LINE(SERVICE_TEMPLATE)}
[Unit]
Description=Household

[Service]
ExecStart=${program} start
${variables(inputs).map(([name, value]) => `Environment=${systemdWord(`${name}=${value}`)}\n`).join("")}Restart=always
RestartSec=5
TimeoutStopSec=${SERVICE_STOP_TIMEOUT_S}
KillMode=mixed

[Install]
WantedBy=default.target
`;
  return { manager, file, text };
}

/** A service file of `house start`, as it reads: what Household's rules ask of it. */
export interface ServiceSettings {
  manager: ServiceManager;
  /**
   * Seconds it asks its manager to give a stop before it kills (launchd may give less: `SERVICE_STOP_TIMEOUT_S`);
   * systemd's default when its file sets none (`set` false); none for a launchd job that sets none (launchd's own
   * default, "system-defined", a few seconds).
   */
  timeoutS?: number;
  set: boolean;
  /** systemd: the stop signal goes to every process of the service at once, not only Household (`KillMode=control-group`, its default). */
  signalsAll?: boolean;
  /** It starts Household again whenever it exits, a clean exit too (`KeepAlive` true, `Restart=always`). */
  restartsAlways: boolean;
  /** launchd: it starts `house` itself, not through `/bin/sh` (macOS refuses its first start after each update). */
  direct?: boolean;
  /** The state folder it gives Household (`HOUSEHOLD_STATE_DIR`), as written; none: the default one. */
  stateDir?: string;
  /** The template version of `house service install` that wrote it; none: written some other way (by hand). */
  template?: number;
}

/** systemd's `DefaultTimeoutStopSec`. */
const SYSTEMD_DEFAULT_S = 90;

/** A systemd time span (`180`, `3min`, `2min 30s`, `infinity`) in seconds; undefined when it is none. */
export function systemdSeconds(value: string): number | undefined {
  const text = value.trim();
  if (text === "infinity") return Number.POSITIVE_INFINITY;
  const units: Record<string, number> = { "": 1, s: 1, sec: 1, second: 1, seconds: 1, m: 60, min: 60, minute: 60, minutes: 60, h: 3600, hr: 3600, hour: 3600, hours: 3600, ms: 0.001, msec: 0.001 };
  let total = 0;
  const parts = text.split(/\s+/);
  for (const part of parts) {
    const match = /^(\d+(?:\.\d+)?)([a-z]*)$/.exec(part);
    if (!match || units[match[2]!] === undefined) return undefined;
    total += Number(match[1]) * units[match[2]!]!;
  }
  return parts.length && text ? total : undefined;
}

const unxml = (value: string) => value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

/**
 * `text`, a service file of `manager`, as it reads; none when it does not run `house start` (someone else's). `home`
 * stands for systemd's `%h`.
 */
export function readServiceText(manager: ServiceManager, text: string, home: string): ServiceSettings | undefined {
  const marked = MARK_PATTERN.exec(text)?.[1];
  const template = marked === undefined ? undefined : Number(marked);
  if (manager === "launchd") {
    // Ours: it runs `house … start`, by itself or through `/bin/sh -c 'exec "…/house" start'`.
    const direct = /<string>[^<]*\/house<\/string>\s*<string>start<\/string>/.test(text);
    if (!direct && !/\/house"?\s+start\b/.test(text)) return undefined;
    const timeout = /<key>ExitTimeOut<\/key>\s*<integer>(\d+)<\/integer>/.exec(text);
    const stateDir = /<key>HOUSEHOLD_STATE_DIR<\/key>\s*<string>([^<]*)<\/string>/.exec(text)?.[1];
    return {
      manager, ...(timeout ? { timeoutS: Number(timeout[1]) } : {}), set: !!timeout,
      restartsAlways: /<key>KeepAlive<\/key>\s*<true\s*\/>/.test(text), direct,
      ...(stateDir ? { stateDir: unxml(stateDir) } : {}), ...(template === undefined ? {} : { template }),
    };
  }
  const settings = new Map<string, string>();
  let stateDir: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) settings.set(match[1]!, match[2]!); // the last one counts, as for systemd
    // Environment= lines add up; the last assignment of a variable counts. `%h` is the user's home.
    if (match?.[1] === "Environment") {
      for (const each of match[2]!.matchAll(/(?:^|\s)(?:"HOUSEHOLD_STATE_DIR=((?:[^"\\]|\\.)*)"|HOUSEHOLD_STATE_DIR=(\S*))/g)) {
        stateDir = (each[1] === undefined ? each[2]! : each[1].replace(/\\(.)/g, "$1")).replaceAll("%h", home).replaceAll("%%", "%").replaceAll("$$", "$");
      }
    }
  }
  if (!/\bhouse"?\s+start\b/.test(settings.get("ExecStart") ?? "")) return undefined;
  const given = settings.get("TimeoutStopSec") ?? settings.get("TimeoutSec");
  const timeoutS = given === undefined ? undefined : systemdSeconds(given);
  return {
    manager, timeoutS: timeoutS ?? SYSTEMD_DEFAULT_S, set: timeoutS !== undefined,
    signalsAll: (settings.get("KillMode") ?? "control-group") === "control-group",
    restartsAlways: settings.get("Restart") === "always",
    ...(stateDir ? { stateDir } : {}), ...(template === undefined ? {} : { template }),
  };
}

/**
 * What a service of `house start` lacks of Household's rules, each in words after "service <file>: ": what it does
 * wrong and what to add. Empty for the files `serviceUnit` writes (test/core/login-service.test.ts holds it to that).
 */
export function serviceWarnings({ manager, timeoutS, set, signalsAll, restartsAlways, direct }: ServiceSettings): string[] {
  const wait = `a stop may take up to ${STOP_BOUND_MS / 1000} s after its signal (up to ${STOP_LEASE_WAIT_MS / 1000} s of it waiting for a sign-in renewal to save its new tokens)`;
  const short = timeoutS === undefined || timeoutS < SERVICE_STOP_TIMEOUT_S;
  const given = timeoutS === undefined ? "launchd's own short default" : `${timeoutS} s${set ? "" : ` (${manager}'s default)`}`;
  if (manager === "launchd") {
    return [
      ...(short ? [`gives Household ${given} to stop, and ${wait}: add <key>ExitTimeOut</key><integer>${SERVICE_STOP_TIMEOUT_S}</integer>, then stop and start the service`] : []),
      ...(restartsAlways ? [] : ["doesn't start Household again when it exits, a clean exit too: add <key>KeepAlive</key><true/>, then stop and start the service"]),
      ...(direct ? ["starts its program directly, and macOS refuses its first start after each update: start it through /bin/sh (`house service install` writes it so)"] : []),
    ];
  }
  const missing = [...(short ? [`TimeoutStopSec=${SERVICE_STOP_TIMEOUT_S}`] : []), ...(signalsAll ? ["KillMode=mixed"] : []), ...(restartsAlways ? [] : ["Restart=always"])];
  if (!missing.length) return [];
  const why = [
    ...(short ? [`gives Household ${given} to stop, and ${wait}`] : []),
    ...(signalsAll ? ["its stop signal reaches the commands Household waits for"] : []),
    ...(restartsAlways ? [] : ["it doesn't start Household again after every exit"]),
  ].join("; ");
  return [`${why}: add ${missing.join(" and ")} under [Service], then systemctl --user daemon-reload`];
}

/** The commands that manage the service by hand, for `manager` (`uid`: launchd's domain). */
export function serviceCommands(manager: ServiceManager, file: string, uid: number | string = "$(id -u)"): { start: string; stop: string; logs: string } {
  if (manager === "launchd") {
    return {
      start: `launchctl bootstrap gui/${uid} ${file}`,
      stop: `launchctl bootout gui/${uid}/${SERVICE_LABEL}`,
      logs: `tail -f ${file.replace(/\/Library\/LaunchAgents\/[^/]+$/, "/Library/Logs/household.log")}`,
    };
  }
  return { start: "systemctl --user daemon-reload && systemctl --user enable --now household", stop: "systemctl --user disable --now household", logs: "journalctl --user -u household -f" };
}

/** The service as `house service status` and the admin show it (`GET /api/service`). */
export interface ServiceView {
  /** Where this computer runs it: launchd on macOS, systemd on Linux; none on another system. */
  manager?: ServiceManager;
  /** Its file (`house service install` writes it there). */
  file?: string;
  /** Why it can't be installed from here (another system, a Household run from a checkout, no systemd user session). */
  unavailable?: string;
  /** Its file is there. */
  installed: boolean;
  /** Written by `house service install` (otherwise set up by hand, at the same place). */
  ours: boolean;
  /** What `house service install` would write now differs from what is there. */
  outdated: boolean;
  /** What it lacks of Household's rules (`serviceWarnings`), or that it is a link (never replaced). */
  problems: string[];
  /** Its manager has it loaded (launchd) or enabled or running (systemd). */
  loaded: boolean;
  /** The process it runs now. */
  pid?: number;
  /**
   * The Household of this state folder now (its lock): its pid, and whether its service runs it (`service`), or it runs
   * some other way (`outside`: in a terminal, in the background); a command that needs Household stopped (`command`).
   */
  household?: { pid: number; runs: "service" | "outside" } | { pid: number; runs: "command"; command: string };
  /** What else runs Household on this computer: never a second service beside it. */
  elsewhere: string[];
  /** Linux: whether the user's services run while they are logged out (lingering); none where it can't be told. */
  linger?: boolean;
  /** Tools the service's PATH doesn't find. */
  missing: string[];
  /** The commands to manage it by hand. */
  commands?: { start: string; stop: string; logs: string };
}

/** What install, remove and restart came to: what was done, in words, and what follows (for the CLI to wait for). */
export interface ServiceOutcome {
  done: "installed" | "updated" | "already" | "removed" | "not-installed" | "restarting";
  words: string[];
  /**
   * What happens next, outside this answer: Household starts under the service (`start`); the one running stops and the
   * service starts it (`take-over`); it restarts through the service (`restart`); it stops (`stop`).
   */
  next?: "start" | "take-over" | "restart" | "stop";
  view: ServiceView;
}

/** The warnings `house service status` and the admin say of `view`, each a line. */
export function serviceNotes(view: ServiceView): string[] {
  const notes: string[] = [];
  for (const other of view.elsewhere) notes.push(`Household already runs under ${other}: one Household at a time, so no service of this one is installed beside it`);
  for (const problem of view.problems) notes.push(problem);
  if (view.installed && view.outdated && view.ours) notes.push("its settings are older than this release's: `house service install` updates them");
  if (view.installed && !view.ours) notes.push("set up by hand: `house service install` replaces it with Household's own");
  if (view.missing.length) notes.push(`its PATH (${(view.manager ? servicePath(view.manager) : []).join(":")}) doesn't find ${view.missing.join(" or ")}: install ${view.missing.length === 1 ? "it" : "them"} there`);
  if (view.manager === "systemd" && view.linger === false) notes.push("lingering is off, so your user services stop when you log out: to keep Household running, enable it with `sudo loginctl enable-linger $USER`");
  return notes;
}

/** The first line of `house service status`: whether it is on, and what runs. */
export function serviceHeadline(view: ServiceView): string {
  if (!view.installed) {
    const runs = view.household?.runs === "outside" ? `; Household runs in a terminal or in the background (pid ${view.household.pid})` : "";
    return `Run Household when you log in: off${view.unavailable ? ` (${view.unavailable})` : runs}`;
  }
  const state = view.household?.runs === "service" ? `running (pid ${view.household.pid})`
    : view.household?.runs === "outside" ? `${view.loaded ? "loaded" : "not loaded"}, but Household runs outside it (pid ${view.household.pid}): \`house service install\` hands it over`
    : view.household?.runs === "command" ? `waiting: \`house ${view.household.command}\` is running (pid ${view.household.pid})`
    : view.loaded ? (view.pid ? `starting (pid ${view.pid})` : "loaded, Household not running: its manager starts it again shortly")
    : "not loaded: it starts at your next login, or now with `house service install`";
  return `Run Household when you log in: on, ${state} (${view.manager}, ${view.file})`;
}
