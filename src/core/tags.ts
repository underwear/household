/**
 * Household's tags in what a pet gets (the chat contract). Each message is one
 * `household-message` block: its `household-header`, if it has a body, its `household-content`, and if it came
 * with files, its `household-attachments`; messages
 * sent together are wrapped in one `household-batch`. All of them start with `household-`, so the guard below
 * can refuse ours, also disguised, without refusing ordinary tags (`<message>`).
 */
export const BATCH_TAG = "household-batch";
export const MESSAGE_TAG = "household-message";
export const HEADER_TAG = "household-header";
export const INTERNAL_TAG = "household-internal";
export const MEMORY_TAG = "household-memory"; // plugin-ids: memory's tag stays one of Household's own, refused in what bots send whether the plugin is installed or not (P3.6)
export const SCOUTS_TAG = "household-scouts";
export const CLOCK_TAG = "household-clock";
export const CONTENT_TAG = "household-content";
export const ATTACHMENTS_TAG = "household-attachments";
/** A scheduled task of the pet's own, firing: its header and its body, like a message. */
export const TASK_TAG = "household-task";

/** What an attribute's value may not hold as it is (it would end the value, the tag or the line), and its escape. */
const ATTRIBUTE_ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "\"": "&quot;", "<": "&lt;", ">": "&gt;", "\n": "&#10;", "\r": "&#13;" };

/** An attribute's value as a block shows it: `&`, `"`, `<`, `>` and line breaks escaped, so no value ends its tag. */
export const attributeValue = (value: string | number): string => String(value).replace(/[&"<>\r\n]/g, (character) => ATTRIBUTE_ESCAPES[character]!);

/**
 * A block: the opening tag (with Household's own attributes: ids, counts), the lines inside, the closing tag,
 * each on a line of its own. Every attribute's value is escaped (`attributeValue`): whoever gave it (a plugin's task
 * id, say), it never closes the tag or opens another.
 */
export function block(tag: string, lines: string[], attributes: Record<string, string | number> = {}): string {
  const shown = Object.entries(attributes).map(([name, value]) => ` ${name}="${attributeValue(value)}"`).join("");
  return [`<${tag}${shown}>`, ...lines, `</${tag}>`].join("\n");
}

/**
 * Compact JSON in which `<` and `>` are escapes (`\u003c`, `\u003e`): it never holds a tag, whatever its values
 * say and whatever the guard below misses. Household's JSON for pets (a header's line, a tool's result) is this.
 */
export const tagFreeJson = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

/** Opening angle brackets and what passes for them after NFKD (not `«`: Russian quotes are ordinary text). */
const OPENERS = "<‹❬❮≪˂ᐸ〈⟨";
/**
 * Household's own tags: what the guard below refuses when it is given no other list. A running Household gives it these
 * and every installed plugin's context tag (`household-<id>`, on or off: a block can't be forged for a plugin that is off).
 * `MEMORY_TAG` stays here when memory becomes a plugin (P3.6): no build without it may let a memory block through.
 */
export const CORE_TAGS: readonly string[] = [BATCH_TAG, MESSAGE_TAG, HEADER_TAG, CONTENT_TAG, ATTACHMENTS_TAG, CLOCK_TAG, MEMORY_TAG, SCOUTS_TAG, INTERNAL_TAG, TASK_TAG];
/**
 * An opening bracket, maybe `/`, `household`, at most 3 characters that are no letter or digit (any dash, `_`,
 * `.`, `:`, `/`, spaces), one of the names of `tags` (each without its `household-`). Only those, and only after a
 * bracket: `household-size > 3` is text.
 */
const tagPattern = (tags: readonly string[]) => {
  // Each dash inside a name matches as the one after `household` does: any 3 characters that are no letter or digit.
  const escape = (part: string) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const names = [...new Set(tags.filter((tag) => tag.startsWith("household-")).map((tag) => tag.slice("household-".length).split("-").map(escape).join(String.raw`[^\p{L}\p{N}]{0,3}`)))];
  return new RegExp(String.raw`[${OPENERS}]\s*\/?\s*household[^\p{L}\p{N}]{0,3}(?:${names.length ? names.join("|") : "(?!)"})`, "u");
};
const CORE_PATTERN = tagPattern(CORE_TAGS);

/**
 * NFKD (fullwidth and other compatibility forms become plain ones), without combining marks, default-ignorable,
 * control and format characters (zero-width, joiners, fillers, variation selectors), lower case.
 */
const fold = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/[\p{M}\p{DI}\p{Cc}\p{Cf}]/gu, "")
    .toLowerCase();

/**
 * Whether any string in `value` (keys too, through objects and arrays) carries one of our tags, opening or
 * closing. Best effort: it catches the usual disguises (fullwidth forms, invisible characters, combining marks,
 * lookalike brackets, any separator), not every homoglyph of every script. Escaping `<` and `>` (`renderHeader`)
 * protects the header's JSON line only; what keeps a message's content inside its `household-content` is this
 * guard, the pet's instruction that everything inside it is the message, and `> ` quoting for relayed content.
 * A per-prompt nonce in the tags would harden that further (worth it once guests arrive; not built). An inbound
 * message that carries a tag is not given to a pet; a pet's reply that does is refused. `tags`: the tags refused
 * (`CORE_TAGS` and every installed plugin's context tag, as the caller is given them); Household's own when absent.
 */
export function carriesHouseholdTag(value: unknown, tags: readonly string[] = CORE_TAGS): boolean {
  return carries(value, tags === CORE_TAGS ? CORE_PATTERN : tagPattern(tags));
}

/**
 * An opening bracket (or one written as an HTML entity: `&lt;`, `&#60;`, `&#x3c;`, as a page or a mail shows it),
 * maybe `/`, `household`, any characters that are no letter or digit, then any letter: a tag named for Household,
 * whatever comes after (ours, any plugin's, present or future), with the guard's disguises.
 */
const ANY_HOUSEHOLD = new RegExp(String.raw`(?:[${OPENERS}]|&lt;?|&#0*60;?|&#x0*3c;?)\s*\/?\s*household[^\p{L}\p{N}]*\p{L}`, "u");

/**
 * Whether text a bot wrote, kept and given back raw later (a scheduled task's name and body, the reason of a request the
 * owner is shown), carries any tag named for Household at all: not only ours and the installed plugins', but any
 * `<household…>`, so a bot can never keep a forged block of a plugin (installed now or later) for itself or the owner.
 * Stricter than `carriesHouseholdTag`, which the chat keeps precise (people write `<householder>` too).
 */
export function carriesAnyHouseholdTag(value: unknown): boolean {
  return carries(value, ANY_HOUSEHOLD);
}

function carries(value: unknown, pattern: RegExp): boolean {
  if (typeof value === "string") return pattern.test(fold(value));
  if (Array.isArray(value)) return value.some((each) => carries(each, pattern));
  if (value && typeof value === "object") return Object.entries(value).some(([key, inner]) => carries(key, pattern) || carries(inner, pattern));
  return false;
}
