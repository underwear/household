import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { purgeBotData, SupersededError, type BotDataDeps } from "../../src/app/bot-data";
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
      deletions, now: Date.now, memory: () => [],
      // The name is another's once its memory was exported (a replacement made between two steps).
      homes: { ...Object.fromEntries((["freeArchive", "keep", "setAside", "where", "exists", "home"] as const).map((key) => [key, archive[key].bind(archive)])), writeMemory: async (into: string, text: string) => { await archive.writeMemory(into, text); replaced = true; } } as BotDataDeps["homes"],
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
      deletions, now: Date.now, memory: () => [], homes: archive,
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
      deletions, now: Date.now, memory: () => [], homes: archive,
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
