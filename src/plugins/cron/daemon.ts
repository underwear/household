import type { Contributions, PluginContext, PluginMigration } from "../../plugin-api/index.ts";
import { cronInputs } from "./inputs.ts";
import { CRON_PROMPT } from "./prompt.ts";
import { cronRoutes } from "./routes.ts";
import { CronScheduler } from "./scheduler.ts";
import { CronStore } from "./store.ts";
import { cronTools } from "./tools.ts";

/*
 * Scheduled tasks, a bundled plugin (p5-design.md §4.2): bots' tasks that fire on a schedule, in the household's
 * timezone, as turns of their own. Its tools (`cron_*`, bots only), its section of the instructions and its skill
 * (`household-schedule`), the owner's API to a bot's tasks (the Tasks tab, `house bot tasks`), and its scheduler. Which
 * bot a turn is for, its frame and what it means, and whether a bot may get one now are Household's (`ctx.turns`): a task
 * stores the turn target Household issued for its bot. Its data is the tables scheduled tasks had before this was a
 * plugin, granted by Household's registry (`LEGACY_GRANTS`), reached only through `ctx.storage`.
 */

/**
 * Its data's history (owner `cron`), append only. Step 1 adopts the tables Household's own history made (and makes them,
 * empty, on a fresh database: the same statements), every row as it was. The trigger that once moved a run with its
 * message (`cron_message_status`) is not made again: Household's core step 2 drops it, a required step that runs as the
 * database opens, before any plugin's (Household does not start without it), so this step never meets it; and no step of
 * a plugin may name it (the storage guard refuses an object it is not granted). Step 2 gives each task the turn target
 * Household issues for its bot: none on a row from before (taken over as it comes on), none on a row an older Household
 * writes after a downgrade (it names its columns, and ignores this one).
 */
export const migrations: readonly PluginMigration[] = [
  `CREATE TABLE IF NOT EXISTS cron_jobs (
    id TEXT PRIMARY KEY, house TEXT NOT NULL, pet TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL,
    at TEXT NOT NULL, cron TEXT, localAt TEXT, revision INTEGER NOT NULL, state TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS cron_due ON cron_jobs(state,at);
  CREATE INDEX IF NOT EXISTS cron_pet ON cron_jobs(house,pet);
  CREATE TABLE IF NOT EXISTS cron_runs (
    id INTEGER PRIMARY KEY, job TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL, scheduled TEXT NOT NULL,
    queued TEXT NOT NULL, message INTEGER NOT NULL UNIQUE, status TEXT NOT NULL, delivered TEXT, started TEXT, finished TEXT, result TEXT, error TEXT);
  CREATE INDEX IF NOT EXISTS cron_runs_job ON cron_runs(job,id);
  CREATE TABLE IF NOT EXISTS cron_events (id INTEGER PRIMARY KEY, job TEXT NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS cron_events_job ON cron_events(job,id);`,
  "ALTER TABLE cron_jobs ADD COLUMN target TEXT",
];

/** What the tests give it instead of the wall clock and a timer of each second (none in Household itself). */
export interface CronClock {
  now(): number;
  /** Starts the scheduler's ticks: `tick` each second until the activation ends. */
  every?(tick: () => void): void;
  /** Hears the scheduler as it starts, to tick it by hand. */
  started?(scheduler: CronScheduler): void;
}

export function activate(ctx: PluginContext): Contributions {
  return activateWith(ctx);
}

/** `activate`, its clock and its timer given (a test's), else the wall clock and `ctx.timers`. */
export function activateWith(ctx: PluginContext, clock: CronClock = { now: () => Date.now() }): Contributions {
  const { storage, kv, turns } = ctx;
  if (!storage || !kv) throw ctx.lib.userError("it has no storage: Household gives it no database");
  if (!turns) throw ctx.lib.userError("Household gives it no scheduled turns");
  const refuse = (message: string, status?: number) => ctx.lib.userError(message, status);
  const store = new CronStore(storage, turns, kv, cronInputs(ctx.lib), ctx.lib.schedule, refuse);
  // A run follows its message from now on: each status change and what the bot did with its turn, after commit.
  turns.on((event) => store.turnEvent(event));
  const scheduler = new CronScheduler(store, turns, ctx.log, () => clock.now());
  /** Each bot's tasks without a target taken over, when Household issues one (a bot configured with scheduled tasks). */
  const adoptAll = () => {
    for (const { house, pet } of store.targetless()) {
      const target = turns.adopt(house, pet);
      if (target) store.adopted(house, pet, target.id);
    }
  };
  return {
    tools: { tools: () => cronTools(store, { target: (caller) => turns.target(caller).id, now: () => clock.now(), tagFreeJson: ctx.lib.tagFreeJson }) },
    prompt: { ...CRON_PROMPT },
    routes: cronRoutes(store, { target: (bot) => turns.target(bot).id, paused: (bot) => turns.paused(bot), now: () => clock.now() }, refuse),
    turns: {
      // Household's adoption pass at a reload: tasks from before targets of a bot configured since (put back, revived).
      adopt: () => adoptAll(),
      // As it is turned off and as Household stops: its unfinished runs caught up with their messages, so an older
      // Household reading the tables meanwhile never sees a run still running whose message has ended (review M7).
      beforeOff: () => { store.reconcile(undefined, clock.now()); },
      // As it comes on, after Household cleared the deleted bots' tasks (its drain): the tasks from before turn targets
      // taken over for each bot still configured, the plan made again if the household's timezone changed meanwhile, the
      // runs caught up with their messages, and the scheduler started. Its first tick is the catch-up: each task that fell
      // due meanwhile fires once, marked late, as soon as its bot may get a turn.
      afterDrain: () => {
        adoptAll();
        store.setTimezone(ctx.household.timezone(), clock.now());
        ctx.household.onTimezone((timezone) => store.setTimezone(timezone, clock.now()));
        store.reconcile(undefined, clock.now());
        const tick = () => {
          try { scheduler.tick(); } catch (error) { ctx.log.error(`scheduler: ${error instanceof Error ? error.message : String(error)}`); }
        };
        if (clock.every) clock.every(tick);
        else ctx.timers.interval(tick, 1000);
        clock.started?.(scheduler);
      },
    },
  };
}
