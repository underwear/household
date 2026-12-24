import { afterEach } from "bun:test";
import type { House } from "../../src/core/household";
import { PluginHost, PortBook, type CallerOf } from "../../src/app/plugin-host";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { pluginOwnerApi } from "../../src/app/plugin-routes";
import { LEGACY_GRANTS, type BundledPlugin } from "../../src/app/plugins";
import { SqliteStore } from "../../src/infra/sqlite-store";
import memoryManifest from "../../src/plugins/memory/package.json" with { type: "json" };
import { tempDir } from "../helpers";

/*
 * The memory plugin (src/plugins/memory) run by a plugin host of its own on Household's database, through `ctx.storage`,
 * its tables granted by `LEGACY_GRANTS`, for tests of the plugin alone: its tools as a bot calls them (who calls is
 * Household's), its owner routes, its context block and its bots' data.
 */

export const MEMORY_PLUGIN: BundledPlugin = { manifest: memoryManifest, load: () => import("../../src/plugins/memory/daemon.ts") };

const stores: SqliteStore[] = [];
const hosts: PluginHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stopAll();
  for (const store of stores.splice(0)) store.close();
});

/** The workspace `h` with bots `p`, `other` and `parent` (a sideworker `worker` of `parent` uses its memory). */
const HOUSES = [{ name: "h", pets: [{ name: "p" }, { name: "other" }, { name: "parent" }], features: {} }] as unknown as House[];
/** Who calls a tool, as Household places agents: a bot of `houses`, or the sideworker `worker` of `h`, whose memory is `parent`'s. */
const callerOf = (houses: House[]): CallerOf => ({ house, pet }) => {
  if (house === "h" && pet === "worker") return { bot: "parent", role: "sideworker" };
  return houses.some((each) => each.name === house && each.pets.some((bot) => bot.name === pet)) ? { bot: pet, role: "bot" } : undefined;
};

/** A host running the memory plugin on the database at `path` (a fresh one in memory when not given). */
export async function memoryHost(path = ":memory:", houses: House[] = HOUSES, who: CallerOf = callerOf(houses)) {
  const store = new SqliteStore(path);
  stores.push(store);
  const stateDir = tempDir();
  const lines: string[] = [];
  const host = new PluginHost({
    stateDir, version: "0.20.2", bundled: [MEMORY_PLUGIN], legacy: LEGACY_GRANTS, records: { list: () => [], get: () => undefined, put: () => {}, markRemoved: () => {} },
    log: { info: (line) => lines.push(`info ${line}`), warn: (line) => lines.push(`warn ${line}`), error: (line) => lines.push(`error ${line}`) },
    redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }), houses: () => houses,
    ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: async () => { throw new Error("no local plugins here"); },
    storage: store.pluginStorage(() => "aside"), callerOf: who,
  });
  hosts.push(host);
  host.discover();
  await host.prepare({});
  await host.activateAll();
  const tools = Object.fromEntries((host.toolProviders()[0]?.tools() ?? []).map((tool) => [tool.name, tool]));
  /** A bot's call of a memory tool, as Household resolved who calls: its answer's JSON. */
  const tool = async (name: string, pet: string, args: Record<string, unknown>, house = "h") => JSON.parse(await tools[name]!.call({ house, pet }, args, new AbortController().signal) as string);
  const owner = pluginOwnerApi({ host, config: { load: async () => ({ houses }) as never } });
  /** The owner's API: the answer's status and JSON. */
  const api = async (method: string, path: string, body?: unknown) => {
    const answer = await owner(new Request(`http://admin${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) }));
    return { status: answer!.status, body: await answer!.json() as any };
  };
  return { host, store, lines, tools, tool, api };
}

