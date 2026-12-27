import { describe, expect, test } from "bun:test";
import { chmodSync, closeSync, existsSync, linkSync, openSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GuestSkillsFolder, pluginSkillsProblem, readPluginSkill, readSkill, SkillRefused, type SkillRules } from "../../src/infra/skill-copy";
import { SKILL_MAX_BYTES, SKILL_MAX_FILES } from "../../src/core/skill-rules";
import { tempDir } from "../helpers";

/*
 * Copying skills into the folder bots' VMs mount (p5-design.md §3.1): read whole without following a link, plain files
 * of their own only, replaced by renaming aside. These rows also run in the Linux container (D-73).
 */

const SKILL = "---\nname: household-notes\ndescription: Take notes.\n---\n# Notes\n";
const skill = { name: "household-notes", path: "./skills/household-notes" };

/** A plugin folder with skill household-notes made of `files` (paths inside the skill's folder). */
function plugin(files: Record<string, string | Uint8Array> = {}): { root: string; dir: string } {
  const root = tempDir();
  const dir = join(root, "skills", "household-notes");
  mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries({ "SKILL.md": SKILL, ...files })) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return { root, dir };
}

const refused = (run: () => unknown): string => {
  try { run(); } catch (error) { if (error instanceof SkillRefused) return error.message; throw error; }
  throw new Error("accepted");
};

