/*
 * What Household itself still knows of the Slack connector's connections now that it is a plugin
 * (src/plugins/slack-connector): the shape of an entry in the list Household 0.21 and older keep, so start-time
 * re-adoption (p4-design.md §7.3) and the plugin's `ctx.kv.set` guard (§2.3) read it, and fail-close it, as for every
 * kind with such a list.
 */
import { adoptedPolicy } from "./connector-write-policy";
import { textOf, writtenNames } from "./connector-entries";
import type { AdoptedBinding, FailClosedShape } from "./connector-lists";

/** A Slack connector connection's entry in Household 0.21's list, as every writer leaves it from 0.22 on (§7.2). */
export const SLACK_FAIL_CLOSED: FailClosedShape = { fields: { writePolicy: "disabled", allowWrite: false }, types: {
  id: "string", house: "string", teamId: "string", team: "string", userId: "string", user: "string", scopes: "strings", connectedAt: "string", needsReconnect: "boolean", token: "string",
} };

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
