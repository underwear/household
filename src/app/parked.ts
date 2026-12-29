import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createWhole, sweepTemporaries, withFileLock } from "../infra/file-lock";
import { assertDataDestination, dataTarget, readDataFile, writeDataFile, type DataContributor, type FilesContributor } from "./backup-data";
import type { AgentKey } from "../core/keys";
import { declaredFile, shownName, validRelative, type BackupKey } from "../core/backup-data";
import { HouseholdError } from "../core/errors";
import { copyPlainTree, sameFile } from "../infra/plain-tree";
import { indexedFiles, MAX_INDEX_BYTES, PARKED_INDEX, parkedRoot, parseParkedIndex, readParked, type ParkedEntry, type ParkedIndex, type ParkedReason } from "../infra/parked-data";

/*
 * Parked data (infra/parked-data.ts) as backups and the owner meet it: carried on by an export as it is, parked by a
 * restore, and said by `house status` and `house doctor` until the owner takes it back or removes it.
 */

const REASONS: Record<ParkedReason, string> = {
  unknown: "this Household has nothing that uses it",
  newer: "its data is newer than this Household reads: update Household",
  unclaimed: "nothing in the restored Household names it",
};

/** One line for an entry of restore folder `dir`: what it is, where it came from, why it is parked. */
export function parkedLine(dir: string, index: ParkedIndex, entry: ParkedEntry): string {
  const whose = entry.data ? ` (${entry.data.id} v${entry.data.version})` : "";
  return `parked: ${entry.label}${whose}, ${entry.files.length} file(s) from the backup made ${index.archive.created} by Household ${index.archive.household}, in ${join(dir, entry.name)}: ${REASONS[entry.reason]}`;
}

/** A line of what is parked; `unreadable`: a folder that cannot be read, which an export refuses to leave out. */
export interface ParkedFinding { text: string; unreadable?: true }

/** What `house status` and `house doctor` say of the parked data in the state dir: one per entry, and each folder that cannot be read. */
export function parkedFindings(stateDir: string): ParkedFinding[] {
  const root = parkedRoot(stateDir);
  const unreadable = (dir: string, why: string): ParkedFinding => ({ text: `parked data in ${dir} cannot be read (${why}): an export refuses until it is fixed or moved out of ${root}`, unreadable: true });
  let restores;
  try { restores = readParked(root); } catch (error) { return [unreadable(root, (error as NodeJS.ErrnoException).code ?? "error")]; }
  return restores.flatMap((each): ParkedFinding[] => {
    const dir = join(root, each.restore);
    if ("problem" in each) return [unreadable(dir, each.problem)];
    if (!restoreName(each.restore)) return [unreadable(dir, "its name is not one a backup takes: rename it to plain letters, digits, dots and dashes")];
    return each.index.entries.map((entry) => ({ text: parkedLine(dir, each.index, entry) }));
  });
}

/** `parkedFindings`, as lines. */
export const parkedLines = (stateDir: string): string[] => parkedFindings(stateDir).map((finding) => finding.text);

/** Whether `name` may name a restore folder: one plain segment (the manifest's `parked` takes no other). */
const restoreName = (name: string) => validRelative(name) && !name.includes("/");

/**
 * The restore folder `from` (an archive's, or the state dir's) copied into new folder `to` as it is, checked whole: a
 * plain tree (no link anywhere), an index Household reads, and exactly the files it lists (a dotfile, never Household's,
 * is left out and told to `dotfile`). Its index; `where` names it in the refusal.
 */
export function copyParked(from: string, to: string, where: string, dotfile: (path: string) => void = () => {}, tick?: () => void): ParkedIndex {
  const copied = copyPlainTree(from, to, "", dotfile, tick);
  const readable = copied.includes(PARKED_INDEX) && lstatSync(join(to, PARKED_INDEX)).size <= MAX_INDEX_BYTES;
  const index = readable ? parseParkedIndex(readFileSync(join(to, PARKED_INDEX), "utf8")) : undefined;
  const listed = index ? indexedFiles(index) : [];
  if (!index || listed.length !== copied.length || !listed.every((file) => copied.includes(file))) {
    throw new HouseholdError(`${where} is not parked data as Household writes it (its ${PARKED_INDEX} and the files it lists)`);
  }
  return index;
}

/**
 * An export's: the parked data in the state dir, each restore folder copied into `into` as it is (checked whole). One that
 * cannot be read, or whose name a backup does not take, refuses the export: it would be dropped from this backup, or
 * make one its import refuses. Resolves to the folders, by name.
 */
