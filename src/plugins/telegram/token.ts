import type { FieldCheck, PluginLib } from "../../plugin-api/index.ts";
import { BotApi, isTelegramError } from "./bot-api.ts";
import type { TelegramRuntime } from "./runtime.ts";

/** A bot token as @BotFather gives it: the bot's id, a colon, the secret part. */
const TOKEN = /^(\d{1,20}):[A-Za-z0-9_-]{30,}$/;

/** Whether `value` looks like a bot token: anything else is never sent to Telegram. */
export const isBotToken = (value: string): boolean => TOKEN.test(value);

/** The bot a token names (its id), from the token alone; undefined for what is no bot token. */
export const botIdOf = (value: string): string | undefined => TOKEN.exec(value)?.[1];

/** What Telegram says of a bot. */
export interface BotInfo {
  username?: string;
  has_topics_enabled?: boolean;
}

/** Asks Telegram who the bot of `token` is (a TelegramError never holds the token). */
export const getMe = (runtime: TelegramRuntime, token: string, timeoutMs = 10_000) => new BotApi(runtime, token).call<BotInfo>("getMe", {}, { timeoutMs });

/** 401 and 404 are Telegram's answers to a token it does not know. */
export const isRefusedToken = (error: unknown) => isTelegramError(error) && (error.code === 401 || error.code === 404);

/** How long a kept token's @username is good for, and how long to wait after Telegram could not tell (doubling, up to an hour). */
const FRESH_MS = 10 * 60_000;
const FIRST_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 60 * 60_000;
const DESCRIBE_TIMEOUT_MS = 2_000;

/** The shape's refusal, said the same by both checks. */
const NOT_A_TOKEN = "that is not a bot token: one looks like 123456789:AAH4x… (from @BotFather)";

/**
 * A bot token's check as `describe` gives it (static: no network), for what reads the config with no daemon running the
 * plugin: its shape only, whose it is (its bot's id), and `bot <id>` as what it is. The daemon asks Telegram instead
 * (`telegramBotToken`, given at activation).
 */
export function staticTokenCheck(lib: PluginLib): FieldCheck {
  return {
    async accept(raw) {
      const value = raw.trim();
      const id = botIdOf(value);
      if (id === undefined) throw lib.userError(NOT_A_TOKEN);
      return { value, identity: id, shown: `bot ${id}` };
    },
    identityOf: botIdOf,
    describe: (value) => { const id = botIdOf(value); return id === undefined ? null : `bot ${id}`; },
  };
}

/**
 * A bot token given in a form: its shape, then Telegram's getMe (it must know the bot, and with `requireTopics` the
 * bot must have Threaded Mode on). Whose a token is: its bot's id. What one is, its bot's @username, is told from
 * memory at once (`bot <id>` until Telegram has told) and asked of Telegram in the background (shortly; after a failure
 * not again for a while), never holding up a page.
 */
export function telegramBotToken(runtime: TelegramRuntime, now = () => Date.now(), requireTopics = true): FieldCheck {
  const { lib } = runtime;
  // What is known of each bot, by its id: never by its token, which no memory here outlives the call it came with.
  const known = new Map<string, { shown: string | null; at: number; failures: number; asking?: boolean }>();
  const ask = (value: string, id: string) => {
    const entry = known.get(id) ?? { shown: null, at: 0, failures: 0 };
    entry.asking = true;
    known.set(id, entry);
    getMe(runtime, value, DESCRIBE_TIMEOUT_MS).then(
      (me) => Object.assign(entry, { shown: me.username ? `@${me.username}` : null, at: now(), failures: 0, asking: false }),
      () => Object.assign(entry, { at: now(), failures: entry.failures + 1, asking: false }),
    );
  };
  return {
    async accept(raw) {
      const value = raw.trim();
      const id = botIdOf(value);
      if (id === undefined) throw lib.userError(NOT_A_TOKEN);
      let me: BotInfo;
      try {
        me = await getMe(runtime, value);
      } catch (error) {
        throw lib.userError(isRefusedToken(error) ? "Telegram does not know this bot token (revoked, or mistyped?)" : `Telegram could not be asked about the token (${(error as Error).message}); try again`);
      }
      if (requireTopics && !me.has_topics_enabled) throw lib.userError(`@${me.username} has threads off: turn on Threaded Mode in @BotFather (Bot Settings → Threads Settings), then try again`);
      const shown = `@${me.username}`;
      known.set(id, { shown, at: now(), failures: 0 });
      return { value, identity: id, shown };
    },
    identityOf: botIdOf,
    describe(value) {
      const id = botIdOf(value);
      if (id === undefined) return null;
      const entry = known.get(id);
      const wait = entry && (entry.failures > 0 ? Math.min(FIRST_BACKOFF_MS * 2 ** (entry.failures - 1), MAX_BACKOFF_MS) : FRESH_MS);
      if (!entry?.asking && (!entry || now() - entry.at >= wait!)) ask(value, id);
      return entry?.shown ?? `bot ${id}`;
    },
  };
}
