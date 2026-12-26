import { Database } from "bun:sqlite";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import type { DashboardLink } from "../../src/app/daemon";
import { connector, connectorKinds, type ConnectorKind, type ConnectorOptions } from "../../src/app/connectors";
import { MailConnectors } from "../../src/app/mail-connectors";
import { mailConnectorRoutes } from "../../src/app/mail-connector-routes";
import { mailConnectorTools } from "../../src/app/mail-connector-tools";
import { bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import { WhatsAppConnectors } from "../../src/app/whatsapp-connectors";
import { whatsappConnectorRoutes } from "../../src/app/whatsapp-connector-routes";
import { whatsappConnectorTools } from "../../src/app/whatsapp-connector-tools";
import { CONNECTOR_MARK, legacyConnectorKey } from "../../src/core/connector-lists";
import type { HouseholdPlugin, PluginContext } from "../../src/core/plugin";
import { approvalRunFile } from "../../src/infra/approval-store";
import { callControl } from "../../src/infra/control-socket";
import { mailDriver, type MailDriver } from "../../src/infra/mail/client";
import type { OutboundDialer } from "../../src/infra/outbound";
import type { WhatsAppClient, WhatsAppClientOptions } from "../../src/infra/whatsapp/client";
import { waitFor } from "../helpers";
import { CLIENT_ENV as GOOGLE_ENV, GoogleFake, GOOGLE_HOSTS } from "../plugins/google-kit";
import { CLIENT_ENV as MICROSOFT_ENV, MicrosoftFake, MICROSOFT_HOSTS } from "../plugins/microsoft-kit";
import { CLIENT_ENV as SLACK_ENV, SlackFake, SLACK_HOSTS, ALL_SCOPES as SLACK_SCOPES } from "../plugins/slack-connector-kit";
import { telegramOrigins } from "../plugins/telegram-kit";
import { FAKE_HARNESS, FIXTURE, FIXTURE_CONNECTION, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * The step-4 gate's connector seed (p4-design.md §11), on the B0 fixture (household-fixture.ts): a workspace with bots
 * A (`sibling`) and B (`other`) and A's sideworker S, its Telegram chat a fake one; what Household 0.21 left of its
 * connectors, before any of this version ran over it:
 *   - Google bound to A with Ask me first: two accounts, from main's own database (test/fixtures/google-upgrade, made
 *     by core's Google), with changes waiting for the owner as that code wrote them (legacy rows, no pin): an email,
 *     a draft sent with a PDF attachment (a blob, and its `gmail-draft:` lock), a Drive upload (a blob), an event;
 *   - the Slack connector bound to B with Full access; Microsoft To Do bound to A with Full access;
 *   - Email bound to B (core-side, Ask me first), and a WhatsApp pairing of A's waiting to be paired again;
 * every list as 0.21 wrote it: each entry naming its bots, its access its own, no records of bindings yet.
 *
 * Google, Slack and Microsoft are fakes behind `ctx.net`'s rules (`DaemonDeps.outbound`: the resolver and the dialer
 * below every check); Email's transport and WhatsApp's client are fakes too. No name resolves but the three plugins'
 * hosts, and nothing is dialed but the fakes: a fixture that asked anything else is refused.
 */

export const A = FIXTURE.bot, S = FIXTURE.worker, B = "other";
export const WAIT = 10_000;
const UPGRADE = join(import.meta.dir, "..", "fixtures", "google-upgrade");
/** Main's second Google account (Ask me first, A bound), and its changes waiting: a Drive upload and an event. */
export const SECOND = "36759b49-849a-46ec-bb37-055c2fee2136";
/** Main's changes waiting, by operation: on the fixture's account an email and a draft, on the second an upload and an event. */
export const WAITING = {
  email: "4ac07dce-9a3c-41f0-b760-bd4b6c66067d",
  draft: "b4e6305a-6a68-478c-831f-e619740a608a",
  upload: "c716d553-65b6-4f9e-a190-63ff67fef480",
  event: "4c5b8b2e-ae2a-45a4-b7f2-0757c257fcbd",
} as const;
export const DRAFT_LOCK = "gmail-draft:fixture-subject/draft-7";

export const SLACK_CONNECTION = "slack-b";
export const SLACK_TOKEN = "xoxp-gate-synthetic-user-token-0000";
export const SLACK_REFRESH = "xoxe-gate-synthetic-refresh-0000";
export const MICROSOFT_CONNECTION = "microsoft-a";
export const MICROSOFT_TOKEN = "gate-microsoft-access-token-0000";
export const MAIL_CONNECTION = "mail-b";
export const MAIL_PASSWORD = "gate-imap-password-0000";
export const WHATSAPP_CONNECTION = "whatsapp-a";
const FAR = 4_102_444_800_000;

/** The lists as Household 0.21 left them (Google's but for its two entries' bots and access: those as 0.21 had them). */
export const V021_LISTS: Record<string, Record<string, unknown>[]> = {
  slack: [{ id: SLACK_CONNECTION, house: FIXTURE.house, token: SLACK_TOKEN, refreshToken: SLACK_REFRESH, expiresAt: FAR, clientId: SLACK_ENV.HOUSEHOLD_SLACK_CLIENT_ID, writePolicy: "auto", allowWrite: true, pets: [B], teamId: "T123", team: "Personal", userId: "U123", user: "igor", scopes: [...SLACK_SCOPES], connectedAt: "2026-12-01T00:00:00.000Z", needsReconnect: false }],
  microsoft: [{ id: MICROSOFT_CONNECTION, house: FIXTURE.house, subject: "account-1", clientId: MICROSOFT_ENV.HOUSEHOLD_MICROSOFT_CLIENT_ID, account: "account-1@example.com", displayName: "Owner", writable: true, pets: [A], writePolicy: "auto", connectedAt: "2026-12-01T00:00:00.000Z", needsReconnect: false, accessToken: MICROSOFT_TOKEN, refreshToken: "gate-microsoft-refresh-0000", expiresAt: FAR }],
  mail: [{ id: MAIL_CONNECTION, house: FIXTURE.house, revision: "r1", connectedAt: "2026-12-01T00:00:00.000Z", title: "Mail", email: "owner@example.org", displayName: "Owner", imap: { host: "127.0.0.1", port: 1, security: "tls", username: "owner", password: MAIL_PASSWORD }, smtp: { host: "127.0.0.1", port: 2, security: "tls", username: "owner", password: "gate-smtp-password-0000" }, sentFolder: "Sent", draftsFolder: "Drafts", trashFolder: "Trash", sendPolicy: "approval", allowManage: false, pets: [B] }],
  whatsapp: [{ id: WHATSAPP_CONNECTION, house: FIXTURE.house, phone: "15550001111", jid: "15550001111@s.whatsapp.net", name: "Phone", auth: "gate-auth", pets: [A], writePolicy: "disabled", connectedAt: "2026-12-01T00:00:00.000Z", needsReconnect: true }],
};

/** The daemon's environment its plugins may read: each one's OAuth client (a source build has none of its own). */
export const HOST_ENV = { ...GOOGLE_ENV, ...SLACK_ENV, ...MICROSOFT_ENV };

/** Google, Slack and Microsoft faked; a name of none of theirs never resolves, and nothing else is dialed. */
export function fakeProviders() {
  const google = new GoogleFake(), slack = new SlackFake(), microsoft = new MicrosoftFake();
  const owners: [readonly string[], OutboundDialer][] = [[GOOGLE_HOSTS, google.dialer()], [SLACK_HOSTS, slack.dialer()], [MICROSOFT_HOSTS, microsoft.dialer()]];
  /** Every name the plugins' fetches resolved (the gate refuses any other). */
  const resolved: string[] = [];
  const dialer: OutboundDialer = {
    fetch: (target, request) => {
      const owner = owners.find(([hosts]) => hosts.includes(target.serverName));
      if (!owner) return Promise.reject(new Error(`the gate dials no ${target.serverName}`));
      return owner[1].fetch(target, request);
    },
    socket: (target) => { throw new Error(`the gate opens no socket to ${target.serverName}`); },
  };
  const resolve = async (host: string): Promise<string[]> => {
    if (!owners.some(([hosts]) => hosts.includes(host))) throw new Error(`the gate resolves no host (${host})`);
    resolved.push(host);
    return ["93.184.215.14"];
  };
  return { google, slack, microsoft, resolved, outbound: { resolve, ownAddresses: () => [], dialer, origins: telegramOrigins("http://127.0.0.1:1") } };
}
export type Providers = ReturnType<typeof fakeProviders>;

/** Email's transport, faked: what each operation was asked, and its answers (an empty mailbox, a send taken). */
export function fakeMail() {
  const asked: { operation: string; params: unknown }[] = [];
  const driver: MailDriver = async (config, operation, params, signal) => {
    asked.push({ operation, params: structuredClone(params) });
    // A message composed as the real driver composes it (no server: nothing leaves this computer).
    if (operation === "compose") return mailDriver(config, operation, params, signal);
    if (operation === "send") return { delivery: "sent" };
    if (operation === "probe") return { ok: true };
    return { done: true };
  };
  return { asked, driver };
}

/** WhatsApp's client, faked: each pairing's client (its events to drive), nothing sent anywhere. */
export function fakeWhatsApp() {
  const clients: WhatsAppClientOptions[] = [];
  const factory = (options: WhatsAppClientOptions): WhatsAppClient => {
    clients.push(options);
    return {
      requestPairingCode: async () => "ABCD1234", sendText: async () => ({ id: "sent" }), sendFile: async () => ({ id: "file" }), react: async () => {},
      resolve: async (phone) => `${phone}@s.whatsapp.net`, download: async () => new Uint8Array(), logout: async () => {}, end: () => {},
    };
  };
  return { clients, factory };
}

/** Household's kinds of connector, Email's and WhatsApp's over fakes (`fakeMail`, `fakeWhatsApp`). */
export function fakedKinds(mail: ReturnType<typeof fakeMail>, whatsapp: ReturnType<typeof fakeWhatsApp>) {
  return (options: ConnectorOptions): ConnectorKind[] => connectorKinds(options).map((kind): ConnectorKind => {
    if (kind.provider === "mail") return { ...kind, build: (gate) => connector(new MailConnectors(options.store, { files: options.files(), driver: mail.driver, approval: options.mailApproval, writes: options.writes, incarnation: options.incarnation, gate, bindings: options.bindings }), mailConnectorRoutes, mailConnectorTools, (service, house, id, pets, policy) => service.setAccess(house, id, pets, policy)) };
    if (kind.provider === "whatsapp") return { ...kind, build: (gate) => connector(new WhatsAppConnectors(options.store, { data: options.whatsapp!, files: options.files(), writes: options.writes, log: options.log, factory: whatsapp.factory, incarnation: options.incarnation, gate, bindings: options.bindings }), whatsappConnectorRoutes, whatsappConnectorTools, (service, house, id, pets, policy) => service.setAccess(house, id, { pets, ...(policy ? { writePolicy: policy } : {}) })) };
    return kind;
  });
}

/** The bundled plugins, each one's ctx of every activation kept (`contexts`, by id); `more` added (fixtures). */
export function capturedBundled(more: BundledPlugin[] = []): { bundled: BundledPlugin[]; contexts: Map<string, PluginContext[]> } {
  const contexts = new Map<string, PluginContext[]>();
  const bundled = bundledPlugins().map((plugin): BundledPlugin => {
    const id = (plugin.manifest as { household: { id: string } }).household.id;
    return {
      ...plugin,
      load: async () => {
        const module = await plugin.load() as HouseholdPlugin;
        if (!module.activate) return module;
        return { ...module, activate: (ctx: PluginContext) => { contexts.set(id, [...(contexts.get(id) ?? []), ctx]); return module.activate!(ctx); } };
      },
    };
  });
  return { bundled: [...bundled, ...more], contexts };
}

/** Rewrites a database as Household 0.21 left it: `rewrite` gets it open (between runs). */
export function asOlder(f: HouseholdFixture, rewrite: (db: Database) => void): void {
  const db = new Database(join(f.paths.stateDir, "household.db"));
  try { rewrite(db); } finally { db.close(); }
}

/** A list as stored, parsed. */
export const listOf = (f: HouseholdFixture, kind: string) => f.read((store) => JSON.parse(store.get(legacyConnectorKey(kind)) ?? "[]") as Record<string, unknown>[]);
/** A list as stored, raw. */
export const rawListOf = (f: HouseholdFixture, kind: string) => f.read((store) => store.get(legacyConnectorKey(kind)));
/** Household's records of a kind's bindings: each connection's bots (with incarnations) and access. */
export const bindingsOf = (f: HouseholdFixture, kind: string) => f.read((store) => store.connectorBindings.list(kind).map(({ connection, pets, writePolicy, fields }) => ({ connection, pets, writePolicy, ...(fields ? { fields } : {}) })));
/** An approval record as stored. */
export const recordOf = (f: HouseholdFixture, id: string) => f.read((store) => store.approvals.get(id))!;
/** A bot's live incarnation. */
export const incarnationOf = (f: HouseholdFixture, pet: string) => f.read((store) => store.incarnations.current(FIXTURE.house, pet)?.id);

export type ConnectorGate = Awaited<ReturnType<typeof connectorGate>>;

/**
 * The seeded fixture, its daemon stopped. `start()` starts it over the fakes with Household's bundled plugins (each
 * activation's ctx in `contexts`), unless given other plugins; `stop` of what it returns stops it. Its fakes stay the
 * same across starts.
 */
export async function connectorGate() {
  const f = await householdFixture({ database: join(UPGRADE, "household.db"), blobs: join(UPGRADE, "approval-blobs.db") });
  // The same install main ran as (its state folder): the run that last owned the records.
  copyFileSync(join(UPGRADE, "approvals.run"), approvalRunFile(f.paths.stateDir));
  f.runtime.output = () => "READY";
  await f.config.addPet(FIXTURE.house, B, { title: "Other", agent: FAKE_HARNESS, key: "fake" });
  asOlder(f, (db) => {
    // What 0.21 had: no records of bindings; its lists naming their bots, each with its own access.
    db.run("DELETE FROM connector_bindings");
    const google = (JSON.parse((db.query("SELECT value FROM state WHERE key = 'house.connectors.google.v1'").get() as { value: string }).value) as Record<string, unknown>[])
      .map((entry) => ({ ...entry, pets: [A], writePolicy: "approval" }));
    db.run("UPDATE state SET value = ? WHERE key = 'house.connectors.google.v1'", [JSON.stringify(google)]);
    for (const [kind, list] of Object.entries(V021_LISTS)) db.run("INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)", [legacyConnectorKey(kind), JSON.stringify(list)]);
    // Upgraded right after 0.21 stopped: its changes' ten minutes have not run out.
    db.run("UPDATE approvals SET expires_at = ? WHERE state = 'pending'", [Date.now() + 600_000]);
  });
  const providers = fakeProviders();
  const mail = fakeMail();
  const whatsapp = fakeWhatsApp();
  const captured = capturedBundled();
  const lines = f.lines;
  /** Starts the daemon over the fakes; `extra` replaces its plugins or deadlines. Waits for the three connector plugins to be on unless `plugins` is given. */
  const start = async (extra: { bundled?: BundledPlugin[]; timeouts?: { refreshWindow?: number; inFlight?: number; executeDrain?: number } } = {}) => {
    const seen = lines.length;
    const daemon = await f.start({ connectorKinds: fakedKinds(mail, whatsapp), plugins: { bundled: extra.bundled ?? captured.bundled, hostEnv: HOST_ENV, timeouts: { devicePoll: 50, ...extra.timeouts } }, outbound: providers.outbound });
    try {
      if (!extra.bundled) await waitFor(() => ["Google (google", "Slack connector (slack-connector", "Microsoft To Do (microsoft"].every((label) => lines.slice(seen).some((line) => line.includes(`plugin ${label}`) && line.includes("is on"))), WAIT).catch((error: unknown) => { throw new Error(`${String(error)}: ${lines.slice(seen).filter((line) => line.includes("plugin")).join(" | ")}`); });
      await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === A) && f.gateway.policy.tokens.some((entry) => entry.pet === B), WAIT);
    } catch (error) { await daemon.stop(); throw error; }
    return daemon;
  };
  /** A bot's call of a tool through the agent API (as its relay makes it), its result's text. */
  const call = async (pet: string, name: string, args: Record<string, unknown>) => {
    const answer = await f.mcp(pet, { method: "tools/call", params: { name, arguments: args } });
    return { ...answer, text: JSON.stringify(answer.result ?? answer.error) };
  };
  /** A bot's request through a plugin kind's connection (`household_connectors_<kind>_request`). */
  const request = (pet: string, kind: string, connection: string, operation: string, params: Record<string, unknown> = {}, clientRequestId?: string) =>
    call(pet, `household_connectors_${kind}_request`, { connection, operation, params, ...(clientRequestId ? { clientRequestId } : {}) });
  /** The owner's choice of a connection's bots and access (the generic access route, as the admin and the CLI send it). */
  const access = (kind: string, connection: string, pets: string[], writePolicy?: string) => f.api("PATCH", `/api/houses/${FIXTURE.house}/connectors/${kind}/${connection}/access`, { pets, ...(writePolicy ? { writePolicy } : {}) });
  /** The admin's plugin list. */
  const plugins = async () => ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; reason?: string }[] }).plugins;
  /** A browser signed in to the admin (`house dashboard`'s link): its origin and cookie. */
  const browser = async () => {
    const dashboard = await callControl<DashboardLink>(f.paths.socket, "/dashboard");
    if (!dashboard || !("url" in dashboard)) throw new Error("the web admin is off");
    const origin = new URL(dashboard.url).origin;
    const cookie = (await fetch(dashboard.url, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0]!;
    return { origin, cookie };
  };
  return { f, lines, providers, mail, whatsapp, contexts: captured.contexts, start, call, request, access, plugins, browser };
}

/** Each kind's entries fail-closed with the mark (no bots, no access of their own), every other field as `before`. */
export function failClosed(entry: Record<string, unknown>, kind: string): Record<string, unknown> {
  const closed: Record<string, unknown> = { ...entry, pets: [CONNECTOR_MARK] };
  if (kind === "mail") return { ...closed, sendPolicy: "disabled", allowManage: false, ...(entry.writePolicy === undefined ? {} : { writePolicy: "disabled" }) };
  if (kind === "slack") return { ...closed, writePolicy: "disabled", allowWrite: false };
  return { ...closed, writePolicy: "disabled" };
}

export { FIXTURE, FIXTURE_CONNECTION };
