import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { HouseholdError } from "../core/errors";
import { approvalRunFile } from "../infra/approval-store";
import { bumpConfigCount, preflightConfigCount, preflightRecoveryCount } from "../infra/config-count";
import { writeWhole } from "../infra/file-lock";
import { syncFolder } from "../infra/durable-files";
import { copyChecked, PAIR, readProof, sha256File, type PairEntry } from "../infra/pair-snapshot";
import type { Paths } from "../infra/paths";
import { readRestoreMarker, removeRestoreMarker, restoreMarkerFile, writeRestoreMarker, type RestoreMarker } from "../infra/restore-marker";
import { backupsDir, backupStamp, parseBackupName, pairedBackupBeforeRestore, sweepBackups, type PruneStep } from "./migrations";

/*
 * `house migrate restore` (pairs-design-v3.md §4), with the daemon stopped and its lock held throughout (the caller's):
 * a restore installs one verified pair, both files (or the database alone, `--database-only`), never one of a backup
 * beside the other of now. First the current pair is backed up the same way (`pre-restore-<time>`, the approval lineage
 * with it); then a marker names what is installed, and where, before anything changes; each file is installed from a
 * private copy beside it, checked, renamed into place (or removed, where the backup has none); the lineage is reset; the
 * marker goes last. Cut off anywhere between, the marker keeps everything else from running until the restore is run
 * again (the same backup, mode and destinations: it installs the same pair again) or abandoned (the marker is rewritten
 * to name the pre-restore pair, which is then installed the same way, lineage and all). Both can be cut off and run again.
 */

type RestorePaths = Pick<Paths, "configFile" | "database" | "stateDir">;

/** Where a restore is cut off in a test, each after its step. */
export type RestoreStep = "pre-restore-partial" | "pre-restore" | "marker" | "abandon-marker" | "config-copying" | "config-temp" | "config-count" | "config" | "database-copying" | "database-temp" | "sidecars" | "database" | "lineage" | "done";

export interface RestoreDeps {
  paths: RestorePaths;
  now?: () => Date;
  /** Told after each step (tests). */
  step?: (name: RestoreStep) => void;
  /** Told around each backup the pre-restore copy prunes (tests). */
  pruneStep?: PruneStep;
}

/** What a backup's restore installs: each file's digest or its absence (no config: `--database-only`), and from where. */
interface Plan {
  name: string;
  dir: string;
  config?: PairEntry;
  database: PairEntry;
  lineage?: PairEntry;
  /** An older Household's backup: no proof it was taken as a pair. */
  unverified: boolean;
}

const SIDECARS = ["-wal", "-shm", "-journal"];

/** The resolved destinations: a config that is a link refused (a restore replaces the file itself). */
function destinations(paths: RestorePaths): { config: string; database: string } {
  for (const [what, path] of [["config", paths.configFile], ["database", paths.database]] as const) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new HouseholdError(`the ${what} ${path} is a link: a restore replaces the file itself, so it is refused here; put the file in its place (or point HOUSEHOLD_CONFIG_DIR at its folder), then restore`);
    }
  }
  mkdirSync(dirname(paths.configFile), { recursive: true });
  return { config: join(realpathSync(dirname(paths.configFile)), basename(paths.configFile)), database: join(realpathSync(dirname(paths.database)), basename(paths.database)) };
}

const sameEntry = (a: PairEntry | undefined, b: PairEntry | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * What restoring backup `name` installs, every file checked now: a paired backup holds exactly what its proof lists,
 * each matching its digest (anything else refuses, whatever the mode); an older Household's holds both files (restored,
 * unverified), or the database alone (only with `databaseOnly`); nothing else.
 */
