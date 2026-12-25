import type { z } from "zod";
import type { SeenChat } from "./channel";
import { markHidden } from "./hidden-text";
import { shownName } from "./names";
import type { House, Pet } from "./household";
import { petTitle } from "./household";
import type { ConfigIssue } from "./workspace-problems";

/*
 * The chats a house is in. Ordinary Telegram DMs and groups without topics share one conversation; threaded DMs and
 * forum groups give pets dedicated topics. Unaddressed messages there go to the default pet. An HTTP endpoint is no
 * chat: a request in, its answer out, for one bot (beta). The web chat is built in (`ChannelKindSpec.builtin`): every
 * workspace has it, and no config lists it. Which kinds there are is the registry's (`ChannelKinds`): a kind is a name,
 * and a messenger brings its own.
 */

/**
 * The owner a channel's caller is when the owner says so as it is added, and who goes with it when it is removed, by
 * its kind (`ChannelKindSpec.callerOwner`): an HTTP endpoint's (whoever holds its token, named by its path). None for a
 * chat, whose people are owners of their own, nor for a kind `kinds` does not have.
 */
export function callerOwner(kinds: ChannelKinds, channel: { kind: string; chat: string }): { platform: string; id: string } | undefined {
  const spec = kinds.get(channel.kind);
  return spec?.callerOwner === "chat" ? { platform: spec.platform, id: channel.chat.trim() } : undefined;
}

/**
 * The platforms people are on, as Household tells them apart, for the kinds `kinds` has, in their order: an owner is a
 * platform's (one id serves every channel of the platform, whatever its kind). A new one (WhatsApp) comes with its
 * messenger's kinds and `PlatformSpec`.
 */
export const kindPlatforms = (kinds: ChannelKinds): string[] => [...new Set([...kinds.values()].map((spec) => spec.platform))];

/**
 * The platforms a config may list owners on, as people are told them: those of the kinds a config lists. A platform
 * of built-in kinds only (the web chat's) has its one owner built in (`PlatformSpec.implicitOwner`).
 */
export const ownerPlatformNames = (kinds: ChannelKinds): string =>
  [...new Set([...kinds.values()].filter((spec) => !spec.builtin).map((spec) => spec.platform))].join(", ");

/** Steps that tell where a field's value comes from; a step's https:// address is a link. */
export interface FieldHelp {
  title: string;
  steps: string[];
}

/** A field a channel kind asks for (a bot token, a chat id, …), as a form shows it: text, for now. */
export interface ChannelKindField {
  key: string;
  label: string;
  placeholder?: string;
  hint?: string;
  /** How to get the value, in steps, behind a fold under the hint (a group's chat id). */
  help?: FieldHelp;
  /** A code-like value (an id, a token): typed character for character. */
  mono?: boolean;
  /** Long (a bot token): on a row of its own in a form. */
  wide?: true;
  /** What a new channel's form starts with (a default the owner may keep). */
  initial?: string;
  /** Never sent back to the browser: a form shows it empty, and an edit that leaves it empty keeps the one there. */
  secret?: true;
  /**
   * A secret its service issues (a bot's token): high-entropy, so its last four characters and a fingerprint may show.
   * Without it a secret is one a person may have typed: it shows only that it is set (unless Household generated it).
   */
  issued?: true;
  /**
   * A secret Household can make for the owner (the admin's Generate, `POST /api/endpoint-token`): one it made shows
   * as made here, one typed only that it is set.
   */
  generated?: true;
}

/**
 * What checks a channel field's value on the server when a form gives it (its kind's adapter package has it): its
 * shape, then with its service; says whose it is (a bot's id: one bot, one house) and what it is (a bot's
 * @username) — never repeating the value in what it says.
 */
