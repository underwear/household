import { HouseholdError } from "../core/errors";
import type { Message, MessageOrigin, MessageStatus } from "../core/message";
import type { TurnEvent, TurnTask } from "../core/plugin";
import type { ScheduledTurns } from "../infra/scheduled-turns";
import type { AdoptFrom, TurnTargetStore } from "../infra/turn-targets";

/*
 * Scheduled turns, core's side (p5-design.md §3.4, D7): what `ctx.turns` (app/plugin-host.ts) asks of core, apart from
 * its handles. Which bot a target names and whether it may get a turn now are decided here, never by a plugin: a target
 * is a row core issued (infra/turn-targets.ts), checked by plugin, bot and live incarnation at every use; a turn is
 * written and framed by core (infra/scheduled-turns.ts) and admitted after commit.
 */

/** Whether a bot may get a scheduled turn: `ready`; `waiting` (configured, not runnable now); `gone` (no such bot with scheduled tasks). */
export type TurnReadiness = "ready" | "waiting" | "gone";

export interface TurnsDeps {
  store: Pick<ScheduledTurns, "schedule" | "status" | "on" | "replay">;
  targets: Pick<TurnTargetStore, "issue" | "get" | "targetless" | "targetlessPairs">;
  /**
   * The bot's side (today's predicate, `daemon.ts`): `gone` unless it is configured with scheduled tasks (a bot, placed
   * or unavailable); `waiting` unless it is placed, enabled, not suspended or held, and its name active; else `ready`.
   */
  bot(house: string, bot: string): TurnReadiness;
  /** Whether the origin's messages are held now (its plugin off or failed, `Delivery.holdOrigin`). */
  originHeld(origin: MessageOrigin): boolean;
  /** A turn committed: into its bot's mailbox (`Delivery.acceptScheduled`). */
  admit(house: string, bot: string, message: Message): void;
  /** The household's timezone as applied now: what a turn's frame shows its local time in. */
  timezone(): string;
  /** The bot's live incarnation. */
  incarnationOf(house: string, bot: string): string | undefined;
  /**
   * Whether the bot's name is cleared of what a deletion, a helper or a home under its name could still hold (the
   * daemon's checks before it makes or revives an identity: `nameInUse`). Adoption never runs for a name that is not:
   * a deletion left unfinished must finish first (P5.4 re-review, H4).
   */
  cleared(house: string, bot: string): boolean;
  now?(): number;
}

/**
 * A task's id: what the frame's opening tag carries (`<household-task id="…">`) and the bot hands back to its tools.
 * Plain characters only, so it can never end the tag, whatever `block` would escape anyway.
 */
