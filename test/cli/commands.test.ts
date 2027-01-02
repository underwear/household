import { afterEach, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ApiCall } from "../../src/app/daemon";
import { runMore } from "../../src/cli/commands";
import { runInboxes } from "../../src/cli/inboxes";
import { metricGap, storageRows, type MetricSample } from "../../src/core/metrics";
import { serveControl } from "../../src/infra/control-socket";
import { resolvePaths, type Paths } from "../../src/infra/paths";
import { tempDir } from "../helpers";
import { householdFixture } from "../app/household-fixture";
import { MetricsStore } from "../../src/infra/metrics-store";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

/** A daemon whose `/api` answers from `answers` (by "METHOD path") and records every call. */
async function daemon(answers: Record<string, { status?: number; body: unknown }> = {}) {
  const dir = tempDir();
  const paths = { socket: join(dir, "household.sock"), eventLog: join(dir, "events.jsonl") } as Paths;
  const calls: ApiCall[] = [];
  const control = await serveControl(paths.socket, {
    "/api": async (body) => {
      const call = body as ApiCall;
      calls.push(call);
      const answer = answers[`${call.method} ${call.path}`] ?? { body: { ok: true } };
      return { status: answer.status ?? 200, body: answer.body };
    },
  });
  stops.push(control.stop);
  const said: string[] = [];
  const log = spyOn(console, "log").mockImplementation((text: string) => void said.push(text));
  stops.push(async () => log.mockRestore());
  return { paths, calls, said, dir };
}

test("workspace budget --cpus: the memory read with it kept, over the budget as read (its revision sent): one changed since is refused by the daemon, in its words", async () => {
  const budget = { total: { cpus: 8, memoryMiB: 8192 }, reserved: { cpus: 0, memoryMiB: 0 }, helpers: { cpus: 0, memoryMiB: 0 }, available: { cpus: 8, memoryMiB: 8192 }, revision: "0123456789abcdef" };
  const { paths, calls } = await daemon({ "GET /api/houses/work/resources": { body: budget } });
  await runMore(paths, "workspace", ["budget", "work"], { cpus: "4" });
  expect(calls[1]).toEqual({ method: "PUT", path: "/api/houses/work/resources", body: { cpus: 4, memoryMiB: 8192, revision: "0123456789abcdef" } });
  const stale = await daemon({ "GET /api/houses/work/resources": { body: budget }, "PUT /api/houses/work/resources": { status: 409, body: { error: "The budget of workspace 'work' changed since you looked" } } });
  await expect(runMore(stale.paths, "workspace", ["budget", "work"], { cpus: "4" })).rejects.toThrow("The budget of workspace 'work' changed since you looked");
});

test("inbox show prints its revision with the fields set takes; set gives back the revision in the file (refused by the daemon once the inbox changed since); add drops one copied in", async () => {
  const inbox = { name: "feed", title: "Feed", channel: "100200300", pets: ["sibling"], source: { kind: "rss", url: "https://feeds.example.com/rss" }, enabled: true, intervalSeconds: 300 };
  const { paths, calls, said, dir } = await daemon({ "GET /api/houses/work/inboxes": { body: [{ inbox, target: null, urlHidden: false, credentials: {}, status: {}, revision: "0123456789abcdef" }] }, "PUT /api/houses/work/inboxes/feed": { body: {} }, "POST /api/houses/work/inboxes": { body: {} } });
  await runInboxes(paths, "inbox", ["show", "work", "feed"]);
  const shown = JSON.parse(said.join("\n"));
  expect(shown).toMatchObject({ name: "feed", bots: ["sibling"], revision: "0123456789abcdef" });
  const file = join(dir, "feed.json");
  writeFileSync(file, JSON.stringify({ ...shown, bots: [] }));
  await runInboxes(paths, "inbox", ["set", "work", "feed", file]);
  expect(calls.at(-1)).toMatchObject({ method: "PUT", path: "/api/houses/work/inboxes/feed", body: { name: "feed", pets: [], revision: "0123456789abcdef" } });
  writeFileSync(file, JSON.stringify({ ...shown, name: "feed-2" }));
  await runInboxes(paths, "inbox", ["add", "work", file]);
  const added = calls.find((call) => call.method === "POST")!;
  expect(added.body).toMatchObject({ name: "feed-2" });
  expect(added.body).not.toHaveProperty("revision");
});

