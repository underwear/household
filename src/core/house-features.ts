import { z } from "zod";
import { roleOf } from "./agent-profile";

/** House-owned capabilities. Skills stay discoverable even when their capability is disabled. */
export const HOUSE_FEATURES = {
  scouts: { label: "Scouts", description: "Call workspace specialists with their own access; messages between them and bots require owner approval.", default: false },
  preview: { label: "HTTP previews", description: "Publish an application from your VM for up to 15 minutes, with owner approval for every publication.", default: false },
  sideworkers: { label: "Sideworkers", description: "Delegate work to additional harness VMs within the workspace's resource limits.", default: true },
  inboxes: { label: "Inboxes", description: "Household watches outside sources (mail, feeds, alerts) and delivers their events to subscribed bots.", default: false },
  httpChannels: { label: "HTTP channels (beta)", description: "A bot answers HTTP requests at an endpoint of its own (a voice shortcut, a script), with a token for each.", default: false },
} as const;
export type HouseFeature = keyof typeof HOUSE_FEATURES;
export type HouseFeatures = { -readonly [K in HouseFeature]: boolean };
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
/** The names in the workspace's `features` that this build does not have, in the config's order. */
export const unknownFeatures = (house: { features?: FeatureSwitches }): string[] => Object.keys(house.features ?? {}).filter((name) => !isHouseFeature(name));
export const previewSettings = (house: { preview?: PreviewSettings }): PreviewSettings => ({ ...DEFAULT_PREVIEW_SETTINGS, ...house.preview });
/** The features a save sets: only those this build has, each a switch; any other name is refused (as it always was). */
export const houseFeaturesSchema = z.strictObject({ scouts: z.boolean().optional(), preview: z.boolean().optional(), sideworkers: z.boolean().optional(), inboxes: z.boolean().optional(), httpChannels: z.boolean().optional() });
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
