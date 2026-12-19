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
  /**
   * Whom it was taken of: the placement of the agent under that name then (`placementOf`), and which incarnation of
   * its VM (its folder's identity; null when there was none of this instance). A name can be placed anew (a bot taking
   * a closed helper's) and a VM made again: a sample is the agent's only while both still match. Absent from older
   * samples.
   */
  placement?: string;
  vm?: string | null;
  /** The boot of its VM it was taken in, as the runtime records it on the host: the home's allowance left holds for that boot only. */
  boot?: string;
  /**
   * Set on a current sample whose room left in the home (`home`, then null) is not known now (`currentRoom`):
   * `restarted` when it was measured in another boot than the VM's current one, `unverified` when either boot cannot
   * be told.
   */
  roomStale?: "restarted" | "unverified";
}
export interface MetricsView { from: number; to: number; interval: number; samples: MetricSample[] }

/**
 * Whether `sample` is of the agent placed under its name now (`placement`, `placementOf`): one taken of an agent that
 * had the name before (a closed helper's, a bot's that was removed), or one from before samples were bound, is not.
 */
export const sampleOfPlacement = (sample: MetricSample, placement: string) => sample.placement === placement;

/**
 * The samples the owner sees as the agent placed under a name now (`placement`), in time order: its own, and the
 * unbound ones from before samples were bound (older than the first bound sample of the name), so an upgrade keeps its
 * charts. A bot never gets an unbound sample of itself (`disk_status` asks `sampleOfPlacement`).
 */
export function ownerSamples(samples: readonly MetricSample[], placement: string): MetricSample[] {
  const bound = samples.findIndex((sample) => sample.placement !== undefined);
  return samples.filter((sample, index) => sampleOfPlacement(sample, placement) || (sample.placement === undefined && (bound < 0 || index < bound)));
}

/**
 * A current sample as the owner is shown it: the room left in the home only when it was measured in the VM's current
 * boot (`boot`, as the host records it; null when it cannot be told), else none, marked `roomStale`. A restart gives
 * a fresh allowance, so an earlier boot's room says nothing of now.
 */
export function currentRoom(sample: MetricSample, boot: string | null): MetricSample {
  const stale = roomBoot(sample, boot);
  return sample.home && stale ? { ...sample, home: null, roomStale: stale } : sample;
}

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

/** What is said of the room left in the home when it is not known now (`MetricSample.roomStale`). */
export const ROOM_STALE = { restarted: "room not measured since the last start", unverified: "current room unknown (can't verify the VM's start)" } as const;

/**
 * Whether a sample's room is of the VM's current boot (`boot`, as the host records it; null when it cannot be read):
 * undefined when it is; `restarted` when both are known and differ; `unverified` when either is not known.
 */
export function roomBoot(sample: Pick<MetricSample, "boot">, boot: string | null): MetricSample["roomStale"] {
  return boot === null || sample.boot === undefined ? "unverified" : sample.boot !== boot ? "restarted" : undefined;
}

/** The words for `homeRoom`: an estimate, never a promise. */
export const homeRoomText = (room: number) => `about ${formatBytes(room)} more until its next restart (estimate)`;

/** Free space on the host as words, one part per volume: «100.00 GiB free for homes, system disks and Docker disks». */
export function hostFreeText(free: HostFree): string {
  const words = { homes: "homes", system: "system disks", docker: "Docker disks" };
  const list = (items: string[]) => items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0] ?? "";
  return free.map((each, index) => `${formatBytes(each.free)}${index ? "" : " free"} for ${list(each.holds.map((place) => words[place]))}`).join("; ");
}

/** When a figure was measured, as `house bot show` says it: «1 Jan, 12:00, 2 h ago». */
const measuredAt = (at: number, now: number) => `${new Date(at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}, ${ago(at, now)}`;

/** What a home measured on the host, but not walked yet, says: no figure. */
const HOME_NOT_MEASURED = "size not measured yet";
/**
 * A home's size on the host as words: how big it was and when it was measured, or that it was too large to measure,
 * or not yet; nothing without host figures.
 */
function homeSizeText(storage: HostStorage | null | undefined, now: number, when: (at: number, now: number) => string): string[] {
  const home = storage?.home ?? null, tooLarge = storage?.homeTooLarge ?? null;
  return [
    home ? `${home.partial ? "at least " : ""}${formatBytes(home.bytes)} on the host (measured ${when(home.at, now)})` : storage && tooLarge === null ? HOME_NOT_MEASURED : "",
    tooLarge === null ? "" : `too large to measure in 60 s (tried ${ago(tooLarge, now)})`,
  ].filter(Boolean);
}

/**
 * A bot's storage, as the admin shows it, also while its VM is stopped: its home by its size on the host (it has no
 * size of its own), when that was measured, and msb's estimate of the room left until its VM's next start; its
 * fixed-size disks, used of their size and what they take on the host; the host's free space. The rows of `house bot
 * show` and of the bot's own `disk_status`; `when` says when the home was measured.
 */
