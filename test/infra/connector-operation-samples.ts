import { createHash } from "node:crypto";
import type { ApprovalBlob } from "../../src/core/approval-records";
import { googleOperations, GOOGLE_PROVIDER } from "../../src/plugins/google/operations.ts";
import { pluginLib } from "../../src/app/plugin-host";
import { microsoftOperations } from "../../src/plugins/microsoft/operations.ts";
import { MAIL_APPROVAL_OPERATIONS } from "../../src/infra/mail/operations";
import { slackOperations, SLACK_PROVIDER } from "../../src/plugins/slack-connector/operations.ts";
import { WHATSAPP_APPROVAL_OPERATIONS } from "../../src/infra/whatsapp/operations";
import { slackUpload, type SlackUploadWire } from "../../src/plugins/slack-connector/files.ts";
import type { SlackFetch } from "../../src/plugins/slack-connector/client.ts";

/** Google's operations as its plugin makes them (with the zod and errors Household hands it). */
export const { googleRequest, GOOGLE_APPROVAL_OPERATIONS, GOOGLE_OPERATIONS } = googleOperations(pluginLib());
/** The Slack connector's operations as its plugin makes them (the same code moved, src/plugins/slack-connector). */
export const { SLACK_APPROVAL_OPERATIONS, SLACK_OPERATIONS } = slackOperations(pluginLib());

/** Arguments for every Google operation: the bare minimum, and one with every field its request is built from. */
export const GOOGLE_SAMPLES: Record<keyof typeof GOOGLE_OPERATIONS, Record<string, unknown>[]> = {
  "gmail.messages.list": [{}, { q: "from:ann@example.test is:unread", pageToken: "p-1", maxResults: 5 }],
  "gmail.messages.get": [{ id: "m 1+?" }],
  "gmail.threads.get": [{ id: "t-1" }],
  "gmail.labels.list": [{}],
  "gmail.drafts.list": [{}, { pageToken: "p-2", maxResults: 50 }],
  "gmail.messages.send": [
    { to: ["ann@example.test"] },
    { to: ["Ann Example <ann@example.test>", "\"Bob, Jr.\" <bob@example.test>"], cc: ["Ёлка <cc@example.test>"], bcc: ["hidden@example.test"], subject: "Привет =?x?= there", text: "Line one\nline two", html: "<p>Hi</p>", threadId: "th-1", inReplyTo: "<parent@example.test>", references: "<a@example.test> <parent@example.test>" },
  ],
  "gmail.drafts.create": [{}, { to: ["ann@example.test"], subject: "Draft", text: "Body", html: "<b>Body</b>", threadId: "th-2", inReplyTo: "<p@example.test>" }],
  "gmail.drafts.send": [{ id: "d-1" }],
  "gmail.messages.modify": [{ id: "m-2" }, { id: "m-3", addLabelIds: ["STARRED"], removeLabelIds: ["UNREAD", "INBOX"] }],
  "gmail.messages.trash": [{ id: "m-4" }],
  "drive.files.list": [{}, { q: "name contains 'report'", pageToken: "p-3", pageSize: 7, orderBy: "modifiedTime desc" }],
  "drive.files.get": [{ id: "f-1" }],
  "drive.files.export": [{ id: "f-2" }, { id: "f-3", mimeType: "text/markdown" }],
  "drive.files.create": [
    { name: "Folder", mimeType: "application/vnd.google-apps.folder", parents: ["root-1"], description: "A folder" },
    { name: "notes.md", content: "# Notes\nтекст", contentType: "text/markdown", parents: ["p-1"] },
    { name: "plain.txt", content: "" },
  ],
  "drive.files.update": [
    { id: "f-4", name: "Renamed", description: "", addParents: ["p-2"], removeParents: ["p-3", "p-4"] },
    { id: "f-5", content: "new,text\n1,2", contentType: "text/csv" },
    { id: "f-6" },
  ],
  "drive.files.upload": [{ path: "docs/report.pdf" }, { path: "scan.png", name: "Scan", contentType: "image/png", parents: ["p-5"], description: "A scan" }],
  "drive.files.download": [{ id: "f-7" }, { id: "f-8", exportMimeType: "text/csv" }],
  "drive.files.trash": [{ id: "f-9" }],
  "calendar.calendarList.list": [{}, { pageToken: "p-4", maxResults: 3 }],
  "calendar.events.list": [{}, { calendarId: "team@group.calendar.google.com", timeMin: "2026-01-01T00:00:00Z", timeMax: "2026-02-01T00:00:00+01:00", q: "standup", pageToken: "p-5", maxResults: 10 }],
  "calendar.events.get": [{ id: "e-1" }, { calendarId: "c-1", id: "e-2" }],
  "calendar.events.insert": [
    { summary: "Lunch", start: { date: "2026-03-01" }, end: { date: "2026-03-02" } },
    { calendarId: "c-2", summary: "Meeting", description: "Agenda", location: "Room 1", start: { dateTime: "2026-03-01T10:00:00+01:00", timeZone: "Europe/Madrid" }, end: { dateTime: "2026-03-01T11:00:00+01:00" }, attendees: ["ann@example.test", "bob@example.test"], recurrence: ["RRULE:FREQ=WEEKLY"], sendUpdates: "all" },
  ],
  "calendar.events.patch": [{ id: "e-3" }, { calendarId: "c-3", id: "e-4", summary: "", attendees: [], start: { date: "2026-04-01" }, sendUpdates: "externalOnly" }],
  "calendar.events.delete": [{ id: "e-5" }, { calendarId: "c-4", id: "e-6", sendUpdates: "all" }],
};

