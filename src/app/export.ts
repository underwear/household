import { HostHomeStorage, MAX_HOME, validateTar } from "../infra/home-storage";
import { MAX_UNPACKED_BYTES } from "./import";
import { houseSkillsRoot } from "../infra/house-skills";
import { dropArchive, dropStaging, finishArchive, newStaging, partialArchive } from "../infra/backup-lock";
import { accessSync, constants as fsConstants, lstatSync, readdirSync, readFileSync, chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, statSync, writeFileSync, writeSync } from "node:fs";
import { Database } from "bun:sqlite";
import { BackupHolds, targetWords, type HoldTarget } from "./backup-holds";
import { dirname, join, resolve } from "node:path";
import { HouseholdError } from "../core/errors";
import { householdConfig } from "./kinds";
import { sha256File, snapshotPair } from "../infra/pair-snapshot";
import { scrubExportedApprovals } from "../infra/approval-store";
import { packDir } from "../infra/tarball";
import { installKeyFile } from "../infra/secrets";
import { BACKUP, bundledHousehold, contributorProblem, holdsSecretsNote, parseManifest, pluginLabel, sizeOf, stamp, TLS_FILES, volumeEntry, type BackupDeps, type Manifest, type ManifestData, type ManifestExcluded, type ManifestPlugin } from "./backup";
import { bundledPlugins } from "./plugins";
import { pluginsDir } from "./plugin-host";
import { PLUGIN_ID } from "../core/plugin-manifest";
import { instanceId, ownerOf } from "./pet-plane";
import { petContainer } from "../core/names";
import { householdVersion } from "./version";
import { askDaemonMicrosandbox } from "./runtime-services";
import { carriedHolders, contributorFiles, readDataFile, writeDataFile, type FilesContributor } from "./backup-data";
import { readParked } from "../infra/parked-data";
import { carryParked, oversizedParked, parkedCopyOf, parkedLock } from "./parked";
import { withFileLock } from "../infra/file-lock";
import { shownName } from "../core/backup-data";
import { cleanUpAfter, Freezer, releaseHeld, takeBackupLock } from "./backup-guard";
import { credentialRoot } from "./credential-sources";
import { knownDataContributors } from "./agents";
import { homeFolderToRead, homeVolume } from "./homes"; // home-paths: a backup reads homes whole, held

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
    // Taken in daemon mode: a daemon holds its lock. One that does not answer is still starting (never copied beside).
    if (!daemon.running && lock.state.mode === "daemon") throw new HouseholdError("Household is starting and does not answer yet: run `house export` again once it is up");
    lock.update({ mode: daemon.running ? "daemon" : "standalone" });
    lock.beat((error) => lost.abort(error), deps.heartbeatMs);
    const stop = signal ? AbortSignal.any([signal, lost.signal]) : lost.signal;
    const freezer = new Freezer(paths.stateDir, runtime, { freezer: "cli", nonce: lock.nonce }, deps.now);
    // Each target copied held (nothing writes it meanwhile): by the daemon when it runs, here when it does not.
    const copier: Copier = daemon.running
      ? { kind: "daemon", save: (target, into, owner) => saveThroughDaemon(paths.socket, { nonce: lock.nonce, target, ...(owner ? { owner } : {}) }, into, stop) }
      : { kind: "standalone", holds: standaloneHolds(deps, freezer) };
    try {
      return await exportHeld(deps, copier, file, stop, lock.nonce, lock);
    } finally {
      if (copier.kind === "standalone") copier.holds.stop();
    }
  } finally {
    if (!deps.lock) releaseHeld(held, paths.stateDir);
  }
}

/** How an export copies a target held: through the running daemon (`/backup/save`), or with holds of its own. */
type Copier =
  | { kind: "daemon"; save(target: HoldTarget, into: string, owner?: string): Promise<string[]> }
  | { kind: "standalone"; holds: BackupHolds };

/**
 * An export's own holds, with no daemon running: no daemon writes, starts or stops anything meanwhile (the backup lock
 * keeps one from starting), so a hold freezes the VMs that write the target, by their mounts, and checks after.
 */
