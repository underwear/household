import type { ApprovalBlob, ApprovalBlobInfo, ApprovalFact, ApprovalOperationDescriptor, ApprovalPreview, PluginLib, z } from "../../plugin-api/index.ts";
import { createHash, randomUUID } from "node:crypto";
import { decodeBytes, parseAddressList, parseContentType, parseDisposition, parseMailboxes, type Mailbox } from "./mime.ts";
import type { GoogleService } from "./services.ts";

const enc = encodeURIComponent;
const fileFields = "id,name,mimeType,modifiedTime,webViewLink,parents";
/** What a Google Docs, Sheets, Slides or Drawings file can be downloaded as. */
export const DRIVE_EXPORTS = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "text/csv": "csv",
  "text/plain": "txt",
  "image/png": "png",
} as const;

interface Body { type: string; data: string }
/**
 * A multipart boundary drawn from `seed` (a stored approval's id): the same seed gives the same request, byte for byte,
 * whenever it is built (p2-design.md §2.2). `n` tells a request's boundaries apart. 58 characters: RFC 2046 allows 70.
 */
export const boundaryOf = (seed: string, n: number) => `household-${createHash("sha256").update(`${seed}\n${n}`).digest("hex").slice(0, 48)}`;
/** What an operation is, apart from the request it builds. */
interface OperationInfo<S extends z.ZodType = z.ZodType> {
  service: GoogleService; description: string; schema: S; method?: "POST" | "PATCH" | "DELETE";
  /** Its request's version: a change to the request a change's approval rebuilds bumps it (and its pin). */
  version: number;
  /** Changes the account: needs the service's write scopes, and a connection the owner let write. */
  write?: true; text?: boolean; message?: boolean;
  /** Moves a whole file between Drive and the pet's home: upload reads ~/.household/outbox, download saves to the inbox. */
  file?: "upload" | "download";
}
/** An operation as declared: its request built from its arguments, typed as its schema parses them. */
interface OperationSpec<S extends z.ZodType> extends Omit<OperationInfo<S>, "version"> {
  version?: number;
  path: (a: z.output<S>) => string; query?: (a: z.output<S>) => Record<string, unknown>; body?: (a: z.output<S>, seed: string) => Body;
}
/** An operation as the registry holds it: its request built from arguments, checked against its own schema first. */
interface Operation extends OperationInfo {
  request: (input: unknown, seed: string) => { params: unknown; path: string; query?: Record<string, unknown>; body?: Body };
}
const json = (value: unknown): Body => ({ type: "application/json", data: JSON.stringify(value) });
const defined = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));

/**
 * RFC 2047: a header value outside ASCII as UTF-8 base64 words. Text that only looks like such a word («=?…?=») is
 * encoded too, so a mail program shows it as written, not decoded into something else.
 */
const word = (value: string) => (/^[\x20-\x7e]*$/.test(value) && !value.includes("=?") ? value : `=?UTF-8?B?${Buffer.from(value).toString("base64")}?=`);
/**
 * «Name <a@b>» with only the name encoded: the address must stay readable to mail servers. A name in quotes is
 * unquoted first; a name with characters that mean something in an address («@», «,», «"», …) is quoted again, so
 * it stays a name.
 */
