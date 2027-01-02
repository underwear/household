import type { z, ZodType } from "zod";
import type { ApprovalBlob, ApprovalContext, ApprovalOperationDescriptor, DoneThen, MayHaveHappened, NotDone } from "./approval-records";
import type { DownloadRefused, RateLimited, SeenChat, StatusGone } from "./channel";
import type { ChannelKindSpec, FieldCheck, PlatformSpec } from "./channels";
import type { PluginWantedChannel } from "./messenger";
import type { AgentModel, AgentSetting, CommitGuard, Exec, ModelsKey, PetContext, ScreenChoice, ScreenDialog, SendResult, SubmissionWait } from "./agent";
import type { AgentEvent } from "./agent-events";
import type { Allowance } from "./allowance";
import type { DialogAnswer, DialogQuestion } from "./dialog";
import type { ProviderSetup } from "./onboarding";
import type { InboxItem, PollResult } from "./house-inboxes";

/*
 * The contract between Household and a plugin (p3-design.md §2–§4): what a plugin's daemon entry exports, what it is
 * given, and what it gives back. Types only: the host (app/plugin-host.ts) holds the rules, and a plugin imports these
 * types through src/plugin-api (type-only), so a bundled plugin and a local one are the same code under the same rules.
 */

/** What a plugin may ask for in its manifest (`household.grants`), each shown to the owner in their words. */
export const PLUGIN_GRANTS = ["bot-tools", "bot-context", "storage", "owner-api", "messenger", "listen", "outbound", "connector", "credential-source", "harness", "guest-skills", "bot-turns", "inbox-delivery", "owner-requests", "inbox-source", "owner-outbound", "process"] as const;
export type PluginGrant = (typeof PLUGIN_GRANTS)[number];

/**
 * The grants that act in a bot's or an inbox's name (p5-design.md D17): only Household's registry gives them
 * (`LegacyGrant.grants`), to the plugin of a bundled id or a local one added over it with `--override`. A manifest that
 * asks for one without the registry's grant is refused, at add and at every load. And `process` (`ctx.process`, §3.8):
 * the registry's too, given to `mail` alone, and refused to every local plugin, one added with `--override` included,
 * until step 8 at the earliest (P5.9 decision).
 */
export const REGISTRY_GRANTS: readonly PluginGrant[] = ["bot-turns", "inbox-delivery", "owner-requests", "process"];

/** What a plugin may ask the owner's approval for (`household.ownerRequests`, grant `owner-requests`): core carries each out. */
// plugin-ids: core's closed list of owner-request kinds (p5-design.md §5.4), each core's service; `preview` names the kind, not the plugin.
export const OWNER_REQUEST_KINDS = ["preview", "folder"] as const;
export type OwnerRequestKind = (typeof OWNER_REQUEST_KINDS)[number];

/** An owner-request kind as the owner reads it, after "asks your approval to". */
const OWNER_REQUEST_WORDS: Readonly<Record<OwnerRequestKind, string>> = {
  preview: "show you a web app from a bot's VM by a link",
  folder: "share a folder of this computer with a bot",
};

/** A grant as the owner reads it (§7.2): an intent, never a boundary against the plugin itself. */
export const GRANT_WORDS: Readonly<Record<PluginGrant, string>> = {
  "bot-tools": "adds tools to bots",
  "bot-context": "adds to what bots see in their instructions and with each message",
  storage: "keeps its own data in Household's database",
  "owner-api": "adds to the admin's API",
  messenger: "connects a messenger",
  listen: "listens on network ports of this computer",
  outbound: "connects from this computer to the hosts it names",
  connector: "connects accounts bots can use",
  "credential-source": "provides secret values for bots' requests",
  harness: "runs bots in VMs",
  "guest-skills": "gives bots skills (instructions they read)",
  "bot-turns": "starts turns of bots on a schedule",
  "inbox-delivery": "reads your inboxes, brings their events to the bots you subscribe, and keeps their history",
  "owner-requests": "asks your approval for what bots request",
  "inbox-source": "reads sources for inboxes",
  "owner-outbound": "connects from this computer to addresses you enter in its settings, as they were when you saved them",
  process: "runs programs as you, with your files",
};

/** Why a plugin whose code changed since Household loaded it is failed: the reason it is shown with, which the admin tells apart. */
export const RESTART_WORDS = "its code changed since Household loaded it: restart Household to load the new code";

/**
 * What `house plugin ls` and the admin say of a plugin's outbound requests since Household started (its ledger). Here,
 * not in core/outbound.ts, which the admin's bundle cannot take (`node:url`).
 */
export const outboundWords = (ledger: { dispatched: number; refused: number }) => `since Household started: ${ledger.dispatched} ${ledger.dispatched === 1 ? "request" : "requests"} sent, ${ledger.refused} refused`;

/**
 * What a plugin's programs did since Household started (grant `process`, `ctx.process`): runs started, those stopped
 * (its call's signal, the timeout, an output past its cap, its plugin turned off, failed or Household stopping), runs
 * refused before anything started, the bytes of error output they wrote, which is never shown, logged or returned, and
 * the runs whose folder could not be removed after them (left for the next start's sweep).
 */
export interface ProcessLedger {
  runs: number;
  stopped: number;
  refused: number;
  stderrBytes: number;
  leftovers: number;
}

/** What `house plugin ls` and the admin say of a plugin's programs since Household started (its ledger). */
export const processWords = (ledger: ProcessLedger) =>
  `since Household started: ${ledger.runs} ${ledger.runs === 1 ? "run" : "runs"}${ledger.stopped ? ` (${ledger.stopped} stopped)` : ""}, ${ledger.refused} refused; ${ledger.stderrBytes} bytes of error output, never shown${ledger.leftovers ? `; ${ledger.leftovers} ${ledger.leftovers === 1 ? "run's folder" : "runs' folders"} could not be removed` : ""}`;

/**
 * What `house status`, `house plugin ls` and the admin say of the python3 a running Household runs plugins' programs
 * with: its path, or that it found none (it looks again at each run); undefined when the daemon did not say (an older one).
 */
export const pythonLine = (python: string | null | undefined): string | undefined =>
  python === undefined ? undefined
    : python === null ? "python3 for plugins' programs: not found where Household runs; plugins that run programs (Mail's mailbox checks) can't until it is (Household looks again at each run)"
    : `python3 for plugins' programs: ${python}`;

/** What a manifest names that its grants' words show: its outbound hosts, its connector kinds, its sources' hosts. */
export interface GrantNames {
  outbound?: readonly string[];
  connectors?: readonly string[];
  sourceHosts?: readonly string[];
  /** Its sources' sign-in VMs (`provides.credentialSources[].utility`): the image each boots, the hosts each reaches. */
  utilities?: readonly { image: string; hosts: readonly string[] }[];
  /** Where its connect flows send the owner's browser, and the pages a pasted address may come from (`household.connect`). */
  browserHosts?: readonly string[];
  pasteRedirects?: readonly string[];
  /**
   * Its harnesses (`provides.harnesses`): their names, the image each runs from, the hosts their keys go to, the
   * variables each sets in its bots (`envNames`) and where each keeps its files in them (`files`, in words).
   */
  harnesses?: readonly { name: string; image: string; wire: readonly string[]; envNames?: readonly string[]; files?: readonly string[]; accountConnectors?: { setting: string; hosts: readonly string[] } }[];
  /** The skills it gives bots (`household.guest.skills`), by name. */
  skills?: readonly string[];
  /** What it asks the owner's approval for (`household.ownerRequests`). */
  ownerRequests?: readonly OwnerRequestKind[];
  /** The inbox source kinds it reads (`provides.inboxSources`). */
  inboxSources?: readonly string[];
  /** The programs it runs (`household.processes`): each as its interpreter and its script's file name (`python3 driver.py`). */
  processes?: readonly string[];
}

/**
 * A grant in the owner's words for one manifest: `outbound` with the hosts it names (`household.outbound.hosts`),
 * `connector` with its kinds (`provides.connectors`), `credential-source` with its sources' hosts.
 */
export function grantWords(grant: PluginGrant, names: GrantNames = {}): string {
  if (grant === "outbound" && names.outbound?.length) return `connects from this computer to: ${names.outbound.join(", ")}`;
  if (grant === "connector" && names.connectors?.length) {
    const browser = names.browserHosts?.length ? `; signs in on: ${names.browserHosts.join(", ")}` : "";
    const pasted = names.pasteRedirects?.length ? `; takes a pasted address from: ${names.pasteRedirects.join(", ")}` : "";
    return `connects accounts bots can use (${names.connectors.join(", ")})${browser}${pasted}`;
  }
  if (grant === "credential-source" && names.sourceHosts?.length) {
    const vms = (names.utilities ?? []).map((each) => `; boots sign-in VMs of ${each.image} that reach: ${each.hosts.join(", ")}`).join("");
    return `provides secret values for bots' requests to: ${names.sourceHosts.join(", ")}${vms}`;
  }
  if (grant === "guest-skills" && names.skills?.length) return `gives bots skills (instructions they read): ${names.skills.join(", ")}`;
  if (grant === "inbox-source" && names.inboxSources?.length) return `reads sources for inboxes (${names.inboxSources.join(", ")})`;
  if (grant === "process" && names.processes?.length) return `runs these programs as you, with your files: ${names.processes.join(", ")}`;
  if (grant === "owner-requests" && names.ownerRequests?.length) return `asks your approval to ${names.ownerRequests.map((kind) => OWNER_REQUEST_WORDS[kind]).join(", or ")}`;
  if (grant === "harness" && names.harnesses?.length) {
    return names.harnesses.map((harness) => `runs bots on ${harness.name} in VMs from image ${harness.image}; their keys go to: ${keyHostsWords(harness.wire, harness.accountConnectors)}${harness.envNames?.length ? `; it sets in them: ${harness.envNames.join(", ")}` : ""}${harness.files?.length ? `; it keeps in them: ${harness.files.join(", ")}` : ""}`).join("; ");
  }
  return GRANT_WORDS[grant];
}

/**
 * Of what a manifest names (`names`), only what its grants' words say (`grantWords`), each field copied by name: what
 * the admin is given to say them in its own words, never more of the manifest (a harness's connectors variable, a
 * connect flow's hosts without the grant `connector`).
 */
export function shownGrantNames(names: GrantNames, grants: readonly string[]): GrantNames {
  const has = (grant: PluginGrant) => grants.includes(grant);
  const list = (values: readonly string[] | undefined) => (values?.length ? [...values] : undefined);
  const shown: GrantNames = {
    ...(has("outbound") && list(names.outbound) ? { outbound: list(names.outbound)! } : {}),
    ...(has("connector") && list(names.connectors) ? {
      connectors: list(names.connectors)!,
      ...(list(names.browserHosts) ? { browserHosts: list(names.browserHosts)! } : {}),
      ...(list(names.pasteRedirects) ? { pasteRedirects: list(names.pasteRedirects)! } : {}),
    } : {}),
    ...(has("credential-source") && list(names.sourceHosts) ? {
      sourceHosts: list(names.sourceHosts)!,
      ...(names.utilities?.length ? { utilities: names.utilities.map((vm) => ({ image: vm.image, hosts: [...vm.hosts] })) } : {}),
    } : {}),
    ...(has("guest-skills") && list(names.skills) ? { skills: list(names.skills)! } : {}),
    ...(has("inbox-source") && list(names.inboxSources) ? { inboxSources: list(names.inboxSources)! } : {}),
    ...(has("process") && list(names.processes) ? { processes: list(names.processes)! } : {}),
    ...(has("owner-requests") && names.ownerRequests?.length ? { ownerRequests: [...names.ownerRequests] } : {}),
    ...(has("harness") && names.harnesses?.length ? {
      harnesses: names.harnesses.map((harness) => ({
        name: harness.name, image: harness.image, wire: [...harness.wire],
        ...(harness.envNames?.length ? { envNames: [...harness.envNames] } : {}),
        ...(harness.files?.length ? { files: [...harness.files] } : {}),
        // Its connectors' setting is said only with hosts that only they reach (`keyHostsWords`).
        ...(harness.accountConnectors?.hosts.length ? { accountConnectors: { setting: harness.accountConnectors.setting, hosts: [...harness.accountConnectors.hosts] } } : {}),
      })),
    } : {}),
  };
  return shown;
}

