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
 * gets it. Closing one never waits on the reload queue: it removes the VM and only schedules the reload that drops its
 * subject.
 */

/** What a utility VM is booted for: a new sign-in, or a renewal of one. */
export type UtilityPurpose = "signin" | "renew";
/** How far a utility VM's start has got: waiting for one of its source's two, its image, its boot. */
export type UtilityPhase = "queued" | "image" | "booting";

/** At most this many of one source's utility VMs at once; the next waits its turn, first come first served. */
export const UTILITY_PER_SOURCE = 2;
/** How long one lives, from its boot (never from its image's download): a device code lives 15 min; a renewal takes seconds. */
export const UTILITY_LIFETIME_MS: Readonly<Record<UtilityPurpose, number>> = { signin: 20 * 60_000, renew: 5 * 60_000 };
/** The refusal of a utility VM asked from inside a reload (the first-look rule, M5). */
export const INSIDE_RELOAD_WORDS = "a sign-in VM can't start inside a reload; schedule it after";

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
  progress?: (phase: UtilityPhase) => void;
  /**
   * Whether whoever asked may still have it (a plugin's generation not ended), asked at the start and after each await;
   * once it says no, what it got is closed and the call rejects with `gone`. Absent: always.
   */
  alive?: () => boolean;
  /** The words of that refusal ("Claude sign-in was turned off; start again once it is on"). */
  gone?: string;
  /** Its commands outlast a stop's cancel (`ContainerRuntime.exec`'s `lasting`): a renewal's rotated tokens are the only copy until saved. */
  lasting?: boolean;
}

/** A utility VM handed out: commands in it, and its end. */
export interface UtilityVm {
  /** Runs `command`; once the VM is closed (its lifetime over, say) it resolves `ok: false`, whatever was running. */
  exec(command: string[], stdin?: string, timeoutMs?: number): Promise<{ ok: boolean; output: string }>;
  /** Removes the VM and lets its place go; its subject goes with a reload it schedules, never waits for. */
  close(): Promise<void>;
}

/** A VM as the runtime booted it (`PetPlane.runUtility`). */
export interface BootedUtility {
  exec(command: string[], stdin?: string, timeoutMs?: number): Promise<{ ok: boolean; output: string }>;
  close(): Promise<void>;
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
  /** Removes VM `pet` (one whose boot failed). */
  remove(pet: string): Promise<void>;
  /** Fixed words only. */
  log?(text: string): void;
  timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
}

/** Core's utility VMs, for the built-in sources and plugins' alike (`ctx.agents.utility`). */
export class UtilityVms {
  /** By source: how many hold a place now, and who waits for one, in order. */
  private readonly places = new Map<string, { held: number; waiting: (() => void)[] }>();
  constructor(private readonly deps: UtilityVmsDeps) {}

  /** How many of `source`'s VMs hold a place, and how many wait (tests, status). */
  load(source: string): { held: number; waiting: number } {
    const places = this.places.get(source);
    return { held: places?.held ?? 0, waiting: places?.waiting.length ?? 0 };
  }

  /** A utility VM for `ask`, booted and checked; refused at once from inside a reload. */
  async open(ask: UtilityAsk): Promise<UtilityVm> {
    // Synchronously, before anything is queued: its network's reload would wait behind the one asking.
    if (this.deps.jobs.running()) throw new HouseholdError(INSIDE_RELOAD_WORDS);
    const alive = ask.alive ?? (() => true);
    const gone = () => new HouseholdError(ask.gone ?? `${ask.service} sign-ins can't start now`);
    if (!alive()) throw gone();
    const refused = this.deps.refused?.(ask.service);
    if (refused) throw new HouseholdError(refused);
    const problem = utilityProblem(ask.utility);
    if (problem) throw new HouseholdError(`${ask.service} sign-ins: ${problem}`);
    const image = this.deps.image(ask.utility, ask.service);
    const letGo = await this.place(ask.source, () => ask.progress?.("queued"));
    const pet = `u-${randomBytes(5).toString("hex")}`;
    let booted: BootedUtility | undefined;
    try {
      if (!alive()) throw gone();
      this.deps.subjects.set(pet, utilitySubject(pet, ask.hosts));
      await this.deps.network();
      if (!alive()) throw gone();
      try {
        booted = await this.deps.boot(image, { house: UTILITY_SUBJECT, pet }, ask.utility.env, {
          utility: ask.purpose, ...(ask.progress ? { progress: (phase: "image" | "booting") => { try { ask.progress?.(phase); } catch { /* a listener's failure is never the boot's */ } } } : {}), ...(ask.lasting ? { lasting: true } : {}), still: alive,
        });
      } catch (error) {
        // Never by name alone (`removeUtility` checks this instance's label), and this one only: another may be mid-renewal.
        await this.deps.remove(pet).catch(() => {});
        throw alive() ? error : gone();
      }
      if (!alive()) throw gone();
    } catch (error) {
      if (booted) await booted.close().catch(() => {});
      this.release(pet, letGo);
      throw error;
    }
    return this.handOut(ask, pet, booted, letGo);
  }

  /** The VM booted for `ask`, its lifetime counted from now. */
  private handOut(ask: UtilityAsk, pet: string, booted: BootedUtility, letGo: () => void): UtilityVm {
    const timers = this.deps.timers ?? { set: (fn: () => void, ms: number) => { const timer = setTimeout(fn, ms); timer.unref?.(); return timer; }, clear: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>) };
    let closing: Promise<void> | undefined;
    const { promise: closed, resolve: markClosed } = Promise.withResolvers<{ ok: false; output: string }>();
    const close = (): Promise<void> => {
      closing ??= (async () => {
        timers.clear(lifetime);
        markClosed({ ok: false, output: "" });
        try { await booted.close(); } catch { /* removed by the next start's sweep (`removeUtilities`) */ }
        this.release(pet, letGo);
      })();
      return closing;
    };
    const lifetime = timers.set(() => {
      try { this.deps.log?.(`${ask.service} sign-in VM: closed after its ${UTILITY_LIFETIME_MS[ask.purpose] / 60_000} minutes`); } catch { /* the log's failure is never the close's */ }
      void close();
    }, UTILITY_LIFETIME_MS[ask.purpose]);
    return Object.freeze({
      exec: async (command: string[], stdin?: string, timeoutMs?: number) => {
        if (closing) return { ok: false, output: "" };
        return Promise.race([booted.exec(command, stdin, timeoutMs), closed]);
      },
      close,
    });
  }

  /** Lets VM `pet`'s place and subject go: its subject leaves with a reload scheduled now, never waited for (H1b). */
  private release(pet: string, letGo: () => void): void {
    letGo();
    if (!this.deps.subjects.delete(pet)) return;
    void this.deps.network().catch(() => {});
  }

  /** A place among `source`'s two, waiting in turn (`queued` told once when it must): resolves to its letting go. */
  private async place(source: string, queued: () => void): Promise<() => void> {
    let places = this.places.get(source);
    if (!places) { places = { held: 0, waiting: [] }; this.places.set(source, places); }
    const own = places;
    if (own.held < UTILITY_PER_SOURCE) own.held++;
    else {
      try { queued(); } catch { /* a listener's failure is never the start's */ }
      // Handed over by the one letting go: its place passes on without being freed first.
      await new Promise<void>((resolve) => { own.waiting.push(resolve); });
    }
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const next = own.waiting.shift();
      if (next) next();
      else if (--own.held === 0) this.places.delete(source);
    };
  }
}