const continuation = (url: string) => Buffer.from(url).toString("base64url");
/** Microsoft To Do's operations as its plugin makes them (the same code moved, src/plugins/microsoft). */
export const { microsoftRequest, MICROSOFT_APPROVAL_OPERATIONS, MICROSOFT_OPERATIONS } = microsoftOperations(pluginLib());

/** Arguments for every Microsoft operation, with a page token and an ETag where the operation takes them. */
export const MICROSOFT_SAMPLES: Record<keyof typeof MICROSOFT_OPERATIONS, Record<string, unknown>[]> = {
  "todo.lists.list": [{}, { top: 5 }, { pageToken: continuation("https://graph.microsoft.com/v1.0/me/todo/lists?$skiptoken=abc") }],
  "todo.lists.get": [{ listId: "l 1" }],
  "todo.lists.create": [{ displayName: "Groceries" }],
  "todo.lists.update": [{ listId: "l-2", displayName: "Renamed" }, { listId: "l-3", displayName: "Again", ifMatch: "W/\"etag\"" }],
  "todo.lists.delete": [{ listId: "l-4" }, { listId: "l-5", ifMatch: "etag-2" }],
  "todo.tasks.list": [
    { listId: "l-6" },
    { listId: "l-7", top: 10, filter: "status ne 'completed'", orderBy: "createdDateTime desc" },
    { listId: "l-8", pageToken: continuation("https://graph.microsoft.com/v1.0/me/todo/lists/l-8/tasks?$skiptoken=x&$top=10&$filter=status") },
  ],
  "todo.tasks.get": [{ listId: "l-9", taskId: "t-1" }],
  "todo.tasks.create": [
    { listId: "l-10", title: "Buy milk" },
    { listId: "l-11", title: "Write <report> & \"send\"", body: { content: "Line 1\r\nLine 2 <b>", contentType: "text" }, status: "inProgress", importance: "high", dueDateTime: { dateTime: "2026-05-01T09:00:00", timeZone: "UTC" }, isReminderOn: true, reminderDateTime: { dateTime: "2026-05-01T08:00:00", timeZone: "UTC" }, recurrence: { pattern: { type: "weekly", interval: 1, daysOfWeek: ["monday"] }, range: { type: "noEnd", startDate: "2026-05-01" } } },
    { listId: "l-12", title: "HTML", body: { content: "<p>kept</p>", contentType: "html" } },
  ],
  "todo.tasks.update": [
    { listId: "l-13", taskId: "t-2", changes: { status: "completed" } },
    { listId: "l-14", taskId: "t-3", changes: { body: { content: "a\nb" }, dueDateTime: null, recurrence: null }, ifMatch: "etag-3" },
  ],
  "todo.tasks.delete": [{ listId: "l-15", taskId: "t-4" }, { listId: "l-16", taskId: "t-5", ifMatch: "etag-4" }],
  "todo.checklistItems.list": [{ listId: "l-17", taskId: "t-6" }, { listId: "l-18", taskId: "t-7", top: 2 }],
  "todo.checklistItems.create": [{ listId: "l-19", taskId: "t-8", displayName: "Step" }, { listId: "l-20", taskId: "t-9", displayName: "Done step", isChecked: true }],
  "todo.checklistItems.update": [{ listId: "l-21", taskId: "t-10", checklistItemId: "c-1", changes: { isChecked: true } }, { listId: "l-22", taskId: "t-11", checklistItemId: "c-2", changes: { displayName: "New" }, ifMatch: "etag-5" }],
  "todo.checklistItems.delete": [{ listId: "l-23", taskId: "t-12", checklistItemId: "c-3" }],
};

