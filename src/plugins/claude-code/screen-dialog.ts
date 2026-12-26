import type { ScreenDialog } from "../../plugin-api/index.ts";
import { DIALOG_LIMITS } from "./household.ts";

// Claude Code's own dialogs as drawn at the bottom of its screen (permission prompts no hook brought, the plan
// prompt, …): a rule, what it is about, a question, then numbered options, the chosen one marked `❯`, and a
// footer (`Esc to cancel · …`). Pressing an option's digit chooses it. Two have no digits: the startup
// workspace-trust confirmation needs arrow navigation instead, and auto mode's billing notice takes Enter or Esc.

const RULE = /^\s*[─━╌]{8,}\s*$/;
const OPTION = /^\s*(?:❯\s*)?(\d)\.\s+(\S.*?)\s*$/;
const NOISE = /^\s*(?:Tip:|Esc to |esc to |shift\+tab|Tab to )/;
/** An option that opens a field to type into: nobody could type there from the chat. */
const TYPE_IN = /tell claude what to change|type something|type here/i;

const cut = (value: string, max: number) => (value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`);

function workspaceTrustOf(plain: string): { dialog: ScreenDialog; selected: string } | undefined {
  const lines = plain.trimEnd().split("\n");
  const top = lines.findLastIndex(line => RULE.test(line));
  if (top < 0) return;
  const body = lines.slice(top + 1).filter(line => line.trim()).map(line => line.trim());
  // 2.1.323: "Accessing workspace:", a safety check and the folder's rules; 2.1.353 and later: "Trust this folder?"
  // (or repository), one warning, and key hints in lower case.
  const older = body[0] === "Accessing workspace:" && body.some(line => line.startsWith("Quick safety check: Is this a project you created or one you trust?"));
  const newer = /^Trust this (?:folder|repository)\?$/.test(body[0] ?? "") && body.some(line => line.startsWith("Files here can run code without asking."));
  if (!(older || newer) || !body[1]?.startsWith("/") || !/^enter to confirm · esc to cancel$/i.test(body.at(-1) ?? "")) return;
  const options = body.slice(-3, -1);
  const no = /^(?:❯\s*)?(No, (?:exit|continue without (?:these|its) permissions))$/.exec(options[0] ?? "");
  const yes = /^(?:❯\s*)?(Yes, I trust this (?:folder|repository))$/.exec(options[1] ?? "");
  if (!no || !yes || options.filter(line => line.startsWith("❯")).length !== 1) return;
  const question = body.slice(0, -3).join("\n");
  return {
    selected: options[0]!.startsWith("❯") ? "decline" : "trust",
    dialog: { question: cut(question, DIALOG_LIMITS.text), options: [{ key: "decline", label: no[1]! }, { key: "trust", label: yes[1]! }],
      drawn: body.map(line => line.replace(/^❯\s*/, "")).join("\n") },
  };
}

// 2.1.341 and later, in auto mode when the server's free safety checks don't reach the session (an API key or an
// Enterprise sign-in, a gateway in the way): a notice before the first action that needs a check, which waits.
// No hook brings it but a Notification (`agent_needs_input`) some seconds later. Seen live in 2.1.354 behind a gateway.
// What each answer does, from https://code.claude.com/docs/en/auto-mode-classifier-billing:
//   "Press Enter to continue: the paused action and the rest of the session use Claude Code's own classifier
//   requests, billed as token usage as before [...] The notice doesn't appear again in that session. When the notice
//   named a gateway, acknowledging it keeps it from reappearing on this machine for 24 hours."
//   "Press Esc or Ctrl+C to cancel: the paused action doesn't run and the current turn stops, with the session still
//   in auto mode. The notice appears again before the next checked action."
// Claude Code records an Enter (`autoModeClassifierBillingNoticeAcknowledgedAt`). Household never presses it on its
// own; only the owner's answer does.
//
// Read only when every paragraph is the one captured from 2.1.354 (test/agent-adapters/screens/classifier-billing-2.1.354.txt),
// wrapped anywhere; only the gateway it names may differ. Any other text stays in the terminal.
const BILLING_NOTICE = [
  /^We're changing auto mode to no longer charge for classifier requests in Claude Code\.$/,
  /^However, this session isn't eligible because your requests go through [\w.:[\]-]{1,255}, which isn't compatible with this update\.$/,
  /^Auto mode works for now, and its classifier requests are billed as before\. These classifier requests will end by February 16, 2027\. After that, in sessions like this one, actions that need a check ask you first or don't run\. Auto mode will need a Claude model\. Otherwise, use another permission mode\.$/,
  /^To fix it and access the new version of auto mode, ask your gateway to implement: https:\/\/code\.claude\.com\/docs\/en\/auto-mode-classifier-billing$/,
  /^enter to continue · esc to cancel$/,
];
const BILLING_QUESTION = "This bot's Claude Code session can't reach auto mode's free safety checks. To stay in auto mode, Claude Code "
  + "would check actions with its own classifier requests, which may be billed to the account of the bot's key. The action "
  + "that needs the check waits for your answer.";
const BILLING_OPTIONS = [
  { key: "continue", label: "Continue", description: "Stay in auto mode for the rest of this session: Claude Code's classifier requests may be billed to the key's account, and it won't ask again in this session (on this bot, for up to a day)." },
  { key: "cancel", label: "Cancel", description: "The action that needs the check doesn't run and the bot's turn stops; the notice comes back before the next such action." },
];

function classifierBillingOf(plain: string): ScreenDialog | undefined {
  const lines = plain.trimEnd().split("\n");
  const top = lines.findLastIndex(line => RULE.test(line));
  if (top < 0) return;
  // Its paragraphs, each one's wrapped lines joined again (a narrower window wraps them elsewhere).
  const paragraphs = lines.slice(top + 1).join("\n").split(/\n\s*\n/)
    .map(paragraph => paragraph.split("\n").map(line => line.trim()).filter(Boolean).join(" ")).filter(Boolean);
  if (paragraphs.length !== BILLING_NOTICE.length || paragraphs.some((paragraph, at) => !BILLING_NOTICE[at]!.test(paragraph))) return;
  return { question: BILLING_QUESTION, options: BILLING_OPTIONS.map(option => ({ ...option })), drawn: paragraphs.join("\n") };
}

/**
 * The keys for a known dialog without digits: navigation in the workspace-trust menu, Enter or Esc on the billing
 * notice. Undefined for any other screen or key; these are never caller-supplied terminal keys.
 */
export function unnumberedKeys(plain: string, key: string): string[] | undefined {
  const trust = workspaceTrustOf(plain);
  if (trust) {
    if (!trust.dialog.options.some(option => option.key === key)) return;
    return [...(trust.selected === key ? [] : [key === "trust" ? "Down" : "Up"]), "Enter"];
  }
  if (!classifierBillingOf(plain)) return;
  return key === "continue" ? ["Enter"] : key === "cancel" ? ["Escape"] : undefined;
}

/** The option the workspace-trust menu has selected now (`❯`), when that menu is drawn. */
export function trustSelection(plain: string): string | undefined {
  return workspaceTrustOf(plain)?.selected;
}

/** The dialog at the bottom of a plain (no colours) screen, if its options can be answered safely. */
export function screenDialogOf(plain: string): ScreenDialog | undefined {
  return dialogAt(plain)?.dialog;
}

/**
 * The dialog's own lines on a plain screen, from its top rule through its options and the `❯` line, as drawn:
 * what must hold still before a key goes to it (a spinner or a subagent's progress above it may keep moving).
 */
export function screenDialogRegion(plain: string): string | undefined {
  return dialogAt(plain)?.region;
}

/** What a dialog says, whatever the layout: its drawn text without the rules or any whitespace, so wraps fall away. */
const askedText = (dialog: ScreenDialog) => (dialog.drawn ?? `${dialog.question}\n${dialog.options.map(option => option.description ?? option.label).join("\n")}`)
  .split("\n").filter(line => !RULE.test(line)).join("").replace(/\s+/g, "");
/**
 * The same question and options, whatever the layout: wrapped otherwise (a resized window), options and all, it is
 * still that dialog. Looser than `sameScreenDialog`, which tells a key may go to it; this one tells it is still there.
 */
export const sameAsked = (a: ScreenDialog, b: ScreenDialog) => askedText(a) === askedText(b);

/** Whether `part` can be read out of `whole` by deleting characters (its characters in order, gaps allowed). */
function subsequence(part: string, whole: string): boolean {
  const wanted = [...part];
  let at = 0;
  for (const char of whole) if (at < wanted.length && char === wanted[at]) at++;
  return at === wanted.length;
}

/**
 * Whether `next` shows something `original` did not: a line of its question or options (whitespace aside) that
 * cannot be had from the original's whole text by deleting characters. Only that makes it another dialog. A redraw
 * that only takes away (options blanked under the footer still there, a word blanked, cut short, wrapped
 * otherwise) shows nothing new, and tells nothing.
 */
export function showsMore(next: ScreenDialog, original: ScreenDialog): boolean {
  const known = askedText(original);
  const lines = (next.drawn ?? `${next.question}\n${next.options.map(option => option.description ?? option.label).join("\n")}`).split("\n");
  return lines.some(line => !RULE.test(line) && !subsequence(line.replace(/\s+/g, ""), known));
}

/**
 * Whether the dialog on a plain screen is drawn whole: its footer is there, so every option above it is too. A
 * partly drawn one tells nothing of what it will be.
 */
export function screenDialogComplete(plain: string): boolean {
  return dialogAt(plain)?.complete ?? false;
}

/** Claude's footer under a numbered dialog (`Esc to cancel · Tab to amend`, `esc to cancel`). */
const FOOTER = /\besc to cancel\b/i;

function dialogAt(plain: string): { dialog: ScreenDialog; region: string; complete: boolean } | undefined {
  const unnumbered = workspaceTrustOf(plain)?.dialog ?? classifierBillingOf(plain);
  if (unnumbered) {
    // Both are the last thing on screen, below their top rule, and read only with their footer.
    const lines = plain.trimEnd().split("\n");
    return { dialog: unnumbered, region: lines.slice(lines.findLastIndex(line => RULE.test(line))).join("\n"), complete: true };
  }
  const lines = plain.replace(/\s+$/, "").split("\n");
  // The options: the last run of numbered lines (an option's own second line may sit between two of them).
  let last = -1;
  for (let at = lines.length - 1; at >= Math.max(0, lines.length - 12); at--) if (OPTION.test(lines[at]!)) { last = at; break; }
  if (last < 0) return undefined;
  let first = last;
  for (let at = last - 1; at >= 0 && last - at <= 12; at--) {
    if (OPTION.test(lines[at]!)) first = at;
    else if (!lines[at]!.trim() || RULE.test(lines[at]!) || at < first - 1) break;
  }
  const drawnOptions = lines.slice(first, last + 1).filter(line => OPTION.test(line));
  // Claude's own: numbered 1, 2, … in order, the one chosen now marked ❯.
  if (drawnOptions.filter(line => /^\s*❯/.test(line)).length !== 1 || drawnOptions.some((line, at) => OPTION.exec(line)![1] !== String(at + 1))) return undefined;
  const options = drawnOptions.flatMap(line => {
    const match = OPTION.exec(line);
    if (!match || TYPE_IN.test(match[2]!)) return [];
    const whole = `${match[1]}. ${match[2]}`, label = cut(whole, DIALOG_LIMITS.label);
    return [{ key: match[1]!, label, ...(label !== whole ? { description: cut(whole, DIALOG_LIMITS.description) } : {}) }];
  });
  if (options.length < 2 || options.length > DIALOG_LIMITS.options || new Set(options.map(o => o.key)).size !== options.length) return undefined;
  // Above them, up to the box's top rule (a full one, not the dashed ones around a command): what it asks.
  let top = first - 1;
  while (top >= 0 && !(RULE.test(lines[top]!) && /[─━]/.test(lines[top]!))) top--;
  if (top < 0 || first - top > 40) return undefined;
  const question = lines.slice(top + 1, first).filter(line => line.trim() && !RULE.test(line) && !NOISE.test(line)).map(line => line.trim()).join("\n");
  if (!question) return undefined;
  // The last option's own further lines (it wrapped), up to the footer.
  let end = last;
  while (end + 1 < lines.length && lines[end + 1]!.trim() && !RULE.test(lines[end + 1]!) && !FOOTER.test(lines[end + 1]!) && !NOISE.test(lines[end + 1]!)) end++;
  // What is drawn, whole (the question and labels shown are cut to fit): the same dialog is the same text, to the end.
  const drawn = lines.slice(top + 1, end + 1).map(line => line.replace(/^\s*❯/, " ").trimEnd()).join("\n");
  return { dialog: { question: cut(question, DIALOG_LIMITS.text), options, drawn }, region: lines.slice(top, end + 1).join("\n"),
    complete: FOOTER.test(lines.at(-1) ?? "") };
}

/** The same dialog: what Household put to the person is still what is drawn, every character of it. */
export const sameScreenDialog = (a: ScreenDialog, b: ScreenDialog) => a.drawn !== undefined && a.drawn === b.drawn;
