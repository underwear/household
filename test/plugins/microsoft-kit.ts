import { join } from "node:path";
import { ApprovalService } from "../../src/app/approvals";
import { ConnectorWrites, type ConnectorWriteApproval } from "../../src/app/connector-writes";
import { LEGACY_CONNECTOR_LISTS } from "../../src/app/connectors";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginConnectors, type PluginConnectorsDeps } from "../../src/app/plugin-connectors";
import type { Contributions, PluginContext } from "../../src/core/plugin";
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
import manifest from "../../src/plugins/microsoft/package.json" with { type: "json" };
import { microsoftOperations } from "../../src/plugins/microsoft/operations.ts";
import { tempDir } from "../helpers";
import { recordedBindings } from "../app/connector-list-fixtures";

/*
 * The Microsoft To Do plugin under test: its real code (src/plugins/microsoft), bundled, in a real plugin host and core's
 * connector frame, with Microsoft itself a fake (`MicrosoftFake`) under `ctx.net`'s rules: every request the plugin makes
 * goes through the host's checks (declared hosts, screened addresses) to the fake's dialer, never to Microsoft. What the
 * fake received is what went on the wire.
 */

/** Microsoft To Do's operations as the plugin makes them (Household's zod and errors). */
export const MICROSOFT = microsoftOperations(pluginLib());
/** Where Microsoft's hosts resolve under test: a public address, never dialed (the fake answers in memory). */
export const MICROSOFT_ADDRESS = "93.184.215.15";
/** The hosts the plugin declares (its manifest's `household.outbound.hosts`). */
export const MICROSOFT_HOSTS: readonly string[] = manifest.household.outbound.hosts;
/** The OAuth client the tests' Household names (through `ctx.hostEnv`). */
export const CLIENT_ENV = { HOUSEHOLD_MICROSOFT_CLIENT_ID: "client-id" };
export const TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
export const DEVICE_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/devicecode";

/** One request as it reached the fake: on the wire, after the host's rules (its URL is the host's, its body its bytes). */
export interface Received { url: string; method: string; headers: Record<string, string>; body: Uint8Array; text: string }
export type MicrosoftHandler = (request: Received) => Response | Promise<Response>;
const grant = (request: Received) => new URLSearchParams(request.text).get("grant_type");

/** Microsoft, faked: its device codes, its token endpoint, who signs in, and Graph, each replaceable; everything it receives, in order. */
export class MicrosoftFake {
  readonly calls: Received[] = [];
  readonly signals: AbortSignal[] = [];
  identity = "account-1";
  refreshes = 0;
  device: MicrosoftHandler = () => Response.json({ device_code: "private-device", user_code: "ABCD-EFGH", verification_uri: "https://login.microsoft.com/device", expires_in: 900, interval: 5 });
  /** The device code's answer once entered (by default at once): tokens, or `authorization_pending` and the like. */
  entered: MicrosoftHandler = () => Response.json({ access_token: "private-access", refresh_token: "private-refresh", expires_in: 3600, scope: "User.Read Tasks.ReadWrite" });
  refresh: MicrosoftHandler = () => Response.json({ access_token: "private-access", refresh_token: "private-refresh", expires_in: 3600, scope: "User.Read Tasks.ReadWrite" });
  api: MicrosoftHandler = () => Response.json({ value: [] });

  async handle(request: Received): Promise<Response> {
    this.calls.push(request);
    if (request.url === DEVICE_URL) return this.device(request);
    if (request.url === TOKEN_URL) {
      if (grant(request) === "refresh_token") { this.refreshes++; return this.refresh(request); }
      return this.entered(request);
    }
    if (request.url.startsWith("https://graph.microsoft.com/v1.0/me?$select=")) return Response.json({ id: this.identity, mail: `${this.identity}@example.com`, displayName: "Owner" });
    return this.api(request);
  }

  /** The token requests it had, by grant type. */
  tokens(type: "refresh_token" | "urn:ietf:params:oauth:grant-type:device_code") { return this.calls.filter((call) => call.url === TOKEN_URL && grant(call) === type); }

