import { channelKey, parsePlaceKey } from "../core/channels";
import type { Household } from "../core/household";
import { z } from "zod";
import { HostHomeStorage } from "../infra/home-storage";
import { houseSkillsRoot } from "../infra/house-skills";
import { statfsSync, chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { HouseholdError } from "../core/errors";
import { installKeyFile, installKeyProblem } from "../infra/secrets";
import { householdConfig } from "./kinds";
import { schemaVersion } from "../infra/db-snapshot";
import { sha256File } from "../infra/pair-snapshot";
import { preflightConfigCount, replaceConfigWhole } from "../infra/config-count";
import { copyPlainTree } from "../infra/plain-tree";
import { householdRegistry, SCHEMA_VERSION } from "../infra/sqlite-store";
import { CORE_OWNER } from "../infra/migration-registry";
import { Database } from "bun:sqlite";
import { unpackFile } from "../infra/tarball";
import { BACKUP, holdsSecretsNote, parseManifest, pluginLabel, sizeOf, TLS_FILES, volumeEntry, type BackupDeps, type ManifestPlugin } from "./backup";
import { bundledPlugins } from "./plugins";
import { pluginsDir } from "./plugin-host";
import { instanceId, ownedLabel, ownerOf } from "./pet-plane";
import { NAME_PATTERN, PET_NAME_PATTERN, petContainer } from "../core/names";
import { LEGACY_AGENT_KEYS } from "../infra/sqlite-schema";
import { VERSION } from "./version";
import { backupStamp } from "./migrations";
import { assertDataDestination, byTarget, carriedHolders, contributorFiles, sweepStagedBeside, dataTarget, filesContributors, publishTarget, readDataFile, type FilesContributor } from "./backup-data";
import { declaredFile, shownName, validRelative } from "../core/backup-data";
import { cleanUpAfter, releaseHeld, takeBackupLock } from "./backup-guard";
import { dropStaging, newStaging, readImportIdentity, writeImportIdentity, type BackupLock, type ImportPhase } from "../infra/backup-lock";
import { holdFileLock } from "../infra/file-lock";
import { syncFile, syncFolder, writeNewSynced } from "../infra/durable-files";
import { approvalRunFile } from "../infra/approval-store";
import { parkedLock, carryIn, parkedAlready, copyParked, parkedLine, planParked, writeParked, type Parking } from "./parked";
import { createHash, randomBytes } from "node:crypto";
import { credentialRoot } from "./credential-sources";
import { knownDataContributors, knownSigninFolders } from "./agents";
import { pendingKeys } from "../infra/signin-folders";
import { plainEntryKind } from "../infra/plain-folder";
import { homeVolume } from "./homes";
import { withBuiltinChannels } from "./channels";
import { parseId } from "../core/ids";

/** No backup of a few pets' homes comes near this; an archive that unpacks to more is refused. */
export const MAX_UNPACKED_BYTES = 200 * 1024 ** 3;

/** Household's own tables' version in database `path` (read only) when it is newer than this Household knows. */
function coreNewer(path: string): { version: number; latest: number } | undefined {
  const registry = householdRegistry();
  const db = new Database(path, { readonly: true });
  try {
    return registry.pending(registry.versions(db)).find((owner) => owner.owner === CORE_OWNER && owner.newer);
  } finally {
    db.close();
  }
}

/** What of the restored config the database's records are checked against: its workspaces (bots, channels) and keys. */
type RestoredHousehold = Pick<Household, "houses" | "keys">;

/** A sideworker's record as `Sideworkers` takes it up (`SideworkerRecord`): what its start reads must be there. */
const restoredWorker = z.object({
  house: z.string(), name: z.string(), parent: z.string(), cwd: z.string().min(1),
  createdAt: z.number(), cpus: z.number().positive(), memoryMiB: z.number().positive(),
  channel: z.string().optional(), originPlace: z.string().optional(), place: z.string().optional(),
  placement: z.enum(["same", "thread"]).optional(),
  launch: z.object({ agent: z.string().min(1), key: z.string().min(1), model: z.string().min(1) }).passthrough().optional(),
  starting: z.object({ task: z.string().min(1) }).passthrough().optional(),
}).passthrough();

/** A home volume's name as the home storage takes it: the names a database may record are checked against it. */
const HOME_VOLUME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,200}$/;

/**
 * The homes the backup's database at `path` records (`home_owners`), and the sideworkers it records, each checked as the
 * services will read them, before anything is restored:
 * - a home: its workspace's and its own names ones Household takes; its owner an incarnation of its own workspace,
 *   of its own name, or one whose sideworker it is;
 * - a sideworker (in `agents`, or under the key of a database from before them): its record as the service parses it
 *   (its `data`), the same workspace, name and bot as its row says, its bot one of its workspace, its incarnation of
 *   its own workspace.
 * Records of a workspace the restored config does not have are left (their homes are parked). None for a database from
 * before them.
 */
function recordedHomes(path: string, household: RestoredHousehold): { house: string; pet: string }[] {
  const refuse = (what: string) => new HouseholdError(`not a Household backup: its database ${what}`);
  const db = new Database(path, { readonly: true });
  try {
    return checkRecorded(db, refuse, household);
  } catch (error) {
    // A table not as Household makes it (a column missing, say): no backup of Household's, before any change.
    if (error instanceof HouseholdError) throw error;
    throw refuse("cannot be read as Household reads its records");
  } finally {
    db.close();
  }
}

