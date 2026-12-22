import { profileOf } from "../core/agent-profile";
import type { ChannelKinds } from "../core/channels";
import { houseFeatures } from "../core/house-features";
import { systemPrompt, type PromptRole } from "../core/prompts";
import { join } from "node:path";
import { codexAppServer } from "../agent-adapters/codex-app-server";
import { CodexRefresher, startCodexRefresh, type RefreshFailures, type RefreshReservations } from "../agent-adapters/codex-app-server/host-auth";
import { claudeCodeTmux } from "../agent-adapters/claude-code-tmux";
import { DEFAULT_HARNESS, placedKeyUse, subscriptionMarker, type AgentAdapter, type KeyUse, type SubscriptionMarker } from "../core/agent";
import { dedicatedAuthRoot } from "./codex-auth-backup";
import type { Keeper } from "./subscription-keys";
import type { PetEnvironment } from "../core/environment";
import { HouseholdError } from "../core/errors";
import type { House, Household, Pet } from "../core/household";
import { keyFor, type AgentKey } from "../core/keys";
import type { AgentSubject } from "../core/egress";
import { sameEndpoint, type Endpoint } from "../core/network-policy";
import { houseSecrets, type PlacedSecret } from "../core/secrets";
import { volumesOf, type Volume } from "../core/volumes";
import { unavailable as unavailableState, type ResourceNeed, type Unavailable } from "../core/resource-state";

export type Agents = ReadonlyMap<string, AgentAdapter>;

/** The agent of a pet whose config does not name one. */
export const DEFAULT_AGENT = DEFAULT_HARNESS;

/** The adapters this build knows. A new agent kind is one more entry here. */
export function knownAgents(): Agents {
  return new Map([[claudeCodeTmux.name, claudeCodeTmux], [codexAppServer.name, codexAppServer]]);
}

/**
 * A pet from the config together with the adapter that runs it, the model it runs (one of the adapter's) and the
 * key it runs on: its name and how the agent uses it (never its value).
 */
export interface PlacedPet {
  /** Household's system prompt for its role (pet, sideworker or scout), in its house; none in tests that need none. */
  instructions?: string;
  sideworker?: Pet["sideworker"];
  scout?: Pet["scout"];
  enabled?: boolean;
  cpus?: number;
  memoryMiB?: number;
  house: string;
  pet: string;
  /** Config-owned script, independent of the VM identity and agent launch settings. */
  environment?: PetEnvironment;
  agent: AgentAdapter;
  model: string;
  /** Explicit effort only; absent preserves the native agent default. */
  reasoningEffort?: string;
  /** One of the agent's modes (undefined for an agent without modes). */
  mode?: string;
  /** The agent's own settings the config sets, each checked against `AgentAdapter.settings`; absent when none. */
  settings?: Readonly<Record<string, string>>;
  key: string;
  keyUse: KeyUse;
  /** Its house's secrets: their placeholders go into its VM, their hosts are opened for it. */
  secrets?: PlacedSecret[];
  /** The host folders mounted for it at /volumes/<name> (its parent's, for a sideworker). */
  volumes?: Pick<Volume, "name" | "path" | "access">[];
}

/** A bot of the config that could not be placed, and why: what it needs. */
export interface UnplacedPet {
  house: string;
  pet: string;
  state: Unavailable;
}

/** The bots of the config as placed: those that can run, and each one that cannot, with what it needs. */
export interface Placement {
  placed: PlacedPet[];
  unavailable: UnplacedPet[];
}

/**
 * Resolves every pet's agent, model and key. A pet whose agent or model is unknown, or whose key is missing,
 * ambiguous or not the agent's, is not placed: it is listed unavailable, with what it needs, every such pet at once.
 */
