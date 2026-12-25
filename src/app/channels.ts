import { profileOf, roleOf } from "../core/agent-profile";
import { SlackBot, SlackChannel, isSlackBotToken, isSlackAppToken, slackPrivate } from "../channel-adapters/slack";
import { isBotToken, TelegramBot, TelegramChannel, telegramDm, telegramGroup, telegramPlainGroup, telegramPrivate } from "../channel-adapters/telegram";
import { WEB_CHAT, WebChannel, webChat } from "../channel-adapters/web";
import type { Channel } from "../core/channel";
import { channelKey, channelName, defaultPet, petPlaceKey, shownKind, type ChannelConfig } from "../core/channels";
import type { MessengerContribution, Opened, WantedChannel } from "../core/messenger";
import { fieldIssueWords } from "../core/workspace-problems";
import type { House, Pet } from "../core/household";
import type { EventLog } from "../infra/event-log";
import type { KeyValueStore } from "../infra/sqlite-store";
import type { OpenChannels } from "./chat";
import { channelBotKey, CORE_KNOWN, knownChannelKinds } from "./kinds";
import type { BotReservations } from "./bot-reservations";

export interface ChannelDeps {
  state: KeyValueStore;
  events: EventLog;
  /** Bot API base URL; the real one when absent. */
  telegramApi?: string;
  /** The daemon's own listening ports (its web UI, its agent API, its gateway's): no channel of any messenger takes one. */
  reservedPorts?: () => Iterable<number>;
  /** The one lock per bot (`BotReservations`): a bot's poller takes it before it reads. None: nothing else reads bots. */
  reservations?: Pick<BotReservations, "hold">;
  /**
   * Messengers besides core's, by the kinds they open (a plugin's), asked on every call, each the same object from call
   * to call (what it opened is held as its own); a kind core's own messengers open stays theirs. None: core's only.
   */
  messengers?: () => ReadonlyMap<string, MessengerContribution>;
  /** The plugin a kind no one knows now needs (installed, off or failed): what its unavailable channels are said with. */
  needs?: (kind: string) => { id: string; label: string; failed?: boolean } | undefined;
}

/** The built-in channels every house has (`ChannelKindSpec.builtin`), by kind and chat: the web chat. */
const BUILTIN: readonly { kind: string; chat: string }[] = [{ kind: "web", chat: WEB_CHAT }];

/**
 * Who is in a built-in channel: every bot of the house, and every helper of one of them (a sideworker, a scout run),
 * but a probe (a capability's test install, which talks to nobody). Each in its own place.
 */
const builtinMember = (house: House) => {
  const bots = new Set(house.pets.filter((pet) => roleOf(pet) === "bot").map((pet) => pet.name));
  return (pet: Pet) => roleOf(pet) === "bot" || (!pet.scout?.probe && bots.has(profileOf(pet).parent ?? ""));
};

/**
 * The house with its built-in channels (the web chat), after the ones its config lists: what Chat follows
 * (`ChatChannels.setHouses`, and only there). A built-in kind a config lists anyway (the schema refuses it) is dropped.
 */
/**
 * The prefixes of Household's key-value records each messenger channel keeps its own places and widgets under (its bot's
 * offset, its chats' threads): declared in the records' catalog (app/kv-catalog.ts), legacy-granted to its plugin once
 * the messenger is one (p4-design.md §7.1).
 */
export const CHANNEL_KV_PREFIXES: readonly string[] = ["telegram.", "slack."];

export function withBuiltinChannels(house: House): House {
  const builtinKinds = new Set<string>(BUILTIN.map(({ kind }) => kind));
  const member = builtinMember(house);
  const pets = house.pets.filter(member).map(({ name }) => name);
  return { ...house, channels: [...house.channels.filter(({ kind }) => !builtinKinds.has(kind)), ...BUILTIN.map(({ kind, chat }): ChannelConfig => ({ kind, chat, token: "", pets }))] };
}

/**
 * Why a channel this build cannot read is closed, in the owner's words (its kind as the config names it; never its
 * fields): it stays in the config as it is, its places and history kept.
 */
