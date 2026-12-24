import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { askedKeepers, drainPending, purgeBotData, PURGE_GIVE_UP_MS, SupersededError, type BotDataDeps, type BotDataHook, type DrainDeps } from "../../src/app/bot-data";
import { Deletions } from "../../src/app/deletions";
import { petVolume } from "../../src/core/names";
import { HomeArchive } from "../../src/infra/home-archive";
import { SqliteStore } from "../../src/infra/sqlite-store";
import type { PendingRow } from "../../src/infra/plugin-store";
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
      deletions, now: Date.now, hooks: () => [keeper("memory", [], { file: "memory.md" })], pending: () => {},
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
      deletions, now: Date.now, hooks: () => [keeper("memory", [], { file: "memory.md" })], pending: () => {}, homes: archive,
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
      deletions, now: Date.now, hooks: () => [keeper("memory", [], { file: "memory.md" })], pending: () => {}, homes: archive,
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

test("a deletion keeping the files writes what each keeper archives, each file named by core: <id>.<ext> (memory.md) or <id>_<name>", async () => {
  const calls: string[] = [];
  // Two plugins naming their file the same: each its own in the archive.
  const { deletions, deps, store } = deletionOf(tempDir(), () => [keeper("memory", calls, { file: "memory.md" }), keeper("notes", calls), keeper("diary", calls, { file: "notes.json" })]);
  try {
    const id = deletions.requestFiles("work", "sibling", "keep", "first");
    const outcome = await purgeBotData(deps, id);
    const into = (outcome as { archive: string }).archive;
    expect(readFileSync(join(into, "memory.md"), "utf8")).toBe('{"of":"memory"}');
    expect(readFileSync(join(into, "notes.json"), "utf8")).toBe('{"of":"notes"}');
    expect(readFileSync(join(into, "diary_notes.json"), "utf8")).toBe('{"of":"diary"}');
    expect(calls).toEqual(["archive memory work/sibling", "archive notes work/sibling", "archive diary work/sibling", "purge memory work/sibling", "purge notes work/sibling", "purge diary work/sibling"]);
  } finally { store.close(); }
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

test("a plugin's purge that keeps failing holds the step for a day, however often it is tried, every keeper asked each time; then it is left pending", async () => {
  const calls: string[] = [];
  let now = 1_000_000;
  const { deletions, deps, pending, store } = deletionOf(tempDir(), () => [keeper("broken", calls, { fail: () => true }), keeper("memory", calls, { file: "memory.md" }), keeper("fine", calls)], { now: () => now });
  try {
    const id = deletions.requestFiles("work", "sibling", "delete", "first");
    // Every saved edit reloads: ten tries in ten seconds never give up.
    for (let attempt = 0; attempt < 10; attempt++, now += 1000) await expect(purgeBotData(deps, id)).rejects.toThrow("broken purge broke");
    now += PURGE_GIVE_UP_MS - 20_000;
    await expect(purgeBotData(deps, id)).rejects.toThrow("broken purge broke");
    expect(calls.filter((call) => call.startsWith("purge fine")).length).toBe(11); // the others asked each time
    expect(pending).toEqual([]);
    now += 10_000;
    expect((await purgeBotData(deps, id)).files).toBe("deleted");
    expect(pending).toEqual(["broken work/sibling -"]);
  } finally { store.close(); }
});

test("a deletion in flight across the update that made memory a plugin: core memory's keeper (`memory`) is the plugin's, archived and cleared by it, or left pending for it while it is off", async () => {
  expect(askedKeepers({ botData: { asked: ["memory", "plugin:notes", "plugin:memory"] } })).toEqual(["plugin:memory", "plugin:notes"]);
  for (const on of [true, false]) {
    const calls: string[] = [];
    const { deletions, deps, pending, store } = deletionOf(tempDir(), () => (on ? [keeper("memory", calls, { file: "memory.md" })] : []));
    try {
      const id = deletions.requestFiles("work", "sibling", "keep", "first");
      // As the release before recorded the keepers it asked, its core memory's among them.
      deletions.botDataAsked(id, ["memory"]);
      const outcome = await purgeBotData(deps, id);
      const into = (outcome as { archive: string }).archive;
      if (on) {
        expect(calls).toEqual(["archive memory work/sibling", "purge memory work/sibling"]);
        expect(readFileSync(join(into, "memory.md"), "utf8")).toBe('{"of":"memory"}');
        expect(pending).toEqual([]);
      } else {
        expect(pending).toEqual([`memory work/sibling ${deletions.all().find((each) => each.id === id)!.archive}`]);
      }
    } finally { store.close(); }
  }
});

test("a plugin off as the deletion starts is asked too: its pending row is written with the archive before any purge or forgetting", async () => {
  for (const files of ["keep", "delete"] as const) {
    const order: string[] = [];
    const { deletions, deps, store } = deletionOf(tempDir(), () => [], {
      offKeepers: () => ["notes"],
      pending: (plugin, intent) => order.push(`pending ${plugin} ${intent.archive ? "archive" : "-"}`),
      forget: async () => { order.push("forget"); },
    });
    try {
      const id = deletions.requestFiles("work", "sibling", files, "first");
      await purgeBotData(deps, id);
      expect(deletions.all().find((each) => each.id === id)!.botData!.asked).toEqual(["plugin:notes"]);
      // Written at step 3 (and again at the end, for one asked that is not on: one row, as the records keep one per incarnation).
      expect([files, order[0], order.indexOf("forget") > 0]).toEqual([files, `pending notes ${files === "keep" ? "archive" : "-"}`, true]);
    } finally { store.close(); }
  }
});

/** Pending rows kept in memory, as the records keep them. */
function rowsOf(rows: PendingRow[]): Pick<DrainDeps, "rows" | "remove" | "moved"> {
  return {
    rows: () => [...rows],
    remove: (id) => { rows.splice(rows.findIndex((row) => row.id === id), 1); },
    moved: (id, archive) => { rows.find((row) => row.id === id)!.archive = archive; },
  };
}

test("a plugin off as the deletion starts and on before its end archives the bot's data before any purge reaches it", async () => {
  const homes = tempDir();
  const calls: string[] = [];
  const rows: PendingRow[] = [];
  let on = false;
  const notes = keeper("notes", calls);
  const archive = new HomeArchive(homes);
  const { deletions, deps, store } = deletionOf(homes, () => (on ? [notes] : []), {
    offKeepers: () => (on ? [] : ["notes"]),
    pending: (plugin, intent) => { if (!rows.some((row) => row.incarnation === intent.incarnation)) rows.push({ id: rows.length + 1, plugin, house: intent.house, pet: intent.pet, incarnation: intent.incarnation!, ...(intent.archive ? { archive: intent.archive } : {}), createdAt: 1 }); },
    // Turned on between the archive and the end: as it comes on, it drains its rows first (archive, then purge).
    forget: async () => {
      await drainPending({ ...rowsOf(rows), homes: archive, inForce: () => true, log: () => {}, now: Date.now }, notes);
      on = true;
    },
  });
  try {
    const id = deletions.requestFiles("work", "sibling", "keep", "first");
    const outcome = await purgeBotData(deps, id);
    expect(calls).toEqual(["archive notes work/sibling", "purge notes work/sibling", "purge notes work/sibling"]);
    expect(readFileSync(join((outcome as { archive: string }).archive, "notes.json"), "utf8")).toBe('{"of":"notes"}');
    expect(rows).toEqual([]);
  } finally { store.close(); }
});

test("a plugin on as the deletion archives and off by its end: its row names the archive, and as it comes back it archives, then clears", async () => {
  const homes = tempDir();
  const calls: string[] = [];
  const rows: PendingRow[] = [];
  const notes = keeper("notes", calls);
  let hooks: BotDataHook[] = [notes];
  const { deletions, deps, store } = deletionOf(homes, () => hooks, {
    pending: (plugin, intent) => { rows.push({ id: rows.length + 1, plugin, house: intent.house, pet: intent.pet, ...(intent.archive ? { archive: intent.archive } : {}), createdAt: 1 }); },
    forget: async () => { hooks = []; }, // turned off between the archive and the end
  });
  try {
    const id = deletions.requestFiles("work", "sibling", "keep", "first");
    const outcome = await purgeBotData(deps, id);
    expect(calls).toEqual(["archive notes work/sibling"]);
    expect(rows.map((row) => row.archive)).toEqual([deletions.all().find((each) => each.id === id)!.archive]);
    // Back on: its rows drain first (the host does this before anything of it registers), into that archive.
    await drainPending({ ...rowsOf(rows), homes: new HomeArchive(homes), inForce: () => false, log: () => {}, now: Date.now }, notes);
    expect(calls).toEqual(["archive notes work/sibling", "archive notes work/sibling", "purge notes work/sibling"]);
    expect(readFileSync(join((outcome as { archive: string }).archive, "notes.json"), "utf8")).toBe('{"of":"notes"}');
    expect(rows).toEqual([]);
  } finally { store.close(); }
});

describe("draining a plugin's pending rows", () => {
  const drainDeps = (homes: string, rows: PendingRow[], extra: Partial<DrainDeps> = {}) => {
    const lines: string[] = [];
    return { lines, deps: { ...rowsOf(rows), homes: new HomeArchive(homes), inForce: () => false, log: (line: string) => lines.push(line), now: () => Date.UTC(2026, 11, 24, 12), ...extra } satisfies DrainDeps };
  };

  test("oldest first, each archived into its archive then purged, then gone; one the owner chose purged alone", async () => {
    const homes = tempDir();
    const archive = new HomeArchive(homes);
    await archive.writeArchived("work/one-20261201T000000Z", "memory.md", "kept");
    await archive.writeArchived("work/two-20261202T000000Z", "memory.md", "kept");
    const calls: string[] = [];
    const rows: PendingRow[] = [
      { id: 1, plugin: "notes", house: "work", pet: "one", archive: "work/one-20261201T000000Z", createdAt: 1 },
      { id: 2, plugin: "notes", house: "work", pet: "two", archive: "work/two-20261202T000000Z", createdAt: 2, withoutArchive: { by: "cli", at: 3 } },
      { id: 3, plugin: "notes", house: "work", pet: "three", createdAt: 3 },
    ];
    const { deps, lines } = drainDeps(homes, rows);
    expect(await drainPending(deps, keeper("notes", calls))).toBe(3);
    expect(calls).toEqual(["archive notes work/one", "purge notes work/one", "purge notes work/two", "purge notes work/three"]);
    expect(readFileSync(join(archive.where("work/one-20261201T000000Z"), "notes.json"), "utf8")).toBe('{"of":"notes"}');
    expect(existsSync(join(archive.where("work/two-20261202T000000Z"), "notes.json"))).toBe(false);
    expect(rows).toEqual([]);
    expect(lines).toEqual([
      `bot work/one: its data in plugin notes archived in ${archive.where("work/one-20261201T000000Z")} and cleared`,
      "bot work/two: its data in plugin notes deleted without its archive, as you chose",
      "bot work/three: its data in plugin notes cleared",
    ]);
  });

  test("an archive moved or deleted since: a new archive of the name takes the export, recorded on the row and said where", async () => {
    const homes = tempDir();
    const calls: string[] = [];
    const rows: PendingRow[] = [{ id: 7, plugin: "notes", house: "work", pet: "one", archive: "work/one-20261201T000000Z", createdAt: 1 }];
    const { deps, lines } = drainDeps(homes, rows, { remove: () => {} });
    await drainPending(deps, keeper("notes", calls));
    const archive = new HomeArchive(homes);
    expect(rows[0]!.archive).toBe("work/one-20261224T120000Z");
    expect(readFileSync(join(archive.where("work/one-20261224T120000Z"), "notes.json"), "utf8")).toBe('{"of":"notes"}');
    expect(existsSync(archive.where("work/one-20261201T000000Z"))).toBe(false);
    expect(lines[0]).toBe(`bot work/one: its archive ${archive.where("work/one-20261201T000000Z")} was moved or deleted: plugin notes's data of it goes into ${archive.where("work/one-20261224T120000Z")}`);
    // While its deletion is still under way, its archive is the one named, made now if need be.
    const more: PendingRow[] = [{ id: 8, plugin: "notes", house: "work", pet: "two", archive: "work/two-20261201T000000Z", createdAt: 1 }];
    await drainPending(drainDeps(homes, more, { inForce: () => true }).deps, keeper("notes", calls));
    expect(readFileSync(join(archive.where("work/two-20261201T000000Z"), "notes.json"), "utf8")).toBe('{"of":"notes"}');
  });

  test("the first failure stops it, that row and the rest kept; a plugin with rows and no way to clear them fails", async () => {
    const homes = tempDir();
    const rows: PendingRow[] = [{ id: 1, plugin: "notes", house: "work", pet: "one", createdAt: 1 }, { id: 2, plugin: "notes", house: "work", pet: "two", createdAt: 2 }];
    const calls: string[] = [];
    await expect(drainPending(drainDeps(homes, rows).deps, keeper("notes", calls, { fail: () => true }))).rejects.toThrow("notes purge broke");
    expect([calls, rows.map((row) => row.id)]).toEqual([["purge notes work/one"], [1, 2]]);
    await expect(drainPending(drainDeps(homes, rows).deps, undefined)).rejects.toThrow("it keeps data of the deleted bot work/one, and gives no way to clear it (botData)");
  });
});
