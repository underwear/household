import { roleOf } from "./agent-profile";
import type { HouseInbox } from "./house-inboxes";
import type { LegacyScouts, ScoutAgent, ScoutImage, ScoutLimits } from "./scouts";
import type { FeatureSwitches, PreviewSettings } from "./house-features";
import type { Place } from "./channel";
import type { ChannelConfig } from "./channels";
import type { PetEnvironment } from "./environment";
import type { PetLifecycle } from "./lifecycle";
import { DEFAULT_PET_EMOJI } from "./emoji";
import { HouseholdError } from "./errors";
import type { Trust } from "./header";
import type { AgentKey } from "./keys";
import { assertName, assertPetName } from "./names";
import type { NetworkPolicy } from "./network-policy";
import type { Secret } from "./secrets";

export interface Pet {
  /** Runtime-only placement for a helper sharing an existing place. */
  chatPlace?: string;
  /** Runtime-only parent conversation captured when a helper was spawned. */
  originPlace?: string;
  /**
   * Runtime-only: a scout run (`Scouts.expanded`). `gatewaySecrets`: the workspace secrets the owner approved for it,
   * each frozen to its usable hosts and its binding (amendments 3, 4); `skillsPath`: Household's read-only scout skill,
   * its only skill (none: its VM is never made); `image`: what it was approved on; `prepared`: that image as its run made
   * it ready, off the reload queue (none: its VM is never made). Nothing runs before its agent: its standard scout image
   * holds its tools and its `/work` link.
   */
  scout?: { gatewaySecrets?: import("./secrets").PlacedSecret[]; definition: string; parent: string; homePath: string; skillsPath?: string; instructions: string; network: NetworkPolicy; image?: ScoutImage; prepared?: import("./image-lock").PreparedImage };
  /** Runtime-only worker identity; workers are persisted separately from configured pets. */
  sideworker?: { parent: string; cwd: string; parentHome?: string; /** Its own git worktree's branch, when it has one. */ branch?: string };
  /** False temporarily stops the pet; omission means enabled. */
  enabled?: boolean;
  cpus?: number;
  memoryMiB?: number;
  name: string;
  /** Optional repeatable setup, saved without executing it or restarting the pet. */
  environment?: PetEnvironment;
  /** Scheduled restarts with their shutdown and wake-up messages (core/lifecycle.ts); none when absent. */
  lifecycle?: PetLifecycle;
  /** Name of the agent adapter that runs this pet; the app's default when absent. */
  agent?: string;
  /** One of its agent's models; the agent's default when absent. */
  model?: string;
  /** Explicit reasoning effort; absent keeps the agent's native default. */
  reasoningEffort?: string;
  /** One of its agent's permission modes; the agent's default when absent. */
  mode?: string;
  /** Its agent's own settings (`AgentAdapter.settings`), by key; each the agent's default when absent. */
  settings?: Record<string, string>;
  /** The key it runs on (one of `Household.keys`, of a provider its agent takes); the only such key when absent. */
  key?: string;
  /** How the pet is called in the chat; its name, capitalised, when absent. */
  title?: string;
  /** Its mark, in front of its title wherever people see it (one emoji); DEFAULT_PET_EMOJI when absent. */
  emoji?: string;
  /** Other names a person may call it by at the start of a message («Sibling, …»), besides its name and title. */
  aliases?: string[];
  /**
   * Where Household's posts that belong to no conversation go (its home place): `web`, or the `chat` of one of its
   * two-way channels (matched by `chat` alone: the first such channel in config order). Unset: its first open private
   * chat in config order, else the web chat (`Chat.home`).
   */
  home?: string;
}

/**
 * An owner, on one platform, by the id it knows them by (`telegram`: a Telegram user id; later a phone number). The
 * platform is any name household.yaml holds: one this build has no description of (`PlatformSpec`: its messenger
 * removed, or the config from a newer Household) is kept as written and never matched, so it makes nobody an owner.
 */
export interface Owner {
  platform: string;
  id: string;
  /** The owner's own words about it («my wife's phone»): for the web UI only, never told to a pet or a chat. */
  note?: string;
}

/**
 * Who the house's people are. `owners`: the house's owners, each on a platform (one person on two platforms is
 * two entries); anyone else who writes is a guest (marked, never dropped).
 */
export interface People {
  owners: Owner[];
}

export const sameOwner = (a: Owner, b: Owner) => a.platform === b.platform && a.id === b.id;

/** Owner-approved launch choice; key is a credential reference, never its value. */
export interface SideworkerProfile {
  name: string;
  agent: string;
  key: string;
  model?: string;
  reasoningEffort?: string;
  mode?: string;
}