export function placePets(agents: Agents, { houses, keys }: Pick<Household, "houses" | "keys">, kinds: ChannelKinds = new Map()): Placement {
  const unavailable: UnplacedPet[] = [];
  const placed = houses.flatMap((house) =>
    house.pets.flatMap((pet) => {
      const secrets = house.secrets ?? [];
      const found = agentOf(agents, pet, keys, house.name);
      if ("problem" in found) {
        unavailable.push({ house: house.name, pet: pet.name, state: unavailableState(found.needs, found.problem) });
        return [];
      }
      const mode = found.mode === undefined ? {} : { mode: found.mode };
      const role: PromptRole = pet.scout ? { kind: "scout", name: pet.scout.definition, parent: pet.scout.parent, house: house.name, instructions: pet.scout.instructions }
        : pet.sideworker ? { kind: "sideworker", name: pet.name, parent: pet.sideworker.parent, house: house.name, cwd: pet.sideworker.cwd, ...(pet.sideworker.branch ? { branch: pet.sideworker.branch } : {}) }
        : { kind: "pet" };
      const volumes = volumesOf(house, pet).map(({ name, path, access }) => ({ name, path, access }));
      const oneWay = role.kind === "pet" && house.channels.some((channel) => channel.pets.includes(pet.name) && kinds.get(channel.kind)?.oneWay === true);
      return [{ instructions: systemPrompt({ role, features: houseFeatures(house), volumes, ...(oneWay ? { oneWay } : {}), ...(role.kind === "pet" && pet.lifecycle ? { lifecycle: pet.lifecycle } : {}) }), house: house.name, pet: pet.name, ...(volumes.length ? { volumes } : {}), ...(pet.sideworker ? { sideworker: pet.sideworker } : {}), ...(pet.scout ? { scout: pet.scout } : {}), ...(pet.enabled === undefined ? {} : { enabled: pet.enabled }), ...(pet.cpus === undefined ? {} : { cpus: pet.cpus }), ...(pet.memoryMiB === undefined ? {} : { memoryMiB: pet.memoryMiB }), ...(pet.environment === undefined ? {} : { environment: pet.environment }), agent: found.agent, model: found.model, ...(found.reasoningEffort === undefined ? {} : { reasoningEffort: found.reasoningEffort }), ...mode, ...(found.settings === undefined ? {} : { settings: found.settings }), key: found.key.name, keyUse: placedKeyUse(found.use, found.agent, found.settings, !!pet.scout), secrets: pet.scout ? (pet.scout.gatewaySecrets ?? []).filter(selected => secrets.some(secret => secret.name === selected.name && !!secret.onlyForCapabilities?.some(capability => pet.scout!.capabilities?.includes(capability)))) : houseSecrets(secrets) }];
    }),
  );
  return { placed, unavailable };
}

/**
 * The pets placed; or, if any could not be, the config error that names each (one line each), before any container is
 * touched, so a typo leaves everything running as it was.
 */
export function placedOrRefused({ placed, unavailable }: Placement): PlacedPet[] {
  if (unavailable.length > 0) throw new HouseholdError(unavailable.map(({ house, pet, state }) => `bot ${house}/${pet}: ${state.reason}`).join("\n"));
  return placed;
}

/** What is wrong with a pet's agent, model, mode or key (naming what would do), and so what it needs. */
export interface AgentProblem {
  problem: string;
  needs: ResourceNeed;
}

/** A pet's agent, model, mode and key, the defaults resolved; or what is wrong with them (naming what would do). */
export function agentOf(agents: Agents, pet: Pet, keys: AgentKey[], house?: string): { agent: AgentAdapter; model: string; reasoningEffort?: string; mode?: string; settings?: Record<string, string>; key: AgentKey; use: KeyUse } | AgentProblem {
  const name = pet.agent ?? DEFAULT_AGENT;
  const agent = agents.get(name);
  if (!agent) return { needs: "harness", problem: `unknown harness '${name}' (known harnesses: ${[...agents.keys()].join(", ")})` };
  const model = pet.model ?? agent.defaultModel;
  if (!agent.models.includes(model) && !agent.acceptsModel?.(model)) return { needs: "model", problem: `unknown model '${model}' for harness ${name} (its models: ${agent.models.join(", ")})` };
  const reasoningEffort = pet.reasoningEffort;
  if (reasoningEffort !== undefined && !agent.acceptsReasoningEffort?.(model, reasoningEffort)) {
    const options = agent.modelOptions?.(model)?.supportedReasoningEfforts?.map(({ reasoningEffort }) => reasoningEffort) ?? [];
    return { needs: "reasoning effort", problem: `unsupported reasoning effort '${reasoningEffort}' for model '${model}' of harness ${name}${options.length ? ` (its efforts: ${options.join(", ")})` : ": leave reasoningEffort out"}` };
  }
  const namedMode = pet.mode ?? agent.modes?.default;
  const mode = namedMode === undefined ? undefined : agent.modes?.aliases?.[namedMode] ?? namedMode;
  const modes = agent.modes?.options.map(({ id }) => id) ?? [];
  if (pet.mode !== undefined && (mode === undefined || !modes.includes(mode))) {
    return { needs: "permission mode", problem: modes.length === 0 ? `harness ${name} has no permission modes: leave mode out` : `unknown mode '${pet.mode}' for harness ${name} (its modes: ${modes.join(", ")})` };
  }
  const settings = settingsOf(agent, pet.settings);
  if ("problem" in settings) return settings;
  const key = keyFor(keys, pet.key, agent.providers, name, house);
  if ("problem" in key) return { needs: "key", problem: key.problem };
  const use = agent.useKey(key.provider, key.value);
  if ("problem" in use) return { needs: "key", problem: `key '${key.name}': ${use.problem}` };
  return { agent, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }), ...(mode === undefined ? {} : { mode }), ...settings, key, use };
}

