import { profileOf, roleOf } from "../core/agent-profile";
import { endpointSettings, HttpChannel, HttpListener, httpTokenDigest } from "../channel-adapters/http";
import { SlackBot, SlackChannel, isSlackBotToken, isSlackAppToken } from "../channel-adapters/slack";
import { isBotToken, TelegramBot, TelegramChannel } from "../channel-adapters/telegram";
import { WEB_CHAT, WebChannel } from "../channel-adapters/web";
import type { Channel } from "../core/channel";
import { channelKey, channelName, defaultPet, petPlaceKey, shownKind, type ChannelConfig } from "../core/channels";
import { houseFeatures } from "../core/house-features";
import { fieldIssueWords } from "../core/workspace-problems";
import type { House, Pet } from "../core/household";
import type { EventLog } from "../infra/event-log";
import type { KeyValueStore } from "../infra/sqlite-store";
import type { OpenChannels, Opened } from "./chat";
import { channelBotKey, knownChannelKinds } from "./kinds";
import type { BotReservations } from "./bot-reservations";

export interface ChannelDeps {
  state: KeyValueStore;
  events: EventLog;
  /** Bot API base URL; the real one when absent. */
  telegramApi?: string;
  /** The daemon's own listening ports (its web UI, its agent API): an HTTP endpoint never takes one. */
  reservedPorts?: () => Iterable<number>;
  /** The one lock per bot (`BotReservations`): a bot's poller takes it before it reads. None: nothing else reads bots. */
  reservations?: Pick<BotReservations, "hold">;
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
export function unavailableWords(config: Pick<ChannelConfig, "kind" | "unavailable">): string {
  if (config.unavailable?.cause === "fields") return `its settings are not ones its kind takes (${config.unavailable.issues.map(fieldIssueWords).join("; ")}); its workspace is paused until they are fixed`;
  return `this Household has no messenger for its kind '${shownKind(config.kind)}' (one removed, or the config is from a newer Household): it is unavailable and stays in the config as it is, its history kept`;
}

/** Where an HTTP endpoint listens, as its server is known: one per address and port. */
const listenerKey = (config: ChannelConfig) => { const { bindAddress, port } = endpointSettings(config.fields); return `${bindAddress}|${port}`; };
/** An HTTP endpoint the house may open: the beta is on there, and the port is not the daemon's own. */
const httpAllowed = (house: House, config: ChannelConfig, reserved: Set<number>) => houseFeatures(house).httpChannels && !reserved.has(endpointSettings(config.fields).port);

/**
 * Opens the channels the houses' configs list, by house and channel key, on every reload: a channel whose
 * connection is what it was (its house, kind, chat and bot token) is the same instance as before; one that is new
 * or changed (another bot, its token rotated) is a new one, not started; one that cannot open says why.
 * A bot has one poller (two would take each other's updates), shared by the channels of its house and kept while
 * any of them is open. A bot serves one house: one that holds it keeps it; one nobody holds goes to the first house
 * in the config that names it, whatever its token. One token per bot: another token of a bot (a rotation half
 * done) is refused, so a bot is never polled twice. Bot tokens stay in the daemon: never the gateway's or a pet's.
 * HTTP endpoints (beta, a house's `httpChannels`) share one server per address and port, bound here so a port in
 * use refuses the channel; one that is no longer wanted closes first, so an endpoint moving to another address on
 * the same port gets it. A new kind of channel is one more branch.
 */
export function openChannels({ state, events, telegramApi, reservedPorts, reservations }: ChannelDeps): OpenChannels {
  /** The last call's channels by `house/key`, with the token they run on; bots by token; bot id → its house. */
  let channels = new Map<string, { token: string; channel: Channel }>();
  let bots = new Map<string, TelegramBot>();
  let held = new Map<string, string>();
  let slackBots = new Map<string, SlackBot>();
  const slackIdentities = new Map<string, SlackBot>();
  let listeners = new Map<string, HttpListener>();
  /** What each bot's poller is called now, by token: its workspace's first channel on it. */
  let names = new Map<string, string>();
  /** Problems already logged, by `house/key`: a reload logs only what is new. */
  let logged = new Map<string, string>();
  return (houses) => {
    const opened = new Map<string, Map<string, Opened>>();
    const [nextChannels, nextBots, nextHeld, nextLogged] = [new Map<string, { token: string; channel: Channel }>(), new Map<string, TelegramBot>(), new Map<string, string>(), new Map<string, string>()];
    const nextSlackBots = new Map<string, SlackBot>();
    const nextNames = new Map<string, string>();
    const slackHeld = new Map<string, string>();
    const slackApps = new Map<string, string>();
    const reserved = new Set(reservedPorts?.() ?? []);
    const nextListeners = new Map<string, HttpListener>();
    /** The paths taken on each listener by this call's endpoints: `listener key/path`. */
    const routes = new Set<string>();
    // What is not a bot token (a key pasted by mistake, an endpoint's token, …) is never sent to Telegram. A channel this
    // build cannot read (`ChannelConfig.unavailable`: its kind unknown, its fields refused) holds no bot: it opens nothing.
    const wanted = houses.flatMap((house) =>
      house.channels.map((config) => ({ house, config, token: !config.unavailable && config.kind !== "http-endpoint" && isBotToken(config.token) ? config.token : undefined })),
    );
    const listening = new Set(wanted.filter(({ house, config }) => config.kind === "http-endpoint" && httpAllowed(house, config, reserved)).map(({ config }) => listenerKey(config)));
    for (const [at, listener] of listeners) if (!listening.has(at)) void listener.close();
    // A bot's house: the one holding it, while it still names it; else the first that does.
    const idOf = (token: string) => token.split(":")[0]!;
    for (const { house, token } of wanted) {
      if (!token || nextHeld.has(idOf(token))) continue;
      const holder = held.get(idOf(token));
      const keeps = holder !== undefined && wanted.some((other) => other.house.name === holder && other.token && idOf(other.token) === idOf(token));
      nextHeld.set(idOf(token), keeps ? holder : house.name);
    }
    /** Bot id → the token its channels run on (the first one its house names). */
    const tokens = new Map<string, string>();
    const telegramChats = new Set<string>();
    for (const { house, config, token } of wanted) {
      const results = opened.get(house.name) ?? opened.set(house.name, new Map()).get(house.name)!;
      const key = channelKey(config);
      const name = `${house.name}/${key}`;
      const refuse = (problem: string) => {
        results.set(key, { problem });
        nextLogged.set(name, problem);
        if (logged.get(name) !== problem) events.error(`workspace ${house.name}, channel ${channelName(knownChannelKinds(), config)}: ${problem}; no chat there until a reload finds it fixed`);
      };
      if (config.unavailable) {
        refuse(unavailableWords(config));
        continue;
      }
      switch (config.kind) {
        case "web": {
          // Household's own: nothing to connect to, so the same channel for as long as the house is there.
          const before = channels.get(name);
          const channel = before?.channel instanceof WebChannel ? before.channel : new WebChannel(house.name);
          nextChannels.set(name, { token: "web", channel });
          results.set(key, { channel });
          break;
        }
        case "slack-private": {
          if (!isSlackBotToken(config.token) || !config.appToken || !isSlackAppToken(config.appToken)) {
            refuse("Slack requires a bot token (xoxb-…) and Socket Mode app token (xapp-…)");
            continue;
          }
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
          const before = channels.get(name);
          const channel = before?.token === connection ? before.channel : new SlackChannel(bot, config.chat);
          const main = defaultPet(config);
          (channel as SlackChannel).setMainPlace(main ? petPlaceKey(main, key) : undefined);
          nextChannels.set(name, { token: connection, channel });
          results.set(key, { channel });
          break;
        }
        case "http-endpoint": {
          const settings = endpointSettings(config.fields);
          const { port, bindAddress: bind } = settings;
          if (!houseFeatures(house).httpChannels) { refuse("HTTP channels are off: turn on the beta under Features"); continue; }
          if (reserved.has(port)) { refuse(`port ${port} is Household's own (its web UI or agent API): choose another`); continue; }
          const at = listenerKey(config);
          if (routes.has(`${at}/${config.chat}`)) { refuse(`another endpoint already answers at /${config.chat} on port ${port}`); continue; }
          let listener = nextListeners.get(at) ?? listeners.get(at);
          if (!listener || listener.closed) {
            try { listener = new HttpListener(bind, port, events); }
            catch (error) { refuse(`it cannot listen on ${bind} port ${port} (${(error as Error).message})`); continue; }
          }
          nextListeners.set(at, listener);
          routes.add(`${at}/${config.chat}`);
          // Its path, address, header and token are what it is (the token by its digest: no copy of it kept here);
          // what it answers changes in place.
          const connection = JSON.stringify([at, config.chat, settings.authHeader, httpTokenDigest(config.token)]);
          const before = channels.get(name);
          const options = { replyText: settings.replyText, waitSeconds: settings.waitSeconds };
          const channel = before?.token === connection && before.channel instanceof HttpChannel && before.channel.listener === listener ? before.channel
            : new HttpChannel(listener, { slug: config.chat, authHeader: settings.authHeader, token: config.token, ...options, log: events });
          channel.configure(options);
          const main = defaultPet(config);
          channel.setMainPlace(main ? petPlaceKey(main, key) : undefined);
          nextChannels.set(name, { token: connection, channel });
          results.set(key, { channel });
          break;
        }
        case "telegram-dm":
        case "telegram-group":
        case "telegram-plain-group":
        case "telegram-private": {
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
          const lock = channelBotKey(config.kind, token);
          // Who the bot's poller is, as the lock names it: read live (the bot kept while its workspace or channel changes).
          if (!nextNames.has(token)) nextNames.set(token, `workspace ${house.name}'s channel ${channelName(knownChannelKinds(), config)}`);
          const reader = { kind: "channel" as const, words: () => names.get(token) ?? "a channel of this Household" };
          const bot = nextBots.get(token) ?? bots.get(token) ?? new TelegramBot({
            name: `workspace ${house.name}`, token, state, log: events, apiBase: telegramApi,
            ...(reservations && lock ? { hold: (signal: AbortSignal, waiting: (holder: string) => void) => reservations.hold(lock, reader, signal, waiting) } : {}),
          });
          nextBots.set(token, bot);
          const before = channels.get(name);
          // One channel per kind and chat in a house (the config's rule), so a chat is one bot's once.
          const channel = before?.token === token ? before.channel : new TelegramChannel(bot, Number(config.chat), `workspace ${house.name} ${channelName(knownChannelKinds(), config)}`, config.kind === "telegram-group" ? "group" : config.kind === "telegram-plain-group" ? "group-chat" : config.kind === "telegram-dm" ? "dm" : "private");
          const primary = house.pets.filter(pet => config.pets.includes(pet.name) && profileOf(pet).listedInChannel);
          (channel as TelegramChannel).setSoloPlace(primary.length === 1 ? petPlaceKey(primary[0]!.name, key) : undefined);
          (channel as TelegramChannel).setForwardGeneral(config.forwardGeneral === true);
          nextChannels.set(name, { token, channel });
          results.set(key, { channel });
          break;
        }
        // A kind this build lists but opens no channel of here: nothing to open.
        default: refuse(unavailableWords({ ...config, unavailable: { cause: "kind" } }));
      }
    }
    for (const house of houses) if (!opened.has(house.name)) opened.set(house.name, new Map());
    names = nextNames;
    slackBots = nextSlackBots;
    listeners = nextListeners;
    [channels, bots, held, logged] = [nextChannels, nextBots, nextHeld, nextLogged];
    return opened;
  };
}
