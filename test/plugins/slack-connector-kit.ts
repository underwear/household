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
import type { FlowView } from "../../src/core/connect-flows";
import { legacyConnectorKey } from "../../src/core/connector-lists";
import type { ConnectorWritePolicy } from "../../src/core/connector-write-policy";
import type { House } from "../../src/core/household";
import type { PetIdentity } from "../../src/infra/agent-api";
import { ApprovalBlobStore } from "../../src/infra/approval-blob-store";
import type { OutboundDialer } from "../../src/infra/outbound";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { HouseholdError } from "../../src/core/errors";
import manifest from "../../src/plugins/slack-connector/package.json" with { type: "json" };
import { slackOperations, SLACK_READ_SCOPES, SLACK_WRITE_SCOPES } from "../../src/plugins/slack-connector/operations.ts";
import { tempDir } from "../helpers";
import { recordedBindings } from "../app/connector-list-fixtures";

/*
 * The Slack connector plugin under test: its real code (src/plugins/slack-connector), bundled, in a real plugin host and
 * core's connector frame, with Slack itself a fake (`SlackFake`) under `ctx.net`'s rules: every request the plugin makes
 * goes through the host's checks (declared hosts, screened addresses) to the fake's dialer, never to Slack. What the
 * fake received is what went on the wire.
 */

/** Every scope a connection may ask for, read and write. */
export const ALL_SCOPES: readonly string[] = [...SLACK_READ_SCOPES, ...SLACK_WRITE_SCOPES];
/** The Slack connector's operations as the plugin makes them (Household's zod and errors). */
export const SLACK = slackOperations(pluginLib());
/** Where Slack's hosts resolve under test: a public address, never dialed (the fake answers in memory). */
export const SLACK_ADDRESS = "93.184.215.14";
/** The hosts the plugin declares (its manifest's `household.outbound.hosts`). */
export const SLACK_HOSTS: readonly string[] = manifest.household.outbound.hosts;
/** Where a sign-in through Household's Slack app ends (its manifest's paste redirect). */
export const SLACK_REDIRECT = manifest.household.connect.pasteRedirects[0]!;
/** The Slack app the tests' Household names (`HOUSEHOLD_SLACK_CLIENT_ID`, through `ctx.hostEnv`). */
export const CLIENT_ENV = { HOUSEHOLD_SLACK_CLIENT_ID: "123.456" };

/** One request as it reached the fake: on the wire, after the host's rules (its URL is the host's, its body its bytes). */
export interface Received { url: string; method: string; headers: Record<string, string>; body: Uint8Array; text: string }
export type SlackHandler = (request: Received) => Response | Promise<Response>;

/** Slack, faked: whose each token is (auth.test), its OAuth endpoint, and its methods, each replaceable; everything it receives, in order. */
export class SlackFake {
  readonly calls: Received[] = [];
  /** Each request's signal, in order (what a deadline or a narrowing aborts). */
  readonly signals: AbortSignal[] = [];
  /** What auth.test answers for each token (by its bearer), else `identity`. */
  readonly identities = new Map<string, Record<string, unknown>>();
  identity: Record<string, unknown> = { ok: true, team_id: "T123", team: "Personal", user_id: "U123", user: "igor" };
  /** The scopes auth.test says a token has. */
  scopes: readonly string[] = [...SLACK_READ_SCOPES];
  refreshes = 0;
  /** Slack's methods (all but auth.test and oauth.v2.access) and its file hosts. */
  api: SlackHandler = () => Response.json({ ok: true, messages: [{ text: "external" }], response_metadata: { next_cursor: "next" } });
  /** oauth.v2.access: a sign-in's code exchanged (a user's rotating token), or a refresh. */
  oauth: SlackHandler = (request) => {
    const form = new URLSearchParams(request.text);
    if (form.get("grant_type") === "refresh_token") { this.refreshes++; return Response.json({ ok: true, token_type: "user", access_token: "xoxp-rotated-access", refresh_token: "xoxe-rotated-refresh", expires_in: 43_200 }); }
    return Response.json({ ok: true, team: { id: "T123" }, authed_user: { id: "U123", token_type: "user", access_token: "xoxp-oauth-access", refresh_token: "xoxe-oauth-refresh", expires_in: 43_200 } });
  };

  async handle(request: Received): Promise<Response> {
    this.calls.push(request);
    if (request.url === "https://slack.com/api/auth.test") {
      const bearer = (request.headers.authorization ?? "").replace(/^Bearer /, "");
      return Response.json(this.identities.get(bearer) ?? this.identity, { headers: { "x-oauth-scopes": this.scopes.join(",") } });
    }
    if (request.url === "https://slack.com/api/oauth.v2.access") return this.oauth(request);
    return this.api(request);
  }

