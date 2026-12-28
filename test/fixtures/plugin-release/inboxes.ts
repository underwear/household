// The plugin host as `house` compiles it (scripts/release-build-flags.ts), with Household's own bundled plugins (the
// registry, app/plugins.ts), for the step-5 gate's release-build row of its inboxes part
// (test/app/plugins-gate-p5-inboxes.test.ts): Inboxes and HTTP previews load and turn on in the compiled binary, over
// core's inbox seam and owner-request kinds (stand-ins here: no workspace, nothing checked, nothing opened); their tools
// are listed; the skills folder bots' VMs mount is built from the release's share (Household's own skills and each
// bundled plugin's, household-preview among them); local copies of them (`house plugin add --override`) pass the import
// scan; an error from each one's code is attributed to it by its frame. Arguments: the state dir, Inboxes' copy, HTTP
// previews' copy, the report file. Writes what happened as JSON.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { knownChannelKinds, knownPlatforms } from "../../../src/app/kinds";
import type { InboxConsumerSide } from "../../../src/app/inbox-seam";
import { markerPath, pluginOfStack, StartMarker } from "../../../src/app/plugin-breaker";
import { PluginHost, PortBook } from "../../../src/app/plugin-host";
import { PluginInstalls } from "../../../src/app/plugin-installs";
import { loadLocalPlugin } from "../../../src/app/plugin-loader";
import { bundledPlugins, LEGACY_GRANTS, legacyBotRows } from "../../../src/app/plugins";
import { ProviderHealth } from "../../../src/app/provider-health";
import { SkillsAssembly } from "../../../src/app/skills-assembly";
import { VERSION } from "../../../src/app/version";
import type { House } from "../../../src/core/household";
import type { HouseholdPlugin, PluginContext, PluginLib } from "../../../src/core/plugin";
import { BUILTIN_SKILLS, guestSkillsRoot } from "../../../src/infra/house-skills";
import { scanPluginFolder } from "../../../src/infra/plugin-sources";
import { SqliteStore } from "../../../src/infra/sqlite-store";

const [stateDir, inboxCopy, previewCopy, reportFile] = process.argv.slice(2) as [string, string, string, string];
const lines: string[] = [];
const log = { info: (line: string) => lines.push(line), warn: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
const store = new SqliteStore(":memory:", undefined, legacyBotRows());
const IDS = ["inbox", "preview"];
const bundled = bundledPlugins().filter((each) => IDS.includes((each.manifest as { household: { id: string } }).household.id));
const houses = [{ name: "work", pets: [{ name: "a", title: "A" }], features: {} }] as unknown as House[];
// Core's inbox seam with no inbox anywhere: the consumer's side as the daemon gives it, empty.
const inboxes: InboxConsumerSide = {
  houses: () => [], list: () => [], audience: () => [], poll: async () => ({ items: [] }), lease: () => null,
  check: async () => { throw new Error("no inbox here"); }, save: () => false, post: async () => {}, deliver: () => {}, ownedTargets: () => [], ended: () => {},
};
const host = new PluginHost({
  stateDir, version: VERSION, records: store.plugins, bundled, legacy: LEGACY_GRANTS, log,
  redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: knownChannelKinds().keys(), platforms: knownPlatforms().keys(), connectors: ["mail", "whatsapp"] }), houses: () => houses,
  ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin, kv: store, storage: store.pluginStorage(() => "aside"),
  callerOf: (caller) => (caller.house === "work" && caller.pet === "a" ? { bot: "a", role: "bot" } : undefined),
  incarnationOf: (house, name) => (house === "work" && name === "a" ? "inc-a" : undefined),
  holds: { hold: () => {}, release: () => {} },
  inboxes,
  ownerRequests: { preview: { request: () => { throw new Error("nothing opened here"); }, list: () => [], close: async () => {} }, ended: async () => {} },
});
host.discover();
await host.prepare({});
host.parsed();
host.holdOwnedOrigins();
await host.activateAll();
const states = host.list().map(({ id, state, reason, source }) => ({ id, state, source, ...(reason ? { reason } : {}) }));
const tools = host.toolProviders().flatMap((provider) => provider.tools().map((tool) => tool.name)).sort();
const sources = [...host.inboxProviders().keys()].sort();

// The skills folder bots' VMs mount, built as the daemon builds it: from the release's share.
const root = guestSkillsRoot(stateDir);
const assembly = new SkillsAssembly({ root, core: BUILTIN_SKILLS, plugins: () => host.guestSkills(), log, trouble: new ProviderHealth() });
assembly.build();
const skills = readdirSync(root).filter((name) => !name.startsWith(".")).sort();
const preview = readFileSync(join(root, "household-preview", "SKILL.md"), "utf8");
const roots = Object.fromEntries(host.guestSkills().map((plugin) => [plugin.id, plugin.root]));

// Local copies of them: Household's own turned off (an id that is on is never added over), each scanned and previewed.
await host.reconcile({ inbox: { enabled: false }, preview: { enabled: false } });
const installs = new PluginInstalls({ stateDir, host, records: store.plugins, guarded: async () => [] });
const copies: Record<string, unknown> = {};
for (const [id, folder] of [["inbox", inboxCopy], ["preview", previewCopy]] as const) {
  const scan = scanPluginFolder(folder);
  // A plugin turns off outside the reconcile (its run finishing in the background): tried again while it still is.
  for (const deadline = Date.now() + 10_000; ;) {
    try { copies[id] = { scan, preview: (await installs.preview(folder, true)).manifest.id }; break; } catch (error) {
      const message = (error as Error).message;
      if (!message.includes("still turning off") || Date.now() > deadline) { copies[id] = { scan, refused: message }; break; }
      await Bun.sleep(50);
    }
  }
}

// An error thrown inside each one's own code (given a lib that throws on use): whose is it, by its frames?
const throwing = new Proxy({}, { get: () => { throw new Error("the lib is gone"); } }) as PluginLib;
const attributed: Record<string, string | undefined> = {};
for (const plugin of bundled) {
  const id = (plugin.manifest as { household: { id: string } }).household.id;
  const module = await plugin.load() as HouseholdPlugin;
  // Its describe given that lib (Inboxes' reads it), then its activate (HTTP previews' describe reads nothing of it).
  try {
    module.describe!(throwing);
    await module.activate!({ lib: throwing } as unknown as PluginContext);
    attributed[id] = "no error";
  } catch (error) {
    attributed[id] = pluginOfStack((error as Error).stack, { stateDir, known: (name) => host.knowsFrame(name) });
  }
}
await host.stopAll();
writeFileSync(reportFile, JSON.stringify({ states, tools, sources, skills, preview, roots, copies, attributed, lines }));
process.exit(0);
