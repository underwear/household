import type { Clock } from "../core/clock";

/** How often every watched bot's VM is looked at. */
export const HARNESS_LOOK_MS = 60_000;
/** Looks in a row that must find its harness gone before Household starts it again: one look proves little. */
export const HARNESS_CONFIRM_LOOKS = 2;
/** The least time between two looks a refused message asks for (`HarnessWatch.nudge`). */
export const HARNESS_NUDGE_MS = 10_000;
/**
 * At most this many starts by Household within `HARNESS_WINDOW_MS`, for a bot and its sideworkers together; past them,
 * its owner is told.
 */
export const HARNESS_RECOVERIES = 3;
export const HARNESS_WINDOW_MS = 30 * 60_000;

/** What decides whether a bot's harness may be started again now (`harnessMayRecover`), each as the daemon knows it. */
export interface RecoverFacts {
  /** Placed to run: enabled, of a running workspace, not a scout. */
  placed: boolean;
  /** Held: it can't run now, or its workspace is paused (`Delivery.isHeld`). */
  held: boolean;
  /** Its workspace is paused. */
  workspacePaused: boolean;
  /** A backup holds or freezes what it writes. */
  backup: boolean;
  /** A restart or relaunch of it is under way or waiting. */
  restarting: boolean;
  /** A sideworker that is still starting, or closing. */
  workerBusy: boolean;
  /** Its incarnation is active (live, no deletion in force). */
  active: boolean;
  /** The runtime's storage moved since the start: no VM step runs. */
  storageMoved: boolean;
  /**
   * Its harness is active: core's own, or its plugin's on, the very run its placement was made with (p6-design.md §2.8).
   * Not between a plugin's end (turned off, failed) and the reload that places its bots anew.
   */
  harnessActive: boolean;
}

/** Whether a bot's harness may be started again now: placed, active and its harness too, and nothing holds, pauses or restarts it. */
export const harnessMayRecover = (facts: RecoverFacts): boolean =>
  facts.placed && facts.active && facts.harnessActive && !facts.held && !facts.workspacePaused && !facts.backup && !facts.restarting && !facts.workerBusy && !facts.storageMoved;

/** What came of a start (`HarnessWatchOptions.recover`): started, or why not (for the log, already safe to write). */
export type Recovery = { started: true } | { started: false; why: string };

/** What `HarnessWatch` is made of. */
export interface HarnessWatchOptions {
  /** The bots and sideworkers placed to run now (enabled, of a running workspace, not held): those looked at. */
  watched(): readonly { house: string; pet: string }[];
  /**
   * Whether its harness may be started again now (`harnessMayRecover`): still placed and meant to run, not held or paused
   * (a backup's freeze, a workspace's pause, a bot that can't run), not being restarted or relaunched. Asked before and
   * after a look.
   */
  mayRecover(house: string, pet: string): boolean;
  /** Its VM's state as the runtime says it: `exited` while the VM runs and its harness's process is over. */
  state(house: string, pet: string): Promise<string | undefined>;
  /** Starts the harness of this one agent again, in its VM as it is, and says whether it did. */
  recover(house: string, pet: string): Promise<Recovery>;
  /** Whose budget its starts count against: a sideworker's its bot's (default: its own). */
  budgetOf?(house: string, pet: string): string;
  /** Its harness keeps stopping: Household stops starting it; its owner is told, once. */
  gaveUp(house: string, pet: string): void;
  log: { info(text: string): void; error(text: string): void };
  clock?: Clock;
}

/** One agent's looks: those in a row that found its harness gone, and why its last start did not happen (said once). */
interface Watched { exited: number; lastLook: number; looking: boolean; unstarted?: string }
/** A bot's budget, its sideworkers' with it: the starts Household made, and whether it gave up. */
interface Budget { starts: number[]; gaveUp: boolean }

/**
 * Notices an agent whose harness process ended while its VM runs on (a crash, an out-of-memory kill), and starts that
 * harness again, whatever the harness: what it goes by is the runtime's state of the VM's main job, never a harness's own
 * words. It looks at every watched agent every minute, and sooner when a message to it is refused (`nudge`). A harness
 * found gone on `HARNESS_CONFIRM_LOOKS` looks in a row is started again, that agent alone, at most `HARNESS_RECOVERIES`
 * times in `HARNESS_WINDOW_MS` for a bot and its sideworkers together; only starts that happened count. One that keeps
 * stopping is left as it is, its owner told once, and it stays so: being seen running (another's reload started it)
 * gives no budget back. Only its owner does (`forget`, `forgetAll`: a restart, `house reload`), or the agent leaving the
 * watch (disabled, unavailable). An agent that may not run now (a backup's freeze, a paused workspace, held) is never
 * counted or started.
 */
export class HarnessWatch {
  private readonly agents = new Map<string, Watched>();
  private readonly budgets = new Map<string, Budget>();
  private readonly clock: Clock;
  private cancel?: () => void;
  private stopped = false;
  private ticking?: Promise<void>;

  constructor(private readonly options: HarnessWatchOptions) {
    // Its own looks never keep a process alive (the daemon's own work does).
    this.clock = options.clock ?? {
      now: () => Date.now(),
      after: (ms, run) => {
        const timer = setTimeout(run, ms);
        timer.unref?.();
        return () => clearTimeout(timer);
      },
    };
  }

