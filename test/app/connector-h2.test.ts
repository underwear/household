import { expect, test } from "bun:test";
import { join } from "node:path";
import { BINDINGS_UNAVAILABLE, ConnectorBindings } from "../../src/app/connector-host";
import { connectionGone, LEGACY_CONNECTOR_ADOPTION, LEGACY_CONNECTOR_LISTS, LEGACY_CONNECTOR_REVISIONS } from "../../src/app/connectors";
import { mayUse, workspacePets } from "../../src/core/connector-bindings";
import { CONNECTOR_MARK, legacyConnectorKey } from "../../src/core/connector-lists";
import type { House } from "../../src/core/household";
import { MigrationRegistry } from "../../src/infra/migration-registry";
import { pluginHostMigrations } from "../../src/infra/plugin-store";
import { coreMigrations } from "../../src/infra/sqlite-schema";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { V020_READERS, V021_ENTRIES, V021_READERS } from "./connector-list-fixtures";
import { callControl } from "../../src/infra/control-socket";
import { tempDir, waitFor } from "../helpers";
import { FIXTURE, FIXTURE_CONNECTION, householdFixture } from "./household-fixture";
import { Database } from "bun:sqlite";
import type { StatusReport } from "../../src/app/daemon";

/*
 * H2 through a running Household (p4-design.md §7.2, §11): what an older Household left behind, taken up by this one.
 */

test("Household 0.21's removal of a workspace planned a bot's deletion for the mark; this one resumes it without error: ended as complete, nothing deleted, said once", async () => {
  const f = await householdFixture();
  // As 0.21's `removeWorkspace` persists it (`leftNames` reads its connectors' bound names, the mark among them).
  f.read((store) => store.set("deletions.v1", JSON.stringify([{ id: "0123456789abcdef", house: "gone", pet: CONNECTOR_MARK, reason: "workspace", role: "bot", at: 1, phase: "asked", files: "delete" }])));
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  try {
    await waitFor(() => f.read((store) => store.get("deletions.v1")) === "[]", 5000);
    await callControl(f.paths.socket, "/reload");
    expect(f.lines.filter((line) => line.includes("names no bot"))).toHaveLength(1);
    expect(f.lines.filter((line) => line.includes(CONNECTOR_MARK) && !line.includes("names no bot"))).toEqual([]);
    expect(f.runtime.calls.filter((call) => call.includes("bots are chosen"))).toEqual([]);
    // The fixture's own bot runs on, untouched.
    expect(f.read((store) => store.incarnations.current(FIXTURE.house, FIXTURE.bot))).toBeDefined();
  } finally { await daemon.stop(); }
}, 30_000);

/** Workspaces as configured: work with bots sibling and chair; other with otto. */
const WORK: House = { name: "work", pets: [{ name: "sibling" }, { name: "chair" }], network: { kind: "allowlist", allow: [] }, people: { owners: [] }, channels: [] };
const OTHER: House = { ...WORK, name: "other", pets: [{ name: "otto" }] };
const LISTS = { shapes: LEGACY_CONNECTOR_LISTS, adopted: LEGACY_CONNECTOR_ADOPTION, revisions: LEGACY_CONNECTOR_REVISIONS };
/** A Google connection as Household 0.21 wrote it, bound to `pets` with full access. */
const v021Google = (id: string, house: string, pets: string[], subject = id) => ({ ...V021_ENTRIES.google, id, house, subject, email: `${id}@example.org`, writable: ["gmail"], pets, writePolicy: "auto" });

/**
 * One run of a Household of this version over the database at `path`: its records, re-adoption at the start, then
 * Google's plugin as it reads its list (a removed workspace's connections forgotten, as its `forget` does) and core's
 * frame as it checks who may use each connection (`mayUse` of the bindings, at each bot's live incarnation).
 */
