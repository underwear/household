import { ConnectorWrites, connectorWriteCard } from "./connector-writes";
import { connectorWriteTools } from "./connector-write-tools";
import { MicrosoftConnectors } from "./microsoft-connectors";
import { MailConnectors } from "./mail-connectors";
import { mailConnectorTools } from "./mail-connector-tools";
import { mailConnectorRoutes } from "./mail-connector-routes";
import { mailApprovalCard } from "./mail-approval";
import { petContainer, petVolume } from "../core/names";
import { microsoftConnectorTools } from "./microsoft-connector-tools";
import { microsoftConnectorRoutes } from "./microsoft-connector-routes";
import { SlackConnectors } from "./slack-connectors";
import { slackConnectorTools } from "./slack-connector-tools";
import { slackConnectorRoutes } from "./slack-connector-routes";
import { WhatsAppConnectors } from "./whatsapp-connectors";
import { whatsappConnectorTools } from "./whatsapp-connector-tools";
import { whatsappConnectorRoutes } from "./whatsapp-connector-routes";
import type { WhatsAppStore } from "../infra/whatsapp/store";
import { GoogleConnectors } from "./google-connectors";
import { googleConnectorTools } from "./google-connector-tools";
import { googleConnectorRoutes } from "./google-connector-routes";
import type { Poller } from "../infra/inbox-pollers";
import { HouseInboxes } from "./house-inboxes";
import type { LiveNotice } from "./chat";
import { askRedactedDialog, redactAgentEvent } from "./scout-redaction";
import { ScoutSecretRequests } from "./scout-secrets";
import { workspaceBudget } from "../core/resources";
import { Scouts, scoutTools } from "./scouts";
import { agentDirectory, memoryOwnerIn, placementOf, PROFILES, profileOf, roleOf } from "../core/agent-profile";
import { AMBIGUOUS_PLACEMENT, subjectHouse, type AgentSubject } from "../core/egress";
import { ScoutStorage } from "../infra/scout-storage";
import { ScoutArtifacts } from "../infra/scout-artifacts";
import { Capabilities, capabilityTools } from "./capabilities";
import { mayDraft, ScoutDrafts, scoutDraftTools } from "./scout-drafts";
import { CapabilityTests } from "./capability-test";
import { scoutsBlock, scoutInstallHosts, scoutNetwork } from "../core/scouts";
import { scoutRoutes } from "./scout-routes";
import { agentSubjects } from "./agents";
import { houseFeatures } from "../core/house-features";
import { inboxStillFor } from "../core/house-inboxes";
import { Previews, previewTools } from "./previews";
import { dialPreviewVm, PreviewGateway } from "../infra/preview-gateway";
import type { FolderIdentities } from "../infra/microsandbox-paths";
import type { MsbReach } from "../infra/microsandbox-isolation";
import { SecretRequests, secretRequestTool } from "./secret-requests";
import { PetOutboxFiles } from "../infra/pet-outbox";
import { outboxTool } from "./outbox";
import { HouseMessages, houseMessageTools } from "./house-messages";
import { sideworkerTaskRef, Sideworkers, sideworkerTools } from "./sideworkers";
import { makeWorktree } from "./sideworker-workspace";
import { Monitoring } from "./monitoring";
import { MetricsStore } from "../infra/metrics-store";
import { PetInstructions } from "../infra/pet-instructions";
import { PetInboxFiles } from "../infra/pet-inbox";
import { AttachmentFetcher, sweepInboxes } from "./attachments";
import { homesDirectory } from "./runtime-services";
import { householdTimezone } from "../core/timezone";
import { inboxTools } from "./inbox-tools";
import { diskStatusTool } from "./storage-tools";
import type { InboxEventStore } from "../infra/inbox-event-store";
import { PetMemory } from "./memory";
import type { MemoryStore } from "../infra/memory-store";
import { Crons } from "./crons";
import type { CronStore } from "../infra/cron-store";
import { PetSkills, HouseSkills, houseSkillsRoot, PERSONAL_SKILLS } from "../infra/house-skills";
import { petEnvironment } from "./environment";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { channelKey, channelName, parsePlaceKey } from "../core/channels";
import type { Clock } from "../core/clock";
import { Lifecycles } from "./lifecycle";
import { HouseholdError } from "../core/errors";
import { householdSecrets, redactSecrets } from "../core/redact";
import { botErrors, describeError, failureLog } from "./bot-errors";
import { petDisplay, withoutPets, type House, type Household } from "../core/household";
import { instructionsMovedNotice } from "../core/prompts";
import { ENVIRONMENT_SETUP_RECOVERY_PROMPT } from "../core/instructions";
import { sameEndpoint, type Endpoint } from "../core/network-policy";
import { ConfigStore } from "../infra/config-store";
import { serveAgentApi } from "../infra/agent-api";
import { serveControl } from "../infra/control-socket";
import { EventLog, type HouseholdEvent } from "../infra/event-log";
import type { ProxyLogEntry } from "../infra/proxy-server";
import { HistoryRunner } from "../infra/history-runner";
import type { HistorySearch } from "../infra/history-store";
import type { Paths } from "../infra/paths";
import { ownAddresses, screenHost, systemResolve, type Resolve } from "../infra/public-resolve";
import { CredentialTimes, GeneratedTokens, reconcileCredentials } from "./credentials";
import { installKey, installKeyFile } from "../infra/secrets";
import { SqliteStore, type ChatIds, type ChatRecords, type InboxRenaming, type KeyListing, type KeyValueStore, type MessageStore, type SessionStore } from "../infra/sqlite-store";
import { buildWebBundle, readWebBundle } from "../infra/web-bundle";
import { serveWeb, type WebAssets } from "../infra/web-server";
import { AgentModels } from "./agent-models";
import { agentRoutes, toolFailureLog } from "./agent-routes";
import { hostKeepers, hostLoginRefresher, isMarkerOf, knownAgents, placePets, type Agents, type PlacedPet } from "./agents";
import { openChannels } from "./channels";
import { channelChecks, messengerSetup, type ChannelChecks } from "./channel-fields";
import { SubscriptionKeys, type Keeper } from "./subscription-keys";
import { assertOwners, configCheck, knownChannelKinds, knownPlatforms } from "./kinds";
import { Chat, type OpenChannels } from "./chat";
import { Delivery } from "./delivery";
import { Dialogs } from "./dialogs";
import { History, HISTORY_LIMITS } from "./history";
import type { AgentApiAccess, SubjectSpec } from "./gateway";
import { HostNetworkPlane } from "./host-network-plane";
import { KeyAllowances } from "./key-allowances";
import { runtimeServices } from "./runtime-services";
import { NetworkRequests } from "./network-requests";
import { PetPlane, type PetStart, type PetStatus } from "./pet-plane";
import { REPO_ROOT, VERSION } from "./version";
import { COMPILED, releaseShare } from "../infra/release";
import { WebAuth } from "./web-auth";
import { webRoutes, type ApiHandler } from "./web-routes";
import { Onboarding } from "./onboarding";
import { startDeviceLogin } from "./codex-login";
import { codexSigninInfo, dedicatedAuthRoot } from "./codex-auth-backup";
import { ClaudeSignins, claudeAuthRoot, SigninState, SigninStore, signinReminder, startClaudeRefresh, UTILITY_SUBJECT, utilitySubject, type SigninPhase, type SigninVm } from "./claude-signins";
import { readPetLog } from "./pet-logs";
import { backUpBeforeMigrating, migrateHousehold } from "./migrations";
import { VolumeRequests, volumeRequestTool, withoutOverlappingVolumes } from "./volumes";
import { protectedFolderList, protectedFolders } from "../infra/volume-folders";
import { DenyFolding } from "./deny-folding";
import { deletionView, Deletions, heldForDeletion, outcomeOf, roleOfIntent, type DeletionIntent, type DeletionOutcome, type DeletionReason, type DeletionRole, type KeptVm, type RemovalDeps } from "./deletions";

export interface DaemonDeps {
  paths: Paths;
  config: ConfigStore;
  agents: Agents;
  network: Pick<HostNetworkPlane, "reconcile" | "reset" | "stop">;
  pets: PetPlane;
  events: EventLog;
  messages: MessageStore;
  crons?: CronStore;
  memory?: MemoryStore;
  inboxEvents?: InboxEventStore;
  /** What checks the inboxes' sources (`pollInbox` unless given). */
  inboxPoller?: Poller;
  /** WhatsApp connections' keys and history; without it, WhatsApp is not offered. */
  whatsapp?: WhatsAppStore;
  /** The houses' chats under Household's message ids, and where each pet was last written to. */
  records: ChatRecords & ChatIds & KeyValueStore & KeyListing & InboxRenaming;
  /** Where the pets' history searches run, off the daemon's connection. */
  history: HistorySearch;
  openChannels: OpenChannels;
  /** What checks the channel kinds' fields a form gives (a bot token: its shape, with Telegram). */
  channelChecks: ChannelChecks;
  /** The Telegram Bot API the web's setup asks (a fake one in tests); Telegram's when not given. */
  telegramApi?: string;
  /** The web UI's signed-in browsers. */
  sessions: SessionStore;
  /** The web UI's files, built at the start. A failure leaves the UI off, nothing else. */
  webAssets: () => Promise<WebAssets>;
  /** Injectable wall clock for temporary network grants. */
  networkClock?: Clock;
  /** Injectable clock for scheduled pet restarts. */
  lifecycleClock?: Clock;
  /** How a domain a pet asks for is resolved before its owner is asked; tests stub it. */
  networkResolve?: Resolve;
  /** Filled with the ports the daemon listens on (its web UI, its agent API), so no HTTP endpoint takes one. */
  reservedPorts?: Set<number>;
}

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
  body: unknown;
}

export interface SendRequest {
  house: string;
  pet: string;
  text: string;
}

/** The web UI: where it listens, or why it is off. */
export type WebStatus = { url: string } | { off: string };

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
  /** Present when these are the last successful statuses rather than a fresh runtime response. */
  petStatusAgeMs?: number;
  /** None until the start gets to it. */
  web?: WebStatus;
  /** microsandbox's storage moved since the daemon started: no VM is made or changed until it is restarted. */
  storageMoved?: string;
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
 * Where an entry of the gateway's log goes. A scout's traffic is told to its run (`fact`) alone: the event log gets only
 * that it went out, never where (its host, the address it went to) or why. Anyone else's goes to the log through the
 * folding of repeated denies (`fold`).
 */
