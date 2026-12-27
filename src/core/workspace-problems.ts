import { botFindings, channelFindings, channelKey, type ChannelConfig, type ChannelKinds } from "./channels";
import type { House } from "./household";
import { blueprintCapabilities, blueprintNetwork, routineBlocker, scoutProblems } from "./scouts";
import { nestingIn } from "./volumes";

/** One thing wrong in household.yaml, and where: the path into the document (`[]`: the config as a whole). */
export interface ConfigIssue {
  path: PropertyKey[];
  message: string;
}

/**
 * One thing in a workspace's config as written that keeps that workspace from applying, though the config reads: what
 * pauses it (the daemon), and what an edit through Household that adds it is refused with.
 * - `issue`: what the owner is told as an edit is refused: today's words of the config check, with what they name, and
 *   where (a capability's or a scout's by its index in its house's list, so a draft's dry run tells its bot only its
 *   own; the rest at the config's root).
 * - `reason`: what pausing the workspace says: by the thing's place in its list, in this build's words, never a value
 *   of the config (a value typed wrong may be anything, a secret pasted in the wrong field too): these lines reach
 *   logs and warnings as they are.
 * - `fields`: a channel's own fields its kind refuses (`ChannelKindSpec.schema`), said as a schema says them, with where.
 * - `key`: the same problem before and after an edit has the same key: named by what it is about (a channel by its
 *   kind and chat), never by its place in a list, so an edit that removes an earlier channel adds no problem.
 * - `channel`: the index of the channel it is about, in its house's list.
 * - `shared`: a bot two workspaces' channels give: `house` is the later one in the file; this is the earlier one's
 *   channel and what pausing it would say. Which of the two pauses is the daemon's to say (the one not running the bot).
 */
export interface WorkspaceProblem {
  house: string;
  issue: ConfigIssue;
  reason: string;
  key: string;
  fields?: true;
  channel?: number;
  shared?: { house: string; channel: number; reason: string };
}

/**
 * How messenger bots are told apart now (a running Household's registry: the plugins' on), for the one rule that a bot
 * an inbox reads has no other reader. Each answers `<platform>:<bot>`, or undefined when it cannot tell (a kind of no
 * plugin on: one that reads nothing now is weighed against nothing).
 */
export interface MessengerBots {
  /** The bot a channel runs (one this build cannot read: the bot it would hold, if its messenger tells it then). */
  channel(channel: ChannelConfig): string | undefined;
  /** The bot an inbox source reads itself, with its platform's label ("Telegram"), when its kind reads one. */
  inbox(source: { kind: string } & Record<string, unknown>): { bot: string; label: string } | undefined;
}

/**
 * Messenger bots have one update queue each, across workspaces and rotated tokens: an inbox on a bot a channel or an
 * earlier inbox reads, one each (the inbox's house, and the bot): as the owner is told it (`message`) and as it pauses
 * that house (`reason`: by the inbox's place, no value of the config). Bots told apart by `bots` (the registry's, with
 * what it keeps telling of a messenger's bots while their plugin is off).
 */
export function inboxBotFindings(houses: House[], bots: MessengerBots): { house: string; bot: string; message: string; reason: string }[] {
  const used = new Set<string>();
  for (const house of houses) for (const channel of house.channels) {
    const bot = bots.channel(channel);
    if (bot !== undefined) used.add(bot);
  }
  const found: { house: string; bot: string; message: string; reason: string }[] = [];
  for (const house of houses) for (const [index, inbox] of (house.inboxes ?? []).entries()) {
    const read = bots.inbox(inbox.source as { kind: string } & Record<string, unknown>);
    if (!read) continue;
    if (used.has(read.bot)) found.push({ house: house.name, bot: read.bot, message: `Inbox '${house.name}/${inbox.name}': ${read.label} bot is already used by a channel or another inbox. Use a dedicated bot.`, reason: `inbox ${index + 1} reads a bot a channel or another inbox already reads` });
    used.add(read.bot);
  }
  return found;
}

