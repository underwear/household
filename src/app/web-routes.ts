import { isSourceManaged, SECRET_HOSTS_MAX } from "../core/secrets";
import type { ScoutSecretAccess } from "./scout-secret-access";
import { SAVED_NOT_APPLIED } from "./config-writes";
import { randomBytes } from "node:crypto";
import type { ConnectorSummary } from "../core/connectors";
import { placementOf, profileOf, roleOf } from "../core/agent-profile";
import { currentRoom, ownerSamples } from "../core/metrics";
import { CONNECTOR_KIND_SEGMENT, oauthCookieName, signedInPath } from "../core/connect-flows";
import type { HouseInboxes } from "./house-inboxes";
import type { InboxDestinations } from "./inbox-destinations";
import { pausedWords } from "../core/resource-state";
import { defaultInboxTitle, houseInboxSchema, inboxSubscriberSchema, keepInboxCredentials, namesAddress, pollSourceSchema, type HouseInbox, type InboxDestinationView, type InboxView, type PollSource } from "../core/house-inboxes";
import type { Previews } from "./previews";
import { FeatureRegistry, previewSettings } from "../core/house-features";
import { sideworkerProfileProblems } from "./agents";
import { sideworkerProfilesSchema } from "../infra/config-schema";
import type { Sideworkers } from "./sideworkers";
import { workspaceBudget, workspaceResourcesSchema, type ResourceAllocation, beyondHost } from "../core/resources";
import { petCpuSchema, petMemorySchema, petResources, type HostCapacity } from "../core/resources";
import { hostCapacity } from "../infra/host";
import type { Monitoring } from "./monitoring";
import { householdTimezone, validTimezone } from "../core/timezone";
import type { ParkedView } from "./parked";
import { CronError } from "../core/cron";
import { InstructionFileError } from "../infra/pet-instructions";
import type { HomeInstructions, HomeSkills } from "./home-locks";
import { HouseSkills, SkillFileError, builtinSkills, isBuiltinLink, isReservedSkillPath, PERSONAL_SKILLS, type BuiltinSkill } from "../infra/house-skills";
import type { PetEnvironment } from "./environment";
import { z } from "zod";
import { HouseholdError, OwnerError } from "../core/errors";
import { secretWords } from "../core/redact";
import { callerOwner, channelField, channelKey, channelName, defaultPet, homeChannel, homeKind, issueField, shownKind, type WatchChats } from "../core/channels";
import { fieldIssueMessage } from "../core/workspace-problems";
import { DEFAULT_PET_EMOJI } from "../core/emoji";
import { findHouse, petDisplay, petTitle, type House, type Household } from "../core/household";
import { PET_NAME_PATTERN, shownName } from "../core/names";
import { formatAllowEntry, sameEndpoint } from "../core/network-policy";
import { NOTE_MAX } from "../infra/config-schema";
import { ChangedSince, NotFoundError, partRevisionSchema, type ConfigStore, type EditOptions } from "../infra/config-store";
import { configParts, type ConfigPart } from "../core/config-parts";
import { accessRevision } from "./connector-host";
import type { EventLog } from "../infra/event-log";
import type { WebHandler } from "../infra/web-server";
import { PROVIDERS, type AgentKey } from "../core/keys";
import type { AgentModels } from "./agent-models";
import { agentHosts, agentOf, DEFAULT_AGENT, expectedMissesOf, harnessVariableWords, keyKind, knownCredentialSources, LEGACY_SIGNIN_WORDS, reservedEnvOf, typedKeyProblem, type Agents } from "./agents";
import { namesSource } from "../core/credential-source";
import { builtinRefusal, checkFields, fieldRefusal, fieldsShown, type ChannelChecks } from "./channel-fields";
import { unavailableWords } from "./channels";
import { keyViews, secretViews } from "./keys";
import { READ_WAIT_MS, SourceAccountsRefusal, StaleWorkspaceError, type LockedSourceAccounts, type SourceAccounts, type WorkspaceGuard } from "./source-accounts";
import { outcomeLines, type AccountsOutcome, type WorkspaceAccountsView } from "../core/secret-sources";
import { channelScope, describeCredential, type CredentialTimes, type GeneratedTokens } from "./credentials";
import { failureAnswer } from "../infra/failures";
import type { RouteEntry } from "./route-table";
export type { RouteEntry } from "./route-table";
import { channelBotKey, coreInboxBot, ownerProblem, type ChannelKinds, type KnownBots, type Platforms } from "./kinds";
import type { PetStatus } from "./pet-plane";
import { requestDomain, requestPort, type NetworkRequests } from "./network-requests";
import { clearedCookie, cookieValue, sessionCookie, sessionCookieName, type WebAuth } from "./web-auth";
import type { AgentView, FeatureView, ChannelKindView, ChatWatchStartView, CodeSigninProgressView, CodeSigninView, DeviceLoginView, HouseView, KeysView, KeyView, MeView, SigninSourceView, SourceSigninStateView, SourceSigninView, WriteView } from "./web-views";
import type { SigninAccount } from "../core/credential-source";
import type { SourceSignins } from "./source-signins";
import type { KeySignin } from "./keys";
import { namesFacts, type SigninFacts } from "../core/signin-facts";
import type { Onboarding } from "./onboarding";
import type { ChatWatches } from "./chat-watches";
import { DEFAULT_BOT, botChoice, defaultBotSize, offHarnessWords, setupCatalog, type SetupCatalog } from "../core/onboarding";
import { harnessWantedIn } from "./bundled-kinds";
import { assertName } from "../core/names";
import type { AlsoChannel } from "../infra/config-store";
import type { Allowance } from "../core/allowance";
import { LOG_KINDS, readLog, type LogKind } from "./household-log";
import { isPetLogSource, PET_LOG_SOURCES, type PetLogSource, type PetLogView } from "./pet-logs";
import { DEFAULT_LIFECYCLE, lifecycleSchema } from "../core/lifecycle";
import { nestingIn, volumeFieldsSchema, volumeNameSchema, volumeTarget, type Volume } from "../core/volumes";
import { effectivePetHome, PET_WORKSPACE, petInstructionsPath } from "../core/household";
import { ensureFolder, inspectFolder, mountable } from "../infra/volume-folders";
import { join } from "node:path";
import type { PetAvailability, VolumesView, WorkspaceBudgetView } from "./web-views";
import { removeBot, removeKeptVm, removeWorkspace, StaleRemovalError, type DeletionOutcome, type FilesChoice, type Removal, type RemovalDeps } from "./deletions";
import { homeVolume } from "./homes";

/**
 * Why key `name` can't be given value `value` (p6-design.md §4.11): it is a credential source's sign-in now, and a
 * sign-in is removed (its data deleted) before a pasted key takes its name, never replaced in place. None: no new value.
 */
function signinReplaced(household: Household, name: string, value: string | undefined, stores: readonly SigninFacts[] = []): string | undefined {
  if (!value?.trim()) return undefined;
  const current = household.keys.find((key) => key.name === name);
  if (!current || !(knownCredentialSources().some((source) => namesSource(source, current)) || stores.some((facts) => namesFacts(facts, current)))) return undefined;
  return `key '${name}' is a sign-in, so remove it first (house key rm ${name}) and then add the pasted key`;
}

/** A connector kind's sign-in callback (core's frame for plugins' kinds, p4-design.md §3.3). */
const CALLBACK_PATH = new RegExp(`^/api/connectors/${CONNECTOR_KIND_SEGMENT}/callback$`);

const RESERVED_SKILL = "Names starting with household- are Household's own skills";
/** How long a key's removal waits for its sign-in's deletion before it answers (one still going on is said with it). */
const SIGNIN_DELETION_WAIT_MS = 1_000;
/** The skill a newly written file starts, when it is a skill's SKILL.md. */
const newSkill = (path: string) => /^([^/]+)\/SKILL\.md$/.exec(path)?.[1];

export interface WebRoutesDeps {
  /** The workspace switches there are now (`GET /api/features`): Household's own and the plugins' on. Core's alone when absent. */
  features?: FeatureRegistry;
  resourceAllocations?(house: string): ResourceAllocation[];
  /** The parked data a restore set aside (app/parked.ts): listed, restored where it is used, or removed. */
  parked?: {
    list(): { entries: ParkedView[]; unreadable: string[] } | Promise<{ entries: ParkedView[]; unreadable: string[] }>;
    restore(id: string): Promise<string[]>;
    remove(id: string): Promise<void>;
  };
  /**
   * Drops the records from before the agents' records that core's first migration set aside (the owner looked at
   * them, `house doctor`): how many there were.
   */
  forgetUnreadableAgents?(): number;
  connectorRoutes?: (request: Request) => Promise<Response | undefined>;
  /**
   * The accounts of plugins' credential sources (app/source-accounts.ts): listed, added by a source's form, removed;
   * what a secret added from one may go to; where each secret from one gets its value. None: no source is offered.
   */
  sources?: Pick<SourceAccounts, "summaries" | "connect" | "remove" | "check" | "hostsOf" | "usersOf" | "secretSource" | "exclusive" | "orphans" | "prune" | "revision" | "inventory" | "createGuard" | "deleteGuard" | "stillGuard" | "exclusiveWithin">;
  /** Every kind of connector and its accounts in a workspace, in the same words (the CLI's list, the admin's). */
  connectorSummaries?: (house: string) => ConnectorSummary[];
  scoutRoutes?: (request:Request)=>Promise<Response|undefined>;
  /** A bot's home as it resolves now (`Chat.homePlace`). */
  homePlace?(house: string, pet: string): { channel: string; name: string; default: boolean } | undefined;
  /** How a bot runs when not as configured (unavailable, or on its last working settings); undefined when it does. */
  availability?(house: string, pet: string): PetAvailability | undefined;
  /** Why the workspace is paused (its config as written cannot apply); undefined when it applies. */
  heldWorkspace?(house: string): string | undefined;
  /**
   * Why the workspace's config `house` (as just written, in `household`: what is between workspaces counts too) pauses
   * it, from that config alone (the daemon's verdict): a save that adds no problem is taken, and its answer says the
   * workspace stays paused, and why.
   */
  pausedBy?(house: House, household: Household): string | undefined;
  /** The web chat's API (`chatRoutes`). */
  chatRoutes?: (request: Request) => Promise<Response | undefined>;
  /** The approvals' API (`approvalRoutes`): told which surface asks (the admin, or the CLI over the control socket). */
  approvalRoutes?: (request: Request, surface: "admin" | "cli") => Promise<Response | undefined>;
  /** The login service's API (`loginServiceRoutes`, `/api/service`). */
  serviceRoutes?: (request: Request) => Promise<Response | undefined>;
  /** The plugins' API (`pluginRoutes`): adding and removing a plugin's code only from the CLI (the control socket). */
  pluginRoutes?: (request: Request, surface: "admin" | "cli") => Promise<Response | undefined>;
  /** The plugins' own owner routes (`pluginOwnerApi`), under each one's place: behind the same sign-in as every `/api/` path. */
  pluginOwnerApi?: (request: Request) => Promise<Response | undefined>;
  /** The messenger plugins' setup, served by core at `/api/plugins/<id>/setup/*` (`messengerSetupRoutes`): before their own routes. */
  setupRoutes?: (request: Request) => Promise<Response | undefined>;
  previews?: Pick<Previews, "list" | "close">;
  sideworkers?: Pick<Sideworkers, "list" | "closeForOwner" | "expanded">;
  auth: WebAuth;
  skills?: HouseSkills;
  /** A bot's own skills, in its home (under its home's lock, `guardedHomes`). */
  petSkills?: HomeSkills;
  /** The skills VMs get from Household (app/skills-assembly.ts): its own and its active plugins'. Household's own folder's when none. */
  builtinSkills?(): BuiltinSkill[];
  /** The owner made a new skill (its SKILL.md): a house's shared one (no `pet`) or a pet's own. Tells the pets. */
  skillAdded?(house: string, pet: string | undefined, name: string): void;
  /** A bot's instructions, in its home (under its home's lock, `guardedHomes`). */
  instructions?: HomeInstructions;
  houseInboxes?: HouseInboxes;
  /** Inboxes' owner destinations: classified as an inbox is saved, forgotten as it is removed (p5-design.md §3.6). */
  inboxDestinations?: InboxDestinations;
  monitoring?: Pick<Monitoring, "history"> & Partial<Pick<Monitoring, "latest">>;
  /** Which boot a pet's VM is in now, as the host records it (`PetPlane.bootOf`); null, or none given, when not known. */
  currentBoot?(house: string, pet: string): Promise<string | null>;
  config: ConfigStore;
  agents: Agents;
  /** The kinds of channel this build knows, with their fields. */
  channelKinds: ChannelKinds;
  /** What checks their fields a form gives (a bot token: its shape, with Telegram) and says what a value is. */
  checks: ChannelChecks;
  /** Why a channel of a kind is refused now, when it is a plugin's that is off or failed (`ChannelRegistry.refusal`). */
  kindRefusal?: (kind: string) => string | undefined;
  /** The plugin on whose kind a kind is (`PluginHost.kindOwner`): where the admin asks its setup. None: core's own. */
  kindOwner?: (kind: string) => string | undefined;
  /** The plugin a kind no one knows now needs (installed, off or failed): what an unavailable channel of it is said with. */
  kindPlugin?: (kind: string) => { id: string; label: string; failed?: boolean } | undefined;
  /** The installed plugin a platform no one knows now is of, off or not working (its owners are kept for it). */
  platformPlugin?: (platform: string) => { id: string; label: string; failed?: boolean } | undefined;
  /**
   * A workspace member's chat with a bot of a channel of `kind`, from the channel's own fields (its tokens, checked
   * already): its kind's plugin's setup (`MessengerSetup.resolveChat`), refused when it has none. None: no kind finds one.
   */
  resolveChat?: (kind: string, fields: Record<string, string>, member: string) => Promise<{ chat: string; owner: string; url: string }>;
  /** Their platforms (what an owner's id is). */
  platforms: Platforms;
  /** The bot an inbox source reads itself, as the plugins on tell it (`ChannelRegistry.inboxBot`); none: core's alone. */
  inboxBot?: (source: { kind: string } & Record<string, unknown>) => string | undefined;
  /** The daemon's reload (the same as `house reload`). */
  apply: () => Promise<unknown>;
  /**
   * What removing a bot or a workspace records besides the config edit: that their VMs and Docker disks are to go
   * (app/deletions.ts), and which VMs are kept, stopped, since they left the config by hand.
   */
  removal: Omit<RemovalDeps, "config">;
  /** The plugins that keep bots' data and are not on now, by label: what they keep of a deleted bot is cleared when each is next on. */
  laterKeepers?: () => { id: string; label: string; removed?: true }[];
  /** Update gateway secret rules without restarting pet sessions. */
  applySecrets?: () => Promise<unknown>;
  /** "Scouts may use" (app/scout-secret-access.ts): the owner's record of the secrets a bot may name for a scout. */
  scoutAccess?: Pick<ScoutSecretAccess, "allowed" | "set" | "assertCanAllow">;
  petStates: () => Promise<PetStatus[]>;
  /** A key's allowance as its provider last said it (the gateway's meter); undefined when it never did. */
  allowances?: (key: string) => Allowance | undefined;
  /** Why a house's channel (by key) is not open, if it is not. */
  channelProblem: (house: string, key: string) => string | undefined;
  state: () => MeView["state"];
  version: string;
  events: EventLog;
  networkRequests?: Pick<NetworkRequests, "active" | "revoke">;
  environment?: PetEnvironment;
  modelCatalog?: Pick<AgentModels, "list">;
  terminalSnapshot?: (house: string, pet: string, agent: string) => Promise<{ text: string } | undefined>;
  /** The Household log (events.jsonl), read by `/api/logs`. */
  eventLog?: string;
  /** One of a pet's logs in its VM; undefined when the VM is not running. */
  petLog?: (house: string, pet: string, source: PetLogSource, read: { lines?: number; after?: string }) => Promise<PetLogView | undefined>;
  /** The machine's CPUs and memory, what the forms weigh a pet's against; this one's when not given. */
  host?: HostCapacity;
  /** How long a write waits for its reload before it answers that it is still applying (default 5 s). */
  applyWaitMs?: number;
  /** The setup's sign-ins and waits for a bot's first message. */
  onboarding?: Onboarding;
  /** The lists of chats a bot sees, for a new channel's chat; none: no kind's chat is picked here. */
  chatWatches?: Pick<ChatWatches, "start" | "status" | "stop">;
  /** How the kinds whose chat is picked (`pickChat`) watch a bot no channel runs, by kind (`chatWatchers`). */
  chatWatchers?: ReadonlyMap<string, WatchChats>;
  /** New sign-ins, by source id (`SourceSignins`): the daemon's one place that makes them. */
  sourceSignins?: SourceSignins;
  /**
   * What setup offers for a model (`setupCatalogOf`), as it is now (a harness plugin turned on brings its own); absent:
   * the harnesses' pasted keys alone, no sign-ins.
   */
  setup?: SetupCatalog | (() => SetupCatalog);
  /** A key's sign-in as its source last saved it (whose, until when); undefined for a pasted key. */
  signins?: (key: Pick<AgentKey, "name" | "provider" | "value">) => KeySignin | undefined;
  /** The plugin key sources' shipped facts (p68-design.md §2.1): their keys shown as theirs, generated notes as fixed ones. */
  signinStores?: () => readonly SigninFacts[];
  /**
   * Removes a key through `edit` (given the options to pass on), its sign-in's data deleted in a task of its own, any
   * renewal of it ended first (p6-design.md §4.11): `done` once that deletion is over.
   */
  removeSignin?: <T>(key: string, edit: (options: EditOptions) => Promise<T>) => Promise<{ value: T; done: Promise<void> }>;
  /** Removed keys' sign-ins still being deleted (key, source, why): said beside the keys a write answers with. */
  signinDeletions?: () => { key: string; source: string; why: string }[];
  /** Every stored credential's value (keys, secrets, tokens, passwords): masked in what an unexpected error logs. */
  secretValues?: () => readonly string[];
  /** When each key and secret was added and last replaced (noted at each look); none: no times shown. */
  credentialTimes?: Pick<CredentialTimes, "of">;
  /** The endpoint tokens Household generated (`POST /api/endpoint-token`); none: every endpoint token counts as typed. */
  generatedTokens?: Pick<GeneratedTokens, "mint" | "generated">;
  /** Where the bots' homes are on this computer (shown on the Volumes pages). */
  homesDir?: string;
  /** Host folders no volume may be (infra/volume-folders.ts `protectedFolders`). */
  protectedDirs?: () => readonly string[];
  /** The isolation predicate at share time (`PetPlane.msbIsolation` with the folder to share); none: not checked. */
  msbShareCheck?: (share: string) => string | undefined;
}

/**
 * The web routes, and the same API without a browser session for the daemon's own control socket (the CLI); `routes`:
 * every route of this API's own table (a test enumerates them; the connector and scout routers have their own).
 */
export type ApiHandler = WebHandler & { local: (request: Request) => Promise<Response>; routes: readonly RouteEntry[] };

