import type { Contributions, Described, FieldCheck, PluginContext, PluginLib } from "../../plugin-api/index.ts";
import { botUpdatesSource, describedBotUpdates } from "./inbox.ts";
import { describedKinds, KINDS, telegram, telegramPrivate } from "./kind.ts";
import { telegramMessenger } from "./messenger.ts";
import type { TelegramRuntime } from "./runtime.ts";
import { telegramSetup } from "./setup.ts";
import { telegramBotToken } from "./token.ts";

/*
 * Telegram, a bundled plugin (p4-design.md §4.10), on by default: Household's main chat channel. `describe` says what it
 * is (its platform `telegram`, its four kinds with their fields' schema, their token's shape and the doctor's owner
 * warning); `activate` gives its messenger, whose bots read Telegram through `ctx.net.fetch` (the long poll and file
 * downloads, to api.telegram.org only), keep their places in Household's records as they always have (`telegram.*`,
 * granted to it), and take each bot's one lock through `ctx.messenger`; its setup (a new bot's name, its first message,
 * its group, the groups it sees); and its token checks, which ask Telegram. It also provides the inbox source kind
 * `telegram-bot` (inbox.ts): a bot dedicated to an inbox, its updates read under that bot's one lock; and its bots' skill
 * for Telegram widgets (`skills/household-telegram-widgets`). Turned off, its channels close, each poller and inbox lets
 * its bot go, its inboxes are not checked, and what it kept stays for when it is on again (the same offsets, threads,
 * topics and inbox state).
 */

export function describe(lib: PluginLib): Described {
  return { messenger: { platforms: [telegram], kinds: describedKinds(lib) }, inboxSources: [describedBotUpdates(lib)] };
}

export function activate(ctx: PluginContext): Contributions {
  const { net, kv, messenger } = ctx;
  if (!net?.fetch || !kv || !messenger) throw ctx.lib.userError("it has no grant to reach Telegram, keep its records or hold its bots");
  const fetch = net.fetch;
  const runtime: TelegramRuntime = {
    lib: ctx.lib,
    fetch: (url, init) => fetch(url, init),
    // Household's timers; a wait ends at once when its signal aborts (a stopping poller), whatever Household's timers do
    // once the plugin is off (a wait refused then is parked, and left unsettled once Household stops).
    pause: (ms, signal) => new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      signal?.addEventListener("abort", () => resolve(), { once: true });
      ctx.timers.sleep(ctx.lib.timerMs(ms), signal).then(resolve, resolve);
    }),
    log: ctx.log,
    state: { get: (key) => kv.get(key), set: (key, value) => kv.set(key, value) },
    mark: (bot, token) => ctx.secrets.mark(`bot/${bot}`, token),
    holdBot: (bot, reader, signal, waiting) => messenger.holdBot(bot, reader, signal, waiting),
    takeBot: (bot, reader, signal) => messenger.takeBot(bot, reader, signal),
  };
  const channels = telegramMessenger(runtime);
  // Turned off (or Household stops): every bot's poll ends, its lock let go once its last read has settled.
  ctx.signal.addEventListener("abort", () => { try { channels.closeAll(); } catch { /* nothing more to let go of */ } }, { once: true });
  // Each kind's token asked of Telegram (the bot must exist; a threaded DM's needs Threaded Mode on).
  const checks: Record<string, Record<string, FieldCheck>> = Object.fromEntries(KINDS.map((kind) => [kind.kind, { token: telegramBotToken(runtime, () => Date.now(), kind.kind === telegramPrivate.kind) }]));
  return { messenger: { reconcile: (wanted) => channels.reconcile(wanted), setup: telegramSetup(runtime), checks }, inboxSources: [botUpdatesSource(runtime)] };
}
