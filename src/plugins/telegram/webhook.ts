import type { SetupBotProblem } from "../../plugin-api/index.ts";
import { BotApi, isTelegramError } from "./bot-api.ts";
import type { TelegramRuntime } from "./runtime.ts";

/*
 * A bot whose updates Telegram sends to a webhook: getUpdates then answers 409, so Household can neither watch it in
 * setup nor read it as a channel. Setup asks the owner first and removes it only on a yes (deleteWebhook, its pending
 * updates kept); a running channel says what it is, and how to remove it, instead of Telegram's own words.
 */

/** The id setup knows this problem by (`SetupBotProblem.id`). */
export const WEBHOOK_PROBLEM = "webhook";

/** Telegram's 409 to getUpdates while a webhook is set ("Conflict: can't use getUpdates method while webhook is active"). */
export const isWebhookConflict = (error: unknown): boolean => isTelegramError(error) && error.code === 409 && /webhook/i.test(error.description);

/** What a running channel's log and problems say of it. */
export const WEBHOOK_WORDS = "Telegram sends this bot's updates to a webhook, so Household can't read them: remove the webhook (set up the bot again in the admin or with house onboard --cli, which offers to; or Telegram's deleteWebhook)";

/** The host of a webhook's address, never the rest (its path or query can carry a secret). */
export function webhookHost(url: string): string {
  try {
    return new URL(url).hostname || "an address";
  } catch {
    return "an address";
  }
}

/** The bot's webhook as setup asks about it: none, or the problem with its host. */
export async function webhookProblem(runtime: TelegramRuntime, token: string, timeoutMs = 10_000): Promise<SetupBotProblem | undefined> {
  const info = await new BotApi(runtime, token).call<{ url?: unknown }>("getWebhookInfo", {}, { timeoutMs });
  if (typeof info?.url !== "string" || !info.url) return undefined;
  return {
    id: WEBHOOK_PROBLEM,
    says: `This bot sends its updates to a webhook (${webhookHost(info.url)}). Household needs it removed to receive messages.`,
    ask: "Remove it?",
    declined: "The webhook stays, so Household can't see messages to the bot: it asks for the ids instead.",
  };
}

/** Removes the bot's webhook (its pending updates kept: they are read next). */
export async function removeWebhook(runtime: TelegramRuntime, token: string, problem: string, timeoutMs = 10_000): Promise<void> {
  if (problem !== WEBHOOK_PROBLEM) throw runtime.lib.userError(`no such problem to fix: ${problem.slice(0, 40)}`);
  await new BotApi(runtime, token).call("deleteWebhook", { drop_pending_updates: false }, { timeoutMs });
}
