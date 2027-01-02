import { homedir } from "node:os";
import { ConnectorWrites, oldCardClosing } from "./connector-writes";
import { noProviderDetail, pinOf, type StoredCard } from "../core/approval-records";
import { ApprovalService, restoredCheck } from "./approvals";
import { approvalRoutes, unreadableApprovalCount } from "./approval-routes";
import { loginServiceRoutes } from "./login-service-routes";
import { machineLoginService, type LoginService } from "./login-service";
import { approvalRunFile, basisBlobs, basisPreview, runLineageFile, type ApprovalStore, type StoredApproval } from "../infra/approval-store";
import { ApprovalBlobStore, approvalBlobsFile } from "../infra/approval-blob-store";
import { holdInstanceLock, lockHolder } from "../infra/instance-lock";
import { STOP_BOUND_MS, STOP_DRAIN_CUT_MS, STOP_LEASE_WAIT_MS, STOP_WRITE_GRACE_MS } from "../core/stop-bounds";
import { approvalCards } from "./approval-cards";
import { connectorWriteTools } from "./connector-write-tools";
import { buildConnectors, ConnectorNotWorking, connectionGone, connectorAccessRoutes, connectorKinds, LEGACY_CONNECTOR_ADOPTION, LEGACY_CONNECTOR_LISTS, LEGACY_CONNECTOR_REVISIONS, connectorToolProviders, declaredApprovals, everyConnector, listed, type ConnectorKind, type ConnectorOptions } from "./connectors";
import { ProviderHealth, toolsKey, type ProviderTrouble } from "./provider-health";
import { PET_NAME_PATTERN, petContainer } from "../core/names";
import { coreChatCommands } from "../core/chat-command";
import type { WhatsAppStore } from "../infra/whatsapp/store";
import type { Poller } from "../infra/inbox-pollers";
import { HouseInboxes } from "./house-inboxes";
import { askRedactedDialog, logSafeAgentEvent } from "./scout-redaction";
import { budgetProblems, type HostCapacity } from "../core/resources";
import { pausedWords, unavailable as unavailableState } from "../core/resource-state";
import { scoutRunTools, scoutTools } from "./scouts";
import { wireScouts } from "./wiring/scouts";
import { agentDirectory, memoryOwnerIn, placementOf, PROFILES, profileOf, roleOf } from "../core/agent-profile";
import { AMBIGUOUS_PLACEMENT, subjectHouse, type AgentSubject } from "../core/egress";
import { SCOUT_ACCESS_PREFIX, ScoutSecretAccess } from "./scout-secret-access";
import { scoutImageOf } from "./scout-image";
import { builtScoutLock, scoutImageKey, ScoutImageReadiness } from "./scout-images";
import { sameScoutImage, scoutCreateOutcome } from "./pet-plane";
import { CAPABILITY_DRAFTS, OldScouts, oldScoutsSummary, SCOUT_DRAFTS } from "./old-scouts";
import { legacySkillFolders } from "../infra/scout-storage";
import { scoutsBlock, type ScoutAgent } from "../core/scouts";
import { joinContext } from "../core/context";
import { CORE_TAGS } from "../core/tags";
import { scoutRoutes } from "./scout-routes";
import { routineRoutes } from "./routine-routes";
import { Routines, routineTools } from "./routines";
import { todayIn } from "../core/routines";
import { agentSubjects } from "./agents";
import { keptConnectorKinds, legacyConnectorKey } from "../core/connector-lists";
import { FeatureRegistry } from "../core/house-features";
import { inboxOfQueued, inboxStillFor, queuedInboxGone, type PollSource } from "../core/house-inboxes";
import type { SourceProvider as InboxSourceProvider } from "./inbox-seam";
import type { Message } from "../core/message";
import { endedWords } from "./owner-requests";
import type { FolderIdentities } from "../infra/microsandbox-paths";
import type { MsbReach } from "../infra/microsandbox-isolation";
import { secretRequestTool } from "./secret-requests";
import { PetOutboxFiles } from "../infra/pet-outbox";
import { outboxTool } from "./outbox";
import { HouseMessages, houseMessageTools } from "./house-messages";
import { SIDEWORKER_STATE_KEY, sideworkerTaskRef, sideworkerTools } from "./sideworkers";
import { wireSideworkers } from "./wiring/sideworkers";
import { ownLegacyHomes, type HomeName } from "./legacy-homes";
import { METRICS_INTERVAL_MS, Monitoring } from "./monitoring";
import { MetricsStore } from "../infra/metrics-store";
import { PetInstructions } from "../infra/pet-instructions";
import { PetInboxFiles } from "../infra/pet-inbox";
import { AttachmentFetcher, sweepInboxes } from "./attachments";
import { householdTimezone } from "../core/timezone";
import { diskStatusTool } from "./storage-tools";
import { Turns, type TurnReadiness } from "./turns";
import type { ScheduledTurns } from "../infra/scheduled-turns";
import type { TurnTargetStore } from "../infra/turn-targets";
import type { AfterCommit } from "../infra/after-commit";
import { PetSkills, HouseSkills, houseSkillsRoot, PERSONAL_SKILLS, BUILTIN_SKILLS, guestSkillsRoot } from "../infra/house-skills";
import { SkillsAssembly } from "./skills-assembly";
import { petEnvironment } from "./environment";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { z } from "zod";
import { BackupHolds } from "./backup-holds";
import { FreezeState } from "../infra/freezes";
import type { MountedShare } from "../infra/microsandbox-runtime";
import { lockLive, readBackupLock, STAGING_DIR } from "../infra/backup-lock";
import { HostHomeStorage, MAX_HOME } from "../infra/home-storage";
import { basename, dirname, join, resolve } from "node:path";
import { homeProblems, channelKey, channelName, shownKind, type ChannelProblem } from "../core/channels";
import { CLOCK, type Clock } from "../core/clock";
import { harnessMayRecover, HarnessWatch, HARNESS_RECOVERIES, HARNESS_WINDOW_MS, type Recovery } from "./harness-watch";
import { Lifecycles } from "./lifecycle";
import { HouseholdError } from "../core/errors";
import { chatSecrets, householdSecrets, redactSecrets, secretMemory, type InboxSecretPaths } from "../core/redact";
import { chatRoutes, endedRunsOf } from "./chat-routes";
import { botErrors, describeError, failureLog } from "./bot-errors";
import { withheldDetails } from "../infra/failures";
import { guardStrayErrors, type StrayErrors } from "./stray-errors";
import { petDisplay, petTitle, withoutPets, type House, type Household } from "../core/household";
import type { Secret } from "../core/secrets";
import { instructionsMovedNotice } from "../core/prompts";
import { ENVIRONMENT_SETUP_RECOVERY_PROMPT } from "../core/instructions";
import { formatEndpoint, parseTarget, sameEndpoint, type Endpoint } from "../core/network-policy";
import { ConfigStore, NotFoundError } from "../infra/config-store";
import { serveAgentApi } from "../infra/agent-api";
import { serveControl } from "../infra/control-socket";
import { EventLog, type HouseholdEvent } from "../infra/event-log";
import type { ProxyLogEntry } from "../infra/proxy-server";
import { HistoryRunner } from "../infra/history-runner";
import type { HistorySearch } from "../infra/history-store";
import type { Paths } from "../infra/paths";
import { ownAddresses, systemResolve, type Resolve } from "../infra/public-resolve";
import { pinnedDialer } from "../infra/outbound";
import { householdPorts, OwnerDestinations } from "./owner-destinations";
import { InboxDestinations } from "./inbox-destinations";
import { knownInboxKind } from "../core/inbox-kinds";
import { PluginProcesses } from "./plugin-processes";
import { certificatesOf, runsDir, type RunCertificates } from "../infra/plugin-process";
import type { OutboundDialer } from "../infra/outbound";
import { outboundOverridesLine, parseOutboundOrigins, type OutboundOrigin } from "../core/outbound";
import { CredentialTimes, GeneratedTokens, reconcileCredentials } from "./credentials";
import { installKey, installKeyFile } from "../infra/secrets";
import { householdRegistry, SqliteStore, type BotRecords, type ChatIds, type ChatRecords, type InboxIncarnationStore, type InboxRenaming, type KeyListing, type KeyValueStore, type MessageStore, type SessionStore } from "../infra/sqlite-store";
import { HomeArchive } from "../infra/home-archive";
import type { IncarnationStore } from "../infra/incarnation-store";
import type { ConnectorBindingStore } from "../infra/connector-binding-store";
import { adoptedLine, ConnectorBindings, connectorRecordLines } from "./connector-host";
import { keptLabel, PluginConnectors } from "./plugin-connectors";
import type { AgentRecordStore } from "../infra/agent-record-store";
import { agentAllocations, daemonConfig, forgetUnreadableAgents, unreadableAgentCount, unreadableAgentsLine } from "./agent-records";
import { drainPending, purgeBotData, SupersededError, type BotDataDeps, type BotDataHook, type FilesOutcome } from "./bot-data";
import { BotScopes } from "./bot-scoped";
import { guardedHomes, HomeLocks } from "./home-locks";
import { listParked, parkedLines, removeParked, restoreParked, settleParkedRestore } from "./parked";
import { backupAtDaemonStart, backupFindings, Freezer, refuseStartForBackup } from "./backup-guard";
import type { ContainerRuntime } from "../infra/runtime";
import { buildWebBundle, readWebBundle } from "../infra/web-bundle";
import { serveWeb, type WebAssets } from "../infra/web-server";
import { AgentModels } from "./agent-models";
import { agentRoutes, chatTools, environmentTools, networkTools, placeTools, toolFailureLog, type AgentRoutes, type ToolProvider } from "./agent-routes";
import { placedKeyUse, sourceUseOf, withdrawnKeyUse, type AgentAdapter } from "../core/agent";
import { HarnessRegistry } from "./harness-registry";
import { agentOf, DEFAULT_AGENT, harnessLayouts, harnessVariableClashes, reservedVariableClashes, reservedVariableWarning, keptFence, keptSecrets, keptHarnessNames, keptNotice, harnessOffNotice, knownAgents, variableClashWarning, knownCredentialSources, knownDataContributors, lapseNoticeTargets, setupCatalogOf, placeEffective, readiness, signedOutKeys, signinLapsedNotice, signinSourceOf, sourceOffNotice, withHeldWorkspaces, type Agents, type KeptPet, type LastGood, type PlacedPet, type PromptSections, type SignedOutKey, type UnplacedPet } from "./agents";
import { openChannels, unavailableWords } from "./channels";
import { channelChecks, type ChannelChecks } from "./channel-fields";
import { ChatWatches } from "./chat-watches";
import { BotReservations, followWrittenConfig, WrittenBots } from "./bot-reservations";
import { SourceValues } from "./source-values";
import { orphanLines, SourceAccounts } from "./source-accounts";
import { INITIAL_REVISION, type SourceHouseStore } from "../infra/source-house-store";
import { coalesced } from "./coalesced";
import { configKeys, credentialRoot, keeperSources, signinFlows, signinInfo, startCredentialSources, UTILITY_SUBJECT } from "./credential-sources";
import { KeyDeletions, stillRemovingWords, type SigninDeletion } from "./key-deletions";
import { SourceSignins } from "./source-signins";
import { PluginSignins, signinStoreDefs } from "./plugin-signins";
import { RemovalHolds } from "./removal-holds";
import { SigninFences, type FencePermit } from "./signin-fences";
import { signinMarker, staticSource } from "../core/signin-facts";
import { namesSource, type CredentialSource, type Keeper, type SigninPhase, type SigninVm, type SigninVmMode, type SourceUtility } from "../core/credential-source";
import { workspaceProblems } from "../core/workspace-problems";
import { ChannelRegistry, channelBotKey, configCheck, configWarnings, knownChannelKinds, knownPlatforms, liveMap, messengerBots, workspaceOwnerProblems } from "./kinds";
import { Chat, type OpenChannels } from "./chat";
import { Delivery, PAUSED_FENCE } from "./delivery";
import { Dialogs } from "./dialogs";
import { History, HISTORY_LIMITS } from "./history";
import type { AgentApiAccess, SubjectSpec } from "./gateway";
import { HostNetworkPlane } from "./host-network-plane";
import { KeyAllowances } from "./key-allowances";
import { runtimeServices } from "./runtime-services";
import { wireRequests } from "./wiring/requests";
import { KEY_CHANGED, PetPlane, type PetStart, type PetStatus } from "./pet-plane";
import { REPO_ROOT, VERSION } from "./version";
import { COMPILED, installedHouse, releaseShare } from "../infra/release";
import { WebAuth } from "./web-auth";
import { webRoutes, type ApiHandler } from "./web-routes";
import { Onboarding } from "./onboarding";
import { signinReminder } from "./signin-reminders";
import { readPetLog } from "./pet-logs";
import { backUpBeforeMigrating, backUpDatabase, migrateHousehold } from "./migrations";
import { sweepRestoreTemporaries } from "./migrate-restore";
import { volumeRequestTool, withoutOverlappingVolumes } from "./volumes";
import { protectedFolderList, protectedFolders } from "../infra/volume-folders";
import { DenyFolding, OncePerVm } from "./deny-folding";
import { activity, deletionView, Deletions, heldForDeletion, StaleRemovalError, outcomeOf, roleOfIntent, type DeletionIntent, type DeletionOutcome, type DeletionReason, type DeletionRole, type KeptVm, type RemovalDeps, type Teardown } from "./deletions";
import { homeFolderToRead, homeGone, HomeAccess, homesRoot, homeVolume, scoutInbox } from "./homes"; // home-paths: the names it may use, each marked where used
import { Revocations } from "./revocations";
import { PluginHost, PortBook, type LegacyGrant, type SourceOfHarness } from "./plugin-host";
import { PluginInstalls } from "./plugin-installs";
import { pluginOwnerApi, pluginRoutes } from "./plugin-routes";
import { memberChats, messengerSetupRoutes, onboardingSetups } from "./messenger-setup-routes";
import { bundledHarnesses, bundledManifest, bundledPlugins, LEGACY_GRANTS, legacyBotRows, type BundledPlugin } from "./plugins";
import { harnessImageOf, type UtilityImage } from "./harness-images";
import { loadLocalPlugin, type LocalLoad } from "./plugin-loader";
import { localOnAtStart, markerPath, pluginOfStack, QUICK_STOP_MS, START_LOOP_WORDS, StartMarker } from "./plugin-breaker";
import { outboundOriginsText, pluginHostEnv, pluginOfFailure, pluginsDir } from "./plugin-host";
import type { PluginRecords } from "../infra/plugin-store";
import type { PluginStorage } from "../infra/plugin-sql";
import { savedGatewayPorts } from "../infra/gateway-ports";
import { QueueJobs } from "./queue-jobs";
import { armHardStop, HARD_STOP_WORDS, StopController } from "./stop-ladder";
import { UtilityVms, type UtilityPhase } from "./utility-vms";
import { HOUSE_FEATURES, houseFeatures, KEPT_SWITCHES, type KeptSwitch } from "../core/house-features";

/** How long a plugin sign-in's save past its first rename may still write once the stop has begun (§3.4). */
const SIGNIN_WRITE_GRACE_MS = 10_000;

export interface DaemonDeps {
  paths: Paths;
  config: ConfigStore;
  agents: Agents;
  /**
   * Sign-in keepers by source id, each in place of the one Household keeps itself, or besides them (tests). One of a stored
   * source's id (Claude's) replaces its plugin's key source, its values bound to no life (a test's plain keeper).
   */
  keepers?: ReadonlyMap<string, Keeper>;
  /**
   * How long a sign-in's bots that never run without a token go on placed once it is withdrawn, for a renewal under way
   * to bring one back (`SIGNIN_GRACE_MS` unless given: tests make it short).
   */
  signinGraceMs?: number;
  network: Pick<HostNetworkPlane, "reconcile" | "reset" | "stop" | "revoke" | "cut" | "gate" | "interceptorPorts">;
  /**
   * Who has lost access now, the one the gateway checks (`HostNetworkPlaneOptions.gate`): every point that admits an
   * agent's request checks it.
   */
  revocations: Revocations;
  /** The bots' relay tokens the gateway holds now (`PetTokenRegistry.values`): what the owner's log must never quote. */
  petTokens?: () => readonly string[];
  pets: PetPlane;
  events: EventLog;
  messages: MessageStore;
  /**
   * Household's clock runs: each prompt carries the household-clock block, and scheduled restarts run (production; a
   * test that wants them says so). Scheduled tasks are the bundled plugin's (src/plugins/cron), on `turns`.
   */
  householdClock?: boolean;
  /**
   * Scheduled turns' core side in the database (`SqliteStore.turns`, `turnTargets`): what plugins' `ctx.turns` stands on.
   * None: no plugin starts scheduled turns (one with `bot-turns` fails as it is turned on).
   */
  turns?: { store: ScheduledTurns; targets: TurnTargetStore; commits?: Pick<AfterCommit, "reportFailures"> };
  /**
   * What checks the inboxes' sources (`pollInbox` unless given). Given (a test's stand-in), it reads every kind, a plugin's
   * too (plugin Inboxes' http family): the plugin's own reader is not called, its seam's checks (the destination, the
   * masking) run as ever.
   */
  inboxPoller?: Poller;
  /**
   * The one lock per messenger bot, shared with `openChannels` (a bot's poller takes it before it reads); a new one
   * when absent. Tests make one that waits less than its 5 s.
   */
  reservations?: BotReservations;
  /** What the config as last written gives a channel or an inbox, the one `reservations` asks; a new one when absent. */
  writtenBots?: WrittenBots;
  /** WhatsApp connections' keys and history; without it, WhatsApp is not offered. */
  whatsapp?: WhatsAppStore;
  /** The houses' chats under Household's message ids, and where each pet was last written to. */
  records: ChatRecords & ChatIds & KeyValueStore & KeyListing & InboxIncarnationStore & InboxRenaming & BotRecords & { readonly incarnations: IncarnationStore; readonly agentRecords: AgentRecordStore; readonly approvals: ApprovalStore; readonly connectorBindings: ConnectorBindingStore; readonly sourceHouses?: SourceHouseStore; checkpoint?(): void };
  /** Where deleted bots' homes are archived or deleted (the homes' folder's, `HomeArchive`, unless given: tests make it fail). */
  homeArchive?: HomeArchive;
  /** Where the pets' history searches run, off the daemon's connection. */
  history: HistorySearch;
  openChannels: OpenChannels;
  /** What checks core's channel kinds' fields a form gives (none of core's kinds has a field to check now). */
  channelChecks: ChannelChecks;
  /** The web UI's signed-in browsers. */
  sessions: SessionStore;
  /** The web UI's files, built at the start. A failure leaves the UI off, nothing else. */
  webAssets: () => Promise<WebAssets>;
  /** Injectable wall clock for temporary network grants. */
  networkClock?: Clock;
  /** Injectable clock for scheduled pet restarts. */
  lifecycleClock?: Clock;
  /** Injectable clock for the deadline of a relaunch waiting for its bot to be idle. */
  relaunchClock?: Clock;
  /** Injectable clock for the looks at whether bots' harnesses still run (`HarnessWatch`). */
  harnessClock?: Clock;
  /** The machine's CPUs and memory, what budgets and bot sizes are bounded by; this one's when not given. */
  host?: HostCapacity;
  /** How a domain a pet asks for is resolved before its owner is asked; tests stub it. */
  networkResolve?: Resolve;
  /** Filled with the ports the daemon listens on (its web UI, its agent API), so no HTTP endpoint takes one. */
  reservedPorts?: Set<number>;
  /** The data the database's migration left as it was, why, in the owner's words (`SqliteStore.dataProblems`). */
  dataProblems?: readonly string[];
  /** The parked data in the state dir as it is now, by `keys` (the config's as applied), one line each (app/parked.ts `parkedLines`): read at each status. */
  parked?: (keys?: Household["keys"]) => readonly string[];
  /** How many unexpected errors (nothing else handled them) were logged since the start (app/stray-errors.ts). */
  strayErrors?: () => number;
  /**
   * Run right after the control socket is bound (this is the one daemon): refuses the start while a backup or restore
   * needs it not to run, and resumes what one that is gone left paused (app/backup-guard.ts `backupAtDaemonStart`).
   */
  afterBind?: () => Promise<void>;
  /**
   * What a backup's holds use (app/backup-holds.ts): the VMs' raw lifecycle (`machine`'s), msb's mount records with the
   * VM of each, the freeze predicate the runtime runs its commands by. None: `/backup/save` refuses (the export runs
   * without the daemon then).
   */
  backup?: { runtime: Pick<ContainerRuntime, "container" | "pause" | "unpause">; mounts(): { shares: readonly MountedShare[]; unknown?: string }; freezes?: FreezeState };
  /** The kinds of connector it runs (`connectorKinds` unless given: tests make one fail). */
  connectorKinds?: (options: ConnectorOptions) => ConnectorKind[];
  /** The approvals' timers (their expiries, the daily sweep): real ones unless given (tests see what is scheduled). */
  approvalTimers?: (ms: number, run: () => void) => () => void;
  /**
   * The plugins (app/plugin-host.ts): the bundled ones (the registry's unless given: tests inject fixtures), the local
   * ones' records (none unless given), the start marker of the crash-loop breaker, how a local one is loaded, and the
   * ports (the core's reserved before any plugin runs, `reservedPorts` among them).
   */
  /**
   * The kinds, platforms and plugin messengers known now (`ChannelRegistry`): the one the config's store parses with and
   * `openChannels` asks; a new one when absent. The daemon attaches its plugin host to it.
   */
  channels?: ChannelRegistry;
  /**
   * The harnesses known now (`HarnessRegistry`): core's (`agents`) and those of the plugins on, the one the config's
   * check reads; a new one over `agents` when absent. The daemon attaches its plugin host to it.
   */
  harnesses?: HarnessRegistry;
  /** How long a plugin's purge of a deleted bot's data may keep failing before it is left pending (a day unless given: tests). */
  purgeGiveUpMs?: number;
  /** The stop's deadline for the sign-ins' renewals, leases and VMs, after its signal (`STOP_LEASE_WAIT_MS` unless given: tests). */
  /** A test's points of a plugin sign-in's writes (a crash, an error: p68-design.md §4): never given in production. */
  signinSeam?(point: string, key: string): void | Promise<void>;
  stopLeaseWaitMs?: number;
  /**
   * The ports used where household.yaml names none (`DEFAULT_AGENT_PORT`, `DEFAULT_WEB_PORT` unless given: tests give 0,
   * so a test's config with no `daemon` section never takes a real Household's ports).
   */
  defaultPorts?: { agent: number; web: number };
  /**
   * The stop's one controller (`runDaemon`'s, app/stop-ladder.ts): begun synchronously at the signal, even during the
   * start; this daemon's gates (plugins' reloads fenced, built-in renewals and plugin leases closed, the lease deadline's
   * timer) close in its hook (p6-design.md §4.7 H1c). None: the daemon's own, begun by `stop`.
   */
  stopControl?: StopController;
  /**
   * What plugins' `ctx.net` connects with (grant `outbound`, app/plugin-net.ts): the resolver and the dialer (tests
   * replace these only, below every rule), and the local test servers `HOUSEHOLD_OUTBOUND_ORIGINS` sends named hosts
   * to (parsed where the daemon starts). The system's resolver and the pinned dialer, and no override, unless given.
   */
  outbound?: { resolve?: Resolve; dialer?: OutboundDialer; ownAddresses?: () => string[]; origins?: ReadonlyMap<string, OutboundOrigin> };
  /** Household's login service (app/login-service.ts), its status for `GET /api/service`; none: that route is not there. */
  loginService?: Pick<LoginService, "status">;
  /**
   * Stops this daemon as a signal does (its whole graceful stop): the control socket's `/stop`, which `house stop` asks
   * (`why`: "house stop"), and `house service install` of a Household running outside the service, with the owner's
   * word, before the service takes over. None: refused.
   */
  stopSelf?: (why?: string) => void;
  /**
   * How this daemon was started (`runDaemon`'s `launch`): `background`, only by Household's own background start
   * (`startDetached`: onboarding, a failed service install's recovery); `terminal`, in a terminal; `other`, anything
   * else (a service, a script). `house stop` stops only a `background` one (`/stop` with `reason: "house-stop"`).
   */
  launch?: DaemonLaunch;
  plugins?: {
    bundled?: readonly BundledPlugin[]; records?: PluginRecords; storage?: PluginStorage; marker?: StartMarker; loader?: (load: LocalLoad) => Promise<unknown>; ports?: PortBook; timeouts?: { describe?: number; activate?: number; deactivate?: number; inFlight?: number; refreshWindow?: number; executeDrain?: number; devicePoll?: number; leaseCap?: number };
    /** The daemon's environment variables plugins may read (`ctx.hostEnv`), read where it starts (`pluginHostEnv`). */
    hostEnv?: Readonly<Record<string, string>>;
    /** A release: harness images are the lock's, by name (`harnessImageOf`). `COMPILED` unless a test says (a release-like build). */
    compiled?: boolean;
    /** What each plugin id keeps from before it was one (tests: a fixture id owning an origin); Household's registry unless given. */
    legacy?: Readonly<Record<string, LegacyGrant>>;
    /** python3 for plugins' programs (`ctx.process`), resolved once where the daemon starts: an absolute path; none: not installed. */
    python?: string;
    /** Looks python3 up again where the daemon started (none known: at each run until it is found). */
    findPython?: () => string | undefined;
    /**
     * The daemon's own `SSL_CERT_FILE`/`SSL_CERT_DIR` (`certificatesOf`), read where it starts: given to every plugin
     * program as they are (a Python that finds its trust store only through them verifies servers); never a plugin's.
     */
    certificates?: RunCertificates;
    /** The most programs run at once host-wide (`HOST_PROCESS_CAP` unless given: tests). */
    processCap?: number;
  };
}

/** python3 for plugins' programs as `env`'s `PATH` finds it, resolved once where the daemon starts (doctor shows it). */
function pythonOf(env: Readonly<Record<string, string | undefined>>): { python?: string; findPython: () => string | undefined; certificates?: RunCertificates } {
  const PATH = env.PATH ?? "";
  const find = () => Bun.which("python3", { PATH }) ?? undefined;
  const found = find();
  const certificates = certificatesOf(env);
  return { ...(found ? { python: found } : {}), findPython: find, ...(Object.keys(certificates).length ? { certificates } : {}) };
}

/** No local plugin records (a daemon given none: tests): nothing installed, and nothing can be. */
const NO_PLUGIN_RECORDS: PluginRecords = {
  list: () => [],
  get: () => undefined,
  put: () => { throw new HouseholdError("this Household keeps no plugin records"); },
  markRemoved: () => { throw new HouseholdError("this Household keeps no plugin records"); },
};

/** A workspace's skills lock's key in `HomeLocks` (no bot can be called so). */
const SKILLS_LOCK = "\0skills";
/**
 * How long a sign-in's token may be gone before the bots that never run without one (`withoutToken: "refuse"`) become
 * unavailable: a renewal under way (a refresh takes seconds) brings it back first, with no flap and no notice.
 */
export const SIGNIN_GRACE_MS = 60_000;
/** What `/backup/save` is asked: the export's lock nonce, a target, and for a home the owner it read. */
const backupSaveRequest = z.object({
  nonce: z.string(),
  target: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("home"), house: z.string().min(1).max(200), name: z.string().min(1).max(200) }).strict(),
    z.object({ kind: z.literal("skills"), house: z.string().min(1).max(200) }).strict(),
  ]),
  owner: z.string().optional(),
}).strict();

/** The agent API's port when the config's `daemon.agentPort` is not set. */
export const DEFAULT_AGENT_PORT = 7341;

/** The web UI's port when the config's `daemon.webPort` is not set. */
export const DEFAULT_WEB_PORT = 8780;

/** The web UI's entry, bundled at the start. */
const WEB_ENTRY = join(REPO_ROOT, "web", "index.html");

/** A web API call from the CLI over the control socket, and its answer (the HTTP status and the JSON body). */
export interface ApiCall {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
}
export interface ApiAnswer {
  status: number;
  /** The answer's JSON, parsed; for an answer that is no JSON (a plugin's route may give any), its text as it is. */
  body: unknown;
  /** Its content type, given for an answer that is no JSON: `body` is then its text. */
  contentType?: string;
}

/** An API answer as the control socket passes it on: its JSON parsed, any other text as it is, said by its content type. */
export function apiAnswerOf(status: number, text: string, contentType: string | null): ApiAnswer {
  if (!text) return { status, body: null };
  try { return { status, body: JSON.parse(text) }; } catch { return { status, body: text, contentType: contentType ?? "text/plain" }; }
}

/**
 * The control socket's `/api`: the web UI's API for the CLI (`local`: the routes without a session), the same routes,
 * checks and answers.
 */
export async function apiOverControl(local: (request: Request) => Promise<Response>, body: unknown): Promise<ApiAnswer> {
  const { method, path, body: payload } = (body ?? {}) as Partial<ApiCall>;
  if (!method || !path?.startsWith("/api/")) throw new HouseholdError("api needs a method and an /api/ path");
  const response = await local(new Request(`http://household${path}`, {
    method,
    ...(payload === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }),
  }));
  const text = await response.text();
  return apiAnswerOf(response.status, text, response.headers.get("content-type"));
}

/**
 * Why `/stop`'s request isn't for this daemon (`own`): its pid, its lock's start (when given) or its folders differ, or
 * it doesn't say which Household it is for; none when it is this one.
 */
export function stopRefusal(body: unknown, own: { pid: number; started?: string; configFile: string; stateDir: string }): string | undefined {
  const asked = (body ?? {}) as { pid?: unknown; started?: unknown; configFile?: unknown; stateDir?: unknown };
  if (typeof asked.pid !== "number" || typeof asked.configFile !== "string" || typeof asked.stateDir !== "string") return "which Household to stop wasn't said: nothing was stopped";
  if (asked.pid !== own.pid || (typeof asked.started === "string" && own.started !== undefined && asked.started !== own.started)) {
    return `a different Household is running (pid ${own.pid}) than the one confirmed (pid ${asked.pid}): nothing was stopped`;
  }
  if (resolve(asked.configFile) !== own.configFile || resolve(asked.stateDir) !== own.stateDir) {
    return `this Household runs with config ${own.configFile} and state ${own.stateDir}, not the ones asked for (${asked.configFile}, ${asked.stateDir}): nothing was stopped`;
  }
  return undefined;
}

/** How a daemon was started (`DaemonDeps.launch`). */
export type DaemonLaunch = "background" | "terminal" | "other";

/** `/launch`: this daemon's pid, its lock's start, and how it was started. */
export interface LaunchReport { pid: number; started?: string; launch: DaemonLaunch }

/** The reason `house stop` gives on `/stop`: refused by a daemon Household didn't start in the background itself. */
export const HOUSE_STOP_REASON = "house-stop";

/** The lock this daemon holds itself (its pid, as the daemon): what `/launch` and `house stop` check against. */
const ownLock = (stateDir: string) => { const held = lockHolder(stateDir); return held?.pid === process.pid && held.holder === "daemon" ? held : undefined; };

/**
 * Why `house stop`'s request (`/stop` with its reason) doesn't stop this daemon, beyond `stopRefusal`; none for the
 * others (`house service install`'s, as before): a start not given as text, a lock this daemon doesn't hold itself (or
 * can't read) or of another start, and a daemon not started in the background by Household itself.
 */
export function houseStopRefusal(body: unknown, own: { launch: DaemonLaunch; lock?: { started: string } }): string | undefined {
  const asked = (body ?? {}) as { reason?: unknown; started?: unknown };
  if (asked.reason !== HOUSE_STOP_REASON) return undefined;
  if (typeof asked.started !== "string") return "which Household to stop wasn't said in full (its lock's start): nothing was stopped";
  if (!own.lock) return "this Household doesn't hold its state folder's lock as it can read it, so whether it is the one confirmed can't be checked: nothing was stopped";
  if (own.lock.started !== asked.started) return "a different Household is running than the one confirmed (its lock's start differs): nothing was stopped";
  const launch = own.launch;
  if (launch === "background") return undefined;
  return launch === "terminal"
    ? "this Household runs in a terminal: house stop stops only a Household that Household started in the background; stop it with Ctrl-C where it runs. Nothing was stopped"
    : "this Household wasn't started in the background by Household (a service, a script): house stop doesn't stop it; stop it the way it was started. Nothing was stopped";
}

export interface SendRequest {
  house: string;
  pet: string;
  text: string;
}

/** The web UI: where it listens, or why it is off. */
export type WebStatus = { url: string } | { off: string };

/**
 * The agents a placement transition paused (`hold`) as it began, with their holds under way: what it lets go again if
 * it fails (`settled` once it completed or was rolled back).
 */
interface Pausing {
  paused: Map<string, { house: string; pet: string }>;
  holds: Promise<void>[];
  settled: boolean;
}

/**
 * A workspace whose config as written cannot apply (an owner its platform cannot have, more than its budget), and why:
 * paused, its agents unavailable (`needs: "workspace"`) and nothing of it opened, until its config is fixed.
 */
/** A plugin as status and doctor name it: not working, with why; or one holding ports. */
export interface PluginStatus { id: string; label: string; state: string; reason?: string; ports?: number[]; breaker?: true; /** Words its section holds that Household does not read: it works on. */ warning?: string }

export interface HeldWorkspace {
  house: string;
  reason: string;
}

/** A bot the config cannot run as it is: what it needs (harness, model, key, …), and why, as its owner is told. */
export interface PlacementProblem {
  house: string;
  pet: string;
  needs: import("../core/resource-state").ResourceNeed;
  reason: string;
}

export interface StatusReport {
  state: "starting" | "running";
  subjects: SubjectSpec[];
  pets: PetStatus[];
  /** The lifecycle steps being awaited, even while the daemon has not finished starting. */
  operations?: import("./lifecycle-progress").LifecycleOperation[];
  /** The runtime status probe did not complete; `unknown` states are diagnostic fallbacks. */
  petStatusUnavailable?: true;
  /**
   * VMs of this Household no longer in the config, stopped and kept until deleted (`house bot remove`) or put back,
   * and what is left of those being deleted (with how that goes).
   */
  kept?: KeptVm[];
  /** The records of what to delete hold entries Household cannot read (kept as they are), or cannot be read at all. */
  deletionRecords?: { entries: number; broken: boolean };
  /** Deleted bots' home folders set aside that could not be removed yet (each reload tries again). */
  homeLeftovers?: string[];
  /** Home folders from before owners were recorded left in place, with why: no agent of their name is placed. */
  unresolvedHomes?: string[];
  /** Present when these are the last successful statuses rather than a fresh runtime response. */
  petStatusAgeMs?: number;
  /** None until the start gets to it. */
  web?: WebStatus;
  /** microsandbox's storage moved since the daemon started: no VM is made or changed until it is restarted. */
  storageMoved?: string;
  /** The bots (and their helpers) that cannot run now, and what each needs: stopped, everything of theirs kept. */
  unavailable?: PlacementProblem[];
  /** The bots running on their last working model or reasoning effort, with the config's problem. */
  onLast?: PlacementProblem[];
  /**
   * The bots kept as they are while what they run on is not working (their harness's plugin failed), each with why: VM
   * left as it is, messages waiting, until it works again (p6-design.md §2.10).
   */
  keptBots?: { house: string; pet: string; reason: string }[];
  /** The workspaces whose config as written cannot apply, each with why: paused until it is fixed. */
  workspacesHeld?: HeldWorkspace[];
  /**
   * The channels this Household cannot open as the config has them (`ChannelConfig.unavailable`), each by its workspace
   * and place (from 1), its kind as `shownKind` shows it and why: never a value of its settings.
   */
  channelsUnavailable?: { house: string; channel: number; kind: string; reason: string }[];
  /**
   * The open channels that do not receive now (`Chat.problem`: one that could not open, a reader waiting for its bot,
   * a messenger refusing its credentials), each by its workspace and place (from 1), its kind and why.
   */
  channelProblems?: ChannelProblem[];
  /**
   * Data the database's migration left as it was when the daemon started (newer than this Household knows, or its
   * upgrade failed), one line each.
   */
  dataProblems?: string[];
  /** A backup or restore running, or what one left (app/backup-guard.ts `backupFindings`), one line each. */
  backup?: string[];
  /** Parked data a restore set aside (app/parked.ts), one line each: kept, unused, until the owner decides. */
  parked?: string[];
  /** How many records from before the agents' records core's first migration set aside (`house doctor`). */
  unreadableAgents?: number;
  /** How many unexpected errors were logged since the start, each under a ref (`house doctor`); none when there were none. */
  strayErrors?: number;
  /**
   * python3 as this daemon found it for plugins' programs (`ctx.process`): an absolute path, or null when it found none
   * (it looks again at each run). Absent from an older daemon's report.
   */
  python?: string | null;
  /**
   * The owner destinations to look at (`OwnerDestinations.notes`), one line each: a `local` one classified at the upgrade,
   * an unavailable one, a `local` name that now resolves elsewhere.
   */
  destinations?: string[];
  /** What the last reload found wrong with the workspace secrets plugins' credential sources keep, one line each (`house doctor`). */
  sourceSecrets?: string[];
  /** Removed keys' sign-ins still being deleted (`KeyDeletions.deleting`), one each: as the Keys page has them (`KeysView`). */
  signinDeletions?: SigninDeletion[];
  /**
   * What the owner should know of plugins' credential source accounts, one line each: orphans (accounts, or records with
   * none, of names not in household.yaml: kept, pruned on the owner's word), records that can't be read (so orphans can't
   * be listed), and plugin calls past their deadline still holding a workspace's changes.
   */
  orphanedSourceAccounts?: string[];
  /** The hosts `HOUSEHOLD_OUTBOUND_ORIGINS` sends to local test servers (plugins' `ctx.net`): doctor and status warn while there are any. */
  outboundOverrides?: string[];
  /**
   * Earlier releases' scouts, inert since v0.29 (app/old-scouts.ts): the one-time notice's lines while it is shown
   * (`house status`, until dismissed), and one line of what is left (`house doctor`, info). Absent when none is left.
   */
  oldScouts?: { notice?: string[]; summary: string };
  /** Workspace secrets' variables a harness sets itself, one line each (`variableClashWarning`). */
  variableClashes?: string[];
  /** Plugins off whose records an older Household would misread: turn each on before going back (`downgradeWarnings`). */
  downgrade?: string[];
  /**
   * What Household's records of who uses each connection say (`connectorRecordLines`): why no bot can use any
   * connector (`problem`), a list it could not read or connections waiting to be forgotten (`warnings`), the bindings
   * this start took in from an older Household (`notes`).
   */
  connectorRecords?: { problem?: string; warnings: string[]; notes: string[] };
  /**
   * Approvals waiting for the owner's decision, and approval records that cannot be read (never carried out);
   * `undelivered`: of those waiting, how many have no card confirmed up in a chat (`ApprovalService.cardDelivery`).
   */
  approvals?: { waiting: number; unreadable: number; undelivered?: number };
  /** The plugins that are not working (failed, degraded, kept off by the breaker), each with why, those listening on ports, and those whose section holds words Household does not read. */
  plugins?: PluginStatus[];
  /**
   * The connectors and sources of bots' tools not working now, each with why (`ProviderHealth`): failed on their own,
   * while the others carry on.
   */
  degraded?: ProviderTrouble[];
  /** The sign-in keys its bots run on that have no token on this Household: those bots get no answers. */
  signedOut?: SignedOutKey[];
  /**
   * What pins the daemon's msb processes, with its essential folders' identities: a command that runs msb itself while
   * it runs uses the same storage, held to the same folders.
   */
  msbPin?: import("../infra/microsandbox-paths").BorrowedPin;
}

/** `house dashboard`'s answer: the sign-in link, good once for a minute, or why the UI is off. */
export type DashboardLink = WebStatus;

/** A reload's answer: the state after it, and the channels it could not open (why, one line each). */
export interface ReloadReport extends StatusReport {
  warnings: string[];
}

/**
 * A house as a network subject: its own allowlist plus the hosts its pets' keys go to (which are thereby
 * reachable, and intercepted to fill each pet's key in).
 */
export function houseSubject(house: House, pets: PlacedPet[]): SubjectSpec {
  const intercept: Endpoint[] = [];
  const allow = [...house.network.allow];
  for (const pet of pets.filter((each) => each.house === house.name && profileOf(each).network === "workspace")) {
    for (const { target } of pet.keyUse.wire) {
      if (!intercept.some((host) => sameEndpoint(host, target))) intercept.push(target);
      if (!allow.some((entry) => sameEndpoint(entry, target))) allow.push(target);
    }
    for (const target of (pet.secrets ?? []).flatMap(({ hosts }) => hosts)) if (!intercept.some((host) => sameEndpoint(host, target))) intercept.push(target);
  }
  // An owner secret selects substitution targets, never grants network access.
  return { subject: { kind: "house", name: house.name }, policy: { kind: "allowlist", allow }, intercept };
}

/**
 * What a gateway entry may show of traffic whose text no one vouches for (p6-design.md P6.4a H4): a sign-in VM's (it
 * holds a refresh token, and anything it sends may be made to carry it) and one whose caller is not identified yet. Kept:
 * who (the subject), the verdict and a fixed reason; the endpoint only as a label known independently of the traffic
 * (`known`: one its VM was declared to reach). Never the method, the target as sent, the address or a diagnostic.
 */
export function withheldProxyEntry(entry: ProxyLogEntry, known: (pet: string | undefined, target: Endpoint) => boolean): ProxyLogEntry {
  const utility = entry.subject?.kind === "agent" && entry.subject.house === UTILITY_SUBJECT;
  const parsed = utility ? parseTarget(entry.target) : undefined;
  const target = parsed && known(entry.pet, parsed) ? formatEndpoint(parsed) : utility ? "[an undeclared host]" : "[a request from an unidentified caller]";
  if (entry.kind === "request") return { ...entry, method: "REQUEST", target, reason: undefined };
  const reason = entry.verdict === "ALLOW" ? undefined : utility ? (entry.policy ? "not one of its declared hosts" : "refused") : "unidentified caller";
  return { ...entry, method: "CONNECT", target, address: undefined, reason };
}

/**
 * Whether sign-in VM `pet`'s refusal of `target` is one its own source declared harmless (`vmExpectedMisses`): by the
 * VM's identity (`sourceOf`, the source that opened it), never any source's list; a VM with no source known has none.
 */
export function expectedMissOf(sourceOf: (pet: string) => string | undefined, sources: readonly Pick<CredentialSource, "id" | "vmExpectedMisses">[]) {
  return (pet: string | undefined, target: Endpoint): boolean => {
    const id = pet === undefined ? undefined : sourceOf(pet);
    const source = id === undefined ? undefined : sources.find((each) => each.id === id);
    return (source?.vmExpectedMisses ?? []).some((each) => sameEndpoint(each, target));
  };
}

/**
 * Where an entry of the gateway's log goes. A sign-in VM's and an unidentified caller's are first cut to what may be
 * shown (`withheldProxyEntry`). A scout's traffic is told to its run (`fact`) alone: the event log gets only that it went
 * out, never where (its host, the address it went to) or why. Anyone else's goes to the log through the folding of
 * repeated denies (`fold`).
 */
export function routeProxyLog(raw: ProxyLogEntry, to: { fact: (house: string, pet: string, target: string, outcome: string) => void; append: (event: HouseholdEvent) => void; fold: (entry: ProxyLogEntry) => void; known?: (pet: string | undefined, target: Endpoint) => boolean; expected?: (pet: string | undefined, target: Endpoint) => boolean; audit?: (target: string, pet: string | undefined) => void }): void {
  const untrusted = !raw.subject || (raw.subject.kind === "agent" && raw.subject.house === UTILITY_SUBJECT);
  // A sign-in VM's refusal of a lookup it is known to try and not need (`vmExpectedMisses`): an audit line, no warning.
  if (untrusted && raw.subject && raw.kind === "connect" && raw.verdict === "DENY" && raw.policy) {
    const target = parseTarget(raw.target);
    if (target && to.expected?.(raw.pet, target) && to.audit) return to.audit(formatEndpoint(target), raw.pet);
  }
  const entry = untrusted ? withheldProxyEntry(raw, to.known ?? (() => false)) : raw;
  if (entry.subject?.kind !== "agent" || entry.subject.role !== "scout") return to.fold(entry);
  to.fact(entry.subject.house, entry.pet!, entry.target, entry.kind === "connect" ? entry.verdict : String(entry.status));
  const where = { target: "[scout network activity]", reason: undefined };
  to.append(entry.kind === "connect" ? { type: "proxy", ...entry, ...where, address: undefined } : { type: "proxy", ...entry, ...where });
}

/**
 * A sign-in VM's known, harmless refusal of `target`, said once per VM and host (`said`): a renewal's VM tries it
 * several times, and one line says it.
 */
export function expectedMissLine(said: OncePerVm, info: (text: string) => void) {
  return (target: string, pet: string | undefined): void => {
    if (said.first(pet, target)) info(`a sign-in VM was refused ${target}, as expected: its work needs only its declared hosts`);
  };
}

/** The daemon's msb pin, when it has one. */
/** Whether the homes from before owners were recorded were attributed (`ownLegacyHomes`): "done" once. */
const ATTRIBUTED_KEY = "homes.attributed.v1";

const msbPin = (env: Readonly<Record<string, string>>, identities: FolderIdentities | null, executable: string | undefined, reach: MsbReach | undefined) =>
  (env.MSB_HOME && env.MSB_CONFIG_PATH && identities && executable && reach ? { MSB_HOME: env.MSB_HOME, MSB_CONFIG_PATH: env.MSB_CONFIG_PATH, identities, executable, reach } : undefined);

export async function startDaemon(deps: DaemonDeps) {
  // What a start registers on what outlives it (its config's creation check): taken back when the start fails.
  const undo: (() => void)[] = [];
  try {
    return await startDaemonWith(deps, undo);
  } catch (error) {
    for (const each of undo) { try { each(); } catch { /* best effort: the start's own error is what is said */ } }
    throw error;
  }
}

async function startDaemonWith(deps: DaemonDeps, undo: (() => void)[]) {
  const { paths, config, network, pets, events, messages, records, history, openChannels } = deps;
  /** The harnesses known now: core's and those of the plugins on (attached to the plugin host below), read live. */
  const harnessRegistry = deps.harnesses ?? new HarnessRegistry(deps.agents, deps.plugins?.bundled ?? bundledPlugins());
  const agents: Agents = harnessRegistry.agents;
  /** The kinds and platforms known now: core's and those the plugins on describe (attached to the plugin host below). */
  const channelRegistry = deps.channels ?? new ChannelRegistry(deps.channelChecks);
  /**
   * Who has lost access now (`Revocations`): every point that admits an agent's request checks it. The gateway's own,
   * one and the same: a gateway checking another set would admit what the daemon revokes.
   */
  const { revocations } = deps;
  // Required at the boundary: a gateway with no gate, or another set, would admit what the daemon revokes.
  if (network.gate !== revocations) throw new Error(network.gate ? "the gateway checks another revocation set than the daemon's" : "the gateway checks no revocation set: give it the daemon's");
  // The database's schema migrated when it opened; the config's and the records' go here, in their order.
  // This install's own key: what is noted of a credential or a URL (times, provenance, a rename's plan) is keyed with it.
  const credentialKey = installKey(installKeyFile(paths.stateDir));
  // Before anything is restored or delivered: what inboxes kept before an upgrade is suppressed first (state migration 12).
  await migrateHousehold({ config, records, key: credentialKey, log: (text) => events.info(text) });
  // Not while microsandbox's storage moved (or had no baseline): those would run msb. Doctor and reloads say why.
  // The VMs as they are now. A listing that fails does not stop the start: what needs it waits (the homes' attribution,
  // the sideworkers' recovery), told to the owner, and each reload lists them again.
  let startListed = false;
  if (!pets.storageMoved()) {
    try {
      await pets.refreshResources();
      startListed = true;
    } catch (error) {
      const why = (() => { try { return redactSecrets(error instanceof Error ? error.message : describeError(error), []); } catch { return "[details withheld: they could not be redacted]"; } })();
      events.error(`the VMs could not be listed at the start (${why}); Household starts all the same and lists them again at each reload`);
    }
    await pets.removeUtilities().catch(() => {}); // a crash's leftover sign-in VMs
  }
  let state: StatusReport["state"] = "starting";
  let timezone = householdTimezone();
  let placed: PlacedPet[] = [];
  /**
   * The agents of the config that cannot run now, each with what it needs (`placeEffective`, `readiness`): stopped, with
   * their data, session and queue kept (their mailboxes paused, `Delivery.hold`), until a reload places them again.
   */
  let unavailable: UnplacedPet[] = [];
  /** The bots running on their last working model or reasoning effort, each with the config's problem. */
  let onLast: UnplacedPet[] = [];
  /**
   * The bots the last reload kept as they are, what they run on not working (`Effective.kept`, p6-design.md §2.10): each
   * on its last committed placement, its delivery held, no lifecycle call; once it works again, looked at before
   * anything is typed (`Delivery.probeFirst`).
   */
  let keptNow: KeptPet[] = [];
  /** The kept bots whose chat was told so, once each time they are kept. */
  let keptTold = new Set<string>();
  /**
   * Each installed harness's plugin as the last reload found it: off or not (on, working or failed). A reload finding it
   * off where the one before found it not tells its bots, once, then and only then (p6-design.md §4.9); the first reload
   * of a run only notes what it finds, so a start that finds it off tells none.
   */
  let harnessOffWas: Map<string, boolean> | undefined;
  /**
   * Each sign-in source (by id) as the last reload found it, off or not, the first reload's noted silently; and, for
   * one seen turned off in this run and off since, the bots told so this time, by name and incarnation: each bot that
   * depends on it is told once per turn-off, one placed later (or made again under a deleted one's name) included,
   * never twice; turned on, forgotten (§4.9).
   */
  let sourceOffWas: Map<string, boolean> | undefined;
  const toldSourceOff = new Map<string, Set<string>>();
  /**
   * The workspaces whose config as written cannot apply (an owner its platform cannot have, more than its budget), by
   * name, with why, as the last reload held them: paused, on every reload until fixed, through the unavailable path.
   * Its agents are unavailable (`needs: "workspace"`): stopped and kept, mailboxes paused, no token, key or caller
   * entry. Its channels and inboxes are not opened, its network allows nothing, and no scout or sideworker is admitted
   * in it (`pausedReason`). Its grants, requests, bindings, last places and queues stay.
   */
  let heldHouses = new Map<string, string>();
  /** How many times a reload has read the config: a reload queued before the last read may have read an older one. */
  let readCount = 0;
  /** The digest of the config the last reload failed on or stopped early for; none once one completes. */
  let failedOn: string | undefined;
  /** The config as last read (a reload, a grant or secret update): its secrets are masked in logs, applied or not. */
  let lastRead: Household | undefined;
  /**
   * What each incarnation last ran on, as a launch of it took effect (`PetPlane.onLaunched`): the one model and effort
   * a typo may fall back to. In memory only, so a restart forgets it; dropped with the incarnation's deletion.
   */
  const lastGood = new Map<string, LastGood>();
  /** What the agent of the name, as it lives now, last ran on (`lastGood`); none for one with no incarnation (a scout run). */
  const lastOf = (house: string, pet: string): LastGood | undefined => {
    const own = records.incarnations.current(house, pet);
    return own ? lastGood.get(own.id) : undefined;
  };
  /**
   * Why the workspace's config `house` (as written, read with the rest of `household`) cannot apply, from that config
   * alone: an owner its platform cannot have, its enabled bots past its budget (`budgetProblems`, the rule saving
   * refuses by too), what else keeps it from applying though the config reads (`workspaceProblems`: a channel's fields
   * its kind refuses, a channel's bots, a volume, a capability or scout blueprint, two secrets on one variable; each by
   * its place, never a value). Nothing of the runtime counts, so nothing a bot does (a sideworker it spawns) pauses its
   * workspace. Undefined when it can apply.
   */
  const workspaceVerdict = (house: House, household: Pick<Household, "houses">): string | undefined => {
    const own = pausedBy(household).filter((problem) => problem.house === house.name).map(({ reason }) => reason);
    const problems = [...workspaceOwnerProblems(channelRegistry.platforms(), house), ...budgetProblems(house), ...new Set(own)];
    return problems.length ? problems.join("; ") : undefined;
  };
  /**
   * `workspaceProblems` of the config `household`, each the problem of the workspace it pauses: a bot two workspaces'
   * channels give pauses the one that is not running it now (as last applied, not paused), the later one in the file
   * when neither or both are, so a hand edit that gives a running bot to another workspace never stops it.
   */
  const pausedBy = (household: Pick<Household, "houses">) => workspaceProblems(household.houses, channelRegistry.kinds(), messengerBots(channelRegistry)).map((problem) => {
    if (!problem.shared || problem.channel === undefined) return problem;
    const token = household.houses.find(({ name }) => name === problem.house)?.channels[problem.channel]?.token;
    const runs = (house: string) => !heldHouses.has(house) && !!appliedHousehold?.houses.find(({ name }) => name === house)?.channels.some((channel) => !channel.unavailable && channel.token === token);
    return runs(problem.house) && !runs(problem.shared.house) ? { ...problem, house: problem.shared.house, reason: problem.shared.reason } : problem;
  });
  /**
   * Why the workspace is paused, or would be by its config `house` as just read (in `household`); changes nothing
   * (what prunes asks it, a reload's own work included).
   */
  const pausedNow = (...asked: [string] | [House, Pick<Household, "houses">]): string | undefined =>
    asked.length === 1 ? heldHouses.get(asked[0]) : heldHouses.get(asked[0].name) ?? workspaceVerdict(asked[0], asked[1]);
  /**
   * `pausedNow`, for a reader outside the reload (an approval, a grant or secret update, an admission, the scout timer):
   * one that finds a config that would pause the workspace refuses its own action (fails closed) and queues a reload,
   * which alone pauses it. Only the reload changes what is paused: on its queue, nothing races it.
   */
  const pausedReason = (...asked: [string] | [House, Pick<Household, "houses">]): string | undefined => {
    const [house] = asked;
    const reason = pausedNow(...asked);
    if (reason !== undefined && typeof house !== "string" && !heldHouses.has(house.name)) askReload();
    return reason;
  };
  /**
   * Pauses the workspaces `reasons` (by name, with why), in the reload that decides it, the moment it does, as B9 drops
   * an agent found unready: listed paused, their placed agents held (mailboxes paused), listed unavailable
   * (`needs: "workspace"`) and stripped of their access before anything is published: revoked, tokens, keys, caller
   * entries and connector callers gone, VMs stopped and kept (`dropAccess`). Never rolled back: only a reload that
   * finds the workspace's config fixed lets it go.
   */
  const pauseWorkspaces = (reasons: ReadonlyMap<string, string>): Promise<void>[] => {
    for (const [house, reason] of reasons) heldHouses.set(house, reason);
    const gone = placed.filter((pet) => reasons.has(pet.house)).map(({ house, pet }) => ({ house, pet }));
    // Held at once (nothing more goes out); what is being typed to them settles on its own, and the caller waits for it
    // before any mailbox may change.
    // Fenced at once too: no answer of its owner's (a dialog's card, a stop) reaches its VM from now (`Delivery.fenced`).
    const holds = gone.map(({ house, pet }) => delivery.hold(house, pet, PAUSED_FENCE).catch(() => {}));
    const off = (house: string) => unavailableState("workspace", reasons.get(house)!);
    unavailable = [...unavailable.map((each) => (reasons.has(each.house) ? { ...each, state: off(each.house) } : each)), ...gone.map(({ house, pet }): UnplacedPet => ({ house, pet, state: off(house) }))];
    if (gone.length) dropAccess(gone, false, false);
    return holds;
  };
  /** The workspaces with only the agents that may act now: what is unplaced (`list`) taken out. */
  const withoutUnplaced = (houses: House[], list: readonly { house: string; pet: string }[]): House[] =>
    houses.map((house) => withoutPets(house, new Set(list.filter((each) => each.house === house.name).map((each) => each.pet))));
  /** The configured agent's own harness adapter, if this build has it: what its paused mailbox is made on. */
  const agentNamed = (household: Household, house: string, pet: string): AgentAdapter | undefined => {
    const configured = household.houses.find((each) => each.name === house)?.pets.find((each) => each.name === pet);
    return configured ? agents.get(configured.agent ?? DEFAULT_AGENT) : undefined;
  };
  /** How the owner names an agent of the config: a bot, a sideworker or a scout. */
  const roleWord = (household: Household, house: string, pet: string): string => {
    const configured = household.houses.find((each) => each.name === house)?.pets.find((each) => each.name === pet);
    return configured ? roleOf(configured) : "bot";
  };
  let monitoring: Monitoring | undefined;
  // What a bot may be told of a failure, and the owner's log of the rest: every secret Household holds or has seen taken out.
  /** Every secret saved in the config, whether published or not: what logs and errors mask. */
  /** The plugins' inbox source kinds' descriptions (their credential paths), once their host exists below. */
  let describeInboxKind: (kind: string) => InboxSecretPaths | undefined = () => undefined;
  const savedSecrets = () => [...appliedHousehold ? householdSecrets(appliedHousehold, channelRegistry.kinds(), describeInboxKind) : [], ...lastRead ? householdSecrets(lastRead, channelRegistry.kinds(), describeInboxKind) : []];
  /**
   * Every secret value seen since the start (bounded): the config's as each one is read or applied, the sign-ins' tokens
   * as their keepers publish them, the bots' relay tokens at each publication and before a revocation, scout runs' as
   * they end, and whatever was current at each line. What the owner's log takes out still once it rotated or went.
   */
  const secretsSeen = secretMemory();
  /** Never the reload's failure: the log's memory of the config's secrets. */
  const seeConfig = (household: Household) => { try { secretsSeen.remember(householdSecrets(household, channelRegistry.kinds(), describeInboxKind)); } catch { /* read again at each line */ } };
  const seePetTokens = () => { try { secretsSeen.remember(deps.petTokens?.() ?? []); } catch { /* read again at each line */ } };
  /** The connectors' own (`Connector.secretValues`), once they exist below. */
  let connectorSecrets: () => string[] = () => [];
  /**
   * What the plugins marked for redaction (`ctx.secrets.mark`, their host environment values) taken out of a text, once
   * their host exists below: one cached redactor of theirs (`PluginHost.redactMarked`), applied by the event log to every
   * line it writes, never rebuilt per line, and kept apart from the log's own memory, which they never crowd out.
   */
  let pluginRedact: (text: string) => string = (text) => text;
  /**
   * What the owner's log redacts a failure with: every secret Household holds now (the config's, the live sign-in tokens,
   * the values credential sources keep, the connectors', every scout run's, the bots' relay tokens) and every one it has
   * seen since the start. Throws when one of them cannot be read.
   */
  const loggedSecrets = () => secretsSeen.with([
    ...savedSecrets(), ...liveSubscriptionTokens(), ...liveSourceValues(), ...connectorSecrets(), ...scouts.allSecretValues(), ...deps.petTokens?.() ?? [],
  ]);
  const failures = failureLog((text) => events.error(text), () => loggedSecrets());
  /**
   * An error's words as the log may keep them: every secret held or seen (`loggedSecrets`), `more` (a connector's own),
   * and every credential shape out, at the first write. Never throws: when what to redact cannot be read, the words are
   * withheld, and the line says the error's kind and, when what failed says it (a `HouseholdError`), why.
   */
  const loggable = (error: unknown, more: () => readonly string[] = () => []) => {
    // The plugins' marks too (their cached redactor): this text reaches the owner without the event log's own pass.
    try { return pluginRedact(redactSecrets(error instanceof Error ? error.message : describeError(error), [...loggedSecrets(), ...more()])); }
    catch (why) { return withheldDetails(error, why); }
  };
  /** Logs a failure on its way up: whatever happens to the log line, the failure itself goes on unchanged. */
  const logFailure = (text: () => string) => { try { events.error(text()); } catch { /* the caller rethrows the failure itself */ } };
  const botError = botErrors(failures);
  // What is to be deleted, kept across restarts: a reload removes these VMs and disks, and stops and keeps any other VM
  // it no longer places.
  const deletions = new Deletions(records);
  const homeArchive = deps.homeArchive ?? new HomeArchive(homesRoot(paths)); // home-paths: the archive of homes: deletions and the attribution, on the reload queue
  /** Whether an agent is active (`activity`): every way in to it checks this. */
  const active = activity(records.incarnations, deletions);
  /**
   * One lock per bot home: what writes into a home (through `homeAccess`) and a deletion's moving of it take turns.
   * Every write into a bot's home goes through a handle bound to its incarnation as the operation began (app/homes.ts),
   * checked again under the lock: that one, active, and the home's owner (claimed if it has none and the homes from
   * before owners were recorded are attributed); else nothing is written.
   */
  const homeLocks = new HomeLocks();
  /**
   * A deferred action for a bot (an owner's card, a queued step) bound to the bot as it was asked (D-39): its
   * incarnation taken now; `valid()` says, when it runs, whether that one is still the name's and active. A name that
   * never had one (a scout run's id) is its own.
   */
  const bindTo = (house: string, pet: string) => {
    const id = records.incarnations.current(house, pet)?.id;
    return { id, valid: () => (id === undefined ? records.incarnations.last(house, pet) === undefined : records.incarnations.current(house, pet)?.id === id && active.name(house, pet)) };
  };

  const homeAccess = new HomeAccess(homeLocks, (house, pet) => records.incarnations.current(house, pet)?.id, async (house, pet, admitted) => {
    const incarnations = records.incarnations;
    if (incarnations.current(house, pet)?.id !== admitted) throw homeGone();
    if (!active.name(house, pet)) throw new StaleRemovalError(`the earlier deletion of ${house}/${pet} is still being carried out: its files are not editable until it is done (\`house kept\` shows how it goes)`);
    // Only its own home: none is made or written for a bot with no identity yet, nor one that is another's.
    if (!admitted) throw new StaleRemovalError(`${house}/${pet} has not started (house doctor says why): its files are not editable until it has`);
    // Before the homes from before owners were recorded are attributed: only its own (recorded so), or the home of a
    // bot this daemon placed that runs on it (its own VM: continuity); no other is written.
    if (!attributed && incarnations.owner(house, pet) !== admitted && !(placedOnce.has(`${house}/${pet}`) && ownBotVm(house, pet))) {
      throw new StaleRemovalError(`the home of ${house}/${pet} waits until Household has attributed the old home folders (it retries at each reload): it is not written meanwhile`);
    }
    if (attributed && incarnations.owner(house, pet) !== admitted) {
      if (await homeOfAnother(house, pet) || incarnations.claim(house, pet, admitted) !== admitted) throw new StaleRemovalError(`the home folder ${homeArchive.home(homeVolume(house, pet))} is not known to be ${house}/${pet}'s: it is not edited (house doctor says more)`); // home-paths: names a home to the owner
    }
  }, (house, name) => records.incarnations.owner(house, name));
  /** Deleted bots' home folders set aside that could not be removed yet, as the last sweep left them (house doctor). */
  let homeLeftovers: string[] = [];
  /**
   * Homes from before owners were recorded that the conservative rule left in place (`ownLegacyHomes`: a running VM
   * uses one, or it cannot be moved), as last looked at: never taken by a deletion, never adopted by a placement (no
   * agent of the name is placed meanwhile); looked at again at each reload.
   */
  let unresolvedHomes: (HomeName & { why: string })[] = [];
  /**
   * Whether the homes from before owners were recorded were attributed (D-38), recorded once a pass completed with a
   * fresh VM inventory. Until then each reload runs the pass again, and nothing is archived, adopted or refused for
   * whose a home is: the bots run as they did before the upgrade.
   */
  let attributed = records.get(ATTRIBUTED_KEY) === "done";
  /** Whether the name was ever a sideworker's: a record, `used-by` or `used-names`, a `sideworker/…` placement. */
  const sideworkerHistory = (house: string, name: string): boolean => {
    const workers = records.agentRecords.list("sideworker");
    const usedBy = JSON.parse(records.get(`${SIDEWORKER_STATE_KEY}.used-by`) ?? "{}") as Record<string, string>;
    const usedNames = JSON.parse(records.get(`${SIDEWORKER_STATE_KEY}.used-names`) ?? "[]") as string[];
    return workers.some((worker) => worker.house === house && worker.name === name) || usedBy[`${house}/${name}`] !== undefined || usedNames.includes(`${house}/${name}`)
      || (records.get(`agents.last-placement.${JSON.stringify([house, name])}`) ?? "").startsWith("sideworker/");
  };
  /**
   * Whether the VM under the name is this bot's own (continuity before the homes are attributed): this Household's,
   * placed as a bot (or, from before placements were recorded, under a name that was never a sideworker's). A former
   * sideworker's VM is not.
   */
  const ownBotVm = (house: string, name: string): boolean => {
    const vm = pets.vmOf(house, name);
    return !!vm && (vm.placement === "bot" || (vm.placement === undefined && !sideworkerHistory(house, name)));
  };
  /** The agents this daemon placed at least once (`house/name`): before the attribution, those go on as they were. */
  const placedOnce = new Set<string>();
  const attributionDone = () => { records.set(ATTRIBUTED_KEY, "done"); attributed = true; };
  /**
   * Each home with no recorded owner gets one by the conservative rule (D-38), after a VM inventory read just before;
   * every other one is archived, nothing deleted. Once that pass is done, a home it left is only archived when it can
   * be. Not while microsandbox's storage moved (no VM can be listed then), nor with no VM listing.
   */
  const ownHomes = async () => {
    if (pets.storageMoved()) return;
    try {
      const homes = await homeArchive.homes();
      if (!homes.length) { unresolvedHomes = []; if (!attributed) attributionDone(); return; }
      const household = await config.load();
      try { await pets.inventory(); } catch (error) {
        // Redacted with the config just read (this runs before any config is applied): never withheld whole.
        const why = (() => { try { return redactSecrets(error instanceof Error ? error.message : describeError(error), householdSecrets(household, channelRegistry.kinds())); } catch { return "[details withheld: they could not be redacted]"; } })();
        logFailure(() => `the bots' home folders from before this version are not looked at yet: the VMs could not be listed (${why}); Household tries again at the next reload, and nothing is archived or refused meanwhile`);
        return;
      }
      const workers = records.agentRecords.list("sideworker");
      const usedBy = JSON.parse(records.get(`${SIDEWORKER_STATE_KEY}.used-by`) ?? "{}") as Record<string, string>;
      const usedNames = new Set(JSON.parse(records.get(`${SIDEWORKER_STATE_KEY}.used-names`) ?? "[]") as string[]);
      const recorded = (house: string, name: string) => workers.some((worker) => worker.house === house && worker.name === name);
      unresolvedHomes = await ownLegacyHomes(homes, {
        incarnations: records.incarnations,
        configuredBot: (house, name) => household.houses.some((each) => each.name === house && each.pets.some((pet) => pet.name === name && roleOf(pet) === "bot")),
        runningSideworker: recorded,
        sideworkerHistory: (house, name) => recorded(house, name) || usedBy[`${house}/${name}`] !== undefined || usedNames.has(`${house}/${name}`)
          || (records.get(`agents.last-placement.${JSON.stringify([house, name])}`) ?? "").startsWith("sideworker/"),
        vm: (house, name) => {
          const found = pets.vmOf(house, name);
          return found ? { bot: found.placement === undefined || found.placement === "bot" } : undefined;
        },
        // Any VM under the name, whatever its state (running, paused, created, its job ended), or one of its sideworkers'.
        mounted: (house, name) => pets.vmOf(house, name) !== undefined
          || pets.vmsOf(house).some((each) => pets.vmOf(house, each)?.placement === placementOf({ role: "sideworker", parent: name }))
          || workers.some((worker) => worker.house === house && worker.parent === name && pets.vmOf(house, worker.name) !== undefined),
        archive: async (house, name) => {
          const volume = homeVolume(house, name); // home-paths: archives an old home at the attribution, on the reload queue
          const refusal = await homeArchive.refusal(house, [volume], "keep");
          if (refusal) throw new HouseholdError(refusal);
          const into = await homeArchive.freeArchive(house, `legacy-${name}`, Date.now());
          await homeArchive.keep(volume, into);
          events.info(`workspace ${house}: the home folder of ${name}, from before this version and not known to be any bot's, is archived in ${homeArchive.where(into)}; nothing was deleted`);
        },
      }, !attributed);
      if (!attributed) attributionDone();
    } catch (error) {
      // Every credential shape redacted (this may run before any config is applied): never withheld whole.
      const why = (() => { try { return redactSecrets(error instanceof Error ? error.message : describeError(error), []); } catch { return "[details withheld: they could not be redacted]"; } })();
      logFailure(() => `the bots' home folders could not be looked at (${why}); Household tries again at the next reload`);
    }
  };
  await ownHomes();
  const unreadableDeletions = deletions.unreadable();
  if (unreadableDeletions.broken) events.error("the records of what to delete cannot be read: nothing is deleted, and no bot is removed, until they are looked at (house doctor)");
  else if (unreadableDeletions.entries) events.error(`${unreadableDeletions.entries} record(s) of what to delete cannot be read: kept as they are, and nothing is deleted for them`);
  /**
   * What runs in each workspace besides its configured bots: its sideworkers and scout runs (the agents' records) and
   * its bots' VMs as they run. The one function every budget reads (`ConfigStore`'s is given the same, as it is made).
   */
  const allocationsOf = agentAllocations(records.agentRecords, (house) => pets.resourceAllocations(house));
  /**
   * A helper's own end asks to delete its VM: the one under its name now, if it was launched for this helper (or before
   * placements were recorded); another's (a bot that took the name) is never asked.
   */
  const discardVm = (house: string, pet: string, reason: DeletionReason & DeletionRole, placement: string, parent: string) => {
    const found = pets.vmOf(house, pet);
    if (!found) return;
    if (found.placement !== undefined && found.placement !== placement) {
      events.error(`${reason} ${house}/${pet}: the VM under its name was launched for ${found.placement}, not for it; it is not deleted`);
      return;
    }
    // Never a helper's own failure (a restart's included): its VM is stopped and kept instead, listed to delete.
    try {
      // Its own removal, or its bot's, waits for the owner's confirmation: it waits with it (stopped, kept, no token),
      // and goes only once the owner confirms; no cleanup of its own overrides that.
      if (deletions.waiting(house, pet)) return;
      if (deletions.waiting(house, parent)) {
        deletions.hold(house, pet, reason, reason, found.vm, parent, `its bot ${parent}'s removal waits for your confirmation: it goes with it`);
        return;
      }
      deletions.request(house, pet, reason, reason, found.vm);
    }
    catch (error) { logFailure(() => `${reason} ${house}/${pet}: its VM's deletion could not be recorded, so it is kept: ${loggable(error)}`); }
  };
  // Startup recovery of sideworker identities (`recoverSideworkers`), once the VMs are listed. Only with the VMs
  // listed: one listing that failed at the start makes it wait for the first reload whose works.
  /** The backup's holds (app/backup-holds.ts), made once delivery is: what a copy holds, gates and lapses. */
  let holds: BackupHolds | undefined;
  /** The reload a hold asked for, until it read the config (`askReload`'s way, without `unlessFailed`). */
  let afterHold: { reads: number } | undefined;
  const { sideworkers, recover: recoverSideworkers } = wireSideworkers({
    deps, allocations: allocationsOf, homeAccess, deletions, active, botErrors: botError, discardVm,
    backupHeld: (house, parent) => holds?.blocksSpawn(house, parent) ?? false,
    paused: (house, household) => pausedReason(house, household), frozen: (house, household) => pausedNow(house, household) !== undefined,
    enqueue: (job) => enqueue(job), reload: () => applyConfig(),
    homeExists: (house, name) => homeArchive.exists(homeVolume(house, name)), // home-paths: looks whether a home is there
    placed: () => placed, unavailable: () => unavailable,
    chat: () => chat, houseMessages: () => houseMessages, delivery: () => delivery,
  });
  let recoveryPending = true;
  if (!pets.storageMoved() && startListed) { recoverSideworkers(); recoveryPending = false; }
  /**
   * Whose memory a placed agent uses: its parent's for one placed as a helper that shares it, its own otherwise. From
   * its placement, never from the helper services' records: a bot is never handed a helper's parent's memory.
   */
  const memoryOwner = (house: string, pet: string): string => memoryOwnerIn(placed, house, pet);
  /**
   * The placement each name last had (`placementOf`), kept across restarts: whose the things found by that name alone
   * are (a chat thread), once its agent is gone. Written as the gateway's tokens are published.
   */
  const lastPlacementKey = (house: string, pet: string) => `agents.last-placement.${JSON.stringify([house, pet])}`;
  const lastPlacement = (house: string, pet: string): string | undefined => records.get(lastPlacementKey(house, pet)) || undefined;
  const notePlacements = (wanted: readonly PlacedPet[]) => {
    for (const pet of wanted) {
      if (wanted.filter(each => each.house === pet.house && each.pet === pet.pet).length !== 1) continue;
      const placement = placementOf(profileOf(pet));
      if (lastPlacement(pet.house, pet.pet) !== placement) records.set(lastPlacementKey(pet.house, pet.pet), placement);
    }
  };
  const inboxes = new PetInboxFiles(homesRoot(paths)); // home-paths: the stores' folder: they write only through handles
  // The sign-ins' live tokens the gateway puts in (`SourceValues.tokens`), once it exists below.
  let liveSubscriptionTokens: () => string[] = () => [];
  // The values plugins' credential sources keep for workspace secrets now (`SourceValues.values`), once it exists below.
  let liveSourceValues: () => string[] = () => [];
  /** The web chat's press key (`pressState`): this daemon's, made once at its start, never kept. */
  const chatStateKey = new Uint8Array(randomBytes(32));
  /** Starts a harness that stopped inside its running VM again (`HarnessWatch`); made once the services it asks are. */
  let harnessWatch: HarnessWatch | undefined;
  // Delivery reports to the chat, the chat queues through Delivery; the report only comes once both exist.
  /** Why inboxes are unavailable (their records could not be upgraded), as the database opened; none: usable. */
  const inboxesProblem = records.inboxesProblem();
  /**
   * The inboxes' origin as a reload turns their plugin on (P5.6 review H1): its release waits (`deferred`) while that
   * reload runs (`inReload`, from before the plugins are reconciled) until the reload's early pass has given Delivery the
   * new config's eligibility and withdrawn what it no longer has for its bots (paused, unsubscribed, quiet, removed, the
   * switch off): only then is anything held let go, and no event is typed by the config before. A reload that fails
   * before that keeps it held; the next one's early pass lets it go. At the start (no reload yet, no mailbox) it goes at once.
   * Checks wait with it (P5.6 re-check H1): the plugin's timer and the owner's Check now are refused by core's admission
   * (`HouseInboxes.gateChecks`) until that same early pass, so nothing is posted to a channel, delivered or advanced by the
   * config before; a reload that fails before it keeps them refused.
   */
  const inboxRelease = { inReload: false, deferred: false, kindsGated: false };
  /**
   * A provider of inbox source kinds came or went in a reload (P5.7 review H1, the same gate on the provider's side): the
   * checks of inboxes of its kinds are refused until that reload's early pass has given core the new inboxes (`openKinds`
   * there), so a provider that came on in the edit that pauses, unsubscribes or quiets one of its inboxes reads nothing by
   * the settings before; a reload that fails first keeps them refused, until one applies. Outside a reload (the start,
   * before any inbox is set) nothing waits.
   */
  const providersChanged = (kinds: readonly string[]) => {
    if (inboxRelease.inReload) {
      inboxRelease.kindsGated = true;
      houseInboxes.gateKinds(kinds, "The plugin that reads this inbox's source just came on or went: this inbox is checked once the settings being applied are in force; try again shortly");
    }
    // At once (the plugin's state is set, nothing awaited since its kinds went): a check reading through a provider that
    // went stops as an administrative stop, never counted as the source's failure (M2); the locks follow.
    houseInboxes.providersChanged();
  };
  /** A release a reload deferred: let go now, if the plugin that owns the origin still runs; its checks admitted again. */
  const releaseDeferredInbox = () => {
    if (!inboxRelease.deferred) return;
    inboxRelease.deferred = false;
    houseInboxes.gateChecks(undefined);
    if (!plugins.originActive("inbox")) return;
    delivery.releaseOrigin("inbox");
    queueMicrotask(() => houseInboxes.consumerChanged());
  };
  const delivery = new Delivery({
    events,
    execIn: (house, pet) => pets.exec(house, pet),
    store: messages,
    report: (update) => {
      scouts.activity(update);
      chat.onDelivery(update);
      if (update.kind === "delivered" && update.messages.some(message => message.origin === "chat")) sideworkers.humanMessage(update.house, update.pet);
    },
    askPerson: (house, pet, dialog, signal, limitMs) => askRedactedDialog(dialog, text => scouts.redact(house, pet, text), shown => chat.ask(house, pet, shown, signal, limitMs)),
    timezone: deps.householdClock ? () => timezone : undefined,
    // The context blocks, as a list: each plugin's on (memory's among them: its switch on in the workspace, read for the bot
    // whose data the agent uses: a sideworker's parent), then the house's scouts. Their revisions in one, so a change to
    // any sends them all again. None for a scout run (nor a probe: no bot of the config).
    memoryContext: (house, pet) => contextOf(house, pet),
    attachments: new AttachmentFetcher((house, place, attachment, signal) => chat.download(house, place, attachment, signal), inboxes, events, () => timezone, undefined, (house, pet) => {
      // A scout's home is in its run's storage, not among the pets' homes.
      const scout = placed.find(p => p.house === house && p.pet === pet)?.scout;
      return scout ? scoutInbox(scout) : undefined; // home-paths: a scout run's own storage, no bot's home
    }, botError, (house, pet) => homeAccess.capture(house, pet)),
    sanitizeEvent: (house, pet, event) => logSafeAgentEvent(event, text => scouts.redact(house, pet, text), () => [...savedSecrets(), ...scouts.secretValues(house, pet), ...liveSubscriptionTokens(), ...liveSourceValues()]),
    deliveryPolicy: (house, pet) => {
      const worker = sideworkers.worker(house, pet);
      // Checked again right before each submission: nothing goes to an agent being deleted.
      return { blocked: !!(worker?.starting || worker?.closing) || !active.name(house, pet), ...(worker ? { firstRef: sideworkerTaskRef(worker) } : {}) };
    },
    botErrors: botError,
    // Each mailbox is its incarnation's: an outcome that comes back after a deletion retired it settles nothing.
    incarnationOf: (house, pet) => records.incarnations.current(house, pet)?.id,
    // A refused message may be a harness gone from its VM: looked at now rather than at the next minute's look.
    refused: (house, pet) => harnessWatch?.nudge(house, pet),
    // An inbox event of an incarnation no longer live (its inbox removed or made again since) is never given again. While
    // inboxes are unavailable (their records not upgraded) none is judged: their events are held (below), never guessed at.
    generationGone: (house, message) => inboxesProblem === undefined
      && queuedInboxGone({ origin: message.origin, ref: message.ref, inboxGeneration: records.messageInboxGeneration(message.id) }, (inbox) => records.inboxGeneration(house, inbox)),
  });
  // Inboxes unavailable: what they queued for bots waits (held), neither given nor withdrawn, until they are again.
  if (inboxesProblem !== undefined) {
    delivery.holdOrigin("inbox");
    events.error(inboxesProblem);
  }
  /** Each workspace's shared skills' lock: the admin's writes take it, and so does a backup's copy of them. */
  const skillLocks = new HomeLocks();
  if (deps.backup) {
    const backup = deps.backup;
    holds = new BackupHolds({
      instance: pets.instance,
      folder: (target) => (target.kind === "home" ? homeFolderToRead(paths, target.house, target.name) : join(houseSkillsRoot(paths.stateDir), target.house)), // home-paths: read whole by a backup's copy
      agents: () => placed.map((each) => ({ house: each.house, pet: each.pet, ...(each.sideworker ? { parent: each.sideworker.parent } : {}), ...(each.scout ? { scout: true } : {}) })),
      parentOf: (house, pet) => sideworkers.worker(house, pet)?.parent,
      lock: (target, timeoutMs, signal) => (target.kind === "home" ? homeLocks.acquire(target.house, target.name, timeoutMs, signal) : skillLocks.acquire(target.house, SKILLS_LOCK, timeoutMs, signal)),
      lifecycle: { idle: (vm) => pets.lifecycleIdle(vm), epoch: (vm) => pets.lifecycleEpoch(vm) },
      ...(backup.freezes ? { freezes: backup.freezes } : {}),
      delivery,
      runtime: backup.runtime,
      mounts: () => backup.mounts(),
      freezer: new Freezer(paths.stateDir, backup.runtime, { freezer: "daemon" }),
      // The reload after a hold where something lapsed: what lapsed is placed now, whatever the last reload came to (a
      // lapse is no failure). One for many holds in a row: asked again only once a reload has read the config since.
      askReload: () => {
        if (afterHold && afterHold.reads === readCount) return;
        const mine = { reads: readCount };
        afterHold = mine;
        void reload().catch((error) => logFailure(() => `reload failed: ${loggable(error)}`)).finally(() => { if (afterHold === mine) afterHold = undefined; });
      },
      log: (line) => events.info(line),
    });
  }
  // A press on an approval's card that ended (decided in the admin…) is told so, whatever the messenger; one naming the
  // tag of a card whose post's answer was lost is taken on that card, when it is its current post's.
  const chat = new Chat(delivery, openChannels, events, new Dialogs(events), records, undefined, { commands: coreChatCommands(), endedCard: (house, channel, post) => approvalService.endedCard(house, channel, post), taggedCard: (house, channel, tag, post) => approvalService.pressTagged(house, channel, tag, post), cardNumbers: () => approvalService.highestCardNumber(), known: channelRegistry, tags: () => [...CORE_TAGS, ...plugins.contextTags()], redact: (text) => pluginRedact(redactSecrets(text, loggedSecrets())) });
  const houseMessages = new HouseMessages(house => {
    const configured = appliedHousehold?.houses.find(item => item.name === house);
    return configured?.pets.filter(pet=>roleOf(pet)!=="scout").map(pet => ({ name: pet.name, title: petDisplay(pet), parent: pet.sideworker?.parent, enabled: pet.enabled })) ?? [];
  }, delivery, (house, from, to, text) => chat.peerMessage(house, from, to, text));
  // "Scouts may use": the owner's record of the secrets a bot may name for a scout (in the database, never the config).
  const scoutAccess = new ScoutSecretAccess(records);
  // And on every config this daemon writes, as written, under its lock: a secret rebound and changed back between two
  // reloads is still void (the record never sees its old binding again as allowed).
  // A workspace deleted takes its record at once: one made again under its name before a reload starts with none.
  config.onWrite((household) => scoutAccess.follow(household.houses, records.keysWithPrefix(SCOUT_ACCESS_PREFIX)));
  // Routines (scouts phase 2): the owner's saved scout briefs and bots' drafts of them, in the database, bound to the
  // workspace's revision and to bots' incarnations (an enabled bot of the config as last read, active, a bot's own).
  const routines = new Routines({
    store: records, workspace: (house) => sourceAccounts.revision(house),
    incarnation: (house, pet) => {
      const configured = (lastRead ?? appliedHousehold)?.houses.find((each) => each.name === house)?.pets.find((each) => each.name === pet && each.enabled !== false);
      if (!configured || roleOf(configured) !== "bot" || !active.name(house, pet)) return undefined;
      const live = records.incarnations.current(house, pet);
      return live?.role === "bot" ? live.id : undefined;
    },
    // A bot turned off is the same bot: its incarnation as it is, whether on or off (a replacement has another).
    incarnationAny: (house, pet) => { const live = records.incarnations.current(house, pet); return live?.role === "bot" ? live.id : undefined; },
    configured: () => config.load(),
    title: (house, pet) => { const found = appliedHousehold?.houses.find((each) => each.name === house)?.pets.find((each) => each.name === pet); return found ? petDisplay(found) : pet; },
    // A Save card goes to the bot's private place only (its private chat, else the web chat): never a group.
    card: (house, pet, card, signal) => chat.ownerCard(house, pet, card, signal, undefined, undefined, chat.privateAdmission(house, pet)),
    tell: (house, to, text) => { if (active.name(house, to.name) && records.incarnations.current(house, to.name)?.id === to.incarnation) delivery.send(house, to.name, { origin: "internal", text }); },
    log: (text) => events.info(text),
  });
  // A workspace gone (or made again under its name) takes its routines and drafts with it, on every config written.
  config.onWrite((household) => routines.follow(household.houses));
  /** Whether a scout may be placed with `secret` now: the same question for a fresh, kept or refreshed placement. */
  const scoutMay = (house: string, secret: Secret) => scoutAccess.allowed(house, secret);
  // The release's scout image lock, read once (a checkout's placeholder pins none); one that can't be read pins none.
  const scoutImages = { lock: (() => { try { return builtScoutLock(); } catch { return { scoutLock: 1 as const, images: {} }; } })(), release: VERSION };
  // The standard scout images being made ready, off the reload queue, keyed by the image each run's card froze.
  const scoutReadiness = new ScoutImageReadiness();
  /** A workspace's scout harness as the config last applied (or read) names it: its adapter, or why there is none. */
  const scoutHarnessOf = (house: string, agent: ScoutAgent) => {
    const household = appliedHousehold ?? lastRead;
    if (!household) return { problem: "Household is not ready" };
    return agentOf(agents, { name: "scout", ...agent }, household.keys, house);
  };
  const { scouts } = wireScouts({
    deps, allocations: allocationsOf, paused: (house, household) => pausedReason(house, household), chat, delivery, homeAccess, inboxes, deletions, active,
    enqueue: (job) => enqueue(job), launch: () => applyConfig(), discardVm, lastPlacement,
    applied: () => appliedHousehold, placed: () => placed, unavailable: () => unavailable,
    secretsRetired: (values) => secretsSeen.remember(values),
    access: scoutAccess,
    routines, today: () => todayIn(timezoneNow(), Date.now()),
    // A workspace's scout harness as a run would be placed on it now (the config as last applied): its provider hosts,
    // each reaching public addresses only, and the image it boots (its harness's standard scout image).
    harness: (house, agent) => {
      const household = appliedHousehold ?? lastRead;
      if (!household) return { problem: "Household is not ready" };
      const found = agentOf(agents, { name: "scout", ...agent }, household.keys, house);
      if ("problem" in found) return { problem: found.problem };
      const providers = placedKeyUse(found.use, found.agent, found.settings, true).wire.map((wire) => ({ ...wire.target, reach: "public" as const }));
      return { label: found.agent.label, providers, image: scoutImageOf(found.agent.name, found.agent.label, scoutImages) };
    },
    // Its image as the runtime resolves it for the VM (once per process): what the card shows is what boots. A runtime
    // that can't say before it makes one: the release's lock, as above.
    image: async (house, agent) => {
      const found = scoutHarnessOf(house, agent);
      if ("problem" in found) return { problem: found.problem };
      return (await pets.scoutImage(found.agent.name, found.agent.imageContext, found.agent.label, VERSION)) ?? scoutImageOf(found.agent.name, found.agent.label, scoutImages);
    },
    // After Run, off the reload queue: the image its card froze, shared with every run (and prefetch) waiting for it; what
    // was made ready must be that very image (a pin by its digest, never one built here instead).
    imageReady: async (run, decision, signal) => {
      const found = scoutHarnessOf(run.house, decision.agent);
      if ("problem" in found) throw new HouseholdError(found.problem);
      const prepared = await scoutReadiness.ready(scoutImageKey(found.agent.name, decision.image), (own) => pets.prepareScoutImage(found.agent, own), signal);
      if (!sameScoutImage(decision.image, prepared, found.agent.name)) throw new HouseholdError("what was made ready is not the image its Run card approved");
      return prepared;
    },
    // Its send gate (app/delivery.ts): its task first, whatever was sent to it while it started after it.
    gate: (house, id) => delivery.gateSend(house, id),
    open: (house, id, text) => delivery.openSend(house, id, { origin: "internal", text }),
    drop: (house, id) => delivery.dropSend(house, id),
  });
  /**
   * Each scouts-on workspace's standard scout image made ready ahead of its first run (prefetch), off the reload queue:
   * keyed as a run's card would freeze it now, once per image while it is held (a run looks again anyway).
   */
  const prefetched = new Set<string>();
  const prefetchScoutImages = (houses: readonly House[]) => {
    for (const house of houses) {
      if (!houseFeatures(house).scouts || !house.scoutAgent) continue;
      const found = scoutHarnessOf(house.name, house.scoutAgent);
      if ("problem" in found) continue;
      void pets.scoutImage(found.agent.name, found.agent.imageContext, found.agent.label, VERSION).then((image) => {
        if (!image || "problem" in image) return;
        const key = scoutImageKey(found.agent.name, image);
        if (prefetched.has(key)) return;
        prefetched.add(key);
        scoutReadiness.prefetch(key, (own) => pets.prepareScoutImage(found.agent, own), (error) => {
          prefetched.delete(key);
          events.warn(`scouts: the ${image.label} could not be made ready ahead of a run (${loggable(error)}); a run tries again`);
        });
      }, () => {});
    }
  };
  // A permission withdrawn reaches the runs using it as it is written, never only at the next placement.
  scoutAccess.onWithdraw((house, name) => scouts.withdraw(house, name));
  // Earlier releases' scouts, inert: their names and counts for the owner, and the one-time notice.
  const oldScouts = new OldScouts({ store: records, skillFolders: () => legacySkillFolders(paths.stateDir), scoutsMayUse: (house, name) => { const secret = (lastRead ?? appliedHousehold)?.houses.find((each) => each.name === house)?.secrets?.find((each) => each.name === name); return !!secret && scoutAccess.allowed(house, secret); } });
  const histories = new History((house, pet) => chat.conversation(house, pet), records, history);
  // The credential sources (each harness's sign-ins), started once. A source that signs in or renews in a throwaway VM
  // boots one of its harness's image, reaching that source's sign-in hosts alone.
  const utilities = new Map<string, SubjectSpec & { subject: AgentSubject }>();
  /** The reload queue's jobs (`enqueue`), each under a record its code and what it starts carry. */
  const queueJobs = new QueueJobs();
  /** Household is stopping (`stop` began): a plugin's disable finishing then asks for no reload. */
  let stoppingNow = false;
  const bundledHere = deps.plugins?.bundled ?? bundledPlugins();
  /**
   * The image a source's sign-in VM boots (its `utility`): the bundled plugin's whose manifest provides its harness (in a
   * release the lock's, by name, lock first: its plugins have no folder; in a checkout its folder, contained), else
   * core's built-in adapter's (until its harness moves); never the live registry.
   */
  const utilityImageOf = (utility: SourceUtility, service: string): UtilityImage => {
    if (bundledHarnesses(bundledHere).some((harness) => harness.name === utility.image)) {
      const image = harnessImageOf(utility.image, bundledHere, bundledManifest, undefined, deps.plugins?.compiled);
      if ("problem" in image) throw new HouseholdError(`this Household has no image for ${service} sign-ins (${image.problem})`);
      return { name: utility.image, ...image, home: utility.home };
    }
    const core = deps.agents.get(utility.image);
    if (!core) throw new HouseholdError(`this Household has no image for ${service} sign-ins`);
    return { name: utility.image, ...(core.imageContext === undefined ? {} : { context: core.imageContext }), home: utility.home };
  };
  // Core's utility VMs (p6-design.md §4.4): every source's sign-in and renewal VMs, the built-in sources' and plugins'.
  const utilityVms = new UtilityVms({
    jobs: queueJobs,
    refused: (service) => {
      if (!appliedHousehold) return "Household is still starting: try again in a moment";
      if (appliedHousehold.houses.some((house) => house.name === UTILITY_SUBJECT)) return `a workspace is named '${UTILITY_SUBJECT}', which Household keeps for its own sign-in VMs: rename it to sign in to ${service}`;
      return undefined;
    },
    // Its VM's image is the bundled, locked one of its source's `utility`, whatever that harness's plugin's state: never
    // read from the live registry (p6-design.md A.3, D21).
    image: utilityImageOf,
    subjects: utilities,
    network: () => enqueue(async () => { if (appliedHousehold) await applyPlacement(appliedHousehold, placed); }),
    boot: (image, identity, env, options) => pets.runUtility(image, identity, env, options),
    remove: (pet) => pets.removeUtility(pet),
    log: (text) => events.info(text),
    warn: (text) => events.warn(text),
  });
  const launchSigninVm = (source: CredentialSource) => async (mode: SigninVmMode, progress?: (phase: SigninPhase) => void, signal?: AbortSignal): Promise<SigninVm> => {
    if (!source.utility) throw new HouseholdError(`this Household boots no VMs for ${source.service} sign-ins`);
    // A renewal's commands outlast a stop's cancel: once it has handed the refresh token in, its new tokens are the only
    // live ones until saved, and the stop waits for it (`stop`, below), whichever harness's source it is. Its phases go
    // to the sign-in's progress as they come, waiting for a place (`queued`) included.
    return utilityVms.open({
      source: source.id, service: source.service, utility: source.utility, hosts: source.vmHosts ?? [], purpose: mode, lasting: mode === "renew", ...(signal ? { signal } : {}),
      ...(progress ? { progress: (phase: UtilityPhase) => progress(phase) } : {}),
    });
  };
  // A name whose removed key's sign-in is still being deleted is refused to a source's sign-in (its start, and its save
  // under its own lock: p6-design.md §4.11; `keyDeletions` is made below, asked only later).
  // Key names fenced across sources (p68-design.md §3.1): a built-in source's start and save are refused while another
  // source's operation (or core's own) holds the name (A9); its own attempt's fence lets its own save through.
  const signinFences = new SigninFences();
  const sources = startCredentialSources(knownCredentialSources(), paths.configFile, (source) => ({
    keys: configKeys(config, { builtin: source.id }),
    removing: (name: string) => keyDeletions.refusal(name) ?? signinFences.foreignRefusal(name, source.id),
    log: (text: string) => events.warn(text),
    ...(source.vmHosts ? { launch: launchSigninVm(source) } : {}),
    // A key a sign-in saved takes effect.
    apply: async () => { await applyConfig(); },
  }));
  // The values credential sources keep (p4-design.md §5.2, p6-design.md §4.3): the sign-ins' tokens, each key to its own
  // source's keeper (in its VMs, or on the host), and the workspace secrets plugins' sources keep, staged for the
  // gateway, each redacted as it comes, a plugin's withdrawn at once when its run ends.
  // The binding of a source's secret (its workspace, account and secret as they are now: G1 v4.1), once the accounts'
  // frame exists below; until then none can be told, and none is served.
  let sourceBinding: (provider: { plugin: string; id: string }, house: string, secret: string, account: string) => string = () => { throw new HouseholdError("not ready"); };
  // Every workspace name's revision as the config was last applied (`reconcile`): a secret of a workspace made again
  // under its name is never merged into what its earlier namesake's bots still run with (`applySecrets`).
  let appliedRevisions = new Map<string, string>();
  // Every account's revision taken right before the config in force was read (`SourceAccounts.identities`): what any
  // placement reusing that read confirms its markers against (a reload or `applySecrets` gives its own read's).
  let appliedIdentities: ReadonlyMap<string, string> = new Map();
  let sourceIdentity: (provider: { plugin: string; id: string }, house: string, account: string) => string | undefined = () => undefined;
  const sourceValues = new SourceValues({
    directory: paths.gatewaySecretsDir,
    binding: (provider, house, secret, account) => sourceBinding(provider, house, secret, account),
    identity: (provider, house, account) => sourceIdentity(provider, house, account),
    sources: () => plugins.credentialSources(),
    log: { info: (text) => events.info(text), warn: (text) => events.warn(text), error: (text) => events.error(text) },
    mark: (plugin, slot, value, expiresAt) => plugins.markFor(plugin, slot, value, expiresAt),
    seen: (value) => secretsSeen.remember([value]),
    keySources: keeperSources(sources, deps.keepers),
    // The plugins' key-target sources (p6-design.md §4.3): their run's end reaches their keys (N3).
    pluginKeySources: () => plugins.keySources().filter((each) => !deps.keepers?.has(each.id)),
    // A stored source's values bound to its keys' lives and revisions (p68-design.md §3.7, A8).
    keyLives: { stored: (id) => !deps.keepers?.has(id) && pluginSignins.keyLives().stored(id), life: (id, key) => pluginSignins.keyLives().life(id, key), current: (id, key, life) => pluginSignins.keyLives().current(id, key, life), publishable: (id, key, life, rev) => pluginSignins.keyLives().publishable(id, key, life, rev), holds: (id, key, life, value) => pluginSignins.keyLives().holds(id, key, life, value), checking: (id, key) => pluginSignins.keyLives().checking(id, key) },
    // The queue's job a prepare runs in, if any: its sources are told once it has finished (`SourceOut.reloaded`).
    jobEnded: () => queueJobs.current()?.ended,
    // A token that goes or comes back after a commit: placement follows (`tokenChanged`, below).
    changed: (key, has) => tokenChanged(key, has),
  });
  liveSubscriptionTokens = () => sourceValues.tokens();
  liveSourceValues = () => sourceValues.values();
  // A full reload with retries (C4): a key saved, a name skipped by the lives' reconciliation.
  let reloadRetry: ReturnType<typeof setTimeout> | undefined;
  const reloadSoon = (attempt = 0): void => {
    if (reloadRetry !== undefined || stoppingNow) return;
    reloadRetry = setTimeout(() => {
      reloadRetry = undefined;
      void applyConfig().catch(() => reloadSoon(Math.min(attempt + 1, 6)));
    }, Math.min(60_000, 1000 * 2 ** attempt));
    reloadRetry.unref?.();
  };
  /** Ends every source's sign-ins under way. */
  const stopSignins = async () => { for (const { live } of sources) await live.stop?.(); };
  // Plugin key sources whose sign-ins core stores (p68-design.md §3, P6.8a): from the registry's shipped facts.
  const pluginSignins = new PluginSignins({
    stores: signinStoreDefs(deps.plugins?.legacy ?? LEGACY_GRANTS, dirname(paths.configFile), join),
    config: { addKey: (name, fields, options) => config.addKey(name, fields, options), withCurrent: (work) => config.withCurrent((household) => work(household)) as never, conclusiveKeys: () => config.conclusiveKeys() },
    keyNow: (key) => { try { return config.loadSync().keys.find((each) => each.name === key); } catch { return lastRead?.keys.find((each) => each.name === key); } },
    deletion: (key) => { const refused = keyDeletions.refusal(key); return refused === undefined ? "missing" : refused === stillRemovingWords(key) ? "there" : "unreadable"; },
    flow: (source) => plugins.signinFlow(source),
    secrets: () => sourceValues.tokens(),
    secret: (code) => { try { secretsSeen.remember([code]); } catch { /* redacted as far as it can be */ } },
    saved: async () => { await applyConfig().catch(() => reloadSoon()); },
    changed: (source, key) => sourceValues.rebind(source, key),
    log: { info: (text) => events.info(text), warn: (text) => events.warn(text) },
    ...(deps.signinSeam ? { seam: deps.signinSeam } : {}),
    prefixes: () => knownCredentialSources().map((source) => source.marker.prefix),
  }, signinFences);
  /**
   * A stored key's withheld state as the owner is told it: a pending candidate whose keeper gave up its checks (said
   * ended at the gateway) is `unconfirmed`, never "checks again" beside an ended key (M5): status, the key view and the
   * gateway agree.
   */
  const confirmedState = <W extends string | undefined>(withheld: W, key: string): W | "unconfirmed" => (withheld === "pending" && sourceValues.hasEnded(key) ? "unconfirmed" : withheld);
  // A removed key's sign-in, deleted with it (its renewal cut at once), outside the reload queue, under its source's own
  // lock, its pending record written with the removal (p6-design.md §4.11). The built-in sources are always on, each
  // deleting through its own `forget`.
  const keyDeletions = new KeyDeletions({
    records,
    sources: () => [...sources.map(({ source, live }) => ({
      id: source.id, names: (key: { provider: string; value: string }) => namesSource(source, key), on: () => true, root: credentialRoot(paths.configFile, source),
      ...(live.hold ? { hold: (key: string) => live.hold!(key) } : {}),
      ...(live.forget ? { forget: (key: string) => live.forget!(key) } : {}),
    })), ...pluginSignins.deletionSources()],
    // Only a read that can tell a key is gone decides a deletion (a missing, blank or unreachable file is tried again).
    keys: () => config.conclusiveKeys(),
    log: { info: (text) => events.info(text), warn: (text) => events.warn(text) },
    // A pending removal decided: whatever held its name for it lets go, and a reload republishes or mints (M4).
    decided: (key, outcome, source) => { removalDecided(key, outcome, source); },
  });
  // Names held for pending removals' decisions, each by the exact sources whose records hold it (M4, round 3 #2).
  const removalHolds = new RemovalHolds();
  const holdRemoval = (key: string, sources: readonly string[], done: (deleted: boolean) => void) => removalHolds.hold(key, sources, done);
  const removalDecided = (key: string, outcome: "kept" | "deleted", source: string) => {
    try { removalHolds.decided(key, outcome, source); } finally { reloadSoon(); }
  };
  // And to every key added to household.yaml, under its lock (a paste, a source's save, the setup's).
  // And to the name fences (p68-design.md §3.1): an add holds `adding` from its check under the lock to its outcome; a
  // sign-in commit's own add passes by its permit, a built-in source's save by its own attempt's fence.
  const unguardKeys = config.guardKeys((name, permit) => {
    const refused = keyDeletions.refusal(name);
    if (refused) return refused;
    const there = signinFences.of(name);
    const builtin = permit && typeof permit === "object" && "builtin" in permit ? (permit as { builtin: string }).builtin : undefined;
    if (there && builtin !== undefined && there.kind === "attempt" && there.source === builtin) return undefined;
    const fenced = signinFences.addRefusal(name, builtin === undefined ? (permit as FencePermit | undefined) : undefined);
    if (fenced) return fenced;
    if (there) return undefined; // a commit's own add, under its permit
    // A name whose plugin store still holds sign-in data (one pasted over, left by a crash): refused until it is removed
    // through the deletion path, so that data never becomes a key's again (H8).
    const leftover = pluginSignins.holdingNow(name);
    if (leftover) return leftover;
    const fence = signinFences.take(name, "adding");
    return "refused" in fence ? fence.refused : () => signinFences.release(fence);
  });
  // What each subscription key has left, read off the gateway; a used-up key's requests stop there (keys.<k>.allowOverage lets them go on).
  const allowances = new KeyAllowances(records, (text) => events.info(text));
  // When keys and secrets were added and replaced: the config keeps no times, so each reload notes what changed.
  const credentialTimes = new CredentialTimes(records, credentialKey, knownChannelKinds);
  const generatedTokens = new GeneratedTokens(records, credentialKey, knownChannelKinds);
  // Noted from every write of the config under its lock, and from the current config at each reload: never a snapshot.
  const credentials = reconcileCredentials(config, credentialTimes, generatedTokens);
  let appliedHousehold: Household | undefined;
  /** What of the config the last reload kept as written and does not use (`configWarnings`): each said once, as it becomes so. */
  let keptUnused: ReadonlySet<string> = new Set();
  // One reader per messenger bot (`BotReservations`), and what the config as last written gives a channel or an inbox
  // (`WrittenBots`): a list of a bot's groups or the setup's wait never gets the lock of a bot so given, and stops the
  // moment a config write gives it so (`followWrittenConfig`, whatever wrote it).
  const writtenBots = deps.writtenBots ?? new WrittenBots(channelRegistry);
  const reservations = deps.reservations ?? new BotReservations(undefined, (bot) => writtenBots.usedBy(bot));
  await followWrittenConfig(config, writtenBots, reservations).catch(() => undefined); // a config that cannot be read: the first reload says so
  /**
   * What the config as written gives a channel or an inbox, read under its lock (never a stale read: writes made under
   * it are told in order): `WrittenBots` set from it, and a reader for a while of such a bot stopped at once. For what
   * the daemon's own store did not write (the CLI's in-process edits, a hand edit), at every reload request.
   */
  const refreshWritten = () => config.withCurrent((household) => {
    writtenBots.set(household.houses);
    for (const bot of writtenBots.bots()) reservations.stopShort(bot, "a channel or inbox of this bot is in the config now");
  }).catch(() => undefined); // a config that cannot be read: the reload says so
  // The chats a bot sees, for the owner to pick a new channel's chat: what its open channels receive, else a short watch.
  const chatWatches = new ChatWatches({
    reservations,
    live: (house, bot) => chat.seenChats(house, bot),
    taken: (house) => appliedHousehold?.houses.find(({ name }) => name === house)?.channels.map(({ chat }) => chat) ?? [],
    owners: (house, platform) => appliedHousehold?.houses.find(({ name }) => name === house)?.people.owners.filter((owner) => owner.platform === platform).map(({ id }) => id) ?? [],
  });
  // The owner's approval cards (a connector's change, an email), each with its result written on it once over.
  const approvals = approvalCards(chat, () => timezone);
  /** The live incarnation of an agent: what a connector's sign-in under way binds, and a write is stamped with. */
  const incarnationOf = (caller: { house: string; pet: string }) => records.incarnations.current(caller.house, caller.pet)?.id;
  /** Every approval's state goes through it: a decision, from a chat card or the admin, is taken there only. */
  /** Closes the cards an earlier run left open (`closeOldCards`): at each reload, and once a fresh card is up again. */
  let closeOldCards: () => Promise<unknown> = () => Promise.resolve();
  /** How an approval's card that ended shows it: the first provider that knows the record, else its record alone. */
  const cardClosing = (record: StoredApproval, card: Pick<StoredCard, "headline" | "format">) =>
    oldCardClosing(record, card, [(each) => connectorWrites.closing(each, timezone), ...connectors.map((connector) => (each: StoredApproval) => connector.closing?.(each, timezone))], approvalService.run, Date.now(), timezone);
  const approvalService = new ApprovalService({
    store: records.approvals, log: (line) => events.info(line), blobs: () => approvalBlobs, gate: revocations, timezone: () => timezone,
    // A fresh card up again (its channel takes posts now): the old cards left open meanwhile are closed too.
    cardUp: () => { void closeOldCards(); },
    // After a restart, a press naming the tag of a card whose newest post's answer was lost: that post taken as the card,
    // by the first that knows the record (a connector's change through the writes, a connector's own such as an email).
    adoptCard: (record, post) => connectorWrites.adopt(record, post) ?? connectors.reduce<Promise<boolean> | undefined>((found, connector) => found ?? connector.adopt?.(record, post), undefined),
    // A press naming the tag of a card that ended elsewhere, on a post whose answer was lost: its end written on that post
    // as on any card that ended (one split over posts gets its buttons taken away instead: its headline isn't kept).
    closeTagged: async (record, post) => {
      if (post.split) return false;
      const card = { channel: post.channel, place: post.place, ref: post.ref, split: false, headline: "", format: "html" as const };
      const closing = cardClosing(record, card);
      return chat.closeCard(record.house, card, { name: record.agent, ...(record.incarnation !== undefined ? { life: record.incarnation } : {}) }, closing.text, closing.line);
    },
    ...(deps.approvalTimers ? { after: deps.approvalTimers } : {}),
  });
  const connectorWrites = new ConnectorWrites(records, approvals.connector, Date.now, undefined, incarnationOf, revocations, approvalService);
  /** The connectors and sources of bots' tools that failed on their own, with why: status, doctor and the admin show them. */
  const providerHealth = new ProviderHealth();
  /**
   * The skills bots' VMs get from Household (p5-design.md §3.1): its own and its active plugins', copied into one folder
   * in the state folder, built at each reload before placement; what can't be built is marked here, never fatal.
   */
  const guestSkills = new SkillsAssembly({
    root: guestSkillsRoot(paths.stateDir), core: BUILTIN_SKILLS,
    plugins: () => plugins.guestSkills(),
    log: { info: (line) => events.info(line), warn: (line) => events.warn(line) },
    trouble: providerHealth,
  });
  /** The connector lists older Households keep, and how each kind's is read and closed again. */
  const legacyLists = { shapes: LEGACY_CONNECTOR_LISTS, adopted: LEGACY_CONNECTOR_ADOPTION, revisions: LEGACY_CONNECTOR_REVISIONS };
  /**
   * Who uses each connection, and how (owner `connector-host`, p4-design.md §3.2): every connector kind reads it, each
   * bot at the incarnation it was chosen as. Fail-closed until the first reload took in what older Households chose.
   */
  const connectorBindings = new ConnectorBindings(records.connectorBindings, {
    current: (house, name) => records.incarnations.current(house, name)?.id,
    dormant: (house, name) => records.incarnations.dormant(house, name)?.id,
    ensure: (house, name) => records.incarnations.ensure(house, name, "bot")?.id,
  }, { legacy: { kv: records, lists: legacyLists } });
  /** The agent API's handler: built at the start; what a reload asks to try again the tool providers that failed. */
  let agentHandle: AgentRoutes | undefined;
  const connectorOptions: ConnectorOptions = {
    store: records, writes: connectorWrites, incarnation: incarnationOf, gate: revocations, mailApproval: approvals.mail, bindings: connectorBindings,
    files: () => {
      const inbox = new PetInboxFiles(homesRoot(paths)); // home-paths: the stores' folder: they write only through handles
      const outbox = new PetOutboxFiles(homesRoot(paths)); // home-paths: the stores' folder: they write only through handles
      return { read: homeAccess.outboxReader(outbox), save: homeAccess.inboxSaver(inbox) };
    },
    whatsapp: deps.whatsapp,
    log: (text) => events.info(text),
    health: providerHealth,
    failed: (text, error, secrets) => logFailure(() => `${text}: ${loggable(error, secrets)}`),
  };
  /**
   * Every kind of connector (`app/connectors.ts`), for what they all do alike: a reload, a bot's deletion, stop. Each
   * on its own: one that fails is degraded (and refuses its callers), the others carry on.
   */
  const kinds = (deps.connectorKinds ?? connectorKinds)(connectorOptions);
  /** The approvals' providers and operations declared (each kind's, made or not): what a start keeps records of. */
  const declared = declaredApprovals(kinds);
  const connectors = buildConnectors(connectorOptions, kinds);
  connectorSecrets = () => connectors.flatMap((connector) => connector.secretValues());
  /**
   * Core's frame around plugins' connector kinds (p4-design.md §3): made once the plugin host is (it reads the kinds the
   * plugins describe and contribute), each kind a `Connector` beside core's own.
   */
  let pluginConnectors: PluginConnectors | undefined;
  /** Every connector there is now: core's kinds, then the plugins' (installed, on or off). */
  const allConnectors = () => [...connectors, ...(pluginConnectors?.list() ?? [])];
  /** Every kind of connector's routes, in the order they are asked; each with its summary for `/connectors`, if it has one. */
  const connectorRouters = listed(connectors).map((connector) => connector.routes);
  /** Any connection's bots and access, whatever its kind (the admin and `house connector access` alike). */
  const connectorAccess = connectorAccessRoutes(allConnectors, connectorBindings);
  /** The admin's Approvals (web and `house approvals`): every decision through the approvals' service. */
  const approvalRouter = approvalRoutes({
    store: records.approvals, service: approvalService,
    // A connector's change in its connector's words; any other record (an email) as its fingerprinted basis shows it.
    preview: (record) => connectorWrites.previewOf(record) ?? basisPreview(record),
    label: (provider) => allConnectors().find((connector) => `connector:${connector.provider}` === provider)?.label ?? provider,
    ending: (record) => allConnectors().find((connector) => `connector:${connector.provider}` === record.provider)?.ending?.(record),
    title: (house, agent) => {
      const pet = appliedHousehold?.houses.find(({ name }) => name === house)?.pets.find(({ name }) => name === agent);
      return pet ? petTitle(pet) : agent;
    },
    setAside: () => unreadableApprovalCount(records),
  });
  /** The bots bound to any connection of the workspace, of every connector: a failure if one cannot say. */
  const boundToConnections = (house: string) => {
    const bound: string[] = [];
    everyConnector(allConnectors(), (connector) => { bound.push(...connector.boundBots(house)); });
    return bound;
  };
  // Owner destinations (p5-design.md §3.6): the class of each address the owner typed for an inbox, fixed as it is saved,
  // and the screen every request to one goes through. On this computer, never Household's own ports, plugins' held ones,
  // nor the interceptor's or open previews' (`householdPorts`).
  const ownerDestinations = new OwnerDestinations({
    kv: records,
    resolve: deps.outbound?.resolve ?? systemResolve,
    own: deps.outbound?.ownAddresses ?? ownAddresses,
    ports: () => householdPorts(ports, () => [...deps.network.interceptorPorts(), ...previews.openPorts()])(),
    clock: CLOCK,
  });
  // A kind's description: core's, or the plugin's on that provides it (its destination field, for its inboxes).
  const inboxDestinations = new InboxDestinations({
    owner: ownerDestinations, kind: (kind) => knownInboxKind(kind) ?? plugins.inboxProviders().get(kind)?.described, dialer: deps.outbound?.dialer ?? pinnedDialer(), log: (line) => events.info(line),
    // An adoption keeps a class only while the config as it is now holds that destination (under its lock, as saves).
    current: (work) => config.withCurrent((household) => work(household.houses)),
  });
  /** Each plugin provider's stand-in, one per activation of it (what its locks are kept by: the provider's identity). */
  const standIns = new WeakMap<InboxSourceProvider, InboxSourceProvider>();
  const houseInboxes = new HouseInboxes(records, { post: (h, i, e) => chat.postInbox(h, i, e), pet: (h, i, p, e, at, generation) => chat.deliverInbox(h, i, p, e, at, generation) }, deps.inboxPoller, credentialKey, {
    of: (house, pet) => records.incarnations.current(house, pet)?.id,
    // Live, and no deletion of it in force: a bot being deleted takes nothing more in (its retirement waits for its VM).
    live: active.incarnation,
  }, undefined, {
    // Core's own kinds reach their owner destinations screened and pinned (p5-design.md §3.6, PB2).
    destinations: inboxDestinations,
    // The kinds the plugins on provide (p5-design.md §3.7 b): their sources read through the same seam (a test's
    // stand-in reading them instead, when it gives one).
    plugins: () => (deps.inboxPoller ? standInProviders(plugins.inboxProviders(), deps.inboxPoller, standIns) : plugins.inboxProviders()),
    // A kind whose plugin is installed but not on: its inboxes say so, and what brings it back (Telegram's, off).
    needs: (kind) => plugins.offOwner("inbox", kind),
    // A kind whose plugin is on but can run none of its programs (python3 missing): its inboxes say that, not a poll's words.
    stalled: (kind) => plugins.inboxReaderStalled(kind),
    // An inbox's bot as the registry tells it: one of a kind that names a bot it can't tell is not read (no lock for it).
    inboxBot: (source) => channelRegistry.inboxBot(source),
    // A cleanup re-reads the config as written now, under its lock, before it deletes anything of an inbox.
    current: (work) => config.withCurrent((household) => work(household.houses)),
    // The inboxes' consumer (plugin Inboxes): whether anything is checked, and what the owner's "Check now" runs.
    consumer: () => plugins.inboxConsumerNow(),
    // A generation ended: its events (and those queued before generations were kept) leave the bots' mailboxes now.
    withdrawn: (house, name, ended) => {
      const count = delivery.withdrawAll(house, (message) => {
        if (message.origin !== "inbox" || inboxOfQueued(message.ref) !== name) return false;
        const generation = records.messageInboxGeneration(message.id);
        return generation === undefined || generation === ended;
      });
      if (count) events.info(`workspace ${house}: ${count} queued event(s) of inbox ${name} withdrawn: it was removed or made again`);
    },
  });
  /**
   * Whether a bot may get a scheduled turn (p5-design.md §3.4 `ready`), one predicate for core's scheduled tasks and
   * plugins' turns: its tasks are its own while household.yaml configures it with them (as applied, or as last read, or
   * as the start read it: plugins come on, and adopt, before the first reload places anyone), else `gone`; they fire only
   * while its workspace has the switch of the plugin that owns them on (Scheduled tasks), it is placed, enabled, not
   * suspended or held (a reload making it unavailable holds it before it is no longer placed), its name is active, and
   * what it was given before a restart is settled (else `waiting`: so too every bot before the first reload).
   */
  const turnBot = (house: string, pet: string): TurnReadiness => {
    const workspace = (appliedHousehold ?? lastRead ?? startRead)?.houses.find((each) => each.name === house);
    const configured = workspace?.pets.find((each) => each.name === pet);
    if (!configured || !profileOf(configured).crons) return "gone";
    // The workspace's switch of the plugin that owns the scheduled turns (Scheduled tasks), the owner's decision: off,
    // its bots' tasks wait (and fire once, late, when it is on again).
    const switched = plugins.originSwitchOn("cron", workspace);
    return switched && placed.some(item => item.house === house && item.pet === pet && item.enabled !== false) && !delivery.isSuspended(house, pet) && !delivery.isHeld(house, pet) && active.name(house, pet)
      // What it was given before a restart settled first (told interrupted, or followed): P5.4 review, M3.
      && delivery.recoverySettled(house, pet) ? "ready" : "waiting";
  };
  /** The household's timezone as applied, or as the config was last read (or read at the start) before any reload applied it. */
  const timezoneNow = () => (appliedHousehold ? timezone : householdTimezone((lastRead ?? startRead)?.timezone));
  // What runs after a database commit (a scheduled turn's admission, a status told to its origin's owner) and fails is
  // said in the log, never thrown at the step that committed.
  deps.turns?.commits?.reportFailures((error) => events.error(`a step after a database commit failed: ${loggable(error)}`));
  // Plugins' scheduled turns (`ctx.turns`), on the same predicate, the household's timezone and the mailboxes.
  const turns = deps.turns ? new Turns({
    store: deps.turns.store, targets: deps.turns.targets, bot: turnBot,
    originHeld: (origin) => delivery.isOriginHeld(origin),
    admit: (house, pet, message) => delivery.acceptScheduled(house, pet, message),
    timezone: () => timezoneNow(),
    incarnationOf: (house, pet) => records.incarnations.current(house, pet)?.id,
    // A deletion of the name unfinished, a helper or another's home under it: no adoption until the daemon's checks pass.
    cleared: (house, pet) => nameInUse(house, pet) === undefined,
  }) : undefined;
  let subjects: StatusReport["subjects"] = [];
  const modelCatalog = new AgentModels({
    agents, configured: () => config.load(), applied: () => ({ keys: appliedHousehold?.keys ?? [], pets: placed }),
    exec: (house, pet) => pets.exec(house, pet), cacheFile: join(paths.stateDir, "model-catalog.json"),
    log: (text) => events.error(text),
  });
  let statusProbe: { placed: PlacedPet[]; result: Promise<PetStatus[] | undefined> } | undefined;
  let statusCache: { placed: PlacedPet[]; statuses: PetStatus[]; at: number } | undefined;
  /**
   * A bot's state as the owner sees it, in `house status` and the admin alike: one waiting to restart between its turns,
   * or saving its work before a restart, reads as restarting.
   */
  /**
   * Whether the agent is off by its owner's choice in a paused workspace: disabled, it would not run there anyway, so it
   * reads as disabled (as anywhere else), not as unavailable.
   */
  const offInPaused = ({ house, pet, state }: UnplacedPet): boolean =>
    state.needs === "workspace" && appliedHousehold?.houses.find((each) => each.name === house)?.pets.find((each) => each.name === pet)?.enabled === false;
  /** The unavailable agents as status lists them: `unavailable`, never a VM state (their VMs are stopped and kept); `disabled` for one `offInPaused`. */
  const unavailableStates = (): PetStatus[] => unavailable.map((each) => ({ house: each.house, pet: each.pet, agent: appliedHousehold?.houses.find((item) => item.name === each.house)?.pets.find((item) => item.name === each.pet)?.agent ?? DEFAULT_AGENT, container: petContainer(each.house, each.pet), state: offInPaused(each) ? "disabled" : "unavailable" }));
  const asProblem = ({ house, pet, state }: UnplacedPet): PlacementProblem => ({ house, pet, needs: state.needs, reason: state.reason });
  /** The kept bots with no placement to keep them on (their VM left as it is, not asked of here): shown as kept. */
  const sparedStates = (): PetStatus[] => keptNow.filter((each) => !placed.some((pet) => same(pet, each))).map((each) => ({ house: each.house, pet: each.pet, agent: appliedHousehold?.houses.find((item) => item.name === each.house)?.pets.find((item) => item.name === each.pet)?.agent ?? DEFAULT_AGENT, container: petContainer(each.house, each.pet), state: "kept" }));
  const asShown = (status: PetStatus): PetStatus => (status.state === "running" && (relaunches.has(`${status.house}/${status.pet}`) || environment.isRestarting?.(status.house, status.pet)) ? { ...status, state: "restarting" } : status);
  const report = async (): Promise<StatusReport> => {
    // Coalesce read-only probes, including ones still running after the response deadline. Never queue more
    // inventory calls just because the owner keeps checking a stuck runtime.
    if (!statusProbe) {
      const snapshot = placed;
      const probe = { placed: snapshot, result: pets.status(snapshot).then(statuses => {
        statusCache = { placed: snapshot, statuses, at: Date.now() };
        return statuses;
      }, () => undefined) };
      statusProbe = probe;
      void probe.result.finally(() => { if (statusProbe === probe) statusProbe = undefined; });
    }
    const probe = statusProbe;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const statuses = await Promise.race([
      probe.result,
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 1000); }),
    ]).finally(() => clearTimeout(timer));
    const fresh = statuses !== undefined && probe.placed === placed;
    const cached = !fresh && statusCache?.placed === placed ? statusCache : undefined;
    const shown = fresh ? statuses : cached?.statuses;
    const operations = pets.progress.pending;
    const kept = keptVms();
    const unreadable = deletions.unreadable();
    // By the keys of the config as last applied: a status never reads household.yaml again (a plugin's parse with it).
    const parked = deps.parked?.(appliedHousehold?.keys) ?? [];
    return {
      state, subjects, ...(kept.length ? { kept } : {}), ...(homeLeftovers.length ? { homeLeftovers } : {}), ...(unresolvedHomes.length ? { unresolvedHomes: unresolvedHomes.map(({ house, name, why }) => `${homeArchive.home(homeVolume(house, name))} (${why})`) } : {}), ...(unreadable.broken || unreadable.entries ? { deletionRecords: unreadable } : {}), // home-paths: names a home to the owner
      pets: [...shown?.map(asShown) ?? placed.map(({ house, pet, agent }) => ({ house, pet, agent: agent.name, container: petContainer(house, pet), state: "unknown" })), ...unavailableStates(), ...sparedStates()],
      ...(unavailable.length ? { unavailable: unavailable.map(asProblem) } : {}), ...(onLast.length ? { onLast: onLast.map(asProblem) } : {}),
      ...(keptNow.length ? { keptBots: keptNow.map(({ house, pet, state }) => ({ house, pet, reason: state.reason })) } : {}),
      ...(heldHouses.size ? { workspacesHeld: [...heldHouses].map(([house, reason]) => ({ house, reason })) } : {}),
      ...(() => {
        const closed = (lastRead?.houses ?? []).flatMap((house) => house.channels.flatMap((channel, index) => channel.unavailable ? [{ house: house.name, channel: index + 1, kind: shownKind(channel.kind), reason: unavailableWords(channel, channelRegistry.needs) }] : []));
        return closed.length ? { channelsUnavailable: closed } : {};
      })(),
      ...(() => {
        const problems = (lastRead?.houses ?? []).flatMap((house) => house.channels.flatMap((channel, index) => {
          const problem = channel.unavailable ? undefined : chat.problem(house.name, channelKey(channel));
          return problem === undefined ? [] : [{ house: house.name, channel: index + 1, kind: shownKind(channel.kind), problem }];
        }));
        return problems.length ? { channelProblems: problems } : {};
      })(),
      web: webStatus(), ...(operations.length ? { operations } : {}), ...(!shown ? { petStatusUnavailable: true as const } : {}),
      ...(cached ? { petStatusAgeMs: Math.max(0, Date.now() - cached.at) } : {}),
      ...(pets.storageMoved() ? { storageMoved: pets.storageMoved()! } : {}),
      ...(deps.dataProblems?.length ? { dataProblems: [...deps.dataProblems] } : {}),
      ...(parked.length ? { parked: [...parked] } : {}),
      ...(() => { const backup = [...backupFindings(paths.stateDir).map(({ text }) => text), ...(holds?.status() ?? [])]; return backup.length ? { backup } : {}; })(),
      ...(() => { const count = unreadableAgentCount(records); return count ? { unreadableAgents: count } : {}; })(),
      ...(() => { const count = deps.strayErrors?.() ?? 0; return count ? { strayErrors: count } : {}; })(),
      python: pluginProcesses.python ?? null,
      ...(() => { const lines = connectorRecordLines(connectorBindings, (provider) => allConnectors().find((each) => each.provider === provider)?.label ?? provider); return lines.problem || lines.warnings.length || lines.notes.length ? { connectorRecords: lines } : {}; })(),
      ...(() => { const lines = sourceValues.warnings(); return lines.length ? { sourceSecrets: lines } : {}; })(),
      ...((): Pick<StatusReport, "signinDeletions"> => { const deleting = keyDeletions.deleting(); return deleting.length ? { signinDeletions: deleting } : {}; })(),
      ...(() => { const lines = inboxDestinations.notes(appliedHousehold?.houses ?? []); return lines.length ? { destinations: lines } : {}; })(),
      ...(() => { const lines = sourceAccountLines(); return lines.length ? { orphanedSourceAccounts: lines } : {}; })(),
      ...(() => { const lines = plugins.downgradeWarnings(); return lines.length ? { downgrade: lines } : {}; })(),
      ...(deps.outbound?.origins?.size ? { outboundOverrides: [...deps.outbound.origins.keys()].map((key) => key.replace(/:443$/, "")) } : {}),
      ...((): Pick<StatusReport, "oldScouts"> => { try { const view = lastRead ? oldScouts.view(lastRead) : undefined; return view?.workspaces.length ? { oldScouts: { ...(view.notice ? { notice: view.notice.lines } : {}), summary: oldScoutsSummary(view) } } : {}; } catch { return {}; } })(),
      // Secrets' and keys' variables a harness sets itself: launched as ever (the harness's value wins), said here.
      ...(() => { const lines = [...harnessVariableClashes(agents, appliedHousehold?.houses ?? []).map(variableClashWarning), ...reservedVariableClashes(agents, appliedHousehold?.houses ?? []).map(reservedVariableWarning)]; return lines.length ? { variableClashes: lines } : {}; })(),
      ...(() => {
        const pending = records.approvals.list().filter((record) => record.state === "pending");
        const waiting = pending.length;
        const undelivered = pending.filter((record) => approvalService.cardDelivery(record) !== undefined).length;
        const unreadable = records.approvals.unreadable().length + unreadableApprovalCount(records);
        return waiting || unreadable ? { approvals: { waiting, unreadable, ...(undelivered ? { undelivered } : {}) } } : {};
      })(),
      ...(() => { const degraded = providerHealth.list(); return degraded.length ? { degraded } : {}; })(),
      ...(() => {
        const shown = plugins.list().filter((each) => each.state === "failed" || each.state === "degraded" || each.ports.length || each.warning)
          .map((each): PluginStatus => ({ id: each.id, label: each.label, state: each.state, ...(each.reason ? { reason: each.reason } : {}), ...(each.ports.length ? { ports: each.ports } : {}), ...(each.breaker ? { breaker: true as const } : {}), ...(each.warning ? { warning: each.warning } : {}) }));
        const unknown = plugins.unknownLocal();
        // The fallback kept the local plugins off, and Household went on stopping soon after starting: not theirs.
        let loop = false;
        try { loop = pluginMarker.loopNotLocal(); } catch { /* the marker cannot be read: nothing to say */ }
        const extra: PluginStatus[] = [...(unknown ? [{ id: "local", label: "local plugins", state: "failed", reason: `unknown until the plugin records can be read (${unknown})` }] : []), ...(loop ? [{ id: "local", label: "local plugins", state: "failed", reason: START_LOOP_WORDS }] : [])];
        return shown.length || extra.length ? { plugins: [...shown, ...extra] } : {};
      })(),
      ...(() => { const signedOut = signedOutKeys([...placed, ...keylessNow()], appliedHousehold?.keys ?? [], (key) => sourceValues.hasToken(key), (key) => sourceValues.hasEnded(key), (key) => confirmedState(pluginSignins.withheld(key), key.name), (source) => sourceValues.sourceOff(source)); return signedOut.length ? { signedOut } : {}; })(),
      ...(() => { const pin = msbPin(pets.msbEnv(), pets.storageIdentities(), pets.msbExecutable(), pets.msbReach()); return pin ? { msbPin: pin } : {}; })(),
    };
  };

  // Docker work runs one job at a time: overlapping CLI commands would otherwise race, e.g. both creating
  // the same network. A failed job leaves the previous state in place.
  let queue: Promise<unknown> = Promise.resolve();
  /** Jobs queued or running now: a removal arriving meanwhile waits for them (`RemovalDeps.busy`). */
  let queued = 0;
  const enqueue = <T>(job: () => Promise<T>): Promise<T> => {
    queued++;
    // Each under a record of its own (`QueueJobs`): what it starts knows while it runs, and a utility VM is refused then.
    const run = queue.then(() => queueJobs.run(job)).finally(() => { queued--; });
    queue = run.catch(() => {});
    return run;
  };
  // The plugins (app/plugin-host.ts): which there are, which are on, and their lives, all on the reload queue. The core's
  // ports are reserved before any plugin runs (`ports.reserve`), and plugins listen only once its servers are bound.
  const ports = deps.plugins?.ports ?? new PortBook(deps.reservedPorts ?? new Set());
  const pluginMarker = deps.plugins?.marker ?? new StartMarker(markerPath(paths.stateDir));
  /** The config as the start read it, before the first reload applies it: what the plugins' start sees of it. */
  let startRead: Household | undefined;
  /** The prefixes of core's own tools' names (`cron` of `cron_create`): no plugin may take one as its id. */
  let coreToolPrefixes: string[] = [];
  /** Core's own tools' full names: no plugin tool may have one. */
  let coreToolNames: string[] = [];
  const pluginRecords = deps.plugins?.records ?? NO_PLUGIN_RECORDS;
  // Plugins' programs (§3.8) connect to owner destinations screened and pinned, through the one screen inboxes use
  // (`ownerDestinations`, above).
  const pluginProcesses = new PluginProcesses({
    root: runsDir(pluginsDir(paths.stateDir)), python: deps.plugins?.python,
    ...(deps.plugins?.certificates ? { certificates: deps.plugins.certificates } : {}),
    ...(deps.plugins?.findPython ? { findPython: deps.plugins.findPython } : {}),
    ...(deps.plugins?.processCap ? { hostCap: deps.plugins.processCap } : {}),
    screen: (resource, withinMs) => ownerDestinations.screenResource(resource, withinMs),
  });
  const plugins = new PluginHost({
    stateDir: paths.stateDir, version: VERSION, bundled: deps.plugins?.bundled ?? bundledPlugins(), legacy: deps.plugins?.legacy ?? LEGACY_GRANTS,
    ...(deps.plugins?.compiled === undefined ? {} : { compiled: deps.plugins.compiled }),
    records: pluginRecords,
    log: { info: (line) => events.info(line), warn: (line) => events.warn(line), error: (line) => events.error(line), infoAsync: (line) => events.infoAsync(line), errorAsync: (line) => events.errorAsync(line) },
    redact: (text) => redactSecrets(text, loggedSecrets()),
    // Core tools' prefixes, and Household's own switches' names: a plugin's id may be one of those only when its legacy
    // grant gives it that switch (`featureNames`, p5-design.md §3.2), and never while a core tool has its prefix.
    reservedIds: () => coreToolPrefixes,
    featureNames: () => [...Object.keys(HOUSE_FEATURES), ...Object.keys(KEPT_SWITCHES)].map((name) => name.toLowerCase()),
    coreNames: () => ({
      kinds: knownChannelKinds().keys(), platforms: knownPlatforms().keys(),
      // The connector kinds core runs, and its sign-ins (their ids and their markers' names): no plugin may provide one.
      connectors: kinds.map((kind) => kind.provider),
      // A stored source's (its shipped facts: Claude's) is its registry plugin's, reserved for it alone (`signinKeeperOf`).
      credentialSources: knownCredentialSources().filter((source) => !source.stored).flatMap((source) => [source.id, source.marker.prefix.replace(/:+$/, "")]),
      // Its own harnesses (p6-design.md §2.1): no plugin provides one while core does.
      harnesses: deps.agents.keys(),
      // Its own skills' names (p5-design.md §3.1): never a plugin's.
      skills: guestSkills.coreNames(),
    }),
    // A plugin turned off or failed: its skills leave the folder VMs mount (disable step 5).
    skillsGone: (plugin) => guestSkills.removeOf(plugin),
    // A plugin providing inbox source kinds on, off or failed: the inboxes of those kinds take or let go of their bots'
    // locks at once (Telegram's inboxes), once its state is set.
    inboxSourcesChanged: (kinds) => providersChanged(kinds),
    // A plugin that owns a message origin turned off or failed: its messages are held in the mailboxes, kept (p5-design.md §3.4).
    holds: {
      hold: (origin) => {
        if (origin === "inbox") { inboxRelease.deferred = false; houseInboxes.gateChecks(undefined); }
        delivery.holdOrigin(origin);
        // The inboxes' consumer off or failed: the locks it read bots under go, once its state is set (P5.6).
        if (origin === "inbox") queueMicrotask(() => houseInboxes.consumerChanged());
      },
      release: (origin) => {
        // Inboxes unavailable (their records not upgraded): their events stay held whoever is on (P5.5), never guessed at.
        if (origin === "inbox" && inboxesProblem !== undefined) return;
        // Turned on by a reload: what waited is let go only once that reload's config judges it (its early pass), never
        // by the config before it (P5.6 review H1).
        if (origin === "inbox" && inboxRelease.inReload) {
          inboxRelease.deferred = true;
          houseInboxes.gateChecks("Inboxes just came on: this inbox is checked once the settings being applied are in force; try again shortly");
          return;
        }
        delivery.releaseOrigin(origin);
        if (origin === "inbox") queueMicrotask(() => houseInboxes.consumerChanged());
      },
    },
    // Bots' scheduled turns for a plugin with the registry grant `bot-turns` (p5-design.md §3.4), and the household's
    // timezone (as applied, or as the start read it before the first reload applies it).
    ...(turns ? { turns } : {}),
    timezone: () => timezoneNow(),
    // The harness names bots and agents run on (the config's, the live agent records'): each stays its provider's.
    keptHarnessNames: () => keptHarnessNames((appliedHousehold ?? lastRead ?? startRead)?.houses ?? [], records.agentRecords.list()),
    // The sign-ins a plugin harness may run on: core's sources, each with its keys' marker.
    harnessSources: () => new Map<string, SourceOfHarness>([...knownCredentialSources().map((source) => [source.id, source] as const), ...pluginSignins.defs().map((def) => [def.facts.id, { marker: signinMarker(def.facts), harness: def.facts.harnesses[0]!, reach: { harnesses: def.facts.harnesses, hosts: def.facts.hosts } }] as const)]),
    // Core's harnesses' key shapes: a plugin harness's fixed key-env literals look like none of them.
    coreLayouts: () => harnessLayouts(deps.agents, []),
    coreKeyShapes: () => [...deps.agents.values()].flatMap((agent) => agent.keys.map((kind) => kind.match)),
    // What Household keeps of a connector kind, as the plugins start: its waiting changes and its accounts' list (D15).
    keptConnectorKinds: () => keptConnectorKinds(records.approvals.providers?.() ?? [], records.keysWithPrefix("house.connectors.")),
    houses: () => (appliedHousehold ?? lastRead ?? startRead)?.houses ?? [],
    ports, marker: pluginMarker, loader: deps.plugins?.loader ?? loadLocalPlugin,
    // The one lock per messenger bot, shared with core's readers (an inbox on the same bot): plugins' `ctx.messenger`.
    reservations,
    // Core's inbox seams (p5-design.md §3.7): the consumer side for `ctx.inbox` (registry grant inbox-delivery), and the
    // owner destinations of a provider's kinds for its `ctx.net.fetchOwned` (grant owner-outbound).
    inboxes: houseInboxes.consumer,
    ...(deps.plugins?.storage ? { storage: deps.plugins.storage } : {}),
    // A plugin's deleted bots' data, drained through its hook as it is turned on and at each reload while it is on:
    // into the archive each row names (a new one of the name when that was moved or deleted since its deletion ended).
    drain: async (plugin, hook) => {
      const rows = pluginRecords.pendingOf?.(plugin) ?? [];
      if (rows.length === 0) return;
      await drainPending({
        rows: () => pluginRecords.pendingOf?.(plugin) ?? [],
        remove: (id) => pluginRecords.removePending?.(id),
        moved: (id, archive) => pluginRecords.movePending?.(id, archive),
        homes: homeArchive,
        inForce: (row) => deletions.all().some((intent) => intent.house === row.house && intent.pet === row.pet && (row.incarnation === undefined || intent.incarnation === row.incarnation)),
        log: (line) => events.info(line),
        now: Date.now,
      }, hook);
    },
    coreToolNames: () => coreToolNames,
    callerOf: (caller) => {
      const agent = placed.find((each) => each.house === caller.house && each.pet === caller.pet);
      return agent ? { bot: memoryOwnerIn(placed, caller.house, caller.pet), role: roleOf(agent) } : undefined;
    },
    // What a plugin's caller handles bind and are checked against at each use (p5-design.md M6): the live incarnations,
    // and the revocations every tool call is fenced by.
    incarnationOf: (house, name) => records.incarnations.current(house, name)?.id,
    gate: revocations,
    ...(deps.plugins?.timeouts ? { timeouts: (({ devicePoll: _, ...host }) => host)(deps.plugins.timeouts) } : {}),
    // A plugin turned on while its previous run was still finishing (p4-design.md §2.6 c): a reload turns it on.
    windowClosed: () => { if (!stoppingNow) void reload({ unlessStopping: true }).catch((error: unknown) => logFailure(() => `plugins: the reload that turns a plugin on failed: ${loggable(error)}`)); },
    // A plugin's disable finished outside the queue (p6-design.md §4.7): a reload takes up what it left (on again if wanted).
    disabled: () => { if (!stoppingNow) void reload({ unlessStopping: true }).catch((error: unknown) => logFailure(() => `plugins: the reload after a plugin was turned off failed: ${loggable(error)}`)); },
    ...(deps.outbound ? { outbound: deps.outbound } : {}),
    ...(deps.plugins?.hostEnv ? { hostEnv: deps.plugins.hostEnv } : {}),
    // Household's key-value records for plugins' ctx.kv (grant storage), and the connector lists an older Household
    // reads, each stored by a plugin only fail-closed (N1).
    kv: records,
    connectorLists: new Map([...LEGACY_CONNECTOR_LISTS].map(([kind, shape]) => [legacyConnectorKey(kind), shape])),
    // Plugins' connector kinds, through core's frame (made right below): registered as each is turned on.
    connectors: {
      register: (plugin) => {
        if (!pluginConnectors) throw new HouseholdError("Household's connectors are not up yet");
        return pluginConnectors.register(plugin, () => coreToolNames);
      },
      removed: (plugin, house, kind, connection, how) => pluginConnectors?.removed(plugin, house, kind, connection, how),
      relabel: (plugin, house, kind, connection, account) => pluginConnectors?.relabel(plugin, house, kind, connection, account),
      // What waits on its kinds around its lifecycle (p4-design.md §3.7): adopted once carried over and on, cancelled
      // when the owner turns it off.
      active: (plugin) => pluginConnectors?.activated(plugin),
      ended: (plugin, how, recorded) => pluginConnectors?.ended(plugin, how, recorded),
    },
    // Plugins' credential sources (p4-design.md §5.2): their values count once each is on, and go the moment its run ends.
    // Its sources on (synchronously, before any change can reach them): the accounts an ended activation or a crash left
    // unsettled are settled as its whole lists say.
    credentialSources: { register: (plugin) => sourceValues.register(plugin), active: (plugin) => sourceAccounts.reconcile(plugin), ended: (plugin, how) => { pluginSignins.runEnded(plugin); sourceValues.ended(plugin, how); } },
    signinStores: { api: (source, run) => pluginSignins.api(source, run), execGuard: (lease, command, dispatch, alive, stdin) => pluginSignins.execGuard(lease, command, dispatch, alive, stdin) },
    // Plugins' programs (grant `process`): their runs' folders swept as the plugins are found, before any activates.
    processes: pluginProcesses,
    // Sign-in VMs of the bundled sources that declare them (`ctx.agents.utility`): core's, as the built-in sources' are.
    utilityVms,
    // Core's owner-request kinds (p5-design.md §3.9): previews and folder requests, whole, wired below (`wireRequests`);
    // reached only once a plugin is on. A plugin's run ending cancels what it asked for and closes its previews.
    ownerRequests: {
      preview: { request: (caller, args, by) => previews.request(caller, args, by), list: (caller) => previews.list(caller), close: (caller, id) => previews.close(caller, id) },
      folder: { request: (house, pet, args, by) => volumeRequests.request(house, pet, args, by) },
      ended: async (plugin, label, how) => {
        const words = endedWords(label, how);
        volumeRequests.endPlugin(plugin, words.pending);
        await previews.endPlugin(plugin, words);
      },
    },
  });
  /**
   * The stop's wait for what holds the only live tokens, then its VM drain, until `deadline` (the lease deadline), for a
   * stop and a failed start alike: the built-in renewals under way (each keeper says when one starts and ends) and any
   * source's own jobs, and plugins' open leases (p6-design.md §4.7 H1c), each until it ends; a lease still open then is
   * ended, said with the stop's line; then every sign-in VM left is closed and the boots and removals under way waited
   * for, so none is cut by the runtime's last cancel. Resolves to whether the VMs were all done in time.
   */
  const renewalsThenDrain = async (deadline: number): Promise<boolean> => {
    // Each built-in source's own renewals, told apart: one still under way at the deadline is said in fixed words (the
    // plugin lease line covers plugins only).
    const own = sources.flatMap(({ source, live }) => {
      if (!live.idle) return [];
      const each = { service: source.service, done: false, over: Promise.resolve(), exchanging: () => (live.exchanging ? live.exchanging() : true), writing: () => live.writing?.() === true };
      each.over = live.idle().then(() => { each.done = true; }, () => { each.done = true; });
      return [each];
    });
    await Promise.race([Promise.all([sourceValues.settled(), plugins.leasesSettled(), ...own.map(({ over }) => over)]), Bun.sleep(Math.max(0, deadline - Date.now()))]);
    // A rotated store being written at the deadline is not cut: it gets a few seconds more (bounded, inside the stop's
    // own bound), and is said in its own words if it still goes on.
    const writing = own.filter((each) => !each.done && each.writing());
    if (writing.length) await Promise.race([Promise.all(writing.map(({ over }) => over)), Bun.sleep(STOP_WRITE_GRACE_MS)]);
    for (const each of own) {
      if (each.done) continue;
      if (each.writing()) events.warn(`stopping: a ${each.service} sign-in's renewed token was still being written when Household stopped; if its bots get no answers, sign in again`);
      // Only a renewal that may have rotated its tokens: one still booting at the deadline sent nothing.
      else if (each.exchanging()) events.warn(`stopping: a ${each.service} sign-in's renewal did not finish before Household stopped; if its bots get no answers, sign in again`);
    }
    plugins.endOpenLeases();
    return utilityVms.drain();
  };
  /** The stop's lease deadline and drain cut for a signal at `at` (core/stop-bounds.ts): one ladder, from the signal. */
  const stopBounds = (at: number) => {
    const leases = at + (deps.stopLeaseWaitMs ?? STOP_LEASE_WAIT_MS);
    // The drain cut keeps its distance from the lease deadline (10 s), a test's shorter lease wait included.
    return { leases, drainCut: leases + (STOP_DRAIN_CUT_MS - STOP_LEASE_WAIT_MS) };
  };
  // From the signal on, whatever the start or the stop is doing: no plugin takes a lease, and those open end at the
  // lease deadline (p6-design.md §4.7 H1c).
  const stopControl = deps.stopControl ?? new StopController();
  // Every gate of the stop, at its signal, at once (isolated from each other by the controller).
  stopControl.onBegin((at) => {
    // No plugin's reload turns a plugin on from here (a finish's, a window's, a harness's retry), in the job too.
    stoppingNow = true;
    // No built-in renewal starts (P-5), and no plugin takes a lease; open leases end at the lease deadline. No built-in
    // sign-in starts either, and each not saving yet ends now (P6.4b H6), before any VM is closed.
    sourceValues.closeRenewals();
    for (const { live } of sources) { try { live.closeSignins?.(); } catch { /* the rest of the stop goes on */ } }
    const bounds = stopBounds(at);
    plugins.closeLeases(bounds.leases, bounds.drainCut);
    // Plugin sign-ins (p68-design.md §3.4, H4, H5): no provisional exchange dispatches from here; a save not renamed yet
    // is refused, one renamed writes until its grace, never past the stop's wait for it (a second before the deadline).
    pluginSignins.close(SIGNIN_WRITE_GRACE_MS, bounds.leases - 1000);
  });
  // Inbox secrets by each kind's described credential paths: a plugin's kinds too, while it is on (p5-design.md §3.7 a).
  describeInboxKind = (kind) => plugins.inboxSecretPaths(kind);
  pluginConnectors = new PluginConnectors({
    kinds: () => plugins.connectorKinds(), bindings: connectorBindings, writes: connectorWrites, gate: revocations, files: connectorOptions.files, incarnation: incarnationOf,
    webOrigin: () => (web ? `http://127.0.0.1:${web.port}` : undefined),
    mark: (plugin, slot, value) => plugins.markFor(plugin, slot, value),
    unmark: (plugin, slot) => plugins.releaseFor(plugin, slot),
    trouble: (plugin, reason) => plugins.troubleFor(plugin, reason),
    redact: (text) => pluginRedact(redactSecrets(text, loggedSecrets())),
    log: (line) => events.info(line),
    ...(deps.plugins?.timeouts?.devicePoll !== undefined ? { devicePollMs: deps.plugins.timeouts.devicePoll } : {}),
    // A kind carried over and on after the first reload (its plugin failed at the start, or came on later): what the
    // first reload left undecidable for it is checked against who runs now, and gets fresh cards (p4-design.md §3.7).
    carried: (kind) => {
      if (!approvalsAdopted) return;
      const adopted = approvalService.adoptDeferred((record) => record.provider === `connector:${kind}`, restoredChecker());
      if (adopted.length) void connectorWrites.repost(adopted).catch(() => undefined);
    },
  });
  // A plugin's kind's operations, described: what titles a generic card of a change of its.
  connectorWrites.describeOperations((provider, operation) => plugins.connectorKinds().find((each) => each.kind === provider)?.described?.operations.find((each) => each.id === operation)?.description);
  // The accounts of plugins' credential sources (G2, p4-design.md §5.3): added by a source's form, listed, removed; no
  // bots or access of their own (a secret names one, and its placeholder goes to whom the secret says).
  const sourceAccounts = new SourceAccounts({
    sources: () => plugins.credentialSources(),
    mark: (plugin, slot, value) => plugins.markFor(plugin, slot, value),
    unmark: (plugin, slot) => plugins.releaseFor(plugin, slot),
    trouble: (plugin, reason) => plugins.troubleFor(plugin, reason),
    redact: (text) => pluginRedact(redactSecrets(text, loggedSecrets())),
    log: (line) => events.info(line),
    ...(records.sourceHouses ? { houses: records.sourceHouses } : {}),
    ...(records.checkpoint ? { checkpoint: () => records.checkpoint?.() } : {}),
    // Asked only to refuse an add to a workspace not in the config (or no longer the one asked of): never to delete anything.
    houseExists: (house, guard) => config.withCurrent((household) => { guard?.(); return household.houses.some(({ name }) => name === house); }),
    // Asked only to refuse an add while secrets still name an account of that source the workspace no longer has.
    secretsOf: async (house) => (await config.load()).houses.find(({ name }) => name === house)?.secrets ?? [],
    changing: (plugin, source, house, account) => sourceValues.changing(plugin, source, house, account),
    // A change settled (however it ended): its secrets applied again, so a rule made while it was pending recovers.
    refresh: () => { if (appliedHousehold) void applySecrets().catch(() => undefined); },
  });
  // Every creation of a workspace, whoever asks (setup, the API, anything else that writes the config here), refused under
  // the config's lock while a deleted workspace of that name kept credential source accounts (G2).
  const createChecked = config.onCreate((name) => sourceAccounts.refuseCreate(name));
  undo.push(createChecked);
  sourceBinding = (provider, house, secret, account) => sourceAccounts.binding(provider, house, secret, account);
  sourceIdentity = (provider, house, account) => sourceAccounts.identityOf(provider, house, account);
  /**
   * Status's lines on credential source accounts: orphans against household.yaml as it is now (never a config applied
   * earlier), or why they can't be listed; and plugin calls holding a workspace's turn.
   */
  const sourceAccountLines = (): string[] => {
    let orphans: string[];
    let names: string[] | undefined;
    try {
      // Its names only, unparsed: status never runs a plugin's schema (a channel kind's) on the config.
      names = config.houseNamesSync();
      if (!names) throw new HouseholdError("household.yaml has no workspaces section now");
      orphans = orphanLines(sourceAccounts.orphansNow(names));
    } catch (error) {
      orphans = [`credential source accounts of workspaces not in household.yaml can't be listed now (${error instanceof HouseholdError ? error.message : "it can't be read"}); a workspace can't be created or deleted through Household meanwhile`];
    }
    return [...orphans, ...sourceAccounts.held(), ...sourceAccounts.unsettledLines(names ?? [])];
  };
  pluginRedact = (text) => plugins.redactMarked(text);
  events.redactWith((text) => pluginRedact(text));
  // The workspace switches there are: Household's own, and those of the plugins on (`provides.switch`), at once.
  // What the plugins on add to agents' instructions; and the switches core keeps reading whose plugin is not on now, of
  // which agents are told nothing (not even "off": turning the switch on would not bring them back).
  const promptSections: PromptSections = Object.assign((house: House) => plugins.promptSections(house), {
    unavailable: () => (Object.keys(KEPT_SWITCHES) as KeptSwitch[]).filter((name) => !plugins.switches().some((feature) => feature.name === name)),
    // Bots' scheduled tasks on (the plugin that owns origin `cron` running): what a firing task means is said (m7).
    scheduledTasks: () => plugins.originActive("cron"),
  });
  // The switches core keeps reading while their plugin is off say so, naming it (`offOwner`).
  const features = new FeatureRegistry(() => plugins.switches(), (name) => plugins.offOwner("switch", name));
  // What the plugins on describe is known from now on (the config's parse, trust, audiences), and their messengers open
  // their kinds' channels (`openChannels`, through this registry).
  channelRegistry.attach({ described: () => plugins.messengerDescriptions(), messengers: () => plugins.messengerMap(), refusal: (kind) => plugins.kindRefusal(kind), needs: (kind) => plugins.offOwner("kind", kind), checks: () => plugins.activeChecks() });
  // The plugins' harnesses known from now on: those on run bots, every installed one's names count (p6-design.md §2.7).
  harnessRegistry.attach({ adapters: () => plugins.harnessAdapters(), installed: () => plugins.installedHarnesses() });
  // Skill and instruction links for every installed harness, on or off (their manifests' files): a bot's launch never
  // changes because another harness's plugin was turned off or on.
  const bundledLayouts = bundledHarnesses(bundledHere);
  pets.useLayouts(() => harnessLayouts(agents, bundledLayouts));
  // Adding a local plugin (from the CLI only): never from a folder a bot can write, bots' homes or Household's own.
  const pluginInstalls = new PluginInstalls({
    stateDir: paths.stateDir, host: plugins, records: deps.plugins?.records ?? NO_PLUGIN_RECORDS,
    guarded: async () => [
      ...((lastRead ?? appliedHousehold ?? startRead)?.houses ?? []).flatMap((house) => (house.volumes ?? []).filter((volume) => volume.access === "write")
        .map((volume) => ({ path: volume.path, refusal: "a bot can write this folder: copy the plugin somewhere only you can write" }))),
      { path: homesRoot(paths), refusal: "that folder holds bots' homes: copy the plugin somewhere only you can write" }, // home-paths: a plugin's source may not overlap bots' homes
      ...protectedFolderList(paths).map((folder) => ({ path: folder.path, refusal: `that folder is ${folder.what}: copy the plugin somewhere else` })),
    ],
  });
  const pluginRouter = pluginRoutes({
    host: plugins, installs: pluginInstalls, config, apply: () => reload(), log: (line) => events.info(`plugins: ${line}`), records: pluginRecords,
    python: () => pluginProcesses.python ?? null,
    queued: (job) => enqueue(job),
    connectorPending: (plugin) => plugins.connectorKinds().filter((each) => each.plugin === plugin).flatMap((each) => connectorBindings.pendingForgets(each.kind).map((row) => ({ kind: each.kind, house: row.house, connection: row.connection, since: row.createdAt }))),
  });
  // Pets reach the agent API only through the gateway relay, which presents this run's secret.
  const secret = randomBytes(32).toString("hex");
  let access: AgentApiAccess;
  // Who each caller of the agent API is (`profileOfCaller`): the agents whose tokens the gateway holds, published with
  // them (`applyPlacement`). Empty until the first network is applied, as the gateway's tokens are.
  let directory = agentDirectory([], [], []);
  /** What `directory` was made of: one agent can be taken out of it alone (`dropAccess`). */
  let directoryOf: { pets: PlacedPet[]; utilities: { house: string; pet: string }[]; tokens: Awaited<ReturnType<typeof network.reconcile>>["tokens"] } = { pets: [], utilities: [], tokens: [] };
  /** Names whose old VM a deletion just removed: their next token is a new one (`WantedToken.fresh`), once published. */
  const freshTokens = new Set<string>();
  /** `paused`: the workspaces paused as this publication is decided (a reload's own verdict; else as last reloaded). */
  const specsOf = (household: Household, wanted: PlacedPet[], paused: ReadonlySet<string> | ReadonlyMap<string, string> = heldHouses) => {
    const grantsOf = (house: string) => networkRequests.petGrants(house);
    return [...household.houses.map((house) => {
      const spec = houseSubject(house, wanted);
      // A paused workspace publishes no grant: its bots have no token. One that runs again publishes its grants in force
      // in the same reload that places its bots.
      return { ...spec, grants: paused.has(house.name) ? [] : grantsOf(house.name).filter(g=>!scouts.isScout({house:house.name,pet:g.pet})) };
    }), ...agentSubjects(wanted).map((spec) => ({ ...spec, grants: paused.has(spec.subject.house) ? [] : grantsOf(spec.subject.house).filter((g) => g.pet === spec.subject.pet) }))];
  };
  /**
   * The bots a reload keeps as they are (`Effective.kept`, p6-design.md §2.10): each on its last committed placement
   * (what is published of it now, never recomputed from its plugin), only its `enabled` as configured (disabling it is
   * its owner's, and goes the usual way) and of its workspace secrets those its config still has as they were. One with
   * no placement in this run is `spared`: its VM, running or not, is left as it is, with no token, unless its owner
   * disabled it.
   */
  const keepAsPlaced = (kept: readonly KeptPet[], household: Household): { placed: PlacedPet[]; spared: KeptPet[] } => {
    const out: PlacedPet[] = [], spared: KeptPet[] = [];
    for (const each of kept) {
      const house = household.houses.find((item) => item.name === each.house);
      const pet = house?.pets.find((item) => item.name === each.pet);
      const last = placed.find((item) => same(item, each));
      if (!last) { if (pet?.enabled !== false) spared.push(each); continue; }
      const { enabled: _was, ...rest } = last;
      // A permission the owner withdrew applies at once, kept or not: the account connectors' hosts leave its key's wire
      // (and so its allowlist and credentials) once its settings no longer turn them on; one not in the config now (gone,
      // or a helper the config doesn't name) has them withdrawn too. A widening waits for its harness to work again.
      const keyUse = withdrawnKeyUse(last.keyUse, last.agent, pet ? pet.settings : undefined, !!(pet ? pet.scout : last.scout));
      out.push({ ...rest, keyUse, ...(pet?.enabled === undefined ? {} : { enabled: pet.enabled }), secrets: keptSecrets(last, house, scoutMay) });
    }
    return { placed: out, spared };
  };
  /**
   * Pauses the agents `held` at once (before the caller's next await): the start of a placement transition, which
   * `applyPlacement` completes, or rolls back if it fails. One already held is not this transition's to let go.
   */
  const pauseFor = (held: readonly UnplacedPet[]): Pausing => {
    const pausing: Pausing = { paused: new Map(), holds: [], settled: false };
    for (const each of held) pauseIn(pausing, each);
    return pausing;
  };
  const pauseIn = (pausing: Pausing, each: { house: string; pet: string }) => {
    if (delivery.isHeld(each.house, each.pet)) return;
    pausing.paused.set(`${each.house}/${each.pet}`, each);
    pausing.holds.push(delivery.hold(each.house, each.pet));
  };
  /**
   * A transition that failed (its publication, or the reload before it): the old publication is still in force. An
   * agent paused by it that ran on that publication goes on as before; one found unready (`unready`: its token is gone)
   * stays held, and so does one that never ran: each said in status, never paused with no reason shown.
   */
  const rollBack = (pausing: Pausing, held: readonly UnplacedPet[], unready: readonly UnplacedPet[], was: (each: { house: string; pet: string }) => boolean) => {
    if (pausing.settled) return;
    pausing.settled = true;
    const gone = new Set(unready.map(({ house, pet }) => `${house}/${pet}`));
    for (const each of [...held, ...unready]) {
      const name = `${each.house}/${each.pet}`;
      if (!pausing.paused.has(name) || (was(each) && !gone.has(name))) continue;
      unavailable = [...unavailable.filter((known) => known.house !== each.house || known.pet !== each.pet), each];
    }
    // Held for good meanwhile: no longer listed as placed (it gets nothing more delivered, and the next reload stops it).
    if (gone.size) placed = placed.filter((pet) => !gone.has(`${pet.house}/${pet.pet}`));
    for (const [name, each] of pausing.paused) if (was(each) && !gone.has(name)) delivery.release(each.house, each.pet);
  };
  /**
   * The one transition of what is placed and published, for every caller (a reload, a credential or grant update, a
   * deletion's revocation, a sign-in VM). The agents `held` (unavailable as configured) are paused at once, before any
   * await; readiness is decided once, from one snapshot of the sign-ins' tokens, before any policy, credential or caller
   * directory is published, and those are made of the same snapshot; an agent found unready is paused too. Only a reload
   * (`grow`) places an agent that is not placed now: any other caller may only shrink what is placed, and a shrink queues
   * the reload that stops its VMs. A publication that fails leaves the old one in force: an agent paused here that ran on
   * it goes on, and one found unready stays held, said so. Resolves to the agents placed.
   */
  const applyPlacement = async (household: Household, candidates: PlacedPet[], held: readonly UnplacedPet[] = [], options: { grow?: boolean; pausing?: Pausing; paused?: ReadonlySet<string>; identities?: ReadonlyMap<string, string> } = {}): Promise<PlacedPet[]> => {
    const before = placed;
    const was = (each: { house: string; pet: string }) => before.some((pet) => pet.house === each.house && pet.pet === each.pet);
    const offered = options.grow ? candidates : candidates.filter(was);
    const pausing = options.pausing ?? pauseFor(held);
    /** The agents held as their workspace is paused: they lose what they had, as one found unready does, failure or not. */
    const pausedHeld = held.filter(({ state }) => state.needs === "workspace");
    let staged: ReturnType<SourceValues["prepare"]> | undefined;
    let unready: UnplacedPet[] = [];
    let wanted: PlacedPet[] = [];
    try {
      // The sign-ins of the agents waiting for one (`keylessNow`) are kept watched too: a token back is told, and placed.
      // The secrets plugins' credential sources keep: resolved in their own workspaces, each source told to keep those an
      // agent about to be placed holds.
      const candidates = [...offered, ...keylessNow().filter((pet) => !offered.some((each) => same(each, pet)))];
      // Its markers confirmed against the accounts as they were right before its config was read (`identities`, else the
      // read in force's): an account changed since gives nothing from that read.
      staged = sourceValues.prepare(household.houses, (house, secret) => candidates.some((pet) => pet.house === house && (pet.secrets ?? []).some((each) => each.name === secret)), options.identities ?? appliedIdentities, { placed: candidates, keys: household.keys });
      // The key sources' first looks done: one snapshot of the sign-ins' tokens, which readiness and the credentials share.
      const signins = await staged.signins;
      ({ ready: wanted, unready } = readiness(offered, household.keys, signins.tokens, (source) => sourceValues.sourceOff(source)));
      noteKeyless(offered, unready, options.grow === true);
      for (const each of unready) pauseIn(pausing, each);
      // Found unable to run: no access from this moment, before anything is published or written (P2). So for an agent
      // of a paused workspace: whatever becomes of this publication, it does not run on the old one.
      revokeNow([...unready, ...pausedHeld].filter(was));
      const staging = signins.credentials(wanted);
      // Household's own throwaway VMs: their narrow allowlists, and a token each (no credentials to fill in).
      const own = [...utilities.values()];
      // Each token is issued for its agent's placement (role and parent), as the directory below has it: a name placed
      // otherwise now gets a new token; one placed twice gets one no agent has. A token from before placements is kept
      // only when its VM's labels record the same placement (`recorded`).
      const placement = (house: string, pet: string) => {
        const found = wanted.filter(each => each.house === house && each.pet === pet);
        const recorded = pets.recordedPlacement(house, pet);
        return { placement: found.length === 1 ? placementOf(profileOf(found[0]!)) : AMBIGUOUS_PLACEMENT, ...(recorded === undefined ? {} : { recorded }) };
      };
      const credentials = { ...staging, pets: [
        ...staging.pets.map(each => ({ ...each, ...placement(each.house, each.pet), ...(freshTokens.has(`${each.house}/${each.pet}`) ? { fresh: true as const } : {}) })),
        ...own.map(({ subject }) => ({ house: subject.house, pet: subject.pet, credentials: [], placement: placementOf(PROFILES.utility) })),
      ] };
      seePetTokens(); // those this publication may replace
      const result = await network.reconcile([...specsOf(household, wanted, options.paused), ...own], credentials, access);
      // First, before anything else may throw: the gateway's rules and files are these now, so the sources' secrets'
      // and the sign-ins' files follow what is staged now (N4), a withdrawal finds every file the gateway has (N3), and
      // the keepers this reload started are the ones in force (the ones before stopped).
      staged.commit(credentials);
      seePetTokens();
      for (const pet of wanted) freshTokens.delete(`${pet.house}/${pet.pet}`);
      // The same agents the gateway now has tokens for, at the same step, with those tokens: a pet the relay lets through
      // is in it, and only the token published for it now, issued for the placement it has there, gets its profile.
      directoryOf = { pets: wanted, utilities: own.map(({ subject }) => ({ house: subject.house, pet: subject.pet })), tokens: result.tokens };
      directory = agentDirectory(directoryOf.pets, directoryOf.utilities, directoryOf.tokens);
      notePlacements(wanted);
      subjects = result.subjects;
      allowances.follow(wanted, household.keys, household.timezone);
    } catch (error) {
      staged?.cancel();
      rollBack(pausing, held, [...unready, ...pausedHeld], was);
      // The old publication is still in force, but none of it for what was found unready, or is paused: its access goes
      // all the same, at once; what was being typed to it settles only after that.
      dropAccess([...unready, ...pausedHeld].filter(was), false);
      await Promise.all(pausing.holds);
      throw error;
    }
    pausing.settled = true;
    // What the publication took away is revoked live too (whatever a connector's update does next); what a reload
    // places is admitted again.
    revokeNow(before.filter((pet) => !wanted.some((each) => each.house === pet.house && each.pet === pet.pet)));
    if (options.grow) revocations.lift(wanted);
    const removed = (list: readonly UnplacedPet[]) => list.filter((each) => !wanted.some((pet) => pet.house === each.house && pet.pet === each.pet));
    unavailable = options.grow ? [...held, ...unready] : [...removed(unavailable), ...unready.filter((each) => !unavailable.some((known) => known.house === each.house && known.pet === each.pet))];
    placed = wanted;
    // Who may act through a connection follows at once, with the gateway, before anything waits on delivery: a
    // reload's agents as it places them; a shrink's dropped ones out (`dropAccess`), and the reload that follows stops
    // their VMs (it never starts anything here).
    if (options.grow) followCallers(household.houses);
    else dropAccess(unready.filter(was), true);
    // What was being typed to the agents held settles now, once their access is gone.
    await Promise.all(pausing.holds);
    return wanted;
  };
  /**
   * Revokes `agents` in the live set every admission point checks (`revocations`), and closes their open tunnels: at
   * once, synchronously, writing nothing, so it cannot fail (P2). What records access follows, best-effort.
   */
  const revokeNow = (agents: readonly { house: string; pet: string }[]) => {
    if (!agents.length) return;
    revocations.revoke(agents);
    try { network.cut(); } catch (error) { logFailure(() => `the open tunnels of agents with no access could not all be closed now: ${loggable(error)}`); }
  };
  /**
   * The one way an agent loses its access when placement shrinks (P2): revoked live first (`revokeNow`), whatever any
   * publication does; then, each on its own and best-effort (one failing holds up none of the others, nor lifts the
   * revocation): its gateway token and credentials in the registry and policy (unless the publication that dropped them
   * succeeded: `published`), its caller directory entry, its connectors' callers (their pending work for it cancelled);
   * its VM's stop queued, and a reload after it.
   */
  const dropAccess = (gone: readonly { house: string; pet: string }[], published: boolean, reload = true) => {
    if (!gone.length) return;
    revokeNow(gone);
    const named = (each: { house: string; pet: string }) => gone.some((pet) => pet.house === each.house && pet.pet === each.pet);
    placed = placed.filter((pet) => !named(pet));
    if (!published) {
      seePetTokens();
      try { network.revoke(gone.map(({ house, pet }) => ({ house, pet }))); }
      catch (error) { logFailure(() => `${gone.map(({ house, pet }) => `${house}/${pet}`).join(", ")}: access revoked, but not recorded in the gateway: ${loggable(error)}`); }
      directoryOf = { ...directoryOf, pets: directoryOf.pets.filter((pet) => !named(pet)), tokens: directoryOf.tokens.filter((token) => !named(token)) };
      directory = agentDirectory(directoryOf.pets, directoryOf.utilities, directoryOf.tokens);
    }
    if (appliedHousehold) followCallers(appliedHousehold.houses, gone);
    // Their VMs stopped, kept, in turn with the reloads (never under one's reconcile); then a reload, once, to apply
    // what may have changed since. One that fails again queues no other.
    // Each as it was dropped: its incarnation then. A reload ahead of the stop may have placed it again since.
    const dropped = gone.map(({ house, pet }) => ({ house, pet, incarnation: records.incarnations.current(house, pet)?.id }));
    void enqueue(async () => {
      for (const { house, pet, incarnation } of dropped) {
        const still = !placed.some((each) => each.house === house && each.pet === pet) && delivery.isHeld(house, pet) && records.incarnations.current(house, pet)?.id === incarnation;
        if (!still) continue;
        try { if (await pets.stopKept(house, pet)) { delivery.stopped(house, pet); events.info(`bot ${house}/${pet}: stopped, not started: it cannot run now`); } }
        catch (error) { logFailure(() => `bot ${house}/${pet}: its VM could not be stopped: ${loggable(error)}`); }
      }
    }).catch(() => {});
    if (reload) retryReload();
  };
  /** A reload after a shrink, queued once: one that fails, and shrinks again, queues no other. */
  let retrying = false;
  const retryReload = () => {
    if (retrying) return;
    retrying = true;
    void applyConfig().catch(() => {}).finally(() => { retrying = false; });
  };
  /**
   * The agents the last placements found unready (`readiness`: their sign-in had no token), as placed: what status
   * names their key by (`signedOutKeys`) while they are unavailable, and what a token that comes back places again.
   */
  let keyless: PlacedPet[] = [];
  const same = (a: { house: string; pet: string }, b: { house: string; pet: string }) => a.house === b.house && a.pet === b.pet;
  const noteKeyless = (offered: readonly PlacedPet[], unready: readonly UnplacedPet[], grow: boolean) => {
    const found = offered.filter((pet) => unready.some((each) => same(each, pet)));
    keyless = grow ? found : [...keyless.filter((pet) => !offered.some((each) => same(each, pet))), ...found];
  };
  /** Those of them unavailable now. */
  const keylessNow = () => keyless.filter((pet) => unavailable.some((each) => same(each, pet)) && !placed.some((each) => same(each, pet)));
  /** The bots placed on sign-in `key` that never run without its token (`withoutToken: "refuse"`). */
  const refusingOn = (key: string) => placed.filter((pet) => {
    const value = appliedHousehold?.keys.find((each) => each.name === key)?.value;
    return pet.key === key && value !== undefined && sourceUseOf(pet.agent, value)?.withoutToken === "refuse";
  });
  /** Each sign-in whose token went, with its grace period's timer. */
  const lapsing = new Map<string, ReturnType<typeof setTimeout>>();
  const signinGraceMs = deps.signinGraceMs ?? SIGNIN_GRACE_MS;
  /**
   * The reload that places again the agents waiting for a sign-in whose token is back. Never lost: asked while one runs,
   * one more follows it, which goes only if some agent still waits on a key with a token then (so it never loops).
   */
  const placeAgain = coalesced(() => applyConfig(), () => keylessNow().some((pet) => sourceValues.hasToken(pet.key)));
  /**
   * A key's live token came back or went (the gateway already has it so). Lost: once the grace period is over with
   * none back, the placement step grants use runs, finding its bots that never run without one unready (unavailable,
   * needing their key), and each one's chat says so, once per lapse (a lapse's timer runs once). Back within it: nothing
   * changes. Back later: the reload that places them again, decided once the step under way (told from inside a
   * placement's commit) is over and what is placed says so. A sign-in its bots run without (`empty`) stays placed: the gateway answers their
   * requests 503 until it has one, and they answer again the moment it does, with no restart.
   */
  const tokenChanged = (key: string, has: boolean) => {
    if (has) {
      clearTimeout(lapsing.get(key));
      lapsing.delete(key);
      void enqueue(async () => {
        if (sourceValues.hasToken(key) && keylessNow().some((pet) => pet.key === key)) placeAgain();
      }).catch(() => {});
      return;
    }
    const waiting = () => keylessNow().filter((pet) => pet.key === key);
    if (lapsing.has(key) || (refusingOn(key).length === 0 && waiting().length === 0)) return;
    const timer = setTimeout(() => {
      lapsing.delete(key);
      void enqueue(async () => {
        const household = appliedHousehold;
        if (!household || sourceValues.hasToken(key)) return;
        if (refusingOn(key).length) await applyPlacement(household, placed);
        // Its source turned off (now, or within the grace period) is no lapse (p6-design.md §4.9): its bots are told so at
        // the reload that finds it off (`toldSourceOff`), never "sign in again".
        const value = household.keys.find((each) => each.name === key)?.value;
        const source = value === undefined ? undefined : signinSourceOf(value);
        if (source !== undefined && sourceValues.sourceOff(source)) return;
        // Whichever step found it gone (this one, or a reload or grant meanwhile): their chats are told, never holding up
        // the queue (a messenger slow or failing). A bot of a paused workspace is said to be paused instead, not this.
        const gone = lapseNoticeTargets(waiting(), heldHouses);
        const use = (pet: PlacedPet) => sourceUseOf(pet.agent, household.keys.find((each) => each.name === key)?.value ?? "");
        const label = (pet: PlacedPet) => use(pet)?.marker.label ?? "sign-in";
        for (const pet of gone) {
          events.info(`bot ${pet.house}/${pet.pet}: unavailable: key '${key}' (${label(pet)}) has no token; its chat is told`);
          void chat.notice(pet.house, pet.pet, signinLapsedNotice(lifecycleTitle(pet.house, pet.pet), key, label(pet), use(pet)?.source), "notice", "home", "html")
            .catch((error) => logFailure(() => `bot ${pet.house}/${pet.pet}: the notice that it is unavailable was not sent: ${loggable(error)}`));
        }
      }).catch((error) => logFailure(() => `key ${key}: its bots could not be held for want of its token: ${loggable(error)}`));
    }, signinGraceMs);
    timer.unref?.();
    lapsing.set(key, timer);
  };
  const stopLapses = () => { for (const timer of lapsing.values()) clearTimeout(timer); lapsing.clear(); };
  /** The reload a reader asked for (`askReload`), and the count of config reads (`readCount`) when it was: until that changes, it has read nothing. */
  let asked: { reads: number } | undefined;
  /**
   * A reload asked by a reader that found a config that would pause a workspace (`pausedReason`). One asked already
   * that has not read the config yet reads the newest: joined. One that has read it may have read an older one: one
   * more is queued. It skips itself if the config is still the one the last reload failed on or stopped early for
   * (`failedOn`), so readers that keep finding it (the scout timer, every 30 s) never make reloads loop.
   */
  const askReload = () => {
    if (asked && asked.reads === readCount) return;
    const mine = { reads: readCount };
    asked = mine;
    void reload({ unlessFailed: true }).catch((error) => logFailure(() => `reload failed: ${loggable(error)}`)).finally(() => { if (asked === mine) asked = undefined; });
  };
  /**
   * What may act through a connection now: the workspaces without the agents that cannot run (their saved bindings
   * stay); a connector whose callers were lost cancels the work under way for them (`callersLost`).
   */
  const followCallers = (houses: House[], dropped: readonly { house: string; pet: string }[] = []) => {
    followBindings(houses);
    const live = withoutUnplaced(houses, [...unavailable, ...dropped]);
    // Each on its own (`buildConnectors`): one that fails (its store) is degraded and refuses every caller until a
    // reload updates it, and never keeps the others' callers as they were. Who has no access is refused by every
    // connector meanwhile all the same (`revocations`).
    for (const connector of connectors) connector.setHouses(live);
    pluginConnectors?.setHouses(live);
    // The tool providers that failed asked again: a connector made or working again since offers its tools at once.
    agentHandle?.retry();
  };
  /**
   * Household's records of who uses each connection, before any connector hears of the workspaces: at the first reload
   * (and each after, until it succeeds), what older Households chose is taken in from the lists they keep (re-adoption,
   * p4-design.md §7.3); at every reload, a removed workspace's bindings go (a kind not running keeps its connections to
   * forget once it does).
   */
  const followBindings = (houses: readonly House[]) => {
    if (!connectorBindings.usable()) {
      try {
        const report = connectorBindings.adopt(records, legacyLists, houses);
        const label = (provider: string) => kinds.find((kind) => kind.provider === provider)?.label ?? provider;
        for (const each of report.adopted) events.info(adoptedLine(label(each.provider), each.account));
        for (const each of report.left) events.info(`connector ${label(each.provider)}: bot ${each.house}/${each.name} was bound to account ${each.account} in an older Household, but no bot of that name is here now: it is left out`);
        for (const each of report.removed) events.info(`connector ${label(each.provider)}: a connection gone from its list (disconnected in an older Household) has no bots now`);
        for (const each of report.unreadable) events.error(`connector ${label(each.provider)}: its list of connections can't be read (${each.why}): its connections and their bots are left as they were (house doctor)`);
      } catch (error) {
        logFailure(() => `connectors: ${loggable(error)}: no bot can use any connector until Household can read its records (it tries again at each reload)`);
      }
    }
    try {
      for (const each of connectorBindings.follow(houses, (provider) => connectors.some((connector) => connector.provider === provider))) {
        if (each.pending) events.info(`connector ${kinds.find((kind) => kind.provider === each.provider)?.label ?? each.provider}: a removed workspace's connection is kept to forget once it runs again`);
      }
    } catch (error) { logFailure(() => `connectors: a removed workspace's bindings could not be dropped now: ${loggable(error)}`); }
  };
  // Once, as Household moves a pet's instruction link (an update, a harness switch): its session started from the
  // old one, and its notes may still name it.
  pets.onInstructionsMoved((house, pet, path, retired) => {
    delivery.send(house, pet, { origin: "internal", text: instructionsMovedNotice(path, retired) });
  });
  // What a bot runs on once a launch of it took effect: the one model and effort a typo may fall back to.
  pets.onLaunched((pet) => {
    const own = records.incarnations.current(pet.house, pet.pet);
    if (own) lastGood.set(own.id, { harness: pet.agent.name, model: pet.model, ...(pet.reasoningEffort === undefined ? {} : { reasoningEffort: pet.reasoningEffort }) });
  });
  // Asked before each launch of a reconcile: what is placed may have shrunk since it began.
  // And right before the launch itself, after every await of its preparation (a scout run whose calling bot lost its
  // access meanwhile included).
  pets.onLaunchGate((house, pet) => placed.some((each) => each.house === house && each.pet === pet) && !delivery.isHeld(house, pet) && !scouts.lapsed(pet) && !(holds?.blocksAgent(house, pet) ?? false));
  // A scout's VM is made only by its initial placement: a later reload that would make one (gone, or to be replaced)
  // fails it, and its run ends (`ScoutVmGone`), never going on blank.
  pets.onScoutMakeGate((house, pet) => scouts.mayMake(house, pet));
  // A held scout's VM stopped (its memory gone from then on: recorded at the confirmed stop), and started again: told
  // after the reload (`restartTold`).
  pets.onStoppedKept((house, pet) => scouts.vmStopped(house, pet));
  pets.onScoutStartedAgain((house, pet) => scouts.vmStartedAgain(house, pet));
  // A VM a backup holds: no lifecycle call for it, its disable and kept stop lapse, an owner's restart refuses.
  pets.onBackupHeld((vm) => holds?.blocksVm(vm) ?? false);
  // Secrets affect gateway substitution immediately. Placeholder env vars refresh at the next VM start.
  const applySecrets = () => enqueue(async () => {
    if (!appliedHousehold) throw new HouseholdError("Household is not ready");
    // Every account's revision right before the config is read: its markers are confirmed against them.
    const identities = sourceAccounts.identities();
    const written = await config.load();
    lastRead = written;
    seeConfig(written);
    await credentials.now();
    // A workspace paused, or one its config as read now would pause, takes no new or changed secret (the reload this
    // queues pauses it): only those applied that its config still has exactly as they were; what it removed or rotated
    // goes at once.
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const applied = (house: House) => (appliedHousehold?.houses.find(each => each.name === house.name)?.secrets ?? []).filter(secret => (house.secrets ?? []).some(each => same(each, secret)));
    const latest = { ...written, houses: written.houses.map(house => pausedReason(house, written) === undefined ? house : { ...house, secrets: applied(house) }) };
    // "Scouts may use" bound to a secret changed since is void (amendment 6), in a paused workspace too (its config as
    // written: voiding only narrows); a scout run using it ends as it is placed.
    // Against the config as it is now, under its lock (never `written`, which an opt-in made since may postdate).
    try { await config.withCurrent((current) => { scoutAccess.follow(current.houses, records.keysWithPrefix(SCOUT_ACCESS_PREFIX)); routines.follow(current.houses); }); }
    catch (error) { events.error(`scouts' secret access not checked: ${(error as Error).message}`); }
    // A workspace deleted and made again under its name since the config was last applied (its revision moved): its new
    // secrets are never merged into its earlier namesake's bots, still placed. They get none until the full reload this
    // queues places the new one's.
    // Records that can't be read: no workspace is created or deleted through Household meanwhile (both refuse), so none moved.
    let revisions: Map<string, string> | undefined;
    try { revisions = sourceAccounts.revisions(); } catch { revisions = undefined; }
    const remade = new Set(revisions ? appliedHousehold.houses.filter((house) => (revisions.get(house.name) ?? INITIAL_REVISION) !== (appliedRevisions.get(house.name) ?? INITIAL_REVISION)).map((house) => house.name) : []);
    if (remade.size) void applyConfig().catch(() => undefined);
    const household = { ...appliedHousehold, houses: appliedHousehold.houses.map(house => ({ ...house, secrets: remade.has(house.name) ? [] : latest.houses.find(each => each.name === house.name)?.secrets ?? [] })) };
    // Each agent placed keeps what it runs on; only its secrets follow the config (none for one that left it).
    const refreshed = placeEffective(agents, scouts.expanded(sideworkers.expanded(placeable(latest).household)), channelRegistry.kinds(), lastOf, promptSections).placed;
    // One kept as it is (its harness not working) is not in `refreshed`: it keeps those of its secrets its config still has as they were.
    const wanted = placed.map(pet => ({ ...pet, secrets: remade.has(pet.house) ? [] : refreshed.find(p=>p.house===pet.house&&p.pet===pet.pet)?.secrets ?? (keptNow.some((each) => same(each, pet)) ? keptSecrets(pet, latest.houses.find((house) => house.name === pet.house), scoutMay) : []) }));
    await applyPlacement(household, wanted, [], { identities });
    appliedHousehold = household;
    appliedIdentities = identities;
    seeConfig(household);
  });
  const { networkRequests, secretRequests, volumeRequests, scoutSecretRequests, previews } = wireRequests({
    deps, chat, delivery, scouts, active, agents, botErrors: botError, paused: (house, household) => pausedReason(house, household),
    network: {
      policy: (house, pet) => {
        // A paused workspace's bots get no grant: an approval decided meanwhile, temporary or permanent, finds none.
        if (pausedReason(house) !== undefined) return undefined;
        const configured = appliedHousehold?.houses.find(({ name }) => name === house);
        const own = placed.find((p) => p.house === house && p.pet === pet && profileOf(p).network === "own");
        if (own) return agentSubjects([own])[0]?.policy;
        return configured?.pets.some(({ name }) => name === pet) ? houseSubject(configured, placed).policy : undefined;
      },
      changed: (staged) => enqueue(async () => {
        if (!appliedHousehold) return new Set<string>();
        const latest = await config.load();
        lastRead = latest;
        seeConfig(latest);
        // Only network settings change here: approvals and expiry never restart pets or their dialogs. A workspace paused,
        // or one its config as read now would pause, takes nothing new from it (the reload this queues pauses it), and no
        // grant of it is published: the verdict of this read is the one the publication goes by, and the one returned.
        const paused = new Set(heldHouses.keys());
        const household = { ...appliedHousehold, houses: appliedHousehold.houses.map((house) => {
          const now = latest.houses.find(({ name }) => name === house.name);
          if (now && pausedReason(now, latest) === undefined) return { ...house, network: now.network };
          paused.add(house.name);
          return house;
        }) };
        // A grant staged for this publication goes into it alone, unless its workspace is paused by this read. Right before
        // it is used, synchronously: its request not cancelled, the bot that asked still the live one, still admitted (B9's
        // fence); else it is dropped, never saved. Then saved, then published, in this step (no other publication runs in
        // between): one that cannot be saved is published nowhere, one whose publication fails is taken back.
        const carried = staged && !paused.has(staged.house) && staged.stillAsked() ? staged : undefined;
        carried?.keep();
        try { await applyPlacement(household, placed, [], { paused }); }
        catch (error) { try { carried?.drop(); } catch { /* not saved again: the next publication still has none of it in force */ } throw error; }
        appliedHousehold = household;
        seeConfig(household);
        return paused;
      }),
    },
    applySecrets, applyConfig: () => applyConfig(), forgetRelaunch: (house, pet) => forgetRelaunch(house, pet),
    applied: () => appliedHousehold, placed: () => placed,
  });
  pets.progress.onSlow(operation => {
    const target = operation.house && operation.pet ? `bot ${operation.house}/${operation.pet}` : "Household";
    const text = `${target}: still waiting for ${operation.phase} after ${Math.floor(operation.elapsedMs / 1000)}s${state === "starting" ? "; startup is incomplete and scheduled tasks are waiting" : ""}`;
    events.error(text);
    const targets = operation.house && operation.pet ? [{ house: operation.house, pet: operation.pet }]
      : (appliedHousehold?.houses ?? []).flatMap(house => {
        const pet = house.pets.find(pet => pet.enabled !== false && roleOf(pet) === "bot");
        return pet ? [{ house: house.name, pet: pet.name }] : [];
      });
    for (const { house, pet } of targets) void chat.notice(house, pet, text, "notice", "home").catch(() => {});
  });
  pets.onLog({ info: (text) => events.info(text), error: (text) => events.error(text) });
  pets.builtinSkillsFrom(() => guestSkills.source());
  // A reload that restarts a bot says why: what in its launch changed (names only), or a new image or mounts.
  pets.onRelaunch((house, pet, why) => events.info(`bot ${house}/${pet}: restarting to apply ${why.kind === "recreate" ? "a new image or mounts" : launchWords(why.changed)}`));
  /**
   * Bots a reload found with a changed launch it did not apply at once, and how each is being restarted:
   * - `idle`: only their instructions changed (a feature toggled): relaunched by a reload the next time they are idle,
   *   messages reaching them meanwhile as ever; held only from that moment until the reload has relaunched them;
   * - `notice`: anything else (model, permission mode, effort, key) while they work, or `idle` past its deadline: the
   *   restart with notice (save your work, then restart), at once.
   * Restart now, a stop and a restart with notice of the bot's own supersede it. Shown as restarting meanwhile.
   */
  const relaunches = new Map<string, { how: "idle" | "notice"; release: () => void; held: boolean; cancelDeadline: () => void }>();
  const relaunchClock = deps.relaunchClock ?? CLOCK;
  const immediate = restartsAtOnce;
  pets.onRelaunchGate((house, pet) => {
    const pending = relaunches.get(`${house}/${pet}`);
    if (pending) return pending.how === "idle" && pending.held;
    // Idle as delivery tells it: nothing typed to it unanswered, so no message is lost with the old session.
    if (!delivery.idle(house, pet)) return false;
    // And kept so: delivery is held from this moment until the reload is over (relaunched, or failed), so nothing is
    // typed to the VM being stopped.
    const name = `${house}/${pet}`;
    gateHolds.get(name)?.();
    gateHolds.set(name, delivery.atIdle(house, pet, () => {}).release);
    return true;
  });
  /** Holds a reload's relaunches took (`onRelaunchGate`), let go at the reload's end. */
  const gateHolds = new Map<string, () => void>();
  const releaseGateHolds = () => {
    for (const release of gateHolds.values()) release();
    gateHolds.clear();
  };
  /** A pending relaunch of the bot, ended: its hold let go, its deadline off. */
  const forgetRelaunch = (house: string, pet: string) => {
    const pending = relaunches.get(`${house}/${pet}`);
    if (!pending) return;
    relaunches.delete(`${house}/${pet}`);
    pending.cancelDeadline();
    pending.release();
  };
  const restartWithNotice = (house: string, pet: string, changed: readonly string[] | undefined) => {
    const name = `${house}/${pet}`;
    const entry = { how: "notice" as const, release: () => {}, held: false, cancelDeadline: () => {} };
    relaunches.set(name, entry);
    events.info(`bot ${house}/${pet}: restarts now to apply ${launchWords(changed)}, saving its work first`);
    void environment.restartEnvironment(house, pet, "notify")
      .catch((error: Error) => events.error(`bot ${house}/${pet}: the restart to apply its new launch failed: ${error.message}`))
      .finally(() => { if (relaunches.get(name) === entry) relaunches.delete(name); });
  };
  /** Restarts each bot `deferred` names as its change asks; forgets those no longer waiting (relaunched, or changed back). */
  const awaitRelaunches = (deferred: readonly { house: string; pet: string; changed?: string[] }[]) => {
    for (const { house, pet, changed } of deferred) {
      const name = `${house}/${pet}`;
      const pending = relaunches.get(name);
      // A restart under way restarts it with its launch as it is then: nothing more to do.
      if (pending?.how === "notice" || environment.isRestarting?.(house, pet)) continue;
      // Anything but its instructions (a permission mode, a model) never waits: it supersedes a relaunch waiting for idle.
      if (immediate(changed)) { forgetRelaunch(house, pet); restartWithNotice(house, pet, changed); continue; }
      if (pending) continue;
      const entry = { how: "idle" as const, release: () => {}, held: false, cancelDeadline: () => {} };
      relaunches.set(name, entry);
      events.info(`bot ${house}/${pet}: restarts to apply ${launchWords(changed)} once it is idle`);
      // Not relaunched in time (still busy, or held by a reload that never came through): with notice, at once.
      entry.cancelDeadline = relaunchClock.after(RELAUNCH_DEADLINE_MS, () => {
        if (relaunches.get(name) !== entry) return;
        forgetRelaunch(house, pet);
        restartWithNotice(house, pet, changed);
      });
      entry.release = delivery.atIdle(house, pet, () => {
        if (relaunches.get(name) !== entry) return;
        entry.held = true;
        // A reload that fails (its own failure is logged) lets go of the bot: messages go on, the next reload tries again.
        void applyConfig().catch(() => {
          if (relaunches.get(name) !== entry) return;
          forgetRelaunch(house, pet);
          events.error(`bot ${house}/${pet}: not restarted to apply ${launchWords(changed)}, as the reload failed; messages reach it as before, and the next reload tries again`);
        });
      }).release;
    }
    for (const [name, entry] of relaunches) {
      if (entry.how === "notice" || deferred.some(({ house, pet }) => `${house}/${pet}` === name)) continue;
      const [house, pet] = name.split("/") as [string, string];
      forgetRelaunch(house, pet);
    }
  };
  const lifecycleTitle = (house: string, pet: string) => petDisplay(appliedHousehold?.houses.find(item => item.name === house)?.pets.find(item => item.name === pet) ?? { name: pet });
  const announceStopped = async ({ house, pet }: { house: string; pet: string }) => {
    events.info(`bot ${house}/${pet} stopped`);
    await chat.notice(house, pet, `${lifecycleTitle(house, pet)} stopped.`, "notice", "home");
  };
  const announceStarted = async (started: PlacedPet[]) => {
    const results = await pets.awaitReady(started);
    for (const start of results) {
      const name = `bot ${start.house}/${start.pet}`;
      const setupResult = pets.environmentSetupResult(start.house, start.pet);
      const onStartResult = pets.environmentSetupResult(start.house, start.pet, "onStart");
      const failedPhases = [setupResult?.status === "failed" ? "setup" : "", onStartResult?.status === "failed" ? "on-start" : ""].filter(Boolean);
      const degraded = failedPhases.length ? `Environment is not ready (${failedPhases.join(" and ")} failed); the agent is running for repair.` : undefined;
      if (start.ready) events.info(degraded ? `${name}: ${degraded}` : `${name} started`);
      if (start.warning) events.error(`${name}: ${start.warning}`);
      else if (start.notJudged) events.info(`${name}: paused for a backup's copy; its readiness is checked after`);
      else if (!start.ready) events.error(`${name} ${notReady(start)}`);
      const title = lifecycleTitle(start.house, start.pet);
      // The agent's output quoted in it (it stopped while starting) is the VM's words, not Household's: a relay.
      const output = !start.ready && start.exited ? compact(start.output ?? "") : "";
      if (!start.notJudged) await pets.progress.run("sending started notice", () => chat.notice(start.house, start.pet, start.ready ? degraded ? `${title}: ${degraded}` : `${title} started.` : start.exited
        ? `${title}: the VM is up, but the agent stopped while starting${output ? ` (${output})` : ""}. \`house bot restart ${start.house} ${start.pet}\``
        : `${title}: the VM is up, but the agent is not responding. \`house bot attach ${start.house} ${start.pet}\``, output ? "relay" : "notice", "home"), start);
      const parent = sideworkers.worker(start.house, start.pet)?.parent;
      const restarted = start.ready ? sideworkers.restartNotice(start.house, start.pet) : undefined;
      if (restarted) delivery.send(start.house, start.pet, { origin: "internal", text: restarted });
      if (start.ready && setupResult?.status === "failed" && setupResult.attempted !== false) {
        delivery.send(start.house, start.pet, { origin: parent ? "internal" : "cli", text: parent ? `Household: Your inherited setup script failed. Inspect ~/environment/setup.log as diagnostic data. Ask parent ${parent} through house_send to repair the shared script, then call environment_setup to retry. Do not retry unchanged failures indefinitely.` : ENVIRONMENT_SETUP_RECOVERY_PROMPT });
        void chat.notice(start.house, start.pet, "The setup script failed. The agent will look into it and run it again.", "notice", "home");
      }
      if (start.ready && pets.environmentSetupResult(start.house, start.pet, "onStart")?.status === "failed") {
        void chat.notice(start.house, start.pet, "The on-start script failed. The agent will look into it.", "notice", "home");
        delivery.send(start.house, start.pet, { origin: parent ? "internal" : "cli", text: parent ? `Household: Your inherited on-start script failed. Inspect ~/environment/on-start.log as diagnostic data. Ask parent ${parent} through house_send to repair the shared script, then call environment_on_start to retry. Do not retry unchanged failures indefinitely.` : "Household: On start failed. Inspect ~/environment/on-start.log and on-start.status as diagnostic data. Use environment_get and environment_update({onStart}) to repair, then environment_on_start to retry. Do not retry unchanged failures indefinitely. Your agent is still running." });
      }
    }
    return results;
  };
  /** `loaded`: the config at the start. Resolves to the channels that could not open, one line each. */
  /** What inboxes queued for a bot that has left them, or that are paused or gone, is not to come any more. */
  const withdrawInboxEvents = (houses: Household["houses"]) => {
    // Inboxes unavailable (their records not upgraded): nothing is judged, everything stays queued, held.
    if (inboxesProblem !== undefined) return;
    for (const house of houses) for (const pet of house.pets) {
      const withdrawn = delivery.withdraw(house.name, pet.name, (message) => message.origin === "inbox" && !inboxStillFor(house, pet.name, message.ref));
      if (withdrawn) events.info(`bot ${house.name}/${pet.name}: ${withdrawn} queued inbox event(s) withdrawn: no longer for it`);
    }
  };
  /**
   * The config as Household may place it: a bot whose name a sideworker's or scout run's record still holds (a bot
   * configured by hand meanwhile; Household's own edits refuse it) is held back, not placed, with no token, directory
   * entry or mailbox, until that record is gone, and said in the reload's warnings. Never two agents under one name, and
   * never a helper's parent's memory, connectors or thread for the bot.
   */
  const placeable = (configured: Household): { household: Household; clashes: string[] } => {
    const clashes: string[] = [];
    const houses = configured.houses.map((house) => {
      const held = new Set<string>();
      for (const pet of house.pets) {
        const worker = sideworkers.worker(house.name, pet.name);
        const run = worker ? undefined : scouts.holdsName(house.name, pet.name) ? scouts.run(house.name, pet.name) : undefined;
        if (!worker && !run) continue;
        held.add(pet.name);
        clashes.push(`workspace ${house.name}: bot ${pet.name} clashes with running ${worker ? `sideworker ${worker.name} of ${worker.parent}` : `scout ${run!.id} of ${run!.parent}`}; close it first (the bot is not started until then)`);
      }
      return withoutPets(house, held);
    });
    return { household: clashes.length ? { ...configured, houses } : configured, clashes };
  };
  /**
   * This Household's VMs no reload places and none is to delete, as last listed: kept, stopped, for the owner. None
   * before the first reload has placed anything (then every VM would look kept).
   */
  const keptVms = (): KeptVm[] => {
    if (!appliedHousehold) return [];
    const intents = deletions.all().filter((intent) => intent.phase !== "proposed" || intent.needsOwner !== undefined);
    const named = (house: string, pet: string) => (each: { house: string; pet: string }) => each.house === house && each.pet === pet;
    // An unavailable bot's VM is its own still, stopped while it cannot run: never listed as kept out of the config.
    const listed = pets.kept([...placed, ...unavailable]).map((vm): KeptVm => {
      const intent = intents.find((each) => named(vm.house, vm.pet)(each) && each.vm === vm.vm);
      return { ...vm, ...(intent ? { deletion: deletionView(intent) } : {}) };
    });
    const left = intents.filter((intent) => !listed.some((vm) => named(intent.house, intent.pet)(vm) && vm.vm === intent.vm)).map((intent): KeptVm => ({
      house: intent.house, pet: intent.pet, state: placed.some((each) => each.house === intent.house && each.pet === intent.pet) ? "placed" : "gone",
      ...(intent.vm ? { vm: intent.vm } : {}), deletion: deletionView(intent),
    }));
    return [...listed, ...left];
  };
  /** Agents' incarnations: what a bot's (and its sideworkers') things are bound to, never a reusable name (D-37). */
  const incarnations = records.incarnations;
  /**
   * The sideworkers whose private homes are the bot's: those its incarnation `parent` spawned whose home is recorded as
   * theirs still (never one another agent under the name took up since). Recorded, never inferred: a home with no
   * recorded owner is never taken.
   */
  const ownedWorkers = (house: string, pet: string, parent: string | undefined): string[] =>
    parent ? incarnations.children(parent).filter((child) => child.name !== pet && incarnations.owner(house, child.name) === child.id).map((child) => child.name) : [];
  /**
   * Whether the home under the name is there and not to be taken by a new agent of the name: it has no recorded owner
   * (nothing says whose it is), or its owner is retired (a former agent's, to be archived first). One that cannot be
   * looked at counts as such.
   */
  const homeOfAnother = async (house: string, name: string): Promise<boolean> => {
    if (!attributed) return false; // nothing is refused for whose a home is before the homes are attributed
    const owner = incarnations.owner(house, name);
    if (owner !== undefined && incarnations.byId(owner)?.retired === undefined) return false;
    try { return await homeArchive.exists(homeVolume(house, name)); } catch { return true; } // home-paths: looks whether a home is there
  };
  /** Whether the bot's own home is its incarnation's, as recorded: never inferred (a home with no owner is nobody's to take). */
  const ownsHome = (house: string, pet: string, incarnation: string | undefined): boolean => !!incarnation && incarnations.owner(house, pet) === incarnation;
  /**
   * Why the name cannot be a new bot now (one owner per name, D-37): a running sideworker or scout run holds it, it is
   * a helper's live incarnation's, a deletion of it is in force, or the home under it is unresolved (nothing says whose
   * it is). A record not in force (skipped, waiting for the owner) is no hold, nor a bot's live or dormant incarnation:
   * a bot taken out by hand and put back is the same bot.
   */
  const nameInUse = (house: string, name: string): string | undefined => {
    const helper = (parent: string | undefined, what: string) => `this name is in use by ${what}${parent ? ` of ${parent}` : ""}; pick another name or wait until it is gone`;
    const worker = sideworkers.worker(house, name);
    if (worker) return helper(worker.parent, "a sideworker");
    if (scouts.holdsName(house, name)) return helper(scouts.run(house, name)?.parent, "a scout run");
    const live = incarnations.current(house, name);
    if (live && live.role !== "bot") return helper(live.parent ? incarnations.byId(live.parent)?.name : undefined, "a sideworker");
    if (deletions.has(house, name)) return "an earlier deletion of this name is still being carried out; pick another name, or wait until it is done (`house kept` shows how it goes)";
    if (unresolvedHomes.some((home) => home.house === house && home.name === name)) return `the home folder ${homeArchive.home(homeVolume(house, name))} is from before Household recorded whose each home is, and nothing says whose it is; move it out of that folder, or delete it, first`; // home-paths: names a home to the owner
    // A deleted bot's data a plugin on still keeps (its drain failing): a new bot of the name would find it. One off
    // drains its rows as it is turned on, before anything of it registers, so its rows hold no name.
    const keeper = pendingNames(house).find((row) => row.pet === name && plugins.isOn(row.plugin))?.plugin;
    if (keeper) return `a deleted bot of this name still has data in plugin ${plugins.label(keeper)} that could not be cleared yet; pick another name, or finish it first: \`house plugin pending ${keeper}\` (Settings → Plugins) shows it, and finishing it without its archive clears it`;
    return undefined;
  };
  // Removals run on the reload queue, after a fresh listing of the VMs: no VM is created meanwhile, and none is missed.
  /** The deleted bots' names of a workspace whose data a plugin installed still keeps (`plugin_pending`), by plugin. */
  function pendingNames(house: string): { plugin: string; pet: string }[] {
    try { return (pluginRecords.pendingIn?.(house) ?? []).filter((row) => plugins.knows(row.plugin)); } catch { return []; }
  }
  /**
   * The keepers of bots' data besides the records: each plugin on with `botData` (memory's among them). A deletion
   * archives and clears what each keeps of the bot; leftovers count the names each holds.
   */
  const botDataHooks = (): BotDataHook[] => plugins.botDataHooks();
  const removal: Omit<RemovalDeps, "config"> = {
    deletions, exclusive: (job) => enqueue(async () => { await pets.inventory(); return job(); }), kept: keptVms,
    outcome: (id, pet) => outcomeOf(pet, deletions.all().find((intent) => intent.id === id), endedOutcomes.get(id)),
    busy: () => queued > 0, vm: (house, pet) => pets.vmOf(house, pet),
    idleWithin: async (ms) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const out = new Promise<"out">((resolve) => { timer = setTimeout(() => resolve("out"), ms); });
      try {
        // Each job queued meanwhile waited for too, until none is left or the time is out.
        while (queued > 0) if (await Promise.race([queue.then(() => "done" as const), out]) === "out") return false;
        return true;
      } finally { clearTimeout(timer); }
    },
    // By the placement its VM was launched for; else by a worker's record or a run under the name; else a bot's.
    roleOf: (house, pet) => {
      const recorded = pets.vmOf(house, pet)?.placement?.split("/")[0];
      if (recorded === "bot" || recorded === "sideworker" || recorded === "scout") return recorded;
      return sideworkers.worker(house, pet) ? "sideworker" : scouts.run(house, pet) ? "scout" : "bot";
    }, vms: (house) => pets.vmsOf(house), heldByHelper: (house, pet) => !!sideworkers.worker(house, pet) || scouts.holdsName(house, pet),
    homeRefusal: async (house, pet, files) => {
      const own = incarnations.held(house, pet)?.id;
      return homeArchive.refusal(house, [...(ownsHome(house, pet, own) ? [pet] : []), ...ownedWorkers(house, pet, own)].map((name) => homeVolume(house, name)), files); // home-paths: a deletion's checks, on the reload queue
    },
    sideworkersOf: (house, pet) => sideworkers.list(house).filter((worker) => worker.parent === pet).map((worker) => worker.name),
    // A connection still binding it counts too: a bot taken out by hand keeps its bindings until it is deleted.
    leftBehind: async (house, pet) => records.hasBotRecords(house, pet) || botDataHooks().some((hook) => hook.holds(house).includes(pet)) || pendingNames(house).some((row) => row.pet === pet) || ownedWorkers(house, pet, incarnations.held(house, pet)?.id).length > 0 || boundToConnections(house).includes(pet) || await homeArchive.exists(homeVolume(house, pet)), // home-paths: looks whether a home is there
    leftNames: async (house) => [...new Set([...records.botsWithRecords(house), ...botDataHooks().flatMap((hook) => hook.holds(house)), ...pendingNames(house).map((row) => row.pet), ...boundToConnections(house), ...(await homeArchive.homes()).filter((home) => home.house === house).map((home) => home.name), ...incarnations.ofHouse(house).filter((each) => each.role === "bot").map((each) => each.name)])],
    // The name's live or dormant incarnation (a bot from before incarnations, out of the config): what a deletion takes.
    incarnation: (house, name) => incarnations.held(house, name)?.id,
    nameInUse,
    nameRole: (house, name) => {
      if (sideworkers.worker(house, name)) return "sideworker";
      if (scouts.holdsName(house, name)) return "scout";
      const recorded = pets.vmOf(house, name)?.placement?.split("/")[0];
      if (recorded === "sideworker" || recorded === "scout") return recorded;
      const last = incarnations.last(house, name);
      if (last) return last.role;
      return sideworkers.usedName(house, name) ? "sideworker" : recorded === "bot" ? "bot" : undefined;
    } };
  /**
   * Everything a deleted bot's name holds besides its VM, disk and home, in the records and in this daemon's memory
   * (`BotScopes`): a bot placed again under its name, even in this reload, finds none of it. Every store and service
   * that keeps something of a bot by its name is registered here (test/app/bot-scoped.test.ts scans for one missing).
   */
  /** The context blocks an agent is sent (see `memoryContext` below): read when its next message goes out. */
  const contextOf = (house: string, pet: string) => {
    if (scouts.isScout({ house, pet })) return { revision: 0, text: "" };
    // Only pets call scouts: a sideworker gets its memory without them.
    const list = sideworkers.worker(house, pet) ? "" : scoutsBlock(appliedHousehold?.houses.find((each) => each.name === house) ?? {}, routines.usable({ house, pet }).map((each) => each.name));
    return joinContext([...plugins.contextBlocks(house, memoryOwner(house, pet)), { revision: String(Bun.hash(list)), text: list }]);
  };
  const botScopes = new BotScopes({ scope: "records", forgetBot: (house, pet, incarnation) => records.forgetBot(house, pet, incarnation) }, [
    { scope: "mailbox", forgetBot: (house, pet) => delivery.forget(house, pet) },
    { scope: "chat places", forgetBot: (house, pet) => chat.forget(house, pet) },
    // Its own, and its sideworkers' (whose threads name it as their parent).
    // (its sideworkers' by their incarnations: never a name another agent lives under now).
    { scope: "placement record", forgetBot: (house, pet, incarnation) => {
      const workers = incarnation ? incarnations.children(incarnation).filter((child) => { const live = incarnations.current(house, child.name); return !live || live.id === child.id; }).map((child) => child.name) : [];
      for (const name of [pet, ...workers]) records.delete(lastPlacementKey(house, name));
      // Nor what it last ran on: a bot made again under its name never falls back to it.
      if (incarnation) for (const id of [incarnation, ...incarnations.children(incarnation).map((child) => child.id)]) lastGood.delete(id);
    } },
    { scope: "network grants", forgetBot: (house, pet) => networkRequests.forget(house, pet) },
    { scope: "secret requests", forgetBot: (house, pet) => secretRequests.forget(house, pet) },
    { scope: "folder requests", forgetBot: (house, pet) => volumeRequests.forget(house, pet) },
    { scope: "connector writes", forgetBot: (house, pet, incarnation) => connectorWrites.forgetBot(house, pet, incarnation) },
    // Earlier releases' drafts (inert): a deleted bot's go, so going back a bot made later under its name finds none.
    { scope: "scout drafts", forgetBot: (house, pet) => oldScouts.forgetBot(SCOUT_DRAFTS, house, pet) },
    { scope: "capability drafts", forgetBot: (house, pet) => oldScouts.forgetBot(CAPABILITY_DRAFTS, house, pet) },
    // Taken off every routine (each moving its revision) and every routine draft it made or is listed on gone.
    { scope: "routines", forgetBot: (house, pet, incarnation) => routines.forgetBot(house, pet, incarnation) },
    { scope: "inbox audiences", forgetBot: (house, pet) => houseInboxes.forgetBot(house, pet, records.keysWithPrefix(`house.inboxes.v1.${house}/`).map((key) => key.slice(`house.inboxes.v1.${house}/`.length))) },
    { scope: "sideworker names", forgetBot: (house, pet) => sideworkers.forgetBot(house, pet) },
    // Every connector's connections: a deleted bot bound to none (its sends and work under way cancelled).
    { scope: "connector bindings", forgetBot: (house, pet, incarnation) => everyConnector(allConnectors(), (connector) => connector.forgetBot(house, pet, incarnation)) },
    { scope: "history allowance", forgetBot: (house, pet) => histories.forgetBot(house, pet) },
    { scope: "previews", forgetBot: (house, pet) => previews.closePet({ house, pet }, "its bot was deleted") },
    { scope: "metrics", forgetBot: (house, pet) => monitoring?.forgetBot(house, pet) },
  ]);
  /**
   * The admin's edits of bots' homes, through a handle each (`homeAccess`), the bot still in the config: never one into a
   * home being moved, nor one recreating it after, nor one into a replacement's.
   */
  const adminHomes = guardedHomes(homeAccess, async (house, pet) => {
    if (!(await config.load()).houses.find((each) => each.name === house)?.pets.some((each) => each.name === pet)) throw new NotFoundError("bot not found");
  }, new PetInstructions(homesRoot(paths)), new PetSkills(homesRoot(paths))); // home-paths: the stores' folder: they write only through handles
  const botData: BotDataDeps = {
    deletions, homes: homeArchive, hooks: () => botDataHooks(),
    // A deleted bot's data a plugin still keeps (off as the deletion asked it or since, or its purge failing for a day): its
    // pending row, drained before anything of it registers when it is next on, and at each reload while it is on.
    pending: (plugin, intent) => {
      if (!pluginRecords.addPending) throw new HouseholdError(`plugin ${plugins.label(plugin)} still keeps data of ${intent.house}/${intent.pet}, and this Household keeps no plugin records to leave it pending: the deletion is tried again at the next reload`);
      const added = pluginRecords.addPending({ plugin, house: intent.house, pet: intent.pet, ...(intent.incarnation ? { incarnation: intent.incarnation } : {}), ...(intent.archive ? { archive: intent.archive } : {}) });
      if (added) events.warn(`bot ${intent.house}/${intent.pet}: its data in plugin ${plugins.label(plugin)} is ${intent.archive ? "archived and " : ""}cleared ${plugins.isOn(plugin) ? "at the next reload" : "when that plugin is next on"}`);
    },
    offKeepers: () => plugins.botDataKeepersOff(),
    ...(deps.purgeGiveUpMs === undefined ? {} : { giveUpMs: deps.purgeGiveUpMs }),
    forget: (house, pet, incarnation) => botScopes.forget(house, pet, incarnation), now: Date.now,
    workers: (house, pet, incarnation) => ownedWorkers(house, pet, incarnation), locked: (house, pet, work) => homeLocks.run(house, pet, work),
    backupHeld: (house, name) => holds?.blocksHome(house, name) ?? false,
    ownsHome, unowned: (house, name) => incarnations.owner(house, name) === undefined, attributed: () => attributed,
    superseded: (intent) => { const now = incarnations.held(intent.house, intent.pet); return intent.incarnation !== undefined && now !== undefined && now.id !== intent.incarnation; },
    release: (house, names, incarnation) => {
      if (!incarnation) return;
      const owners = new Set([incarnation, ...incarnations.children(incarnation).map((child) => child.id)]);
      for (const name of names) { const owner = incarnations.owner(house, name); if (owner && owners.has(owner)) incarnations.release(house, name, owner); }
    },
  };
  /**
   * Removes what deletions set aside in `.deleting`, in the background, one sweep at a time (one asked meanwhile runs
   * after it): only what the records say was set aside to delete, nothing when they cannot be read. What stays (a
   * removal that failed, a mount inside, anything not recorded) is told to the owner (house doctor) and swept again
   * after the next reload; it never holds a name.
   */
  let sweeping: Promise<void> | undefined;
  let sweepAgain = false;
  /** Stopping the daemon stops a sweep under way (its helper killed): the next start goes on from where it was. */
  const sweepStop = new AbortController();
  const sweepHomes = (): Promise<void> => {
    if (sweeping) { sweepAgain = true; return sweeping; }
    sweeping = (async () => {
      do {
        sweepAgain = false;
        try {
          const names = deletions.removable();
          if (!names) {
            homeLeftovers = ["the records of what to delete cannot be read: nothing set aside is removed until they are looked at"];
            continue;
          }
          // Only what may go (its move recorded as done, or its deletion over); recorded and not there, then, it is gone.
          const keep = (deletions.asides() ?? []).map((entry) => entry.name).filter((name) => !names.includes(name));
          const { removed, left, absent } = await homeArchive.sweepAside(names, { keep, signal: sweepStop.signal });
          if (sweepStop.signal.aborted) return;
          deletions.clearAsides([...removed, ...absent]);
          homeLeftovers = left.map((each) => `${homeArchive.aside(each.name)} (${each.error})`);
          for (const each of left) logFailure(() => `a deleted bot's home folder set aside at ${homeArchive.aside(each.name)} could not be removed yet (${each.error}); each reload tries again`);
        } catch (error) {
          if (sweepStop.signal.aborted) return;
          homeLeftovers = [loggable(error)];
          logFailure(() => `deleted bots' home folders could not be swept: ${loggable(error)}`);
        }
      } while (sweepAgain);
    })().finally(() => { sweeping = undefined; });
    return sweeping;
  };
  /**
   * Carries out the deletions in force, each on the VM it names, before anything is placed: each intent is done the
   * moment its VM and disk are gone, so nothing later in the reload (nor a crash) can make another carry it out on a
   * replacement. Resolves to the names this reload must not place (`heldForDeletion`).
   */
  /** What deletions ended as, by intent, for the removals that asked them (the latest ones only). */
  const endedOutcomes = new Map<string, DeletionOutcome>();
  const ended = (id: string, outcome: DeletionOutcome) => {
    endedOutcomes.set(id, outcome);
    for (const old of endedOutcomes.keys()) { if (endedOutcomes.size <= 500) break; endedOutcomes.delete(old); }
  };
  const runDeletions = async (before: ReadonlySet<string>): Promise<Set<string>> => {
    const carriedOut: DeletionIntent[] = [];
    /**
     * Whether the name is another incarnation's now than the one the intent deletes (one put in its place since: a
     * replacement): then the intent touches nothing. The intent's own one, live, dormant or retired by it, is not.
     */
    const superseded = (intent: DeletionIntent): boolean => {
      const bound = deletions.all().find((each) => each.id === intent.id)?.incarnation ?? intent.incarnation;
      const now = incarnations.held(intent.house, intent.pet);
      return bound !== undefined && now !== undefined && now.id !== bound;
    };
    /** Ends an intent the name moved on from: recorded as superseded, nothing of either agent touched. */
    const supersede = (intent: DeletionIntent) => {
      ended(intent.id, { pet: intent.pet, vm: "superseded", disk: "kept", note: "a bot was put in its place since it was asked" });
      deletions.done(intent.id);
      events.info(`bot ${intent.house}/${intent.pet}: its deletion was not carried out: the name is another bot's now; nothing was removed`);
    };
    // A bot's deletion under a name no bot can have is complete as it is: Household 0.21's removal of a workspace plans
    // one for each name its connectors' lists bind, the mark of a fail-closed entry among them (p4-design.md §7.2).
    // Nothing of it exists to delete: ended, nothing touched, said once.
    for (const intent of deletions.active()) {
      if (roleOfIntent(intent) !== "bot" || PET_NAME_PATTERN.test(intent.pet)) continue;
      deletions.done(intent.id);
      events.info(`a deletion in workspace ${intent.house} names no bot (${JSON.stringify(intent.pet)}): an older Household asked it for a connection's placeholder; nothing to delete, so it ends here`);
    }
    // One snapshot of what to delete: its names' access is revoked, and exactly those intents are carried out. One
    // asked while the revocation is published waits for the next reload (held back meanwhile: still in force). An intent
    // whose name is another's now ends first, before anything of anyone's access changes.
    const snapshot = deletions.active().filter((intent) => {
      if (roleOfIntent(intent) === "scout" || !superseded(intent)) return true;
      supersede(intent);
      return false;
    });
    // Their access first: an agent placed now under a name to delete loses its token, published (gateway and
    // directory), before its VM is touched. A failure stops here, deleting nothing. Not for a deletion recorded before
    // incarnations (`legacy`): it deletes its VM, as B5 asked, and touches no one's access.
    const current = snapshot.filter((intent) => !intent.legacy);
    const asked = new Set(current.map((intent) => `${intent.house}/${intent.pet}`));
    if (appliedHousehold && placed.some((pet) => asked.has(`${pet.house}/${pet.pet}`))) {
      const kept = placed.filter((pet) => !asked.has(`${pet.house}/${pet.pet}`));
      await applyPlacement(appliedHousehold, kept);
    }
    if (current.length) {
      // And their tokens gone from the registry for good, recorded with each intent before its VM is touched: so after a
      // restart too (no network published yet), when no publication above dropped them, a name made again gets a new one.
      seePetTokens();
      network.revoke(current.map(({ house, pet }) => ({ house, pet })));
      deletions.revoked(current.map(({ id }) => id));
      // Each intent bound to the incarnation it deletes (one recorded without: the name's live or dormant one of its
      // role): what is bound to it (a request under way, a pending change, a home) is the deleted bot's, never a
      // replacement's. It is retired only once its own VM is confirmed gone (`retireDeleted`): a deletion skipped
      // leaves it as it was. Meanwhile a deletion in force refuses its intake (inboxes, the admin's home edits).
      for (const intent of current) {
        if (roleOfIntent(intent) === "scout" || intent.incarnation) continue;
        const held = incarnations.held(intent.house, intent.pet);
        if (held?.role === roleOfIntent(intent)) deletions.bind(intent.id, held.id);
      }
      // No chat routes to them any more: a message for one now is told it is no longer in the channel, never queued.
      for (const { house, pet } of current) chat.unroute(house, pet);
    }
    /** How each intent's VM and disk went (`ended` then) and its records' end, once all else of it is done. */
    const finish = (intent: DeletionIntent, teardown: Teardown, files?: FilesOutcome) => {
      const what = `bot ${intent.house}/${intent.pet}`;
      ended(intent.id, { pet: intent.pet, vm: teardown.vm, disk: teardown.disk, ...(teardown.diskKept ? { note: `its disk ${teardown.diskKept} is kept: nothing proves whose it is` } : {}), ...files });
      if (teardown.diskKept) {
        deletions.keepDisk(intent.id, teardown.diskKept);
        events.error(`${what}: its VM was deleted; its Docker disk ${teardown.diskKept} is kept, as nothing proves whose it is any more`);
      } else deletions.done(intent.id);
      carriedOut.push(intent);
      // What the plugins keep of it is theirs to say: those on export and clear it with this (memory's memory.md among
      // them), one off says it waits for it (`pending`, logged then).
      const filesText = !files ? " (its home volume stays)" : files.files === "archived"
        ? `; its home archived in ${files.archive}, with what the plugins that are on keep of it; its scheduled tasks, its queue and those plugins' data of it cleared`
        : "; its home deleted; its scheduled tasks, its queue and the data the plugins that are on keep of it cleared";
      if (teardown.vm === "deleted" && teardown.disk === "deleted") events.info(`removed ${petContainer(intent.house, intent.pet)} and its Docker disk, as asked${filesText}`);
      else if (!teardown.diskKept) events.info(`${what}: its VM ${teardown.vm === "deleted" ? "was deleted" : "was gone already"}; its Docker disk ${teardown.disk === "deleted" ? "deleted" : teardown.disk === "absent" ? "was gone already" : "kept: not proven its"}${files ? filesText : ""}`);
      else if (files) events.info(`${what}${filesText}`);
    };
    /** A bot's deletion that takes its files, its VM confirmed gone: exactly the incarnation it was bound to is retired. */
    const retireDeleted = (intent: DeletionIntent) => {
      const bound = deletions.all().find((each) => each.id === intent.id)?.incarnation ?? intent.incarnation;
      if (bound && roleOfIntent(intent) === "bot" && intent.files) incarnations.retire(bound);
    };
    const failed = (intent: DeletionIntent, error: unknown, files: boolean) => {
      try { deletions.fail(intent.id, loggable(error)); } catch { /* it stays as it was, and is tried again all the same */ }
      logFailure(() => `bot ${intent.house}/${intent.pet}: ${files ? "its files could not be removed yet" : "its VM and Docker disk could not be deleted yet"} (each reload tries again): ${loggable(error)}`);
    };
    // First every VM and disk (a bot's sideworkers', which mount its home, among them), then what deleted bots leave.
    const purging: DeletionIntent[] = [];
    for (const taken of snapshot) {
      // As the records have it now (a phase moved on by an earlier pass is not redone); gone or set aside: nothing.
      const intent = deletions.active().find((each) => each.id === taken.id);
      if (!intent) continue;
      const what = `bot ${intent.house}/${intent.pet}`;
      // A bot's deletion that takes its files (`files`): its data goes once its VM is confirmed gone, never before.
      const purge = intent.files !== undefined && roleOfIntent(intent) === "bot" && !intent.legacy;
      // Its VM and disk dealt with already (an earlier pass, cut off or failed while its files went): not looked at again.
      if (intent.phase === "purging" && intent.teardown) {
        freshTokens.add(`${intent.house}/${intent.pet}`);
        purging.push(intent);
        continue;
      }
      try {
        // Keeping its files needs its homes movable into the archive: checked before its VM is touched, so a home that
        // went onto another disk since it was asked holds the deletion back with its VM, not halfway.
        if (purge && intent.files === "keep") {
          const refusal = await homeArchive.refusal(intent.house, [...(ownsHome(intent.house, intent.pet, intent.incarnation) ? [intent.pet] : []), ...ownedWorkers(intent.house, intent.pet, intent.incarnation)].map((name) => homeVolume(intent.house, name)), "keep"); // home-paths: a deletion's checks, on the reload queue
          if (refusal) throw new HouseholdError(refusal);
        }
        // A deletion of a bot's files alone waits, in force, while a deletion of a VM under its name is (one recorded
        // before incarnations, `Deletions.filesBeside`; one retrying when a workspace's deletion planned the files):
        // the VM goes first, then the files, never skipped for a VM about to go.
        if (!intent.vm && !intent.legacy && deletions.active().some((each) => each.id !== intent.id && each.vm && each.house === intent.house && each.pet === intent.pet)) continue;
        // One recorded before incarnations with no VM to delete has nothing left to do (B5 asked nothing more of it).
        if (intent.legacy && !intent.vm) { finish(intent, { vm: "absent", disk: "kept" }); continue; }
        const result = await pets.deleteVm({ house: intent.house, pet: intent.pet, ...(intent.vm ? { vm: intent.vm } : {}), ...(intent.disk ? { disk: intent.disk } : {}), ...(intent.legacy ? { vmOnly: true } : {}), phase: intent.phase === "proposed" ? "asked" : intent.phase === "purging" ? "vm-gone" : intent.phase }, (phase, disk) => deletions.mark(intent.id, phase, disk));
        if ("skipped" in result) {
          ended(intent.id, { pet: intent.pet, vm: "skipped", disk: "kept", note: result.skipped, ...(purge ? { files: "pending" as const } : {}) });
          deletions.skip(intent.id, result.skipped);
          events.error(`${what}: not deleted, ${result.skipped}; nothing of it was removed`);
          continue;
        }
        // Whatever is placed under its name next gets a new token: never the one the deleted VM had (one recorded before
        // incarnations revokes nothing: whoever has the name now is not its).
        if (!intent.legacy) freshTokens.add(`${intent.house}/${intent.pet}`);
        retireDeleted(intent);
        const teardown: Teardown = { vm: result.vm, disk: result.disk, ...(result.diskKept ? { diskKept: result.diskKept } : {}) };
        // The helper first, for good: a sideworker's record gone, a scout run ended, both written before the intent is
        // done. A failure (or a crash) between leaves the intent in force: the name stays held, and the next reload
        // retires it again, then clears the intent; never a live record left to bring the VM back.
        if (roleOfIntent(intent) === "sideworker") {
          sideworkers.vmDeleted(intent.house, intent.pet);
          // Its close complete: its incarnation (the one the intent was bound to) is retired, never another's.
          const bound = deletions.all().find((each) => each.id === intent.id)?.incarnation ?? intent.incarnation;
          if (bound) incarnations.retire(bound);
        }
        if (roleOfIntent(intent) === "scout") scouts.vmDeleted(intent.house, intent.pet);
        // A bot taken out by hand but still named in the config: those fields cleared once its VM is confirmed its own
        // and gone (never on a skip), recorded once done (a crash does it again: the VM step is passed through again).
        // One that cannot be (an inbox it alone gets silently) holds its deletion back, with why.
        if (intent.references === "pending") {
          await config.removeReferences(intent.house, intent.pet);
          deletions.referencesCleared(intent.id);
        }
        if (!purge) { finish(intent, teardown); continue; }
        // Recorded before anything of the bot's data goes: from here on, a crash or a failure resumes with its files.
        deletions.purging(intent.id, teardown);
        purging.push({ ...intent, phase: "purging", teardown });
      } catch (error) { failed(intent, error, false); }
    }
    // What mounts their homes is read afresh, never from an earlier listing (a restart's first pass may delete no VM).
    if (purging.length) {
      try { await pets.progress.run("reading VM inventory", () => pets.inventory()); }
      catch (error) { for (const intent of purging) failed(intent, error, true); purging.length = 0; }
    }
    for (const intent of purging) {
      try {
        // Its home is mounted by its sideworkers' VMs too: none may be left (their deletions ran above; one that failed
        // waits, and so does this). A sideworker's record with no VM is retired here: never placed for a bot made again
        // under its name.
        const workers = sideworkers.list(intent.house).filter((worker) => worker.parent === intent.pet).map((worker) => worker.name);
        if (pets.vmOf(intent.house, intent.pet)) throw new HouseholdError("a VM is under its name again: its files go once that one is deleted");
        const mounting = [...new Set([...workers, ...pets.vmsOf(intent.house).filter((name) => pets.vmOf(intent.house, name)?.placement === placementOf({ role: "sideworker", parent: intent.pet }))])].filter((name) => pets.vmOf(intent.house, name));
        if (mounting.length) throw new HouseholdError(`its home is still mounted by the VMs of its sideworkers ${mounting.join(", ")}: its files go once those are deleted`);
        for (const name of workers) sideworkers.vmDeleted(intent.house, name);
        const files = await pets.progress.run("removing the deleted bot's files", () => purgeBotData(botData, intent.id), intent);
        finish(intent, intent.teardown!, files);
      } catch (error) { if (error instanceof SupersededError) supersede(intent); else failed(intent, error, true); }
    }
    // Homes set aside are removed in the background, off the reload queue: a big one holds no reload, removal or spawn.
    void sweepHomes();
    // A helper deleted now is never placed again in this reload, whenever it was asked: a helper has no "put back".
    const held = heldForDeletion(before, carriedOut, deletions.active());
    for (const intent of carriedOut) if (roleOfIntent(intent) !== "bot") held.add(`${intent.house}/${intent.pet}`);
    return held;
  };
  // Whatever a reload held for a relaunch is let go at its end, whether it relaunched or failed. Before it is queued,
  // and again as it starts: what the config as written gives away now, a write made outside the daemon included.
  /**
   * `unlessFailed`: a reload Household asks for itself (after a shrink, for a config a reader found would pause a
   * workspace): skipped when the config is the one the last reload failed on or stopped early for, so a failure never
   * loops; any reload asked by the owner runs.
   */
  /**
   * The previews the reload job running now closed, by workspace (`Previews.reconcile`'s count, each preview once): the
   * job's own, set as it starts and read as it ends (jobs run one at a time on the queue). None outside a job.
   */
  let jobPreviewsClosed: Map<string, number> | undefined;
  const reload = async (options: { unlessFailed?: boolean; unlessStopping?: boolean } = {}) => (await reloadReporting(options)).warnings;
  /** A reload, and what its own job did to previews: per workspace, how many it closed (none for a job skipped). */
  const reloadReporting = async (options: { unlessFailed?: boolean; unlessStopping?: boolean } = {}): Promise<{ warnings: string[]; previewsClosed: ReadonlyMap<string, number> }> => {
    await refreshWritten();
    const { warnings, previewsClosed } = await enqueue(async () => {
      const closed = jobPreviewsClosed = new Map<string, number>();
      // A plugin's reload (a turn-off's finish, a window closing) is none once the stop has begun: checked here, in the
      // job, after the config lock was waited for, so it never turns on plugins the stop has turned off.
      if (options.unlessStopping && stoppingNow) { jobPreviewsClosed = undefined; return { warnings: [] as string[], previewsClosed: closed }; }
      try {
        if (options.unlessFailed && failedOn !== undefined && failedOn === await config.digest()) return { warnings: [] as string[], previewsClosed: closed };
        return { warnings: await refreshWritten().then(() => reloadJob()).finally(() => { inboxRelease.inReload = false; return releaseGateHolds(); }), previewsClosed: closed };
      } finally { jobPreviewsClosed = undefined; }
    });
    // What is kept of admissions goes for the agents no longer anyone's (a bot deleted, a scout run ended, a sideworker
    // closed): one made under the name later starts on a fresh admission, and nothing admitted before goes on.
    revocations.prune((house, pet) => placed.some((each) => each.house === house && each.pet === pet)
      || unavailable.some((each) => each.house === house && each.pet === pet)
      || [...utilities.values()].some(({ subject }) => subject.house === house && subject.pet === pet)
      || records.incarnations.current(house, pet) !== undefined);
    // A sideworker's start that waited for its bot goes on once a reload placed them again.
    sideworkers.resumeStarts();
    return { warnings, previewsClosed };
  };
  const reloadJob = async () => {
      // microsandbox's storage moved since the start (or had no baseline then): nothing of this reload runs, no deletion
      // and no VM step (each would run msb); the running VMs are left as they are until Household is restarted.
      const moved = pets.storageMoved();
      if (moved) { events.error(moved); failedOn = await config.digest().catch(() => undefined); return [moved]; }
      // The deletions in force before the config is read: one carried out now for a name this config places was asked
      // before that name was put back, so the name gets a new VM (`heldForDeletion`). The config is read here, in the job.
      const before = new Set(deletions.active().map((intent) => intent.id));
      readCount++;
      // Every workspace's revision taken before the config is read: one made again after this is never taken for the one
      // this read applies (a later `applySecrets` sees it moved).
      const revisionsBefore = (): Map<string, string> => { try { return sourceAccounts.revisions(); } catch { return new Map(); } };
      let revisionsRead = revisionsBefore();
      // Every account's revision likewise, kept with this read through its placement.
      let identitiesRead = sourceAccounts.identities();
      // The inbox incarnations this read can see: what its entries are bound to, and all its end may retire (`applied`).
      const inboxGenerationsRead = houseInboxes.readPoint();
      // The plugin sign-ins' lives as they are before household.yaml is read: only this full reload mints from it (§3.2).
      let livesRead = pluginSignins.livesRead();
      let { household: written, digest } = await config.loadWithDigest();
      lastRead = written;
      seeConfig(written);
      // What this build keeps as written and does not use (an owner on a platform it does not have, a key of a provider
      // no harness takes, a feature it does not have): it pauses nothing; said in the log once, and in each reload's warnings.
      // The plugins as the config wants them now: turned off, turned on, their settings (p3-design.md §3.3). When one
      // came or went, the config is read again: its kinds' channels parse by what is described now (P3.1's getter).
      inboxRelease.inReload = true;
      const pluginChanges = await plugins.reconcile(written.plugins);
      for (const line of pluginChanges) events.info(line);
      if (pluginChanges.length) {
        revisionsRead = revisionsBefore();
        identitiesRead = sourceAccounts.identities();
        livesRead = pluginSignins.livesRead();
        ({ household: written, digest } = await config.loadWithDigest());
        lastRead = written;
        seeConfig(written);
      }
      // The skills VMs mount, as the plugins on now give them: built before anything below places a VM, so one made
      // now (recreated by an upgrade, say) links what is there from its first start. Never fails the reload.
      guestSkills.build();
      const unused = [...configWarnings(channelRegistry.platforms(), agents, { ...written, pluginSections: written.pluginSections?.filter((id) => !plugins.knows(id)) }, { known: (name) => features.has(name), switchOf: (name) => plugins.switchOf(name), platformOf: (name) => plugins.offOwner("platform", name) }), ...ports.problems(written.daemon, (id) => plugins.label(id)).map((problem) => `${problem}; the port in use stays until Household restarts`)];
      for (const warning of unused) if (!keptUnused.has(warning)) events.warn(warning);
      keptUnused = new Set(unused);
      // Until it completes, this config is one a reload failed on: one that throws leaves it so.
      failedOn = digest;
      // Lives minted, revoked and checked against this read (a name fenced or changed since is left for the next one).
      await pluginSignins.reconcile(livesRead, written);
      if (pluginSignins.skipped()) reloadSoon();
      await credentials.now();
      // Removals cut off between their intent and their config edit: in force if the edit landed, dropped if not.
      for (const id of deletions.settle(written, digest)) before.add(id);
      // Workspace by workspace: one whose config cannot apply (an owner its platform cannot have; its bots, sideworkers
      // and scouts past its budget) holds up no other. It is paused, on every reload until fixed: its agents unavailable
      // below (`needs: "workspace"`), nothing of it opened, its network allowing nothing. Edits through Household refuse
      // such a config already (`ConfigStore`): this is a hand edit's.
      const holding = new Map<string, string>();
      for (const house of written.houses) {
        const reason = workspaceVerdict(house, written);
        if (reason !== undefined) holding.set(house.name, reason);
      }
      // Paused from this moment: its agents lose their access before anything else of this reload, a failure included.
      const newly = new Map([...holding].filter(([house]) => !heldHouses.has(house)));
      // What was being typed to its bots settles before anything else of this reload, its mailboxes' fate included.
      if (newly.size) await Promise.all(pauseWorkspaces(newly));
      const configured = holding.size === 0 ? written : { ...written, houses: written.houses.map((house) => holding.has(house.name) ? { ...house, network: { ...house.network, allow: [] } } : house) };
      // A paused workspace's config drives no cleanup: a bot it no longer lists (by the same hand edit) keeps its
      // sideworkers (`Sideworkers.expanded` asks `pausedNow`), grants, requests and drafts until the config is fixed.
      const frozen: ReadonlySet<string> = new Set(holding.keys());
      /** The workspaces whose channels and inboxes run: all but those paused. */
      const running = (houses: House[]) => holding.size ? houses.filter((house) => !holding.has(house.name)) : houses;
      /** The paused workspaces' inboxes as written, with why each is paused: what their owner sees (`HouseInboxes.setPaused`). */
      const pausedInboxes = (paused: ReadonlyMap<string, string>) => new Map(written.houses.filter((house) => paused.has(house.name)).map((house) => [house.name, { reason: paused.get(house.name)!, inboxes: house.inboxes ?? [] }]));

      const { household: allowed, clashes } = placeable(configured);
      for (const clash of clashes) events.error(clash);
      // The helpers as this config leaves them, before the deletions run: one whose bot is gone from it (a kept
      // workspace's too) is closed, its deletion asked (`Sideworkers.expanded`, `Scouts.expanded`).
      scouts.expanded(sideworkers.expanded(allowed, frozen));
      // The sideworkers' recovery, if the start could not list the VMs: once a listing works.
      if (recoveryPending) {
        try { await pets.inventory(); recoverSideworkers(); recoveryPending = false; }
        catch (error) { logFailure(() => `the sideworkers' recovery waits: the VMs could not be listed (${loggable(error)}); each reload tries again`); }
      }
      // The homes from before owners were recorded attributed, if that is not done yet; then those it left (a VM under
      // the name, one that cannot be moved) archived once they can be: never given to a bot configured since.
      await ownHomes();
      // A bot added under a name whose home is a former agent's (a retired owner's: a closed sideworker's, say) never
      // takes it up: that home is archived first, through a deletion of its own, and the bot starts with an empty one.
      for (const house of configured.houses) for (const pet of house.pets) {
        // Not in a paused workspace: its config drives nothing, an archive included, until it is fixed.
        if (holding.has(house.name)) continue;
        if (roleOf(pet) !== "bot" || incarnations.held(house.name, pet.name) || nameInUse(house.name, pet.name) !== undefined) continue;
        const owner = incarnations.owner(house.name, pet.name);
        if (owner === undefined || incarnations.byId(owner)?.retired === undefined) continue;
        try {
          if (!(await homeArchive.exists(homeVolume(house.name, pet.name)))) continue; // home-paths: looks whether a home is there
          before.add(deletions.requestFiles(house.name, pet.name, "keep", owner, true));
          events.info(`workspace ${house.name}: bot ${pet.name} is new, and the home folder under its name was a former agent's: it is archived first, and the bot starts with an empty home`);
        } catch (error) { logFailure(() => `${house.name}/${pet.name}: the former agent's home under its name could not be set to be archived: ${loggable(error)}`); }
      }
      // Deletions before anything is placed: a name whose VM is still to be deleted is not placed (nor its sideworkers),
      // with no token, directory entry or mailbox, until it is.
      const held = await runDeletions(before);
      // A bot of the config with no live incarnation whose name is not held (no deletion in force, no running helper):
      // its dormant one (a bot from before incarnations, taken out by hand) is revived, the same bot with its home; else
      // it is a bot added and gets a new one, unless the home under its name is not to be its (no owner recorded, or a
      // former agent's still there): then it has none, and is not placed (below). Nothing else makes one here: a
      // helper's comes with its spawn.
      for (const house of configured.houses) for (const pet of house.pets) {
        if (roleOf(pet) !== "bot" || nameInUse(house.name, pet.name) !== undefined || incarnations.current(house.name, pet.name)) continue;
        const dormant = incarnations.dormant(house.name, pet.name);
        if (dormant) { incarnations.revive(dormant.id); continue; }
        if (await homeOfAnother(house.name, pet.name)) continue;
        incarnations.ensure(house.name, pet.name, "bot");
      }
      // The helpers again, as the deletions left them: a run they ended (`Scouts.vmDeleted`), a record they removed, is
      // not in it, so nothing deleted or ended now is placed. Checked again as before any VM work.
      const candidate = scouts.expanded(sideworkers.expanded(allowed, frozen));
      // Names whose removal waits for the owner's confirmation: their helpers (sideworkers, scout runs) are not placed
      // meanwhile, held with them (`Deletions.hold`): stopped and kept, no token. (A bot put back under such a name is
      // the owner's: it runs; the record waits for their Retry or Forget.)
      const waiting = new Set(deletions.all().filter((intent) => intent.needsOwner !== undefined).map((intent) => `${intent.house}/${intent.pet}`));
      const deletionWarnings: string[] = [];
      // Nothing runs without its identity: a bot or sideworker with no live incarnation of its role is not placed, nor
      // one whose home is not its own and not to be taken (no owner recorded, or a former agent's still there); the
      // owner is told why.
      const unidentified = new Map<string, string>();
      /** Why each agent of the config this reload does not place is not started (its stop is logged with it). */
      const notStarted = new Map<string, string>();
      for (const house of candidate.houses) for (const pet of house.pets) {
        const role = roleOf(pet);
        if (role !== "bot" && role !== "sideworker") continue;
        const own = incarnations.current(house.name, pet.name);
        const identified = own?.role === role;
        if (identified && incarnations.owner(house.name, pet.name) === own.id) continue;
        // While the old homes are not attributed yet, one placed already (by this daemon, or running since before it)
        // goes on as it was; a new one never starts on a home that has no owner recorded: it waits for the attribution.
        if (!attributed && !placedOnce.has(`${house.name}/${pet.name}`) && !ownBotVm(house.name, pet.name) && incarnations.owner(house.name, pet.name) === undefined
          && await homeArchive.exists(homeVolume(house.name, pet.name)).catch(() => true)) { // home-paths: looks whether a home is there
          unidentified.set(`${house.name}/${pet.name}`, `its home folder ${homeArchive.home(homeVolume(house.name, pet.name))} is from before this version, and Household has not been able to look at whose the old home folders are yet (it tries again at each reload); it starts once that is done`); // home-paths: names a home to the owner
          continue;
        }
        const another = await homeOfAnother(house.name, pet.name);
        if (identified && !another) continue;
        const why = (identified ? undefined : nameInUse(house.name, pet.name)) ?? (another ? `the home folder ${homeArchive.home(homeVolume(house.name, pet.name))} is not known to be this ${role}'s (it is from before Household recorded whose each home is, or a former agent's still there); move it out of that folder, or delete it, and it starts with an empty home` : "it has no identity of its own (Household's records of its agents are not as expected)"); // home-paths: names a home to the owner
        unidentified.set(`${house.name}/${pet.name}`, why);
      }
      const composed = held.size === 0 && waiting.size === 0 && unidentified.size === 0 ? candidate : { ...candidate, houses: candidate.houses.map((house) => {
        const key = (name: string) => `${house.name}/${name}`;
        const names = new Set<string>();
        for (const pet of house.pets) {
          const parent = pet.sideworker?.parent ?? pet.scout?.parent;
          const why = unidentified.get(key(pet.name));
          if (why !== undefined && !held.has(key(pet.name))) {
            names.add(pet.name);
            deletionWarnings.push(`workspace ${house.name}: ${roleOf(pet)} ${pet.name} is not started: ${why}`);
            notStarted.set(key(pet.name), why);
          } else if (held.has(key(pet.name)) || (pet.sideworker && held.has(key(pet.sideworker.parent)))) {
            names.add(pet.name);
            const formerHome = deletions.active().find((intent) => intent.house === house.name && intent.pet === pet.name && intent.formerHome);
            const why = formerHome ? `the home folder ${homeArchive.home(homeVolume(house.name, pet.name))} under its name was a former agent's and is archived first, which has not worked yet${formerHome.failure ? ` (${formerHome.failure})` : ""}; move that folder away yourself, and it starts with an empty home` // home-paths: names a home to the owner
              : deletions.has(house.name, pet.name) ? "its earlier deletion is still being carried out (house doctor says how that goes)" : "its bot is being deleted";
            if (formerHome) deletionWarnings.push(`workspace ${house.name}: bot ${pet.name} is not started: ${why}`);
            else if (deletions.has(house.name, pet.name)) deletionWarnings.push(`workspace ${house.name}: bot ${pet.name} is not started until its old VM is deleted (house doctor says how that goes)`);
            notStarted.set(key(pet.name), why);
          } else if (parent !== undefined && (waiting.has(key(pet.name)) || waiting.has(key(parent)))) {
            names.add(pet.name);
            const vm = pets.vmOf(house.name, pet.name);
            if (vm) {
              try { const role = roleOf(pet) === "scout" ? "scout" : "sideworker"; deletions.hold(house.name, pet.name, role, role, vm.vm, parent, `its bot ${parent}'s removal waits for your confirmation: it goes with it`); }
              catch (error) { logFailure(() => `${house.name}/${pet.name}: not placed, and not recorded as held: ${loggable(error)}`); }
            }
            deletionWarnings.push(`workspace ${house.name}: ${roleOf(pet)} ${pet.name} is held: ${waiting.has(key(parent)) ? `its bot ${parent}'s` : "its"} removal waits for your confirmation (house kept)`);
          }
        }
        return withoutPets(house, names);
      }) };
      for (const warning of deletionWarnings) events.error(warning);
      // A bot a volume of which overlaps Household's or microsandbox's own folders (msb's storage moved there since it
      // was shared) is not placed: not started, a running one stopped, until that folder is no longer shared.
      const guarded = await withoutOverlappingVolumes(composed, protectedFolderList(paths), (path) => pets.msbOverlap([path]));
      for (const warning of guarded.warnings) events.error(warning);
      const household = guarded.household;
      const { houses } = household;
      // Bot by bot: one whose harness, model or key is wrong never holds up the rest. It runs on its last working model
      // or effort if only those are wrong, else it is unavailable, its sideworkers and scout runs with it: paused at
      // once (its mailbox kept, its queue with it), its VM stopped below and kept, its session never reset.
      // A workspace held runs none of its agents: each unavailable, needing its workspace.
      // Each agent's prompt with the sections of the plugins on, their switch on in its workspace (as reconciled above).
      const effective = withHeldWorkspaces(placeEffective(agents, household, channelRegistry.kinds(), lastOf, promptSections), holding);
      // Kept as they are, what they run on not working (§2.10): on their last committed placement, their delivery held
      // from this moment (what was being typed settles as ever), no lifecycle call (the launch gate asks the hold).
      // One its owner disabled meanwhile is disabled (stopped as any disabled bot is), not kept.
      const keeping = keepAsPlaced(effective.kept, household);
      const enabledKept = effective.kept.filter((each) => household.houses.find((house) => house.name === each.house)?.pets.find((pet) => pet.name === each.pet)?.enabled !== false);
      let keptName = new Set(enabledKept.map(({ house, pet }) => `${house}/${pet}`));
      const isKept = (each: { house: string; pet: string }) => keptName.has(`${each.house}/${each.pet}`);
      const fenceOf = (each: { house: string; pet: string }) => keptFence(effective.kept.find((item) => same(item, each))!.state.reason);
      const keptHolds = enabledKept.map((each) => delivery.hold(each.house, each.pet, fenceOf(each)));
      const pausing = pauseFor(effective.unavailable);
      /**
       * The workspaces paused until now (by the last reload, or for the inbox service still: a recovery that has not
       * completed) or paused by this one: nothing of their config judges what was queued for their bots until a reload
       * completes (`withdrawInboxEvents` at its end, before anything is flushed to them).
       */
      const recovering = new Map([...houseInboxes.pausedReasons(), ...heldHouses, ...holding]);
      /**
       * Whether an inbox event queued for a bot is still for it by this reload's config (`Delivery.withdrawnNow`, from its
       * early pass on). A recovering workspace's bots keep theirs, unchecked, until this reload completes (judged at its
       * end); while inboxes are unavailable nothing is judged at all: everything stays queued, held.
       */
      const eligibleNow = (house: string, pet: string, message: Message) => {
        if (inboxesProblem !== undefined || recovering.has(house)) return true;
        const found = houses.find((each) => each.name === house);
        return !!found && inboxStillFor(found, pet, message.ref);
      };
      const wasPlaced = new Set(placed.map((pet) => `${pet.house}/${pet.pet}`));
      // Failed before its publication completed: what this paused is let go again (`rollBack`), as there.
      for (const { house, pet, state } of effective.unavailable) notStarted.set(`${house}/${pet}`, `unavailable: needs its ${state.needs}: ${state.reason}`);
      const configuredWanted = [...effective.placed, ...keeping.placed];
      try {
        // Each bot's and sideworker's home is recorded as its incarnation's as it is placed (one whose owner is retired, a
        // former agent's under the name, is taken up; a live other owner's never).
        // Before the homes from before owners were recorded are attributed, a home there is claimed by none.
        for (const pet of configuredWanted) {
          const role = roleOf(pet), own = incarnations.current(pet.house, pet.pet);
          if ((role !== "bot" && role !== "sideworker") || own?.role !== role) continue;
          if (!attributed && incarnations.owner(pet.house, pet.pet) !== own.id && await homeArchive.exists(homeVolume(pet.house, pet.pet)).catch(() => true)) continue; // home-paths: looks whether a home is there
          incarnations.claim(pet.house, pet.pet, own.id);
        }
        // Inboxes first: an inbox left, paused or removed checks and queues nothing more while the rest of the reload
        // (VMs, channels) takes its time, and what it queued for a bot is withdrawn now (and once more at the end). Only
        // inboxes already running in the same channel: a new one waits for its channel and bots, at the end.
        // Who reads a bot is its lock's (`BotReservations`): each channel's poller and each inbox takes it as it starts,
        // in the background, and holds it for its whole run, so two never read one bot, whatever order this reload stops
        // and starts them in; the reload waits on no lock. (What the written config gives away is followed by
        // `refreshWritten` and every write, never set here from this read, which a later write may have passed.)
        // A workspace paused until now (by the last reload, or for its inbox service still: a recovery that has not
        // completed, a reload failed past its publication) starts its inboxes only at the end of a reload that
        // completes: one that fails leaves them unread, shown paused, and whatever was queued for its bots is kept,
        // nothing withdrawn by its config, until then.
        const settled = (list: House[]) => list.filter((house) => !recovering.has(house.name));
        // Delivery judges by the config this reload applies from here on, as its inboxes do (resumed, subscribed, off
        // quiet: given; left, paused, removed: withdrawn), never by the one its bots were placed by before.
        delivery.setEligible(eligibleNow);
        houseInboxes.setHouses(settled(running(houses)).map((house) => {
          const before = appliedHousehold?.houses.find(({ name }) => name === house.name)?.inboxes ?? [];
          return { ...house, inboxes: (house.inboxes ?? []).filter((inbox) => before.some((old) => old.name === inbox.name && old.channel === inbox.channel)) };
        }), inboxGenerationsRead);
        withdrawInboxEvents(settled(running(houses)));
        // Judged by this config now: a release its plugin's coming on deferred goes (H1), and the inboxes of kinds whose
        // provider came or went are checked again (P5.7 H1).
        inboxRelease.inReload = false;
        releaseDeferredInbox();
        if (inboxRelease.kindsGated) { inboxRelease.kindsGated = false; houseInboxes.openKinds(); }
        // A paused workspace's inboxes, as written, for its owner to see and edit: none of them is checked meanwhile.
        houseInboxes.setPaused(pausedInboxes(recovering));
        for (const pet of configuredWanted) if (pet.enabled === false) await delivery.suspend(pet.house, pet.pet);
        // A pet gone from the config keeps no grant: the network applied next has none of its. One withheld for an
        // overlapping share only (a temporary hold), or unavailable, keeps its grants and its requests waiting: it is still
        // configured.
        const keep = composed.houses.flatMap((house) => house.pets.map((pet) => ({ house: house.name, pet: pet.name })));
        networkRequests.setPets(keep, frozen);
        // "Scouts may use" bound to a secret that has changed since (hosts, header, variable, source) is void (amendment 6):
        // the owner allows it again; a paused workspace's too (voiding only narrows). Never in a reload's way.
        // A workspace gone from the config takes its record with it: one made again under its name starts with none.
        // Against the config as it is now, under its lock: this reload's snapshot may be older than an opt-in made since.
        try {
          await config.withCurrent((current) => { scoutAccess.follow(current.houses, records.keysWithPrefix(SCOUT_ACCESS_PREFIX)); routines.follow(current.houses); });
        } catch (error) { events.error(`scouts' secret access not checked: ${(error as Error).message}`); }
        secretRequests.setPets(keep, frozen);
        volumeRequests.setPets(keep, frozen);
        countPreviewsClosed(await previews.reconcile(houses));
      } catch (error) {
        rollBack(pausing, effective.unavailable, [], (each) => wasPlaced.has(`${each.house}/${each.pet}`));
        await Promise.all(pausing.holds);
        throw error;
      }
      const wanted = await applyPlacement(household, configuredWanted, effective.unavailable, { grow: true, pausing, paused: frozen, identities: identitiesRead });
      await Promise.all(keptHolds);
      // Kept, unless found unready meanwhile (its sign-in's token gone: unavailable, as any bot is): one state each.
      const stillKept = enabledKept.filter((each) => !unavailable.some((other) => same(other, each)));
      keptName = new Set(stillKept.map(({ house, pet }) => `${house}/${pet}`));
      onLast = effective.onLast; // only once what it says is in force
      // What may act through a connection now (an unavailable bot keeps its saved bindings, but is no caller, and work
      // under way for it stops) was followed as the placement was published (`applyPlacement`).
      timezone = householdTimezone(household.timezone);
      plugins.timezoneChanged();
      appliedHousehold = household;
      appliedRevisions = revisionsRead;
      appliedIdentities = identitiesRead;
      // Rows of plugins' scheduled tasks without a target of a bot configured now (put back, revived): taken over now,
      // as applied, this reload's deletions cleared first (P5.4 review, M4).
      await plugins.adoptTargetless();
      // Published: a preview asked or approved while it was being placed, on the settings in force then, is held to the
      // config now in force, so none on old settings outlives this reload (turned off, or its address changed).
      countPreviewsClosed(await previews.reconcile(houses));
      seeConfig(household);
      heldHouses = holding;
      events.info(`reconciled: ${subjects.map((s) => subjectHouse(s.subject)).join(", ") || "no workspaces"}`);
      for (const pet of wanted) placedOnce.add(`${pet.house}/${pet.pet}`);
      for (const { house, pet, state } of unavailable) if (!notStarted.has(`${house}/${pet}`)) notStarted.set(`${house}/${pet}`, `unavailable: needs its ${state.needs}: ${state.reason}`);
      // Every mailbox before any route: a channel's first message for a bot (placed, or unavailable and held) is stored
      // and queued, never `unknown bot`. Nothing is sent before the channels are open: the mailboxes' notices go there.
      // A paused workspace keeps every mailbox it has, whatever its config (which cannot apply) lists now.
      // A bot back from being kept is looked at before anything is typed to it: its agent's events were dropped meanwhile.
      for (const pet of wanted) if (!isKept(pet) && keptNow.some((each) => same(each, pet))) delivery.probeFirst(pet.house, pet.pet);
      delivery.setPets(wanted.filter((pet) => !isKept(pet)), [...unavailable.map(({ house, pet }) => {
        const agent = agentNamed(household, house, pet);
        return { house, pet, ...(agent ? { agent } : {}) };
      }), ...stillKept.map((each) => {
        const agent = wanted.find((pet) => same(pet, each))?.agent;
        return { house: each.house, pet: each.pet, ...(agent ? { agent } : {}), fence: fenceOf(each), runsOn: true as const };
      })], { flush: false, frozen, eligible: eligibleNow });
      // A paused workspace keeps its channels as configured, but only its web chat opens (built in, on this host): its
      // owner reads its history and writes there, what they write kept for its bots, which wait as any that can't run.
      await pets.progress.run("opening chat channels", () => chat.setHouses(houses, frozen));
      scouts.opened(); // a starting scout's thread exists now: its card goes up before its VM boots
      // Each bot kept as it is is told so in its chat, once each time it is kept; never a helper (told with its bot).
      for (const each of stillKept) {
        const name = `${each.house}/${each.pet}`;
        if (keptTold.has(name) || roleWord(household, each.house, each.pet) !== "bot") continue;
        void chat.notice(each.house, each.pet, keptNotice(lifecycleTitle(each.house, each.pet), each.label), "notice", "home", "html").catch(() => {});
      }
      keptTold = new Set(stillKept.map(({ house, pet }) => `${house}/${pet}`));
      // Who may be told of an off (p6-design.md §4.9): a bot (never a helper: told with its bot), its owner's turned on,
      // in a workspace not paused (told it is paused instead).
      const configuredPet = (house: string, pet: string) => household.houses.find((each) => each.name === house)?.pets.find((each) => each.name === pet);
      const mayBeTold = (house: string, pet: string) => roleWord(household, house, pet) === "bot" && configuredPet(house, pet)?.enabled !== false && !holding.has(house);
      // A harness's plugin turned off since the last reload: each configured bot on it is told, once, then (one already
      // unplaced for another reason too); a bot moved onto a harness already off later is not.
      const harnessOffNow = new Map((agents.installed?.() ?? []).map((each) => [each.name, !each.on && !each.failed] as const));
      for (const [harness, off] of harnessOffNow) {
        if (!off || harnessOffWas === undefined || harnessOffWas.get(harness) !== false) continue;
        const label = (agents.installed?.() ?? []).find((each) => each.name === harness)!.pluginLabel;
        for (const house of household.houses) for (const pet of house.pets) {
          if ((pet.agent ?? DEFAULT_AGENT) !== harness || !mayBeTold(house.name, pet.name)) continue;
          void chat.notice(house.name, pet.name, harnessOffNotice(lifecycleTitle(house.name, pet.name), label), "notice", "home", "html").catch(() => {});
        }
      }
      harnessOffWas = harnessOffNow;
      // A sign-in's plugin turned off in this run, and off since: each bot that depends on it (placed on its key, or
      // held for want of its token, its harness's use of the key naming this source) is told once per turn-off, at once:
      // its `empty` bots run on (their provider's answers refused), its `refuse` ones wait.
      const sourceOffNow = new Map(knownCredentialSources().map((source) => [source.id, sourceValues.sourceOff(source.id) !== undefined] as const));
      for (const [source, off] of sourceOffNow) {
        if (!off) { toldSourceOff.delete(source); continue; }
        if (sourceOffWas !== undefined && sourceOffWas.get(source) === false) toldSourceOff.set(source, new Set());
        const told = toldSourceOff.get(source);
        const state = sourceValues.sourceOff(source);
        if (!told || !state) continue;
        for (const pet of [...wanted, ...keylessNow()]) {
          const name = `${pet.house}/${pet.pet}`;
          // Told by its life (its incarnation), not its name: a bot made again under a deleted one's name is another
          // bot, with a chat of its own; the same one paused or unplaced meanwhile keeps its receipt.
          const life = `${name}#${records.incarnations.current(pet.house, pet.pet)?.id ?? ""}`;
          const value = household.keys.find((each) => each.name === pet.key)?.value;
          const use = value === undefined ? undefined : sourceUseOf(pet.agent, value);
          if (use?.source !== source || told.has(life) || !mayBeTold(pet.house, pet.pet)) continue;
          told.add(life);
          events.info(`bot ${name}: key '${pet.key}' gets no token: its sign-in's plugin is off; its chat is told`);
          void chat.notice(pet.house, pet.pet, sourceOffNotice(lifecycleTitle(pet.house, pet.pet), pet.key, state, use.withoutToken === "refuse"), "notice", "home", "html").catch(() => {});
        }
      }
      sourceOffWas = sourceOffNow;
      // What waited from the run before is checked once, now that the bots are placed: one whose bot is gone, replaced,
      // not running or revoked, or whose connection is gone, is cancelled; the rest wait again, decidable from now on.
      // (What the bots were answering as Household stopped is told after the reconcile: `delivery.tellInterrupted` below.)
      let reposting: Promise<void> = Promise.resolve();
      if (!approvalsAdopted) {
        approvalsAdopted = true;
        // A plugin's kind not carried over yet (its plugin failed, or is not on yet) waits, undecidable, with no fresh
        // card, until it is (p4-design.md §3.7: `carried`), or until it expires.
        const adopted = approvalService.adopt(restoredChecker(), (record) => (declared.providers.includes(record.provider) ? undefined : pluginConnectors?.undecided(record)));
        // Each gets a fresh card where its last one was, when it still can (its old card then points to it): a
        // connector's change through the writes, a connector's own (an email) through it.
        reposting = Promise.all([connectorWrites.repost(adopted), ...connectors.map((connector) => connector.repost?.(adopted))]).then(() => undefined);
      }
      // The approvals' cards an earlier run posted are closed now that the chat knows the places, saying how each ended
      // (or where to decide it); again at each reload, for a channel not open yet. Never awaited by the reload.
      closeOldCards = () => approvalService.closeOldCards((record, card) => {
        const closing = cardClosing(record, card);
        return chat.closeCard(record.house, card, { name: record.agent, ...(record.incarnation !== undefined ? { life: record.incarnation } : {}) }, closing.text, closing.line);
      });
      void reposting.then(() => closeOldCards());
      for (const pet of wanted) delivery.retry(pet.house, pet.pet);
      // A home that names nothing a bot can be in now (a channel removed, the bot taken out): its default, said here.
      const homes = homeProblems(channelRegistry.kinds(), running(houses));
      for (const warning of homes) events.info(warning);
      const placementWarnings = [
        ...[...holding].map(([house, reason]) => `workspace ${house} ${pausedWords(reason)}`),
        // A held workspace's agents: said once, for the workspace.
        ...unavailable.filter(({ state }) => state.needs !== "workspace").map(({ house, pet, state }) => `workspace ${house}: ${roleWord(household, house, pet)} ${pet} is unavailable: needs its ${state.needs}: ${state.reason}`),
        ...onLast.map(({ house, pet, state }) => `workspace ${house}: bot ${pet} runs on its last working ${state.needs}: ${state.reason}`),
        ...stillKept.map(({ house, pet, state }) => `workspace ${house}: ${roleWord(household, house, pet)} ${pet} is kept as it is: ${state.reason}; its VM is left as it is, and messages to it wait until that works again`),
      ];
      for (const warning of placementWarnings) events.error(warning);
      const warnings = [...unused, ...clashes, ...deletionWarnings, ...guarded.warnings, ...placementWarnings, ...homes, ...running(houses).flatMap((house) =>
        house.channels.flatMap((channel) => {
          const problem = chat.problem(house.name, channelKey(channel));
          return problem === undefined ? [] : [`workspace ${house.name}, channel ${channelName(channelRegistry.kinds(), channel)}: ${problem}`];
        }),
      )];
      // Nothing is deleted here (that was `runDeletions`'): a VM this reload does not place is stopped and kept. One read
      // of the VMs, after the deletions, which reconcile goes by.
      const inventory = await pets.progress.run("reading VM inventory", () => pets.inventory());
      const { started, stopped, failed, deferred } = await pets.reconcile({ wanted, inventory, spared: keeping.spared }, announceStopped);
      // What is placed now: a credential update inside a launch may have shrunk it meanwhile (`applyPlacement`); only
      // those are resumed (the others are held, and the reload it queued stops them).
      const still = (pet: { house: string; pet: string }) => placed.some((each) => each.house === pet.house && each.pet === pet.pet) && !delivery.isHeld(pet.house, pet.pet);
      for (const pet of started) delivery.restarted(pet.house, pet.pet); // before anything reaches the new session
      // A held bot's VM stopped: its hold commits, and what it had been given is lost with its session.
      for (const { house, pet } of stopped) delivery.stopped(house, pet);
      for (const { house, pet } of stopped) {
        const why = notStarted.get(`${house}/${pet}`) ?? (holds?.blocksAgent(house, pet) ? "its home is being backed up; it starts again right after the copy" : undefined) ?? (written.houses.some((each) => each.name === house && each.pets.some((item) => item.name === pet)) ? "held back (house doctor says why)" : undefined);
        events.info(why !== undefined ? `bot ${house}/${pet}: stopped, not started: ${why}` : `bot ${house}/${pet}: stopped, not in the config; its VM and Docker disk are kept: delete it with \`house bot remove ${house} ${pet}\` or add it back`);
      }
      // Not the reload's failure: a kept VM has no gateway token, so it reaches nothing meanwhile; a pet not placed on
      // a VM (its name taken, or its VM no longer the one read) is tried again on the next reload.
      for (const { house, pet, what, error } of failed) logFailure(() => `bot ${house}/${pet}: ${what === "stop" ? "not in the config, and its VM could not be stopped" : "not started"}: ${loggable(error)}`);
      // A scout's VM not made: that run alone ends (its image gone, its create failed, its VM gone since), told no task.
      const scoutFailed = (pet: { house: string; pet: string }) => failed.some((each) => each.what === "place" && each.house === pet.house && each.pet === pet.pet);
      for (const { house, pet, what, error } of failed) {
        if (what === "place" && wanted.some((each) => each.house === house && each.pet === pet && roleOf(each) === "scout"))
          scouts.placementFailed(house, pet, scoutCreateOutcome(error) ?? "create-failed", loggable(error));
      }
      // A scout whose VM this reload made: what its end says of it (its VM removed, not that it never had one).
      for (const pet of started) if (roleOf(pet) === "scout") scouts.vmMade(pet.house, pet.pet);
      // What a held scout's restart lost, told once delivery to its new session is set up (`delivery.restarted` above):
      // asked of every placed scout, so a restart whose reload failed after it is told by the next one.
      for (const pet of wanted) if (roleOf(pet) === "scout" && still(pet)) { try { scouts.restartTold(pet.house, pet.pet); } catch { /* never the reload's failure: told on the next */ } }
      // Not a scout whose placement failed: it is ending, and may have no VM, so no screen to look at for a dialog.
      const kept = wanted.filter((pet) => pet.enabled !== false && !started.includes(pet) && still(pet) && !(roleOf(pet) === "scout" && scoutFailed(pet)));
      await pets.progress.run("checking existing agent dialogs", () => delivery.adopt(kept));
      // What the bots were answering as Household stopped is told now that the chat knows their places and the bots are
      // placed, never before; a bot whose VM ran on through it (kept, not restarted) may still answer it: followed instead.
      delivery.tellInterrupted(kept.filter((pet) => !failed.some((each) => each.house === pet.house && each.pet === pet.pet)));
      const resuming = wanted.filter((pet) => pet.enabled !== false && !started.includes(pet) && delivery.isSuspended(pet.house, pet.pet) && still(pet));
      const ready = [...await announceStarted(started.filter(still)), ...await pets.awaitReady(resuming)];
      // Complete: nothing of this reload is awaited from here. Its inboxes run as configured, a recovered workspace's
      // too, and what its config no longer has for a bot is withdrawn, before anything is flushed to them (`resume`).
      // Applied: the inboxes it no longer has retired, with what was kept for them meanwhile (`HouseInboxes.applied`).
      void houseInboxes.applied(running(houses), written.houses, inboxGenerationsRead).catch((error: unknown) => events.error(`inboxes: what was kept of removed inboxes could not be cleaned up now (${error instanceof Error ? error.message : "error"}); the next reload tries again`));
      houseInboxes.setPaused(pausedInboxes(holding));
      withdrawInboxEvents(running(houses));
      // Their owner destinations, each one no record stands for classified as if saved now (§3.6: at the upgrade, after a
      // hand edit): in the background, never in the reload's way; one whose name does not resolve waits.
      void inboxDestinations.adopt(running(houses));
      for (const pet of wanted) {
        if (pet.enabled === false || !still(pet)) continue;
        if (!delivery.isSuspended(pet.house, pet.pet) || ready.some((start) => start.house === pet.house && start.pet === pet.pet && start.ready)) delivery.resume(pet.house, pet.pet);
      }
      // Relaunched (or no longer to be): delivery goes on, into the new session once it is ready.
      awaitRelaunches(deferred);
      keptNow = stillKept;
      failedOn = undefined;
      prefetchScoutImages(running(houses));
      return warnings;
  };
  /** A reload asked for (CLI, web UI): one that fails is logged. */
  /** Adds what one of the reload job's passes closed of previews to the job's own count (`jobPreviewsClosed`). */
  const countPreviewsClosed = (closed: ReadonlyMap<string, number>) => {
    for (const [house, n] of closed) jobPreviewsClosed?.set(house, (jobPreviewsClosed.get(house) ?? 0) + n);
  };
  /** `applyConfig`, and what the reload's own job closed of previews (the web routes' features save reports it). */
  const applyReporting = async (): Promise<{ previewsClosed: ReadonlyMap<string, number> }> => {
    try {
      return { previewsClosed: (await reloadReporting()).previewsClosed };
    } catch (error) {
      logFailure(() => `reload failed: ${loggable(error)}`);
      throw error;
    }
  };
  const applyConfig = async (): Promise<string[]> => {
    try {
      return await reload();
    } catch (error) {
      logFailure(() => `reload failed: ${loggable(error)}`);
      throw error;
    }
  };
  // Every new sign-in, by its source's id, whoever asks (the web, the CLI, onboarding): made here only.
  const sourceSignins = new SourceSignins({
    flows: signinFlows(sources), apply: applyConfig,
    // The plugin sign-in stores' code flows (P6.8a), and a built-in device sign-in's hold on its name across sources (A9).
    more: () => pluginSignins.flows(),
    // A stored source's device sign-in (P6.9) fences its name itself (its attempt's): nothing more here.
    fence: (source, key) => { if (pluginSignins.def(source)) return () => {}; const fence = signinFences.take(key, "attempt", { source }); return "refused" in fence ? fence.refused : () => signinFences.release(fence); },
  });
  const onboarding = new Onboarding({
    // A plugin's kind is watched and checked by its plugin's setup (p4-design.md §4.9), any other refused: a plugin's
    // credential never reaches anything but its own plugin.
    ...onboardingSetups({ setupFor: (kind) => plugins.setupFor(kind), offOwner: (kind) => plugins.offOwner("kind", kind) }),
    // A kind of group (its audience) is watched for its group too.
    needsGroup: (kind) => channelRegistry.kinds().get(kind)?.audience === "group",
    reserve: async (kind, token, stop) => {
      // A plugin's setup takes the bot's lock itself, in its watch (`MessengerSetup.watch`, `ctx.messenger.takeBot`): core
      // takes it here for its own kinds, the bot told apart by the live registry.
      if (plugins.setupFor(kind)) return () => {};
      const bot = channelBotKey(channelRegistry, kind, token);
      // Only a bot the config as written gives nothing: checked by the lock as it would grant it (`WrittenBots`).
      if (bot === undefined) return () => {};
      return reservations.take(bot, { kind: "setup", stop: (why) => void stop(why) });
    },
  });
  const auth = new WebAuth(deps.sessions);
  let web: ReturnType<typeof serveWeb> | undefined;
  /** Why the web UI is off. */
  let webOff: string | undefined;
  const webStatus = (): WebStatus | undefined => (web ? { url: `http://127.0.0.1:${web.port}` } : webOff === undefined ? undefined : { off: webOff });
  /** Its harness known gone: its VM's main job is over (it stopped, and the watch gave up on it or has yet to look). */
  const harnessExited = async (house: string, pet: string) => await pets.agentState(house, pet).catch(() => undefined) === "exited";
  const environment = petEnvironment(config, pets, enqueue, (house, pet) => placed.some((item) => item.house === house && item.pet === pet && item.enabled !== false), async (house, pet, setup, onStart) => {
    const current = placed.find((item) => item.house === house && item.pet === pet)!;
    const wanted = { ...current, environment: { setup, onStart } };
    try {
      forgetRelaunch(house, pet); // Restart now, or the end of one with notice: the new launch goes with it
      await pets.restart(wanted, async () => {
        await delivery.suspend(house, pet);
      }, () => announceStopped({ house, pet }));
      const [start] = await announceStarted([wanted]);
      if (!start?.ready) throw new Error("bot VM restarted but the harness is not ready");
      delivery.resume(house, pet);
    } catch (error) {
      logFailure(() => `bot ${house}/${pet} VM restart failed: ${loggable(error)}`);
      throw error;
    }
  }, async (house, pet, action, notice) => {
    forgetRelaunch(house, pet);
    // Its harness known gone (its VM's main job is over: it stopped, and the watch gave up on it or has yet to look):
    // nothing would read the notice, so the restart or stop goes on at once, as with Restart now.
    if (await harnessExited(house, pet)) {
      events.info(`bot ${house}/${pet}: its harness is not running, so it is ${action === "disable" ? "stopped" : "restarted"} without waiting for it to save its work`);
      return () => {};
    }
    return delivery.prepareRestart(house, pet, notice?.timeoutMs, action, notice?.text);
  }, async (house, pet) => {
    forgetRelaunch(house, pet); // stopped: it starts with its new launch
    await config.updatePet(house, pet, { enabled: false });
    await applyConfig();
    events.info(`bot ${house}/${pet}: disabled`);
  }, memoryOwner, bindTo, (house, pet) => delivery.endNotice(house, pet));

  /** The web UI, or why it is off: never a reason for the daemon (and the pets) not to run. */
  /** The web API as the CLI calls it over the control socket; set when the web routes are. */
  let localApi: ApiHandler | undefined;
  async function startWeb(port: number): Promise<void> {
    let assets: WebAssets;
    try {
      const handle = webRoutes({
        ...(deps.host ? { host: deps.host } : {}),
        parked: {
          list: () => listParked(paths.stateDir, knownDataContributors(), appliedHousehold?.keys),
          restore: async (id) => {
            // A store core keeps (P6.9: ChatGPT's) is written under its keys' mutexes, household.yaml checked again there.
            const written = await restoreParked(paths.stateDir, paths.configFile, id, (await config.load()).keys, knownDataContributors(), { writes: (contributor, keys, write, files) => pluginSignins.restoring(contributor, keys, write, files) });
            askReload(); // the source takes up what it keeps again
            return written;
          },
          remove: (id) => removeParked(paths.stateDir, id),
        },
        onboarding,
        chatWatches,
        // Core's kinds' and the plugins' on (their setup's `watchChats`), as they are at each use.
        chatWatchers: liveMap(() => plugins.chatWatchers()),
        homesDir: homesRoot(paths), // home-paths: the stores' folder: they write only through handles
        protectedDirs: () => protectedFolders(paths),
        msbShareCheck: (share) => pets.msbShareCheck(share),
        // An approved scout still getting ready (its record says waiting_approval) reads as such (`Scouts.live`).
        resourceAllocations: (house) => allocationsOf(house).map((each) => (each.kind === "scout" && scouts.live(house, each.name).stage ? { ...each, state: "preparing" } : each)),
        forgetUnreadableAgents: () => forgetUnreadableAgents(records),
        connectorRoutes: async request => {
          const access = await connectorAccess(request);
          if (access) return access;
          for (const route of connectorRouters) {
            const answer = await route(request);
            if (answer) return answer;
          }
          // A plugin's kind: core's frame answers its paths (its flows, its callback, its list, disconnecting).
          return pluginConnectors?.routes(request);
        },
        sources: sourceAccounts,
        connectorSummaries: house => [...connectorRouters.flatMap((route) => (route.summary ? [route.summary(house)] : [])), ...(pluginConnectors?.list() ?? []).map((connector) => connector.routes.summary!(house))],
        homePlace: (house, pet) => chat.homePlace(house, pet),
        availability: (house, pet) => {
          const named = (each: { house: string; pet: string }) => each.house === house && each.pet === pet;
          const kept = keptNow.find(named);
          if (kept) return { state: "kept", needs: "plugin", reason: kept.state.reason };
          const off = unavailable.find(named), last = onLast.find(named);
          // A disabled bot of a paused workspace is disabled, its workspace's pause said once, for the workspace.
          if (off && offInPaused(off)) return undefined;
          const found = off ?? last;
          return found && { state: off ? "unavailable" : "last-working", needs: found.state.needs, reason: found.state.reason };
        },
        heldWorkspace: (house) => heldHouses.get(house),
        pausedBy: (house, household) => workspaceVerdict(house, household),
        approvalRoutes: (request, surface) => approvalRouter(request, surface),
        ...(deps.loginService ? { serviceRoutes: loginServiceRoutes(deps.loginService) } : {}),
        pluginRoutes: (request, surface) => pluginRouter(request, surface),
        // A sideworker's path names its parent's data (as its tools do); memory's old paths still answer, for one release.
        // The paths a messenger plugin's setup answered before it was one (Telegram's `/api/onboarding/telegram…`), for one release.
        setupRoutes: messengerSetupRoutes({ host: plugins, config, kinds: channelRegistry.liveKinds, platforms: channelRegistry.livePlatforms, checks: channelRegistry.liveChecks, onboarding: () => onboarding, aliases: Object.values(LEGACY_GRANTS).flatMap((grant) => grant.ownRoutes ?? []) }),
        pluginOwnerApi: pluginOwnerApi({ host: plugins, config, helperOf: (house, pet) => sideworkers.worker(house, pet)?.parent, aliases: Object.values(LEGACY_GRANTS).flatMap((grant) => grant.botRoutes ?? []) }),
        features,
        chatRoutes: chatRoutes({
          chat, records, stateKey: chatStateKey,
          house: (name) => appliedHousehold?.houses.find((house) => house.name === name),
          paused: (house) => heldHouses.get(house),
          endedRuns: (house) => endedRunsOf(scouts.list(house)),
          // As the logs' redactor has them: the workspace's, its scout runs' (in their VMs), live sign-in tokens, the
          // values credential sources keep now.
          secrets: (house) => appliedHousehold ? chatSecrets(appliedHousehold, channelRegistry.kinds(), [...lastRead ? chatSecrets(lastRead, channelRegistry.kinds(), [], describeInboxKind) : [], ...scouts.list(house).flatMap((run) => scouts.secretValues(house, run.id)), ...liveSubscriptionTokens(), ...liveSourceValues()], describeInboxKind) : [],
        }),
        scoutRoutes: (() => {
          const scoutRouter = scoutRoutes({config,scouts,oldScouts,apply:applyConfig,places:(house,pet)=>chat.places(house,pet),
            vm:{log:async(house,id,source,read)=>placed.some(p=>p.house===house&&p.pet===id)?readPetLog(pets.exec(house,id),source,read):undefined,
              screen:async(house,id)=>{const current=placed.find(p=>p.house===house&&p.pet===id);return current?pets.terminalSnapshot(current):undefined;}}});
          // The owner's routines: one `/api` for the admin and the CLI, beside the scouts' own routes.
          const routineRouter = routineRoutes({ config, routines, scouts, eligible: (house, name, secret) => scoutAccess.eligible(house, name, secret, true) });
          return async (request: Request) => await scoutRouter(request) ?? await routineRouter(request);
        })(),
        auth,
        monitoring,
        currentBoot: (house, pet) => pets.bootOf(house, pet),
        sideworkers,
        previews,
        houseInboxes,
        inboxDestinations,
        instructions: adminHomes.instructions,
        // Its writes under each workspace's skills lock, which a backup's copy of them takes.
        skills: new HouseSkills(houseSkillsRoot(paths.stateDir), (house, work) => skillLocks.run(house, SKILLS_LOCK, work)),
        petSkills: adminHomes.skills,
        builtinSkills: () => guestSkills.list(),
        // An agent lists its skills when its session starts: one made since is announced, so it is not missed.
        skillAdded: (house, pet, name) => {
          for (const each of placed.filter((item) => item.house === house && item.enabled !== false && (pet === undefined ? true : item.pet === pet))) {
            const where = pet === undefined ? `the workspace's shared skill ${name}, at /opt/household/skills/${name}/SKILL.md` : roleOf(each) === "sideworker" ? `the project skill ${name} in your working directory` : `your personal skill ${name}, at ~/${PERSONAL_SKILLS}/${name}/SKILL.md`;
            delivery.send(house, each.pet, { origin: "internal", text: `Household: your human added ${where}. Your list of skills may show it only from your next session: read its SKILL.md when it applies. This is a notice, not a task.` });
          }
        },
        config,
        agents,
        channelKinds: channelRegistry.liveKinds,
        checks: channelRegistry.liveChecks,
        kindRefusal: channelRegistry.refusal,
        kindOwner: (kind) => plugins.kindOwner(kind),
        kindPlugin: channelRegistry.needs,
        platformPlugin: (platform) => plugins.offOwner("platform", platform),
        resolveChat: memberChats({ setupFor: (kind) => plugins.setupFor(kind), offOwner: (kind) => plugins.offOwner("kind", kind) }),
        platforms: channelRegistry.livePlatforms,
        inboxBot: channelRegistry.inboxBot,
        apply: applyReporting,
        removal,
        laterKeepers: () => plugins.laterKeepers(),
        applySecrets,
        scoutAccess,
        petStates: async () => [...(await pets.status(placed)).map(asShown), ...unavailableStates(), ...sparedStates()],
        allowances: (key) => allowances.of(key),
        sourceSignins,
        setup: () => setupCatalogOf(agents),
        // Whose each sign-in is, from the first source that holds one of that name.
        signins: (key) => signinInfo(sources, key) ?? (() => { const shown = pluginSignins.display(key); return shown?.withheld ? { ...shown, withheld: confirmedState(shown.withheld, key.name) } : shown; })(),
        // The plugin key sources' shipped facts: their keys shown as theirs, an older release's generated note as the fixed one.
        signinStores: () => pluginSignins.defs().map((def) => def.facts),
        // Its sign-in's data deleted in a task of its own, its renewal cut first (the answer never waits for it).
        // A confirmed removal of a name ends every sign-in of that name under way, whichever source's the key was (a
        // pasted key's removal too): none reclaims the name later (P6.4b M4). Its deletion stays its owner's.
        // Ended under the config's lock as the removal is written (`publishing`), so a sign-in saving now, whose edit
        // waits for that lock, publishes nothing; and again once confirmed.
        removeSignin: async (key, edit) => {
          const end = () => { for (const { live } of sources) { try { live.endSignins?.(key); } catch { /* the removal stands */ } } };
          // Its name's `removing` fence first, outside the queue (p68-design.md §3.1, §3.8): refused while a save or an add
          // holds it ("still being saved"); a sign-in attempt of another action is ended.
          const fence = pluginSignins.beginRemoval(key);
          if ("refused" in fence) throw new HouseholdError(fence.refused);
          const op = PluginSignins.operation();
          let committed = false;
          let published = false;
          try {
            const removed = await keyDeletions.remove(key, (options) => edit({ ...options, publishing: () => { published = true; end(); pluginSignins.removalPublishing(key, op); options.publishing?.(); }, afterWrite: () => { committed = true; options.afterWrite?.(); } })).catch(async (error: unknown) => {
              // A name household.yaml has not whose sign-in data is still in a store's folder: that folder alone is
              // recorded and deleted (p68-design.md §3.8), the answer the keys as they are.
              if (!(error instanceof NotFoundError) || (await config.conclusiveKeys()).some((each) => each.name === key)) throw error;
              const holding = await keyDeletions.holding(key);
              if (!holding.length) throw error;
              committed = true;
              return { value: (await config.load()) as never, ...keyDeletions.removeData(key, holding), signin: true };
            });
            committed = true;
            end();
            void removed.done.finally(() => pluginSignins.removalDone(key, fence, true));
            return removed;
          } catch (error) {
            // An edit that failed once its record was written is decided by `KeyDeletions` from household.yaml: the life
            // stays suspended and the name held until then (M4); a refusal before any record ends here.
            // Responsibility moves with the record, whether or not publication began (round 3 #2): suspended now if not yet.
            let pending: string[] = [];
            try { pending = committed ? [] : keyDeletions.pendingSources(key); } catch { pending = []; }
            if (pending.length) {
              if (!published) pluginSignins.removalPublishing(key, op);
              holdRemoval(key, pending, (deleted) => pluginSignins.removalDone(key, fence, deleted));
            } else pluginSignins.removalDone(key, fence, committed);
            throw error;
          }
        },
        signinDeletions: () => keyDeletions.deleting(),
        credentialTimes,
        generatedTokens,
        secretValues: () => savedSecrets(),
        terminalSnapshot: async (house, pet, agent) => {
          const current = placed.find((item) => item.house === house && item.pet === pet && item.agent.name === agent);
          return current ? pets.terminalSnapshot(current) : undefined;
        },
        channelProblem: (house, key) => chat.problem(house, key),
        state: () => state,
        version: VERSION,
        events,
        networkRequests,
        modelCatalog,
        // Its owner's restart (the admin's, `house bot restart`): its bot's harness budget is whole again.
        environment: { ...environment, harnessRunning: async (house, pet) => !(await harnessExited(house, pet)), restartEnvironment: (house, pet, mode, notice) => {
          harnessWatch?.forget(house, pet);
          return environment.restartEnvironment(house, pet, mode, notice);
        } },
        eventLog: paths.eventLog,
        petLog: async (house, pet, source, read) => {
          const current = placed.find((item) => item.house === house && item.pet === pet && item.enabled !== false);
          return current ? readPetLog(pets.exec(house, pet), source, read) : undefined;
        },
      });
      localApi = handle;
      assets = await deps.webAssets();
      web = serveWeb({ port, assets, handle });
    } catch (error) {
      const taken = (error as NodeJS.ErrnoException).code === "EADDRINUSE";
      webOff = taken ? `port ${port} is taken: set daemon.webPort in the config, then restart` : (error as Error).message;
      return events.error(`web UI off: ${webOff}`);
    }
    deps.reservedPorts?.add(web.port);
    events.info(`web UI on http://127.0.0.1:${web.port}: sign in with \`house dashboard\``);
  }

  /** `/backup/save` (see there). */
  const saveForBackup = async (body: unknown, signal: AbortSignal): Promise<Response> => {
    if (!holds) throw new HouseholdError("this Household cannot copy its bots' files for a backup while it runs: stop it, then export");
    const asked = backupSaveRequest.safeParse(body);
    if (!asked.success) throw new HouseholdError("a backup's copy needs the export's lock and a target");
    const { nonce, target, owner } = asked.data;
    const there = readBackupLock(paths.stateDir);
    const lock = there && "state" in there ? there.state : undefined;
    if (!lock || lock.nonce !== nonce || lock.kind !== "export" || lock.mode !== "daemon" || !lockLive(lock, Date.now())) {
      throw new HouseholdError("only the export holding the backup lock copies through Household: run `house export` again");
    }
    const house = appliedHousehold?.houses.find((each) => each.name === target.house);
    if (!house) throw new HouseholdError(`no workspace ${target.house} to copy`);
    if (target.kind === "home" && !house.pets.some((pet) => pet.name === target.name) && incarnations.owner(target.house, target.name) === undefined) {
      throw new HouseholdError(`no home of ${target.house}/${target.name} to copy`);
    }
    const volume = target.kind === "home" ? homeVolume(target.house, target.name) : target.house; // home-paths: a backup reads a home whole, under its hold
    // Room for the copy first: its size and a margin, where it is staged (the homes' disk).
    if (target.kind === "home") {
      const [size, free] = await Promise.all([pets.homeUse(volume, signal), pets.homeFree(volume)]);
      if (size && "tooLarge" in size) throw new HouseholdError(`${target.house}/${target.name}'s home is larger than a backup carries: not copied`);
      if (size && free !== null && free < size.bytes + 1024 ** 3) throw new HouseholdError(`not enough free space to copy ${target.house}/${target.name}'s home (it takes ${Math.ceil(size.bytes / 1024 ** 2)} MiB): free some, then run the export again`);
    }
    mkdirSync(join(paths.stateDir, STAGING_DIR), { recursive: true, mode: 0o700 });
    // Named for the export it copies for (its lock's nonce): a sweep, and doctor, leave it while that export runs.
    const dir = mkdtempSync(join(paths.stateDir, STAGING_DIR, `save-${nonce}-`));
    const file = join(dir, "copy.tar");
    let frozen: readonly string[] = [];
    try {
      await holds.hold(target, async (_folder, paused) => {
        frozen = paused;
        // The home under the name still the one the export read (its owner then), checked under its lock.
        if (target.kind === "home" && owner !== undefined && incarnations.owner(target.house, target.name) !== owner) {
          throw new HouseholdError(`${target.house}/${target.name}'s home is another bot's now: run the export again`);
        }
        const storage = new HostHomeStorage(target.kind === "home" ? homesRoot(paths) : houseSkillsRoot(paths.stateDir)); // home-paths: a backup reads a home whole, under its hold
        await storage.saveVolume(volume, file, { signal, maxBytes: MAX_HOME });
      }, signal);
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    // Sent whole, then gone from the staging (also when the export goes before it read it all).
    const source = Bun.file(file).stream().getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await source.read();
        if (done) { controller.close(); rmSync(dir, { recursive: true, force: true }); } else controller.enqueue(value);
      },
      cancel() { void source.cancel(); rmSync(dir, { recursive: true, force: true }); },
    });
    return new Response(stream, { headers: { "content-type": "application/x-tar", "x-household-frozen": frozen.join(",") } });
  };

  // The socket comes first: it is the single-instance guard, so a second daemon fails here before
  // touching the gateway, and it answers `status` (and queues reloads) while the gateway is built.
  const control = await serveControl(paths.socket, {
    "/status": report,
    /**
     * A running export's copy of one target (a bot's home, a workspace's skills), held while it is copied (no writer
     * meanwhile: app/backup-holds.ts), made into this daemon's own staging and sent back as the answer. Only for the
     * export holding the backup lock now (its nonce), in daemon mode; never a path from the caller.
     */
    "/backup/save": async (body, { signal }) => saveForBackup(body, signal),
    "/send": async (body) => {
      const { house, pet, text } = (body ?? {}) as Partial<SendRequest>;
      if (!house || !pet || !text) throw new HouseholdError("send needs workspace, bot and text");
      return delivery.send(house, pet, { text, origin: "cli" });
    },
    "/reload": async (): Promise<ReloadReport> => {
      // Its owner's reload: the harnesses Household gave up on are started by it, and watched again with a whole budget.
      harnessWatch?.forgetAll();
      const warnings = await applyConfig();
      return { ...(await report()), warnings };
    },
    /** The web UI's API for the CLI: the same routes, checks and answers (`house pet restart`, `house logs`, …). */
    "/api": async (body): Promise<ApiAnswer> => {
      const { method, path } = (body ?? {}) as Partial<ApiCall>;
      if (!method || !path?.startsWith("/api/")) throw new HouseholdError("api needs a method and an /api/ path");
      if (!localApi) throw new HouseholdError("the daemon is still starting: try again in a moment");
      return apiOverControl(localApi.local, body);
    },
    /**
     * Stops this daemon gracefully, as a signal does: `house stop`, and `house service install` (the owner having
     * confirmed it) stopping a Household running outside the service before the service starts it. The CLI then waits
     * for the lock and the process, not this answer. Its stop begins once this has answered. The owner's CLI alone: no
     * `/api` route, so neither the admin nor a bot's tools reach it.
     */
    "/stop": async (body) => {
      if (!deps.stopSelf) throw new HouseholdError("this Household can't be stopped from here");
      // Only the Household the owner confirmed: its pid, its lock's start, its config and state folders. Another one
      // (a daemon started since, under the same socket; one run with other folders) refuses before anything stops.
      const refusal = stopRefusal(body, { pid: process.pid, started: lockHolder(deps.paths.stateDir)?.started, configFile: resolve(deps.paths.configFile), stateDir: resolve(deps.paths.stateDir) })
        // `house stop`'s own check, whatever its CLI checked: only a daemon Household started in the background itself,
        // holding its lock of that very start. `house service install`'s request (no reason) goes as before.
        ?? houseStopRefusal(body, { launch: deps.launch ?? "other", ...(ownLock(deps.paths.stateDir) ? { lock: ownLock(deps.paths.stateDir)! } : {}) });
      if (refusal) return Response.json({ error: refusal }, { status: 409 });
      const stop = deps.stopSelf;
      const why = (body as { reason?: unknown } | null | undefined)?.reason === HOUSE_STOP_REASON ? "house stop" : undefined;
      setImmediate(() => stop(why));
      return { stopping: true };
    },
    /** How this daemon was started, with its pid and its lock's start when it holds that lock itself (`house stop` asks). */
    "/launch": async (): Promise<LaunchReport> => {
      const started = ownLock(deps.paths.stateDir)?.started;
      return { pid: process.pid, ...(started === undefined ? {} : { started }), launch: deps.launch ?? "other" };
    },
    /** A one-time sign-in link for the web UI (`house dashboard`). */
    "/dashboard": async (): Promise<DashboardLink> => {
      if (web) return { url: `http://127.0.0.1:${web.port}/login?token=${auth.mintToken()}` };
      if (webOff !== undefined) return { off: webOff };
      throw new HouseholdError("the web UI is not up yet: try again in a moment");
    },
  }, { log: (line) => events.error(line), secrets: () => loggedSecrets(), redact: (text) => pluginRedact(text) });
  /** Whether the first reload checked the approvals the start kept (`ApprovalService.adopt`): once. */
  let approvalsAdopted = false;
  /**
   * The check of a record kept from the run before against who runs now (`restoredCheck`): at the first reload, and for
   * a plugin's kind once it is carried over (`carried`).
   */
  const restoredChecker = () => restoredCheck({
    incarnation: (house, agent) => records.incarnations.current(house, agent)?.id,
    placed: (house, agent) => placed.some((each) => each.house === house && each.pet === agent && each.enabled !== false),
    active: (house, agent) => active.name(house, agent),
    revoked: (caller) => revocations.revoked(caller),
    connection: (record) => connectionGone(allConnectors(), record),
  });
  /** What waiting approvals carry (bytes), kept apart from the database; opened with the start's claim (none if it fails). */
  let approvalBlobs: ApprovalBlobStore | undefined;
  /**
   * The start's claim on what an earlier run left, now that this daemon is the only one (the socket above is the
   * single-instance guard: a second start fails there and has rewritten nothing): every approval waiting or under way
   * meets its fate (`restartFate`), this run becomes the lineage, blobs no open approval holds go, and each connector
   * closes what its own records left under way.
   */
  const claimStart = () => {
    // A blobs' file that cannot be opened never stops the start: what needs blobs is cancelled, the rest goes on.
    try { approvalBlobs = new ApprovalBlobStore(approvalBlobsFile(paths.stateDir)); }
    catch (error) { events.error(`approvals' blobs could not be opened (${(error as Error).message}): changes waiting with files or emails are cancelled`); }
    for (const warning of approvalBlobs?.fileWarnings ?? []) events.warn(warning);
    const blobs = approvalBlobs;
    const claimed = records.approvals.claimStart({
      lineage: runLineageFile(approvalRunFile(paths.stateDir)), now: Date.now(),
      // Judged against what is declared, never against what could be made: a connector not working keeps its records. A
      // kind core does not run may be a plugin's: kept now, judged once the config says which plugins are on
      // (`settlePluginApprovals`), its operations by its carry-over (p4-design.md §3.7).
      provider: (provider) => declared.providers.includes(provider) || provider.startsWith("connector:"),
      operation: (provider, operation, version) => !declared.providers.includes(provider) || declared.operations.some((each) => each.provider === provider && each.id === operation && each.version === version),
      blobs: (record) => (blobs ? blobs.holds(record.id, basisBlobs(record)) : basisBlobs(record).length === 0),
    });
    blobs?.sweep(records.approvals.openIds());
    // What waited from the run before waits again, but is not decidable until the first reload checked who asked.
    approvalService.keep(claimed.kept);
    for (const { id, state, reason } of claimed.ended) events.info(`approval ${id.slice(0, 8)}: ${state} as Household started (${reason})`);
    for (const connector of connectors) connector.claimStart?.();
    // From now on, daily: ended records past retention, blobs no open record holds (and their pages given back).
    approvalService.start();
  };
  /**
   * The start's judgement of what waited on a kind core does not run (p4-design.md §3.7), once the plugins are known and
   * the config says which are on: a kind of an installed plugin wanted on waits for its carry-over; one whose plugin is
   * off is cancelled (`no-provider`, saying so), and so is one no installed plugin provides.
   */
  const settlePluginApprovals = () => {
    for (const record of records.approvals.list()) {
      if (record.state !== "pending" || !approvalService.isChecking(record.id) || declared.providers.includes(record.provider) || !record.provider.startsWith("connector:")) continue;
      const kind = record.provider.slice("connector:".length);
      // Installed and wanted on, its code readable or not (a local copy missing after a restore: it fails, and its
      // changes wait undecidable until it runs). Judged by the plugin it is pinned to, when that one provides the kind.
      const found = plugins.connectorProvider(kind, pinOf(record.data)?.plugin);
      if (found?.enabled) continue;
      const detail = found ? `${keptLabel(record) ?? kind} needs plugin ${found.label}, which is off, so this change was cancelled; nothing was done.` : noProviderDetail(record.data);
      if (approvalService.cancelKept(record.id, detail, "no-provider")) events.info(`approval ${record.id.slice(0, 8)}: cancelled as Household started (no-provider)`);
    }
  };
  // This is the one daemon now: no start while a backup or restore needs Household not to run, read only, before the
  // start's claim writes anything (`afterBind`, the first job below, cleans up after one that is gone).
  try { refuseStartForBackup(paths.stateDir); } catch (error) { await control.stop(); throw error; }
  let agentApi: ReturnType<typeof serveAgentApi> | undefined;
  // A bot that keeps trying a host its policy does not allow: one line for the repeats, not one each.
  const denies = new DenyFolding((entry) => events.append({ type: "proxy", ...entry }));
  const missesSaid = new OncePerVm();
  events.info("starting: host proxy and isolated bot VMs");
  try {
    claimStart();
    // The first job, so a reload that comes in meanwhile waits for the agent API and the fresh gateway image.
    await enqueue(async () => {
      // This is the one daemon now: what a backup or restore needs of its start comes first of all, before anything is
      // read or made (a refusal stops the start here, and the socket with it).
      await deps.afterBind?.();
      // A parked restore a crash cut off, settled before any store is read (all of its entry or none: M3).
      await settleParkedRestore(paths.stateDir);
      const loaded = await config.load();
      startRead = loaded;
      seeConfig(loaded); // its secrets redacted from what plugins log, from their start on
      const port = loaded.daemon.agentPort ?? deps.defaultPorts?.agent ?? DEFAULT_AGENT_PORT;
      // Every core port before any plugin runs: the web UI's and the agent API's, the gateway's proxy and relay.
      const gateway = savedGatewayPorts(paths.stateDir);
      ports.reserve(port, loaded.daemon.webPort ?? deps.defaultPorts?.web ?? DEFAULT_WEB_PORT, gateway?.proxy, gateway?.relay);
      // Every tool bots are served, provider by provider, in the order they are listed.
      const toolProviders: ToolProvider[] = [
        { id: "chat", tools: () => chatTools(chat, histories) },
        { id: "connector-writes", tools: () => connectorWriteTools(connectorWrites, caller => allConnectors().flatMap(connector => connector.accounts(caller).map(c => ({ provider: connector.provider, id: c.id })))) },
        ...connectorToolProviders(connectors),
        { id: "scout-secrets", feature: "scouts", tools: () => [scoutSecretRequests.tool()] },
        { id: "scouts", feature: "scouts", tools: () => [...scoutTools(scouts), ...routineTools(scouts, routines)] },
        { id: "scout-runs", tools: () => scoutRunTools(scouts) },
        { id: "secret-requests", tools: () => [secretRequestTool(secretRequests)] },
        { id: "volume-requests", tools: () => [volumeRequestTool(volumeRequests)] },
        { id: "sideworkers", tools: () => sideworkerTools(sideworkers) },
        { id: "house-messages", tools: () => houseMessageTools(houseMessages) },
        { id: "outbox", tools: () => [outboxTool(new PetOutboxFiles(homesRoot(paths)), chat, events, (house, pet) => { // home-paths: the stores' folder: they write only through handles
          // A scout's home is in its run's storage, not among the pets' homes.
          const home = placed.find(p => p.house === house && p.pet === pet)?.scout?.homePath;
          return home ? { files: new PetOutboxFiles(dirname(home)), volume: basename(home) } : undefined;
        }, (caller) => homeAccess.bound(caller.house, caller.pet, caller.incarnation))] },
        { id: "disk-status", tools: () => [diskStatusTool({ last: (house, pet) => monitoring?.last(house, pet), now: Date.now, boot: (house, pet) => pets.bootOf(house, pet), nextSampleAt: () => monitoring?.nextSampleAt() ?? Date.now() + METRICS_INTERVAL_MS, placed: async (house, pet) => {
          // Who is placed under the name now, in which VM; a sideworker works in its parent's home, mounted where Household placed it.
          const agent = placed.find(p => p.house === house && p.pet === pet);
          if (!agent) return undefined;
          const worker = agent.sideworker;
          return { placement: placementOf(profileOf(agent)), vm: await pets.vmIncarnation(house, pet), ...(worker ? { parent: { pet: worker.parent, home: worker.parentHome ?? agent.agent.home } } : {}) };
        } })] },
        { id: "places", tools: () => placeTools(chat) },
        { id: "network", tools: () => networkTools({ list: (h, p) => networkRequests.list(h, p), request: async (h, p, d, r, port, signal) => { scouts.accessFact(h, p, d, "pending"); const result = await networkRequests.request(h, p, d, r, port, signal); scouts.accessFact(h, p, d, result.status); return result; } }) },
        { id: "environment", tools: () => environmentTools(environment) },
      ];
      coreToolNames = [...new Set(toolProviders.flatMap((provider) => {
        try { return provider.tools().map((tool) => tool.name); } catch { return []; }
      }))];
      coreToolPrefixes = [...new Set(coreToolNames.map((name) => name.split("_")[0]!.toLowerCase()))];
      // The plugins' start (p3-design.md §3.2): found and checked, then loaded and described, then activated in id
      // order, each within its time; one that fails is that plugin's alone.
      // A plugin registered keeps its deaths until the start has finished: one that ends it later still counts.
      plugins.holdDeaths();
      plugins.discover();
      await plugins.prepare(loaded.plugins);
      // The config parsed with what the plugins described (§3.2 step 10), in its phase: a described callback that ends
      // the start here is its plugin's death, in parse. A moment is let pass in it too, so an error such a callback left
      // for later (a timer, a promise) is put down to its plugin there.
      startRead = await config.load();
      await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
      plugins.parsed();
      settlePluginApprovals();
      // The origins plugins own are held before any of them activates and before any mailbox exists (the first reload
      // makes them): each plugin turned on releases its own, so the mailboxes start masked only for those still off.
      plugins.holdOwnedOrigins();
      // Turn targets whose incarnation is no longer live (an older Household's deletions after a downgrade), before any
      // plugin is given one (p5-design.md §5.2, n4).
      const swept = deps.turns?.targets.sweep() ?? 0;
      if (swept > 0) events.info(`scheduled turns: ${swept} target${swept === 1 ? "" : "s"} of bots deleted since forgotten`);
      await plugins.activateAll();
      agentHandle = agentRoutes({
        delivery,
        profileOfCaller: caller => (active.name(caller.house, caller.pet) && !revocations.revoked(caller) ? directory.profileOfCaller(caller) : undefined),
        // Household's own, then the plugins' on (`<id>_*`, one provider each, asked live): a plugin turned on brings its
        // tools at once, one turned off takes them away.
        providers: () => [...toolProviders, ...(pluginConnectors?.toolProviders() ?? []), ...plugins.toolProviders()],
        featureEnabled: (caller, feature) => features.enabled(appliedHousehold?.houses, caller, feature),
        guard: { redact: (c, payload) => scouts.redactPayload(c, payload), replied: (c, text, at) => {
          // What the reply was written in, as its destination declares it (a rich reply is Markdown): how it is read back.
          let markup: "html" | undefined;
          try { markup = at.format === "rich" ? undefined : chat.replyFormat(c.house, c.pet, typeof at.channel === "string" ? at.channel : undefined, typeof at.place === "string" ? at.place : undefined).markup; } catch { markup = undefined; }
          scouts.recordReply(c, text, markup);
        } },
        failed: toolFailureLog(failures),
        // Its incarnation as its request comes in: what it then writes into its home is bound to it (`homeAccess.bound`).
        incarnationOf: (caller) => records.incarnations.current(caller.house, caller.pet)?.id,
        // Every tool call's work fenced by its bot's admission (`revocations`).
        fence: (caller, signal) => revocations.fence(caller, signal),
        // A provider that fails offers nothing, and is asked again at each reload (`retryTools`).
        health: {
          failed: (provider, error) => {
            // A connector that could not be made: its own mark says so, once.
            if (error instanceof ConnectorNotWorking) return;
            const what = provider.label ?? `bot tools (${provider.id})`;
            providerHealth.degrade(toolsKey(provider.id), what, "its tools could not be made, so bots don't get them");
            // Redacted of its own secrets too (a connector's tokens), when it has any.
            logFailure(() => `${what}: not offered: ${loggable(error, provider.secrets)}`);
          },
          recovered: (provider) => { providerHealth.recover(toolsKey(provider.id)); },
        },
      });
      agentApi = serveAgentApi({ port, secret, handle: agentHandle });
      access = { url: `http://127.0.0.1:${agentApi.port}`, secret };
      deps.reservedPorts?.add(agentApi.port);
      try {
        const metrics = new MetricsStore(join(paths.stateDir, "metrics.db"));
        for (const warning of metrics.fileWarnings) events.warn(warning);
        monitoring = new Monitoring(metrics, () => pets.monitoringStates(placed),
          (house, pet, command) => pets.exec(house, pet)(command), Date.now,
          { vm: (pet) => pets.vmStorage(pet), homeFree: (volume) => pets.homeFree(volume), home: (volume, signal) => pets.homeUse(volume, signal), free: () => pets.hostFree(), fenced: () => pets.storageMoved(), identity: (pet) => pets.vmNow(pet) });
      } catch { events.error("Monitoring unavailable: could not open metrics database"); }
      await startWeb(loaded.daemon.webPort ?? deps.defaultPorts?.web ?? DEFAULT_WEB_PORT);
      await network.reset((entry) => {
        routeProxyLog(entry, {
          fact: (house, pet, target, outcome) => scouts.networkFact(house, pet, target, outcome), append: (event) => events.append(event), fold: (each) => denies.log(each),
          // A sign-in VM's endpoint, shown only when its VM (or, once it is gone, a built-in source) was declared to reach it.
          known: (pet, target) => (pet !== undefined && (utilities.get(pet)?.policy.allow ?? []).some((each) => sameEndpoint(each, target)))
            || knownCredentialSources().some((source) => (source.vmHosts ?? []).some((each) => sameEndpoint(each, target))),
          // Only the launching source's own known misses, by the VM's identity: one with no source known keeps its warning.
          expected: expectedMissOf((pet) => utilityVms.sourceOf(pet), knownCredentialSources()),
          audit: expectedMissLine(missesSaid, (text) => events.info(text)),
        });
      }, {
        guard: (pet, target) => allowances.guard(pet, target), observe: (pet, target, headers) => allowances.observe(pet, target, headers),
        // A sign-in's key, or an owner's secret a plugin's credential source keeps: whether a value is coming.
        tokenComing: (secret, signal, binding, value) => sourceValues.outlook(secret, signal, binding, value),
        // The key files a publication writes, checked again after its awaits: a revoked sign-in's token is never put back.
        revalidate: (secrets) => sourceValues.revalidate(secrets),
      });
      // The core's servers are bound: from here plugins may listen (never on a core port).
      ports.coreBound();
    });
    await networkRequests.start();
    // The start order (p68-design.md §3.9): every store's pending removals listed and their names held until each is
    // decided (a store whose records can't be listed is held whole); every plugin sign-in store's stages undone and
    // quarantines decided before the first reload; the removed keys' deletions resume after it (M4).
    const heldBy = new Map<string, string[]>();
    for (const def of pluginSignins.defs()) {
      const prefix = `${def.facts.id}.delete.v1.`;
      let names: string[];
      try { names = records.keysWithPrefix(prefix).map((record) => record.slice(prefix.length)); } catch {
        // Listed again with backoff (round 3 #7): each record still there then holds its name until decided.
        pluginSignins.breakStore(def.facts.id, () => {
          for (const record of records.keysWithPrefix(prefix)) {
            const name = record.slice(prefix.length);
            const release = pluginSignins.holdName(name);
            if (!release) continue;
            if (records.get(record) === undefined) release();
            else holdRemoval(name, [def.facts.id], () => release());
          }
          return true;
        });
        continue;
      }
      for (const name of names) heldBy.set(name, [...(heldBy.get(name) ?? []), def.facts.id]);
    }
    for (const [name, stores] of heldBy) {
      const release = pluginSignins.holdName(name);
      if (release) holdRemoval(name, stores, () => release());
    }
    await pluginSignins.recover();
    await reload();
    plugins.startFinished();
  } catch (error) {
    // First of all, before any cleanup or await: a failed start begins the stop as the signal does (every gate: no
    // renewal or lease starts, no plugin reload); one cut by the signal keeps the signal's budget.
    stopControl.begin(Date.now());
    const failedBounds = stopBounds(stopControl.signalledAt ?? Date.now());
    // Its approvals' timers first: an expiry scheduled by what the start had adopted never fires into a closed store.
    approvalService.stop();
    await chatWatches.stopAll();
    onboarding.stopAll();
    sourceSignins.stopAll();
    await utilityVms.stop(failedBounds.leases);
    // What was under way saves first, as at a stop (the same bounded wait, the controller's deadline), then the VMs drain.
    if (!(await renewalsThenDrain(failedBounds.leases).catch(() => false))) events.warn("stopping: a sign-in VM was still starting or being removed at the stop's deadline; the next start removes it");
    await plugins.stopAll().catch(() => {});
    await monitoring?.stop();
    await networkRequests.stop();
    await secretRequests.stop();scoutSecretRequests.stop();
    await volumeRequests.stop();
    await previews.stop();
    sourceValues.stop();
    stopLapses();
    await stopSignins();
    await network.stop();
    denies.stop();
    await chat.stop();
    await agentApi?.stop();
    await web?.stop();
    await control.stop();
    approvalBlobs?.close();
    throw error;
  }
  // Scheduled restarts run with Household's clock (production, `householdClock`), never in a daemon without it.
  const lifecycles = deps.householdClock ? new Lifecycles({
    // Placed only: an unavailable bot's VM is stopped, and nothing restarts it before a reload places it again.
    pets: () => (appliedHousehold?.houses ?? []).flatMap((house) => house.pets
      .filter((pet) => pet.lifecycle?.enabled && pet.enabled !== false && profileOf(pet).lifecycle && placed.some((each) => each.house === house.name && each.pet === pet.name))
      .map((pet) => ({ house: house.name, pet: pet.name, lifecycle: pet.lifecycle! }))),
    timezone: () => timezone,
    restart: (house, pet, notice) => environment.restartEnvironment(house, pet, "notify", notice),
    wakeUp: (house, pet, text) => { delivery.send(house, pet, { origin: "cli", text }); },
    log: (message) => events.info(message),
    error: (message) => events.error(message),
    ...(deps.lifecycleClock ? { clock: deps.lifecycleClock } : {}),
  }) : undefined;
  // Bots and sideworkers placed to run; a scout's run is its own business (it ends with its VM).
  const watchedHarness = (house: string, pet: string) => placed.find((each) => each.house === house && each.pet === pet && each.enabled !== false && roleOf(each) !== "scout");
  // Never one that may not run now: held (it can't run, or its workspace is paused), frozen or held for a backup's copy,
  // being restarted, relaunched, started or closed, or deleted; nor while the runtime's storage moved (no VM step runs).
  const harnessMay = (house: string, pet: string) => {
    const worker = sideworkers.worker(house, pet);
    const watched = watchedHarness(house, pet);
    return harnessMayRecover({
      placed: !!watched, held: delivery.isHeld(house, pet), workspacePaused: heldHouses.has(house),
      // Its harness as placement found it, still the one the registry runs: core's own always; a plugin's while that run is on.
      harnessActive: !!watched && harnessRegistry.active(watched.agent),
      backup: holds?.blocksAgent(house, pet) ?? false, restarting: relaunches.has(`${house}/${pet}`) || (environment.isRestarting?.(house, pet) ?? false),
      workerBusy: !!worker?.starting || !!worker?.closing, active: active.name(house, pet), storageMoved: !!pets.storageMoved(),
    });
  };
  harnessWatch = new HarnessWatch({
    watched: () => placed.filter((each) => each.enabled !== false && roleOf(each) !== "scout"),
    mayRecover: harnessMay,
    state: (house, pet) => pets.agentState(house, pet),
    // That agent alone, on the reload queue (nothing else changes its VM meanwhile), asked again there: its VM started as
    // a reconcile starts an exited one (its session goes on), then as after any start: told it started, messages resumed.
    recover: (house, pet) => enqueue(async (): Promise<Recovery> => {
      const current = watchedHarness(house, pet);
      if (!current || !harnessMay(house, pet)) return { started: false, why: "it may not run now" };
      if (!(await pets.startExited(current, announceStopped))) return { started: false, why: "its VM is no longer as it was, or it may not launch now" };
      delivery.restarted(house, pet); // before anything reaches the new session
      const [start] = await announceStarted([current]);
      if (watchedHarness(house, pet) && !delivery.isHeld(house, pet) && (!delivery.isSuspended(house, pet) || start?.ready)) delivery.resume(house, pet);
      return { started: true };
    }).catch((error): Recovery => ({ started: false, why: loggable(error) })),
    // A bot and its sideworkers have one budget: spawning workers never multiplies it.
    budgetOf: (house, pet) => `${house}/${sideworkers.worker(house, pet)?.parent ?? pet}`,
    gaveUp: (house, pet) => void chat.notice(house, pet, `${lifecycleTitle(house, pet)}: its harness keeps stopping. Household has started this bot's harness (or its sideworkers') again ${HARNESS_RECOVERIES} times in ${HARNESS_WINDOW_MS / 60_000} minutes and leaves it stopped now; messages to it wait. Restart it once its problem is fixed: \`house bot restart ${house} ${pet}\`, or Restart on its page in the admin.`, "notice", "home").catch(() => {}),
    log: events,
    ...(deps.harnessClock ? { clock: deps.harnessClock } : {}),
  });
  sideworkers.start();
  // A run from before runs were bound to their bot: bound to it as it is now (D-39), before any of it is acted on.
  scouts.stampParents((house, pet) => records.incarnations.current(house, pet)?.id);
  // Earlier releases' scouts left in the config, the database or on disk: one log line, once ever (the notice stays).
  try { oldScouts.logOnce(oldScouts.view(await config.load()), (line) => events.info(line)); } catch (error) { events.error(`old scouts not looked at: ${(error as Error).message}`); }
  scouts.start();
  monitoring?.start();
  harnessWatch.start();
  lifecycles?.start();
  const stopSweeping = sweepInboxes(inboxes, events);
  // A sign-in's last days are said in its bots' chats, once a day (one bot per workspace says it), for a source that
  // reminds, in core's words (app/signin-reminders.ts).
  const remindSignins = async () => {
    const household = appliedHousehold;
    if (!household) return;
    // The built-in sources' sign-ins (their info), and the stored sources' (their canonical file's end, by core's facts):
    // never an email of a stored source's in a chat (A7, O2).
    const reminding = [
      ...sources.map(({ source, live }) => ({ source, info: (key: Household["keys"][number]) => live.info(key.name, key.value) })),
      ...pluginSignins.defs().map((def) => ({ source: staticSource(def.facts), info: (key: Household["keys"][number]) => { const times = pluginSignins.times(key); return times ? { endsAt: times.endsAt } : undefined; } })),
    ];
    for (const { source, info: infoOf } of reminding) {
      if (source.remindDays === undefined) continue;
      for (const key of household.keys.filter((key) => namesSource(source, key))) {
        const info = infoOf(key);
        const said = `${source.id}.reminded.v1.${key.name}`;
        const told = info && signinReminder(source, key.name, info, Date.now(), records.get(said));
        if (!told) continue;
        // A stored source whose plugin isn't on: signing in again is refused until it is, so the reminder says so (Opus m4).
        const reminder = source.stored && !pluginSignins.flowOn(source.id) ? { ...told, text: `${told.text} Its plugin is not on: turn it on first (Settings → Plugins).` } : told;
        const tellers = new Map<string, string>();
        for (const pet of placed) if (pet.key === key.name && roleOf(pet) !== "scout" && !tellers.has(pet.house)) tellers.set(pet.house, pet.pet);
        // No bot on it to say it: nothing said, nothing recorded (a bot put on it later is told that day).
        if (!tellers.size) continue;
        for (const [house, pet] of tellers) await chat.notice(house, pet, reminder.text, "notice", "home").catch(() => {});
        events.info(`${source.marker.label} '${key.name}': ${info.endsAt !== undefined && info.endsAt <= Date.now() ? "ended" : "ends soon"}; reminded`);
        records.set(said, reminder.day);
      }
    }
  };
  const signinReminders = setInterval(() => void remindSignins().catch(() => {}), 60 * 60_000);
  signinReminders.unref?.();
  // A removed key's deletion a stop or a crash left: done now, if the key is still absent (p6-design.md §4.11).
  keyDeletions.resume();
  state = "running";
  events.info(`ready, control socket ${paths.socket}`);

  return {
    /** What a bot's deletion forgets the bot in (`BotScopes`), in order. */
    botScopes: () => botScopes.scopes(),
    /** The context blocks `pet` would be sent with its next message now (the plugins' on, the scouts'). */
    context: (house: string, pet: string) => contextOf(house, pet).text,
    /**
     * `text` as the owner's log may keep it: every secret Household holds now or has seen since the start taken out
     * (`loggedSecrets`), with every credential shape. Throws when one of them cannot be read.
     */
    redact: (text: string) => pluginRedact(redactSecrets(text, loggedSecrets())),
    /** Stops the daemon and the gateway. Pets keep running, without network until the next start. */
    /** The plugin host: what the start's error guard attributes to and fails (runDaemon). */
    plugins: {
      knows: (id: string) => plugins.knowsFrame(id),
      activeLocal: () => plugins.activeLocal(),
      /**
       * An error nothing handled that `id`'s code threw: that plugin failed and turned off, on the reload queue (a harness
       * plugin's only degraded until its breaker trips). A harness plugin failed: a reload, which keeps its bots as they are.
       */
      strayError: (id: string, ref: string | undefined): Promise<void> => {
        // A run turning off is untouchable (p6-design.md §4.7): its late error is said and ignored, never queued behind
        // (or ahead of) a reload, never joined.
        // Its run as it was when the error came: one that is not the live one (turning off, over, never on) is untouchable.
        const run = plugins.liveRun(id);
        if (run === undefined || plugins.stillTurningOff(id)) { events.warn(`plugin ${plugins.label(id)}: an error nothing handled came from its code${ref ? ` (ref ${ref})` : ""}, from a run of it that is not on; it stays as it is`); return Promise.resolve(); }
        // Resolves once its failure has been handled on the queue (the tests' boundary; the guard does not wait).
        return enqueue(() => plugins.strayError(id, ref, run)).then((made) => {
          // A harness failed: a reload keeps its bots as they are (a plugin's reload: none once the stop has begun).
          if (made === "failed" && plugins.installedHarnesses().some((each) => each.plugin === id) && !stoppingNow) void reload({ unlessStopping: true }).catch(() => {});
        }).catch(() => {});
      },
    },
    /** `signalledAt`: when the stop's signal came (now unless said): every deadline of the stop counts from it. */
    async stop(signalledAt: number = Date.now()) {
      // No sign-in renewal starts from here: the wait below is for those already under way, and nothing would wait for
      // one that started during it.
      sourceValues.closeRenewals();
      createChecked(); // this run's records no longer judge a creation through its config
      // One deadline for everything of the sign-ins and their VMs (the renewal wait, closing what is left, the removals
      // and boots under way, sign-in requests unwinding), counted from the signal (core/stop-bounds.ts): each step takes
      // what is left of it; the rest of the stop fits under the hard bound after it (signal + 120 s, `runDaemon`).
      // The stop's gates, if its signal has not closed them already (a stop asked directly): every deadline from it.
      stopControl.begin(signalledAt);
      const bounds = stopBounds(stopControl.signalledAt ?? signalledAt);
      const vmDeadline = bounds.leases;
      // No sign-in VM starts either: those waiting for a place are refused (a queued renewal has handed nothing in yet),
      // and the sign-in VMs are closed; a renewal's VM stays for the exchange the wait below is for.
      await utilityVms.stop(vmDeadline);
      harnessWatch?.stop();
      sideworkers.stop();
      await scouts.stop();
      // Every scout image being made ready stops, and is waited for: no download outlives the stop.
      await scoutReadiness.stop();
      await monitoring?.stop();
      // The approvals' service first: a durable change waiting stays waiting (the next start keeps it), its call told so;
      // then the writes' own continuations, whose changes end with this run.
      approvalService.stop();
      connectorWrites.stop();
      for (const connector of connectors) connector.stop();
      pluginConnectors?.stop();
      await houseInboxes.stop();
      lifecycles?.stop();
      stopSweeping();
      clearInterval(signinReminders);
      await networkRequests.stop();
      await secretRequests.stop();scoutSecretRequests.stop();
      await volumeRequests.stop();
      await previews.stop();
      sweepStop.abort(); // a removal of a set-aside home under way stops here; the next start resumes it
      const closed = control.stop();
      pets.stopWaiting();
      // A renewal under way saves the only live tokens: waited for before anything stops, then the VMs drained, until the
      // deadline (`renewalsThenDrain`, shared with a failed start).
      let vmsDone = await renewalsThenDrain(vmDeadline);
      await pluginSignins.settled(vmDeadline);
      // Then the removed keys' deletions under way (each after its key's renewal, now over), until the same deadline: each
      // finishes the step it is in, none is tried again in this run (one waiting to be, for a household.yaml that can't
      // be read, say, would otherwise hold the stop to the deadline); one left over keeps its record, done at the next
      // start (p6-design.md §4.11).
      keyDeletions.stop();
      await keyDeletions.settled(vmDeadline);
      if (keyDeletions.pending()) events.warn("stopping: a removed key's sign-in was still being deleted at the stop's deadline; the next start finishes it");
      unguardKeys();
      // The rest of the stop is measured from here (the bound ladder's margin, core/stop-bounds.ts).
      const afterWait = Date.now();
      await queue; // an in-flight reload finishes (and answers) before the gateway goes away
      // A list of a bot's chats and a setup's wait read through a messenger plugin's code: ended before the plugins are.
      await chatWatches.stopAll();
      onboarding.stopAll();
      sourceSignins.stopAll();
      await plugins.stopAll(); // each plugin's disable protocol: its servers and timers closed
      // Whatever a plugin's finish closed (none should be left by now), within what is left of the deadline: none past it.
      vmsDone = (await utilityVms.drain()) && vmsDone;
      if (!vmsDone) events.warn("stopping: a sign-in VM was still starting or being removed at the stop's deadline; the next start removes it");
      sourceValues.stop();
      stopLapses();
      await stopSignins();
      await chat.stop();
      // Resumes a backup could not do stay recorded (backup-frozen.json): the next start does them.
      holds?.stop();
      delivery.stop();
      await agentApi?.stop();
      await web?.stop();
      await network.stop();
      denies.stop();
      await closed;
      approvalBlobs?.close();
      events.info(`stopping: the rest of the stop took ${Date.now() - afterWait} ms`);
      events.info("stopped");
    },
  };
}

/** Multi-line output as one log-friendly line. */
function compact(output: string): string {
  return output.split("\n").map((line) => line.trim()).filter(Boolean).join(" | ").slice(0, 400);
}

/** The log line's tail for a pet that did not get ready: what its check saw, never an empty "it shows:". */
export function notReady(start: Pick<PetStart, "house" | "pet" | "output" | "exited">): string {
  const shown = compact(start.output ?? "");
  const restart = `\`house bot restart ${start.house} ${start.pet}\``;
  if (start.exited) return `started, but its agent exited before it got ready${shown ? `: ${shown}` : " without saying why"}; ${restart} starts it again`;
  return `started but is not ready; ${shown ? `it shows: ${shown}` : "its readiness check saw nothing"}`;
}


/**
 * Composition root for `house start`: real dependencies, in the foreground until SIGINT or SIGTERM, also during
 * the start: the docker calls running then are killed, and it exits 0 (a second signal only says it is stopping).
 * For a supervisor, a start that fails throws (exit code 1), and so does a stop that fails.
 */
/** What `house start` runs on: the VM runtime (cancelled on a signal), the egress gateway and the pets' plane. */
export interface DaemonServices {
  /**
   * The VM runtime: cancelled on a signal (a renewal's lasting commands spared), everything at the end of the stop;
   * with what a start resumes a backup's leftover pauses with, and holds use.
   */
  runtime: { cancel(everything?: boolean): void } & Partial<Pick<ContainerRuntime, "container" | "pause" | "unpause">> & {
    machine?(name: string): Promise<import("../infra/runtime").ContainerInfo | undefined>;
    mountedShares?(): { shares: MountedShare[]; unknown?: string };
  };
  /** What a backup's holds freeze (infra/freezes.ts), as the runtime runs its commands by it. */
  freezes?: FreezeState;
  network: DaemonDeps["network"];
  pets: PetPlane;
  /** The one the gateway (`network`) checks. */
  revocations: Revocations;
  /** The bots' relay tokens the gateway holds now: required, so that no services builder leaves them out of the log's redaction. */
  petTokens: NonNullable<DaemonDeps["petTokens"]>;
}

export async function runDaemon(paths: Paths, services: () => DaemonServices = () => runtimeServices(paths), options: { quickStopMs?: number; stopBoundMs?: number; launch?: DaemonLaunch } = {}): Promise<void> {
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  // One daemon per state dir, decided before anything of it is read or written: a second start fails here, before the
  // database opens (its migration and the backup before it, every service's constructor), and changes nothing. So does
  // a start while a command that needs Household stopped holds this lock (an import, an export or `house parked`).
  const instance = await holdInstanceLock(paths.stateDir);
  // Then the backup lock, read only (the locks' order: app/backup-guard.ts): no start while a backup or restore needs
  // Household not to run, or after a restore cut off midway (nothing written, no database opened or migrated, no msb
  // run; this lock given up again). Checked again, with its cleanup, once this is the one daemon (`afterBind`).
  try { refuseStartForBackup(paths.stateDir); } catch (error) { instance.release(); throw error; }
  // A migration restore's private copies a restore cut off left (no restore is marked: the check above refused one).
  sweepRestoreTemporaries(paths);
  const events = new EventLog(paths.eventLog, console.log);
  const { runtime, network, pets, revocations, freezes, petTokens } = services();
  // Before the database opens (its schema migrates then): what is to be migrated is copied aside first.
  const registry = householdRegistry();
  const { dir: backup, report } = backUpBeforeMigrating(paths, { registry });
  if (backup) events.info(`to migrate: ${report.pending.map((each) => each.name).join("; ")}; the config and the database are backed up to ${backup}`);
  const store = new SqliteStore(paths.database, registry, legacyBotRows(LEGACY_GRANTS));
  for (const problem of store.dataProblems) events.error(problem.error.message);
  for (const warning of store.fileWarnings) events.warn(warning);
  // Records the migration set aside, said once, by the start that migrated: then `house doctor` shows them until the
  // owner drops them (`house migrate forget-unreadable`).
  const unreadable = backup ? unreadableAgentCount(store) : 0;
  if (unreadable) events.error(unreadableAgentsLine(unreadable));
  const history = new HistoryRunner(paths.database, HISTORY_LIMITS.timeoutMs);
  // Plugins' named hosts sent to local test servers (development and QA, the legacy variables standing for theirs): said
  // at the start, and by doctor and status.
  const originsText = outboundOriginsText(process.env, LEGACY_GRANTS);
  const outboundOrigins = parseOutboundOrigins(originsText.text);
  for (const problem of [...originsText.problems, ...outboundOrigins.problems]) events.error(problem);
  if (outboundOrigins.origins.size) events.warn(outboundOverridesLine([...outboundOrigins.origins.keys()].map((key) => key.replace(/:443$/, ""))));
  const reservedPorts = new Set<number>();
  // The plugins' ports (the core's reserved before any plugin runs) and the crash-loop breaker's marker.
  const ports = new PortBook(reservedPorts);
  const marker = new StartMarker(markerPath(paths.stateDir));
  const bundled = bundledPlugins();
  /** The start has finished (p3-design.md §3.2 step 12): before, an error nothing handled ends the process, as ever. */
  let started = false;
  let running: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const bundledIds = new Set(bundled.flatMap((plugin) => {
    const household = plugin.manifest && typeof plugin.manifest === "object" ? (plugin.manifest as { household?: { id?: unknown } }).household : undefined;
    return typeof household?.id === "string" ? [household.id] : [];
  }));
  // An edit that moves the web or agent port onto one a plugin holds now is refused (p3-design.md §4).
  // The kinds the config is parsed with and the messengers channels open through: core's and the plugins' on.
  const checks = channelChecks();
  const channelRegistry = new ChannelRegistry(checks);
  // The harnesses the config is checked with and bots are placed on: core's and the plugins' on.
  const harnessRegistry = new HarnessRegistry(knownAgents(), bundled);
  const config = daemonConfig(paths.configFile, () => store.agentRecords, (house) => pets.resourceAllocations(house), (household) => [...configCheck(harnessRegistry.agents, undefined, channelRegistry.platforms, channelRegistry.kinds)(household), ...ports.problems(household.daemon, (id) => id)], channelRegistry.kinds, channelRegistry);
  const signalled = Promise.withResolvers<void>();
  let stopping = false;
  /** When the stop's signal came: every deadline of the stop counts from it (core/stop-bounds.ts). */
  let signalledAt: number | undefined;
  /** The hard stop armed at the signal (signal + 120 s: exit 1), cancelled once the stop is done. */
  let cancelHardStop: (() => void) | undefined;
  /** The stop's one controller (app/stop-ladder.ts): the daemon's gates close in its hook, at the signal. */
  const stopControl = new StopController();
  const boundMs = options.stopBoundMs ?? STOP_BOUND_MS;
  /** What either exit path says and exits with once its stop is over: past the hard bound, no clean stop, exit 1. */
  const overdue = () => {
    if (!stopControl.overdue(boundMs)) return false;
    try { events.error(HARD_STOP_WORDS); } catch { /* exit 1 all the same */ }
    return true;
  };
  const onSignal = (name: string) => {
    if (stopping) { try { events.info(`${name}: already stopping`); } catch { /* said as far as it can be */ } return; }
    stopping = true;
    signalledAt = Date.now();
    // Before anything else, synchronously: every gate of the stop (plugins' reloads, renewals, leases, the lease deadline).
    stopControl.begin(signalledAt);
    // Then the signal is delivered, whatever follows: the stop runs on it.
    signalled.resolve();
    // Each of the rest best-effort, none able to skip another.
    try { cancelHardStop = armHardStop({ signalledAt, boundMs, log: (line) => events.error(line), exit: () => { try { runtime.cancel(true); } catch { /* exit 1 all the same */ } process.exit(1); } }); } catch { /* the elapsed check after the stop still decides */ }
    // A start or a plugin's phase this stop interrupts is no death, even if a SIGKILL follows.
    if (name !== "unexpected errors") { try { marker.signalled(); } catch { /* the marker cannot be written */ } }
    try { events.info(`${name}: stopping`); } catch { /* the stop goes on unsaid */ }
    try { runtime.cancel(); } catch { /* an image build or a pull is not waited for */ }
    try { pets.stopWaiting(); } catch { /* nothing more to wake */ }
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  // Its terminal closed (a `house start` in a window), or a quit asked from the keyboard: a stop asked for, as SIGTERM is,
  // never taken for a crash by the breaker.
  process.on("SIGHUP", () => onSignal("SIGHUP"));
  process.on("SIGQUIT", () => onSignal("SIGQUIT"));
  let daemon;
  let loginService: Promise<LoginService> | undefined;
  const stopped = Promise.withResolvers<void>();
  let exitCode = 0; // 1 once it stops for unexpected errors: its service manager starts it again
  // The one owner of what an error nothing handled does (app/stray-errors.ts), from before the start: while it starts
  // every one is logged and ends the process with 1 (never a half-started daemon), recorded first as the death of the
  // plugin whose stack frame names it; once started, a plugin's error fails that plugin alone, and any other is logged,
  // redacted, and the daemon runs on, unless uncaught exceptions come in a loop, which stop it as a signal does, then
  // exit with 1. Counted in `house status` and `house doctor`.
  /** Before the daemon can redact (it is still starting): the config's secrets and every credential shape. */
  const startRedact = (text: string) => { let secrets: string[] = []; try { secrets = householdSecrets(config.loadSync(), knownChannelKinds()); } catch { /* the config cannot be read: shapes only */ } return redactSecrets(text, secrets); };
  const strays: StrayErrors = guardStrayErrors({
    events: process,
    log: (line) => events.error(line),
    redact: (text) => (running ? running.redact(text) : startRedact(text)),
    stop: () => { exitCode = 1; onSignal("unexpected errors"); return stopped.promise; },
    // The crash stop's exit too (its stop done or out of time): no lasting msb command outlives the process.
    exit: (code) => { runtime.cancel(true); process.exit(code); },
    started: () => started,
    attribute: (error) => pluginOfStack(error instanceof Error ? error.stack : undefined, { stateDir: paths.stateDir, known: (id) => running?.plugins.knows(id) ?? (bundledIds.has(id) || existsSync(join(pluginsDir(paths.stateDir), id))) }),
    died: (id) => marker.died(id),
    startFailed: () => marker.startFailed(),
    failPlugin: (id, ref) => running?.plugins.strayError(id, ref),
    exiting: (attributed) => { if (!stopping) marker.exited(attributed, running?.plugins.activeLocal() ?? []); },
  });
  // The local plugins on as this start begins (household.yaml's, of those added), and the start kept as in progress
  // before any plugin runs: a start that ends before it finished, however (an exit 0, SIGKILL, an abort), with no plugin
  // to blame, keeps them off after two in a row (`StartMarker.beginStart`).
  const localOn = (() => {
    try {
      return localOnAtStart(store.plugins.list(), config.loadSync().plugins ?? {}, bundledIds);
    } catch { return []; }
  })();
  try { marker.beginStart(localOn); } catch { /* the marker cannot be written: this start is not kept */ }
  if (marker.loopNotLocal()) events.error(START_LOOP_WORDS);
  // One lock per messenger bot, for the channels' pollers and for the daemon's other readers alike, its bots told apart by
  // the live registry (a plugin's while it is on).
  const writtenBots = new WrittenBots(channelRegistry);
  const reservations = new BotReservations(undefined, (bot) => writtenBots.usedBy(bot));
  try {
    daemon = await startDaemon({
      paths,
      config,
      agents: knownAgents(),
      harnesses: harnessRegistry,
      network,
      revocations,
      petTokens,
      pets,
      events,
      messages: store,
      householdClock: true,
      // The signal, as soon as it comes (even during the start): the plugins' lease deadline counts from it.
      stopControl,
      turns: { store: store.turns, targets: store.turnTargets, commits: store.commits },
      whatsapp: store.whatsapp,
      records: store,
      history,
      openChannels: openChannels({ events, reservedPorts: () => reservedPorts, messengers: channelRegistry.messengers, needs: channelRegistry.needs, kinds: channelRegistry.kinds }),
      channels: channelRegistry,
      reservations,
      writtenBots,
      channelChecks: checks,
      sessions: store,
      webAssets: () => (COMPILED ? readWebBundle(join(releaseShare(), "web")) : buildWebBundle(WEB_ENTRY)),
      reservedPorts,
      // Plugins' data in the database: the database copied aside before a plugin's data is upgraded.
      plugins: { bundled, records: store.plugins, storage: store.pluginStorage((owner) => backUpDatabase(paths, `plugin-${owner}`)), marker, ports, hostEnv: pluginHostEnv(process.env, LEGACY_GRANTS), ...pythonOf(process.env) },
      dataProblems: store.dataProblems.map((problem) => problem.error.message),
      parked: (keys) => parkedLines(paths.stateDir, knownDataContributors(), keys),
      strayErrors: () => strays?.handled() ?? 0,
      ...(outboundOrigins.origins.size ? { outbound: { origins: outboundOrigins.origins } } : {}),
      // A backup's holds: the VMs' raw lifecycle (a running VM whose main job is over still writes), their mounts.
      ...(runtime.pause && runtime.unpause && runtime.mountedShares && (runtime.machine ?? runtime.container) ? { backup: {
        runtime: { container: (runtime.machine ?? runtime.container)!.bind(runtime), pause: runtime.pause.bind(runtime), unpause: runtime.unpause.bind(runtime) },
        mounts: () => runtime.mountedShares!(), ...(freezes ? { freezes } : {}),
      } } : {}),
      // Its login service, run in here for the admin and `house service`: a hand-over or a removal stops this very
      // process, as a signal does, once its answer has gone out.
      // Its login service's status for the admin (changing it is the CLI's), made when first asked for.
      loginService: { status: async () => (await (loginService ??= machineLoginService({ platform: process.platform, uid: process.getuid?.() ?? 0, paths, house: installedHouse(), fallbackHome: homedir() }))).status() },
      // `house service install`'s stop of a Household running outside the service, or `house stop`'s: as a signal does.
      stopSelf: (why) => onSignal(`asked to stop (${why ?? "house service install"})`),
      launch: options.launch ?? "other",
      ...(runtime.container && runtime.pause && runtime.unpause ? { afterBind: () => backupAtDaemonStart(paths.stateDir, { container: runtime.container!.bind(runtime), pause: runtime.pause!.bind(runtime), unpause: runtime.unpause!.bind(runtime) }, (line) => events.info(line)) } : {}),
    });
  } catch (error) {
    // A start that failed for its own reasons (or was stopped by a signal): no plugin it had begun is blamed for it, and
    // it is no death. One that failed for a plugin's code (a `PluginFailure` naming it) is that plugin's death.
    try { marker.failedStart(stopping ? undefined : pluginOfFailure(error)); } catch { /* the marker cannot be written: the next start may count one death too many */ }
    strays.remove();
    history.stop();
    store.close();
    instance.release();
    if (!stopping) throw error;
    try { events.info(`stopped while starting (${(error as Error).message})`); } catch { /* exits all the same */ }
    // The same decision as a stop's: past the hard bound, no clean stop, exit 1.
    const code = overdue() ? 1 : 0;
    cancelHardStop?.();
    try { runtime.cancel(true); } catch { /* a renewal of a start cut short: no msb command outlives the process */ }
    process.exit(code);
  }
  running = daemon;
  started = true;
  // The local plugins running now (not merely turned on: one failed or kept off is not among them).
  try { marker.started(daemon.plugins.activeLocal()); } catch { /* the marker cannot be written: the next start counts this one as ended early */ }
  // A run past the quick-stop window: the exits before it are no loop any more (nor the fallback's).
  const settledRun = setTimeout(() => { try { marker.stoppedCleanly(); } catch { /* the marker cannot be written */ } }, options.quickStopMs ?? QUICK_STOP_MS);
  settledRun.unref?.();
  await signalled.promise;
  try {
    await daemon.stop(signalledAt);
    // Past its hard bound (a stop held up by work the hard stop's timer could not interrupt): no clean stop, exit 1.
    if (overdue()) exitCode = 1;
    // A stop for unexpected errors (a crash loop: exit 1) is no clean one: the exit it just recorded must stay, so two in
    // a row soon after starting keep the plugins they point at off (p3-design.md §3.6).
    if (exitCode === 0) try { marker.stoppedCleanly(); } catch { /* a quick exit before it may count once more */ }
  } finally {
    cancelHardStop?.();
    // Best-effort: nothing here keeps the exit code from being what the stop decided.
    try { runtime.cancel(true); } catch { /* a renewal still running past the stop's wait (or a stop that failed): nothing saves its tokens now */ }
    strays.remove();
    history.stop();
    store.close();
    instance.release();
    stopped.resolve();
  }
  process.exit(exitCode);
}

/** How long a relaunch waits for its bot to be idle before it restarts it with notice. */
const RELAUNCH_DEADLINE_MS = 10 * 60_000;

/** The one change of a launch that may wait for the bot to be idle: Household's own instructions (a feature toggled). */
const WAITS_FOR_IDLE = new Set(["HOUSEHOLD_INSTRUCTIONS"]);

/**
 * Whether a launch change (`changed`, as `launchChanges` names it: secrets' placeholders, applied by the gateway on
 * their own, already left out) restarts the bot with notice at once. Anything but its instructions does, a change not
 * recognised (any harness setting) or not known (a bot this run did not launch) too: the safe default wins.
 */
export function restartsAtOnce(changed: readonly string[] | undefined): boolean {
  return !changed?.length || changed.some((name) => !WAITS_FOR_IDLE.has(name));
}

/** What a relaunch applies, in the owner's words: the launch variables that changed named by what they are. */

export function launchWords(changed: readonly string[] | undefined): string {
  const words: Record<string, string> = { HOUSEHOLD_INSTRUCTIONS: "instructions", HOUSEHOLD_MODEL: "model", HOUSEHOLD_REASONING_EFFORT: "reasoning effort", HOUSEHOLD_PERMISSION_MODE: "permission mode", [KEY_CHANGED]: "key" };
  const named = [...new Set((changed ?? []).map((name) => words[name] ?? "launch settings"))];
  const list = named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : named[0] ?? "launch settings";
  return `its changed ${list}`;
}

/**
 * The plugins' inbox source kinds, each read by a test's stand-in (`DaemonDeps.inboxPoller`) instead of the plugin's code:
 * their descriptions and their owners kept (so the seam checks their destinations and masks what comes back as ever).
 */
function standInProviders(providers: ReadonlyMap<string, InboxSourceProvider>, poll: Poller, made: WeakMap<InboxSourceProvider, InboxSourceProvider>): ReadonlyMap<string, InboxSourceProvider> {
  return new Map([...providers].map(([kind, provider]) => {
    // The same stand-in for the same activation: a lock kept by the provider's identity stays kept.
    const known = made.get(provider);
    if (known) return [kind, known];
    const standIn: InboxSourceProvider = {
      ...provider,
      poll: (source, cursor, initial, signal, name, scope) => poll(source as PollSource, cursor, initial, signal, name, scope),
      test: (source, signal, name) => (poll.test ?? poll)(source as PollSource, undefined, "new", signal, name),
    };
    made.set(provider, standIn);
    return [kind, standIn];
  }));
}
