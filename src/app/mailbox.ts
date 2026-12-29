import type { AgentAdapter } from "../core/agent";
import type { AgentEvent } from "../core/agent-events";
import { CLOCK, type Clock } from "../core/clock";
import { PetInbox } from "../core/inbox";
import type { Message } from "../core/message";
import { DialogState, type OpenDialog } from "./dialog-state";
import { Backoff } from "./backoff";
import { TokenBucket } from "./token-bucket";

export interface DeliveryTiming {
  /** First wait before a refused message is tried again; doubles up to a minute. */
  retryMs: number;
  /** First wait before an open dialog is looked for on screen; doubles up to a minute. */
  watchMs: number;
  /** A pet's events beyond this rate (burst: ten seconds' worth) are dropped, and counted in one line per period. */
  eventsPerSecond: number;
  reportMs: number;
  /**
   * New messages in a row go to the pet as one batch: once their place has been quiet this long, or as soon as
   * there are `batchMax` of them. Kept short: every message waits it.
   */
  batchMs: number;
  batchMax: number;
  /** The waits before each look at a screen-only dialog to read it (it can be drawn after the agent says so). */
  screenDialogReadsMs?: number[];
  /** How long a stop waits for a backup's pause of its bot to end before it says so (two minutes unless given). */
  backupStopWaitMs?: number;
}

export const TIMING: DeliveryTiming = { retryMs: 3_000, watchMs: 5_000, eventsPerSecond: 20, reportMs: 10_000, batchMs: 1_200, batchMax: 25 };

const MAX_WAIT_MS = 60_000;

/** One pet's side of Delivery: its inbox, the messages it has, timers and its event budget. */
export class Mailbox {
  readonly inbox = new PetInbox();
  /** Delivered, not answered yet. */
  awaiting: Message[] = [];
  /** Scheduled prompts actually accepted by the agent, correlated to their native turn. */
  readonly cronTurns = new Map<number, string | undefined>();
  /** A quiet scheduled submission is checked against native idle; events invalidate an in-flight probe. */
  cronEpoch = 0;
  cancelCronWatch?: () => void;
  /**
   * What it had been given before Household restarted, its VM kept running through it (`Delivery.tellInterrupted`): its
   * turn may still answer them. Followed until it does, or is seen idle without (`resumedEpoch`: events invalidate a look).
   */
  readonly resumed = new Set<number>();
  /**
   * Taken up as its mailbox was made, before the reload knows whether its VM ran on (`Delivery.tellInterrupted`
   * decides): followed only once it does; an answer meanwhile answers them all the same.
   */
  resumedUndecided = false;
  /** What `resumed` holds was taken up as its harness came back from not working (it was kept), not after a restart. */
  resumedByHarness = false;
  /** When the resumed messages were taken up for good (the clock's time): how long their turn has gone on since. */
  resumedAt = 0;
  resumedEpoch = 0;
  cancelResumedWatch?: () => void;
  /** Being typed into the agent right now: an edit can no longer change them. */
  sending: Message[] = [];
  /** Batches typed (or being typed), oldest first, as their text, until the agent says it took them. */
  typed: { text: string; messages: Message[]; accepted?: boolean }[] = [];
  /** Physical session identity, preserved across compaction. */
  sessionEpoch = 0;
  lastEventAt = 0;
  /** When a message last arrived (the clock's time; never, for one from before a restart): a batch waits for quiet. */
  private lastQueued = -Infinity;
  readonly retry: Backoff;
  readonly watch: Backoff;
  flushing = false;
  /** Messages whose files are being fetched, by id: one fetch each at a time. */
  readonly fetching = new Map<number, Promise<void>>();
  memoryRevision?: number | string;
  memoryEpoch = 0;
  /** The last refusal logged, so a pet that keeps refusing gives one line, not one per retry. */
  refusal?: string;
  /** Its sends' stretch of refusals (`Delivery.refusedLong`): since when, and the last one (the clock's times). */
  refusedAt?: { since: number; at: number };
  /** Its person was told its messages wait (`Delivery`'s `blocked`), until one goes. */
  blockedTold = false;
  /** Bumped on every dialog opened, so a screen look that started before it cannot close it. */
  dialogs = 0;
  /** Dialogs put to the person, each with its own identity and cancellation. */
  /**
   * The dialogs Household is asking now: each one's abort, its dialog on screen if any, and what came of its answer
   * (`decided`): `given` to the agent, `fenced` (its bot held meanwhile: none went), or `none`.
   */
  readonly asking: { controller: AbortController; dialog?: OpenDialog; decided: Promise<"given" | "fenced" | "none"> }[] = [];
  readonly dialogState = new DialogState();
  /** The sole main dialog actually seen on screen; absence before first paint proves nothing. */
  screenDialog?: OpenDialog;
  /** A dialog only seen on screen, read off it and put to the person (one at a time). */
  screenAsked?: OpenDialog;
  /**
   * The latest hint that something waits on screen, not yet looked at: while other dialogs are open, until they
   * close; while a look runs or the last one was too recent, until the next one. Many hints make one look.
   */
  dialogHint?: Extract<AgentEvent, { kind: "dialog-hint" }>;
  /** A look at the screen for a hint is running or scheduled (one at a time). */
  hintLooking = false;
  /** When the last look for a hint started (the clock's time). */
  hintLookedAt = -Infinity;
  cancelHintLook?: () => void;
  private readonly events: TokenBucket;
  private dropped = 0;
  private report?: ReturnType<typeof setTimeout>;
  private cancelBatch?: () => void;

