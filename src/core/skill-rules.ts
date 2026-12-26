import { carriesAnyHouseholdTag } from "./tags";

/*
 * The rules of a plugin's skills (`household.guest.skills`, grant `guest-skills`, p5-design.md §3.1): what a skill's
 * folder may hold and what its files may say. Pure: the bytes come from infra/skill-copy.ts, which reads them without
 * following a link and refuses anything but a plain file of its own. A skill is text a bot reads: it grants nothing, so
 * what these rules keep out is forgery (a Household tag), exposure (anything but a skill's own small files) and size.
 */

/** The most skills one plugin gives bots. */
export const GUEST_SKILLS_MAX = 8;
/** The most files one skill of a plugin holds (its SKILL.md included), and the most bytes they come to. */
export const SKILL_MAX_FILES = 64;
export const SKILL_MAX_BYTES = 2 * 1024 * 1024;
/** The longest a skill's name is. */
export const SKILL_NAME_MAX = 64;

/** A skill's name, as its folder is named: `household-` and lower-case words joined by dashes. */
export const SKILL_NAME = /^household-[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Whether `name` is a skill's name Household places (`SKILL_NAME`, within `SKILL_NAME_MAX`). */
export const isSkillName = (name: string): boolean => name.length <= SKILL_NAME_MAX && SKILL_NAME.test(name);

/** The skill's own file, at its folder's top. */
export const SKILL_FILE = "SKILL.md";
/** The folder its other files are in: plain files, no folders inside. */
export const SKILL_ASSETS = "assets";
/** The extensions of the text files a skill may hold: each read for Household's tags. */
const TEXT_EXTENSIONS: readonly string[] = [".md", ".txt", ".json", ".svg"];
/** The images a skill may hold, by extension, each with the bytes it starts with. */
const IMAGES: ReadonlyMap<string, readonly number[]> = new Map([
  [".png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  [".jpg", [0xff, 0xd8, 0xff]],
]);
/** An asset's file name: letters, digits, `.`, `_` and `-`, not starting with a dot. */
const ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const extensionOf = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot) : "";
};

/**
 * Why `name` may not be one of plugin `id`'s skills, or undefined: `household-<id>`, `household-<id>-<word>`, or a name
 * Household's registry keeps for the id from before it was a plugin (`legacy`: cron's `household-schedule`). Who else
 * holds a name (Household's own skills, another installed plugin) is the host's to say.
 */
export function pluginSkillNameProblem(name: string, id: string, legacy: readonly string[] = []): string | undefined {
  if (legacy.includes(name)) return undefined;
  if (!isSkillName(name)) return `its folder's name is the skill's name: household- and lower-case letters, digits and single dashes, at most ${SKILL_NAME_MAX} characters`;
  const own = `household-${id}`;
  if (name === own) return undefined;
  if (name.startsWith(`${own}-`) && /^[a-z0-9]{1,30}$/.test(name.slice(own.length + 1))) return undefined;
  return `a plugin's skills are named after it: ${own}, or ${own}-<word>`;
}

/**
 * Why a skill may not hold an entry at `rel` (a path inside its folder, `/`-separated), or undefined: its SKILL.md, its
 * assets folder, and plain files directly in that folder with an allowed name and extension.
 */
export function skillEntryProblem(rel: string, directory: boolean): string | undefined {
  if (rel === SKILL_ASSETS) return directory ? undefined : `${SKILL_ASSETS} must be a folder`;
  if (rel === SKILL_FILE) return directory ? `${SKILL_FILE} must be a file` : undefined;
  const parts = rel.split("/");
  if (parts.length !== 2 || parts[0] !== SKILL_ASSETS) return `a skill holds its ${SKILL_FILE} and files in its ${SKILL_ASSETS} folder only`;
  if (directory) return `no folders inside ${SKILL_ASSETS}`;
  const name = parts[1]!;
  if (!ASSET_NAME.test(name)) return "a file's name is letters, digits, ., _ and -, not starting with a dot";
  const extension = extensionOf(name).toLowerCase();
  if (!TEXT_EXTENSIONS.includes(extension) && !IMAGES.has(extension)) return `not a type a skill may hold (${[...TEXT_EXTENSIONS, ...IMAGES.keys()].join(", ")})`;
  return undefined;
}

/** The `name` its front matter gives (`---` lines at the top of a SKILL.md), or undefined when it gives none. */
export function frontMatterName(text: string): string | undefined {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0] !== "---") return undefined;
  for (const line of lines.slice(1, 60)) {
    if (line === "---") return undefined;
    const match = /^name:\s*(.*?)\s*$/.exec(line);
    if (match) return match[1]!.replace(/^(["'])(.*)\1$/, "$2");
  }
  return undefined;
}

/**
 * Why the file at `rel` of skill `name`, with these bytes, may not be given to bots, or undefined. Text is UTF-8 that
 * carries no Household tag (`carriesAnyHouseholdTag`: any `<household…>`, not only today's); an image starts as one; the
 * SKILL.md's front matter names the skill as its folder does.
 */
export function skillFileProblem(name: string, rel: string, bytes: Uint8Array): string | undefined {
  const extension = extensionOf(rel.split("/").at(-1)!).toLowerCase();
  const magic = IMAGES.get(extension);
  if (magic) return magic.every((byte, index) => bytes[index] === byte) ? undefined : `not a ${extension.slice(1).toUpperCase()} image`;
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return "not UTF-8 text"; }
  if (carriesAnyHouseholdTag(text)) return "it carries a Household tag (<household…>), which a skill may not";
  if (rel === SKILL_FILE && frontMatterName(text) !== name) return `its front matter must name it ${name} (name: ${name})`;
  return undefined;
}
