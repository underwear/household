import { expect, test } from "bun:test";

import type { AgentAdapter } from "../../src/core/agent";
import { callControl } from "../../src/infra/control-socket";
import { doctor } from "../../src/app/doctor";
import type { StatusReport } from "../../src/app/daemon";
import { join } from "node:path";
import { waitFor } from "../helpers";
import { FAKE_HARNESS, FIXTURE, fakeHarness, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * Scheduled tasks as the bundled plugin in a running Household (P5.4; the P5.3a review's gate row, p5-design.md §3.4
 * Holds, §4.2 Off, §9 "Holds as a mask"): its origin held before any plugin activates and released once the plugin is on
 * (after its afterDrain), before the first reload makes the mailboxes, so a task's turn queued before the start is
 * delivered; turned off, a task's turn waits held (masked, never rejected) while the bot answers other messages, even
 * once the bot is idle; turned on again, the held turn goes once. (The catch-up of tasks that fell due while it was off:
 * test/plugins/cron-lifecycle.test.ts; across Household's own downtime and the upgrade: cron-upgrade-daemon.test.ts.)
 */

const VM = `household.${FIXTURE.house}.${FIXTURE.bot}`;
const sent = (f: HouseholdFixture, text: string) => f.runtime.execs.filter((exec) => exec.startsWith(`${VM}: fake-send `) && exec.includes(text)).length;
const TASK = { id: "job-daemon", name: "Water the plants", body: "Water the plants on the balcony.", scheduled: "2026-11-05T12:01:00.000Z", repeat: null, timezone: "UTC", now: Date.parse("2026-11-05T12:01:00.000Z") };
const tasksAt = `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/plugins/cron/tasks`;

/** The fixture with a harness that says when its bot is idle (`idle.now`, the test's): what a scheduled turn waits for. */
async function fixture(database?: string) {
  const f = await householdFixture(database ? { database } : {});
  f.runtime.output = () => "READY";
  const idle = { now: false };
  const harness: AgentAdapter = { ...fakeHarness(), isIdle: async () => idle.now };
  f.agents.set(FAKE_HARNESS, harness);
  return { f, idle };
}
/** The bot ends its turn (its reply). */
const reply = (f: HouseholdFixture, text: string) => f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "reply", arguments: { text } } });
const statusOf = (f: HouseholdFixture, id: number) => f.read((store) => (store as unknown as { db: { query(sql: string): { get(id: number): { status: string } | null } } }).db.query("SELECT status FROM messages WHERE id = ?").get(id)?.status);