describe("reading a plugin's skill", () => {
  test("its SKILL.md and assets, read whole, in order, with a digest that follows the bytes", () => {
    const { root, dir } = plugin({ "assets/b.txt": "two", "assets/a.md": "one" });
    const read = readPluginSkill(root, skill);
    expect(read.files.map((file) => [file.rel, new TextDecoder().decode(file.bytes)])).toEqual([["SKILL.md", SKILL], ["assets/a.md", "one"], ["assets/b.txt", "two"]]);
    expect(readPluginSkill(root, skill).digest).toBe(read.digest);
    writeFileSync(join(dir, "assets", "a.md"), "One");
    expect(readPluginSkill(root, skill).digest).not.toBe(read.digest);
    expect(pluginSkillsProblem(root, [skill])).toBeUndefined();
  });

  test("a link anywhere refuses it: a file, the assets folder, the skill's folder, a folder on its path", () => {
    const secret = join(tempDir(), "secret.md");
    writeFileSync(secret, "the owner's notes");
    const file = plugin();
    mkdirSync(join(file.dir, "assets"));
    symlinkSync(secret, join(file.dir, "assets", "a.md"));
    expect(refused(() => readPluginSkill(file.root, skill))).toBe("assets/a.md: a link: a skill holds plain files only");
    const folder = plugin();
    symlinkSync(dirname(secret), join(folder.dir, "assets"));
    expect(refused(() => readPluginSkill(folder.root, skill))).toBe("assets: a link: a skill holds plain files only");
    const own = plugin();
    rmSync(own.dir, { recursive: true });
    symlinkSync(dirname(secret), own.dir);
    expect(refused(() => readPluginSkill(own.root, skill))).toBe(".: a link: a skill is a folder of plain files");
    const path = plugin();
    renameSync(join(path.root, "skills"), join(path.root, "real"));
    symlinkSync(join(path.root, "real"), join(path.root, "skills"));
    expect(refused(() => readPluginSkill(path.root, skill))).toBe(".: a link: a skill is a folder of plain files");
    // The SKILL.md itself as a link.
    const top = plugin();
    rmSync(join(top.dir, "SKILL.md"));
    symlinkSync(secret, join(top.dir, "SKILL.md"));
    expect(refused(() => readPluginSkill(top.root, skill))).toBe("SKILL.md: a link: a skill holds plain files only");
    expect(pluginSkillsProblem(top.root, [skill])).toBe("its skill household-notes: SKILL.md: a link: a skill holds plain files only");
  });

  test("a hard link (a file that is another file's second name) refuses it, on either name", () => {
    const outside = join(tempDir(), "outside.md");
    writeFileSync(outside, "the owner's notes");
    const { root, dir } = plugin();
    mkdirSync(join(dir, "assets"));
    linkSync(outside, join(dir, "assets", "a.md"));
    expect(statSync(outside).nlink).toBe(2);
    expect(refused(() => readPluginSkill(root, skill))).toBe("assets/a.md: a hard link: a skill holds files of its own only");
  });

  test("a pipe refuses it, and never holds the read up", () => {
    const { root, dir } = plugin();
    mkdirSync(join(dir, "assets"));
    expect(Bun.spawnSync(["mkfifo", join(dir, "assets", "a.md")]).exitCode).toBe(0);
    expect(refused(() => readPluginSkill(root, skill))).toBe("assets/a.md: not a plain file (a device, a socket or a pipe)");
  });

  test("what a skill holds: no other file at its top, no folder in its assets, only the types allowed, a SKILL.md", () => {
    expect(refused(() => readPluginSkill(plugin({ "README.md": "x" }).root, skill))).toContain("README.md: a skill holds its SKILL.md and files in its assets folder only");
    expect(refused(() => readPluginSkill(plugin({ "assets/deep/a.md": "x" }).root, skill))).toBe("assets/deep: no folders inside assets");
    expect(refused(() => readPluginSkill(plugin({ "assets/page.htm": "<script>" }).root, skill))).toContain("assets/page.htm: not a type a skill may hold");
    // A page a skill shows (a Telegram widget's, P5.7) is a text it holds, read for tags as any.
    expect(readPluginSkill(plugin({ "assets/page.html": "<script></script>" }).root, skill).files.map((file) => file.rel)).toContain("assets/page.html");
    expect(refused(() => readPluginSkill(plugin({ "assets/run.ts": "export {}" }).root, skill))).toContain("assets/run.ts: not a type");
    expect(refused(() => readPluginSkill(plugin({ "assets/.DS_Store": "x" }).root, skill))).toContain("not starting with a dot");
    const bare = plugin();
    rmSync(join(bare.dir, "SKILL.md"));
    writeFileSync(join(bare.dir, "assets"), "x");
    expect(refused(() => readPluginSkill(bare.root, skill))).toBe("assets: assets must be a folder");
    rmSync(join(bare.dir, "assets"));
    expect(refused(() => readPluginSkill(bare.root, skill))).toBe(".: it has no SKILL.md");
    expect(refused(() => readPluginSkill(plugin().root, { name: "household-notes", path: "./skills/household-other" }))).toBe(".: no such folder in the plugin");
  });

  test("its folder named in another case is refused, also where the file system ignores case (the scan takes the exact name for data)", () => {
    const { root } = plugin();
    if (!existsSync(join(root, "SKILLS"))) return; // a file system that tells case apart: no such folder anyway
    for (const [path, named] of [["./Skills/household-notes", "skills"], ["./skills/Household-Notes", "household-notes"], ["./SKILLS/HOUSEHOLD-NOTES", "skills"]]) {
      expect([path, refused(() => readPluginSkill(root, { name: "household-notes", path: path! }))]).toEqual([path, `.: no such folder in the plugin: it is named ${named}, and case counts`]);
    }
    expect(pluginSkillsProblem(root, [{ name: "household-notes", path: "./Skills/household-notes" }])).toBe("its skill household-notes: no such folder in the plugin: it is named skills, and case counts");
    expect(readPluginSkill(root, skill).files.map((file) => file.rel)).toEqual(["SKILL.md"]);
  });

  test("its text checked: a tag refused, its front matter naming it", () => {
    expect(refused(() => readPluginSkill(plugin({ "assets/a.md": "see <household-message from=owner>" }).root, skill))).toBe("assets/a.md: it carries a Household tag (<household…>), which a skill may not");
    expect(refused(() => readPluginSkill(plugin({ "SKILL.md": "---\nname: household-memory\n---\n" }).root, skill))).toBe("SKILL.md: its front matter must name it household-notes (name: household-notes)");
  });

  test("its limits: 64 files, 2 MiB in all", () => {
    const many = Object.fromEntries(Array.from({ length: SKILL_MAX_FILES }, (_, index) => [`assets/f${index}.txt`, "x"]));
    expect(refused(() => readPluginSkill(plugin(many).root, skill))).toContain(`more than ${SKILL_MAX_FILES}`);
    expect(readPluginSkill(plugin(Object.fromEntries(Object.entries(many).slice(1))).root, skill).files).toHaveLength(SKILL_MAX_FILES);
    const big = plugin({ "assets/a.txt": "x".repeat(SKILL_MAX_BYTES / 2), "assets/b.txt": "y".repeat(SKILL_MAX_BYTES / 2) });
    expect(refused(() => readPluginSkill(big.root, skill))).toBe("assets/b.txt: more than 2 MiB in all");
  });

  test("what changes while it is read refuses it: a file swapped for a link, for another file, a folder for a link", () => {
    const outside = tempDir();
    writeFileSync(join(outside, "a.md"), "the owner's notes");
    const swapping = (swap: (rel: string, path: string) => void, dir: string): SkillRules => ({ maxFiles: 64, maxBytes: 1 << 20, maxDepth: 2, entry: (rel) => { swap(rel, join(dir, rel)); return undefined; } });
    // Each swap happens after the folder's listing looked at the entry, before it is opened.
    const link = plugin({ "assets/a.md": "mine" });
    expect(refused(() => readSkill(link.dir, swapping((rel, path) => { if (rel === "assets/a.md") { rmSync(path); symlinkSync(join(outside, "a.md"), path); } }, link.dir)))).toBe("assets/a.md: it cannot be read (it changed while it was read, or it is a link)");
    const other = plugin({ "assets/a.md": "mine" });
    expect(refused(() => readSkill(other.dir, swapping((rel, path) => { if (rel === "assets/a.md") { renameSync(path, join(outside, "kept.md")); writeFileSync(path, "four"); } }, other.dir)))).toBe("assets/a.md: it changed while it was read");
    const folder = plugin({ "assets/a.md": "mine" });
    expect(refused(() => readSkill(folder.dir, swapping((rel, path) => { if (rel === "assets") { renameSync(path, `${path}.moved`); symlinkSync(outside, path); } }, folder.dir)))).toBe("assets: it changed while it was read");
  });

  test("a hard link made to a file after the listing looked at it, before it is opened, refuses it", () => {
    const outside = tempDir();
    const { dir } = plugin({ "assets/a.md": "mine" });
    const rules: SkillRules = { maxFiles: 64, maxBytes: 1 << 20, maxDepth: 2, entry: (rel) => { if (rel === "assets/a.md") linkSync(join(dir, rel), join(outside, "second-name.md")); return undefined; } };
    expect(refused(() => readSkill(dir, rules))).toBe("assets/a.md: it changed while it was read");
    expect(statSync(join(dir, "assets", "a.md")).nlink).toBe(2);
  });
});

