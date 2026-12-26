import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";

import { scheduleNext } from "../../src/infra/schedule";
import { waitFor } from "../helpers";
import { FIXTURE, fixtureDatabase, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * Scheduled tasks become a plugin (P5.4, p5-design.md §4.2, §5.2, §5.3): the first start after the upgrade from v0.23.1,
 * in a real daemon. `test/fixtures/cron-upgrade/v0.23.1.db` is a database v0.23.1's own code left (its `SqliteStore` and
 * `CronStore`, at the v0.23.1 tag), workspace `work`, every time in January 2024 (long past):
 * - "Pay the rent", a one-off never fired (Household was down when it fell due);
 * - "Daily review" (`0 9 * * *`) and "Hourly check" (`0 * * * *`), recurring, their next occurrence long past; Hourly's
 *   last run in flight (its message delivered) when Household stopped;
 * - "Water the plants", a one-off fired whose message was still queued (received);
 * - "Morning coffee", a one-off fired and answered; "Old idea", deleted;
 * - "Ghost's chore", of bot `ghost`, which no workspace configures any more.
 * The plugin's steps adopt the tables (every row kept, `target` added); its `turns.afterDrain` takes the tasks of each bot
 * still configured over (a turn target, logged) and starts its scheduler, whose first ticks are the catch-up: each task
 * due fires once, late; nothing runs twice, across a restart too; the ghost's task waits, untouched.
 */

const V0231 = join(import.meta.dir, "..", "fixtures", "cron-upgrade", "v0.23.1.db");

interface Job { id: string; pet: string; name: string; state: string; at: string; cron: string | null; target: string | null; revision: number }
interface Run { job: string; message: number; status: string }

/** The database's tasks, runs, events and the plugin's owner version, read on a connection of their own. */
function read(f: HouseholdFixture) {
  const db = new Database(fixtureDatabase(f.paths.stateDir), { readonly: true });
  try {
    const columns = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('cron_jobs')").all().map((each) => each.name);
    return {
      jobs: db.query<Job, []>(`SELECT id, pet, name, state, at, cron, ${columns.includes("target") ? "target" : "NULL AS target"}, revision FROM cron_jobs ORDER BY id`).all(),
      runs: db.query<Run, []>("SELECT job, message, status FROM cron_runs ORDER BY id").all(),
      events: db.query<{ n: number }, []>("SELECT count(*) AS n FROM cron_events").get()!.n,
      version: db.query<{ version: number }, []>("SELECT version FROM owner_versions WHERE owner = 'cron'").get()?.version,
      messages: db.query<{ text: string }, []>("SELECT text FROM messages WHERE origin = 'cron'").all().map((each) => each.text),
      targets: db.query<{ id: string; plugin: string; bot: string; incarnation: string }, []>("SELECT id, plugin, bot, incarnation FROM turn_targets").all(),
    };
  } finally { db.close(); }
}
const named = (jobs: Job[], name: string) => jobs.find((each) => each.name === name)!;
const runsOf = (state: ReturnType<typeof read>, name: string) => state.runs.filter((run) => run.job === named(state.jobs, name).id);
const takenOver = (f: HouseholdFixture) => f.lines.filter((line) => line.includes("the scheduled tasks of") && line.includes("are taken over"));