export interface FieldCheck {
  /** The value as it is kept (trimmed), whose it is and how to show it; throws a HouseholdError saying what is wrong. */
  accept(value: string): Promise<{ value: string; identity: string; shown: string }>;
  /** Whose a value is (its bot's id), from the value alone; undefined for one that is not such a value. */
  identityOf(value: string): string | undefined;
  /** Some platforms reveal bot identity only through an authenticated API call. */
  identify?(value: string): Promise<string | undefined>;
  /** How to show a value (its bot's @username), from what is known now (never waits); null when it is not such a value. */
  describe(value: string): string | null;
}

/** A glyph as SVG path data, drawn inline by the web UI in the text's colour (monochrome, like the UI's own icons). */
export interface Icon {
  viewBox: string;
  d: string;
}

/**
 * Who may read what is said in a channel, as the pet is told (`channel.audience`): `private`, only an owner (a
 * private chat of an owner); `group`, other people may (K3). From the channel's kind alone.
 */
export type Audience = "private" | "group";

/**
 * A kind of channel as its adapter describes it (as an agent adapter lists its models), the one source of what a
 * kind is: its platform (several kinds may share one: Telegram's private chats and groups), who reads
 * it, its label (also the name of a channel the config names not), a line on it, the field that names the
 * channel (the config's `chat`: given when it is added, never changed; another one is another channel), and its
 * other fields. The fields every channel has (name, pets, default) are not among them.
 */
export interface ReplyFormat {
  name: string;
  instructions: string;
  rich?: { name: string; instructions: string };
}

export const PLAIN_REPLY_FORMAT: ReplyFormat = { name: "plain-text", instructions: "Send plain text without markup." };

export interface ChannelKindSpec {
  /** Adapter-owned contract for the text accepted by Channel.post. */
  replyFormat?: ReplyFormat;
  kind: string;
  platform: string;
  audience: Audience;
  label: string;
  description: string;
  chat: ChannelKindField;
  fields: ChannelKindField[];
  /** The kind can pass what people write in its inbox (Telegram: General) on to the default bot's own place: the `forwardGeneral` switch. */
  forwardsGeneral?: true;
  /** Its channels only answer what they are asked (`Channel.oneWay`): a bot in one is told how its answer gets there. */
  oneWay?: true;
  /**
   * Household's own (the web chat): every workspace has one channel of it, which no config lists and no owner adds or
   * removes. Every agent has its own place there, and nothing else: no inbox, no shared place.
   */
  builtin?: true;
  /**
   * A new channel's chat can be picked from the chats its bot sees (`WatchChats`, or what an open channel of the same
   * bot sees: `Channel.seenChats`), once its token is given, rather than typed.
   */
  pickChat?: true;
  /**
   * What its channels' own fields are in household.yaml: everything of a channel but what every channel has (`kind`,
   * `name`, `note`, `pets`, `default`), its `chat` among them. It reads them as they are written (a chat id YAML keeps
   * as a number, a form's text for a number) into what `ChannelConfig` holds, and refuses an unknown one; its messages
   * are what an owner is told, at their place in the file. None: no config lists a channel of the kind (`builtin`).
   */
  schema?: z.ZodType<Record<string, unknown>>;
  /**
   * Who calls one of its channels may be made an owner as it is added, and goes with it when it is removed: `chat`, the
   * owner of its platform named by the channel's chat (an HTTP endpoint's path: whoever holds its token). None: a chat,
   * whose people are owners of their own (`callerOwner`).
   */
  callerOwner?: "chat";
  /** The most bots one of its channels may list (an HTTP endpoint's request has one answer: one). None: any number. */
  maxBots?: number;
  /**
   * The workspace switch (a feature's name) its channels need: added only where it is on, and opened only while it is
   * (its messenger refuses them otherwise). None: any workspace may have one.
   */
  feature?: string;
  /** Still in beta: the admin marks it so where it is offered. */
  beta?: true;
}

