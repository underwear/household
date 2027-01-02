import type { ConnectorWritePolicy } from "../src/core/connector-write-policy";
import type { MailConnectionInput, MailConnectionView, MailConnectorsView } from "../src/core/mail-connectors";
export type { MailConnectionInput, MailConnectionView, MailConnectorsView, MailSendView, MailEndpoint, MailSendPolicy } from "../src/core/mail-connectors";
import type { WhatsAppConnectionView, WhatsAppConnectorsView, WhatsAppPairingView, WhatsAppPollView } from "../src/core/whatsapp-connectors";
export type { WhatsAppConnectionView, WhatsAppConnectorsView, WhatsAppPairingView, WhatsAppPollView };
import type { ConnectorSummary } from "../src/core/connectors";
export type { ConnectorSummary };
import type { ConnectFlowView, FlowView, PluginConnectionView } from "../src/core/connect-flows";
export type { ConnectFlowView, FlowView, PluginConnectionView };
import type { FormField } from "../src/core/plugin";
export type { FormField };
import type { AccountsOutcome, SecretSourceView, SourceAccountView, SourceSummary, WorkspaceAccountsView } from "../src/core/secret-sources";
export type { AccountsOutcome, SecretSourceView, SourceAccountView, SourceSummary, WorkspaceAccountsView };
import type { HouseInbox as WorkspaceInbox, InboxView } from "../src/core/house-inboxes";
export type { WorkspaceInbox, InboxView };
export interface PreviewView { id: string; house: string; pet: string; port: number; title: string; status: "pending" | "opening" | "active"; url?: string; expires_at?: string; requested_at: string }
import type { FeatureSwitches as WorkspaceFeatures, PreviewSettings } from "../src/core/house-features";
import type { PetLifecycle as BotLifecycle } from "../src/core/lifecycle";
import type { SideworkerRecord } from "../src/app/sideworkers";
import type { SideworkerProfile } from "../src/core/household";
import type { MetricSample, MetricsView } from "../src/core/metrics";
import type { LogKind, LogLine, LogPage } from "../src/app/household-log";
import type { PetLogSource as BotLogSource, PetLogView as BotLogView } from "../src/app/pet-logs";
export type { LogKind, LogLine, LogPage, BotLogSource, BotLogView };
import type { InstructionFile } from "../src/infra/pet-instructions";
export type { InstructionFile };
import type { MemoryEntry, MemoryPage, MemorySummary } from "../src/plugins/memory/api-types.ts";
export type { MemoryEntry, MemoryPage, MemorySummary };
import type { CronFields, CronJob, CronView } from "../src/plugins/cron/api-types.ts";
export type { CronFields, CronJob, CronView };
import type { BuiltinSkill, SkillEntry, SkillFile } from "../src/infra/house-skills";
export type { BuiltinSkill, SkillEntry, SkillFile };
import type { EnvironmentView } from "../src/app/environment";
import type { EnvironmentSetupResult } from "../src/infra/environment-setup";
export type { EnvironmentView };
import type { VolumesView, VolumeView, HomeView, WorkspaceBudgetView } from "../src/app/web-views";
import type { FilesChoice, KeptVm as KeptVmView } from "../src/app/deletions";
export type { KeptVmView };
import type { FolderInfo } from "../src/infra/volume-folders";
import type { VolumeAccess } from "../src/core/volumes";
export type { VolumesView, VolumeView, HomeView, FolderInfo, VolumeAccess, WorkspaceBudgetView };
/** A volume as a form sends it (its name apart). */
export interface VolumeFields { path: string; access: VolumeAccess; bots: string[]; note?: string | null }
// The web UI's only way to the daemon: its JSON API. The types are the server's (type-only: nothing of it is bundled).
import type { BotListenStatus, BotListenView, SigninSourceView, SourceSigninStateView, SourceSigninView } from "../src/app/web-views";
export type { BotListenStatus, BotListenView, SigninSourceView, SourceSigninStateView, SourceSigninView };
import type { SetupBotProblem } from "../src/core/plugin";
import type { AgentModelsView as HarnessModelsView, AgentView as HarnessView, AllowView, ChannelKindView, ChannelView, ChatWatchStartView, ChatWatchView, FeatureView, HouseView as WorkspaceView, KeysView, KeyView, MeView, OwnerView, PetView as BotView, PlatformView, SecretView, SigninView, WriteView } from "../src/app/web-views";
export type { ChatWatchStartView, ChatWatchView };

import type { ChatAgentsView, ChatChannelsView, ChatEntryView, ChatLiveView, ChatPageView } from "../src/core/chat-view";
import type { ApprovalView } from "../src/core/approval-records";
import type { ApprovalsView, CardResendView, DecisionView } from "../src/app/approval-routes";
import type { PluginFinishView, PluginPendingView, PluginSettingsView, PluginsView, PluginToggleView } from "../src/app/plugin-routes";
export type { PluginView } from "../src/app/plugin-host";
export type { ConnectorPendingView } from "../src/app/plugin-routes";
export type { PluginSettingsView, PluginToggleView } from "../src/app/plugin-routes";
export type { ApprovalView, ApprovalsView, DecisionView };
export type { ChatAgentsView, ChatChannelsView, ChatEntryView, ChatLiveView, ChatPageView };
export type { FeatureView, HarnessModelsView, HarnessView, AllowView, ChannelKindView, ChannelView, WorkspaceView, KeysView, KeyView, MeView, OwnerView, BotView, PlatformView, SecretView, SigninView, WriteView };

