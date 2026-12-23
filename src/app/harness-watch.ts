import type { Clock } from "../core/clock";

/** How often every watched bot's VM is looked at. */
export const HARNESS_LOOK_MS = 60_000;
/** Looks in a row that must find its harness gone before Household starts it again: one look proves little. */
export const HARNESS_CONFIRM_LOOKS = 2;
/** The least time between two looks a refused message asks for (`HarnessWatch.nudge`). */
export const HARNESS_NUDGE_MS = 10_000;
/** At most this many starts of a bot's harness by Household within `HARNESS_WINDOW_MS`; past them, its owner is told. */
export const HARNESS_RECOVERIES = 3;
export const HARNESS_WINDOW_MS = 30 * 60_000;

/** What `HarnessWatch` is made of. */
export interface HarnessWatchOptions {
  /** The bots and sideworkers placed to run now (enabled, of a running workspace, not held): those looked at. */
  watched(): readonly { house: string; pet: string }[];
  /**
   * Whether its harness may be started again now: still placed and meant to run, not held or paused (a backup's freeze,
   * a workspace's pause, a bot that can't run), not being restarted or relaunched already. Asked before and after a look.
   */
  mayRecover(house: string, pet: string): boolean;
  /** Its VM's state as the runtime says it: `exited` while the VM runs and its harness's process is over. */
  state(house: string, pet: string): Promise<string | undefined>;
  /** Starts its harness again the normal way (a reload, which starts an exited VM's agent again and says so). */
  recover(house: string, pet: string): Promise<void>;
  /** Its harness keeps stopping: Household stops starting it; its owner is told, once. */
  gaveUp(house: string, pet: string): void;
  log: { info(text: string): void; error(text: string): void };
  clock?: Clock;
}

/** One bot's watch: looks in a row that found its harness gone, the starts Household made, and whether it gave up. */
interface Watched { exited: number; lastLook: number; looking: boolean; starts: number[]; gaveUp: boolean }

/**
 * Notices a bot whose harness process ended while its VM runs on (a crash, an out-of-memory kill), and starts it again
 * through the normal path, whatever the harness: what it goes by is the runtime's state of the VM's main job, never a
 * harness's own words. It looks at every watched bot every minute, and sooner when a message to it is refused
 * (`nudge`). A harness found gone on `HARNESS_CONFIRM_LOOKS` looks in a row is started again, at most
 * `HARNESS_RECOVERIES` times in `HARNESS_WINDOW_MS`; one that keeps stopping is left as it is and its owner told once.
 * It is watched again (a fresh budget) once something else started it (a restart, a reload) and it is seen running.
 * A bot that may not run now (a backup's freeze, a paused workspace, one held) is never counted or started.
 */
export class HarnessWatch {
  private readonly bots = new Map<string, Watched>();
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

  private schedule(): void {
    if (this.stopped) return;
    this.cancel = this.clock.after(HARNESS_LOOK_MS, () => {
      void this.tick().finally(() => this.schedule());
    });
  }

  /** Looks at every watched bot once (one pass at a time); forgets those no longer watched. */
  tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    this.ticking = (async () => {
      const watched = this.options.watched();
      const names = new Set(watched.map(({ house, pet }) => key(house, pet)));
      for (const name of this.bots.keys()) if (!names.has(name)) this.bots.delete(name);
      for (const { house, pet } of watched) {
        if (this.stopped) return;
        await this.look(house, pet);
      }
    })().finally(() => { this.ticking = undefined; });
    return this.ticking;
  }

  /** A message to the bot was refused (its harness not ready for input): it is looked at now, unless it was a moment ago. */
  nudge(house: string, pet: string): void {
    const entry = this.bots.get(key(house, pet));
    if (entry && this.clock.now() - entry.lastLook < HARNESS_NUDGE_MS) return;
    void this.look(house, pet);
  }

  /** Looks at one bot's VM, and starts its harness again when it has been found gone long enough (one look at a time). */
  async look(house: string, pet: string): Promise<void> {
    if (this.stopped) return;
    const name = key(house, pet);
    let entry = this.bots.get(name);
    if (!entry) this.bots.set(name, entry = { exited: 0, lastLook: -Infinity, looking: false, starts: [], gaveUp: false });
    if (entry.looking) return;
    // Not to run now (frozen, paused, held, restarting): nothing is counted, so a freeze's silence never adds up.
    if (!this.options.mayRecover(house, pet)) { entry.exited = 0; return; }
    entry.looking = true;
    entry.lastLook = this.clock.now();
    try {
      let state: string | undefined;
      try { state = await this.options.state(house, pet); } catch { return; } // unknown: nothing concluded
      if (this.stopped || this.bots.get(name) !== entry) return;
      if (!this.options.mayRecover(house, pet)) { entry.exited = 0; return; }
      if (state === "running") {
        entry.exited = 0;
        // Started by something else since Household gave up (a restart, a reload): watched again, with a fresh budget.
        if (entry.gaveUp) {
          entry.gaveUp = false;
          entry.starts = [];
        }
        return;
      }
      if (state !== "exited") { entry.exited = 0; return; }
      if (++entry.exited < HARNESS_CONFIRM_LOOKS || entry.gaveUp) return;
      const now = this.clock.now();
      entry.starts = entry.starts.filter((at) => now - at < HARNESS_WINDOW_MS);
      if (entry.starts.length >= HARNESS_RECOVERIES) {
        entry.gaveUp = true;
        this.options.log.error(`bot ${house}/${pet}: its harness stopped again in its running VM, after ${HARNESS_RECOVERIES} starts in ${HARNESS_WINDOW_MS / 60_000} min; not started again: \`house bot restart ${house} ${pet}\` once its problem is fixed`);
        this.options.gaveUp(house, pet);
        return;
      }
      entry.starts.push(now);
      entry.exited = 0;
      this.options.log.info(`bot ${house}/${pet}: its harness stopped in its running VM; starting it again (${entry.starts.length} of ${HARNESS_RECOVERIES} in ${HARNESS_WINDOW_MS / 60_000} min)`);
      try { await this.options.recover(house, pet); } catch { /* the recovery logs its own failure; the next look sees */ }
    } finally {
      entry.looking = false;
    }
  }
}

const key = (house: string, pet: string) => `${house}/${pet}`;
