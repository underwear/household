import { HouseholdError } from "../../core/errors";
import { SlackWebApi, type SlackApi } from "./api";
import { isSlackAppToken, isSlackBotToken, type SlackIdentity } from "./kind";

/** Host-only onboarding. Re-resolve on save; never trust a browser-supplied owner/DM pair. */
export async function resolveSlackDm(token: string, member: string, api: SlackApi = new SlackWebApi(token)) {
  const user = member.trim();
  if (!/^[UW][A-Z0-9]+$/.test(user)) throw new HouseholdError("Copy your member ID from your Slack profile → More → Copy member ID (starts with U or W).");
  const me = await api.call<SlackIdentity>("auth.test");
  if (!me.bot_id || !/^T[A-Z0-9]+$/.test(me.team_id)) throw new HouseholdError("Use a workspace bot token.");
  if (user === me.user_id) throw new HouseholdError("Use your own member ID, not the bot's.");
  const { channel } = await api.call<{ channel?: { id?: string; user?: string; is_im?: boolean } }>("conversations.open", { users: user, return_im: true });
  if (!channel?.id || !/^D[A-Z0-9]+$/.test(channel.id) || channel.user !== user || channel.is_im !== true) throw new HouseholdError("Slack did not return a personal bot DM for this member.");
  return { chat: `${me.team_id}:${channel.id}`, owner: `${me.team_id}:${user}`, url: `https://app.slack.com/client/${me.team_id}/${channel.id}` };
}

/**
 * A configured Slack channel's tokens asked of Slack, for `house doctor`: a bot token and a Socket Mode app token,
 * the bot of the chat's workspace, and the chat a DM with it (the Web API at `apiBase`, the real one when absent).
 * The text never holds a token.
 */
export async function checkSlackTokens(token: string, appToken: string | undefined, chat: string, apiBase?: string): Promise<{ ok: boolean; text: string }> {
  if (!isSlackBotToken(token) || !appToken || !isSlackAppToken(appToken)) return { ok: false, text: "needs bot and Socket Mode app tokens" };
  try {
    const api = new SlackWebApi(token, apiBase);
    const me = await api.call<{ team_id: string; bot_id?: string }>("auth.test");
    if (!me.bot_id || me.team_id !== chat.split(":")[0]) throw new Error("bot/workspace mismatch");
    const info = await api.call<{ channel?: { is_im?: boolean } }>("conversations.info", { channel: chat.split(":")[1] });
    return { ok: !!info.channel?.is_im, text: info.channel?.is_im ? "bot and private conversation verified; Socket Mode connects at daemon start" : "not a bot DM" };
  } catch { return { ok: false, text: "bot or DM could not be verified; check token, workspace and scopes" }; }
}
