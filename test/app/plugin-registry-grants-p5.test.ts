import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { House } from "../../src/core/household";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook, pluginsDir, type LegacyGrant, type PluginHostDeps } from "../../src/app/plugin-host";
import { PluginInstalls } from "../../src/app/plugin-installs";
import { loadLocalPlugin } from "../../src/app/plugin-loader";
import type { BundledPlugin } from "../../src/app/plugins";
import { digestPluginFolder } from "../../src/infra/plugin-sources";
import type { PluginRecord, PluginRecords } from "../../src/infra/plugin-store";
import { tempDir } from "../helpers";

/*
 * P5.1's registry grants and the feature-name id exception through the host (p5-design.md §3.0, §3.2, D17, M2, n5):
 * `bot-turns`, `inbox-delivery` and `owner-requests` come from Household's registry only (`LegacyGrant.grants`), for the
 * bundled plugin of the id or a local one added over it with `--override`; with them the origins an id owns
 * (`originsOf`). A feature's name is the id only of the plugin the registry gives that feature to.
 */

const VERSION = "0.21.3";

const manifest = (id: string, household: Record<string, unknown> = {}) => ({
  name: `household-plugin-${id}`, version: "1.0.0", type: "module", private: true, engines: { household: ">=0.21.0 <0.22.0" },
  household: { id, label: id.charAt(0).toUpperCase() + id.slice(1), description: `The ${id} fixture.`, entry: { daemon: "./daemon.ts" }, grants: ["bot-tools"], ...household },
});

class MemoryRecords implements PluginRecords {
  readonly rows = new Map<string, PluginRecord>();
  list() { return [...this.rows.values()].filter((row) => row.removedAt === undefined); }
  get(id: string) { const row = this.rows.get(id); return row && row.removedAt === undefined ? row : undefined; }
  put(record: Omit<PluginRecord, "removedAt">) { this.rows.set(record.id, { ...record }); }
  markRemoved(id: string, at: number) { const row = this.rows.get(id); if (row) row.removedAt = at; }
}

interface Options { bundled?: BundledPlugin[]; legacy?: Record<string, LegacyGrant>; featureNames?: string[]; records?: MemoryRecords; stateDir?: string; holds?: PluginHostDeps["holds"] }

function setup(options: Options = {}) {
  const stateDir = options.stateDir ?? tempDir();
  const records = options.records ?? new MemoryRecords();
  const host = new PluginHost({
    stateDir, version: VERSION, bundled: options.bundled ?? [], records, ...(options.legacy ? { legacy: options.legacy } : {}),
    log: { info() {}, warn() {}, error() {} },
    redact: (text) => text,
    reservedIds: () => [],
    ...(options.featureNames ? { featureNames: () => options.featureNames! } : {}),
    ...(options.holds ? { holds: options.holds } : {}),
    coreNames: () => ({ kinds: [], platforms: [] }),
    houses: () => [{ name: "work", pets: [{ name: "sibling", title: "Sibling" }], features: {} } as unknown as House],
    ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: loadLocalPlugin,
    timeouts: { describe: 500, activate: 500, deactivate: 500, inFlight: 200 },
  });
  return { host, records, stateDir };
}

async function start(host: PluginHost, sections: Record<string, unknown>) {
  host.discover();
  await host.prepare(sections);
  await host.activateAll();
}
const on = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { enabled: true }]));
const view = (host: PluginHost, id: string) => host.list().find((each) => each.id === id)!;
const bundled = (id: string, module: Record<string, unknown>, household: Record<string, unknown> = {}): BundledPlugin => ({ manifest: manifest(id, household), load: async () => module });

/** A local plugin added as `house plugin add` leaves it: its copy in the state dir and its record. */
function addLocal(stateDir: string, records: MemoryRecords, id: string, daemon: string, household: Record<string, unknown> = {}, override = false): void {
  const folder = join(pluginsDir(stateDir), id);
  for (const [path, text] of Object.entries({ "package.json": JSON.stringify(manifest(id, household)), "daemon.ts": daemon })) { mkdirSync(dirname(join(folder, path)), { recursive: true }); writeFileSync(join(folder, path), text); }
  records.put({ id, version: "1.0.0", digest: digestPluginFolder(folder), grants: [], override, addedAt: 1 });
}

