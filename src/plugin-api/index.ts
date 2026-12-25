/*
 * What a plugin imports from Household: types only (`import type`), so the transpiler erases the import and neither a
 * bundled plugin nor a local copy ever loads Household's code through it. Run-time values come through `lib` and `ctx`.
 */
export type {
  BotRef, Cancel, Contributions, DoctorChannel, MessengerSetup, PluginBot, PluginBotReader, PluginMessenger, PluginShortReader, SetupChat, SetupContact, Described, DescribedKind, FeatureSpec, HouseholdPlugin, HouseRef, ListenOptions, PluginConnection, PluginContext,
  PluginFetchInit, PluginGrant, PluginKv, PluginLib, PluginLog, PluginMigration, PluginNet, PluginRoute, PluginServer, PluginSocket, PluginSocketOptions, PluginSql, PluginTool, ToolCaller,
} from "../core/plugin";
export type { ChannelConfig, ChannelKindSpec, FieldCheck, PlatformSpec } from "../core/channels";
// A messenger's part, frozen as `messenger@1` (core/messenger.ts: its evolution rules): what it is asked to open, and
// the channels it gives back. `Channel.tools()` alone stays @unstable.
export type { MessengerContract, MessengerHouse, Opened, PluginWantedChannel } from "../core/messenger";
export type {
  Channel, ChannelTool, Choices, External, InboundMessage, InboxPost, LinkButton, MessageRef, Place, PlaceKind, PostRef, ReplyMode, SeenChat, Sender, SenderRef, StatusView,
} from "../core/channel";
export type { Attachment, AttachmentKind, FileRef, OutgoingAttachment } from "../core/attachment";
