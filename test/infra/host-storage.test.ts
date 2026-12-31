import { expect, test } from "bun:test";
import { chmodSync, closeSync, linkSync, mkdirSync, openSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { containedFile, folderSize, imageUse } from "../../src/infra/host-storage";
import { MicrosandboxRuntime } from "../../src/infra/microsandbox-runtime";
import { tempDir } from "../helpers";

/** A sparse file: `size` long, with `written` bytes actually written at its start. */
function sparse(path: string, size: number, written: number) {
  const fd = openSync(path, "w");
  if (written) writeSync(fd, Buffer.alloc(written, 1), 0, written, 0);
  writeSync(fd, Buffer.from([1]), 0, 1, size - 1);
  closeSync(fd);
}
/** A qcow2 image's header (magic, version, the virtual size at byte 24) and a little data: a small file of a big disk. */
function qcow2(path: string, virtual: number) {
  const header = Buffer.alloc(4096);
  Buffer.from([0x51, 0x46, 0x49, 0xfb]).copy(header);
  header.writeUInt32BE(3, 4);
  header.writeBigUInt64BE(BigInt(virtual), 24);
  writeFileSync(path, header);
}
const GiB = 1024 ** 3, MiB = 1024 ** 2;

test("a disk image counts what was written to it on the host, and holds a disk of its own size", async () => {
  const dir = tempDir();
  sparse(join(dir, "disk.raw"), GiB, 4 * MiB);
  const raw = (await imageUse(join(dir, "disk.raw")))!;
  expect(raw.size).toBe(GiB);
  expect(raw.bytes).toBeGreaterThanOrEqual(4 * MiB);
  expect(raw.bytes).toBeLessThan(64 * MiB); // a 1 GiB file that is mostly a hole
  qcow2(join(dir, "upper.qcow2"), 8 * GiB);
  expect(await imageUse(join(dir, "upper.qcow2"))).toMatchObject({ size: 8 * GiB });
  expect(await imageUse(dir)).toBeNull(); // a folder is not an image
  expect(await imageUse(join(dir, "missing"))).toBeNull();
});

test("a file counts only when it is a real file that stays inside its folder", async () => {
  const root = tempDir(), folder = join(root, "vm"), outside = join(root, "outside.raw");
  mkdirSync(join(folder, "sub"), { recursive: true });
  writeFileSync(join(folder, "sub", "upper.ext4"), "x");
  writeFileSync(outside, "x");
  symlinkSync(outside, join(folder, "link.raw"));
  symlinkSync(root, join(folder, "up"));
  expect(await containedFile(join(folder, "sub", "upper.ext4"), folder)).toBeString();
  expect(await containedFile(join(folder, "link.raw"), folder)).toBeUndefined(); // a link, even to a file
  expect(await containedFile(join(folder, "up", "outside.raw"), folder)).toBeUndefined(); // through a linked folder
  expect(await containedFile(join(folder, "..", "outside.raw"), folder)).toBeUndefined();
  expect(await containedFile(join(folder, "sub"), folder)).toBeUndefined();
});

test("a home's size is du's total: hard links once, links not followed; unreadable parts make it partial", async () => {
  const home = join(tempDir(), "home");
  mkdirSync(join(home, "deep", "er"), { recursive: true });
  writeFileSync(join(home, "deep", "er", "big"), Buffer.alloc(3 * MiB, 1));
  linkSync(join(home, "deep", "er", "big"), join(home, "same"));
  const outside = join(tempDir(), "outside");
  writeFileSync(outside, Buffer.alloc(8 * MiB, 1));
  symlinkSync(outside, join(home, "link"));
  const size = (await folderSize(home)) as { bytes: number; partial: boolean };
  expect(size.partial).toBe(false);
  expect(size.bytes).toBeGreaterThanOrEqual(3 * MiB);
  expect(size.bytes).toBeLessThan(6 * MiB);
  expect(await folderSize(home, { nice: null })).toEqual(size); // without nice, the same
  mkdirSync(join(home, "locked", "inner"), { recursive: true });
  chmodSync(join(home, "locked"), 0);
  try { expect(await folderSize(home)).toMatchObject({ partial: true }); } finally { chmodSync(join(home, "locked"), 0o700); }
  expect(await folderSize(join(tempDir(), "missing"))).toBeNull();
  const linked = join(tempDir(), "linked");
  symlinkSync(home, linked);
  expect(await folderSize(linked)).toBeNull();
});

test("a walk that runs out of time is too large to measure; a stopped one is not measured", async () => {
  const home = tempDir();
  // A walk that never ends: the wrapper in front of du (where `nice` goes) never starts it. A real du with a 1 ms
  // bound raced its timer, and on a fast runner finished first (measured, not too large).
  const stuck = join(tempDir(), "stuck");
  writeFileSync(stuck, "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  const started = Date.now();
  expect(await folderSize(home, { timeoutMs: 50, nice: stuck })).toEqual({ tooLarge: true });
  expect(Date.now() - started).toBeLessThan(10_000); // given up at its bound, the walk killed: never waited out
  const stop = new AbortController();
  stop.abort();
  expect(await folderSize(home, { signal: stop.signal })).toBeNull();
});

/** A fake msb state: a VM's folder with its root-disk and mounts records, a Docker volume, a homes folder. */
function msbState() {
  const root = tempDir(), sandboxes = join(root, "sandboxes"), volumes = join(root, "volumes"), homesDir = join(root, "homes");
  const sandbox = join(sandboxes, "household.work.owl"), volume = join(volumes, "household.work.owl.docker"), home = join(homesDir, "household.work.owl.home");
  for (const dir of [sandbox, volume, home]) mkdirSync(dir, { recursive: true });
  sparse(join(sandbox, "upper.ext4"), 4 * GiB, 2 * MiB);
  const elsewhere = join(root, "shared.ext4");
  writeFileSync(elsewhere, Buffer.alloc(16 * MiB, 1));
  writeFileSync(join(sandbox, "root-disk.json"), JSON.stringify({ layout: "managed-upper", layers: [{ path: join(sandbox, "upper.ext4"), format: "raw" }, { path: elsewhere }, { path: "relative.ext4" }] }));
  writeFileSync(join(sandbox, "external-mounts.json"), JSON.stringify({ mounts: ["etc_househo_1:/somewhere/ca.crt:ro,uid=1000,gid=1000,quota=4096", `home_agent_e08c2bf6:${realpathSync(home)}:uid=1000,gid=1000,quota=4096`] }));
  sparse(join(volume, "disk.raw"), 20 * GiB, MiB); // an older disk, bigger than today's default
  sparse(join(volume, "stale.raw"), 40 * GiB, MiB); // a bigger file beside it is not the disk
  let msbCalls = 0;
  const runtime = new MicrosandboxRuntime({ msb: "msb", builder: { buildImage: async () => "", exportImage: async () => {}, cancel() {} }, homesDir, msbDirs: { sandboxes, volumes }, proxyPort: 3128, relayPort: 8080,
    run: async () => { msbCalls++; return { ok: false, stdout: "", stderr: "" }; } });
  return { root, sandboxes, volumes, sandbox, volume, home, elsewhere, runtime, msbCalls: () => msbCalls };
}

test("which boot a VM is in comes from msb's record in its folder, checked, without msb", async () => {
  const env = msbState();
  const runtime = join(env.sandbox, "runtime"), file = join(runtime, "runtime-boot-id");
  const boot = `boot_${"0123456789abcdef".repeat(2)}`;
  expect(await env.runtime.runtimeBootId("household.work.owl")).toBeNull(); // none on record
  mkdirSync(runtime);
  writeFileSync(file, `${boot}\n`);
  expect(await env.runtime.runtimeBootId("household.work.owl")).toBe(boot);
  writeFileSync(file, `boot_${"A".repeat(32)}`); // not msb's form
  expect(await env.runtime.runtimeBootId("household.work.owl")).toBeNull();
  writeFileSync(file, `${boot}\n${"x".repeat(100)}`); // more than the id
  expect(await env.runtime.runtimeBootId("household.work.owl")).toBeNull();
  // A link is not the record, nor is a file reached through a linked folder.
  const outside = join(env.root, "boot-id");
  writeFileSync(outside, boot);
  rmSync(file); symlinkSync(outside, file);
  expect(await env.runtime.runtimeBootId("household.work.owl")).toBeNull();
  const other = join(env.root, "other-runtime");
  mkdirSync(other); writeFileSync(join(other, "runtime-boot-id"), boot);
  rmSync(runtime, { recursive: true }); symlinkSync(other, runtime); // the runtime folder itself a link out
  expect(await env.runtime.runtimeBootId("household.work.owl")).toBeNull();
  expect(await env.runtime.runtimeBootId("household.work.gone")).toBeNull();
  await expect(env.runtime.runtimeBootId("../escape")).rejects.toThrow();
  expect(env.msbCalls()).toBe(0);
});

test("msb's files tell what a VM's root layer and Docker disk take on the host and their real sizes, without msb or the VM", async () => {
  const env = msbState();
  const use = await env.runtime.diskUse("household.work.owl", "household.work.owl.docker");
  expect(use.system).toEqual((await imageUse(join(env.sandbox, "upper.ext4")))!); // only its own layers, never a file elsewhere
  expect(use.system!.size).toBe(4 * GiB);
  expect(use.docker!.size).toBe(20 * GiB); // its active image's size, not an assumed 10 GiB nor the largest file
  expect(use.docker!.bytes).toBe((await imageUse(join(env.volume, "disk.raw")))!.bytes + (await imageUse(join(env.volume, "stale.raw")))!.bytes);
  expect(use.docker!.bytes).toBeLessThan(64 * MiB);
  expect(await env.runtime.diskUse("household.work.gone", "household.work.gone.docker")).toEqual({ system: null, docker: null });
  await expect(env.runtime.diskUse("../escape", "x")).rejects.toThrow();
  expect(await env.runtime.homeMountTag("household.work.owl", "household.work.owl.home")).toBe("home_agent_e08c2bf6");
  expect(await env.runtime.homeMountTag("household.work.owl", "household.work.other.home")).toBeNull();
  expect(await env.runtime.homeFree("household.work.owl.home")).toBeGreaterThan(0);
  expect(await env.runtime.homeFree("household.work.none.home")).toBeNull();
  expect((await env.runtime.hostFree()).map((each) => each.holds)).toEqual([["homes", "system", "docker"]]); // one volume holds all
  // Which incarnation a VM is: its folder's identity, the same until it is made again.
  const id = await env.runtime.vmFolderId("household.work.owl");
  expect(id).toMatch(/^\d+:\d+:\d+$/);
  expect(await env.runtime.vmFolderId("household.work.owl")).toBe(id);
  rmSync(env.sandbox, { recursive: true }); mkdirSync(env.sandbox);
  expect(await env.runtime.vmFolderId("household.work.owl")).not.toBe(id);
  expect(await env.runtime.vmFolderId("household.work.gone")).toBeNull();
  expect(env.msbCalls()).toBe(0);
});

test("nothing outside a VM's or a volume's own folder is counted: linked folders, records and layers are refused", async () => {
  const env = msbState();
  // A record that is a link, or a layer reached through one, counts nothing.
  const record = join(env.root, "record.json");
  writeFileSync(record, JSON.stringify({ layers: [{ path: env.elsewhere }] }));
  rmSync(join(env.sandbox, "root-disk.json"));
  symlinkSync(record, join(env.sandbox, "root-disk.json"));
  expect((await env.runtime.diskUse("household.work.owl", "household.work.owl.docker")).system).toBeNull();
  rmSync(join(env.sandbox, "root-disk.json"));
  symlinkSync(env.root, join(env.sandbox, "up"));
  writeFileSync(join(env.sandbox, "root-disk.json"), JSON.stringify({ layers: [{ path: join(env.sandbox, "up", "shared.ext4") }] }));
  expect((await env.runtime.diskUse("household.work.owl", "household.work.owl.docker")).system).toBeNull();
  // A VM's or a volume's folder that is a link elsewhere is not its own.
  const away = join(tempDir(), "away");
  mkdirSync(away);
  sparse(join(away, "disk.raw"), GiB, MiB);
  symlinkSync(away, join(env.volumes, "household.work.fox.docker"));
  symlinkSync(env.sandbox, join(env.sandboxes, "household.work.fox"));
  expect(await env.runtime.diskUse("household.work.fox", "household.work.fox.docker")).toEqual({ system: null, docker: null });
  // A mounts record of a VM folder that is not its own is not read.
  expect(await env.runtime.homeMountTag("household.work.fox", "household.work.owl.home")).toBeNull();
});

test("what holds a VM's root is told on the host by the configuration it runs with: a tmpfs upper is memory, a disk image disk", async () => {
  const { rootBackingOf } = await import("../../src/infra/microsandbox-runtime");
  const { MicrosandboxStorageWatch } = await import("../../src/infra/microsandbox-paths");
  expect(rootBackingOf({ Oci: { root_disk: { kind: "tmpfs" } } })).toBe("memory");
  expect(rootBackingOf({ Oci: {} })).toBe("disk"); // none: msb's managed ext4 upper
  expect(rootBackingOf({ Oci: { root_disk: { kind: "managed" } } })).toBe("disk");
  expect(rootBackingOf({ Oci: { root_disk: { kind: "disk-image" } } })).toBe("disk");
  expect(rootBackingOf({ Oci: { root_disk: { kind: "flat" } } })).toBe("disk");
  expect(rootBackingOf({ DiskImage: { path: "/x.raw" } })).toBe("disk");
  expect(rootBackingOf({ Bind: { path: "/x" } })).toBeNull();
  expect(rootBackingOf(null)).toBeNull();
  // Read from msb's inspection, its active configuration first (one staged for the next start does not count yet).
  let active: unknown = { image: { Oci: { reference: "img", root_disk: { kind: "tmpfs" } } } };
  const runtime = new MicrosandboxRuntime({ msb: "msb", builder: { buildImage: async () => "", exportImage: async () => {}, cancel() {} }, homesDir: tempDir(), proxyPort: 3128, relayPort: 8080,
    storage: new MicrosandboxStorageWatch({ env: { MSB_HOME: "/nonexistent-msb-home" }, options: { managedFile: null } }),
    run: async (command) => {
      const args = command.slice(1);
      if (args[0] === "--version") return { ok: true, stdout: "msb 0.7.13\n", stderr: "" };
      if (args[0] === "list") return { ok: true, stdout: JSON.stringify([{ name: "household.work.owl" }]), stderr: "" };
      return { ok: true, stdout: JSON.stringify({ name: "household.work.owl", status: "Stopped", config: { labels: {}, image: { Oci: { reference: "img" } } }, active_config: active }), stderr: "" };
    } });
  expect((await runtime.machine("household.work.owl"))!.root).toBe("memory");
  active = null;
  expect((await runtime.machine("household.work.owl"))!.root).toBe("disk"); // the desired configuration: msb's managed upper
});
