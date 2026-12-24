/*
 * The sixth registry: the plugins Household ships (`src/plugins/<id>/`, p3-design.md §3.1). Each is named here by a
 * literal JSON import of its manifest and a literal `import()` thunk of its daemon entry: a plugin turned off never
 * has its top-level code run, and the bundler sees every file. Only this module imports a plugin (AGENTS.md, Layers).
 */
import httpChannel from "../plugins/http-channel/package.json" with { type: "json" };

import type { LegacyGrant } from "./plugin-host";

/** A plugin Household ships: its manifest (package.json's value) and how to load its daemon entry. */
export interface BundledPlugin {
  manifest: unknown;
  load: () => Promise<unknown>;
}

/** The plugins Household ships, in id order. */
export const bundledPlugins = (): readonly BundledPlugin[] => [
  { manifest: httpChannel, load: () => import("../plugins/http-channel/daemon.ts") },
];

/**
 * What a plugin keeps from before it was one, by its id: tables it may name though they are not `p_<id>__*` (when its
 * manifest lists them), other schema objects of those (their triggers, indexes), and workspace features it may describe.
 * Granted here only, never by a manifest. Once granted, core never writes those tables again (P3.6): a trigger the plugin
 * hangs on one would run inside core's statement, where the storage guard judges nothing (infra/plugin-sql.ts).
 */
export const LEGACY_GRANTS: Readonly<Record<string, LegacyGrant>> = {
  // The HTTP channel's workspace switch, named as household.yaml has always had it (p3-design.md §5.3: no migration).
  "http-channel": { features: ["httpChannels"] },
};