function standaloneHolds({ paths, runtime, log }: BackupDeps, freezer: Freezer): BackupHolds {
  return new BackupHolds({
    instance: instanceId(paths.stateDir),
    folder: (target) => (target.kind === "home" ? homeFolderToRead(paths, target.house, target.name) : join(houseSkillsRoot(paths.stateDir), target.house)),
    agents: () => [],
    runtime,
    mounts: () => runtime.mountedShares?.() ?? { shares: [], unknown: "this runtime does not say what its VMs mount" },
    freezer,
    log,
  });
}

/** Copies `target` through the daemon into new file `into`: what it froze for it, by VM. */
export async function saveThroughDaemon(socket: string, request: { nonce: string; target: HoldTarget; owner?: string }, into: string, signal: AbortSignal): Promise<string[]> {
  const response = await fetch("http://household/backup/save", { unix: socket, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request), signal } as RequestInit);
  if (response.headers.get("content-type") !== "application/x-tar") {
    const answer = await response.json().catch(() => ({})) as { error?: string };
    throw new HouseholdError(`Household could not copy ${targetWords(request.target)}: ${answer.error ?? `it answered ${response.status}`}`);
  }
  const fd = openSync(into, "wx", 0o600);
  try {
    for await (const chunk of response.body!) for (let done = 0; done < chunk.length;) done += writeSync(fd, chunk, done);
  } finally {
    closeSync(fd);
  }
  // Checked as the daemon checked it: whole (a connection cut midway leaves a partial one), and safe.
  try { await validateTar(into, signal); } catch (error) {
    throw new HouseholdError(`the copy of ${targetWords(request.target)} Household sent is not a whole archive: run the export again`, { cause: error });
  }
  return (response.headers.get("x-household-frozen") ?? "").split(",").filter(Boolean);
}

