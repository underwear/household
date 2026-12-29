import { randomBytes } from "node:crypto";
import { utilityProblem, type SourceUtility } from "../core/credential-source";
import type { AgentSubject } from "../core/egress";
import { HouseholdError } from "../core/errors";
import type { Endpoint } from "../core/network-policy";
import { UTILITY_SUBJECT, utilitySubject } from "./credential-sources";
import type { SubjectSpec } from "./gateway";
import type { UtilityImage } from "./harness-images";
import type { QueueJobs } from "./queue-jobs";

/*
 * Utility VMs (p6-design.md §4.4, D9): the throwaway VMs a credential source signs in or renews in, core's alone. Each
 * boots its source's locked image (never the live registry's), reaches its source's declared hosts and nothing else
 * (tunnelled, never intercepted), as a subject of its own under `household-auth`, with no home, mount, relay token,
 * MCP or guest services; its source's env goes in, core's own after it. Per source at most two run at once, a third
 * waits its turn; each lives a bounded time from its boot. None starts from inside a reload (its network needs a reload
 * of its own, which would wait behind the one asking forever). Whoever asked is asked again after each await (the
 * network, the image, the boot): once it is gone (a plugin turned off) the VM it would have got is closed and nobody
 * gets it. Closing one never waits on the reload queue: it drops its subject (the reload that publishes that is only
 * scheduled) and removes the VM; its place among the two is let go only once the runtime confirms the VM is gone, a
 * removal it can't confirm tried again with a backoff, never through the queue. A stop refuses new VMs, cancels those
 * waiting for a place, and closes every sign-in VM but a renewal's (whose exchange the stop waits for).
 */

/** What a utility VM is booted for: a new sign-in, or a renewal of one. */
export type UtilityPurpose = "signin" | "renew";
/** How far a utility VM's start has got: waiting for one of its source's two, its image, its boot. */
export type UtilityPhase = "queued" | "image" | "booting";

/** At most this many of one source's utility VMs at once; the next waits its turn, first come first served. */
export const UTILITY_PER_SOURCE = 2;
/** How long one lives, from its boot (never from its image's download): a device code lives 15 min; a renewal takes seconds. */
export const UTILITY_LIFETIME_MS: Readonly<Record<UtilityPurpose, number>> = { signin: 20 * 60_000, renew: 5 * 60_000 };
/** The waits before a removal the runtime could not confirm is tried again: doubling from the first, at most the last (ms). */
export const UTILITY_REMOVAL_RETRY_MS = { base: 1_000, max: 60_000 } as const;
/** The refusal of a utility VM asked from inside a reload (the first-look rule, M5). */
export const INSIDE_RELOAD_WORDS = "a sign-in VM can't start inside a reload; schedule it after";
/** How long a drain waits when no stop gave it a deadline (tests; a stop always gives one: `stop(deadline)`). */
export const DRAIN_DEFAULT_MS = 15_000;
/** The refusal of a utility VM asked for, or still waiting for a place, once Household is stopping. */
export const STOPPING_WORDS = "Household is stopping: no sign-in VM starts now";

/** What a utility VM is asked with. */
export interface UtilityAsk {
  /** Its source's id: the queue it waits in. */
  source: string;
  /** What people sign in to through it ("Claude"), in messages. */
  service: string;
  /** Its image (a harness's, from the lock), its home and its env (checked, `utilityProblem`). */
  utility: SourceUtility;
  /** What it may reach: its source's declared hosts, exactly. */
  hosts: readonly Endpoint[];
  purpose: UtilityPurpose;
  /** Told each phase; a listener that throws (or whose promise rejects) changes nothing. */
  progress?: (phase: UtilityPhase) => void;
  /**
   * Whether whoever asked may still have it (a plugin's generation not ended), asked at the start and after each await;
   * once it says no, what it got is closed and the call rejects with `gone`. Absent: always (until a stop).
   */
  alive?: () => boolean;
  /** The words of that refusal ("Claude sign-in was turned off; start again once it is on"). */
  gone?: string;
  /**
   * Aborted: given up as `alive` saying no is, and at once while it waits for a place (a removed key's deletion ending
   * its renewal, p6-design.md §4.11). A VM handed out already is its owner's to close.
   */
  signal?: AbortSignal;
  /** Its commands outlast a stop's cancel (`ContainerRuntime.exec`'s `lasting`): a renewal's rotated tokens are the only copy until saved. */
  lasting?: boolean;
  /** Told once when the VM it got closes, whatever closed it (its owner, its lifetime, a stop). */
  closed?: () => void;
}

