import { HostHomeStorage } from "../infra/home-storage";
import { houseSkillsRoot } from "../infra/house-skills";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HouseholdError } from "../core/errors";
import { householdConfig } from "./kinds";
import { snapshotDatabase } from "../infra/db-snapshot";
import { packDir } from "../infra/tarball";
import { installKeyFile } from "../infra/secrets";
import { BACKUP, contributorProblem, parseManifest, stamp, sideworkerBackupStamp, TLS_FILES, volumeEntry, type BackupDeps, type Manifest, type ManifestData, type ManifestExcluded } from "./backup";
import { instanceId, ownerOf } from "./pet-plane";
import { petContainer } from "../core/names";
import { householdVersion } from "./version";
import { askDaemonMicrosandbox } from "./runtime-services";
import { backupContributors, contributorFiles, readDataFile, writeDataFile, type FilesContributor } from "./backup-data";
import { carryParked } from "./parked";
import { shownName } from "../core/backup-data";
import { cleanUpAfter, Freezer, releaseHeld, takeBackupLock } from "./backup-guard";
import { credentialRoot } from "./credential-sources";
import { knownCredentialSources } from "./agents";
import { homeVolume } from "./homes";

/**
 * `house export`: the config (keys and bot tokens in it), a snapshot of the database, Household's CA and every pet's home, in one
 * archive (see `BACKUP`),
 * `household-<YYYYMMDD-HHMM>.tar.gz` in the current dir unless `file` is given. The daemon may be running: the
 * database snapshot is consistent anyway, and each running pet is paused while its home is read (a message to it
 * waits that moment). An existing file is never written over. Stops at the next step once `signal` aborts.
 * Resolves to the archive and its size.
 */
export async function exportHousehold(deps: BackupDeps, file?: string, signal?: AbortSignal): Promise<{ file: string; bytes: number }> {
  const { paths, runtime, log } = deps;
  // One backup or restore at a time, taken before anything asks whether a daemon runs (the caller's, or its own).
  const held = deps.lock ?? takeBackupLock(paths.stateDir, "export");
  const { lock } = held;
  const lost = new AbortController();
  try {
    // What a backup that is gone left paused (a failed resume, a holder that died): resumed first, every time.
    await cleanUpAfter(paths.stateDir, runtime, log, lock.nonce);
    // It pauses VMs with msb: refused while the daemon is fenced or cannot say whether msb is safe to use.
    const daemon = await askDaemonMicrosandbox(paths);
    lock.update({ mode: daemon.running ? "daemon" : "standalone" });
    lock.beat((error) => lost.abort(error), deps.heartbeatMs);
    const stop = signal ? AbortSignal.any([signal, lost.signal]) : lost.signal;
    return await exportHeld(deps, new Freezer(paths.stateDir, runtime, { freezer: "cli", nonce: lock.nonce }, deps.now), file, stop);
  } finally {
    if (!deps.lock) releaseHeld(held, paths.stateDir);
  }
}