/** The export itself, its lock held: each target copied by `copier`, held. */
async function exportHeld(
  { paths, runtime, log, now = () => new Date(), contributors = knownDataContributors(), bundled = bundledPlugins(), step }: BackupDeps,
  copier: Copier,
  file: string | undefined,
  signal: AbortSignal,
  nonce: string,
  lock?: { update(patch: Record<string, never>): void },
): Promise<{ file: string; bytes: number }> {
  const created = now();
  const target = resolve(file ?? `household-${stamp(created)}.tar.gz`);
  for (const [what, path] of [["config", paths.configFile], ["database", paths.database]] as const) {
    if (!existsSync(path)) throw new HouseholdError(`nothing to export: no ${what} at ${path}`);
  }
  const exists = () => new HouseholdError(`${target} exists; give another file name`);
  // Its folder must be there (and be one): said plainly, never as the file system's error.
  // Followed if it is a link (/tmp is one on macOS): the folder it leads to is the one written in.
  const folder = dirname(target);
  let folderStat: ReturnType<typeof statSync>;
  try { folderStat = statSync(folder); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") throw new HouseholdError(`${folder} can't be reached (no permission): give a file in a folder you can write; nothing was written`);
    throw new HouseholdError(`no folder ${folder}: make it first, or give a file in a folder that exists; nothing was written`);
  }
  if (!folderStat.isDirectory()) throw new HouseholdError(`${folder} is not a folder: give a file in a folder that exists; nothing was written`);
  try { accessSync(folder, fsConstants.W_OK); } catch { throw new HouseholdError(`${folder} can't be written to (no permission): give a file in a folder you can write; nothing was written`); }
  if (lstatSync(target, { throwIfNoEntry: false })) throw exists();
  // Written beside it until whole, made here by this process only, never readable by others (private history): one
  // killed midway leaves nothing under the destination's name, and the next export, import or start removes its part.
  let partial: string;
  try { partial = partialArchive(paths.stateDir, target, nonce); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw exists();
    if ((error as NodeJS.ErrnoException).code === "EACCES" || (error as NodeJS.ErrnoException).code === "EPERM") throw new HouseholdError(`${folder} can't be written to (no permission): give a file in a folder you can write; nothing was written`);
    throw error;
  }
  // Every secret goes in it: in the state dir (0700), swept by the next export, import or start if this one is killed.
  const staging = newStaging(paths.stateDir, "export", nonce);
  const skillStorage = new HostHomeStorage(houseSkillsRoot(paths.stateDir));
  const cancelSkills = () => skillStorage.cancel();
  signal?.addEventListener("abort", cancelSkills, { once: true });
  try {
    await step?.("before-snapshot");
    // The config and the database as they were at one instant (infra/pair-snapshot.ts), and everything else the archive
    // holds named by those copies alone: never by a read of the config before or after them.
    const staged = snapshotPair(paths, staging);
    for (const [what, there, path] of [["config", staged.config, paths.configFile], ["database", staged.database, paths.database]] as const) {
      if (!there) throw new HouseholdError(`nothing to export: no ${what} at ${path}`);
    }
    const schema = staged.database!.schema;
    await step?.("snapshot");
    const household = householdConfig(join(staging, BACKUP.config)).loadSync();
    log(`database: snapshot, schema ${schema}`);
    // No change waiting for approval leaves with an export: cancelled in its copy, nothing of what it would do kept.
    const scrubbed = scrubExportedApprovals(join(staging, BACKUP.database), Date.now());
    if (scrubbed.ended) log(`database: ${scrubbed.ended} change(s) waiting for approval or under way ended in the export`);
    if (scrubbed.untagged) log(`database: the card tags of ${scrubbed.untagged} change(s) left out of the export`);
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
    // The contributors' live data and the parked data, read under the parked store's lock, together: a restore or
    // removal of parked data waits for both, so nothing moves between the two reads (P6.3d review M1).
    const parked = await withFileLock(parkedLock(paths.stateDir), async (refresh, still) => {
      for (const contributor of contributors) {
        const problem = contributorProblem(contributor);
        if (problem) throw new HouseholdError(`this Household made a backup its own import would refuse: contributor ${shownName(contributor.id)} declares a ${problem} a backup does not take; nothing was written`);
        if (contributor.data.kind === "excluded") {
          excluded.push({ id: contributor.id, label: contributor.data.label, why: contributor.data.why });
          continue;
        }
        const files = contributorFiles(contributor as FilesContributor, household.keys);
        const root = credentialRoot(paths.configFile, contributor);
        for (const file of files) {
          let content: string;
          try { content = readDataFile(contributor as FilesContributor, root, file); } catch (error) {
            // Not there because a restore parked it: said so, with the way to take it back (never an unexplained refusal).
            const parked = lstatSync(join(root, file.path), { throwIfNoEntry: false }) ? undefined : parkedCopyOf(paths.stateDir, contributor.id, file.path, contributors, household.keys);
            const what = `${contributor.data.label} ${file.key?.name ?? file.path}`;
            if (parked && !parked.why) throw new HouseholdError(`${what}: its data is not where the key uses it, so a backup would be without it; a parked entry holds it (${parked.entry}): put it back with \`house parked restore ${parked.entry}\` (or sign that key in again, or remove the key), then export`);
            if (parked) throw new HouseholdError(`${what}: its data is not where the key uses it, so a backup would be without it; a parked entry holds it (${parked.entry}), but it can't be put back here: ${parked.why}. Or sign that key in again, or remove the key, then export`);
            throw error;
          }
          writeDataFile(join(staging, BACKUP.data, contributor.id), file, content);
          log(`${contributor.data.label} ${file.key?.name ?? file.path}: dedicated authentication saved`);
          // Synchronous work holds no timer back: the lock kept fresh as it goes (M8).
          refresh();
        }
        data.push({ id: contributor.id, version: contributor.data.version, label: contributor.data.label, files: files.map((file) => file.path) });
      }
      // A parked sign-in no restore could take back is refused with the way out, not carried (minor 2).
      const oversized = oversizedParked(paths.stateDir, contributors);
      if (oversized) throw new HouseholdError(oversized);
      // Still this export's lock (M8): taken over while the reads above held it up, nothing of it is read as one.
      if (!still()) throw new HouseholdError("the parked data's lock was taken over while this export read the sign-ins (it was held up over 30 s): nothing was written; run the export again");
      // Parked data goes on as it is: never dropped by a backup.
      return carryParked(paths.stateDir, join(staging, BACKUP.parked), log, refresh);
    }, 30_000);
    if (parked.length) log(`${BACKUP.parked}: ${parked.length} folder(s) of parked data carried on`);
    mkdirSync(join(staging, BACKUP.volumes));
    // Whose each home is, as the snapshot says: the daemon copies one only while it is still that one's.
    const owners = homeOwners(join(staging, BACKUP.database));
    // Every home Household keeps: its bots' (as configured), and each one the snapshot records (a sideworker's, live
    // or kept for a name used again, a dormant bot's), once each.
    const homes = [...new Set([...household.houses.flatMap((house) => house.pets.map((pet) => `${house.name}/${pet.name}`)), ...owners.keys()])];
    for (const home of homes) {
      signal.throwIfAborted();
      const [house, pet] = [home.slice(0, home.indexOf("/")), home.slice(home.indexOf("/") + 1)];
      const configured = household.houses.some((each) => each.name === house && each.pets.some((bot) => bot.name === pet));
      await saveHome(runtime, copier, house, pet, staging, log, instanceId(paths.stateDir), owners.get(home), signal, configured ? "bot" : "home of");
    }
    mkdirSync(join(staging, BACKUP.skills));
    for (const house of household.houses) {
      signal.throwIfAborted();
      if (!(await skillStorage.volumeHasFiles(house.name))) continue;
      const into = join(staging, BACKUP.skills, `${house.name}.tar`);
      const target: HoldTarget = { kind: "skills", house: house.name };
      const frozen = copier.kind === "daemon"
        ? await copier.save(target, into)
        : await copier.holds.hold(target, async (_folder, frozenNow) => { await skillStorage.saveVolume(house.name, into); return frozenNow; }, signal);
      log(`workspace ${house.name}: shared skills saved${frozen.length ? ` (paused while saved: ${frozen.join(", ")})` : ""}`);
    }
    signal.throwIfAborted();
    // No bigger than a restore unpacks: one that is would only be refused there.
    const total = sizeOf(staging);
    if (total > MAX_UNPACKED_BYTES) {
      const largest = readdirSync(join(staging, BACKUP.volumes)).map((name) => ({ name: name.replace(/\.tar$/, ""), bytes: lstatSync(join(staging, BACKUP.volumes, name)).size })).sort((a, b) => b.bytes - a.bytes).slice(0, 3);
      throw new HouseholdError(`this backup would be ${Math.ceil(total / 1024 ** 3)} GiB, more than a restore takes (${MAX_UNPACKED_BYTES / 1024 ** 3} GiB)${largest.length ? `; the largest homes: ${largest.map(({ name, bytes }) => `${name} ${Math.ceil(bytes / 1024 ** 3)} GiB`).join(", ")}` : ""}: nothing was written`);
    }
    const locals = (id: string) => localManifest(paths.stateDir, id);
    const plugins = archivedPlugins(join(staging, BACKUP.database), bundled);
    if (plugins.length) log(`plugins: ${plugins.map((plugin) => `${plugin.id} ${plugin.version} (${plugin.source}, data version ${plugin.dataVersion})`).join(", ")}; a local plugin's code is never in a backup`);
    // Whose secrets it holds: each plugin whose database data says so, and each whose sign-ins' files it carries (its
    // contributor's data, or parked), once each (P6.3d review M2).
    const carried = new Set([...data.filter((row) => row.files.length).map((row) => row.id), ...parkedData(join(staging, BACKUP.parked))]);
    const holders = [...new Set([...secretHolders(plugins, bundled, locals), ...carriedHolders(contributors, (id) => carried.has(id))])].sort();
    const holding = holdsSecretsNote(holders, (id) => pluginLabel(bundled, id) ?? locals(id)?.label);
    if (holding) log(holding);
    // The pair's proof: each file's digest as the archive holds it (the database's after its scrub, closed), checked by an
    // import before it changes anything. It shows the two belong together; it authenticates neither.
    // With the config's write count it was taken at: evidence only (no import restores a count).
    const pair = { config: sha256File(join(staging, BACKUP.config)), database: sha256File(join(staging, BACKUP.database)), writes: staged.writes };
    const manifest: Manifest = { format: BACKUP.format, created: created.toISOString(), household: await householdVersion(), schema, data, excluded, parked, plugins, ...(holders.length ? { pluginsHoldingSecrets: holders } : {}), pair };
    // Read back as an import reads it: a backup this Household's own import would refuse is none.
    try { parseManifest(JSON.stringify(manifest)); } catch (error) {
      throw new HouseholdError(`this Household made a backup its own import would refuse (${(error as Error).message}): nothing was written`);
    }
    writeFileSync(join(staging, BACKUP.manifest), `${JSON.stringify(manifest)}\n`);
    await packDir(staging, partial);
    const bytes = statSync(partial).size;
    // Still this export's lock, read under the takeover's mutex: a live export's is never taken over (its pid there), so
    // this only catches one that was (failed, or its process gone and back): nothing published then.
    lock?.update({});
    // Never over a file that came under its name meanwhile.
    try { finishArchive(paths.stateDir, nonce, partial, target); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw exists();
      throw error;
    }
    return { file: target, bytes };
  } catch (error) {
    dropArchive(paths.stateDir, nonce, partial); // ours, from above: a half-written archive is not a backup
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancelSkills);
    dropStaging(staging);
  }
}

