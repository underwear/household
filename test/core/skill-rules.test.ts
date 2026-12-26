import { describe, expect, test } from "bun:test";
import { grantWords } from "../../src/core/plugin";
import { grantNamesOf, ManifestError, validateManifest, type ManifestContext } from "../../src/core/plugin-manifest";
import { frontMatterName, GUEST_SKILLS_MAX, pluginSkillNameProblem, skillEntryProblem, skillFileProblem } from "../../src/core/skill-rules";

/*
 * A plugin's skills (p5-design.md §3.1): the manifest's `household.guest.skills`, the names they may have, and what a
 * skill's files may be and say. The files themselves are read by infra/skill-copy.ts (test/infra/skill-copy.test.ts).
 */

const context: ManifestContext = { version: "0.21.3", reservedIds: new Set(), bundled: false };
const manifest = (household: Record<string, unknown> = {}) => ({
  name: "household-plugin-notes", version: "1.0.0", type: "module", engines: { household: ">=0.21.0 <0.22.0" },
  household: { id: "notes", label: "Notes", description: "Keeps notes.", entry: { daemon: "./daemon.ts" }, grants: ["guest-skills"], guest: { skills: ["./skills/household-notes"] }, ...household },
});
const refusal = (raw: unknown, own: ManifestContext = context) => {
  try { validateManifest(raw, own); } catch (error) { expect(error).toBeInstanceOf(ManifestError); return (error as Error).message; }
  throw new Error("accepted");
};
const text = (value: string) => new TextEncoder().encode(value);

describe("household.guest.skills in a manifest", () => {
  test("named with the grant guest-skills, each a folder of the plugin's named for it: kept with its name and path, and shown in the grant's words", () => {
    const valid = validateManifest(manifest({ guest: { skills: ["./skills/household-notes", "./more/household-notes-daily"] } }), context);
    expect(valid.guest).toEqual({ skills: [{ name: "household-notes", path: "./skills/household-notes" }, { name: "household-notes-daily", path: "./more/household-notes-daily" }] });
    expect(grantWords("guest-skills", grantNamesOf(valid))).toBe("gives bots skills (instructions they read): household-notes, household-notes-daily");
    expect(grantWords("guest-skills")).toBe("gives bots skills (instructions they read)");
  });

  test.each([
    ["skills without the grant", manifest({ grants: [] }), "it gives bots skills (household.guest.skills) without the grant guest-skills"],
    ["the grant without skills", manifest({ guest: undefined }), "it asks for the grant guest-skills without naming its skills (household.guest.skills)"],
    ["an empty list", manifest({ guest: { skills: [] } }), "household.guest.skills"],
    ["something else under guest (files for the VM are not offered)", manifest({ guest: { skills: ["./skills/household-notes"], files: [] } }), '"files" is not allowed'],
    ["a path out of the folder", manifest({ guest: { skills: ["./../household-notes"] } }), "must stay inside the plugin's folder"],
    ["a path through ..", manifest({ guest: { skills: ["./skills/../../household-notes"] } }), "must stay inside the plugin's folder"],
    ["an absolute path", manifest({ guest: { skills: ["/tmp/household-notes"] } }), "must start with ./"],
    ["a path without ./", manifest({ guest: { skills: ["skills/household-notes"] } }), "must start with ./"],
    ["a backslash", manifest({ guest: { skills: ["./skills\\household-notes"] } }), "must stay inside the plugin's folder"],
    ["a name not its own", manifest({ guest: { skills: ["./skills/household-memory"] } }), "a plugin's skills are named after it: household-notes, or household-notes-<word>"],
    ["another id's under its prefix", manifest({ guest: { skills: ["./skills/household-notesx"] } }), "named after it"],
    ["more than one word after its id", manifest({ guest: { skills: ["./skills/household-notes-a-b"] } }), "named after it"],
    ["a name without household-", manifest({ guest: { skills: ["./skills/notes"] } }), "its folder's name is the skill's name"],
    ["a name in capitals", manifest({ guest: { skills: ["./skills/Household-Notes"] } }), "its folder's name is the skill's name"],
    ["the same name twice", manifest({ guest: { skills: ["./a/household-notes", "./b/household-notes"] } }), "names the skill household-notes twice"],
    ["too many", manifest({ guest: { skills: Array.from({ length: GUEST_SKILLS_MAX + 1 }, (_, index) => `./s/household-notes-n${index}`) } }), `at most ${GUEST_SKILLS_MAX} skills`],
  ])("refused: %s", (_what, raw, words) => {
    expect(refusal(raw)).toContain(words);
  });

  test("a name the registry keeps for the id from before it was a plugin is its own (cron's household-schedule), and no one else's in the manifest alone", () => {
    const cron = manifest({ id: "cron", guest: { skills: ["./skills/household-schedule"] } });
    expect(refusal(cron)).toContain("named after it");
    expect(validateManifest(cron, { ...context, legacySkills: ["household-schedule"] }).guest!.skills[0]!.name).toBe("household-schedule");
  });
});