/** A query parameter as a whole number from 0, or undefined when it is not there; a 400 when it is not one. */
function count(query: URLSearchParams, name: string): number | undefined {
  const value = query.get(name);
  if (value === null || value === "") return undefined;
  if (!/^\d{1,12}$/.test(value)) throw new HouseholdError(`${name} must be a whole number`);
  return Number(value);
}

/** A request to an API route: the parts its pattern captured, decoded. */
interface Call {
  request: Request;
  params: string[];
}

type Route = [method: string, pattern: RegExp, handle: (call: Call) => Promise<Response>];

const nameBody = z.strictObject({ name: z.string() });
/** A sign-in started: its key, and the note of a new one where its source takes one (`house key signin … --note`). */
const signinBody = z.strictObject({
  key: z.string(), note: z.string().max(500).optional(),
  /** The caller's own id for a device sign-in, chosen before it asks: it can cancel that one while its VM comes up. */
  attempt: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/).optional(),
});
/** A ChatGPT sign-in: its key, and the note of a new one (`house key signin codex-chatgpt <name> --note`). */
const deviceLoginBody = z.strictObject({ name: z.string(), note: z.string().max(500).optional() });
const codeBody = z.strictObject({ code: z.string().min(1).max(1100) });
const hostBody = z.strictObject({ host: z.string() });
const hostsBody = z.strictObject({ hosts: z.array(z.string()).min(1).max(50) });
// TODO(v0.23.0): drop the setup's and the channels' old member-DM paths (`/api/onboarding/slack`, `…/slack/resolve`) and
// their bodies: they answer as the Slack plugin's setup for the one release Slack became a plugin in (v0.22.0,
// p4-design.md §4.1), the web and the CLI using the plugin's path already.
const memberDmBody = z.strictObject({ house: z.string(), token: z.string(), appToken: z.string(), member: z.string() });
// What the setup page gathered, made at once: a key (one there is, or a pasted one), a new workspace and its budget,
// and its channel (a Telegram bot watched, with its owner and, for a group, the group found; or a Slack app and its
// owner's member ID). The bot is setup's own (DEFAULT_BOT).
const setupBody = z.strictObject({
  // A saved key by its name; or by its name and what it was when the owner chose it (`saw`: refused if it changed since);
  // or a new key.
  key: z.union([z.string(), z.strictObject({ name: z.string(), saw: z.strictObject({ provider: z.string(), kind: z.string().nullable() }) }), z.strictObject({ name: z.string(), provider: z.string(), value: z.string(), note: z.string().nullish() })]),
  workspace: z.strictObject({ name: z.string(), cpus: petCpuSchema, memoryMiB: petMemorySchema }),
  channel: z.union([
    z.strictObject({ telegram: z.strictObject({ listen: z.string(), owner: z.string(), chat: z.string().nullish() }) }),
    z.strictObject({ slack: z.strictObject({ token: z.string(), appToken: z.string(), member: z.string() }) }),
  ]).nullish(),
  // Its bot's model and reasoning effort, of what its harness declares; left out: the harness's defaults.
  bot: z.strictObject({ model: z.string().nullish(), reasoningEffort: z.string().nullish() }).nullish(),
});
/** What the admin says of an owner on a platform this Household does not have. */
const UNKNOWN_PLATFORM_OWNER = "This Household doesn't have this platform (one removed, or the config is from a newer Household): the owner is kept as written and makes nobody an owner. Remove it, or add the platform back.";
/** What the admin says of an owner on the platform of a plugin installed but not on: kept for it, of no use until then. */
const offPluginOwner = (plugin: { id: string; label: string; failed?: boolean }) =>
  `This platform is plugin ${plugin.label}'s, which is ${plugin.failed ? "not working (`house plugin ls` says why)" : `off (Settings → Plugins, or \`house plugin enable ${plugin.id}\`)`}: the owner is kept as written and makes nobody an owner until the plugin is on.`;
const ownerBody = z.strictObject({ platform: z.string(), id: z.string(), note: z.string().nullish() });
const ownerNoteBody = z.strictObject({ note: z.string().nullable() });
// A field left out stays as it is; null (or "") removes it. The config's own rules check the values.
const optional = z.string().nullish();
const petFields = { cpus: petCpuSchema.nullish(), memoryMiB: petMemorySchema.nullish(), enabled: z.boolean().optional(), title: optional, emoji: optional, aliases: z.array(z.string()).nullish(), agent: optional, model: optional, reasoningEffort: optional, mode: optional, settings: z.record(z.string(), z.string().nullable()).nullish(), key: optional, lifecycle: lifecycleSchema.nullish() };
const newKeyBody = z.strictObject({ name: z.string(), provider: z.string(), value: z.string(), note: optional, houses: z.array(z.string()).nullish(), allowOverage: z.boolean().nullish() });
const keyBody = z.strictObject({ provider: z.string().optional(), value: z.string().optional(), note: optional, houses: z.array(z.string()).nullish(), allowOverage: z.boolean().nullish() });
const secretFields = { value: z.string().optional(), hosts: z.array(z.string()).max(SECRET_HOSTS_MAX).optional(), header: optional, env: z.string().optional(), note: optional };
// `from`: a secret whose value comes from an account of a plugin's credential source (no value typed, then): one the
// workspace has (`account`), or a new one by the source's form (`fields`), added only once the secret checks.
const newSecretBody = z.strictObject({
  name: z.string(), ...secretFields,
  // Hidden from bots from the start, written in the same edit (never a moment when bots get it); and "Scouts may use"
  // on in the same request (a typed value only: a credential source's never reaches a scout).
  hidden: z.boolean().optional(), scouts: z.boolean().optional(),
  // `revision`: the workspace's as the owner saw it (`SourceSummary.revision`), when the form opened.
  // `version`: the chosen account's, as listed when it was chosen (`SourceAccountView.version`): refused once it changed.
  from: z.strictObject({ source: z.string().max(40), revision: z.string().min(1).max(64), account: z.string().max(200).optional(), version: z.string().min(1).max(64).optional(), fields: z.record(z.string(), z.unknown()).optional() })
    .refine((from) => (from.account === undefined) !== (from.fields === undefined), "an account of the source, or a new one's form (fields): one of the two")
    .refine((from) => (from.account === undefined) === (from.version === undefined), "an account of the source is chosen with its version, as the list of its accounts gives it").optional(),
});
const sourceAccountBody = z.strictObject({ revision: z.string().min(1).max(64), flow: z.literal("form").optional(), fields: z.record(z.string(), z.unknown()).optional() });
const secretChangeBody = z.strictObject({ ...secretFields, confirm: z.literal("old-scouts").optional() });
// `channels`: the chats of the house's channels it joins as it is added.
const newPetBody = z.strictObject({ name: z.string(), channels: z.array(z.string()).max(50).optional(), ...petFields });
/** A bot's edit: its fields, and its home (`web`, a two-way channel's chat it is in, or null for the default). */
const petBody = z.strictObject({ ...petFields, home: z.string().trim().min(1, "home is empty: send null for the default").max(256).nullish() });
// The fields every channel has, and its chat (given when it is added, never changed: another chat is another
// channel); its kind's own (token, …) are strings, checked against the kind's descriptor (`ownFields`), then by
// the config's rules.
const commonChannel = { name: optional, note: optional, pets: z.array(z.string()).optional(), default: optional, forwardGeneral: z.boolean().nullish() };
/** `owner`: an HTTP endpoint's only, and required there: whether whoever holds its token speaks as an owner (true) or a guest. */
// The chats a bot sees: of a token typed for a new channel of `kind`, or of the bot of the channel of chat `channel`.
const chatWatchBody = z.union([z.strictObject({ kind: z.string(), token: z.string() }), z.strictObject({ channel: z.string() })]);
const newChannelBody = z.object({ kind: z.string(), chat: z.string(), slackMember: z.string().optional(), owner: z.boolean().optional(), ...commonChannel }).catchall(z.string());
const NO_NEW_CHAT = "a channel's chat names it: another chat is another channel (remove this one, add that one)";
const channelBody = z.object({ chat: z.never({ error: NO_NEW_CHAT }).optional(), ...commonChannel }).catchall(z.string());

/** `forwardGeneral` on is refused for a kind without a General to forward from. */
function generalForwarding(kinds: ChannelKinds, kind: string, on: boolean | null | undefined): void {
  if (on && !kinds.get(kind)?.forwardsGeneral) throw new HouseholdError("forwarding General is only for Telegram threaded DMs and groups with topics");
}
/** As the config keeps it: written when on, removed when off; left as it is when not given. */
const forwarding = (on: boolean | null | undefined) => (on === undefined ? {} : { forwardGeneral: on ? true : null });

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const failure = (status: number, error: string) => json({ error }, status);

/** A message for the browser: absolute paths (the config's, the state dir's) cut to their last part. */
export const withoutPaths = (message: string) => message.replace(/(?<![\w.:/])\/(?:[^\s/'"():]+\/)*([^\s/'"():]+)/g, "$1");

/** The code's names of fields as the owner knows them, where a refusal names the field it is about. */
const FIELD_WORDS: Readonly<Record<string, string>> = { pets: "bots", pet: "bot", houses: "workspaces", house: "workspace", helpers: "sideworkers", helper: "sideworker" };

/** A schema's definition, as zod keeps it: what `fieldPath` walks. */
type SchemaDef = { type?: string; shape?: Record<string, z.ZodType>; valueType?: z.ZodType; element?: z.ZodType; innerType?: z.ZodType; in?: z.ZodType; options?: z.ZodType[]; getter?: () => z.ZodType };
const defOf = (schema: z.ZodType | undefined): SchemaDef | undefined => (schema as { _zod?: { def?: SchemaDef } } | undefined)?._zod?.def;

/**
 * An issue's path, its schema's own field names in the owner's words (`pets` → `bots`), walked along `schema`: a key
 * of a map someone gave (a header's name, say) is theirs and stays as they wrote it, whatever it is.
 */
function fieldPath(schema: z.ZodType | undefined, path: readonly PropertyKey[]): PropertyKey[] {
  let at = schema;
  return path.map((part) => {
    let def = defOf(at);
    // Through what wraps a schema (optional, default, a pipe's input, a lazy one) to what has the field.
    for (let hops = 0; def && hops < 10; hops++) {
      const inner = def.innerType ?? def.in ?? def.getter?.();
      if (!inner || def.shape || def.valueType || def.element || def.options) break;
      at = inner;
      def = defOf(at);
    }
    if (def?.options) {
      at = def.options.find((option) => typeof part === "string" && Object.hasOwn(defOf(option)?.shape ?? {}, part));
      def = defOf(at);
    }
    if (def?.shape && typeof part === "string" && Object.hasOwn(def.shape, part)) {
      at = def.shape[part];
      return Object.hasOwn(FIELD_WORDS, part) ? FIELD_WORDS[part]! : part;
    }
    at = def?.valueType ?? def?.element;
    return part;
  });
}

/** Why a body does not fit `schema`, each of its fields named in the owner's words (`fieldPath`). */
export function fieldErrors(error: z.ZodError, schema?: z.ZodType): string {
  return z.prettifyError(new z.ZodError(error.issues.map((issue) => ({ ...issue, path: fieldPath(schema, issue.path) }))));
}

/** A request's JSON body, checked against `schema` (after `prepare`, which may fill it in or refuse it). */
async function bodyOf<T>(request: Request, schema: z.ZodType<T>, prepare: (raw: unknown) => unknown = (raw) => raw): Promise<T> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new HouseholdError("the body must be JSON");
  }
  const parsed = schema.safeParse(prepare(raw));
  if (!parsed.success) throw new HouseholdError(fieldErrors(parsed.error, schema));
  return parsed.data;
}

/** A failed reload after a write (the reload logs why): the change is in household.yaml all the same. */
/** Saved, not applied; `message`: what else was done meanwhile, said beside it (a workspace's accounts removed). */
class NotApplied extends Error {}

/** What a secret's change says when it turned "Scouts may use" off (its hosts, header or variable bound otherwise now). */
export const SCOUTS_OFF_WORDS = "scouts may no longer use it: its hosts, header or variable changed, which turns \"Scouts may use\" off";

/**
 * The web UI's routes: `/login` (a sign-in link) and the JSON API under `/api/`, all but sign-in and sign-out for
 * a signed-in browser only. Writes go to household.yaml through the ConfigStore, as the CLI's do, then the same
 * reload as `house reload`.
 */
export function webRoutes(deps: WebRoutesDeps): ApiHandler {
  /** The parked data's service; refused where there is none. */
  const parked = () => { if (!deps.parked) throw new HouseholdError("parked data is not kept here"); return deps.parked; };
  const { auth, config, events } = deps;
  const featureRegistry = deps.features ?? new FeatureRegistry();
  const host = deps.host ?? hostCapacity();
  /** Bots as the live registry tells them apart (`deps.channelKinds`, `deps.platforms`: a plugin's while it is on). */
  const inboxBot = deps.inboxBot ?? coreInboxBot;
  const liveBots: KnownBots = { kinds: () => deps.channelKinds, platforms: () => deps.platforms, inboxBot };
  const bootNow = async (house: string, pet: string) => await deps.currentBoot?.(house, pet).catch(() => null) ?? null;
  const loadEffective = async () => {
    const household = await config.load();
    return deps.sideworkers?.expanded(household) ?? household;
  };
  /** A key's value as the owner typed it: refused when it is one only Household writes (`typedKeyProblem`). */
  const refuseTypedKey = (value: string) => {
    const problem = typedKeyProblem(deps.agents, value);
    if (problem) throw new HouseholdError(problem);
    // A plugin key source's marker too (its shipped facts, H8): typed, it is no key.
    const stored = (deps.signinStores?.() ?? []).find((facts) => value.trim().startsWith(facts.marker.prefix));
    if (stored) throw new HouseholdError(`that value is how Household refers to a ${stored.marker.label} it keeps itself, not a key: sign in through Household instead (on the Keys page of the admin, or with the sign-in command \`house help\` lists)`);
  };

  /** What setup offers now: the harnesses known now (a plugin's on included), with their sources. */
  const setupNow = (): SetupCatalog => (typeof deps.setup === "function" ? deps.setup() : deps.setup ?? setupCatalog(deps.agents.values(), []));
  /** A source's sign-in as setup offers it: its service, and its name for the account's connectors. */
  const signinOf = (setup: SetupCatalog, source: string) => {
    const input = setup.methods.find((method) => method.input.kind === "signin" && method.input.source === source)?.input;
    return input?.kind === "signin" ? { service: input.service, connectors: input.connectors ?? null } : undefined;
  };
  /** The harnesses as the admin shows them, as they are now (a harness plugin turned on or off brings or takes its own). */
  const agentViews = (setup: SetupCatalog): AgentView[] => [...deps.agents.values()].map(({ name, label, description, accepts, models, defaultModel, modes, settings, providers, listModels, modelOptions, terminalSnapshot, attach }) => ({
    name,
    label,
    description: description ?? null,
    accountSignin: accepts?.flatMap((use) => (use.accountConnectors ? signinOf(setup, use.source) ?? [] : []))[0] ?? null,
    terminal: !!terminalSnapshot,
    ...(attach ? { attach: [...attach] } : {}),
    models,
    defaultModel,
    dynamicModels: !!listModels,
    modelOptions: models.map((id) => modelOptions?.(id) ?? { id, label: id }),
    modes: modes ? modes.options.map(({ id, label, description }) => ({ id, label, ...(description ? { description } : {}) })) : [],
    defaultMode: modes?.default ?? null,
    settings: settings?.map((setting) => ({ ...setting, options: [...setting.options] })) ?? [],
    providers,
  }));
  // Its own fields' schema is the server's: a form renders the fields as they are.
  /** The store's channel ids (`ConfigStore.channelRef`): what `checkFields` names the other channels a token goes to by. */
  const ref = (household: Household, house: string, index: number) => config.channelRef(household, house, index);
  // The kinds and platforms as known at each request (a plugin's come and go with it).
  const channelKinds = () => [...deps.channelKinds.values()].map(({ schema: _, ...view }): ChannelKindView => {
    const plugin = deps.kindOwner?.(view.kind);
    return plugin === undefined ? view : { ...view, plugin };
  });
  // What a form needs of a platform (its checks are the server's: an id's, and which bot a token names).
  const platforms = () => [...deps.platforms.values()].map(({ valid: _, botOf: _bot, ...view }) => view);

  /**
   * A channel's own fields as a request gives them, checked against its kind: only the kind's fields; when it is
   * added, every one of them, and its chat.
   */
  const ownFields = (kind: string, own: Record<string, string>, added?: { chat: string }): void => {
    const spec = deps.channelKinds.get(kind);
    // Shown as any kind is (`shownKind`): one a stored channel has may be anything.
    if (!spec) throw new HouseholdError(`unknown channel kind '${shownKind(kind)}' (known: ${[...deps.channelKinds.values()].filter((each) => !each.builtin).map((each) => each.kind).join(", ")})`);
    if (spec.builtin) throw new HouseholdError(builtinRefusal(spec.label));
    for (const key of Object.keys(own)) {
      if (!spec.fields.some((field) => field.key === key)) throw new HouseholdError(`a ${spec.label} channel has no field '${key}' (its fields: ${spec.fields.map((field) => field.key).join(", ")})`);
    }
    if (!added) return;
    for (const field of [spec.chat, ...spec.fields]) if (!(field === spec.chat ? added.chat : own[field.key])?.trim()) throw new HouseholdError(`${field.label} is required`);
  };

  /**
   * The config and every workspace's revision, read together under the config's lock (revisions move only in its locked
   * edits): a view made of them pairs a workspace with its own revision, however long its runtime status takes after.
   */
  const snapshot = (): Promise<{ household: Household; revisions: ReadonlyMap<string, string> }> => config.withCurrent((household) => {
    const revisions = new Map<string, string>();
    if (deps.sources) for (const house of household.houses) { try { revisions.set(house.name, deps.sources.revision(house.name)); } catch { /* none: its deletion can't be confirmed */ } }
    return { household, revisions };
  });
  /**
   * `idOf`: each channel's id, by its place (`ConfigStore.channelRef`, of the config `house` was read from). `revisions`:
   * read with that config (`snapshot`); none: the view has no revision (its deletion can't be confirmed from it).
   */
  const houseView = (house: House, states: PetStatus[], keys: Household["keys"], idOf: (index: number) => string, ownerRefOf: (index: number) => string, partRevision: (part: ConfigPart) => string, revisions?: ReadonlyMap<string, string>): HouseView => {
    const own = house.network.allow;
    const implied = agentHosts(deps.agents, house, keys).filter((host) => !own.some((entry) => sameEndpoint(entry, host)));
    const revision = revisions?.get(house.name);
    return {
      name: house.name,
      ...(revision === undefined ? {} : { revision }),
      features: featureRegistry.switches(house),
      preview: previewSettings(house),
      resources: { ...workspaceBudget(house, deps.resourceAllocations?.(house.name)), revision: partRevision(configParts.resources(house.name)) },
      sideworkerProfiles: house.sideworkerProfiles ?? [],
      parts: { features: partRevision(configParts.features(house.name)), sideworkerProfiles: partRevision(configParts.sideworkerProfiles(house.name)) },
      allow: [
        ...own.map((host) => ({ host: formatAllowEntry(host), byAgent: false, ...(host.reach ? { granted: true } : {}) })),
        ...implied.map((host) => ({ host: formatAllowEntry(host), byAgent: true })),
      ],
      ...(deps.networkRequests ? { temporary: deps.networkRequests.active(house.name) } : {}),
      ...((paused) => (paused === undefined ? {} : { paused }))(deps.heldWorkspace?.(house.name)),
      // One on a platform this build does not have is shown as kept and of no use (by its name only when that is a plain
      // name): it can be removed, never edited.
      owners: house.people.owners.map((owner, index) => deps.platforms.has(owner.platform)
        ? { platform: owner.platform, id: owner.id, note: owner.note ?? null, problem: ownerProblem(deps.platforms, owner) ?? null, ref: ownerRefOf(index) }
        : ((plugin) => ({ platform: shownName(owner.platform, "platform"), id: owner.id, note: owner.note ?? null, problem: plugin ? offPluginOwner(plugin) : UNKNOWN_PLATFORM_OWNER, unknownPlatform: true as const, ref: ownerRefOf(index) }))(deps.platformPlugin?.(owner.platform))),
      // One this build cannot read (its kind unknown, its fields refused) shows none of what its fields hold, its chat and
      // token included: only its kind, its own name, note and bots, and why. One whose kind refuses some of its fields
      // shows, for its form, those its kind took that are no secret (its chat among them), and what is wrong with each of
      // the rest, by field, never its value. Every one is named by its id (`channelRef`).
      channels: house.channels.map((channel, index) => { const read = !channel.unavailable; const refused = channel.unavailable?.cause === "fields" ? channel.unavailable : undefined; return {
          id: idOf(index),
          kind: shownKind(channel.kind),
          platform: deps.channelKinds.get(channel.kind)?.platform ?? "",
          label: deps.channelKinds.get(channel.kind)?.label ?? shownKind(channel.kind),
          name: channelName(deps.channelKinds, channel),
          ownName: channel.name ?? null,
          note: channel.note ?? null,
          // A secret field (a bot's or an endpoint's token) never goes back: what it is shows in `shown` and `secrets`.
          fields: refused ? Object.fromEntries((deps.channelKinds.get(channel.kind)?.fields ?? []).map(({ key, secret }) => [key, secret ? "" : refused.readable?.[key] ?? ""])) : !read ? {} : Object.fromEntries((deps.channelKinds.get(channel.kind)?.fields ?? []).map(({ key, secret }) => [key, secret ? "" : String(channelField(channel, key) ?? "")])),
          secrets: !read ? {} : Object.fromEntries((deps.channelKinds.get(channel.kind)?.fields ?? []).flatMap(({ key, secret, issued }) => {
            const value = channelField(channel, key);
            if (!secret || typeof value !== "string" || !value) return [];
            // A typed token (an endpoint's, not one Household generated) may be guessable from any of it: that it is
            // set, and when, only; not even its length.
            const scope = channelScope(house.name, channel.chat, key);
            const described = issued || deps.generatedTokens?.generated(scope, value) ? describeCredential(value, "token") : { last4: null, length: null, fingerprint: null };
            return [[key, { ...described, ...(deps.credentialTimes?.of(scope) ?? { createdAt: null, updatedAt: null }) }]];
          })),
          shown: read ? fieldsShown(deps.checks, channel, deps.channelKinds) : {},
          chat: read ? channel.chat : refused?.readable?.chat ?? "",
          pets: channel.pets.filter(name => { const pet = house.pets.find(pet => pet.name === name); return !pet || profileOf(pet).listedInChannel; }),
          default: defaultPet(channel) ?? null,
          forwardGeneral: channel.forwardGeneral === true,
          problem: channel.unavailable ? unavailableWords(channel, deps.kindPlugin) : deps.channelProblem(house.name, channelKey(channel)) ?? null,
          ...(channel.unavailable ? { unavailable: channel.unavailable.cause } : {}),
          ...((plugin) => (channel.unavailable?.cause === "kind" && plugin ? { needs: { id: plugin.id, label: plugin.label, ...(plugin.failed ? { failed: true as const } : {}) } } : {}))(deps.kindPlugin?.(channel.kind)),
          ...(refused ? { issues: refused.issues.map((issue) => ({ field: issueField(issue) ?? null, message: fieldIssueMessage(issue) })) } : {}),
        }; }),
      pets: house.pets.map((pet) => {
        // A pet whose agent, model or key is wrong (typed in by hand) is shown, marked: the page can fix it.
        const found = agentOf(deps.agents, pet, keys, house.name);
        const agent = pet.agent ?? DEFAULT_AGENT;
        return {
          name: pet.name,
          ...(pet.sideworker ? { sideworker: pet.sideworker } : {}),
          enabled: pet.enabled !== false,
          title: petTitle(pet),
          display: petDisplay(pet),
          ownTitle: pet.title ?? null,
          emoji: pet.emoji ?? DEFAULT_PET_EMOJI,
          ownEmoji: pet.emoji ?? null,
          aliases: pet.aliases ?? [],
          agent,
          model: "problem" in found ? (pet.model ?? deps.agents.get(agent)?.defaultModel ?? "") : found.model,
          ...petResources(pet),
          reasoningEffort: pet.reasoningEffort ?? null,
          settings: pet.settings ?? {},
          lifecycle: pet.lifecycle ?? null,
          mode: "problem" in found ? (pet.mode ?? deps.agents.get(agent)?.modes?.default ?? null) : (found.mode ?? null),
          key: pet.key ?? null,
          problem: "problem" in found ? found.problem : null,
          state: states.find((status) => status.house === house.name && status.pet === pet.name)?.state ?? "missing",
          ...(pet.home !== undefined ? { home: pet.home } : {}),
          homePlace: deps.homePlace?.(house.name, pet.name) ?? null,
          availability: deps.availability?.(house.name, pet.name) ?? null,
        };
      }),
    };
  };
  /**
   * Workspace `name` of `household` as the API shows it, with its revision when the config read with it (`snapshot`) still
   * has it exactly so (a write's answer, a read's), so a view never pairs one workspace with another's revision.
   */
  const viewOf = async (household: Household, name: string, revisions?: ReadonlyMap<string, string>) => {
    const effective = deps.sideworkers?.expanded(household) ?? household;
    const house = findHouse(effective, name);
    if (!house) return undefined;
    let paired = revisions;
    if (!paired && deps.sources) {
      const now = await snapshot().catch(() => undefined);
      paired = now && JSON.stringify(findHouse(now.household, name)) === JSON.stringify(findHouse(household, name)) ? now.revisions : undefined;
    }
    return houseView(house, await deps.petStates(), household.keys, (index) => config.channelRef(household, name, index), (index) => config.ownerRef(household, name, index), (part) => config.partRevision(part, household), paired);
  };

  /**
   * A write's reload, waited for a few seconds: reloads run one at a time, and one that starts a bot waits until it
   * is up (minutes, for a first image), so a page would hang on it. Past the wait, "applying": the reload goes on,
   * and a failure of it is the daemon log's (it logs it). A failure within the wait is NotApplied. `deadline`: a wait
   * already under way that this one shares (what is left of it), instead of a fresh one.
   */
  const applied = async (apply: () => Promise<unknown> = deps.apply, deadline?: Promise<unknown>): Promise<{ applying?: true }> => {
    const run = apply().then(() => ({}), () => { throw new NotApplied(); });
    run.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = (deadline ?? new Promise<void>((resolve) => { timer = setTimeout(resolve, deps.applyWaitMs ?? 5000); })).then((): { applying: true } => ({ applying: true }));
    try {
      return await Promise.race([run, waited]);
    } finally {
      clearTimeout(timer);
    }
  };

  /** The keys as the API shows them: no values (write-only), their times as noted (a projection never notes: `reconcileCredentials`). */
  const keysOf = (household: Household) => {
    return keyViews(deps.agents, household, deps.allowances, deps.signins, deps.credentialTimes && ((scope) => deps.credentialTimes!.of(scope)), undefined, deps.signinStores?.() ?? []);
  };
  /** A workspace's secrets as the API shows them, likewise. */
  const secretsOf = (household: Household, houseName: string) => {
    return secretViews(household.houses.find(house => house.name === houseName)!, deps.credentialTimes && ((scope) => deps.credentialTimes!.of(scope)), deps.sources && ((value) => deps.sources!.secretSource(houseName, value)), deps.scoutAccess && ((secret) => { try { return deps.scoutAccess!.allowed(houseName, secret); } catch { return undefined; } }));
  };

  /** After a write to the keys: the reload, and the keys as written. */
  const keysWritten = async (household: Household, what: string, status = 200): Promise<Response> => {
    events.info(`web: key ${what}`);
    const state = await applied();
    const deleting = deps.signinDeletions?.() ?? [];
    return json({ keys: keysOf(household), ...state, ...(deleting.length ? { signinDeletions: deleting } : {}) } satisfies KeysView, status);
  };

  /**
   * A secret's variable one a harness sets itself, or under a prefix one keeps, in the words bots get (naming the
   * harness): the config store asks it under its lock, only for a variable an edit brings.
   */
  const variableProblem = (env: string) => harnessVariableWords(deps.agents, env);

  /** After a write to the secrets: the reload, and the secrets as written (never their values in the log). */
  const secretsWritten = async (household: Household, houseName: string, what: string, status = 200, extra: Record<string, unknown> = {}): Promise<Response> => {
    events.info(`web: secret ${what}`);
    await applied(deps.applySecrets ?? deps.apply);
    // Saved into a workspace that stays paused: said, with why, as any write's answer (`WriteView.paused`).
    return json({ secrets: secretsOf(household, houseName), ...pausedAfter(household, houseName), ...extra }, status);
  };

  /** After a write: the reload, and the answer with the house as written (none for a delete). */
  const written = async (household: Household, name: string, what: string, status = 200, extra: Record<string, unknown> = {}): Promise<Response> => {
    // Written: its apply asked first, whatever the log does (a full disk refusing a line never leaves it unapplied).
    const applying = applied();
    try { events.info(`web: workspace ${name} ${what}`); } catch { /* the log refused the line: the write and its apply stand */ }
    const state = await applying;
    return json({ ...({ house: await viewOf(household, name), ...state, ...pausedAfter(household, name) } satisfies WriteView), ...extra }, status);
  };
  /** What a write's answer says of its workspace when the config as written leaves it paused: why (`WriteView.paused`). */
  const pausedAfter = (household: Household, name: string): Pick<WriteView, "paused"> => {
    const house = findHouse(household, name);
    const reason = house && deps.pausedBy?.(house, household);
    return reason === undefined ? {} : { paused: reason };
  };
  /**
   * After a removal: as `written`, and the bots whose VMs it could not delete yet (`deleting`), once the reload is
   * done: each reload tries again, and Household's log says why.
   */
  const removed = async (removal: () => Promise<Removal & { accounts?: AccountsOutcome }>, name: string, what: string, bounded = false): Promise<Response> => {
    // Behind a reload under way (a bot starting holds it for minutes): past the wait, said so rather than hanging. It goes
    // on; a failure of it is the log's, and `house kept` shows how its deletions go. Asked before the removal queues
    // itself (it would count then). `bounded`: waited for that long at most whatever it waits behind (a workspace's turn
    // held by a plugin call, a reload that starts meanwhile), even with nothing queued now.
    const behind = bounded || (deps.removal.busy?.() ?? false);
    const running = removal();
    // One wait for both (the queue, then its reload): what is left of it once the edit is in goes to the reload.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = behind ? new Promise<true>((resolve) => { timer = setTimeout(() => resolve(true), deps.applyWaitMs ?? 5000); }) : undefined;
    try {
      return await removedWithin(running, name, what, deadline);
    } finally { clearTimeout(timer); }
  };
  const removedWithin = async (running: Promise<Removal & { accounts?: AccountsOutcome }>, name: string, what: string, deadline: Promise<true> | undefined): Promise<Response> => {
    if (deadline) {
      running.catch(() => undefined);
      const waited = await Promise.race([running.then(() => false, () => false), deadline]);
      if (waited) {
        void running.then(async () => { events.info(`web: workspace ${name} ${what}`); await deps.apply(); })
          .catch((error: unknown) => events.error(`web: workspace ${name}: ${what} failed after waiting for a reload: ${error instanceof HouseholdError ? error.message : "see the log"}`));
        return json({ queued: true } satisfies WriteView, 202);
      }
    }
    const { household, deleting, intents = [], unconfirmed = [], accounts } = await running;
    events.info(`web: workspace ${name} ${what}`);
    // Its accounts' removal done before the edit: said beside a reload that failed after it, never lost.
    const state = await applied(deps.apply, deadline).catch((error: unknown) => {
      if (error instanceof NotApplied && accounts?.removed.length) throw new NotApplied(`credential source accounts removed: ${accounts.removed.map((one) => `${one.source} ${one.account}`).join(", ")}`);
      throw error;
    });
    const outcomes: DeletionOutcome[] = state.applying ? [] : [
      ...intents.map(({ pet, id }) => deps.removal.outcome(id, pet)),
      ...unconfirmed.map((pet): DeletionOutcome => ({ pet, vm: "needs-owner", disk: "kept" })),
    ];
    const pending = state.applying ? deleting : outcomes.filter((outcome) => outcome.vm === "pending" || outcome.vm === "failed").map((outcome) => outcome.pet);
    let later: { id: string; label: string; removed?: true }[] = [];
    try { later = intents.length ? deps.laterKeepers?.() ?? [] : []; } catch { /* unknown now: the deletion says so itself */ }
    return json({ house: await viewOf(household, name), ...state, ...pausedAfter(household, name), ...(pending.length ? { deleting: pending } : {}), ...(outcomes.length ? { outcomes } : {}), ...(unconfirmed.length ? { unconfirmed } : {}), ...(later.length ? { later: later.map(({ label }) => label), laterPlugins: later } : {}), ...(accounts ? { accounts } : {}) } satisfies WriteView);
  };
  /**
   * Workspace `name` deleted within its sources' turn (G2 v4.1), bound to `revision` (checked in the turn, and again under
   * the config's lock in the edit itself). Refused while any source has accounts there, or one with a record there can't
   * list them, unless the owner chose: `remove` (the consent of the accounts reviewed: exactly those removed first, one
   * by one, then deleted only if none is left) or `keep` (deleted, its accounts kept as orphans). What was removed is
   * said exactly, the deletion's failure after it included.
   */
  const deleteWithAccounts = async (locked: LockedSourceAccounts, sources: NonNullable<WebRoutesDeps["sources"]>, name: string, revision: string, files: FilesChoice, choice: { remove?: string; keep?: true }): Promise<Removal & { accounts?: AccountsOutcome }> => {
    locked.expect(revision);
    // Still that workspace in the config, read under its lock: a workspace gone already has only leftovers to delete, and
    // its accounts (orphans) are never touched here.
    const there = await config.withCurrent((household) => { sources.stillGuard(name, revision)(); return household.houses.some((house) => house.name === name); });
    // Once removal began, every exit says exactly what was removed, what failed, what is left and which secrets broke.
    let removed: AccountsOutcome["removed"] = [];
    const refusal = async (words: string, partial: Partial<AccountsOutcome>): Promise<SourceAccountsRefusal> => {
      const outcome: AccountsOutcome = { ...partial, removed };
      if (removed.length) {
        const read = await config.load().then((household) => household.houses.find((each) => each.name === name), () => null);
        if (read === null) outcome.configUnreadable = true;
        const broken = (read?.secrets ?? []).filter((secret) => removed.some((one) => sources.usersOf([secret], one.source, one.account).length)).map((secret) => secret.name);
        if (broken.length) outcome.broken = broken;
      }
      const said = outcomeLines(outcome).filter((line) => line !== "no account was removed" && !line.startsWith("left: "));
      return new SourceAccountsRefusal(`${said.length ? `${said.join("; ")}; ` : ""}${words}`, outcome);
    };
    if (there && choice.remove !== undefined) {
      try { removed = (await locked.removeAll(choice.remove)).removed; } catch (error) {
        if (!(error instanceof SourceAccountsRefusal)) throw error;
        removed = error.outcome.removed;
        const { failed, left, uncertain } = error.outcome;
        // Its words come from the outcome itself (every part of it forwarded), never said twice.
        throw await refusal(failed || uncertain?.length ? `workspace ${name} was not deleted` : error.message, { ...(failed ? { failed } : {}), ...(uncertain?.length ? { uncertain } : {}), ...(left ? { left } : {}) });
      }
    }
    let left: WorkspaceAccountsView;
    try { left = locked.inventory(); } catch (error) {
      if (!removed.length) throw error;
      throw await refusal(`its accounts can't be read again now: workspace ${name} was not deleted`, {});
    }
    const holding = left.sources.filter((each) => each.accounts.length);
    if (there && !choice.keep && (holding.length || left.unknown.length)) {
      const off = left.unknown.map((each) => `turn plugin ${each.plugin} on (${each.label}: ${each.why})`);
      // Which are left is said once, from the outcome (`left`, `outcomeLines`), by each client; others' removal already
      // done is said before, so the workspace is said kept rather than "nothing deleted".
      throw await refusal(`workspace ${name} still has credential source accounts: ${[...(holding.length ? [`remove them first (house workspace delete ${name} --remove-accounts, or the delete dialog)`] : []), ...off].join("; ")}, or delete it keeping them as orphans (--keep-accounts): ${removed.length ? `workspace ${name} was kept` : "nothing was deleted"}`, { left: { sources: left.sources, unknown: left.unknown } });
    }
    // Kept: each source with accounts recorded, so they are orphans; else the records whose plugin lists none cleared.
    if (choice.keep) locked.keepRecords(left); else locked.clearEmpty(left);
    // Its accounts removed, a reload under way now (theirs among them): waited for as a busy read waits, never longer;
    // past it the workspace is not queued behind it (never an unbounded wait), and what was removed is said.
    if (choice.remove !== undefined && deps.removal.busy?.() && !(await deps.removal.idleWithin?.(READ_WAIT_MS))) throw await refusal(`workspace ${name} was not deleted: Household is applying a change now; try again in a moment`, {});
    try {
      const done = await removeWorkspace({ config, ...deps.removal }, name, files, sources.deleteGuard(name, revision, choice.keep === true));
      return { ...done, ...(choice.remove !== undefined ? { accounts: { removed } } : {}) };
    } catch (error) {
      if (!removed.length) throw error;
      throw await refusal(`then workspace ${name} could not be deleted: ${error instanceof HouseholdError ? error.message : "it could not be saved"}`, {});
    }
  };
  /** A config edit guarded by `guard` (a workspace's creation or deletion): its revision taken back if it was not written. */
  const guardedEdit = async <T,>(guard: WorkspaceGuard | undefined, edit: (options: EditOptions) => Promise<T>): Promise<T> => {
    if (!guard) return edit({});
    let wrote = false;
    try { return await edit({ beforeWrite: () => guard.beforeWrite(), afterWrite: () => { wrote = true; } }); } catch (error) {
      if (!wrote) guard.notWritten();
      throw error;
    }
  };
  /**
   * What becomes of the files of the bots a removal deletes, as the owner chose (`?files=keep|delete`): never assumed,
   * as either way their memory, scheduled tasks and queue go.
   */
  const filesChoice = (request: Request, whose: "bot" | "workspace"): FilesChoice => {
    const files = new URL(request.url).searchParams.get("files");
    if (files === "keep" || files === "delete") return files;
    throw new HouseholdError(whose === "bot"
      ? "say what becomes of the bot's files: files=keep (its home folder archived, with its memory) or files=delete"
      : "say what becomes of its bots' files: files=keep (each one's home folder archived, with its memory) or files=delete");
  };
  /**
   * A bot's home while a deletion of its name is still to be carried out is the deleted bot's, about to be archived or
   * deleted: never written through the admin meanwhile (a bot added again under the name gets a new, empty home once it is).
   */
  const homeHeld = (house: string, pet: string) => {
    if (deps.removal.deletions.has(house, pet)) throw new StaleRemovalError(`the earlier deletion of ${house}/${pet} is still being carried out: its files are not editable until it is done (\`house kept\` shows how it goes)`);
  };
  /** A route under one house's path, e.g. `at("/pets/([^/]+)")`. */
  const at = (path: string) => new RegExp(`^/api/houses/([^/]+)${path}$`);

  /**
   * Member `member`'s chat with the bot of a new channel of `kind` (its own fields `given`, its tokens), for workspace
   * `house` (one there is, or a new one's name): the fields checked first as a channel's (its kind's checks, one bot one
   * workspace), then its kind's plugin's setup finds the chat (`resolveChat`); a kind whose plugin is off is said so.
   */
  const memberChat = async (household: Household, house: string, kind: string, given: Record<string, string>, member: string) => {
    const refused = deps.kindRefusal?.(kind);
    if (refused) throw new HouseholdError(refused);
    const spec = deps.channelKinds.get(kind);
    if (!spec || !deps.resolveChat) throw new HouseholdError(`no messenger finds a member's chat for kind ${shownKind(kind)} now`);
    const { own, also } = await checkFields(deps.channelKinds, deps.checks, kind, given, { household, house, ref, platforms: deps.platforms, inboxBot });
    const found = await deps.resolveChat(kind, own, member);
    // Its owner as an id of the kind's platform (its own words for one), never anything else.
    const problem = ownerProblem(deps.platforms, { platform: spec.platform, id: found.owner });
    if (problem) throw new HouseholdError(problem);
    return { own, also, found, platform: spec.platform };
  };

  const instructionTarget = async (house: string, pet: string) => {
    const configured = findHouse(await loadEffective(), house)?.pets.find(item => item.name === pet);
    if (!configured) throw new NotFoundError("bot not found");
    homeHeld(house, pet);
    const adapter = deps.agents.get(configured.agent ?? DEFAULT_AGENT);
    const path = adapter && petInstructionsPath(adapter);
    if (!adapter || !path || !deps.instructions) throw new InstructionFileError("Instructions are unavailable for this adapter", 503);
    return { store: deps.instructions.at(house, pet), path, overrides: (adapter.instructionOverrides ?? []).map(file => `${PET_WORKSPACE}/${file}`) };
  };
  /** The built-in skills VMs get now: the assembled folder's (with their plugins), else Household's own folder's. */
  const builtIn = (): BuiltinSkill[] => deps.builtinSkills?.() ?? builtinSkills();
  const skills = async (house: string) => {
    if (!findHouse(await config.load(), house)) throw new NotFoundError("workspace not found");
    if (!deps.skills) throw new SkillFileError("Skills unavailable", 503);
    return deps.skills;
  };
  const petSkills = async (house: string, pet: string) => {
    const configured = findHouse(await loadEffective(), house)?.pets.find(item => item.name === pet);
    if (!configured) throw new NotFoundError("bot not found");
    const adapter = deps.agents.get(configured.agent ?? DEFAULT_AGENT);
    if (!adapter?.workspaceSkillsDirectory || !deps.petSkills) throw new SkillFileError("Workspace skills are unavailable for this adapter", 503);
    homeHeld(house, configured.sideworker?.parent ?? pet);
    const home = configured.sideworker?.parentHome ?? adapter.home;
    const cwd = configured.sideworker?.cwd ?? `${home}/work`;
    if (cwd !== home && !cwd.startsWith(`${home}/`)) throw new SkillFileError("The skills editor is available for working directories in the shared bot home", 409);
    const relative = cwd.slice(home.length).replace(/^\//, "");
    // A pet's own are in .agents/skills, which every harness reads (infra/guest-skills.ts links them); a
    // sideworker's directory is a project unless it shares the parent's personal workspace.
    // In that workspace use the canonical directory rather than following the harness symlink on the host.
    const personalWorkspace = cwd === `${home}/work`;
    const directory = roleOf(configured) !== "sideworker" || personalWorkspace ? PERSONAL_SKILLS.slice("work/".length) : adapter.workspaceSkillsDirectory;
    const target = [relative, directory].filter(Boolean).join("/");
    return { files: deps.petSkills.at(house, configured.sideworker?.parent ?? pet, target), path: `${cwd}/${directory}` };
  };
  const fileBody = z.strictObject({ path: z.string(), content: z.string(), revision: z.string().nullable() });
  const onboarding = () => {
    if (!deps.onboarding) throw new HouseholdError("setup is not available here: run house onboard");
    return deps.onboarding;
  };
  const sourceSignins = () => {
    if (!deps.sourceSignins) throw new HouseholdError("this Household makes no sign-ins");
    return deps.sourceSignins;
  };
  /** The source an old sign-in route's word names (`LEGACY_SIGNIN_WORDS`), if it makes sign-ins of that kind here. */
  const legacySource = (word: string, flow: "code" | "device") => {
    const source = LEGACY_SIGNIN_WORDS.get(word);
    if (source === undefined) throw new NotFoundError("not found");
    if (sourceSignins().list().find(({ id }) => id === source)?.flow !== flow) throw new HouseholdError("this Household cannot make that sign-in");
    return source;
  };
  /** A code sign-in saved its key: said in the log (whose, never a token or the code), and the keys after it. */
  const signedIn = async (source: string, account: SigninAccount) => {
    const service = sourceSignins().list().find(({ id }) => id === source)?.service ?? source;
    // Fixed words (A7): what a provider said of the account (an email, an org name) never goes into the log.
    events.info(`${service} sign-in saved`);
    void account;
    return json({ keys: keysOf(await config.load()) } satisfies KeysView, 201);
  };

  /**
   * The setup page's choices, made at once: everything is checked first (names, budget, the bot's token and group
   * or the Slack app, the key), then written as one edit of the config (a pasted key, the workspace, its budget,
   * channel, bot and helpers) and reloaded once. A piece refused leaves nothing written.
   */
  const setUp = async (body: z.infer<typeof setupBody>): Promise<[WriteView, number]> => {
    const household = await config.load();
    const house = body.workspace.name.trim();
    assertName("house", house);
    if (findHouse(household, house)) throw new HouseholdError(`workspace '${house}' exists already`);
    const budget = { cpus: body.workspace.cpus, memoryMiB: body.workspace.memoryMiB };
    const beyond = beyondHost(budget, host);
    if (beyond.length) throw new HouseholdError(beyond.join("; "));
    const pet = DEFAULT_BOT.name;
    const newKey = typeof body.key === "string" || "saw" in body.key ? undefined : body.key;
    const keyName = typeof body.key === "string" ? body.key : body.key.name.trim();
    const saved = household.keys.find((key) => key.name === keyName);
    const provider = newKey?.provider ?? saved?.provider;
    if (!newKey && !provider) throw new NotFoundError(`no key '${keyName}'`);
    // The key as the owner chose it: one whose provider or kind changed since (replaced under its name) is refused, here
    // and again within the edit (as the config is then).
    const saw = typeof body.key !== "string" && "saw" in body.key ? body.key.saw : undefined;
    const keyChanged = (keys: Household["keys"]): string | undefined => {
      const now = keys.find((key) => key.name === keyName);
      if (!saw || !now || (now.provider === saw.provider && (keyKind(deps.agents, now) ?? null) === saw.kind)) return undefined;
      return `key '${keyName}' changed since it was chosen (it is ${shownName(now.provider, "provider")}${keyKind(deps.agents, now) ? ` ${keyKind(deps.agents, now)}` : ""} now): choose the key again`;
    };
    const changedKey = keyChanged(household.keys);
    if (changedKey) throw new HouseholdError(changedKey);
    if (newKey && household.keys.some((key) => key.name === keyName)) throw new HouseholdError(`key '${keyName}' exists already`);
    const setup = setupNow();
    const offered = setup.providers.find((each) => each.id === provider);
    const agent = offered?.harness;
    if (!agent) throw new HouseholdError(`Setup adds keys for ${setup.providers.map((each) => each.label).join(" or ") || "no provider"} only, not ${shownName(provider ?? "", "provider")}`);
    // Its harness runs bots now (checked again here, at creation: a plugin may have gone off since the page was read).
    if (!offered.runnable || !deps.agents.has(agent)) throw new HouseholdError(offHarnessWords(offered));
    // Its bot's model and effort, checked against what the harness declares (only what is not a default is written).
    const chosen = botChoice(deps.agents.get(agent)!, body.bot ?? {});
    if ("refused" in chosen) throw new HouseholdError(chosen.refused);
    // The channel, checked with its service before anything is written.
    let channel: { fields: { kind: string; chat: string } & Record<string, string>; also: AlsoChannel[]; owner: { platform: string; id: string }; listen?: string } | undefined;
    if (body.channel && "telegram" in body.channel) {
      const { listen, owner, chat } = body.channel.telegram;
      const { token, kind, group: found } = onboarding().bot(listen);
      // Its kind's plugin (off meanwhile: said so), and the owner as an id of its platform (its own words for one).
      const refused = deps.kindRefusal?.(kind);
      if (refused) throw new HouseholdError(refused);
      const spec = deps.channelKinds.get(kind);
      const platform = spec && deps.platforms.get(spec.platform);
      if (!spec || !platform) throw new HouseholdError(`no messenger sets up channels of kind ${shownKind(kind)} now`);
      const problem = ownerProblem(deps.platforms, { platform: platform.platform, id: owner.trim() });
      if (problem) throw new HouseholdError(problem);
      const group = spec.audience === "group";
      // A group's id is the one found for the bot, checked; typed only for a bot Household runs already (not watched). One
      // sent that is not the group found (the asker missed what was found, and checked another) is refused: the bot goes
      // only to the group its owner confirmed.
      if (group && found && chat?.trim() && chat.trim() !== found.id) throw new HouseholdError(`Household found the bot in the group ${found.title}, not in the one chosen (${chat.trim()}): choose that group, or remove the bot from it and start again`);
      const groupId = found?.id ?? chat?.trim() ?? "";
      if (group && found?.problems.length) throw new HouseholdError(`the group ${found.title} is not ready: ${found.problems.join("; ")}`);
      if (group && !groupId) throw new HouseholdError("the bot's group was not found yet: add the bot to it, or write anything there");
      const { own, also } = await checkFields(deps.channelKinds, deps.checks, kind, { token }, { household, house, ref, platforms: deps.platforms, inboxBot });
      channel = { fields: { kind, ...own, chat: group ? groupId : owner.trim() }, also, owner: { platform: platform.platform, id: owner.trim() }, listen };
    } else if (body.channel && "slack" in body.channel) {
      const { token, appToken, member } = body.channel.slack;
      // plugin-ids: the setup page's Slack step (ratcheted debt until step 5's messenger onboarding, p4-design.md §4.1)
      const kind = "slack-private";
      const { own, also, found, platform } = await memberChat(household, house, kind, { token, appToken }, member);
      channel = { fields: { kind, ...own, chat: found.chat }, also, owner: { platform, id: found.owner } };
    }
    // Its harness asked again as the bot is written (under the config's lock, `addPet`'s precondition), the messenger's
    // checks done (a plugin may have gone off meanwhile).
    const runsNow = () => deps.agents.has(agent) && setupNow().providers.some((each) => each.id === provider && each.harness === agent && each.runnable);
    // All of it one edit of the config, under its lock taken once (`inOneEdit`): the workspace it makes is the one every
    // later piece goes into (nothing deletes and makes it again between them), and a piece refused leaves nothing written.
    // The workspace's records (its revision, G2) are kept only if the edit is written: guarded as a whole, a refusal or a
    // failure at any piece (or at the write itself) leaves none.
    const after = await guardedEdit(deps.sources?.createGuard(house), (options) => config.inOneEdit(async (tx) => {
      const refused = keyChanged((await tx.load()).keys);
      if (refused) throw new HouseholdError(refused);
      if (newKey) {
        refuseTypedKey(newKey.value);
        await tx.addKey(keyName, { provider: newKey.provider, value: newKey.value.trim(), note: newKey.note ?? null });
      }
      await tx.createHouse(house, options);
      await tx.setWorkspaceResources(house, budget);
      if (channel) await tx.addChannel(house, channel.fields, channel.also, channel.owner);
      await tx.addPet(house, pet, { agent, key: keyName, title: DEFAULT_BOT.title, ...defaultBotSize(budget), lifecycle: DEFAULT_LIFECYCLE, ...chosen }, channel ? [channel.fields.chat] : [], {
        // Under the config's lock, with the config this edit writes: an off committed first counts before the registry hears of it.
        precondition: (locked) => (runsNow() && harnessWantedIn(locked.plugins, agent) ? undefined : offHarnessWords(offered)),
      });
      // The workspace's features as a new one has them: setup turns none on (scouts, sideworkers) and asks about none.
      return tx.load();
    }));
    if (channel?.listen) onboarding().finish(channel.listen);
    events.info(`web: workspace ${house} set up: key ${keyName}, ${channel ? `a ${channel.fields.kind} channel, ` : ""}bot ${pet}`);
    const state = await applied();
    return [{ house: await viewOf(after, house), ...state }, 201];
  };
  const routes: Route[] = [
    // Sign-ins, found by their source's id: the web's Keys page and setup, `house key signin` and `house onboard` all
    // come here, so the daemon is the one process that touches a source's stores (a refresh rotates the refresh token).
    ["GET", /^\/api\/sources$/, async () => json(sourceSignins().list() satisfies SigninSourceView[])],
    ["POST", /^\/api\/sources\/([^/]+)\/signin$/, async ({ params: [source], request }) => {
      const { key, note, attempt } = await bodyOf(request, signinBody);
      return json(await sourceSignins().start(source!, key, note, attempt) satisfies SourceSigninView, 201);
    }],
    ["GET", /^\/api\/sources\/([^/]+)\/signin\/([^/]+)$/, async ({ params: [source, key] }) => json(sourceSignins().state(source!, key!) satisfies SourceSigninStateView)],
    // The code a code sign-in's page showed, for sign-in `signin`: typed into the waiting login; the key is saved once it takes it.
    ["POST", /^\/api\/sources\/([^/]+)\/signin\/([^/]+)\/code$/, async ({ params: [source, signin], request }) => {
      const { code } = await bodyOf(request, codeBody);
      return signedIn(source!, await sourceSignins().finish(source!, signin!, code));
    }],
    // The code for key `key`'s waiting sign-in (`house key signin <source> <key> --code`): a CLI knows the key, not the sign-in.
    ["POST", /^\/api\/sources\/([^/]+)\/keys\/([^/]+)\/code$/, async ({ params: [source, key], request }) => {
      const { code } = await bodyOf(request, codeBody);
      return signedIn(source!, await sourceSignins().finishKey(source!, key!, code));
    }],
    // Key `key`'s sign-in left half-way (`?id=`: only that one, if it still is the key's): nothing stays behind.
    // `tooLate`: it was being saved already, so it could not be cancelled (its outcome still comes).
    ["DELETE", /^\/api\/sources\/([^/]+)\/signin\/([^/]+)$/, async ({ params: [source, key], request }) => {
      const signin = new URL(request.url).searchParams.get("id");
      const { tooLate } = await sourceSignins().cancelKey(source!, key!, signin ?? undefined);
      return json(tooLate ? { tooLate } : {});
    }],
    // TODO(v0.24): remove these aliases; `house key signin` and `house onboard` use `/api/sources/…` since v0.22, the web since v0.23.
    // The routes before sign-ins were found by source id, for one release (`LEGACY_SIGNIN_WORDS`): a device sign-in's
    // under `/api/onboarding/<word>/login`, a code sign-in's under `/api/keys/<word>/signin` and `/api/keys/:key/<word>-signin`.
    ["POST", /^\/api\/onboarding\/([a-z]+)\/login$/, async ({ params: [word], request }) => {
      const { name, note } = await bodyOf(request, deviceLoginBody);
      const started = await sourceSignins().start(legacySource(word!, "device"), name, note);
      if (started.flow !== "device") throw new HouseholdError("that sign-in is not made with a device code");
      return json({ id: started.id, url: started.url, code: started.code } satisfies DeviceLoginView, 201);
    }],
    ["GET", /^\/api\/onboarding\/([a-z]+)\/login\/([^/]+)$/, async ({ params: [word, id] }) => json(sourceSignins().deviceStatus(legacySource(word!, "device"), id!))],
    ["DELETE", /^\/api\/onboarding\/([a-z]+)\/login\/([^/]+)$/, async ({ params: [word, id] }) => {
      await sourceSignins().cancel(legacySource(word!, "device"), id!);
      return json({});
    }],
    ["POST", /^\/api\/keys\/([a-z]+)\/signin$/, async ({ params: [word], request }) => {
      const { name } = await bodyOf(request, nameBody);
      const started = await sourceSignins().start(legacySource(word!, "code"), name);
      return json({ id: started.id, url: started.url } satisfies CodeSigninView, 201);
    }],
    ["POST", /^\/api\/keys\/([a-z]+)\/signin\/([^/]+)$/, async ({ params: [word, id], request }) => {
      const { code } = await bodyOf(request, codeBody);
      const source = legacySource(word!, "code");
      return signedIn(source, await sourceSignins().finish(source, id!, code));
    }],
    ["DELETE", /^\/api\/keys\/([a-z]+)\/signin\/([^/]+)$/, async ({ params: [word, id] }) => {
      await sourceSignins().cancel(legacySource(word!, "code"), id!);
      return json({});
    }],
    ["POST", /^\/api\/keys\/([^/]+)\/([a-z]+)-signin\/code$/, async ({ params: [name, word], request }) => {
      const { code } = await bodyOf(request, codeBody);
      const source = legacySource(word!, "code");
      return signedIn(source, await sourceSignins().finishKey(source, name!, code));
    }],
    ["GET", /^\/api\/keys\/([^/]+)\/([a-z]+)-signin$/, async ({ params: [name, word] }) => json(sourceSignins().codeProgress(legacySource(word!, "code"), name!) satisfies CodeSigninProgressView)],
    ["DELETE", /^\/api\/keys\/([^/]+)\/([a-z]+)-signin$/, async ({ params: [name, word] }) => {
      await sourceSignins().cancelKey(legacySource(word!, "code"), name!);
      return json({});
    }],
    // A Slack app's tokens checked, and its owner's DM with it found, as its plugin's setup finds it: nothing is written yet.
    ["POST", /^\/api\/onboarding\/slack$/, async ({ request }) => {
      const { house, token, appToken, member } = await bodyOf(request, memberDmBody);
      assertName("house", house);
      // plugin-ids: the old path of the Slack plugin's setup, for one release (TODO above)
      return json((await memberChat(await config.load(), house, "slack-private", { token, appToken }, member)).found);
    }],
    ["POST", /^\/api\/onboarding\/setup$/, async ({ request }) => json(...await setUp(await bodyOf(request, setupBody)))],
    // The workspace switches there are now, in the owner's words: the features page and `house features` list these.
    ["GET", /^\/api\/features$/, async () => json(featureRegistry.list() satisfies FeatureView[])],
    ["PUT", at("/features"), async ({ request, params: [house] }) => {
      const { revision, ...settings } = await bodyOf(request, featureRegistry.settingsSchema().extend({ revision: partRevisionSchema.optional() }));
      const household = await config.setHouseFeatures(house!, settings, featureRegistry.names(), { seen: { part: configParts.features(house!), revision } });
      events.info(`web: workspace ${house!} features changed`);
      // How many of the workspace's previews the reload applying this closed, as that reload's own job counted them (a
      // switch or the links' address changed closes them): never worked out here from the config or from samples.
      let closed: number | undefined;
      const state = await applied(async () => {
        const result: unknown = await deps.apply();
        const counts = result !== null && typeof result === "object" ? (result as { previewsClosed?: unknown }).previewsClosed : undefined;
        if (counts instanceof Map) closed = Number(counts.get(house!) ?? 0);
      });
      return json({ house: await viewOf(household, house!), ...state, ...pausedAfter(household, house!), ...(!state.applying && closed !== undefined ? { previews: { closed } } : {}) } satisfies WriteView);
    }],
    ["GET", at("/sideworkers"), async ({ params: [house] }) => {
      if (!findHouse(await config.load(), house!)) throw new NotFoundError("workspace not found");
      return json(deps.sideworkers?.list(house!) ?? []);
    }],
    ["DELETE", at("/sideworkers/([^/]+)"), async ({ params: [house, name] }) => {
      if (!deps.sideworkers?.list(house!).some(worker => worker.name === name)) throw new NotFoundError("sideworker not found");
      await deps.sideworkers.closeForOwner(house!, name!);
      return json({ ok: true });
    }],
    ["PUT", at("/sideworker-profiles"), async ({ request, params: [house] }) => {
      const { profiles, revision } = await bodyOf(request, z.strictObject({ profiles: sideworkerProfilesSchema, revision: partRevisionSchema.optional() }));
      const household = await config.load();
      const current = findHouse(household, house!);
      if (!current) throw new NotFoundError("workspace not found");
      const problems = sideworkerProfileProblems(deps.agents, { ...current, sideworkerProfiles: profiles }, household.keys);
      if (problems.length) throw new HouseholdError(problems.join("; "));
      return written(await config.setSideworkerProfiles(house!, profiles, { seen: { part: configParts.sideworkerProfiles(house!), revision } }), house!, "sideworker profiles changed");
    }],
    ["GET", at("/volumes"), async ({ params: [name] }) => {
      // Each volume with its revision in the config as read (a save gives it back: `configParts.volume`).
      const read = await config.load();
      const house = findHouse(deps.sideworkers?.expanded(read) ?? read, name!);
      if (!house) throw new NotFoundError("workspace not found");
      const homeOf = (pet: (typeof house.pets)[number]) => effectivePetHome(pet, deps.agents.get(pet.agent ?? DEFAULT_AGENT)?.home ?? "/home/agent");
      const view: VolumesView = {
        volumes: await Promise.all((house.volumes ?? []).map(async volume => {
          const state = await mountable(volume.path, deps.protectedDirs?.() ?? []);
          return { ...volume, note: volume.note ?? null, target: volumeTarget(volume.name), present: state === "ok", problem: state === "ok" ? null : state, revision: config.partRevision(configParts.volume(name!, volume.name), read) };
        })),
        homes: house.pets.filter(pet => roleOf(pet) !== "scout").map(pet => ({
          bot: pet.name,
          parent: pet.sideworker?.parent ?? null,
          hostPath: deps.homesDir ? join(deps.homesDir, homeVolume(house.name, pet.name)) : homeVolume(house.name, pet.name),
          guestPath: homeOf(pet),
          sharedWith: house.pets.filter(other => other.sideworker?.parent === pet.name).map(other => ({ bot: other.name, at: other.sideworker!.parentHome ?? deps.agents.get(pet.agent ?? DEFAULT_AGENT)?.home ?? "/home/agent" })),
        })),
      };
      return json(view);
    }],
    // What is at a folder before it is shared: whether it exists, how many files it holds (never their names).
    ["POST", at("/volumes/check"), async ({ request, params: [name] }) => {
      const { path } = await bodyOf(request, z.strictObject({ path: z.string().min(1).max(1024) }));
      if (!findHouse(await config.load(), name!)) throw new NotFoundError("workspace not found");
      return json(await inspectFolder(path, deps.protectedDirs?.() ?? [], deps.msbShareCheck));
    }],
    ["POST", at("/volumes"), async ({ request, params: [house] }) => {
      const { name, ...fields } = await bodyOf(request, volumeFieldsSchema.extend({ name: volumeNameSchema }));
      const folder = await inspectFolder(fields.path, deps.protectedDirs?.() ?? [], deps.msbShareCheck);
      const household = await config.load();
      if (!findHouse(household, house!)) throw new NotFoundError("workspace not found");
      const nested = nestingIn(household.houses, house!, name, folder.path, fields.access);
      if (nested) throw new HouseholdError(nested);
      // Made once the save is accepted (under the config's lock): a refused one leaves no folder behind.
      return written(await config.putVolume(house!, name, { ...fields, path: folder.path }, { create: true, accepted: () => ensureFolder(folder.path) }), house!, `volume ${name} added`, 201);
    }],
    ["PUT", at("/volumes/([^/]+)"), async ({ request, params: [house, name] }) => {
      const { revision, ...fields } = await bodyOf(request, volumeFieldsSchema.extend({ revision: partRevisionSchema.optional() }));
      const current = findHouse(await config.load(), house!)?.volumes?.find((volume: Volume) => volume.name === name);
      if (!current) throw new NotFoundError("volume not found");
      const path = fields.path === current.path ? current.path : (await inspectFolder(fields.path, deps.protectedDirs?.() ?? [], deps.msbShareCheck)).path;
      // Made only for a new folder: an unplugged disk's mount point is not filled with an empty one.
      const nested = nestingIn((await config.load()).houses, house!, name!, path, fields.access);
      if (nested) throw new HouseholdError(nested);
      // A new folder made once the save is accepted (under the config's lock): a refused one (changed since) makes none.
      return written(await config.putVolume(house!, name!, { ...fields, path }, { seen: { part: configParts.volume(house!, name!), revision }, ...(path !== current.path ? { accepted: () => ensureFolder(path) } : {}) }), house!, `volume ${name} changed`);
    }],
    ["DELETE", at("/volumes/([^/]+)"), async ({ params: [house, name] }) => written(await config.removeVolume(house!, name!), house!, `volume ${name} removed (its folder stays)`)],
    ["GET", at("/connectors"), async ({ params: [name] }) => {
      if (!findHouse(await config.load(), name!)) throw new NotFoundError("workspace not found");
      // Each account with the revision of its bots and access as shown here: a save of them gives it back.
      return json((deps.connectorSummaries?.(name!) ?? []).map((summary) => ({ ...summary, accounts: summary.accounts.map((account) => ({ ...account, accessRevision: account.accessRevision ?? accessRevision(summary.kind, name!, account) })) })));
    }],
    ["GET", at("/resources"), async ({ params: [name] }) => {
      const household = await config.load();
      const house = findHouse(household, name!);
      if (!house) throw new NotFoundError("workspace not found");
      return json({ ...workspaceBudget(house, deps.resourceAllocations?.(name!)), revision: config.partRevision(configParts.resources(name!), household) } satisfies WorkspaceBudgetView);
    }],
    ["PUT", at("/resources"), async ({ request, params: [name] }) => {
      const { revision, ...resources } = await bodyOf(request, workspaceResourcesSchema.extend({ revision: partRevisionSchema.optional() }));
      const problems = beyondHost(resources, host);
      if (problems.length) throw new HouseholdError(problems.join("; "));
      return written(await config.setWorkspaceResources(name!, resources, { seen: { part: configParts.resources(name!), revision } }), name!, "resource budget changed");
    }],
    ["GET", /^\/api\/parked$/, async () => json(await parked().list())],
    // With Household running only into empty places: replacing a live file (`--force`) needs it stopped (a source may be
    // in the middle of a refresh).
    ["POST", /^\/api\/parked\/([^/]+)\/([^/]+)\/restore$/, async ({ params: [restore, entry], request }) => {
      const { force } = await bodyOf(request, z.strictObject({ force: z.boolean().optional() }));
      if (force) return json({ error: "replacing what is in the way needs Household stopped: stop it, then run `house parked restore <entry> --force`" }, 409);
      return json({ written: await parked().restore(`${restore}/${entry}`) });
    }],
    ["DELETE", /^\/api\/parked\/([^/]+)\/([^/]+)$/, async ({ params: [restore, entry] }) => { await parked().remove(`${restore}/${entry}`); return json({ removed: `${restore}/${entry}` }); }],
    ["GET", /^\/api\/timezone$/, async () => json({ timezone: householdTimezone((await config.load()).timezone) })],
    ["PUT", /^\/api\/timezone$/, async ({ request }) => {
      const { timezone } = await bodyOf(request,z.strictObject({timezone:z.string().max(100).refine(validTimezone,"Expected an IANA timezone")}));
      await config.setTimezone(timezone);
      await applied();
      events.info(`web: Household timezone changed to ${timezone}`);
      return json({timezone});
    }],
    ["GET", at("/skills"), async ({ params: [house] }) => json((await (await skills(house!)).list(house!)).filter((entry) => !isBuiltinLink(entry, builtIn().map((skill) => skill.name))))],
    ["GET", /^\/api\/builtin-skills$/, async () => json(builtIn())],
    ["GET", at("/skills/file"), async ({ request, params: [house] }) => json(await (await skills(house!)).read(house!, new URL(request.url).searchParams.get("path") ?? ""))],
    ["PUT", at("/skills/file"), async ({ request, params: [house] }) => {
      const store = await skills(house!); const b = await bodyOf(request, fileBody);
      if (isReservedSkillPath(b.path)) throw new SkillFileError(RESERVED_SKILL, 400);
      const written = await store.write(house!, b.path, b.content, b.revision);
      if (b.revision === null && newSkill(b.path)) deps.skillAdded?.(house!, undefined, newSkill(b.path)!);
      return json(written);
    }],
    ["DELETE", at("/skills/file"), async ({ request, params: [house] }) => {
      const store = await skills(house!); const b = await bodyOf(request, z.strictObject({path:z.string(), revision:z.string()}));
      return json(await store.delete(house!, b.path, b.revision));
    }],
    ["GET", at("/pets/([^/]+)/skills"), async ({ params: [house, pet] }) => {
      const { files, path } = await petSkills(house!, pet!);
      return json({ path, entries: await files.list() });
    }],
    ["GET", at("/pets/([^/]+)/skills/file"), async ({ request, params: [house, pet] }) => json(await (await petSkills(house!, pet!)).files.read(new URL(request.url).searchParams.get("path") ?? ""))],
    ["PUT", at("/pets/([^/]+)/skills/file"), async ({ request, params: [house, pet] }) => {
      const { files } = await petSkills(house!, pet!); const b = await bodyOf(request, fileBody);
      if (isReservedSkillPath(b.path)) throw new SkillFileError(RESERVED_SKILL, 400);
      const written = await files.write(b.path, b.content, b.revision);
      if (b.revision === null && newSkill(b.path)) deps.skillAdded?.(house!, pet!, newSkill(b.path)!);
      return json(written);
    }],
    ["DELETE", at("/pets/([^/]+)/skills/file"), async ({ request, params: [house, pet] }) => {
      const { files } = await petSkills(house!, pet!); const b = await bodyOf(request, z.strictObject({path:z.string(), revision:z.string()}));
      return json(await files.delete(b.path, b.revision));
    }],
    ["GET", /^\/api\/me$/, async () => { const setup = setupNow(); return json({ version: deps.version, state: deps.state(), agents: agentViews(setup), channelKinds: channelKinds(), platforms: platforms(), providers: PROVIDERS, setup, reservedEnv: reservedEnvOf(deps.agents), noteMax: NOTE_MAX, host } satisfies MeView); }],
    ["GET", /^\/api\/agents\/([^/]+)\/models$/, async ({ request, params: [agent] }) => {
      const key = new URL(request.url).searchParams.get("key");
      if (!key) throw new HouseholdError("choose a key before loading native models");
      if (!deps.modelCatalog) return failure(503, "native model discovery is unavailable");
      return json(await deps.modelCatalog.list(agent!, key));
    }],
    ["GET", /^\/api\/houses$/, async () => {
      // The config and its revisions first, together; then the bots' states (however long they take).
      const { household: read, revisions } = await snapshot();
      const states = await deps.petStates();
      const household = deps.sideworkers?.expanded(read) ?? read;
      return json(household.houses.map((house) => houseView(house, states, household.keys, (index) => config.channelRef(read, house.name, index), (index) => config.ownerRef(read, house.name, index), (part) => config.partRevision(part, read), revisions)));
    }],
    // The keys, a bare list (`house key signin` reads it too: cli/signin.ts).
    ["GET", /^\/api\/keys$/, async () => json(keysOf(await config.load()) satisfies KeyView[])],
    // A new endpoint token, made here and given once to the form that asked (before it is saved): never again after.
    ["POST", /^\/api\/endpoint-token$/, async () => deps.generatedTokens ? json({ token: deps.generatedTokens.mint() }) : failure(503, "token generation is unavailable")],
    ["POST", /^\/api\/keys$/, async ({ request }) => {
      const { name, ...fields } = await bodyOf(request, newKeyBody);
      refuseTypedKey(fields.value);
      return keysWritten(await config.addKey(name, fields), `${name} added`, 201);
    }],
    ["PATCH", /^\/api\/keys\/([^/]+)$/, async ({ request, params: [name] }) => {
      const fields = await bodyOf(request, keyBody);
      if (fields.value?.trim()) refuseTypedKey(fields.value);
      const effective = await loadEffective();
      const keys = effective.keys.map(key => key.name !== name ? key : { ...key,
        ...(fields.provider === undefined ? {} : { provider: fields.provider as typeof key.provider }),
        ...(fields.value?.trim() ? { value: fields.value.trim() } : {}), // blank: kept (write-only)
        ...(fields.houses === undefined ? {} : { houses: fields.houses ?? undefined }),
      });
      for (const house of effective.houses) for (const pet of house.pets.filter(pet => roleOf(pet) === "sideworker" && pet.key === name)) {
        const found = agentOf(deps.agents, pet, keys, house.name);
        if ("problem" in found) throw new HouseholdError(`sideworker ${house.name}/${pet.name}: ${found.problem}`);
      }
      // A sign-in never becomes a pasted key in place (its sign-in's data would outlive its removal): asked under the lock.
      return keysWritten(await config.updateKey(name!, fields, { precondition: (household) => signinReplaced(household, name!, fields.value, deps.signinStores?.() ?? []) }), `${name} changed`);
    }],
    ["DELETE", /^\/api\/keys\/([^/]+)$/, async ({ params: [name] }) => {
      const active = (await loadEffective()).houses.flatMap(house => house.pets.filter(pet => roleOf(pet) === "sideworker" && pet.key === name).map(pet => `${house.name}/${pet.name}`));
      if (active.length) throw new HouseholdError(`key '${name}' is used by sideworkers: ${active.join(", ")}; close them first`);
      // A sign-in's tokens go with its key: its pending deletion recorded with the removal (under the config's lock), then
      // deleted in a task of its own (any renewal of it ended first). The answer never waits for it.
      const edit = (options: EditOptions) => config.removeKey(name!, options);
      if (!deps.removeSignin) return keysWritten(await edit({}), `${name} removed`);
      const { value, done } = await deps.removeSignin(name!, edit);
      // Normally over within moments: given that long, so the answer says a deletion still going on (`signinDeletions`).
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([done, new Promise<void>((resolve) => { timer = setTimeout(resolve, SIGNIN_DELETION_WAIT_MS); })]).finally(() => clearTimeout(timer));
      return keysWritten(value, `${name} removed`);
    }],
    ["GET", /^\/api\/houses\/([^/]+)\/secrets$/, async ({ params: [houseName] }) => {
      const household = await config.load();
      if (!household.houses.some(house => house.name === houseName)) throw new NotFoundError(`unknown workspace '${houseName}'`);
      return json(secretsOf(household, houseName!));
    }],
    ["POST", /^\/api\/houses\/([^/]+)\/secrets$/, async ({ request, params: [houseName] }) => {
      const { name, from, scouts, ...fields } = await bodyOf(request, newSecretBody);
      if (scouts && from) throw new HouseholdError("a secret from a credential source never reaches a scout: add it without Scouts may use");
      if (scouts && !deps.scoutAccess) throw new HouseholdError("Scouts are unavailable");
      if (!from) {
        // Whether "Scouts may use" can be saved, asked before the secret is: a refusal saves neither.
        if (scouts) deps.scoutAccess!.assertCanAllow(houseName!, name);
        const added = await config.addSecret(houseName!, name, fields, { variableProblem });
        const secret = findHouse(added, houseName!)?.secrets?.find((each) => each.name === name);
        // Saved; "Scouts may use" failing after it is said as what it is (the secret is there, applied as any other).
        let warning: string | undefined;
        if (scouts && secret) {
          try { deps.scoutAccess!.set(houseName!, secret, true); }
          catch (error) { warning = `Secret ${name} was added, but scouts may not use it yet: ${error instanceof HouseholdError ? error.message : "it could not be recorded"}. Turn on Scouts may use for it again.`; }
        }
        return secretsWritten(added, houseName!, `${houseName}/${name} added${fields.hidden ? ", hidden from bots" : ""}${scouts && !warning ? ", scouts may use it" : ""}`, 201, warning ? { warning } : {});
      }
      // From a source's account: one it has in this very workspace, checked now (and at every reload); its hosts the
      // source's unless the owner names some (a value goes only to those both name). In the workspace's turn: an account
      // removed meanwhile is not there to name, and one removed after waits for this secret (then refuses).
      if (!deps.sources) throw new HouseholdError("this Household runs no credential sources");
      const sources = deps.sources;
      if (!(await config.load()).houses.some(house => house.name === houseName)) throw new NotFoundError(`unknown workspace '${houseName}'`);
      // Bound to the workspace as the owner saw it (its revision when the form opened): checked in its turn, and again
      // under the config's lock in the edit that writes the marker.
      const still = { beforeWrite: sources.stillGuard(houseName!, from.revision) };
      // The turn ends with the marker saved (the reload is waited for after it, holding nothing of the workspace's).
      const saved = await sources.exclusive(houseName!, async (locked): Promise<{ added: Household; made?: { account: string; label: string; warning?: string } } | Response> => {
        locked.expect(from.revision);
        if (from.account !== undefined) {
          const { hosts } = locked.check(from.source, from.account);
          locked.expectVersion(from.source, from.account, from.version!);
          return { added: await config.addSecret(houseName!, name, { ...fields, hosts: fields.hosts?.length ? fields.hosts : [...hosts] }, { from: { source: from.source, account: from.account }, variableProblem, edit: still }) };
        }
        // A new account by the source's form, and the secret from it, as one: the secret checked whole first, as it would
        // be saved (its name free, its variable, header and hosts), so a secret that can't be saved never changes an
        // installation in use; only then the account.
        const { hosts, label } = sources.hostsOf(from.source);
        const secret = { ...fields, hosts: fields.hosts?.length ? fields.hosts : [...hosts] };
        await config.addSecret(houseName!, name, secret, { from: { source: from.source, account: "unsaved" }, dryRun: true, variableProblem });
        const made = await locked.connect(from.source, { flow: "form", fields: from.fields });
        try {
          // Only the config's write (M11): a failure to apply it after is the saved secret's, said as any write's.
          return { added: await config.addSecret(houseName!, name, secret, { from: { source: from.source, account: made.account }, variableProblem, edit: still }), made };
        } catch (error) {
          // The account is in: said first, with how to add only the secret (or, its record not written, what to do), and
          // the account as data, so the admin retries from it (no second mint). Its name taken meanwhile: another one.
          const why = error instanceof Error ? error.message : "it could not be saved";
          const taken = /already exists/.test(why);
          const command = [`house secret add ${houseName} ${taken ? "<another name>" : name} --from ${from.source} --account ${made.account}`, `--env ${fields.env ?? "VAR"}`, ...(fields.hosts?.length ? [`--hosts ${fields.hosts.join(",")}`] : []), ...(fields.header ? [`--header ${fields.header}`] : [])].join(" ");
          // Its version read while the turn still holds it: the retry adds the secret from that very account, never from
          // one changed meanwhile.
          let version: string | undefined;
          try { version = locked.versionOf(from.source, made.account); } catch { version = undefined; }
          // Its record not written: a secret from it would get nothing, so what to do about the account is said instead.
          const next = made.warning ? `${made.warning}` : `Add only the secret now, from that account: ${command} (or Secrets → Add from ${label}, choosing it)`;
          return json({ error: `${label} account ${made.account} (${made.label}) was added, but secret ${name} was not saved: ${why}. ${next}`, account: { ...made, ...(version === undefined ? {} : { version }) } }, 409);
        }
      });
      if (saved instanceof Response) return saved;
      // A reload that fails after it keeps the account's warning beside its own (its secrets get nothing meanwhile).
      return secretsWritten(saved.added, houseName!, `${houseName}/${name} added from credential source ${from.source}${saved.made ? `, account ${saved.made.account}` : ""}`, 201, saved.made ? { account: saved.made } : {}).catch((error: unknown) => {
        if (error instanceof NotApplied && saved.made?.warning) throw new NotApplied(saved.made.warning);
        throw error;
      });
    }],
    // The accounts of sources in workspace names that are not in household.yaml (a workspace deleted keeping them, or
    // removed by hand): kept, as no config read deletes anything; each name with its consent, which its pruning (on the
    // owner's word, exactly those accounts) carries back.
    // Records that can't be read are refused (unavailable, never an empty list).
    ["GET", /^\/api\/sources\/orphans$/, async () => json((await deps.sources?.orphans((await config.load()).houses.map(house => house.name)) ?? []) satisfies WorkspaceAccountsView[])],
    ["DELETE", /^\/api\/sources\/orphans\/([^/]+)$/, async ({ request, params: [houseName] }) => {
      if (!deps.sources) throw new HouseholdError("this Household runs no credential sources");
      const consent = new URL(request.url).searchParams.get("consent");
      if (!consent) throw new HouseholdError("say which accounts: ?consent= as the list of orphaned accounts gives it");
      const outcome = await deps.sources.prune(houseName!, consent, () => config.withCurrent((household, read) => ({ houses: household.houses.map(house => house.name), conclusive: read.conclusive })));
      events.info(`web: the source accounts of workspace ${houseName} (not in the config) pruned: ${outcome.removed.length} removed`);
      return json(outcome satisfies AccountsOutcome);
    }],
    // A workspace's accounts across every source, read now: what deleting it concerns, with the revision and consent a
    // deletion that removes them carries back.
    ["GET", /^\/api\/houses\/([^/]+)\/source-accounts$/, async ({ params: [houseName] }) => {
      if (!(await config.load()).houses.some(house => house.name === houseName)) throw new NotFoundError(`unknown workspace '${houseName}'`);
      if (!deps.sources) throw new HouseholdError("this Household runs no credential sources");
      return json((await deps.sources.inventory(houseName!)) satisfies WorkspaceAccountsView);
    }],
    ["GET", /^\/api\/houses\/([^/]+)\/sources$/, async ({ params: [houseName] }) => {
      const house = (await config.load()).houses.find(each => each.name === houseName);
      if (!house) throw new NotFoundError(`unknown workspace '${houseName}'`);
      // Its secrets read again within the accounts' turn: as of the accounts listed (a secret just saved with one included).
      return json((await deps.sources?.summaries(houseName!, async () => {
        const now = (await config.load()).houses.find(each => each.name === houseName);
        if (!now) throw new NotFoundError(`unknown workspace '${houseName}'`);
        return now.secrets ?? [];
      })) ?? []);
    }],
    ["POST", /^\/api\/houses\/([^/]+)\/sources\/([a-z0-9-]{1,40})\/accounts$/, async ({ request, params: [houseName, source] }) => {
      if (!deps.sources) throw new HouseholdError("this Household runs no credential sources");
      if (!(await config.load()).houses.some(house => house.name === houseName)) throw new NotFoundError(`unknown workspace '${houseName}'`);
      const { revision, ...body } = await bodyOf(request, sourceAccountBody);
      const made = await deps.sources.connect(source!, houseName!, body, revision);
      // Never the form's fields in the log: which source, which workspace, which account.
      events.info(`web: ${source} account ${made.account} added to workspace ${houseName}`);
      return json(made, 201);
    }],
    ["DELETE", /^\/api\/houses\/([^/]+)\/sources\/([a-z0-9-]{1,40})\/accounts\/([^/]+)$/, async ({ request, params: [houseName, source, account] }) => {
      if (!deps.sources) throw new HouseholdError("this Household runs no credential sources");
      const sources = deps.sources;
      // Destructive: only with what the owner chose, as they saw it: the workspace's revision and the account's version
      // (`SourceSummary.revision`, `SourceAccountView.version`), both checked in the turn before anything is removed.
      const query = new URL(request.url).searchParams;
      const revision = query.get("revision"), version = query.get("version");
      if (!revision || !version) throw new HouseholdError("say which account, as you saw it: ?revision= and ?version= as the workspace's list of credential source accounts gives them");
      // In the workspace's turn: the secrets that name it read within it, so a secret saved meanwhile is counted.
      await sources.exclusive(houseName!, async (locked) => {
        locked.expect(revision);
        const house = (await config.load()).houses.find(each => each.name === houseName);
        if (!house) throw new NotFoundError(`unknown workspace '${houseName}'`);
        await locked.remove(source!, account!, sources.usersOf(house.secrets ?? [], source!, account!), version);
      });
      events.info(`web: ${source} account ${account} removed from workspace ${houseName}`);
      return json({ removed: true });
    }],
    ["PATCH", /^\/api\/houses\/([^/]+)\/secrets\/([^/]+)$/, async ({ request, params: [houseName, name] }) => {
      // Write-only: a value kept (none given) goes only where it went; the config's update refuses a host added without it.
      // `confirm`: its owner read that an old scout is tied to it (`OldScoutsConfirm`), and changes its variable anyway.
      const { confirm, ...fields } = await bodyOf(request, secretChangeBody);
      // "Scouts may use" is bound to the secret as it was allowed: a change of its hosts, header or variable turns it off,
      // said in the answer (`scoutsOff`) so the admin and `house` say so.
      const allowedNow = (household: Household) => {
        const secret = findHouse(household, houseName!)?.secrets?.find((each) => each.name === name);
        try { return !!secret && !!deps.scoutAccess?.allowed(houseName!, secret); } catch { return false; }
      };
      const before = allowedNow(await config.load());
      const saved = await config.updateSecret(houseName!, name!, fields, { variableProblem, confirmed: confirm === "old-scouts" });
      const scoutsOff = before && !allowedNow(saved);
      // Saved but not applied: the change stands, and so does what it turned off: said in that answer too.
      return secretsWritten(saved, houseName!, `${houseName}/${name} changed`, 200, scoutsOff ? { scoutsOff: true } : {}).catch((error: unknown) => {
        if (error instanceof NotApplied && scoutsOff) throw new NotApplied(`${error.message ? `${error.message}; ` : ""}${SCOUTS_OFF_WORDS}`);
        throw error;
      });
    }],
    // `?confirm=old-scouts`: its owner read that an old scout used it (`OldScoutsConfirm`), and deletes it anyway.
    ["DELETE", /^\/api\/houses\/([^/]+)\/secrets\/([^/]+)$/, async ({ request, params: [houseName, name] }) => secretsWritten(await config.removeSecret(houseName!, name!, undefined, { confirmed: new URL(request.url).searchParams.get("confirm") === "old-scouts" }), houseName!, `${houseName}/${name} removed`)],
    // The two switches, each on its own (amendment 5): "Hide from bots" (the config's legacy field, read alike by older
    // releases) and "Scouts may use" (the owner's record in the database, bound to the secret as it is now).
    ["PUT", /^\/api\/houses\/([^/]+)\/secrets\/([^/]+)\/bots$/, async ({ request, params: [houseName, name] }) => {
      // `confirm`: its owner read that an old scout used it (`OldScoutsConfirm`), and shows it anyway.
      const { visible, confirm } = await bodyOf(request, z.strictObject({ visible: z.boolean(), confirm: z.literal("old-scouts").optional() }));
      return secretsWritten(await config.setSecretHidden(houseName!, name!, !visible, { confirmed: confirm === "old-scouts" }), houseName!, `${houseName}/${name} ${visible ? "shown to" : "hidden from"} bots`);
    }],
    ["PUT", /^\/api\/houses\/([^/]+)\/secrets\/([^/]+)\/scouts$/, async ({ request, params: [houseName, name] }) => {
      const { on } = await bodyOf(request, z.strictObject({ on: z.boolean() }));
      if (!deps.scoutAccess) throw new HouseholdError("Scouts are unavailable");
      const household = await config.load();
      const house = findHouse(household, houseName!);
      if (!house) throw new NotFoundError("workspace not found");
      const secret = house.secrets?.find((each) => each.name === name);
      if (!secret) throw new NotFoundError(`unknown secret '${name}'`);
      if (on && isSourceManaged(secret.value)) throw new HouseholdError(`secret '${name}' comes from a credential source: scouts never use one`);
      deps.scoutAccess.set(houseName!, secret, on);
      return secretsWritten(household, houseName!, `${houseName}/${name}: scouts may ${on ? "" : "no longer "}use it`);
    }],
    ["POST", /^\/api\/houses$/, async ({ request }) => {
      const { name } = await bodyOf(request, nameBody);
      // Refused while a workspace of that name deleted keeping its accounts has them (orphans), under the config's lock.
      return written(await guardedEdit(deps.sources?.createGuard(name), (options) => config.createHouse(name, options)), name, "created", 201);
    }],
    ["GET", /^\/api\/houses\/([^/]+)$/, async ({ params: [name] }) => {
      const { household, revisions } = await snapshot();
      const view = await viewOf(household, name!, revisions);
      return view ? json(view) : failure(404, `unknown workspace '${name}'`);
    }],
    ["DELETE", /^\/api\/houses\/([^/]+)$/, async ({ request, params: [name] }) => {
      const sources = deps.sources;
      const query = new URL(request.url).searchParams;
      // Bound to the workspace as the owner saw it (`?revision=`), else as it is as this request comes: taken before
      // anything waits, so a second DELETE queued behind the first never deletes a workspace made again under its name.
      const revision = sources ? query.get("revision") ?? sources.revision(name!) : undefined;
      const files = filesChoice(request, "workspace");
      const accounts = query.get("accounts");
      if (accounts !== null && accounts !== "remove" && accounts !== "keep") throw new HouseholdError("accounts=remove (its credential source accounts removed first) or accounts=keep (kept as orphans)");
      const consent = query.get("consent");
      if (accounts === "remove" && !consent) throw new HouseholdError("say which accounts: ?consent= as the list of the workspace's credential source accounts gives it");
      // Removing its accounts behind a reload under way: refused before anything is done, rather than started and left to
      // finish behind it unseen (a deletion that removes none queues behind it as any removal does: 202). Its turn waited
      // for a moment at most, and so is the reload under way (one an account's change just queued, say).
      if (accounts === "remove" && deps.removal.busy?.() && !(await deps.removal.idleWithin?.(READ_WAIT_MS))) throw new HouseholdError(`Household is applying a change now (a bot starting, say): nothing was deleted; try again in a moment, or pause its bots (or delete them first)`);
      const choice = accounts === "remove" ? { remove: consent! } : accounts === "keep" ? { keep: true as const } : {};
      const removal = () => (sources && revision !== undefined
        ? (accounts === "remove" ? sources.exclusiveWithin(name!, (locked) => deleteWithAccounts(locked, sources, name!, revision, files, choice)) : sources.exclusive(name!, (locked) => deleteWithAccounts(locked, sources, name!, revision, files, choice)))
        : removeWorkspace({ config, ...deps.removal }, name!, files));
      // One that removes no account answers within a moment whatever it waits for (202 once queued); one that removes
      // accounts answers its outcome, its waits bounded on their own.
      return removed(removal, name!, `deleted (its bots' files ${files === "keep" ? "archived" : "deleted"})`, accounts !== "remove");
    }],
    // The VMs of this Household kept, stopped, since their bots left the config by hand, and what is left of those being
    // deleted: each to delete (the route below) or put back.
    ["GET", /^\/api\/kept-vms$/, async () => json(deps.removal.kept())],
    // The sideworkers' and scout runs' records from before this version that could not move, dropped once looked at.
    ["DELETE", /^\/api\/unreadable-agents$/, async () => json({ forgotten: deps.forgetUnreadableAgents?.() ?? 0 })],
    // One kept VM, the one listed (`vm`): never a config edit. `retry` or `forget` act on the deletion recorded for it
    // (whatever the config says now); `delete` (the default) is refused (409) while its name is a bot again or the VM
    // under it is no longer that one.
    ["DELETE", /^\/api\/kept-vms\/([^/]+)\/([^/]+)$/, async ({ request, params: [house, pet] }) => {
      const query = new URL(request.url).searchParams;
      const vm = query.get("vm"), action = query.get("action") ?? "delete";
      if (!vm) throw new HouseholdError("which VM: ?vm=<id> as the list of kept VMs gives it");
      if (action !== "delete" && action !== "retry" && action !== "forget") throw new HouseholdError("action: delete, retry or forget");
      return removed(() => removeKeptVm({ config, ...deps.removal }, house!, pet!, vm, action), house!, `${action} kept VM of ${pet}`);
    }],
    ["POST", /^\/api\/houses\/([^/]+)\/allow$/, async ({ request, params: [name] }) => {
      const { host } = await bodyOf(request, hostBody);
      const { household, entry, changed } = await config.allowHost(name!, host);
      // What became of that entry (`entry`, as the config normalises it): the CLI says it as it is.
      return written(household, name!, changed ? `allows ${entry}` : `already allows ${entry}`, 200, { entry, changed });
    }],
    ["POST", /^\/api\/houses\/([^/]+)\/allow\/bulk$/, async ({ request, params: [name] }) => {
      const { hosts } = await bodyOf(request, hostsBody);
      const { household, added } = await config.allowHosts(name!, hosts);
      return written(household, name!, added.length ? `allows ${added.join(", ")}` : "already allows these hosts");
    }],
    ["DELETE", /^\/api\/houses\/([^/]+)\/allow\/([^/]+)$/, async ({ params: [name, host] }) => {
      const { household, entry, changed } = await config.disallowHost(name!, host!);
      return written(household, name!, changed ? `no longer has the allowlist entry ${entry}` : `has no allowlist entry ${entry}`, 200, { entry, changed });
    }],
    ["DELETE", /^\/api\/houses\/([^/]+)\/temporary\/([^/]+)$/, async ({ request, params: [name, domain] }) => {
      const household = await config.load();
      if (!findHouse(household, name!)) throw new NotFoundError(`unknown workspace '${name}'`);
      if (!deps.networkRequests) return failure(503, "temporary network grants are unavailable");
      const query = new URL(request.url).searchParams;
      const ports = query.getAll("port");
      if (ports.length > 1 || (ports.length === 1 && !/^[0-9]+$/.test(ports[0]!))) throw new HouseholdError("port must be an integer from 1 to 65535");
      const port = requestPort(ports.length === 0 ? undefined : Number(ports[0]));
      // A grant is one pet's: which pet's goes is said, never guessed.
      const pets = query.getAll("pet");
      if (pets.length !== 1 || !PET_NAME_PATTERN.test(pets[0]!)) throw new HouseholdError("bot must name the bot holding the grant");
      await deps.networkRequests.revoke(name!, pets[0]!, requestDomain(domain!), port);
      events.info(`web: workspace ${name} revoked ${pets[0]}'s temporary access to ${domain}:${port}`);
      return json({ house: await viewOf(household, name!) } satisfies WriteView);
    }],
    ["POST", at("/slack/resolve"), async ({ request, params: [name] }) => {
      const { token, appToken, member } = await bodyOf(request, memberDmBody.omit({ house: true }));
      const household = await config.load();
      if (!findHouse(household, name!)) throw new NotFoundError(`unknown workspace '${name}'`);
      // plugin-ids: the old path of the Slack plugin's setup, for one release (TODO above)
      return json((await memberChat(household, name!, "slack-private", { token, appToken }, member)).found);
    }],
    // The chats a bot sees, to pick a new channel's chat from. A typed token is checked as a channel's (another
    // workspace's bot is refused) and never sent back; a channel's own stays in the config.
    ["POST", at("/chat-watches"), async ({ request, params: [name] }) => {
      const body = await bodyOf(request, chatWatchBody);
      const household = await config.load();
      const house = findHouse(household, name!);
      if (!house) throw new NotFoundError(`unknown workspace '${name}'`); // before Telegram is asked
      // Only a channel this build reads: one it cannot has as its token only what the file holds there, never sent anywhere.
      const known = "channel" in body ? house.channels.find((channel) => !channel.unavailable && channel.chat === body.channel.trim()) : undefined;
      if ("channel" in body && !known) throw new NotFoundError(`workspace '${name}' has no channel of chat '${body.channel}'`);
      const kind = known?.kind ?? ("kind" in body ? body.kind : "");
      const spec = deps.channelKinds.get(kind);
      // A new channel's own kind lists them; a channel's bot, when a kind of its messenger does (a DM's bot may join a group).
      const lister = spec && [...deps.channelKinds.values()].find((each) => each.pickChat && deps.chatWatchers?.has(each.kind) && (known ? each.platform === spec.platform : each.kind === kind));
      const watcher = lister && deps.chatWatchers?.get(lister.kind);
      if (!deps.chatWatches || !spec || !watcher) throw new HouseholdError(`${spec?.label ?? `'${shownKind(kind)}'`} has no list of the chats its bot sees: type the chat's id`);
      // A typed token is checked as a new channel's: another workspace's bot, of any kind, and an inbox's are refused.
      const token = known?.token ?? (await checkFields(deps.channelKinds, deps.checks, kind, { token: "token" in body ? body.token : "" }, { household, house: name!, ref, platforms: deps.platforms, inboxBot })).own.token!;
      const check = deps.checks.get(kind)?.get("token");
      const bot = channelBotKey(liveBots, kind, token);
      if (bot === undefined) throw new HouseholdError(`${spec.label} has no list of the chats its bot sees: type the chat's id`);
      const inbox = household.houses.flatMap((each) => (each.inboxes ?? []).filter((one) => inboxBot(one.source as { kind: string } & Record<string, unknown>) === bot).map((one) => `workspace ${each.name}'s inbox ${one.name}`))[0];
      if (inbox) throw new HouseholdError(`${inbox} reads this bot, and a bot has one reader: its groups are not listed here`);
      // The config as written may be ahead of what runs (a reload failed, or is under way): a channel of this workspace
      // on the bot is listed once it runs, never by a watch that would take its messages meanwhile.
      const ours = house.channels.some((channel) => !channel.unavailable && channelBotKey(liveBots, channel.kind, channel.token) === bot);
      const id = await deps.chatWatches.start(name!, { token, bot, platform: spec.platform, watcher }, ours);
      return json({ id, bot: secretWords(() => check?.describe(token), token) ?? spec.label } satisfies ChatWatchStartView, 201);
    }],
    ["GET", at("/chat-watches/([^/]+)"), async ({ params: [name, id] }) => {
      if (!deps.chatWatches) throw new NotFoundError("no such list of chats");
      return json(deps.chatWatches.status(name!, id!));
    }],
    ["DELETE", at("/chat-watches/([^/]+)"), async ({ params: [name, id] }) => {
      await deps.chatWatches?.stop(name!, id!);
      return json({});
    }],
    ["POST", at("/channels"), async ({ request, params: [name] }) => {
      const { kind, chat, slackMember, owner: callerOwns, name: shown, note, pets, default: first, forwardGeneral, ...own } = await bodyOf(request, newChannelBody);
      // A plugin's kind while the plugin is off or failed: said so, before anything else is weighed.
      const refused = deps.kindRefusal?.(kind);
      if (refused) throw new HouseholdError(refused);
      generalForwarding(deps.channelKinds, kind, forwardGeneral);
      ownFields(kind, own, { chat });
      const household = await config.load();
      const house = findHouse(household, name!);
      if (!house) throw new NotFoundError(`unknown workspace '${name}'`); // before Telegram is asked
      const spec = deps.channelKinds.get(kind);
      // A kind that needs a workspace switch (an HTTP endpoint: `httpChannels`) is added only where that is on.
      const needs = spec?.feature === undefined ? undefined : featureRegistry.list().find((feature) => feature.name === spec.feature);
      if (spec?.feature !== undefined && !featureRegistry.switches(house)[spec.feature]) throw new HouseholdError(`${spec.label} channels are off in this workspace: turn on ${needs?.label ?? shownName(spec.feature, "feature")} under Settings → Features.`);
      // A kind whose caller may be an owner (an HTTP endpoint: whoever holds its token): that trust is the owner's
      // choice, said with the channel, never added unasked.
      const endpoint = spec?.callerOwner !== undefined;
      if (endpoint && callerOwns === undefined) throw new HouseholdError("Say whether whoever holds the endpoint's token speaks as an owner (owner: true) or as a guest (owner: false); from the CLI, house endpoint add asks it with --owner or --guest.");
      if (!endpoint && callerOwns !== undefined) throw new HouseholdError("owner is only for an HTTP endpoint: add owners under Owners.");
      const { own: kept, also } = await checkFields(deps.channelKinds, deps.checks, kind, own, { household, house: name!, ref, platforms: deps.platforms, inboxBot });
      // A member's chat with the bot (a Slack DM, found from their member ID), as its kind's plugin finds it again now: the
      // chat the form shows must still be it, and the member becomes an owner on the kind's platform.
      if (slackMember !== undefined && !deps.resolveChat) throw new HouseholdError(`${spec?.label ?? shownKind(kind)} does not find its chat from a member`);
      const destination = slackMember === undefined ? undefined : await deps.resolveChat!(kind, kept, slackMember);
      if (destination && destination.chat !== chat) throw new HouseholdError("Slack destination changed. Go back and find your DM again.");
      const ownerRefused = destination && spec ? ownerProblem(deps.platforms, { platform: spec.platform, id: destination.owner }) : undefined;
      if (ownerRefused) throw new HouseholdError(ownerRefused);
      const channel = { kind, chat, ...kept, ...(shown === undefined ? {} : { name: shown }), ...(note === undefined ? {} : { note: note?.trim() || null }), ...(pets === undefined ? {} : { pets }), ...(first === undefined ? {} : { default: first }), ...forwarding(forwardGeneral) };
      // An endpoint's caller is an owner when the owner said so: whoever holds its token (it goes with the endpoint).
      const owner = destination && spec ? { platform: spec.platform, id: destination.owner } : callerOwns ? callerOwner(deps.channelKinds, { kind, chat }) : undefined;
      // A guest endpoint never inherits an owner entry its path has (one an older Household left behind).
      const after = await config.addChannel(name!, channel, also, owner, callerOwns === false ? callerOwner(deps.channelKinds, { kind, chat }) : undefined).catch((error: unknown) => { throw fieldRefusal(deps.channelKinds.get(kind), name!, error); });
      if (kept.token) deps.onboarding?.release(kept.token); // a setup's wait on this bot would take the daemon's updates
      return written(after, name!, `is in a ${kind} chat${endpoint ? (owner ? `, its callers owner ${owner.platform} ${owner.id}` : ", its callers guests") : ""}`, 201);
    }],
    ["PATCH", at("/channels/([^/]+)"), async ({ request, params: [name, chat] }) => {
      const { chat: _, name: shown, note, pets, default: first, forwardGeneral, ...own } = await bodyOf(request, channelBody);
      const household = await config.load();
      const house = findHouse(household, name!);
      if (!house) throw new NotFoundError(`unknown workspace '${name}'`); // before Telegram is asked
      // By its id, or the chat of the one channel this build reads there; then by its id as read now, taken before any
      // check waits on a service: a write meanwhile (its token replaced while this one is checked) makes it stale, and
      // the edit is refused under the config's lock, never written over that one.
      const { index, channel: known } = config.findChannel(household, name!, chat!);
      const id = config.channelRef(household, name!, index);
      const refused = deps.kindRefusal?.(known.kind);
      if (refused) throw new HouseholdError(refused);
      // A secret field left empty (the form never had it) stays as it is.
      for (const field of deps.channelKinds.get(known.kind)?.fields ?? []) if (field.secret && !own[field.key]?.trim()) delete own[field.key];
      ownFields(known.kind, own);
      generalForwarding(deps.channelKinds, known.kind, forwardGeneral);
      // A new token of its bot goes to the house's other channels on that bot too (`also`): one token per bot.
      const { own: kept, also } = await checkFields(deps.channelKinds, deps.checks, known.kind, own, { household, house: name!, chat: known.unavailable ? undefined : known.chat, ref, platforms: deps.platforms, inboxBot });
      const fields = { ...kept, ...(shown === undefined ? {} : { name: shown }), ...(note === undefined ? {} : { note: note?.trim() || null }), ...(pets === undefined ? {} : { pets }), ...(first === undefined ? {} : { default: first }), ...forwarding(forwardGeneral) };
      // What its kind refuses of them is said by the form's labels, never as the schema's own report.
      const after = await config.updateChannel(name!, id, fields, also).catch((error: unknown) => { throw fieldRefusal(deps.channelKinds.get(known.kind), name!, error); });
      if (kept.token) deps.onboarding?.release(kept.token);
      if (also.length > 0) events.info(`web: workspace ${name}: its bot's new token also went to its channels of chat ${also.map((other) => other.chat).join(", ")}`);
      return written(after, name!, `changed its channel ${channelName(deps.channelKinds, known)}`);
    }],
    ["DELETE", at("/channels/([^/]+)"), async ({ params: [name, chat] }) => {
      // One of a plugin's kind while the plugin is off or failed is kept until it is on again: only then is known who its
      // callers' owner is (an HTTP endpoint's), which goes with it. Said before anything is written.
      const before = await config.load().then((household) => config.findChannel(household, name!, chat!).channel, () => undefined);
      const refused = before && deps.kindRefusal?.(before.kind);
      if (refused) throw new HouseholdError(`${refused}, then remove the channel: what it brings with it (an endpoint's callers' owner) is known only while it is on`);
      // An endpoint's owner was given with it and goes with it: a later endpoint of the same path starts with no trust.
      // By its id (or the chat of the one channel this build reads there), resolved under the config's lock; said by its
      // kind and place, never by what the file holds.
      const { household, removed, index, ownerRemoved } = await config.removeChannel(name!, chat!, (removed) => callerOwner(deps.channelKinds, removed));
      return written(household, name!, `no longer has channel ${index + 1} (${deps.channelKinds.get(removed.kind)?.label ?? shownKind(removed.kind)})${ownerRemoved ? `, nor has owner ${ownerRemoved.platform} ${ownerRemoved.id}` : ""}`);
    }],
    ["POST", at("/owners"), async ({ request, params: [name] }) => {
      const { platform, id, note } = await bodyOf(request, ownerBody);
      // A platform of a plugin installed but not on: refused naming it, as `house owner add` does with Household stopped.
      const off = deps.platformPlugin?.(platform.trim());
      if (off) return json({ error: `platform '${shownName(platform.trim(), "platform")}' is plugin ${off.label}'s, which is ${off.failed ? "not working (`house plugin ls` says why)" : `off: turn it on first (Settings → Plugins, or \`house plugin enable ${off.id}\`)`}, then add the owner` }, 409);
      return written(await config.addOwner(name!, platform, id, note), name!, `has owner ${platform} ${id.trim()}`, 201);
    }],
    ["PATCH", at("/owners/([^/]+)/([^/]+)"), async ({ request, params: [name, platform, id] }) => {
      const { note } = await bodyOf(request, ownerNoteBody);
      return written(await config.updateOwner(name!, platform!, id!, note), name!, `changed the note of owner ${platform} ${id}`);
    }],
    // By its id (`ownerRef`): the admin's way, whatever its platform's name is; said by its place and plain names only.
    ["DELETE", at("/owners/(\\d+\\.[0-9a-f]{16})"), async ({ params: [name, ref] }) => {
      const { household, index } = await config.removeOwnerByRef(name!, ref!);
      // By its place only: what is said here is logged, and an id is a person's.
      return written(household, name!, `no longer has owner ${index + 1}`);
    }],
    ["DELETE", at("/owners/([^/]+)/([^/]+)"), async ({ params: [name, platform, id] }) =>
      written(await config.removeOwner(name!, platform!, id!), name!, `no longer has owner ${platform} ${id}`)],
    ["GET", at("/pets/([^/]+)/instructions"), async ({ params: [house, pet] }) => {
      const { store, path, overrides } = await instructionTarget(house!, pet!);
      return json(await store.read(path, overrides));
    }],
    ["PUT", at("/pets/([^/]+)/instructions"), async ({ request, params: [house, pet] }) => {
      const { store, path, overrides } = await instructionTarget(house!, pet!);
      const body = await bodyOf(request, z.strictObject({ content: z.string().max(32768), revision: z.string() }));
      return json(await store.write(path, overrides, body.content, body.revision));
    }],
    ["GET", at("/metrics"), async ({ params: [house] }) => {
      const configured = findHouse(await loadEffective(), house!);
      if (!configured) return failure(404, "workspace not found");
      // A disabled bot's too: no guest figures, but its home and kept disks as they are on the host. Only a sample of
      // the agent placed under the name now (or one from before samples were bound, none newer): never one of another
      // that had it before (a closed sideworker's).
      // Its room left in the home only of its VM's current boot (`currentRoom`).
      return json(Object.fromEntries(await Promise.all(configured.pets.map(async pet => {
        const sample = deps.monitoring?.latest?.(house!, pet.name) ?? null;
        const own = sample && ownerSamples([sample], placementOf(profileOf(pet)))[0];
        return [pet.name, own ? currentRoom(own, await bootNow(house!, pet.name)) : null];
      }))));
    }],
    ["GET", at("/pets/([^/]+)/metrics"), async ({ request, params: [house, pet] }) => {
      const configured = findHouse(await loadEffective(), house!)?.pets.find(item => item.name === pet);
      if (!configured) return failure(404, "bot not found");
      const range = new URL(request.url).searchParams.get("range") ?? "1h";
      if (range !== "1h" && range !== "24h" && range !== "7d") return failure(400, "range must be 1h, 24h or 7d");
      if (!deps.monitoring) return failure(503, "monitoring unavailable");
      // Its history is its own: samples of another agent that had the name before are left out of its charts; those
      // from before samples were bound stay.
      // The last one is what the admin shows as now: its room only of the VM's current boot. The charts keep the rest as taken.
      const view = deps.monitoring.history(house!, pet!, range), samples = ownerSamples(view.samples, placementOf(profileOf(configured)));
      if (samples.length) samples[samples.length - 1] = currentRoom(samples.at(-1)!, await bootNow(house!, pet!));
      return json({ ...view, samples });
    }],
    ["GET", at("/pets/([^/]+)/previews"), async ({ params: [house, pet] }) => {
      if (!findHouse(await loadEffective(), house!)?.pets.some(p => p.name === pet)) return failure(404, "bot not found");
      return json(deps.previews?.list({ house: house!, pet: pet! }) ?? []);
    }],
    ["DELETE", at("/pets/([^/]+)/previews/([^/]+)"), async ({ params: [house, pet, id] }) => {
      if (!deps.previews) return failure(503, "previews unavailable");
      await deps.previews.close({ house: house!, pet: pet! }, id!);
      return json({ ok: true });
    }],
    ["GET", at("/pets/([^/]+)/terminal"), async ({ params: [house, pet] }) => {
      const household = await loadEffective();
      const configured = findHouse(household, house!)?.pets.find((item) => item.name === pet);
      if (!configured) return failure(404, "bot not found");
      const agent = agentOf(deps.agents, configured, household.keys, house!);
      if ("problem" in agent || !agent.agent.terminalSnapshot) return failure(400, "this bot's harness has no terminal screen");
      if (!deps.terminalSnapshot) return failure(503, "terminal screen is unavailable");
      const snapshot = await deps.terminalSnapshot(house!, pet!, agent.agent.name);
      return snapshot ? json(snapshot) : failure(409, "the bot's terminal is unavailable; its VM must be running");
    }],
    ["GET", /^\/api\/logs$/, async ({ request }) => {
      if (!deps.eventLog) return failure(503, "the Household log is unavailable");
      const query = new URL(request.url).searchParams;
      const kinds = query.get("kinds")?.split(",").filter(Boolean);
      if (kinds?.some((kind) => !LOG_KINDS.includes(kind as LogKind))) throw new HouseholdError(`kinds: ${LOG_KINDS.join(", ")}`);
      return json(readLog(deps.eventLog, {
        after: query.get("after") ?? undefined,
        limit: Math.min(count(query, "limit") ?? 300, 2000),
        filter: { house: query.get("house") || undefined, pet: query.get("pet") || undefined, kinds: kinds as LogKind[] | undefined, problems: query.get("problems") === "true", query: query.get("q") || undefined },
        expected: expectedMissesOf(deps.agents),
      }));
    }],
    ["GET", at("/pets/([^/]+)/logs"), async ({ request, params: [house, pet] }) => {
      if (!findHouse(await loadEffective(), house!)?.pets.some((item) => item.name === pet)) return failure(404, "bot not found");
      const query = new URL(request.url).searchParams;
      const source = query.get("source") ?? "setup";
      if (!isPetLogSource(source)) throw new HouseholdError(`source: ${Object.keys(PET_LOG_SOURCES).join(", ")}`);
      if (!deps.petLog) return failure(503, "bot logs are unavailable");
      const view = await deps.petLog(house!, pet!, source, { lines: count(query, "lines"), after: query.get("after") ?? undefined });
      return view ? json(view) : failure(409, "the bot's VM is not running");
    }],
    ["GET", at("/inboxes"), async ({ params: [house] }) => {
      if (!deps.houseInboxes) return failure(503, "Inbox polling unavailable");
      const household = await config.load();
      const found = findHouse(household, house!);
      if (!found) throw new NotFoundError("Workspace not found");
      // Each with where its source is reached, from the config as written (the view's source has its URL cut), and the
      // revision of the inbox it shows (as last applied: a config written since and not applied yet holds another, so an
      // edit from this view is refused until it shows what the config holds).
      const shown = deps.houseInboxes.shownInboxes(house!);
      return json(deps.houseInboxes.list(house!).map((view): InboxView => {
        const written = (found.inboxes ?? []).find((each) => each.name === view.inbox.name);
        const destination = written && deps.inboxDestinations?.view(house!, written);
        const revision = config.valueRevision(configParts.inbox(house!, view.inbox.name), shown.find((each) => each.name === view.inbox.name));
        return destination ? { ...view, destination, revision } : { ...view, revision };
      }));
    }],
    ["POST", at("/inboxes/test"), async ({ request, params: [house] }) => {
      if (!deps.houseInboxes) return failure(503, "Inbox polling unavailable");
      const household = await config.load();
      const found = findHouse(household, house!);
      if (!found) throw new NotFoundError("Workspace not found");
      // Paused: nothing of its inboxes is read, a test's either (it would poll the source). Saving needs none. By the
      // pause state its inbox list shows (`HouseInboxes.pausedReason`), or a config as written that pauses it.
      const paused = deps.houseInboxes.pausedReason(house!) ?? deps.pausedBy?.(found, household);
      if (paused !== undefined) throw new HouseholdError(`This workspace ${pausedWords(paused)} Its inboxes are not read meanwhile, a test's either: save it untested, and it is checked once the workspace runs.`);
      // Testing an inbox being edited: what its form left empty is the saved one's (only to where that one went).
      const saved = (raw: unknown) => (found.inboxes ?? []).find(each => each.name === (raw as { name?: unknown } | null)?.name)?.source;
      return json(await deps.houseInboxes.test(await bodyOf(request, houseInboxSchema, (raw) => keepInboxCredentials(raw, saved(raw))), house!));
    }],
    ["POST", at("/inboxes"), async ({ request, params: [house] }) => {
      if (!deps.houseInboxes) return failure(503, "Inbox polling unavailable");
      const taken = (findHouse(await config.load(), house!)?.inboxes ?? []).map((each) => each.title);
      // No name or id given: a name by its kind (`RSS feed 1`) and an id made from it, as the admin's form makes them.
      const inbox = await bodyOf(request, houseInboxSchema, (raw) => inboxDefaults(raw, taken));
      assertInboxTitle(inbox);
      // Its id too, as it is made (an id is never changed after).
      if (namesAddress(inbox.name, inbox.source)) throw new HouseholdError("An inbox's ID cannot contain its address (bots see it): choose another, or leave it empty for one made from its name");
      return deps.houseInboxes.edit(house!, inbox.name, async () => {
        // Its address classified first (§3.6); its class kept inside the config's locked edit, once every check of it
        // passed and just before the config is written (`beforeWrite`): a refused write keeps nothing, a record that
        // can't be kept refuses the save. The answer shows how it is reached. Its new incarnation first: whatever was
        // kept under its id before (an inbox of that id removed, by hand or not yet applied) is not its.
        const staged = await deps.inboxDestinations?.stage(house!, inbox);
        const household = await config.putInbox(house!, inbox, true, { beforeWrite: () => {
          deps.houseInboxes!.created(house!, inbox.name);
          staged?.commit();
        } });
        return withDestination(await written(household, house!, `added inbox ${inbox.name}`, 201), staged?.view);
      });
    }],
    ["PUT", at("/inboxes/([^/]+)"), async ({ request, params: [house, name] }) => {
      if (!deps.houseInboxes) return failure(503, "Inbox polling unavailable");
      // The inbox's revision as the form was opened on it (`revision`), beside its settings.
      const given = await bodyOf(request, z.unknown());
      const { revision: givenRevision, ...raw } = given !== null && typeof given === "object" && !Array.isArray(given) ? given as Record<string, unknown> : {};
      const revision = partRevisionSchema.optional().safeParse(givenRevision);
      if (!revision.success) throw new HouseholdError(revision.error.issues[0]!.message);
      if (raw.name !== name) throw new HouseholdError("An inbox's ID cannot be changed");
      return deps.houseInboxes.edit(house!, name!, async () => {
        // Its address classified again first, always (§3.6), as the form makes it of the inbox saved now; the write
        // below takes it only for that same address (an edit in between is refused, never saved unclassified).
        const before = (findHouse(await config.load(), house!)?.inboxes ?? []).find((each) => each.name === name);
        const candidate = houseInboxSchema.safeParse(keepInboxCredentials(raw, before?.source));
        // Staged only: its class kept inside the locked edit below, after every check of it (`beforeWrite`).
        const staged = candidate.success ? await deps.inboxDestinations?.stage(house!, candidate.data) : undefined;
        const household = await config.putInbox(house!, { name: name!, resolve: (saved) => {
          // Credentials are write-only: one the form left empty is the saved one, as saved now (under the config's lock).
          const parsed = houseInboxSchema.safeParse(keepInboxCredentials(raw, saved?.source));
          if (!parsed.success) throw new HouseholdError(fieldErrors(parsed.error, houseInboxSchema));
          assertInboxTitle(parsed.data);
          // Its id stays (the API never renames one): one that names the address it is given now cannot.
          if (namesAddress(parsed.data.name, parsed.data.source)) throw new HouseholdError("This inbox's ID names the address you gave it (bots see IDs, and an ID cannot change): add a new inbox for this address instead");
          if (deps.inboxDestinations && (!candidate.success || !deps.inboxDestinations.sameReach(house!, candidate.data, parsed.data))) throw new HouseholdError("This inbox changed while it was saved: save it again");
          deps.houseInboxes!.assertChange(house!, parsed.data);
          return parsed.data;
        } }, false, { seen: { part: configParts.inbox(house!, name!), revision: revision.data }, beforeWrite: () => {
          // Its incarnation first (one it has, or a new one for an inbox added by hand no reload gave one yet): a reload
          // that could not see this save then retires nothing of it, its address's record included.
          deps.houseInboxes!.saved(house!, name!);
          staged?.commit();
        } });
        return withDestination(await written(household, house!, `updated inbox ${name}`), staged?.view);
      });
    }],
    ["PUT", at("/inboxes/([^/]+)/enabled"), async ({ request, params: [house, name] }) => {
      if (!deps.houseInboxes) return failure(503, "Inbox polling unavailable");
      const { enabled } = await bodyOf(request, z.strictObject({ enabled: z.boolean() }));
      return deps.houseInboxes.edit(house!, name!, async () => {
        // Pausing changes nothing else and asks nothing of its address: an inbox whose source is down or no longer
        // resolves can always be silenced, its queue and its destination's record kept. Resuming checks its address
        // again, as a save does (§3.6), and keeps its class once written.
        const saved = (findHouse(await config.load(), house!)?.inboxes ?? []).find((each) => each.name === name);
        if (!saved) throw new NotFoundError("Inbox not found");
        const staged = enabled ? await deps.inboxDestinations?.stage(house!, saved) : undefined;
        const household = await config.putInbox(house!, { name: name!, resolve: (current) => {
          if (!current) throw new NotFoundError("Inbox not found");
          if (enabled && deps.inboxDestinations && !deps.inboxDestinations.sameReach(house!, saved, current)) throw new HouseholdError("This inbox changed while it was saved: save it again");
          return { ...current, enabled };
        } }, false, { beforeWrite: () => {
          // As an edit: its incarnation first, then its address's record.
          deps.houseInboxes!.saved(house!, name!);
          staged?.commit();
        } });
        return withDestination(await written(household, house!, `${enabled ? "resumed" : "paused"} inbox ${name}`), staged?.view);
      });
    }],
    ["PUT", at("/inboxes/([^/]+)/subscribers/([^/]+)"), async ({ request, params: [house, name, pet] }) => {
      if (!deps.houseInboxes) return failure(503, "Inbox polling unavailable");
      // With the revision of the inbox as the bot's page showed it: a switch pressed on a page older than a change made
      // since (the bot taken off the inbox elsewhere) never subscribes it again.
      const { revision, ...subscriber } = await bodyOf(request, inboxSubscriberSchema.extend({ revision: partRevisionSchema.optional() }));
      return deps.houseInboxes.edit(house!, name!, async () => {
        const household = await config.setInboxSubscriber(house!, name!, pet!, subscriber, { seen: { part: configParts.inbox(house!, name!), revision } });
        return written(household, house!, `${subscriber.subscribed ? "subscribed" : "unsubscribed"} ${pet} ${subscriber.subscribed ? "to" : "from"} inbox ${name}`);
      });
    }],
    ["DELETE", at("/inboxes/([^/]+)"), async ({ params: [house, name] }) => {
      if (!deps.houseInboxes) return failure(503, "Inbox polling unavailable");
      return deps.houseInboxes.edit(house!, name!, async () => {
        // Once written (under the config's lock): its incarnation retired, its state and destination's record with it.
        const household = await config.removeInbox(house!, name!, { afterWrite: () => deps.houseInboxes!.removed(house!, name!) });
        return written(household, house!, `removed inbox ${name}`);
      });
    }],
    ["POST", at("/inboxes/([^/]+)/poll"), async ({ params: [house, name] }) => {
      if (!deps.houseInboxes) return failure(503, "Inbox polling unavailable");
      return json(await deps.houseInboxes.run(house!, name!));
    }],
    ["GET", at("/pets/([^/]+)/environment"), async ({ params: [house, pet] }) => {
      if (!deps.environment) return failure(503, "environment setup is unavailable");
      return json(await deps.environment.getEnvironment(house!, pet!));
    }],
    ["PATCH", at("/pets/([^/]+)/environment"), async ({ request, params: [house, pet] }) => {
      if (!deps.environment) return failure(503, "environment setup is unavailable");
      const fields = await bodyOf(request, z.strictObject({ setup: z.string().nullable().optional(), onStart: z.string().nullable().optional() }));
      const view = await deps.environment.updateEnvironment(house!, pet!, fields);
      events.info(`web: workspace ${house} changed bot ${pet} environment`);
      return json(view);
    }],
    ["POST", at("/pets/([^/]+)/disable"), async ({ request, params: [house, pet] }) => {
      const { mode } = await bodyOf(request, z.strictObject({ mode: z.enum(["now", "notify"]) }));
      if (!deps.environment?.disableEnvironment) return failure(503, "disabling a bot is unavailable");
      await deps.environment.disableEnvironment(house!, pet!, mode);
      return json({ ok: true });
    }],
    // Whether a restart or a stop with notice would ask its harness to save its work first (one gone is not asked).
    ["GET", at("/pets/([^/]+)/harness"), async ({ params: [house, pet] }) => {
      if (!findHouse(await loadEffective(), house!)?.pets.some((item) => item.name === pet)) throw new NotFoundError("bot not found");
      return json({ running: (await deps.environment?.harnessRunning?.(house!, pet!)) ?? true });
    }],
    ["POST", at("/pets/([^/]+)/environment/restart"), async ({ request, params: [house, pet] }) => {
      const { mode } = await bodyOf(request, z.strictObject({ mode: z.enum(["now", "notify"]).optional() }));
      if (!deps.environment) return failure(503, "environment setup is unavailable");
      const view = await deps.environment.restartEnvironment(house!, pet!, mode);
      events.info(`web: workspace ${house} restarted bot ${pet} VM`);
      return json(view);
    }],
    ["POST", at("/pets/([^/]+)/environment/run"), async ({ request, params: [house, pet] }) => {
      const { phase } = await bodyOf(request, z.strictObject({ phase: z.enum(["setup", "onStart"]).optional() }));
      if (!deps.environment) return failure(503, "environment setup is unavailable");
      return json(await deps.environment.runEnvironmentSetup(house!, pet!, phase));
    }],
    ["POST", at("/pets"), async ({ request, params: [name] }) => {
      const { name: pet, channels, ...fields } = await bodyOf(request, newPetBody);
      // One owner per name (D-37): never a bot under a helper's name, nor one whose earlier deletion is recorded.
      const inUse = deps.removal.nameInUse(name!, pet);
      if (inUse) throw new StaleRemovalError(`'${pet}': ${inUse}`);
      return written(await config.addPet(name!, pet, { lifecycle: DEFAULT_LIFECYCLE, ...fields }, channels), name!, `has bot ${pet}${channels?.length ? ` in ${channels.length} ${channels.length === 1 ? "channel" : "channels"}` : ""}`, 201);
    }],
    ["PATCH", at("/pets/([^/]+)"), async ({ request, params: [name, pet] }) => {
      const fields = await bodyOf(request, petBody);
      if (typeof fields.home === "string") assertHome(await config.load(), deps.channelKinds, name!, pet!, fields.home);
      return written(await config.updatePet(name!, pet!, fields), name!, `changed bot ${pet}`);
    }],
    ["DELETE", at("/pets/([^/]+)"), async ({ request, params: [name, pet] }) => {
      const files = filesChoice(request, "bot");
      return removed(() => removeBot({ config, ...deps.removal }, name!, pet!, files), name!, `no longer has bot ${pet} (its files ${files === "keep" ? "archived" : "deleted"})`);
    }],
  ];

  async function api(request: Request, path: string): Promise<Response> {
    const matching = routes.map(([method, pattern, handle]) => ({ method, handle, match: pattern.exec(path) })).filter(({ match }) => match);
    if (matching.length === 0) return failure(404, "not found");
    const route = matching.find(({ method }) => method === request.method);
    if (!route) return failure(405, "method not allowed");
    let params: string[];
    try {
      params = route.match!.slice(1).map((part) => decodeURIComponent(part));
    } catch {
      return failure(404, "not found"); // not a valid URI, so no such house or host
    }
    return route.handle({ request, params });
  }

  /** An API request's answer: its route's, or the failure its error stands for. */
  async function answer(request: Request, path: string, surface: "admin" | "cli" = "admin"): Promise<Response> {
    try {
      return await deps.connectorRoutes?.(request) ?? await deps.scoutRoutes?.(request) ?? await deps.chatRoutes?.(request) ?? await deps.approvalRoutes?.(request, surface) ?? await deps.serviceRoutes?.(request) ?? await deps.pluginRoutes?.(request, surface) ?? await deps.setupRoutes?.(request) ?? await deps.pluginOwnerApi?.(request) ?? await api(request, path);
    } catch (error) {
      if (error instanceof InstructionFileError) return failure(error.status, error.message);
      if (error instanceof CronError) return failure(error.status, error.message);
      if (error instanceof SkillFileError) return failure(error.status, error.message);
      if (error instanceof NotFoundError) return failure(404, error.message);
      if (error instanceof StaleRemovalError) return failure(409, error.message);
      // A workspace's accounts: what was done, exactly, as data beside the words.
      if (error instanceof SourceAccountsRefusal) return json({ error: withoutPaths(error.message), outcome: error.outcome }, 409);
      if (error instanceof StaleWorkspaceError) return failure(409, error.message);
      // Saved from a view older than the config: nothing written, the page or command looks again.
      if (error instanceof ChangedSince) return failure(409, error.message);
      // An owner's error reads as a refusal does here: this is the owner's page.
      if (error instanceof HouseholdError || error instanceof OwnerError) return failure(400, withoutPaths(error.message));
      // The reload logged its failure already.
      if (error instanceof NotApplied) return failure(500, `${SAVED_NOT_APPLIED} see its log${error.message ? `; ${error.message}` : ""}`);
      // Of any other error, a ref only; its text, masked, goes to the log under it (`failureAnswer`).
      return failure(500, failureAnswer(error, `web: ${request.method} ${path}`, { log: (line) => events.error(line), secrets: () => deps.secretValues?.() ?? [] }));
    }
  }

  const handle: WebHandler = async (request, hold) => {
    const url = new URL(request.url);
    // Cookies do not tell ports apart; their names do.
    const cookie = sessionCookieName(url.port);
    if (url.pathname === "/login" && request.method === "GET") {
      const token = url.searchParams.get("token");
      const session = token ? auth.signIn(token) : undefined;
      // Signed in already (a browser with the admin open), a link without a token goes on: the CLI's sign-in link for a
      // connector's flow (`next`, only a flow's begin link: never an open redirect). The link authenticates nothing.
      const signedIn = session !== undefined || (!token && auth.signedIn(cookieValue(request.headers.get("cookie"), cookie)));
      // To the UI either way, so the token leaves the address bar; a failed link says so there.
      const headers = new Headers({ location: signedIn ? signedInPath(url.searchParams.get("next")) : "/?signin=failed", "cache-control": "no-store" });
      if (session) headers.set("set-cookie", sessionCookie(cookie, session));
      return new Response(null, { status: 303, headers });
    }
    if (!url.pathname.startsWith("/api/")) return undefined;
    // A provider's redirect back to a connector's callback comes with the sign-in's own cookie (path-scoped to it), as
    // the dashboard's is SameSite=Strict: accepted there and nowhere else.
    const callback = request.method === "GET" && CALLBACK_PATH.test(url.pathname) ? oauthCookieName(url.port) : undefined;
    const session = cookieValue(request.headers.get("cookie"), cookie) ?? (callback ? cookieValue(request.headers.get("cookie"), callback) : undefined);
    if (url.pathname === "/api/logout" && request.method === "POST") {
      auth.signOut(session);
      return new Response(null, { status: 204, headers: { "set-cookie": clearedCookie(cookie) } });
    }
    if (!auth.signedIn(session)) return failure(401, "not signed in: run `house dashboard`");
    hold(); // a write waits for the reload
    const response = await answer(request, url.pathname);
    response.headers.set("cache-control", "no-store");
    return response;
  };
  // The control socket is the owner's (mode 0700, like household.yaml): no session there.
  return Object.assign(handle, { local: (request: Request) => answer(request, new URL(request.url).pathname, "cli"), routes: routes.map(([method, pattern]) => ({ method, pattern })) });
}

/**
 * A home a bot may be given (`Pet.home`): `web`, or the chat of a channel of its workspace that lists it and can hold a
 * conversation (not an HTTP endpoint, which only answers its requests). Refused, saying what may be, otherwise.
 */
function assertHome(household: Household, kinds: ChannelKinds, house: string, pet: string, home: string): void {
  const found = findHouse(household, house);
  if (!found) throw new NotFoundError(`unknown workspace '${house}'`);
  if (!found.pets.some((each) => each.name === pet)) throw new NotFoundError(`workspace '${house}' has no bot '${pet}'`);
  // Accepted exactly as it would resolve (`homeChannel`, what Chat follows): two channels may share a chat.
  if (homeChannel(kinds, found, { name: pet, home }) !== undefined) return;
  const channels = found.channels.filter((each) => each.chat === home);
  if (channels.length === 0) throw new HouseholdError(`home must be web or the chat of one of ${pet}'s channels: workspace ${house} has no channel of chat '${home}'`);
  const twoWay = channels.filter((each) => homeKind(kinds, each.kind));
  if (twoWay.length === 0) throw new HouseholdError(`${channelName(kinds, channels[0]!)} only answers its requests: it cannot be a home`);
  throw new HouseholdError(`${pet} is not in ${channelName(kinds, twoWay[0]!)}: add it there first, or choose another home`);
}

/** A write's answer with where the inbox it saved is reached (`WriteView.destination`), as this save classified and kept it. */
async function withDestination(answer: Response, destination: InboxDestinationView | undefined): Promise<Response> {
  if (!destination) return answer;
  const body = await answer.json() as WriteView;
  return json({ ...body, destination } satisfies WriteView, answer.status);
}

/**
 * An inbox's name never carries its address: bots see the name (`namesAddress`). The API refuses it; a hand edit of
 * household.yaml is not refused as it loads (that would stop Household), and the upgrade's migration renamed the ones
 * there were.
 */
function assertInboxTitle(inbox: HouseInbox): void {
  if (namesAddress(inbox.title, inbox.source)) throw new HouseholdError("An inbox's name cannot contain its address (bots see the name): give it another name, or leave it empty for a default one");
}

/**
 * A new inbox's body with what it leaves empty filled in as the admin's form does: its name by its kind and a number
 * (`defaultInboxTitle`, after the names `taken`), its id made from that name and a random suffix.
 */
function inboxDefaults(raw: unknown, taken: readonly string[]): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const body = raw as Record<string, unknown>;
  const kind = body.source && typeof body.source === "object" ? (body.source as { kind?: unknown }).kind : undefined;
  const blank = (value: unknown) => value === undefined || (typeof value === "string" && !value.trim());
  const parsedKind = pollSourceSchema.options.some((option) => option.shape.kind.value === kind) ? kind as PollSource["kind"] : undefined;
  const title = blank(body.title) && parsedKind ? defaultInboxTitle(parsedKind, taken) : body.title;
  const slug = typeof title === "string" ? title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 35).replace(/^[^a-z]+/, "") || "inbox" : "inbox";
  return { ...body, title, name: blank(body.name) ? `${slug}-${randomBytes(3).toString("hex")}` : body.name };
}
