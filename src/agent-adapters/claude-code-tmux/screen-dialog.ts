import type { ScreenDialog } from "../../core/agent";
import { DIALOG_LIMITS } from "../../core/dialog";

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
// Enter goes on in auto mode with Claude Code's own classifier requests, billed to the account as before; Esc
// cancels, so that action doesn't run and the turn stops (the notice comes back before the next one). Claude Code
// records an Enter (`autoModeClassifierBillingNoticeAcknowledgedAt`): only the owner may give it. No hook brings it
// but a Notification (`agent_needs_input`) some seconds later. Seen live in 2.1.354 behind a gateway.
const BILLING_OPENING = "We're changing auto mode to no longer charge for classifier requests in Claude Code.";
const BILLING_QUESTION = "This bot's Claude Code session can't reach auto mode's free safety checks. To stay in auto mode, Claude Code "
  + "would check actions with its own classifier requests, which may be billed to the account of the bot's key. The action "
  + "that needs the check waits for your answer.";
const BILLING_OPTIONS = [
  { key: "continue", label: "Continue", description: "Stay in auto mode; Claude Code's own classifier requests may be billed to the key's account." },
  { key: "cancel", label: "Cancel", description: "The action that needs the check doesn't run and the bot's turn stops; the notice comes back before the next such action." },
];

function classifierBillingOf(plain: string): ScreenDialog | undefined {
  const lines = plain.trimEnd().split("\n");
  const top = lines.findLastIndex(line => RULE.test(line));
  if (top < 0) return;
  const body = lines.slice(top + 1);
  // Nothing on it to select: a notice, not a menu.
  if (body.some(line => /^\s*❯/.test(line) || OPTION.test(line))) return;
  // Its paragraphs, each one's wrapped lines joined again (a narrower window wraps them elsewhere).
  const paragraphs = body.join("\n").split(/\n\s*\n/).map(paragraph => paragraph.split("\n").map(line => line.trim()).filter(Boolean).join(" ")).filter(Boolean);
  if (paragraphs[0] !== BILLING_OPENING || !paragraphs[1]?.startsWith("However, this session isn't eligible")) return;
  if (paragraphs.length > 8 || !/^enter to continue · esc to cancel$/i.test(paragraphs.at(-1) ?? "")) return;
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

/** The dialog at the bottom of a plain (no colours) screen, if its options can be answered safely. */
export function screenDialogOf(plain: string): ScreenDialog | undefined {
  const unnumbered = workspaceTrustOf(plain)?.dialog ?? classifierBillingOf(plain);
  if (unnumbered) return unnumbered;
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
  // What is drawn, whole (the question and labels shown are cut to fit): the same dialog is the same text, to the end.
  const drawn = lines.slice(top + 1, last + 1).map(line => line.replace(/^\s*❯/, " ").trimEnd()).join("\n");
  return { question: cut(question, DIALOG_LIMITS.text), options, drawn };
}

/** The same dialog: what Household put to the person is still what is drawn, every character of it. */
export const sameScreenDialog = (a: ScreenDialog, b: ScreenDialog) => a.drawn !== undefined && a.drawn === b.drawn;
