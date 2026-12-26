import type { AgentEvent } from "./agent-events";
import { batchable, joins, type Message } from "./message";

/** idle: waits for input. busy: working (pasting is fine, the agent queues it). dialog: pasting would answer it. */
export type Activity = "idle" | "busy" | "dialog";

/**
 * What to hand out next: one message, or several that go as one (a batch, see `joins`). `complete`: nothing
 * more may join it (it is full, something else waits behind it, or a boundary closed it); otherwise the next
 * message to arrive still might.
 */
export interface Next {
  messages: Message[];
  complete: boolean;
  digest?: boolean;
}

/**
 * A pet's activity, followed from its events, and the messages waiting for it. Messages may be handed out
 * whenever no dialog is open: text pasted into a dialog is lost and its Enter answers the dialog. A dialog
 * closes only on `dialog-closed`: other events may come from the agent's background work while it waits.
 */
export class PetInbox {
  private current: Exclude<Activity, "dialog"> = "idle";
  private dialog = false;
  private readonly waiting: Message[] = [];
  /** Ids of messages no later one may join: boundaries the queue does not show (`close`). */
  private readonly closed = new Set<number>();
  private readonly catchup = new Set<number>();
  /**
   * The origins held now (p5-design.md §3.4, N1): their plugin is off or failed. Their messages stay waiting, in place,
   * and `next` passes over them: none is handed out, and none stands at the head for what waits behind it.
   */
  private readonly held = new Set<string>();

  get activity(): Activity {
    return this.dialog ? "dialog" : this.current;
  }

  /** Everything waiting, held messages included (what status and log lines count). */
  get size(): number {
    return this.waiting.length;
  }

  /** What waits and may go: the messages of an origin not held (what a retry or a flush is scheduled for). */
  get deliverable(): number {
    return this.held.size === 0 ? this.waiting.length : this.waiting.filter((message) => !this.held.has(message.origin)).length;
  }

  /** Holds the messages of `origin`: they stay waiting, and nothing of them is handed out until `release`. */
  hold(origin: string): void {
    this.held.add(origin);
  }

  /** Lets the messages of `origin` go again, in their places. */
  release(origin: string): void {
    this.held.delete(origin);
  }

  /** Whether any of these is of an origin held now (picked before it was held: not to be handed out). */
  masks(messages: readonly Pick<Message, "origin">[]): boolean {
    return this.held.size > 0 && messages.some(({ origin }) => this.held.has(origin));
  }

  /** What waits now, in order (a copy). */
  queued(): readonly Message[] {
    return [...this.waiting];
  }

  /**
   * Updates the activity; false when the event changes nothing worth recording: a dialog closing while none
   * is open (adapters close on every turn end), or opening while one already is (agents may report it twice).
   */
  observe(event: AgentEvent): boolean {
    if (event.kind === "dialog-closed") {
      if (!this.dialog) return false;
      this.dialog = false;
      return true;
    }
    if (event.kind === "dialog-opened") {
      if (this.dialog) return false;
      this.dialog = true;
      // A child may ask after the main turn has already ended; it does not make the main session busy.
      // Neither does a dialog only seen on screen: no hook names its turn, so no Stop is sure to end it,
      // and the idle probe before scheduled and inbox prompts already guards a session that is still working.
      if (!event.agent && event.dialog !== "unknown") this.current = "busy";
      return true;
    }
    this.current = next(this.current, event);
    return true;
  }

  /** A turn from before Household restarted goes on (no event says so; the agent's session ran on through it). */
  resumed(): void {
    if (!this.dialog) this.current = "busy";
  }

  /** The agent was stopped (no event says so): it waits for input, no dialog open. */
  stopped(): void {
    this.current = "idle";
    this.dialog = false;
  }

  push(message: Message, catchup = false): void {
    this.waiting.push(message);
    if (catchup && message.origin === "inbox") this.catchup.add(message.id);
  }

  /** Put a still-queued startup task before messages received while its session was starting. */
  prioritize(ref: Message["ref"]): void {
    const index = this.waiting.findIndex(message => message.ref === ref);
    if (index > 0) this.waiting.unshift(...this.waiting.splice(index, 1));
  }

  /** Pending external events accumulated while delivery was unavailable. */
  markInboxCatchup(): void {
    for (const message of this.waiting) if (message.origin === "inbox") this.catchup.add(message.id);
  }

