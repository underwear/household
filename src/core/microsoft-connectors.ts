/*
 * What Household itself still knows of Microsoft To Do's connections now that it is a plugin (src/plugins/microsoft):
 * the shape of an entry in the list Household 0.21 and older keep, so start-time re-adoption (p4-design.md §7.3) and the
 * plugin's `ctx.kv.set` guard (§2.3) read it, and fail-close it, as for every kind with such a list.
 */
import { adoptedPolicy } from "./connector-write-policy";
import { textOf, writtenNames } from "./connector-entries";
import type { AdoptedBinding, FailClosedShape } from "./connector-lists";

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
