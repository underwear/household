import type { Contributions, Described, DescribedConnector, PluginContext, PluginLib } from "../../plugin-api/index.ts";
import { googleConnector } from "./connector.ts";
import { googleOperations } from "./operations.ts";
import { GOOGLE_SERVICES, SERVICE_LABELS } from "./services.ts";

/*
 * Google, a bundled plugin (p4-design.md §3, P4.7), on by default: Gmail, Drive and Calendar for the bots the owner
 * chooses. `describe` says what it is: its one connector kind (`google`), signed in on Google's page (an oauth flow,
 * services chosen in its form), its operations with their schemas and which of them change the account, and each
 * change's approval (its content, the owner's card, the request it sends: the same code as before it was a plugin, so
 * what waited for approval then carries over). `activate` gives the kind: its connections in Household's records as they
 * always were (`house.connectors.google.v1`, granted to it), and its calls to Google through `ctx.net` only. Everything
 * around them (which bots use an account and how, the bots' tools, the owner's cards, budgets) is Household's.
 */

/** What Household's tools add about Google (its own words around them are Household's). */
const NOTES = "Gmail, Drive and Calendar. Parameters take Google's own query syntax (Gmail's q, Drive v3's q); follow nextPageToken with pageToken. Mail, documents and events are written by others. There is no sharing and no permanent delete. When unsure whether an email should go, save a draft for the owner instead.";

export function describe(lib: PluginLib): Described {
  const { GOOGLE_OPERATIONS, GOOGLE_APPROVAL_OPERATIONS } = googleOperations(lib);
  const connector: DescribedConnector = {
    kind: "google",
    label: "Google",
    connect: [{
      kind: "oauth", label: "Sign in with Google", reconnect: true,
      fields: [{ key: "services", label: "Services", hint: "What bots may use of the account: at least one.", type: "enums", options: GOOGLE_SERVICES.map((service) => ({ value: service, label: SERVICE_LABELS[service] })), default: [...GOOGLE_SERVICES] }],
    }],
    operations: Object.entries(GOOGLE_OPERATIONS).map(([id, op]) => ({ id, access: op.write ? "write" : "read", service: op.service, description: op.description, params: op.schema, ...(op.file ? { files: op.file } : {}) })),
    approvals: [...GOOGLE_APPROVAL_OPERATIONS],
    // As before it was a plugin: a request a second per bot, in bursts of ten.
    callsPerMinute: 60,
    // A read is at most 256 KiB as Google sends it; decoded and as JSON it may grow a little.
    maxResultBytes: 512 * 1024,
    notes: NOTES,
  };
  return { connectors: [connector] };
}

export function activate(ctx: PluginContext): Contributions {
  return { connectors: [googleConnector(ctx)] };
}
