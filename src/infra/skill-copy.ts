import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import type { GuestSkill } from "../core/plugin-manifest";
import { SKILL_FILE, SKILL_MAX_BYTES, SKILL_MAX_FILES, skillEntryProblem, skillFileProblem } from "../core/skill-rules";

/*
 * Skills copied into the folder Household mounts read-only into bots' VMs (p5-design.md §3.1): its own skills and each
 * active plugin's. A skill is read whole before anything of it is written, without following a link: every folder and
 * file by `lstat`, every file opened with `O_NOFOLLOW` and checked again on its descriptor (a plain file, one link, the
 * very file the folder's listing showed), so what is written is regular files with exactly the bytes that were checked.
 * A link, a device, a pipe, a hard-linked file or anything past the limits refuses the whole skill. A skill in the folder
 * is replaced or removed by renaming it aside, and what is aside is deleted only at the next build: a VM looking meanwhile
 * finds the old one, none, or the new one, never a mix, also through a folder or file it opened before.
 */

/** A skill as read: its files (paths inside its folder, `/`-separated, sorted) and their digest. */
export interface SkillFiles {
  files: readonly { rel: string; bytes: Uint8Array }[];
  digest: string;
}

/** What a skill may hold, beyond plain files of their own: limits, and the rules of its entries and files. */
export interface SkillRules {
  maxFiles: number;
  maxBytes: number;
  /** How deep its folders go (1: files at its top only). */
  maxDepth: number;
  /** Why it may not hold an entry at `rel` (a folder when `directory`), or undefined. */
  entry?(rel: string, directory: boolean): string | undefined;
  /** Why a file at `rel` with these bytes may not be copied, or undefined. */
  file?(rel: string, bytes: Uint8Array): string | undefined;
}

/** A skill refused: the entry (a path inside its folder, `.` for the folder) and why. */
export class SkillRefused extends Error {
  constructor(readonly rel: string, readonly what: string) {
    super(`${rel}: ${what}`);
  }
}

const sameFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;

/** A file's bytes, opened without following a link and checked on its descriptor to be `seen` (its folder's listing). */
function readOwn(path: string, rel: string, seen: Stats): Uint8Array {
  let fd: number;
  // Non-blocking: a pipe swapped in after the listing never holds the read up (it is refused below).
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { throw new SkillRefused(rel, "it cannot be read (it changed while it was read, or it is a link)"); }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !sameFile(stat, seen) || stat.size !== seen.size) throw new SkillRefused(rel, "it changed while it was read");
    const buffer = new Uint8Array(stat.size);
    let at = 0;
    while (at < buffer.length) {
      const read = readSync(fd, buffer, at, buffer.length - at, at);
      if (read === 0) break;
      at += read;
    }
    if (at !== buffer.length) throw new SkillRefused(rel, "it changed while it was read");
    return buffer;
  } finally {
    closeSync(fd);
  }
}

/**
 * The skill in folder `dir`, read whole by `rules`; throws `SkillRefused` with the first thing wrong, and nothing is
 * written. The folder itself may not be a link.
 */
export function readSkill(dir: string, rules: SkillRules): SkillFiles {
  const top = lstatSync(dir, { throwIfNoEntry: false });
  if (!top) throw new SkillRefused(".", "no such folder");
  if (top.isSymbolicLink()) throw new SkillRefused(".", "a link: a skill is a folder of plain files");
  if (!top.isDirectory()) throw new SkillRefused(".", "not a folder");
  const files: { rel: string; bytes: Uint8Array }[] = [];
  let bytes = 0;
  const visit = (path: string, prefix: string, depth: number, own: Stats) => {
    const names = readdirSync(path);
    if (names.length > rules.maxFiles) throw new SkillRefused(prefix || ".", `more than ${rules.maxFiles} entries`);
    // The folder listed is still the one looked at (not swapped for another, or for a link, meanwhile).
    const after = lstatSync(path, { throwIfNoEntry: false });
    if (!after?.isDirectory() || !sameFile(after, own)) throw new SkillRefused(prefix || ".", "it changed while it was read");
    for (const name of names.sort()) {
      const rel = prefix ? `${prefix}/${name}` : name;
      const at = join(path, name);
      const stat = lstatSync(at, { throwIfNoEntry: false });
      if (!stat) throw new SkillRefused(rel, "it changed while it was read");
      if (stat.isSymbolicLink()) throw new SkillRefused(rel, "a link: a skill holds plain files only");
      if (stat.isDirectory()) {
        const problem = rules.entry?.(rel, true);
        if (problem) throw new SkillRefused(rel, problem);
        if (depth + 1 >= rules.maxDepth) throw new SkillRefused(rel, "folders too deep");
        visit(at, rel, depth + 1, stat);
        continue;
      }
      if (!stat.isFile()) throw new SkillRefused(rel, "not a plain file (a device, a socket or a pipe)");
      const problem = rules.entry?.(rel, false);
      if (problem) throw new SkillRefused(rel, problem);
      if (stat.nlink !== 1) throw new SkillRefused(rel, "a hard link: a skill holds files of its own only");
      if (files.length + 1 > rules.maxFiles) throw new SkillRefused(rel, `more than ${rules.maxFiles} files`);
      bytes += stat.size;
      if (bytes > rules.maxBytes) throw new SkillRefused(rel, `more than ${Math.floor(rules.maxBytes / 1024 / 1024)} MiB in all`);
      const content = readOwn(at, rel, stat);
      const refused = rules.file?.(rel, content);
      if (refused) throw new SkillRefused(rel, refused);
      files.push({ rel, bytes: content });
    }
  };
  visit(dir, "", 0, top);
  return { files, digest: digestOf(files) };
}

