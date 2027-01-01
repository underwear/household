import type { ChannelKindSpec, FieldCheck, PlatformSpec } from "../../src/core/channels";
import { describedKinds, type MessengerDescription } from "../../src/core/messenger";
import { pluginLib, PluginHost, PortBook } from "../../src/app/plugin-host";
import { ChannelRegistry, knownChannelKinds, knownPlatforms } from "../../src/app/kinds";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import { bundledPlugins, LEGACY_GRANTS } from "../../src/app/plugins";
import { VERSION } from "../../src/app/version";
import { parseOutboundOrigins } from "../../src/core/outbound";
import type { House } from "../../src/core/household";
import { SqliteStore } from "../../src/infra/sqlite-store";
import type { EventLog } from "../../src/infra/event-log";
import type { OutboundIO } from "../../src/app/plugin-net";
import { tempDir } from "../helpers";
import { describe } from "../../src/plugins/slack/daemon.ts";
import { slackAppTokenCheck, slackTokenCheck } from "../../src/plugins/slack/kind.ts";
import { slackSetup } from "../../src/plugins/slack/setup.ts";
import type { SlackBotOptions } from "../../src/plugins/slack/bot.ts";
import type { SlackRuntime, SlackState } from "../../src/plugins/slack/runtime.ts";
import type { SlackSocket, SlackTransport } from "../../src/plugins/slack/transport.ts";

/*
 * The Slack plugin for tests that need its kind or its classes without its host (a test may import a plugin directly):
 * what its `describe(lib)` gives, its kind and platform as the channel registry holds them, a runtime as its ctx gives
 * one (over Bun's own fetch and WebSocket, `bunTransport`, so a test reaches its fake Slack), and the plugin on in a host
 * of its own, its hosts sent to a fake Slack by Household's outbound overrides. Nothing here reaches the real Slack.
 */

/** What the plugin describes, with Household's own `lib`. */
export const slackDescribed = describe(pluginLib());
const messenger = slackDescribed.messenger!;
/** Its messenger's description, as the channel registry takes it. */
export const slackDescription: MessengerDescription = { platforms: messenger.platforms, kinds: messenger.kinds.map((kind) => ({ spec: kind.spec, schema: kind.schema as MessengerDescription["kinds"][number]["schema"], checks: kind.checks ?? {} })) };
/** Its kind with its schema (as the registry holds it), and its platform. */
export const slackPrivate: ChannelKindSpec = describedKinds(slackDescription)[0]!;
export const slack: PlatformSpec = messenger.platforms[0]!;
/** Core's kinds and platforms with the plugin's (as a running Household has them while it is on), for Chat's trust and audiences. */
export function slackRegistry(): ChannelRegistry {
  const registry = new ChannelRegistry();
  registry.attach({ described: () => [slackDescription], messengers: () => new Map() });
  return registry;
}
/** Its checks as it describes them (their shapes), by kind then field. */
export const slackChecks = (): Map<string, Map<string, FieldCheck>> => new Map(slackDescription.kinds.map((kind) => [kind.spec.kind, new Map(Object.entries(kind.checks))]));

const TIMEOUT_MS = 30_000;
const BODY_BYTES = 16 * 1024 * 1024;
const MESSAGE_BYTES = 4 * 1024 * 1024;
/** Statuses whose response carries no body. */
const NO_BODY = new Set([101, 204, 205, 304]);