function run(path: string, houses: House[]) {
  const store = new SqliteStore(path);
  const bindings = new ConnectorBindings(store.connectorBindings, {
    current: (house, name) => store.incarnations.current(house, name)?.id,
    dormant: (house, name) => store.incarnations.dormant(house, name)?.id,
    ensure: (house, name) => store.incarnations.ensure(house, name, "bot")?.id,
  });
  const report = bindings.adopt(store, LISTS, houses);
  const list = () => JSON.parse(store.get(legacyConnectorKey("google")) ?? "[]") as Record<string, unknown>[];
  if (store.get(legacyConnectorKey("google")) !== undefined) store.set(legacyConnectorKey("google"), JSON.stringify(list().filter((c) => houses.some((house) => house.name === c.house))));
  /** The connections each bot may use now, by id. */
  const usable = (house: string, pet: string) => list().filter((c) => c.house === house && mayUse(workspacePets(houses, house), bindings.bots("google", house, c.id as string), pet)).map((c) => c.id as string).sort();
  const google = { connected: (house: string, id: string) => list().some((c) => c.house === house && c.id === id) };
  return { store, bindings, report, google, usable, list };
}

test("H2 round trip: v0.22 → v0.21 (edit one connection, leave one, disconnect one, remove a workspace, delete and re-create a bot) → v0.22: never wider than the owner's latest choice, which is kept", () => {
  const path = join(tempDir(), "household.db");
  // Household 0.21's database: its bots placed (their incarnations), its Google connections bound by name.
  const seed = new SqliteStore(path, new MigrationRegistry([coreMigrations(), pluginHostMigrations()]));
  for (const [house, name] of [["work", "sibling"], ["work", "chair"], ["other", "otto"]] as const) seed.incarnations.ensure(house, name, "bot");
  const oldSibling = seed.incarnations.current("work", "sibling")!.id;
  seed.set(legacyConnectorKey("google"), JSON.stringify([v021Google("g-edit", "work", ["sibling", "chair"]), v021Google("g-leave", "work", ["sibling"]), v021Google("g-gone", "work", ["sibling"]), v021Google("g-other", "other", ["otto"])]));
  seed.close();

  // v0.22: taken in at its start, each bot at its incarnation; every entry fail-closed.
  let now = run(path, [WORK, OTHER]);
  expect(now.report.adopted.map((each) => each.connection).sort()).toEqual(["g-edit", "g-gone", "g-leave", "g-other"]);
  expect([now.usable("work", "sibling"), now.usable("work", "chair"), now.usable("other", "otto")]).toEqual([["g-edit", "g-gone", "g-leave"], ["g-edit"], ["g-other"]]);
  now.store.close();

  // Down to v0.21 (its own owners: connector-host left alone): its readers see every connection bound to no bot.
  const older = new SqliteStore(path, new MigrationRegistry([coreMigrations(), pluginHostMigrations()]));
  expect(older.dataProblems).toEqual([]);
  const v021List = JSON.parse(older.get(legacyConnectorKey("google"))!) as Record<string, any>[];
  for (const readers of [V021_READERS, V020_READERS]) expect(readers.google!(structuredClone(v021List)).bound).toEqual([CONNECTOR_MARK]);
  // In v0.21: the owner chooses chair alone, Ask me first, for g-edit; g-leave untouched but for its token refreshed;
  // g-gone disconnected; workspace other removed (its connections go with it); sibling deleted and made again
  // (0.21's forgetBot finds no real name in the mark).
  older.incarnations.retire(oldSibling);
  const newSibling = older.incarnations.ensure("work", "sibling", "bot")!.id;
  const edited = v021List.flatMap((c): Record<string, unknown>[] => {
    if (c.id === "g-gone" || c.house === "other") return [];
    const entry = { ...c, pets: (c.pets as string[]).filter((name) => name !== "sibling") };
    if (c.id === "g-edit") return [{ ...entry, pets: ["chair"], writePolicy: "approval" }];
    return [{ ...entry, accessToken: "refreshed-in-021" }];
  });
  older.set(legacyConnectorKey("google"), JSON.stringify(edited));
  older.close();

  // Up to v0.22 again, workspace other gone from the config.
  now = run(path, [WORK]);
  expect(now.report.adopted.map((each) => each.connection)).toEqual(["g-edit"]);
  // g-gone left its list; g-other's workspace left the config (its binding dropped before the lists are read).
  expect(now.report.removed.map((each) => each.connection)).toEqual(["g-gone"]);
  // The latest narrowing kept: chair alone, Ask me first.
  expect([now.bindings.bots("google", "work", "g-edit"), now.bindings.policy("google", "work", "g-edit")]).toEqual([["chair"], "approval"]);
  // The untouched one holds its old binding: the old sibling's incarnation, so the new sibling is refused everywhere.
  expect(now.store.connectorBindings.get("google", "work", "g-leave")!.pets).toEqual([{ name: "sibling", incarnation: oldSibling }]);
  expect(newSibling).not.toBe(oldSibling);
  expect([now.usable("work", "sibling"), now.usable("work", "chair")]).toEqual([[], ["g-edit"]]);
  // Disconnected or removed there: no binding, and its connection gone, so what waited on it is cancelled at the start.
  for (const [house, id] of [["work", "g-gone"], ["other", "g-other"]] as const) {
    expect(now.store.connectorBindings.get("google", house, id)).toBeUndefined();
    expect(connectionGone([{ provider: "google", label: "Google", connected: (h: string, c: string) => now.google.connected(h, c) } as never], { provider: "connector:google", house, connection: id, keyNamespace: "writes" })).toBe("its Google account was disconnected, so this change was cancelled; nothing was done.");
  }
  // Every entry fail-closed again; only its binding fields changed (the token v0.21 refreshed stays).
  expect(now.list().map((c) => [c.id, c.pets, c.writePolicy, c.accessToken])).toEqual([["g-edit", [CONNECTOR_MARK], "disabled", "at-1"], ["g-leave", [CONNECTOR_MARK], "disabled", "refreshed-in-021"]]);
  // Never wider, connection by connection, than what the owner last chose in v0.21 (g-leave: nothing, the mark).
  const chosen: Record<string, { names: string[]; policy: string }> = { "g-edit": { names: ["chair"], policy: "approval" }, "g-leave": { names: [], policy: "disabled" } };
  const reach = { disabled: 0, approval: 1, auto: 2 } as const;
  for (const [id, last] of Object.entries(chosen)) {
    expect([id, now.bindings.bots("google", "work", id).every((name) => last.names.includes(name))]).toEqual([id, true]);
    if (last.names.length) expect([id, reach[now.bindings.policy("google", "work", id)] <= reach[last.policy as keyof typeof reach]]).toEqual([id, true]);
  }
  now.store.close();
});