/** The digest of a skill's files: each path and its bytes, in order (`sha256:<hex>`). */
function digestOf(files: readonly { rel: string; bytes: Uint8Array }[]): string {
  const hash = createHash("sha256");
  for (const { rel, bytes } of files) hash.update(`f\0${rel}\0${bytes.length}\0`).update(bytes);
  return `sha256:${hash.digest("hex")}`;
}

/** Household's own skills (`BUILTIN_SKILLS`): plain files of their own, any type, within limits. */
export const CORE_SKILL_RULES: SkillRules = { maxFiles: 256, maxBytes: 16 * 1024 * 1024, maxDepth: 4 };

/** A plugin's skill `name` (core/skill-rules.ts): its SKILL.md and its assets, within the limits, its text tag-free. */
const pluginSkillRules = (name: string): SkillRules => ({ maxFiles: SKILL_MAX_FILES, maxBytes: SKILL_MAX_BYTES, maxDepth: 2, entry: skillEntryProblem, file: (rel, bytes) => skillFileProblem(name, rel, bytes) });

/**
 * The folder at `path` (`./skills/household-notes`, checked by the manifest: inside, no `..`) of the plugin folder
 * `root`, each part of it a real folder: never through a link. Each part is named exactly as its parent's listing names
 * it, case included: on a file system that ignores case, `./Skills/…` would read `skills/`, which the scan of the
 * plugin's folder doesn't take for the skill's data (`dataFolders`).
 */
function folderInside(root: string, path: string): string {
  let at = root;
  for (const part of path.replace(/^\.\//, "").split("/").map(entryName)) {
    let names: string[];
    try { names = readdirSync(at); } catch { throw new SkillRefused(".", "no such folder in the plugin"); }
    if (!names.includes(part)) {
      const other = names.find((name) => name.toLowerCase() === part.toLowerCase());
      throw new SkillRefused(".", other === undefined ? "no such folder in the plugin" : `no such folder in the plugin: it is named ${other}, and case counts`);
    }
    at = join(at, part);
    const stat = lstatSync(at, { throwIfNoEntry: false });
    if (!stat) throw new SkillRefused(".", "no such folder in the plugin");
    if (!stat.isDirectory()) throw new SkillRefused(".", stat.isSymbolicLink() ? "a link: a skill is a folder of plain files" : "not a folder");
  }
  return at;
}

/** Plugin skill `skill` from the plugin's folder `root`, read whole by the rules of a plugin's skills; throws `SkillRefused`. */
export function readPluginSkill(root: string, skill: GuestSkill): SkillFiles {
  const read = readSkill(folderInside(root, skill.path), pluginSkillRules(skill.name));
  if (!read.files.some((file) => file.rel === SKILL_FILE)) throw new SkillRefused(".", `it has no ${SKILL_FILE}`);
  return read;
}

/** Why the skills a plugin's manifest names may not be given to bots (the first problem, in words), or undefined. */
export function pluginSkillsProblem(root: string, skills: readonly GuestSkill[]): string | undefined {
  for (const skill of skills) {
    try { readPluginSkill(root, skill); } catch (error) {
      if (error instanceof SkillRefused) return `its skill ${skill.name}: ${error.rel === "." ? "" : `${error.rel}: `}${error.what}`;
      return `its skill ${skill.name} cannot be read`;
    }
  }
  return undefined;
}

/** What a skill already in the folder is read by, to tell whether it changed: plain files of its own, within generous limits. */
const PLACED: SkillRules = { maxFiles: 4096, maxBytes: 256 * 1024 * 1024, maxDepth: 16 };

/** One entry's name in the folder: one path part, never `.` or `..`. */
function entryName(name: string): string {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) throw new Error(`not a name in the skills folder: ${JSON.stringify(name.slice(0, 80))}`);
  return name;
}

