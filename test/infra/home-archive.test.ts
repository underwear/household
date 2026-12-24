import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HomeArchive, parseMountTable } from "../../src/infra/home-archive";
import { tempDir } from "../helpers";

const VOLUME = "household.work.sibling.home";
const AT = Date.UTC(2026, 11, 19, 8, 42, 18, 123);

function homes() {
  const root = tempDir();
  const home = join(root, VOLUME);
  mkdirSync(join(home, "work"), { recursive: true });
  writeFileSync(join(home, "work", "notes.md"), "the bot's notes");
  return { root, home, archive: new HomeArchive(root) };
}

test("an archive is named by the bot and the time, never one taken", async () => {
  const { root, archive } = homes();
  expect(await archive.freeArchive("work", "sibling", AT)).toBe("work/sibling-20261219T084218Z");
  mkdirSync(join(root, "archived", "work", "sibling-20261219T084218Z"), { recursive: true });
  expect(await archive.freeArchive("work", "sibling", AT)).toBe("work/sibling-20261219T084218Z-2");
  expect(archive.where("work/sibling-20261219T084218Z")).toBe(join(root, "archived", "work", "sibling-20261219T084218Z"));
});

test("keeping: the memory written whole and private, the home moved in by one rename, once; a home made under the name since is left alone", async () => {
  const { root, home, archive } = homes();
  const name = await archive.freeArchive("work", "sibling", AT);
  await archive.writeArchived(name, "memory.md", "# Memory\n");
  await archive.writeArchived(name, "memory.md", "# Memory, again\n"); // written again (a resumed deletion): replaced whole
  const dir = join(root, "archived", name);
  expect(readFileSync(join(dir, "memory.md"), "utf8")).toBe("# Memory, again\n");
  expect(statSync(join(dir, "memory.md")).mode & 0o777).toBe(0o600);
  expect(readdirSync(dir)).toEqual(["memory.md"]); // no temporary file left
  await archive.keep(VOLUME, name);
  expect(existsSync(home)).toBe(false);
  expect(readFileSync(join(dir, "home", "work", "notes.md"), "utf8")).toBe("the bot's notes");
  // Resumed after the move: a home under the name now is not the archived one, and stays.
  mkdirSync(home);
  writeFileSync(join(home, "new.md"), "the new bot's");
  await archive.keep(VOLUME, name);
  expect(readFileSync(join(home, "new.md"), "utf8")).toBe("the new bot's");
  expect(readFileSync(join(dir, "home", "work", "notes.md"), "utf8")).toBe("the bot's notes");
});

test("deleting: the home set aside by one rename, then removed, folders it made unwritable included, never through a link", async () => {
  const { root, home, archive } = homes();
  const outside = join(tempDir(), "outside.md");
  writeFileSync(outside, "not the bot's");
  symlinkSync(outside, join(home, "work", "link.md"));
  mkdirSync(join(home, "locked", "deep"), { recursive: true });
  writeFileSync(join(home, "locked", "deep", "file"), "x");
  chmodSync(join(home, "locked", "deep"), 0o500);
  chmodSync(join(home, "locked"), 0o500);
  await archive.setAside(VOLUME, "i1");
  expect(existsSync(home)).toBe(false);
  expect(readdirSync(join(root, ".deleting"))).toEqual(["i1"]);
  await archive.setAside(VOLUME, "i1"); // again: nothing (already aside)
  await archive.removeAside("i1");
  await archive.removeAside("i1"); // again: nothing left
  expect(readdirSync(join(root, ".deleting"))).toEqual([]);
  expect(readFileSync(outside, "utf8")).toBe("not the bot's");
});