const TASK_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
/** A repeating task's cron expression as its header shows it: the characters a schedule is written with, one line. */
const TASK_REPEAT = /^[A-Za-z0-9 *,/?#-]{1,200}$/;

/** A task as a plugin gives it: checked before core frames it. */
function checkedTask(task: unknown): TurnTask {
  const raw = task as Partial<Record<keyof TurnTask, unknown>> | null;
  // A schedule's fields as core's cron reads them (split on any whitespace): one space between each, then checked.
  const given = raw && typeof raw === "object" && typeof raw.repeat === "string" ? { ...raw, repeat: raw.repeat.trim().replace(/\s+/g, " ") } : raw;
  const text = (value: unknown) => typeof value === "string" && value.length > 0;
  if (!given || typeof given !== "object" || typeof given.id !== "string" || !TASK_ID.test(given.id) || !text(given.name) || !text(given.body) || !text(given.scheduled)
    || Number.isNaN(Date.parse(given.scheduled as string)) || !(given.repeat === null || (typeof given.repeat === "string" && TASK_REPEAT.test(given.repeat)))) {
    throw new HouseholdError("a scheduled turn's task needs id (1–200 letters, digits, _ . : -), name, body, scheduled (an ISO 8601 instant) and repeat (a cron expression, or null)");
  }
  return { id: given.id, name: given.name as string, body: given.body as string, scheduled: new Date(Date.parse(given.scheduled as string)).toISOString(), repeat: given.repeat };
}

export class Turns {
  constructor(private readonly deps: TurnsDeps) {}

  /** Whether `bot` of `house` may get a turn of `origin` now: its own state, and `waiting` while the origin is held. */
  ready(origin: MessageOrigin, house: string, bot: string): TurnReadiness {
    const state = this.deps.bot(house, bot);
    return state === "ready" && this.deps.originHeld(origin) ? "waiting" : state;
  }

  /** Whether `bot` of `house` is a bot with scheduled tasks now (configured, placed or unavailable). */
  hasTurns(house: string, bot: string): boolean {
    return this.deps.bot(house, bot) !== "gone";
  }

  /**
   * A turn of `origin` for `bot` of `house`: framed and written by core inside the transaction under way (joining it),
   * admitted to its mailbox once that committed. Refused unless `ready`. The message's id.
   */
  schedule(origin: MessageOrigin, house: string, bot: string, task: unknown): number {
    const checked = checkedTask(task);
    const state = this.ready(origin, house, bot);
    if (state !== "ready") throw new HouseholdError(state === "gone" ? `bot ${bot} of workspace ${house} has no scheduled tasks (deleted, made again, or not a bot)` : `bot ${bot} of workspace ${house} can't take a scheduled turn now (it is stopped, held, or its scheduled turns are held): try again later`);
    return this.deps.store.schedule(origin, house, bot, { ...checked, timezone: this.deps.timezone(), now: this.deps.now?.() ?? Date.now() }, (message) => this.deps.admit(house, bot, message)).id;
  }

  /** The statuses of `origin`'s messages among `ids` (others left out). */
  status(origin: MessageOrigin, ids: readonly number[]): Record<number, MessageStatus> {
    return this.deps.store.status(origin, ids);
  }

  /** `hear` told each turn event of `origin` after commit; a throw is `failed`'s. What stops it. */
  on(origin: MessageOrigin, hear: (event: TurnEvent) => void, failed?: (error: unknown) => void): () => void {
    return this.deps.store.on(origin, hear, failed);
  }

  /** The agents' events of `origin`'s turns kept while no one listened, told to its listeners now. How many. */
  replay(origin: MessageOrigin): number {
    return this.deps.store.replay(origin);
  }

  /** `plugin`'s target for `bot` of `house` at `incarnation` (idempotent). */
  issue(plugin: string, house: string, bot: string, incarnation: string): string {
    return this.deps.targets.issue(plugin, house, bot, incarnation);
  }

  /**
   * The bot target `id` names for `plugin`, when it may still be acted for: the row is `plugin`'s, its bot still has
   * scheduled tasks, and its incarnation is still the live one. Undefined otherwise (forged, foreign, gone).
   */
  resolve(plugin: string, id: string): { house: string; bot: string } | undefined {
    const row = this.deps.targets.get(id);
    if (!row || row.plugin !== plugin) return undefined;
    if (!this.hasTurns(row.house, row.bot) || this.deps.incarnationOf(row.house, row.bot) !== row.incarnation) return undefined;
    return { house: row.house, bot: row.bot };
  }

  /** Whether rows of `from` are waiting for a target that `adopt` would give now: a pair of a bot with scheduled tasks. */
  adoptable(from: AdoptFrom): boolean {
    return this.deps.targets.targetlessPairs(from).some(({ house, bot }) => this.hasTurns(house, bot));
  }

  /**
   * A target for rows of `plugin`'s from before targets (`from`, Household's registry's): only for a configured bot with
   * scheduled tasks that still has such rows (read, never written), at its live incarnation, its name cleared. Undefined
   * otherwise.
   */
  adopt(plugin: string, from: AdoptFrom, house: string, bot: string): string | undefined {
    if (!this.hasTurns(house, bot) || !this.deps.targets.targetless(from, house, bot)) return undefined;
    // Only a live incarnation the daemon made or kept through its own checks, never one made here: a name without one
    // (re-added while a deletion of it is unfinished, say) is taken over at a reload, once those checks passed (H4).
    const incarnation = this.deps.incarnationOf(house, bot);
    return incarnation === undefined || !this.deps.cleared(house, bot) ? undefined : this.issue(plugin, house, bot, incarnation);
  }
}
