import type { ChannelKinds, ChannelKindSpec, FieldCheck, PlatformSpec, WatchChats } from "../../src/core/channels";
import type { Platforms } from "../../src/app/kinds";
import type { ConfigStore } from "../../src/infra/config-store";
import type { Onboarding } from "../../src/app/onboarding";
import type { WrappedSetup } from "../../src/app/plugin-host";
import type { OutboundIO } from "../../src/app/plugin-net";
import { messengerSetupRoutes, onboardingSetups } from "../../src/app/messenger-setup-routes";
import { telegramSetup } from "../../src/plugins/telegram/setup.ts";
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
import { openChannels } from "../../src/app/channels";
import { tempDir } from "../helpers";
import type { BotReservations } from "../../src/app/bot-reservations";
import { describe } from "../../src/plugins/telegram/daemon.ts";
import { BOT_API, type TelegramRuntime, type TelegramState } from "../../src/plugins/telegram/runtime.ts";
import { TelegramBot, type TelegramBotOptions } from "../../src/plugins/telegram/bot.ts";
import { telegramBotToken } from "../../src/plugins/telegram/token.ts";

/*
 * The Telegram plugin for tests that need its kinds or its classes without its host (a test may import a plugin
 * directly): what its `describe(lib)` gives, its kinds and platform as the channel registry holds them, and a runtime as
 * its ctx gives one, the Bot API at a fake one's address (`fakeTelegram`).
 */

/** What the plugin describes, with Household's own `lib`. */
export const telegramDescribed = describe(pluginLib());
const messenger = telegramDescribed.messenger!;
/** Its messenger's description, as the channel registry takes it. */
export const telegramDescription: MessengerDescription = { platforms: messenger.platforms, kinds: messenger.kinds.map((kind) => ({ spec: kind.spec, schema: kind.schema as MessengerDescription["kinds"][number]["schema"], checks: kind.checks ?? {} })) };
const kinds = new Map(describedKinds(telegramDescription).map((kind) => [kind.kind, kind]));
/** Its kinds, each with its schema (as the registry holds them), and its platform. */
export const telegramPrivate: ChannelKindSpec = kinds.get("telegram-private")!;
export const telegramDm: ChannelKindSpec = kinds.get("telegram-dm")!;
export const telegramGroup: ChannelKindSpec = kinds.get("telegram-group")!;
export const telegramPlainGroup: ChannelKindSpec = kinds.get("telegram-plain-group")!;
export const telegram: PlatformSpec = messenger.platforms[0]!;

/** A Map as the plugin's records (`ctx.kv`, Household's key-value records `telegram.*`). */
export const memoryState = (state = new Map<string, string>()): TelegramState & { map: Map<string, string> } => ({ map: state, get: (key) => state.get(key), set: (key, value) => void state.set(key, value) });

/**
 * A runtime as the plugin's ctx gives one: the Bot API at `api` (a fake's url) in place of Telegram's own host (as
 * Household's outbound override sends it), waits on timers, a log, records in `state`, and the bot lock of `reservations`
 * (keyed `telegram:<bot>`, as core keys the plugin's) or granted at once.
 */
export function testRuntime(api: string, options: { state?: TelegramState; log?: TelegramRuntime["log"]; reservations?: Pick<BotReservations, "hold" | "take">; fetch?: TelegramRuntime["fetch"] } = {}): TelegramRuntime {
  const real: TelegramRuntime["fetch"] = (url, init) => {
    const { timeoutMs, maxBytes: _maxBytes, follow: _follow, credentialHeaders: _credentials, keepHeaders: _keep, signal, ...rest } = init ?? {};
    const timeout = AbortSignal.timeout(timeoutMs ?? 30_000);
    return fetch(String(url).replace(BOT_API, api), { ...rest, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  };
  const reservations = options.reservations;
  return {
    lib: pluginLib(),
    fetch: options.fetch ?? real,
    pause: (ms, signal) => new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      const timer = setTimeout(resolve, Math.min(ms, 2 ** 31 - 1));
      signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    }),
    log: options.log ?? { info() {}, error() {} },
    state: options.state ?? memoryState(),
    mark: () => {},
    holdBot: async (bot, reader, signal, waiting) => (reservations ? reservations.hold(`telegram:${String(bot)}`, { kind: "channel", words: () => reader.words() }, signal, waiting) : signal.aborted ? undefined : () => {}),
    takeBot: async (bot, reader, _signal) => (reservations ? reservations.take(`telegram:${String(bot)}`, reader) : () => {}),
  };
}

