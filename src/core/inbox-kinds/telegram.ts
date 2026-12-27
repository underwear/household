import { z } from "zod";
import type { DescribedInboxSource } from "../plugin";

/*
 * The Telegram inbox source kind as core describes it until it moves into the Telegram plugin (p5-design.md §4.3,
 * P5.7): a bot's update queue, read with its token. Its destination is Telegram's own API, never an address the owner
 * typed: it has none. It is fingerprinted by its bot's id, so a rotated token keeps the inbox's state.
 */

/** The kind's name, as a source's `kind` says it in household.yaml. */
export const BOT_UPDATES_KIND = "telegram-bot" as const;

/** Its own fields beside `kind`: the bot's token. */
export const botUpdatesFields = z.strictObject({ token: z.string().trim().max(256).regex(/^[1-9][0-9]*:[A-Za-z0-9_-]{20,}$/) });

export const BOT_UPDATES_SOURCE: DescribedInboxSource = { kind: BOT_UPDATES_KIND, label: "Bot updates", schema: botUpdatesFields, credentials: ["token"], messengerBot: "token", identity: { botOf: "token" } };
