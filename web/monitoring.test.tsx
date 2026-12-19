import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HostFreeSpace, MetricChart, StorageTiles } from "./components/bot-monitoring";
import { metricGap, type MetricSample } from "../src/core/metrics";

test("wide chart preserves unrecorded downtime inside a single aggregation bucket", () => {
  const samples = [5 * 60_000, 25 * 60_000].map(at => ({ ...metricGap(at, "unavailable"), status: "ok" as const, cpu: 10 }));
  const html = renderToStaticMarkup(<MetricChart title="CPU" value="10%" detail="test" read={s => s.cpu} unit="%" maximum={100} view={{ from: 0, to: 7 * 86_400_000, interval: 60_000, samples }} />);
  expect(html).not.toContain("<circle");
  expect(html).not.toContain("monitor-line"); // nothing drawn across the downtime
});

test("Resources and Logs end a bot's tabs (the old Monitoring path leads to Resources), and a tile says what it uses now", async () => {
  const { BOT_TABS, routeOf } = await import("./router");
  expect(BOT_TABS.at(-1)).toBe("resources");
  expect(routeOf("/workspaces/work/bots/owl/monitoring")).toEqual({ page: "redirect", to: "/workspaces/work/bots/owl/resources" });
  const samples = [60_000, 120_000, 180_000].map((at) => ({ ...metricGap(at, "unavailable"), status: "ok" as const, cpu: 20 }));
  const html = renderToStaticMarkup(<MetricChart title="CPU" value="20%" detail="4 vCPUs" read={(s) => s.cpu} unit="%" maximum={100} since="1 h ago" view={{ from: 0, to: 3_600_000, interval: 60_000, samples }} />);
  expect(html).toContain('<strong class="monitor-value">20%</strong>');
  expect(html).toContain('class="monitor-line"'); // three minutes in a row: a line
  expect(html).toContain("<span>1 h ago</span>");
});

const GiB = 1024 ** 3;
/** A fresh sample with all three storage places measured. */
const stored = (at = Date.now()): MetricSample => ({ ...metricGap(at, "unavailable"), status: "ok", cpu: 10,
  disks: { system: { total: 4 * GiB, used: GiB, available: 3 * GiB }, docker: { total: 20 * GiB, used: 2 * GiB, available: 18 * GiB } },
  home: { left: 3 * GiB },
  storage: { home: { bytes: 12 * GiB, partial: false, at: at - 2 * 3_600_000 }, homeFree: 100 * GiB, system: { bytes: 1.5 * GiB, size: 4 * GiB }, docker: { bytes: 2.5 * GiB, size: 20 * GiB }, free: [{ free: 100 * GiB, holds: ["homes", "system", "docker"] }] } });
/** The tile titled `title`, as markup. */
const tile = (html: string, title: string) => html.split('<div class="monitor-card">').find((card) => card.includes(`${title}</span>`));

test("the home has no size of its own: its host size and age, the estimated room, and no total, bar or 0-100% axis", () => {
  const current = stored();
  const html = renderToStaticMarkup(<StorageTiles current={current} now={current.at} since="1 h ago" view={{ from: current.at - 3_600_000, to: current.at, interval: 60_000, samples: [current] }} />);
  const home = tile(html, "Home")!;
  expect(home).toContain('<strong class="monitor-value">12.00 GiB</strong>');
  expect(home).toMatch(/on the host, measured [^<]+\(2 h ago\)/);
  expect(home).toContain("room for about 3.00 GiB more until its next restart (estimate)");
  expect(home).not.toContain(" of ");
  expect(home).not.toContain("0–100%");
  expect(home).not.toContain("monitor-bar");
  expect(home).toContain("0–13.2 GiB"); // its size over time, on its own scale
  // The disks have fixed sizes, each its own: used of that size (a real limit), and what they take on the host.
  expect(tile(html, "System disk")).toContain("of 4.00 GiB · 1.50 GiB on the host");
  expect(tile(html, "System disk")).toContain("0–100%");
  expect(tile(html, "Docker disk")).toContain("of 20.00 GiB · 2.50 GiB on the host");
});

