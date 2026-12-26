import type { ApprovalFact, ApprovalOperationDescriptor, ApprovalPreview, PluginLib, z } from "../../plugin-api/index.ts";
import { slackWriteRequest, type SlackWire } from "./client.ts";
import { slackUploadRequest, type SlackUploadParams, type SlackUploadWire } from "./files.ts";

/** The user scopes a connection reads with, and those its changes need: what a sign-in asks for, and all a token may have. */
export const SLACK_READ_SCOPES = ["search:read", "channels:read", "channels:history", "groups:read", "groups:history", "im:read", "im:history", "mpim:read", "mpim:history", "users:read", "users:read.email", "files:read", "reactions:read", "usergroups:read"] as const;
export const SLACK_WRITE_SCOPES = ["chat:write", "files:write", "reactions:write", "im:write", "mpim:write", "channels:write", "groups:write"] as const;

/**
 * `version`: a write's request version (1 unless given): a change to the request an approval rebuilds from its content
 * bumps it, and pins it anew.
 */
export interface Operation { description: string; write?: boolean; scopes: string[]; schema: z.ZodType; version?: number }

/** Whether a token's scopes let it carry out `spec` (an operation needing none, always). */
export function slackHasScope(spec: Pick<Operation, "scopes">, scopes: readonly string[]) {
  return spec.scopes.length === 0 || spec.scopes.some(scope => scopes.includes(scope));
}

/**
 * A change's card, showing every parameter it carries (`shown`): a post or a file shared is a message to the
 * conversation; an edit, a deletion, a reaction or opening a conversation is a change.
 */
export function slackApprovalPreview(operation: string, reviewed: unknown): ApprovalPreview | undefined {
  const r = (reviewed ?? {}) as Record<string, unknown>;
  const said = (value: unknown) => (typeof value === "string" ? value : value === undefined || value === null ? "" : JSON.stringify(value));
  /** Given: shown (an empty one as «none»); not given: left out. */
  const fact = (label: string, value: unknown, quote = false): ApprovalFact[] => (value === undefined || value === null ? [] : [{ label, value: said(value) || "none", quote: quote && !!said(value) }]);
  const where = (id: unknown) => `conversation ${said(id) || "?"}`;
  const file = (r.file ?? {}) as { size?: unknown; sha256?: unknown };
  if (operation === "chat.postMessage") return { kind: "message", what: "a Slack message", to: where(r.channel), text: said(r.text), facts: [...fact("In the thread of message", r.thread_ts), { label: "Link previews", value: "off" }], shown: ["channel", "text", "thread_ts", "unfurl_links", "unfurl_media"] };
  if (operation === "files.upload") {
    const facts = [...fact("File", r.path), ...fact("Shown as", r.filename), ...fact("Title", r.title), ...fact("Size", file.size === undefined ? undefined : `${said(file.size)} bytes`), ...fact("sha256", file.sha256), ...fact("In the thread of message", r.thread_ts), ...fact("Image description", r.alt_txt, true)];
    const shown = ["path", "filename", "title", "file", "channel_id", "thread_ts", "initial_comment", "alt_txt"];
    return r.channel_id
      ? { kind: "message", what: "a file on Slack", to: where(r.channel_id), text: said(r.initial_comment), facts, shown }
      : { kind: "change", where: "Slack", action: "Upload a file, shared with nobody", facts, shown };
  }
  if (operation === "chat.update") return { kind: "change", where: "Slack", action: "Edit your message", facts: [{ label: "In", value: where(r.channel) }, ...fact("Message", r.ts), ...fact("New text", r.text, true)], shown: ["channel", "ts", "text"] };
  if (operation === "chat.delete") return { kind: "change", where: "Slack", action: "Delete your message", facts: [{ label: "In", value: where(r.channel) }, ...fact("Message", r.ts)], shown: ["channel", "ts"] };
  if (operation === "reactions.add" || operation === "reactions.remove") return { kind: "change", where: "Slack", action: operation === "reactions.add" ? "Add your reaction" : "Remove your reaction", facts: [...fact("Reaction", said(r.name) && `:${said(r.name)}:`), { label: "In", value: where(r.channel) }, ...fact("On message", r.timestamp)], shown: ["name", "channel", "timestamp"] };
  if (operation === "conversations.open") return { kind: "change", where: "Slack", action: "Open a direct conversation", facts: [...fact("With", r.users), ...fact("Returns the conversation", r.return_im === undefined ? undefined : r.return_im ? "yes" : "no")], shown: ["users", "return_im"] };
  if (operation === "conversations.mark") return { kind: "change", where: "Slack", action: "Mark a conversation read", facts: [{ label: "In", value: where(r.channel) }, ...fact("Up to message", r.ts)], shown: ["channel", "ts"] };
  return undefined;
}

