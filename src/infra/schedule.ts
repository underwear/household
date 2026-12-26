import { CronDate, CronExpressionParser } from "cron-parser";
import { CronError } from "../core/cron";

/*
 * Household's one reading of a schedule (p5-design.md §3.5, D8): cron-parser, pinned exactly in package.json, behind a
 * shape of Household's own. Core's scheduled tasks (`CronStore`), its scheduled restarts (`Lifecycles`) and plugins'
 * `lib.schedule` all use these two functions, so no two schedulers read an expression differently. Each refusal is a
 * `CronError` (a `HouseholdError`, a bot or the owner may read its words) in the words scheduled tasks have always used.
 */

const FIELDS = "cron must have five fields: minute hour day-of-month month day-of-week";
const INVALID = "Invalid cron schedule or IANA timezone (e.g. Europe/Madrid)";
const INVALID_DATE = "Invalid local date";

/** Whether `timezone` is an IANA zone this runtime knows (`Europe/Madrid`, `UTC`). */
function knownZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone }).format();
    return true;
  } catch {
    return false;
  }
}

/**
 * The first instant after `after` (ms since the epoch) that the five-field cron expression `cron` names in `timezone`,
 * as an ISO 8601 string in UTC. Five fields only, and no `H` (a hash some schedulers take); an expression that names no
 * instant (`0 0 31 2 *`) or a zone unknown is refused.
 */
export function scheduleNext(cron: string, timezone: string, after: number): string {
  if (typeof cron !== "string" || cron.includes("H") || cron.trim().split(/\s+/).length !== 5) throw new CronError(FIELDS);
  if (typeof timezone !== "string" || !knownZone(timezone) || typeof after !== "number" || !Number.isFinite(after)) throw new CronError(INVALID);
  try {
    const at = CronExpressionParser.parse(cron, { tz: timezone, currentDate: after }).next().toISOString();
    if (!at) throw new CronError(INVALID);
    return at;
  } catch {
    throw new CronError(INVALID);
  }
}

/**
 * The instant a local datetime (`2026-11-06T09:00`, as the owner or a bot writes it, no offset) names in `timezone`, as
 * an ISO 8601 string in UTC. One that is no datetime, or a zone unknown, is refused.
 */
export function scheduleLocal(localAt: string, timezone: string): string {
  if (typeof localAt !== "string" || typeof timezone !== "string" || !knownZone(timezone)) throw new CronError(INVALID_DATE);
  let time: number;
  try {
    time = new CronDate(localAt, timezone).getTime();
  } catch {
    throw new CronError(INVALID_DATE);
  }
  if (!Number.isFinite(time)) throw new CronError(INVALID_DATE);
  return new Date(time).toISOString();
}