/** The export itself, its lock held: each VM it pauses through `freezer`. */
async function exportHeld(
  { paths, runtime, log, now = () => new Date(), tmpDir, contributors = backupContributors(knownCredentialSources()) }: BackupDeps,
  freezer: Freezer,
  file: string | undefined,
  signal: AbortSignal,
): Promise<{ file: string; bytes: number }> {
  const created = now();
  const target = resolve(file ?? `household-${stamp(created)}.tar.gz`);
  for (const [what, path] of [["config", paths.configFile], ["database", paths.database]] as const) {
    if (!existsSync(path)) throw new HouseholdError(`nothing to export: no ${what} at ${path}`);
  }
  const household = await householdConfig(paths.configFile).load();
  const workerStamp = sideworkerBackupStamp(paths.database);
  try {
    // Made here, empty, by this process only: never someone else's file, never readable by others (private history).
    writeFileSync(target, "", { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new HouseholdError(`${target} exists; give another file name`);
    throw error;
  }
  const staging = mkdtempSync(join(tmpDir ?? tmpdir(), "household-export-"));
  const skillStorage = new HostHomeStorage(houseSkillsRoot(paths.stateDir));
  const cancelSkills = () => skillStorage.cancel();
  signal?.addEventListener("abort", cancelSkills, { once: true });
  try {
    copyFileSync(paths.configFile, join(staging, BACKUP.config));
    chmodSync(join(staging, BACKUP.config), 0o600);
    const schema = snapshotDatabase(paths.database, join(staging, BACKUP.database));
    log(`database: snapshot, schema ${schema}`);
    const ca = TLS_FILES.filter((name) => existsSync(join(paths.tlsDir, name)));
    mkdirSync(join(staging, BACKUP.tls), { mode: 0o700 });
    for (const name of ca) {
      copyFileSync(join(paths.tlsDir, name), join(staging, BACKUP.tls, name));
      chmodSync(join(staging, BACKUP.tls, name), 0o600);
    }
    log(`${BACKUP.tls}: ${ca.join(", ") || "none"}`);
    // This install's own key: what Household derived from it reads the same after a restore (`BACKUP`).
    if (existsSync(installKeyFile(paths.stateDir))) {
      copyFileSync(installKeyFile(paths.stateDir), join(staging, BACKUP.installKey));
      chmodSync(join(staging, BACKUP.installKey), 0o600);
      log(`${BACKUP.installKey}: this install's key`);
    }
    // The contributors' data their declarations put in a backup (core/backup-data.ts), each its folder beside the config,
    // as `data/<id>/`; each listed with its version and files, and the ones left out on purpose with why.
    const data: ManifestData[] = [];
    const excluded: ManifestExcluded[] = [];
    mkdirSync(join(staging, BACKUP.data));
    for (const contributor of contributors) {
      const problem = contributorProblem(contributor);
      if (problem) throw new HouseholdError(`this Household made a backup its own import would refuse: contributor ${shownName(contributor.id)} declares a ${problem} a backup does not take; nothing was written`);
      if (contributor.data.kind === "excluded") {
        excluded.push({ id: contributor.id, label: contributor.data.label, why: contributor.data.why });
        continue;
      }
      const files = contributorFiles(contributor as FilesContributor, household.keys);
      for (const file of files) {
        const content = readDataFile(contributor as FilesContributor, credentialRoot(paths.configFile, contributor), file);
        writeDataFile(join(staging, BACKUP.data, contributor.id), file, content);
        log(`${contributor.data.label} ${file.key?.name ?? file.path}: dedicated authentication saved`);
      }
      data.push({ id: contributor.id, version: contributor.data.version, label: contributor.data.label, files: files.map((file) => file.path) });
    }
    // Parked data goes on as it is: never dropped by a backup.
    const parked = carryParked(paths.stateDir, join(staging, BACKUP.parked), log);
    if (parked.length) log(`${BACKUP.parked}: ${parked.length} folder(s) of parked data carried on`);
    mkdirSync(join(staging, BACKUP.volumes));
    for (const house of household.houses) {
      for (const pet of house.pets) {
        signal?.throwIfAborted();
        await saveHome(runtime, freezer, house.name, pet.name, staging, log, instanceId(paths.stateDir));
      }
    }
    mkdirSync(join(staging, BACKUP.skills));
    for (const house of household.houses) {
      signal?.throwIfAborted();
      if (!(await skillStorage.volumeHasFiles(house.name))) continue;
      const paused: string[] = [];
      let failure: { error: unknown } | undefined;
      try {
        for (const pet of house.pets) {
          const name = petContainer(house.name, pet.name);
          const info = await runtime.container(name);
          if (info && ownerOf(info) !== instanceId(paths.stateDir)) throw new HouseholdError("foreign bot runtime during skills export");
          if (info?.state === "running") { paused.push(name); await freezer.freeze(name, info); }
        }
        await skillStorage.saveVolume(house.name, join(staging, BACKUP.skills, `${house.name}.tar`));
      } catch (error) {
        failure = { error };
      }
      const resumed = await Promise.allSettled(paused.map(name => freezer.thaw(name)));
      const unresumed = resumed.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      // Says that bots stay paused; what failed, the save and every resume, is kept as the cause.
      if (unresumed.length) throw new HouseholdError("could not resume every bot after skills export; check house status", { cause: new AggregateError(failure ? [failure.error, ...unresumed] : unresumed) });
      if (failure) throw failure.error;
      log(`workspace ${house.name}: shared skills saved`);
    }
    signal?.throwIfAborted();
    if (sideworkerBackupStamp(paths.database) !== workerStamp) throw new HouseholdError("A sideworker started during export; close all sideworkers and retry the export.");
    const manifest: Manifest = { format: BACKUP.format, created: created.toISOString(), household: await householdVersion(), schema, data, excluded, parked };
    // Read back as an import reads it: a backup this Household's own import would refuse is none.
    try { parseManifest(JSON.stringify(manifest)); } catch (error) {
      throw new HouseholdError(`this Household made a backup its own import would refuse (${(error as Error).message}): nothing was written`);
    }
    writeFileSync(join(staging, BACKUP.manifest), `${JSON.stringify(manifest)}\n`);
    await packDir(staging, target);
    return { file: target, bytes: statSync(target).size };
  } catch (error) {
    rmSync(target, { force: true }); // ours, from above: a half-written archive is not a backup
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancelSkills);
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Saves a pet's home into `dir`, if it has files (a pet that never ran has none). */
async function saveHome(runtime: BackupDeps["runtime"], freezer: Freezer, house: string, pet: string, dir: string, log: BackupDeps["log"], owner: string): Promise<void> {
  const volume = homeVolume(house, pet);
  const container = petContainer(house, pet);
  const info = await runtime.container(container);
  if (info && ownerOf(info) !== owner) throw new HouseholdError(`bot ${house}/${pet}: same-named runtime belongs to another Household; not paused or exported`);
  if (!(await runtime.volumeHasFiles(volume))) return log(`bot ${house}/${pet}: no home yet, skipped`);
  const state = info?.state;
  // Paused, the pet changes nothing while its files are read. One paused already is someone else's to unpause.
  const pause = state === "running";
  try {
    if (pause) await freezer.freeze(container, info!);
    await runtime.saveVolume(volume, join(dir, volumeEntry(volume)));
  } finally {
    if (pause) await freezer.thaw(container); // also when the pause itself was cut short: it may have taken
  }
  const how = pause ? "paused while saved" : state === "paused" ? "it was paused, left so" : "bot not running";
  log(`bot ${house}/${pet}: home ${volume} (${how})`);
}