export function storageRows(sample: MetricSample, now = Date.now(), when = measuredAt): [string, string][] {
  const bytes = formatBytes, storage = sample.storage;
  const room = homeRoom(sample), free = storage?.free;
  const disk = (name: "system" | "docker", title: string) => {
    const guest = sample.disks?.[name], host = storage?.[name];
    if (guest) return `${title} ${bytes(guest.used)} of ${bytes(guest.total)}${host ? ` (${bytes(host.bytes)} on the host)` : ""}`;
    return host ? `${title} ${bytes(host.bytes)} on the host${host.size === null ? "" : ` (a ${bytes(host.size)} disk)`}` : "";
  };
  const backing = systemBacking(sample);
  const rows: [string, string][] = [];
  const homeText = [...homeSizeText(storage, now, when), room !== null ? `room for ${homeRoomText(room)}` : sample.roomStale ? ROOM_STALE[sample.roomStale] : ""].filter(Boolean).join(", ");
  if (homeText) rows.push(["home", homeText]);
  const system = backing === "memory" ? (sample.disks?.system ? `system (in memory) ${bytes(sample.disks.system.used)} of ${bytes(sample.disks.system.total)}` : "")
    : disk("system", backing === "disk" ? "system disk" : "system");
  const disks = [system, disk("docker", "Docker")].filter(Boolean).join("  ");
  if (disks) rows.push(["disks", disks]);
  if (free?.length) rows.push(["host free", hostFreeText(free)]);
  return rows;
}

/**
 * What the figures of `disk_status` cannot show by themselves: what the home is and what `df` says of it (of a
 * sideworker's parent's home too), and what holds the system: a disk of fixed size, the VM's memory (lost on restart,
 * nothing on the host), or, when that is not known, nothing said of it.
 */
export function diskStatusNote(backing: "disk" | "memory" | null, sideworker = false): string {
  return [
    `Your home has no size of its own: it grows into the host's free space, but between two starts of your VM only by an allowance, and \`df\` on it shows that allowance, not a disk${sideworker ? " (so does `df` on your parent's home, which you work in)" : ""}. A restart gives a fresh allowance.`,
    backing === "disk" ? "Your system disk and your Docker disk have fixed sizes; the host's free space limits them and your home."
      : backing === "memory" ? "Your system is in your VM's memory and is lost on restart. Your Docker disk has a fixed size; the host's free space limits it and your home."
        : "Your Docker disk has a fixed size; the host's free space limits it and your home.",
  ].join(" ");
}

/**
 * What a bot's (or sideworker's) `disk_status` says of its storage, from its latest sample: the rows `house bot show`
 * has (`storageRows`), each figure's age, and which figures are estimates. A sideworker also gets its parent's home,
 * which it works in: its size on the host; its room in the sideworker's VM is not measured. `stale` says why the room
 * is not known now, when the sample is not of the VM's current boot (`roomBoot`). Null when the sample has no figure to give (a home not measured yet is none).
 */
export function diskStatusText(sample: MetricSample, now: number, parent?: { home: string; storage: HostStorage | null | undefined }, stale?: MetricSample["roomStale"]): string | null {
  // What a sample of another boot than the VM's current one (or of one that cannot be told) says of the VM is not its
  // now: the room left in the home was that boot's allowance, a system in memory that boot's. Said as the admin says it.
  if (sample.status === "ok" && stale) sample = { ...sample, home: null, roomStale: stale, ...(systemBacking(sample) === "memory" && sample.disks ? { disks: { ...sample.disks, system: null } } : {}) };
  const rows = storageRows(sample, now, ago).map(([label, value]): [string, string] => [label === "home" ? "home (~)" : label, value]);
  const size = parent ? homeSizeText(parent.storage ?? { home: null, system: null, docker: null, free: null }, now, ago) : [];
  // Only a home "not measured yet" is no figure: right after a start, nothing is known.
  if (![...rows.map(([, value]) => value), ...size].some((value) => value !== HOME_NOT_MEASURED)) return null;
  if (parent) rows.splice(rows.some(([label]) => label === "home (~)") ? 1 : 0, 0, [`parent's home (${parent.home})`, [...size, "its room in your VM is not measured"].join(", ")]);
  const age = ago(sample.at, now);
  const head = sample.status === "ok" ? `Your storage, sampled ${age}:`
    : sample.status === "stopped" ? `Your VM was not running at the last sample (${age}); the host's figures only:`
      : `Your VM could not be measured at the last sample (${age}); the host's figures only:`;
  return [head, ...rows.map(([label, value]) => `${label}: ${value}`), diskStatusNote(systemBacking(sample), !!parent)].join("\n");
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
