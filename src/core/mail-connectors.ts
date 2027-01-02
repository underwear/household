import { z } from "zod";
import type { CardDelivery } from "./approval-records";
import { adoptedPolicy, connectorWritePolicySchema, type ConnectorWritePolicy } from "./connector-write-policy";
import { textOf, writtenNames } from "./connector-entries";
import type { AdoptedBinding, FailClosedShape } from "./connector-lists";

const line = z.string().max(1000).refine(v => !/[\x00-\x1f\x7f]/.test(v), "Use a single line");
export const mailEndpointSchema = z.strictObject({
  host: z.string().trim().min(1).max(253).regex(/^[a-zA-Z0-9.:-]+$/),
  port: z.number().int().min(1).max(65535),
  security: z.enum(["tls", "starttls"]).default("tls"),
  username: line.min(1).max(320),
  password: z.string().max(8192).refine(v => !/[\r\n\0]/.test(v)),
  tlsCertificate: z.string().trim().max(32768).regex(/^(?:-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+\s+-----END CERTIFICATE-----\s*)+$/, "Use PEM certificates only, never a private key").optional(),
});
export const mailFolder = line.min(1).max(200);
export const mailConnectionSchema = z.strictObject({
  title: line.trim().min(1).max(100),
  email: z.email().max(320),
  displayName: line.max(100).default(""),
  imap: mailEndpointSchema,
  smtp: mailEndpointSchema.optional(),
  sentFolder: mailFolder.optional(),
  draftsFolder: mailFolder.default("Drafts"),
  trashFolder: mailFolder.default("Trash"),
  writePolicy: connectorWritePolicySchema.optional(),
  sendPolicy: z.enum(["disabled", "approval", "auto"]).default("disabled"),
  allowManage: z.boolean().default(false),
  pets: z.array(z.string().min(1).max(64)).max(100),
}).refine(v => v.sendPolicy === "disabled" || !!v.smtp, "SMTP settings are required to send mail");
export type MailConnectionInput = z.infer<typeof mailConnectionSchema>;
export type MailEndpoint = z.infer<typeof mailEndpointSchema>;
export type MailSendPolicy = MailConnectionInput["sendPolicy"];
export interface MailConnectionView extends Omit<MailConnectionInput, "imap" | "smtp"> {
  id: string;
  connectedAt: string;
  imap: Omit<MailEndpoint, "password">;
  smtp?: Omit<MailEndpoint, "password">;
  /** The revision of its bots and access as listed (`GET …/connectors/mail`): a save gives it back, refused once they changed since. */
  accessRevision?: string;
}
export interface MailConnectorsView { connections: MailConnectionView[]; sends: MailSendView[] }
export const mailMessageRef = z.strictObject({ account: z.string().regex(/^[a-f0-9]{64}$/), mailbox: mailFolder, uidValidity: z.string().regex(/^[1-9][0-9]{0,19}$/), uid: z.number().int().min(1).max(4294967295) });
export type MailMessageRef = z.infer<typeof mailMessageRef>;
const addresses = z.array(z.email().max(320)).max(50);
export const mailSendSchema = z.strictObject({
  clientRequestId: z.string().min(1).max(100).regex(/^[A-Za-z0-9._:-]+$/),
  to: addresses.default([]), cc: addresses.default([]), bcc: addresses.default([]),
  subject: line.max(998), text: z.string().max(64000),
  attachments: z.array(z.strictObject({ path: z.string().min(1).max(512), filename: line.min(1).max(200).refine(v => !/[\/\\]/.test(v), "Use a filename without directories"), contentType: z.string().regex(/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/).default("application/octet-stream") })).max(10).default([]),
  replyTo: mailMessageRef.optional(),
}).refine(v => v.to.length + v.cc.length + v.bcc.length > 0 && v.to.length + v.cc.length + v.bcc.length <= 50, "Specify 1–50 recipients");
export type MailSendInput = z.infer<typeof mailSendSchema>;
export type MailSendState = "preparing" | "pending" | "sending" | "sent" | "sent-copy-failed" | "denied" | "cancelled" | "failed" | "unknown";
export interface MailSendView {
  id: string; connection: string; pet: string; from: string; to: string[]; cc: string[]; bcc: string[]; subject: string; text: string;
  attachments: { filename: string; contentType: string; size: number; sha256: string }[];
  state: MailSendState; messageId: string; createdAt: string; expiresAt: string; detail?: string;
  /** Sent, its copy in Sent never confirmed (Household stopped while it was saved): it stays so. */
  sentCopy?: "unconfirmed";
  /** Its bot's status only: waiting with no card confirmed up in the owner's chat, and what to do about it (`hint`). */
  card?: CardDelivery & { hint: string };
}

export const mailWritePolicy = (c: { writePolicy?: ConnectorWritePolicy; sendPolicy: MailSendPolicy; allowManage: boolean }): ConnectorWritePolicy => c.writePolicy ?? (c.sendPolicy !== "disabled" ? c.sendPolicy : c.allowManage ? "auto" : "disabled");

/**
 * An Email connection's entry in Household 0.21's list, as every writer leaves it from 0.22 on (§7.2): its bots, its
 * sending and its mailbox changes fail-closed; its `writePolicy`, which `mailWritePolicy` reads before the others,
 * absent or read only.
 */
export const MAIL_FAIL_CLOSED: FailClosedShape = { fields: { sendPolicy: "disabled", allowManage: false }, ifPresent: { writePolicy: "disabled" }, maybe: { smtp: "object" }, types: {
  id: "string", house: "string", revision: "string", connectedAt: "string", title: "string", email: "string", displayName: "string", draftsFolder: "string", trashFolder: "string", imap: "object",
} };

/** The binding fields of an Email connection beyond its write policy, as Household keeps them (`connector_bindings.fields`). */
export interface MailBindingFields { sendPolicy: MailSendPolicy; allowManage: boolean }

/** Mail's own binding fields as kept, read fail-closed: sending off and no mailbox changes unless they say otherwise. */
export const mailBindingFields = (fields: Readonly<Record<string, unknown>> | undefined): MailBindingFields => {
  const send = fields?.sendPolicy;
  return { sendPolicy: send === "approval" || send === "auto" ? send : "disabled", allowManage: fields?.allowManage === true };
};

/**
 * What an entry an older Household wrote binds, as it resolved it: its write policy by `mailWritePolicy`, and its
 * sending and mailbox changes as it had them (a value that is none of theirs: off).
 */
export const mailAdopted = (entry: Readonly<Record<string, unknown>>): AdoptedBinding => {
  const fields = mailBindingFields(entry);
  const writePolicy = entry.writePolicy === undefined ? mailWritePolicy(fields) : adoptedPolicy(entry.writePolicy, false);
  return { names: writtenNames(entry), writePolicy, fields: { ...fields }, account: textOf(entry, "email", textOf(entry, "id")) };
};
