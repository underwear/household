import { checkSlackTokens, resolveSlackDm, slackTokenCheck, slackAppTokenCheck, SlackWebApi } from "../channel-adapters/slack";
import { checkBotToken, checkGroup, getMe, telegramBotToken, watchChats, watchSetup } from "../channel-adapters/telegram";
import { channelField, channelName, issueField, type ChannelConfig, type ChannelKinds, type ChannelKindSpec, type FieldCheck, type WatchChats } from "../core/channels";
import { HouseholdError } from "../core/errors";
import type { House, Household } from "../core/household";
import type { FoundGroup, WatchBot } from "../core/onboarding";
import { fieldIssueMessage, UNKNOWN_FIELD, type ConfigIssue } from "../core/workspace-problems";
import { ConfigInvalid } from "../infra/config-schema";
import type { AlsoChannel } from "../infra/config-store";
import { channelBotKey, inboxBotKey, knownChannelKinds, knownPlatforms, type KnownBots, type Platforms } from "./kinds";

/** What checks each kind's fields that have a check: by kind, then by field key. */
export type ChannelChecks = ReadonlyMap<string, ReadonlyMap<string, FieldCheck>>;

/**
 * The FieldChecks of the kinds' fields, from their adapter packages: one bot token check for every Telegram kind
 * (it asks the Bot API at `telegramApi`, the real one when absent; Slack's Web API at `slackApi`, likewise). Make
 * one per process: it remembers what it learnt of the tokens it saw (a bot's @username).
 */
export function channelChecks(telegramApi?: string, slackApi?: string): ChannelChecks {
  const botToken = telegramBotToken(telegramApi);
  return new Map([["telegram-dm", new Map([["token", telegramBotToken(telegramApi, Date.now, false)]])], ["telegram-private", new Map([["token", botToken]])], ["telegram-group", new Map([["token", telegramBotToken(telegramApi, Date.now, false)]])], ["telegram-plain-group", new Map([["token", telegramBotToken(telegramApi, Date.now, false)]])], ["slack-private", new Map([["token", slackTokenCheck(slackApi)], ["appToken", slackAppTokenCheck]])]]);
}

/**
 * How each kind whose chat can be picked (`ChannelKindSpec.pickChat`) watches the chats a bot not yet run by any
 * channel sees, by kind: Telegram's groups from getUpdates at `telegramApi` (the real Bot API when absent).
 */
export function chatWatchers(telegramApi?: string): ReadonlyMap<string, WatchChats> {
  const telegram = watchChats(telegramApi);
  return new Map([["telegram-group", telegram], ["telegram-plain-group", telegram]]);
}

/** One line of what the messengers say of the configured bots: whether the bot works, where it is, never a token. */
export interface BotFinding {
  ok: boolean;
  text: string;
}

/**
 * What setting up and checking a messenger's bot asks of the messenger, beyond the fields' checks: a new bot's
 * first contact (owner and group), its name, a member's DM with it, and the configured bots' health.
 */
export interface MessengerSetup {
  watch: WatchBot;
  /** What a group the bot is in still needs. */
  checkGroup: (token: string, chat: string) => Promise<FoundGroup>;
  /** The bot's @username, as its messenger tells it (within `timeoutMs`, ten seconds when absent). */
  botName: (token: string, timeoutMs?: number) => Promise<string>;
  /** The DM of workspace member `member` with the bot: the channel's chat, its owner's id and a link to it. */
  memberDm: (token: string, member: string) => Promise<{ chat: string; owner: string; url: string }>;
  /** `house doctor`'s look at the bots of `houses`, each asked of its messenger: one line per bot, in order. */
  checkBots: (houses: House[]) => Promise<BotFinding[]>;
  /** How the kinds whose chat is picked watch a bot no channel runs, by kind (`chatWatchers`). */
  chatWatchers: ReadonlyMap<string, WatchChats>;
}

/** The messengers' setup, from their adapter packages: the Bot API at `telegramApi` and Slack's Web API at `slackApi` (the real ones when absent). */
export function messengerSetup(telegramApi?: string, slackApi?: string): MessengerSetup {
  return {
    watch: (token, options) => watchSetup(token, { ...options, apiBase: telegramApi }),
    checkGroup: (token, chat) => checkGroup(token, chat, telegramApi),
    botName: async (token, timeoutMs) => `@${(await getMe(token, telegramApi, timeoutMs)).username}`,
    memberDm: (token, member) => resolveSlackDm(token, member, new SlackWebApi(token, slackApi)),
    checkBots: async (houses) => [...await telegramBots(houses, telegramApi), ...await slackApps(houses, slackApi)],
    chatWatchers: chatWatchers(telegramApi),
  };
}