function checkRecorded(db: Database, refuse: (what: string) => HouseholdError, household: RestoredHousehold): { house: string; pet: string }[] {
  {
    const has = (table: string) => !!db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    const restoredHouse = (house: string) => household.houses.find((each) => each.name === house);
    /**
     * The channel key a public channel id of `house` stands for, as the service resolves it (`channelKeyOf`: the ids this
     * database minted); a key that is no Household id (a record from before them) is its own.
     */
    const publicChannelKey = (house: string, channel: string): string | undefined => {
      const id = parseId(channel);
      if (!id) return channel;
      if (id.kind !== "channel" || !has("chat_ids")) return undefined;
      return db.query<{ value: string }, [string, number]>("SELECT value FROM chat_ids WHERE house = ? AND kind = 'channel' AND seq = ?").get(house, id.seq)?.value;
    };
    /** A sideworker's record as the service parses it, checked. */
    const checkWorker = (record: unknown, row?: { house: string; name: string; parent: string | null; incarnation: string | null; incarnationHouse: string | null }) => {
      const parsed = restoredWorker.safeParse(record);
      if (!parsed.success) throw refuse("records a sideworker it cannot read");
      const data = parsed.data;
      const where = shownName(`${data.house}/${data.name}`);
      if (row && (row.house !== data.house || row.name !== data.name || row.parent !== data.parent)) throw refuse(`records sideworker ${where} as two different ones (its row and its record)`);
      if (!NAME_PATTERN.test(data.house) || !PET_NAME_PATTERN.test(data.name)) throw refuse("records a sideworker under a name Household does not take");
      if (row?.incarnation && row.incarnationHouse !== data.house) throw refuse(`records sideworker ${where} as another workspace's`);
      const house = restoredHouse(data.house);
      if (house && !house.pets.some((pet) => pet.name === data.parent)) throw refuse(`records sideworker ${where} working for a bot its workspace does not have`);
      if (house) {
        // Where it talks, and the key it runs on: its own workspace's, never another's. Its channels as Chat follows
        // them (the built-in ones too: one spawned from the web chat is there). Its `place` names its channel by
        // Household's public id (`c2`), as a bot sees it, resolved as the service resolves it (the database's ids);
        // `originPlace` and `channel` by the channel's own key.
        const channels = withBuiltinChannels(house).channels.map((channel) => channelKey(channel));
        const inChannels = (place: string | undefined, resolve: (channel: string) => string | undefined) => {
          const channel = place === undefined ? undefined : parsePlaceKey(place)?.channel;
          return place === undefined || (channel !== undefined && channels.includes(resolve(channel) ?? "\0"));
        };
        if (!inChannels(data.place, (channel) => publicChannelKey(data.house, channel)) || !inChannels(data.originPlace, (channel) => channel)) {
          throw refuse(`records sideworker ${where} in a place of a channel its workspace does not have`);
        }
        // Whose place: its own thread or its bot's (as a spawn records `place`); where it was asked, its bot's own or
        // an inbox (`originPlace`). Never another bot's of its workspace.
        const placePet = data.place === undefined ? undefined : parsePlaceKey(data.place)?.pet;
        const originPet = data.originPlace === undefined ? undefined : parsePlaceKey(data.originPlace)?.pet;
        if ((placePet !== undefined && placePet !== data.name && placePet !== data.parent) || (originPet !== undefined && originPet !== data.parent)) {
          throw refuse(`records sideworker ${where} in another's place`);
        }
        if (data.channel !== undefined && !channels.includes(data.channel)) throw refuse(`records sideworker ${where} on a channel its workspace does not have`);
        const key = data.launch && household.keys.find((each) => each.name === data.launch!.key);
        if (data.launch && (!key || (key.houses !== undefined && !key.houses.includes(data.house)))) throw refuse(`records sideworker ${where} running on a key its workspace may not use`);
      }
    };
    if (has("agents")) {
      const rows = db.query<{ house: string; name: string; parent: string | null; incarnation: string | null; incarnationHouse: string | null; data: string }, []>(
        has("incarnations")
          ? "SELECT a.house, a.name, a.parent, a.incarnation, i.house AS incarnationHouse, a.data FROM agents a LEFT JOIN incarnations i ON i.id = a.incarnation WHERE a.role = 'sideworker'"
          : "SELECT house, name, parent, incarnation, NULL AS incarnationHouse, data FROM agents WHERE role = 'sideworker'",
      ).all();
      for (const row of rows) {
        let record: unknown;
        try { record = JSON.parse(row.data); } catch { throw refuse("records a sideworker it cannot read"); }
        checkWorker(record, row);
      }
    }
    // A database from before the agents' records keeps its sideworkers under a key: read as the migration reads it
    // (only there: with the table, the key is no record of anything).
    if (!has("agents") && has("state")) {
      const legacy = db.query<{ value: string }, [string]>("SELECT value FROM state WHERE key = ?").get(LEGACY_AGENT_KEYS.sideworkers)?.value;
      if (legacy !== undefined) {
        let list: unknown;
        try { list = JSON.parse(legacy); } catch { throw refuse("records sideworkers it cannot read"); }
        if (!Array.isArray(list)) throw refuse("records sideworkers it cannot read");
        for (const record of list) checkWorker(record);
      }
    }
    if (!has("home_owners")) return [];
    const rows = db.query<{ house: string; name: string; incarnation: string; owner_house: string | null; owner_name: string | null }, []>(
      "SELECT h.house, h.name, h.incarnation, i.house AS owner_house, i.name AS owner_name FROM home_owners h LEFT JOIN incarnations i ON i.id = h.incarnation",
    ).all();
    const childOf = db.query<{ one: number }, [string, string, string]>("SELECT 1 AS one FROM incarnations WHERE house = ? AND name = ? AND parent = ? LIMIT 1");
    for (const row of rows) {
      if (!NAME_PATTERN.test(row.house) || !PET_NAME_PATTERN.test(row.name) || !HOME_VOLUME.test(homeVolume(row.house, row.name))) throw refuse("records a home under a name Household does not take");
      if (row.owner_house !== row.house) throw refuse(`records the home of ${shownName(`${row.house}/${row.name}`)} as another workspace's bot's`);
      // Its own, or its sideworker's: a deletion of its owner takes it, so never another bot's.
      if (row.owner_name !== row.name && !childOf.get(row.house, row.name, row.incarnation)) throw refuse(`records the home of ${shownName(`${row.house}/${row.name}`)} as another bot's`);
    }
    return rows.map((row) => ({ house: row.house, pet: row.name }));
  }
}

/**
 * The sideworkers the backup's database at `path` (the import's own unpacked copy) has still starting (their task not
 * given yet), in `agents` or under the key of a database from before them: each marked restored there, before anything
 * is restored, so its start, when Household starts, says in its bot's place that its task is sent again. Their names.
 */
function markRestoredStarts(path: string): string[] {
  const db = new Database(path);
  try {
    const has = (table: string) => !!db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    const marked: string[] = [];
    const restored = (record: { house?: string; name?: string; starting?: Record<string, unknown> }) => {
      if (!record.starting) return record;
      marked.push(`${record.house}/${record.name}`);
      return { ...record, starting: { ...record.starting, restored: true } };
    };
    if (has("agents")) {
      for (const row of db.query<{ agent_id: string; data: string }, []>("SELECT agent_id, data FROM agents WHERE role = 'sideworker'").all()) {
        const record = JSON.parse(row.data) as { starting?: Record<string, unknown> };
        if (record.starting) db.run("UPDATE agents SET data = ? WHERE agent_id = ?", [JSON.stringify(restored(record)), row.agent_id]);
      }
    }
    if (!has("agents") && has("state")) {
      const legacy = db.query<{ value: string }, [string]>("SELECT value FROM state WHERE key = ?").get(LEGACY_AGENT_KEYS.sideworkers)?.value;
      if (legacy !== undefined) db.run("UPDATE state SET value = ? WHERE key = ?", [JSON.stringify((JSON.parse(legacy) as object[]).map(restored)), LEGACY_AGENT_KEYS.sideworkers]);
    }
    return marked;
  } finally {
    db.close();
  }
}

