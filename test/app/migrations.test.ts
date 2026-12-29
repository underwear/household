import { knownChannelKinds } from "../../src/app/kinds";
import { inboxesFor, journalOf } from "../plugins/inbox-kit";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { writeRestoreMarker } from "../../src/infra/restore-marker";
import { join } from "node:path";
import { backfillIncarnations, backUpBeforeMigrating, backUpDatabase, inspectMigrations, listBackups, MIGRATIONS, migrateHousehold, appliedMigrations, renameUrlInboxes, suppressPreUpgradeInboxText, type Migration } from "../../src/app/migrations";
import { INBOX_RENAMES_KEY } from "../../src/app/house-inboxes";
import { HIDDEN } from "../../src/app/inbox-masking";
import { inboxSuppression } from "../../src/app/inbox-masking";

const KEY = new Uint8Array(32).fill(5);
import { CONFIG_MIGRATIONS, CONFIG_VERSION } from "../../src/infra/config-migrations";
import { ConfigStore } from "../../src/infra/config-store";
import { SCHEMA_VERSION, SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";
import { HouseholdError } from "../../src/core/errors";
import { restoreMigrationBackup } from "../../src/app/migrate-restore";
import { setWorkers } from "../agent-records-helpers";
import { CORE_MIGRATIONS } from "../../src/infra/sqlite-schema";

function household() {
  const dir = tempDir();
  return { configFile: join(dir, "household.yaml"), database: join(dir, "household.db"), stateDir: dir, dir };
}
const OLD = "houses:\n  work:\n    network: { allow: [] }\n    scoutLimits: { maxScouts: 3, timeoutMinutes: 60 }\n    defaultScout: { capabilities: [] }\n";

test("ids are one sequence: unique, ascending, the config's version is its last migration's", () => {
  const ids = MIGRATIONS.map((each) => each.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toEqual([...ids].sort((a, b) => a - b));
  expect(ids[0]).toBe(1);
  expect(CONFIG_VERSION).toBe(Math.max(...CONFIG_MIGRATIONS.map((each) => each.id)));
});

test("a config from before versions runs every config migration once, then says so in its version", async () => {
  const paths = household();
  writeFileSync(paths.configFile, OLD);
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  expect(await config.version()).toBe(0);
  const store = new SqliteStore(paths.database);
  const logged: string[] = [];
  const ran = await migrateHousehold({ config, records: store, key: KEY, log: (text) => logged.push(text) });
  expect(ran.map((each) => each.id)).toEqual(MIGRATIONS.map((each) => each.id));
  const text = readFileSync(paths.configFile, "utf8");
  expect(text).toStartWith(`version: ${CONFIG_VERSION}\n`);
  expect(text).not.toContain("defaultScout");
  expect(text).not.toContain("timeoutMinutes");
  expect(logged[0]).toBe("migration 1 (config): a workspace's default scout becomes the General scout");
  expect(await migrateHousehold({ config, records: store, key: KEY })).toEqual([]); // once only
  store.close();
});

test("state migrations run in the sequence with the config's, each recorded; a failed one stops the rest and runs again", async () => {
  const paths = household();
  const store = new SqliteStore(paths.database);
  // The config's side as ConfigStore does it, past the real migrations' versions.
  let version = 0;
  const config = { version: async () => version, applyMigration: async (each: { id: number; change: (doc: never) => void }) => { if (version >= each.id) return false; each.change(undefined as never); version = each.id; return "changed" as const; },
    document: async () => { throw new Error("not read here"); }, renameInbox: async () => {}, load: async () => { throw new Error("not read here"); } };
  const order: string[] = [];
  let fail = true;
  const migrations: Migration[] = [
    { id: 1, store: "config", name: "c1", change: () => void order.push("c1") },
    { id: 2, store: "state", name: "s2", run: ({ records }) => { order.push("s2"); records.set("x", "1"); } },
    { id: 3, store: "state", name: "s3", run: () => { order.push("s3"); if (fail) throw new Error("boom"); } },
    { id: 4, store: "config", name: "c4", change: () => void order.push("c4") },
  ];
  await expect(migrateHousehold({ config, records: store, key: KEY, migrations })).rejects.toThrow("boom");
  expect(order).toEqual(["c1", "s2", "s3"]);
  expect(appliedMigrations(store).map((each) => each.id)).toEqual([2]);
  fail = false;
  expect((await migrateHousehold({ config, records: store, key: KEY, migrations })).map((each) => each.id)).toEqual([3, 4]);
  expect(order).toEqual(["c1", "s2", "s3", "s3", "c4"]);
  expect(version).toBe(4);
  store.close();
});

test("a new config is written at the latest version: nothing to migrate", async () => {
  const paths = household();
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  await config.createHouse("work");
  expect(readFileSync(paths.configFile, "utf8")).toStartWith(`version: ${CONFIG_VERSION}\n`);
  expect(await config.version()).toBe(CONFIG_VERSION);
  expect((await config.load()).houses[0]!.name).toBe("work");
});

test("a first start is no news: a config written without a version and a new database run every step, quietly; a real upgrade still says what changed", async () => {
  const paths = household();
  // Nothing in it any step rewrites (its helper switches said: migration 15 writes them where a workspace has none).
  writeFileSync(paths.configFile, "houses:\n  work:\n    network: { allow: [] }\n    resources: { cpus: 4, memoryMiB: 8192 }\n    features: { scouts: false, sideworkers: false }\n");
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  expect(await config.version()).toBe(0);
  const store = new SqliteStore(paths.database);
  const logged: string[] = [];
  expect((await migrateHousehold({ config, records: store, key: KEY, log: (text) => logged.push(text) })).map((each) => each.id)).toEqual(MIGRATIONS.map((each) => each.id));
  expect(logged).toEqual([]);
  expect(await config.version()).toBe(CONFIG_VERSION);
  store.close();
  // An old config with something to change, over records kept before: each change is said.
  const old = household();
  writeFileSync(old.configFile, OLD);
  const kept = new SqliteStore(old.database);
  kept.set("sideworkers.v1.used-names", "[]");
  const said: string[] = [];
  await migrateHousehold({ config: new ConfigStore(old.configFile, knownChannelKinds, []), records: kept, key: KEY, log: (text) => said.push(text) });
  expect(said).toContain("migration 1 (config): a workspace's default scout becomes the General scout");
  expect(said).toContain(`migration 13 (state): ${MIGRATIONS.find((each) => each.id === 13)!.name}`);
  kept.close();
});

test("migration 14: owners an HTTP endpoint left behind when it was removed go; an existing endpoint's owner, and other platforms' owners, stay", async () => {
  const paths = household();
  writeFileSync(paths.configFile, `version: 10
houses:
  work:
    network: { allow: [] }
    resources: { cpus: 4, memoryMiB: 8192 }
    people:
      owners:
        telegram: [100200300]
        http: [homepod, { id: gone, note: removed endpoint }]
    channels:
      - { kind: http-endpoint, chat: homepod, token: endpoint-token-0123456789, port: 8790, replyText: Got it., pets: [] }
  home:
    network: { allow: [] }
    resources: { cpus: 4, memoryMiB: 8192 }
    people:
      owners:
        http: old
`);
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  const store = new SqliteStore(paths.database);
  await migrateHousehold({ config, records: store, key: KEY, migrations: MIGRATIONS.filter((each) => each.id === 14) });
  const loaded = await config.load();
  expect(loaded.houses.find((house) => house.name === "work")!.people.owners).toEqual([{ platform: "telegram", id: "100200300" }, { platform: "http", id: "homepod" }]);
  expect(loaded.houses.find((house) => house.name === "home")!.people.owners).toEqual([]);
  store.close();
});

test("a config from a newer Household is not read, nor migrated", async () => {
  const paths = household();
  writeFileSync(paths.configFile, `version: ${CONFIG_VERSION + 1}\nhouses: {}\n`);
  await expect(new ConfigStore(paths.configFile, knownChannelKinds, []).load()).rejects.toThrow("is from a newer Household");
  expect(() => inspectMigrations(paths, paths.dir)).toThrow("is from a newer Household");
});

test("a database from a newer Household (its schema, or Household's own data) is refused in plain words, as the owner's error: at a migration, at a start, as it opens", () => {
  const paths = household();
  new SqliteStore(paths.database).close();
  const newer = (sql: string) => { const db = new Database(paths.database); db.run(sql); db.close(); };
  const refusal = (run: () => unknown): unknown => { try { run(); } catch (error) { return error; } return undefined; };
  newer(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  for (const run of [() => inspectMigrations(paths, tempDir()), () => backUpBeforeMigrating(paths), () => new SqliteStore(paths.database)]) {
    const error = refusal(run);
    expect(error).toBeInstanceOf(HouseholdError);
    expect((error as Error).message).toBe(`this database (${paths.database}) is from a newer Household (schema ${SCHEMA_VERSION + 1}); update Household`);
  }
  newer(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  newer(`UPDATE owner_versions SET version = ${CORE_MIGRATIONS.length + 1} WHERE owner = 'core'`);
  for (const run of [() => inspectMigrations(paths, tempDir()), () => backUpBeforeMigrating(paths)]) {
    const error = refusal(run);
    expect(error).toBeInstanceOf(HouseholdError);
    expect((error as Error).message).toBe(`this database (${paths.database}) is from a newer Household (Household's own data at version ${CORE_MIGRATIONS.length + 1}); update Household`);
  }
  expect(refusal(() => new SqliteStore(paths.database))).toBeInstanceOf(HouseholdError);
});

test("before a plugin's data is upgraded, the config and the database are copied aside as a paired migration backup, the owner's alone, restorable", () => {
  const paths = household();
  const store = new SqliteStore(paths.database);
  store.set("before", "the plugin");
  const at = new Date("2026-12-24T10:00:00Z");
  const dir = backUpDatabase(paths, "plugin-notes", at);
  const again = backUpDatabase(paths, "plugin-notes", at); // the same second: a folder of its own
  store.close();
  expect(dir).toEndWith("backups/paired-20261224T100000Z-plugin-notes");
  expect(again).toEndWith("backups/paired-20261224T100000Z-2-plugin-notes");
  // No config yet: recorded as none in its proof, not left out unsaid.
  expect(listBackups(paths).map((each) => [each.name, each.files])).toEqual([["paired-20261224T100000Z-2-plugin-notes", ["household.db", "pair.json"]], ["paired-20261224T100000Z-plugin-notes", ["household.db", "pair.json"]]]);
  expect(JSON.parse(readFileSync(join(dir, "pair.json"), "utf8")).config).toEqual({ absent: true });
  expect(statSync(join(dir, "household.db")).mode & 0o777).toBe(0o600);
  const copy = new Database(join(dir, "household.db"), { readonly: true });
  try { expect(copy.query("SELECT value FROM state WHERE key = 'before'").get()).toEqual({ value: "the plugin" }); } finally { copy.close(); }
  expect(() => backUpDatabase(paths, "../elsewhere")).toThrow("invalid backup label");
});

test("two starts within one second that each have something to migrate keep two backups: the second never fails on the first's name", () => {
  const paths = household();
  new SqliteStore(paths.database).close();
  writeFileSync(paths.configFile, OLD);
  const now = new Date("2026-12-24T11:57:19Z");
  const first = backUpBeforeMigrating(paths, { now }).dir!;
  const second = backUpBeforeMigrating(paths, { now }).dir!;
  expect([first, second].map((dir) => dir.split("/").at(-1))).toEqual(["paired-20261224T115719Z", "paired-20261224T115719Z-2"]);
  expect(listBackups(paths).map((each) => [each.name, each.files])).toEqual([["paired-20261224T115719Z-2", ["household.db", "household.yaml", "pair.json"]], ["paired-20261224T115719Z", ["household.db", "household.yaml", "pair.json"]]]);
});

test("plugins' database copies never prune Household's own pre-migrate backups away; each kind keeps its newest five", () => {
  const paths = household();
  new SqliteStore(paths.database).close();
  writeFileSync(paths.configFile, OLD);
  const core = backUpBeforeMigrating(paths, { now: new Date("2026-12-20T10:00:00Z") }).dir!;
  for (let n = 0; n < 7; n++) backUpDatabase(paths, "plugin-notes", new Date(Date.UTC(2026, 11, 21, 10, n)));
  const names = listBackups(paths).map((each) => each.name);
  expect(names).toContain(core.split("/").at(-1)!);
  expect(names.filter((name) => name.includes("-plugin-"))).toHaveLength(5);
});

test("before migrating, the config and the database are copied aside; nothing is kept when nothing is pending; a backup is restored", async () => {
  const umask = process.umask(0o022);
  try { await backUpAndRestore(); } finally { process.umask(umask); }
});

async function backUpAndRestore() {
  const paths = household();
  writeFileSync(paths.configFile, OLD);
  new SqliteStore(paths.database).close();
  const { dir, report } = backUpBeforeMigrating(paths, { now: new Date("2026-11-08T10:00:00Z") });
  expect(report.config).toEqual({ version: 0, latest: CONFIG_VERSION });
  expect(report.database).toEqual({ schema: SCHEMA_VERSION, latest: SCHEMA_VERSION });
  expect(report.pending.map((each) => each.id)).toEqual(MIGRATIONS.map((each) => each.id));
  expect(dir).toEndWith("backups/paired-20261108T100000Z");
  expect(listBackups(paths)[0]!.files).toEqual(["household.db", "household.yaml", "pair.json"]);
  // Its owner's alone, as the files it copies: whatever the umask (a 0700 folder is not the only guard).
  for (const file of ["household.db", "household.yaml", "pair.json"]) expect([file, statSync(join(dir!, file)).mode & 0o777]).toEqual([file, 0o600]);

  const store = new SqliteStore(paths.database);
  await migrateHousehold({ config: new ConfigStore(paths.configFile, knownChannelKinds, []), records: store, key: KEY });
  store.set("after", "migrating");
  store.close();
  // One an older Household kept readable by others: tightened at the next start, which keeps no new one.
  chmodSync(join(dir!, "household.db"), 0o644);
  expect(backUpBeforeMigrating(paths, { now: new Date("2026-11-08T11:00:00Z") }).dir).toBeUndefined();
  expect(statSync(join(dir!, "household.db")).mode & 0o777).toBe(0o600);
  // A link in the backups' folder is never followed: what it points to keeps its mode.
  const elsewhere = join(tempDir(), "elsewhere");
  writeFileSync(elsewhere, "x");
  chmodSync(elsewhere, 0o644);
  symlinkSync(elsewhere, join(dir!, "link"));
  symlinkSync(elsewhere, join(dir!, "..", "linked-backup"));
  backUpBeforeMigrating(paths, { now: new Date("2026-11-08T11:30:00Z") });
  expect(statSync(elsewhere).mode & 0o777).toBe(0o644);
  rmSync(join(dir!, "link"));
  rmSync(join(dir!, "..", "linked-backup"));
  expect(listBackups(paths)).toHaveLength(1);

  const { pre } = restoreMigrationBackup({ paths, now: () => new Date("2026-11-08T12:00:00Z") }, "paired-20261108T100000Z");
  expect(readFileSync(paths.configFile, "utf8")).toBe(OLD);
  const restored = new SqliteStore(paths.database);
  expect(restored.get("after")).toBeUndefined();
  restored.close();
  expect(pre).toBe("pre-restore-20261108T120000Z");
  expect(existsSync(join(dir!, "..", pre, "household.yaml"))).toBe(true); // what it replaced, paired
  expect(() => restoreMigrationBackup({ paths }, "../etc")).toThrow("no migration backup");
}

test("only the newest five backups are kept", () => {
  const paths = household();
  for (let hour = 10; hour < 17; hour++) {
    writeFileSync(paths.configFile, OLD);
    backUpBeforeMigrating(paths, { now: new Date(`2026-11-08T${hour}:00:00Z`) });
  }
  expect(listBackups(paths).map((each) => each.name)).toEqual([16, 15, 14, 13, 12].map((hour) => `paired-20261108T${hour}0000Z`));
});

test("migration 3: browser and dev capabilities left as their templates made them get Node.js 22; edited ones stay", async () => {
  const { CAPABILITY_TEMPLATES, LEGACY_NODE_INSTALLS } = await import("../../src/builtin-capabilities");
  const { parseDocument } = await import("yaml");
  const migration = CONFIG_MIGRATIONS.find((each) => each.id === 3)!;
  const doc = parseDocument("houses:\n  work:\n    capabilities: []\n");
  const capabilities = doc.getIn(["houses", "work", "capabilities"]) as import("yaml").YAMLSeq;
  for (const [name, install] of Object.entries(LEGACY_NODE_INSTALLS)) capabilities.items.push(doc.createNode({ name, install }));
  capabilities.items.push(doc.createNode({ name: "browser", install: "my own script\n" }));
  migration.change(doc);
  const installs = (doc.toJS() as { houses: { work: { capabilities: { name: string; install: string }[] } } }).houses.work.capabilities;
  const template = (name: string) => CAPABILITY_TEMPLATES.find((each) => each.name === name)!.install;
  expect(installs.map((each) => each.install)).toEqual([template("browser"), template("dev"), "my own script\n"]);
  expect(template("browser")).toContain("setup_22.x");
  expect(template("dev")).not.toContain(" npm");
  migration.change(parseDocument("houses:\n  work:\n    network: { allow: [] }\n")); // nothing to rewrite: harmless
});

test("migration 7: a workspace that has inboxes keeps them on; one without, or that already says, is left alone", async () => {
  const { parseDocument } = await import("yaml");
  const migration = CONFIG_MIGRATIONS.find((each) => each.id === 7)!;
  const doc = parseDocument([
    "houses:",
    "  mail:",
    "    features: { scouts: true }",
    "    inboxes: [{ name: feed }]",
    "  bare:",
    "    inboxes: [{ name: feed }]",
    "  none:",
    "    pets: {}",
    "  empty:",
    "    inboxes: []",
    "  chosen:",
    "    features: { inboxes: false }",
    "    inboxes: [{ name: feed }]",
    "",
  ].join("\n"));
  migration.change(doc);
  const houses = (doc.toJS() as { houses: Record<string, { features?: Record<string, boolean> }> }).houses;
  expect(houses.mail!.features).toEqual({ scouts: true, inboxes: true });
  expect(houses.bare!.features).toEqual({ inboxes: true });
  expect(houses.none!.features).toBeUndefined();
  expect(houses.empty!.features).toBeUndefined();
  expect(houses.chosen!.features).toEqual({ inboxes: false });
  migration.change(parseDocument("keys: {}\n")); // nothing to rewrite: harmless
});

/** How a Household from before migration 15 read a workspace's helper switches: sideworkers on unless it said off. */
const legacyHelpers = (features: Record<string, boolean> | null | undefined): { scouts: boolean; sideworkers: boolean } => ({ scouts: features?.scouts ?? false, sideworkers: features?.sideworkers ?? true });
const HELPERS_TEXT = [
  "# the owner's notes",
  "houses:",
  "  old: # made long ago",
  "    network: { allow: [] }",
  "  partial:",
  "    features: { inboxes: true } # kept",
  "  chosen:",
  "    features:",
  "      scouts: true # mine",
  "      sideworkers: false",
  "  half:",
  "    features: { sideworkers: false }",
  "  blank:",
  "    features:",
  "  shared:",
  "    features: &f { preview: true }",
  "  alias:",
  "    features: *f",
  "  orig: &w",
  "    features: { sideworkers: false }",
  "  copy: *w",
  "",
].join("\n");

test("migration 15: each workspace gets the helper switches it does not set written out as it read them (sideworkers on, scouts off); what it sets, the rest of the file and YAML aliases stay; run twice, the same", async () => {
  const { parseDocument } = await import("yaml");
  const { houseFeatures, houseFeaturesSchema, featureSwitchesSchema } = await import("../../src/core/house-features");
  const migration = CONFIG_MIGRATIONS.find((each) => each.id === 15)!;
  const doc = parseDocument(HELPERS_TEXT);
  type Houses = Record<string, { features?: Record<string, boolean> | null }>;
  const before = (doc.toJS() as { houses: Houses }).houses;
  migration.change(doc);
  const after = (doc.toJS() as { houses: Houses }).houses;
  expect(after.old!.features).toEqual({ scouts: false, sideworkers: true });
  expect(after.partial!.features).toEqual({ inboxes: true, scouts: false, sideworkers: true });
  expect(after.chosen!.features).toEqual({ scouts: true, sideworkers: false });
  expect(after.half!.features).toEqual({ sideworkers: false, scouts: false });
  expect(after.blank!.features).toEqual({ scouts: false, sideworkers: true });
  expect(after.shared!.features).toEqual({ preview: true, scouts: false, sideworkers: true });
  expect(after.alias!.features).toEqual({ preview: true, scouts: false, sideworkers: true });
  // A whole workspace by alias: its switches are the one it points at, said there once, never overwritten.
  expect([after.orig!.features, after.copy!.features]).toEqual([{ sideworkers: false, scouts: false }, { sideworkers: false, scouts: false }]);
  for (const [name, house] of Object.entries(after)) {
    // Today's reader (both off by default) sees what the old one saw before; so does the old one reading it now (a downgrade).
    expect([name, houseFeatures({ features: house.features ?? {} })]).toEqual([name, legacyHelpers(before[name]!.features)]);
    expect([name, legacyHelpers(house.features)]).toEqual([name, legacyHelpers(before[name]!.features)]);
    // Every older Household reads `features` with one of these: the keys written are ones each takes.
    expect(featureSwitchesSchema.safeParse(house.features).success).toBe(true);
    expect(houseFeaturesSchema.safeParse(house.features).success).toBe(true);
  }
  const text = doc.toString();
  for (const kept of ["# the owner's notes", "# made long ago", "# kept", "# mine", "&f", "*f", "&w", "*w"]) expect(text).toContain(kept);
  migration.change(doc);
  expect(doc.toString()).toBe(text); // once is all it does
  for (const plain of ["keys: {}\n", "houses: {}\n", "houses:\n  done:\n    features: { scouts: true, sideworkers: true }\n"]) {
    const nothing = parseDocument(plain);
    migration.change(nothing);
    expect(nothing.toString()).toBe(parseDocument(plain).toString()); // nothing to write: harmless
  }
});

test("migration 15 at a start: a config of the version before runs it once, comments kept, each workspace reads as before; one at today's version, or a workspace made since, stays off", async () => {
  const { houseFeatures } = await import("../../src/core/house-features");
  const paths = household();
  // The unit test's workspaces, each with the network a config needs.
  writeFileSync(paths.configFile, HELPERS_TEXT.replace("houses:", "version: 14\nhouses:").replace("  blank:\n    features:\n", "").replace(/ {2}orig: &w\n.*\n {2}copy: \*w\n/, "").replace(/^( {2}(?:partial|chosen|half|blank|shared|alias):)$/gm, "$1\n    network: { allow: [] }"));
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  const { parseDocument } = await import("yaml");
  const before = (parseDocument(readFileSync(paths.configFile, "utf8")).toJS() as { houses: Record<string, { features?: Record<string, boolean> | null }> }).houses;
  // Created with Household stopped before it started on this version: written out off, never taken for an old one.
  await config.createHouse("fresh");
  const records = new SqliteStore(paths.database);
  try {
    const ran = await migrateHousehold({ config, records, key: KEY });
    expect(ran.filter((each) => each.store === "config").map((each) => each.id)).toEqual([15]);
    const saved = readFileSync(paths.configFile, "utf8");
    expect(saved).toContain("version: 15");
    for (const kept of ["# the owner's notes", "# made long ago", "# kept", "# mine"]) expect(saved).toContain(kept);
    const houses = (await config.load()).houses;
    for (const house of houses) expect([house.name, houseFeatures(house)]).toEqual([house.name, house.name === "fresh" ? { scouts: false, sideworkers: false } : legacyHelpers(before[house.name]!.features)]);
    expect(await migrateHousehold({ config, records, key: KEY })).toEqual([]); // once only
    expect(readFileSync(paths.configFile, "utf8")).toBe(saved);
  } finally {
    records.close();
  }
  // Today's version: nothing runs, a workspace that sets nothing reads both off.
  const now = household();
  const current = `version: ${CONFIG_VERSION}\nhouses:\n  work:\n    network: { allow: [] }\n`;
  writeFileSync(now.configFile, current);
  const latest = new ConfigStore(now.configFile, knownChannelKinds, []);
  const store = new SqliteStore(now.database);
  try {
    await migrateHousehold({ config: latest, records: store, key: KEY });
    expect(readFileSync(now.configFile, "utf8")).toBe(current);
    expect(houseFeatures((await latest.load()).houses[0]!)).toEqual({ scouts: false, sideworkers: false });
  } finally {
    store.close();
  }
});

test("migration 15 on a config that can't be read: refused in words, the file as it was, run again once it reads", async () => {
  const paths = household();
  const broken = "version: 14\nhouses:\n  work:\n    network: { allow: [] }\n   bad: [\n";
  writeFileSync(paths.configFile, broken);
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  const records = new SqliteStore(paths.database);
  try {
    await expect(migrateHousehold({ config, records, key: KEY })).rejects.toThrow("invalid YAML");
    expect(readFileSync(paths.configFile, "utf8")).toBe(broken);
    writeFileSync(paths.configFile, "version: 14\nhouses:\n  work:\n    network: { allow: [] }\n");
    expect((await migrateHousehold({ config, records, key: KEY })).filter((each) => each.store === "config").map((each) => each.id)).toEqual([15]);
    expect((await config.load()).houses[0]!.features).toEqual({ scouts: false, sideworkers: true });
  } finally {
    records.close();
  }
});

test("migration 4 copies shared secrets only to existing recipients, preserving capability restrictions and independent ownership", async () => {
  const paths = household();
  const old = `# Owner configuration
version: 3
secrets:
  shared: # shared token
    value: synthetic-shared
    hosts: [api.example.com]
    env: SHARED_TOKEN
    note: keep this note
  private:
    value: synthetic-private
    hosts: [api.example.com:8443]
    env: PRIVATE_TOKEN
    houses: [work]
    header: x-api-key
  scout:
    value: synthetic-scout
    hosts: [api.example.com]
    env: SCOUT_TOKEN
    houses: [work]
    onlyForCapabilities: [deploy]
houses:
  work:
    network: {allow: []}
    capabilities:
      - name: deploy
        keys: [{secret: scout, via: gateway}]
  home:
    network: {allow: []}
`;
  writeFileSync(paths.configFile, old);
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  // Read-only inspection can project legacy config, but ordinary edits cannot silently migrate without backup.
  expect((await config.load()).houses[1]!.secrets!.map(secret => secret.name)).toEqual(["shared"]);
  await expect(config.updateSecret("work", "private", { value: "changed" })).rejects.toThrow("migration");
  expect(readFileSync(paths.configFile, "utf8")).toBe(old);
  const backup = backUpBeforeMigrating(paths);
  expect(backup.dir).toBeDefined();
  expect(readFileSync(join(backup.dir!, "household.yaml"), "utf8")).toBe(old);
  const records = new SqliteStore(paths.database);
  try {
    expect((await migrateHousehold({ config, records, key: KEY })).map(step => step.id)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]); // the secrets, the resource budgets, sideworkers' default size, the inboxes switch, the templates' install hosts, Google's storage, the inbox names, the unmasked test logs, the inboxes' ids and stored text, the incarnations, the endpoints' owners, the helper switches
    const saved = readFileSync(paths.configFile, "utf8");
    expect(saved).not.toMatch(/^secrets:/m);
    expect(saved).toContain("# Owner configuration");
    expect(saved).toContain("shared token");
    const migrated = await config.load();
    expect(migrated.houses[0]!.secrets!.find(secret => secret.name === "private")).toMatchObject({ header: "x-api-key", hosts: [{ host: "api.example.com", port: 8443 }] });
    expect(migrated.houses[0]!.secrets!.find(secret => secret.name === "scout")!.onlyForCapabilities).toEqual(["deploy"]);
    await config.updateSecret("work", "shared", { value: "changed" });
    expect((await config.load()).houses[1]!.secrets![0]!.value).toBe("synthetic-shared");
    await config.createHouse("future");
    expect((await config.load()).houses.find(house => house.name === "future")!.secrets ?? []).toEqual([]);
    expect(await migrateHousehold({ config, records, key: KEY })).toEqual([]);
  } finally { records.close(); }
});

test("migration 4 skips recipients removed before it (removing a house left their names behind); the rest still get the secret", async () => {
  const paths = household();
  writeFileSync(paths.configFile, JSON.stringify({ version: 3, secrets: { token: { value: "synthetic", hosts: ["api.example.com"], env: "TOKEN", houses: ["work", "removed"] } }, houses: { work: { network: { allow: [] } }, home: { network: { allow: [] } } } }));
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  await config.migrate();
  const migrated = await config.load();
  expect(migrated.houses.find(house => house.name === "work")!.secrets!.map(secret => secret.name)).toEqual(["token"]);
  expect(migrated.houses.find(house => house.name === "home")!.secrets ?? []).toEqual([]);
  expect(readFileSync(paths.configFile, "utf8")).not.toContain("removed");
});

test("migration 4 refuses orphaned and colliding secrets without writing or exposing values", async () => {
  const legacy = { value: "DO_NOT_PRINT_THIS", hosts: ["api.example.com"], env: "TOKEN" };
  const cases = [
    { version: 3, secrets: { token: legacy }, houses: {} },
    { version: 3, secrets: { token: { ...legacy, houses: ["missing"] } }, houses: { work: { network: { allow: [] } } } },
    { version: 3, secrets: { token: legacy }, houses: { work: { network: { allow: [] }, secrets: { token: legacy } } } },
  ];
  for (const raw of cases) {
    const paths = household(), original = JSON.stringify(raw);
    writeFileSync(paths.configFile, original);
    const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
    let message = "";
    try { await config.migrate(); } catch (error) { message = String(error); }
    expect(message).not.toBe("");
    expect(message).not.toContain(legacy.value);
    expect(readFileSync(paths.configFile, "utf8")).toBe(original);
  }
});

test("latest config rejects global secrets and cross-house selectors", async () => {
  const paths = household();
  const secret = { value: "synthetic", hosts: ["api.example.com"], env: "TOKEN" };
  for (const raw of [
    { version: CONFIG_VERSION, secrets: { token: secret }, houses: {} },
    { version: CONFIG_VERSION, houses: { work: { network: { allow: [] }, secrets: { token: { ...secret, houses: ["home"] } } } } },
  ]) {
    writeFileSync(paths.configFile, JSON.stringify(raw));
    await expect(new ConfigStore(paths.configFile, knownChannelKinds, []).load()).rejects.toThrow("invalid config");
  }
});


test("migration 4 materializes YAML aliases so independent secrets survive removing the global catalog", async () => {
  const paths = household();
  writeFileSync(paths.configFile, `version: 3
secrets:
  first:
    value: &token synthetic-aliased
    hosts: &hosts [api.example.com]
    env: FIRST_TOKEN
  second:
    value: *token
    hosts: *hosts
    env: SECOND_TOKEN
houses:
  work: {network: {allow: []}}
  home: {network: {allow: []}}
`);
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  await config.migrate();
  await config.updateSecret("work", "first", { value: "changed" });
  const result = await config.load();
  expect(result.houses[0]!.secrets![1]!.value).toBe("synthetic-aliased");
  expect(result.houses[1]!.secrets!.map(secret => secret.value)).toEqual(["synthetic-aliased", "synthetic-aliased"]);
});

test("migration 8: the browser, media and dev templates, as they came, say where their installs download from", async () => {
  const { parseDocument } = await import("yaml");
  const { CAPABILITY_TEMPLATES } = await import("../../src/builtin-capabilities");
  const migration = CONFIG_MIGRATIONS.find((each) => each.id === 8)!;
  const template = (name: string) => CAPABILITY_TEMPLATES.find((each) => each.name === name)!;
  const doc = parseDocument("houses:\n  work:\n    capabilities: []\n");
  const capabilities = doc.getIn(["houses", "work", "capabilities"]) as import("yaml").YAMLSeq;
  capabilities.items.push(doc.createNode({ name: "browser", install: template("browser").install, network: { any: true, allow: [] } }));
  capabilities.items.push(doc.createNode({ name: "media", install: "my own script\n", network: { any: true, allow: [] } }));
  capabilities.items.push(doc.createNode({ name: "dev", install: template("dev").install, network: { any: true, allow: [] }, installHosts: ["mirror.example.com"] }));
  capabilities.items.push(doc.createNode({ name: "psql", install: template("psql").install, network: { any: false, allow: ["deb.debian.org:80", "db.example.com:5432"] } }));
  migration.change(doc);
  const after = (doc.toJS() as { houses: { work: { capabilities: { name: string; installHosts?: string[] }[] } } }).houses.work.capabilities;
  expect(after[0]!.installHosts).toEqual(expect.arrayContaining(["deb.debian.org:80", "deb.debian.org", "deb.nodesource.com", "registry.npmjs.org", "cdn.playwright.dev"]));
  expect(after[1]!.installHosts).toBeUndefined(); // the owner's own script: theirs to say
  expect(after[2]!.installHosts).toEqual(["mirror.example.com"]); // already says
  expect(after[3]!.installHosts).toBeUndefined(); // access: its network lists its mirror already
  migration.change(parseDocument("houses:\n  work:\n    network: { allow: [] }\n")); // nothing to rewrite: harmless
});

test("migration 9: a browser capability with migration 8's install hosts gets Google's storage; one the owner changed stays", async () => {
  const { parseDocument } = await import("yaml");
  const { CAPABILITY_TEMPLATES, LEGACY_BROWSER_INSTALL_HOSTS } = await import("../../src/builtin-capabilities");
  const migration = CONFIG_MIGRATIONS.find((each) => each.id === 9)!;
  const browser = CAPABILITY_TEMPLATES.find((each) => each.name === "browser")!;
  const doc = parseDocument("houses:\n  work:\n    capabilities: []\n  home:\n    capabilities: []\n");
  (doc.getIn(["houses", "work", "capabilities"]) as import("yaml").YAMLSeq).items.push(doc.createNode({ name: "browser", install: browser.install, installHosts: LEGACY_BROWSER_INSTALL_HOSTS }));
  const home = doc.getIn(["houses", "home", "capabilities"]) as import("yaml").YAMLSeq;
  home.items.push(doc.createNode({ name: "browser", install: browser.install, installHosts: [...LEGACY_BROWSER_INSTALL_HOSTS, "mirror.example.com"] }));
  migration.change(doc);
  const js = doc.toJS() as { houses: Record<string, { capabilities: { installHosts: string[] }[] }> };
  expect(js.houses.work!.capabilities[0]!.installHosts).toContain("storage.googleapis.com");
  expect(js.houses.work!.capabilities[0]!.installHosts).toEqual(expect.arrayContaining(LEGACY_BROWSER_INSTALL_HOSTS));
  expect(js.houses.home!.capabilities[0]!.installHosts).not.toContain("storage.googleapis.com"); // the owner's list
  migration.change(parseDocument("houses:\n  work:\n    network: { allow: [] }\n")); // nothing to rewrite: harmless
});

test("migration 10: an inbox named by the old default made from what it watches gets a name by its kind; names its owner wrote, and every id, stay", async () => {
  const { parseDocument } = await import("yaml");
  const migration = CONFIG_MIGRATIONS.find((each) => each.id === 10)!;
  const url = "https://example.com/feeds/alice-private-feed-2024/rss";
  const doc = parseDocument([
    "houses:", "  work:", "    inboxes:",
    `      - {name: rss-atom-example-com-feeds-x1, title: "RSS / Atom · example.com/feeds/…/rss", channel: "1", pets: [], source: {kind: rss, url: "${url}"}}`,
    `      - {name: health, title: "Health check · example.com/health", channel: "1", pets: [], source: {kind: health, url: "https://example.com/health"}}`,
    `      - {name: mine, title: "Alice's feed", channel: "1", pets: [], source: {kind: rss, url: "${url}"}}`,
    `      - {name: mail, title: "IMAP · me on imap.example.com", channel: "1", pets: [], source: {kind: imap, host: imap.example.com, port: 993, username: me, password: x}}`,
    `      - {name: alice-mail, title: "Alice mail", channel: "1", pets: [], source: {kind: imap, host: mail.example.org, port: 993, username: alice, password: x}}`,
    "  home:", "    network: { allow: [] }", "",
  ].join("\n"));
  migration.change(doc);
  const inboxes = (doc.toJS() as { houses: { work: { inboxes: { name: string; title: string }[] } } }).houses.work.inboxes;
  expect(inboxes.map((each) => [each.name, each.title])).toEqual([
    ["rss-atom-example-com-feeds-x1", "RSS feed 1"],
    ["health", "Health check 1"],
    ["mine", "Alice's feed"],
    ["mail", "Mailbox 1"],
    ["alice-mail", "Alice mail"], // a bare user name is no address
  ]);
  for (const { title } of inboxes) for (const word of ["feeds", "example.com"]) expect(title).not.toContain(word);
  migration.change(parseDocument("houses:\n  work:\n    network: { allow: [] }\n")); // nothing to rewrite: harmless
});

test("migration 12: an inbox id made from what it watches is renamed by its name, its state, history, queued deliveries and sender with it; a crash between the steps converges", async () => {
  const OLD = "rss-atom-example-com-feeds-alice-rs-1a2b3c", NEW = "feeds-1a2b3c";
  const paths = household();
  writeFileSync(paths.configFile, [
    `version: ${CONFIG_VERSION}`, "houses:", "  work:", "    network: { allow: [] }", "    features: { inboxes: true }", "    pets:", "      sibling: {}",
    "    channels:", `      - {kind: telegram-private, chat: "100", token: "4242:${"A".repeat(35)}", pets: [sibling]}`,
    "    inboxes:", `      - {name: ${OLD}, title: Feeds, channel: "100", pets: [sibling], source: {kind: rss, url: "https://example.com/feeds/alice/rss"}}`,
    `      - {name: mine, title: Mine, channel: "100", pets: [sibling], source: {kind: rss, url: "https://example.com/other/rss"}}`, "",
  ].join("\n"));
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  const store = new SqliteStore(paths.database);
  try {
    const inbox = (await config.load()).houses[0]!.inboxes![0]!;
    // What Household keeps of it under its old name: polling state, an event, a queued delivery, the sender bots know.
    store.set(`house.inboxes.v1.work/${OLD}`, JSON.stringify({ cursor: "c1" }));
    journalOf(store).recordInbox("work", inbox, { id: "e1", title: "New post", text: "body" });
    const queued = store.add("work", "sibling", { text: "event", origin: "inbox", ref: `house-inbox:${OLD}:e1:sibling` as never, header: { channel: { inbox: OLD } } as never });
    const sender = store.personId("work", `inbox:${OLD}` as never);
    // The first run stops between the database and the config (a crash): the database moved, the config did not yet.
    const crashing = { document: () => config.document(), load: () => config.load(), renameInbox: async () => { throw new Error("killed"); } };
    await expect(renameUrlInboxes({ records: store, config: crashing, key: KEY })).rejects.toThrow("killed");
    expect((await config.load()).houses[0]!.inboxes!.map((each) => each.name)).toEqual([OLD, "mine"]);
    expect(JSON.parse(store.get(INBOX_RENAMES_KEY)!)).toEqual([{ house: "work", from: OLD, to: NEW, source: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(store.get(INBOX_RENAMES_KEY)).not.toContain("example.com"); // a keyed fingerprint, never the URL
    // The next start: the same plan, each step finding done what was done.
    await renameUrlInboxes({ records: store, config, key: KEY });
    await renameUrlInboxes({ records: store, config, key: KEY }); // and again: nothing left to do, nothing broken
    expect((await config.load()).houses[0]!.inboxes!.map((each) => each.name)).toEqual([NEW, "mine"]);
    expect(store.get(`house.inboxes.v1.work/${OLD}`)).toBeUndefined();
    expect(JSON.parse(store.get(`house.inboxes.v1.work/${NEW}`)!)).toEqual({ cursor: "c1" });
    expect(journalOf(store).find("work", "sibling", { inbox: NEW }).events.map((event) => event.title)).toEqual(["New post"]);
    expect(journalOf(store).find("work", "sibling", { inbox: OLD }).events).toEqual([]);
    expect(store.unfinished("work", "sibling").find((message) => message.id === queued.id)).toMatchObject({ ref: `house-inbox:${NEW}:e1:sibling`, header: { channel: { inbox: NEW } } });
    expect(String(store.personRef("work", sender))).toBe(`inbox:${NEW}`);
    expect(store.personId("work", `inbox:${NEW}` as never)).toBe(sender);
  } finally { store.close(); }
});

/** A workspace with an inbox whose id came from its URL's path, its rename planned and its database moved (then a crash). */
async function halfRenamed() {
  const OLD = "rss-atom-example-com-feeds-alice-rs-1a2b3c", NEW = "feeds-1a2b3c";
  const paths = household();
  const yaml = (inboxes: string[]) => [
    `version: ${CONFIG_VERSION}`, "houses:", "  work:", "    network: { allow: [] }", "    features: { inboxes: true }", "    pets:", "      sibling: {}",
    "    channels:", `      - {kind: telegram-private, chat: "100", token: "4242:${"A".repeat(35)}", pets: [sibling]}`, inboxes.length ? "    inboxes:" : "    inboxes: []", ...inboxes, "",
  ].join("\n");
  const inbox = (name: string, url = "https://example.com/feeds/alice/rss") => `      - {name: ${name}, title: Feeds, channel: "100", pets: [sibling], source: {kind: rss, url: "${url}"}}`;
  writeFileSync(paths.configFile, yaml([inbox(OLD)]));
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  const store = new SqliteStore(paths.database);
  const crashing = { document: () => config.document(), load: () => config.load(), renameInbox: async () => { throw new Error("killed"); } };
  await expect(renameUrlInboxes({ records: store, config: crashing, key: KEY })).rejects.toThrow("killed");
  return { OLD, NEW, paths, config, store, yaml, inbox };
}

test("migration 12 checks the config step against its plan: a hand-rename, a hand-delete or a new inbox under the old id stops it, named, never taken as done", async () => {
  for (const [what, inboxes, error] of [
    ["renamed by hand", (h: Awaited<ReturnType<typeof halfRenamed>>) => [h.inbox("my-feed")], "has no inbox 'rss-atom-example-com-feeds-alice-rs-1a2b3c' any more"],
    ["removed by hand", () => [], "has no inbox 'rss-atom-example-com-feeds-alice-rs-1a2b3c' any more"],
    ["a new inbox under the old id", (h: Awaited<ReturnType<typeof halfRenamed>>) => [h.inbox(h.OLD, "https://example.com/another/feed")], "watches something else now"],
    ["the new id taken", (h: Awaited<ReturnType<typeof halfRenamed>>) => [h.inbox(h.OLD), h.inbox(h.NEW, "https://example.com/another/feed")], "another inbox has the id 'feeds-1a2b3c'"],
  ] as const) {
    const h = await halfRenamed();
    try {
      writeFileSync(h.paths.configFile, h.yaml(inboxes(h)));
      const before = readFileSync(h.paths.configFile, "utf8");
      const refused = await renameUrlInboxes({ records: h.store, config: h.config, key: KEY }).then(() => "", (e: Error) => e.message);
      expect([what, refused]).toEqual([what, expect.stringContaining(error)]);
      expect(refused).toContain("Household was renaming inbox 'rss-atom-example-com-feeds-alice-rs-1a2b3c' of workspace work to 'feeds-1a2b3c'");
      expect(readFileSync(h.paths.configFile, "utf8")).toBe(before); // nothing written
      // Through the migration runner: it stops, and is not recorded as done (the next start tries again).
      await expect(migrateHousehold({ config: h.config, records: h.store, key: KEY, migrations: MIGRATIONS.filter((each) => each.id === 12) })).rejects.toThrow(error);
      expect(appliedMigrations(h.store).map((each) => each.id)).not.toContain(12);
    } finally { h.store.close(); }
  }
});

/** A workspace with one inbox (`source`), and its database, as before the upgrade's state migrations. */
function beforeUpgrade(source: string) {
  const paths = household();
  writeFileSync(paths.configFile, [
    `version: ${CONFIG_VERSION}`, "houses:", "  work:", "    network: { allow: [] }", "    features: { inboxes: true }", "    pets:", "      sibling: {}",
    "    channels:", `      - {kind: telegram-private, chat: "100", token: "4242:${"A".repeat(35)}", pets: [sibling]}`,
    "    inboxes:", `      - {name: feed, title: Feed, channel: "100", pets: [sibling], source: ${source}}`, "",
  ].join("\n"));
  return { paths, config: new ConfigStore(paths.configFile, knownChannelKinds, []), store: new SqliteStore(paths.database) };
}

test("migration 12: what inboxes brought before is suppressed where it is kept, never masked again: ids, refs, times and statuses stay, search finds no word of it; run twice, the same", async () => {
  const hidden = "alice-private";
  const { paths, config, store } = beforeUpgrade(`{kind: rss, url: "https://example.com/feeds/${hidden}"}`);
  try {
    const inbox = (await config.load()).houses[0]!.inboxes![0]!;
    // Kept before the upgrade, as they came: of a configured inbox, and of one gone since.
    journalOf(store).recordInbox("work", { ...inbox, title: `Feed · example.com/feeds/${hidden}` }, { id: "e1", title: `New on https://example.com/feeds/${hidden}`, text: `see example.com/feeds/${hidden}.`, url: `https://example.com/feeds/${hidden}/post1.html`, occurredAt: "2026-01-02T03:04:05.000Z", metadata: { link: `https://example.com/feeds/${hidden}` } }, Date.parse("2026-01-03T00:00:00Z"));
    journalOf(store).recordInbox("work", { ...inbox, name: "gone", title: "Gone" }, { id: "e2", title: `Old on https://old.example.net/private/${hidden}/x`, text: "body", url: `https://old.example.net/private/${hidden}/x` });
    store.remember("work", { refs: ["house-inbox:feed:e1" as never], place: "p1", pet: "sibling", journals: ["sibling"], sender: { kind: "household" }, text: `Feed · New on https://example.com/feeds/${hidden}`, excerpt: `New on https://example.com/feeds/${hidden}`, relayed: true, facts: { shown: { title: hidden } } } as never);
    const queued = store.add("work", "sibling", { text: `External inbox event.\n${JSON.stringify({ inbox: "Feed", id: "e1", title: `New on ${hidden}`, receivedAt: "2026-01-03T00:00:00.000Z", metadata: { k: hidden } })}`, origin: "inbox", ref: "house-inbox:feed:e1:sibling" as never, header: { from: { id: "u1", name: "Feed", trust: "guest" }, channel: { id: "c1", kind: "telegram-private", name: "x", audience: "private", meta: { inbox: "feed", source: "rss", inboxTitle: `Feed · ${hidden}`, eventTitle: `New on ${hidden}` } } } as never }); // as `Chat.deliverInbox` makes it (the producer's own test: history.test.ts)
    store.set("house.inboxes.v1.work/feed", JSON.stringify({ fingerprint: "f", recent: [{ id: "e1", title: `New on ${hidden}`, at: "t", status: "queued" }], error: `GET example.com/feeds/${hidden} failed`, pending: [{ item: { id: "e3", title: `Queued ${hidden}`, text: "x", url: "https://example.com/x" }, delivered: ["sibling"] }], cursor: "kept as is", seen: ["s1"] }));
    const db = new Database(paths.database);
    const kept = () => db.query("SELECT id, house, inbox, event_id, received, occurred FROM inbox_events ORDER BY id").all();
    const ids = kept();
    const everything = () => JSON.stringify([journalOf(store).find("work", "sibling", {}), store.unfinished("work", "sibling"), store.get("house.inboxes.v1.work/feed"), db.query("SELECT text, excerpt, facts FROM chat_messages").all()]);
    expect(everything()).toContain(hidden);
    await suppressPreUpgradeInboxText({ records: store, config, key: KEY });
    const once = everything();
    expect(once).not.toContain(hidden);
    expect(once).toContain(HIDDEN);
    expect(kept()).toEqual(ids); // ids, inboxes, times as they were
    expect(journalOf(store).find("work", "sibling", {}).events.map((event) => [event.title, event.text, event.url, event.metadata])).toEqual([[HIDDEN, HIDDEN, undefined, {}], [HIDDEN, HIDDEN, undefined, {}]]);
    const message = db.query<{ ref: string; status: string; text: string; meta: string }, [number]>("SELECT ref, status, text, meta FROM messages WHERE id = ?").get(queued.id)!;
    expect([message.ref, message.status]).toEqual(["house-inbox:feed:e1:sibling", "received"]);
    expect(JSON.parse(message.text.slice(message.text.indexOf("\n") + 1))).toEqual({ inbox: HIDDEN, id: "e1", title: HIDDEN, receivedAt: "2026-01-03T00:00:00.000Z" });
    expect(JSON.parse(message.meta)).toMatchObject({ from: { id: "u1", name: HIDDEN }, channel: { meta: { inbox: "feed", source: "rss", inboxTitle: HIDDEN, eventTitle: HIDDEN } } });
    const state = JSON.parse(store.get("house.inboxes.v1.work/feed")!);
    expect(state).toMatchObject({ fingerprint: "f", cursor: "kept as is", seen: ["s1"], recent: [{ id: "e1", title: HIDDEN, at: "t", status: "queued" }], error: HIDDEN, pending: [{ item: { id: "e3", title: HIDDEN, text: HIDDEN }, delivered: ["sibling"] }] });
    // The search indexes answer from what is kept now: no word of what was there before.
    for (const word of [hidden, "body", "Old"]) expect(journalOf(store).find("work", "sibling", { query: word }).events).toEqual([]);
    expect(db.query("SELECT count(*) AS n FROM inbox_event_search WHERE inbox_event_search MATCH ?").get(`"${hidden}"`)).toEqual({ n: 0 });
    expect(db.query("SELECT count(*) AS n FROM chat_search WHERE chat_search MATCH ?").get(`"${hidden}"`)).toEqual({ n: 0 });
    await suppressPreUpgradeInboxText({ records: store, config, key: KEY });
    expect(everything()).toBe(once);
  } finally { store.close(); }
});

test("suppressing one inbox reads and rewrites its rows only (by workspace and inbox, by its refs' prefix), a page at a time, its search entries alone updated", () => {
  const dir = tempDir();
  const store = new SqliteStore(join(dir, "household.db"));
  try {
    const inbox = (name: string) => ({ name, title: name, enabled: true, intervalSeconds: 60, channel: "1", pets: ["sibling"], quiet: [], delivery: "announce" as const, initial: "new" as const, source: { kind: "rss" as const, url: "https://example.com/feed", headers: {} } });
    // Its own: more rows than a page. Around it: an inbox whose name it starts (`feed2`), the same name in another workspace.
    for (let i = 0; i < 1200; i++) journalOf(store).recordInbox("work", inbox("feed"), { id: `e${i}`, title: `ownword ${i}`, text: "t" });
    for (const [house, name] of [["work", "feed2"], ["home", "feed"]] as const) {
      journalOf(store).recordInbox(house, inbox(name), { id: "o1", title: "otherword", text: "t" });
      store.remember(house, { refs: [`house-inbox:${name}:o1` as never], place: "p", pet: "sibling", journals: ["sibling"], sender: { kind: "household" }, text: "otherword post", excerpt: "otherword", relayed: true } as never);
      store.add(house, "sibling", { text: "External inbox event.\n{\"title\":\"otherword\"}", origin: "inbox", ref: `house-inbox:${name}:o1:sibling` as never });
    }
    store.remember("work", { refs: ["house-inbox:feed:e1" as never], place: "p", pet: "sibling", journals: ["sibling"], sender: { kind: "household" }, text: "ownword post", excerpt: "ownword", relayed: true } as never);
    store.add("work", "sibling", { text: "External inbox event.\n{\"title\":\"ownword\"}", origin: "inbox", ref: "house-inbox:feed:e1:sibling" as never });
    const db = new Database(join(dir, "household.db"));
    const others = () => JSON.stringify([
      db.query("SELECT * FROM inbox_events WHERE NOT (house = 'work' AND inbox = 'feed') ORDER BY id").all(),
      db.query("SELECT * FROM chat_messages WHERE text NOT LIKE 'ownword%' AND text != ? ORDER BY id").all(HIDDEN),
      db.query("SELECT * FROM messages WHERE ref NOT LIKE 'house-inbox:feed:%' OR house != 'work' ORDER BY id").all(),
    ]);
    const before = others();
    const counts = store.transaction(() => store.suppressInbox("work", "feed", inboxSuppression("Feed")));
    // What it read: its own rows, every one, nothing else.
    expect(counts).toEqual({ events: 1200, records: 1, messages: 1 });
    expect(others()).toBe(before);
    expect(journalOf(store).find("work", "sibling", { query: "ownword" }).events).toEqual([]);
    expect(db.query("SELECT count(*) AS n FROM chat_search WHERE chat_search MATCH 'ownword'").get()).toEqual({ n: 0 });
    // The others' search entries are as they were: no rebuild took them out or put them back.
    for (const house of ["work", "home"]) expect(journalOf(store).find(house, "sibling", { query: "otherword" }).events).toHaveLength(1);
    expect(db.query("SELECT count(*) AS n FROM chat_search WHERE chat_search MATCH 'otherword'").get()).toEqual({ n: 2 });
    expect(db.query("SELECT count(*) AS n FROM inbox_event_search WHERE inbox_event_search MATCH ?").get(`"${HIDDEN.replace(/[^a-z ]/gi, " ").trim().split(" ")[0]}"`)).toEqual({ n: 1200 });
    // Each select goes by an index, never through every row.
    for (const sql of ["SELECT id FROM inbox_events WHERE house = 'w' AND inbox = 'f' AND id > 0 ORDER BY id LIMIT 500", "SELECT DISTINCT record FROM chat_refs WHERE house = 'w' AND ref >= 'a' AND ref < 'b'", "SELECT id FROM messages WHERE house = 'w' AND ref >= 'a' AND ref < 'b' AND id > 0 ORDER BY id LIMIT 500"]) {
      const plan = JSON.stringify(db.query(`EXPLAIN QUERY PLAN ${sql}`).all());
      expect(plan).toMatch(/USING (COVERING )?INDEX|PRIMARY KEY/);
    }
    db.close();
  } finally { store.close(); }
});

test("suppression and migration 12's discovery read a page at a time: no read takes more rows than a page, however many an inbox kept", () => {
  const dir = tempDir();
  const store = new SqliteStore(join(dir, "household.db"));
  try {
    const inbox = { name: "feed", title: "Feed", enabled: true, intervalSeconds: 60, channel: "1", pets: ["sibling"], quiet: [], delivery: "announce" as const, initial: "new" as const, source: { kind: "rss" as const, url: "https://example.com/feed", headers: {} } };
    for (let i = 0; i < 120; i++) {
      journalOf(store).recordInbox("work", inbox, { id: `e${i}`, title: `word ${i}`, text: "t" });
      store.remember("work", { refs: [`house-inbox:feed:e${i}` as never], place: "p", pet: "sibling", journals: ["sibling"], sender: { kind: "household" }, text: `post ${i}`, excerpt: "post", relayed: true } as never);
      store.add("work", "sibling", { text: "External inbox event.\n{}", origin: "inbox", ref: `house-inbox:feed:e${i}:sibling` as never });
    }
    // Every read's rows, as the store's database answers them.
    const db = (store as unknown as { db: Database }).db;
    const query = db.query.bind(db), sizes: number[] = [];
    (db as unknown as { query: typeof db.query }).query = ((sql: string) => {
      const statement = query(sql);
      const all = statement.all.bind(statement);
      return Object.assign(statement, { all: (...args: never[]) => { const rows = all(...args); sizes.push(rows.length); return rows; } });
    }) as typeof db.query;
    expect(store.inboxesKept()).toEqual([{ house: "work", inbox: "feed" }]);
    expect(Math.max(...sizes)).toBe(1); // one row per inbox, told apart in SQL
    sizes.length = 0;
    expect(store.transaction(() => store.suppressInbox("work", "feed", inboxSuppression("Feed"), 50))).toEqual({ events: 120, records: 120, messages: 120 });
    expect(Math.max(...sizes)).toBeLessThanOrEqual(51);
    (db as unknown as { query: typeof db.query }).query = query;
    expect(JSON.stringify(new Database(join(dir, "household.db")).query("SELECT text FROM chat_messages").all())).not.toContain("post ");
  } finally { store.close(); }
});

test("the upgrade, end to end: names made from what inboxes watch become names by their kind, their ids follow (the old ones aliases), what they kept is hidden; run again, nothing", async () => {
  const paths = household();
  // As this Household's previous version left them: the form's default names, made from what each watched, and ids from those.
  writeFileSync(paths.configFile, [
    "version: 9", "houses:", "  work:", "    network: { allow: [] }", "    features: { inboxes: true }", "    pets:", "      sibling: {}",
    "    channels:", `      - {kind: telegram-private, chat: "100", token: "4242:${"A".repeat(35)}", pets: [sibling]}`, "    inboxes:",
    `      - {name: rss-atom-example-com-feeds-alice-rs-1a2b3c, title: "RSS / Atom · example.com/feeds/alice/rss", channel: "100", pets: [sibling], source: {kind: rss, url: "https://example.com/feeds/alice/rss"}}`,
    `      - {name: imap-me-on-imap-example-com-0f0f0f, title: "IMAP · me on imap.example.com", channel: "100", pets: [sibling], source: {kind: imap, host: imap.example.com, port: 993, username: me, password: pw}}`,
    `      - {name: mine, title: Mine, channel: "100", pets: [sibling], source: {kind: rss, url: "https://example.com/other/rss"}}`,
    // Its owner's own name and id, naming its host: both rewritten too (bots see both).
    `      - {name: status-example-org-checks, title: "Status (status.example.org)", channel: "100", pets: [sibling], source: {kind: health, url: "https://status.example.org/checks/api"}}`, "",
  ].join("\n"));
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  const store = new SqliteStore(paths.database);
  const service0 = () => inboxesFor(store, { post: async () => {}, pet: () => {} });
  try {
    const OLD = "rss-atom-example-com-feeds-alice-rs-1a2b3c";
    // An inbox deleted before the upgrade: its history kept under its id made from its old default name.
    const GONE = "json-watcher-api-example-net-v1-sta-9e9e9e";
    const archive = (name: string, title: string, kind: "json-watch" | "rss", id: string) => journalOf(store).recordInbox("work", { name, title, enabled: true, intervalSeconds: 60, channel: "100", pets: ["sibling"], quiet: [], delivery: "announce", initial: "new", source: kind === "rss" ? { kind, url: "https://feeds.example.net/x", headers: {} } : { kind, url: "https://api.example.net/v1/status", headers: {}, pointers: [] } }, { id, title: `changed · ${title}`, text: "x" });
    archive(GONE, "JSON watcher · api.example.net/v1/status", "json-watch", "g1");
    // Two more deleted ones: an owner's own id and name naming its host, and one whose neutral id is taken already.
    archive("my-feeds-example-net", "My feed (feeds.example.net)", "rss", "g2");
    archive("archived-rss-feed-1", "Old feed", "rss", "g3");
    const old = { name: OLD, title: "RSS / Atom · example.com/feeds/alice/rss", enabled: true, intervalSeconds: 60, channel: "100", pets: ["sibling"], quiet: [], delivery: "announce" as const, initial: "new" as const, source: { kind: "rss" as const, url: "https://example.com/feeds/alice/rss", headers: {} } };
    journalOf(store).recordInbox("work", old, { id: "e1", title: "New on example.com/feeds/alice/rss", text: "body" });
    store.add("work", "sibling", { text: 'External inbox event.\n{"title":"New on example.com/feeds/alice/rss"}', origin: "inbox", ref: `house-inbox:${OLD}:e1:sibling` as never });
    expect((await migrateHousehold({ config, records: store, key: KEY })).map((step) => step.id)).toEqual([10, 11, 12, 13, 14, 15]);
    const inboxes = (await config.load()).houses[0]!.inboxes!;
    expect(inboxes.map((each) => [each.name, each.title])).toEqual([["rss-feed-1-1a2b3c", "RSS feed 1"], ["mailbox-1-0f0f0f", "Mailbox 1"], ["mine", "Mine"], [expect.stringMatching(/^health-check-1-[0-9a-f]{6}$/), "Health check 1"]]);
    // The archived one renamed by its history; a bot's list of archives names only the new ids.
    // Every archived inbox gets a neutral id (one already named archived-rss-feed-1 too), none an id there was; each
    // history stays its own.
    expect(journalOf(store).list("work", "sibling").map((each) => [each.inbox, each.events]).sort()).toEqual([["archived-json-watcher-1", 1], ["archived-rss-feed-2", 1], ["archived-rss-feed-3", 1], ["rss-feed-1-1a2b3c", 1]]);
    expect(JSON.stringify(journalOf(store).find("work", "sibling", {}))).not.toMatch(/example\.net|example-net/);
    expect(service0().currentName("work", "my-feeds-example-net")).toBe("archived-rss-feed-3");
    // What it kept went with it, hidden; bots that knew it by its old id still find it.
    const kept = JSON.stringify([journalOf(store).find("work", "sibling", { inbox: "rss-feed-1-1a2b3c" }), store.unfinished("work", "sibling")]);
    expect(kept).toContain(HIDDEN);
    expect(kept).toContain("house-inbox:rss-feed-1-1a2b3c:e1:sibling");
    for (const word of ["example.com", "alice", "imap"]) expect(kept).not.toContain(word);
    for (const name of (await config.load()).houses[0]!.inboxes!.map((each) => `${each.name} ${each.title}`)) for (const word of ["example", "status-example", "imap"]) expect(name).not.toContain(word);
    const service = inboxesFor(store, { post: async () => {}, pet: () => {} });
    service.setHouses((await config.load()).houses);
    expect(service.currentName("work", OLD)).toBe("rss-feed-1-1a2b3c");
    expect(service.currentName("work", "imap-me-on-imap-example-com-0f0f0f")).toBe("mailbox-1-0f0f0f");
    // The next start: nothing left to run, nothing changed.
    const before = readFileSync(paths.configFile, "utf8");
    expect(await migrateHousehold({ config, records: store, key: KEY })).toEqual([]);
    expect(readFileSync(paths.configFile, "utf8")).toBe(before);
  } finally { store.close(); }
});

test("the upgrade reserves every id before it picks one: a configured inbox's new id held by an archive is not merged into it; every archive, one already shaped archived-…-N too, gets a neutral id; run again, nothing", async () => {
  const paths = household();
  writeFileSync(paths.configFile, [
    "version: 9", "houses:", "  work:", "    network: { allow: [] }", "    features: { inboxes: true }", "    pets:", "      sibling: {}",
    "    channels:", `      - {kind: telegram-private, chat: "100", token: "4242:${"A".repeat(35)}", pets: [sibling]}`, "    inboxes:",
    `      - {name: rss-atom-example-com-feeds-alice-rs-1a2b3c, title: "RSS / Atom · example.com/feeds/alice/rss", channel: "100", pets: [sibling], source: {kind: rss, url: "https://example.com/feeds/alice/rss"}}`, "",
  ].join("\n"));
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  const store = new SqliteStore(paths.database);
  try {
    const event = (name: string, kind: "rss" | "json-watch", id: string) => journalOf(store).recordInbox("work", { name, title: "t", enabled: true, intervalSeconds: 60, channel: "100", pets: ["sibling"], quiet: [], delivery: "announce", initial: "new", source: kind === "rss" ? { kind, url: "https://x.example/f", headers: {} } : { kind, url: "https://x.example/f", headers: {}, pointers: [] } }, { id, title: id, text: id });
    event("rss-atom-example-com-feeds-alice-rs-1a2b3c", "rss", "configured-event");
    // Deleted before the upgrade: one under the very id the configured inbox would get, one an owner named archived-…-N.
    event("rss-feed-1-1a2b3c", "rss", "archive-event");
    event("archived-example-com-1", "json-watch", "owner-event");
    await migrateHousehold({ config, records: store, key: KEY });
    const configured = (await config.load()).houses[0]!.inboxes![0]!;
    expect(configured.name).toBe("rss-feed-1-1a2b3c-2");
    const histories = Object.fromEntries(journalOf(store).list("work", "sibling").map((each) => [each.inbox, each.events]));
    expect(histories).toEqual({ "rss-feed-1-1a2b3c-2": 1, "archived-rss-feed-1": 1, "archived-json-watcher-1": 1 });
    expect(journalOf(store).find("work", "sibling", { inbox: "rss-feed-1-1a2b3c-2" }).events).toHaveLength(1);
    expect(JSON.stringify(journalOf(store).list("work", "sibling"))).not.toContain("example-com");
    // The next start: nothing more.
    const before = JSON.stringify([readFileSync(paths.configFile, "utf8"), journalOf(store).list("work", "sibling")]);
    expect(await migrateHousehold({ config, records: store, key: KEY })).toEqual([]);
    expect(JSON.stringify([readFileSync(paths.configFile, "utf8"), journalOf(store).list("work", "sibling")])).toBe(before);
  } finally { store.close(); }
});

test("incarnations are backfilled once: each bot and running sideworker its own (the sideworker's bound to its bot's); no home claimed (the conservative rule at the start does that), nothing for a closed one", async () => {
  const dir = tempDir();
  const path = join(dir, "household.yaml");
  writeFileSync(path, `version: ${CONFIG_VERSION}\nhouses:\n  work:\n    network: { allow: [] }\n    pets:\n      sibling: {}\n      desk: {}\n`);
  const config = new ConfigStore(path, knownChannelKinds, []);
  const store = new SqliteStore(":memory:");
  try {
    // As Sideworkers keeps them: one running (sw-one), two closed (sw-old; desk, whose name is a bot of the config now).
    setWorkers(store.agentRecords, [{ house: "work", name: "sw-one", parent: "sibling", cwd: "/home/agent/work", createdAt: 1, cpus: 1, memoryMiB: 512 }]);
    store.set("sideworkers.v1.used-names", JSON.stringify(["work/sw-one", "work/sw-old", "work/desk"]));
    store.set("sideworkers.v1.used-by", JSON.stringify({ "work/sw-one": "sibling", "work/sw-old": "sibling", "work/desk": "sibling" }));
    // Chat history from before: every backfilled incarnation's is its own (no cut).
    store.remember("work", { refs: ["t.1.1"], place: "pet:sibling@telegram-private:1", pet: "sibling", journals: ["sibling"], sender: { kind: "pet", name: "sibling" }, text: "hi", excerpt: "hi" });
    const run = migrateHousehold({ config, records: store, key: KEY, migrations: MIGRATIONS.filter((each) => each.id === 13) });
    expect((await run).map((each) => each.id)).toEqual([13]);
    const { incarnations } = store;
    const sibling = incarnations.current("work", "sibling")!, desk = incarnations.current("work", "desk")!, worker = incarnations.current("work", "sw-one")!;
    expect([sibling.role, desk.role, worker.role, worker.parent, incarnations.last("work", "sw-old")]).toEqual(["bot", "bot", "sideworker", sibling.id, undefined]);
    expect([incarnations.owner("work", "sibling"), incarnations.owner("work", "desk"), incarnations.owner("work", "sw-one"), incarnations.owner("work", "sw-old")]).toEqual([undefined, undefined, undefined, undefined]);
    expect(incarnations.children(sibling.id).map(({ name }) => name)).toEqual(["sw-one"]);
    expect([sibling, desk, worker].map(({ historyFloor }) => historyFloor)).toEqual([0, 0, 0]);
    // Its record says whose it is now (its own id never changes).
    const [record] = store.agentRecords.list("sideworker");
    expect([record!.incarnation, record!.parentIncarnation, record!.agentId]).toEqual([worker.id, sibling.id, expect.stringMatching(/^agt-/)]);
    // Once: recorded as run, and the same again changes nothing.
    expect(await migrateHousehold({ config, records: store, key: KEY, migrations: MIGRATIONS.filter((each) => each.id === 13) })).toEqual([]);
    await backfillIncarnations({ records: store, config, key: KEY });
    expect([incarnations.current("work", "sibling")!.id, incarnations.current("work", "sw-one")!.id]).toEqual([sibling.id, worker.id]);
    expect(incarnations.children(sibling.id)).toHaveLength(1);
  } finally { store.close(); }
});

/** A backup folder made by hand under `name` (an older Household's, or one to prune), with a database in it. */
function handMade(paths: { stateDir: string }, name: string): void {
  mkdirSync(join(paths.stateDir, "backups", name), { recursive: true });
  writeFileSync(join(paths.stateDir, "backups", name, "household.db"), "x");
}

test("retention: both families in one pool per kind, newest first by time then collision number; the copy just made is never pruned, nor one a restore not finished names", () => {
  const paths = household();
  new SqliteStore(paths.database).close();
  writeFileSync(paths.configFile, OLD);
  // Five older start copies, newer than the clock now says: the new one is the oldest of the pool, and kept.
  for (let day = 10; day < 15; day++) handMade(paths, `pre-migrate-202612${day}T000000Z`);
  for (let day = 10; day < 16; day++) handMade(paths, `pre-migrate-202612${day}T000000Z-plugin-notes`);
  const fresh = backUpBeforeMigrating(paths, { now: new Date("2026-12-01T00:00:00Z") }).dir!.split("/").at(-1)!;
  // The copy just made counts among the five: it, and the four newest of the rest.
  const start = listBackups(paths).filter((each) => each.kind === "start").map((each) => each.name);
  expect(start).toEqual([14, 13, 12, 11].map((day) => `pre-migrate-202612${day}T000000Z`).concat(fresh));
  // A plugin's copy prunes its own pool only (both families), never the start pool.
  backUpDatabase(paths, "plugin-notes", new Date("2026-12-20T00:00:00Z"));
  expect(listBackups(paths).filter((each) => each.kind === "plugin").map((each) => each.name)).toEqual(["paired-20261220T000000Z-plugin-notes", ...[15, 14, 13, 12].map((day) => `pre-migrate-202612${day}T000000Z-plugin-notes`)]);
  expect(listBackups(paths).filter((each) => each.kind === "start")).toHaveLength(5);
  // Two in one second: the later one (its collision number) first.
  const again = household();
  new SqliteStore(again.database).close();
  writeFileSync(again.configFile, OLD);
  for (let n = 0; n < 3; n++) backUpBeforeMigrating(again, { now: new Date("2026-12-24T11:57:19Z") });
  expect(listBackups(again).map((each) => each.name)).toEqual(["paired-20261224T115719Z-3", "paired-20261224T115719Z-2", "paired-20261224T115719Z"]);
  // A restore not finished names its backup and its pre-restore pair: neither is pruned while it is marked.
  const absent = { absent: true as const };
  writeRestoreMarker(again.stateDir, { format: 1, backup: "paired-20261224T115719Z", mode: "pair", lineage: "reset", pre: "pre-restore-20261224T115719Z", config: "/x/household.yaml", database: "/x/household.db", digests: { config: absent, database: absent }, preDigests: { config: absent, database: absent, lineage: absent }, stamp: "x" });
  for (let hour = 12; hour < 19; hour++) backUpBeforeMigrating(again, { now: new Date(`2026-12-24T${hour}:00:00Z`) });
  // The one the marker names counts among the five: it, and the four newest.
  expect(listBackups(again).map((each) => each.name)).toEqual([18, 17, 16, 15].map((hour) => `paired-20261224T${hour}0000Z`).concat("paired-20261224T115719Z"));
});

test("what a crash left in the backups' folder (a copy being made, one being pruned) is never listed, and the next start's backup clears it", () => {
  const paths = household();
  new SqliteStore(paths.database).close();
  writeFileSync(paths.configFile, OLD);
  handMade(paths, ".paired-20261201T000000Z.partial");
  handMade(paths, ".deleting-paired-20261130T000000Z-0a0b0c0d");
  expect(listBackups(paths)).toEqual([]);
  backUpBeforeMigrating(paths, { now: new Date("2026-12-02T00:00:00Z") });
  expect(readdirSync(join(paths.stateDir, "backups")).sort()).toEqual(["paired-20261202T000000Z"]);
});

test("many copies in one second: each numbered above every one of that second and label (a pruned name is never taken again), the five newest kept, one order whatever the labels", () => {
  const paths = household();
  writeFileSync(paths.configFile, OLD);
  const at = new Date("2026-12-24T10:00:00Z");
  const made: string[] = [];
  for (let n = 0; n < 9; n++) {
    const store = new SqliteStore(paths.database);
    store.set("copy", String(n)); // each one's contents its own
    store.close();
    made.push(backUpDatabase(paths, "plugin-notes", at).split("/").at(-1)!);
  }
  expect(made).toEqual(["paired-20261224T100000Z-plugin-notes", ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `paired-20261224T100000Z-${n}-plugin-notes`)]);
  expect(listBackups(paths).filter((each) => each.kind === "plugin").map((each) => each.name)).toEqual(made.slice(4).reverse());
  for (const name of made.slice(4)) {
    const copy = new Database(join(paths.stateDir, "backups", name, "household.db"), { readonly: true });
    try { expect(copy.query("SELECT value FROM state WHERE key = 'copy'").get()).toEqual({ value: String(made.indexOf(name)) }); } finally { copy.close(); }
  }
});

test("plugin copies of many labels in one second are numbered across the pool, in the order they were made: the five kept are the five newest, no name taken twice (GPT's a, b, c, d, z, e, z)", () => {
  const paths = household();
  writeFileSync(paths.configFile, OLD);
  const at = new Date("2026-12-24T10:00:00Z");
  const made: string[] = [];
  ["a", "b", "c", "d", "z", "e", "z"].forEach((label, index) => {
    const store = new SqliteStore(paths.database);
    store.set("copy", String(index + 1));
    store.close();
    made.push(backUpDatabase(paths, `plugin-${label}`, at).split("/").at(-1)!);
  });
  expect(new Set(made).size).toBe(7);
  expect(made).toEqual(["paired-20261224T100000Z-plugin-a", "paired-20261224T100000Z-2-plugin-b", "paired-20261224T100000Z-3-plugin-c", "paired-20261224T100000Z-4-plugin-d", "paired-20261224T100000Z-5-plugin-z", "paired-20261224T100000Z-6-plugin-e", "paired-20261224T100000Z-7-plugin-z"]);
  const kept = listBackups(paths).filter((each) => each.kind === "plugin").map((each) => each.name);
  const contents = kept.map((name) => {
    const copy = new Database(join(paths.stateDir, "backups", name, "household.db"), { readonly: true });
    try { return copy.query<{ value: string }, []>("SELECT value FROM state WHERE key = 'copy'").get()!.value; } finally { copy.close(); }
  });
  expect(contents).toEqual(["7", "6", "5", "4", "3"]);
});

test("the sweep removes only what Household made around a backup's name (a copy being made, one being pruned), never another folder of that shape, nor a link", () => {
  const paths = household();
  new SqliteStore(paths.database).close();
  writeFileSync(paths.configFile, OLD);
  const root = join(paths.stateDir, "backups");
  mkdirSync(root, { recursive: true });
  for (const name of [".paired-20261201T000000Z.partial", ".deleting-pre-restore-20261130T000000Z-0a0b0c0d", ".deleting-pre-migrate-20261129T000000Z-0a0b0c0e", ".manual.partial", ".pre-migrate-20261201T000000Z-manual.partial", ".deleting-notes", ".deleting-paired-20261130T000000Z", ".deleting-paired-20261130T000000Z-zzzzzzzz"]) handMade(paths, name);
  const elsewhere = tempDir();
  symlinkSync(elsewhere, join(root, ".paired-20261202T000000Z.partial"));
  backUpBeforeMigrating(paths, { now: new Date("2026-12-02T00:00:00Z") });
  // An older Household's name in a `.partial`: never one Household made (it made its folders under their own names).
  expect(readdirSync(root).sort()).toEqual([".deleting-notes", ".deleting-paired-20261130T000000Z", ".deleting-paired-20261130T000000Z-zzzzzzzz", ".manual.partial", ".paired-20261202T000000Z.partial", ".pre-migrate-20261201T000000Z-manual.partial", "paired-20261202T000000Z-2"]); // the link's name taken: numbered above it
  expect(existsSync(elsewhere)).toBe(true);
});