/**
 * Where a harness's keys go, in words: its hosts, those only the account's connectors reach said apart, with the setting
 * that turns them on for a bot (never a scout).
 */
function keyHostsWords(wire: readonly string[], connectors: { setting: string; hosts: readonly string[] } | undefined): string {
  const only = connectors?.hosts ?? [];
  const always = wire.filter((host) => !only.includes(host));
  if (!only.length) return wire.join(", ");
  return `${always.join(", ")}${always.length ? ", and " : ""}${only.join(", ")} only for bots whose owner turns on the account's connectors (setting ${connectors!.setting}), never a scout`;
}

/**
 * What a plugin is now, as status, the admin and `house plugin ls` say it. `disabling`: turned off, what it had under
 * way finishing outside the reload queue (p6-design.md §4.7); everything of Household treats it as off already.
 */
export type PluginState = "active" | "degraded" | "failed" | "disabling" | "disabled";

/**
 * The run-time values a plugin is given rather than importing them (zod's major version is part of the plugin API):
 * Household's single definitions of what a diverging copy would get wrong (p4-design.md §2.5).
 */
export interface PluginLib {
  z: typeof z;
  /** An error whose message the owner or a bot may read as it is (Household's `HouseholdError`). */
  userError(message: string, status?: number): Error;
  /** What a channel's `post` answers for a message it keeps queued while its place is unavailable. */
  QUEUED_UNAVAILABLE: string;
  /** Place keys, as core routes messages by them: a copy that diverged would send a message to the wrong place. */
  places: { petPlaceKey(pet: string, channel: string): string; topicPlaceKey(topic: string, channel: string): string; inboxKey(channel: string): string; parsePlaceKey(key: string | undefined): { channel: string; pet?: string; topic?: string } | undefined };
  /** Core's words for an inbox's post of `text` (cut short as core cuts it). */
  inboxPostText(text: string): string;
  /** The rules of a channel's fields: a credential's (`what` names it in a refusal), and what a number too large for YAML is told. */
  fields: { credential(what: string): ZodType<string>; TOO_LARGE: string };
  /** `ms` as a timer may wait it: never negative, never past the longest a timer waits. */
  timerMs(ms: number): number;
  /** Text as core shows it of a description: one line of printable text, at most `max` characters. */
  sanitizeDescription(text: string, max?: number): string;
  /** `text` with each of `values` (and their encoded forms) taken out. Household redacts what it knows anyway (`ctx.secrets.mark`). */
  redact(text: string, values: Iterable<string>): string;
  /**
   * Household's one reading of a schedule (p5-design.md §3.5), as its own scheduled tasks and restarts read it: `next`, the
   * first instant after `after` (ms since the epoch) that a five-field cron expression names in `timezone` (no `H`);
   * `local`, the instant a local datetime (`2026-11-06T09:00`) names there. Each as an ISO 8601 string in UTC; a refusal
   * is a `lib.userError` in the words scheduled tasks use. Its behaviour is part of the plugin API (cron-parser, pinned).
   */
  schedule: { next(cron: string, timezone: string, after: number): string; local(localAt: string, timezone: string): string };
  /**
   * Household's one reading of XML (p5-design.md §3.5), as its inbox feeds were read before they were a plugin's: `parse`
   * gives the document as an `XmlNode` tree under a document node (name ""), or refuses with a `lib.userError` (a DTD or
   * an entity declaration, malformed XML, more than `maxBytes`, deeper than 64 levels, more than 1 000 000 elements). Its
   * behaviour is part of the plugin API (fast-xml-parser, pinned).
   */
  xml: { parse(text: string, options: { maxBytes: number }): XmlNode };
  /**
   * Household's one description of each inbox source kind household.yaml has held (`known`: its fields, credentials,
   * destination and identity, what the fingerprint, masking and redaction of its inboxes are made of), for the plugin
   * that reads such a kind now, so they never diverge; and its check of what a source returns (`result`: the poll result
   * as Household takes it, or undefined when it is not one).
   */
  inboxSources: { known(kind: string): DescribedInboxSource | undefined; result(value: unknown): PollResult | undefined };
  /**
   * Whether text a bot wrote, kept and given back raw later (a scheduled task's name and body), carries any tag named for
   * Household at all (`<household…>` and its disguises, any plugin's included): Household's one guard against a forged
   * block, which a copy would miss a disguise of.
   */
  carriesHouseholdTag(text: string): boolean;
  /** `value` as one line of JSON that never holds a tag (`<` and `>` escaped), as Household writes what a bot reads back. */
  tagFreeJson(value: unknown): string;
  /** The errors core reads by their brand (never by `instanceof`): a channel's refusals, an executor's outcomes. */
  RateLimited: typeof RateLimited;
  StatusGone: typeof StatusGone;
  DownloadRefused: typeof DownloadRefused;
  NotDone: typeof NotDone;
  MayHaveHappened: typeof MayHaveHappened;
  DoneThen: typeof DoneThen;
}

/**
 * An XML element as `lib.xml.parse` gives it, Household's own shape (never the parser's object model): its name (its
 * namespace prefix dropped), its attributes (a null-prototype map, prefixes dropped: `xml:base` is `base`), its child
 * elements (same-named ones together, at the first one's place, as the parser groups them), and its own text (its pieces
 * trimmed and joined, entities and CDATA decoded). Frozen.
 */
export interface XmlNode {
  readonly name: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: readonly XmlNode[];
  readonly text: string;
}

/** A workspace switch a plugin brings through `describe` (legacy-granted names only; the id's own switch is `provides.switch`). */
export interface FeatureSpec {
  name: string;
  label: string;
  description: string;
  default: boolean;
}

/**
 * A channel of a kind as `house doctor` shows it to its kind's doctor check (`DescribedKind.doctor`): its name, chat and
 * workspace, its fields that are no secret, and the workspace's owners on the plugin's platforms. Never a secret.
 */
export interface DoctorChannel {
  name: string;
  chat: string;
  workspace: string;
  fields: Readonly<Record<string, unknown>>;
  owners: readonly { platform: string; id: string }[];
}

/** A channel kind a messenger plugin describes: its spec, the schema of its fields in household.yaml, and its field checks. */
export interface DescribedKind {
  spec: ChannelKindSpec;
  schema: ZodType;
  checks?: Record<string, FieldCheck>;
  /**
   * `house doctor`'s look at one channel of this kind, from the config alone (static: synchronous, no IO, no ctx): a
   * warning in the owner's words (one line, what to do about it), or undefined when there is nothing to say. Core names
   * the channel and its workspace in front of it.
   */
  doctor?(channel: DoctorChannel): string | undefined;
}

/** What `describe(lib)` gives: static (no `ctx`, no IO), validated against the manifest's `provides` before the config is parsed. */
export interface Described {
  /** Its messenger (`messenger@1`, frozen: core/messenger.ts). */
  messenger?: { platforms: PlatformSpec[]; kinds: DescribedKind[] };
  features?: FeatureSpec[];
  /** Its connector kinds (grant `connector`), one per `provides.connectors` entry (p4-design.md §3.1). */
  connectors?: DescribedConnector[];
  /** Its harnesses (grant `harness`, @unstable), one per `provides.harnesses` entry (p6-design.md §2.2). */
  harnesses?: DescribedHarness[];
  /** Its credential sources (grant `credential-source`), one per `provides.credentialSources` entry (p4-design.md §5.2). */
  credentialSources?: DescribedCredentialSource[];
  /** Its inbox source kinds (grant `inbox-source`), one per `provides.inboxSources` entry (p5-design.md §3.7 a). */
  inboxSources?: DescribedInboxSource[];
}

// ---- inbox sources (p5-design.md §3.7) ------------------------------------------------------------------------------

/**
 * An inbox source kind as `describe` gives it (grant `inbox-source`): static, known without activation. Core keeps the
 * inbox's envelope (its name, title, channel, bots, delivery) and its owner API; the rest of the source is the kind's,
 * in these closed forms core implements. Every path is one field of the source's own (beside `kind`).
 */
export interface DescribedInboxSource {
  /** In `provides.inboxSources`: what a source's `kind` says in household.yaml. Reserved for its id while it is installed. */
  kind: string;
  /** Its name for the owner ("RSS feed"). */
  label: string;
  /** The kind's fields, beside `kind`: strict, made with `lib.z`. */
  schema: ZodType;
  /** Where its secrets are: written once, never shown back, masked out of all it reads ("password", "token", "headers.*"). */
  credentials: readonly string[];
  /**
   * The owner destination it reaches (p5-design.md §3.6), if any: a URL field (`base`: an API base, its source requests
   * under it), or a host field and a port field. Core classifies it when the owner saves the inbox.
   */
  destination?: { url: string; base?: boolean } | { host: string; port: string };
  /** A field naming a messenger's bot (a Telegram bot's token), for the bot lock. */
  messengerBot?: string;
  /** How core fingerprints a source (its state resets when this changes): without these fields, or by its bot's id. */
  identity: { omit: readonly string[] } | { botOf: string };
}

/**
 * An inbox source kind as `activate` gives it (grant `inbox-source`). Core calls it, attributed to its plugin, with its
 * own kind's source alone (parsed by its schema), never another inbox's; what it returns is checked and masked by core
 * before anyone reads it. `name` is the inbox's title (an event may say it); `scope` an opaque secret of the inbox's
 * (what keys an alert's id), never the install's key.
 */
export interface InboxSourceContribution {
  kind: string;
  poll(source: unknown, cursor: string | undefined, initial: "new" | "latest", signal: AbortSignal, name: string, scope: string): Promise<PollResult>;
  /** The owner's "Test connection": as `poll`, without acknowledging anything at the source. `name`: the draft's title. */
  test?(source: unknown, signal: AbortSignal, name?: string): Promise<PollResult>;
  /**
   * Takes what its source needs held for the inbox's whole run (a messenger bot's lock), resolving to its letting go;
   * null at once when the source needs nothing held.
   */
  lease?(source: unknown, signal: AbortSignal, waiting: (holder: string) => void): Promise<(() => void) | undefined> | null;
}

/**
 * An inbox as its consumer reads it (`ctx.inbox.list`): its envelope only, never a field of its source (no URL, host,
 * user, header, password or token), with core's fingerprint of the source and whether its kind's provider is active.
 */
export interface InboxEnvelope {
  name: string;
  title: string;
  enabled: boolean;
  intervalSeconds: number;
  channel: string;
  pets: string[];
  quiet: string[];
  delivery: "announce" | "silent";
  initial: "new" | "latest";
  kind: string;
  /**
   * Core's fingerprint of its source: what its kept state is keyed by (a change resets it). Null while no one describes
   * its kind, or while its provider does not take its settings now: what is kept of it is then left as it is, and counted
   * as kept.
   */
  fingerprint: string | null;
  available: boolean;
  /**
   * The incarnation of the inbox its running entry is bound to (p5-design.md §3.7, P5.5 generations), while that is live:
   * every check, save, post and delivery of it is for that one. None: it is not checked now (removed or made again and
   * not applied yet, or inboxes unavailable).
   */
  generation?: number;
}

/**
 * One check of an inbox, admitted by core (`ctx.inbox.check`): the incarnation everything of it is for (`save`, `post`,
 * `deliver` name it), whether that incarnation keeps the event ids its inbox had before incarnations were kept (an inbox
 * the upgrade gave one: its ids are made without it, so nothing is posted again), core's fingerprint of its source now,
 * and a signal core aborts when the check is to stop (the owner editing or removing it, its source changed, Household
 * stopping, the plugin's run ending).
 */
export interface InboxCheck {
  readonly generation: number;
  readonly legacyIds: boolean;
  readonly fingerprint: string;
  readonly signal: AbortSignal;
}

/** What a post or a delivery is of: the incarnation its event came from (its check's), and the mode it was received under. */
export interface InboxDeliveryOptions {
  generation: number;
  /** As the inbox was set when the event came in (an edit since does not change it); none: as it is set now. */
  delivery?: "announce" | "silent";
}

/**
 * `ctx.inbox` (registry grant `inbox-delivery`): the inboxes' one consumer. It reads envelopes, polls an inbox by its
 * name (core calls the kind's provider with the source and masks what comes back), and hands events to core, which
 * checks the workspace, the switch, the incarnation and the audience, masks again, and sets the sender
 * (`trust: "guest"`), `relayed` and the frame itself. Every member refuses once the plugin's run ends (disable step 1).
 */