export function unavailableWords(config: Pick<ChannelConfig, "kind" | "unavailable">, needs?: (kind: string) => { id: string; label: string; failed?: boolean } | undefined): string {
  if (config.unavailable?.cause === "fields") return `its settings are not ones its kind takes (${config.unavailable.issues.map(fieldIssueWords).join("; ")}); its workspace is paused until they are fixed`;
  if (config.unavailable?.cause === "plugin") return `unavailable: plugin ${config.unavailable.plugin} couldn't read its settings${config.unavailable.ref ? ` (ref ${config.unavailable.ref})` : ""}; it stays in the config as it is, its history kept, and opens once the plugin reads them again (\`house plugin ls\` says why)`;
  // A kind of a plugin installed but not on (off, or failed): said by the plugin, and what brings it back.
  const plugin = needs?.(config.kind);
  if (plugin) return `unavailable: it needs plugin ${plugin.label}, which is ${plugin.failed ? "not working (`house plugin ls` says why)" : `off (Settings → Plugins, or \`house plugin enable ${plugin.id}\`)`}; it stays in the config as it is, its history kept, and opens once the plugin is on`;
  return `this Household has no messenger for its kind '${shownKind(config.kind)}' (one removed, or the config is from a newer Household): it is unavailable and stays in the config as it is, its history kept`;
}

/**
 * The Telegram kinds' messenger. A bot has one poller (two would take each other's updates), shared by the channels of
 * its house and kept while any of them is open. A bot serves one house: one that holds it keeps it; one nobody holds
 * goes to the first house in the config that names it, whatever its token. One token per bot: another token of a bot
 * (a rotation half done) is refused, so a bot is never polled twice. Bot tokens stay in the daemon: never the gateway's
 * or a pet's. What is not a bot token (a key pasted by mistake, …) is never sent to Telegram.
 */
function telegramMessenger({ state, events, telegramApi, reservations }: Pick<ChannelDeps, "state" | "events" | "telegramApi" | "reservations">): MessengerContribution {
  /** The last call's channels by id, with the token they run on; bots by token; bot id → its house. */
  let channels = new Map<string, { token: string; channel: TelegramChannel }>();
  let bots = new Map<string, TelegramBot>();
  let held = new Map<string, string>();
  /** What each bot's poller is called now, by token: its workspace's first channel on it. */
  let names = new Map<string, string>();
  return {
    reconcile(wanted) {
      const results = new Map<string, Opened>();
      const [nextChannels, nextBots, nextHeld, nextNames] = [new Map<string, { token: string; channel: TelegramChannel }>(), new Map<string, TelegramBot>(), new Map<string, string>(), new Map<string, string>()];
      const withToken = wanted.map((each) => ({ ...each, token: isBotToken(each.config.token) ? each.config.token : undefined }));
      // A bot's house: the one holding it, while it still names it; else the first that does.
      const idOf = (token: string) => token.split(":")[0]!;
      for (const { house, token } of withToken) {
        if (!token || nextHeld.has(idOf(token))) continue;
        const holder = held.get(idOf(token));
        const keeps = holder !== undefined && withToken.some((other) => other.house.name === holder && other.token && idOf(other.token) === idOf(token));
        nextHeld.set(idOf(token), keeps ? holder : house.name);
      }
      /** Bot id → the token its channels run on (the first one its house names). */
      const tokens = new Map<string, string>();
      const telegramChats = new Set<string>();
      for (const { id: at, house, key, config, token } of withToken) {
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
        if (telegramChats.has(address)) {
          refuse("this Telegram chat is already connected in another mode; choose one mode for it");
          continue;
        }
        telegramChats.add(address);
        tokens.set(id, token);
        const lock = channelBotKey(CORE_KNOWN, config.kind, token);
        // Who the bot's poller is, as the lock names it: read live (the bot kept while its workspace or channel changes).
        if (!nextNames.has(token)) nextNames.set(token, `workspace ${house.name}'s channel ${channelName(knownChannelKinds(), config)}`);
        const reader = { kind: "channel" as const, words: () => names.get(token) ?? "a channel of this Household" };
        const bot = nextBots.get(token) ?? bots.get(token) ?? new TelegramBot({
          name: `workspace ${house.name}`, token, state, log: events, apiBase: telegramApi,
          ...(reservations && lock ? { hold: (signal: AbortSignal, waiting: (holder: string) => void) => reservations.hold(lock, reader, signal, waiting) } : {}),
        });
        nextBots.set(token, bot);
        const before = channels.get(at);
        // One channel per kind and chat in a house (the config's rule), so a chat is one bot's once.
        const channel = before?.token === token ? before.channel : new TelegramChannel(bot, Number(config.chat), `workspace ${house.name} ${channelName(knownChannelKinds(), config)}`, config.kind === "telegram-group" ? "group" : config.kind === "telegram-plain-group" ? "group-chat" : config.kind === "telegram-dm" ? "dm" : "private");
        const primary = house.pets.filter(pet => config.pets.includes(pet.name) && profileOf(pet).listedInChannel);
        channel.setSoloPlace(primary.length === 1 ? petPlaceKey(primary[0]!.name, key) : undefined);
        channel.setForwardGeneral(config.forwardGeneral === true);
        nextChannels.set(at, { token, channel });
        results.set(at, { channel });
      }
      names = nextNames;
      [channels, bots, held] = [nextChannels, nextBots, nextHeld];
      return results;
    },
  };
}

