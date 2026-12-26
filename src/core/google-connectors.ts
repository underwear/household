/*
 * What Household itself still knows of Google's connections now that Google is a plugin (src/plugins/google): the shape
 * of an entry in the list Household 0.21 and older keep, so start-time re-adoption (p4-design.md §7.3) and the plugin's
 * `ctx.kv.set` guard (§2.3) read it, and fail-close it, as for every kind with such a list.
 */
import { adoptedPolicy } from "./connector-write-policy";
import { textOf, writtenNames } from "./connector-entries";
import type { AdoptedBinding, FailClosedShape } from "./connector-lists";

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
