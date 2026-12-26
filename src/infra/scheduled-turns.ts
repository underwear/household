import type { Database } from "bun:sqlite";
import type { AgentEvent } from "../core/agent-events";
import { taskPrompt } from "../core/cron";
import type { Message, MessageOrigin, MessageStatus } from "../core/message";
import type { TurnEvent, TurnTask } from "../core/plugin";
import { HouseholdError } from "../core/errors";
import type { AfterCommit } from "./after-commit";
import type { MessageStatusListeners } from "./message-status";

/*
 * Scheduled turns' core side in the database (p5-design.md §3.4, D7, M7): what `ctx.turns` and core's own scheduled
 * tasks stand on. A turn is a message of its origin (`cron`) that core writes, with the `household-task` frame core
 * renders (`taskPrompt`: the caps and the withholding of a tagged body are core's), in the caller's transaction when there
 * is one (`AfterCommit`: a savepoint joining it), and admits to its bot's mailbox only once that committed. Its owner
 * learns its status changes and its agent's events after commit, in order, at most once, never inside core's
 * transaction: a listener's throw never rolls a status change back. `status` is the truth a listener reconciles with.
 */

/** A turn's text as core frames it: the task, the household's zone it is shown in, and the time it is queued. */
export interface FramedTask extends TurnTask {
  timezone: string;
  now: number;
}

/** The most of an agent's answer, error and tool name a `TurnEvent` carries. */
const ANSWER_MAX = 32_000;
const ERROR_MAX = 4000;
const TOOL_MAX = 200;

type Listener = { hear(event: TurnEvent): void; failed?(error: unknown): void };
/** The most agent events kept for an origin no one listens to (`turn_events_kept`): the oldest go first past it. */
const KEPT_MAX = 10_000;
/** The origins of scheduled turns, whose agents' events are kept while no one listens: core's (`cron`). */
const TURN_ORIGINS: readonly MessageOrigin[] = ["cron"];

export class ScheduledTurns {
  private readonly listeners = new Map<MessageOrigin, Set<Listener>>();
  /** The origins whose status changes are followed (`statuses.on`, once each: those listeners are never removed). */
  private readonly followed = new Set<MessageOrigin>();

  constructor(
    private readonly db: Database,
    private readonly commits: AfterCommit,
    private readonly statuses: MessageStatusListeners,
    private readonly now: () => number = Date.now,
    /** The origins of scheduled turns: their agents' events are kept while no one listens (`replay`). */
    private readonly origins: readonly MessageOrigin[] = TURN_ORIGINS,
  ) {}

  /**
   * A turn of `origin` for `bot` of `house`: its message written (`received`) with the frame of `task`, inside the
   * transaction under way when there is one; `admit` given the message once that committed (never when it rolls back).
   */
  schedule(origin: MessageOrigin, house: string, bot: string, task: FramedTask, admit?: (message: Message) => void): Message {
    return this.commits.run(() => {
      // The body is the bot's own prose, not a command the scheduler runs.
      const text = taskPrompt({ id: task.id, name: task.name, body: task.body, scheduled: task.scheduled, timezone: task.timezone, repeat: task.repeat, now: task.now });
      const { id } = this.db.query<{ id: number }, [string, string, string, string]>("INSERT INTO messages (house, pet, text, status, origin) VALUES (?, ?, ?, 'received', ?) RETURNING id").get(house, bot, text, origin)!;
      const message = { id, text, status: "received", origin } satisfies Message;
      if (admit) this.commits.defer(() => admit(message));
      return message;
    });
  }

  /** The statuses of the messages of `origin` among `ids`; one of another origin, or none, is left out. */
  status(origin: MessageOrigin, ids: readonly number[]): Record<number, MessageStatus> {
    const wanted = [...new Set(ids.filter((id) => Number.isSafeInteger(id)))];
    const result: Record<number, MessageStatus> = {};
    for (let at = 0; at < wanted.length; at += 500) {
      const chunk = wanted.slice(at, at + 500);
      const rows = this.db.query<{ id: number; status: MessageStatus }, (string | number)[]>(`SELECT id, status FROM messages WHERE origin = ? AND id IN (${chunk.map(() => "?").join(",")})`).all(origin, ...chunk);
      for (const row of rows) result[row.id] = row.status;
    }
    return result;
  }

