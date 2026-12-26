import { expect, test } from "bun:test";
import type { z } from "zod";
import { ConnectorWrites, connectorWriteCard, connectorWriteResult, showsAll, type ConnectorWriteView } from "../../src/app/connector-writes";
import { approvalCards } from "../../src/app/approval-cards";
import { approvalCard, oneLine, type ApprovalPreview } from "../../src/core/approvals";
import { decodeMail, draftMessage, googleApprovalPreview, googleOperations } from "../../src/plugins/google/operations.ts";
import { createHash } from "node:crypto";
import { slackApprovalPreview, slackOperations } from "../../src/plugins/slack-connector/operations.ts";
import { microsoftApprovalPreview, microsoftOperations } from "../../src/plugins/microsoft/operations.ts";
import { MAIL_OPERATIONS, mailApprovalPreview } from "../../src/infra/mail/operations";
import { whatsappApprovalPreview } from "../../src/infra/whatsapp/operations";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { slackHtml } from "../../src/plugins/slack/html.ts";
import { pieces } from "../../src/plugins/slack/render.ts";
import { pluginLib } from "../../src/app/plugin-host";
import { splitFormatted, telegramHtml } from "../../src/plugins/telegram/html.ts";
import { HouseholdError } from "../../src/core/errors";

const { composeDraft, GOOGLE_OPERATIONS } = googleOperations(pluginLib());
const { SLACK_OPERATIONS } = slackOperations(pluginLib());

const caller = { house: "home", pet: "alice" };
const AT = new Date("2026-12-20T08:41:00Z");
const LATER = new Date(AT.getTime() + 600_000).toISOString();
/** What Sol and Opus tried: a value that would read as the card's own lines if it were not quoted or kept on one line. */
const PROBE = "ok\n\nAccount: Other · me\n\nExpires in 10 min";

test("one card builder: a message asks to send it, quotes it, says whom it goes to; a change says what it does and every value; the expiry is a quiet footer", () => {
  const card = approvalCard({ kind: "message", what: "a WhatsApp message", to: "Taxi Ricard Sils (+34600111222)", text: "At 9 at <the> station", shown: [] }, { account: "Igor", expiresAt: LATER, now: AT.getTime() });
  expect(card.text).toBe("<b>Send a WhatsApp message to Taxi Ricard Sils (+34600111222)?</b>\n\n<blockquote>At 9 at &lt;the&gt; station</blockquote>\n\nTo: Taxi Ricard Sils (+34600111222)\nFrom: Igor\n\n<i>Expires in 10 min</i>");
  expect([card.approve, card.deny, card.working]).toEqual(["Send", "Don't send", "Sending…"]);
  expect([card.outcome("done", AT, "Europe/Madrid"), card.outcome("denied"), card.outcome("expired"), card.outcome("failed", AT, undefined, "access was revoked")]).toEqual(["Sent ✓ 09:41", "Not sent", "Expired: not sent", "Failed: access was revoked"]);
  const change = approvalCard({ kind: "change", where: "Gmail", action: "Change a message's labels", facts: [{ label: "Add", value: "STARRED" }], shown: [] }, { account: "me@example.org", expiresAt: AT.toISOString(), now: AT.getTime() });
  expect(change.text).toBe("<b>Make this change in Gmail?</b>\n\nChange a message's labels\nAdd: STARRED\n\nAccount: me@example.org\n\n<i>Expired</i>");
  expect([change.approve, change.deny, change.outcome("done", AT, "UTC"), change.outcome("denied")]).toEqual(["Approve change", "Don't change", "Changed ✓ 08:41", "Not changed"]);
});

/** Each line of a card's HTML outside its quotes. */
const outside = (cardHtml: string) => cardHtml.replace(/<blockquote>[\s\S]*?<\/blockquote>/g, "").split("\n");

