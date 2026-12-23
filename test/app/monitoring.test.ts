import { expect, test } from "bun:test";
import { join } from "node:path";
import { HOME_SIZE_INTERVAL_MS, HOME_TOO_LARGE_RETRY_MS, Monitoring, type HostStorageReader } from "../../src/app/monitoring";
import type { FolderSize } from "../../src/infra/host-storage";
import { ago, formatBytes, homeRoom, homeRoomText, hostFreeText, metricSample, type MetricSnapshot, type StoragePlace } from "../../src/core/metrics";
import { MetricsStore, METRICS_RETENTION_MS } from "../../src/infra/metrics-store";
import { tempDir } from "../helpers";
const boot = "00000000-0000-4000-8000-000000000001";
const snapshot = (total = 100, idle = 60): MetricSnapshot => ({ boot,
  cpus: [{ id: "cpu", total, idle }, { id: "cpu0", total, idle }], memory: { total: 1000, available: 400 }, load: [1, 2, 3],
  disks: { system: { total: 100, used: 30, available: 60 }, docker: null }, services: { docker: "up", proxy: "down" } });

test("CPU uses interval deltas, resets at boot/counter regression, memory excludes reclaimable availability", () => {
  const first = snapshot();
  expect(metricSample(0, first).cpu).toBeNull();
  const next = snapshot(200, 100);
  expect(metricSample(60_000, next, first)).toMatchObject({ cpu: 60, cores: [{ id: "cpu0", usage: 60 }], memory: { total: 1000, used: 600, available: 400 } });
  expect(metricSample(60_000, { ...next, boot: "00000000-0000-4000-8000-000000000002" }, first).cpu).toBeNull();
  expect(metricSample(60_000, snapshot(200, 40), first).cpu).toBeNull();
  expect(metricSample(60_000, snapshot(50, 20), first).cpu).toBeNull();
});

test("collector scopes history, skips stopped guests, records failures as gaps, bounds retention and persists restart", async () => {
  const path = join(tempDir(), "metrics.db");
  const store = new MetricsStore(path);
  let now = 1_000_000, probes = 0, failed = false;
  const monitoring = new Monitoring(store, async () => [
    { house: "work", pet: "a", agent: "fixture", container: "a", placement: "bot", state: "running" },
    { house: "work", pet: "b", agent: "fixture", container: "b", placement: "bot", state: "disabled" },
  ], async () => { probes++; return { ok: !failed, output: JSON.stringify(snapshot(100 * probes, 50 * probes)) }; }, () => now);
  await monitoring.tick(); now += 60_000; await monitoring.tick();
  expect(probes).toBe(2);
  expect(monitoring.history("work", "a", "1h").samples.at(-1)?.cpu).toBe(50);
  expect(monitoring.history("work", "b", "1h").samples.at(-1)?.status).toBe("stopped");
  expect(monitoring.history("other", "a", "7d").samples).toEqual([]);
  failed = true; now += 60_000; await monitoring.tick();
  expect(monitoring.history("work", "a", "1h").samples.at(-1)?.status).toBe("unavailable");
  failed = false; now += 60_000; await monitoring.tick();
  expect(monitoring.history("work", "a", "1h").samples.at(-1)?.cpu).toBeNull();
  now += METRICS_RETENTION_MS + 1;
  expect(monitoring.latest("work", "a")).toBeNull();
  await monitoring.tick();
  expect(monitoring.latest("work", "a")?.status).toBe("ok");
  // Docker's and its proxy's health ride along with each sample: the UI shows one that is down.
  expect(monitoring.latest("work", "a")?.services).toEqual({ docker: "up", proxy: "down" });
  expect(monitoring.history("work", "a", "7d").samples).toHaveLength(1);
  await monitoring.stop();
  const reopened = new MetricsStore(path);
  expect(reopened.history("work", "a", 0, now)).toHaveLength(1);
  reopened.close();
});

