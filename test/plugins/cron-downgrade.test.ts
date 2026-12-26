import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";

import { tempDir } from "../helpers";
import { CronStore as V0231CronStore } from "../fixtures/cron-upgrade/v0.23.1/cron-store";
import { MessageStatusListeners as V0231Listeners } from "../fixtures/cron-upgrade/v0.23.1/message-status";
import { cronKit, HOUSE, tasksAt } from "./cron-kit";

/*
 * A downgrade to v0.23.1 after scheduled tasks became a plugin (p5-design.md §5.8): the tables never moved (the plugin's
 * step 1 adopts them in place; step 2 adds a column, `target`), so v0.23.1's own scheduled tasks (`CronStore`, copied
 * verbatim from the v0.23.1 tag into test/fixtures/cron-upgrade/v0.23.1) read and fire them again, by name: the column
 * and the plugin's owner version ignored, a task queued by the plugin still `received` for v0.23.1's delivery. Upgraded
 * again: the plugin's steps stamped already, and a task v0.23.1 made meanwhile (no target) taken over as it comes on.
 */

const ONCE = { name: "Check build", body: "Inspect yesterday's build.", at: "2026-11-05T12:01:00" };
const DAILY = { name: "Morning", body: "Review the queue.", cron: "0 9 * * *" };

test("v0.23.1's scheduled tasks run over the plugin's data: tasks there, fired by name, the target ignored; upgraded again, its new task taken over", async () => {
  const path = join(tempDir(), "household.db");
  const kit = cronKit({ path });
  await kit.start();
  const once = JSON.parse(await kit.call("cron_create", "a", ONCE));
  const daily = JSON.parse(await kit.call("cron_create", "b", DAILY));
  // The one-off fires: its turn queued (received), not yet delivered when Household stops.
  kit.tick(60_000);
  const queued = kit.admitted[0]!.message;
  await kit.host.stopAll();
  kit.store.close();

  // v0.23.1 on the same database: its own store, its in-transaction listener, its own reads and writes.
  const db = new Database(path);
  const statuses = new V0231Listeners();
  const old = new V0231CronStore(db, statuses);
  const view = old.view(HOUSE, "b");
  expect(view.jobs.map((job) => [job.id, job.name, job.cron, job.state])).toEqual([[daily.id, DAILY.name, DAILY.cron, "scheduled"]]);
  // Its answers (`SELECT *`, its tools' and routes') carry the column it does not know: the opaque target id, or null
  // for a task it made itself (review m3; said in docs/plugins.md). No tool of it takes that id as anything.
  expect((view.jobs[0] as unknown as { target: string | null }).target).toMatch(/^tt_/);
  expect(old.view(HOUSE, "a").runs.map((run) => [run.job, run.message, run.status])).toEqual([[once.id, queued.id, "received"]]);
  // The turn the plugin queued is still received: v0.23.1's delivery restores and delivers it as its own.
  expect(db.query<{ status: string; origin: string }, [number]>("SELECT status, origin FROM messages WHERE id = ?").get(queued.id)).toEqual({ status: "received", origin: "cron" });
  // Its tasks fire, by name: the daily task due, its message written by v0.23.1 (INSERT INTO messages, its columns named).
  const due = Date.parse(daily.at) + 1000;
  const fired = old.due(due);
  expect(fired.map((job) => job.id)).toEqual([daily.id]);
  const message = old.fire(fired[0]!, due)!;
  expect(message.text).toContain(DAILY.body);
  expect(old.view(HOUSE, "b").runs.map((run) => [run.message, run.status])).toEqual([[message.id, "received"]]);
  // A task v0.23.1 makes names its columns: no target.
  const made = old.create(HOUSE, "b", { name: "Evening", body: "Close the day.", cron: "0 18 * * *" }, due);
  expect(db.query<{ target: string | null }, [string]>("SELECT target FROM cron_jobs WHERE id = ?").get(made.id)).toEqual({ target: null });
  // The plugin's own data and the turn targets are not v0.23.1's: left as they are.
  expect(db.query<{ version: number }, []>("SELECT version FROM owner_versions WHERE owner = 'cron'").get()).toEqual({ version: 2 });
  db.close();

  // Upgraded again: nothing to migrate; the task v0.23.1 made is taken over, the ones from before keep their target.
  const again = cronKit({ path });
  again.clock.now = due;
  await again.start();
  expect(again.store.pluginStorage(() => "aside").version("cron")).toBe(2);
  expect(again.lines.filter((line) => line.includes("are taken over"))).toEqual([`info plugin Scheduled tasks: the scheduled tasks of ${HOUSE}/b are taken over (a turn target issued)`]);
  const rows = (again.store as unknown as { db: Database }).db.query<{ id: string; target: string | null }, []>("SELECT id, target FROM cron_jobs WHERE pet = 'b' ORDER BY created").all();
  expect(new Set(rows.map((row) => row.target)).size).toBe(1);
  expect(rows[0]!.target).toMatch(/^tt_/);
  expect((await again.api("GET", tasksAt("b"))).body.jobs.map((job: { name: string }) => job.name).sort()).toEqual(["Evening", "Morning"]);
  // The daily task v0.23.1 fired keeps its run, which follows its message as the plugin's own.
  again.store.setStatus(message.id, "answered");
  expect((await again.api("GET", tasksAt("b"))).body.runs[0]).toMatchObject({ message: message.id, status: "answered" });
});

for (const how of ["turned off", "Household stopping"] as const) {
  test(`a run whose message ended unheard is brought in line as the plugin is ${how}: v0.23.1 then fires the next two deadlines, none skipped (P5.4 review M7)`, async () => {
    const path = join(tempDir(), "household.db");
    const kit = cronKit({ path });
    await kit.start();
    await kit.call("cron_create", "a", { name: "Poll", body: "Look at the queue.", cron: "* * * * *" });
    kit.tick(90_000);
    const turn = kit.admitted[0]!.message;
    kit.store.setStatus(turn.id, "delivered");
    // Its message ends without the run hearing it (a listener that failed, say): the run still says delivered.
    (kit.store as unknown as { db: Database }).db.run("UPDATE messages SET status = 'answered' WHERE id = ?", [turn.id]);
    const runStatus = () => (kit.store as unknown as { db: Database }).db.query<{ status: string }, [number]>("SELECT status FROM cron_runs WHERE message = ?").get(turn.id)!.status;
    expect(runStatus()).toBe("delivered");
    if (how === "turned off") await kit.set(false);
    else await kit.host.stopAll();
    expect(runStatus()).toBe("answered");
    await kit.host.stopAll();
    kit.store.close();
    // v0.23.1 on the database: each deadline fires (its active-run check finds nothing running).
    const db = new Database(path);
    const old = new V0231CronStore(db, new V0231Listeners());
    const fired: number[] = [];
    for (const at of [Date.parse("2026-11-05T12:03:30Z"), Date.parse("2026-11-05T12:04:30Z")]) {
      for (const job of old.due(at)) {
        const message = old.fire(job, at);
        if (message) { fired.push(message.id); db.run("UPDATE messages SET status = 'answered' WHERE id = ?", [message.id]); db.run("UPDATE cron_runs SET status = 'answered' WHERE message = ?", [message.id]); }
      }
    }
    expect(fired).toHaveLength(2);
    expect(old.view(HOUSE, "a").events.filter((event) => event.kind === "skipped")).toEqual([]);
    db.close();
  });
}
