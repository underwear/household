import type { Database } from "bun:sqlite";

import { pluginLib } from "../src/app/plugin-host";
import type { Message } from "../src/core/message";
import type { PluginSql } from "../src/core/plugin";
import type { SqliteStore } from "../src/infra/sqlite-store";
import type { CronJob, CronView } from "../src/plugins/cron/api-types";
import { migrations } from "../src/plugins/cron/daemon";
import { cronInputs } from "../src/plugins/cron/inputs";
import { CronStore, type JobRow } from "../src/plugins/cron/store";

/*
 * Scheduled tasks' rows in a store, for tests that need a bot's tasks without running the plugin (src/plugins/cron) in a
 * host: its own store over the database raw, its turns through scheduled turns' core side (`SqliteStore.turns`, a
 * target being `<workspace>/<bot>` here, never a real one), its runs following their messages. A task made here has the
 * target given, or none, as a row from before turn targets (what Household takes over as the plugin comes on).
 */
export function cronRows(store: SqliteStore, options: { timezone?: string; listen?: boolean } = {}) {
  const db = (store as unknown as { db: Database }).db;
  // The plugin's own steps (owner cron), as it would have taken them as it came on: its tables adopted, `target` added.
  const problem = store.pluginStorage(() => "aside").migrate("cron", migrations as readonly string[]);
  if (problem) throw problem.error;
  const sql: PluginSql = {
    run: (text, params = []) => db.run(text, params as never),
    query: <Row>(text: string) => {
      const statement = db.query(text);
      return { get: (...params: unknown[]) => (statement.get(...(params as never[])) ?? null) as Row | null, all: (...params: unknown[]) => statement.all(...(params as never[])) as Row[], run: (...params: unknown[]) => statement.run(...(params as never[])) };
    },
    transaction: (fn) => store.commits.run(fn),
  };
  const lib = pluginLib();
  let fired: Message | undefined;
  const turns = {
    schedule: (target: string | { id: string }, task: { id: string; name: string; body: string; scheduled: string; repeat: string | null }) => {
      const [house, bot] = (typeof target === "string" ? target : target.id).split("/") as [string, string];
      fired = store.turns.schedule("cron", house, bot, { ...task, timezone: options.timezone ?? "UTC", now: Date.parse(task.scheduled) });
      return fired.id;
    },
    status: (ids: readonly number[]) => store.turns.status("cron", ids),
  };
  const crons = new CronStore(sql, turns, store, cronInputs(lib), lib.schedule, (message, status) => lib.userError(message, status));
  if (options.timezone) crons.setTimezone(options.timezone, Date.now());
  if (options.listen !== false) store.turns.on("cron", (event) => crons.turnEvent(event));
  return {
    store: crons,
    /** A task of `pet`'s, for the target given (none: a row from before turn targets). */
    create(house: string, pet: string, fields: object, now: number, target: string | null = `${house}/${pet}`): CronJob {
      return crons.create(house, pet, target as string, fields, now);
    },
    /** Fires the task as the scheduler would at `now`: its message, or undefined when nothing fired. */
    fire(job: CronJob, now: number): Message | undefined {
      fired = undefined;
      const row = db.query<JobRow, [string]>("SELECT * FROM cron_jobs WHERE id=?").get(job.id)!;
      return crons.fire(row, now) === undefined ? undefined : fired;
    },
    view: (house: string, pet: string): CronView => crons.view(house, pet),
    /** Every task of the bot's, as its rows hold them (the target included). */
    rows: (house: string, pet: string): JobRow[] => db.query<JobRow, [string, string]>("SELECT * FROM cron_jobs WHERE house=? AND pet=? ORDER BY created, id").all(house, pet),
  };
}

const kept = new WeakMap<SqliteStore, ReturnType<typeof cronRows>>();
/** The store's scheduled tasks' rows (`cronRows`), one for each store: what core's `store.crons` was before the plugin. */
export function cronsOf(store: SqliteStore): ReturnType<typeof cronRows> {
  let rows = kept.get(store);
  if (!rows) kept.set(store, rows = cronRows(store));
  return rows;
}
