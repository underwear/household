import { profileOf, roleOf } from "../core/agent-profile";
import type { ChannelKinds } from "../core/channels";
import { houseFeatures, keptSwitches, type KeptSwitch } from "../core/house-features";
import { setupCatalog, type SetupCatalog } from "../core/onboarding";
import { systemPrompt, type ContributedSection, type PromptRole } from "../core/prompts";
import { DEFAULT_HARNESS, keyUse, placeholderMatches, layoutOfFiles, type HarnessLayout, placedKeyUse, sourceUseOf, type AgentAdapter, type ExpectedMiss, type HarnessFacts, type KeyUse, type SubscriptionMarker } from "../core/agent";
import { namesSource, withheldWords, type CredentialSource, type SigninWithheld } from "../core/credential-source";
import type { PetEnvironment } from "../core/environment";
import { HouseholdError } from "../core/errors";
import { html } from "../core/card";
import type { House, Household, Pet } from "../core/household";
import { keyFor, type AgentKey } from "../core/keys";
import type { AgentSubject } from "../core/egress";
import { sameEndpoint, type Endpoint } from "../core/network-policy";
import { houseSecrets, type PlacedSecret, type Secret } from "../core/secrets";
import { secretBinding } from "./scout-secret-access";
import { volumesOf, type Volume } from "../core/volumes";
import { kept as keptState, unavailable as unavailableState, type Kept, type ResourceNeed, type Unavailable } from "../core/resource-state";
import { notWorking, type HarnessFiles } from "../core/plugin-manifest";
import { bundledHarnesses, LEGACY_GRANTS } from "./plugins";
import type { LegacyGrant } from "./plugin-host";
import { legacyGeneratedNote, namesFacts, signinMarker, staticSource } from "../core/signin-facts";
import { compileSigninStores, type SigninStoreSpec } from "./signin-stores";
import { backupContributors, type DataContributor } from "./backup-data";

/**
 * A harness an installed plugin provides (p6-design.md §2.7), on or off: its name stays that plugin's while it is
 * installed, and a key of its providers and its reserved variable names count even while it is off.
 */
export interface InstalledHarness {
  name: string;
  plugin: string;
  pluginLabel: string;
  /** Its plugin runs (on, working or with errors): the harness is among the agents. */
  on: boolean;
  /** Its plugin failed: not working, with why when known. */
  failed?: boolean;
  problem?: string;
  providers: readonly string[];
  reservedEnv: readonly string[];
  /** Every variable its driver sets (its manifest's `envNames`): a workspace secret's variable is checked against them, on or off. */
  envNames: readonly string[];
  /** Where it keeps its files in the guest (its manifest's `files`): skill and instruction links are made for them, on or off. */
  files: HarnessFiles;
  /** How its bots' placeholders are told (its manifest's `placeholders`): a typed one is refused, its plugin on, off or failed. */
  placeholders?: { readonly values: readonly string[]; readonly suffix?: string; readonly segments?: number };
}

/**
 * The harnesses a placement may run, by name: core's adapters and the harnesses of the plugins on (`HarnessRegistry`'s
 * live map), or, for daemonless code, their facts (`describedHarnesses`: no driver, so it can't launch). `installed`:
 * every installed plugin's harnesses, on or off; a plain map (core's alone, a test's) has none.
 */
export interface HarnessMap<A extends HarnessFacts = HarnessFacts> extends ReadonlyMap<string, A> {
  readonly installed?: () => readonly InstalledHarness[];
}
/** The live harnesses a daemon places and launches on: their drivers too. */
export type Agents = HarnessMap<AgentAdapter>;

/**
 * The harness names bots and agents run on (p6-design.md §2.1): the config's `agent` fields (bots, workspaces' scout
 * harness, sideworker profiles) and the live agent records' launches. Each stays its provider's: no other plugin
 * may take one.
 */
export function keptHarnessNames(houses: readonly House[], records: readonly { state: string; launch?: { agent?: string } }[]): string[] {
  const names = new Set<string>();
  for (const house of houses) {
    for (const pet of house.pets) names.add(pet.agent ?? DEFAULT_AGENT);
    if (house.scoutAgent?.agent) names.add(house.scoutAgent.agent);
    for (const profile of house.sideworkerProfiles ?? []) if (profile.agent) names.add(profile.agent);
  }
  for (const record of records) if (record.state !== "ended" && record.launch?.agent) names.add(record.launch.agent);
  return [...names];
}

/** The installed plugin harness `name` is, when its plugin is not on now (its bots need that plugin). */
export const offHarness = (agents: HarnessMap, name: string): InstalledHarness | undefined => (agents.has(name) ? undefined : agents.installed?.().find((each) => each.name === name && !each.on));

/** The providers some harness takes, installed on or off: a key of any other is said to be of none. */
export const takenProviders = (agents: HarnessMap): string[] => [...new Set([...[...agents.values()].flatMap((agent) => agent.providers), ...(agents.installed?.() ?? []).flatMap((each) => each.providers)])];

export { layoutOfFiles, type HarnessLayout } from "../core/agent";


const byName = (layouts: Iterable<HarnessLayout>) => [...layouts].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/**
 * The layouts every bot's skill and instruction links are made for (p6-design.md A.2.6): core's adapters (the harnesses
 * of `agents` no installed plugin provides) and every bundled plugin's harness from its manifest (`bundled`), on or off,
 * each once, sorted by name. Never a local plugin's: its files (an override's equal the bundled one's) apply only to its
 * own bots (`withOwnLayout`). So turning a harness's plugin off or on, or adding, removing or failing a local one,
 * changes no other bot's launch.
 */
export function harnessLayouts(agents: HarnessMap, bundled: readonly Pick<InstalledHarness, "name" | "files">[] = bundledHarnesses()): HarnessLayout[] {
  const out = new Map<string, HarnessLayout>();
  for (const each of bundled) out.set(each.name, layoutOfFiles(each.name, each.files));
  const plugins = new Set((agents.installed?.() ?? []).map((each) => each.name));
  for (const agent of agents.values()) if (!plugins.has(agent.name) && !out.has(agent.name)) out.set(agent.name, agent);
  return byName(out.values());
}

