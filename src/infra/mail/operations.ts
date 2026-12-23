import { z } from "zod";
import { mailFolder, mailMessageRef, type MailSendView } from "../../core/mail-connectors";
import { HouseholdError } from "../../core/errors";
import type { ApprovalFact, ApprovalPreview } from "../../core/approvals";
import type { ApprovalBlob, ApprovalBlobInfo, ApprovalOperationDescriptor } from "../../core/approval-records";

const filter = z.string().min(1).max(300).refine(v => !/[\r\n\0]/.test(v));
const date = z.iso.date();
const flags = z.array(z.enum(["Seen", "Answered", "Flagged", "Draft"])).max(4);
const ref = { ref: mailMessageRef };
const operations = {
  "mailboxes.list": { description: "List mailbox names and flags.", schema: z.strictObject({}) },
  "messages.search": { description: "Search a mailbox, newest UID first. Follow next as cursor with the same mailbox, query and searchMode until complete. An empty page with next is not the end. headers mode scans up to 200 headers per call locally for servers with unreliable subject/from/to search; text search requires server mode. Dates filter received/internal date. No Seen changes.", schema: z.strictObject({ mailbox: mailFolder.default("INBOX"), limit: z.number().int().min(1).max(50).default(20), searchMode: z.enum(["server", "headers"]).default("server"), query: z.strictObject({ from: filter.optional(), to: filter.optional(), subject: filter.optional(), text: filter.optional(), since: date.optional(), before: date.optional(), unread: z.boolean().optional() }).default({}), cursor: z.strictObject({ account: z.string().regex(/^[a-f0-9]{64}$/), queryKey: z.string().regex(/^[a-f0-9]{64}$/), uidValidity: z.string().regex(/^[1-9][0-9]{0,19}$/), maxUid: z.number().int().min(0).max(4294967295), beforeUid: z.number().int().min(1).max(4294967296) }).optional() }) },
  "messages.read": { description: "Read message headers, body and attachment metadata using its full ref from search. Does not mark Seen. Bodies over 64,000 characters are explicitly truncated; messages over 40 MiB are refused. HTML is untrusted text, never executed.", schema: z.strictObject(ref) },
  "attachments.download": { description: "Download one attachment from a message into your inbox directory. Use its ID from messages.read. Returns a path in your home, not host paths. Maximum attachment 25 MiB.", schema: z.strictObject({ ...ref, attachment: z.string().regex(/^[0-9]{1,3}$/) }) },
  "flags.update": { manage: true, description: "Add/remove explicit Seen, Answered, Flagged or Draft flags. Only change what your owner requested.", schema: z.strictObject({ ...ref, add: flags.default([]), remove: flags.default([]) }).refine(v => v.add.length + v.remove.length > 0 && !v.add.some(f => v.remove.includes(f)), "Choose non-conflicting flags") },
  "messages.move": { manage: true, description: "Move one message to another mailbox using UID MOVE. No unsafe global EXPUNGE fallback. The old ref becomes invalid; search the destination for its new ref.", schema: z.strictObject({ ...ref, destination: mailFolder }) },
  "messages.trash": { manage: true, description: "Move one message to the owner's configured Trash mailbox, recoverably. Does not permanently delete or expunge anything.", schema: z.strictObject(ref) },
  "mailboxes.create": { manage: true, description: "Create a mailbox.", schema: z.strictObject({ mailbox: mailFolder }) },
  "mailboxes.rename": { manage: true, description: "Rename a mailbox. Existing message refs may stop working; list/search it again.", schema: z.strictObject({ mailbox: mailFolder, destination: mailFolder }) },
  "drafts.save": { manage: true, description: "Save a new text draft in the configured Drafts folder without sending. Each successful call creates one draft; do not blindly retry after an uncertain result.", schema: z.strictObject({ to: z.array(z.email().max(320)).max(50).default([]), subject: z.string().max(998).refine(v => !/[\r\n\0]/.test(v)), text: z.string().max(64000) }) },
} satisfies Record<string, { description: string; schema: z.ZodType; manage?: boolean }>;
export { operations as MAIL_OPERATIONS };

export function mailOperation(name: string, input: unknown) {
  if (!Object.hasOwn(operations, name)) throw new HouseholdError("Unknown mail operation; use the mail operations tool");
  const spec = operations[name as keyof typeof operations];
  const result = spec.schema.safeParse(input);
  if (!result.success) throw new HouseholdError("Invalid mail operation parameters; use the schema from the operations tool");
  return { params: result.data as Record<string, unknown>, manage: "manage" in spec && spec.manage === true };
}
export function mailCatalog(manage: boolean) {
  return Object.entries(operations).filter(([, spec]) => manage || !("manage" in spec)).map(([name, spec]) => ({ name, description: spec.description, manage: "manage" in spec, parameters: z.toJSONSchema(spec.schema, { unrepresentable: "any" }) }));
}

