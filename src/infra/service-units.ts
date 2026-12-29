import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { readServiceText, serviceManagerOf, systemdSeconds, type ServiceManager, type ServiceSettings } from "../core/login-service";
import { runCommand } from "./process";

/*
 * The services installed to run `house start`, as their files say (core/login-service.ts reads them): the user's (the
 * launchd agents and systemd user units, where `house service install` writes its own) and the system's (launchd
 * daemons, systemd system units: a Household run by a dedicated user). Only those folders are read, and only regular
 * files of at most 1 MiB (never a link, a FIFO or a device). A binary plist is read as `plutil` converts it to XML; one
 * that cannot be converted is not found (nothing is said of it).
 */

/** A service of `house start`: its file, and what it says (core/login-service.ts). */
export interface ServiceStop extends ServiceSettings { file: string }

export { systemdSeconds };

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
async function texts(folder: string, suffix: string, toXml?: PlistToXml, onlyHouse = false): Promise<{ file: string; text: string }[]> {
  let names: string[];
  try { names = readdirSync(folder).filter((name) => name.endsWith(suffix)).sort(); } catch { return []; }
  const out: { file: string; text: string }[] = [];
  for (const name of names) {
    const file = join(folder, name);
    const bytes = regularFile(file);
    // The system's folders hold many services: a file that never names `house` (a binary plist keeps ASCII strings as
    // they are) is not converted or read further.
    if (!bytes || (onlyHouse && !bytes.includes("house"))) continue;
    const binary = bytes.subarray(0, 6).toString("latin1") === "bplist";
    const text = binary ? await toXml?.(file) : bytes.toString("utf8");
    if (text !== undefined) out.push({ file, text });
  }
  return out;
}

/** The services of `house start` in `folder`, files of `manager` (`home` stands for systemd's `%h`). */
async function servicesIn(folder: string, manager: ServiceManager, home: string, toXml?: PlistToXml, onlyHouse = false): Promise<ServiceStop[]> {
  return (await texts(folder, manager === "launchd" ? ".plist" : ".service", toXml, onlyHouse)).flatMap(({ file, text }) => {
    const settings = readServiceText(manager, text, home);
    return settings ? [{ file, ...settings }] : [];
  });
}

/** The services of `house start` installed for the user whose home is `home`, on `platform`. */
export async function installedServices(home: string, platform: NodeJS.Platform, toXml: PlistToXml = plutil): Promise<ServiceStop[]> {
  const manager = serviceManagerOf(platform);
  if (!manager) return [];
  return servicesIn(manager === "launchd" ? join(home, "Library", "LaunchAgents") : join(home, ".config", "systemd", "user"), manager, home, toXml);
}

/**
 * The system's services of `house start` on `platform` (`root`: the file system's root, a test's folder): launchd
 * daemons and systemd system units, such as a Household run by a dedicated user. Read only, as any user may.
 */
export async function systemServices(platform: NodeJS.Platform, root = "/", toXml: PlistToXml = plutil): Promise<ServiceStop[]> {
  const manager = serviceManagerOf(platform);
  if (!manager) return [];
  return servicesIn(manager === "launchd" ? join(root, "Library", "LaunchDaemons") : join(root, "etc", "systemd", "system"), manager, "/root", toXml, true);
}

/** `file`'s text when it is a regular file of at most 1 MiB (no link followed); none otherwise. */
export const serviceText = (file: string): string | undefined => regularFile(file)?.toString("utf8");
