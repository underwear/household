import { slackHtml } from "./html.ts";
import type { Attachment, Channel, Choices, InboundMessage, InboxPost, LinkButton, MessageRef, OutgoingAttachment, Place, PluginLib, PostRef, SenderRef, StatusView } from "../../plugin-api/index.ts";
import type { SlackBot } from "./bot.ts";
import { hostOf, isSlackError, netReason, statusCall } from "./api.ts";
import { isSlackChat, isSlackOwner } from "./kind.ts";
import { parseInbound, senderRef, messageRef, timestamp, type SlackPayload } from "./events.ts";
import { blocks, choiceValue, cut, escapeSlack, pieces, plainHtml, quietMarkdown, slackCommandsHtml, slackCommandsPlain, statusText } from "./render.ts";
import type { SlackState } from "./runtime.ts";

interface Shown { text: string; notice?: boolean; }
const MAX_FILE = 20 * 1024 * 1024;
/** The statuses `fetch` follows; Slack's file URLs are fetched without following them. A download's cap is MAX_FILE's
 * own check below, the transport's (`maxBytes`) above it by more than a read brings at once. */
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/**
 * A file's download or upload that got no answer: why, as `ctx.net` said it, when it did (a host and at most a code,
 * never the URL), in words Household passes on as they are (`lib.userError`: safe, rebuilt from known parts). A download
 * that failed so is tried again by core as ever (only `DownloadRefused` is for good).
 */
const failedFile = (lib: PluginLib, what: "download" | "upload", error: unknown, url: URL) => {
  const reason = netReason(error, hostOf(url));
  return reason ? lib.userError(`Slack file ${what} failed (${reason})`) : new Error(`Slack file ${what} failed`);
};
/** A notice of Household's as Slack shows it: its heading, then its text (HTML or plain) in Slack's markup. */
const noticeText = (text: string, format?: "plain" | "html") => `🏠 *Household*\n${format === "html" ? slackHtml(slackCommandsHtml(text)) : slackCommandsPlain(escapeSlack(text))}`;
const EMOJI: Record<string, string> = { "👀": "eyes", "👍": "+1", "👎": "-1", "❤️": "heart", "❤": "heart", "✅": "white_check_mark", "🎉": "tada", "🔥": "fire", "🤔": "thinking_face", "🙏": "pray" };