/** A change's card: a mailbox's flags, moves, folders and drafts, every value shown (`shown`), a draft's text quoted. */
export function mailApprovalPreview(operation: string, reviewed: unknown): ApprovalPreview | undefined {
  const r = (reviewed ?? {}) as Record<string, unknown>;
  const ref = (r.ref ?? {}) as { mailbox?: unknown; uid?: unknown; uidValidity?: unknown };
  const said = (value: unknown) => (value === undefined || value === null ? "" : Array.isArray(value) ? value.map(String).join(", ") : String(value));
  /** Given: shown (an empty one as «none»); not given: left out. */
  const fact = (label: string, value: unknown, quote = false): ApprovalFact[] => (value === undefined || value === null ? [] : [{ label, value: said(value) || "none", quote: quote && !!said(value) }]);
  const message = r.ref ? [{ label: "Message", value: `${said(ref.uid) || "?"} in ${said(ref.mailbox) || "?"}` }] : [];
  const done = (action: string, facts: ApprovalFact[]): ApprovalPreview => ({ kind: "change", where: "the mailbox", action, facts, shown: Object.keys(r) });
  if (operation === "flags.update") return done("Change a message's flags", [...message, ...fact("Set", r.add), ...fact("Clear", r.remove)]);
  if (operation === "messages.move") return done("Move a message", [...message, ...fact("To", r.destination)]);
  if (operation === "messages.trash") return done("Move a message to Trash (recoverable)", [...message, ...fact("To", r.destination)]);
  if (operation === "mailboxes.create") return done("Create a mailbox", fact("Mailbox", r.mailbox));
  if (operation === "mailboxes.rename") return done("Rename a mailbox", [...fact("Mailbox", r.mailbox), ...fact("New name", r.destination)]);
  if (operation === "drafts.save") return done("Save a draft (not sent)", [...fact("To", r.to), ...fact("In", r.mailbox), ...fact("Subject", r.subject), ...fact("Text", r.text, true)]);
  return undefined;
}

/** Every approval of a mail connection's: its provider as stored. */
export const MAIL_PROVIDER = "connector:mail";
/** A Message-ID as Household writes it, and an RFC 5322 date line: what a composed message carries, fixed when asked. */
const messageId = z.string().regex(/^<[^<>\s]{1,900}>$/);
const dateLine = z.string().min(1).max(100).refine((v) => !/[\r\n]/.test(v));
const addressList = z.array(z.email().max(320)).max(50);
/**
 * An email sent through SMTP, as approved (p2-design.md §2.2, item 4): its fields, the sender and its display name as
 * the connection had them when it was asked (the owner approves who sends it too), the reply headers read then, its
 * Message-ID and Date; its attachments are the approval's blobs. Never a password.
 */
const sendContent = z.strictObject({
  to: addressList, cc: addressList, bcc: addressList, subject: z.string().max(998).refine((v) => !/[\r\n\0]/.test(v)), text: z.string().max(64000),
  from: z.email().max(320), displayName: z.string().max(100).refine((v) => !/[\r\n]/.test(v)),
  replyHeaders: z.strictObject({ messageId: z.string().max(1000), references: z.string().max(16000) }).optional(),
  messageId, date: dateLine,
});
export type MailSendContent = z.output<typeof sendContent>;
/** What the driver is asked, rebuilt from an approved send: `compose` (seeded) then `send` to its every recipient. */
export interface MailSendWire { compose: Record<string, unknown>; recipients: string[] }
/** What the driver is asked for an approved mailbox change: one operation, or (a draft) `compose` then `drafts.save`. */
export interface MailChangeWire { operation: string; params: Record<string, unknown>; compose?: Record<string, unknown> }

/** An email's message as its bot and the admin's Email page see it (`MailSendView`'s fields), from what was approved. */
export const mailSendFields = (content: MailSendContent, blobs: readonly ApprovalBlobInfo[]): Pick<MailSendView, "from" | "to" | "cc" | "bcc" | "subject" | "text" | "attachments" | "messageId"> => ({
  from: content.from, to: content.to, cc: content.cc, bcc: content.bcc, subject: content.subject, text: content.text, messageId: content.messageId,
  attachments: blobs.map(({ name, type, size, sha256 }) => ({ filename: name ?? "attachment", contentType: type, size, sha256 })),
});

/**
 * The message an email answers: its Message-ID, and how many earlier messages of its thread it references, counted as
 * the driver writes its References (driver.py `compose`: the last 20 of the answered message's, then that message).
 */
