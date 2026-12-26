import type { PluginTool, ToolCaller } from "../../plugin-api/index.ts";
import { BODY_MAX, NAME_MAX } from "./inputs.ts";
import type { CronStore } from "./store.ts";

/** What the tools need besides the store: a task's turn target for the caller's bot, the time, and tag-free JSON. */
export interface ToolDeps {
  /** The turn target Household issues for the caller's bot (`ctx.turns.target(caller).id`). */
  target(caller: ToolCaller): string;
  now(): number;
  tagFreeJson(value: unknown): string;
}

/**
 * Scheduled tasks' tools for bots (`cron_*`, a workspace's bots only: a sideworker or a scout run has no scheduled
 * tasks). Whose tasks a call reads and changes is the caller's `bot`, as Household resolved it from the relay's identity:
 * never anything in the arguments, which name a task by its id only, looked up among the caller's own.
 */
export function cronTools(store: CronStore, deps: ToolDeps): PluginTool[] {
  const fields = {
    name: { type: "string", description: `Short task title, at most ${NAME_MAX} characters`, maxLength: NAME_MAX },
    at: { type: "string", description: "Future local datetime in the Household timezone, e.g. 2026-11-06T09:00. Read the timezone from cron_list or the session clock." },
    cron: { type: "string", description: "Repeating five-field cron, e.g. 0 9 * * 1-5. Use instead of at; minimum granularity one minute." },
    body: {
      type: "string",
      description: `Instructions to your future self, in prose, at most ${BODY_MAX} characters: what to do and whom to tell. It arrives in your session as a household-task block when due; no shell commands are executed by the scheduler. Keep long material (lists, drafts, data) in a file or a memory note and name it here.`,
      maxLength: BODY_MAX,
    },
  };
  const id = { type: "string", description: "Task id returned by cron_create or cron_list" };
  const revision = { type: "integer", description: "Current revision from cron_get/list; stale edits are refused" };
  const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[], call: (caller: ToolCaller, args: Record<string, unknown>) => string): PluginTool => ({
    name, description, for: "bot", inputSchema: { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false },
    call: async (caller, args) => call(caller, args),
  });
  return [
    tool("cron_list", "List your own Household scheduled tasks, recent runs and audit history. One Household timezone applies to all tasks; listed timestamps are UTC instants. A received run is queued, delivered means submitted, answered means the turn ended (not a guarantee the task succeeded), failed means delivery/session interrupted. No other bot's tasks are accessible.", {}, [], ({ house, bot }) => {
      const view = store.view(house, bot);
      return deps.tagFreeJson({
        timezone: view.timezone,
        jobs: view.jobs.map(({ body: _body, ...job }) => job),
        runs: view.runs.slice(0, 20).map(({ body: _body, result: _result, error, outcome: _outcome, ...run }) => ({ ...run, error: error?.slice(0, 500) })),
        events: view.events.slice(0, 30).map(({ detail: _detail, ...event }) => event),
      });
    }),
    // `<` escaped: a body saved before tags were refused can't pose as Household's.
    tool("cron_get", "Read one of your Household scheduled tasks.", { id }, ["id"], ({ house, bot }, args) => deps.tagFreeJson(store.get(house, bot, String(args.id)))),
    tool("cron_create", "Schedule a one-time or repeating message to your own session, persisted by Household across restarts. The clock runs on the host: overdue tasks run once when it returns. No Telegram post or progress message is created. Write body as prose for your future self. Use these tools instead of native cron/loop or shell timers. Use either at, or cron. Missed occurrences coalesce into one catch-up; occurrences while a previous run is unfinished are skipped.", fields, ["name", "body"],
      (caller, args) => JSON.stringify(store.create(caller.house, caller.bot, deps.target(caller), args, deps.now()))),
    tool("cron_update", "Replace all fields (name, body and either at or cron) of your pending task. One-time tasks already dispatched cannot be edited.", { id, revision, ...fields }, ["id", "revision", "name", "body"],
      ({ house, bot }, { id: task, revision: given, ...rest }) => JSON.stringify(store.update(house, bot, String(task), given, rest, deps.now()))),
    tool("cron_delete", "Cancel your pending task. Audit history is retained. Already dispatched runs cannot be recalled; cancelling a repeating task stops future runs.", { id, revision }, ["id", "revision"],
      ({ house, bot }, { id: task, revision: given }) => JSON.stringify(store.delete(house, bot, String(task), given, deps.now()))),
  ];
}
