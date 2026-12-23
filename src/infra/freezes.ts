/**
 * Which VMs a backup has frozen (paused while their files are copied), as the runtime asks it before and after each
 * command it runs in one (`exec`, a stream): a frozen VM runs nothing new, and a command that ran across a freeze (in
 * flight as it came, as hung as the VM) is said `frozen`, never a failure. Held by the daemon's backup holds
 * (app/backup-holds.ts), given to the runtime at its construction; the runtime imports nothing of the app.
 */
export class FreezeState {
  private readonly frozenVms = new Set<string>();
  /** Moves at every freeze and thaw of a VM: a command that sees it move ran across one. */
  private readonly epochs = new Map<string, number>();
  /** Commands running in each VM now (`enter`/`leave`): what a hold waits for before it freezes it. */
  private readonly running = new Map<string, number>();
  private readonly settled = new Set<() => void>();

  frozen(vm: string): boolean { return this.frozenVms.has(vm); }
  epoch(vm: string): number { return this.epochs.get(vm) ?? 0; }
  inFlight(vm: string): number { return this.running.get(vm) ?? 0; }

  freeze(vm: string): void {
    this.frozenVms.add(vm);
    this.epochs.set(vm, this.epoch(vm) + 1);
  }

  thaw(vm: string): void {
    if (!this.frozenVms.delete(vm)) return;
    this.epochs.set(vm, this.epoch(vm) + 1);
  }

  enter(vm: string): void { this.running.set(vm, this.inFlight(vm) + 1); }

  leave(vm: string): void {
    const left = this.inFlight(vm) - 1;
    if (left > 0) this.running.set(vm, left);
    else this.running.delete(vm);
    for (const wake of [...this.settled]) wake();
  }

  /** Resolves once no command runs in any of `vms`, or rejects after `timeoutMs` (or once `signal` aborts). */
  async drained(vms: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const busy = () => vms.some((vm) => this.inFlight(vm) > 0);
    if (!busy()) return;
    await new Promise<void>((resolve, reject) => {
      const done = (error?: Error) => { clearTimeout(timer); this.settled.delete(check); signal?.removeEventListener("abort", aborted); if (error) reject(error); else resolve(); };
      const check = () => { if (!busy()) done(); };
      const aborted = () => done(signal!.reason instanceof Error ? signal!.reason : new Error("aborted"));
      const timer = setTimeout(() => done(new Error("commands in its VMs did not finish in time")), timeoutMs);
      this.settled.add(check);
      signal?.addEventListener("abort", aborted, { once: true });
    });
  }
}
