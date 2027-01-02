import { randomBytes } from "node:crypto";
import { chmodSync, constants, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createWhole, sweepTemporaries, temporaryOf, withFileLock } from "../infra/file-lock";
import { assertDataDestination, byTarget, commitStaged, dataTarget, MAX_DATA_FILE, publishedAlready, readDataFile, stageTarget, type DataContributor, type FilesContributor, type TargetFiles } from "./backup-data";
import { z } from "zod";
import { syncFolder, writeNewSynced } from "../infra/durable-files";
import type { AgentKey } from "../core/keys";
import { declaredFile, keyOfPath, shownName, validRelative, type BackupKey } from "../core/backup-data";
import { HouseholdError } from "../core/errors";
import { copyPlainTree, sameFile } from "../infra/plain-tree";
import { indexedFiles, MAX_INDEX_BYTES, PARKED_INDEX, parkedRoot, parseParkedIndex, readParked, type ParkedEntry, type ParkedIndex, type ParkedReason, type ParkedRestore } from "../infra/parked-data";

/*
 * Parked data (infra/parked-data.ts) as backups and the owner meet it: carried on by an export as it is, parked by a
 * restore, and said by `house status` and `house doctor` until the owner takes it back or removes it.
 */

const REASONS: Record<ParkedReason, string> = {
  unknown: "this Household has nothing that uses it",
  newer: "its data is newer than this Household reads: update Household",
  unclaimed: "nothing in the restored Household names it",
};

/**
 * One line for an entry of restore folder `dir`: what it is, where it came from, and what it needs now, by this
 * Household's `contributors` (as `house parked` and the admin say it): a contributor's data this Household reads now
 * says how to put it back, whatever it was parked for (Household updated since, say); else why not.
 */
export function parkedLine(dir: string, index: ParkedIndex, entry: ParkedEntry, contributors: readonly DataContributor[], keys?: readonly AgentKey[]): string {
  const whose = entry.data ? ` (${entry.data.id} v${entry.data.version})` : "";
  const why = entry.data ? notRestorable(entry, contributors, keys, `${basename(dir)}/${entry.name}`, join(dir, entry.name)) : REASONS[entry.reason];
  const needs = why ?? `Household reads it now: put it back with \`house parked restore ${basename(dir)}/${entry.name}\``;
  return `parked: ${entry.label}${whose}, ${entry.files.length} file(s) from the backup made ${index.archive.created} by Household ${index.archive.household}, in ${join(dir, entry.name)}: ${needs}`;
}

/** A line of what is parked; `unreadable`: a folder that cannot be read, which an export refuses to leave out. */
export interface ParkedFinding { text: string; unreadable?: true }

/**
 * What `house status` and `house doctor` say of the parked data in the state dir, by this Household's `contributors`: one
 * per entry, and each folder that cannot be read.
 */
export function parkedFindings(stateDir: string, contributors: readonly DataContributor[], keys?: readonly AgentKey[]): ParkedFinding[] {
  const root = parkedRoot(stateDir);
  const unreadable = (dir: string, why: string): ParkedFinding => ({ text: `parked data in ${dir} cannot be read (${why}): an export refuses until it is fixed or moved out of ${root}`, unreadable: true });
  let restores;
  try { restores = readParked(root); } catch (error) { return [unreadable(root, (error as NodeJS.ErrnoException).code ?? "error")]; }
  return restores.flatMap((each): ParkedFinding[] => {
    const dir = join(root, each.restore);
    if ("problem" in each) return [unreadable(dir, each.problem)];
    if (!restoreName(each.restore)) return [unreadable(dir, "its name is not one a backup takes: rename it to plain letters, digits, dots and dashes")];
    return each.index.entries.map((entry) => ({ text: parkedLine(dir, each.index, entry, contributors, keys) }));
  });
}

/** `parkedFindings`, as lines. */
export const parkedLines = (stateDir: string, contributors: readonly DataContributor[], keys?: readonly AgentKey[]): string[] => parkedFindings(stateDir, contributors, keys).map((finding) => finding.text);

/** Whether `name` may name a restore folder: one plain segment (the manifest's `parked` takes no other). */
const restoreName = (name: string) => validRelative(name) && !name.includes("/");

/**
 * The restore folder `from` (an archive's, or the state dir's) copied into new folder `to` as it is, checked whole: a
 * plain tree (no link anywhere), an index Household reads, and exactly the files it lists (a dotfile, never Household's,
 * is left out and told to `dotfile`). Its index; `where` names it in the refusal.
 */