function inReplyTo(headers: { messageId: string; references: string }): string {
  const earlier = Math.min((headers.references.match(/<[^<>\r\n\s]{1,900}>/g) ?? []).length, 20);
  return earlier ? `${headers.messageId} (its thread references ${earlier} earlier message${earlier === 1 ? "" : "s"})` : headers.messageId;
}

/**
 * What the owner is shown of an email to send (its approval's preview, fingerprinted in its basis): a message to its
 * recipients, every one of them (Cc, and Bcc said hidden from the others), its subject, its text quoted, each attachment
 * (name, type, size, the start of its hash) and, when it answers a message, which one. Who it is from: its display name
 * and address when it has a name (else the account's address, which it is, shown as From).
 */
export function mailSendPreview(content: Pick<MailSendContent, "to" | "cc" | "bcc" | "subject" | "text" | "from" | "displayName" | "replyHeaders">, blobs: readonly ApprovalBlobInfo[]): ApprovalPreview {
  const attachments = blobs.length
    ? blobs.map((blob) => ({ label: "Attachment", value: `${blob.name ?? "attachment"} (${blob.type}, ${blob.size} bytes, sha256 ${blob.sha256.slice(0, 16)}…)` }))
    : [{ label: "Attachments", value: "none" }];
  return {
    kind: "message", what: "an email", to: content.to.join(", ") || "—", text: content.text,
    ...(content.displayName ? { from: `${content.displayName} <${content.from}>` } : {}),
    facts: [
      ...(content.cc.length ? [{ label: "Cc", value: content.cc.join(", ") }] : []),
      ...(content.bcc.length ? [{ label: "Bcc (hidden from the others)", value: content.bcc.join(", ") }] : []),
      { label: "Subject", value: content.subject || "(none)" },
      ...(content.replyHeaders ? [{ label: "In reply to", value: inReplyTo(content.replyHeaders) }] : []),
      ...attachments,
    ],
    shown: ["to", "cc", "bcc", "subject", "text", "attachments", "replyTo"],
  };
}

const attachmentsOf = (blobs: readonly ApprovalBlob[]) => blobs.map(({ name, type, bytes }) => ({ filename: name ?? "attachment", contentType: type, data: Buffer.from(bytes).toString("base64") }));

/**
 * The approvals of a mail connection's changes, declared without a connection: an email sent (`messages.send`, its
 * own key space, `smtp`) and every mailbox change. Each request is what the driver is asked, rebuilt from the content and
 * the seed (the record's id): `compose` draws its multipart boundaries from it.
 */
export const MAIL_APPROVAL_OPERATIONS: readonly ApprovalOperationDescriptor[] = [
  {
    provider: MAIL_PROVIDER, id: "messages.send", version: 1, keys: "smtp", content: sendContent,
    // What the owner is shown, kept in the basis: every chat card, the admin and the bot's status read it from there.
    preview: (content, blobs) => mailSendPreview(content as MailSendContent, blobs),
    request: (content, seed, blobs): MailSendWire => {
      const c = content as MailSendContent;
      return {
        compose: { to: c.to, cc: c.cc, subject: c.subject, text: c.text, ...(c.replyHeaders ? { replyHeaders: c.replyHeaders } : {}), messageId: c.messageId, date: c.date, from: c.from, displayName: c.displayName, attachments: attachmentsOf(blobs), seed },
        recipients: [...new Set([...c.to, ...c.cc, ...c.bcc])],
      };
    },
  },
  ...Object.entries(operations).flatMap(([name, spec]): ApprovalOperationDescriptor[] => {
    if (!("manage" in spec)) return [];
    // A mailbox change as approved: its parameters, and the folder it goes to as the connection named it then.
    const content = name === "drafts.save" ? z.strictObject({ params: spec.schema, mailbox: mailFolder, messageId, date: dateLine })
      : name === "messages.trash" ? z.strictObject({ params: spec.schema, destination: mailFolder })
      : z.strictObject({ params: spec.schema });
    return [{
      provider: MAIL_PROVIDER, id: name, version: 1, keys: "writes", content,
      preview: (c) => { const { params, ...folder } = c as { params: Record<string, unknown> }; return mailApprovalPreview(name, { ...params, ...folder }); },
      request: (c, seed): MailChangeWire => {
        const v = c as { params: Record<string, unknown>; mailbox?: string; messageId?: string; date?: string };
        return name === "drafts.save"
          ? { operation: name, params: { mailbox: v.mailbox }, compose: { ...v.params, messageId: v.messageId, date: v.date, seed } }
          : { operation: name, params: v.params };
      },
    }];
  }),
];
