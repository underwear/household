import type { Attachment, OutgoingAttachment } from "./attachment";
import { timerMs } from "./clock";
import { HOUSEHOLD_BRAND, HouseholdError, isBranded, ownValue, type Brand } from "./errors";

/**
 * Handles a channel gives out and takes back: a message from the person (one version of it), something
 * Household posted, a sender. Opaque: only the channel adapter makes and reads them; core and app store,
 * compare and pass them on. Pet tools never take a vendor's raw ids, only what Household hands out.
 */
export type MessageRef = string & { readonly __brand: "MessageRef" };
export type PostRef = string & { readonly __brand: "PostRef" };
export type SenderRef = string & { readonly __brand: "SenderRef" };

/**
 * Whether a ref a channel gave (of a message, a post) is one Household takes: a string with no control character in it.
 * Refused at the boundary, in and out (`Chat.receive`, `Chat.posted`): the store keeps a ref another channel minted
 * first under a form of its own, behind a control character (`scopedRef`), which no channel's ref may take.
 */
export const refShaped = (ref: unknown): ref is string => typeof ref === "string" && !/\p{Cc}/u.test(ref);

/**
 * One of Household's notices, by where it is and its handle there: plain data, kept across restarts, so the notice
 * can be rewritten later (`Chat.rewrite`) as long as its channel is the house's.
 */
export interface PostedNotice { place: string; ref: PostRef }

/**
 * The channel's own facts about something (vendor ids, usernames, who a forward is from, …): never interpreted
 * and never taken back by a tool. The channel splits them (`InboundMessage`): what helps the pet as context is
 * shown as `channel.meta`; all of them are kept with the message, for debugging.
 */
export type External = { [key: string]: string | number | External | External[] };

/**
 * Who wrote, as the channel knows them. How far Household trusts them is Household's (`trustOf`: the house's
 * owners, `Channel.isSender`), never the channel's.
 */
export interface Sender {
  ref: SenderRef;
  name: string;
}

/**
 * Answers the person can give with one press, as rows of labels. Neutral data: each channel draws them its own
 * way (Telegram: an inline keyboard). A press names its choice by `index`, counted across the rows.
 *
 * `tag` (optional, added under `messenger@1` rule 1): an unguessable token Household gives one post of a card (`CHOICE_TAG`
 * shape). A messenger that can carries it in each button's press data and gives it back with a press (`InboundMessage`'s
 * choice `tag`), so a card whose post's answer never reached Household (none in time, an unreadable one) can still be
 * answered: the tag names it. A messenger that ignores it works as before; such a card's buttons then do nothing.
 */
export type Choices = string[][] & { readonly tag?: string };

/** What a card's tag looks like (`Choices.tag`): 16 to 32 URL-safe characters, short enough for any button's data. */
export const CHOICE_TAG = /^[A-Za-z0-9_-]{16,32}$/;

/** A tag as given back with a press, if it is one (`CHOICE_TAG`); undefined for anything else. */
export const choiceTag = (value: unknown): string | undefined => (typeof value === "string" && CHOICE_TAG.test(value) ? value : undefined);

/**
 * `rows` with `tag` on them (`Choices.tag`): a copy, the rows as they are. The tag is not enumerable: a messenger that
 * walks the rows any way (`Object.values`, `for…in`) meets rows only; one that knows of it reads `choices.tag`.
 */
export const taggedChoices = (rows: Choices, tag: string): Choices => Object.defineProperty(rows.map((row) => [...row]), "tag", { value: tag, enumerable: false });
/**
 * A button that opens an address instead of answering (Telegram: an inline URL button). Pressing it comes back as
 * nothing: it is only a way there (a place's own thread, …).
 */
export interface LinkButton {
  label: string;
  url: string;
}
export type ReplyMode = "regular" | "rich";

/**
 * What a channel's `onMessage` resolves to for a person's message whose bot cannot run now (unavailable): it is kept
 * and queued, and reaches the bot once it can. A channel that answers its sender itself (an HTTP endpoint) says so at
 * once; the others are told in the chat.
 */
export const QUEUED_UNAVAILABLE = "household:queued-unavailable";

