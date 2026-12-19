import { z } from "zod";

const counter = z.number().finite().nonnegative();
const disk = z.object({ total: counter, used: counter, available: counter });
/** A guest service: whether it answers now; null in an image without it. */
const health = z.enum(["up", "down"]).nullable();
export const metricSnapshot = z.object({
  boot: z.string().uuid(),
  cpus: z.array(z.object({ id: z.string().regex(/^cpu\d*$/), total: counter, idle: counter })).min(2).max(257),
  memory: z.object({ total: counter.positive(), available: counter }),
  load: z.array(counter).length(3),
  /**
   * The VM's fixed-size disks as it sees them, both ext4 of a size set when they were made: `system` the writable
   * layer of its root (`/`, over the image), `docker` its Docker disk. Their used of total is a real limit.
   */
  disks: z.object({ system: disk.nullable(), docker: disk.nullable() }),
  /**
   * msb's estimate of what is left of the home's allowance until the VM's next start: the home is a host folder with no
   * size of its own, but microsandbox lets it grow only so much per boot. msb counts the growth lazily and recounts only
   * near the limit, so it can be off, mostly low after deletes: an estimate, no bound. Null where no mount tag is on
   * record, the mount serving the home is not that share, or it did not answer in time; absent from older probes.
   */
  home: z.object({ left: counter }).nullable().optional(),
  /**
   * What holds what is written to the VM's root: a disk, or its memory (a tmpfs root, or an overlay over one); null
   * when the VM cannot tell; absent from older probes.
   */
  root: z.enum(["disk", "memory"]).nullable().optional(),
  /** Docker and the guest proxy its pulls and builds go out through. */
  services: z.object({ docker: health, proxy: health }),
});
export type MetricSnapshot = z.infer<typeof metricSnapshot>;

/** What a host volume holds of Household's: the bots' homes, their system disks, their Docker disks. */
export type StoragePlace = "homes" | "system" | "docker";
/** Free space on the host, one entry per volume holding homes or disks, with what each holds. */
export type HostFree = { free: number; holds: StoragePlace[] }[];
/** A disk image on the host: what it takes there (sparse: what was written to it) and the size of the disk it holds. */
export interface DiskUse { bytes: number; size: number | null }
/**
 * A bot's storage as the host sees it (bytes actually taken on the host's disk), never from inside its VM, read also
 * while its VM is stopped. Each null when it could not be read.
 */
export interface HostStorage {
  /**
   * Its home folder's size at its last measurement (walking it is slow: at most once every `HOME_SIZE_INTERVAL_MS`),
   * with when; `partial` when some of it could not be read (then it is at least that). Null until it is measured.
   */
  home: { bytes: number; partial: boolean; at: number } | null;
  /** When the last walk of its home was given up as too large to measure in time, if that is newer than `home`. */
  homeTooLarge?: number | null;
  /** Free space on the volume that holds its home. */
  homeFree?: number | null;
  /**
   * What holds its root, as the host knows it: the configuration its VM runs with (a tmpfs upper: memory; msb's managed
   * upper or a disk image: disk), else its root's disk image found on the host. Null when neither tells.
   */
  root?: "disk" | "memory" | null;
  /** Its root's writable layer: the image files of its layers, and the root's size. */
  system: DiskUse | null;
  /** Its Docker disk's image, and that disk's size. */
  docker: DiskUse | null;
  free: HostFree | null;
}
export interface MetricSample {
  at: number;
  status: "ok" | "unavailable" | "stopped";
  cpu: number | null;
  cores: { id: string; usage: number | null }[];
  memory: { total: number; available: number; used: number } | null;
  load: number[] | null;
  disks: MetricSnapshot["disks"] | null;
  /** Absent from samples taken before it was measured. */
  services?: MetricSnapshot["services"] | null;
  /** Why there is no measurement, when Household knows (`unavailable` only). */
  reason?: string;
  /** What holds the VM's root (`MetricSnapshot.root`); absent from older samples. */
  root?: "disk" | "memory" | null;
  /** The home's allowance left until the VM's next start (`MetricSnapshot.home`); absent from older samples. */
  home?: { left: number } | null;
  /** Measured on the host; absent from older samples and where the runtime cannot tell. */
  storage?: HostStorage | null;
}
export interface MetricsView { from: number; to: number; interval: number; samples: MetricSample[] }