describe("registry grants (D17, M2, n5)", () => {
  const legacy: Record<string, LegacyGrant> = {
    tasks: { grants: ["bot-turns"], origins: ["cron"] },
    feeds: { grants: ["inbox-delivery"], origins: ["inbox"] },
    shows: { grants: ["owner-requests"], ownerRequests: ["preview"] },
  };
  const REFUSED = (grant: string) => `it asks for the grant ${grant}, which Household doesn't open to other plugins yet`;
  const asking = { tasks: { grants: ["bot-tools", "bot-turns"] }, feeds: { grants: ["bot-tools", "inbox-delivery"] }, shows: { grants: ["bot-tools", "owner-requests"], ownerRequests: ["preview"] } } as const;
  const QUIET = "export const activate = () => undefined;\n";

  test("bundled plugins of the ids get them; a local plugin asking for one is refused at load, unless it is an --override of the bundled id; its origins likewise", async () => {
    const stateDir = tempDir();
    const records = new MemoryRecords();
    // Local plugins of other ids, and of the registry's ids with no bundled plugin to override: refused at load.
    addLocal(stateDir, records, "squat", QUIET, asking.tasks);
    addLocal(stateDir, records, "feeds", QUIET, asking.feeds);
    addLocal(stateDir, records, "shows", QUIET, asking.shows, true);
    // A local override of the bundled tasks: accepted with its grant.
    addLocal(stateDir, records, "tasks", QUIET, asking.tasks, true);
    const { host } = setup({ stateDir, records, legacy, bundled: [bundled("tasks", { activate: () => undefined }, asking.tasks)] });
    await start(host, on("squat", "feeds", "shows", "tasks"));
    expect(view(host, "squat")).toMatchObject({ state: "failed", reason: REFUSED("bot-turns") });
    expect(view(host, "feeds")).toMatchObject({ state: "failed", reason: REFUSED("inbox-delivery") });
    expect(view(host, "shows")).toMatchObject({ state: "failed", reason: REFUSED("owner-requests") });
    expect(view(host, "tasks")).toMatchObject({ state: "active", source: "local", override: true });
    expect(view(host, "tasks").grants.map((each) => each.grant)).toEqual(["bot-tools", "bot-turns"]);
    expect([host.originsOf("tasks"), host.originsOf("feeds"), host.originsOf("squat"), host.originsOf("nobody")]).toEqual([["cron"], [], [], []]);

    // The bundled plugins themselves: each with its grant and origin; one asking for another id's grant is refused.
    const second = setup({ legacy, bundled: [bundled("tasks", { activate: () => undefined }, asking.tasks), bundled("feeds", { activate: () => undefined }, asking.feeds), bundled("shows", { activate: () => undefined }, { grants: ["owner-requests"], ownerRequests: ["folder"] }), bundled("other", { activate: () => undefined }, asking.tasks)] });
    await start(second.host, on("tasks", "feeds", "shows", "other"));
    expect(view(second.host, "tasks").state).toBe("active");
    expect(view(second.host, "feeds").state).toBe("active");
    expect(view(second.host, "shows")).toMatchObject({ state: "failed", reason: "its manifest: household.ownerRequests: folder is not a kind Household's registry gives this plugin" });
    expect(view(second.host, "other")).toMatchObject({ state: "failed", reason: `its manifest: ${REFUSED("bot-turns")}` });
    expect([second.host.originsOf("tasks"), second.host.originsOf("feeds"), second.host.originsOf("other")]).toEqual([["cron"], ["inbox"], []]);
  });

  test("refused at add with the words; accepted at add as an --override of the bundled id", async () => {
    const stateDir = tempDir();
    const records = new MemoryRecords();
    const { host } = setup({ stateDir, records, legacy, bundled: [bundled("tasks", { activate: () => undefined }, asking.tasks)] });
    host.discover();
    const installs = new PluginInstalls({ stateDir, host, records: records as never, guarded: async () => [] });
    const source = (id: string, household: Record<string, unknown>) => {
      const root = join(tempDir(), "src");
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "package.json"), JSON.stringify(manifest(id, household)));
      writeFileSync(join(root, "daemon.ts"), QUIET);
      return root;
    };
    await expect(installs.preview(source("squat", asking.tasks))).rejects.toThrow(REFUSED("bot-turns"));
    await expect(installs.preview(source("feeds", asking.feeds), true)).rejects.toThrow(REFUSED("inbox-delivery"));
    // The bundled id itself, added without --override: no registry grant either (and it would be refused for the id).
    await expect(installs.preview(source("tasks", asking.tasks))).rejects.toThrow(REFUSED("bot-turns"));
    const preview = await installs.preview(source("tasks", asking.tasks), true);
    expect(preview.grants).toEqual([{ grant: "bot-tools", words: "adds tools to bots" }, { grant: "bot-turns", words: "starts turns of bots on a schedule" }]);
  });
});

