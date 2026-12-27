import type { Opened, PluginWantedChannel } from "../../plugin-api/index.ts";
import { TelegramBot } from "./bot.ts";
import { TelegramChannel } from "./channel.ts";
import { telegramDm, telegramGroup, telegramPlainGroup } from "./kind.ts";
import type { TelegramRuntime } from "./runtime.ts";
import { isBotToken } from "./token.ts";

/** How a poller is set up besides its runtime (tests: shorter waits). */
export interface PollOptions {
  retryMs?: number;
  pollSeconds?: number;
  releaseCapMs?: number;
}

/** A channel's mode, by its kind: a group with topics, a plain group, a plain DM, or a threaded private chat. */
const modeOf = (kind: string): "group" | "group-chat" | "dm" | "private" =>
  kind === telegramGroup.kind ? "group" : kind === telegramPlainGroup.kind ? "group-chat" : kind === telegramDm.kind ? "dm" : "private";

/**
 * The Telegram kinds' messenger (`Contributions.messenger.reconcile`). A bot has one poller (two would take each other's
 * updates), shared by the channels of its workspace and kept while any of them is open. A bot serves one workspace: one
 * that holds it keeps it; one nobody holds goes to the first workspace in the config that names it, whatever its token.
 * One token per bot: another token of a bot (a rotation half done) is refused, so a bot is never polled twice. One mode
 * per chat: a chat of one bot is connected as one kind (a DM threaded or plain, a group with topics or without), the
 * later channel refused. Bot tokens stay in the daemon: never the gateway's or a bot's. What is not a bot token (a key
 * pasted by mistake, …) is never sent to Telegram. What it holds is this activation's own (the plugin's instance state).
 */
export function telegramMessenger(runtime: TelegramRuntime, poll: PollOptions = {}) {
  /** The last call's channels by id, with the token they run on; bots by token; bot id → its workspace. */
  let channels = new Map<string, { token: string; channel: TelegramChannel }>();
  let bots = new Map<string, TelegramBot>();
  let held = new Map<string, string>();
  /** What each bot's poller is called now, by token: its workspace's first channel on it. */
  let names = new Map<string, string>();
  return {
    reconcile(wanted: readonly PluginWantedChannel[]): Map<string, Opened> {
      const results = new Map<string, Opened>();
      const [nextChannels, nextBots, nextHeld, nextNames] = [new Map<string, { token: string; channel: TelegramChannel }>(), new Map<string, TelegramBot>(), new Map<string, string>(), new Map<string, string>()];
      const withToken = wanted.map((each) => ({ ...each, token: isBotToken(each.config.token) ? each.config.token : undefined }));
      // A bot's workspace: the one holding it, while it still names it; else the first that does.
      const idOf = (token: string) => token.split(":")[0]!;
      for (const { house, token } of withToken) {
        if (!token || nextHeld.has(idOf(token))) continue;
        const holder = held.get(idOf(token));
        const keeps = holder !== undefined && withToken.some((other) => other.house.name === holder && other.token && idOf(other.token) === idOf(token));
        nextHeld.set(idOf(token), keeps ? holder : house.name);
      }
      /** Bot id → the token its channels run on (the first one its workspace names). */
      const tokens = new Map<string, string>();
      /** The chats of each bot connected so far, `<bot>/<chat>`: one mode per chat. */
      const chats = new Set<string>();
      for (const { id: at, house, key, name, config, token } of withToken) {
        const refuse = (problem: string) => void results.set(at, { problem });
        if (!token) {
          refuse("its token is not a bot token (one looks like 123456789:AAH4x…, from @BotFather)");
          continue;
        }
        const id = idOf(token);
        if (nextHeld.get(id) !== house.name) {
          refuse(`its bot is workspace ${nextHeld.get(id)}'s, and a bot serves one workspace`);
          continue;
        }
        if (tokens.has(id) && tokens.get(id) !== token) {
          refuse("its token is another token of a bot this workspace already runs: one token per bot");
          continue;
        }
        const address = `${id}/${config.chat}`;
        if (chats.has(address)) {
          refuse("this Telegram chat is already connected in another mode; choose one mode for it");
          continue;
        }
        chats.add(address);
        tokens.set(id, token);
        // Who the bot's poller is, as the lock names it: read live (the bot kept while its workspace or channel changes).
        if (!nextNames.has(token)) nextNames.set(token, `workspace ${house.name}'s channel ${name}`);
        const bot = nextBots.get(token) ?? bots.get(token) ?? new TelegramBot({
          name: `workspace ${house.name}`, token, runtime, ...poll,
          reader: () => names.get(token) ?? "a channel of this Household",
        });
        nextBots.set(token, bot);
        const before = channels.get(at);
        // One channel per kind and chat in a workspace (the config's rule), so a chat is one bot's once.
        const channel = before?.token === token ? before.channel : new TelegramChannel(bot, Number(config.chat), `workspace ${house.name} ${name}`, modeOf(config.kind));
        // A channel of one bot of its own (a sideworker or a scout speaks in its parent's place): its replies need no name.
        const primary = house.bots.filter((each) => config.pets.includes(each.name) && each.listedInChannel);
        channel.setSoloPlace(primary.length === 1 ? runtime.lib.places.petPlaceKey(primary[0]!.name, key) : undefined);
        channel.setForwardGeneral(config.forwardGeneral === true);
        nextChannels.set(at, { token, channel });
        results.set(at, { channel });
      }
      names = nextNames;
      [channels, bots, held] = [nextChannels, nextBots, nextHeld];
      return results;
    },
    /** The plugin is turned off (or Household stops): every bot's poll ends now. */
    closeAll(): void {
      for (const bot of bots.values()) bot.halt();
    },
  };
}
