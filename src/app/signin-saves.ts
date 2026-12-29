import { randomUUID } from "node:crypto";
import { HouseholdError } from "../core/errors";

/*
 * Host-owned save operations of plugin sign-ins (p68-design.md §3.4, M6, M1): from a sign-in's point of no return (its
 * reset, or for an absent name its commit) the work is the host's, independent of the plugin's run, calls and leases,
 * and the stop counts it. At the stop's cutoff an operation that has not issued its first rename (the reset's move to
 * disposal, the config's rename of an add, the install's first rename) is refused (its stage dropped); one that has
 * settles within the write grace, and no write follows it after that. Whatever is left the next start undoes (A3).
 */

/** A save refused at the stop's cutoff: nothing of it was published. */
export class SaveCut extends HouseholdError {
  constructor() { super("Household is stopping: the sign-in was not saved; sign in again once it has started"); }
}

/** One save as its steps see it. */
export interface SaveOp {
  readonly id: string;
  /** Whether it has issued its first rename (it then settles within the grace at a stop). */
  readonly renamed: boolean;
  /** Whether a write may go on now: always before the cutoff; after it only for one renamed, within the grace. */
  mayWrite(): boolean;
  /** Its first rename (or any later one) is about to be issued: throws `SaveCut` past the cutoff for one not renamed yet. */
  rename(): void;
}

export class SigninSaves {
  private readonly running = new Set<Promise<unknown>>();
  private cutoff?: { graceUntil: number };

  constructor(private readonly now: () => number = Date.now) {}

  /** How many saves are under way. */
  pending(): number { return this.running.size; }

  /** Whether the stop's cutoff has come. */
  closed(): boolean { return this.cutoff !== undefined; }

  /** `work` as a save the stop counts; refused at once (`SaveCut`) past the cutoff. */
  run<T>(work: (op: SaveOp) => Promise<T>): Promise<T> {
    if (this.cutoff) return Promise.reject(new SaveCut());
    let renamed = false;
    const op: SaveOp = {
      id: randomUUID(),
      get renamed() { return renamed; },
      mayWrite: () => !this.cutoff || (renamed && this.now() < this.cutoff.graceUntil),
      rename: () => {
        if (this.cutoff && (!renamed || this.now() >= this.cutoff.graceUntil)) throw new SaveCut();
        renamed = true;
      },
    };
    const task = work(op);
    const tracked = task.then(() => undefined, () => undefined);
    this.running.add(tracked);
    void tracked.finally(() => this.running.delete(tracked));
    return task;
  }

  /**
   * The stop's cutoff: from now no save starts, none not renamed writes, a renamed one writes until `graceMs` from now,
   * and never past `until` (the stop's wait for saves: the write window can't outlive it, H5).
   */
  close(graceMs: number, until: number = Number.POSITIVE_INFINITY): void {
    this.cutoff ??= { graceUntil: Math.min(this.now() + Math.max(0, graceMs), until) };
  }

  /** Settles once every save is over, or at `deadline` (ms since the epoch). */
  async settled(deadline: number): Promise<void> {
    if (!this.running.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const left = new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - this.now())); });
    try { await Promise.race([Promise.allSettled([...this.running]).then(() => undefined), left]); } finally { clearTimeout(timer); }
  }
}
