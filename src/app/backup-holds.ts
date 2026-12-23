import { realpathSync } from "node:fs";
import { sep } from "node:path";
import { HouseholdError } from "../core/errors";
import { petContainer } from "../core/names";
import type { FreezeState } from "../infra/freezes";
import type { MountedShare } from "../infra/microsandbox-runtime";
import type { ContainerInfo, ContainerRuntime } from "../infra/runtime";
import type { Freezer } from "./backup-guard";
import { lineageOf, ownerOf } from "./pet-plane";

/*
 * While a backup copies a target (a bot's home, a workspace's shared skills), nothing writes into it (design F5 §5):
 * every VM whose mounts write it is frozen (msb pause, recorded first), the daemon's own writes into it wait on its lock,
 * and no VM that would write it starts, stops or is remade. Who writes is found structurally, by what is mounted, never
 * by role. Nothing on the reload queue ever waits for a hold: a step that would touch a held target lapses, and the
 * reload after the hold takes it up.
 */

export type HoldTarget = { kind: "home"; house: string; name: string } | { kind: "skills"; house: string };

/** An agent as a hold knows it: its workspace and name, the bot whose home it works in (a sideworker's), whether it is a scout. */
export interface HeldAgent { house: string; pet: string; parent?: string; scout?: boolean }

export interface BackupHoldsDeps {
  /** This Household's instance (`instanceId`): a writer VM of another's refuses a hold. */
  instance: string;
  /** The host folder of `target` (its home under the homes' folder, its workspace's skills). */
  folder(target: HoldTarget): string;
  /** The agents placed now (bots, sideworkers, scouts): who would write a target by their mounts. */
  agents(): readonly HeldAgent[];
  /** The sideworker `pet`'s bot, if it is one (a spawn that is not placed yet). */
  parentOf?(house: string, pet: string): string | undefined;
  /** The target's lock (the daemon's writes into it run under it): taken within `timeoutMs`, else refused. */
  lock?(target: HoldTarget, timeoutMs: number, signal?: AbortSignal): Promise<() => void>;
  /** The VMs' lifecycle calls (PetPlane): idle, and the epoch to compare after. */
  lifecycle?: { idle(vm: string): boolean; epoch(vm: string): number | undefined };
  /** The freeze predicate the runtime runs its commands by (infra/freezes.ts). */
  freezes?: FreezeState;
  /** What is typed into a bot (`Delivery.pauseForBackup`). */
  delivery?: { pauseForBackup(house: string, pet: string, timeoutMs?: number): { settled: Promise<void>; end(): void } };
  runtime: Pick<ContainerRuntime, "container">;
  /** The host folders each VM mounts, by msb's records (`MicrosandboxRuntime.mountedShares`), each with its VM. */
  mounts(): { shares: readonly MountedShare[]; unknown?: string };
  /** Pauses and resumes, each recorded first (app/backup-guard.ts). */
  freezer: Pick<Freezer, "freeze" | "thaw">;
  /** A reload, after a hold: what lapsed meanwhile is taken up. */
  askReload?(): void;
  log(line: string): void;
  /** How long each wait may take before the hold refuses (tests make them short). */
  waits?: { lockMs?: number; drainMs?: number; settleMs?: number; retryMs?: number; resumeRetryMs?: number };
}

const keyOf = (target: HoldTarget) => (target.kind === "home" ? `home:${target.house}/${target.name}` : `skills:${target.house}`);
/** A target as the owner is told of it. */
export const targetWords = (target: HoldTarget) => (target.kind === "home" ? `${target.house}/${target.name}'s home` : `workspace ${target.house}'s shared skills`);

/** Whether `agent`'s mounts write `target`: its own home, its bot's (a sideworker's), its workspace's skills; a scout's none. */
export function writes(agent: HeldAgent, target: HoldTarget): boolean {
  if (agent.scout || agent.house !== target.house) return false;
  return target.kind === "skills" || agent.pet === target.name || agent.parent === target.name;
}