/** `response` with its body read through a count: past `maxBytes`, the read fails (as `ctx.net`'s `maxBytes`). */
function capped(response: Response, maxBytes: number): Response {
  if (!response.body || NO_BODY.has(response.status)) return response;
  let read = 0;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      read += chunk.byteLength;
      if (read > maxBytes) controller.error(new Error(`Slack's answer is larger than ${maxBytes} bytes`));
      else controller.enqueue(chunk);
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * The client's transport over Bun's own `fetch` and `WebSocket`, unpinned and bounded as `ctx.net` bounds it (no
 * redirect followed, the exchange timed, the body and messages capped): for tests against a local fake Slack. The
 * plugin itself runs only on `ctx.net` (`netTransport`).
 */
export function bunTransport(): SlackTransport {
  return {
    async fetch(url, init = {}) {
      const timeout = AbortSignal.timeout(init.timeoutMs ?? TIMEOUT_MS);
      const response = await fetch(url, {
        method: init.method ?? "GET", headers: init.headers, body: init.body, redirect: "manual",
        signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      });
      return capped(response, init.maxBytes ?? BODY_BYTES);
    },
    socket(url, options = {}) {
      const ws = new WebSocket(url, options.protocols ?? []);
      ws.binaryType = "arraybuffer";
      const maxMessageBytes = options.maxMessageBytes ?? MESSAGE_BYTES;
      // Bun's WebSocket offers ping frames, their events and `terminate`; the DOM's type does not name them.
      const bun = ws as unknown as { ping(data: string): void; terminate(): void };
      return new Promise<SlackSocket>((resolve, reject) => {
        const timer = setTimeout(() => fail(), options.timeoutMs ?? TIMEOUT_MS);
        function settle() { clearTimeout(timer); ws.onopen = null; ws.onerror = null; ws.onclose = null; }
        // The URL carries Socket Mode's ticket: never in the error.
        function fail() { settle(); try { bun.terminate(); } catch { /* not open */ } reject(new Error("Slack's socket did not open")); }
        ws.onerror = fail;
        ws.onclose = fail;
        ws.onopen = () => {
          settle();
          resolve({
            get protocol() { return ws.protocol; },
            send: data => ws.send(data),
            close: (code, reason) => ws.close(code, reason),
            onMessage: listener => {
              ws.onmessage = (event: MessageEvent) => {
                const data = typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer);
                const size = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
                if (size > maxMessageBytes) { ws.close(1009, "message too big"); return; }
                listener(data);
              };
            },
            onClose: listener => { ws.onclose = (event: CloseEvent) => listener(event.code, event.reason); },
            ping: data => bun.ping(data),
            onPing: listener => ws.addEventListener("ping", () => listener()),
            onPong: listener => ws.addEventListener("pong", () => listener()),
            terminate: () => bun.terminate(),
          });
        };
      });
    },
  };
}

/** A Map as the plugin's records (`ctx.kv`, Household's key-value records `slack.*`). */
export const memoryState = (state = new Map<string, string>()): SlackState & { map: Map<string, string> } => ({ map: state, get: (key) => state.get(key), set: (key, value) => void state.set(key, value) });

/**
 * A runtime as the plugin's ctx gives one: Slack over `transport` (Bun's own, `bunTransport`, unless given), waits and
 * timers on the process's, a log, records in `state`, and marks told to `mark`.
 */
export function testRuntime(options: { state?: SlackState; log?: SlackRuntime["log"]; transport?: SlackTransport; mark?: SlackRuntime["mark"] } = {}): SlackRuntime {
  return {
    lib: pluginLib(),
    transport: options.transport ?? bunTransport(),
    pause: (ms, signal) => new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      const timer = setTimeout(resolve, Math.min(ms, 2 ** 31 - 1));
      signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    }),
    timeout: (fn, ms) => { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); },
    interval: (fn, ms) => { const timer = setInterval(fn, ms); return () => clearInterval(timer); },
    log: options.log ?? { info() {}, error() {} },
    state: options.state ?? memoryState(),
    mark: options.mark ?? (() => {}),
  };
}

/**
 * The hosts the plugin declares, each sent to a fake Slack (`HOUSEHOLD_OUTBOUND_ORIGINS`'s form): the Web API's and the
 * files' to the one on `port`, the Socket Mode hosts to the one on `socketPort` (the same unless given).
 */
export const slackOrigins = (port: number, socketPort = port) => parseOutboundOrigins([
  `slack.com=http://127.0.0.1:${port}`, `files.slack.com=http://127.0.0.1:${port}`,
  `wss-primary.slack.com=http://127.0.0.1:${socketPort}`, `wss-backup.slack.com=http://127.0.0.1:${socketPort}`,
].join(",")).origins;

/**
 * The Slack plugin on in a host of its own, as a daemon has it by default: its messenger opening channels over the fake
 * Slack on `port` (through `ctx.net` and the outbound overrides, every host it declares sent there; its Socket Mode
 * hosts to `socketPort` when given), its records in
 * `kv` (Household's key-value records); and a channel registry with it attached (core's kinds and its own). `log`: the
 * host's lines.
 */
