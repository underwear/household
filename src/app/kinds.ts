import { web, webChat } from "../channel-adapters/web";
import { channelName, type ChannelKinds, type ChannelKindSpec, type FieldCheck, type PlatformSpec } from "../core/channels";
import { describedKinds, type MessengerContribution, type MessengerDescription, type MessengerInboxBot } from "../core/messenger";
import { unknownFeatures } from "../core/house-features";
import { shownName } from "../core/names";
import type { House, Household, Owner } from "../core/household";
import type { MessengerBots } from "../core/workspace-problems";
import { beyondHost, petResources, type HostCapacity, type ResourceAllocation } from "../core/resources";
import { ConfigStore, type WriteGate } from "../infra/config-store";
import { hostCapacity } from "../infra/host";
import { agentCheck, harnessVariableClashes, reservedEnvOf, reservedVariableClashes, reservedVariableProblem, reservedVariableWarning, takenProviders, variableClashProblem, variableClashWarning, type HarnessMap } from "./agents";
import { notWorking } from "../core/plugin-manifest";

export type { ChannelKinds };
/** The platforms this build has, by name (a config may name any: `Owner.platform`). */
export type Platforms = ReadonlyMap<string, PlatformSpec>;

/**
 * The kinds of channel core knows, as their adapters describe them: the web chat's. A messenger plugin's come with what
 * it describes (`ChannelRegistry.attach`), as Telegram's, Slack's and the HTTP endpoint's do.
 */
const KINDS: ChannelKindSpec[] = [webChat];
/** Their platforms' descriptions (what an owner's id is), one per platform, from the platform's adapter package. */
const PLATFORM_SPECS: PlatformSpec[] = [web];

/** Exactly one description for every platform a kind is on: checked once, when the build starts. */
function registry(): { kinds: ChannelKinds; platforms: Platforms } {
  const platforms = new Map<string, PlatformSpec>();
  for (const spec of PLATFORM_SPECS) {
    if (platforms.has(spec.platform)) throw new Error(`two descriptions of platform '${spec.platform}'`);
    platforms.set(spec.platform, spec);
  }
  for (const kind of KINDS) if (!platforms.has(kind.platform)) throw new Error(`channel kind '${kind.kind}' is on platform '${kind.platform}', which has no description`);
  return { kinds: new Map(KINDS.map((kind) => [kind.kind, kind])), platforms };
}
const REGISTRY = registry();

export const knownChannelKinds = (): ChannelKinds => REGISTRY.kinds;
export const knownPlatforms = (): Platforms => REGISTRY.platforms;

/**
 * Core's kinds and platforms with `extra`'s (the plugins' on now): a plugin's never replaces one of core's. The plugins'
 * come first, in the order they are given (the bundled messengers' in their registry's order: Telegram's first), so what
 * the admin offers first (a new channel's kind, an owner's platform) stays what it was before they were plugins.
 */
function merged(extra: readonly MessengerDescription[]): { kinds: ChannelKinds; platforms: Platforms; inboxBots: ReadonlyMap<string, MessengerInboxBot> } {
  if (extra.length === 0) return { ...REGISTRY, inboxBots: NO_INBOX_BOTS };
  const kinds = new Map<string, ChannelKindSpec>(), platforms = new Map<string, PlatformSpec>(), inboxBots = new Map<string, MessengerInboxBot>();
  for (const description of extra) {
    for (const platform of description.platforms) if (!REGISTRY.platforms.has(platform.platform) && !platforms.has(platform.platform)) platforms.set(platform.platform, platform);
  }
  for (const [name, platform] of REGISTRY.platforms) platforms.set(name, platform);
  for (const description of extra) {
    for (const spec of describedKinds(description)) if (!REGISTRY.kinds.has(spec.kind) && !kinds.has(spec.kind) && platforms.has(spec.platform)) kinds.set(spec.kind, spec);
  }
  for (const [name, spec] of REGISTRY.kinds) kinds.set(name, spec);
  // An inbox kind's bot, on its plugin's platform (the first description of a kind counts, as for channel kinds).
  for (const description of extra) for (const each of description.inboxBots ?? []) if (!inboxBots.has(each.kind) && platforms.has(each.platform)) inboxBots.set(each.kind, each);
  return { kinds, platforms, inboxBots };
}
const NO_INBOX_BOTS: ReadonlyMap<string, MessengerInboxBot> = new Map();

