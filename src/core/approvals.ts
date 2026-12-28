import { html } from "./card";

/**
 * One fact on an approval card. Its `value` comes from a bot or a third party: on one line after its label (`quote`
 * off: line breaks collapsed, so it can never start a line of its own), or quoted (`quote`: a block of its own, its
 * line breaks kept inside the quote). Either way nothing a bot writes can look like a line of the card's own.
 */
export interface ApprovalFact { label: string; value: string; quote?: boolean }

/**
 * What a bot asks to do in an outside account, as its connector describes it for the owner's card (from the operation
 * and its reviewed parameters: the connector's prepare hook). Two kinds read differently:
 *
 * - `message`: something sent as the owner to someone (a WhatsApp or Slack message, an email): the card asks whether
 *   to send it, quotes the message, and says who it goes to with their number or address.
 * - `change`: anything else (labels, files, events, tasks, reactions): the card asks for the change, says what it
 *   is in Household's words (`action`), then every value it carries.
 *
 * `shown`: the parameters the preview shows (`ConnectorWrites` falls back to the full generic card when any parameter
 * the change carries is not among them: a card never leaves out what will be done).
 */
export type ApprovalPreview =
  | {
    kind: "message";
    /** What is sent, with its article: "a WhatsApp message", "an email", "a file on Slack". */
    what: string;
    /** Who it goes to, as the owner knows them (a name, or the address itself). */
    to: string;
    /** Where it really goes (a phone number, an address), on a line of its own: never only beside a name. */
    address?: string;
    /** The message itself (empty for a file with no caption). */
    text: string;
    /** Whom it is sent as, when not simply the account (an email's send-as address): shown as From, the account after. */
    from?: string;
    facts?: ApprovalFact[];
    shown: readonly string[];
  }
  | {
    kind: "change";
    /** Where it changes: "Gmail", "Google Drive", "Microsoft To Do". */
    where: string;
    /** What it does, in Household's words: "Create an event". */
    action: string;
    facts?: ApprovalFact[];
    shown: readonly string[];
  };

/**
 * A record's detail as a sentence of its own (a list's line, after an id, before the next sentence): its first letter
 * capitalised, and a full stop at its end unless it has one (a detail kept lower-case and open, for a card's «Not sent: »).
 */
export const asSentence = (detail: string): string => {
  const sentence = detail.charAt(0).toUpperCase() + detail.slice(1);
  return sentence === "" || /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
};

/** How a change the owner was asked for ended (`restarted`: Household restarted before it ran, nothing done). */
export type ApprovalResult = "done" | "denied" | "expired" | "failed" | "unknown" | "closed" | "restarted";

/** «09:41» in `timezone` (Household's): when a change was made. */
export const clockTime = (at: Date, timezone?: string): string =>
  new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(timezone ? { timeZone: timezone } : {}) }).format(at);

/** `clockTime` with its seconds («09:41:07»): when something becomes possible (a card's resend), as the cards tell time. */
export const clockSeconds = (at: Date, timezone?: string): string =>
  new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", ...(timezone ? { timeZone: timezone } : {}) }).format(at);

/**
 * Every code point that shows nothing or reorders text: all default-ignorable ones (zero-width characters, joiners,
 * variation selectors, tag characters a text could smuggle data in, the BOM, …), every format character (interlinear
 * annotation marks, …), the bidirectional controls and the blank braille pattern (U+2800); and every C0 and C1 control
 * but a line break and a tab: ESC, CSI (U+009B), BEL, a carriage return… would steer a terminal that shows it (move the
 * cursor over a line, hide text, write the clipboard), never what the owner reads as written.
 */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2800\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u;
