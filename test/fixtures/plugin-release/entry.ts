// The plugin host as `house` compiles it (scripts/release-build-flags.ts), for test/scripts/release-build.test.ts:
// a bundled plugin (registry-style: a literal manifest import and import() thunk) and local plugins in a scratch
// state dir, loaded by the real loader. Arguments: the state dir, a valid local plugin's folder, a refused one's (a bare
// import), the report file. The loader leaves a marker per plugin it is called for. Writes what happened as JSON.
import { cpSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { PluginHost, PortBook, pluginsDir } from "../../../src/app/plugin-host";
import { PluginInstalls } from "../../../src/app/plugin-installs";
import { loadLocalPlugin } from "../../../src/app/plugin-loader";
import { markerPath, pluginOfStack, StartMarker } from "../../../src/app/plugin-breaker";
import { guardStrayErrors } from "../../../src/app/stray-errors";
import { digestPluginFolder } from "../../../src/infra/plugin-sources";
import { SqliteStore } from "../../../src/infra/sqlite-store";
import ticker from "./src/plugins/ticker/package.json" with { type: "json" };

const [stateDir, notesSource, bareSource, reportFile] = process.argv.slice(2) as [string, string, string, string];
const lines: string[] = [];
const loaderCalls = join(stateDir, "loader-called");
const store = new SqliteStore(":memory:");
let started = false;
const host = new PluginHost({
  stateDir, version: "0.21.3", records: store.plugins,
  bundled: [{ manifest: ticker, load: () => import("./src/plugins/ticker/daemon.ts") }],
  log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) },
  redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }), houses: () => [],
  ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)),
  loader: async (load) => { writeFileSync(`${loaderCalls}-${basename(load.folder)}`, ""); return loadLocalPlugin(load); },
});
// Household's own guard (app/stray-errors.ts), as runDaemon installs it.
guardStrayErrors({
  events: process,
  attribute: (error) => pluginOfStack(error instanceof Error ? error.stack : undefined, { stateDir, known: (id) => host.knowsFrame(id) }),
  started: () => started,
  died: () => {},
  failPlugin: (id, ref) => { lines.push(`attributed to ${id} (ref ${ref ?? "none"})`); void host.strayError(id, ref); },
  exiting: () => { lines.push("crash loop"); },
  redact: (text) => text,
  log: (line) => lines.push(line),
  stop: async () => {},
  exit: (code) => { writeFileSync(reportFile, JSON.stringify({ exited: code, lines })); process.exit(code); },
});
host.discover();
const installs = new PluginInstalls({ stateDir, host, records: store.plugins, guarded: async () => [] });
const preview = await installs.preview(notesSource);
installs.confirm(preview.nonce, preview.digest);
let addRefused: string | undefined;
try { await installs.preview(bareSource); } catch (error) { addRefused = (error as Error).message; }
// The refused plugin put in place by hand, as if its copy had been changed: it is refused at load too.
cpSync(bareSource, join(pluginsDir(stateDir), "bare"), { recursive: true });
store.plugins.put({ id: "bare", version: "1.0.0", digest: digestPluginFolder(join(pluginsDir(stateDir), "bare")), grants: [], override: false, addedAt: 1 });
host.installedLocal(store.plugins.get("bare")!);
await host.reconcile({ notes: { enabled: true }, bare: { enabled: true }, ticker: { enabled: true } });
started = true;
await Bun.sleep(600);
writeFileSync(reportFile, JSON.stringify({
  plugins: host.list().map(({ id, state, reason }) => ({ id, state, reason })),
  addRefused,
  loaderCalled: readdirSync(stateDir).filter((name) => name.startsWith("loader-called-")).map((name) => name.slice("loader-called-".length)).sort(),
  notesOn: existsSync(join(pluginsDir(stateDir), "notes")),
  lines,
}));
process.exit(0);
