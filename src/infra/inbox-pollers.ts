import { z } from "zod";
import { createHmac } from "node:crypto";
import { telegramBotReader } from "./inbox-pollers/telegram";
import { digest, directFetch, jsonGet, type SourceFetch } from "./inbox-pollers/common";
import { pollFeed, pollHealth, pollJsonWatch } from "./inbox-pollers/watchers";
import { InboxPollError, pollResultSchema, type PollResult, type PollSource, type InboxItem } from "../core/house-inboxes";
import { runPython } from "./host-python";
import mailHelper from "./inbox-mail.py" with { type: "text" };

/**
 * `name`: the inbox's name, which an event may say (`Health check «name» is down`); never its address. `scope`: the
 * inbox's own secret (the app's, from its install key: `alertScope`) that keys what a cursor keeps of an alert.
 */
export type Poller = ((source: PollSource, cursor: string | undefined, initial: "new" | "latest", signal: AbortSignal, name?: string, scope?: string, get?: SourceFetch) => Promise<PollResult>) & { test?: Poller };
export type { SourceFetch } from "./inbox-pollers/common";

const mailErrors: Record<string, string> = {
  mail: "Mail polling failed. Check server, port, connection security, credentials and folder; stable UIDs are required.",
  certificate: "Mail TLS certificate could not be verified. For Proton Bridge, export its TLS certificate and add it under Trusted certificate. Check the server name and certificate expiry too.",
  "certificate-config": "The trusted mail certificate could not be loaded. Use a PEM certificate exported by your mail server, without its private key.",
  starttls: "The mail server did not accept STARTTLS. Check its connection mode and port. No credentials were sent.",
  authentication: "Mail login was rejected. Check the username and app password. For Proton Bridge, use the password shown in Bridge, not your Proton account password.",
  tls: "Mail TLS negotiation failed. Check that connection security (TLS or STARTTLS) matches the server port.",
  connection: "The connection to the mail server failed. Check the server address and port.",
  "host-not-found": "The mail server's name could not be found. Check the server address.",
  refused: "The mail server refused the connection. Check the port, and that the server takes mail clients on it.",
  "refused-local": "Nothing on this computer answers at that port. Check the port, and that the mail bridge (Proton Mail Bridge, for example) is running.",
  unreachable: "The mail server cannot be reached from this computer. Check the network and the server address.",
  timeout: "The mail server timed out. Check host, port and connection security (TLS or STARTTLS).",
};

const httpResult = z.strictObject({ version: z.literal(1), items: pollResultSchema.shape.items, nextCursor: z.string().max(4096).optional() });

const alert = z.object({
  fingerprint: z.string().max(128), startsAt: z.string().max(100), labels: z.record(z.string(), z.string()),
  annotations: z.record(z.string(), z.string()).default({}),
  status: z.object({ state: z.string().max(100) }),
});
const monitor = z.object({ id: z.number(), name: z.string(), overall_state: z.string(), message: z.string().optional() });
type Snapshot = Record<string, { state: string; title: string; text: string; metadata?: InboxItem["metadata"] }>;
/** An alert's state as a cursor keeps it and an event's facts compare it: one of a fixed set, never a source's own words. */
export type AlertState = "firing" | "warn" | "ok" | "no-data" | "suppressed" | "unknown";
export function alertState(state: unknown): AlertState {
  const said = String(state).trim().toLowerCase();
  if (["active", "alert", "alerting", "firing"].includes(said)) return "firing";
  if (["warn", "warning"].includes(said)) return "warn";
  if (["ok", "normal", "inactive", "resolved"].includes(said)) return "ok";
  if (["no data", "nodata", "no-data"].includes(said)) return "no-data";
  if (["suppressed", "silenced"].includes(said)) return "suppressed";
  return "unknown";
}

/**
 * An alert's key as a cursor keeps it and an event names it (`alert`): opaque, keyed by its inbox's own secret
 * (`scope`: from the install key, by workspace and inbox), never the source's key itself nor anything a bot can guess at.
 */
export const alertKey = (scope: string, key: string) => createHmac("sha256", `inbox-alert\0${scope}`).update(key).digest("hex").slice(0, 32);

/**
 * A snapshot's cursor: each alert's opaque key and its state from the fixed set, nothing a source said; `tag`, the
 * scope its keys were made under (opaque too). `rebaseline`: read under another scope (its install's key not this
 * one's: a restore from a backup without it), so what it holds cannot be told apart from what is new.
 */
type AlertCursor = { v: 2; tag?: string; entries: Record<string, { state: AlertState }>; generation: number; rebaseline?: true };
const scopeTag = (scope: string) => alertKey(scope, "\0scope");
const snapshotCursor = (entries: Record<string, { state: AlertState }>, generation: number, scope: string) => JSON.stringify({ v: 2, tag: scopeTag(scope), entries, generation } satisfies AlertCursor);

