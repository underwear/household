import type { PluginRoute, RouteBot } from "../../plugin-api/index.ts";
import type { Refuse } from "./inputs.ts";
import type { CronStore } from "./store.ts";

/** Where a bot's tasks are in the owner's API: under the bot's own path, Household resolving the workspace and the bot. */
const AT = "/api/houses/:house/pets/:pet/plugins/cron/tasks";

/** What the routes need besides the store: a task's turn target for the bot Household resolved, and the time. */
export interface RouteDeps {
  /** The turn target Household issues for the route's bot (`ctx.turns.target(bot).id`). */
  target(bot: RouteBot): string;
  /** Whether the bot's workspace has the plugin's switch off (`ctx.turns.paused`). */
  paused(bot: RouteBot): "switch" | undefined;
  now(): number;
}

/**
 * The owner's API to a bot's scheduled tasks (the Tasks tab, `house bot tasks`): its tasks with their runs (each with its
 * `outcome` in words) and history; a task made, changed, deleted. Household calls a route only for a bot of the
 * workspace, the owner signed in, and hands it that bot (`RouteBot`): every query is scoped to it, and a task the owner
 * makes gets the turn target Household issues for it.
 */
export function cronRoutes(store: CronStore, deps: RouteDeps, refuse: Refuse): PluginRoute[] {
  const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } });
  const body = async (request: Request): Promise<Record<string, unknown>> => {
    let value: unknown;
    try { value = await request.json(); } catch { throw refuse("the request's body is not JSON", 400); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw refuse("the request's body is not a JSON object", 400);
    return value as Record<string, unknown>;
  };
  /** The revision a change names (the task's as last read): a positive whole number. */
  const revisionOf = (value: unknown): number => {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw refuse("give the task's revision (a positive whole number, as last read)", 400);
    return value;
  };
  const botOf = (bot: RouteBot | undefined): RouteBot => {
    if (!bot) throw refuse("a bot's tasks are under its own path", 404);
    return bot;
  };
  return [
    {
      method: "GET", path: AT, handle: async (_request, _params, bot) => {
        const handle = botOf(bot);
        const paused = deps.paused(handle);
        return json({ ...store.view(handle.house, handle.bot), ...(paused ? { paused } : {}) });
      },
    },
    {
      method: "POST", path: AT, handle: async (request, _params, bot) => {
        const handle = botOf(bot);
        const fields = await body(request);
        return json(store.create(handle.house, handle.bot, deps.target(handle), fields, deps.now()), 201);
      },
    },
    {
      method: "PUT", path: `${AT}/:id`, handle: async (request, { id }, bot) => {
        const { house, bot: pet } = botOf(bot);
        const { revision, ...fields } = await body(request);
        return json(store.update(house, pet, id!, revisionOf(revision), fields, deps.now()));
      },
    },
    {
      method: "DELETE", path: `${AT}/:id`, handle: async (request, { id }, bot) => {
        const { house, bot: pet } = botOf(bot);
        const { revision, ...rest } = await body(request);
        // Its revision alone, as the old route took it (review m2): anything else is refused, nothing deleted.
        if (Object.keys(rest).length > 0) throw refuse("a task is deleted by its revision alone: give { revision } and nothing else", 400);
        return json(store.delete(house, pet, id!, revisionOf(revision), deps.now()));
      },
    },
  ];
}
