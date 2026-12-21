import { html } from "../core/card";
import type { Choices } from "../core/channel";
import type { DialogQuestion, Question } from "../core/dialog";
import { oneLine } from "../core/excerpt";

// What a pet's dialog looks like in the chat: one card (a notice) per question, or one for a plan. The texts
// are for the person, in English; the choices are neutral rows the channel draws. Every card fits one message
// (DIALOG_LIMITS keep a question's small), so none of its text can pass for another notice. A card is Household's
// HTML: its own words as they are, the bot's (its question and options, its plan, the action it asks for) escaped
// inside a quote, which every client draws as quoted outside content, never as Household's. What a card asks to
// approve (a plan, an action) is shown whole, never cut (D-50): one too long to show is not put in the chat at all
// (`Chat`'s board refuses it), and is answered in the terminal.

const DONE = "Done";
const APPROVE = "✅ Approve";
/** A permission's choices, in this order: the first allows. */
export const PERMISSION_CHOICES = ["Yes", "No"];

/** Text in one line, cut to `max`, in "quotes". */
export const quote = (text: string, max = 60) => `"${oneLine(text, max)}"`;

/** Question `index` of `count` that pet `title` asks, with its options and how to answer. */
function questionCard(title: string, question: Question, index: number, count: number): string {
  const options = question.options.map(({ label, description }) => (description ? `• ${label} — ${description}` : `• ${label}`));
  const how = question.multiSelect
    ? `Tick what fits and press "${DONE}", or answer in text.`
    : "Answer with a button or in text.";
  return [`${html(title)} asks${count > 1 ? ` (${index + 1} of ${count})` : ""}:`, "", `<blockquote>${html([question.text, "", ...options].join("\n"))}</blockquote>`, "", how].join("\n");
}

/** One option per row; a multi-select marks the chosen ones with ✓ and ends with "Done". */
export function questionChoices(question: Question, marked: ReadonlySet<number>): Choices {
  const rows = question.options.map(({ label }, i) => [question.multiSelect && marked.has(i) ? `✓ ${label}` : label]);
  return question.multiSelect ? [...rows, [DONE]] : rows;
}

function planCard(title: string, plan: string): string {
  return `${html(title)} asks you to approve a plan:\n\n<blockquote>${html(plan.trim())}</blockquote>\n\nApprove with the button or write what to change.`;
}

/** What the agent wants to do, in one line, whole (what for, when it says), and how long Household waits before it refuses. */
function permissionCard(title: string, { tool, detail, about }: Extract<DialogQuestion, { kind: "permission" }>, waitMs: number): string {
  const what = oneLine(`${tool}: ${detail}`, Number.POSITIVE_INFINITY);
  return [`${html(title)} asks for permission (an action inside its VM):`, "", `<blockquote>${html([what, ...(about ? [`(${oneLine(about, Number.POSITIVE_INFINITY)})`] : [])].join("\n"))}</blockquote>`, "", `No answer in ${Math.round(waitMs / 1000)} s means no.`].join("\n");
}

/** The cards of a dialog, in order: the plan's (its only choice approves it), a permission's, or one per question (`waitMs`: how long it waits). */
export function cardsFor(title: string, dialog: DialogQuestion, waitMs = 0): { text: string; choices: Choices }[] {
  if (dialog.kind === "plan") return [{ text: planCard(title, dialog.plan), choices: [[APPROVE]] }];
  if (dialog.kind === "permission") return [{ text: permissionCard(title, dialog, waitMs), choices: [PERMISSION_CHOICES] }];
  return dialog.questions.map((question, i, all) => ({ text: questionCard(title, question, i, all.length), choices: questionChoices(question, new Set()) }));
}
