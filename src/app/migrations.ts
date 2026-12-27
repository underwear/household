import { Database } from "bun:sqlite";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { createHmac, randomBytes } from "node:crypto";
import { isMap, isSeq } from "yaml";
import { archivedInboxRename, CONFIG_MIGRATIONS, CONFIG_VERSION, inboxRenames, type ConfigMigration } from "../infra/config-migrations";
import { alertScope, INBOX_RENAMES_KEY } from "./house-inboxes";
import { DELETIONS_KEY } from "./deletions";
import { inboxSuppression } from "./inbox-masking";
import { upgradeAlertCursor } from "../infra/inbox-pollers";
import type { ConfigStore } from "../infra/config-store";
import { schemaVersion, snapshotDatabase } from "../infra/db-snapshot";
import { entryOf, PAIR, snapshotPair, writeProof, type PairProof, type StagedPair } from "../infra/pair-snapshot";
import { readRestoreMarker } from "../infra/restore-marker";
import { approvalRunFile } from "../infra/approval-store";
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
  const text = existsSync(paths.configFile) ? readFileSync(paths.configFile, "utf8") : undefined;
  if (text !== undefined) configVersionChecked(text, paths.configFile);
  let snapshot: string | undefined;
  if (existsSync(paths.database)) {
    snapshot = join(dir, "household.db");
    snapshotDatabase(paths.database, snapshot);
  }
  return inspectStaged({ text, label: paths.configFile }, { snapshot, label: paths.database }, migrations, registry);
}

/** A config's version, refused when it is from a newer Household (`label`: the file it was read from, as said). */
function configVersionChecked(text: string, label: string): number {
  const version = configVersionOf(parseDocument(text));
  if (version > CONFIG_VERSION) throw new HouseholdError(`this config (${label}) is from a newer Household (config version ${version}); update Household`);
  return version;
}

/**
 * `inspectMigrations` of a config's text (none: no config) and a database snapshot already taken (none: no database),
 * each said by `label` (the live file it was taken from).
 */
function inspectStaged(config: { text: string | undefined; label: string }, database: { snapshot: string | undefined; label: string }, migrations: readonly Migration[], registry: MigrationRegistry): MigrationReport {
  let report: MigrationReport["config"] = null, schemaReport: MigrationReport["database"] = null, applied: AppliedMigration[] = [];
  let owners: ReturnType<MigrationRegistry["pending"]> = [];
  if (config.text !== undefined) report = { version: configVersionChecked(config.text, config.label), latest: CONFIG_VERSION };
  if (database.snapshot !== undefined) {
    const schema = schemaVersion(database.snapshot);
    if (schema > SCHEMA_VERSION) throw newerDatabase(database.label, `schema ${schema}`);
    schemaReport = { schema, latest: SCHEMA_VERSION };
    const db = new Database(database.snapshot, { readonly: true });
    try {
      owners = registry.pending(registry.versions(db));
      applied = appliedMigrations({ get: (key) => db.query<{ value: string }, [string]>("SELECT value FROM state WHERE key = ?").get(key)?.value });
    } catch { /* a database from before its records table: none ran */ } finally {
      db.close();
    }
    const core = owners.find((owner) => owner.newer && owner.owner === CORE_OWNER);
    if (core) throw newerDatabase(database.label, `Household's own data at version ${core.version}`);
  }
  const pending: MigrationReport["pending"] = [];
  if (schemaReport && schemaReport.schema < schemaReport.latest) pending.push({ id: schemaReport.latest, store: "database", name: `database schema ${schemaReport.schema} → ${schemaReport.latest}` });
  for (const { owner, version, latest, newer } of owners) {
    if (!newer) pending.push({ id: latest, store: "database", name: `database tables of ${owner === CORE_OWNER ? "Household" : owner} ${version} → ${latest}` });
  }
  // No config, no database: nothing to migrate (a new Household writes both at the latest).
  if (report || schemaReport) {
    for (const migration of pendingOf(migrations, report?.version ?? CONFIG_VERSION, applied)) {
      if (migration.store === "state" && !schemaReport) continue; // no records yet
      pending.push({ id: migration.id, store: migration.store, name: migration.name });
    }
  }
  return { config: report, database: schemaReport, pending };
}