test("concurrent ticks coalesce and stop waits for the read-only probe before closing storage", async () => {
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  let probes = 0;
  const monitor = new Monitoring(new MetricsStore(join(tempDir(), "metrics.db")), async () => [{ house: "work", pet: "a", agent: "fixture", container: "a", placement: "bot", state: "running" }], async () => {
    probes++; await gate; return { ok: true, output: JSON.stringify(snapshot()) };
  });
  const first = monitor.tick();
  expect(monitor.tick()).toBe(first);
  await Promise.resolve();
  const stopped = monitor.stop(); finish();
  await stopped;
  expect(probes).toBe(1);
  await monitor.tick(); expect(probes).toBe(1);
});

const GiB = 1024 ** 3;
/** A host storage reader whose walks wait until `finish` is called (each by its volume), counting every read. */
function reader() {
  const walks: { volume: string; finish: (result: FolderSize) => void }[] = [];
  const counts = { vm: 0, homeFree: 0, free: 0 };
  let vmFigures: Awaited<ReturnType<HostStorageReader["vm"]>> = { system: { bytes: 100, size: 4 * GiB }, docker: { bytes: 200, size: 20 * GiB }, homeTag: "home_agent_1" };
  const storage: HostStorageReader = {
    vm: async () => { counts.vm++; return vmFigures; },
    homeFree: async () => { counts.homeFree++; return 7000; },
    free: async () => { counts.free++; return [{ free: 5000, holds: ["homes", "system", "docker"] as StoragePlace[] }]; },
    home: (volume) => new Promise(resolve => { walks.push({ volume, finish: resolve }); }),
  };
  return { storage, walks, counts, setVm: (value: typeof vmFigures) => { vmFigures = value; } };
}
const pet = (name: string, state = "running") => ({ house: "work", pet: name, agent: "fixture", container: `household.work.${name}`, placement: "bot", state, home: "/home/agent", volume: `household.work.${name}.home`, disk: `household.work.${name}.docker`, vm: `id:${name}` });

test("host figures ride with every sample, a stopped or failing bot's too; the probe is told the home and its mount tag", async () => {
  let now = 1_000_000, failing = false;
  const commands: string[][] = [];
  const host = reader();
  const monitoring = new Monitoring(new MetricsStore(join(tempDir(), "metrics.db")), async () => [pet("a"), pet("b", "stopped"), { ...pet("c", "disabled"), vm: undefined, disk: undefined }],
    async (_house, _pet, command) => { commands.push(command); return { ok: !failing, output: JSON.stringify({ ...snapshot(), home: { left: 9000 } }) }; }, () => now, host.storage);
  await monitoring.tick();
  expect(commands).toHaveLength(1);
  expect(commands[0]!.slice(-2)).toEqual(["/home/agent", "home_agent_1"]);
  expect(monitoring.latest("work", "a")).toMatchObject({ status: "ok", home: { left: 9000 },
    storage: { home: null, homeFree: 7000, system: { bytes: 100, size: 4 * GiB }, docker: { bytes: 200, size: 20 * GiB }, free: [{ free: 5000, holds: ["homes", "system", "docker"] }] } });
  // A stopped bot: no guest figures, but what it takes on the host.
  expect(monitoring.latest("work", "b")).toMatchObject({ status: "stopped", disks: null, storage: { system: { bytes: 100 }, homeFree: 7000 } });
  // A disabled one (its VM is not looked at): its home only.
  expect(monitoring.latest("work", "c")).toMatchObject({ status: "stopped", storage: { system: null, docker: null, homeFree: 7000 } });
  expect(host.counts).toEqual({ vm: 2, homeFree: 3, free: 1 });
  failing = true; now += 60_000; await monitoring.tick();
  expect(monitoring.latest("work", "a")).toMatchObject({ status: "unavailable", storage: { system: { bytes: 100 } } });
  // A VM that could not be read as the one monitoring saw (replaced in between): no disk figures, no tag for the probe.
  failing = false; host.setVm(null); now += 60_000; await monitoring.tick();
  expect(commands.at(-1)!.at(-1)).toBe("/home/agent");
  expect(monitoring.latest("work", "a")?.storage).toMatchObject({ system: null, docker: null });
  for (const walk of host.walks.splice(0)) walk.finish(null);
  await monitoring.stop();
});

