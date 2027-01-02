/**
 * The connector registry: every kind of connector the daemon runs, each built here from the dependencies they share,
 * and seen by the daemon only as a `Connector`. A kind's name belongs here and in its own modules
 * (`app/<kind>-connector…`), not in the daemon.
 */
import type { AdoptedBinding, FailClosedShape } from "../core/connector-lists";
import { GOOGLE_FAIL_CLOSED, googleAdopted } from "../core/google-connectors";
import { MAIL_FAIL_CLOSED, mailAdopted } from "../core/mail-connectors";
import { MICROSOFT_FAIL_CLOSED, microsoftAdopted } from "../core/microsoft-connectors";
import { SLACK_FAIL_CLOSED, slackAdopted } from "../core/slack-connectors";
import { WHATSAPP_FAIL_CLOSED, whatsappAdopted } from "../core/whatsapp-connectors";
import { ASKED_CHANGE, ASKED_EMAIL, askedFor, connectionRemovedDetail, type AdoptedPost, type ApprovalOperationDescriptor } from "../core/approval-records";
import type { ConnectorSummary } from "../core/connectors";
import { connectorAccessSchema, connectorWritePolicySchema, type ConnectorWritePolicy } from "../core/connector-write-policy";
import { tabled, type RouteEntry } from "./route-table";
import { HouseholdError } from "../core/errors";
import type { House } from "../core/household";
import type { PetIdentity } from "../infra/agent-api";
import type { McpTool } from "../infra/mcp-server";
import { basisPreview, type StoredApproval } from "../infra/approval-store";
import type { KeyValueStore } from "../infra/sqlite-store";
import type { WhatsAppStore } from "../infra/whatsapp/store";
import type { ConnectorProvider, ConnectorWrites } from "./connector-writes";
import { ACCESS_CHANGED, accessRevision, BindingsUnavailable, type ConnectorBindings } from "./connector-host";
import { ChangedSince } from "../infra/config-store";
import { z } from "zod";
import type { CallerGate } from "./revocations";
import type { ToolProvider } from "./agent-routes";
import { ProviderHealth, connectorKey, toolsKey } from "./provider-health";
import { MailConnectors, type MailApproval } from "./mail-connectors";
import { mailConnectorRoutes } from "./mail-connector-routes";
import { mailConnectorTools } from "./mail-connector-tools";
import { WhatsAppConnectors } from "./whatsapp-connectors";
import { whatsappConnectorRoutes } from "./whatsapp-connector-routes";
import { whatsappConnectorTools } from "./whatsapp-connector-tools";
import { MAIL_APPROVAL_OPERATIONS } from "../infra/mail/operations";
import { WHATSAPP_APPROVAL_OPERATIONS } from "../infra/whatsapp/operations";

/** A kind's admin routes: an answer for its own paths, else undefined; with its summary for `/connectors`. */
export type ConnectorRoutes = ((request: Request) => Promise<Response | undefined>) & { summary?: (house: string) => ConnectorSummary };

/**
 * One kind of connector, as the daemon runs it: what every kind's service does alike. Its accounts are ids only (each
 * kind's view differs; the write tools need no more), and `boundBots` and `forgetBot` are here because the daemon asks
 * them of every kind (a deleted bot's leftovers; its deletion).
 */
