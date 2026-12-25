/*
 * What a plugin imports from Household: types only (`import type`), so the transpiler erases the import and neither a
 * bundled plugin nor a local copy ever loads Household's code through it. Run-time values come through `lib` and `ctx`.
 */
export type {
  BotRef, Cancel, Contributions, Described, DescribedKind, FeatureSpec, HouseholdPlugin, HouseRef, ListenOptions, PluginConnection, PluginContext,
  PluginFetchInit, PluginGrant, PluginKv, PluginLib, PluginLog, PluginMigration, PluginNet, PluginRoute, PluginServer, PluginSocket, PluginSocketOptions, PluginSql, PluginTool, ToolCaller,
} from "../core/plugin";
export type { ChannelConfig, ChannelKindSpec, FieldCheck, PlatformSpec } from "../core/channels";
// A messenger's part (@unstable, D6): what it is asked to open, and the channels it gives back.
export type { MessengerHouse, Opened, PluginWantedChannel } from "../core/messenger";
export type { Channel, Choices, InboundMessage, MessageRef, Place, PostRef, ReplyMode, SenderRef } from "../core/channel";
