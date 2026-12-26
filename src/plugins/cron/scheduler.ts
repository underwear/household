import type { PluginLog, PluginTurns } from "../../plugin-api/index.ts";
import type { CronStore } from "./store.ts";

/** How often unfinished runs are caught up with their messages' statuses (`CronStore.reconcile`). */
export const RECONCILE_MS = 60_000;

/**
 * The scheduler, ticked each second once the plugin is on (its `turns.afterDrain`, never `activate`). Each tick: the
 * unfinished runs caught up with their messages once a minute (a missed event never wedges a task), then each due task
 * asked of Household whether its bot may get a turn now (`ctx.turns.ready`): `waiting` leaves it due (a task that fell
 * due while Household, the plugin or the bot was off or stopped fires once, marked late, when it may: the catch-up);
 * `gone` leaves it too, said once; `ready` fires it. A dispatched task is never run again by itself.
 */
export class CronScheduler {
  private reconciled?: number;
  /** The tasks whose bot was gone, already said (once per task while this activation lives). */
  private readonly told = new Set<string>();
  /** The tasks that could not fire, already said (until one fires). */
  private readonly failed = new Set<string>();
  constructor(
    private readonly store: CronStore,
    private readonly turns: Pick<PluginTurns, "ready">,
    private readonly log: Pick<PluginLog, "info" | "warn">,
    private readonly now: () => number = () => Date.now(),
  ) {}

  tick(): void {
    const now = this.now();
    if (this.reconciled === undefined || now - this.reconciled >= RECONCILE_MS) {
      this.reconciled = now;
      const caught = this.store.reconcile(undefined, now);
      if (caught > 0) this.log.info(`${caught} run${caught === 1 ? "" : "s"} caught up with ${caught === 1 ? "its message" : "their messages"}`);
    }
    for (const job of this.store.due(now)) {
      // A task from before turn targets whose bot is not configured waits until Household takes it over (as it comes on,
      // or at a reload that configures its bot); said once.
      if (job.target === null) {
        if (!this.told.has(job.id)) this.log.warn(`task ${job.id} of ${job.house}/${job.pet} waits: no bot ${job.pet} with scheduled tasks is configured in workspace ${job.house} to take it over`);
        this.told.add(job.id);
        continue;
      }
      const ready = this.turns.ready(job.target);
      if (ready === "waiting") continue;
      if (ready === "gone") {
        if (!this.told.has(job.id)) this.log.warn(`task ${job.id} of ${job.house}/${job.pet} waits: its bot is gone (deleted or made again since) or has no scheduled tasks`);
        this.told.add(job.id);
        continue;
      }
      // One task that can't fire (its bot stopped since it was asked, say) never holds up the others; said once.
      try {
        const message = this.store.fire(job, this.now());
        if (message !== undefined) this.log.info(`task ${job.id}: queued for ${job.house}/${job.pet}`);
        this.failed.delete(job.id);
      } catch (error) {
        if (!this.failed.has(job.id)) this.log.warn(`task ${job.id} of ${job.house}/${job.pet} could not fire, tried again each second: ${error instanceof Error ? error.message : String(error)}`);
        this.failed.add(job.id);
      }
    }
  }
}