/**
 * The Slack DM's messenger: a bot serves one workspace, on one Socket Mode app and one token pair (app-level sockets
 * share an app's events across all of them, so competing token pairs are refused, visibly).
 */
function slackMessenger({ state, events }: Pick<ChannelDeps, "state" | "events">): MessengerContribution {
  let channels = new Map<string, { connection: string; channel: SlackChannel }>();
  let slackBots = new Map<string, SlackBot>();
  const slackIdentities = new Map<string, SlackBot>();
  return {
    reconcile(wanted) {
      const results = new Map<string, Opened>();
      const nextChannels = new Map<string, { connection: string; channel: SlackChannel }>();
      const nextSlackBots = new Map<string, SlackBot>();
      const slackHeld = new Map<string, string>();
      const slackApps = new Map<string, string>();
      for (const { id, house, key, config: read } of wanted) {
        const refuse = (problem: string) => void results.set(id, { problem });
        // Its app token is one of its kind's own fields (`ChannelConfig.fields`), as a plugin's would be.
        const appToken = read.fields?.appToken;
        if (!isSlackBotToken(read.token) || typeof appToken !== "string" || !isSlackAppToken(appToken)) {
          refuse("Slack requires a bot token (xoxb-…) and Socket Mode app token (xapp-…)");
          continue;
        }
        const config = { ...read, appToken };
        const holder = slackHeld.get(config.token);
        if (holder && holder !== house.name) { refuse(`its Slack bot is workspace ${holder}'s`); continue; }
        slackHeld.set(config.token, house.name);
        const connection = `${config.token}:${config.appToken}`;
        // App-level sockets distribute events across all sockets of that app. This prototype supports
        // one workspace installation per app, so competing token pairs must fail visibly.
        const appIdentity = config.appToken.split("-").slice(0, 3).join("-");
        const appConnection = slackApps.get(appIdentity);
        if (appConnection && appConnection !== connection) {
          refuse("this Slack app already uses another token pair; use one workspace installation and one token pair per app"); continue;
        }
        slackApps.set(appIdentity, connection);
        // A single installation must not open competing sockets with two app tokens.
        if ([...nextSlackBots.keys()].some(key => key.startsWith(`${config.token}:`) && key !== connection)) {
          refuse("one Socket Mode app token is required across this bot's channels"); continue;
        }
        const bot = nextSlackBots.get(connection) ?? slackBots.get(connection) ?? new SlackBot({ token: config.token, appToken: config.appToken, state, log: events,
          claimIdentity(identity, claimant) {
            const current = slackIdentities.get(identity);
            if (current && current !== claimant) throw new Error("This Slack bot is already connected: one bot serves one workspace, with one token pair");
            slackIdentities.set(identity, claimant);
          },
          releaseIdentity(claimant) { for (const [identity, current] of slackIdentities) if (current === claimant) slackIdentities.delete(identity); },
        });
        nextSlackBots.set(connection, bot);
        const before = channels.get(id);
        const channel = before?.connection === connection ? before.channel : new SlackChannel(bot, config.chat);
        const main = defaultPet(config);
        channel.setMainPlace(main ? petPlaceKey(main, key) : undefined);
        nextChannels.set(id, { connection, channel });
        results.set(id, { channel });
      }
      slackBots = nextSlackBots;
      channels = nextChannels;
      return results;
    },
  };
}

/** The web chat's messenger: Household's own, nothing to connect to, so the same channel for as long as its house is there. */
function webMessenger(): MessengerContribution {
  let channels = new Map<string, WebChannel>();
  return {
    reconcile(wanted) {
      const next = new Map(wanted.map(({ id, house }) => [id, channels.get(id) ?? new WebChannel(house.name)]));
      channels = next;
      return new Map([...next].map(([id, channel]) => [id, { channel }]));
    },
  };
}

/**
 * Opens the channels the houses' configs list, by house and channel key, on every reload, each through the messenger
 * of its kind (`MessengerContribution`): core's own (Telegram's, Slack's and the web chat's), then those `messengers`
 * gives (the plugins' on: the HTTP endpoints'). Each messenger is asked once per call, of all its kinds' channels (none, too: it lets go
 * of what it held), and says of each the channel or why it cannot open; a channel whose connection is what it was (its
 * house, kind, chat and bot token) is the same instance as before; one that is new or changed (another bot, its token
 * rotated) is a new one, not started. A channel this build cannot read (`ChannelConfig.unavailable`: its kind unknown,
 * its fields refused) reaches no messenger and holds no bot: it opens nothing. Each problem is logged when it is new.
 * A messenger answers only for what it was asked: what it gives for any other channel (core's own among them) is
 * ignored, and said; an instance it gives that is another channel's (given for another one now, or held by another
 * messenger or another workspace) opens nothing; one that throws leaves its channels closed, and the rest open.
 */