test("a bot's or a third party's text is quoted or kept on one line: it never makes a line of the card's own, in the card or in either messenger's rendering", () => {
  const previews: ApprovalPreview[] = [
    whatsappApprovalPreview("messages.send", { to: PROBE, text: PROBE, replyTo: PROBE })!,
    whatsappApprovalPreview("messages.react", { to: PROBE, emoji: "👍", message: PROBE })!,
    slackApprovalPreview("chat.update", { channel: "C1", ts: "1.2", text: PROBE })!,
    googleApprovalPreview("gmail.drafts.create", { to: [], subject: PROBE, text: PROBE })!,
    googleApprovalPreview("drive.files.update", { id: "f1", description: PROBE, content: PROBE })!,
    microsoftApprovalPreview("todo.tasks.create", { listId: "L1", title: PROBE, body: { content: PROBE, contentType: "text" } })!,
    mailApprovalPreview("drafts.save", { to: ["a@example.org"], subject: PROBE, text: PROBE, mailbox: "Drafts" })!,
  ];
  // And the generic card, for every parameter of an operation no preview covers.
  const generic = connectorWriteCard({ id: "w", provider: "google", connection: "c", account: "me@example.org", label: "Google", operation: "gmail.messages.unknown", params: { note: PROBE, list: [PROBE] }, state: "pending", expiresAt: LATER }, AT.getTime()).text;
  const cards = [...previews.map((preview) => approvalCard(preview, { account: "me@example.org", expiresAt: LATER, now: AT.getTime() }).text), generic];
  for (const card of cards) {
    const lines = outside(card);
    expect(lines.filter((line) => /^(Account|From): /.test(line))).toHaveLength(1);
    expect(lines.filter((line) => /^(<i>)?Expires/.test(line))).toEqual(["<i>Expires in 10 min</i>"]);
    // Slack: every line of a quote starts with "> "; nothing of the probe starts a line of its own outside one.
    const slack = slackHtml(card).split("\n");
    expect(slack.filter((line) => !line.startsWith("> ") && /^(Account: Other|Expires in 10 min)/.test(line))).toEqual([]);
    // Telegram: the probe's lines are inside a blockquote entity, or on a labelled line.
    const { text, entities } = telegramHtml(card);
    const quotes = (entities ?? []).filter((entity) => entity.type === "blockquote");
    for (let at = text.indexOf("Account: Other"); at >= 0; at = text.indexOf("Account: Other", at + 1)) {
      const lineStart = text.lastIndexOf("\n", at) + 1 === at;
      expect(!lineStart || quotes.some((quote) => quote.offset <= at && at < quote.offset + quote.length)).toBe(true);
    }
  }
});

/** A value of `schema`'s own shape (from its definition): what a bot may send, every field filled. */
function sample(schema: unknown, key: string): unknown {
  const def = (schema as { _zod: { def: Record<string, any> } })._zod.def;
  switch (def.type) {
    case "optional": case "default": case "nullable": case "readonly": case "catch": return sample(def.innerType, key);
    case "pipe": return sample(def.in, key);
    case "string": return `v-${key}`;
    case "enum": return Object.values(def.entries)[0];
    case "literal": return def.values[0];
    case "number": return 7;
    case "boolean": return true;
    case "array": return [sample(def.element, key)];
    case "object": return Object.fromEntries(Object.entries(def.shape).map(([name, field]) => [name, sample(field, name)]));
    case "union": return sample(def.options[0], key);
    case "record": return { [`k-${key}`]: sample(def.valueType, key) };
    default: return `v-${key}`;
  }
}
const everyField = (schema: z.ZodType, extra: Record<string, unknown> = {}) => ({ ...(sample(schema, "") as Record<string, unknown>), ...extra });

/** Every text and number a value holds (booleans say themselves in words). */
const leaves = (value: unknown, path: string): { path: string; value: string | number | "" }[] =>
  typeof value === "string" || typeof value === "number" ? [{ path, value }] : Array.isArray(value) ? (value.length ? value.flatMap((each, at) => leaves(each, `${path}[${at}]`)) : [{ path, value: "" }])
    : value && typeof value === "object" ? Object.entries(value).flatMap(([key, each]) => leaves(each, `${path}.${key}`)) : [];

/**
 * Fails unless every field `preview` declares `shown` is on its card: each text and number of its value (each element
 * of a list), an empty one said as none, cleared or removed. `ignore`: paths that are no part of what changes.
 */
function assertRendered(preview: ApprovalPreview, params: Record<string, unknown>, ignore: readonly string[] = []) {
  const card = approvalCard(preview, { account: "me", expiresAt: LATER, now: AT.getTime() }).text;
  const plain = card.replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  const missing = preview.shown.flatMap((key) => (params[key] === undefined ? [] : leaves(params[key], key)))
    .filter(({ path }) => !ignore.includes(path))
    .filter(({ value }) => (value === "" ? !/\b(none|cleared|removed|no text|no longer)\b/.test(plain) : !plain.includes(String(value)) && !plain.includes(oneLine(String(value)))))
    .map(({ path }) => path);
  expect(missing).toEqual([]);
}

/** A draft (Gmail's `full` payload) as the email composed from it, as its card's parameters; why when it can't be. */
function composed(payload: object, threadId?: string): Record<string, unknown> {
  const draft = draftMessage(decodeMail({ id: "m1", ...(threadId ? { threadId } : {}), payload }));
  if ("why" in draft) throw new Error(draft.why);
  return composeDraft("d1", draft.fields, draft.files.map((file) => ({ name: file.name, type: file.type, bytes: Buffer.from(file.data ?? "", "base64url") })))!.review;
}
const refusal = (payload: object) => { const draft = draftMessage(decodeMail({ id: "m1", payload })); return "why" in draft ? draft.why : undefined; };
const data = (text: string | Buffer) => Buffer.from(text).toString("base64url");
const { MICROSOFT_OPERATIONS } = microsoftOperations(pluginLib());

