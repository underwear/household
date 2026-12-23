import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shownName, validRelative } from "../core/backup-data";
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
export function copyParked(from: string, to: string, where: string, dotfile: (path: string) => void = () => {}): ParkedIndex {
  const copied = copyPlainTree(from, to, "", dotfile);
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
export function carryParked(stateDir: string, into: string, log: (line: string) => void = () => {}): string[] {
  const root = parkedRoot(stateDir);
  const restores = readParked(root);
  if (restores.length === 0) return [];
  mkdirSync(into, { mode: 0o700 });
  return restores.map((each) => {
    const dir = join(root, each.restore);
    if ("problem" in each) throw new HouseholdError(`parked data in ${dir} cannot be read (${each.problem}), so it would not be in this backup: move that folder out of ${root} and run the export again`);
    if (!restoreName(each.restore)) throw new HouseholdError(`parked data in ${dir} has a name a backup does not take: rename it to plain letters, digits, dots and dashes, then run the export again`);
    copyParked(dir, join(into, each.restore), `parked data in ${dir}`, (path) => log(`skipped: ${shownName(join(dir, path))} (a dotfile, not Household's)`));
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
export function writeParked(stateDir: string, restore: string, index: ParkedIndex, parking: readonly Parking[]): string {
  const root = parkedRoot(stateDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = freeName(root, restore);
  mkdirSync(dir, { mode: 0o700 });
  for (const { entry, from } of parking) {
    if ("dir" in from) {
      copyPlainTree(from.dir, join(dir, entry.name));
      continue;
    }
    mkdirSync(join(dir, entry.name), { mode: 0o700 });
    for (const [name, path] of Object.entries(from.files)) {
      copyFileSync(path, join(dir, entry.name, name), constants.COPYFILE_EXCL);
      chmodSync(join(dir, entry.name, name), 0o600);
    }
  }
  writeFileSync(join(dir, PARKED_INDEX), `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600, flag: "wx" });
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
export function carryIn(stateDir: string, restore: string, from: string, already: boolean): string {
  const root = parkedRoot(stateDir);
  if (already) return join(root, restore);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = freeName(root, restore);
  copyPlainTree(from, dir);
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