/** The bytes free on the disk of `path` (that exists). */
const freeOn = (path: string) => { const { bavail, bsize } = statfsSync(path); return bavail * bsize; };
/** `path`, or the nearest folder above it that is there (a state dir not made yet). */
function existingAncestor(path: string): string {
  let at = path;
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  return at;
}

/** An archive's name as a parked entry's label: short (its full name is the entry's). */
const shortLabel = (name: string) => (name.length > 64 ? `${name.slice(0, 61)}...` : name);

/** A database's side files: its write-ahead log and its index, or its rollback journal. */
const SQLITE_SIDECARS = ["-wal", "-shm", "-journal"];
/** A database is its file and, while open or after a crash, its side files: they go together (one left would be applied to another). */
const databaseFiles = (path: string) => [path, ...SQLITE_SIDECARS.map((suffix) => `${path}${suffix}`)];

/**
 * `house import`, with the daemon stopped (the caller's check): restores an export (see `BACKUP`). Its pets are
 * the restored config's; their volumes are named here, never by the archive. Refuses a pet whose container is
 * running or is another Household's (names are global), and, unless `force`, anything it would replace: a
 * config, a database, a TLS dir, a pet's home with files. With `force` the config, the database and the TLS dir
 * are moved aside to `*.bak-<UTC time>` (the TLS dir whole, so no old leaf stays: the next start makes one for the
 * restored CA); nothing is deleted, and each home is replaced. Every refusal comes before any change. An archive of another
 * Household version is restored with a warning; one whose schema or format is newer, refused. What it holds that this
 * Household cannot use (a data contributor's it does not have, or newer data than it reads, a home or skills no restored
 * bot or workspace has, an entry it does not know) is parked in the state dir (app/parked.ts): never dropped, never
 * restored where it would be used. Stops at the next step once `signal` aborts; the unpacked archive (keys and tokens in
 * plain form) is always removed.
 */
/**
 * The plugins an archive lists that this Household lacks: shipped with it they are not, and no local copy of theirs is in
 * its state dir (a local plugin's code is never in a backup: `house plugin add` brings it back).
 */
export function lackedPlugins(listed: readonly ManifestPlugin[], bundled: readonly { manifest: unknown }[], stateDir: string): ManifestPlugin[] {
  const shipped = new Set(bundled.map(({ manifest }) => (manifest as { household?: { id?: unknown } } | undefined)?.household?.id));
  return listed.filter((plugin) => !(plugin.source === "bundled" && shipped.has(plugin.id)) && !existsSync(join(pluginsDir(stateDir), plugin.id)));
}

export async function importHousehold(deps: BackupDeps, file: string, options: { force?: boolean; signal?: AbortSignal } = {}): Promise<void> {
  const { paths, runtime, log } = deps;
  // One backup or restore at a time: the caller's lock (taken before it asked whether a daemon runs), or its own.
  const held = deps.lock ?? takeBackupLock(paths.stateDir, "import");
  // A restore cut off midway that this one took over: its record is kept as this one's until this one commits (a
  // refusal before then leaves it as it was), and merged into this one's then.
  const prior = held.previous?.kind === "import" && held.previous.phase?.name === "committing" ? held.previous.phase : undefined;
  const lost = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, lost.signal]) : lost.signal;
  try {
    held.lock.update({ mode: "standalone", phase: prior ?? { name: "checking" } });
    // Kept fresh while it unpacks and checks (it may take long): one that loses it stops at its next step.
    held.lock.beat((error) => lost.abort(error), deps.heartbeatMs);
    // What a backup that is gone left paused: resumed first (one of this lock's own holder never is).
    await cleanUpAfter(paths.stateDir, runtime, log, held.lock.nonce);
    await importHeld(deps, held.lock, file, { ...options, signal }, prior);
    held.lock.release({ committed: true });
    writeImportIdentity(paths.stateDir, undefined);
  } catch (error) {
    // Cut off midway (committing, or a cut-off restore's record kept): the lock stays, failed, so nothing starts on half a
    // restore. Even when saying so fails, its record stays: a committing lock is never given up but on success.
    if (held.lock.state.phase?.name === "committing") held.lock.fail();
    throw (lost.signal.aborted && signal.reason instanceof Error ? signal.reason : error);
  } finally {
    if (!deps.lock) releaseHeld(held, paths.stateDir);
  }
}

type Committing = Extract<ImportPhase, { name: "committing" }>;

/**
 * This restore's record merged into `prior`'s (a restore cut off midway it runs again): what `prior` moved aside are the
 * originals, put back by an abandon; a path `prior` already moved or wrote holds `prior`'s restore, so this one's move of
 * it is not of an original; one `prior` had yet to move is this one's original.
 */
function mergeCutOff(prior: Committing, planned: Committing): Committing {
  // Decided by the disk too, as an abandon decides (a move done but not recorded, its record's write failed or cut off):
  // its aside there is an original, kept in the record so an abandon still puts it back.
  const priorMoved = prior.moved.filter((each) => each.done || lstatSync(each.aside, { throwIfNoEntry: false })).map((each) => ({ ...each, done: true as const }));
  // A path `prior` planned to write where it planned no move was not there before it (M2): whatever is there now is
  // `prior`'s (a write done, or cut off before it was recorded), never an original.
  const createdByPrior = (path: string) => prior.written.some((each) => each.path === path) && !prior.moved.some((each) => each.path === path);
  const touched = (path: string) => priorMoved.some((each) => each.path === path) || createdByPrior(path) || prior.written.some((each) => each.path === path && each.done);
  const moved = [...priorMoved, ...planned.moved.filter((each) => !touched(each.path))];
  const written = [...prior.written.filter((each) => each.done), ...planned.written.filter((each) => !prior.written.some((done) => done.done && done.path === each.path))];
  const homes = [...prior.homes.filter((each) => each.done), ...planned.homes.filter((each) => !prior.homes.some((done) => done.done && done.path === each.path))];
  return { ...prior, moved, written, homes };
}