export function routeProxyLog(entry: ProxyLogEntry, to: { fact: (house: string, pet: string, target: string, outcome: string) => void; append: (event: HouseholdEvent) => void; fold: (entry: ProxyLogEntry) => void }): void {
  if (entry.subject?.kind !== "agent" || entry.subject.role !== "scout") return to.fold(entry);
  to.fact(entry.subject.house, entry.pet!, entry.target, entry.kind === "connect" ? entry.verdict : String(entry.status));
  const where = { target: "[scout network activity]", reason: undefined };
  to.append(entry.kind === "connect" ? { type: "proxy", ...entry, ...where, address: undefined } : { type: "proxy", ...entry, ...where });
}

/** The daemon's msb pin, when it has one. */
const msbPin = (env: Readonly<Record<string, string>>, identities: FolderIdentities | null, executable: string | undefined, reach: MsbReach | undefined) =>
  (env.MSB_HOME && env.MSB_CONFIG_PATH && identities && executable && reach ? { MSB_HOME: env.MSB_HOME, MSB_CONFIG_PATH: env.MSB_CONFIG_PATH, identities, executable, reach } : undefined);

export async function startDaemon(deps: DaemonDeps) {
  const { paths, config, agents, network, pets, events, messages, records, history, openChannels } = deps;
  // The database's schema migrated when it opened; the config's and the records' go here, in their order.
  // This install's own key: what is noted of a credential or a URL (times, provenance, a rename's plan) is keyed with it.
  const credentialKey = installKey(installKeyFile(paths.stateDir));
  // Before anything is restored or delivered: what inboxes kept before an upgrade is suppressed first (state migration 12).
  await migrateHousehold({ config, records, key: credentialKey, log: (text) => events.info(text) });
  // Not while microsandbox's storage moved (or had no baseline): those would run msb. Doctor and reloads say why.
  if (!pets.storageMoved()) {
    await pets.refreshResources();
    await pets.removeUtilities().catch(() => {}); // a crash's leftover sign-in VMs
  }
  let state: StatusReport["state"] = "starting";
  let timezone = householdTimezone();
  let placed: PlacedPet[] = [];
  let monitoring: Monitoring | undefined;
  // What a bot may be told of a failure, and the owner's log of the rest: every secret of the config and of a scout taken out.
  const failures = failureLog((text) => events.error(text), (house, pet) => [...appliedHousehold ? householdSecrets(appliedHousehold) : [], ...scouts.secretValues(house, pet)]);
  /** An error's words as the log may keep them: the config's secrets and every credential shape out, at the first write. Never throws. */
  const loggable = (error: unknown) => {
    try { return redactSecrets(error instanceof Error ? error.message : describeError(error), appliedHousehold ? householdSecrets(appliedHousehold) : []); }
    catch { return "[details withheld: they could not be redacted]"; }
  };
  /** Logs a failure on its way up: whatever happens to the log line, the failure itself goes on unchanged. */
  const logFailure = (text: () => string) => { try { events.error(text()); } catch { /* the caller rethrows the failure itself */ } };
  const botError = botErrors(failures);
  // What is to be deleted, kept across restarts: a reload removes these VMs and disks, and stops and keeps any other VM
  // it no longer places.
  const deletions = new Deletions(records);
  const unreadableDeletions = deletions.unreadable();
  if (unreadableDeletions.broken) events.error("the records of what to delete cannot be read: nothing is deleted, and no bot is removed, until they are looked at (house doctor)");
  else if (unreadableDeletions.entries) events.error(`${unreadableDeletions.entries} record(s) of what to delete cannot be read: kept as they are, and nothing is deleted for them`);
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
  const sideworkers = new Sideworkers({
    otherAllocations: house => [...scouts.allocations(house), ...pets.resourceAllocations(house)],
    store: records, agents, place: (house, pet, place) => chat.spawnPlace(house, pet, place), prepareClosedNotice: (house, name, remove) => chat.prepareSideworkerCloseNotice(house, name, "Sideworker", remove),
    // In its parent's place: it is starting; then that it is up (with a button to its own thread), or why not; once closed, that it is finished.
    announce: (worker, text) => chat.announce(worker.house, worker.parent, text, undefined, worker.originPlace),
    threadLink: worker => chat.placeLink(worker.house, worker.name),
    rewrite: (worker, notice, text, link) => chat.rewrite(worker.house, notice, text, undefined, link),
    resetSession: async (house, name, agent) => { const adapter = agents.get(agent); if (adapter) await pets.resetSession(house, name, adapter); },
    configured: () => config.load(), reload: () => applyConfig(),
    discard: (house, name, parent) => discardVm(house, name, "sideworker", placementOf({ role: "sideworker", parent }), parent),
    discarding: (house, name) => deletions.has(house, name),
    // Placed still (a bot gone from the YAML until the reload), a VM of this Household in the live inventory, or a
    // deletion: the name is not free. An inventory that cannot be read: it is taken.
    admit: (job) => enqueue(job),
    reserved: async (house, name) => {
      try { await pets.refreshResources(); } catch { return true; }
      return placed.some((pet) => pet.house === house && pet.pet === name) || pets.vmOf(house, name) !== undefined || deletions.of(house, name).length > 0;
    },
    ensurePlace: (house, pet) => chat.ensurePlace(house, pet),
    resolveDirectory: async (house, pet, cwd) => {
      const current = placed.find(item => item.house === house && item.pet === pet);
      if (!current) return;
      const result = await pets.exec(house, pet)(["realpath", "-e", "--", cwd]);
      const path = result.output.trim(), home = current.agent.home;
      if (!result.ok || /[\x00-\x1f]/.test(path) || !(path === home || path.startsWith(`${home}/`))) return;
      return (await pets.exec(house, pet)(["test", "-d", path])).ok ? path : undefined;
    },
    // In the parent's VM, as its user: the repository's hooks and filters never run on the host. A big checkout takes time.
    makeWorktree: (house, parent, cwd, name) => makeWorktree(pets.exec(house, parent, 120_000), cwd, name,
      (output) => botError.report(new Error(output), { house, pet: parent, what: `the git worktree of sideworker ${name}` })),
    ready: async (house, pet) => {
      const current = placed.find(item => item.house === house && item.pet === pet);
      return !!current && (await current.agent.isReady(pets.exec(house, pet), current.mode)).ready;
    },
    dispatch: (caller, to, task, ref) => houseMessages.send(caller, to, task, ref),
    releaseDelivery: (house, pet) => delivery.retry(house, pet),
    pendingMessages: (house, pet) => messages.unfinished(house, pet).filter(message => message.status === "received").length,
    isIdle: async (house, pet) => {
      const current = placed.find(item => item.house === house && item.pet === pet && item.enabled !== false);
      return current?.agent.isIdle ? current.agent.isIdle(pets.exec(house, pet)) : false;
    },
    // To a bot placed now only: one not placed (gone, or being replaced by a reload) has no mailbox to take it.
    send: (house, pet, text) => {
      if (placed.some(item => item.house === house && item.pet === pet)) delivery.send(house, pet, { origin: "internal", text });
      else events.info(`bot ${house}/${pet}: not placed now, so not told: ${text.slice(0, 120)}`);
    },
    log: text => events.info(text),
    botErrors: botError,
  });
  /**
   * Whose memory a placed agent uses: its parent's for one placed as a helper that shares it, its own otherwise. From
   * its placement, never from the helper services' records: a bot is never handed a helper's parent's memory.
   */
  const memoryOwner = (house: string, pet: string): string => memoryOwnerIn(placed, house, pet);
  /**
   * The placement each name last had (`placementOf`), kept across restarts: whose the things found by that name alone
   * are (a chat thread), once its agent is gone. Written as the gateway's tokens are published.
   */
  const lastPlacement = (house: string, pet: string): string | undefined => records.get(`agents.last-placement.${JSON.stringify([house, pet])}`) || undefined;
  /** A scout run's thread, found by its id, is its own while no other agent has been placed under that id since. */
  const threadOwned = (run: { house: string; id: string; parent: string }) => {
    const last = lastPlacement(run.house, run.id);
    return last === undefined || last === placementOf({ role: "scout", parent: run.parent });
  };
  const notePlacements = (wanted: readonly PlacedPet[]) => {
    for (const pet of wanted) {
      if (wanted.filter(each => each.house === pet.house && each.pet === pet.pet).length !== 1) continue;
      const placement = placementOf(profileOf(pet));
      if (lastPlacement(pet.house, pet.pet) !== placement) records.set(`agents.last-placement.${JSON.stringify([pet.house, pet.pet])}`, placement);
    }
  };
  const memory = deps.memory ? new PetMemory(deps.memory, (house, pet) => placed.some(item => item.house === house && item.pet === pet), memoryOwner) : undefined;
  const inboxes = new PetInboxFiles(homesDirectory(paths));
  // Delivery reports to the chat, the chat queues through Delivery; the report only comes once both exist.
  const delivery = new Delivery(
    events,
    (house, pet) => pets.exec(house, pet),
    messages,
    (update) => {
      scouts.activity(update);
      chat.onDelivery(update);
      if (update.kind === "delivered" && update.messages.some(message => message.origin === "chat")) sideworkers.humanMessage(update.house, update.pet);
    },
    (house, pet, dialog, signal) => askRedactedDialog(dialog, text => scouts.redact(house, pet, text), shown => chat.ask(house, pet, shown, signal)),
    undefined, undefined, deps.crons ? () => timezone : undefined,
    // Core memory, then the house's scouts: each part's revision in one, so a change to either sends both again.
    (house, pet) => {
      if (scouts.isScout({house,pet})) return {revision:0,text:""};
      const notes = memory?.context(house,pet);
      // Only pets call scouts: a sideworker gets its memory without them.
      const list = sideworkers.worker(house, pet) ? "" : scoutsBlock(appliedHousehold?.houses.find(each => each.name === house) ?? {}, pet);
      return { revision: `${notes?.revision ?? "-"}:${Bun.hash(list)}`, text: (notes?.text ?? "") + list };
    },
    new AttachmentFetcher((house, place, attachment, signal) => chat.download(house, place, attachment, signal), inboxes, events, () => timezone, undefined, (house, pet) => {
      // A scout's home is in its run's storage, not among the pets' homes.
      const home = placed.find(p => p.house === house && p.pet === pet)?.scout?.homePath;
      return home ? { files: new PetInboxFiles(dirname(home)), volume: basename(home) } : undefined;
    }, botError),
    (house, pet, event) => redactAgentEvent(event, text => scouts.redact(house, pet, text)),
    (house, pet) => {
      const worker = sideworkers.worker(house, pet);
      return { blocked: !!(worker?.starting || worker?.closing), ...(worker ? { firstRef: sideworkerTaskRef(worker) } : {}) };
    },
    botError,
  );
  const chat = new Chat(delivery, openChannels, events, new Dialogs(events), records);
  const houseMessages = new HouseMessages(house => {
    const configured = appliedHousehold?.houses.find(item => item.name === house);
    return configured?.pets.filter(pet=>roleOf(pet)!=="scout").map(pet => ({ name: pet.name, title: petDisplay(pet), parent: pet.sideworker?.parent, enabled: pet.enabled })) ?? [];
  }, delivery, (house, from, to, text) => chat.peerMessage(house, from, to, text));
  const scoutStorage = new ScoutStorage(paths.stateDir);
  const scoutArtifacts = new ScoutArtifacts(paths.stateDir, scoutStorage, (run,text)=>scouts.redact(run.house,run.id,text));
  const scoutPostedFiles = new Set<string>();
  // Scout runs whose install scripts have not run yet: their install hosts are open (`agentSubjects`). Only a run
  // prepared now enters it; one this daemon did not start (it restarted meanwhile) has had its setup.
  const scoutSetup = new Set<string>();
  const settingUp = (house: string, pet: string) => scoutSetup.has(`${house}/${pet}`);
  const scouts = new Scouts({
    otherAllocations: house => [...sideworkers.allocations(house), ...pets.resourceAllocations(house)],
    store: records, configured: () => config.load(),
    place: (house,pet,place)=>chat.spawnPlace(house,pet,place),
    channel: (house,pet)=>chat.targetChannel(house,pet),
    choose: (caller,card,signal,channel,origin)=>chat.ownerCard(caller.house,caller.pet,card,signal,channel,origin),
    prepare: async (run,values,inVm)=>{
      // One read: the values the VM is made with are the ones its logs mask (a rotation cannot come between).
      const current=await config.load();
      const owned=current.houses.find(house => house.name === run.house)?.secrets ?? [];
      inVm?.(scoutStorage.vmValues(run.house,run.definition,run.capabilities,owned));
      const material=await scoutStorage.prepare(run.house,run.id,run.definition,{capabilities:run.capabilities,values,ownedSecrets:owned,sharedSkills:await new HouseSkills(houseSkillsRoot(paths.stateDir)).ensure(run.house)});
      // No capability limits it: any host, any port. A limit's own `*` stays as written (its port too).
      const network=scoutNetwork(run.definition,run.capabilities);
      // Where its capabilities' install scripts download from: open until they have run (`pets.scoutSetupDone`).
      const setupNetwork=scoutInstallHosts(run.definition,run.capabilities);
      if(setupNetwork.length)scoutSetup.add(`${run.house}/${run.id}`);
      return {...material,...(setupNetwork.length?{setupNetwork}:{}),capabilities:run.capabilities.map(capability=>capability.name),definition:run.scout,parent:run.parent,network:{kind:"allowlist",allow:[...network.allow,...(!network.limitedBy.length?[{host:"*",port:"*" as const,reach:"public" as const}]:[])]},instructions:run.definition.instructions};
    },
    launch: ()=>applyConfig(),
    discard: run=>discardVm(run.house,run.id,"scout",placementOf({role:"scout",parent:run.parent}),run.parent),
    discarding: run=>deletions.has(run.house,run.id),
    ready: async run=>{const p=placed.find(p=>p.house===run.house&&p.pet===run.id);return !!p&&(await p.agent.isReady(pets.exec(run.house,run.id),p.mode)).ready;},
    isIdle: async (house,id)=>{const p=placed.find(p=>p.house===house&&p.pet===id);return p?.agent.isIdle?p.agent.isIdle(pets.exec(house,id)):false;},
    remove: run=>{scoutSetup.delete(`${run.house}/${run.id}`);return scoutStorage.deleteRun(run.house,run.id);},
    closedNotice: run=>chat.prepareSideworkerCloseNotice(run.house,run.id,"Scout"),
    notice: (run,text)=>chat.notice(run.house,run.id,scouts.redact(run.house,run.id,text)),
    status: async (run,text,handle)=>{
      const shown=scouts.redact(run.house,run.id,text);
      if(handle){await chat.editLiveNotice(handle as LiveNotice,shown);return handle;}
      return chat.liveNotice(run.house,run.id,shown);
    },
    send: (house,pet,text)=>{delivery.send(house,pet,{origin:"internal",text});},
    rewrite: (run,notice,text,link)=>chat.rewrite(run.house,notice,scouts.redact(run.house,run.id,text),link && run.placement !== "same" ? run.id : undefined),
    // A routine run's start, where its launch card would be: in its pet's place.
    announce: (run,text)=>chat.announce(run.house,run.parent,scouts.redact(run.house,run.id,text),undefined,run.originPlace),
    // An ended run is no pet of the config any more: its thread is found as its pet's.
    canRemoveThread: run=>{
      const origin=run.channel??parsePlaceKey(run.announcement?.place)?.channel;
      return !!origin && chat.canRemovePlaces(run.house,run.parent,origin);
    },
    // Its thread is found by its id: still its own only while no other agent has been placed under that id since.
    ownsThread: run=>threadOwned(run),
    // On the reload queue: no reload can place another agent under its id between the last ownership check and the
    // removal (one already under way finishes first, and then the check refuses).
    removeThread: run=>enqueue(async()=>{
      const origin=run.channel??parsePlaceKey(run.announcement?.place)?.channel;
      if(!origin) throw new Error("The scout’s original channel is unknown; its thread was not deleted");
      if(!threadOwned(run))return undefined;
      return chat.removePlaces(run.house,run.parent,run.id,origin);
    }),
    secret: async (run,key,value)=>{await scoutStorage.giveSecret(run.house,run.id,key,value);},
    collect: async (run,files)=>{const result=await scoutArtifacts.collect(run,files);for(const file of await scoutArtifacts.ownerFiles(run,result.map(f=>f.id))){const key=`${run.id}/${file.id}`;if(scoutPostedFiles.has(key))continue;await chat.sendAttachment(run.house,run.id,{kind:"document",name:file.name,bytes:file.bytes});scoutPostedFiles.add(key);}return result;},
    file: (run,name)=>scoutArtifacts.file(run,name),
    passFiles: (run,files)=>scoutArtifacts.pass(run,files,inboxes,placed.find(p=>p.house===run.house&&p.pet===run.parent)?.agent.home??"/home/agent"),
    title: (house,pet)=>{const found=appliedHousehold?.houses.find(h=>h.name===house)?.pets.find(p=>p.name===pet);return found?petDisplay(found):pet;},
    fileNames: async (run,ids)=>Object.fromEntries((await scoutArtifacts.list(run)).filter(f=>ids.includes(f.id)).map(f=>[f.id,f.name])),
    setupProgress: async run=>{
      // Its VM answers once booted; the setup log fills as its capabilities install.
      const log=await pets.exec(run.house,run.id,3_000)(["bash","-lc","test -d ~/environment && { tail -n 5 ~/environment/setup.log 2>/dev/null || true; }"]).catch(()=>undefined);
      if(!log?.ok)return undefined;
      return log.output.split("\n").map(line=>line.trim()).filter(Boolean).at(-1)??"";
    },
    setupFailure: async run=>{
      const result=pets.environmentSetupResult(run.house,run.id);
      if(result?.status!=="failed")return undefined;
      const log=await pets.exec(run.house,run.id,20_000)(["bash","-lc","tail -n 40 ~/environment/setup.log 2>/dev/null"]).catch(()=>undefined);
      return `Setup failed. Last lines:\n${(log?.output??"").slice(-3000)}`;
    },
    log: text=>events.info(text),
  });
  const capabilities = new Capabilities(config, records, () => applyConfig());
  // Scouts bots propose: a notice in the bot's chat when one is saved, an internal notice to it once the owner decides.
  const scoutDrafts = new ScoutDrafts({ config, store: records, capabilities, applied: () => applyConfig(),
    announce: (house, pet, text) => chat.announce(house, pet, text),
    rewrite: (house, notice, text) => chat.rewrite(house, notice, text),
    send: (house, pet, text) => { delivery.send(house, pet, { origin: "internal", text }); },
    title: (house, pet) => { const found = appliedHousehold?.houses.find(h => h.name === house)?.pets.find(p => p.name === pet); return found ? petDisplay(found) : pet; },
  });
  const drafting = mayDraft(() => appliedHousehold?.houses);
  // A test's output is its install log: whatever went into the VM (a `via: "vm"` key) is masked, by the run while it
  // lives and by the workspace's secrets as configured, before it is kept and again when it is read.
  const capabilityTests = new CapabilityTests({store:records,
    secrets:()=>appliedHousehold?householdSecrets(appliedHousehold):[],
    launch:async(house,capability)=>{const r=await scouts.launchProbe(house,capability);return {
    result: async()=>{const setup=pets.environmentSetupResult(house,r.id);const log=await pets.exec(house,r.id,30_000)(["bash","-lc","tail -n 200 ~/environment/setup.log 2>/dev/null"]).catch(()=>undefined);return {ok:setup?.status!=="failed",output:scouts.redact(house,r.id,log?.output??"")};},
    close:()=>scouts.end(r,"cancelled"),
  };}});
  const histories = new History((house, pet) => chat.conversation(house, pet), records, history);
  // Claude sign-ins: made and renewed by Claude Code in throwaway VMs that reach only Claude's sign-in hosts.
  const signinStore = new SigninStore(claudeAuthRoot(paths.configFile));
  const signinState = new SigninState();
  // The harness Household's own sign-ins run on: its sign-in VMs, and the keys its marker names.
  const signinAgent = agents.get("claude-code-tmux");
  const utilities = new Map<string, SubjectSpec & { subject: AgentSubject }>();
  const launchSigninVm = async (mode: "signin" | "renew", progress?: (phase: SigninPhase) => void): Promise<SigninVm> => {
    if (!appliedHousehold) throw new HouseholdError("Household is still starting: try again in a moment");
    if (appliedHousehold.houses.some((house) => house.name === UTILITY_SUBJECT)) throw new HouseholdError(`a workspace is named '${UTILITY_SUBJECT}', which Household keeps for its own sign-in VMs: rename it to sign in to Claude`);
    const adapter = signinAgent;
    if (!adapter) throw new HouseholdError("this Household has no Claude Code harness");
    const pet = `u-${randomBytes(5).toString("hex")}`;
    utilities.set(pet, utilitySubject(pet));
    const network = () => enqueue(() => appliedHousehold ? applyNetwork(appliedHousehold, placed) : Promise.resolve());
    const release = async () => { utilities.delete(pet); await network().catch(() => {}); };
    try {
      await network();
      const vm = await pets.runUtility(adapter, { house: UTILITY_SUBJECT, pet }, { HOUSEHOLD_UTILITY: mode }, progress);
      return { exec: vm.exec, close: async () => { await vm.close().catch(() => {}); await release(); } };
    } catch (error) {
      await pets.removeUtility(pet).catch(() => {}); // this one only: another key's may be mid-renewal
      await release();
      throw error;
    }
  };
  // Each harness's sign-ins go to their own keeper: the sign-in harness's are renewed in its VMs, the others' on the host.
  const signinKeeper: Keeper = (options) => startClaudeRefresh(options, { store: signinStore, state: signinState, launch: () => launchSigninVm("renew") });
  const keepers = new Map([...(signinAgent ? [[signinAgent.name, signinKeeper] as const] : []), ...hostKeepers(paths.configFile, hostLoginRefresher())]);
  const subscriptionKeys = new SubscriptionKeys(paths.gatewaySecretsDir, (text) => events.error(text), keepers);
  const claudeSignins = new ClaudeSignins({
    store: signinStore,
    state: signinState,
    launch: (progress) => launchSigninVm("signin", progress),
    // A sign-in may replace only a sign-in: never quietly another kind of key (and its bots' harness with it).
    refuse: async (name) => {
      const existing = (await config.load()).keys.find((key) => key.name === name);
      return existing && !isMarkerOf(agents, signinAgent, existing) ? `key '${name}' exists and is not a Claude sign-in: choose another name` : undefined;
    },
    saveKey: async (name, value, account) => {
      const note = `Claude sign-in: ${[account.email, account.orgName].filter(Boolean).join(" · ")}`;
      if ((await config.load()).keys.some((key) => key.name === name)) await config.updateKey(name, { provider: "anthropic", value, note });
      else await config.addKey(name, { provider: "anthropic", value, note });
      // Saved either way: a reload that fails says so in the log, not as a failed sign-in.
      await applyConfig().catch(() => {});
    },
  });
  // What each subscription key has left, read off the gateway; a used-up key's requests stop there (keys.<k>.allowOverage lets them go on).
  const allowances = new KeyAllowances(records, (text) => events.info(text));
  // When keys and secrets were added and replaced: the config keeps no times, so each reload notes what changed.
  const credentialTimes = new CredentialTimes(records, credentialKey);
  const generatedTokens = new GeneratedTokens(records, credentialKey);
  // Noted from every write of the config under its lock, and from the current config at each reload: never a snapshot.
  const credentials = reconcileCredentials(config, credentialTimes, generatedTokens);
  let appliedHousehold: Household | undefined;
  const connectorWrites = new ConnectorWrites(records, { ask: async (caller, write, signal) => {
    const answer = await chat.ownerCard(caller.house, caller.pet, connectorWriteCard(write), signal);
    return answer === "approved" || answer === "denied" ? answer : undefined;
  } });
  const mailInboxFiles = new PetInboxFiles(homesDirectory(paths));
  const mailOutboxFiles = new PetOutboxFiles(homesDirectory(paths));
  const mailConnectors = new MailConnectors(records, {
    read: (caller, path, max) => mailOutboxFiles.read(petVolume(caller.house, caller.pet), path, max),
    save: (caller, name, bytes) => mailInboxFiles.save(petVolume(caller.house, caller.pet), new Date().toISOString().slice(0, 10), name, bytes),
  }, { ask: async (caller, send, signal) => {
    const answer = await chat.ownerCard(caller.house, caller.pet, mailApprovalCard(send), signal);
    return answer === "approved" || answer === "denied" ? answer : undefined;
  } }, undefined, undefined, connectorWrites);
  const mailRoutes = mailConnectorRoutes(mailConnectors);
  const microsoftConnectors = new MicrosoftConnectors(records, undefined, undefined, undefined, connectorWrites);
  const microsoftRoutes = microsoftConnectorRoutes(microsoftConnectors);
  const googleConnectors = new GoogleConnectors(records, undefined, undefined, undefined, connectorWrites, {
    read: (caller, path, max) => mailOutboxFiles.read(petVolume(caller.house, caller.pet), path, max),
    save: (caller, name, bytes) => mailInboxFiles.save(petVolume(caller.house, caller.pet), new Date().toISOString().slice(0, 10), name, bytes),
  });
  const slackInboxFiles = new PetInboxFiles(homesDirectory(paths));
  const slackOutboxFiles = new PetOutboxFiles(homesDirectory(paths));
  const slackConnectors = new SlackConnectors(records, undefined, undefined, undefined, {
    read: (caller, path, max) => slackOutboxFiles.read(petVolume(caller.house, caller.pet), path, max),
    save: (caller, name, bytes) => slackInboxFiles.save(petVolume(caller.house, caller.pet), new Date().toISOString().slice(0, 10), name, bytes),
  }, connectorWrites);
  const googleRoutes = googleConnectorRoutes(googleConnectors);
  const slackRoutes = slackConnectorRoutes(slackConnectors);
  const whatsappInboxFiles = new PetInboxFiles(homesDirectory(paths));
  const whatsappOutboxFiles = new PetOutboxFiles(homesDirectory(paths));
  const whatsappConnectors = deps.whatsapp ? new WhatsAppConnectors(records, deps.whatsapp, {
    read: (caller, path, max) => whatsappOutboxFiles.read(petVolume(caller.house, caller.pet), path, max),
    save: (caller, name, bytes) => whatsappInboxFiles.save(petVolume(caller.house, caller.pet), new Date().toISOString().slice(0, 10), name, bytes),
  }, connectorWrites, undefined, undefined, text => events.info(text)) : undefined;
  const whatsappRoutes = whatsappConnectors ? whatsappConnectorRoutes(whatsappConnectors) : async () => undefined;
  const houseInboxes = new HouseInboxes(records, { post: (h, i, e) => chat.postInbox(h, i, e), pet: (h, i, p, e, at) => chat.deliverInbox(h, i, p, e, at) }, deps.inboxPoller, undefined, deps.inboxEvents, credentialKey);
  const crons = deps.crons ? new Crons(deps.crons, delivery,
    (house, pet) => placed.some((item) => item.house === house && item.pet === pet && profileOf(item).crons),
    (message) => events.info(message), undefined,
    (house, pet) => placed.some(item => item.house === house && item.pet === pet && item.enabled !== false) && !delivery.isSuspended(house, pet)) : undefined;
  let subjects: StatusReport["subjects"] = [];
  const modelCatalog = new AgentModels({
    agents, configured: () => config.load(), applied: () => ({ keys: appliedHousehold?.keys ?? [], pets: placed }),
    exec: (house, pet) => pets.exec(house, pet), cacheFile: join(paths.stateDir, "model-catalog.json"),
    log: (text) => events.error(text),
  });
  let statusProbe: { placed: PlacedPet[]; result: Promise<PetStatus[] | undefined> } | undefined;
  let statusCache: { placed: PlacedPet[]; statuses: PetStatus[]; at: number } | undefined;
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
    return {
      state, subjects, ...(kept.length ? { kept } : {}), ...(unreadable.broken || unreadable.entries ? { deletionRecords: unreadable } : {}),
      pets: shown ?? placed.map(({ house, pet, agent }) => ({ house, pet, agent: agent.name, container: petContainer(house, pet), state: "unknown" })),
      web: webStatus(), ...(operations.length ? { operations } : {}), ...(!shown ? { petStatusUnavailable: true as const } : {}),
      ...(cached ? { petStatusAgeMs: Math.max(0, Date.now() - cached.at) } : {}),
      ...(pets.storageMoved() ? { storageMoved: pets.storageMoved()! } : {}),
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
    const run = queue.then(job).finally(() => { queued--; });
    queue = run.catch(() => {});
    return run;
  };
  // Pets reach the agent API only through the gateway relay, which presents this run's secret.
  const secret = randomBytes(32).toString("hex");
  let access: AgentApiAccess;
  // Who each caller of the agent API is (`profileOfCaller`): the agents whose tokens the gateway holds, published with
  // them (`applyNetwork`). Empty until the first network is applied, as the gateway's tokens are.
  let directory = agentDirectory([], [], []);
  /** Names whose old VM a deletion just removed: their next token is a new one (`WantedToken.fresh`), once published. */
  const freshTokens = new Set<string>();
  const specsOf = (household: Household, wanted: PlacedPet[]) => [...household.houses.map((house) => {
    const spec = houseSubject(house, wanted);
    return { ...spec, grants: networkRequests.petGrants(house.name).filter(g=>!scouts.isScout({house:house.name,pet:g.pet})) };
  }), ...agentSubjects(wanted, settingUp).map((spec) => ({ ...spec, grants: networkRequests.petGrants(spec.subject.house).filter((g) => g.pet === spec.subject.pet) }))];
  const applyNetwork = async (household: Household, wanted: PlacedPet[]) => {
    const staged = await subscriptionKeys.prepare(wanted, household.keys, household.houses);
    try {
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
      const credentials = { ...staged.credentials, pets: [
        ...staged.credentials.pets.map(each => ({ ...each, ...placement(each.house, each.pet), ...(freshTokens.has(`${each.house}/${each.pet}`) ? { fresh: true as const } : {}) })),
        ...own.map(({ subject }) => ({ house: subject.house, pet: subject.pet, credentials: [], placement: placementOf(PROFILES.utility) })),
      ] };
      const result = await network.reconcile([...specsOf(household, wanted), ...own], credentials, access);
      for (const pet of wanted) freshTokens.delete(`${pet.house}/${pet.pet}`);
      // The same agents the gateway now has tokens for, at the same step, with those tokens: a pet the relay lets through
      // is in it, and only the token published for it now, issued for the placement it has there, gets its profile.
      directory = agentDirectory(wanted, own.map(({ subject }) => ({ house: subject.house, pet: subject.pet })), result.tokens);
      notePlacements(wanted);
      subjects = result.subjects;
      staged.commit();
      allowances.follow(wanted, household.keys, household.timezone);
    } catch (error) {
      staged.cancel();
      throw error;
    }
  };
  // Its install scripts have run: its install hosts close (open tunnels to them too) before its agent starts. This
  // runs inside the reload that starts its VM, after it applied the network: the policy as applied, minus those hosts.
  // Applied in full, keys prepared afresh: credentials kept from that apply hold tokens minutes old by now, and writing
  // them again would put back one a refresher has replaced meanwhile.
  // Once, as Household moves a pet's instruction link (an update, a harness switch): its session started from the
  // old one, and its notes may still name it.
  pets.instructionsMoved = (house, pet, path, retired) => {
    delivery.send(house, pet, { origin: "internal", text: instructionsMovedNotice(path, retired) });
  };
  pets.scoutSetupDone = async (house, pet) => {
    if (!scoutSetup.delete(`${house}/${pet}`) || !appliedHousehold) return;
    await applyNetwork(appliedHousehold, placed);
  };
  const networkRequests = new NetworkRequests({
    clock: deps.networkClock,
    store: records,
    policy: (house, pet) => {
      const configured = appliedHousehold?.houses.find(({ name }) => name === house);
      const own = placed.find((p) => p.house === house && p.pet === pet && profileOf(p).network === "own");
      if (own) return agentSubjects([own], settingUp)[0]?.policy;
      return configured?.pets.some(({ name }) => name === pet) ? houseSubject(configured, placed).policy : undefined;
    },
    petTitle: (house, pet) => petDisplay(appliedHousehold?.houses.find(({ name }) => name === house)?.pets.find(({ name }) => name === pet) ?? { name: pet }),
    screen: (domain) => screenHost(domain, deps.networkResolve ?? systemResolve, ownAddresses, undefined, true),
    choose: (house, pet, card, signal) => chat.ownerCard(house, pet, card, signal),
    notice: (house, pet, text) => chat.notice(house, pet, text),
    deferScreen: (house,pet)=>!!scouts.run(house,pet),
    // A routine scout run: its card says its pet's messages reached it unreviewed, and an allow ends routine at once.
    facts: (house,pet)=>scouts.networkFacts(house,pet),
    allowed: (house,pet)=>scouts.grantDecided(house,pet),
    // A scout's grants last for its run only: its card has no "forever" (its network is its capabilities').
    permanent: async (house, domain, pet, lan) => { if (pet && scouts.run(house, pet)) throw new Error("A scout's network comes from its capabilities"); await (lan ? config.allowHost(house, domain) : config.grantHost(house, domain)); },
    changed: () => enqueue(async () => {
      if (!appliedHousehold) return;
      const latest = await config.load();
      // Only network settings change here: approvals and expiry never restart pets or their dialogs.
      const household = { ...appliedHousehold, houses: appliedHousehold.houses.map((house) => ({
        ...house, network: latest.houses.find(({ name }) => name === house.name)?.network ?? house.network,
      })) };
      await applyNetwork(household, placed);
      appliedHousehold = household;
    }),
  });
  // Secrets affect gateway substitution immediately. Placeholder env vars refresh at the next VM start.
  const applySecrets = () => enqueue(async () => {
    if (!appliedHousehold) throw new HouseholdError("Household is not ready");
    const latest = await config.load();
    await credentials.now();
    const household = { ...appliedHousehold, houses: appliedHousehold.houses.map(house => ({ ...house, secrets: latest.houses.find(each => each.name === house.name)?.secrets ?? [] })) };
    const refreshed = placePets(agents, scouts.expanded(sideworkers.expanded(placeable(latest).household)), knownChannelKinds());
    const wanted = placed.map(pet => ({ ...pet, secrets: refreshed.find(p=>p.house===pet.house&&p.pet===pet.pet)?.secrets ?? [] }));
    await applyNetwork(household, wanted);
    appliedHousehold = household;
    placed = wanted;
  });
  const secretRequests = new SecretRequests({
    house: name => appliedHousehold?.houses.find(house => house.name === name),
    secrets: name => appliedHousehold?.houses.find(house => house.name === name)?.secrets ?? [],
    save: async (house, name, value, hosts, env, header) => {
      await config.addSecret(house, name, { value, hosts, env, header });
      await applySecrets();
    },
    update: async (house, name, fields, expected) => {
      // The owner approved this on a card that showed the new hosts: the value is kept for them.
      await config.updateSecret(house, name, fields, { expected, keptFor: "owner card" });
      await applySecrets();
    },
    remove: async (house, name, expected) => {
      await config.removeSecret(house, name, expected);
      await applySecrets();
    },
    choose: (house, pet, card, signal) => chat.ownerCard(house, pet, card, signal),
    notice: (house, pet, text) => chat.secretNotice(house, pet, text),
    notify: (house, pet, text) => { delivery.send(house, pet, { origin: "internal", text }); },
    log: text => events.info(text),
  });
  // Worked out again at every use: msb reads its config on every call, so its storage can move at any time.
  pets.protectFolders(() => protectedFolderList(paths));
  // A bot's requests for host folders: each approved in the chat, applied once the bots it touches finish their turns.
  const volumeRequests = new VolumeRequests({
    house: name => appliedHousehold?.houses.find(house => house.name === name),
    current: async name => (await config.load()).houses.find(house => house.name === name),
    volumes: () => (appliedHousehold?.houses ?? []).flatMap(house => (house.volumes ?? []).map(volume => ({ ...volume, house: house.name }))),
    protectedDirs: () => protectedFolders(paths),
    msbShareCheck: (share) => pets.msbIsolation([share]),
    write: async (house, name, volume, expected) => {
      if (volume) await config.putVolume(house, name, { path: volume.path, access: volume.access, bots: volume.bots, note: volume.note }, { create: expected === null, expected });
      else await config.removeVolume(house, name, expected ?? undefined);
      await applyConfig();
    },
    affected: async (house, bots) => {
      const states = await pets.status(placed);
      return placed.filter(p => p.house === house && (bots.includes(p.pet) || (profileOf(p).volumes === "parent" && bots.includes(profileOf(p).parent!))) && states.some(s => s.house === house && s.pet === p.pet && s.state === "running")).map(p => p.pet);
    },
    prepareRestart: (house, pet, notice) => delivery.prepareRestart(house, pet, undefined, "restart", notice),
    choose: (house, pet, card, signal) => chat.ownerCard(house, pet, card, signal),
    notify: (house, pet, text) => { delivery.send(house, pet, { origin: "internal", text }); },
    log: text => events.info(text),
    botErrors: botError,
  });
  const scoutSecretRequests = new ScoutSecretRequests(scouts,async(c,text)=>{if(!await chat.liveNotice(c.house,c.pet,text))throw new Error("The scout's thread is not available yet");},text=>events.info(text));
  chat.setSecretRequests({handle:async input=>await scoutSecretRequests.handle(input)||await secretRequests.handle(input)});
  // A preview dials into its VM with msb exec, started through every check a launch passes (fence, pin, isolation).
  const previewGateway = new PreviewGateway((machine, port) => dialPreviewVm(machine, port, (args) => pets.msbStream(args)));
  const previews = new Previews({
    house: name => appliedHousehold?.houses.find(h => h.name === name),
    ready: async caller => (await pets.status(placed)).some(p => p.house === caller.house && p.pet === caller.pet && p.state === "running"),
    open: (caller, port, settings, signal) => previewGateway.open({ machine: petContainer(caller.house, caller.pet), port, ...settings, signal }),
    choose: (caller, card, signal) => chat.ownerCard(caller.house, caller.pet, card, signal),
    notify: (caller, text) => { delivery.send(caller.house, caller.pet, { origin: "internal", text }); },
    log: (caller, text) => events.info(`bot ${caller.house}/${caller.pet}: preview ${text}`),
    botErrors: botError,
  });
  pets.onBeforeStop((house, pet) => previews.closePet({ house, pet }));
  pets.progress.onSlow = operation => {
    const target = operation.house && operation.pet ? `bot ${operation.house}/${operation.pet}` : "Household";
    const text = `${target}: still waiting for ${operation.phase} after ${Math.floor(operation.elapsedMs / 1000)}s${state === "starting" ? "; startup is incomplete and scheduled tasks are waiting" : ""}`;
    events.error(text);
    const targets = operation.house && operation.pet ? [{ house: operation.house, pet: operation.pet }]
      : (appliedHousehold?.houses ?? []).flatMap(house => {
        const pet = house.pets.find(pet => pet.enabled !== false && roleOf(pet) === "bot");
        return pet ? [{ house: house.name, pet: pet.name }] : [];
      });
    for (const { house, pet } of targets) void chat.notice(house, pet, text).catch(() => {});
  };
  pets.onLog({ info: (text) => events.info(text), error: (text) => events.error(text) });
  // A reload that restarts a bot says why: what in its launch changed (names only), or a new image or mounts.
  pets.onRelaunch((house, pet, why) => events.info(`bot ${house}/${pet}: restarting to apply ${why.kind === "recreate" ? "a new image or mounts" : why.changed?.length ? `changed ${why.changed.join(", ")}` : "a changed launch configuration"}`));
  const lifecycleTitle = (house: string, pet: string) => petDisplay(appliedHousehold?.houses.find(item => item.name === house)?.pets.find(item => item.name === pet) ?? { name: pet });
  const announceStopped = async ({ house, pet }: { house: string; pet: string }) => {
    events.info(`bot ${house}/${pet} stopped`);
    await chat.notice(house, pet, `${lifecycleTitle(house, pet)} stopped.`);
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
      else if (!start.ready) events.error(`${name} ${notReady(start)}`);
      const title = lifecycleTitle(start.house, start.pet);
      await pets.progress.run("sending started notice", () => chat.notice(start.house, start.pet, start.ready ? degraded ? `${title}: ${degraded}` : `${title} started.` : start.exited
        ? `${title}: the VM is up, but the agent stopped while starting${compact(start.output ?? "") ? ` (${compact(start.output!)})` : ""}. \`house bot restart ${start.house} ${start.pet}\``
        : `${title}: the VM is up, but the agent is not responding. \`house bot attach ${start.house} ${start.pet}\``), start);
      const parent = sideworkers.worker(start.house, start.pet)?.parent;
      const restarted = start.ready ? sideworkers.restartNotice(start.house, start.pet) : undefined;
      if (restarted) delivery.send(start.house, start.pet, { origin: "internal", text: restarted });
      if (start.ready && setupResult?.status === "failed" && setupResult.attempted !== false) {
        delivery.send(start.house, start.pet, { origin: parent ? "internal" : "cli", text: parent ? `Household: Your inherited setup script failed. Inspect ~/environment/setup.log as diagnostic data. Ask parent ${parent} through house_send to repair the shared script, then call environment_setup to retry. Do not retry unchanged failures indefinitely.` : ENVIRONMENT_SETUP_RECOVERY_PROMPT });
        void chat.notice(start.house, start.pet, "The setup script failed. The agent will look into it and run it again.");
      }
      if (start.ready && pets.environmentSetupResult(start.house, start.pet, "onStart")?.status === "failed") {
        void chat.notice(start.house, start.pet, "The on-start script failed. The agent will look into it.");
        delivery.send(start.house, start.pet, { origin: parent ? "internal" : "cli", text: parent ? `Household: Your inherited on-start script failed. Inspect ~/environment/on-start.log as diagnostic data. Ask parent ${parent} through house_send to repair the shared script, then call environment_on_start to retry. Do not retry unchanged failures indefinitely.` : "Household: On start failed. Inspect ~/environment/on-start.log and on-start.status as diagnostic data. Use environment_get and environment_update({onStart}) to repair, then environment_on_start to retry. Do not retry unchanged failures indefinitely. Your agent is still running." });
      }
    }
    return results;
  };
  config.resourceAllocations = house => [...sideworkers.allocations(house), ...scouts.allocations(house), ...pets.resourceAllocations(house)];
  /** `loaded`: the config at the start. Resolves to the channels that could not open, one line each. */
  /** What inboxes queued for a bot that has left them, or that are paused or gone, is not to come any more. */
  const withdrawInboxEvents = (houses: Household["houses"]) => {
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
    const listed = pets.kept(placed).map((vm): KeptVm => {
      const intent = intents.find((each) => named(vm.house, vm.pet)(each) && each.vm === vm.vm);
      return { ...vm, ...(intent ? { deletion: deletionView(intent) } : {}) };
    });
    const left = intents.filter((intent) => !listed.some((vm) => named(intent.house, intent.pet)(vm) && vm.vm === intent.vm)).map((intent): KeptVm => ({
      house: intent.house, pet: intent.pet, state: placed.some((each) => each.house === intent.house && each.pet === intent.pet) ? "placed" : "gone",
      ...(intent.vm ? { vm: intent.vm } : {}), deletion: deletionView(intent),
    }));
    return [...listed, ...left];
  };
  // Removals run on the reload queue, after a fresh listing of the VMs: no VM is created meanwhile, and none is missed.
  const removal: Omit<RemovalDeps, "config"> = {
    deletions, exclusive: (job) => enqueue(async () => { await pets.inventory(); return job(); }), kept: keptVms,
    outcome: (id, pet) => outcomeOf(pet, deletions.all().find((intent) => intent.id === id), endedOutcomes.get(id)),
    busy: () => queued > 0, vm: (house, pet) => pets.vmOf(house, pet),
    // By the placement its VM was launched for; else by a worker's record or a run under the name; else a bot's.
    roleOf: (house, pet) => {
      const recorded = pets.vmOf(house, pet)?.placement?.split("/")[0];
      if (recorded === "bot" || recorded === "sideworker" || recorded === "scout") return recorded;
      return sideworkers.worker(house, pet) ? "sideworker" : scouts.run(house, pet) ? "scout" : "bot";
    }, vms: (house) => pets.vmsOf(house), heldByHelper: (house, pet) => !!sideworkers.worker(house, pet) || scouts.holdsName(house, pet) };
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
    // One snapshot of what to delete: its names' access is revoked, and exactly those intents are carried out. One
    // asked while the revocation is published waits for the next reload (held back meanwhile: still in force).
    const snapshot = deletions.active();
    // Their access first: an agent placed now under a name to delete loses its token, published (gateway and
    // directory), before its VM is touched. A failure stops here, deleting nothing.
    const asked = new Set(snapshot.map((intent) => `${intent.house}/${intent.pet}`));
    if (appliedHousehold && placed.some((pet) => asked.has(`${pet.house}/${pet.pet}`))) {
      const kept = placed.filter((pet) => !asked.has(`${pet.house}/${pet.pet}`));
      await applyNetwork(appliedHousehold, kept);
      placed = kept;
    }
    for (const taken of snapshot) {
      // As the records have it now (a phase moved on by an earlier pass is not redone); gone or set aside: nothing.
      const intent = deletions.active().find((each) => each.id === taken.id);
      if (!intent) continue;
      const what = `bot ${intent.house}/${intent.pet}`;
      try {
        const result = await pets.deleteVm({ house: intent.house, pet: intent.pet, ...(intent.vm ? { vm: intent.vm } : {}), ...(intent.disk ? { disk: intent.disk } : {}), phase: intent.phase === "proposed" ? "asked" : intent.phase }, (phase, disk) => deletions.mark(intent.id, phase, disk));
        if ("skipped" in result) {
          ended(intent.id, { pet: intent.pet, vm: "skipped", disk: "kept", note: result.skipped });
          deletions.skip(intent.id, result.skipped);
          events.error(`${what}: not deleted, ${result.skipped}; nothing of it was removed`);
          continue;
        }
        // Whatever is placed under its name next gets a new token: never the one the deleted VM had.
        freshTokens.add(`${intent.house}/${intent.pet}`);
        // The helper first, for good: a sideworker's record gone, a scout run ended, both written before the intent is
        // done. A failure (or a crash) between leaves the intent in force: the name stays held, and the next reload
        // retires it again, then clears the intent; never a live record left to bring the VM back.
        if (roleOfIntent(intent) === "sideworker") sideworkers.vmDeleted(intent.house, intent.pet);
        if (roleOfIntent(intent) === "scout") scouts.vmDeleted(intent.house, intent.pet);
        ended(intent.id, { pet: intent.pet, vm: result.vm, disk: result.disk, ...(result.diskKept ? { note: `its disk ${result.diskKept} is kept: nothing proves whose it is` } : {}) });
        if (result.diskKept) {
          deletions.keepDisk(intent.id, result.diskKept);
          events.error(`${what}: its VM was deleted; its Docker disk ${result.diskKept} is kept, as nothing proves whose it is any more`);
        } else deletions.done(intent.id);
        carriedOut.push(intent);
        if (result.vm === "deleted" && result.disk === "deleted") events.info(`removed ${petContainer(intent.house, intent.pet)} and its Docker disk, as asked (its home volume stays)`);
        else if (!result.diskKept) events.info(`${what}: its VM ${result.vm === "deleted" ? "was deleted" : "was gone already"}; its Docker disk ${result.disk === "deleted" ? "deleted" : "kept: not proven its"}`);
      } catch (error) {
        try { deletions.fail(intent.id, loggable(error)); } catch { /* it stays as it was, and is tried again all the same */ }
        logFailure(() => `${what}: its VM and Docker disk could not be deleted yet (each reload tries again): ${loggable(error)}`);
      }
    }
    // A helper deleted now is never placed again in this reload, whenever it was asked: a helper has no "put back".
    const held = heldForDeletion(before, carriedOut, deletions.active());
    for (const intent of carriedOut) if (roleOfIntent(intent) !== "bot") held.add(`${intent.house}/${intent.pet}`);
    return held;
  };
  const reload = () =>
    enqueue(async () => {
      // microsandbox's storage moved since the start (or had no baseline then): nothing of this reload runs, no deletion
      // and no VM step (each would run msb); the running VMs are left as they are until Household is restarted.
      const moved = pets.storageMoved();
      if (moved) { events.error(moved); return [moved]; }
      // The deletions in force before the config is read: one carried out now for a name this config places was asked
      // before that name was put back, so the name gets a new VM (`heldForDeletion`). The config is read here, in the job.
      const before = new Set(deletions.active().map((intent) => intent.id));
      const configured = await config.load();
      await credentials.now();
      // Removals cut off between their intent and their config edit: in force if the edit landed, dropped if not.
      for (const id of deletions.settle(configured, await config.digest())) before.add(id);
      for (const house of configured.houses) {
        // Helpers being removed do not count here: closing them is how an owner gets back under the budget, and each
        // close reloads; counting them would refuse that reload too.
        const allocations = (config.resourceAllocations?.(house.name) ?? []).filter(a => a.state !== "closing" && a.state !== "cleanup");
        const budget = workspaceBudget(house, allocations);
        const previous = appliedHousehold?.houses.find(h => h.name === house.name);
        const before = workspaceBudget(previous ?? { ...house, pets: house.pets.filter(p => p.enabled === false) }, allocations);
        for (const key of ["cpus", "memoryMiB"] as const) {
          const excess = budget.reserved[key] + budget.helpers[key] - budget.total[key];
          const oldExcess = before ? before.reserved[key] + before.helpers[key] - before.total[key] : 0;
          if (excess > Math.max(0, oldExcess) || excess > 0 && house.pets.some(p => p.enabled !== false && previous?.pets.some(old => old.name === p.name && old.enabled === false))) throw new HouseholdError(`Workspace '${house.name}' resource budget exceeded (${key}); close helpers or increase capacity before reloading.`);
        }
      }
      const { household: allowed, clashes } = placeable(configured);
      for (const clash of clashes) events.error(clash);
      const checked = scouts.expanded(sideworkers.expanded(allowed));
      placePets(agents, checked, knownChannelKinds()); // before any docker work: an unknown agent or key changes nothing
      assertOwners(checked.houses); // nor an owner id typed wrong
      // Deletions before anything is placed: a name whose VM is still to be deleted is not placed (nor its sideworkers),
      // with no token, directory entry or mailbox, until it is.
      const held = await runDeletions(before);
      // The helpers again, as the deletions left them: a run they ended (`Scouts.vmDeleted`), a record they removed, is
      // not in it, so nothing deleted or ended now is placed. Checked again as before any VM work.
      const candidate = scouts.expanded(sideworkers.expanded(allowed));
      placePets(agents, candidate, knownChannelKinds()); // again: the deletions may have ended helpers, and nothing placed is unchecked
      // Names whose removal waits for the owner's confirmation: their helpers (sideworkers, scout runs) are not placed
      // meanwhile, held with them (`Deletions.hold`): stopped and kept, no token. (A bot put back under such a name is
      // the owner's: it runs; the record waits for their Retry or Forget.)
      const waiting = new Set(deletions.all().filter((intent) => intent.needsOwner !== undefined).map((intent) => `${intent.house}/${intent.pet}`));
      const deletionWarnings: string[] = [];
      const composed = held.size === 0 && waiting.size === 0 ? candidate : { ...candidate, houses: candidate.houses.map((house) => {
        const key = (name: string) => `${house.name}/${name}`;
        const names = new Set<string>();
        for (const pet of house.pets) {
          const parent = pet.sideworker?.parent ?? pet.scout?.parent;
          if (held.has(key(pet.name)) || (pet.sideworker && held.has(key(pet.sideworker.parent)))) {
            names.add(pet.name);
            if (deletions.has(house.name, pet.name)) deletionWarnings.push(`workspace ${house.name}: bot ${pet.name} is not started until its old VM is deleted (house doctor says how that goes)`);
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
      const wanted = placePets(agents, household, knownChannelKinds());
      // Inboxes first: an inbox left, paused or removed checks and queues nothing more while the rest of the reload
      // (VMs, channels) takes its time, and what it queued for a bot is withdrawn now (and once more at the end). Only
      // inboxes already running in the same channel: a new one waits for its channel and bots, at the end.
      houseInboxes.setHouses(houses.map((house) => {
        const before = appliedHousehold?.houses.find(({ name }) => name === house.name)?.inboxes ?? [];
        return { ...house, inboxes: (house.inboxes ?? []).filter((inbox) => before.some((old) => old.name === inbox.name && old.channel === inbox.channel)) };
      }));
      withdrawInboxEvents(houses);
      for (const pet of wanted) if (pet.enabled === false) await delivery.suspend(pet.house, pet.pet);
      // A pet gone from the config keeps no grant: the network applied next has none of its. One withheld for an
      // overlapping share only (a temporary hold) keeps its grants and its requests waiting: it is still configured.
      const keep = placePets(agents, composed, knownChannelKinds());
      networkRequests.setPets(keep);
      // Nor drafts, nor their outcome notices: a bot made again under its name inherits none. Never in a reload's way.
      try { scoutDrafts.prune(configured); } catch (error) { events.error(`scout drafts not pruned: ${(error as Error).message}`); }
      secretRequests.setPets(keep);
      volumeRequests.setPets(keep);
      googleConnectors.setHouses(houses);
      microsoftConnectors.setHouses(houses);
      mailConnectors.setHouses(houses);
      slackConnectors.setHouses(houses);
      whatsappConnectors?.setHouses(houses);
      await previews.reconcile(houses);
      await applyNetwork(household, wanted);
      timezone = householdTimezone(household.timezone);
      crons?.setTimezone(timezone);
      appliedHousehold = household;
      events.info(`reconciled: ${subjects.map((s) => subjectHouse(s.subject)).join(", ") || "no workspaces"}`);
      placed = wanted;
      // Back to back: a channel's first message must find its pet's mailbox, and the mailboxes' notices the channel.
      await pets.progress.run("opening chat channels", () => chat.setHouses(houses));
      scouts.opened(); // a starting scout's thread exists now: its card goes up before its VM boots
      delivery.setPets(wanted);
      const warnings = [...clashes, ...deletionWarnings, ...guarded.warnings, ...houses.flatMap((house) =>
        house.channels.flatMap((channel) => {
          const problem = chat.problem(house.name, channelKey(channel));
          return problem === undefined ? [] : [`workspace ${house.name}, channel ${channelName(knownChannelKinds(), channel)}: ${problem}`];
        }),
      )];
      // Nothing is deleted here (that was `runDeletions`'): a VM this reload does not place is stopped and kept. One read
      // of the VMs, after the deletions, which reconcile goes by.
      const inventory = await pets.progress.run("reading VM inventory", () => pets.inventory());
      const { started, stopped, failed } = await pets.reconcile({ wanted, inventory }, announceStopped);
      for (const pet of started) delivery.restarted(pet.house, pet.pet); // before anything reaches the new session
      for (const { house, pet } of stopped) events.info(`bot ${house}/${pet}: stopped, not in the config; its VM and Docker disk are kept: delete it with \`house bot remove ${house} ${pet}\` or add it back`);
      // Not the reload's failure: a kept VM has no gateway token, so it reaches nothing meanwhile; a pet not placed on
      // a VM (its name taken, or its VM no longer the one read) is tried again on the next reload.
      for (const { house, pet, what, error } of failed) logFailure(() => `bot ${house}/${pet}: ${what === "stop" ? "not in the config, and its VM could not be stopped" : "not started"}: ${loggable(error)}`);
      await pets.progress.run("checking existing agent dialogs", () => delivery.adopt(wanted.filter((pet) => pet.enabled !== false && !started.includes(pet))));
      const recovering = wanted.filter((pet) => pet.enabled !== false && !started.includes(pet) && delivery.isSuspended(pet.house, pet.pet));
      const ready = [...await announceStarted(started), ...await pets.awaitReady(recovering)];
      for (const pet of wanted) {
        if (pet.enabled === false) continue;
        if (!delivery.isSuspended(pet.house, pet.pet) || ready.some((start) => start.house === pet.house && start.pet === pet.pet && start.ready)) delivery.resume(pet.house, pet.pet);
      }
      houseInboxes.setHouses(houses);
      withdrawInboxEvents(houses);
      return warnings;
    });
  /** A reload asked for (CLI, web UI): one that fails is logged. */
  const applyConfig = async (): Promise<string[]> => {
    try {
      return await reload();
    } catch (error) {
      logFailure(() => `reload failed: ${loggable(error)}`);
      throw error;
    }
  };
  const messengers = messengerSetup(deps.telegramApi);
  const onboarding = new Onboarding({
    deviceLogin: (name) => startDeviceLogin(paths, config, name),
    watch: messengers.watch,
    checkGroup: messengers.checkGroup,
    apply: applyConfig,
  });
  const auth = new WebAuth(deps.sessions);
  let web: ReturnType<typeof serveWeb> | undefined;
  /** Why the web UI is off. */
  let webOff: string | undefined;
  const webStatus = (): WebStatus | undefined => (web ? { url: `http://127.0.0.1:${web.port}` } : webOff === undefined ? undefined : { off: webOff });
  const environment = petEnvironment(config, pets, enqueue, (house, pet) => placed.some((item) => item.house === house && item.pet === pet && item.enabled !== false), async (house, pet, setup, onStart) => {
    const current = placed.find((item) => item.house === house && item.pet === pet)!;
    const wanted = { ...current, environment: { setup, onStart } };
    try {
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
  }, (house, pet, action, notice) => delivery.prepareRestart(house, pet, notice?.timeoutMs, action, notice?.text), async (house, pet) => {
    await config.updatePet(house, pet, { enabled: false });
    await applyConfig();
    events.info(`bot ${house}/${pet}: disabled`);
  }, memoryOwner);

  /** The web UI, or why it is off: never a reason for the daemon (and the pets) not to run. */
  /** The web API as the CLI calls it over the control socket; set when the web routes are. */
  let localApi: ApiHandler | undefined;
  async function startWeb(port: number): Promise<void> {
    let assets: WebAssets;
    try {
      const handle = webRoutes({
        onboarding,
        homesDir: homesDirectory(paths),
        protectedDirs: () => protectedFolders(paths),
        msbShareCheck: (share) => pets.msbIsolation([share]),
        resourceAllocations: house => [...sideworkers.allocations(house), ...scouts.allocations(house), ...pets.resourceAllocations(house)],
        connectorRoutes: async request => await googleRoutes(request) ?? await slackRoutes(request) ?? await microsoftRoutes(request) ?? await mailRoutes(request) ?? await whatsappRoutes(request),
        scoutRoutes: scoutRoutes({config,storage:scoutStorage,scouts,capabilities,drafts:scoutDrafts,tests:capabilityTests,apply:applyConfig,applySecrets,
          vm:{log:async(house,id,source,read)=>placed.some(p=>p.house===house&&p.pet===id)?readPetLog(pets.exec(house,id),source,read):undefined,
            screen:async(house,id)=>{const current=placed.find(p=>p.house===house&&p.pet===id);return current?pets.terminalSnapshot(current):undefined;}}}),
        auth,
        monitoring,
        currentBoot: (house, pet) => pets.bootOf(house, pet),
        sideworkers,
        previews,
        crons,
        houseInboxes,
        memory,
        instructions: new PetInstructions(homesDirectory(paths)),
        skills: new HouseSkills(houseSkillsRoot(paths.stateDir)),
        petSkills: new PetSkills(homesDirectory(paths)),
        // An agent lists its skills when its session starts: one made since is announced, so it is not missed.
        skillAdded: (house, pet, name) => {
          for (const each of placed.filter((item) => item.house === house && item.enabled !== false && (pet === undefined ? true : item.pet === pet))) {
            const where = pet === undefined ? `the house's shared skill ${name}, at /opt/household/skills/${name}/SKILL.md` : roleOf(each) === "sideworker" ? `the project skill ${name} in your working directory` : `your personal skill ${name}, at ~/${PERSONAL_SKILLS}/${name}/SKILL.md`;
            delivery.send(house, each.pet, { origin: "internal", text: `Household: your human added ${where}. Your list of skills may show it only from your next session: read its SKILL.md when it applies. This is a notice, not a task.` });
          }
        },
        config,
        agents,
        channelKinds: knownChannelKinds(),
        checks: deps.channelChecks,
        messengers,
        platforms: knownPlatforms(),
        apply: applyConfig,
        removal,
        applySecrets,
        petStates: () => pets.status(placed),
        allowances: (key) => allowances.of(key),
        claudeSignins,
        // Whose each sign-in is: Claude's from Household's own files, ChatGPT's from its own auth.json.
        signins: (key) => signinStore.infoNow(key) ?? codexSigninInfo(dedicatedAuthRoot(paths.configFile), key),
        forgetSignin: (key) => signinState.lock(key, () => signinStore.remove(key)), // after any renewal of it
        credentialTimes,
        generatedTokens,
        secretValues: () => appliedHousehold ? householdSecrets(appliedHousehold) : [],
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
        environment,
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

  // The socket comes first: it is the single-instance guard, so a second daemon fails here before
  // touching the gateway, and it answers `status` (and queues reloads) while the gateway is built.
  const control = await serveControl(paths.socket, {
    "/status": report,
    "/send": async (body) => {
      const { house, pet, text } = (body ?? {}) as Partial<SendRequest>;
      if (!house || !pet || !text) throw new HouseholdError("send needs workspace, bot and text");
      return delivery.send(house, pet, { text, origin: "cli" });
    },
    "/reload": async (): Promise<ReloadReport> => {
      const warnings = await applyConfig();
      return { ...(await report()), warnings };
    },
    /** The web UI's API for the CLI: the same routes, checks and answers (`house pet restart`, `house logs`, …). */
    "/api": async (body): Promise<ApiAnswer> => {
      const { method, path, body: payload } = (body ?? {}) as Partial<ApiCall>;
      if (!method || !path?.startsWith("/api/")) throw new HouseholdError("api needs a method and an /api/ path");
      if (!localApi) throw new HouseholdError("the daemon is still starting: try again in a moment");
      const response = await localApi.local(new Request(`http://household${path}`, {
        method,
        ...(payload === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(payload) }),
      }));
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    },
    /** A one-time sign-in link for the web UI (`house dashboard`). */
    "/dashboard": async (): Promise<DashboardLink> => {
      if (web) return { url: `http://127.0.0.1:${web.port}/login?token=${auth.mintToken()}` };
      if (webOff !== undefined) return { off: webOff };
      throw new HouseholdError("the web UI is not up yet: try again in a moment");
    },
  }, { log: (line) => events.error(line), secrets: () => appliedHousehold ? householdSecrets(appliedHousehold) : [] });
  let agentApi: ReturnType<typeof serveAgentApi> | undefined;
  // A bot that keeps trying a host its policy does not allow: one line for the repeats, not one each.
  const denies = new DenyFolding((entry) => events.append({ type: "proxy", ...entry }));
  events.info("starting: host proxy and isolated bot VMs");
  try {
    // The first job, so a reload that comes in meanwhile waits for the agent API and the fresh gateway image.
    await enqueue(async () => {
      const loaded = await config.load();
      const port = loaded.daemon.agentPort ?? DEFAULT_AGENT_PORT;
      deps.reservedPorts?.add(port).add(loaded.daemon.webPort ?? DEFAULT_WEB_PORT);
      agentApi = serveAgentApi({ port, secret, handle: agentRoutes(delivery, chat, histories, caller => directory.profileOfCaller(caller), {list:(h,p)=>networkRequests.list(h,p),request:async(h,p,d,r,port,signal)=>{scouts.accessFact(h,p,d,"pending");const result=await networkRequests.request(h,p,d,r,port,signal);scouts.accessFact(h,p,d,result.status);return result;}}, environment, crons, memory, [...connectorWriteTools(connectorWrites, caller => [...googleConnectors.accounts(caller).map(c => ({ provider: "google" as const, id: c.id })), ...microsoftConnectors.accounts(caller).map(c => ({ provider: "microsoft" as const, id: c.id })), ...slackConnectors.accounts(caller).map(c => ({ provider: "slack" as const, id: c.id })), ...mailConnectors.accounts(caller).map(c => ({ provider: "mail" as const, id: c.id })), ...(whatsappConnectors?.accounts(caller) ?? []).map(c => ({ provider: "whatsapp" as const, id: c.id }))]), ...mailConnectorTools(mailConnectors), ...(whatsappConnectors ? whatsappConnectorTools(whatsappConnectors) : []), ...microsoftConnectorTools(microsoftConnectors), ...slackConnectorTools(slackConnectors), ...googleConnectorTools(googleConnectors), ...inboxTools(deps.inboxEvents, houseInboxes, c => !!appliedHousehold?.houses.some(h => h.name === c.house && houseFeatures(h).inboxes && h.pets.some(p => p.name === c.pet && roleOf(p) === "bot"))), scoutSecretRequests.tool(c=>!!appliedHousehold?.houses.some(h=>h.name===c.house&&houseFeatures(h).scouts&&h.pets.some(p=>p.name===c.pet&&roleOf(p)==="bot"))), ...capabilityTools(capabilities,(house,secret)=>appliedHousehold?.houses.find(item=>item.name===house)?.secrets?.find(item=>item.name===secret)?.env,drafting),...scoutDraftTools(scoutDrafts,drafting),...scoutTools(scouts,c=>!!appliedHousehold?.houses.some(h=>h.name===c.house&&houseFeatures(h).scouts&&h.pets.some(p=>p.name===c.pet&&roleOf(p)==="bot"))), ...previewTools(previews), secretRequestTool(secretRequests), volumeRequestTool(volumeRequests), ...sideworkerTools(sideworkers), ...houseMessageTools(houseMessages), outboxTool(new PetOutboxFiles(homesDirectory(paths)), chat, events, (house,pet)=>{
        // A scout's home is in its run's storage, not among the pets' homes.
        const home=placed.find(p=>p.house===house&&p.pet===pet)?.scout?.homePath;
        return home?{files:new PetOutboxFiles(dirname(home)),volume:basename(home)}:undefined;
      }), diskStatusTool({ last: (house, pet) => monitoring?.last(house, pet), now: Date.now, boot: (house, pet) => pets.bootOf(house, pet), placed: async (house, pet) => {
        // Who is placed under the name now, in which VM; a sideworker works in its parent's home, mounted where Household placed it.
        const agent = placed.find(p => p.house === house && p.pet === pet);
        if (!agent) return undefined;
        const worker = agent.sideworker;
        return { placement: placementOf(profileOf(agent)), vm: await pets.vmIncarnation(house, pet), ...(worker ? { parent: { pet: worker.parent, home: worker.parentHome ?? agent.agent.home } } : {}) };
      } })], {redact:(c,payload)=>scouts.redactPayload(c,payload),replied:(c,text)=>scouts.recordReply(c,text)},
        toolFailureLog(failures)) });
      access = { url: `http://127.0.0.1:${agentApi.port}`, secret };
      deps.reservedPorts?.add(agentApi.port);
      try {
        monitoring = new Monitoring(new MetricsStore(join(paths.stateDir, "metrics.db")), () => pets.monitoringStates(placed),
          (house, pet, command) => pets.exec(house, pet)(command), Date.now,
          { vm: (pet) => pets.vmStorage(pet), homeFree: (volume) => pets.homeFree(volume), home: (volume, signal) => pets.homeUse(volume, signal), free: () => pets.hostFree(), fenced: () => pets.storageMoved(), identity: (pet) => pets.vmNow(pet) });
      } catch { events.error("Monitoring unavailable: could not open metrics database"); }
      await startWeb(loaded.daemon.webPort ?? DEFAULT_WEB_PORT);
      await network.reset((entry) => {
        routeProxyLog(entry, { fact: (house, pet, target, outcome) => scouts.networkFact(house, pet, target, outcome), append: (event) => events.append(event), fold: (each) => denies.log(each) });
      }, { guard: (pet, target) => allowances.guard(pet, target), observe: (pet, target, headers) => allowances.observe(pet, target, headers) });
    });
    await networkRequests.start();
    await reload();
  } catch (error) {
    await monitoring?.stop();
    await networkRequests.stop();
    await secretRequests.stop();scoutSecretRequests.stop();
    await volumeRequests.stop();
    await previews.stop();
    subscriptionKeys.stop();
    await claudeSignins.stop();
    await network.stop();
    denies.stop();
    await chat.stop();
    onboarding.stopAll();
    await agentApi?.stop();
    await web?.stop();
    await control.stop();
    throw error;
  }
  // Scheduled restarts run with the scheduler (production), never in a daemon without one.
  const lifecycles = deps.crons ? new Lifecycles({
    pets: () => (appliedHousehold?.houses ?? []).flatMap((house) => house.pets
      .filter((pet) => pet.lifecycle?.enabled && pet.enabled !== false && profileOf(pet).lifecycle)
      .map((pet) => ({ house: house.name, pet: pet.name, lifecycle: pet.lifecycle! }))),
    timezone: () => timezone,
    restart: (house, pet, notice) => environment.restartEnvironment(house, pet, "notify", notice),
    wakeUp: (house, pet, text) => { delivery.send(house, pet, { origin: "cli", text }); },
    log: (message) => events.info(message),
    error: (message) => events.error(message),
    ...(deps.lifecycleClock ? { clock: deps.lifecycleClock } : {}),
  }) : undefined;
  sideworkers.start();
  scouts.start();
  monitoring?.start();
  crons?.start();
  houseInboxes.start();
  lifecycles?.start();
  const stopSweeping = sweepInboxes(inboxes, events);
  // A Claude sign-in's last days are said in its bots' chats, once a day (one bot per workspace says it).
  const remindSignins = async () => {
    const household = appliedHousehold;
    if (!household) return;
    for (const key of household.keys.filter((key) => isMarkerOf(agents, signinAgent, key))) {
      const info = signinStore.infoNow(key.name);
      const said = `claude-signin.reminded.v1.${key.name}`;
      const reminder = info && signinReminder(key.name, info, Date.now(), records.get(said));
      if (!reminder) continue;
      const tellers = new Map<string, string>();
      for (const pet of placed) if (pet.key === key.name && roleOf(pet) !== "scout" && !tellers.has(pet.house)) tellers.set(pet.house, pet.pet);
      for (const [house, pet] of tellers) await chat.notice(house, pet, reminder.text).catch(() => {});
      events.info(`Claude sign-in '${key.name}': ${info.endsAt !== undefined && info.endsAt <= Date.now() ? "ended" : "ends soon"}; reminded`);
      records.set(said, reminder.day);
    }
  };
  const signinReminders = setInterval(() => void remindSignins().catch(() => {}), 60 * 60_000);
  signinReminders.unref?.();
  state = "running";
  events.info(`ready, control socket ${paths.socket}`);

  return {
    /** Stops the daemon and the gateway. Pets keep running, without network until the next start. */
    async stop() {
      sideworkers.stop();
      await scouts.stop();
      await monitoring?.stop();
      crons?.stop();
      connectorWrites.stop();
      googleConnectors.stop();
      microsoftConnectors.stop();
      mailConnectors.stop();
      slackConnectors.stop();
      whatsappConnectors?.stop();
      await houseInboxes.stop();
      lifecycles?.stop();
      stopSweeping();
      clearInterval(signinReminders);
      await networkRequests.stop();
      await secretRequests.stop();scoutSecretRequests.stop();
      await volumeRequests.stop();
      await previews.stop();
      const closed = control.stop();
      pets.stopWaiting();
      // A renewal under way saves the only live tokens: waited for (up to two minutes) before anything stops.
      await Promise.race([signinState.idle(), Bun.sleep(120_000)]);
      await queue; // an in-flight reload finishes (and answers) before the gateway goes away
      subscriptionKeys.stop();
      await claudeSignins.stop();
      await chat.stop();
      delivery.stop();
      await agentApi?.stop();
      await web?.stop();
      await network.stop();
      denies.stop();
      await closed;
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
  runtime: { cancel(): void };
  network: DaemonDeps["network"];
  pets: PetPlane;
}

export async function runDaemon(paths: Paths, services: () => DaemonServices = () => runtimeServices(paths)): Promise<void> {
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const events = new EventLog(paths.eventLog, console.log);
  const { runtime, network, pets } = services();
  // Before the database opens (its schema migrates then): what is to be migrated is copied aside first.
  const { dir: backup, report } = backUpBeforeMigrating(paths);
  if (backup) events.info(`to migrate: ${report.pending.map((each) => each.name).join("; ")}; the config and the database are backed up to ${backup}`);
  const store = new SqliteStore(paths.database);
  const history = new HistoryRunner(paths.database, HISTORY_LIMITS.timeoutMs);
  const telegramApi = process.env.HOUSEHOLD_TELEGRAM_API; // a fake Bot API, for the e2e run
  const reservedPorts = new Set<number>();
  const signalled = Promise.withResolvers<void>();
  let stopping = false;
  const onSignal = (name: string) => {
    if (stopping) return events.info(`${name}: already stopping`);
    stopping = true;
    events.info(`${name}: stopping`);
    runtime.cancel(); // an image build or a pull is not waited for
    pets.stopWaiting();
    signalled.resolve();
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  let daemon;
  try {
    daemon = await startDaemon({
      paths,
      config: new ConfigStore(paths.configFile, configCheck(knownAgents())),
      agents: knownAgents(),
      network,
      pets,
      events,
      messages: store,
      crons: store.crons,
      memory: store.memory,
      inboxEvents: store.inboxEvents,
      whatsapp: store.whatsapp,
      records: store,
      history,
      openChannels: openChannels({ state: store, events, telegramApi, reservedPorts: () => reservedPorts }),
      channelChecks: channelChecks(telegramApi),
      telegramApi,
      sessions: store,
      webAssets: () => (COMPILED ? readWebBundle(join(releaseShare(), "web")) : buildWebBundle(WEB_ENTRY)),
      reservedPorts,
    });
  } catch (error) {
    history.stop();
    store.close();
    if (!stopping) throw error;
    events.info(`stopped while starting (${(error as Error).message})`);
    process.exit(0);
  }
  await signalled.promise;
  try {
    await daemon.stop();
  } finally {
    history.stop();
    store.close();
  }
  process.exit(0);
}
