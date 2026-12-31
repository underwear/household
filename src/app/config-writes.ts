import { HouseholdError } from "../core/errors";
import { canonicalConfigPath } from "../infra/config-count";
import type { ConfigStore, WriteGate, WriteTicket } from "../infra/config-store";
import { callControlOnce, UnknownOutcome } from "../infra/control-socket";
import { holdInstanceLock, InstanceLockHeld, type InstanceLock } from "../infra/instance-lock";
import type { Paths } from "../infra/paths";
import { refuseEditForBackup } from "./backup-guard";
import type { ApiAnswer, ApiCall } from "./daemon";

/** How a web route's answer starts when it saved household.yaml and could not apply it (a 500): done, said so. */
export const SAVED_NOT_APPLIED = "saved in household.yaml, but the daemon could not apply it:";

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

  admit(path: string): WriteTicket {
    if (!this.open) throw new HouseholdError("this change of the config is over: nothing more is written by it");
    if (path !== this.path) throw new HouseholdError(`this change holds the daemon's lock for ${this.path}, not ${path}: nothing written`);
    if (!this.lock.held()) throw new HouseholdError("the daemon's lock is no longer this command's: nothing written");
    this.writing++;
    let done = false;
    return {
      // Right before the file is written: still this command's lock (nothing took it while the edit ran).
      publish: () => { if (!this.lock.held()) throw new HouseholdError("the daemon's lock is no longer this command's: nothing written"); },
      done: () => {
        if (done) return;
        done = true;
        this.writing--;
        if (this.writing === 0) for (const resolve of this.idle.splice(0)) resolve();
      },
    };
  }

  /** Admits nothing more; resolves once the writes it admitted have landed (or failed). */
  async close(): Promise<void> {
    this.open = false;
    while (this.writing > 0) await new Promise<void>((resolve) => this.idle.push(resolve));
  }
}

/**
 * One call of a running Household's own route (its admin's), sent once. `expects`: the field its success answer always
 * has (an answer without it is no answer of that route's: an unknown outcome).
 */
/**
 * What a route's success always holds, checked before a command says it is done (anything else is `UnknownOutcome`):
 * `house` a workspace's view (`of`: that workspace), `keys` and `secrets` their lists, `entry` the allowlist entry and
 * whether it changed, `plugin-off` the plugin `of` turned off or turning off (its view as shown, and so said).
 */
export type RouteAnswer = "house" | "keys" | "secrets" | "entry" | "plugin-off";
export interface Routed { method: ApiCall["method"]; path: string; body?: unknown; expects: RouteAnswer; of?: string }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/**
 * The disable route's outcomes (`PluginToggleView.done`): off, or turning off (what it had under way finishing, a
 * renewal under its lease among it, or its reload queued) with why on one line (M2).
 */
const turnedOff = (done: unknown) => done === "turned off" || (typeof done === "string" && /^turning off: [^\n\r]{1,300}$/.test(done));
const ANSWERS: Record<RouteAnswer, (body: Record<string, unknown>, of?: string) => boolean> = {
  house: (body, of) => isRecord(body.house) && typeof body.house.name === "string" && body.house.name !== "" && (of === undefined || body.house.name === of)
    && Array.isArray(body.house.pets) && body.house.pets.every((pet) => isRecord(pet) && typeof pet.name === "string" && pet.name !== "") && Array.isArray(body.house.channels),
  keys: (body) => Array.isArray(body.keys),
  secrets: (body) => Array.isArray(body.secrets),
  entry: (body) => typeof body.entry === "string" && body.entry !== "" && typeof body.changed === "boolean",
  "plugin-off": (body, of) => isRecord(body.plugin) && typeof body.plugin.id === "string" && body.plugin.id !== "" && (of === undefined || body.plugin.id === of)
    && typeof body.plugin.label === "string" && body.plugin.label !== "" && typeof body.plugin.state === "string" && body.plugin.state !== ""
    && (body.plugin.reason === undefined || typeof body.plugin.reason === "string") && turnedOff(body.done) && (body.applying === undefined || typeof body.applying === "boolean"),
};

