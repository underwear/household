import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GUEST_METRICS, HOME_STATFS_SECONDS } from "../../src/infra/guest-metrics";
import { microsandboxMountTag } from "../../src/infra/microsandbox-paths";
import { metricSnapshot } from "../../src/core/metrics";
import { tempDir } from "../helpers";

const TAG = "home_agent_e08c2bf6", DOCKER_ID = "var_lib_doc_ce73cd33";
type Row = { id: number; at: string; kind: string; source: string; device?: string };

/**
 * Runs the probe with its /proc and /sys files from a fixture: mountinfo `rows`; every descriptor the probe opens is
 * on mount `mount` (/proc/self/fdinfo); `serials` are block devices' serials by major:minor; /var/lib/docker is
 * `docker`. `slow` makes the home's statvfs outlast what the probe gives it.
 */
async function probe(args: string[], rows: Row[], { mount = 30, serials = {} as Record<string, string>, docker = "/nonexistent", slow = false, root = "20 1 0:20 / / rw,relatime - overlay overlay rw,lowerdir=/.msb/rootfs/lower,upperdir=/.msb/rootfs/upperfs/upper" } = {}) {
  const fixture = tempDir(), proc = join(fixture, "proc"), sys = join(fixture, "sys");
  mkdirSync(join(proc, "self", "fdinfo"), { recursive: true }); mkdirSync(join(proc, "sys", "kernel", "random"), { recursive: true });
  for (let fd = 0; fd < 64; fd++) writeFileSync(join(proc, "self", "fdinfo", String(fd)), `pos:\t0\nflags:\t02100000\nmnt_id:\t${mount}\n`);
  for (const [device, serial] of Object.entries(serials)) { mkdirSync(join(sys, "dev", "block", device), { recursive: true }); writeFileSync(join(sys, "dev", "block", device, "serial"), `${serial}\n`); }
  writeFileSync(join(proc, "stat"), "cpu  10 0 10 80 0 0 0 0 0 0\ncpu0 10 0 10 80 0 0 0 0 0 0\n");
  writeFileSync(join(proc, "meminfo"), "MemTotal: 1000 kB\nMemAvailable: 500 kB\n");
  writeFileSync(join(proc, "loadavg"), "0.1 0.2 0.3 1/100 42\n");
  writeFileSync(join(proc, "sys", "kernel", "random", "boot_id"), "00000000-0000-4000-8000-000000000001\n");
  writeFileSync(join(proc, "self", "mountinfo"), [root,
    ...rows.map((row) => `${row.id} 20 ${row.device ?? "0:40"} / ${row.at} rw,relatime shared:1 - ${row.kind} ${row.source} rw`)].join("\n") + "\n");
  let script = GUEST_METRICS.replaceAll("'/proc/", `'${proc}/`).replaceAll("'/sys/", `'${sys}/`).replaceAll("'/var/lib/docker'", `'${docker}'`);
  // No image's services either: on a host with Docker installed (a CI runner) the probe would dial its socket and the
  // guest's proxy address, each up to half a second, in every run.
  const services = "shutil.which('dockerd') is not None";
  expect(script).toContain(services);
  script = script.replace(services, "False");
  if (slow) script = script.replace("home_room.append(", `__import__('time').sleep(${HOME_STATFS_SECONDS + 3}) or home_room.append(`);
  const started = Date.now();
  const child = Bun.spawn(["python3", "-c", script, ...args], { stdout: "pipe", stderr: "pipe" });
  const [out] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { snapshot: metricSnapshot.parse(JSON.parse(out)), seconds: (Date.now() - started) / 1000 };
}

test("the probe gives msb's tags as msb makes them", () => {
  expect(microsandboxMountTag("/home/agent")).toBe(TAG);
  expect(microsandboxMountTag("/var/lib/docker")).toBe(DOCKER_ID);
  expect(GUEST_METRICS).toContain(`'${DOCKER_ID}'`);
});