/**
 * A channel as the forms send it: its chat (when it is added), its kind's own fields (by the kind's keys), and
 * the fields every channel has (`name` and `default` null for none).
 */
export interface ChannelFields {
  slackMember?: string;
  /** Its chat: only when it is added (it names the channel). */
  chat?: string;
  own: Record<string, string>;
  name: string | null;
  /** The owner's own words about it; null for none. */
  note: string | null;
  pets: string[];
  default: string | null;
  /** General's messages forwarded to the default bot's thread (kinds with `forwardsGeneral` only). */
  forwardGeneral?: boolean;
  /** A new HTTP endpoint's only: whoever holds its token speaks as an owner (true) or a guest (false). */
  owner?: boolean;
}

/** A pet's settings as the forms send them: `title` null for its name's. */
export interface BotFields {
  cpus?: number | null;
  memoryMiB?: number | null;
  enabled?: boolean;
  title: string | null;
  /** One emoji; null for the default. */
  emoji: string | null;
  aliases: string[];
  agent: string;
  model: string;
  /** Null leaves the native model default unchanged. */
  reasoningEffort?: string | null;
  /** One of its agent's permission modes; null for an agent without modes. */
  mode: string | null;
  /** Its agent's own settings (`HarnessView.settings`): null for a setting's Default; left out: untouched. */
  settings?: Record<string, string | null> | null;
  /** The key it runs on; null for the only one that fits. */
  key: string | null;
  /** Its scheduled restarts; null removes them. */
  lifecycle?: BotLifecycle | null;
  /** Where Household's notices that belong to no conversation go: `web`, a two-way channel's chat, or null for the default. */
  home?: string | null;
}

/** What the setup page gathered, as it sends it to be made at once. */
export interface SetupFields {
  /** A key there is, by name (`saw`: as it was when chosen, refused if replaced since), or one pasted on the page. */
  key: string | { name: string; saw: { provider: string; kind: string | null } } | { name: string; provider: string; value: string; note?: string | null };
  workspace: { name: string; cpus: number; memoryMiB: number };
  /** A Telegram bot watched (`listen`) and its owner (a group's id only when it could not be watched); or a Slack app and its owner's member ID; null: none yet. */
  channel: { telegram: { listen: string; owner: string; chat?: string } } | { slack: { token: string; appToken: string; member: string } } | null;
  /** Its bot's model and reasoning effort, of what its harness declares; left out: the harness's defaults. */
  bot?: { model?: string; reasoningEffort?: string };
}

/** A key as the forms send it: `note` null for none. */
export interface KeyFields {
  /** Left out on an edit: the key keeps its own. */
  provider?: string;
  /** Write-only: left out on an edit, the key keeps its value. */
  value?: string;
  note: string | null;
  /** null: every house. */
  houses: string[] | null;
  /** A subscription's: go on past its allowance, billed apart; left out: untouched. */
  allowOverage?: boolean;
}

/** An owner's secret as its form sends it. */
export interface SecretFields {
  /** Write-only: left out on an edit, the secret keeps its value. */
  value?: string;
  /** A new secret's only: hidden from bots from the start, and "Scouts may use" on, in the same request. */
  hidden?: boolean;
  scouts?: boolean;
  /** An edit's: its owner read that an old scout is tied to it, and changes its variable anyway (`SecretView.oldScouts`). */
  confirm?: "old-scouts";
  hosts: string[];
  header: string | null;
  env: string;
  note: string | null;
  /**
   * A new secret whose value comes from a plugin's credential source (no value then): one of its accounts the workspace
   * has, or a new one by its form (`fields`), added only once the secret checks.
   */
  from?: { source: string; revision: string; account: string; version: string } | { source: string; revision: string; fields: Record<string, unknown> };
}

/** The session is gone (expired, signed out elsewhere, never was). */
export class SignedOut extends Error {}

/** A write the daemon saved in household.yaml but could not apply (its log says why): done, with a warning. */
export class NotApplied extends Error {}

/**
 * The daemon refused an edit because what it named (a channel's id) is of a config written since (Household restarted,
 * or another edit came first): the page is shown again as it is now, never the edit retried on its own.
 */
export const outOfDate = (error: unknown): boolean => error instanceof ApiError && error.message.startsWith("the page is out of date");
/** What the owner is told then. */
export const OUT_OF_DATE = "The workspace changed meanwhile (another edit, or Household restarted): it is shown as it is now. Try again.";

/** The daemon refused (any status but 401): its words, its status and what else it answered (a 409's current entry, say). */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly data: unknown) {
    super(message);
  }
}

// Counted module state (repo-rules baseline), kept on purpose: one SPA per page, so one sign-out handler per page.
let onSignedOut = () => {};

/** Called whenever the API answers 401, so the app can show the sign-in screen. */
export function whenSignedOut(handler: () => void): void {
  onSignedOut = handler;
}

export async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    ...(signal ? { signal } : {}),
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (response.status === 401) {
    onSignedOut();
    throw new SignedOut("not signed in");
  }
  const data = response.status === 204 ? undefined : await response.json().catch(() => undefined);
  const error = (data as { error?: string } | undefined)?.error ?? `the daemon answered ${response.status}`;
  if (response.status === 500 && error.startsWith("saved in household.yaml")) throw new NotApplied(error);
  if (!response.ok) throw new ApiError(error, response.status, data);
  return data as T;
}

