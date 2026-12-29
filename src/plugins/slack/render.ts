import type { Choices, PluginLib, StatusView } from "../../plugin-api/index.ts";

/** What refuses a post Slack cannot show, in words for the bot whose post it is (`lib.userError`). */
export type Refuse = Pick<PluginLib, "userError">;

export const escapeSlack = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/**
 * Household's own command examples as Slack users type them (`/stop` → `!stop`: Slack keeps slash commands for
 * itself). Only a command written as code by Household (`<code>` in a card, a backtick span in a plain notice): never
 * a bot's or anyone else's text, quoted or not, which the owner must see as it is.
 */
export const slackCommandsHtml = (html: string) => html.replace(/<code>(\/(?:secret|stop)\b[^<]*)<\/code>/g, (_match, inner: string) => `<code>!${inner.slice(1)}</code>`);
export const slackCommandsPlain = (text: string) => text.replace(/`\/(secret|stop)\b([^`\n]*)`/g, "`!$1$2`");
export const plainHtml = (text: string) => text.replace(/<br\s*\/?\s*>/gi, "\n").replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
/** Keep explicit links, but do not let a model's prose ping workspace-wide or user-group mentions. */
export const quietMarkdown = (text: string) => text.replace(/<!(?:here|channel|everyone|subteam\^[^>]*)>/g, match => escapeSlack(match));
export const cut = (text: string, length: number) => [...text].slice(0, length).join("");
/** `labelled`: a notice of Household's (a card), whose lines are labelled; a line cut there goes on under its label. */
export function pieces(lib: Refuse, text: string, limit = 2800, labelled = false): string[] {
  if (!text.trim()) throw lib.userError("Nothing to post: the text is empty");
  const rest = [...text];
  const result: string[] = [];
  while (rest.length) {
    if (rest.length <= limit) { result.push(rest.splice(0).join("")); break; }
    // At a line's end, so a quote stays a quote: each of its lines keeps its own "> ".
    const newline = rest.slice(0, limit).lastIndexOf("\n");
    if (newline > 0) { result.push(rest.splice(0, newline + 1).join("")); continue; }
    // One line longer than a post: cut at a space when there is one. The rest of a quoted line stays quoted; the rest
    // of any other line (a card's «Label: value») is said to go on, under its label: no post starts with bare text.
    const quoted = rest[0] === ">" && rest[1] === " ";
    const line = rest.slice(0, Math.min(rest.length, limit)).join("");
    // A line cut before goes on under its own label once: never «(continued) (continued) …».
    const label = /^(?:\(continued\) )?([^:\n]{1,60}): /.exec(line)?.[1];
    const space = rest.slice(0, limit).lastIndexOf(" ");
    const cut = space > limit / 2 ? space + 1 : limit;
    result.push(rest.splice(0, cut).join(""));
    if (rest.length && (quoted || labelled)) rest.unshift(...(quoted ? "> " : `(continued) ${label ? `${label}: ` : ""}`));
  }
  return result;
}
/** A tag as Household gives one (`Choices.tag`): carried in each button's value after its index; anything else left out. */
const TAG = /^[A-Za-z0-9_-]{16,32}$/;

/**
 * The index (as Household writes it: no leading zero) and the tag (when there is one) a button's value names; undefined
 * for anything else (a value Household never made, or not text at all).
 */
export function choiceValue(value: unknown): { index: number; tag?: string } | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^(0|[1-9]\d{0,2})(?:\.([A-Za-z0-9_-]{16,32}))?$/.exec(value);
  return match ? { index: Number(match[1]), ...(match[2] === undefined ? {} : { tag: match[2] }) } : undefined;
}

export function choiceBlocks(lib: Refuse, choices: Choices = []): object[] {
  const labels = choices.flat();
  const tag = typeof choices.tag === "string" && TAG.test(choices.tag) ? `.${choices.tag}` : "";
  const primary = /^(Run|Continue|Save|Yes, save|Yes, update|Запустить|Продолжить|Сохранить)$/i.test(labels[0] ?? "");
  const blocks: object[] = [];
  // Telegram keyboard rows are not Slack layout rows. Keep a compact action bar and let Slack wrap it.
  for (let offset = 0; offset < labels.length; offset += 5) {
    blocks.push({ type: "actions", elements: labels.slice(offset, offset + 5).map((label, within) => {
      const index = offset + within;
      return {
        type: "button", action_id: `household_choice_${index}`, value: `${index}${tag}`,
        text: { type: "plain_text", text: cut(label || "Choose", 75), emoji: true },
        ...(index === 0 && /^Yes, delete$/i.test(label) ? { style: "danger" } : index === 0 && primary ? { style: "primary" } : {}),
      };
    }) });
  }
  if (blocks.length > 40) throw lib.userError("Too many Slack button rows");
  return blocks;
}
export function blocks(lib: Refuse, text: string, choices?: Choices, note?: string): object[] {
  return [
    ...pieces(lib, quietMarkdown(text)).map(text => ({ type: "section", text: { type: "mrkdwn", text, verbatim: true } })),
    ...(note ? [{ type: "context", elements: [{ type: "plain_text", text: cut(note, 2000), emoji: true }] }] : []),
    ...choiceBlocks(lib, choices),
  ];
}
export function statusText(view: StatusView): string {
  return escapeSlack(cut(view.state === "working" ? `⏳ ${view.line}` : view.title, 2500));
}
