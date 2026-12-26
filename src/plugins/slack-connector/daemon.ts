import type { Contributions, Described, DescribedConnector, PluginContext, PluginLib } from "../../plugin-api/index.ts";
import { SERVICE, slackConnector } from "./connector.ts";
import { slackOperations } from "./operations.ts";

/*
 * The Slack connector, a bundled plugin (p4-design.md §3, P4.8), on by default: bots search and read Slack as a user the
 * owner connects (and post as them, with the owner's OK). Not the Slack messenger (the `slack` plugin, a chat channel):
 * this one holds users' tokens, that one a Slack app's, and either runs without the other (D12).
 *
 * `describe` says what it is: its one connector kind (`slack`), connected by a sign-in through Household's Slack app
 * whose address the owner pastes back (a paste flow: it works when Household runs on a server too) or by a user token of
 * the owner's own app (a form), its operations with their schemas and which of them change the account, and each
 * change's approval (its content, the owner's card, the request it sends: the same code as before it was a plugin, so
 * what waited for approval then carries over). `activate` gives the kind: its connections in Household's records as they
 * always were (`house.connectors.slack.v1`, granted to it), and its calls to Slack through `ctx.net` only. Everything
 * around them (which bots use an account and how, the bots' tools, the owner's cards, budgets) is Household's.
 */

/** What Household's tools add about Slack (its own words around them are Household's). */
const NOTES = "Slack as the connected user: messages, files, conversations, threads, users, user groups and reactions. Queries take Slack's search syntax (in:, from:, before:, after:); follow response_metadata.next_cursor or paging. A change needs its scope on the account (an account connected read only has none). files.download saves into your inbox and returns its path relative to your home (inspect it with your own tools); files.upload reads a path relative to your ~/.household/outbox, up to 50 MiB, and shares it only with channel_id. Never retry an uncertain post or upload: read the conversation first.";

export function describe(lib: PluginLib): Described {
  const { SLACK_OPERATIONS, SLACK_APPROVAL_OPERATIONS } = slackOperations(lib);
  const connector: DescribedConnector = {
    kind: "slack",
    label: "Slack",
    connect: [
      { kind: "paste", label: "Sign in with Slack", reconnect: true },
      {
        kind: "form", label: "Use a user token of your own Slack app", reconnect: true,
        fields: [{ key: "token", label: "User OAuth token", hint: "xoxp-…, from your own Slack app's OAuth & Permissions page, with the user token scopes the docs list and token rotation off.", type: "string", secret: true, maxLength: 4096 }],
      },
    ],
    operations: Object.entries(SLACK_OPERATIONS).map(([id, op]) => ({ id, access: op.write ? "write" : "read", service: SERVICE, description: op.description, params: op.schema, ...(id === "files.download" ? { files: "download" as const } : id === "files.upload" ? { files: "upload" as const } : {}) })),
    approvals: [...SLACK_APPROVAL_OPERATIONS],
    // As before it was a plugin: a request a second, in bursts of ten (now per bot, as every kind's).
    callsPerMinute: 60,
    // Slack's answers are read up to 512 KiB, as before; as JSON again they are no larger.
    maxResultBytes: 520 * 1024,
    notes: NOTES,
  };
  return { connectors: [connector] };
}

export function activate(ctx: PluginContext): Contributions {
  return { connectors: [slackConnector(ctx)] };
}