const housePath = (name: string) => `/api/houses/${encodeURIComponent(name)}`;
const under = (house: string, what: string, id: string) => `${housePath(house)}/${what}/${encodeURIComponent(id)}`;
/** A bot's scheduled tasks in the API: the scheduled tasks plugin's, under the bot's own path. */
const tasksPath = (house: string, pet: string) => `${under(house, "pets", pet)}/plugins/cron/tasks`;
/** A bot's memory in the API: the memory plugin's notes, under the bot's own path. */
const memoryPath = (house: string, pet: string) => `${under(house, "pets", pet)}/plugins/memory/entries`;
const chatPath = (house: string, pet: string) => `${under(house, "pets", pet)}/chat`;

/**
 * What the web chat answers a write (`chat-routes.ts`): its message's id (delivered), or that it was a secret
 * (withheld), refused for a Household tag (rejected), or not passed on (dropped). A bot replaced meanwhile is a 409.
 */
export type ChatSent = { id: string; withheld?: undefined; rejected?: undefined; dropped?: undefined } | { withheld: true } | { rejected: true } | { dropped: true };
/** A press: on one of a message's buttons (with the token of what it showed), or Stop on the bot's status line. */
export type ChatPress = { message: string; index: number; state: string } | { status: string };

/** The parked data a restore set aside (app/parked.ts), as the Backup page lists it. */
export type ParkedView = import("../src/app/parked").ParkedView;
export interface ParkedList { entries: ParkedView[]; unreadable: string[] }
const parkedPath = (id: string) => `/api/parked/${id.split("/").map(encodeURIComponent).join("/")}`;

export type { ServiceView } from "../src/core/login-service";

/** Where the guided setup's bot is checked and watched: the setup of plugin `plugin`, whose kind the chosen channel's is (`ChannelKindView.plugin`). */
const botSetup = (plugin: string) => `/api/plugins/${encodeURIComponent(plugin)}/setup`;

