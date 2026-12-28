// The plugin host as `house` compiles it (scripts/release-build-flags.ts), with Household's own bundled plugin Mail (the
// registry, app/plugins.ts), for the step-5 gate's release-build row of its hosts part
// (test/app/plugins-gate-p5-hosts.test.ts): Mail loads and turns on in the compiled binary, its program's script the
// one the binary carries (the registry's text import), and a mailbox check runs that script through `ctx.process`
// against the test's fake IMAP server, at the address the check's target pins; a local copy of it (`house plugin add
// --override`) passes the import scan and is still refused the grant `process`; an error from its code is attributed to
// it by its frame. Arguments: the state dir, python3, the mailbox's source (a JSON file), Mail's copy, the report file.
// Writes what happened as JSON.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { knownChannelKinds, knownPlatforms } from "../../../src/app/kinds";
import { markerPath, pluginOfStack, StartMarker } from "../../../src/app/plugin-breaker";
import { PluginHost, PortBook, pluginsDir } from "../../../src/app/plugin-host";
import { PluginInstalls } from "../../../src/app/plugin-installs";
import { loadLocalPlugin } from "../../../src/app/plugin-loader";
import { PluginProcesses } from "../../../src/app/plugin-processes";
import { bundledPlugins, LEGACY_GRANTS, legacyBotRows } from "../../../src/app/plugins";
import { VERSION } from "../../../src/app/version";
import type { House } from "../../../src/core/household";
import type { HouseholdPlugin, PluginContext, PluginLib } from "../../../src/core/plugin";
import { scanPluginFolder } from "../../../src/infra/plugin-sources";
import { runsDir } from "../../../src/infra/plugin-process";
import { SqliteStore } from "../../../src/infra/sqlite-store";

const [stateDir, python, sourceFile, mailCopy, reportFile] = process.argv.slice(2) as [string, string, string, string, string];
const lines: string[] = [];
const log = { info: (line: string) => lines.push(line), warn: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
const store = new SqliteStore(":memory:", undefined, legacyBotRows());
const bundled = bundledPlugins().filter((each) => (each.manifest as { household: { id: string } }).household.id === "mail");
const processes = new PluginProcesses({ root: runsDir(pluginsDir(stateDir)), python });
const host = new PluginHost({
  stateDir, version: VERSION, records: store.plugins, bundled, legacy: LEGACY_GRANTS, log,
  redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: knownChannelKinds().keys(), platforms: knownPlatforms().keys(), connectors: ["mail", "whatsapp"] }),
  houses: () => [{ name: "work", pets: [{ name: "a", title: "A" }], features: {} }] as unknown as House[],
  ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin, kv: store, storage: store.pluginStorage(() => "aside"),
  processes,
});
host.discover();
await host.prepare({});
host.parsed();
await host.activateAll();
const states = host.list().map(({ id, state, reason, source }) => ({ id, state, source, ...(reason ? { reason } : {}) }));

// The script the binary carries, as the registry's thunk gives it.
const loaded = await bundled[0]!.scripts!.inbox!() as unknown;
const text = typeof loaded === "string" ? loaded : (loaded as { default: string }).default;
const script = createHash("sha256").update(text).digest("hex");

// A mailbox check through the host, as core's seam calls it: its source, and its record's target pinned to 127.0.0.1.
const source = JSON.parse(readFileSync(sourceFile, "utf8")) as { kind: string; host: string; port: number };
const target = { scheme: "https:" as const, host: source.host, port: source.port, screen: async () => ({ address: "127.0.0.1", addresses: ["127.0.0.1"] }) };
let titles: string[] = [];
let error: string | undefined;
try {
  const result = await host.inboxProviders().get("imap")!.poll(source, undefined, "latest", AbortSignal.timeout(20_000), "Mail", "scope", undefined, () => [target]) as { items: { title: string }[] };
  titles = result.items.map((item) => item.title);
} catch (failure) {
  error = failure instanceof Error ? failure.message : String(failure);
}
const ledger = processes.ledger("mail");

// Its local copy, Household's own turned off first (an id that is on is never added over): scanned and previewed.
await host.reconcile({ mail: { enabled: false } });
const installs = new PluginInstalls({ stateDir, host, records: store.plugins, guarded: async () => [] });
const scan = scanPluginFolder(mailCopy);
let copy: { scan: unknown[]; preview?: string; refused?: string };
try { copy = { scan, preview: (await installs.preview(mailCopy, true)).manifest.id }; } catch (failure) { copy = { scan, refused: (failure as Error).message }; }

// An error thrown inside its own code (its activation, given a lib that throws on use): whose is it, by its frames?
const throwing = new Proxy({}, { get: () => { throw new Error("the lib is gone"); } }) as PluginLib;
const module = await bundled[0]!.load() as HouseholdPlugin;
let attributed: string | undefined;
try {
  await module.activate!({ lib: throwing } as unknown as PluginContext);
  attributed = "no error";
} catch (failure) { attributed = pluginOfStack((failure as Error).stack, { stateDir, known: (name) => host.knowsFrame(name) }); }
writeFileSync(reportFile, JSON.stringify({ states, script, titles, error, ledger, copy, attributed }));
await host.stopAll();
process.exit(0);
