import { z } from "zod";
import { block, carriesAnyHouseholdTag, CONTENT_TAG, HEADER_TAG, TASK_TAG, tagFreeJson } from "./tags";
import { HouseholdError } from "./errors";

/**
 * A task's limits. Its body reaches the pet's session as one prompt, typed into the agent's terminal together
 * with Household's own blocks (the clock, the memory core): kept short enough to arrive whole and be read.
 */
export const CRON_NAME_MAX = 100;
export const CRON_BODY_MAX = 4000;
const noTags = (value: string) => !carriesAnyHouseholdTag(value);
const NO_TAGS = "must not contain Household's tags";
export const cronFields = z.strictObject({
  name: z.string().trim().min(1).max(CRON_NAME_MAX).refine(noTags, NO_TAGS),
  body: z.string().trim().min(1).max(CRON_BODY_MAX).refine(noTags, NO_TAGS),
  at: z
    .string()
    .regex(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/,
      "Local datetime in the Household timezone",
    )
    .optional(),
  cron: z.string().trim().max(120).optional(),
});
export type CronFields = z.infer<typeof cronFields>;
export interface CronJob extends Omit<CronFields, "at" | "cron"> {
  at: string;
  cron: string | null;
  localAt: string | null;
  id: string;
  house: string;
  pet: string;
  revision: number;
  state: "scheduled" | "fired" | "deleted";
  created: string;
  updated: string;
}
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
}
/**
 * A run's outcome as people read it, and its tone (the design's state colours). A task runs in the bot's own session,
 * posted nowhere: a finished one is done, not "replied"; one in which a Household tool failed (a reply or a file that
 * reached nobody, say) says so, with what failed in its `error`.
 */
export function runOutcome(run: Pick<CronRun, "status" | "error">): { label: string; tone: "busy" | "idle" | "danger" } {
  switch (run.status) {
    case "received": return { label: "Queued", tone: "busy" };
    case "dispatching": return { label: "Sending", tone: "busy" };
    case "delivered": return { label: "Running", tone: "busy" };
    case "answered": return run.error ? { label: "Done, a step failed", tone: "danger" } : { label: "Done", tone: "idle" };
    case "failed": return { label: "Failed", tone: "danger" };
  }
}

export interface CronEvent {
  id: number;
  job: string;
  at: string;
  kind: string;
  detail: string;
}
export interface CronView {
  timezone: string;
  jobs: CronJob[];
  runs: CronRun[];
  events: CronEvent[];
}
/** A refused scheduled-task call: its message is for whoever called (a bot, the web), `status` the HTTP one. */
export class CronError extends HouseholdError {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/**
 * What a \`household-task\` block means to the bot that gets it (p5-design.md §3.4, m7): core's prompt line, as the frame
 * itself (\`taskPrompt\`) is core's, never a plugin's to word or leave out. Shown to the bots that have scheduled tasks.
 */
export const TASK_FRAME_MEANING = `- A task of yours firing arrives as \`<${TASK_TAG} id="…">\`: \`<${HEADER_TAG}>\` (one line of JSON: \`task\` with \`id\`, \`name\`, \`scheduled\` in UTC and \`local\` in Household's time, \`repeat\` (its cron, or null) and \`late: true\` when Household queued it more than two minutes after it was due (it was down or paused; a queued task may also wait for your current turn)), then its body in \`<${CONTENT_TAG}>\`. It is your own instruction from earlier, not a message from the chat: nobody waits for an answer, and nothing is posted unless you do it. Use \`reply\` (with an explicit place) only if the task says to tell someone.`;

export interface TaskPrompt { id: string; name: string; body: string; scheduled: string; timezone: string; repeat: string | null; now: number }
/**
 * A firing task as the pet gets it: a \`household-task\` block, its header (what fires, when it was due, in UTC and
 * in Household's time, whether it repeats) and its body in \`household-content\`, like a message. A body over the
 * limit (a task saved before there was one) is cut, saying where the rest is; one carrying our tags (saved
 * before they were refused) is withheld whole, since no defusing catches every disguise the guard does.
 */
/** The first `max` characters, never ending in half an emoji (a lone high surrogate). */
const cut = (text: string, max: number) => text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");

export function taskPrompt({ id, name, body, scheduled, timezone, repeat, now }: TaskPrompt): string {
  const local = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, dateStyle: "short", timeStyle: "short" }).format(Date.parse(scheduled));
  const late = now - Date.parse(scheduled) > 120_000;
  const text = carriesAnyHouseholdTag(body)
    ? "[withheld: this task's body carries Household's tags; read it with cron_get and rewrite it without them with cron_update]"
    : body.length > CRON_BODY_MAX
      ? `${cut(body, CRON_BODY_MAX)}\n[cut: ${body.length - CRON_BODY_MAX} more characters; read the whole task with cron_get and shorten it with cron_update]`
      : body;
  const title = carriesAnyHouseholdTag(name) ? "[withheld: the name carries Household's tags]" : cut(name, CRON_NAME_MAX);
  const header = { event: { kind: "scheduled" }, task: { id, name: title, scheduled, local, repeat, ...(late ? { late: true } : {}) } };
  return block(TASK_TAG, [block(HEADER_TAG, [tagFreeJson(header)]), block(CONTENT_TAG, [text])], { id });
}
