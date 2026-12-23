import { metricGap, metricSample, metricSnapshot, type DiskUse, type HostFree, type HostStorage, type MetricSample, type MetricSnapshot, type MetricsView } from "../core/metrics";
import type { FolderSize } from "../infra/host-storage";
import { GUEST_METRICS } from "../infra/guest-metrics";
import { MetricsStore } from "../infra/metrics-store";
import type { MonitoredPet } from "./pet-plane";
import { homeVolume } from "./homes";

export const METRICS_INTERVAL_MS = 60_000;
/** How often a running bot's home is measured on the host at most: walking a big home is slow, so its size is kept between. */
export const HOME_SIZE_INTERVAL_MS = 30 * 60_000;
/** A home that was too large to walk in time (`FOLDER_SIZE_TIMEOUT_MS`) is tried again only this long after. */
export const HOME_TOO_LARGE_RETRY_MS = 4 * 60 * 60_000;

/**
 * Reads a bot's storage on the host, never in its VM. `vm`, `homeFree` and `free` are a few `stat`s each, read every
 * minute for every bot, its VM running or not; `home` walks a folder, so it runs on its own, one walk at a time.
 */
export interface HostStorageReader {
  /** Its VM's disks and the tag its home is mounted with; null where they could not be read of that VM. */
  vm(pet: MonitoredPet): Promise<{ system: DiskUse | null; docker: DiskUse | null; homeTag: string | null } | null>;
  homeFree(volume: string): Promise<number | null>;
  /** `signal` aborts when monitoring stops: a walk in progress is given up. */
  home(volume: string, signal: AbortSignal): Promise<FolderSize>;
  free(): Promise<HostFree | null>;
  /** Why the runtime may not be asked anything now (its storage moved): no guest is probed then. */
  fenced?(): string | undefined;
  /**
   * Whether its VM is still the one looked up for it (`PetPlane.vmNow`: of this instance, launched for its placement,
   * unchanged since), and which boot it is in; null when it is not, or that cannot be told. Read from the host's files,
   * no runtime call. Asked before and after each probe: a probe's figures are published only of a VM that was the
   * placement's, the same one in the same boot, all along.
   */
  identity?(pet: MonitoredPet): Promise<{ vm: string; placement: string; boot: string } | null>;
}

/** A home's last size (null: never measured), when it was last tried, and when a walk last gave up as too large. */
interface HomeState { tried: number; size: HostStorage["home"]; tooLarge: number | null }

/**
 * Whose home a measurement is: its volume, of the agent placed under that name then. A name placed anew (a bot taking
 * a closed helper's) starts unmeasured rather than with its predecessor's size.
 */
const homeKey = (pet: MonitoredPet) => JSON.stringify([pet.volume, pet.placement]);