  /** What the host dials for `ctx.net`: Microsoft's hosts only, answered by this fake in memory. */
  dialer(): OutboundDialer {
    return {
      fetch: async (target, request) => {
        if (!MICROSOFT_HOSTS.includes(target.serverName)) throw new Error(`connection refused (${target.serverName})`);
        const body = request.body === null ? new Uint8Array() : request.body instanceof ReadableStream ? new Uint8Array(await new Response(request.body).arrayBuffer()) : request.body;
        const headers = Object.fromEntries([...request.headers].map(([name, value]) => [name.toLowerCase(), value]));
        request.signal.throwIfAborted();
        this.signals.push(request.signal);
        return this.handle({ url: `https://${target.authority}${request.path}`, method: request.method, headers, body, text: new TextDecoder().decode(body) });
      },
      socket: () => { throw new Error("Microsoft's fake opens no socket"); },
    };
  }

  /** The outbound seam of a plugin host or a daemon: Microsoft's hosts resolve to a public address, dialed into this fake. */
  outbound() {
    return { resolve: async () => [MICROSOFT_ADDRESS], ownAddresses: () => [], dialer: this.dialer() };
  }
}

/** The plugin as Household bundles it: its manifest, its daemon entry, its files' digest (`files`, else its folder's). */
export function microsoftBundled(files?: string, capture?: (ctx: PluginContext) => PluginContext | void): BundledPlugin {
  return {
    manifest, files: () => files ?? bundledFiles("microsoft"),
    load: async () => {
      const plugin = await import("../../src/plugins/microsoft/daemon.ts");
      return capture ? { ...plugin, activate: (ctx: PluginContext) => plugin.activate(capture(ctx) ?? ctx) } : plugin;
    },
  };
}

/**
 * What the plugin did that only it sees, recorded by the kit around its real code: each handle its device flow's `start`
 * gave Household, and each redaction slot it let go (`ctx.secrets.release`).
 */
export interface Recorded { handles: string[]; released: string[] }
const recording = (ctx: PluginContext, recorded: Recorded): PluginContext => ({
  ...ctx,
  secrets: Object.freeze({ mark: ctx.secrets.mark, release: (slot: string) => { recorded.released.push(slot); ctx.secrets.release(slot); } }),
});
/** A contribution whose device flow's `start` records the handle it gives back (nothing else changed). */
const recordingStarts = (contributions: Contributions, recorded: Recorded): Contributions => ({
  ...contributions,
  connectors: contributions.connectors?.map((each) => {
    const device = each.flows.device;
    if (!device?.start) return each;
    const start = device.start;
    return { ...each, flows: { ...each.flows, device: { ...device, start: async (a: Parameters<typeof start>[0]) => { const begun = await start(a); recorded.handles.push(begun.handle); return begun; } } } };
  }),
});

/** A workspace with two bots, a sideworker of the first, and a scout: the old suite's. */
export const HOME: House = { name: "home", pets: [{ name: "alice" }, { name: "bob" }, { name: "worker", sideworker: { parent: "alice", cwd: "/" } }, { name: "scout", scout: {} as never }], network: { kind: "allowlist", allow: [] }, people: { owners: [] }, channels: [] };
export const ORIGIN = "http://127.0.0.1:7777";
/** The session the kit begins sign-ins in: the CLI's (`control-socket`), which reads them back through the routes. */
const SESSION = "control-socket";

const gateOpen: CallerGate = { revoked: () => false, admit: () => ({}) as never, admitted: () => true, fence: (_c, signal) => ({ signal: signal ?? new AbortController().signal, release: () => {} }), fenced: (_a, signal) => ({ signal: signal ?? new AbortController().signal, release: () => {} }) };

