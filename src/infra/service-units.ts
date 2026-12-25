import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/*
 * The user services installed to run `house start` (the launchd agent and the systemd user unit `docs/operating.md`
 * shows), as their files say: how long each gives Household to stop before it kills it. Only the per-user places those
 * examples use are read, and only text: a service elsewhere, or a binary plist, is not found (nothing is said of it).
 */

/** A service of `house start`, and what its file says of its stop. */
export interface ServiceStop {
  file: string;
  manager: "launchd" | "systemd";
  /**
   * Seconds it asks its manager to give a stop before it kills (launchd may give less: `SERVICE_STOP_TIMEOUT_S`);
   * systemd's default when its file sets none (`set` false); none for a launchd job that sets none (launchd's own
   * default, "system-defined", a few seconds).
   */
  timeoutS?: number;
  set: boolean;
  /** systemd: the stop signal goes to every process of the service at once, not only Household (`KillMode=control-group`, its default). */
  signalsAll?: boolean;
  /** The state folder it gives Household (`HOUSEHOLD_STATE_DIR`), as written; none: the default one. */
  stateDir?: string;
}

/** systemd's `DefaultTimeoutStopSec`. */
const SYSTEMD_DEFAULT_S = 90;

/** The files of `folder` with `suffix`, as text; none when it cannot be read. */
function texts(folder: string, suffix: string): { file: string; text: string }[] {
  let names: string[];
  try { names = readdirSync(folder).filter((name) => name.endsWith(suffix)).sort(); } catch { return []; }
  return names.flatMap((name) => {
    const file = join(folder, name);
    try { return [{ file, text: readFileSync(file, "utf8") }]; } catch { return []; }
  });
}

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

/** The services of `house start` installed for the user whose home is `home`, on `platform`. */
export function installedServices(home: string, platform: NodeJS.Platform): ServiceStop[] {
  if (platform === "darwin") {
    return texts(join(home, "Library", "LaunchAgents"), ".plist").flatMap(({ file, text }) => {
      // Ours: it runs `house … start`, by itself or through `/bin/sh -c 'exec "…/house" start'`.
      if (!/\/house"?\s+start\b|<string>[^<]*\/house<\/string>\s*<string>start<\/string>/.test(text)) return [];
      const timeout = /<key>ExitTimeOut<\/key>\s*<integer>(\d+)<\/integer>/.exec(text);
      const stateDir = /<key>HOUSEHOLD_STATE_DIR<\/key>\s*<string>([^<]*)<\/string>/.exec(text)?.[1];
      return [{ file, manager: "launchd" as const, ...(timeout ? { timeoutS: Number(timeout[1]) } : {}), set: !!timeout, ...(stateDir ? { stateDir } : {}) }];
    });
  }
  if (platform !== "linux") return [];
  return texts(join(home, ".config", "systemd", "user"), ".service").flatMap(({ file, text }) => {
    const settings = new Map<string, string>();
    let stateDir: string | undefined;
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*([A-Za-z]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (match) settings.set(match[1]!, match[2]!); // the last one counts, as for systemd
      // Environment= lines add up; the last assignment of a variable counts. `%h` is the user's home.
      if (match?.[1] === "Environment") for (const each of match[2]!.matchAll(/(?:^|\s)"?HOUSEHOLD_STATE_DIR=([^"\s]*)/g)) stateDir = each[1]!.replaceAll("%h", home);
    }
    if (!/\bhouse\s+start\b/.test(settings.get("ExecStart") ?? "")) return [];
    const given = settings.get("TimeoutStopSec") ?? settings.get("TimeoutSec");
    const timeoutS = given === undefined ? undefined : systemdSeconds(given);
    return [{ file, manager: "systemd" as const, timeoutS: timeoutS ?? SYSTEMD_DEFAULT_S, set: timeoutS !== undefined, signalsAll: (settings.get("KillMode") ?? "control-group") === "control-group", ...(stateDir ? { stateDir } : {}) }];
  });
}
