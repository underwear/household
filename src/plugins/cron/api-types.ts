/*
 * Scheduled tasks' answers as the owner's API gives them (the plugin's routes), for the views that show them: the web
 * admin's Tasks tab and `house bot tasks`. Types only: a view imports them with `import type` (the one way core and the
 * web may name a plugin's file, AGENTS.md, Layers).
 */

/** What a task is made or changed with: a name, a body, and either a local datetime (`at`) or a cron expression. */
export interface CronFields {
  name: string;
  body: string;
  /** A local datetime in the household's timezone (`2026-11-06T09:00`). */
  at?: string;
  /** A five-field cron expression, in the household's timezone. */
  cron?: string;
}

/** One of a bot's scheduled tasks. */
export interface CronJob {
  id: string;
  house: string;
  pet: string;
  name: string;
  body: string;
  /** When it is next due (or was, once fired), an ISO 8601 instant in UTC. */
  at: string;
  cron: string | null;
  /** A one-time task's local datetime as given. */
  localAt: string | null;
  revision: number;
  state: "scheduled" | "fired" | "deleted";
  created: string;
  updated: string;
}

/** A run's outcome as people read it, and its tone (the design's state colours): the plugin's words, shown as they are. */
export interface CronOutcome {
  label: string;
  tone: "busy" | "idle" | "danger";
}

/** One firing of a task: its message to the bot, and what became of it. */
export interface CronRun {
  id: number;
  job: string;
  name: string;
  body: string;
  scheduled: string;
  queued: string;
  message: number;
  status: "received" | "dispatching" | "delivered" | "answered" | "failed";
  started: string | null;
  delivered: string | null;
  finished: string | null;
  result: string | null;
  error: string | null;
  outcome: CronOutcome;
}

/** One line of a task's history (created, queued, delivered, skipped, …). */
export interface CronEvent {
  id: number;
  job: string;
  at: string;
  kind: string;
  detail: string;
}

/** A bot's tasks, its recent runs and their history, and the household's timezone they are planned in. */
export interface CronView {
  timezone: string;
  /** "switch": the workspace has Scheduled tasks switched off: its tasks wait, and each fires once, late, when it is on. */
  paused?: "switch";
  jobs: CronJob[];
  runs: CronRun[];
  events: CronEvent[];
}
