import { useEffect, useState } from "react";
import { ChevronRight, Cpu, HardDrive, MemoryStick, type LucideIcon } from "lucide-react";
import { ago, formatBytes, homeRoom, homeRoomText, hostFreeText, ROOM_STALE, systemBacking, type MetricSample, type MetricsView } from "../../src/core/metrics";
import { api } from "../api";
import { Section } from "./layout";

type Range = "1h" | "24h" | "7d";
const RANGES: { value: Range; label: string; since: string }[] = [
  { value: "1h", label: "1 hour", since: "1 h ago" },
  { value: "24h", label: "24 hours", since: "24 h ago" },
  { value: "7d", label: "7 days", since: "7 days ago" },
];

/** «1.24 GiB»; «—» for no measurement. */
export const bytes = formatBytes;
const percent = (value: number | null | undefined) => (value == null ? "—" : `${value.toFixed(value < 10 ? 1 : 0)}%`);
const share = (used: number | undefined, total: number | undefined) => (used == null || !total ? null : (used / total) * 100);

/** The VM's fixed-size disks: their used of total is a real limit. */
const DISKS = [
  ["system", "System disk"],
  ["docker", "Docker disk"],
] as const;
/** «19 Dec, 14:05 (2 h ago)». */
const when = (at: number, now: number) => `${new Date(at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })} (${ago(at, now)})`;

/** The guest services Household keeps running in the VM; one that is down comes back by itself. */
const SERVICES = [
  ["docker", "Docker"],
  ["proxy", "Docker's network proxy"],
] as const;

/**
 * A bot's VM, sampled every minute (seven days kept): what it uses now, a compact tile each (CPU, memory, its disks)
 * with how it went over the chosen range; each core on demand. No harness turns are spent on it.
 */
export function BotUsage({ house, pet }: { house: string; pet: string }) {
  const [range, setRange] = useState<Range>("1h");
  const [cores, setCores] = useState(false);
  const [view, setView] = useState<MetricsView>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let cancelled = false;
    let pending = false;
    setView(undefined);
    const load = async () => {
      if (pending) return;
      pending = true;
      try {
        const result = await api.metrics(house, pet, range);
        if (!cancelled) {
          setView(result);
          setError(undefined);
        }
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      } finally {
        pending = false;
      }
    };
    void load();
    const timer = setInterval(() => void load(), 60_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [house, pet, range]);
  const latest = view?.samples.at(-1);
  const stale = !!latest && Date.now() - latest.at > 120_000;
  const current = stale || error ? undefined : latest;
  const state = !view
    ? { tone: "off", text: error ? "Not loaded" : "Loading…" }
    : !latest
      ? { tone: "off", text: "Waiting for the first sample" }
      : latest.status === "stopped"
        ? { tone: "off", text: "VM not running" }
        : !stale && latest.reason
          ? { tone: "danger", text: `Not measured: ${latest.reason}` }
        : stale || latest.status !== "ok"
          ? { tone: "busy", text: `No fresh sample · last at ${new Date(latest.at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}` }
          : { tone: "idle", text: `Live · updated ${new Date(latest.at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}` };
  const since = RANGES.find(({ value }) => value === range)!.since;
  return (
    <Section
      title="Usage"
      hint="Sampled every minute, kept for 7 days."
      actions={
        <div className="segmented" role="group" aria-label="Range">
          {RANGES.map(({ value, label }) => (
            <button key={value} type="button" aria-pressed={range === value} onClick={() => setRange(value)}>
              {label}
            </button>
          ))}
        </div>
      }
    >
      <span className="bot-state monitor-state">
        <span className={`dot ${state.tone}`} />
        {state.text}
      </span>
      {SERVICES.map(([service, title]) => {
        const health = current?.services?.[service];
        if (!health) return null; // an image without it, or no fresh sample
        return (
          <span key={service} className="bot-state monitor-state">
            <span className={`dot ${health === "up" ? "idle" : "danger"}`} />
            {health === "up" ? `${title} is up` : `${title} is down: Household restarts it (log: /var/log/household-docker.log in the VM)`}
          </span>
        );
      })}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="monitor-grid">
        <MetricChart
          title="CPU"
          icon={Cpu}
          value={percent(current?.cpu)}
          detail={current?.cores.length ? `${current.cores.length} vCPUs · load ${current.load?.map((value) => value.toFixed(2)).join(" / ") ?? "—"}` : "Needs two samples after boot"}
          view={view}
          read={(sample) => sample.cpu}
          maximum={100}
          unit="%"
          since={since}
        />
        <MetricChart
          title="Memory"
          icon={MemoryStick}
          value={bytes(current?.memory?.used)}
          detail={current?.memory ? `of ${bytes(current.memory.total)} · ${bytes(current.memory.available)} free` : "—"}
          view={view}
          read={(sample) => share(sample.memory?.used, sample.memory?.total)}
          maximum={100}
          unit="%"
          since={since}
        />
        <StorageTiles current={current} view={view} since={since} />
      </div>
      <HostFreeSpace current={current} />
      {current && current.cores.length > 0 && (
        <button type="button" className="text-btn plain monitor-toggle" aria-expanded={cores} onClick={() => setCores(!cores)}>
          <ChevronRight size={14} strokeWidth={1.75} aria-hidden />
          Per core, now
        </button>
      )}
      {cores && current && current.cores.length > 0 && (
        <div className="monitor-cores">
          {current.cores.map((core) => (
            <div className="monitor-core" key={core.id}>
              <span className="mono">{core.id}</span>
              <span className="monitor-bar" aria-hidden>
                <span style={{ width: `${Math.min(100, core.usage ?? 0)}%` }} />
              </span>
              <span className="monitor-core-value">{core.usage === null ? "…" : percent(core.usage)}</span>
            </div>
          ))}
        </div>
      )}
      <p className="hint">
        Memory excludes reclaimable cache. The home is a folder on the host with no size of its own: its size there is measured at most once every 30 minutes. Between
        restarts it can grow only so much; the room shown is microsandbox's own estimate of what is left, which can be off, mostly low after files are deleted. The
        system and Docker disks have fixed sizes; on the host they take only what has been written to them.
      </p>
    </Section>
  );
}