/** `layouts` with a bot's own harness's (`agent`), when it is none of them: its own folders are linked for it alone. */
export const withOwnLayout = (layouts: readonly HarnessLayout[], agent: HarnessLayout): HarnessLayout[] =>
  layouts.some((each) => each.name === agent.name) ? [...layouts] : byName([...layouts, agent]);

/** The agent of a pet whose config does not name one. */
export const DEFAULT_AGENT = DEFAULT_HARNESS;

/**
 * The adapters this build has in core: none since every harness is a bundled plugin's (Claude Code's, Codex's: P6.6,
 * P6.7). They come with what they describe while their plugin is on (a running daemon's `HarnessRegistry`, the CLI's
 * `describedHarnesses`); here, as installed and off. Kept as the registries' core part (`HarnessRegistry`,
 * `describedHarnesses`, `harnessImages`), so a harness core might have again needs no other seam.
 */
export function knownAgents(): Agents {
  let installed: readonly InstalledHarness[] | undefined;
  return Object.assign(new Map<string, AgentAdapter>(), { installed: () => (installed ??= bundledHarnesses()) });
}

/**
 * Harnesses by name, in the order of their names: core's and the plugins' alike, so where a harness is offered first
 * (setup, the admin's pickers) does not depend on which of them a plugin provides (Claude Code before Codex, as before).
 */
