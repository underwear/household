import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryBotData, purgeBotData, PURGE_TRIES, SupersededError, type BotDataDeps, type BotDataHook } from "../../src/app/bot-data";
import { Deletions } from "../../src/app/deletions";
import { petVolume } from "../../src/core/names";
import { HomeArchive } from "../../src/infra/home-archive";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";

test("each step of a bot's files deletion checks its name first: put in another's hands meanwhile, nothing more is moved or forgotten", async () => {
  const homes = tempDir();
  mkdirSync(join(homes, petVolume("work", "sibling")), { recursive: true });
  writeFileSync(join(homes, petVolume("work", "sibling"), "notes.md"), "the new bot's");
  const store = new SqliteStore(":memory:");
  try {
    const deletions = new Deletions(store);
    const id = deletions.requestFiles("work", "sibling", "keep", "first");
    const archive = new HomeArchive(homes);
    let replaced = false;
    const forgotten: string[] = [];
    const deps: BotDataDeps = {
      deletions, now: Date.now, hooks: () => [memoryBotData(undefined, Date.now)], pending: () => {},
      // The name is another's once its memory was exported (a replacement made between two steps).
      homes: { ...Object.fromEntries((["freeArchive", "keep", "setAside", "where", "exists", "home"] as const).map((key) => [key, archive[key].bind(archive)])), writeArchived: async (into: string, file: string, text: string) => { await archive.writeArchived(into, file, text); replaced = true; } } as BotDataDeps["homes"],
      workers: () => [], ownsHome: () => true, unowned: () => false, attributed: () => true, release: () => {}, locked: (_house, _pet, work) => work(),
      superseded: () => replaced,
      forget: async (house, pet) => { forgotten.push(`${house}/${pet}`); },
    };
    await expect(purgeBotData(deps, id)).rejects.toBeInstanceOf(SupersededError);
    expect([existsSync(join(homes, petVolume("work", "sibling"), "notes.md")), forgotten]).toEqual([true, []]);
  } finally { store.close(); }
});

test("a deletion that finds a home with no owner while the old homes are not attributed says it waits for that, not to move the folder", async () => {
  const homes = tempDir();
  mkdirSync(join(homes, petVolume("work", "sibling")), { recursive: true });
  const store = new SqliteStore(":memory:");
  try {
    const deletions = new Deletions(store);
    const id = deletions.requestFiles("work", "sibling", "delete");
    const archive = new HomeArchive(homes);
    let attributed = false;
    const deps: BotDataDeps = {
      deletions, now: Date.now, hooks: () => [memoryBotData(undefined, Date.now)], pending: () => {}, homes: archive,
      workers: () => [], ownsHome: () => false, unowned: () => true, attributed: () => attributed, release: () => {}, locked: (_house, _pet, work) => work(),
      superseded: () => false, forget: async () => {},
    };
    await expect(purgeBotData(deps, id)).rejects.toThrow("the deletion waits until Household has attributed the old home folders (it retries at each reload)");
    attributed = true;
    await expect(purgeBotData(deps, id)).rejects.toThrow("move that folder away");
    expect(existsSync(join(homes, petVolume("work", "sibling")))).toBe(true);
  } finally { store.close(); }
});

test("a deletion whose home (or a sideworker's in it) a backup is copying lapses before its lock, moving nothing; it goes on once the copy is done", async () => {
  const homes = tempDir();
  mkdirSync(join(homes, petVolume("work", "sibling")), { recursive: true });
  const store = new SqliteStore(":memory:");
  try {
    const deletions = new Deletions(store);
    const id = deletions.requestFiles("work", "sibling", "delete");
    const archive = new HomeArchive(homes);
    let held = "sw-one";
    let locked = 0;
    const deps: BotDataDeps = {
      deletions, now: Date.now, hooks: () => [memoryBotData(undefined, Date.now)], pending: () => {}, homes: archive,
      workers: () => ["sw-one"], ownsHome: () => true, unowned: () => false, attributed: () => true, release: () => {}, locked: (_house, _pet, work) => { locked++; return work(); },
      superseded: () => false, forget: async () => {}, backupHeld: (_house, name) => name === held,
    };
    await expect(purgeBotData(deps, id)).rejects.toThrow("work/sibling: its home is being backed up: the deletion goes on at the next reload");
    expect([locked, existsSync(join(homes, petVolume("work", "sibling")))]).toEqual([0, true]);
    held = "";
    await purgeBotData(deps, id);
    expect(existsSync(join(homes, petVolume("work", "sibling")))).toBe(false);
  } finally { store.close(); }
});

/** A plugin's keeper of bots' data, its calls recorded. */
function keeper(plugin: string, calls: string[], options: { file?: string; fail?: () => boolean } = {}) {
  return {
    id: `plugin:${plugin}`, label: `plugin ${plugin}`, plugin,
    archive: (house: string, pet: string) => { calls.push(`archive ${plugin} ${house}/${pet}`); return { file: options.file ?? `${plugin}.json`, text: `{"of":"${plugin}"}` }; },
    purge: (house: string, pet: string) => { calls.push(`purge ${plugin} ${house}/${pet}`); if (options.fail?.()) throw new Error(`${plugin} purge broke`); },
    holds: () => [],
  };
}