/** A read-only map whose every read asks `current()`: one object, whatever it holds now. */
export function liveMap<V>(current: () => ReadonlyMap<string, V>): ReadonlyMap<string, V> {
  return {
    get size() { return current().size; },
    get: (key) => current().get(key),
    has: (key) => current().has(key),
    keys: () => current().keys(),
    values: () => current().values(),
    entries: () => current().entries(),
    forEach: (fn, self) => current().forEach((value, key) => fn.call(self, value, key, current())),
    [Symbol.iterator]: () => current()[Symbol.iterator](),
  };
}

/**
 * The kinds and platforms a running Household knows: core's, and those the plugins on describe (`attach`), as they are
 * at each call: a plugin turned off takes its own with it, so its channels read as of a kind unknown. One per daemon,
 * given to what parses the config (`ConfigStore`'s getter), to Chat (trust, audiences) and to `openChannels` (with the
 * plugins' messengers, each the same object from call to call).
 */
export class ChannelRegistry {
  private described: () => readonly MessengerDescription[] = () => [];
  private contributed: () => ReadonlyMap<string, MessengerContribution> = () => new Map();
  private refused: (kind: string) => string | undefined = () => undefined;
  private needed: (kind: string) => { id: string; label: string; failed?: boolean; problem?: string } | undefined = () => undefined;
  private active: () => ReadonlyMap<string, ReadonlyMap<string, FieldCheck>> = () => new Map();

  /** `coreChecks`: core's kinds' field checks (`channelChecks`); the plugins' come with what they describe. */
  constructor(private readonly coreChecks: ReadonlyMap<string, ReadonlyMap<string, FieldCheck>> = new Map()) {}

  /**
   * The plugins' descriptions and messengers from now on (the plugin host's), and why a kind no plugin on describes
   * is refused (`refusal`: the plugin it needs is off or failed).
   */
  attach(source: { described(): readonly MessengerDescription[]; messengers(): ReadonlyMap<string, MessengerContribution>; refusal?(kind: string): string | undefined; needs?(kind: string): { id: string; label: string; failed?: boolean; problem?: string } | undefined; checks?(): ReadonlyMap<string, ReadonlyMap<string, FieldCheck>> }): void {
    this.described = () => source.described();
    this.active = () => source.checks?.() ?? new Map();
    this.contributed = () => source.messengers();
    this.refused = (kind) => source.refusal?.(kind);
    this.needed = (kind) => source.needs?.(kind);
  }

  /**
   * The plugin a kind no one knows now is of, installed but not on (off, or failed): its id and label, for the words an
   * unavailable channel of it is said with (`unavailableWords`). Undefined for a kind known now, or no plugin's.
   */
  readonly needs = (kind: string): { id: string; label: string; failed?: boolean; problem?: string } | undefined => (this.kinds().has(kind) ? undefined : this.needed(kind));