/**
 * A message that came in through a channel. `ref` is the channel's id of it, unique per version: an edit has its
 * own ref and names the message it changes in `edits`. `place`: the id of the place it was written in;
 * undefined for the inbox (the house as a whole). The sender comes without trust: Household decides that.
 * `relayed`: the person passed on content (a forward, …), not their own words; from whom is the channel's
 * business (`external`). `replyTo`: the message it quotes (answers), as the channel referred to it. `attachments`:
 * the files it came with (its text is then their caption, maybe empty); a place or a contact comes as text.
 * `unsupported`: content Household cannot take yet (a poll, …), named by `what`. `choice`: a press on post `answersTo`; `label` is the choice as it was shown.
 * `reaction`: the sender's reactions on message `on` changed (`on` is the ref the channel gave that message: the
 * person's first version of it, or what `post`/`notice` returned); reactions are named as shown (an emoji, or
 * e.g. `custom emoji`). The channel may not know the place of a reaction: Household does, from `on`.
 * `interaction`: an adapter interaction with a bot post; requires `replyTo`. Routed only to its still-placed author.
 * `external`: the channel's facts that are context for the pet (shown in the header's `channel.meta`; no vendor
 * ids); `kept`: all of its facts, stored with the message for debugging, never shown.
 */
export type InboundMessage = { ref: MessageRef; place?: string; from: Sender; external: External; kept?: External } & (
  | { kind: "text"; text: string; edits?: MessageRef; relayed?: true; replyTo?: MessageRef | PostRef; interaction?: true; attachments?: Attachment[]; /** It tags the channel's own bot (Telegram's @username): it is meant for the bot it reaches. */ tagsBot?: true;
    /** It began with the messenger's own spelling of a Household command (`!secret`), now Household's (`/secret`): a command, never a path. */ commandSpelling?: true }
  | { kind: "unsupported"; what: string }
  | { kind: "choice"; answersTo: PostRef; index: number; label: string;
    /** A press on a button its post no longer has (an ended card's, its buttons gone): only answered, never taken; `label` is empty. */
    stale?: true;
    /**
     * The tag of the choices the pressed button was posted with (`Choices.tag`), as the messenger read it back from the
     * press; none when it had none or the messenger keeps none. Untrusted: Household checks it against what it gave.
     */
    tag?: string }
  | { kind: "reaction"; on: MessageRef | PostRef; added: string[]; removed: string[] }
);

/**
 * What a status post shows, in neutral terms: Household builds it, each channel draws it its own way. `working`:
 * one line, what the agent does now; `stop`: the label of a choice under it that stops the agent (a press comes
 * back as a choice on this post, index 0). `over`: one line on a turn that did not finish as it should; a turn
 * that finished leaves no post (`dropStatus`).
 */
export type StatusView = { state: "working"; line: string; stop?: string } | { state: "over"; title: string };

/**
 * The channel refuses for now: nothing more to it for `retryAfterMs` (Telegram's 429). A bot that caused it reads when to
 * retry. What a service asks is capped at the longest a timer can wait (`timerMs`): every wait on it is one; one it
 * cannot read (NaN) is none.
 */
export class RateLimited extends HouseholdError {
  readonly [HOUSEHOLD_BRAND]: Brand = "RateLimited";
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    const capped = timerMs(retryAfterMs);
    super(`rate limited: retry after ${Math.ceil(capped / 1000)} s`);
    this.retryAfterMs = capped;
  }
}

/**
 * The status post cannot be made or changed any more, whatever is tried (deleted, too old to edit, the bot
 * shut out). Any other failure of a status call is passing (network, the service's own trouble): try again.
 */
export class StatusGone extends Error {
  readonly [HOUSEHOLD_BRAND]: Brand = "StatusGone";
}

/** How long a refusal of a channel's (`RateLimited`, by its brand) asks to wait, capped as a timer is; undefined for any other error. */
export function rateLimitedMs(error: unknown): number | undefined {
  if (!isBranded(error, "RateLimited")) return undefined;
  const ms = ownValue(error, "retryAfterMs");
  return typeof ms === "number" ? timerMs(ms) : 0;
}

/**
 * How a post failed, as its messenger may say it on the error it throws (an own data property `postFailure`, read as
 * data: errors cross Household's wrapping as they are): `unreachable`, nothing reached the service; `uncertain`, no
 * answer in time, so the post may still have gone; `refused`, the service answered no. A `RateLimited` says itself.
 */
export type PostFailureKind = "unreachable" | "uncertain" | "refused";

