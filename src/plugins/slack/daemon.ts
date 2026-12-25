import type { Contributions, Described, PluginContext, PluginLib } from "../../plugin-api/index.ts";
import { describedKinds, slack, slackPrivate, slackTokenCheck } from "./kind.ts";
import { slackMessenger } from "./messenger.ts";
import type { SlackRuntime } from "./runtime.ts";
import { slackSetup } from "./setup.ts";
import { netTransport } from "./transport.ts";

/*
 * The Slack messenger, a bundled plugin (p4-design.md §4.11), on by default: the owner's DM with a Slack app of theirs, a
 * thread per bot. `describe` says what it is (its platform `slack`, its kind `slack-private` with its fields' schema and
 * its tokens' shapes); `activate` gives its messenger, whose bots reach Slack only through `ctx.net` (the Web API at
 * slack.com, files at files.slack.com, Socket Mode at the WebSocket hosts Slack hands out), keep their threads, cards
 * and events seen in Household's records as they always have (`slack.*`, granted to it); its setup (the owner's DM with
 * the app, found from their member ID); and its bot token's check, which asks Slack. Turned off, its channels close,
 * each bot's socket closes, and what it kept stays for when it is on again. The Slack connector (accounts bots read and
 * write) is not this plugin's: it keeps its own tokens, in its own record.
 */

export function describe(lib: PluginLib): Described {
  return { messenger: { platforms: [slack], kinds: describedKinds(lib) } };
}

export function activate(ctx: PluginContext): Contributions {
  const { net, kv } = ctx;
  if (!net?.fetch || !net.socket || !kv) throw ctx.lib.userError("it has no grant to reach Slack or keep its records");
  const timers = ctx.timers;
  // Once this activation has ended no timer is set: what would wait on one lets go at once.
  const attempt = (set: () => () => void) => { try { return set(); } catch { return undefined; } };
  const runtime: SlackRuntime = {
    lib: ctx.lib,
    transport: netTransport({ fetch: net.fetch, socket: net.socket }),
    // Household's timers; a wait ends at once when its signal aborts (a stopping channel), whatever Household's timers do
    // once the plugin is off (a wait refused then is parked, and left unsettled once Household stops).
    pause: (ms, signal) => new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      signal?.addEventListener("abort", () => resolve(), { once: true });
      timers.sleep(ctx.lib.timerMs(ms), signal).then(resolve, resolve);
    }),
    timeout: (fn, ms) => attempt(() => timers.timeout(fn, ctx.lib.timerMs(ms))),
    interval: (fn, ms) => attempt(() => timers.interval(fn, ctx.lib.timerMs(ms))),
    log: ctx.log,
    state: { get: (key) => kv.get(key), set: (key, value) => kv.set(key, value) },
    mark: (slot, value) => ctx.secrets.mark(slot, value),
  };
  const channels = slackMessenger(runtime);
  // Turned off (or Household stops): every bot's socket closes, none reconnects.
  ctx.signal.addEventListener("abort", () => { try { channels.closeAll(); } catch { /* nothing more to let go of */ } }, { once: true });
  // The bot token asked of Slack (it must be a workspace bot's); the app token's shape stays as described.
  return { messenger: { reconcile: (wanted) => channels.reconcile(wanted), setup: slackSetup(runtime), checks: { [slackPrivate.kind]: { token: slackTokenCheck(runtime) } } } };
}
