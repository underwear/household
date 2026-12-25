import { BotReservations } from "../../src/app/bot-reservations";
import { ChannelRegistry, knownChannelKinds, knownPlatforms } from "../../src/app/kinds";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook } from "../../src/app/plugin-host";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import { LEGACY_GRANTS } from "../../src/app/plugins";
import { VERSION } from "../../src/app/version";
import type { House } from "../../src/core/household";
import { tempDir } from "../helpers";
import { roomsManifest, roomsPlugin, RoomsPlatform } from "./fixture-messenger";

/**
 * The Rooms fixture messenger on, in a host of its own as a daemon has it (bundled, its bots' locks the shared
 * `reservations`), with a channel registry it is attached to: what core's `openChannels`, Chat and the setup routes take.
 */
export async function roomsHost(options: { houses?: () => readonly House[]; platform?: RoomsPlatform; reservations?: BotReservations; inFlight?: number } = {}) {
  const platform = options.platform ?? new RoomsPlatform();
  const reservations = options.reservations ?? new BotReservations(50);
  const stateDir = tempDir();
  const lines: string[] = [];
  const host = new PluginHost({
    stateDir, version: VERSION, bundled: [{ manifest: roomsManifest(), load: async () => roomsPlugin(platform) }], legacy: LEGACY_GRANTS,
    records: { list: () => [], get: () => undefined, put: () => {}, markRemoved: () => {} },
    log: { info: (line) => lines.push(`info ${line}`), warn: (line) => lines.push(`warn ${line}`), error: (line) => lines.push(`error ${line}`) },
    redact: (text) => text, reservedIds: () => [],
    coreNames: () => ({ kinds: knownChannelKinds().keys(), platforms: knownPlatforms().keys() }), houses: options.houses ?? (() => []), ports: new PortBook(),
    marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin, reservations,
    ...(options.inFlight === undefined ? {} : { timeouts: { inFlight: options.inFlight } }),
  });
  host.discover();
  await host.prepare({});
  host.parsed();
  await host.activateAll();
  const registry = new ChannelRegistry();
  registry.attach({ described: () => host.messengerDescriptions(), messengers: () => host.messengerMap(), refusal: (kind) => host.kindRefusal(kind), needs: (kind) => host.offOwner("kind", kind) });
  return { host, registry, platform, reservations, lines, stop: () => host.stopAll() };
}