test("the plugin on at the start: its origin's turn queued before the start is delivered, once", async () => {
  const { f, idle } = await fixture();
  // Behind the fixture's own message (queued before the start too): a scheduled turn waits for the bot to be idle.
  const turn = f.read((store) => store.turns.schedule("cron", FIXTURE.house, FIXTURE.bot, TASK));
  const daemon = await f.start();
  try {
    await waitFor(() => sent(f, "queued before the start") >= 1 && f.lines.some((line) => line.includes(`bot ${FIXTURE.house}/${FIXTURE.bot}: message delivered`)), 10_000);
    await reply(f, "Done.");
    idle.now = true;
    await waitFor(() => sent(f, TASK.body) === 1, 10_000);
    await Bun.sleep(300);
    expect(sent(f, TASK.body)).toBe(1);
    expect(f.lines.some((line) => line.includes("from before the restart") && line.includes("held"))).toBe(false);
    expect(statusOf(f, turn.id)).not.toBe("received");
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("off, then on: a task's queued turn is held while the bot answers other messages, nothing new can be made; on again, the held turn goes once", async () => {
  const { f, idle } = await fixture();
  const turn = f.read((store) => store.turns.schedule("cron", FIXTURE.house, FIXTURE.bot, TASK));
  const daemon = await f.start();
  try {
    await waitFor(() => sent(f, "queued before the start") >= 1 && f.lines.some((line) => line.includes(`bot ${FIXTURE.house}/${FIXTURE.bot}: message delivered`)), 10_000);
    // Turned off while the bot is busy: the queued turn is held (masked in its mailbox), kept received.
    expect((await f.api("POST", "/api/plugins/cron/disable", {}))!.status).toBe(200);
    // A task due in a second, made while it is off: refused (the owner's API says it is off, the tasks kept).
    expect((await f.api("POST", tasksAt, { name: "Probe", body: "Count the meters.", at: new Date(Date.now() + 60_000).toISOString().slice(0, 16) }))!.status).toBe(409);
    await reply(f, "Done.");
    // Another message goes, within one turn, though the held turn was queued before it.
    await callControl(f.paths.socket, "/send", { house: FIXTURE.house, pet: FIXTURE.bot, text: "a chat message while it is off" });
    await waitFor(() => sent(f, "a chat message while it is off") === 1, 10_000);
    await reply(f, "Answered.");
    // Idle now, the held turn first in its queue: still nothing of it goes (masked), and it stays received.
    idle.now = true;
    await Bun.sleep(1500);
    expect(sent(f, TASK.body)).toBe(0);
    expect(statusOf(f, turn.id)).toBe("received");
    // On again: released after its afterDrain; the held turn goes, once.
    expect((await f.api("POST", "/api/plugins/cron/enable", {}))!.status).toBe(200);
    await waitFor(() => sent(f, TASK.body) === 1, 10_000);
    await Bun.sleep(500);
    expect(sent(f, TASK.body)).toBe(1);
    expect(statusOf(f, turn.id)).not.toBe("rejected");
  } finally {
    await daemon.stop();
  }
}, 40_000);

test("the workspace's Scheduled tasks switch off: a task due meanwhile waits unfired (the owner still sees it); on again, it fires once", async () => {
  const { f } = await fixture();
  const daemon = await f.start();
  const features = { scouts: true, sideworkers: true, inboxes: true, preview: true };
  const preview = { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" };
  const job = () => f.read((store) => (store as unknown as { db: { query(sql: string): { get(): { state: string } | null } } }).db.query("SELECT state FROM cron_jobs WHERE name = 'Probe'").get()?.state);
  try {
    await waitFor(() => f.lines.some((line) => line.includes("reconciled: ")), 10_000);
    expect((await f.api("PUT", `/api/houses/${FIXTURE.house}/features`, { features: { ...features, cron: false }, preview }))!.status).toBe(200);
    // Made by the owner (its route works with the switch off), due in a second.
    const at = new Date(Date.now() + 1000).toISOString().slice(0, 19);
    expect((await f.api("POST", tasksAt, { name: "Probe", body: "Count the meters.", at }))!.status).toBe(201);
    await Bun.sleep(3000);
    expect(job()).toBe("scheduled");
    expect((await f.api("GET", tasksAt))!.body).toMatchObject({ jobs: expect.arrayContaining([expect.objectContaining({ name: "Probe", state: "scheduled" })]) });
    expect((await f.api("PUT", `/api/houses/${FIXTURE.house}/features`, { features: { ...features, cron: true }, preview }))!.status).toBe(200);
    await waitFor(() => job() === "fired", 10_000);
    await Bun.sleep(1500);
    const fired = f.read((store) => (store as unknown as { db: { query(sql: string): { get(): { n: number } } } }).db.query("SELECT count(*) AS n FROM messages WHERE origin = 'cron' AND text LIKE '%Count the meters.%'").get().n);
    expect(fired).toBe(1);
  } finally {
    await daemon.stop();
  }
}, 40_000);

test("a bot put back in household.yaml gets its tasks from before targets at that reload, the plugin never turned off and on (P5.4 review M4)", async () => {
  const { f } = await fixture(join(import.meta.dir, "..", "fixtures", "cron-upgrade", "v0.23.1.db"));
  const daemon = await f.start();
  const ghost = () => f.read((store) => (store as unknown as { db: { query(sql: string): { get(): { target: string | null; state: string } } } }).db.query("SELECT target, state FROM cron_jobs WHERE pet = 'ghost'").get());
  try {
    await waitFor(() => f.lines.some((line) => line.includes(`the scheduled tasks of ${FIXTURE.house}/${FIXTURE.bot} are taken over`)), 10_000);
    await Bun.sleep(1500);
    expect(ghost().target).toBeNull();
    // Said once that it waits for a bot to take it over.
    expect(f.lines.filter((line) => line.includes("waits: no bot ghost with scheduled tasks is configured"))).toHaveLength(1);
    // The ghost put back (by hand in household.yaml), a reload.
    await f.config.addPet(FIXTURE.house, "ghost", { title: "Ghost", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => f.lines.some((line) => line.includes(`the scheduled tasks of ${FIXTURE.house}/ghost are taken over`)), 10_000);
    expect(String(ghost().target)).toMatch(/^tt_/);
    // And its overdue task's catch-up fires, once.
    await waitFor(() => f.read((store) => (store as unknown as { db: { query(sql: string): { get(): { n: number } } } }).db.query("SELECT count(*) AS n FROM messages WHERE origin = 'cron' AND pet = 'ghost'").get().n) === 1, 10_000);
  } finally {
    await daemon.stop();
  }
}, 40_000);

test("a sideworker's path is no bot's for scheduled tasks, by the plugin's paths and the old ones; memory's still answers it as its parent's (P5.4 review M5)", async () => {
  const { f } = await fixture();
  const daemon = await f.start();
  try {
    await waitFor(() => f.lines.some((line) => line.includes("reconciled: ")), 10_000);
    const worker = `/api/houses/${FIXTURE.house}/pets/${FIXTURE.worker}`;
    for (const path of [`${worker}/plugins/cron/tasks`, `${worker}/crons`]) {
      expect((await f.api("GET", path))!.status).toBe(404);
      expect((await f.api("POST", path, { name: "Probe", body: "Count the meters.", cron: "0 9 * * *" }))!.status).toBe(404);
    }
    expect((await f.api("GET", `${worker}/plugins/memory/entries`))!.status).toBe(200);
    expect((await f.api("GET", tasksAt))!.status).toBe(200);
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("Scheduled tasks off with unfinished runs in its records: status and house doctor say to turn it on before going back to an older release (P5.4 re-review M7)", async () => {
  const { f } = await fixture(join(import.meta.dir, "..", "fixtures", "cron-upgrade", "v0.23.1.db"));
  const daemon = await f.start();
  const said = async () => (await callControl<StatusReport>(f.paths.socket, "/status"))!.downgrade ?? [];
  const healthy = async () => ({ ok: true, stdout: "", stderr: "" });
  const warned = async () => (await doctor({ paths: f.paths, config: f.config, agents: f.agents, run: healthy, msb: healthy })).filter(({ text }) => text.includes("before going back to an older release"));
  try {
    await waitFor(() => f.lines.some((line) => line.includes("reconciled: ")), 10_000);
    // On: nothing to say (its runs follow their messages).
    expect(await said()).toEqual([]);
    expect((await f.api("POST", "/api/plugins/cron/disable", {}))!.status).toBe(200);
    const lines = await said();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^plugin Scheduled tasks is off with \d+ unfinished runs? in its records: turn Scheduled tasks on before going back to an older release/);
    expect((await warned()).map(({ ok, warning }) => [ok, warning])).toEqual([[true, true]]);
    expect((await f.api("POST", "/api/plugins/cron/enable", {}))!.status).toBe(200);
    expect(await said()).toEqual([]);
  } finally {
    await daemon.stop();
  }
}, 40_000);
