import { http, httpEndpoint } from "../channel-adapters/http";
import { slack, slackPrivate } from "../channel-adapters/slack";
import { telegram, telegramPrivate, telegramDm, telegramGroup, telegramPlainGroup } from "../channel-adapters/telegram";
import { web, webChat } from "../channel-adapters/web";
import { channelName, type ChannelKinds, type ChannelKindSpec, type Platform, type PlatformSpec } from "../core/channels";
import { HouseholdError } from "../core/errors";
import type { House, Household, Owner } from "../core/household";
import { beyondHost, petResources, type HostCapacity } from "../core/resources";
import { hostCapacity } from "../infra/host";
import { agentCheck, type Agents } from "./agents";

export type { ChannelKinds };
export type Platforms = ReadonlyMap<Platform, PlatformSpec>;

/** The kinds of channel this build knows, as their adapters describe them. A new kind is one more entry here (and a branch in `openChannels`). */
const KINDS: ChannelKindSpec[] = [telegramDm, telegramGroup, telegramPlainGroup, slackPrivate, telegramPrivate, httpEndpoint, webChat];
/** Their platforms' descriptions (what an owner's id is), one per platform, from the platform's adapter package. */
const PLATFORM_SPECS: PlatformSpec[] = [telegram, slack, http, web];

/** Exactly one description for every platform a kind is on: checked once, when the build starts. */
function registry(): { kinds: ChannelKinds; platforms: Platforms } {
  const platforms = new Map<Platform, PlatformSpec>();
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

/** The inbox sources that read a messenger's bot themselves (its one reader), by source kind: that messenger. */
const INBOX_BOT_PLATFORMS: ReadonlyMap<string, Platform> = new Map([["telegram-bot", "telegram"]]);

/** A bot as Household tells bots apart, `<platform>:<bot>`, from a credential of `platform`; undefined when it cannot tell. */
const botKey = (platform: Platform | undefined, credential: string): string | undefined => {
  const bot = platform === undefined ? undefined : REGISTRY.platforms.get(platform)?.botOf?.(credential);
  return bot === undefined ? undefined : `${platform}:${bot}`;
};
/** The bot a channel of `kind` runs on `token` (`botKey`). */
export const channelBotKey = (kind: string, token: string): string | undefined => botKey(REGISTRY.kinds.get(kind)?.platform, token);
/** The bot an inbox source reads itself (`botKey`); undefined for a source that reads no messenger's bot. */
export const inboxBotKey = (source: { kind: string; token?: unknown }): string | undefined =>
  typeof source.token === "string" ? botKey(INBOX_BOT_PLATFORMS.get(source.kind), source.token) : undefined;

/** What in `houses` uses bot `bot` (`channelBotKey`, `inboxBotKey`), in words: "workspace work's channel DM"; none: nothing. */
export function botUsedBy(houses: readonly House[], bot: string): string | undefined {
  for (const house of houses) {
    const channel = house.channels.find((each) => !REGISTRY.kinds.get(each.kind)?.builtin && channelBotKey(each.kind, each.token) === bot);
    if (channel) return `workspace ${house.name}'s channel ${channelName(REGISTRY.kinds, channel)}`;
    const inbox = (house.inboxes ?? []).find((each) => inboxBotKey(each.source) === bot);
    if (inbox) return `workspace ${house.name}'s inbox ${inbox.name}`;
  }
  return undefined;
}

/** The bots the channels and inboxes of `houses` use (`channelBotKey`, `inboxBotKey`). */
export function botsUsed(houses: readonly House[]): string[] {
  return [...new Set(houses.flatMap((house) => [
    ...house.channels.flatMap((channel) => REGISTRY.kinds.get(channel.kind)?.builtin ? [] : [channelBotKey(channel.kind, channel.token) ?? []].flat()),
    ...(house.inboxes ?? []).flatMap((inbox) => [inboxBotKey(inbox.source) ?? []].flat()),
  ]))];
}

/**
 * A bot serves one workspace, on one token, whatever kind of channel runs it: a channel on a bot another workspace's
 * channel runs, or on another token of a bot its own workspace runs, one line each (the later one). The same token
 * twice across workspaces is `botProblems`'s, a bot an inbox reads `telegramInboxProblems`'s.
 */
export function botKeyProblems(houses: House[]): string[] {
  const first = new Map<string, { house: string; token: string }>();
  const problems: string[] = [];
  for (const house of houses) {
    for (const channel of house.channels) {
      const key = channelBotKey(channel.kind, channel.token);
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

/** What is wrong with one owner: a platform this build does not know, an id that is not one of the platform's. */
export function ownerProblem(platforms: Platforms, { platform, id }: Owner): string | undefined {
  const spec = platforms.get(platform);
  if (!spec) return `unknown platform '${platform}' (known: ${[...platforms.values()].filter((each) => each.implicitOwner === undefined).map((each) => each.platform).join(", ")})`;
  if (spec.implicitOwner !== undefined) return `${spec.label}'s owner is built in: whoever signs in to Household is it, and no config lists one`;
  if (!spec.valid(id)) return `'${id}' is not a ${spec.ownerId.label}${spec.ownerId.hint ? ` (${spec.ownerId.hint})` : ""}`;
  return undefined;
}

/** Invalid owner identities, one line each. Channels and owners can be configured independently. */
export function ownerProblems(platforms: Platforms, houses: House[]): string[] {
  return houses.flatMap((house) =>
    house.people.owners.flatMap((owner) => {
      const problem = ownerProblem(platforms, owner);
      return problem === undefined ? [] : [`houses.${house.name}.people.owners.${owner.platform}: ${problem}`];
    }),
  );
}

/** A pet given more than `host` has, one line per resource: its VM could not start there. */
export const hostProblems = (host: HostCapacity, houses: House[]) =>
  houses.flatMap((house) => house.pets.flatMap((pet) => beyondHost(petResources(pet), host).map((problem) => `bot ${house.name}/${pet.name}: ${problem}`)));

/** The ConfigStore's check beyond the schema: the pets' agents and models, what they are given on this host, the owners. */
export const configCheck = (agents: Agents, host: HostCapacity = hostCapacity()) => (household: Household) => [
  ...agentCheck(agents)(household),
  ...hostProblems(host, household.houses),
  ...ownerProblems(knownPlatforms(), household.houses),
  ...botKeyProblems(household.houses),
];

/** Refuses houses whose owners are wrong (before a reload touches anything), all at once. */
export function assertOwners(houses: House[]): void {
  const problems = ownerProblems(knownPlatforms(), houses);
  if (problems.length > 0) throw new HouseholdError(problems.join("\n"));
}
