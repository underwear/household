import { profileOf } from "../core/agent-profile";
import type { Channel, InboundMessage, Place, SeenChat, SenderRef } from "../core/channel";
import { PLAIN_REPLY_FORMAT, audienceOf, defaultPet, channelKey, channelName, channelsOf, inboxKey, topicPlaceKey, parsePlaceKey, petPlaceKey, platformOf, type ChannelConfig } from "../core/channels";
import { HouseholdError } from "../core/errors";
import type { HeaderChannel, Trust } from "../core/header";
import type { Opened } from "../core/messenger";
import { petPlace, trustOf, type House, type Pet } from "../core/household";
import { expectId } from "../core/ids";
import type { PostLook } from "../core/message";
import type { EventLog } from "../infra/event-log";
import type { ChannelRecords, ChatIds, KeyValueStore } from "../infra/sqlite-store";
import { unavailableWords, withBuiltinChannels } from "./channels";
import { channelBotKey, implicitOwners, knownChannelKinds, knownPlatforms, ownerValid, type ChannelKinds, type Platforms } from "./kinds";
import { recorded } from "./recorded-channel";

export type { Opened } from "../core/messenger";

/**
 * The channels the houses' configs list, by house and channel key (`channelKey`), asked on every reload: a
 * channel that has not changed since the last call is the same instance (it goes on as it is); a new instance
 * is a channel to start (the one it replaces, if any, stops).
 */
export type OpenChannels = (houses: House[]) => Map<string, Map<string, Opened>>;

interface Line {
  house: House;
  /** The house's open channels, by key. */
  channels: Map<string, Channel>;
  /** Why the others the config lists are not open, by key. */
  problems: Map<string, string>;
}

/** Somewhere in a house's chat: a place in one of its channels (by key), and the channel if open. */
export interface Spot {
  key: string;
  channel?: Channel;
  place: Place;
}

/**
 * Where a pet's words go when they name no channel: its spot, or why there is none to take (`problem`: it was
 * last written to in a channel that is not open now, or that it has left; never another channel instead).
 * Neither for a pet in no channel.
 */
export type Target = { spot: Spot; problem?: undefined } | { spot?: undefined; problem?: string };

/** How many posts' first looks are kept for Chat to record (`initialLook`): the newest; one nobody records expires. */
const INITIAL_LOOKS = 1000;
/** A post's key among the first looks (`ChatChannels.initial`): its workspace, its channel's key, its ref. */
const lookKey = (house: string, channel: string, ref: string) => JSON.stringify([house, channel, ref]);

/** The kind a channel key (`channelKey`: its kind, then its chat) names; empty for what is no key. */
const kindOfKey = (key: string) => (key.includes(":") ? key.slice(0, key.indexOf(":")) : "");
/** Whether a channel key is a built-in channel's (the web chat's). */
const builtinKey = (key: string) => knownChannelKinds().get(kindOfKey(key))?.builtin === true;

/** Why a paused workspace's channel is not open (`setHouses`' `held`). */
const HELD_CHANNEL = "not open while its workspace is paused";

/** Where a pet was last written to: persisted across daemon restarts. */
const lastPlaceKey = (house: string, pet: string) => `chat.last-place.${house}/${pet}`;

/** Configured channel connections and pet addressing; conversation state stays in Chat. */
export class ChatChannels {
  private readonly lines = new Map<string, Line>();
  /**
   * Each opened channel's recording wrapper (`recorded`), made once for its workspace and key: the same object on every
   * reload while the channel goes on, so whatever is keyed by the channel (`accepts`, live spots) keeps finding it.
   */
  private readonly wrappers = new WeakMap<Channel, Map<string, Channel>>();
  /**
   * Posts' first looks until Chat records them (`initialLook`), by `house`, channel key and ref (a ref is its channel's
   * own, D11); the newest INITIAL_LOOKS.
   */
  private readonly initial = new Map<string, PostLook>();

  constructor(
    private readonly open: OpenChannels,
    private readonly events: EventLog,
    private readonly records: ChatIds & KeyValueStore & Pick<ChannelRecords, "setLook">,
    private readonly stopWaitMs: number,
    /** The kinds and platforms known now (core's and the plugins' on): what trust and a channel's words are read by. */
    private readonly known: { kinds(): ChannelKinds; platforms(): Platforms; needs?(kind: string): { id: string; label: string; failed?: boolean; problem?: string } | undefined } = { kinds: knownChannelKinds, platforms: knownPlatforms },
  ) {}