/** Arguments for every Slack write: the bare minimum, and one with every field its request is built from. */
export const SLACK_WRITE_SAMPLES: Record<string, Record<string, unknown>[]> = {
  "chat.postMessage": [{ channel: "C123", text: "Hello" }, { channel: "C123", text: "Привет \"there\"\nline two", thread_ts: "1700000000.000100", unfurl_links: false, unfurl_media: false }],
  "files.upload": [{ path: "clips/demo.mp4" }, { path: "report.pdf", filename: "Отчёт.pdf", title: "Report", channel_id: "C123", thread_ts: "1700000000.000100", initial_comment: "See attached", alt_txt: "A chart" }],
  "reactions.add": [{ channel: "C123", timestamp: "1700000000.000100", name: "thumbsup" }],
  "reactions.remove": [{ channel: "C123", timestamp: "1700000000.000100", name: "+1" }],
  "chat.update": [{ channel: "C123", ts: "1700000000.000100", text: "Edited" }],
  "chat.delete": [{ channel: "C123", ts: "1700000000.000100" }],
  "conversations.open": [{ users: "U123" }, { users: "U123,W456", return_im: false }],
  "conversations.mark": [{ channel: "D123", ts: "1700000000.000100" }],
};

/** One request as sent: its method, URL, headers and body, and the parameters it was built from. */
export interface CapturedRequest { method: string; url: string; headers?: unknown; body?: unknown; params: unknown }

/** The seed a sample's request is built with: what its multipart boundaries are drawn from. */
export const sampleSeed = (operation: string, index: number) => `seed:${operation}#${index}`;

/**
 * Every sample's request, by `provider/operation@version#index`, each built with its own seed (`sampleSeed`): the
 * bodies come out the same on every run, and an operation's request is pinned per version.
 */
export function captureRequests(): Record<string, CapturedRequest> {
  const result: Record<string, CapturedRequest> = {};
  const take = (key: string, request: { url: URL; params: unknown; init: { method: string; headers?: unknown; body?: unknown } }) => {
    result[key] = { method: request.init.method, url: request.url.toString(), headers: request.init.headers, body: request.init.body, params: request.params };
  };
  for (const [operation, samples] of Object.entries(GOOGLE_SAMPLES)) samples.forEach((sample, i) => take(`google/${operation}@${GOOGLE_OPERATIONS[operation as keyof typeof GOOGLE_OPERATIONS].version}#${i}`, googleRequest(operation, sample, sampleSeed(operation, i))));
  for (const [operation, samples] of Object.entries(MICROSOFT_SAMPLES)) samples.forEach((sample, i) => take(`microsoft/${operation}@${MICROSOFT_OPERATIONS[operation as keyof typeof MICROSOFT_OPERATIONS].version}#${i}`, microsoftRequest(operation, sample)));
  return JSON.parse(JSON.stringify(result));
}

/** A blob as an approval carries it, from text. */
const blob = (name: string, type: string, text: string): ApprovalBlob => {
  const bytes = new TextEncoder().encode(text);
  return { name, type, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), bytes };
};
/**
 * What the approvals of the operations whose content is not their parameters carry: a draft read (its fields at a
 * revision, its attachments as blobs), a file read for Drive (its blob).
 */