test("no home (a bot that never ran): nothing to move or refuse; a home that is not a plain folder, or an archive that is not one, is refused", async () => {
  const root = tempDir();
  const archive = new HomeArchive(root);
  expect(await archive.refusal("work", [VOLUME], "keep")).toBeUndefined();
  await archive.keep(VOLUME, "work/sibling-20261219T084218Z");
  await archive.setAside(VOLUME, "i1");
  await archive.removeAside("i1");
  symlinkSync(tempDir(), join(root, VOLUME));
  expect(await archive.refusal("work", [VOLUME], "keep")).toContain("not a plain folder");
  expect(await archive.refusal("work", [VOLUME], "delete")).toContain("not a plain folder");
  // Checked on the real destination: the workspace's archive folder is made to be looked at.
  const plain = homes();
  expect(await plain.archive.refusal("work", [VOLUME], "keep")).toBeUndefined();
  expect(statSync(join(plain.root, "archived", "work")).isDirectory()).toBe(true);
  const blocked = homes();
  writeFileSync(join(blocked.root, "archived"), "");
  expect(await blocked.archive.refusal("work", [VOLUME], "keep")).toContain("is not a plain folder: Household moves nothing there");
  expect(await blocked.archive.refusal("work", [VOLUME], "delete")).toBeUndefined();
  await expect(plain.archive.keep(VOLUME, "../escape")).rejects.toThrow("invalid");
});

test("what is set aside is removed only from a real .deleting of the homes: replaced by a link out of them, nothing there is touched, and the owner is told", async () => {
  const { root, archive } = homes();
  await archive.setAside(VOLUME, "i1");
  const outside = tempDir();
  mkdirSync(join(outside, "i1", "work"), { recursive: true });
  writeFileSync(join(outside, "i1", "work", "notes.md"), "not Household's");
  rmSync(join(root, ".deleting"), { recursive: true });
  symlinkSync(outside, join(root, ".deleting"));
  await expect(archive.removeAside("i1")).rejects.toThrow(`${join(root, ".deleting")} is not a plain folder of Household's homes (a link, or another file system): nothing in it is removed until it is looked at`);
  await expect(archive.sweepAside(["i1"])).rejects.toThrow("is not a plain folder of Household's homes");
  expect(readFileSync(join(outside, "i1", "work", "notes.md"), "utf8")).toBe("not Household's");
});

test("a tree deeper than a path can name, with a locked folder at its bottom, is removed whole; what could not be is left, said, and swept later", async () => {
  const { root, home, archive } = homes();
  // Built as a bot builds it, from inside, one folder at a time: no path to its bottom fits in PATH_MAX.
  const built = Bun.spawnSync(["python3", "-c", `
import os, sys
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY)
for n in range(8):
    name = chr(97 + n) * 200
    os.mkdir(name, dir_fd=fd)
    child = os.open(name, os.O_RDONLY | os.O_DIRECTORY, dir_fd=fd); os.close(fd); fd = child
os.mkdir("locked", dir_fd=fd)
open(os.open("file", os.O_WRONLY | os.O_CREAT, 0o600, dir_fd=os.open("locked", os.O_RDONLY | os.O_DIRECTORY, dir_fd=fd)), "w").write("x")
os.chmod("locked", 0, dir_fd=fd)
`, home]);
  expect(built.exitCode).toBe(0);
  await archive.setAside(VOLUME, "i1");
  await archive.removeAside("i1");
  expect(readdirSync(join(root, ".deleting"))).toEqual([]);
  // One that cannot be removed (here: .deleting made read-only, so nothing in it can go): left, and said.
  mkdirSync(join(root, ".deleting", "i2"));
  writeFileSync(join(root, ".deleting", "i2", "file"), "x");
  chmodSync(join(root, ".deleting"), 0o500);
  try {
    await expect(archive.removeAside("i2")).rejects.toThrow(`${join(root, ".deleting", "i2")} could not be removed yet`);
    expect((await archive.sweepAside(["i2"])).left.map(({ name }) => name)).toEqual(["i2"]);
  } finally { chmodSync(join(root, ".deleting"), 0o700); }
  // Swept on a later try. Only what is recorded as set aside to delete goes: anything else there is left, and said.
  mkdirSync(join(root, ".deleting", "unknown"), { recursive: true });
  expect(await archive.sweepAside(["i2", "i9"])).toEqual({ removed: ["i2"], left: [{ name: "unknown", error: "not recorded as one Household set aside to delete: it is not removed" }], absent: ["i9"] });
  expect(readdirSync(join(root, ".deleting"))).toEqual(["unknown"]);
});

