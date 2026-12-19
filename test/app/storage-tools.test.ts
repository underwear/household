import { expect, test } from "bun:test";
import { diskStatusTool, type PlacedNow } from "../../src/app/storage-tools";
import { HouseholdError } from "../../src/core/errors";
import { diskStatusNote, metricGap, storageRows, type HostStorage, type MetricSample } from "../../src/core/metrics";

const GiB = 1024 ** 3, MiB = 1024 ** 2;
const at = Date.UTC(2026, 0, 1, 12, 0), now = at + 60_000;
const homeAt = at - 2 * 3_600_000;
const storage: HostStorage = { home: { bytes: 12 * GiB, partial: false, at: homeAt }, homeTooLarge: null, homeFree: 100 * GiB, root: "disk",
  system: { bytes: 1.5 * GiB, size: 4 * GiB }, docker: { bytes: 3 * GiB, size: 10 * GiB }, free: [{ free: 100 * GiB, holds: ["homes", "system"] }, { free: 50 * GiB, holds: ["docker"] }] };
/** A running bot's sample with every figure: the guest's disks and room, and the host's sizes and free space. */
const full: MetricSample = { ...metricGap(at, "unavailable"), status: "ok",
  disks: { system: { total: 4 * GiB, used: GiB, available: 3 * GiB }, docker: { total: 10 * GiB, used: 2 * GiB, available: 8 * GiB } }, home: { left: 3 * GiB }, storage };

/** Who is placed now, and in which VM: the bot `sibling` and its sideworker `sw-one`. */
const PLACED: Record<string, PlacedNow> = {
  sibling: { placement: "bot", vm: "vm-sibling" },
  "sw-one": { placement: "sideworker/sibling", vm: "vm-sw-one", parent: { pet: "sibling", home: "/home/agent" } },
};
/** `sample` as monitoring stores it of `pet` as placed now: bound to its placement and VM. */
const of = (pet: string, sample: MetricSample): MetricSample => ({ ...sample, placement: PLACED[pet]!.placement, vm: PLACED[pet]!.vm, ...(sample.status === "ok" ? { boot: BOOT } : {}) });
/** The boot every VM is in now, and the one each `ok` sample was taken in unless said otherwise. */
const BOOT = "boot-1";

/** `disk_status` as the caller `pet` of `work` calls it, over stored `samples` (by pet; undefined: monitoring not running). */
function call(samples: Record<string, MetricSample | null> | undefined, pet = "sibling", placed: Record<string, PlacedNow> = PLACED, boot: string | null = BOOT) {
  const tool = diskStatusTool({ last: (_house, name) => samples === undefined ? undefined : samples[name] ?? null, placed: async (house, name) => house === "work" ? placed[name] : undefined, boot: async () => boot, now: () => now });
  return tool.call({ house: "work", pet }, {});
}
const noFigures = "No storage figures for you yet: Household measures every minute, and the first figures after a start take a minute or two. Try again shortly.";

test("a full sample: the rows of house bot show, the home's measurement age, the room as an estimate, then what df cannot tell", async () => {
  expect(await call({ sibling: of("sibling", full) })).toBe([
    "Your storage, sampled 1 min ago:",
    "home (~): 12.00 GiB on the host (measured 2 h ago), room for about 3.00 GiB more until its next restart (estimate)",
    "disks: system disk 1.00 GiB of 4.00 GiB (1.50 GiB on the host)  Docker 2.00 GiB of 10.00 GiB (3.00 GiB on the host)",
    "host free: 100.00 GiB free for homes and system disks; 50.00 GiB for Docker disks",
    "Your home has no size of its own: it grows into the host's free space, but between two starts of your VM only by an allowance, and `df` on it shows that allowance, not a disk. A restart gives a fresh allowance. Your system disk and your Docker disk have fixed sizes; the host's free space limits them and your home.",
  ].join("\n"));
  // Parity: the same words as `house bot show`, only the home's age said relatively (the bot's clock may differ).
  const shown = Object.fromEntries(storageRows(full, now));
  expect(shown.disks).toBe("system disk 1.00 GiB of 4.00 GiB (1.50 GiB on the host)  Docker 2.00 GiB of 10.00 GiB (3.00 GiB on the host)");
  expect(shown["host free"]).toBe("100.00 GiB free for homes and system disks; 50.00 GiB for Docker disks");
  expect(shown.home).toEndWith(", 2 h ago), room for about 3.00 GiB more until its next restart (estimate)");
  // Less free on the host than msb's allowance: the free space is the room.
  expect(await call({ sibling: of("sibling", { ...full, storage: { ...storage, homeFree: GiB } }) })).toContain("room for about 1.00 GiB more until its next restart (estimate)");
  expect(await call({ sibling: of("sibling", { ...full, storage: { ...storage, home: { ...storage.home!, partial: true } } }) })).toContain("home (~): at least 12.00 GiB on the host");
});

