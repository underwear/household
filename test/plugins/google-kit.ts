import { join } from "node:path";
import { ApprovalService } from "../../src/app/approvals";
import { ConnectorWrites, type ConnectorWriteApproval } from "../../src/app/connector-writes";
import { LEGACY_CONNECTOR_LISTS } from "../../src/app/connectors";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginConnectors, type PluginConnectorsDeps } from "../../src/app/plugin-connectors";
import type { PluginContext } from "../../src/core/plugin";
import { PluginHost, PortBook, pluginLib, type PluginConnectorKind } from "../../src/app/plugin-host";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import { bundledFiles, LEGACY_GRANTS, type BundledPlugin } from "../../src/app/plugins";
import type { CallerGate } from "../../src/app/revocations";
import { legacyConnectorKey } from "../../src/core/connector-lists";
import type { ConnectorWritePolicy } from "../../src/core/connector-write-policy";
import type { House } from "../../src/core/household";
import type { PetIdentity } from "../../src/infra/agent-api";
import { ApprovalBlobStore } from "../../src/infra/approval-blob-store";
import type { OutboundDialer } from "../../src/infra/outbound";
import { SqliteStore } from "../../src/infra/sqlite-store";
import manifest from "../../src/plugins/google/package.json" with { type: "json" };
import { googleOperations } from "../../src/plugins/google/operations.ts";
import { GOOGLE_SCOPES, GOOGLE_WRITE_SCOPES } from "../../src/plugins/google/services.ts";
import { tempDir } from "../helpers";
import { recordedBindings } from "../app/connector-list-fixtures";

/*
 * The Google plugin under test: its real code (src/plugins/google), bundled, in a real plugin host and core's connector
 * frame, with Google itself a fake (`GoogleFake`) under `ctx.net`'s rules: every request the plugin makes goes through
 * the host's checks (declared hosts, screened addresses) to the fake's dialer, never to Google. What the fake received is
 * what went on the wire.
 */

/** Every scope Household asks for, read and write. */
export const ALL_SCOPES = [...Object.values(GOOGLE_SCOPES), ...Object.values(GOOGLE_WRITE_SCOPES)].flat().join(" ");
/** Google's operations as the plugin makes them (Household's zod and errors). */
export const GOOGLE = googleOperations(pluginLib());
/** Where Google's hosts resolve under test: a public address, never dialed (the fake answers in memory). */
export const GOOGLE_ADDRESS = "93.184.215.14";
/** The hosts the plugin declares (its manifest's `household.outbound.hosts`). */
export const GOOGLE_HOSTS: readonly string[] = manifest.household.outbound.hosts;
/** The OAuth client the tests' Household has (a source build has none of its own): through `ctx.hostEnv`. */
export const CLIENT_ENV = { HOUSEHOLD_GOOGLE_CLIENT_ID: "client-id", HOUSEHOLD_GOOGLE_CLIENT_SECRET: "client-secret-value" };

/** One request as it reached the fake: on the wire, after the host's rules (its URL is the host's, its body its bytes). */
export interface Received { url: string; method: string; headers: Record<string, string>; body: Uint8Array; text: string }
export type GoogleHandler = (request: Received) => Response | Promise<Response>;

/** Google, faked: its token endpoint, who signs in, and its APIs, each replaceable; everything it receives, in order. */
export class GoogleFake {
  readonly calls: Received[] = [];
  /** Each request's signal, in order (what a deadline or a narrowing aborts). */
  readonly signals: AbortSignal[] = [];
  subject = "123";
  email = "me@example.com";
  refreshes = 0;
  api: GoogleHandler = () => Response.json({ messages: [] });
  token: GoogleHandler = (request) => {
    if (new URLSearchParams(request.text).get("grant_type") === "refresh_token") this.refreshes++;
    return Response.json({ access_token: "private-access", refresh_token: "private-refresh", expires_in: 3600, scope: ALL_SCOPES });
  };