export interface PluginInboxes {
  /** The running workspaces whose inboxes are on (their `inboxes` switch, as core reads it). */
  houses(): string[];
  list(house: string): InboxEnvelope[];
  /** The subscribers admitted now: subscribed in the owner's config at the incarnation they had when it was applied. */
  audience(house: string, inbox: string): string[];
  /**
   * Its items masked. A failure rejects with words fit for the owner and the bots alike (masked; an address Household
   * refuses is said without the address: the owner reads why on the inbox's page).
   */
  poll(house: string, inbox: string, cursor: string | undefined, signal: AbortSignal): Promise<PollResult>;
  lease(house: string, inbox: string, signal: AbortSignal, waiting: (holder: string) => void): Promise<(() => void) | undefined> | null;
  /**
   * Runs `work` as one check of the inbox, once core admits it (refused in words otherwise: removed, paused, its
   * workspace's inboxes off, its source unavailable, being edited, already being checked, four others under way, its
   * messenger bot read by someone else, Household stopping). The owner's edit of the inbox waits for it to finish.
   */
  check<T>(house: string, inbox: string, work: (check: InboxCheck) => Promise<T>): Promise<T>;
  /**
   * Saves the inbox's polling state (JSON text, kept under `house.inboxes.v1.<house>/<inbox>`) for incarnation
   * `generation`, in one conditional statement. Only from within an admitted check of that inbox and incarnation (`check`;
   * outside one it throws), and only a state whose `fingerprint` is the check's (`InboxCheck.fingerprint`, core's of the
   * source as the check was admitted, kept if its provider stops while the check runs), while that incarnation is live
   * and inboxes are available. False: nothing was written.
   */
  save(house: string, inbox: string, generation: number, state: string): boolean;
  /** `item.id`: one word of letters, digits and `. _ ~ -`, no colon (it goes into core's refs). */
  post(house: string, inbox: string, item: InboxItem, options: InboxDeliveryOptions): Promise<void>;
  deliver(house: string, inbox: string, bot: string, item: InboxItem, receivedAt: string | undefined, options: InboxDeliveryOptions): void;
}

// ---- harnesses (p6-design.md §2) ----------------------------------------------------------------------------------

/**
 * Where the gateway puts a key's value, as a harness declares it: on requests to `target` (a host of its manifest's
 * `provides.harnesses[].wire`, `:port` when not 443), header `header` becomes `prefix` + the value. The value never
 * reaches the plugin: core matches keys and the gateway swaps the placeholder.
 */
export interface HarnessWire { target: string; header: "authorization" | "x-api-key"; prefix: string }

/**
 * A literal credential a harness runs on, told by the shape of its value (core matches it): what people call it, the
 * placeholders its bot holds instead (each containing `household`) and fixed literals beside them, and where the
 * gateway puts the real value. Every name of its `env` starts with one of its manifest's `reservedEnv` prefixes or with
 * `HOUSEHOLD_`, and none says where requests go (`…_URL`, `…_HOST`, `…_BASE`); a literal never under a name that reads
 * as a key or a token, and never looking like a key, a token, an address or a host.
 */
export interface HarnessKeyKind {
  /** One of its manifest's `providers`. */
  provider: string;
  kind: string;
  /** A value of this kind starts with `prefix` (at least 3 characters) and is this long, bounds included. */
  match: { prefix: string; minLength?: number; maxLength?: number };
  env: Readonly<Record<string, string>>;
  wire: readonly HarnessWire[];
  /**
   * Where such a key comes from, in a few words (at most 80): plain text with inline code (`claude setup-token`), no
   * link, no markup, no host name outside code. Core puts it into the key's problem after the prefix.
   */
  help?: string;
}

/**
 * How a harness runs on the sign-ins of a credential source Household has (by its id), whose tokens core keeps. Its
 * `env` follows a key kind's rules; a fixed literal in it is what it gives for every account, never the account.
 */
export interface HarnessSourceUse {
  source: string;
  kind: string;
  /** The bot's placeholders for a key of `account` (no secret: an organisation's or account's id). */
  env(account: string): Readonly<Record<string, string>>;
  wire: readonly HarnessWire[];
  /** Joined to its wire only for a bot that turned the account's connectors on (a setting with `needsAccountConnectors`), never a scout. */
  connectorWire?: readonly HarnessWire[];
  accountConnectors?: boolean;
  /** A bot on such a key while Household holds no token: placed with an empty credential, or unavailable. */
  withoutToken: "empty" | "refuse";
}

/**
 * A harness as `describe` gives it (grant `harness`): static data and pure functions, known without activation, what
 * the config check and placement read. Every function runs as the plugin's code (`PluginHost.call`); a throw makes the
 * plugin degraded. What core must know of it with the plugin off is its manifest's (`provides.harnesses[]`: its files,
 * the variables its driver sets, its image), never here.
 */
export interface DescribedHarness {
  /** In its manifest's `provides.harnesses`. */
  name: string;
  /** What people call it: "Claude Code". */
  label: string;
  /** What it is in a line, beside its name where a harness is chosen. */
  description?: string;
  /** What setup offers for its providers (core checks every line: printable, capped, https links only). */
  setup?: readonly ProviderSetup[];
  /**
   * The agent user's home in the guest: an absolute path. Where it keeps its files there is its manifest's
   * (`provides.harnesses[].files`), read with the plugin on or off.
   */
  home: string;
  /** A fixed command that puts a person into its session (no caller input). */
  attach?: readonly string[];
  terminalSnapshot?: readonly string[];
  models: readonly string[];
  defaultModel: string;
  acceptsModel?(id: string): boolean;
  modelOptions?(model: string): AgentModel;
  acceptsReasoningEffort?(model: string, effort: string): boolean;
  modes?: { options: readonly { id: string; label: string; description?: string }[]; default: string; aliases?: Readonly<Record<string, string>> };
  settings?: readonly AgentSetting[];
  keys: readonly HarnessKeyKind[];
  accepts?: readonly HarnessSourceUse[];
  credentialHeaders: readonly { target: string; headers: readonly string[] }[];
  allowance?: { target: string; read(headers: Readonly<Record<string, string>>): Allowance | undefined };
  sameSubmission?(typed: string, accepted: string): boolean;
  expectedMisses?: readonly { status: number; method: string; host: string; path: string }[];
  dialogWaitMs?: number;
}

/**
 * A harness's live driver, as `activate` gives it (grant `harness`, @unstable): today's agent adapter's methods. Every
 * `Exec` it is given runs in its bot's VM only and is bound to the activation: once the plugin is turned off it runs
 * nothing (`fenced`). What it gives back is checked by core; what it parses (`translate`, `dialogs`, the bridge's
 * answers) comes from the bot, which is untrusted.
 */
export interface HarnessDriver {
  name: string;
  /** Its bot's environment beside core's: checked by core (names, never core's own or a key's, the size). */
  env(context: PetContext): Record<string, string>;
  isReady(exec: Exec, mode?: string): Promise<{ ready: boolean; output?: string; warning?: string }>;
  isIdle?(exec: Exec): Promise<boolean>;
  translate(payload: unknown): AgentEvent[];
  dialogs?: { ask(payload: unknown): DialogQuestion | undefined; answer(payload: unknown, answer: DialogAnswer): unknown };
  send(exec: Exec, text: string, canSubmit: () => boolean, wait?: SubmissionWait): Promise<SendResult>;
  interrupt?(exec: Exec, still?: CommitGuard): Promise<{ status: "stopped" | "idle" | "failed" | "fenced"; leftover?: string }>;
  dialogVisible(exec: Exec): Promise<boolean | undefined>;
  screenDialog?: { read(exec: Exec): Promise<ScreenDialog | undefined>; choose(exec: Exec, dialog: ScreenDialog, key: string, still?: CommitGuard): Promise<ScreenChoice> };
  /** Its models for a key of this kind and account (never its value), from its VM. */
  listModels?(exec: Exec, key: ModelsKey): Promise<AgentModel[]>;
}

// ---- connectors (p4-design.md §3) ----------------------------------------------------------------------------------

/** How an account of a connector kind is connected (§3.3): every flow's frame is core's, its provider steps the plugin's. */
export type ConnectFlowKind = "oauth" | "paste" | "device" | "form";

/**
 * A field of a connect flow, as core renders it in the admin and asks it in the terminal, and checks it before the
 * plugin is given it. A `secret` string is write-only: never shown again, never logged, never in a command's arguments.
 * `default`: what a new connection's form starts with, and what a flow begun without the field is given (a secret has
 * none). A reconnect starts from its connection's own `ConnectionView.fields` instead.
 */
export type FormField = { key: string; label: string; hint?: string } & (
  | { type: "string"; secret?: true; multiline?: true; maxLength?: number; default?: string }
  | { type: "enum"; options: { value: string; label: string }[]; default?: string }
  | { type: "enums"; options: { value: string; label: string }[]; default?: string[] }
  | { type: "boolean"; default?: boolean });

/**
 * One way a kind connects an account. `reconnect`: offered on a connection's row, to sign in to it again. `redirect`
 * (a `paste` flow's only): the page its sign-in ends on, one of the manifest's `household.connect.pasteRedirects`;
 * required when the manifest names more than one, else that one.
 */
export interface ConnectFlowSpec {
  kind: ConnectFlowKind;
  label: string;
  fields?: FormField[];
  reconnect?: boolean;
  redirect?: string;
}

/**
 * The access the owner chose in a flow's last step (read only, ask me first, full access), as a flow's provider steps
 * are told it so they ask the provider for write permissions only when they are needed. Never the bots: those are
 * Household's alone.
 */
export type ConnectAccess = "disabled" | "approval" | "auto";

/**
 * One operation a connector carries out for bots, declared statically. Unmarked, an operation is a write: it changes
 * the account, and goes through the connection's access (read only, ask first, full access) and the owner's cards.
 */
export interface ConnectorOperationSpec {
  id: string;
  access?: "read" | "write";
  /** The connection's service it needs (`ConnectionView.services`), if the kind has services. */
  service?: string;
  description: string;
  /** Strict, made with `lib.z`; no `house`, `workspace`, `pet`, `bot` or `agent` at any depth: who calls is core's. */
  params: ZodType;
  /** It moves a whole file: `upload` reads one from the bot's outbox, `download` saves one into its inbox (`OperationCall.files`). */
  files?: "upload" | "download";
}

/** A connector kind as `describe` gives it: static, known without activation. */
export interface DescribedConnector {
  /** In `provides.connectors`. Its tools are `household_connectors_<kind>_accounts`, `…_operations` and `…_request`. */
  kind: string;
  /** Its name for the owner ("Google"). */
  label: string;
  connect: ConnectFlowSpec[];
  operations: ConnectorOperationSpec[];
  /** Exactly one per write operation, its id the operation's, its provider `connector:<kind>`. */
  approvals: ApprovalOperationDescriptor[];
  /** Calls a bot may make in a minute (bursts of up to 10); 10 unless said. */
  callsPerMinute?: number;
  /** At most 1000 characters, added to core's tool descriptions as "About <label>: …". */
  notes?: string;
  /** The most a read's answer may be, as JSON (at most 1 MiB; 256 KiB unless said): a larger one is refused. */
  maxResultBytes?: number;
}

/** A connection a flow made, as the plugin gives it back: its id, the account as its owner knows it, and its stable identity. */
export interface NewConnection {
  connection: string;
  account: string;
  accountId: string;
}

/**
 * A flow's provider steps (§3.3). Core makes `state`, the PKCE verifier and its challenge, and the redirect; checks
 * the URL `authorize` gives (its host, its `state`, its challenge, its `redirect_uri`), and a pasted address before
 * `exchange` sees only its code. The plugin never sees the bots chosen, and binds nothing: core binds the bots and the
 * access from the flow. It is told the access (`authorize`, `start`), only so it asks the provider for write
 * permissions when they are needed.
 */