const address = (value: string) => {
  const m = /^\s*(.*?)\s*<([^<>]+)>\s*$/.exec(value);
  if (!m || !m[1]) return value.trim();
  const name = /^"(.*)"$/.exec(m[1]) ? m[1].slice(1, -1).replace(/\\(.)/g, "$1") : m[1];
  const phrase = !/^[\x20-\x7e]*$/.test(name) || name.includes("=?") ? word(name) : /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~ ]*$/.test(name) ? name : `"${name.replace(/["\\]/g, "\\$&")}"`;
  return `${phrase} <${m[2]}>`;
};
/** A recipient list as the sent message's header carries it. */
export const recipientLine = (list: string[]) => list.map(address).join(", ");
const base64Lines = (value: string | Uint8Array) => Buffer.from(value).toString("base64").replace(/.{76}/g, "$&\r\n");
/** A file attached to a composed message: its name and type as the card shows them, and its bytes. */
export interface MailAttachment { name: string; type: string; bytes: Uint8Array }
/** A MIME parameter: quoted when plain ASCII, else RFC 2231's UTF-8 percent-encoding. */
const mimeParam = (name: string, value: string) => (/^[\x20-\x7e]*$/.test(value) && !/["\\]/.test(value) ? `${name}="${value}"` : `${name}*=UTF-8''${[...Buffer.from(value)].map((byte) => (/[A-Za-z0-9!#$&+\-.^_`|~]/.test(String.fromCharCode(byte)) ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`)).join("")}`);
/** A header whose value is a list of words (References), folded between them to keep lines short. */
const folded = (name: string, value: string) => value.trim().split(/\s+/).reduce((lines, id) => { const last = lines.at(-1)!; return last.length + id.length > 900 ? [...lines, ` ${id}`] : [...lines.slice(0, -1), `${last} ${id}`]; }, [`${name}:`]).join("\r\n");
/**
 * A message as Gmail takes it (`raw`): RFC 2822 headers, a text part, an HTML alternative when there is one, and
 * attachments when there are some.
 */
export function mimeMessage(a: { from?: string; to: string[]; cc?: string[]; bcc?: string[]; subject: string; text: string; html?: string; inReplyTo?: string; references?: string; attachments?: readonly MailAttachment[] }, seed: string) {
  const lines = [
    ...(a.from ? [`From: ${recipientLine([a.from])}`] : []),
    ...(a.to.length ? [`To: ${recipientLine(a.to)}`] : []),
    ...(a.cc?.length ? [`Cc: ${recipientLine(a.cc)}`] : []),
    ...(a.bcc?.length ? [`Bcc: ${recipientLine(a.bcc)}`] : []),
    `Subject: ${word(a.subject)}`,
    ...(a.inReplyTo ? [`In-Reply-To: ${a.inReplyTo}`, folded("References", a.references ?? a.inReplyTo)] : a.references ? [folded("References", a.references)] : []),
    "MIME-Version: 1.0",
  ];
  const part = (type: string, value: string) => `Content-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64Lines(value)}`;
  let body: string;
  if (a.html === undefined) body = part("text/plain", a.text);
  else {
    const boundary = boundaryOf(seed, 0);
    body = `Content-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n--${boundary}\r\n${part("text/plain", a.text)}\r\n--${boundary}\r\n${part("text/html", a.html)}\r\n--${boundary}--`;
  }
  if (a.attachments?.length) {
    const boundary = boundaryOf(seed, 1);
    const files = a.attachments.map((file) => `--${boundary}\r\nContent-Type: ${file.type}; ${mimeParam("name", file.name)}\r\nContent-Disposition: attachment; ${mimeParam("filename", file.name)}\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64Lines(file.bytes)}\r\n`).join("");
    body = `Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n--${boundary}\r\n${body}\r\n${files}--${boundary}--`;
  }
  return Buffer.from(`${lines.join("\r\n")}\r\n${body}`).toString("base64url");
}
/** Drive's multipart upload: the file's metadata, then its content. */
function upload(metadata: Record<string, unknown>, contentType: string, data: string, seed: string): Body {
  const boundary = boundaryOf(seed, 0);
  return { type: `multipart/related; boundary=${boundary}`, data: `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${contentType}; charset=UTF-8\r\n\r\n${data}\r\n--${boundary}--` };
}
const driveMeta = ({ name, mimeType, parents, description }: { name?: string; mimeType?: string; parents?: string[]; description?: string }) => defined({ name, mimeType, parents, description });
const eventBody = ({ summary, description, location, start, end, attendees, recurrence }: { summary?: string; description?: string; location?: string; start?: unknown; end?: unknown; attendees?: string[]; recurrence?: string[] }) => defined({ summary, description, location, start, end, recurrence, attendees: attendees?.map((email) => ({ email })) });


/**
 * A MIME part's declared charset (`text/plain; charset="ISO-8859-1"`, parameters read per RFC 2045 and 2231, so a
 * quoted value never sets it); none declared: US-ASCII, read as UTF-8 (its superset), the only fallback. Undefined
 * when its Content-Type cannot be read unambiguously (malformed, repeated, a parameter given twice).
 */
function charsetOf(part: { headers?: { name?: unknown; value?: unknown }[] }): string | undefined {
  const types = (part.headers ?? []).filter((header) => String(header.name ?? "").toLowerCase() === "content-type");
  if (types.length === 0) return "utf-8";
  if (types.length > 1) return undefined;
  const type = parseContentType(String(types[0]!.value ?? ""));
  return type ? type.params.get("charset") ?? "utf-8" : undefined;
}

/**
 * Preserve structure, but decode Gmail bodies so a model need not base64-decode mail itself. A text part that cannot
 * be decoded faithfully keeps no text: its size, its sha256 and why (`undecoded`), never a lossy rendering. With
 * `keepBytes`, every part keeps its bytes (`data`) too.
 */
export function decodeMail(value: unknown, keepBytes = false): unknown {
  if (Array.isArray(value)) return value.map((item) => decodeMail(item, keepBytes));
  if (!value || typeof value !== "object") return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) result[key] = decodeMail(item, keepBytes);
  // A part as Gmail gives it. The cast checks nothing: mimeType and body are tested below; headers are a list, as Gmail gives them.
  const part = value as { mimeType?: unknown; body?: { data?: unknown }; headers?: { name?: unknown; value?: unknown }[] };
  if (typeof part.mimeType === "string" && part.mimeType.startsWith("text/") && typeof part.body?.data === "string") {
    const bytes = Buffer.from(part.body.data, "base64url");
    const charset = charsetOf(part);
    // Gmail's `full` format gives a part's bytes with their transfer encoding (quoted-printable, base64) undone.
    const text = charset === undefined ? undefined : decodeBytes(bytes, charset);
    const why = charset === undefined ? "not shown as text: its content type could not be read unambiguously" : `not shown as text: its charset ${JSON.stringify(charset)} could not be decoded faithfully`;
    // `keepBytes` (a draft to be sent): the part's own bytes stay beside its text, so an attachment is sent as it was.
    const data = keepBytes ? part.body.data : undefined;
    result.body = text === undefined
      ? { ...part.body, data, undecoded: { size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), why } }
      : { ...part.body, data, text };
  }
  return result;
}

/**
 * The addresses recipients as written («Ann <ann@example.org>, bob@example.org») deliver to, read as an RFC 5322
 * address list: never one written in a display name, a quoted string or a comment. Undefined for one that cannot be
 * read unambiguously (a group, a domain literal, a stray bracket): its card is refused, not guessed.
 */
export function recipientAddresses(value: string): string | undefined {
  if (!value.trim()) return "";
  return parseAddressList(value)?.join(", ");
}
/** A reviewed parameter as text (a string as it is, anything else as JSON), and a list of them. */
const said = (value: unknown): string => (typeof value === "string" ? value : value === undefined || value === null ? "" : JSON.stringify(value));
const listed = (value: unknown): string => (Array.isArray(value) ? value.map(said).join(", ") : said(value));
const some = (value: unknown): boolean => (Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== "");
/**
 * A fact when the parameter was given: on one line, or quoted. Given empty (an empty list, an empty text) is material
 * too, said as `empty` («none», «cleared», «all removed»): only a parameter not given at all is left out.
 */