test("the first start after the upgrade from v0.23.1 takes every task over, none lost, none run twice; the catch-up fires each one due once, late", async () => {
  const f = await householdFixture({ database: V0231 });
  const before = read(f);
  expect(before.version).toBeUndefined();
  expect(before.jobs.map((each) => `${each.pet} ${each.name} ${each.state}`).sort()).toEqual([
    "ghost Ghost's chore scheduled", "sibling Daily review scheduled", "sibling Hourly check scheduled", "sibling Morning coffee fired",
    "sibling Morning notes scheduled", "sibling Old idea deleted", "sibling Pay the rent scheduled", "sibling Water the plants fired",
  ]);
  expect(before.jobs.every((each) => each.target === null)).toBe(true);
  // The bot's VM slow to start: the scheduler ticks for seconds while the first reload, the bot already placed, has not
  // yet told what was interrupted (M3: a tick then must not judge Hourly's run from before as still running).
  const run = f.runtime.runContainer.bind(f.runtime);
  f.runtime.runContainer = async (spec) => { if (spec.name === `household.${FIXTURE.house}.${FIXTURE.bot}`) await Bun.sleep(3000); return run(spec); };
  let daemon = await f.start();
  try {
    await waitFor(() => takenOver(f).length === 1, 10_000);
    expect(takenOver(f)[0]).toContain(`the scheduled tasks of ${FIXTURE.house}/${FIXTURE.bot} are taken over`);
    // Each task due fires once (the catch-up), once the bot is placed: Pay the rent, Daily review, and Hourly check.
    await waitFor(() => { const now = read(f); return runsOf(now, "Pay the rent").length === 1 && runsOf(now, "Daily review").length === 1; }, 10_000);
    await Bun.sleep(2500);
    const after = read(f);
    expect(after.version).toBe(2);
    // None lost: every task as it was, the scheduled ones of the bot configured with Household's target for it.
    expect(after.jobs.map((each) => each.id)).toEqual(before.jobs.map((each) => each.id));
    const sibling = after.targets.find((each) => each.bot === FIXTURE.bot)!;
    expect(sibling).toMatchObject({ plugin: "cron", incarnation: f.read((store) => store.incarnations.current(FIXTURE.house, FIXTURE.bot)?.id) });
    for (const job of after.jobs) {
      const adopted = before.jobs.find((each) => each.id === job.id)!.state === "scheduled" && job.pet === FIXTURE.bot;
      expect([job.name, job.target]).toEqual([job.name, adopted ? sibling.id : null]);
    }
    // The ghost's task untouched: no target, never fired, still due.
    expect(named(after.jobs, "Ghost's chore")).toEqual(named(before.jobs, "Ghost's chore"));
    // The runs from before kept, each followed to its message; the one queued (Water the plants) never fired again.
    expect(after.runs.slice(0, before.runs.length).map((run) => [run.job, run.message])).toEqual(before.runs.map((run) => [run.job, run.message]));
    expect(runsOf(after, "Water the plants")).toHaveLength(1);
    expect(after.messages.filter((text) => text.includes("Water the plants on the balcony."))).toHaveLength(1);
    expect(runsOf(after, "Morning coffee")).toEqual(runsOf(before, "Morning coffee"));
    // The catch-up: each due task fired once, its frame saying it is late; at most one run of a recurring task unfinished.
    for (const body of ["Remind about the rent.", "Review the queue."]) {
      const fired = after.messages.filter((text) => text.includes(body));
      expect([body, fired.length]).toEqual([body, 1]);
      expect(JSON.parse(fired[0]!.split("\n")[2]!).task.late).toBe(true);
    }
    expect(named(after.jobs, "Pay the rent").state).toBe("fired");
    // Hourly's run in flight across the restart is told interrupted (failed) before any tick may judge it (M3): never
    // replayed, and exactly one catch-up of its later occurrences, late; no occurrence skipped as if it still ran.
    const hourly = runsOf(after, "Hourly check");
    expect(hourly.map((run) => run.status)[0]).toBe("failed");
    expect(hourly).toHaveLength(2);
    expect(after.messages.filter((text) => text.includes("Look at the meters.")).length).toBe(2);
    expect(JSON.parse(after.messages.filter((text) => text.includes("Look at the meters.")).at(-1)!.split("\n")[2]!).task.late).toBe(true);
    // A recurring task's next occurrence is the one its schedule names after it fired, in the household's zone (UTC).
    const daily = named(after.jobs, "Daily review");
    expect(Date.parse(daily.at)).toBeGreaterThan(Date.now());
    expect(daily.at).toBe(scheduleNext("0 9 * * *", "UTC", Date.parse(daily.at) - 86_400_000));
    expect(after.events).toBeGreaterThan(before.events);

    f.runtime.runContainer = run;
    // A restart: nothing taken over again (no task without a target), nothing fired twice.
    await daemon.stop();
    const settled = read(f);
    const mark = f.lines.length;
    daemon = await f.start();
    await waitFor(() => f.lines.slice(mark).some((line) => line.includes("reconciled: ")), 10_000);
    await Bun.sleep(2500);
    const again = read(f);
    expect(takenOver(f)).toHaveLength(1);
    expect(again.runs.length).toBe(settled.runs.length);
    expect(again.messages.length).toBe(settled.messages.length);
    expect(again.jobs.map((each) => [each.id, each.target])).toEqual(settled.jobs.map((each) => [each.id, each.target]));
  } finally {
    await daemon.stop();
  }
}, 60_000);