/** A moment as backups are named: readable, in UTC, to the second (20261219T000400Z). */
export const backupStamp = (at: Date): string => at.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export const backupsDir = (paths: Pick<Paths, "stateDir">) => join(paths.stateDir, "backups");
/** How many migration backups each pool keeps (Household's own at a start, plugins' before their data is upgraded, the copies a restore takes first): the oldest go. */
const KEEP_BACKUPS = 5;

/*
 * Migration backups (pairs-design-v3.md §4), each one folder of `backups/`: the config and the database as they were at
 * one instant (`snapshotPair`), with `pair.json`, its proof, written last: each file's digest, or that it was not there.
 * Made under a dotted name (`.<name>.partial`) and renamed to its own once whole, so a crash leaves nothing that looks
 * like a backup. Names, by what took them: `paired-<time>[-n]` before a start migrates, `paired-<time>[-n]-plugin-<id>`
 * before a plugin's data is upgraded, `pre-restore-<time>[-n]` before a restore replaces both. An older Household's
 * `pre-migrate-<time>…` (no proof) are listed and restored as theirs: unverified.
 */

/** What took a backup: a start migrating, a plugin's upgrade, or a restore (what it replaced). */
export type BackupKind = "start" | "plugin" | "pre-restore";

/** A backup's name read: whose family (paired, or an older Household's), what took it, its time and collision number. */
export interface BackupName { name: string; family: "paired" | "older"; kind: BackupKind; stamp: string; n: number; label?: string }

const STAMP = "(\\d{8}T\\d{6}Z)";
const NAMES: { family: BackupName["family"]; pattern: RegExp; kind: (label: string | undefined) => BackupKind; groups: { n: number; label?: number } }[] = [
  { family: "paired", pattern: new RegExp(`^paired-${STAMP}(?:-(\\d+))?(?:-(plugin-[a-z0-9][a-z0-9-]*))?$`), kind: (label) => (label ? "plugin" : "start"), groups: { n: 2, label: 3 } },
  { family: "paired", pattern: new RegExp(`^pre-restore-${STAMP}(?:-(\\d+))?$`), kind: () => "pre-restore", groups: { n: 2 } },
  { family: "older", pattern: new RegExp(`^pre-migrate-${STAMP}(?:-([a-z][a-z0-9-]*?))?(?:-(\\d+))?$`), kind: (label) => (label ? "plugin" : "start"), groups: { n: 3, label: 2 } },
];

/** A backup's name read (`BackupName`); undefined for anything else in `backups/`. */
export function parseBackupName(name: string): BackupName | undefined {
  for (const { family, pattern, kind, groups } of NAMES) {
    const found = pattern.exec(name);
    if (!found) continue;
    const label = groups.label === undefined ? undefined : found[groups.label];
    return { name, family, kind: kind(label), stamp: found[1]!, n: Number(found[groups.n] ?? "1"), ...(label ? { label } : {}) };
  }
  return undefined;
}

/** Newest first: by time, then by collision number (two in one second), then by name (one order, whatever the labels). */
const newestFirst = (a: BackupName, b: BackupName) => b.stamp.localeCompare(a.stamp) || b.n - a.n || a.name.localeCompare(b.name);

/**
 * The backup name a crash's leftover in `backups/` wraps, if it is one: `.<name>.partial` around a paired name (only a
 * paired backup is made under one; an older Household made its folders under their own names), `.deleting-<name>-<8 hex>`
 * around a backup's name of either family (any is pruned that way).
 */
function wrapped(entry: string): BackupName | undefined {
  const partial = /^\.(.+)\.partial$/.exec(entry);
  if (partial) { const inner = parseBackupName(partial[1]!); return inner?.family === "paired" ? inner : undefined; }
  const deleting = /^\.deleting-(.+)-[0-9a-f]{8}$/.exec(entry);
  return deleting ? parseBackupName(deleting[1]!) : undefined;
}

/**
 * The name of a new backup of `kind` at `now` (`label`: a plugin's, kept in its name): numbered above every one of that
 * kind and time, listed or being made or pruned, so a name a prune freed is never taken again by a later copy of the
 * same second.
 */