  async handle(request: Received): Promise<Response> {
    this.calls.push(request);
    if (request.url === "https://oauth2.googleapis.com/token") return this.token(request);
    if (request.url.startsWith("https://openidconnect.googleapis.com/v1/userinfo")) return Response.json({ sub: this.subject, email: this.email, email_verified: true });
    return this.api(request);
  }

  /** What the host dials for `ctx.net`: Google's hosts only, answered by this fake in memory. */
  dialer(): OutboundDialer {
    return {
      fetch: async (target, request) => {
        // Google's hosts only: any other host's request finds nothing there (as a port nothing listens on).
        if (!GOOGLE_HOSTS.includes(target.serverName)) throw new Error(`connection refused (${target.serverName})`);
        const body = request.body === null ? new Uint8Array() : request.body instanceof ReadableStream ? new Uint8Array(await new Response(request.body).arrayBuffer()) : request.body;
        const headers = Object.fromEntries([...request.headers].map(([name, value]) => [name.toLowerCase(), value]));
        request.signal.throwIfAborted();
        this.signals.push(request.signal);
        // Answered whatever happens to the request meanwhile (as a server that took it does): Household's side decides what it reads.
        return this.handle({ url: `https://${target.authority}${request.path}`, method: request.method, headers, body, text: new TextDecoder().decode(body) });
      },
      socket: () => { throw new Error("Google's fake opens no socket"); },
    };
  }

  /** The outbound seam of a plugin host or a daemon: Google's hosts resolve to a public address, dialed into this fake. */
  outbound() {
    return { resolve: async () => [GOOGLE_ADDRESS], ownAddresses: () => [], dialer: this.dialer() };
  }
}

/** The Google plugin as Household bundles it: its manifest, its daemon entry, its files' digest (`files`, else its folder's). */
export function googleBundled(files?: string, capture?: (ctx: PluginContext) => void): BundledPlugin {
  return {
    manifest, files: () => files ?? bundledFiles("google"),
    load: async () => {
      const plugin = await import("../../src/plugins/google/daemon.ts");
      return capture ? { ...plugin, activate: (ctx: PluginContext) => { capture(ctx); return plugin.activate(ctx); } } : plugin;
    },
  };
}

/** A workspace with two bots, a sideworker of the first, and a scout: the old suite's. */
export const HOME: House = { name: "home", pets: [{ name: "alice" }, { name: "bob" }, { name: "worker", sideworker: { parent: "alice", cwd: "/" } }, { name: "scout", scout: {} as never }], network: { kind: "allowlist", allow: [] }, people: { owners: [] }, channels: [] };
export const ORIGIN = "http://127.0.0.1:7777";
const SESSION = "session";

const gateOpen: CallerGate = { revoked: () => false, admit: () => ({}) as never, admitted: () => true, fence: (_c, signal) => ({ signal: signal ?? new AbortController().signal, release: () => {} }), fenced: (_a, signal) => ({ signal: signal ?? new AbortController().signal, release: () => {} }) };

export interface GoogleKitOptions {
  approval?: ConnectorWriteApproval;
  gate?: CallerGate;
  /** The daemon's environment the plugin may read (its OAuth client): `CLIENT_ENV` unless given. */
  hostEnv?: Record<string, string>;
  /** Its files' digest (its build). */
  files?: string;
  /** Files on disk (the database and its blobs): the secret scan reads them raw. */
  onDisk?: boolean;
  /** The plugin host's clock (what its redaction slots lapse by): the system's unless given. */
  hostNow?: () => number;
  /** Shorter deadlines of calls into the plugin (`PluginConnectorsDeps.deadlines`). */
  deadlines?: PluginConnectorsDeps["deadlines"];
}

/**
 * The plugin in a plugin host and core's connector frame over one database, Google faked; workspaces `home` and
 * `other` placed. Stopped by the returned `stop` (each test's `afterEach`).
 */
