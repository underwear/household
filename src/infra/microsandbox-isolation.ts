import { closeSync, lstatSync, openSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import {
  absolute, adjacentLibraries, defaultMicrosandboxPaths, fileIdentity, locateMsb, managedConfigFile, microsandboxConfigFiles, microsandboxPaths,
  microsandboxRuntimeFiles, packageRoot, type MicrosandboxPathOptions, type MicrosandboxPaths, type MicrosandboxSnapshot,
} from "./microsandbox-paths";

/**
 * The one rule that keeps microsandbox out of the bots' reach: no file or folder msb runs on, nor any link on the way to
 * one, may sit inside a folder a bot can write to or that is shared with a bot (nor hold one). `effectiveMsbFiles`
 * says what msb runs on, `msbIsolationEntries` adds the links on their way, `msbIsolation` checks them against the
 * folders bots can reach. Enforced, each time with the folders bots can reach worked out then, where a share is made
 * (sharing a folder), where a VM is placed (its mounts), and right before every msb process starts.
 */
export interface MsbFile { what: string; path: string; /** A link on the way to one: the entry counts, not its target. */ entryOnly?: true }

/** How many links a walk follows at most: a loop (`a → b → a`) ends there, like the kernel's ELOOP. */
const LINK_LIMIT = 40;

/**
 * The links on the way to `path`, as the file system follows them: every component of the path and, through every
 * link met, every component of its target, recursively (a link inside a link's target too), each link entry at the
 * place it really is. A `..` after a link is its target's parent. Stops where the path is not there, or after
 * `LINK_LIMIT` links.
 */
export function linksOnTheWay(path: string): string[] {
  const links: string[] = [];
  let followed = 0;
  const walk = (from: string, rest: string): string | undefined => {
    let current = from;
    for (const part of rest.split("/").filter((each) => each && each !== ".")) {
      if (part === "..") { current = dirname(current); continue; }
      const next = current === "/" ? `/${part}` : `${current}/${part}`;
      let info;
      try { info = lstatSync(next); } catch { return undefined; }
      if (!info.isSymbolicLink()) { current = next; continue; }
      links.push(next);
      if (++followed > LINK_LIMIT) return undefined;
      let target: string;
      try { target = readlinkSync(next); } catch { return undefined; }
      const reached = walk(target.startsWith("/") ? "/" : current, target);
      if (reached === undefined) return undefined;
      current = reached;
    }
    return current;
  };
  walk("/", path);
  return [...new Set(links)];
}

/**
 * `path` as the file system takes it: links resolved over its longest existing part, the rest appended. The OS's own
 * realpath (`.native`): Node's other one takes `..` lexically, before the link it follows.
 */
export function physicalPath(path: string): string {
  try { return realpathSync.native(path); } catch {
    const parent = dirname(path);
    if (parent === path) return path;
    return `${physicalPath(parent).replace(/\/$/, "")}/${path.slice(parent.length + (parent.endsWith("/") ? 0 : 1))}`;
  }
}

/** A shell wrapper's target, when it is one that `exec`s an absolute path (Homebrew's `bin/msb`); none otherwise. */
function wrapperTarget(executable: string): string | undefined {
  let fd: number | undefined;
  try {
    // Its first 4 KiB only: a real msb binary is tens of megabytes.
    fd = openSync(executable, "r");
    const buffer = Buffer.alloc(4096);
    const head = buffer.subarray(0, readSync(fd, buffer, 0, 4096, 0)).toString("utf8");
    return head.startsWith("#!") ? /\bexec\s+"?(\/[^"\s]+)"?/.exec(head)?.[1] : undefined;
  } catch { return undefined; } finally { if (fd !== undefined) closeSync(fd); }
}

/**
 * Every file and folder msb runs on, as far as it can be told: its storage (the defaults, the start's snapshot, what
 * its config says now), the runtime files a config or the environment names (at the start, as an msb process would
 * use them now, as the live config says), its config files and pin, and for every msb executable (the one in use, the
 * one PATH gives, `MSB_PATH`, `paths.msb`): its entry, real file, a wrapper's target (Homebrew's `libexec/msb`), the
 * folder holding it, the libkrunfw it finds beside it, and the package it came in.
 */
