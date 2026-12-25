import { checkSlackTokens, resolveSlackDm, slackTokenCheck, slackAppTokenCheck, SlackWebApi } from "../channel-adapters/slack";
import { channelField, issueField, type ChannelConfig, type ChannelKinds, type ChannelKindSpec, type FieldCheck, type WatchChats } from "../core/channels";
import { HouseholdError } from "../core/errors";
import { redactValues, sanitizeDescription } from "../core/redact";
import type { House, Household } from "../core/household";
import { fieldIssueMessage, UNKNOWN_FIELD, type ConfigIssue } from "../core/workspace-problems";
import { ConfigInvalid } from "../infra/config-schema";
import type { AlsoChannel } from "../infra/config-store";
import { channelBotKey, inboxBotKey, knownChannelKinds, knownPlatforms, type KnownBots, type Platforms } from "./kinds";

/** What checks each kind's fields that have a check: by kind, then by field key. */
export type ChannelChecks = ReadonlyMap<string, ReadonlyMap<string, FieldCheck>>;

/**
 * The FieldChecks of core's kinds' fields, from their adapter packages: Slack's tokens (its Web API at `slackApi`, the
 * real one when absent). A plugin's kinds' checks come with what it describes and gives (`ChannelRegistry`). Make one
 * per process: a check remembers what it learnt of the tokens it saw.
 */
export function channelChecks(slackApi?: string): ChannelChecks {
  return new Map([["slack-private", new Map([["token", slackTokenCheck(slackApi)], ["appToken", slackAppTokenCheck]])]]);
}

/**
 * How core's kinds whose chat can be picked (`ChannelKindSpec.pickChat`) watch the chats a bot not yet run by any channel
 * sees, by kind: none of core's now (a plugin's kinds list theirs through their setup's `watchChats`).
 */
export function chatWatchers(): ReadonlyMap<string, WatchChats> {
  return new Map();
}

/** One line of what the messengers say of the configured bots: whether the bot works, where it is, never a token. */
export interface BotFinding {
  ok: boolean;
  text: string;
}

/**
 * What setting up and checking a core messenger's bot asks of it, beyond the fields' checks: a member's DM with a Slack
 * app, and the configured bots' health. A plugin's messenger has its setup (`Contributions.messenger.setup`).
 */
export interface MessengerSetup {
  /** The DM of workspace member `member` with the bot: the channel's chat, its owner's id and a link to it. */
  memberDm: (token: string, member: string) => Promise<{ chat: string; owner: string; url: string }>;
  /** `house doctor`'s look at the bots of `houses`, each asked of its messenger: one line per bot, in order. */
  checkBots: (houses: House[]) => Promise<BotFinding[]>;
  /** How core's kinds whose chat is picked watch a bot no channel runs, by kind (`chatWatchers`). */
  chatWatchers: ReadonlyMap<string, WatchChats>;
}

/** Core's messengers' setup, from their adapter packages: Slack's Web API at `slackApi` (the real one when absent). */
export function messengerSetup(slackApi?: string): MessengerSetup {
  return {
    memberDm: (token, member) => resolveSlackDm(token, member, new SlackWebApi(token, slackApi)),
    checkBots: (houses) => slackApps(houses, slackApi),
    chatWatchers: chatWatchers(),
  };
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

/** The most a plugin's words for one of its kinds' secret fields may be, as they are shown. */
const SHOWN_MAX = 100;

/**
 * How the channel's fields that have a check are shown (its bot's @username), by key, from memory; null for a value that
 * is not such. A check that throws shows null (a plugin's: the host has made it degraded already): one field never takes
 * the workspace's view down. A plugin kind's secret field (`kinds`: what it is, core's or a plugin's) shows nothing of its
 * check, but one its service issues (`issued`: a bot's token, whose check says its bot's name): what the plugin says of
 * that is shown redacted of the value, one plain short line; core's say their bot's name.
 */
export function fieldsShown(checks: ChannelChecks, channel: ChannelConfig, kinds: ChannelKinds = knownChannelKinds()): Record<string, string | null> {
  const core = knownChannelKinds().has(channel.kind);
  const spec = kinds.get(channel.kind);
  return Object.fromEntries(
    [...(checks.get(channel.kind) ?? new Map<string, FieldCheck>())].map(([key, check]) => {
      const value = channelField(channel, key);
      const field = (spec?.fields ?? []).find((each) => each.key === key);
      const secret = field?.secret === true || spec?.chat.key === key && spec.chat.secret === true;
      if (typeof value !== "string" || (secret && !core && field?.issued !== true)) return [key, null];
      let shown: string | null;
      try { shown = check.describe(value); } catch { return [key, null]; }
      if (core || !secret || typeof shown !== "string") return [key, typeof shown === "string" || shown === null ? shown : null];
      // A plugin's words of a secret it holds: never the secret, whatever they say.
      const line = sanitizeDescription(redactValues(shown, [value]), SHOWN_MAX);
      return [key, line && !line.includes("[redacted]") ? line : null];
    }),
  );
}