export interface Connector {
  provider: ConnectorProvider;
  /** Its name for the owner, as its summary has it: what status and the admin call it when it is not working. */
  label: string;
  /** A reload: the workspaces whose agents may act through a connection now. */
  setHouses(houses: House[]): void;
  /** The connections `caller` may use now, by id: what its write tools may name. */
  accounts(caller: PetIdentity): { id: string }[];
  /** Its MCP tools for bots (made afresh on each call). */
  tools(): McpTool<PetIdentity>[];
  routes: ConnectorRoutes;
  /** The bots bound to any connection of the workspace. */
  boundBots(house: string): string[];
  /** A deleted bot: bound to none of its connections; its work and sign-ins under way for it cancelled. */
  forgetBot(house: string, pet: string, incarnation?: string): void;
  /**
   * The secret values it keeps (tokens, passwords): what a log line on its failure is redacted of. Throws a
   * `HouseholdError` saying why when they cannot be read (then the line withholds the error's words).
   */
  secretValues(): string[];
  /**
   * The start's claim on what an earlier run left (requests under way or waiting, ended as a restart ends them): once
   * this daemon is the only one (the control socket bound), never as the connector is made. One made later (it failed
   * at the start) claims as it is made.
   */
  claimStart?(): void;
  /**
   * Fresh cards for its own approvals an earlier run asked for that wait again (`ApprovalService.adopt`), each where its
   * last card was; a kind whose approvals all go through `ConnectorWrites` has none of its own.
   */
  repost?(ids: readonly string[]): Promise<void>;
  /**
   * Its own approval's card an earlier run asked for whose newest post's answer was lost, taken as `post`, a post a press
   * named by its tag (`ApprovalServiceOptions.adoptCard`); undefined for a record not its own.
   */
  adopt?(record: StoredApproval, post: AdoptedPost): Promise<boolean> | undefined;
  /** What a card of its own approval posted before a restart says once closed; undefined for a record not its own. */
  closing?(record: StoredApproval, timezone?: string): { text: string; line: string } | undefined;
  /** How one of its own approvals ended, for the owner's Approvals, when its state and detail don't say it all; undefined otherwise. */
  ending?(record: StoredApproval): string | undefined;
  /** Whether its connection `id` of workspace `house` is kept now; undefined while it can't tell (not working). */
  connected?(house: string, id: string): boolean | undefined;
  /**
   * The owner's choice of connection `id`'s bots and access (the generic access route, p4-design.md §3.2), checked as
   * its own edit checks it, work under way through it stopped; its view after. One not working throws `ConnectorNotWorking`.
   */
  access?(house: string, id: string, pets: string[], writePolicy?: ConnectorWritePolicy): unknown;
  stop(): void;
}

/** A connector's way to a bot's home: read a file it names, save one into its inbox, through the bot's handles. */
export interface ConnectorFiles {
  read(caller: PetIdentity, path: string, maxBytes: number): Promise<Uint8Array>;
  save(caller: PetIdentity, name: string, bytes: Uint8Array): Promise<string>;
}

/** What every kind of connector is built from. */
export interface ConnectorOptions {
  store: KeyValueStore;
  writes: ConnectorWrites;
  /** The caller's live incarnation: what a sign-in under way binds, and a write is stamped with. */
  incarnation: (caller: PetIdentity) => string | undefined;
  /** Who uses each connection, and how: Household's records every kind reads and writes bindings through. */
  bindings: ConnectorBindings;
  /** The admission every connector checks a caller against (`revocations`). */
  gate: CallerGate;
  /** The owner's cards for an email to send. */
  mailApproval: MailApproval;
  /** A new pair of the bots' file stores, for a kind that reads and saves bots' files. */
  files: () => ConnectorFiles;
  /** WhatsApp connections' keys and history; without it, WhatsApp is not offered. */
  whatsapp?: WhatsAppStore;
  log: (text: string) => void;
  /** Where a connector that fails is marked degraded, with why (a new one, seen by nobody, unless given). */
  health?: ProviderHealth;
  /**
   * Where a connector's failure is logged: its words and the error, redacted before they are written of the secrets
   * every log line is, and of `secrets` (the connector's own; when they cannot be read, the error's words are withheld).
   */
  failed?: (text: string, error: unknown, secrets: () => readonly string[]) => void;
}

/** What a kind's service is reached by: the `Connector` it is, but for its name. */
export type ConnectorService = Omit<Connector, "provider" | "label">;

/**
 * Why a change waiting from the run before can't wait on (`restoredCheck`): the connection it was asked on is gone
 * (disconnected while Household was stopped), its connector working and sure of it. Undefined otherwise.
 */
export function connectionGone(connectors: readonly Connector[], record: Pick<StoredApproval, "provider" | "house" | "connection" | "keyNamespace" | "basis">): string | undefined {
  const kind = connectors.find((each) => `connector:${each.provider}` === record.provider);
  if (!kind || record.connection === undefined) return undefined;
  if (kind.connected?.(record.house, record.connection) !== false) return undefined;
  return connectionRemovedDetail(kind.provider === "mail" ? "email" : kind.label, "disconnected", askedFor(basisPreview(record), record.keyNamespace === "smtp" ? ASKED_EMAIL : ASKED_CHANGE));
}