export interface ConnectHandlers {
  /** `oauth`, `paste`: synchronous, no IO. `access`: what the owner chose, so write scopes are asked only for it. */
  authorize?(a: { house: string; fields: Record<string, unknown>; access: ConnectAccess; state: string; challenge: string; redirectUri: string }): URL | string;
  exchange?(a: { house: string; fields: Record<string, unknown>; code: string; verifier: string; redirectUri: string; signal: AbortSignal }): Promise<NewConnection>;
  /** `device`: the code the owner enters at `verificationUri` (https, on a `household.connect.browserHosts` host). */
  start?(a: { house: string; fields: Record<string, unknown>; access: ConnectAccess; signal: AbortSignal }): Promise<{ userCode: string; verificationUri: string; intervalS: number; expiresInS: number; handle: string }>;
  poll?(handle: string, signal: AbortSignal): Promise<"pending" | NewConnection>;
  /** `form`: its fields, secret ones included (given once, and redacted from then on). */
  submit?(a: { house: string; fields: Record<string, unknown>; signal: AbortSignal }): Promise<NewConnection>;
}

/** A connection as the plugin keeps it: never its tokens. `writable`: the services it may change (its grants). */
export interface ConnectionView {
  id: string;
  account: string;
  accountId: string;
  services: string[];
  writable: string[];
  needsReconnect?: boolean;
  /** What is wrong with it, in the owner's words (one short line). */
  trouble?: string;
  /**
   * The fields a reconnect of it starts from (its reconnect flow's, by key: the services it shares, say), so signing in
   * again asks for what it has, never more unless the owner ticks it. Checked against that flow's fields; others dropped.
   */
  fields?: Record<string, unknown>;
}

/** Who calls an operation, and through which connection, as core resolved it (the relay's identity, never arguments). */
export interface OperationCall {
  caller: { house: string; bot: string; agent: string; role: "bot" | "sideworker" };
  connection: string;
  accountId: string;
  /** Aborted when the caller loses the connection (the owner narrows it, the bot is deleted, …), its call ends, or the plugin is turned off. */
  signal: AbortSignal;
  /** An operation with `files`: the bot's outbox to read from (a path relative to it), its inbox to save into (core names the file). */
  files?: { read(path: string, maxBytes: number): Promise<Uint8Array>; save(name: string, bytes: Uint8Array): Promise<string> };
}

/**
 * A connector kind as `activate` gives it (grant `connector`): its operations and flows. Core owns the bot tools, the
 * bindings and the access, approvals, budgets and the result's fence (D5).
 */
export interface ConnectorContribution {
  kind: string;
  /** Its connections in a workspace, from its own data: synchronous, no IO. */
  connections(house: string): ConnectionView[];
  flows: Partial<Record<ConnectFlowKind, ConnectHandlers>>;
  disconnect(house: string, id: string, signal: AbortSignal): Promise<void>;
  /** A removed workspace's connection: its tokens dropped, no provider call needed. Without it, `disconnect`. */
  forget?(house: string, id: string, signal: AbortSignal): Promise<void>;
  read(call: OperationCall, operation: string, params: unknown): Promise<unknown>;
  write: {
    /** Synchronous: throws a `lib.userError` for a change it will not put to anyone (before the owner is asked). */
    validate?(call: OperationCall, operation: string, params: unknown, policy: "approval" | "auto"): void;
    /** What is approved: the descriptor's content, its blobs, and what the bot's status shows. Its parameters as they are unless given. */
    prepare?(call: OperationCall, operation: string, params: unknown): Promise<{ content: unknown; blobs: ApprovalBlob[]; review: Record<string, unknown> }>;
    recheck?(context: ApprovalContext, content: unknown, signal: AbortSignal): Promise<void>;
    /** Sends `built` (the descriptor's request), unchanged apart from its authorization, and only its declared follow-ups. */
    execute(context: ApprovalContext, content: unknown, blobs: readonly ApprovalBlob[], built: unknown, signal: AbortSignal): Promise<unknown>;
    /** One open approval per key (core prefixes it with the kind), a second refused with `words`. Synchronous. */
    lockKey?(call: OperationCall, operation: string, params: unknown): { key: string; words: string } | undefined;
  };
}

/**
 * `ctx.connectors` (grant `connector`): what a plugin may tell core of its own kinds' connections. Both only narrow or
 * rename: a plugin never creates or moves a binding (those come from flows core began).
 */
export interface PluginConnectors {
  /** A connection gone (revoked at the provider, say): its binding goes, what waited on it is cancelled. */
  removed(house: string, kind: string, connection: string, how?: "disconnected" | "reconnected"): void;
  /** A connection's account as its owner knows it, renamed. */
  relabel(house: string, kind: string, connection: string, account: string): void;
}

// ---- credential sources (p4-design.md §5.2) ------------------------------------------------------------------------

/**
 * A credential source as `describe` gives it (grant `credential-source`): static, known without activation. A workspace
 * secret whose value is `household-source:<id>:<account>` takes its value from it (a token it mints, say) instead of a
 * stored string; the gateway puts that value in where the secret's placeholder stands, only on the hosts both the secret
 * and the manifest (`provides.credentialSources[].hosts`) name, and refuses the placeholder on the secret's others. The
 * value never reaches a VM.
 */
export interface DescribedCredentialSource {
  /** In `provides.credentialSources`. */
  id: string;
  /** Its name for the owner ("GitHub App"). */
  label: string;
  /**
   * What its values fill: a workspace's secrets (`"secret"`), or the keys bots run on (`"key"`: a sign-in's tokens).
   * Only Household's own sources fill keys so far (p6-design.md §4.2): a plugin's that says `"key"` is refused unless its
   * manifest declares its sign-in VMs (`provides.credentialSources[].utility`), which only a bundled manifest may; such
   * a source connects no workspace accounts (`connect` is empty), and is told nothing to keep until the sign-ins become
   * plugins (P6.8).
   */
  target: "secret" | "key";
  /** How an account of it is connected in a workspace (§3.3): at most four flows, none if its accounts come otherwise. */
  connect: ConnectFlowSpec[];
}

/**
 * One secret a source is asked to keep a value for: a workspace's secret naming one of the source's accounts of that
 * workspace. Core hands these over (`keep`); a publication for any other is ignored.
 */
export interface SecretRef {
  target: "secret";
  house: string;
  secret: string;
  account: string;
}

/**
 * One key a source is asked to keep a value for (a sign-in's token): a key some bot about to be placed runs on, whose
 * value names one of the source's accounts. Keys are Household-wide (`keys.<k>.houses` limits which workspaces' bots
 * run on one, as for any key), so a key's ref names no workspace.
 */
export interface KeyRef {
  target: "key";
  key: string;
  account: string;
  /**
   * The key's life (p68-design.md §3.2), opaque, for a source whose sign-ins core stores (`ctx.signins`): what its store
   * handle, its leases and its publications are bound to. A publication of such a key carries the life and the revision
   * its value was read under (`{ ...ref, rev }`, `PluginSigninStore.read`): one of an older life or revision is ignored.
   */
  life?: string;
}

/** What a source keeps a value for: a workspace's secret, or a key (`DescribedCredentialSource.target`). */
export type SourceRef = SecretRef | KeyRef;

/**
 * Where a source publishes, for one generation of what it keeps (`keep`): bound to it, so a call on one a later reload
 * replaced, after the plugin's run ended, or for a ref it was not handed is ignored (and logged once). A secret's `out`
 * is replaced from the next reload's `keep` on, committed or not; a key's, once a later reload has committed (until
 * then the generation in force goes on publishing, and the new one's publications wait for its commit).
 */
export interface SourceOut {
  /** `ref`'s value now (a token: printable, no spaces, 8 characters to 16 KiB), until `expiresAt` (ms since the epoch) if given. Redacted from then on. */
  publish(ref: SourceRef, value: string, expiresAt?: number): void;
  /** `ref` has no value now: requests that carry its placeholder are refused until one comes. */
  withdraw(ref: SourceRef): void;
  /**
   * A new value for `ref` is under way until `underway` settles (none: no longer): a request needing it waits a moment for
   * it. A key's `underway` that resolves to `"publishing"` says the source stopped waiting for the renewal's value (its
   * own bound) while that value may still come: no new request waits for it, and one already waiting keeps its own bound
   * (the gateway's hold) for it (P6.8b r4 M1).
   */
  renewing(ref: SourceRef, underway: Promise<void | "publishing"> | undefined): void;
  /**
   * Key `ref` has no value, and none comes until it is signed in again (its sign-in ended): a request on it is refused
   * at once (403), not told to try again. Lifted by its next renewal or value. A key's only: ignored for a secret.
   */
  ended(ref: SourceRef): void;
  /**
   * The handover of the reload that called `keep` with this `out`: `true` once its commit made this generation the one
   * in force (the gateway's rules and files are this reload's, its publications are written at once from then on, and
   * the generation before is replaced); `false` when that reload failed or a later `keep` replaced this one before it
   * committed. It says nothing of the rest of the reload: what follows the commit (placing bots, starting their VMs) may
   * still be running, or fail, after it resolves `true`: `reloaded` says when that is over.
   *
   * **The first-look rule** (p6-design.md §4.6): `keep` runs inside a reload, so its first look publishes what the
   * source has and never starts a renewal there (a sign-in VM, a refresh that rotates a token). No renewal of this
   * generation starts before this resolves `true`, whichever timer reaches one (through `ctx.timers`); `false` starts
   * nothing: the next `keep` decides again. Never a fixed delay: an apply can take longer than any. A value's expiry
   * and withdrawal never wait for it: a token that runs out meanwhile is published with its `expiresAt`, so it is never
   * written once it has passed.
   */
  readonly committed: Promise<boolean>;
  /**
   * The end of the reload that called `keep`: `true` once it committed (`committed` resolved `true`) **and** everything
   * of it has finished (bots placed, their VMs started, or its failure after the commit); `false` whenever `committed`
   * is. A sign-in VM (`ctx.agents.utility`) is refused while the reload it is asked from still runs (its network needs
   * a reload of its own, which would wait behind this one), so a renewal that boots one waits for this, not for
   * `committed`. It never resolves `true` before `committed` does.
   */
  readonly reloaded: Promise<boolean>;
}

/**
 * A credential source as `activate` gives it (grant `credential-source`): its accounts, its flows, and what it keeps.
 *
 * Its accounts change only within the call that asks it (G2 v4.1): its form's `submit` and `disconnect` make every
 * write of their accounts (what its storage keeps of them) before their promise settles, never from a timer, a renewal
 * or a continuation after it. Household holds the workspace's turn until the call settles (or the plugin's activation
 * finished, its storage closed), and keeps a record of the workspace before the call begins: a write after that would
 * land on whatever runs next, unseen. A `submit` checks its `signal` right before it commits (it fires at Household's
 * deadline, once the owner was told the account may have been added), and keeps nothing once it has fired. A `submit`
 * only ever adds: an account the workspace has already is refused there (to change one, its secrets and the account are
 * removed, then it is added again).
 */
export interface CredentialSourceContribution {
  id: string;
  /** The handlers of the flows it described (`DescribedCredentialSource.connect`). */
  flows: Partial<Record<ConnectFlowKind, ConnectHandlers>>;
  /**
   * A key source's sign-in by a link and a code typed back (p68-design.md §2.3), for a source whose sign-ins core stores
   * (`ctx.signins`): core runs the attempt, checks the link and the code, and saves the files it answers with.
   */
  signin?: CodeFlow;
  /**
   * A key source's sign-in by a device code (P6.9), for a stored source whose shipped facts say `connect: "device"`:
   * core runs the attempt, checks the link and the code it shows, and saves the files it answers with.
   */
  device?: DeviceFlow;
  /** Its accounts in a workspace, from its own data: synchronous, no IO. A secret may name only these. */
  accounts(house: string): ConnectionView[];
  /**
   * What to keep values for from now on (`refs`, every one there is: a ref no longer listed needs none), at each reload,
   * with a new `generation` and its `out`. It publishes what it has (`out.publish`) and starts what it needs, never
   * waiting on the network here, and never starting a renewal: that waits for `out.committed` (the first-look rule).
   * A secret source's `keep` is not waited for. A key source's may return a promise that resolves once its first
   * publications are done: the reload decides which bots can run from them.
   */
  keep(generation: number, refs: readonly SourceRef[], out: SourceOut): void | Promise<void>;
  /**
   * Account `account` of workspace `house` removed by the owner (a core-confirmed action on its row): everything it kept
   * for it (a private key, its tokens) deleted at once, before this resolves. Without it, its accounts can't be removed
   * from Household. Added in G2 (p4-design.md §5.3), optional.
   */
  disconnect?(house: string, account: string, signal: AbortSignal): Promise<void>;
}

