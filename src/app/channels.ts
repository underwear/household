import { profileOf, roleOf } from "../core/agent-profile";
import { WEB_CHAT, WebChannel, webChat } from "../channel-adapters/web";
import type { Channel } from "../core/channel";
import { channelKey, channelName, defaultPet, petPlaceKey, shownKind, type ChannelConfig, type ChannelKinds } from "../core/channels";
import type { MessengerContribution, Opened, WantedChannel } from "../core/messenger";
import { fieldIssueWords } from "../core/workspace-problems";
import type { House, Pet } from "../core/household";
import type { EventLog } from "../infra/event-log";
import type { OpenChannels } from "./chat";
import { knownChannelKinds } from "./kinds";
import { notWorking } from "../core/plugin-manifest";

export interface ChannelDeps {
  events: EventLog;
  /** The daemon's own listening ports (its web UI, its agent API, its gateway's): no channel of any messenger takes one. */
  reservedPorts?: () => Iterable<number>;
  /**
   * Messengers besides core's, by the kinds they open (a plugin's), asked on every call, each the same object from call
   * to call (what it opened is held as its own); a kind core's own messengers open stays theirs. None: core's only.
   */
  messengers?: () => ReadonlyMap<string, MessengerContribution>;
  /** The plugin a kind no one knows now needs (installed, off or failed): what its unavailable channels are said with. */
  needs?: (kind: string) => { id: string; label: string; failed?: boolean; problem?: string } | undefined;
  /** The kinds known now (the live registry's: a plugin's while it is on), what a channel is named by in the log; core's when absent. */
  kinds?: () => ChannelKinds;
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
export function unavailableWords(config: Pick<ChannelConfig, "kind" | "unavailable">, needs?: (kind: string) => { id: string; label: string; failed?: boolean; problem?: string } | undefined): string {
  if (config.unavailable?.cause === "fields") return `its settings are not ones its kind takes (${config.unavailable.issues.map(fieldIssueWords).join("; ")}); its workspace is paused until they are fixed`;
  if (config.unavailable?.cause === "plugin") return `unavailable: plugin ${config.unavailable.plugin} couldn't read its settings${config.unavailable.ref ? ` (ref ${config.unavailable.ref})` : ""}; it stays in the config as it is, its history kept, and opens once the plugin reads them again (\`house plugin ls\` says why)`;
  // A kind of a plugin installed but not on (off, or failed): said by the plugin, and what brings it back.
  const plugin = needs?.(config.kind);
  if (plugin) return `unavailable: it needs plugin ${plugin.label}, which is ${plugin.failed ? notWorking(plugin.problem) : `off (Settings → Plugins, or \`house plugin enable ${plugin.id}\`)`}; it stays in the config as it is, its history kept, and opens once the plugin is on`;
  return `this Household has no messenger for its kind '${shownKind(config.kind)}' (one removed, or the config is from a newer Household): it is unavailable and stays in the config as it is, its history kept`;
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
 * of its kind (`MessengerContribution`): core's own (the web chat's), then those `messengers` gives (the plugins' on:
 * Telegram's, Slack's, the HTTP endpoints'). Each messenger is asked once per call, of all its kinds' channels (none, too: it lets go
 * of what it held), and says of each the channel or why it cannot open; a channel whose connection is what it was (its
 * house, kind, chat and bot token) is the same instance as before; one that is new or changed (another bot, its token
 * rotated) is a new one, not started. A channel this build cannot read (`ChannelConfig.unavailable`: its kind unknown,
 * its fields refused) reaches no messenger and holds no bot: it opens nothing. Each problem is logged when it is new.
 * A messenger answers only for what it was asked: what it gives for any other channel (core's own among them) is
 * ignored, and said; an instance it gives that is another channel's (given for another one now, or held by another
 * messenger or another workspace) opens nothing; one that throws leaves its channels closed, and the rest open.
 */
export function openChannels({ events, reservedPorts, messengers, needs, kinds = knownChannelKinds }: ChannelDeps): OpenChannels {
  const core = new Map<string, MessengerContribution>([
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
      if (logged.get(id) !== result.problem) events.error(`workspace ${house.name}, channel ${channelName(kinds(), config)}: ${result.problem}; no chat there until a reload finds it fixed`);
    }
    for (const house of houses) if (!opened.has(house.name)) opened.set(house.name, new Map());
    logged = nextLogged;
    strays = nextStrays;
    return opened;
  };
}