const PICTOGRAPHIC = /\p{Extended_Pictographic}/u;
/** An emoji shown as text by default: VS16 after it asks for its emoji presentation (❤ → ❤️). */
const TEXT_EMOJI = /(?=\p{Emoji})\P{Emoji_Presentation}/u;
/** The keycap bases: VS16 after one belongs only to a keycap (1️⃣), which ends in U+20E3. */
const KEYCAP_BASE = /^[0-9#*]$/;
/** A skin-tone modifier (not default-ignorable, part of an emoji). */
const MODIFIER = /[\u{1F3FB}-\u{1F3FF}]/u;

/**
 * Each invisible code point made visible as its code (`⟨U+202E⟩`, `⟨U+E0041⟩`): it shows, and it hides or reorders
 * nothing. Only inside a real emoji sequence do two stay as they are: VS16 (U+FE0F) after an emoji shown as text by
 * default (❤️), or in a keycap (1️⃣); the zero-width joiner (U+200D), once, between two pictographs (👨‍👩‍👧).
 */
export function visible(value: string): string {
  const points = [...value];
  const kept: boolean[] = [];
  return points.map((point, at) => {
    kept[at] = !INVISIBLE.test(point);
    if (kept[at]) return point;
    const before = points[at - 1], after = points[at + 1];
    if (point === "\uFE0F" && before !== undefined && kept[at - 1]) {
      kept[at] = KEYCAP_BASE.test(before) ? after === "\u20E3" : TEXT_EMOJI.test(before);
    } else if (point === "\u200D" && after !== undefined && PICTOGRAPHIC.test(after)) {
      // What it joins to: the pictograph before it, past its own kept VS16 or skin-tone modifier.
      let back = at - 1;
      while (back >= 0 && ((points[back] === "\uFE0F" && kept[back]) || MODIFIER.test(points[back]!))) back--;
      kept[at] = back >= 0 && PICTOGRAPHIC.test(points[back]!) && kept[back]!;
    }
    return kept[at] ? point : codeOf(point);
  }).join("");
}

/** A code point as its code (`⟨U+001B⟩`). */
const codeOf = (point: string) => `⟨U+${point.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`;

/**
 * A value on one line, every character of it shown: its invisible ones visible (`visible`), and what would break or
 * space its line (a line break, a tab) as its code too, never a space: what the owner approves is what they saw.
 */
export const oneLine = (value: string): string => visible(value).replace(/[\t\n\u2028\u2029]/g, codeOf).trim();

/** A value quoted: a block of its own, escaped, its line breaks kept inside, its invisible characters visible. */
export const quoted = (value: string): string => `<blockquote>${html(visible(value.replace(/\r\n?/g, "\n").replace(/^\n+|\n+$/g, "")) || " ")}</blockquote>`;

/** The facts, one per line, a quoted one as its label and its block. */
export const renderFacts = (facts: readonly ApprovalFact[]): string =>
  facts.map((fact) => (fact.quote ? `${html(oneLine(fact.label))}:\n${quoted(fact.value)}` : `${html(oneLine(fact.label))}: ${html(oneLine(fact.value))}`)).join("\n");

/** «Expires in 10 min», quiet: when the card stops taking an answer. */
function expiry(expiresAt: string, now: number): string {
  const remaining = Date.parse(expiresAt) - now;
  return remaining <= 0 ? "Expired" : remaining < 60_000 ? "Expires in less than 1 min" : `Expires in ${Math.ceil(remaining / 60_000)} min`;
}

/** A piece of an approval's title: Household's own words (`text`), or a value from elsewhere (`value`: on one line). */
export type ApprovalTitlePart = { text: string } | { value: string };

/**
 * One block of an approval as the owner reads it, in order, whatever shows it (the chat card's HTML, the admin's page):
 *
 * - `title`: what is asked, Household's words with the values from elsewhere (`value`) each on one line;
 * - `quote`: a message itself, a block of its own, its line breaks kept;
 * - `lines`: one line before the facts (`lead`: what a change does, on one line), then the facts, one per line.
 *
 * Everything in a block that comes from a bot or a third party is a value: never markup, never a line of the card's own.
 */
export type ApprovalBlock =
  | { kind: "title"; parts: readonly ApprovalTitlePart[] }
  | { kind: "quote"; text: string }
  | { kind: "lines"; lead?: string; facts: readonly ApprovalFact[] };

/**
 * What an approval shows, as blocks (`ApprovalBlock`): the one source of the chat card's text (`approvalCard`) and of the
 * admin's page, so both show the same. `account`: the owner's account it acts in.
 */
export function approvalBlocks(preview: ApprovalPreview, account: string): ApprovalBlock[] {
  if (preview.kind === "message") {
    return [
      { kind: "title", parts: [{ text: "Send " }, { value: preview.what }, { text: " to " }, { value: preview.to }, { text: "?" }] },
      ...(preview.text ? [{ kind: "quote" as const, text: preview.text }] : []),
      {
        kind: "lines",
        facts: [
          { label: "To", value: preview.to },
          ...(preview.address && preview.address !== preview.to ? [{ label: "Address", value: preview.address }] : []),
          ...(preview.text ? [] : [{ label: "Message", value: "no text" }]),
          ...(preview.facts ?? []),
          ...(preview.from ? [{ label: "From", value: preview.from }, { label: "Account", value: account }] : [{ label: "From", value: account }]),
        ],
      },
    ];
  }
  return [
    { kind: "title", parts: [{ text: "Make this change in " }, { value: preview.where }, { text: "?" }] },
    { kind: "lines", lead: preview.action, facts: preview.facts ?? [] },
    { kind: "lines", facts: [{ label: "Account", value: account }] },
  ];
}

/** One block as the chat card's HTML: values escaped, on one line or quoted, so none reads as the card's own. */
function blockHtml(block: ApprovalBlock): string {
  switch (block.kind) {
    case "title":
      return `<b>${block.parts.map((part) => ("value" in part ? html(oneLine(part.value)) : html(part.text))).join("")}</b>`;
    case "quote":
      return quoted(block.text);
    case "lines":
      return [...(block.lead !== undefined ? [html(oneLine(block.lead))] : []), ...(block.facts.length ? [renderFacts(block.facts)] : [])].join("\n");
  }
}

/**
 * One approval card, the same for every connector (and Gmail's later): the text (HTML: everything that comes from
 * elsewhere escaped, and quoted or on one line), its two buttons, and the line each outcome leaves at its end.
 * `account`: the owner's account it acts in. Its text is its blocks (`approvalBlocks`), as the admin shows them too.
 */
export function approvalCard(preview: ApprovalPreview, { account, expiresAt, now = Date.now() }: { account: string; expiresAt: string; now?: number }) {
  const footer = `<i>${expiry(expiresAt, now)}</i>`;
  const message = preview.kind === "message";
  const body = approvalBlocks(preview, account).map(blockHtml).join("\n\n");
  const words = message
    ? { working: "Sending…", done: "Sent ✓", denied: "Not sent", expired: "Expired: not sent", failed: "Failed", unknown: "May have been sent: check before sending again", closed: "Not sent: the request closed", restarted: "Not sent: Household restarted" }
    : { working: "Changing…", done: "Changed ✓", denied: "Not changed", expired: "Expired: not changed", failed: "Failed", unknown: "May have changed: check the account before asking again", closed: "Not changed: the request closed", restarted: "Not changed: Household restarted" };
  return {
    text: `${body}\n\n${footer}`,
    body,
    approve: message ? "Send" : "Approve change",
    deny: message ? "Don't send" : "Don't change",
    working: words.working,
    /** The line an outcome leaves (plain text); `reason`, a failure's, in users' words. */
    outcome: (result: ApprovalResult, at: Date = new Date(now), timezone?: string, reason?: string): string =>
      result === "done" ? `${words.done} ${clockTime(at, timezone)}` : result === "failed" ? `${words.failed}: ${oneLine(reason || "it failed")}` : words[result],
  };
}