/**
 * A bot's storage, a tile each, also while its VM is stopped: its home, a host folder with no size of its own (how big
 * it is on the host and when that was measured, never a share or a total; msb's estimate of the room left until the
 * VM's next start), then its system and Docker disks, of fixed sizes (used of that size, and what they take on the host).
 */
export function StorageTiles({ current, view, since, now = Date.now() }: { current?: MetricSample; view?: MetricsView; since: string; now?: number }) {
  const storage = current?.storage, home = storage?.home ?? null, tooLarge = storage?.homeTooLarge ?? null;
  const room = current ? homeRoom(current) : null;
  const measured = !storage ? "" : home ? `on the host, measured ${when(home.at, now)}` : tooLarge === null ? "on the host, not measured yet" : "on the host";
  const detail = [measured, tooLarge === null ? "" : `too large to measure in 60 s (tried ${ago(tooLarge, now)})`, room !== null ? `room for ${homeRoomText(room)}` : current?.roomStale ? ROOM_STALE[current.roomStale] : ""];
  return (
    <>
      {(!current || storage || current.home || current.roomStale) && (
        <MetricChart
          title="Home"
          icon={HardDrive}
          value={home ? `${home.partial ? "at least " : ""}${bytes(home.bytes)}` : "—"}
          detail={detail.filter(Boolean).join(" · ") || "—"}
          view={view}
          read={(sample) => (sample.storage?.home ? sample.storage.home.bytes / 1024 ** 3 : null)}
          unit="GiB"
          since={since}
        />
      )}
      {DISKS.map(([disk, diskTitle]) => {
        const guest = current?.disks?.[disk], host = current?.storage?.[disk];
        if (current && !guest && !host) return null; // a disk this VM does not have, or not known
        // The system is a disk only once that is known: in memory it takes the VM's RAM, nothing on the host.
        const backing = disk === "system" && current ? systemBacking(current) : "disk";
        const title = backing === "disk" ? diskTitle : backing === "memory" ? "System (in memory)" : "System";
        return (
          <MetricChart
            key={disk}
            title={title}
            icon={backing === "memory" ? MemoryStick : HardDrive}
            value={bytes(guest ? guest.used : host?.bytes)}
            detail={
              guest && backing === "memory"
                ? `of ${bytes(guest.total)} · in the VM's memory, nothing on the host`
                : guest
                ? `of ${bytes(guest.total)} · ${host ? `${bytes(host.bytes)} on the host` : `${bytes(guest.available)} free`}`
                : host
                  ? `on the host${host.size === null ? "" : `, of a ${bytes(host.size)} disk`}`
                  : "—"
            }
            view={view}
            read={(sample) => share(sample.disks?.[disk]?.used, sample.disks?.[disk]?.total)}
            maximum={100}
            unit="%"
            since={since}
          />
        );
      })}
    </>
  );
}