test("home walks never hold up a tick: one at a time, each home at most every 30 minutes, a stopped bot's once", async () => {
  let now = 1_000_000;
  const host = reader();
  const monitoring = new Monitoring(new MetricsStore(join(tempDir(), "metrics.db")), async () => [pet("a"), pet("b"), pet("c", "stopped")],
    async () => ({ ok: true, output: JSON.stringify(snapshot()) }), () => now, host.storage);
  await monitoring.tick(); // resolves with a walk still running
  expect(host.walks.map(walk => walk.volume)).toEqual(["household.work.a.home"]);
  now += 60_000; await monitoring.tick();
  expect(host.walks).toHaveLength(1); // the next waits for it
  now += 1000; host.walks.shift()!.finish({ bytes: 3 * GiB, partial: false }); await monitoring.idle();
  now += 59_000; await monitoring.tick();
  expect(monitoring.latest("work", "a")?.storage?.home).toEqual({ bytes: 3 * GiB, partial: false, at: 1_061_000 });
  expect(host.walks.map(walk => walk.volume)).toEqual(["household.work.b.home"]);
  host.walks.shift()!.finish({ bytes: GiB, partial: true }); await monitoring.idle();
  now += 60_000; await monitoring.tick();
  expect(host.walks.map(walk => walk.volume)).toEqual(["household.work.c.home"]); // a stopped bot's home, once
  host.walks.shift()!.finish({ bytes: 1, partial: false }); await monitoring.idle();
  for (let minute = 0; minute < 26; minute++) { now += 60_000; await monitoring.tick(); }
  expect(host.walks).toHaveLength(0); // cached between: the cheap reads go on every minute
  now += 60_000; await monitoring.tick();
  expect(host.walks.map(walk => walk.volume)).toEqual(["household.work.a.home"]); // 30 minutes on, the oldest first
  host.walks.shift()!.finish(null); await monitoring.idle(); // not measured now: the last size stays, with its time
  now += 60_000; await monitoring.tick();
  expect(monitoring.latest("work", "a")?.storage?.home?.at).toBe(1_061_000);
  for (let minute = 0; minute < 90; minute++) { now += 60_000; await monitoring.tick(); for (const walk of host.walks.splice(0)) { walk.finish({ bytes: 5, partial: false }); await monitoring.idle(); } }
  expect(monitoring.latest("work", "c")?.storage?.home?.bytes).toBe(1); // never walked again while stopped
  await monitoring.stop();
});

test("each sample is bound to the placement and VM it was taken of; a name placed anew starts with its home unmeasured", async () => {
  let now = 1_000_000;
  const host = reader();
  let states = [pet("a"), { ...pet("b", "stopped"), vm: undefined, disk: undefined }];
  const monitoring = new Monitoring(new MetricsStore(join(tempDir(), "metrics.db")), async () => states,
    async () => ({ ok: true, output: JSON.stringify(snapshot()) }), () => now, host.storage);
  await monitoring.tick();
  expect([monitoring.latest("work", "a"), monitoring.latest("work", "b")].map(sample => [sample?.placement, sample?.vm])).toEqual([["bot", "id:a"], ["bot", null]]);
  host.walks.shift()!.finish({ bytes: 3 * GiB, partial: false }); await monitoring.idle();
  now += 60_000; await monitoring.tick();
  expect(monitoring.latest("work", "a")?.storage?.home?.bytes).toBe(3 * GiB);
  // A sideworker now has the name `a` (its VM made anew): its samples are its own, its home not the bot's size.
  states = [{ ...pet("a"), placement: "sideworker/b", vm: "id:a2" }, states[1]!];
  now += 60_000; await monitoring.tick();
  const taken = monitoring.latest("work", "a");
  expect([taken?.placement, taken?.vm, taken?.storage?.home]).toEqual(["sideworker/b", "id:a2", null]);
  expect(monitoring.last("work", "a")).toEqual(taken);
  for (const walk of host.walks.splice(0)) walk.finish(null);
  await monitoring.stop();
});