/** Linux guest time is already included in user/nice; do not count it twice. */
export function metricSample(at: number, current: MetricSnapshot, previous?: MetricSnapshot, storage?: HostStorage | null): MetricSample {
  const usage = (cpu: MetricSnapshot["cpus"][number]) => {
    const old = previous?.boot === current.boot ? previous.cpus.find(item => item.id === cpu.id) : undefined;
    if (!old) return null;
    const total = cpu.total - old.total, idle = cpu.idle - old.idle;
    // iowait can decrease; invalid deltas and VM resets are gaps, never negative CPU.
    if (total <= 0 || idle < 0 || idle > total) return null;
    return Math.round((total - idle) / total * 10_000) / 100;
  };
  const available = Math.min(current.memory.total, current.memory.available);
  return { at, status: "ok", cpu: usage(current.cpus.find(cpu => cpu.id === "cpu")!),
    cores: current.cpus.filter(cpu => cpu.id !== "cpu").map(cpu => ({ id: cpu.id, usage: usage(cpu) })),
    memory: { total: current.memory.total, available, used: current.memory.total - available }, load: current.load, disks: current.disks, services: current.services,
    home: current.home ?? null, root: current.root ?? null, ...(storage === undefined ? {} : { storage }) };
}
export function metricGap(at: number, status: "unavailable" | "stopped", storage?: HostStorage | null, reason?: string): MetricSample {
  return { at, status, cpu: null, cores: [], memory: null, load: null, disks: null, services: null, home: null, ...(storage === undefined ? {} : { storage }), ...(reason ? { reason } : {}) };
}

/**
 * About how much more a bot's home can take before its VM's next start: msb's estimate of its allowance left (it runs
 * low after deletes, and is no bound either way), capped by what the volume holding the home has free when that is
 * known. Null when the allowance is not known.
 */
export function homeRoom(sample: Pick<MetricSample, "home" | "storage">): number | null {
  const left = sample.home?.left ?? null, free = sample.storage?.homeFree ?? null;
  return left === null ? null : free === null ? left : Math.min(left, free);
}

/**
 * What holds a bot's system (its VM's root): what the host knows (its VM's configuration, its root's disk image), else
 * the VM's own hint (msb hides the upper from the guest, so it rarely can tell); null when neither tells. Only a disk
 * is shown as one.
 */
export function systemBacking(sample: Pick<MetricSample, "root" | "storage">): "disk" | "memory" | null {
  return sample.storage?.root ?? sample.root ?? (sample.storage?.system ? "disk" : null);
}

/** The words for `homeRoom`: an estimate, never a promise. */
export const homeRoomText = (room: number) => `about ${formatBytes(room)} more until its next restart (estimate)`;

/** Free space on the host as words, one part per volume: «100.00 GiB free for homes, system disks and Docker disks». */
export function hostFreeText(free: HostFree): string {
  const words = { homes: "homes", system: "system disks", docker: "Docker disks" };
  const list = (items: string[]) => items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0] ?? "";
  return free.map((each, index) => `${formatBytes(each.free)}${index ? "" : " free"} for ${list(each.holds.map((place) => words[place]))}`).join("; ");
}

/** «1.24 GiB», «312 MiB», «4 KiB», «512 B»; «—» for no measurement. */
export function formatBytes(value: number | null | undefined): string {
  if (value == null) return "—";
  const power = value >= 1024 ** 3 ? 3 : value >= 1024 ** 2 ? 2 : value >= 1024 ? 1 : 0;
  return `${(value / 1024 ** power).toFixed(power === 3 ? 2 : 0)} ${["B", "KiB", "MiB", "GiB"][power]}`;
}

/** How long ago `at` was, roughly: «just now», «12 min ago», «3 h ago», «2 days ago». */
export function ago(at: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} days ago`;
}