/**
 * The folder of skills Household mounts read-only into bots' VMs, in its state folder: written by Household alone (no
 * VM mounts it writable), each skill replaced or removed whole by renaming it aside first; what is aside goes at the
 * next build's `sweep()`.
 */
export class GuestSkillsFolder {
  constructor(readonly root: string) {}

  /**
   * Makes the folder (and the one around it) when missing; throws when either is anything but a real folder. The one
   * around it is Household's alone (0700), also when it was there already.
   */
  ensure(): void {
    for (const [path, mode] of [[dirname(this.root), 0o700], [this.root, 0o755]] as const) {
      if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { recursive: true, mode });
      const stat = lstatSync(path);
      if (!stat.isDirectory()) throw new Error("the skills folder, or the one around it, is not a folder");
      if (path !== this.root && (stat.mode & 0o777) !== mode) chmodSync(path, mode);
    }
  }

  /** Whether the folder is there, a real folder. */
  exists(): boolean {
    return lstatSync(this.root, { throwIfNoEntry: false })?.isDirectory() === true && lstatSync(dirname(this.root)).isDirectory();
  }

  /** Every entry's name in the folder, sorted. */
  entries(): string[] {
    return readdirSync(this.root).sort();
  }

  /** The digest of skill `name` in the folder as it is now; undefined when it is not there or not plain files. */
  digestOf(name: string): string | undefined {
    try { return readSkill(join(this.root, entryName(name)), PLACED).digest; } catch { return undefined; }
  }

  /**
   * Puts `skill` in the folder as `name`: written whole beside it (`.<name>.<nonce>`), then the old one renamed aside
   * (`.<name>.old-<nonce>`) and the new one renamed into place. The old one stays aside, whole, until `sweep()`.
   */
  place(name: string, skill: SkillFiles): void {
    entryName(name);
    if (name.startsWith(".")) throw new Error("a skill's name never starts with a dot");
    const nonce = randomBytes(8).toString("hex");
    const fresh = join(this.root, `.${name}.${nonce}`);
    mkdirSync(fresh, { mode: 0o755 });
    try {
      for (const { rel, bytes } of skill.files) {
        const parts = rel.split("/").map(entryName);
        let at = fresh;
        for (const part of parts.slice(0, -1)) {
          at = join(at, part);
          if (!lstatSync(at, { throwIfNoEntry: false })) mkdirSync(at, { mode: 0o755 });
        }
        writeFileSync(join(fresh, ...parts), bytes, { mode: 0o644, flag: "wx" });
      }
    } catch (error) {
      rmSync(fresh, { recursive: true, force: true });
      throw error;
    }
    const target = join(this.root, name);
    const old = join(this.root, `.${name}.old-${nonce}`);
    const had = lstatSync(target, { throwIfNoEntry: false }) !== undefined;
    if (had) renameSync(target, old);
    try {
      renameSync(fresh, target);
    } catch (error) {
      if (had) { try { renameSync(old, target); } catch { /* left beside it: the next build removes it */ } }
      rmSync(fresh, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Removes entry `name` whole: renamed aside (`.<name>.gone-<nonce>`), where it stays whole until `sweep()`, so a VM
   * sees it or nothing, also through a folder or file of it opened before. Nothing when it is not there.
   */
  remove(name: string): void {
    const target = join(this.root, entryName(name));
    if (!lstatSync(target, { throwIfNoEntry: false })) return;
    if (name.startsWith(".")) throw new Error("what is aside goes at the sweep");
    renameSync(target, join(this.root, `.${name}.gone-${randomBytes(8).toString("hex")}`));
  }

  /**
   * Deletes what is aside (every entry whose name starts with a dot: skills replaced or removed since the last sweep, a
   * copy left halfway). Called at the start of a build: whoever held one open has had a build's time to finish reading.
   * Throws the first failure after trying them all.
   */
  sweep(): void {
    let first: unknown;
    for (const name of this.entries()) {
      if (!name.startsWith(".")) continue;
      try { rmSync(join(this.root, entryName(name)), { recursive: true, force: true }); } catch (error) { first ??= error; }
    }
    if (first !== undefined) throw first;
  }
}