/** A bot over the fake Bot API at `api`, as the plugin makes one (its runtime `testRuntime`'s unless given). */
export function testBot(api: string, options: Omit<TelegramBotOptions, "runtime"> & { runtime?: TelegramRuntime; state?: TelegramState; log?: TelegramRuntime["log"] }): TelegramBot {
  const { runtime, state, log, ...rest } = options;
  return new TelegramBot({ ...rest, runtime: runtime ?? testRuntime(api, { ...(state ? { state } : {}), ...(log ? { log } : {}) }) });
}

/**
 * Telegram's token checks by kind: as its activation gives them, asking the Bot API at `api` (a fake's), or as it
 * describes them (a token's shape) when no `api` is given.
 */
export function telegramChecks(api?: string): Map<string, Map<string, FieldCheck>> {
  if (api === undefined) return new Map(telegramDescription.kinds.map((kind) => [kind.spec.kind, new Map(Object.entries(kind.checks))]));
  const runtime = testRuntime(api);
  return new Map(telegramDescription.kinds.map((kind) => [kind.spec.kind, new Map([["token", telegramBotToken(runtime, () => Date.now(), kind.spec.kind === "telegram-private")]])]));
}

/** Household's outbound override sending Telegram's host to a fake Bot API at `api` (`HOUSEHOLD_OUTBOUND_ORIGINS`'s form). */
export const telegramOrigins = (api: string) => parseOutboundOrigins(`api.telegram.org=${api}`).origins;

/**
 * The Telegram plugin on in a host of its own, as a daemon has it by default: its messenger opening channels over the
 * fake Bot API at `api` (through `ctx.net` and the outbound override), its records in `kv` (Household's key-value
 * records), its bots' lock `reservations`, `outbound` in place of its connection's parts (the override to the fake
 * among them); and a channel registry with it attached (core's kinds and its own), for core's
 * `openChannels` and Chat (`known`). `houses`: the workspaces as the host is told them. `log`: the host's lines.
 */
