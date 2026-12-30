import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { classifyService, serviceManagerOf, systemdSeconds, type ServiceManager, type ServiceSettings } from "../core/login-service";
import { collectCommand } from "./process";

/*
 * The services installed to run `house start`, as their files say (core/login-service.ts reads them): the user's (the
 * launchd agents and systemd user units, where `house service install` writes its own) and the system's (launchd
 * daemons, systemd system units: a Household run by a dedicated user). Only those folders are read, and only regular
 * files of at most 1 MiB (never a link, a FIFO or a device). A binary plist is read as `plutil` converts it to XML; one
 * that cannot be converted is not found (nothing is said of it). A system file this user may not open at all (its mode
 * root's alone, as Tailscale's daemon ships one) is `denied`: what it runs can't be seen, which the login service judges
 * by the running processes instead (M3).
 */

/** A service of `house start`: its file, and what it says (core/login-service.ts). */
export interface ServiceStop extends ServiceSettings { file: string }

export { systemdSeconds };

/** The most of a service file read. */
const MAX_BYTES = 1024 * 1024;

/**
 * `file` read: its bytes when it is a regular file of at most `MAX_BYTES` (no link followed, nothing blocking); `skip`
 * for what is no regular file (a link, a FIFO, a folder: never read); `denied` for a regular file this user may not open
 * (no permission); `unreadable` for one that can't be read whole otherwise (too big, gone while read).
 */
function readEntry(file: string): Buffer | "skip" | "denied" | "unreadable" {
  let seen;
  try { seen = lstatSync(file); } catch { return "unreadable"; }
  if (!seen.isFile()) return "skip";
  if (seen.size > MAX_BYTES) return "unreadable";
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.size > MAX_BYTES) return "unreadable";
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      let length = 0;
      for (let read; length <= MAX_BYTES && (read = readSync(fd, bytes, length, bytes.length - length, null)) > 0;) length += read;
      return length > MAX_BYTES ? "unreadable" : bytes.subarray(0, length);
    } finally { closeSync(fd); }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EACCES" || code === "EPERM" ? "denied" : "unreadable";
  }
}

/** `file`'s bytes when it is a regular file of at most `MAX_BYTES` that reads whole; else none. */
function regularFile(file: string): Buffer | undefined {
  const read = readEntry(file);
  return typeof read === "string" ? undefined : read;
}

/**
 * Converts a binary plist (its bytes, already read and checked) to XML text; none when it cannot. The default runs
 * `plutil` on those bytes through stdin (never the file again), its output capped and its time bounded.
 */
export type PlistToXml = (file: string, bytes: Uint8Array) => Promise<string | undefined>;
const plutil: PlistToXml = async (_file, bytes) => {
  let child;
  try {
    child = Bun.spawn(["plutil", "-convert", "xml1", "-o", "-", "-"], { stdin: new Blob([new Uint8Array(bytes)]), stdout: "pipe", stderr: "pipe" });
  } catch { return undefined; }
  const result = await collectCommand(child, { timeoutMs: 5_000, maxBytes: MAX_BYTES, maxStderrBytes: 64 * 1024 });
  return result.ok ? result.stdout : undefined;
};

/** At most so many files of a folder are looked at, within so long in all: past either, the rest can't be told (`unchecked`). */
const MAX_FILES = 256;
const FOLDER_BUDGET_MS = 15_000;

/**
 * The files of `folder` with `suffix`, as text (binary plists as `toXml` converts them), those that couldn't be read so,
 * and those this user may not open at all (`denied`; the folder itself when it may not be listed).
 */
async function texts(folder: string, suffix: string, toXml?: PlistToXml, onlyHouse = false, now: () => number = Date.now): Promise<{ read: { file: string; text: string }[]; unchecked: string[]; denied: string[] }> {
  let names: string[];
  try { names = readdirSync(folder).filter((name) => name.endsWith(suffix)).sort(); } catch (error) {
    // No such folder: no services there. One that can't be listed can't be told.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { read: [], unchecked: [], denied: [] };
    return code === "EACCES" || code === "EPERM" ? { read: [], unchecked: [], denied: [folder] } : { read: [], unchecked: [folder], denied: [] };
  }
  const read: { file: string; text: string }[] = [];
  const unchecked: string[] = [];
  const denied: string[] = [];
  const until = now() + FOLDER_BUDGET_MS;
  for (const [index, name] of names.entries()) {
    const file = join(folder, name);
    if (index >= MAX_FILES || now() > until) { unchecked.push(file); continue; }
    const bytes = readEntry(file);
    if (bytes === "skip") continue;
    if (bytes === "denied") { denied.push(file); continue; }
    if (bytes === "unreadable") { unchecked.push(file); continue; }
    // A binary plist by its magic, before anything else: its strings may be UTF-16 (a non-ASCII path), so it is always
    // converted and its text looked at. A text file that never names `house` is no service of it.
    const binary = bytes.subarray(0, 6).toString("latin1") === "bplist";
    if (!binary && onlyHouse && !bytes.includes("house")) continue;
    const text = binary ? await toXml?.(file, bytes) : bytes.toString("utf8");
    if (text === undefined) { if (binary) unchecked.push(file); continue; }
    read.push({ file, text });
  }
  return { read, unchecked, denied };
}