/** What an upload's requests are built from: its parameters, the file's name being its path's last part unless given. */
export function slackUploadParams(params: Record<string, unknown>): SlackUploadParams {
  const p = params as { path: string; filename?: string; title?: string; channel_id?: string; thread_ts?: string; initial_comment?: string; alt_txt?: string };
  return {
    filename: p.filename ?? p.path.split("/").at(-1)!, ...(p.title !== undefined ? { title: p.title } : {}), ...(p.channel_id !== undefined ? { channel_id: p.channel_id } : {}),
    ...(p.thread_ts !== undefined ? { thread_ts: p.thread_ts } : {}), ...(p.initial_comment !== undefined ? { initial_comment: p.initial_comment } : {}), ...(p.alt_txt !== undefined ? { alt_txt: p.alt_txt } : {}),
  };
}

/** Every approval of Slack's: its provider as stored. */
export const SLACK_PROVIDER = "connector:slack";
/** What an approved Slack change goes out as: one write, or an upload's requests (its bytes the approval's blob). */
export type SlackApprovalWire = SlackWire | SlackUploadWire;

/**
 * What needs Household's zod (`lib.z`) and its errors (`lib.userError`): the operations' schemas, their parsing, and the
 * approvals' descriptors. The same code as before the Slack connector was a plugin, made by each `describe` and
 * `activate` from what the plugin is handed (none of it is module state).
 */