  /** The requests to one of Slack's methods (by its name), in order. */
  method(name: string): Received[] { return this.calls.filter((call) => call.url.split("?")[0] === `https://slack.com/api/${name}`); }

  /** What the host dials for `ctx.net`: Slack's hosts only, answered by this fake in memory. */
  dialer(): OutboundDialer {
    return {
      fetch: async (target, request) => {
        // Slack's hosts only: any other host's request finds nothing there (as a port nothing listens on).
        if (!SLACK_HOSTS.includes(target.serverName)) throw new Error(`connection refused (${target.serverName})`);
        const body = request.body === null ? new Uint8Array() : request.body instanceof ReadableStream ? new Uint8Array(await new Response(request.body).arrayBuffer()) : request.body;
        const headers = Object.fromEntries([...request.headers].map(([name, value]) => [name.toLowerCase(), value]));
        request.signal.throwIfAborted();
        this.signals.push(request.signal);
        // An answer still to come when the request is aborted never arrives (its connection closed, as a real one's is): so
        // a request made on a signal that ends too soon (a call's, for a refresh that must outlive it) loses its answer here
        // as it would on the wire. One answered already stays answered: Household's side decides what it reads.
        const { signal } = request;
        const answer = Promise.resolve(this.handle({ url: `https://${target.authority}${request.path}`, method: request.method, headers, body, text: new TextDecoder().decode(body) }));
        return new Promise<Response>((resolve, reject) => {
          const abort = () => reject(signal.reason ?? new DOMException("aborted", "AbortError"));
          signal.addEventListener("abort", abort, { once: true });
          answer.then((response) => { signal.removeEventListener("abort", abort); resolve(response); }, (error: unknown) => { signal.removeEventListener("abort", abort); reject(error); });
        });
      },
      socket: () => { throw new Error("Slack's fake opens no socket"); },
    };
  }

  /** The outbound seam of a plugin host or a daemon: Slack's hosts resolve to a public address, dialed into this fake. */
  outbound() {
    return { resolve: async () => [SLACK_ADDRESS], ownAddresses: () => [], dialer: this.dialer() };
  }
}

/** The Slack connector plugin as Household bundles it: its manifest, its daemon entry, its files' digest (`files`, else its folder's). */
export function slackConnectorBundled(files?: string, capture?: (ctx: PluginContext) => void): BundledPlugin {
  return {
    manifest, files: () => files ?? bundledFiles("slack-connector"),
    load: async () => {
      const plugin = await import("../../src/plugins/slack-connector/daemon.ts");
      return capture ? { ...plugin, activate: (ctx: PluginContext) => { capture(ctx); return plugin.activate(ctx); } } : plugin;
    },
  };
}

/** A workspace with two bots, a sideworker of the first, and a scout: the old suite's. */
export const HOME: House = { name: "home", pets: [{ name: "alice" }, { name: "bob" }, { name: "worker", sideworker: { parent: "alice", cwd: "/" } }, { name: "scout", scout: {} as never }], network: { kind: "allowlist", allow: [] }, people: { owners: [] }, channels: [] };
export const ORIGIN = "http://127.0.0.1:7777";
export const SESSION = "session";

const gateOpen: CallerGate = { revoked: () => false, admit: () => ({}) as never, admitted: () => true, fence: (_c, signal) => ({ signal: signal ?? new AbortController().signal, release: () => {} }), fenced: (_a, signal) => ({ signal: signal ?? new AbortController().signal, release: () => {} }) };

export interface SlackKitOptions {
  approval?: ConnectorWriteApproval;
  gate?: CallerGate;
  /** The daemon's environment the plugin may read (its Slack app): `CLIENT_ENV` unless given. */
  hostEnv?: Record<string, string>;
  /** Its files' digest (its build). */
  files?: string;
  /** Files on disk (the database and its blobs): the secret scan reads them raw. */
  onDisk?: boolean;
  /** The plugin host's clock (what its redaction slots and drain windows go by): the system's unless given. */
  hostNow?: () => number;
  /** Shorter deadlines of calls into the plugin (`PluginConnectorsDeps.deadlines`). */
  deadlines?: PluginConnectorsDeps["deadlines"];
  /** The frame's clock (what its flows expire by): the system's unless given. */
  now?: () => number;
  /** The host's drain bounds: its in-flight wait and its refresh window (0 unless given: a re-enable waits for nothing). */
  timeouts?: { inFlight?: number; refreshWindow?: number };
}