const fact = (label: string, value: unknown, quote = false, empty = "none"): ApprovalFact[] => {
  if (value === undefined || value === null) return [];
  if (!some(value)) return [{ label, value: empty }];
  return [{ label, value: Array.isArray(value) ? listed(value) : typeof value === "object" ? JSON.stringify(value, null, 2) : said(value), quote: quote || (typeof value === "object" && !Array.isArray(value)) }];
};
/** A file's content as the card shows it: its size, its fingerprint, and its start, quoted. */
function contentFacts(content: unknown, contentType: unknown): ApprovalFact[] {
  if (typeof content !== "string") return [];
  const head = content.length > 1000 ? `${content.slice(0, 1000)}\n… (${content.length - 1000} more characters)` : content;
  return [{ label: "Content", value: `${said(contentType) || "text"}, ${content.length} characters, sha256 ${createHash("sha256").update(content).digest("hex").slice(0, 16)}…` }, { label: "It begins", value: head, quote: true }];
}
interface DecodedPart { mimeType?: string; filename?: string; body?: { text?: string; data?: string; size?: number; attachmentId?: string; undecoded?: unknown }; parts?: DecodedPart[]; headers?: { name?: string; value?: string }[] }
/** A draft read for sending: the fields its new message is composed from. */
export interface DraftFields { from?: string; to: string[]; cc?: string[]; bcc?: string[]; subject: string; text: string; html?: string; inReplyTo?: string; references?: string; threadId?: string }
/** One of a draft's attachments, its bytes still at Gmail (`attachmentId`) or in the part (`data`, base64url). */
export interface DraftFile { name: string; type: string; attachmentId?: string; data?: string }
/** Headers of a draft that say nothing a new message carries: its own identity and encoding. */
const DRAFT_IGNORED = new Set(["date", "message-id", "mime-version"]);
/** Headers of a draft that become fields of the new message, each at most once. */
const DRAFT_FIELDS = new Set(["from", "to", "cc", "bcc", "subject", "in-reply-to", "references"]);
/** The headers a part may carry; Content-ID and X-Attachment-Id name an attachment for Gmail, not for its reader. */
const PART_HEADERS = new Set(["content-type", "content-transfer-encoding", "content-disposition", "content-id", "x-attachment-id"]);
/** The multipart containers a draft may nest its parts in. */
const CONTAINERS = new Set(["multipart/mixed", "multipart/alternative", "multipart/related"]);
/** A recipient as `recipientLine` takes it: «"Name" <address>», or the bare address. */
const mailboxText = (mailbox: Mailbox) => (mailbox.name ? `"${mailbox.name.replace(/["\\]/g, "\\$&")}" <${mailbox.address}>` : mailbox.address);

/**
 * A draft (Gmail's `full` format, decoded by `decodeMail`) as the fields of a new message, or why it cannot be one.
 * Read: To, Cc and Bcc as mailboxes, Subject, In-Reply-To, References, one text/plain and one text/html body,
 * attachments, the thread. Refused: another header, a repeated one, recipients that do not parse, a text not decoded
 * faithfully, an inline or unknown part, a part whose Content-Type or Content-Disposition is repeated, ambiguous or
 * says another type than Gmail read.
 */
export function draftMessage(message: unknown): { fields: DraftFields; files: DraftFile[] } | { why: string } {
  const m = (message ?? {}) as { threadId?: unknown; payload?: DecodedPart };
  const payload = m.payload;
  if (!payload) return { why: "it could not be read" };
  const fields: DraftFields = { to: [], subject: "", text: "" };
  const files: DraftFile[] = [];
  const seen = new Set<string>();
  for (const header of payload.headers ?? []) {
    const name = (header.name ?? "").toLowerCase(), value = header.value ?? "";
    if (DRAFT_IGNORED.has(name) || name === "content-type" || name === "content-transfer-encoding") continue;
    if (!DRAFT_FIELDS.has(name)) return { why: `it has a ${header.name} header, which Household does not send` };
    if (seen.has(name)) return { why: `it has more than one ${header.name} header` };
    seen.add(name);
    if (name === "from") {
      // The sender chosen in the draft (a send-as address Gmail checks): exactly one mailbox, or no way to say who sends.
      const mailboxes = parseMailboxes(value);
      if (mailboxes?.length !== 1) return { why: "its From line is not exactly one address" };
      fields.from = mailboxText(mailboxes[0]!);
    } else if (name === "to" || name === "cc" || name === "bcc") {
      if (!value.trim()) continue;
      const mailboxes = parseMailboxes(value);
      if (!mailboxes) return { why: `its ${header.name} line cannot be read as a list of addresses` };
      fields[name] = mailboxes.map(mailboxText);
    } else if (name === "subject") fields.subject = value;
    else if (name === "in-reply-to") fields.inReplyTo = value;
    else fields.references = value;
  }
  let why: string | undefined, seenText = false;
  const walk = (part: DecodedPart, root: boolean): boolean => {
    const type = (part.mimeType ?? "").toLowerCase();
    const headers = (part.headers ?? []).filter((header) => !root || ["content-type", "content-transfer-encoding", "content-disposition"].includes((header.name ?? "").toLowerCase()));
    const named = (name: string) => headers.filter((header) => (header.name ?? "").toLowerCase() === name);
    if (headers.some((header) => !PART_HEADERS.has((header.name ?? "").toLowerCase())) || ["content-type", "content-transfer-encoding", "content-disposition"].some((name) => named(name).length > 1)) { why = "a part of it has headers Household cannot read unambiguously"; return false; }
    const declared = named("content-type")[0];
    const contentType = declared ? parseContentType(declared.value ?? "") : undefined;
    if (declared && (!contentType || contentType.type !== type)) { why = "a part of it has a content type Household cannot read unambiguously"; return false; }
    const dispositionHeader = named("content-disposition")[0];
    const disposition = dispositionHeader ? parseDisposition(dispositionHeader.value ?? "") : undefined;
    if (dispositionHeader && !disposition) { why = "a part of it has a disposition Household cannot read unambiguously"; return false; }
    const children = part.parts ?? [];
    if (CONTAINERS.has(type)) {
      if (disposition || children.length === 0 || (declared && !contentType?.params.get("boundary"))) { why = `a ${type} part of it cannot be read`; return false; }
      return children.every((child) => walk(child, false));
    }
    if (children.length > 0) { why = `it has a ${type || "nameless"} part Household does not send`; return false; }
    if ((type === "text/plain" || type === "text/html") && (!disposition || disposition.kind === "inline") && !part.filename) {
      if (part.body?.undecoded !== undefined) { why = "part of its text cannot be shown faithfully"; return false; }
      // Gmail can keep a long text by attachmentId instead of in the part: what was not read is not sent.
      if (typeof part.body?.text !== "string" || part.body.attachmentId !== undefined) { why = "part of its text is not in the draft as read"; return false; }
      if (type === "text/plain" ? seenText : fields.html !== undefined) { why = "it has more than one text or HTML body"; return false; }
      if (type === "text/plain") { fields.text = part.body.text; seenText = true; } else fields.html = part.body.text;
      return true;
    }
    if (disposition?.kind === "attachment" && !type.startsWith("multipart/") && !type.startsWith("message/") && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(type)) {
      const name = part.filename || disposition.params.get("filename") || "attachment";
      if (/[\x00-\x1f\x7f]/.test(name) || name.length > 255) { why = "an attachment's name cannot be sent as it is"; return false; }
      if (typeof part.body?.attachmentId === "string") files.push({ name, type, attachmentId: part.body.attachmentId });
      else if (typeof part.body?.data === "string") files.push({ name, type, data: part.body.data });
      else if (part.body?.size === 0) files.push({ name, type, data: "" });
      else { why = "an attachment of it could not be read"; return false; }
      return true;
    }
    why = `it has a ${type || "nameless"} part that is not an attachment, which Household does not send`;
    return false;
  };
  if (!walk(payload, true)) return { why: why! };
  if (typeof m.threadId === "string" && m.threadId) fields.threadId = m.threadId;
  return { fields, files };
}

