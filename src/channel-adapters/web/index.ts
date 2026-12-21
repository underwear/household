import { parsePlaceKey } from "../../core/channels";
import { HouseholdError } from "../../core/errors";
import { StatusGone, type Channel, type Choices, type HostInput, type InboundMessage, type MessageRef, type Place, type PostRef, type SenderRef, type StatusView } from "../../core/channel";
import { WEB_OWNER } from "./kind";

export { web, webChat, WEB_CHAT, WEB_OWNER } from "./kind";

/** The web chat's one person: its owner, as the channel refers to them (`isSender`). */
const OWNER_REF = "web.owner" as SenderRef;

/** A fresh handle of the web chat's: a message or a post; nothing is kept under it here. */
const minted = <T extends MessageRef | PostRef>() => `web.${crypto.randomUUID()}` as T;

/**
 * The web chat, a built-in channel: what Household posts is recorded by Household (`chat_messages`), so a post here
 * only mints its handle; what the host writes or presses (`host`, after the daemon authenticated it) comes in as its
 * owner's message, through Household's one path. A turn's status post and typing live in memory, for the page to
 * read (`host.live`). Every agent has its own place here; the channel has no inbox to post in.
 */
export class WebChannel implements Channel {
  readonly inbox = "Web chat";

  /** `house`: the workspace whose web chat it is (its pages' addresses name it). */
  constructor(private readonly house: string) {}
  private onMessage?: (message: InboundMessage) => Promise<string | void>;
  /** The refs of the owner's messages the channel was asked to remove while they went in (`removeMessage`). */
  private readonly withheld = new Set<MessageRef>();
  /** Each place's status post, by place id, and the place of each status post, by its ref. */
  private readonly statuses = new Map<string, { ref: PostRef; view: StatusView }>();
  private readonly statusPlaces = new Map<PostRef, string>();
  /** How many turns type in each place now, by place id. */
  private readonly typists = new Map<string, number>();

  readonly host: HostInput = {
    write: async (place, text) => {
      const ref = minted<MessageRef>();
      try {
        await this.take({ kind: "text", ref, place: this.own(place).id, from: { ref: OWNER_REF, name: "Owner" }, external: {}, text });
      } catch (error) {
        this.withheld.delete(ref); // its mark goes with it, taken or not: nothing is kept per message
        throw error;
      }
      return { ref, withheld: this.withheld.delete(ref) };
    },
    press: async (place, ref, index, label) =>
      this.take({ kind: "choice", ref: minted<MessageRef>(), place: this.own(place).id, from: { ref: OWNER_REF, name: "Owner" }, external: {}, answersTo: ref, index, label }),
    live: (place) => {
      const status = this.statuses.get(place.id);
      return { ...(status ? { status: { ref: status.ref, view: status.view } } : {}), typing: (this.typists.get(place.id) ?? 0) > 0 };
    },
  };

  /** The one owner of the web chat is the one the platform names (`implicitOwner`), as this channel refers to them. */
  isSender(ref: SenderRef, id: string): boolean {
    return id === WEB_OWNER && ref === OWNER_REF;
  }

  start(onMessage: (message: InboundMessage) => Promise<string | void>): void {
    this.onMessage = onMessage;
  }

  async stop(): Promise<void> {
    this.onMessage = undefined;
  }

  /** A message of the owner's, to Household; refused while the channel is not started (a reload between). */
  private take(message: InboundMessage): Promise<string | void> {
    const onMessage = this.onMessage;
    if (!onMessage) return Promise.reject(new HouseholdError("The web chat is not open right now: try again in a moment"));
    return onMessage(message);
  }

  /** An agent's own place: the only kind the web chat has. */
  private own(place: Place): Place {
    if (place.kind !== "pet-thread") throw new HouseholdError("The web chat has only each bot's own place");
    return place;
  }

  async post(place: Place, _text: string, _choices?: Choices): Promise<PostRef[]> {
    this.own(place);
    return [minted<PostRef>()];
  }

  async notice(place: Place, _text: string): Promise<PostRef[]> {
    this.own(place);
    return [minted<PostRef>()];
  }

  async quote(place: Place, _heading: string, _body: string): Promise<PostRef[]> {
    this.own(place);
    return [minted<PostRef>()];
  }

  async noticeReply(place: Place, _text: string, _to: PostRef): Promise<PostRef[]> {
    this.own(place);
    return [minted<PostRef>()];
  }

  async editPost(_place: Place, _ref: PostRef, _text: string, _choices?: Choices): Promise<void> {}

  async setChoices(_ref: PostRef, _choices: Choices): Promise<void> {}

  async resolve(_ref: PostRef, _outcome: string): Promise<void> {}

  async react(_ref: MessageRef | PostRef, _emoji: string | undefined): Promise<void> {}

  async delivered(_ref: MessageRef): Promise<void> {}

  async retitle(_place: Place): Promise<void> {}

  async ensurePlace(_place: Place): Promise<void> {}

  /**
   * The web admin's page of an agent's place, relative (`/workspaces/<workspace>/chat/<bot>`): Household attaches it
   * only under a notice in this channel (a messenger cannot open it).
   */
  async placeLink(place: Place): Promise<string | undefined> {
    const pet = place.kind === "pet-thread" ? parsePlaceKey(place.id)?.pet : undefined;
    return pet === undefined ? undefined : `/workspaces/${encodeURIComponent(this.house)}/chat/${encodeURIComponent(pet)}`;
  }

  /** Nothing of the owner's message was kept here: it is only marked, so `host.write` says it was withheld. */
  async removeMessage(ref: MessageRef): Promise<void> {
    this.withheld.add(ref);
  }

  async postStatus(place: Place, view: StatusView): Promise<PostRef> {
    const ref = minted<PostRef>();
    const before = this.statuses.get(place.id);
    if (before) this.statusPlaces.delete(before.ref);
    this.statuses.set(place.id, { ref, view });
    this.statusPlaces.set(ref, place.id);
    return ref;
  }

  async editStatus(ref: PostRef, view: StatusView): Promise<void> {
    const place = this.statusPlaces.get(ref);
    if (place === undefined) throw new StatusGone("that status post is gone");
    this.statuses.set(place, { ref, view });
  }

  async dropStatus(ref: PostRef): Promise<void> {
    const place = this.statusPlaces.get(ref);
    if (place === undefined) return;
    this.statusPlaces.delete(ref);
    if (this.statuses.get(place)?.ref === ref) this.statuses.delete(place);
  }

  /** The bot types in `place` until `signal` aborts (its turn ended). */
  async typing(place: Place, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    this.typists.set(place.id, (this.typists.get(place.id) ?? 0) + 1);
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    const left = (this.typists.get(place.id) ?? 1) - 1;
    if (left > 0) this.typists.set(place.id, left);
    else this.typists.delete(place.id);
  }
}
