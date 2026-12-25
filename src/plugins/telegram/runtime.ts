import type { PluginBot, PluginBotReader, PluginFetchInit, PluginLib, PluginShortReader } from "../../plugin-api/index.ts";

/**
 * What Telegram's code is given of Household (its plugin's ctx, narrowed): core's lib (errors, words, place keys), the
 * Bot API reached only through `ctx.net.fetch` (Telegram's own host, screened and pinned by Household), waits, the log,
 * Household's key-value records (`telegram.*`, kept as they always were), redaction, and the one lock per bot.
 */
export interface TelegramRuntime {
  lib: PluginLib;
  /** `ctx.net.fetch`: an https request to a host the manifest declares. */
  fetch(url: string, init?: PluginFetchInit): Promise<Response>;
  /** Waits `ms`, or less once `signal` aborts (at once if it has); never rejects. */
  pause(ms: number, signal?: AbortSignal): Promise<void>;
  log: { info(message: string): void; error(message: string): void };
  /** What must survive restarts: the position in each bot's update stream, each place's thread, its widgets. */
  state: TelegramState;
  /** Keeps a bot's token out of every line Household writes (`ctx.secrets.mark`), by its bot's id. */
  mark(bot: string, token: string): void;
  /** The bot's lock (`ctx.messenger`): a channel's poller for good, a setup's or a list's watch for a while. */
  holdBot(bot: PluginBot, reader: PluginBotReader, signal: AbortSignal, waiting?: (holder: string) => void): Promise<(() => void) | undefined>;
  takeBot(bot: PluginBot, reader: PluginShortReader, signal: AbortSignal): Promise<() => void>;
}

/** What must survive restarts (Household's key-value records, `telegram.*`). */
export interface TelegramState {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

/** Where the Bot API is: Telegram's own host (`household.outbound.hosts`); a test server takes its place through Household's outbound overrides. */
export const BOT_API = "https://api.telegram.org";