export const api = {
  /** Household's login service: whether it runs Household when the owner logs in, and what runs now (changed only from a terminal). */
  service: () => call<import("../src/core/login-service").ServiceView>("GET", "/api/service"),
  plugins: (signal?: AbortSignal) => call<PluginsView>("GET", "/api/plugins", undefined, signal),
  togglePlugin: (id: string, on: boolean) => call<PluginToggleView>("POST", `/api/plugins/${encodeURIComponent(id)}/${on ? "enable" : "disable"}`, {}),
  pluginSettings: (id: string) => call<PluginSettingsView>("GET", `/api/plugins/${encodeURIComponent(id)}/settings`),
  /** The settings its form changed, merged into the ones written (a change made meanwhile stays): null goes back to a setting's default. */
  setPluginSettings: (id: string, settings: Record<string, string | number | boolean | null>) => call<PluginSettingsView>("PUT", `/api/plugins/${encodeURIComponent(id)}/settings`, { settings, merge: true }),
  pluginPending: (id: string) => call<PluginPendingView>("GET", `/api/plugins/${encodeURIComponent(id)}/pending`),
  /** The owner's confirmed choice: the deleted bots' data they were shown (`rows`) is deleted without its archive. */
  finishPluginPending: (id: string, rows: number[]) => call<PluginFinishView>("POST", `/api/plugins/${encodeURIComponent(id)}/pending/finish`, { withoutArchive: true, rows }),
  parked: () => call<ParkedList>("GET", "/api/parked"),
  restoreParked: (id: string) => call<{ written: string[] }>("POST", `${parkedPath(id)}/restore`, {}),
  removeParked: (id: string) => call<{ removed: string }>("DELETE", parkedPath(id)),
  /** What bots asked to do outside: waiting for a decision, or ended this week; of one workspace, or every one. */
  approvals: (state: "waiting" | "recent", house?: string) => call<ApprovalsView>("GET", `/api/approvals?state=${state}${house ? `&house=${encodeURIComponent(house)}` : ""}`),
  /** The owner's decision, on the fingerprint of what they were shown (a 409 says why it was not taken). */
  decideApproval: (id: string, decision: "approve" | "deny", fingerprint: string) => call<DecisionView>("POST", `/api/approvals/${encodeURIComponent(id)}/decision`, { decision, fingerprint }),
  /** Its card posted in the chat again, when it was not delivered (a 409 says why not); it decides nothing. */
  resendApprovalCard: (id: string) => call<CardResendView>("POST", `/api/approvals/${encodeURIComponent(id)}/card`, {}),
  sideworkers: (house: string) => call<SideworkerRecord[]>("GET", `${housePath(house)}/sideworkers`),
  closeSideworker: (house: string, name: string) => call<void>("DELETE", `${housePath(house)}/sideworkers/${encodeURIComponent(name)}`),
  previews: (house: string, pet: string) => call<PreviewView[]>("GET", `${housePath(house)}/pets/${encodeURIComponent(pet)}/previews`),
  closePreview: (house: string, pet: string, id: string) => call<{ ok: boolean }>("DELETE", `${housePath(house)}/pets/${encodeURIComponent(pet)}/previews/${encodeURIComponent(id)}`),
  /** The workspace switches there are now: Household's own and those of the plugins on, in the owner's words. */
  features: () => call<FeatureView[]>("GET", "/api/features"),
  // A save of what a page shows whole gives back the revision it showed (`WorkspaceView.parts`, a list's `revision`):
  // refused (409, in words) once that changed since; none, not checked.
  setWorkspaceFeatures: (house: string, settings: { features: WorkspaceFeatures; preview: PreviewSettings }, revision?: string) => call<WriteView>("PUT", `${housePath(house)}/features`, { ...settings, ...(revision === undefined ? {} : { revision }) }),
  setSideworkerProfiles: (house: string, profiles: SideworkerProfile[], revision?: string) => call<WriteView>("PUT", `${housePath(house)}/sideworker-profiles`, { profiles, ...(revision === undefined ? {} : { revision }) }),
  resources: (house: string) => call<WorkspaceBudgetView>("GET", `${housePath(house)}/resources`),
  setWorkspaceResources: (house: string, value: import("../src/core/resources").PetResources, revision?: string) => call<WriteView>("PUT", `${housePath(house)}/resources`, { ...value, ...(revision === undefined ? {} : { revision }) }),
  instructions: (house: string, pet: string) => call<InstructionFile>("GET", `${under(house, "pets", pet)}/instructions`),
  saveInstructions: (house: string, pet: string, content: string, revision: string) => call<InstructionFile>("PUT", `${under(house, "pets", pet)}/instructions`, {content, revision}),
  timezone: () => call<{timezone:string}>("GET", "/api/timezone"),
  setTimezone: (timezone:string) => call<{timezone:string}>("PUT", "/api/timezone",{timezone}),
  // A bot's memory: the memory plugin's routes (its old paths answer too, for one release).
  memories: (house: string, pet: string, options: {query?:string;deleted?:boolean;after?:string} = {}) => {
    const q=new URLSearchParams(); if(options.query)q.set("query",options.query); if(options.deleted)q.set("deleted","true"); if(options.after)q.set("after",options.after);
    return call<MemoryPage>("GET", `${memoryPath(house,pet)}?${q}`);
  },
  memory: (house:string,pet:string,key:string)=>call<MemoryEntry>("GET",`${memoryPath(house,pet)}/${encodeURIComponent(key)}`),
  saveMemory: (house:string,pet:string,key:string,value:string,revision:number)=>call<MemoryEntry>("PUT",memoryPath(house,pet),{key,value,revision}),
  deleteMemory: (house:string,pet:string,key:string,revision:number)=>call<MemoryEntry>("DELETE",memoryPath(house,pet),{key,revision}),
  memoryHistory: (house:string,pet:string,key:string,before?:number)=>call<MemoryEntry[]>("GET",`${memoryPath(house,pet)}/${encodeURIComponent(key)}/history${before===undefined?"":`?before=${before}`}`),
  // A bot's scheduled tasks: the scheduled tasks plugin's routes (its old paths answer too, for one release).
  crons: (house: string, pet: string) => call<CronView>("GET", tasksPath(house, pet)),
  createCron: (house: string, pet: string, fields: CronFields) => call<CronJob>("POST", tasksPath(house, pet), fields),
  updateCron: (house: string, pet: string, id: string, revision: number, fields: CronFields) => call<CronJob>("PUT", `${tasksPath(house, pet)}/${encodeURIComponent(id)}`, {...fields, revision}),
  deleteCron: (house: string, pet: string, id: string, revision: number) => call<CronJob>("DELETE", `${tasksPath(house, pet)}/${encodeURIComponent(id)}`, {revision}),
  petSkills: (house: string, pet: string) => call<{ path: string; entries: SkillEntry[] }>("GET", `${under(house, "pets", pet)}/skills`),
  petSkillFile: (house: string, pet: string, path: string) => call<SkillFile>("GET", `${under(house, "pets", pet)}/skills/file?path=${encodeURIComponent(path)}`),
  saveBotSkillFile: (house: string, pet: string, path: string, content: string, revision: string | null) => call<SkillFile>("PUT", `${under(house, "pets", pet)}/skills/file`, { path, content, revision }),
  deleteBotSkillFile: (house: string, pet: string, path: string, revision: string) => call<void>("DELETE", `${under(house, "pets", pet)}/skills/file`, { path, revision }),
  skills: (house: string) => call<SkillEntry[]>("GET", `${housePath(house)}/skills`),
  builtinSkills: () => call<BuiltinSkill[]>("GET", "/api/builtin-skills"),
  skillFile: (house: string, path: string) => call<SkillFile>("GET", `${housePath(house)}/skills/file?path=${encodeURIComponent(path)}`),
  saveSkillFile: (house: string, path: string, content: string, revision: string | null) => call<SkillFile>("PUT", `${housePath(house)}/skills/file`, { path, content, revision }),
  deleteSkillFile: (house: string, path: string, revision: string) => call<void>("DELETE", `${housePath(house)}/skills/file`, { path, revision }),
  /** The web chat: the workspace's bots, helpers and ended scout runs; a bot's chat (its incarnation); a page of it. */
  chatAgents: (house: string) => call<ChatAgentsView>("GET", `${housePath(house)}/chat`),
  chatChannels: (house: string, pet: string) => call<ChatChannelsView>("GET", chatPath(house, pet)),
  /** The newest messages, or with `before` the ones before that message. */
  chatMessages: (house: string, pet: string, read: { before?: string; limit?: number } = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (read.before !== undefined) params.set("before", read.before);
    if (read.limit !== undefined) params.set("limit", String(read.limit));
    const query = params.toString();
    return call<ChatPageView>("GET", `${chatPath(house, pet)}/messages${query ? `?${query}` : ""}`, undefined, signal);
  },
  /** The owner's words to the bot, for the incarnation the chat was opened on (a 409 when it was made again since). */
  chatSend: (house: string, pet: string, text: string, incarnation: string | null) => call<ChatSent>("POST", `${chatPath(house, pet)}/messages`, { text, incarnation }),
  /** A press; a 409 when what was pressed changed (`ApiError.data.entry`: the message as it shows now). */
  chatPress: (house: string, pet: string, press: ChatPress) => call<{ answer?: string }>("POST", `${chatPath(house, pet)}/press`, press),
  terminal: (house: string, pet: string, signal?: AbortSignal) => call<{ text: string }>("GET", `${under(house, "pets", pet)}/terminal`, undefined, signal),
  /** The Household log: the last lines that fit, or with `after` what came since. */
  logs: (query: { house?: string; pet?: string; kinds?: LogKind[]; problems?: boolean; q?: string; after?: string; limit?: number }, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) if (value !== undefined && value !== "" && value !== false) params.set(name, Array.isArray(value) ? value.join(",") : String(value));
    return call<LogPage>("GET", `/api/logs?${params}`, undefined, signal);
  },
  petLog: (house: string, pet: string, source: BotLogSource, read: { lines?: number; after?: string }, signal?: AbortSignal) =>
    call<BotLogView>("GET", `${under(house, "pets", pet)}/logs?source=${source}${read.after === undefined ? `&lines=${read.lines ?? 300}` : `&after=${encodeURIComponent(read.after)}`}`, undefined, signal),
  houseMetrics: (house: string) => call<Record<string, MetricSample | null>>("GET", `${housePath(house)}/metrics`),
  metrics: (house: string, pet: string, range: "1h" | "24h" | "7d") => call<MetricsView>("GET", `${under(house, "pets", pet)}/metrics?range=${range}`),
  environment: (house: string, pet: string) => call<EnvironmentView>("GET", `${under(house, "pets", pet)}/environment`),
  updateEnvironment: (house: string, pet: string, fields: { setup?: string | null; onStart?: string | null }) => call<EnvironmentView>("PATCH", `${under(house, "pets", pet)}/environment`, fields),
  disableBot: (house: string, pet: string, mode: "now" | "notify") => call<void>("POST", `${under(house, "pets", pet)}/disable`, { mode }),
  /** Whether the bot's harness runs now: a restart or a stop with notice asks only a running one to save its work. */
  harness: (house: string, pet: string) => call<{ running: boolean }>("GET", `${under(house, "pets", pet)}/harness`),
  restartEnvironment: (house: string, pet: string, mode: "now" | "notify" = "now") => call<void>("POST", `${under(house, "pets", pet)}/environment/restart`, { mode }),
  runEnvironment: (house: string, pet: string, phase: "setup" | "onStart" = "setup") => call<EnvironmentSetupResult>("POST", `${under(house, "pets", pet)}/environment/run`, { phase }),
  agentModels: (agent: string, key: string) => call<HarnessModelsView>("GET", `/api/agents/${encodeURIComponent(agent)}/models?key=${encodeURIComponent(key)}`),
  me: () => call<MeView>("GET", "/api/me"),
  houses: () => call<WorkspaceView[]>("GET", "/api/houses"),
  createWorkspace: (name: string) => call<WriteView>("POST", "/api/houses", { name }),
  /**
   * Deletes the workspace and its bots; `files`: what becomes of the bots' home folders (archived, or deleted). Bound to
   * its accounts' view (`view.revision`); `accounts`: its credential source accounts removed first (exactly those the
   * view lists: its consent), or kept as orphans. Refused while it has some and neither is said.
   */
  deleteWorkspace: (name: string, files: FilesChoice, view?: WorkspaceAccountsView, accounts?: "remove" | "keep") => call<WriteView>("DELETE", `${housePath(name)}?${[`files=${files}`, ...(view ? [`revision=${encodeURIComponent(view.revision)}`] : []), ...(accounts ? [`accounts=${accounts}`] : []), ...(accounts === "remove" && view ? [`consent=${encodeURIComponent(view.consent)}`] : [])].join("&")}`),
  /** A workspace's credential source accounts, read now: what deleting it concerns. */
  workspaceAccounts: (name: string) => call<WorkspaceAccountsView>("GET", `${housePath(name)}/source-accounts`),
  /** Bots' VMs kept, stopped, since the bots left household.yaml by hand, and those being deleted. */
  keptVms: () => call<KeptVmView[]>("GET", "/api/kept-vms"),
  /** Deletes the kept VM listed (`vm`), never a bot of the config; refused when it is not that VM any more. */
  deleteKeptVm: (house: string, pet: string, vm: string, action: "delete" | "retry" | "forget" = "delete") => call<WriteView>("DELETE", `/api/kept-vms/${encodeURIComponent(house)}/${encodeURIComponent(pet)}?vm=${encodeURIComponent(vm)}&action=${action}`),
  // One host at a time, so a tab showing an old list cannot undo what another changed.
  allowHost: (name: string, host: string) => call<WriteView>("POST", `${housePath(name)}/allow`, { host }),
  allowHosts: (name: string, hosts: readonly string[]) => call<WriteView>("POST", `${housePath(name)}/allow/bulk`, { hosts }),
  disallowHost: (name: string, host: string) => call<WriteView>("DELETE", `${housePath(name)}/allow/${encodeURIComponent(host)}`),
  revokeTemporary: (name: string, pet: string, domain: string, port = 443) => call<WriteView>("DELETE", `${housePath(name)}/temporary/${encodeURIComponent(domain)}?port=${port}&pet=${encodeURIComponent(pet)}`),
  /** Every kind of connector, each with its accounts, and why it is not working when it is not (`trouble`). */
  connectorSummaries: (house: string) => call<ConnectorSummary[]>("GET", `${housePath(house)}/connectors`),
  /** A plugin's kind (core's frame, p4-design.md §3.3): its connections, a flow begun and followed, a pasted address. */
  pluginConnections: (house: string, kind: string) => call<ConnectorSummary & { connections: PluginConnectionView[] }>("GET", `${housePath(house)}/connectors/${encodeURIComponent(kind)}`),
  beginConnectorFlow: (house: string, kind: string, input: { flow: string; fields: Record<string, unknown>; pets: string[]; writePolicy: ConnectorWritePolicy; reconnects?: string }) => call<FlowView>("POST", `${housePath(house)}/connectors/${encodeURIComponent(kind)}/flows`, input),
  connectorFlow: (house: string, kind: string, id: string) => call<FlowView>("GET", `${housePath(house)}/connectors/${encodeURIComponent(kind)}/flows/${encodeURIComponent(id)}`),
  pasteConnectorFlow: (house: string, kind: string, id: string, url: string) => call<FlowView>("POST", `${housePath(house)}/connectors/${encodeURIComponent(kind)}/flows/${encodeURIComponent(id)}/paste`, { url }),
  cancelConnectorFlow: (house: string, kind: string, id: string) => call<{ cancelled: boolean }>("DELETE", `${housePath(house)}/connectors/${encodeURIComponent(kind)}/flows/${encodeURIComponent(id)}`),
  /** Any connection's bots and access (the one access route), and a plugin's kind's connection disconnected. */
  /** `accessRevision`: of its bots and access as the dialog was shown them; a save over a change made since is refused. */
  shareConnection: (house: string, kind: string, id: string, pets: string[], writePolicy?: ConnectorWritePolicy, accessRevision?: string) => call<unknown>("PATCH", `${housePath(house)}/connectors/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/access`, { pets, writePolicy, ...(accessRevision === undefined ? {} : { accessRevision }) }),
  disconnectConnection: (house: string, kind: string, id: string) => call<{ ok: boolean }>("DELETE", `${housePath(house)}/connectors/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`),
  mailConnections: (house: string) => call<MailConnectorsView>("GET", `${housePath(house)}/connectors/mail`),
  testMail: (house: string, config: MailConnectionInput, id?: string) => call<{ ok: boolean; message: string }>("POST", `${housePath(house)}/connectors/mail/test`, { config, id }),
  saveMail: (house: string, config: MailConnectionInput, id?: string, accessRevision?: string) => call<MailConnectionView>(id ? "PUT" : "POST", `${housePath(house)}/connectors/mail${id ? `/${encodeURIComponent(id)}` : ""}`, id && accessRevision !== undefined ? { ...config, accessRevision } : config),
  disconnectMail: (house: string, id: string) => call<{ ok: boolean }>("DELETE", `${housePath(house)}/connectors/mail/${encodeURIComponent(id)}`),
  whatsappConnections: (house: string) => call<WhatsAppConnectorsView>("GET", `${housePath(house)}/connectors/whatsapp`),
  pairWhatsApp: (house: string, input: { name?: string; pets: string[]; writePolicy: ConnectorWritePolicy; phone?: string; connection?: string }) => call<WhatsAppPairingView>("POST", `${housePath(house)}/connectors/whatsapp/pair`, input),
  pollWhatsApp: (house: string, id: string) => call<WhatsAppPollView>("POST", `${housePath(house)}/connectors/whatsapp/poll`, { id }),
  cancelWhatsApp: (house: string, id: string) => call<{ ok: boolean }>("POST", `${housePath(house)}/connectors/whatsapp/cancel`, { id }),
  saveWhatsApp: (house: string, id: string, input: { name?: string; pets: string[]; writePolicy: ConnectorWritePolicy }, accessRevision?: string) => call<WhatsAppConnectionView>("PATCH", `${housePath(house)}/connectors/whatsapp/${encodeURIComponent(id)}`, { ...input, ...(accessRevision === undefined ? {} : { accessRevision }) }),
  disconnectWhatsApp: (house: string, id: string) => call<{ ok: boolean }>("DELETE", `${housePath(house)}/connectors/whatsapp/${encodeURIComponent(id)}`),
  inboxes: (house: string) => call<InboxView[]>("GET", `${housePath(house)}/inboxes`),
  testInbox: (house: string, inbox: WorkspaceInbox) => call<{ count: number; message: string }>("POST", `${housePath(house)}/inboxes/test`, inbox),
  addInbox: (house: string, inbox: WorkspaceInbox) => call<WriteView>("POST", `${housePath(house)}/inboxes`, inbox),
  updateInbox: (house: string, inbox: WorkspaceInbox, revision?: string) => call<WriteView>("PUT", under(house, "inboxes", inbox.name), { ...inbox, ...(revision === undefined ? {} : { revision }) }),
  /** Pauses or resumes an inbox, nothing else changed (a paused one's address is not checked again). */
  setInboxEnabled: (house: string, name: string, enabled: boolean) => call<WriteView>("PUT", `${under(house, "inboxes", name)}/enabled`, { enabled }),
  subscribeInbox: (house: string, name: string, pet: string, subscriber: { subscribed: boolean; quiet: boolean }, revision?: string) => call<WriteView>("PUT", `${under(house, "inboxes", name)}/subscribers/${encodeURIComponent(pet)}`, { ...subscriber, ...(revision === undefined ? {} : { revision }) }),
  removeInbox: (house: string, name: string) => call<WriteView>("DELETE", under(house, "inboxes", name)),
  pollInbox: (house: string, name: string) => call<InboxView>("POST", `${under(house, "inboxes", name)}/poll`),
  addChannel: (house: string, kind: string, { own, ...common }: ChannelFields) => call<WriteView>("POST", `${housePath(house)}/channels`, { kind, ...own, ...common }),
  /** A new endpoint token, generated by Household (so it shows its last four once saved): given once, here. */
  endpointToken: () => call<{ token: string }>("POST", "/api/endpoint-token"),
  // A channel by its id (`ChannelView.id`): never by its chat, which another channel may share.
  updateChannel: (house: string, id: string, { own, ...common }: ChannelFields) => call<WriteView>("PATCH", under(house, "channels", id), { ...own, ...common }),
  /** Who is in a channel and who gets what is addressed to none, the rest of it as it is. */
  placeBots: (house: string, id: string, pets: string[], first: string | null) => call<WriteView>("PATCH", under(house, "channels", id), { pets, default: first }),
  removeChannel: (house: string, id: string) => call<WriteView>("DELETE", under(house, "channels", id)),
  /** The groups a bot sees, for a new channel's chat: of a token typed for `kind`, or of the bot of the channel of chat `channel`. */
  startChatWatch: (house: string, of: { kind: string; token: string } | { channel: string }) => call<ChatWatchStartView>("POST", `${housePath(house)}/chat-watches`, of),
  chatWatch: (house: string, id: string) => call<ChatWatchView>("GET", under(house, "chat-watches", id)),
  stopChatWatch: (house: string, id: string) => call<void>("DELETE", under(house, "chat-watches", id)),
  addOwner: (house: string, platform: string, id: string, note?: string | null) => call<WriteView>("POST", `${housePath(house)}/owners`, { platform, id, note }),
  updateOwner: (house: string, platform: string, id: string, note: string | null) => call<WriteView>("PATCH", `${under(house, "owners", platform)}/${encodeURIComponent(id)}`, { note }),
  /** By its id in the view (`OwnerView.ref`): whatever its platform's name is. */
  removeOwnerByRef: (house: string, ref: string) => call<WriteView>("DELETE", `${under(house, "owners", ref)}`),
  removeOwner: (house: string, platform: string, id: string) => call<WriteView>("DELETE", `${under(house, "owners", platform)}/${encodeURIComponent(id)}`),
  /** A new pet, in the house's channels of `channels` (their chats) from the start. */
  /** `channels`: the ids of the channels it joins (`ChannelView.id`). */
  addBot: (house: string, name: string, pet: BotFields, channels: string[] = []) => call<WriteView>("POST", `${housePath(house)}/pets`, { name, ...pet, channels }),
  updateBot: (house: string, name: string, pet: Partial<BotFields>) => call<WriteView>("PATCH", under(house, "pets", name), pet),
  /** Deletes the bot; `files`: what becomes of its home folder (archived with its memory, or deleted). */
  removeBot: (house: string, name: string, files: FilesChoice) => call<WriteView>("DELETE", `${under(house, "pets", name)}?files=${files}`),
  keys: () => call<KeyView[]>("GET", "/api/keys"),
  addKey: (name: string, key: KeyFields) => call<KeysView>("POST", "/api/keys", { name, ...key }),
  updateKey: (name: string, key: KeyFields) => call<KeysView>("PATCH", `/api/keys/${encodeURIComponent(name)}`, key),
  removeKey: (name: string) => call<KeysView>("DELETE", `/api/keys/${encodeURIComponent(name)}`),
  volumes: (house: string) => call<VolumesView>("GET", `${housePath(house)}/volumes`),
  checkVolume: (house: string, path: string) => call<FolderInfo>("POST", `${housePath(house)}/volumes/check`, { path }),
  addVolume: (house: string, name: string, fields: VolumeFields) => call<WriteView>("POST", `${housePath(house)}/volumes`, { name, ...fields }),
  updateVolume: (house: string, name: string, fields: VolumeFields, revision?: string) => call<WriteView>("PUT", under(house, "volumes", name), { ...fields, ...(revision === undefined ? {} : { revision }) }),
  removeVolume: (house: string, name: string) => call<WriteView>("DELETE", under(house, "volumes", name)),
  secrets: (house: string) => call<SecretView[]>("GET", `/api/houses/${encodeURIComponent(house)}/secrets`),
  /** The plugins' credential sources, with their accounts in the workspace (a GitHub App's installations). */
  secretSources: (house: string) => call<SourceSummary[]>("GET", `/api/houses/${encodeURIComponent(house)}/sources`),
  /** The accounts of credential sources in workspaces no longer in household.yaml (removed by hand), and their deletion. */
  sourceOrphans: () => call<WorkspaceAccountsView[]>("GET", "/api/sources/orphans"),
  /** Exactly the accounts `orphan` lists (its consent): refused once they changed. */
  pruneSourceOrphans: (orphan: WorkspaceAccountsView) => call<AccountsOutcome>("DELETE", `/api/sources/orphans/${encodeURIComponent(orphan.house)}?consent=${encodeURIComponent(orphan.consent)}`),
  /** Removes the account the owner chose, as they saw it: the workspace's revision and the account's version, as listed. */
  removeSourceAccount: (house: string, source: string, account: string, seen: { revision: string; version: string }) => call<{ removed: boolean }>("DELETE", `/api/houses/${encodeURIComponent(house)}/sources/${encodeURIComponent(source)}/accounts/${encodeURIComponent(account)}?revision=${encodeURIComponent(seen.revision)}&version=${encodeURIComponent(seen.version)}`),
  addSecret: (house: string, name: string, secret: SecretFields) => call<{ secrets: SecretView[]; paused?: string; account?: { account: string; label: string; warning?: string } }>("POST", `/api/houses/${encodeURIComponent(house)}/secrets`, { name, ...secret }),
  updateSecret: (house: string, name: string, secret: Partial<SecretFields>) => call<{ secrets: SecretView[]; paused?: string; /** "Scouts may use" went off with the change (its hosts, header or variable). */ scoutsOff?: true }>("PATCH", `/api/houses/${encodeURIComponent(house)}/secrets/${encodeURIComponent(name)}`, secret),
  /** `confirmed`: its owner read that an old scout used it (`SecretView.oldScouts`), and removes it anyway. */
  removeSecret: (house: string, name: string, confirmed = false) => call<{ secrets: SecretView[]; paused?: string }>("DELETE", `/api/houses/${encodeURIComponent(house)}/secrets/${encodeURIComponent(name)}${confirmed ? "?confirm=old-scouts" : ""}`),
  /** "Hide from bots" off (`visible`) or on: no bot or sideworker gets even its placeholder. */
  setSecretBots: (house: string, name: string, visible: boolean, confirmed = false) => call<{ secrets: SecretView[]; paused?: string }>("PUT", `/api/houses/${encodeURIComponent(house)}/secrets/${encodeURIComponent(name)}/bots`, { visible, ...(confirmed ? { confirm: "old-scouts" } : {}) }),
  /** "Scouts may use" on or off: whether a bot may name it on a scout's Run card. */
  setSecretScouts: (house: string, name: string, on: boolean) => call<{ secrets: SecretView[]; paused?: string }>("PUT", `/api/houses/${encodeURIComponent(house)}/secrets/${encodeURIComponent(name)}/scouts`, { on }),
  signOut: () => call<void>("POST", "/api/logout"),
  // Sign-ins, by their credential source's id (the Keys page and the guided setup): the sources that make them, then one
  // key's sign-in started, followed, finished with the code its page shows (a code sign-in) and cancelled.
  sources: () => call<SigninSourceView[]>("GET", "/api/sources"),
  startSignin: (source: string, key: string, attempt?: string) => call<SourceSigninView>("POST", `/api/sources/${encodeURIComponent(source)}/signin`, { key, ...(attempt === undefined ? {} : { attempt }) }),
  signinState: (source: string, key: string) => call<SourceSigninStateView>("GET", `/api/sources/${encodeURIComponent(source)}/signin/${encodeURIComponent(key)}`),
  finishSignin: (source: string, signin: string, code: string) => call<KeysView>("POST", `/api/sources/${encodeURIComponent(source)}/signin/${encodeURIComponent(signin)}/code`, { code }),
  /** Key `key`'s sign-in left half-way: only sign-in `signin` when given (if it still is the key's), else whatever is under way. */
  cancelSignin: (source: string, key: string, signin?: string) => call<{ tooLate?: boolean }>("DELETE", `/api/sources/${encodeURIComponent(source)}/signin/${encodeURIComponent(key)}${signin === undefined ? "" : `?id=${encodeURIComponent(signin)}`}`),
  // The guided setup (/setup): a new bot and the wait for its first message, by the setup of `plugin`, whose kind `kind` is.
  // `read` false: the wait kept for setup, the bot not read (the owner keeps its webhook): the ids are typed.
  listenBot: (plugin: string, house: string, kind: string, token: string, read = true) => call<BotListenView>("POST", `${botSetup(plugin)}/watch`, { house, kind, token, ...(read ? {} : { watch: false }) }),
  /** What keeps a new bot from being read that its messenger's setup can fix (a webhook set elsewhere); null: nothing. */
  botProblem: (plugin: string, house: string, kind: string, token: string) => call<{ problem: SetupBotProblem | null }>("POST", `${botSetup(plugin)}/bot-problem`, { house, kind, token }),
  fixBotProblem: (plugin: string, house: string, kind: string, token: string, problem: string) => call<Record<string, never>>("POST", `${botSetup(plugin)}/fix-bot-problem`, { house, kind, token, problem }),
  botListen: (plugin: string, id: string) => call<BotListenStatus & { bot: string }>("GET", `${botSetup(plugin)}/watch/${encodeURIComponent(id)}`),
  listenAgain: (plugin: string, id: string) => call<BotListenStatus & { bot: string }>("POST", `${botSetup(plugin)}/watch/${encodeURIComponent(id)}/again`),
  /**
   * A new channel's own fields (its tokens) checked, and member `member`'s chat with its bot found, by the setup of plugin
   * `plugin`, whose kind `kind` is: for workspace `house` (one there is, or a new one's name). Nothing is written.
   */
  memberChat: (plugin: string, house: string, kind: string, fields: Record<string, string>, member: string) => call<{ chat: string; owner: string; url: string }>("POST", `${botSetup(plugin)}/resolve-chat`, { house, kind, fields, member }),
  /** Everything the setup gathered, made at once. */
  setUp: (setup: SetupFields) => call<WriteView>("POST", "/api/onboarding/setup", setup),
  /** The bot's group asked about again, after its settings changed. */
  checkGroup: (plugin: string, id: string) => call<BotListenStatus & { bot: string }>("POST", `${botSetup(plugin)}/watch/${encodeURIComponent(id)}/check`),
};