/**
 * Watches what chats bot `token` sees, while no channel runs it (a channel that does is asked instead: two
 * connections would take each other's updates): `seen` gets the chats found so far, newest first, after each read.
 * It reads at most `maxUpdates` updates, until `timeoutMs` or `signal`, and what it read is its own (not handed to a
 * channel made later). Resolves how it ended; throws a HouseholdError (never holding the token) when it cannot read.
 */
export type WatchChats = (token: string, options: { signal: AbortSignal; timeoutMs: number; maxUpdates: number; seen: (chats: SeenChat[]) => void }) => Promise<"timeout" | "full" | "stopped">;

/** How many characters of a seen chat's title are shown (`shownChatTitle`). */
export const CHAT_TITLE_CHARS = 80;

/**
 * A seen chat's title as it may be shown (its members wrote it: untrusted): on one line, each character that hides
 * or reorders text made visible by its code (`markHidden`), and cut to CHAT_TITLE_CHARS characters (never inside such a
 * code), with … when cut. Still text: whoever shows it escapes it as any text.
 */
export function shownChatTitle(title: string): string {
  // A bound on the work first: a title longer than this is cut anyway.
  const marked = markHidden([...title.replace(/[\r\n\t]+/g, " ")].slice(0, CHAT_TITLE_CHARS * 2).join(""));
  const points = [...marked];
  if (points.length <= CHAT_TITLE_CHARS) return marked;
  let cut = points.slice(0, CHAT_TITLE_CHARS - 1).join("");
  const open = cut.lastIndexOf("⟨");
  if (open > cut.lastIndexOf("⟩")) cut = cut.slice(0, open);
  return `${cut.trimEnd()}…`;
}

/** The kinds of channel a build knows, by kind (the app's registry). */
export type ChannelKinds = ReadonlyMap<string, ChannelKindSpec>;

/**
 * How a platform's people are told apart, as its adapter describes it, once per platform: what an owner's id is
 * (for a form) and whether a given one is one (the server's check).
 */
export interface PlatformSpec {
  platform: string;
  label: string;
  /** Its mark, on its channels and owners in the web UI. */
  icon: Icon;
  ownerId: { label: string; placeholder?: string; hint?: string };
  valid: (id: string) => boolean;
  /**
   * The owner every workspace has on this platform, by its id, without any config (the web chat's signed-in admin):
   * an owner only through a built-in channel of the platform, and never one a config may list.
   */
  implicitOwner?: string;
  /**
   * The bot a credential of this platform names, from the value alone (a bot token's id): what tells two channels or
   * inboxes on one bot apart from two bots, so one bot has one reader (`BotReservations`). None: it cannot be told so.
   */
  botOf?: (credential: string) => string | undefined;
}

/** A kind's platform; undefined for a kind the build does not know. */
export const platformOf = (kinds: ChannelKinds, kind: string): string | undefined => kinds.get(kind)?.platform;

/** A kind's audience; `group` for a kind the build does not know (the safer guess). */
export const audienceOf = (kinds: ChannelKinds, kind: string): Audience => kinds.get(kind)?.audience ?? "group";

/**
 * One channel of a house, as configured. `token` is its bot's token (Telegram's, from @BotFather). `chat` is the chat's
 * id in its service (a private chat's is its person's Telegram user id) and also its filter: nothing from a chat
 * not listed is heard. `pets` are placed in it; `default` gets what is addressed to none of them (it must be
 * given with two or more pets; with one, that one is it).
 */
