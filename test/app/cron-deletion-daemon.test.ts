import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";

import { SqliteStore } from "../../src/infra/sqlite-store";
import { waitFor } from "../helpers";
import { CronStore as V0231CronStore } from "../fixtures/cron-upgrade/v0.23.1/cron-store";
import { MessageStatusListeners as V0231Listeners } from "../fixtures/cron-upgrade/v0.23.1/message-status";
import { FAKE_HARNESS, FIXTURE, fixtureDatabase, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * A bot's deletion and its scheduled tasks while the plugin is off (P5.4 review, H1 and H2). The tasks are rows an older
 * Household reads by name (`LegacyGrant.botRows`): the records count them among a deletion's leftovers, whatever the
 * plugin's state, and delete them at the deletion itself, at once, leaving the plugin nothing pending. So a workspace
 * deleted while it is off takes a bot whose only trace is its tasks; and a downgrade after a deletion revives nothing,
 * nor does the upgrade after it purge what the new bot of the name made meanwhile.
 */

const V0231 = join(import.meta.dir, "..", "fixtures", "cron-upgrade", "v0.23.1.db");
const rows = (f: HouseholdFixture, sql: string) => {
  const db = new Database(fixtureDatabase(f.paths.stateDir), { readonly: true });
  try { return db.query(sql).all() as Record<string, unknown>[]; } finally { db.close(); }
};
const takenOver = (f: HouseholdFixture) => f.lines.filter((line) => line.includes("are taken over"));
const deletionsDone = (f: HouseholdFixture) => (JSON.parse(f.read((store) => store.get("deletions.v1")) ?? "[]") as unknown[]).length === 0;

test("a workspace deleted while Scheduled tasks is off takes a bot whose only trace is its tasks (H1): the names made again, on, no old task is taken over", async () => {
  const f = await householdFixture({ database: V0231 });
  f.runtime.output = () => "READY";
  let daemon = await f.start();
  try {
    await waitFor(() => takenOver(f).length === 1, 10_000);
    // The ghost (no workspace configures it, nothing of it but its task) and the bot both have tasks.
    expect(rows(f, "SELECT DISTINCT pet FROM cron_jobs ORDER BY pet").map((row) => row.pet)).toEqual(["ghost", FIXTURE.bot]);
    expect((await f.api("POST", "/api/plugins/cron/disable", {}))!.status).toBe(200);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=delete`))!.status).toBe(200);
    await waitFor(() => deletionsDone(f), 10_000);
    // Every task of the workspace gone, the ghost's too, with their runs and events; nothing left pending.
    expect(rows(f, "SELECT pet FROM cron_jobs")).toEqual([]);
    expect(rows(f, "SELECT id FROM cron_runs")).toEqual([]);
    expect(rows(f, "SELECT id FROM cron_events")).toEqual([]);
    expect(f.read((store) => store.plugins.pendingOf("cron"))).toEqual([]);
    // The workspace and both names made again, then Scheduled tasks on: nothing to take over, no task.
    await daemon.stop();
    await f.config.createHouse(FIXTURE.house);
    for (const name of [FIXTURE.bot, "ghost"]) await f.config.addPet(FIXTURE.house, name, { title: name, agent: FAKE_HARNESS, key: "fake" });
    await f.config.setPlugin("cron", { enabled: true });
    const mark = takenOver(f).length;
    daemon = await f.start();
    await waitFor(() => f.lines.some((line) => line.includes("reconciled: ")), 10_000);
    await Bun.sleep(1500);
    expect(takenOver(f).length).toBe(mark);
    expect(rows(f, "SELECT id FROM cron_jobs")).toEqual([]);
    expect(rows(f, "SELECT id FROM messages WHERE origin = 'cron' AND status = 'received'")).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("disable, delete, the name made again, downgrade, a task made there, upgrade (H2): nothing revived on the older side, and its new task kept and taken over", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  let daemon = await f.start();
  try {
    await waitFor(() => takenOver(f).length === 1, 10_000);
    const tasksAt = `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/plugins/cron/tasks`;
    expect((await f.api("POST", tasksAt, { name: "Old one", body: "The deleted bot's instructions.", cron: "0 7 * * *" }))!.status).toBe(201);
    expect((await f.api("POST", "/api/plugins/cron/disable", {}))!.status).toBe(200);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!.status).toBe(200);
    await waitFor(() => deletionsDone(f), 10_000);
    // Its tasks gone at once with the deletion, the plugin off; no pending purge for the plugin.
    expect(rows(f, `SELECT id FROM cron_jobs WHERE pet = '${FIXTURE.bot}'`)).toEqual([]);
    expect(f.read((store) => store.plugins.pendingOf("cron"))).toEqual([]);
    // Made again under the name.
    await f.config.addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    await daemon.stop();

    // Downgrade: v0.23.1's own scheduled tasks on the database. Nothing of the deleted bot's; the new bot makes a task.
    const db = new Database(fixtureDatabase(f.paths.stateDir));
    const old = new V0231CronStore(db, new V0231Listeners());
    expect(old.view(FIXTURE.house, FIXTURE.bot).jobs).toEqual([]);
    const made = old.create(FIXTURE.house, FIXTURE.bot, { name: "New one", body: "The new bot's own task.", cron: "0 8 * * *" }, Date.now());
    db.close();

    // Upgrade again, the plugin on: the new bot's task kept and taken over; the old one never comes back.
    await f.config.setPlugin("cron", { enabled: true });
    const mark = takenOver(f).length;
    daemon = await f.start();
    await waitFor(() => takenOver(f).length === mark + 1, 10_000);
    const jobs = rows(f, `SELECT id, name, target FROM cron_jobs WHERE pet = '${FIXTURE.bot}'`);
    expect(jobs.map((job) => [job.id, job.name])).toEqual([[made.id, "New one"]]);
    expect(String(jobs[0]!.target)).toMatch(/^tt_/);
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("a deletion cut short before its records were cleared, the name put back, Scheduled tasks on at the next start: the deletion finishes first, the new bot inherits no task and no turn (P5.4 re-review H4)", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  // The fixture's task from before targets, overdue: what a new bot of the name would get if it took it over.
  {
    const db = new Database(fixtureDatabase(f.paths.stateDir));
    db.run("UPDATE cron_jobs SET at = '2026-01-01T09:00:00.000Z'");
    db.close();
  }
  await f.config.setPlugin("cron", { enabled: false });
  let daemon = await f.start();
  const cut = spyOn(SqliteStore.prototype, "forgetBot").mockImplementation(() => { throw new Error("power cut"); });
  try {
    await waitFor(() => f.lines.some((line) => line.includes("reconciled: ")), 10_000);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!.status).toBe(200);
    // Its VM gone, its identity retired, the records' step failed: the deletion is still in force.
    await waitFor(() => (JSON.parse(f.read((store) => store.get("deletions.v1")) ?? "[]") as { phase: string }[]).some((intent) => intent.phase === "purging"), 10_000);
    expect(f.read((store) => store.incarnations.current(FIXTURE.house, FIXTURE.bot))).toBeUndefined();
    await daemon.stop();
    cut.mockRestore();
    // The name put back while Household is stopped, Scheduled tasks turned on: then a start.
    await f.config.addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    await f.config.setPlugin("cron", { enabled: true });
    const mark = f.lines.length;
    daemon = await f.start();
    await waitFor(() => deletionsDone(f), 10_000);
    await waitFor(() => f.lines.slice(mark).some((line) => line.includes("reconciled: ")), 10_000);
    await Bun.sleep(2000);
    expect(f.lines.slice(mark).filter((line) => line.includes("are taken over"))).toEqual([]);
    expect(rows(f, `SELECT id FROM cron_jobs WHERE pet = '${FIXTURE.bot}'`)).toEqual([]);
    expect(rows(f, `SELECT id FROM messages WHERE origin = 'cron' AND pet = '${FIXTURE.bot}'`)).toEqual([]);
  } finally {
    cut.mockRestore();
    await daemon.stop();
  }
}, 60_000);
