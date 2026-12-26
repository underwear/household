import { expect, test } from "bun:test";

import { LEGACY_GRANTS, type BundledPlugin } from "../../src/app/plugins";
import type { PluginContext } from "../../src/core/plugin";
import { waitFor } from "../helpers";
import { FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * A plugin that owns a message origin in a running Household (P5.3a's review, a P5.3b gate row; p5-design.md §3.4 Holds
 * step 8, N2): every registry origin is held before any plugin activates and before any mailbox exists; one whose plugin
 * comes on (its drain, its `turns.afterDrain`) is released before the first reload makes the mailboxes, which start
 * unmasked; one whose plugin fails stays held (its mailbox starts masked) while everything else goes. (Delivering the
 * released turn itself waits for an idle harness, which the fixture's fake does not report: `Delivery`'s own tests.)
 */

const VM = `household.${FIXTURE.house}.${FIXTURE.bot}`;
const TASK = { id: "job-daemon", name: "Water the plants", body: "Water the plants on the balcony.", scheduled: "2026-11-05T12:01:00.000Z", repeat: null, timezone: "UTC", now: Date.parse("2026-11-05T12:01:00.000Z") };
const sent = (f: HouseholdFixture) => f.runtime.execs.filter((exec) => exec.startsWith(`${VM}: fake-send `));

/** A bundled plugin `tasks` owning origin `cron` (Household's registry, as a test gives it), its afterDrain seen. */
function tasks(fail: boolean) {
  const seen: { afterDrain?: { timezone: string } } = {};
  const plugin: BundledPlugin = {
    manifest: {
      name: "household-plugin-tasks", version: "1.0.0", type: "module", engines: { household: ">=0.0.0" },
      household: { id: "tasks", label: "Tasks", description: "Owns the scheduled turns.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true, grants: ["bot-turns"] },
    },
    load: async () => ({
      activate: (ctx: PluginContext) => {
        if (fail) throw new Error("its scheduler can't start");
        return { turns: { afterDrain: () => { seen.afterDrain = { timezone: ctx.household.timezone() }; } } };
      },
    }),
  };
  return { plugin, seen };
}
const legacy = { ...LEGACY_GRANTS, tasks: { grants: ["bot-turns" as const], origins: ["cron"] } };

/** The mailbox's line as the first reload makes it: its queue from before, and how much of it is held (masked). */
const restored = (f: HouseholdFixture) => f.lines.find((line) => line.includes(`bot ${FIXTURE.house}/${FIXTURE.bot}: `) && line.includes("from before the restart"));

for (const fail of [false, true]) {
  test(fail ? "its plugin failing at the start: the mailbox starts masked, the origin's turn stays held and stored, the bot's other message goes" : "its plugin on at the start: released after its afterDrain and before any mailbox exists, so the mailbox starts unmasked", async () => {
    const f = await householdFixture();
    const turn = f.read((store) => {
      // The fixture's own message stays queued (ahead of the turn) only where it shows the bot is delivered to meanwhile.
      if (!fail) for (const message of store.unfinished(FIXTURE.house, FIXTURE.bot)) store.setStatus(message.id, "answered");
      return store.turns.schedule("cron", FIXTURE.house, FIXTURE.bot, TASK);
    });
    const { plugin, seen } = tasks(fail);
    const daemon = await f.start({ plugins: { bundled: [plugin], legacy } });
    try {
      await waitFor(() => restored(f) !== undefined, 10_000);
      if (!fail) {
        expect(seen.afterDrain).toEqual({ timezone: "UTC" });
        expect(restored(f)).toEndWith(`bot ${FIXTURE.house}/${FIXTURE.bot}: 1 queued message(s) from before the restart`);
      } else {
        expect(restored(f)).toEndWith(`bot ${FIXTURE.house}/${FIXTURE.bot}: 2 queued message(s) from before the restart (1 held)`);
        await waitFor(() => sent(f).some((exec) => exec.includes("queued before the start")), 10_000);
        await Bun.sleep(300);
        expect(sent(f).some((exec) => exec.includes(TASK.body))).toBe(false);
        expect(f.read((store) => store.unfinished(FIXTURE.house, FIXTURE.bot).find((message) => message.id === turn.id)?.status)).toBe("received");
      }
    } finally {
      await daemon.stop();
    }
  }, 30_000);
}

test("at the start, before the first reload places anyone: afterDrain adopts for a configured bot with rows from before, which waits (review M2)", async () => {
  const f = await householdFixture();
  const { Database } = await import("bun:sqlite");
  const { join } = await import("node:path");
  const db = new Database(join(f.paths.stateDir, "household.db"));
  db.run("CREATE TABLE p_tasks__jobs (house TEXT, pet TEXT, target TEXT, state TEXT)");
  db.run("INSERT INTO p_tasks__jobs VALUES (?, ?, NULL, 'scheduled'), ('work', 'ghost', NULL, 'scheduled')", [FIXTURE.house, FIXTURE.bot]);
  db.close();
  // The household's zone as household.yaml has it: what the plugins see before the first reload applies it.
  const { readFileSync, writeFileSync } = await import("node:fs");
  writeFileSync(f.paths.configFile, `timezone: Europe/Madrid\n${readFileSync(f.paths.configFile, "utf8")}`);
  const seen: { adopted?: string; ready?: string; ghost?: string; timezone?: string } = {};
  const plugin: BundledPlugin = {
    manifest: { name: "household-plugin-tasks", version: "1.0.0", type: "module", engines: { household: ">=0.0.0" },
      household: { id: "tasks", label: "Tasks", description: "Owns the scheduled turns.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true, grants: ["bot-turns"] } },
    load: async () => ({ activate: (ctx: PluginContext) => ({ turns: { afterDrain: () => {
      const target = ctx.turns!.adopt(FIXTURE.house, FIXTURE.bot);
      seen.adopted = target?.id;
      seen.ready = target ? ctx.turns!.ready(target) : undefined;
      seen.ghost = ctx.turns!.adopt(FIXTURE.house, "ghost")?.id ?? "none";
      seen.timezone = ctx.household.timezone();
    } } }) }),
  };
  const adopting = { ...LEGACY_GRANTS, tasks: { grants: ["bot-turns" as const], origins: ["cron"], adoptFrom: { table: "p_tasks__jobs", house: "house", bot: "pet", target: "target" } } };
  const daemon = await f.start({ plugins: { bundled: [plugin], legacy: adopting } });
  try {
    await waitFor(() => seen.adopted !== undefined || seen.ghost !== undefined, 10_000);
    expect(seen.adopted).toMatch(/^tt_/);
    // Not placed yet (and its origin still held): it waits; it is not gone. A name no workspace configures gets none.
    expect([seen.ready, seen.ghost, seen.timezone]).toEqual(["waiting", "none", "Europe/Madrid"]);
    const live = f.read((store) => store.incarnations.current(FIXTURE.house, FIXTURE.bot)?.id);
    expect(f.read((store) => store.turnTargets.get(seen.adopted!))).toMatchObject({ plugin: "tasks", bot: FIXTURE.bot, incarnation: live });
  } finally {
    await daemon.stop();
  }
}, 30_000);