export interface ChannelConfig {
  /** Its kind's name; one this build does not know is kept as written (`unavailable`). */
  kind: string;
  name?: string;
  /** The owner's own words about it («test bot, delete later»): for the web UI only, never told to a pet or a chat. */
  note?: string;
  token: string;
  /** Slack Socket Mode credential; host-only, never included in pet prompts. */
  appToken?: string;
  chat: string;
  pets: string[];
  default?: string;
  /**
   * What people write in the inbox (Telegram: General), which is ignored otherwise, is forwarded into the default
   * bot's own place and goes to that bot (or to the bot it addresses). Only kinds with `forwardsGeneral`.
   */
  forwardGeneral?: boolean;
  /**
   * Its kind's other fields, as its kind's schema read them (`ChannelKindSpec.schema`): what core does not name (an
   * HTTP endpoint's port, the header its token comes in, …), its kind's alone to make sense of. None when it has none.
   */
  fields?: Readonly<Record<string, unknown>>;
  /**
   * Why this build cannot run the channel as household.yaml has it: it stays there as written (its block, its places,
   * its history), and closed. `kind`: its kind is none this build knows (its messenger removed, a config from a newer
   * Household): a warning, its workspace runs. `plugin`: its kind's plugin (`plugin`, its label) failed while reading its
   * fields (its code threw; `ref` in the log): its workspace runs, it opens once the plugin reads them again. `fields`: its kind
   * refuses its own fields (`ChannelKindSpec.schema`): what pauses its workspace (`workspaceProblems`). Its `chat` and
   * `token` are then only what the file holds there, as
   * text (empty when it holds none), and none of its other fields is read. `readable`, of one whose kind refuses some
   * fields: those it took that are no secret (its chat among them), as text, by key: what a form may show to fix the
   * rest; absent when there are none.
   */
  unavailable?: { cause: "kind" } | { cause: "plugin"; plugin: string; ref?: string } | { cause: "fields"; issues: ConfigIssue[]; readable?: Record<string, string> };
}

/** The fields of a channel every kind's schema may read that `ChannelConfig` names itself; the rest are its `fields`. */
const NAMED_FIELDS: ReadonlySet<string> = new Set(["token", "chat", "appToken", "forwardGeneral"]);

/** A channel's own field by its key (a kind's `ChannelKindField.key`), as read: one `ChannelConfig` names, or one of its `fields`. */
export function channelField(channel: ChannelConfig, key: string): unknown {
  switch (key) {
    case "token": return channel.token;
    case "chat": return channel.chat;
    case "appToken": return channel.appToken;
    case "forwardGeneral": return channel.forwardGeneral;
    default: return channel.fields?.[key];
  }
}

/**
 * A channel's secret values, by field key: its token always (what it holds, empty too), and, when set, its app token
 * and every other field its kind marks secret (`ChannelKindField.secret`), wherever the channel keeps it (one of its
 * `fields` too). Of a kind `kinds` does not have: its token and app token.
 */
export function channelSecrets(kinds: ChannelKinds, channel: ChannelConfig): [key: string, value: string][] {
  const keys = new Set(["token", "appToken", ...(kinds.get(channel.kind)?.fields ?? []).filter(({ secret }) => secret).map(({ key }) => key)]);
  return [...keys].flatMap((key): [string, string][] => {
    const value = channelField(channel, key);
    return typeof value === "string" && (key === "token" || value !== "") ? [[key, value]] : [];
  });
}

/**
 * A channel's own fields as its kind's schema read them, split as `ChannelConfig` holds them: those it names, and the
 * rest as `fields`. `token` and `chat` as text (a chat id YAML keeps as a number).
 */
export function splitFields(read: Record<string, unknown>): Pick<ChannelConfig, "token" | "chat" | "appToken" | "forwardGeneral" | "fields"> {
  const rest = Object.fromEntries(Object.entries(read).filter(([key]) => !NAMED_FIELDS.has(key)));
  const text = (value: unknown) => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");
  return {
    token: text(read.token),
    chat: text(read.chat),
    ...(typeof read.appToken === "string" ? { appToken: read.appToken } : {}),
    ...(typeof read.forwardGeneral === "boolean" ? { forwardGeneral: read.forwardGeneral } : {}),
    ...(Object.keys(rest).length ? { fields: rest } : {}),
  };
}

/**
 * The field of a channel's own an issue of its kind's is about (`chat`, `port`; at `path[4]` of a channel's issue: the
 * config's `houses.<name>.channels[i]`); undefined for one about the channel as a whole (a field its kind doesn't have).
 */
