// The plugin host as `house` compiles it (scripts/release-build-flags.ts), with Household's own bundled plugins (the
// registry, app/plugins.ts), for the step-5 gate's release-build row of its turns part
// (test/app/plugins-gate-p5-turns.test.ts): Scheduled tasks loads and turns on in the compiled binary, with scheduled
// turns' core side; a bot's task made through its tool gets the turn target core issued; the skills folder bots' VMs
// mount is built from the release's share (Household's own skills and each bundled plugin's, household-schedule among
// them); a local copy of it (`house plugin add --override`) passes the import scan; an error from its code is attributed
// to it by its frame. Arguments: the state dir, Scheduled tasks' copy, the report file. Writes what happened as JSON.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { knownChannelKinds, knownPlatforms } from "../../../src/app/kinds";
import { markerPath, pluginOfStack, StartMarker } from "../../../src/app/plugin-breaker";
import { PluginHost, PortBook } from "../../../src/app/plugin-host";
import { PluginInstalls } from "../../../src/app/plugin-installs";
import { loadLocalPlugin } from "../../../src/app/plugin-loader";
import { bundledPlugins, LEGACY_GRANTS, legacyBotRows } from "../../../src/app/plugins";
import { ProviderHealth } from "../../../src/app/provider-health";
import { SkillsAssembly } from "../../../src/app/skills-assembly";
import { Turns } from "../../../src/app/turns";
import { VERSION } from "../../../src/app/version";
import type { House } from "../../../src/core/household";
import type { HouseholdPlugin, PluginContext, PluginLib } from "../../../src/core/plugin";
import { BUILTIN_SKILLS, guestSkillsRoot } from "../../../src/infra/house-skills";
import { scanPluginFolder } from "../../../src/infra/plugin-sources";
import { SqliteStore } from "../../../src/infra/sqlite-store";

const [stateDir, cronCopy, reportFile] = process.argv.slice(2) as [string, string, string];
const lines: string[] = [];
const log = { info: (line: string) => lines.push(line), warn: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
const store = new SqliteStore(":memory:", undefined, legacyBotRows());
const bundled = bundledPlugins().filter((each) => ["cron", "memory"].includes((each.manifest as { household: { id: string } }).household.id));
// One workspace with one bot, placed, at its incarnation: what the turns' and the callers' checks ask.
const houses = [{ name: "work", pets: [{ name: "a", title: "A" }], features: {} }] as unknown as House[];
const held = new Set<string>();
const admitted: number[] = [];
const turns = new Turns({
  store: store.turns, targets: store.turnTargets,
  bot: (house, bot) => (house === "work" && bot === "a" ? "ready" : "gone"),
  originHeld: (origin) => held.has(origin),
  admit: (_house, _bot, message) => { admitted.push(message.id); },
  timezone: () => "UTC",
  incarnationOf: (house, bot) => (house === "work" && bot === "a" ? "inc-a" : undefined),
  cleared: () => true,
});
const host = new PluginHost({
  stateDir, version: VERSION, records: store.plugins, bundled, legacy: LEGACY_GRANTS, log,
  redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: knownChannelKinds().keys(), platforms: knownPlatforms().keys(), connectors: ["mail", "whatsapp"] }), houses: () => houses,
  ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin, kv: store, storage: store.pluginStorage(() => "aside"),
  callerOf: (caller) => (caller.house === "work" && caller.pet === "a" ? { bot: "a", role: "bot" } : undefined),
  incarnationOf: (house, name) => (house === "work" && name === "a" ? "inc-a" : undefined),
  holds: { hold: (origin) => { held.add(origin); }, release: (origin) => { held.delete(origin); } },
  turns, timezone: () => "UTC",
});
host.discover();
await host.prepare({});
host.parsed();
host.holdOwnedOrigins();
await host.activateAll();
const states = host.list().map(({ id, state, reason, source }) => ({ id, state, source, ...(reason ? { reason } : {}) }));

// A bot's task, made through its tool: the turn target core issued for it is the task's.
const create = host.toolProviders().flatMap((provider) => provider.tools()).find((tool) => tool.name === "cron_create");
const made = create ? JSON.parse(String(await create.call({ house: "work", pet: "a", incarnation: "inc-a" }, { name: "Ping", body: "Ping the queue.", cron: "0 9 * * *" }, new AbortController().signal))) as { id: string } : undefined;
const db = (store as unknown as { db: { query(sql: string): { get(...params: unknown[]): unknown } } }).db;
const task = made ? db.query("SELECT j.pet AS pet, t.plugin AS plugin, t.bot AS bot, t.incarnation AS incarnation FROM cron_jobs j JOIN turn_targets t ON t.id = j.target WHERE j.id = ?").get(made.id) : undefined;

// The skills folder bots' VMs mount, built as the daemon builds it: from the release's share.
const root = guestSkillsRoot(stateDir);
const assembly = new SkillsAssembly({ root, core: BUILTIN_SKILLS, plugins: () => host.guestSkills(), log, trouble: new ProviderHealth() });
assembly.build();
const skills = readdirSync(root).filter((name) => !name.startsWith(".")).sort();
const schedule = readFileSync(join(root, "household-schedule", "SKILL.md"), "utf8");
const roots = Object.fromEntries(host.guestSkills().map((plugin) => [plugin.id, plugin.root]));

// Its local copy, Household's own turned off first (an id that is on is never added over): scanned and previewed.
await host.reconcile({ cron: { enabled: false } });
const installs = new PluginInstalls({ stateDir, host, records: store.plugins, guarded: async () => [] });
const scan = scanPluginFolder(cronCopy);
let copy: { scan: unknown[]; preview?: string; refused?: string };
try { copy = { scan, preview: (await installs.preview(cronCopy, true)).manifest.id }; } catch (error) { copy = { scan, refused: (error as Error).message }; }

// An error thrown inside its own code (its activation, given a lib that throws on use): whose is it, by its frames?
const throwing = new Proxy({}, { get: () => { throw new Error("the lib is gone"); } }) as PluginLib;
const module = await bundled.find((each) => (each.manifest as { household: { id: string } }).household.id === "cron")!.load() as HouseholdPlugin;
let attributed: string | undefined;
try {
  await module.activate!({ storage: {}, kv: {}, turns: { on: () => {} }, lib: throwing } as unknown as PluginContext);
  attributed = "no error";
} catch (error) { attributed = pluginOfStack((error as Error).stack, { stateDir, known: (name) => host.knowsFrame(name) }); }
await host.stopAll();
writeFileSync(reportFile, JSON.stringify({ states, made: !!made, task, admitted, skills, schedule, roots, copy, attributed, lines }));
process.exit(0);