  /**
   * Every kind's field checks: core's, and those the plugins on describe or give at activation (each runs as the
   * plugin's code, through `PluginHost.call`: the host wrapped it), by kind then by field key.
   */
  readonly checks = (): ReadonlyMap<string, ReadonlyMap<string, FieldCheck>> => {
    const extra = this.described();
    if (extra.length === 0) return this.coreChecks;
    const all = new Map(this.coreChecks);
    // A plugin's kind: what it described, each field's check replaced by the one its messenger gave at activation (one
    // that asks its service), while it is on.
    const active = this.active();
    for (const description of extra) for (const { spec, checks } of description.kinds) if (!all.has(spec.kind)) all.set(spec.kind, new Map([...Object.entries(checks), ...(active.get(spec.kind) ?? [])]));
    return all;
  };
  /** `checks()` as a map read at every use (the web routes'). */
  readonly liveChecks: ReadonlyMap<string, ReadonlyMap<string, FieldCheck>> = liveMap(() => this.checks());
  /** Why a channel of `kind` cannot be saved now, when a plugin that is off or failed is the one that provides it. */
  readonly refusal = (kind: string): string | undefined => (this.kinds().has(kind) ? undefined : this.refused(kind));
  readonly kinds = (): ChannelKinds => merged(this.described()).kinds;
  readonly platforms = (): Platforms => merged(this.described()).platforms;
  /**
   * The bot an inbox source reads itself (`inboxBotKey`), as the plugins on tell it: a kind of a messenger plugin that
   * names its bot (`MessengerDescription.inboxBots`), keyed as that plugin's channels are. Undefined for any other source,
   * and for one of a kind no plugin on provides (it reads nothing now).
   */
  readonly inboxBot = (source: { kind: string } & Record<string, unknown>): string | undefined => {
    const { platforms, inboxBots } = merged(this.described());
    return inboxBotKey(platforms, inboxBots, source);
  };
  /** `kinds()` as a map that reads it at every use: for what is handed one map once (the web routes). */
  readonly liveKinds: ChannelKinds = liveMap(() => this.kinds());
  /** `platforms()` likewise. */
  readonly livePlatforms: Platforms = liveMap(() => this.platforms());
  readonly messengers = (): ReadonlyMap<string, MessengerContribution> => this.contributed();
}

/**
 * household.yaml at `path`, its channels' own fields read by their kinds' adapters (this build's); a channel of a kind
 * it does not know is kept, unavailable. `check`: the app's check beyond the schema (`configCheck`), for what edits it.
 * `allocations`: what runs besides the configured bots (`agentAllocations`), for an edit's budget and name checks.
 * No secret or capability key may take a variable name the harnesses of this build keep (`reservedEnvOf`). `known`: how
 * bots are told apart, with those kinds (the registry they come from), for an inbox on a bot that already has a reader.
 */
export const householdConfig = (path: string, check?: (household: Household) => string[], allocations?: (house: string) => ResourceAllocation[], kinds: () => ChannelKinds = knownChannelKinds, prepare?: () => Promise<unknown>, gate?: WriteGate, known: KnownBots = CORE_KNOWN) => new ConfigStore(path, kinds, reservedEnvOf(), check, allocations, prepare, gate, messengerBots(known));

/**
 * What tells bots apart now: the kinds and platforms known (a running Household's registry, with the plugins' on, whose
 * `botOf` is the plugin's code, wrapped), or core's alone (`CORE_KNOWN`). A plugin's bot is known only while it is on.
 */
export interface KnownBots {
  kinds(): ChannelKinds;
  platforms(): Platforms;
  /** The bot an inbox source reads itself (`ChannelRegistry.inboxBot`); none: no inbox reads a bot (core's alone). */
  inboxBot?(source: { kind: string } & Record<string, unknown>): string | undefined;
}
/** The bot an inbox source reads as core alone tells it (no plugin on): only as told while its plugin is off. */
export const coreInboxBot = (source: { kind: string } & Record<string, unknown>): string | undefined => closedInboxBot(source);
/** Core's kinds and platforms alone (no plugin's): an inbox's bot only as told while its plugin is off. */
export const CORE_KNOWN: KnownBots = { kinds: knownChannelKinds, platforms: knownPlatforms, inboxBot: coreInboxBot };

/**
 * A bot as Household tells bots apart, `<platform>:<bot>`, from a credential of `platform` (its `botOf`, a plugin's
 * wrapped: one that fails tells nothing); undefined when it cannot tell.
 */
