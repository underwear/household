import { html } from "../core/card";
import type { CredentialSource, SigninInfo } from "../core/credential-source";

/*
 * A sign-in's last days, said in its bots' chats in core's words: the source declares how many days ahead it reminds
 * (`CredentialSource.remindDays`) and tells whose a sign-in is and when it ends (`SigninInfo`); no text of the source's
 * reaches a chat but its declared names, escaped.
 */

const DAY_MS = 86_400_000;

/** What a reminder is rendered from: the source's id and names, and how many days ahead it reminds. */
export type RemindingSource = Pick<CredentialSource, "id" | "service" | "remindDays"> & { marker: Pick<CredentialSource["marker"], "label"> };

/**
 * Today's reminder for sign-in `key` of `source` (its bots' chats say it), or undefined: none for a source that does
 * not remind or a sign-in with no end, none until its last `remindDays` days, one a day then (`last`: the day of the
 * one said before, `YYYY-MM-DD`), and one when it has ended.
 */
export function signinReminder(source: RemindingSource, key: string, info: Pick<SigninInfo, "endsAt" | "email">, now: number, last: string | undefined): { day: string; text: string } | undefined {
  if (source.remindDays === undefined || info.endsAt === undefined) return undefined;
  const day = new Date(now).toISOString().slice(0, 10);
  if (last === day) return undefined;
  const left = info.endsAt - now;
  if (left > source.remindDays * DAY_MS) return undefined;
  const label = html(source.marker.label);
  const again = `Sign in again: Keys → ${html(key)} → Sign in again, or <code>house key signin ${html(source.id)} ${html(key)}</code>.`;
  if (left <= 0) return { day, text: `${label} <b>${html(key)}</b> has ended: bots on it get no answers from ${html(source.service)}. ${again}` };
  const days = Math.ceil(left / DAY_MS);
  const when = new Date(info.endsAt).toLocaleDateString("en", { day: "numeric", month: "short" });
  return { day, text: `${label} <b>${html(key)}</b>${info.email ? ` (${html(info.email)})` : ""} ends ${days === 1 ? "tomorrow" : `in ${days} days`}, on ${when}. ${again}` };
}
