import type { PluginLib } from "../../plugin-api/index.ts";

/*
 * What a task may carry, checked where it comes in (a bot's tool, the owner's API): a name, a body, and when. Made with
 * the zod Household hands every plugin (`lib.z`); a refusal is an error whose words whoever called reads as they are
 * (`lib.userError`), with its HTTP status: 400, 404 for a task that is not there, 409 for one changed meanwhile.
 */

/**
 * A task's limits: its body reaches the bot's session as one prompt, kept short enough to arrive whole and be read.
 * Household frames a task with the same caps (core/cron.ts: `CRON_NAME_MAX`, `CRON_BODY_MAX`), cutting an older task's
 * longer body as it fires; a test holds the two equal.
 */
export const NAME_MAX = 100;
export const BODY_MAX = 4000;

/** A refusal of a call: its words for whoever called, and its HTTP status. */
export type Refuse = (message: string, status?: number) => Error;

/** The fields a task is made or changed with, as `lib.z` checks them. */
export function cronInputs(lib: Pick<PluginLib, "z" | "carriesHouseholdTag">) {
  const { z } = lib;
  const noTags = (value: string) => !lib.carriesHouseholdTag(value);
  const NO_TAGS = "must not contain Household's tags";
  return {
    fields: z.strictObject({
      name: z.string().trim().min(1).max(NAME_MAX).refine(noTags, NO_TAGS),
      body: z.string().trim().min(1).max(BODY_MAX).refine(noTags, NO_TAGS),
      at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/, "Local datetime in the Household timezone").optional(),
      cron: z.string().trim().max(120).optional(),
    }),
    revision: z.number().int().positive(),
  };
}
export type CronInputs = ReturnType<typeof cronInputs>;

/** Each task's parsed fields: a name, a body, and either `at` or `cron`. */
export interface Fields { name: string; body: string; at?: string; cron?: string }