/**
 * What keeps each workspace of `houses` from applying, in the config check's order: its channels' own fields its kind
 * refuses, then its channels, the bots two workspaces' channels share, the inboxes on a bot already read (told apart by
 * `bots`; none: not weighed), then by workspace its volumes, capabilities and scout blueprints, then its secrets that
 * share an environment variable. A problem between two workspaces is the later one's (a bot), or each one's (volumes
 * nested across workspaces). Not what the config's shape refuses (the schema's: then it does not read at all), and not
 * a channel of a kind this build does not know (that channel is unavailable, its workspace runs). `kinds`: the channel
 * kinds the config was read with.
 */
export function workspaceProblems(houses: House[], kinds: ChannelKinds, bots?: MessengerBots): WorkspaceProblem[] {
  const problems: WorkspaceProblem[] = [];
  /** A channel's problem: keyed by the channel's kind and chat, and by what is said of it past its place. */
  const ofChannel = (house: House, index: number, issue: ConfigIssue, reason: string, fields?: true, shared?: WorkspaceProblem["shared"]) => {
    const channel = house.channels[index]!;
    const past = issue.message.replace(/^houses\.[^:]*?channels\[\d+\]/, "");
    problems.push({ house: house.name, issue, reason, key: `${house.name}\0${channelKey(channel)}\0${fields ? JSON.stringify(issue.path.slice(4).map(String)) : ""}\0${past}`, channel: index, ...(fields ? { fields } : {}), ...(shared ? { shared } : {}) });
  };
  for (const house of houses) for (const [index, channel] of house.channels.entries()) {
    if (channel.unavailable?.cause !== "fields") continue;
    for (const issue of channel.unavailable.issues) ofChannel(house, index, issue, `channel ${index + 1}'s settings: ${fieldIssueWords(issue)}`, true);
  }
  for (const house of houses) for (const { channel, message, reason } of channelFindings(house, kinds)) ofChannel(house, channel, { path: [], message }, reason);
  for (const { house, channel, message, reason, first } of botFindings(houses)) ofChannel(houses.find((each) => each.name === house)!, channel, { path: [], message }, reason, undefined, { ...first, reason: `channel ${first.channel + 1} runs on a bot another workspace's channel gives too` });
  // An inbox's by its bot, never its name: a rename (migration 12's) adds no problem.
  for (const { house, bot, message, reason } of bots ? inboxBotFindings(houses, bots) : []) problems.push({ house, issue: { path: [], message }, reason, key: `${house}\0inbox bot\0${bot}` });
  for (const house of houses) {
    const at = (path: PropertyKey[], message: string, reason: string) => { problems.push({ house: house.name, issue: { path, message }, reason, key: `${house.name}\0${message}` }); };
    const volumes = house.volumes ?? [];
    for (const [index, volume] of volumes.entries()) for (const bot of volume.bots) if (!house.pets.some(pet => pet.name === bot))
      at([], `volume '${house.name}/${volume.name}' is for unknown bot '${bot}'`, `volume ${index + 1} is for a bot this workspace doesn't have`);
    for (const [index, volume] of volumes.entries()) {
      const nested = nestingIn(houses, house.name, volume.name, volume.path, volume.access);
      if (nested) at([], `volume '${house.name}/${volume.name}': ${nested}`, nested.startsWith("That folder holds") ? `volume ${index + 1} is read-write, and its folder holds another volume's` : `volume ${index + 1}'s folder is inside a read-write volume's`);
    }
    const capabilities = house.capabilities ?? [];
    for (const [index, capability] of capabilities.entries()) for (const [which, key] of capability.keys.entries()) {
      const secret = (house.secrets ?? []).find(item => item.name === key.secret);
      if (!secret || !secret.onlyForCapabilities?.includes(capability.name))
        at(["houses", house.name, "capabilities", index], `capability '${house.name}/${capability.name}' key '${key.secret}' must be a secret restricted to this capability and workspace`, `capability ${index + 1}'s key ${which + 1} is ${secret ? "a secret not restricted to this capability" : "no secret of this workspace"}`);
    }
    for (const [index, capability] of capabilities.entries()) if (capability.owner && !house.scouts?.some(scout => scout.name === capability.owner))
      at(["houses", house.name, "capabilities", index], `capability '${house.name}/${capability.name}' belongs to unknown scout blueprint '${capability.owner}'`, `capability ${index + 1} belongs to a scout blueprint this workspace doesn't have`);
    for (const [index, scout] of (house.scouts ?? []).entries()) {
      const here = ["houses", house.name, "scouts", index];
      const which = `scout blueprint ${index + 1}`;
      for (const [listed, name] of scout.capabilities.entries()) if (capabilities.find(capability => capability.name === name)?.owner) at(here, `scout '${house.name}/${scout.name}': '${name}' is another blueprint's own capability`, `${which}'s capability ${listed + 1} is another blueprint's own`);
      const own = scoutProblems({ capabilities: blueprintCapabilities(scout, capabilities) }, capabilities, secret => (house.secrets ?? []).find(item => item.name === secret)?.env);
      // `scoutProblems` says the capabilities it lacks first, in the blueprint's order, then the variables put twice.
      const missing = blueprintCapabilities(scout, capabilities).flatMap((name) => capabilities.some(capability => capability.name === name) ? [] : [scout.capabilities.indexOf(name)]);
      for (const problem of own) at(here, `scout '${house.name}/${scout.name}': ${problem}`, problem.startsWith("unknown capability") ? `${which}'s capability ${(missing.shift() ?? -1) + 1} is none this workspace has` : `${which} puts one environment variable in its VM twice, from its capabilities' keys`);
      // Routine skips the owner's Run and Pass: only for a scout that reaches listed hosts alone, so a bot's errand cannot carry its data anywhere.
      for (const bot of scout.routine ?? []) if (!house.pets.some(pet => pet.name === bot)) at(here, `scout '${house.name}/${scout.name}' is routine for unknown bot '${bot}'`, `${which} is routine for a bot this workspace doesn't have`);
      const blocker = scout.routine?.length ? routineBlocker(blueprintNetwork(scout, capabilities)) : undefined;
      if (blocker) at(here, `scout '${house.name}/${scout.name}' cannot be routine: ${blocker[0]!.toLowerCase()}${blocker.slice(1)}. Limit its network to exact hosts first, or remove its routine bots`, `${which} is routine, and its network is not limited to exact hosts`);
    }
  }
  for (const house of houses) {
    const secrets = house.secrets ?? [];
    for (let i = 0; i < secrets.length; i++) {
      const first = secrets[i]!;
      for (const [offset, second] of secrets.slice(i + 1).entries()) {
        if (first.env !== second.env) continue;
        const sharedRecipients = first.onlyForCapabilities === undefined && second.onlyForCapabilities === undefined || !!first.onlyForCapabilities?.some(capability => second.onlyForCapabilities?.includes(capability));
        const message = `secrets '${first.name}' and '${second.name}' use the same environment variable '${first.env}' in workspace '${house.name}'`;
        if (sharedRecipients) problems.push({ house: house.name, issue: { path: [], message }, reason: `secrets ${i + 1} and ${i + offset + 2} use the same environment variable`, key: `${house.name}\0${message}` });
      }
    }
  }
  return problems;
}