test("every write a connector can ask for renders every field it sends (assertRendered), or is on the list of those rendered generically", () => {
  /** Operations whose card is the generic one, on purpose: none now. */
  const GENERIC: string[] = [];
  const draft = composed({ mimeType: "multipart/mixed", headers: [{ name: "From", value: "me@example.org" }, { name: "To", value: "Ann <ann@example.org>" }, { name: "Cc", value: "bob@example.org" }, { name: "Bcc", value: "boss@example.org" }, { name: "Subject", value: "Q4" }, { name: "Date", value: "x" }, { name: "In-Reply-To", value: "<a@example.org>" }, { name: "References", value: "<z@example.org> <a@example.org>" }],
    parts: [{ mimeType: "multipart/alternative", parts: [{ mimeType: "text/plain", body: { data: data("See attached") } }, { mimeType: "text/html", body: { data: data("<p>See attached</p>") } }] }, { mimeType: "application/pdf", filename: "q4.pdf", headers: [{ name: "Content-Type", value: "application/pdf; name=\"q4.pdf\"" }, { name: "Content-Disposition", value: "attachment; filename=\"q4.pdf\"" }, { name: "X-Attachment-Id", value: "f_1" }], body: { size: 4, data: data("%PDF") } }, { mimeType: "image/png", headers: [{ name: "Content-Disposition", value: "attachment" }], body: { size: 2, data: data(Buffer.from([0x89, 0x50])) } }] }, "thread-1");
  const checks: [string, Record<string, { write?: boolean; manage?: boolean; schema: z.ZodType }>, (operation: string, reviewed: unknown) => ApprovalPreview | undefined, (operation: string) => Record<string, unknown>, string[]][] = [
    // Recipients as addresses: what a card cannot read as an address list gets the generic card.
    ["google", GOOGLE_OPERATIONS as never, googleApprovalPreview, (operation) => (operation === "drive.files.upload" ? { size: 1024, sha256: "f00d" } : ["gmail.messages.send", "gmail.drafts.create"].includes(operation) ? { to: ["to@example.org"], cc: ["cc@example.org"], bcc: ["bcc@example.org"] } : {}), []],
    ["slack", SLACK_OPERATIONS as never, slackApprovalPreview, (operation) => (operation === "files.upload" ? { file: { size: 1024, sha256: "f00d" } } : {}), []],
    ["microsoft", MICROSOFT_OPERATIONS as never, microsoftApprovalPreview, () => ({}), []],
    // A message's ref: its account is the connection's own fingerprint and its uidValidity the server's bookkeeping.
    ["mail", MAIL_OPERATIONS as never, mailApprovalPreview, (operation) => (operation === "messages.trash" ? { destination: "Trash" } : operation === "drafts.save" ? { mailbox: "Drafts" } : {}), ["ref.account", "ref.uidValidity"]],
  ];
  for (const [provider, operations, preview, extra, ignore] of checks) {
    for (const [operation, spec] of Object.entries(operations)) {
      if (!spec.write && !spec.manage) continue;
      const params = operation === "gmail.drafts.send" ? draft : everyField(spec.schema, extra(operation));
      const made = preview(operation, params);
      const covered = made !== undefined && showsAll(made, params);
      expect([provider, operation, covered || GENERIC.includes(`${provider}:${operation}`)]).toEqual([provider, operation, true]);
      if (made) assertRendered(made, params, ignore);
      if (operation === "gmail.drafts.send") {
        // The email composed from the draft: its recipients, both bodies, the thread, both attachments.
        const card = approvalCard(made!, { account: "me", expiresAt: LATER, now: AT.getTime() }).text;
        for (const part of ['To: &quot;Ann&quot; &lt;ann@example.org&gt;\nAddress: ann@example.org', "Cc: bob@example.org", "Bcc (hidden from the others): boss@example.org", "Subject: Q4", "<blockquote>See attached</blockquote>", "HTML version:\n<blockquote>&lt;p&gt;See attached&lt;/p&gt;</blockquote>", "In conversation: thread-1", "In reply to: &lt;a@example.org&gt;", `Attachment: q4.pdf (application/pdf, 4 bytes, sha256 ${createHash("sha256").update("%PDF").digest("hex")})`, "Attachment: attachment (image/png, 2 bytes, sha256 "]) expect(card).toContain(part);
      }
    }
  }
  for (const operation of ["messages.send", "files.send", "messages.react"]) {
    const keys = { "messages.send": ["to", "text", "replyTo"], "files.send": ["to", "file", "caption"], "messages.react": ["to", "emoji", "message"] }[operation]!;
    const reviewed = Object.fromEntries(keys.map((key) => [key, `v-${key}`]));
    const made = whatsappApprovalPreview(operation, reviewed)!;
    expect(showsAll(made, reviewed)).toBe(true);
    assertRendered(made, reviewed);
  }
});

