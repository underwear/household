import type { MessengerDescription } from "../core/messenger";
import { pluginSection, validateManifest, type PluginManifest } from "../core/plugin-manifest";
import type { Described, HouseholdPlugin } from "../core/plugin";
import type { RegisteredFeature } from "../core/house-features";
import type { ChannelRegistry } from "./kinds";
import { pluginLib } from "./plugin-host";
import { bundledPlugins, LEGACY_GRANTS, type BundledPlugin } from "./plugins";
import { VERSION } from "./version";

/*
 * What the bundled plugins describe, for what reads household.yaml with no daemon to ask (the CLI's own reads and
 * edits, `house doctor`): the kinds, platforms and kept switches of each one the config wants on (`plugins.<id>.enabled`,
 * else its manifest's default), and for each one off, which names it would bring. `describe(lib)` is static (no ctx, no
 * IO) and a bundled plugin is Household's own code, so it runs here as it is; a local plugin's code runs only in the
 * daemon, after its checks. One whose manifest or describe fails is left out: its names read as of a plugin not on.
 */

/** A bundled plugin as read here: its id and label, whether the config wants it on, and what it describes when it is. */
export interface BundledRead {
  id: string;
  label: string;
  on: boolean;
  /** Its names (H1): the kinds, platforms and switches it provides, on or off. */
  kinds: string[];
  platforms: string[];
  switches: string[];
  described?: Described;
}

/** Reads the bundled plugins against the config's `plugins` sections. */
export async function readBundled(sections: Readonly<Record<string, unknown>> | undefined, bundled: readonly BundledPlugin[] = bundledPlugins()): Promise<BundledRead[]> {
  const out: BundledRead[] = [];
  for (const each of bundled) {
    let manifest: PluginManifest;
    try {
      const own = (each.manifest as { household?: { id?: unknown } } | undefined)?.household?.id;
      const legacy = typeof own === "string" && Object.hasOwn(LEGACY_GRANTS, own) ? LEGACY_GRANTS[own] : undefined;
      manifest = validateManifest(each.manifest, { version: VERSION, reservedIds: new Set(), bundled: true, ...(legacy?.features ? { legacyFeatures: legacy.features } : {}), ...(legacy?.tables ? { legacyTables: legacy.tables } : {}) });
    } catch { continue; }
    let on: boolean;
    try { on = pluginSection(sections && Object.hasOwn(sections, manifest.id) ? sections[manifest.id] : undefined).enabled ?? manifest.defaultEnabled; } catch { on = false; }
    const provides = manifest.provides;
    const read: BundledRead = {
      id: manifest.id, label: manifest.label, on,
      kinds: provides.channelKinds ?? [], platforms: provides.platforms ?? [], switches: [...(provides.switch ? [manifest.id] : []), ...(provides.features ?? [])],
    };
    if (on) {
      try {
        const module = (await each.load()) as HouseholdPlugin;
        if (typeof module?.describe === "function") read.described = module.describe(pluginLib());
      } catch { read.on = false; }
    }
    out.push(read);
  }
  return out;
}

/** The messengers the bundled plugins on describe, as a channel registry takes them. */
export const describedMessengers = (read: readonly BundledRead[]): MessengerDescription[] =>
  read.flatMap(({ described }) => (described?.messenger ? [{ platforms: described.messenger.platforms, kinds: described.messenger.kinds.map((kind) => ({ spec: kind.spec, schema: kind.schema as MessengerDescription["kinds"][number]["schema"], checks: kind.checks ?? {} })) }] : []));

/** The switches the bundled plugins on keep from before they were plugins (`httpChannels`), as the features registry lists them. */
export const keptSwitches = (read: readonly BundledRead[]): RegisteredFeature[] =>
  read.flatMap(({ id, described }) => (described?.features ?? []).map((feature) => ({ name: feature.name, label: feature.label, description: feature.description, default: feature.default, plugin: id, botsOnly: true as const })));

/** The bundled plugin off whose name of `what` this is (`PluginHost.offOwner`'s offline twin). */
export function offBundled(read: readonly BundledRead[], what: "switch" | "kind" | "platform", name: string): { id: string; label: string } | undefined {
  const found = read.find((each) => !each.on && (what === "switch" ? each.switches : what === "kind" ? each.kinds : each.platforms).includes(name));
  return found ? { id: found.id, label: found.label } : undefined;
}

/**
 * The CLI's channel registry with the bundled plugins the config wants on (their kinds and platforms known, as the
 * daemon knows them), and the plugin each kind of one off needs. The config is read once first, with core's kinds only,
 * for its `plugins` sections; a config that cannot be read leaves the registry as it was (the caller's read says why).
 */
export async function attachBundled(registry: ChannelRegistry, sections: () => Promise<Readonly<Record<string, unknown>> | undefined>, bundled: readonly BundledPlugin[] = bundledPlugins()): Promise<BundledRead[]> {
  let read: BundledRead[];
  try { read = await readBundled(await sections(), bundled); } catch { return []; }
  const messengers = describedMessengers(read);
  registry.attach({ described: () => messengers, messengers: () => new Map(), needs: (kind) => offBundled(read, "kind", kind) });
  return read;
}