function deletionOf(homes: string, hooks: () => BotDataHook[], extra: Partial<BotDataDeps> = {}) {
  mkdirSync(join(homes, petVolume("work", "sibling")), { recursive: true });
  const store = new SqliteStore(":memory:");
  const deletions = new Deletions(store);
  const pending: string[] = [];
  const deps: BotDataDeps = {
    deletions, now: Date.now, hooks, homes: new HomeArchive(homes), pending: (plugin, intent) => pending.push(`${plugin} ${intent.house}/${intent.pet} ${intent.archive ?? "-"}`),
    workers: () => [], ownsHome: () => true, unowned: () => false, attributed: () => true, release: () => {}, locked: (_house, _pet, work) => work(),
    superseded: () => false, forget: async () => {}, ...extra,
  };
  return { store, deletions, deps, pending };
}

test("a deletion keeping the files writes what each keeper archives, each file named by core: memory.md, then <id>.<ext> or <id>_<name>", async () => {
  const calls: string[] = [];
  const memory = new SqliteStore(":memory:");
  memory.memory.write("work", "sibling", { key: "core", value: "The notes.", revision: 0 }, "pet");
  // Two plugins naming their file the same: each its own in the archive.
  const { deletions, deps, store } = deletionOf(tempDir(), () => [memoryBotData(memory.memory, Date.now), keeper("notes", calls), keeper("diary", calls, { file: "notes.json" })]);
  try {
    const id = deletions.requestFiles("work", "sibling", "keep", "first");
    const outcome = await purgeBotData(deps, id);
    const into = (outcome as { archive: string }).archive;
    expect(readFileSync(join(into, "memory.md"), "utf8")).toContain("The notes.");
    expect(readFileSync(join(into, "notes.json"), "utf8")).toBe('{"of":"notes"}');
    expect(readFileSync(join(into, "diary_notes.json"), "utf8")).toBe('{"of":"diary"}');
    expect(calls).toEqual(["archive notes work/sibling", "archive diary work/sibling", "purge notes work/sibling", "purge diary work/sibling"]);
  } finally { store.close(); memory.close(); }
});

test("what a keeper archives that is no plain file stops the step, said with its label, nothing moved", async () => {
  for (const file of ["../escape.md", "home", "a_b.md", "x".repeat(41) + ".md"]) {
    const homes = tempDir();
    const { deletions, deps, store } = deletionOf(homes, () => [keeper("notes", [], { file })]);
    try {
      const id = deletions.requestFiles("work", "sibling", "keep", "first");
      await expect(purgeBotData(deps, id)).rejects.toThrow("plugin notes: what it archives of work/sibling is not one file");
      expect(existsSync(join(homes, petVolume("work", "sibling")))).toBe(true);
    } finally { store.close(); }
  }
});

test("a keeper asked at the start but gone by the end (its plugin turned off) is left pending for its plugin; one come on since is cleared too", async () => {
  const calls: string[] = [];
  let hooks: BotDataHook[] = [keeper("notes", calls)];
  const { deletions, deps, pending, store } = deletionOf(tempDir(), () => hooks, { forget: async () => { hooks = [keeper("diary", calls)]; } });
  try {
    const id = deletions.requestFiles("work", "sibling", "keep", "first");
    await purgeBotData(deps, id);
    expect(calls).toEqual(["archive notes work/sibling", "purge diary work/sibling"]);
    const archive = deletions.all().find((each) => each.id === id)!.archive!;
    expect(archive).toStartWith("work/sibling-");
    expect(pending).toEqual([`notes work/sibling ${archive}`]); // where its export belongs when it is drained
  } finally { store.close(); }
});

test("a plugin's purge that keeps failing holds the step for its tries, every keeper asked each time; then it is left pending and the deletion goes on", async () => {
  const calls: string[] = [];
  const memory = new SqliteStore(":memory:");
  const { deletions, deps, pending, store } = deletionOf(tempDir(), () => [keeper("broken", calls, { fail: () => true }), memoryBotData(memory.memory, Date.now), keeper("fine", calls)]);
  try {
    const id = deletions.requestFiles("work", "sibling", "delete", "first");
    for (let attempt = 1; attempt < PURGE_TRIES; attempt++) await expect(purgeBotData(deps, id)).rejects.toThrow("broken purge broke");
    expect(calls.filter((call) => call.startsWith("purge fine")).length).toBe(PURGE_TRIES - 1); // the others asked each time
    expect(pending).toEqual([]);
    expect((await purgeBotData(deps, id)).files).toBe("deleted");
    expect(pending).toEqual(["broken work/sibling -"]);
  } finally { store.close(); memory.close(); }
});

test("core memory's purge that fails holds the deletion as long as it fails: never left pending", async () => {
  let broken = true;
  const memory = { entries: () => [], pets: () => [], purge: () => { if (broken) throw new Error("database is locked"); } };
  const { deletions, deps, pending, store } = deletionOf(tempDir(), () => [memoryBotData(memory, Date.now)]);
  try {
    const id = deletions.requestFiles("work", "sibling", "delete", "first");
    for (let attempt = 0; attempt < PURGE_TRIES + 2; attempt++) await expect(purgeBotData(deps, id)).rejects.toThrow("database is locked");
    expect(pending).toEqual([]);
    broken = false;
    expect((await purgeBotData(deps, id)).files).toBe("deleted");
  } finally { store.close(); }
});
