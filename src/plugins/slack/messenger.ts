import type { Opened, PluginWantedChannel } from "../../plugin-api/index.ts";
import { SlackBot } from "./bot.ts";
import { SlackChannel } from "./channel.ts";
import { isSlackAppToken, isSlackBotToken } from "./kind.ts";
import type { SlackRuntime } from "./runtime.ts";

/**
 * The Slack DM's messenger (`Contributions.messenger.reconcile`): a bot serves one workspace, on one Socket Mode app and
 * one token pair (app-level sockets share an app's events across all of them, so competing token pairs are refused,
 * visibly). A bot has one socket, shared by the channels of its workspace on the same token pair and kept while any of
 * them is open. Tokens stay in the daemon: never the gateway's or a bot's. What it holds is this activation's own (the
 * plugin's instance state).
 */
export function slackMessenger(runtime: SlackRuntime) {
  let channels = new Map<string, { connection: string; channel: SlackChannel }>();
  let bots = new Map<string, SlackBot>();
  const identities = new Map<string, SlackBot>();
  return {
    reconcile(wanted: readonly PluginWantedChannel[]): Map<string, Opened> {
      const results = new Map<string, Opened>();
      const nextChannels = new Map<string, { connection: string; channel: SlackChannel }>();
      const nextBots = new Map<string, SlackBot>();
      const held = new Map<string, string>();
      const apps = new Map<string, string>();
      for (const { id, house, config: read, mainPlace } of wanted) {
        const refuse = (problem: string) => void results.set(id, { problem });
        // Its app token is one of its kind's own fields (`ChannelConfig.fields`).
        const appToken = read.fields?.appToken;
        if (!isSlackBotToken(read.token) || typeof appToken !== "string" || !isSlackAppToken(appToken)) {
          refuse("Slack requires a bot token (xoxb-…) and Socket Mode app token (xapp-…)");
          continue;
        }
        const token = read.token;
        const holder = held.get(token);
        if (holder && holder !== house.name) { refuse(`its Slack bot is workspace ${holder}'s`); continue; }
        held.set(token, house.name);
        const connection = `${token}:${appToken}`;
        // App-level sockets distribute events across all sockets of that app. This prototype supports
        // one workspace installation per app, so competing token pairs must fail visibly.
        const appIdentity = appToken.split("-").slice(0, 3).join("-");
        const appConnection = apps.get(appIdentity);
        if (appConnection && appConnection !== connection) {
          refuse("this Slack app already uses another token pair; use one workspace installation and one token pair per app"); continue;
        }
        apps.set(appIdentity, connection);
        // A single installation must not open competing sockets with two app tokens.
        if ([...nextBots.keys()].some(key => key.startsWith(`${token}:`) && key !== connection)) {
          refuse("one Socket Mode app token is required across this bot's channels"); continue;
        }
        const bot = nextBots.get(connection) ?? bots.get(connection) ?? new SlackBot({ token, appToken, runtime,
          claimIdentity(identity, claimant) {
            const current = identities.get(identity);
            if (current && current !== claimant) throw new Error("This Slack bot is already connected: one bot serves one workspace, with one token pair");
            identities.set(identity, claimant);
          },
          releaseIdentity(claimant) { for (const [identity, current] of identities) if (current === claimant) identities.delete(identity); },
        });
        nextBots.set(connection, bot);
        const before = channels.get(id);
        const channel = before?.connection === connection ? before.channel : new SlackChannel(bot, read.chat);
        channel.setMainPlace(mainPlace);
        nextChannels.set(id, { connection, channel });
        results.set(id, { channel });
      }
      bots = nextBots;
      channels = nextChannels;
      return results;
    },
    /** The plugin is turned off (or Household stops): every bot's socket closes now, and none reconnects. */
    closeAll(): void {
      for (const bot of bots.values()) void bot.halt().catch(() => {});
    },
  };
}