/** The class a messenger gave a failed post (`PostFailureKind`); undefined when it gave none. */
export function postFailureKind(error: unknown): PostFailureKind | undefined {
  const kind = ownValue(error, "postFailure");
  return kind === "unreachable" || kind === "uncertain" || kind === "refused" ? kind : undefined;
}

/**
 * A file cannot be downloaded, whatever is tried (too big for the channel to give, gone): the message says why,
 * to the pet. Any other failure of a download is passing: try again.
 */
export class DownloadRefused extends HouseholdError {
  readonly [HOUSEHOLD_BRAND]: Brand = "DownloadRefused";
}

/** A pet's own thread, or the house's inbox (where the person writes to the house as a whole). */
export type PlaceKind = "pet-thread" | "house-inbox" | "topic";

/**
 * A place in a channel: where one pet (later: a scout) talks to people. An address inside Household and the
 * channel adapter: tools expose public place addresses with Household channel ids. `id` is Household's
 * (its key, `petPlaceKey` / `inboxKey` in channels.ts: it names its channel), stable and unique in the house; `title` is shown to people as is (Household picks a
 * thread's, emoji included; the inbox's is the channel's own, `Channel.inbox`).
 */
export interface Place {
  id: string;
  kind: PlaceKind;
  title: string;
  /** Temporary helpers keep their sender title, even when sharing the sole bot's place. */
  forceAttribution?: boolean;
}

/** Adapter-owned capability, scoped by the app to an authenticated bot's destination.
 * Arguments never select vendor destinations. An optional target is resolved by the app from
 * an owned Household message id. Adapters validate arguments before making API calls.
 */
export interface ChannelTool {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
  target?: "own-post";
  call(context: { place: Place; target?: PostRef; signal?: AbortSignal }, args: Record<string, unknown>): Promise<{ text: string; post?: PostRef }>;
}

/**
 * A chat a channel's bot is in or was written to in, as its messenger names it, for the owner to pick as a new
 * channel's chat: its id there (the config's `chat`), its title as its members wrote it (untrusted text: shown as
 * text only, `shownChatTitle`), its type in the messenger's words (a group, a forum), when it was last seen, and who
 * brought the bot there (`by`: the person's id on the messenger, as an owner's is written), when the messenger said.
 * Anyone may add a bot to a group of theirs: only `by` tells the owner's groups from a stranger's of the same name.
 */
export interface SeenChat {
  id: string;
  title: string;
  type: string;
  at: number;
  by?: string;
}

/**
 * One chat of a house (a channel of its config), in Household's terms. Every pet placed in it has its own place
 * there (a thread, …); the inbox is where people write to the house as a whole (Telegram: General). Core owns the
 * shape; a channel adapter (src/channel-adapters/<name>/) fills it in and keeps everything about its service to
 * itself (one bot may serve several channels: that is the adapter's business).
 */