/**
 * An alert snapshot's cursor as this version keeps it (`AlertCursor`): one kept before (each alert by the source's own
 * key, its state and title as the source said them) has its keys made opaque and its states set to the fixed set, its
 * titles dropped. What the upgrade's migration rewrites kept cursors with, and what a poll reads an old one as.
 */
export function upgradeAlertCursor(cursor: string, scope: string): string {
  const read = readAlertCursor(cursor, scope);
  // Kept under another scope: left as it is, so its first poll still sees that and takes its baseline quietly.
  if (read.rebaseline) return cursor;
  return snapshotCursor(read.entries, read.generation, scope);
}
function readAlertCursor(cursor: string | undefined, scope: string): AlertCursor {
  if (!cursor) return { v: 2, entries: {}, generation: 0 };
  const parsed = JSON.parse(cursor) as { v?: number; entries?: Record<string, { state?: unknown }>; generation?: number };
  const generation = typeof parsed.generation === "number" ? parsed.generation : 0;
  const tag = (parsed as { tag?: unknown }).tag;
  // Made under another scope: nothing in it is these alerts' (a new install key), so nothing of it is compared.
  if (parsed.v === 2 && tag !== undefined && tag !== scopeTag(scope)) return { v: 2, entries: {}, generation, rebaseline: true };
  if (parsed.v === 2) return { v: 2, entries: Object.fromEntries(Object.entries(parsed.entries ?? {}).map(([key, entry]) => [key, { state: alertState(entry?.state) }])), generation };
  return { v: 2, entries: Object.fromEntries(Object.entries(parsed.entries ?? {}).map(([key, entry]) => [alertKey(scope, key), { state: alertState(entry?.state) }])), generation };
}

/**
 * A complete monitor snapshot yields transitions, including disappearance, never a repeated firing every tick. An
 * event says what the source says now (masked as it comes in) and, of before, only the state from the fixed set; an
 * alert gone is named by its opaque key (`alert`, which its earlier events' facts carry too). `scope`: its inbox's secret (`alertKey`).
 */