/**
 * What a leased command runs under (p6-design.md §4.7): refused unless `still` right before it starts; run on `signal`;
 * at most `maxOutput` bytes of each stream (`UTILITY_OUTPUT_MAX` unless given), valid UTF-8.
 */
/**
 * `precheck`: asked here, as often as needed, with no effect; `still`: asked by the runtime synchronously at the actual
 * spawn (a store's dispatch happens there, H4). Without a precheck, `still` is asked here too.
 */
export interface ExecGuard { still?: () => boolean; precheck?: () => boolean; signal?: AbortSignal; maxOutput?: number }
/** The most bytes a utility VM's command may print on each stream, and take in, unless its guard says less (M7). */
export const UTILITY_OUTPUT_MAX = 64 * 1024;

/** A utility VM handed out: commands in it, and its end. */
export interface UtilityVm {
  /** Runs `command`; once the VM is closed (its lifetime over, say) it resolves `ok: false`, whatever was running. */
  exec(command: string[], stdin?: string, timeoutMs?: number, guard?: ExecGuard): Promise<{ ok: boolean; output: string; unrun?: true }>;
  /** Drops its subject (its reload scheduled, never waited for) and removes the VM; its place goes once it is gone. */
  close(): Promise<void>;
}

/** A VM as the runtime booted it (`PetPlane.runUtility`): commands in it (its removal is `UtilityVmsDeps.remove`'s). */
export interface BootedUtility {
  exec(command: string[], stdin?: string, timeoutMs?: number, guard?: ExecGuard): Promise<{ ok: boolean; output: string; unrun?: true }>;
}

export interface UtilityVmsDeps {
  /** The reload queue's jobs: none boots from code whose job still runs. */
  jobs: Pick<QueueJobs, "running">;
  /** Why none may boot now (Household still starting; a workspace named `household-auth`), or undefined. */
  refused?(service: string): string | undefined;
  /** The image `utility` names, from the lock (never the live registry). Throws, in the owner's words, when there is none. */
  image(utility: SourceUtility, service: string): UtilityImage;
  /** The gateway's subjects of utility VMs, by name: what the next publication gives them. */
  subjects: Map<string, SubjectSpec & { subject: AgentSubject }>;
  /** A reload publishing `subjects` now (a job of the queue's): awaited before a VM boots, never at its close. */
  network(): Promise<void>;
  /**
   * Boots the VM (`PetPlane.runUtility`): `still` is asked once its image is ready, right before it boots (false:
   * nothing boots, it throws).
   */
  boot(image: UtilityImage, identity: { house: string; pet: string }, env: Readonly<Record<string, string>>, options: { utility: UtilityPurpose; progress?: (phase: "image" | "booting") => void; lasting?: boolean; still?: () => boolean }): Promise<BootedUtility>;
  /**
   * Removes VM `pet` (on this instance's label, never by name alone): resolves `true` once the runtime confirms it is
   * gone (removed, or no VM of ours under its name); `false` or a throw when it can't tell, and it is tried again.
   */
  remove(pet: string): Promise<boolean>;
  /** Fixed words only. */
  log?(text: string): void;
  /** A problem the owner should see (`house logs --problems`): fixed words only, never anything a VM said. */
  warn?(text: string): void;
  timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
  now?(): number;
}

/** A VM handed out, as the service keeps it until it is gone. */
interface Running { purpose: UtilityPurpose; lasting: boolean; close(): Promise<void> }

