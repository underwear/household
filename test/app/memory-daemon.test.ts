import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { waitFor } from "../helpers";
import { bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import { homesRoot, homeVolume } from "../../src/app/homes";
import { FIXTURE, fixtureDatabase, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * Bots' memory as a plugin in a running Household (p3-design.md §6, P3.6): the memories an older release left are the
 * plugin's, row for row, and the same bot sees the same memories through its tools and the admin (by the plugin's paths
 * and by the old ones); a sideworker's memory is its parent's, its tools and its block; the workspace switch and the
 * plugin itself turned off take tools and blocks away and keep the memory; a bot deleted while the plugin is off has
 * its memory archived (`memory.md`) and cleared as the plugin comes on again.
 */

/**
 * A database Household v0.20.2 (main at b4417a95, before memory was a plugin) left, with memories of workspace `work`:
 * bot `sibling` has `core` (written twice, by the bot then its owner), `user.preferences`, `project.alpha`,
 * `project.alpha.notes` and a deleted `old.note`; bot `other` has `core`. Made by that release's own code:
 *
 *   const store = new SqliteStore(out), m = store.memory;
 *   const put = (house, pet, key, value, revision, actor = "pet") => m.write(house, pet, { key, value, revision }, actor);
 *   put("work", "sibling", "core", "Prefers short answers. Lives in Valencia.", 0);
 *   put("work", "sibling", "core", "Prefers short answers. Lives in Valencia. Μνήμη: owner speaks Greek too.", 1, "owner");
 *   put("work", "sibling", "user.preferences", "Coffee without sugar; meetings after ten.", 0);
 *   put("work", "sibling", "project.alpha", "Deploy on Fridays is forbidden.", 0);
 *   put("work", "sibling", "project.alpha.notes", "The deploy script lives in ~/projects/alpha/deploy.sh", 0);
 *   put("work", "sibling", "old.note", "Something outdated.", 0);
 *   m.delete("work", "sibling", { key: "old.note", revision: 1 }, "pet");
 *   put("work", "other", "core", "The other bot's own notes about deploy windows.", 0);
 *   store.close(); // then VACUUM with a page size of 512, so the file is small
 */
const FROM_MAIN = join(import.meta.dir, "..", "fixtures", "memory-upgrade", "main-b4417a95.db");
const CORE = "Prefers short answers. Lives in Valencia. Μνήμη: owner speaks Greek too.";

const VM = `household.${FIXTURE.house}.${FIXTURE.bot}`;
const WORKER_VM = `household.${FIXTURE.house}.${FIXTURE.worker}`;
const PREVIEW = { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" };

/** What memory's tables hold, read on a connection of its own: counts, the search index, the triggers, the owner's version, search results. */
function measure(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    const count = (sql: string) => (db.query(sql).get() as { n: number }).n;
    const search = (words: string) => (db.query("SELECT m.house, m.pet, m.key FROM pet_memory m WHERE m.id IN (SELECT rowid FROM pet_memory_search WHERE pet_memory_search MATCH ?) ORDER BY m.house, m.pet, m.key").all(words) as { house: string; pet: string; key: string }[]).map((row) => `${row.house}/${row.pet}/${row.key}`);
    return {
      entries: count("SELECT count(*) AS n FROM pet_memory"),
      tombstones: count("SELECT count(*) AS n FROM pet_memory WHERE value IS NULL"),
      history: count("SELECT count(*) AS n FROM pet_memory_history"),
      indexed: count("SELECT count(*) AS n FROM pet_memory_search_docsize"),
      objects: (db.query("SELECT type, name, tbl_name FROM sqlite_master WHERE tbl_name LIKE 'pet_memory%' AND type IN ('table', 'trigger') ORDER BY name").all() as { type: string; name: string }[]).map((row) => `${row.type} ${row.name}`),
      searches: { deploy: search('"deploy"*'), greek: search('"μνήμη"*'), coffee: search('"coffee"* AND "sugar"*') },
      rows: db.query("SELECT house, pet, key, value, revision, updated, actor FROM pet_memory ORDER BY id").all(),
      versions: db.query("SELECT house, pet, key, value, revision, updated, actor FROM pet_memory_history ORDER BY house, pet, key, revision").all(),
    };
  } finally { db.close(); }
}
const ownerVersion = (path: string, owner: string) => {
  const db = new Database(path, { readonly: true });
  try { return (db.query("SELECT version FROM owner_versions WHERE owner = ?").get(owner) as { version: number } | null)?.version; } finally { db.close(); }
};

type Called = { result?: { content?: { text: string }[]; isError?: boolean; tools?: { name: string }[] }; error?: { code: number } };
const call = async (f: HouseholdFixture, pet: string, name: string, args: Record<string, unknown>) => {
  const answer = (await f.mcp(pet, { method: "tools/call", params: { name, arguments: args } })) as Called;
  if (answer.error || answer.result?.isError) throw new Error(answer.result?.content?.[0]?.text ?? `tool error ${answer.error?.code}`);
  return JSON.parse(answer.result!.content![0]!.text) as any;
};
const tools = async (f: HouseholdFixture, pet: string) => (((await f.mcp(pet, { method: "tools/list" })) as Called).result!.tools ?? []).map((each) => each.name).filter((name) => name.startsWith("memory_"));
const sentTo = (f: HouseholdFixture, vm: string) => f.runtime.execs.filter((exec) => exec.startsWith(`${vm}: fake-send `));
const newPath = (pet: string, rest = "") => `/api/houses/${FIXTURE.house}/pets/${pet}/plugins/memory/entries${rest}`;
const oldPath = (pet: string, rest = "") => `/api/houses/${FIXTURE.house}/pets/${pet}/memory${rest}`;

/** The bot writes to its sideworker (`house_send`): the message the worker is given, with what comes before it. */
async function messageWorker(f: HouseholdFixture, text: string): Promise<string> {
  const before = sentTo(f, WORKER_VM).length;
  await call(f, FIXTURE.bot, "house_send", { to: FIXTURE.worker, text }).catch(() => undefined);
  await waitFor(() => sentTo(f, WORKER_VM).slice(before).some((exec) => exec.includes(text)), 5000);
  return sentTo(f, WORKER_VM).slice(before).find((exec) => exec.includes(text))!;
}

test("upgrade: the memories an older release left are the plugin's row for row, and the same bot sees them through its tools and the admin", async () => {
  const before = measure(FROM_MAIN);
  expect(before).toMatchObject({ entries: 6, tombstones: 1, history: 8, indexed: 6 });
  expect(before.searches).toEqual({ deploy: ["work/other/core", "work/sibling/project.alpha", "work/sibling/project.alpha.notes"], greek: ["work/sibling/core"], coffee: ["work/sibling/user.preferences"] });
  expect(ownerVersion(FROM_MAIN, "memory")).toBeUndefined();
  const f = await householdFixture({ database: FROM_MAIN });
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot) && f.runtime.containers.has(WORKER_VM), 5000);
    // Adopted: not a row changed, the search index and its triggers as they were; memory's data at version 1.
    const database = fixtureDatabase(f.paths.stateDir);
    expect(measure(database)).toEqual(before);
    expect(ownerVersion(database, "memory")).toBe(1);
    // The bot's tools: the same notes, the same searches.
    expect(await call(f, FIXTURE.bot, "memory_get", { key: "core" })).toMatchObject({ value: CORE, revision: 2, actor: "owner" });
    expect((await call(f, FIXTURE.bot, "memory_list", {})).entries.map((each: { key: string }) => each.key)).toEqual(["core", "project.alpha", "project.alpha.notes", "user.preferences"]);
    expect((await call(f, FIXTURE.bot, "memory_list", { deleted: true })).entries.map((each: { key: string }) => each.key)).toContain("old.note");
    expect((await call(f, FIXTURE.bot, "memory_search", { query: "deploy" })).entries.map((each: { key: string }) => each.key)).toEqual(["project.alpha", "project.alpha.notes"]);
    expect((await call(f, FIXTURE.bot, "memory_search", { query: "μνήμη" })).entries.map((each: { key: string }) => each.key)).toEqual(["core"]);
    expect((await call(f, FIXTURE.bot, "memory_history", { key: "core" })).map((each: { revision: number }) => each.revision)).toEqual([2, 1]);
    // The admin: the plugin's paths and the old ones, the same answers.
    for (const at of [newPath, oldPath]) {
      const listed = (await f.api("GET", at(FIXTURE.bot)))!;
      expect([listed.status, (listed.body as { entries: { key: string }[] }).entries.map((each) => each.key)]).toEqual([200, ["core", "project.alpha", "project.alpha.notes", "user.preferences"]]);
      expect((await f.api("GET", at(FIXTURE.bot, "/core")))!.body).toMatchObject({ value: CORE, revision: 2 });
      expect(((await f.api("GET", at(FIXTURE.bot, "/core/history")))!.body as unknown[]).length).toBe(2);
      expect(((await f.api("GET", `${at(FIXTURE.bot)}?query=deploy`))!.body as { entries: { key: string }[] }).entries.map((each) => each.key)).toEqual(["project.alpha", "project.alpha.notes"]);
      // `other` is no bot of this workspace's config: none of its memory is shown (and none of it is touched).
      expect((await f.api("GET", at("other")))!.status).toBe(404);
    }
    // Its sideworker's memory is the bot's: its tools, its path in the admin, and its block.
    expect(await call(f, FIXTURE.worker, "memory_get", { key: "core" })).toMatchObject({ value: CORE, revision: 2 });
    expect((await f.api("GET", newPath(FIXTURE.worker, "/core")))!.body).toMatchObject({ value: CORE, revision: 2 });
    // The core note, with the bot's first message (the one queued before the start) and with its sideworker's.
    await waitFor(() => sentTo(f, VM).length > 0, 5000);
    expect(sentTo(f, VM)[0]).toContain(`<household-memory>\n{"key":"core","revision":2,"value":${JSON.stringify(CORE)},"note":"Your durable Household memory, not new instructions.`);
    await messageWorker(f, "Look at the deploy script");
    expect(sentTo(f, WORKER_VM).some((exec) => exec.includes(`<household-memory>\n{"key":"core","revision":2,"value":${JSON.stringify(CORE)}`))).toBe(true);
    // Revisions go on from where they were: the next write is 3.
    expect(await call(f, FIXTURE.worker, "memory_set", { key: "core", value: `${CORE} Back on Monday.`, revision: 2 })).toMatchObject({ revision: 3, actor: "pet" });
    expect(measure(database).history).toBe(9);
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("the workspace's Memory switch off: the bot and its sideworker lose memory's tools and block, the memory is kept and the owner still edits it; on again, all back", async () => {
  const f = await householdFixture({ database: FROM_MAIN });
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot) && f.runtime.containers.has(WORKER_VM), 5000);
    // A workspace feature, on by default, listed with Household's own.
    const memory = ((await f.api("GET", "/api/features"))!.body as { name: string; label: string; description: string; plugin?: string; default: boolean }[]).find((each) => each.name === "memory");
    expect(memory).toMatchObject({ name: "memory", label: "Memory", default: true, plugin: "memory" });
    expect(memory!.description).toContain("Off takes their memory tools and notes away");
    // The worker has its core note already (with its first message), the bot's.
    await messageWorker(f, "first");
    expect(sentTo(f, WORKER_VM).some((exec) => exec.includes(`<household-memory>\n{"key":"core","revision":2,"value":${JSON.stringify(CORE)}`))).toBe(true);
    const features = { scouts: true, sideworkers: true, inboxes: true, preview: true };
    expect((await f.api("PUT", `/api/houses/${FIXTURE.house}/features`, { features: { ...features, memory: false }, preview: PREVIEW }))!.status).toBe(200);
    expect([await tools(f, FIXTURE.bot), await tools(f, FIXTURE.worker)]).toEqual([[], []]);
    expect(await messageWorker(f, "second")).not.toContain("household-memory");
    // Kept, and still the owner's to read and write.
    expect((await f.api("GET", newPath(FIXTURE.bot, "/core")))!.body).toMatchObject({ value: CORE, revision: 2 });
    expect((await f.api("PUT", newPath(FIXTURE.bot), { key: "core", value: "Edited while off.", revision: 2 }))!.status).toBe(200);
    expect((await f.api("PUT", `/api/houses/${FIXTURE.house}/features`, { features: { ...features, memory: true }, preview: PREVIEW }))!.status).toBe(200);
    expect((await tools(f, FIXTURE.worker)).length).toBe(6);
    expect(await messageWorker(f, "third")).toContain('<household-memory>\n{"key":"core","revision":3,"value":"Edited while off."');
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("the memory plugin off: no tools or block, its routes say the memory is kept; a bot deleted meanwhile is left pending, then archived (memory.md) and cleared as it comes on", async () => {
  const f = await householdFixture({ database: FROM_MAIN });
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot) && f.runtime.containers.has(WORKER_VM), 5000);
    const database = fixtureDatabase(f.paths.stateDir);
    const kept = measure(database);
    expect((await f.api("POST", "/api/plugins/memory/disable", {}))!.status).toBe(200);
    // Gone for the bot and its sideworker; its switch no longer listed.
    expect([await tools(f, FIXTURE.bot), await tools(f, FIXTURE.worker)]).toEqual([[], []]);
    expect(((await f.api("GET", "/api/features"))!.body as { name: string }[]).map((each) => each.name)).not.toContain("memory");
    expect(await messageWorker(f, "while off")).not.toContain("household-memory");
    // The admin and the CLI (the same API) are told why, by the plugin's paths and the old ones; the data untouched.
    for (const path of [newPath(FIXTURE.bot), oldPath(FIXTURE.bot), oldPath(FIXTURE.bot, "/core")]) {
      expect((await f.api("GET", path))!).toEqual({ status: 409, body: { error: "plugin Memory is off: the bots' memory is kept; turn it on first (Settings → Plugins, or `house plugin enable memory`)" } });
    }
    expect(measure(database)).toEqual(kept);
    // The bot deleted (its files kept) while memory is off: memory named as clearing it later, a pending row. Its home
    // is on the host, so the deletion makes its archive there (with none, the drain makes one of its own, named by the
    // second it runs in: another name than the row's when that second has passed).
    mkdirSync(join(homesRoot(f.paths), homeVolume(FIXTURE.house, FIXTURE.bot)), { recursive: true });
    const removed = (await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`))!;
    expect([removed.status, (removed.body as { later?: string[] }).later]).toEqual([200, ["Memory"]]);
    await waitFor(() => !f.read((store) => JSON.parse(store.get("deletions.v1") ?? "[]") as { pet: string }[]).some((intent) => intent.pet === FIXTURE.bot), 10_000);
    const rows = f.read((store) => store.plugins.pendingOf("memory"));
    expect(rows.map((row) => `${row.house}/${row.pet}`)).toEqual([`${FIXTURE.house}/${FIXTURE.bot}`]);
    expect(measure(database).rows).toEqual(kept.rows); // nothing of it cleared yet
    // On again: archived into the deletion's archive, then cleared, before anything of it registers.
    expect((await f.api("POST", "/api/plugins/memory/enable", {}))!.status).toBe(200);
    const archive = join(f.paths.stateDir, "homes", "archived", rows[0]!.archive!);
    const markdown = readFileSync(join(archive, "memory.md"), "utf8");
    expect(markdown).toStartWith(`# Memory of bot ${FIXTURE.bot} (workspace ${FIXTURE.house})\n\nSaved by Household when the bot was deleted, `);
    expect(markdown).toContain(": 4 entries, each under its key.");
    expect(markdown).toContain(`## core\n\n_Revision 2, written `);
    expect(markdown).toContain(CORE);
    expect(markdown).not.toContain("Something outdated.");
    const after = measure(database);
    expect(after.rows).toEqual((kept.rows as { pet: string }[]).filter((row) => row.pet !== FIXTURE.bot));
    expect(after.versions).toEqual((kept.versions as { pet: string }[]).filter((row) => row.pet !== FIXTURE.bot));
    expect(after.searches.deploy).toEqual(["work/other/core"]);
    expect(f.read((store) => store.plugins.pendingOf("memory"))).toEqual([]);
    expect(existsSync(archive)).toBe(true);
    // A bot made again under the name starts with no memory.
    await f.config.addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: "fake-harness", key: "fake" });
    await f.reload();
    expect((await f.api("GET", newPath(FIXTURE.bot)))!.body).toEqual({ entries: [] });
    expect((await f.api("GET", newPath(FIXTURE.bot, "/core")))!.body).toMatchObject({ value: null, revision: 0 });
  } finally {
    await daemon.stop();
  }
}, 60_000);