describe("a feature's name as a plugin's id (§3.2)", () => {
  test("refused but for the id the registry gives that feature to", async () => {
    const stateDir = tempDir();
    const records = new MemoryRecords();
    addLocal(stateDir, records, "inboxes", QUIET_MODULE, { grants: [] });
    const { host } = setup({ stateDir, records, featureNames: ["preview", "inboxes"], legacy: { preview: { features: ["preview"] } }, bundled: [bundled("preview", { activate: () => undefined })] });
    await start(host, on("preview", "inboxes"));
    expect(view(host, "preview").state).toBe("active");
    expect(view(host, "inboxes")).toMatchObject({ state: "failed", reason: "the id inboxes is reserved for Household" });
  });
});

const QUIET_MODULE = "export const activate = () => undefined;\n";

describe("a switch the registry keeps for a plugin's tools (§3.2)", () => {
  const legacy: Record<string, LegacyGrant> = { feeds: { toolSwitch: "inboxes" } };
  const ownSwitch = { provides: { switch: { label: "Feeds", description: "Reads feeds.", default: true } } };
  const REFUSED = "its tools are turned on and off by the switch inboxes, which Household's registry keeps for it: it can't have a switch of its own (provides.switch)";
  const QUIET = "export const activate = () => undefined;\n";

  test("a plugin of the id with a switch of its own is refused at load: bundled, or a local --override of it; without one it loads", async () => {
    const stateDir = tempDir();
    const records = new MemoryRecords();
    addLocal(stateDir, records, "feeds", QUIET, ownSwitch, true);
    const { host } = setup({ stateDir, records, legacy, bundled: [bundled("feeds", { activate: () => undefined })] });
    await start(host, on("feeds"));
    expect(view(host, "feeds")).toMatchObject({ state: "failed", source: "local", reason: REFUSED });

    const second = setup({ legacy, bundled: [bundled("feeds", { activate: () => undefined }, ownSwitch)] });
    await start(second.host, on("feeds"));
    expect(view(second.host, "feeds")).toMatchObject({ state: "failed", reason: `its manifest: ${REFUSED}` });

    const third = setup({ legacy, bundled: [bundled("feeds", { activate: () => undefined })] });
    await start(third.host, on("feeds"));
    expect(view(third.host, "feeds").state).toBe("active");
  });

  test("refused at add as an --override; a local plugin of another id keeps its own switch", async () => {
    const stateDir = tempDir();
    const records = new MemoryRecords();
    const { host } = setup({ stateDir, records, legacy, bundled: [bundled("feeds", { activate: () => undefined })] });
    host.discover();
    const installs = new PluginInstalls({ stateDir, host, records: records as never, guarded: async () => [] });
    const source = (id: string, household: Record<string, unknown>) => {
      const root = join(tempDir(), "src");
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "package.json"), JSON.stringify(manifest(id, household)));
      writeFileSync(join(root, "daemon.ts"), QUIET);
      return root;
    };
    await expect(installs.preview(source("feeds", ownSwitch), true)).rejects.toThrow(REFUSED);
    expect((await installs.preview(source("diary", ownSwitch))).manifest.id).toBe("diary");
  });
});

