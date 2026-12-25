import type { MessengerSetup } from "../../plugin-api/index.ts";
import { SlackWebApi, type SlackApi } from "./api.ts";
import type { SlackIdentity } from "./kind.ts";
import type { SlackRuntime } from "./runtime.ts";

/**
 * The DM of workspace member `member` with the bot of `token`: the channel's chat (`T…:D…`), its owner's id (`T…:U…`)
 * and a link that opens it. Host-only onboarding: resolved again on save, never a browser-supplied owner/DM pair.
 */
export async function resolveSlackDm(runtime: Pick<SlackRuntime, "lib" | "transport">, token: string, member: string, api: SlackApi = new SlackWebApi(token, runtime)) {
  const { lib } = runtime;
  const user = member.trim();
  if (!/^[UW][A-Z0-9]+$/.test(user)) throw lib.userError("Copy your member ID from your Slack profile → More → Copy member ID (starts with U or W).");
  const me = await api.call<SlackIdentity>("auth.test");
  if (!me.bot_id || !/^T[A-Z0-9]+$/.test(me.team_id)) throw lib.userError("Use a workspace bot token.");
  if (user === me.user_id) throw lib.userError("Use your own member ID, not the bot's.");
  const { channel } = await api.call<{ channel?: { id?: string; user?: string; is_im?: boolean } }>("conversations.open", { users: user, return_im: true });
  if (!channel?.id || !/^D[A-Z0-9]+$/.test(channel.id) || channel.user !== user || channel.is_im !== true) throw lib.userError("Slack did not return a personal bot DM for this member.");
  return { chat: `${me.team_id}:${channel.id}`, owner: `${me.team_id}:${user}`, url: `https://app.slack.com/client/${me.team_id}/${channel.id}` };
}

/**
 * Connecting a Slack app (`Contributions.messenger.setup`, served by Household at `/api/plugins/slack/setup/*`, both
 * tokens checked first by their kind's checks): the owner's DM with the app, found from their member ID, and the bot's
 * name. Nothing is watched: Slack says who the owner is from the member ID itself.
 */
export function slackSetup(runtime: Pick<SlackRuntime, "lib" | "transport">): MessengerSetup {
  return {
    resolveChat: (fields, member) => resolveSlackDm(runtime, fields.token ?? "", member),
    botName: async (token) => {
      const me = await new SlackWebApi(token, runtime).call<SlackIdentity>("auth.test");
      return `@${me.user ?? "Household"}`;
    },
  };
}
