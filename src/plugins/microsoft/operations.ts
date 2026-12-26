import type { ApprovalFact, ApprovalOperationDescriptor, ApprovalPreview, PluginLib, z } from "../../plugin-api/index.ts";

const enc = encodeURIComponent;
/** To Do accepts HTML bodies. Plain text is escaped before conversion. */
function taskBody<T extends { body?: { content: string; contentType: "text" | "html" } }>(value: T) {
  const body = value.body;
  return body?.contentType === "text" ? { ...value, body: { contentType: "html", content: `<div>${body.content.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\r?\n/g, "<br>")}</div>` } } : value;
}
const listPath = (a: { listId: string }) => `/v1.0/me/todo/lists/${enc(a.listId)}`;
const taskPath = (a: { listId: string; taskId: string }) => `${listPath(a)}/tasks/${enc(a.taskId)}`;
const checklistPath = (a: { listId: string; taskId: string }) => `${taskPath(a)}/checklistItems`;
const nonempty = (a: Record<string, unknown>) => Object.keys(a).length > 0;
/** What every operation's arguments may carry: a page (`page`) and a version to match (`version`). */
type Args = { [field: string]: unknown; pageToken?: string; top?: number; ifMatch?: string };
/** What an operation is, apart from the request it builds. */
interface OperationInfo<S extends z.ZodType<Args> = z.ZodType<Args>> {
  description: string; schema: S; method?: "POST" | "PATCH" | "DELETE"; write?: true; paged?: true;
  /** Its request's version: a change to the request a change's approval rebuilds bumps it (and its pin). */
  version: number;
}
/** An operation as declared: its request built from its arguments, typed as its schema parses them. */
interface OperationSpec<S extends z.ZodType<Args>> extends Omit<OperationInfo<S>, "version"> { version?: number; path: (a: z.output<S>) => string; body?: (a: z.output<S>) => unknown; query?: (a: z.output<S>) => Record<string, string> }
/** An operation as the registry holds it: its request built from arguments, checked against its own schema first. */
interface Operation extends OperationInfo {
  /** `body` holds what is sent as JSON, when the operation sends one. */
  request: (input: unknown) => { params: Args; path: string; query?: Record<string, string>; body?: { json: unknown } };
}

/** A page token (Graph's next link, base64url), checked: it selects only the same collection, on the fixed Graph origin. */
function continuation(value: string, path: string): URL {
  const url = new URL(Buffer.from(value, "base64url").toString("utf8"));
  const canonical = (value: string) => value.split("/").map(segment => encodeURIComponent(decodeURIComponent(segment))).join("/");
  if (url.origin !== "https://graph.microsoft.com" || canonical(url.pathname) !== canonical(path) || url.username || url.password || url.hash) throw new Error("Invalid Microsoft page token");
  const allowed = new Set(["$skiptoken", "$skip", "$top", "$select", "$filter", "$orderby"]);
  for (const key of url.searchParams.keys()) if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) throw new Error("Invalid Microsoft page token");
  const top = url.searchParams.get("$top");
  if (top !== null && (!/^\d+$/.test(top) || Number(top) < 1 || Number(top) > 50)) throw new Error("Invalid Microsoft page size");
  url.pathname = path;
  if (top === null) url.searchParams.set("$top", "20");
  return url;
}
/** Graph's answer, with the link to its next page, when there is one, given out as a page token (checked again when it comes back). */
export function microsoftPage(data: unknown, url: URL): unknown {
  if (data && typeof data === "object" && !Array.isArray(data) && "@odata.nextLink" in data && typeof data["@odata.nextLink"] === "string") {
    const token = Buffer.from(data["@odata.nextLink"]).toString("base64url");
    continuation(token, url.pathname);
    const { "@odata.nextLink": _, ...rest } = data;
    return { ...rest, nextPageToken: token };
  }
  return data;
}

