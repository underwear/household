import { z } from "zod";
import { roleOf } from "./agent-profile";

/**
 * House-owned capabilities. Skills stay discoverable even when their capability is disabled. Each is off in a new
 * workspace (`default`, written out when one is made: `NEW_WORKSPACE_FEATURES`); a workspace made before sideworkers
 * were off by default has its switches written out as they were (config migration 15), so it keeps what it had.
 */
export const HOUSE_FEATURES = {
  scouts: { label: "Scouts", description: "Bots can call specialists with their own access. You review everything that passes between them.", default: false },
  sideworkers: { label: "Sideworkers", description: "A bot can start sideworkers: harnesses in VMs of their own. Off pauses the running ones.", default: false },
} as const;
export type HouseFeature = keyof typeof HOUSE_FEATURES;
/**
 * The switches a plugin brings that core still reads itself (p5-design.md §3.2, n3, m1), each as household.yaml has
 * always had it, with its words and its legacy default: `preview`, which the plugin `preview` registers (its
 * `describe`) and only core's preview kind reads (`previewSwitch`); `inboxes`, which the plugin `inbox` registers and
 * core reads for what it decides of inbox events whether that plugin is on or not (`inboxesSwitch`). While its plugin is off the features registry keeps
 * it listed and writable, said so (`RegisteredFeature.off`), and core goes on reading it: the owner's decision holds
 * whether the plugin is on or not.
 */
export const KEPT_SWITCHES = {
  preview: { label: "HTTP previews", description: "A bot can show you a web app from its VM by a link, for 15 minutes, once you approve it. Off closes open links.", default: false },
  inboxes: { label: "Inboxes", description: "Household watches mail, feeds, alerts and other sources, and brings new events to the bots you subscribe. Off stops checking; settings and undelivered events wait.", default: false },
} as const;
export type KeptSwitch = keyof typeof KEPT_SWITCHES;
/** Whether `name` is a switch core keeps reading though a plugin brings it (`KEPT_SWITCHES`). */
export const isKeptSwitch = (name: string): name is KeptSwitch => Object.hasOwn(KEPT_SWITCHES, name);
export type HouseFeatures = { -readonly [K in HouseFeature]: boolean };
/**
 * The switches a new workspace is made with: each of Household's own at its default, written out, so it reads the same
 * whatever a later migration or default does with workspaces that set none.
 */
export const NEW_WORKSPACE_FEATURES: Readonly<HouseFeatures> = Object.fromEntries(Object.entries(HOUSE_FEATURES).map(([name, feature]) => [name, feature.default])) as HouseFeatures;
/**
 * A workspace's `features` as household.yaml has them: a switch (true or false) by name. The names `HOUSE_FEATURES`
 * registers are read, each with its default when absent; any other (a feature this build does not have: removed, or
 * the config from a newer Household) is kept as written and ignored (`unknownFeatures`).
 */