export function carryParked(stateDir: string, into: string, log: (line: string) => void = () => {}, tick?: () => void): string[] {
  const root = parkedRoot(stateDir);
  const restores = readParked(root);
  if (restores.length === 0) return [];
  mkdirSync(into, { mode: 0o700 });
  return restores.map((each) => {
    const dir = join(root, each.restore);
    if ("problem" in each) throw new HouseholdError(`parked data in ${dir} cannot be read (${each.problem}), so it would not be in this backup: move that folder out of ${root} and run the export again`);
    if (!restoreName(each.restore)) throw new HouseholdError(`parked data in ${dir} has a name a backup does not take: rename it to plain letters, digits, dots and dashes, then run the export again`);
    // What a crash left beside its index as it was written (a temporary dotfile): gone first; under the parked store's
    // lock no one is writing one now.
    sweepTemporaries(join(dir, PARKED_INDEX), 0);
    copyParked(dir, join(into, each.restore), `parked data in ${dir}`, (path) => log(`skipped: ${shownName(join(dir, path))} (a dotfile, not Household's)`), tick);
    return each.restore;
  });
}

/** A parked entry being made: its record, and where its checked files are now (a folder, or single files by name). */
export interface Parking { entry: ParkedEntry; from: { dir: string } | { files: Record<string, string> } }

/**
 * The index a restore would write for `parking`, checked as a reader checks it (names, depths, counts, no two names
 * one file on any disk): what is parked can always be read back. Asked before anything is restored, so a refusal
 * changes nothing.
 */
export function planParked(archive: ParkedIndex["archive"], parkedAt: string, parking: readonly Parking[]): ParkedIndex {
  const index = parseParkedIndex(JSON.stringify({ archive, parkedAt, entries: parking.map(({ entry }) => entry) }));
  if (!index || JSON.stringify(index, null, 2).length + 1 > MAX_INDEX_BYTES) {
    throw new HouseholdError("not a Household backup this Household can restore: what it would park cannot be recorded (a name too long or with characters Household does not take, folders deeper than 16, more than 100000 files, two names that are one file on a case-insensitive disk, or more names than its record holds); nothing was restored");
  }
  return index;
}

/**
 * Writes the parked data `index` (from `planParked`) records, from `parking`, in a new restore folder named `restore` in
 * the state dir (or one of its own, when that name is taken): its files, then its index. Resolves to the folder.
 */
export function writeParked(stateDir: string, restore: string, index: ParkedIndex, parking: readonly Parking[], tick: () => void = () => {}): string {
  const root = parkedRoot(stateDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = freeName(root, restore);
  mkdirSync(dir, { mode: 0o700 });
  for (const { entry, from } of parking) {
    if ("dir" in from) {
      copyPlainTree(from.dir, join(dir, entry.name), "", undefined, tick);
      continue;
    }
    mkdirSync(join(dir, entry.name), { mode: 0o700 });
    for (const [name, path] of Object.entries(from.files)) {
      copyFileSync(path, join(dir, entry.name, name), constants.COPYFILE_EXCL);
      chmodSync(join(dir, entry.name, name), 0o600);
      tick();
    }
  }
  // Whole or not at all, whenever this dies: never an empty or partial record beside the files.
  if (!createWhole(join(dir, PARKED_INDEX), `${JSON.stringify(index, null, 2)}\n`)) throw new HouseholdError(`${join(dir, PARKED_INDEX)} is there already: nothing was parked over it`);
  return dir;
}

/**
 * Whether the state dir holds restore folder `restore` already with the same files as `from` (the same backup restored
 * again): asked in a restore's check phase, so its commit only copies.
 */
export const parkedAlready = (stateDir: string, restore: string, from: string): boolean => sameTree(from, join(parkedRoot(stateDir), restore));

/**
 * Parked restore folder `from` (checked already) placed in the state dir under its own name, or one of its own when that
 * is taken; nothing when `already` (`parkedAlready`, decided before). Resolves to where it is.
 */
export function carryIn(stateDir: string, restore: string, from: string, already: boolean, tick?: () => void): string {
  const root = parkedRoot(stateDir);
  if (already) return join(root, restore);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = freeName(root, restore);
  copyPlainTree(from, dir, "", undefined, tick);
  return dir;
}

/** Whether plain folders `a` and `b` hold the same files, compared a chunk at a time (a link or anything else: not the same). */
function sameTree(a: string, b: string): boolean {
  const info = lstatSync(b, { throwIfNoEntry: false });
  if (!info?.isDirectory()) return false;
  const names = readdirSync(a).sort();
  const others = readdirSync(b).sort();
  if (names.length !== others.length || names.some((name, at) => name !== others[at])) return false;
  return names.every((name) => {
    if (lstatSync(join(a, name)).isDirectory()) return lstatSync(join(b, name)).isDirectory() && sameTree(join(a, name), join(b, name));
    return sameFile(join(a, name), join(b, name));
  });
}

/**
 * `name` in `root`, or `name-2`, `name-3`… (cut short to stay a name a backup takes): the first that names nothing there
 * (lstat finds it whatever its case).
 */
function freeName(root: string, name: string): string {
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? "" : `-${n}`;
    const dir = join(root, `${name.slice(0, 128 - suffix.length).trimEnd()}${suffix}`);
    if (!lstatSync(dir, { throwIfNoEntry: false })) return dir;
  }
}

