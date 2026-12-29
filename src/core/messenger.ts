import type { ZodType } from "zod";
import type { Channel } from "./channel";
import type { ChannelConfig, ChannelKindSpec, FieldCheck, PlatformSpec } from "./channels";
import type { House } from "./household";

/*
 * The messenger seam: what a messenger is (its platforms and kinds, described once and statically) and what it does on
 * every reload (it opens the channels of its kinds the config wants). Core's messengers are wired so in the app's
 * registries (`app/kinds.ts`, `app/channels.ts`); a plugin's are the same shapes (`describe(lib)` and `activate`).
 *
 * Frozen as `messenger@1` (p4-design.md §4.2): this seam, `Channel` (core/channel.ts) with its types, and the obligations
 * O1–O8 its contract suite checks (test/plugins/messenger-contract.ts). It changes only under the evolution rules:
 * 1. additive only: a new member is optional, core probes for it (`typeof channel.x === "function"`) and has a defined
 *    behaviour without it;
 * 2. never retyped or removed within the major version: a replacement is a new optional member, the old one deprecated
 *    for at least a minor version and removed only in `messenger@2`;
 * 3. a messenger tolerates an unknown `PlaceKind` (as `topic`, or refusing that place alone), unknown `InboundMessage`
 *    fields and unknown fields of its channels' `fields`;
 * 4. core tolerates an unknown kind of `InboundMessage` (dropped, said once per channel) and extra fields;
 * 5. a breaking change is `messenger@2`, said in a plugin's `engines` and in the release notes; a messenger that declares
 *    no contract is `messenger@1`, so a Household of `messenger@2` can refuse a plugin that declares none;
 * 6. the contract suite travels with it: a new obligation is a new test, never a silent rule.
 * `Channel.tools()` stays @unstable (channel tools, step 5): a local plugin offering it keeps a one-minor range.
 * Added under rule 1 (P4.2): the setup's `watchChats` (a plugin's counterpart of core's `chatWatchers`: how a kind with
 * `pickChat` lists the chats a bot no channel runs sees), and the messenger's `checks` (field checks given at activation,
 * which may ask the messenger's service, in place of the described ones while the plugin is on). Each is optional, and
 * core has a defined behaviour without it (no list of chats; the described checks).
 * Added under rule 1 (#165): `Choices.tag` and the `tag` of a press (`InboundMessage`'s choice), a card post's token a
 * messenger may carry in its buttons' press data and give back with a press. A messenger that ignores it works as
 * before (a card whose post's answer was lost then can't be answered in the chat, only resent or decided elsewhere).
 */

/** The version of the messenger contract this Household implements (p4-design.md §4.2, rule 5). */
export const MESSENGER_CONTRACT = "messenger@1";
export type MessengerContract = typeof MESSENGER_CONTRACT;

/** A channel of a house's config as opened: the channel, or why it cannot be (logged). */
export type Opened = { channel: Channel; problem?: undefined } | { channel?: undefined; problem: string };

/**
 * One kind a messenger describes: what it is (`spec`), how its channels' own fields read in household.yaml (`schema`,
 * as `ChannelKindSpec.schema`), and what checks a field's value a form gives, by field key (a bot token's).
 */
export interface MessengerKind {
  spec: ChannelKindSpec;
  schema: ZodType<Record<string, unknown>>;
  checks: Readonly<Record<string, FieldCheck>>;
}

/**
 * What a messenger is, without running anything (a plugin's `Described.messenger`): the platforms its people are on,
 * and its kinds of channel, each on one of those platforms.
 */
export interface MessengerDescription {
  platforms: PlatformSpec[];
  kinds: MessengerKind[];
  /**
   * The inbox source kinds the same plugin provides that read one of its bots themselves (`DescribedInboxSource
   * .messengerBot`): the field naming the bot, and the platform it is on (the plugin's one platform). How Household tells
   * that bot apart from its channels' (`<platform>:<bot>`, by the platform's `botOf`), while the plugin is on.
   */
  inboxBots?: readonly MessengerInboxBot[];
}