export const APPROVAL_SAMPLES: Record<string, { content: unknown; blobs: ApprovalBlob[] }[]> = {
  "connector:google/gmail.drafts.send": [
    { content: { draftId: "d-1", revision: "r-1", fields: { to: ["Ann <ann@example.test>"], subject: "Plan", text: "Hi" } }, blobs: [] },
    { content: { draftId: "d-2", revision: "r-2", fields: { from: "\"Me\" <me@example.test>", to: ["ann@example.test"], cc: ["cc@example.test"], subject: "Report", text: "See attached", html: "<p>See attached</p>", threadId: "th-9", inReplyTo: "<p@example.test>", references: "<o@example.test> <p@example.test>" } }, blobs: [blob("report.txt", "text/plain", "numbers"), blob("Отчёт.csv", "text/csv", "a,b\n1,2")] },
  ],
  "connector:mail/messages.send": [
    { content: { to: ["ann@example.test"], cc: [], bcc: [], subject: "Plan", text: "Hi", from: "me@example.test", displayName: "", messageId: "<send-1@household.local>", date: "Sat, 14 Nov 2026 10:00:00 GMT" }, blobs: [] },
    { content: { to: ["ann@example.test"], cc: ["cc@example.test"], bcc: ["hidden@example.test"], subject: "Re: Отчёт", text: "See attached", from: "me@example.test", displayName: "Me", replyHeaders: { messageId: "<parent@example.test>", references: "<a@example.test> <parent@example.test>" }, messageId: "<send-2@household.local>", date: "Sat, 14 Nov 2026 10:01:00 GMT" }, blobs: [blob("report.txt", "text/plain", "numbers")] },
  ],
  "connector:mail/flags.update": [{ content: { params: { ref: { account: "a".repeat(64), mailbox: "INBOX", uidValidity: "42", uid: 7 }, add: ["Seen"], remove: [] } }, blobs: [] }],
  "connector:mail/messages.move": [{ content: { params: { ref: { account: "a".repeat(64), mailbox: "INBOX", uidValidity: "42", uid: 7 }, destination: "Archive" } }, blobs: [] }],
  "connector:mail/messages.trash": [{ content: { params: { ref: { account: "a".repeat(64), mailbox: "INBOX", uidValidity: "42", uid: 7 } }, destination: "Trash" }, blobs: [] }],
  "connector:mail/mailboxes.create": [{ content: { params: { mailbox: "Receipts" } }, blobs: [] }],
  "connector:mail/mailboxes.rename": [{ content: { params: { mailbox: "Receipts", destination: "Receipts 2026" } }, blobs: [] }],
  "connector:mail/drafts.save": [{ content: { params: { to: ["ann@example.test"], subject: "Draft", text: "Body" }, mailbox: "Drafts", messageId: "<draft-1@household.local>", date: "Sat, 14 Nov 2026 10:02:00 GMT" }, blobs: [] }],
  "connector:slack/files.upload": [
    { content: { path: "clips/demo.mp4" }, blobs: [blob("demo.mp4", "application/octet-stream", "not really a video")] },
    { content: { path: "report.pdf", filename: "Отчёт.pdf", title: "Report", channel_id: "C123", thread_ts: "1700000000.000100", initial_comment: "See attached", alt_txt: "A chart" }, blobs: [blob("Отчёт.pdf", "application/octet-stream", "%PDF-1.7")] },
  ],
  "connector:whatsapp/messages.send": [
    { content: { to: "+34 611 222 333", text: "Hi", name: "+34611222333", address: "+34611222333" }, blobs: [] },
    { content: { to: "123-456@g.us", text: "Куплю \"молоко\"\nи хлеб", replyTo: { id: "m1", fromMe: false, sender: "34611222333@s.whatsapp.net", text: "Купи молоко" }, name: "Семья", address: "group 123-456@g.us" }, blobs: [] },
    { content: { to: "34611222333@s.whatsapp.net", text: "Done", replyTo: { id: "m2", fromMe: true, text: "" }, name: "Мама", address: "+34611222333" }, blobs: [] },
  ],
  "connector:whatsapp/files.send": [
    { content: { to: "+34 611 222 333", path: "outbox/plan.pdf", name: "+34611222333", address: "+34611222333" }, blobs: [blob("plan.pdf", "application/pdf", "%PDF-1.7")] },
    { content: { to: "123-456@g.us", path: "outbox/photo.jpg", caption: "Вот", name: "Семья", address: "group 123-456@g.us" }, blobs: [blob("photo.jpg", "image/jpeg", "JPEG")] },
  ],
  "connector:whatsapp/messages.react": [
    { content: { chat: "34611222333@s.whatsapp.net", messageId: "m1", emoji: "👍", target: { fromMe: false }, message: "Купи молоко", name: "Мама", address: "+34611222333" }, blobs: [] },
    { content: { chat: "123-456@g.us", messageId: "g", emoji: "", target: { fromMe: false, sender: "34611222333@s.whatsapp.net" }, message: "who?", name: "Семья", address: "group 123-456@g.us" }, blobs: [] },
    { content: { chat: "+34611222333", messageId: "unseen-1", emoji: "❤️", message: "unseen-1", name: "+34611222333", address: "+34611222333" }, blobs: [] },
  ],
  "connector:google/drive.files.upload": [
    { content: { path: "docs/report.pdf", name: "report.pdf", contentType: "application/pdf" }, blobs: [blob("report.pdf", "application/pdf", "%PDF-1.7")] },
    { content: { path: "scan.png", name: "Scan", contentType: "image/png", parents: ["p-5"], description: "A scan" }, blobs: [blob("Scan", "image/png", "PNG")] },
  ],
};