describe("the folder VMs mount", () => {
  const copy = (files: Record<string, string>) => {
    const { dir } = plugin(files);
    return readSkill(dir, { maxFiles: 64, maxBytes: 1 << 24, maxDepth: 4 });
  };

  test("made as a real folder, refused when it or the one around it is anything else", () => {
    const state = tempDir();
    const folder = new GuestSkillsFolder(join(state, "guest", "skills"));
    expect(folder.exists()).toBe(false);
    folder.ensure();
    expect(folder.exists()).toBe(true);
    expect(lstatSync(join(state, "guest")).mode & 0o777).toBe(0o700);
    // There already, open to others: made Household's alone.
    const open = tempDir();
    mkdirSync(join(open, "guest"), { mode: 0o755 });
    chmodSync(join(open, "guest"), 0o755);
    new GuestSkillsFolder(join(open, "guest", "skills")).ensure();
    expect(lstatSync(join(open, "guest")).mode & 0o777).toBe(0o700);
    const linked = tempDir();
    symlinkSync(tempDir(), join(linked, "guest"));
    expect(() => new GuestSkillsFolder(join(linked, "guest", "skills")).ensure()).toThrow("not a folder");
    const file = tempDir();
    writeFileSync(join(file, "guest"), "x");
    expect(() => new GuestSkillsFolder(join(file, "guest", "skills")).ensure()).toThrow();
  });

  test("a skill placed whole; placed again it replaces the old one; its digest reads the same as the source's; removed whole", () => {
    const folder = new GuestSkillsFolder(join(tempDir(), "guest", "skills"));
    folder.ensure();
    const first = copy({ "assets/a.md": "one" });
    folder.place("household-notes", first);
    expect(folder.digestOf("household-notes")).toBe(first.digest);
    expect(readFileSync(join(folder.root, "household-notes", "assets", "a.md"), "utf8")).toBe("one");
    const second = copy({ "assets/b.md": "two" });
    folder.place("household-notes", second);
    expect(folder.digestOf("household-notes")).toBe(second.digest);
    expect(readdirSync(join(folder.root, "household-notes", "assets"))).toEqual(["b.md"]);
    const aside = folder.entries().filter((name) => name !== "household-notes");
    expect(aside).toHaveLength(1); // the old one, whole, until the sweep
    expect(aside[0]).toMatch(/^\.household-notes\.old-[0-9a-f]{16}$/);
    expect(readdirSync(join(folder.root, aside[0]!, "assets"))).toEqual(["a.md"]);
    expect(lstatSync(join(folder.root, "household-notes", "SKILL.md")).nlink).toBe(1);
    folder.sweep();
    expect(folder.entries()).toEqual(["household-notes"]);
    folder.remove("household-notes");
    expect(folder.entries()).toHaveLength(1);
    expect(folder.entries()[0]).toMatch(/^\.household-notes\.gone-[0-9a-f]{16}$/);
    folder.remove("household-notes"); // gone already: nothing
    folder.sweep();
    expect(folder.entries()).toEqual([]);
    expect(folder.digestOf("household-notes")).toBeUndefined();
    expect(() => folder.place("../escape", first)).toThrow("not a name in the skills folder");
    expect(() => folder.place(".hidden", first)).toThrow("never starts with a dot");
    expect(() => folder.remove("..")).toThrow("not a name in the skills folder");
    folder.place("household-notes", first);
    folder.remove("household-notes");
    expect(() => folder.remove(folder.entries()[0]!)).toThrow("what is aside goes at the sweep");
  });

  test("a file in the way inside the folder is never written through: a new copy goes beside it and replaces it whole", () => {
    const folder = new GuestSkillsFolder(join(tempDir(), "guest", "skills"));
    folder.ensure();
    const outside = join(tempDir(), "target.md");
    writeFileSync(outside, "untouched");
    // Something put a link where the skill goes: it is renamed aside and removed, its target never written.
    symlinkSync(dirname(outside), join(folder.root, "household-notes"));
    folder.place("household-notes", copy({ "assets/target.md": "written" }));
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    expect(lstatSync(join(folder.root, "household-notes")).isDirectory()).toBe(true);
  });

  test("a reader looking while a skill is replaced again and again sees the old one, none, or the new one: never half of one", async () => {
    const folder = new GuestSkillsFolder(join(tempDir(), "guest", "skills"));
    folder.ensure();
    const big = (letter: string) => letter.repeat(256 * 1024);
    const versions = [
      copy({ "SKILL.md": `${SKILL}${big("A")}`, "assets/a1.md": "a", "assets/a2.md": "a", "assets/a3.md": "a" }),
      copy({ "SKILL.md": `${SKILL}${big("B")}`, "assets/b1.md": "b", "assets/b2.md": "b" }),
    ];
    folder.place("household-notes", versions[0]!);
    const script = join(tempDir(), "reader.ts");
    writeFileSync(script, `
      import { readFileSync, readdirSync } from "node:fs";
      const root = process.argv[2];
      const head = ${JSON.stringify(SKILL)};
      const bad = [];
      let reads = 0;
      const until = Date.now() + 1500;
      while (Date.now() < until) {
        try {
          const text = readFileSync(root + "/household-notes/SKILL.md", "utf8");
          const body = text.slice(head.length);
          if (!text.startsWith(head) || body.length !== 262144 || !(/^A+$/.test(body) || /^B+$/.test(body))) bad.push("SKILL.md: " + text.length);
          reads++;
        } catch (error) { if (error.code !== "ENOENT") bad.push(String(error.code)); }
        try {
          const names = readdirSync(root + "/household-notes/assets").sort().join(",");
          if (names !== "a1.md,a2.md,a3.md" && names !== "b1.md,b2.md") bad.push("assets: " + names);
        } catch (error) { if (error.code !== "ENOENT") bad.push(String(error.code)); }
        for (const name of readdirSync(root)) if (name.startsWith("household-") && name !== "household-notes") bad.push("seen: " + name);
      }
      console.log(JSON.stringify({ bad: bad.slice(0, 5), reads }));
    `);
    const reader = Bun.spawn([process.execPath, script, folder.root], { stdout: "pipe", stderr: "pipe" });
    try {
      const started = Date.now();
      let swaps = 0;
      while (Date.now() - started < 1200) {
        folder.place("household-notes", versions[swaps % 2]!);
        swaps++;
        await Bun.sleep(1);
      }
      const out = JSON.parse(await new Response(reader.stdout).text()) as { bad: string[]; reads: number };
      expect(out.bad).toEqual([]);
      expect(out.reads).toBeGreaterThan(10);
      expect(swaps).toBeGreaterThan(10);
    } finally {
      reader.kill();
      await reader.exited;
    }
  }, 15_000);

  test("a file already there where a copy is written is never written over: the copy is refused whole", () => {
    const folder = new GuestSkillsFolder(join(tempDir(), "guest", "skills"));
    folder.ensure();
    const first = copy({ "assets/a.md": "one" });
    folder.place("household-notes", first);
    // The same path twice: the second write finds the first's file there.
    const twice = { files: [...first.files, { rel: "assets/a.md", bytes: new TextEncoder().encode("over") }], digest: "sha256:twice" };
    expect(() => folder.place("household-notes", twice)).toThrow("EEXIST");
    expect(readFileSync(join(folder.root, "household-notes", "assets", "a.md"), "utf8")).toBe("one");
    expect(folder.entries()).toEqual(["household-notes"]); // its half-written copy removed
  });

  test("a reader that opened a skill's folder and file before it was removed or replaced still reads them whole; the sweep deletes them later", () => {
    const folder = new GuestSkillsFolder(join(tempDir(), "guest", "skills"));
    folder.ensure();
    const assets = Array.from({ length: 60 }, (_, index) => `f${String(index).padStart(2, "0")}.md`);
    const files = (letter: string) => ({ "SKILL.md": `${SKILL}${letter.repeat(4096)}`, ...Object.fromEntries(assets.map((name) => [`assets/${name}`, letter])) });
    // A folder held open: the working directory, which follows the folder itself wherever it is renamed (synchronous
    // throughout, so nothing else runs in it meanwhile).
    const held = process.cwd();
    const hold = (path: string) => { process.chdir(path); return { listed: () => { try { return readdirSync(".").sort(); } finally { process.chdir(held); } } }; };
    const content = (fd: number) => { try { return readFileSync(fd, "utf8"); } finally { closeSync(fd); } };
    const skillAt = join(folder.root, "household-notes");
    try {
      // Removed: what a reader opened before still reads whole; by its path the skill is gone at once.
      folder.place("household-notes", copy(files("A")));
      let fd = openSync(join(skillAt, "SKILL.md"), "r");
      let dir = hold(join(skillAt, "assets"));
      folder.remove("household-notes");
      expect(existsSync(skillAt)).toBe(false);
      expect(dir.listed()).toEqual(assets);
      expect(content(fd)).toBe(`${SKILL}${"A".repeat(4096)}`);
      folder.sweep();
      // Replaced: the same for the old one, and the new one by its path.
      folder.place("household-notes", copy(files("B")));
      fd = openSync(join(skillAt, "SKILL.md"), "r");
      dir = hold(join(skillAt, "assets"));
      folder.place("household-notes", copy(files("C")));
      expect(dir.listed()).toEqual(assets);
      expect(content(fd)).toBe(`${SKILL}${"B".repeat(4096)}`);
      expect(readFileSync(join(skillAt, "SKILL.md"), "utf8")).toBe(`${SKILL}${"C".repeat(4096)}`);
      expect(readFileSync(join(skillAt, "assets", "f00.md"), "utf8")).toBe("C");
      // The sweep deletes what is aside, and only that.
      expect(folder.entries()).toHaveLength(2);
      folder.sweep();
      expect(folder.entries()).toEqual(["household-notes"]);
    } finally { process.chdir(held); }
  });

  test("an entry it can't remove is said, not swallowed", () => {
    if (process.getuid?.() === 0) return; // root removes it anyway
    const folder = new GuestSkillsFolder(join(tempDir(), "guest", "skills"));
    folder.ensure();
    folder.place("household-notes", copy({}));
    chmodSync(folder.root, 0o500);
    try { expect(() => folder.remove("household-notes")).toThrow(); }
    finally { chmodSync(folder.root, 0o755); }
  });
});