/** Core's utility VMs, for the built-in sources and plugins' alike (`ctx.agents.utility`). */
export class UtilityVms {
  /** By source: how many hold a place now, and who waits for one, in order (each with its cancellation). */
  private readonly places = new Map<string, { held: number; waiting: { grant(): void; cancel(error: Error): void }[] }>();
  /** The VMs handed out and not closed. */
  private readonly running = new Set<Running>();
  /** Removals the runtime could not confirm, by VM name: tried again on a timer, their places held meanwhile. */
  private readonly retrying = new Map<string, unknown>();
  /** First removal attempts under way (a close, a boot that failed or was no longer wanted): what a stop drains. */
  private readonly removing = new Set<Promise<void>>();
  /**
   * Boots from the moment a VM may exist (its image ready, `still` said yes) until it is handed out or its first removal
   * has begun: what a stop drains too. An image's download, a retry and a gateway reload are none of them.
   */
  private readonly booting = new Set<Promise<void>>();
  private stopped = false;
  /** By VM name, the source that asked for it, until its removal is confirmed: what its traffic is attributed to. */
  private readonly sources = new Map<string, string>();
  /** The stop's one deadline for everything of the VMs' (`stop(deadline)`), and its passing. */
  private deadline?: number;
  private readonly passed = Promise.withResolvers<void>();
  constructor(private readonly deps: UtilityVmsDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** Sets the stop's deadline (the first one given stands) and arms its passing. */
  private arm(deadline: number): void {
    if (this.deadline !== undefined) return;
    this.deadline = deadline;
    const left = deadline - this.now();
    if (left <= 0) this.passed.resolve();
    else this.timers.set(() => this.passed.resolve(), left);
  }

  private get timers() {
    return this.deps.timers ?? { set: (fn: () => void, ms: number) => { const timer = setTimeout(fn, ms); timer.unref?.(); return timer; }, clear: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>) };
  }

  /** How many of `source`'s VMs hold a place, and how many wait (tests, status). */
  load(source: string): { held: number; waiting: number } {
    const places = this.places.get(source);
    return { held: places?.held ?? 0, waiting: places?.waiting.length ?? 0 };
  }

  /** The source sign-in VM `pet` was opened for, until its removal is confirmed; undefined when unknown. */
  sourceOf(pet: string): string | undefined { return this.sources.get(pet); }

  /** The VMs whose removal waits to be confirmed (tests, status). */
  unconfirmed(): number { return this.retrying.size; }