export function copyParked(from: string, to: string, where: string, dotfile: (path: string) => void = () => {}, tick?: () => void): ParkedIndex {
  // Each file with one name only, checked on the open file (H3): what is carried is the parked data's own.
  const copied = copyPlainTree(from, to, "", dotfile, tick, { singleLink: true });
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
  // The root checked first (a link or anything not a plain folder refuses below, nothing in it touched), then what a
  // crash cut off of a change of it finished: under the parked store's lock no one is changing it now.
  if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) { finishDrops(stateDir); recoverParkedRestore(stateDir); }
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
  return publishRestore(stateDir, restore, (dir) => {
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
  });
}

/**
 * A new restore folder in the state dir, named `restore` (or one of its own when that is taken), published whole (M7):
 * `fill` makes it (the folder it is given) inside a hidden box marked as a parking of Household's, then it takes its
 * name in one rename, so a cut-off restore never leaves a visible part of one that an export would refuse; a box a crash
 * left is removed by the next change of parked data (`finishDrops`). Resolves to where it is.
 */
function publishRestore(stateDir: string, restore: string, fill: (dir: string) => void): string {
  const root = parkedRoot(stateDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const box = join(root, `.${restore}.${randomBytes(4).toString("hex")}.parking`);
  mkdirSync(box, { mode: 0o700 });
  try {
    mark(box, { kind: "park", restore });
    fill(join(box, "restore"));
    const dir = freeName(root, restore);
    renameSync(join(box, "restore"), dir);
    syncFolder(root);
    return dir;
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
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
  if (already) return join(parkedRoot(stateDir), restore);
  return publishRestore(stateDir, restore, (dir) => { copyPlainTree(from, dir, "", undefined, tick); });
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

/**
 * A parked entry holding contributor `id`'s file `path` (M10): one this Household can restore (with `contributors` and
 * `keys`) first, else the first by name with why it can't (`why`); none when no entry that can be read holds it. What an
 * export says of a key's file that is not there; it never offers a restore that is refused.
 */
export function parkedCopyOf(stateDir: string, id: string, path: string, contributors: readonly DataContributor[], keys: readonly AgentKey[]): { entry: string; why?: string } | undefined {
  let restores: ParkedRestore[];
  try { restores = readParked(parkedRoot(stateDir)); } catch { return undefined; }
  const found = restores.flatMap((each) => ("problem" in each ? [] : each.index.entries.filter((one) => one.data?.id === id && one.files.includes(path)).map((one) => {
    const entry = `${each.restore}/${one.name}`;
    const why = notRestorable(one, contributors, keys, entry, join(parkedRoot(stateDir), each.restore, one.name));
    return why ? { entry, why } : { entry };
  })));
  return found.find((each) => !each.why) ?? found[0];
}

/**
 * Why an export can't carry the parked data as it is (minor 2): a parked sign-in of one of `contributors` (its data
 * this Household reads) with a file larger than a sign-in keeps, which no restore could take back. None when it can.
 */
export function oversizedParked(stateDir: string, contributors: readonly DataContributor[]): string | undefined {
  let restores: ParkedRestore[];
  try { restores = readParked(parkedRoot(stateDir)); } catch { return undefined; }
  for (const each of restores) {
    if ("problem" in each) continue;
    for (const entry of each.index.entries) {
      const contributor = entry.data && contributors.find((one) => one.id === entry.data!.id);
      if (!contributor || contributor.data.kind !== "files" || entry.data!.version > contributor.data.version) continue;
      const large = entry.files.find((path) => (lstatSync(join(parkedRoot(stateDir), each.restore, entry.name, path), { throwIfNoEntry: false })?.size ?? 0) > MAX_DATA_FILE);
      if (large) return `parked ${entry.label} ${each.restore}/${entry.name} holds ${shownName(large)}, larger than a sign-in keeps (1 MiB), so no restore could take it back: remove it (\`house parked remove ${each.restore}/${entry.name}\`), then export`;
    }
  }
  return undefined;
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

/**
 * Why parked `entry` (`<restore>/<entry>` is `id`) cannot be restored by this Household (with `contributors`, and its
 * `keys` when given); none when it can (Opus M1): the one check `house parked restore`, its list, the admin's
 * `restorable`, status, doctor and an export's refusal all use, so none of them ever offers a restore it refuses. With
 * keys: every file of the entry one its contributor keeps for them (a key missing, or of another account, refuses it
 * whole).
 */
export function notRestorable(entry: ParkedEntry, contributors: readonly DataContributor[], keys?: readonly AgentKey[], id?: string, from?: string): string | undefined {
  if (!entry.data) return entry.name === "volumes" || entry.name === "skills"
    ? "homes and shared skills of bots and workspaces the restored Household does not have: only removed here (or taken by hand)"
    : "nothing in this Household uses it: only removed here";
  const contributor = contributors.find((each) => each.id === entry.data!.id);
  if (!contributor || contributor.data.kind !== "files") return "this Household has nothing that uses it: update Household, or remove it";
  if (entry.data.version > contributor.data.version) return "its data is newer than this Household reads: update Household";
  if (keys) {
    const owned = contributor.keys(keys);
    for (const path of entry.files) {
      if (declaredFile(contributor.data, path, owned)) continue;
      const key = keyOfPath(contributor.data, path);
      const remove = id === undefined ? "remove the entry" : `remove the entry (\`house parked remove ${id}\`)`;
      return key === undefined
        ? `it holds ${shownName(path)}, not a file ${contributor.data.label} keeps for this Household's keys: ${remove}`
        : `it holds key ${shownName(key)}'s sign-in, and this Household has no such key of that account (an entry is restored whole or not at all): add that key again, or ${remove}`;
    }
    // `from` (the entry's folder): each file read as the restore reads it (minor 1, 2): of the account its key names now,
    // a plain file it accepts, at most what a sign-in keeps.
    if (from !== undefined && contributor.data.kind === "files") {
      for (const path of entry.files) {
        const file = declaredFile(contributor.data, path, owned)!;
        try { readDataFile(contributor as FilesContributor, from, file); } catch (error) {
          const remove = id === undefined ? "remove the entry" : `remove the entry (\`house parked remove ${id}\`)`;
          return `${(error as Error).message}: sign that key in again, or ${remove}`;
        }
      }
    }
  }
  return undefined;
}

/** The parked data in the state dir, entry by entry, and the restore folders that cannot be read. */
export function listParked(stateDir: string, contributors: readonly DataContributor[], keys?: readonly AgentKey[]): { entries: ParkedView[]; unreadable: string[] } {
  const entries: ParkedView[] = [];
  const unreadable: string[] = [];
  for (const each of readParked(parkedRoot(stateDir))) {
    if ("problem" in each) { unreadable.push(`${each.restore}: ${each.problem}`); continue; }
    for (const entry of each.index.entries) {
      const why = notRestorable(entry, contributors, keys, `${each.restore}/${entry.name}`, join(parkedRoot(stateDir), each.restore, entry.name));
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

/**
 * What marks a folder as Household's own in a change of the parked data under way (H1): a drop (an entry's folder, or a
 * whole restore folder) or a parking (the box a new restore folder is made in). Only a hidden folder holding it, naming
 * that very restore and entry, is ever removed as a leftover: a name alone never is.
 */
const MARKER = ".household-parked-change";
interface Mark { kind: "drop" | "park"; restore: string; entry?: string }
function mark(dir: string, what: Mark): void {
  const path = join(dir, MARKER);
  if (marked(dir, what)) return;
  rmSync(path, { force: true });
  writeNewSynced(path, JSON.stringify(what));
}
/** The mark in `dir`, a plain folder on `dev` (the folder it is in: a rename made it); none when there is none it can read. */
function markOf(dir: string, dev?: number): Mark | undefined {
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info?.isDirectory() || (dev !== undefined && info.dev !== dev)) return undefined;
  const file = lstatSync(join(dir, MARKER), { throwIfNoEntry: false });
  if (!file?.isFile() || file.nlink !== 1 || file.size > 4096) return undefined;
  try {
    const there = JSON.parse(readFileSync(join(dir, MARKER), "utf8")) as Partial<Mark>;
    return (there.kind === "drop" || there.kind === "park") && typeof there.restore === "string" && (there.entry === undefined || typeof there.entry === "string") ? there as Mark : undefined;
  } catch { return undefined; }
}
/** Whether `dir` is a plain folder on `dev` holding the mark `what`. */
function marked(dir: string, what: Mark, dev?: number): boolean {
  const there = markOf(dir, dev);
  return there !== undefined && there.kind === what.kind && there.restore === what.restore && (there.entry ?? null) === (what.entry ?? null);
}

/** A hidden name an entry's folder takes while it is dropped: never listed, never carried, never anything there (random). */
const droppingName = (name: string) => `.${name}.${randomBytes(4).toString("hex")}.dropping`;
/** The hidden name a whole restore folder takes while it is dropped (its last entry's drop). */
const droppingFolder = (restore: string) => `.${restore}.${randomBytes(4).toString("hex")}.dropping`;

/** Writes restore folder `dir`'s index whole and on disk: a temporary file beside it (exclusive, synced), renamed over it, the folder synced. */
function writeIndex(dir: string, index: ParkedIndex): void {
  const temporary = temporaryOf(join(dir, PARKED_INDEX), "tmp");
  try {
    writeNewSynced(temporary, `${JSON.stringify(index, null, 2)}\n`);
    renameSync(temporary, join(dir, PARKED_INDEX));
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  syncFolder(dir);
}

/**
 * Drops `entry` from its restore folder. Each step leaves a folder a reader takes whole, whenever it is cut off: the
 * entry's folder takes a hidden name, then the index without it is written, then the hidden folder goes
 * (`finishDrops` finishes one cut off between). The restore folder goes with its last entry, under a hidden name first.
 */
function dropEntry(dir: string, index: ParkedIndex, entry: ParkedEntry): void {
  const rest = index.entries.filter((each) => each !== entry);
  if (rest.length === 0) {
    const hidden = join(dirname(dir), droppingFolder(basename(dir)));
    mark(dir, { kind: "drop", restore: basename(dir) });
    renameSync(dir, hidden);
    syncFolder(dirname(dir));
    rmSync(hidden, { recursive: true, force: true });
    return;
  }
  // Only the folder it moved, under a name of its own, goes (minor 9): never anything by a name alone.
  let hidden: string | undefined;
  if (lstatSync(join(dir, entry.name), { throwIfNoEntry: false })?.isDirectory()) {
    hidden = join(dir, droppingName(entry.name));
    mark(join(dir, entry.name), { kind: "drop", restore: basename(dir), entry: entry.name });
    renameSync(join(dir, entry.name), hidden);
    syncFolder(dir);
  }
  writeIndex(dir, { ...index, entries: rest });
  if (hidden) rmSync(hidden, { recursive: true, force: true });
}

/**
 * Finishes the changes of the parked data a crash cut off (`dropEntry`, `publishRestore`), under the parked store's lock,
 * in a parked root that is a plain folder only (H1: checked before anything in it is looked at; a link or anything else
 * is left for the caller to refuse). Only what holds Household's mark naming it is touched: a restore folder being
 * dropped whole goes; an entry whose folder took its hidden name is dropped from its index (and its folder goes); a box a
 * parking left goes; a mark left in a folder still in place goes. A hidden name without the mark is left as it is.
 */
export function finishDrops(stateDir: string): void {
  const root = parkedRoot(stateDir);
  const rootInfo = lstatSync(root, { throwIfNoEntry: false });
  if (!rootInfo?.isDirectory()) return;
  for (const name of readdirSync(root)) {
    const drop = /^\.(.+)\.[0-9a-f]{8}\.dropping$/.exec(name);
    const park = /^\.(.+)\.[0-9a-f]{8}\.parking$/.exec(name);
    if ((drop && marked(join(root, name), { kind: "drop", restore: drop[1]! }, rootInfo.dev)) || (park && marked(join(root, name), { kind: "park", restore: park[1]! }, rootInfo.dev))) {
      rmSync(join(root, name), { recursive: true, force: true });
    }
  }
  for (const each of readParked(root)) {
    if ("problem" in each) continue;
    const dir = join(root, each.restore);
    const dev = lstatSync(dir).dev;
    // A whole-folder drop cut off before its rename: the mark goes, the folder stays.
    if (marked(dir, { kind: "drop", restore: each.restore })) rmSync(join(dir, MARKER), { force: true });
    let index = each.index;
    // A drop cut off before its rename: the mark goes, the entry stays.
    for (const entry of index.entries) if (marked(join(dir, entry.name), { kind: "drop", restore: each.restore, entry: entry.name })) rmSync(join(dir, entry.name, MARKER), { force: true });
    for (const hidden of readdirSync(dir)) {
      if (!/^\..+\.dropping$/.test(hidden)) continue;
      // Whose drop it is, by its mark alone (its name is only where a drop puts it).
      const there = markOf(join(dir, hidden), dev);
      const name = there?.kind === "drop" && there.restore === each.restore ? there.entry : undefined;
      if (name === undefined) continue;
      const listed = index.entries.find((entry) => entry.name === name);
      if (listed && !lstatSync(join(dir, name), { throwIfNoEntry: false })) {
        const rest = index.entries.filter((entry) => entry !== listed);
        if (rest.length === 0) { dropEntry(dir, index, listed); break; }
        writeIndex(dir, { ...index, entries: rest });
        index = { ...index, entries: rest };
      }
      rmSync(join(dir, hidden), { recursive: true, force: true });
    }
  }
}

/** A step of a parked restore, journaled before it is taken. */
const journalStep = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("aside"), target: z.string().min(1), aside: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("staged"), path: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("publish"), path: z.string().min(1), dev: z.number(), ino: z.number() }).strict(),
]);
const journalSchema = z.object({ entry: z.string().min(1), complete: z.literal(true).optional(), steps: z.array(journalStep) }).strict();
type JournalStep = z.infer<typeof journalStep>;
/** Where a parked restore under way keeps its journal: hidden in the parked root, one at a time (the parked store's lock). */
const journalFile = (stateDir: string) => join(parkedRoot(stateDir), ".restoring.json");

/** A parked restore's journal (M3): each step written, on disk, before it is taken. */
class RestoreJournal {
  readonly steps: JournalStep[] = [];
  private done = false;
  constructor(private readonly stateDir: string, private readonly entry: string, { existing = false }: { existing?: boolean } = {}) {
    if (!existing) this.write();
  }
  add(step: JournalStep): void { this.steps.push(step); this.write(); }
  complete(): void { this.done = true; this.write(); }
  remove(): void { rmSync(journalFile(this.stateDir), { force: true }); syncFolder(parkedRoot(this.stateDir)); }
  private write(): void {
    const path = journalFile(this.stateDir);
    const temporary = temporaryOf(path, "tmp");
    try {
      writeNewSynced(temporary, JSON.stringify({ entry: this.entry, ...(this.done ? { complete: true } : {}), steps: this.steps }));
      renameSync(temporary, path);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    syncFolder(parkedRoot(this.stateDir));
  }
}

/** Undoes `steps`, last first: what it published (only while it is still that entry), what it staged, what it moved aside back. */
function rollBack(steps: readonly JournalStep[]): void {
  for (const step of [...steps].reverse()) {
    if (step.kind === "publish") {
      const info = lstatSync(step.path, { throwIfNoEntry: false });
      if (info && info.dev === step.dev && info.ino === step.ino) rmSync(step.path, { recursive: true, force: true });
    } else if (step.kind === "staged") {
      rmSync(step.path, { recursive: true, force: true });
    } else if (lstatSync(step.aside, { throwIfNoEntry: false }) && !lstatSync(step.target, { throwIfNoEntry: false })) {
      renameSync(step.aside, step.target);
    }
  }
}

/** A daemon's start: a parked restore a crash cut off settled (`recoverParkedRestore`), under the parked store's lock; none left, nothing taken. */
export async function settleParkedRestore(stateDir: string): Promise<void> {
  // A parked root that is not a plain folder is looked at no further (M-A): status, doctor and an export say it.
  if (!lstatSync(parkedRoot(stateDir), { throwIfNoEntry: false })?.isDirectory() || !lstatSync(journalFile(stateDir), { throwIfNoEntry: false })) return;
  await withFileLock(parkedLock(stateDir), async () => recoverParkedRestore(stateDir), 30_000);
}

/**
 * Settles a parked restore a crash cut off (M3), under the parked store's lock: one whose every key was in place has its
 * entry dropped; any other is undone whole (what it published, staged and moved aside), so no reader or start ever uses
 * part of an entry. Called by every change of parked data and at the daemon's start. A journal that cannot be read is
 * left, said (nothing is guessed).
 */
export function recoverParkedRestore(stateDir: string): void {
  const path = journalFile(stateDir);
  if (!lstatSync(parkedRoot(stateDir), { throwIfNoEntry: false })?.isDirectory() || !lstatSync(path, { throwIfNoEntry: false })) return;
  let journal: z.infer<typeof journalSchema>;
  try {
    const parsed = journalSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed.success) throw new Error("not a journal Household writes");
    journal = parsed.data;
  } catch (error) {
    throw new HouseholdError(`${path} (a parked restore cut off) cannot be read (${(error as Error).message}): look at what it names, then move it out of ${parkedRoot(stateDir)}`);
  }
  if (journal.complete) {
    try { const { dir, index, entry } = parkedEntry(stateDir, journal.entry); dropEntry(dir, index, entry); } catch { /* dropped already */ }
  } else rollBack(journal.steps);
  rmSync(path, { force: true });
  syncFolder(parkedRoot(stateDir));
}

/** Removes parked entry `id` (`<restore>/<entry>`), the owner's explicit choice: its files are gone for good. */
export async function removeParked(stateDir: string, id: string): Promise<void> {
  await withFileLock(parkedLock(stateDir), async () => {
    finishDrops(stateDir);
    recoverParkedRestore(stateDir);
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
    finishDrops(stateDir);
    recoverParkedRestore(stateDir);
    const { dir, index, entry } = parkedEntry(stateDir, id);
    // All or nothing: an entry is restored whole, never only the keys this Household has (its index never shrinks).
    const why = notRestorable(entry, contributors, keys, id);
    if (why) throw new HouseholdError(`${entry.label} (${shownName(id)}) cannot be restored, so nothing was: ${why}`);
    const contributor = contributors.find((each) => each.id === entry.data!.id) as FilesContributor;
    const owned = contributor.keys(keys);
    const folder = join(dirname(configFile), contributor.folder);
    const files = entry.files.map((path) => {
      const file = declaredFile(contributor.data, path, owned)!;
      const content = readDataFile(contributor, join(dir, entry.name), file);
      assertDataDestination(contributor, folder, file);
      return { file, content, target: dataTarget(folder, file) };
    });
    // The parked store's lock, then (a running Household's) its keys' own, household.yaml and its records checked again
    // under them; what is in the way is looked at only there.
    const touched = [...new Map(files.flatMap(({ file }) => (file.key ? [[file.key.name, file.key] as const] : []))).values()];
    const targets = byTarget(files);
    const write = async () => {
      // What holds exactly what it would be restored with already is done (one cut off after it published, before the
      // entry was dropped): never in the way, never written again.
      const pending = targets.filter((target) => !publishedAlready(folder, target));
      const blocked = pending.filter(({ aside }) => lstatSync(join(folder, aside), { throwIfNoEntry: false }));
      const inTheWay = blocked.map(({ aside }) => join(folder, aside));
      if (inTheWay.length && !force) {
        // Named by key where it has one: the entry is restored whole or not at all, so one key in the way stops every key.
        const named = blocked.map(({ aside, files: each }) => { const key = each[0]?.file.key?.name; return key === undefined ? join(folder, aside) : `key ${key} (${join(folder, aside)})`; });
        throw new HouseholdError(`in the way: ${named.join(", ")}; an entry is restored whole or not at all, so nothing was restored. With Household stopped, \`house parked restore ${id} --force\` moves it aside first (if it is this entry put back already and renewed since, \`house parked remove ${id}\` drops the parked copy instead)`);
      }
      writeAll(inTheWay, pending);
    };
    const writeAll = (inTheWay: string[], pending: TargetFiles[]) => {
      // All or nothing across the entry's keys (M3): each step journaled before it is taken, so an exception undoes it
      // here and a crash is undone by the next start or change of parked data (`recoverParkedRestore`); the journal says
      // complete only once every key is in place.
      const journal = new RestoreJournal(stateDir, id);
      /** The folders the restore made, outermost first: an undo removes only those (never one that was there). */
      const made: string[] = [];
      try {
        for (const target of inTheWay) {
          const base = `${target}.bak-${now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}`;
          let aside = base;
          for (let n = 2; lstatSync(aside, { throwIfNoEntry: false }); n++) aside = `${base}-${n}`;
          journal.add({ kind: "aside", target, aside });
          renameSync(target, aside);
          syncFolder(dirname(target));
        }
        const staged = pending.flatMap((target) => stageTarget(folder, target, made, (path) => journal.add({ kind: "staged", path })));
        for (const each of staged) {
          journal.add({ kind: "publish", path: each.path, dev: each.dev, ino: each.ino });
          commitStaged(each);
          syncFolder(dirname(each.path));
        }
        journal.complete();
      } catch (error) {
        // What it published, what it staged, then the folders it made (innermost first; one something else went into
        // stays), then what it moved aside, back (one that cannot go back stays aside, never lost).
        rollBack(journal.steps);
        for (const path of [...made].reverse()) try { rmdirSync(path); } catch { /* not empty: not only the restore's */ }
        journal.remove();
        throw error;
      }
    };
    if (writes) await writes(contributor.id, touched, write, files.map(({ file, content }) => ({ path: file.path, ...(file.key ? { key: file.key.name } : {}), content })));
    else await write();
    dropEntry(dir, index, entry);
    new RestoreJournal(stateDir, id, { existing: true }).remove();
    return files.map(({ target }) => target);
  });
}
