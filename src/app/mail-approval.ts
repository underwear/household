import { z } from "zod";
import type { ApprovalState } from "../core/approval-records";
import type { ApprovalPreview } from "../core/approvals";
import type { MailSendState, MailSendView } from "../core/mail-connectors";
import { basisBlobs, basisPreview, type StoredApproval } from "../infra/approval-store";
import { MAIL_APPROVAL_OPERATIONS, MAIL_PROVIDER, mailSendFields, type MailSendContent } from "../infra/mail/operations";
import type { OwnerCard, PostedCard } from "./chat";
import { causeOf, closingCard, connectorWriteCard, connectorWriteReplaced, connectorWriteResult, type ApprovalCardHooks, type ConnectorWriteView } from "./connector-writes";

/*
 * An email sent through an Email connection is a stored approval (`approvals`, key space `smtp`). What anyone is shown
 * of it comes from its record: the owner (a chat card, a fresh one after a restart, the admin) its basis' preview, the
 * fingerprinted text; its bot and the admin's Email page its message as approved (its basis' content) and its state.
 */

/**
 * An email the owner is asked to send, as its cards show it: what its basis shows (`preview`), from which account, until
 * when, and how it is now. `approved`: the owner approved it (what happens after is its result, not its answer).
 */
export interface MailCardView {
  id: string;
  connection: string;
  account: string;
  preview: ApprovalPreview;
  expiresAt: string;
  state: MailSendState;
  detail?: string;
  approved?: true;
  /** Household stopped (or restarted) before it was sent: nothing was sent, and its card says Household restarted. */
  restarted?: true;
  /** Decided elsewhere than on its card: its card's end says where. */
  decidedIn?: "admin" | "cli";
  /** Sent, its copy in Sent not saved or not confirmed: said after «Sent ✓» (`sentCopyNote`). */
  note?: string;
  /** Cancelled for a cause of its own (its connection disconnected): what its card says. */
  cause?: string;
}

/** An email's state as a card's end reads it (the one card builder's, as a connector's change). */
const CARD_STATE: Record<MailSendState, ConnectorWriteView["state"]> = {
  preparing: "pending", pending: "pending", sending: "executing", sent: "succeeded", "sent-copy-failed": "succeeded", denied: "denied", cancelled: "cancelled", failed: "cancelled", unknown: "unknown",
};
const asCard = (send: MailCardView): ConnectorWriteView => ({
  id: send.id, provider: "mail", connection: send.connection, account: send.account, operation: "messages.send", params: {}, state: CARD_STATE[send.state],
  expiresAt: send.expiresAt, preview: send.preview, ...(send.detail !== undefined ? { detail: send.detail } : {}), ...(send.approved ? { approved: true as const } : {}),
  ...(send.restarted ? { restarted: true as const } : {}), ...(send.decidedIn ? { decidedIn: send.decidedIn } : {}), ...(send.note !== undefined ? { note: send.note } : {}),
  ...(send.cause !== undefined ? { cause: send.cause } : {}),
});

/**
 * The owner's card for an email: the message to its recipients, as its basis shows it (every recipient, the subject,
 * each attachment), asking Send / Don't send; split by the channel adapter if needed, its buttons after the last part.
 * A press goes through the approvals' service (`decide`), on the fingerprint the card shows. `posted`: its handle, kept
 * with its record and used to write its result.
 */
export function mailApprovalCard(send: MailCardView, now = Date.now(), posted?: (notice: PostedCard) => void, decide?: ApprovalCardHooks["decide"]): OwnerCard<"pending" | "approved" | "denied" | "closed"> {
  return connectorWriteCard(asCard(send), now, posted, decide);
}

/** An email's card once a newer one replaced it (its channel closed while it was up or on its way): answer that one. */
export function mailApprovalReplaced(send: MailCardView, now: number, line?: string): { text: string; line: string } {
  return connectorWriteReplaced(asCard(send), now, line);
}

/** An email's card once it is over: what it asked, and the line saying how it ended («Sent ✓ 09:41», «Failed: …»). */
export function mailApprovalResult(send: MailCardView, at: Date, timezone?: string): { text: string; line: string } {
  return connectorWriteResult(asCard(send), at, timezone);
}

/**
 * What an email's card posted before a restart says once it is closed: what it asked, and its line (still waiting:
 * answer the new card, or decide in the admin; ended: how, or that Household restarted). `run`: this run's id.
 */
export function mailClosing(send: MailCardView, record: StoredApproval, run: string, now: number, timezone?: string): { text: string; line: string } {
  return closingCard(asCard(send), record, run, now, timezone);
}

