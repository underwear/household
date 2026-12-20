import { approvalCard, type ApprovalPreview, type ApprovalResult } from "../core/approvals";
import { html } from "../core/card";
import type { PostedNotice } from "../core/channel";
import type { MailSendView } from "../core/mail-connectors";
import type { OwnerCard } from "./chat";

type Decision = "pending" | "approved" | "denied";

/** An email the owner is asked to send, as the one card builder shows a message: every recipient, the subject, each attachment. */
function preview(send: MailSendView): ApprovalPreview {
  const attachments = send.attachments.length ? send.attachments.map(a => ({ label: "Attachment", value: `${a.filename} (${a.contentType}, ${a.size} bytes, sha256 ${a.sha256.slice(0, 16)}…)` })) : [{ label: "Attachments", value: "none" }];
  return {
    kind: "message", what: "an email", to: send.to.join(", ") || "—", text: send.text,
    facts: [...(send.cc.length ? [{ label: "Cc", value: send.cc.join(", ") }] : []), ...(send.bcc.length ? [{ label: "Bcc (hidden from the others)", value: send.bcc.join(", ") }] : []), { label: "Subject", value: send.subject || "(none)" }, ...attachments],
    shown: ["to", "cc", "bcc", "subject", "text", "attachments"],
  };
}
const cardOf = (send: MailSendView, now: number) => approvalCard(preview(send), { account: send.from, expiresAt: send.expiresAt, now });

/** Full immutable text, split by the channel adapter if needed; buttons follow the final chunk. `posted`: its handle, for its result. */
export function mailApprovalCard(send: MailSendView, now = Date.now(), posted?: (notice: PostedNotice) => void): OwnerCard<Decision> {
  const card = cardOf(send, now);
  return {
    text: card.text, format: "html", start: "pending",
    view: state => state === "pending" ? { choices: [[card.approve], [card.deny]], text: card.text } : (state === "approved" ? { outcome: card.working, text: card.body, interim: true } : { outcome: card.outcome("denied"), text: card.body }),
    press: (state, index) => state !== "pending" ? state : index === 0 ? "approved" : index === 1 ? "denied" : state,
    cancelledText: () => `${card.body}\n\n${html(card.outcome("closed"))}`,
    ...(posted ? { posted } : {}),
  };
}

/** How a send the owner was asked about ended: sent, denied, expired unanswered, failed after approval, or unknown. */
export function mailResult(send: Pick<MailSendView, "state" | "expiresAt">, at: Date, approved: boolean): ApprovalResult {
  if (send.state === "sent" || send.state === "sent-copy-failed") return "done";
  if (send.state === "unknown") return "unknown";
  if (send.state === "denied") return "denied";
  if (approved) return "failed";
  return at.getTime() >= Date.parse(send.expiresAt) ? "expired" : "closed";
}

/** A send's card once it is over: what it asked, and the line saying how it ended («Sent ✓ 09:41», «Failed: …»). */
export function mailApprovalResult(send: MailSendView, at: Date, timezone?: string, approved = send.state !== "denied" && send.state !== "cancelled"): { text: string; line: string } {
  const card = cardOf(send, at.getTime());
  const line = card.outcome(mailResult(send, at, approved), at, timezone, send.detail);
  return { text: `${card.body}\n\n${html(line)}`, line };
}