export async function slackHost(port: number, options: { socketPort?: number; kv?: SqliteStore; houses?: () => readonly House[]; log?: string[]; events?: EventLog; timeouts?: ConstructorParameters<typeof PluginHost>[0]["timeouts"]; redact?: (text: string) => string; outbound?: Partial<OutboundIO> } = {}) {
  const stateDir = tempDir();
  const lines = options.log ?? [];
  const events = options.events;
  const host = new PluginHost({
    stateDir, version: VERSION, bundled: bundledPlugins().filter((each) => (each.manifest as { household: { id: string } }).household.id === "slack"), legacy: LEGACY_GRANTS,
    records: { list: () => [], get: () => undefined, put: () => {}, markRemoved: () => {} },
    log: { info: (line) => { lines.push(line); events?.info(line); }, warn: (line) => { lines.push(`WARN ${line}`); events?.warn(line); }, error: (line) => { lines.push(`ERROR ${line}`); events?.error(line); } }, redact: options.redact ?? ((text) => text), reservedIds: () => [],
    coreNames: () => ({ kinds: knownChannelKinds().keys(), platforms: knownPlatforms().keys() }), houses: options.houses ?? (() => []), ports: new PortBook(new Set()),
    marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    kv: options.kv ?? new SqliteStore(":memory:"),
    outbound: { origins: slackOrigins(port, options.socketPort), ...options.outbound },
    ...(options.timeouts ? { timeouts: options.timeouts } : {}),
  });
  host.discover();
  await host.prepare({});
  host.parsed();
  await host.activateAll();
  const registry = new ChannelRegistry();
  registry.attach({ described: () => host.messengerDescriptions(), messengers: () => host.messengerMap(), refusal: (kind) => host.kindRefusal(kind), needs: (kind) => host.offOwner("kind", kind), checks: () => host.activeChecks() });
  return { host, registry, lines, stop: () => host.stopAll() };
}

/**
 * A bot's options in the shape its tests give them (its records, log and transport beside its tokens), as the plugin's
 * bot takes them: those three in its runtime (`testRuntime`).
 */
export function botOptions(options: Omit<SlackBotOptions, "runtime"> & { state?: SlackState | Map<string, string>; log?: SlackRuntime["log"]; transport?: SlackTransport; mark?: SlackRuntime["mark"] }): SlackBotOptions {
  const { state, log, transport, mark, ...rest } = options;
  const records = state instanceof Map ? memoryState(state) : state;
  return { ...rest, runtime: testRuntime({ ...(records ? { state: records } : {}), ...(log ? { log } : {}), ...(transport ? { transport } : {}), ...(mark ? { mark } : {}) }) };
}

/**
 * Slack's own hosts sent to a fake Slack whose Web API is at `apiBase` (its files at the same origin), over `inner`
 * (Bun's own unless given): as Household's outbound overrides send them, for tests without a host.
 */
export function towardFake(apiBase: string, inner: SlackTransport = bunTransport()): SlackTransport {
  const base = apiBase.endsWith("/") ? apiBase : `${apiBase}/`;
  const origin = new URL(base).origin;
  const mapped = (url: string | URL) => String(url).replace("https://slack.com/api/", base).replace("https://files.slack.com", origin);
  return { fetch: (url, init) => inner.fetch(mapped(url), init), socket: (url, options) => inner.socket(url, options) };
}

/**
 * What the plugin's activation gives core, over a fake Slack at `apiBase` (as its ctx.net would reach it): its kind's
 * checks (the bot token asked of Slack, the app token's shape), and a member's DM found by its setup, as the daemon's
 * `resolveChat` asks it.
 */
export function slackActive(apiBase: string) {
  const runtime = testRuntime({ transport: towardFake(apiBase) });
  const setup = slackSetup(runtime);
  return {
    checks: new Map([[slackPrivate.kind, new Map<string, FieldCheck>([["token", slackTokenCheck(runtime)], ["appToken", slackAppTokenCheck(runtime.lib)]])]]),
    resolveChat: (kind: string, fields: Record<string, string>, member: string) => setup.resolveChat!(fields, member.trim(), kind),
  };
}