test("a probe's figures are published only of a VM that was the placement's, the same one in the same boot, before and after it", async () => {
  const host = reader();
  type Whose = { vm: string; placement: string; boot: string } | null;
  let whose: Whose = { vm: "id:a", placement: "bot", boot: "boot_1" };
  let during: Whose | undefined;
  let asked = 0;
  host.storage.identity = async () => { asked++; return whose; };
  let probes = 0;
  const monitoring = new Monitoring(new MetricsStore(join(tempDir(), "metrics.db")), async () => [pet("a")], async () => {
    probes++;
    if (during !== undefined) whose = during; // what happens to the VM while the probe runs
    return { ok: true, output: JSON.stringify({ ...snapshot(), home: { left: 9000 } }) };
  }, () => 1_000_000, host.storage);
  await monitoring.tick();
  const own = monitoring.latest("work", "a")!;
  // Stamped with the boot the host records, not the guest's word.
  expect([own.status, own.boot, own.home, own.vm, own.storage?.system]).toEqual(["ok", "boot_1", { left: 9000 }, "id:a", { bytes: 100, size: 4 * GiB }]);
  expect(asked).toBe(2); // before and after the probe
  const dropped = () => {
    const sample = monitoring.last("work", "a")!;
    expect([sample.status, sample.cpu, sample.disks, sample.home, sample.boot, sample.vm, sample.placement]).toEqual(["unavailable", null, null, null, undefined, null, "bot"]);
    expect([sample.storage?.system, sample.storage?.docker, sample.storage?.root]).toEqual([null, null, null]);
  };
  // The VM is replaced during the probe (or relabelled, or made again: `vmNow` says null): nothing of the probe is published.
  during = null;
  await monitoring.tick();
  dropped();
  // Restarted during the probe: its figures are of a boot that is over, not published either.
  whose = { vm: "id:a", placement: "bot", boot: "boot_1" };
  during = { vm: "id:a", placement: "bot", boot: "boot_2" };
  await monitoring.tick();
  dropped();
  // Not the placement's VM before the probe: it is not even probed.
  whose = null;
  during = undefined;
  const before = probes;
  await monitoring.tick();
  expect(probes).toBe(before);
  dropped();
  // The next probe in the new boot is published, with it.
  whose = { vm: "id:a", placement: "bot", boot: "boot_2" };
  await monitoring.tick();
  expect(monitoring.latest("work", "a")!.boot).toBe("boot_2");
  for (const walk of host.walks.splice(0)) walk.finish(null);
  await monitoring.stop();
});

test("a home too large to walk in time says so with when it was tried, keeps its last size and waits hours to retry", async () => {
  let now = 1_000_000;
  const host = reader();
  const monitoring = new Monitoring(new MetricsStore(join(tempDir(), "metrics.db")), async () => [pet("a")],
    async () => ({ ok: true, output: JSON.stringify(snapshot()) }), () => now, host.storage);
  await monitoring.tick();
  host.walks.shift()!.finish({ bytes: GiB, partial: false }); await monitoring.idle();
  now += HOME_SIZE_INTERVAL_MS; await monitoring.tick();
  now += 60_000; host.walks.shift()!.finish({ tooLarge: true }); await monitoring.idle();
  now += 60_000; await monitoring.tick();
  expect(monitoring.latest("work", "a")?.storage).toMatchObject({ home: { bytes: GiB, at: 1_000_000 }, homeTooLarge: 1_000_000 + HOME_SIZE_INTERVAL_MS + 60_000 });
  for (let minute = 0; minute < 200; minute++) { now += 60_000; await monitoring.tick(); }
  expect(host.walks).toHaveLength(0);
  now = 1_000_000 + HOME_SIZE_INTERVAL_MS + HOME_TOO_LARGE_RETRY_MS; await monitoring.tick();
  expect(host.walks).toHaveLength(1);
  host.walks.shift()!.finish({ bytes: 2 * GiB, partial: false }); await monitoring.idle();
  now += 60_000; await monitoring.tick();
  expect(monitoring.latest("work", "a")?.storage).toMatchObject({ home: { bytes: 2 * GiB }, homeTooLarge: null });
  for (const walk of host.walks.splice(0)) walk.finish(null);
  await monitoring.stop();
});

