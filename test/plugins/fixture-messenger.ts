import type { Attachment, Channel, FileRef, Choices, InboundMessage, MessageRef, OutgoingAttachment, Place, PostRef, SenderRef, StatusView } from "../../src/plugin-api";
import type { Contributions, DescribedKind, HouseholdPlugin, PluginContext, PluginLib, PluginWantedChannel } from "../../src/plugin-api";

/*
 * A messenger plugin written only against the plugin API (`ctx`, `lib`), over a fake platform held in memory: "Rooms".
 * The contract suite runs on it as on today's adapters (a local messenger must meet O1–O8 too), and the setup routes'
 * tests use its setup. Its platform is the test's: it records what the channel sends, and the test plays the people.
 */

/** What the fake platform holds and does: rooms of messages, people who write and press, and its own refusals. */
export class RoomsPlatform {
  /** Every call the channel made, in order: its method and arguments (the bot token named by its id only). */
  readonly calls: { method: string; room?: string; text?: string; buttons?: Choices; data?: string; html?: boolean }[] = [];
  /** Messages the bot posted, by id. */
  readonly posted = new Map<number, { room: string; text: string; buttons?: Choices }>();
  /** The next answers to a send: a number is a rate limit for that many seconds (the platform's 429). */
  readonly refusals: number[] = [];
  /** The bytes of each file the bot sent, in order. */
  readonly uploads: Uint8Array[] = [];
  /** Files people sent, by id: their bytes. */
  readonly files = new Map<string, Uint8Array>();
  /** The bots it knows, by token: their id and name. */
  readonly bots = new Map<string, { id: string; name: string }>([["room-token-aaaa-1111", { id: "1111", name: "@rooms_bot" }]]);
  /** Each running poll, by bot id: what it hands updates to. */
  readonly listeners = new Map<string, (update: RoomUpdate) => void>();
  /** How long a poll takes to notice it was told to stop (a long poll under way), ms. */
  pollEndMs = 50;
  /** Values the plugin marks as secrets as it activates (`ctx.secrets.mark`). */
  readonly marked: string[] = [];
  /** When set, `notice` throws `lib.userError` with these words before it returns a promise (synchronously). */
  noticeThrows?: string;
  /** When set, `noticePosts` (synchronous) throws `lib.userError` with these words. */
  noticePostsThrows?: string;
  private nextId = 100;

  send(room: string, text: string, buttons?: Choices, html?: boolean): number {
    this.calls.push({ method: "send", room, text, ...(buttons ? { buttons } : {}), ...(html ? { html } : {}) });
    const refusal = this.refusals.shift();
    if (refusal !== undefined) throw Object.assign(new Error("too many requests"), { retryAfter: refusal });
    const id = this.nextId++;
    this.posted.set(id, { room, text, ...(buttons ? { buttons } : {}) });
    return id;
  }

  /** A person's update, to the bot's poll (if one runs). */
  deliver(bot: string, update: RoomUpdate): void {
    this.listeners.get(bot)?.(update);
  }
}

/** What the platform sends a poll: a person's message, a press (on a message, with the button's data), a forward. */
export type RoomUpdate =
  | { type: "message"; room: string; id: number; user: { id: string; name: string }; text: string; forwardedFrom?: string; file?: { id: string; size: number; name: string }; replyTo?: string }
  | { type: "press"; room: string; message: number; user: { id: string; name: string }; data: string }
  | { type: "future"; room: string; id: number; user: { id: string; name: string } }
  /** A misbehaving plugin's press: it names whatever post it likes (another channel's), not one from the envelope. */
  | { type: "forged-press"; room: string; answersTo: string; user: { id: string; name: string } }
  /** A reaction on the message or post `on` names (the plugin's own ref, or whatever ref it likes: another channel's). */
  | { type: "reaction"; room: string; id: number; on: string; user: { id: string; name: string }; emoji: string };

