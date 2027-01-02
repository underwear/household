import type { BotApi } from "./bot-api.ts";
import type { TelegramRuntime } from "./runtime.ts";

/*
 * How every reader of a bot of this plugin hands it on (its channels' poller, the setup's wait, a list of its groups):
 * once the requests it made have been let go by their transport, a cancelled one too, so the bot's next reader never
 * reads beside one still on its way to Telegram (a 409, an update lost); or at the cap, never earlier, so a transport
 * that never lets go strands no bot. The wait is in the background: whoever stops a reader (a reload, a stop) waits on
 * none of it. Should the plugin's run end meanwhile, Household's own release at its finish is the one that counts.
 */

/** The most a stopped reader keeps its bot for requests not let go yet: Household's own bound for a finishing run (`NET_TIMEOUT_MAX_MS`). */
export const RELEASE_CAP_MS = 300_000;

/**
 * Resolves once every request of `api` under way now has settled, or at `capMs`, whichever comes first (the cap's timer
 * then gone). `after`: a last request the reader still makes as it ends (a watch's final confirmation), waited for first,
 * its body read included, then every request under way then; the cap counts from now all the same.
 */
export function settledOrCap(api: BotApi, runtime: Pick<TelegramRuntime, "pause">, capMs = RELEASE_CAP_MS, after?: Promise<unknown>): Promise<void> {
  const over = new AbortController();
  const settled = after === undefined ? api.settled() : after.then(() => api.settled(), () => api.settled());
  void settled.then(() => over.abort());
  return Promise.race([settled, runtime.pause(capMs, over.signal)]).then(() => { over.abort(); }, () => { over.abort(); });
}

/** Lets `release` go once `api`'s requests settled or at the cap (`settledOrCap`), in the background. */
export function handOff(api: BotApi, runtime: Pick<TelegramRuntime, "pause">, release: () => void, capMs = RELEASE_CAP_MS): void {
  void settledOrCap(api, runtime, capMs).then(release, release);
}
