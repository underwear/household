import { z } from "zod";
import { adoptedPolicy, connectorWritePolicySchema, type ConnectorWritePolicy } from "./connector-write-policy";
import { textOf, writtenNames } from "./connector-entries";
import type { AdoptedBinding, FailClosedShape } from "./connector-lists";

export const microsoftConnectSchema = z.strictObject({
  writePolicy: connectorWritePolicySchema.optional(),
  write: z.boolean().default(false),
  pets: z.array(z.string().min(1).max(64)).max(100),
  /** The connection this sign-in reconnects (Reconnect): its bots bound already stay choosable. */
  connection: z.uuid().optional(),
});
export interface MicrosoftConnectionView {
  writePolicy?: ConnectorWritePolicy;
  id: string;
  account: string;
  displayName: string;
  writable: boolean;
  pets: string[];
  connectedAt: string;
  needsReconnect: boolean;
}
export interface MicrosoftConnectorsView { ready: boolean; connections: MicrosoftConnectionView[] }
export interface MicrosoftAuthorizationView { id: string; userCode: string; verificationUri: string; expiresAt: string; interval: number }
export type MicrosoftPollView = { status: "pending"; interval: number } | { status: "connected" };

/** A Microsoft To Do connection's entry in Household 0.21's list, as every writer leaves it from 0.22 on (§7.2). */
export const MICROSOFT_FAIL_CLOSED: FailClosedShape = { fields: { writePolicy: "disabled" }, types: {
  id: "string", house: "string", account: "string", displayName: "string", writable: "boolean", connectedAt: "string", needsReconnect: "boolean", subject: "string", clientId: "string", accessToken: "string", refreshToken: "string", expiresAt: "number",
} };

/** What an entry an older Household wrote binds, as it resolved it (its `writePolicy`, else write when it may write). */
export const microsoftAdopted = (entry: Readonly<Record<string, unknown>>): AdoptedBinding => ({
  names: writtenNames(entry),
  writePolicy: adoptedPolicy(entry.writePolicy, entry.writable === true),
  account: textOf(entry, "account", textOf(entry, "id")),
  ...(typeof entry.subject === "string" ? { accountId: entry.subject } : {}),
});