/** An inbox source kind that reads a messenger's bot: its kind, the field naming the bot, the bot's platform. */
export interface MessengerInboxBot {
  kind: string;
  field: string;
  platform: string;
}

/**
 * A plugin's description of its messenger as the registry takes it (`MessengerDescription`), its inbox source kinds that
 * read one of its bots with it (only for a messenger of one platform: the bot's).
 */
export function messengerDescription(described: { messenger?: { platforms: PlatformSpec[]; kinds: { spec: ChannelKindSpec; schema: unknown; checks?: Readonly<Record<string, FieldCheck>> }[] }; inboxSources?: readonly { kind: string; messengerBot?: string }[] }): MessengerDescription | undefined {
  const messenger = described.messenger;
  if (!messenger) return undefined;
  const platform = messenger.platforms.length === 1 ? messenger.platforms[0]!.platform : undefined;
  const inboxBots = platform === undefined ? [] : (described.inboxSources ?? []).flatMap((source) => (source.messengerBot ? [{ kind: source.kind, field: source.messengerBot, platform }] : []));
  return {
    platforms: messenger.platforms,
    kinds: messenger.kinds.map((kind) => ({ spec: kind.spec, schema: kind.schema as MessengerKind["schema"], checks: kind.checks ?? {} })),
    ...(inboxBots.length ? { inboxBots } : {}),
  };
}

/** A channel the config wants open, as its messenger is asked of it: its house, its key there, and its config. */
export interface WantedChannel {
  /** What names it in what `reconcile` gives back: `<house>/<key>`. */
  id: string;
  house: House;
  key: string;
  config: ChannelConfig;
  /** Its default bot's own place in it (`pet:<bot>@<key>`), where what comes in goes; undefined when no bot is on it. */
  mainPlace?: string;
}

/**
 * A workspace as a plugin's messenger is told it (§4: its own fields and the facts it needs, never the rest of the
 * config): its name, its switches, its bots, and its owners on the platforms the plugin provides. Nothing of its keys,
 * secrets, volumes or other channels.
 */
export interface MessengerHouse {
  name: string;
  features: Readonly<Record<string, boolean>>;
  /**
   * Its agents placed in channels, each with whether people see it as one of the channel's own bots
   * (`listedInChannel`: a bot) or as a helper speaking in its parent's place (a sideworker, a scout run).
   */
  bots: readonly { name: string; title: string; listedInChannel: boolean }[];
  owners: readonly { platform: string; id: string }[];
}

/** A channel the config wants open, as a plugin's messenger is asked of it: `WantedChannel` with its workspace narrowed. */
export interface PluginWantedChannel {
  id: string;
  house: MessengerHouse;
  key: string;
  /** The channel's name as people are told it (its own `name`, else its kind's label): for the plugin's log lines and words. */
  name: string;
  /** The channel's own config (a copy): its kind, chat, bots, own fields and its own token, and no other channel's. */
  config: ChannelConfig;
  mainPlace?: string;
}

/**
 * What a messenger does on every reload, for every channel of its kinds that the config wants and core can read (one
 * whose kind refuses its fields never reaches it).
 */
export interface MessengerContribution {
  /**
   * Opens `wanted` (all of its kinds' channels, every workspace's, in config order; none when there are none), by
   * `WantedChannel.id`: each the channel, or why it cannot open (core logs it, once). A channel whose connection is
   * what it was is the same instance as on the call before (it goes on as it is); a new instance is a channel to
   * start (the one it replaces stops); what it opened before and does not give back now is closed by core. Whatever
   * it holds for channels no longer wanted (a server, a bot's poller) it lets go here. `reserved`: the ports that are
   * Household's own, which no channel may listen on.
   */
  reconcile(wanted: readonly WantedChannel[], reserved: ReadonlySet<number>): ReadonlyMap<string, Opened>;
}

/** The kinds a description gives, each its spec with its schema: as the registry holds them. */
export const describedKinds = (description: MessengerDescription): ChannelKindSpec[] =>
  description.kinds.map(({ spec, schema }) => ({ ...spec, schema }));
