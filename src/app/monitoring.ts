import { metricGap, metricSample, metricSnapshot, type DiskUse, type HostFree, type HostStorage, type MetricSnapshot, type MetricsView } from "../core/metrics";
import type { FolderSize } from "../infra/host-storage";
import { GUEST_METRICS } from "../infra/guest-metrics";
import { MetricsStore } from "../infra/metrics-store";
import type { MonitoredPet } from "./pet-plane";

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
}

/** A home's last size (null: never measured), when it was last tried, and when a walk last gave up as too large. */
interface HomeState { tried: number; size: HostStorage["home"]; tooLarge: number | null }

export class Monitoring {
  private previous = new Map<string, MetricSnapshot>();
  /** By home volume. */
  private homes = new Map<string, HomeState>();
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;
  /** The one home walk in flight, never awaited by a tick. */
  private walking?: Promise<void>;
  private stopped = false;
  private readonly stopping = new AbortController();
  constructor(private readonly store: MetricsStore, private readonly states: () => Promise<MonitoredPet[]>,
    private readonly probe: (house: string, pet: string, command: string[]) => Promise<{ ok: boolean; output: string }>,
    private readonly now: () => number = Date.now, private readonly storage?: HostStorageReader) {}
  start() {
    if (this.timer || this.stopped) return;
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
    const volumes = new Set(states.flatMap(pet => pet.volume ? [pet.volume] : []));
    for (const volume of this.homes.keys()) if (!volumes.has(volume)) this.homes.delete(volume);
    // The host's side first, for every bot: what it takes on the host does not depend on its VM answering.
    const host = new Map<string, { storage: HostStorage; homeTag: string | null }>();
    if (this.storage) {
      const free = await this.storage.free().catch(() => null);
      for (const pet of states) {
        if (this.stopped) return;
        const vm = pet.vm && pet.disk ? await this.storage.vm(pet).catch(() => null) : null;
        const homeFree = pet.volume ? await this.storage.homeFree(pet.volume).catch(() => null) : null;
        const home = pet.volume ? this.homes.get(pet.volume) : undefined;
        host.set(`${pet.house}/${pet.pet}`, { homeTag: vm?.homeTag ?? null, storage: { home: home?.size ?? null,
          homeTooLarge: home?.tooLarge != null && home.tooLarge > (home.size?.at ?? -Infinity) ? home.tooLarge : null,
          homeFree, root: pet.root ?? (vm?.system ? "disk" : null), system: vm?.system ?? null, docker: vm?.docker ?? null, free } });
      }
    }
    // The runtime fenced off (its storage moved): no guest is probed, each sample says why.
    const fence = this.storage?.fenced?.();
    // Sequential bounded probes avoid spawning a burst of guest processes for a large house.
    for (const pet of states) {
      if (this.stopped) return;
      const key = `${pet.house}/${pet.pet}`, figures = host.get(key);
      if (fence && pet.state !== "disabled") {
        this.previous.delete(key);
        this.store.put(pet.house, pet.pet, metricGap(at, "unavailable", figures?.storage, fence));
        continue;
      }
      if (pet.state !== "running") {
        this.previous.delete(key);
        this.store.put(pet.house, pet.pet, metricGap(at, pet.state === "unavailable" ? "unavailable" : "stopped", figures?.storage));
        continue;
      }
      try {
        const args = pet.home ? [pet.home, ...(figures?.homeTag ? [figures.homeTag] : [])] : [];
        const result = await this.probe(pet.house, pet.pet, ["python3", "-c", GUEST_METRICS, ...args]);
        if (!result.ok || result.output.length > 128 * 1024) throw new Error("metrics unavailable");
        const snapshot = metricSnapshot.parse(JSON.parse(result.output));
        if (!snapshot.cpus.some(cpu => cpu.id === "cpu")) throw new Error("missing CPU counters");
        this.store.put(pet.house, pet.pet, metricSample(at, snapshot, this.previous.get(key), figures?.storage));
        this.previous.set(key, snapshot);
      } catch {
        this.previous.delete(key);
        this.store.put(pet.house, pet.pet, metricGap(at, "unavailable", figures?.storage));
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
    const tried = (pet: MonitoredPet) => this.homes.get(pet.volume!)?.tried ?? -Infinity;
    const due = states.filter(pet => {
      if (!pet.volume) return false;
      const home = this.homes.get(pet.volume);
      if (!home) return true;
      if (home.tooLarge !== null) return at - home.tried >= HOME_TOO_LARGE_RETRY_MS;
      return pet.state === "running" && at - home.tried >= HOME_SIZE_INTERVAL_MS;
    }).sort((a, b) => tried(a) - tried(b))[0];
    if (!due) return;
    const volume = due.volume!, storage = this.storage;
    this.walking = (async () => {
      const result = await storage.home(volume, this.stopping.signal).catch(() => null);
      if (this.stopping.signal.aborted) return;
      const previous = this.homes.get(volume), finished = this.now();
      // One not measured now keeps the last size, which says when it was measured.
      this.homes.set(volume, result && "tooLarge" in result ? { tried: at, size: previous?.size ?? null, tooLarge: finished }
        : result ? { tried: at, size: { ...result, at: finished }, tooLarge: null }
          : { tried: at, size: previous?.size ?? null, tooLarge: previous?.tooLarge ?? null });
    })().finally(() => { this.walking = undefined; });
  }
  latest(house: string, pet: string) {
    const sample = this.store.latest(house, pet);
    return sample && this.now() - sample.at <= METRICS_INTERVAL_MS * 2 ? sample : null;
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
