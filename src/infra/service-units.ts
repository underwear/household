import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { runCommand } from "./process";

/*
 * The user services installed to run `house start` (the launchd agent and the systemd user unit `docs/operating.md`
 * shows), as their files say: how long each gives Household to stop before it kills it. Only the per-user places those
 * examples use are read, and only regular files of at most 1 MiB (never a link, a FIFO or a device). A binary plist is
 * read as `plutil` converts it to XML; one that cannot be converted is not found (nothing is said of it).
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

/** The most of a service file read. */
const MAX_BYTES = 1024 * 1024;

/** `file`'s bytes when it is a regular file of at most `MAX_BYTES` (no link followed, nothing blocking); else none. */
function regularFile(file: string): Buffer | undefined {
  try {
    const seen = lstatSync(file);
    if (!seen.isFile() || seen.size > MAX_BYTES) return undefined;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.size > MAX_BYTES) return undefined;
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      let length = 0;
      for (let read; length <= MAX_BYTES && (read = readSync(fd, bytes, length, bytes.length - length, null)) > 0;) length += read;
      return length > MAX_BYTES ? undefined : bytes.subarray(0, length);
    } finally { closeSync(fd); }
  } catch { return undefined; }
}

/** Converts a binary plist to XML text (`plutil`, bounded); none when it cannot. */
export type PlistToXml = (file: string) => Promise<string | undefined>;
const plutil: PlistToXml = async (file) => {
  const result = await runCommand(["plutil", "-convert", "xml1", "-o", "-", file], { timeoutMs: 5_000 });
  return result.ok && result.stdout.length <= MAX_BYTES ? result.stdout : undefined;
};

/** The files of `folder` with `suffix`, as text (binary plists as `toXml` converts them); none when one cannot be read. */
async function texts(folder: string, suffix: string, toXml?: PlistToXml): Promise<{ file: string; text: string }[]> {
  let names: string[];
  try { names = readdirSync(folder).filter((name) => name.endsWith(suffix)).sort(); } catch { return []; }
  const out: { file: string; text: string }[] = [];
  for (const name of names) {
    const file = join(folder, name);
    const bytes = regularFile(file);
    if (!bytes) continue;
    const binary = bytes.subarray(0, 6).toString("latin1") === "bplist";
    const text = binary ? await toXml?.(file) : bytes.toString("utf8");
    if (text !== undefined) out.push({ file, text });
  }
  return out;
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
export async function installedServices(home: string, platform: NodeJS.Platform, toXml: PlistToXml = plutil): Promise<ServiceStop[]> {
  if (platform === "darwin") {
    return (await texts(join(home, "Library", "LaunchAgents"), ".plist", toXml)).flatMap(({ file, text }) => {
      // Ours: it runs `house … start`, by itself or through `/bin/sh -c 'exec "…/house" start'`.
      if (!/\/house"?\s+start\b|<string>[^<]*\/house<\/string>\s*<string>start<\/string>/.test(text)) return [];
      const timeout = /<key>ExitTimeOut<\/key>\s*<integer>(\d+)<\/integer>/.exec(text);
      const stateDir = /<key>HOUSEHOLD_STATE_DIR<\/key>\s*<string>([^<]*)<\/string>/.exec(text)?.[1];
      return [{ file, manager: "launchd" as const, ...(timeout ? { timeoutS: Number(timeout[1]) } : {}), set: !!timeout, ...(stateDir ? { stateDir } : {}) }];
    });
  }
  if (platform !== "linux") return [];
  return (await texts(join(home, ".config", "systemd", "user"), ".service")).flatMap(({ file, text }) => {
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