/** All of a draft's attachments together, at most (Gmail takes 25 MB a message, encoded). */
export const MAX_DRAFT_ATTACHMENT_BYTES = 18 * 1024 * 1024;

/**
 * A change's card, from what the owner reviews (the parameters as sent; a draft as read back), showing every parameter
 * it carries (`shown`): an email sent is a message to its recipients; labels, drafts, files and events are changes.
 */
export function googleApprovalPreview(operation: string, reviewed: unknown): ApprovalPreview | undefined {
  // Recipients not read unambiguously: no card of its own (the generic one lists the parameters as given).
  const unreadable = (): never => { throw new Error("recipients cannot be read as addresses"); };
  /** Where a Cc or Bcc line really goes, when that is not just what it says. */
  const whereTo = (label: string, line: string, written: string): ApprovalFact[] => {
    const addresses = recipientAddresses(line) ?? unreadable();
    return addresses && addresses !== written ? [{ label: `${label} addresses`, value: addresses }] : [];
  };
  const r = (reviewed ?? {}) as Record<string, unknown>;
  const sent = (value: unknown): string => recipientLine(Array.isArray(value) ? value.map(said) : []);
  const mailFacts = (): ApprovalFact[] => [...fact("Cc", r.cc), ...whereTo("Cc", sent(r.cc), listed(r.cc)), ...fact("Bcc (hidden from the others)", r.bcc), ...whereTo("Bcc", sent(r.bcc), listed(r.bcc)), { label: "Subject", value: said(r.subject) || "(none)" },
    ...fact("HTML version", r.html, true), ...fact("In conversation", r.threadId), ...fact("In reply to", r.inReplyTo), ...fact("References", r.references)];
  const mailKeys = ["to", "cc", "bcc", "subject", "text", "html", "threadId", "inReplyTo", "references"];
  if (operation === "gmail.messages.send") {
    return { kind: "message", what: "an email", to: listed(r.to), address: recipientAddresses(sent(r.to)) ?? unreadable(), text: said(r.text), facts: [...(!some(r.text) ? [{ label: "Text", value: some(r.html) ? "none: HTML only" : "none" }] : []), ...mailFacts()], shown: mailKeys };
  }
  if (operation === "gmail.drafts.send") {
    // The draft's new message, as composed (`composeDraft`): its fields are what is sent.
    const files = Array.isArray(r.attachments) ? (r.attachments as Record<string, unknown>[]) : [];
    const attachments = files.map((file): ApprovalFact => ({ label: "Attachment", value: `${said(file.name)} (${said(file.type)}, ${said(file.size)} bytes, sha256 ${said(file.sha256)})` }));
    return { kind: "message", what: "an email", to: listed(r.to) || "(no recipient)", address: recipientAddresses(sent(r.to)) ?? unreadable(), ...(some(r.from) ? { from: said(r.from) } : {}), text: said(r.text), facts: [...(!some(r.text) ? [{ label: "Text", value: some(r.html) ? "none: HTML only" : "none" }] : []), ...mailFacts(), ...attachments, ...fact("From your draft", r.id)], shown: [...mailKeys, "from", "attachments", "id"] };
  }
  if (operation === "gmail.drafts.create") return { kind: "change", where: "Gmail", action: "Save a draft (not sent)", facts: [...fact("To", r.to), ...mailFacts(), ...fact("Text", r.text, true)], shown: mailKeys };
  if (operation === "gmail.messages.modify") return { kind: "change", where: "Gmail", action: "Change a message's labels", facts: [...fact("Message", r.id), ...fact("Add", r.addLabelIds), ...fact("Remove", r.removeLabelIds)], shown: ["id", "addLabelIds", "removeLabelIds"] };
  if (operation === "gmail.messages.trash") return { kind: "change", where: "Gmail", action: "Move a message to Trash (restorable for 30 days)", facts: fact("Message", r.id), shown: ["id"] };
  if (operation === "drive.files.create") return { kind: "change", where: "Google Drive", action: r.mimeType === "application/vnd.google-apps.folder" ? "Create a folder" : "Create a file", facts: [...fact("Name", r.name), ...fact("Type", r.mimeType), ...fact("In folder", r.parents), ...fact("Description", r.description, true), ...contentFacts(r.content, r.contentType)], shown: ["name", "mimeType", "parents", "description", "content", "contentType"] };
  if (operation === "drive.files.update") return { kind: "change", where: "Google Drive", action: "Change a file", facts: [...fact("File", r.id), ...fact("New name", r.name), ...fact("New description", r.description, true, "cleared"), ...fact("Move into folder", r.addParents), ...fact("Out of folder", r.removeParents), ...contentFacts(r.content, r.contentType)], shown: ["id", "name", "description", "addParents", "removeParents", "content", "contentType"] };
  if (operation === "drive.files.upload") return { kind: "change", where: "Google Drive", action: "Upload a file", facts: [...fact("From", r.path), ...fact("As", r.name), ...fact("Type", r.contentType), ...fact("Size", some(r.size) ? `${said(r.size)} bytes` : undefined), ...fact("sha256", r.sha256), ...fact("In folder", r.parents), ...fact("Description", r.description, true)], shown: ["path", "name", "contentType", "size", "sha256", "parents", "description"] };
  if (operation === "drive.files.trash") return { kind: "change", where: "Google Drive", action: "Move a file to Trash (restorable for 30 days)", facts: fact("File", r.id), shown: ["id"] };
  const invites = (value: unknown) => ({ all: "everyone invited is emailed", externalOnly: "only guests outside your organisation are emailed", none: "nobody is emailed" } as Record<string, string>)[said(value) || "none"] ?? said(value);
  // A change's empty value clears it: said so («cleared», «all removed»), never left out.
  const cleared = operation === "calendar.events.patch";
  const eventFacts = (): ApprovalFact[] => [...fact("Calendar", r.calendarId), ...fact("Event", r.id), ...fact("Title", r.summary, false, cleared ? "cleared" : "none"), ...fact("Starts", eventTime(r.start, true)), ...fact("Ends", eventTime(r.end, true)),
    ...fact("Where", r.location, false, cleared ? "cleared" : "none"), ...fact("Guests", r.attendees, false, cleared ? "all removed" : "none"), ...fact("Repeats", r.recurrence, false, cleared ? "no longer repeats" : "no"),
    ...fact("Description", r.description, true, cleared ? "cleared" : "none"), { label: "Invitations", value: `${invites(r.sendUpdates)} (${said(r.sendUpdates) || "none"})` }];
  const eventKeys = ["calendarId", "id", "summary", "start", "end", "location", "attendees", "recurrence", "description", "sendUpdates"];
  if (operation === "calendar.events.insert") return { kind: "change", where: "Google Calendar", action: "Create an event", facts: eventFacts(), shown: eventKeys };
  if (operation === "calendar.events.patch") return { kind: "change", where: "Google Calendar", action: "Change an event (only what is listed)", facts: eventFacts(), shown: eventKeys };
  if (operation === "calendar.events.delete") return { kind: "change", where: "Google Calendar", action: "Delete (cancel) an event", facts: [...fact("Calendar", r.calendarId), ...fact("Event", r.id), { label: "Invitations", value: `${invites(r.sendUpdates)} (${said(r.sendUpdates) || "none"})` }], shown: ["calendarId", "id", "sendUpdates"] };
  return undefined;
}
/** An event's start or end as given: its time (and time zone), or its day; nothing when none was given. */
function eventTime(time: unknown, optional = false): string | undefined {
  if (time === undefined || time === null) return optional ? undefined : "?";
  const t = time as { dateTime?: unknown; date?: unknown; timeZone?: unknown };
  return `${said(t.dateTime ?? t.date)}${t.timeZone ? ` (${said(t.timeZone)})` : ""}`;
}