export function openChannels({ state, events, telegramApi, reservedPorts, reservations, messengers, needs }: ChannelDeps): OpenChannels {
  const telegram = telegramMessenger({ state, events, telegramApi, reservations });
  const core = new Map<string, MessengerContribution>([
    ...[telegramDm, telegramGroup, telegramPlainGroup, telegramPrivate].map(({ kind }) => [kind, telegram] as const),
    [slackPrivate.kind, slackMessenger({ state, events })],
    [webChat.kind, webMessenger()],
  ]);
  /** Problems already logged, by `house/key`: a reload logs only what is new. */
  let logged = new Map<string, string>();
  /**
   * Whose each channel instance ever opened is, for good (never cleared): its messenger and its workspace. An instance
   * given again for another workspace, or by another messenger, opens nothing, even after reloads without it: a
   * channel's posts go to one workspace only (ChatChannels binds its wrapper to the instance).
   */
  const owners = new WeakMap<Channel, { messenger: MessengerContribution; house: string }>();
  /** The messengers that gave back channels they were not asked of on the last call (said once, while they go on). */
  let strays = new Set<MessengerContribution>();
  return (houses) => {
    const contributed = messengers?.() ?? new Map<string, MessengerContribution>();
    const messengerOf = (kind: string) => core.get(kind) ?? contributed.get(kind);
    const reserved = new Set(reservedPorts?.() ?? []);
    const wanted: WantedChannel[] = houses.flatMap((house) => house.channels.map((config) => {
      const key = channelKey(config);
      const main = defaultPet(config);
      return { id: `${house.name}/${key}`, house, key, config, ...(main ? { mainPlace: petPlaceKey(main, key) } : {}) };
    }));
    // Every messenger is asked, of what is its to open (nothing, too).
    const asked = new Map<MessengerContribution, WantedChannel[]>([...new Set([...core.values(), ...contributed.values()])].map((messenger) => [messenger, []]));
    for (const each of wanted) {
      const messenger = each.config.unavailable ? undefined : messengerOf(each.config.kind);
      if (messenger) asked.get(messenger)!.push(each);
    }
    const results = new Map<string, Opened>();
    const [nextHeld, nextStrays] = [new Map<Channel, { messenger: MessengerContribution; house: string; id: string }>(), new Set<MessengerContribution>()];
    for (const [messenger, theirs] of asked) {
      const mine = new Map(theirs.map((each) => [each.id, each]));
      // What it gave, read whole before any of it counts: one that throws opens none of its channels.
      let given: [string, Opened][];
      try { given = [...messenger.reconcile(theirs, reserved)]; }
      catch {
        for (const { id } of theirs) results.set(id, { problem: "its messenger failed while opening it" });
        continue;
      }
      for (const [id, result] of given) {
        const one = mine.get(id);
        if (!one) { nextStrays.add(messenger); continue; }
        const channel = result?.channel;
        if (!channel) { if (typeof result?.problem === "string") results.set(id, { problem: result.problem }); continue; }
        // One instance is one channel, one messenger's, one workspace's.
        const now = nextHeld.get(channel), first = owners.get(channel);
        if ((now && now.id !== id) || (first && (first.messenger !== messenger || first.house !== one.house.name))) {
          results.set(id, { problem: "its messenger gave a channel another one has" });
          continue;
        }
        if (!first) owners.set(channel, { messenger, house: one.house.name });
        nextHeld.set(channel, { messenger, house: one.house.name, id });
        results.set(id, { channel });
      }
    }
    for (const messenger of nextStrays) if (!strays.has(messenger)) events.error("a messenger gave back channels it was not asked to open: they are ignored");
    const opened = new Map<string, Map<string, Opened>>();
    const nextLogged = new Map<string, string>();
    for (const { id, house, key, config } of wanted) {
      const into = opened.get(house.name) ?? opened.set(house.name, new Map()).get(house.name)!;
      // A kind this build lists but no messenger opens: nothing to open.
      const result: Opened = config.unavailable ? { problem: unavailableWords(config, needs) }
        : !messengerOf(config.kind) ? { problem: unavailableWords({ ...config, unavailable: { cause: "kind" } }, needs) }
          : results.get(id) ?? { problem: "its messenger did not open it" };
      into.set(key, result);
      if (result.problem === undefined) continue;
      nextLogged.set(id, result.problem);
      if (logged.get(id) !== result.problem) events.error(`workspace ${house.name}, channel ${channelName(knownChannelKinds(), config)}: ${result.problem}; no chat there until a reload finds it fixed`);
    }
    for (const house of houses) if (!opened.has(house.name)) opened.set(house.name, new Map());
    logged = nextLogged;
    strays = nextStrays;
    return opened;
  };
}