export interface EditPlan<T> {
  /**
   * What a running Household is asked: `send` its existing route (once; its answer's body, or its refusal in its words).
   * A string: no route does this with the same meaning, so it is refused while Household runs, with these words.
   */
  daemon: ((send: (call: Routed) => Promise<Record<string, unknown>>) => Promise<T>) | string;
  /** The change itself with Household stopped, holding the daemon's lock: what it reads and writes through `config`. */
  here: (config: ConfigStore) => Promise<T>;
}

export interface ConfigWriteDeps {
  paths: Pick<Paths, "stateDir" | "socket" | "configFile">;
  /** The store an offline change writes through, its writes admitted by `gate`: made inside the scope (its facts read there). */
  store: (gate: WriteGate) => ConfigStore | Promise<ConfigStore>;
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
  let lastHeld: InstanceLockHeld | undefined;
  for (let first = true; ; first = false) {
    // Each try within the wait (the first always): none begins once it is over.
    if (!first && now() >= deadline) throw lastHeld;
    try { return await holdInstanceLock(stateDir, { holder: "cli", makeDir: true }); } catch (error) {
      if (error instanceof HouseholdError && !(error instanceof InstanceLockHeld)) throw error;
      if (!(error instanceof InstanceLockHeld)) throw new HouseholdError(`the daemon's lock can't be taken in ${stateDir} (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}): nothing was changed`);
      if (error.holder === "daemon") return "daemon";
      lastHeld = error;
      const left = deadline - now();
      if (left <= 0) throw error;
      await sleep(Math.min(100, left));
    }
  }
}

/**
 * The body of a running Household's answer to `call`, sent once. A refusal (4xx with its words) in those words; a success
 * (2xx with the field it always has) its body; anything else (no final status, a 5xx, a redirect, words or fields
 * missing) is `UnknownOutcome`: the route may have done it.
 */
async function sendOnce(socket: string, call: Routed, answerMs: number): Promise<Record<string, unknown>> {
  const answered = await callControlOnce<ApiAnswer>(socket, "/api", { method: call.method, path: call.path, ...(call.body === undefined ? {} : { body: call.body }) } satisfies ApiCall, { timeoutMs: answerMs });
  if ("absent" in answered) throw new HouseholdError("Household holds its lock but does not answer (it is starting, or stopping): run this again once it is up or stopped (nothing was changed)");
  const result = answered.result as Partial<ApiAnswer> | null;
  if (!result || typeof result !== "object" || !Number.isInteger(result.status)) throw new UnknownOutcome("its answer is not one Household gives");
  const status = result.status!;
  const body = result.body && typeof result.body === "object" && !Array.isArray(result.body) ? result.body as Record<string, unknown> : undefined;
  if (status >= 400 && status < 500) {
    if (typeof body?.error === "string" && body.error.trim()) throw new HouseholdError(body.error);
    throw new UnknownOutcome(`it answered ${status} without saying why`);
  }
  // Saved but not applied (the web routes' 500 that says so): done, in its words, what it turned off among them; never
  // "it may or may not have done it".
  if (status === 500 && typeof body?.error === "string" && body.error.startsWith(SAVED_NOT_APPLIED)) throw new HouseholdError(body.error);
  // A success says nothing of a refusal, and holds what its route's always does, as such.
  if (status >= 200 && status < 300 && body && !("error" in body) && ANSWERS[call.expects](body, call.of)) return body;
  throw new UnknownOutcome(status >= 500 ? `it failed while doing it (HTTP ${status})` : `it answered ${status} with no answer of that route's`);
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
    // Before anything is read of either store: a restore not finished, a backup or restore running, refuse here.
    refuseEditForBackup(paths.stateDir);
    const gate = new LockGate(lock, canonicalConfigPath(paths.configFile));
    try {
      return { via: "here", value: await plan.here(await deps.store(gate)) };
    } finally {
      // Every edit it admitted, over before the lock goes (one it did not admit is never admitted from now on).
      await gate.close();
    }
  } finally {
    lock.release();
  }
}