export async function googleKit(options: GoogleKitOptions = {}) {
  const google = new GoogleFake();
  const dir = tempDir();
  const database = options.onDisk ? join(dir, "household.db") : ":memory:";
  const blobsFile = options.onDisk ? join(dir, "approval-blobs.db") : ":memory:";
  const store = new SqliteStore(database);
  const blobs = new ApprovalBlobStore(blobsFile);
  const approvals = new ApprovalService({ store: store.approvals, blobs: () => blobs });
  /** Each bot's live incarnation, by name (its own `<house>/<name>` unless a test sets one). */
  const lives = new Map<string, string>();
  const incarnation = (caller: { house: string; pet: string }) => lives.get(caller.pet) ?? `${caller.house}/${caller.pet}`;
  const gate = options.gate ?? gateOpen;
  const writes = new ConnectorWrites(store, options.approval, Date.now, undefined, incarnation, options.gate, approvals);
  const bindings = recordedBindings(store, (house, pet) => lives.get(pet) ?? `${house}/${pet}`);
  const outbox = new Map<string, Uint8Array>(), inbox = new Map<string, Uint8Array>();
  const hooks: { reading?: () => void } = {};
  const files = {
    read: async (_caller: PetIdentity, path: string, max: number) => { hooks.reading?.(); const bytes = outbox.get(path); if (!bytes) throw new Error("no such file"); if (bytes.length > max) throw new Error("file too large"); return bytes; },
    save: async (_caller: PetIdentity, name: string, bytes: Uint8Array) => { const path = `.household/inbox/2026-11-24/${name}`; inbox.set(path, bytes); return path; },
  };
  const lines: string[] = [];
  let houses: House[] = [HOME, { ...HOME, name: "other" }];
  let frame: PluginConnectors | undefined;
  /** What the plugin was given at each activation (`ctx`). */
  const contexts: PluginContext[] = [];
  const stateDir = tempDir();
  const host = new PluginHost({
    stateDir, version: "0.23.0", bundled: [googleBundled(options.files, (ctx) => { contexts.push(ctx); })], records: store.plugins, legacy: LEGACY_GRANTS,
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) }, redact: (text) => text,
    reservedIds: () => [], houses: () => houses, ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    coreNames: () => ({ kinds: [], platforms: [], connectors: ["slack", "microsoft", "mail", "whatsapp"], credentialSources: [] }),
    kv: store, connectorLists: new Map([...LEGACY_CONNECTOR_LISTS].map(([kind, shape]) => [legacyConnectorKey(kind), shape])),
    hostEnv: options.hostEnv ?? CLIENT_ENV, outbound: google.outbound(), timeouts: { refreshWindow: 0 }, ...(options.hostNow ? { now: options.hostNow } : {}),
    connectors: { register: (plugin) => frame!.register(plugin, () => []), removed: (...args) => frame!.removed(...args), relabel: (...args) => frame!.relabel(...args), active: (plugin) => frame!.activated(plugin), ended: (plugin, how) => frame!.ended(plugin, how) },
  });
  frame = new PluginConnectors({
    kinds: () => host.connectorKinds(), bindings, writes, gate, files: () => files, incarnation, webOrigin: () => ORIGIN,
    mark: (plugin, slot, value) => host.markFor(plugin, slot, value), unmark: (plugin, slot) => host.releaseFor(plugin, slot), trouble: (plugin, reason) => host.troubleFor(plugin, reason),
    redact: (text) => host.redactMarked(text), log: (line) => lines.push(line), ...(options.deadlines ? { deadlines: options.deadlines } : {}),
  });
  host.discover();
  await host.prepare(undefined);
  host.parsed();
  await host.activateAll();
  frame.setHouses(houses);
  const stop = async () => { frame!.stop(); writes.stop(); await host.stopAll(); approvals.stop(); store.close(); blobs.close(); };

  const kind = (): PluginConnectorKind => host.connectorKinds().find((each) => each.kind === "google")!;
  const connector = () => frame!.list().find((each) => each.provider === "google")!;
  /** A sign-in begun from the admin (its session), as the connect dialog begins it: the address Google's page opens at. */
  const begin = async (house = "home", fields: Record<string, unknown> = { services: ["gmail", "drive", "calendar"] }, pets: string[] = ["alice"], writePolicy: ConnectorWritePolicy = "disabled", reconnects?: string) => {
    const begun = await frame!.begin("google", house, { flow: "oauth", fields, pets, writePolicy, ...(reconnects ? { reconnects } : {}) }, SESSION, ORIGIN);
    return new URL(begun.view.url!);
  };
  /** Google's redirect back, with `code` (or a refusal), as the owner's browser brings it (the sign-in's cookie). */
  const callback = (start: URL, code = "code", session = SESSION) => frame!.routes(new Request(`${start.searchParams.get("redirect_uri")}?code=${code}&state=${start.searchParams.get("state")}`, { headers: { cookie: `household_oauth_7777=${session}` } }));
  /** A connection made in `house`, its bots `pets` with `writePolicy` (read only unless said), and its id. */
  const connect = async (writePolicy: ConnectorWritePolicy | boolean = "disabled", house = "home", pets: string[] = ["alice"], fields?: Record<string, unknown>) => {
    const policy = writePolicy === true ? "auto" : writePolicy === false ? "disabled" : writePolicy;
    const before = new Set(frame!.connectionsIn("google", house).map((each) => each.id));
    const answer = await callback(await begin(house, fields, pets, policy));
    if (answer?.status !== 303) throw new Error(`the sign-in did not finish: ${answer?.status} ${await answer?.text()}`);
    return frame!.connectionsIn("google", house).find((each) => !before.has(each.id))!.id;
  };
  /** The owner's choice of a connection's bots and access (the generic access route's). */
  const share = (id: string, pets: string[], writePolicy?: ConnectorWritePolicy, house = "home") => connector().access!(house, id, pets, writePolicy);
  /** A bot's request through a connection (its tool's `request`). */
  const request = (caller: PetIdentity, id: string, operation: string, params: unknown = {}, signal?: AbortSignal, clientRequestId?: string) =>
    frame!.request("google", caller, id, operation, params, signal, clientRequestId) as Promise<{ trust: string; data: Record<string, unknown> }>;
  /** A bot's tool call as it is made (name without its prefix), its answer parsed. */
  const tool = async (caller: PetIdentity, name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const found = frame!.tools("google").find((each) => each.name === `household_connectors_google_${name}`)!;
    return JSON.parse(await found.call(caller, args, signal)) as unknown;
  };
  /** The workspaces placed again (a reload): a removed workspace's bindings dropped and its accounts forgotten, as the daemon's reload does. */
  const place = (next: House[]) => { houses = next; bindings.follow(next, () => false); frame!.setHouses(next); };
  /** Google's list as stored. */
  const stored = () => JSON.parse(store.get("house.connectors.google.v1") ?? "[]") as Record<string, unknown>[];
  /** Every stored access token made expired: the next call refreshes it. */
  const expire = () => store.set("house.connectors.google.v1", JSON.stringify(stored().map((c) => ({ ...c, expiresAt: 0 }))));
  const disconnect = (id: string, house = "home") => frame!.routes(new Request(`${ORIGIN}/api/houses/${house}/connectors/google/${id}`, { method: "DELETE" }));
  return { google, contexts, store, host, frame, writes, approvals, bindings, lives, outbox, inbox, hooks, lines, database, blobsFile, kind, connector, begin, callback, connect, share, request, tool, place, stored, expire, disconnect, stop };
}
export type GoogleKit = Awaited<ReturnType<typeof googleKit>>;
