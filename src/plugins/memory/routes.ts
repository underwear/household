import type { PluginRoute } from "../../plugin-api/index.ts";
import type { Refuse } from "./inputs.ts";
import type { MemoryStore } from "./store.ts";

/** Where a bot's memory is in the owner's API: under the bot's own path, Household resolving the workspace and the bot. */
const AT = "/api/houses/:house/pets/:pet/plugins/memory/entries";

/**
 * The owner's API to a bot's memory: list and search it, read a note and its versions, write and delete notes (as the
 * owner). Household calls a route only for a bot of the workspace (`:pet` is the bot whose memory it is: a sideworker's
 * path names its parent's, `helpers: "parent"`: they share it), and only for the owner signed in.
 */
export function memoryRoutes(memory: MemoryStore, refuse: Refuse): PluginRoute[] {
  const json = (value: unknown) => Response.json(value, { headers: { "cache-control": "no-store" } });
  const body = async (request: Request): Promise<unknown> => {
    try { return await request.json(); } catch { throw refuse("the request's body is not JSON", 400); }
  };
  return [
    {
      method: "GET", helpers: "parent", path: AT, handle: async (request, { house, pet }) => {
        const q = new URL(request.url).searchParams;
        return json(memory.list(house!, pet!, { ...(q.has("prefix") ? { prefix: q.get("prefix") } : {}), ...(q.has("query") ? { query: q.get("query") } : {}), ...(q.has("after") ? { after: q.get("after") } : {}), deleted: q.get("deleted") === "true" }));
      },
    },
    { method: "GET", helpers: "parent", path: `${AT}/:key`, handle: async (_request, { house, pet, key }) => json(memory.get(house!, pet!, key!)) },
    {
      method: "GET", helpers: "parent", path: `${AT}/:key/history`, handle: async (request, { house, pet, key }) => {
        const before = new URL(request.url).searchParams.get("before");
        return json(memory.history(house!, pet!, key!, before === null ? undefined : Number(before)));
      },
    },
    { method: "PUT", helpers: "parent", path: AT, handle: async (request, { house, pet }) => json(memory.write(house!, pet!, await body(request), "owner")) },
    { method: "DELETE", helpers: "parent", path: AT, handle: async (request, { house, pet }) => json(memory.delete(house!, pet!, await body(request), "owner")) },
  ];
}