test("a stopped VM: the host's figures only, said so, with the disks by what they take on the host", async () => {
  const stopped: MetricSample = metricGap(at, "stopped", { ...storage, system: { bytes: 300 * MiB, size: 4 * GiB } });
  expect(await call({ sibling: of("sibling", stopped) })).toBe([
    "Your VM was not running at the last sample (1 min ago); the host's figures only:",
    "home (~): 12.00 GiB on the host (measured 2 h ago)",
    "disks: system disk 300 MiB on the host (a 4.00 GiB disk)  Docker 3.00 GiB on the host (a 10.00 GiB disk)",
    "host free: 100.00 GiB free for homes and system disks; 50.00 GiB for Docker disks",
    diskStatusNote("disk"),
  ].join("\n"));
});

test("figures from the host only: a VM that could not be measured, a home too large to walk", async () => {
  const hostOnly: MetricSample = metricGap(at, "unavailable", { ...storage, home: null, homeTooLarge: at - 600_000, docker: null, free: [{ free: 80 * GiB, holds: ["homes", "system", "docker"] }] }, "microsandbox's storage moved");
  const text = await call({ sibling: of("sibling", hostOnly) });
  expect(text).toBe([
    "Your VM could not be measured at the last sample (1 min ago); the host's figures only:",
    "home (~): too large to measure in 60 s (tried 11 min ago)",
    "disks: system disk 1.50 GiB on the host (a 4.00 GiB disk)",
    "host free: 80.00 GiB free for homes, system disks and Docker disks",
    diskStatusNote("disk"),
  ].join("\n"));
  expect(text).not.toContain("moved"); // why it was not measured is the owner's business (host paths, msb)
  // A home not walked yet among other figures says so.
  expect(await call({ sibling: of("sibling", { ...hostOnly, storage: { ...hostOnly.storage!, homeTooLarge: null } }) })).toContain("home (~): size not measured yet\n");
});

test("no figures: no sample yet, a sample with nothing measured, or no measurements at all, each a clear error", async () => {
  await expect(call({})).rejects.toThrow(new HouseholdError(noFigures));
  await expect(call({ sibling: of("sibling", metricGap(at, "unavailable")) })).rejects.toThrow(noFigures);
  // Right after a start: the host's side is read, but the home is not walked yet and no disk is known.
  await expect(call({ sibling: of("sibling", metricGap(at, "stopped", { home: null, homeTooLarge: null, homeFree: null, system: null, docker: null, free: null })) })).rejects.toThrow(noFigures);
  await expect(call(undefined)).rejects.toThrow("Storage figures are unavailable: Household's measurements are not running.");
});

test("late figures: a sample of this VM that monitoring has not followed up says how old it is, never shows it", async () => {
  const late = of("sibling", { ...full, at: now - 7 * 60_000 });
  await expect(call({ sibling: late })).rejects.toThrow("Storage figures are late: the last sample was taken 7 min ago, and Household measures every minute.");
  expect(await call({ sibling: { ...late, at: now - 2 * 60_000 } })).toStartWith("Your storage, sampled 2 min ago:");
});

test("a sample is the caller's only while its placement and VM still match: never a predecessor's, nor an earlier VM's", async () => {
  // A bot took the name of a closed sideworker: the sideworker's last sample is not the bot's.
  await expect(call({ sibling: { ...full, placement: "sideworker/other", vm: "vm-sibling" } })).rejects.toThrow(noFigures);
  // Its VM was made again: the old incarnation's sample is not this VM's.
  await expect(call({ sibling: { ...full, placement: "bot", vm: "vm-before" } })).rejects.toThrow(noFigures);
  // A sample from before samples were bound, and a VM Household cannot tell now, are no match either.
  await expect(call({ sibling: full })).rejects.toThrow(noFigures);
  await expect(call({ sibling: of("sibling", full) }, "sibling", { sibling: { placement: "bot", vm: null } })).rejects.toThrow(noFigures);
  // A name not placed now (a caller the directory let through a moment ago) gets none.
  await expect(call({ sibling: of("sibling", full) }, "sibling", {})).rejects.toThrow(noFigures);
});

