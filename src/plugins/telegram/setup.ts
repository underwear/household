import type { MessengerSetup } from "../../plugin-api/index.ts";
import { BotApi } from "./bot-api.ts";
import { watchChats } from "./chats.ts";
import { handOff } from "./release.ts";
import { checkGroup, watchSetup } from "./first-contact.ts";
import type { TelegramRuntime } from "./runtime.ts";
import { botIdOf, getMe } from "./token.ts";
import { isWebhookConflict, SETUP_WEBHOOK_WORDS, webhookSetup } from "./webhook.ts";

/** How long a bot's name may take to come, as a form waits for it. */
const NAME_TIMEOUT_MS = 10_000;

/**
 * Connecting a new bot (`Contributions.messenger.setup`, served by Household at `/api/plugins/telegram/setup/*`, each
 * token checked first by its kind's check): its name, what a group it is in still needs, the wait for its first private
 * message (its owner) and its group, and the groups it sees for a form to pick one. The wait reads the bot under its
 * lock, as a reader for a while (`takeBot`: refused while a channel or an inbox reads it, or the config gives it one),
 * and gives way when something else is to read it; a list of its groups is read under the lock Household holds for it.
 */
export function telegramSetup(runtime: TelegramRuntime, { releaseCapMs }: { releaseCapMs?: number } = {}): MessengerSetup {
  // Each webhook check, for the yes to it (this activation's: a restart asks again).
  const webhooks = webhookSetup(runtime);
  return {
    async watch(token, { group, signal, timeoutMs, onContact, onGroup }) {
      const bot = botIdOf(token);
      if (bot === undefined) throw runtime.lib.userError("that is not a bot token: one looks like 123456789:AAH4x… (from @BotFather)");
      const stop = new AbortController();
      let why: string | undefined;
      const release = await runtime.takeBot(bot, { kind: "setup", stop: (said) => { why = said; stop.abort(); } }, signal);
      const api = new BotApi(runtime, token);
      try {
        // A webhook set since setup asked: said in plain words, not Telegram's.
        const end = await watchSetup(runtime, token, { timeoutMs, signal: AbortSignal.any([signal, stop.signal]), group, onContact, onGroup, api }).catch((error: unknown) => {
          throw isWebhookConflict(error) ? runtime.lib.userError(SETUP_WEBHOOK_WORDS) : error;
        });
        // Stopped for another reader of the bot: said, so the setup shows why it no longer watches.
        if (why !== undefined && !signal.aborted) throw runtime.lib.userError(`Household stopped watching the bot: ${why}`);
        return end;
      } finally {
        // The bot handed on once its reads have been let go by their transport, or at the cap (release.ts).
        handOff(api, runtime, release, releaseCapMs);
      }
    },
    checkChat: (token, chat) => checkGroup(runtime, token, chat),
    botName: async (token) => {
      const me = await getMe(runtime, token, NAME_TIMEOUT_MS);
      if (!me.username) throw runtime.lib.userError("Telegram did not say the bot's name");
      return `@${me.username}`;
    },
    botProblem: (token) => webhooks.problem(token),
    fixBotProblem: (token, _kind, problem) => webhooks.fix(token, problem),
    watchChats: (token, { signal, timeoutMs, maxUpdates, seen, settled }) => watchChats(runtime, token, { signal, timeoutMs, maxUpdates, seen, ...(settled ? { settled } : {}), ...(releaseCapMs === undefined ? {} : { releaseCapMs }) }),
  };
}