  /**
   * The channel `opened` for `house`'s channel `key` as Chat uses it: its recording wrapper, the same one each time.
   * The wrapper records looks for that workspace and channel only: what it changes is that channel's post, never
   * another channel's under the same ref (D11).
   */
  private wrapped(house: string, key: string, opened: Channel): Channel {
    const scope = JSON.stringify([house, key]);
    const made = this.wrappers.get(opened) ?? this.wrappers.set(opened, new Map()).get(opened)!;
    const known = made.get(scope);
    if (known) return known;
    const wrapper = recorded(opened, (ref, change) => this.recordLook(house, key, ref, change), {
      put: (ref, look) => {
        const at = lookKey(house, key, ref);
        this.initial.delete(at);
        this.initial.set(at, look);
        if (this.initial.size > INITIAL_LOOKS) this.initial.delete(this.initial.keys().next().value!);
      },
    });
    made.set(scope, wrapper);
    return wrapper;
  }

  /**
   * A post's look changed: recorded (on channel `key`'s post), or logged when it cannot be. Never throws. The log names
   * the failure's class only: an error's message may quote what it was about (a parser quotes its input), and a look
   * holds a post's text.
   */
  private recordLook(house: string, key: string, ref: string, change: Partial<PostLook>): void {
    try {
      this.records.setLook(house, ref, change, this.records.channelId(house, key));
    } catch (error) {
      this.events.error(`workspace ${house}: how a post shows was not recorded (${error instanceof Error ? error.name : typeof error})`);
    }
  }

  /** How the post of `refs` (just posted through `house`'s channel `channel`, its key) first shows, taken: none when not known. */
  initialLook(house: string, channel: string, refs: readonly string[]): PostLook {
    for (const ref of refs) {
      const key = lookKey(house, channel, ref);
      const look = this.initial.get(key);
      if (look === undefined) continue;
      this.initial.delete(key);
      return look;
    }
    return {};
  }

  house(name: string): House | undefined {
    return this.lines.get(name)?.house;
  }

  /** A receiver from a replaced channel must not deliver late updates. */
  accepts(house: string, key: string, channel: Channel): boolean {
    return this.lines.get(house)?.channels.get(key) === channel;
  }

  /** The live status remains valid only while its channel and pet placement do. */
  livePlace(house: string, pet: string, place: string): { channel?: Channel; placed: boolean } {
    const line = this.lines.get(house);
    const at = parsePlaceKey(place);
    const config = at && line?.house.channels.find((candidate) => channelKey(candidate) === at.channel);
    const placed = (!at?.topic || this.canUseTopics(house, pet, at.channel)) && config !== undefined && config.pets.includes(pet) && line!.house.pets.some(({ name }) => name === pet);
    return { channel: at && line?.channels.get(at.channel), placed };
  }

  /**
   * A bot being deleted leaves the house's channels at once, as far as routing goes (the channels stay open; the next
   * `setHouses` follows the config again): nothing written to it from now on is queued for it.
   */
  withdraw(house: string, pet: string): void {
    const line = this.lines.get(house);
    if (!line?.house.pets.some(({ name }) => name === pet)) return;
    line.house = { ...line.house, pets: line.house.pets.filter(({ name }) => name !== pet), channels: line.house.channels.map((channel) => ({ ...channel, pets: channel.pets.filter((name) => name !== pet), ...(channel.default === pet ? { default: undefined } : {}) })) };
  }

  /** A deleted bot's last place goes: a bot made again under its name answers where it is first written to. */
  forgetLast(house: string, pet: string): void {
    this.records.delete(lastPlaceKey(house, pet));
  }

  /** Remember where a delivered message came (an inbox's delivered to the pet's own place): for the reply path's topic rule only (`topicTarget`). */
  rememberLast(house: string, pet: string, spot: Spot): void {
    this.records.set(lastPlaceKey(house, pet), spot.place.id);
  }

  async stop(): Promise<void> {
    await Promise.all([...this.lines.values()].flatMap((line) => [...line.channels.values()].map((channel) => channel.stop())));
    this.lines.clear();
  }