  /** Where this session’s own home is mounted inside its VM. */
  home: string;
  /** The incarnation of the bot it was made for (D-37); none known in tests that have none. */
  incarnation?: string;

  constructor(
    public agent: AgentAdapter,
    private readonly timing: DeliveryTiming,
    /** Told, once per report period, how many events were dropped in it. */
    private readonly onDropped: (count: number) => void,
    private readonly clock: Clock = CLOCK,
  ) {
    this.home = agent.home;
    this.retry = new Backoff(timing.retryMs, MAX_WAIT_MS);
    this.watch = new Backoff(timing.watchMs, MAX_WAIT_MS);
    this.events = new TokenBucket(timing.eventsPerSecond, timing.eventsPerSecond * 10);
  }

  /** Whether an event of the pet is taken; beyond its rate it is dropped and counted. A vital one is always taken (and counts). */
  admit(vital = false): boolean {
    if (this.events.take() || vital) return true;
    this.dropped += 1;
    this.report ??= setTimeout(() => {
      this.onDropped(this.dropped);
      this.dropped = 0;
      this.report = undefined;
    }, this.timing.reportMs);
    return false;
  }

  /** A message that arrives now. */
  queue(message: Message): void {
    this.inbox.push(message);
    this.lastQueued = this.clock.now();
  }

  /** A waiting message changes (edited); a batch it is in waits for quiet again. False when it is not waiting. */
  replace(id: number, text: string): boolean {
    if (!this.inbox.replace(id, text)) return false;
    this.lastQueued = this.clock.now();
    return true;
  }

  /** How long a batch still waits for its place to be quiet; 0 when it need not. */
  quietLeft(): number {
    return Math.max(0, this.lastQueued + this.timing.batchMs - this.clock.now());
  }

  /** Runs `flush` once the batch's quiet window is over (one wait at a time: a new one replaces it). */
  awaitQuiet(flush: () => void): void {
    this.cancelBatch?.();
    this.cancelBatch = this.clock.after(this.quietLeft(), flush);
  }

  close(): void {
    this.cancelCronWatch?.();
    this.cronEpoch++;
    this.cancelResumedWatch?.();
    this.resumedEpoch++;
    for (const asking of this.asking) asking.controller.abort();
    this.dialogState.clear();
    this.retry.cancel();
    this.watch.cancel();
    this.cancelBatch?.();
    this.cancelHintLook?.();
    this.dialogHint = undefined;
    clearTimeout(this.report);
  }
}
