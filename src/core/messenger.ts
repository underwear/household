import type { ZodType } from "zod";
import type { Channel } from "./channel";
import type { ChannelConfig, ChannelKindSpec, FieldCheck, PlatformSpec } from "./channels";
import type { House } from "./household";

/*
 * The messenger seam: what a messenger is (its platforms and kinds, described once and statically) and what it does on
 * every reload (it opens the channels of its kinds the config wants). Core's messengers are wired so in the app's
 * registries (`app/kinds.ts`, `app/channels.ts`); a plugin's will be the same shapes (`describe(lib)` and `activate`).
 * Unstable: it changes with any minor version until it is frozen with Telegram's move.
 */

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
 * and its kinds of channel, each on one of those platforms. @unstable
 */
export interface MessengerDescription {
  platforms: PlatformSpec[];
  kinds: MessengerKind[];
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
  bots: readonly { name: string; title: string }[];
  owners: readonly { platform: string; id: string }[];
}

/** A channel the config wants open, as a plugin's messenger is asked of it: `WantedChannel` with its workspace narrowed. */
export interface PluginWantedChannel {
  id: string;
  house: MessengerHouse;
  key: string;
  /** The channel's own config (a copy): its kind, chat, bots, own fields and its own token, and no other channel's. */
  config: ChannelConfig;
  mainPlace?: string;
}

/**
 * What a messenger does on every reload, for every channel of its kinds that the config wants and core can read (one
 * whose kind refuses its fields never reaches it). @unstable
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