/** The parked store's lock (`withFileLock`): its routes, and an export's carry of it, take turns. */
export const parkedLock = (stateDir: string) => join(stateDir, "parked-store");

/** A parked entry as the web and `house parked` show it: what it is, where from, whether it can be restored here, and why not. */
export interface ParkedView {
  /** `<restore>/<entry>`: how it is named to restore or remove it. */
  id: string;
  label: string;
  reason: ParkedReason;
  data?: { id: string; version: number };
  files: number;
  archive: { created: string; household: string };
  parkedAt: string;
  /** Whether this Household can put it back where it is used (a contributor's data it now reads). */
  restorable: boolean;
  /** Why not, when it cannot. */
  why?: string;
}

/** Why parked `entry` cannot be restored by this Household (with `contributors`); none when it can. */
function notRestorable(entry: ParkedEntry, contributors: readonly DataContributor[]): string | undefined {
  if (!entry.data) return entry.name === "volumes" || entry.name === "skills"
    ? "homes and shared skills of bots and workspaces the restored Household does not have: only removed here (or taken by hand)"
    : "nothing in this Household uses it: only removed here";
  const contributor = contributors.find((each) => each.id === entry.data!.id);
  if (!contributor || contributor.data.kind !== "files") return "this Household has nothing that uses it: update Household, or remove it";
  if (entry.data.version > contributor.data.version) return "its data is newer than this Household reads: update Household";
  return undefined;
}

/** The parked data in the state dir, entry by entry, and the restore folders that cannot be read. */
export function listParked(stateDir: string, contributors: readonly DataContributor[]): { entries: ParkedView[]; unreadable: string[] } {
  const entries: ParkedView[] = [];
  const unreadable: string[] = [];
  for (const each of readParked(parkedRoot(stateDir))) {
    if ("problem" in each) { unreadable.push(`${each.restore}: ${each.problem}`); continue; }
    for (const entry of each.index.entries) {
      const why = notRestorable(entry, contributors);
      entries.push({ id: `${each.restore}/${entry.name}`, label: entry.label, reason: entry.reason, ...(entry.data ? { data: entry.data } : {}), files: entry.files.length, archive: each.index.archive, parkedAt: each.index.parkedAt, restorable: !why, ...(why ? { why } : {}) });
    }
  }
  return { entries, unreadable };
}

/** `<restore>/<entry>` checked segment by segment (never a path of anything else): its restore folder and its index. */
function parkedEntry(stateDir: string, id: string): { dir: string; restore: string; index: ParkedIndex; entry: ParkedEntry } {
  const [restore, name, ...more] = id.split("/");
  if (!restore || !name || more.length || !restoreName(restore) || !restoreName(name)) throw new HouseholdError(`no parked entry ${shownName(id)}: name it <folder>/<entry>, as \`house parked\` lists it`);
  const found = readParked(parkedRoot(stateDir)).find((each) => each.restore === restore);
  if (!found || "problem" in found) throw new HouseholdError(`no parked entry ${shownName(id)}`);
  const entry = found.index.entries.find((each) => each.name === name);
  if (!entry) throw new HouseholdError(`no parked entry ${shownName(id)}`);
  return { dir: join(parkedRoot(stateDir), restore), restore, index: found.index, entry };
}