/** A change's request as it goes out: rebuilt from its approval's content and seed, never stored. */
export interface GoogleWire { method: string; url: string; headers: Record<string, string>; body?: string }
/** Every approval of Google's: its provider as stored. */
export const GOOGLE_PROVIDER = "connector:google";
const blobFacts = (blobs: readonly ApprovalBlobInfo[]) => blobs.map(({ name, type, size, sha256 }) => ({ name: name ?? "attachment", type, size, sha256 }));
/** The attachments of a draft sent, as `mimeMessage` takes them. */
export const draftAttachments = (blobs: readonly ApprovalBlob[]): MailAttachment[] => blobs.map(({ name, type, bytes }) => ({ name: name ?? "attachment", type, bytes }));

/**
 * What needs Household's zod (`lib.z`) and its errors (`lib.userError`): the operations' schemas and the requests they
 * build, a draft composed, the approvals' descriptors. The same code as before Google was a plugin, made by each
 * `describe` and `activate` from what the plugin is handed (none of it is module state).
 */
export function googleOperations(lib: Pick<PluginLib, "z" | "userError">) {
  const z = lib.z;
  const id = z.string().min(1).max(256).refine(v => v !== "." && v !== ".." && !/[\/\\\x00-\x1f]/.test(v), "invalid Google resource id");
  const text = z.string().max(2000);
  const page = { pageToken: text.optional(), maxResults: z.number().int().min(1).max(50).default(20) };
  /** One header line's worth: no CR or LF, so a value cannot add headers of its own. */
  const header = z.string().max(998).refine(v => !/[\r\n]/.test(v), "no line breaks in headers");
  const addresses = z.array(header.refine(v => v.includes("@"), "an email address")).max(100);
  /** What a written Drive file holds: text in, converted by Drive when `mimeType` names a Google format. */
  const content = { content: z.string().max(1024 * 1024).optional(), contentType: z.enum(["text/plain", "text/markdown", "text/csv", "text/html", "application/json"]).default("text/plain") };
  const when = z.union([z.strictObject({ dateTime: z.iso.datetime({ offset: true }), timeZone: text.optional() }), z.strictObject({ date: z.iso.date() })]);
  const event = { summary: text.optional(), description: z.string().max(8000).optional(), location: text.optional(), attendees: addresses.optional(), recurrence: z.array(text).max(10).optional() };
  const sendUpdates = z.enum(["all", "externalOnly", "none"]).default("none");
  const mail = { to: addresses.default([]), cc: addresses.optional(), bcc: addresses.optional(), subject: header.default(""), text: z.string().max(200_000).default(""), html: z.string().max(500_000).optional(), threadId: id.optional(), inReplyTo: header.optional(), references: header.optional() };
  /** A path relative to the pet's ~/.household/outbox, as mail attachments take it. */
  const outboxPath = z.string().min(1).max(1024).refine(v => !v.includes("\0") && v.split("/").every(part => part && part !== "." && part !== ".."), "a path relative to ~/.household/outbox, without . or .. components");
  const mediaType = z.string().max(255).regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i, "a MIME type such as application/pdf");
  const defineOperation = <S extends z.ZodType>({ path, query, body, version = 1, ...info }: OperationSpec<S>): Operation => ({
    ...info,
    version,
    request: (input, seed) => {
      const parsed = info.schema.safeParse(input);
      if (!parsed.success) throw lib.userError(`Invalid parameters: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
      const a = parsed.data;
      return { params: a, path: path(a), query: query?.(a), body: body?.(a, seed) };
    },
  });
  /** Closed operation registry: no supplied hosts, URLs, headers, HTTP methods or arbitrary paths. */
  const GOOGLE_OPERATIONS = {
    "gmail.messages.list": defineOperation({ service: "gmail", description: "Search mail using Gmail q syntax. Follow nextPageToken with pageToken; read returned IDs with gmail.messages.get.", schema: z.strictObject({ q: text.optional(), ...page }), path: () => "/gmail/v1/users/me/messages", query: a => a }),
    "gmail.messages.get": defineOperation({ service: "gmail", description: "Read one message, its headers and decoded text/HTML parts. Attachment data is not fetched.", schema: z.strictObject({ id }), path: a => `/gmail/v1/users/me/messages/${enc(a.id)}`, query: () => ({ format: "full" }), message: true }),
    "gmail.threads.get": defineOperation({ service: "gmail", description: "Read messages in a thread with decoded body parts.", schema: z.strictObject({ id }), path: a => `/gmail/v1/users/me/threads/${enc(a.id)}`, query: () => ({ format: "full" }), message: true }),
    "gmail.labels.list": defineOperation({ service: "gmail", description: "List mail labels.", schema: z.strictObject({}), path: () => "/gmail/v1/users/me/labels" }),
    "gmail.drafts.list": defineOperation({ service: "gmail", description: "List drafts (IDs and their message IDs).", schema: z.strictObject(page), path: () => "/gmail/v1/users/me/drafts", query: a => a }),
    "gmail.messages.send": defineOperation({ service: "gmail", write: true, method: "POST", description: "Send an email as this account. to/cc/bcc are addresses («Name <a@b.c>» or a@b.c); text is the plain body, html an optional alternative. To reply, pass the thread's threadId and the original's Message-ID header as inReplyTo (and references).", schema: z.strictObject({ ...mail, to: addresses.min(1) }), path: () => "/gmail/v1/users/me/messages/send", body: (a, seed) => json(defined({ raw: mimeMessage(a, seed), threadId: a.threadId })) }),
    "gmail.drafts.create": defineOperation({ service: "gmail", write: true, method: "POST", description: "Save a draft for the owner to review and send. Same fields as gmail.messages.send; to may be empty.", schema: z.strictObject(mail), path: () => "/gmail/v1/users/me/drafts", body: (a, seed) => json({ message: defined({ raw: mimeMessage(a, seed), threadId: a.threadId }) }) }),
    "gmail.drafts.send": defineOperation({ service: "gmail", write: true, method: "POST", description: "Send an existing draft by its draft id. Under every access, Household reads the draft into an email (to, cc, bcc, subject, text, HTML, attachments, reply headers), shows exactly that when the owner approves each change, sends it as a new message in the draft's thread and deletes the draft; a draft with anything else (another header, an inline image, text it cannot decode, attachments over 18 MiB) is refused.", schema: z.strictObject({ id }), path: () => "/gmail/v1/users/me/drafts/send", body: a => json({ id: a.id }) }),
    "gmail.messages.modify": defineOperation({ service: "gmail", write: true, method: "POST", description: "Add or remove labels on a message: mark read (remove UNREAD), archive (remove INBOX), star (add STARRED), or a label id from gmail.labels.list.", schema: z.strictObject({ id, addLabelIds: z.array(id).max(20).default([]), removeLabelIds: z.array(id).max(20).default([]) }), path: a => `/gmail/v1/users/me/messages/${enc(a.id)}/modify`, body: a => json({ addLabelIds: a.addLabelIds, removeLabelIds: a.removeLabelIds }) }),
    "gmail.messages.trash": defineOperation({ service: "gmail", write: true, method: "POST", description: "Move a message to Trash (Gmail empties it after 30 days). There is no permanent delete.", schema: z.strictObject({ id }), path: a => `/gmail/v1/users/me/messages/${enc(a.id)}/trash` }),
    "drive.files.list": defineOperation({ service: "drive", description: "Search Drive using Drive v3 q syntax (for example trashed = false and name contains 'report'). Returns metadata, not content.", schema: z.strictObject({ q: text.default("trashed = false"), pageToken: text.optional(), pageSize: z.number().int().min(1).max(50).default(20), orderBy: text.optional() }), path: () => "/drive/v3/files", query: a => ({ ...a, fields: "nextPageToken,incompleteSearch,files(id,name,mimeType,modifiedTime,size,webViewLink,description)", supportsAllDrives: true, includeItemsFromAllDrives: true }) }),
    "drive.files.get": defineOperation({ service: "drive", description: "Read file metadata. Use export for Google Docs, Sheets and Slides text.", schema: z.strictObject({ id }), path: a => `/drive/v3/files/${enc(a.id)}`, query: () => ({ fields: "id,name,mimeType,description,modifiedTime,size,webViewLink,exportLinks", supportsAllDrives: true }) }),
    "drive.files.export": defineOperation({ service: "drive", description: "Read a Google Workspace document as text/plain, text/csv (Sheets first sheet), or text/markdown (Docs). Large responses are refused; to get a file (PDF, scan, photo, or a Doc as PDF/DOCX) use drive.files.download.", schema: z.strictObject({ id, mimeType: z.enum(["text/plain", "text/csv", "text/markdown"]).default("text/plain") }), path: a => `/drive/v3/files/${enc(a.id)}/export`, query: a => ({ mimeType: a.mimeType }), text: true }),
    "drive.files.create": defineOperation({ service: "drive", write: true, method: "POST", description: "Create a file or folder. With content (text up to 1 MiB, of contentType), the file holds it — for a PDF, image or any other file from your home use drive.files.upload; mimeType application/vnd.google-apps.document (or .spreadsheet for CSV) converts it to a Google Doc or Sheet, application/vnd.google-apps.folder makes a folder. parents are folder ids.", schema: z.strictObject({ name: text.min(1), mimeType: text.optional(), parents: z.array(id).max(1).optional(), description: text.optional(), ...content }), path: a => (a.content === undefined ? "/drive/v3/files" : "/upload/drive/v3/files"), query: a => ({ ...(a.content === undefined ? {} : { uploadType: "multipart" }), supportsAllDrives: true, fields: fileFields }), body: (a, seed) => (a.content === undefined ? json(driveMeta(a)) : upload(driveMeta(a), a.contentType, a.content, seed)) }),
    "drive.files.update": defineOperation({ service: "drive", write: true, method: "PATCH", description: "Rename, describe, move (addParents/removeParents folder ids) or replace a file's content (text, of contentType; a Google Doc takes it as its new text).", schema: z.strictObject({ id, name: text.min(1).optional(), description: text.optional(), addParents: z.array(id).max(1).optional(), removeParents: z.array(id).max(10).optional(), ...content }), path: a => `${a.content === undefined ? "" : "/upload"}/drive/v3/files/${enc(a.id)}`, query: a => defined({ ...(a.content === undefined ? {} : { uploadType: "multipart" }), addParents: a.addParents?.join(","), removeParents: a.removeParents?.join(","), supportsAllDrives: true, fields: fileFields }), body: (a, seed) => (a.content === undefined ? json(driveMeta(a)) : upload(driveMeta(a), a.contentType, a.content, seed)) }),
    "drive.files.upload": defineOperation({ service: "drive", write: true, method: "POST", file: "upload", description: "Upload a file from your home to Drive as is: a PDF, scan, photo, Office document or archive, up to 50 MiB. path is relative to your ~/.household/outbox (put the file there first). name defaults to the file's name; contentType is guessed from its extension when omitted. parents are folder ids.", schema: z.strictObject({ path: outboxPath, name: text.min(1).optional(), contentType: mediaType.optional(), parents: z.array(id).max(1).optional(), description: text.optional() }), path: () => "/upload/drive/v3/files", query: () => ({ uploadType: "resumable", supportsAllDrives: true, fields: fileFields }) }),
    "drive.files.download": defineOperation({ service: "drive", file: "download", description: "Download a Drive file into your inbox, up to 50 MiB, and return its path there: PDFs, scans, photos, any stored file as is. Google Docs, Sheets, Slides and Drawings are exported, as exportMimeType (default application/pdf). Folders cannot be downloaded.", schema: z.strictObject({ id, exportMimeType: z.enum(Object.keys(DRIVE_EXPORTS) as [keyof typeof DRIVE_EXPORTS]).optional() }), path: a => `/drive/v3/files/${enc(a.id)}`, query: () => ({ fields: "id,name,mimeType,size", supportsAllDrives: true }) }),
    "drive.files.trash": defineOperation({ service: "drive", write: true, method: "PATCH", description: "Move a file or folder to Trash (restorable for 30 days). There is no permanent delete and no sharing.", schema: z.strictObject({ id }), path: a => `/drive/v3/files/${enc(a.id)}`, query: () => ({ supportsAllDrives: true, fields: fileFields }), body: () => json({ trashed: true }) }),
    "calendar.calendarList.list": defineOperation({ service: "calendar", description: "List accessible calendars and their IDs.", schema: z.strictObject(page), path: () => "/calendar/v3/users/me/calendarList", query: a => a }),
    "calendar.events.list": defineOperation({ service: "calendar", description: "List events. calendarId defaults to primary. timeMin/timeMax are RFC3339 with timezone. Recurrences are expanded; results ordered by start time.", schema: z.strictObject({ calendarId: id.default("primary"), timeMin: z.iso.datetime({ offset: true }).optional(), timeMax: z.iso.datetime({ offset: true }).optional(), q: text.optional(), ...page }), path: a => `/calendar/v3/calendars/${enc(a.calendarId)}/events`, query: ({ calendarId, ...a }) => ({ ...a, singleEvents: true, orderBy: "startTime" }) }),
    "calendar.events.get": defineOperation({ service: "calendar", description: "Read an event's details.", schema: z.strictObject({ calendarId: id.default("primary"), id }), path: a => `/calendar/v3/calendars/${enc(a.calendarId)}/events/${enc(a.id)}` }),
    "calendar.events.insert": defineOperation({ service: "calendar", write: true, method: "POST", description: "Create an event. start/end are {dateTime (RFC3339 with offset), timeZone?} or {date: YYYY-MM-DD} for all-day (end exclusive). attendees are emails; sendUpdates (default none) decides whether Google emails them.", schema: z.strictObject({ calendarId: id.default("primary"), ...event, summary: text.min(1), start: when, end: when, sendUpdates }), path: a => `/calendar/v3/calendars/${enc(a.calendarId)}/events`, query: a => ({ sendUpdates: a.sendUpdates }), body: a => json(eventBody(a)) }),
    "calendar.events.patch": defineOperation({ service: "calendar", write: true, method: "PATCH", description: "Change an event: only the fields given. attendees replaces the whole list. sendUpdates as in insert.", schema: z.strictObject({ calendarId: id.default("primary"), id, ...event, start: when.optional(), end: when.optional(), sendUpdates }), path: a => `/calendar/v3/calendars/${enc(a.calendarId)}/events/${enc(a.id)}`, query: a => ({ sendUpdates: a.sendUpdates }), body: a => json(eventBody(a)) }),
    "calendar.events.delete": defineOperation({ service: "calendar", write: true, method: "DELETE", description: "Delete (cancel) an event. sendUpdates as in insert.", schema: z.strictObject({ calendarId: id.default("primary"), id, sendUpdates }), path: a => `/calendar/v3/calendars/${enc(a.calendarId)}/events/${enc(a.id)}`, query: a => ({ sendUpdates: a.sendUpdates }) }),
  } satisfies Record<string, Operation>;
  /**
   * An operation's request from its arguments. `seed`: what its multipart boundaries are drawn from (a stored approval's
   * id: rebuilt byte for byte after a restart); a random one when the request is not rebuilt.
   */
  function googleRequest(operation: string, input: unknown, seed: string = randomUUID()) {
    if (!Object.hasOwn(GOOGLE_OPERATIONS, operation)) throw lib.userError("Unknown Google operation; call household_connectors_google_operations");
    const spec: Operation = GOOGLE_OPERATIONS[operation as keyof typeof GOOGLE_OPERATIONS];
    const { params, path, query, body } = spec.request(input, seed);
    const url = new URL(path, "https://www.googleapis.com");
    for (const [key, value] of Object.entries(query ?? {})) if (value !== undefined) url.searchParams.set(key, String(value));
    return { params, url, spec, init: { method: spec.method ?? "GET", ...(body ? { body: body.data, headers: { "content-type": body.type } } : {}) } };
  }
  /** What a composed draft is checked against: an email's fields, and a References header as long as a thread makes it. */
  const draftSchema = z.strictObject({ ...mail, from: addresses.element.optional(), references: z.string().max(16_000).refine(v => !/[\r\n]/.test(v), "no line breaks in headers").optional() });

  /**
   * A draft's new message, composed by the builder an email sent uses (`mimeMessage`), and what its card shows: the
   * same fields, and each attachment's name, type, size and sha256. Undefined when the fields are no email's.
   */
  function composeDraft(id: string, fields: DraftFields, files: readonly MailAttachment[], seed: string = randomUUID()): { review: Record<string, unknown>; url: URL; body: string } | undefined {
    const parsed = draftSchema.safeParse(fields);
    if (!parsed.success) return undefined;
    const mail = parsed.data;
    const raw = mimeMessage({ ...mail, attachments: files }, seed);
    const attachments = files.map((file) => ({ name: file.name, type: file.type, size: file.bytes.length, sha256: createHash("sha256").update(file.bytes).digest("hex") }));
    return {
      review: { id, ...mail, ...(attachments.length ? { attachments } : {}) },
      url: new URL("/gmail/v1/users/me/messages/send", "https://www.googleapis.com"),
      body: JSON.stringify(defined({ raw, threadId: mail.threadId })),
    };
  }
  const wire = ({ url, init }: ReturnType<typeof googleRequest>): GoogleWire => ({
    method: init.method, url: url.toString(), headers: { ...((init as { headers?: Record<string, string> }).headers ?? {}) },
    ...((init as { body?: string }).body !== undefined ? { body: (init as { body?: string }).body } : {}),
  });
  /**
   * A draft sent as a new message, as approved: the draft (`draftId`) at the revision the owner was shown, and the
   * fields its message is composed from; its attachments are the approval's blobs. Never a token.
   */
  const draftSendContent = z.strictObject({ draftId: id, revision: z.string().min(1).max(256), fields: draftSchema });
  /** A file uploaded to Drive, as approved: where it came from, what it is called there; its bytes are the approval's blob. */
  const uploadContent = z.strictObject({ path: outboxPath, name: text.min(1), contentType: mediaType, parents: z.array(id).max(1).optional(), description: text.optional() });
  /**
   * The approvals of Google's changes, declared without a connection (p2-design.md §2.2): each write operation's content
   * (its parameters, as its schema parses them), what the owner is shown of it, and its request rebuilt from it and a
   * seed. A draft sent and a Drive upload carry what was read (the draft's fields, the file) as content and blobs.
   */
  const GOOGLE_APPROVAL_OPERATIONS: readonly ApprovalOperationDescriptor[] = Object.entries(GOOGLE_OPERATIONS).flatMap(([name, op]: [string, Operation]): ApprovalOperationDescriptor[] => {
    if (!op.write) return [];
    const base = { provider: GOOGLE_PROVIDER, id: name, version: op.version, keys: "writes" as const };
    if (name === "gmail.drafts.send") {
      const descriptor: ApprovalOperationDescriptor<DraftSendContent> = {
        ...base, content: draftSendContent,
        preview: (c, blobs) => googleApprovalPreview(name, { id: c.draftId, ...c.fields, ...(blobs.length ? { attachments: blobFacts(blobs) } : {}) }),
        request: (c, seed, blobs): GoogleWire => ({ method: "POST", url: "https://www.googleapis.com/gmail/v1/users/me/messages/send", headers: { "content-type": "application/json" }, body: JSON.stringify(defined({ raw: mimeMessage({ ...c.fields, attachments: draftAttachments(blobs) }, seed), threadId: c.fields.threadId })) }),
      };
      return [descriptor as ApprovalOperationDescriptor];
    }
    if (name === "drive.files.upload") {
      const descriptor: ApprovalOperationDescriptor<UploadContent> = {
        ...base, content: uploadContent,
        preview: (c, blobs) => googleApprovalPreview(name, { ...c, ...(blobs[0] ? { size: blobs[0].size, sha256: blobs[0].sha256 } : {}) }),
        // The resumable session's start: its metadata; the bytes go to the session it opens, inside the execution only.
        request: (c, seed, blobs): GoogleWire => {
          const { url, init } = googleRequest(name, { path: c.path, name: c.name, contentType: c.contentType, ...(c.parents ? { parents: c.parents } : {}), ...(c.description !== undefined ? { description: c.description } : {}) }, seed);
          return { method: init.method, url: url.toString(), headers: { "content-type": "application/json; charset=UTF-8", "x-upload-content-type": c.contentType, "x-upload-content-length": String(blobs[0]?.size ?? 0) }, body: JSON.stringify(defined({ name: c.name, parents: c.parents, description: c.description })) };
        },
      };
      return [descriptor as ApprovalOperationDescriptor];
    }
    return [{ ...base, content: op.schema, preview: (c) => googleApprovalPreview(name, c), request: (c, seed) => wire(googleRequest(name, c, seed)) }];
  });
  return { GOOGLE_OPERATIONS, googleRequest, composeDraft, GOOGLE_APPROVAL_OPERATIONS };
}
/** Google's operations as `googleOperations` makes them. */
export type GoogleOperations = ReturnType<typeof googleOperations>;
export type GoogleOperation = keyof GoogleOperations["GOOGLE_OPERATIONS"];
/** A draft sent as a new message, as approved (its content, parsed). */
export interface DraftSendContent { draftId: string; revision: string; fields: DraftFields }
/** A file uploaded to Drive, as approved (its content, parsed). */
export interface UploadContent { path: string; name: string; contentType: string; parents?: string[]; description?: string }
