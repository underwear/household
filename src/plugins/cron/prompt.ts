/**
 * What every bot whose workspace has scheduled tasks on is told of them, in its instructions (a section of its own,
 * after Household's standing instructions). What a firing task's `household-task` block means stays Household's own line.
 */
export const CRON_PROMPT = {
  title: "Scheduled tasks",
  for: "bot",
  text: [
    "- For reminders and anything later or on a schedule, use Household's cron tools (skill household-schedule), never native schedulers, loops, crontab or sleeping processes.",
    "- A task's body is at most 4000 characters: instructions, not material. Keep long material in a file or a memory note and name it in the body.",
  ].join("\n"),
} as const;
