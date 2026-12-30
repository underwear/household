import { test, expect } from "bun:test";
import { mkdtemp, readdir, rm, stat, mkdir, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GUEST_SCOUT_VALUES, legacySkillFolders, SCOUT_SETUP, SCOUT_VALUE_ROOT, ScoutStorage, scoutValueCommand } from "../../src/infra/scout-storage";

async function withRoot(run: (root: string, storage: ScoutStorage) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "scout-storage-"));
  try { await run(root, new ScoutStorage(root)); } finally { await rm(root, { recursive: true, force: true }); }
}

test("a run gets an empty home of its own (work/out for its files), and nothing else on the host: no skills, no values", () => withRoot(async (_root, storage) => {
  const { homePath } = await storage.prepare("work", "sc-a");
  expect(await readdir(join(homePath, ".."))).toEqual(["home"]);
  expect(await readdir(homePath)).toEqual(["work"]);
  expect(await readdir(join(homePath, "work"))).toEqual(["out"]);
  expect((await stat(join(homePath, ".."))).mode & 0o777).toBe(0o700);
  // Each identity is single-use: a second run of one id never merges into the first one's tree.
  await expect(storage.prepare("work", "sc-a")).rejects.toThrow("already exists");
  await storage.deleteRun("work", "sc-a");
  await expect(stat(storage.runPath("work", "sc-a"))).rejects.toThrow();
}));

test("a value goes into the VM on stdin, never among the command's arguments, into a memory-backed folder only the agent's user reads", () => {
  const command = scoutValueCommand("passport_number");
  expect(command.slice(0, 2)).toEqual(["sh", "-c"]);
  expect(command.slice(-2)).toEqual([GUEST_SCOUT_VALUES, "passport_number"]);
  const script = command[2]!;
  expect(script).toContain("sudo -n sh -c");
  expect(script).toContain("mount -t tmpfs");
  expect(script).toContain('[ "$(stat -f -c %T "$dir" 2>/dev/null || true)" != tmpfs ]'); // a tmpfs already (a /run on one) is used as it is
  expect(script).toContain('chmod 0700 "$dir"');
  expect(script).toContain("chmod 0600");
  expect(script).toContain("cat >"); // the value is read from stdin
  for (const bad of ["../etc", "Passport", "a b", "", "x".repeat(33)]) expect(() => scoutValueCommand(bad)).toThrow("Invalid scout value name");
});

test("root's part writes a value only into a memory-backed folder: not one after mounting, or none it can tell, and nothing is read or written", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scout-values-"));
  try {
    const bin = join(dir, "bin"), values = join(dir, "secrets");
    await mkdir(bin);
    // Fakes for what only a VM has: `stat -f` says what `FS` holds; `mount` records that it ran.
    await writeFile(join(bin, "stat"), `#!/bin/sh\n[ -n "$FS" ] || exit 1\necho "$FS"\n`, { mode: 0o755 });
    await writeFile(join(bin, "mount"), `#!/bin/sh\necho mounted >> "${join(dir, "mounts")}"\n`, { mode: 0o755 });
    const run = async (fs: string) => {
      const proc = Bun.spawn(["sh", "-c", SCOUT_VALUE_ROOT, "household", values, String(process.getuid!()), String(process.getgid!()), "city"], { env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, FS: fs }, stdin: new TextEncoder().encode("Andorra"), stdout: "pipe", stderr: "pipe" });
      return { code: await proc.exited, err: await new Response(proc.stderr).text() };
    };
    for (const fs of ["ext2/ext3", ""]) {
      const refused = await run(fs);
      expect([fs, refused.code, refused.err]).toEqual([fs, 1, `household: ${values} is not memory-backed: nothing written\n`]);
      expect(await readdir(values)).toEqual([]);
    }
    expect((await Bun.file(join(dir, "mounts")).text()).trim().split("\n")).toEqual(["mounted", "mounted"]); // it tried, each time
    const written = await run("tmpfs");
    expect(written.code).toBe(0);
    expect(await Bun.file(join(values, "city")).text()).toBe("Andorra");
    expect((await stat(join(values, "city"))).mode & 0o777).toBe(0o600);
    expect((await stat(values)).mode & 0o777).toBe(0o700);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("what runs before a scout's agent is only the /work link: nothing installs, nothing else runs", () => {
  expect(SCOUT_SETUP).toBe('set -e\nln -sfn "$HOME/work" /work 2>/dev/null || sudo -n ln -sfn "$HOME/work" /work\n');
});

test("earlier capabilities' skills folders are counted per workspace, by their names' pattern only, nothing in them read", () => withRoot(async (root) => {
  const skills = join(root, "capability-skills");
  await mkdir(join(skills, "work", "browser"), { recursive: true });
  await mkdir(join(skills, "work", "heroku-cli"), { recursive: true });
  await mkdir(join(skills, "work", "Not A Name"), { recursive: true });
  await mkdir(join(skills, "home", "media"), { recursive: true });
  await writeFile(join(skills, "work", "file.md"), "not a folder");
  await symlink(join(skills, "home", "media"), join(skills, "work", "linked"));
  expect(Object.fromEntries(legacySkillFolders(root))).toEqual({ work: 2, home: 1 });
  expect(legacySkillFolders(join(root, "none")).size).toBe(0);
}));