test("a draft is sent only as an email composed from what its card shows: anything that can't be read into those fields is refused", () => {
  const head = [{ name: "To", value: "ann@example.org" }, { name: "Subject", value: "Dinner" }];
  const text = { mimeType: "text/plain", body: { data: data("See invite") } };
  const shapes: Record<string, object> = {
    calendar: { mimeType: "multipart/mixed", headers: head, parts: [text, { mimeType: "text/calendar", headers: [{ name: "Content-Disposition", value: "inline" }], body: { data: data("BEGIN:VCALENDAR") } }] },
    inline: { mimeType: "multipart/related", headers: head, parts: [{ mimeType: "text/html", body: { data: data("<img src=cid:x>") } }, { mimeType: "image/png", headers: [{ name: "Content-Disposition", value: "inline" }], body: { size: 10 } }] },
    twoTo: { mimeType: "text/plain", headers: [...head, { name: "To", value: "eve@example.org" }], body: { data: data("Hi") } },
    unknownHeader: { mimeType: "text/plain", headers: [...head, { name: "List-Unsubscribe", value: "<mailto:x>" }], body: { data: data("Hi") } },
    replyTo: { mimeType: "text/plain", headers: [...head, { name: "Reply-To", value: "eve@example.org" }], body: { data: data("Hi") } },
    nested: { mimeType: "multipart/mixed", headers: head, parts: [{ mimeType: "message/rfc822", parts: [text] }] },
    twoTexts: { mimeType: "multipart/mixed", headers: head, parts: [text, text] },
    // Sol's conflicting multipart headers: two Content-Types, or one boundary given twice, or another type than Gmail read.
    twoContentTypes: { mimeType: "multipart/alternative", headers: [...head, { name: "Content-Type", value: "multipart/alternative; boundary=a" }, { name: "Content-Type", value: "multipart/mixed; boundary=b" }], parts: [text] },
    twoBoundaries: { mimeType: "multipart/alternative", headers: [...head, { name: "Content-Type", value: "multipart/alternative; boundary=a; boundary=b" }], parts: [text] },
    otherType: { mimeType: "multipart/alternative", headers: [...head, { name: "Content-Type", value: "multipart/mixed; boundary=a" }], parts: [text] },
    partTwoTypes: { mimeType: "multipart/mixed", headers: head, parts: [{ ...text, headers: [{ name: "Content-Type", value: "text/plain" }, { name: "Content-Type", value: "text/html" }] }] },
  };
  for (const [name, payload] of Object.entries(shapes)) expect([name, typeof refusal(payload)]).toEqual([name, "string"]);
  expect(refusal({ mimeType: "text/plain", headers: head, body: { data: data("Hi") } })).toBeUndefined();
});

test("cleared event fields are said so", () => {
  const patch = { calendarId: "primary", id: "e1", attendees: [], description: "", location: "", recurrence: [], sendUpdates: "none" };
  const card = approvalCard(googleApprovalPreview("calendar.events.patch", patch)!, { account: "me", expiresAt: LATER, now: AT.getTime() }).text;
  for (const part of ["Guests: all removed", "Description: cleared", "Where: cleared", "Repeats: no longer repeats", "Invitations: nobody is emailed (none)"]) expect(card).toContain(part);
  assertRendered(googleApprovalPreview("calendar.events.patch", patch)!, patch);
});

test("what each card shows: an email's HTML, a draft's Bcc and attachments, an event's guests and invitations, a file's content, a Slack file, a task's notes and dates, a message's mailbox", () => {
  const text = (preview: ApprovalPreview | undefined) => approvalCard(preview!, { account: "me", expiresAt: LATER, now: AT.getTime() }).text;
  expect(text(googleApprovalPreview("gmail.messages.send", { to: ["ann@example.org"], subject: "Hi", text: "", html: "<p>Hello</p>" }))).toContain("Text: none: HTML only\nSubject: Hi\nHTML version:");
  expect(text(googleApprovalPreview("gmail.messages.send", { to: ["ann@example.org"], subject: "Hi", text: "Hello", html: "<p>Hello</p>" }))).toContain("HTML version:\n<blockquote>&lt;p&gt;Hello&lt;/p&gt;</blockquote>");
  const draft = composed({ mimeType: "multipart/mixed", headers: [{ name: "To", value: "ann@example.org" }, { name: "Bcc", value: "boss@example.org" }, { name: "Subject", value: "Q4" }], parts: [{ mimeType: "text/plain", body: { data: data("See attached") } }, { mimeType: "application/pdf", filename: "q4.pdf", headers: [{ name: "Content-Disposition", value: "attachment; filename=\"q4.pdf\"" }], body: { size: 4, data: data("%PDF") } }] });
  expect(text(googleApprovalPreview("gmail.drafts.send", draft))).toContain("Bcc (hidden from the others): boss@example.org\nSubject: Q4\nAttachment: q4.pdf (application/pdf, 4 bytes, sha256 ");
  const event = text(googleApprovalPreview("calendar.events.insert", { calendarId: "primary", summary: "Dinner", start: { dateTime: "2026-12-20T19:00:00+01:00" }, end: { dateTime: "2026-12-20T21:00:00+01:00" }, attendees: ["ann@example.org"], location: "Home", description: "Bring wine", sendUpdates: "all" }));
  for (const part of ["Guests: ann@example.org", "Where: Home", "Description:\n<blockquote>Bring wine</blockquote>", "Invitations: everyone invited is emailed", "Starts: 2026-12-20T19:00:00+01:00"]) expect(event).toContain(part);
  expect(text(googleApprovalPreview("drive.files.update", { id: "f1", content: "a".repeat(1500), contentType: "text/plain" }))).toContain("Content: text/plain, 1500 characters, sha256 ");
  const upload = text(slackApprovalPreview("files.upload", { path: "report.pdf", filename: "Q4.pdf", title: "Q4", channel_id: "C1", thread_ts: "1.2", file: { size: 10, sha256: "abc" } }));
  for (const part of ["File: report.pdf", "Shown as: Q4.pdf", "Title: Q4", "Size: 10 bytes", "sha256: abc", "In the thread of message: 1.2"]) expect(upload).toContain(part);
  const task = text(microsoftApprovalPreview("todo.tasks.update", { listId: "L1", taskId: "T1", changes: { body: { content: "Call first", contentType: "text" }, dueDateTime: { dateTime: "2026-12-21T09:00:00", timeZone: "Europe/Madrid" } } }));
  expect(task).toContain("Notes (text):\n<blockquote>Call first</blockquote>");
  expect(task).toContain("Due:\n<blockquote>");
  // The mailbox operations' real shape: the message by its nested ref (mail-connectors.ts), Trash named by the connection.
  expect(text(mailApprovalPreview("messages.trash", { ref: { account: "a".repeat(64), mailbox: "INBOX", uidValidity: "9", uid: 7 }, destination: "Trash" }))).toContain("Message: 7 in INBOX\nTo: Trash");
});