export interface Channel {
  /** Only capabilities supported by this particular channel instance. */
  tools?(): ChannelTool[];
  /** What the channel calls its inbox (Telegram: General). */
  readonly inbox: string;
  /** User messages in the inbox are discarded before routing, journaling or commands. */
  readonly ignoreInboxMessages?: boolean;
  /**
   * Optional: copies a person's message of the inbox (`ref`) into `place` as a forward, so it reads there as it
   * was written (files too). Resolves to the copy's refs.
   */
  forward?(ref: MessageRef, place: Place): Promise<PostRef[]>;
  /** What people write in the inbox goes to a bot, forwarded into its place (`forward`): the channel's `forwardGeneral`, now. */
  readonly forwardsInbox?: boolean;
  /** Stop controls and chat commands (`ChatCommand`) in a shared conversation target its configured default pet. */
  readonly stopDefaultPet?: boolean;
  /** Adapter-discovered shared topics, persisted by the adapter; routed to the channel's default bot. */
  listPlaces?(): Place[];
  /** Optional capability: create a shared topic without assigning it to a particular bot. */
  createPlace?(title: string): Promise<Place>;
  /** This pet's place is shown directly in the inbox, so forwarding notices would duplicate the conversation. */
  inInbox?(place: Place): boolean;
  /**
   * Optional: the other chats its bot has seen while this channel listened (groups it was added to or written in,
   * newest first), read from what the channel receives anyway: never a second connection to the messenger.
   */
  seenChats?(): SeenChat[];
  /**
   * Optional: why it does not receive now, while it would, in the owner's words: its messenger's bot is still read by
   * another reader of this Household, which it waits for (it receives the moment that stops), its messenger refuses
   * its credentials for now, or its messenger can't be reached (it keeps reconnecting). Undefined: it receives.
   */
  readerProblem?(): string | undefined;
  /** Whether sender `ref` is the person the config names by `id` (in `people.owners`: a Telegram user id, …). */
  isSender(ref: SenderRef, id: string): boolean;
  /**
   * Starts receiving messages. A failing `onMessage` never stops receiving. For a press, what `onMessage` resolves
   * to is told to the one who pressed (Telegram: the press's answer), if anything.
   */
  start(onMessage: (message: InboundMessage) => Promise<string | void>): void;
  stop(): Promise<void>;
  /**
   * The pet's own words, in its adapter's declared replyFormat, in its place, with choices to press under them (under the last part, if cut). Resolves
   * to handles on what was posted: every part, in order (the last has the choices). `answers`: the messages of the
   * pet's turn it is posted in (a one-way channel takes a post only into the request it answers).
   */
  post(place: Place, text: string, choices?: Choices, format?: ReplyMode, answers?: readonly MessageRef[]): Promise<PostRef[]>;
  /** Replace one pet-authored text post in place. Choices are the complete remaining keyboard. */
  editPost?(place: Place, ref: PostRef, text: string, choices?: Choices, format?: ReplyMode): Promise<void>;
  /** Upload a pet's file to its own place, with native photo/voice presentation when requested. */
  sendAttachment?(place: Place, attachment: OutgoingAttachment, signal?: AbortSignal): Promise<PostRef>;
  /** A heading followed by a native quotation; channels without it use ordinary text. */
  quote?(place: Place, heading: string, body: string): Promise<PostRef[]>;
  /**
   * An event an inbox brought (a feed entry, a mail, an alert): its inbox named on top, its title (linked when it has
   * an address), its text quoted. Channels without it post it as a Household notice.
   */
  inboxPost?(place: Place, post: InboxPost): Promise<PostRef[]>;
  /**
   * A notice from Household itself as a reply to a person's message, where that message was written (Telegram: its
   * thread, General or any other topic), for a message that is no place's.
   */
  answer?(message: InboundMessage, text: string): Promise<PostRef[]>;
  /**
   * A notice from Household itself, in a place; it looks like nothing a pet can post. Choices as for `post`.
   * `about`: the person's messages it is about, if any (a one-way channel shows it only to the request of one of them).
   */
  notice(place: Place, text: string, choices?: Choices, format?: "plain" | "html", about?: readonly MessageRef[]): Promise<PostRef[]>;
  /** How many posts `notice` would split `text` over (left out: always one). */
  noticePosts?(text: string, format?: "plain" | "html"): number;
  /** A short plain notice of Household's as a reply to one of its own posts (`to`: a card's first post), where it can reply. */
  noticeReply?(place: Place, text: string, to: PostRef): Promise<PostRef[]>;
  /**
   * New choices on a notice (one of Household's cards), e.g. the marks of a multi-select so far, or the next step
   * of a card; `note` is a line under its text that asks them (left out, a note shown before goes). A `replacement`
   * is the notice's whole new text; its `link` (with no choices) is the only button under it, a channel without
   * such buttons leaves it out.
   */
  setChoices(ref: PostRef, choices: Choices, note?: string, replacement?: { text: string; format?: "plain" | "html"; link?: LinkButton }): Promise<void>;
  /**
   * The choices of a post or notice give way to `outcome` (what was chosen, or why nothing will be), shown under
   * its text: no more presses.
   */
  resolve(ref: PostRef, outcome: string): Promise<void>;
  /**
   * A status post of Household's (one pet's turn as it goes, `StatusView`), posted silently: it notifies no one.
   * Cut to the channel's limit. Neither it nor `editStatus` waits when the channel
   * asks to (`RateLimited`); `StatusGone` when it never will work.
   */
  postStatus(place: Place, view: StatusView): Promise<PostRef>;
  /** The status post shows `view` now. Throws as `postStatus`. */
  editStatus(ref: PostRef, view: StatusView): Promise<void>;
  /** The status post goes away. Throws when it could not (it then stays). */
  dropStatus(ref: PostRef): Promise<void>;
  /** Refresh the native typing indicator, if supported. Abort when the turn ends. `answers`: the messages of that turn. */
  typing?(place: Place, signal: AbortSignal, answers?: readonly MessageRef[]): Promise<void>;
  /** This platform cannot delete user messages; managed secrets may stay in the chat, never in a pet. */
  readonly retainsIncomingSecrets?: true;
  /**
   * The channel only answers what it is asked (an HTTP request): nothing can be pressed or answered in it later, so
   * Household's cards and notices go to where the pet was last written to in a channel that can, and it never
   * becomes that place itself. A turn that answers a request waiting there, posts nothing anywhere and ends with words
   * posts those there, as its reply (`awaits`).
   */
  readonly oneWay?: true;
  /** A one-way channel: whether a request waits for the turn answering one of `answers` (its typing began) now. */
  awaits?(answers: readonly MessageRef[]): boolean;
  /** Remove a sensitive incoming message before it enters Household history. */
  removeMessage?(ref: MessageRef): Promise<void>;
  /** The person's message `ref` reached its pet. */
  delivered(ref: MessageRef): Promise<void>;
  /**
   * Household's reaction on a message of the chat becomes `emoji`; undefined takes it away. Throws if refused.
   * Household has one reaction per message: it replaces the one before, the 👀 of `delivered` too.
   */
  react(ref: MessageRef | PostRef, emoji: string | undefined): Promise<void>;
  /**
   * The place is titled `place.title` now (called on every reload, for every pet's place): one shown under another
   * title is renamed (Telegram: its thread); none is made for it. Never throws: a refusal is logged, and the place
   * goes on under its old title.
   */
  retitle(place: Place): Promise<void>;
  /**
   * The bytes of a file a message came with (`Attachment.file`); `DownloadRefused` when it will never come.
   * Abort with `signal` to give up.
   */
  download?(attachment: Attachment, signal: AbortSignal): Promise<Uint8Array>;
  /** Ensure a configured pet's place exists, without posting a message. Safe to repeat on reload. */
  ensurePlace?(place: Place): Promise<void>;
  /**
   * An address that opens the place in the channel's own apps (Telegram: `https://t.me/<bot>/<thread>`), made
   * first if it is not there yet (with `create: false`, undefined instead); undefined when the channel has none for
   * it (the inbox, no bot username).
   */
  placeLink?(place: Place, options?: { create?: boolean }): Promise<string | undefined>;
  /**
   * The place goes, with every message in it, for good (Telegram: its thread is deleted). False when it never was
   * (no thread made for it, or gone already). Throws when the channel refused.
   */
  removePlace?(place: Place): Promise<boolean>;
  /** How the host itself talks in the channel (a built-in channel's: the web chat's), when it can. */
  readonly host?: HostInput;
}