/** A service and what the daemon reaches it by (tests make a kind over fakes with it). */
export function connector<S extends Omit<ConnectorService, "tools" | "routes" | "accounts" | "repost" | "adopt" | "closing" | "ending" | "connected" | "access"> & { accounts(caller: PetIdentity): { id: string }[]; connected?(house: string, id: string): boolean; repost?(ids: readonly string[]): Promise<void>; adopt?(record: StoredApproval, post: AdoptedPost): Promise<boolean> | undefined; closing?(record: StoredApproval, timezone?: string): { text: string; line: string } | undefined; ending?(record: StoredApproval): string | undefined }>(
  service: S, routes: (service: S) => ConnectorRoutes, tools: (service: S) => McpTool<PetIdentity>[],
  access?: (service: S, house: string, id: string, pets: string[], writePolicy?: ConnectorWritePolicy) => unknown,
): ConnectorService {
  return {
    ...(access ? { access: (house: string, id: string, pets: string[], writePolicy?: ConnectorWritePolicy) => access(service, house, id, pets, writePolicy) } : {}),
    setHouses: (houses) => service.setHouses(houses),
    accounts: (caller) => service.accounts(caller),
    tools: () => tools(service),
    routes: routes(service),
    boundBots: (house) => service.boundBots(house),
    forgetBot: (house, pet, incarnation) => service.forgetBot(house, pet, incarnation),
    secretValues: () => service.secretValues(),
    claimStart: () => service.claimStart?.(),
    ...(service.repost ? { repost: (ids: readonly string[]) => service.repost!(ids) } : {}),
    ...(service.adopt ? { adopt: (record: StoredApproval, post: AdoptedPost) => service.adopt!(record, post) } : {}),
    ...(service.closing ? { closing: (record: StoredApproval, timezone?: string) => service.closing!(record, timezone) } : {}),
    ...(service.ending ? { ending: (record: StoredApproval) => service.ending!(record) } : {}),
    ...(service.connected ? { connected: (house: string, id: string) => service.connected!(house, id) } : {}),
    stop: () => service.stop(),
  };
}

/**
 * One kind of connector as the registry has it: its name for the owner, and how it is made, admitting its callers
 * through `gate`. Making it may fail (its store cannot be read): then it is not working until a reload makes it.
 */
export interface ConnectorKind {
  provider: ConnectorProvider;
  label: string;
  /**
   * The changes its approvals carry out by name (p2-design.md §2.2), declared whether or not it can be made: a record
   * of one survives a restart, and waits while the kind is not working. None: its approvals end with their run.
   */
  approvals?: readonly ApprovalOperationDescriptor[];
  build(gate: CallerGate): ConnectorService;
}

/** Every kind of connector, in the order they are told of a reload, forget a bot and stop. WhatsApp only with its store. */
export function connectorKinds(options: ConnectorOptions): ConnectorKind[] {
  const { store, writes, incarnation, bindings } = options;
  // Mail has one pair of file stores, WhatsApp its own.
  let mailFiles: ConnectorFiles | undefined;
  const shared = () => (mailFiles ??= options.files());
  const whatsapp = options.whatsapp;
  return [
    { provider: "mail", label: "Email", approvals: MAIL_APPROVAL_OPERATIONS, build: (gate) => connector(new MailConnectors(store, { files: shared(), approval: options.mailApproval, writes, incarnation, gate, bindings }), mailConnectorRoutes, mailConnectorTools, (service, house, id, pets, policy) => service.setAccess(house, id, pets, policy)) },
    ...(whatsapp ? [{ provider: "whatsapp", label: "WhatsApp", approvals: WHATSAPP_APPROVAL_OPERATIONS, build: (gate) => connector(new WhatsAppConnectors(store, { data: whatsapp, files: options.files(), writes, log: options.log, incarnation, gate, bindings }), whatsappConnectorRoutes, whatsappConnectorTools, (service, house, id, pets, policy) => service.setAccess(house, id, { pets, ...(policy ? { writePolicy: policy } : {}) })) } satisfies ConnectorKind] : []),
  ];
}

/**
 * The kinds whose connections Household 0.21 and older keep in a list of their own (`house.connectors.<kind>.v1`), with
 * each one's binding fields as a fail-closed entry holds them (p4-design.md §7.2, D16): what every writer of the list
 * puts there while a downgrade to 0.21 is supported (a plugin's `ctx.kv.set` is refused anything else). Mail's
 * `writePolicy` is read before its `sendPolicy` and `allowManage` (`mailWritePolicy`), so it is absent or read only.
 */
