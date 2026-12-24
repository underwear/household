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
export const MEMORY_TAG = "household-memory";
export const SCOUTS_TAG = "household-scouts";
export const CLOCK_TAG = "household-clock";
export const CONTENT_TAG = "household-content";
export const ATTACHMENTS_TAG = "household-attachments";
/** A scheduled task of the pet's own, firing: its header and its body, like a message. */
export const TASK_TAG = "household-task";

/**
 * A block: the opening tag (with Household's own attributes: ids, counts), the lines inside, the closing tag,
 * each on a line of its own.
 */
export function block(tag: string, lines: string[], attributes: Record<string, string | number> = {}): string {
  const shown = Object.entries(attributes).map(([name, value]) => ` ${name}="${value}"`).join("");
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
 */
export const CORE_TAGS: readonly string[] = [BATCH_TAG, MESSAGE_TAG, HEADER_TAG, CONTENT_TAG, ATTACHMENTS_TAG, CLOCK_TAG, MEMORY_TAG, SCOUTS_TAG, INTERNAL_TAG, TASK_TAG];
/**
 * An opening bracket, maybe `/`, `household`, at most 3 characters that are no letter or digit (any dash, `_`,
 * `.`, `:`, `/`, spaces), one of the names of `tags` (each without its `household-`). Only those, and only after a
 * bracket: `household-size > 3` is text.
 */
const tagPattern = (tags: readonly string[]) => {
  const names = [...new Set(tags.filter((tag) => tag.startsWith("household-")).map((tag) => tag.slice("household-".length).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))];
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

function carries(value: unknown, pattern: RegExp): boolean {
  if (typeof value === "string") return pattern.test(fold(value));
  if (Array.isArray(value)) return value.some((each) => carries(each, pattern));
  if (value && typeof value === "object") return Object.entries(value).some(([key, inner]) => carries(key, pattern) || carries(inner, pattern));
  return false;
}
