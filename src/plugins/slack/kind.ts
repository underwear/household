import { createHash } from "node:crypto";
import type { ChannelKindSpec, DescribedKind, FieldCheck, PlatformSpec, PluginLib } from "../../plugin-api/index.ts";
import { isSlackError, SlackWebApi } from "./api.ts";
import type { SlackRuntime } from "./runtime.ts";

export const isSlackOwner = (id: string) => /^T[A-Z0-9]+:[UW][A-Z0-9]+$/.test(id);
export const isSlackChat = (id: string) => /^T[A-Z0-9]+:D[A-Z0-9]+$/.test(id);
export const isSlackBotToken = (token: string) => /^xoxb-[A-Za-z0-9-]{20,}$/.test(token);
export const isSlackAppToken = (token: string) => /^xapp-[A-Za-z0-9-]{20,}$/.test(token);

/** Slack's people: a member of one Slack workspace, `T…:U…` (identity is scoped to that workspace). */
export const slack: PlatformSpec = {
  platform: "slack", label: "Slack",
  icon: { viewBox: "0 0 24 24", d: "M8 2a2 2 0 0 1 2 2v6H4a2 2 0 0 1 0-4h2V4a2 2 0 0 1 2-2zm14 6a2 2 0 0 1-2 2h-6V4a2 2 0 0 1 4 0v2h2a2 2 0 0 1 2 2zM16 22a2 2 0 0 1-2-2v-6h6a2 2 0 0 1 0 4h-2v2a2 2 0 0 1-2 2zM2 16a2 2 0 0 1 2-2h6v6a2 2 0 0 1-4 0v-2H4a2 2 0 0 1-2-2z" },
  ownerId: { label: "Slack workspace:user", placeholder: "T0123456789:U0123456789", hint: "Workspace ID and member ID, separated by a colon. Identity is scoped to this workspace." },
  valid: isSlackOwner,
};

/** `slack-private`: the owner's DM with the workspace's Slack app (Socket Mode: no public server). */
export const slackPrivate: ChannelKindSpec = {
  kind: "slack-private", platform: "slack", audience: "private", label: "Slack Bot DM",
  description: "Talk to the default bot directly in Messages. Other placed bots, sideworkers and scouts use separate threads.",
  chat: { key: "chat", label: "Workspace:DM", placeholder: "T0123456789:D0123456789", mono: true, hint: "The admin connects your bot DM automatically from your Slack member ID." },
  fields: [
    { key: "token", label: "Bot token", placeholder: "xoxb-…", mono: true, wide: true, secret: true, issued: true, hint: "OAuth & Permissions → Bot User OAuth Token. Kept on the host." },
    { key: "appToken", label: "Socket Mode app token", placeholder: "xapp-…", mono: true, wide: true, secret: true, issued: true, hint: "Basic Information → App-Level Tokens, with connections:write. No public server needed." },
  ],
  replyFormat: { name: "slack-mrkdwn", instructions: "Use Slack mrkdwn: *bold*, _italic_, ~strike~, `code`, triple-backtick code blocks, <https://example.com|label> links, and > quotes. Escape literal &, < and > as &amp;, &lt; and &gt;. Use short paragraphs and lists, not Markdown tables. Do not use @here/@channel mentions. Buttons and file captions are plain text." },
};

export interface SlackIdentity { team_id: string; user_id: string; bot_id?: string; user?: string; }

/** A bot token's shape refused, said the same by both checks. */
const NOT_A_BOT_TOKEN = "Expected a Slack bot token (xoxb-…).";

/**
 * Whose a bot token is from the token alone, for what reads the config with no daemon running the plugin: the token
 * itself, as a digest (the same token, the same bot); never the token. The daemon asks Slack instead (`slackTokenCheck`).
 */
const tokenIdentity = (value: string) => `token:${createHash("sha256").update(value).digest("hex").slice(0, 32)}`;

