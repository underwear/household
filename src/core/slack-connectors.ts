import { z } from "zod";
import { adoptedPolicy, connectorWritePolicySchema, type ConnectorWritePolicy } from "./connector-write-policy";
import { textOf, writtenNames } from "./connector-entries";
import type { AdoptedBinding, FailClosedShape } from "./connector-lists";

export const SLACK_READ_SCOPES = ["search:read", "channels:read", "channels:history", "groups:read", "groups:history", "im:read", "im:history", "mpim:read", "mpim:history", "users:read", "users:read.email", "files:read", "reactions:read", "usergroups:read"] as const;
export const SLACK_WRITE_SCOPES = ["chat:write", "files:write", "reactions:write", "im:write", "mpim:write", "channels:write", "groups:write"] as const;
export const slackConnectSchema = z.strictObject({
  token: z.string().trim().regex(/^xoxp-[A-Za-z0-9-]+$/).max(4096),
  writePolicy: connectorWritePolicySchema.optional(),
  allowWrite: z.boolean().default(false),
  pets: z.array(z.string().min(1).max(64)).max(100),
  /** The connection this token reconnects (Reconnect): its bots bound already stay choosable. */
  connection: z.uuid().optional(),
});
export interface SlackConnectionView {
  writePolicy?: ConnectorWritePolicy;
  id: string;
  teamId: string;
  team: string;
  userId: string;
  user: string;
  scopes: string[];
  pets: string[];
  allowWrite?: boolean;
  connectedAt: string;
  needsReconnect: boolean;
}
export interface SlackConnectorsView { oauthReady: boolean; connections: SlackConnectionView[] }

/** A Slack connector connection's entry in Household 0.21's list, as every writer leaves it from 0.22 on (§7.2). */
export const SLACK_FAIL_CLOSED: FailClosedShape = { fields: { writePolicy: "disabled", allowWrite: false }, types: {
  id: "string", house: "string", teamId: "string", team: "string", userId: "string", user: "string", scopes: "strings", connectedAt: "string", needsReconnect: "boolean", token: "string",
} };

/** Whether a Slack token's scopes let it change anything: what writing needs besides the owner's access. */
export const slackWritable = (scopes: readonly string[]) => SLACK_WRITE_SCOPES.some((scope) => scopes.includes(scope));

/**
 * What an entry an older Household wrote binds, as it resolved it: writing only where it said `allowWrite` (its
 * `writePolicy` then, else full access); read only otherwise, whatever its `writePolicy` says (never wider).
 */
export const slackAdopted = (entry: Readonly<Record<string, unknown>>): AdoptedBinding => ({
  names: writtenNames(entry),
  writePolicy: entry.allowWrite === true ? adoptedPolicy(entry.writePolicy, true) : "disabled",
  account: `${textOf(entry, "team", textOf(entry, "teamId"))} · ${textOf(entry, "user", textOf(entry, "userId"))}`,
  ...(typeof entry.teamId === "string" && typeof entry.userId === "string" ? { accountId: `${entry.teamId}:${entry.userId}` } : {}),
});