const botKey = (platforms: Platforms, platform: string | undefined, credential: string): string | undefined => {
  let bot: unknown;
  try { bot = platform === undefined ? undefined : platforms.get(platform)?.botOf?.(credential); } catch { bot = undefined; }
  return typeof bot === "string" && bot !== "" ? `${platform}:${bot}` : undefined;
};
/** The bot a channel of `kind` runs on `token` (`botKey`), by the kinds and platforms `known` has now. */
export const channelBotKey = (known: KnownBots, kind: string, token: string): string | undefined => botKey(known.platforms(), known.kinds().get(kind)?.platform, token);
/**
 * The bot an inbox source reads itself (its one reader), as the bot lock keys it, `<platform>:<bot>`: for a kind whose
 * plugin names the field holding its bot (`inboxBots`), that field's bot by the platform's `botOf` (wrapped), as the
 * plugin's channels name theirs. Undefined for a source that reads no messenger's bot, or of a kind no plugin on
 * provides.
 */
function inboxBotKey(platforms: Platforms, inboxBots: ReadonlyMap<string, MessengerInboxBot>, source: { kind: string } & Record<string, unknown>): string | undefined {
  const reads = inboxBots.get(source.kind);
  if (!reads) return closedInboxBot(source);
  const credential = source[reads.field];
  return typeof credential === "string" ? botKey(platforms, reads.platform, credential) : undefined;
}

/*
 * A Telegram bot while Telegram's plugin is off or missing (P4.2 review m1, kept by P5.7): a channel closed for it, and
 * an inbox of its kind, still hold their bot, keyed as the plugin keys it (`telegram:<the token's id>`), so an edit that
 * would give that bot a second reader is refused as it is with the plugin on, and nothing is granted it meanwhile. What
 * the plugin tells while it is on (its platform's `botOf`) is the same key. One whose fields its kind refused runs none.
 */
// plugin-ids: Telegram's channel kinds, weighed while its plugin is off (P4.2 review m1)
const CLOSED_TELEGRAM_KINDS: ReadonlySet<string> = new Set(["telegram-private", "telegram-dm", "telegram-group", "telegram-plain-group"]);
// plugin-ids: Telegram's inbox source kind, weighed while its plugin is off (core keeps its description, P5.6)
const CLOSED_TELEGRAM_INBOX = "telegram-bot";
// plugin-ids: keyed as the plugin's platform keys a bot (`telegram:<bot>`)
const closedTelegramBot = (token: string): string | undefined => { const id = /^([1-9]\d{0,19}):\S+$/.exec(token.trim())?.[1]; return id === undefined ? undefined : `telegram:${id}`; };
/** The bot of a channel this build cannot read now (its plugin off or missing), when it is a Telegram one (above). */
const closedChannelBot = (channel: { kind: string; token: string; unavailable?: { cause: string } }): string | undefined =>
  channel.unavailable && channel.unavailable.cause !== "fields" && CLOSED_TELEGRAM_KINDS.has(channel.kind) ? closedTelegramBot(channel.token) : undefined;
/** The bot of an inbox of a kind no plugin on provides, when it is Telegram's (above). */
const closedInboxBot = (source: { kind: string } & Record<string, unknown>): string | undefined =>
  source.kind === CLOSED_TELEGRAM_INBOX && typeof source.token === "string" ? closedTelegramBot(source.token) : undefined;
/** The label of the platform of a bot told apart while its plugin is off (above). */
// plugin-ids: Telegram's platform, by its label
const closedLabel = (bot: string): string | undefined => (bot.startsWith("telegram:") ? "Telegram" : undefined);

/** What in `houses` uses each bot (`channelBotKey`, `KnownBots.inboxBot`), in words: "workspace work's channel DM"; the first, by bot. */
export function botAssignments(houses: readonly House[], known: KnownBots = CORE_KNOWN): Map<string, string> {
  const used = new Map<string, string>();
  const kinds = known.kinds();
  for (const house of houses) {
    for (const channel of house.channels) {
      // One this build cannot read runs no bot now: its token is only what the file holds there. But a Telegram channel
      // closed while its plugin is off (or missing) holds its bot all the same (`closedChannelBot`).
      const bot = kinds.get(channel.kind)?.builtin ? undefined : channel.unavailable ? closedChannelBot(channel) : channelBotKey(known, channel.kind, channel.token);
      if (bot !== undefined && !used.has(bot)) used.set(bot, `workspace ${house.name}'s channel ${channelName(kinds, channel)}`);
    }
    for (const inbox of house.inboxes ?? []) {
      const bot = known.inboxBot?.(inbox.source as { kind: string } & Record<string, unknown>);
      if (bot !== undefined && !used.has(bot)) used.set(bot, `workspace ${house.name}'s inbox ${inbox.name}`);
    }
  }
  return used;
}

