import { inboxDigest } from "../core/inbox-digest";
import { parsePlaceKey } from "../core/channels";
import { effectivePetHome } from "../core/household";
import { fetched } from "../core/attachment";
import { block, CLOCK_TAG, tagFreeJson } from "../core/tags";
import { dialogLimit, sameDriver, sameSubmission, sendOutcome, sendRecord, type Exec, type ScreenDialog, type SendResult } from "../core/agent";
import type { AgentEvent, DialogKind, TurnProgress } from "../core/agent-events";
import type { DialogAnswer, DialogQuestion } from "../core/dialog";
import { HouseholdError } from "../core/errors";
import type { Activity } from "../core/inbox";
import { promptText, unaddressed, type Message, type MessageDraft, type MessageStatus } from "../core/message";
import type { EventLog } from "../infra/event-log";
import type { MessageStore } from "../infra/sqlite-store";
import type { PlacedPet } from "./agents";
import type { AttachmentFetcher } from "./attachments";
import { CLOCK, type Clock } from "../core/clock";
import type { OpenDialog } from "./dialog-state";
import { Mailbox, TIMING, type DeliveryTiming } from "./mailbox";
import { botErrors as botErrorsOf, failureLog, type BotErrors } from "./bot-errors";


/**
 * What happened to a pet's messages, for whoever relays them to the person. `delivered`: handed to the pet
 * together (one message, or a batch). `failed`: `stuck` when they were typed but not submitted, `interrupted`
 * when they were with the pet as Household restarted. `turn-started`: the agent took a prompt: the messages
 * Household typed that it is (none: the agent's own, e.g. a background task's news); a turn that was going on
 * and did not finish is over. `progress`: what it does in its turn. `turn-finished`: the pet is done with what it
 * had (whether it replied is its own business), with its closing words if any. `turn-lost`: a turn will not
 * finish: the one named failed (`failed`), or whatever was going on ended with the agent's session (`session`: it
 * started anew, restarted).
 * `dialog`: a dialog of the agent's opened (its kind, the fingerprint of the call it asks about) — also one more
 * while another is open — or the pet has none open any more (no kind).
 */
export type DeliveryUpdate =
  | { kind: "delivered"; house: string; pet: string; messages: Message[] }
  /** `harness`: interrupted as its harness stopped working (it was kept), not as Household restarted. */
  | { kind: "failed"; house: string; pet: string; messages: Message[]; why: "stuck" | "interrupted"; harness?: true }
  /** What a turn from before the restart had (its VM ran on): it goes on, answering them; nothing is shown for it. */
  | { kind: "turn-resumed"; house: string; pet: string; messages: Message[] }
  /** A resumed turn has answered nothing for long, and its agent was never seen idle: the person is told it may not come. */
  /**
   * `harness`: after its harness stopped working and works again (it was kept): `answering`, what it had been given;
   * `waiting`, what waits for it while it is never seen idle with no dialog on screen.
   */
  | { kind: "silent"; house: string; pet: string; messages: Message[]; harness?: "answering" | "waiting" }
  /**
   * Its harness has refused messages for `BLOCKED_TELL_MS` in a row, for a reason of its own (`reason`: text in its input
   * box, say), with no dialog open: they wait, and its person is told once until one goes.
   */
  | { kind: "blocked"; house: string; pet: string; messages: Message[]; reason: string }
  | { kind: "turn-started"; house: string; pet: string; turn?: string; messages: Message[] }
  | { kind: "progress"; house: string; pet: string; event: TurnProgress }
  | { kind: "notification"; house: string; pet: string; text: string }
  | { kind: "dialog"; house: string; pet: string; dialog?: DialogKind; input?: string; /** A screen-only dialog Household is reading off the screen to put to the person. */ screen?: true }
  | { kind: "turn-finished"; house: string; pet: string; turn?: string; /** The agent's closing words, when it ended with some. */ text?: string }
  | { kind: "turn-lost"; house: string; pet: string; why: "failed" | "session"; turn?: string };

/** Events never dropped over a pet's event rate: what turns and dialogs hang on. */
/** The least time between two looks at a bot's screen for its hints. */
const HINT_LOOK_MS = 2_000;
const VITAL: AgentEvent["kind"][] = ["prompt-accepted", "turn-finished", "turn-failed", "session-started", "dialog-opened", "dialog-hint"];

/** A message with files not fetched yet: the pet gets it once they are (or once they failed). */
const unfetched = (message: Message) => message.attachments?.some((attachment) => !fetched(attachment)) ?? false;

/** Give delayed hooks time to arrive; elapsed time alone never proves a scheduled turn ended. */
const CRON_QUIET_MS = 60_000;
/**
 * How long a turn resumed after a restart may go on answering nothing, its agent never seen idle and no event of it since
 * (a dead agent process in a VM that ran on, say), before its person is told the reply may not come (`silent`), once.
 */
const RESUMED_SILENT_MS = 15 * 60_000;
/** How long a bot's harness may refuse every message (no dialog open) before its person is told they wait (`blocked`). */
export const BLOCKED_TELL_MS = 5 * 60_000;
/**
 * Refusals this far apart or more are not one stretch (retries come at most a minute apart): the time between, a pause,
 * a hold or a dialog (nothing is typed then), doesn't count towards `BLOCKED_TELL_MS`.
 */
const BLOCKED_GAP_MS = 3 * 60_000;

/**
 * Puts a pet's dialog to its person; resolves to their answer, or undefined when it stays in the pet's session.
 * `signal` aborts when the agent stops waiting. `limitMs`: the longest it may wait, its harness's own limit before
 * (`dialogLimit`); absent: none.
 */
export type AskPerson = (house: string, pet: string, dialog: DialogQuestion, signal?: AbortSignal, limitMs?: number) => Promise<DialogAnswer | undefined>;

/** How long a stop waits for each dialog it ended to give its agent the stop (`Delivery.interrupt`). */
const STOP_DECIDED_MS = 1_000;

/** What an answer meant for a held bot is told (`Delivery.fenced`): one that can't run, one of a paused workspace. */
export const HELD_FENCE = "The bot can't run right now: nothing reaches it until it can.";
/** The longest a backup's pause is waited for by what reads or presses in a bot's VM: the longest a copy takes. */
const BACKUP_WAIT_MS = 15 * 60_000;
/** The longest a stop waits for a backup's pause to end before it says so instead. */
const STOP_WAIT_MS = 2 * 60_000;
export const PAUSED_FENCE = "The workspace is paused: nothing reaches its bots until it runs again.";

/** What `Delivery` is made of. */
export interface DeliveryOptions {
  events: EventLog;
  execIn: (house: string, pet: string) => Exec;
  store: MessageStore;
  report: (update: DeliveryUpdate) => void;
  askPerson: AskPerson;
  timing?: DeliveryTiming;
  clock?: Clock;
  timezone?: () => string;
  /** What a pet keeps being told (its core memory, the house's scouts): sent with a message whenever its revision changed, and again in each new session. */
  memoryContext?: (house: string, pet: string) => { revision: number | string; text: string };
  attachments?: Pick<AttachmentFetcher, "fetch">;
  /** Presentation/log filtering must never rewrite protocol payloads or inbox correlation. */
  sanitizeEvent?: (house: string, pet: string, event: AgentEvent) => AgentEvent;
  /** Startup blocks only delivery: hooks and permission dialogs must keep working. */
  deliveryPolicy?: (house: string, pet: string) => { blocked: boolean; firstRef?: Message["ref"] };
  /** What a pet may read of a failure (app/bot-errors.ts); the owner's log has the rest. Default: the failure log of `events`. */
  botErrors?: BotErrors;
  /**
   * The bot's live incarnation (D-37): a mailbox is bound to the one it was made for, and an outcome that comes back
   * after that one was retired (its bot deleted) changes nothing.
   */
  incarnationOf?: (house: string, pet: string) => string | undefined;
  /** A message to the bot was refused and kept to retry (its harness not ready for input, say): whoever watches its harness looks. */
  refused?: (house: string, pet: string) => void;
  /**
   * Whether an inbox event is of an incarnation of its inbox no longer live (removed or made again since it was queued):
   * part of `withdrawnNow`. None: every one is of a live one.
   */
  generationGone?: (house: string, message: Message) => boolean;
}

/**
 * Messages to pets and what pets report back. Each pet has an inbox; its agent's events move the pet between
 * idle, busy and dialog, and queued messages go out whenever no dialog is open. New messages the person sends in
 * a row (same place) go as one batch, once the place has been quiet for a moment or the batch is full; anything
 * else in the queue ends a batch and goes on its own. A dialog that closes without the agent saying so
 * (dismissed with Esc) is noticed by looking at the screen now and then. Every message and its status is in the
 * store, so a restart redelivers what was still queued (as one batch, if it was one). The files a message came
 * with are fetched into the pet's home as it is queued (or, after a restart, as it is due): it waits for them,
 * and so do the messages behind it, never the channel.
 */
export class Delivery {
  private readonly boxes = new Map<string, Mailbox>();
  private readonly suspended = new Set<string>();
  /**
   * Bots that cannot run now (unavailable, `hold`): their mailboxes are kept, paused, until a reload places them
   * again; what reaches them meanwhile is stored and queued, never submitted. Only `setPets` placing one lets go.
   */
  private readonly held = new Set<string>();
  /**
   * Why each held bot is held, as an answer meant for it is refused (`fenced`): nothing the owner answers (a dialog's
   * card, its words to a dialog, a stop) reaches its VM while it is held, its VM about to be stopped or stopped.
   */
  private readonly fences = new Map<string, string>();
  /**
   * Unavailable bots this run never had a mailbox for (a harness unknown since the start): what reaches them is only
   * stored, and the mailbox a reload makes once they are placed takes it up from the store.
   */
  private readonly waiting = new Set<string>();
  /**
   * Held bots kept as they are while their harness is not working (`setPets`' `runsOn`): their harness's run is over, so
   * nothing asks it anything (their dialog watch, a screen dialog's read). Any other held bot is still followed.
   */
  private readonly keptAsIs = new Set<string>();
  /**
   * Bots whose harness works again after it did not (kept, p6-design.md §2.10), each with when: their agent's hook
   * events were dropped meanwhile, so what their mailbox knows of it is stale. Nothing is typed to one until it is seen
   * with no dialog on screen (`dialogVisible`, unknown counting as one) and idle (`isIdle`; a harness that cannot say:
   * its next turn's end, or `CRON_QUIET_MS` quiet), as after a restart that its session ran on through.
   */
  private readonly probing = new Map<string, { since: number; looking: boolean; said: boolean; next?: () => void }>();
  private readonly restarting = new Map<string, (event: AgentEvent) => void>();
  /** How each restart notice's wait (`prepareRestart`) ends at once, by bot. */
  private readonly noticeEnds = new Map<string, () => void>();
  /** Bots waiting to be relaunched once idle (`atIdle`), and whether their delivery is held for it now. */
  private readonly idleWaiters = new Map<string, { waiter: { idle: () => void; held: boolean }; release: () => void }>();
  /**
   * What mailboxes made before the chat routes to them (`setPets` with `flush: false`) found interrupted: failed and
   * told only once the chat knows the bots' places (`tellInterrupted`), never into none. Until then they stay as they
   * are in the store, so a start that fails before that leaves them for the next one to tell.
   */
  private untold: Extract<DeliveryUpdate, { kind: "failed" }>[] = [];
  /**
   * The message origins held now (p5-design.md §3.4, N1): the plugin that owns one is off or failed. Every mailbox holds
   * them (`PetInbox.hold`), one made later too (`open`): their messages stay queued and stored, and nothing of them is
   * handed out until `releaseOrigin`.
   */
  private readonly heldOrigins = new Set<string>();

  private readonly events: EventLog;
  private readonly execIn: (house: string, pet: string) => Exec;
  private readonly store: MessageStore;
  private readonly report: (update: DeliveryUpdate) => void;
  private readonly askPerson: AskPerson;
  private readonly timing: DeliveryTiming;
  private readonly clock: Clock;
  private readonly timezone?: () => string;
  private readonly memoryContext?: DeliveryOptions["memoryContext"];
  private readonly attachments?: Pick<AttachmentFetcher, "fetch">;
  private readonly sanitizeEvent?: DeliveryOptions["sanitizeEvent"];
  private readonly deliveryPolicy?: DeliveryOptions["deliveryPolicy"];
  private readonly botErrors: BotErrors;
  private readonly incarnationOf: (house: string, pet: string) => string | undefined;
  private readonly refused: (house: string, pet: string) => void;