export function slackOperations(lib: Pick<PluginLib, "z" | "userError">) {
  const z = lib.z;
  const channel = z.string().regex(/^[CDG][A-Z0-9]+$/);
  const file = z.string().regex(/^F[A-Z0-9]+$/);
  const timestamp = z.string().regex(/^\d+\.\d+$/);
  const page = { cursor: z.string().max(2048).optional(), limit: z.number().int().min(1).max(100).default(20) };
  const historyScopes = ["channels:history", "groups:history", "im:history", "mpim:history"];
  const search = { query: z.string().min(1).max(4000), count: z.number().int().min(1).max(100).default(20), page: z.number().int().min(1).max(100).default(1), sort: z.enum(["timestamp", "score"]).default("timestamp"), sort_dir: z.enum(["asc", "desc"]).default("desc") };
  const reaction = { channel, timestamp, name: z.string().min(1).max(100).regex(/^[a-zA-Z0-9_+:-]+$/) };
  const SLACK_OPERATIONS: Record<string, Operation> = {
    "chat.postMessage": { description: "Send a message to an existing conversation. Requires explicit user authorization for the destination and content. Do not retry automatically after an uncertain result; read history first.", write: true, scopes: ["chat:write"], schema: z.strictObject({ channel, text: z.string().min(1).max(4000), thread_ts: timestamp.optional(), unfurl_links: z.literal(false).default(false), unfurl_media: z.literal(false).default(false) }) },
    "search.messages": { description: "Search visible messages with Slack query syntax (in:, from:, before:, after:). Follow messages.paging with page.", scopes: ["search:read"], schema: z.strictObject(search) },
    "users.conversations": { description: "List this authorized user's conversations. Follow response_metadata.next_cursor. Private channels and DMs depend on membership and granted scopes.", scopes: ["channels:read", "groups:read", "im:read", "mpim:read"], schema: z.strictObject({ ...page, types: z.string().max(100).regex(/^(public_channel|private_channel|im|mpim)(,(public_channel|private_channel|im|mpim)){0,3}$/).refine(value => new Set(value.split(",")).size === value.split(",").length).default("public_channel"), exclude_archived: z.boolean().default(true) }) },
    "conversations.info": { description: "Get conversation details, including last_read and unread_count_display when Slack supplies them.", scopes: ["channels:read", "groups:read", "im:read", "mpim:read"], schema: z.strictObject({ channel }) },
    "conversations.history": { description: "Read channel messages; use conversations.replies for a thread. Follow response_metadata.next_cursor.", scopes: historyScopes, schema: z.strictObject({ channel, ...page, oldest: timestamp.optional(), latest: timestamp.optional(), inclusive: z.boolean().optional() }) },
    "conversations.replies": { description: "Read a thread by channel and parent message ts. Follow response_metadata.next_cursor.", scopes: historyScopes, schema: z.strictObject({ channel, ts: timestamp, ...page, oldest: timestamp.optional(), latest: timestamp.optional(), inclusive: z.boolean().optional() }) },
    "users.info": { description: "Read a Slack user's profile.", scopes: ["users:read"], schema: z.strictObject({ user: z.string().regex(/^[UW][A-Z0-9]+$/) }) },
    "files.info": { description: "Read file metadata and available text previews. Does not download binary files.", scopes: ["files:read"], schema: z.strictObject({ file }) },
    "files.download": { description: "Download a Slack file by ID (up to 50 MiB) into your ~/.household/inbox. Returns path relative to your home, filename, contentType and size; use your local image/file tools to inspect it. No URL input.", scopes: ["files:read"], schema: z.strictObject({ file }) },
    "files.upload": { description: "Upload a file up to 50 MiB from a path relative to your ~/.household/outbox using Slack's external upload flow. channel_id shares it; omit to keep private. Requires user authorization; never automatically retry an uncertain upload.", write: true, scopes: ["files:write"], schema: z.strictObject({ path: z.string().min(1).max(1024).regex(/^[^\\\x00-\x1f\x7f]+$/).refine(value => value.split("/").every(part => part && part !== "." && part !== "..")), filename: z.string().min(1).max(180).regex(/^[^/\\\x00-\x1f\x7f]+$/).optional(), title: z.string().max(255).optional(), channel_id: channel.optional(), thread_ts: timestamp.optional(), initial_comment: z.string().max(4000).optional(), alt_txt: z.string().max(1000).optional() }).refine(p => p.channel_id !== undefined || (p.thread_ts === undefined && p.initial_comment === undefined)) },
    "search.files": { description: "Search visible files with Slack query syntax. Follow files.paging with page; download results with files.download.", scopes: ["search:read"], schema: z.strictObject(search) },
    "reactions.get": { description: "Read reactions on a message. full requests all available reaction users; count can exceed the returned users list.", scopes: ["reactions:read"], schema: z.strictObject({ channel, timestamp, full: z.boolean().default(true) }) },
    "reactions.add": { description: "Add your reaction to a message. name is an emoji name without surrounding colons.", write: true, scopes: ["reactions:write"], schema: z.strictObject(reaction) },
    "reactions.remove": { description: "Remove your reaction from a message.", write: true, scopes: ["reactions:write"], schema: z.strictObject(reaction) },
    "chat.update": { description: "Edit the text of a message authored by this Slack user. Requires authorization for the change. Slack enforces ownership.", write: true, scopes: ["chat:write"], schema: z.strictObject({ channel, ts: timestamp, text: z.string().min(1).max(4000) }) },
    "chat.delete": { description: "Delete a message authored by this Slack user. Requires authorization for deletion. Slack enforces ownership.", write: true, scopes: ["chat:write"], schema: z.strictObject({ channel, ts: timestamp }) },
    "usergroups.list": { description: "Resolve subteam mentions to user-group handles and names.", scopes: ["usergroups:read"], schema: z.strictObject({ include_disabled: z.boolean().default(false), include_count: z.boolean().default(false), include_users: z.boolean().default(false) }) },
    "usergroups.users.list": { description: "List members of a Slack user group (subteam).", scopes: ["usergroups:read"], schema: z.strictObject({ usergroup: z.string().regex(/^S[A-Z0-9]+$/), include_disabled: z.boolean().default(false) }) },
    "conversations.open": { description: "Open or resume a DM with one user (im:write), or a group DM with up to eight users (mpim:write). Supply comma-separated user IDs, excluding yourself.", write: true, scopes: ["im:write", "mpim:write"], schema: z.strictObject({ users: z.string().max(256).regex(/^[UW][A-Z0-9]+(,[UW][A-Z0-9]+){0,7}$/), return_im: z.boolean().default(true) }) },
    "conversations.mark": { description: "Mark a conversation read through ts for this Slack user. Requires the conversation type's write scope.", write: true, scopes: ["channels:write", "groups:write", "im:write", "mpim:write"], schema: z.strictObject({ channel, ts: timestamp }) },
    "chat.getPermalink": { description: "Get a permanent link to a message or thread reply.", scopes: [], schema: z.strictObject({ channel, message_ts: timestamp }) },
    "users.lookupByEmail": { description: "Find a Slack user by email address.", scopes: ["users:read.email"], schema: z.strictObject({ email: z.email().max(320) }) },
  };
  function slackOperation(name: string, params: unknown) {
    if (!Object.hasOwn(SLACK_OPERATIONS, name)) throw lib.userError("Unknown Slack operation");
    const spec = SLACK_OPERATIONS[name]!;
    const parsed = spec.schema.safeParse(params);
    if (!parsed.success) throw lib.userError("Invalid Slack operation parameters; check operations for its schema");
    return { spec, params: parsed.data as Record<string, string | number | boolean> };
  }
  /**
   * The approvals of Slack's changes, declared without a connection (p2-design.md §2.2): each write operation's content
   * (its parameters, as its schema parses them), what the owner is shown of it, and its request rebuilt from it (no
   * multipart: the seed changes nothing). An upload's file is the approval's blob: its size and hash are shown, its
   * length goes in the upload's request.
   */
  const SLACK_APPROVAL_OPERATIONS: readonly ApprovalOperationDescriptor[] = Object.entries(SLACK_OPERATIONS).flatMap(([name, op]: [string, Operation]): ApprovalOperationDescriptor[] => {
    if (!op.write) return [];
    const base = { provider: SLACK_PROVIDER, id: name, version: op.version ?? 1, keys: "writes" as const, content: op.schema };
    if (name === "files.upload") return [{
      ...base,
      preview: (c, blobs) => slackApprovalPreview(name, { ...(c as object), ...(blobs[0] ? { file: { size: blobs[0].size, sha256: blobs[0].sha256 } } : {}) }),
      request: (c, _seed, blobs): SlackUploadWire => slackUploadRequest(slackUploadParams(c as Record<string, unknown>), blobs[0]?.size ?? 0),
    }];
    return [{ ...base, preview: (c) => slackApprovalPreview(name, c), request: (c): SlackWire => slackWriteRequest(name, c as Record<string, unknown>) }];
  });
  return { SLACK_OPERATIONS, slackOperation, SLACK_APPROVAL_OPERATIONS };
}
/** Slack's operations as `slackOperations` makes them. */
export type SlackOperations = ReturnType<typeof slackOperations>;