/**
 * What a folder's services come to: those of `house start`, the files that couldn't be read, those that run `house`
 * some way not read, and (the system's) those this user may not open at all (`denied`; the user's own count as unchecked).
 */
export interface CheckedServices { found: ServiceStop[]; unchecked: string[]; unclear: string[]; denied: string[] }

/**
 * The services of `house start` in `folder`, files of `manager` (`home` stands for systemd's `%h`); the files that
 * couldn't be read (one naming `house` that isn't a property list among them); and those whose command runs `house`
 * some way that isn't read here. A file read whose command doesn't run `house` is no service of it, whatever else in it
 * names those letters (a PATH with `~/.household`, a program `household-runner`).
 */
async function servicesIn(folder: string, manager: ServiceManager, home: string, toXml?: PlistToXml, onlyHouse = false): Promise<CheckedServices> {
  const { read, unchecked, denied } = await texts(folder, manager === "launchd" ? ".plist" : ".service", toXml, onlyHouse);
  const found: ServiceStop[] = [];
  const unclear: string[] = [];
  for (const { file, text } of read) {
    const settings = classifyService(manager, text, home);
    // Not a property list, and naming `house`: it can't be read, never taken for someone else's.
    if (settings === "unparsed") { if (/house/.test(text)) unchecked.push(file); continue; }
    if (settings === "unknown") { unclear.push(file); continue; }
    if (settings !== "no") found.push({ file, ...settings });
  }
  return { found, unchecked, unclear, denied };
}

/** The services of `house start` installed for the user whose home is `home`, on `platform`. */
export async function installedServices(home: string, platform: NodeJS.Platform, toXml: PlistToXml = plutil): Promise<ServiceStop[]> {
  return (await checkedInstalledServices(home, platform, toXml)).found;
}

/** `installedServices`, and the files (or the folder) it couldn't tell. */
export async function checkedInstalledServices(home: string, platform: NodeJS.Platform, toXml: PlistToXml = plutil): Promise<CheckedServices> {
  const manager = serviceManagerOf(platform);
  if (!manager) return { found: [], unchecked: [], unclear: [], denied: [] };
  const checked = await servicesIn(manager === "launchd" ? join(home, "Library", "LaunchAgents") : join(home, ".config", "systemd", "user"), manager, home, toXml, true);
  // The user's own folder: a file of it the user may not open is as unreadable as any (fail closed).
  return { ...checked, unchecked: [...checked.unchecked, ...checked.denied], denied: [] };
}

/**
 * The system's services of `house start` on `platform` (`root`: the file system's root, a test's folder): launchd
 * daemons and systemd system units, such as a Household run by a dedicated user. Read only, as any user may.
 */
export async function systemServices(platform: NodeJS.Platform, root = "/", toXml: PlistToXml = plutil): Promise<ServiceStop[]> {
  return (await checkedSystemServices(platform, root, toXml)).found;
}

/**
 * `systemServices`, the files it couldn't tell (a binary plist that doesn't convert, past its count or time), and those
 * this user may not open (`denied`).
 */
export async function checkedSystemServices(platform: NodeJS.Platform, root = "/", toXml: PlistToXml = plutil): Promise<CheckedServices> {
  const manager = serviceManagerOf(platform);
  if (!manager) return { found: [], unchecked: [], unclear: [], denied: [] };
  return servicesIn(manager === "launchd" ? join(root, "Library", "LaunchDaemons") : join(root, "etc", "systemd", "system"), manager, "/root", toXml, true);
}

/** `file`'s text when it is a regular file of at most 1 MiB (no link followed); none otherwise. */
export const serviceText = (file: string): string | undefined => regularFile(file)?.toString("utf8");