/** One sign-in attempt as core hands it to a source's flow: its id, its key, and its signal (aborted at its end). */
export interface KeySigninAttempt { readonly id: string; readonly key: string; readonly signal: AbortSignal }

/** How far a sign-in's start has got, as a flow says it (core adds `renewal`, waiting for a renewal to finish). */
export type SigninStartPhase = "queued" | "image" | "booting" | "login";

/**
 * A source's sign-in by a link out and a code typed back (p68-design.md §2.3). `start` boots what it needs and gives a
 * prompt holding exactly one link (checked against the source's pinned link); `finish` is called once with the code
 * (checked against its pattern, marked secret) and answers with the key's files, the account and its plan, which core
 * checks before anything is saved. A throw is said in core's words: one with `signinRefused` (`code-rejected`,
 * `expired`, `login-failed`) by its own, anything else as "did not finish". Nothing of it is logged.
 */
export interface CodeFlow {
  start(attempt: KeySigninAttempt, progress: (phase: SigninStartPhase) => void): Promise<{ prompt: string }>;
  finish(attempt: KeySigninAttempt, code: string): Promise<{ files: Record<string, string>; account: string; plan?: string }>;
}

/**
 * A source's sign-in by a device code (P6.9): `start` boots what it needs and gives the page to open and the code to
 * enter there (core checks the page against the source's pinned link and the code against its pattern before either
 * is shown); `finish`, called once right after, waits for the sign-in to end there and answers with the key's files,
 * the account and its plan, which core checks before anything is saved. Throws as `CodeFlow`'s are said.
 */
export interface DeviceFlow {
  start(attempt: KeySigninAttempt, progress: (phase: SigninStartPhase) => void): Promise<{ url: string; code: string }>;
  finish(attempt: KeySigninAttempt): Promise<{ files: Record<string, string>; account: string; plan?: string }>;
}

/**
 * A key's sign-in store (p68-design.md §2.2), bound to the key's life: its declared files read, its rotations held in
 * quarantine until checked. Throws `StoreRevoked`'s words once the life is gone (removed, signed in again, reloaded):
 * an old keeper stops quietly.
 */
export interface PluginSigninStore {
  readonly key: string;
  readonly account: string;
  /** Whether its life is still the key's. */
  current(): boolean;
  /**
   * Why its value is served to no one now, if it is: a renewal's candidate waits to be checked (`pending`: only a
   * verification runs; a contested one's check verifies both copies), a check found it another account's (`foreign`),
   * its files don't match the key (`mismatch`), a crash left evidence (`incomplete`), or a contested candidate's copies
   * neither verified (`diverged`: both kept until a start checks them again). Undefined: it is served as its store has it.
   */
  withheld(): "pending" | "foreign" | "mismatch" | "incomplete" | "diverged" | undefined;
  /** One of its files and the revision it was read under (publish with it); undefined when absent. */
  read(file: string): Promise<{ text: string; rev: number } | undefined>;
  /** `read`'s text at once (for a synchronous view); undefined when absent, unusable or the life gone. */
  readNow(file: string): string | undefined;
  /**
   * The rotation waiting in quarantine, if any (`verdict`: a check found it another account's). `outside`: the key's live
   * copy when the candidate is contested by it (another credential than the candidate's and than the one its exchange
   * spent): verify both; `keepOutside` once the outside copy verified, else `promote` with `outside: "unverified"` once the
   * candidate did, else `holdBoth`.
   */
  candidate(): Promise<{ text: string; digest: string; verdict?: "foreign"; outside?: string } | undefined>;
  /** A renewal's exchange lease (provisional until its exchange is dispatched); undefined when it may not start now. */
  lease(label: string): Lease | undefined;
  /** A verify-only lease: only while a candidate waits; runs only the status check, never an exchange. */
  verifyLease(label: string): Lease | undefined;
  /** Settles once its slot is free and its life live, or its life is gone. */
  whenFree(): Promise<void>;
  /**
   * What its holder's lease (a dispatched exchange's or a verification's) may still do: `live`, it holds the key and its
   * run is on; `closing`, it still holds the key but its run is ending (a disable's or a stop's drain): its writes pass
   * until the host ends the lease; `ended`, it holds nothing any more (ended, past its cap, its life revoked, never its
   * holder): a write can't succeed, stop trying. The host still checks every write.
   */
  leaseState(lease: Lease): "live" | "closing" | "ended";
  /**
   * The rotated canonical file, into quarantine (the dispatched exchange's lease only). Core binds the canonical file as
   * the exchange went out with it (its stdin when that is the file, else the file at the spawn: round 1 H2); when the file
   * is no longer that, by credential: it kept the credential the exchange spent, or it has the candidate's own with an
   * older access token, the candidate is its successor (written, pending as usual); `"redundant"`, it has the candidate's
   * own credential with an access token at least as fresh: kept, nothing written, the rotation set aside; `"contested"`, a
   * third credential: the rotation is written beside it, pending, and both must be verified (`candidate().outside`);
   * `"conflict"`, it is no sign-in of the key (half a file, another account's): the rotation is written beside it and the
   * key withheld for repair, neither chosen (never promoted).
   */
  writeCandidate(text: string, lease: Lease): Promise<void | "redundant" | "contested" | "conflict">;
  /**
   * The candidate checked as the marker's account: it becomes the canonical file. A contested one only with
   * `outside: "unverified"` (its outside copy checked and not verified).
   */
  promote(digest: string, verified: { account: string; outside?: "unverified" }, lease: Lease): Promise<void>;
  /** A contested candidate set aside once the outside copy beside it verified: the key is served from that copy. */
  keepOutside(digest: string, lease: Lease): Promise<void>;
  /** A contested candidate neither of whose copies verified (or could be): both kept, the key withheld (`diverged`). */
  holdBoth(digest: string, lease: Lease): Promise<void>;
  /**
   * A contested candidate decided without a provider's check (one that can't verify): the copy `pick`ed is used, the other
   * kept aside (never deleted) for one fallback. Refused while another copy is kept aside already.
   */
  choose(digest: string, pick: "outside" | "candidate", lease: Lease): Promise<void>;
  /** What is kept aside: a copy `ready`, `used` (fallen back to), `failed` (refused too), or none. */
  reserve(): Promise<"ready" | "used" | "failed" | undefined>;
  /** The copy in use refused at the provider: the one kept aside takes its place, once. False when there is none. */
  fallBack(lease: Lease): Promise<boolean>;
  /** The copy fallen back to refused too: the key withheld (`diverged`) until it is signed in again. */
  reserveFailed(lease: Lease): Promise<void>;
  /** The candidate found another account's: kept with its verdict, the key ended. */
  reject(digest: string, lease: Lease): Promise<void>;
  /** The metadata file rewritten (never its account). */
  writeMeta(text: string, lease: Lease): Promise<void>;
}

/** `ctx.signins`: the stores of the keys a source of this plugin keeps, for the registry's plugin of the source only. */
export interface PluginSigninsApi { store(ref: KeyRef): PluginSigninStore }

/** A plugin's log: prefixed with its id, and redacted of every secret Household knows before it is written. */
export interface PluginLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  /** As `info` and `error`, written without holding up the caller (a server's burst of lines, off its requests' path). */
  infoAsync(message: string): Promise<void>;
  errorAsync(message: string): Promise<void>;
}

/** Cancels a timer `ctx.timers` made. */
export type Cancel = () => void;

/**
 * A server `ctx.net.listen` opened: closed by the host when the plugin is turned off, or by the plugin. Closing frees its
 * port at once; the requests under way are let finish for a moment (`LISTEN_CLOSE_GRACE_MS`), then cut.
 */
export interface PluginServer {
  readonly port: number;
  stop(): Promise<void>;
}

/** How long a server closing lets the requests under way finish before it cuts them. */
export const LISTEN_CLOSE_GRACE_MS = 2_000;
/** The longest a connection may stay silent (`ListenOptions.idleSeconds`, `PluginConnection.keepOpen`): Bun's bound. */
export const LISTEN_IDLE_MAX_S = 255;
/** The most a request's body may be (`ListenOptions.maxBodyBytes`), and what it is unless the plugin says less. */
export const LISTEN_BODY_MAX = 1024 * 1024;

/** How a server of a plugin takes requests (`ctx.net.listen`): each bounded, what it does not say the host's default. */
export interface ListenOptions {
  /** The most a request's body may be, in bytes (at most and by default `LISTEN_BODY_MAX`): a larger one is refused before the plugin sees it. */
  maxBodyBytes?: number;
  /** How long a connection may sit silent before it is closed, in seconds (1 to `LISTEN_IDLE_MAX_S`; 10 unless said). */
  idleSeconds?: number;
}

/** A request's connection as a plugin's server is told it: where it comes from, and how long it may wait. */
export interface PluginConnection {
  /** The address it comes from, as the socket says (behind a proxy, the proxy's); "unknown" when it cannot be told. */
  readonly address: string;
  /** Lets this request's connection stay silent up to `seconds` (its answer is slow to come; at most `LISTEN_IDLE_MAX_S`). */
  keepOpen(seconds: number): void;
}

/** How long a request of `ctx.net.fetch` may take unless it says otherwise (`PluginFetchInit.timeoutMs`), and at most. */
export const NET_TIMEOUT_MS = 30_000;
export const NET_TIMEOUT_MAX_MS = 300_000;
/** The most redirects `ctx.net.fetch` follows for one request (`PluginFetchInit.follow`). */
export const NET_FOLLOW_MAX = 5;
/** The most a response's body may be (`PluginFetchInit.maxBytes`, decompressed) unless it says otherwise, and at most. */
export const NET_BODY_BYTES = 16 * 1024 * 1024;
export const NET_BODY_MAX_BYTES = 256 * 1024 * 1024;
/** The most one socket message may be (`PluginSocketOptions.maxMessageBytes`) unless it says otherwise, and at most. */
export const NET_MESSAGE_BYTES = 4 * 1024 * 1024;
export const NET_MESSAGE_MAX_BYTES = 64 * 1024 * 1024;
/** The most messages, and bytes, a socket keeps for a message listener not set yet. */
export const NET_QUEUE_MESSAGES = 256;
export const NET_QUEUE_BYTES = 4 * 1024 * 1024;
/**
 * How long a socket the plugin closes (`PluginSocket.close`) waits for the server's answer to its close before the
 * connection is cut (`terminate`): short, so a messenger's `stop()` that waits for its close listener returns well
 * within its 5 s (obligation O6).
 */
export const NET_CLOSE_WAIT_MS = 1_000;
/** The most a ping's or pong's data may be (a control frame's payload). */
export const NET_PING_MAX_BYTES = 125;
/**
 * The most a request of `ctx.net.fetch` waits before its one retry (a random wait up to this): a connection that failed
 * before the request was sent, or one of an `idempotent` request that failed before any answer (`PluginFetchInit`).
 */
export const NET_RETRY_JITTER_MS = 250;

/**
 * A request of `ctx.net.fetch`: its method, headers and body (a `host` header is always Household's), and how the host
 * carries it out. Nothing else of `RequestInit` is read.
 */
export interface PluginFetchInit {
  method?: string;
  headers?: HeadersInit;
  /** Sent as it is; a stream is never sent twice, so a 307 or 308 answering one is given back, not followed. */
  body?: BodyInit | null;
  signal?: AbortSignal;
  /** The most the whole exchange may take, its body read included: `NET_TIMEOUT_MS` unless said, at most `NET_TIMEOUT_MAX_MS`. */
  timeoutMs?: number;
  /**
   * How many redirects the host follows, each checked as the first request was (0, the default, gives the 3xx back; at
   * most `NET_FOLLOW_MAX`). A hop to another origin sends only the CORS-safelisted headers (`accept`,
   * `accept-language`, `content-language`, `content-type`) and those named in `keepHeaders`; never `authorization`,
   * `cookie`, `proxy-authorization` or a header named in `credentialHeaders`. A 303 (and a 301 or 302 of a POST)
   * becomes a GET without its body.
   */
  follow?: number;
  credentialHeaders?: string[];
  keepHeaders?: string[];
  /** The most the response's body may be, decompressed: `NET_BODY_BYTES` unless said, at most `NET_BODY_MAX_BYTES`. */
  maxBytes?: number;
  /**
   * Sending it twice does no harm (a read, or a request the service applies once however often it comes, such as one
   * asking for what came after an item it names): a connection that fails before any answer came is tried again once,
   * at once (after a moment's jitter, `NET_RETRY_JITTER_MS`), within the same `timeoutMs`. Whatever this says, a request
   * whose connection failed before any byte of it was written is tried again so, once: it cannot have taken effect. The
   * retry is checked as the first try was (the host declared, its addresses screened again). Never a stream body (it is
   * sent once), never once less than half of `timeoutMs` is left, never after an answer came, the time ran out or the
   * request was cancelled. Read when the request starts: changing the object afterwards changes nothing of it.
   */
  idempotent?: boolean;
}

