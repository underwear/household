import { QUEUED_UNAVAILABLE } from "../../src/core/channel";
import type { ChannelKinds, ChannelKindSpec, FieldCheck, PlatformSpec } from "../../src/core/channels";
import { HouseholdError } from "../../src/core/errors";
import { describedKinds, type MessengerDescription } from "../../src/core/messenger";
import { FeatureRegistry } from "../../src/core/house-features";
import { ChannelRegistry, knownChannelKinds, knownPlatforms, messengerBots } from "../../src/app/kinds";
import type { MessengerBots } from "../../src/core/workspace-problems";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { pluginLib, PluginHost, PortBook } from "../../src/app/plugin-host";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import { bundledPlugins, LEGACY_GRANTS } from "../../src/app/plugins";
import { VERSION } from "../../src/app/version";
import type { House } from "../../src/core/household";
import { tempDir } from "../helpers";
import type { HttpLog, HttpRuntime } from "../../src/plugins/http-channel/channel.ts";
import { describe } from "../../src/plugins/http-channel/daemon.ts";
import { telegramChecks, telegramDescription } from "./telegram-kit";
import { slackChecks, slackDescription } from "./slack-kit";

/*
 * The HTTP channel plugin for tests that need its kind without its host (a test may import a plugin directly): what its
 * `describe(lib)` gives, a channel registry with it on (core's kinds and its own, as a daemon with it on has them), and a
 * runtime as its ctx gives one, for its endpoints on their own.
 */

/** What the plugin describes, with Household's own `lib`. */
export const httpDescribed = describe(pluginLib());
const messenger = httpDescribed.messenger!;
/** Its messenger's description, as the channel registry takes it. */
export const httpDescription: MessengerDescription = { platforms: messenger.platforms, kinds: messenger.kinds.map((kind) => ({ spec: kind.spec, schema: kind.schema as MessengerDescription["kinds"][number]["schema"], checks: kind.checks ?? {} })) };
/** Its kind, with its schema (as the registry holds it), and its platform. */
export const httpEndpoint: ChannelKindSpec = describedKinds(httpDescription)[0]!;
export const http: PlatformSpec = messenger.platforms[0]!;

/** A channel registry with the HTTP channel on: core's kinds and platforms, and its own. */
export function httpRegistry(): ChannelRegistry {
  const registry = new ChannelRegistry();
  registry.attach({ described: () => [httpDescription], messengers: () => new Map() });
  return registry;
}
/** A channel registry with the bundled messengers on, as a daemon has them by default: core's, Telegram's, the HTTP channel's and Slack's. */
export function bundledRegistry(): ChannelRegistry {
  const registry = new ChannelRegistry();
  registry.attach({ described: () => [telegramDescription, httpDescription, slackDescription], messengers: () => new Map() }); // the bundled registry's order
  return registry;
}
const REGISTRY = bundledRegistry();
/**
 * Core's kinds and the bundled messengers' (Telegram's, Slack's, the HTTP endpoint's: as `knownChannelKinds` had them
 * before they were plugins): a getter, as a ConfigStore takes.
 */
export const withHttpKinds = (): ChannelKinds => REGISTRY.kinds();
/** Core's platforms, `telegram` and `http`. */
export const withHttpPlatforms = () => REGISTRY.platforms();
/** How those bundled messengers tell bots apart (an inbox's on Telegram's too), as the config check weighs them. */
export const withBundledBots = (): MessengerBots => messengerBots(REGISTRY);
/** The same, named for what they hold. */
export const withBundledKinds = withHttpKinds;
export const withBundledPlatforms = withHttpPlatforms;
/** The HTTP endpoint's token check, as the plugin describes it. */
export const httpChecks = new Map([[httpEndpoint.kind, new Map(Object.entries(messenger.kinds[0]!.checks ?? {}))]]);

/**
 * Core's checks (`channelChecks`) with the HTTP endpoint's token check, Slack's tokens' checks as it describes them
 * (their shapes), and Telegram's token checks: as its activation gives them (asking the Bot API at `telegramApi`, a
 * fake's), else as it describes them (a token's shape).
 */
export const withHttpChecks = (core: ReadonlyMap<string, ReadonlyMap<string, FieldCheck>>, telegramApi?: string) => new Map([...core, ...httpChecks, ...slackChecks(), ...telegramChecks(telegramApi)]);
/** The features registry with the HTTP channel on: Household's own switches, and `httpChannels` it keeps (bots only). */
export const httpFeatures = () => new FeatureRegistry(() => (httpDescribed.features ?? []).map((feature) => ({ ...feature, plugin: "http-channel", botsOnly: true as const })));

/** A runtime as the plugin's ctx gives one: a server on Bun (each request told its address), timers, `log`. */
export function testRuntime(log: HttpLog): HttpRuntime {
  return {
    listen: (bind, port, fetch, options) => {
      const server = Bun.serve({
        hostname: bind, port, maxRequestBodySize: options.maxBodyBytes, idleTimeout: options.idleSeconds,
        fetch: (request, bun) => fetch(request, { address: bun.requestIP(request)?.address ?? "unknown", keepOpen: (seconds) => bun.timeout(request, seconds) }),
      });
      return { port: server.port!, stop: () => server.stop() };
    },
    timers: {
      timeout: (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return () => clearTimeout(timer); },
      interval: (fn, ms) => { const timer = setInterval(fn, ms); timer.unref?.(); return () => clearInterval(timer); },
    },
    log,
    userError: (message) => new HouseholdError(message),
    queuedUnavailable: QUEUED_UNAVAILABLE,
  };
}

/**
 * The HTTP channel plugin on in a host of its own, as a daemon has it: its messenger opening endpoints through
 * `ctx.net.listen` (the core bound, `reserved` its ports), and a channel registry with it attached, for core's
 * `openChannels` and Chat (`known`). `houses`: the workspaces as the host is told them.
 */
export async function httpChannelHost(houses: () => readonly House[] = () => [], reserved: Set<number> = new Set()) {
  const stateDir = tempDir();
  const ports = new PortBook(reserved);
  const host = new PluginHost({
    stateDir, version: VERSION, bundled: bundledPlugins().filter((each) => (each.manifest as { household: { id: string } }).household.id === "http-channel"), legacy: LEGACY_GRANTS,
    records: { list: () => [], get: () => undefined, put: () => {}, markRemoved: () => {} },
    log: { info() {}, warn() {}, error() {} }, redact: (text) => text, reservedIds: () => [],
    coreNames: () => ({ kinds: knownChannelKinds().keys(), platforms: knownPlatforms().keys() }), houses, ports,
    marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
  });
  host.discover();
  await host.prepare({});
  host.parsed();
  await host.activateAll();
  ports.coreBound();
  const registry = new ChannelRegistry();
  registry.attach({ described: () => host.messengerDescriptions(), messengers: () => host.messengerMap(), refusal: (kind) => host.kindRefusal(kind), needs: (kind) => host.offOwner("kind", kind) });
  return { host, registry, ports, stop: () => host.stopAll() };
}
