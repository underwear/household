import { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { createHmac } from "node:crypto";
import { isMap, isSeq } from "yaml";
import { archivedInboxRename, CONFIG_MIGRATIONS, CONFIG_VERSION, inboxRenames, type ConfigMigration } from "../infra/config-migrations";
import { alertScope, INBOX_RENAMES_KEY } from "./house-inboxes";
import { DELETIONS_KEY } from "./deletions";
import { inboxSuppression } from "./inbox-masking";
import { upgradeAlertCursor } from "../infra/inbox-pollers";
import type { ConfigStore } from "../infra/config-store";
import { snapshotDatabase } from "../infra/db-snapshot";
import type { Paths } from "../infra/paths";
import type { InboxRenaming, KeyListing, KeyValueStore } from "../infra/sqlite-store";
import type { IncarnationStore } from "../infra/incarnation-store";
import { roleOf } from "../core/agent-profile";
import type { AgentRecordStore } from "../infra/agent-record-store";
import { householdRegistry, SCHEMA_VERSION } from "../infra/sqlite-store";
import { HouseholdError } from "../core/errors";
import { CORE_OWNER, MigrationRegistry, newerDatabase } from "../infra/migration-registry";
import { configVersionOf } from "../infra/yaml-doc";
import { VERSION } from "./version";

/*
 * How Household's data follows Household when it is updated. Three stores, each with its own version:
 *
 * - the database's tables: `PRAGMA user_version`, its schema migrations (infra/sqlite-schema.ts), run when it opens;
 *   that history is frozen, and from its end each owner of tables (Household's core, later each plugin) has its own
 *   list and version (`owner_versions`, infra/migration-registry.ts), run right after it;
 * - household.yaml: its `version`, the last config migration it has had (infra/config-migrations.ts);
 * - what Household keeps in the database's records (scout runs, sideworkers, capability revisions, …): the state
 *   migrations below, each recorded once it ran.
 *
 * Config and state migrations are one sequence: ids ascending, append only, never renumbered, run in order. A
 * newer store than this Household knows is refused (update Household, or restore the backup). Before anything is
 * migrated the daemon copies the config and the database aside (`backUpBeforeMigrating`): a migration is never
 * undone, a backup is restored.
 */

export interface StateContext {
  records: KeyValueStore & KeyListing & InboxRenaming & { readonly incarnations: IncarnationStore; readonly agentRecords: AgentRecordStore };
  /** For a step that reads the config or changes it with the database (`upgradeInboxes`). */
  config: Pick<ConfigStore, "document" | "renameInbox" | "load">;
  /** This install's own key (`infra/secrets.ts` `installKey`): for what a step notes of a URL, never the URL itself. */
  key: Uint8Array;
}

/**
 * A change to what Household keeps in the database's records. It must be harmless on a database that has nothing
 * of what it rewrites (a new one: it runs there too).
 */
export interface StateMigration {
  id: number;
  name: string;
  store: "state";
  run(context: StateContext): void | Promise<void>;
}

export type Migration = ConfigMigration | StateMigration;

/** Append here (an id after every config migration's and state migration's). */
export const STATE_MIGRATIONS: readonly StateMigration[] = [
  { id: 11, store: "state", name: "capability test logs kept from before they were masked are removed (their outcome went with them)", run: dropUnmaskedTestLogs },
  { id: 12, store: "state", name: "inbox ids made from what they watch are renamed (history, state, queued deliveries with them); the text inboxes brought before is hidden where it is kept", run: upgradeInboxes },
  { id: 13, store: "state", name: "every bot and running sideworker gets its incarnation", run: backfillIncarnations },
];

/**
 * Incarnations (D-37) for what was there before they were kept, once: a bot of the config its live incarnation; a
 * running sideworker its own, bound to its bot's, recorded with its record (`AgentRecordStore.identify`: where none
 * is yet). Each one's chat history is all of it (it is the same agent). No home is claimed here: whose each one is comes from the
 * conservative rule (D-38, `ownLegacyHomes`), run at each start after a fresh VM inventory. Safe to run again. The
 * sideworkers are read from the agents' records: the database's own migration (core's first step) moved them there
 * before this runs, whatever version the database is from.
 */
export async function backfillIncarnations({ records, config }: StateContext): Promise<void> {
  const household = await config.load();
  const store = records.incarnations;
  const workers = records.agentRecords.list("sideworker");
  const running = (house: string, name: string) => workers.some((worker) => worker.house === house && worker.name === name);
  for (const house of household.houses) for (const pet of house.pets) {
    if (roleOf(pet) !== "bot" || running(house.name, pet.name)) continue;
    store.ensure(house.name, pet.name, "bot", undefined, "all");
  }
  for (const worker of workers) {
    const parent = worker.parent === undefined ? undefined : store.current(worker.house, worker.parent)?.id;
    store.ensure(worker.house, worker.name, "sideworker", parent, "all");
    const own = store.current(worker.house, worker.name);
    if (own?.role === "sideworker") records.agentRecords.identify(worker.agentId, { incarnation: own.id, ...(own.parent ? { parentIncarnation: own.parent } : {}) });
  }
  // The deletions recorded before incarnations keep B5's meaning (`DeletionIntent.legacy`): none is bound to anyone.
  // Records that cannot be read are left as they are (nothing is deleted for them anyway).
  const raw = records.get(DELETIONS_KEY);
  let intents: unknown;
  try { intents = raw ? JSON.parse(raw) : undefined; } catch { intents = undefined; }
  if (Array.isArray(intents)) {
    const own = (intent: unknown): intent is Record<string, unknown> => !!intent && typeof intent === "object" && !Array.isArray(intent);
    if (intents.some((intent) => own(intent) && intent.incarnation === undefined && intent.legacy === undefined)) {
      records.set(DELETIONS_KEY, JSON.stringify(intents.map((intent) => (own(intent) && intent.incarnation === undefined ? { ...intent, legacy: true } : intent))));
    }
  }
}

/**
 * Inboxes as bots see them from this version on: never their address, nor anything made of it. Two steps, in order:
 * the ids made from what an inbox watches are renamed (`renameUrlInboxes`), then what inboxes brought before is
 * suppressed where it is kept (`suppressPreUpgradeInboxText`). Both are safe to run again: a crash runs the step it
 * stopped in again (the rename by its kept plan), before any delivery is restored.
 */
export async function upgradeInboxes(context: StateContext): Promise<void> {
  await renameUrlInboxes(context);
  await suppressPreUpgradeInboxText(context);
}

/**
 * Inbox ids made from what an inbox watches (`inboxRenames`; an archived inbox's by its history,
 * `archivedInboxRename`), into chats, bots' tools and the history. Each gets the id its name gives it now, and
 * everything kept of it follows: the
 * database first (its state, history, the refs of its posts and queued deliveries: `SqliteStore.renameInbox`), then
 * the config. Planned once, from the config as it was, and the plan kept before anything moves: a crash between the
 * steps runs the same plan again on the next start, each step finding done what was done, and nothing is left under
 * either name alone. The old id stays an alias bots may still use (the inboxes plugin's tools read it).
 */
export async function renameUrlInboxes({ records, config, key }: StateContext): Promise<void> {
  // What each inbox watches by a keyed fingerprint (this install's key), never itself: what the config step checks.
  const fingerprint = (source: Record<string, unknown>) => createHmac("sha256", key).update(`inbox-source\0${JSON.stringify([source.kind, source.url ?? null, source.host ?? null, source.username ?? null, typeof source.token === "string" ? source.token.split(":")[0] : null])}`).digest("hex");
  const kept = records.get(INBOX_RENAMES_KEY);
  const plan: { house: string; from: string; to: string; source: string; archived?: true }[] = kept ? JSON.parse(kept) : await (async () => {
    const doc = await config.document();
    const rows = records.inboxesKept();
    // First every id there is (configured, archived, anything with rows), then the archives' new ids, then the
    // configured ones', none of them a reserved or planned one: two histories never merge, no rename meets another.
    const taken = new Map<string, Set<string>>();
    const takenIn = (house: string) => taken.get(house) ?? taken.set(house, new Set([...configuredNames(doc, house), ...rows.filter((each) => each.house === house).map((each) => each.inbox)])).get(house)!;
    // Archived inboxes (removed from the config, their history kept): each a neutral id, with no config step.
    const archived = rows.flatMap(({ house, inbox }) => {
      if (configuredNames(doc, house).includes(inbox)) return [];
      const to = archivedInboxRename(records.inboxArchive(house, inbox)?.kind, takenIn(house));
      takenIn(house).add(to);
      return [{ house, from: inbox, to, source: "", archived: true as const }];
    });
    const configured = (await inboxRenamesOf(config, takenIn)).map(({ house, from, to, source }) => ({ house, from, to, source: fingerprint(source) }));
    return [...archived, ...configured];
  })();
  if (!kept) records.set(INBOX_RENAMES_KEY, JSON.stringify(plan));
  for (const { house, from, to } of plan) records.renameInbox(house, from, to);
  for (const { house, from, to, source, archived } of plan) if (!archived) await config.renameInbox(house, from, to, (now) => fingerprint(now) === source);
}

/** The inbox ids the config names in a workspace. */
function configuredNames(doc: Awaited<ReturnType<ConfigStore["document"]>>, house: string): string[] {
  const inboxes = doc.getIn(["houses", house, "inboxes"]);
  return isSeq(inboxes) ? inboxes.items.flatMap((item) => (isMap(item) && typeof item.get("name") === "string" ? [String(item.get("name"))] : [])) : [];
}

async function inboxRenamesOf(config: Pick<ConfigStore, "document">, reserved: (house: string) => Set<string>) {
  const doc = await config.document();
  return inboxRenames(doc, reserved).map((rename) => {
    const inboxes = doc.getIn(["houses", rename.house, "inboxes"]);
    const item = isSeq(inboxes) ? inboxes.items.find((each) => isMap(each) && each.get("name") === rename.from) : undefined;
    const source = isMap(item) ? item.get("source") : undefined;
    return { ...rename, source: (isMap(source) ? source.toJSON() : {}) as Record<string, unknown> };
  });
}

/**
 * What inboxes brought before this version was kept with titles, links and errors made of their addresses, masked by
 * rules since replaced: it is suppressed, never masked again (`inboxSuppression`: every inbox's events, the chat
 * records of its posts, the messages queued or given to bots, its polling state; content fields to a neutral note,
 * ids, refs, times and statuses as they are; the search indexes updated for those rows). One transaction, before any
 * delivery is restored; run again, the same.
 */
export async function suppressPreUpgradeInboxText({ records, config, key }: StateContext): Promise<void> {
  const household = await config.load();
  const configured = household.houses.flatMap((house) => (house.inboxes ?? []).map((inbox) => ({ house: house.name, inbox })));
  const find = (house: string, inbox: string) => configured.find((each) => each.house === house && each.inbox.name === inbox)?.inbox;
  // An alert snapshot's cursor kept what its source said (its keys, states, titles): made opaque (`upgradeAlertCursor`).
  // Only those kinds': any other cursor is the source's own, kept byte for byte.
  const cursor = (house: string, inbox: string) => {
    const source = find(house, inbox)?.source;
    // Keyed as its polls key them (`alertScope`): converted, its alerts read as the same ones (no false transitions).
    return source && (source.kind === "grafana" || source.kind === "datadog") ? (kept: string) => upgradeAlertCursor(kept, alertScope(key, house, inbox)) : undefined;
  };
  records.transaction(() => {
    for (const { house, inbox } of records.inboxesKept()) records.suppressInbox(house, inbox, inboxSuppression(find(house, inbox)?.title ?? inbox, cursor(house, inbox)));
  });
}

/**
 * "Test install" results kept before outputs were masked when kept (`capabilities.tests.v1.*`): their output may hold a
 * value rotated or removed since, in the database and in every backup of it. Gone, with their outcome: the next test
 * of each capability makes a new one.
 */
export function dropUnmaskedTestLogs({ records }: StateContext): void {
  for (const key of records.keysWithPrefix("capabilities.tests.v1.")) records.delete(key);
}

export const MIGRATIONS: readonly Migration[] = [...CONFIG_MIGRATIONS, ...STATE_MIGRATIONS].sort((a, b) => a.id - b.id);

const APPLIED_KEY = "household.migrations.v1";

/** A state migration that ran: when, and by which Household. */
export interface AppliedMigration { id: number; name: string; at: string; by: string }

export function appliedMigrations(records: Pick<KeyValueStore, "get">): AppliedMigration[] {
  const raw = records.get(APPLIED_KEY);
  return raw ? (JSON.parse(raw) as AppliedMigration[]) : [];
}

/** What is still to run, in order: config migrations past the config's version, state ones not recorded. */
export function pendingOf(migrations: readonly Migration[], configVersion: number, applied: readonly AppliedMigration[]): Migration[] {
  const done = new Set(applied.map((each) => each.id));
  return migrations.filter((migration) => (migration.store === "config" ? migration.id > configVersion : !done.has(migration.id)));
}

/**
 * Runs what is pending, in order, each recorded as it completes (a failed one stops the rest: the next start tries
 * it again). The database's schema has been migrated already: that happens when it opens.
 */
export async function migrateHousehold({ config, records, key, migrations = MIGRATIONS, log = () => {} }: {
  config: Pick<ConfigStore, "version" | "applyMigration" | "document" | "renameInbox" | "load">;
  records: StateContext["records"];
  /** This install's own key (`StateContext.key`). */
  key: Uint8Array;
  migrations?: readonly Migration[];
  log?: (text: string) => void;
}): Promise<Migration[]> {
  const pending = pendingOf(migrations, await config.version(), appliedMigrations(records));
  // Only what changed something is news: a new database's records start empty (each step runs there too, finding
  // nothing), and a config migration that left the file as it was (one written without a version) only stamps it.
  const fresh = appliedMigrations(records).length === 0 && records.keysWithPrefix("").length === 0;
  const ran: Migration[] = [];
  for (const migration of pending) {
    let news = !fresh;
    if (migration.store === "config") {
      const applied = await config.applyMigration(migration);
      if (!applied) continue;
      news = applied === "changed";
    } else {
      await migration.run({ records, config, key });
      records.set(APPLIED_KEY, JSON.stringify([...appliedMigrations(records), { id: migration.id, name: migration.name, at: new Date().toISOString(), by: VERSION }]));
    }
    if (news) log(`migration ${migration.id} (${migration.store}): ${migration.name}`);
    ran.push(migration);
  }
  return ran;
}

/** Where each store stands against this Household, and what is still to run. */
export interface MigrationReport {
  config: { version: number; latest: number } | null;
  database: { schema: number; latest: number } | null;
  pending: { id: number; store: "config" | "state" | "database"; name: string }[];
}

/**
 * Looks at the config and a snapshot of the database (written into `dir`, consistent while a daemon writes it)
 * without changing either. A store newer than this Household throws; an owner's tables newer than `registry` knows
 * (a plugin's) do not: the database still opens, without them (`SqliteStore.dataProblems`). A required owner's do.
 */
export function inspectMigrations(paths: Pick<Paths, "configFile" | "database">, dir: string, migrations: readonly Migration[] = MIGRATIONS, registry = householdRegistry()): MigrationReport {
  let config: MigrationReport["config"] = null, database: MigrationReport["database"] = null, applied: AppliedMigration[] = [];
  let owners: ReturnType<MigrationRegistry["pending"]> = [];
  if (existsSync(paths.configFile)) {
    const version = configVersionOf(parseDocument(readFileSync(paths.configFile, "utf8")));
    if (version > CONFIG_VERSION) throw new HouseholdError(`this config (${paths.configFile}) is from a newer Household (config version ${version}); update Household`);
    config = { version, latest: CONFIG_VERSION };
  }
  if (existsSync(paths.database)) {
    const target = join(dir, "household.db");
    const schema = snapshotDatabase(paths.database, target);
    if (schema > SCHEMA_VERSION) throw newerDatabase(paths.database, `schema ${schema}`);
    database = { schema, latest: SCHEMA_VERSION };
    const db = new Database(target, { readonly: true });
    try {
      owners = registry.pending(registry.versions(db));
      applied = appliedMigrations({ get: (key) => db.query<{ value: string }, [string]>("SELECT value FROM state WHERE key = ?").get(key)?.value });
    } catch { /* a database from before its records table: none ran */ } finally {
      db.close();
    }
    const core = owners.find((owner) => owner.newer && owner.owner === CORE_OWNER);
    if (core) throw newerDatabase(paths.database, `Household's own data at version ${core.version}`);
  }
  const pending: MigrationReport["pending"] = [];
  if (database && database.schema < database.latest) pending.push({ id: database.latest, store: "database", name: `database schema ${database.schema} → ${database.latest}` });
  for (const { owner, version, latest, newer } of owners) {
    if (!newer) pending.push({ id: latest, store: "database", name: `database tables of ${owner === CORE_OWNER ? "Household" : owner} ${version} → ${latest}` });
  }
  // No config, no database: nothing to migrate (a new Household writes both at the latest).
  if (config || database) {
    for (const migration of pendingOf(migrations, config?.version ?? CONFIG_VERSION, applied)) {
      if (migration.store === "state" && !database) continue; // no records yet
      pending.push({ id: migration.id, store: migration.store, name: migration.name });
    }
  }
  return { config, database, pending };
}

/** A moment as backups are named: readable, in UTC, to the second (20261219T000400Z). */
export const backupStamp = (at: Date): string => at.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export const backupsDir = (paths: Pick<Paths, "stateDir">) => join(paths.stateDir, "backups");
const BACKUP_PREFIX = "pre-migrate-";
/** How many migration backups are kept, of Household's own and of plugins' each: the oldest go. */
const KEEP_BACKUPS = 5;
/** Whether a migration backup is one taken before a plugin's data was upgraded (`backUpDatabase` with `plugin-<id>`). */
const pluginBackup = (name: string) => /^pre-migrate-\d{8}T\d{6}Z-plugin-/.test(name);

/**
 * Copies the config and the database aside when something is to be migrated (`backups/pre-migrate-<time>`, mode
 * 700): a migration is never undone, this is restored (`house migrate restore`). Nothing is kept when nothing is
 * pending. Resolves to the backup's directory, if one was kept, and what is pending.
 */
export function backUpBeforeMigrating(paths: Pick<Paths, "configFile" | "database" | "stateDir">, { migrations = MIGRATIONS, registry, now = new Date() }: { migrations?: readonly Migration[]; registry?: MigrationRegistry; now?: Date } = {}): { dir?: string; report: MigrationReport } {
  const root = backupsDir(paths);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  privateBackups(root);
  // Named by the second; one of that second there already (a start that died within it, restarted at once by its
  // service manager) is never written over: the next free name of it.
  let dir = join(root, `${BACKUP_PREFIX}${backupStamp(now)}`);
  for (let n = 2; existsSync(dir); n++) dir = join(root, `${BACKUP_PREFIX}${backupStamp(now)}-${n}`);
  mkdirSync(dir, { mode: 0o700 });
  try {
    const report = inspectMigrations(paths, dir, migrations, registry);
    if (report.pending.length === 0) {
      rmSync(dir, { recursive: true, force: true });
      return { report };
    }
    if (existsSync(paths.configFile)) {
      copyFileSync(paths.configFile, join(dir, "household.yaml"));
      chmodSync(join(dir, "household.yaml"), 0o600);
    }
    for (const old of listBackups(paths).filter((each) => !pluginBackup(each.name)).slice(KEEP_BACKUPS)) rmSync(join(root, old.name), { recursive: true, force: true });
    return { dir, report };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Copies the database aside before a plugin's data is upgraded (`backups/pre-migrate-<time>-<label>`, mode 700, a
 * consistent snapshot while the daemon writes it): restored as any migration backup (`house migrate restore`). Resolves
 * to its directory.
 */
export function backUpDatabase(paths: Pick<Paths, "database" | "stateDir">, label: string, now = new Date()): string {
  if (!/^[a-z][a-z0-9-]{0,60}$/.test(label)) throw new Error("invalid backup label");
  const root = backupsDir(paths);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  let dir = join(root, `${BACKUP_PREFIX}${backupStamp(now)}-${label}`);
  for (let n = 2; existsSync(dir); n++) dir = join(root, `${BACKUP_PREFIX}${backupStamp(now)}-${label}-${n}`);
  mkdirSync(dir, { mode: 0o700 });
  try {
    snapshotDatabase(paths.database, join(dir, "household.db"));
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  // Only plugins' copies count against each other: Household's own pre-migrate copies are never pruned by them.
  for (const old of listBackups(paths).filter((each) => pluginBackup(each.name)).slice(KEEP_BACKUPS)) rmSync(join(root, old.name), { recursive: true, force: true });
  return dir;
}

/**
 * The backups an older Household kept (a database copied with the umask) made their owner's alone: each folder 0700,
 * each file in it 0600 (a link, in the backups or in one of them, is left as it is). One that can't be (another user's) stays as it is: a start never stops for it.
 */
function privateBackups(root: string): void {
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    try {
      // A link is never followed: only a real folder, and only the real files in it.
      if (!lstatSync(dir).isDirectory()) continue;
      chmodSync(dir, 0o700);
      for (const file of readdirSync(dir)) {
        const path = join(dir, file);
        try { if (lstatSync(path).isFile()) chmodSync(path, 0o600); } catch { /* not ours to change */ }
      }
    } catch { /* not ours to change */ }
  }
}

/** Migration backups, newest first. */
export function listBackups(paths: Pick<Paths, "stateDir">): { name: string; at: Date; files: string[] }[] {
  const root = backupsDir(paths);
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((name) => name.startsWith(BACKUP_PREFIX) && statSync(join(root, name)).isDirectory())
    .map((name) => ({ name, at: statSync(join(root, name)).mtime, files: readdirSync(join(root, name)).sort() }))
    .sort((a, b) => b.name.localeCompare(a.name));
}

/**
 * Puts a migration backup back (the daemon stopped): its config and database replace the current ones, which are
 * moved aside first (`backups/replaced-<time>`), so a restore is undone the same way.
 */
export function restoreBackup(paths: Pick<Paths, "configFile" | "database" | "stateDir">, name: string, now = new Date()): string {
  const source = join(backupsDir(paths), name);
  if (!name.startsWith(BACKUP_PREFIX) || name.includes("/") || !existsSync(source)) throw new Error(`no migration backup '${name}' (house migrate backups lists them)`);
  const aside = join(backupsDir(paths), `replaced-${backupStamp(now)}`);
  mkdirSync(aside, { mode: 0o700 });
  const files: [string, string][] = [["household.yaml", paths.configFile], ["household.db", paths.database]];
  for (const [file, current] of files) {
    if (!existsSync(join(source, file))) continue;
    if (existsSync(current)) renameSync(current, join(aside, file));
    // A database's write-ahead log belongs to the database it replaces.
    if (file === "household.db") for (const suffix of ["-wal", "-shm"]) if (existsSync(current + suffix)) renameSync(current + suffix, join(aside, file + suffix));
    copyFileSync(join(source, file), current);
    chmodSync(current, 0o600);
  }
  return aside;
}