/**
 * Bots as `known` tells them apart, as core's config check weighs them (`MessengerBots`): a channel's by its kind's
 * platform, an inbox's by its kind's plugin (with the platform's label, for the words).
 */
export function messengerBots(known: KnownBots): MessengerBots {
  return {
    channel: (channel) => (known.kinds().get(channel.kind)?.builtin ? undefined : channel.unavailable ? closedChannelBot(channel) : channelBotKey(known, channel.kind, channel.token)),
    inbox: (source) => {
      const bot = known.inboxBot?.(source);
      const label = bot === undefined ? undefined : known.platforms().get(bot.slice(0, bot.indexOf(":")))?.label ?? closedLabel(bot);
      return bot === undefined || label === undefined ? undefined : { bot, label };
    },
  };
}

/** What in `houses` uses bot `bot`, in words (`botAssignments`); none: nothing. */
export const botUsedBy = (houses: readonly House[], bot: string, known: KnownBots = CORE_KNOWN): string | undefined => botAssignments(houses, known).get(bot);

/**
 * A bot serves one workspace, on one token, whatever kind of channel runs it: a channel on a bot another workspace's
 * channel runs, or on another token of a bot its own workspace runs, one line each (the later one). The same token
 * twice across workspaces is `botProblems`'s, a bot an inbox reads `inboxBotFindings`'s. Bots are told apart by
 * the kinds and platforms `known` has now: a plugin's, while it is on.
 */
export function botKeyProblems(houses: House[], known: KnownBots = CORE_KNOWN): string[] {
  const first = new Map<string, { house: string; token: string }>();
  const problems: string[] = [];
  for (const house of houses) {
    for (const channel of house.channels) {
      const key = channel.unavailable ? undefined : channelBotKey(known, channel.kind, channel.token);
      if (key === undefined) continue;
      const seen = first.get(key);
      if (!seen) first.set(key, { house: house.name, token: channel.token });
      // Named by its chat, never by its place in the list: a config edit is refused only for the problems it adds, so an
      // unrelated channel removed before it must not make an old problem read as a new one.
      else if (seen.house !== house.name && seen.token !== channel.token) problems.push(`workspace ${house.name}, channel of chat ${channel.chat}: the same bot as workspace ${seen.house}'s, and a bot serves one workspace`);
      else if (seen.house === house.name && seen.token !== channel.token) problems.push(`workspace ${house.name}, channel of chat ${channel.chat}: another token of a bot this workspace already runs: one token per bot`);
    }
  }
  return problems;
}

/**
 * The owners every workspace has without any config, one per platform that has one (`PlatformSpec.implicitOwner`: the
 * web chat's admin). Each is an owner only through a built-in channel of its platform (`ChatChannels.trust`).
 */
export const implicitOwners = (platforms: Platforms = knownPlatforms()): Owner[] =>
  [...platforms.values()].flatMap((spec) => (spec.implicitOwner === undefined ? [] : [{ platform: spec.platform, id: spec.implicitOwner }]));

/**
 * A platform's hint on its ids, in parentheses after what is wrong: the form's sentence (`A number; … yours.`) without
 * its full stop, since the line goes on (a pause's reason is followed by ". Its bots wait").
 */
const idHint = (hint: string | undefined): string => (hint ? ` (${hint.replace(/\.$/, "")})` : "");

/**
 * What is wrong with one owner: a platform this build does not know (then it is kept, and matches nobody: a warning,
 * `configWarnings`), an id that is not one of the platform's.
 */