export function byHarnessName<A>(harnesses: Iterable<readonly [string, A]>): Map<string, A> {
  return new Map([...harnesses].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * The credential sources this build knows, in this order, whatever harnesses run (p6-design.md A.2.5): a harness's use
 * of one names it by id (`SourceUse.source`), and core resolves its marker from here. A source keeps tokens only for
 * the keys placed bots run on, so listing one whose harness is off starts nothing for it. A sign-in key no source here
 * keeps never gets a token: its hosts stay closed.
 */
export function knownCredentialSources(grants: Readonly<Record<string, LegacyGrant>> = LEGACY_GRANTS): CredentialSource[] {
  // The stored sources from Household's shipped facts (Claude's, P6.8; ChatGPT's, P6.9): their plugins keep their keys.
  const stored = Object.values(grants).flatMap((grant) => (grant.signinSource ? [staticSource(grant.signinSource)] : []));
  return stored;
}

/**
 * The sign-ins' stores core owns (app/signin-stores.ts), compiled from Household's registry and this build's source
 * declarations: what core deletes of a removed key, backs up, and hands a store of to the plugin of each (P6.8, P6.9).
 */
export function knownSigninStores(grants: Readonly<Record<string, LegacyGrant>> = LEGACY_GRANTS): SigninStoreSpec[] {
  // The built-in sources' stores, then every plugin key source's from its shipped facts (H8): what offline removal,
  // absent-name cleanup and backup know of, whatever plugin is installed.
  const stored = Object.entries(grants).flatMap(([plugin, grant]): SigninStoreSpec[] => {
    const facts = grant.signinSource;
    return facts ? [Object.freeze({ plugin, source: facts.id, provider: facts.provider, marker: signinMarker(facts), folder: facts.folder, files: Object.freeze(facts.files.map((file) => file.name)), backup: staticSource(facts).backup })] : [];
  });
  const all = [...stored, ...compileSigninStores(knownCredentialSources(grants), grants)];
  // One owner per plugin, source, folder and marker across both groups, no marker another's start (GPT minor 5): a build's
  // mistake, never an owner's.
  for (const of of [(each: SigninStoreSpec) => each.plugin, (each: SigninStoreSpec) => each.source, (each: SigninStoreSpec) => each.folder]) {
    const seen = all.map(of);
    if (new Set(seen).size !== seen.length) throw new Error("two sign-in stores share a plugin, a source or a folder");
  }
  for (const a of all) for (const b of all) if (a !== b && b.marker.prefix.startsWith(a.marker.prefix)) throw new Error("two sign-in stores' markers overlap");
  return all;
}

/**
 * Key `key`'s note as the owner is shown it (M4): an older release's note generated from a sign-in's answer (an email,
 * an org name) shows as its source's fixed note; an owner's note as written.
 */
export function shownKeyNote(key: Pick<AgentKey, "provider" | "value" | "note">, grants: Readonly<Record<string, LegacyGrant>> = LEGACY_GRANTS): string | undefined {
  const facts = Object.values(grants).find((grant) => grant.signinSource && namesFacts(grant.signinSource, key))?.signinSource;
  return facts && legacyGeneratedNote(facts, key.note) ? facts.note : key.note;
}

/** The folders of every sign-in store this build knows beside household.yaml: the built-in sources' and the plugin key sources' (shipped facts). */
export const knownSigninFolders = (): string[] => [...new Set(knownSigninStores().map((store) => store.folder))];

/** The data contributors of a backup (app/backup-data.ts): the sign-ins' stores, each by its source's declaration. */
export const knownDataContributors = (): DataContributor[] =>
  backupContributors(knownSigninStores().map((store) => ({ id: store.source, folder: store.folder, backup: store.backup, provider: store.provider, marker: store.marker, plugin: store.plugin })));

/** The credential source whose sign-in `value` is (it starts with the source's marker), from the sources' table alone. */
export const markerSource = (value: string, sources: readonly CredentialSource[] = knownCredentialSources()): CredentialSource | undefined =>
  sources.find((source) => value.startsWith(source.marker.prefix));

/**
 * The words of the sign-in commands and routes before sign-ins were found by source id, kept as aliases for one
 * release: `house key <word> <name>`, `/api/keys/<word>/signin…` and `/api/keys/:key/<word>-signin…` (code sign-ins),
 * `/api/onboarding/<word>/login…` (device sign-ins). Each names its source's id.
 */
export const LEGACY_SIGNIN_WORDS: ReadonlyMap<string, string> = new Map([["claude", "claude-signin"], ["codex", "codex-chatgpt"]]);

/**
 * What setup offers for a model (the admin's setup and Keys, `house onboard`): the key kinds of the harnesses of
 * `agents`, and every source's sign-in whatever harness is on (p6-design.md A.2.5), under its provider; a sign-in whose
 * harness is not among them is offered as its installed harness's (its plugin's label).
 */
export const setupCatalogOf = (agents: HarnessMap = knownAgents()): SetupCatalog => {
  const installed = (harness: string) => agents.installed?.().find((each) => each.name === harness);
  // A harness whose plugin failed (an older Household's local copy of its id installed, say): its plugin's words, which
  // say the way out; turning it on would not help.
  return setupCatalog(agents.values(), knownCredentialSources(), (harness) => agents.get(harness)?.label ?? installed(harness)?.pluginLabel ?? harness, (harness) => installed(harness)?.plugin,
    (harness) => (agents.has(harness) || !installed(harness)?.failed ? undefined : installed(harness)?.problem ?? "its plugin failed (house plugin shows why)"));
};

/** The environment variable name prefixes the harnesses of `agents` keep for themselves (`AgentAdapter.reservedEnv`), each once. */
export const reservedEnvOf = (agents: HarnessMap = knownAgents()): string[] => [...new Set([...[...agents.values()].flatMap((agent) => agent.reservedEnv ?? []), ...(agents.installed?.() ?? []).flatMap((each) => each.reservedEnv)])];

/** The answers the harnesses of `agents` take in their stride (`AgentAdapter.expectedMisses`). */
export const expectedMissesOf = (agents: HarnessMap = knownAgents()): ExpectedMiss[] => [...agents.values()].flatMap((agent) => agent.expectedMisses ?? []);

/**
 * A pet from the config together with the adapter that runs it, the model it runs (one of the adapter's) and the
 * key it runs on: its name and how the agent uses it (never its value).
 */
export interface PlacedPet<A extends HarnessFacts = AgentAdapter> {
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
  agent: A;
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
export interface Placement<A extends HarnessFacts = AgentAdapter> {
  placed: PlacedPet<A>[];
  unavailable: UnplacedPet[];
}

/**
 * Resolves every pet's agent, model and key. A pet whose agent or model is unknown, or whose key is missing,
 * ambiguous or not the agent's, is not placed: it is listed unavailable, with what it needs, every such pet at once.
 */
export function placePets<A extends HarnessFacts>(agents: HarnessMap<A>, { houses, keys }: Pick<Household, "houses" | "keys">, kinds: ChannelKinds = new Map(), sections: PromptSections = NO_SECTIONS): Placement<A> {
  const unavailable: UnplacedPet[] = [];
  const placed = houses.flatMap((house) =>
    house.pets.flatMap((pet) => {
      const found = agentOf(agents, pet, keys, house.name);
      if ("problem" in found) {
        unavailable.push({ house: house.name, pet: pet.name, state: unavailableState(found.needs, found.problem) });
        return [];
      }
      return [placedOf(house, pet, found, kinds, sections)];
    }),
  );
  return { placed, unavailable };
}

/**
 * The prompt sections the plugins on contribute to a workspace's agents (their switch on there): none by default. And
 * `unavailable`: the switches core keeps reading whose plugin is not on now (`KEPT_SWITCHES`), of which the agents are
 * told nothing, as of any plugin off (none when not given: each is said as its switch is); and `scheduledTasks`:
 * whether bots' scheduled tasks are on (what a firing task means is then said; not when not given).
 */
export type PromptSections = ((house: House) => readonly ContributedSection[]) & { readonly unavailable?: () => readonly KeptSwitch[]; readonly scheduledTasks?: () => boolean };
const NO_SECTIONS: PromptSections = () => [];

/** A pet as placed on what `agentOf` resolved for it; everything else (its folders, secrets, prompt, size) as configured. */
function placedOf<A extends HarnessFacts>(house: House, pet: Pet, found: Resolved<A>, kinds: ChannelKinds, sections: PromptSections): PlacedPet<A> {
  const secrets = house.secrets ?? [];
  const mode = found.mode === undefined ? {} : { mode: found.mode };
  const role: PromptRole = pet.scout ? { kind: "scout", name: pet.scout.definition, parent: pet.scout.parent, house: house.name, instructions: pet.scout.instructions }
    : pet.sideworker ? { kind: "sideworker", name: pet.name, parent: pet.sideworker.parent, house: house.name, cwd: pet.sideworker.cwd, ...(pet.sideworker.branch ? { branch: pet.sideworker.branch } : {}) }
    : { kind: "pet" };
  const volumes = volumesOf(house, pet).map(({ name, path, access }) => ({ name, path, access }));
  const oneWay = role.kind === "pet" && house.channels.some((channel) => channel.pets.includes(pet.name) && kinds.get(channel.kind)?.oneWay === true);
  const contributed = sections(house);
  const unavailable = sections.unavailable?.() ?? [];
  const scheduledTasks = sections.scheduledTasks?.() === true;
  return { instructions: systemPrompt({ role, features: { ...houseFeatures(house), ...keptSwitches(house) }, ...(unavailable.length ? { unavailable } : {}), volumes, ...(oneWay ? { oneWay } : {}), ...(role.kind === "pet" && pet.lifecycle ? { lifecycle: pet.lifecycle } : {}), ...(contributed.length ? { contributed } : {}), ...(scheduledTasks ? { scheduledTasks } : {}) }), house: house.name, pet: pet.name, ...(volumes.length ? { volumes } : {}), ...(pet.sideworker ? { sideworker: pet.sideworker } : {}), ...(pet.scout ? { scout: pet.scout } : {}), ...(pet.enabled === undefined ? {} : { enabled: pet.enabled }), ...(pet.cpus === undefined ? {} : { cpus: pet.cpus }), ...(pet.memoryMiB === undefined ? {} : { memoryMiB: pet.memoryMiB }), ...(pet.environment === undefined ? {} : { environment: pet.environment }), agent: found.agent, model: found.model, ...(found.reasoningEffort === undefined ? {} : { reasoningEffort: found.reasoningEffort }), ...mode, ...(found.settings === undefined ? {} : { settings: found.settings }), key: found.key.name, keyUse: placedKeyUse(found.use, found.agent, found.settings, !!pet.scout), secrets: pet.scout ? stillBound(pet.scout.gatewaySecrets ?? [], secrets) : houseSecrets(secrets) };
}

/**
 * What a bot or sideworker last ran on, as a launch of it took effect (by its incarnation): its harness, and the model
 * and reasoning effort a typo in the config may fall back to. Nothing else of it is ever kept.
 */
export interface LastGood {
  harness: string;
  model: string;
  reasoningEffort?: string;
}

/** The bots as one reload places them: those that run, those on their last working model or effort, those that cannot. */
export interface Effective extends Placement {
  /**
   * Bots placed (in `placed` too) on their last working model or reasoning effort while the config's is wrong; the
   * config's problem, as their owner is shown it. Every other value is the config's.
   */
  onLast: UnplacedPet[];
  /**
   * Bots kept as they are (in neither list): what they run on is not working (`AgentProblem.kept`). The reload keeps each
   * on its last committed placement, with no lifecycle call and its delivery held (p6-design.md §2.10).
   */
  kept: KeptPet[];
}

/**
 * Of a scout run's approved secrets (`placed`, each with the binding it was approved with), those the workspace's
 * secrets (`configured`) still hold with that binding (amendment 4): on the hosts frozen at Run, never more. One gone or
 * rebound since goes at once (the run itself is ended by `Scouts`); a rotation of its value keeps it.
 */
export function stillBound(placed: readonly PlacedSecret[], configured: readonly Secret[]): PlacedSecret[] {
  return placed.filter((selected) => { const now = configured.find((secret) => secret.name === selected.name); return !!now && selected.binding !== undefined && secretBinding(now) === selected.binding; });
}

/**
 * Of the workspace secrets a kept bot was placed with (`last`), those its workspace's config (`house`) still gives it as
 * they were: a bot's or sideworker's only those for every agent (`houseSecrets`: none hidden from bots); a scout run's
 * only those still bound as approved (`stillBound`) and that its owner still lets scouts use now (`scoutsMay`, the
 * same "Scouts may use" a fresh placement asks; none without it). A secret removed, changed, hidden or opted out of
 * since goes at once: a kept placement never holds one a fresh one would not.
 */
export function keptSecrets(last: PlacedPet, house: Pick<House, "name" | "secrets"> | undefined, scoutsMay?: (house: string, secret: Secret) => boolean): PlacedSecret[] {
  const configured = house?.secrets ?? [];
  if (last.scout) return house && scoutsMay ? stillBound(last.secrets ?? [], configured).filter((placed) => scoutsMay(house.name, configured.find((secret) => secret.name === placed.name)!)) : [];
  const allowed = houseSecrets(configured);
  return (last.secrets ?? []).filter((secret) => allowed.some((now) => now.name === secret.name && JSON.stringify([now.hosts, now.header, now.env]) === JSON.stringify([secret.hosts, secret.header, secret.env])));
}

/** A bot of the config kept as it is, and why; `label`: its harness's, as people know it. */
export interface KeptPet {
  house: string;
  pet: string;
  state: Kept;
  label: string;
}

/**
 * Places the config bot by bot: one that cannot run never holds up the rest. A bot whose model or reasoning effort is
 * wrong runs on the last one a launch of it took effect with (`last`, for the same harness), but only when everything
 * else the config gives it resolves as configured: its harness, permission mode, settings and key are never the old
 * ones, so a typo can never bring back what its owner changed. Any other problem makes it unavailable, and so are the
 * sideworkers and scout runs of an unavailable bot (`needs: "bot"`).
 */
export function placeEffective(agents: Agents, { houses, keys }: Pick<Household, "houses" | "keys">, kinds: ChannelKinds = new Map(), last: (house: string, pet: string) => LastGood | undefined = () => undefined, sections: PromptSections = NO_SECTIONS): Effective {
  const unavailable: UnplacedPet[] = [];
  const onLast: UnplacedPet[] = [];
  const kept: KeptPet[] = [];
  const placed = houses.flatMap((house) =>
    house.pets.flatMap((pet) => {
      const found = agentOf(agents, pet, keys, house.name);
      if (!("problem" in found)) return [placedOf(house, pet, found, kinds, sections)];
      if (found.kept) {
        kept.push({ house: house.name, pet: pet.name, state: keptState(found.problem), label: found.kept });
        return [];
      }
      const state = unavailableState(found.needs, found.problem);
      const working = lastWorking(agents, pet, keys, house.name, found, last(house.name, pet.name));
      if (working) {
        onLast.push({ house: house.name, pet: pet.name, state });
        return [placedOf(house, pet, working, kinds, sections)];
      }
      unavailable.push({ house: house.name, pet: pet.name, state });
      return [];
    }),
  );
  const held = withoutHelpersOf(placed, unavailable);
  return { placed: held.placed, unavailable: [...unavailable, ...held.unavailable], onLast, kept };
}

/**
 * What `pet` resolves to with its last working model, then reasoning effort, put back for the one `agentOf` finds wrong
 * (each at most once): undefined unless all the rest resolves as configured, on the same harness.
 */
function lastWorking(agents: Agents, pet: Pet, keys: AgentKey[], house: string, problem: AgentProblem, last: LastGood | undefined): Resolved | undefined {
  if (!last || last.harness !== (pet.agent ?? DEFAULT_AGENT)) return undefined;
  let candidate: Pet = pet;
  let found: Resolved | AgentProblem = problem;
  while ("problem" in found) {
    if (found.needs === "model" && candidate.model !== last.model) candidate = { ...candidate, model: last.model };
    else if (found.needs === "reasoning effort" && candidate.reasoningEffort !== last.reasoningEffort) {
      const { reasoningEffort: _wrong, ...rest } = candidate;
      candidate = last.reasoningEffort === undefined ? rest : { ...rest, reasoningEffort: last.reasoningEffort };
    } else return undefined;
    found = agentOf(agents, candidate, keys, house);
  }
  return found;
}

/**
 * `placed` without the sideworkers and scout runs whose bot is among `held` (by name, in its workspace): those are
 * unavailable too (`needs: "bot"`), whatever their own harness and key, so no helper acts for a bot that cannot run.
 */
export function withoutHelpersOf<A extends HarnessFacts>(placed: readonly PlacedPet<A>[], held: readonly { house: string; pet: string }[]): Placement<A> {
  const names = new Set(held.map(({ house, pet }) => `${house}/${pet}`));
  const unavailable: UnplacedPet[] = [];
  let kept = [...placed];
  for (let changed = true; changed;) {
    changed = false;
    kept = kept.filter((pet) => {
      const parent = pet.sideworker?.parent ?? pet.scout?.parent;
      if (parent === undefined || !names.has(`${pet.house}/${parent}`)) return true;
      names.add(`${pet.house}/${pet.pet}`);
      unavailable.push({ house: pet.house, pet: pet.pet, state: unavailableState("bot", `its bot ${parent} is unavailable`) });
      changed = true;
      return false;
    });
  }
  return { placed: kept, unavailable };
}

/**
 * `effective` with every agent of the workspaces `held` (by name, with why) unavailable (`needs: "workspace"`): a
 * workspace whose config cannot apply, with nothing applied of it to keep, runs none of its agents.
 */
export function withHeldWorkspaces(effective: Effective, held: ReadonlyMap<string, string>): Effective {
  if (held.size === 0) return effective;
  const isHeld = (each: { house: string }) => held.has(each.house);
  const off = (house: string, pet: string): UnplacedPet => ({ house, pet, state: unavailableState("workspace", held.get(house)!) });
  return {
    placed: effective.placed.filter((pet) => !isHeld(pet)),
    onLast: effective.onLast.filter((pet) => !isHeld(pet)),
    kept: effective.kept.filter((pet) => !isHeld(pet)),
    unavailable: [
      ...effective.unavailable.filter((each) => !isHeld(each)),
      ...[...effective.placed, ...effective.unavailable, ...effective.kept].filter(isHeld).map(({ house, pet }) => off(house, pet)),
    ],
  };
}

/**
 * Of the bots about to be published, those that can run on the sign-ins' tokens as staged now (`tokens`, one snapshot,
 * by key) and those that cannot: a bot on a sign-in its harness never runs without a token (`withoutToken: "refuse"`)
 * that has none is unready, and so are its sideworkers and scout runs. Decided once, before any policy, credential or
 * caller directory is published, from the same snapshot those are made of.
 */
export function readiness(placed: readonly PlacedPet[], keys: readonly AgentKey[], tokens: ReadonlyMap<string, string>, sourceOff: (source: string) => SourceOff | undefined = () => undefined): { ready: PlacedPet[]; unready: UnplacedPet[] } {
  const unready: UnplacedPet[] = [];
  const own = placed.filter((pet) => {
    const value = keys.find((each) => each.name === pet.key)?.value;
    const signin = value === undefined ? undefined : sourceUseOf(pet.agent, value);
    if (signin?.withoutToken !== "refuse" || tokens.get(pet.key)) return true;
    const off = sourceOff(signin.source);
    unready.push({ house: pet.house, pet: pet.pet, state: unavailableState("key", `key '${pet.key}': ${off ? sourceOffWords(off) : `${signin.marker.label} is not signed in (no token)`}`) });
    return false;
  });
  const held = withoutHelpersOf(own, unready);
  return { ready: held.placed, unready: [...unready, ...held.unavailable] };
}

/**
 * A sign-in key bots run on that has no token on this Household: they get no answers until it is signed in again
 * (`house key signin <source> <key>`). `ended`: its sign-in has ended (its keeper said so), not only missing here.
 */
export interface SignedOutKey { key: string; label: string; source: string; ended?: true; /** Why a stored sign-in's token is served to no one (m7). */ withheld?: SigninWithheld; /** Its source's plugin is off: no token until it is on (p6-design.md §4.9). */ off?: SourceOff; bots: string[] }

/** A sign-in's source that is off (its plugin turned off), with that plugin when known. */
export interface SourceOff { plugin?: { id: string; label: string } }

/** Why a key whose source is off gets no token, and what turns it on: never "sign in again" (nothing is wrong with it). */
export const sourceOffWords = ({ plugin }: SourceOff) => plugin
  ? `its sign-in comes from plugin ${plugin.label}, which is off: turn it on (Settings → Plugins, or \`house plugin enable ${plugin.id}\`)`
  : "its sign-in comes from a plugin that is off: turn it on (Settings → Plugins)";

/**
 * What a bot's chat says, once each time its key's sign-in plugin is turned off (p6-design.md §4.9): no grace period, and
 * never "sign in again". `held`: the bot doesn't run without a token (`withoutToken: "refuse"`), so its messages wait;
 * one that runs on (`empty`) is given them, and its provider's answers are refused until the plugin is on.
 */
export const sourceOffNotice = (title: string, key: string, { plugin }: SourceOff, held: boolean) =>
  `${html(title)} gets no answers: key <b>${html(key)}</b> signs in through ${plugin ? `plugin <b>${html(plugin.label)}</b>` : "a plugin"}, which is off. ${held ? "Messages wait." : "Turn it on to get answers again."}`;

/** The sign-in source a key's value names by its marker (one of this build's sources), if any. */
export const signinSourceOf = (value: string): string | undefined => knownCredentialSources().find((source) => value.startsWith(source.marker.prefix))?.id;

/**
 * The sign-in keys `placed` bots run on with no live token now (`hasToken`): a harness that places its bots without one
 * (`withoutToken: "empty"`) runs them all the same, the gateway refusing every call (fail closed), so the owner is told
 * here. One that refuses has them unavailable instead (`readiness`) once its grace period is over: the daemon gives
 * those too, as they were placed, while they wait for the key.
 */
export function signedOutKeys(placed: readonly PlacedPet[], keys: readonly AgentKey[], hasToken: (key: string) => boolean, ended: (key: string) => boolean = () => false, withheld: (key: AgentKey) => SigninWithheld | undefined = () => undefined, sourceOff: (source: string) => SourceOff | undefined = () => undefined): SignedOutKey[] {
  const out = new Map<string, SignedOutKey>();
  for (const pet of placed) {
    const key = keys.find((each) => each.name === pet.key);
    const signin = key === undefined ? undefined : sourceUseOf(pet.agent, key.value);
    if (!key || !signin || hasToken(pet.key)) continue;
    const why = withheld(key);
    const off = sourceOff(signin.source);
    const entry = out.get(pet.key) ?? out.set(pet.key, { key: pet.key, label: signin.marker.label, source: signin.source, ...(ended(pet.key) ? { ended: true as const } : {}), ...(why ? { withheld: why } : {}), ...(off ? { off } : {}), bots: [] }).get(pet.key)!;
    entry.bots.push(`${pet.house}/${pet.pet}`);
  }
  return [...out.values()];
}

/**
 * Of the agents waiting for a sign-in's token, the chats told so: bots (a sideworker or scout run waits with its bot,
 * told there), never one of a paused workspace (`paused`, by name), whose chat says it is paused instead.
 */
export const lapseNoticeTargets = <T extends { house: string; scout?: unknown; sideworker?: unknown }>(waiting: readonly T[], paused: { has(house: string): boolean }): T[] =>
  waiting.filter((pet) => roleOf(pet) === "bot" && !paused.has(pet.house));

/** How a sign-in key `key` of source `source` is signed in again: the CLI's command and the admin's place. */
const signInAgain = (source: string, key: string) => `house key signin ${source} ${key}, or Settings → Keys in the admin`;

/** What a bot's chat says, once, when it is held for want of its sign-in's token (`title`: the bot's name as shown). */
export const signinLapsedNotice = (title: string, key: string, label: string, source?: string) =>
  `${html(title)} is unavailable: key <b>${html(key)}</b> (${html(label)}) is not signed in on this Household any more, so it would get no answers. Messages to it wait. It starts again by itself once the sign-in is renewed; if it isn't, sign in again: ${source ? `<code>house key signin ${html(source)} ${html(key)}</code>, or ` : ""}Settings → Keys in the admin.`;

/** What status and `house doctor` say of such a key: that its sign-in has ended when it has, and how to sign in again. */
export const signedOutLine = ({ key, label, source, ended, withheld, off, bots }: SignedOutKey) =>
  off ? `key ${key} (${label}): its bots (${bots.join(", ")}) get no answers: ${sourceOffWords(off)}`
    : withheld ? `key ${key} (${label}): its bots (${bots.join(", ")}) get no answers: ${withheldWords(withheld, signInAgain(source, key))}`
    : `key ${key} (${label}): ${ended ? "its sign-in has ended" : "not signed in on this Household"}, so its bots (${bots.join(", ")}) get no answers until it is signed in again: ${signInAgain(source, key)}`;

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
  /**
   * Not the config's problem: what it runs on is not working (its harness's plugin failed, or what that plugin described
   * threw as it judged the bot), by its label. Placement keeps the bot as it was last placed (p6-design.md §2.10); never
   * refused for.
   */
  kept?: string;
}

/** Why a bot is kept as it is, its harness's plugin `label` not working (`problem`: why, when known). */
export const keptReason = (label: string, problem?: string) => `its harness, ${label}, is ${notWorking(problem)}`;

/** What an answer meant for a kept bot is refused with (`Delivery.fenced`): `reason`, as `keptReason` says it. */
export const keptFence = (reason: string) => `The bot isn't answering: ${reason}. Nothing reaches it until that works again.`;

/** What a bot's chat says, once, as it is kept (`title`: the bot's name as shown; `label`: its harness's). */
export const keptNotice = (title: string, label: string) => `${html(title)} isn't answering: its harness, <b>${html(label)}</b>, is not working. Messages to it wait.`;
/** What a bot's chat is told when its harness's plugin is turned off while it runs (p6-design.md §4.9). */
export const harnessOffNotice = (title: string, label: string) => `${html(title)} is unavailable: its harness, <b>${html(label)}</b>, was turned off in Household. Messages to it wait.`;

/** A pet's agent, model, mode and key as they resolve, the defaults resolved. */
export interface Resolved<A extends HarnessFacts = AgentAdapter> { agent: A; model: string; reasoningEffort?: string; mode?: string; settings?: Record<string, string>; key: AgentKey; use: KeyUse }

/** A pet's agent, model, mode and key, the defaults resolved; or what is wrong with them (naming what would do). */
export function agentOf<A extends HarnessFacts>(agents: HarnessMap<A>, pet: Pet, keys: AgentKey[], house?: string): Resolved<A> | AgentProblem {
  const name = pet.agent ?? DEFAULT_AGENT;
  const agent = agents.get(name);
  if (!agent) {
    // A plugin's harness while the plugin is not on (p6-design.md §2.7): it needs that plugin, and nothing else of it is
    // judged meanwhile (its model, mode, settings and key are opaque until it is on again).
    // One whose plugin failed is kept as it is, not made unavailable (that would stop its VM): §2.10.
    const off = offHarness(agents, name);
    if (off?.failed) return { needs: "plugin", problem: keptReason(off.pluginLabel, off.problem), kept: off.pluginLabel };
    if (off) return { needs: "plugin", problem: `harness ${name} is plugin ${off.pluginLabel}'s, which is off: turn it on (Settings → Plugins, or \`house plugin enable ${off.plugin}\`)` };
    return { needs: "harness", problem: `unknown harness '${name}' (known harnesses: ${[...agents.keys()].join(", ")})` };
  }
  const model = pet.model ?? agent.defaultModel;
  // What a plugin's harness described may throw as it judges (its plugin degraded): the bot is then kept as it is,
  // never unavailable for it (§2.2).
  const threw = agent.judgeFailures?.() ?? 0;
  const failedJudging = (): AgentProblem | undefined => (agent.judgeFailures?.() ?? 0) > threw ? { needs: "plugin", problem: keptReason(agent.label, "what it describes failed as it judged this bot's settings"), kept: agent.label } : undefined;
  if (!agent.models.includes(model) && !agent.acceptsModel?.(model)) return failedJudging() ?? { needs: "model", problem: `unknown model '${model}' for harness ${name} (its models: ${agent.models.join(", ")})` };
  const reasoningEffort = pet.reasoningEffort;
  if (reasoningEffort !== undefined && !agent.acceptsReasoningEffort?.(model, reasoningEffort)) {
    const failed = failedJudging();
    if (failed) return failed;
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
  // A key of a provider no harness takes (`taken`) is said to be of none: never by the name its file holds.
  const key = keyFor(keys, pet.key, agent.providers, name, house, takenProviders(agents));
  if ("problem" in key) return { needs: "key", problem: key.problem };
  const use = keyUse(agent, key.provider, key.value);
  if ("problem" in use) return { needs: "key", problem: `key '${key.name}': ${use.problem}` };
  return { agent, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }), ...(mode === undefined ? {} : { mode }), ...settings, key, use };
}

/**
 * The agent's own settings the config sets, each one the agent has, with one of its options; or what is wrong
 * with them (naming what would do). `{}`: none set.
 */
function settingsOf(agent: HarnessFacts, given: Pet["settings"]): { settings?: Record<string, string> } | AgentProblem {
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

/**
 * A config problem of what `agentOf` found, or none: an agent on a harness of a plugin not on is no config problem (its
 * fields are opaque until the plugin is on: p6-design.md §2.7), so an edit elsewhere is never refused for it.
 */
const judged = (found: Resolved<HarnessFacts> | AgentProblem): string | undefined => ("problem" in found && found.needs !== "plugin" ? found.problem : undefined);

/** What the config check that needs the agents finds (a pet's agent, model or key wrong), one line each: for the ConfigStore. */
export const agentCheck = (agents: HarnessMap) => (household: Household) =>
  household.houses.flatMap((house) => [
    ...house.pets.flatMap((pet) => {
      const problem = judged(agentOf(agents, pet, household.keys, house.name));
      return problem ? [`bot ${house.name}/${pet.name}: ${problem}`] : [];
    }),
    ...sideworkerProfileProblems(agents, house, household.keys),
    // The workspace's scout harness (every scout's).
    ...(house.scoutAgent ? (() => { const problem = judged(agentOf(agents, { name: "scouts", ...house.scoutAgent }, household.keys, house.name)); return problem ? [`scouts of ${house.name}: ${problem}`] : []; })() : []),
  ]);

/** Profiles are validated through precisely the same adapter and credential contract as pets. */
export const sideworkerProfileProblems = (agents: HarnessMap, house: House, keys: AgentKey[]): string[] =>
  (house.sideworkerProfiles ?? []).flatMap(profile => {
    const problem = judged(agentOf(agents, profile, keys, house.name));
    return problem ? [`sideworker profile ${house.name}/${profile.name}: ${problem}`] : [];
  });

/**
 * The hosts a house's pets send their keys to (their keys' wire: the daemon adds them to its policy, so they are
 * reachable whatever its allowlist says), each once; a pet whose agent, model or key is wrong adds none.
 */
export function agentHosts(agents: HarnessMap, house: House, keys: AgentKey[]): Endpoint[] {
  const hosts: Endpoint[] = [];
  for (const pet of house.pets) {
    const found = agentOf(agents, pet, keys, house.name);
    for (const { target } of "problem" in found ? [] : found.use.wire) {
      if (!hosts.some((host) => sameEndpoint(host, target))) hosts.push(target);
    }
  }
  return hosts;
}

/**
 * What kind of key a value is (`subscription`, `API key`), as the first harness of its provider tells; for a sign-in no
 * harness of `agents` accepts (its harness off, say), its source's label (`Claude sign-in`), from the sources' table
 * (p6-design.md A.2.5). Undefined when none can tell.
 */
export function keyKind(agents: HarnessMap, key: AgentKey, sources: readonly CredentialSource[] = knownCredentialSources()): string | undefined {
  for (const agent of agents.values()) {
    if (!agent.providers.includes(key.provider)) continue;
    const use = keyUse(agent, key.provider, key.value);
    if (!("problem" in use)) return use.kind;
  }
  const source = sources.find((each) => namesSource(each, key));
  return source?.marker.label;
}

/**
 * The harness whose subscription marker `key`'s value is (it starts with the marker's prefix), the marker and the
 * account it names (undefined when malformed); undefined for a value that is a credential.
 */
export function subscriptionOf<A extends HarnessFacts>(agents: HarnessMap<A>, key: Pick<AgentKey, "value"> & Partial<Pick<AgentKey, "provider">>): { agent: A; marker: SubscriptionMarker; account: string | undefined } | undefined {
  for (const agent of agents.values()) {
    // A key of a provider the harness does not take is never its sign-in (one no harness takes is nobody's).
    if (key.provider !== undefined && !agent.providers.includes(key.provider)) continue;
    const marker = sourceUseOf(agent, key.value)?.marker;
    if (marker) return { agent, marker, account: marker.account(key.value) };
  }
  return undefined;
}

/**
 * Why a key's value the owner typed (`house key add`, the admin's Keys page, onboarding) is not one, or nothing: a
 * reference Household writes itself for a sign-in it keeps (the marker of any source it has, from the sources' table,
 * whatever harness runs: p6-design.md A.2.5), which only that sign-in may write; or the placeholder a bot holds in
 * place of a key (as every installed harness's manifest declares them, its plugin on, off or failed, and as the
 * harnesses of `agents` say). Either is refused as it is
 * typed, never left to fail once a bot runs on it.
 */
export function typedKeyProblem(agents: HarnessMap, value: string, sources: readonly CredentialSource[] = knownCredentialSources(), bundled: readonly InstalledHarness[] = bundledHarnesses()): string | undefined {
  const typed = value.trim();
  const marked = markerSource(typed, sources);
  if (marked) return `that value is how Household refers to a ${marked.marker.label} it keeps itself, not a key: sign in through Household instead (on the Keys page of the admin, or with the sign-in command \`house help\` lists)`;
  const placeholder = "that value is the placeholder Household gives bots in place of a key, not a key: give the key itself";
  // Every installed harness's, as its manifest declares them, its plugin on, off or failed; and every bundled one's,
  // whatever became of it this start (an override of it whose copy is missing reads as no manifest at all).
  for (const each of [...(agents.installed?.() ?? []), ...bundled]) {
    if (each.placeholders?.values.includes(typed) || placeholderMatches(each.placeholders, typed)) return placeholder;
  }
  for (const agent of agents.values()) {
    // One made per account is no value the harness takes as a key: asked before its acceptance is.
    if (agent.isPlaceholder?.(typed)) return placeholder;
    for (const provider of agent.providers) {
      const use = keyUse(agent, provider, typed);
      if (!("problem" in use) && Object.values(use.env).includes(typed)) return placeholder;
    }
  }
  return undefined;
}

/**
 * The pets whose traffic follows a policy of their own (`AgentProfile.network: "own"`), each with its own exact
 * subject: the house allowlist never grants them anything. Among pets only a scout run has one; Household's own
 * throwaway VMs (`utility`) are no pets, and the daemon gives them theirs. A scout's subject is one union (amendment 1):
 * its run's entries and its harness's provider hosts, every one with `reach: "public"` (an exact name never reaches this
 * machine or the local network, and a run entry over a provider host widens nothing); its temporary grants are added
 * by the gateway, pinned to the public addresses its owner approved.
 */
export function agentSubjects(pets: PlacedPet[]): (import("./gateway").SubjectSpec & { subject: AgentSubject })[] {
  return pets.flatMap(pet => {
    const { network, role } = profileOf(pet);
    if (network !== "own") return [];
    const intercept = [...pet.keyUse.wire.map(wire => wire.target), ...(pet.secrets ?? []).flatMap(secret => secret.hosts)];
    // Its own policy is its run's (without one, only its key's hosts: never its house's).
    const own = (pet.scout?.network.allow ?? []).map((entry) => ({ ...entry, reach: "public" as const }));
    const providers = pet.keyUse.wire.map((wire) => ({ ...wire.target, reach: "public" as const }));
    return [{ subject: { kind: "agent" as const, house: pet.house, pet: pet.pet, role }, policy: { kind: "allowlist" as const, allow: [...own, ...providers] }, intercept }];
  });
}
export { probeContexts } from "../core/agent";

/** The variables harness `agent` sets in its bots' VMs: as it declares them (`envNames`). */
export const harnessVariables = (agent: Pick<HarnessFacts, "envNames">): string[] => [...agent.envNames];

/** A workspace secret's variable that a harness sets too (`harnessVariableClashes`). */
export interface VariableClash { house: string; what: string; variable: string; harness: string }

/**
 * The secrets' variables (`env`) of `houses` that a harness of `agents`, or an installed one whose
 * plugin is off (by its plugin's label), sets in its bots' VMs too:
 * the harness's value is what its bots get (as it always was), never the placeholder. A new one is refused at write
 * (`configCheck`); one already there is said (`configWarnings`, status), never refused at launch.
 */
export function harnessVariableClashes(agents: HarnessMap, houses: readonly House[]): VariableClash[] {
  const setters = new Map<string, string[]>();
  const set = (name: string, label: string) => { if (!setters.get(name)?.includes(label)) setters.set(name, [...(setters.get(name) ?? []), label]); };
  for (const agent of agents.values()) for (const name of harnessVariables(agent)) set(name, agent.label);
  // An installed harness whose plugin is off sets them all the same once on (its manifest's envNames): a secret is never
  // given a variable a harness would quietly take, on or off (p6-design.md A.2.4).
  for (const each of agents.installed?.() ?? []) if (!agents.has(each.name)) for (const name of each.envNames) set(name, each.pluginLabel);
  return houses.flatMap((house) => [
    ...(house.secrets ?? []).map((secret) => ({ what: `secret ${secret.name}`, variable: secret.env })),
  ].flatMap(({ what, variable }) => (setters.get(variable) ?? []).map((harness) => ({ house: house.name, what, variable, harness }))));
}

/**
 * The secrets' variables of `houses` under a prefix an installed harness keeps for itself
 * (`reservedEnv`: core's adapters', and every installed plugin's from its manifest, on or off), with the harness. A new
 * one is refused at write (`configCheck`), so turning a plugin on never hides a secret behind its harness's names; one
 * already there (saved before that plugin was installed) is said (`configWarnings`, status), never refused at launch.
 */
export function reservedVariableClashes(agents: HarnessMap, houses: readonly House[]): (VariableClash & { prefix: string })[] {
  const owners = new Map<string, string>();
  for (const agent of agents.values()) for (const prefix of agent.reservedEnv ?? []) if (!owners.has(prefix)) owners.set(prefix, agent.label);
  for (const each of agents.installed?.() ?? []) for (const prefix of each.reservedEnv) if (!owners.has(prefix)) owners.set(prefix, each.pluginLabel);
  return houses.flatMap((house) => [
    ...(house.secrets ?? []).map((secret) => ({ what: `secret ${secret.name}`, variable: secret.env })),
  ].flatMap(({ what, variable }) => [...owners].filter(([prefix]) => variable.startsWith(prefix)).slice(0, 1).map(([prefix, harness]) => ({ house: house.name, what, variable, prefix, harness }))));
}

/** What an edit that adds a variable under a harness's prefix is refused with (`configCheck`), naming the harness. */
export const reservedVariableProblem = ({ house, what, variable, prefix, harness }: VariableClash & { prefix: string }) =>
  `workspace ${house}: ${what}: its variable ${variable} starts with ${prefix}, which harness ${harness} keeps for itself: give it another variable`;

/** What status and `house doctor` say of one already there: kept as it is, and why it should move. */
export const reservedVariableWarning = ({ house, what, variable, prefix, harness }: VariableClash & { prefix: string }) =>
  `workspace ${house}: ${what}: its variable ${variable} starts with ${prefix}, which harness ${harness} keeps for itself, so its bots may set it over the secret's placeholder: give it another variable`;

/**
 * Why a workspace secret may not take variable `env` because of a harness of `agents` or an installed one, in plain
 * words (one it sets itself, or one under a prefix it keeps), or undefined: what `configCheck` would refuse at write.
 */
export function harnessVariableWords(agents: HarnessMap, env: string): string | undefined {
  const probe = [{ name: "", secrets: [{ name: "", env }] }] as unknown as House[];
  const set = harnessVariableClashes(agents, probe)[0];
  if (set) return `${env} is one harness ${set.harness} sets itself`;
  const kept = reservedVariableClashes(agents, probe)[0];
  return kept ? `${env} starts with ${kept.prefix}, which harness ${kept.harness} keeps for itself` : undefined;
}

/** What an edit that adds such a variable is refused with (`configCheck`), naming the harness, never a value. */
export const variableClashProblem = ({ house, what, variable, harness }: VariableClash) =>
  `workspace ${house}: ${what}: its variable ${variable} is one harness ${harness} sets itself: give it another variable`;

/** What status and `house doctor` say of one already there: kept, and the harness's value wins in its bots, as before. */
export const variableClashWarning = ({ house, what, variable, harness }: VariableClash) =>
  `workspace ${house}: ${what}: its variable ${variable} is one harness ${harness} sets itself, so bots on ${harness} get the harness's value, not the secret's placeholder: give it another variable`;
