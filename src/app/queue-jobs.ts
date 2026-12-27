import { AsyncLocalStorage } from "node:async_hooks";

/*
 * The reload queue's jobs as the code they run sees them (p6-design.md §4.4, M5): each job (a reload, a sign-in VM's
 * network, a deletion's step…) runs under a record of its own, which everything it starts carries with it (its awaits,
 * its timers, a keeper's first look and the renewal that look schedules). So code can tell whether the job it belongs to
 * is still running: a utility VM is refused then, since its network needs a job of its own, which would wait behind
 * this one forever. Once that job has finished, what it left running (a timer it armed) is free to start one.
 */

/** One job of the queue, as the code it started sees it. */
export interface QueueJob {
  /** The job has returned or thrown. */
  readonly finished: boolean;
  /** Settles once it has (`finished`). */
  readonly ended: Promise<void>;
}

/** The records of the queue's jobs (one per daemon). */
export class QueueJobs {
  private readonly store = new AsyncLocalStorage<{ finished: boolean; ended: Promise<void> }>();

  /** Runs `job` under a record of its own, finished once it settles (whatever it started keeps that record). */
  run<T>(job: () => Promise<T>): Promise<T> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const record = { finished: false, ended: promise };
    return this.store.run(record, async () => {
      try { return await job(); } finally {
        record.finished = true;
        resolve();
      }
    });
  }

  /** The job the calling code belongs to (it runs in it, or something it started does); none outside every job. */
  current(): QueueJob | undefined { return this.store.getStore(); }

  /** Whether the calling code belongs to a job still running: anything it waits on that needs a job of its own never comes. */
  running(): boolean {
    const job = this.store.getStore();
    return job !== undefined && !job.finished;
  }
}