/** Saves a pet's home into `dir`, if it has files (a pet that never ran has none), held while it is copied. */
async function saveHome(runtime: BackupDeps["runtime"], copier: Copier, house: string, pet: string, dir: string, log: BackupDeps["log"], instance: string, owner: string | undefined, signal: AbortSignal, what: "bot" | "home of" = "bot"): Promise<void> {
  const volume = homeVolume(house, pet);
  const container = petContainer(house, pet);
  const info = await runtime.container(container);
  if (info && ownerOf(info) !== instance) throw new HouseholdError(`${what} ${house}/${pet}: same-named runtime belongs to another Household; not paused or exported`);
  if (!(await runtime.volumeHasFiles(volume))) return log(`${what} ${house}/${pet}: no home yet, skipped`);
  const into = join(dir, volumeEntry(volume));
  const target: HoldTarget = { kind: "home", house, name: pet };
  // Held: every VM that writes it (its bot's, its sideworkers') paused while it is read, recorded first.
  const frozen = copier.kind === "daemon"
    ? await copier.save(target, into, owner)
    : await copier.holds.hold(target, async (_folder, frozenNow) => { await runtime.saveVolume(volume, into, { signal, maxBytes: MAX_HOME }); return frozenNow; }, signal);
  const others = frozen.filter((vm) => vm !== container);
  const how = frozen.includes(container) ? `paused while saved${others.length ? `, with ${others.join(", ")}` : ""}`
    : others.length ? `paused while saved: ${others.join(", ")}`
    : info?.state === "paused" ? "it was paused, left so" : "bot not running";
  log(`${what} ${house}/${pet}: home ${volume} (${how})`);
}