function planOf(paths: RestorePaths, name: string, databaseOnly: boolean): Plan {
  const parsed = parseBackupName(name);
  const dir = join(backupsDir(paths), name);
  if (!parsed || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new HouseholdError(`no migration backup '${name}' (${dir}; house migrate backups lists them)`);
  const files = readdirSync(dir).sort();
  const refuse = (why: string) => new HouseholdError(`migration backup ${name} (${dir}) ${why}`);
  if (parsed.family === "paired") {
    const proof = readProof(dir);
    if (proof === undefined) throw refuse("has no pair.json: it is not a whole backup");
    if ("unreadable" in proof) throw refuse(`has a pair.json that cannot be read (${proof.unreadable})`);
    const entries: [string, PairEntry | undefined][] = [[PAIR.config, proof.config], [PAIR.database, proof.database], [PAIR.lineage, proof.lineage]];
    const expected = [PAIR.proof, ...entries.filter(([, entry]) => entry !== undefined && "sha256" in entry).map(([file]) => file)].sort();
    if (files.join("\n") !== expected.join("\n")) throw refuse(`does not hold what its pair.json lists (it holds ${files.join(", ") || "nothing"})`);
    for (const [file, entry] of entries) {
      if (entry && "sha256" in entry && sha256File(join(dir, file)) !== entry.sha256) throw refuse(`has a ${file} that changed since it was taken`);
    }
    if (databaseOnly && "absent" in proof.database) throw refuse("holds no database");
    // A pre-restore pair says what the approval lineage was, there or not: what its abandon puts back.
    if (parsed.kind === "pre-restore" && proof.lineage === undefined) throw refuse("does not say what the approval lineage was");
    return { name, dir, ...(databaseOnly ? {} : { config: proof.config }), database: proof.database, ...(proof.lineage ? { lineage: proof.lineage } : {}), unverified: false };
  }
  // An older Household's: no proof, so only the two files it ever held.
  const extra = files.filter((file) => file !== PAIR.config && file !== PAIR.database);
  if (extra.length) throw refuse(`holds ${extra.join(", ")}, which an older Household's migration backup never did`);
  const has = (file: string) => files.includes(file);
  if (!has(PAIR.database)) throw refuse(has(PAIR.config) ? "holds the config alone, with no database to go with it" : "is empty");
  if (!has(PAIR.config) && !databaseOnly) {
    throw refuse("holds only the database (an older Household's copy before a plugin upgrade); your config would stay as it is now, so a workspace or bot deleted and made again since then would see the old one's data (accounts, history). Run `house migrate restore " + name + " --database-only` to do it anyway");
  }
  const digest = (file: string): PairEntry => ({ sha256: sha256File(join(dir, file)) });
  return { name, dir, ...(databaseOnly ? {} : { config: digest(PAIR.config) }), database: digest(PAIR.database), unverified: true };
}

/** The private copy of a file being installed: beside its destination, never under a name anything reads. */
const temporaryOf = (destination: string) => join(dirname(destination), `.${basename(destination)}.restore-${randomBytes(8).toString("hex")}`);
const TEMPORARY = (destination: string) => new RegExp(`^\\.${basename(destination).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.restore-[0-9a-f]{16}$`);

/**
 * Removes the private copies a restore cut off left beside the config and the database: only where none runs (under the
 * daemon's lock, with no restore marked: a start, or a restore or abandon before it installs).
 */
export function sweepRestoreTemporaries(paths: Pick<Paths, "configFile" | "database">): void {
  for (const destination of [paths.configFile, paths.database]) {
    let names: string[];
    try { names = readdirSync(dirname(destination)); } catch { continue; }
    const pattern = TEMPORARY(destination);
    for (const name of names.filter((each) => pattern.test(each))) rmSync(join(dirname(destination), name), { force: true });
  }
}

/** Copies `source` into a new private file beside `destination` (600 from its first byte), checked against `sha256`. */
function checkedCopy(source: string, destination: string, sha256: string, chunk?: () => void): string {
  const temporary = temporaryOf(destination);
  copyChecked(source, temporary, sha256, chunk);
  return temporary;
}

/** A refusal once the marker is written: what is not finished, where its mark is, and what can be run. */
function notFinished(stateDir: string, marker: RestoreMarker, why: string): HouseholdError {
  const verbs = marker.lineage === "restore" ? "fix that, then run `house migrate restore --abandon` again" : `fix that, then run \`house migrate restore ${marker.backup}${marker.mode === "database-only" ? " --database-only" : ""}\` again, or \`house migrate restore --abandon\` to put back what was there before (${marker.pre})`;
  return new HouseholdError(`${why}: the ${marker.lineage === "restore" ? "abandon" : "restore"} is not finished (${restoreMarkerFile(stateDir)}); ${verbs}`);
}

/**
 * The plan of `marker`'s backup, checked against what the marker bound when it began; refused (the marker kept) otherwise,
 * said with what can be run as the marker on disk stands (`onDisk`: the one there now, when `marker` is only proposed).
 */
function boundPlan(paths: RestorePaths, marker: RestoreMarker, onDisk: RestoreMarker = marker): Plan {
  let plan: Plan;
  try { plan = planOf(paths, marker.backup, marker.mode === "database-only"); } catch (error) {
    throw notFinished(paths.stateDir, onDisk, (error as Error).message);
  }
  const changed = !sameEntry(plan.config, marker.digests.config) || !sameEntry(plan.database, marker.digests.database)
    || (marker.lineage === "restore" && !sameEntry(plan.lineage, marker.preDigests.lineage));
  if (changed) throw notFinished(paths.stateDir, onDisk, `migration backup ${marker.backup} (${plan.dir}) is not what it was when the restore began`);
  return plan;
}

/**
 * Installs the pair `marker` names, after checking it again against the marker (a backup changed since the restore began
 * refuses): the config (in `pair` mode) and the database each from a checked private copy (600) renamed into place, or
 * removed where the backup has none; the database's side files go before its file is replaced (they belong to the
 * database it replaces). Then the approval lineage (reset, or put back from the pre-restore pair as it was, its very
 * bytes), and the marker last.
 */
function installPair(deps: RestoreDeps, marker: RestoreMarker): Plan {
  const { paths, step = () => {} } = deps;
  const plan = boundPlan(paths, marker);
  if (marker.mode === "pair") {
    const entry = plan.config!;
    if ("sha256" in entry) {
      const temporary = checkedCopy(join(plan.dir, PAIR.config), marker.config, entry.sha256, () => step("config-copying"));
      step("config-temp");
      bumpConfigCount(marker.config);
      step("config-count");
      renameSync(temporary, marker.config);
    } else {
      bumpConfigCount(marker.config);
      step("config-count");
      rmSync(marker.config, { force: true });
    }
    // The rename (or removal) on disk before the restore is taken as done (Opus m4).
    syncFolder(dirname(marker.config));
    step("config");
  }
  if ("sha256" in plan.database) {
    const temporary = checkedCopy(join(plan.dir, PAIR.database), marker.database, plan.database.sha256, () => step("database-copying"));
    step("database-temp");
    for (const suffix of SIDECARS) rmSync(`${marker.database}${suffix}`, { force: true });
    step("sidecars");
    renameSync(temporary, marker.database);
  } else {
    for (const suffix of SIDECARS) rmSync(`${marker.database}${suffix}`, { force: true });
    step("sidecars");
    rmSync(marker.database, { force: true });
  }
  syncFolder(dirname(marker.database));
  step("database");
  const run = approvalRunFile(paths.stateDir);
  if (marker.lineage === "restore" && plan.lineage && "sha256" in plan.lineage) {
    const bytes = readFileSync(join(plan.dir, PAIR.lineage));
    if (createHash("sha256").update(bytes).digest("hex") !== plan.lineage.sha256) throw notFinished(paths.stateDir, marker, `the approval lineage in ${plan.dir} changed since it was checked`);
    writeWhole(run, bytes);
  } else rmSync(run, { force: true });
  step("lineage");
  removeRestoreMarker(paths.stateDir);
  step("done");
  return plan;
}

/** What to do by hand when the marker cannot be read: Household does not guess which pair it was installing. */
const byHand = (stateDir: string) => `Household does not guess: put back by hand household.yaml and household.db from the pre-restore-* backup in ${join(stateDir, "backups")} made just before the restore (house migrate backups lists them, with their times), remove household.db-wal, household.db-shm and household.db-journal beside the database, then remove ${restoreMarkerFile(stateDir)}`;

/** The marker as a restore must find it to go on (none, or one it can read); unreadable refuses, naming it. */
function markerNow(stateDir: string): RestoreMarker | undefined {
  const there = readRestoreMarker(stateDir);
  if (there && "unreadable" in there) throw new HouseholdError(`${restoreMarkerFile(stateDir)} cannot be read (${there.unreadable}): a restore did not finish and what it was installing is not known. ${byHand(stateDir)}`);
  return there?.marker;
}

/** What `house migrate restore` did: the backup, the pre-restore pair taken first, whether this finished a cut-off one. */
export interface RestoreDone { backup: string; pre: string; resumed: boolean; unverified: boolean; databaseOnly: boolean }

/**
 * Restores migration backup `name` (both files, or the database alone with `databaseOnly`), or finishes the restore of it
 * cut off before (the marker's: the same backup, mode and destinations, else refused). See above.
 */
export function restoreMigrationBackup(deps: RestoreDeps, name: string, { databaseOnly = false }: { databaseOnly?: boolean } = {}): RestoreDone {
  const { paths, now = () => new Date(), step = () => {} } = deps;
  const where = destinations(paths);
  const marker = markerNow(paths.stateDir);
  const mode = databaseOnly ? "database-only" : "pair";
  if (marker) {
    if (marker.lineage === "restore") throw new HouseholdError(`an abandon of a restore did not finish: run \`house migrate restore --abandon\` again (it puts back ${marker.backup}); nothing else runs until it has (${restoreMarkerFile(paths.stateDir)})`);
    const again = `house migrate restore ${marker.backup}${marker.mode === "database-only" ? " --database-only" : ""}`;
    if (marker.backup !== name || marker.mode !== mode) throw new HouseholdError(`the restore of ${marker.backup} did not finish: run \`${again}\` again, or \`house migrate restore --abandon\` first (${restoreMarkerFile(paths.stateDir)})`);
    if (marker.config !== where.config || marker.database !== where.database) throw new HouseholdError(`the restore of ${marker.backup} did not finish, into ${marker.config} and ${marker.database}: run \`${again}\` with that config and state folder`);
    // A recovery needs room for its own write only (infra/config-count.ts `COUNT_HEADROOM`).
    preflightRecoveryCount(where.config);
    sweepRestoreTemporaries({ configFile: where.config, database: where.database });
    const plan = installPair(deps, marker);
    return { backup: name, pre: marker.pre, resumed: true, unverified: plan.unverified, databaseOnly };
  }
  preflightConfigCount(where.config);
  const plan = planOf(paths, name, databaseOnly);
  sweepBackups(paths);
  sweepRestoreTemporaries({ configFile: where.config, database: where.database });
  // What is there now, backed up first; the backup being restored kept beside it (never pruned to make room for it).
  const pre = pairedBackupBeforeRestore(paths, { now: now(), restoring: name, staged: () => step("pre-restore-partial"), pruneStep: deps.pruneStep });
  step("pre-restore");
  const proof = readProof(pre.dir);
  if (!proof || "unreadable" in proof || !proof.lineage) throw new HouseholdError(`the backup of what a restore replaces (${pre.dir}) cannot be read back: nothing was restored`);
  const begun: RestoreMarker = {
    format: 1, backup: name, mode, lineage: "reset", pre: pre.name, config: where.config, database: where.database,
    digests: { ...(plan.config ? { config: plan.config } : {}), database: plan.database },
    preDigests: { config: proof.config, database: proof.database, lineage: proof.lineage },
    stamp: backupStamp(now()),
  };
  writeRestoreMarker(paths.stateDir, begun);
  step("marker");
  installPair(deps, begun);
  return { backup: name, pre: pre.name, resumed: false, unverified: plan.unverified, databaseOnly };
}

/**
 * `house migrate restore --abandon`: puts back what a restore cut off replaced, by installing its pre-restore pair as it
 * was bound when the restore began (the marker rewritten first to name it, so a rerun of the restore is refused from then
 * on). Everything checked before anything changes; run again after its own crash.
 */
export function abandonMigrationRestore(deps: RestoreDeps): { pre: string } {
  const { paths, step = () => {} } = deps;
  const where = destinations(paths);
  const marker = markerNow(paths.stateDir);
  if (!marker) throw new HouseholdError("no migration restore was cut off: nothing to abandon");
  if (marker.config !== where.config || marker.database !== where.database) throw new HouseholdError(`the restore cut off was into ${marker.config} and ${marker.database}: run the abandon with that config and state folder`);
  // Before the marker is switched or anything swept: a refusal here leaves the choice of finishing the restore open.
  preflightRecoveryCount(where.config);
  let current = marker;
  if (marker.lineage === "reset") {
    current = { ...marker, backup: marker.pre, mode: "pair", lineage: "restore", digests: { config: marker.preDigests.config, database: marker.preDigests.database } };
    boundPlan(paths, current, marker); // the pre-restore pair as it was bound, or refused, said as the marker on disk stands
  }
  sweepRestoreTemporaries({ configFile: where.config, database: where.database });
  if (current !== marker) {
    writeRestoreMarker(paths.stateDir, current);
    step("abandon-marker");
  }
  installPair(deps, current);
  return { pre: current.backup };
}

/** What a restore not finished means for anything else, in words (with what to run); none when there is none. */
export function restoreMarkerProblem(stateDir: string): string | undefined {
  const there = readRestoreMarker(stateDir);
  if (!there) return undefined;
  const file = restoreMarkerFile(stateDir);
  if ("unreadable" in there) return `a migration restore did not finish, and its mark ${file} cannot be read (${there.unreadable}): Household does nothing until it is put right by hand. ${byHand(stateDir)}`;
  const { marker } = there;
  if (marker.lineage === "restore") return `an abandon of a migration restore did not finish: run \`house migrate restore --abandon\` again (it puts back ${marker.backup}); Household does nothing else until then (${file})`;
  return `the restore of migration backup ${marker.backup} did not finish: run \`house migrate restore ${marker.backup}${marker.mode === "database-only" ? " --database-only" : ""}\` again to finish it, or \`house migrate restore --abandon\` to put back what was there before (${marker.pre}); Household does nothing else until then (${file})`;
}

/** Refuses while a restore is not finished (`restoreMarkerProblem`), a mark that cannot be read included. */
export function refuseOnRestoreMarker(stateDir: string): void {
  const problem = restoreMarkerProblem(stateDir);
  if (problem) throw new HouseholdError(problem);
}