export interface House {
  /** Credentials owned by this house. Names are unique only within it. */
  secrets?: Secret[];
  resources?: import("./resources").PetResources;
  inboxes?: HouseInbox[];
  /** What it still holds of earlier releases' scouts, names and counts only: inert since v0.29 (infra/legacy-scout-config.ts). */
  legacyScouts?: LegacyScouts;
  scoutLimits?: Partial<ScoutLimits>;
  /** The harness every scout of the workspace runs on. */
  scoutAgent?: ScoutAgent;
  /** Its features' switches as written (`core/house-features.ts`): those this build has are read, any other kept and ignored. */
  features?: FeatureSwitches;
  preview?: PreviewSettings;
  sideworkerProfiles?: SideworkerProfile[];
  /** Host folders shared with some of its bots (core/volumes.ts), in the config's order. */
  volumes?: import("./volumes").Volume[];
  name: string;
  network: NetworkPolicy;
  pets: Pet[];
  people: People;
  /** The chats the house is in, each with the pets placed in it (core/channels.ts). */
  channels: ChannelConfig[];
  /** The names of its `plugins` sections (`plugins.<id>`), kept as written: Household reads nothing in them. */
  pluginSections?: string[];
}

export interface Household {
  timezone?: string;
  /** Daemon settings; read at `house start`. */
  daemon: { agentPort?: number; webPort?: number };
  /** The agent-provider keys the pets run on, in the config's order (core/keys.ts). */
  keys: AgentKey[];
  houses: House[];
  /** The names of its Household-wide `plugins` sections, kept as written. */
  pluginSections?: string[];
  /**
   * Its Household-wide `plugins` sections as written (`plugins.<id>`): the plugin host reads `enabled` and `settings`
   * of the plugins it knows (core/plugin-manifest.ts `pluginSection`), the rest is the plugin's own.
   */
  plugins?: Readonly<Record<string, unknown>>;
}

export function findHouse(household: Household, name: string): House | undefined {
  return household.houses.find((house) => house.name === name);
}

/** How the pet is called: its title, or its name capitalised. */
export const petTitle = (pet: Pet) => pet.title ?? pet.name.charAt(0).toUpperCase() + pet.name.slice(1);

/** How people see the pet named: its emoji and its title ("🦉 Sibling"), in thread titles, notes, cards, the web. */
export const petDisplay = (pet: Pet) => `${pet.emoji ?? DEFAULT_PET_EMOJI} ${petTitle(pet)}`;

/** The pet's place in a channel, titled as people see the pet, under Household's id for it. */
export const petPlace = (pet: Pet, id: string): Place => ({ id, kind: "pet-thread", title: petDisplay(pet), ...(roleOf(pet) !== "bot" ? { forceAttribution: true } : {}) });

/**
 * How far Household trusts a sender, from the config alone: one of the house's owners, as a channel of the house
 * on that owner's platform tells (`isSender`: whether the sender is this owner), is the owner; anyone else is a
 * guest.
 */
export function trustOf(people: People, isSender: (owner: Owner) => boolean): Trust {
  return people.owners.some(isSender) ? "owner" : "guest";
}

export function assertCanCreateHouse(household: Household, name: string): void {
  assertName("house", name);
  // Household's own sign-in VMs reach the gateway under this name (app/credential-sources.ts UTILITY_SUBJECT).
  if (name === "household-auth") throw new HouseholdError("'household-auth' is Household's own name: choose another");
  if (findHouse(household, name)) throw new HouseholdError(`workspace '${name}' already exists`);
}

/**
 * `house` without its pets `names`, and without them in its channels (a channel's default among them dropped), inboxes
 * and volumes: as if they were not configured. For pets Household holds back for now.
 */
export function withoutPets(house: House, names: ReadonlySet<string>): House {
  if (!house.pets.some((pet) => names.has(pet.name))) return house;
  const kept = (list: readonly string[]) => list.filter((name) => !names.has(name));
  return {
    ...house,
    pets: house.pets.filter((pet) => !names.has(pet.name)),
    channels: house.channels.map(({ default: first, ...channel }) => ({ ...channel, pets: kept(channel.pets), ...(first === undefined || names.has(first) ? {} : { default: first }) })),
    ...(house.inboxes ? { inboxes: house.inboxes.map((inbox) => ({ ...inbox, pets: kept(inbox.pets), quiet: kept(inbox.quiet) })) } : {}),
    ...(house.volumes ? { volumes: house.volumes.map((volume) => ({ ...volume, bots: kept(volume.bots) })) } : {}),
  };
}

export function assertCanAddPet(household: Household, houseName: string, pet: string): void {
  assertPetName(pet);
  const house = findHouse(household, houseName);
  if (!house) throw new HouseholdError(`unknown workspace '${houseName}'`);
  if (house.pets.some((existing) => existing.name === pet)) throw new HouseholdError(`bot '${pet}' already exists in workspace '${houseName}'`);
}

/**
 * A pet's working directory, relative to its home: its harness starts there, and its instruction file and personal
 * skills are there. Its projects belong elsewhere in the home, where a sideworker may open them.
 */
export const PET_WORKSPACE = "work";

/** Where a pet's harness reads its instructions, relative to its home, or undefined for a harness without a file. */
export const petInstructionsPath = (agent: { workspaceInstructionsFile?: string }) =>
  agent.workspaceInstructionsFile === undefined ? undefined : `${PET_WORKSPACE}/${agent.workspaceInstructionsFile}`;

/** A worker has private harness state while the parent home stays at its original path. */
export const effectivePetHome = (pet: { sideworker?: unknown }, agentHome: string) => roleOf(pet) === "sideworker" ? "/home/worker" : agentHome;