export const issueField = (issue: ConfigIssue): string | undefined => (typeof issue.path[4] === "string" ? issue.path[4] : undefined);

/**
 * A channel's kind as it may be shown (a warning, a log line, the admin): as the config writes it when that is a plain
 * name; any other (one this build does not know may be anything) is said, not shown.
 */
export const shownKind = (kind: string) => shownName(kind, "kind");
/** An open channel that does not receive now, by its workspace and place (from 1), its kind as shown, and why. */
export interface ChannelProblem { house: string; channel: number; kind: string; problem: string }
/** What `house status` and `house doctor` say of it. */
export const channelProblemLine = ({ house, channel, kind, problem }: ChannelProblem) => `channel ${channel} of workspace ${house} (${kind}): not receiving: ${problem}`;

/** The channel's name: the config's, or its kind's label. Shown to pets in the header, and in the UI. */
export const channelName = (kinds: ChannelKinds, channel: ChannelConfig) => channel.name ?? kinds.get(channel.kind)?.label ?? shownKind(channel.kind);

/**
 * Names a channel inside Household, in its places' keys: from what it is (kind, chat), never from where it is in
 * the list, what it is called or which token its bot runs on, so reordering, renaming or rotating the token
 * keeps its places, threads and history. One house has one channel per kind and chat.
 */
export const channelKey = ({ kind, chat }: Pick<ChannelConfig, "kind" | "chat">) => `${keyKind(kind)}:${chat}`;

/**
 * A kind as a channel's key has it: as it is, but one no kind this build has could be (a `:` in it, or `%`, or past 64
 * characters: only a channel of a kind it does not know) is written in its own key space, `%` and the kind escaped,
 * so `slack-private:T1` of chat D1 is never the key of slack-private T1:D1.
 */
const keyKind = (kind: string) => (kind.length > 64 || /[:%]/.test(kind) ? `%${encodeURIComponent(kind)}` : kind);

/** The pet that gets what is addressed to no pet of the channel; none for a channel without pets. */
export const defaultPet = (channel: ChannelConfig): string | undefined => channel.default ?? channel.pets[0];

/**
 * A channel's pets and default once `pet` joins it: one joining a channel of one pet makes two, so the default it
 * had (that pet, or the one named) stays; a pet alone needs none.
 */
export function joining(channel: { pets: string[]; default?: string | null }, pet: string): { pets: string[]; default?: string } {
  const pets = channel.pets.includes(pet) ? channel.pets : [...channel.pets, pet];
  return pets.length > 1 ? { pets, default: channel.default ?? channel.pets[0] } : { pets };
}

/**
 * The channel a bot's `home` names: `web` (the web chat), or the house's two-way channel of that chat that lists the
 * bot. Undefined when it has none set, or one that names nothing of the sort any more (dangling: it counts as unset).
 * It matches by `chat` alone: two such channels of one chat (two Telegram bots in the owner's DMs, say) are one home
 * to it, the first in config order.
 */
export function homeChannel(kinds: ChannelKinds, house: House, pet: Pet): "web" | ChannelConfig | undefined {
  if (pet.home === undefined) return undefined;
  if (pet.home === "web") return "web";
  return house.channels.find((channel) => channel.chat === pet.home && canBeHome(kinds, channel, pet.name));
}

/**
 * Whether `channel` can be `pet`'s home (`homeChannel`): the bot is in it, and it holds a conversation (not one-way)
 * and is configured (not built in: the web chat is `web`). The admin's choices use the same rule.
 */
export function canBeHome(kinds: ReadonlyMap<string, Pick<ChannelKindSpec, "oneWay" | "builtin">>, channel: { kind: string; pets: readonly string[] }, pet: string): boolean {
  return channel.pets.includes(pet) && homeKind(kinds, channel.kind);
}

