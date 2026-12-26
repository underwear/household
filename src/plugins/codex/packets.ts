import type { PluginLib, z as Z } from "../../plugin-api/index.ts";

/*
 * How the host reads the Codex packets the bridge forwards. They come from the bot's VM, so every field is read
 * leniently, as it always was: a field that is missing or of another type reads as empty ("" for text, {} for an
 * object, [] for a list), and a packet that doesn't match is handled as one without that field. A field the adapter
 * only tests for truth, or passes on intact, stays `unknown`. Made with the zod Household hands the plugin (`lib.z`).
 */
export function codexPackets(z: PluginLib["z"]) {
  const text = z.string().catch("");
  /** A field tested for truth or passed on intact, missing or not. */
  const raw = z.unknown().optional();
  const list = <T extends Z.ZodType>(item: T) => z.array(item).catch([]);
  function fields<T extends Z.ZodRawShape>(shape: T) {
    const schema = z.object(shape);
    return schema.catch(() => schema.parse({}));
  }
  /** A JSON-RPC request or notification. */
  const packet = <T extends Z.ZodType>(params: T) => fields({ id: raw, method: text, params });
  return { text, raw, list, fields, packet };
}
