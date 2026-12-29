import type { ConnectLogEntry, ProxyLogEntry } from "../infra/proxy-server";

/** How long one deny's repeats are counted before their count is written, and how many denies are counted at once. */
export const DENY_FOLDING = { windowMs: 10 * 60_000, keys: 10_000 };

interface Open {
  entry: ConnectLogEntry;
  /** When the first was written: its window ends `windowMs` later. */
  since: number;
  count: number;
  last: string;
}

/**
 * The gateway's log with a bot's repeats of one policy deny folded together: a harness that keeps trying a host it
 * may not reach would fill the problem log with one line each. The first deny is written as it comes; the same one
 * again (same bot, target and reason) within the window is counted, and the count is one more line once the window
 * is over, saying how long the repeats went on (`repeated`). A window is closed when the same deny comes after it
 * or by one sweep for them all; a full table writes new denies unfolded. Everything else is written as it comes:
 * unknown callers, revoked capabilities and the gateway's own faults always, each one a line.
 */
export class DenyFolding {
  private readonly open = new Map<string, Open>();
  private readonly sweep: ReturnType<typeof setInterval>;

  constructor(
    private readonly write: (entry: ProxyLogEntry) => void,
    private readonly options = DENY_FOLDING,
    private readonly now: () => number = Date.now,
  ) {
    this.sweep = setInterval(() => this.expire(), Math.min(options.windowMs, 60_000));
    this.sweep.unref?.();
  }

  log(entry: ProxyLogEntry): void {
    if (entry.kind !== "connect" || entry.verdict !== "DENY" || !entry.policy || !entry.pet || (entry.subject?.kind === "agent" && entry.subject.role === "scout")) return this.write(entry);
    const key = JSON.stringify([entry.subject ?? null, entry.pet, entry.method, entry.target, entry.reason ?? null]);
    const open = this.open.get(key);
    if (open && this.now() - open.since < this.options.windowMs) {
      open.count++;
      open.last = entry.ts;
      return;
    }
    if (open) this.close(key, open);
    this.write(entry);
    if (this.open.size < this.options.keys) this.open.set(key, { entry, since: this.now(), count: 0, last: entry.ts });
  }

  /** Every count so far is written now, and no more sweeps (the gateway stops). */
  stop(): void {
    clearInterval(this.sweep);
    for (const [key, open] of [...this.open]) this.close(key, open);
  }

  /** Windows that are over: their counts are written. */
  expire(): void {
    const now = this.now();
    for (const [key, open] of [...this.open]) if (now - open.since >= this.options.windowMs) this.close(key, open);
  }

  private close(key: string, open: Open): void {
    this.open.delete(key);
    if (open.count > 0) this.write({ ...open.entry, ts: new Date(this.now()).toISOString(), repeated: { count: open.count, since: open.entry.ts, last: open.last } });
  }
}

/** How many VM and host pairs `OncePerVm` remembers: far more than run at once (the oldest is forgotten first). */
const ONCE_PER_VM_MAX = 512;

/**
 * Whether a line about VM `pet` and `target` is the first: a sign-in VM's known, harmless refusal is said once per VM
 * (each renewal or sign-in has a VM of its own name), however often it tries.
 */
export class OncePerVm {
  private readonly said = new Set<string>();

  first(pet: string | undefined, target: string): boolean {
    const key = `${pet ?? ""}\0${target}`;
    if (this.said.has(key)) return false;
    this.said.add(key);
    if (this.said.size > ONCE_PER_VM_MAX) this.said.delete(this.said.values().next().value!);
    return true;
  }
}
