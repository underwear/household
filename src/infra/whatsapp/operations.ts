import { z } from "zod";
import { HouseholdError } from "../../core/errors";
import type { ApprovalPreview } from "../../core/approvals";
import type { ApprovalBlobInfo, ApprovalOperationDescriptor } from "../../core/approval-records";

/** A chat: a JID from chats.list, or a phone number in international format (digits, an optional +). */
const chat = z.string().min(3).max(200).refine(v => /^\+?[\d\s()-]{6,24}$/.test(v) || /^[\w.:-]+@(s\.whatsapp\.net|g\.us|lid)$/.test(v), "a chat JID from chats.list or a phone number like +34600111222");
const messageId = z.string().min(1).max(200).regex(/^[\w.:-]+$/);
const limit = (max: number, fallback: number) => z.number().int().min(1).max(max).default(fallback);
const time = z.iso.datetime({ offset: true });
/**
 * `version`: a write's request version (1 unless given): a change to what an approval asks of WhatsApp, rebuilt from
 * its content, bumps it, and pins it anew.
 */
interface Operation { description: string; schema: z.ZodType; write?: true; version?: number }
export const WHATSAPP_OPERATIONS = {
  "chats.list": { description: "List chats, most recent first, with each one's last message. query filters by name or number. Follow nextBefore with before for older chats.", schema: z.strictObject({ query: z.string().max(200).optional(), limit: limit(100, 30), before: time.optional() }) },
  "messages.list": { description: "Read a chat's messages, oldest first. Edits and deletions keep everything: text is a message's last version; previous its earlier texts, oldest first, each with until (when it was replaced; text null if Household never saw that version); edited the last edit's time; deleted when it was deleted for everyone (people in the chat no longer see it: treat it as withdrawn, but its text and file are still here), deletedBy when a group admin deleted someone else's message; unseen when Household heard of an edit or deletion but never saw the message. note says all this in words; read it. A message can be edited several times and then deleted. Without chat: the newest messages across all chats, newest first. before/after are ISO times; follow nextBefore for older ones.", schema: z.strictObject({ chat: chat.optional(), limit: limit(200, 50), before: time.optional(), after: time.optional() }) },
  "messages.search": { description: "Full-text search over the messages Household has seen (words, prefix match), newest first; optionally in one chat. Matches earlier versions of edited messages too, and deleted ones (see note).", schema: z.strictObject({ query: z.string().min(1).max(200), chat: chat.optional(), limit: limit(100, 30) }) },
  "contacts.search": { description: "Find people by saved name, their own WhatsApp name or part of their number.", schema: z.strictObject({ query: z.string().min(1).max(200), limit: limit(100, 20) }) },
  "media.download": { description: "Save a message's photo, video, audio, sticker or document into your inbox folder and return its path. A deleted message's file is served from Household's own copy when it kept one.", schema: z.strictObject({ chat, messageId }) },
  "messages.send": { description: "Send a text message as the owner. to is a chat JID or a phone number. replyTo quotes a message of that chat. Only what the people you work for asked you to send.", schema: z.strictObject({ to: chat, text: z.string().min(1).max(4000), replyTo: messageId.optional() }), write: true },
  "files.send": { description: "Send a file from your outbox folder as the owner: images and videos as media, the rest as documents. Only what the people you work for asked you to send.", schema: z.strictObject({ to: chat, path: z.string().min(1).max(1024), caption: z.string().max(1024).optional() }), write: true },
  "messages.react": { description: "React to a message with one emoji; an empty emoji removes the reaction.", schema: z.strictObject({ chat, messageId, emoji: z.string().max(16) }), write: true },
} satisfies Record<string, Operation>;
export type WhatsAppOperation = keyof typeof WHATSAPP_OPERATIONS;

/** An operation with its parameters as its schema parsed them: telling `name` tells the type of `params`. */
export type WhatsAppCall = { [K in WhatsAppOperation]: { name: K; spec: Operation; params: z.infer<(typeof WHATSAPP_OPERATIONS)[K]["schema"]> } }[WhatsAppOperation];