/**
 * Whether a restore that writes `writes` and replaces `replaces` is the same operation as `prior` (a restore cut off
 * midway): the very same paths, nothing more or less. Another backup (with a TLS dir, an install key, keys or homes the
 * other has not) is not: merged, the record would no longer say what an abandon puts back.
 */
function sameOperation(prior: Committing, writes: readonly string[], replaces: readonly string[]): boolean {
  const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().every((each, at) => each === [...b].sort()[at]);
  return same(prior.written.map(({ path }) => path), writes) && same(prior.homes.map(({ path }) => path), replaces);
}

/** The import itself, its lock held: `lock` records its phase (what it moves aside, writes and replaces) before it commits. */
async function importHeld(
  { paths, runtime, log, now = () => new Date(), contributors = knownDataContributors(), freeBytes = freeOn, bundled = bundledPlugins(), signinFolders = knownSigninFolders() }: BackupDeps,
  lock: BackupLock,
  file: string,
  { force = false, signal }: { force?: boolean; signal?: AbortSignal } = {},
  prior?: Committing,
): Promise<void> {
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new HouseholdError(`no such file: ${file}`);
  // A restore cut off midway is finished only on the owner's explicit say (what it moved aside may already be all of
  // what would be replaced, so nothing else would ask): its record stays as it is.
  if (prior && !force) throw new HouseholdError(`a restore stopped midway at ${prior.at}: finish it with \`house import --force <file>\`, or put back what it moved aside with \`house import --abandon\``);
  // A sign-in being saved or checked here (a stage, a candidate: A3): refused before anything changes, whatever --force
  // says. Recovery never promotes, and a restored key of the same name and marker must not meet an unfinished save.
  for (const folder of signinFolders) {
    // Absent: nothing to check. A link or anything not a plain folder: refused by the restore's own checks below, in their
    // words. One that can't be looked at: refused here (fail closed).
    const kind = await plainEntryKind(dirname(paths.configFile), [folder], folder).catch(() => "error" as const);
    if (kind === "error") throw new HouseholdError(`the sign-in folder ${folder} can't be read: nothing was restored; fix its permissions and try again`);
    if (kind !== "folder") continue;
    let found: { pending: string[]; unreadable: string[] };
    try { found = await pendingKeys(join(dirname(paths.configFile), folder)); } catch { throw new HouseholdError(`the sign-in folder ${folder} can't be read: nothing was restored; fix its permissions and try again`); }
    if (found.unreadable.length) throw new HouseholdError(`the sign-in data of ${found.unreadable.map((key) => `key ${key}`).join(", ")} can't be read: nothing was restored; fix its permissions (or remove the key) and try again`);
    if (found.pending.length) throw new HouseholdError(`a sign-in of ${found.pending.map((key) => `key ${key}`).join(", ")} was being saved or checked when Household last stopped: nothing was restored (--force doesn't skip this). Start Household once so it finishes; if it stays, sign that key in again or remove it, then restore`);
  }
  // The archive unpacked (every secret in it): in the state dir (0700), swept by the next export, import or start if
  // this one is killed.
  const staging = newStaging(paths.stateDir, "import", lock.nonce);
  const skillStorage = new HostHomeStorage(houseSkillsRoot(paths.stateDir));
  const cancelSkills = () => skillStorage.cancel();
  signal?.addEventListener("abort", cancelSkills, { once: true });
  try {
    const unpacked = join(staging, "archive"); // beside it, out of the archive's reach: the checked copies
    mkdirSync(unpacked);
    await unpackFile(file, unpacked, MAX_UNPACKED_BYTES, signal, (bytes) => {
      const free = freeBytes(unpacked);
      if (free < bytes + 1024 ** 3) throw new HouseholdError(`not enough free space to unpack this backup: it takes ${Math.ceil(bytes / 1024 ** 3)} GiB and a margin, and ${Math.floor(free / 1024 ** 3)} GiB are free where it is unpacked (${paths.stateDir}): nothing was restored (a restore needs about twice the backup's size)`);
    });
    signal?.throwIfAborted();
    const root = realpathSync(unpacked);
    // What it reads must be the archive's own: no link to elsewhere, at any level.
    const entry = (name: string, kind: "file" | "dir" = "file") => {
      const path = join(unpacked, name);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      const right = kind === "file" ? stat?.isFile() : stat?.isDirectory();
      if (!right || !realpathSync(path).startsWith(`${root}/`)) throw new HouseholdError(`not a Household backup: no ${name} in ${file}`);
      return path;
    };
    const manifestText = readFileSync(entry(BACKUP.manifest), "utf8");
    const manifest = parseManifest(manifestText);
    const { household: from, schema: archived, created } = manifest;
    log(`archive from Household ${from.version}${from.commit ? ` at ${from.commit}` : ""} (schema ${archived}), made ${created}`);
    if (from.version !== VERSION) log(`warning: the archive is from Household ${from.version}, this is ${VERSION}; restoring anyway`);
    // The plugins it lists that this Household lacks (not shipped with it, no local copy here): their data comes back
    // with the database, unread until they are added (p4-design.md §7.5).
    for (const plugin of lackedPlugins(manifest.plugins ?? [], bundled, paths.stateDir)) log(`plugin ${plugin.id} ${plugin.version}: this Household lacks it: its data is kept, unread, until you add it`);
    // Its data holds secret material (a GitHub App's private keys): the archive is to be kept as its secrets are.
    // Its data holds secret material as its manifest says, and as the files it carries say: this Household's contributors'
    // data in it (from format 5 as its manifest lists it, before at a legacy contributor's own folder), whatever the
    // Household that made it listed (P6.3d review M2).
    const carriesFiles = (id: string) => manifest.format === BACKUP.format
      ? manifest.data.some((row) => row.id === id && row.files.length > 0)
      : contributors.some((each) => each.id === id && each.data.kind === "files" && each.data.legacy === true && lstatSync(join(root, each.folder), { throwIfNoEntry: false })?.isDirectory() === true);
    /** This Household's contributors whose data the archive's carried parked data holds (their indexes, checked below: M9). */
    const parkedData = new Set<string>();
    const config = entry(BACKUP.config);
    const database = entry(BACKUP.database);
    // A database's side files in the archive would be read as its own by the first open (a rollback journal applied to
    // it): a backup never holds one, so one that does is none, refused before anything opens the database.
    for (const suffix of SQLITE_SIDECARS) {
      if (lstatSync(join(root, `${BACKUP.database}${suffix}`), { throwIfNoEntry: false })) throw new HouseholdError(`not a Household backup: it holds ${BACKUP.database}${suffix} beside its database, which a backup never does`);
    }
    // The pair's proof, checked before anything here reads or changes either copy: an archive made since records it.
    if (manifest.pair) {
      if (sha256File(config) !== manifest.pair.config || sha256File(database) !== manifest.pair.database) {
        throw new HouseholdError("not a Household backup as it was made: its config and database are not the pair it was exported with (one was changed or replaced since); nothing was restored");
      }
    } else log("this archive was made before Household recorded its config and database as a pair: they are not checked as one");
    const tars = new Set(readdirSync(entry(BACKUP.volumes, "dir")));
    // Each checked whole by copying it (a link anywhere is refused): what is restored later is that clean copy.
    /** A dotfile in a folder copied for parking: never Household's, left out, said. */
    const skipped = (dir: string) => (path: string) => log(`skipped: ${shownName(`${dir}/${path}`)} (a dotfile, not Household's)`);
    const checked = (dir: string, to = join(staging, dir), dotfile: (path: string) => void = skipped(dir)) => ({ dir: to, files: copyPlainTree(entry(dir, "dir"), to, "", dotfile) });
    const tls = checked(BACKUP.tls);
    for (const name of tls.files) if (!TLS_FILES.includes(name)) log(`ignored: ${shownName(`${BACKUP.tls}/${name}`)} (a backup carries only the CA)`);
    const ca = tls.files.filter((name) => TLS_FILES.includes(name));
    // Read whole as it is restored: a CA file is a few kilobytes, so a large one is no CA.
    for (const name of ca) if (lstatSync(join(tls.dir, name)).size > 1024 ** 2) throw new HouseholdError(`not a Household backup: its ${BACKUP.tls}/${name} is larger than a CA file`);
    // This install's own key, when the archive has it (one made before it has none: a new key is made on the next start).
    const key = lstatSync(join(root, BACKUP.installKey), { throwIfNoEntry: false }) ? entry(BACKUP.installKey) : undefined;
    // Checked as a start would check it, before anything here moves: a key the daemon would refuse is no restore.
    const keyProblem = key ? installKeyProblem(readFileSync(key)) : undefined;
    if (keyProblem) throw new HouseholdError(`the backup's ${BACKUP.installKey} ${keyProblem}: nothing was restored (remove it from the archive to restore without it: a new one is made on start)`);
    const household = await householdConfig(config).load();
    const schema = schemaVersion(database);
    if (schema > SCHEMA_VERSION) {
      throw new HouseholdError(`the backup's database has schema ${schema}, newer than this Household knows (${SCHEMA_VERSION}): update Household first`);
    }
    // Past the frozen history, Household's own tables have their own version (a plugin's newer data only stays unused).
    const core = coreNewer(database);
    if (core) throw new HouseholdError(`the backup's database has Household's own data at version ${core.version}, newer than this Household knows (${core.latest}): update Household first`);
    // The homes it restores: the restored config's bots', and every home its database records (sideworkers', kept
    // ones, dormant bots'), checked first; one of a workspace the restored config does not have is parked (unclaimed).
    const recorded = recordedHomes(database, household);
    // A sideworker still starting when the backup was made: marked in the unpacked copy now (what the commit copies),
    // so its task is sent again and its bot's place told so.
    // Which backup this is (M1), before anything here changes its copies: its manifest, config and database as archived.
    const archive = createHash("sha256").update(JSON.stringify([createHash("sha256").update(manifestText).digest("hex"), sha256File(config), sha256File(database)])).digest("hex");
    const restarting = markRestoredStarts(database);
    const homes = [
      ...household.houses.flatMap((house) => house.pets.map((pet) => ({ house: house.name, pet: pet.name }))),
      ...recorded.filter(({ house, pet }) => household.houses.some((each) => each.name === house) && !household.houses.some((each) => each.name === house && each.pets.some((bot) => bot.name === pet))),
    ].map((home) => ({ ...home, volume: homeVolume(home.house, home.pet) }));
    const restore = homes.filter(({ volume }) => tars.has(`${volume}.tar`)).map((home) => ({ ...home, tar: entry(volumeEntry(home.volume)) }));
    /** What this restore parks (infra/parked-data.ts): set aside in the state dir, never dropped, never restored here. */
    const parking: Parking[] = [];
    /** Archive files no restored home or house names: parked as one entry, `name`, said as `label`. */
    const unclaimed = (folder: string, names: string[], name: string, label: string) => {
      if (names.length === 0) return;
      if (!names.every((each) => validRelative(each) && !each.includes("/"))) throw new HouseholdError(`not a Household backup: ${folder}/ holds a name Household does not take`);
      parking.push({ entry: { name, label, reason: "unclaimed", files: names }, from: { files: Object.fromEntries(names.map((each) => [each, entry(`${folder}/${each}`)])) } });
    };
    unclaimed(BACKUP.volumes, [...tars].filter((name) => !name.startsWith(".") && !homes.some(({ volume }) => `${volume}.tar` === name)).sort(), "volumes", "bot homes no restored bot has");

    const skillArchives: {house: string; tar: string}[] = [];
    if (manifest.format >= 4) {
      const names = readdirSync(entry(BACKUP.skills, "dir")).filter((name) => !name.startsWith("."));
      for (const house of household.houses) {
        const name = `${BACKUP.skills}/${house.name}.tar`;
        if (lstatSync(join(root, name), {throwIfNoEntry:false})) skillArchives.push({house: house.name, tar: entry(name)});
      }
      unclaimed(BACKUP.skills, names.filter((name) => !household.houses.some((house) => `${house.name}.tar` === name)).sort(), "skills", "shared skills of workspaces not restored");
    }
    // The contributors' data their declarations put in a backup (core/backup-data.ts), checked before any change: from
    // format 5 as its manifest lists it, under `data/<id>/`; before, at a legacy contributor's own folder's name.
    /** Lines said once the restore is done: what the owner signs in to again. */
    const notes: string[] = [];
    const restoresOf = (contributor: FilesContributor, from: string) => {
      const folder = credentialRoot(paths.configFile, contributor);
      return contributorFiles(contributor, household.keys).map((file) => {
        const content = readDataFile(contributor, from, file);
        assertDataDestination(contributor, folder, file);
        return { contributor, file, content, folder, target: dataTarget(folder, file) };
      });
    };
    let auth: ReturnType<typeof restoresOf>;
    if (manifest.format === BACKUP.format) {
      // It holds exactly the files its manifest lists: a dotfile there is no Household's either.
      const data = checked(BACKUP.data, join(staging, BACKUP.data), (path) => { throw new HouseholdError(`not a Household backup: ${shownName(`${BACKUP.data}/${path}`)} is not in its manifest`); });
      const listed = manifest.data.flatMap((archived) => archived.files.map((path) => `${archived.id}/${path}`));
      if (listed.length !== data.files.length || !listed.every((path) => data.files.includes(path))) {
        throw new HouseholdError(`not a Household backup: ${BACKUP.data}/ does not hold what its manifest lists`);
      }
      auth = manifest.data.flatMap((archived) => {
        const contributor = filesContributors(contributors).find((each) => each.id === archived.id);
        const from = join(data.dir, archived.id);
        // One this Household does not have, or whose data is newer than it reads: parked whole.
        if (!contributor || archived.version > contributor.data.version) {
          for (const key of contributor?.keys(household.keys) ?? []) notes.push(`${contributor!.data.label} ${key.name}: its data in this backup is newer than this Household reads, so it is parked: update Household, or sign in again`);
          if (archived.files.length) parking.push({ entry: { name: archived.id, label: archived.label, reason: contributor ? "newer" : "unknown", data: { id: archived.id, version: archived.version }, files: archived.files }, from: { dir: from } });
          return [];
        }
        const keys = contributor.keys(household.keys);
        for (const path of archived.files) {
          if (!declaredFile(contributor.data, path, keys)) throw new HouseholdError(`${contributor.data.label}: the backup's ${BACKUP.data}/${archived.id}/${path} is not one it keeps for the backup's keys`);
        }
        return restoresOf(contributor, from);
      });
      // A contributor the Household that made it did not have (or left out on purpose, said below): its keys sign in again.
      for (const contributor of filesContributors(contributors)) {
        if (manifest.data.some((archived) => archived.id === contributor.id) || manifest.excluded.some((left) => left.id === contributor.id)) continue;
        for (const key of contributor.keys(household.keys)) notes.push(`${contributor.data.label} ${key.name}: not in this backup (the Household that made it did not have it): sign in again`);
      }
      // One a backup leaves out on purpose: so do its keys.
      for (const left of manifest.excluded) {
        // Named as this Household names it: an archive's label is only ever shown as the archive's.
        const contributor = contributors.find((each) => each.id === left.id);
        for (const key of contributor?.keys(household.keys) ?? []) notes.push(`${contributor!.data.label} ${key.name}: not in backups, on purpose: sign in again`);
      }
    } else {
      auth = filesContributors(contributors).flatMap((contributor) => (contributor.data.legacy ? restoresOf(contributor, join(root, contributor.folder)) : []));
    }
    // What the archive's root holds that this Household does not know: parked as it is.
    const known = new Set<string>([BACKUP.manifest, BACKUP.config, BACKUP.database, BACKUP.tls, BACKUP.volumes, BACKUP.skills, BACKUP.installKey,
      ...(manifest.format === BACKUP.format ? [BACKUP.data, BACKUP.parked] : filesContributors(contributors).filter((each) => each.data.legacy).map((each) => each.folder))]);
    const prefix = manifest.format === BACKUP.format ? "unknown" : "legacy";
    for (const name of readdirSync(root).filter((name) => name.startsWith("."))) log(`skipped: ${shownName(name)} (a dotfile, not Household's)`);
    for (const name of readdirSync(root).filter((name) => !name.startsWith(".") && !known.has(name)).sort()) {
      if (!validRelative(`${prefix}-${name}`)) throw new HouseholdError("not a Household backup: it holds a name Household does not take");
      if (lstatSync(join(root, name)).isDirectory()) {
        mkdirSync(join(staging, "parking"), { recursive: true });
        const copy = checked(name, join(staging, "parking", name));
        if (copy.files.length) parking.push({ entry: { name: `${prefix}-${name}`, label: shortLabel(name), reason: "unknown", files: copy.files }, from: { dir: copy.dir } });
      } else {
        parking.push({ entry: { name: `${prefix}-${name}`, label: shortLabel(name), reason: "unknown", files: [name] }, from: { files: { [name]: entry(name) } } });
      }
    }
    // Parked data the backup carried on: each restore folder checked whole, as it is.
    const carried: { restore: string; dir: string; already: boolean }[] = [];
    if (manifest.format === BACKUP.format) {
      const there = lstatSync(join(root, BACKUP.parked), { throwIfNoEntry: false }) ? readdirSync(entry(BACKUP.parked, "dir")).filter((name) => !name.startsWith(".")) : [];
      if (there.length !== manifest.parked.length || !there.every((name) => manifest.parked.includes(name))) {
        throw new HouseholdError(`not a Household backup: ${BACKUP.parked}/ does not hold what its manifest lists`);
      }
      if (manifest.parked.length) mkdirSync(join(staging, "parked-in"));
      for (const restore of manifest.parked) {
        const dir = join(staging, "parked-in", restore);
        const carriedIndex = copyParked(entry(`${BACKUP.parked}/${restore}`, "dir"), dir, `the backup's ${BACKUP.parked}/${restore}`, skipped(`${BACKUP.parked}/${restore}`));
        for (const each of carriedIndex.entries) if (each.data && each.files.length) parkedData.add(each.data.id);
        // The same folder there already (the same backup restored again): decided now, so the commit only copies.
        carried.push({ restore, dir, already: parkedAlready(paths.stateDir, restore, dir) });
      }
    }
    // Whose secrets it may hold, said once its carried parked data is read too (an older archive lists none, or only some).
    const holders = [...new Set([...(manifest.pluginsHoldingSecrets ?? []), ...carriedHolders(contributors, (id) => carriesFiles(id) || parkedData.has(id))])].sort();
    const holding = holdsSecretsNote(holders, (id) => pluginLabel(bundled, id));
    if (holding) log(holding);
    // What it parks, recorded as a reader reads it, now: a name it cannot record refuses here, before any change.
    const parkedAt = now();
    const parkIndex = parking.length ? planParked({ created, household: from.version }, parkedAt.toISOString(), parking) : undefined;

    // Room for the homes and skills where they are restored too (as much again as they take in the backup), and for
    // what is parked in the state dir (a parked home's tar is as big as a home).
    const parkedTotal = [...parking.map(({ from }) => ("dir" in from ? sizeOf(from.dir) : Object.values(from.files).reduce((sum, path) => sum + lstatSync(path).size, 0))),
      ...carried.filter(({ already }) => !already).map(({ dir }) => sizeOf(dir))].reduce((sum, size) => sum + size, 0);
    const homesTotal = [...restore.map(({ tar }) => tar), ...skillArchives.map(({ tar }) => tar)].reduce((sum, tar) => sum + lstatSync(tar).size, parkedTotal);
    const homesFree = freeBytes(existingAncestor(paths.stateDir));
    if (homesTotal > 0 && homesFree < homesTotal + 1024 ** 3) {
      throw new HouseholdError(`not enough free space to restore the bots' homes and parked data: they take ${Math.ceil(homesTotal / 1024 ** 3)} GiB and a margin, and ${Math.floor(homesFree / 1024 ** 3)} GiB are free where they go (${paths.stateDir}): nothing was restored (a restore needs about twice the backup's size)`);
    }
    const mine = instanceId(paths.stateDir);
    const blocked: string[] = [];
    for (const { house, pet } of homes) {
      const info = await runtime.container(petContainer(house, pet));
      if (!info) continue;
      const owner = ownerOf(info);
      if (owner !== mine) {
        const whose = owner ? `another Household's (instance ${owner})` : "not Household's";
        blocked.push(`the VM ${info.name} is ${whose}: its home is not this Household's to replace`);
      } else if (["running", "paused", "starting", "stopping", "unknown"].includes(info.state)) {
        // On its way up or down, or with an agent in a state the runtime cannot read, a VM may write its home too.
        blocked.push(`bot ${house}/${pet} is ${info.state}: stop it first (msb stop ${info.name})`);
      }
    }
    // Any VM of this Household alive or on its way, whatever it is (a bot, a sideworker, one no config names): the
    // database it runs on is replaced, and it may write a home being restored.
    for (const info of await runtime.listContainers(ownedLabel(mine))) {
      if (!["running", "paused", "starting", "stopping", "unknown"].includes(info.state) || blocked.some((line) => line.includes(`msb stop ${info.name})`))) continue;
      blocked.push(`the VM ${info.name} is ${info.state}: stop it first (msb stop ${info.name})`);
    }
    if (blocked.length > 0) throw new HouseholdError(blocked.join("\n"));
    const present = [paths.configFile, ...databaseFiles(paths.database), ...(ca.length > 0 ? [paths.tlsDir] : []), ...(key ? [installKeyFile(paths.stateDir)] : []), ...new Set(auth.map(({ target }) => target))].filter((path) => existsSync(path));
    const used: string[] = [];
    for (const { volume } of restore) if (await runtime.volumeHasFiles(volume)) used.push(volume);
    const usedSkills: string[] = [];
    for (const house of household.houses) if (await skillStorage.volumeHasFiles(house.name)) usedSkills.push(house.name);
    if (!force && (present.length > 0 || used.length > 0 || usedSkills.length > 0)) {
      const what = [...present, ...used.map((volume) => `volume ${volume} (has files)`), ...usedSkills.map(house => `workspace ${house}'s shared skills (has files)`)];
      throw new HouseholdError(
        `would replace:\n  ${what.join("\n  ")}\nrun again with --force: the config, the database${key ? ", TLS and this Household's own secret are" : " and TLS are"} moved aside to *.bak-<time>, the homes replaced`,
      );
    }

    signal?.throwIfAborted();
    // A config or database that is a link is replaced as the file itself, never through the link (its write count would
    // be another file's): refused, before anything moves, as a migration restore refuses it.
    for (const [what, path] of [["config", paths.configFile], ["database", paths.database]] as const) {
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new HouseholdError(`the ${what} ${path} is a link: a restore replaces the file itself, so it is refused here; put the file in its place (or point HOUSEHOLD_CONFIG_DIR at its folder), then import`);
    }
    // What this restore writes and replaces: recorded in its phase, and, over a restore cut off midway, the same as that
    // one's or refused (a change of operation, another backup, is never merged into its record: it is abandoned first).
    const writes = [paths.configFile, paths.database, ...(ca.length > 0 ? [paths.tlsDir] : []), ...(key ? [installKeyFile(paths.stateDir)] : []), ...new Set(auth.map(({ target }) => target)), ...skillArchives.map(({ house }) => join(houseSkillsRoot(paths.stateDir), house))];
    const replaces = restore.map(({ volume }) => `volume ${volume}`);
    if (prior) {
      // Only the very backup it was installing finishes it: anything else, or what can't be told, waits for its abandon.
      const abandonFirst = `abandon it first with \`house import --abandon\` (\`house import --abandon --yes\` if it says something it moved aside is missing), then import this one`;
      const identity = readImportIdentity(paths.stateDir);
      if (!identity || identity.suffix !== prior.suffix) throw new HouseholdError(`a restore stopped midway at ${prior.at}, and which backup it was installing is not recorded (a Household before this one ran it): nothing was changed. To be sure it is never mixed with another, ${abandonFirst}`);
      if (identity.abandoning) throw new HouseholdError(`an abandon of the restore stopped midway at ${prior.at} was begun: nothing was changed. Finish it with \`house import --abandon\` (\`house import --abandon --yes\` if it says something it moved aside is missing), then import`);
      if (identity.archive !== archive) throw new HouseholdError(`a restore stopped midway at ${prior.at} of another backup than this one: nothing was changed. Finish that restore with its own backup (\`house import --force <its file>\`), or ${abandonFirst}`);
    }
    if (prior && !sameOperation(prior, writes, replaces)) {
      throw new HouseholdError(`a restore stopped midway at ${prior.at} of another backup than this one (it writes and replaces other things): nothing was changed. Finish that restore with its own backup (\`house import --force <its file>\`), or abandon it first with \`house import --abandon\` (\`house import --abandon --yes\` if it says something it moved aside is missing), then import this one`);
    }
    // The config's write count, checked before anything moves: a damaged one, or one with no room left, refuses here.
    preflightConfigCount(paths.configFile);
    // The parked store's lock, taken before the commit (a wait or a refusal here changes nothing), held through it.
    const parkedHold = parkIndex || carried.length ? await holdFileLock(parkedLock(paths.stateDir), 30_000) : undefined;
    const restored: string[] = [];
    try {
      const skillsRoot = houseSkillsRoot(paths.stateDir);
      // A suffix nothing is set aside under yet (two restores in one second never meet).
      const base = backupStamp(now());
      const asidesOf = (suffix: string) => [...present.map((path) => asideName(path, paths.database, suffix)), ...usedSkills.map((house) => join(skillsRoot, `${house}${suffix}`))];
      let stamp = base;
      for (let n = 2; asidesOf(`.bak-${stamp}`).some((path) => lstatSync(path, { throwIfNoEntry: false })); n++) stamp = `${base}-${n}`;
      const suffix = `.bak-${stamp}`;
      // Recorded before the first change, and each step as it is done: a restore cut off from here on is one
      // `house import --abandon` undoes exactly as far as it got.
      const planned: Committing = {
        name: "committing", suffix: stamp, at: now().toISOString(),
        moved: [...present.map((path) => ({ path, aside: asideName(path, paths.database, suffix) })), ...usedSkills.map((house) => ({ path: join(skillsRoot, house), aside: join(skillsRoot, `${house}${suffix}`) }))],
        written: writes.map((path) => ({ path })),
        homes: replaces.map((path) => ({ path })),
      };
      let phase = prior ? mergeCutOff(prior, planned) : planned;
      // Which backup it installs, recorded before its first change (a retry over it is checked against it).
      if (!prior) writeImportIdentity(paths.stateDir, { suffix: phase.suffix, archive });
      lock.update({ phase });
      const done = (list: "moved" | "written" | "homes", path: string) => {
        phase = { ...phase, [list]: (phase[list] as { path: string; done?: true }[]).map((each) => (each.path === path ? { ...each, done: true as const } : each)) };
        lock.update({ phase });
      };
      for (const path of present) {
        const to = asideName(path, paths.database, suffix);
        renameSync(path, to);
        done("moved", path);
        log(`moved aside: ${path} → ${to}`);
      }
      mkdirSync(dirname(paths.configFile), { recursive: true });
      // A counted write (infra/config-count.ts), whole, 600 (it holds the keys and bot tokens).
      replaceConfigWhole(paths.configFile, readFileSync(config));
      done("written", paths.configFile);
      restored.push("config");
      log(`config: ${paths.configFile}`);
      mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
      copyFileSync(database, paths.database);
      chmodSync(paths.database, 0o600);
      // On disk before it is recorded written (Opus m4): a crash never leaves an empty database with the lock cleared.
      syncFile(paths.database);
      syncFolder(paths.stateDir);
      done("written", paths.database);
      restored.push("database");
      log(`database: ${paths.database} (schema ${schema})`);
      // The run that owned the approvals here is not the one of the records restored (this install's own backup
      // included): without a lineage, whatever the archive left waiting is cancelled at the next start, never decided.
      rmSync(approvalRunFile(paths.stateDir), { force: true });
      if (ca.length > 0) {
        mkdirSync(paths.tlsDir, { mode: 0o700 });
        for (const name of ca) writeNewSynced(join(paths.tlsDir, name), readFileSync(join(tls.dir, name)));
        syncFolder(paths.tlsDir);
        done("written", paths.tlsDir);
        restored.push("tls"); // the same CA: pets keep trusting it
        log(`tls: ${paths.tlsDir}`);
      }
      if (key) {
        writeNewSynced(installKeyFile(paths.stateDir), readFileSync(key));
        syncFolder(paths.stateDir);
        done("written", installKeyFile(paths.stateDir));
        restored.push("install key");
        log(`${BACKUP.installKey}: this install's key`);
      }
      // Each target (a key's folder, or a file) published whole, never over anything: one cut off leaves it whole or
      // not there, never a partial file in a rerun's way.
      for (const target of new Set(auth.map(({ target }) => target))) {
        const of = auth.filter((each) => each.target === target);
        const { contributor, folder } = of[0]!;
        // What a cut-off run left being made beside it goes first (never in anyone's way, tokens in it).
        sweepStagedBeside(target);
        for (const group of byTarget(of)) publishTarget(folder, group);
        done("written", target);
        for (const { file } of of) {
          const what = `${contributor.data.label} ${file.key?.name ?? file.path}`;
          restored.push(what);
          log(`${what}: dedicated authentication restored`);
        }
      }
      // Parked: in the state dir, where nothing of it is used; said, until the owner takes it back or removes it.
      if (parkIndex) {
        const dir = writeParked(paths.stateDir, `${backupStamp(parkedAt)}-${randomBytes(2).toString("hex")}`, parkIndex, parking, parkedHold?.refresh);
        restored.push("parked data");
        for (const each of parkIndex.entries) log(parkedLine(dir, parkIndex, each, contributors));
      }
      for (const { restore, dir, already } of carried) {
        const placed = carryIn(paths.stateDir, restore, dir, already, parkedHold?.refresh);
        restored.push(`parked data ${restore}`);
        log(already ? `parked data carried on: ${placed} (there already, the same)` : `parked data carried on: ${placed}`);
      }
      // Preserve previous shared folders alongside restored state, including for old format-3 imports.
      for (const house of usedSkills) {
        renameSync(join(houseSkillsRoot(paths.stateDir), house), join(houseSkillsRoot(paths.stateDir), `${house}${suffix}`));
        done("moved", join(skillsRoot, house));
        log(`moved aside: workspace ${house}'s shared skills → ${join(houseSkillsRoot(paths.stateDir), `${house}${suffix}`)}`);
      }
      for (const {house, tar} of skillArchives) {
        signal?.throwIfAborted();
        await skillStorage.loadVolume(house, tar, phase.suffix);
        done("written", join(skillsRoot, house));
        restored.push(`workspace ${house}'s shared skills`);
      }
      for (const { volume, tar } of restore) {
        signal?.throwIfAborted();
        await runtime.loadVolume(volume, tar, phase.suffix);
        done("homes", `volume ${volume}`);
        restored.push(`volume ${volume}`);
        log(`volume ${volume}: ${used.includes(volume) ? "replaced" : "restored"}`);
      }
    } catch (error) {
      log(`restored before the failure: ${restored.join(", ") || "nothing"}`);
      throw error;
    } finally {
      parkedHold?.release();
    }
    for (const worker of restarting) notes.push(`sideworker ${worker} was starting when the backup was made: its task is sent again once Household starts (its bot's place says so)`);
    for (const note of notes) log(note);
    log("next: `house doctor`, then `house start`");
  } finally {
    signal?.removeEventListener("abort", cancelSkills);
    dropStaging(staging);
  }
}

/** `household.db-wal` goes aside as `household.db.bak-<time>-wal`, where SQLite looks for the `.bak` database's WAL. */
function asideName(path: string, database: string, suffix: string): string {
  return path.startsWith(`${database}-`) ? `${database}${suffix}${path.slice(database.length)}` : `${path}${suffix}`;
}
