/*
 * What a plugin imports from Household: types only (`import type`), so the transpiler erases the import and neither a
 * bundled plugin nor a local copy ever loads Household's code through it. Run-time values come through `lib` and `ctx`.
 */
export type {
  BotRef, Cancel, Contributions, Described, DescribedKind, FeatureSpec, HouseholdPlugin, HouseRef, PluginContext, PluginGrant, PluginLib,
  PluginLog, PluginMigration, PluginRoute, PluginServer, PluginSql, PluginTool, ToolCaller,
} from "../core/plugin";
export type { ChannelKindSpec, FieldCheck, PlatformSpec } from "../core/channels";
