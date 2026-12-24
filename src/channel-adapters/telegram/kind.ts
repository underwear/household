import { z } from "zod";
import type { ChannelKindSpec, PlatformSpec } from "../../core/channels";
import { credentialSchema, TOO_LARGE } from "../../core/config-fields";

const MAX_ID = BigInt(Number.MAX_SAFE_INTEGER);

/** A Telegram user id: digits, no leading zero, at most 2^53 − 1 (Telegram's own bound), compared as written. */
export const isTelegramId = (id: string): boolean => /^[1-9]\d*$/.test(id) && BigInt(id) <= MAX_ID;

/** Telegram's people: a user id names one on every chat and bot alike. */
export const telegram: PlatformSpec = {
  platform: "telegram",
  label: "Telegram",
  // Telegram's logo (simple-icons, CC0): the paper plane in its circle.
  icon: {
    viewBox: "0 0 24 24",
    d: "M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z",
  },
  ownerId: { label: "Telegram user id", placeholder: "100200300", hint: "A number; @userinfobot tells yours." },
  valid: isTelegramId,
  // A bot token is its bot's id, a colon, the secret part: every token of one bot names it.
  botOf: (token) => /^([1-9]\d{0,19}):\S+$/.exec(token.trim())?.[1],
};

// A private chat with the bot: its id is its person's Telegram user id.
const CHAT_ID = "must be a Telegram chat id (a private chat's: your user id, digits)";
const privateChat = z.unknown().transform((value, ctx): string => {
  if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) ctx.addIssue({ code: "custom", message: TOO_LARGE });
  else if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  else if (typeof value === "string" && /^[1-9]\d*$/.test(value)) return value;
  else ctx.addIssue({ code: "custom", message: CHAT_ID });
  return z.NEVER;
});
// Whether it is one is the adapter's check (the daemon's, a form's).
const token = credentialSchema("a bot token");
// General's messages forwarded to the default bot's thread (threaded kinds only: a plain DM has no General).
const forwardGeneral = z.boolean().optional();
/** A private chat's own fields in household.yaml. */
const privateFields = z.strictObject({ token, chat: privateChat });
/** A group's chat: a negative id, as YAML's number or text, kept as text. */
const groupChat = (pattern: RegExp, message: string) => z.union([z.string(), z.number().int().safe()]).transform(String).refine(value => pattern.test(value) && Number.isSafeInteger(Number(value)), message);

/** `telegram-private`: a private chat of the owner with the house's bot, in Threaded Mode. */
export const telegramPrivate: ChannelKindSpec = {
  kind: "telegram-private",
  beta: true,
  replyFormat: {
    name: "telegram-html",
    instructions: 'reply text uses Telegram HTML by default, not Markdown. Use <b>bold</b>, <i>italic</i>, <code>inline code</code>, <pre>multiline code or keys</pre>, <a href="https://example.com">link</a>, <blockquote>quote</blockquote>. Escape literal & as &amp;, < as &lt;, > as &gt;, including inside code/pre. Use newlines, not <br>; no Markdown fences, headings, tables or paragraph tags. Buttons and send_file captions are plain text.',
    rich: {
      name: "telegram-rich-markdown",
      instructions: 'Use reply format="rich" for structured reports. Text is Telegram Rich Markdown, close to GitHub Markdown: # headings, **bold**, fenced code, lists, tables, and <details><summary>Title</summary>Body</details>. Household adds your bot’s title. Keep text under 32768 characters including that title. Use ordinary reply for short chat. This version supports text and the existing buttons; send media through send_file. edit_reply takes replacement text in the original format.',
    },
  },
  platform: "telegram",
  audience: "private",
  label: "Telegram Bot DM (threaded)",
  description: "Your private chat with the workspace's bot: a thread per bot. Messages in General are ignored, or forwarded to the default bot's thread.",
  forwardsGeneral: true,
  chat: { key: "chat", label: "Chat id", placeholder: "your Telegram user id", mono: true },
  fields: [{ key: "token", label: "Bot token", mono: true, wide: true, secret: true, issued: true, placeholder: "123456789:AAH4x…from @BotFather", hint: "From @BotFather; the bot needs Threaded Mode on." }],
  schema: privateFields.extend({ forwardGeneral }),
};