export function transitions(current: Snapshot, cursor: string | undefined, scope: string): PollResult {
  const old = readAlertCursor(cursor, scope);
  const generation = old.generation + 1;
  const now = Object.fromEntries(Object.entries(current).map(([key, value]) => [alertKey(scope, key), { value, state: alertState(value.state) }]));
  // Kept under another scope: the alerts now are the baseline, quietly (no false activations nor clearances).
  if (old.rebaseline) return { items: [], cursor: snapshotCursor(Object.fromEntries(Object.entries(now).map(([alert, { state }]) => [alert, { state }])), generation, scope) };
  const items: InboxItem[] = [];
  for (const [alert, { value, state }] of Object.entries(now)) {
    if (old.entries[alert]?.state !== state) items.push({ id: digest([alert, state, generation]), title: `${value.state}: ${value.title}`.slice(0, 300), text: value.text.slice(0, 16000), metadata: { ...value.metadata, alert, state: value.state, previousState: old.entries[alert]?.state ?? null } });
  }
  for (const [alert, entry] of Object.entries(old.entries)) {
    if (!now[alert]) items.push({ id: digest([alert, "cleared", generation]), title: "An alert is no longer active", metadata: { alert, state: "absent", previousState: entry.state }, text: "This alert is no longer present in the source's active-alert snapshot (it may be resolved or removed). Its earlier events carry the same alert key." });
  }
  const kept = Object.fromEntries(Object.entries(now).map(([alert, { state }]) => [alert, { state }]));
  // Keep the old entries for changes beyond this batch, so they are emitted on the next poll.
  if (items.length > 50) {
    const merged = { ...old.entries };
    let count = 0;
    for (const [alert, { state }] of Object.entries(now)) if (old.entries[alert]?.state !== state && count++ < 50) merged[alert] = { state };
    for (const alert of Object.keys(old.entries)) if (!now[alert] && count++ < 50) delete merged[alert];
    return { items: items.slice(0, 50), cursor: snapshotCursor(merged, generation, scope) };
  }
  return { items, cursor: snapshotCursor(kept, generation, scope) };
}
const pollLegacy = async (source: Exclude<PollSource, { kind: "rss" | "health" | "json-watch" | "telegram-bot" }>, cursor: string | undefined, initial: "new" | "latest", signal: AbortSignal, _name?: string, scope = "", get: SourceFetch = directFetch): Promise<PollResult> => {
  try {
    if (source.kind === "imap" || source.kind === "pop3") {
      const result = await runPython(["-c", mailHelper], { stdin: JSON.stringify({ source, cursor, initial }), timeoutMs: 60_000, signal });
      if (!result.ok) {
        let code = "mail";
        try { code = z.object({ error: z.enum(["mail", "certificate", "certificate-config", "starttls", "authentication", "tls", "connection", "host-not-found", "refused", "refused-local", "unreachable", "timeout"]) }).parse(JSON.parse(result.stdout)).error; } catch {}
        throw new InboxPollError(mailErrors[code]!);
      }
      return pollResultSchema.parse(JSON.parse(result.stdout));
    }
    const url = new URL(source.url);
    if (source.kind === "http") {
      if (cursor !== undefined) url.searchParams.set("cursor", cursor);
      url.searchParams.set("limit", "50");
      const parsed = httpResult.safeParse(await jsonGet(url, source.headers, signal, get));
      if (!parsed.success) throw new InboxPollError("Invalid inbox response: expected version: 1, items (up to 50), and optional nextCursor. See the HTTP poller contract.");
      return { items: parsed.data.items, cursor: parsed.data.nextCursor ?? cursor };
    }
    if (source.kind === "grafana") {
      url.pathname = url.pathname.replace(/\/$/, "") + "/api/alertmanager/grafana/api/v2/alerts";
      url.search = "";
      const parsed = z.array(alert).max(1000).safeParse(await jsonGet(url, source.headers, signal, get));
      if (!parsed.success) throw new InboxPollError("Invalid Grafana alert snapshot (maximum 1,000 alerts)");
      const snapshot = Object.fromEntries(parsed.data.map(a => [a.fingerprint + ":" + a.startsAt, { metadata: { fingerprint: a.fingerprint, startsAt: a.startsAt, labels: Object.fromEntries(Object.entries(a.labels).slice(0,30).map(([k,v]) => [k.slice(0,100),v.slice(0,200)])) }, state: a.status.state, title: a.labels.alertname ?? "Grafana alert", text: [a.annotations.summary, a.annotations.description, JSON.stringify(a.labels)].filter(Boolean).join("\n").slice(0, 16000) }]));
      // A first baseline must consume the whole snapshot, not backfill remaining pages later.
      if (!cursor && initial === "new") return { items: [], cursor: snapshotCursor(Object.fromEntries(Object.entries(snapshot).map(([key, value]) => [alertKey(scope, key), { state: alertState(value.state) }])), 0, scope) };
      return pollResultSchema.parse(transitions(snapshot, cursor, scope));
    }
    url.pathname = url.pathname.replace(/\/$/, "") + "/api/v1/monitor/" + source.monitor;
    url.search = "";
    const parsed = monitor.safeParse(await jsonGet(url, source.headers, signal, get));
    if (!parsed.success) throw new InboxPollError("Invalid Datadog monitor response");
    const m = parsed.data;
    const snapshot = { [String(m.id)]: { metadata: { monitorId: m.id }, state: m.overall_state, title: m.name, text: m.message ?? m.overall_state } };
    if (!cursor && initial === "new") return { items: [], cursor: snapshotCursor(Object.fromEntries(Object.entries(snapshot).map(([key, value]) => [alertKey(scope, key), { state: alertState(value.state) }])), 0, scope) };
    return transitions(snapshot, cursor, scope);
  } catch (error) {
    if (signal.aborted) throw new InboxPollError("Poll cancelled");
    if (error instanceof InboxPollError) throw error;
    throw new InboxPollError("Poll failed. Check connection, credentials and source format.");
  }
};

/** Exhaustive registry: adding a source kind requires a handler at compile time. */
type Registry = { [K in PollSource["kind"]]: (source: Extract<PollSource, { kind: K }>, cursor: string | undefined, initial: "new" | "latest", signal: AbortSignal, name?: string, scope?: string, get?: SourceFetch) => Promise<PollResult> };
const registry: Registry = {
  "telegram-bot": telegramBotReader.poll,
  rss: pollFeed, health: pollHealth, "json-watch": pollJsonWatch,
  http: pollLegacy, grafana: pollLegacy, datadog: pollLegacy, imap: pollLegacy, pop3: pollLegacy,
};
export const pollInbox: Poller = async (source, cursor, initial, signal, name, scope, get) => {
  try {
    // The discriminant selects the matching handler; the cast bridges TS's union-of-functions limitation.
    return pollResultSchema.parse(await (registry[source.kind] as Poller)(source, cursor, initial, signal, name, scope, get));
  } catch (error) {
    if (signal.aborted) throw new InboxPollError("Poll cancelled");
    if (error instanceof InboxPollError) throw error;
    throw new InboxPollError("Poll failed. Check connection, credentials and source format.");
  }
};

// Connection probes may differ from polling: Telegram must not acknowledge or compete for updates.
pollInbox.test = async (source, cursor, initial, signal, name, scope, get) => source.kind === "telegram-bot"
  ? telegramBotReader.test(source, signal)
  : pollInbox(source, cursor, initial, signal, name, scope, get);