test("without a host storage reader a sample says nothing of the host, and a bot without a home probe gets none", async () => {
  const commands: string[][] = [];
  const monitoring = new Monitoring(new MetricsStore(join(tempDir(), "metrics.db")), async () => [{ house: "work", pet: "a", agent: "fixture", container: "a", placement: "bot", state: "running" }],
    async (_house, _pet, command) => { commands.push(command); return { ok: true, output: JSON.stringify(snapshot()) }; });
  await monitoring.tick();
  expect(commands[0]).toHaveLength(3);
  const sample = monitoring.latest("work", "a")!;
  expect(sample.storage).toBeUndefined();
  expect(sample.home).toBeNull();
  await monitoring.stop();
});

test("stopping gives up a home walk in progress instead of waiting for it", async () => {
  let walking!: () => void;
  const started = new Promise<void>(resolve => { walking = resolve; });
  const monitoring = new Monitoring(new MetricsStore(join(tempDir(), "metrics.db")),
    async () => [{ house: "work", pet: "a", agent: "fixture", container: "a", placement: "bot", state: "running", volume: "a.home" }],
    async () => ({ ok: true, output: JSON.stringify(snapshot()) }), Date.now,
    { vm: async () => null, homeFree: async () => null, free: async () => null,
      home: (_volume, signal) => new Promise((_resolve, reject) => { walking(); signal.addEventListener("abort", () => reject(new Error("cancelled"))); }) });
  await monitoring.tick();
  await started;
  await monitoring.stop(); // resolves: the walk was aborted
  await expect(monitoring.tick()).resolves.toBeUndefined();
});

test("a home's room is the allowance estimate, capped by its volume's free space when known; ages and sizes read plainly", () => {
  const sample = { home: { left: 3000 }, storage: { home: null, homeFree: 1000, system: null, docker: null, free: null } };
  expect(homeRoom(sample)).toBe(1000);
  expect(homeRoom({ ...sample, storage: { ...sample.storage, homeFree: null } })).toBe(3000); // free not known: the allowance alone
  expect(homeRoom({ home: null, storage: sample.storage })).toBeNull();
  expect([0, 30_000, 12 * 60_000, 3 * 3_600_000, 50 * 3_600_000].map(age => ago(1_000_000_000 - age, 1_000_000_000))).toEqual(["just now", "just now", "12 min ago", "3 h ago", "2 days ago"]);
  expect([null, 0, 512, 1023, 12 * 1024, 300 * 1024 ** 2, 1.5 * 1024 ** 3].map(formatBytes)).toEqual(["—", "0 B", "512 B", "1023 B", "12 KiB", "300 MiB", "1.50 GiB"]);
  // The room is an estimate, said so; free space one figure per volume.
  expect(homeRoomText(3 * 1024 ** 3)).toBe("about 3.00 GiB more until its next restart (estimate)");
  expect(hostFreeText([{ free: 5 * 1024 ** 3, holds: ["homes", "system"] }, { free: 1024 ** 3, holds: ["docker"] }])).toBe("5.00 GiB free for homes and system disks; 1.00 GiB for Docker disks");
});