/** The largest file the platform lets a bot download: the kind's `maxDownload`. */
export const ROOMS_MAX_DOWNLOAD = 1024;
/** How a notice starts: Household's voice, which no bot text may carry (O3). */
export const ROOMS_NOTICE = "🏠 Household:";

/**
 * The Rooms plugin module over `platform`: its manifest is `roomsManifest`'s. `group`: it has a second kind,
 * `rooms-group`, a room several bots share (audience group: one shared conversation, a bot addressed by what names it).
 */
export function roomsPlugin(platform: RoomsPlatform, options: { group?: true } = {}): HouseholdPlugin {
  return {
    describe(lib: PluginLib) {
      const kind = (name: string, audience: "private" | "group", label: string): DescribedKind => ({
        spec: { kind: name, platform: "rooms", audience, label, description: "A room on Rooms.", chat: { key: "chat", label: "Room" }, fields: [{ key: "token", label: "Bot token", secret: true }] },
        schema: lib.z.strictObject({ chat: lib.z.string(), token: lib.z.string() }),
        checks: {
          token: {
            accept: async (value: string) => {
              const bot = platform.bots.get(value.trim());
              if (!bot) throw lib.userError("Rooms does not know this bot token");
              return { value: value.trim(), identity: bot.id, shown: bot.name };
            },
            identityOf: (value: string) => platform.bots.get(value)?.id,
            describe: (value: string) => platform.bots.get(value)?.name ?? null,
          },
        },
      });
      return {
        messenger: {
          platforms: [{ platform: "rooms", label: "Rooms", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "Rooms user id" }, valid: (id: string) => /^u\d+$/.test(id), botOf: (token: string) => platform.bots.get(token)?.id }],
          kinds: [kind("rooms-chat", "private", "Rooms chat"), ...(options.group ? [kind("rooms-group", "group", "Rooms group")] : [])],
        },
      };
    },
    activate(ctx: PluginContext): Contributions {
      const lib = ctx.lib;
      platform.marked.forEach((value, at) => ctx.secrets.mark(`rooms/marked/${at}`, value));
      const channels = new Map<string, { token: string; channel: RoomsChannel }>();
      const ctxNet = ctx; // its own ctx: timers, messenger locks
      class RoomsChannel implements Channel {
        readonly inbox = "Lobby";
        private onMessage?: (message: InboundMessage) => Promise<string | void>;
        private release?: () => void;
        private readonly stopper = new AbortController();
        private polling?: Promise<void>;
        constructor(private readonly token: string, private readonly room: string, private readonly name: string) {}
        private get bot() { return platform.bots.get(this.token)!; }
        isSender(ref: SenderRef, id: string): boolean { return ref === `rooms:${id}`; }
        start(onMessage: (message: InboundMessage) => Promise<string | void>): void {
          this.onMessage = onMessage;
          this.polling = (async () => {
            this.release = await ctxNet.messenger!.holdBot(this.bot.id, { words: () => `${this.name}'s poller` }, this.stopper.signal);
            if (!this.release || this.stopper.signal.aborted) return;
            platform.listeners.set(this.bot.id, (update) => void this.take(update));
          })();
        }
        async stop(): Promise<void> {
          this.stopper.abort();
          platform.listeners.delete(this.bot.id);
          // A long poll under way notices the stop a moment later; the lock goes once it has.
          await this.polling;
          await new Promise((resolve) => setTimeout(resolve, platform.pollEndMs));
          this.release?.();
        }
        private async take(update: RoomUpdate): Promise<void> {
          if (update.room !== this.room || !this.onMessage) return;
          const from = { ref: `rooms:${update.user.id}` as SenderRef, name: update.user.name };
          if (update.type === "press") {
            // The press names its message by the platform's envelope; the button's data is only its index (O1, O2).
            const index = /^\d{1,3}$/.test(update.data) ? Number(update.data) : Number.NaN;
            const shown = platform.posted.get(update.message)?.buttons?.flat();
            if (!Number.isSafeInteger(index) || !shown || index < 0 || index >= shown.length) return;
            await this.onMessage({ kind: "choice", ref: `m:${update.message}:press` as MessageRef, from, external: {}, answersTo: `p:${update.message}` as PostRef, index, label: shown[index]! });
            return;
          }
          if (update.type === "forged-press") {
            await this.onMessage({ kind: "choice", ref: `m:forged:${update.answersTo}` as MessageRef, from, external: {}, answersTo: update.answersTo as PostRef, index: 0, label: "Pasta" });
            return;
          }
          if (update.type === "reaction") {
            await this.onMessage({ kind: "reaction", ref: `m:${update.id}:reaction` as MessageRef, from, external: {}, on: update.on as MessageRef, added: [update.emoji], removed: [] });
            return;
          }
          if (update.type === "future") {
            await this.onMessage({ kind: "unsupported", ref: `m:${update.id}` as MessageRef, from, external: {}, what: "something new" });
            return;
          }
          const attachments: Attachment[] | undefined = update.file ? [{ kind: "document", name: update.file.name, size: update.file.size, file: update.file.id as FileRef }] : undefined;
          await this.onMessage({ kind: "text", ref: `m:${update.id}` as MessageRef, from, external: update.forwardedFrom ? { forwardedFrom: update.forwardedFrom } : {}, text: update.text, ...(update.forwardedFrom ? { relayed: true as const } : {}), ...(attachments ? { attachments } : {}), ...(update.replyTo ? { replyTo: update.replyTo as MessageRef } : {}) });
        }
        /** One send, a short rate limit waited out (at most 3 times, never past 30 s), a longer one `RateLimited` (O7). */
        private async send(place: Place, text: string, buttons?: Choices, html?: boolean): Promise<PostRef> {
          if (place.kind !== "pet-thread" && place.kind !== "house-inbox" && place.kind !== "topic") place = { ...place, kind: "topic" };
          for (let attempt = 1; ; attempt++) {
            try { return `p:${platform.send(this.room, text, buttons, html)}` as PostRef; } catch (error) {
              const wait = (error as { retryAfter?: number }).retryAfter;
              if (wait === undefined) throw error;
              if (wait > 30 || attempt >= 3) throw new lib.RateLimited(wait * 1000);
              await ctxNet.timers.sleep(wait * 1000);
            }
          }
        }
        /** A bot's text never opens as Household's voice (O3). */
        private own(text: string) { return text.startsWith(ROOMS_NOTICE) ? `​${text}` : text; }
        async post(place: Place, text: string, choices?: Choices): Promise<PostRef[]> { return [await this.send(place, this.own(text), choices)]; }
        notice(place: Place, text: string, choices?: Choices): Promise<PostRef[]> {
          if (platform.noticeThrows !== undefined) throw lib.userError(platform.noticeThrows);
          return this.send(place, `${ROOMS_NOTICE} ${text}`, choices, true).then((ref) => [ref]);
        }
        noticePosts(): number {
          if (platform.noticePostsThrows !== undefined) throw lib.userError(platform.noticePostsThrows);
          return 1;
        }
        async setChoices(ref: PostRef, choices: Choices): Promise<void> { platform.calls.push({ method: "buttons", data: ref, buttons: choices }); const post = platform.posted.get(Number(ref.slice(2))); if (post) post.buttons = choices; }
        async resolve(ref: PostRef, outcome: string): Promise<void> { platform.calls.push({ method: "resolve", data: ref, text: outcome }); const post = platform.posted.get(Number(ref.slice(2))); if (post) delete post.buttons; }
        async postStatus(place: Place, view: StatusView): Promise<PostRef> { return this.send(place, view.state === "working" ? view.line : view.title); }
        async editStatus(): Promise<void> {}
        async dropStatus(): Promise<void> {}
        async delivered(ref: MessageRef): Promise<void> { platform.calls.push({ method: "seen", data: ref }); }
        async react(ref: MessageRef | PostRef, emoji: string | undefined): Promise<void> { platform.calls.push({ method: "react", data: `${ref} ${emoji ?? ""}` }); }
        async retitle(): Promise<void> {}
        async download(attachment: Attachment, signal: AbortSignal): Promise<Uint8Array> {
          if ((attachment.size ?? 0) > ROOMS_MAX_DOWNLOAD) throw new lib.DownloadRefused(`over ${ROOMS_MAX_DOWNLOAD} bytes`);
          signal.throwIfAborted();
          const bytes = platform.files.get(attachment.file);
          if (!bytes) throw new lib.DownloadRefused("gone");
          if (bytes.byteLength > ROOMS_MAX_DOWNLOAD) throw new lib.DownloadRefused(`over ${ROOMS_MAX_DOWNLOAD} bytes`);
          return bytes;
        }
        async sendAttachment(place: Place, attachment: OutgoingAttachment): Promise<PostRef> {
          platform.calls.push({ method: "file", room: this.room, text: `${attachment.name}:${attachment.bytes.byteLength}` });
          platform.uploads.push(Uint8Array.from(attachment.bytes));
          return this.send(place, attachment.caption ?? attachment.name);
        }
      }
      return {
        messenger: {
          reconcile(wanted: readonly PluginWantedChannel[]) {
            const out = new Map<string, unknown>();
            const next = new Map<string, { token: string; channel: RoomsChannel }>();
            for (const each of wanted) {
              const token = each.config.token;
              if (!platform.bots.has(token)) { out.set(each.id, { problem: "Rooms does not know its bot token" }); continue; }
              const before = channels.get(each.id);
              const channel = before?.token === token ? before.channel : new RoomsChannel(token, each.config.chat, `workspace ${each.house.name}'s channel ${each.name}`);
              next.set(each.id, { token, channel });
              out.set(each.id, { channel });
            }
            channels.clear();
            for (const [id, each] of next) channels.set(id, each);
            return out;
          },
          setup: {
            async botName(token: string) { return `${platform.bots.get(token)?.name ?? "?"}\n<b>(the bot)</b>`; },
            async checkChat(_token: string, chat: string) { return { id: chat, title: `Room ${chat}`, problems: chat === "r-closed" ? ["the room is closed to bots"] : [] }; },
            async resolveChat(fields: Record<string, string>, member: string) { return { chat: `dm-${member}`, owner: member, url: `https://rooms.example/${fields.token === undefined ? "x" : "dm"}/${member}` }; },
            async watch(token: string, options: { kind: string; group: boolean; signal: AbortSignal; timeoutMs: number; onContact(contact: { id: string; name: string; username?: string }): void }) {
              const bot = platform.bots.get(token)!;
              let stopped = false;
              const release = await ctxNet.messenger!.takeBot(bot.id, { kind: "setup", stop: () => { stopped = true; } }, options.signal);
              try {
                const found = await new Promise<boolean>((resolve) => {
                  const timer = setTimeout(() => resolve(false), options.timeoutMs);
                  options.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(false); }, { once: true });
                  platform.listeners.set(bot.id, (update) => {
                    if (stopped || update.type !== "message") return;
                    options.onContact({ id: update.user.id, name: `${update.user.name}\u0007`, username: "someone" });
                    clearTimeout(timer);
                    resolve(true);
                  });
                });
                return found ? "done" : "timeout";
              } finally {
                platform.listeners.delete(bot.id);
                release();
              }
            },
          },
        },
      };
    },
  };
}

/** The Rooms plugin's manifest (package.json's value), bundled: id `rooms` (`group`: with its group kind, `roomsPlugin`'s). */
export const roomsManifest = (options: { group?: true } = {}) => ({
  name: "household-plugin-rooms", version: "1.0.0", type: "module", private: true,
  household: { id: "rooms", label: "Rooms", description: "A fake messenger.", entry: { daemon: "./daemon.ts" }, grants: ["messenger"], provides: { platforms: ["rooms"], channelKinds: ["rooms-chat", ...(options.group ? ["rooms-group"] : [])] }, defaultEnabled: true },
});