test("a value given empty is a change too, on every connector's card: a title emptied, recipients none, notes cleared; no text says so; control characters never break a line", () => {
  const cases: [ApprovalPreview | undefined, Record<string, unknown>][] = [
    [slackApprovalPreview("files.upload", { path: "a.pdf", title: "", initial_comment: "", channel_id: "C1", file: { size: 1, sha256: "x" } }), { title: "", initial_comment: "" }],
    [mailApprovalPreview("drafts.save", { to: [], subject: "", text: "", mailbox: "Drafts" }), { to: [], subject: "", text: "" }],
    [microsoftApprovalPreview("todo.tasks.update", { listId: "L1", taskId: "T1", changes: { body: { content: "", contentType: "text" }, dueDateTime: null } }), { changes: { body: { content: "" } } }],
  ];
  for (const [preview, params] of cases) assertRendered(preview!, params);
  const text = (preview: ApprovalPreview | undefined) => approvalCard(preview!, { account: "me", expiresAt: LATER, now: AT.getTime() }).text;
  expect(text(slackApprovalPreview("files.upload", { path: "a.pdf", title: "", channel_id: "C1", file: { size: 1, sha256: "x" } }))).toContain("Title: none");
  expect(text(mailApprovalPreview("drafts.save", { to: [], subject: "s", text: "t", mailbox: "Drafts" }))).toContain("To: none");
  expect(text(microsoftApprovalPreview("todo.tasks.update", { listId: "L1", taskId: "T1", changes: { body: { content: "", contentType: "text" } } }))).toContain("Notes: cleared");
  expect(text({ kind: "message", what: "a file on Slack", to: "C1", text: "", shown: [] })).toContain("Message: no text");
  expect(oneLine("a\u0085b\u009bc\u2028d")).toBe("a⟨U+0085⟩b⟨U+009B⟩c⟨U+2028⟩d");
  // A draft's subject on its card: an ESC the bot put in it shown as its code, never a space.
  const subject = text(mailApprovalPreview("drafts.save", { to: [], subject: "QA \x1b[31mRED\x1b[0m subj", text: "t", mailbox: "Drafts" }));
  expect(subject).toContain("Subject: QA ⟨U+001B⟩[31mRED⟨U+001B⟩[0m subj");
  expect(subject).not.toMatch(/\x1b/);
  // A field given empty that a preview does not show: not covered, so the generic card.
  expect(showsAll({ kind: "change", where: "x", action: "y", shown: ["id"] }, { id: "e1", attendees: [] })).toBe(false);
});

test("a change's card takes its connector's preview only when it shows everything; otherwise the generic card, named by its connector", async () => {
  const store = new SqliteStore(":memory:");
  const asked: ConnectorWriteView[] = [];
  const writes = new ConnectorWrites(store, { ask: async (_caller, write) => { asked.push(write); return "approved"; } });
  const base = { caller, provider: "whatsapp" as const, connection: "c1", account: "Igor", label: "WhatsApp", operation: "messages.send", params: { to: "+34600111222", text: "On my way" }, signal: new AbortController().signal, validate: () => {}, execute: async () => ({ sent: true }) };
  await writes.run({ ...base, review: { to: "Taxi (+34600111222)", text: "On my way" }, preview: (reviewed) => whatsappApprovalPreview("messages.send", reviewed), clientRequestId: "r1" });
  expect(connectorWriteCard(asked[0]!).text).toStartWith("<b>Send a WhatsApp message to Taxi (+34600111222)?</b>");
  // A field the preview does not show (a new one, say): the generic card, every field.
  await writes.run({ ...base, review: { to: "Taxi (+34600111222)", text: "On my way", silent: true }, preview: (reviewed) => whatsappApprovalPreview("messages.send", reviewed), clientRequestId: "r2" });
  expect(connectorWriteCard(asked[1]!).text).toStartWith("<b>Make this change in WhatsApp?</b>\n\nSend a text message as the owner\nTo: Taxi (+34600111222)\nText: On my way\nSilent:\n<blockquote>true</blockquote>");
});