describe("an --override record whose id no plugin of Household's own has any more", () => {
  const QUIET = "export const activate = () => undefined;\n";
  const TOOLS = "export const activate = () => ({ tools: { tools: () => [{ name: 'feeds_keep', description: 'x', inputSchema: { type: 'object' }, call: async () => 'kept' }] } });\n";
  const legacy: Record<string, LegacyGrant> = { tasks: { origins: ["cron"] }, feeds: { features: ["feedsOn"], toolSwitch: "inboxes", origins: ["inbox"] } };

  test("gets no origins, no kept switches and no switch gating its tools; added over a bundled plugin of the id, it gets them", async () => {
    const stateDir = tempDir();
    const records = new MemoryRecords();
    addLocal(stateDir, records, "tasks", QUIET, {}, true);
    addLocal(stateDir, records, "feeds", TOOLS, { provides: { switch: { label: "Feeds", description: "Reads feeds.", default: true } } }, true);
    addLocal(stateDir, records, "lister", QUIET, { provides: { features: ["feedsOn"] } }, true);
    const { host } = setup({ stateDir, records, legacy: { ...legacy, lister: { features: ["feedsOn"] } } });
    await start(host, on("tasks", "feeds"));
    expect(view(host, "tasks").state).toBe("active");
    expect([host.originsOf("tasks"), host.originsOf("feeds")]).toEqual([[], []]);
    // Its own switch is taken (no kept one refuses it), and gates its tools: never the registry's.
    expect(view(host, "feeds").state).toBe("active");
    expect(host.toolProviders().map((provider): string | undefined => provider.feature)).toEqual(["feeds"]);
    expect(view(host, "lister")).toMatchObject({ state: "failed", reason: "the feature feedsOn is not one this plugin may bring (only its own switch, provides.switch)" });

    // The same records over bundled plugins of those ids: the registry's part is theirs.
    const second = setup({ stateDir, records, legacy: { ...legacy, lister: { features: ["feedsOn"] } }, bundled: [bundled("tasks", { activate: () => undefined }), bundled("lister", { activate: () => undefined })] });
    await start(second.host, {});
    expect(second.host.originsOf("tasks")).toEqual(["cron"]);
    expect(view(second.host, "lister").state).toBe("disabled");
  });
});

describe("holds of the origins plugins own (P5.3a, p5-design.md §3.4)", () => {
  const legacy: Record<string, LegacyGrant> = { tasks: { grants: ["bot-turns"], origins: ["cron"] }, feeds: { grants: ["inbox-delivery"], origins: ["inbox"] } };
  const recorder = () => {
    const told: string[] = [];
    return { told, holds: { hold: (origin: string) => { told.push(`hold ${origin}`); }, release: (origin: string) => { told.push(`release ${origin}`); } } };
  };

  test("held at the start for every origin of the registry; released as its plugin is on; held again as it is turned off or fails", async () => {
    const { told, holds } = recorder();
    const { host } = setup({ legacy, holds, bundled: [
      bundled("tasks", { activate: () => undefined }, { grants: ["bot-tools", "bot-turns"] }),
      bundled("feeds", { activate: () => { throw new Error("broken"); } }, { grants: ["bot-tools", "inbox-delivery"] }),
    ] });
    host.discover();
    await host.prepare(on("tasks", "feeds"));
    host.holdOwnedOrigins();
    expect(told).toEqual(["hold cron", "hold inbox"]);
    await host.activateAll();
    // In id order: feeds fails (its origin stays held), tasks is on (its origin released).
    expect(told.slice(2)).toEqual(["hold inbox", "release cron"]);
    expect([view(host, "feeds").state, view(host, "tasks").state]).toEqual(["failed", "active"]);
    told.length = 0;
    await host.reconcile(on("feeds"));
    expect(told).toEqual(["hold cron"]);
    told.length = 0;
    await host.finishing("tasks"); // its finish runs outside the reload (p6-design.md §4.7): on again once it is over
    await host.reconcile(on("tasks", "feeds"));
    expect(told).toEqual(["release cron"]);
  });

  test("a registry plugin that exports only describe (no activate) has its origin released as it is on", async () => {
    const { told, holds } = recorder();
    const { host } = setup({ legacy, holds, bundled: [bundled("tasks", { describe: () => ({}) }, { grants: ["bot-tools", "bot-turns"] })] });
    host.discover();
    await host.prepare(on("tasks"));
    host.holdOwnedOrigins();
    await host.activateAll();
    expect(view(host, "tasks").state).not.toBe("failed");
    expect(told).toEqual(["hold cron", "hold inbox", "release cron"]);
  });

  test("with no plugin there to own them, every origin of the registry stays held", async () => {
    const { told, holds } = recorder();
    const { host } = setup({ legacy, holds });
    host.discover();
    await host.prepare({});
    host.holdOwnedOrigins();
    await host.activateAll();
    expect(told).toEqual(["hold cron", "hold inbox"]);
  });
});