export function effectiveMsbFiles({ env = process.env, options = {}, snapshot, executable, pin }: { env?: Record<string, string | undefined>; options?: MicrosandboxPathOptions; snapshot?: MicrosandboxSnapshot | null; executable?: string; pin?: string }): MsbFile[] {
  const files: MsbFile[] = [];
  const platform = options.platform ?? process.platform, cwd = options.cwd ?? process.cwd();
  const userHome = (() => { const home = options.userHome ?? homedir(); try { return realpathSync.native(home); } catch { return home; } })();
  const storage = (folders: MicrosandboxPaths) => Object.entries(folders).map(([name, path]) => ({ path, what: name === "home" ? "microsandbox's home" : `microsandbox's ${name} folder` }));
  files.push(...storage(defaultMicrosandboxPaths(env, options)));
  if (snapshot) files.push(...storage(snapshot.storage));
  try { files.push(...storage(microsandboxPaths(env, options))); } catch { /* msb refuses its config then: its defaults stay */ }
  const named = [snapshot?.runtimeFiles ?? {}, snapshot?.runtimeFilesNow ?? {}, ...(() => { try { return [microsandboxRuntimeFiles(env, options)]; } catch { return []; } })()];
  for (const each of named) files.push(...Object.entries(each).map(([name, path]) => ({ path, what: `microsandbox's ${name}` })));
  files.push(...microsandboxConfigFiles(env, options).map((path) => ({ path, what: "microsandbox's config" })));
  if (pin) files.push({ path: pin, what: "microsandbox's pinned config" });
  const executables = [executable ?? snapshot?.executable, locateMsb(env)?.entry, env.MSB_PATH ? absolute(env.MSB_PATH, cwd) : undefined, ...named.map((each) => each.msb)]
    .filter((each): each is string => !!each);
  const seen = new Set<string>();
  const addExecutable = (entry: string) => {
    if (seen.has(entry)) return;
    seen.add(entry);
    files.push({ path: entry, what: "microsandbox's msb" });
    let real: string;
    try { real = realpathSync.native(entry); } catch { return; }
    files.push({ path: real, what: "microsandbox's msb" }, { path: dirname(real), what: "microsandbox's install" },
      ...adjacentLibraries(real, platform).map((path) => ({ path, what: "microsandbox's libkrunfw" })));
    const root = packageRoot(real, userHome);
    if (root) {
      files.push({ path: root, what: "microsandbox's package" });
      // Homebrew: `bin/msb` is a wrapper that runs `libexec/msb`, with libkrunfw beside it.
      addExecutable(`${root}/libexec/msb`);
    }
    const target = wrapperTarget(real);
    if (target) addExecutable(target);
  };
  for (const each of executables) addExecutable(each);
  return files;
}

/** `files` with every link on the way to each (`linksOnTheWay`), each such link entry-only. */
export function msbIsolationEntries(files: readonly MsbFile[]): MsbFile[] {
  const entries: MsbFile[] = [...files];
  for (const file of files) entries.push(...linksOnTheWay(file.path).map((link) => ({ path: link, what: `${file.what} (a link on its way)`, entryOnly: true as const })));
  const seen = new Set<string>();
  return entries.filter(({ path, entryOnly }) => { const key = `${entryOnly ? "e" : "f"}${path}`; return !seen.has(key) && !!seen.add(key); });
}

/** Where an entry really is: a link entry by its folder resolved and its own name; anything else fully resolved. */
const placeOfEntry = (entry: MsbFile) => (entry.entryOnly ? `${physicalPath(dirname(entry.path)).replace(/\/$/, "")}/${entry.path.split("/").pop()}` : physicalPath(entry.path));
const within = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

/**
 * The isolation predicate: why msb is not kept from the bots, or none when it is. Any file or folder msb runs on, or a
 * link on the way to one, inside a folder bots can write to or that is shared (`reachable`), or holding one, is a
 * violation. Both sides are taken as the file system takes them.
 */
export function msbIsolation(files: readonly MsbFile[], reachable: readonly string[]): string | undefined {
  const folders = reachable.map(physicalPath);
  for (const entry of msbIsolationEntries(files)) {
    const place = placeOfEntry(entry);
    const folder = folders.find((each) => within(place, each) || (!entry.entryOnly && within(each, place)));
    if (folder) return `${entry.what} ${entry.path} ${within(place, folder) ? "is in" : "holds"} a folder bots can write to or that is shared (${folder}): Household runs no msb command and shares no such folder`;
  }
  return undefined;
}


/**
 * Why `folder` cannot be shared with bots, in the owner's words, when sharing it would put one of msb's own files
 * (`files`) in their reach; none when it would not. Said of the share asked for, not of what runs now: nothing changes.
 */
export function msbShareRefusal(files: readonly MsbFile[], folder: string): string | undefined {
  const shared = physicalPath(folder);
  for (const entry of msbIsolationEntries(files)) {
    const place = placeOfEntry(entry);
    if (within(place, shared)) return `it holds ${entry.what} (${entry.path}), which runs your bots' VMs, and a bot that could write there could get out of its VM. Share a folder that does not hold it`;
    if (!entry.entryOnly && within(shared, place)) return `it is inside ${entry.what} (${entry.path}), which runs your bots' VMs, and a bot that could write there could get out of its VM. Share a folder outside it`;
  }
  return undefined;
}

export { managedConfigFile };

/** The folders bots can reach as an isolation check saw them (each with its identity, when there), and its verdict. */
export interface MsbReach { roots: { path: string; id?: string }[]; verdict?: string }

/** `roots` with each one's place and identity now (`fileIdentity`, when it is there). */
export function reachOf(roots: readonly string[], verdict?: string): MsbReach {
  return { roots: [...new Set(roots.map(physicalPath))].map((path) => {
    const info = lstatSync(path, { throwIfNoEntry: false, bigint: true });
    return { path, ...(info ? { id: fileIdentity(info) } : {}) };
  }), ...(verdict ? { verdict } : {}) };
}