export function ownerProblem(platforms: Platforms, { platform, id }: Owner): string | undefined {
  const spec = platforms.get(platform);
  if (!spec) return `unknown platform '${shownName(platform, "platform")}' (known: ${[...platforms.values()].filter((each) => each.implicitOwner === undefined).map((each) => each.platform).join(", ")})`;
  if (spec.implicitOwner !== undefined) return `${spec.label}'s owner is built in: whoever signs in to Household is it, and no config lists one`;
  // A check that failed (a plugin's code threw) is no fault of the config: the owner matches nobody, said as a warning.
  if (ownerValid(spec, id) === false) return `'${id}' is not a ${spec.ownerId.label}${idHint(spec.ownerId.hint)}`;
  return undefined;
}

/**
 * Whether `id` is one of the platform's owner ids: undefined when its check failed (a plugin's code threw; its plugin is
 * made not to work fully by the host): such an owner matches nobody, and pauses nothing.
 */
export function ownerValid(spec: Pick<PlatformSpec, "valid">, id: string): boolean | undefined {
  try { return spec.valid(id) === true; } catch { return undefined; }
}

/** Invalid owner identities, one line each. Channels and owners can be configured independently. */
export function ownerProblems(platforms: Platforms, houses: House[]): string[] {
  return houses.flatMap((house) =>
    house.people.owners.flatMap((owner) => {
      const problem = ownerProblem(platforms, owner);
      return problem === undefined ? [] : [`houses.${house.name}.people.owners.${shownName(owner.platform, "platform")}: ${problem}`];
    }),
  );
}

/**
 * The workspace's owners that are wrong, one line each: what pauses it (the daemon) and what doctor says of it. Each
 * is named by its place in the list and said in this build's words, never with what the config holds (an id typed
 * wrong may be anything, a secret pasted in the wrong field too): these lines reach logs and warnings as they are.
 * An owner on a platform this build does not have pauses nothing: it is kept and matches nobody (`configWarnings`).
 */
export const workspaceOwnerProblems = (platforms: Platforms, house: House): string[] =>
  house.people.owners.flatMap((owner, index) => {
    const spec = platforms.get(owner.platform);
    if (!spec || ownerProblem(platforms, owner) === undefined) return [];
    const which = `owner ${index + 1}`;
    if (spec.implicitOwner !== undefined) return [`${which} is on ${spec.label}, whose owner is built in (whoever signs in to Household): no config lists one`];
    return [`${which} (on ${spec.label}) is not a valid ${spec.ownerId.label}${idHint(spec.ownerId.hint)}`];
  });

/**
 * What of the config this build keeps as written and does not use, one line each: an owner on a platform it does not
 * have (it makes nobody an owner), a key of a provider no harness of it takes (no bot runs on it: its bots are
 * unavailable, needing a key), a feature it does not have (ignored; `features.known`: the switches there are now, core's
 * when absent; one that is the switch of a plugin installed but not on is said so, `features.switchOf`), plugins sections (Household-wide and a
 * workspace's: reserved for plugins, read by nothing here). None of it pauses anything. Each is named by its
 * place or its own name, never by what the file holds there, unless that is a plain name (`shownName`).
 */