/** How `ctx.net.socket` opens and carries a socket. */
export interface PluginSocketOptions {
  protocols?: string[];
  /** How long it may take to open: `NET_TIMEOUT_MS` unless said, at most `NET_TIMEOUT_MAX_MS`. */
  timeoutMs?: number;
  /** The most one message may be: `NET_MESSAGE_BYTES` unless said, at most `NET_MESSAGE_MAX_BYTES`. A larger one closes the socket (1009). */
  maxMessageBytes?: number;
}

/**
 * A WebSocket `ctx.net.socket` opened: closed by the host when the plugin is turned off, its listeners told nothing
 * after that. Messages that come before a message listener is set are kept for it (up to `NET_QUEUE_MESSAGES` and
 * `NET_QUEUE_BYTES`; beyond, the socket is closed with 1009).
 */
export interface PluginSocket {
  /** The subprotocol the server chose, or "". */
  readonly protocol: string;
  send(data: string | Uint8Array | ArrayBuffer): void;
  /**
   * Closes it with the closing handshake: the close listener is told once the server answers, or, when it does not
   * within `NET_CLOSE_WAIT_MS`, once the connection is cut then (1006).
   */
  close(code?: number, reason?: string): void;
  /** Cuts the connection at once, with no closing handshake: the close listener is told (1006). */
  terminate(): void;
  /**
   * Sends a ping (its data at most `NET_PING_MAX_BYTES`): the server's pong comes to the pong listener. A messenger
   * that hears no pong in time takes the connection for dead, and terminates it.
   */
  ping(data?: string | Uint8Array): void;
  onMessage(listener: (data: string | Uint8Array) => void): void;
  onClose(listener: (code: number, reason: string) => void): void;
  /** A ping from the server (answered with a pong by the host, as the protocol wants), told after it is answered. */
  onPing(listener: (data: Uint8Array) => void): void;
  /** A pong from the server (to a ping of the plugin's, or one the server sent unasked). */
  onPong(listener: (data: Uint8Array) => void): void;
}

/** `ctx.net`: each member there with its grant only. */
export interface PluginNet {
  /** Grant `listen`: never a core port, never before the core servers are bound. */
  listen?(bind: string, port: number, fetch: (request: Request, connection: PluginConnection) => Promise<Response>, options?: ListenOptions): PluginServer;
  /**
   * Grant `outbound`: an https request to a host the manifest declares (`household.outbound.hosts`, port 443 unless an
   * entry says one), to a public address only, resolved and screened by Household and connected to as screened. An
   * error names the host, never the path or the query. One that carries `unsent: true` (an own property) went nowhere:
   * refused by a rule, its name not resolving, or its connection failed before any byte of it was written (after its
   * one retry, `PluginFetchInit.idempotent`); without it, the request may have reached the server.
   */
  fetch?(url: string | URL, init?: PluginFetchInit): Promise<Response>;
  /** Grant `outbound`: a wss WebSocket to a declared host, under the same rules; resolves once it is open. */
  socket?(url: string | URL, options?: PluginSocketOptions): Promise<PluginSocket>;
  /**
   * Grant `owner-outbound` (p5-design.md §3.6): a request to an address the owner typed into an inbox of a kind this
   * plugin provides, under the class fixed when the owner saved it, screened and connected to as screened: no redirect
   * followed (a 3xx is given back), no proxy. An error names the host, never the path or the query; it carries
   * `refused: true` when Household refused the address (unavailable, moved since its save, none of its inboxes'), false
   * when the request itself failed (P5.6): a source's poll hands either on untouched, and Household words it for bots.
   */
  fetchOwned?(url: string | URL, init?: PluginFetchInit): Promise<Response>;
}

/**
 * A bot of the plugin's messenger as the bot lock names it: its id on the plugin's platform (what its credential names, a
 * Telegram bot's number), or, for a plugin with several platforms, with one of its own kinds, whose platform it is on.
 * The platform is always the plugin's registered one (p4-design.md §4.9): never taken from anything else it says.
 */
export type PluginBot = string | { id: string; kind: string };

/** A reader of a bot for good (its channels' poller): who it is, in the owner's words, read live (one short line). */
export interface PluginBotReader {
  words(): string;
}

/**
 * A reader of a bot for a while (a setup's watch for a new bot's first message, a list of the groups it is in): it gives
 * way, `stop` ending its reads at once when something else is to read the bot (`why` said to whoever looks at it).
 */
export interface PluginShortReader {
  kind: "setup" | "watch";
  stop(why: string): void;
}

/**
 * `ctx.messenger` (grant `messenger`): Household's one lock per messenger bot, shared with core's readers (an inbox that
 * reads the same bot), keyed `<platform>:<bot>` by core. Every lock a plugin holds is let go at its drain's end.
 */
export interface PluginMessenger {
  /**
   * `reader`, for good, takes `bot`'s lock, waiting for whoever holds it with no end but `signal` (a reader for a while
   * is stopped for it); `waiting` is told who holds it once it has waited a while, and whenever that changes. Resolves to
   * the letting go (call it once the last read has settled: its requests let go by their transport, a cancelled one
   * too), or undefined when `signal` stopped it first. From the plugin's end on, calling it lets go of nothing: the host
   * lets its locks go at its finish, once the requests it dispatched have settled.
   */
  holdBot(bot: PluginBot, reader: PluginBotReader, signal: AbortSignal, waiting?: (holder: string) => void): Promise<(() => void) | undefined>;
  /**
   * A reader for a while takes `bot`'s lock: refused (a `lib.userError`, in the owner's words) while a reader for good
   * holds or wants it; another reader for a while holding it is stopped first. Resolves to the letting go. (Whether the
   * config gives the bot to a channel is weighed only for core's own kinds today: a plugin's bots are keyed from the live
   * registry's platforms from P4.2.)
   */
  takeBot(bot: PluginBot, reader: PluginShortReader, signal: AbortSignal): Promise<() => void>;
}

/** A workspace as a plugin sees it: its name and its bots, nothing of its secrets or other plugins' sections. */
export interface HouseRef {
  name: string;
  bots: string[];
}

/** A configured bot as a plugin sees it. */
export interface BotRef {
  house: string;
  name: string;
  title: string;
}

/**
 * A plugin's `storage` (grant `storage`), the shape of a migration step's database: its own tables only (§4), every
 * statement checked (`infra/plugin-sql.ts`). `run` takes several statements only without parameters; `query` one.
 */
export interface PluginSql {
  run(sql: string, params?: unknown[]): { changes: number };
  query<Row = unknown>(sql: string): { get(...params: unknown[]): Row | null; all(...params: unknown[]): Row[]; run(...params: unknown[]): { changes: number } };
  /** Runs `fn` in one transaction (`IMMEDIATE`); synchronous: a promise returned from it is an error. */
  transaction<T>(fn: () => T): T;
}

/** The longest key `ctx.kv` takes, the most a value may be (UTF-8), and the most rows one `list` gives. */
export const KV_KEY_MAX = 256;
export const KV_VALUE_MAX_BYTES = 1024 * 1024;
export const KV_LIST_MAX = 10_000;
/** The most characters (keys and values) one `list` gives in all: past it, a narrower prefix is asked for. */
export const KV_LIST_MAX_CHARS = 16 * 1024 * 1024;

/**
 * Household's key-value records (grant `storage`, p4-design.md §2.3), synchronous: keys under `p.<id>.` (its own), and
 * the keys and prefixes it kept before it was a plugin (a legacy grant). `list` takes a prefix inside its own or a
 * granted prefix only (an exact key granted is reached by `get` and `set` alone). A connector list it kept from before
 * (`house.connectors.<kind>.v1`) is stored only with every connection's bots and access in the fail-closed shape: those
 * are Household's.
 */
export interface PluginKv {
  get(key: string): string | undefined;
  /** A key of at most `KV_KEY_MAX` printable characters, a value of at most `KV_VALUE_MAX_BYTES`. */
  set(key: string, value: string): void;
  delete(key: string): void;
  /** The rows under `prefix`, in key order, at most `KV_LIST_MAX`, and at most `KV_LIST_MAX_CHARS` in all (else refused). */
  list(prefix: string): { key: string; value: string }[];
}

/** One run of a plugin's program (`PluginProcess.run`). */
export interface PluginProcessRun {
  /**
   * What the script reads on its standard input, as JSON: `{"input": <stdin>, "household": {"connect": [...]}}`, at most
   * `PROCESS_STDIN_MAX_BYTES` in all. Secrets in it are the plugin's to mark (`ctx.secrets.mark`).
   */
  stdin: unknown;
  /**
   * The owner destinations the script connects to, each by its resource: `connector:<kind>/<workspace>/<connection>`, a
   * connection of a connector kind it provides; or `inbox`, the inbox its call reads (its inbox source's poll or test,
   * and a timer that call scheduled while the call runs), never an inbox by name. Each is screened by the class the
   * owner's save fixed (a test's draft: as classified for that call) and pinned to one address, given to the script in
   * order as `household.connect[i]`, `{host, port, address}`: it connects to `address` and checks TLS by `host`. One
   * refused starts nothing: the run throws the words (for `inbox`, as `ctx.net.fetchOwned` does: hand it on untouched).
   */
  destinations?: readonly { resource: string }[];
  /** Its deadline, the wait for a slot included: 60 s unless given, at most 180 s. */
  timeoutMs?: number;
  /** The most it may write to its standard output: 16 MiB unless given, at most 64 MiB. Past it, it is stopped (a refusal). */
  maxStdout?: number;
  /** Stops it (`SIGKILL`) when it aborts, as its deadline and its plugin's end do. */
  signal?: AbortSignal;
}

/**
 * Its programs (grant `process`, p5-design.md §3.8): the scripts its manifest declares (`household.processes`), each run
 * as `python3 -I -X utf8 <run folder>/script.py` in an empty folder of its own, with an environment of `PATH`, `HOME`
 * and `TMPDIR` (the run folder), and Household's own `SSL_CERT_FILE`/`SSL_CERT_DIR` when it runs with them; nothing else
 * of Household's. No sandbox: a script runs as Household, with its files. A run
 * waits for a slot (its id's `concurrency`, and 16 host-wide) within its deadline, and is stopped with `SIGKILL` at its
 * deadline, its signal, an output past its cap, and its plugin's end (the drain's end, a failure, Household stopping).
 * Refused in `describe` and `activate`: a run belongs to a call, a timer or a route. A non-zero exit is no throw: `code`
 * says it (the plugin maps it to its words); what it wrote to its standard error is never shown, logged or returned.
 */
export interface PluginProcess {
  run(id: string, options: PluginProcessRun): Promise<{ code: number; stdout: Uint8Array }>;
}

/** The most a run's standard input may be (its JSON whole). */
export const PROCESS_STDIN_MAX_BYTES = 16 * 1024 * 1024;

/** One step of a plugin's own schema (B14, owner `<id>`): SQL, or code given its database. Synchronous. */
export type PluginMigration = string | ((db: PluginSql) => undefined);

/**
 * What `activate(ctx)` is given: bound to one activation generation, refused once it ends (§3.7). When it is turned
 * off, a call into its code that entered before keeps a live ctx while it drains (p4-design.md §2.6): its `kv` writes
 * land, and it may start requests until the drain deadline; its `signal` fires at the drain's end. Code it left running
 * after its call settled (a loop started in `activate`) is refused, and its promises from ctx reject only after a second.
 */
