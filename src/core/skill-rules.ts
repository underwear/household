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
/**
 * The extensions of the text files a skill may hold: each read for Household's tags. HTML is an example a skill shows (a
 * Telegram widget's page): text for the bot, never opened by Household; its character references are read as the tags'
 * guard reads Markdown's and SVG's.
 */
const TEXT_EXTENSIONS: readonly string[] = [".md", ".txt", ".json", ".svg", ".html"];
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

/** The most lines a SKILL.md's front matter runs to, its closing `---` included: one not closed by then is refused. */
export const FRONT_MATTER_MAX_LINES = 200;

/**
 * A SKILL.md's front matter (`---` lines at its top), read to its closing `---`: each `name` it gives, in order, its key
 * quoted or not (`name:`, `"name":`, `'name' :`), and whether it is closed within `FRONT_MATTER_MAX_LINES`. Undefined
 * when the text has none. More than one name is refused, since a harness may read the last where Household read the first.
 */
function readFrontMatter(text: string): { names: string[]; closed: boolean } | undefined {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/, FRONT_MATTER_MAX_LINES);
  if (lines[0] !== "---") return undefined;
  const names: string[] = [];
  for (const line of lines.slice(1)) {
    if (line === "---") return { names, closed: true };
    const match = /^(?:name|"name"|'name')\s*:\s*(.*?)\s*$/.exec(line);
    if (match) names.push(match[1]!.replace(/^(["'])(.*)\1$/, "$2"));
  }
  return { names, closed: false };
}

/** Each `name` a SKILL.md's front matter gives, in order (`readFrontMatter`). */
export const frontMatterNames = (text: string): string[] => readFrontMatter(text)?.names ?? [];

/** The one `name` its front matter gives, or undefined when it gives none or more than one. */
export function frontMatterName(text: string): string | undefined {
  const names = frontMatterNames(text);
  return names.length === 1 ? names[0] : undefined;
}

/**
 * Named character references that may stand for a character the tag guard looks at before `household`'s end: an opening
 * bracket, a slash, or a letter (letters with an accent or in another style are `LETTER_REFERENCE`'s). Every other named
 * reference is dropped before the guard (it is a space or nothing there, or no part of a tag), which can only bring a
 * bracket nearer to `household`: never a tag less.
 */
const NAMED_REFERENCES: ReadonlyMap<string, string> = new Map([
  ...["lt", "LT", "nvlt", "nlt", "nless", "NotLess"].map((name) => [name, "<"] as const),
  ...["Lt", "ll", "NestedLessLess", "nLt", "nLtv", "NotLessLess", "lsaquo", "lang", "langle", "LeftAngleBracket"].map((name) => [name, "‹"] as const),
  ["gt", ">"], ["GT", ">"], ["amp", "&"], ["AMP", "&"], ["quot", '"'], ["QUOT", '"'], ["apos", "'"], ["sol", "/"],
  ...["planckh", "hamilt", "HilbertSpace", "Poincareplane", "quaternions"].map((name) => [name, "h"] as const),
  ...["ell", "lagran", "Laplacetrf"].map((name) => [name, "l"] as const),
  ...["order", "orderof", "ordm"].map((name) => [name, "o"] as const),
  ...["oS", "circledS"].map((name) => [name, "s"] as const),
  ...["ee", "ExponentialE", "exponentiale", "expectation"].map((name) => [name, "e"] as const),
  ...["dd", "DD", "DifferentialD", "CapitalDifferentialD"].map((name) => [name, "d"] as const),
]);
/** A named reference to a letter with an accent or in another style (`&ocirc;`, `&hopf;`, `&Uuml;`): that letter. */
const LETTER_REFERENCE = /^([A-Za-z])(?:acute|grave|circ|uml|tilde|ring|caron|cedil|macr|ogon|dblac|breve|dot|opf|scr|fr|strok)$/;
/** Named references HTML reads without their `;` too (`&lt`, `&ocirc`), the ones the guard cares about; a `;` after one is its own. */
const LEGACY_REFERENCE = /&(lt|LT|gt|GT|amp|AMP|quot|QUOT|ordm|[A-Za-z](?:acute|grave|circ|uml|tilde|ring|cedil));?/g;

const fromCodePoint = (code: number) => (Number.isInteger(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : "");
const namedReference = (name: string) => NAMED_REFERENCES.get(name) ?? LETTER_REFERENCE.exec(name)?.[1] ?? "";

/**
 * `text` read with its XML and HTML character references decoded, for the guard to look at each reading: once with its
 * decimal and hex references (`&#104;`, `&#x68`, zeros in front included) and its named ones (`&lt;`, `&hopf;`) decoded,
 * as a page or a picture shows it, so `&amp;lt;` reads `&lt;`; then with the named ones HTML reads without a `;` too.
 * Unknown named references are dropped.
 */
export function characterReferenceReadings(text: string): [string, string] {
  const decoded = text
    .replace(/&#(?:[xX]0*([0-9a-fA-F]{1,8})|0*([0-9]{1,10}));?/g, (_, hex: string | undefined, decimal: string | undefined) => fromCodePoint(hex ? Number.parseInt(hex, 16) : Number(decimal)))
    .replace(/&([A-Za-z][A-Za-z0-9]{0,31});/g, (_, name: string) => namedReference(name));
  return [decoded, decoded.replace(LEGACY_REFERENCE, (_, name: string) => namedReference(name))];
}

/** `text` with JSON's `\uXXXX` escapes decoded, as a reader of the file sees them (a key JSON.parse drops included). */
const decodeJsonEscapes = (text: string) => text.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));

/** Bytes read one character per byte (ISO 8859-1): what an image's bytes say as text. */
function latin1(bytes: Uint8Array): string {
  let text = "";
  for (let at = 0; at < bytes.length; at += 8192) text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return text;
}

const TAGGED = "it carries a Household tag (<household…>), which a skill may not";

/**
 * Why the file at `rel` of skill `name`, with these bytes, may not be given to bots, or undefined. Text is UTF-8 that
 * carries no Household tag (`carriesAnyHouseholdTag`: any `<household…>`, not only today's), also when its encoding
 * hides one: a JSON file is valid JSON whose strings carry none either, and Markdown and SVG carry none once their
 * character references are decoded (an SVG has no DOCTYPE, so no entities of its own). An image starts as one and carries no tag
 * in its bytes. The SKILL.md's front matter names the skill as its folder does.
 */
export function skillFileProblem(name: string, rel: string, bytes: Uint8Array): string | undefined {
  const extension = extensionOf(rel.split("/").at(-1)!).toLowerCase();
  const magic = IMAGES.get(extension);
  if (magic) {
    if (!magic.every((byte, index) => bytes[index] === byte)) return `not a ${extension.slice(1).toUpperCase()} image`;
    return carriesAnyHouseholdTag(latin1(bytes)) ? TAGGED : undefined;
  }
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return "not UTF-8 text"; }
  if (carriesAnyHouseholdTag(text)) return TAGGED;
  if (extension === ".json") {
    let value: unknown;
    try { value = JSON.parse(text); } catch { return "not valid JSON"; }
    if (carriesAnyHouseholdTag(value) || carriesAnyHouseholdTag(decodeJsonEscapes(text))) return TAGGED;
  }
  if (extension === ".svg" && /<!(?:DOCTYPE|ENTITY)/i.test(text)) return "an SVG of a skill has no DOCTYPE and declares no entities";
  if ((extension === ".md" || extension === ".svg" || extension === ".html") && carriesAnyHouseholdTag(characterReferenceReadings(text))) return TAGGED;
  const front = rel === SKILL_FILE ? readFrontMatter(text) : undefined;
  if (front && !front.closed) return `its front matter is not closed (---) within ${FRONT_MATTER_MAX_LINES} lines`;
  if (front && front.names.length > 1) return "its front matter gives more than one name";
  if (rel === SKILL_FILE && frontMatterName(text) !== name) return `its front matter must name it ${name} (name: ${name})`;
  return undefined;
}