  /** A utility VM for `ask`, booted and checked; refused at once from inside a reload, or once Household is stopping. */
  async open(ask: UtilityAsk): Promise<UtilityVm> {
    // Synchronously, before anything is queued: its network's reload would wait behind the one asking.
    if (this.deps.jobs.running()) throw new HouseholdError(INSIDE_RELOAD_WORDS);
    if (this.stopped) throw new HouseholdError(STOPPING_WORDS);
    const wanted = ask.alive ?? (() => true);
    const alive = () => !this.stopped && !ask.signal?.aborted && wanted();
    const gone = () => new HouseholdError(this.stopped ? STOPPING_WORDS : ask.gone ?? `${ask.service} sign-ins can't start now`);
    if (!alive()) throw gone();
    const refused = this.deps.refused?.(ask.service);
    if (refused) throw new HouseholdError(refused);
    const problem = utilityProblem(ask.utility);
    if (problem) throw new HouseholdError(`${ask.service} sign-ins: ${problem}`);
    const image = this.deps.image(ask.utility, ask.service);
    const tell = (phase: UtilityPhase) => {
      try {
        const told: unknown = ask.progress?.(phase);
        if (told instanceof Promise) told.catch(() => {});
      } catch { /* a listener's failure is never the start's */ }
    };
    const letGo = await this.place(ask.source, () => tell("queued"), ask.signal, gone);
    const pet = `u-${randomBytes(5).toString("hex")}`;
    this.sources.set(pet, ask.source);
    // Asked to boot: from here a VM of this name may exist, and its place goes only once its removal is confirmed.
    let asked = false;
    /** How far its boot got (`boot`'s progress): what a failure is said to have stopped at. */
    let stage: "image" | "booting" | undefined;
    let settleBoot: (() => void) | undefined;
    let booted: BootedUtility | undefined;
    /** Given up during the boot, its place and possible VM already seen to (`gaveUp` below). */
    let released = false;
    // The caller giving up (`signal`) ends its wait at once, through the network's reload, the image and the boot alike.
    const gaveUp = new Promise<"gave-up">((resolve) => {
      if (!ask.signal) return;
      if (ask.signal.aborted) resolve("gave-up");
      else ask.signal.addEventListener("abort", () => resolve("gave-up"), { once: true });
    });
    try {
      if (!alive()) throw gone();
      this.deps.subjects.set(pet, utilitySubject(pet, ask.hosts));
      await Promise.race([this.deps.network(), gaveUp]);
      if (!alive()) throw gone();
      // Asked right before the VM is started, once its image is ready: from a yes on, a VM of this name may exist, and
      // a stop's drain waits for this boot until it is handed out or its first removal has begun.
      const mayStart = () => {
        if (!alive()) return false;
        if (!settleBoot) {
          const { promise, resolve } = Promise.withResolvers<void>();
          this.booting.add(promise);
          settleBoot = () => { this.booting.delete(promise); resolve(); };
        }
        return true;
      };
      asked = true;
      const boot = this.deps.boot(image, { house: UTILITY_SUBJECT, pet }, ask.utility.env, {
        utility: ask.purpose, progress: (phase: "image" | "booting") => { stage = phase; if (ask.progress) tell(phase); }, ...(ask.lasting ? { lasting: true } : {}), still: mayStart,
      });
      const outcome = await Promise.race([boot.then((vm) => ({ vm }), (error: unknown) => ({ error })), gaveUp.then(() => ({ gaveUp: true as const }))]);
      if ("gaveUp" in outcome) {
        released = true;
        this.dropSubject(pet);
        if (!settleBoot) {
          // No VM can start any more (its start is asked of `still`, which now says no): its place goes at once.
          this.sources.delete(pet);
          letGo();
          void boot.catch(() => {});
        } else {
          // A VM may exist: its place is held until its removal is confirmed, once the boot has returned.
          const started = settleBoot;
          void boot.catch(() => {}).finally(() => { void this.retire(pet, letGo).finally(started); });
        }
        throw gone();
      }
      if ("error" in outcome) {
        if (!alive()) throw gone();
        this.failedToStart(ask.service, stage, outcome.error);
        throw outcome.error;
      }
      booted = outcome.vm;
      if (!alive()) throw gone();
    } catch (error) {
      // Given up during the boot: what it holds is let go above (at once, or once the VM is confirmed gone).
      if (released) throw error;
      this.dropSubject(pet);
      // A failed partial boot, or a caller gone after the boot: its place is held until the VM is confirmed gone.
      // Its first removal awaited before the caller hears (a renewal's keeper holds its key until then, so a stop's wait
      // for renewals covers it), but never past the stop's deadline: a sign-in request unwinds then, refused, its
      // removal still tracked (`drain`) and the rest left to the next start's sweep.
      if (asked) {
        const removal = this.retire(pet, letGo);
        settleBoot?.();
        await Promise.race([removal, this.passed.promise]);
      } else { this.sources.delete(pet); letGo(); }
      throw error;
    }
    const vm = this.handOut(ask, pet, booted, letGo);
    settleBoot?.();
    return vm;
  }

  /**
   * A sign-in VM that could not be made, said as a problem, in fixed words: how far it got, and Household's own words of
   * why when it has them (a `HouseholdError`: a missing image, a microsandbox folder too deep), never a runtime's text.
   */
  private failedToStart(service: string, stage: "image" | "booting" | undefined, error: unknown): void {
    const why = error instanceof HouseholdError ? error.message : stage === "booting" ? "microsandbox could not start it; house doctor checks microsandbox" : "its image could not be made ready; house doctor checks the images (and Docker, in a checkout)";
    try { this.deps.warn?.(`${service} sign-in VM could not be started: ${why}`); } catch { /* the log's failure is never the start's */ }
  }