  /**
   * `hear` is told each `TurnEvent` of `origin` from now on, after commit, in order; a throw of it is `failed`'s, the
   * others still told. Resolves to what stops it.
   */
  on(origin: MessageOrigin, hear: (event: TurnEvent) => void, failed?: (error: unknown) => void): () => void {
    this.follow(origin);
    const listener: Listener = { hear, ...(failed ? { failed } : {}) };
    const set = this.listeners.get(origin) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(origin, set);
    // Events kept while no one listened come first (`replay`): until they are told, new ones are kept behind them, so
    // the order holds (P5.4 re-review, m4). None kept: nothing to wait for.
    if (this.keeps() && this.db.query<{ one: number }, [string]>("SELECT 1 AS one FROM turn_events_kept WHERE origin = ? LIMIT 1").get(origin) !== null) this.replaying.add(origin);
    else this.replaying.delete(origin);
    return () => { set.delete(listener); };
  }

  /**
   * What a bot's agent did with the turns `ids` (Delivery): it took them (`prompt-accepted`), finished, failed, or a
   * Household tool failed in them. Told to each one's origin's listeners, after the transaction under way if any.
   */
  agentEvent(ids: readonly number[], event: AgentEvent): void {
    const told = turnEventOf(event);
    if (!told || ids.length === 0) return;
    const at = new Date(this.now()).toISOString();
    const origins = this.originsOf(ids);
    for (const id of ids) {
      const origin = origins.get(id);
      if (origin === undefined) continue;
      const turn = { message: id, at, ...told };
      // No one listening (the origin's plugin off, failed, not on yet), or events kept before still to be told: kept
      // for it, bounded, behind those, until it is told them.
      if (!this.listeners.get(origin)?.size || this.replaying.has(origin)) {
        if (this.origins.includes(origin)) this.keep(origin, turn);
        continue;
      }
      this.commits.defer(() => this.emit(origin, turn as TurnEvent));
    }
  }

  /**
   * Whether the table of kept events is there (plugin-host's, an optional owner: its step may have failed or be newer):
   * without it nothing is kept, and nothing of a delivery or a deletion fails for it.
   */
  private keeps(): boolean {
    this.keepsTable ??= this.db.query<{ one: number }, []>("SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'turn_events_kept'").get() !== null;
    return this.keepsTable;
  }
  private keepsTable?: boolean;
  /** The origins whose kept events are still to be told (`replay`): new ones are kept behind them meanwhile. */
  private readonly replaying = new Set<MessageOrigin>();

  /** The events kept of `bot` of `house`'s turns gone (its deletion, inside the records' transaction). */
  forgetKept(house: string, bot: string): void {
    if (this.keeps()) this.db.run("DELETE FROM turn_events_kept WHERE message IN (SELECT id FROM messages WHERE house = ? AND pet = ?)", [house, bot]);
  }

  private keep(origin: MessageOrigin, event: { message: number; kind: "started" | "finished" | "failed" | "tool-failed"; text?: string; at: string }): void {
    if (!this.keeps()) return;
    this.commits.run(() => {
      this.db.run("INSERT INTO turn_events_kept (origin, message, kind, text, at) VALUES (?, ?, ?, ?, ?)", [origin, event.message, event.kind, event.text ?? null, event.at]);
      this.db.run("DELETE FROM turn_events_kept WHERE origin = ?1 AND id <= (SELECT id FROM turn_events_kept WHERE origin = ?1 ORDER BY id DESC LIMIT 1 OFFSET ?2)", [origin, KEPT_MAX]);
    });
  }