export class Monitoring {
  private previous = new Map<string, MetricSnapshot>();
  /** By home volume and placement (`homeKey`). */
  private homes = new Map<string, HomeState>();
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;
  /** The one home walk in flight, never awaited by a tick. */
  private walking?: Promise<void>;
  private stopped = false;
  private readonly stopping = new AbortController();
  /** When the regular ticks began (`start`). */
  private startedAt?: number;
  constructor(private readonly store: MetricsStore, private readonly states: () => Promise<MonitoredPet[]>,
    private readonly probe: (house: string, pet: string, command: string[]) => Promise<{ ok: boolean; output: string; frozen?: true }>,
    private readonly now: () => number = Date.now, private readonly storage?: HostStorageReader) {}
  start() {
    if (this.timer || this.stopped) return;
    this.startedAt = this.now();
    void this.tick();
    this.timer = setInterval(() => { void this.tick(); }, METRICS_INTERVAL_MS);
    this.timer.unref();
  }
  tick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.pending) return this.pending;
    this.pending = this.collect().catch(() => { this.previous.clear(); }).finally(() => { this.pending = undefined; });
    return this.pending;
  }
  /**
   * A deleted bot: its samples and what is kept between ticks go (after a tick under way, which could write one more),
   * so a bot made again under its name starts unmeasured, with no history.
   */
  async forgetBot(house: string, pet: string): Promise<void> {
    await this.pending?.catch(() => {});
    this.previous.delete(`${house}/${pet}`);
    for (const key of this.homes.keys()) if ((JSON.parse(key) as unknown[])[0] === homeVolume(house, pet)) this.homes.delete(key);
    this.store.forget(house, pet);
  }
  /** When the next regular sample is due (epoch ms). Read only: it makes none. */
  nextSampleAt(): number {
    const now = this.now(), from = this.startedAt ?? now;
    return from + Math.max(1, Math.ceil((now - from) / METRICS_INTERVAL_MS)) * METRICS_INTERVAL_MS;
  }
  /** Resolves once no tick and no home walk is running. */
  async idle(): Promise<void> {
    await this.pending;
    await this.walking;
  }
  private async collect() {
    const at = this.now();
    this.store.prune(at);
    const states = await this.states();
    const present = new Set(states.map(pet => `${pet.house}/${pet.pet}`));
    for (const key of this.previous.keys()) if (!present.has(key)) this.previous.delete(key);
    const homes = new Set(states.flatMap(pet => pet.volume ? [homeKey(pet)] : []));
    for (const key of this.homes.keys()) if (!homes.has(key)) this.homes.delete(key);
    // The host's side first, for every bot: what it takes on the host does not depend on its VM answering.
    const host = new Map<string, { storage: HostStorage; homeTag: string | null }>();
    if (this.storage) {
      const free = await this.storage.free().catch(() => null);
      for (const pet of states) {
        if (this.stopped) return;
        const vm = pet.vm && pet.disk ? await this.storage.vm(pet).catch(() => null) : null;
        const homeFree = pet.volume ? await this.storage.homeFree(pet.volume).catch(() => null) : null;
        const home = pet.volume ? this.homes.get(homeKey(pet)) : undefined;
        host.set(`${pet.house}/${pet.pet}`, { homeTag: vm?.homeTag ?? null, storage: { home: home?.size ?? null,
          homeTooLarge: home?.tooLarge != null && home.tooLarge > (home.size?.at ?? -Infinity) ? home.tooLarge : null,
          homeFree, root: pet.root ?? (vm?.system ? "disk" : null), system: vm?.system ?? null, docker: vm?.docker ?? null, free } });
      }
    }
    // The runtime fenced off (its storage moved): no guest is probed, each sample says why.
    const fence = this.storage?.fenced?.();
    // Each sample says whom, and which VM, it was taken of: a name placed anew or a VM made again does not inherit it.
    const put = (pet: MonitoredPet, sample: MetricSample, vm = pet.vm ?? null) => this.store.put(pet.house, pet.pet, { ...sample, placement: pet.placement, vm });
    // A VM that is not, or no longer, this placement's: its home's and the host's figures only, never its VM's.
    const notItsVm = (pet: MonitoredPet, storage: HostStorage | undefined) => {
      this.previous.delete(`${pet.house}/${pet.pet}`);
      put(pet, metricGap(at, "unavailable", storage && { ...storage, system: null, docker: null, root: null }), null);
    };
    const identity = this.storage?.identity?.bind(this.storage);
    type Whose = { vm: string; placement: string; boot: string } | null;
    const its = (pet: MonitoredPet, whose: Whose, before?: Whose) => !!whose && whose.placement === pet.placement && whose.vm === pet.vm && (before === undefined || (!!before && whose.boot === before.boot));
    // Sequential bounded probes avoid spawning a burst of guest processes for a large house.
    for (const pet of states) {
      if (this.stopped) return;
      const key = `${pet.house}/${pet.pet}`, figures = host.get(key);
      if (fence && pet.state !== "disabled") {
        this.previous.delete(key);
        put(pet, metricGap(at, "unavailable", figures?.storage, fence));
        continue;
      }
      if (pet.state !== "running") {
        this.previous.delete(key);
        put(pet, metricGap(at, pet.state === "unavailable" ? "unavailable" : "stopped", figures?.storage));
        continue;
      }
      // The probe goes by name: what answers is whatever VM has it then. Whose it is is checked before and after.
      const whose = identity ? await identity(pet).catch(() => null) : undefined;
      if (whose !== undefined && !its(pet, whose)) { notItsVm(pet, figures?.storage); continue; }
      try {
        const args = pet.home ? [pet.home, ...(figures?.homeTag ? [figures.homeTag] : [])] : [];
        const result = await this.probe(pet.house, pet.pet, ["python3", "-c", GUEST_METRICS, ...args]);
        // Frozen for a backup: no sample now, and no gap said as unavailable (the next tick samples it).
        if (result.frozen) continue;
        if (!result.ok || result.output.length > 128 * 1024) throw new Error("metrics unavailable");
        const snapshot = metricSnapshot.parse(JSON.parse(result.output));
        if (!snapshot.cpus.some(cpu => cpu.id === "cpu")) throw new Error("missing CPU counters");
        if (identity && !its(pet, await identity(pet).catch(() => null), whose ?? null)) { notItsVm(pet, figures?.storage); continue; }
        // With the boot it was taken in (as the host records it): what is left of the home's allowance holds for that boot only.
        put(pet, { ...metricSample(at, snapshot, this.previous.get(key), figures?.storage), ...(whose ? { boot: whose.boot } : {}) });
        this.previous.set(key, snapshot);
      } catch {
        this.previous.delete(key);
        put(pet, metricGap(at, "unavailable", figures?.storage));
      }
    }
    this.walkHome(states, at);
  }
  /**
   * Starts the walk of the home that is due and was tried longest ago, unless one is running: never awaited by a tick.
   * Due: one never measured; a running bot's, every `HOME_SIZE_INTERVAL_MS`; one too large, every
   * `HOME_TOO_LARGE_RETRY_MS` (a stopped bot's home does not change).
   */
  private walkHome(states: MonitoredPet[], at: number) {
    if (!this.storage || this.walking || this.stopped) return;
    const tried = (pet: MonitoredPet) => this.homes.get(homeKey(pet))?.tried ?? -Infinity;
    const due = states.filter(pet => {
      if (!pet.volume) return false;
      const home = this.homes.get(homeKey(pet));
      if (!home) return true;
      if (home.tooLarge !== null) return at - home.tried >= HOME_TOO_LARGE_RETRY_MS;
      return pet.state === "running" && at - home.tried >= HOME_SIZE_INTERVAL_MS;
    }).sort((a, b) => tried(a) - tried(b))[0];
    if (!due) return;
    const volume = due.volume!, key = homeKey(due), storage = this.storage;
    this.walking = (async () => {
      const result = await storage.home(volume, this.stopping.signal).catch(() => null);
      if (this.stopping.signal.aborted) return;
      const previous = this.homes.get(key), finished = this.now();
      // One not measured now keeps the last size, which says when it was measured.
      this.homes.set(key, result && "tooLarge" in result ? { tried: at, size: previous?.size ?? null, tooLarge: finished }
        : result ? { tried: at, size: { ...result, at: finished }, tooLarge: null }
          : { tried: at, size: previous?.size ?? null, tooLarge: previous?.tooLarge ?? null });
    })().finally(() => { this.walking = undefined; });
  }
  latest(house: string, pet: string) {
    const sample = this.store.latest(house, pet);
    return sample && this.now() - sample.at <= METRICS_INTERVAL_MS * 2 ? sample : null;
  }
  /** A pet's last sample, however old: whose and how late it is is the caller's to check. */
  last(house: string, pet: string) {
    return this.store.latest(house, pet);
  }
  history(house: string, pet: string, range: "1h" | "24h" | "7d"): MetricsView {
    const to = this.now(), from = to - { "1h": 3_600_000, "24h": 86_400_000, "7d": 604_800_000 }[range];
    return { from, to, interval: METRICS_INTERVAL_MS, samples: this.store.history(house, pet, from, to) };
  }
  async stop() {
    this.stopped = true;
    this.stopping.abort();
    if (this.timer) clearInterval(this.timer);
    await this.idle();
    this.store.close();
  }
}