/** Free space on the host, per volume, for the homes and the VMs' disks: what a home can really grow into. */
export function HostFreeSpace({ current }: { current?: MetricSample }) {
  const free = current?.storage?.free;
  return free?.length ? <span className="bot-state monitor-state">Host disk: {hostFreeText(free)}</span> : null;
}

/**
 * A metric's tile: its name, its value now, a line on it, and its history as an area over a fixed time axis. At most
 * 180 points (each the peak of its stretch), a gap where there was no measurement.
 */
export function MetricChart({ title, icon: Icon, value, detail, view, read, maximum, unit, since = "" }: { title: string; icon?: LucideIcon; value: string; detail: string; view?: MetricsView; read: (sample: MetricSample) => number | null; maximum?: number; unit: string; since?: string }) {
  const buckets = view ? Math.min(180, Math.ceil((view.to - view.from) / view.interval)) : 180;
  const points = view ? Array.from({ length: buckets }, () => [] as number[]) : [];
  const gaps = new Set<number>();
  let previousAt: number | undefined;
  if (view)
    for (const sample of view.samples) {
      const bucket = Math.min(buckets - 1, Math.max(0, Math.floor(((sample.at - view.from) / (view.to - view.from)) * buckets)));
      if (previousAt !== undefined && sample.at - previousAt > view.interval * 1.5) {
        const first = Math.max(0, Math.floor(((previousAt - view.from) / (view.to - view.from)) * buckets));
        for (let missing = first; missing <= bucket; missing++) gaps.add(missing);
      }
      previousAt = sample.at;
      const v = read(sample);
      if (v === null) gaps.add(bucket);
      else points[bucket]!.push(v);
    }
  const values = points.map((bucket, i) => (gaps.has(i) || !bucket.length ? null : Math.max(...bucket)));
  const top = maximum ?? Math.max(0.1, ...values.filter((v): v is number => v !== null)) * 1.1;
  const x = (i: number) => (buckets > 1 ? (i / (buckets - 1)) * 600 : 300);
  const y = (v: number) => 58 - (Math.min(v, top) / top) * 54;
  // Runs of measured points: each a line and the area under it; a lone point a dot.
  const runs: { i: number; v: number }[][] = [];
  values.forEach((v, i) => {
    if (v === null) return;
    const last = runs.at(-1);
    if (last && last.at(-1)!.i === i - 1) last.push({ i, v });
    else runs.push([{ i, v }]);
  });
  return (
    <div className="monitor-card">
      <span className="monitor-label">
        {Icon && <Icon size={14} strokeWidth={1.75} aria-hidden />}
        {title}
      </span>
      <strong className="monitor-value">{value}</strong>
      <span className="monitor-detail">{detail}</span>
      <svg viewBox="0 0 600 60" preserveAspectRatio="none" role="img" aria-label={`${title} history`} className="monitor-chart">
        <line x1="0" x2="600" y1="58" y2="58" className="monitor-base" />
        {runs.map((run, index) =>
          run.length === 1 ? (
            <circle key={index} cx={x(run[0]!.i)} cy={y(run[0]!.v)} r="2" className="monitor-dot" />
          ) : (
            <g key={index}>
              <path d={`M${x(run[0]!.i)},58 ${run.map((p) => `L${x(p.i).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ")} L${x(run.at(-1)!.i)},58Z`} className="monitor-area" />
              <path d={run.map((p, n) => `${n ? "L" : "M"}${x(p.i).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ")} className="monitor-line" />
            </g>
          ),
        )}
      </svg>
      <span className="monitor-axis">
        <span>{since}</span>
        <span>
          {maximum === 100 && unit === "%" ? "0–100%" : `0–${top.toFixed(1)} ${unit}`}
        </span>
        <span>now</span>
      </span>
    </div>
  );
}