export interface PluginContext {
  readonly plugin: { id: string; version: string; generation: number };
  /** Aborted when this activation ends (turned off, failed, timed out). */
  readonly signal: AbortSignal;
  readonly log: PluginLog;
  readonly lib: PluginLib;
  /**
   * Its own settings (`plugins.<id>.settings`) only, each declared one's value or its default. A listener is told the
   * new ones once per change, on the reload that applies it, while this activation lives: never after it is turned
   * off. One that throws (or whose promise fails) makes only this plugin not work fully.
   */
  readonly settings: { get(): Record<string, unknown>; onChange(listener: (settings: Record<string, unknown>) => void): void };
  readonly houses: { list(): HouseRef[]; switchOn(house: string): boolean; bot(house: string, name: string): BotRef | undefined };
  /**
   * Timers bound to this activation. `sleep` waits `ms` (abortable by `signal`), and rejects once this activation's
   * signal fires; after it is turned off, a sleep refused rejects only after a second, so a loop that retries waits.
   */
  readonly timers: { timeout(fn: () => void, ms: number): Cancel; interval(fn: () => void, ms: number): Cancel; sleep(ms: number, signal?: AbortSignal): Promise<void> };
  /**
   * Redaction (p4-design.md §2.4): `value` is what `slot` holds now (a connection's access token, say), taken out of
   * every line Household's log writes, of `ctx.log` and of the errors it shows. A slot holds one value: the one it
   * replaces stays redacted until `expiresAt` (ms since the epoch) when given, else for an hour. Values shorter than 8
   * characters are ignored; a mark never fails.
   */
  readonly secrets: {
    mark(slot: string, value: string, expiresAt?: number): void;
    /** Lets go of `slot` (its connection gone, a sign-in failed): its value stays redacted for an hour more, then is dropped. */
    release(slot: string): void;
  };
  /** The daemon's environment variables its manifest names (`household.hostEnv`) that are set: each one redacted. */
  readonly hostEnv?: Readonly<Record<string, string>>;
  /** Grant `storage`: Household's database, its own tables only; refused once this activation ends. */
  readonly storage?: PluginSql;
  /** Grant `storage`: Household's key-value records, its own keys and those granted to it (`PluginKv`). */
  readonly kv?: PluginKv;
  /** Grant `listen` or `outbound`: what each of them gives (`PluginNet`). */
  readonly net?: PluginNet;
  /** Grant `messenger`: its bots' one lock (`PluginMessenger`). */
  readonly messenger?: PluginMessenger;
  /** Grant `connector`: what it may tell core of its kinds' connections (`PluginConnectors`). */
  readonly connectors?: PluginConnectors;
  /** Registry grant `inbox-delivery`: the inboxes' consumer members (`PluginInboxes`). No other plugin has them. */
  readonly inbox?: PluginInboxes;
  /**
   * Registry grant `owner-requests`: the owner-request kinds its manifest names (`household.ownerRequests`), each core's
   * (`PluginOwnerRequests`). None for a plugin without that grant.
   */
  readonly ownerRequests?: PluginOwnerRequests;
  /** The household as a whole, read-only, no grant: its timezone (`PluginHousehold`). */
  readonly household: PluginHousehold;
  /** Registry grant `bot-turns`, with an origin Household's registry gives it: bots' scheduled turns (`PluginTurns`). */
  readonly turns?: PluginTurns;
  /** Grant `process`: the programs its manifest declares (`PluginProcess`). */
  readonly process?: PluginProcess;
  /**
   * Grant `credential-source`, for a source whose manifest declares its sign-in VMs (`provides.credentialSources[].utility`,
   * Household's own plugins only): core's utility VMs (`PluginAgents`).
   */
  readonly agents?: PluginAgents;
  /** With `agents`: leases around renewals (`PluginDrain`). */
  readonly drain?: PluginDrain;
  /**
   * The sign-in stores of its key source whose shipped facts Household's registry names for this plugin
   * (`LegacyGrant.signinSource`; the bundled plugin of the id only): `PluginSigninsApi`.
   */
  readonly signins?: PluginSigninsApi;
}

/**
 * Leases (p6-design.md §4.7): a renewal's window, in which a rotated token exists only in flight (the provider has
 * answered, the new tokens are not stored yet). Take one synchronously right before the refresh token goes in, pass it
 * to that `exec`, and end it once the new tokens are stored. A disable waits for open leases (at most 3 minutes) before
 * it takes anything back, and a stop waits for them (at most until 100 s after its signal); meanwhile the leased exec,
 * its VM, `exec` on that VM, `ctx.timers.sleep`, `ctx.kv` and `ctx.storage` keep working for it, and nothing else does.
 * Past those bounds a lease is ended (its exec aborted) and the log says so. For renewals only: a new sign-in takes none.
 */
export interface PluginDrain {
  /** A lease, or `undefined` once its run is ending (turned off, failed) or Household is stopping: start no renewal then. */
  lease(label: string): Lease | undefined;
}

/** An open lease (`PluginDrain.lease`). Ending it twice changes nothing; a VM's `close()` ends the leases used on it. */
export interface Lease { end(): void }

/** How far a sign-in VM's start has got: waiting for one of its source's two, its image (the first downloads it), its boot. */
export type UtilityPhase = "queued" | "image" | "booting";

/**
 * Core's sign-in VMs for a plugin's key source (p6-design.md §4.4): each boots the image its manifest names (a harness's,
 * from the release's lock), reaches its manifest's `utility.hosts` and nothing else (tunnelled, never intercepted), is
 * told its manifest's `utility.env` (core's own variables after it), and has no home, no mount, no relay token, no tools.
 * At most two of a source run at once (a third waits, `queued`); each lives 20 minutes from its boot for a sign-in, 5 for
 * a renewal. A call from inside a reload is refused at once ("a sign-in VM can't start inside a reload; schedule it
 * after"): a renewal waits for `SourceOut.reloaded`. Refused once its run has ended; one still booting then is closed
 * and never handed over. Its VMs are closed at the end of its run.
 */
export interface PluginAgents {
  /**
   * `signal`, the caller's own: aborted while it waits for a place, its image or its boot, the VM is given up (its place
   * freed at once, one that boots anyway closed): a sign-in cancelled, a key removed, a renewal no keeper needs.
   */
  utility(source: string, purpose: "signin" | "renew", progress?: (phase: UtilityPhase) => void, signal?: AbortSignal): Promise<PluginUtilityVm>;
}

/**
 * How a command under a sign-in store's lease runs (p68-design.md §3.3): `dispatch`, it is the renewal's exchange (its
 * lease's first command, checked at spawn: the key's life live, no fence, no candidate, its first dispatch). `unrun`
 * in the answer: nothing was spawned (the exchange did not go).
 */
export interface UtilityExecOptions {
  dispatch?: boolean;
  /**
   * The caller's own giving up, asked at the exchange's final dispatch check: aborted before the spawn, nothing runs
   * (`unrun`); once dispatched it changes nothing (the exchange finishes, its lease kept).
   */
  signal?: AbortSignal;
}

/** A sign-in VM handed to a plugin (`PluginAgents.utility`). What its commands print goes to the plugin alone: Household never logs it. */
export interface PluginUtilityVm {
  /**
   * Runs `command` (each part text), `stdin` given to it; one past `timeoutMs` (at most the VM's own lifetime: 5 minutes
   * for a renewal's, 20 for a sign-in's) or once the VM is closed resolves `ok: false`. `lease`: a renewal's (`ctx.drain.lease`), refused once ended and asked again right
   * before the command starts; the command then runs on the lease's own signal (only its end or its cap stops it).
   * Bounds (a throwaway VM's answers are untrusted): `stdin` at most 64 KiB of UTF-8 (more is refused with words);
   * `output` (its stdout) at most 64 KiB, counted before decoding, and valid UTF-8: past either, the command is killed
   * and resolves `ok: false` with no output at all.
   */
  exec(command: string[], stdin?: string, timeoutMs?: number, lease?: Lease, options?: UtilityExecOptions): Promise<{ ok: boolean; output: string; unrun?: true }>;
  /** Removes it; never waits for anything else of Household's. */
  close(): Promise<void>;
}

/**
 * A preview as core keeps it and shows it (p5-design.md §3.9): of the agent that asked (`house`, `pet`; its incarnation
 * as the relay vouched for it, when it has one), its port and title, and where it is: waiting for the owner, opening, or
 * open at `url` until `expires_at`.
 */
export interface OwnerPreview {
  house: string;
  pet: string;
  incarnation?: string;
  id: string;
  port: number;
  title: string;
  status: "pending" | "opening" | "active";
  requested_at: string;
  url?: string;
  expires_at?: string;
}

/**
 * Owner requests (p5-design.md §3.9, D13; registry grant `owner-requests`): host capabilities a bot asks for, which core
 * checks, shows on its own card naming the agent that asked, and carries out only on the owner's press, with its own
 * deadlines. Each member takes a caller handle core handed this activation for a call still running (an owner route's
 * bot is refused: these act for an agent), and binds the agent at the relay's incarnation. Core validates every value as
 * given (a plugin passes its tool's arguments as they came), checks the request again before the card is raised and at
 * the press (the plugin still on in the activation that asked, the agent still the one that asked), and cancels what is
 * waiting, and closes the previews open, as the plugin is turned off or fails. Every member refuses from the plugin's
 * disable's first step. The plugin sees views and results only.
 */
export interface PluginOwnerRequests {
  /** Kind `preview`: a port of the asking agent's own VM shown to the owner by a link, each time for 15 minutes at most. */
  preview?: {
    /** Asks the owner (pending at once; the agent is told the outcome); the same port asked again gives the one waiting or open. */
    open(caller: ToolCaller, request: { port: unknown; title: unknown; reason: unknown }): OwnerPreview;
    /** The asking agent's previews waiting or open. */
    list(caller: ToolCaller): OwnerPreview[];
    /** Closes one of the asking agent's previews (its connections too), or cancels its card. */
    close(caller: ToolCaller, id: string): Promise<void>;
  };
  /** Kind `folder`: a folder of this computer shared with bots of the asking bot's workspace (create, update, delete). */
  folder?: {
    /** Asks the owner; resolves what the asking bot is told (`status`: pending, busy or refused, and its words). */
    request(caller: ToolCaller, request: { action?: unknown; name: unknown; path?: unknown; access?: unknown; bots?: unknown; reason: unknown }): Promise<Record<string, unknown>>;
  };
}

/**
 * The household as a whole (p5-design.md §3.4 Timezone), read-only, no grant. `timezone` is the household's IANA zone as
 * applied now (household.yaml's `timezone`, UTC by default); a listener is told the new one once per change, on the
 * reload that applies it, while this activation lives. One that throws makes only this plugin not work fully.
 */
export interface PluginHousehold {
  timezone(): string;
  onTimezone(listener: (timezone: string) => void): void;
}

/**
 * Which bot a plugin's scheduled turns are for (p5-design.md §3.4 Targets, M1): issued by core, frozen and opaque. `id`
 * is its persistent form, what the plugin stores with its job; it names one bot at one incarnation, for this plugin only.
 */
export interface TurnTarget {
  readonly id: string;
}

/** A scheduled task as core frames it for its bot (the `household-task` block, `taskPrompt`): core's caps and withholding apply. */
export interface TurnTask {
  id: string;
  name: string;
  body: string;
  /** When it was due, an ISO 8601 instant. */
  scheduled: string;
  /** Its cron expression when it repeats, else null. */
  repeat: string | null;
}

/** A scheduled turn's message status, as core keeps it. */
export type TurnStatus = "received" | "dispatching" | "delivered" | "answered" | "failed" | "rejected";

/**
 * What core tells of the messages of the plugin's origin (M7): each status change, and what the bot's agent did with its
 * turn (`started` as it took the message; `finished` with its answer, `failed` with the error, `tool-failed` with the
 * Household tool that failed in it). After commit, in order, at most once: `status()` is the truth.
 */
export type TurnEvent =
  | { message: number; kind: "status"; to: TurnStatus; at: string }
  | { message: number; kind: "started" | "finished" | "failed" | "tool-failed"; text?: string; at: string };

/**
 * Bots' scheduled turns (p5-design.md §3.4, D7; registry grant `bot-turns`, the origin Household's registry gives the
 * plugin). Core issues targets, writes each turn's message and frame, admits it after commit and tells its status. Each
 * member refuses from the plugin's disable's first step.
 */