function freeName(root: string, kind: BackupKind, now: Date, label?: string): string {
  const stamp = backupStamp(now);
  const family = kind === "pre-restore" ? "pre-restore" : "paired";
  // Across the whole pool of that second, whatever their labels: its numbers then follow the order copies were made in,
  // which is the order its retention keeps (a copy is never older than a lower number of its second).
  let highest = 0;
  for (const entry of readdirSync(root)) {
    const parsed = parseBackupName(entry) ?? wrapped(entry);
    if (parsed && parsed.family === "paired" && parsed.kind === kind && parsed.stamp === stamp) highest = Math.max(highest, parsed.n);
  }
  const n = highest + 1;
  return `${family}-${stamp}${n === 1 ? "" : `-${n}`}${label ? `-${label}` : ""}`;
}

/** The folder of backups, made (700). */
function backupsRoot(paths: Pick<Paths, "stateDir">): string {
  const root = backupsDir(paths);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  return root;
}

/**
 * Removes what a crash left in `backups/`: a backup being made (`.<name>.partial`) or being pruned (`.deleting-…`). Only
 * where nothing makes one meanwhile: under the daemon's lock, with no daemon (a start before it runs anything, a
 * migration, a restore).
 */
export function sweepBackups(paths: Pick<Paths, "stateDir">): void {
  const root = backupsDir(paths);
  let names: string[];
  try { names = readdirSync(root); } catch { return; }
  // Only a folder Household made under such a name, around a name it gives a backup: nothing else, never a link.
  for (const name of names) {
    if (!wrapped(name) || !lstatSync(join(root, name)).isDirectory()) continue;
    rmSync(join(root, name), { recursive: true, force: true });
  }
}

/** Where a prune is, for a test to stop it: before it renames a backup out of the listed names, or after. */
export type PruneStep = (when: "before-rename" | "renamed", name: string) => void;

/**
 * Keeps KEEP_BACKUPS of `kind`'s pool (both families): every one of `keep` (the one just made, the one a restore is about
 * to install) and every one a restore not finished names (its marker) first, counted in, then the newest of the rest.
 * Each other one is renamed out of the listed names first, then removed, so a crash midway leaves no half a backup under
 * a backup's name.
 */
function prune(paths: Pick<Paths, "stateDir">, kind: BackupKind, keep: readonly string[], step?: PruneStep): void {
  const root = backupsDir(paths);
  const marked = readRestoreMarker(paths.stateDir);
  const kept = new Set([...keep, ...(marked && "marker" in marked ? [marked.marker.backup, marked.marker.pre] : [])]);
  const pool = listBackups(paths).filter((each) => each.kind === kind);
  const room = Math.max(0, KEEP_BACKUPS - pool.filter((each) => kept.has(each.name)).length);
  for (const old of pool.filter((each) => !kept.has(each.name)).slice(room)) {
    step?.("before-rename", old.name);
    const aside = join(root, `.deleting-${old.name}-${randomBytes(4).toString("hex")}`);
    renameSync(join(root, old.name), aside);
    step?.("renamed", old.name);
    rmSync(aside, { recursive: true, force: true });
  }
}

/**
 * A paired backup of the config and the database now (`snapshotPair`), made as described above under a new name of
 * `kind`'s; with `lineage`, the approval lineage beside them too (a pre-restore backup: what an abandon puts back).
 * `inspect` may find nothing worth keeping (no backup then). Resolves to its folder, and what `inspect` made of it.
 */