export const LEGACY_CONNECTOR_LISTS: ReadonlyMap<string, FailClosedShape> = new Map<string, FailClosedShape>([
  // Each kind's types: what 0.21's readers dereference (their `view`, `setHouses`, `boundBots`, `secretValues`), as 0.21 wrote it.
  ["google", GOOGLE_FAIL_CLOSED],
  ["microsoft", MICROSOFT_FAIL_CLOSED],
  ["whatsapp", WHATSAPP_FAIL_CLOSED],
  ["slack", SLACK_FAIL_CLOSED],
  ["mail", MAIL_FAIL_CLOSED],
]);

/** The field each save of a kind's entry renews, by kind (re-adoption tells an older Household's save by it). */
export const LEGACY_CONNECTOR_REVISIONS: ReadonlyMap<string, string> = new Map([["mail", "revision"]]);

/**
 * How start-time re-adoption reads an entry an older Household wrote (p4-design.md §7.3), by kind: the bots it binds
 * and its access, as that Household resolved them, and the account it is.
 */
export const LEGACY_CONNECTOR_ADOPTION: ReadonlyMap<string, (entry: Readonly<Record<string, unknown>>) => AdoptedBinding> = new Map([
  ["google", googleAdopted],
  ["microsoft", microsoftAdopted],
  ["whatsapp", whatsappAdopted],
  ["slack", slackAdopted],
  ["mail", mailAdopted],
]);

/** The approvals' providers declared (each kind's, `connector:<kind>`) and the operations they carry out by name. */
export function declaredApprovals(kinds: readonly ConnectorKind[]): { providers: string[]; operations: ApprovalOperationDescriptor[] } {
  return { providers: kinds.map((kind) => `connector:${kind.provider}`), operations: kinds.flatMap((kind) => kind.approvals ?? []) };
}

/** Why a connector is not working, in the owner's words: what failed, and what its bots may do meanwhile. */
const TROUBLE = {
  start: "it could not be started, so its bots can't use it",
  callers: "its bots' access could not be updated, so none of its bots may use it",
  accounts: "its accounts could not be read for a bot, so none of its bots may use it",
  bound: "Household could not read which bots its accounts have, so none of its bots may use it",
  forget: "a deleted bot could not be taken off its accounts, so none of its bots may use it",
  stop: "it did not stop cleanly",
  claim: "what it was doing before Household restarted could not be closed, so its bots can't use it",
} as const;

/**
 * What a connector that could not be made answers what it is asked: its own mark already says why (a tool provider of
 * it that fails with this is not marked a second time).
 */
export class ConnectorNotWorking extends HouseholdError {}

/**
 * Every kind of connector, each on its own (`isolated`): one that fails is marked degraded in `health`, with why, and
 * the others carry on. A reload, the daemon's start and its stop never fail because of one connector.
 */
export function buildConnectors(options: ConnectorOptions, kinds: readonly ConnectorKind[] = connectorKinds(options)): Connector[] {
  const health = options.health ?? new ProviderHealth();
  const failed = options.failed ?? (() => {});
  return kinds.map((kind) => isolated(kind, options.gate, health, failed));
}

/**
 * A kind of connector whose failures stay its own. What it is asked is caught: logged (`report`), and the connector
 * marked degraded with why. A degraded one fails closed: it refuses every caller (its gate says each is revoked: what
 * its every caller check asks), lists no accounts for a bot, and answers its admin routes with why, until a reload
 * tells it of the workspaces again and it takes them: that clears its mark. One that could not be made is made again
 * at each reload. A failure to forget a deleted bot, or to say which bots its accounts have, is said to the one that
 * asked too (after every connector was asked: `everyConnector`), so nothing concludes from what it could not read.
 * Household's connector records unreadable (`BindingsUnavailable`) are not its failure: said to the one that asked, it
 * is not marked (doctor reports the records once, for every connector).
 */
