import type { PluginInboxes, PluginLib, PluginRoute } from "../../plugin-api/index.ts";
import type { InboxScheduler } from "./scheduler.ts";

/**
 * The owner's API of its own (p5-design.md §4.3, §6.2): how each inbox of a workspace stands in its loop, from its kept
 * state (pending events, the last and next check, failures, whether a check is under way). Household's inbox list
 * (`GET /api/houses/:house/inboxes`) reads the same kept state; its settings, its test and "Check now" stay Household's
 * paths. Only a running workspace with Inboxes on has any: any other answers 404.
 */
export function inboxRoutes(scheduler: InboxScheduler, inbox: PluginInboxes, lib: Pick<PluginLib, "userError">): PluginRoute[] {
  return [{
    method: "GET", path: "/api/plugins/inbox/houses/:house/status", handle: async (_request, { house }) => {
      if (!house || !inbox.houses().includes(house)) throw lib.userError(`workspace '${house ?? ""}' has no inboxes checked now (it is not running, or its Inboxes are off)`, 404);
      return Response.json({ inboxes: scheduler.status(house) }, { headers: { "cache-control": "no-store" } });
    },
  }];
}