/**
 * The host's own way into a built-in channel (the web chat): what the signed-in admin, or the CLI over the control
 * socket, writes and presses, after Household authenticated them. The channel turns each into an inbound message of
 * its owner, as any channel does, so it takes Household's one path (trust, the secret guard, routing).
 */
export interface HostInput {
  /**
   * The owner's words in `place`. Resolves once Household took them: to the message's ref, and whether the channel
   * was asked to remove it as it went (`withheld`: a secret the guard took; nothing of it was kept).
   */
  write(place: Place, text: string): Promise<{ ref: MessageRef; withheld: boolean }>;
  /** The owner's press on choice `index` (shown as `label`) of post `ref` in `place`; resolves to what they are told. */
  press(place: Place, ref: PostRef, index: number, label: string): Promise<string | void>;
  /** What `place` shows live now: its status post (the turn as it goes), and whether the bot is typing. */
  live(place: Place): { status?: { ref: PostRef; view: StatusView }; typing: boolean };
}

/** An inbox's event as a channel shows it (`Channel.inboxPost`): from outside, so its text is quoted, never Household's words. */
export interface InboxPost {
  /** The inbox's title, as its owner named it. */
  inbox: string;
  title: string;
  text: string;
  /** An http(s) address of the event, when it has one. */
  url?: string;
}

/** How much of an event's text a channel shows: enough to judge it; the bots get all of it. */
export const INBOX_POST_TEXT_MAX = 1200;
export const inboxPostText = (text: string) => text.length > INBOX_POST_TEXT_MAX ? `${text.slice(0, INBOX_POST_TEXT_MAX).trimEnd()}…` : text;
