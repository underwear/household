import type { Contributions, Described, DescribedConnector, PluginContext, PluginLib } from "../../plugin-api/index.ts";
import { microsoftConnector, TASKS } from "./connector.ts";
import { microsoftOperations } from "./operations.ts";

/*
 * Microsoft To Do, a bundled plugin (p4-design.md §3, P4.9), on by default: lists, tasks and checklists for the bots the
 * owner chooses. `describe` says what it is: its one connector kind (`microsoft`), signed in with a code the owner enters
 * on Microsoft's page (a device flow), its operations with their schemas and which of them change the account, and each
 * change's approval (its content, the owner's card, the request it sends: the same code as before it was a plugin, so
 * what waited for approval then carries over). `activate` gives the kind: its connections in Household's records as they
 * always were (`house.connectors.microsoft.v1`, granted to it), and its calls to Microsoft through `ctx.net` only.
 * Everything around them (which bots use an account and how, the bots' tools, the owner's cards, budgets) is Household's.
 */

/** What Household's tools add about Microsoft To Do (its own words around them are Household's). */
const NOTES = "Lists, tasks and checklists in Microsoft To Do; not Planner or a My Day view. Follow nextPageToken with pageToken on the same operation and collection. Dates are {dateTime, timeZone}. Never retry a change whose outcome is unknown: read the task or list first. Use ifMatch with a task's ETag to change it only if nobody else did meanwhile.";

export function describe(lib: PluginLib): Described {
  const { MICROSOFT_OPERATIONS, MICROSOFT_APPROVAL_OPERATIONS } = microsoftOperations(lib);
  const connector: DescribedConnector = {
    kind: "microsoft",
    label: "Microsoft To Do",
    connect: [{ kind: "device", label: "Sign in with a code on Microsoft's page", reconnect: true }],
    operations: Object.entries(MICROSOFT_OPERATIONS).map(([id, op]) => ({ id, access: op.write ? "write" : "read", service: TASKS, description: op.description, params: op.schema })),
    approvals: [...MICROSOFT_APPROVAL_OPERATIONS],
    // As before it was a plugin: a request a second per bot, in bursts of ten.
    callsPerMinute: 60,
    // A read is at most 256 KiB as Microsoft sends it; as JSON with its page token it may grow a little.
    maxResultBytes: 512 * 1024,
    notes: NOTES,
  };
  return { connectors: [connector] };
}

export function activate(ctx: PluginContext): Contributions {
  return { connectors: [microsoftConnector(ctx)] };
}
