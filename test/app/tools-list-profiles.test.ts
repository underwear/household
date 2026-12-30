import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HouseFeatures } from "../../src/core/house-features";
import { waitFor } from "../helpers";
import { FAKE_HARNESS, FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

/**
 * What `tools/list` answers each kind of caller of the fixture's daemon, per workspace feature switch and per caller
 * state: its bot, its sideworker, a scout run (when scouts are on), a name it never placed; a bot revoked, disabled
 * or whose harness is gone. Each list as its tool names, in order, and the SHA-256 of its whole descriptors as
 * `tools/list` answers them, so a change in content or order shows.
 *
 * Pinned at the commit before the tool providers (C2), and unchanged by them. `PIN_TOOLS=1 bun test <this file>` writes
 * the file again from what the daemon answers now: only for a change that means to change a list.
 */
const SNAPSHOT = join(import.meta.dir, "fixtures", "tools-list-profiles.json");
type Tools = { name: string }[];
type Listed = Record<string, { names: string[]; sha256: string }>;
const pinned = JSON.parse(readFileSync(SNAPSHOT, "utf8")) as Record<string, Listed>;

const WORKER_VM = `household.${FIXTURE.house}.${FIXTURE.worker}`;
/**
 * The fixture's own switches: scouts, sideworkers, inboxes and previews on, HTTP channels off (their default; the HTTP
 * channel plugin's switch, kept from before it was a plugin).
 */
const FIXTURE_FEATURES: HouseFeatures & { preview: boolean; inboxes: boolean; httpChannels: boolean } = { scouts: true, sideworkers: true, inboxes: true, preview: true, httpChannels: false };
const featuresOf = (features: Record<string, boolean>) => ({ features, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });

/** The lists of the callers the scenario has, its daemon started on the fixture as `prepare` left it. */
async function listed(prepare: (f: HouseholdFixture) => Promise<void>, before: (f: HouseholdFixture) => Promise<void> = async () => {}): Promise<Listed> {
  const f = await householdFixture();
  await before(f);
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  try {
    const harness = f.agents.has(FAKE_HARNESS);
    if (harness) await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    const features = (await f.config.load()).houses.find((house) => house.name === FIXTURE.house)!.features ?? {};
    if (harness && features.sideworkers !== false) await waitFor(() => f.runtime.containers.has(WORKER_VM), 5000);
    const callers: Record<string, string> = { bot: FIXTURE.bot, sideworker: FIXTURE.worker, unplaced: "ghost" };
    if (harness && features.scouts) {
      const answer = await f.api("POST", `/api/houses/${FIXTURE.house}/scout-runs`, { task: "Read the meter", network: ["meter.example.com"] });
      expect(answer!.status).toBe(201);
      const scout = (answer!.body as { id: string }).id;
      await waitFor(() => f.runtime.containers.has(`household.${FIXTURE.house}.${scout}`), 5000);
      callers.scout = scout;
    }
    await prepare(f);
    const lists: Listed = {};
    for (const [kind, pet] of Object.entries(callers)) {
      const tools = (await f.mcp(pet, { method: "tools/list" })).result.tools as Tools;
      lists[kind] = { names: tools.map((tool) => tool.name), sha256: createHash("sha256").update(JSON.stringify(tools)).digest("hex") };
    }
    return lists;
  } finally {
    await daemon.stop();
  }
}

const switched = (changes: Partial<typeof FIXTURE_FEATURES>) => async (f: HouseholdFixture) => { await f.config.setHouseFeatures(FIXTURE.house, featuresOf({ ...FIXTURE_FEATURES, ...changes }), Object.keys(FIXTURE_FEATURES)); };
const scenarios: Record<string, { before?: (f: HouseholdFixture) => Promise<void>; prepare?: (f: HouseholdFixture) => Promise<void> }> = {
  "fixture features": {},
  "scouts off": { before: switched({ scouts: false }) },
  "preview off": { before: switched({ preview: false }) },
  "sideworkers off": { before: switched({ sideworkers: false }) },
  "inboxes off": { before: switched({ inboxes: false }) },
  "http channels on": { before: switched({ httpChannels: true }) },
  "every feature off": { before: switched({ scouts: false, preview: false, sideworkers: false, inboxes: false, httpChannels: false }) },
  // Memory's switch (its plugin's) off in the workspace: the bot and its sideworker alike lose memory_* (M3).
  "memory off": { before: async (f) => { await f.config.setHouseFeatures(FIXTURE.house, { features: { ...FIXTURE_FEATURES, memory: false }, preview: featuresOf(FIXTURE_FEATURES).preview }, [...Object.keys(FIXTURE_FEATURES), "memory"]); } },
  // The memory plugin itself off: the same.
  "memory plugin off": { before: async (f) => { await f.config.setPlugin("memory", { enabled: false }); } },
  // Scheduled tasks' switch (its plugin's) off in the workspace: the bot loses cron_* (a bot's only: no one else had them).
  "scheduled tasks off": { before: async (f) => { await f.config.setHouseFeatures(FIXTURE.house, { features: { ...FIXTURE_FEATURES, cron: false }, preview: featuresOf(FIXTURE_FEATURES).preview }, [...Object.keys(FIXTURE_FEATURES), "cron"]); } },
  // The scheduled tasks plugin itself off: the same.
  "scheduled tasks plugin off": { before: async (f) => { await f.config.setPlugin("cron", { enabled: false }); } },
  // The HTTP previews plugin off: the bot and its sideworker alike lose preview_* (its switch on in the fixture); the rest as ever.
  "preview plugin off": { before: async (f) => { await f.config.setPlugin("preview", { enabled: false }); } },
  "bot revoked": { prepare: async (f) => { f.revocations.revoke([{ house: FIXTURE.house, pet: FIXTURE.bot }]); } },
  "bot disabled": { prepare: async (f) => { await f.config.updatePet(FIXTURE.house, FIXTURE.bot, { enabled: false }); await f.reload(); } },
  "harness gone": { before: async (f) => { f.agents.delete(FAKE_HARNESS); } },
};

const now: Record<string, Listed> = {};
for (const [name, { before, prepare }] of Object.entries(scenarios)) {
  test(`tools/list per caller: ${name}`, async () => {
    now[name] = await listed(prepare ?? (async () => {}), before);
    expect(now[name]).toEqual(pinned[name]!);
  }, 30_000);
}
afterAll(() => { if (process.env.PIN_TOOLS === "1") writeFileSync(SNAPSHOT, `${JSON.stringify(now, null, 2)}\n`); });

test("the snapshot names no scenario this file does not run", () => {
  expect(Object.keys(pinned).sort()).toEqual(Object.keys(scenarios).sort());
});