test("connect in v0.22, then restart: the binding is kept (re-adoption sees the mark), and so is a narrowing made since", () => {
  const path = join(tempDir(), "household.db");
  const first = run(path, [WORK]);
  first.store.incarnations.ensure("work", "sibling", "bot");
  // A connection made in v0.22, as its sign-in leaves it: the entry fail-closed, the owner's choice in the records.
  first.store.set(legacyConnectorKey("google"), JSON.stringify([{ ...V021_ENTRIES.google, id: "g1", house: "work", pets: [CONNECTOR_MARK], writePolicy: "disabled" }]));
  first.bindings.choose("google", "work", "g1", { account: "me@example.org", accountId: "s-1", names: ["sibling", "chair"], writePolicy: "auto" });
  first.bindings.choose("google", "work", "g1", { account: "me@example.org", accountId: "s-1", names: ["sibling"], writePolicy: "approval" });
  first.store.close();
  const again = run(path, [WORK]);
  expect(again.report).toEqual({ adopted: [], removed: [], unreadable: [], left: [] });
  expect([again.bindings.bots("google", "work", "g1"), again.bindings.policy("google", "work", "g1")]).toEqual([["sibling"], "approval"]);
  expect(again.usable("work", "sibling")).toEqual(["g1"]);
  again.store.close();
});

