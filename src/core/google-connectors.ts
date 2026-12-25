import { z } from "zod";
import { adoptedPolicy, connectorWritePolicySchema, type ConnectorWritePolicy } from "./connector-write-policy";
import { textOf, writtenNames } from "./connector-entries";
import type { AdoptedBinding, FailClosedShape } from "./connector-lists";

export const GOOGLE_SERVICES = ["gmail", "drive", "calendar"] as const;
export type GoogleService = typeof GOOGLE_SERVICES[number];
/** What a service needs to be read. */
export const GOOGLE_SCOPES: Record<GoogleService, string[]> = {
  gmail: ["https://www.googleapis.com/auth/gmail.readonly"],
  drive: ["https://www.googleapis.com/auth/drive.readonly"],
  calendar: ["https://www.googleapis.com/auth/calendar.calendarlist.readonly", "https://www.googleapis.com/auth/calendar.events.readonly"],
};
/**
 * What a service needs, on top of reading, to be changed: send, draft, label and trash mail; create, edit and trash
 * files; create, change and delete events. Requested beside the read scopes, so a write scope Google's consent
 * screen leaves unticked still leaves the service readable.
 */
export const GOOGLE_WRITE_SCOPES: Record<GoogleService, string[]> = {
  gmail: ["https://www.googleapis.com/auth/gmail.modify"],
  drive: ["https://www.googleapis.com/auth/drive"],
  calendar: ["https://www.googleapis.com/auth/calendar.events"],
};
export const googleConnectSchema = z.strictObject({
  services: z.array(z.enum(GOOGLE_SERVICES)).min(1).max(3),
  pets: z.array(z.string().min(1).max(64)).max(100),
  /** Ask for the write scopes too; false (the old clients' default) asks to read only. */
  writePolicy: connectorWritePolicySchema.optional(),
  write: z.boolean().default(false),
  /** The connection this sign-in reconnects (Reconnect): its bots bound already stay choosable. */
  connection: z.uuid().optional(),
});
export interface GoogleConnectionView {
  writePolicy?: ConnectorWritePolicy;
  id: string;
  email: string;
  services: GoogleService[];
  /** Of `services`, those Google granted changes for; empty for a read-only connection. */
  writable: GoogleService[];
  pets: string[];
  connectedAt: string;
  needsReconnect: boolean;
}
export interface GoogleConnectorsView { ready: boolean; connections: GoogleConnectionView[] }

/**
 * A Google connection's entry in Household 0.21's list (`house.connectors.google.v1`) as every writer leaves it from
 * 0.22 on (p4-design.md §7.2): its bots and access fail-closed, every field 0.21's readers dereference of its type.
 */
export const GOOGLE_FAIL_CLOSED: FailClosedShape = { fields: { writePolicy: "disabled" }, maybe: { writable: "strings" }, types: {
  id: "string", house: "string", email: "string", services: "strings", connectedAt: "string", needsReconnect: "boolean", subject: "string", accessToken: "string", refreshToken: "string", expiresAt: "number",
} };

/** What an entry an older Household wrote binds, as it resolved it (its `writePolicy`, else write when it may write). */
export const googleAdopted = (entry: Readonly<Record<string, unknown>>): AdoptedBinding => ({
  names: writtenNames(entry),
  writePolicy: adoptedPolicy(entry.writePolicy, Array.isArray(entry.writable) && entry.writable.length > 0),
  account: textOf(entry, "email", textOf(entry, "id")),
  ...(typeof entry.subject === "string" ? { accountId: entry.subject } : {}),
});