/**
 * Each Telegram bot once, where it is first configured (a bot may run several channels): its token with Telegram.
 * It needs threads when it runs a threaded private chat.
 */
async function telegramBots(houses: House[], telegramApi: string | undefined): Promise<BotFinding[]> {
  const bots = new Map<string, string>();
  for (const house of houses) {
    for (const channel of house.channels) if (!channel.unavailable && (channel.kind === "telegram-private" || channel.kind === "telegram-dm" || channel.kind === "telegram-group" || channel.kind === "telegram-plain-group") && !bots.has(channel.token)) bots.set(channel.token, `workspace ${house.name}, channel ${channelName(knownChannelKinds(), channel)}`);
  }
  const findings: BotFinding[] = [];
  for (const [token, where] of bots) {
    const threads = houses.some(house => house.channels.some(channel => channel.kind === "telegram-private" && channel.token === token));
    const { ok, text } = await checkBotToken(token, telegramApi, threads);
    findings.push({ ok, text: `bot of ${where}: ${text}` });
  }
  return findings;
}

/** Each Slack DM channel: its app's two tokens, and the DM, with Slack. */
async function slackApps(houses: House[], slackApi: string | undefined): Promise<BotFinding[]> {
  const findings: BotFinding[] = [];
  for (const house of houses) for (const channel of house.channels) {
    if (channel.kind !== "slack-private" || channel.unavailable) continue;
    const appToken = channel.fields?.appToken;
    const { ok, text } = await checkSlackTokens(channel.token, typeof appToken === "string" ? appToken : undefined, channel.chat, slackApi);
    findings.push({ ok, text: `workspace ${house.name}, Slack channel ${channel.name ?? channel.chat}: ${text}` });
  }
  return findings;
}

/** What an owner is told who adds (or edits) a channel of a built-in kind: every workspace has its one already. */
export const builtinRefusal = (label: string) => `${label} is built in: every workspace has it, and it is not added or changed as a channel`;


/**
 * A channel's own fields as a form gives them (`chat`: the channel's, when it is edited), checked: a value of a
 * field with a check is accepted by it (it throws what is wrong; one the channel has already is not asked about
 * again) and kept as it says (trimmed); an empty one is refused. One bot, one house: a token of a bot another
 * house's channel runs, of any kind of the same messenger, is refused, and so is a bot an inbox reads. The house's other
 * channels on the same bot with another token, of any kind, take the new one too (`also`), so the bot runs on one
 * token. The config's own check (`botKeyProblems`, under its write lock) holds the same rule for what is written.
 * Each of those is named by its id as `household` has it (`ref`: the store's `channelRef`), taken before any check
 * waits on a service: one changed meanwhile (its token replaced) is stale under the write lock, and the edit refused.
 * Bots are told apart by `kinds` and `platforms` (core's unless given): a running Household's, the plugins' on with them.
 */
