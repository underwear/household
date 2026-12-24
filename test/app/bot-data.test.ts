import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryBotData, purgeBotData, purgeBotDataOf, SupersededError, type BotDataDeps } from "../../src/app/bot-data";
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
      deletions, now: Date.now, hooks: () => [memoryBotData(undefined, Date.now)],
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
      deletions, now: Date.now, hooks: () => [memoryBotData(undefined, Date.now)], homes: archive,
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
      deletions, now: Date.now, hooks: () => [memoryBotData(undefined, Date.now)], homes: archive,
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

test("a deletion keeping the files writes what each keeper of bots' data archives: memory.md first, then a plugin's own file; one that is no file of its own stops the step", async () => {
  const homes = tempDir();
  mkdirSync(join(homes, petVolume("work", "sibling")), { recursive: true });
  const store = new SqliteStore(":memory:");
  try {
    store.memory.write("work", "sibling", { key: "core", value: "The notes.", revision: 0 }, "pet");
    const deletions = new Deletions(store);
    const archive = new HomeArchive(homes);
    let given: { file: string; text: string } | undefined = { file: "notes.json", text: '{"notes":1}' };
    const asked: string[] = [];
    const notes = { id: "plugin:notes", archive: (house: string, pet: string) => { asked.push(`${house}/${pet}`); return given; }, purge: () => {}, holds: () => [] };
    const deps = (deletions: Deletions): BotDataDeps => ({
      deletions, now: Date.now, hooks: () => [memoryBotData(store.memory, Date.now), notes], homes: archive,
      workers: () => [], ownsHome: () => true, unowned: () => false, attributed: () => true, release: () => {}, locked: (_house, _pet, work) => work(),
      superseded: () => false, forget: async () => {},
    });
    for (const bad of [{ file: "../escape.md", text: "x" }, { file: "memory.md", text: "x" }, { file: "home", text: "x" }, { file: "notes.json", text: 7 as unknown as string }]) {
      given = bad;
      const apart = new Deletions(new SqliteStore(":memory:"));
      const id = apart.requestFiles("work", "sibling", "keep", "first");
      await expect(purgeBotData(deps(apart), id)).rejects.toThrow("plugin:notes: what it archives of work/sibling is not one file of its own");
      expect(existsSync(join(homes, petVolume("work", "sibling")))).toBe(true); // nothing moved
    }
    given = { file: "notes.json", text: '{"notes":1}' };
    const id = deletions.requestFiles("work", "sibling", "keep", "first");
    const outcome = await purgeBotData(deps(deletions), id);
    expect(outcome.files).toBe("archived");
    const into = (outcome as { archive: string }).archive;
    expect(readFileSync(join(into, "memory.md"), "utf8")).toContain("The notes.");
    expect(readFileSync(join(into, "notes.json"), "utf8")).toBe('{"notes":1}');
    expect(asked.at(-1)).toBe("work/sibling");
  } finally { store.close(); }
});

test("clearing a bot's data asks every keeper even when one fails, then throws the first failure (the deletion is tried again)", async () => {
  const purged: string[] = [];
  const hook = (id: string, fail?: string) => ({ id, purge: async (house: string, pet: string) => { purged.push(`${id} ${house}/${pet}`); if (fail) throw new Error(fail); }, holds: () => [] });
  await expect(purgeBotDataOf([hook("memory"), hook("plugin:broken", "purge broke"), hook("plugin:other", "later"), hook("plugin:last")], "work", "sibling")).rejects.toThrow("purge broke");
  expect(purged).toEqual(["memory work/sibling", "plugin:broken work/sibling", "plugin:other work/sibling", "plugin:last work/sibling"]);
});
