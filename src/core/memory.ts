import { z } from "zod";
import { HouseholdError } from "./errors";

/** A refused memory call: its message is for whoever called (a bot, the web), `status` the HTTP one. */
export class MemoryError extends HouseholdError {
  constructor(message: string, public readonly status = 400) { super(message); }
}
export const memoryKey = z.string().min(1).max(200).regex(/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/, "Use lowercase segments separated by dots");
export const memoryWrite = z.strictObject({ key: memoryKey, value: z.string().max(32000), revision: z.number().int().nonnegative() });
export const memoryDelete = z.strictObject({ key: memoryKey, revision: z.number().int().positive() });
export const memoryQuery = z.strictObject({
  prefix: memoryKey.optional(), query: z.string().trim().max(200).optional(),
  after: memoryKey.optional(), limit: z.number().int().min(1).max(100).default(50),
  deleted: z.boolean().default(false),
});
export interface MemoryEntry { key: string; value: string | null; revision: number; updated: string; actor: string }
export type MemorySummary = Omit<MemoryEntry, "value"> & { deleted: boolean; excerpt: string };
export interface MemoryPage { entries: MemorySummary[]; next?: string }
export function parseMemory<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new MemoryError(result.error.issues.map(i => i.message).join("; "));
  return result.data;
}

/**
 * A deleted bot's memory as one Markdown file, kept in the archive of its home (`memory.md`): each entry that is not
 * deleted under its key, `core` first, with its revision, when and by whom it was last written.
 */
export function memoryMarkdown(house: string, pet: string, entries: readonly MemoryEntry[], at: Date): string {
  const live = entries.filter((entry) => entry.value !== null).sort((a, b) => (a.key === "core" ? -1 : b.key === "core" ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const head = `# Memory of bot ${pet} (workspace ${house})\n\nSaved by Household when the bot was deleted, ${at.toISOString()}: ${live.length === 0 ? "it had no memory entries." : `${live.length} ${live.length === 1 ? "entry" : "entries"}, each under its key.`}\n`;
  return [head, ...live.map((entry) => `## ${entry.key}\n\n_Revision ${entry.revision}, written ${entry.updated} by ${entry.actor === "owner" ? "its owner" : "the bot"}._\n\n${entry.value}\n`)].join("\n");
}