  start(): void {
    if (this.cancel || this.stopped) return;
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    this.cancel?.();
    this.cancel = undefined;
  }

  /** Its owner restarted the agent: its bot's budget is whole again, and Household starts it again if it stops. */
  forget(house: string, pet: string): void {
    this.budgets.delete(this.budgetOf(house, pet));
  }

  /** Its owner reloaded Household (`house reload`): every budget is whole again. */
  forgetAll(): void {
    this.budgets.clear();
  }

  private budgetOf(house: string, pet: string): string {
    return this.options.budgetOf?.(house, pet) ?? key(house, pet);
  }

  private failed = (error: unknown) => this.options.log.error(`harness watch: ${(error as Error).message}`);

  private schedule(): void {
    if (this.stopped) return;
    this.cancel = this.clock.after(HARNESS_LOOK_MS, () => {
      void this.tick().catch(this.failed).finally(() => this.schedule());
    });
  }

  /** Looks at every watched agent once (one pass at a time); forgets those no longer watched, and their bots' budgets. */
  tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = (async () => {
      const watched = this.options.watched();
      const names = new Set(watched.map(({ house, pet }) => key(house, pet)));
      const budgets = new Set(watched.map(({ house, pet }) => this.budgetOf(house, pet)));
      for (const name of this.agents.keys()) if (!names.has(name)) this.agents.delete(name);
      for (const name of this.budgets.keys()) if (!budgets.has(name)) this.budgets.delete(name);
      for (const { house, pet } of watched) {
        if (this.stopped) return;
        await this.look(house, pet);
      }
    })().finally(() => { this.ticking = undefined; });
    return this.ticking;
  }

  /** A message to the agent was refused (its harness not ready for input): it is looked at now, unless it was a moment ago. */
  nudge(house: string, pet: string): void {
    const entry = this.agents.get(key(house, pet));
    if (entry && this.clock.now() - entry.lastLook < HARNESS_NUDGE_MS) return;
    void this.look(house, pet).catch(this.failed);
  }

  /** Looks at one agent's VM, and starts its harness again when it has been found gone long enough (one look at a time). */
  async look(house: string, pet: string): Promise<void> {
    if (this.stopped) return;
    const name = key(house, pet);
    let entry = this.agents.get(name);
    if (!entry) this.agents.set(name, entry = { exited: 0, lastLook: -Infinity, looking: false });
    if (entry.looking) return;
    // Not to run now (frozen, paused, held, restarting): nothing is counted, so a freeze's silence never adds up.
    if (!this.options.mayRecover(house, pet)) { entry.exited = 0; return; }
    entry.looking = true;
    entry.lastLook = this.clock.now();
    try {
      let state: string | undefined;
      try { state = await this.options.state(house, pet); } catch { return; } // unknown: nothing concluded
      if (this.stopped || this.agents.get(name) !== entry) return;
      if (!this.options.mayRecover(house, pet)) { entry.exited = 0; return; }
      if (state !== "exited") { entry.exited = 0; return; }
      if (++entry.exited < HARNESS_CONFIRM_LOOKS) return;
      const owner = this.budgetOf(house, pet);
      let budget = this.budgets.get(owner);
      if (!budget) this.budgets.set(owner, budget = { starts: [], gaveUp: false });
      if (budget.gaveUp) return;
      const now = this.clock.now();
      budget.starts = budget.starts.filter((at) => now - at < HARNESS_WINDOW_MS);
      if (budget.starts.length >= HARNESS_RECOVERIES) {
        budget.gaveUp = true;
        this.options.log.error(`bot ${house}/${pet}: its harness stopped again in its running VM, after ${HARNESS_RECOVERIES} starts in ${HARNESS_WINDOW_MS / 60_000} min${owner === name ? "" : " (its bot's and its sideworkers' together)"}; not started again: \`house bot restart ${house} ${pet}\` once its problem is fixed`);
        this.options.gaveUp(house, pet);
        return;
      }
      entry.exited = 0;
      let recovery: Recovery;
      try { recovery = await this.options.recover(house, pet); } catch (error) { recovery = { started: false, why: (error as Error).message }; }
      if (!recovery.started) {
        // Not started (it may not run after all, a start that failed): nothing counted; said once, tried again at the next looks.
        if (entry.unstarted !== recovery.why) this.options.log.error(`bot ${house}/${pet}: its harness stopped in its running VM and could not be started again now: ${recovery.why}`);
        entry.unstarted = recovery.why;
        return;
      }
      entry.unstarted = undefined;
      // A budget given back meanwhile (its owner restarted it) counts from this start.
      const counted = this.budgets.get(owner) ?? { starts: [], gaveUp: false };
      this.budgets.set(owner, counted);
      counted.starts.push(now);
      this.options.log.info(`bot ${house}/${pet}: its harness had stopped in its running VM; started it again (${counted.starts.length} of ${HARNESS_RECOVERIES} in ${HARNESS_WINDOW_MS / 60_000} min)`);
    } finally {
      entry.looking = false;
    }
  }
}

const key = (house: string, pet: string) => `${house}/${pet}`;