/** A record's state as the email's view says it: under way is sending, done sent, expired cancelled. */
const SEND_STATE: Record<ApprovalState, MailSendState> = {
  preparing: "preparing", pending: "pending", executing: "sending", done: "sent", failed: "failed", unknown: "unknown", denied: "denied", cancelled: "cancelled", expired: "cancelled",
};
const SEND = MAIL_APPROVAL_OPERATIONS.find((each) => each.id === "messages.send")!;
const addresses = z.array(z.string());
/** An email from before records, as its service kept it (core's fifth step put it in `data.send`). */
const legacySend = z.object({
  from: z.string().default(""), to: addresses.default([]), cc: addresses.default([]), bcc: addresses.default([]), subject: z.string().default(""), text: z.string().default(""),
  attachments: z.array(z.object({ filename: z.string(), contentType: z.string(), size: z.number(), sha256: z.string() })).default([]), messageId: z.string().default(""),
});

/** What an email accepted by SMTP whose copy in Sent was not confirmed yet says. */
const COPY_UNCONFIRMED = "SMTP accepted this message; its copy in Sent is not confirmed. Do not send it again.";

/**
 * What the owner should know of an email sent beyond «Sent»: its copy in Sent not saved, or not confirmed (Household
 * stopped while it was saved, and the record stays so: it was sent, so it is never sent again). None for anything else.
 */
export function sentCopyNote(record: StoredApproval): string | undefined {
  if (!isMailSend(record) || record.state !== "done") return undefined;
  const copy = (record.result as { sentCopy?: unknown } | undefined)?.sentCopy;
  return copy === "pending" ? "its copy in Sent is not confirmed" : copy === "failed" ? "its copy in Sent was not saved" : undefined;
}

/** Whether a record is an email sent through an Email connection (its own key space). */
export const isMailSend = (record: Pick<StoredApproval, "provider" | "keyNamespace" | "operation">): boolean =>
  record.provider === MAIL_PROVIDER && record.keyNamespace === "smtp" && record.operation === "messages.send";

/** Its message as approved: its basis' content, parsed strictly, and its blobs; one from before records as it was kept. */
function fieldsOf(record: StoredApproval): ReturnType<typeof mailSendFields> | undefined {
  if (record.basis !== undefined) {
    try {
      const parsed = SEND.content.safeParse((JSON.parse(record.basis) as { content?: unknown }).content);
      return parsed.success ? mailSendFields(parsed.data as MailSendContent, basisBlobs(record)) : undefined;
    } catch { return undefined; }
  }
  const legacy = legacySend.safeParse(record.data.send);
  return legacy.success ? legacy.data : undefined;
}

/** An email's record as its bot and the admin's Email page see it; undefined for any other record. */
export function mailSendOf(record: StoredApproval): MailSendView | undefined {
  if (!isMailSend(record)) return undefined;
  const fields = fieldsOf(record) ?? { from: record.account, to: [], cc: [], bcc: [], subject: "", text: "", attachments: [], messageId: "" };
  // Sent, but its copy in Sent not saved: said so (its result says which). Sent, its copy not confirmed yet (being
  // appended, or Household stopped meanwhile): sent, said so.
  const copy = record.state === "done" ? (record.result as { sentCopy?: unknown } | undefined)?.sentCopy : undefined;
  const detail = record.detail ?? (copy === "pending" ? COPY_UNCONFIRMED : undefined);
  return {
    id: record.id, connection: record.connection ?? "", pet: record.agent, ...fields, state: copy === "failed" ? "sent-copy-failed" : SEND_STATE[record.state],
    createdAt: new Date(record.createdAt).toISOString(), expiresAt: new Date(record.expiresAt).toISOString(), ...(detail !== undefined ? { detail } : {}),
    ...(record.state === "done" && copy === "pending" ? { sentCopy: "unconfirmed" as const } : {}),
  };
}

/** An email's record as its cards show it (its basis' preview only); undefined for any other record, or one without a basis. */
export function mailCardOf(record: StoredApproval): MailCardView | undefined {
  const send = mailSendOf(record), preview = basisPreview(record);
  if (!send || !preview) return undefined;
  const approved = record.decidedBy !== undefined && record.decidedBy.via !== "policy" && record.state !== "denied";
  const note = sentCopyNote(record);
  return {
    id: record.id, connection: send.connection, account: record.account, preview, expiresAt: send.expiresAt, state: send.state,
    ...(send.detail !== undefined ? { detail: send.detail } : {}), ...(approved ? { approved: true as const } : {}),
    ...(record.endReason !== undefined && record.state === "cancelled" ? { restarted: true as const } : {}),
    ...causeOf(record),
    ...(record.decidedBy?.via === "admin" || record.decidedBy?.via === "cli" ? { decidedIn: record.decidedBy.via } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}