// A real mount (a disk image, attached by the user without root): macOS only, and only where attaching one is allowed;
// elsewhere, or when refused, it says so and checks nothing (the mount-table check below runs everywhere).
test.skipIf(process.platform !== "darwin")("a mount point inside a home set aside is never entered, changed or emptied: it is left, and said", async () => {
  const { root, home, archive } = homes();
  const image = join(tempDir(), "disk.dmg");
  if (Bun.spawnSync(["hdiutil", "create", "-quiet", "-size", "2m", "-fs", "HFS+", "-volname", "household-test", "-layout", "NONE", image], { timeout: 30_000 }).exitCode !== 0) return console.warn("hdiutil create refused: the real-mount check is skipped");
  mkdirSync(join(home, "work", "mnt"), { recursive: true });
  const attached = Bun.spawnSync(["hdiutil", "attach", "-nobrowse", "-mountpoint", join(home, "work", "mnt"), image], { timeout: 30_000 });
  if (attached.exitCode !== 0) return console.warn("hdiutil attach refused: the real-mount check is skipped");
  const device = attached.stdout.toString().trim().split(/\s+/)[0]!;
  /** Where the image is mounted now (its folder moves with the home). */
  const mountedAt = () => Bun.spawnSync(["mount"]).stdout.toString().split("\n").find((line) => line.startsWith(`${device} on `))?.slice(`${device} on `.length).replace(/ \(.*\)$/, "");
  try {
    writeFileSync(join(home, "work", "mnt", "precious.txt"), "not the bot's");
    await archive.setAside(VOLUME, "i1");
    await expect(archive.removeAside("i1")).rejects.toThrow("a mount point is inside it: unmount it, then it is removed");
    expect((await archive.sweepAside(["i1"])).left.map(({ error }) => error)).toEqual(["a mount point is inside it: unmount it, then it is removed"]);
    expect(readFileSync(join(mountedAt()!, "precious.txt"), "utf8")).toBe("not the bot's");
    expect(mountedAt()!.startsWith(realpathSync(join(root, ".deleting")))).toBe(true);
  } finally {
    // A mount whose folder moved is unmounted by its path, then detached (whatever happened above).
    const at = mountedAt();
    if (at) Bun.spawnSync(["umount", "-f", at], { timeout: 30_000 });
    Bun.spawnSync(["hdiutil", "detach", "-quiet", device], { timeout: 30_000 });
  }
  // Unmounted: the rest is removed by the next sweep.
  expect((await archive.sweepAside(["i1"])).left).toEqual([]);
  expect(readdirSync(join(root, ".deleting"))).toEqual([]);
}, 90_000);

test("a mount point inside a home set aside, by the host's mount table (a bind mount is on the same device): nothing in it is touched", async () => {
  const root = tempDir();
  const home = join(root, VOLUME);
  mkdirSync(join(home, "work", "bound"), { recursive: true });
  writeFileSync(join(home, "work", "bound", "precious.txt"), "not the bot's");
  // The mount table as the host reads it: one mount point inside what is set aside, on the same device.
  const archive = new HomeArchive(root, async () => ["/", join(realpathSync(root), ".deleting", "i1", "work", "bound")]);
  await archive.setAside(VOLUME, "i1");
  await expect(archive.removeAside("i1")).rejects.toThrow("a mount point is inside it: unmount it, then it is removed");
  expect(readFileSync(join(root, ".deleting", "i1", "work", "bound", "precious.txt"), "utf8")).toBe("not the bot's");
  // The table read as `mount` prints it, on macOS and on Linux.
  expect(parseMountTable("/dev/disk3s1 on / (apfs, local, journaled)\nmap auto_home on /System/Volumes/Data/home (autofs)\n/dev/sda1 on /mnt/data type ext4 (rw,relatime)\n")).toEqual(["/", "/System/Volumes/Data/home", "/mnt/data"]);
});

test(".deleting itself a mount point (by the host's mount table): nothing in it is read or removed, and the owner is told", async () => {
  const root = tempDir();
  const home = join(root, VOLUME);
  mkdirSync(join(home, "work"), { recursive: true });
  writeFileSync(join(home, "work", "notes.md"), "kept");
  await new HomeArchive(root, async () => ["/"]).setAside(VOLUME, "i1");
  const archive = new HomeArchive(root, async () => ["/", join(realpathSync(root), ".deleting")]);
  await expect(archive.sweepAside(["i1"])).rejects.toThrow("is not a plain folder of Household's homes (a link, or another file system): nothing in it is removed until it is looked at");
  expect(readFileSync(join(root, ".deleting", "i1", "work", "notes.md"), "utf8")).toBe("kept");
});