/** Whether host folders `a` and `b` overlap: one is the other, or holds it. */
const overlaps = (a: string, b: string) => a === b || b.startsWith(`${a}${sep}`) || a.startsWith(`${b}${sep}`);

/** A path resolved through links where it can be (a missing one as it is): how msb's records name mounted folders. */
function resolved(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

interface Hold {
  target: HoldTarget;
  since: number;
  /** The VMs it froze, each with its lineage, to resume and to check. */
  frozen: { vm: string; lineage: string }[];
  /** Delivery pauses by bot, ended as each is resumed. */
  pauses: Map<string, { settled: Promise<void>; end(): void }>;
  /** Something lapsed for it while it was held (a launch, a lifecycle call, a spawn, a deletion): a reload follows. */
  lapsed: boolean;
}

export class BackupHolds {
  private readonly held = new Map<string, Hold>();
  /** VMs whose resume failed: kept frozen, their delivery paused, until a retry resumes them. */
  private readonly stuck = new Map<string, { pause?: { end(): void }; timer: ReturnType<typeof setInterval> }>();

  constructor(private readonly deps: BackupHoldsDeps) {}

  private targets(): HoldTarget[] { return [...this.held.values()].map((hold) => hold.target); }

  /** `blocked`, noted: what a hold made lapse is taken up by the reload after it (and none follows a hold with none). */
  private lapse(blocked: boolean): boolean {
    if (blocked) for (const hold of this.held.values()) hold.lapsed = true;
    return blocked;
  }

  /** Whether a hold blocks agent `pet` of `house` (its mounts write a held target): its launch, stop and spawn lapse. */
  blocksAgent(house: string, pet: string): boolean {
    const known = this.deps.agents().find((agent) => agent.house === house && agent.pet === pet);
    const parent = known?.parent ?? this.deps.parentOf?.(house, pet);
    const agent: HeldAgent = { house, pet, ...(parent ? { parent } : {}), ...(known?.scout ? { scout: true } : {}) };
    return this.lapse(this.targets().some((target) => writes(agent, target)));
  }

  /** Whether a sideworker of bot `parent` spawned now would write a held target (its bot's home, its workspace's skills). */
  blocksSpawn(house: string, parent: string): boolean {
    return this.lapse(this.targets().some((target) => writes({ house, pet: "\0", parent }, target)));
  }

  /** Whether VM `vm` (an agent's, by its name) is held: a target it writes is held, it is frozen, or its resume failed. */
  blocksVm(vm: string): boolean {
    if (this.stuck.has(vm) || [...this.held.values()].some((hold) => hold.frozen.some((each) => each.vm === vm))) return this.lapse(true);
    const named = /^household\.([^.]+)\.([^.]+)$/.exec(vm);
    return !!named && this.blocksAgent(named[1]!, named[2]!);
  }

  /** Whether a home is held: a deletion of it, or of a sideworker's home in it, lapses until the reload after. */
  blocksHome(house: string, name: string): boolean {
    return this.lapse(this.targets().some((target) => target.kind === "home" && target.house === house && target.name === name));
  }

  /** What `house status` says: each target held now, since when; each VM whose resume failed. */
  status(): string[] {
    return [
      ...[...this.held.values()].map((hold) => `backup: ${targetWords(hold.target)} is being copied (since ${new Date(hold.since).toISOString()}${hold.frozen.length ? `; paused: ${hold.frozen.map(({ vm }) => vm).join(", ")}` : ""})`),
      ...[...this.stuck.keys()].map((vm) => `backup: ${vm} could not be resumed after its copy; Household keeps trying (or: msb resume ${vm})`),
    ];
  }

  /**
   * Holds `target` while `work` copies its folder (given it): marked at once (what would write it lapses from now on),
   * its lock taken, what runs on its writers' VMs drained, what is typed to them settled, each writer VM found by its
   * mounts and frozen, the copy made, then checked: every VM frozen still paused and the same, every other writer
   * stopped, no lifecycle call made meanwhile. Else the copy is refused. Every wait is bounded; `signal` aborts them.
   */
  async hold<T>(target: HoldTarget, work: (folder: string, frozen: readonly string[]) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const key = keyOf(target);
    if (this.held.has(key)) throw new HouseholdError(`${targetWords(target)} is being copied already`);
    // 1. Marked as it is asked, before any wait: what would write it lapses from now on (nothing waits on it).
    const hold: Hold = { target, since: Date.now(), frozen: [], pauses: new Map(), lapsed: false };
    this.held.set(key, hold);
    let unlock: (() => void) | undefined;
    try {
      const waits = this.deps.waits ?? {};
      // 2. Its lock: the daemon's own writes into it wait, bounded.
      if (this.deps.lock) unlock = await this.deps.lock(target, waits.lockMs ?? 60_000, signal);
      const planned = this.deps.agents().filter((agent) => writes(agent, target));
      const plannedVms = planned.map((agent) => petContainer(agent.house, agent.pet));
      // 3. Delivery paused first (nothing more is typed to its writers), what is being typed settled.
      if (this.deps.delivery) {
        for (const agent of planned) hold.pauses.set(`${agent.house}/${agent.pet}`, this.deps.delivery.pauseForBackup(agent.house, agent.pet, waits.settleMs ?? 30_000));
        await Promise.all([...hold.pauses.values()].map((pause) => pause.settled));
      }
      // 4. Drained: no lifecycle call in flight for its writers' VMs, no command running in them.
      await this.drain(plannedVms, waits.drainMs ?? 60_000, signal);
      const epochs = new Map(plannedVms.map((vm) => [vm, this.deps.lifecycle?.epoch(vm)]));
      signal?.throwIfAborted();
      // 5. Its writers, by what is mounted.
      const folder = resolved(this.deps.folder(target));
      const writers = await this.writers(folder, waits.retryMs ?? 1_000, signal);
      // 6. Each running one frozen, recorded first; one paused already is someone else's to resume.
      for (const { vm, info } of writers) {
        if (info.state !== "running") continue;
        this.deps.freezes?.freeze(vm);
        hold.frozen.push({ vm, lineage: lineageOf(info) });
        await this.deps.freezer.freeze(vm, info);
      }
      // 7. The copy.
      const result = await work(folder, hold.frozen.map(({ vm }) => vm));
      // 8. Checked: nothing began writing it meanwhile.
      await this.recheck(target, folder, hold, plannedVms, epochs);
      return result;
    } finally {
      // 9. Resumed, let go, and what lapsed taken up.
      await this.release(key, hold, unlock);
    }
  }

  private async drain(vms: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.deps.lifecycle && vms.some((vm) => !this.deps.lifecycle!.idle(vm))) {
      if (Date.now() > deadline) throw new HouseholdError("a bot that writes it is being started, stopped or prepared, and did not finish in time: run the export again in a moment");
      signal?.throwIfAborted();
      await Bun.sleep(20);
    }
    if (this.deps.freezes) {
      try { await this.deps.freezes.drained(vms, Math.max(0, deadline - Date.now()), signal); }
      catch { throw new HouseholdError("commands running in a bot that writes it did not finish in time: run the export again in a moment"); }
    }
  }

  /** The VMs whose mounts write `folder`, each as just read: refused for one that cannot be read, another's, or between states. */
  private async writers(folder: string, retryMs: number, signal?: AbortSignal): Promise<{ vm: string; info: ContainerInfo }[]> {
    const mounts = this.deps.mounts();
    if (mounts.unknown) throw new HouseholdError(`which bots write it is not known: ${mounts.unknown}`);
    const vms = [...new Set(mounts.shares.filter((share) => !share.readOnly && share.vm && overlaps(resolved(share.path), folder)).map((share) => share.vm!))];
    const found: { vm: string; info: ContainerInfo }[] = [];
    for (const vm of vms) {
      let info: ContainerInfo | undefined;
      for (let attempt = 0; ; attempt++) {
        info = await this.deps.runtime.container(vm);
        if (!info || !["starting", "stopping"].includes(info.state) || attempt >= 3) break;
        signal?.throwIfAborted();
        await Bun.sleep(retryMs);
      }
      if (!info) continue; // gone
      if (ownerOf(info) !== this.deps.instance) throw new HouseholdError(`${vm} writes it and is not this Household's: not copied`);
      if (["starting", "stopping", "unknown"].includes(info.state)) throw new HouseholdError(`${vm}, which writes it, is ${info.state}: run the export again in a moment`);
      found.push({ vm, info });
    }
    return found;
  }

  private async recheck(target: HoldTarget, folder: string, hold: Hold, plannedVms: readonly string[], epochs: ReadonlyMap<string, number | undefined>): Promise<void> {
    const changed = (vm: string) => new HouseholdError(`${vm} began using ${targetWords(target)} while it was copied: the copy is not kept; run the export again`);
    for (const { vm, lineage } of hold.frozen) {
      const info = await this.deps.runtime.container(vm);
      if (!info || info.state !== "paused" || lineageOf(info) !== lineage) throw changed(vm);
    }
    const mounts = this.deps.mounts();
    if (mounts.unknown) throw new HouseholdError(`which bots write it is not known: ${mounts.unknown}`);
    for (const share of mounts.shares) {
      if (share.readOnly || !share.vm || !overlaps(resolved(share.path), folder) || hold.frozen.some((each) => each.vm === share.vm)) continue;
      const info = await this.deps.runtime.container(share.vm);
      if (info && info.state !== "stopped" && info.state !== "paused") throw changed(share.vm);
    }
    for (const vm of plannedVms) if (this.deps.lifecycle && this.deps.lifecycle.epoch(vm) !== epochs.get(vm)) throw changed(vm);
  }

  private async release(key: string, hold: Hold, unlock: (() => void) | undefined): Promise<void> {
    for (const { vm } of hold.frozen) {
      const bot = /^household\.([^.]+)\.([^.]+)$/.exec(vm);
      const pause = bot ? hold.pauses.get(`${bot[1]}/${bot[2]}`) : undefined;
      if (bot) hold.pauses.delete(`${bot[1]}/${bot[2]}`);
      try {
        await this.deps.freezer.thaw(vm);
        this.deps.freezes?.thaw(vm);
        pause?.end();
      } catch {
        // Kept frozen, its delivery paused, until a retry resumes it.
        this.deps.log(`${vm}: could not be resumed after its copy; Household keeps trying (house doctor)`);
        this.retry(vm, pause);
      }
    }
    for (const pause of hold.pauses.values()) pause.end();
    this.held.delete(key);
    unlock?.();
    // A reload only for what lapsed meanwhile (an export of many homes asks none when nothing did).
    if (hold.lapsed) this.deps.askReload?.();
  }

  private retry(vm: string, pause: { end(): void } | undefined): void {
    const timer = setInterval(() => {
      void this.deps.freezer.thaw(vm).then(() => {
        clearInterval(timer);
        this.stuck.delete(vm);
        this.deps.freezes?.thaw(vm);
        pause?.end();
        this.deps.log(`${vm}: resumed after its copy`);
        this.deps.askReload?.();
      }, () => {});
    }, this.deps.waits?.resumeRetryMs ?? 10_000);
    timer.unref?.();
    this.stuck.set(vm, { ...(pause ? { pause } : {}), timer });
  }

  /** Stops the retries (a daemon's stop); what is stuck stays recorded for the next start. */
  stop(): void {
    for (const { timer } of this.stuck.values()) clearInterval(timer);
  }
}