function isolated(kind: ConnectorKind, gate: CallerGate, health: ProviderHealth, report: (text: string, error: unknown, secrets: () => readonly string[]) => void): Connector {
  const key = connectorKey(kind.provider);
  const what = `connector ${kind.label}`;
  const closed = () => health.degraded(key);
  // Every caller check of the connector goes through this: none is admitted while it is degraded.
  const closing: CallerGate = {
    revoked: (caller) => closed() || gate.revoked(caller),
    admit: (caller) => gate.admit(caller),
    admitted: (admission) => !closed() && gate.admitted(admission),
    fence: (caller, signal) => gate.fence(caller, signal),
    fenced: (admission, signal) => gate.fenced(admission, signal),
  };
  let built: ConnectorService | undefined;
  /** Whether the start has claimed what an earlier run left: one made after that claims as it is made. */
  let started = false;
  // Its own secrets, for the log line's redaction: none known while it could not be made, nor while its saved data
  // cannot be read; then the error's words are withheld (a parser's quote that data), and the log says why.
  const secrets = () => {
    if (!built) throw new HouseholdError("it could not be made, so its secrets are unknown, and the error's words may quote them");
    try { return built.secretValues(); } catch { throw new HouseholdError("its saved data could not be read, and the error's words may quote it"); }
  };
  /** Marks it degraded; logs why, unless `quiet` (a failure the log has just been told). */
  const degrade = (reason: string, error: unknown, quiet = false) => {
    health.degrade(key, what, reason);
    if (!quiet) report(`${what} is not working: ${reason}`, error, secrets);
  };
  /** Its claim on what an earlier run left; one that fails marks it degraded, as any failure of its does. */
  const claim = (service: ConnectorService) => {
    try { service.claimStart?.(); } catch (error) { degrade(TROUBLE.claim, error); }
  };
  const notWorking = () => new ConnectorNotWorking(`${what} is not working now (house doctor says why): try again once it works`);
  const made = (quiet = false): ConnectorService | undefined => {
    if (built) return built;
    try { built = kind.build(closing); } catch (error) { degrade(TROUBLE.start, error, quiet); }
    if (built && started) claim(built);
    return built;
  };
  made();
  // The first update comes with the start's reload, right after the attempt above: one that failed again then is not
  // logged a second time; each later reload's attempt is.
  let justTried = !built;
  /** Its own admin paths, answered with why while it is not working (marked so, or it could not be made). */
  const own = new RegExp(`^/api/houses/[^/]+/connectors/${kind.provider}(?:/|$)`);
  const routes: ConnectorRoutes = Object.assign(async (request: Request) => {
    if (built && !closed()) return built.routes(request);
    if (!own.test(new URL(request.url).pathname)) return built ? built.routes(request) : undefined;
    return Response.json({ error: `${kind.label} is not working now: ${health.reason(key) ?? TROUBLE.start}` }, { status: 503, headers: { "cache-control": "no-store" } });
  }, {
    // Its own summary, with why it is not working when it is marked so. Marked, one it cannot make (it never took the
    // workspaces, say), or one that could not be made, has its name and why alone; unmarked, what it throws fails the
    // request, as before.
    summary: (house: string): ConnectorSummary => {
      const own = health.reason(key);
      const trouble = own ?? health.reason(toolsKey(connectorToolsId(kind.provider)));
      let summary: ConnectorSummary | undefined;
      try { summary = built?.routes.summary?.(house); } catch (error) { if (!trouble) throw error; }
      const shown = summary ?? { kind: kind.provider, label: kind.label, ready: false, connect: "admin" as const, accounts: [] };
      return trouble ? { ...shown, trouble, ...(own ? { notWorking: true as const } : {}) } : shown;
    },
  });
  return {
    provider: kind.provider,
    label: kind.label,
    setHouses: (houses) => {
      const service = made(justTried);
      justTried = false;
      if (!service) return;
      try {
        service.setHouses(houses);
        health.recover(key);
      } catch (error) { if (!(error instanceof BindingsUnavailable)) degrade(TROUBLE.callers, error); }
    },
    // Household's records unreadable are their own trouble (doctor's), not the connector's: none of its accounts for a
    // bot meanwhile, its tools still listed, each call answering why.
    accounts: (caller) => {
      if (!built || closed()) return [];
      try { return built.accounts(caller); } catch (error) { if (!(error instanceof BindingsUnavailable)) degrade(TROUBLE.accounts, error); return []; }
    },
    // Not made: its tool provider fails, and is asked again at the next reload (`agentRoutes`).
    tools: () => {
      if (!built) throw notWorking();
      return built.tools();
    },
    routes,
    boundBots: (house) => {
      if (!built) throw notWorking();
      try { return built.boundBots(house); } catch (error) { if (error instanceof BindingsUnavailable) throw error; degrade(TROUBLE.bound, error); throw notWorking(); }
    },
    forgetBot: (house, pet, incarnation) => {
      if (!built) throw notWorking();
      try { built.forgetBot(house, pet, incarnation); } catch (error) { if (error instanceof BindingsUnavailable) throw error; degrade(TROUBLE.forget, error); throw notWorking(); }
    },
    // Through the same check as its own log lines: one that cannot say them says why (`HouseholdError`).
    secretValues: secrets,
    claimStart: () => {
      if (started) return;
      started = true;
      if (built) claim(built);
    },
    // Its own approvals' cards, while it is made: one not made (or failing at it) posts no fresh card, and its old
    // cards are closed at a later reload (the admin is where they are decided meanwhile).
    repost: async (ids) => {
      try { await built?.repost?.(ids); } catch { /* no fresh card: decided in the admin */ }
    },
    adopt: (record, post) => {
      try { return built?.adopt?.(record, post)?.catch(() => false); } catch { return undefined; }
    },
    closing: (record, timezone) => {
      try { return built?.closing?.(record, timezone); } catch { return undefined; }
    },
    ending: (record) => {
      try { return built?.ending?.(record); } catch { return undefined; }
    },
    // Not working: refused, saying so (the generic route then lets the owner narrow through Household's records alone).
    access: (house, id, pets, writePolicy) => {
      if (!built || closed()) throw notWorking();
      if (!built.access) throw new HouseholdError(`${kind.label}'s bots and access are changed on its own page`);
      return built.access(house, id, pets, writePolicy);
    },
    // Not working, it can't tell: what waits on it waits on, as for a connector not working.
    connected: (house, id) => {
      if (!built || closed()) return undefined;
      try { return built.connected?.(house, id); } catch { return undefined; }
    },
    stop: () => {
      try { built?.stop(); } catch (error) { degrade(TROUBLE.stop, error); }
    },
  };
}