test("the host's word on what holds a bot's root wins over the guest's hint, and reaches every sample", async () => {
  const { systemBacking } = await import("../../src/core/metrics");
  const storage = { home: null, system: { bytes: 1, size: 4 }, docker: null, free: null };
  expect(systemBacking({ root: "disk", storage: { ...storage, root: "memory" } })).toBe("memory");
  expect(systemBacking({ root: "memory", storage: { ...storage, root: null, system: null } })).toBe("memory"); // only the hint
  expect(systemBacking({ root: null, storage })).toBe("disk"); // its root's disk image on the host
  expect(systemBacking({ root: null, storage: { ...storage, system: null } })).toBeNull();
  const monitoring = new Monitoring(new MetricsStore(join(tempDir(), "metrics.db")),
    async () => [{ house: "work", pet: "a", agent: "fixture", container: "a", placement: "bot", state: "stopped", volume: "a.home", disk: "a.docker", vm: "1:1:1", root: "memory" as const }],
    async () => ({ ok: true, output: "" }), Date.now,
    { vm: async () => ({ system: null, docker: null, homeTag: null }), homeFree: async () => null, home: async () => null, free: async () => null });
  await monitoring.tick();
  expect(monitoring.latest("work", "a")?.storage?.root).toBe("memory");
  await monitoring.idle();
  await monitoring.stop();
});

test("a deleted bot's samples go: a bot made again under its name starts with no history; another's stay", async () => {
  const store = new MetricsStore(join(tempDir(), "metrics.db"));
  let now = 1_000_000;
  const monitoring = new Monitoring(store, async () => [
    { house: "work", pet: "a", agent: "fixture", container: "a", placement: "bot", state: "running" },
    { house: "work", pet: "b", agent: "fixture", container: "b", placement: "bot", state: "running" },
  ], async () => ({ ok: true, output: JSON.stringify(snapshot(100, 50)) }), () => now);
  await monitoring.tick(); now += 60_000; await monitoring.tick();
  expect(monitoring.history("work", "a", "1h").samples).toHaveLength(2);
  await monitoring.forgetBot("work", "a");
  expect(monitoring.history("work", "a", "1h").samples).toEqual([]);
  expect(monitoring.latest("work", "a")).toBeNull();
  expect(monitoring.history("work", "b", "1h").samples).toHaveLength(2);
  await monitoring.stop();
});

test("before the first regular sample, disk_status answers when the next one comes, never an error; 100 calls sample nothing", async () => {
  const { diskStatusTool } = await import("../../src/app/storage-tools");
  const now = 11_000_000;
  const probes: string[] = [];
  const monitoring = new Monitoring(new MetricsStore(join(tempDir(), "metrics.db")),
    async () => [{ house: "work", pet: "a", agent: "fixture", container: "a", placement: "bot", state: "running", vm: "vm-a" }],
    async (_house, pet) => { probes.push(pet); return { ok: true, output: JSON.stringify(snapshot()) }; }, () => now);
  // As the daemon wires it.
  const tool = diskStatusTool({ last: (house, pet) => monitoring.last(house, pet), placed: async () => ({ placement: "bot", vm: "vm-a" }), boot: async () => null, now: () => now,
    nextSampleAt: () => monitoring.nextSampleAt() });
  try {
    for (let i = 0; i < 100; i++) expect(await tool.call({ house: "work", pet: "a" }, {})).toBe("No storage figures for you yet: Household measures every 60 s; try again in about 65 s.");
    expect(probes).toEqual([]);
  } finally {
    await monitoring.stop();
  }
});

test("a probe of a VM frozen for a backup takes no sample: no gap said as unavailable", async () => {
  let now = 1_000_000, frozen = false;
  const monitoring = new Monitoring(new MetricsStore(join(tempDir(), "metrics.db")), async () => [
    { house: "work", pet: "a", agent: "fixture", container: "a", placement: "bot", state: "running" },
  ], async () => (frozen ? { ok: false, output: "", frozen: true as const } : { ok: true, output: JSON.stringify(snapshot(100, 50)) }), () => now);
  await monitoring.tick();
  frozen = true; now += 60_000; await monitoring.tick();
  expect(monitoring.history("work", "a", "1h").samples.map((sample) => sample.status)).toEqual(["ok"]);
});