/** Whose each home is (`home_owners`, by `house/name`), as the database snapshot at `path` says; none for one from before. */
/**
 * The plugins of this Household, as an archive lists them (p4-design.md §7.5): each bundled one, and each local one the
 * snapshot records as added (one added over a bundled one of its id, `--override`, stands for it), with its data's
 * version as the snapshot has it (0 for none). Their data is in the database; a local plugin's code is never archived.
 */
export function archivedPlugins(database: string, bundled: readonly { manifest: unknown }[]): ManifestPlugin[] {
  const db = new Database(database, { readonly: true });
  try {
    const has = (table: string) => !!db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    const versions = new Map(has("owner_versions") ? db.query<{ owner: string; version: number }, []>("SELECT owner, version FROM owner_versions").all().map(({ owner, version }) => [owner, version]) : []);
    const listed = new Map<string, ManifestPlugin>();
    for (const { manifest } of bundled) {
      const raw = manifest as { version?: unknown; household?: { id?: unknown } } | undefined;
      const id = raw?.household?.id, version = raw?.version;
      if (typeof id === "string" && PLUGIN_ID.test(id) && typeof version === "string") listed.set(id, { id, version, source: "bundled", dataVersion: versions.get(id) ?? 0 });
    }
    const locals = has("plugins") ? db.query<{ id: string; version: string }, []>("SELECT id, version FROM plugins WHERE removed_at IS NULL ORDER BY id").all() : [];
    for (const { id, version } of locals) if (PLUGIN_ID.test(id)) listed.set(id, { id, version, source: "local", dataVersion: versions.get(id) ?? 0 });
    // What a manifest takes (`parseManifest`): a version it would refuse is said as unknown, never left to fail the export.
    return [...listed.values()].sort((a, b) => a.id.localeCompare(b.id)).map((plugin) => (/^[\w.:+-]{1,64}$/.test(plugin.version) ? plugin : { ...plugin, version: "unknown" }));
  } finally {
    db.close();
  }
}

