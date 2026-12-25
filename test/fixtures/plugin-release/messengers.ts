// The plugin host as `house` compiles it (scripts/release-build-flags.ts), with Household's own bundled plugins (the
// registry, app/plugins.ts), for the step-4 gate's release-build row (test/app/plugins-gate-p4-messengers.test.ts):
// Telegram and Slack load and turn on in the compiled binary; local copies of them (`house plugin add --override`) pass
// the import scan; an error from each one's code is attributed to it by its frame. Arguments: the state dir, Telegram's
// copy, Slack's copy, the report file. Writes what happened as JSON. Nothing is opened: no channel, no request.
import { writeFileSync } from "node:fs";
import { knownChannelKinds, knownPlatforms } from "../../../src/app/kinds";
import { markerPath, pluginOfStack, StartMarker } from "../../../src/app/plugin-breaker";
import { PluginHost, PortBook } from "../../../src/app/plugin-host";
import { PluginInstalls } from "../../../src/app/plugin-installs";
import { loadLocalPlugin } from "../../../src/app/plugin-loader";
import { bundledPlugins, LEGACY_GRANTS } from "../../../src/app/plugins";
import { VERSION } from "../../../src/app/version";
import type { HouseholdPlugin, PluginLib } from "../../../src/core/plugin";
import { scanPluginFolder } from "../../../src/infra/plugin-sources";
import { SqliteStore } from "../../../src/infra/sqlite-store";

const [stateDir, telegramCopy, slackCopy, reportFile] = process.argv.slice(2) as [string, string, string, string];
const lines: string[] = [];
const store = new SqliteStore(":memory:");
const bundled = bundledPlugins().filter((each) => ["telegram", "slack"].includes((each.manifest as { household: { id: string } }).household.id));
const host = new PluginHost({
  stateDir, version: VERSION, records: store.plugins, bundled, legacy: LEGACY_GRANTS,
  log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) },
  redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: knownChannelKinds().keys(), platforms: knownPlatforms().keys() }), houses: () => [],
  ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin, kv: store,
});
host.discover();
await host.prepare({});
host.parsed();
await host.activateAll();
const states = host.list().map(({ id, state, reason, source }) => ({ id, state, source, ...(reason ? { reason } : {}) }));
const kinds = host.messengerDescriptions().flatMap((description) => description.kinds.map((kind) => kind.spec.kind)).sort();

// Local copies of them: Household's own turned off (an id that is on is never added over), each copy scanned and previewed.
await host.reconcile({ telegram: { enabled: false }, slack: { enabled: false } });
const installs = new PluginInstalls({ stateDir, host, records: store.plugins, guarded: async () => [] });
const copies: Record<string, unknown> = {};
for (const [id, folder] of [["telegram", telegramCopy], ["slack", slackCopy]] as const) {
  const scan = scanPluginFolder(folder);
  try {
    const preview = await installs.preview(folder, true);
    copies[id] = { scan, preview: (preview as { manifest?: { id?: string } }).manifest?.id ?? "previewed" };
  } catch (error) { copies[id] = { scan, refused: (error as Error).message }; }
}

// An error thrown inside each one's own code (its describe, given a lib that throws on use): whose is it, by its frames?
const throwing = new Proxy({}, { get: () => { throw new Error("the lib is gone"); } }) as PluginLib;
const attributed: Record<string, string | undefined> = {};
for (const plugin of bundled) {
  const id = (plugin.manifest as { household: { id: string } }).household.id;
  const module = await plugin.load() as HouseholdPlugin;
  try { module.describe!(throwing); attributed[id] = "no error"; } catch (error) {
    attributed[id] = pluginOfStack((error as Error).stack, { stateDir, known: (name) => host.knowsFrame(name) });
  }
}
await host.stopAll();
writeFileSync(reportFile, JSON.stringify({ states, kinds, copies, attributed, lines }));
process.exit(0);