test("the home's allowance comes only from the virtio-fs share of the recorded tag that its open descriptor is on", async () => {
  const home = tempDir();
  const share = { id: 30, at: home, kind: "virtiofs", source: TAG };
  expect((await probe([home, TAG], [share])).snapshot.home!.left).toBeGreaterThan(0);
  expect((await probe([home], [share])).snapshot.home).toBeNull(); // no tag on record: unknown
  expect((await probe([home, TAG], [{ ...share, source: "home_agent_other" }])).snapshot.home).toBeNull(); // another share
  expect((await probe([home, TAG], [{ ...share, kind: "tmpfs" }])).snapshot.home).toBeNull(); // the wrong file system
  expect((await probe([home, TAG], [{ ...share, at: join(home, "x") }])).snapshot.home).toBeNull(); // that mount is not at the home
  // Overmounted: the mount the descriptor is on decides, never the rows' order.
  const over = { id: 31, at: home, kind: "tmpfs", source: "tmpfs" };
  expect((await probe([home, TAG], [share, over], { mount: 31 })).snapshot.home).toBeNull();
  expect((await probe([home, TAG], [over, share], { mount: 31 })).snapshot.home).toBeNull();
  expect((await probe([home, TAG], [over, share], { mount: 30 })).snapshot.home!.left).toBeGreaterThan(0);
  expect((await probe([home, TAG], [share], { mount: 99 })).snapshot.home).toBeNull(); // a mount not in the table
  expect((await probe([], [share])).snapshot.home).toBeNull();
});

test("the Docker disk counts only as an ext4 mount of the virtio disk msb attached for it, by its serial", async () => {
  const disk = tempDir();
  const ext4 = { id: 30, at: disk, kind: "ext4", source: "/dev/vdc", device: "253:32" };
  expect((await probe([], [ext4], { docker: disk, serials: { "253:32": DOCKER_ID } })).snapshot.disks.docker!.total).toBeGreaterThan(0);
  expect((await probe([], [ext4], { docker: disk, serials: { "253:32": "other_disk_1234abcd" } })).snapshot.disks.docker).toBeNull(); // another disk
  expect((await probe([], [ext4], { docker: disk })).snapshot.disks.docker).toBeNull(); // a device that cannot be told
  expect((await probe([], [{ ...ext4, kind: "xfs" }], { docker: disk, serials: { "253:32": DOCKER_ID } })).snapshot.disks.docker).toBeNull();
  const over = { id: 31, at: disk, kind: "tmpfs", source: "tmpfs", device: "0:50" };
  expect((await probe([], [ext4, over], { docker: disk, mount: 31, serials: { "253:32": DOCKER_ID } })).snapshot.disks.docker).toBeNull(); // overmounted
  expect((await probe([], [], { docker: disk, serials: { "253:32": DOCKER_ID } })).snapshot.disks.docker).toBeNull(); // nothing mounted there
});

test("a slow first statvfs of the home leaves its allowance unknown, never the other metrics", async () => {
  const home = tempDir();
  const { snapshot, seconds } = await probe([home, TAG], [{ id: 30, at: home, kind: "virtiofs", source: TAG }], { slow: true });
  expect(snapshot.home).toBeNull();
  expect(snapshot.memory).toEqual({ total: 1000 * 1024, available: 500 * 1024 });
  expect(seconds).toBeLessThan(HOME_STATFS_SECONDS + 2.5);
}, 15_000);

test("the root is told a disk or memory by what holds it, through the mount its descriptor is on", async () => {
  const backing = async (root: string, rows: Row[] = []) => (await probe([], rows, { mount: 20, root })).snapshot;
  const overlay = "20 1 0:20 / / rw - overlay overlay rw,lowerdir=/.msb/rootfs/lower,upperdir=/.msb/rootfs/upperfs/upper,workdir=/.msb/rootfs/upperfs/work";
  // A tmpfs root, and an overlay whose upper is a tmpfs: memory.
  const tmpfs = await backing("20 1 0:20 / / rw - tmpfs tmpfs rw,size=2097152k");
  expect(tmpfs.root).toBe("memory");
  expect(tmpfs.disks.system!.total).toBeGreaterThan(0);
  expect((await backing(overlay, [{ id: 21, at: "/.msb/rootfs/upperfs", kind: "tmpfs", source: "tmpfs", device: "0:33" }])).root).toBe("memory");
  // The upper on a block device's ext4 (msb's managed upper), or a root on one: a disk.
  expect((await backing(overlay, [{ id: 21, at: "/.msb/rootfs/upperfs", kind: "ext4", source: "/dev/vdb", device: "253:16" }])).root).toBe("disk");
  expect((await backing("20 1 253:0 / / rw - ext4 /dev/vda rw")).root).toBe("disk");
  // The upper hidden from the guest (msb pivots away from it), or only a share above it: not told.
  expect((await backing(overlay)).root).toBeNull();
  expect((await backing(overlay, [{ id: 22, at: "/.msb", kind: "virtiofs", source: "msb_rt", device: "0:40" }])).root).toBeNull();
});
