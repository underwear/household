import { attachBundled, describedHarnesses, HarnessHolder, type BundledRead } from "../app/bundled-kinds";
import { DENY_WRITES } from "../app/config-writes";
import { ChannelRegistry, configCheck, householdConfig, type KnownBots } from "../app/kinds";
import { legacyBlocks } from "../app/plugin-inherited";
import { bundledManifest, bundledPlugins } from "../app/plugins";
import type { ChannelKinds } from "../core/channels";
import type { Household } from "../core/household";
import type { ConfigStore, WriteGate } from "../infra/config-store";

/**
 * The `house` process's own store of household.yaml: for reading only. Its every edit is refused before anything of it
 * runs (`DENY_WRITES`): a change goes through `editOrRoute` (the daemon's lock first), with a store made inside its scope.
 */
export function readingStore(configFile: string, check: (household: Household) => string[], kinds: () => ChannelKinds, prepare?: () => Promise<unknown>, known?: KnownBots): ConfigStore {
  return householdConfig(configFile, check, undefined, kinds, prepare, DENY_WRITES, known);
}

/** The bundled plugins' facts as household.yaml asks for them (kinds, platforms, harnesses), as one read made them. */
export interface Facts { registry: ChannelRegistry; harnesses: HarnessHolder; read: BundledRead[] }

/**
 * The bundled plugins' facts as household.yaml asks for them now, read afresh: with `database`, also whether an older
 * Household's local copy of a plugin's id keeps it from starting, read from that database (only inside a change's scope:
 * the daemon's lock held, no restore marked, no backup running).
 */
export async function pluginFacts(configFile: string, database?: string): Promise<Facts> {
  const fresh: Facts = { registry: new ChannelRegistry(), harnesses: new HarnessHolder(), read: [] };
  fresh.read = await attachBundled(fresh.registry, async () => (await householdConfig(configFile).load()).plugins, undefined, database === undefined ? undefined : () => legacyBlocks(database, bundledPlugins(), bundledManifest));
  fresh.harnesses.fill(describedHarnesses(fresh.read));
  return fresh;
}

/** A store reading household.yaml with `facts` (its kinds, platforms, harnesses): for reading only (`readingStore`). */
export function readerWith(configFile: string, facts: Facts): ConfigStore {
  return readingStore(configFile, configCheck(facts.harnesses.agents, undefined, facts.registry.platforms, facts.registry.kinds), facts.registry.kinds, undefined, facts.registry);
}

/** A change's own store, made inside its scope with the facts read there, writing only as `gate` admits. */
export function changeStore(configFile: string, facts: Facts, gate: WriteGate): ConfigStore {
  return householdConfig(configFile, configCheck(facts.harnesses.agents, undefined, facts.registry.platforms, facts.registry.kinds), undefined, facts.registry.kinds, undefined, gate, facts.registry);
}