  /**
   * Household stops, everything of the VMs' due by `deadline` (one for the whole stop: the first given stands): no VM
   * starts any more, those waiting for a place are refused, and every VM handed out is closed but a renewal's
   * (`lasting`: its exchange may be under way, and the stop waits for it; its owner closes it), their removals waited
   * for until the deadline at most. Removals still unconfirmed stop being tried (the next start's sweep,
   * `removeUtilities`, takes what is left).
   */
  async stop(deadline: number = this.now() + DRAIN_DEFAULT_MS): Promise<void> {
    this.stopped = true;
    this.arm(deadline);
    for (const places of this.places.values()) for (const waiter of places.waiting.splice(0)) waiter.cancel(new HouseholdError(STOPPING_WORDS));
    const closing = Promise.all([...this.running].filter((vm) => !vm.lasting).map((vm) => vm.close().catch(() => {})));
    await Promise.race([closing, this.passed.promise]);
    for (const handle of this.retrying.values()) this.timers.clear(handle);
    this.retrying.clear();
  }

  /**
   * The end of a stop, after its wait for renewals (whose VMs `stop` spared): every VM still handed out is closed (a
   * plugin's renewal VM with no exchange left, say), and the boots that may have a VM and the first removal attempts
   * under way are waited for, until the stop's deadline and never past it: a drain after one that ran out gets no time
   * of its own. Retries, image downloads and the reloads that drop subjects are not waited for. Resolves to whether
   * everything settled in time; what did not is left to the next start's sweep (`removeUtilities`).
   */
  async drain(): Promise<boolean> {
    this.stopped = true;
    this.arm(this.now() + DRAIN_DEFAULT_MS);
    for (;;) {
      // Closed now (what a boot handed out meanwhile too): each close's first removal joins those under way.
      for (const vm of [...this.running]) void vm.close().catch(() => {});
      const pending = [...this.booting, ...this.removing];
      if (!pending.length) return true;
      if (this.deadline !== undefined && this.deadline <= this.now()) return false;
      if (!(await Promise.race([Promise.race(pending).then(() => true), this.passed.promise.then(() => false)]))) return false;
    }
  }

  /** The VM booted for `ask`, its lifetime counted from now. */
  private handOut(ask: UtilityAsk, pet: string, booted: BootedUtility, letGo: () => void): UtilityVm {
    const timers = this.timers;
    let closing: Promise<void> | undefined;
    const { promise: closed, resolve: markClosed } = Promise.withResolvers<{ ok: false; output: string }>();
    const own: Running = { purpose: ask.purpose, lasting: ask.lasting === true, close: () => close() };
    const close = (): Promise<void> => {
      closing ??= (async () => {
        timers.clear(lifetime);
        this.running.delete(own);
        markClosed({ ok: false, output: "" });
        try { ask.closed?.(); } catch { /* a listener's failure is never the close's */ }
        this.dropSubject(pet);
        // Its first removal, waited for by whoever closes it, never past a stop's deadline (still tracked: `drain`).
        await Promise.race([this.retire(pet, letGo), this.passed.promise]);
      })();
      return closing;
    };
    const lifetime = timers.set(() => {
      try { this.deps.log?.(`${ask.service} sign-in VM: closed after its ${UTILITY_LIFETIME_MS[ask.purpose] / 60_000} minutes`); } catch { /* the log's failure is never the close's */ }
      void close();
    }, UTILITY_LIFETIME_MS[ask.purpose]);
    this.running.add(own);
    return Object.freeze({
      exec: async (command: string[], stdin?: string, timeoutMs?: number, guard?: ExecGuard): Promise<{ ok: boolean; output: string; unrun?: true }> => {
        if (closing) return { ok: false, output: "", unrun: true };
        if (guard?.precheck ? !guard.precheck() : guard?.still && !guard.still()) return { ok: false, output: "", unrun: true };
        // What goes in and comes out is bounded before anything reads it (M7): a throwaway VM's answers are untrusted.
        if (stdin !== undefined && Buffer.byteLength(stdin, "utf8") > UTILITY_OUTPUT_MAX) return { ok: false, output: "", unrun: true };
        const bounded = { ...guard, maxOutput: Math.min(guard?.maxOutput ?? UTILITY_OUTPUT_MAX, UTILITY_OUTPUT_MAX) };
        return Promise.race([booted.exec(command, stdin, timeoutMs, bounded), closed]);
      },
      close,
    });
  }