test("the bindings' owner fails to migrate: Household runs, no bot uses any connector (doctor and status say why), reloads succeed; the start after the fix takes the lists in", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  // A table in the way of connector-host's step (and its version gone): its migration fails, rolled back.
  const block = (on: boolean) => {
    const db = new Database(join(f.paths.stateDir, "household.db"));
    try {
      if (on) { db.run("DROP TABLE connector_bindings"); db.run("DROP TABLE connector_pending"); db.run("DELETE FROM owner_versions WHERE owner = 'connector-host'"); db.run("CREATE TABLE connector_pending (x TEXT)"); }
      else db.run("DROP TABLE connector_pending");
    } finally { db.close(); }
  };
  block(true);
  /**
   * The Google accounts the bot may use: none when the tool is not offered at all (its connector refusing every caller),
   * or when it refuses, saying why (Household's records can't be read).
   */
  const accounts = async () => {
    const answer = await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "household_connectors_google_accounts", arguments: {} } });
    if (answer.result?.isError) return (expect(answer.result.content[0].text).toContain(BINDINGS_UNAVAILABLE), []);
    return answer.result ? JSON.parse(answer.result.content[0].text) as unknown[] : (expect(answer.error?.message).toBe("unknown tool household_connectors_google_accounts"), []);
  };
  let daemon = await f.start();
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    expect(await accounts()).toEqual([]);
    expect(await callControl(f.paths.socket, "/reload")).toBeDefined();
    const status = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
    expect(status.connectorRecords?.problem).toBe("Household's connector records can't be read: no bot can use any connector");
    // The list is left as the older Household wrote it: its bot's name, for a later start to take in.
    expect(f.read((store) => JSON.parse(store.get("house.connectors.google.v1")!)[0].pets)).toEqual([FIXTURE.bot]);
  } finally { await daemon.stop(); }
  block(false);
  daemon = await f.start();
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    expect(await accounts()).toMatchObject([{ id: FIXTURE_CONNECTION }]);
    expect((await callControl<StatusReport>(f.paths.socket, "/status"))!.connectorRecords?.notes).toEqual(["the bots of Google account owner@example.com were taken from your choice in an older Household"]);
  } finally { await daemon.stop(); }
}, 30_000);

test("HIGH 1: a bot's deletion v0.21 left pending, the name added again: the v0.22 start carries it out before it takes the lists in, and the new bot under the name inherits nothing", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  // v0.21's state: the fixture's Google connection bound to sibling by name (its list, unmarked); sibling deleted there
  // (its deletion recorded, not carried out yet), then added again (it is in the config).
  const old = f.read((store) => store.incarnations.ensure(FIXTURE.house, FIXTURE.bot, "bot")!.id);
  f.read((store) => store.set("deletions.v1", JSON.stringify([{ id: "fedcba9876543210", house: FIXTURE.house, pet: FIXTURE.bot, reason: "bot", role: "bot", at: 1, phase: "asked", vm: `household.${FIXTURE.house}.${FIXTURE.bot}`, files: "delete", incarnation: old }])));
  const daemon = await f.start();
  try {
    await waitFor(() => f.read((store) => store.get("deletions.v1")) === "[]", 10_000);
    await waitFor(() => f.read((store) => store.incarnations.current(FIXTURE.house, FIXTURE.bot)?.id ?? old) !== old, 10_000);
    await callControl(f.paths.socket, "/reload");
    const binding = f.read((store) => store.connectorBindings.get("google", FIXTURE.house, FIXTURE_CONNECTION));
    expect(binding?.pets ?? []).toEqual([]);
    const answer = await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "household_connectors_google_accounts", arguments: {} } });
    expect(answer.result ? JSON.parse(answer.result.content[0].text) : []).toEqual([]);
  } finally { await daemon.stop(); }
}, 40_000);