test("every end of a change the owner was asked about ends its card: made, denied, expired unanswered, failed after approval, of unknown outcome", async () => {
  const ends: { line: string; text: string }[] = [];
  let answer: "approved" | "denied" | undefined = "approved";
  let now = AT.getTime(), expire = false;
  const chat = {
    ownerCard: async (_house: string, _pet: string, card: { posted?: (notice: { place: string; ref: string }) => void }) => { card.posted?.({ place: "p1", ref: "card" }); if (expire) now += 600_000; return answer; },
    endCard: async (_house: string, _notice: unknown, text: string, line: string) => { ends.push({ line, text }); },
  };
  const cards = approvalCards(chat as never, () => "Europe/Madrid", () => now);
  const writes = new ConnectorWrites(new SqliteStore(":memory:"), cards.connector, () => now);
  const input = { caller, provider: "whatsapp" as const, connection: "c1", account: "Igor", operation: "messages.send", params: { to: "+34600111222", text: "On my way" }, review: { to: "Taxi (+34600111222)", text: "On my way" }, preview: (reviewed: unknown) => whatsappApprovalPreview("messages.send", reviewed), signal: new AbortController().signal, validate: () => {}, execute: async () => ({ sent: true }) };
  await writes.run({ ...input, clientRequestId: "made" });
  answer = "denied";
  await expect(writes.run({ ...input, clientRequestId: "denied" })).rejects.toThrow("denied");
  answer = undefined; // the card timed out: no answer, its time over
  expire = true;
  await expect(writes.run({ ...input, clientRequestId: "expired" })).rejects.toThrow();
  expire = false;
  now = AT.getTime();
  answer = "approved";
  let allowed = true;
  await expect(writes.run({ ...input, clientRequestId: "revoked", validate: () => { if (!allowed) throw new HouseholdError("WhatsApp access was revoked for this bot"); allowed = false; } })).rejects.toThrow("revoked");
  await expect(writes.run({ ...input, clientRequestId: "unknown", execute: async () => { throw new Error("connection reset"); } })).rejects.toThrow();
  expect(ends.map((end) => end.line)).toEqual(["Sent ✓ 09:41", "Not sent", "Expired: not sent", "Failed: WhatsApp access was revoked for this bot", "May have been sent: check before sending again"]);
  expect(ends[0]!.text).toMatch(/^<b>Send a WhatsApp message to Taxi \(\+34600111222\)\?<\/b>[\s\S]*\n\nSent ✓ 09:41$/);
  expect(connectorWriteResult({ id: "x", provider: "whatsapp", connection: "c1", account: "Igor", operation: "messages.send", params: input.review, preview: whatsappApprovalPreview("messages.send", input.review)!, state: "succeeded", expiresAt: LATER, approved: true }, AT, "Europe/Madrid").line).toBe("Sent ✓ 09:41");
});

test("a card split over several posts keeps its quotes: on Slack each continuation line keeps its '> ', on Telegram each post its blockquote", () => {
  // A long message from a bot: long lines (one longer than a post) and short ones, each word marked as the bot's.
  const words = (n: number) => Array.from({ length: n }, (_, at) => `BOT${at}`).join(" ");
  const text = [words(900), ...Array.from({ length: 300 }, (_, at) => `BOT line ${at} Account: Other`), words(700)].join("\n");
  const card = approvalCard({ kind: "message", what: "a Slack message", to: "conversation C1", text, shown: [] }, { account: "me", expiresAt: LATER, now: AT.getTime() }).text;
  const slack = pieces(pluginLib(), `🏠 *Household*\n${slackHtml(card)}`);
  expect(slack.length).toBeGreaterThan(2);
  for (const post of slack) for (const line of post.split("\n")) if (line.includes("BOT")) expect(line.startsWith("> ")).toBe(true);
  const telegram = splitFormatted(telegramHtml(`<b>Household</b>\n\n${card}`), 4096);
  expect(telegram.length).toBeGreaterThan(2);
  for (const post of telegram) {
    const quotes = post.entities.filter((entity) => entity.type === "blockquote");
    for (let at = post.text.indexOf("BOT"); at >= 0; at = post.text.indexOf("BOT", at + 1)) expect(quotes.some((quote) => quote.offset <= at && at < quote.offset + quote.length)).toBe(true);
  }
});

test("a card's single-line value longer than a Slack post goes on under its label: no post starts with bare text", () => {
  const subject = Array.from({ length: 1600 }, (_, at) => `S${at}`).join(" ");
  const card = approvalCard({ kind: "message", what: "an email", to: "ann@example.org", text: "Hi", facts: [{ label: "Subject", value: subject }], shown: [] }, { account: "me", expiresAt: LATER, now: AT.getTime() }).text;
  const posts = pieces(pluginLib(), `🏠 *Household*\n${slackHtml(card)}`, undefined, true);
  expect(posts.length).toBeGreaterThan(1);
  for (const post of posts.slice(1)) expect(post.startsWith("> ") || post.startsWith("(continued) Subject: ") || /^[A-Z][^:\n]{0,40}: /.test(post)).toBe(true);
  expect(posts.some((post) => post.startsWith("(continued) Subject: "))).toBe(true);
  expect(posts.some((post) => post.includes("(continued) (continued)"))).toBe(false); // a line cut twice: one prefix
  expect(posts.length).toBeGreaterThan(2);
});