test("what the note says of the system follows what holds it: a fixed disk, memory lost on restart, or nothing when unknown", async () => {
  const memory = await call({ sibling: of("sibling", { ...full, storage: { ...storage, root: "memory", system: null } }) });
  expect(memory).toContain("disks: system (in memory) 1.00 GiB of 4.00 GiB  Docker");
  expect(memory).toEndWith("Your system is in your VM's memory and is lost on restart. Your Docker disk has a fixed size; the host's free space limits it and your home.");
  expect(memory).not.toMatch(/system disk\b/); // the host's free space is still said per volume, for all bots
  const unknown = await call({ sibling: of("sibling", { ...full, storage: { ...storage, root: null, system: null } }) });
  expect(unknown).toContain("disks: system 1.00 GiB of 4.00 GiB  Docker");
  expect(unknown).toEndWith("A restart gives a fresh allowance. Your Docker disk has a fixed size; the host's free space limits it and your home.");
});

test("a sideworker: its own home and disks, and the home of its parent it works in, whose room in its VM is not measured", async () => {
  const parentHome: HostStorage = { ...storage, home: { bytes: 40 * GiB, partial: false, at: at - 30 * 60_000 } };
  const worker = of("sw-one", { ...full, storage: { ...storage, home: { bytes: 5 * MiB, partial: false, at } } });
  const parent = of("sibling", { ...metricGap(at, "unavailable"), status: "ok", storage: parentHome });
  const text = await call({ "sw-one": worker, sibling: parent }, "sw-one");
  expect(text.split("\n").slice(0, 3)).toEqual([
    "Your storage, sampled 1 min ago:",
    "home (~): 5 MiB on the host (measured 1 min ago), room for about 3.00 GiB more until its next restart (estimate)",
    "parent's home (/home/agent): 40.00 GiB on the host (measured 31 min ago), its room in your VM is not measured",
  ]);
  // `df` on its parent's home shows the same allowance: the note says so.
  expect(text).toContain("not a disk (so does `df` on your parent's home, which you work in). A restart gives a fresh allowance.");
  const unmeasured = "\nparent's home (/home/agent): size not measured yet, its room in your VM is not measured\n";
  // Its parent not measured yet, or only measured as another agent under that name, in an earlier VM, or long ago:
  // said not measured, and its own figures still come.
  expect(await call({ "sw-one": worker }, "sw-one")).toContain(unmeasured);
  expect(await call({ "sw-one": worker, sibling: { ...parent, placement: "sideworker/old" } }, "sw-one")).toContain(unmeasured);
  expect(await call({ "sw-one": worker, sibling: { ...parent, vm: "vm-before" } }, "sw-one")).toContain(unmeasured);
  expect(await call({ "sw-one": worker, sibling: { ...parent, at: now - 10 * 60_000 } }, "sw-one")).toContain(unmeasured);
});

test("the room left in the home is only of the VM's current boot: after a restart it waits for the next sample", async () => {
  const before = of("sibling", full);
  // Restarted since: the old boot's room is not shown, the rest is, in the admin's words.
  const restarted = await call({ sibling: before }, "sibling", PLACED, "boot-2");
  expect(restarted.split("\n").slice(0, 3)).toEqual([
    "Your storage, sampled 1 min ago:",
    "home (~): 12.00 GiB on the host (measured 2 h ago), room not measured since the last start",
    "disks: system disk 1.00 GiB of 4.00 GiB (1.50 GiB on the host)  Docker 2.00 GiB of 10.00 GiB (3.00 GiB on the host)",
  ]);
  expect(restarted).not.toContain("room for");
  // A system in memory was that boot's too.
  expect(await call({ sibling: { ...before, storage: { ...storage, root: "memory", system: null } } }, "sibling", PLACED, "boot-2")).not.toContain("system (in memory)");
  // The next probe, in the new boot: its room is shown.
  expect(await call({ sibling: { ...before, boot: "boot-2", home: { left: 4 * GiB } } }, "sibling", PLACED, "boot-2")).toContain("room for about 4.00 GiB more until its next restart (estimate)");
  // A boot that cannot be read, or a sample with none on record: not called a restart.
  for (const text of [await call({ sibling: before }, "sibling", PLACED, null), await call({ sibling: { ...before, boot: undefined } })]) {
    expect(text).toContain("home (~): 12.00 GiB on the host (measured 2 h ago), current room unknown (can't verify the VM's start)\n");
    expect(text).not.toContain("room for");
    expect(text).not.toContain("since the last start");
  }
});
