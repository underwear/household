import { z } from "zod";

/*
 * How the host reads the Codex packets the bridge forwards. They come from the bot's VM, so every field is read
 * leniently, as it always was: a field that is missing or of another type reads as empty ("" for text, {} for an
 * object, [] for a list), and a packet that doesn't match is handled as one without that field. A field the adapter
 * only tests for truth, or passes on intact, stays `unknown`.
 */
export const text = z.string().catch("");
/** A field tested for truth or passed on intact, missing or not. */
export const raw = z.unknown().optional();
export const list = <T extends z.ZodType>(item: T) => z.array(item).catch([]);
export function fields<T extends z.ZodRawShape>(shape: T) {
  const schema = z.object(shape);
  return schema.catch(() => schema.parse({}));
}
/** A JSON-RPC request or notification. */
export const packet = <T extends z.ZodType>(params: T) => fields({ id: raw, method: text, params });