function pairedBackup<T>(paths: Pick<Paths, "configFile" | "database" | "stateDir">, kind: BackupKind, { now = new Date(), label, lineage = false, inspect, staged: told, keep = [], pruneStep }: { now?: Date; label?: string; lineage?: boolean; inspect?: (staged: StagedPair, dir: string) => { keep: boolean; value: T }; staged?: () => void; keep?: readonly string[]; pruneStep?: PruneStep } = {}): { dir?: string; name?: string; value?: T } {
  const root = backupsRoot(paths);
  const name = freeName(root, kind, now, label);
  const partial = join(root, `.${name}.partial`);
  mkdirSync(partial, { mode: 0o700 });
  try {
    const staged = snapshotPair(paths, partial);
    told?.();
    const looked = inspect?.(staged, partial);
    if (looked && !looked.keep) {
      rmSync(partial, { recursive: true, force: true });
      return { value: looked.value };
    }
    const proof: PairProof = { format: 1, config: entryOf(partial, PAIR.config), database: entryOf(partial, PAIR.database), schema: staged.database?.schema ?? null, writes: staged.writes, taken: now.toISOString() };
    if (lineage) {
      const run = approvalRunFile(paths.stateDir);
      // Its bytes as they are, whatever they hold (an abandon puts back the very same).
      if (lstatSync(run, { throwIfNoEntry: false })) writeFileSync(join(partial, PAIR.lineage), readFileSync(run), { mode: 0o600, flag: "wx" });
      proof.lineage = entryOf(partial, PAIR.lineage);
    }
    writeProof(partial, proof);
    const dir = join(root, name);
    renameSync(partial, dir);
    prune(paths, kind, [name, ...keep], pruneStep);
    return { dir, name, ...(looked ? { value: looked.value } : {}) };
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Copies the config and the database aside, paired, when something is to be migrated (`backups/paired-<time>`, mode
 * 700): a migration is never undone, this is restored (`house migrate restore`). Nothing is kept when nothing is
 * pending. Resolves to the backup's directory, if one was kept, and what is pending (of the copies taken: one look).
 * Run under the daemon's lock with no daemon running: it also clears what a crash left in `backups/`.
 */
export function backUpBeforeMigrating(paths: Pick<Paths, "configFile" | "database" | "stateDir">, { migrations = MIGRATIONS, registry = householdRegistry(), now = new Date() }: { migrations?: readonly Migration[]; registry?: MigrationRegistry; now?: Date } = {}): { dir?: string; report: MigrationReport } {
  privateBackups(backupsRoot(paths));
  sweepBackups(paths);
  const { dir, value } = pairedBackup<MigrationReport>(paths, "start", {
    now,
    inspect: (staged, partial) => {
      const report = inspectStaged({ text: staged.config?.toString("utf8"), label: paths.configFile }, { snapshot: staged.database ? join(partial, PAIR.database) : undefined, label: paths.database }, migrations, registry);
      return { keep: report.pending.length > 0, value: report };
    },
  });
  return { ...(dir ? { dir } : {}), report: value! };
}

/**
 * Copies the config and the database aside, paired, before a plugin's data is upgraded
 * (`backups/paired-<time>[-n]-<label>`, mode 700), while the daemon may write either: restored as any migration backup
 * (`house migrate restore`). Resolves to its directory.
 */
export function backUpDatabase(paths: Pick<Paths, "configFile" | "database" | "stateDir">, label: string, now = new Date()): string {
  if (!/^plugin-[a-z0-9][a-z0-9-]{0,60}$/.test(label)) throw new Error("invalid backup label");
  return pairedBackup(paths, "plugin", { now, label }).dir!;
}

/**
 * The pair a restore replaces, backed up first (`backups/pre-restore-<time>[-n]`), the approval lineage with it: what its
 * abandon puts back. Resolves to its name.
 */
export function pairedBackupBeforeRestore(paths: Pick<Paths, "configFile" | "database" | "stateDir">, { now = new Date(), restoring, staged, pruneStep }: { now?: Date; restoring: string; staged?: () => void; pruneStep?: PruneStep }): { name: string; dir: string } {
  // The backup being restored is kept with it: never pruned to make room for the copy taken before it is installed.
  const made = pairedBackup(paths, "pre-restore", { now, lineage: true, keep: [restoring], ...(staged ? { staged } : {}), ...(pruneStep ? { pruneStep } : {}) });
  return { name: made.name!, dir: made.dir! };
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

/** A migration backup as listed: its name read, when, its files, and whether it proves its pair (`paired`) or is an older Household's. */
export interface ListedBackup extends BackupName { at: Date; files: string[] }

/** Migration backups, newest first (both families; a link, or anything not named as one, is left out). */
export function listBackups(paths: Pick<Paths, "stateDir">): ListedBackup[] {
  const root = backupsDir(paths);
  let names: string[];
  try { names = readdirSync(root); } catch { return []; }
  return names
    .flatMap((name) => {
      const parsed = parseBackupName(name);
      if (!parsed || !lstatSync(join(root, name)).isDirectory()) return [];
      const at = new Date(`${parsed.stamp.slice(0, 4)}-${parsed.stamp.slice(4, 6)}-${parsed.stamp.slice(6, 8)}T${parsed.stamp.slice(9, 11)}:${parsed.stamp.slice(11, 13)}:${parsed.stamp.slice(13, 15)}Z`);
      return [{ ...parsed, at, files: readdirSync(join(root, name)).sort() }];
    })
    .sort(newestFirst);
}
