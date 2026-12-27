import { expect, test } from "bun:test";
import { markerPath, StartMarker } from "../../src/app/plugin-breaker";
import { PluginHost, PortBook, type LegacyGrant } from "../../src/app/plugin-host";
import { LEGACY_GRANTS, type BundledPlugin } from "../../src/app/plugins";
import type { PluginRecord, PluginRecords } from "../../src/infra/plugin-store";
import { tempDir } from "../helpers";

/*
 * The plugins' sections of the bots' instructions, in the order the host hands them over (P5.6, Opus m3): by id, but the
 * one whose section stood first among Household's own before it was a plugin (`LegacyGrant.promptFirst`: Inboxes')
 * before them all, so its move changed no bot's instructions (test/core/prompt-snapshots.test.ts pins them to the file
 * from before P5.6), and no bot restarted for it.
 */

class MemoryRecords implements PluginRecords {
  readonly rows = new Map<string, PluginRecord>();
  list() { return [...this.rows.values()].filter((row) => row.removedAt === undefined); }
  get(id: string) { const row = this.rows.get(id); return row && row.removedAt === undefined ? row : undefined; }
  put(record: Omit<PluginRecord, "removedAt">) { this.rows.set(record.id, { ...record }); }
  markRemoved(id: string, at: number) { const row = this.rows.get(id); if (row) row.removedAt = at; }
}

const plugin = (id: string, title: string): BundledPlugin => ({
  manifest: { name: `household-plugin-${id}`, version: "1.0.0", type: "module", private: true, household: { id, label: title, description: `The ${id} fixture.`, defaultEnabled: true, entry: { daemon: "./daemon.ts" }, grants: ["bot-context"] } },
  load: async () => ({ activate: () => ({ prompt: { title, for: "bot", text: `- ${title}'s line.` } }) }),
});

test("the section that stood first among Household's own comes before every other plugin's; the rest by id", async () => {
  const stateDir = tempDir();
  const legacy: Record<string, LegacyGrant> = { mail: { promptFirst: true } };
  const host = new PluginHost({
    stateDir, version: "0.25.0", bundled: [plugin("alpha", "Alpha"), plugin("mail", "Mail"), plugin("beta", "Beta")], records: new MemoryRecords(), legacy,
    log: { info() {}, warn() {}, error() {} }, redact: (text) => text, reservedIds: () => [], coreNames: () => ({ kinds: [], platforms: [] }), houses: () => [],
    ports: new PortBook(), marker: new StartMarker(markerPath(stateDir)), loader: async () => { throw new Error("no local plugins"); },
  });
  host.discover();
  await host.prepare({});
  await host.activateAll();
  try {
    expect(host.promptSections({ features: {} }).map((section) => section.title)).toEqual(["Mail", "Alpha", "Beta"]);
  } finally { await host.stopAll(); }
  // Household's registry gives it to Inboxes alone: its section where Household's Inbox section stood.
  expect(Object.entries(LEGACY_GRANTS).filter(([, grant]) => grant.promptFirst).map(([id]) => id)).toEqual(["inbox"]);
});
