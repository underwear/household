import type { SetupBotProblem } from "../../plugin-api/index.ts";
import { BotApi, isTelegramError } from "./bot-api.ts";
import type { TelegramRuntime } from "./runtime.ts";
import { botIdOf } from "./token.ts";

/*
 * A bot whose updates Telegram sends to a webhook: getUpdates then answers 409, so Household can neither watch it in
 * setup nor read it as a channel. Setup asks the owner first and removes it only on a yes, for the bot and the webhook
 * they were shown: the check is remembered here (never its address, which can carry a secret, sent anywhere), and the
 * webhook is looked at again, under the bot's lock, right before it goes. Its waiting updates go with it: what was
 * queued for the other service is never taken for the owner's first message.
 */

/** How long a check stays good for its yes. */
const CHECK_MS = 10 * 60_000;
/** The most checks remembered at once (the oldest forgotten first). */
const CHECKS_MAX = 50;

/** Telegram's 409 to getUpdates while a webhook is set ("Conflict: can't use getUpdates method while webhook is active"). */
export const isWebhookConflict = (error: unknown): boolean => isTelegramError(error) && error.code === 409 && /webhook/i.test(error.description);

/** What a running channel's log and problems say of it: what it is, and a way out that works for a bot in use. */
export const WEBHOOK_WORDS = "A webhook is set for this bot, so Household can't read its messages. Remove the webhook (Telegram's deleteWebhook for this bot) and the channel resumes by itself.";

/** What setup's wait says when it meets one set since the bot was checked. */
export const SETUP_WEBHOOK_WORDS = "A webhook is set for this bot, so Household can't read its messages: check the bot again to remove it.";

/** The host of a webhook's address, never the rest (its path or query can carry a secret). */
export function webhookHost(url: string): string {
  try {
    return new URL(url).hostname || "an address";
  } catch {
    return "an address";
  }
}

/** The bot's webhook address now ("" for none). */
async function webhookUrl(api: BotApi, timeoutMs: number): Promise<string> {
  const info = await api.call<{ url?: unknown }>("getWebhookInfo", {}, { timeoutMs });
  return typeof info?.url === "string" ? info.url : "";
}

/** A bot's webhook as setup asks about it and removes it: each check by its own id, for the bot and address it saw. */
export function webhookSetup(runtime: TelegramRuntime, { now = () => Date.now(), timeoutMs = 10_000 }: { now?: () => number; timeoutMs?: number } = {}) {
  const checks = new Map<string, { bot: string; url: string; at: number }>();
  const forget = () => {
    for (const [id, check] of checks) if (now() - check.at > CHECK_MS || checks.size > CHECKS_MAX) checks.delete(id);
  };
  return {
    /** The bot's webhook, if it has one: the problem setup asks about, by an id of this check alone. */
    async problem(token: string): Promise<SetupBotProblem | undefined> {
      const bot = botIdOf(token);
      if (bot === undefined) throw runtime.lib.userError("that is not a bot token: one looks like 123456789:AAH4x… (from @BotFather)");
      const url = await webhookUrl(new BotApi(runtime, token), timeoutMs);
      if (!url) return undefined;
      forget();
      const id = `webhook-${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
      checks.set(id, { bot, url, at: now() });
      return {
        id,
        says: `This bot sends its updates to a webhook (${webhookHost(url)}). Household needs it removed to receive messages.`,
        ask: "Remove it? Messages waiting for that webhook are discarded.",
        declined: "The webhook stays, so Household can't see messages to the bot: you type your ids instead, and the bot answers only once the webhook is removed (Telegram's deleteWebhook).",
      };
    },

    /**
     * Removes the webhook check `problem` saw on `token`'s bot, its waiting updates discarded: only that bot's, only
     * while it still points where the owner was shown, and only while nothing else may read the bot (its lock taken
     * here, refused while the config gives the bot to a channel or an inbox; told to stop if one is saved meanwhile).
     */
    async fix(token: string, problem: string): Promise<void> {
      forget();
      const check = checks.get(problem);
      const bot = botIdOf(token);
      if (!check || bot === undefined || check.bot !== bot) throw runtime.lib.userError("that check is not this bot's, or it is too old: check the bot again");
      let stopped: string | undefined;
      const release = await runtime.takeBot(bot, { kind: "setup", stop: (why) => { stopped = why; } }, AbortSignal.timeout(timeoutMs * 3));
      try {
        const api = new BotApi(runtime, token);
        const url = await webhookUrl(api, timeoutMs);
        checks.delete(problem);
        if (!url) return; // gone meanwhile: nothing to remove
        if (url !== check.url) throw runtime.lib.userError(`this bot's webhook changed since you were asked (it goes to ${webhookHost(url)} now): check the bot again`);
        if (stopped !== undefined) throw runtime.lib.userError(`${stopped}: setup changes nothing on this bot`);
        await api.call("deleteWebhook", { drop_pending_updates: true }, { timeoutMs });
      } finally {
        release();
      }
    },
  };
}
