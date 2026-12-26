// The plugin host as `house` compiles it (scripts/release-build-flags.ts), with Household's own bundled plugins (the
// registry, app/plugins.ts), for the step-4 gate's release-build row of the connectors
// (test/app/plugins-gate-p4-connectors.test.ts): Google, the Slack connector and Microsoft To Do load and turn on in the
// compiled binary, their connector kinds registered; each one's build is the files digest the build was given; local
// copies of them (`house plugin add --override`) pass the import scan; an error from each one's code is attributed to it
// by its frame. Arguments: the state dir, Google's copy, the Slack connector's copy, Microsoft's copy, the report file.
// Writes what happened as JSON. Nothing is asked of any provider: no connection, no request.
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

const [stateDir, googleCopy, slackCopy, microsoftCopy, reportFile] = process.argv.slice(2) as [string, string, string, string, string];
const IDS = ["google", "slack-connector", "microsoft"];
const lines: string[] = [];
const store = new SqliteStore(":memory:");
const bundled = bundledPlugins().filter((each) => IDS.includes((each.manifest as { household: { id: string } }).household.id));
const registered: string[] = [];
// Each one's build as the binary knows it: its files' digest, from the build's define (no source folder to digest).
const files = Object.fromEntries(bundled.map((each) => [(each.manifest as { household: { id: string } }).household.id, each.files?.()]));
const host = new PluginHost({
  stateDir, version: VERSION, records: store.plugins, bundled, legacy: LEGACY_GRANTS,
  log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) },
  redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: knownChannelKinds().keys(), platforms: knownPlatforms().keys(), connectors: ["mail", "whatsapp"] }), houses: () => [],
  ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin, kv: store,
  // No name resolves: nothing is asked of a provider here.
  outbound: { resolve: async (name) => { throw new Error(`nothing resolves here (${name})`); }, ownAddresses: () => [] },
  hostEnv: { HOUSEHOLD_GOOGLE_CLIENT_ID: "client-id", HOUSEHOLD_GOOGLE_CLIENT_SECRET: "client-secret-value", HOUSEHOLD_SLACK_CLIENT_ID: "123.456", HOUSEHOLD_MICROSOFT_CLIENT_ID: "client-id" },
  connectors: { register: async (plugin) => { registered.push(plugin); return () => {}; }, removed: () => {}, relabel: () => {} },
});
host.discover();
await host.prepare({});
host.parsed();
await host.activateAll();
const states = host.list().map(({ id, state, reason, source }) => ({ id, state, source, ...(reason ? { reason } : {}) }));
const kinds = host.connectorKinds().map((kind) => kind.kind).sort();

// Local copies of them: Household's own turned off (an id that is on is never added over), each copy scanned and previewed.
await host.reconcile(Object.fromEntries(IDS.map((id) => [id, { enabled: false }])));
const installs = new PluginInstalls({ stateDir, host, records: store.plugins, guarded: async () => [] });
const copies: Record<string, unknown> = {};
for (const [id, folder] of [["google", googleCopy], ["slack-connector", slackCopy], ["microsoft", microsoftCopy]] as const) {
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
writeFileSync(reportFile, JSON.stringify({ states, kinds, registered: registered.sort(), files, copies, attributed, lines }));
process.exit(0);
