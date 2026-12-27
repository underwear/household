import { z } from "zod";
import { createHmac } from "node:crypto";
import { telegramBotReader } from "./inbox-pollers/telegram";
import type { SourceFetch } from "./inbox-pollers/common";
import { InboxPollError, pollResultSchema, type PollResult, type PollSource } from "../core/house-inboxes";
import { runPython } from "./host-python";
import mailHelper from "./inbox-mail.py" with { type: "text" };

/*
 * Core's own inbox pollers (P5.6): a Telegram bot's updates (until the Telegram plugin reads them, P5.7) and mailboxes
 * (until the mail plugin does, P5.9). The http family (feeds, health checks, JSON watchers, the HTTP contract, Grafana,
 * Datadog) is plugin Inboxes' (src/plugins/inbox/sources.ts). What stays here of the alert cursors is the upgrade's:
 * it rewrites cursors kept by older releases (`upgradeAlertCursor`, app/migrations.ts) as the plugin reads them.
 */

/**
 * `name`: the inbox's name, which an event may say; never its address. `scope`: the inbox's own secret (the app's, from
 * its install key: `alertScope`). A source of a kind core does not read is refused.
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

const pollMail = async (source: Extract<PollSource, { kind: "imap" | "pop3" }>, cursor: string | undefined, initial: "new" | "latest", signal: AbortSignal): Promise<PollResult> => {
  try {
    const result = await runPython(["-c", mailHelper], { stdin: JSON.stringify({ source, cursor, initial }), timeoutMs: 60_000, signal });
    if (!result.ok) {
      let code = "mail";
      try { code = z.object({ error: z.enum(["mail", "certificate", "certificate-config", "starttls", "authentication", "tls", "connection", "host-not-found", "refused", "refused-local", "unreachable", "timeout"]) }).parse(JSON.parse(result.stdout)).error; } catch { /* the generic words */ }
      throw new InboxPollError(mailErrors[code]!);
    }
    return pollResultSchema.parse(JSON.parse(result.stdout));
  } catch (error) {
    if (signal.aborted) throw new InboxPollError("Poll cancelled");
    if (error instanceof InboxPollError) throw error;
    throw new InboxPollError("Poll failed. Check connection, credentials and source format.");
  }
};

/** The kinds core reads: a handler each (core's `CORE_INBOX_KINDS`). */
type CoreKind = "telegram-bot" | "imap" | "pop3";
type Registry = { [K in CoreKind]: (source: Extract<PollSource, { kind: K }>, cursor: string | undefined, initial: "new" | "latest", signal: AbortSignal, name?: string, scope?: string, get?: SourceFetch) => Promise<PollResult> };
const registry: Registry = { "telegram-bot": telegramBotReader.poll, imap: pollMail, pop3: pollMail };
const isCoreKind = (kind: string): kind is CoreKind => Object.hasOwn(registry, kind);
export const pollInbox: Poller = async (source, cursor, initial, signal, name, scope, get) => {
  try {
    if (!isCoreKind(source.kind)) throw new InboxPollError(`Its source kind ${source.kind} is read by a plugin, not here`);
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
