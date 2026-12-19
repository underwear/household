import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BOT_ONLY_TOOLS } from "../../src/core/agent-profile";
import { waitFor } from "../helpers";
import { FIXTURE, householdFixture } from "./household-fixture";

/**
 * What `tools/list` answered at df16dc1, before the agent profile, for each kind of caller of the fixture's daemon
 * (all features on, crons, memory, inboxes, WhatsApp): its bot, its sideworker, a scout run, a pet it has not placed,
 * and a sign-in VM's identity. Whole descriptors, as JSON.stringify(…, null, 1) writes them.
 */
const BASELINE = readFileSync(join(import.meta.dir, "fixtures", "tools-list-head.json"), "utf8");

test("each kind of caller gets exactly the tools it got before the agent profile, descriptors and all", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  try {
    await waitFor(() => f.runtime.containers.has(`household.${FIXTURE.house}.${FIXTURE.worker}`), 5000);
    const started = await f.api("POST", `/api/houses/${FIXTURE.house}/scouts/meter/runs`, { task: "Read the meter" });
    expect(started!.status).toBe(201);
    const scout = (started!.body as { id: string }).id;
    await waitFor(() => f.runtime.containers.has(`household.${FIXTURE.house}.${scout}`), 5000);
    const callers = { bot: [FIXTURE.bot, FIXTURE.house], sideworker: [FIXTURE.worker, FIXTURE.house], scout: [scout, FIXTURE.house], unplaced: ["ghost", FIXTURE.house], utility: ["u-test", "household-auth"] } as const;
    const live: Record<string, unknown> = {};
    for (const [kind, [pet, house]] of Object.entries(callers)) live[kind] = (await f.mcp(pet, { method: "tools/list" }, house)).result.tools;
    expect(JSON.stringify(live, null, 1)).toBe(BASELINE);

    // The profile names no tool a bot does not have.
    const bot = (live.bot as { name: string }[]).map((tool) => tool.name);
    expect(BOT_ONLY_TOOLS.filter((name) => !bot.includes(name))).toEqual([]);
    // A hidden tool is refused when called by name, too.
    expect((await f.mcp(FIXTURE.worker, { method: "tools/call", params: { name: "cron_list", arguments: {} } })).error?.code).toBe(-32602);
    expect((await f.mcp(scout, { method: "tools/call", params: { name: "history", arguments: {} } })).error?.code).toBe(-32602);
  } finally {
    await daemon.stop();
  }
}, 20_000);
