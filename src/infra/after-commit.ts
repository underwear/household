import type { Database } from "bun:sqlite";

/*
 * Work that waits for its transaction to commit (p5-design.md §3.4, M7): a scheduled turn admitted to its mailbox, a
 * message's status change told to its origin's owner. One queue per connection: every transaction that may defer work
 * (a status change, a bot's deletion, a scheduled turn, a plugin's `ctx.storage.transaction`) runs through `run`, so a
 * nested one is a savepoint that joins the outermost, and what it deferred runs once the outermost commits, in order,
 * at most once; a transaction that rolls back drops what it deferred (a savepoint rolled back and caught, its part only).
 *
 * Nothing outlives the call that committed: what is deferred runs before that call returns. A failure of one deferred
 * function is reported (`reportFailures`: the daemon's log), never the committed transaction's caller's, and the rest
 * still run. A transaction opened
 * outside this queue on the same connection is not followed: what is deferred inside it runs as the queue's own step
 * returns (core opens none around these).
 */
export class AfterCommit {
  /** What each open `run` deferred, outermost first. */
  private readonly frames: (() => void)[][] = [];
  /** What committed and is still to run, in order. */
  private readonly pending: (() => void)[] = [];
  private flushing = false;
  /** Who hears a deferred function's failure (`reportFailures`): the daemon's event log; none until it is told. */
  private failed: (error: unknown) => void = () => {};

  constructor(private readonly db: Database) {}

  /** A deferred function's failure goes to `failed` from now on (the daemon's log), never to the committed caller. */
  reportFailures(failed: (error: unknown) => void): void {
    this.failed = failed;
  }

  /**
   * `work` in a transaction: `immediate` (the write lock at once) or `deferred`, outermost; a savepoint when nested. What
   * it deferred runs after the outermost commits; nothing of it when it throws.
   */
  run<T>(work: () => T, mode: "immediate" | "deferred" = "immediate"): T {
    const frame: (() => void)[] = [];
    this.frames.push(frame);
    let result: T;
    try {
      const transaction = this.db.transaction(work);
      result = mode === "immediate" ? transaction.immediate() : transaction();
    } finally {
      this.frames.pop();
    }
    const parent = this.frames.at(-1);
    if (parent) parent.push(...frame);
    else {
      this.pending.push(...frame);
      this.flush();
    }
    return result;
  }

  /** `fn` once the transaction under way commits (dropped if it rolls back); outside any, at once. */
  defer(fn: () => void): void {
    const frame = this.frames.at(-1);
    if (frame) {
      frame.push(fn);
      return;
    }
    this.pending.push(fn);
    this.flush();
  }

  /** Whether a transaction of this queue is open now (what is deferred waits for it). */
  get open(): boolean {
    return this.frames.length > 0;
  }

  /** Runs what committed, in order; what a deferred function defers in turn runs after the rest, never inside it. */
  private flush(): void {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.pending.length > 0) {
        const fn = this.pending.shift()!;
        try {
          fn();
        } catch (error) {
          try { this.failed(error); } catch { /* its report failing too: the rest still run */ }
        }
      }
    } finally {
      this.flushing = false;
    }
  }
}
