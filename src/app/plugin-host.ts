import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readSync } from "node:fs";
import type { Server } from "bun";
import { join } from "node:path";
import { z } from "zod";
import { brandOf, HouseholdError } from "../core/errors";
import { LEASE_CAP_MS } from "../core/stop-bounds";
import { DownloadRefused, inboxPostText, QUEUED_UNAVAILABLE, RateLimited, StatusGone, type Channel, type SeenChat } from "../core/channel";
import { DoneThen, MayHaveHappened, NotDone } from "../core/approval-records";
import { channelName, inboxKey, parsePlaceKey, petPlaceKey, shownChatTitle, topicPlaceKey, type ChannelKindSpec, type FieldCheck, type WatchChats } from "../core/channels";
import { profileOf } from "../core/agent-profile";
import { credentialSchema, TOO_LARGE } from "../core/config-fields";
import { timerMs } from "../core/clock";
import { redactValues, sanitizeDescription, valuesRedactor } from "../core/redact";
import { SecretSlots } from "../core/secret-slots";
import { SOURCE_MARKER } from "../core/secrets";
import { connectorListProblem, type FailClosedShape } from "../core/connector-lists";
import { connectorContributionsProblem, describedConnectorProblem } from "../core/connector-contract";
import { describedSourceProblem, sourceContributionsProblem } from "../core/secret-sources";
import type { KeyListing, KeyValueStore } from "../infra/sqlite-store";
import { messengerDescription, type MessengerContribution, type MessengerDescription, type Opened, type PluginWantedChannel, type WantedChannel } from "../core/messenger";
import type { House } from "../core/household";
import { isHouseFeature, isKeptSwitch, KEPT_SWITCHES, type RegisteredFeature } from "../core/house-features";
import type { ContextBlock } from "../core/context";
import { CORE_SECTION_TITLES, type ContributedSection } from "../core/prompts";
import { routeSegments, type RouteSegment } from "../core/plugin-route-paths";
import { block, carriesAnyHouseholdTag, tagFreeJson } from "../core/tags";
import { grantWords, RESTART_WORDS, shownGrantNames, type GrantNames, type OwnerRequestKind, type PluginOwnerRequests, KV_KEY_MAX, KV_LIST_MAX, KV_LIST_MAX_CHARS, KV_VALUE_MAX_BYTES, LISTEN_BODY_MAX, LISTEN_CLOSE_GRACE_MS, LISTEN_IDLE_MAX_S, NET_TIMEOUT_MAX_MS, type BotRef, type ListenOptions, type MessengerSetup, type PluginConnection, type Contributions, type Described, type SetupBotProblem, type SetupChat, type SetupContact, type HouseholdPlugin, type PluginContext, type PluginGrant, type PluginKv, type PluginBot, type PluginBotReader, type PluginLib, type PluginMessenger, type PluginNet, type PluginShortReader, type PluginServer, type PluginSql, type PluginState, type PluginTool, type PluginTurns, type PluginProcess, type ProcessLedger, type RouteBot, type ToolCaller, type TurnEvent, type TurnTarget, type ConnectorContribution, type DescribedConnector, type PluginConnectors, type CredentialSourceContribution } from "../core/plugin";
import { grantNamesOf, ManifestError, NEVER_CONNECTOR_KINDS, SCRIPT_MAX_BYTES, ownTablePrefix, PLUGIN_ID, pluginSection, sectionWarning, validateManifest, type HarnessFiles, type PluginManifest } from "../core/plugin-manifest";
import { pluginSettings } from "../core/plugin-settings";
import { errorRef, type McpTool } from "../infra/mcp-server";
import { digestPluginFolder, readPluginManifest, scanLine, scanPluginFolder } from "../infra/plugin-sources";
import { pluginSkillsProblem } from "../infra/skill-copy";
import type { PendingRow, PluginRecord, PluginRecords } from "../infra/plugin-store";
import { guardedSteps, ownership, type PluginStorage, type SqlScope } from "../infra/plugin-sql";
import type { OwnerProblem } from "../infra/migration-registry";
import { parseManifestText } from "../core/plugin-manifest";
import type { KeySource, SourceProvider } from "./source-values";
import type { BundledPlugin } from "./plugins";
import type { PluginSkills } from "./skills-assembly";
import type { LocalLoad } from "./plugin-loader";
import type { StartMarker } from "./plugin-breaker";
import { pluginSwitch, type ToolProvider } from "./agent-routes";
import { handleProblem, HandleSet, type Binds, type HandleChecks, type Vouched } from "./plugin-handles";
import { scheduleLocal, scheduleNext } from "../infra/schedule";
import { parseXml } from "../infra/xml";
import type { LegacyBotRows } from "../infra/legacy-bot-rows";
import type { AdoptFrom } from "../infra/turn-targets";
import type { Turns } from "./turns";
import type { CallerGate } from "./revocations";
import { endedWords, type Requester, type RequestsEnd } from "./owner-requests";
import type { Previews } from "./previews";
import type { VolumeRequests } from "./volumes";
import type { BotDataHook } from "./bot-data";
import type { BotReservations, LongReader } from "./bot-reservations";
import { pluginNet, type OutboundIO, type OutboundLedger } from "./plugin-net";
import { pinnedDialer } from "../infra/outbound";
import { layoutOfFiles, type AgentAdapter, type HarnessLayout, type KeyKindSpec, type SubscriptionMarker } from "../core/agent";
import { declaredKeyEnv, describedHarnessProblem, literalsProblem, type DeclaredKeyEnv, type HarnessLiterals } from "../core/harness-contract";
import type { CodeFlow, DescribedHarness, DeviceFlow, SigninStartPhase, DescribedInboxSource, HarnessDriver, InboxCheck, InboxDeliveryOptions, InboxSourceContribution, KeySigninAttempt, Lease, PluginAgents, PluginFetchInit, PluginInboxes, PluginSigninsApi, PluginUtilityVm, SourceOut, SourceRef, UtilityPhase } from "../core/plugin";
import { SigninFlowRefused, signinFlowCode, type SigninFacts, type SigninFlowCode, type SigninResultIn } from "../core/signin-facts";
import { secretHost } from "../core/secrets";
import { UTILITY_LIFETIME_MS, UTILITY_OUTPUT_MAX, type UtilityVm, type UtilityVms } from "./utility-vms";
import { describedInboxProblem, knownInboxKind } from "../core/inbox-kinds";
import { pollResultSchema } from "../core/house-inboxes";
import type { InboxSecretPaths } from "../core/redact";
import type { InboxConsumerSide, SourceProvider as InboxSourceProvider } from "./inbox-seam";
import { ownedFetch, OwnedRefused, OwnedRequestError, type OwnedTarget } from "./owned-fetch";
import type { InstalledHarness } from "./agents";
import { BOUND_INBOX, NO_PYTHON, ProcessDestinationRefused, type BoundInbox, type PluginProcesses } from "./plugin-processes";
import { composeHarness, type DriverBounds } from "./plugin-harnesses";
import { harnessImageOf } from "./harness-images";
import { legacyBlock } from "./plugin-inherited";
import { ownAddresses, systemResolve } from "../infra/public-resolve";

/*
 * The plugin host (p3-design.md §3): which plugins there are (bundled ones from the registry, local ones from their
 * records and their copies in the state dir), which are on (household.yaml's `plugins.<id>.enabled`), and their lives.
 * Every entry into a plugin's code goes through `call`, bound to a generation: the describe-generation from its load
 * to its end, an activation generation per `activate`. A failure, a timeout or turning it off ends the generation,
 * and from then on everything it was given (ctx, its servers and timers, the wrappers of what it described and
 * contributed) refuses. A plugin's failure is its own: it is `failed` or `degraded` with a reason, never Household.
 */

export const DESCRIBE_TIMEOUT_MS = 2_000;
export const ACTIVATE_TIMEOUT_MS = 10_000;
export const DEACTIVATE_TIMEOUT_MS = 5_000;
export const IN_FLIGHT_WAIT_MS = 5_000;
/** How long a claimed change's `execute` may still start requests after its plugin is turned off (p4-design.md §2.6). */
export const EXECUTE_DRAIN_MS = 30_000;
/** How long a plugin's disable (Household's stop among them) waits for its programs, killed at its finish, to exit. */
export const PROCESS_EXIT_WAIT_MS = 2_000;
/**
 * A harness plugin's errors nothing handled (stray promises) this often within `STRAY_WINDOW_MS` fail it, its bots kept
 * as they are; fewer only degrade it (p6-design.md §2.10, the breaker).
 */
export const STRAY_FAILURES = 5;
export const STRAY_WINDOW_MS = 10 * 60_000;
/** Timer callbacks failing this often within `TIMER_WINDOW_MS` make the plugin degraded. */
const TIMER_FAILURES = 3;
const TIMER_WINDOW_MS = 10 * 60_000;
/** The most a plugin's context block may hold (its value as JSON): what a bot is sent with its messages. */
export const CONTEXT_MAX_CHARS = 64 * 1024;
/** The longest text of a plugin's prompt section: what every agent it reaches is told at the start of each session. */
export const PROMPT_MAX_CHARS = 4000;
/** Names a tool's input may not have at any depth: who calls comes from core, never from arguments. */
const IDENTITY_PROPERTIES = new Set(["house", "workspace", "pet", "bot", "agent"]);

/** A key `ctx.kv` takes: printable ASCII (the store matches prefixes by length, as text), at most `KV_KEY_MAX`. */
const KV_KEY = new RegExp(`^[\\x20-\\x7e]{1,${KV_KEY_MAX}}$`);

/** The plugins' folder in the state dir: local copies at `<id>/`, staging copies under `.staging/`. */
export const pluginsDir = (stateDir: string) => join(stateDir, "plugins");
export const stagingDir = (stateDir: string) => join(pluginsDir(stateDir), ".staging");

/**
 * One call into a plugin's code (`PluginHost.call`), carried by the `AsyncLocalStorage` store of everything it starts
 * (p4-design.md §2.6, N2): its plugin and generation, when it entered, whether it has settled (resolved, rejected, or
 * given up at its deadline: a continuation it left running after that counts as outside), and what its `ctx.net`
 * dispatched (§2.2 step 8, the outcome rules' ledger). `drains`: it holds the drain open (a request to the plugin's own
 * server does not: the server's close answers it, P3 §3.4).
 */
/** Aborted once `record`'s call has settled (at once when it has already). */
function endedSignal(record: CallRecord): AbortSignal {
  const ended = (record.ended ??= new AbortController());
  if (record.settled) ended.abort();
  return ended.signal;
}

/**
 * How long what an inbox source's call starts may go on (P5.9a): a `ctx.process` run or a `ctx.net.fetchOwned` request
 * of its poll or test, or of a timer it scheduled (`boundBy`), until that originating call settles or core gives it up
 * (its own signal). None outside such a call.
 */
function inboxCallLifetime(own: CallRecord | undefined): AbortSignal | undefined {
  const origin = own ? (own.boundBy ?? own) : undefined;
  if (!origin?.ownedInbox) return undefined;
  return AbortSignal.any([endedSignal(origin), ...(origin.callSignal ? [origin.callSignal] : [])]);
}

export interface CallRecord {
  plugin: string;
  generation: number;
  entered: number;
  settled: boolean;
  drains: boolean;
  ledger: { dispatched: number };
  /** A claimed change's `execute`: it drains this long after the end (`EXECUTE_DRAIN_MS`), not the usual deadline. */
  drainMs?: number;
  /**
   * The owner's "Test connection" of an unsaved inbox draft (p5-design.md §3.6 step 2): its destination, classified for
   * this call alone, which the provider's `ctx.net.fetchOwned` may reach while the call runs. Nothing else may use it.
   */
  ownedDraft?: readonly OwnedTarget[];
  /**
   * The inbox an inbox source's poll (or test) is bound to (P5.6 review H2): its own owner destination's targets as they
   * stand at each request (none once that inbox is paused, removed, changed or its workspace stopped), the only ones its
   * `fetchOwned` reaches from this call, never another inbox's record of the same origin; nothing once the call settled.
   */
  ownedInbox?: () => readonly OwnedTarget[];
  /** An inbox source's poll or test: the signal core gave it (its check's, or the test's time), aborted when core gives it up. */
  callSignal?: AbortSignal;
  /** Aborted as the call settles (made on demand, `endedSignal`): what a run its call authorized is bound to. */
  ended?: AbortController;
  /**
   * A messenger setup's call (`messengerSetup`): the credentials it was given, and every value the plugin marks while it
   * runs (whatever its length: `ctx.secrets.mark` keeps none under `SLOT_MIN_CHARS` for good), taken out of what its
   * failure logs and of what the owner is shown of it. The same array as the caller's: what is marked shows there too.
   */
  scrubbed?: string[];
  /**
   * An inbox source's `lease` (P5.7): the one bot its `ctx.messenger.holdBot` may take from this call (the inbox's own,
   * `<platform>:<bot>` as core keys it), held as an inbox's reader, named in core's words (its workspace and name).
   */
  inboxLease?: { bot: string; words: () => string };
  /**
   * The inbox source's call whose binding (`ownedInbox`, `inboxLease`) this one carries (a timer that call scheduled
   * through `ctx.timers`, or one such a timer scheduled): the binding ends once that call settled (P5.6 re-check 2, H2;
   * P5.7 review M3).
   */
  boundBy?: CallRecord;
}

/**
 * A generation of a plugin's code. It ends in two steps (§2.6): at its end (disable step 1) nothing new enters the
 * plugin's code (its servers and timers close, every ctx call refuses but a pending call's), and the calls that entered
 * before keep a live ctx while they drain; at its finish (step 6, after the drain deadline) its signal fires and
 * everything still open (requests, sockets, sleeps) is closed. A failure ends and finishes it at once (`end`).
 */
export class Generation {
  private live = true;
  private done = false;
  /**
   * How many of its requests dispatched through `ctx.net` its transport has not let go yet (P5.7 re-check M1), each
   * from its dial to its answer's end (its body read, cancelled or closed): the bots' locks it holds are kept, by the
   * host, until none is left, even when it ends at once (a failure). A count, not the promises: one whose transport
   * never lets go is not kept alive by it.
   */
  private pendingRequests = 0;
  private readonly requestsIdle: (() => void)[] = [];
  get dispatching(): number { return this.pendingRequests; }
  /** Counts `settling` among `dispatching` until it settles. */
  track(settling: Promise<unknown>): void {
    this.pendingRequests++;
    void settling.finally(() => {
      if (--this.pendingRequests > 0) return;
      for (const idle of this.requestsIdle.splice(0)) idle();
    });
  }
  /** Resolves once none of its dispatched requests is left (at once when none is). */
  requestsSettled(): Promise<void> {
    return this.pendingRequests === 0 ? Promise.resolve() : new Promise<void>((resolve) => { this.requestsIdle.push(resolve); });
  }
  /** Calls into the plugin's code under this generation, still running. */
  inFlight = 0;
  /** Those calls' records, while they run. */
  readonly records = new Set<CallRecord>();
  /** When it ended (step 1), and until when a pending call may start a new request (the drain deadline). */
  endedAt?: number;
  drainUntil?: number;
  /** Its continuations' writes of its own token stores are taken after the end (§2.6 b): an owner's turning off only. */
  exempt = false;
  private readonly enders: (() => void)[] = [];
  private readonly letGo = Promise.withResolvers<RunEnd>();
  /** Why its run ended (set as it starts ending: the owner's turning off, a failure, Household stopping). */
  endedHow?: RunEnd;
  /** Resolves, with why, once the host has let it go: its disable protocol over (after `deactivate`), or its failure. */
  get released(): Promise<RunEnd> { return this.letGo.promise; }
  /** The host let it go (`released`), for `how`. */
  release(how: RunEnd): void { this.endedHow ??= how; this.letGo.resolve(this.endedHow); }
  private readonly finishers: (() => void)[] = [];
  readonly controller = new AbortController();
  /** The caller handles and route bot handles handed its code, while each one's call runs (p5-design.md D5): emptied at its end. */
  readonly handles = new HandleSet();
  /** Its open leases (`ctx.drain.lease`, p6-design.md §4.7): each until its owner ends it, its VM closes, or a cap does. */
  readonly leases = new Set<OpenLease>();
  /** Whether a lease may be taken now: shut at its end (step 1, a failure) and at Household's stop. */
  leasesOpen = true;
  /** Its disable's lease cap, absolute (from step 1): no lease of it is used past it. */
  leaseCapAt?: number;
  constructor(readonly id: number) {}
  /** Not ended: its code may be entered. */
  get alive(): boolean { return this.live; }
  /** Finished: its signal has fired, everything of it is closed. */
  get finished(): boolean { return this.done; }
  /** Runs `fn` at its end (step 1), or now when it has ended. */
  onEnd(fn: () => void): void { if (this.live) this.enders.push(fn); else fn(); }
  /** Runs `fn` at its finish (step 6), or now when it has finished. */
  onFinish(fn: () => void): void { if (!this.done) this.finishers.push(fn); else fn(); }
  /** Step 1: nothing new enters; what entered before drains. `at`: the time it ended. */
  endDraining(at?: number): void {
    if (!this.live) return;
    this.live = false;
    this.leasesOpen = false;
    this.endedAt = at;
    // From step 1 no member that acts for a caller acts (M4): every handle of it dies now.
    this.handles.end();
    for (const fn of this.enders.splice(0)) { try { fn(); } catch { /* a resource that will not close: nothing more to do */ } }
  }
  /** Step 6: its signal fires, everything still open closes. */
  finish(): void {
    this.endDraining();
    if (this.done) return;
    this.done = true;
    // Whatever lease is still open ends with it (its exec aborted): nothing of it runs past its finish.
    for (const lease of [...this.leases]) lease.end();
    this.controller.abort();
    for (const fn of this.finishers.splice(0)) { try { fn(); } catch { /* a resource that will not close: nothing more to do */ } }
  }
  /** Ends and finishes it at once (a failure, a timeout): nothing drains. */
  end(): void { this.endDraining(); this.finish(); }
  /** Ends, finishes and lets it go at once (a failure outside the disable protocol). */
  endAndRelease(): void { this.endedHow ??= "failed"; this.end(); this.release("failed"); }
}

/**
 * An open lease of a plugin's (`ctx.drain.lease`, p6-design.md §4.7): a renewal's window in which a rotated token exists
 * only in flight. Its exec runs on its `signal` (never a stop's cancel); `vms`: the sign-in VMs it was used on (kept
 * past step 4). Ended once (`end`): by its owner, its VM's close, the disable's cap, the stop, or its generation's finish.
 */
export interface OpenLease { readonly label: string; readonly signal: AbortSignal; readonly vms: Set<UtilityVm>; readonly ended: boolean; end(): void; /** The call it was taken in: its code alone uses it after step 1. */ readonly record?: CallRecord; /** What the plugin holds of it (its `Lease`). */ token?: object }

/** Why a plugin's run ended: turned off (or removed) by the owner, failed, or Household stopping. */
export type RunEnd = "off" | "failed" | "stop";

/** What turning on a plugin whose failed run is still finishing is told (p6-design.md §2.10): never queued behind it. */
export const stillFinishingWords = (label: string) => `plugin ${label} is still finishing its previous run (a sign-in renewal may take up to 3 minutes): turn it on again once it has stopped`;

/** The start of every tool name of plugin `id`'s (`<id>_`, its dashes as underscores). */
const toolPrefix = (id: string) => `${id.replaceAll("-", "_")}_`;

/** How long after a plugin's end a write of its own token stores is still taken from any of its continuations (§2.6 b). */
export const REFRESH_WINDOW_MS = 60_000;
/** How long a refused ctx call that answers with a promise waits before it rejects (parking, §2.6): a stale loop turns once a second. */
export const PARK_MS = 1_000;

/** Why a local plugin whose code changed in this run is not loaded again: Bun keeps the first code by its path. */
/**
 * What a described callback is, in the owner's words (`house plugin ls`, status, a request's error), by its path in what
 * `describe` gave: the path itself goes to the log only, with the ref. Anything else is said as it is named.
 */
export function shownCallback(what: string): string {
  if (!what.startsWith("describe.")) return what;
  if (/^describe\.messenger\.platforms\[\d+\]\.valid$/.test(what)) return "its check of an owner id";
  if (/^describe\.messenger\.platforms\[\d+\]\.botOf$/.test(what)) return "its check of whose a bot's credential is";
  if (/^describe\.messenger\.kinds\[\d+\]\.schema \(a field's check\)$/.test(what)) return "its check of a channel's settings";
  const field = /^describe\.messenger\.kinds\[\d+\]\.checks\.([^.]+)\.\w+$/.exec(what)?.[1];
  if (field !== undefined) return /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(field) ? `its check of a channel's ${field}` : "its check of a channel's field";
  return "a check it gave";
}

/** What `describe` gives that answers with a promise, by its path: a field check's `accept` and `identify`. */
const ASYNC_CHECK = /\.checks\.[^.]+\.(?:accept|identify)$/;

export { RESTART_WORDS };

/** A plugin's failure as the owner or a bot is told it: its label and a ref to the log, never a stack or a path. */
export class PluginFailure extends HouseholdError {
  /** `plugin`: its id, when the failure is its code's (what the crash-loop breaker counts as its death). */
  constructor(label: string, readonly reason: string, readonly plugin?: string) {
    super(`plugin ${label}: ${reason}`);
  }
}

/** The plugin whose code `error` is the failure of (a `PluginFailure` naming it), if any. */
export const pluginOfFailure = (error: unknown): string | undefined => (error instanceof PluginFailure ? error.plugin : undefined);

/**
 * Settings as household.yaml has them, compared across reloads: any value the config holds, a cycle through its aliases
 * included (a reference back to an enclosing map or list is written as how far up it is). One that still can't be
 * written (a getter that throws) is one key: a corrected value is another, and so is tried again.
 */
function settingsKey(raw: unknown): string {
  const up: object[] = [];
  const write = (value: unknown): string => {
    if (value === null || value === undefined) return "null";
    // A number JSON can't write (`.inf`, `.nan`) is told apart from none at all.
    if (typeof value === "number" && !Number.isFinite(value)) return String(value);
    if (typeof value !== "object") return typeof value === "bigint" ? `${value}n` : JSON.stringify(value) ?? `"${typeof value}"`;
    const back = up.lastIndexOf(value);
    if (back !== -1) return `^${up.length - back}`;
    up.push(value);
    try {
      return Array.isArray(value) ? `[${value.map(write).join(",")}]` : value instanceof Date ? JSON.stringify(value.toISOString()) : `{${Object.keys(value).map((name) => `${JSON.stringify(name)}:${write((value as Record<string, unknown>)[name])}`).join(",")}}`;
    } finally { up.pop(); }
  };
  try { return write(raw); } catch { return "(settings that can't be written)"; }
}

/** Why a plugin failed, for its state: a failure's own words (without its label), or the error's message. */
const reasonOf = (error: unknown) => (error instanceof PluginFailure ? error.reason : error instanceof Error ? error.message : String(error));

/** The words for a plugin turned off whose handle is still used. */
const offWords = (label: string) => `plugin ${label} is turned off`;

/** A plugin as the API lists it. */
export interface PluginView {
  id: string;
  /** Its previous run is still finishing (turning off, or a failed key source's renewal under its lease): look again soon. */
  finishing?: true;
  label: string;
  description: string;
  version: string;
  source: "bundled" | "local";
  /** Whether household.yaml (or the default) wants it on. */
  enabled: boolean;
  state: PluginState;
  reason?: string;
  grants: { grant: string; words: string }[];
  /** What its grants name (hosts, harnesses, programs…), for the admin to say in its own words; absent without a manifest. */
  grantNames?: GrantNames;
  /**
   * A local plugin using a part of a contract not frozen yet (a messenger's channel tools, `Channel.tools`): made for this
   * minor version only. Never a bundled one.
   */
  unstable: boolean;
  /** The ports its servers listen on now. */
  ports: number[];
  /** Words its section in household.yaml holds that Household does not read (`sectionWarning`): it works on. */
  warning?: string;
  /** A local plugin that replaces a bundled one of its id. */
  override?: true;
  /** Kept off by the crash-loop breaker: turning it on tries again. */
  breaker?: true;
  /** What it provides, by name (kinds, platforms, its switch, its context tag): reserved for it while it is installed. */
  provides: string[];
  /** It declares settings (`GET /api/plugins/:id/settings` gives them): the admin shows its form. */
  hasSettings?: true;
  /** Deleted bots' data it still keeps, waiting to be archived and cleared (`plugin_pending`), oldest first. */
  pending?: PendingView[];
  /** Finishing that data failed (as it was turned on, or at the last reload while on): finishing it without the archive is the way out. */
  pendingFailing?: true;
  /**
   * It gives no way to clear a bot's data at all: finishing then forgets those deletions, only while it is off, and what
   * it kept of those bots stays in its tables (a bot of the same name may see it once it is on again).
   */
  pendingUnclearable?: true;
  /** With the grant `outbound`: what its `ctx.net` sent (requests dispatched) and refused since Household started. */
  outbound?: OutboundLedger;
  /** With the grant `process`: what its programs did since Household started (`ctx.process`). */
  processes?: ProcessLedger;
  /** Wanted on, and turned on in this many seconds: its previous run is still finishing (§2.6 c). */
  startsIn?: number;
}

/** An installed plugin that is not on now, as the owner is told a name of it needs it: its id, its label, whether it failed. */
export interface OffPlugin {
  id: string;
  label: string;
  failed?: true;
}

/** A deleted bot's data a plugin still keeps, as the API shows it. */
export interface PendingView {
  /** The row: what the owner confirms finishing without the archive names. */
  id: number;
  house: string;
  pet: string;
  /** When the deletion left it pending. */
  since: number;
  /** The archive its export goes into (a name under the homes' archive), when the bot's files were kept. */
  archive?: string;
  /** The owner chose to finish it without its archive: who and when. */
  withoutArchive?: { by: string; at: number };
}

/** Why a plugin is failed or not working fully while deleted bots' data of it cannot be finished, with the way out. */
export const drainWords = (id: string, why: string) =>
  `could not finish a deleted bot's data (${why}); \`house plugin pending ${id}\` lists what waits, and finishing it without its archive is the way out when the archive keeps failing`;

/** A plugin's owner route as the API dispatches it (`ownerRoutes`). */
export interface OwnerRoute {
  method: string;
  segments: RouteSegment[];
  /** "parent": answered for a sideworker's path too, as its parent's (the route's data is theirs to share, memory's). */
  helpers?: "parent";
  /**
   * `bot`: the bot a route under a bot's own path is for, as core resolved it (handed to the plugin as a `RouteBot`), and
   * its incarnation as bound when the request came in (`null`: none): refused when the name is another bot's by now.
   */
  handle(request: Request, params: Record<string, string>, bot?: { house: string; bot: string; incarnation?: string | null }): Promise<Response>;
}

/** One plugin the host knows. */
interface Entry {
  id: string;
  /** Why it is blocked (`legacyBlocked`), found as it was turned off: failed with it once its finish is over. */
  blockAfterFinish?: string;
  /** While its disable waits for its open leases: until when at most (`leaseWait`), for the owner's words. */
  leasesUntil?: number;
  /** Its disable's finish, running outside the reload queue (`disable`): it is `disabling` until it settles. */
  finishing?: Promise<void>;
  /**
   * A key source's failure whose run waits for its open leases (p6-design.md §2.10, N3), from its step 1 until that
   * finish is over: only then is anything the owner asked meanwhile taken up.
   */
  failing?: true;
  /** Turned off by its owner during that wait (its values went at once): off once the finish is over (`turnedOffFailed`). */
  offAfterFinish?: true;
  /**
   * Its credential sources' values are held (its failure, N3) and not yet withdrawn: until the owner's off withdraws
   * them, or a run of it registers again, whatever it is shown as meanwhile (a retry waiting for its window).
   */
  valuesHeld?: true;
  /** What waits on its connector kinds was left waiting by its failure: the owner's off cancels it, once. */
  connectorsOwed?: true;
  /**
   * Failed because its local copy is missing (discovery found no folder, P8.0d): the one failure whose approved code may
   * be put back while it is turned on. Any other failure since, or a copy found, clears it.
   */
  codeMissing?: true;
  /** Turned on again after a fix (its section, its settings) while its window was open: tried once the window closes. */
  restartPending?: true;
  source: "bundled" | "local";
  manifest?: PluginManifest;
  /** Its label before a manifest could be read: the id. */
  label: string;
  bundled?: BundledPlugin;
  record?: PluginRecord;
  state: PluginState;
  reason?: string;
  breaker?: true;
  /**
   * Failed because household.yaml's settings for it were wrong: those settings, as JSON. A reload whose settings differ
   * tries it again (the owner fixed them), as turning it on would.
   */
  settingsFailed?: string;
  /** Failed for claiming names another installed plugin (or core) has: it reserves none of its own (H1). */
  clashed?: true;
  /** Wanted on by the config as last reconciled. */
  wanted: boolean;
  module?: HouseholdPlugin;
  described?: Described;
  describeGen?: Generation;
  activation?: Activation;
  settings: Record<string, unknown>;
  timerFailures: number[];
  /** A harness plugin's errors nothing handled, when each came (the breaker's window, p6-design.md §2.10); since its activation. */
  strays?: number[];
  /** Its messenger as core holds it (`messengerOf`): one object for the plugin, across its activations. */
  messenger?: MessengerContribution;
  /**
   * The bots its messenger was last asked to open channels on (`channelBots`, `<platform>:<bot>`), and while it is being
   * asked, those of the call before too: the only bots its `holdBot` takes.
   */
  toldBots?: ReadonlySet<string>;
  /** Failed as it was turned on because deleted bots' data of it could not be finished: the owner's choice tries again. */
  drainFailed?: true;
  /** On, and its deleted bots' data could not be finished at the last reload. */
  drainFailing?: true;
  /** That failure: it gives no way to clear a bot's data (no `botData`). Finishing then forgets the rows, while it is off. */
  drainNoHook?: true;
  /** The build of the code loaded now (`buildOf`), computed once as it is loaded: what waiting changes are pinned to. */
  build?: string;
  /** Failed for a broken section of its own in household.yaml (`plugins.<id>`): it counts as wanted on, not turned off. */
  sectionProblem?: true;
  /** Words its section holds that Household does not read (`sectionWarning`): said, the plugin working on. */
  sectionWarning?: string;
  /** Why it can't start (`legacyBlocked`), as last said in the log. */
  blocked?: string;
  /** Its connector operations' parameters as JSON Schema, by kind and operation, made as `describe`'s copy was. */
  connectorSchemas?: Map<string, Map<string, unknown>>;
  /** Each harness's key env (its names, its source uses' literals) as its describe's check found it (a source use's `env` is asked once, there). */
  harnessKeyEnv?: Map<string, DeclaredKeyEnv>;
  /** Its harnesses' fixed literals and placeholder suffixes as their check found them (`recheckHarnesses`). */
  harnessLiterals?: HarnessLiterals[];
}

interface Activation {
  gen: Generation;
  /** The leases handed its code (`ctx.drain.lease`), by the object it holds. */
  leaseOf?: WeakMap<object, OpenLease>;
  /** Its disable's step 4 (p6-design.md §4.7): its sign-in VMs not under an open lease are closed (`agentsOf`). */
  stepFour?: () => void;
  contributions: Contributions;
  /** The wrapper of each channel object its messenger gave (`guardedChannel`): one per object for the activation. */
  wrappers: WeakMap<object, object>;
  servers: Set<PluginServer>;
  listeners: ((settings: Record<string, unknown>) => void)[];
  /** Its tools as the agent API's provider (`toolProviders`): one object for the activation. */
  provider?: ToolProvider;
  /** Its context read failed: not read again until the next reload (`reconcile`). */
  contextFailed?: true;
  /** What it handed the log once its generation had ended (as it let go): waited for, within bounds, by `disable`. */
  leaving: Promise<void>[];
  /** Its connector kinds are registered (`PluginHostDeps.connectors.register` resolved). */
  connectorsRegistered?: true;
  /** Its credential sources are registered (`PluginHostDeps.credentialSources.register` called). */
  sourcesRegistered?: true;
  /** Settles at its generation's finish (its storage closed): what core's frame holds a workspace's turn for at most. */
  finished?: Promise<void>;
  /** Its harnesses as core runs them (`harnessAdapters`): one adapter per harness for the activation. */
  harnesses?: Map<string, AgentAdapter>;
  /** Its inbox source kinds as core's seam calls them (`inboxProviders`), each a call into its code under this generation. */
  inboxProviders?: Map<string, InboxSourceProvider>;
  /**
   * Its `turns.afterDrain()` call while it runs (its record, which its continuations carry): the only code `ctx.turns.adopt`
   * lets through, never a timer or anything else of it running meanwhile.
   */
  afterDrain?: CallRecord;
  /** Its `turns.adopt()` call while it runs (Household's adoption pass at a reload): where `ctx.turns.adopt` works too. */
  adopting?: CallRecord;
  /** Its listeners of the household's timezone (`ctx.household.onTimezone`), and the zone they were last told (or read). */
  timezoneListeners: ((timezone: string) => void)[];
  toldTimezone?: string;
  /** The turn targets core issued this activation (`ctx.turns.target`, `adopt`): each frozen object, by its id. */
  targets: WeakMap<object, string>;
  /**
   * Its `activate()` and `turns.afterDrain()` calls (their records, which their continuations carry, even after they
   * returned): no program runs under them (p5-design.md §3.8, the boot-loop lesson).
   */
  starting: Set<CallRecord>;
  /** Its programs' scripts, by id, read once as it was turned on (grant `process`). */
  scripts: Map<string, string>;
  /** Its programs running now, by their exits: killed at its finish, and waited for (`PROCESS_EXIT_WAIT_MS`) as it lets go. */
  children: Set<Promise<unknown>>;
}

/** Where the host's ports come from and go: the core's, reserved before any plugin runs, and those plugins hold. */
export class PortBook {
  private bound = false;
  private readonly held = new Map<number, string>();
  constructor(readonly reserved: Set<number> = new Set()) {}
  /** Reserves the core's ports (web, agent, the gateway's proxy and relay): no plugin may listen on one. */
  reserve(...ports: (number | undefined)[]): void { for (const port of ports) if (port) this.reserved.add(port); }
  /** The core's servers are bound: plugins may listen from now on. */
  coreBound(): void { this.bound = true; }
  get isCoreBound(): boolean { return this.bound; }
  /** The plugin holding `port` now, if any. */
  holder(port: number): string | undefined { return this.held.get(port); }
  hold(port: number, id: string): void { this.held.set(port, id); }
  release(port: number): void { this.held.delete(port); }
  /** Every port a plugin holds now. */
  heldPorts(): number[] { return [...this.held.keys()]; }
  heldBy(id: string): number[] { return [...this.held].filter(([, holder]) => holder === id).map(([port]) => port).sort((a, b) => a - b); }
  /** Why a config that moves the web or agent port to `ports` cannot be taken: a plugin holds one. */
  problems(ports: { webPort?: number; agentPort?: number }, label: (id: string) => string): string[] {
    return (["webPort", "agentPort"] as const).flatMap((key) => {
      const port = ports[key];
      const holder = port ? this.held.get(port) : undefined;
      return holder ? [`daemon.${key}: port ${port} is held by plugin ${label(holder)}: choose another, or turn ${label(holder)} off first`] : [];
    });
  }
}

/** What `house status` and `house doctor` say of a plugin not working, or listening on ports (`StatusReport.plugins`). */
export function pluginLine(plugin: { id: string; label: string; state: string; reason?: string; ports?: number[]; breaker?: true; warning?: string }): string {
  const ports = plugin.ports?.length ? `; listens on port${plugin.ports.length === 1 ? "" : "s"} ${plugin.ports.join(", ")}` : "";
  const warning = plugin.warning ? `; ${plugin.warning}` : "";
  if (plugin.state === "failed" || plugin.state === "degraded") return `plugin ${plugin.label}: ${plugin.state}: ${plugin.reason ?? "see the log"}${plugin.breaker ? " (`house plugin enable " + plugin.id + "` tries it again)" : ""}${ports}${warning}`;
  return `plugin ${plugin.label}${plugin.warning ? `: ${plugin.warning}` : ""}${ports}`;
}

/**
 * What a plugin keeps from before it was one (`LEGACY_GRANTS`): tables, other schema objects (triggers, indexes),
 * features; the one of Household's own context tags that is its (`household-<id>`: its id may then be that tag's name,
 * which no other plugin may take); and the paths of the owner's API under a bot's own path that its bot routes answer,
 * as they were (`from`, a path's segments after `/api/houses/:house/pets/:pet/`, standing for `to` there, the rest of
 * the path kept).
 */
export interface LegacyGrant {
  tables?: readonly string[];
  objects?: readonly string[];
  features?: readonly string[];
  tag?: string;
  botRoutes?: readonly { from: string; to: string }[];
  /** The daemon's environment variables it read before it was a plugin (`HOUSEHOLD_GOOGLE_CLIENT_ID`): its `hostEnv` may name them. */
  env?: readonly string[];
  /**
   * The keys of Household's key-value records it kept before it was a plugin (`ctx.kv`): exact keys
   * (`house.connectors.google.v1`), reached by `get`, `set` and `delete` alone, and prefixes (`telegram.`), listed too.
   */
  kv?: {
    keys?: readonly string[];
    prefixes?: readonly string[];
    /**
     * Those it reads and lists but never writes through `ctx.kv`, each a prefix or a whole key (`house.inboxes.v1.`, the
     * inboxes' states; `inboxes.renames.v1`, inboxes' former names): core writes them, each bound to what owns it (an
     * inbox's state through `ctx.inbox.save`, for its incarnation; the former names by a state migration).
     */
    readOnly?: readonly string[];
  };
  /**
   * The lock keys of its connectors' waiting changes it kept before it was a plugin (`gmail-draft:`): a key it names
   * starting with one is stored as it is, byte for byte, so it still meets the old records' keys. Any other is prefixed
   * with its kind (`connector:<kind>/`, p4-design.md §3.7).
   */
  lockPrefixes?: readonly string[];
  /**
   * The daemon's environment variables that sent its service to a local test server before it was a plugin
   * (`HOUSEHOLD_TELEGRAM_API`), each now standing for the outbound override of `host` (`HOUSEHOLD_OUTBOUND_ORIGINS`), for
   * one more release; one the overrides name already is left to them.
   */
  originEnv?: readonly { name: string; host: string }[];
  /**
   * The owner's API paths it answered before it was a plugin, as paths of its own now (`from` and `to` under `/api/`, the
   * rest of the path kept): answered there, for one more release.
   */
  ownRoutes?: readonly { from: string; to: string }[];
  /**
   * The harness names it keeps from before it was a plugin (`claude-code-tmux`): no other id may provide one (a local
   * plugin added in its place with `--override` may), while core still does too.
   */
  harnesses?: readonly string[];
  /**
   * The skill names it keeps from before it was a plugin (`household-schedule`): its skills may be named so, and no other
   * id's may (p5-design.md §3.1).
   */
  skills?: readonly string[];
  /**
   * The inbox source kinds that were core's before it was a plugin (the http family, P5.6): no other id may provide one
   * (a local plugin added over it with `--override` may).
   */
  inboxSources?: readonly string[];
  /**
   * The registry grants of its id (`REGISTRY_GRANTS`: `bot-turns`, `inbox-delivery`, `owner-requests`, p5-design.md
   * D17): the only way a plugin has one, the bundled plugin of the id or a local one added over it with `--override`.
   */
  grants?: readonly PluginGrant[];
  /**
   * The origins of messages it owns (`cron`, `inbox`): what core reads to know a plugin's part (its holds, its turns),
   * never its id. No two ids own one.
   */
  origins?: readonly string[];
  /** The owner-request kinds it may ask for (`preview`, `folder`): its manifest's `household.ownerRequests` is a subset. */
  ownerRequests?: readonly OwnerRequestKind[];
  /**
   * Where its rows from before turn targets are (p5-design.md §3.4 Targets): a table it is granted, the columns of a row's
   * workspace, bot and target. `ctx.turns.adopt` issues a target only for a bot that still has a scheduled row there
   * without one; core reads it, never writes it.
   */
  adoptFrom?: AdoptFrom;
  /**
   * Where its tables from before it was a plugin name their bot (`LegacyBotRows`): rows an older Household still reads
   * by name, so the records count them as the bot's (a deletion's leftovers, whether it is on or not) and delete them at
   * the bot's deletion, at once, on or off (P5.4 review, H1, H2). Its bots' data is then wholly there: it keeps no
   * `botData` of its own, and a deletion leaves it no pending row.
   */
  botRows?: readonly LegacyBotRows[];
  /**
   * Rows of its tables from before that an older Household reads as still running (cron: runs `received`, `dispatching`
   * or `delivered`): while it is not on, they may not follow their messages any more, so status and `house doctor` say
   * to turn it on before going back to an older release (P5.4 re-review, M7).
   */
  unfinished?: { table: string; column: string; values: readonly string[] };
  /**
   * The workspace switch kept from before it was a plugin that gates its tools (`inboxes`): one of Household's own or of
   * its `features`, with Household's own switches' rule (a workspace's bots only, D-71). A plugin of the id then has no
   * switch of its own (refused at add and at load). None: its own switch, if it has one (`provides.switch`), gates them.
   */
  toolSwitch?: string;
  /**
   * The workspace switch kept from before it was a plugin that its prompt section follows (`preview`), as Household's own
   * sections followed it, for every role the section is for (a bot's sideworkers too): one of its `features`. Its tools
   * stay ungated unless `toolSwitch` says otherwise (p5-design.md m1).
   */
  promptSwitch?: string;
  /**
   * Its section comes before every other plugin's, where Household's own section of it stood before it was a plugin
   * (Inboxes'): the bots' instructions stay byte for byte what they were, so none restarts for the move alone (P5.6).
   */
  promptFirst?: true;
  /**
   * The sign-in store it is the plugin of (p6-design.md §4.5, P6.8, P6.9): the source whose keys' folders it reads and
   * writes through `ctx.signins`, and the files each key's folder holds. Compiled once with that source's declaration
   * into a store core owns (app/signin-stores.ts), whichever plugin is installed; a store handle goes only to the bundled
   * plugin of this id, never to a local one (one added with `--override` included).
   */
  signinStore?: { source: string; files: readonly string[] };
  /**
   * The shipped facts of the key source it is the plugin of (p68-design.md §2.1, P6.8): core stores that source's
   * sign-ins (`ctx.signins`, app/signin-keys.ts) and checks what its flow answers against these, whichever plugin is
   * installed. The source's id is reserved for the bundled plugin of this id: a local one (an override included) gets no
   * source of that id, no `ctx.signins` and no sign-in VM for it.
   */
  signinSource?: SigninFacts;
}

/**
 * What a manifest of an id is checked with of its legacy grant (`ManifestContext`'s `legacy…`): its tables, context tag
 * and variables; and, with `registry` (the bundled plugin of the id, or a local one added over a bundled one), the
 * switches and skill names it keeps, the one that gates its tools, its registry grants, origins and owner-request kinds
 * (D17). An override record whose id no plugin of Household's own has any more keeps no skill name of Household's.
 */
export function legacyContext(legacy: LegacyGrant | undefined, registry: boolean) {
  return {
    ...(legacy?.tables ? { legacyTables: legacy.tables } : {}), ...(legacy?.tag ? { legacyTag: legacy.tag } : {}), ...(legacy?.env ? { legacyEnv: legacy.env } : {}),
    ...(registry && legacy?.features ? { legacyFeatures: legacy.features } : {}), ...(registry && legacy?.skills ? { legacySkills: legacy.skills } : {}), ...(registry && legacy?.toolSwitch ? { legacyToolSwitch: legacy.toolSwitch } : {}),
    ...(registry && legacy?.grants ? { legacyGrants: legacy.grants } : {}), ...(registry && legacy?.origins ? { legacyOrigins: legacy.origins } : {}), ...(registry && legacy?.ownerRequests ? { legacyOwnerRequests: legacy.ownerRequests } : {}),
  };
}

/**
 * `HOUSEHOLD_OUTBOUND_ORIGINS` as the daemon reads it (`env`'s), with each legacy variable a grant names
 * (`LegacyGrant.originEnv`) that is set taken as its host's override, unless the overrides name that host already. Such a
 * variable takes one origin only (`http://127.0.0.1:<port>`): one with a `,` (more entries smuggled in) is left out, and
 * said (`problems`).
 */
export function outboundOriginsText(env: Readonly<Record<string, string | undefined>>, legacy: Readonly<Record<string, LegacyGrant>>): { text: string | undefined; problems: string[] } {
  const given = env.HOUSEHOLD_OUTBOUND_ORIGINS;
  const named = new Set((given ?? "").split(",").map((part) => part.slice(0, part.indexOf("=")).trim().toLowerCase()).filter(Boolean));
  const problems: string[] = [];
  const aliased = Object.values(legacy).flatMap((grant) => grant.originEnv ?? []).flatMap(({ name, host }) => {
    const value = env[name]?.trim();
    if (!value || named.has(host)) return [];
    if (value.includes(",")) { problems.push(`${name}: it takes one local test server (http://127.0.0.1:<port>), not a list: left out`); return []; }
    return [`${host}=${value}`];
  });
  return { text: aliased.length ? [given, ...aliased].filter(Boolean).join(",") : given, problems };
}

/**
 * The daemon's environment variables plugins may read (`ctx.hostEnv`), taken once from `env` where the daemon starts:
 * every `HOUSEHOLD_P_…` (each plugin's own, `ownEnvPrefix`) and those a legacy grant names. Nothing else of the
 * environment reaches a plugin.
 */
export function pluginHostEnv(env: Readonly<Record<string, string | undefined>>, legacy: Readonly<Record<string, LegacyGrant>>): Record<string, string> {
  const granted = new Set(Object.values(legacy).flatMap((grant) => grant.env ?? []));
  return Object.fromEntries(Object.entries(env).filter((pair): pair is [string, string] => typeof pair[1] === "string" && (pair[0].startsWith("HOUSEHOLD_P_") || granted.has(pair[0]))));
}

/** Why a plugin is failed when its data is newer than its code knows (B14 `newer`): left as it is. */
export const newerDataWords = (problem: Pick<OwnerProblem, "version" | "known">) =>
  `its data is version ${problem.version}, newer than this version of it knows (${problem.known}): its data is left as it is; update the plugin (or Household), or restore a backup from before`;

/** Who the caller of a plugin's tool is, as core placed it (the relay's identity). */
export interface CallerOf {
  (caller: { house: string; pet: string }): { bot: string; role: ToolCaller["role"] } | undefined;
}

export interface PluginHostDeps {
  stateDir: string;
  version: string;
  bundled: readonly BundledPlugin[];
  /** A release (a compiled Household): its harness images are its lock's, by name, never a folder's. `COMPILED` unless a test says. */
  compiled?: boolean;
  legacy?: Readonly<Record<string, LegacyGrant>>;
  /** The local plugins' records; refusing (its tables could not be made) leaves local plugins unknown this start. */
  records: PluginRecords;
  /** Where plugins' lines go; `infoAsync`/`errorAsync` write without holding up the caller (else as `info`/`error`). */
  log: { info(line: string): void; warn(line: string): void; error(line: string): void; infoAsync?(line: string): Promise<void>; errorAsync?(line: string): Promise<void> };
  /** Text as the log may keep it: every secret Household knows taken out. */
  redact(text: string): string;
  /** Ids reserved at run time: the features registry's names, core tools' prefixes. */
  reservedIds(): Iterable<string>;
  /**
   * The names core has: channel kinds and platforms (no plugin may describe one), connector kinds it implements, and
   * credential sources (its sign-ins' ids and their markers' names), none of which a plugin may provide (D15).
   */
  coreNames(): { kinds: Iterable<string>; platforms: Iterable<string>; connectors?: Iterable<string>; credentialSources?: Iterable<string>; harnesses?: Iterable<string>; skills?: Iterable<string> };
  /**
   * A plugin's skills leave the folder bots' VMs mount (app/skills-assembly.ts): it was turned off or failed (disable
   * step 5). Never throws into the protocol.
   */
  skillsGone?(plugin: string): void;
  /**
   * The harness names Household keeps something of, read at each check: the config's `agent` fields and the live agent
   * records' launches (p6-design.md §2.1). Each stays reserved for the plugin that provides it (a bundled one, else the
   * local plugin whose record names it), and for no one when none does.
   */
  keptHarnessNames?(): Iterable<string>;
  /**
   * The credential sources a harness may run on the sign-ins of, by id, each with its keys' marker and the harness its
   * sign-ins reach (core's today, whatever harnesses run).
   */
  harnessSources?(): ReadonlyMap<string, SourceOfHarness>;
  /**
   * The shapes of core's harnesses' key kinds (`KeyKindSpec.match`): a plugin harness's fixed key-env literals may look
   * like none of them, nor like another plugin's (p6-design.md A.1).
   */
  coreKeyShapes?(): readonly KeyKindSpec["match"][];
  /** Core's harnesses' layouts (where each keeps its files in the guest): no plugin harness's skills folder may overlap one. */
  coreLayouts?(): readonly HarnessLayout[];
  /** How long a harness driver's call may go on with none of its commands running (`DRIVER_BOUNDS` by default; tests shorten it). */
  harnessBounds?: Partial<DriverBounds>;
  /**
   * The connector kinds Household keeps something of, read once at the host's start: a `connector:<kind>` approval, or
   * a `house.connectors.<kind>.v1` list (D15). Each stays reserved for the plugin that provides it (a bundled one, else
   * the local plugin whose record names it, removed or not), and for no one when none does.
   */
  keptConnectorKinds?(): Iterable<string>;
  /** The workspaces as last applied (or read). */
  houses(): readonly House[];
  ports: PortBook;
  marker: StartMarker;
  /**
   * Household's database for plugins' data (grant `storage`): their owners' migrations (B14), each with the database
   * copied aside first, and `ctx.storage` through the guard. None: a plugin with migrations fails, and none has storage.
   */
  storage?: PluginStorage;
  /**
   * Drains a plugin's pending rows (deleted bots' data it still keeps) through its bots' data hook, if it gives one
   * (app/bot-data.ts `drainPending`): as it is turned on, before anything of it registers, and at each reload while it
   * is on. Throws the first failure.
   */
  drain?(plugin: string, hook: BotDataHook | undefined): Promise<unknown>;
  /** Loads a local plugin's entry (app/plugin-loader.ts `loadLocalPlugin`). */
  loader(load: LocalLoad): Promise<unknown>;
  /** Core's own tools' full names: a plugin's may not be one. */
  coreToolNames?(): Iterable<string>;
  /** Who calls a tool: whose bot-scoped data, and the role. */
  callerOf?: CallerOf;
  /**
   * The name's live incarnation now (`IncarnationStore.current`): what a caller handle carries for its bot, and what a
   * handle is checked against at each use (p5-design.md M6). None: no handle binds any incarnation (each use refused).
   */
  incarnationOf?(house: string, name: string): string | undefined;
  /** Who has lost access (`Revocations`): a caller handle carries its caller's admission, checked again at each use. */
  gate?: Pick<CallerGate, "admit" | "admitted">;
  /**
   * The features registry's names (Household's own switches): no plugin's id, but the one its legacy grant gives that
   * name to (`LegacyGrant.features`). None: only `reservedIds` reserves ids.
   */
  featureNames?(): Iterable<string>;
  /**
   * The host's bounds: `inFlight` is the drain deadline (calls entered before a disable drain that long at most);
   * `refreshWindow`, how long after it a plugin's own token stores still take its writes (§2.6 b), and a re-enable waits;
   * `leaseCap`, how long a disable waits for its open leases (p6-design.md §4.7).
   */
  timeouts?: Partial<{ describe: number; activate: number; deactivate: number; inFlight: number; refreshWindow: number; executeDrain: number; leaseCap: number }>;
  /** A plugin turned on while its previous run's window was open: its window has closed now, a reload turns it on. */
  windowClosed?(): void;
  /** A plugin's disable has finished outside the reload queue (it is off now): a reload takes up what it left. */
  disabled?(): void;
  now?: () => number;
  /**
   * Household's key-value records, for plugins' `ctx.kv` (grant `storage`): its own keys (`p.<id>.`) and those a legacy
   * grant gives it. None: no plugin has `ctx.kv`.
   */
  kv?: KeyValueStore & Pick<KeyListing, "entriesWithPrefix">;
  /**
   * The connector lists an older Household keeps (`house.connectors.<kind>.v1`), by key, with each one's fail-closed
   * binding fields (`LEGACY_CONNECTOR_LISTS`): a plugin's `ctx.kv.set` of one is refused unless every entry is in that
   * shape with the mark (N1, D16).
   */
  connectorLists?: ReadonlyMap<string, FailClosedShape>;
  /**
   * The daemon's environment variables plugins may read (`ctx.hostEnv`), read once where the daemon starts: those named
   * `HOUSEHOLD_P_…` and the legacy-granted ones. A plugin sees only those its manifest names (`household.hostEnv`).
   */
  hostEnv?: Readonly<Record<string, string>>;
  /**
   * What plugins' `ctx.net.fetch` and `ctx.net.socket` connect with (grant `outbound`): the system's resolver, this
   * machine's addresses and the pinned dialer unless given. Tests replace the resolver and the dialer only, below the
   * rules; `origins` are `HOUSEHOLD_OUTBOUND_ORIGINS`'.
   */
  outbound?: Partial<OutboundIO>;
  /**
   * The one lock per messenger bot (`BotReservations`), shared with core's readers: what plugins' `ctx.messenger` takes
   * (grant `messenger`). None: nothing else reads bots, and a plugin's lock is granted at once.
   */
  reservations?: Pick<BotReservations, "hold" | "take">;
  /**
   * Core's inbox seams (app/inbox-seam.ts, p5-design.md §3.7): the consumer's side `ctx.inbox` reads through (registry
   * grant `inbox-delivery`), and the owner destinations of a provider's kinds its `ctx.net.fetchOwned` may reach (grant
   * `owner-outbound`). None: no plugin has either.
   */
  inboxes?: InboxConsumerSide;
  /**
   * Core's frame around plugins' connector kinds (app/plugin-connectors.ts): `register` as a plugin with connectors is
   * turned on, after its contributions are checked and before it counts as on (its removed workspaces' accounts
   * forgotten, its approvals bound, its tools made; a throw fails it), resolving to what undoes that at its end; and what
   * its `ctx.connectors` tells (each only narrows or renames). None: a plugin with connectors fails as it is turned on.
   */
  connectors?: {
    register(plugin: string): Promise<() => void>;
    removed(plugin: string, house: string, kind: string, connection: string, how: "disconnected" | "reconnected"): void;
    relabel(plugin: string, house: string, kind: string, connection: string, account: string): void;
    /** It counts as on now (its connectors registered, its state active). */
    active?(plugin: string): void;
    /**
     * Its run ends (before anything of it is let go): turned off or removed by the owner (`off`), failed, or Household
     * stopping. What waits on its kinds follows the lifecycle (p4-design.md §3.7). `recorded`: its kinds as its record
     * names them, when its code can't be read (a local copy missing), each with whether no other plugin names it: turned
     * off, what waits on them pinned to it is cancelled too (one with no pin only when it is the kind's sole owner).
     */
    ended?(plugin: string, how: "off" | "failed" | "stop", recorded?: readonly { kind: string; sole: boolean }[]): void;
  };
  /**
   * Core's frame around plugins' credential sources (app/source-values.ts, p4-design.md §5.2): `register` as a plugin
   * with sources is turned on (what they publish counts from then on); `ended` at once when its run ends (its disable's
   * step 1, its failure, Household stopping): their values are withdrawn before anything of it drains. None: a plugin
   * with credential sources fails as it is turned on.
   */
  credentialSources?: {
    /** May resolve later (a removed workspace's accounts deleted first): its sources count as on once it has. */
    register(plugin: string): void | Promise<void>;
    /**
     * Its sources count as on now (`SourceProvider.active`), called synchronously before anything else can run: before
     * any owner's request or change can reach them, so what core settles here races nothing. Never throws into the protocol.
     */
    active?(plugin: string): void;
    ended(plugin: string, how: "off" | "failed" | "stop"): void;
  };
  /**
   * Holds of the message origins plugins own (`LegacyGrant.origins`, p5-design.md §3.4): `hold` as the plugin that owns
   * one is turned off or fails (disable step 2), and at the start for every one (`holdOwnedOrigins`); `release` once it
   * is on (after its drain, before it registers). Idempotent both. None: nothing is held.
   */
  holds?: { hold(origin: string): void; release(origin: string): void };
  /**
   * The inbox source kinds on changed (p5-design.md §3.7 b): a plugin that provides `kinds` is on now (after its drain,
   * before it registers), or was turned off or failed (disable step 2). Core's inboxes take or let go of the locks their
   * sources read under at once (`HouseInboxes`).
   */
  inboxSourcesChanged?(kinds: readonly string[]): void;
  /**
   * Scheduled turns, core's side (app/turns.ts): what `ctx.turns` asks of core for a plugin with the registry grant
   * `bot-turns` and an origin Household's registry gives it. None: such a plugin fails as it is turned on.
   */
  turns?: Pick<Turns, "ready" | "hasTurns" | "schedule" | "status" | "on" | "issue" | "resolve" | "adopt" | "replay" | "adoptable">;
  /** The household's timezone as applied now (`ctx.household.timezone`); UTC when not given. */
  timezone?(): string;
  /**
   * Core's owner-request kinds (p5-design.md §3.9, D13): what `ctx.ownerRequests` carries a request to, for a plugin
   * with the registry grant `owner-requests` and the kinds its manifest names; `ended` as such a plugin's run ends
   * (turned off, its disable's third step; failed): its requests waiting are cancelled and its previews closed, resolved
   * once their ports are free. None: such a plugin gets no `ctx.ownerRequests`, and its members are not there.
   */
  /**
   * Plugins' programs, core's side (app/plugin-processes.ts, p5-design.md §3.8): what `ctx.process` runs through, for a
   * plugin with the grant `process`. None: such a plugin gets no `ctx.process`.
   */
  processes?: PluginProcesses;
  /**
   * Core's utility VMs (app/utility-vms.ts, p6-design.md §4.4): what `ctx.agents.utility` boots through, for a plugin
   * whose manifest declares a source's sign-in VMs (Household's own plugins only). None: such a plugin gets no `ctx.agents`.
   */
  utilityVms?: Pick<UtilityVms, "open">;
  /**
   * Plugin sign-in stores (p68-design.md §2.2, §3.3): `ctx.signins` of a source whose shipped facts the registry names
   * for the plugin (`LegacyGrant.signinSource`), and the guard of a command run under one of their leases.
   */
  signinStores?: {
    api(source: string, run: SigninRun): PluginSigninsApi;
    execGuard(lease: object, command: readonly string[], dispatch: boolean, alive: () => boolean, stdin?: string): { precheck(): boolean; still(): boolean; settle(unrun: boolean): void } | { refused: string } | undefined;
  };
  ownerRequests?: {
    preview?: Pick<Previews, "request" | "list" | "close">;
    folder?: Pick<VolumeRequests, "request">;
    ended(plugin: string, label: string, how: RequestsEnd): Promise<void>;
  };
}

/**
 * One connector kind of an installed plugin, as core's frame sees it (`PluginHost.connectorKinds`): its plugin, what it
 * described and contributed while its code runs (each function run through `run`, as the plugin's code), and what its
 * manifest names for its flows. `described` and `contribution` are there only while the plugin is on.
 */
export interface PluginConnectorKind {
  plugin: string;
  /** The plugin's label (`needs plugin X`). */
  pluginLabel: string;
  kind: string;
  state: PluginState;
  /** Its contribution is registered now (the plugin is on, and turned on fully). `contribution` is there while it registers too. */
  active: boolean;
  described?: DescribedConnector;
  /** Each operation's parameters as JSON Schema, by id (what `…_operations` shows bots). */
  schemas?: ReadonlyMap<string, unknown>;
  contribution?: ConnectorContribution;
  connect: { browserHosts: readonly string[]; pasteRedirects: readonly string[] };
  /** Its activation's number (a new one on each turning on) and signal. */
  generation?: number;
  signal?: AbortSignal;
  /** Whether household.yaml (or the default) wants its plugin on. */
  enabled: boolean;
  /** Whether its plugin is Household's own (bundled), not a local one (a local override included). */
  bundled: boolean;
  /**
   * The build of its plugin's code (p4-design.md §3.7): `bundled:<version>+<its files' digest>`, or `local:<digest>` of
   * the local copy approved. What a waiting change is pinned to.
   */
  build: string;
  /** The lock keys it kept from before it was a plugin (`LegacyGrant.lockPrefixes`): stored as they are. */
  lockPrefixes: readonly string[];
  /**
   * Runs a claimed change's `execute` (`fn`) as its code under its activation, bounded by `ms`, draining up to
   * `EXECUTE_DRAIN_MS` if its plugin is turned off meanwhile. A synchronous throw of `fn` is its promise's rejection.
   * `dispatched`: the requests it sent so far (the ledger, §2.2 step 8); `cut`: resolves, with why, once its plugin's run
   * was let go (its disable over, or its failure); `ended`: why its run is ending, once it is. `off`: its run was over
   * before it could start (nothing of it ran).
   */
  execute<T>(fn: () => T | Promise<T>, ms: number): { promise: Promise<T>; dispatched(): number; cut: Promise<RunEnd>; ended(): RunEnd | undefined } | { off: RunEnd };
  /**
   * Runs `fn` (a call into the plugin's connector) as its code under its activation, refused once that ends; one that
   * answers with a promise is bounded by `ms`. A failure that is not its own words makes the plugin degraded, and so
   * does its deadline passing, unless `transfer` (a whole file moving: its time is its size's, not the plugin's fault).
   */
  run<T>(what: string, fn: () => T, ms?: number, options?: { transfer?: boolean }): T;
}

/**
 * What every plugin is given as `lib`, frozen: no plugin can change it under another. (`z` is zod's module namespace,
 * which no one can assign to; zod's own classes are not frozen, as zod changes them itself as it works.)
 */
export const pluginLib = (): PluginLib => {
  // Core's own classes, handed out as they are: frozen with their prototypes, so no plugin changes them under core.
  for (const shared of [RateLimited, StatusGone, DownloadRefused, NotDone, MayHaveHappened, DoneThen]) { Object.freeze(shared.prototype); Object.freeze(shared); }
  return Object.freeze({
  z,
  userError: Object.freeze((message: string, status?: number) => Object.assign(new HouseholdError(message), status === undefined ? {} : { status })),
  QUEUED_UNAVAILABLE,
  places: Object.freeze({ petPlaceKey, topicPlaceKey, inboxKey, parsePlaceKey }),
  inboxPostText,
  fields: Object.freeze({ credential: credentialSchema, TOO_LARGE }),
  timerMs,
  sanitizeDescription,
  redact: (text: string, values: Iterable<string>) => redactValues(String(text), [...values].filter((value) => typeof value === "string")),
  schedule: Object.freeze({ next: (cron: string, timezone: string, after: number) => scheduleNext(cron, timezone, after), local: (localAt: string, timezone: string) => scheduleLocal(localAt, timezone) }),
  xml: Object.freeze({ parse: (text: string, options: { maxBytes: number }) => parseXml(text, options) }),
  inboxSources: Object.freeze({
    // A copy of core's own description (its schema shared, never its lists): no plugin changes what core describes.
    known: (kind: string) => {
      const described = knownInboxKind(String(kind));
      return described && Object.freeze({ ...described, credentials: [...described.credentials], identity: structuredClone(described.identity), ...(described.destination ? { destination: { ...described.destination } } : {}) });
    },
    result: (value: unknown) => { const parsed = pollResultSchema.safeParse(value); return parsed.success ? parsed.data : undefined; },
  }),
  carriesHouseholdTag: (text: string) => carriesAnyHouseholdTag(String(text)),
  tagFreeJson: (value: unknown) => tagFreeJson(value),
  RateLimited, StatusGone, DownloadRefused, NotDone, MayHaveHappened, DoneThen,
  });
};

/** `promise`, or a rejection with `words` after `ms` (the call goes on; its generation is ended by the caller). */
function timed<T>(promise: Promise<T>, ms: number, words: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new TimedOut(words)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
class TimedOut extends Error {}

/** Waits for `promises` to settle, for at most `ms` (none left: not at all); its timer holds nothing up. */
async function settledWithin(promises: readonly Promise<unknown>[], ms: number): Promise<void> {
  if (ms <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); timer.unref?.(); });
  await Promise.race([Promise.allSettled(promises), late]).finally(() => clearTimeout(timer));
}

/** Whether `promise` settled within `ms` (false: it is still running when the time is up). */
async function settledInTime(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); timer.unref?.(); });
  try { return await Promise.race([promise.then(() => true as const, () => true as const), late]); } finally { clearTimeout(timer); }
}

/** The values of a channel config's secret fields, by its kind as the plugin described it (its token among them). */
function secretFieldValues(entry: { described?: Described }, config: { kind: string } & Record<string, unknown>): string[] {
  const kind = entry.described?.messenger?.kinds.find((each) => each.spec.kind === config.kind)?.spec;
  const keys = new Set(["token", ...(kind?.fields ?? []).filter((field) => field.secret).map((field) => field.key)]);
  const fields = config.fields && typeof config.fields === "object" ? config.fields as Record<string, unknown> : {};
  return [...keys].flatMap((key) => [config[key], fields[key]]).filter((value): value is string => typeof value === "string" && value.length > 0);
}

/**
 * The names of an object's own string-keyed properties and of the methods its class chain adds (not Object's own):
 * what a copy of a plugin's object takes.
 */
function propertyNames(value: object): string[] {
  const names = new Set(Object.keys(value));
  for (let proto = Object.getPrototypeOf(value); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const name of Object.getOwnPropertyNames(proto)) if (name !== "constructor") names.add(name);
  }
  return [...names];
}

/**
 * A plugin server's `fetch` as Bun calls it: refused (404) once its generation has ended, whatever is still in flight;
 * a plugin's failure is a 500 that says only its own words (a `lib.userError`), else "internal error".
 */
export function generationFetch<S>(gen: Generation, run: (request: Request, server?: S) => Promise<Response>): (request: Request, server?: S) => Promise<Response> {
  return async (request, server) => {
    if (!gen.alive) return new Response("not found", { status: 404 });
    try {
      return await run(request, server);
    } catch (error) {
      return new Response(error instanceof HouseholdError && !(error instanceof PluginFailure) ? error.message : "internal error", { status: 500 });
    }
  };
}

/** `obj[name]` as a function bound to `obj` (its `this`), or the value as it is. */
function bound(obj: unknown, name: string): unknown {
  const value = obj && typeof obj === "object" ? (obj as Record<string, unknown>)[name] : undefined;
  return typeof value === "function" ? (...args: unknown[]) => (value as (...a: unknown[]) => unknown).apply(obj, args) : value;
}

/**
 * What `activate` gave, copied: each contribution's members read once (methods bound to their object), so what is
 * checked is what is kept, and a getter runs only here. Unknown keys are kept as names, for the check to refuse.
 */
function copyContributions(raw: unknown): Contributions {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object") throw new HouseholdError("activate gave something that is not its contributions");
  const out: Record<string, unknown> = {};
  for (const key of propertyNames(raw)) {
    const value: unknown = (raw as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (key === "tools") out.tools = { tools: bound(value, "tools") };
    else if (key === "context") out.context = { read: bound(value, "read") };
    else if (key === "botData") out.botData = { archive: bound(value, "archive"), purge: bound(value, "purge"), holds: bound(value, "holds") };
    else if (key === "messenger") {
      const setup: unknown = value && typeof value === "object" ? (value as Record<string, unknown>).setup : undefined;
      // Its setup's members read once, bound; anything else of it kept by name, for the check to refuse.
      const setupCopy = setup === undefined ? undefined : setup && typeof setup === "object"
        ? Object.fromEntries(propertyNames(setup).map((name) => [name, SETUP_MEMBERS.has(name) ? bound(setup, name) : (setup as Record<string, unknown>)[name]]))
        : setup;
      // Its field checks read once too, kind by field, each check's members bound; anything else kept, for the check to refuse.
      const checks: unknown = value && typeof value === "object" ? (value as Record<string, unknown>).checks : undefined;
      const record = (given: unknown) => (given && typeof given === "object" && !Array.isArray(given) ? given as Record<string, unknown> : undefined);
      const checksCopy = checks === undefined ? undefined : record(checks)
        ? Object.fromEntries(Object.keys(record(checks)!).map((kind) => {
          const fields = record(record(checks)![kind]);
          return [kind, fields ? Object.fromEntries(Object.keys(fields).map((key) => {
            const check = fields[key];
            return [key, check && typeof check === "object" ? Object.fromEntries(CHECK_MEMBERS.map((name) => [name, bound(check, name)])) : check];
          })) : record(checks)![kind]];
        }))
        : checks;
      out.messenger = { reconcile: bound(value, "reconcile"), ...(setupCopy === undefined ? {} : { setup: setupCopy }), ...(checksCopy === undefined ? {} : { checks: checksCopy }) };
    }
    else if (key === "prompt") {
      // Line ends as one: a CR (alone or before a line feed) is a line break, before its text is checked.
      const lines = (field: unknown) => (typeof field === "string" ? field.replace(/\r\n?/g, "\n") : field);
      out.prompt = Object.freeze({ title: lines(bound(value, "title")), for: bound(value, "for"), text: lines(bound(value, "text")) });
    }
    else if (key === "routes") out.routes = Array.isArray(value) ? [...value].map((route) => Object.freeze({ method: bound(route, "method"), path: bound(route, "path"), handle: bound(route, "handle"), ...(bound(route, "helpers") === "parent" ? { helpers: "parent" as const } : {}) })) : value;
    else if (key === "connectors") out.connectors = Array.isArray(value) ? [...value].map(copyConnector) : value;
    else if (key === "harnesses") out.harnesses = Array.isArray(value) ? [...value].map(copyDriver) : value;
    else if (key === "credentialSources") out.credentialSources = Array.isArray(value) ? [...value].map(copySource) : value;
    else if (key === "inboxSources") out.inboxSources = Array.isArray(value) ? [...value].map(copyInboxSource) : value;
    else if (key === "inboxes") out.inboxes = value && typeof value === "object" ? Object.freeze({ checkNow: bound(value, "checkNow") }) : value;
    else if (key === "turns") out.turns = value && typeof value === "object" ? Object.freeze({ afterDrain: bound(value, "afterDrain"), ...((value as { adopt?: unknown }).adopt !== undefined ? { adopt: bound(value, "adopt") } : {}), ...((value as { beforeOff?: unknown }).beforeOff !== undefined ? { beforeOff: bound(value, "beforeOff") } : {}) }) : value;
    else out[key] = value;
  }
  return out as Contributions;
}

/**
 * A connector kind `activate` gave, copied (`copyContributions`): its known members read once, each function bound to
 * its object; its write steps and its flows' handlers the same, one level down. What the check then reads is what is kept.
 */
function copyConnector(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const own = raw as Record<string, unknown>;
  const members = (value: unknown, names: readonly string[]) => value && typeof value === "object"
    ? Object.freeze(Object.fromEntries(names.flatMap((name) => { const member = bound(value, name); return member === undefined ? [] : [[name, member]]; })))
    : value;
  const flows: unknown = own.flows;
  return Object.freeze({
    kind: own.kind,
    connections: bound(raw, "connections"), disconnect: bound(raw, "disconnect"), forget: bound(raw, "forget"), read: bound(raw, "read"),
    write: members(own.write, ["validate", "prepare", "recheck", "execute", "lockKey"]),
    flows: flows && typeof flows === "object"
      ? Object.freeze(Object.fromEntries(["oauth", "paste", "device", "form"].flatMap((kind) => { const handlers: unknown = (flows as Record<string, unknown>)[kind]; return handlers === undefined ? [] : [[kind, members(handlers, ["authorize", "exchange", "start", "poll", "submit"])]]; })))
      : flows,
  });
}

/** A flow's handlers (`ConnectHandlers`), read once each and bound, by flow; anything but an object kept as it is. */
function copyFlows(flows: unknown): unknown {
  if (!flows || typeof flows !== "object") return flows;
  const members = (value: unknown) => value && typeof value === "object"
    ? Object.freeze(Object.fromEntries(["authorize", "exchange", "start", "poll", "submit"].flatMap((name) => { const member = bound(value, name); return member === undefined ? [] : [[name, member]]; })))
    : value;
  return Object.freeze(Object.fromEntries(["oauth", "paste", "device", "form"].flatMap((kind) => { const handlers: unknown = (flows as Record<string, unknown>)[kind]; return handlers === undefined ? [] : [[kind, members(handlers)]]; })));
}

/** A credential source `activate` gave, copied (`copyContributions`): its members read once, functions bound to it. */
/** Whether `manifest` declares key source `facts.id` exactly as Household ships it: its sign-in VMs, its tokens' hosts (M8). */
function declaredAsShipped(manifest: PluginManifest, facts: SigninFacts): boolean {
  const declared = manifest.provides.credentialSources?.find((each) => each.id === facts.id);
  if (!declared || declared.utility === undefined) return false;
  const hosts = [...declared.hosts].sort(), shipped = [...facts.hosts].sort();
  return hosts.length === shipped.length && hosts.every((host, index) => host === shipped[index]);
}

function copySource(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const own = raw as Record<string, unknown>;
  const disconnect = bound(raw, "disconnect");
  // A key source's code flow (p68-design.md §2.3): its two functions bound to it, read once.
  const signin = own.signin && typeof own.signin === "object" ? Object.freeze({ start: bound(own.signin, "start"), finish: bound(own.signin, "finish") }) : undefined;
  // A key source's device flow (P6.9), likewise.
  const device = own.device && typeof own.device === "object" ? Object.freeze({ start: bound(own.device, "start"), finish: bound(own.device, "finish") }) : undefined;
  return Object.freeze({ id: own.id, accounts: bound(raw, "accounts"), keep: bound(raw, "keep"), flows: copyFlows(own.flows), ...(disconnect === undefined ? {} : { disconnect }), ...(signin === undefined ? {} : { signin }), ...(device === undefined ? {} : { device }) });
}

/** An inbox source kind `activate` gave (`InboxSourceContribution`), copied: its kind read once, its functions bound to it. */
function copyInboxSource(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const own = raw as Record<string, unknown>;
  const test = bound(raw, "test"), lease = bound(raw, "lease");
  return Object.freeze({ kind: own.kind, poll: bound(raw, "poll"), ...(test === undefined ? {} : { test }), ...(lease === undefined ? {} : { lease }) });
}

/** A harness driver's members (`HarnessDriver`): read once each, functions bound to their object. */
const DRIVER_MEMBERS = ["env", "isReady", "isIdle", "translate", "send", "interrupt", "dialogVisible", "listModels"] as const;
const DRIVER_REQUIRED = ["env", "isReady", "translate", "send", "dialogVisible"] as const;

/** A harness driver `activate` gave, copied (`copyContributions`): its known members read once, its dialogs' too. */
function copyDriver(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const own = raw as Record<string, unknown>;
  const members = (value: unknown, names: readonly string[]) => value && typeof value === "object"
    ? Object.freeze(Object.fromEntries(names.flatMap((name) => { const member = bound(value, name); return member === undefined ? [] : [[name, member]]; })))
    : value;
  const dialogs: unknown = own.dialogs, screen: unknown = own.screenDialog;
  return Object.freeze({
    name: own.name,
    ...Object.fromEntries(DRIVER_MEMBERS.flatMap((name) => { const member = bound(raw, name); return member === undefined ? [] : [[name, member]]; })),
    ...(dialogs === undefined ? {} : { dialogs: members(dialogs, ["ask", "answer"]) }),
    ...(screen === undefined ? {} : { screenDialog: members(screen, ["read", "choose"]) }),
  });
}

/** Whether a JSON Schema names an identity property at any depth. */
function identityProperty(schema: unknown, depth = 0): string | undefined {
  if (!schema || typeof schema !== "object" || depth > 32) return undefined;
  if (Array.isArray(schema)) { for (const each of schema) { const found = identityProperty(each, depth + 1); if (found) return found; } return undefined; }
  const record = schema as Record<string, unknown>;
  const properties = record.properties;
  if (properties && typeof properties === "object" && !Array.isArray(properties)) {
    for (const name of Object.keys(properties)) if (IDENTITY_PROPERTIES.has(name.toLowerCase())) return name;
  }
  for (const value of Object.values(record)) { const found = identityProperty(value, depth + 1); if (found) return found; }
  return undefined;
}

/**
 * The bots the channels `wanted` run on, as the bot lock keys them (`<platform>:<bot>`): each channel's credential (its
 * token) by its kind's platform's `botOf`, as the plugin described it (wrapped: one that fails names no bot).
 */
function channelBots(entry: { described?: Described }, wanted: readonly WantedChannel[]): Set<string> {
  const kinds = new Map((entry.described?.messenger?.kinds ?? []).map((kind) => [kind.spec.kind, kind.spec.platform]));
  const platforms = new Map((entry.described?.messenger?.platforms ?? []).map((platform) => [platform.platform, platform]));
  const bots = new Set<string>();
  for (const { config } of wanted) {
    const platform = kinds.get(config.kind);
    let bot: unknown;
    try { bot = platform === undefined ? undefined : platforms.get(platform)?.botOf?.(config.token); } catch { bot = undefined; }
    if (typeof bot === "string" && bot !== "") bots.add(`${platform}:${bot}`);
  }
  return bots;
}

/**
 * What a plugin's messenger is told of the channels it is asked to open (§4): each channel's own config (a copy), and of
 * its workspace only its name, switches, bots and its owners on the platforms the plugin provides: never the workspace's
 * keys, secrets, volumes or other channels (their tokens among them).
 */
function narrowed(entry: { manifest?: PluginManifest; described?: Described }, wanted: readonly WantedChannel[]): PluginWantedChannel[] {
  const platforms = new Set(entry.manifest?.provides.platforms ?? []);
  // Its own kinds, by name: what its channels are called when the config names them not (`channelName`).
  const kinds = new Map<string, ChannelKindSpec>((entry.described?.messenger?.kinds ?? []).map((kind) => [kind.spec.kind, kind.spec]));
  return wanted.map(({ id, house, key, config, mainPlace }) => ({
    id, key, name: channelName(kinds, config), ...(mainPlace === undefined ? {} : { mainPlace }),
    config: structuredClone(config),
    house: {
      name: house.name,
      features: { ...house.features },
      bots: (house.pets ?? []).map((pet) => ({ name: pet.name, title: pet.title ?? pet.name, listedInChannel: profileOf(pet).listedInChannel })),
      owners: (house.people?.owners ?? []).filter((owner) => platforms.has(owner.platform)).map((owner) => ({ platform: owner.platform, id: owner.id })),
    },
  }));
}

/** The longest problem line a plugin's messenger may have logged and shown. */
const MESSENGER_PROBLEM_MAX = 300;

/** What a messenger's setup may have (`MessengerSetup`): each optional, each a function. */
const SETUP_MEMBERS: ReadonlySet<string> = new Set(["watch", "checkChat", "botName", "resolveChat", "watchChats", "botProblem", "fixBotProblem"]);
/** A field check's members: each read once from what a messenger gives at activation (`Contributions.messenger.checks`). */
const CHECK_MEMBERS = ["accept", "identityOf", "identify", "describe"] as const;

/** A messenger's setup as core serves it (`PluginHost.messengerSetup`): each member run as the plugin's code, what it gives checked. */
export interface WrappedSetup {
  /** The plugin's own kinds of channel: the only ones its setup is asked about. */
  kinds: readonly string[];
  watch?: MessengerSetup["watch"];
  checkChat?(token: string, chat: string, kind: string): Promise<SetupChat>;
  botName?(token: string, kind: string): Promise<string>;
  resolveChat?(fields: Record<string, string>, member: string, kind: string): Promise<{ chat: string; owner: string; url: string }>;
  watchChats?: MessengerSetup["watchChats"];
  botProblem?(token: string, kind: string): Promise<SetupBotProblem | undefined>;
  fixBotProblem?(token: string, kind: string, problem: string): Promise<void>;
}

/** One line of a plugin's setup's text as the owner may be shown it: printable, at most `max` characters; empty when it is not text. */
const setupLine = (value: unknown, max: number) => (typeof value === "string" ? sanitizeDescription(value, max) : "");

/**
 * `text` with a call's own credentials taken out (`CallRecord.scrubbed`), however short: they are this request's, so a
 * match of two characters is still that value, never a guess at another's.
 */
const scrubbedOf = (text: string, values: readonly string[]) => (values.length ? redactValues(text, values.filter((value) => typeof value === "string" && value.length > 0), "[redacted]", 1) : text);

/**
 * The JSON Schemas made of a copy's connector operations (by `<connector index>/<operation index>`), by kind and
 * operation id as the copy names them; anything that is not such a name is skipped (the copy's check refuses it).
 */
function connectorSchemasOf(copy: Described, byIndex: ReadonlyMap<string, unknown>): Map<string, Map<string, unknown>> {
  const out = new Map<string, Map<string, unknown>>();
  if (!Array.isArray(copy.connectors)) return out;
  for (const [i, connector] of copy.connectors.entries()) {
    if (!connector || typeof connector.kind !== "string" || !Array.isArray(connector.operations)) continue;
    const ops = new Map<string, unknown>();
    for (const [j, operation] of connector.operations.entries()) if (operation && typeof operation.id === "string" && byIndex.has(`${i}/${j}`)) ops.set(operation.id, byIndex.get(`${i}/${j}`));
    out.set(connector.kind, ops);
  }
  return out;
}

/** A credential source as a harness's describe is checked against: its keys' marker, the harness its sign-ins reach. */
/** What a run hands its sign-in stores (`ctx.signins`): leases, whether it is on, and whether a lease's code is admitted. */
export interface SigninRun { lease(label: string, onEnd: () => void): Lease | undefined; alive(): boolean; admits(lease: unknown): boolean }

export interface SourceOfHarness { marker: SubscriptionMarker; harness: string; /** A key source's shipped facts: every harness its keys run on, and its tokens' hosts (M8). */ reach?: { harnesses: readonly string[]; hosts: readonly string[] } }

/** Whether two lists name the same names, each once or more, in any order. */
const sameNames = (a: readonly string[], b: readonly string[]) => new Set(a).size === new Set(b).size && a.every((each) => b.includes(each));

/** A harness's files as compared: every field in one order, lists sorted. */
const canonicalFiles = (files: HarnessFiles) => [files.skills ?? null, files.workspaceSkills ?? null, files.instructions ?? null, files.session ?? null, [...files.instructionOverrides ?? []].sort(), [...files.formerInstructions ?? []].sort()];

/** The members every `Channel` has (core/channel.ts): what a plugin's channel must have to be taken as one. */
const CHANNEL_METHODS = ["isSender", "start", "stop", "post", "notice", "setChoices", "resolve", "delivered", "react"] as const;
const isChannelShaped = (value: unknown): value is object =>
  !!value && typeof value === "object" && typeof (value as { inbox?: unknown }).inbox === "string" && CHANNEL_METHODS.every((name) => typeof (value as Record<string, unknown>)[name] === "function");

/** A local plugin's script, read once without following a link, at most `SCRIPT_MAX_BYTES` (one bigger is refused). */
function readScript(path: string): string {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { throw new HouseholdError("a script of its programs cannot be read: run `house plugin add` again"); }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink > 1 || stat.size > SCRIPT_MAX_BYTES) throw new HouseholdError(`a script of its programs is not a plain file of its own of at most ${SCRIPT_MAX_BYTES / 1024} KiB`);
    const buffer = new Uint8Array(stat.size);
    let at = 0;
    while (at < buffer.length) {
      const read = readSync(fd, buffer, at, buffer.length - at, at);
      if (read === 0) break;
      at += read;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, at));
  } catch (error) {
    if (error instanceof HouseholdError) throw error;
    throw new HouseholdError("a script of its programs is not UTF-8 text");
  } finally {
    closeSync(fd);
  }
}

export class PluginHost {
  /** The calls into a stored source's sign-in flow (`signinFlow`): only their code runs commands on its sign-in VMs (m2). */
  private readonly signinCalls = new WeakSet<CallRecord>();
  /**
   * Core's own refusals of a sign-in VM (`ctx.agents.utility`: Household starting, a workspace named for its sign-in VMs,
   * the plugin turned off), by identity: a sign-in flow that lets one through is said in core's words, which no plugin
   * can forge (its own throws are classified, H1).
   */
  private readonly coreRefusals = new WeakMap<object, string>();
  private readonly entries = new Map<string, Entry>();
  /**
   * The digest of each local plugin's code this run has tried to import, by id, set before the import (a load that
   * failed halfway counts): never forgotten, a removal included, as Bun keeps a module by its path for the whole run.
   */
  private readonly attempted = new Map<string, string>();
  /** Whose each channel object a plugin's messenger gave is, for good: its plugin and its workspace. */
  private readonly channelOwners = new WeakMap<object, { plugin: string; house: string }>();
  /** The newest wrapper of each such object (`guardedChannel`): an older activation's no longer stops it. */
  private readonly latestWrapper = new WeakMap<object, object>();
  private generations = 0;
  /** The start's config parse is under way: each described callback that runs is in its plugin's parse phase meanwhile. */
  private parsing = false;
  /** Registrations during the start keep the plugins' deaths until the start has finished (`holdDeaths`), by id. */
  private holding?: Set<string>;
  /**
   * Activations whose disable protocol is under way: their log, alone of ctx, still writes, so a plugin may say what it
   * has to say as it lets go (its abort handlers, `deactivate`). Closed once the protocol is over, and at once on a failure.
   */
  private readonly disabling = new Set<Activation>();
  /** Household is stopping: no lease is taken from now on (P-5's gate, p6-design.md §4.7), and none waits past `leaseDeadline`. */
  private leasesClosed = false;
  private leaseDeadline?: number;
  /** At a stop, when a plugin's drain ends at the latest (an execute's too): the hard bound's budget. */
  private drainCutAt?: number;
  /** The last description of each inbox kind a plugin provided since Household started: its secret paths (`inboxSecretPaths`). */
  private readonly knownInboxKinds = new Map<string, InboxSecretPaths>();
  /** The plugins whose pending rows are being drained now (`drainOnce`). */
  private readonly draining = new Set<string>();
  private readonly lib = pluginLib();
  /** What each plugin's `ctx.net` dispatched and refused since the start, across its activations. */
  private readonly ledgers = new Map<string, OutboundLedger>();
  private readonly outbound: OutboundIO;
  private recordsProblem: string | undefined;
  private readonly now: () => number;
  /** The record of the plugin call each piece of plugin code runs under (§2.6): what ctx is let through for. */
  private readonly calls = new AsyncLocalStorage<CallRecord>();
  /** Refused ctx promises waiting to reject (`park`), and timers waiting for a window to close: cleared at the host's stop. */
  private readonly parked = new Set<ReturnType<typeof setTimeout>>();
  private readonly windowTimers = new Set<ReturnType<typeof setTimeout>>();
  /**
   * Until when each plugin's previous run may still write its own token stores (§2.6 b), by id: the host's, not its
   * entry's, so a removal and a new add of the id (or an `--override` over it) never forgets it (the new code would
   * write the same keys).
   */
  private readonly windows = new Map<string, number>();
  /** The wait for a window to close, by id, when the plugin was wanted on meanwhile. */
  private readonly windowWaits = new Map<string, ReturnType<typeof setTimeout>>();
  /** What each plugin marked for redaction, by id (`ctx.secrets.mark`). */
  private readonly slots = new Map<string, SecretSlots>();
  /** The redactor of what they marked, as of a version of it (`redact`). */
  private marked: { version: string; redact: (text: string) => string } | undefined;

  constructor(private readonly deps: PluginHostDeps) {
    this.now = deps.now ?? Date.now;
    // A legacy lock prefix never reaches into the prefixed space (`connector:<kind>/`) nor takes keys wholesale.
    for (const [id, grant] of Object.entries(deps.legacy ?? {})) {
      for (const prefix of grant.lockPrefixes ?? []) if (prefix.length < 4 || prefix.startsWith("connector:")) throw new Error(`plugin ${id}'s legacy lock prefix ${JSON.stringify(prefix)} must be at least 4 characters and not start with connector:`);
    }
    this.outbound = {
      resolve: deps.outbound?.resolve ?? systemResolve,
      ownAddresses: deps.outbound?.ownAddresses ?? ownAddresses,
      dialer: deps.outbound?.dialer ?? pinnedDialer(),
      origins: deps.outbound?.origins ?? new Map(),
      ...(deps.outbound?.resolveTimeoutMs === undefined ? {} : { resolveTimeoutMs: deps.outbound.resolveTimeoutMs }),
    };
  }

  /** What plugin `id` marked for redaction (`ctx.secrets.mark`), kept across its activations. */
  private slotsOf(id: string): SecretSlots {
    let slots = this.slots.get(id);
    if (!slots) this.slots.set(id, slots = new SecretSlots(this.now, {}, (name) => createHash("sha256").update(name).digest("base64")));
    return slots;
  }

  /**
   * Every value the plugins marked for redaction and still keep redacted (`ctx.secrets.mark`, their host environment
   * values among them): what every line the event log writes is redacted of, besides Household's own secrets.
   */
  secretValues(): string[] {
    return [...this.slots.values()].flatMap((slots) => slots.values());
  }

  /**
   * Text as the log and the owner may see it: every secret Household knows taken out (`deps.redact`), then every value
   * the plugins marked, through a redactor made again only when what they mark changes.
   */
  private redact(text: string): string {
    return this.redactMarked(this.deps.redact(text));
  }

  /**
   * `text` with every value the plugins marked taken out, through one redactor of all of them made again only when what
   * they mark changes (a line costs a search, never a rebuild): what the daemon's log applies to every line it writes.
   */
  redactMarked(text: string): string {
    const version = [...this.slots].map(([id, slots]) => `${id}:${slots.version()}`).join(",");
    if (this.marked?.version !== version) this.marked = { version, redact: valuesRedactor(this.secretValues()) };
    return this.marked.redact(text);
  }

  /** What `id`'s `ctx.net` dispatched and refused since the start (none when it never connected). */
  outboundLedger(id: string): OutboundLedger {
    return { ...(this.ledgers.get(id) ?? { dispatched: 0, refused: 0 }) };
  }

  private timeout(kind: "describe" | "activate" | "deactivate" | "inFlight" | "refreshWindow" | "executeDrain" | "leaseCap"): number {
    return this.deps.timeouts?.[kind] ?? { describe: DESCRIBE_TIMEOUT_MS, activate: ACTIVATE_TIMEOUT_MS, deactivate: DEACTIVATE_TIMEOUT_MS, inFlight: IN_FLIGHT_WAIT_MS, refreshWindow: REFRESH_WINDOW_MS, executeDrain: EXECUTE_DRAIN_MS, leaseCap: LEASE_CAP_MS }[kind];
  }

  /** The label of a plugin, for the owner's words. */
  label(id: string): string { return this.entries.get(id)?.label ?? id; }

  /** Whether `id` is a plugin the host knows (installed, bundled or local). */
  knows(id: string): boolean { return this.entries.has(id); }

  /** The local plugins whose code runs now. */
  activeLocal(): string[] {
    return [...this.entries.values()].filter((entry) => entry.source === "local" && entry.describeGen?.alive).map((entry) => entry.id);
  }

  // ---- failure isolation -------------------------------------------------------------------------------------------

  /** Logs a plugin's failure under a ref (redacted), and the words for the owner. */
  private failureWords(entry: Entry, what: string, error: unknown, scrubbed: readonly string[] = []): string {
    const ref = errorRef();
    let words: string;
    // A call's own credentials first, at any length (`CallRecord.scrubbed`), then every secret Household knows; then cut.
    try { words = this.redact(scrubbedOf(String(error instanceof Error ? error.message : error), scrubbed)).slice(0, 500); } catch { words = "(its message withheld)"; }
    this.deps.log.error(`plugin ${entry.id}: ${what} failed (ref ${ref}): ${words}`);
    return `${shownCallback(what)} failed (ref ${ref})`;
  }

  /** The plugin is failed: its generations end, its resources close, and `reason` says why. */
  private fail(entry: Entry, reason: string): void {
    delete entry.codeMissing;
    // A key source's failure never cuts a renewal under way (p6-design.md §2.10, N3): with a lease open, its run ends
    // here (step 1, its values held) and finishes once its open leases have ended, outside the reload queue (set as
    // `finishing` at once, so what follows leaves it to that finish).
    if (!entry.finishing && entry.activation?.gen.alive && entry.activation.gen.leases.size > 0 && this.keySourcePlugin(entry)) {
      void this.disable(entry, "failed", { atStepOne: true }).catch((error: unknown) => { this.say("error", `plugin ${entry.label}: its failure could not be handled cleanly (${reasonOf(error)})`); });
    }
    // What waits on its connector kinds learns it failed (before its executors are let go); its sources' values go.
    if (entry.activation?.gen.alive) { this.sourcesEnded(entry, "failed"); this.connectorsEnded(entry, "failed"); }
    // Its messages wait, held, until it is on again (a failure is never the owner's decision about them).
    this.markOrigins(entry, "hold");
    // What it asked the owner for is cancelled, its previews closed (p5-design.md §3.9: a failed plugin as one turned off).
    if (entry.activation?.gen.alive) void this.ownerRequestsEnded(entry, "failed");
    // A run turning off is its finish's to end (never cut: its leases, its drain); one with no finish ends here.
    if (!entry.finishing) {
      entry.activation?.gen.endAndRelease();
      entry.describeGen?.end();
      entry.activation = undefined;
    }
    entry.state = "failed";
    entry.reason = reason;
    entry.described = undefined;
    delete entry.settingsFailed;
    // What waits on its connector kinds waits (a failure is no decision about it), until the owner's off cancels it. Its
    // kinds by its record when its code can't be read (a local copy missing, P8.0d): that off cancels theirs as well.
    if ((entry.manifest?.provides.connectors ?? (entry.source === "local" ? entry.record?.connectors : undefined))?.length) entry.connectorsOwed = true;
  }

  /** Failed for its settings in household.yaml (`raw`): tried again once they change. */
  private failSettings(entry: Entry, raw: unknown, error: unknown): void {
    this.fail(entry, `its settings in household.yaml: ${(error as Error).message}`);
    entry.settingsFailed = settingsKey(raw);
  }

  /** The plugin failed in a phase of its start (or while turned on): failed, and no death of Household for the marker. */
  private failRun(entry: Entry, reason: string): void {
    this.fail(entry, reason);
    this.deps.marker.clear(entry.id);
  }

  /**
   * Whether `entry` provides a key-target credential source (one its manifest declares sign-in VMs for): its stray
   * errors degrade it until the breaker trips, and its failure waits for its open leases (p6-design.md §2.10, N3).
   */
  private keySourcePlugin(entry: Pick<Entry, "manifest">): boolean {
    return entry.manifest?.provides.credentialSources?.some((source) => source.utility !== undefined) === true;
  }

  /** Marks the plugin degraded with `reason` (its latest failure), unless it is failed or off already. */
  private degrade(entry: Entry, reason: string): void {
    if (entry.state !== "active" && entry.state !== "degraded") return;
    entry.state = "degraded";
    entry.reason = reason;
  }

  /**
   * Runs `fn` (plugin code) under `gen`: refused once it has ended, counted while in flight, and its failure caught and
   * told as the plugin's (`PluginFailure`, with a ref), never its message as is, unless it is a `lib.userError`.
   */
  call<T>(id: string, gen: Generation | undefined, what: string, fn: () => T, options: { drains?: boolean; drainMs?: number; record?: (record: CallRecord) => void; scrub?: string[] } = {}): T {
    const entry = this.entries.get(id);
    if (!entry || !gen?.alive) throw new HouseholdError(offWords(entry?.label ?? id));
    // In the start's parse, the plugin whose callback runs is the one in its phase: a death here is its own.
    if (this.parsing) {
      this.parsing = false;
      this.deps.marker.enter(id, "parse");
      try { return this.call(id, gen, what, fn, options); } finally { this.parsing = true; this.deps.marker.leave(id); }
    }
    // Its record goes with everything it starts (§2.6): settled once its answer has come, whatever it left running.
    const record: CallRecord = { plugin: id, generation: gen.id, entered: this.now(), settled: false, drains: options.drains ?? true, ledger: { dispatched: 0 }, ...(options.drainMs !== undefined ? { drainMs: options.drainMs } : {}), ...(options.scrub ? { scrubbed: options.scrub } : {}) };
    options.record?.(record);
    // Settled, its draft destination is no one's (a continuation it left running keeps the record, never the draft).
    const settle = () => { record.settled = true; delete record.ownedDraft; record.ended?.abort(); gen.records.delete(record); gen.inFlight--; };
    gen.records.add(record);
    gen.inFlight++;
    let async = false;
    try {
      const result = this.calls.run(record, fn);
      if (result && typeof (result as { then?: unknown }).then === "function") {
        async = true;
        return (result as unknown as Promise<unknown>).then(
          (value) => value,
          (error) => { throw this.callFailure(entry, what, error, record.scrubbed); },
        ).finally(settle) as T;
      }
      return result;
    } catch (error) {
      throw this.callFailure(entry, what, error, record.scrubbed);
    } finally {
      if (!async) settle();
    }
  }

  /**
   * Whether plugin `entry`'s generation `gen` lets a ctx call of kind `what` through now (§2.6). Before its end, every
   * one. After it, only from a call of that generation still pending (its record not settled): a new request or sleep
   * until the drain deadline, a `kv` read or write until 60 s after the end; and, the refresh exemption (§2.6 b), a
   * `kv-refresh` (its own token stores: a legacy connector list, a `p.<id>.` key) from any of its continuations, settled
   * or not, for those 60 s. Nothing else.
   */
  private admits(entry: Entry, gen: Generation, what: "ctx" | "net" | "kv" | "kv-refresh" | "sleep"): boolean {
    const record = this.calls.getStore();
    // A renewal's own code under its open lease (p6-design.md §4.7: the call the lease was taken in, and what it
    // started): never `ctx.net`, on or off, during a stop's lease wait too (no fall-through to a pending call's drain);
    // after step 1 its ctx reads, its kv and storage writes, its sleeps stay (and exec on its VM, `agentsOf`). Any other
    // continuation of the generation gets nothing from the lease.
    const leased = !!record && !gen.finished && [...gen.leases].some((lease) => lease.record === record);
    if (leased && what === "net") return false;
    if (gen.alive) return true;
    // Its lease open and within its absolute deadline (the cap, the stop's), whatever the timers have done yet.
    if (leased && this.leaseHolder(entry, gen, record)) return true;
    // A failed run (a key source's waits for its leases, N3): every other continuation is refused at once, no drain
    // and no refresh window for its kv writes (p6-design.md §4.7).
    if (gen.endedHow === "failed") return false;
    if (what === "sleep") what = "net";
    const at = this.now();
    // Ended with no time (a failure, a timeout: ended and finished at once): nothing drains, nothing is exempt.
    const sinceEnd = gen.endedAt === undefined ? Number.POSITIVE_INFINITY : at - gen.endedAt;
    const pending = !!record && record.plugin === entry.id && record.generation === gen.id && !record.settled;
    if (pending) {
      if (what === "ctx") return !gen.finished;
      if (what === "net") return !gen.finished && at < (record.drainMs !== undefined && gen.endedAt !== undefined ? Math.max(gen.drainUntil ?? 0, gen.endedAt + record.drainMs) : gen.drainUntil ?? 0);
      return sinceEnd < this.timeout("refreshWindow");
    }
    return what === "kv-refresh" && gen.exempt && sinceEnd < this.timeout("refreshWindow");
  }

  /** Whether `record` is the code of an open lease of `gen`'s, not past its absolute deadline (`leaseLive`). */
  private leaseHolder(entry: Pick<Entry, "label">, gen: Generation, record: CallRecord | undefined): boolean {
    if (!record || gen.finished) return false;
    const lease = [...gen.leases].find((each) => each.record === record);
    return lease !== undefined && this.leaseLive(entry, gen, lease);
  }

  /**
   * A refused ctx call that answers with a promise (`net.fetch`, `net.socket`, `timers.sleep`): it rejects only after
   * `PARK_MS`, on a timer that holds nothing up, so a stale loop that catches and retries turns once a second instead of
   * spinning. At the host's stop these timers are cleared and their promises left as they are (`stopAll`).
   */
  private park<T>(error: Error): Promise<T> {
    return new Promise<T>((_, reject) => {
      const timer = setTimeout(() => { this.parked.delete(timer); reject(error); }, PARK_MS);
      timer.unref?.();
      this.parked.add(timer);
    });
  }

  private callFailure(entry: Entry, what: string, error: unknown, scrubbed?: readonly string[]): Error {
    if (error instanceof HouseholdError) return error;
    // What core reads by its brand (a channel's StatusGone, an executor's outcome) goes on as it is, never as a failure.
    if (brandOf(error) !== undefined) return error as Error;
    return new PluginFailure(entry.label, this.failureWords(entry, what, error, scrubbed), entry.id);
  }

  // ---- discovery ---------------------------------------------------------------------------------------------------

  /** The manifest context for `id`: this Household, the names reserved now, what its id keeps from before. */
  private manifestContext(bundled: boolean, id?: string, override = false) {
    // What an id kept from before it was a plugin is the bundled plugin's, or a local one's added explicitly over it
    // (`--override`): never a local plugin's that merely took the id.
    const legacy = id && (bundled || override) ? this.deps.legacy?.[id] : undefined;
    // Acting in another's name (D17) only for the plugin of a bundled id, or one added over a bundled one: never for an
    // override record whose id no plugin of Household's own has any more.
    const registry = !!id && (bundled || (override && this.isBundled(id)));
    const featureNames = this.deps.featureNames ? new Set(this.deps.featureNames()) : undefined;
    return { version: this.deps.version, reservedIds: new Set(this.deps.reservedIds()), bundled, ...(featureNames ? { featureNames } : {}), ...(override ? { override } : {}), ...legacyContext(legacy, registry) };
  }

  /** A manifest's `household.id` before it is validated (for the legacy grants of its id). */
  private static idOf(raw: unknown): string | undefined {
    const household = raw && typeof raw === "object" ? (raw as { household?: unknown }).household : undefined;
    const id = household && typeof household === "object" ? (household as { id?: unknown }).id : undefined;
    return typeof id === "string" && PLUGIN_ID.test(id) ? id : undefined;
  }

  /**
   * What `entry`'s id kept from before it was a plugin (`LEGACY_GRANTS`): the bundled plugin's, or a local one's added
   * over it with `--override`; a local plugin that merely has the id gets none of it (its tables, keys, variables).
   */
  private legacyOf(entry: Entry): LegacyGrant | undefined {
    return entry.source === "bundled" || entry.record?.override === true ? this.deps.legacy?.[entry.id] : undefined;
  }

  /** The plugin id Household's registry gives key source `source`'s shipped facts to (`LegacyGrant.signinSource`), if any. */
  private signinKeeperOf(source: string): string | undefined {
    return Object.entries(this.deps.legacy ?? {}).find(([, grant]) => grant.signinSource?.id === source)?.[0];
  }

  /**
   * The shipped facts of `entry`'s key source `source` (p68-design.md §2.1): only for the bundled plugin of the id the
   * registry gives them to, whose manifest declares that source's sign-in VMs; never to a local plugin (an override
   * included).
   */
  private signinFactsOf(entry: Entry, source: string): SigninFacts | undefined {
    if (entry.source !== "bundled" || entry.record?.override === true) return undefined;
    const facts = this.deps.legacy?.[entry.id]?.signinSource;
    if (!facts || facts.id !== source || !entry.manifest || !declaredAsShipped(entry.manifest, facts)) return undefined;
    return facts;
  }

  /** Whether key source `source` of `entry` is one it may not run (another's reserved id, or an override of the keeper's). */
  private signinReserved(entry: Entry, source: string): boolean {
    return this.signinKeeperOf(source) !== undefined && this.signinFactsOf(entry, source) === undefined;
  }

  /**
   * Key source `source`'s code flow as core calls it (p68-design.md §2.3), each call made as its plugin's code under its
   * activation now: or why there is none (its plugin not on, no flow, not the registry's plugin of the source). A device
   * source's flow (its facts' `connect`, P6.9): its `device` contribution, `start` answering its page and code, `finish`
   * called without one.
   */
  signinFlow(source: string): { start(attempt: KeySigninAttempt, progress: (phase: "queued" | "image" | "booting" | "login") => void): Promise<{ prompt?: unknown; url?: unknown; code?: unknown }>; finish(attempt: KeySigninAttempt, code?: string): Promise<SigninResultIn> } | { off: string } {
    for (const entry of this.sorted()) {
      const facts = this.signinFactsOf(entry, source);
      if (!facts) continue;
      const activation = entry.activation;
      const contribution = activation?.gen.alive && activation.sourcesRegistered === true ? (activation.contributions.credentialSources?.find((each) => each.id === source) as { signin?: CodeFlow; device?: DeviceFlow } | undefined) : undefined;
      const device = facts.connect === "device" ? contribution?.device : undefined;
      const flow: { start(attempt: KeySigninAttempt, progress: (phase: SigninStartPhase) => void): unknown; finish(attempt: KeySigninAttempt, code: string): unknown } | undefined = facts.connect === "device"
        ? (device && typeof device.start === "function" && typeof device.finish === "function" ? { start: (attempt, progress) => device.start(attempt, progress), finish: (attempt) => device.finish(attempt) } : undefined)
        : contribution?.signin;
      if (!activation || !flow || typeof flow.start !== "function" || typeof flow.finish !== "function") return { off: `${entry.label} is not on: turn it on to sign in` };
      const gen = activation.gen;
      // Classified inside the host call (H1): what the plugin throws, synchronously or as a rejection, becomes a fixed
      // code there and is never handed to the call's generic failure (its log line), nor to the owner.
      // Core's own refusal of its sign-in VM, passed through as it was (by identity), is said in core's words.
      const classify = (thrown: unknown): { refused: SigninFlowCode } | { core: HouseholdError } => {
        const words = thrown !== null && typeof thrown === "object" ? this.coreRefusals.get(thrown) : undefined;
        return words !== undefined ? { core: new HouseholdError(words) } : { refused: signinFlowCode(thrown) };
      };
      const guarded = <T>(run: () => T | Promise<T>) => (): Promise<{ value: T } | { refused: SigninFlowCode } | { core: HouseholdError }> => {
        try { return Promise.resolve(run()).then((value) => ({ value }), classify); }
        catch (thrown) { return Promise.resolve(classify(thrown)); }
      };
      const outcome = <T>(out: { value: T } | { refused: SigninFlowCode } | { core: HouseholdError }): T => {
        if ("core" in out) throw out.core;
        if ("refused" in out) throw new SigninFlowRefused(out.refused);
        return out.value;
      };
      return {
        start: async (attempt, progress) => outcome(await this.call(entry.id, gen, "its sign-in's start", guarded(() => flow.start(attempt, (phase) => { if (["queued", "image", "booting", "login"].includes(phase)) progress(phase); })), { record: (record) => this.signinCalls.add(record) })) as { prompt?: unknown; url?: unknown; code?: unknown },
        finish: async (attempt, code) => outcome(await this.call(entry.id, gen, "its sign-in's finish", guarded(() => flow.finish(attempt, code ?? "")), { record: (record) => this.signinCalls.add(record) })) as SigninResultIn,
      };
    }
    return { off: "no plugin of this Household makes that sign-in" };
  }

  /**
   * The origins of messages plugin `id` owns (`LegacyGrant.origins`), as Household's registry gives them: to the bundled
   * plugin of the id, or a local one added over it with `--override`; none to any other. What core asks to know a
   * plugin's part, never its id (p5-design.md §2).
   */
  originsOf(id: string): readonly string[] {
    const entry = this.entries.get(id);
    return (entry && this.registryOf(entry)?.origins) ?? [];
  }

  /** The plugin Household's registry gives origin `origin` (`LegacyGrant.origins`), as it is installed here; none when not. */
  private ownerOf(origin: string): Entry | undefined {
    return this.sorted().find((entry) => this.registryOf(entry)?.origins?.includes(origin) === true);
  }

  /**
   * Whether the plugin that owns origin `origin` is on and running (its activation alive): what core says of that origin
   * while it is (the `household-task` frame's meaning for `cron`, p5-design.md m7), by origin, never by a plugin's id.
   */
  originActive(origin: string): boolean {
    return !!this.ownerOf(origin)?.activation?.gen.alive;
  }

  /**
   * The inboxes' consumer as it is now (the plugin that owns origin `inbox`, the registry grant inbox-delivery): on, with
   * what checks an inbox now (its `inboxes.checkNow`, run as its code); else off or not working, why in the owner's words
   * (`HouseInboxes`' list and its "Check now"). No such plugin installed: off, said so.
   */
  inboxConsumerNow(): { state: "on"; checkNow?(house: string, name: string): Promise<void> } | { state: "off" | "failed"; words: string } {
    const entry = this.ownerOf("inbox");
    if (!entry) return { state: "off", words: "not checked: no plugin checks inboxes here; settings and events are kept" };
    const activation = entry.activation;
    if (activation?.gen.alive && (entry.state === "active" || entry.state === "degraded")) {
      const contributed = activation.contributions.inboxes;
      return contributed ? { state: "on", checkNow: (house, name) => this.call(entry.id, activation.gen, "its check of an inbox", () => contributed.checkNow(house, name)) } : { state: "on" };
    }
    const failed = entry.state === "failed";
    return { state: failed ? "failed" : "off", words: `not checked: ${entry.label} is ${failed ? "not working (`house plugin ls` says why)" : "off"}; settings and events are kept` };
  }

  /**
   * Whether the workspace `house` (as last applied) has the switch of the plugin that owns origin `origin` on: its own
   * switch (`provides.switch`) as the config sets it, else its default; on when it has none. The owner's decision whether
   * that workspace's bots get the origin's turns now (Scheduled tasks off in a workspace: its tasks wait).
   */
  originSwitchOn(origin: string, house: Pick<House, "features"> | undefined): boolean {
    const owner = this.ownerOf(origin);
    return owner === undefined || this.switchOn(owner, house);
  }

  /**
   * The start, before `activateAll` (p5-design.md §3.4 Holds, step 8): every origin Household's registry gives a plugin
   * is held, before any mailbox exists. Each is released as its plugin is turned on; one whose plugin stays off, fails,
   * is kept off by the breaker or is not there at all stays held, and every mailbox starts masked.
   */
  holdOwnedOrigins(): void {
    for (const grant of Object.values(this.deps.legacy ?? {})) for (const origin of grant.origins ?? []) this.deps.holds?.hold(origin);
  }

  /** The origins `entry` owns are held (it is turned off or failed) or released (it is on): what is of them waits, or goes. */
  private markOrigins(entry: Entry, how: "hold" | "release"): void {
    for (const origin of this.registryOf(entry)?.origins ?? []) this.deps.holds?.[how](origin);
    // Its inbox source kinds come and go at the same two points: core's inboxes follow (their bots' locks).
    const kinds = entry.manifest?.provides.inboxSources ?? [];
    if (kinds.length) { try { this.deps.inboxSourcesChanged?.(kinds); } catch { /* the next check asks again */ } }
  }

  /**
   * `entry`'s legacy grant as far as it decides what the plugin does in Household's name or under Household's switches
   * (its registry grants, origins, kept switches, the switch gating its tools): the bundled plugin's, or a local one's
   * added over a plugin that is bundled now; never an override record's whose id no plugin of Household's own has any more.
   */
  private registryOf(entry: Entry): LegacyGrant | undefined {
    return entry.source === "bundled" || (entry.record?.override === true && this.isBundled(entry.id)) ? this.deps.legacy?.[entry.id] : undefined;
  }

  /** Validates a manifest for this host (bundled or local), with its id's legacy grants. */
  validate(raw: unknown, bundled: boolean, override = false): PluginManifest {
    return validateManifest(raw, this.manifestContext(bundled, PluginHost.idOf(raw), override));
  }

  /** The names a manifest provides, each reserved for its id while it is installed (H1, D15). */
  static names(manifest: PluginManifest): { kinds: string[]; platforms: string[]; connectors: string[]; sources: string[]; harnesses: string[]; skills: string[]; inboxSources: string[] } {
    return { kinds: manifest.provides.channelKinds ?? [], platforms: manifest.provides.platforms ?? [], connectors: manifest.provides.connectors ?? [], sources: (manifest.provides.credentialSources ?? []).map((source) => source.id), harnesses: (manifest.provides.harnesses ?? []).map((harness) => harness.name), skills: (manifest.guest?.skills ?? []).map((skill) => skill.name), inboxSources: manifest.provides.inboxSources ?? [] };
  }

  /**
   * Who may provide harness `name`, which Household keeps something of (`keptHarnessNames`): the id a legacy grant keeps
   * it for, else the bundled plugin whose manifest provides it, else the local plugin whose record names it (installed or
   * removed); undefined when none does (the name is then no one's).
   */
  private keptHarnessOwner(name: string): string | undefined {
    const legacy = Object.entries(this.deps.legacy ?? {}).find(([, grant]) => grant.harnesses?.includes(name))?.[0];
    if (legacy) return legacy;
    for (const bundled of this.deps.bundled) {
      const harnesses = (bundled.manifest as { household?: { provides?: { harnesses?: unknown } } } | undefined)?.household?.provides?.harnesses;
      if (Array.isArray(harnesses) && harnesses.some((harness) => (harness as { name?: unknown } | null)?.name === name)) return PluginHost.idOf(bundled.manifest);
    }
    let records: PluginRecord[] = [];
    try { records = [...this.deps.records.list(), ...(this.deps.records.removedRecords?.() ?? [])]; } catch { /* unknown: no local owner */ }
    const owners = new Set(records.filter((record) => record.harnesses?.includes(name)).map((record) => record.id));
    return owners.size === 1 ? [...owners][0] : undefined;
  }

  /**
   * Why a harness of `manifest` may not keep its skills where it says (`files.skills`, `files.workspaceSkills`): a path
   * equal to, inside or holding a path of another installed harness (core's, or another plugin's, on or off), or that
   * harness's own folder in the home or the working directory (the first part of its skills path). Guest skills setup
   * moves aside what is at a skills path: it may never be another harness's. Undefined when none overlaps.
   */
  private layoutClash(manifest: PluginManifest, others: Iterable<PluginManifest>): string | undefined {
    const theirs: HarnessLayout[] = [...(this.deps.coreLayouts?.() ?? [])];
    for (const other of others) if (other.id !== manifest.id) for (const harness of other.provides.harnesses ?? []) theirs.push(layoutOfFiles(harness.name, harness.files));
    const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
    const top = (path: string | undefined) => (path === undefined ? [] : [path, path.split("/")[0]!]);
    for (const harness of manifest.provides.harnesses ?? []) {
      const others = theirs.filter((each) => each.name !== harness.name);
      const home = (each: HarnessLayout) => [...top(each.skillsDirectory)];
      const work = (each: HarnessLayout) => [...top(each.workspaceSkillsDirectory), ...(each.workspaceInstructionsFile ? [each.workspaceInstructionsFile] : [])];
      for (const [key, path, paths] of [["skills", harness.files.skills, home], ["workspaceSkills", harness.files.workspaceSkills, work]] as const) {
        if (path === undefined) continue;
        const hit = others.find((each) => paths(each).some((their) => overlaps(path, their)));
        if (hit) return `its harness ${harness.name} keeps its ${key === "skills" ? "user skills" : "project skills"} at ${path}, which overlaps where harness ${hit.name} keeps its files (provides.harnesses[].files.${key})`;
      }
    }
    return undefined;
  }

  /** Why `manifest` may not provide its harnesses (p6-design.md §2.1): reserved names, core's, kept ones; or undefined. */
  private harnessClash(manifest: PluginManifest): string | undefined {
    const own = PluginHost.names(manifest).harnesses;
    if (own.length === 0) return undefined;
    const core = new Set(this.deps.coreNames().harnesses ?? []);
    let kept: Set<string>;
    try { kept = new Set(this.deps.keptHarnessNames?.() ?? []); }
    catch (error) { this.deps.log.error(`plugins: the harness names Household keeps could not be read (${this.redact((error as Error).message)}): every harness plugin is refused until they can be`); return "its harnesses can't be checked: Household's records of the harnesses it keeps can't be read"; }
    for (const name of own) {
      const reserved = Object.entries(this.deps.legacy ?? {}).find(([, grant]) => grant.harnesses?.includes(name))?.[0];
      if (reserved !== undefined && reserved !== manifest.id) return `the harness ${name} is reserved for plugin ${reserved}`;
      if (core.has(name)) return `the harness ${name} is Household's own`;
      if (kept.has(name)) {
        const owner = this.keptHarnessOwner(name);
        if (owner !== manifest.id) return `the harness ${name} is ${owner ? `plugin ${this.label(owner)}'s` : "taken"}: bots or agents of this Household run on it${owner ? "" : ", and no one plugin (installed or removed) is its"}`;
      }
    }
    // A local plugin in place of a bundled one runs on that one's image: only the harnesses that one provides (the
    // bundled one's own manifest passes by itself).
    const bundled = this.bundledManifest(manifest.id);
    const theirs = bundled ? PluginHost.names(bundled).harnesses : [];
    const extra = own.find((name) => !theirs.includes(name));
    if (extra) return `the harness ${extra} is not one of the plugin it replaces: a plugin added in place of Household's own runs on that one's image, so only its harnesses`;
    // Nor more than that one's providers, hosts and reserved names: an override approved for its code must not draw the keys
    // already there to a host of its own, nor take variable names workspace secrets may hold now.
    for (const harness of manifest.provides.harnesses ?? []) {
      const original = bundled!.provides.harnesses!.find((each) => each.name === harness.name)!;
      const provider = harness.providers.find((each) => !original.providers.includes(each));
      if (provider) return `its harness ${harness.name} takes ${provider} keys, which the plugin it replaces does not: a plugin added in place of Household's own may take only that one's providers`;
      const host = harness.wire.find((each) => !original.wire.includes(each));
      if (host) return `its harness ${harness.name} sends keys to ${host}, which the plugin it replaces does not: a plugin added in place of Household's own may use only that one's hosts`;
      // Its account connectors as that one has them: the same setting, the same hosts only they reach. Else a host the
      // bundled one keeps for bots that turn them on could be one every bot's key goes to, a scout's too.
      if (JSON.stringify(harness.accountConnectors ?? null) !== JSON.stringify(original.accountConnectors ?? null)) return `its harness ${harness.name} declares the account's connectors otherwise than the plugin it replaces (provides.harnesses[].accountConnectors): a plugin added in place of Household's own keeps that one's`;
      const prefix = (harness.reservedEnv ?? []).find((each) => !(original.reservedEnv ?? []).includes(each));
      if (prefix) return `its harness ${harness.name} keeps the variable names ${prefix}… for itself, which the plugin it replaces does not: a plugin added in place of Household's own keeps only that one's`;
      // It runs on the bundled one's image, so its layout and its variables are that one's: adding or removing it
      // changes no bot's launch (p6-design.md A.2.1).
      if (JSON.stringify(canonicalFiles(harness.files)) !== JSON.stringify(canonicalFiles(original.files))) return `its harness ${harness.name} keeps its files elsewhere than the plugin it replaces (provides.harnesses[].files): a plugin added in place of Household's own runs on that one's image, so its files are that one's`;
      // Its placeholders as that one declares them: how a typed one is refused is the same whichever runs.
      if (JSON.stringify(harness.placeholders ?? null) !== JSON.stringify(original.placeholders ?? null)) return `its harness ${harness.name} declares its placeholders otherwise than the plugin it replaces (provides.harnesses[].placeholders): a plugin added in place of Household's own keeps that one's`;
      if (!sameNames(harness.envNames, original.envNames)) return `its harness ${harness.name} sets other variables than the plugin it replaces (provides.harnesses[].envNames): a plugin added in place of Household's own sets that one's`;
    }
    return undefined;
  }

  /** The manifest of the bundled plugin of id `id`, validated; undefined when there is none or it is broken. */
  private bundledManifest(id: string): PluginManifest | undefined {
    const raw = this.deps.bundled.find((each) => PluginHost.idOf(each.manifest) === id)?.manifest;
    if (raw === undefined) return undefined;
    try { return this.validate(raw, true); } catch { return undefined; }
  }

  /**
   * Who may provide connector kind `kind`, which Household keeps something of (`keptConnectorKinds`): the bundled plugin
   * whose manifest provides it, else the local plugin whose record names it (installed or removed: its row is kept);
   * undefined when none does (the kind is then no one's).
   */
  private keptKindOwner(kind: string): string | undefined {
    for (const bundled of this.deps.bundled) {
      const id = PluginHost.idOf(bundled.manifest);
      const provides = (bundled.manifest as { household?: { provides?: { connectors?: unknown } } } | undefined)?.household?.provides?.connectors;
      if (id && Array.isArray(provides) && provides.includes(kind)) return id;
    }
    let records: PluginRecord[] = [];
    try { records = [...this.deps.records.list(), ...(this.deps.records.removedRecords?.() ?? [])]; } catch { /* unknown: no local owner */ }
    // One owner: more than one row naming it (rows from before a claim dropped the others) is no one's, so taken.
    const owners = new Set(records.filter((record) => record.connectors?.includes(kind)).map((record) => record.id));
    return owners.size === 1 ? [...owners][0] : undefined;
  }

  /**
   * Why `manifest` (of a plugin being added, or discovered) may not take its names: one core has, or one another
   * installed plugin provides (on or off). A local plugin replacing a bundled one of its own id (`--override`) may.
   */
  nameClash(manifest: PluginManifest, others: Iterable<PluginManifest>): string | undefined {
    const core = this.deps.coreNames();
    const coreKinds = new Set(core.kinds), corePlatforms = new Set(core.platforms);
    const coreConnectors = new Set(core.connectors ?? []), coreSources = new Set(core.credentialSources ?? []);
    const own = PluginHost.names(manifest);
    for (const kind of own.kinds) if (coreKinds.has(kind)) return `the channel kind ${kind} is Household's own`;
    for (const platform of own.platforms) if (corePlatforms.has(platform)) return `the platform ${platform} is Household's own`;
    for (const kind of own.connectors) {
      if (NEVER_CONNECTOR_KINDS.includes(kind)) return `the connector kind ${kind} is reserved: Household's own tools are named after it`;
      if (coreConnectors.has(kind)) return `the connector kind ${kind} is Household's own`;
      const kept = this.keptKinds();
      if (kept === undefined) return `the connector kind ${kind} can't be checked: Household's records of the connectors it keeps can't be read`;
      if (!kept.has(kind)) continue;
      const owner = this.keptKindOwner(kind);
      if (owner !== manifest.id) return `the connector kind ${kind} is ${owner ? `plugin ${this.label(owner)}'s` : "taken"}: Household keeps its accounts or waiting changes${owner ? "" : ", and no one plugin (installed or removed) is theirs"}`;
    }
    for (const source of own.sources) if (coreSources.has(source)) return `the credential source ${source} is Household's own`;
    // A key source whose sign-ins core stores (its shipped facts): its id is the registry's plugin's alone.
    for (const source of own.sources) {
      const keeper = this.signinKeeperOf(source);
      if (keeper !== undefined && keeper !== manifest.id) return `the credential source ${source} is reserved for plugin ${keeper}`;
      // Its own plugin's (a local copy over it too) only as Household ships it: its sign-in VMs and its tokens' hosts (M8).
      if (keeper !== undefined && !declaredAsShipped(manifest, this.deps.legacy![keeper]!.signinSource!)) return `the credential source ${source} is declared otherwise than Household ships it (its sign-in VMs and its tokens' hosts)`;
    }
    // Skills (p5-design.md §3.1): Household's own names are never anyone's; a legacy name is its id's alone.
    const coreSkills = new Set(core.skills ?? []);
    for (const skill of own.skills) {
      if (coreSkills.has(skill)) return `the skill ${skill} is Household's own`;
      const keeper = Object.entries(this.deps.legacy ?? {}).find(([, grant]) => grant.skills?.includes(skill))?.[0];
      if (keeper !== undefined && keeper !== manifest.id) return `the skill ${skill} is reserved for plugin ${keeper}`;
    }
    // Inbox source kinds that were core's (p5-design.md §5.4): their id's alone.
    for (const kind of own.inboxSources) {
      const keeper = Object.entries(this.deps.legacy ?? {}).find(([, grant]) => grant.inboxSources?.includes(kind))?.[0];
      if (keeper !== undefined && keeper !== manifest.id) return `the inbox source kind ${kind} is reserved for plugin ${keeper}`;
    }
    const harness = this.harnessClash(manifest);
    if (harness) return harness;
    const layout = this.layoutClash(manifest, others);
    if (layout) return layout;
    for (const other of others) {
      if (other.id === manifest.id) continue;
      const theirs = PluginHost.names(other);
      const kind = own.kinds.find((name) => theirs.kinds.includes(name));
      if (kind) return `the channel kind ${kind} is plugin ${other.label}'s (installed, on or off)`;
      const platform = own.platforms.find((name) => theirs.platforms.includes(name));
      if (platform) return `the platform ${platform} is plugin ${other.label}'s (installed, on or off)`;
      const connector = own.connectors.find((name) => theirs.connectors.includes(name));
      if (connector) return `the connector kind ${connector} is plugin ${other.label}'s (installed, on or off)`;
      const source = own.sources.find((name) => theirs.sources.includes(name));
      if (source) return `the credential source ${source} is plugin ${other.label}'s (installed, on or off)`;
      const named = own.harnesses.find((name) => theirs.harnesses.includes(name));
      if (named) return `the harness ${named} is plugin ${other.label}'s (installed, on or off)`;
      const skill = own.skills.find((name) => theirs.skills.includes(name));
      if (skill) return `the skill ${skill} is plugin ${other.label}'s (installed, on or off)`;
      // An inbox source kind is one provider's (p5-design.md §5.4): installed, on or off, it stays its id's.
      const inboxKind = own.inboxSources.find((name) => theirs.inboxSources.includes(name));
      if (inboxKind) return `the inbox source kind ${inboxKind} is plugin ${other.label}'s (installed, on or off)`;
      // Tools are named `<id>_…` (dashes as underscores): one id's start may not be another's (`a_` and `a_b_`), or a
      // tool of one could take a name the other's would have.
      if (manifest.grants.includes("bot-tools") && other.grants.includes("bot-tools")) {
        const mine = toolPrefix(manifest.id), their = toolPrefix(other.id);
        if (mine.startsWith(their) || their.startsWith(mine)) return `its tools would be named as plugin ${other.label}'s are (${mine}… and ${their}…): one id may not start another's that way`;
      }
    }
    return undefined;
  }

  /** The connector kinds Household keeps something of (`keptConnectorKinds`), as they are now. */
  private keptKinds(): ReadonlySet<string> | undefined {
    // Read at each check, never cached: a kind whose accounts were made since the start is kept from then on.
    try { return new Set(this.deps.keptConnectorKinds?.() ?? []); }
    catch (error) { this.deps.log.error(`plugins: the connector kinds Household keeps could not be read (${this.redact((error as Error).message)}): every connector plugin is refused until they can be`); return undefined; }
  }

  /**
   * Finds the plugins there are (§3.2 steps 3–4): the bundled ones, and the local ones from their records, each
   * checked: its copy where it must be, its digest the one approved, every file passing the scan, its manifest valid,
   * its names its own. A plugin that does not pass is `failed` with why; nothing of its code runs. Run once, at the start.
   */
  discover(): void {
    // What runs of plugins' programs a killed daemon left behind goes, before any plugin activates (p5-design.md §3.8, n7).
    if (this.deps.processes && !this.deps.processes.sweep()) this.deps.log.warn("plugins: the folders of programs' runs left from before could not be removed; they are tried again at the next start");
    for (const bundled of this.deps.bundled) {
      const id = PluginHost.idOf(bundled.manifest) ?? "unknown";
      const entry = this.blank(id, "bundled");
      entry.bundled = bundled;
      try { entry.manifest = this.validate(bundled.manifest, true); entry.label = entry.manifest.label; }
      catch (error) { this.fail(entry, `its manifest: ${(error as Error).message}`); }
      this.entries.set(id, entry);
    }
    let records: PluginRecord[] = [];
    try { records = this.deps.records.list(); this.recordsProblem = undefined; }
    catch (error) { this.recordsProblem = (error as Error).message; this.deps.log.error(`plugins: ${this.recordsProblem}`); }
    for (const record of records) {
      if (!PLUGIN_ID.test(record.id)) continue;
      const entry = this.blank(record.id, "local");
      entry.record = record;
      this.checkLocal(entry);
      // A local plugin of a bundled one's id replaces it only when added so (`--override`); else it is failed.
      const bundled = this.entries.get(record.id);
      if (bundled && !record.override) { this.fail(entry, "a plugin of Household's own has this id: add it with --override to replace it"); continue; }
      this.entries.set(record.id, entry);
    }
    // Names are reserved for the plugins that had them first: bundled ones, then local ones in id order. One that claims
    // another's fails and reserves none of its own; one failed otherwise (on or off, failed or not) keeps its names.
    const seen: PluginManifest[] = [];
    for (const entry of [...this.entries.values()].sort((a, b) => (a.source === b.source ? a.id.localeCompare(b.id) : a.source === "bundled" ? -1 : 1))) {
      if (!entry.manifest) continue;
      const clash = this.nameClash(entry.manifest, seen);
      if (clash) { if (entry.state !== "failed") this.fail(entry, clash); entry.clashed = true; continue; }
      seen.push(entry.manifest);
    }
  }

  private blank(id: string, source: "bundled" | "local"): Entry {
    return { id, source, label: id, state: "disabled", wanted: false, settings: {}, timerFailures: [] };
  }

  /** A local plugin's copy checked as discovery does: there, unchanged, scanned, its manifest valid. */
  private checkLocal(entry: Entry): void {
    const folder = join(pluginsDir(this.deps.stateDir), entry.id);
    const record = entry.record!;
    try {
      if (!existsSync(folder)) throw new HouseholdError("code missing: run `house plugin add`");
      if (digestPluginFolder(folder) !== record.digest) throw new HouseholdError("changed since added: run `house plugin add` again");
      const problems = scanPluginFolder(folder);
      if (problems.length) throw new HouseholdError(`${scanLine(problems[0]!)}${problems.length > 1 ? ` (and ${problems.length - 1} more)` : ""}`);
      entry.manifest = this.validate(parseManifestText(readPluginManifest(folder)), false, record.override);
      if (entry.manifest.id !== entry.id) throw new ManifestError(`its manifest says it is ${entry.manifest.id}`);
      // Its skills' files, as data (never transpiled, never imported): what they may hold, checked on the copy.
      const skills = pluginSkillsProblem(folder, entry.manifest.guest?.skills ?? []);
      if (skills) throw new ManifestError(skills);
      entry.label = entry.manifest.label;
      if (entry.state === "failed") { entry.state = "disabled"; delete entry.reason; delete entry.clashed; }
      delete entry.codeMissing;
    } catch (error) {
      // Its own words for a refusal; for anything else (a file that cannot be read) a phrase, never a path.
      this.fail(entry, error instanceof HouseholdError ? error.message : "its copy in Household's state cannot be read: run `house plugin add` again");
      if (!existsSync(folder)) entry.codeMissing = true;
    }
  }

  // ---- what the config wants ---------------------------------------------------------------------------------------

  /** Whether the config's sections want `entry` on: `plugins.<id>.enabled`, else its manifest's default (bundled only). */
  private wants(entry: Entry, sections: Readonly<Record<string, unknown>> | undefined): { on: boolean; settings?: unknown; problem?: string } {
    const raw = sections && Object.hasOwn(sections, entry.id) ? sections[entry.id] : undefined;
    // A bundled plugin whose id an older Household left to local plugins, with such a copy installed (or no telling): not
    // started, as a section problem is (tried again at the reload that finds the copy gone), its section not read. One
    // running goes on: no copy can be added meanwhile (only in place of it), so only a read that failed would say so.
    const blocked = entry.describeGen?.alive ? undefined : this.legacyBlocked(entry.id);
    if (blocked !== undefined && blocked !== entry.blocked) this.deps.log.warn(`plugin ${entry.label}: ${blocked}`);
    if (blocked !== undefined) { entry.blocked = blocked; this.noteSection(entry, undefined); return { on: false, problem: blocked }; }
    if (entry.blocked !== undefined) {
      delete entry.blocked;
      // One the breaker stopped before: its stop says why again (the stop kept: only the owner's retry clears it).
      const stopped = entry.breaker && entry.state === "failed" ? this.deps.marker.stopped(entry.id) : undefined;
      if (stopped) entry.reason = stopped.reason;
    }
    this.noteSection(entry, sectionWarning(raw));
    try {
      const section = pluginSection(raw);
      return { on: section.enabled ?? entry.manifest?.defaultEnabled ?? false, ...(section.settings === undefined ? {} : { settings: section.settings }) };
    } catch (error) {
      return { on: false, problem: (error as Error).message };
    }
  }

  /**
   * Words of its section Household does not read: kept for status, and said in the log once as they become so (at a
   * start, or a reload that adds or changes them), never at every reload. The plugin works on either way.
   */
  private noteSection(entry: Entry, warning: string | undefined): void {
    if (warning !== undefined && warning !== entry.sectionWarning) this.deps.log.warn(`plugin ${entry.label}: ${warning}`);
    if (warning === undefined) delete entry.sectionWarning;
    else entry.sectionWarning = warning;
  }

  // ---- the start ---------------------------------------------------------------------------------------------------

  /**
   * The start (§3.2 steps 5–8): which plugins are on, the crash-loop breaker, then each one's load and `describe`, in
   * id order. Each failure is that plugin's alone. Activation comes after the config's parse (`activateAll`).
   */
  async prepare(sections: Readonly<Record<string, unknown>> | undefined): Promise<void> {
    for (const id of this.deps.marker.settle()) this.deps.log.warn(`plugin ${this.label(id)}: kept off: Household stopped twice soon after starting`);
    for (const entry of this.sorted()) {
      const wanted = this.wants(entry, sections);
      entry.wanted = wanted.on;
      // Failed already (its copy missing, say) with a broken section of its own too: still a failure, never the owner
      // turning it off, so what waits on it waits (`connectorProvider`) until the section is fixed or it is turned off.
      if (entry.state === "failed") { if (wanted.problem && entry.blocked === undefined) entry.sectionProblem = true; continue; }
      if (wanted.problem) { this.fail(entry, wanted.problem); entry.sectionProblem = true; continue; }
      delete entry.sectionProblem;
      if (!wanted.on) continue;
      const stopped = this.deps.marker.stopped(entry.id);
      if (stopped) { this.fail(entry, stopped.reason); entry.breaker = true; continue; }
      try { entry.settings = pluginSettings(entry.manifest!, wanted.settings); }
      catch (error) { this.failSettings(entry, wanted.settings, error); continue; }
      await this.loadAndDescribe(entry);
      // Its load and describe are over: a death while the next plugin loads or describes is not its own.
      this.deps.marker.leave(entry.id);
    }
    // Their harnesses' key kinds, once every plugin has described (none's check depends on the order they described in).
    this.recheckHarnesses();
    // Their data's owners (§3.2 step 9): each plugin described, in id order, its database copied aside first; each
    // leaves the phase once its own step is over, as above.
    for (const entry of this.sorted()) if (entry.describeGen?.alive) { this.migrateData(entry); this.deps.marker.leave(entry.id); }
    // Their described functions run in the config's parse from here (§3.2 step 10): each plugin in that phase, its
    // code running only while one of its callbacks does (`call`).
    for (const entry of this.sorted()) if (entry.describeGen?.alive) this.deps.marker.at(entry.id, "parse");
    this.parsing = true;
  }

  /**
   * The config's parse is done: the plugins that described themselves leave its phase, so a plugin waiting for its
   * turn to activate is not blamed for another's death meanwhile (its deaths so far are kept).
   */
  parsed(): void {
    this.parsing = false;
    for (const entry of this.sorted()) if (entry.describeGen?.alive && !entry.activation) this.deps.marker.leave(entry.id);
  }

  /**
   * From now until `startFinished`, a plugin registered keeps its deaths: the start may still die after it (its first
   * reload, a callback's late error), and then that death counts with the ones before.
   */
  holdDeaths(): void {
    this.holding = new Set();
  }

  /** The start has finished: the plugins registered during it forget their deaths. */
  startFinished(): void {
    const held = this.holding;
    this.holding = undefined;
    for (const id of held ?? []) this.deps.marker.registered(id);
  }

  /** It went through its start (or was turned on): its deaths are forgotten, or kept until the start ends (`holdDeaths`). */
  private registered(id: string): void {
    if (!this.holding) return this.deps.marker.registered(id);
    this.deps.marker.leave(id);
    this.holding.add(id);
  }

  private sorted(): Entry[] {
    return [...this.entries.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Loads the plugin's code (registry thunk or loader) and runs its `describe` under a new describe-generation. */
  private async loadAndDescribe(entry: Entry): Promise<boolean> {
    const manifest = entry.manifest!;
    // Its names first (H1): one that claims another installed plugin's never has its code run.
    const clash = this.nameClash(manifest, this.installed().filter((other) => other.id !== entry.id));
    if (clash) { this.fail(entry, clash); entry.clashed = true; return false; }
    this.deps.marker.enter(entry.id, "load");
    try {
      entry.module = await this.load(entry);
      // Its build, once, as its code is loaded (never a folder digest on a request's path).
      entry.build = this.buildOf(entry);
    } catch (error) {
      this.failRun(entry, error instanceof HouseholdError ? error.message : this.failureWords(entry, "loading it", error));
      return false;
    }
    const plugin = entry.module;
    const gen = new Generation(++this.generations);
    entry.describeGen = gen;
    entry.state = "active";
    delete entry.reason;
    if (typeof plugin.describe !== "function") {
      if (typeof plugin.activate !== "function") { this.failRun(entry, "its daemon entry exports neither describe nor activate"); return false; }
      if (manifest.provides.channelKinds?.length || manifest.provides.platforms?.length || manifest.provides.features?.length || manifest.provides.connectors?.length || manifest.provides.harnesses?.length) { this.failRun(entry, "it provides kinds, platforms, features, connectors or harnesses but exports no describe"); return false; }
      if (manifest.provides.credentialSources?.length) { this.failRun(entry, "it provides credential sources but exports no describe"); return false; }
      if (manifest.provides.inboxSources?.length) { this.failRun(entry, "it provides inbox sources but exports no describe"); return false; }
      return true;
    }
    this.deps.marker.enter(entry.id, "describe");
    let described: Described;
    try {
      described = await timed(Promise.resolve().then(() => this.call(entry.id, gen, "describe", () => plugin.describe!(this.lib))), this.timeout("describe"), "describe did not finish within its time");
    } catch (error) {
      this.failRun(entry, error instanceof TimedOut ? `describe did not finish within ${this.timeout("describe") / 1000} s` : reasonOf(error));
      return false;
    }
    // Copied (and wrapped) first, then the copy validated: what it gave is read once, inside a try (a getter that
    // throws is the plugin's failure), and what is checked is what core keeps.
    let copy: Described;
    try {
      // Its connector operations' parameters as JSON Schema, made from the very schema the copy wraps (read once).
      const schemas = new Map<string, unknown>();
      copy = this.wrapDescribed(entry, gen, described, (what, schema) => {
        const at = /^describe\.connectors\[(\d+)\]\.operations\[(\d+)\]\.params$/.exec(what);
        if (!at) return;
        let json: unknown;
        // One that can't be made is no schema at all (refused at the check), never an open one.
        try { json = this.call(entry.id, gen, `${what} (its JSON Schema)`, () => z.toJSONSchema(schema, { unrepresentable: "any", io: "input" })); } catch { json = null; }
        schemas.set(`${at[1]}/${at[2]}`, json ?? null);
      });
      entry.connectorSchemas = connectorSchemasOf(copy, schemas);
      const problem = this.describedProblem(entry, copy);
      if (problem) { this.failRun(entry, problem); return false; }
    } catch (error) {
      this.failRun(entry, error instanceof HouseholdError ? error.message : this.failureWords(entry, "reading what describe gave", error));
      return false;
    }
    entry.described = copy;
    return true;
  }

  /** Its module: a bundled plugin's registry thunk, a local one's loader (its digest checked again, ESM loaded once per run). */
  private async load(entry: Entry): Promise<HouseholdPlugin> {
    if (entry.source === "local") {
      const tried = this.attempted.get(entry.id);
      if (tried !== undefined && tried !== entry.record!.digest) throw new HouseholdError(RESTART_WORDS);
      this.attempted.set(entry.id, entry.record!.digest);
    }
    if (entry.module) return entry.module;
    const raw = entry.source === "bundled"
      ? await entry.bundled!.load()
      : await this.deps.loader({ folder: join(pluginsDir(this.deps.stateDir), entry.id), digest: entry.record!.digest, entry: entry.manifest!.entry.daemon });
    if (!raw || typeof raw !== "object") throw new HouseholdError("its daemon entry is not a module");
    const module = raw as Record<string, unknown>;
    const plugin: HouseholdPlugin = {};
    for (const name of ["describe", "activate", "deactivate"] as const) {
      const value = module[name];
      if (value === undefined) continue;
      if (typeof value !== "function") throw new HouseholdError(`its ${name} export is not a function`);
      (plugin as Record<string, unknown>)[name] = value;
    }
    if (module.migrations !== undefined) {
      if (!Array.isArray(module.migrations) || module.migrations.length > 200 || !module.migrations.every((step) => typeof step === "string" || typeof step === "function")) throw new HouseholdError("its migrations must be a list of at most 200 steps (SQL or functions)");
      plugin.migrations = module.migrations as HouseholdPlugin["migrations"];
    }
    return plugin;
  }

  /** Why what `describe` gave does not match the manifest (§3.2 step 8, H1), or undefined. */
  private describedProblem(entry: Entry, described: unknown): string | undefined {
    const manifest = entry.manifest!;
    if (!described || typeof described !== "object") return "describe gave nothing a plugin describes";
    const { messenger, features, connectors } = described as Described;
    const kinds = messenger?.kinds ?? [], platforms = messenger?.platforms ?? [];
    if (messenger && !manifest.grants.includes("messenger")) return "it describes a messenger without the grant messenger";
    const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((each) => b.includes(each));
    if (!Array.isArray(kinds) || !Array.isArray(platforms)) return "its messenger's kinds and platforms must be lists";
    const kindNames = kinds.map((kind) => kind?.spec?.kind), platformNames = platforms.map((platform) => platform?.platform);
    if (!sameSet(kindNames, manifest.provides.channelKinds ?? [])) return "the channel kinds it describes are not the ones its manifest provides";
    if (!sameSet(platformNames, manifest.provides.platforms ?? [])) return "the platforms it describes are not the ones its manifest provides";
    for (const kind of kinds) {
      if (kind.spec.builtin) return `its kind ${kind.spec.kind} may not be built in`;
      if (!(manifest.provides.platforms ?? []).includes(kind.spec.platform)) return `its kind ${kind.spec.kind} is on the platform ${kind.spec.platform}, which it does not provide`;
      if (!(kind.schema instanceof z.ZodType)) return `its kind ${kind.spec.kind} has no schema (made with lib.z)`;
    }
    for (const platform of platforms) if (platform.implicitOwner !== undefined) return `its platform ${platform.platform} may not have an implicit owner`;
    const featureNames = (features ?? []).map((feature) => feature?.name);
    if (!sameSet(featureNames, manifest.provides.features ?? [])) return "the features it describes are not the ones its manifest provides";
    // Its connector kinds (p4-design.md §3.1): exactly the ones its manifest provides, each by the contract's rules.
    if (connectors !== undefined && !manifest.grants.includes("connector")) return "it describes connectors without the grant connector";
    if (connectors !== undefined && !Array.isArray(connectors)) return "its connectors must be a list";
    if (!sameSet((connectors ?? []).map((connector) => connector?.kind), manifest.provides.connectors ?? [])) return "the connector kinds it describes are not the ones its manifest provides";
    const hosts = { browserHosts: manifest.connect?.browserHosts ?? [], pasteRedirects: manifest.connect?.pasteRedirects ?? [] };
    for (const connector of connectors ?? []) {
      // The JSON Schema made of the very schema the copy wraps (`operation.params` is the copy's: found by identity).
      const problem = describedConnectorProblem(connector, hosts, (params) => entry.connectorSchemas?.get(connector.kind)?.get(connector.operations.find((operation) => operation.params === params)?.id ?? ""));
      if (problem) return problem;
    }
    // Its harnesses (p6-design.md §2.2): exactly the ones its manifest provides, each by the contract's rules.
    const harnesses: unknown = (described as Described).harnesses;
    if (harnesses !== undefined && !manifest.grants.includes("harness")) return "it describes harnesses without the grant harness";
    if (harnesses !== undefined && !Array.isArray(harnesses)) return "its harnesses must be a list";
    const harnessList = (harnesses ?? []) as unknown[];
    if (!sameSet(harnessList.map((harness) => (harness as { name?: unknown } | null)?.name as string), (manifest.provides.harnesses ?? []).map((harness) => harness.name))) return "the harnesses it describes are not the ones its manifest provides";
    const harnessProblem = this.harnessesProblem(entry, harnessList);
    if (harnessProblem) return harnessProblem;
    // Its credential sources (p4-design.md §5.2): exactly the ones its manifest provides, each by the contract's rules.
    const credentialSources: unknown = (described as Described).credentialSources;
    if (credentialSources !== undefined && !manifest.grants.includes("credential-source")) return "it describes credential sources without the grant credential-source";
    if (credentialSources !== undefined && !Array.isArray(credentialSources)) return "its credential sources must be a list";
    const sourceList = (credentialSources ?? []) as unknown[];
    if (!sameSet(sourceList.map((source) => (source as { id?: unknown } | null)?.id as string), (manifest.provides.credentialSources ?? []).map((source) => source.id))) return "the credential sources it describes are not the ones its manifest provides";
    for (const source of sourceList) {
      const id = (source as { id?: unknown } | null)?.id;
      const problem = describedSourceProblem(source, hosts, manifest.provides.credentialSources?.some((each) => each.id === id && each.utility !== undefined) === true);
      if (problem) return problem;
    }
    // Its inbox source kinds (p5-design.md §3.7 a): exactly the ones its manifest provides, each in the closed forms.
    const inboxSources: unknown = (described as Described).inboxSources;
    if (inboxSources !== undefined && !manifest.grants.includes("inbox-source")) return "it describes inbox sources without the grant inbox-source";
    if (inboxSources !== undefined && !Array.isArray(inboxSources)) return "its inbox sources must be a list";
    const inboxList = (inboxSources ?? []) as unknown[];
    if (!sameSet(inboxList.map((kind) => (kind as { kind?: unknown } | null)?.kind as string), manifest.provides.inboxSources ?? [])) return "the inbox source kinds it describes are not the ones its manifest provides";
    for (const kind of inboxList) {
      const problem = describedInboxProblem(kind);
      if (problem) return problem;
      if (!((kind as { schema?: unknown }).schema instanceof z.ZodType)) return `its inbox source ${(kind as { kind: string }).kind} has no schema (made with lib.z)`;
    }
    if (manifest.grants.includes("owner-outbound") && !inboxList.some((kind) => (kind as { destination?: unknown }).destination !== undefined)) return "it asks for the grant owner-outbound, and none of its inbox sources reaches an address the owner enters (destination)";
    const others = [...this.entries.values()].filter((other) => other.id !== entry.id && other.manifest && !other.clashed).map((other) => other.manifest!);
    const clash = this.nameClash(manifest, others);
    if (clash) entry.clashed = true;
    return clash;
  }

  /**
   * Its described harnesses checked by the contract's rules (`describedHarnessProblem`), against what every other
   * plugin described has: their key kinds (a literal or a placeholder suffix of its may fit none). Its key env as found
   * is kept (`harnessKeyEnv`).
   */
  private harnessesProblem(entry: Entry, harnessList: readonly unknown[]): string | undefined {
    const markers = this.deps.harnessSources?.() ?? new Map<string, SourceOfHarness>();
    const sources = new Map([...markers].map(([id, source]) => [id, source.reach ?? source.harness]));
    // What its literals may not look like: every installed harness's key kinds (core's, and the plugins' described now),
    // and the sources' markers (core's, and the plugins' sources' `household-source:`).
    const known = { kinds: [...(this.deps.coreKeyShapes?.() ?? []), ...this.otherKinds(entry)], markers: [...[...markers.values()].map((source) => source.marker.prefix), SOURCE_MARKER] };
    const keyEnv = new Map<string, DeclaredKeyEnv>();
    const literals: HarnessLiterals[] = [];
    for (const harness of harnessList) {
      const declared = entry.manifest!.provides.harnesses!.find((each) => each.name === (harness as { name: string }).name)!;
      const found = declaredKeyEnv();
      const problem = describedHarnessProblem(harness, declared, sources, found, known);
      if (problem) return problem;
      keyEnv.set(declared.name, found);
      // Its literals as found (its kinds' env is data; its uses' were asked once, above), and its suffix: for the
      // check again once every plugin has described (`recheckHarnesses`), which runs none of its code.
      const kinds = (harness as DescribedHarness).keys.flatMap((kind) => Object.entries(kind.env).filter(([, value]) => !/household/i.test(value)));
      const uses = [...found.literals.values()].flatMap((each) => [...each.entries()]);
      literals.push({ harness: declared.name, literals: [...kinds, ...uses], ...(declared.placeholders?.suffix === undefined ? {} : { suffix: declared.placeholders.suffix }) });
    }
    entry.harnessKeyEnv = keyEnv;
    entry.harnessLiterals = literals;
    return undefined;
  }

  /** The key kinds of every plugin described now but `entry`'s (read from what core kept of their describe: data). */
  private otherKinds(entry: Entry): KeyKindSpec["match"][] {
    return [...this.entries.values()].filter((other) => other.id !== entry.id).flatMap((other) => (other.described?.harnesses ?? []).flatMap((harness) => (Array.isArray(harness.keys) ? harness.keys.flatMap((kind) => (typeof kind?.match?.prefix === "string" ? [kind.match] : [])) : [])));
  }

  /**
   * Every plugin described this start, its harnesses' literals and placeholder suffix checked again once all have
   * described, from what its first check recorded (`harnessLiterals`), running no plugin code: whether a literal looks
   * like another plugin's key kind may not depend on which of them described first. One that now fails, fails alone.
   */
  private recheckHarnesses(): void {
    for (const entry of this.sorted()) {
      if (!entry.describeGen?.alive || !entry.harnessLiterals?.length) continue;
      let problem: string | undefined;
      try {
        const kinds = this.otherKinds(entry);
        for (const facts of entry.harnessLiterals) { problem = literalsProblem(facts, kinds); if (problem) break; }
      } catch (error) {
        problem = this.failureWords(entry, "checking its harnesses again", error);
      }
      if (problem) this.failRun(entry, problem);
    }
  }

  /**
   * What `describe` gave, with every function in it wrapped in `call` under the describe-generation: field checks,
   * platform checks, schemas (run with `safeParse` inside the call), anything else a spec holds. A throw in one is the
   * plugin's failure, said with a ref, and makes it degraded; once the generation has ended each refuses.
   */
  private wrapDescribed(entry: Entry, gen: Generation, described: Described, schemaSeen?: (what: string, schema: z.ZodType) => void): Described {
    const wrapFn = (what: string, fn: (...args: unknown[]) => unknown, self: object) => (...args: unknown[]) => {
      // A field check's accept and identify answer with a promise (`FieldCheck`): a refusal (the plugin off) or a throw
      // is a rejected one then, never thrown where the caller waits for a promise.
      if (ASYNC_CHECK.test(what)) return Promise.resolve().then(() => this.call(entry.id, gen, what, () => fn.apply(self, args))).catch((error: unknown) => { if (error instanceof PluginFailure) this.degrade(entry, error.reason); throw error; });
      try {
        const result = this.call(entry.id, gen, what, () => fn.apply(self, args));
        if (result && typeof (result as { then?: unknown }).then === "function") return (result as Promise<unknown>).catch((error) => { if (error instanceof PluginFailure) this.degrade(entry, error.reason); throw error; });
        return result;
      } catch (error) {
        if (error instanceof PluginFailure) this.degrade(entry, error.reason);
        throw error;
      }
    };
    const wrapObject = <T>(value: T, what: string, depth = 0): T => {
      if (!value || typeof value !== "object" || depth > 8) return value;
      if (value instanceof z.ZodType) { schemaSeen?.(what, value); return this.wrapSchema(entry, gen, value, what) as T; }
      if (Array.isArray(value)) return [...value].map((each, index) => wrapObject(each, `${what}[${index}]`, depth + 1)) as T;
      const out: Record<string, unknown> = {};
      // Its own properties and its class's methods (a check made as a class instance), each read once.
      for (const key of propertyNames(value)) {
        const inner: unknown = (value as Record<string, unknown>)[key];
        out[key] = typeof inner === "function" ? wrapFn(`${what}.${key}`, inner as (...args: unknown[]) => unknown, value) : wrapObject(inner, `${what}.${key}`, depth + 1);
      }
      return out as T;
    };
    return wrapObject(described, "describe");
  }

  /**
   * A described schema as core keeps it: run (`safeParse`) inside `call`, under the describe-generation. Its own
   * refusals stay its issues; a throw is the plugin's failure: one issue that says so (`params.pluginFailed`), and the
   * plugin degraded. The parse it is part of goes on.
   */
  private wrapSchema(entry: Entry, gen: Generation, schema: z.ZodType, what: string): z.ZodType {
    return z.unknown().transform((value, ctx) => {
      let result: z.ZodSafeParseResult<unknown>;
      try {
        result = this.call(entry.id, gen, `${what} (a field's check)`, () => schema.safeParse(value));
      } catch (error) {
        if (error instanceof PluginFailure) this.degrade(entry, error.reason);
        const ref = error instanceof Error ? /\(ref ([0-9a-f]{8})\)/.exec(error.message)?.[1] : undefined;
        ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : offWords(entry.label), params: { pluginFailed: entry.id, label: entry.label, ...(ref ? { ref } : {}) } });
        return z.NEVER;
      }
      if (!result.success) {
        for (const issue of result.error.issues) ctx.addIssue({ code: "custom", message: issue.message, path: issue.path as PropertyKey[] });
        return z.NEVER;
      }
      return result.data;
    });
  }

  /**
   * The workspace switches of the plugins on (`provides.switch`, each named by its plugin's id), by id: what the features
   * registry adds to Household's own. A plugin off or failed has none: its tools, context and prompt go with it anyway.
   */
  switches(): RegisteredFeature[] {
    return this.sorted().flatMap((entry) => {
      if (!entry.describeGen?.alive) return [];
      const own = entry.manifest?.provides.switch;
      // The switches it keeps from before it was a plugin (legacy-granted, described): a bot's only, as before (D-71).
      const kept = (entry.described?.features ?? []).map((feature) => ({ name: feature.name, label: feature.label, description: feature.description, default: feature.default, plugin: entry.id, botsOnly: true as const }));
      return [...(own ? [{ name: entry.id, label: own.label, description: own.description, default: own.default, plugin: entry.id }] : []), ...kept];
    });
  }

  /**
   * The installed plugin not on now (off, or failed) that a name of its kind is: a workspace switch (its own, named by
   * its id, or one it keeps from before, `provides.features`), a channel kind or a platform it provides. Its label, and
   * whether it failed. Undefined for any other name, and for a plugin on (its names are the registries' then).
   */
  offOwner(what: "switch" | "kind" | "platform" | "inbox", name: string): OffPlugin | undefined {
    for (const entry of this.sorted()) {
      const provides = entry.manifest?.provides;
      if (!provides || entry.clashed || entry.describeGen?.alive) continue;
      const has = what === "switch" ? (entry.id === name && provides.switch !== undefined) || (provides.features ?? []).includes(name)
        : what === "kind" ? (provides.channelKinds ?? []).includes(name) : what === "inbox" ? (provides.inboxSources ?? []).includes(name) : (provides.platforms ?? []).includes(name);
      if (has) return { id: entry.id, label: entry.label, ...(entry.state === "failed" ? { failed: true as const } : {}) };
    }
    return undefined;
  }

  /**
   * The plugin on now that reads inbox source kind `kind`, when none of its programs can run (python3 missing: degraded,
   * `NO_PYTHON`): its label and why, so its inboxes say that rather than a failed poll's words.
   */
  inboxReaderStalled(kind: string): { label: string; reason: string } | undefined {
    for (const entry of this.sorted()) {
      const activation = entry.activation;
      if (!activation?.inboxProviders?.has(kind) || !activation.gen.alive) continue;
      return entry.state === "degraded" && entry.reason === NO_PYTHON ? { label: entry.label, reason: NO_PYTHON } : undefined;
    }
    return undefined;
  }

  /** The installed plugin whose workspace switch `name` is, when it is not on now (`offOwner`). */
  switchOf(name: string): OffPlugin | undefined {
    return this.offOwner("switch", name);
  }

  /** What the plugins on now describe (wrapped): for the config's parse and the registries (P3.1). */
  described(): { id: string; described: Described }[] {
    return this.sorted().filter((entry) => entry.described && entry.describeGen?.alive).map((entry) => ({ id: entry.id, described: entry.described! }));
  }

  // ---- its data ----------------------------------------------------------------------------------------------------

  /**
   * Whose schema objects `entry`'s SQL may name: its prefix's (`p_<id>__`, which starts no other id's),
   * and the legacy tables its manifest lists that its id's grant gives it, with the grant's other objects and those
   * tables' FTS shadow tables.
   */
  private scopeOf(entry: Entry): SqlScope {
    const prefix = ownTablePrefix(entry.id);
    const grant = this.legacyOf(entry);
    const tables = (entry.manifest?.data?.tables ?? []).filter((table) => !table.startsWith(prefix) && grant?.tables?.includes(table));
    const legacy = tables.length ? [...tables, ...(grant?.objects ?? [])] : [];
    const rows = this.botRowTables(entry);
    return { label: entry.label, prefix, own: ownership(prefix, legacy), ...(rows.length ? { noTriggers: new Set(rows) } : {}) };
  }

  /** The tables of `entry`'s legacy rows core deletes a bot's rows of (`LegacyGrant.botRows`, their dependents too). */
  private botRowTables(entry: Entry): string[] {
    return (this.legacyOf(entry)?.botRows ?? []).flatMap((rows) => [rows.table, ...(rows.dependents ?? []).map((dependent) => dependent.table)]).map((table) => table.toLowerCase());
  }

  /**
   * A trigger on a table core deletes a bot's rows of (`botRows`): it would run inside core's deletion, which the storage
   * guard never judges, so the plugin fails as it comes on, its data left as it is, until the trigger is dropped.
   */
  private triggerProblem(entry: Entry): string | undefined {
    const tables = this.botRowTables(entry);
    if (!tables.length || !this.deps.storage) return undefined;
    let found: string[];
    try { found = this.deps.storage.triggersOn(tables); } catch (error) { return this.failureWords(entry, "reading which triggers hang on its tables from before", error); }
    return found.length ? `the trigger${found.length === 1 ? "" : "s"} ${found.join(", ")} hang${found.length === 1 ? "s" : ""} on its tables from before, which Household deletes a bot's rows of itself: drop ${found.length === 1 ? "it" : "them"} (an older copy of it may have made ${found.length === 1 ? "it" : "them"}), then turn it on again` : undefined;
  }

  /**
   * Brings the plugin's data (owner `<id>`, B14) to what its code knows (§3.2 step 9, §3.3), each step through the storage
   * guard, the database copied aside first when a step is to run. A version newer than its code knows, a step that
   * fails, or a copy that cannot be made fails the plugin, its data left as it was. Resolves to whether it may go on.
   */
  private migrateData(entry: Entry): boolean {
    const migrations = entry.module?.migrations ?? [];
    const storage = this.deps.storage;
    if (!storage) {
      if (migrations.length) { this.failRun(entry, "it keeps data, and this Household keeps no data for plugins"); return false; }
      return true;
    }
    if (migrations.length && !entry.manifest!.grants.includes("storage")) { this.failRun(entry, "it has migrations without the grant storage"); return false; }
    this.deps.marker.enter(entry.id, "migrate");
    let version: number;
    try { version = storage.version(entry.id); } catch (error) {
      this.failRun(entry, this.failureWords(entry, "reading its data's version", error));
      return false;
    }
    if (version === migrations.length) {
      const triggers = this.triggerProblem(entry);
      if (triggers) { this.failRun(entry, triggers); return false; }
      return true;
    }
    if (version < migrations.length) {
      try {
        const where = storage.snapshot(entry.id);
        this.deps.log.info(`plugin ${entry.label}: the database is copied aside to ${where} before its data is upgraded (${version} → ${migrations.length})`);
      } catch (error) {
        this.failRun(entry, `its data is not upgraded: ${this.failureWords(entry, "copying the database aside first", error)}; its data is left as it is`);
        return false;
      }
    }
    const gen = entry.describeGen;
    const steps = guardedSteps(migrations, this.scopeOf(entry), () => storage.schema(), (what, fn) => this.call(entry.id, gen, what, fn), storage.reader());
    let problem: OwnerProblem | undefined;
    try { problem = storage.migrate(entry.id, steps); } catch (error) {
      this.failRun(entry, `${this.failureWords(entry, "upgrading its data", error)}; its data is left as it was`);
      return false;
    }
    if (problem) { this.failRun(entry, problem.kind === "newer" ? newerDataWords(problem) : problem.error.message); return false; }
    this.deps.log.info(`plugin ${entry.label}: its data upgraded to version ${migrations.length}`);
    const triggers = this.triggerProblem(entry);
    if (triggers) { this.failRun(entry, triggers); return false; }
    return true;
  }

  // ---- activation --------------------------------------------------------------------------------------------------

  /** Activates every plugin on and described, in id order (§3.2 step 11), on the reload queue. */
  async activateAll(): Promise<void> {
    for (const entry of this.sorted()) {
      if (!entry.wanted || !entry.describeGen?.alive || entry.activation) continue;
      await this.activate(entry);
    }
  }

  /** One activation (§3.2 step 11): a new generation, `activate(ctx)` within its time, its contributions checked, registered. */
  private async activate(entry: Entry): Promise<void> {
    const plugin = entry.module!;
    if (typeof plugin.activate !== "function") {
      if (entry.described?.connectors?.length) { this.failRun(entry, "it describes connectors but exports no activate"); return; }
      if (entry.described?.harnesses?.length) { this.failRun(entry, "it describes harnesses but exports no activate"); return; }
      if (entry.described?.credentialSources?.length) { this.failRun(entry, "it describes credential sources but exports no activate"); return; }
      if (entry.described?.inboxSources?.length) { this.failRun(entry, "it describes inbox sources but exports no activate"); return; }
      this.markOrigins(entry, "release");
      this.registered(entry.id);
      return;
    }
    const gen = new Generation(++this.generations);
    // Its describe-generation's end and finish are this one's too (a failure ends both at once; a disable drains).
    entry.describeGen!.onEnd(() => gen.endDraining(entry.describeGen?.endedAt));
    entry.describeGen!.onFinish(() => gen.finish());
    const activation: Activation = { gen, contributions: {}, servers: new Set(), listeners: [], wrappers: new WeakMap(), leaving: [], timezoneListeners: [], targets: new WeakMap(), starting: new Set(), scripts: new Map(), children: new Set() };
    entry.activation = activation;
    gen.onEnd(() => { for (const server of activation.servers) void server.stop(); });
    // Its programs' scripts, read once now (p5-design.md §3.8, M9 a): a bundled plugin's from the registry's text import
    // (in the binary), a local one's from its copy whose digest is checked again first. One that can't be had fails it.
    if (entry.manifest?.processes?.length) {
      try { for (const [id, text] of await this.scriptsOf(entry)) activation.scripts.set(id, text); } catch (error) {
        this.failRun(entry, error instanceof HouseholdError ? error.message : this.failureWords(entry, "reading its scripts", error));
        return;
      }
      if (!gen.alive) return;
    }
    this.deps.marker.enter(entry.id, "activate");
    let contributions: Contributions | undefined;
    try {
      const ctx = this.context(entry, activation);
      contributions = await timed(Promise.resolve().then(() => this.call(entry.id, gen, "activate", () => plugin.activate!(ctx), { record: (record) => { activation.starting.add(record); } })), this.timeout("activate"), "activate did not finish within its time");
    } catch (error) {
      this.failRun(entry, error instanceof TimedOut ? `activate did not finish within ${this.timeout("activate") / 1000} s` : reasonOf(error));
      return;
    }
    // Copied first (each read once, inside a try: a getter that throws is the plugin's failure), then the copy checked.
    let copy: Contributions;
    try {
      copy = copyContributions(contributions);
      const problem = this.contributionProblem(entry, copy);
      if (problem) { this.failRun(entry, problem); return; }
    } catch (error) {
      this.failRun(entry, error instanceof HouseholdError ? error.message : this.failureWords(entry, "reading what activate gave", error));
      return;
    }
    // The deleted bots' data it still keeps, first (§6.5): archived and cleared before anything of it registers, so a
    // bot made since under such a name never finds the old one's.
    if (this.deps.drain) {
      try {
        await this.drainOnce(entry, copy.botData ? this.botDataHookOf(entry, activation, copy.botData) : undefined);
      } catch (error) {
        this.failRun(entry, drainWords(entry.id, error instanceof TimedOut ? `it did not finish within ${this.timeout("activate") / 1000} s` : reasonOf(error)));
        entry.drainFailed = true;
        return;
      }
    }
    // Its scheduled turns' part after the drain (p5-design.md §3.4, N2): adopting its rows from before targets, reconciling
    // its unfinished runs, starting its scheduler; within the activation's time. Its origin stays held until it returned
    // (released just before it registers, below); a throw or a timeout fails it, the hold kept, nothing registered.
    // What its turns' agents did while it was off (their answers, failures, a failed tool), kept by core: told to its
    // listeners now, each with its acknowledgement, before its afterDrain reconciles their statuses (P5.4 review, H3; M8).
    // Whatever it contributes: until they are told, new events are kept behind them (m4).
    const turnOrigin = entry.manifest?.grants.includes("bot-turns") ? this.turnOriginOf(entry) : undefined;
    // One that can't be told fails the activation, its origin still held, nothing registered: the next one tells them all,
    // in order (P5.4 re-review, M11), rather than run on while new events pile up behind them.
    if (turnOrigin) {
      try { this.deps.turns?.replay(turnOrigin); } catch (error) {
        this.failRun(entry, reasonOf(error));
        return;
      }
    }
    if (copy.turns) {
      try {
        await timed(Promise.resolve().then(() => this.call(entry.id, gen, "turns.afterDrain", () => copy.turns!.afterDrain(), { record: (record) => { activation.afterDrain = record; activation.starting.add(record); } })), this.timeout("activate"), "turns.afterDrain did not finish within its time");
      } catch (error) {
        this.failRun(entry, error instanceof TimedOut ? `its turns.afterDrain did not finish within ${this.timeout("activate") / 1000} s` : reasonOf(error));
        return;
      } finally {
        delete activation.afterDrain;
      }
      if (!gen.alive) return;
    }
    activation.contributions = copy;
    // Its inbox source kinds, as core's seam calls them: listed only once it counts as on (`inboxProviders`).
    if (copy.inboxSources?.length) activation.inboxProviders = this.inboxProvidersOf(entry, activation, copy.inboxSources);
    // Its harnesses, made once now (p6-design.md §2.3): one that can't be made fails it before it counts as on.
    if (entry.described?.harnesses?.length) {
      const harnesses = this.composeHarnesses(entry, activation);
      if ("problem" in harnesses) { this.failRun(entry, harnesses.problem as string); return; }
      activation.harnesses = harnesses;
    }
    // Its connector kinds, by core (p4-design.md §3.1 Registration): its removed workspaces' accounts forgotten first,
    // then its approvals bound and its tools made. A throw fails it; what was registered goes at its end.
    if (copy.connectors?.length) {
      const register = this.deps.connectors?.register;
      if (!register) { this.failRun(entry, "this Household runs no connector plugins"); return; }
      try {
        const undo = await timed(register(entry.id), this.timeout("activate"), "its connectors could not be registered within its time");
        gen.onEnd(() => { try { undo(); } catch { /* what it registered goes with its generation anyway */ } });
        activation.connectorsRegistered = true;
        delete entry.connectorsOwed;
      } catch (error) {
        this.failRun(entry, error instanceof TimedOut ? `its connectors could not be registered within ${this.timeout("activate") / 1000} s` : reasonOf(error));
        return;
      }
      if (!gen.alive) return;
    }
    // Its credential sources (p4-design.md §5.2): what they publish counts from now on; their values go at its end.
    if (copy.credentialSources?.length) {
      const sources = this.deps.credentialSources;
      if (!sources) { this.failRun(entry, "this Household runs no credential sources"); return; }
      try { await timed(Promise.resolve(sources.register(entry.id)), this.timeout("activate"), "its credential sources could not be registered within its time"); } catch (error) { this.failRun(entry, reasonOf(error)); return; }
      if (!gen.alive) return;
      activation.sourcesRegistered = true;
      delete entry.valuesHeld;
      // In the same turn of the event loop: no request or change of this activation has reached its sources yet.
      try { sources.active?.(entry.id); } catch (error) { this.deps.log.error(`plugin ${entry.label}: its credential sources' accounts could not be looked at again (${error instanceof Error ? error.message : "error"})`); }
    }
    entry.state = "active";
    delete entry.reason;
    delete entry.drainFailed;
    delete entry.drainFailing;
    delete entry.strays;
    // Its programs need python3 (resolved at the host's start): without it, it works on, degraded, each run refused.
    if (entry.manifest?.processes?.length && this.deps.processes && !this.deps.processes.python) this.degrade(entry, NO_PYTHON);
    // On now, its drain and its turns.afterDrain done: the messages of its origins held meanwhile go (inbox events as one
    // digest), before it registers.
    this.markOrigins(entry, "release");
    this.registered(entry.id);
    this.deps.log.info(`plugin ${entry.label} (${entry.id} ${entry.manifest!.version}) is on`);
    if (activation.connectorsRegistered) { try { this.deps.connectors?.active?.(entry.id); } catch { /* what waits is carried over at its next activation */ } }
  }

  /**
   * The scripts of `entry`'s programs (`household.processes`), by id, as text, each at most `SCRIPT_MAX_BYTES`: a bundled
   * plugin's from its registry entry (`BundledPlugin.scripts`, text imports the binary carries, never transpiled); a
   * local one's from its copy in the state dir, its digest checked again first, each file read without following a link.
   */
  private async scriptsOf(entry: Entry): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const programs = entry.manifest?.processes ?? [];
    if (entry.source === "bundled") {
      for (const program of programs) {
        const thunk = entry.bundled?.scripts && Object.hasOwn(entry.bundled.scripts, program.id) ? entry.bundled.scripts[program.id] : undefined;
        if (!thunk) throw new HouseholdError(`its program ${program.id} has no script in this Household's build`);
        const loaded: unknown = await thunk();
        const text = typeof loaded === "string" ? loaded : loaded && typeof loaded === "object" ? (loaded as { default?: unknown }).default : undefined;
        if (typeof text !== "string") throw new HouseholdError(`its program ${program.id}'s script is not text`);
        out.set(program.id, text);
      }
    } else {
      const folder = join(pluginsDir(this.deps.stateDir), entry.id);
      if (digestPluginFolder(folder) !== entry.record!.digest) throw new HouseholdError("changed since added: run `house plugin add` again");
      for (const program of programs) out.set(program.id, readScript(join(folder, ...program.script.slice(2).split("/"))));
    }
    for (const [id, text] of out) if (Buffer.byteLength(text) > SCRIPT_MAX_BYTES) throw new HouseholdError(`its program ${id}'s script is larger than ${SCRIPT_MAX_BYTES / 1024} KiB`);
    return out;
  }

  /** Tells core's frame its connector kinds' run ends (`connectors.ended`); never throws into the protocol. */
  private connectorsEnded(entry: Entry, how: "off" | "failed" | "stop"): void {
    if (!entry.manifest?.provides.connectors?.length || !entry.activation?.connectorsRegistered) return;
    if (how === "off") delete entry.connectorsOwed;
    try { this.deps.connectors?.ended?.(entry.id, how); } catch (error) { this.deps.log.error(`plugin ${entry.label}: what waited on its connectors could not be told it ${how === "off" ? "was turned off" : how === "failed" ? "failed" : "stopped"} (${error instanceof Error ? error.message : "error"})`); }
  }

  /**
   * Tells core's frame its credential sources' run ends (`credentialSources.ended`): their values withdrawn at once,
   * before anything of it drains (N3). Never throws into the protocol.
   */
  private sourcesEnded(entry: Entry, how: "off" | "failed" | "stop"): void {
    if (!entry.manifest?.provides.credentialSources?.length || !entry.activation?.sourcesRegistered) return;
    // Failed: held until the owner's off or its next registration; off: withdrawn now.
    if (how === "failed") entry.valuesHeld = true;
    if (how === "off") delete entry.valuesHeld;
    try { this.deps.credentialSources?.ended(entry.id, how); } catch (error) { this.deps.log.error(`plugin ${entry.label}: the values of its credential sources could not be withdrawn as it ${how === "off" ? "was turned off" : how === "failed" ? "failed" : "stopped"} (${error instanceof Error ? error.message : "error"})`); }
  }

  /** Why the contributions do not match the plugin's grants and `provides`, or undefined. */
  private contributionProblem(entry: Entry, contributions: unknown): string | undefined {
    if (contributions === undefined || contributions === null) return undefined;
    if (typeof contributions !== "object") return "activate gave something that is not its contributions";
    const manifest = entry.manifest!;
    const given = contributions as Contributions;
    const needs: [keyof Contributions, PluginGrant][] = [["tools", "bot-tools"], ["context", "bot-context"], ["prompt", "bot-context"], ["botData", "storage"], ["routes", "owner-api"], ["messenger", "messenger"], ["connectors", "connector"], ["harnesses", "harness"], ["credentialSources", "credential-source"], ["inboxSources", "inbox-source"], ["inboxes", "inbox-delivery"], ["turns", "bot-turns"]];
    for (const key of Object.keys(given)) if (!needs.some(([known]) => known === key)) return `activate gave ${JSON.stringify(key.slice(0, 40))}, which is no contribution`;
    for (const [key, grant] of needs) if (given[key] !== undefined && !manifest.grants.includes(grant)) return `it contributes ${key} without the grant ${grant}`;
    if (given.context !== undefined && manifest.provides.contextTag === undefined) return "it contributes context without a context tag (provides.contextTag)";
    if (given.botData !== undefined && !manifest.provides.botData) return "it contributes bots' data without provides.botData";
    if (given.tools !== undefined && typeof given.tools?.tools !== "function") return "its tools contribution has no tools()";
    if (given.context !== undefined && typeof given.context?.read !== "function") return "its context contribution has no read()";
    if (given.botData !== undefined && (typeof given.botData?.purge !== "function" || typeof given.botData?.holds !== "function")) return "its bots' data contribution needs purge() and holds()";
    if (given.messenger !== undefined && typeof given.messenger?.reconcile !== "function") return "its messenger contribution has no reconcile()";
    if (given.turns !== undefined && typeof given.turns?.afterDrain !== "function") return "its turns contribution has no afterDrain()";
    if (given.inboxes !== undefined && typeof given.inboxes?.checkNow !== "function") return "its inboxes contribution has no checkNow()";
    if (given.turns?.adopt !== undefined && typeof given.turns.adopt !== "function") return "its turns contribution's adopt is not a function";
    if (given.turns?.beforeOff !== undefined && typeof given.turns.beforeOff !== "function") return "its turns contribution's beforeOff is not a function";
    // Its scheduled turns' part needs core's side of them (`ctx.turns`): a Household that runs none, or an origin the
    // registry does not give it as one of messages', has nothing for it to adopt, reconcile or schedule.
    if (given.turns !== undefined && (!this.deps.turns || !this.turnOriginOf(entry))) return "it contributes turns, and this Household runs no scheduled turns for it";
    // Its connector kinds: each one it described, with the handlers of the flows it described (p4-design.md §3.1).
    const described = entry.described?.connectors ?? [];
    if (given.connectors !== undefined || described.length) {
      const problem = connectorContributionsProblem(given.connectors ?? [], described);
      if (problem) return problem;
    }
    // Its credential sources: each one it described, with the handlers of the flows it described (p4-design.md §5.2).
    const sources = entry.described?.credentialSources ?? [];
    if (given.credentialSources !== undefined || sources.length) {
      const problem = sourceContributionsProblem(given.credentialSources ?? [], sources);
      if (problem) return problem;
    }
    // Its inbox source kinds: one for each kind it described, each with poll() (p5-design.md §3.7 b).
    const inboxKinds = entry.described?.inboxSources ?? [];
    if (given.inboxSources !== undefined || inboxKinds.length) {
      const sources: unknown = given.inboxSources ?? [];
      if (!Array.isArray(sources)) return "its inbox sources must be a list";
      const names = sources.map((source) => (source as { kind?: unknown } | null)?.kind);
      if (names.length !== inboxKinds.length || !inboxKinds.every((kind) => names.filter((name) => name === kind.kind).length === 1)) return "the inbox sources it gives are not one for each kind it describes";
      for (const source of sources as Record<string, unknown>[]) {
        if (typeof source.poll !== "function") return `its inbox source ${String(source.kind)} has no poll()`;
        for (const member of ["test", "lease"] as const) if (source[member] !== undefined && typeof source[member] !== "function") return `its inbox source ${String(source.kind)}'s ${member} is not a function`;
      }
    }
    // Its harnesses' drivers: one for each harness it described, each with the driver's members (p6-design.md §2.3).
    const harnesses = entry.described?.harnesses ?? [];
    if (given.harnesses !== undefined || harnesses.length) {
      const drivers: unknown = given.harnesses ?? [];
      if (!Array.isArray(drivers)) return "its harnesses must be a list of drivers";
      const names = drivers.map((driver) => (driver as { name?: unknown } | null)?.name);
      if (names.length !== harnesses.length || !harnesses.every((harness) => names.filter((name) => name === harness.name).length === 1)) return "the harness drivers it gives are not one for each harness it describes";
      for (const driver of drivers as Record<string, unknown>[]) {
        for (const member of DRIVER_REQUIRED) if (typeof driver[member] !== "function") return `its harness ${String(driver.name)}'s driver has no ${member}()`;
        for (const member of ["isIdle", "interrupt", "listModels"] as const) if (driver[member] !== undefined && typeof driver[member] !== "function") return `its harness ${String(driver.name)}'s driver's ${member} is not a function`;
        const dialogs = driver.dialogs as Record<string, unknown> | undefined, screen = driver.screenDialog as Record<string, unknown> | undefined;
        if (dialogs !== undefined && (typeof dialogs?.ask !== "function" || typeof dialogs?.answer !== "function")) return `its harness ${String(driver.name)}'s dialogs need ask() and answer()`;
        if (screen !== undefined && (typeof screen?.read !== "function" || typeof screen?.choose !== "function")) return `its harness ${String(driver.name)}'s screen dialog needs read() and choose()`;
      }
    }
    const setup: unknown = given.messenger?.setup;
    if (setup !== undefined) {
      if (!setup || typeof setup !== "object") return "its messenger's setup is not an object of functions";
      for (const [name, member] of Object.entries(setup)) {
        if (!SETUP_MEMBERS.has(name)) return `its messenger's setup has ${JSON.stringify(name.slice(0, 40))}, which is none of ${[...SETUP_MEMBERS].join(", ")}`;
        if (member !== undefined && typeof member !== "function") return `its messenger's setup's ${name} is not a function`;
      }
    }
    const checks: unknown = given.messenger?.checks;
    if (checks !== undefined) {
      if (!checks || typeof checks !== "object" || Array.isArray(checks)) return "its messenger's checks are not its kinds' field checks";
      const kinds = entry.described?.messenger?.kinds ?? [];
      for (const [kind, fields] of Object.entries(checks)) {
        const spec = kinds.find((each) => each.spec.kind === kind)?.spec;
        if (!spec) return `its messenger checks the fields of ${JSON.stringify(kind.slice(0, 40))}, which is none of its kinds`;
        if (!fields || typeof fields !== "object" || Array.isArray(fields)) return `its messenger's checks of ${kind} are not field checks by field`;
        for (const [key, check] of Object.entries(fields as Record<string, unknown>)) {
          if (key !== spec.chat.key && !spec.fields.some((field) => field.key === key)) return `its messenger checks ${kind}'s field ${JSON.stringify(key.slice(0, 40))}, which that kind does not have`;
          const members = check && typeof check === "object" ? check as Record<string, unknown> : {};
          if (typeof members.accept !== "function" || typeof members.identityOf !== "function" || typeof members.describe !== "function" || (members.identify !== undefined && typeof members.identify !== "function")) return `its messenger's check of ${kind}'s field ${key} needs accept(), identityOf() and describe()`;
        }
      }
    }
    if (given.prompt !== undefined && (typeof given.prompt?.title !== "string" || typeof given.prompt?.text !== "string" || !["bot", "bot-and-helpers"].includes(given.prompt?.for))) return "its prompt needs a title, a text and whom it is for (`bot` or `bot-and-helpers`)";
    if (given.prompt !== undefined && (!/^[^\p{Cc}\p{Cf}]{1,80}$/u.test(given.prompt.title) || !given.prompt.title.trim() || !given.prompt.text.trim() || given.prompt.text.length > PROMPT_MAX_CHARS || /(?:^|\n)[^\S\n]*(?:\n|$)/.test(given.prompt.text))) return `its prompt needs a title of one short line, and a text of at most ${PROMPT_MAX_CHARS} characters with no blank line`;
    if (given.prompt !== undefined && CORE_SECTION_TITLES.some((title) => title.toLowerCase() === given.prompt!.title.trim().toLowerCase())) return `its prompt's title ${given.prompt.title.trim()} is one of Household's own sections`;
    if (given.prompt !== undefined && carriesAnyHouseholdTag([given.prompt.title, given.prompt.text])) return "its prompt carries a Household tag";
    if (given.routes !== undefined && (!Array.isArray(given.routes) || given.routes.some((route) => typeof route?.handle !== "function" || typeof route?.path !== "string" || !["GET", "POST", "PUT", "DELETE"].includes(route?.method)))) return "its routes need a method, a path and handle()";
    if (given.routes !== undefined) {
      if (given.routes.length > 100) return "it has more than 100 routes";
      const seen = new Set<string>();
      for (const route of given.routes) {
        const segments = routeSegments(entry.id, route.path);
        if (typeof segments === "string") return `its route ${route.method} ${route.path.slice(0, 80)}: ${segments}`;
        const shape = `${route.method} ${segments.map((segment) => ("param" in segment ? ":" : segment.literal)).join("/")}`;
        if (seen.has(shape)) return `it has two routes ${route.method} ${route.path.slice(0, 80)}`;
        seen.add(shape);
      }
    }
    return undefined;
  }

  /** Its `ctx`, bound to the activation's generation: every call refused once it has ended. */
  private context(entry: Entry, activation: Activation): PluginContext {
    const { gen } = activation;
    const off = () => new HouseholdError(offWords(entry.label));
    // Live, or a call that entered before the end and is still pending (draining, §2.6): refused otherwise.
    const live = () => { if (!this.admits(entry, gen, "ctx")) throw off(); };
    // What would start something new of the plugin's own (a timer, a listener): refused from its end on, drained or not.
    const strict = () => { if (!gen.alive) throw off(); };
    const manifest = entry.manifest!;
    // The log stays open past the generation's end for the calls that drain, and while the disable protocol is under
    // way (`disabling`), so a plugin may say what it has to say as it lets go.
    const lineOf = (message: string) => {
      if (!this.admits(entry, gen, "ctx") && !this.disabling.has(activation)) throw off();
      let line: string;
      try { line = this.redact(String(message)).slice(0, 2000); } catch { line = "(a line withheld: it could not be redacted)"; }
      return `plugin ${entry.id}: ${line}`;
    };
    const say = (level: "info" | "warn" | "error") => (message: string) => { this.deps.log[level](lineOf(message)); };
    // Written without holding up the plugin, when the log can (a server's refusals, off its requests' path).
    const later = (level: "info" | "error") => (message: string): Promise<void> => {
      const line = lineOf(message); // refused at once once it is off, as every ctx call
      const async = level === "info" ? this.deps.log.infoAsync : this.deps.log.errorAsync;
      if (!async) { this.deps.log[level](line); return Promise.resolve(); }
      const written = async.call(this.deps.log, line);
      // Said as it lets go: `disable` waits for it to land before the plugin is gone (and Household with it, at a stop).
      if (!gen.alive) activation.leaving.push(written.catch(() => {}));
      return written;
    };
    const timers = new Set<() => void>();
    gen.onEnd(() => { for (const cancel of timers) cancel(); timers.clear(); });
    // A timer scheduled from within an inbox source's call (its poll, its test, its lease, or a timer of theirs) carries
    // that call's inbox binding (its owner destination, P5.6 re-check 2, H2; its lease's one bot, P5.7 review M3) and ends
    // with it; one scheduled anywhere else stands on its own, as before.
    const bindingOf = (): Pick<CallRecord, "ownedInbox" | "inboxLease" | "boundBy"> | undefined => {
      const origin = this.calls.getStore();
      if (origin?.plugin !== entry.id || origin.generation !== gen.id || (!origin.ownedInbox && !origin.inboxLease)) return undefined;
      return { ...(origin.ownedInbox ? { ownedInbox: origin.ownedInbox } : {}), ...(origin.inboxLease ? { inboxLease: origin.inboxLease } : {}), boundBy: origin.boundBy ?? origin };
    };
    const timerCallback = (fn: () => unknown, binding = bindingOf()) => () => {
      if (!gen.alive) return;
      const bind = (record: CallRecord) => {
        if (binding?.ownedInbox) record.ownedInbox = binding.ownedInbox;
        if (binding?.inboxLease) record.inboxLease = binding.inboxLease;
        if (binding) record.boundBy = binding.boundBy;
      };
      const failed = (error: unknown) => {
        // Judged only for the live run it came from: an async timer of a run that is turning off, over or replaced since
        // settles untouchable (p6-design.md §4.7), never degrading the plugin's next run.
        if (!gen.alive || entry.activation?.gen !== gen || this.liveRun(entry.id) === undefined) return;
        const at = this.now();
        entry.timerFailures = [...entry.timerFailures.filter((each) => at - each < TIMER_WINDOW_MS), at];
        if (entry.timerFailures.length >= TIMER_FAILURES) this.degrade(entry, `its timers failed ${TIMER_FAILURES} times in ${TIMER_WINDOW_MS / 60_000} minutes (the last: ${reasonOf(error)})`);
      };
      // An async callback's promise is the call's (its record runs until it settles: a lease's binding lasts as long, M3);
      // its failure counts as a synchronous one's.
      try {
        const result: unknown = this.call(entry.id, gen, "a timer", fn as () => unknown, binding ? { record: bind } : {});
        if (result && typeof (result as { then?: unknown }).then === "function") (result as Promise<unknown>).then(undefined, failed);
      } catch (error) { failed(error); }
    };
    const houseOf = (name: string) => this.deps.houses().find((house) => house.name === name);
    const ctx: PluginContext = {
      plugin: { id: entry.id, version: manifest.version, generation: gen.id },
      signal: gen.controller.signal,
      log: { info: say("info"), warn: say("warn"), error: say("error"), infoAsync: later("info"), errorAsync: later("error") },
      lib: this.lib,
      settings: {
        get: () => { live(); return { ...entry.settings }; },
        onChange: (listener) => { strict(); activation.listeners.push(listener); },
      },
      houses: {
        list: () => { live(); return this.deps.houses().map((house) => ({ name: house.name, bots: house.pets.map((pet) => pet.name) })); },
        switchOn: (house) => { live(); return this.switchOn(entry, houseOf(house)); },
        bot: (house, name): BotRef | undefined => {
          live();
          const pet = houseOf(house)?.pets.find((each) => each.name === name);
          return pet ? { house, name: pet.name, title: pet.title ?? pet.name } : undefined;
        },
      },
      timers: {
        timeout: (fn, ms) => {
          strict();
          // Its result handed on (an async callback's promise: the host tracks it, M3).
          const timer = setTimeout(timerCallback(() => { timers.delete(cancel); return (fn as () => unknown)(); }), ms);
          timer.unref?.();
          const cancel = () => { clearTimeout(timer); timers.delete(cancel); };
          timers.add(cancel);
          return cancel;
        },
        interval: (fn, ms) => {
          strict();
          const timer = setInterval(timerCallback(fn), Math.max(ms, 10));
          timer.unref?.();
          const cancel = () => { clearInterval(timer); timers.delete(cancel); };
          timers.add(cancel);
          return cancel;
        },
        sleep: (ms, signal) => this.sleep(entry, gen, ms, signal),
      },
      // Redaction (§2.4): never refused, never failing; a value marked after the end is redacted all the same.
      secrets: Object.freeze({
        mark: (slot: string, value: string, expiresAt?: number) => {
          try {
            // Marked within a setup's call: taken out of what that call logs and shows, whatever its length.
            const record = this.calls.getStore();
            if (record?.plugin === entry.id && record.scrubbed && typeof value === "string" && value) record.scrubbed.push(value);
            this.slotsOf(entry.id).mark(slot, value, expiresAt);
          } catch { /* a mark never fails */ }
        },
        release: (slot: string) => { try { this.slotsOf(entry.id).release(slot); } catch { /* never fails */ } },
      }),
      ...(manifest.hostEnv?.length ? { hostEnv: this.hostEnvOf(entry, manifest.hostEnv) } : {}),
      ...(manifest.grants.includes("storage") && this.deps.storage ? { storage: this.storageOf(entry, activation) } : {}),
      ...(manifest.grants.includes("storage") && this.deps.kv ? { kv: this.kvOf(entry, gen) } : {}),
      ...(manifest.grants.includes("listen") || manifest.grants.includes("outbound") || manifest.grants.includes("owner-outbound") ? { net: this.netOf(entry, activation, strict) } : {}),
      ...(manifest.grants.includes("messenger") ? { messenger: this.messengerLocks(entry, gen, strict) } : {}),
      ...(manifest.grants.includes("connector") ? { connectors: this.connectorEvents(entry, live) } : {}),
      // The inboxes' consumer (p5-design.md §3.7 c, N3): only with the registry grant inbox-delivery, never otherwise.
      ...(manifest.grants.includes("inbox-delivery") && this.deps.inboxes ? { inbox: this.inboxConsumer(entry, gen, live, strict) } : {}),
      household: this.householdOf(entry, activation, live, strict),
      ...(manifest.grants.includes("bot-turns") && this.deps.turns && this.turnOriginOf(entry) ? { turns: this.turnsOf(entry, activation, live, strict) } : {}),
      ...(manifest.grants.includes("owner-requests") && this.deps.ownerRequests ? { ownerRequests: this.ownerRequestsOf(entry, strict) } : {}),
      ...(manifest.grants.includes("process") && this.deps.processes ? { process: this.processOf(entry, activation) } : {}),
      ...(manifest.grants.includes("credential-source") && this.deps.utilityVms && manifest.provides.credentialSources?.some((source) => source.utility) ? { agents: this.agentsOf(entry, activation, live, strict), drain: this.drainOf(entry, activation) } : {}),
      ...(() => {
        // Its key source's sign-in stores, for the registry's plugin of a source with shipped facts only (p68-design.md §2.2).
        const stored = manifest.grants.includes("credential-source") && this.deps.signinStores && this.deps.utilityVms ? manifest.provides.credentialSources?.find((source) => this.signinFactsOf(entry, source.id)) : undefined;
        // Bound to this run (H3): a handle reads only while it is on; after its step 1 only the exact finishing holder's
        // writes pass, under its open lease, by its own code, until the lease's cap.
        const run = {
          lease: (label: string, onEnd: () => void) => this.openLease(entry, activation, label, onEnd),
          alive: () => activation.gen.alive,
          admits: (lease: unknown) => {
            const open = lease !== null && typeof lease === "object" ? activation.leaseOf?.get(lease) : undefined;
            return open !== undefined && !activation.gen.finished && this.leaseLive(entry, activation.gen, open) && (activation.gen.alive || open.record === this.calls.getStore());
          },
        };
        return stored ? { signins: this.deps.signinStores!.api(stored.id, run) } : {};
      })(),
    };
    return ctx;
  }

  /**
   * `ctx.drain` (p6-design.md §4.7): a lease, taken synchronously right before a renewal hands its refresh token in, and
   * ended once the new tokens are stored. None (`undefined`) from its end on (step 1, a failure) or once Household is
   * stopping, so no renewal starts then. While one is open, a disable waits for it (at most the lease cap) and a stop
   * waits for it (until its lease deadline); its exec runs on its own signal; ended, it is never open again.
   */
  private drainOf(entry: Entry, activation: Activation): NonNullable<PluginContext["drain"]> {
    return Object.freeze({ lease: (label: string) => this.openLease(entry, activation, label) });
  }

  /**
   * A drain lease of `activation` (`ctx.drain.lease`, a sign-in store's lease): none from its end on or once Household is
   * stopping; `onEnd` hears its end, however it comes (its owner, its VM's close, a cap, the stop).
   */
  private openLease(entry: Entry, activation: Activation, label: string, onEnd?: () => void): Lease | undefined {
    const { gen } = activation;
    const leaseOf = activation.leaseOf ??= new WeakMap<object, OpenLease>();
    if (!gen.alive || !gen.leasesOpen || this.leasesClosed) return undefined;
    const controller = new AbortController();
    const shown = this.shownLeaseLabel(label);
    // The call it is taken in (its record goes with everything that call starts): after step 1, only that code's ctx
    // calls pass for the lease (`admits`), never another continuation of the generation's.
    const record = this.calls.getStore();
    let ended = false;
    const open: OpenLease = {
      label: shown, signal: controller.signal, vms: new Set<UtilityVm>(), ...(record && record.plugin === entry.id && record.generation === gen.id ? { record } : {}),
      get ended() { return ended; },
      end: () => {
        if (ended) return;
        ended = true;
        gen.leases.delete(open);
        controller.abort(new HouseholdError(`its renewal's lease (${shown}) has ended`));
        try { onEnd?.(); } catch { /* its owner's listener: never the end's failure */ }
      },
    };
    gen.leases.add(open);
    const lease = Object.freeze({ end: () => open.end() });
    open.token = lease;
    leaseOf.set(lease, open);
    return lease;
  }

  /** A lease's label as core's lines name it: its text redacted first (a marked value whole), then one short line of it. */
  private shownLeaseLabel(label: unknown): string {
    let text: string;
    try { text = this.redact(typeof label === "string" ? label : ""); } catch { return "a renewal"; }
    return text.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 60) || "a renewal";
  }

  /** A line in the log that never throws into what says it: cleanup goes on whatever the log does. */
  private say(level: "info" | "warn" | "error", line: string): void {
    try { this.deps.log[level](line); } catch { /* the log's failure never skips what follows */ }
  }

  /**
   * Whether `lease` may still be used now: not ended, and its absolute deadline (a disable's cap, the stop's lease
   * deadline) not passed by the clock, whatever the timers have done yet. One past it is ended here, said once.
   */
  private leaseLive(entry: Pick<Entry, "label">, gen: Generation, lease: OpenLease): boolean {
    if (lease.ended) return false;
    const deadline = Math.min(gen.leaseCapAt ?? Number.POSITIVE_INFINITY, this.leaseDeadline ?? Number.POSITIVE_INFINITY);
    if (this.now() < deadline) return true;
    this.endLease(entry, lease, this.leaseDeadline !== undefined && deadline === this.leaseDeadline ? "Household stopped" : gen.endedHow === "failed" ? "the plugin stopped working" : "the plugin was turned off");
    return false;
  }

  /**
   * Ends `lease` (its exec aborted) past its bound, and retires the VMs it was used on (closed: no read-back runs on one
   * after it), then says why: the end first, so a log that throws never keeps it open.
   */
  private endLease(entry: Pick<Entry, "label">, lease: OpenLease, before: "the plugin was turned off" | "the plugin stopped working" | "Household stopped"): void {
    lease.end();
    for (const vm of lease.vms) { try { void vm.close().catch(() => {}); } catch { /* closed at its run's finish */ } }
    this.say("warn", `plugin ${entry.label}: a renewal (${lease.label}) did not finish before ${before}; if its bots get no answers, sign in again`);
  }

  /**
   * A disable's wait for `activation`'s open leases (p6-design.md §4.7): until each one's owner ends it, at most until
   * `capAt` (the lease cap from step 1) or the stop's lease deadline, whichever comes first; each still open then is ended
   * (its exec aborted) with its fixed line. Step 4 is run again as leases end (a VM whose lease ended closes then). While
   * it waits, `house plugin ls` says it is turning off and for how long.
   */
  private async leaseWait(own: Entry, activation: Activation, capAt: number): Promise<void> {
    const { gen } = activation;
    const until = () => Math.min(capAt, this.leaseDeadline ?? Number.POSITIVE_INFINITY);
    try {
      if (gen.leases.size && this.now() < until()) {
        own.leasesUntil = until();
        this.say("info", `plugin ${own.label}: ${gen.endedHow === "failed" ? "not working" : "turning off"}: ${gen.leases.size === 1 ? "a sign-in renewal is" : `${gen.leases.size} sign-in renewals are`} finishing (at most ${Math.ceil((until() - this.now()) / 1000)} s)`);
        let open = gen.leases.size;
        while (gen.leases.size && this.now() < until()) {
          own.leasesUntil = until();
          if (gen.leases.size < open) { open = gen.leases.size; try { activation.stepFour?.(); } catch { /* closed at its finish */ } }
          await Bun.sleep(Math.max(1, Math.min(50, until() - this.now())));
        }
      }
    } finally {
      delete own.leasesUntil;
      const stopping = this.leaseDeadline !== undefined && this.now() >= this.leaseDeadline;
      for (const lease of [...gen.leases]) this.endLease(own, lease, stopping ? "Household stopped" : gen.endedHow === "failed" ? "the plugin stopped working" : "the plugin was turned off");
    }
  }

  /**
   * Household is stopping (p6-design.md §4.7 H1c), its signal's lease deadline `deadline` (the signal + 100 s): no plugin
   * takes a lease from now on, the re-enable timers close, and at the deadline every lease still open is ended, whatever
   * stage the stop has reached (`endOpenLeases`). A second call keeps the first deadline. `drainCutAt`: when a stop's
   * drain ends at the latest, an execute's too (the hard bound's budget, core/stop-bounds.ts).
   */
  closeLeases(deadline: number, drainCutAt?: number): void {
    const first = this.leaseDeadline === undefined;
    this.leasesClosed = true;
    this.leaseDeadline = Math.min(deadline, this.leaseDeadline ?? Number.POSITIVE_INFINITY);
    if (drainCutAt !== undefined) this.drainCutAt = Math.min(drainCutAt, this.drainCutAt ?? Number.POSITIVE_INFINITY);
    for (const gen of this.liveGenerations()) gen.leasesOpen = false;
    // No reload turns a plugin on during the stop.
    for (const timer of this.windowTimers) clearTimeout(timer);
    this.windowTimers.clear();
    this.windowWaits.clear();
    if (first) {
      const timer = setTimeout(() => this.endOpenLeases(), Math.max(0, this.leaseDeadline - this.now()));
      timer.unref?.();
    }
  }

  /** Every generation whose leases may be open: each entry's activation's, and every one turning off (`disabling`). */
  private liveGenerations(): Set<Generation> {
    const gens = new Set<Generation>([...this.disabling].map((activation) => activation.gen));
    for (const entry of this.entries.values()) if (entry.activation) gens.add(entry.activation.gen);
    return gens;
  }

  /**
   * The stop's lease deadline has come (p6-design.md §4.7 H1c): every lease still open, in every plugin's run (one
   * turning off whose entry no longer points at it too), is ended (its exec aborted) with the stop's fixed line.
   */
  endOpenLeases(): void {
    const labels = new Map<Generation, string>();
    for (const entry of this.entries.values()) if (entry.activation) labels.set(entry.activation.gen, entry.label);
    for (const gen of this.liveGenerations()) {
      for (const lease of [...gen.leases]) this.endLease({ label: labels.get(gen) ?? "a plugin turning off" }, lease, "Household stopped");
    }
  }

  /** How many leases are open now, in every plugin's run (turning off ones' too). */
  openLeases(): number {
    let open = 0;
    for (const gen of this.liveGenerations()) open += gen.leases.size;
    return open;
  }

  /** Settles once no lease is open in any plugin, or the stop's lease deadline has passed (`closeLeases`). */
  async leasesSettled(): Promise<void> {
    while (this.openLeases() && this.now() < (this.leaseDeadline ?? Number.POSITIVE_INFINITY)) await Bun.sleep(50);
  }

  /**
   * `ctx.agents` (p6-design.md §4.4): sign-in VMs of the sources its manifest declares them for, booted by core
   * (`UtilityVms`) from what the manifest says alone (the harness's locked image, the home, the hosts, the env), never from
   * anything given at run time. Refused from its end on (step 1); one still booting then is closed and never handed over
   * (`alive`, asked after each await); every one it holds is closed at its finish. A command runs while its ctx does.
   */
  private agentsOf(entry: Entry, activation: Activation, live: () => void, strict: () => void): PluginAgents {
    const { gen } = activation;
    /** Its VMs handed out, each with what it was booted for. */
    const held = new Map<UtilityVm, "signin" | "renew">();
    gen.onFinish(() => { for (const vm of held.keys()) void vm.close().catch(() => {}); held.clear(); });
    const off = () => new HouseholdError(offWords(entry.label));
    const leaseOf = activation.leaseOf ??= new WeakMap<object, OpenLease>();
    /** Whether VM `vm` is under an open lease (used on it): it stays past step 4, and `exec` on it works for that lease. */
    const leased = (vm: UtilityVm) => [...gen.leases].some((lease) => lease.vms.has(vm));
    // Step 4 of its disable: its sign-in VMs (`signin`) close, always; a renewal VM closes unless an open lease was used
    // on it, or a lease not used on any VM yet is open (it may bind to that one). Run again as leases end, and as the last
    // unbound lease binds. Their release never waits on the reload queue.
    activation.stepFour = () => {
      const unbound = [...gen.leases].some((lease) => lease.vms.size === 0);
      for (const [vm, purpose] of [...held]) if (purpose === "signin" || (!unbound && !leased(vm))) void vm.close().catch(() => {});
    };
    return Object.freeze({
      utility: async (source: string, purpose: "signin" | "renew", progress?: (phase: UtilityPhase) => void, signal?: AbortSignal): Promise<PluginUtilityVm> => {
        strict();
        const declared = typeof source === "string" && !this.signinReserved(entry, source) ? entry.manifest?.provides.credentialSources?.find((each) => each.id === source)?.utility : undefined;
        if (!declared) throw new HouseholdError(`plugin ${entry.label}: its credential source ${String(source).slice(0, 60)} boots no sign-in VMs (its manifest declares none)`);
        if (purpose !== "signin" && purpose !== "renew") throw new HouseholdError(`plugin ${entry.label}: a sign-in VM is for a sign-in or a renewal ("signin", "renew")`);
        const label = entry.described?.credentialSources?.find((each) => each.id === source)?.label ?? entry.label;
        const hosts = declared.hosts.flatMap((text) => { const host = secretHost(text); return "problem" in host ? [] : [host]; });
        let handed: UtilityVm | undefined;
        const opening = this.deps.utilityVms!.open({
          source, service: label, utility: { image: declared.image.harness, home: declared.home, env: declared.env ?? {} }, hosts, purpose,
          // The caller's own giving up (a sign-in cancelled, a renewal no longer needed): its wait for a place, image or boot ends.
          ...(signal instanceof AbortSignal ? { signal } : {}),
          // Its listener is its own code: under its generation, never failing the start.
          ...(typeof progress === "function" ? { progress: (phase: UtilityPhase) => {
            if (!gen.alive) return;
            try {
              const told: unknown = this.call(entry.id, gen, "its sign-in VM's progress", () => progress(phase));
              // An async listener's rejection is its own, never an error nothing handled.
              if (told && typeof (told as { then?: unknown }).then === "function") (told as Promise<unknown>).then(undefined, () => {});
            } catch { /* a listener's failure is never the start's */ }
          } } : {}),
          alive: () => gen.alive,
          gone: `${label} was turned off; start again once it is on`,
          lasting: purpose === "renew",
          // However it closes (by the plugin, its lifetime, a stop), it is no longer the generation's to close at its finish,
          // and the leases used on it end with it (`end()` before `close()` is the contract; a plugin that forgets holds no
          // disable up).
          closed: () => {
            if (!handed) return;
            held.delete(handed);
            for (const lease of [...gen.leases]) if (lease.vms.has(handed)) lease.end();
          },
        });
        const vm = await opening.catch((error: unknown) => {
          // Its words as core made them, kept apart: what the plugin may do to the object it is handed changes nothing (Opus m1).
          if (error instanceof HouseholdError) this.coreRefusals.set(error, error.message);
          throw error;
        });
        handed = vm;
        // Its run may have ended since that last check (a turn of the event loop): closed, never handed over.
        if (!gen.alive) { await vm.close().catch(() => {}); throw new HouseholdError(`${label} was turned off; start again once it is on`); }
        held.set(vm, purpose);
        return Object.freeze({
          exec: async (command: string[], stdin?: string, timeoutMs?: number, lease?: unknown, options?: unknown) => {
            // A renewal's lease (p6-design.md §4.7), on or off, during a stop too: its own, still open, the call's that took
            // it; bound to the renewal VM it is first used on (never a sign-in VM, never moved); asked again right before
            // the command starts (`still`), its deadline too.
            const given = lease === undefined ? undefined : (lease !== null && typeof lease === "object" ? leaseOf.get(lease) : undefined);
            if (lease !== undefined && (!given || given.ended)) throw new HouseholdError(`plugin ${entry.label}: that renewal's lease has ended (or is not one of its own)`);
            const caller = this.calls.getStore();
            if (given && given.record !== caller) throw new HouseholdError(`plugin ${entry.label}: a renewal's lease is for the code of the call that took it`);
            if (given && given.vms.size && !given.vms.has(vm)) throw new HouseholdError(`plugin ${entry.label}: a renewal's lease is for the sign-in VM it was first used on`);
            if (given && !given.vms.size && purpose !== "renew") throw new HouseholdError(`plugin ${entry.label}: a renewal's lease is for a renewal VM`);
            // A command on a VM under an open lease runs under it (a read-back: its guard and signal kept, on or off), and
            // only for that renewal's own code; after step 1 nothing else runs on its VMs.
            const bound = [...gen.leases].find((each) => each.vms.has(vm));
            // One VM, one lease: a VM another lease is bound to takes no command under this one (nor this one binds to it).
            if (given && bound && bound !== given) throw new HouseholdError(`plugin ${entry.label}: this sign-in VM is under another renewal's lease`);
            if (!given && bound && bound.record !== caller) throw new HouseholdError(`plugin ${entry.label}: this sign-in VM is under another call's renewal`);
            const open = given ?? bound;
            if (gen.alive) live();
            else if (gen.finished || !open) throw off();
            if (open && !this.leaseLive(entry, gen, open)) throw new HouseholdError(`plugin ${entry.label}: that renewal's lease has ended`);
            if (!Array.isArray(command) || !command.length || command.length > 64 || !command.every((part) => typeof part === "string" && part.length <= 4096)) throw new HouseholdError(`plugin ${entry.label}: a sign-in VM's command is a list of at most 64 parts of text`);
            if (stdin !== undefined && (typeof stdin !== "string" || Buffer.byteLength(stdin, "utf8") > UTILITY_OUTPUT_MAX)) throw new HouseholdError(`plugin ${entry.label}: a sign-in VM's stdin is text of at most 64 KiB`);
            // Bounded by the VM's own lifetime (a device sign-in's login waits up to 16 minutes in its 20-minute VM: P6.9).
            const ms = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) ? Math.min(Math.max(timeoutMs, 1000), UTILITY_LIFETIME_MS[purpose]) : undefined;
            if (gen.finished) throw off();
            // A sign-in store's lease (p68-design.md §3.3, M3): its own guard. An exchange lease's first command is its
            // exchange (`dispatch`), checked at spawn and dispatched once; a verify lease runs only the status check. A
            // renewal VM of a source whose sign-ins core stores runs nothing outside such a lease.
            const dispatch = options !== null && typeof options === "object" && (options as { dispatch?: unknown }).dispatch === true;
            const token = given ? (lease as object) : open?.token;
            const guard = token && this.deps.signinStores ? this.deps.signinStores.execGuard(token, [...command], dispatch, () => gen.alive, stdin) : undefined;
            if (guard && "refused" in guard) throw new HouseholdError(`plugin ${entry.label}: ${guard.refused}`);
            if (dispatch && !guard) throw new HouseholdError(`plugin ${entry.label}: only a sign-in store's lease dispatches an exchange`);
            if (purpose === "renew" && !guard && this.signinFactsOf(entry, source)) throw new HouseholdError(`plugin ${entry.label}: its renewal VM runs commands under its key's lease only`);
            // And its sign-in VM only for its sign-in flow's own code (m2): never a renewal's, never another continuation's.
            if (purpose === "signin" && this.signinFactsOf(entry, source) && !this.signinCalls.has(this.calls.getStore() as CallRecord)) throw new HouseholdError(`plugin ${entry.label}: its sign-in VM runs commands for its sign-in only`);
            // What a plugin is told of a command: whether it went well and what it printed (bounded), and whether it ran.
            const told = (ran: Promise<{ ok: boolean; output: string; unrun?: true }>) => ran.then(({ ok, output, unrun }) => {
              try { guard?.settle(unrun === true); } catch { /* the slot is the store's */ }
              return { ok, output, ...(unrun ? { unrun } : {}) };
            });
            if (!open) return told(vm.exec([...command], stdin, ms));
            const binding = !open.vms.size;
            open.vms.add(vm);
            // The last unbound lease bound after step 1: step 4 again (what it no longer keeps closes).
            if (binding && !gen.alive && ![...gen.leases].some((each) => each.vms.size === 0)) { try { activation.stepFour?.(); } catch { /* closed at its finish */ } }
            // Repeatable checks first; the store's final transition last, at spawn (`still` may be asked more than once).
            const held = () => !gen.finished && this.leaseLive(entry, gen, open);
            // An exchange its caller gave up before the spawn (no keeper needs it any more, M2) is never dispatched.
            const wanted = dispatch && options !== null && typeof options === "object" && (options as { signal?: unknown }).signal instanceof AbortSignal ? (options as { signal: AbortSignal }).signal : undefined;
            let spawned = false;
            const willing = () => spawned || !wanted?.aborted;
            const still = () => { const ok = held() && willing() && (guard ? guard.still() : true); if (ok) spawned = true; return ok; };
            return told(vm.exec([...command], stdin, ms, { precheck: () => held() && willing() && (guard ? guard.precheck() : true), still, signal: open.signal }));
          },
          close: () => vm.close(),
        });
      },
    });
  }

  /**
   * `ctx.inbox` (registry grant `inbox-delivery`, p5-design.md §3.7 c): core's seam, the consumer's side (`HouseInboxes`'
   * consumer). Envelopes only; a check of an inbox admitted by core (its work run as the plugin's code, its signal cut at
   * the run's finish), and within it a poll, a save of its state for its incarnation, a post or a delivery after core's
   * checks, which set the sender, its trust, the relay and the frame. Every member that acts (check, poll, save, lease,
   * post, deliver) refuses from its end on (disable step 1, M4), drained call or not: an event polled before the end
   * stays the plugin's, pending, never delivered after it; and at its finish core lets its checks go (`ended`).
   */
  private inboxConsumer(entry: Entry, gen: Generation, live: () => void, strict: () => void): PluginInboxes {
    const seam = this.deps.inboxes!;
    const off = () => new HouseholdError(offWords(entry.label));
    const name = (value: unknown, what: string) => {
      if (typeof value !== "string" || value.length === 0 || value.length > 200) throw new HouseholdError(`plugin ${entry.label}: ${what} is a name`);
      return value;
    };
    // An event's id goes into core's refs (`house-inbox:<inbox>:<id>:<bot>`): one word, no colon, so no id of the
    // consumer's can stand for another event's ref or another bot's delivery.
    const refShaped = (item: unknown) => {
      const id = item && typeof item === "object" ? (item as { id?: unknown }).id : undefined;
      if (typeof id !== "string" || !/^[A-Za-z0-9._~-]{1,256}$/.test(id)) throw new HouseholdError(`plugin ${entry.label}: an inbox event's id is one word of letters, digits and . _ ~ - (no colon), at most 256 characters`);
      return item;
    };
    // What a post or a delivery is of: its incarnation (a whole number), and the mode the event was received under.
    const optionsOf = (options: unknown): InboxDeliveryOptions => {
      const generation = options && typeof options === "object" ? (options as { generation?: unknown }).generation : undefined;
      const delivery = options && typeof options === "object" ? (options as { delivery?: unknown }).delivery : undefined;
      if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) throw new HouseholdError(`plugin ${entry.label}: a post or a delivery names its inbox's incarnation (its check's generation)`);
      if (delivery !== undefined && delivery !== "announce" && delivery !== "silent") throw new HouseholdError(`plugin ${entry.label}: an inbox event's delivery is announce or silent`);
      return { generation, ...(delivery === undefined ? {} : { delivery }) };
    };
    // Its own signal and its run's: a poll under way is cut when its run finishes (the drain's end).
    const signalOf = (signal: unknown) => (signal instanceof AbortSignal ? AbortSignal.any([signal, gen.controller.signal]) : gen.controller.signal);
    // The leases it took (a messenger bot's lock for an inbox): every one let go at its run's finish (disable, failure),
    // whether or not it let go itself; one granted after that is let go at once.
    const held = new Set<() => void>();
    gen.onFinish(() => {
      for (const release of [...held]) release();
      held.clear();
      // Its checks are core's to let go now: an owner's edit waiting for one goes on, whatever its code still does.
      try { seam.ended(); } catch { /* nothing more is admitted of it anyway */ }
    });
    const keep = (release: () => void) => {
      let done = false;
      const once = () => { if (done) return; done = true; held.delete(once); try { release(); } catch { /* let go */ } };
      held.add(once);
      return once;
    };
    return Object.freeze({
      houses: () => { live(); return seam.houses(); },
      list: (house: string) => { live(); return seam.list(name(house, "a workspace")); },
      audience: (house: string, inbox: string) => { live(); return seam.audience(name(house, "a workspace"), name(inbox, "an inbox")); },
      check: async <T>(house: string, inbox: string, work: (check: InboxCheck) => Promise<T>): Promise<T> => {
        strict();
        if (typeof work !== "function") throw new HouseholdError(`plugin ${entry.label}: a check is given its work`);
        // Its work runs as its code (its failure its own), its signal cut at the run's finish too.
        return await seam.check(name(house, "a workspace"), name(inbox, "an inbox"), (check) => {
          const signal = AbortSignal.any([check.signal, gen.controller.signal]);
          return this.call(entry.id, gen, "its inbox check", () => work(Object.freeze({ ...check, signal })));
        });
      },
      poll: async (house: string, inbox: string, cursor: string | undefined, signal: AbortSignal) => {
        if (!gen.alive) return this.park(off());
        if (cursor !== undefined && typeof cursor !== "string") throw new HouseholdError(`plugin ${entry.label}: a cursor is text`);
        // Its failure in words fit for the owner and the bots (masked; an address refused said without it): core's.
        const result = await seam.poll(name(house, "a workspace"), name(inbox, "an inbox"), cursor, signalOf(signal));
        // Its run ended while the read was under way (disable step 1): what came back is not handed over, so nothing of it
        // is recorded that its state can no longer keep; the next check reads it again (P5.6 review H3).
        if (!gen.alive) throw off();
        return result;
      },
      save: (house: string, inbox: string, generation: number, state: string) => {
        strict();
        if (typeof generation !== "number" || !Number.isSafeInteger(generation)) throw new HouseholdError(`plugin ${entry.label}: a state is saved for its inbox's incarnation (its check's generation)`);
        if (typeof state !== "string") throw new HouseholdError(`plugin ${entry.label}: an inbox's state is text (JSON)`);
        return seam.save(name(house, "a workspace"), name(inbox, "an inbox"), generation, state);
      },
      lease: (house: string, inbox: string, signal: AbortSignal, waiting: (holder: string) => void) => {
        strict();
        const told = (holder: string) => { if (!gen.alive || typeof waiting !== "function") return; try { this.call(entry.id, gen, "its wait for an inbox's lease", () => waiting(holder)); } catch { /* its own failure: said by the call */ } };
        const taking = seam.lease(name(house, "a workspace"), name(inbox, "an inbox"), signalOf(signal), told);
        if (taking === null) return null;
        return taking.then((release) => {
          if (!release) return undefined;
          if (gen.finished) { try { release(); } catch { /* let go */ } return undefined; }
          return keep(release);
        });
      },
      post: async (house: string, inbox: string, item: unknown, options: unknown) => { strict(); await seam.post(name(house, "a workspace"), name(inbox, "an inbox"), refShaped(item), optionsOf(options)); },
      deliver: (house: string, inbox: string, bot: string, item: unknown, receivedAt: string | undefined, options: unknown) => { strict(); seam.deliver(name(house, "a workspace"), name(inbox, "an inbox"), name(bot, "a bot"), refShaped(item), receivedAt, optionsOf(options)); },
    }) as PluginInboxes;
  }

  /**
   * Its inbox source kinds as core's seam calls them (p5-design.md §3.7 b): each member a call into its code under this
   * generation (refused once it has ended, its failure its own), its signal cut at the run's finish. The draft a test
   * classified rides in the call's record, for its `fetchOwned` only.
   */
  private inboxProvidersOf(entry: Entry, activation: Activation, sources: readonly InboxSourceContribution[]): Map<string, InboxSourceProvider> {
    const { gen } = activation;
    // Where each kind's credentials are, kept past its run: what redaction reads of an inbox of it while it is off.
    for (const described of entry.described?.inboxSources ?? []) this.knownInboxKinds.set(described.kind, { credentials: [...described.credentials], ...(described.messengerBot ? { messengerBot: described.messengerBot } : {}), ...(described.destination ? { destination: { ...described.destination } } : {}) });
    const signalOf = (signal: AbortSignal) => AbortSignal.any([signal, gen.controller.signal]);
    return new Map(sources.flatMap((source): [string, InboxSourceProvider][] => {
      const described = entry.described?.inboxSources?.find((each) => each.kind === source.kind);
      if (!described) return [];
      const { test, lease } = source;
      return [[source.kind, {
        owner: entry.id,
        described,
        // Its inbox's own destination rides in the call's record: its fetchOwned reaches that record's targets alone.
        poll: (fields, cursor, initial, signal, title, scope, _get, owned) => this.call(entry.id, gen, `its inbox source ${source.kind}'s poll`, () => source.poll(fields, cursor, initial, signalOf(signal), title, scope), { record: (record) => { record.ownedInbox = owned ?? (() => []); record.callSignal = signal; } }),
        // The draft rides in the call's record while the call runs, and goes when its signal aborts too: a test that
        // never settles (its owner's request answered, too long) reaches the draft no more.
        // A test reaches its draft's classification alone: never a saved inbox's record of the same origin (H2).
        ...(test ? { test: (fields, signal, title, _get, draft) => this.call(entry.id, gen, `its inbox source ${source.kind}'s test`, () => test(fields, signalOf(signal), title), { record: (record) => {
          record.ownedInbox = () => [];
          record.callSignal = signal;
          if (!draft) return;
          record.ownedDraft = draft;
          const drop = () => { delete record.ownedDraft; };
          if (signal.aborted) drop(); else signal.addEventListener("abort", drop, { once: true });
        } }) } : {}),
        ...(lease ? {
          lease: (fields, signal, waiting, inbox) => {
            // The bot this inbox reads, as core tells it (its kind's bot field, by its plugin's platform's `botOf`): the one
            // bot its `holdBot` may take from this call, as an inbox's reader, named in core's words (P5.7).
            const bot = this.inboxBotOf(entry, gen, described, fields);
            // A kind that names a bot it can't tell: no lock can be taken for it, so it is not read (review m2).
            if (described.messengerBot !== undefined && bot === undefined) throw new HouseholdError("this inbox's bot can't be told from its source: it is not read");
            const words = inbox ? `workspace ${inbox.house}'s inbox ${inbox.name}` : "an inbox";
            // A lease waits for its bot as long as it takes: it holds no disable up (its lock goes at the drain's end).
            const taking = this.call(entry.id, gen, `its inbox source ${source.kind}'s lease`, () => lease(fields, signalOf(signal), (holder: string) => { try { waiting(String(holder).slice(0, 200)); } catch { /* the consumer's own */ } }), { drains: false, ...(bot === undefined ? {} : { record: (record: CallRecord) => { record.inboxLease = { bot, words: () => words }; } }) });
            if (taking === null || taking === undefined) return null;
            // Its letting go, as its code: once its run has ended its locks are let go by the host anyway (P4 §4.9).
            return Promise.resolve(taking).then((release) => (typeof release === "function" ? () => { try { this.call(entry.id, gen, `its inbox source ${source.kind}'s release`, () => release()); } catch { /* let go at its run's end */ } } : undefined));
          },
        } : {}),
      }]];
    }));
  }

  /**
   * The bot an inbox of `described`'s kind reads (`<platform>:<bot>`), as core keys its channels': its described bot field
   * (`messengerBot`) by the plugin's one platform's `botOf` (its code, wrapped). Undefined when its kind names no bot,
   * the plugin has not one platform, or it can't tell.
   */
  private inboxBotOf(entry: Entry, gen: Generation, described: DescribedInboxSource, fields: Record<string, unknown>): string | undefined {
    const platforms = entry.manifest?.provides.platforms ?? [];
    const credential = described.messengerBot === undefined ? undefined : fields[described.messengerBot];
    if (platforms.length !== 1 || typeof credential !== "string") return undefined;
    const spec = entry.described?.messenger?.platforms.find((each) => each.platform === platforms[0]);
    if (!spec?.botOf) return undefined;
    let bot: unknown;
    try { bot = this.call(entry.id, gen, "its platform's botOf", () => spec.botOf!(credential)); } catch { return undefined; }
    return typeof bot === "string" && bot !== "" ? `${platforms[0]}:${bot}` : undefined;
  }

  /**
   * The inbox source kinds of the plugins on now, by kind (core's seam's `plugins`): a plugin's from the moment it counts
   * as on until its run ends (disable step 1, or its failure): from then on its kinds are unavailable and never called.
   */
  /**
   * Where an inbox kind's credentials are (`InboxSecretPaths`), for redaction: its provider's description while it is
   * on, the last one known since Household started while it is off; none for a kind never described here.
   */
  inboxSecretPaths(kind: string): InboxSecretPaths | undefined {
    return this.inboxProviders().get(kind)?.described ?? this.knownInboxKinds.get(kind);
  }

  inboxProviders(): ReadonlyMap<string, InboxSourceProvider> {
    const out = new Map<string, InboxSourceProvider>();
    for (const entry of this.sorted()) {
      const activation = entry.activation;
      if (!activation?.inboxProviders || !activation.gen.alive || (entry.state !== "active" && entry.state !== "degraded")) continue;
      for (const [kind, provider] of activation.inboxProviders) if (!out.has(kind)) out.set(kind, provider);
    }
    return out;
  }

  /**
   * `ctx.process` (grant `process`, p5-design.md §3.8): its manifest's programs, run through core (app/plugin-processes.ts).
   * Let through as a new request is (§2.6): live, or from a call still draining until the drain deadline; any other parks.
   * Never under `activate` or `turns.afterDrain` (their records, which their continuations carry): a program belongs to a
   * call, a timer or a route (the boot-loop lesson). Each child is tracked in the activation: killed at its finish (the
   * drain's end, a failure, Household's stop) and waited for as it lets go. What it starts counts in the call's ledger.
   */
  private processOf(entry: Entry, activation: Activation): PluginProcess {
    const NOT_READING = "a program reaches an inbox's address only while it reads that inbox (its kind's poll or test)";
    const { gen } = activation;
    const processes = this.deps.processes!;
    const programs = entry.manifest!.processes ?? [];
    const connectors = new Set(entry.manifest!.provides.connectors ?? []);
    const run: PluginProcess["run"] = (id, options) => {
      if (!this.admits(entry, gen, "net")) return this.park(new HouseholdError(offWords(entry.label)));
      // python3 installed since Household started: found by this run, and the plugin works fully again, no restart.
      if (entry.state === "degraded" && entry.reason === NO_PYTHON && processes.resolvePython()) { entry.state = "active"; delete entry.reason; }
      const record = this.calls.getStore();
      if (record && activation.starting.has(record)) return Promise.reject(new HouseholdError("a program runs for a call, a timer or a route, never as the plugin is turned on (activate)"));
      // The call it runs for, when it is this generation's own: what binds the inbox it may reach (P5.9).
      const own = record?.plugin === entry.id && record.generation === gen.id ? record : undefined;
      const given: unknown = options && typeof options === "object" ? (options as { destinations?: unknown }).destinations : undefined;
      const named: readonly unknown[] = Array.isArray(given) ? given : [];
      const readsInbox = named.some((each) => each && typeof each === "object" && (each as { resource?: unknown }).resource === BOUND_INBOX);
      // The call that authorized it: the inbox source's own poll or test, also for a timer it scheduled (`boundBy`).
      const origin = own ? (own.boundBy ?? own) : undefined;
      const bindingOf = (asked: boolean): { target: OwnedTarget } | { refused: string } => {
        if (!own || !origin) return { refused: NOT_READING };
        const draft = !origin.settled ? origin.ownedDraft : undefined;
        if (!draft && !own.ownedInbox) return { refused: NOT_READING };
        // Over once the authorizing call settled or core gave it up; as it is asked, also once its own call settled (a
        // continuation it left running after its timer's callback returned).
        if (origin.settled || origin.callSignal?.aborted || (asked && own.settled)) return { refused: "the inbox read this program was for is over" };
        const targets = draft ?? own.ownedInbox!();
        if (targets.length !== 1) return { refused: "the inbox it reads is not one to read now (paused, changed or removed)" };
        return { target: targets[0]! };
      };
      // Bound to that call's lifetime: its settling or its own signal stops the run's waits, its screen and its spawn.
      const lifetime = readsInbox ? inboxCallLifetime(own) : undefined;
      const started = processes.run({
        plugin: entry.id, id, options,
        program: typeof id === "string" ? programs.find((each) => each.id === id) : undefined,
        script: typeof id === "string" ? activation.scripts.get(id) : undefined,
        // The inbox its call reads, as `fetchOwned` reaches one (P5.6 review H2, re-check 2): a test's draft while its call
        // runs; a poll's own inbox as it stands now (none once it is paused, changed or removed), and nothing once that
        // call settled. A timer the call scheduled counts with it (`boundBy`: the originating call), a test's draft too.
        // Checked as the run is asked, and again just before it starts (after its waits for a slot): the same call still
        // live, its inbox still the one to read at the same host and port. Outside an inbox source's call, none.
        inbox: (): BoundInbox => {
          const first = bindingOf(true);
          if ("refused" in first) return first;
          const { host, port } = first.target;
          return {
            host, port,
            screen: async () => {
              const again = bindingOf(false);
              if ("refused" in again) return { refused: again.refused, unbound: true as const };
              if (again.target.host !== host || again.target.port !== port) return { refused: "the inbox it reads changed meanwhile", unbound: true as const };
              return again.target.screen();
            },
          };
        },
        // Its own only (n7, T28): a connection of a connector kind it provides, in a workspace there is. An inbox is
        // reached only as the one its call reads (`inbox` above), never by a resource.
        owns: (resource) => {
          // plugin-ids: a destination's resource kind (core's owner destinations), not the plugin `inbox`
          const words = `the destination ${resource.kind === "inbox" ? `inbox ${resource.house}/${resource.name}` : `${resource.connector} connection ${resource.house}/${resource.connection}`} is not one of plugin ${entry.label}'s`;
          if (resource.kind !== "connector" || !connectors.has(resource.connector)) return words;
          return this.deps.houses().some((house) => house.name === resource.house) ? undefined : words;
        },
        signal: lifetime ? AbortSignal.any([gen.controller.signal, lifetime]) : gen.controller.signal,
        ...(lifetime ? { bound: true } : {}),
        started: (exited) => {
          const child = exited.then(() => undefined, () => undefined);
          activation.children.add(child);
          void child.then(() => activation.children.delete(child));
        },
        dispatched: () => { if (record?.plugin === entry.id && record.generation === gen.id) record.ledger.dispatched++; },
      });
      // python3 found gone by this run: degraded with why, as at its activation without one (a later run that finds one
      // makes it work fully again, above).
      const running = started.catch((error: unknown) => {
        if (error instanceof HouseholdError && error.message === NO_PYTHON && !processes.python) this.degrade(entry, NO_PYTHON);
        throw error;
      });
      if (!readsInbox) return running;
      // The inbox's address refused by its screen: in the owner's words, naming its host (its page shows them), as
      // `fetchOwned` says it, so what a check tells bots of it is core's (`HouseInboxes`), never these words.
      return running.catch((error: unknown) => {
        if (!(error instanceof ProcessDestinationRefused)) throw error;
        let words: string;
        try { words = this.redact(error.message); } catch { words = "could not reach an address"; }
        throw new OwnedRequestError(`plugin ${entry.label} ${words}`, !error.transient, words);
      });
    };
    return Object.freeze({ run });
  }

  /**
   * `ctx.messenger` (grant `messenger`, p4-design.md §4.9): the bot lock, keyed `<platform>:<bot>` by core with the
   * plugin's registered platform (its only one, or the platform of one of its own kinds it names), never one it says
   * otherwise, so no plugin reaches another messenger's bots (H1). What the plugin gives (its reader's words and `stop`,
   * `waiting`) runs as its code, checked; every lock it holds is let go at its drain's end.
   */
  // Core keys bots from the live registry's platforms (`PlatformSpec.botOf`, wrapped): `WrittenBots` (so `takeBot` is
  // refused a bot the config as written gives a channel or an inbox), the one-bot-one-workspace rule and the chat watches.
  // `holdBot` takes only a bot one of the channels its messenger was asked to open runs on (`toldBots`).
  private messengerLocks(entry: Entry, gen: Generation, strict: () => void): PluginMessenger {
    const held = new Set<() => void>();
    // At the drain's end: every lock it holds let go, and the bots its channels were told of forgotten (a next activation
    // holds only those its own reconcile is told of).
    // A lock is let go only once the requests the generation dispatched have settled (their transport let them go): one
    // that ends at once (a failure) keeps, host-owned, the bots it read until its reads are over, so a quick recovery, or
    // another reader of the bot, waits for them in the background and never reads beside them (re-check M1). Bounded by
    // the longest a request may take.
    gen.onFinish(() => {
      const releases = [...held];
      held.clear();
      entry.toldBots = undefined;
      void this.finishedAndSettled(gen).then(() => { for (const release of releases) release(); });
    });
    const keyOf = (bot: PluginBot): string => {
      const platforms = entry.manifest?.provides.platforms ?? [];
      const id = typeof bot === "string" ? bot : bot && typeof bot === "object" ? (bot as { id?: unknown }).id : undefined;
      if (typeof id !== "string" || !/^[^\s\p{Cc}\p{Cf}]{1,128}$/u.test(id)) throw new HouseholdError("a bot is named by its id: one word of at most 128 printable characters");
      let platform: string | undefined;
      if (typeof bot === "string") {
        if (platforms.length !== 1) throw new HouseholdError("a plugin with several platforms names a bot with one of its own kinds ({ id, kind })");
        platform = platforms[0];
      } else {
        const kind = (bot as { kind?: unknown }).kind;
        platform = entry.described?.messenger?.kinds.find((each) => each.spec.kind === kind)?.spec.platform;
        if (typeof kind !== "string" || platform === undefined || !platforms.includes(platform)) throw new HouseholdError("a bot is named with one of the plugin's own kinds of channel");
      }
      return `${platform}:${id}`;
    };
    // Its words as the owner reads them: one short line, else Household's own.
    const fallback = `a channel of plugin ${entry.label}`;
    const wordsOf = (reader: PluginBotReader) => () => {
      if (!gen.alive) return fallback;
      try {
        const words: unknown = this.call(entry.id, gen, "its bot reader's words", () => reader.words());
        const line = typeof words === "string" ? sanitizeDescription(words, 200) : "";
        return line || fallback;
      } catch { return fallback; }
    };
    const told = (fn: unknown, what: string) => (text: string) => {
      if (typeof fn !== "function" || !gen.alive) return;
      try { this.call(entry.id, gen, what, () => (fn as (text: string) => unknown)(text)); } catch { /* its own failure: said by the call */ }
    };
    // What the plugin is handed to let a lock go: honoured while its generation lives (a channel or inbox it stops, once
    // its last read has settled, as the contract says). From its end on (step 1), the host's own release at its finish,
    // once the requests it dispatched have settled (or the cap), is the one that counts: a reader it stops then lets go
    // of nothing, so a cancelled read still on the way never meets the bot's next reader (P5.7 merge check, M1).
    const keep = (release: () => void) => {
      let done = false;
      const once = () => { if (done) return; done = true; held.delete(once); release(); };
      held.add(once);
      return () => { if (gen.alive) once(); };
    };
    return Object.freeze({
      holdBot: async (bot: PluginBot, reader: PluginBotReader, signal: AbortSignal, waiting?: (holder: string) => void) => {
        strict();
        const key = keyOf(bot);
        if (typeof reader?.words !== "function") throw new HouseholdError("a bot's reader says who it is (words())");
        // From an inbox source's `lease` (its call under way, this generation's): only that inbox's own bot, as core keys
        // it, held as an inbox's reader in core's words; never another bot from there (P5.7).
        const record = this.calls.getStore();
        // A timer of the lease's (`ctx.timers`, nested too) carries it, for as long as the lease's own call runs (M3).
        const lease = record?.plugin === entry.id && record.generation === gen.id && !record.settled && record.boundBy?.settled !== true ? record.inboxLease : undefined;
        if (record?.plugin === entry.id && record.inboxLease && !lease) throw new HouseholdError("an inbox's lease takes its bot while its call runs");
        if (lease && lease.bot !== key) throw new HouseholdError("an inbox's lease holds the bot its inbox reads, and no other");
        // Else its bot is one a channel it was asked to open names (its credential's `botOf`): never another bot, a
        // plugin's or core's, read for good under its name.
        if (!lease && !entry.toldBots?.has(key)) throw new HouseholdError("a bot is held for good only for a channel the plugin was asked to open: this bot is none of its channels'");
        const stopped = AbortSignal.any([signal, gen.controller.signal]);
        if (!this.deps.reservations) return stopped.aborted ? undefined : keep(() => {});
        // plugin-ids: a kind of reader of a messenger bot (an inbox's lease), not the plugin `inbox`
        const as: LongReader = lease ? { kind: "inbox", words: lease.words } : { kind: "channel", words: wordsOf(reader) };
        const release = await this.deps.reservations.hold(key, as, stopped, waiting === undefined ? undefined : told(waiting, "its wait for a bot"));
        if (!release) return undefined;
        // Granted as it ended: let go at once, nothing of it reads any more.
        if (gen.finished) { release(); return undefined; }
        return keep(release);
      },
      takeBot: async (bot: PluginBot, reader: PluginShortReader, signal: AbortSignal) => {
        strict();
        const key = keyOf(bot);
        if ((reader?.kind !== "setup" && reader?.kind !== "watch") || typeof reader.stop !== "function") throw new HouseholdError("a reader for a while is a setup's or a watch's, with stop()");
        if (signal.aborted) throw new HouseholdError("stopped before it took the bot");
        if (!this.deps.reservations) return keep(() => {});
        const release = await this.deps.reservations.take(key, { kind: reader.kind, stop: told(reader.stop.bind(reader), "its reader's stop") });
        if (gen.finished) { release(); throw new HouseholdError(offWords(entry.label)); }
        return keep(release);
      },
    });
  }

  /**
   * Resolves once `gen` has finished and the requests it dispatched have settled (their transport let them go), or at
   * the cap (`NET_TIMEOUT_MAX_MS`) after its finish: when the bots its readers held may go (its own locks, and a list of
   * chats core holds a bot for while it read).
   */
  private finishedAndSettled(gen: Generation): Promise<void> {
    return new Promise<void>((resolve) => {
      // Looked at once every finisher has run (a microtask after them, whichever of them called this): `ctx.net`'s own
      // closes the bodies still open then. Nothing is admitted after the finish, so none left means none to come.
      gen.onFinish(() => queueMicrotask(() => {
        if (gen.dispatching === 0) return resolve();
        let bound: ReturnType<typeof setTimeout> | undefined;
        const capped = new Promise<void>((done) => { bound = setTimeout(done, NET_TIMEOUT_MAX_MS); bound.unref?.(); });
        void Promise.race([gen.requestsSettled(), capped]).then(() => { clearTimeout(bound); resolve(); });
      }));
    });
  }

  /**
   * `ctx.connectors` (grant `connector`, p4-design.md §3.2): a connection of one of its own kinds gone or renamed, told to
   * core's frame. Both only narrow or rename; nothing here creates or moves a binding (those come from flows core began).
   */
  private connectorEvents(entry: Entry, live: () => void): PluginConnectors {
    const own = (kind: unknown) => {
      if (typeof kind !== "string" || !(entry.manifest?.provides.connectors ?? []).includes(kind)) throw new HouseholdError(`plugin ${entry.label} may tell only of its own connector kinds`);
      return kind;
    };
    const text = (value: unknown, what: string, max = 500) => {
      if (typeof value !== "string" || value.length === 0 || value.length > max) throw new HouseholdError(`plugin ${entry.label}: ${what} is text of at most ${max} characters`);
      return value;
    };
    return Object.freeze({
      removed: (house: string, kind: string, connection: string, how?: "disconnected" | "reconnected") => {
        live();
        this.deps.connectors?.removed(entry.id, text(house, "a workspace", 100), own(kind), text(connection, "a connection", 200), how === "reconnected" ? "reconnected" : "disconnected");
      },
      relabel: (house: string, kind: string, connection: string, account: string) => {
        live();
        this.deps.connectors?.relabel(entry.id, text(house, "a workspace", 100), own(kind), text(connection, "a connection", 200), sanitizeDescription(text(account, "an account", 500), 200));
      },
    });
  }

  /**
   * `ctx.hostEnv`: the values of the daemon's environment variables the manifest names (`household.hostEnv`) that are
   * set, as the composition root read them once; each one marked for redaction.
   */
  private hostEnvOf(entry: Entry, names: readonly string[]): Readonly<Record<string, string>> {
    const values: Record<string, string> = {};
    for (const name of names) {
      const value = this.deps.hostEnv?.[name];
      if (typeof value !== "string") continue;
      values[name] = value;
      this.slotsOf(entry.id).pin(name, value);
    }
    return Object.freeze(values);
  }

  /**
   * `ctx.timers.sleep` (§2.5, §2.6): resolves after `ms` (as a timer may wait it), rejects when `signal` aborts or the
   * generation finishes (its signal fires at the drain's end). After its end, a call that is not draining is refused
   * and parks (`park`).
   */
  private sleep(entry: Entry, gen: Generation, ms: number, signal?: AbortSignal): Promise<void> {
    const off = new HouseholdError(offWords(entry.label));
    if (!this.admits(entry, gen, "sleep")) return this.park(off);
    return new Promise<void>((resolve, reject) => {
      const done = () => { signal?.removeEventListener("abort", abort); gen.controller.signal.removeEventListener("abort", abort); };
      const timer = setTimeout(() => { done(); resolve(); }, timerMs(Number(ms)));
      timer.unref?.();
      const abort = () => { clearTimeout(timer); done(); reject(signal?.aborted ? signal.reason : off); };
      if (signal?.aborted || gen.finished) { abort(); return; }
      signal?.addEventListener("abort", abort, { once: true });
      gen.controller.signal.addEventListener("abort", abort, { once: true });
    });
  }

  /** `ctx.net`: `listen` with the grant `listen`, `fetch` and `socket` with the grant `outbound` (app/plugin-net.ts). */
  private netOf(entry: Entry, activation: Activation, live: () => void): PluginNet {
    const { gen } = activation;
    const manifest = entry.manifest!;
    const net: PluginNet = {};
    if (manifest.grants.includes("listen")) {
      net.listen = (bind: string, port: number, fetch: (request: Request, connection: PluginConnection) => Promise<Response>, options?: ListenOptions) => { live(); return this.listen(entry, activation, bind, port, fetch, options); };
    }
    if (manifest.grants.includes("outbound")) {
      let ledger = this.ledgers.get(entry.id);
      if (!ledger) this.ledgers.set(entry.id, ledger = { dispatched: 0, refused: 0 });
      const outbound = pluginNet({
        label: entry.label,
        entries: manifest.outbound ?? [],
        alive: () => gen.alive,
        // A new request after the end: from a call still draining, until the drain deadline; any other parks (§2.6).
        admit: () => this.admits(entry, gen, "net"),
        park: (error) => this.park(error),
        // What it dispatched, counted for the call it runs under too (the outcome rules' ledger, §2.2 step 8).
        dispatched: () => { const record = this.calls.getStore(); if (record?.plugin === entry.id && record.generation === gen.id) record.ledger.dispatched++; },
        inFlight: (settling) => gen.track(settling),
        // Everything still open closes at the drain's end (its finish, step 6), not at its end.
        onEnd: (fn) => gen.onFinish(fn),
        offWords: () => offWords(entry.label),
        redact: (text) => this.redact(text),
        enter: (what, fn) => {
          if (!gen.alive) return;
          try { this.call(entry.id, gen, what, fn); } catch { /* its failure is logged with a ref by `call`; the socket goes on */ }
        },
        ledger,
      }, this.outbound);
      net.fetch = outbound.fetch;
      net.socket = outbound.socket;
    }
    if (manifest.grants.includes("owner-outbound") && this.deps.inboxes) {
      let ledger = this.ledgers.get(entry.id);
      if (!ledger) this.ledgers.set(entry.id, ledger = { dispatched: 0, refused: 0 });
      const counts = ledger;
      const seam = this.deps.inboxes;
      const kinds = manifest.provides.inboxSources ?? [];
      // Owner destinations (p5-design.md §3.6): only the addresses the owner typed into enabled inboxes of its own kinds,
      // in running workspaces, by the class fixed at their save; and, during a test's call, that draft's alone.
      net.fetchOwned = async (url: string | URL, init?: PluginFetchInit) => {
        if (!this.admits(entry, gen, "net")) return this.park(new HouseholdError(offWords(entry.label)));
        const record = this.calls.getStore();
        // A test's draft only while its call runs: a timer or continuation it started outlives the call, never the draft.
        const own = record?.plugin === entry.id && record.generation === gen.id ? record : undefined;
        // A test's draft alone during its call; an inbox's poll its own inbox's targets alone, as that inbox stands at this
        // request, and none once the call settled (P5.6 review H2, re-check); else (no inbox's call) every enabled inbox's
        // of its kinds. A call bound to an inbox never falls back to another's.
        // A test's draft is its call's, a timer that call scheduled reaching it while that call runs (`boundBy`).
        const origin = own ? (own.boundBy ?? own) : undefined;
        const draft = own && origin && !own.settled && !origin.settled ? origin.ownedDraft : undefined;
        const bound = own?.ownedInbox;
        // A timer's call carrying a poll's binding: over once that poll settled, as the poll's own continuations.
        const over = own !== undefined && (own.settled || own.boundBy?.settled === true);
        const targets = draft ?? (bound ? (over ? [] : bound()) : seam.ownedTargets(kinds));
        // Bound to the inbox source's call it is for (its originating poll or test): once that settles or core gives it up,
        // a request still screening or waiting is never sent (as a run of its program, `inboxCallLifetime`).
        const lifetime = inboxCallLifetime(own);
        const signal = AbortSignal.any([gen.controller.signal, ...(init?.signal instanceof AbortSignal ? [init.signal] : []), ...(lifetime ? [lifetime] : [])]);
        try {
          return await ownedFetch(this.outbound.dialer, targets, url, { ...init, signal }, {
            dispatched: () => { counts.dispatched++; if (record?.plugin === entry.id && record.generation === gen.id) record.ledger.dispatched++; },
            refused: () => { counts.refused++; },
          });
        } catch (error) {
          if (signal.aborted && !(error instanceof HouseholdError)) throw error;
          // In the owner's words, naming the host (an inbox's page shows them, without the plugin's name: `words`): refused
          // by Household (`refused: true`), or failed. What a check tells bots of either is core's (`HouseInboxes`).
          let words: string;
          try { words = this.redact(error instanceof Error ? error.message : "could not reach an address"); } catch { words = "could not reach an address"; }
          throw new OwnedRequestError(`plugin ${entry.label} ${words}`, error instanceof OwnedRefused, words);
        }
      };
    }
    return Object.freeze(net);
  }

  /**
   * `ctx.kv` (grant `storage`, p4-design.md §2.3): Household's key-value records, synchronous. `get`, `set` and `delete`
   * reach keys under `p.<id>.` (ids have no dots: no id's keys start another's) and the exact keys and prefixes its
   * legacy grant names; `list` only a prefix inside its own or a granted prefix, so an exact key granted is never listed
   * with its neighbours. Matching is literal. A connector list it was granted is stored only fail-closed (N1).
   */
  private kvOf(entry: Entry, gen: Generation): PluginKv {
    const kv = this.deps.kv!;
    const own = `p.${entry.id}.`;
    // After the end: a call still pending writes until 60 s after it; its own token stores (a `p.<id>.` key, a legacy
    // connector list) take a read or a write from any continuation for those 60 s (§2.6 b: a shared refresh promise's).
    // Refused, a call throws: a loop's catch then sleeps, which parks.
    const gate = (key: string) => {
      const refresh = key.startsWith(own) || this.deps.connectorLists?.has(key) === true;
      if (!this.admits(entry, gen, refresh ? "kv-refresh" : "kv")) throw new HouseholdError(offWords(entry.label));
    };
    const live = () => { if (!this.admits(entry, gen, "kv")) throw new HouseholdError(offWords(entry.label)); };
    const grant = this.legacyOf(entry)?.kv;
    const keys = new Set(grant?.keys ?? []);
    const prefixes = grant?.prefixes ?? [];
    const readOnly = grant?.readOnly ?? [];
    const shown = (text: string) => JSON.stringify(this.redact(text.slice(0, 80)));
    const refused = (words: string) => new HouseholdError(`plugin ${entry.label} ${words}`);
    const keyOf = (key: unknown): string => {
      if (typeof key !== "string" || !KV_KEY.test(key)) throw refused(`may use keys of 1 to ${KV_KEY_MAX} printable characters only`);
      if (!key.startsWith(own) && !keys.has(key) && !prefixes.some((prefix) => key.startsWith(prefix))) throw refused(`may not use the key ${shown(key)}: its keys start with ${own}`);
      return key;
    };
    // Read and listed, never written here: core writes them, bound to what owns each (an inbox's state to its incarnation).
    const writable = (name: string) => {
      if (readOnly.some((prefix) => name.startsWith(prefix))) throw refused(`may not write the key ${shown(name)} through ctx.kv: Household writes it${name.startsWith("house.inboxes.v1.") ? " (an inbox's state is saved through ctx.inbox.save, for its incarnation)" : ""}`);
      return name;
    };
    return Object.freeze({
      get: (key: string) => { const name = keyOf(key); gate(name); return kv.get(name); },
      set: (key: string, value: string) => {
        const name = writable(keyOf(key));
        gate(name);
        if (typeof value !== "string") throw refused("may store text only");
        if (Buffer.byteLength(value, "utf8") > KV_VALUE_MAX_BYTES) throw refused(`may store at most ${KV_VALUE_MAX_BYTES / 1024 / 1024} MiB under one key`);
        const shape = this.deps.connectorLists?.get(name);
        // A connector list an older Household reads: its connections' bots and access only fail-closed, with the mark.
        if (shape && connectorListProblem(shape, value) !== undefined) throw refused("tried to store a connection's bots or access; those are Household's");
        kv.set(name, value);
      },
      delete: (key: string) => { live(); kv.delete(writable(keyOf(key))); },
      list: (prefix: string) => {
        live();
        if (typeof prefix !== "string" || prefix.length > KV_KEY_MAX || !(prefix.startsWith(own) || prefixes.some((granted) => prefix.startsWith(granted)))) {
          throw refused(`may list keys under ${own} only${prefixes.length ? `, or under ${prefixes.join(", ")}` : ""}`);
        }
        const { rows, tooLarge } = kv.entriesWithPrefix(prefix, KV_LIST_MAX, KV_LIST_MAX_CHARS);
        if (tooLarge) throw refused(`can't list the keys under ${shown(prefix)} at once: they hold more than ${KV_LIST_MAX_CHARS / 1024 / 1024} MiB; list a narrower prefix`);
        return rows;
      },
    });
  }

  /**
   * What status and `house doctor` say before a downgrade (P5.4 re-review, M7): each plugin not on now whose tables from
   * before hold rows an older Household reads as still running (`LegacyGrant.unfinished`), one line each.
   */
  downgradeWarnings(): string[] {
    const storage = this.deps.storage;
    if (!storage) return [];
    return this.sorted().flatMap((entry) => {
      const unfinished = this.legacyOf(entry)?.unfinished;
      if (!unfinished || entry.activation?.gen.alive) return [];
      let count = 0;
      try { count = storage.countIn(unfinished.table, unfinished.column, unfinished.values); } catch { return []; }
      return count ? [`plugin ${entry.label} is off with ${count} unfinished run${count === 1 ? "" : "s"} in its records: turn ${entry.label} on before going back to an older release, which would take ${count === 1 ? "it" : "them"} as still running (\`house plugin enable ${entry.id}\`)`] : [];
    });
  }

  /** The live incarnation of `bot` of `house` (`null`: none), as the owner API binds a bot route's request to it (M6). */
  botIncarnation(house: string, bot: string): string | null {
    return this.deps.incarnationOf?.(house, bot) ?? null;
  }

  /** The household's timezone as applied now (UTC when the daemon gives none). */
  private timezoneNow(): string {
    try { return this.deps.timezone?.() ?? "UTC"; } catch { return "UTC"; }
  }

  /**
   * `ctx.household` (no grant, p5-design.md §3.4 Timezone): the household's timezone, and its listeners, told once per
   * change while this activation lives (`timezoneChanged`).
   */
  private householdOf(entry: Entry, activation: Activation, live: () => void, strict: () => void): PluginContext["household"] {
    activation.toldTimezone = this.timezoneNow();
    return Object.freeze({
      timezone: () => { live(); return this.timezoneNow(); },
      onTimezone: (listener: (timezone: string) => void) => {
        strict();
        if (typeof listener !== "function") throw new HouseholdError(`plugin ${entry.label}: ctx.household.onTimezone takes a function`);
        activation.timezoneListeners.push(listener);
      },
    });
  }

  /**
   * Household's adoption pass (P5.4 review, M4), at a reload after its deletions are cleared: each plugin on with a
   * `turns.adopt` whose registry table (`adoptFrom`) has rows without a target of a bot that has scheduled tasks now (a
   * bot put back in household.yaml, a dormant one revived) is called to take them over, under its generation and the
   * activation's time; `ctx.turns.adopt` works there. The rows a deletion left were deleted with it (`botRows`), so
   * those left are the name's own. One that throws makes only its plugin not work fully.
   */
  async adoptTargetless(): Promise<void> {
    for (const entry of this.sorted()) {
      const activation = entry.activation;
      const adopt = activation?.contributions.turns?.adopt;
      const from = this.registryOf(entry)?.adoptFrom;
      if (!activation?.gen.alive || !adopt || !from || !this.deps.turns) continue;
      let waiting = false;
      try { waiting = this.deps.turns.adoptable(from); } catch { continue; }
      if (!waiting) continue;
      try {
        await timed(Promise.resolve().then(() => this.call(entry.id, activation.gen, "turns.adopt", () => adopt(), { record: (record) => { activation.adopting = record; } })), this.timeout("activate"), "turns.adopt did not finish within its time");
      } catch (error) {
        if (activation.gen.alive) this.degrade(entry, error instanceof TimedOut ? `its turns.adopt did not finish within ${this.timeout("activate") / 1000} s` : reasonOf(error));
      } finally {
        delete activation.adopting;
      }
    }
  }

  /**
   * The household's timezone may have changed (a reload applied household.yaml): each plugin on whose listeners were told
   * (or which read) another one is told the new one, each listener under its generation; one that throws makes only its
   * plugin not work fully.
   */
  timezoneChanged(): void {
    const timezone = this.timezoneNow();
    for (const entry of this.sorted()) {
      const activation = entry.activation;
      if (!activation?.gen.alive || activation.toldTimezone === timezone) continue;
      activation.toldTimezone = timezone;
      for (const listener of activation.timezoneListeners) {
        try {
          const result: unknown = this.call(entry.id, activation.gen, "its timezone's listener", () => listener(timezone));
          if (result && typeof (result as { then?: unknown }).then === "function") (result as Promise<unknown>).then(undefined, (error: unknown) => { if (activation.gen.alive) this.degrade(entry, reasonOf(error)); });
        } catch (error) { this.degrade(entry, reasonOf(error)); }
      }
    }
  }

  /**
   * The origin of the scheduled turns `entry` starts: `cron`, when Household's registry gives it that one. No other
   * origin's messages are scheduled turns (an inbox's are deliveries, with their own seam).
   */
  private turnOriginOf(entry: Entry): "cron" | undefined {
    return this.registryOf(entry)?.origins?.includes("cron") ? "cron" : undefined;
  }

  /**
   * `ctx.turns` (registry grant `bot-turns`, p5-design.md §3.4, D7, M1, M4, M7): targets issued by core from a caller
   * handle or a route bot handle and checked by plugin, bot and live incarnation at every use; `adopt` inside
   * `turns.afterDrain` only; turns written and framed by core, admitted after commit; events after commit, at most once.
   * `target`, `adopt` and `schedule` refuse from the disable's first step (`strict`), whatever the drain allows; `ready`
   * and `status` (reads) and the listeners follow the drain.
   */
  private turnsOf(entry: Entry, activation: Activation, live: () => void, strict: () => void): PluginTurns {
    const turns = this.deps.turns!;
    const origin = this.turnOriginOf(entry)!;
    const { gen } = activation;
    const refused = (words: string) => new HouseholdError(`plugin ${entry.label}: ${words}`);
    const handed = (id: string): TurnTarget => {
      const target: TurnTarget = Object.freeze({ id });
      activation.targets.set(target, id);
      return target;
    };
    // A target core issued in this activation (by identity), or an id string; anything else (one shaped like a target,
    // one from an earlier activation) names none.
    const idOf = (given: unknown): string | undefined => typeof given === "string" ? given : given !== null && typeof given === "object" ? activation.targets.get(given) : undefined;
    const where = (given: unknown) => { const id = idOf(given); return id === undefined ? undefined : turns.resolve(entry.id, id); };
    return Object.freeze({
      target: (handle: ToolCaller | RouteBot): TurnTarget => {
        strict();
        // A bot's own call, or the owner's on its path: a sideworker or a scout run has no scheduled turns (`profile.crons`).
        const record = gen.handles.recordOf(handle);
        if (record?.kind === "caller" && record.caller.role !== "bot") throw refused(`a ${record.caller.role === "scout" ? "scout run" : record.caller.role} has no scheduled turns of its own`);
        const vouched = this.vouch(entry.id, handle, "bot");
        const { house, bot, botIncarnation } = vouched.kind === "caller" ? vouched.caller : vouched.bot;
        if (botIncarnation === undefined || !turns.hasTurns(house, bot)) throw refused(`bot ${bot} of workspace ${house} has no scheduled tasks`);
        return handed(turns.issue(entry.id, house, bot, botIncarnation));
      },
      adopt: (house: string, bot: string): TurnTarget | undefined => {
        strict();
        // Only from inside its afterDrain call (its own record, carried by its continuations): not activate, a tool, a
        // route, nor a timer that fires while an afterDrain that awaits is still running.
        const current = this.calls.getStore();
        const inside = (record: CallRecord | undefined) => !!record && current === record && !record.settled;
        if (!inside(activation.afterDrain) && !inside(activation.adopting)) throw refused("ctx.turns.adopt is only for turns.afterDrain, as it is turned on, and for turns.adopt, Household's adoption pass");
        const from = this.registryOf(entry)?.adoptFrom;
        if (!from) throw refused("Household's registry names no rows of it to take over");
        if (typeof house !== "string" || typeof bot !== "string") throw refused("ctx.turns.adopt takes a workspace's name and a bot's");
        const id = turns.adopt(entry.id, from, house, bot);
        if (id === undefined) return undefined;
        this.deps.log.info(`plugin ${entry.label}: the scheduled tasks of ${house}/${bot} are taken over (a turn target issued)`);
        return handed(id);
      },
      ready: (target: TurnTarget | string) => {
        live();
        const found = where(target);
        return found ? turns.ready(origin, found.house, found.bot) : "gone";
      },
      schedule: (target: TurnTarget | string, task: unknown) => {
        strict();
        const found = where(target);
        if (!found) throw refused("the bot this turn target was for is gone (deleted or made again since), or it is no target Household gave it");
        return turns.schedule(origin, found.house, found.bot, task);
      },
      status: (ids: readonly number[]) => {
        live();
        if (!Array.isArray(ids)) throw refused("ctx.turns.status takes a list of message ids");
        return turns.status(origin, ids);
      },
      paused: (handle: ToolCaller | RouteBot) => {
        live();
        // Only the workspace is read, from a handle core gave in this generation; no incarnation is checked (a bot
        // configured with none yet still has its tasks listed, re-review Opus 2). Any other: undefined.
        const record = gen.handles.recordOf(handle);
        const house = record?.kind === "caller" ? record.caller.house : record?.bot.house;
        if (house === undefined) return undefined;
        return this.originSwitchOn(origin, this.deps.houses().find((each) => each.name === house)) ? undefined : "switch" as const;
      },
      on: (listener: (event: TurnEvent) => void) => {
        strict();
        if (typeof listener !== "function") throw refused("ctx.turns.on takes a function");
        // Each event under its generation, never after it ended; a throw (or a failed promise) makes only it degraded.
        const stop = turns.on(origin, (event) => {
          if (!gen.alive) return;
          try {
            const result: unknown = this.call(entry.id, gen, "its turn events' listener", () => listener({ ...event }));
            if (result && typeof (result as { then?: unknown }).then === "function") (result as Promise<unknown>).then(undefined, (error: unknown) => { if (gen.alive) this.degrade(entry, reasonOf(error)); });
          } catch (error) {
            this.degrade(entry, reasonOf(error));
            // Told on: a live event's teller drops it (status() is the truth); a replayed one stays kept (M8).
            throw error;
          }
        });
        gen.onEnd(stop);
      },
    });
  }

  /**
   * `ctx.storage` (grant `storage`): Household's database through the guard (its own tables only), bound to the
   * activation: every call, and every statement it made, refused once the generation ends (its statements finalized).
   */
  private storageOf(entry: Entry, activation: Activation): PluginSql {
    const { gen } = activation;
    const off = () => offWords(entry.label);
    // A call draining still reaches its tables until the drain's end (§2.6), when the handle closes.
    const live = () => { if (!this.admits(entry, gen, "ctx")) throw new HouseholdError(off()); };
    const handle = this.deps.storage!.open(this.scopeOf(entry), off);
    gen.onFinish(() => handle.close());
    return Object.freeze({
      run: (sql: string, params?: unknown[]) => { live(); return handle.run(sql, params); },
      query: <Row = unknown>(sql: string) => {
        live();
        const statement = handle.query<Row>(sql);
        return Object.freeze({
          get: (...params: unknown[]) => { live(); return statement.get(...params); },
          all: (...params: unknown[]) => { live(); return statement.all(...params); },
          run: (...params: unknown[]) => { live(); return statement.run(...params); },
        });
      },
      transaction: <T>(fn: () => T): T => { live(); return handle.transaction(fn); },
    });
  }

  /** Whether the plugin's workspace switch is on in `house` (its default where the workspace does not set it), for any role. */
  private switchOn(entry: Entry, house: Pick<House, "features"> | undefined): boolean {
    if (!house) return false;
    const own = entry.manifest?.provides.switch;
    if (!own) return true;
    const set = house.features && Object.hasOwn(house.features, entry.id) ? house.features[entry.id] : undefined;
    return set ?? own.default;
  }

  /**
   * `ctx.net.listen` (grant `listen`): refused on a port core reserves (web, agent, the gateway's proxy and relay) and
   * before core's servers are bound; held by the plugin until it stops it or its generation ends. Each request is given
   * its connection (where it comes from; `keepOpen` to wait longer for its answer); a body larger than the plugin's
   * bound (at most `LISTEN_BODY_MAX`) is refused before the plugin sees it. Closing (the plugin's `stop`, or its
   * generation ending) frees the port at once and lets the requests under way finish for `LISTEN_CLOSE_GRACE_MS`
   * (a request waiting for its answer is answered: the plugin's signal fires first), then cuts them.
   */
  private listen(entry: Entry, activation: Activation, bind: string, port: number, fetch: (request: Request, connection: PluginConnection) => Promise<Response>, options: ListenOptions = {}): PluginServer {
    const { ports } = this.deps;
    if (!ports.isCoreBound) throw new HouseholdError("Household's own servers are not up yet: listen once the plugin is running (its messenger's reconcile)");
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new HouseholdError(`port ${String(port).slice(0, 20)} is not a port`);
    if (typeof bind !== "string" || !bind.trim()) throw new HouseholdError("listen needs an address to bind");
    if (port !== 0 && ports.reserved.has(port)) throw new HouseholdError(`port ${port} is Household's own`);
    if (port !== 0 && ports.holder(port) !== undefined) throw new HouseholdError(`port ${port} is held by plugin ${this.label(ports.holder(port)!)}`);
    const whole = (value: unknown, min: number, max: number, missing: number) => (typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(Math.floor(value), min), max) : missing);
    const maxBody = whole(options?.maxBodyBytes, 1, LISTEN_BODY_MAX, LISTEN_BODY_MAX);
    const idle = whole(options?.idleSeconds, 1, LISTEN_IDLE_MAX_S, 10);
    const { gen } = activation;
    const server = Bun.serve({
      hostname: bind,
      port,
      maxRequestBodySize: maxBody,
      idleTimeout: idle,
      fetch: generationFetch<Server<undefined>>(gen, (request, bun) => {
        let address = "unknown";
        try { address = bun?.requestIP(request)?.address ?? "unknown"; } catch { /* a connection already gone */ }
        const connection: PluginConnection = Object.freeze({
          address,
          keepOpen: (seconds: number) => { try { bun?.timeout(request, whole(seconds, 1, LISTEN_IDLE_MAX_S, idle)); } catch { /* a connection already gone */ } },
        });
        // A request to its own server does not hold the drain open: the server's close answers it (P3 §3.4).
        return this.call(entry.id, gen, "a request to its server", () => fetch(request, connection), { drains: false });
      }),
    });
    const bound = server.port ?? port;
    if (ports.reserved.has(bound)) { void server.stop(true); throw new HouseholdError(`port ${bound} is Household's own`); }
    ports.hold(bound, entry.id);
    let stopping: Promise<void> | undefined;
    const handle: PluginServer = {
      port: bound,
      stop: () => {
        stopping ??= (async () => {
          activation.servers.delete(handle);
          ports.release(bound);
          // The port is free at once; what is under way gets its moment, then is cut.
          let timer: ReturnType<typeof setTimeout> | undefined;
          const cut = new Promise<void>((resolve) => { timer = setTimeout(resolve, LISTEN_CLOSE_GRACE_MS); timer.unref?.(); });
          const graceful = server.stop().catch(() => {});
          await Promise.race([graceful, cut]);
          clearTimeout(timer);
          await server.stop(true).catch(() => {});
        })();
        return stopping;
      },
    };
    activation.servers.add(handle);
    return handle;
  }

  // ---- what plugins contribute -------------------------------------------------------------------------------------

  /**
   * Every connector kind of every plugin installed (on or off, but one that failed for claiming another's names), for
   * core's frame (app/plugin-connectors.ts): what it described and contributed while its code runs, run through `run`.
   */
  connectorKinds(): PluginConnectorKind[] {
    return this.sorted().flatMap((entry) => {
      const manifest = entry.manifest;
      if (!manifest || entry.clashed || !manifest.provides.connectors?.length) return [];
      const activation = entry.activation;
      const on = !!activation?.gen.alive;
      return manifest.provides.connectors.map((kind): PluginConnectorKind => {
        const described = on ? entry.described?.connectors?.find((each) => each.kind === kind) : undefined;
        const contribution = on ? activation?.contributions.connectors?.find((each) => each.kind === kind) : undefined;
        const schemas = on ? entry.connectorSchemas?.get(kind) : undefined;
        return {
          plugin: entry.id, pluginLabel: entry.label, kind, state: entry.state, active: on && contribution !== undefined && activation?.connectorsRegistered === true,
          ...(described ? { described } : {}), ...(schemas ? { schemas } : {}), ...(contribution ? { contribution } : {}),
          connect: { browserHosts: manifest.connect?.browserHosts ?? [], pasteRedirects: manifest.connect?.pasteRedirects ?? [] },
          ...(activation && on ? { generation: activation.gen.id, signal: activation.gen.controller.signal } : {}),
          enabled: entry.wanted, bundled: entry.source === "bundled", build: entry.build ?? "unknown", lockPrefixes: this.legacyOf(entry)?.lockPrefixes ?? [],
          run: <T>(what: string, fn: () => T, ms?: number, options?: { transfer?: boolean }): T => this.runConnector(entry, what, fn, ms, options?.transfer ? { transfer: true } : {}),
          execute: <T>(fn: () => Promise<T>, ms: number) => this.runExecute<T>(entry, fn, ms),
        };
      });
    });
  }

  /**
   * Every credential source of every plugin installed (on or off, but one that failed for claiming another's names), for
   * core's frame (app/source-values.ts): its manifest's hosts, and while its plugin is on, what it contributed, run
   * through `run` as the plugin's code.
   */
  credentialSources(): SourceProvider[] {
    return this.sorted().flatMap((entry) => {
      const manifest = entry.manifest;
      if (!manifest || entry.clashed || !manifest.provides.credentialSources?.length) return [];
      const activation = entry.activation;
      const on = !!activation?.gen.alive;
      // A source whose values fill keys (its manifest declares its sign-in VMs) names no workspace accounts and fills no
      // secret: none of the secrets' providers. Core tells it nothing to keep yet (the sign-ins move at P6.8).
      return manifest.provides.credentialSources.filter((source) => source.utility === undefined).map((source): SourceProvider => {
        const described = on ? entry.described?.credentialSources?.find((each) => each.id === source.id) : undefined;
        const contribution: CredentialSourceContribution | undefined = on ? activation?.contributions.credentialSources?.find((each) => each.id === source.id) : undefined;
        return {
          plugin: entry.id, pluginLabel: entry.label, id: source.id, label: described?.label ?? entry.label, hosts: source.hosts, state: this.shownState(entry).state,
          ...(this.keptWords(entry.id) ? { keeps: this.keptWords(entry.id) } : {}),
          ...(described ? { described } : {}),
          active: on && contribution !== undefined && activation?.sourcesRegistered === true,
          ...(activation && on ? { generation: activation.gen.id, finished: this.finishedOf(activation) } : {}), ...(contribution ? { contribution } : {}),
          run: <T>(what: string, fn: () => T, ms?: number): T => this.runSource(entry, what, fn, ms),
        };
      });
    });
  }

  /**
   * The key-target credential sources of the plugins installed (those whose manifest declares their sign-in VMs), as
   * `SourceValues`' key sources (p6-design.md §4.3, §2.10): each on while its plugin's run is on and its contribution
   * registered, told what to keep through the plugin's code under that run (`keep`, as a secret source is), and known
   * by its plugin, so its run's end reaches its keys (turned off: gone; failed: held, N3). Which keys a source keeps is
   * core's to say, from the harnesses' source uses: none names a plugin's source before the sign-ins move (P6.8).
   */
  keySources(): KeySource[] {
    return this.sorted().flatMap((entry) => {
      const manifest = entry.manifest;
      if (!manifest || entry.clashed) return [];
      return (manifest.provides.credentialSources ?? []).filter((source) => source.utility !== undefined && !this.signinReserved(entry, source.id)).map((source): KeySource => {
        const contribution = () => {
          const activation = entry.activation;
          if (!activation?.gen.alive || activation.sourcesRegistered !== true) return undefined;
          return activation.contributions.credentialSources?.find((each) => each.id === source.id);
        };
        return {
          id: source.id,
          plugin: { id: entry.id, label: entry.label },
          active: () => contribution() !== undefined,
          // Failed (in this run, or at its start before anything was registered): requests are told it is not working.
          failed: () => entry.state === "failed" && !entry.offAfterFinish,
          keep: (generation, refs, out) => {
            const given = contribution();
            const activation = entry.activation;
            if (!given || !activation) return;
            return this.runSource(entry, "keep", () => given.keep(generation, refs, this.boundOut(entry, activation.gen, out)));
          },
          // Its plugin's run ends with the plugin (its disable, its failure): nothing of core's runs for it besides.
          off: () => {},
          stop: () => {},
        };
      });
    });
  }

  /**
   * A key source's `out` bound to the run it was given to (p6-design.md §2.10, N3): what it says counts while that run
   * is on, and once it has ended only from the code of an open lease of it (a renewal finishing after a failure); any
   * other continuation's (a stale timer, a call of an earlier run) goes nowhere.
   */
  private boundOut(entry: Pick<Entry, "label">, gen: Generation, out: SourceOut): SourceOut {
    const admitted = () => gen.alive || this.leaseHolder(entry, gen, this.calls.getStore());
    return Object.freeze({
      publish: (ref: SourceRef, value: string, expiresAt?: number) => { if (admitted()) out.publish(ref, value, expiresAt); },
      withdraw: (ref: SourceRef) => { if (admitted()) out.withdraw(ref); },
      renewing: (ref: SourceRef, underway: Promise<void | "publishing"> | undefined) => { if (admitted()) out.renewing(ref, underway); },
      ended: (ref: SourceRef) => { if (admitted()) out.ended(ref); },
      committed: out.committed,
      reloaded: out.reloaded,
    });
  }

  /** When `activation` has finished (its storage closed): one promise per activation. */
  private finishedOf(activation: Activation): Promise<void> {
    if (!activation.finished) {
      const { promise, resolve } = Promise.withResolvers<void>();
      activation.gen.onFinish(() => resolve());
      activation.finished = promise;
    }
    return activation.finished;
  }

  /** `SourceProvider.run`: `fn` as the plugin's code under its activation now; a promise within `ms`; its failure degrading it. */
  private runSource<T>(entry: Entry, what: string, fn: () => T, ms = 30_000): T {
    const activation = entry.activation;
    if (!activation?.gen.alive) throw new HouseholdError(offWords(entry.label));
    const failed = (error: unknown) => {
      if (error instanceof PluginFailure) this.degrade(entry, error.reason);
      if (error instanceof TimedOut) {
        this.degrade(entry, `its credential source's ${what} did not finish within ${Math.round(ms / 1000)} s`);
        return new HouseholdError(`plugin ${entry.label}: its ${what} did not finish within ${Math.round(ms / 1000)} s`);
      }
      return error;
    };
    try {
      const result = this.call(entry.id, activation.gen, `its credential source's ${what}`, fn);
      if (result && typeof (result as { then?: unknown }).then === "function") return timed(result as unknown as Promise<unknown>, ms, what).catch((error: unknown) => { throw failed(error); }) as T;
      return result;
    } catch (error) { throw failed(error); }
  }

  /**
   * The build of a plugin's code (p4-design.md §3.7): a bundled one's version and the digest of its files (so two dev
   * builds of one version differ), a local one's approved copy's digest.
   */
  private buildOf(entry: Entry): string {
    if (entry.source === "local") return `local:${entry.record?.digest ?? "unknown"}`;
    let files = "unknown";
    try { files = entry.bundled?.files?.() ?? "unknown"; } catch { /* unknown: carry-over then proves by the rebuilt request alone */ }
    return `bundled:${this.deps.version}+${files}`;
  }

  /** `PluginConnectorKind.execute`: as `runConnector`, with the call's ledger and when its run was let go. */
  private runExecute<T>(entry: Entry, fn: () => T | Promise<T>, ms: number): { promise: Promise<T>; dispatched(): number; cut: Promise<RunEnd>; ended(): RunEnd | undefined } | { off: RunEnd } {
    const activation = entry.activation;
    if (!activation?.gen.alive) return { off: activation?.gen.endedHow ?? "off" };
    const gen = activation.gen;
    let record: CallRecord | undefined;
    // An async wrapper: a synchronous throw (after it sent something, say) is the promise's rejection, judged by its
    // brand or its ledger like any other, never as a refusal to start.
    const promise = this.runConnector(entry, "execute", async () => fn(), ms, { drainMs: this.timeout("executeDrain"), record: (each) => { record = each; } });
    return { promise, dispatched: () => record?.ledger.dispatched ?? 0, cut: gen.released, ended: () => gen.endedHow };
  }

  /**
   * The installed plugin providing connector kind `kind` (by its manifest, or by its record when its code can't be read:
   * a local copy missing after a restore), and whether household.yaml wants it on; none when no installed plugin does.
   * `pinned`: the plugin a waiting change is pinned to, asked first when it provides the kind (two rows can name one kind,
   * both with their code missing: the change is that one's, whichever comes first by id).
   */
  connectorProvider(kind: string, pinned?: string): { id: string; label: string; enabled: boolean } | undefined {
    const provides = (entry: Entry) => !entry.clashed && (entry.manifest?.provides.connectors ?? entry.record?.connectors ?? []).includes(kind);
    const own = pinned === undefined ? undefined : this.entries.get(pinned);
    for (const entry of own && provides(own) ? [own] : this.sorted()) {
      // Wanted on, or failing for a broken section of its own (which is no turning off).
      if (provides(entry)) return { id: entry.id, label: entry.label, enabled: entry.wanted || entry.sectionProblem === true };
    }
    return undefined;
  }

  /** `PluginConnectorKind.run`: `fn` as the plugin's code under its activation now; a promise within `ms`; its failure degrading it. */
  private runConnector<T>(entry: Entry, what: string, fn: () => T, ms = 30_000, options: { drainMs?: number; record?: (record: CallRecord) => void; transfer?: boolean } = {}): T {
    const activation = entry.activation;
    if (!activation?.gen.alive) throw new HouseholdError(offWords(entry.label));
    const failed = (error: unknown) => {
      if (error instanceof PluginFailure) this.degrade(entry, error.reason);
      if (error instanceof TimedOut) {
        if (options.transfer) return new HouseholdError(`The file took longer than ${Math.round(ms / 1000)} s to move, so it was stopped; try again, or a smaller file`);
        this.degrade(entry, `its connector's ${what} did not finish within ${Math.round(ms / 1000)} s`);
        return new HouseholdError(`plugin ${entry.label}: its ${what} did not finish within ${Math.round(ms / 1000)} s`);
      }
      return error;
    };
    try {
      const result = this.call(entry.id, activation.gen, `its connector's ${what}`, fn, options);
      if (result && typeof (result as { then?: unknown }).then === "function") return timed(result as unknown as Promise<unknown>, ms, what).catch((error: unknown) => { throw failed(error); }) as T;
      return result;
    } catch (error) { throw failed(error); }
  }

  /**
   * A value plugin `id`'s own code handled (a connect form's secret field, a credential source's value) marked for
   * redaction, as `ctx.secrets.mark` would (until `expiresAt`, or an hour after it is replaced).
   */
  markFor(id: string, slot: string, value: string, expiresAt?: number): void {
    try { this.slotsOf(id).mark(slot, value, expiresAt); } catch { /* a mark never fails */ }
  }

  /** A slot `markFor` marked let go: its value redacted for an hour more, then dropped. */
  releaseFor(id: string, slot: string): void {
    try { this.slotsOf(id).release(slot); } catch { /* never fails */ }
  }

  /** Plugin `id` made degraded with `reason` (core's frame refused what it gave: an authorize URL off its hosts, say). */
  troubleFor(id: string, reason: string): void {
    const entry = this.entries.get(id);
    if (entry) this.degrade(entry, reason);
  }

  /**
   * The tools of every plugin on, as the agent API's providers (`AgentRoutesOptions.providers`, asked live): one per plugin
   * with tools, the same object for its whole activation, gone the moment it is turned off. Each is its plugin's switch's
   * (`feature`: its id, for a plugin with `provides.switch`), so its tools are offered only where that is on, for any
   * role. A plugin whose `tools()` throws, or gives tools it may not, offers none and is degraded; the agent API asks
   * again at its next retry (a reload).
   */
  toolProviders(): ToolProvider[] {
    return this.sorted().flatMap((entry) => {
      const activation = entry.activation;
      if (!activation?.gen.alive || !activation.contributions.tools) return [];
      // A switch kept from before it was a plugin gates its tools when the registry says so (`toolSwitch`), with
      // Household's own switches' rule; else its own switch, if it has one.
      const kept = this.registryOf(entry)?.toolSwitch;
      const feature = kept !== undefined ? (isHouseFeature(kept) ? kept : pluginSwitch(kept)) : entry.manifest?.provides.switch ? pluginSwitch(entry.id) : undefined;
      activation.provider ??= {
        id: `plugin:${entry.id}`,
        label: `plugin ${entry.label}'s tools`,
        ...(feature !== undefined ? { feature } : {}),
        tools: () => this.toolsOf(entry, activation),
      };
      return [activation.provider];
    });
  }

  /** One activation's tools, checked and wrapped; its failure the plugin's (degraded) and thrown on. */
  private toolsOf(entry: Entry, activation: Activation): McpTool<{ house: string; pet: string }>[] {
    const tools = activation.contributions.tools;
    if (!activation.gen.alive || !tools) throw new HouseholdError(offWords(entry.label));
    let listed: PluginTool[];
    try {
      listed = this.call(entry.id, activation.gen, "its tools", () => tools.tools());
      const problem = this.toolsProblem(entry, listed);
      if (problem) throw new PluginFailure(entry.label, problem, entry.id);
    } catch (error) {
      this.degrade(entry, reasonOf(error));
      throw error;
    }
    return listed.map((tool) => this.wrapTool(entry, activation.gen, tool));
  }

  private toolsProblem(entry: Entry, tools: unknown): string | undefined {
    if (!Array.isArray(tools)) return "its tools() gave no list";
    const prefix = toolPrefix(entry.id);
    const names = new Set<string>();
    const core = new Set(this.deps.coreToolNames?.() ?? []);
    for (const tool of tools as PluginTool[]) {
      if (!tool || typeof tool.name !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(tool.name) || !tool.name.startsWith(prefix)) return `its tool names must start with ${prefix}`;
      if (names.has(tool.name)) return `it has two tools named ${tool.name}`;
      if (core.has(tool.name)) return `its tool ${tool.name} has the name of one of Household's own`;
      names.add(tool.name);
      if (typeof tool.call !== "function" || typeof tool.description !== "string") return `its tool ${tool.name} has no call or description`;
      if (!tool.inputSchema || tool.inputSchema.type !== "object") return `its tool ${tool.name}'s input is not an object schema`;
      if (tool.for !== undefined && tool.for !== "bot" && tool.for !== "bot-and-helpers") return `its tool ${tool.name} is for "bot" or "bot-and-helpers"`;
      const identity = identityProperty(tool.inputSchema);
      if (identity) return `its tool ${tool.name} takes ${JSON.stringify(identity.slice(0, 40))}: who calls comes from Household, never from a tool's arguments`;
    }
    return undefined;
  }

  private wrapTool(entry: Entry, gen: Generation, tool: PluginTool): McpTool<{ house: string; pet: string; incarnation?: string }> {
    const callerOf = this.deps.callerOf;
    // Read once, as it is wrapped: a bot's only narrows what the caller's profile allows (`mayUseTool`), never widens it.
    const botsOnly = tool.for === "bot";
    const offered = (caller: { house: string; pet: string }) => {
      const who = callerOf?.(caller);
      return who && (!botsOnly || who.role === "bot") ? who : undefined;
    };
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      // Its plugin's switch is its provider's (`feature`); here, only that it is still on and the caller one core placed.
      available: (caller) => gen.alive && offered(caller) !== undefined,
      call: async (caller, args, signal) => {
        if (!gen.alive) throw new HouseholdError(offWords(entry.label));
        const who = offered(caller);
        if (!who) throw new HouseholdError("this tool is not offered to you");
        const controller = new AbortController();
        const abort = () => controller.abort();
        signal?.addEventListener("abort", abort, { once: true });
        gen.controller.signal.addEventListener("abort", abort, { once: true });
        // Its caller handle (D5, M6): frozen, recorded in this generation for this call only. The agent's incarnation is
        // the relay's; its bot's, the live one (the agent's own, for a bot).
        const botIncarnation = who.bot === caller.pet ? caller.incarnation : this.deps.incarnationOf?.(caller.house, who.bot);
        const admission = this.deps.gate?.admit({ house: caller.house, pet: caller.pet });
        const handle = gen.handles.caller({ house: caller.house, agent: caller.pet, bot: who.bot, role: who.role, agentIncarnation: caller.incarnation, botIncarnation, signal: controller.signal }, admission);
        try {
          return await this.call(entry.id, gen, `its tool ${tool.name}`, () => tool.call(handle, args));
        } finally {
          gen.handles.forget(handle);
          signal?.removeEventListener("abort", abort);
          gen.controller.signal.removeEventListener("abort", abort);
        }
      },
    };
  }

  /** What a handle is checked against at each use: the placement, the incarnations and the admissions now. */
  private handleChecks(): HandleChecks {
    return {
      callerOf: (house, agent) => this.deps.callerOf?.({ house, pet: agent }),
      incarnationOf: (house, name) => this.deps.incarnationOf?.(house, name),
      configured: (house, bot) => this.deps.houses().some((each) => each.name === house && each.pets.some((pet) => pet.name === bot)),
      ...(this.deps.gate ? { gate: this.deps.gate } : {}),
    };
  }

  /**
   * The caller (or the owner route's bot) plugin `id` names with `given`, as every member of its `ctx` that acts for one
   * takes it (p5-design.md §3.2, D5, M6): a handle core handed its activation now for a call or request still running,
   * nothing else (a copy, one from an earlier call or activation, another plugin's, one built from arguments), its
   * caller still placed and admitted and the incarnation `binds` names still live. From its disable's first step it
   * refuses (M4). Throws, in words the plugin may pass on; what it gives core keeps for a later check (`recheck`).
   */
  vouch(id: string, given: unknown, binds: Binds): Vouched {
    const entry = this.entries.get(id);
    const gen = entry?.activation?.gen;
    if (!entry || !gen?.alive) throw new HouseholdError(offWords(entry?.label ?? id));
    const record = gen.handles.recordOf(given);
    if (!record) throw new HouseholdError(`plugin ${entry.label} named a caller Household did not give it`);
    const vouched: Vouched = record.kind === "caller"
      ? { kind: "caller", plugin: id, generation: gen.id, caller: record.caller, ...(record.admission ? { admission: record.admission } : {}) }
      : { kind: "owner", plugin: id, generation: gen.id, bot: record.bot };
    this.recheck(vouched, binds);
    return vouched;
  }

  /**
   * A caller vouched for before (`vouch`), checked again now (before a card is raised, at the owner's press): its plugin
   * still on in the activation that vouched for it, its caller still placed and admitted, the incarnation `binds` names
   * still live. Throws when not.
   */
  recheck(vouched: Vouched, binds: Binds): void {
    const entry = this.entries.get(vouched.plugin);
    const gen = entry?.activation?.gen;
    if (!entry || !gen?.alive || gen.id !== vouched.generation) throw new HouseholdError(offWords(entry?.label ?? vouched.plugin));
    const problem = handleProblem(vouched, binds, this.handleChecks());
    if (problem) throw new HouseholdError(problem);
  }

  /**
   * `ctx.ownerRequests` (registry grant `owner-requests`, p5-design.md §3.9, D13, M4, M6): the kinds its manifest names
   * (`household.ownerRequests`, a subset of those Household's registry gives its id), each carried to core's service.
   * Every member refuses from the disable's first step (`strict`), whatever the drain allows, and takes a caller handle
   * core handed this activation for a call still running (`vouch`, binding the agent): never an owner route's bot, a copy,
   * one from an earlier call or activation, or one built from arguments. The request carries who asked through it
   * (`Requester`), so core checks it again before its card and at the owner's press, and cancels it as the plugin's run
   * ends. Arguments are core's to validate; the plugin is given copies of core's views.
   */
  private ownerRequestsOf(entry: Entry, strict: () => void): PluginOwnerRequests {
    const kinds = entry.manifest?.ownerRequests ?? [];
    const core = this.deps.ownerRequests!;
    const asking = (handle: unknown) => {
      strict();
      const vouched = this.vouch(entry.id, handle, "agent");
      // `vouch` binding the agent refuses an owner route's bot already: a caller's handle is all that is left.
      if (vouched.kind !== "caller") throw new HouseholdError(`plugin ${entry.label}: an owner's request names a bot, not an agent`);
      const { house, agent, agentIncarnation } = vouched.caller;
      const requester: Requester = { plugin: entry.id, problem: () => this.requestProblem(vouched) };
      return { who: { house, pet: agent, ...(agentIncarnation !== undefined ? { incarnation: agentIncarnation } : {}) }, requester };
    };
    const preview = kinds.includes("preview") ? core.preview : undefined;
    const folder = kinds.includes("folder") ? core.folder : undefined;
    return Object.freeze({
      ...(preview ? {
        preview: Object.freeze({
          open: (handle: ToolCaller, request: { port: unknown; title: unknown; reason: unknown }) => {
            const { who, requester } = asking(handle);
            return { ...preview.request(who, { port: request?.port, title: request?.title, reason: request?.reason }, requester) };
          },
          list: (handle: ToolCaller) => preview.list(asking(handle).who).map((view) => ({ ...view })),
          close: async (handle: ToolCaller, id: string) => {
            const { who } = asking(handle);
            if (typeof id !== "string") throw new HouseholdError("id is required");
            await preview.close(who, id);
          },
        }),
      } : {}),
      ...(folder ? {
        folder: Object.freeze({
          request: async (handle: ToolCaller, request: { action?: unknown; name: unknown; path?: unknown; access?: unknown; bots?: unknown; reason: unknown }) => {
            const { who, requester } = asking(handle);
            return { ...(await folder.request(who.house, who.pet, { action: request?.action, name: request?.name, path: request?.path, access: request?.access, bots: request?.bots, reason: request?.reason }, requester)) };
          },
        }),
      } : {}),
    });
  }

  /**
   * Why a request made through a plugin may no longer go on (before its card, at the owner's press), in the words its card
   * and its bot are told; undefined when it may: its plugin still on in the activation that asked, its caller still
   * placed and admitted, the agent still at the incarnation that asked.
   */
  private requestProblem(vouched: Vouched): string | undefined {
    const entry = this.entries.get(vouched.plugin);
    const gen = entry?.activation?.gen;
    if (!entry || !gen?.alive || gen.id !== vouched.generation) return endedWords(entry?.label ?? vouched.plugin, entry?.state === "failed" ? "failed" : "off").pending;
    const problem = handleProblem(vouched, "agent", this.handleChecks());
    return problem === undefined ? undefined : `${problem}, so this was cancelled; nothing changed`;
  }

  /**
   * Tells core's owner-request kinds that `entry`'s run ends (turned off, failed): its requests waiting cancelled, its
   * previews open closed. Resolves once they are (never rejects); none for a plugin without the grant, or as Household
   * stops (core's services close everything then).
   */
  private ownerRequestsEnded(entry: Entry, how: "off" | "failed" | "stop"): Promise<void> | undefined {
    if (how === "stop" || !entry.manifest?.grants.includes("owner-requests") || !this.deps.ownerRequests) return undefined;
    const words = how === "off" ? "was turned off" : "failed";
    try {
      return this.deps.ownerRequests.ended(entry.id, entry.label, how).catch((error: unknown) => { this.deps.log.error(`plugin ${entry.label}: what it asked the owner for could not all be cancelled as it ${words} (${error instanceof Error ? error.message : "error"})`); });
    } catch (error) {
      this.deps.log.error(`plugin ${entry.label}: what it asked the owner for could not all be cancelled as it ${words} (${error instanceof Error ? error.message : "error"})`);
      return undefined;
    }
  }

  /**
   * The messenger of a plugin on (`Contributions.messenger`), wrapped for core's `openChannels` (core/messenger.ts
   * `MessengerContribution`), the same object for its whole activation (core holds what it opened by that identity):
   * refused once its activation ends, its throw the plugin's (degraded), and what it gives back taken only as far as it
   * can be trusted. A channel must have a channel's shape, and is handed on wrapped (`guardedChannel`). A problem it
   * states is its own text: redacted of every secret Household knows and of its channels' own secret fields, made one
   * line and cut short. (That one instance stays one workspace's for good is `openChannels`', for every messenger.)
   */
  private messengerOf(entry: Entry): MessengerContribution | undefined {
    if (!entry.activation?.gen.alive || !entry.activation.contributions.messenger) return undefined;
    // One object for the plugin, whatever activation runs now: core keeps whose each channel is by it (another
    // messenger may never take one), and a plugin turned off and on again keeps its channels.
    entry.messenger ??= {
      reconcile: (wanted, reserved) => {
        const activation = entry.activation;
        const contribution = activation?.contributions.messenger;
        if (!activation?.gen.alive || !contribution) throw new HouseholdError(offWords(entry.label));
        let given: unknown;
        // What it is told is made here, as core's work, before any of its code runs.
        const told = narrowed(entry, wanted);
        // The bots it may hold from now: those of the channels it is asked of. While it is asked (a reload under way), those
        // of the call before too, so a channel of either, starting meanwhile, is never refused its bot.
        const bots = channelBots(entry, wanted);
        entry.toldBots = new Set([...(entry.toldBots ?? []), ...bots]);
        try {
          given = this.call(entry.id, activation.gen, "its messenger's reconcile", () => contribution.reconcile(told, reserved));
          if (!(given instanceof Map)) throw new PluginFailure(entry.label, "its messenger's reconcile gave no map of channels", entry.id);
        } catch (error) {
          if (error instanceof PluginFailure) this.degrade(entry, error.reason);
          throw error;
        } finally {
          entry.toldBots = bots;
        }
        const secrets = wanted.flatMap((channel) => secretFieldValues(entry, channel.config as unknown as { kind: string } & Record<string, unknown>));
        const said = (text: string) => this.messengerProblem(entry, text, secrets);
        const out = new Map<string, Opened>();
        for (const channel of wanted) {
          if (!given.has(channel.id)) continue;
          const opened: unknown = given.get(channel.id);
          const problem = opened && typeof opened === "object" ? (opened as { problem?: unknown }).problem : undefined;
          const instance = opened && typeof opened === "object" ? (opened as { channel?: unknown }).channel : undefined;
          if (instance === undefined) { out.set(channel.id, { problem: said(typeof problem === "string" ? problem : "it gave nothing for this channel") }); continue; }
          if (!isChannelShaped(instance)) { out.set(channel.id, { problem: said("it gave something that is not a channel") }); continue; }
          // The host's own way in (the admin's writes and presses as the owner's) is Household's channels' alone (§4.2).
          if (Reflect.has(instance, "host")) { out.set(channel.id, { problem: said("it gave a channel with a host input (`host`), which only Household's own channels have") }); continue; }
          // The plugin's own object is one workspace's for good (its wrappers change with each activation).
          const owner = this.channelOwners.get(instance);
          if (owner && (owner.plugin !== entry.id || owner.house !== channel.house.name)) { out.set(channel.id, { problem: said("it gave a channel it opened for another workspace") }); continue; }
          if (!owner) this.channelOwners.set(instance, { plugin: entry.id, house: channel.house.name });
          out.set(channel.id, { channel: this.guardedChannel(entry, activation, instance) as Channel });
        }
        return out;
      },
    };
    return entry.messenger;
  }

  /**
   * The setup of plugin `id`'s messenger (`Contributions.messenger.setup`, p4-design.md §4.9), as core serves it at
   * `/api/plugins/<id>/setup/*`: each member run as the plugin's code under its activation (refused once it ends), for
   * its own kinds only, what it gives checked and made plain text. "off" or "failed": installed, not on now; undefined:
   * no such plugin, or one with no messenger setup.
   */
  messengerSetup(id: string): WrappedSetup | "off" | "failed" | undefined {
    const entry = this.entries.get(id);
    if (!entry?.manifest?.grants.includes("messenger")) return undefined;
    const activation = entry.activation;
    if (!activation?.gen.alive) return entry.state === "failed" ? "failed" : "off";
    const setup = activation.contributions.messenger?.setup;
    if (!setup) return undefined;
    const { gen } = activation;
    const kinds = (entry.described?.messenger?.kinds ?? []).map((kind) => kind.spec.kind);
    const own = (kind: string) => { if (!kinds.includes(kind)) throw new HouseholdError(`plugin ${entry.label} sets up ${kinds.join(", ") || "no kind"}, not ${kind}`); };
    const run = <T>(what: string, fn: () => T, scrub?: string[]) => this.call(entry.id, gen, `its messenger's setup's ${what}`, fn, scrub ? { scrub } : {});
    const fail = (what: string) => new PluginFailure(entry.label, `its messenger's setup's ${what}`, entry.id);
    /**
     * Text the owner is shown of a setup's answer or its own error: the credentials it was given (`values`, as they are,
     * whatever their shape) and every value a plugin marked (`ctx.secrets.mark`) taken out, before any of it is cut.
     */
    const scrub = (text: string, values: readonly string[]) => this.redactMarked(scrubbedOf(text, values));
    const guarded = async <T>(given: readonly string[], fn: (values: string[]) => Promise<T>): Promise<T> => {
      // This call's credentials, and what the plugin marks while it runs (pushed here by `ctx.secrets.mark`).
      const values = [...given];
      try {
        return await fn(values);
      } catch (error) {
        if (error instanceof HouseholdError) {
          try { error.message = scrub(error.message, values); } catch { error.message = "(its message withheld)"; }
        }
        throw error;
      }
    };
    const chatOf = (given: unknown, what: string): SetupChat => {
      const chat = given && typeof given === "object" ? given as Record<string, unknown> : {};
      const problems = Array.isArray(chat.problems) ? chat.problems.slice(0, 10).map((problem) => setupLine(problem, 300)).filter(Boolean) : undefined;
      if (typeof chat.id !== "string" || !chat.id || chat.id.length > 200 || /[\p{Cc}\s]/u.test(chat.id) || !problems) throw fail(`${what} gave no chat (id, title, problems)`);
      return { id: chat.id, title: shownChatTitle(typeof chat.title === "string" ? chat.title : ""), problems };
    };
    const wrapped: WrappedSetup = { kinds };
    if (setup.watch) {
      const watch = setup.watch;
      wrapped.watch = async (token, options) => {
        own(options.kind);
        const said = (fn: () => void) => { if (gen.alive && !options.signal.aborted) fn(); };
        const end: unknown = await run("watch", () => watch(token, {
          kind: options.kind, group: options.group, signal: AbortSignal.any([options.signal, gen.controller.signal]), timeoutMs: options.timeoutMs,
          onContact: (contact: SetupContact) => said(() => {
            const id = contact && typeof contact === "object" ? contact.id : undefined;
            if (typeof id !== "string" || !id || id.length > 200 || /[\p{Cc}\s]/u.test(id)) return;
            const username = setupLine(contact.username, 100);
            options.onContact({ id, name: setupLine(contact.name, 100) || id, ...(username ? { username } : {}) });
          }),
          onGroup: (chat: SetupChat) => said(() => { try { options.onGroup(chatOf(chat, "watch")); } catch { /* not a chat: nothing found */ } }),
        }));
        if (end !== "done" && end !== "timeout") throw fail("watch ended with neither done nor timeout");
        return end;
      };
    }
    if (setup.checkChat) {
      const checkChat = setup.checkChat;
      wrapped.checkChat = (token, chat, kind) => guarded([token], async (values) => {
        own(kind);
        const found = chatOf(await run("checkChat", () => checkChat(token, chat, kind), values), "checkChat");
        return { ...found, title: scrub(found.title, values), problems: found.problems.map((problem) => scrub(problem, values)) };
      });
    }
    if (setup.botName) {
      const botName = setup.botName;
      wrapped.botName = (token, kind) => guarded([token], async (values) => {
        own(kind);
        const given: unknown = await run("botName", () => botName(token, kind), values);
        const name = setupLine(typeof given === "string" ? scrub(given, values) : given, 100);
        if (!name) throw fail("botName gave no name");
        return name;
      });
    }
    if (setup.resolveChat) {
      const resolveChat = setup.resolveChat;
      wrapped.resolveChat = async (fields, member, kind) => {
        own(kind);
        const given: unknown = await run("resolveChat", () => resolveChat({ ...fields }, member, kind));
        const { chat, owner, url } = given && typeof given === "object" ? given as Record<string, unknown> : {};
        const word = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\p{Cc}\s]/u.test(value);
        let link: URL | undefined;
        try { link = typeof url === "string" && url.length <= 2000 ? new URL(url) : undefined; } catch { link = undefined; }
        if (!word(chat) || !word(owner) || link?.protocol !== "https:") throw fail("resolveChat gave no chat, owner and https link");
        return { chat: chat as string, owner: owner as string, url: link.href };
      };
    }
    if (setup.botProblem) {
      const botProblem = setup.botProblem;
      wrapped.botProblem = (token, kind) => guarded([token], async (values) => {
        own(kind);
        const given: unknown = await run("botProblem", () => botProblem(token, kind), values);
        if (given === undefined || given === null) return undefined;
        const { id, says, ask, declined } = typeof given === "object" ? given as Record<string, unknown> : {};
        const line = (value: unknown, max: number) => setupLine(typeof value === "string" ? scrub(value, values) : value, max);
        const problem = { says: line(says, 300), ask: line(ask, 160), declined: line(declined, 300) };
        // An id is only ever said back to the plugin: one that carries a credential is refused, not altered.
        if (typeof id !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(id) || scrub(id, values) !== id || !problem.says || !problem.ask || !problem.declined) throw fail("botProblem gave no problem (id, says, ask, declined)");
        return { id, ...problem };
      });
    }
    if (setup.fixBotProblem) {
      const fixBotProblem = setup.fixBotProblem;
      wrapped.fixBotProblem = (token, kind, problem) => guarded([token], async (values) => { own(kind); await run("fixBotProblem", () => fixBotProblem(token, kind, problem), values); });
    }
    if (setup.watchChats) {
      const watchChats = setup.watchChats;
      wrapped.watchChats = async (token, options) => {
        own(options.kind);
        const said = (chats: unknown) => {
          if (!gen.alive || options.signal.aborted || !Array.isArray(chats)) return;
          options.seen(chats.slice(0, 200).flatMap((chat): SeenChat[] => {
            const { id, title, type, at, by } = chat && typeof chat === "object" ? chat as Record<string, unknown> : {};
            const word = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\p{Cc}\s]/u.test(value);
            if (!word(id) || typeof at !== "number" || !Number.isFinite(at)) return [];
            return [{ id: id as string, title: typeof title === "string" ? title.slice(0, 512) : "", type: setupLine(type, 40) || "chat", at, ...(word(by) ? { by: by as string } : {}) }];
          }));
        };
        // When its reads have been let go by their transport (the plugin's word, as it ends): what core hands the bot on
        // after. Should its run end first, Household's own word counts: once the run finished and what it dispatched settled.
        const settled = options.settled === undefined ? undefined : (given: unknown) => {
          const plugin = given && typeof (given as { then?: unknown }).then === "function" ? Promise.resolve(given as Promise<unknown>).then(() => undefined, () => undefined) : Promise.resolve();
          try { options.settled?.(plugin.then(() => (gen.alive ? undefined : this.finishedAndSettled(gen)))); } catch { /* core's own bound then */ }
        };
        const end: unknown = await run("watchChats", () => watchChats(token, { kind: options.kind, signal: AbortSignal.any([options.signal, gen.controller.signal]), timeoutMs: options.timeoutMs, maxUpdates: options.maxUpdates, seen: said, ...(settled ? { settled } : {}) }));
        if (end !== "timeout" && end !== "full" && end !== "stopped") throw fail("watchChats ended with none of timeout, full and stopped");
        return end;
      };
    }
    return wrapped;
  }

  /**
   * How the kinds of the plugins on that pick their chat (`ChannelKindSpec.pickChat`) list the chats a bot no channel
   * runs sees (their setup's `watchChats`, wrapped), by kind: core's `chatWatchers`' counterpart. Core holds the bot's
   * lock while one reads.
   */
  chatWatchers(): Map<string, WatchChats> {
    const out = new Map<string, WatchChats>();
    for (const entry of this.sorted()) {
      const setup = this.messengerSetup(entry.id);
      if (typeof setup !== "object" || !setup.watchChats) continue;
      const watchChats = setup.watchChats;
      for (const kind of entry.described?.messenger?.kinds ?? []) {
        if (kind.spec.pickChat !== true || out.has(kind.spec.kind)) continue;
        out.set(kind.spec.kind, (token, options) => watchChats(token, { kind: kind.spec.kind, ...options }));
      }
    }
    return out;
  }

  /**
   * The field checks the messengers of the plugins on gave at activation (`Contributions.messenger.checks`), by kind then
   * field key, each run as the plugin's code under its activation: refused once it ends (`accept` and `identify` then
   * reject, never throw), its throw the plugin's (degraded).
   */
  activeChecks(): Map<string, Map<string, FieldCheck>> {
    const out = new Map<string, Map<string, FieldCheck>>();
    for (const entry of this.sorted()) {
      const activation = entry.activation;
      const checks = activation?.gen.alive ? activation.contributions.messenger?.checks : undefined;
      if (!activation || !checks) continue;
      for (const [kind, fields] of Object.entries(checks)) {
        const into = out.get(kind) ?? out.set(kind, new Map()).get(kind)!;
        for (const [key, check] of Object.entries(fields)) into.set(key, this.wrapCheck(entry, activation.gen, `its messenger's check of ${kind}'s field ${key}`, check));
      }
    }
    return out;
  }

  /** A field check a plugin gave at activation, each member run in `call` under `gen`: `accept` and `identify` reject. */
  private wrapCheck(entry: Entry, gen: Generation, what: string, check: FieldCheck): FieldCheck {
    const sync = <T>(name: string, fn: () => T): T => {
      try { return this.call(entry.id, gen, `${what} (${name})`, fn); }
      catch (error) { if (error instanceof PluginFailure) this.degrade(entry, error.reason); throw error; }
    };
    const later = <T>(name: string, fn: () => Promise<T>): Promise<T> => Promise.resolve().then(() => this.call(entry.id, gen, `${what} (${name})`, fn)).catch((error: unknown) => { if (error instanceof PluginFailure) this.degrade(entry, error.reason); throw error; });
    return {
      accept: (value) => later("accept", () => check.accept(value)),
      identityOf: (value) => sync("identityOf", () => check.identityOf(value)),
      ...(check.identify ? { identify: (value: string) => later("identify", () => check.identify!(value)) } : {}),
      describe: (value) => sync("describe", () => check.describe(value)),
    };
  }

  /**
   * The id of the plugin on that describes channel kind `kind`, if any: where a client asks its setup
   * (`/api/plugins/<id>/setup/*`).
   */
  kindOwner(kind: string): string | undefined {
    return this.described().find(({ described }) => described.messenger?.kinds.some((each) => each.spec.kind === kind))?.id;
  }

  /** The messenger setup of the plugin on that describes channel kind `kind` (`messengerSetup`), if any. */
  setupFor(kind: string): WrappedSetup | undefined {
    for (const entry of this.sorted()) {
      if (!entry.described?.messenger?.kinds.some((each) => each.spec.kind === kind)) continue;
      const setup = this.messengerSetup(entry.id);
      return typeof setup === "object" ? setup : undefined;
    }
    return undefined;
  }

  /** The messengers of the plugins on, in id order: each the same object while it is on. */
  messengers(): MessengerContribution[] {
    return this.sorted().flatMap((entry) => { const messenger = this.messengerOf(entry); return messenger ? [messenger] : []; });
  }

  /** The plugins' messengers by the kinds they describe (`ChannelDeps.messengers`): each the same object while it is on. */
  messengerMap(): ReadonlyMap<string, MessengerContribution> {
    const map = new Map<string, MessengerContribution>();
    for (const entry of this.sorted()) {
      const messenger = this.messengerOf(entry);
      if (!messenger) continue;
      for (const kind of entry.described?.messenger?.kinds ?? []) map.set(kind.spec.kind, messenger);
    }
    return map;
  }

  /**
   * What the plugins on describe of their messengers (wrapped): the kinds and platforms the config is parsed with. The
   * bundled ones' in their registry's order (what the admin offers first), then local ones' by id.
   */
  messengerDescriptions(): MessengerDescription[] {
    const order = new Map(this.deps.bundled.map((each, index) => [PluginHost.idOf(each.manifest), index]));
    const rank = (id: string) => order.get(id) ?? Number.MAX_SAFE_INTEGER;
    return [...this.described()].sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id)).flatMap(({ described }) => {
      const description = messengerDescription(described);
      return description ? [description] : [];
    });
  }

  /** A problem a plugin's messenger states, as core may log and show it: its plugin named, redacted, at most 300 characters. */
  private messengerProblem(entry: Entry, text: string, secrets: readonly string[]): string {
    let words: string;
    try {
      words = this.redact(String(text));
      for (const secret of secrets) if (secret.length >= 4) words = words.split(secret).join("[redacted]");
    } catch { words = "(its words withheld: they could not be redacted)"; }
    words = words.replace(/[\p{Cc}\p{Cf}]+/gu, " ");
    const line = `plugin ${entry.label}: ${words}`;
    return line.length > MESSENGER_PROBLEM_MAX ? `${line.slice(0, MESSENGER_PROBLEM_MAX - 1)}…` : line;
  }

  // ---- harnesses (p6-design.md §2) ---------------------------------------------------------------------------------

  /**
   * Where harness `name` of `entry` has its image from: its bundled plugin's folder and the manifest's `image.context`
   * in a checkout, the release's lock by name in a release (`context` none); for a local plugin in place of a bundled
   * one (which declares no image), the bundled one's.
   */
  private imageContextOf(entry: Entry, name: string): { context?: string } | { problem: string } {
    // The bundled plugin of its id, read as this host reads it (an override's is the bundled one's).
    return harnessImageOf(name, this.deps.bundled, (plugin) => (PluginHost.idOf(plugin.manifest) === entry.id ? (entry.source === "bundled" ? entry.manifest : this.bundledManifest(entry.id)) : undefined), entry.id, this.deps.compiled);
  }

  /**
   * Its harnesses as core runs them (`composeHarness`), made once as it is turned on: one adapter per harness for the
   * activation, every call into it run as the plugin's code under it, its exec handles bound to it. Why it can't be made
   * (a harness without its driver, declaration or image folder, a throw of its code), as a sentence.
   */
  private composeHarnesses(entry: Entry, activation: Activation): Map<string, AgentAdapter> | { problem: string } {
    const made = new Map<string, AgentAdapter>();
    const markers = this.deps.harnessSources?.() ?? new Map<string, SourceOfHarness>();
    const { gen } = activation;
    for (const described of entry.described?.harnesses ?? []) {
      const driver = (activation.contributions.harnesses ?? []).find((each) => each.name === described.name) as HarnessDriver | undefined;
      const declared = entry.manifest?.provides.harnesses?.find((each) => each.name === described.name);
      const keyEnv = entry.harnessKeyEnv?.get(described.name);
      if (!driver) return { problem: `its harness ${described.name} has no driver` };
      if (!declared || !keyEnv) return { problem: `its harness ${described.name} is not declared in its manifest` };
      const image = this.imageContextOf(entry, described.name);
      if ("problem" in image) return image;
      try {
        made.set(described.name, composeHarness(described, driver, declared, {
          plugin: entry.id, label: entry.label,
          run: (what, fn) => this.call(entry.id, gen, `its harness ${described.name}'s ${what.replace(/^its /, "")}`, fn),
          alive: () => gen.alive,
          // Said once per new reason (a launch refused for it comes again at every reload until the plugin changes).
          degrade: (reason) => { if (!gen.alive) return; if (entry.reason !== reason) this.deps.log.warn(`plugin ${entry.label}: harness ${described.name}: ${reason}`); this.degrade(entry, reason); },
          onEnd: (fn) => gen.onEnd(fn),
          generation: gen.id,
          ...(this.deps.harnessBounds ? { bounds: this.deps.harnessBounds } : {}),
        }, image.context, (source) => markers.get(source)?.marker, keyEnv));
      } catch (error) {
        return { problem: error instanceof HouseholdError ? error.message : this.failureWords(entry, `making its harness ${described.name}`, error) };
      }
    }
    return made;
  }

  /**
   * The harnesses of the plugins on, as core runs them, by name: each the same adapter while its activation lives (made
   * once as it was turned on: a lookup never runs the plugin's code).
   */
  harnessAdapters(): ReadonlyMap<string, AgentAdapter> {
    const out = new Map<string, AgentAdapter>();
    for (const entry of this.sorted()) {
      const activation = entry.activation;
      if (!activation?.gen.alive || !activation.harnesses || entry.clashed) continue;
      for (const [name, adapter] of activation.harnesses) if (!out.has(name)) out.set(name, adapter);
    }
    return out;
  }

  /** Every installed plugin's harnesses (one that failed for claiming another's names reserves none), on or off. */
  installedHarnesses(): InstalledHarness[] {
    const on = this.harnessAdapters();
    return this.sorted().flatMap((entry) => (entry.clashed ? [] : (entry.manifest?.provides.harnesses ?? []).map((harness) => ({
      name: harness.name, plugin: entry.id, pluginLabel: entry.label, on: on.has(harness.name) && !!entry.activation?.harnesses?.has(harness.name),
      ...(entry.state === "failed" ? { failed: true, ...(entry.reason ? { problem: entry.reason } : {}) } : {}),
      providers: harness.providers, reservedEnv: harness.reservedEnv ?? [], envNames: harness.envNames, files: harness.files,
      ...(harness.placeholders ? { placeholders: harness.placeholders } : {}),
    }))));
  }

  /**
   * The skills of the plugins on now (p5-design.md §3.1), each with the folder its skills' paths are inside: a local
   * plugin's digest-checked copy in the state folder, a bundled one's folder (the release's share in a release). Read by
   * core's build of the folder bots' VMs mount (app/skills-assembly.ts).
   */
  guestSkills(): PluginSkills[] {
    return this.sorted().flatMap((entry) => {
      const skills = entry.manifest?.guest?.skills;
      if (!skills?.length || !entry.describeGen?.alive || (entry.state !== "active" && entry.state !== "degraded")) return [];
      if (typeof entry.module?.activate === "function" && !entry.activation?.gen.alive) return [];
      const root = entry.source === "local" ? join(pluginsDir(this.deps.stateDir), entry.id) : entry.bundled?.guestRoot?.();
      return root ? [{ id: entry.id, label: entry.label, root, skills }] : [];
    });
  }

  /** The context tag of every plugin installed, on or off (H1): what the tag guard refuses besides Household's own. */
  contextTags(): string[] {
    return this.sorted().flatMap((entry) => (entry.manifest?.provides.contextTag ? [entry.manifest.provides.contextTag] : []));
  }

  /** A configured bot of the workspaces as last applied, as a plugin sees it; none for a name no workspace configures. */
  private botRef(house: string, name: string): BotRef | undefined {
    const pet = this.deps.houses().find((each) => each.name === house)?.pets.find((each) => each.name === name);
    return pet ? { house, name: pet.name, title: pet.title ?? pet.name } : undefined;
  }

  /**
   * The context blocks of the plugins on (`Contributions.context`), in id order, for the agent of `house` whose bot-scoped
   * data is `bot`'s (a sideworker's parent): each plugin's switch on there, `read` run as its code under its activation,
   * its value rendered by core as one tag-free JSON line in a block of its own tag (`provides.contextTag`). Its revision
   * carries the activation's generation, so turned on again it is sent anew. A read that throws, or gives what is no
   * context, is the plugin's failure: degraded, no block, not read again until the next reload. None for a name no
   * workspace configures (a probe).
   */
  contextBlocks(house: string, bot: string): ContextBlock[] {
    const ref = this.botRef(house, bot);
    if (!ref) return [];
    const workspace = this.deps.houses().find((each) => each.name === house);
    const out: ContextBlock[] = [];
    for (const entry of this.sorted()) {
      const activation = entry.activation;
      const context = activation?.contributions.context;
      const tag = entry.manifest?.provides.contextTag;
      if (!activation?.gen.alive || !context || !tag || activation.contextFailed || !this.switchOn(entry, workspace)) continue;
      try {
        const read: unknown = this.call(entry.id, activation.gen, "its context", () => context.read({ ...ref }));
        if (read === undefined) continue;
        const shown = this.contextOf(entry, read);
        out.push({ revision: `${entry.id}@${activation.gen.id}.${shown.revision}`, text: `${block(tag, [shown.json])}\n` });
      } catch (error) {
        if (!activation.gen.alive) continue;
        activation.contextFailed = true;
        this.degrade(entry, reasonOf(error));
      }
    }
    return out;
  }

  /**
   * The prompt sections of the plugins on (`Contributions.prompt`), in id order (the one whose section stood first among
   * Household's own, `LegacyGrant.promptFirst`, before them: the instructions as they were), for the agents of `house` (the workspace
   * as it is being placed: its switches as that config has them): each plugin's switch on there. Data its activation gave
   * (copied, checked then): no code of it runs here. Changing them changes the agents' instructions, and so restarts them
   * between turns, as a feature switched does.
   */
  promptSections(house: Pick<House, "features">): ContributedSection[] {
    const first = (entry: Entry) => (this.registryOf(entry)?.promptFirst ? 0 : 1);
    return [...this.sorted()].sort((a, b) => first(a) - first(b)).flatMap((entry) => {
      const prompt = entry.activation?.gen.alive ? entry.activation.contributions.prompt : undefined;
      return prompt && this.switchOn(entry, house) && this.promptSwitchOn(entry, house) ? [{ title: prompt.title, for: prompt.for, text: prompt.text }] : [];
    });
  }

  /**
   * Whether the switch kept from before it was a plugin that its prompt section follows (`LegacyGrant.promptSwitch`:
   * `preview`) is on in `house`, as Household's own sections follow their features, for every role the section is for:
   * as the workspace sets it, else its default (core's for a switch it keeps reading; else what the plugin described,
   * else off). On for a plugin with none.
   */
  private promptSwitchOn(entry: Entry, house: Pick<House, "features">): boolean {
    const name = this.registryOf(entry)?.promptSwitch;
    if (name === undefined) return true;
    const set = house.features && Object.hasOwn(house.features, name) ? house.features[name] : undefined;
    // One core keeps reading (`KEPT_SWITCHES`) has core's legacy default, whatever the plugin described.
    return set ?? (isKeptSwitch(name) ? KEPT_SWITCHES[name].default : entry.described?.features?.find((feature) => feature.name === name)?.default ?? false);
  }

  /**
   * The bots' data hooks of the plugins on (`Contributions.botData`), in id order: what a bot's deletion archives and
   * clears of each, and the names each holds data of. Each runs as its plugin's code under its activation (refused once it
   * is off). An archive or purge that throws is that plugin's failure (degraded) and fails the deletion step, which is
   * tried again at the next reload, the other keepers asked all the same; a `holds` that throws counts as none (degraded).
   */
  botDataHooks(): BotDataHook[] {
    return this.sorted().flatMap((entry) => {
      const activation = entry.activation;
      const given = activation?.gen.alive ? activation.contributions.botData : undefined;
      return activation && given ? [this.botDataHookOf(entry, activation, given)] : [];
    });
  }

  /** A plugin's bots' data contribution as core's hook, run as its code under `activation` (see `botDataHooks`). */
  private botDataHookOf(entry: Entry, activation: Activation, given: NonNullable<Contributions["botData"]>): BotDataHook {
    const ref = (house: string, pet: string): BotRef => this.botRef(house, pet) ?? { house, name: pet, title: pet };
    const run = async <T>(what: string, fn: () => T): Promise<Awaited<T>> => {
      try { return await this.call(entry.id, activation.gen, what, fn); } catch (error) { if (error instanceof PluginFailure) this.degrade(entry, error.reason); throw error; }
    };
    const archive = given.archive;
    return {
      id: `plugin:${entry.id}`,
      label: `plugin ${entry.label}`,
      plugin: entry.id,
      ...(archive ? { archive: (house: string, pet: string) => run("its bots' data (archive)", () => archive(ref(house, pet))) } : {}),
      purge: async (house: string, pet: string) => { await run("its bots' data (purge)", () => given.purge(ref(house, pet))); },
      holds: (house: string) => {
        try {
          const names: unknown = this.call(entry.id, activation.gen, "its bots' data (holds)", () => given.holds(house));
          if (!Array.isArray(names) || !names.every((name) => typeof name === "string")) throw new PluginFailure(entry.label, "its bots' data holds() gave no list of names", entry.id);
          return [...names];
        } catch (error) {
          if (error instanceof PluginFailure) this.degrade(entry, error.reason);
          return [];
        }
      },
    };
  }

  /**
   * Whether a plugin keeps bots' data, known without running its code: its manifest (`provides.botData`) when it could be
   * read, else what its record says it was added with, else (a record from before that was kept) whether it has data in
   * the database at all (an owner version, or tables of its prefix).
   */
  private keepsBotData(id: string, manifest: PluginManifest | undefined, record: PluginRecord | undefined): boolean {
    if (manifest) return manifest.provides.botData === true;
    if (record?.botData !== undefined) return record.botData;
    const storage = this.deps.storage;
    if (!storage) return false;
    try {
      const prefix = ownTablePrefix(id);
      return storage.version(id) > 0 || [...storage.schema()].some((name) => name.startsWith(prefix));
    } catch { return true; } // unknown: kept pending, never lost to a new bot of the name
  }

  /**
   * The plugins that keep bots' data and are not on now: a bot's deletion leaves each a pending row, its data archived
   * and cleared when it is next on, before anything of it registers. That is every one installed and not active (off,
   * failed, its copy missing, changed or refused, its names clashing) and every local one whose code was removed: none
   * can run until it is on again, and then it drains first. Throws while the plugin records cannot be read (which
   * local plugins keep bots' data is unknown then): the deletion waits.
   */
  botDataKeepersOff(): string[] {
    if (this.recordsProblem) throw new HouseholdError(`${this.recordsProblem}; a bot's deletion waits until they can be, so no local plugin's data of it is left behind`);
    const ids = new Set(this.sorted().filter((entry) => !entry.activation?.gen.alive && this.keepsBotData(entry.id, entry.manifest, entry.record)).map((entry) => entry.id));
    let removed: PluginRecord[] = [];
    try { removed = this.deps.records.removedRecords?.() ?? []; } catch (error) { throw new HouseholdError(`the plugin records cannot be read (${(error as Error).message}); a bot's deletion waits until they can be`); }
    for (const record of removed) if (!this.entries.has(record.id) && PLUGIN_ID.test(record.id) && this.keepsBotData(record.id, undefined, record)) ids.add(record.id);
    return [...ids].sort();
  }

  /**
   * The keepers `botDataKeepersOff` names, as a bot's removal says them: each with its label, and `removed` for a local
   * one whose code was removed (no longer installed: its record and data kept), never said to be off.
   */
  laterKeepers(): { id: string; label: string; removed?: true }[] {
    return this.botDataKeepersOff().map((id) => ({ id, label: this.label(id), ...(this.entries.has(id) ? {} : { removed: true as const }) }));
  }

  /** Whether `id`'s rows say its code gave no way to clear them when it last tried (kept across restarts). */
  private unclearableRows(id: string): boolean {
    try { return (this.deps.records.pendingOf?.(id) ?? []).some((row) => row.noHook); } catch { return false; }
  }

  /** The deleted bots' data `id` still keeps, oldest first (none when the records cannot be read). */
  pending(id: string): PendingView[] {
    let rows: PendingRow[] = [];
    try { rows = this.deps.records.pendingOf?.(id) ?? []; } catch { /* the records cannot be read: none known */ }
    return rows.map((row) => ({ id: row.id, house: row.house, pet: row.pet, since: row.createdAt, ...(row.archive ? { archive: row.archive } : {}), ...(row.withoutArchive ? { withoutArchive: row.withoutArchive } : {}) }));
  }

  /**
   * The owner chose to finish `id`'s pending rows without their archive (recorded on the rows): one that failed as it
   * was turned on because of them is tried again at the next reload, when it drains them with no archive.
   */
  pendingDecided(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.state !== "failed" || !entry.drainFailed) return;
    entry.state = "disabled";
    delete entry.reason;
    delete entry.drainFailed;
    // Still turned on (the owner's wish, as household.yaml says): no longer failed, the next reconcile starts it.
  }

  /**
   * The owner routes of plugin `id` (`Contributions.routes`), each with its path's segments and its handler run as the
   * plugin's code under its activation (refused once it ends). "off" or "failed": a plugin installed but not on now (its
   * routes answer 409, saying which); undefined: no plugin of that id.
   */
  ownerRoutes(id: string): OwnerRoute[] | "off" | "failed" | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    const activation = entry.activation;
    if (!activation?.gen.alive) return entry.state === "failed" ? "failed" : "off";
    return (activation.contributions.routes ?? []).map((route) => ({
      method: route.method,
      segments: routeSegments(entry.id, route.path) as RouteSegment[],
      ...(route.helpers === "parent" ? { helpers: "parent" as const } : {}),
      handle: async (request, params, bot) => {
        if (!bot) return this.call(entry.id, activation.gen, `its route ${route.method} ${route.path}`, () => route.handle(request, params));
        // Bound as the request came in, before its body was read (P5.4 review, M6): a bot deleted and made again under the
        // name meanwhile is another bot, never handed the old request.
        const live = this.deps.incarnationOf?.(bot.house, bot.bot);
        if (bot.incarnation !== undefined && bot.incarnation !== (live ?? null)) throw Object.assign(new HouseholdError(`bot ${bot.bot} of workspace ${bot.house} was deleted or made again while this request came in; nothing was done`), { status: 409 });
        // A bot route's bot handle (§3.2): frozen, recorded in this generation for this request only.
        const handed = activation.gen.handles.routeBot({ house: bot.house, bot: bot.bot, botIncarnation: live });
        try {
          return await this.call(entry.id, activation.gen, `its route ${route.method} ${route.path}`, () => route.handle(request, params, handed));
        } finally {
          activation.gen.handles.forget(handed);
        }
      },
    }));
  }

  /** What a plugin's `context.read` gave, checked: a revision and a value core can render, within its bound. */
  private contextOf(entry: Entry, read: unknown): { revision: string; json: string } {
    if (!read || typeof read !== "object" || typeof (read as { then?: unknown }).then === "function") throw new PluginFailure(entry.label, "its context must be read at once, as { revision, value }", entry.id);
    const { revision, value } = read as { revision?: unknown; value?: unknown };
    if ((typeof revision !== "string" && typeof revision !== "number") || String(revision).length > 200) throw new PluginFailure(entry.label, "its context's revision must be a short string or a number", entry.id);
    let json: string | undefined;
    try { json = tagFreeJson(value); } catch { throw new PluginFailure(entry.label, "its context's value is not JSON", entry.id); }
    if (json === undefined) throw new PluginFailure(entry.label, "its context's value is not JSON", entry.id);
    if (json.length > CONTEXT_MAX_CHARS) throw new PluginFailure(entry.label, `its context is larger than ${CONTEXT_MAX_CHARS / 1024} KiB`, entry.id);
    return { revision: String(revision), json };
  }

  /**
   * A channel a plugin's messenger opened, as core holds it: the same wrapper for the same instance (core tells a
   * channel that goes on from a new one by identity). Every method runs through `call` under its activation, refused
   * once it ends, but `stop`: core closing it then still reaches it, so it lets go of what it holds. The `onMessage` core gives
   * `start` is bound to the generation too: a call from an old channel after the plugin is off is dropped, said once.
   */
  private guardedChannel(entry: Entry, activation: Activation, instance: object): object {
    const { gen } = activation;
    const known = activation.wrappers.get(instance);
    if (known) return known;
    const methods = new Map<PropertyKey, unknown>();
    let said = false;
    // Channel tools are not frozen (`Channel.tools`, @unstable): a local plugin offers them only with a one-minor range.
    const toolsTaken = entry.manifest?.unstable === true;
    let toolsSaid = false;
    const guardedOnMessage = (onMessage: unknown) => (...args: unknown[]) => {
      if (!gen.alive) {
        if (!said) { said = true; this.deps.log.warn(`plugin ${entry.id}: a call after it was turned off (a message from its old channel), dropped`); }
        return Promise.resolve();
      }
      return (onMessage as (...a: unknown[]) => unknown)(...args);
    };
    // Over an object of its own (no proxy invariant ties it to the instance's frozen members): reads go to the instance.
    const target = instance;
    const wrapper = new Proxy({}, {
      get: (_own, property) => {
        // Never a plugin's: the host's own input (refused at reconcile, and hidden here whatever the object does later).
        if (property === "host") return undefined;
        if (property === "tools" && !toolsTaken) {
          if (!toolsSaid && Reflect.has(target, property)) { toolsSaid = true; this.deps.log.warn(`plugin ${entry.id}: its channel offers tools for bots, a part of the messenger contract not frozen yet: they are taken only from a plugin whose engines.household stays within one minor version`); }
          return undefined;
        }
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        if (!methods.has(property)) {
          methods.set(property, (...args: unknown[]) => {
            // Core closing a channel of a plugin that is off: the channel lets go of what it holds (a request waiting is
            // answered), its failure its own; nothing else of it runs once the plugin is off.
            if (property === "stop" && !gen.alive) {
              // Not when the plugin, on again, gave the same object to a newer activation: that one runs it now.
              if (this.latestWrapper.get(instance) !== wrapper) return Promise.resolve();
              try { return Promise.resolve((value as (...a: unknown[]) => unknown).apply(target, args)).then(() => undefined, () => undefined); } catch { return Promise.resolve(); }
            }
            const given = property === "start" && typeof args[0] === "function" ? [guardedOnMessage(args[0]), ...args.slice(1)] : args;
            const result = this.call(entry.id, gen, `its channel's ${String(property)}`, () => (value as (...a: unknown[]) => unknown).apply(target, given));
            // The tools a channel offers bots run as its code too, under its activation.
            return property === "tools" && Array.isArray(result) ? result.map((tool: unknown) => this.guardedChannelTool(entry, gen, tool)) : result;
          });
        }
        return methods.get(property);
      },
      has: (_own, property) => (property === "host" || (property === "tools" && !toolsTaken) ? false : Reflect.has(target, property)),
      set: () => false,
      defineProperty: () => false,
      deleteProperty: () => false,
    });
    activation.wrappers.set(instance, wrapper);
    this.latestWrapper.set(instance, wrapper);
    return wrapper;
  }

  /** A tool a plugin's channel offers (`Channel.tools`): copied, its call run through `call` under the activation. */
  private guardedChannelTool(entry: Entry, gen: Generation, tool: unknown): unknown {
    if (!tool || typeof tool !== "object") return tool;
    const own = tool as Record<string, unknown>;
    const call = own.call;
    return Object.freeze({
      name: own.name, description: own.description, inputSchema: own.inputSchema, ...(own.target === undefined ? {} : { target: own.target }),
      call: (...args: unknown[]) => this.call(entry.id, gen, `its channel's tool ${String(own.name).slice(0, 60)}`, () => (call as (...a: unknown[]) => unknown).apply(tool, args)),
    });
  }

  // ---- turning on and off while Household runs ---------------------------------------------------------------------

  /**
   * Brings the plugins to what the config wants (a reload, §3.3): each one turned off is disabled (§3.4), each one
   * turned on is loaded, described and activated, each one whose settings changed has its listeners told. Resolves to
   * what was done, in the owner's words.
   */
  async reconcile(sections: Readonly<Record<string, unknown>> | undefined): Promise<string[]> {
    const done: string[] = [];
    for (const entry of this.sorted()) {
      const wanted = this.wants(entry, sections);
      // Its previous run still finishing (p6-design.md §4.7): untouchable. What its section says now (on, off, broken) is
      // what the reload its finish asks for reads: nothing here fails, turns on or cuts that run. The owner's latest wish
      // (on or off) is kept, as the admin and the API show it; a broken section keeps the one before, for that reload to
      // judge (wanted on before it broke: a failure then).
      if (entry.finishing) {
        // A failed key source waiting for its leases, turned off by its owner (N3): its values go now; its run is still
        // untouchable, and it is off once its finish is over (turned on again meanwhile: then tried again, as off then on).
        // Whatever it was wanted or shown before (a broken section, a retry): a valid off drops them, once.
        if (!wanted.problem && !wanted.on) {
          this.explicitOff(entry);
          if (entry.failing && entry.state === "failed" && entry.manifest) entry.offAfterFinish = true;
        }
        if (!wanted.problem) entry.wanted = wanted.on;
        continue;
      }
      const was = entry.wanted;
      entry.wanted = wanted.on;
      const running = !!entry.describeGen?.alive;
      // A broken section of its own (`plugins.<id>`) is a failure, never the owner turning it off: what waits on it
      // waits (p4-design.md §3.7), until the section is fixed.
      // One an older Household's local copy of its id keeps from starting is failed with why, off or not: never shown as
      // off with a way to turn it on that would be refused.
      if (wanted.problem && (running || was || entry.sectionProblem || entry.blocked !== undefined)) {
        if (running) await this.disable(entry, "failed", { atStepOne: true });
        this.fail(entry, wanted.problem);
        entry.sectionProblem = true;
        if (running) done.push(`plugin ${entry.label} failed: ${wanted.problem}`);
        continue;
      }
      const fixed = entry.sectionProblem === true && !wanted.problem;
      if (!wanted.problem) delete entry.sectionProblem;
      if (running && !wanted.on) {
        // Step 1 here, in the reload; the rest outside the queue (p6-design.md §4.7 H1b).
        await this.disable(entry, "off", { atStepOne: true });
        // Stopped now, it is judged as one not running: an older Household's copy of its id (or no telling) keeps it
        // from starting again, said so, never as off with a way to turn it on that would be refused.
        const blocked = this.legacyBlocked(entry.id);
        if (blocked !== undefined) {
          if (blocked !== entry.blocked) this.deps.log.warn(`plugin ${entry.label}: ${blocked}`);
          entry.blocked = blocked;
          // Its run turning off is untouchable: failed with why once its finish is over (`finishDisable`), never cut.
          if (entry.finishing) entry.blockAfterFinish = blocked;
          else { this.fail(entry, blocked); entry.sectionProblem = true; }
        }
        done.push(`plugin ${entry.label} turned off`);
        continue;
      }
      // Off and not running, whatever it is shown as (tried again and waiting for its window, say): what its failure
      // left held goes now, once.
      if (!running && !wanted.on && !wanted.problem) { this.explicitOff(entry); delete entry.restartPending; }
      // One that failed, turned off by its owner: off now, its failure no longer said (turned on again, it is tried
      // again and says its own). Household's own that cannot be read at all stays failed: there is nothing to turn on.
      if (!running && !wanted.on && (was || fixed) && entry.state === "failed" && entry.manifest) {
        this.turnedOffFailed(entry);
        done.push(`plugin ${entry.label} turned off`);
        continue;
      }
      // One that failed for its settings is tried again once they changed (the owner fixed them).
      const settingsFixed = entry.state === "failed" && entry.settingsFailed !== undefined && entry.settingsFailed !== settingsKey(wanted.settings);
      if (!running && wanted.on && (!was || entry.state !== "failed" || settingsFixed || fixed || entry.restartPending)) {
        if (entry.state === "failed" && entry.breaker) continue;
        // Its previous run's window is still open (§2.6 c): never two generations writing the same token stores. A fix
        // made meanwhile is kept for the reload the window's end asks for.
        if (this.waitsForWindow(entry.id)) { if (fixed || settingsFixed) entry.restartPending = true; continue; }
        delete entry.restartPending;
        if (settingsFixed) this.deps.log.info(`plugin ${entry.label}: its settings in household.yaml changed: trying it again`);
        const ok = await this.enable(entry, wanted.settings);
        if (ok) done.push(`plugin ${entry.label} turned on`);
        continue;
      }
      if (running && wanted.on) {
        // A reload asks its context again, after a failure.
        if (entry.activation) delete entry.activation.contextFailed;
        this.settingsChanged(entry, wanted.settings);
        await this.drainRunning(entry);
      }
    }
    // The run record says the local plugins running now (none kept unless Household's start has finished).
    try { this.deps.marker.runningLocal(this.activeLocal()); } catch { /* the marker cannot be written */ }
    return done;
  }

  /**
   * The owner's explicit off of a plugin not running (failed, its run finishing or over, or tried again and waiting for
   * its window), whatever it is shown as: its held values withdrawn (N3), and what waited on its connector kinds
   * cancelled, each once.
   */
  private explicitOff(entry: Entry): void {
    if (entry.valuesHeld) { delete entry.valuesHeld; this.failedSourcesOff(entry); }
    if (entry.connectorsOwed) {
      delete entry.connectorsOwed;
      try { this.deps.connectors?.ended?.(entry.id, "off", entry.manifest ? undefined : this.recordedKinds(entry)); } catch { /* cancelled at the next start instead (no-provider) */ }
    }
  }

  /**
   * The connector kinds `entry`'s record names (its code unreadable), each with whether it is the only one naming it: no
   * other plugin installed provides or records it, nor a removed one's row (which keeps owning its kinds).
   */
  private recordedKinds(entry: Entry): { kind: string; sole: boolean }[] {
    let removed: PluginRecord[] | undefined;
    try { removed = this.deps.records.removedRecords?.() ?? []; } catch { /* unknown: no kind counted sole */ }
    return (entry.record?.connectors ?? []).map((kind) => ({
      kind,
      sole: removed !== undefined
        && ![...this.entries.values()].some((other) => other !== entry && (other.manifest?.provides.connectors ?? other.record?.connectors ?? []).includes(kind))
        && !removed.some((row) => row.id !== entry.id && (row.connectors ?? []).includes(kind)),
    }));
  }

  /**
   * A failed plugin turned off by its owner: its credential sources' values (a key source's held tokens, N3) and their
   * files go at once (p6-design.md §2.10). Never throws into the reload.
   */
  private failedSourcesOff(entry: Entry): void {
    if (!entry.manifest?.provides.credentialSources?.length) return;
    try { this.deps.credentialSources?.ended(entry.id, "off"); } catch (error) { this.say("error", `plugin ${entry.label}: the values of its credential sources could not be withdrawn as it was turned off (${error instanceof Error ? error.message : "error"})`); }
  }

  /** A failed plugin turned off by its owner, its run over: off now, its failure no longer said. */
  private turnedOffFailed(entry: Entry): void {
    delete entry.offAfterFinish;
    // What waited on its connector kinds, undecidable while it failed, is cancelled now (once): the owner turned it off.
    this.explicitOff(entry);
    entry.state = "disabled";
    delete entry.reason;
    delete entry.breaker;
    // Its drain's failure is said no more while it is off: its rows wait for it to be on (`house plugin pending`).
    delete entry.drainFailed;
    delete entry.drainFailing;
  }

  /**
   * The deleted bots' data a plugin on still keeps (a purge that gave up, or a row the deletion left as it was turned
   * off and on again), drained at each reload: a failure leaves the rows (they keep their names from new bots) and makes
   * the plugin not work fully, with the way out; it is tried again at the next reload.
   */
  private async drainRunning(entry: Entry): Promise<void> {
    const activation = entry.activation;
    if (!this.deps.drain || !activation?.gen.alive) return;
    const given = activation.contributions.botData;
    try {
      await this.drainOnce(entry, given ? this.botDataHookOf(entry, activation, given) : undefined);
      delete entry.drainFailing;
    } catch (error) {
      const words = drainWords(entry.id, error instanceof TimedOut ? `it did not finish within ${this.timeout("activate") / 1000} s` : reasonOf(error));
      this.deps.log.warn(`plugin ${entry.label}: ${words}; tried again at the next reload`);
      entry.drainFailing = true;
      this.degrade(entry, words);
    }
  }

  /**
   * One drain of a plugin's pending rows at a time, within its time: one that timed out goes on in the background, and
   * until it ends another is refused (so no two work on the same rows).
   */
  private async drainOnce(entry: Entry, hook: BotDataHook | undefined): Promise<void> {
    if (this.draining.has(entry.id)) throw new HouseholdError("an earlier attempt to finish them is still running");
    const run = Promise.resolve().then(() => this.deps.drain!(entry.id, hook));
    this.draining.add(entry.id);
    void run.then(() => undefined, () => undefined).finally(() => this.draining.delete(entry.id));
    try {
      await timed(run, this.timeout("activate"), "draining did not finish within its time");
      delete entry.drainNoHook;
    } catch (error) {
      if (hook) delete entry.drainNoHook; else entry.drainNoHook = true;
      // Kept on its rows too: after a restart, the plugin off, its owner is offered the way out at once.
      try { this.deps.records.markUnclearable?.(entry.id, !hook); } catch { /* the records cannot be written: known until the restart */ }
      throw error;
    }
  }

  /**
   * Whether `entry` must wait before it is turned on again: its previous run's continuations may still write its own
   * token stores (§2.6 b) until its window closes. Then a reload is asked for (`windowClosed`), which turns it on.
   */
  private waitsForWindow(id: string): boolean {
    const left = (this.windows.get(id) ?? 0) - this.now();
    if (left <= 0) { this.windows.delete(id); return false; }
    if (!this.windowWaits.has(id)) {
      const timer = setTimeout(() => {
        this.windowTimers.delete(timer);
        this.windowWaits.delete(id);
        try { this.deps.windowClosed?.(); } catch { /* the reload will come with the next change */ }
      }, left + 10);
      timer.unref?.();
      this.windowWaits.set(id, timer);
      this.windowTimers.add(timer);
    }
    return true;
  }

  /** Its settings as the config has them now; its listeners told when they changed. */
  private settingsChanged(entry: Entry, raw: unknown): void {
    let next: Record<string, unknown>;
    try { next = pluginSettings(entry.manifest!, raw); } catch (error) {
      this.deps.log.error(`plugin ${entry.label}: its settings in household.yaml: ${(error as Error).message}; it keeps the ones it has`);
      return;
    }
    if (JSON.stringify(next) === JSON.stringify(entry.settings)) return;
    entry.settings = next;
    const activation = entry.activation;
    if (!activation?.gen.alive) return;
    // Each listener under its generation; one that throws (or whose promise fails) makes only this plugin not work
    // fully, and the others are still told. A listener's promise is not waited for: the reload goes on.
    for (const listener of activation.listeners) {
      try {
        const result: unknown = this.call(entry.id, activation.gen, "its settings' listener", () => listener({ ...next }));
        // Settled after this activation ended (turned off, maybe on again): the next one is not blamed for it.
        if (result && typeof (result as { then?: unknown }).then === "function") (result as Promise<unknown>).then(undefined, (error: unknown) => { if (activation.gen.alive) this.degrade(entry, reasonOf(error)); });
      } catch (error) { this.degrade(entry, reasonOf(error)); }
    }
  }

  /** Turns one plugin on while Household runs: its copy checked again, loaded, described, activated. */
  private async enable(entry: Entry, rawSettings: unknown): Promise<boolean> {
    // Whatever turns it on, never inside its previous run's window (§2.6 c), whichever code of its id ran then.
    if (this.waitsForWindow(entry.id)) return false;
    if (entry.source === "local") {
      try { entry.record = this.deps.records.get(entry.id) ?? entry.record; } catch { /* the records cannot be read: the one discovered */ }
      const tried = this.attempted.get(entry.id);
      if (tried !== undefined && entry.record && tried !== entry.record.digest) {
        this.fail(entry, RESTART_WORDS);
        return false;
      }
      this.checkLocal(entry);
      if (entry.state === "failed") return false;
    } else if (!entry.manifest) return false;
    const stopped = this.deps.marker.stopped(entry.id);
    if (stopped) { this.fail(entry, stopped.reason); entry.breaker = true; return false; }
    try { entry.settings = pluginSettings(entry.manifest!, rawSettings); }
    catch (error) { this.failSettings(entry, rawSettings, error); return false; }
    if (!(await this.loadAndDescribe(entry))) return false;
    if (!this.migrateData(entry)) return false;
    await this.activate(entry);
    return entry.state === "active";
  }

  /**
   * The disable protocol (§3.4, p6-design.md §4.7 H1a/b), the same for every kind. **Step 1**, in the reload that asks
   * for it: its generation ends (everything it was given refuses, its servers and timers close; its leases can no longer
   * be taken), its values are withdrawn, and it is `disabling`, which parses and places exactly as off (its
   * descriptions go now). For the owner's turning off from a reload (`atStepOne`), the call returns there: **the rest runs
   * outside the reload queue**
   * (`finishing`), so a long wait never holds up a reload: its calls in flight drain, its sign-in VMs not under a lease
   * close (step 4), its open leases are waited for up to the lease cap, then its grants are taken back, its signal fires,
   * `deactivate` runs, and it is off; a reload is then asked for. Otherwise (a failure, a stop, a direct call) the call
   * awaits the whole protocol; one already turning off is joined, never disabled a second time. One with no live
   * activation takes the short way.
   */
  async disable(entry: Entry | string, how: "off" | "failed" | "stop" = "off", { atStepOne = false }: { atStepOne?: boolean } = {}): Promise<void> {
    const own = typeof entry === "string" ? this.entries.get(entry) : entry;
    if (!own) return;
    // Turning off already (its finish under way outside the queue): joined, never disabled a second time.
    if (own.finishing) { if (!atStepOne) await own.finishing; return; }
    // What waits on its connector kinds follows the lifecycle (p4-design.md §3.7), before anything of it is let go: the
    // owner's turning off cancels it (one being decided by its decision's own check), a failure leaves it waiting.
    // Its credential sources' values are withdrawn first, at once: a value has no work in flight to drain (N3).
    // Its scheduled turns' part first, while everything of it still works (turned off or a stop, never a failure): what
    // an older Household reads of its rows brought in line (P5.4 review, M7). Its failure is said; the disable goes on.
    const beforeOff = own.activation?.gen.alive && how !== "failed" ? own.activation.contributions.turns?.beforeOff : undefined;
    if (beforeOff && own.activation) {
      const gen = own.activation.gen;
      try { await timed(Promise.resolve().then(() => this.call(own.id, gen, "turns.beforeOff", () => beforeOff())), this.timeout("deactivate"), "turns.beforeOff did not finish within its time"); }
      catch (error) { this.deps.log.warn(`plugin ${own.label}: ${this.failureWords(own, "bringing its rows in line as it is turned off", error)}`); }
    }
    if (own.finishing) { if (!atStepOne) await own.finishing; return; }
    if (own.activation?.gen.alive) { own.activation.gen.endedHow ??= how; this.sourcesEnded(own, how); this.connectorsEnded(own, how); }
    // A failure (an error nothing handled) ends it at once: nothing drains, nothing is exempt, no window (§2.6 is for
    // the owner's turning off). A daemon stop drains within its bound, but exempts nothing and leaves no window. A key
    // source's failure (p6-design.md §2.10, N3) ends it as step 1 does instead: its calls refused at once, its lease gate
    // shut, only what a lease open now keeps alive goes on (no drain), and it finishes once those leases end.
    const waitsForLeases = how === "failed" && this.keySourcePlugin(own);
    if (how === "failed" && own.manifest?.provides.connectors?.length) own.connectorsOwed = true;
    if (how === "failed" && !waitsForLeases) { own.activation?.gen.end(); own.describeGen?.end(); }
    const activation = own.activation;
    const hadActivation = !!activation && (activation.gen.alive || how === "failed");
    // Its log stays open while it lets go (its abort handlers, deactivate), closed once this protocol is over.
    if (hadActivation && activation) this.disabling.add(activation);
    // Step 1 (§2.6): nothing new enters its code; the calls that entered before keep a live ctx while they drain (their
    // kv writes land; new requests until the drain deadline). Nothing plugin-visible is aborted yet.
    const endedAt = this.now();
    const until = endedAt + this.timeout("inFlight");
    if (activation) { activation.gen.drainUntil = waitsForLeases ? endedAt : until; activation.gen.exempt = how === "off"; }
    // Its leases' cap counts from here (step 1): admission and dispatch see it during the drain, before the lease wait.
    if (activation) activation.gen.leaseCapAt = endedAt + this.timeout("leaseCap");
    activation?.gen.endDraining(endedAt);
    own.describeGen?.endDraining(endedAt);
    // Off from here, as everything of Household reads it: `disabling` parses and places as off (its kinds, harnesses,
    // switches and sources go with its descriptions), not at the end of its finish.
    own.described = undefined;
    // A key source's failure is failed from here (its run waits for its leases, shown so); any other run ending is
    // `disabling` until its finish is over (a failure's caller says failed then).
    if (own.state !== "failed") { own.state = waitsForLeases ? "failed" : "disabling"; delete own.reason; }
    if (waitsForLeases) own.failing = true;
    // Step 2: the messages of the origins it owns are held from now on, kept queued and stored (never withdrawn).
    this.markOrigins(own, "hold");
    // Step 3 (p5-design.md §3.9, M4): what it asked the owner for is cancelled, its previews closed and their ports freed,
    // at once (a call still draining raises no card: its members refuse from step 1).
    const requestsEnded = hadActivation ? this.ownerRequestsEnded(own, how) : undefined;
    const finishing: Promise<void> = this.finishDisable(own, activation, how, { endedAt, until, hadActivation, requestsEnded })
      .catch((error: unknown) => { this.deps.log.error(`plugin ${own.label}: turning it off did not finish cleanly (${reasonOf(error)})`); })
      .finally(() => { if (own.finishing === finishing) delete own.finishing; });
    own.finishing = finishing;
    // The owner's turning off from a reload returns here (the reload goes on), and a key source's failure (its leases
    // waited for outside the queue); anything else sees it through.
    if (!atStepOne || (how !== "off" && !waitsForLeases)) await finishing;
  }

  /** When plugin `id`'s disable is over (its finish outside the queue), or now when none runs (tests, the owner's answer). */
  finishing(id: string): Promise<void> {
    return this.entries.get(id)?.finishing ?? Promise.resolve();
  }

  /**
   * Steps 2 to 6 of a disable, outside the reload queue (`disable`): its calls drain; its sign-in VMs not under a lease
   * close and its sign-ins under way are cancelled (step 4); its open leases are waited for, at most the lease cap from
   * step 1 (or the stop's lease deadline), each still open then ended with its fixed line; then its grants are taken
   * back, its signal fires, its programs are killed, `deactivate` runs, and it is let go. The owner's turning off then
   * asks for a reload (`disabled`), which takes up what it left (turned on again, if wanted).
   */
  private async finishDisable(own: Entry, activation: Activation | undefined, how: "off" | "failed" | "stop", step1: { endedAt: number; until: number; hadActivation: boolean; requestsEnded: Promise<void> | undefined }): Promise<void> {
    const { endedAt, until, hadActivation, requestsEnded } = step1;
    try {
      if (hadActivation && how !== "failed") {
        // Draining: until every call that holds it open has settled (a request to its own server does not), or the deadline.
        const draining = (gen: Generation | undefined) => [...(gen?.records ?? [])].some((record) => record.drains && !record.settled);
        // A claimed change's execute drains longer (EXECUTE_DRAIN_MS): until it settles, or its own deadline; at a stop,
        // never past the stop's drain cut (the hard bound's budget, core/stop-bounds.ts).
        const executing = (gen: Generation | undefined) => [...(gen?.records ?? [])].some((record) => record.drainMs !== undefined && !record.settled);
        const deadline = () => Math.min(executing(activation?.gen) ? Math.max(until, endedAt + this.timeout("executeDrain")) : until, this.drainCutAt ?? Number.POSITIVE_INFINITY);
        while ((draining(activation?.gen) || draining(own.describeGen)) && this.now() < deadline()) await Bun.sleep(20);
      }
      // Waited for within what is left of the in-flight bound (a second at least); one that takes longer goes on closing
      // after the disable returns, and says so: a timeout is never taken for a cleanup that finished.
      if (requestsEnded && !(await settledInTime(requestsEnded, Math.max(until - this.now(), 1000)))) this.say("warn", `plugin ${own.label}: what it asked the owner for is still being closed after it ${how === "off" ? "was turned off" : "failed"}; it goes on closing`);
      if (activation && hadActivation) {
        // Step 4: its sign-in VMs with no open lease close (their release never waits on the reload queue).
        try { activation.stepFour?.(); } catch { /* a VM that will not close goes at its finish */ }
        // Its open leases, each until its owner ends it, at most the cap (from step 1) or the stop's lease deadline.
        await this.leaseWait(own, activation, activation.gen.leaseCapAt ?? endedAt + this.timeout("leaseCap"));
      }
      // Step 5: what its grants gave is taken back. Its skills leave the folder bots' VMs mount (a VM sees that at its
      // next start).
      if (own.manifest?.guest?.skills.length) { try { this.deps.skillsGone?.(own.id); } catch { /* the next reload's build removes them */ } }
    } finally {
      // From here, whatever failed above: its end, its release and the reload always run (a throwing log write or step
      // never leaves the generation alive, nor its id finishing for ever).
      // Step 6: its signal fires (and each pending call's), everything still open closes (requests, sockets, sleeps,
      // leases), and its programs are killed: their exits waited for, within a bound (D-75).
      try { own.describeGen?.finish(); } catch { /* finished as far as it can be */ }
      try { activation?.gen.finish(); } catch { /* finished as far as it can be */ }
      if (activation?.children.size) await settledWithin([...activation.children], PROCESS_EXIT_WAIT_MS).catch(() => {});
      // Its own token stores take a continuation's write for a while yet (§2.6 b): turned on again only once that is over.
      // A key source's failure leaves the same window (its leased renewal wrote until its lease ended).
      const failing = own.failing === true;
      if ((how === "off" || failing) && hadActivation && own.manifest?.grants.includes("storage") && this.deps.kv) this.windows.set(own.id, endedAt + this.timeout("refreshWindow"));
      if (hadActivation) {
        const deactivate = own.module?.deactivate;
        if (deactivate) {
          try { await timed(Promise.resolve().then(() => deactivate()), this.timeout("deactivate"), "deactivate did not finish within its time"); }
          catch (error) { try { this.failureWords(own, "deactivate", error); } catch { /* said as far as it can be */ } }
        }
        // What it handed the log as it let go lands first, within what is left of the in-flight bound.
        if (activation?.leaving.length) await settledWithin(activation.leaving, Math.max(until - this.now(), 0)).catch(() => {});
      }
      if (activation) this.disabling.delete(activation);
      // Let go: a claimed change's execute still unsettled now ends by its ledger (p4-design.md §3.7).
      try { activation?.gen.release(how); } catch { /* released as far as it can be */ }
      if (own.activation === activation) own.activation = undefined;
      if (!own.activation) own.described = undefined;
      if (own.state === "disabling") { own.state = "disabled"; delete own.reason; }
      // A failed key source its owner turned off while its leases were waited for: off now, its run over.
      if (own.failing) {
        delete own.failing;
        if (own.state === "failed" && own.offAfterFinish) this.turnedOffFailed(own);
      }
      delete own.offAfterFinish;
      // A legacy block found as it was turned off: failed with why now, its run over.
      const blocked = own.blockAfterFinish;
      delete own.blockAfterFinish;
      if (blocked !== undefined) { this.fail(own, blocked); own.sectionProblem = true; }
      try { this.deps.marker.clear(own.id); } catch { /* the run record says it until the next start; the reload below still comes */ }
      this.say("info", own.state === "failed" ? `plugin ${own.label} has stopped: not working` : `plugin ${own.label} is off`);
      // A reload takes up what it left: turned on again when wanted, its window permitting (never during a stop: the
      // daemon's callback fences it in the job).
      // A key source's failure waited for its leases: the reload takes up what the owner asked meanwhile (off, on again).
      if (how === "off" || failing) { try { this.deps.disabled?.(); } catch { /* the next change's reload does */ } }
    }
  }

  /**
   * An error nothing handled that `id`'s frames name, after the start (§3.5), logged by the guard under `ref`
   * (app/stray-errors.ts): the plugin is failed and turned off; Household runs on. A harness plugin's only degrades it
   * (p6-design.md §2.10): its bots work on, since one stray promise (which a bot's payload may provoke) must not stop
   * them all; the breaker fails it at `STRAY_FAILURES` within `STRAY_WINDOW_MS`, and its bots are kept as they are
   * (placement's part). Resolves to what it made of the plugin.
   */
  async strayError(id: string, ref: string | undefined, run?: number): Promise<"degraded" | "failed" | undefined> {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    const came = `an error nothing handled came from its code${ref ? ` (ref ${ref})` : ""}`;
    let reason = `${came}; turn it on again to try it once more`;
    // Only the live run an error came from is judged (`run`: its generation when the error came, before it was queued):
    // a run turning off, over, failed already or replaced since is untouchable (p6-design.md §4.7). Any kind.
    const live = this.liveRun(id);
    if (live === undefined || (run !== undefined && run !== live)) { this.say("warn", `plugin ${entry.label}: ${came}, from a run of it that is not on; it stays as it is`); return undefined; }
    // A harness's bots and a key source's sign-ins are not stopped for one stray promise (p6-design.md §2.10): degraded,
    // working, until the breaker trips.
    if (entry.manifest?.grants.includes("harness") || this.keySourcePlugin(entry)) {
      const now = this.now();
      entry.strays = [...(entry.strays ?? []).filter((at) => now - at < STRAY_WINDOW_MS), now];
      if (entry.strays.length < STRAY_FAILURES) {
        this.deps.log.warn(`plugin ${entry.label}: ${came}; it works on, with errors (${STRAY_FAILURES} within ${STRAY_WINDOW_MS / 60_000} minutes turn it off as not working)`);
        this.degrade(entry, came);
        return "degraded";
      }
      reason = `${STRAY_FAILURES} errors nothing handled came from its code within ${STRAY_WINDOW_MS / 60_000} minutes${ref ? ` (the last: ref ${ref})` : ""}; turn it on again to try it once more`;
    }
    // A key source's failure returns at its step 1 (its leases waited for outside the queue, N3); any other is seen through.
    await this.disable(entry, "failed", { atStepOne: true });
    // A key source's run still finishing: failed with why now; its finish takes up what the owner asks meanwhile.
    if (entry.failing) { entry.reason = reason; return "failed"; }
    entry.state = "failed";
    entry.reason = reason;
    return "failed";
  }

  /**
   * The owner turns a plugin on (`house plugin enable`, the admin's toggle): one the breaker keeps off has its mark
   * cleared and is tried again at the next reconcile. Resolves to whether it was the breaker's.
   */
  retry(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) throw new HouseholdError(`no plugin ${id}: \`house plugin ls\` lists them`);
    // Its failed run still finishing (a key source's renewal under its lease, up to the lease cap; any failure being
    // seen through): refused, never cutting that run nor queued behind it.
    if (entry.finishing && (entry.failing || entry.activation?.gen.endedHow === "failed")) throw new HouseholdError(stillFinishingWords(entry.label));
    const breaker = !!entry.breaker || !!this.deps.marker.stopped(id);
    this.deps.marker.clear(id);
    if (entry.state === "failed") {
      delete entry.breaker;
      delete entry.drainFailed;
      entry.state = "disabled";
      delete entry.reason;
      // Its wish kept (it is turned on, as household.yaml says): no longer failed, the next reconcile starts it.
    }
    return breaker;
  }

  /**
   * Stops every plugin (Household stops): each one's disable protocol. Then the refused promises still parked are left
   * unsettled, their timers cleared (no rejection fires into whatever runs after), and so are the waits for a window.
   */
  async stopAll(): Promise<void> {
    // All at once, within one bound (the drain deadline): a stop is no disable (§2.6), so nothing is exempt after it. One
    // already turning off is joined (`disable`), never disabled again; no lease is waited for past the stop's lease
    // deadline (`closeLeases`), so none is waited for a second time.
    await Promise.all(this.sorted().filter((entry) => entry.describeGen?.alive || entry.finishing).map((entry) => this.disable(entry, "stop")));
    for (const timer of [...this.parked, ...this.windowTimers]) clearTimeout(timer);
    this.parked.clear();
    this.windowTimers.clear();
    this.windowWaits.clear();
  }

  // ---- what is shown -------------------------------------------------------------------------------------------------

  /** What a plugin turning off is still waiting for, in the owner's words (p6-design.md §4.7). */
  turningOffWords(entry: Pick<Entry, "leasesUntil">): string {
    if (entry.leasesUntil !== undefined) return `turning off: a sign-in renewal is finishing (${Math.max(1, Math.ceil((entry.leasesUntil - this.now()) / 1000))} s)`;
    return "turning off: what it had under way is finishing";
  }

  /**
   * Its state and why, as shown: a failed key source whose leases are waited for says so (and for how long); one its
   * owner turned off meanwhile is turning off (p6-design.md §2.10, N3).
   */
  private shownState(entry: Entry): { state: PluginState; reason?: string } {
    if (entry.state === "failed" && entry.failing && entry.offAfterFinish) return { state: "disabling", reason: this.turningOffWords(entry) };
    if (entry.reason) return { state: entry.state, reason: entry.state === "failed" && entry.leasesUntil !== undefined ? `${entry.reason}; a sign-in renewal is finishing (${Math.max(1, Math.ceil((entry.leasesUntil - this.now()) / 1000))} s)` : entry.reason };
    return { state: entry.state, ...(entry.state === "disabling" ? { reason: this.turningOffWords(entry) } : {}) };
  }

  list(): PluginView[] {
    return this.sorted().map((entry) => {
      const manifest = entry.manifest;
      const pending = this.pending(entry.id);
      const names = manifest ? shownGrantNames(grantNamesOf(manifest), manifest.grants) : undefined;
      const provides = manifest ? [...(manifest.provides.channelKinds ?? []).map((kind) => `kind ${kind}`), ...(manifest.provides.platforms ?? []).map((platform) => `platform ${platform}`), ...(manifest.provides.connectors ?? []).map((kind) => `connector ${kind}`), ...(manifest.provides.harnesses ?? []).map((harness) => `harness ${harness.name}`), ...(manifest.provides.switch ? [`switch ${entry.id}`] : []), ...(manifest.provides.contextTag ? [`context ${manifest.provides.contextTag}`] : [])] : [];
      return {
        id: entry.id, label: entry.label, description: manifest?.description ?? "", version: manifest?.version ?? entry.record?.version ?? "",
        source: entry.source, enabled: entry.wanted, ...this.shownState(entry), ...(entry.finishing ? { finishing: true as const } : {}),
        grants: (manifest?.grants ?? []).map((grant) => ({ grant, words: grantWords(grant, names ?? {}) })), ...(names ? { grantNames: names } : {}),
        // A contract not frozen yet matters to a local plugin (made for one minor version); a bundled one ships with it.
        unstable: entry.source === "local" && (manifest?.unstable ?? false),
        ports: this.deps.ports.heldBy(entry.id), ...(entry.sectionWarning ? { warning: entry.sectionWarning } : {}), ...(entry.record?.override ? { override: true as const } : {}), ...(entry.breaker && entry.blocked === undefined ? { breaker: true as const } : {}), provides,
        ...(Object.keys(manifest?.settings?.properties ?? {}).length ? { hasSettings: true as const } : {}),
        ...(pending.length ? { pending } : {}),
        ...(manifest?.grants.includes("outbound") || manifest?.grants.includes("owner-outbound") ? { outbound: this.outboundLedger(entry.id) } : {}),
        ...(manifest?.grants.includes("process") && this.deps.processes ? { processes: this.deps.processes.ledger(entry.id) } : {}),
        ...(entry.wanted && !entry.describeGen?.alive && (this.windows.get(entry.id) ?? 0) > this.now() ? { startsIn: Math.ceil(((this.windows.get(entry.id) ?? 0) - this.now()) / 1000) } : {}),
        ...(entry.drainFailed || entry.drainFailing ? { pendingFailing: true as const } : {}),
        ...(((entry.drainFailed || entry.drainFailing) && entry.drainNoHook) || (!entry.activation?.gen.alive && this.unclearableRows(entry.id)) ? { pendingUnclearable: true as const } : {}),
      };
    });
  }

  /** Why local plugins are unknown this start, if they are (the plugin records could not be read). */
  unknownLocal(): string | undefined { return this.recordsProblem; }

  /**
   * The manifests of every plugin installed whose names are reserved for it (H1): on or off, failed or not, but one that
   * failed for claiming another's names (it reserves none).
   */
  installed(): PluginManifest[] {
    return this.sorted().filter((entry) => entry.manifest && !entry.clashed).map((entry) => entry.manifest!);
  }

  /**
   * Why a channel of `kind` cannot be saved now, when an installed plugin provides that kind but is off or failed (its
   * kinds are known only while it is on), in the owner's words; undefined for any other kind.
   */
  kindRefusal(kind: string): string | undefined {
    for (const entry of this.sorted()) {
      // One that claimed another's names reserves none of its own (H1), as `offOwner` reads them.
      if (!entry.manifest?.provides.channelKinds?.includes(kind) || entry.described || entry.clashed) continue;
      return entry.state === "failed"
        ? `channel kind ${kind} is plugin ${entry.label}'s, which failed (\`house plugin ls\` says why): fix or try it again first`
        : `channel kind ${kind} is plugin ${entry.label}'s, which is off: turn it on first (Settings → Plugins, or \`house plugin enable ${entry.id}\`)`;
    }
    return undefined;
  }

  /**
   * What `id` keeps (tables of its own, or bots' data), in the owner's words, as its manifest says (`data.keeps`, else
   * "its data"): kept while it is off. Undefined for one that keeps nothing.
   */
  keptWords(id: string): string | undefined {
    const manifest = this.entries.get(id)?.manifest;
    if (!manifest) return undefined;
    if (manifest.data?.keeps) return manifest.data.keeps;
    return manifest.data?.tables?.length || manifest.provides.botData === true ? "its data" : undefined;
  }

  /** The manifest of `id`, when it could be read. */
  manifestOf(id: string): PluginManifest | undefined { return this.entries.get(id)?.manifest; }

  /** Whether `id`'s code runs now. */
  isOn(id: string): boolean { return !!this.entries.get(id)?.describeGen?.alive; }

  /** Whether `id` is wanted on by the config as last reconciled. */
  isWanted(id: string): boolean { return !!this.entries.get(id)?.wanted; }

  /**
   * Whether `id` counts as turned on as last reconciled: wanted on, or failed for a broken section of its own (a failure,
   * never a turning off: what waits on it waits).
   */
  isTurnedOn(id: string): boolean {
    const entry = this.entries.get(id);
    return !!entry?.wanted || entry?.sectionProblem === true;
  }

  /**
   * Whether `id` still holds what a failure of it left for its owner's off (its credential sources' values, the changes
   * waiting on its connector kinds): that off, applied, lets them go.
   */
  holdsFailureWork(id: string): boolean {
    const entry = this.entries.get(id);
    return entry?.valuesHeld === true || entry?.connectorsOwed === true;
  }

  /** Whether `id` is failed because its local copy is missing, and nothing else since (`Entry.codeMissing`). */
  codeMissing(id: string): boolean {
    const entry = this.entries.get(id);
    return entry?.state === "failed" && entry.codeMissing === true;
  }

  /**
   * Why bundled plugin `id` can't start and every write to its section is refused (p6-design.md, "legacy section,
   * FINAL"): its id was local plugins' before it shipped (`since`), and such a copy is installed, or the records can't
   * tell (app/plugin-inherited.ts). Undefined when nothing stands in the way.
   */
  legacyBlocked(id: string): string | undefined {
    if (!this.deps.bundled.some((each) => PluginHost.idOf(each.manifest) === id && each.since !== undefined)) return undefined;
    let copy: boolean | undefined;
    try { copy = this.deps.records.list().some((record) => record.id === id && !record.override); } catch { copy = undefined; }
    return legacyBlock(id, this.label(id), copy);
  }

  /** Whether `id` is a bundled plugin. */
  isBundled(id: string): boolean { return this.deps.bundled.some((each) => PluginHost.idOf(each.manifest) === id); }

  /** A local plugin added (or replaced) while Household runs: known from now on, off until turned on. */
  installedLocal(record: PluginRecord): void {
    const entry = this.entries.get(record.id);
    if (entry && entry.source === "local") {
      entry.record = record;
      if (!entry.describeGen?.alive) this.checkLocal(entry);
      return;
    }
    const fresh = this.blank(record.id, "local");
    fresh.record = record;
    this.checkLocal(fresh);
    this.entries.set(record.id, fresh);
  }

  /** A local plugin's code removed: it is no longer installed (a bundled one of its id is shown again at the next start). */
  removedLocal(id: string): void {
    const entry = this.entries.get(id);
    // One turning off keeps its entry (its finish, the stop's join): `PluginInstalls` refuses a removal then anyway.
    if (entry?.source === "local" && !entry.finishing) this.entries.delete(id);
  }

  /** The generation of plugin `id`'s live run (on, not turning off), or none: what a stray error is pinned to as it comes. */
  liveRun(id: string): number | undefined {
    const entry = this.entries.get(id);
    // Its describe generation: every run has one (one that exports only `describe` too), made anew each time it is on.
    return entry?.describeGen?.alive && !entry.finishing && (entry.state === "active" || entry.state === "degraded") ? entry.describeGen.id : undefined;
  }

  /**
   * Why plugin `id` may not be added, replaced or removed now: its previous run is still turning off (p6-design.md
   * §4.7), and one id never runs two generations at once. Undefined when none is finishing.
   */
  stillTurningOff(id: string): string | undefined {
    const entry = this.entries.get(id);
    if (!entry?.finishing) return undefined;
    const why = entry.leasesUntil !== undefined ? "a sign-in renewal is finishing" : "what it had under way is finishing";
    return `plugin ${entry.label} is still turning off (${why}): try again in a moment`;
  }

  /** Whether a frame of a plugin's code may name `id` (a bundled one, or a local one installed). */
  knowsFrame(id: string): boolean { return this.entries.has(id) || this.isBundled(id); }
}