/** Whether a channel of `kind` can be a home at all (`canBeHome`, the bot apart): two-way, and not built in. */
export function homeKind(kinds: ReadonlyMap<string, Pick<ChannelKindSpec, "oneWay" | "builtin">>, kind: string): boolean {
  const spec = kinds.get(kind);
  return !spec?.oneWay && !spec?.builtin;
}

/** Bots whose `home` names nothing it can be (a channel removed, the bot taken out of it): one line each, for a warning. */
export function homeProblems(kinds: ChannelKinds, houses: House[]): string[] {
  return houses.flatMap((house) => house.pets.flatMap((pet) =>
    pet.home !== undefined && homeChannel(kinds, house, pet) === undefined
      ? [`houses.${house.name}.pets.${pet.name}.home: '${pet.home}' is not the chat of a two-way channel this bot is in, nor web: its notices go where they would with none set`]
      : []));
}

/** The channels of the house the pet is placed in, in config order. */
export const channelsOf = (house: House, pet: string) => house.channels.filter((channel) => channel.pets.includes(pet));

/**
 * What a place of a house is, inside Household: a pet's own place in a channel, or a channel's inbox (General).
 * Its key is stable, so a pet that leaves a channel and comes back has the same place. Public addresses replace the channel key with its Household channel id.
 */
export const petPlaceKey = (pet: string, channel: string) => `pet:${pet}@${channel}`;
export const topicPlaceKey = (topic: string, channel: string) => `topic:${topic}@${channel}`;
export const inboxKey = (channel: string) => `inbox@${channel}`;

/** The channel (key) and, for a pet's place, the pet a place key names; undefined for anything else. */
export function parsePlaceKey(key: string | undefined): { channel: string; pet?: string; topic?: string } | undefined {
  const at = key?.indexOf("@") ?? -1;
  if (key === undefined || at < 0) return undefined;
  const [what, channel] = [key.slice(0, at), key.slice(at + 1)];
  if (what === "inbox") return { channel };
  if (what.startsWith("topic:") && what.length > 6) return { channel, topic: what.slice(6) };
  return what.startsWith("pet:") ? { channel, pet: what.slice(4) } : undefined;
}

/**
 * A bot serves one house: a token that channels of two houses give, one each (the second house's, with the `first`
 * channel that gives it): what an owner is told (`message`, with where) and what pauses that house (`reason`, by the
 * channel's place, no value of the config).
 * Two tokens of one bot are only told apart by its kind's adapter (the daemon then keeps the bot with the house it
 * serves, and a form refuses another house's bot).
 */
export function botFindings(houses: House[]): { house: string; channel: number; message: string; reason: string; first: { house: string; channel: number } }[] {
  const owner = new Map<string, { house: string; channel: number }>();
  const found: { house: string; channel: number; message: string; reason: string; first: { house: string; channel: number } }[] = [];
  for (const house of houses) {
    for (const [index, channel] of house.channels.entries()) {
      // A channel this build cannot read has no bot it knows of: its token is only what the file holds there.
      if (channel.unavailable) continue;
      const first = owner.get(channel.token);
      if (first !== undefined && first.house !== house.name) found.push({ house: house.name, channel: index, message: `houses.${house.name}.channels[${index}].token: the same bot as workspace ${first.house}'s, and a bot serves one workspace`, reason: `channel ${index + 1} runs on another workspace's bot`, first });
      else if (first === undefined) owner.set(channel.token, { house: house.name, channel: index });
    }
  }
  return found;
}

/** `botFindings`, as the owner is told them. */
export const botProblems = (houses: House[]): string[] => botFindings(houses).map(({ message }) => message);

/** The names a person may call a pet by: its name, title and aliases. */
export const petNames = (pet: Pet) => [...new Set([pet.name, petTitle(pet), ...(pet.aliases ?? [])])];