  constructor(options: DeliveryOptions) {
    this.events = options.events;
    this.execIn = options.execIn;
    this.store = options.store;
    this.report = options.report;
    this.askPerson = options.askPerson;
    this.timing = options.timing ?? TIMING;
    this.clock = options.clock ?? CLOCK;
    this.timezone = options.timezone;
    this.memoryContext = options.memoryContext;
    this.attachments = options.attachments;
    this.sanitizeEvent = options.sanitizeEvent;
    this.deliveryPolicy = options.deliveryPolicy;
    this.botErrors = options.botErrors ?? botErrorsOf(failureLog((text) => options.events.error(text)));
    this.incarnationOf = options.incarnationOf ?? (() => undefined);
    this.refused = options.refused ?? (() => {});
    this.generationGone = options.generationGone ?? (() => false);
  }
  private readonly generationGone: (house: string, message: Message) => boolean;
  /**
   * What is still for each bot by the config being applied (`setEligible`, a reload's early pass; else the last
   * `setPets`'): part of `withdrawnNow`.
   */
  private eligible?: (house: string, pet: string, message: Message) => boolean;
  /**
   * A reload's eligibility, from its early pass on (as its inboxes take the config it applies, before its bots are
   * placed): `withdrawnNow` never judges by the config the bots were placed by before it.
   */
  setEligible(eligible: (house: string, pet: string, message: Message) => boolean): void {
    this.eligible = eligible;
  }

  /**
   * Bots a backup has frozen for the copy of a home they write (`pauseForBackup`), each with what its thaw resolves: no
   * fence (nothing is refused, all waits), and nothing typed into its VM meanwhile.
   */
  private readonly backup = new Map<string, { count: number; thawed: Promise<void>; thaw: () => void }>();
  /**
   * Scout runs still starting (`gateSend`), each with what was sent to it meanwhile, in order: kept here, never queued,
   * so its task goes first once it is open (`openSend`); at most `GATE_MAX`. Not a hold: a hold keeps its launch back.
   * The gate orders delivery; it approves nothing.
   */
  private readonly gates = new Map<string, MessageDraft[]>();

  /** Whether nothing goes out to the bot now: held for a restart (`suspend`), as it cannot run (`hold`), or for a backup. */
  private paused(name: string): boolean {
    return this.suspended.has(name) || this.held.has(name) || this.backup.has(name);
  }

