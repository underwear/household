/*
 * Memory's answers as the owner's API gives them (its routes), for the views that show them: the web admin's Memory tab
 * and `house bot memory`. Types only: a view imports them with `import type` (the one way core and the web may name a
 * plugin's file, AGENTS.md, Layers).
 */

/** One note of a bot's memory, by its key: its Markdown (null once deleted: the key keeps its revision), who wrote it last and when. */
export interface MemoryEntry {
  key: string;
  value: string | null;
  revision: number;
  /** When it was last written (ISO 8601). */
  updated: string;
  /** Who wrote it last: `pet` (the bot) or `owner`. */
  actor: string;
}

/** A note as a list shows it: without its text, with whether it is deleted and the start of its text. */
export type MemorySummary = Omit<MemoryEntry, "value"> & { deleted: boolean; excerpt: string };

/** A page of notes, by key: `next` is the key to go on after, when there are more. */
export interface MemoryPage {
  entries: MemorySummary[];
  next?: string;
}