/**
 * The agent's own settings the config sets, each one the agent has, with one of its options; or what is wrong
 * with them (naming what would do). `{}`: none set.
 */
function settingsOf(agent: AgentAdapter, given: Pet["settings"]): { settings?: Record<string, string> } | AgentProblem {
  const entries = Object.entries(given ?? {});
  if (entries.length === 0) return {};
  const known = agent.settings ?? [];
  if (known.length === 0) return { needs: "settings", problem: `harness ${agent.name} has no settings: leave settings out` };
  for (const [key, value] of entries) {
    const setting = known.find((each) => each.key === key);
    if (!setting) return { needs: "settings", problem: `unknown setting '${key}' for harness ${agent.name} (its settings: ${known.map((each) => each.key).join(", ")})` };
    if (!setting.options.some((option) => option.id === value)) return { needs: "settings", problem: `unknown value '${value}' for setting '${key}' of harness ${agent.name} (its values: ${setting.options.map((option) => option.id).join(", ")})` };
  }
  return { settings: Object.fromEntries(entries) };
}

/** What the config check that needs the agents finds (a pet's agent, model or key wrong), one line each: for the ConfigStore. */
export const agentCheck = (agents: Agents) => (household: Household) =>
  household.houses.flatMap((house) => [
    ...house.pets.flatMap((pet) => {
      const found = agentOf(agents, pet, household.keys, house.name);
      return "problem" in found ? [`bot ${house.name}/${pet.name}: ${found.problem}`] : [];
    }),
    ...sideworkerProfileProblems(agents, house, household.keys),
    // A scout with its own agent.
    ...(house.scouts ?? []).flatMap(scout => { if (!scout.agent) return []; const found = agentOf(agents, { name: scout.name, ...scout.agent }, household.keys, house.name); return "problem" in found ? [`scout ${house.name}/${scout.name}: ${found.problem}`] : []; }),
    // The house's scout agent (every scout's without its own).
    ...(house.scoutAgent ? (() => { const found = agentOf(agents, { name: "scouts", ...house.scoutAgent }, household.keys, house.name); return "problem" in found ? [`scouts of ${house.name}: ${found.problem}`] : []; })() : []),
  ]);

/** Profiles are validated through precisely the same adapter and credential contract as pets. */
export const sideworkerProfileProblems = (agents: Agents, house: House, keys: AgentKey[]): string[] =>
  (house.sideworkerProfiles ?? []).flatMap(profile => {
    const found = agentOf(agents, profile, keys, house.name);
    return "problem" in found ? [`sideworker profile ${house.name}/${profile.name}: ${found.problem}`] : [];
  });

/**
 * The hosts a house's pets send their keys to (their keys' wire: the daemon adds them to its policy, so they are
 * reachable whatever its allowlist says), each once; a pet whose agent, model or key is wrong adds none.
 */
export function agentHosts(agents: Agents, house: House, keys: AgentKey[]): Endpoint[] {
  const hosts: Endpoint[] = [];
  for (const pet of house.pets) {
    const found = agentOf(agents, pet, keys, house.name);
    for (const { target } of "problem" in found ? [] : found.use.wire) {
      if (!hosts.some((host) => sameEndpoint(host, target))) hosts.push(target);
    }
  }
  return hosts;
}