  /**
   * Follows the config (at the start and on every reload): houses, pets (their places renamed with their emoji and
   * title), people, who is placed in which channel, and the channels themselves. A channel the config no longer lists stops, one it lists anew opens and starts, one
   * whose connection changed (another bot) is reopened; the rest go on as they are. A channel that cannot open (its
   * bot secret missing) is retried on the next call. Resolves once the channels that go have stopped and the new
   * ones started (stopped first: a bot that moves to another channel is never polled twice).
   */
  async setHouses(
    houses: House[],
    receive: (house: string, key: string, channel: Channel, message: InboundMessage) => Promise<string | void>,
    disconnect: (channels: Channel[]) => Promise<void>,
    /**
     * The workspaces whose channels are held back (paused): each keeps its channels as configured (its bots' places and
     * last places in them stay), but only its built-in web chat opens; the others are not open, and say why (`problem`).
     */
    held: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    // Every house has the built-in channels (the web chat) besides what its config lists: added here only, so all of
    // Chat sees them and nothing else does.
    houses = houses.map(withBuiltinChannels);
    // A paused workspace opens only its built-in web chat (`held`). A channel this build cannot read as the config has it
    // (`ChannelConfig.unavailable`: its kind unknown, its fields refused) opens nothing, whoever opens channels: it stays
    // in the house (its places, its last place kept), closed.
    const opened = this.open(houses.map((house) => ({ ...house, channels: house.channels.filter((channel) => (held.has(house.name) ? builtinKey(channelKey(channel)) : !channel.unavailable)) })));
    const wanted = new Set(houses.map((house) => house.name));
    const stopping: Channel[] = [];
    const starting: { house: string; key: string; channel: Channel }[] = [];
    for (const [name, line] of this.lines) {
      if (wanted.has(name)) continue;
      this.lines.delete(name);
      stopping.push(...line.channels.values());
    }
    for (const house of houses) {
      this.mintChannels(house);
      const before = this.lines.get(house.name)?.channels ?? new Map<string, Channel>();
      const said = this.lines.get(house.name)?.problems;
      const line: Line = { house, channels: new Map(), problems: new Map() };
      for (const config of house.channels) {
        if (!config.unavailable) continue;
        const key = channelKey(config), problem = unavailableWords(config, (kind) => this.known.needs?.(kind));
        line.problems.set(key, problem);
        // Said once, as it becomes so: a reload that finds it the same says nothing new. One of a kind this build doesn't
        // have is kept as written and stops nothing (a warning); one whose settings its kind refuses pauses its workspace.
        if (said?.get(key) !== problem) this.events[config.unavailable.cause === "kind" ? "warn" : "error"](`workspace ${house.name}, channel ${channelName(this.known.kinds(), config)}: ${problem}`);
      }
      for (const [key, opening] of opened.get(house.name) ?? []) {
        if (opening.problem !== undefined) {
          line.problems.set(key, opening.problem);
          continue;
        }
        // Chat sees only the recording wrapper: in this map, in the receiver, and so in whatever it keys by channel.
        const channel = this.wrapped(house.name, key, opening.channel);
        line.channels.set(key, channel);
        if (before.get(key) !== channel) starting.push({ house: house.name, key, channel });
      }
      // One this build cannot read says that (its own words, set above), paused or not.
      if (held.has(house.name)) for (const channel of house.channels) if (!builtinKey(channelKey(channel)) && !channel.unavailable) line.problems.set(channelKey(channel), HELD_CHANNEL);
      const gone = [...before].filter(([key, channel]) => line.channels.get(key) !== channel).map(([, channel]) => channel);
      stopping.push(...gone);
      this.lines.set(house.name, line);
      this.forgetGoneChannels(house);
    }
    // End conversations on the old channels before any of their connections stop.
    await disconnect(stopping);
    await Promise.all(stopping.map((channel) => this.stopChannel(channel)));
    for (const { house, key, channel } of starting) channel.start((message) => receive(house, key, channel, message));
    this.retitle();
  }

