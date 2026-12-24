import type { PluginLib } from "../../plugin-api/index.ts";

/*
 * What a call to memory may carry, checked where it comes in (a bot's tool, the owner's API): keys, notes, pages. Made
 * with the zod Household hands every plugin (`lib.z`); a refusal is an error whose words whoever called reads as they
 * are (`lib.userError`), with its HTTP status: 400, 404 for what is not there, 409 for a note changed meanwhile.
 */

/** The longest note, and the longest `core` (what every session of the bot is given). */
export const NOTE_MAX = 32000;
export const CORE_MAX = 8000;

/** A refusal of a memory call: its words for whoever called, and its HTTP status. */
export type Refuse = (message: string, status?: number) => Error;

/** The shapes memory's calls take, made with `z`. */
export function memoryInputs(z: PluginLib["z"]) {
  const key = z.string().min(1).max(200).regex(/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/, "Use lowercase segments separated by dots");
  return {
    key,
    write: z.strictObject({ key, value: z.string().max(NOTE_MAX), revision: z.number().int().nonnegative() }),
    delete: z.strictObject({ key, revision: z.number().int().positive() }),
    query: z.strictObject({
      prefix: key.optional(), query: z.string().trim().max(200).optional(),
      after: key.optional(), limit: z.number().int().min(1).max(100).default(50),
      deleted: z.boolean().default(false),
    }),
  };
}
export type MemoryInputs = ReturnType<typeof memoryInputs>;

/** `input` as `schema` takes it, or a refusal (400) saying what is wrong. */
export function parsed<T>(refuse: Refuse, schema: { safeParse(input: unknown): { success: true; data: T } | { success: false; error: { issues: { message: string }[] } } }, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw refuse(result.error.issues.map((issue) => issue.message).join("; "), 400);
  return result.data;
}