export function configWarnings(platforms: Pick<Platforms, "has"> & Partial<Pick<Platforms, "get">>, agents: HarnessMap, household: Pick<Household, "houses" | "keys" | "pluginSections">, features: FeatureNames = {}): string[] {
  const featureLine = (house: string, feature: string) => {
    const owner = features.switchOf?.(feature);
    return owner
      ? `workspace ${house}: feature '${shownName(feature, "feature")}' is plugin ${owner.label}'s switch; the plugin is ${owner.failed ? notWorking(owner.problem) : "off"}: it is kept as written, and applies once the plugin is on`
      : `workspace ${house}: feature '${shownName(feature, "feature")}' is none this Household has (one removed, or the config is from a newer Household): it is kept as written, and ignored`;
  };
  const taken = new Set(takenProviders(agents));
  // Each of its plugins sections by its name when that is a plain name; Household reads nothing in them.
  const plugins = (sections: string[] | undefined) => (sections?.length ? [`plugins sections kept as written, Household reads nothing in them: ${sections.map((name) => shownName(name, "section")).join(", ")}`] : []);
  return [
    ...plugins(household.pluginSections).map((line) => `Household-wide ${line}`),
    ...harnessVariableClashes(agents, household.houses).map(variableClashWarning),
    ...reservedVariableClashes(agents, household.houses).map(reservedVariableWarning),
    ...household.keys.filter((key) => !taken.has(key.provider)).map((key) => `key ${key.name}: no harness of this Household takes its provider '${shownName(key.provider, "provider")}' (one removed, or the config is from a newer Household): it is kept as written, and no bot runs on it`),
    ...household.houses.flatMap((house) => house.people.owners.flatMap((owner, index) => {
      const spec = platforms.get?.(owner.platform);
      return spec && spec.implicitOwner === undefined && ownerValid(spec, owner.id) === undefined ? [`workspace ${house.name}: owner ${index + 1} (on ${spec.label}): its plugin's check of it failed (\`house plugin ls\` says why): it makes nobody an owner until the check works`] : [];
    })),
    ...household.houses.flatMap((house) => [
      ...house.people.owners.flatMap((owner, index) => {
        if (platforms.has(owner.platform)) return [];
        // A platform of a plugin installed but not on (H1: no other plugin may take it meanwhile): said by the plugin.
        const plugin = features.platformOf?.(owner.platform);
        if (plugin) return [`workspace ${house.name}: owner ${index + 1} is on platform '${shownName(owner.platform, "platform")}' of plugin ${plugin.label}, which is ${plugin.failed ? notWorking(plugin.problem) : "off"}: it is kept as written, and makes nobody an owner until the plugin is on`];
        return [`workspace ${house.name}: owner ${index + 1} is on a platform this Household doesn't have, '${shownName(owner.platform, "platform")}' (one removed, or the config is from a newer Household): it is kept as written, and makes nobody an owner`];
      }),
      ...unknownFeatures(house, features.known).map((feature) => featureLine(house.name, feature)),
      ...plugins(house.pluginSections).map((line) => `workspace ${house.name}: ${line}`),
    ]),
  ];
}

/**
 * What the config's warnings know of workspace switches: which names are one now (Household's own and the plugins' on),
 * and whose switch (or platform) a name is when it is a plugin's that is installed but not on (its label, and whether
 * it failed).
 */
export interface FeatureNames {
  known?: (name: string) => boolean;
  switchOf?: (name: string) => { label: string; failed?: boolean; problem?: string } | undefined;
  /** Whose platform a name no messenger has now is: a plugin installed but not on (its label, and whether it failed). */
  platformOf?: (name: string) => { label: string; failed?: boolean; problem?: string } | undefined;
}

/** A pet given more than `host` has, one line per resource: its VM could not start there. */
export const hostProblems = (host: HostCapacity, houses: House[]) =>
  houses.flatMap((house) => house.pets.flatMap((pet) => beyondHost(petResources(pet), host).map((problem) => `bot ${house.name}/${pet.name}: ${problem}`)));

/** The ConfigStore's check beyond the schema: the pets' agents and models, what they are given on this host, the owners. */
/**
 * What an edit through Household must not add. `platforms` and `kinds`: those known now (a running Household's registry, with the
 * plugins' on: an owner on an enabled plugin's platform is no problem); core's when not given.
 */
export const configCheck = (agents: HarnessMap, host: HostCapacity = hostCapacity(), platforms: () => Platforms = knownPlatforms, kinds: () => ChannelKinds = knownChannelKinds) => (household: Household) => [
  ...agentCheck(agents)(household),
  // A secret's or capability key's variable a harness sets itself: refused when an edit adds one (one already there,
  // typed in or from before this check, is said by `configWarnings` and never holds up an edit).
  ...harnessVariableClashes(agents, household.houses).map(variableClashProblem),
  // One under a prefix an installed harness keeps, on or off: refused when added, as the store's static check refuses
  // core's own prefixes (a plugin installed later only warns of one already there).
  ...reservedVariableClashes(agents, household.houses).map(reservedVariableProblem),
  ...hostProblems(host, household.houses),
  ...ownerProblems(platforms(), household.houses),
  ...botKeyProblems(household.houses, { kinds, platforms }),
];