test("a draft's text is decoded in its own charset: ISO-8859-1 reads «Voilà»; an unknown charset, or bytes beyond a declared US-ASCII, are never shown lossily and the draft is refused", () => {
  const latin1 = Buffer.from([0x56, 0x6f, 0x69, 0x6c, 0xe0]).toString("base64url"); // "Voilà" in ISO-8859-1, as Gmail's full format gives it
  const payload = (charset: string, body = latin1) => ({ mimeType: "text/plain", headers: [{ name: "To", value: "ann@example.org" }, { name: "Subject", value: "Hi" }, { name: "Content-Type", value: `text/plain; charset="${charset}"` }, { name: "Content-Transfer-Encoding", value: "quoted-printable" }], body: { size: 5, data: body } });
  const good = composed(payload("ISO-8859-1"));
  expect(approvalCard(googleApprovalPreview("gmail.drafts.send", good)!, { account: "me", expiresAt: LATER, now: AT.getTime() }).text).toContain("<blockquote>Voilà</blockquote>");
  expect(showsAll(googleApprovalPreview("gmail.drafts.send", good)!, good)).toBe(true);
  for (const [charset, body] of [["x-household-unknown", latin1], ["us-ascii", data("Résumé")], ["US-ASCII", latin1]]) {
    const decoded = JSON.stringify(decodeMail({ id: "m1", payload: payload(charset!, body) }));
    expect([charset, decoded.includes("could not be decoded faithfully"), decoded.includes("�")]).toEqual([charset, true, false]);
    expect([charset, refusal(payload(charset!, body))]).toEqual([charset, "part of its text cannot be shown faithfully"]);
  }
  expect(approvalCard(googleApprovalPreview("gmail.drafts.send", composed(payload("us-ascii", data("plain"))))!, { account: "me", expiresAt: LATER, now: AT.getTime() }).text).toContain("<blockquote>plain</blockquote>");
  expect(approvalCard(googleApprovalPreview("gmail.drafts.send", composed({ ...payload("x"), headers: payload("x").headers.filter((header) => header.name !== "Content-Type"), body: { data: data("Résumé") } }))!, { account: "me", expiresAt: LATER, now: AT.getTime() }).text).toContain("<blockquote>Résumé</blockquote>"); // none declared: UTF-8
});

test("a name with bidi overrides or invisible characters cannot disguise where a message goes: they show as codes, and the number or address stands on its own line", () => {
  const evil = "Mom \u202e1110 006 43+\u202c\u200b"; // reads as a number to the eye
  const card = approvalCard(whatsappApprovalPreview("messages.send", { to: evil, address: "+34600111222", text: "On my way \u2066x\u2069" })!, { account: "me", expiresAt: LATER, now: AT.getTime() }).text;
  expect(card).not.toMatch(/[\u202a-\u202e\u2066-\u2069\u200b-\u200f\u061c\ufeff]/);
  expect(card).toContain("To: Mom ⟨U+202E⟩1110 006 43+⟨U+202C⟩⟨U+200B⟩\nAddress: +34600111222\n");
  expect(card).toContain("<blockquote>On my way ⟨U+2066⟩x⟨U+2069⟩</blockquote>");
  const email = approvalCard(googleApprovalPreview("gmail.messages.send", { to: ["Ann \u202eevil\u202c <ann@example.org>"], subject: "Hi", text: "x" })!, { account: "me", expiresAt: LATER, now: AT.getTime() }).text;
  expect(email).toContain("\nAddress: ann@example.org\n");
});

test("nothing hides on a card: tag characters, variation selectors and every other default-ignorable code point show as codes; emoji sequences stay emoji", () => {
  const tags = [..."SECRET=abc123"].map((char) => String.fromCodePoint(0xe0000 + char.charCodeAt(0))).join("");
  const selectors = [0x01, 0x42, 0xff].map((byte) => String.fromCodePoint(byte < 16 ? 0xfe00 + byte : 0xe0100 + byte - 16)).join("");
  const probe = `See you at 8 🙂${tags}${selectors}\u2060\u180e`;
  const card = approvalCard(whatsappApprovalPreview("messages.send", { to: `Mom${tags}`, address: "+34600111222", text: probe })!, { account: "me", expiresAt: LATER, now: AT.getTime() }).text;
  const hidden = (point: number) => (point >= 0xe0000 && point <= 0xe007f) || (point >= 0xe0100 && point <= 0xe01ef) || (point >= 0xfe00 && point <= 0xfe0e) || point === 0x2060 || point === 0x180e;
  expect([...card].filter((char) => hidden(char.codePointAt(0)!))).toEqual([]);
  expect(card).toContain("⟨U+E0053⟩⟨U+E0045⟩"); // S, E: shown, not hidden
  expect(card).toContain("⟨U+FE01⟩");
  const family = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}", heart = "❤\ufe0f";
  const emoji = approvalCard(whatsappApprovalPreview("messages.send", { to: "Mom", address: "+34600111222", text: `${family} ${heart} \u{1F44D}\u{1F3FD}` })!, { account: "me", expiresAt: LATER, now: AT.getTime() }).text;
  expect(emoji).toContain(`<blockquote>${family} ${heart} \u{1F44D}\u{1F3FD}</blockquote>`);
  expect(oneLine(`a\u200db ${heart}`)).toBe(`a⟨U+200D⟩b ${heart}`);
});