/**
 * What is wrong with the house's channels, one each (none: fine): the same chat twice, a pet that is not the house's or
 * listed twice, a default missing (two pets or more) or not one of the channel's pets, and two pets of one channel
 * answering to the same name (names, titles, aliases; case does not count). Each of a channel (its index), as the owner
 * is told it (`message`, with where and what it names) and as it pauses the house (`reason`: by the channel's place,
 * in this build's words, never a value of the config).
 */
export function channelFindings(house: House, kinds: ChannelKinds): { channel: number; message: string; reason: string }[] {
  const found: { channel: number; message: string; reason: string }[] = [];
  const seen = new Set<string>();
  const telegramChats = new Map<string, string>();
  house.channels.forEach((channel, index) => {
    // One of a kind this build does not know, or whose plugin failed reading it, is only warned of: nothing of it is
    // weighed against anything.
    if (channel.unavailable?.cause === "kind" || channel.unavailable?.cause === "plugin") return;
    const at = `houses.${house.name}.channels[${index}]`;
    const which = `channel ${index + 1}`;
    const problem = (message: string, reason: string) => found.push({ channel: index, message, reason: `${which} ${reason}` });
    // Its chat and bot as its kind read them: one whose fields its kind refused (its workspace paused for that) has none.
    const key = channelKey(channel);
    if (!channel.unavailable && seen.has(key)) problem(`${at}: the same chat as an earlier channel (${channel.kind}, chat ${channel.chat})`, "is the same chat as an earlier channel");
    if (!channel.unavailable) seen.add(key);
    // One Telegram chat, one mode: a DM threaded or plain, a group with topics or without.
    if (!channel.unavailable && channel.kind.startsWith("telegram-")) {
      const address = `${channel.token.split(":")[0]}/${channel.chat}`;
      const previous = telegramChats.get(address);
      if (previous && previous !== channel.kind) problem(`${at}: this Telegram chat already uses ${previous}; choose one mode for it`, "is a chat an earlier channel already has in another mode");
      telegramChats.set(address, channel.kind);
    }
    const listed = new Set<string>();
    for (const name of channel.pets) {
      if (!house.pets.some((pet) => pet.name === name)) problem(`${at}.pets: '${name}' is not a bot of workspace ${house.name}`, "lists a bot this workspace doesn't have");
      if (listed.has(name)) problem(`${at}.pets: '${name}' is listed twice`, "lists a bot twice");
      listed.add(name);
    }
    // A kind may take few bots (a request has one answer: the bot it goes to).
    const most = kinds.get(channel.kind)?.maxBots;
    if (most !== undefined && channel.pets.length > most) problem(`${at}: ${kinds.get(channel.kind)!.label} answers for ${botsWord(most)} (it has ${channel.pets.join(", ")})`, `answers for ${botsWord(most)}, and lists more`);
    else if (channel.default === undefined && channel.pets.length > 1) problem(`${at}: default is required when a channel has two bots or more (one of ${channel.pets.join(", ")})`, "has two bots or more and no default one");
    if (channel.default !== undefined && !channel.pets.includes(channel.default)) problem(`${at}.default: '${channel.default}' is not one of the channel's bots`, "has a default bot that is not one of its bots");
    const owner = new Map<string, string>();
    for (const pet of house.pets.filter(({ name }) => listed.has(name))) {
      for (const name of petNames(pet)) {
        const folded = name.toLocaleLowerCase();
        const other = owner.get(folded);
        if (other !== undefined && other !== pet.name) problem(`${at}: bots ${other} and ${pet.name} both answer to '${name}'`, "has two bots that answer to the same name");
        owner.set(folded, pet.name);
      }
    }
  });
  return found;
}

/** How many bots a kind takes at most, in words. */
const botsWord = (most: number) => (most === 1 ? "one bot" : `at most ${most} bots`);

/** `channelFindings`, as the owner is told them. */
export const channelProblems = (house: House, kinds: ChannelKinds): string[] => channelFindings(house, kinds).map(({ message }) => message);