export async function checkFields(
  kinds: ChannelKinds,
  checks: ChannelChecks,
  kind: string,
  given: Record<string, string>,
  { household, house, chat, ref, platforms = knownPlatforms() }: { household: Household; house: string; chat?: string; ref: (household: Household, house: string, index: number) => string; platforms?: Platforms },
): Promise<{ own: Record<string, string>; also: AlsoChannel[] }> {
  const own: Record<string, string> = { ...given };
  // Bots told apart by the kinds and platforms known now (a plugin's, while it is on: its `botOf`, wrapped).
  const known: KnownBots = { kinds: () => kinds, platforms: () => platforms };
  const also: AlsoChannel[] = [];
  const spec = kinds.get(kind);
  if (spec?.builtin) throw new HouseholdError(builtinRefusal(spec.label));
  const current = household.houses.find((each) => each.name === house)?.channels.find((channel) => channel.chat === chat);
  // Every channel's id as read now, before any check waits on its service.
  const ids = new Map(household.houses.map((each) => [each.name, each.channels.map((_, index) => ref(household, each.name, index))]));
  for (const [key, raw] of Object.entries(given)) {
    const check = checks.get(kind)?.get(key);
    if (!check) continue;
    const value = raw.trim();
    if (!value) throw new HouseholdError(`${spec?.fields.find((field) => field.key === key)?.label ?? key} is required`);
    if (current && channelField(current, key) === value) {
      own[key] = value;
      continue;
    }
    const accepted = await check.accept(value);
    own[key] = accepted.value;
    // The bot it names, as every kind of its messenger and the inboxes tell it: one bot, one reader, one workspace.
    const bot = key === "token" ? channelBotKey(known, kind, accepted.value) : undefined;
    for (const other of household.houses) {
      for (const inbox of other.inboxes ?? []) {
        if (bot !== undefined && inboxBotKey(inbox.source) === bot) throw new HouseholdError(`${accepted.shown} is the bot workspace ${other.name}'s inbox ${inbox.name} reads, and an inbox's bot serves only it: use another bot`);
      }
      for (const [index, channel] of other.channels.entries()) {
        // One this build cannot read runs no bot: what its fields hold is not weighed.
        if (channel.unavailable) continue;
        const theirs = channelField(channel, key);
        if (typeof theirs !== "string") continue;
        // Of its own kind by the kind's check; of another kind of the same messenger by the bot both name (a DM's bot in a group).
        const same = channel.kind === kind ? (check.identityOf(theirs) ?? await check.identify?.(theirs)) === accepted.identity : bot !== undefined && channelBotKey(known, channel.kind, theirs) === bot;
        if (!same) continue;
        if (other.name !== house) throw new HouseholdError(`${accepted.shown} is workspace ${other.name}'s bot, and a bot serves one workspace`);
        if (channel.chat !== chat && theirs !== accepted.value) also.push({ id: ids.get(other.name)![index]!, chat: channel.chat, fields: { [key]: accepted.value } });
      }
    }
  }
  return { own, also };
}

/**
 * What the config refuses of the fields a form gave a channel of workspace `house` (a `ConfigInvalid` of its kind's
 * schema, every issue at one of its channels), as the form's own words: each field by its label (`spec`'s), and what is
 * wrong with it, never its value. Anything else is left as it is (the error given back).
 */
export function fieldRefusal(spec: Pick<ChannelKindSpec, "chat" | "fields"> | undefined, house: string, error: unknown): unknown {
  const ofChannel = ({ path }: ConfigIssue) => path.length >= 4 && path[0] === "houses" && path[1] === house && path[2] === "channels" && typeof path[3] === "number";
  if (!(error instanceof ConfigInvalid) || error.list.length === 0 || !error.list.every(ofChannel)) return error;
  const said = error.list.map((issue) => {
    const key = issueField(issue);
    const message = fieldIssueMessage(issue);
    // Of the channel as a whole: a field its kind doesn't have is the file's to lose; anything else is said as it is.
    if (key === undefined) return message === UNKNOWN_FIELD ? `The channel has ${message}: remove it in household.yaml` : message;
    const label = key === spec?.chat.key ? spec.chat.label : spec?.fields.find((field) => field.key === key)?.label ?? key;
    return message === "required" ? `${label} is required` : `${label}: ${message}`;
  });
  return new HouseholdError([...new Set(said)].join("\n"));
}

/**
 * How the channel's fields that have a check are shown (its bot's @username), by key, from memory; null for a value that
 * is not such. A check that throws shows null (a plugin's: the host has made it degraded already): one field never takes
 * the workspace's view down. A plugin kind's secret field shows nothing of its check (`kinds`: what it is, core's or a
 * plugin's): what the plugin would say of it could repeat the secret; core's say their bot's name.
 */
export function fieldsShown(checks: ChannelChecks, channel: ChannelConfig, kinds: ChannelKinds = knownChannelKinds()): Record<string, string | null> {
  const core = knownChannelKinds().has(channel.kind);
  const spec = kinds.get(channel.kind);
  return Object.fromEntries(
    [...(checks.get(channel.kind) ?? new Map<string, FieldCheck>())].map(([key, check]) => {
      const value = channelField(channel, key);
      const secret = (spec?.fields ?? []).some((field) => field.key === key && field.secret) || spec?.chat.key === key && spec.chat.secret === true;
      if (typeof value !== "string" || (secret && !core)) return [key, null];
      try { return [key, check.describe(value)]; } catch { return [key, null]; }
    }),
  );
}
