import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HouseholdError } from "../core/errors";
import { copyPlainTree } from "../infra/plain-tree";
import { indexedFiles, PARKED_INDEX, parkedRoot, parseParkedIndex, readParked, type ParkedEntry, type ParkedIndex, type ParkedReason } from "../infra/parked-data";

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

/** What `house status` and `house doctor` say of the parked data in the state dir: one line per entry, and what cannot be read. */
export function parkedLines(stateDir: string): string[] {
  const root = parkedRoot(stateDir);
  let restores;
  try { restores = readParked(root); } catch (error) { return [`parked data in ${root} cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"})`]; }
  return restores.flatMap((each) => "problem" in each
    ? [`parked data in ${join(root, each.restore)} cannot be read: ${each.problem}`]
    : each.index.entries.map((entry) => parkedLine(join(root, each.restore), each.index, entry)));
}

/**
 * The restore folder `from` (an archive's, or the state dir's) copied into new folder `to` as it is, checked whole: a
 * plain tree (no link anywhere), an index Household reads, and exactly the files it lists. Its index; `where` names it
 * in the refusal.
 */
export function copyParked(from: string, to: string, where: string): ParkedIndex {
  const copied = copyPlainTree(from, to);
  const index = copied.includes(PARKED_INDEX) ? parseParkedIndex(readFileSync(join(to, PARKED_INDEX), "utf8")) : undefined;
  const listed = index ? indexedFiles(index) : [];
  if (!index || listed.length !== copied.length || !listed.every((file) => copied.includes(file))) {
    throw new HouseholdError(`${where} is not parked data as Household writes it (its ${PARKED_INDEX} and the files it lists)`);
  }
  return index;
}

/**
 * An export's: the parked data in the state dir, each restore folder copied into `into` as it is (checked whole). One that
 * cannot be read refuses the export: it would be dropped from this backup. Resolves to the folders, by name.
 */
export function carryParked(stateDir: string, into: string): string[] {
  const root = parkedRoot(stateDir);
  const restores = readParked(root);
  if (restores.length === 0) return [];
  mkdirSync(into, { mode: 0o700 });
  return restores.map((each) => {
    if ("problem" in each) throw new HouseholdError(`parked data in ${join(root, each.restore)} cannot be read (${each.problem}), so it would not be in this backup: move that folder out of ${root} and run the export again`);
    copyParked(join(root, each.restore), join(into, each.restore), `parked data in ${join(root, each.restore)}`);
    return each.restore;
  });
}

/** A parked entry being made: its record, and where its checked files are now (a folder, or single files by name). */
export interface Parking { entry: ParkedEntry; from: { dir: string } | { files: Record<string, string> } }

/**
 * Parks `parking` in the state dir, in a new restore folder named `restore` (or that with a suffix, when a folder of that
 * name, in any case, is there already): its files, then its index. Resolves to the folder.
 */
export function park(stateDir: string, restore: string, archive: ParkedIndex["archive"], parkedAt: string, parking: readonly Parking[]): { dir: string; index: ParkedIndex } {
  // Checked as a reader checks it, before anything is written: what is parked can always be read back.
  const index = parseParkedIndex(JSON.stringify({ archive, parkedAt, entries: parking.map(({ entry }) => entry) }));
  if (!index) throw new HouseholdError("what this restore would park is not something Household can record: nothing was parked");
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
  return { dir, index };
}

/** Parked restore folder `from` (checked already) placed in the state dir under its own name, or that with a suffix. */
export function carryIn(stateDir: string, restore: string, from: string): string {
  const root = parkedRoot(stateDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = freeName(root, restore);
  copyPlainTree(from, dir);
  return dir;
}

/** `name` in `root`, or `name-2`, `name-3`…: the first that names nothing there (lstat finds it whatever its case). */
function freeName(root: string, name: string): string {
  for (let n = 1; ; n++) {
    const dir = join(root, n === 1 ? name : `${name}-${n}`);
    if (!lstatSync(dir, { throwIfNoEntry: false })) return dir;
  }
}