/** Drops `entry` from its restore folder: its files, then its line in the index; the folder goes with its last entry. */
function dropEntry(dir: string, index: ParkedIndex, entry: ParkedEntry): void {
  const rest = index.entries.filter((each) => each !== entry);
  if (rest.length === 0) { rmSync(dir, { recursive: true, force: true }); return; }
  const temporary = join(dir, `.${PARKED_INDEX}.${process.pid}.tmp`);
  writeFileSync(temporary, `${JSON.stringify({ ...index, entries: rest }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, join(dir, PARKED_INDEX));
  rmSync(join(dir, entry.name), { recursive: true, force: true });
}

/** Removes parked entry `id` (`<restore>/<entry>`), the owner's explicit choice: its files are gone for good. */
export async function removeParked(stateDir: string, id: string): Promise<void> {
  await withFileLock(parkedLock(stateDir), async () => {
    const { dir, index, entry } = parkedEntry(stateDir, id);
    dropEntry(dir, index, entry);
  });
}

/**
 * Puts parked entry `id` back where its contributor (one of `contributors`, now able to read it) keeps it, beside the
 * config at `configFile`, for its keys among `keys`: each file checked as a restore checks it (a path it declares for
 * those keys, a plain file it accepts), into plain folders. Never over a file there, unless `force` (with Household
 * stopped: the caller's to say) moves that aside first. Then the entry is gone from the parked data. Resolves to what
 * it wrote.
 */
/**
 * How a running Household writes a contributor's files of its keys (P6.9: a store core keeps, its key's mutex): `write`
 * run holding what it must for `keys` (the contributor's, each with the account it was found for), refused (thrown in
 * words) when any of them changed since (household.yaml, a removal pending, a sign-in under way).
 */
export type ParkedWrites = (contributor: string, keys: readonly BackupKey[], write: () => Promise<void>, files: readonly ParkedFile[]) => Promise<void>;
/** A file a restore would write (its path in its contributor's folder, its key's name, its text): what is checked first. */
export interface ParkedFile { path: string; key?: string; content: string }

export async function restoreParked(stateDir: string, configFile: string, id: string, keys: readonly AgentKey[], contributors: readonly DataContributor[], { force = false, now = new Date(), writes }: { force?: boolean; now?: Date; writes?: ParkedWrites } = {}): Promise<string[]> {
  return withFileLock(parkedLock(stateDir), async () => {
    const { dir, index, entry } = parkedEntry(stateDir, id);
    const why = notRestorable(entry, contributors);
    if (why) throw new HouseholdError(`${entry.label} (${shownName(id)}) cannot be restored: ${why}`);
    const contributor = contributors.find((each) => each.id === entry.data!.id) as FilesContributor;
    const owned = contributor.keys(keys);
    const folder = join(dirname(configFile), contributor.folder);
    const files = entry.files.map((path) => {
      const file = declaredFile(contributor.data, path, owned);
      if (!file) throw new HouseholdError(`${contributor.data.label}: parked ${shownName(path)} is not a file it keeps for this Household's keys: not restored`);
      const content = readDataFile(contributor, join(dir, entry.name), file);
      assertDataDestination(contributor, folder, file);
      return { file, content, target: dataTarget(folder, file) };
    });
    // The parked store's lock, then (a running Household's) its keys' own, household.yaml and its records checked again
    // under them; what is in the way is looked at only there.
    const touched = [...new Map(files.flatMap(({ file }) => (file.key ? [[file.key.name, file.key] as const] : []))).values()];
    const write = async () => {
      const inTheWay = [...new Set(files.map(({ target }) => target))].filter((target) => lstatSync(target, { throwIfNoEntry: false }));
      if (inTheWay.length && !force) throw new HouseholdError(`in the way: ${inTheWay.join(", ")}. With Household stopped, \`house parked restore ${id} --force\` moves it aside first`);
      writeAll(inTheWay);
    };
    const writeAll = (inTheWay: string[]) => {
      // All or nothing: what is in the way moved aside, every file written; one that fails undoes what was done.
      const asides: { target: string; aside: string }[] = [];
      const written: string[] = [];
      /** The folders the restore made, outermost first: an undo removes only those (never one that was there). */
      const made: string[] = [];
      try {
        for (const target of inTheWay) {
          const base = `${target}.bak-${now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}`;
          let aside = base;
          for (let n = 2; lstatSync(aside, { throwIfNoEntry: false }); n++) aside = `${base}-${n}`;
          renameSync(target, aside);
          asides.push({ target, aside });
        }
        for (const { file, content } of files) {
          writeDataFile(folder, file, content, made);
          written.push(join(folder, file.path));
        }
      } catch (error) {
        // What it wrote, then the folders it made (innermost first; one something else went into stays), then what it
        // moved aside, back (one that cannot go back stays aside, never lost).
        for (const path of written) rmSync(path, { force: true });
        for (const path of [...made].reverse()) try { rmdirSync(path); } catch { /* not empty: not only the restore's */ }
        for (const { target, aside } of asides) try { renameSync(aside, target); } catch { /* something is there now: it stays aside */ }
        throw error;
      }
    };
    if (writes) await writes(contributor.id, touched, write, files.map(({ file, content }) => ({ path: file.path, ...(file.key ? { key: file.key.name } : {}), content })));
    else await write();
    dropEntry(dir, index, entry);
    return files.map(({ target }) => target);
  });
}
