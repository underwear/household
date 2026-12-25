import { HouseholdError } from "../../core/errors";
import type { MailConnectionInput } from "../../core/mail-connectors";
import helper from "./driver.py" with { type: "text" };
import { pythonProcess } from "../host-python";

const errors: Record<string, string> = {
  certificate: "Mail certificate could not be verified. Check the hostname and expiry; for Proton Bridge, add its exported TLS certificate.",
  "certificate-config": "The trusted certificate is not a valid PEM certificate.",
  authentication: "Mail login rejected. Use the provider's app password or the password shown in Proton Bridge.",
  starttls: "Mail server did not accept STARTTLS. Check connection security and port; no credentials were sent.",
  tls: "TLS negotiation failed. Check that connection security matches the server port.",
  connection: "The connection to the mail server failed. Check the server address and port.",
  "host-not-found": "The mail server's name could not be found. Check the server address.",
  refused: "The mail server refused the connection. Check the port, and that the server takes mail clients on it.",
  "refused-local": "Nothing on this computer answers at that port. Check the port, and that the mail bridge (Proton Mail Bridge, for example) is running.",
  unreachable: "The mail server cannot be reached from this computer. Check the network and the server address.",
  timeout: "Mail request timed out.",
  session: "The connection to the mail server broke during the request. If it was a change, it may have reached the mailbox: inspect it before retrying.",
  "reply-too-large": "Mail server response exceeds the size limit.",
  "stale-message": "Mailbox UIDVALIDITY changed. Search again; old message references are no longer valid.",
  uidvalidity: "The mailbox did not provide stable UIDVALIDITY.",
  "message-too-large": "Mail message, MIME structure or attachment exceeds the size limit; use a mail client for this item.",
  "mailbox-too-large": "Mail result exceeds the limit. Narrow the mailbox search with dates or other filters.",
  "message-not-found": "Message no longer exists in this mailbox. Search again.",
  "attachment-not-found": "Attachment no longer matches this message. Read it again.",
  "header-search-text": "Local header search supports from, to and subject. Use server search for body text.",
  "search-charset": "The server rejected Unicode search. Try headers search mode for from, to or subject filters.",
  "move-unsupported": "This server does not support UID MOVE. No copy, delete or global expunge was attempted.",
  "reply-header": "Original message has no usable Message-ID for a threaded reply.",
  "smtp-refused": "SMTP refused the message; it was not accepted for delivery.",
  "recipients-refused": "SMTP refused one or more recipients. No message data was sent to any recipient.",
  "imap-operation": "IMAP operation failed. Check mailbox, permissions and server support.",
  mail: "Mail operation failed. Check the connection and retry reads; inspect the mailbox before retrying a change.",
};
export class MailTransportError extends HouseholdError {
  constructor(readonly code: string) { super(errors[code] ?? errors.mail!); }
}
/** A message's place, as the driver gives it out: its mailbox, that mailbox's UIDVALIDITY and its UID there. */
export interface MailRef { mailbox: string; uidValidity: string; uid: number }
export interface MailAddress { name: string; email: string }
/** A message's headers (`reply.headers`; each item `messages.search` finds). */
export interface MailEnvelope { ref: MailRef; subject: string; from: MailAddress[]; to: MailAddress[]; cc: MailAddress[]; date: string; messageId: string; inReplyTo: string; references: string }
/** A message read (`messages.read`): its headers, its text, and its attachments by id. */
export interface MailMessage extends MailEnvelope { text: string; contentType: string; truncated: boolean; attachments: { id: string; filename: string; contentType: string; size: number }[] }
/** One page of `messages.search`; `next` where the search goes on. */
export interface MailSearchPage { items: MailEnvelope[]; scanned: number; complete: boolean; next?: { uidValidity: string; maxUid: number; beforeUid: number } }
/** An attachment's bytes (`attachments.download`), base64. */
export interface MailAttachmentData { filename: string; contentType: string; data: string }
export interface MailMailboxes { mailboxes: { name: string; flags: string[]; selectable: boolean }[] }
/** A message composed (`compose`): its wire form, base64. */
export interface MailComposed { raw: string }
/** What SMTP did with a message (`send`): an error code (one of `errors`) unless it was sent. */
export interface MailDelivery { delivery: "sent" | "not-sent" | "unknown"; error?: string; refused?: string[] }
/** A change made (`append`, `drafts.save`, the mailbox and message changes); a move says where to. */
export interface MailDone { done: true; destination?: string }
/** The server answered (`probe`). */
export interface MailProbe { ok: true }
/** What the driver (driver.py) answers each operation. */
export interface MailResults {
  probe: MailProbe; compose: MailComposed; send: MailDelivery; append: MailDone; "drafts.save": MailDone;
  "mailboxes.list": MailMailboxes; "mailboxes.create": MailDone; "mailboxes.rename": MailDone;
  "messages.search": MailSearchPage; "messages.read": MailMessage; "reply.headers": MailEnvelope; "attachments.download": MailAttachmentData;
  "flags.update": MailDone; "messages.move": MailDone; "messages.trash": MailDone;
}
export type MailDriverResult = MailResults[keyof MailResults];
export type MailDriver = (config: MailConnectionInput, operation: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<MailDriverResult>;

/** One bounded host process. Never forwards stderr or server text into errors. */
export const mailDriver: MailDriver = async (config, operation, params, signal) => {
  signal?.throwIfAborted();
  // Isolated, in an empty folder, with only PATH, HOME and OpenSSL's trust variables (infra/host-python.ts).
  const python = await pythonProcess(["-c", helper]);
  try { return await drive(python, config, operation, params, signal); } finally { await python.done().catch(() => {}); }
};

async function drive(python: Awaited<ReturnType<typeof pythonProcess>>, config: MailConnectionInput, operation: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<MailDriverResult> {
  const proc = Bun.spawn(python.command, { cwd: python.cwd, env: python.env, stdin: new Blob([JSON.stringify({ config, operation, params })]), stdout: "pipe", stderr: "pipe", timeout: 180_000, killSignal: "SIGKILL", signal });
  const read = async (stream: ReadableStream<Uint8Array>, limit: number) => {
    const reader = stream.getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) { proc.kill(); throw new MailTransportError("message-too-large"); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    return Buffer.concat(chunks).toString("utf8");
  };
  const results = await Promise.allSettled([read(proc.stdout, 64 * 1024 * 1024), read(proc.stderr, 128 * 1024), proc.exited]);
  const output = results[0], exit = results[2];
  if (output.status !== "fulfilled" || exit.status !== "fulfilled") throw new MailTransportError("mail");
  // The driver is Household's own: its answer to each operation has that operation's shape, not checked again here.
  let parsed: { data?: MailDriverResult; error?: string };
  try { parsed = JSON.parse(output.value); } catch { throw new MailTransportError("mail"); }
  if (exit.value !== 0 || parsed.error) throw new MailTransportError(typeof parsed.error === "string" && Object.hasOwn(errors, parsed.error) ? parsed.error : "mail");
  if (!Object.hasOwn(parsed, "data") || parsed.data === undefined) throw new MailTransportError("mail");
  return parsed.data;
}
export const mailErrorText = (code: string) => Object.hasOwn(errors, code) ? errors[code]! : errors.mail!;
