/*
 * What a plugin imports from Household: types only (`import type`), so the transpiler erases the import and neither a
 * bundled plugin nor a local copy ever loads Household's code through it. Run-time values come through `lib` and `ctx`.
 */
export type {
  BotRef, Cancel, Contributions, DoctorChannel, MessengerSetup, PluginBot, PluginBotReader, PluginMessenger, PluginShortReader, SetupBotProblem, SetupChat, SetupContact, Described, DescribedKind, FeatureSpec, HouseholdPlugin, HouseRef, ListenOptions, PluginConnection, PluginContext,
  PluginFetchInit, PluginGrant, PluginKv, PluginLib, XmlNode, PluginLog, PluginMigration, PluginNet, PluginRoute, PluginServer, PluginSocket, PluginSocketOptions, PluginSql, PluginTool, RouteBot, ToolCaller,
  OwnerPreview, PluginOwnerRequests,
  Lease, PluginAgents, PluginDrain, PluginHousehold, PluginProcess, PluginProcessRun, PluginTurns, PluginUtilityVm, UtilityPhase, TurnEvent, TurnStatus, TurnTarget, TurnTask,
  DescribedHarness, HarnessDriver, HarnessKeyKind, HarnessSourceUse, HarnessWire,
  ConnectAccess, ConnectFlowKind, ConnectFlowSpec, ConnectHandlers, ConnectionView, ConnectorContribution, ConnectorOperationSpec, DescribedConnector, FormField, NewConnection, OperationCall, PluginConnectors,
  CredentialSourceContribution, DescribedCredentialSource, KeyRef, SecretRef, SourceOut, SourceRef,
  CodeFlow, DeviceFlow, KeySigninAttempt, PluginSigninStore, PluginSigninsApi, SigninStartPhase, UtilityExecOptions,
  DescribedInboxSource, InboxCheck, InboxDeliveryOptions, InboxEnvelope, InboxSourceContribution, PluginInboxes,
} from "../core/plugin";
// An inbox's items as a source gives them and its consumer reads them (p5-design.md §3.7).
export type { InboxItem, PollResult } from "../core/house-inboxes";
// A connector's approvals (p4-design.md §3.1, §3.7): what a write operation declares, and what its executor is given.
export type { ApprovalBlob, ApprovalBlobInfo, ApprovalContext, ApprovalOperationDescriptor } from "../core/approval-records";
export type { ApprovalFact, ApprovalPreview } from "../core/approvals";
export type { ChannelConfig, ChannelKindSpec, FieldCheck, PlatformSpec } from "../core/channels";
// A messenger's part, frozen as `messenger@1` (core/messenger.ts: its evolution rules): what it is asked to open, and
// the channels it gives back. `Channel.tools()` alone stays @unstable.
export type { MessengerContract, MessengerHouse, Opened, PluginWantedChannel } from "../core/messenger";
export type {
  Channel, ChannelTool, Choices, External, InboundMessage, InboxPost, LinkButton, MessageRef, Place, PlaceKind, PostRef, ReplyMode, SeenChat, Sender, SenderRef, StatusView,
} from "../core/channel";
export type { Attachment, AttachmentKind, FileRef, OutgoingAttachment } from "../core/attachment";
// A harness's part (p6-design.md §2, @unstable until step 8): what its driver is given and gives back.
export type { AgentModel, AgentSetting, CommitGuard, Exec, ExecMark, ExecResult, ModelsKey, PetContext, ScreenChoice, ScreenDialog, SendResult, SubmissionWait } from "../core/agent";
export type { AgentEvent, DialogKind, DialogIdentity, ToolAction } from "../core/agent-events";
export type { Allowance, AllowanceWindow } from "../core/allowance";
export type { DialogAnswer, DialogQuestion } from "../core/dialog";
export type { PastedKeySetup, ProviderSetup } from "../core/onboarding";
// The types of the zod a plugin is handed (`lib.z`): its schemas typed as Household's own are (its major version is part
// of the plugin API).
export type { z } from "zod";
