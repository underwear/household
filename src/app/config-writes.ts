import { HouseholdError } from "../core/errors";
import { canonicalConfigPath } from "../infra/config-count";
import type { ConfigStore, WriteGate } from "../infra/config-store";
import { callControlOnce, UnknownOutcome } from "../infra/control-socket";
import { holdInstanceLock, InstanceLockHeld, type InstanceLock } from "../infra/instance-lock";
import type { Paths } from "../infra/paths";
import { refuseEditForBackup } from "./backup-guard";
import type { ApiAnswer, ApiCall } from "./daemon";

/*
 * How a `house` command changes the config (pairs-design-v3 §5, amended): the daemon's lock first. A running Household
 * holds it: the command goes to it, once, through the route its admin uses (the same checks, the same edit), within a
 * bounded wait; an answer that does not come whole is said as such and never sent again, nor done here. A command with
 * no such route is refused while it runs, in words. Otherwise the lock is this command's: what it changes is read again
 * and checked inside it, with a store that writes only while the lock is held, for this config, until the command's scope
 * ends (writes it started are waited for before the lock goes). Nothing else (a start, an import, a migration, a
 * restore, another command) changes either store meanwhile.
 */

/** The CLI's store for reading: it writes nothing (a change goes through `editOrRoute`). */
export const DENY_WRITES: WriteGate = {
  admit: () => { throw new HouseholdError("this store reads the config only: a change goes through the daemon's lock (house's editOrRoute)"); },
};

/**
 * What admits the writes of one offline change: while its lock is held, for the one config file it was made for, until
 * it is closed; the writes it admitted are waited for when it closes.
 */
export class LockGate implements WriteGate {
  private open = true;
  private writing = 0;
  private readonly idle: (() => void)[] = [];

  constructor(private readonly lock: InstanceLock, private readonly path: string) {}

  admit(path: string): () => void {
    if (!this.open) throw new HouseholdError("this change of the config is over: nothing more is written by it");
    if (path !== this.path) throw new HouseholdError(`this change holds the daemon's lock for ${this.path}, not ${path}: nothing written`);
    if (!this.lock.held()) throw new HouseholdError("the daemon's lock is no longer this command's: nothing written");
    this.writing++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.writing--;
      if (this.writing === 0) for (const resolve of this.idle.splice(0)) resolve();
    };
  }

  /** Admits nothing more; resolves once the writes it admitted have landed (or failed). */
  async close(): Promise<void> {
    this.open = false;
    while (this.writing > 0) await new Promise<void>((resolve) => this.idle.push(resolve));
  }
}

/** One call of a running Household's own route (its admin's), sent once. */
export interface Routed { method: ApiCall["method"]; path: string; body?: unknown }

export interface EditPlan<T> {
  /**
   * What a running Household is asked: `send` its existing route (once; its answer's body, or its refusal in its words).
   * A string: no route does this with the same meaning, so it is refused while Household runs, with these words.
   */
  daemon: ((send: (call: Routed) => Promise<unknown>) => Promise<T>) | string;
  /** The change itself with Household stopped, holding the daemon's lock: what it reads and writes through `config`. */
  here: (config: ConfigStore) => Promise<T>;
}

export interface ConfigWriteDeps {
  paths: Pick<Paths, "stateDir" | "socket" | "configFile">;
  /** The store an offline change writes through, its writes admitted by `gate`. */
  store: (gate: WriteGate) => ConfigStore;
  /** How long another command holding the lock is waited for (5 s). */
  waitMs?: number;
  /** How long a running Household's answer is waited for, whole (60 s). */
  answerMs?: number;
  /** A monotonic clock, ms (tests). */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** The daemon's lock, or "daemon" when a running (or starting) Household holds it; another command's is waited for, bounded. */
async function lockFirst(stateDir: string, waitMs: number, now: () => number, sleep: (ms: number) => Promise<void>): Promise<InstanceLock | "daemon"> {
  const deadline = now() + waitMs;
  for (;;) {
    try { return await holdInstanceLock(stateDir, { holder: "cli", makeDir: true }); } catch (error) {
      if (error instanceof HouseholdError && !(error instanceof InstanceLockHeld)) throw error;
      if (!(error instanceof InstanceLockHeld)) throw new HouseholdError(`the daemon's lock can't be taken in ${stateDir} (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}): nothing was changed`);
      if (error.holder === "daemon") return "daemon";
      if (now() >= deadline) throw error;
      await sleep(100);
    }
  }
}

/** The body of a running Household's answer to `call`, sent once; a refusal in its words, anything unclear `UnknownOutcome`. */
async function sendOnce(socket: string, call: Routed, answerMs: number): Promise<unknown> {
  const answered = await callControlOnce<ApiAnswer>(socket, "/api", { method: call.method, path: call.path, ...(call.body === undefined ? {} : { body: call.body }) } satisfies ApiCall, { timeoutMs: answerMs });
  if ("absent" in answered) throw new HouseholdError("Household is starting and does not answer yet: run this again once it is up (nothing was changed)");
  const result = answered.result as Partial<ApiAnswer> | null;
  if (!result || typeof result !== "object" || typeof result.status !== "number") throw new UnknownOutcome("its answer is not one Household gives");
  if (result.status >= 400) throw new HouseholdError((result.body as { error?: unknown } | null)?.error && typeof (result.body as { error?: unknown }).error === "string" ? (result.body as { error: string }).error : `Household refused it (HTTP ${result.status})`);
  return result.body;
}

/**
 * A change of the config by a `house` command (see above): through the running Household, or here under the daemon's
 * lock. Resolves to how it went and what the plan gave.
 */
export async function editOrRoute<T>(deps: ConfigWriteDeps, plan: EditPlan<T>): Promise<{ via: "daemon" | "here"; value: T }> {
  const { paths, waitMs = 5_000, answerMs = 60_000, now = () => performance.now(), sleep = (ms) => Bun.sleep(ms) } = deps;
  const lock = await lockFirst(paths.stateDir, waitMs, now, sleep);
  if (lock === "daemon") {
    if (typeof plan.daemon === "string") throw new HouseholdError(plan.daemon);
    let sent = false;
    const send = (call: Routed) => {
      if (sent) throw new Error("a command goes to Household once");
      sent = true;
      return sendOnce(paths.socket, call, answerMs);
    };
    return { via: "daemon", value: await plan.daemon(send) };
  }
  try {
    refuseEditForBackup(paths.stateDir);
    const gate = new LockGate(lock, canonicalConfigPath(paths.configFile));
    try {
      return { via: "here", value: await plan.here(deps.store(gate)) };
    } finally {
      await gate.close();
    }
  } finally {
    lock.release();
  }
}
