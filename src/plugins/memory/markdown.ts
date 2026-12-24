import type { MemoryEntry } from "./api-types.ts";

/**
 * A deleted bot's memory as one Markdown file, kept in the archive of its home (`memory.md`): each entry that is not
 * deleted under its key, `core` first, with its revision, when and by whom it was last written.
 */
export function memoryMarkdown(house: string, pet: string, entries: readonly MemoryEntry[], at: Date): string {
  const live = entries.filter((entry) => entry.value !== null).sort((a, b) => (a.key === "core" ? -1 : b.key === "core" ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const head = `# Memory of bot ${pet} (workspace ${house})\n\nSaved by Household when the bot was deleted, ${at.toISOString()}: ${live.length === 0 ? "it had no memory entries." : `${live.length} ${live.length === 1 ? "entry" : "entries"}, each under its key.`}\n`;
  return [head, ...live.map((entry) => `## ${entry.key}\n\n_Revision ${entry.revision}, written ${entry.updated} by ${entry.actor === "owner" ? "its owner" : "the bot"}._\n\n${entry.value}\n`)].join("\n");
}