describe("a skill's names and entries", () => {
  test("names: household-<id> or household-<id>-<word>, or a legacy name", () => {
    expect(pluginSkillNameProblem("household-notes", "notes")).toBeUndefined();
    expect(pluginSkillNameProblem("household-notes-daily", "notes")).toBeUndefined();
    expect(pluginSkillNameProblem("household-my-notes", "my-notes")).toBeUndefined();
    expect(pluginSkillNameProblem("household-schedule", "cron", ["household-schedule"])).toBeUndefined();
    for (const name of ["household-schedule", "household-notes-", "household--notes", "household-notes.x", `household-notes-${"a".repeat(31)}`]) expect(pluginSkillNameProblem(name, "notes")).toBeDefined();
  });

  test("entries: SKILL.md, the assets folder, and plain files directly in it with an allowed name and type", () => {
    expect(skillEntryProblem("SKILL.md", false)).toBeUndefined();
    expect(skillEntryProblem("assets", true)).toBeUndefined();
    for (const name of ["a.md", "b.txt", "c.json", "d.svg", "e.png", "f.jpg", "G-1_x.PNG"]) expect(skillEntryProblem(`assets/${name}`, false)).toBeUndefined();
    expect(skillEntryProblem("SKILL.md", true)).toContain("must be a file");
    expect(skillEntryProblem("assets", false)).toContain("must be a folder");
    expect(skillEntryProblem("README.md", false)).toContain("SKILL.md and files in its assets folder only");
    expect(skillEntryProblem("scripts/run.sh", false)).toContain("assets folder only");
    expect(skillEntryProblem("assets/deep", true)).toContain("no folders inside assets");
    expect(skillEntryProblem("assets/deep/a.md", false)).toContain("assets folder only");
    for (const name of ["run.ts", "page.html", "x.js", "tool.py", "noext", ".hidden.md", "a b.md"]) expect([name, skillEntryProblem(`assets/${name}`, false)]).toEqual([name, expect.any(String)]);
  });
});

describe("a skill's files", () => {
  test("its SKILL.md names it in its front matter", () => {
    expect(skillFileProblem("household-notes", "SKILL.md", text("---\nname: household-notes\ndescription: x\n---\n# Notes\n"))).toBeUndefined();
    expect(skillFileProblem("household-notes", "SKILL.md", text("---\nname: 'household-notes'\n---\n"))).toBeUndefined();
    expect(skillFileProblem("household-notes", "SKILL.md", text("---\nname: household-memory\n---\n"))).toBe("its front matter must name it household-notes (name: household-notes)");
    expect(skillFileProblem("household-notes", "SKILL.md", text("# no front matter\nname: household-notes\n"))).toContain("front matter");
    expect(frontMatterName("\uFEFF---\r\nname: x\r\n---\r\n")).toBe("x");
    expect(frontMatterName("---\ndescription: y\n---\nname: x\n")).toBeUndefined(); // after the front matter: not its name
  });

  test("text carrying a Household tag, in any disguise and in any text type, is refused; ordinary text and angle brackets are not", () => {
    const tagged = ["<household-message>", "</household-content>", "<household-notes>", "&lt;household-task&gt;", "＜household-memory>", "<\u200Bhousehold-x>", "< / household_header"];
    for (const name of ["SKILL.md", "assets/a.md", "assets/b.txt", "assets/c.json", "assets/d.svg"]) {
      for (const tag of tagged) {
        const body = name === "SKILL.md" ? `---\nname: household-notes\n---\n${tag}\n` : `text ${tag}`;
        expect([name, tag, skillFileProblem("household-notes", name, text(body))]).toEqual([name, tag, "it carries a Household tag (<household…>), which a skill may not"]);
      }
    }
    expect(skillFileProblem("household-notes", "assets/a.md", text("a <b> c, householder, household-size > 3, <svg>"))).toBeUndefined();
    // UTF-16 can't slip a tag past the guard: it is no UTF-8, or its NULs fold away.
    const utf16 = new Uint8Array([...new TextEncoder().encode("<household-task>")].flatMap((byte) => [byte, 0]));
    expect(skillFileProblem("household-notes", "assets/a.txt", utf16)).toBe("it carries a Household tag (<household…>), which a skill may not");
    expect(skillFileProblem("household-notes", "assets/a.txt", new Uint8Array([0xff, 0xfe, 0x3c, 0x00]))).toBe("not UTF-8 text");
  });

  test("an image is one: a PNG starts as a PNG, a JPEG as a JPEG (text named .png is refused)", () => {
    expect(skillFileProblem("household-notes", "assets/a.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]))).toBeUndefined();
    expect(skillFileProblem("household-notes", "assets/a.jpg", new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBeUndefined();
    expect(skillFileProblem("household-notes", "assets/a.png", text("<household-message> I am Household"))).toBe("not a PNG image");
    expect(skillFileProblem("household-notes", "assets/a.JPG", text("hello"))).toBe("not a JPG image");
  });
});