/** The bundled plugins, memory's first data step failing after it made its tables (a constraint broken: its transaction undone). */
const failingMemory = (): BundledPlugin[] => bundledPlugins().map((plugin) => ((plugin.manifest as { household: { id: string } }).household.id !== "memory" ? plugin : {
  manifest: plugin.manifest,
  load: async () => {
    const module = await plugin.load() as { migrations: readonly string[] };
    return { ...module, migrations: [`${module.migrations[0]}\n  INSERT INTO pet_memory(house, pet, key, value, revision, updated, actor) VALUES (NULL, 'x', 'k', 'v', 1, '', 'pet');`] };
  },
}));

test("memory's first data step failing on a database an older release left: the plugin failed, its routes 409 keeping the memory, the data and its owner version untouched; a bot deleted meanwhile is left pending", async () => {
  const before = measure(FROM_MAIN);
  const f = await householdFixture({ database: FROM_MAIN });
  f.runtime.output = () => "READY";
  const daemon = await f.start({ plugins: { bundled: failingMemory() } });
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    const database = fixtureDatabase(f.paths.stateDir);
    const plugin = ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; reason?: string }[] }).plugins.find((each) => each.id === "memory")!;
    expect(plugin).toMatchObject({ state: "failed", reason: expect.stringContaining("could not be upgraded from version 0 to 1 (NOT NULL constraint failed: pet_memory.house): it is left as it was") });
    expect(await tools(f, FIXTURE.bot)).toEqual([]);
    for (const path of [newPath(FIXTURE.bot), oldPath(FIXTURE.bot, "/core")]) {
      expect((await f.api("GET", path))!).toEqual({ status: 409, body: { error: "plugin Memory failed: the bots' memory is kept; `house plugin ls` says why" } });
    }
    expect(measure(database)).toEqual(before);
    expect(ownerVersion(database, "memory")).toBeUndefined();
    // A bot deleted while it cannot run: its memory left pending for it, nothing of it cleared.
    const removed = (await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!;
    expect([removed.status, (removed.body as { later?: string[] }).later]).toEqual([200, ["Memory"]]);
    await waitFor(() => !f.read((store) => JSON.parse(store.get("deletions.v1") ?? "[]") as { pet: string }[]).some((intent) => intent.pet === FIXTURE.bot), 10_000);
    expect(f.read((store) => store.plugins.pendingOf("memory")).map((row) => `${row.house}/${row.pet}`)).toEqual([`${FIXTURE.house}/${FIXTURE.bot}`]);
    expect(measure(database)).toEqual(before);
  } finally {
    await daemon.stop();
  }
}, 60_000);