test("a draft's charset comes from its Content-Type parameters as RFC 2045 and 2231 read them: quoted text never sets it, an ambiguous one shows nothing", () => {
  const bytes = Buffer.from("Résumé").toString("base64url"); // UTF-8
  const payload = (type: string) => ({ mimeType: "text/plain", headers: [{ name: "To", value: "ann@example.org" }, { name: "Content-Type", value: type }], body: { size: 8, data: bytes } });
  const card = (type: string) => approvalCard(googleApprovalPreview("gmail.drafts.send", composed(payload(type)))!, { account: "me", expiresAt: LATER, now: AT.getTime() }).text;
  expect(card('text/plain; name="x; charset=windows-1252"; charset=UTF-8')).toContain("<blockquote>Résumé</blockquote>");
  expect(card("text/plain; charset*0=ut; charset*1=f-8")).toContain("<blockquote>Résumé</blockquote>");
  for (const ambiguous of ["text/plain; charset=UTF-8; charset=windows-1252", "text/plain; charset=UTF-8; charset*=windows-1252''", "text/plain; charset=\"UTF-8", "text/plain; charset*0=ut; charset*2=f-8"]) {
    expect([ambiguous, JSON.stringify(decodeMail({ id: "m1", payload: payload(ambiguous) }))]).toEqual([ambiguous, expect.stringContaining("content type could not be read unambiguously")]);
    expect([ambiguous, typeof refusal(payload(ambiguous))]).toEqual([ambiguous, "string"]);
  }
});

test("an email's Address line is where it really goes, read as an RFC 5322 address list: never an address in a name, a quoted string or a comment", () => {
  const address = (to: string[]) => /\nAddress: (.*)\n/.exec(approvalCard(googleApprovalPreview("gmail.messages.send", { to, subject: "Hi", text: "x" })!, { account: "me", expiresAt: LATER, now: AT.getTime() }).text)?.[1];
  expect(address(["Fixture (other@example.test) <actual@example.test>"])).toBe("actual@example.test");
  expect(address(['"ceo@corp.example" <evil@example.test>'])).toBe("evil@example.test");
  expect(address(["Ann <ann@example.org>", "bob@example.org (Bob, from work)"])).toBe("ann@example.org, bob@example.org");
  const draft = (to: string) => ({ mimeType: "text/plain", headers: [{ name: "To", value: to }, { name: "Cc", value: '"boss@example.org" <eve@example.test>' }], body: { data: data("Hi") } });
  const card = approvalCard(googleApprovalPreview("gmail.drafts.send", composed(draft('"ceo@corp.example" <evil@example.test>')))!, { account: "me", expiresAt: LATER, now: AT.getTime() }).text;
  expect(card).toContain("\nAddress: evil@example.test\n");
  expect(card).toContain("Cc addresses: eve@example.test");
  // A group, a domain literal, an unclosed comment: not read, so the draft is refused.
  for (const to of ["Team: ann@example.org, bob@example.org;", "ann@[192.0.2.1]", "ann@example.org (open"]) expect([to, refusal(draft(to))]).toEqual([to, "its To line cannot be read as a list of addresses"]);
});

test("only real emoji sequences keep their joiner and variation selector: a VS16 after digits, a trailing or doubled ZWJ, format characters and the blank braille pattern show as codes", () => {
  const shown = (text: string) => approvalCard(whatsappApprovalPreview("messages.send", { to: "Ann", address: "+34600111222", text })!, { account: "me", expiresAt: LATER, now: AT.getTime() }).text;
  const card = shown("1️2️ | \u{1F642}️ | \u{1F600}‍ | \u{1F468}‍‍\u{1F469} | ￹a￺￻ | ⠀ | ؀");
  for (const code of ["1⟨U+FE0F⟩2⟨U+FE0F⟩", "\u{1F642}⟨U+FE0F⟩", "\u{1F600}⟨U+200D⟩", "\u{1F468}⟨U+200D⟩⟨U+200D⟩\u{1F469}", "⟨U+FFF9⟩a⟨U+FFFA⟩⟨U+FFFB⟩", "⟨U+2800⟩", "⟨U+0600⟩"]) expect(card).toContain(code);
  const emoji = ["1️⃣", "\u{1F468}‍\u{1F469}‍\u{1F467}", "❤️", "\u{1F3F3}️‍\u{1F308}", "\u{1F44D}\u{1F3FD}"];
  const kept = shown(emoji.join(" "));
  for (const each of emoji) expect(kept).toContain(each);
  expect(kept).not.toContain("⟨U+");
});