/**
 * The plugins of `plugins` (an archive's list) whose data holds secret material (their manifest's `data.holdsSecrets`:
 * a bundled one's as it ships, a local one's as its copy here says) and that have data in it (`dataVersion` above 0):
 * the archive's `pluginsHoldingSecrets` (p4-design.md §7.5).
 */
export function secretHolders(plugins: readonly ManifestPlugin[], bundled: readonly { manifest: unknown }[], local: (id: string) => { holdsSecrets?: boolean } | undefined = () => undefined): string[] {
  // A local copy added over a bundled one (`--override`) holds what the bundled one kept too: either saying so is enough.
  return plugins.filter((plugin) => plugin.dataVersion > 0 && (bundledHolds(bundled, plugin.id) || (plugin.source === "local" && local(plugin.id)?.holdsSecrets === true))).map((plugin) => plugin.id);
}

/** The contributors whose files the parked data carried into `dir` holds (each entry's `data.id` with files), by id. */
function parkedData(dir: string): string[] {
  return readParked(dir).flatMap((each) => ("index" in each ? each.index.entries.flatMap((entry) => (entry.data && entry.files.length ? [entry.data.id] : [])) : []));
}

/** Whether bundled plugin `id`'s manifest says its data holds secrets. */
const bundledHolds = (bundled: readonly { manifest: unknown }[], id: string) => (bundledHousehold(bundled, id)?.data as { holdsSecrets?: unknown } | undefined)?.holdsSecrets === true;

/** What a local plugin's copy here says of itself that a backup tells: its name, whether its data holds secrets. Never throws. */
function localManifest(stateDir: string, id: string): { label?: string; holdsSecrets?: boolean } | undefined {
  if (!PLUGIN_ID.test(id)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(join(pluginsDir(stateDir), id, "package.json"), "utf8")) as { household?: { label?: unknown; data?: { holdsSecrets?: unknown } } };
    return { ...(typeof raw.household?.label === "string" ? { label: raw.household.label } : {}), holdsSecrets: raw.household?.data?.holdsSecrets === true };
  } catch { return undefined; }
}

function homeOwners(path: string): Map<string, string> {
  const db = new Database(path, { readonly: true });
  try {
    const table = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'home_owners'").get();
    if (!table) return new Map();
    return new Map(db.query<{ house: string; name: string; incarnation: string }, []>("SELECT house, name, incarnation FROM home_owners").all().map((row) => [`${row.house}/${row.name}`, row.incarnation]));
  } finally {
    db.close();
  }
}