/**
 * A channel's field its kind refuses, in this build's words: the field, then what the schema says of it (its words
 * hold no value; a field its kind does not have is said, not named).
 */
export function fieldIssueWords(issue: ConfigIssue): string {
  const field = issue.path.slice(4).map((part, index) => (typeof part === "number" ? `[${part}]` : `${index ? "." : ""}${String(part)}`)).join("");
  const said = fieldIssueMessage(issue);
  return field ? `${field}: ${said}` : said;
}

/** How a field a channel's kind doesn't have is said (`fieldIssueMessage`): never by its name, which may be anything. */
export const UNKNOWN_FIELD = "a field its kind doesn't have";

/** What a channel's kind says of a field it refuses, without the field: a field it doesn't have is said, not named. */
export const fieldIssueMessage = (issue: ConfigIssue): string => (/^Unrecognized keys?:/.test(issue.message) ? UNKNOWN_FIELD : issue.message);

/** What pauses workspace `house`, by `workspaceProblems` of `houses` (the config it is read with): one line each, none when it applies. */
export const workspaceProblemReasons = (houses: House[], house: string, kinds: ChannelKinds, bots?: MessengerBots): string[] =>
  [...new Set(workspaceProblems(houses, kinds, bots).filter((problem) => problem.house === house).map(({ reason }) => reason))];