  /**
   * The messages to deliver now, together: the first waiting one, and those right behind it that join it, at
   * most `max`. None while a dialog is open. They stay queued until `delivered()`. Messages of a held origin are
   * passed over as if they were not there (a boundary after one stays after the message before it).
   */
  next(max: number): Next {
    const { waiting, ends } = this.open();
    const first = waiting[0];
    if (this.dialog || !first || ((first.origin === "cron" || first.origin === "inbox") && this.current !== "idle")) return { messages: [], complete: true };
    if (first.origin === "inbox" && this.catchup.has(first.id) && first.header && first.place) {
      const messages: Message[] = [];
      const groups = new Set<string>();
      for (const [i, message] of waiting.entries()) {
        if (message.origin !== "inbox" || !message.header || message.place !== first.place || messages.length >= 500) break;
        const group = String(message.header.channel.meta?.inbox ?? message.header.from.id);
        if (!groups.has(group) && groups.size >= 30) break;
        groups.add(group); messages.push(message);
        if (ends(i)) break;
      }
      return { messages, complete: true, digest: true };
    }
    let count = 1;
    while (count < max && count < waiting.length && !ends(count - 1) && joins(first, waiting[count]!)) count += 1;
    // Nothing more can join: it is full, something else waits behind it, a boundary closed it, or it is no batch.
    const blocked = count === max || count < waiting.length || ends(count - 1) || !batchable(first);
    return { messages: waiting.slice(0, count), complete: blocked };
  }

  /**
   * What waits and may go, in order (the whole queue while nothing is held), and whether a boundary follows its message
   * `i` (`close`): one after a held message is after the last message before it that may go.
   */
  private open(): { waiting: Message[]; ends: (i: number) => boolean } {
    const { closed, held } = this;
    if (held.size === 0) return { waiting: this.waiting, ends: (i) => closed.has(this.waiting[i]!.id) };
    const waiting: Message[] = [];
    const ends = new Set<number>();
    for (const message of this.waiting) {
      if (!held.has(message.origin)) waiting.push(message);
      if (closed.has(message.id) && waiting.length > 0) ends.add(waiting.length - 1);
    }
    return { waiting, ends: (i) => ends.has(i) };
  }

  /** What waits now goes on its own, joined by nothing that comes later (e.g. after a message that was refused). */
  close(): void {
    const last = this.waiting.at(-1);
    if (last) this.closed.add(last.id);
  }

  /**
   * These messages were handed out: they leave the queue, by id (never a count from its head: what waits may have
   * changed while they were sent, one withdrawn, another put first).
   */
  delivered(handed: readonly Pick<Message, "id">[]): void {
    const ids = new Set(handed.map(({ id }) => id));
    for (let i = this.waiting.length - 1; i >= 0; i--) {
      const { id } = this.waiting[i]!;
      if (!ids.has(id)) continue;
      this.waiting.splice(i, 1);
      // A boundary after it stays a boundary after the one before it (as `withdraw` keeps it).
      if (this.closed.delete(id) && i > 0 && !ids.has(this.waiting[i - 1]!.id)) this.closed.add(this.waiting[i - 1]!.id);
      this.catchup.delete(id);
    }
  }

  /** Whether all of these are still waiting (none withdrawn or handed out since they were picked). */
  holds(messages: readonly Pick<Message, "id">[]): boolean {
    return messages.every(({ id }) => this.waiting.some((waiting) => waiting.id === id));
  }

  /** Takes the waiting messages `match` picks out of the queue (never one handed out already): they are not to come. */
  withdraw(match: (message: Message) => boolean): Message[] {
    const taken: Message[] = [];
    for (let i = this.waiting.length - 1; i >= 0; i--) {
      if (!match(this.waiting[i]!)) continue;
      const [message] = this.waiting.splice(i, 1);
      // A boundary after it stays a boundary after the one before it.
      if (this.closed.delete(message!.id) && i > 0) this.closed.add(this.waiting[i - 1]!.id);
      this.catchup.delete(message!.id);
      taken.unshift(message!);
    }
    return taken;
  }

  /** Changes the text of a message still waiting; false when it is not waiting (any more). */
  replace(id: number, text: string): boolean {
    const message = this.waiting.find((waiting) => waiting.id === id);
    if (message) message.text = text;
    return message !== undefined;
  }
}

function next(current: Exclude<Activity, "dialog">, event: AgentEvent): Exclude<Activity, "dialog"> {
  // Background tools do not occupy the main session's input. In particular, they must not revoke a
  // scheduled prompt's idle check between its paste and Enter. Their dialogs still block input above.
  if ((event.kind === "tool-started" || event.kind === "tool-finished") && event.agent) return current;
  // A session that goes on (compacted mid-turn) is as busy as it was.
  if (event.kind === "notification" || event.kind === "tool-review") return current;
  if (event.kind === "session-started" && event.continues) return current;
  return ["session-started", "turn-finished", "turn-failed"].includes(event.kind) ? "idle" : "busy";
}
