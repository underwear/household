// The plugin host as `house` compiles it (scripts/release-build-flags.ts), with Household's own bundled plugin Mail (the
// registry, app/plugins.ts), for the step-5 gate's release-build row of its hosts part
// (test/app/plugins-gate-p5-hosts.test.ts): Mail loads and turns on in the compiled binary, its program's script the
// one the binary carries (the registry's text import), and a mailbox check runs that script through `ctx.process`
// against the test's fake IMAP server, at the address the check's target pins. Arguments: the state dir, python3, the
// mailbox's source (a JSON file), the report file. Writes what happened as JSON.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { knownChannelKinds, knownPlatforms } from "../../../src/app/kinds";
import { markerPath, StartMarker } from "../../../src/app/plugin-breaker";
import { PluginHost, PortBook, pluginsDir } from "../../../src/app/plugin-host";
import { loadLocalPlugin } from "../../../src/app/plugin-loader";
import { PluginProcesses } from "../../../src/app/plugin-processes";
import { bundledPlugins, LEGACY_GRANTS, legacyBotRows } from "../../../src/app/plugins";
import { VERSION } from "../../../src/app/version";
import type { House } from "../../../src/core/household";
import { runsDir } from "../../../src/infra/plugin-process";
import { SqliteStore } from "../../../src/infra/sqlite-store";

const [stateDir, python, sourceFile, reportFile] = process.argv.slice(2) as [string, string, string, string];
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
writeFileSync(reportFile, JSON.stringify({ states, script, titles, error, ledger: processes.ledger("mail") }));
await host.stopAll();
process.exit(0);