export function whatsappOperation(operation: string, input: unknown): WhatsAppCall {
  if (!Object.hasOwn(WHATSAPP_OPERATIONS, operation)) throw new HouseholdError("Unknown WhatsApp operation; call household_connectors_whatsapp_operations");
  const spec: Operation = WHATSAPP_OPERATIONS[operation as WhatsAppOperation];
  const parsed = spec.schema.safeParse(input);
  if (!parsed.success) throw new HouseholdError(`Invalid parameters: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  // The schema of `operation` parsed `params`, so they are of its type.
  return { name: operation, spec, params: parsed.data } as WhatsAppCall;
}
export function whatsappCatalog(writable: boolean) {
  return Object.entries(WHATSAPP_OPERATIONS).filter(([, op]: [string, Operation]) => !op.write || writable).map(([name, op]) => ({ name, description: op.description, write: "write" in op, parameters: z.toJSONSchema(op.schema) }));
}
/** A phone number's digits, or undefined for a JID. */
export const phoneDigits = (value: string) => value.includes("@") ? undefined : value.replace(/\D/g, "");

/**
 * A change's card, from what the owner reviews of it (`to` named with its number, the text, a file's description),
 * showing every parameter it carries (`shown`): a send is a message to someone; a reaction is a change.
 */
export function whatsappApprovalPreview(operation: string, reviewed: unknown): ApprovalPreview | undefined {
  const r = (reviewed ?? {}) as { to?: string; address?: string; text?: string; replyTo?: string; file?: string; caption?: string; emoji?: string; message?: string };
  const address = r.address === undefined ? {} : { address: r.address };
  if (!r.to) return undefined;
  if (operation === "messages.send") return { kind: "message", what: "a WhatsApp message", to: r.to, ...address, text: r.text ?? "", facts: r.replyTo ? [{ label: "In reply to", value: r.replyTo, quote: true }] : [], shown: ["to", "address", "text", "replyTo"] };
  if (operation === "files.send") return { kind: "message", what: "a file on WhatsApp", to: r.to, ...address, text: r.caption ?? "", facts: [{ label: "File", value: r.file ?? "?" }], shown: ["to", "address", "file", "caption"] };
  if (operation === "messages.react") return { kind: "change", where: "WhatsApp", action: r.emoji === "(remove reaction)" ? "Remove your reaction" : "React to a message", facts: [...(r.emoji === "(remove reaction)" ? [] : [{ label: "Reaction", value: r.emoji ?? "" }]), { label: "In the chat with", value: r.to }, ...(r.address === undefined || r.address === r.to ? [] : [{ label: "Address", value: r.address }]), { label: "To the message", value: r.message ?? "", quote: true }], shown: ["to", "address", "emoji", "message"] };
  return undefined;
}

/** `text` cut to at most `max` UTF-16 units, never through a character (a surrogate pair stays whole or goes). */
export function boundedText(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = "";
  for (const character of text) { if (out.length + character.length > max) break; out += character; }
  return out;
}
/** How much of a quoted message a reply carries: what its card shows in full, and what goes with it. */
export const QUOTE_MAX = 1024;
/** How long a chat's name may be on a card; a longer one is cut to it. */
export const NAME_MAX = 1000;

/** Every approval of WhatsApp's: its provider as stored. */
export const WHATSAPP_PROVIDER = "connector:whatsapp";
/**
 * Who a change goes to as the owner was shown it: the chat's name as Household knows it (`name`: a saved name, or one
 * the other side chose) and its number or JID (`address`).
 */
const shownAs = { name: z.string().min(1).max(NAME_MAX), address: z.string().min(1).max(NAME_MAX) };
/** A message pointed at (one quoted, or reacted to), as it was when the change was asked: what WhatsApp needs of it. */
const pointedAt = { fromMe: z.boolean(), sender: z.string().min(1).max(200).optional() };
/**
 * A message sent, as approved: to whom, its text, and the message it quotes, with that message's text as it was (at
 * most `QUOTE_MAX`): what its card shows is what goes with it.
 */
const sendContent = z.strictObject({ to: chat, text: z.string().min(1).max(4000), replyTo: z.strictObject({ id: messageId, ...pointedAt, text: z.string().max(QUOTE_MAX) }).optional(), ...shownAs });
/** A file sent, as approved: to whom, from where, its caption; its bytes (and name and type) are the approval's blob. */
const fileContent = z.strictObject({ to: chat, path: z.string().min(1).max(1024), caption: z.string().max(1024).optional(), ...shownAs });
/** A reaction, as approved: the message (`target`: none when Household never saw it), and how it was shown (`message`). */
const reactContent = z.strictObject({ chat, messageId, emoji: z.string().max(16), target: z.strictObject(pointedAt).optional(), message: z.string().max(1000), ...shownAs });
export type WhatsAppSendContent = z.output<typeof sendContent>;
export type WhatsAppFileContent = z.output<typeof fileContent>;
export type WhatsAppReactContent = z.output<typeof reactContent>;
/**
 * What an approved change asks of the linked device, rebuilt from its content (and its blob): a text sent (quoting a
 * message), a file sent (its bytes the blob of this name, type, size and hash), or a reaction. `to` and `chat` are as
 * the bot gave them: a phone number is looked up with WhatsApp as it is carried out.
 */
export type WhatsAppWire =
  | { call: "sendText"; to: string; text: string; quoted?: { id: string; fromMe: boolean; sender?: string; text: string } }
  | { call: "sendFile"; to: string; file: { name: string; mimetype: string; size: number; sha256: string }; caption?: string }
  | { call: "react"; chat: string; target: { id: string; fromMe: boolean; sender?: string }; emoji: string };
/** A file as its card describes it: name, type, size and the start of its hash. */
export const whatsappFileLine = (blob: ApprovalBlobInfo) => `${blob.name ?? "file"} (${blob.type}, ${blob.size} bytes, sha256 ${blob.sha256.slice(0, 16)}…)`;
const fileOf = (blobs: readonly ApprovalBlobInfo[]) => {
  const blob = blobs[0];
  return blob ? { name: blob.name ?? "file", mimetype: blob.type, size: blob.size, sha256: blob.sha256 } : { name: "file", mimetype: "application/octet-stream", size: 0, sha256: "" };
};

/**
 * The approvals of WhatsApp's changes, declared without a connection (p2-design.md §2.2): each write operation's
 * content (what the bot asked, with who it goes to and the message it points at as they were shown), the owner's card
 * of it, and what it asks of the linked device (the seed changes nothing).
 */
export const WHATSAPP_APPROVAL_OPERATIONS: readonly ApprovalOperationDescriptor[] = [
  {
    provider: WHATSAPP_PROVIDER, id: "messages.send", version: (WHATSAPP_OPERATIONS["messages.send"] as Operation).version ?? 1, keys: "writes", content: sendContent,
    preview: (content) => {
      const c = content as WhatsAppSendContent;
      return whatsappApprovalPreview("messages.send", { to: c.name, address: c.address, text: c.text, ...(c.replyTo ? { replyTo: c.replyTo.text } : {}) });
    },
    request: (content): WhatsAppWire => {
      const c = content as WhatsAppSendContent;
      return { call: "sendText", to: c.to, text: c.text, ...(c.replyTo ? { quoted: { id: c.replyTo.id, fromMe: c.replyTo.fromMe, ...(c.replyTo.sender !== undefined ? { sender: c.replyTo.sender } : {}), text: c.replyTo.text } } : {}) };
    },
  },
  {
    provider: WHATSAPP_PROVIDER, id: "files.send", version: (WHATSAPP_OPERATIONS["files.send"] as Operation).version ?? 1, keys: "writes", content: fileContent,
    preview: (content, blobs) => {
      const c = content as WhatsAppFileContent;
      return whatsappApprovalPreview("files.send", { to: c.name, address: c.address, file: blobs[0] ? whatsappFileLine(blobs[0]) : c.path, ...(c.caption !== undefined ? { caption: c.caption } : {}) });
    },
    request: (content, _seed, blobs): WhatsAppWire => {
      const c = content as WhatsAppFileContent;
      return { call: "sendFile", to: c.to, file: fileOf(blobs), ...(c.caption !== undefined ? { caption: c.caption } : {}) };
    },
  },
  {
    provider: WHATSAPP_PROVIDER, id: "messages.react", version: (WHATSAPP_OPERATIONS["messages.react"] as Operation).version ?? 1, keys: "writes", content: reactContent,
    preview: (content) => {
      const c = content as WhatsAppReactContent;
      return whatsappApprovalPreview("messages.react", { to: c.name, address: c.address, emoji: c.emoji || "(remove reaction)", message: c.message });
    },
    request: (content): WhatsAppWire => {
      const c = content as WhatsAppReactContent;
      return { call: "react", chat: c.chat, target: { id: c.messageId, fromMe: c.target?.fromMe ?? false, ...(c.target?.sender !== undefined ? { sender: c.target.sender } : {}) }, emoji: c.emoji };
    },
  },
];