/**
 * `ask` of every connector, each whatever the others did; then the first failure, if any, thrown: a deleted bot is
 * forgotten by every connector that can, and what could not be read is never taken for nothing.
 */
export function everyConnector(connectors: readonly Connector[], ask: (connector: Connector) => void): void {
  let first: { error: unknown } | undefined;
  for (const connector of connectors) {
    try { ask(connector); } catch (error) { first ??= { error }; }
  }
  if (first) throw first.error;
}

/** The order the admin and `house connector ls` list the kinds in, and their routes are asked in. */
const LISTING: readonly ConnectorProvider[] = ["mail", "whatsapp"];
/** The order a bot's tool list has the kinds' tools in. */
const TOOLS: readonly ConnectorProvider[] = ["mail", "whatsapp"];

const inOrder = (connectors: readonly Connector[], order: readonly ConnectorProvider[]): Connector[] =>
  [...connectors].sort((a, b) => order.indexOf(a.provider) - order.indexOf(b.provider));
/** `connectors` in the order they are listed. */
export const listed = (connectors: readonly Connector[]): Connector[] => inOrder(connectors, LISTING);
/** A connector's tool provider's id. */
const connectorToolsId = (provider: ConnectorProvider) => `connectors/${provider}`;
/**
 * Every connector's tools for bots as a tool provider each, in the order of a bot's tool list: one whose tools cannot
 * be made fails alone.
 */
export const connectorToolProviders = (connectors: readonly Connector[]): ToolProvider[] =>
  inOrder(connectors, TOOLS).map((connector) => ({ id: connectorToolsId(connector.provider), label: `connector ${connector.label}'s tools`, tools: () => connector.tools(), secrets: () => connector.secretValues() }));

/** The one route that changes any connection's bots and access, whatever its kind (`connectorAccessRoutes`). */
export const CONNECTOR_ACCESS_ROUTES: readonly RouteEntry[] = [
  { method: "PATCH", pattern: /^\/api\/houses\/[^/]+\/connectors\/[a-z][a-z0-9]{1,30}\/[^/]+\/access$/ },
];