/**
 * The plugin in a plugin host and core's connector frame over one database, Slack faked; workspaces `home` and `other`
 * placed. Stopped by the returned `stop` (each test's `afterEach`).
 */
export async function slackKit(options: SlackKitOptions = {}) {
  const slack = new SlackFake();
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
  const hooks: { reading?: () => Promise<void> | void } = {};
  const reads: { caller: PetIdentity; path: string; max: number }[] = [];
  const files = {
    read: async (caller: PetIdentity, path: string, max: number) => { reads.push({ caller, path, max }); await hooks.reading?.(); const bytes = outbox.get(path); if (!bytes) throw new Error("no such file"); if (bytes.length > max) throw new Error("file too large"); return bytes; },
    save: async (_caller: PetIdentity, name: string, bytes: Uint8Array) => { const path = `.household/inbox/2026-11-24/${name}`; inbox.set(path, bytes); return path; },
  };
  const lines: string[] = [];
  let houses: House[] = [HOME, { ...HOME, name: "other" }];
  let frame: PluginConnectors | undefined;
  /** What the plugin was given at each activation (`ctx`). */
  const contexts: PluginContext[] = [];
  const stateDir = tempDir();
  const host = new PluginHost({
    stateDir, version: "0.23.0", bundled: [slackConnectorBundled(options.files, (ctx) => { contexts.push(ctx); })], records: store.plugins, legacy: LEGACY_GRANTS,
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) }, redact: (text) => text,
    reservedIds: () => [], houses: () => houses, ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    coreNames: () => ({ kinds: [], platforms: [], connectors: ["microsoft", "mail", "whatsapp"], credentialSources: [] }),
    kv: store, connectorLists: new Map([...LEGACY_CONNECTOR_LISTS].map(([kind, shape]) => [legacyConnectorKey(kind), shape])),
    hostEnv: options.hostEnv ?? CLIENT_ENV, outbound: slack.outbound(), timeouts: { refreshWindow: options.timeouts?.refreshWindow ?? 0, ...(options.timeouts?.inFlight !== undefined ? { inFlight: options.timeouts.inFlight } : {}) },
    ...(options.hostNow ? { now: options.hostNow } : {}),
    connectors: { register: (plugin) => frame!.register(plugin, () => []), removed: (...args) => frame!.removed(...args), relabel: (...args) => frame!.relabel(...args), active: (plugin) => frame!.activated(plugin), ended: (plugin, how) => frame!.ended(plugin, how) },
  });
  frame = new PluginConnectors({
    kinds: () => host.connectorKinds(), bindings, writes, gate, files: () => files, incarnation, webOrigin: () => ORIGIN,
    mark: (plugin, slot, value) => host.markFor(plugin, slot, value), unmark: (plugin, slot) => host.releaseFor(plugin, slot), trouble: (plugin, reason) => host.troubleFor(plugin, reason),
    redact: (text) => host.redactMarked(text), log: (line) => lines.push(line), ...(options.deadlines ? { deadlines: options.deadlines } : {}), ...(options.now ? { now: options.now } : {}),
  });
  /** A route of the frame's answered as the admin's server answers it: a refusal in Household's words is a 400. */
  const route = async (request: Request): Promise<Response> => {
    try { return (await frame!.routes(request))!; } catch (error) {
      if (error instanceof HouseholdError) return Response.json({ error: error.message }, { status: 400 });
      throw error;
    }
  };
  host.discover();
  await host.prepare(undefined);
  host.parsed();
  await host.activateAll();
  frame.setHouses(houses);
  const stop = async () => { frame!.stop(); writes.stop(); await host.stopAll(); approvals.stop(); store.close(); blobs.close(); };

  const kind = (): PluginConnectorKind => host.connectorKinds().find((each) => each.kind === "slack")!;
  const connector = () => frame!.list().find((each) => each.provider === "slack")!;
  /** A user token connected (the form flow), as the admin's dialog does: its flow as it ended (a refused one failed, with why). */
  const submit = (token = "xoxp-private-token", writePolicy: ConnectorWritePolicy = "disabled", house = "home", pets: string[] = ["alice"], reconnects?: string): Promise<Partial<FlowView> & { status: FlowView["status"] }> =>
    frame!.begin("slack", house, { flow: "form", fields: { token }, pets, writePolicy, ...(reconnects ? { reconnects } : {}) }, SESSION, ORIGIN).then((begun) => begun.view, (error: unknown) => {
      if (error instanceof HouseholdError) return { status: "failed" as const, error: error.message };
      throw error;
    });
  /** A connection made with a user token, its bots `pets` with `writePolicy` (read only unless said), and its id. */
  const connect = async (writePolicy: ConnectorWritePolicy = "disabled", house = "home", pets: string[] = ["alice"], token = "xoxp-private-token") => {
    const view = await submit(token, writePolicy, house, pets);
    if (view.status !== "connected") throw new Error(`not connected: ${view.error}`);
    return view.connection!;
  };
  /** A sign-in begun (the paste flow, from the admin): its flow and the address Slack's page opens at. */
  const begin = async (house = "home", pets: string[] = ["alice"], writePolicy: ConnectorWritePolicy = "disabled", reconnects?: string, session = SESSION) => {
    const begun = await frame!.begin("slack", house, { flow: "paste", fields: {}, pets, writePolicy, ...(reconnects ? { reconnects } : {}) }, session, ORIGIN);
    return { id: begun.view.id, url: new URL(begun.view.url!) };
  };
  /** The address Slack's page ends on, as the owner copies it: the sign-in's redirect with its code and state. */
  const ended = (start: URL, code = "code") => `${SLACK_REDIRECT}?code=${code}&state=${start.searchParams.get("state")}`;
  /** The owner's paste of `url` for sign-in `id` (the admin's dialog's), answered as the frame's route answers it. */
  const paste = async (id: string, url: string, house = "home", session = SESSION) => {
    return route(new Request(`${ORIGIN}/api/houses/${house}/connectors/slack/flows/${id}/paste`, { method: "POST", headers: { cookie: `household_session_7777=${session}` }, body: JSON.stringify({ url }) }));
  };
  /** A sign-in through Household's Slack app to its end: the new connection's id. */
  const signIn = async (writePolicy: ConnectorWritePolicy = "disabled", house = "home", pets: string[] = ["alice"], reconnects?: string) => {
    const before = new Set(frame!.connectionsIn("slack", house).map((each) => each.id));
    const { id, url } = await begin(house, pets, writePolicy, reconnects);
    const answer = await paste(id, ended(url), house);
    if (answer.status !== 200) throw new Error(`the sign-in did not finish: ${answer.status} ${await answer.text()}`);
    const view = await answer.json() as FlowView;
    if (view.status !== "connected") throw new Error(`not connected: ${view.error}`);
    return frame!.connectionsIn("slack", house).find((each) => !before.has(each.id))?.id ?? view.connection!;
  };
  /** The owner's choice of a connection's bots and access (the generic access route's). */
  const share = (id: string, pets: string[], writePolicy?: ConnectorWritePolicy, house = "home") => connector().access!(house, id, pets, writePolicy);
  /** A bot's request through a connection (its tool's `request`). */
  const request = (caller: PetIdentity, id: string, operation: string, params: unknown = {}, signal?: AbortSignal, clientRequestId?: string) =>
    frame!.request("slack", caller, id, operation, params, signal, clientRequestId) as Promise<{ trust: string; data: Record<string, unknown> }>;
  /** A bot's tool call as it is made (name without its prefix), its answer parsed. */
  const tool = async (caller: PetIdentity, name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const found = frame!.tools("slack").find((each) => each.name === `household_connectors_slack_${name}`)!;
    return JSON.parse(await found.call(caller, args, signal)) as unknown;
  };
  /** The workspaces placed again (a reload): a removed workspace's bindings dropped and its accounts forgotten, as the daemon's reload does. */
  const place = (next: House[]) => { houses = next; bindings.follow(next, () => false); frame!.setHouses(next); };
  /** Slack's list as stored. */
  const stored = () => JSON.parse(store.get("house.connectors.slack.v1") ?? "[]") as Record<string, unknown>[];
  /** Every stored connection made one whose token rotates, about to expire: the next call refreshes it. */
  const expire = (refreshToken = "xoxe-old-refresh") => store.set("house.connectors.slack.v1", JSON.stringify(stored().map((c) => ({ ...c, expiresAt: 1, refreshToken, clientId: "123.456" }))));
  const disconnect = (id: string, house = "home") => route(new Request(`${ORIGIN}/api/houses/${house}/connectors/slack/${id}`, { method: "DELETE" }));
  return { slack, contexts, route, store, host, frame, writes, approvals, bindings, lives, outbox, inbox, reads, hooks, lines, database, blobsFile, kind, connector, submit, connect, begin, ended, paste, signIn, share, request, tool, place, stored, expire, disconnect, stop };
}
export type SlackKit = Awaited<ReturnType<typeof slackKit>>;