export type FeatureSwitches = Record<string, boolean>;
export interface PreviewSettings { bindAddress: string; publicHost: string }
export const DEFAULT_PREVIEW_SETTINGS: PreviewSettings = { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" };
const FEATURE_NAMES = Object.keys(HOUSE_FEATURES) as HouseFeature[];
/** Whether `name` is a feature this build has (a registered one, never one an object has from its prototype). */
export const isHouseFeature = (name: string): name is HouseFeature => Object.hasOwn(HOUSE_FEATURES, name);
/**
 * The workspace's `inboxes` switch as core reads it itself (p5-design.md §3.2, n3): its withdrawal of inbox events
 * (`inboxStillFor`) is the owner's decision whether the plugin that polls inboxes is on or not. A fixed reader with its
 * legacy default (off), never `HOUSE_FEATURES`, which loses the name once Inboxes is a plugin.
 */
export const inboxesSwitch = (house: { features?: FeatureSwitches }): boolean =>
  (house.features && Object.hasOwn(house.features, "inboxes") ? house.features.inboxes : undefined) ?? KEPT_SWITCHES.inboxes.default;
/**
 * The workspace's `preview` switch as core reads it itself (p5-design.md §3.2, n3, m1): whether its bots may ask for HTTP
 * previews is the owner's decision core's preview kind admits by (`Previews`), whether the plugin that offers the tools
 * is on or not. A fixed reader with its legacy default (off).
 */
export const previewSwitch = (house: { features?: FeatureSwitches }): boolean =>
  (house.features && Object.hasOwn(house.features, "preview") ? house.features.preview : undefined) ?? KEPT_SWITCHES.preview.default;
/** The switches core keeps reading itself (`KEPT_SWITCHES`), as the workspace sets them, else their legacy defaults. */
export const keptSwitches = (house: { features?: FeatureSwitches }): Record<KeptSwitch, boolean> => ({ preview: previewSwitch(house), inboxes: inboxesSwitch(house) });
/** The workspace's features this build has: each as its config sets it, else its registered default. */
export const houseFeatures = (house: { features?: FeatureSwitches }): HouseFeatures =>
  Object.fromEntries(FEATURE_NAMES.map((name) => [name, (house.features && Object.hasOwn(house.features, name) ? house.features[name] : undefined) ?? HOUSE_FEATURES[name].default])) as HouseFeatures;
/**
 * Whether the workspace feature is on for `caller`: a bot configured in its workspace (one of `houses`, as last
 * applied) whose features have it on. A helper (a sideworker, a scout run) is no configured bot, and a name no
 * workspace configures has no workspace: neither gets a workspace feature's tools.
 */
export const featureEnabled = (houses: readonly { name: string; features?: FeatureSwitches; pets: readonly { name: string; scout?: unknown; sideworker?: unknown }[] }[] | undefined, caller: { house: string; pet: string }, feature: HouseFeature): boolean =>
  !!houses?.some((house) => house.name === caller.house && houseFeatures(house)[feature] && house.pets.some((pet) => pet.name === caller.pet && roleOf(pet) === "bot"));
/** The names in the workspace's `features` that this build does not have (`known`: core's, else a registry's), in the config's order. */
export const unknownFeatures = (house: { features?: FeatureSwitches }, known: (name: string) => boolean = isHouseFeature): string[] => Object.keys(house.features ?? {}).filter((name) => !known(name));
export const previewSettings = (house: { preview?: PreviewSettings }): PreviewSettings => ({ ...DEFAULT_PREVIEW_SETTINGS, ...house.preview });
/** The features a save may set: `names`, each a switch; any other name is refused. */
const switchesSchema = (names: readonly string[]) => z.strictObject(Object.fromEntries(names.map((name) => [name, z.boolean().optional()])) as Record<string, z.ZodOptional<z.ZodBoolean>>);
/**
 * The features a save sets: only those this build has (Household's own, and those it keeps reading though a plugin brings
 * them: `preview`), each a switch; any other name is refused (as it always was).
 */
export const houseFeaturesSchema = z.strictObject({ scouts: z.boolean().optional(), preview: z.boolean().optional(), sideworkers: z.boolean().optional(), inboxes: z.boolean().optional() });
/** `features` as household.yaml has them (`FeatureSwitches`): any name, each a switch. */
export const featureSwitchesSchema = z.record(z.string(), z.boolean());
// Owner-selected hostname or IP only: no scheme, path, credentials or port. IPv6 is entered without brackets.
const host = z.string().trim().min(1).max(253).refine(value => {
  if (value.includes(":")) {
    try { return new URL(`http://[${value}]`).hostname.startsWith("["); } catch { return false; }
  }
  return /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i.test(value);
}, "Use a hostname or IP address, without a scheme, port or path");
export const previewSettingsSchema = z.strictObject({ bindAddress: z.union([z.ipv4(), z.ipv6()], { error: "Use an IPv4 or IPv6 listening address" }), publicHost: host.refine(value => !["0.0.0.0", "::"].includes(value), "Use a reachable hostname or IP for preview links") });
export const houseFeatureSettingsSchema = z.strictObject({ features: houseFeaturesSchema, preview: previewSettingsSchema });
/** A save of a workspace's features and preview settings, its switches those of `names` (a registry's: core's and the plugins' on). */
export const featureSettingsSchema = (names: readonly string[]) => z.strictObject({ features: switchesSchema(names), preview: previewSettingsSchema });
export type FeatureSettings = { features: Partial<Record<string, boolean>>; preview: PreviewSettings };

/** A workspace switch as the features list shows it (`GET /api/features`): one of Household's own, or a plugin's (its id). */
export interface RegisteredFeature {
  name: string;
  label: string;
  /** What it does, in the owner's words. */
  description: string;
  default: boolean;
  /** The plugin that brings it: its own switch (`provides.switch`, named by its id), or one it keeps from before (`features`). */
  plugin?: string;
  /**
   * On for a workspace's bots only, as Household's own switches are (`featureEnabled`): a switch a plugin keeps from
   * before it was one keeps that rule (D-71, the HTTP channel's `httpChannels`). Without it a plugin's switch is on for
   * every agent of the workspace (M3).
   */
  botsOnly?: true;
  /**
   * A switch core keeps reading (`KEPT_SWITCHES`) while the plugin that brings it is off or not working: why it does
   * nothing more now, in the owner's words ("plugin HTTP previews is off"). It stays listed and writable all the same.
   */
  off?: string;
  /**
   * A switch core keeps reading (`KEPT_SWITCHES`: `preview`): it gates none of its plugin's tools; what it changes is
   * what core allows and what bots are told (their instructions), as Household's own switches do.
   */
  kept?: true;
}

/** Household's own features in the order the owner sees them. */
const SHOWN_ORDER: readonly HouseFeature[] = ["sideworkers", "scouts"];

/**
 * The workspace switches there are now (D5): Household's own (`HOUSE_FEATURES`), then those the plugins on contribute,
 * by plugin id, asked of `contributed` each time (a plugin turned on or off changes the list at once). A contributed name
 * that is one of Household's own is not taken. Whether a switch is on for a caller depends on whose it is: one of
 * Household's own is a bot's only (`featureEnabled`, as it always was), and so is one a plugin keeps from before it was
 * one (`botsOnly`: `httpChannels`, D-71); a plugin's own is on for every agent of the workspace (bots, sideworkers,
 * scouts alike, as far as each one's profile allows its tools: M3).
 */
export class FeatureRegistry {
  /**
   * `offOwner`: the installed plugin not on now whose switch a name is (its id and label, whether it failed), for a switch
   * core keeps reading while that plugin is off (`KEPT_SWITCHES`).
   */
  constructor(private readonly contributed: () => readonly RegisteredFeature[] = () => [], private readonly offOwner: (name: string) => { id: string; label: string; failed?: true } | undefined = () => undefined) {}

  /**
   * Every switch there is now, Household's own first, then the plugins' on; then each switch core keeps reading that no
   * plugin on brings (`KEPT_SWITCHES`: `preview`, its plugin off or not working), in core's words with its legacy
   * default, a bot's only as before, said so: listed and writable all the same (p5-design.md §3.2, n3).
   */
  list(): RegisteredFeature[] {
    const own = [...SHOWN_ORDER, ...FEATURE_NAMES.filter((name) => !SHOWN_ORDER.includes(name))].map((name) => ({ name, label: HOUSE_FEATURES[name].label, description: HOUSE_FEATURES[name].description, default: HOUSE_FEATURES[name].default as boolean }));
    // A switch core keeps reading keeps core's legacy default whoever brings it: a plugin (an override, say) describing
    // another would show a workspace that never set it one state while core reads the other.
    const contributed = this.contributed().filter((feature) => !isHouseFeature(feature.name)).map((feature) => (isKeptSwitch(feature.name) ? { ...feature, default: KEPT_SWITCHES[feature.name].default, kept: true as const } : { ...feature }));
    const plugins = contributed.filter((feature, index) => contributed.findIndex((each) => each.name === feature.name) === index);
    const kept = (Object.keys(KEPT_SWITCHES) as KeptSwitch[]).filter((name) => !plugins.some((feature) => feature.name === name)).map((name): RegisteredFeature => {
      const owner = this.offOwner(name);
      return { name, label: KEPT_SWITCHES[name].label, description: KEPT_SWITCHES[name].description, default: KEPT_SWITCHES[name].default, botsOnly: true, kept: true, ...(owner ? { plugin: owner.id, off: `plugin ${owner.label} is ${owner.failed ? "not working" : "off"}` } : {}) };
    });
    return [...own, ...plugins, ...kept];
  }

  /** Whether `name` is a switch there is now. */
  has(name: string): boolean { return this.list().some((feature) => feature.name === name); }

  /** The names of the switches there are now. */
  names(): string[] { return this.list().map((feature) => feature.name); }

  /** A workspace's switches: Household's own as `houseFeatures` has them, then each plugin's, as its config sets it, else its default. */
  switches(house: { features?: FeatureSwitches }): FeatureSwitches {
    const own: FeatureSwitches = houseFeatures(house);
    for (const feature of this.list()) {
      if (isHouseFeature(feature.name)) continue;
      own[feature.name] = (house.features && Object.hasOwn(house.features, feature.name) ? house.features[feature.name] : undefined) ?? feature.default;
    }
    return own;
  }

  /**
   * Whether the switch `name` is on for `caller`. Household's own: `featureEnabled`'s bot-only rule. A plugin's: any agent
   * of the workspace as last applied (a bot, a sideworker, a scout run), its switch on there; a name no workspace
   * configures has none. A name that is no switch now (its plugin off) is on for no one.
   */
  enabled(houses: readonly { name: string; features?: FeatureSwitches; pets: readonly { name: string; scout?: unknown; sideworker?: unknown }[] }[] | undefined, caller: { house: string; pet: string }, name: string): boolean {
    if (isHouseFeature(name)) return featureEnabled(houses, caller, name);
    const feature = this.list().find((each) => each.name === name);
    if (!feature) return false;
    const house = houses?.find((each) => each.name === caller.house);
    const pet = house?.pets.find((each) => each.name === caller.pet);
    if (!house || !pet) return false;
    // A switch kept from before its plugin (D-71): a bot's only, as Household's own; never a helper's.
    if (feature.botsOnly && roleOf(pet) !== "bot") return false;
    return (house.features && Object.hasOwn(house.features, name) ? house.features[name] : undefined) ?? feature.default;
  }

  /** The names in the workspace's `features` that are no switch now, in the config's order. */
  unknown(house: { features?: FeatureSwitches }): string[] {
    const names = new Set(this.names());
    return unknownFeatures(house, (name) => names.has(name));
  }

  /** What a save of a workspace's features and preview settings may set now. */
  settingsSchema() { return featureSettingsSchema(this.names()); }
}