/** How far each access reaches: what a narrowing may only lower. */
const REACH: Record<ConnectorWritePolicy, number> = { disabled: 0, approval: 1, auto: 2 };

/**
 * A kind's own binding fields made no wider than `policy` (Mail's sending and mailbox changes): off with read only; a
 * policy kept no wider than it otherwise. What a narrowing through Household's records alone writes.
 */
function narrowedFields(fields: Readonly<Record<string, unknown>> | undefined, policy: ConnectorWritePolicy): Record<string, unknown> | undefined {
  if (!fields) return undefined;
  return Object.fromEntries(Object.entries(fields).map(([field, value]) => {
    if (typeof value === "boolean") return [field, policy === "disabled" ? false : value];
    const parsed = connectorWritePolicySchema.safeParse(value);
    if (!parsed.success) return [field, value];
    return [field, REACH[parsed.data] > REACH[policy] ? policy : parsed.data];
  }));
}

/**
 * `PATCH /api/houses/<workspace>/connectors/<kind>/<id>/access` with `{pets, writePolicy?}`: any connection's bots and
 * access, for the admin and `house connector access` alike (parity). A kind that works checks and applies it as its own
 * edit does (its bots it may bind, its work under way stopped). One that doesn't work can still be narrowed, through
 * Household's records alone: only bots bound now, an access no wider, so the owner can always take access away.
 */
export function connectorAccessRoutes(connectors: readonly Connector[] | (() => readonly Connector[]), bindings: ConnectorBindings) {
  const every = typeof connectors === "function" ? connectors : () => connectors;
  return tabled(CONNECTOR_ACCESS_ROUTES, async (request: Request): Promise<Response | undefined> => {
    const match = /^\/api\/houses\/([^/]+)\/connectors\/([a-z][a-z0-9]{1,30})\/([^/]+)\/access$/.exec(new URL(request.url).pathname);
    if (!match) return undefined;
    const house = decodeURIComponent(match[1]!), kind = match[2]!, id = decodeURIComponent(match[3]!);
    const found = every().find((each) => each.provider === kind);
    if (!found) return Response.json({ error: `no connector kind ${kind}` }, { status: 404 });
    let body: unknown;
    try { body = await request.json(); } catch { throw new HouseholdError("The request body is not valid JSON"); }
    const parsed = connectorAccessSchema.extend({ accessRevision: z.string().max(64).optional() }).safeParse(body);
    if (!parsed.success) throw new HouseholdError("bots must be a list of this workspace's bot names");
    const { pets, writePolicy, accessRevision: seen } = parsed.data;
    const json = (value: unknown) => Response.json(value, { headers: { "cache-control": "no-store" } });
    // Over its bots and access as the page or command was shown them (its kind's own summary, now, right before the
    // change: nothing runs between): a change made since (a bot taken off it) is refused, never given back.
    if (seen !== undefined) {
      const shown = found.routes.summary?.(house).accounts.find((account) => account.id === id);
      // A kind's own revision (Mail's: every grant, the account it is) where its summary gives one.
      if (!shown || (shown.accessRevision ?? accessRevision(kind, house, shown)) !== seen) throw new ChangedSince(ACCESS_CHANGED);
    }
    try {
      return json(found.access ? found.access(house, id, pets, writePolicy) : (() => { throw new ConnectorNotWorking(`${found.label} can't change its bots here`); })());
    } catch (error) {
      if (!(error instanceof ConnectorNotWorking)) throw error;
      // Not working: narrowed through Household's records alone, never widened.
      const binding = bindings.binding(kind, house, id);
      if (!binding) throw error;
      const bound = bindings.bots(kind, house, id);
      const policy = writePolicy ?? binding.writePolicy;
      if (!pets.every((pet) => bound.includes(pet)) || REACH[policy] > REACH[binding.writePolicy]) throw new HouseholdError(`${found.label} isn't working now, so only taking bots or access away is possible until it works`);
      const fields = narrowedFields(binding.fields, policy);
      bindings.choose(kind, house, id, { account: binding.account, ...(binding.accountId !== undefined ? { accountId: binding.accountId } : {}), names: [...new Set(pets)], writePolicy: policy, ...(fields ? { fields } : {}) });
      return json({ id, bots: bindings.bots(kind, house, id), access: policy, notWorking: true });
    }
  });
}