/** A change's card: To Do's lists, tasks and checklists, every value it carries shown (`shown`), the task's text quoted. */
export function microsoftApprovalPreview(operation: string, reviewed: unknown): ApprovalPreview | undefined {
  const r = (reviewed ?? {}) as Record<string, unknown>;
  const said = (value: unknown) => (typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value));
  const fact = (label: string, value: unknown, quote = false): ApprovalFact[] => (value === undefined ? [] : [{ label, value: value === null || value === "" ? "cleared" : said(value), quote: quote && value !== null && value !== "" }]);
  /** A task's fields (a new one's, or a change's), each by its name; its body quoted. */
  const taskFacts = (task: Record<string, unknown>): ApprovalFact[] => Object.entries(task).flatMap(([key, value]): ApprovalFact[] => {
    if (key === "body") {
      const body = (value ?? {}) as { content?: unknown; contentType?: unknown };
      return said(body.content) ? [{ label: `Notes (${said(body.contentType) || "text"})`, value: said(body.content), quote: true }] : [{ label: "Notes", value: "cleared" }];
    }
    return fact({ title: "Title", status: "Status", importance: "Importance", dueDateTime: "Due", startDateTime: "Starts", completedDateTime: "Completed", isReminderOn: "Reminder", reminderDateTime: "Reminder at", recurrence: "Repeats", displayName: "Name", isChecked: "Checked" }[key] ?? key, value, typeof value === "object" && value !== null);
  });
  const ids = (...keys: string[]): ApprovalFact[] => keys.flatMap((key) => fact({ listId: "List", taskId: "Task", checklistItemId: "Checklist item", ifMatch: "Only if unchanged since" }[key] ?? key, r[key]));
  const { listId: _l, taskId: _t, checklistItemId: _c, ifMatch: _v, changes, ...fields } = r;
  const changed = (changes ?? {}) as Record<string, unknown>;
  const action = {
    "todo.lists.create": "Create a list", "todo.lists.update": "Rename a list", "todo.lists.delete": "Delete a list and its tasks",
    "todo.tasks.create": "Create a task", "todo.tasks.update": "Change a task (only what is listed)", "todo.tasks.delete": "Delete a task",
    "todo.checklistItems.create": "Add a checklist item", "todo.checklistItems.update": "Change a checklist item", "todo.checklistItems.delete": "Delete a checklist item",
  }[operation];
  if (action === undefined) return undefined;
  return { kind: "change", where: "Microsoft To Do", action, facts: [...ids("listId", "taskId", "checklistItemId"), ...taskFacts(fields), ...taskFacts(changed), ...ids("ifMatch")], shown: Object.keys(r) };
}

/** A change's request as it goes out: rebuilt from its approval's content, never stored. */
export interface MicrosoftWire { method: string; url: string; headers: Record<string, string>; body?: string }
/** Every approval of Microsoft To Do's: its provider as stored. */
export const MICROSOFT_PROVIDER = "connector:microsoft";

/**
 * What needs Household's zod (`lib.z`) and its errors (`lib.userError`): the operations' schemas and the requests they
 * build, a page token checked, the approvals' descriptors. The same code as before Microsoft To Do was a plugin, made by
 * each `describe` and `activate` from what the plugin is handed (none of it is module state).
 */
