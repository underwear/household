import { http, httpEndpoint } from "../channel-adapters/http";
import { slack, slackPrivate } from "../channel-adapters/slack";
import { telegram, telegramPrivate, telegramDm, telegramGroup, telegramPlainGroup } from "../channel-adapters/telegram";
import { web, webChat } from "../channel-adapters/web";
import type { ChannelKinds, ChannelKindSpec, Platform, PlatformSpec } from "../core/channels";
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
];

/** Refuses houses whose owners are wrong (before a reload touches anything), all at once. */
export function assertOwners(houses: House[]): void {
  const problems = ownerProblems(knownPlatforms(), houses);
  if (problems.length > 0) throw new HouseholdError(problems.join("\n"));
}