export async function telegramHost(api: string, options: { kv?: SqliteStore; reservations?: Pick<BotReservations, "hold" | "take">; houses?: () => readonly House[]; log?: string[]; events?: EventLog; timeouts?: ConstructorParameters<typeof PluginHost>[0]["timeouts"]; outbound?: Partial<OutboundIO> } = {}) {
  const stateDir = tempDir();
  const lines = options.log ?? [];
  const events = options.events;
  const host = new PluginHost({
    stateDir, version: VERSION, bundled: bundledPlugins().filter((each) => (each.manifest as { household: { id: string } }).household.id === "telegram"), legacy: LEGACY_GRANTS,
    records: { list: () => [], get: () => undefined, put: () => {}, markRemoved: () => {} },
    // Its lines, and the event log's as the daemon's host writes them there.
    log: { info: (line) => { lines.push(line); events?.info(line); }, warn: (line) => { lines.push(`WARN ${line}`); events?.warn(line); }, error: (line) => { lines.push(`ERROR ${line}`); events?.error(line); } }, redact: (text) => text, reservedIds: () => [],
    coreNames: () => ({ kinds: knownChannelKinds().keys(), platforms: knownPlatforms().keys() }), houses: options.houses ?? (() => []), ports: new PortBook(new Set()),
    marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    kv: options.kv ?? new SqliteStore(":memory:"),
    outbound: { origins: telegramOrigins(api), ...options.outbound },
    ...(options.reservations ? { reservations: options.reservations } : {}),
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
 * Core's `openChannels` with the Telegram plugin on over the fake Bot API at `api` (`telegramHost`, its records in
 * `state`), as a daemon opens channels: `open` for Chat, `registry` for what Chat knows (`known`: trust, audiences).
 * Its host stops with `stops` (a test's list of what to stop after it).
 */
export async function telegramChannels(api: string, { state, events, reservations, reservedPorts, houses }: { state: SqliteStore; events: EventLog; reservations?: Pick<BotReservations, "hold" | "take">; reservedPorts?: () => Iterable<number>; houses?: () => readonly House[] }, stops?: (() => unknown)[]) {
  const tg = await telegramHost(api, { kv: state, events, ...(reservations ? { reservations } : {}), ...(houses ? { houses } : {}) });
  stops?.push(() => tg.stop());
  const open = openChannels({ events, messengers: tg.registry.messengers, needs: tg.registry.needs, kinds: tg.registry.kinds, ...(reservedPorts ? { reservedPorts } : {}) });
  return { ...tg, open };
}

/**
 * What a test's `startDaemon` is given for Telegram's channels to open through its plugin (on by default, its host the
 * daemon's) over the fake Bot API at `api`: the channel registry the daemon attaches its plugins to, core's
 * `openChannels` through it, and the outbound override sending Telegram's host to the fake.
 */
export function telegramDaemonDeps(api: string, { events, reservedPorts }: { state: SqliteStore; events: EventLog; reservedPorts?: () => Iterable<number> }) {
  const channels = new ChannelRegistry();
  return {
    channels,
    openChannels: openChannels({ events, messengers: channels.messengers, needs: channels.needs, kinds: channels.kinds, ...(reservedPorts ? { reservedPorts } : {}) }),
    outbound: { origins: telegramOrigins(api) },
  };
}

/**
 * Telegram's setup as core serves it (`/api/plugins/telegram/setup/*`, and the paths it had before it was a plugin), for
 * web-route tests with no plugin host: the plugin's own setup over the fake Bot API at `api` (its bot lock
 * `reservations`'), standing in for the host's wrapped one; core's onboarding watching and checking through it; its
 * list of a bot's chats by kind; and the setup routes over `config`, its `kinds`, `platforms` and `checks`.
 */
export function telegramSetupDeps(api: string, reservations?: Pick<BotReservations, "hold" | "take">) {
  const setup = telegramSetup(testRuntime(api, reservations ? { reservations } : {}));
  const kinds = telegramDescription.kinds.map((kind) => kind.spec.kind);
  const wrapped: WrappedSetup = { kinds, ...setup } as WrappedSetup;
  const setupFor = (kind: string) => (kinds.includes(kind) ? wrapped : undefined);
  const host = { messengerSetup: (id: string) => (id === "telegram" ? wrapped : undefined), label: (id: string) => (id === "telegram" ? "Telegram" : id) };
  return {
    setup: wrapped,
    /** What core's Onboarding is given for a plugin's kinds, as the daemon gives it (`onboardingSetups`, its group rule). */
    onboarding: { ...onboardingSetups({ setupFor, offOwner: () => undefined }), needsGroup: (kind: string) => telegramDescription.kinds.find((each) => each.spec.kind === kind)?.spec.audience === "group" },
    chatWatchers: new Map<string, WatchChats>(telegramDescription.kinds.filter((kind) => kind.spec.pickChat).map((kind) => [kind.spec.kind, (token, options) => wrapped.watchChats!(token, { kind: kind.spec.kind, ...options })])),
    routes: (config: ConfigStore, onboarding: () => Onboarding, known: { kinds: ChannelKinds; platforms: Platforms; checks: ReadonlyMap<string, ReadonlyMap<string, FieldCheck>> }) =>
      messengerSetupRoutes({ host, config, kinds: known.kinds, platforms: known.platforms, checks: known.checks, onboarding, aliases: LEGACY_GRANTS.telegram!.ownRoutes ?? [] }),
  };
}