export interface PluginTurns {
  /**
   * The target of the bot a caller handle (a bot's own tool call) or a route bot handle (the owner, on the bot's own
   * path) names, at its live incarnation: the same one each time (idempotent). Refused for anything else, for a
   * sideworker or scout run, and for a bot that has no scheduled tasks.
   */
  target(handle: ToolCaller | RouteBot): TurnTarget;
  /**
   * Inside `turns.afterDrain()` only (thrown anywhere else): a target for a configured bot of `house` that still has rows
   * of this plugin's from before targets (Household's registry names the table), at its current incarnation; none for a
   * bot not configured or without such rows. Each one issued is logged.
   */
  adopt(house: string, bot: string): TurnTarget | undefined;
  /**
   * Whether a turn for `target` may be scheduled now: `ready`; `waiting` (its bot is configured but can't run now, or the
   * origin is held); `gone` (deleted, made again, not this plugin's, or never issued).
   */
  ready(target: TurnTarget | string): "ready" | "waiting" | "gone";
  /**
   * Schedules `task` for `target` now, synchronously: core frames it, writes its message, and admits it after commit.
   * Inside `ctx.storage.transaction` it joins that transaction (the message commits or rolls back with the plugin's own
   * rows, and is admitted only once it committed). Refused unless `ready(target)` is `ready`. The message's id.
   */
  schedule(target: TurnTarget | string, task: TurnTask): number;
  /** The statuses of messages of this plugin's origin, by id; an id that is not one of them is left out. */
  status(ids: readonly number[]): Record<number, TurnStatus>;
  /** `listener` hears each `TurnEvent` of this plugin's origin from now on, while this activation lives. */
  on(listener: (event: TurnEvent) => void): void;
  /**
   * "switch" when the bot the handle names (a caller handle or a route bot handle) is in a workspace whose switch of this
   * plugin is off: its turns wait until it is on again (what a view of its tasks says); undefined otherwise.
   */
  paused(handle: ToolCaller | RouteBot): "switch" | undefined;
}

/**
 * Who calls a plugin's tool, as core resolved it from the relay token (never from the tool's arguments): a caller
 * handle (p5-design.md §3.2). Frozen, and recognised by its identity, never by its shape: a member of `ctx` that acts
 * for a caller takes it, and refuses anything core did not hand out for a call that is still running, in this
 * activation. A copy, one kept from an earlier call or activation, or one built from arguments is refused; and the one
 * core handed out is checked again at each use (its caller still placed and admitted, the incarnation it binds still
 * live).
 */
export interface ToolCaller {
  readonly house: string;
  /** Whose bot-scoped data the agent uses: the bot, or a sideworker's parent. */
  readonly bot: string;
  readonly agent: string;
  readonly role: "bot" | "sideworker" | "scout";
  /**
   * The agent's own incarnation as the relay vouched for it (a sideworker's its own, not its parent's): what a member
   * binding the agent (a preview dials its VM) holds it to. None for a scout run, whose name is never reused.
   */
  readonly agentIncarnation: string | undefined;
  /** The live incarnation of `bot`, whose data the call uses: what a member binding the bot (a turn target) holds it to. */
  readonly botIncarnation: string | undefined;
  readonly signal: AbortSignal;
}

/**
 * A tool a plugin adds for bots: named `<id>_*`. Its answer is text; a `lib.userError` is told as it is, anything else by a ref.
 * `for`: who may have it, within what each one's profile allows (core never widens that): `"bot"`, a workspace's bots
 * only; `"bot-and-helpers"` (the default), their sideworkers and scout runs too.
 */
export interface PluginTool {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties?: Record<string, unknown>; additionalProperties?: boolean; required?: string[] };
  for?: "bot" | "bot-and-helpers";
  call(caller: ToolCaller, args: Record<string, unknown>): Promise<string>;
}

/**
 * The bot a bot-scoped owner route is for (`/api/houses/:house/pets/:pet/plugins/<id>/…`), as core resolved it (a
 * sideworker's path stands for its parent): a route bot handle (p5-design.md §3.2). Frozen and recognised by its
 * identity, as a caller handle is, valid for that request only. The route's caller is the owner.
 */
export interface RouteBot {
  readonly house: string;
  readonly bot: string;
  /** The bot's live incarnation as the request came in. */
  readonly botIncarnation: string | undefined;
}

/**
 * A route of the owner's API a plugin adds (grant `owner-api`), under its own path. A route under a bot's own path is
 * handed that bot (`RouteBot`); any other route, nothing.
 */
export interface PluginRoute {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  /**
   * A bot route's: "parent", answered for a sideworker's path too, handed its parent (data they share, as memory's).
   * Without it, only a bot of the workspace's own path is answered (a sideworker's is 404).
   */
  helpers?: "parent";
  handle(request: Request, params: Record<string, string>, bot?: RouteBot): Promise<Response>;
}

/** A person who wrote to a new bot first, as its messenger tells them: their id there (an owner's), their name, their handle. */
export interface SetupContact {
  id: string;
  name: string;
  username?: string;
}

/** A chat a new bot is in, and what still keeps it from being a channel of the kind asked (none: it is ready). */
export interface SetupChat {
  id: string;
  title: string;
  problems: string[];
}

/**
 * Something on a new bot that keeps Household from reading it, which the owner may fix from setup once asked (a webhook
 * set elsewhere, for a messenger that sends a bot's updates to one or the other): its id (what `fixBotProblem` is
 * told), what it is and why it matters (`says`, one line), the yes-or-no question (`ask`), and what follows a no
 * (`declined`, one line), all in the plugin's words, never a secret.
 */
export interface SetupBotProblem {
  id: string;
  says: string;
  ask: string;
  declined: string;
}

/**
 * A messenger's setup (p4-design.md §4.9): what connecting a new bot asks of its messenger, served by core at
 * `/api/plugins/<id>/setup/*` for the plugin's own kinds only, each request's credential checked first by the kind's
 * field check. Every member is optional; each resolves within its own bound, and what it gives is checked by core.
 */
export interface MessengerSetup {
  /**
   * Watches a new bot (`token`, a credential of a channel of `kind`) for the first person to write to it in private
   * (`onContact`) and, with `group`, the group it is added to (`onGroup`), until `timeoutMs` or `signal`. It takes the
   * bot's lock itself, as a reader for a while (`ctx.messenger.takeBot`), and gives way when told to.
   */
  watch?(token: string, options: { kind: string; group: boolean; signal: AbortSignal; timeoutMs: number; onContact(contact: SetupContact): void; onGroup(chat: SetupChat): void }): Promise<"done" | "timeout">;
  /** What the chat `chat` the bot is in still needs to be a channel of `kind`. */
  checkChat?(token: string, chat: string, kind: string): Promise<SetupChat>;
  /** The bot's name as people find it in the messenger (an @username). */
  botName?(token: string, kind: string): Promise<string>;
  /**
   * The chat of member `member` (their id on the platform) with the bot, from the channel's own fields as a form gives
   * them (its tokens): the channel's chat, the member's id as an owner's, and an https link that opens the chat.
   */
  resolveChat?(fields: Record<string, string>, member: string, kind: string): Promise<{ chat: string; owner: string; url: string }>;
  /**
   * The chats bot `token` (a credential of a channel of `kind`, a kind that picks its chat: `ChannelKindSpec.pickChat`)
   * sees while no channel runs it, for the owner to pick a new channel's chat by its title: `seen` gets the chats found
   * so far, newest first, after each read; at most `maxUpdates` updates, until `timeoutMs` or `signal`, and what it read
   * is its own (never handed to a channel made later). Core holds the bot's lock for it while it reads (it takes none
   * itself). Resolves how it ended. Added in step 4 (P4.2) under the evolution rules: optional, and a kind without it has
   * no list of chats (its chat is typed). `settled` (optional, as the evolution rules allow): told, as it ends, a promise
   * that settles once its reads have been let go by their transport (a cancelled one too); Household hands the bot on
   * only then, or at its cap (`NET_TIMEOUT_MAX_MS`). Not told: on its end.
   */
  watchChats?(token: string, options: { kind: string; signal: AbortSignal; timeoutMs: number; maxUpdates: number; seen(chats: SeenChat[]): void; settled?(settling: Promise<unknown>): void }): Promise<"timeout" | "full" | "stopped">;
  /**
   * What keeps Household from reading the new bot `token` that the owner may fix from setup (`SetupBotProblem`), asked
   * before its first message is waited for; undefined when nothing does. Added under the evolution rules: optional.
   */
  botProblem?(token: string, kind: string): Promise<SetupBotProblem | undefined>;
  /** Fixes the problem `botProblem` gave (by its id), only once the owner said yes. Optional, as `botProblem`. */
  fixBotProblem?(token: string, kind: string, problem: string): Promise<void>;
}

/** What `activate` gives back, as data: registered whole or not at all. Each needs its grant. */
export interface Contributions {
  tools?: { tools(): PluginTool[] };
  context?: { read(bot: BotRef): { revision: string | number; value: unknown } | undefined };
  prompt?: { title: string; for: "bot" | "bot-and-helpers"; text: string };
  botData?: { archive?(bot: BotRef): { file: string; text: string } | undefined; purge(bot: BotRef): void; holds(house: string): string[] };
  routes?: PluginRoute[];
  /**
   * One call per messenger over all of its kinds' channels (`MessengerContribution`; `messenger@1`, frozen), and its
   * setup. `checks`: field checks of its own kinds that need what activation gives (`ctx.net`: a bot token asked of its
   * messenger), by kind then field key; while it is on, each takes the place of the one `describe` gave for that field,
   * which stays what is used where no daemon runs the plugin. Added in step 4 (P4.2) under the evolution rules: optional.
   */
  messenger?: { reconcile(wanted: readonly PluginWantedChannel[], reserved: ReadonlySet<number>): Map<string, unknown>; setup?: MessengerSetup; checks?: Record<string, Record<string, FieldCheck>> };
  /** Its connector kinds (grant `connector`), one per kind it describes (`ConnectorContribution`). */
  connectors?: ConnectorContribution[];
  /** Its harnesses' drivers (grant `harness`, @unstable), one per harness it describes. */
  harnesses?: HarnessDriver[];
  /** Its credential sources (grant `credential-source`), one per source it describes (`CredentialSourceContribution`). */
  credentialSources?: CredentialSourceContribution[];
  /** Its inbox source kinds (grant `inbox-source`), one per kind it describes (`InboxSourceContribution`). */
  inboxSources?: InboxSourceContribution[];
  /**
   * Registry grant `inbox-delivery`: what the owner's "Check now" of an inbox runs (`POST …/inboxes/:name/poll`, core's
   * path and answer): one check of it now, through `ctx.inbox.check`, settled once it is done; a refusal in words.
   */
  inboxes?: { checkNow(house: string, inbox: string): Promise<void> };
  /**
   * Registry grant `bot-turns` (p5-design.md §3.4, N2): `afterDrain` runs once each time it is turned on, after core
   * cleared the deleted bots' data it kept (its `botData`) and before anything of it is registered, under the activation's
   * time. There, and only there, it may `ctx.turns.adopt`; it reconciles its unfinished runs against `ctx.turns.status`
   * and starts its scheduler. Core lets its origin's held messages go once it returns. A throw fails the activation.
   */
  turns?: {
    afterDrain(): void | Promise<void>;
    /**
     * Household's adoption pass (P5.4 review, M4): called at a reload while it is on, after that reload's deletions are
     * cleared, when Household's registry table of its rows has rows without a target of a bot that has scheduled tasks
     * now (a bot put back in household.yaml, say). There too, as in `afterDrain`, it may `ctx.turns.adopt`.
     */
    adopt?(): void | Promise<void>;
    /**
     * Called as it is turned off and as Household stops (never as it fails), before anything of it ends, within the
     * deactivate time: it brings what an older Household reads of its rows in line with core's messages (cron: its
     * unfinished runs' statuses), so a downgrade meanwhile finds no run still running whose message has ended (P5.4
     * review, M7).
     */
    beforeOff?(): void | Promise<void>;
  };
}

/** A plugin's daemon entry: `describe` and `activate` are each optional, but it has at least one (§2). */
export interface HouseholdPlugin {
  describe?(lib: PluginLib): Described;
  activate?(ctx: PluginContext): Contributions | undefined | Promise<Contributions | undefined>;
  deactivate?(): void | Promise<void>;
  migrations?: readonly PluginMigration[];
}