  /**
   * A backup is to freeze the bot's VM: nothing more is typed into it from this moment (synchronously), its queue kept,
   * no fence set; `settled` resolves once what was being typed has settled (within `timeoutMs`, else it rejects, and the
   * pause is ended). `end` lets it go: its queue flushes. Pauses of two holds add up; the last end lets it go.
   */
  /**
   * Resolves once a backup's pause of the bot is over (at once when there is none), waiting at most `timeoutMs`:
   * whether it is over. What reads or presses in its VM waits for it, never takes a frozen VM's silence for an answer.
   */
  private async thawed(house: string, pet: string, timeoutMs = BACKUP_WAIT_MS): Promise<boolean> {
    const frozen = this.backup.get(key(house, pet));
    if (!frozen) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([frozen.thawed.then(() => true), new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); })]);
    } finally {
      clearTimeout(timer);
    }
  }

  pauseForBackup(house: string, pet: string, timeoutMs = 30_000): { settled: Promise<void>; end(): void } {
    const name = key(house, pet);
    const there = this.backup.get(name);
    if (there) there.count++;
    else {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.backup.set(name, { count: 1, thawed: promise, thaw: resolve });
      this.boxes.get(name)?.retry.cancel();
    }
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      const entry = this.backup.get(name);
      if (!entry) return;
      if (--entry.count > 0) return;
      this.backup.delete(name);
      entry.thaw();
      if (!this.paused(name)) void this.flush(house, pet);
    };
    const settled = (async () => {
      const box = this.boxes.get(name);
      const deadline = Date.now() + timeoutMs;
      while (box?.flushing) {
        if (Date.now() > deadline) { end(); throw new HouseholdError(`bot ${house}/${pet}: what was being typed to it did not settle in time`); }
        await Bun.sleep(10);
      }
    })();
    return { settled, end };
  }

  /** Whether `box` is still the bot's mailbox, made for its live incarnation: what any late outcome must check first. */
  private live(house: string, pet: string, box: Mailbox): boolean {
    return this.boxes.get(key(house, pet)) === box && box.incarnation === this.incarnationOf(house, pet);
  }

  /**
   * Follows the configured pets; inboxes of pets that stay keep their messages. A pet new to this run gets its
   * queued messages back from the store. Those it had been given before are not typed again (a duplicate is
   * worse than asking the person to repeat): they fail as interrupted. Retained inboxes use the pet's current
   * adapter, including when a reload changes its agent.
   *
   * `held`: the bots of the config that cannot run now (unavailable, or kept as they are: `runsOn`, its VM left running),
   * each with why (`fence`, as an answer meant for it is refused). Each keeps its mailbox, paused (`hold`), its queue
   * with it; one with no mailbox yet gets one, paused, on the adapter given (none: what reaches it is only stored until
   * it is placed). A bot placed again resumes on its own mailbox, once its restart lets it (`resume`); queued inbox
   * events no longer `eligible` for it are taken out first, never given to it (and only then: a held bot's are kept).
   * `frozen`: the paused workspaces, whose mailboxes all stay, held, whatever the config lists. `flush: false` makes the mailboxes
   * without sending anything yet (`retry` starts each), nor failing and telling what was interrupted: each mailbox made so,
   * held ones too, defers that to `tellInterrupted`. A reload makes them before the chat routes to them.
   */
  setPets(pets: PlacedPet[], held: readonly { house: string; pet: string; agent?: PlacedPet["agent"]; fence?: string; runsOn?: true }[] = [], options: { flush?: boolean; eligible?: (house: string, pet: string, message: Message) => boolean; frozen?: ReadonlySet<string> } = {}): void {
    const flush = options.flush !== false;
    for (const pet of pets) if (pet.enabled === false) this.suspended.add(key(pet.house, pet.pet));
    if (options.eligible) this.eligible = options.eligible;
    const wanted = new Map(pets.map((pet) => [key(pet.house, pet.pet), pet]));
    const frozen = (name: string) => options.frozen?.has(name.slice(0, name.indexOf("/"))) === true;
    const kept = new Map(held.filter((each) => !wanted.has(key(each.house, each.pet))).map((each) => [key(each.house, each.pet), each]));
    for (const [name, box] of this.boxes) {
      if (wanted.has(name) || kept.has(name)) continue;
      // A paused workspace's (`frozen`): kept as it is, held, whatever its config lists now.
      if (frozen(name)) { this.held.add(name); this.fences.set(name, PAUSED_FENCE); this.suspended.add(name); this.keptAsIs.delete(name); continue; }
      box.close();
      this.boxes.delete(name);
      this.suspended.delete(name);
      this.held.delete(name);
      this.fences.delete(name);
      this.keptAsIs.delete(name);
    }
    // A paused workspace's bot with no mailbox yet stays as it is too: what reaches it is still stored.
    for (const name of this.waiting) if ((!kept.has(name) && !frozen(name)) || this.boxes.has(name)) this.waiting.delete(name);
    for (const [name, each] of kept) {
      this.held.add(name);
      this.fences.set(name, frozen(name) ? PAUSED_FENCE : each.fence ?? HELD_FENCE);
      // One kept as it is (`runsOn`): its VM is not stopped, so its session is not to be resumed after a restart either.
      if (!each.runsOn || frozen(name)) this.suspended.add(name);
      if (each.runsOn && !frozen(name)) this.keptAsIs.add(name); else this.keptAsIs.delete(name);
      if (this.boxes.has(name)) continue;
      if (!each.agent) { this.waiting.add(name); continue; }
      this.waiting.delete(name);
      // Its queue taken up as it is: what is eligible for it is judged only once it is placed again (below), by the
      // config that then applies, never by one that cannot (a paused workspace's).
      this.open(each.house, each.pet, each.agent, each.agent.home, false);
    }
    for (const [name, placed] of wanted) {
      const { house, pet, agent } = placed;
      const home = effectivePetHome(placed, agent.home);
      this.waiting.delete(name);
      this.keptAsIs.delete(name);
      const existing = this.boxes.get(name);
      if (existing) {
        existing.agent = agent;
        existing.home = home;
        // One made before its bot had an incarnation (an upgrade) is that incarnation's from now on.
        existing.incarnation ??= this.incarnationOf(house, pet);
        if (this.held.delete(name) && options.eligible) this.withdraw(house, pet, (message) => this.withdrawnNow(house, pet, message));
        continue;
      }
      this.held.delete(name);
      this.open(house, pet, agent, home, flush);
    }
  }

  /** Makes a pet's mailbox and takes up its queue from the store (inbox events withdrawn now are rejected: `withdrawnNow`). */
  private open(house: string, pet: string, agent: PlacedPet["agent"], home: string, flush: boolean): void {
    const name = key(house, pet);
    const onDropped = (count: number) => this.events.error(`bot ${house}/${pet}: dropped ${count} events over ${this.timing.eventsPerSecond}/s`);
    const box = new Mailbox(agent, this.timing, onDropped, this.clock);
    box.home = home;
    box.incarnation = this.incarnationOf(house, pet);
    this.boxes.set(name, box);
    // The origins held now hold here too, before its queue is taken up: what is of them stays queued, masked.
    for (const origin of this.heldOrigins) box.inbox.hold(origin);
    const unfinished = this.store.unfinished(house, pet);
    for (const message of unfinished) if (message.origin === "inbox" && message.status !== "received") this.mark(message, "received");
    const stale = unfinished.filter((message) => message.status === "received" && this.withdrawnNow(house, pet, message));
    for (const message of stale) this.mark(message, "rejected");
    this.restore(house, pet, box, unfinished.filter((message) => message.status === "received"));
    const interrupted = unfinished.filter((message) => message.status !== "received" && message.status !== "rejected");
    if (flush) this.fail(house, pet, interrupted, "interrupted");
    else {
      // Each once: a mailbox made again meanwhile (its bot removed and added back) finds the same ones still there.
      const held = new Set(this.untold.flatMap((update) => update.messages.map((message) => message.id)));
      const fresh = interrupted.filter((message) => !held.has(message.id));
      // What its agent had been given and not answered waits for its answer from now on: its VM may have run on through
      // the restart, its turn with it. Whether it did is decided once the bots are placed (`tellInterrupted`); a turn
      // that ends meanwhile answers them. A cron's run is never taken up again: its outcome is its own.
      const given = fresh.filter((message) => message.origin !== "cron" && message.status === "delivered");
      if (given.length > 0) {
        box.awaiting.push(...given);
        for (const message of given) box.resumed.add(message.id);
        box.resumedUndecided = true;
      }
      const rest = fresh.filter((message) => !given.includes(message));
      if (rest.length > 0) this.untold.push({ kind: "failed", house, pet, messages: rest, why: "interrupted" });
    }
    if (box.inbox.size > 0) this.events.info(`bot ${house}/${pet}: ${box.inbox.size} queued message(s) from before the restart${heldNote(box.inbox)}`);
    if (flush) void this.flush(house, pet);
  }

  /**
   * The bot cannot run now (unavailable): nothing more goes out to it, from this moment (synchronously, before the
   * caller's next await), and its mailbox stays, paused, with its queue. Only that: what was being typed settles as ever
   * (sent, stuck, or refused and kept), and its turn stays as it is until its VM is really stopped (`stopped`), so a
   * hold rolled back (`release`) leaves everything as it was. Only `setPets` placing it lets go for good.
   */
  async hold(house: string, pet: string, why: string = HELD_FENCE): Promise<void> {
    const name = key(house, pet);
    this.held.add(name);
    this.fences.set(name, why);
    const box = this.boxes.get(name);
    if (!box) return;
    box.retry.cancel();
    while (box.flushing) await Bun.sleep(10);
  }

  /** A held bot's VM is stopped (its hold committed): what it had been given is lost with its session, as for a restart. */
  stopped(house: string, pet: string): void {
    const name = key(house, pet);
    if (!this.held.has(name)) return;
    this.restarted(house, pet);
    this.boxes.get(name)?.inbox.markInboxCatchup();
  }

  /**
   * Why nothing answered for the bot may reach its VM now, as the owner is told: it is held (`hold`, a paused
   * workspace's or one that can't run), from the moment that is decided. Undefined while it may.
   */
  fenced(house: string, pet: string): string | undefined {
    const name = key(house, pet);
    return this.held.has(name) ? this.fences.get(name) ?? HELD_FENCE : undefined;
  }

  /**
   * The bot's harness works again after it was kept as it was (p6-design.md §2.10): its box is taken up as after a
   * restart its session ran on through (what it had been given waits for its turn's answer, a scheduled task's run is
   * failed), and it is looked at before anything is typed to it (`probing`), whatever its queue holds.
   */
  probeFirst(house: string, pet: string): void {
    const name = key(house, pet);
    this.probing.get(name)?.next?.();
    this.probing.set(name, { since: this.clock.now(), looking: false, said: false });
    const box = this.boxes.get(name);
    if (box) this.takeUpKept(house, pet, box);
    this.lookAgain(house, pet, 0);
  }

  /**
   * A box back from being kept: its agent's events were dropped meanwhile. A scheduled task's run it was in is failed
   * (it is never run again), its owner told; what else it had been given waits for its turn's answer as after a
   * restart (`resumed`): answered, or failed as interrupted and told once it is seen idle without having answered it,
   * or said to be late after `RESUMED_SILENT_MS`.
   */
  private takeUpKept(house: string, pet: string, box: Mailbox): void {
    const error = "its harness stopped working during this scheduled task; it is not run again";
    for (const message of box.awaiting.filter((each) => each.origin === "cron")) {
      const turn = box.cronTurns.get(message.id);
      this.store.turnEvent?.([message.id], { kind: "turn-failed", error, ...(turn !== undefined ? { turn } : {}) });
      this.mark(message, "failed");
      this.report({ kind: "turn-lost", house, pet, why: "failed", ...(turn !== undefined ? { turn } : {}) });
      this.events.error(`bot ${house}/${pet}: a scheduled task's run failed: ${error}`);
    }
    box.awaiting = box.awaiting.filter((each) => each.origin !== "cron");
    box.cronTurns.clear();
    const given = box.awaiting;
    for (const message of given) box.resumed.add(message.id);
    box.resumedByHarness = true;
    if (given.length === 0) return;
    box.resumedAt = this.clock.now();
    box.resumedUndecided = false;
    box.inbox.resumed();
    this.events.info(`bot ${house}/${pet}: its harness works again: ${given.length} message(s) it had been given wait for its turn to answer them`);
    this.watchResumed(house, pet, box);
  }

  /** Looks at a bot back from being kept (`probe`) in `ms`. */
  private lookAgain(house: string, pet: string, ms: number): void {
    const state = this.probing.get(key(house, pet));
    if (!state) return;
    state.next?.();
    state.next = this.clock.after(ms, () => { state.next = undefined; const box = this.boxes.get(key(house, pet)); if (box) void this.probe(house, pet, box); });
  }

  /**
   * Looks at a bot back from being kept (`probing`): no dialog on its screen (unknown counts as one), and idle (or, for
   * a harness that cannot say, its turn's end or a quiet `CRON_QUIET_MS`). Then its box is as after a restart its
   * session ran on through, seen idle: no dialog open, waiting for input, what it had been given and not answered lost
   * (failed, told); and delivery goes on. Else it is looked at again `watchMs` later; one never seen so within
   * `RESUMED_SILENT_MS` is said, once. Never while it is held, suspended or frozen: looked at once that is over.
   */
  private async probe(house: string, pet: string, box: Mailbox): Promise<void> {
    const name = key(house, pet);
    const state = this.probing.get(name);
    if (!state || state.looking || this.boxes.get(name) !== box) return;
    if (this.paused(name) || this.restarting.has(name)) return this.lookAgain(house, pet, this.timing.watchMs);
    state.looking = true;
    try {
      const later = (ms = this.timing.watchMs) => {
        this.lateProbe(house, pet, box, state);
        this.lookAgain(house, pet, ms);
      };
      const gone = () => this.boxes.get(name) !== box || this.probing.get(name) !== state;
      let visible: boolean | undefined;
      try { visible = await box.agent.dialogVisible(this.execIn(house, pet)); } catch { /* unknown: blocked */ }
      if (gone()) return;
      if (this.paused(name)) return this.lookAgain(house, pet, this.timing.watchMs);
      if (visible !== false) {
        // One on screen is its person's to answer (as `adopt` finds one): asked in the chat, nothing typed meanwhile.
        if (visible === true && box.inbox.activity !== "dialog") this.record(house, pet, box, { kind: "dialog-opened", dialog: "unknown", summary: "on screen as its harness came back" });
        return later();
      }
      if (box.agent.isIdle) {
        let idle = false;
        try { idle = await box.agent.isIdle(this.execIn(house, pet)); } catch { /* unknown: not idle */ }
        if (gone()) return;
        if (!idle || this.paused(name)) return later();
      } else {
        const quiet = CRON_QUIET_MS - (this.clock.now() - Math.max(state.since, box.lastEventAt));
        if (quiet > 0) return later(Math.min(quiet, this.timing.watchMs));
      }
      this.settleProbe(house, pet, box);
      this.events.info(`bot ${house}/${pet}: its harness works again; seen idle with no dialog on screen, so what waited for it goes now`);
    } finally {
      state.looking = false;
    }
  }

  /** Seen idle with no dialog, back from being kept: its box as after a restart, and delivery goes on. */
  private settleProbe(house: string, pet: string, box: Mailbox): void {
    const name = key(house, pet);
    this.probing.get(name)?.next?.();
    this.probing.delete(name);
    for (const asking of box.asking) asking.controller.abort();
    box.dialogState.clear();
    box.dialogHint = undefined;
    box.screenDialog = undefined;
    box.inbox.stopped();
    this.loseResumed(house, pet, box);
    box.resumedByHarness = false;
    void this.flush(house, pet);
  }

  /** A bot back from being kept and never seen idle with no dialog for `RESUMED_SILENT_MS`: said once, its looks going on. */
  private lateProbe(house: string, pet: string, box: Mailbox, state: { since: number; said: boolean }): void {
    if (state.said || this.clock.now() - state.since < RESUMED_SILENT_MS) return;
    state.said = true;
    this.events.error(`bot ${house}/${pet}: its harness works again, but it has not been seen idle with no dialog on its screen for ${RESUMED_SILENT_MS / 60_000} min; ${box.inbox.size} message(s) wait for it${heldNote(box.inbox)} (see \`house bot attach\`)`);
    const waiting = box.inbox.queued();
    if (waiting.length) this.report({ kind: "silent", house, pet, messages: [...waiting], harness: "waiting" });
  }

  /** Whether the bot is held as unavailable (`hold`). */
  isHeld(house: string, pet: string): boolean {
    return this.held.has(key(house, pet)) || this.waiting.has(key(house, pet));
  }

  /**
   * A hold rolled back (a placement that failed to publish): exactly what the hold added goes, and delivery goes on as
   * before, unless the bot is paused for a reason of its own (disabled, restarting, not ready yet), which stays.
   */
  release(house: string, pet: string): void {
    const name = key(house, pet);
    if (!this.held.delete(name)) return;
    this.keptAsIs.delete(name);
    if (!this.paused(name)) void this.flush(house, pet);
  }

  /**
   * Queues a pet's messages from before the restart again, with the batch boundaries that were between them: a
   * message refused there closes the batch before it, as it did when it came.
   */
  private restore(house: string, pet: string, box: Mailbox, queued: Message[]): void {
    const refused = queued[0] ? this.store.rejectedAfter(house, pet, queued[0].id) : [];
    for (const message of queued) {
      while (refused[0] !== undefined && refused[0] < message.id) {
        box.inbox.close();
        refused.shift();
      }
      box.inbox.push(message, message.origin === "inbox");
    }
  }

  /** Pets that were running before this reload: a dialog may already be open on their screen. */
  async adopt(pets: PlacedPet[]): Promise<void> {
    for (const { house, pet } of pets) {
      const box = this.boxes.get(key(house, pet));
      if (!box || box.inbox.activity === "dialog") continue;
      const seen = box.dialogs;
      const visible = await box.agent.dialogVisible(this.execIn(house, pet));
      if (visible === false || !this.current(house, pet, box, seen)) continue;
      this.record(house, pet, box, { kind: "dialog-opened", dialog: "unknown", summary: "already on screen" });
    }
  }

  /**
   * A payload the pet's agent posted. Unknown pets are ignored. Resolves to the answer for the agent: for a
   * dialog that waits for one (`ask`), the person's, once they gave it; otherwise nothing (`{}`). `signal`
   * aborts when the agent stops waiting (the dialog was answered in its session).
   */
  async onPayload(house: string, pet: string, payload: unknown, signal?: AbortSignal): Promise<unknown> {
    const box = this.boxes.get(key(house, pet));
    // A hold (`hold`) only stops new submissions: the session that still runs is followed to the end of its turn, so a
    // hold rolled back leaves its turn as it really is. Only a bot suspended (stopped, restarting) is not listened to.
    if (!box || this.suspended.has(key(house, pet))) return {};
    const { dialogs } = box.agent;
    const dialog = dialogs?.ask(payload);
    const events = box.agent.translate(payload);
    // Correlation survives progress throttling; the bounded tracker holds no raw tool input.
    for (const event of events) if (event.kind === "tool-started") box.dialogState.started(event);
    const closesDialog = events.some(event => event.kind === "dialog-closed" && box.dialogState.matching(event).length > 0);
    // Over the rate, progress goes; turns' ends and starts and dialogs never.
    if (!box.admit(closesDialog || dialog !== undefined || events.some((event) => VITAL.includes(event.kind) || event.kind === "tool-review" || (event.kind === "notification" && event.audience === "chat")))) {
      if (events.length > 0) { this.watchCron(house, pet, box); this.watchResumed(house, pet, box); }
      for (const event of events) if (event.kind === "tool-finished") box.dialogState.finished(event);
      return {};
    }
    let opened: OpenDialog | undefined;
    for (const event of events) opened = this.record(house, pet, box, event) ?? opened;
    void this.flush(house, pet);
    if (!dialogs || !dialog) return {};
    const answer = await this.ask(house, pet, box, dialog, opened, signal);
    if (!answer) return {}; // it stays with the person in the agent's session
    if (this.boxes.get(key(house, pet)) !== box) return {};
    if (opened) box.dialogState.remove(opened);
    this.watchDialogs(house, pet, box);
    const remaining = box.dialogState.open.at(-1);
    if (remaining) this.report({ kind: "dialog", house, pet, dialog: remaining.dialog, ...(remaining.input ? { input: remaining.input } : {}) });
    if (box.dialogState.open.length === 0 && box.asking.length === 0) {
      // Answered here, the dialog is gone; waiting messages need not wait for a look at the screen.
      this.record(house, pet, box, { kind: "dialog-closed" });
      void this.flush(house, pet);
    }
    return dialogs.answer(payload, answer);
  }

  /**
   * Puts the dialog to the person until they answer, the agent stops waiting (`signal`), or the dialog closes
   * some other way (`record`): answered in the agent's session, the agent may keep waiting on a request whose
   * answer it will ignore (claude does), so its closing is what tells.
   */
  private async ask(house: string, pet: string, box: Mailbox, dialog: DialogQuestion, opened?: OpenDialog, signal?: AbortSignal): Promise<DialogAnswer | undefined> {
    const closed = new AbortController();
    const { promise: decided, resolve: decide } = Promise.withResolvers<"given" | "fenced" | "none">();
    const pending = { controller: closed, dialog: opened, decided };
    box.asking.push(pending);
    const combined = signal ? AbortSignal.any([signal, closed.signal]) : closed.signal;
    let outcome: "given" | "fenced" | "none" = "none";
    try {
      if (combined.aborted) return undefined;
      const answer = await this.askPerson(house, pet, dialog, combined, dialogLimit(box.agent));
      // Held meanwhile (its workspace paused, say): no answer goes to its VM; the dialog stays in its session.
      if (this.fenced(house, pet) !== undefined) { outcome = "fenced"; return undefined; }
      if (combined.aborted || answer === undefined) return undefined;
      outcome = "given";
      return answer;
    } finally {
      box.asking.splice(box.asking.indexOf(pending), 1);
      decide(outcome);
    }
  }

  /**
   * Queues a message for `pet` (Chat decides who: the routing rule). One whose `ref` the house already has is a
   * repeat (a channel replaying) and is dropped. An edit (`edits`) of a message still queued for that pet
   * replaces its text; otherwise it goes as a new message, marked as an edit. Refs are their channel's own (D11): a
   * message written in a place is a repeat, or edits, only of one written through the same channel.
   */
  /** `dropped`: not kept (a scout run's send gate is full, `GATE_MAX`): its sender is told so by whoever sent it. */
  send(house: string, pet: string, draft: MessageDraft): { activity: Activity; queued?: number; waiting?: true; dropped?: true } {
    // A scout run still starting (`gateSend`): kept, in order, until its task has gone first; past the bound, dropped.
    const gate = this.gates.get(key(house, pet));
    if (gate) {
      // A repeat of one kept (a channel replaying it, a retry): kept once.
      const channel = parsePlaceKey(draft.place)?.channel;
      if (draft.ref !== undefined && draft.edits === undefined && gate.some((kept) => kept.ref === draft.ref && kept.edits === undefined && parsePlaceKey(kept.place)?.channel === channel)) return { activity: "idle", waiting: true };
      if (gate.length >= GATE_MAX) {
        this.events.error(`bot ${house}/${pet}: a message sent while it starts was dropped: ${GATE_MAX} wait for it already`);
        return { activity: "idle", dropped: true };
      }
      gate.push(draft);
      this.events.info(`bot ${house}/${pet}: message kept until it has started`);
      return { activity: "idle", waiting: true };
    }
    const channel = parsePlaceKey(draft.place)?.channel;
    if (draft.ref !== undefined && this.store.byRef(house, draft.ref, channel)) return this.state(house, pet);
    if (draft.edits === undefined) return this.queue(house, pet, draft);
    const latest = this.store.byRef(house, draft.edits, channel);
    const box = this.boxes.get(key(house, pet));
    // Kept in the store only (a bot with no mailbox yet, held): a queued message just changes there.
    if (!box && this.waiting.has(key(house, pet)) && latest?.pet === pet && latest.status === "received") {
      this.store.setText(latest.id, draft.text);
      this.events.info(`bot ${house}/${pet}: queued message edited`);
      return this.state(house, pet);
    }
    // Unseen by the pet, the original just changes (an earlier edit's copy stays an edit). Only the text: the
    // header stays the original's, same sender and place; the edit's own facts (its date) are not shown.
    if (latest?.pet === pet && latest.status === "received" && !box?.sending.some((sending) => sending.id === latest.id) && box?.replace(latest.id, draft.text)) {
      this.store.setText(latest.id, draft.text);
      this.events.info(`bot ${house}/${pet}: queued message edited`);
      return this.state(house, pet);
    }
    return this.queue(house, pet, draft);
  }

  /**
   * Messages still waiting for the pet that are no longer for it (an inbox it left, paused or removed): taken out of
   * its queue and kept as `rejected`, never given to it. Those handed out already stay as they are. How many.
   */
  withdraw(house: string, pet: string, match: (message: Message) => boolean): number {
    const box = this.boxes.get(key(house, pet));
    if (!box) {
      // Stored only (held with no mailbox yet): taken out in the store, so its mailbox never takes them up.
      if (!this.waiting.has(key(house, pet))) return 0;
      const taken = this.store.unfinished(house, pet).filter((message) => message.status === "received" && match(message));
      return taken.filter((message) => this.markWithdrawn(house, message)).length;
    }
    // What is being typed now is handed out already: it stays, and finishes as it does.
    const taken = box.inbox.withdraw((message) => !box.sending.some(({ id }) => id === message.id) && match(message));
    for (const message of taken) this.markWithdrawn(house, message);
    // What waited behind them may go now.
    if (taken.length) void this.flush(house, pet);
    return taken.length;
  }

  /** `withdraw` for every bot of `house` with a mailbox or a stored queue here. How many in all. */
  withdrawAll(house: string, match: (message: Message) => boolean): number {
    const pets = new Set([...this.boxes.keys(), ...this.waiting.keys()].filter((name) => name.startsWith(`${house}/`)).map((name) => name.slice(house.length + 1)));
    let count = 0;
    for (const pet of pets) count += this.withdraw(house, pet, match);
    return count;
  }

  /**
   * A message the security system refused: kept as `rejected`, never given to the pet. It ends the pet's batch
   * (whatever its place): what waits goes now, joined by nothing after it. False for a repeat (a channel replaying), which is dropped.
   */
  reject(house: string, pet: string, draft: MessageDraft): boolean {
    if (draft.ref !== undefined && this.store.byRef(house, draft.ref, parsePlaceKey(draft.place)?.channel)) return false;
    this.store.add(house, pet, draft, "rejected");
    this.boxes.get(key(house, pet))?.inbox.close();
    void this.flush(house, pet);
    return true;
  }

  /** The pet answered: everything it had been given counts as answered. */
  answered(house: string, pet: string): void {
    const box = this.boxes.get(key(house, pet));
    if (!box) return;
    for (const message of box.awaiting) if (message.origin !== "cron") this.mark(message, "answered");
    box.awaiting = box.awaiting.filter((message) => message.origin === "cron");
    box.resumed.clear();
    this.watchResumed(house, pet, box);
  }

  /**
   * Stops what the pet's agent is doing (its turn), as its person asked: `idle` when it is doing nothing (nothing
   * is pressed: a key on an idle agent would do something else), `stopped` once it is seen waiting for input
   * (`leftover`: text it left in its input, which nothing is pasted over), `failed` when that cannot be seen. A
   * dialog Household is asking for it is answered instead (`answerDialogs`: refused with an interrupt). `fenced`, with
   * why (`fenced`), for a bot held, or held before its key went: nothing is pressed in its VM.
   */
  async interrupt(house: string, pet: string, answerDialogs: () => Promise<boolean>, waiting?: (text: string) => void): Promise<{ status: "stopped" | "idle" | "failed"; leftover?: string } | { status: "fenced"; reason: string }> {
    const name = `bot ${house}/${pet}`;
    // Frozen for a backup: the stop waits for the thaw (a moment), its person told so, and is applied then.
    if (this.backup.has(key(house, pet))) {
      waiting?.("its home is being backed up; it stops when the copy ends (a moment)");
      // Bounded: a resume that keeps failing never holds a stop for ever; then it is said, nothing pressed.
      if (!(await this.thawed(house, pet, this.timing.backupStopWaitMs ?? STOP_WAIT_MS))) return { status: "fenced", reason: "its home is being backed up and is not resumed yet: try the stop again in a moment" };
    }
    const box = this.boxes.get(key(house, pet));
    // Held: nothing is pressed in its VM (stopped, or about to be); its person is told why (a thaw that came with a hold
    // drops the stop it waited for, so).
    const fence = this.fenced(house, pet);
    if (fence !== undefined) return { status: "fenced", reason: fence };
    if (!box) return { status: "idle" };
    // A dialog only seen on screen is not the agent's to be refused: its card goes, and the agent is interrupted.
    const screenOnly = box.asking.length > 0 && box.asking.every(asking => asking.dialog !== undefined && asking.dialog === box.screenAsked);
    const asked = [...box.asking];
    if (asked.length > 0 && (await answerDialogs()) && !screenOnly) {
      // Stopped only once its agent was given the stop: a hold that landed meanwhile gave it nothing (`ask`). Each
      // dialog the stop ended decides at once; one it did not reach is waited for a moment at most, never held on.
      const none = new Promise<"none">((resolve) => setTimeout(() => resolve("none"), STOP_DECIDED_MS));
      if ((await Promise.all(asked.map((asking) => Promise.race([asking.decided, none])))).includes("fenced")) {
        const reason = this.fenced(house, pet) ?? HELD_FENCE;
        this.events.info(`${name}: not stopped, its dialog's stop not given: ${reason}`);
        return { status: "fenced", reason };
      }
      box.inbox.stopped();
      this.stoppedResumed(house, pet, box);
      this.events.info(`${name}: stopped by its person (its dialog refused with an interrupt)`);
      return { status: "stopped" };
    }
    if (box.inbox.activity === "idle" || !box.agent.interrupt) return { status: box.agent.interrupt ? "idle" : "failed" };
    // The fence goes into the press itself: a hold that lands while the adapter reads its screen sends no key.
    const result = await box.agent.interrupt(this.execIn(house, pet), () => this.fenced(house, pet) === undefined);
    if (result.status === "fenced") {
      const reason = this.fenced(house, pet) ?? HELD_FENCE;
      this.events.info(`${name}: not stopped, nothing pressed: ${reason}`);
      return { status: "fenced", reason };
    }
    if (result.status === "stopped") {
      this.record(house, pet, box, { kind: "dialog-closed" });
      box.inbox.stopped();
      this.stoppedResumed(house, pet, box);
      box.retry.reset();
      if (box.inbox.deliverable) box.retry.schedule(() => void this.flush(house, pet));
    }
    const { status, leftover } = result;
    this.events.info(`${name}: ${{ stopped: "stopped by its person", idle: "was doing nothing to stop", failed: "could not be stopped" }[status]}`);
    return { status, ...(leftover === undefined ? {} : { leftover }) };
  }

  /**
   * A scout run's send gate closed, from before its run can be placed: nothing sent to it is queued until `openSend`
   * (chat, its calling bot's passed messages, a retry), each kept in order, at most `GATE_MAX`. Its launch is not held.
   */
  gateSend(house: string, pet: string): void {
    if (!this.gates.has(key(house, pet))) this.gates.set(key(house, pet), []);
  }

  /** The gate open (the run's agent ready): `first` (its task) queued first, then what was kept, in order. Nothing when none is closed. */
  openSend(house: string, pet: string, first: MessageDraft): void {
    const kept = this.gates.get(key(house, pet));
    if (!kept) return;
    this.gates.delete(key(house, pet));
    for (const draft of [first, ...kept]) this.send(house, pet, draft);
  }

  /** A run that ended without its task (cancelled, failed): its gate goes with what was kept, none of it ever queued. */
  dropSend(house: string, pet: string): void {
    const kept = this.gates.get(key(house, pet));
    if (!kept) return;
    this.gates.delete(key(house, pet));
    if (kept.length) this.events.info(`bot ${house}/${pet}: ${kept.length} message${kept.length === 1 ? "" : "s"} sent while it started not delivered: it ended`);
  }

  /** Whether a scout run's send gate is closed (`gateSend`). */
  gated(house: string, pet: string): boolean {
    return this.gates.has(key(house, pet));
  }

  /** Hold queued messages and ignore old session events while its VM is restarting. */
  async suspend(house: string, pet: string): Promise<void> {
    this.suspended.add(key(house, pet));
    const box = this.boxes.get(key(house, pet));
    if (!box) return;
    box.retry.cancel();
    box.watch.cancel();
    for (const asking of box.asking) asking.controller.abort();
    while (box.flushing) await Bun.sleep(10);
    this.restarted(house, pet);
    box.inbox.markInboxCatchup();
  }

  isSuspended(house: string, pet: string): boolean {
    return this.suspended.has(key(house, pet));
  }

  resume(house: string, pet: string): void {
    this.suspended.delete(key(house, pet));
    void this.flush(house, pet);
  }

  /**
   * The chat routes to the mailboxes now (it has the bots' places), and the bots are placed: what was found interrupted
   * as they were made fails now and is told, each once; one whose status changed meanwhile (its bot's deletion failed
   * it) is neither. `going`: the bots whose VM this reload kept running as it was, their agent's session with it (a
   * VM outlives Household's stop). What they had been given and not answered (taken up as their mailbox was made) is
   * theirs still: their turn may well answer it. It is followed, not failed, and told only once their turn is seen lost:
   * the agent idle without having answered it, or its session ended (`loseResumed`); after long, said to be late
   * (`silent`). Any other bot's, or one of a harness that cannot say it is idle, is told now. One answered meanwhile:
   * nothing.
   */
  tellInterrupted(going: readonly { house: string; pet: string }[] = []): void {
    const kept = new Set(going.map(({ house, pet }) => key(house, pet)));
    for (const [name, box] of this.boxes) {
      if (!box.resumedUndecided) continue;
      box.resumedUndecided = false;
      const [house, pet] = [name.slice(0, name.indexOf("/")), name.slice(name.indexOf("/") + 1)];
      if (kept.has(name) && !this.held.has(name) && box.agent.isIdle) this.resumeAwaiting(house, pet, box);
      else this.loseResumed(house, pet, box);
    }
    const untold = this.untold;
    this.untold = [];
    for (const update of untold) {
      const failed = update.messages.filter((message) => this.mark(message, "failed"));
      if (failed.length > 0) this.report({ ...update, messages: failed });
    }
  }

  /**
   * What the bot's surviving session had been given before the restart, taken up as its mailbox was made, waits for its
   * turn's answer: the turn goes on (busy, so a stop presses), and its chat knows where it answers.
   */
  private resumeAwaiting(house: string, pet: string, box: Mailbox): void {
    const messages = box.awaiting.filter((message) => box.resumed.has(message.id));
    box.resumed.clear();
    if (messages.length === 0) return; // answered meanwhile
    for (const message of messages) box.resumed.add(message.id);
    box.resumedAt = this.clock.now();
    box.inbox.resumed();
    this.events.info(`bot ${house}/${pet}: its VM ran on through the restart: ${messages.length} message(s) it had been given wait for its turn to answer them`);
    this.report({ kind: "turn-resumed", house, pet, messages });
    this.watchResumed(house, pet, box);
  }

  /** Its person stopped the turn it resumed with: they know no reply comes; it is followed no more, nothing told. */
  private stoppedResumed(house: string, pet: string, box: Mailbox): void {
    if (box.resumedUndecided || box.resumed.size === 0) return;
    box.resumed.clear();
    this.watchResumed(house, pet, box);
  }

  /** Looks whether the turn that had the resumed messages is still going once the bot has been quiet a while. */
  private watchResumed(house: string, pet: string, box: Mailbox): void {
    box.cancelResumedWatch?.();
    box.cancelResumedWatch = undefined;
    const epoch = ++box.resumedEpoch;
    if (box.resumed.size === 0 || box.resumedUndecided) return;
    box.cancelResumedWatch = this.clock.after(CRON_QUIET_MS, () => void this.checkResumed(house, pet, box, epoch));
  }

  private async checkResumed(house: string, pet: string, box: Mailbox, epoch: number): Promise<void> {
    const current = () => this.boxes.get(key(house, pet)) === box && box.resumedEpoch === epoch;
    if (!current()) return;
    box.cancelResumedWatch = undefined;
    const blocked = () => this.paused(key(house, pet)) || this.restarting.has(key(house, pet)) || box.inbox.activity === "dialog" || box.asking.length > 0;
    if (blocked()) return this.watchResumed(house, pet, box);
    const agent = box.agent;
    let idle = false;
    try { idle = await agent.isIdle?.(this.execIn(house, pet)) ?? false; } catch { /* unknown: keep waiting */ }
    // Any event while the agent was looked at invalidates that look.
    if (!current()) return;
    if (blocked() || !sameDriver(box.agent, agent)) return this.watchResumed(house, pet, box);
    if (!idle) {
      // Counted from its last sign of life: one that works visibly (its tools' events) is never said to be late.
      if (this.clock.now() - Math.max(box.resumedAt, box.lastEventAt) < RESUMED_SILENT_MS) return this.watchResumed(house, pet, box);
      // Never seen idle, nothing answered for long (its agent gone, say): its person is told once that the reply may not
      // come, and it is followed no more. Its turn's end, if one comes, still answers them.
      const waiting = box.awaiting.filter((message) => box.resumed.has(message.id));
      box.resumed.clear();
      this.watchResumed(house, pet, box);
      this.events.info(`bot ${house}/${pet}: nothing answered for ${RESUMED_SILENT_MS / 60_000} min of what it had been given before the restart, and never seen idle`);
      if (waiting.length > 0) this.report({ kind: "silent", house, pet, messages: waiting, ...(box.resumedByHarness ? { harness: "answering" as const } : {}) });
      return;
    }
    this.events.info(`bot ${house}/${pet}: idle without answering what it had been given before the restart`);
    this.loseResumed(house, pet, box);
  }

  /** The turn that had the resumed messages is lost (idle without answering them, its session ended): failed, and told. */
  private loseResumed(house: string, pet: string, box: Mailbox): void {
    if (box.resumed.size === 0) return;
    const lost = box.awaiting.filter((message) => box.resumed.has(message.id));
    box.resumed.clear();
    this.watchResumed(house, pet, box);
    box.awaiting = box.awaiting.filter((message) => !lost.includes(message));
    // Not decided yet (the chat may not know the bots' places): told with the rest, by `tellInterrupted`.
    if (box.resumedUndecided) {
      box.resumedUndecided = false;
      if (lost.length > 0) this.untold.push({ kind: "failed", house, pet, messages: lost, why: "interrupted" });
      return;
    }
    // Its turn is over: it waits for input.
    box.inbox.stopped();
    this.fail(house, pet, lost, "interrupted", box.resumedByHarness);
  }

  /** Reconsider queued messages after a startup policy changes, without changing suspension state. */
  retry(house: string, pet: string): void { void this.flush(house, pet); }

  /** A pet's container was (re)started: whatever it had been given is lost with its session, a turn too. */
  restarted(house: string, pet: string): void {
    const box = this.boxes.get(key(house, pet));
    if (!box) return;
    box.sessionEpoch++;
    for (const asking of box.asking) asking.controller.abort();
    box.dialogState.clear();
    box.dialogHint = undefined; // a look still running belongs to the old session: its answer is dropped
    // The new process waits for input, even when it resumes the old session: a `session-started` that continues
    // keeps the activity it finds (a compaction mid-turn), so a turn cut off here would hold back scheduled prompts
    // for good.
    box.inbox.stopped();
    this.recoverInbox(house, pet, box);
    // What its old session was resumed with is lost with it: its person, never told so yet, is told now.
    this.loseResumed(house, pet, box);
    for (const message of box.awaiting) this.mark(message, "failed");
    box.awaiting = [];
    box.cronTurns.clear();
    this.watchCron(house, pet, box);
    box.memoryRevision = undefined;
    box.memoryEpoch++;
    box.typed = [];
    this.report({ kind: "turn-lost", house, pet, why: "session" });
  }

  /**
   * A send refused and kept: once its harness has refused every message for `BLOCKED_TELL_MS` in one stretch (refusals
   * less than `BLOCKED_GAP_MS` apart), its person is told they wait, once, until one goes or nothing waits. Never for a
   * dialog (its card or notice says messages wait for it): a stretch ends there. Told with what waits that someone waits
   * an answer to (no scheduled task's, no group line addressed to nobody); while there is none, nothing is told yet.
   */
  private refusedLong(house: string, pet: string, box: Mailbox, result: Extract<SendResult, { status: "refused" }>): void {
    const now = this.clock.now();
    const dialog = result.blockedBy === "dialog" || box.inbox.activity === "dialog" || box.asking.length > 0;
    const last = box.refusedAt;
    box.refusedAt = dialog ? undefined : { since: last && now - last.at < BLOCKED_GAP_MS ? last.since : now, at: now };
    if (!box.refusedAt || box.blockedTold || now - box.refusedAt.since < BLOCKED_TELL_MS) return;
    const waiting = box.inbox.queued().filter((message) => message.origin !== "cron" && !unaddressed(message));
    if (waiting.length === 0) return;
    box.blockedTold = true;
    this.events.info(`bot ${house}/${pet}: its harness has refused messages for ${BLOCKED_TELL_MS / 60_000} min (${result.reason}); its person is told`);
    this.report({ kind: "blocked", house, pet, messages: waiting, reason: result.reason });
  }

  /** An interrupted event may have been seen; summarize it instead of replaying its full body. */
  private recoverInbox(house: string, pet: string, box: Mailbox): void {
    for (const message of box.awaiting) if (message.origin === "inbox") {
      this.mark(message, "received");
      // Withdrawn since it was given (`withdrawnNow`): not given again.
      if (this.withdrawnNow(house, pet, message)) { this.markWithdrawn(house, message); continue; }
      box.inbox.push(message, true);
    }
    box.awaiting = box.awaiting.filter(message => message.origin !== "inbox");
  }

  /**
   * A deleted bot: its mailbox goes, with what it held (its queue in the store fails with it, `BotRecords.forgetBot`), so
   * a bot placed again under its name, even in this reload, starts with an empty one.
   */
  forget(house: string, pet: string): void {
    const name = key(house, pet);
    this.boxes.get(name)?.close();
    this.boxes.delete(name);
    this.suspended.delete(name);
    this.held.delete(name);
    this.fences.delete(name);
    this.waiting.delete(name);
    this.keptAsIs.delete(name);
    this.gates.delete(name);
    this.probing.get(name)?.next?.();
    this.probing.delete(name);
  }

  stop(): void {
    for (const box of this.boxes.values()) box.close();
    this.boxes.clear();
    this.suspended.clear();
    this.held.clear();
    this.fences.clear();
    this.waiting.clear();
    this.keptAsIs.clear();
    this.gates.clear();
    for (const state of this.probing.values()) state.next?.();
    this.probing.clear();
  }

  /** What the bot is doing as its events tell (idle, busy, dialog); undefined for one Household delivers nothing to. */
  activity(house: string, pet: string): Activity | undefined {
    return this.boxes.get(key(house, pet))?.inbox.activity;
  }

  /**
   * Calls `idle` once the bot is idle (at once, when it is now; else when its events next say so), and from then holds
   * what would be typed to it until `release`: a relaunch comes between turns, and nothing typed just before it is lost
   * with the old session. Nothing is held while it works: messages reach a busy bot as ever. `release` also cancels a
   * wait not reached; a restart with notice (`prepareRestart`) supersedes it.
   */
  atIdle(house: string, pet: string, idle: () => void): { release: () => void } {
    const name = key(house, pet);
    const waiter = { idle, held: false };
    this.idleWaiters.get(name)?.release();
    const release = () => {
      if (this.idleWaiters.get(name)?.waiter !== waiter) return;
      this.idleWaiters.delete(name);
      if (waiter.held) void this.flush(house, pet);
    };
    this.idleWaiters.set(name, { waiter, release });
    this.checkIdle(house, pet);
    return { release };
  }

  /**
   * Whether the bot is idle, so that its VM can be restarted losing nothing: idle as its events say, nothing being
   * typed, nothing typed to it unanswered (a message typed just now has no event yet). One Household delivers nothing
   * to: idle.
   */
  idle(house: string, pet: string): boolean {
    const box = this.boxes.get(key(house, pet));
    return !box || (box.inbox.activity === "idle" && !box.flushing && box.awaiting.length === 0 && box.typed.length === 0);
  }

  /** A waiter of `atIdle` whose bot is idle now: held, then told (synchronously, before anything else is typed). */
  private checkIdle(house: string, pet: string): void {
    const name = key(house, pet);
    const entry = this.idleWaiters.get(name);
    if (!entry || entry.waiter.held || this.restarting.has(name) || this.paused(name) || !this.idle(house, pet)) return;
    entry.waiter.held = true;
    entry.waiter.idle();
  }

  /** Whether delivery to the bot is held for a relaunch between its turns (`atIdle`). */
  private heldForRelaunch(name: string): boolean {
    return this.idleWaiters.get(name)?.waiter.held === true;
  }

  /** Ends the bot's restart notice's wait now (Restart now or a stop supersede it); no wait: nothing. */
  endNotice(house: string, pet: string): void {
    this.noticeEnds.get(key(house, pet))?.();
  }

  /** Hold ordinary delivery while the agent saves its work. The caller releases after VM restart.
   * The notice is ephemeral: it must never be replayed into the restarted VM. */
  async prepareRestart(house: string, pet: string, timeoutMs = 180_000, action: "restart" | "disable" = "restart", notice?: string): Promise<() => void> {
    const name = key(house, pet);
    const box = this.box(house, pet);
    // A restart with notice supersedes a relaunch waiting for idle: its notice goes, and it restarts the VM anyway.
    this.idleWaiters.get(name)?.release();
    if (this.restarting.has(name)) throw new Error("bot is already restarting");
    const text = notice ?? `Household will ${action === "disable" ? "stop" : "restart"} your VM shortly. Save your work and any important context to Household memory now, then finish this turn. Do not start new work or send messages. You have at most three minutes; files and installed packages will be preserved.`;
    let active = true;
    let accepted = false;
    let turn: string | undefined;
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const observe = (event: AgentEvent) => {
      if (event.kind === "prompt-accepted" && sameSubmission(box.agent, text, event.text)) {
        accepted = true;
        turn = event.turn;
      }
      if (accepted && ((event.kind === "turn-finished" && event.turn === turn) ||
        (event.kind === "turn-failed" && (event.scope === "session" || event.turn === turn)))) finish();
    };
    this.restarting.set(name, observe);
    // Restart now or a stop end the wait at once (`endNotice`): the restart goes on, or gives way, without it.
    const end = () => { active = false; finish(); };
    this.noticeEnds.set(name, end);
    const cancelDeadline = this.clock.after(timeoutMs, () => {
      active = false;
      this.events.info(`bot ${house}/${pet}: restart grace period expired`);
      finish();
    });
    const release = () => {
      active = false;
      cancelDeadline();
      if (this.restarting.get(name) === observe) this.restarting.delete(name);
      void this.flush(house, pet);
    };
    const current = () => active && this.boxes.get(name) === box && !this.paused(name);
    const canSubmit = () => current() && box.inbox.activity === "idle";
    const exec: Exec = (command, stdin) => {
      if (!current()) return Promise.resolve({ ok: false, output: "restart preparation ended" });
      return this.execIn(house, pet)(command, stdin);
    };
    const notify = async () => {
      while (active) {
        if (this.boxes.get(name) !== box || this.paused(name)) { finish(); return; }
        if (!box.flushing && canSubmit() && await box.agent.isIdle?.(exec)) {
          if (!canSubmit()) continue;
          this.events.info(`bot ${house}/${pet}: notifying harness before VM restart`);
          const result = await box.agent.send(exec, text, canSubmit);
          if (result.status === "sent") return;
          // Stuck means submission is uncertain; never type the notice a second time.
          if (result.status === "stuck") {
            this.events.error(`bot ${house}/${pet}: restart notification submission uncertain`);
            return;
          }
        }
        await Promise.race([done, new Promise<void>(resolve => this.clock.after(250, resolve))]);
      }
    };
    // A hung probe/send must not hold the grace period open. Submission checks the deadline too.
    void notify().catch(error => {
      this.events.error(`bot ${house}/${pet}: restart notification failed: ${String(error)}`);
      finish();
    });
    await done;
    active = false;
    cancelDeadline();
    if (this.noticeEnds.get(name) === end) this.noticeEnds.delete(name);
    return release;
  }

  /**
   * The messages of `origin` are held (p5-design.md §3.4, N1): its plugin is off or failed. They stay queued in every
   * mailbox, in place, and stored as they are; each mailbox passes over them, so what waits behind them still goes, and
   * none is handed out from now on (a flush that picked one before re-checks). A mailbox made later holds them too.
   * Withdrawal, restarts and recovery work on them as ever. A message already being typed (`box.sending`) counts as
   * handed out, as for `withdraw`: a hold that lands during its `agent.send` does not stop it. Named apart from `hold`,
   * which holds a bot.
   */
  holdOrigin(origin: string): void {
    this.heldOrigins.add(origin);
    for (const box of this.boxes.values()) box.inbox.hold(origin);
  }

  /**
   * Lets the messages of `origin` go again (its plugin is on): in every mailbox, inbox events as a catch-up (one digest
   * per place, not a turn each), and every mailbox with something to deliver is flushed. Nothing is read from the store:
   * they never left their queues. With no mailbox yet (the start), only the set changes: the mailboxes made later start
   * unmasked.
   */
  releaseOrigin(origin: string): void {
    if (!this.heldOrigins.delete(origin)) return;
    for (const [name, box] of this.boxes) {
      box.inbox.release(origin);
      if (origin === "inbox") box.inbox.markInboxCatchup();
      if (box.inbox.deliverable > 0) void this.flush(name.slice(0, name.indexOf("/")), name.slice(name.indexOf("/") + 1));
    }
  }

  /**
   * Whether what the bot had been given before a restart is settled: its mailbox exists, and the messages it was given
   * are told interrupted (failed) or followed as its surviving session's (`tellInterrupted`). Until then a scheduled turn
   * for it waits (`Turns.ready`), so how fast a start runs never decides whether a recurring task's catch-up fires (its
   * last run still unfinished, or failed). P5.4 review, M3.
   */
  recoverySettled(house: string, pet: string): boolean {
    const box = this.boxes.get(key(house, pet));
    return !!box && !box.resumedUndecided && !this.untold.some((update) => update.house === house && update.pet === pet);
  }

  /** Whether the messages of `origin` are held now (`holdOrigin`): a scheduled turn of it waits (`Turns.ready`). */
  isOriginHeld(origin: string): boolean {
    return this.heldOrigins.has(origin);
  }

  /** Admit an already persisted scheduler message; the scheduler commits it atomically with its run. */
  acceptScheduled(house: string, pet: string, message: Message): void {
    // Its row is the scheduler's: a bot with no mailbox yet takes it up from the store once it has one.
    if (!this.boxes.has(key(house, pet)) && this.waiting.has(key(house, pet))) return;
    this.box(house, pet).queue(message);
    void this.flush(house, pet);
  }

  private queue(house: string, pet: string, draft: MessageDraft): { activity: Activity; queued?: number; waiting?: true } {
    if (!this.boxes.has(key(house, pet)) && this.waiting.has(key(house, pet))) {
      this.store.add(house, pet, draft);
      this.events.info(`bot ${house}/${pet}: message stored (bot unavailable)`);
      return this.state(house, pet);
    }
    const box = this.box(house, pet);
    const message = this.store.add(house, pet, draft);
    box.queue(message);
    if (unfetched(message)) void this.fetch(house, pet, box, message);
    if (draft.origin === "inbox" && (this.paused(key(house, pet)) || box.inbox.activity !== "idle")) box.inbox.markInboxCatchup();
    this.events.info(`bot ${house}/${pet}: message queued (bot is ${box.inbox.activity}, ${box.inbox.size} waiting${heldNote(box.inbox, true)})`);
    void this.flush(house, pet);
    return this.state(house, pet);
  }

  private state(house: string, pet: string): { activity: Activity; queued?: number; waiting?: true } {
    if (!this.boxes.has(key(house, pet)) && this.waiting.has(key(house, pet))) {
      // No depth: a queue that grows while the bot cannot run is never read, nor counted, to answer a sender.
      return { activity: "idle", waiting: true };
    }
    const { inbox } = this.box(house, pet);
    return { activity: inbox.activity, queued: inbox.size, ...(this.held.has(key(house, pet)) ? { waiting: true as const } : {}) };
  }

  private box(house: string, pet: string): Mailbox {
    const box = this.boxes.get(key(house, pet));
    if (!box) throw new HouseholdError(`unknown bot ${house}/${pet}`);
    return box;
  }

  /** A message typed to the bot: `delivered`, kept so even if it was withdrawn (`rejected`) while it was being typed. */
  private submitted(message: Message): void {
    if (this.mark(message, "delivered")) return;
    if (this.store.setStatus(message.id, "delivered", "rejected")) {
      message.status = "delivered";
      this.events.info(`message ${message.id}: delivered as it was withdrawn; kept as delivered`);
    }
  }

  /**
   * The one check of whether a queued inbox event is no longer to be given, wherever it would (re)enter the bot's queue:
   * at its pick, when a refused send's messages go back to waiting, as a queue is taken up (a start, a hold let go) and
   * after its VM restarts. Withdrawn: its inbox's incarnation no longer live (`generationGone`), kept as `rejected` in the
   * store, or no longer for its bot by the config it was placed by (paused, unsubscribed, quiet, gone, inboxes off:
   * `eligible`). Never asked once a message is handed to the harness: that one finishes, as it does.
   */
  private withdrawnNow(house: string, pet: string, message: Message): boolean {
    if (message.origin !== "inbox") return false;
    if (this.generationGone(house, message) || (this.eligible !== undefined && !this.eligible(house, pet, message))) return true;
    if (message.ref === undefined) return false;
    const kept = this.store.byRef(house, message.ref, parsePlaceKey(message.place)?.channel);
    return kept?.id === message.id && kept.status === "rejected";
  }

  /** A queued message taken out of the queue for good: `rejected` (one the store has so already is just taken, said nowhere). */
  private markWithdrawn(house: string, message: Message): boolean {
    if (this.mark(message, "rejected", true)) return true;
    if (message.ref !== undefined && this.store.byRef(house, message.ref, parsePlaceKey(message.place)?.channel)?.status === "rejected") { message.status = "rejected"; return true; }
    this.events.info(`message ${message.id}: not marked rejected: its status changed meanwhile`);
    return false;
  }

  /**
   * Moves a message on from the status it has: never from one it has been given meanwhile (its bot's deletion failing
   * its queue), which stays. Whether it moved. `quiet`: one the store has at `status` already moved (said nowhere).
   */
  private mark(message: Message, status: MessageStatus, quiet = false): boolean {
    if (message.status === status) return true;
    if (!this.store.setStatus(message.id, status, message.status)) {
      if (!quiet) this.events.info(`message ${message.id}: not marked ${status}: its status changed meanwhile`);
      return false;
    }
    message.status = status;
    return true;
  }

  private fail(house: string, pet: string, messages: Message[], why: "stuck" | "interrupted", harness = false): void {
    if (messages.length === 0) return;
    for (const message of messages) this.mark(message, "failed");
    this.report({ kind: "failed", house, pet, messages, why, ...(harness ? { harness: true as const } : {}) });
  }

  private record(house: string, pet: string, box: Mailbox, event: AgentEvent): OpenDialog | undefined {
    box.lastEventAt = this.clock.now();
    this.watchCron(house, pet, box);
    this.watchResumed(house, pet, box);
    if (event.kind === "dialog-hint") {
      box.dialogHint = event;
      this.lookForHint(house, pet, box);
      return undefined;
    }
    if (event.kind === "tool-finished") box.dialogState.finished(event);
    const opened = event.kind === "dialog-opened" ? box.dialogState.opened(event) : undefined;
    if (opened) {
      // Even a second dialog invalidates an in-flight terminal probe.
      this.watchDialogs(house, pet, box);
    }
    // A dialog no hook brought: if its agent can read it off the screen, its person answers it from the chat.
    const onScreen = opened?.dialog === "unknown" && opened === event && !!box.agent.screenDialog && !box.screenAsked;
    if (onScreen) void this.askScreen(house, pet, box, opened);
    if (event.kind === "dialog-closed") {
      const closed = box.dialogState.closed(event);
      if (closed.length) this.watchDialogs(house, pet, box);
      const all = !(event.call || event.input || event.turn || event.agent);
      for (const asking of box.asking) if (all || (asking.dialog && closed.includes(asking.dialog))) asking.controller.abort();
      if (!all && closed.length === 0) return;
      const remaining = box.dialogState.open.at(-1);
      if (remaining) {
        this.report({ kind: "dialog", house, pet, dialog: remaining.dialog, ...(remaining.input ? { input: remaining.input } : {}) });
        return;
      }
      // All closed: a hint kept meanwhile may be about one drawn after them.
      this.lookForHint(house, pet, box);
    }
    if (event.kind === "session-started" && !event.continues) { box.dialogState.clear(); box.dialogHint = undefined; box.sessionEpoch++; }
    if (event.kind === "session-started") { box.memoryRevision = undefined; box.memoryEpoch++; }
    this.restarting.get(key(house, pet))?.(event);
    if (!box.inbox.observe(event)) {
      // Another dialog while one is open (permissions for calls in parallel) is its own; a screen-only one is the same.
      if (event.kind === "dialog-opened" && event.dialog !== "unknown") this.report({ kind: "dialog", house, pet, dialog: event.dialog, ...(event.input ? { input: event.input } : {}) });
      return opened;
    }
    // The agent's text is for the person to glimpse (the live message); the answer is logged with the turn's end.
    const visible = this.sanitizeEvent?.(house, pet, event) ?? event;
    this.events.agent(house, pet, visible);
    const turn = "turn" in event && event.turn !== undefined ? { turn: event.turn } : {};
    if (event.kind === "turn-finished" || event.kind === "turn-failed") {
      const completed = box.awaiting.filter(message => message.origin === "cron" && ((event.kind === "turn-failed" && event.scope === "session") || (box.cronTurns.has(message.id) && box.cronTurns.get(message.id) === event.turn)));
      this.store.turnEvent?.(completed.map(message => message.id), visible);
      for (const message of completed) {
        this.mark(message, event.kind === "turn-finished" ? "answered" : "failed");
        box.cronTurns.delete(message.id);
      }
      box.awaiting = box.awaiting.filter(message => !completed.includes(message));
    }
    // A harness that cannot say it is idle: its turn's end says it, back from being kept (`probing`).
    const settling = (event.kind === "turn-finished" || event.kind === "turn-failed") && !box.agent.isIdle && this.probing.has(key(house, pet));
    if (settling) {
      // A harness that cannot say it is idle: its turn's end says it, back from being kept (`probing`).
      this.events.info(`bot ${house}/${pet}: its harness works again, and its turn ended, so what waited for it goes now`);
      queueMicrotask(() => { if (this.probing.has(key(house, pet)) && this.boxes.get(key(house, pet)) === box) this.settleProbe(house, pet, box); });
    }
    if (event.kind === "turn-finished") {
      this.answered(house, pet);
      const text = visible.kind === "turn-finished" ? visible.text.trim() : "";
      this.report({ kind: "turn-finished", house, pet, ...turn, ...(text ? { text } : {}) });
    }
    if (event.kind === "prompt-accepted") {
      const messages = this.typedAs(box, event.text);
      for (const message of messages) if (message.origin === "cron") box.cronTurns.set(message.id, event.turn);
      this.store.turnEvent?.(messages.filter(m => m.origin === "cron").map(m => m.id), visible);
      this.report({ kind: "turn-started", house, pet, ...turn, messages });
    }
    // A Household tool that failed in a scheduled task's turn (its reply, a file): the run's outcome says so.
    if (visible.kind === "tool-finished" && visible.failed && visible.household) {
      const running = box.awaiting.filter(message => message.origin === "cron" && box.cronTurns.has(message.id) && (visible.turn === undefined || box.cronTurns.get(message.id) === visible.turn));
      if (running.length > 0) this.store.turnEvent?.(running.map(message => message.id), visible);
    }
    if (visible.kind === "tool-started" || visible.kind === "tool-finished" || visible.kind === "tool-review") this.report({ kind: "progress", house, pet, event: visible });
    if (visible.kind === "notification" && visible.audience === "chat") this.report({ kind: "notification", house, pet, text: visible.text });
    if (event.kind === "session-started" && !event.continues) {
      this.loseResumed(house, pet, box);
      this.recoverInbox(house, pet, box);
      for (const message of box.awaiting) if (message.origin === "cron") this.mark(message, "failed");
      box.awaiting = box.awaiting.filter((message) => message.origin !== "cron");
      box.cronTurns.clear();
    }
    if (event.kind === "turn-failed") this.recoverInbox(house, pet, box);
    if (event.kind === "turn-failed") this.report({ kind: "turn-lost", house, pet, why: "failed", ...turn });
    if (event.kind === "session-started" && !event.continues) this.report({ kind: "turn-lost", house, pet, why: "session" });
    if (event.kind === "dialog-opened") this.report({ kind: "dialog", house, pet, dialog: event.dialog, ...(event.input ? { input: event.input } : {}), ...(onScreen ? { screen: true as const } : {}) });
    if (event.kind === "dialog-closed") this.report({ kind: "dialog", house, pet });
    // Idle now: a relaunch waiting for it is held for before anything else is typed (`atIdle`).
    this.checkIdle(house, pet);
    return opened;
  }

  /**
   * A late hint that something waits on screen is a dialog only if the screen shows one now. While other dialogs
   * are open it may be about one of them or one after them: it is kept and looked at again once they all close.
   * With the input box back (answered meanwhile, or nothing there), it goes quietly: no notice, nothing held.
   * A bot sends hints at will, past the event rate: one look at a time, at most one every HINT_LOOK_MS, and hints
   * that come meanwhile make one more look after it.
   */
  private lookForHint(house: string, pet: string, box: Mailbox): void {
    if (!box.dialogHint || box.hintLooking || box.dialogState.open.length) return;
    box.hintLooking = true;
    const wait = box.hintLookedAt + HINT_LOOK_MS - this.clock.now();
    if (wait <= 0) return void this.lookAtHint(house, pet, box);
    box.cancelHintLook = this.clock.after(wait, () => void this.lookAtHint(house, pet, box));
  }

  private async lookAtHint(house: string, pet: string, box: Mailbox): Promise<void> {
    box.cancelHintLook = undefined;
    const hint = box.dialogHint;
    if (this.boxes.get(key(house, pet)) !== box || !hint || box.dialogState.open.length) { box.hintLooking = false; return; }
    box.dialogHint = undefined;
    box.hintLookedAt = this.clock.now();
    const epoch = box.sessionEpoch, seen = box.dialogs;
    // Frozen for a backup: the screen is looked at once it is resumed.
    await this.thawed(house, pet);
    const visible = await box.agent.dialogVisible(this.execIn(house, pet)).catch(() => undefined);
    box.hintLooking = false;
    // A restart meanwhile: what was on the old session's screen is nothing now.
    if (this.boxes.get(key(house, pet)) !== box || box.sessionEpoch !== epoch) return this.lookForHint(house, pet, box);
    // Dialogs opened or closed while the screen was looked at: the hint waits for them to close, or is looked at anew.
    if (box.dialogs !== seen || box.dialogState.open.length) box.dialogHint ??= hint;
    else if (visible === true) this.record(house, pet, box, { kind: "dialog-opened", dialog: "unknown", summary: hint.summary });
    this.lookForHint(house, pet, box);
  }

  /**
   * A dialog only seen on screen, put to the person as a question with its options (it may be drawn a little
   * after the agent said so). Their choice is pressed only while the same dialog is still drawn. One that cannot
   * be read stays in the terminal, and the person is told so.
   */
  private async askScreen(house: string, pet: string, box: Mailbox, opened: OpenDialog): Promise<void> {
    const screen = box.agent.screenDialog!;
    const name = `bot ${house}/${pet}`;
    const open = () => this.boxes.get(key(house, pet)) === box && box.dialogState.open.includes(opened);
    box.screenAsked = opened;
    try {
      // Kept as it is (its harness's run over): its screen is not read; it stays in the terminal. Any other held bot's is.
      if (this.keptAsIs.has(key(house, pet))) return void this.report({ kind: "dialog", house, pet, dialog: "unknown" });
      // A VM frozen for a backup shows nothing: its screen is read once it is resumed.
      if (!(await this.thawed(house, pet))) return void this.report({ kind: "dialog", house, pet, dialog: "unknown" });
      let read: ScreenDialog | undefined;
      for (const wait of this.timing.screenDialogReadsMs ?? [0, 500, 1_500]) {
        if (wait) await Bun.sleep(wait);
        if (!open()) return;
        read = await screen.read(this.execIn(house, pet)).catch(() => undefined);
        if (read) break;
      }
      if (!open()) return;
      if (!read) {
        this.events.info(`${name}: a dialog on screen could not be read; it stays in the terminal`);
        this.report({ kind: "dialog", house, pet, dialog: "unknown" });
        return;
      }
      // Seen drawn: once the screen no longer shows it, the watch closes it (answered in the terminal meanwhile).
      box.screenDialog = opened;
      const options = read.options.map(({ label, description }) => ({ label, ...(description ? { description } : {}) }));
      const answer = await this.ask(house, pet, box, { kind: "questions", questions: [{ text: read.question, options, multiSelect: false }] }, opened);
      // Gone meanwhile, or stopped (`interrupt` presses what cancels it): nothing to press here.
      if (!open() || answer?.kind === "stopped") return;
      const first = answer?.kind === "answers" ? answer.answers[0] : undefined;
      const chosen = first && "chosen" in first ? read.options.find(option => option.label === first.chosen[0]) : undefined;
      if (!chosen) {
        // Not answered with an option (no answer in time, words instead, refused): only the terminal can answer it now.
        this.events.info(`${name}: the dialog on screen was not answered with an option; it stays in the terminal`);
        this.report({ kind: "dialog", house, pet, dialog: "unknown" });
        return;
      }
      // Held since it was asked (its workspace paused): nothing is pressed in its VM, now or while the adapter reads
      // its screen before a key (the fence goes into the press itself: `still`).
      const still = () => this.fenced(house, pet) === undefined;
      // Pressed only in a VM that runs: one frozen for a backup meanwhile is waited for (its answer kept, not dropped).
      if (!(await this.thawed(house, pet))) {
        this.events.info(`${name}: the dialog on screen was answered while its bot was paused for a backup that did not end in time; it stays in the terminal`);
        this.report({ kind: "dialog", house, pet, dialog: "unknown" });
        return;
      }
      // A choice that failed midway may or may not have pressed its key: unknown, and not counted as answered.
      const choice = still() ? await screen.choose(this.execIn(house, pet), read, chosen.key, still).catch(() => "unknown" as const) : "fenced";
      if (choice === "fenced") {
        // Truthfully: no key that answers it went, but an arrow may have moved its highlight (the trust menu).
        this.events.info(`${name}: the dialog on screen got no answer from the chat, the bot held meanwhile (${this.fenced(house, pet) ?? HELD_FENCE}): no key that answers it went (an arrow may have moved its highlight); it stays in the terminal`);
        // Still waiting there: once the hold is let go (a placement rolled back), its owner knows to answer it there.
        this.report({ kind: "dialog", house, pet, dialog: "unknown" });
        return;
      }
      if (choice !== "taken" && choice !== "gone") {
        // It still waits in the terminal, and the person is told so.
        this.events.info(choice === "not-pressed"
          ? `${name}: the dialog on screen changed before its answer came; nothing pressed`
          : choice === "not-taken"
            ? `${name}: the answer from the chat was not confirmed on screen (${chosen.key}); the dialog stays in the terminal`
            : `${name}: answering the dialog on screen failed; whether ${chosen.key} was pressed is unknown, and the dialog stays in the terminal`);
        this.report({ kind: "dialog", house, pet, dialog: "unknown" });
        return;
      }
      this.events.info(choice === "taken"
        ? `${name}: dialog on screen answered from the chat (${chosen.key})`
        : `${name}: the dialog on screen was gone before its answer came (answered in the terminal?); nothing pressed`);
      // Answered, or gone without its answer: either way it is gone: a next one on screen is a new dialog, asked anew; waiting messages need not wait for a look.
      box.dialogState.remove(opened);
      if (box.screenDialog === opened) box.screenDialog = undefined;
      this.watchDialogs(house, pet, box);
      if (box.dialogState.open.length === 0 && box.asking.length === 0) {
        this.record(house, pet, box, { kind: "dialog-closed" });
        void this.flush(house, pet);
      }
    } finally {
      if (box.screenAsked === opened) box.screenAsked = undefined;
    }
  }

  /**
   * The messages Household typed that a prompt the agent took is: the batch typed as that text (it may report it
   * before the typing is over). Batches typed before it are not waited for any more (the agent took them in
   * another way, or not at all); none when the prompt is not one of Household's.
   */
  private typedAs(box: Mailbox, prompt: string): Message[] {
    const at = box.typed.findIndex((typed) => sameSubmission(box.agent, typed.text, prompt));
    if (at < 0) return [];
    const typed = box.typed.splice(0, at + 1).at(-1)!;
    typed.accepted = true;
    return typed.messages;
  }

  /** Missing acceptance/end hooks must not hold the entire inbox forever, even with nothing queued yet. */
  private watchCron(house: string, pet: string, box: Mailbox): void {
    box.cancelCronWatch?.();
    box.cancelCronWatch = undefined;
    const epoch = ++box.cronEpoch;
    if (!box.awaiting.some(message => message.origin === "cron")) return;
    box.cancelCronWatch = this.clock.after(CRON_QUIET_MS, () => void this.recoverCron(house, pet, box, epoch));
  }

  private async recoverCron(house: string, pet: string, box: Mailbox, epoch: number): Promise<void> {
    const current = () => this.boxes.get(key(house, pet)) === box && box.cronEpoch === epoch;
    if (!current()) return;
    box.cancelCronWatch = undefined;
    if (!box.awaiting.some(message => message.origin === "cron")) return;
    const blocked = () => box.flushing || this.paused(key(house, pet)) || this.restarting.has(key(house, pet)) || box.inbox.activity === "dialog" || box.asking.length > 0;
    if (blocked()) return this.watchCron(house, pet, box);
    const agent = box.agent;
    let idle = false;
    try { idle = await agent.isIdle?.(this.execIn(house, pet)) ?? false; } catch { /* unknown: keep waiting */ }
    // Any event while the terminal was being inspected invalidates that observation.
    if (!current()) return;
    if (!idle || blocked() || !sameDriver(box.agent, agent)) return this.watchCron(house, pet, box);
    const stale = box.awaiting.filter(message => message.origin === "cron");
    const error = "Scheduled turn accounting lost: agent is idle without a correlated completion; task will not be replayed";
    for (const message of stale) {
      const turn = box.cronTurns.get(message.id);
      this.store.turnEvent?.([message.id], { kind: "turn-failed", error, ...(turn !== undefined ? { turn } : {}) });
      this.mark(message, "failed");
      box.cronTurns.delete(message.id);
      this.report({ kind: "turn-lost", house, pet, why: "failed", ...(turn !== undefined ? { turn } : {}) });
    }
    box.awaiting = box.awaiting.filter(message => !stale.includes(message));
    box.typed = box.typed.filter(typed => !typed.messages.some(message => stale.includes(message)));
    box.inbox.stopped();
    this.events.error(`bot ${house}/${pet}: ${error}`);
    this.watchCron(house, pet, box);
    void this.flush(house, pet);
  }

  /** Closes a dialog that is no longer on screen, or looks again later. */
  private async watchDialog(house: string, pet: string, box: Mailbox): Promise<void> {
    const seen = box.dialogs;
    if (!this.current(house, pet, box, seen) || box.inbox.activity !== "dialog") return;
    // PermissionRequest is synchronous: while its hook waits for our answer the native prompt may not be
    // drawn at all, especially for a background agent. An empty main input cannot dismiss that request.
    // A main dialog can still be dismissed in the terminal: first observe it drawn, then gone.
    const only = box.dialogState.open.length === 1 ? box.dialogState.open[0] : undefined;
    if (box.asking.length && (!only || only.agent !== undefined)) return box.watch.schedule(() => void this.watchDialog(house, pet, box));
    // Frozen for a backup, or kept as it is (its harness's run over): its screen is not asked now; looked at again
    // later, never taken as dismissed. Any other held bot is followed to the end of its turn, its dialogs with it.
    if (this.backup.has(key(house, pet)) || this.keptAsIs.has(key(house, pet))) return box.watch.schedule(() => void this.watchDialog(house, pet, box));
    // A harness that fails to say is unknown, never an error nothing handles.
    const visible = await box.agent.dialogVisible(this.execIn(house, pet)).catch(() => undefined);
    if (!this.current(house, pet, box, seen) || box.inbox.activity !== "dialog") return;
    if (visible === undefined) return box.watch.schedule(() => void this.watchDialog(house, pet, box));
    if (visible) {
      box.screenDialog = only;
      return box.watch.schedule(() => void this.watchDialog(house, pet, box));
    }
    if (box.asking.length && box.screenDialog !== only) return box.watch.schedule(() => void this.watchDialog(house, pet, box));
    this.record(house, pet, box, { kind: "dialog-closed" });
    void this.flush(house, pet);
  }

  /** Membership changes invalidate a terminal observation, including when one of parallel dialogs closes. */
  private watchDialogs(house: string, pet: string, box: Mailbox): void {
    box.dialogs += 1;
    box.screenDialog = undefined;
    box.watch.reset();
    if (box.dialogState.open.length) box.watch.schedule(() => void this.watchDialog(house, pet, box));
  }

  /** The box still belongs to the pet and no dialog opened since `seen`. */
  private current(house: string, pet: string, box: Mailbox, seen: number): boolean {
    return this.boxes.get(key(house, pet)) === box && box.dialogs === seen;
  }

  /**
   * Fetches the message's files (one fetch at a time), and keeps what came of them; never rejects. Files that
   * cannot be fetched here (no fetcher) fail.
   */
  private fetch(house: string, pet: string, box: Mailbox, message: Message): Promise<void> {
    const running = box.fetching.get(message.id);
    if (running) return running;
    const files = message.attachments ?? [];
    const fetching = (this.attachments ? this.attachments.fetch(house, pet, box.home, message) : Promise.reject(new HouseholdError("files are not accepted here")))
      .catch((error) => {
        const why = this.botErrors.text(error, { house, pet, what: `the files of message ${message.id}` });
        return files.map((file) => (fetched(file) ? file : { ...file, failed: `not downloaded: ${why}` }));
      })
      .then((attachments) => {
        message.attachments = attachments;
        this.store.setAttachments(message.id, attachments);
      })
      .catch((error) => this.events.error(`bot ${house}/${pet}: files of message ${message.id} not kept: ${(error as Error).message}`))
      .finally(() => box.fetching.delete(message.id));
    box.fetching.set(message.id, fetching);
    return fetching;
  }

  /**
   * Delivers queued messages while allowed, one message or one batch at a time; one flush per pet at a time. A
   * batch that may still grow waits for its place to be quiet.
   */
  private async flush(house: string, pet: string): Promise<void> {
    const box = this.boxes.get(key(house, pet));
    // Back from being kept as it was: looked at first (`probing`), whatever its queue holds; nothing typed meanwhile.
    if (box && this.probing.has(key(house, pet))) return void this.probe(house, pet, box);
    if (!box || box.flushing || this.paused(key(house, pet)) || this.restarting.has(key(house, pet)) || this.heldForRelaunch(key(house, pet)) || this.deliveryPolicy?.(house, pet).blocked) return;
    const firstRef = this.deliveryPolicy?.(house, pet).firstRef;
    if (firstRef) box.inbox.prioritize(firstRef);
    box.flushing = true;
    box.retry.cancel();
    const name = `bot ${house}/${pet}`;
    try {
      for (let next = box.inbox.next(this.timing.batchMax); next.messages.length > 0; next = box.inbox.next(this.timing.batchMax)) {
        if (this.paused(key(house, pet)) || this.restarting.has(key(house, pet)) || this.heldForRelaunch(key(house, pet)) || this.deliveryPolicy?.(house, pet).blocked) return;

        if (next.messages[0]?.origin === "cron" && box.awaiting.some(message => message.origin === "cron")) return;
        if (next.messages[0]?.origin === "inbox" && box.awaiting.some(message => message.origin === "inbox")) { box.inbox.markInboxCatchup(); return; }
        // A fresh mailbox cannot know whether the surviving VM is still working. Probe before
        // every cron, including restored ones; an unavailable/unknown session is retried safely.
        if (next.messages[0]?.origin === "cron" || next.messages[0]?.origin === "inbox") {
          let idle = false;
          try { idle = await box.agent.isIdle?.(this.execIn(house, pet)) ?? false; } catch { /* retry */ }
          if (this.boxes.get(key(house, pet)) !== box || this.paused(key(house, pet))) return;
          if (!idle || box.inbox.activity !== "idle") {
            box.inbox.markInboxCatchup();
            box.retry.schedule(() => void this.flush(house, pet));
            return;
          }
        }
        if (!next.complete && box.quietLeft() > 0) return box.awaitQuiet(() => void this.flush(house, pet));
        const fetching = next.messages.filter(unfetched);
        if (fetching.length > 0) {
          void Promise.all(fetching.map((message) => this.fetch(house, pet, box, message))).then(() => this.flush(house, pet));
          return;
        }
        // Picked before the probe, the quiet wait or the files: one withdrawn meanwhile, or of an origin held meanwhile,
        // is not sent (pick again: a held one is passed over, and stays queued).
        if (!box.inbox.holds(next.messages) || box.inbox.masks(next.messages)) continue;
        // One no longer to be given at all (its inbox removed or made again since it was queued): withdrawn, pick again.
        const gone = next.messages.filter((message) => this.withdrawnNow(house, pet, message));
        if (gone.length) {
          for (const message of box.inbox.withdraw((queued) => gone.some(({ id }) => id === queued.id))) this.markWithdrawn(house, message);
          continue;
        }
        const messages = next.messages as [Message, ...Message[]];
        box.sending = messages;
        const zone = this.timezone?.();
        const clock = zone ? block(CLOCK_TAG,[tagFreeJson({ timezone:zone, now:new Date(this.clock.now()).toISOString(), local:new Intl.DateTimeFormat("sv-SE",{timeZone:zone,dateStyle:"short",timeStyle:"long"}).format(this.clock.now()) })]) + "\n" : "";
        const memory = this.memoryContext?.(house, pet);
        const memoryEpoch = box.memoryEpoch;
        const memoryText = memory && memory.revision !== box.memoryRevision ? memory.text : "";
        const typed: Mailbox["typed"][number] = { text: clock + memoryText + (next.digest ? inboxDigest(messages) : promptText(...messages)), messages };
        box.typed = [...box.typed, typed].slice(-TYPED_KEPT);
        const scheduled = messages.filter(message => message.origin === "cron");
        // Commit before the external side effect. A crash with uncertain submission must not replay a cron.
        for (const message of scheduled) this.mark(message, "dispatching");
        box.awaiting.push(...scheduled);
        let result: SendResult;
        let record: ReturnType<typeof sendRecord> | undefined;
        try {
          const agent = box.agent;
          const sessionEpoch = box.sessionEpoch;
          const needsIdle = scheduled.length > 0 || messages.some(m => m.origin === "inbox");
          const active = () => this.boxes.get(key(house, pet)) === box && sameDriver(box.agent, agent) && box.sessionEpoch === sessionEpoch &&
            !this.paused(key(house, pet)) && !this.restarting.has(key(house, pet)) && !this.heldForRelaunch(key(house, pet)) && !this.deliveryPolicy?.(house, pet).blocked;
          const canWait = () => active() && box.inbox.activity !== "dialog";
          record = sendRecord(this.execIn(house, pet));
          result = await agent.send(record.exec, typed.text, () => canWait() && (!needsIdle || box.inbox.activity === "idle"), needsIdle ? {
            canWait,
            accepted: () => typed.accepted === true,
            recoverIdle: async probe => {
              if (!canWait() || this.clock.now() - box.lastEventAt < CRON_QUIET_MS) return;
              const epoch = box.cronEpoch;
              if (await probe() && canWait() && epoch === box.cronEpoch && !typed.accepted) box.inbox.stopped();
            },
          } : undefined);
        } catch (error) {
          if (messages.every(message => message.origin === "inbox")) result = { status: "refused", reason: "inbox submission interrupted; retrying as a catch-up digest" };
          else {
            if (!scheduled.length) throw error;
            result = { status: "stuck", reason: "scheduled submission failed; outcome uncertain" };
          }
        }
        // Stuck only because a typing command was refused before it ran (a backup froze the VM, a fence), with nothing
        // typed yet (`sendRecord`): kept for a retry after it, never failed. Once anything was typed, stuck stands.
        result = sendOutcome(result, record);
        if (typed.accepted) result = { status: "sent" };
        box.sending = [];
        if (result.status !== "sent") box.awaiting = box.awaiting.filter(message => !scheduled.includes(message));
        // Settled for the mailbox it was typed from, of the incarnation it was typed to: never for one deleted since.
        if (!this.live(house, pet, box)) return;
        if (result.status !== "sent") box.typed = box.typed.filter((each) => each !== typed);
        if (result.status === "refused") {
          // Nothing was typed: back to waiting, but what is withdrawn meanwhile (`withdrawnNow`) leaves the queue instead.
          const dropped = messages.filter((message) => this.withdrawnNow(house, pet, message));
          if (dropped.length) for (const message of box.inbox.withdraw((queued) => dropped.some(({ id }) => id === queued.id))) this.markWithdrawn(house, message);
          if (messages.some(m => m.origin === "inbox")) box.inbox.markInboxCatchup();
          for (const message of scheduled) this.mark(message, "received");
          if (result.reason !== box.refusal) this.events.info(`${name}: message kept in queue (${result.reason}); retrying`);
          box.refusal = result.reason;
          this.refused(house, pet);
          this.refusedLong(house, pet, box, result);
          if (result.blockedBy === "dialog" && box.inbox.activity !== "dialog") {
            this.record(house, pet, box, { kind: "dialog-opened", dialog: "unknown", summary: "on screen while sending" });
          }
          box.retry.schedule(() => void this.flush(house, pet));
          return;
        }
        // Once typed, a message is never typed again: a retry could leave it twice in the agent's input.
        box.inbox.delivered(messages);
        box.refusal = undefined;
        box.refusedAt = undefined;
        box.blockedTold = false;
        box.retry.reset();
        const what = messages.length === 1 ? "message" : `batch of ${messages.length} messages`;
        if (result.status === "stuck") {
          this.events.error(`${name}: ${what} typed but not submitted (${result.reason}); see \`house bot attach\``);
          this.fail(house, pet, messages, "stuck");
          continue;
        }
        if (memory && box.memoryEpoch === memoryEpoch) box.memoryRevision = memory.revision;
        // Typed: delivered, as kept too, whatever withdrew it meanwhile (an inbox retired as it was being typed): what is
        // kept says what happened.
        for (const message of messages) if (message.origin !== "cron" || message.status === "dispatching") this.submitted(message);
        box.awaiting.push(...messages.filter(message => message.origin !== "cron"));
        this.events.info(`${name}: ${what} delivered (${box.inbox.size} left${heldNote(box.inbox, true)})`);
        this.report({ kind: "delivered", house, pet, messages });
        this.watchCron(house, pet, box);
      }
      // Nothing waits any more: a refusal later is a new stretch, told anew. (Messages held back meanwhile, by a dialog
      // say, still wait: what was told stands.)
      if (box.inbox.size === 0) {
        box.refusedAt = undefined;
        box.blockedTold = false;
      }
    } finally {
      box.flushing = false;
    }
  }
}

const key = (house: string, pet: string) => `${house}/${pet}`;
/** The most messages a scout run's send gate keeps while it starts (`Delivery.gateSend`). */
export const GATE_MAX = 32;

/** How many of what waits are held (`Delivery.holdOrigin`), for a log line (`inner`: inside its parentheses already); nothing when none is. */
const heldNote = (inbox: { size: number; deliverable: number }, inner = false) => {
  const held = inbox.size - inbox.deliverable;
  return held === 0 ? "" : inner ? `, ${held} held` : ` (${held} held)`;
};

/** Batches typed and not yet seen taken by the agent: a few at most (the agent takes them in turn). */
const TYPED_KEPT = 8;