/** Forum supergroups use administrator rights, not BotFather's private-chat Threaded Mode. */
export const telegramGroup: ChannelKindSpec = {
  ...telegramPrivate,
  kind: "telegram-group",
  audience: "group",
  label: "Telegram Bot Group (topics)",
  pickChat: true,
  description: "A private group with Topics on: a topic per bot, more topics for the default bot. Messages in General are ignored, or forwarded to the default bot's topic; everyone in the group sees the rest.",
  replyFormat: { name: telegramPrivate.replyFormat!.name, instructions: telegramPrivate.replyFormat!.instructions },
  chat: { key: "chat", label: "Group chat id", placeholder: "-1001234567890", mono: true, hint: "A negative number, starting with -100.", help: { title: "Where do I find it?", steps: ["Open https://web.telegram.org/a in a browser and sign in.", "Open your group: the address now ends in #-100…", "Copy everything after #, the minus too, and paste it here."] } },
  fields: [{ key: "token", label: "Bot token", mono: true, wide: true, secret: true, issued: true, placeholder: "123456789:AAH4x…from @BotFather", hint: "From @BotFather. Make the bot a group admin with Manage topics and Delete messages." }],
  schema: z.strictObject({ token, chat: groupChat(/^-100[1-9]\d*$/, "must be a Telegram supergroup id (-100…)"), forwardGeneral }),
};

/** An ordinary private chat: all pets speak in the same conversation. */
const { forwardsGeneral: _threadedOnly, ...withoutGeneral } = telegramPrivate;
export const telegramDm: ChannelKindSpec = {
  ...withoutGeneral,
  kind: "telegram-dm",
  label: "Telegram Bot DM",
  description: "Your private chat with the workspace's bot, without threads. Reply to a bot's message or address it by name; otherwise the default bot answers.",
  fields: [{ key: "token", label: "Bot token", mono: true, wide: true, secret: true, issued: true, placeholder: "123456789:AAH4x…from @BotFather", hint: "From @BotFather. Threaded Mode is not required." }],
  schema: privateFields,
};

/**
 * A group without topics, people talking among themselves too: one conversation, every message delivered (to the bot
 * it names or replies to, else the default one), each marked as a group's, so a bot steps in only when it is its turn.
 */
export const telegramPlainGroup: ChannelKindSpec = {
  ...withoutGeneral,
  kind: "telegram-plain-group",
  audience: "group",
  label: "Telegram Bot Group",
  pickChat: true,
  description: "A group without topics: the bots read the whole conversation and step in when they are addressed or have something to add. Everyone in the group sees their replies; only owners can command them.",
  replyFormat: { name: telegramPrivate.replyFormat!.name, instructions: telegramPrivate.replyFormat!.instructions },
  chat: { key: "chat", label: "Group chat id", placeholder: "-5560911573", mono: true, hint: "A negative number.", help: { title: "Where do I find it?", steps: ["Open https://web.telegram.org/a in a browser and sign in.", "Open your group: the address now ends in #-…", "Copy everything after #, the minus too, and paste it here."] } },
  fields: [{ key: "token", label: "Bot token", mono: true, wide: true, secret: true, issued: true, placeholder: "123456789:AAH4x…from @BotFather", hint: "From @BotFather. Add the bot to the group, and turn its Group Privacy off (Bot Settings) or make it an admin: otherwise Telegram shows it only messages addressed to it. As an admin with Delete messages, it can remove a /secret you send there." }],
  // A group or supergroup without topics: any negative chat id (a basic group's -5…, a supergroup's -100…).
  schema: z.strictObject({ token, chat: groupChat(/^-[1-9]\d*$/, "must be a Telegram group id (a negative number)") }),
};