/** What kind of key a value is (`subscription`, `API key`), as the first agent of its provider tells; undefined when none can. */
export function keyKind(agents: Agents, key: AgentKey): string | undefined {
  for (const agent of agents.values()) {
    if (!agent.providers.includes(key.provider)) continue;
    const use = agent.useKey(key.provider, key.value);
    if (!("problem" in use)) return use.kind;
  }
  return undefined;
}

/**
 * The agent whose subscription marker `key`'s value is (it starts with the marker's prefix), the marker and the
 * account it names (undefined when malformed); undefined for a value that is a credential.
 */
export function subscriptionOf(agents: Agents, key: Pick<AgentKey, "value">): { agent: AgentAdapter; marker: SubscriptionMarker; account: string | undefined } | undefined {
  for (const agent of agents.values()) {
    const marker = subscriptionMarker(agent, key.value);
    if (marker) return { agent, marker, account: marker.account(key.value) };
  }
  return undefined;
}

/** Whether `key` names a sign-in of `agent`'s (by its marker), as opposed to another harness's or a credential. */
export const isMarkerOf = (agents: Agents, agent: AgentAdapter | undefined, key: Pick<AgentKey, "value">): boolean =>
  agent !== undefined && subscriptionOf(agents, key)?.agent === agent;

/** What renews a harness's login files that Household keeps on the host. */
export interface LoginRefresher {
  refresh(home: string): Promise<void>;
  /** Its stores' failed refreshes in a row, shared by every keeper on it (`CodexRefresher.failures`). */
  readonly failures?: RefreshFailures;
  /** Its stores' renewals under way, shared too (`CodexRefresher.reservations`). */
  readonly reservations?: RefreshReservations;
}

/**
 * The process's refresher of those files: build one and pass it to everything that refreshes them, so two refreshes
 * of a file never overlap (each rotates its refresh token). Another process's refreshes are not seen.
 */
export const hostLoginRefresher = (): LoginRefresher => new CodexRefresher();

/**
 * The keepers of the sign-ins harnesses renew on the host from their own login files (Household's dedicated
 * copies, beside the config), by harness: all of them on `refresher`.
 */
export function hostKeepers(configFile: string, refresher: LoginRefresher): ReadonlyMap<string, Keeper> {
  const keeper: Keeper = (options) => startCodexRefresh(
    { ...options, keys: options.keys.map((key) => ({ ...key, home: join(dedicatedAuthRoot(configFile), key.name) })) },
    { refresh: (home) => refresher.refresh(home), ...(refresher.failures ? { failures: refresher.failures } : {}), ...(refresher.reservations ? { reservations: refresher.reservations } : {}) },
  );
  return new Map([[codexAppServer.name, keeper]]);
}

/**
 * The pets whose traffic follows a policy of their own (`AgentProfile.network: "own"`), each with its own exact
 * subject: the house allowlist never grants them anything. Among pets only a scout run has one; Household's own
 * throwaway VMs (`utility`) are no pets, and the daemon gives them theirs.
 */
export function agentSubjects(pets: PlacedPet[], settingUp: (house: string, pet: string) => boolean = () => false): (import("./gateway").SubjectSpec & { subject: AgentSubject })[] {
  return pets.flatMap(pet => {
    const { network, role } = profileOf(pet);
    if (network !== "own") return [];
    const intercept = [...pet.keyUse.wire.map(wire => wire.target), ...(pet.secrets ?? []).flatMap(secret => secret.hosts)];
    // Its own policy is its run's (without one, only its key's hosts: never its house's). Its install hosts only until
    // its install scripts have run: its agent never reaches them.
    const own = pet.scout?.network.allow ?? [];
    const setup = pet.scout && settingUp(pet.house, pet.pet) ? pet.scout.setupNetwork ?? [] : [];
    return [{ subject: { kind: "agent" as const, house: pet.house, pet: pet.pet, role }, policy: { kind: "allowlist" as const, allow: [...own, ...setup, ...pet.keyUse.wire.map(wire => wire.target)] }, intercept }];
  });
}