/**
 * A bot token's check as `describe` gives it (static: no network): its shape only. The daemon's activation asks Slack
 * whose bot it is (`slackTokenCheck`).
 */
export function staticBotTokenCheck(lib: PluginLib): FieldCheck {
  return {
    async accept(raw) {
      const value = raw.trim();
      if (!isSlackBotToken(value)) throw lib.userError(NOT_A_BOT_TOKEN);
      return { value, identity: tokenIdentity(value), shown: "Slack bot" };
    },
    identityOf: (value) => (isSlackBotToken(value) ? tokenIdentity(value) : undefined),
    describe: (value) => (isSlackBotToken(value) ? "Slack bot" : null),
  };
}

/**
 * A bot token given in a form, asked of Slack (`auth.test`): it must be a workspace bot's. Whose it is: `T…:B…`, its
 * workspace and bot; what it is, its bot's @name, from memory (by token, while this activation lives).
 */
export function slackTokenCheck(runtime: Pick<SlackRuntime, "lib" | "transport">, apiBase?: string): FieldCheck {
  const { lib } = runtime;
  const known = new Map<string, SlackIdentity>();
  const ask = (value: string) => new SlackWebApi(value, runtime, apiBase).call<SlackIdentity>("auth.test");
  return {
    async accept(raw) {
      const value = raw.trim();
      if (!isSlackBotToken(value)) throw lib.userError(NOT_A_BOT_TOKEN);
      const identity = await ask(value);
      if (!identity.bot_id || !/^T[A-Z0-9]+$/.test(identity.team_id)) throw lib.userError("This must be a workspace bot token.");
      known.set(value, identity);
      return { value, identity: `${identity.team_id}:${identity.bot_id}`, shown: `@${identity.user ?? "Household"}` };
    },
    async identify(value) {
      if (!isSlackBotToken(value)) return undefined;
      let me = known.get(value);
      try { me ??= await ask(value); }
      catch (error) {
        if (isSlackError(error) && ["invalid_auth", "token_revoked", "account_inactive"].includes(error.code)) return undefined;
        throw error;
      }
      if (!me.bot_id) return undefined;
      known.set(value, me);
      return `${me.team_id}:${me.bot_id}`;
    },
    identityOf: value => { const me = known.get(value); return me ? `${me.team_id}:${me.bot_id}` : undefined; },
    describe: value => isSlackBotToken(value) ? `@${known.get(value)?.user ?? "Slack bot"}` : null,
  };
}

/** A Socket Mode app token's check (its shape: Slack is asked when the socket connects). Whose it is: its app. */
export function slackAppTokenCheck(lib: PluginLib): FieldCheck {
  return {
    async accept(raw) {
      const value = raw.trim();
      if (!isSlackAppToken(value)) throw lib.userError("Expected a Slack app-level token (xapp-…) with connections:write.");
      return { value, identity: value.split("-").slice(0, 3).join("-"), shown: "Socket Mode" };
    },
    identityOf: () => undefined,
    describe: value => isSlackAppToken(value) ? "Socket Mode" : null,
  };
}

/**
 * The kind with its fields' schema in household.yaml (made with `lib.z` and core's field rules), and its tokens' checks as
 * `describe` gives them (their shape: the daemon's activation asks Slack). No doctor's look: its tokens are secrets, so
 * nothing the config alone says of them is worth a warning (Slack's answer is the channel's problem in the daemon).
 */
export function describedKinds(lib: PluginLib): DescribedKind[] {
  const z = lib.z;
  // Whether each token is one is the checks' (the daemon's, a form's).
  const schema = z.strictObject({
    token: lib.fields.credential("a bot token"),
    chat: z.string().regex(/^T[A-Z0-9]+:D[A-Z0-9]+$/, "Slack private address must be T…:D… (workspace:DM)"),
    appToken: lib.fields.credential("a Socket Mode app token"),
  });
  return [{ spec: slackPrivate, schema, checks: { token: staticBotTokenCheck(lib), appToken: slackAppTokenCheck(lib) } }];
}