  /**
   * Every pet's place in every open channel, under its title now: a channel renames a place it shows under another
   * (the pet's emoji or title changed), in the background (a reload does not wait on Telegram).
   */
  private retitle(): void {
    for (const { house, channels } of this.lines.values()) {
      for (const config of house.channels) {
        const key = channelKey(config);
        const channel = channels.get(key);
        if (!channel) continue;
        for (const pet of house.pets.filter(({ name }) => config.pets.includes(name))) {
          if (pet.chatPlace) continue; // A shared place belongs to its original pet: never rename it.
          const place = this.placeOf(pet, key);
          channel.retitle(place).catch((error) => this.events.error(`a place was not renamed: ${(error as Error).message}`));
          channel.ensurePlace?.(place).catch((error) => this.events.error(`a place was not created for ${house.name}/${pet.name}: ${(error as Error).message}`));
        }
      }
    }
  }

  /** Stops a channel that goes, waiting for it `stopWaitMs` at most (then logged): a reload is never held for long. */
  private async stopChannel(channel: Channel): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), this.stopWaitMs)));
    const stopped = channel.stop().then(
      () => "stopped" as const,
      (error) => void this.events.error(`a channel did not stop cleanly: ${(error as Error).message}`),
    );
    if ((await Promise.race([stopped, late])) === "late") {
      this.events.error(`a channel did not stop within ${this.stopWaitMs / 1000} s (still handling an update?): going on without it`);
    }
    clearTimeout(timer);
  }

  /**
   * Where the house's pets were last written to, when that channel is no longer the house's (gone from its config):
   * forgotten (the first channel they are in takes over). One that is only closed is still the house's, and keeps them:
   * unavailable (its kind unknown, its fields refused), its workspace paused, or not opening now.
   */
  private forgetGoneChannels(house: House): void {
    const listed = new Set(house.channels.map(channelKey));
    for (const { name } of house.pets) {
      const at = parsePlaceKey(this.records.get(lastPlaceKey(house.name, name)));
      if (at && !listed.has(at.channel)) this.records.delete(lastPlaceKey(house.name, name));
    }
  }

  /** Why the house's channel (by key) does not receive: it could not open, or it waits for its bot's other reader to stop. */
  problem(house: string, key: string): string | undefined {
    const line = this.lines.get(house);
    return line?.problems.get(key) ?? line?.channels.get(key)?.readerProblem?.();
  }

  /**
   * What the house's channels on `bot` (`channelBotKey`) see, as its connection receives it: each chat once, newest
   * first, and whether one of them is open. Undefined when the house as applied has no channel on that bot.
   */
  seenChats(house: string, bot: string): { chats: SeenChat[]; running: boolean } | undefined {
    const line = this.lines.get(house);
    const on = line?.house.channels.filter((config) => !builtinKey(channelKey(config)) && channelBotKey(this.known, config.kind, config.token) === bot) ?? [];
    if (!line || on.length === 0) return undefined;
    const chats = new Map<string, SeenChat>();
    const open = on.flatMap((config) => line.channels.get(channelKey(config)) ?? []);
    for (const channel of open) for (const chat of channel.seenChats?.() ?? []) if (!chats.has(chat.id)) chats.set(chat.id, chat);
    return { chats: [...chats.values()].sort((a, b) => b.at - a.at), running: open.some((channel) => channel.readerProblem?.() === undefined) };
  }

  /** Household's ids of the house's channels, minted in config order the first time a channel is seen. */
  private mintChannels(house: House): void {
    for (const channel of house.channels) this.records.channelId(house.name, channelKey(channel));
  }

  /**
   * A channel of the house as a header shows it: Household's id of it, its kind, name and audience, and `meta`,
   * the channel's facts that are context (as it split them).
   */
  headerChannel(house: string, config: ChannelConfig, meta?: HeaderChannel["meta"]): HeaderChannel {
    return {
      id: this.records.channelId(house, channelKey(config)),
      kind: config.kind,
      name: channelName(this.known.kinds(), config),
      audience: audienceOf(this.known.kinds(), config.kind),
      replyFormat: this.known.kinds().get(config.kind)?.replyFormat ?? PLAIN_REPLY_FORMAT,
      ...(meta ? { meta } : {}),
    };
  }

  /** Public place addresses retain the existing key shape, replacing vendor channel keys with Household ids. */
  publicPlace(house: string, place: Place): Place {
    const at = parsePlaceKey(place.id)!;
    return { ...place, id: at.topic ? topicPlaceKey(at.topic, this.records.channelId(house, at.channel)) : at.pet ? petPlaceKey(at.pet, this.records.channelId(house, at.channel)) : inboxKey(this.records.channelId(house, at.channel)) };
  }

  canUseTopics(house: string, pet: string, key: string): boolean {
    const configured = this.house(house);
    const bot = configured?.pets.find(p => p.name === pet);
    const channel = configured?.channels.find(c => channelKey(c) === key);
    return !!bot && profileOf(bot).listedInChannel && !!channel && !builtinKey(key) && channel.pets.includes(pet) && defaultPet(channel) === pet;
  }

  chosenPlace(house: string, pet: string, id: string): Spot {
    const at = parsePlaceKey(id);
    const key = at && this.records.channelKeyOf(house, at.channel);
    const { found, spots } = this.spotsOf(house, pet);
    const own = spots.find(spot => spot.key === key);
    if (!found || !at || !key || !own) throw new HouseholdError("Unknown or inaccessible place; use places to list your destinations");
    if (at.topic) {
      if (!this.canUseTopics(house, pet, key)) throw new HouseholdError("Only the channel default bot can access topics");
      const place = own.channel?.listPlaces?.().find(place => place.id === topicPlaceKey(at.topic!, key));
      if (!place) throw new HouseholdError("Unknown or unavailable topic; use places to list your destinations");
      return { ...own, place };
    }
    const actual = at.pet ? petPlaceKey(at.pet, key) : inboxKey(key);
    if (actual === own.place.id) return own;
    // A built-in channel (the web chat) has no inbox: each agent talks in its own place only.
    if (!at.pet && builtinKey(key)) throw new HouseholdError("The web chat has no shared place: use your own place there (see places)");
    if (!at.pet) return { ...own, place: this.inbox(key, own.channel) };
    const other = this.house(house)?.pets.find(p => p.name === at.pet);
    // A helper's place: its parent may post there, but never in a built-in channel, where every agent's place is its own.
    if (other && profileOf(other).parent === pet && !builtinKey(key)) {
      const destination = this.spotsOf(house, other.name).spots.find(spot => spot.key === key);
      if (destination) return destination;
    }
    throw new HouseholdError("That place belongs to another bot; use places to list your destinations");
  }

  /** The channel of the house by its key, as configured (a built-in one too); undefined when the house has none such. */
  configOf(house: string, key: string): ChannelConfig | undefined {
    return this.lines.get(house)?.house.channels.find((config) => channelKey(config) === key);
  }

  /** Whether the house's channel `key` is a built-in one (the web chat): every agent's own place, no inbox, no shared place. */
  isBuiltin(house: string, key: string): boolean {
    return this.configOf(house, key) !== undefined && builtinKey(key);
  }

  placeOf(pet: Pet, key: string): Place {
    const shared = parsePlaceKey(pet.chatPlace);
    // A built-in channel's places are every agent's own: a helper never shares its parent's there.
    return shared?.channel === key && !builtinKey(key)
      ? { ...petPlace(pet, pet.chatPlace!), kind: shared.topic ? "topic" : shared.pet ? "pet-thread" : "house-inbox" }
      : petPlace(pet, petPlaceKey(pet.name, key));
  }

  /**
   * The pet's place in the channel it named (to reply, to react): Household's id of a channel it is placed in now.
   * Throws, saying what to use instead, when not (no such channel, one the pet is not in or has left): never a
   * fallback to another.
   */
  chosen(house: string, spots: Spot[], channel: string): Spot {
    expectId("channel", channel);
    const key = this.records.channelKeyOf(house, channel);
    const spot = key === undefined ? undefined : spots.find((candidate) => candidate.key === key);
    if (spot) return spot;
    const yours = spots.map((candidate) => this.records.channelId(house, candidate.key)).join(", ") || "none";
    const what = key === undefined ? `there is no channel ${channel} in your workspace` : `${channel} is not one of your channels`;
    throw new HouseholdError(`${what} (yours: ${yours}): use one of them, or leave channel out`);
  }

  /**
   * The pet's place in the channel a message came through (from its place): that channel only, never another; a
   * problem when the pet has left it or it is not open.
   */
  spotOfMessage(house: string, pet: string, place: string): Target {
    const at = this.spotAt(house, place);
    const spot = at && this.spotsOf(house, pet).spots.find((candidate) => candidate.key === at.key);
    if (!at) return {};
    if (!spot) return { problem: `${pet} is no longer in channel ${this.records.channelId(house, at.key)}, which the message came through` };
    if (parsePlaceKey(place)?.topic && !this.canUseTopics(house, pet, at.key)) return { problem: "Only the channel default bot can access topics" };
    if (parsePlaceKey(place)?.topic && spot.channel) {
      const topic = spot.channel.listPlaces?.().find(p => p.id === place);
      return topic ? { spot: { ...spot, place: topic } } : { problem: "The message's topic is no longer available" };
    }
    return spot.channel ? { spot } : { problem: `channel ${this.records.channelId(house, at.key)}, which the message came through, is not open now` };
  }

  /** The pet, and its place in each channel of the house it is placed in (in config order); none for a pet the house does not have. */
  spotsOf(house: string, pet: string): { found?: Pet; spots: Spot[] } {
    const line = this.lines.get(house);
    const found = line?.house.pets.find((candidate) => candidate.name === pet);
    if (!line || !found) return { spots: [] };
    const spots = channelsOf(line.house, pet).map((config) => {
      const key = channelKey(config);
      return { key, channel: line.channels.get(key), place: this.placeOf(found, key) };
    });
    return { found, spots: spots.filter(spot => spot.place.kind !== "topic" || this.canUseTopics(house, pet, spot.key)) };
  }

  /**
   * Where the pet's words go when they name no place and its turn has none, when it was last written to in a topic (a
   * forum's shared one, the channel default bot's): that topic, or a problem when it is gone. The last place is kept
   * for this rule only: Household's own posts never follow it (`Chat.household`).
   */
  topicTarget(house: string, pet: string): Target | undefined {
    const last = this.records.get(lastPlaceKey(house, pet));
    return parsePlaceKey(last)?.topic ? this.spotOfMessage(house, pet, last!) : undefined;
  }

  /** The channel a place of the house is in: its key, and the channel if open. */
  spotAt(house: string, place: string): Omit<Spot, "place"> | undefined {
    const line = this.lines.get(house);
    const at = parsePlaceKey(place);
    if (!line || !at) return undefined;
    return { key: at.channel, channel: line.channels.get(at.channel) };
  }

  /** A channel's inbox (its General), by its key. */
  inbox(key: string, channel: Channel | undefined): Place {
    return { id: inboxKey(key), kind: "house-inbox", title: channel?.inbox ?? "inbox" };
  }

  /**
   * How far Household trusts a sender who wrote through channel `via` (its key): one of the house's owners, as one of
   * its open channels knows them, or a guest. Only the channels on `via`'s platform are asked, and only of the owners
   * on that platform: a messenger's word on who someone is never reaches another messenger's senders, however loosely
   * it tells its own apart. An owner every house has without config (`implicitOwners`: the web chat's admin) counts
   * only when `via` is a built-in channel of their platform: another channel's sender who goes by the same handle is a
   * guest.
   */
  trust(house: string, ref: SenderRef, via: string): Trust {
    const line = this.lines.get(house);
    if (!line) return "guest";
    // The platform of the channel the message came through, by its key (a channel since removed keeps its kind there);
    // none for a kind this build does not know: then no one is an owner (it fails closed).
    const platform = platformOf(this.known.kinds(), kindOfKey(via));
    // An owner is told apart by the open channels of their platform, each in its own terms; built-in channels know only their implicit owner.
    // One on a platform this build does not have is no one's: never matched (it fails closed).
    // An owner whose platform's check throws (a plugin's code), or a channel whose answer does, matches nobody.
    const spec = platform === undefined ? undefined : this.known.platforms().get(platform);
    const isSender = (channel: Channel | undefined, id: string) => { try { return channel?.isSender(ref, id) === true; } catch { return false; } };
    if (platform !== undefined && spec && trustOf(line.house.people, (owner) => owner.platform === platform && this.known.platforms().has(owner.platform) && ownerValid(spec, owner.id) !== undefined &&
      line.house.channels.some((config) => !builtinKey(channelKey(config)) && platformOf(this.known.kinds(), config.kind) === platform && isSender(line.channels.get(channelKey(config)), owner.id)),
    ) === "owner") return "owner";
    const through = builtinKey(via) ? line.house.channels.find((config) => channelKey(config) === via) : undefined;
    const channel = through && line.channels.get(via);
    if (!through || !channel) return "guest";
    return implicitOwners(this.known.platforms()).some((owner) => owner.platform === platform && channel.isSender(ref, owner.id)) ? "owner" : "guest";
  }
}