  /**
   * The agents' events of `origin`'s turns kept while no one listened, told now to its listeners in the order they came,
   * each told and taken out together (one transaction, which a listener's own writes join), so none is lost or told
   * twice (P5.4 re-review, M8). A listener that throws stops it there and throws on: that event and the rest stay kept,
   * nothing more waits behind them in this run (M11: its owner's activation fails, its origin still held, and the next one
   * tells them all, in order). Kept still when no one listens yet. How many were told.
   */
  replay(origin: MessageOrigin): number {
    if (!this.listeners.get(origin)?.size || !this.keeps()) return 0;
    let told = 0;
    for (;;) {
      const row = this.db.query<{ id: number; message: number; kind: string; text: string | null; at: string }, [string]>("SELECT id, message, kind, text, at FROM turn_events_kept WHERE origin = ? ORDER BY id LIMIT 1").get(origin);
      if (!row) break;
      const kind = row.kind as "started" | "finished" | "failed" | "tool-failed";
      const event: TurnEvent = { message: row.message, kind, ...(row.text === null ? {} : { text: row.text }), at: row.at };
      try {
        this.commits.run(() => {
          for (const listener of [...(this.listeners.get(origin) ?? [])]) listener.hear(event);
          this.db.run("DELETE FROM turn_events_kept WHERE id = ?", [row.id]);
        });
      } catch (error) {
        this.replaying.delete(origin);
        const left = this.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM turn_events_kept WHERE origin = ?").get(origin)!.n;
        throw new HouseholdError(`${left} of its turns' events kept while it was off could not be told (${error instanceof Error ? error.message : String(error)}): they stay kept, told when it is next turned on`);
      }
      told++;
    }
    this.replaying.delete(origin);
    return told;
  }


  /** The status changes of `origin`'s messages, followed once: each told after its transaction commits. */
  private follow(origin: MessageOrigin): void {
    if (this.followed.has(origin)) return;
    this.followed.add(origin);
    this.statuses.on(origin, ({ id, to }) => {
      // A status change while kept events wait to be told is not told (the reconcile after them catches the run up).
      if (!this.listeners.get(origin)?.size || this.replaying.has(origin)) return undefined;
      const event: TurnEvent = { message: id, kind: "status", to, at: new Date(this.now()).toISOString() };
      this.commits.defer(() => this.emit(origin, event));
      return undefined;
    });
  }

  private emit(origin: MessageOrigin, event: TurnEvent): void {
    for (const listener of [...(this.listeners.get(origin) ?? [])]) {
      try {
        listener.hear(event);
      } catch (error) {
        try { listener.failed?.(error); } catch { /* its failure handler is its own */ }
      }
    }
  }

  private originsOf(ids: readonly number[]): Map<number, MessageOrigin> {
    const found = new Map<number, MessageOrigin>();
    const wanted = [...new Set(ids.filter((id) => Number.isSafeInteger(id)))];
    for (let at = 0; at < wanted.length; at += 500) {
      const chunk = wanted.slice(at, at + 500);
      for (const row of this.db.query<{ id: number; origin: MessageOrigin }, number[]>(`SELECT id, origin FROM messages WHERE id IN (${chunk.map(() => "?").join(",")})`).all(...chunk)) found.set(row.id, row.origin);
    }
    return found;
  }
}

/** An agent's event as a turn's (`TurnEvent` without its message and time), or undefined for one no turn is told. */
function turnEventOf(event: AgentEvent): { kind: "started" | "finished" | "failed" | "tool-failed"; text?: string } | undefined {
  switch (event.kind) {
    case "prompt-accepted": return { kind: "started" };
    case "turn-finished": return { kind: "finished", text: event.text.slice(0, ANSWER_MAX) };
    case "turn-failed": return { kind: "failed", text: event.error.slice(0, ERROR_MAX) };
    case "tool-finished": return event.failed ? { kind: "tool-failed", text: event.tool.slice(0, TOOL_MAX) } : undefined;
    default: return undefined;
  }
}
