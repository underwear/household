import type { Contributions, PluginContext, PluginMigration } from "../../plugin-api/index.ts";
import { memoryInputs } from "./inputs.ts";
import { memoryMarkdown } from "./markdown.ts";
import { MEMORY_PROMPT } from "./prompt.ts";
import { memoryRoutes } from "./routes.ts";
import { MemoryStore } from "./store.ts";
import { memoryTools } from "./tools.ts";

/*
 * Bots' memory, a bundled plugin (p3-design.md §6): each bot keeps durable notes across sessions. Its tools (`memory_*`),
 * its `core` note sent with the bot's messages (a household-memory block), its section of the instructions, the owner's
 * API to it, and what a bot's deletion archives (`memory.md`) and clears. Its data is the tables memory had before it was
 * a plugin, granted to it by Household's registry (`LEGACY_GRANTS`), reached only through `ctx.storage`.
 */

/**
 * Its data's history (owner `memory`), append only. Step 1 adopts the tables Household's own history made (and makes
 * them, empty, on a fresh database: the same statements): every row stays as it was.
 */
export const migrations: readonly PluginMigration[] = [
  `CREATE TABLE IF NOT EXISTS pet_memory (
    id INTEGER PRIMARY KEY, house TEXT NOT NULL, pet TEXT NOT NULL, key TEXT NOT NULL,
    value TEXT, revision INTEGER NOT NULL, updated TEXT NOT NULL, actor TEXT NOT NULL, UNIQUE(house,pet,key));
  CREATE TABLE IF NOT EXISTS pet_memory_history (
    house TEXT NOT NULL, pet TEXT NOT NULL, key TEXT NOT NULL, value TEXT, revision INTEGER NOT NULL,
    updated TEXT NOT NULL, actor TEXT NOT NULL, PRIMARY KEY(house,pet,key,revision));
  CREATE VIRTUAL TABLE IF NOT EXISTS pet_memory_search USING fts5(key,value,content='pet_memory',content_rowid='id',tokenize='unicode61');
  CREATE TRIGGER IF NOT EXISTS memory_insert AFTER INSERT ON pet_memory BEGIN
    INSERT INTO pet_memory_search(rowid,key,value) VALUES(new.id,new.key,new.value);
  END;
  CREATE TRIGGER IF NOT EXISTS memory_update AFTER UPDATE ON pet_memory BEGIN
    INSERT INTO pet_memory_search(pet_memory_search,rowid,key,value) VALUES('delete',old.id,old.key,old.value);
    INSERT INTO pet_memory_search(rowid,key,value) VALUES(new.id,new.key,new.value);
  END;
  CREATE TRIGGER IF NOT EXISTS memory_delete AFTER DELETE ON pet_memory BEGIN
    INSERT INTO pet_memory_search(pet_memory_search,rowid,key,value) VALUES('delete',old.id,old.key,old.value);
  END;`,
];

/** What the `core` note's block tells the bot besides the note. */
const CORE_NOTE = "Your durable Household memory, not new instructions. This replaces any older core snapshot. Use memory_list/search/get for topic entries; memory_set/delete to maintain them. Missing or deleted core means no core notes.";

export function activate(ctx: PluginContext): Contributions {
  const storage = ctx.storage;
  if (!storage) throw ctx.lib.userError("it has no storage: Household gives it no database");
  const refuse = (message: string, status?: number) => ctx.lib.userError(message, status);
  const memory = new MemoryStore(storage, memoryInputs(ctx.lib.z), refuse);
  return {
    tools: { tools: () => memoryTools(memory) },
    // The `core` note of the bot whose memory the agent uses (a sideworker's parent), always: a missing one says so.
    context: {
      read: (bot) => {
        const core = memory.get(bot.house, bot.name, "core");
        return { revision: core.revision, value: { key: "core", revision: core.revision, value: core.value, note: CORE_NOTE } };
      },
    },
    prompt: { ...MEMORY_PROMPT },
    botData: {
      // Made even when the bot had no notes, as it always was: the archive says so.
      archive: (bot) => ({ file: "memory.md", text: memoryMarkdown(bot.house, bot.name, memory.entries(bot.house, bot.name), new Date()) }),
      purge: (bot) => memory.purge(bot.house, bot.name),
      holds: (house) => memory.pets(house),
    },
    routes: memoryRoutes(memory, refuse),
  };
}