/** Bot DM only. Persistent root cards give every pet a named, directly linkable Slack thread. */
export class SlackChannel implements Channel {
  private readonly lib: PluginLib;
  readonly inbox = "Inbox";
  readonly retainsIncomingSecrets = true;
  readonly team: string;
  readonly chat: string;
  readonly prefix: string;
  private readonly state: SlackState;
  private handler?: (message: InboundMessage) => Promise<string | void>;
  private checked?: Promise<void>;
  /** Why its chat is no DM of its bot's workspace, as Slack last answered (its first post or event checks it); none: it is, or not yet asked. */
  private misplaced?: string;
  private readonly creating = new Map<string, Promise<string>>();
  private readonly wanted = new Map<string, Place>();
  private mainPlace?: string;
  setMainPlace(id: string | undefined): void { this.mainPlace = id; }
  inInbox(place: Place): boolean { return place.kind === "house-inbox" || place.id === this.mainPlace; }
  constructor(readonly bot: SlackBot, readonly address: string) {
    if (!isSlackChat(address)) throw new Error("Slack private chat must be WORKSPACE:DM (T…:D…)");
    [this.team, this.chat] = address.split(":") as [string, string];
    this.prefix = `slack.${this.team}.${this.chat}`;
    this.state = bot.runtime.state;
    this.lib = bot.runtime.lib;
  }
  isSender(ref: SenderRef, id: string): boolean {
    if (!isSlackOwner(id)) return false;
    const [team, user] = id.split(":") as [string, string];
    return team === this.team && ref === senderRef(team, user);
  }
  start(onMessage: (message: InboundMessage) => Promise<string | void>): void { this.handler = onMessage; this.bot.add(this.address, this); }
  async stop(): Promise<void> { this.handler = undefined; await this.bot.leave(this.address, this); }
  private ready(): Promise<void> {
    return this.checked ??= (async () => {
      const me = await this.bot.me();
      if (me.team_id !== this.team) {
        this.misplaced = `its bot is of Slack workspace ${me.team_id}, not of its chat's (${this.team}): check the bot token and the chat`;
        throw new Error("Slack bot and channel belong to different workspaces");
      }
      const { channel } = await this.bot.api.call<{ channel?: { is_im?: boolean } }>("conversations.info", { channel: this.chat });
      if (!channel?.is_im) {
        this.misplaced = `its chat ${this.chat} is not a direct message with the Slack app: find your DM with the app again`;
        throw new Error("Slack private adapter requires a direct message conversation");
      }
      this.misplaced = undefined;
    })().catch(error => { this.checked = undefined; throw error; });
  }
  private key(kind: string, id: string) { return `${this.prefix}.${kind}.${id}`; }
  private postRef(ts: string) { return messageRef(this.prefix, ts) as unknown as PostRef; }
  private ts(ref: MessageRef | PostRef): string {
    const ts = ref.startsWith(`${this.prefix}.`) ? ref.slice(this.prefix.length + 1).split(".").slice(0, 2).join(".") : "";
    if (!timestamp(ts)) throw new Error("Invalid Slack message reference");
    return ts;
  }
  private remember(ref: PostRef, shown: Shown): void {
    const ts = this.ts(ref);
    const indexKey = this.key("cards", "index");
    const previous: string[] = JSON.parse(this.state.get(indexKey) ?? "[]");
    const recent = [...previous.filter(value => value !== ts), ts];
    for (const old of recent.slice(0, -500)) this.state.set(this.key("card", old), "");
    this.state.set(indexKey, JSON.stringify(recent.slice(-500)));
    this.state.set(this.key("card", ts), JSON.stringify(shown));
  }
  private shown(ref: PostRef): Shown {
    const value = this.state.get(this.key("card", this.ts(ref)));
    if (!value) throw new Error("This Slack card is no longer available");
    return JSON.parse(value);
  }
  private async where(place: Place): Promise<{ thread_ts?: string }> {
    await this.ready();
    return this.inInbox(place) ? {} : { thread_ts: await this.thread(place) };
  }
  private thread(place: Place): Promise<string> {
    const known = this.state.get(this.key("thread", place.id));
    if (known) return Promise.resolve(known);
    let pending = this.creating.get(place.id);
    if (!pending) {
      pending = this.makeThread(place).finally(() => this.creating.delete(place.id));
      this.creating.set(place.id, pending);
    }
    return pending;
  }
  private rootText(place: Place): string {
    return `🏠 *${escapeSlack(place.title)}*\nReply in this thread to talk to ${escapeSlack(place.title)}.\nMessages, approvals and progress stay together here.`;
  }
  private async makeThread(place: Place): Promise<string> {
    const current = this.wanted.get(place.id) ?? place;
    const { ts } = await this.sendMessage({
      channel: this.chat, text: plainHtml(current.title), blocks: blocks(this.lib, this.rootText(current)), unfurl_links: false, unfurl_media: false,
    });
    if (!timestamp(ts)) throw new Error("Slack did not return a thread timestamp");
    this.state.set(this.key("thread", place.id), ts);
    this.state.set(this.key("place", ts), place.id);
    this.state.set(this.key("title", place.id), current.title);
    return ts;
  }
  private async sendMessage(params: Record<string, unknown>): Promise<{ ts: string }> {
    // Retry only an explicit 429: retrying an ambiguous network failure can duplicate a message.
    for (let attempt = 0; ; attempt++) {
      try { return await this.bot.api.call<{ ts: string }>("chat.postMessage", params); }
      catch (error) {
        if (!(error instanceof this.lib.RateLimited) || error.retryAfterMs > 30_000 || attempt >= 2) throw error;
        await this.bot.runtime.pause(Math.max(100, error.retryAfterMs));
      }
    }
  }
  async ensurePlace(place: Place): Promise<void> { await this.where(place); }
  /** Why it does not receive now: Slack refused its bot's app-level token, can't be reached, or its chat is no DM of its bot. */
  readerProblem(): string | undefined { return this.bot.problem() ?? this.misplaced; }
  async placeLink(place: Place): Promise<string | undefined> {
    if (this.inInbox(place)) return `https://app.slack.com/client/${this.team}/${this.chat}`;
    const { thread_ts } = await this.where(place);
    const result = await this.bot.api.call<{ permalink: string }>("chat.getPermalink", { channel: this.chat, message_ts: thread_ts });
    return result.permalink;
  }
  async retitle(place: Place): Promise<void> {
    this.wanted.set(place.id, place);
    const ts = this.state.get(this.key("thread", place.id));
    if (this.inInbox(place)) {
      if (ts && this.state.get(this.key("title", place.id)) !== `main:${place.title}`) {
        try {
          await this.ready();
          const text = `*${escapeSlack(place.title)}* now replies in Messages. Continue in the main conversation; this earlier test thread stays as history.`;
          await this.bot.api.call("chat.update", { channel: this.chat, ts, text, blocks: blocks(this.lib, text) });
          this.state.set(this.key("title", place.id), `main:${place.title}`);
        } catch { this.bot.runtime.log.error("Slack main conversation migration notice failed"); }
      }
      return;
    }
    if (!ts || this.state.get(this.key("title", place.id)) === place.title) return;
    try {
      await this.ready();
      await this.bot.api.call("chat.update", { channel: this.chat, ts, text: place.title, blocks: blocks(this.lib, this.rootText(place)) });
      this.state.set(this.key("title", place.id), place.title);
    } catch { this.bot.runtime.log.error("Slack thread title update failed; will retry on reload"); }
  }
  async post(place: Place, text: string, choices?: Choices): Promise<PostRef[]> {
    return this.send(place, quietMarkdown(text), choices, false);
  }
  async notice(place: Place, text: string, choices?: Choices, format?: "plain" | "html"): Promise<PostRef[]> {
    return this.send(place, noticeText(text, format), choices, true);
  }
  noticePosts(text: string, format?: "plain" | "html"): number {
    return pieces(this.lib, noticeText(text, format), undefined, true).length;
  }
  /** 📥 its inbox, its title (a link to it), its text quoted. */
  async inboxPost(place: Place, post: InboxPost): Promise<PostRef[]> {
    const title = post.url && !/[<>|\s]/.test(post.url) ? `<${post.url.replace(/&/g, "&amp;")}|${escapeSlack(post.title).replace(/\|/g, "¦")}>` : escapeSlack(post.title);
    const text = this.lib.inboxPostText(post.text);
    return this.send(place, `📥 *${escapeSlack(post.inbox)}*\n*${title}*${text ? `\n${escapeSlack(text).split("\n").map(line => `> ${line}`).join("\n")}` : ""}`, undefined, true);
  }
  async quote(place: Place, heading: string, body: string): Promise<PostRef[]> {
    return this.send(place, `🏠 *Household* · ${escapeSlack(heading)}\n${escapeSlack(body).split("\n").map(line => `> ${line}`).join("\n")}`, undefined, true);
  }
  private async send(place: Place, text: string, choices: Choices | undefined, notice: boolean): Promise<PostRef[]> {
    const where = await this.where(place);
    const split = pieces(this.lib, text, undefined, notice);
    const result: PostRef[] = [];
    for (let i = 0; i < split.length; i++) {
      const body = split[i]!;
      const buttons = i === split.length - 1 ? choices : undefined;
      const attributed = notice ? body : `*${escapeSlack(place.title)}*\n${body}`;
      const { ts } = await this.sendMessage({
        channel: this.chat, ...where, text: attributed, blocks: blocks(this.lib, attributed, buttons), unfurl_links: false, unfurl_media: false,
      });
      if (!timestamp(ts)) throw new Error("Slack did not return a message timestamp");
      const ref = this.postRef(ts);
      if (buttons?.length) this.remember(ref, { text: attributed, notice });
      result.push(ref);
    }
    return result;
  }
  async editPost(place: Place, ref: PostRef, text: string, choices?: Choices): Promise<void> {
    if (pieces(this.lib, text).length > 1) throw this.lib.userError("Edited Slack reply is too long; send a new reply");
    const body = `*${escapeSlack(place.title)}*\n${quietMarkdown(text)}`;
    await this.update(ref, body, blocks(this.lib, body, choices));
    if (choices?.length) this.remember(ref, { text: body });
  }
  private async update(ref: PostRef, text: string, rendered: object[]): Promise<void> {
    await this.ready();
    await this.bot.api.call("chat.update", { channel: this.chat, ts: this.ts(ref), text, blocks: rendered });
  }
  async setChoices(ref: PostRef, choices: Choices, note?: string, replacement?: { text: string; format?: "plain" | "html"; link?: LinkButton }): Promise<void> {
    const shown = replacement ? { text: noticeText(replacement.text, replacement.format), notice: true } : this.shown(ref);
    const rendered = blocks(this.lib, shown.text, choices, note);
    if (!choices.length && replacement?.link) rendered.push({ type: "actions", elements: [{ type: "button", action_id: "household_link", text: { type: "plain_text", text: cut(replacement.link.label, 75) }, url: replacement.link.url }] });
    await this.update(ref, shown.text, rendered);
    this.remember(ref, shown);
  }
  async resolve(ref: PostRef, outcome: string): Promise<void> {
    await this.setChoices(ref, [], outcome);
    this.state.set(this.key("card", this.ts(ref)), "");
  }
  async postStatus(place: Place, view: StatusView): Promise<PostRef> {
    return statusCall(this.lib, async () => {
      const text = `🏠 *Household*\n${statusText(view)}`;
      const where = await this.where(place);
      const choices = view.state === "working" && view.stop ? [[view.stop]] : undefined;
      const { ts } = await this.bot.api.call<{ ts: string }>("chat.postMessage", { channel: this.chat, ...where, text, blocks: blocks(this.lib, text, choices), unfurl_links: false, unfurl_media: false });
      const ref = this.postRef(ts);
      this.remember(ref, { text, notice: true });
      return ref;
    });
  }
  async editStatus(ref: PostRef, view: StatusView): Promise<void> {
    return statusCall(this.lib, async () => {
      const text = `🏠 *Household*\n${statusText(view)}`;
      await this.update(ref, text, blocks(this.lib, text, view.state === "working" && view.stop ? [[view.stop]] : undefined));
      this.remember(ref, { text, notice: true });
    });
  }
  async dropStatus(ref: PostRef): Promise<void> {
    await this.ready();
    await this.bot.api.call("chat.delete", { channel: this.chat, ts: this.ts(ref) });
    this.state.set(this.key("card", this.ts(ref)), "");
  }
  delivered(ref: MessageRef): Promise<void> { return this.react(ref, "👀"); }
  async react(ref: MessageRef | PostRef, emoji: string | undefined): Promise<void> {
    await this.ready();
    const ts = this.ts(ref);
    const key = this.key("reaction", ts);
    const old = this.state.get(key);
    const name = emoji ? EMOJI[emoji] ?? emoji.replace(/^:|:$/g, "") : undefined;
    if (name && !/^[a-z0-9_+\-]+$/.test(name)) throw this.lib.userError("Unsupported Slack emoji; use a Slack emoji name");
    if (old === name) return;
    if (old) {
      try { await this.bot.api.call("reactions.remove", { channel: this.chat, timestamp: ts, name: old }); }
      catch (error) { if (!(isSlackError(error) && error.code === "no_reaction")) throw error; }
      this.state.set(key, "");
    }
    if (name) {
      try { await this.bot.api.call("reactions.add", { channel: this.chat, timestamp: ts, name }); }
      catch (error) { if (!(isSlackError(error) && error.code === "already_reacted")) throw error; }
      this.state.set(key, name);
    }
  }
  async take(body: SlackPayload): Promise<void> {
    if (!this.handler) return;
    await this.ready();
    if (body.type === "block_actions") {
      const action = body.actions?.[0];
      const ts = body.container?.message_ts ?? body.message?.ts;
      const user = body.user?.id;
      const value = choiceValue(action?.value);
      if (!action || !value || !timestamp(ts) || !user || !/^[UW][A-Z0-9]+$/.test(user) || !/^household_choice_\d+$/.test(action.action_id ?? "")) return;
      if (action.action_id !== `household_choice_${value.index}` || !timestamp(action.action_ts)) return;
      const ref = this.postRef(ts);
      // A card of Household's whose post's answer never came (its text never kept here): its text as Slack shows it, so
      // its buttons can still be taken away (`setChoices`, `resolve`) with the text left as it is.
      const shownText = body.message?.text;
      if (!this.state.get(this.key("card", ts)) && typeof shownText === "string" && shownText.length > 0 && shownText.length <= 40_000) this.remember(ref, { text: shownText, notice: true });
      const place = this.state.get(this.key("place", body.message?.thread_ts ?? body.container?.thread_ts ?? ""));
      const answer = await this.handler({ kind: "choice", ref: messageRef(this.prefix, `${ts}.${user}.${action.action_ts}`), ...(place ? { place } : {}), from: { ref: senderRef(this.team, user), name: body.user?.name ?? "Slack user" }, external: {}, answersTo: ref, index: value.index, label: action.text?.text ?? "", ...(value.tag === undefined ? {} : { tag: value.tag }) });
      if (answer) await this.bot.api.call("chat.postEphemeral", { channel: this.chat, user, text: answer, ...(body.message?.thread_ts ? { thread_ts: body.message.thread_ts } : {}) });
      return;
    }
    const event = body.event;
    if (event?.type === "message" && !event.subtype && !event.bot_id && event.user && event.thread_ts && !this.state.get(this.key("place", event.thread_ts))) {
      await this.bot.api.call("chat.postEphemeral", { channel: this.chat, user: event.user, thread_ts: event.thread_ts, text: "This is not a bot's thread. Open a named bot thread above, or write in the main conversation to reach the default bot." });
      return;
    }
    const message = parseInbound(body, this.prefix, this.team, ts => this.state.get(this.key("place", ts)) || undefined);
    if (message) await this.handler(message);
  }
  async download(attachment: Attachment, signal: AbortSignal): Promise<Uint8Array> {
    const prefix = `${this.prefix}.file.`;
    const fileId = attachment.file.startsWith(prefix) ? attachment.file.slice(prefix.length) : "";
    if (!/^F[A-Z0-9]+$/.test(fileId)) throw new this.lib.DownloadRefused("Invalid Slack file reference");
    if ((attachment.size ?? 0) > MAX_FILE) throw new this.lib.DownloadRefused("Slack attachments are limited to 20 MB in this prototype");
    await this.ready();
    const { file } = await this.bot.api.call<{ file?: { url_private_download?: string; url_private?: string; size?: number } }>("files.info", { file: fileId });
    if (!file || (file.size ?? 0) > MAX_FILE) throw new this.lib.DownloadRefused("Slack file is missing or larger than 20 MB");
    const url = new URL(file.url_private_download ?? file.url_private ?? "https://invalid.invalid");
    if (url.protocol !== "https:" || url.hostname !== "files.slack.com" || url.username || url.password || url.port) throw new this.lib.DownloadRefused("Slack file URL is not trusted");
    const response = await this.bot.transport.fetch(url, { headers: { Authorization: `Bearer ${this.bot.options.token}` }, signal, timeoutMs: 30_000, maxBytes: MAX_FILE + 1024 * 1024 }).catch((error: unknown) => { throw failedFile(this.lib, "download", error, url); });
    // A redirect is never followed (the token would go with it): it fails as an unreachable file does.
    if (REDIRECTS.has(response.status)) { await response.body?.cancel().catch(() => {}); throw new Error("Slack file download failed"); }
    if (!response.ok || !response.body) throw new this.lib.DownloadRefused("Slack file download was refused");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > MAX_FILE) throw new this.lib.DownloadRefused("Slack file exceeds 20 MB"); chunks.push(part.value); }
    } finally { await reader.cancel().catch(() => {}); }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes;
  }
  async sendAttachment(place: Place, attachment: OutgoingAttachment, signal?: AbortSignal): Promise<PostRef> {
    if (!attachment.bytes.length || attachment.bytes.length > MAX_FILE) throw this.lib.userError("Slack files must be between 1 byte and 20 MB");
    const where = await this.where(place);
    const upload = await this.bot.api.call<{ upload_url: string; file_id: string }>("files.getUploadURLExternal", { filename: attachment.name, length: attachment.bytes.length });
    const url = new URL(upload.upload_url);
    // Slack's upload host, files.slack.com, as Slack documents it and QA saw it: the only file host the plugin declares.
    if (url.protocol !== "https:" || url.hostname !== "files.slack.com" || url.username || url.password || url.port) throw new Error("Slack upload URL is not trusted");
    this.bot.uploadingTo(url.hostname);
    // The upload URL is authorized by itself: no token goes with it, and a redirect is not followed (it fails).
    const response = await this.bot.transport.fetch(url, { method: "POST", body: new Blob([attachment.bytes as BlobPart]), ...(signal ? { signal } : {}), timeoutMs: 60_000 }).catch((error: unknown) => { throw failedFile(this.lib, "upload", error, url); });
    if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error("Slack file upload failed"); }
    await this.bot.api.call("files.completeUploadExternal", { files: [{ id: upload.file_id, title: attachment.name }], channel_id: this.chat, ...where, initial_comment: escapeSlack(`${place.title}${attachment.caption ? `: ${attachment.caption}` : ""}`) });
    return `${this.prefix}.file.${upload.file_id}` as PostRef;
  }
}