export interface MicrosoftKitOptions {
  approval?: ConnectorWriteApproval;
  gate?: CallerGate;
  /** The daemon's environment the plugin may read (its OAuth client): `CLIENT_ENV` unless given. */
  hostEnv?: Record<string, string>;
  files?: string;
  onDisk?: boolean;
  deadlines?: PluginConnectorsDeps["deadlines"];
}

/**
 * The plugin in a plugin host and core's connector frame over one database, Microsoft faked; workspaces `home` and
 * `other` placed; core polls a device code every few milliseconds (the plugin keeps Microsoft's pace). Stopped by the
 * returned `stop` (each test's `afterEach`).
 */
export async function microsoftKit(options: MicrosoftKitOptions = {}) {
  const microsoft = new MicrosoftFake();
  const dir = tempDir();
  const database = options.onDisk ? join(dir, "household.db") : ":memory:";
  const blobsFile = options.onDisk ? join(dir, "approval-blobs.db") : ":memory:";
  const store = new SqliteStore(database);
  const blobs = new ApprovalBlobStore(blobsFile);
  const approvals = new ApprovalService({ store: store.approvals, blobs: () => blobs });
  const lives = new Map<string, string>();
  const incarnation = (caller: { house: string; pet: string }) => lives.get(caller.pet) ?? `${caller.house}/${caller.pet}`;
  const gate = options.gate ?? gateOpen;
  const writes = new ConnectorWrites(store, options.approval, Date.now, undefined, incarnation, options.gate, approvals);
  const bindings = recordedBindings(store, (house, pet) => lives.get(pet) ?? `${house}/${pet}`);
  const files = { read: async () => { throw new Error("no files"); }, save: async () => { throw new Error("no files"); } };
  const lines: string[] = [];
  let houses: House[] = [HOME, { ...HOME, name: "other" }];
  let frame: PluginConnectors | undefined;
  const contexts: PluginContext[] = [];
  const recorded: Recorded = { handles: [], released: [] };
  // The real plugin, its context's redaction recorded, and the handles its device flow gives Household.
  const bundle = microsoftBundled(options.files, (ctx) => { const seen = recording(ctx, recorded); contexts.push(seen); return seen; });
  const recordedBundle: BundledPlugin = { ...bundle, load: async () => {
    const plugin = await bundle.load() as { activate: (ctx: PluginContext) => Contributions };
    return { ...plugin, activate: (ctx: PluginContext) => recordingStarts(plugin.activate(ctx), recorded) };
  } };
  const stateDir = tempDir();
  const host = new PluginHost({
    stateDir, version: "0.23.0", bundled: [recordedBundle], records: store.plugins, legacy: LEGACY_GRANTS,
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) }, redact: (text) => text,
    reservedIds: () => [], houses: () => houses, ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    coreNames: () => ({ kinds: [], platforms: [], connectors: ["mail", "whatsapp"], credentialSources: [] }),
    kv: store, connectorLists: new Map([...LEGACY_CONNECTOR_LISTS].map(([kind, shape]) => [legacyConnectorKey(kind), shape])),
    hostEnv: options.hostEnv ?? CLIENT_ENV, outbound: microsoft.outbound(), timeouts: { refreshWindow: 0 },
    connectors: { register: (plugin) => frame!.register(plugin, () => []), removed: (...args) => frame!.removed(...args), relabel: (...args) => frame!.relabel(...args), active: (plugin) => frame!.activated(plugin), ended: (plugin, how) => frame!.ended(plugin, how) },
  });
  frame = new PluginConnectors({
    kinds: () => host.connectorKinds(), bindings, writes, gate, files: () => files, incarnation, webOrigin: () => ORIGIN,
    mark: (plugin, slot, value) => host.markFor(plugin, slot, value), unmark: (plugin, slot) => host.releaseFor(plugin, slot), trouble: (plugin, reason) => host.troubleFor(plugin, reason),
    redact: (text) => host.redactMarked(text), log: (line) => lines.push(line), devicePollMs: 5, ...(options.deadlines ? { deadlines: options.deadlines } : {}),
  });
  host.discover();
  await host.prepare(undefined);
  host.parsed();
  await host.activateAll();
  frame.setHouses(houses);
  const stop = async () => { frame!.stop(); writes.stop(); await host.stopAll(); approvals.stop(); store.close(); blobs.close(); };

  const kind = (): PluginConnectorKind => host.connectorKinds().find((each) => each.kind === "microsoft")!;
  const connector = () => frame!.list().find((each) => each.provider === "microsoft")!;
  /** A device sign-in begun as the admin and the CLI begin it: the code and the page the owner is shown. */
  const begin = async (house = "home", pets: string[] = ["alice"], writePolicy: ConnectorWritePolicy = "disabled", reconnects?: string, session = SESSION) =>
    (await frame!.begin("microsoft", house, { flow: "device", fields: {}, pets, writePolicy, ...(reconnects ? { reconnects } : {}) }, session, ORIGIN)).view;
  /** A sign-in as its creator reads it (`GET …/flows/<id>`), through the routes. */
  const flow = async (id: string, house = "home") => {
    const answer = await frame!.routes(new Request(`${ORIGIN}/api/houses/${house}/connectors/microsoft/flows/${id}`));
    return (await answer!.json()) as FlowView & { error?: string };
  };
  /** A sign-in waited for until it is no longer pending (core polls it). */
  const settled = async (id: string, house = "home") => {
    const deadline = Date.now() + 5000;
    for (let now = await flow(id, house); ; now = await flow(id, house)) {
      if (now.status !== "pending") return now;
      if (Date.now() > deadline) throw new Error("the sign-in is still pending");
      await Bun.sleep(5);
    }
  };
  /** A connection made in `house`, its bots `pets` with `writePolicy` (read only unless said), and its id. */
  const connect = async (writePolicy: ConnectorWritePolicy | boolean = "disabled", house = "home", pets: string[] = ["alice"], reconnects?: string) => {
    const policy = writePolicy === true ? "auto" : writePolicy === false ? "disabled" : writePolicy;
    const done = await settled((await begin(house, pets, policy, reconnects)).id, house);
    if (done.status !== "connected") throw new Error(`the sign-in did not finish: ${done.error}`);
    return done.connection!;
  };
  const share = (id: string, pets: string[], writePolicy?: ConnectorWritePolicy, house = "home") => connector().access!(house, id, pets, writePolicy);
  const request = (caller: PetIdentity, id: string, operation: string, params: unknown = {}, signal?: AbortSignal, clientRequestId?: string) =>
    frame!.request("microsoft", caller, id, operation, params, signal, clientRequestId) as Promise<{ trust: string; data: Record<string, unknown> }>;
  const tool = async (caller: PetIdentity, name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const found = frame!.tools("microsoft").find((each) => each.name === `household_connectors_microsoft_${name}`)!;
    return JSON.parse(await found.call(caller, args, signal)) as unknown;
  };
  const place = (next: House[]) => { houses = next; bindings.follow(next, () => false); frame!.setHouses(next); };
  const stored = () => JSON.parse(store.get("house.connectors.microsoft.v1") ?? "[]") as Record<string, unknown>[];
  /** Every stored access token made expired: the next call refreshes it. */
  const expire = () => store.set("house.connectors.microsoft.v1", JSON.stringify(stored().map((c) => ({ ...c, expiresAt: 0 }))));
  const disconnect = (id: string, house = "home") => frame!.routes(new Request(`${ORIGIN}/api/houses/${house}/connectors/microsoft/${id}`, { method: "DELETE" }));
  const cancel = (id: string, house = "home") => frame!.routes(new Request(`${ORIGIN}/api/houses/${house}/connectors/microsoft/flows/${id}`, { method: "DELETE" }));
  return { microsoft, contexts, recorded, store, host, frame, writes, approvals, bindings, lives, lines, database, blobsFile, kind, connector, begin, flow, settled, connect, share, request, tool, place, stored, expire, disconnect, cancel, stop };
}
export type MicrosoftKit = Awaited<ReturnType<typeof microsoftKit>>;