test("pet restart, disable and enable go to the web API's routes: the agent saves its work first unless --now, said only while its harness runs", async () => {
  const { paths, calls, said } = await daemon({ "GET /api/houses/work/pets/sibling/harness": { body: { running: true } } });
  expect(await runMore(paths, "bot", ["restart", "work", "sibling"], { now: true })).toBe(true);
  expect(await runMore(paths, "pet", ["disable", "work", "sibling"], {})).toBe(true);
  expect(await runMore(paths, "pet", ["enable", "work", "sibling"], {})).toBe(true);
  expect(calls).toEqual([
    { method: "POST", path: "/api/houses/work/pets/sibling/environment/restart", body: { mode: "now" } },
    { method: "GET", path: "/api/houses/work/pets/sibling/harness" },
    { method: "POST", path: "/api/houses/work/pets/sibling/disable", body: { mode: "notify" } },
    { method: "PATCH", path: "/api/houses/work/pets/sibling", body: { enabled: true } },
  ]);
  expect(said.filter((line) => line.includes("save its work"))).toEqual(["asking the harness to save its work (up to three minutes)…"]);
});

test("pet restart and disable with a daemon that can't say whether the harness runs (an older one, or one failing to look): said as before, and they go on", async () => {
  for (const status of [404, 500]) {
    const { paths, calls, said } = await daemon({ "GET /api/houses/work/pets/sibling/harness": { status, body: { error: "not here" } } });
    expect(await runMore(paths, "bot", ["restart", "work", "sibling"], {})).toBe(true);
    expect(await runMore(paths, "pet", ["disable", "work", "sibling"], {})).toBe(true);
    expect(calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual(["/api/houses/work/pets/sibling/environment/restart", "/api/houses/work/pets/sibling/disable"]);
    expect(said.filter((line) => line.includes("save its work"))).toEqual(["asking the harness to save its work (up to three minutes)…", "asking the harness to save its work (up to three minutes)…"]);
  }
});

test("environment scripts and instructions from a file; an empty script removes it", async () => {
  const { paths, calls, dir } = await daemon({ "GET /api/houses/work/pets/sibling/instructions": { body: { content: "old", revision: "r1", path: "AGENTS.md" } } });
  const script = join(dir, "setup.sh");
  writeFileSync(script, "#!/bin/sh\necho hi\n");
  await runMore(paths, "pet", ["env", "set", "work", "sibling", "setup", script], {});
  writeFileSync(script, "  \n");
  await runMore(paths, "pet", ["env", "set", "work", "sibling", "on-start", script], {});
  await runMore(paths, "pet", ["instructions", "set", "work", "sibling", join(dir, "setup.sh")], {});
  expect(calls).toEqual([
    { method: "PATCH", path: "/api/houses/work/pets/sibling/environment", body: { setup: "#!/bin/sh\necho hi\n" } },
    { method: "PATCH", path: "/api/houses/work/pets/sibling/environment", body: { onStart: null } },
    { method: "GET", path: "/api/houses/work/pets/sibling/instructions" },
    { method: "PUT", path: "/api/houses/work/pets/sibling/instructions", body: { content: "  \n", revision: "r1" } }, // its revision: a newer save is not overwritten
  ]);
});

test("tasks are changed and removed at their current revision; the API's errors are the command's", async () => {
  const job = { id: "j1", name: "Digest", body: "Summarize", at: "2026-11-07T08:00:00.000Z", localAt: "2026-11-07T09:00", cron: "0 9 * * *", revision: 4, state: "scheduled" };
  const { paths, calls } = await daemon({
    "GET /api/houses/work/pets/sibling/plugins/cron/tasks": { body: { timezone: "Europe/Madrid", jobs: [job], runs: [] } },
    "PUT /api/timezone": { status: 400, body: { error: "Expected an IANA timezone" } },
  });
  await runMore(paths, "pet", ["tasks", "set", "work", "sibling", "j1"], { text: "Summarize the day" });
  await runMore(paths, "pet", ["tasks", "rm", "work", "sibling", "j1"], {});
  expect(calls.filter((call) => call.method !== "GET")).toEqual([
    { method: "PUT", path: "/api/houses/work/pets/sibling/plugins/cron/tasks/j1", body: { name: "Digest", body: "Summarize the day", cron: "0 9 * * *", revision: 4 } },
    { method: "DELETE", path: "/api/houses/work/pets/sibling/plugins/cron/tasks/j1", body: { revision: 4 } },
  ]);
  await expect(runMore(paths, "timezone", ["Mars/Base"], {})).rejects.toThrow("Expected an IANA timezone");
  await expect(runMore(paths, "pet", ["tasks", "rm", "work", "sibling", "nope"], {})).rejects.toThrow("no task 'nope'");
});

test("a new memory entry is written at revision 0, a known one at its own: through the memory plugin's paths", async () => {
  const at = "/api/houses/work/pets/sibling/plugins/memory/entries";
  const { paths, calls } = await daemon({
    [`GET ${at}/new`]: { status: 404, body: { error: "memory entry not found" } },
    [`GET ${at}/core`]: { body: { key: "core", value: "old", revision: 3 } },
  });
  await runMore(paths, "pet", ["memory", "set", "work", "sibling", "new"], { value: "hello" });
  await runMore(paths, "pet", ["memory", "set", "work", "sibling", "core"], { value: "newer" });
  await runMore(paths, "pet", ["memory", "rm", "work", "sibling", "core"], {});
  expect(calls.filter((call) => call.method !== "GET")).toEqual([
    { method: "PUT", path: at, body: { key: "new", value: "hello", revision: 0 } },
    { method: "PUT", path: at, body: { key: "core", value: "newer", revision: 3 } },
    { method: "DELETE", path: at, body: { key: "core", revision: 3 } },
  ]);
});

test("the memory plugin off: `house bot memory` says so, and that the memory is kept", async () => {
  const off = "plugin Memory is off: the bots' memory is kept; turn it on first (Settings → Plugins, or `house plugin enable memory`)";
  const { paths } = await daemon({ "GET /api/houses/work/pets/sibling/plugins/memory/entries?": { status: 409, body: { error: off } } });
  await expect(runMore(paths, "pet", ["memory", "work", "sibling"], {})).rejects.toThrow(off);
});

test("without a daemon the API commands say so; other words are not theirs", async () => {
  const paths = { socket: join(tempDir(), "none.sock"), eventLog: join(tempDir(), "events.jsonl") } as Paths;
  await expect(runMore(paths, "pet", ["restart", "work", "sibling"], {})).rejects.toThrow("daemon not running");
  expect(await runMore(paths, "pet", ["dance", "work", "sibling"], {})).toBe(false);
  expect(await runMore(paths, "fly", [], {})).toBe(false);
});

test("pet logs print the text as read, byte for byte; house logs -n 0 prints no lines", async () => {
  const { paths, said, dir } = await daemon({
    "GET /api/houses/work/pets/sibling/logs?source=docker&lines=2": { body: { source: "docker", text: "one\ntwo", cursor: "7:7", missing: false } },
  });
  const written: string[] = [];
  const write = spyOn(process.stdout, "write").mockImplementation((text) => {
    written.push(String(text));
    return true;
  });
  stops.push(async () => write.mockRestore());
  await runMore(paths, "pet", ["logs", "work", "sibling"], { source: "docker", lines: "2" });
  expect(written).toEqual(["one\ntwo", "\n"]); // a last line without its newline gets one at the end, no blank lines
  writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ ts: "2026-11-06T16:22:31.000Z", type: "daemon", level: "info", message: "ready" })}\n`);
  await runMore(paths, "logs", [], { lines: "0" });
  await runMore(paths, "logs", [], { lines: "1" });
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("ready");
});

test("workspace commands use the existing API routes", async () => {
  const { paths, calls, said } = await daemon({ "GET /api/houses/work/source-accounts": { body: { house: "work", revision: "r 1", consent: "c1", sources: [], unknown: [] } } });
  expect(await runMore(paths, "workspace", ["delete", "work"], { "delete-files": true })).toBe(true);
  // Bound to the workspace as its accounts' list read it (its revision).
  expect(calls).toEqual([{ method: "GET", path: "/api/houses/work/source-accounts" }, { method: "DELETE", path: "/api/houses/work?files=delete&revision=r%201" }]);
  expect(said).toEqual(["workspace 'work' deleted"]);
});

test("M13/m10: a workspace deletion that removed some of its accounts and then stopped: its words say what was done (once); only what is left is warned beside them", async () => {
  const outcome = { removed: [{ source: "github-app", account: "7" }], failed: { source: "github-app", account: "8", why: "GitHub could not be reached" }, broken: ["gh"], left: { sources: [{ source: "github-app", label: "GitHub App", plugin: "github-app", accounts: [{ id: "8", account: "b" }] }], unknown: [] } };
  const { paths } = await daemon({
    "GET /api/houses/work/source-accounts": { body: { house: "work", revision: "r1", consent: "c1", sources: [{ source: "github-app", label: "GitHub App", plugin: "github-app", accounts: [{ id: "7", account: "a" }, { id: "8", account: "b" }] }], unknown: [] } },
    "DELETE /api/houses/work?files=keep&revision=r1&accounts=remove&consent=c1": { status: 409, body: { error: "removed github-app 7; …; workspace work was not deleted", outcome } },
  });
  const warned: string[] = [];
  const spy = spyOn(console, "warn").mockImplementation((text: string) => void warned.push(text));
  stops.push(async () => spy.mockRestore());
  await expect(runMore(paths, "workspace", ["delete", "work"], { "keep-files": true, "remove-accounts": true })).rejects.toThrow("workspace work was not deleted");
  expect(warned).toEqual(["left: GitHub App: account 8"]);
});

test("house bot show: the home by its host size, age and estimated room, never a total; the disks used of their size", () => {
  const GiB = 1024 ** 3, at = Date.UTC(2026, 0, 1, 12, 0), now = at + 2 * 3_600_000;
  const sample: MetricSample = { ...metricGap(at, "unavailable"), status: "ok",
    disks: { system: { total: 4 * GiB, used: GiB, available: 3 * GiB }, docker: { total: 20 * GiB, used: 2 * GiB, available: 18 * GiB } }, home: { left: 3 * GiB },
    storage: { home: { bytes: 12 * GiB, partial: true, at }, homeFree: 100 * GiB, system: { bytes: 1.5 * GiB, size: 4 * GiB }, docker: null, free: [{ free: 100 * GiB, holds: ["homes", "system"] }, { free: 50 * GiB, holds: ["docker"] }] } };
  const rows = Object.fromEntries(storageRows(sample, now));
  expect(rows.home).toMatch(/^at least 12\.00 GiB on the host \(measured \d+ \w+\D{1,4}\d\d:\d\d, 2 h ago\), room for about 3\.00 GiB more until its next restart \(estimate\)$/);
  expect(rows.disks).toBe("system disk 1.00 GiB of 4.00 GiB (1.50 GiB on the host)  Docker 2.00 GiB of 20.00 GiB");
  expect(Object.fromEntries(storageRows({ ...sample, root: "memory" }, now)).disks).toBe("system (in memory) 1.00 GiB of 4.00 GiB  Docker 2.00 GiB of 20.00 GiB");
  expect(rows["host free"]).toBe("100.00 GiB free for homes and system disks; 50.00 GiB for Docker disks");
  // Small sizes stay visible; a stopped bot shows what it takes on the host; a home too large to walk says so.
  const stopped: MetricSample = { ...metricGap(now, "stopped"), storage: { home: null, homeTooLarge: now - 600_000, homeFree: null, system: { bytes: 300 * 1024 ** 2, size: 4 * GiB }, docker: { bytes: 512, size: null }, free: null } };
  expect(Object.fromEntries(storageRows(stopped, now))).toEqual({ home: "too large to measure in 60 s (tried 10 min ago)", disks: "system disk 300 MiB on the host (a 4.00 GiB disk)  Docker 512 B on the host" });
  // From a runtime that cannot read the host: the disks as the VM sees them, and the room alone.
  expect(storageRows({ ...sample, storage: undefined }, now)).toEqual([["home", "room for about 3.00 GiB more until its next restart (estimate)"], ["disks", "system 1.00 GiB of 4.00 GiB  Docker 2.00 GiB of 20.00 GiB"]]);
});

test("house bot show, over the daemon's API, shows only the bot's own figures: never a sample of the agent that had its name before", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  const said: string[] = [];
  const log = spyOn(console, "log").mockImplementation((text: string) => void said.push(text));
  try {
    const store = new MetricsStore(join(f.paths.stateDir, "metrics.db"));
    const at = Date.now() + 30_000; // newer than any sample the daemon takes meanwhile
    const sample = (placement: string, bytes: number): MetricSample => ({ ...metricGap(at, "stopped"), storage: { home: { bytes, partial: false, at }, system: null, docker: null, free: null }, placement, vm: null });
    // The last sample under `sibling` is a closed sideworker's: the bot's rows say nothing of it.
    store.put("work", "sibling", sample("sideworker/other", 7 * 1024 ** 3));
    await runMore(f.paths, "pet", ["show", "work", "sibling"], {});
    expect(said.find((line) => line.startsWith("now"))).toBe("now         no sample");
    expect(said.some((line) => line.startsWith("home") || line.includes("7.00 GiB"))).toBe(false);
    // Its own sample is shown.
    said.length = 0;
    store.put("work", "sibling", { ...sample("bot", 3 * 1024 ** 3), at: at + 1 });
    await runMore(f.paths, "pet", ["show", "work", "sibling"], {});
    expect(said.find((line) => line.startsWith("home"))).toStartWith("home        3.00 GiB on the host (measured ");
    store.close();
  } finally {
    log.mockRestore();
    await daemon.stop();
  }
}, 20_000);

test("house bot show says the room left in the home only of the VM's current boot; after a restart, that it is not measured yet", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  let boot: string | null = "boot_a";
  Object.assign(f.runtime, { runtimeBootId: async () => boot });
  const daemon = await f.start();
  const said: string[] = [];
  const log = spyOn(console, "log").mockImplementation((text: string) => void said.push(text));
  try {
    const store = new MetricsStore(join(f.paths.stateDir, "metrics.db"));
    const at = Date.now() + 30_000;
    store.put("work", "sibling", { ...metricGap(at, "unavailable"), status: "ok", home: { left: 3 * 1024 ** 3 }, boot: "boot_a", placement: "bot", vm: null,
      storage: { home: { bytes: 1024 ** 3, partial: false, at }, system: null, docker: null, free: null } });
    const home = async () => { said.length = 0; await runMore(f.paths, "pet", ["show", "work", "sibling"], {}); return said.find((line) => line.startsWith("home")); };
    expect(await home()).toEndWith("room for about 3.00 GiB more until its next restart (estimate)");
    boot = "boot_b"; // restarted: a fresh allowance
    expect(await home()).toEndWith("), room not measured since the last start");
    boot = null; // cannot be told: not called a restart
    expect(await home()).toEndWith("), current room unknown (can't verify the VM's start)");
    store.close();
  } finally {
    log.mockRestore();
    await daemon.stop();
  }
}, 20_000);

test("a task's recent runs are in the timezone their header names", async () => {
  const { paths, said } = await daemon({
    "GET /api/houses/work/pets/sibling/plugins/cron/tasks": { body: { timezone: "Europe/Madrid", jobs: [], runs: [{ id: 1, job: "j1", name: "Digest", body: "", scheduled: "2026-12-19T00:04:00.000Z", queued: "2026-12-19T00:04:00.450Z", message: 3, status: "answered", started: null, delivered: null, error: null, outcome: { label: "Done", tone: "idle" } }, { id: 2, job: "j1", name: "Digest", body: "", scheduled: "2026-12-18T00:04:00.000Z", queued: "2026-12-18T00:04:00.450Z", message: 2, status: "answered", started: null, delivered: null, error: "household.reply failed", outcome: { label: "Done, a step failed", tone: "danger" } }] } },
  });
  await runMore(paths, "bot", ["tasks", "work", "sibling"], {});
  expect(said).toEqual(["no scheduled tasks", "\nrecent runs (Europe/Madrid):", "  2026-12-19 01:04  Done                 Digest", "  2026-12-18 01:04  Done, a step failed  Digest  (household.reply failed)"]);
});

test("tasks of a workspace with Scheduled tasks switched off: said first (Opus minor 2)", async () => {
  const { paths, said } = await daemon({
    "GET /api/houses/work/pets/sibling/plugins/cron/tasks": { body: { timezone: "UTC", paused: "switch", jobs: [], runs: [] } },
  });
  await runMore(paths, "bot", ["tasks", "work", "sibling"], {});
  expect(said).toEqual(["Scheduled tasks are off in workspace work: these tasks wait, and each one due fires once, late, when it is on again (house features work cron=on)", "no scheduled tasks"]);
});

test("house channel chats: the groups a channel's bot sees, from the daemon's one route, the list ended once printed", async () => {
  const at = "/api/houses/work/chat-watches";
  const { paths, calls, said } = await daemon({
    [`POST ${at}`]: { status: 201, body: { id: "w1", bot: "@family_bot" } },
    [`GET ${at}/w1`]: { body: { status: "live", chats: [{ id: "-1001", title: "Work ⟨U+202E⟩", type: "group with topics", at: 2, byOwner: true }, { id: "-42", title: "Family", type: "group", at: 1, byOwner: false }] } },
  });
  expect(await runMore(paths, "channel", ["chats", "work", "100200300"], {})).toBe(true);
  expect(calls).toEqual([
    { method: "POST", path: at, body: { channel: "100200300" } },
    { method: "GET", path: `${at}/w1` },
    { method: "DELETE", path: `${at}/w1` },
  ]);
  expect(said).toEqual(["the groups @family_bot has seen while its channels run:", "-1001  group with topics  Work ⟨U+202E⟩  (added by an owner)", "-42  group  Family  (added by someone else)"]);
});

test("house channel chats for a new bot's token: watched, each group printed once as it is found, until the watch ends; a failure is the command's", async () => {
  const at = "/api/houses/work/chat-watches";
  const reads = [
    { status: "watching", chats: [] },
    { status: "watching", chats: [{ id: "-42", title: "Family", type: "group", at: 1, byOwner: true }] },
    { status: "ended", chats: [{ id: "-42", title: "Family", type: "group", at: 1, byOwner: true }, { id: "-7", title: "Club", type: "supergroup", at: 2, byOwner: false }], note: "nobody looked at it for a while" },
  ];
  const answers: Record<string, { status?: number; body: unknown }> = { [`POST ${at}`]: { status: 201, body: { id: "w2", bot: "@new_bot" } } };
  Object.defineProperty(answers, `GET ${at}/w2`, { enumerable: true, get: () => ({ body: reads.length > 1 ? reads.shift() : reads[0] }) });
  const { paths, calls, said } = await daemon(answers);
  const asked: string[] = [];
  // The token is read as a secret (hidden on a terminal, or piped in), never taken from the command line.
  const secret = async (what: string) => (asked.push(what), "4242:token");
  expect(await runMore(paths, "channel", ["chats", "work"], { kind: "telegram-plain-group" }, secret)).toBe(true);
  expect(asked).toEqual(["Bot token"]);
  expect(calls[0]).toEqual({ method: "POST", path: at, body: { kind: "telegram-plain-group", token: "4242:token" } });
  expect(calls.at(-1)).toEqual({ method: "DELETE", path: `${at}/w2` });
  expect(said).toEqual(["watching @new_bot for up to two minutes: add it to a group, or mention it there (Ctrl-C stops)", "-42  group  Family  (added by an owner)", "-7  supergroup  Club  (added by someone else)", "stopped: nobody looked at it for a while"]);

  const failing = await daemon({ [`POST ${at}`]: { status: 201, body: { id: "w3", bot: "@new_bot" } }, [`GET ${at}/w3`]: { body: { status: "failed", chats: [], error: "Telegram getUpdates failed (409): Conflict" } } });
  await expect(runMore(failing.paths, "channel", ["chats", "work"], { kind: "telegram-group" }, secret)).rejects.toThrow("(409)");
  expect(failing.calls.at(-1)).toEqual({ method: "DELETE", path: `${at}/w3` });
  const refused = await daemon({ [`POST ${at}`]: { status: 400, body: { error: "Telegram Bot DM has no list of the chats its bot sees: type the chat's id" } } });
  await expect(runMore(refused.paths, "channel", ["chats", "work"], { kind: "telegram-dm" }, secret)).rejects.toThrow("has no list of the chats");
  await expect(runMore(refused.paths, "channel", ["chats", "work", "-42"], { kind: "telegram-group" }, secret)).rejects.toThrow("name the channel's chat, or a new channel's --kind");
  await expect(runMore(refused.paths, "channel", ["chats", "work"], {}, secret)).rejects.toThrow("name the channel's chat, or a new channel's --kind");
  for (const args of [["chats", "work"], ["chats", "work", "-42"]]) {
    await expect(runMore(refused.paths, "channel", args, { kind: "telegram-group", token: "4242:token" }, secret)).rejects.toThrow("a bot token never goes on the command line");
  }
  expect(refused.calls.filter((call) => call.method === "POST")).toHaveLength(1); // only the DM kind's, refused by the daemon
});

test("house channel set takes a new token as a secret (--token -), never its value from the command line", async () => {
  const { paths, calls } = await daemon();
  const secret = async (what: string) => (what === "Bot token" ? "4242:new-token" : "xapp-new");
  await expect(runMore(paths, "channel", ["set", "work", "100200300"], { token: "4242:in-argv" }, secret)).rejects.toThrow("--token takes no value on the command line");
  await expect(runMore(paths, "channel", ["set", "work", "100200300"], { "app-token": "xapp-in-argv" }, secret)).rejects.toThrow("--app-token takes no value on the command line");
  await expect(runMore(paths, "channel", ["set", "work", "100200300"], { token: "-", "app-token": "-" }, secret)).rejects.toThrow("one token at a time");
  expect(await runMore(paths, "channel", ["set", "work", "100200300"], { token: "-", note: "rotated" }, secret)).toBe(true);
  expect(await runMore(paths, "channel", ["set", "work", "TTEST:DONE"], { "app-token": "-" }, secret)).toBe(true);
  expect(calls).toEqual([
    { method: "PATCH", path: "/api/houses/work/channels/100200300", body: { note: "rotated", token: "4242:new-token" } },
    { method: "PATCH", path: "/api/houses/work/channels/TTEST%3ADONE", body: { appToken: "xapp-new" } },
  ]);
});

test("`house bot previews` lists a bot's previews through core's route, as the admin's Previews do, and --close closes one there", async () => {
  const at = "/api/houses/work/pets/sibling/previews";
  const expires = new Date(Date.now() + 9.5 * 60_000).toISOString();
  const rows = [
    { house: "work", pet: "sibling", id: "p-1", port: 3000, title: "Website draft", status: "active", requested_at: "2026-12-26T10:00:00Z", url: "http://127.0.0.1:43210", expires_at: expires },
    { house: "work", pet: "sibling", id: "p-2", port: 5173, title: "Docs", status: "pending", requested_at: "2026-12-26T10:01:00Z" },
  ];
  const { paths, calls, said } = await daemon({ [`GET ${at}`]: { body: rows }, [`DELETE ${at}/p-2`]: { body: { ok: true } } });
  expect(await runMore(paths, "bot", ["previews", "work", "sibling"], {})).toBe(true);
  expect(said).toEqual(["p-1  open, 10 min left  port 3000  Website draft  http://127.0.0.1:43210", "p-2  waiting for you in the chat  port 5173  Docs"]);
  said.length = 0;
  await runMore(paths, "bot", ["previews", "work", "sibling"], { json: true });
  expect(JSON.parse(said.join("\n"))).toEqual(rows);
  said.length = 0;
  await runMore(paths, "bot", ["previews", "work", "sibling"], { close: "p-2" });
  expect(calls.at(-1)).toEqual({ method: "DELETE", path: `${at}/p-2` });
  expect(said).toEqual(["preview p-2 of work/sibling closed; the app in its VM keeps running"]);
  // None open: said so. One unknown: core's words.
  const none = await daemon({ [`GET ${at}`]: { body: [] }, [`DELETE ${at}/p-9`]: { status: 400, body: { error: "Unknown preview for this bot" } } });
  await runMore(none.paths, "bot", ["previews", "work", "sibling"], {});
  expect(none.said).toEqual(["no previews"]);
  await expect(runMore(none.paths, "bot", ["previews", "work", "sibling"], { close: "p-9" })).rejects.toThrow("Unknown preview for this bot");
});

test("house key set with nothing piped and no note changes nothing, and says so (not \"changed\"), exiting non-zero; nothing sent", async () => {
  const state = tempDir();
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: state });
  const calls: ApiCall[] = [];
  const control = await serveControl(paths.socket, { "/api": async (body) => { calls.push(body as ApiCall); return { status: 200, body: { keys: [] } }; } });
  stops.push(control.stop);
  for (const extra of [[], ["--value", ""]]) {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "..", "src", "cli", "main.ts"), "key", "set", "c1", ...extra], { env: { ...process.env, HOUSEHOLD_CONFIG_DIR: dirname(paths.configFile), HOUSEHOLD_STATE_DIR: state }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect([extra, out, code]).toEqual([extra, "", extra.length ? 2 : 1]);
    expect(err).toContain(extra.length ? "--value is empty" : "no value given (--value, or on stdin), nor --note: key 'c1' is as it was");
  }
  expect(calls).toEqual([]);
}, 30_000);