/**
 * What `slackUpload` sends for an upload's request and bytes, all three requests (the URL asked for, the bytes, the
 * completion), against a Slack that answers each: what pins the completion's bytes too, though its file id is Slack's.
 */
async function sentUpload(request: SlackUploadWire, bytes: Uint8Array): Promise<unknown[]> {
  const sent: unknown[] = [];
  const fetcher: SlackFetch = async (url, init = {}) => {
    // Its bytes as text (sent as bytes now, through `ctx.net`; as a Blob before): what is pinned is what went.
    const body = init.body instanceof Blob ? await init.body.text() : init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : init.body;
    sent.push({ url: String(url), method: init.method, headers: init.headers, body });
    return String(url).endsWith("files.getUploadURLExternal") ? Response.json({ ok: true, file_id: "F123", upload_url: "https://files.slack.com/upload/v1/sample" }) : String(url).startsWith("https://files.slack.com/") ? new Response("OK") : Response.json({ ok: true });
  };
  await slackUpload(fetcher, "sample-token", request, bytes, new AbortController().signal);
  return sent;
}

/**
 * Every approval descriptor's request, by `provider/operation@version#index`, from its content and a seed: the samples
 * above, else each sample of its operation parsed by its content schema (no blobs). A Slack upload's adds what is sent.
 */
export async function captureApprovalRequests(): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  for (const descriptor of [...GOOGLE_APPROVAL_OPERATIONS, ...MICROSOFT_APPROVAL_OPERATIONS, ...MAIL_APPROVAL_OPERATIONS, ...SLACK_APPROVAL_OPERATIONS, ...WHATSAPP_APPROVAL_OPERATIONS]) {
    const own = APPROVAL_SAMPLES[`${descriptor.provider}/${descriptor.id}`];
    const samples = own ?? ((descriptor.provider === GOOGLE_PROVIDER ? GOOGLE_SAMPLES : descriptor.provider === SLACK_PROVIDER ? SLACK_WRITE_SAMPLES : MICROSOFT_SAMPLES) as Record<string, unknown[]>)[descriptor.id]!.map((params) => ({ content: params, blobs: [] }));
    for (const [i, { content, blobs }] of samples.entries()) {
      const request = descriptor.request(descriptor.content.parse(content), sampleSeed(descriptor.id, i), blobs);
      result[`${descriptor.provider}/${descriptor.id}@${descriptor.version}#${i}`] = descriptor.provider === SLACK_PROVIDER && descriptor.id === "files.upload"
        ? { ...(request as object), sent: await sentUpload(request as SlackUploadWire, blobs[0]!.bytes) } : request;
    }
  }
  return JSON.parse(JSON.stringify(result));
}