test("a home's room is never more than its volume has free; a partial, missing or too-large measurement says so", () => {
  const current = stored();
  const tight = { ...current, storage: { ...current.storage!, home: { ...current.storage!.home!, partial: true }, homeFree: GiB } };
  const home = tile(renderToStaticMarkup(<StorageTiles current={tight} since="" />), "Home")!;
  expect(home).toContain("at least 12.00 GiB");
  expect(home).toContain("room for about 1.00 GiB more");
  const unmeasured = tile(renderToStaticMarkup(<StorageTiles current={{ ...current, home: null, storage: { ...current.storage!, home: null } }} since="" />), "Home")!;
  expect(unmeasured).toContain('<strong class="monitor-value">—</strong>');
  expect(unmeasured).toContain("not measured yet");
  expect(unmeasured).not.toContain("room for");
  // A room of an earlier boot (the API leaves it out): said so, never as the room now.
  const stale = tile(renderToStaticMarkup(<StorageTiles current={{ ...current, home: null, roomStale: "restarted" }} since="" />), "Home")!;
  expect(stale).toContain("room not measured since the last start");
  expect(stale).not.toContain("room for");
  // Its start cannot be verified: said so, not as a restart.
  const unverified = tile(renderToStaticMarkup(<StorageTiles current={{ ...current, home: null, roomStale: "unverified" }} since="" />), "Home")!;
  expect(unverified).toContain("current room unknown (can&#x27;t verify the VM&#x27;s start)");
  expect(unverified).not.toContain("since the last start");
  // From a runtime that cannot read the host (guest figures only): the tile stays, to say why there is no room.
  for (const [why, text] of [["restarted", "room not measured since the last start"], ["unverified", "current room unknown (can&#x27;t verify the VM&#x27;s start)"]] as const) {
    const guestOnly = tile(renderToStaticMarkup(<StorageTiles current={{ ...current, storage: undefined, home: null, roomStale: why }} since="" />), "Home");
    expect(guestOnly).toBeDefined();
    expect(guestOnly).toContain(text);
  }
  const tooLarge = tile(renderToStaticMarkup(<StorageTiles now={current.at} current={{ ...current, storage: { ...current.storage!, homeTooLarge: current.at - 600_000 } }} since="" />), "Home")!;
  expect(tooLarge).toContain("12.00 GiB"); // the last size, with its real age
  expect(tooLarge).toContain("(2 h ago)");
  expect(tooLarge).toContain("too large to measure in 60 s (tried 10 min ago)");
  // A runtime that cannot read the host: the room alone, never «— · room»; the disks as the VM sees them.
  const old = renderToStaticMarkup(<StorageTiles current={{ ...current, storage: undefined }} since="" />);
  expect(tile(old, "Home")).toContain('<span class="monitor-detail">room for about 3.00 GiB more until its next restart (estimate)</span>');
  expect(tile(old, "System")).toContain("of 4.00 GiB · 3.00 GiB free"); // not known to be a disk: not called one
  expect(renderToStaticMarkup(<StorageTiles current={{ ...current, home: undefined, storage: undefined }} since="" />)).not.toContain(">Home</span>");
});

test("a stopped bot still shows what its disks take on the host and their sizes", () => {
  const current = stored();
  const html = renderToStaticMarkup(<StorageTiles current={{ ...metricGap(current.at, "stopped"), storage: current.storage }} since="" />);
  expect(tile(html, "Home")).toContain("12.00 GiB");
  expect(tile(html, "System disk")).toContain('<strong class="monitor-value">1.50 GiB</strong>');
  expect(tile(html, "System disk")).toContain("on the host, of a 4.00 GiB disk");
  expect(tile(html, "Docker disk")).toContain("on the host, of a 20.00 GiB disk");
});

test("host free space is one line, one figure per volume: system and Docker storage apart when they are on different ones", () => {
  const current = stored();
  expect(renderToStaticMarkup(<HostFreeSpace current={current} />)).toContain("Host disk: 100.00 GiB free for homes, system disks and Docker disks");
  const split = { ...current, storage: { ...current.storage!, free: [{ free: 5 * GiB, holds: ["homes" as const, "system" as const] }, { free: 7 * GiB, holds: ["docker" as const] }] } };
  expect(renderToStaticMarkup(<HostFreeSpace current={split} />)).toContain("5.00 GiB free for homes and system disks; 7.00 GiB for Docker disks");
  expect(renderToStaticMarkup(<HostFreeSpace current={{ ...current, storage: undefined }} />)).toBe("");
  expect(renderToStaticMarkup(<HostFreeSpace />)).toBe("");
});

test("the system is called a disk only when it is one: in memory it is said so, without a host figure", () => {
  const current = stored();
  const memory = renderToStaticMarkup(<StorageTiles current={{ ...current, root: "memory" }} since="" />);
  expect(memory).not.toContain(">System disk</span>");
  expect(tile(memory, "System (in memory)")).toContain("of 4.00 GiB · in the VM&#x27;s memory, nothing on the host");
  expect(tile(renderToStaticMarkup(<StorageTiles current={{ ...current, root: "disk", storage: undefined }} since="" />), "System disk")).toContain("of 4.00 GiB");
  expect(tile(renderToStaticMarkup(<StorageTiles current={current} since="" />), "System disk")).toContain("1.50 GiB on the host"); // the host found its disk image
  const unknown = renderToStaticMarkup(<StorageTiles current={{ ...current, root: null, storage: { ...current.storage!, system: null } }} since="" />);
  expect(unknown).not.toContain("System disk");
  expect(tile(unknown, "System")).toContain("of 4.00 GiB");
});