export function microsoftOperations(lib: Pick<PluginLib, "z" | "userError">) {
  const z = lib.z;
  const id = z.string().min(1).max(2048).refine(v => v !== "." && v !== ".." && !/[\/\\\x00-\x1f]/.test(v), "invalid Microsoft resource id");
  const text = z.string().max(2000);
  const when = z.strictObject({ dateTime: z.iso.datetime({ local: true, offset: true }), timeZone: text.min(1) });
  const recurrence = z.strictObject({
    pattern: z.strictObject({ type: z.enum(["daily", "weekly", "absoluteMonthly", "relativeMonthly", "absoluteYearly", "relativeYearly"]), interval: z.number().int().min(1).max(999), month: z.number().int().min(1).max(12).optional(), dayOfMonth: z.number().int().min(1).max(31).optional(), daysOfWeek: z.array(z.enum(["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"])).min(1).max(7).optional(), firstDayOfWeek: z.enum(["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]).optional(), index: z.enum(["first", "second", "third", "fourth", "last"]).optional() }),
    range: z.strictObject({ type: z.enum(["endDate", "noEnd", "numbered"]), startDate: z.iso.date(), endDate: z.iso.date().optional(), recurrenceTimeZone: text.optional(), numberOfOccurrences: z.number().int().min(1).max(999).optional() }),
  });
  const taskFields = {
    title: text.min(1).optional(), body: z.strictObject({ content: z.string().max(50_000), contentType: z.enum(["text", "html"]).default("text") }).optional(),
    status: z.enum(["notStarted", "inProgress", "completed", "waitingOnOthers", "deferred"]).optional(), importance: z.enum(["low", "normal", "high"]).optional(),
    dueDateTime: when.nullable().optional(), startDateTime: when.nullable().optional(), completedDateTime: when.nullable().optional(),
    isReminderOn: z.boolean().optional(), reminderDateTime: when.nullable().optional(), recurrence: recurrence.nullable().optional(),
  };
  const page = { pageToken: z.string().max(16000).optional(), top: z.number().int().min(1).max(50).default(20) };
  const version = { ifMatch: z.string().min(1).max(1024).refine(v => !/[\r\n]/.test(v)).optional() };
  const defineOperation = <S extends z.ZodType<Args>>({ path, query, body, version = 1, ...info }: OperationSpec<S>): Operation => ({
    ...info,
    version,
    request: (input) => {
      const parsed = info.schema.safeParse(input);
      if (!parsed.success) throw lib.userError(`Invalid parameters: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
      const a = parsed.data;
      return { params: a, path: path(a), query: query?.(a), body: body && { json: body(a) } };
    },
  });
  /** Closed operation registry: no supplied hosts, URLs, headers, HTTP methods or arbitrary paths. */
  const MICROSOFT_OPERATIONS = {
    "todo.lists.list": defineOperation({ description: "List To Do task lists. Follow nextPageToken with pageToken on the same operation.", schema: z.strictObject(page), path: () => "/v1.0/me/todo/lists", paged: true }),
    "todo.lists.get": defineOperation({ description: "Read a task list.", schema: z.strictObject({ listId: id }), path: listPath }),
    "todo.lists.create": defineOperation({ description: "Create a task list.", schema: z.strictObject({ displayName: text.min(1) }), path: () => "/v1.0/me/todo/lists", method: "POST", write: true, body: a => a }),
    "todo.lists.update": defineOperation({ description: "Rename a task list.", schema: z.strictObject({ listId: id, displayName: text.min(1), ...version }), path: listPath, method: "PATCH", write: true, body: a => ({ displayName: a.displayName }) }),
    "todo.lists.delete": defineOperation({ description: "Delete a task list and its tasks. Only on the owner's explicit request.", schema: z.strictObject({ listId: id, ...version }), path: listPath, method: "DELETE", write: true }),
    "todo.tasks.list": defineOperation({ description: "List tasks in a list. Optional OData filter/orderBy; no cross-list full-text search. Follow nextPageToken with pageToken and the same listId.", schema: z.strictObject({ listId: id, ...page, filter: text.optional(), orderBy: text.optional() }), path: a => `${listPath(a)}/tasks`, paged: true, query: a => ({ ...(a.filter ? { "$filter": a.filter } : {}), ...(a.orderBy ? { "$orderby": a.orderBy } : {}) }) }),
    "todo.tasks.get": defineOperation({ description: "Read a task, including its body, dates, status and recurrence.", schema: z.strictObject({ listId: id, taskId: id }), path: taskPath }),
    "todo.tasks.create": defineOperation({ description: "Create a task. Dates are {dateTime, timeZone}; body is {content, contentType}. Recurrence follows Microsoft Graph patternedRecurrence.", schema: z.strictObject({ listId: id, ...taskFields, title: text.min(1) }), path: a => `${listPath(a)}/tasks`, method: "POST", write: true, body: ({ listId, ...a }) => taskBody(a) }),
    "todo.tasks.update": defineOperation({ description: "Change only the task fields given in changes. Set status completed to finish, notStarted to reopen. Null clears supported date/recurrence fields. Use ifMatch with an ETag to detect concurrent edits.", schema: z.strictObject({ listId: id, taskId: id, changes: z.strictObject(taskFields).refine(nonempty, "give at least one change"), ...version }), path: taskPath, method: "PATCH", write: true, body: a => taskBody(a.changes) }),
    "todo.tasks.delete": defineOperation({ description: "Delete a task. Only on the owner's explicit request.", schema: z.strictObject({ listId: id, taskId: id, ...version }), path: taskPath, method: "DELETE", write: true }),
    "todo.checklistItems.list": defineOperation({ description: "Read the checklist of a task.", schema: z.strictObject({ listId: id, taskId: id, ...page }), path: checklistPath, paged: true }),
    "todo.checklistItems.create": defineOperation({ description: "Add a checklist item to a task.", schema: z.strictObject({ listId: id, taskId: id, displayName: text.min(1), isChecked: z.boolean().default(false) }), path: checklistPath, method: "POST", write: true, body: a => ({ displayName: a.displayName, isChecked: a.isChecked }) }),
    "todo.checklistItems.update": defineOperation({ description: "Rename or check/uncheck a checklist item.", schema: z.strictObject({ listId: id, taskId: id, checklistItemId: id, changes: z.strictObject({ displayName: text.min(1).optional(), isChecked: z.boolean().optional() }).refine(nonempty), ...version }), path: a => `${checklistPath(a)}/${enc(a.checklistItemId)}`, method: "PATCH", write: true, body: a => a.changes }),
    "todo.checklistItems.delete": defineOperation({ description: "Delete a checklist item.", schema: z.strictObject({ listId: id, taskId: id, checklistItemId: id, ...version }), path: a => `${checklistPath(a)}/${enc(a.checklistItemId)}`, method: "DELETE", write: true }),
  } satisfies Record<string, Operation>;

  /** A bot's page token, checked: one this connector did not give out is refused by name, never with the URL parser's words. */
  function pageUrl(token: string, path: string): URL {
    try { return continuation(token, path); } catch (error) {
      throw lib.userError(error instanceof Error && error.message.startsWith("Invalid Microsoft page") ? error.message : "Invalid Microsoft page token");
    }
  }
  function microsoftRequest(operation: string, input: unknown) {
    if (!Object.hasOwn(MICROSOFT_OPERATIONS, operation)) throw lib.userError("Unknown Microsoft operation; call household_connectors_microsoft_operations");
    const spec: Operation = MICROSOFT_OPERATIONS[operation as keyof typeof MICROSOFT_OPERATIONS];
    const { params: a, path, query, body } = spec.request(input);
    const url = spec.paged && a.pageToken ? pageUrl(a.pageToken, path) : new URL(path, "https://graph.microsoft.com");
    if (!a.pageToken) {
      if (spec.paged) url.searchParams.set("$top", String(a.top));
      for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    }
    const headers: Record<string, string> = {};
    if (a.ifMatch) headers["if-match"] = a.ifMatch;
    if (body) headers["content-type"] = "application/json";
    return { params: a, url, spec, init: { method: spec.method ?? "GET", headers, ...(body ? { body: JSON.stringify(body.json) } : {}) } };
  }

  /**
   * The approvals of To Do's changes, declared without a connection (p2-design.md §2.2): each write operation's content
   * (its parameters, as its schema parses them), what the owner is shown of it, and its request rebuilt from it (no
   * multipart: the seed changes nothing).
   */
  const MICROSOFT_APPROVAL_OPERATIONS: readonly ApprovalOperationDescriptor[] = Object.entries(MICROSOFT_OPERATIONS).flatMap(([name, op]: [string, Operation]): ApprovalOperationDescriptor[] => op.write ? [{
    provider: MICROSOFT_PROVIDER, id: name, version: op.version, keys: "writes", content: op.schema,
    preview: (c) => microsoftApprovalPreview(name, c),
    request: (c): MicrosoftWire => {
      const { url, init } = microsoftRequest(name, c);
      return { method: init.method, url: url.toString(), headers: { ...init.headers }, ...(init.body !== undefined ? { body: init.body } : {}) };
    },
  }] : []);
  return { MICROSOFT_OPERATIONS, microsoftRequest, MICROSOFT_APPROVAL_OPERATIONS };
}
/** Microsoft To Do's operations as `microsoftOperations` makes them. */
export type MicrosoftOperations = ReturnType<typeof microsoftOperations>;