  /** VM `pet`'s subject goes: the reload that publishes that is scheduled now, never waited for (H1b). */
  private dropSubject(pet: string): void {
    if (!this.deps.subjects.delete(pet)) return;
    void this.deps.network().catch(() => {});
  }

  /**
   * Removes VM `pet`; once the runtime confirms it is gone its place is let go. One it can't confirm (the removal
   * threw, or said it could not) keeps its place and is tried again, the waits doubling, on a timer of its own: never
   * through the reload queue. Resolves after the first attempt.
   */
  private retire(pet: string, letGo: () => void): Promise<void> {
    // Its first attempt is a removal a stop waits for (`drain`); a retry after it is not.
    const first = this.attempt(pet, letGo, UTILITY_REMOVAL_RETRY_MS.base);
    this.removing.add(first);
    void first.finally(() => this.removing.delete(first));
    return first;
  }

  /** One attempt at removing VM `pet` (`retire`): confirmed, its place goes; not, another is scheduled after `wait`. */
  private async attempt(pet: string, letGo: () => void, wait: number): Promise<void> {
    let gone = false;
    try { gone = await this.deps.remove(pet); } catch { gone = false; }
    if (gone) {
      this.retrying.delete(pet);
      this.sources.delete(pet);
      letGo();
      return;
    }
    if (this.stopped) { this.retrying.delete(pet); return; }
    try { this.deps.log?.(`sign-in VM household-utility-${pet}: its removal could not be confirmed; tried again in ${Math.round(wait / 1000)} s, its place held until it is gone`); } catch { /* the log's failure is never the retry's */ }
    this.retrying.set(pet, this.timers.set(() => { void this.attempt(pet, letGo, Math.min(wait * 2, UTILITY_REMOVAL_RETRY_MS.max)); }, wait));
  }

  /**
   * A place among `source`'s two, waiting in turn: the waiter is in line before `queued` is told (a listener that asks
   * for another VM queues behind it). Resolves to its letting go; rejects when a stop cancels the wait.
   */
  private async place(source: string, queued: () => void, signal?: AbortSignal, gone?: () => Error): Promise<() => void> {
    let places = this.places.get(source);
    if (!places) { places = { held: 0, waiting: [] }; this.places.set(source, places); }
    const own = places;
    if (own.held < UTILITY_PER_SOURCE) own.held++;
    else {
      // Handed over by the one letting go: its place passes on without being freed first. Its asker giving up (`signal`)
      // leaves the line at once, holding nothing.
      let waiter!: { grant(): void; cancel(error: Error): void };
      const granted = new Promise<void>((grant, cancel) => { waiter = { grant, cancel }; own.waiting.push(waiter); });
      const leave = () => {
        const at = own.waiting.indexOf(waiter);
        if (at >= 0) { own.waiting.splice(at, 1); waiter.cancel(gone?.() ?? new HouseholdError(STOPPING_WORDS)); }
      };
      signal?.addEventListener("abort", leave, { once: true });
      queued();
      try { await granted; } finally { signal?.removeEventListener("abort", leave); }
    }
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const next = own.waiting.shift();
      if (next) next.grant();
      else if (--own.held === 0) this.places.delete(source);
    };
  }
}
