import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";

/*
 * What keeps a plugin from stopping Household again and again (p3-design.md §3.6, M1). A marker in the state dir
 * (`plugins/starting.json`) holds, per plugin whose code is running its start (load, describe, the config's parse,
 * migrations, activate), the phase it is in, this process and how many starts died in it. A start that finds an
 * entry of another process knows that start died there: one death more. Two, and the plugin starts failed until the
 * owner turns it on again. An error nothing handled that a plugin's stack frame names (`pluginOfStack`) is that plugin's
 * alone (app/stray-errors.ts): before the start finished it is its death, recorded as the process exits; after, it fails
 * that plugin and Household runs on.
 * As defence in depth, the exits soon after a start are kept too: two in a row keep the plugins they named (or, when
 * none was named, every local plugin) off. A start in progress is kept as well (`beginStart`, before any plugin runs):
 * one left behind by a process that is gone ended before it finished, however it ended (an exit 0, SIGKILL, an abort),
 * and with no plugin to blame it is such an exit; so nothing a local plugin does keeps Household in a loop of starts.
 */

/** Where a plugin is in its start, as the marker says. */
export type StartPhase = "load" | "describe" | "parse" | "migrate" | "activate";

/** A start dying this soon after it began counts towards the quick-stop fallback. */
export const QUICK_STOP_MS = 10 * 60_000;

interface Entry {
  phase: StartPhase | "running";
  /** When the start that wrote it began. */
  boot: number;
  /** The process in that phase now; none once its death is counted. */
  pid?: number;
  deaths: number;
  /** Why it is kept off, when not a phase's deaths (the quick-stop fallback). */
  reason?: string;
}

interface Exit { at: number; startedAt: number; attributed: string[]; local: string[] }
/** A start in progress: its process, when it began, the local plugins on as it began; `signalled`: a signal stops it. */
interface Start { pid: number; at: number; local: string[]; signalled?: true }
/** A run that finished its start: its process, when, the local plugins on. Gone once it stops in order or runs long. */
interface Run { pid: number; at: number; local: string[] }
interface Marker {
  version: 1;
  plugins: Record<string, Entry>;
  exits: Exit[];
  start?: Start;
  running?: Run;
  /** The fallback kept the local plugins off at this time; set again while it is: the loop is not theirs. */
  fallback?: { at: number; again?: true };
}

/** Plugins by id in a map with no prototype: an id such as `constructor` names no member of Object. */
const byId = (): Record<string, Entry> => Object.create(null) as Record<string, Entry>;
const empty = (): Marker => ({ version: 1, plugins: byId(), exits: [] });

/** What the marker says of a plugin kept off by it: the words for the owner. */
export interface Stopped { reason: string }

export const stoppedWords = (phase: string) => `Household stopped twice while starting it (during ${phase}): turn it off, or update it; turning it on again tries once more`;
export const QUICK_STOPS_LOCAL = "Household stopped twice soon after starting; local plugins are kept off until you turn them on again";
/** Household went on stopping soon after starting with the local plugins kept off by the fallback: the cause is elsewhere. */
export const START_LOOP_WORDS = "Household kept stopping soon after starting even with the local plugins kept off: the cause is not a local plugin (`house logs` says what stopped it); they stay off until you turn them on again";
export const QUICK_STOPS_NAMED = "Household stopped twice soon after starting, from this plugin's code: it is kept off until you turn it on again";

/** The marker file of a state dir. */
export const markerPath = (stateDir: string) => join(stateDir, "plugins", "starting.json");

export class StartMarker {
  private readonly boot: number;

  constructor(private readonly path: string, private readonly pid = process.pid, private readonly now: () => number = Date.now) {
    this.boot = now();
  }

  private read(): Marker {
    try {
      const value: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      if (!value || typeof value !== "object" || (value as Marker).version !== 1) return empty();
      const marker = value as Marker;
      const plugins = byId();
      for (const [id, entry] of Object.entries(marker.plugins ?? {})) {
        if (!entry || typeof entry !== "object" || typeof entry.deaths !== "number") continue;
        plugins[id] = { phase: typeof entry.phase === "string" ? entry.phase : "load", boot: Number(entry.boot) || 0, ...(typeof entry.pid === "number" ? { pid: entry.pid } : {}), deaths: entry.deaths, ...(typeof entry.reason === "string" ? { reason: entry.reason } : {}) };
      }
      const exits = Array.isArray(marker.exits) ? marker.exits.filter((exit) => exit && typeof exit.at === "number" && typeof exit.startedAt === "number").map((exit) => ({ at: exit.at, startedAt: exit.startedAt, attributed: Array.isArray(exit.attributed) ? exit.attributed.filter((id) => typeof id === "string") : [], local: Array.isArray(exit.local) ? exit.local.filter((id) => typeof id === "string") : [] })) : [];
      const start = marker.start && typeof marker.start.pid === "number" && typeof marker.start.at === "number" ? { pid: marker.start.pid, at: marker.start.at, local: Array.isArray(marker.start.local) ? marker.start.local.filter((id) => typeof id === "string") : [], ...(marker.start.signalled === true ? { signalled: true as const } : {}) } : undefined;
      const fallback = marker.fallback && typeof marker.fallback.at === "number" ? { at: marker.fallback.at, ...(marker.fallback.again === true ? { again: true as const } : {}) } : undefined;
      const running = marker.running && typeof marker.running.pid === "number" && typeof marker.running.at === "number" ? { pid: marker.running.pid, at: marker.running.at, local: Array.isArray(marker.running.local) ? marker.running.local.filter((id) => typeof id === "string") : [] } : undefined;
      return { version: 1, plugins, exits: exits.slice(-10), ...(start ? { start } : {}), ...(running ? { running } : {}), ...(fallback ? { fallback } : {}) };
    } catch {
      return empty();
    }
  }

  private write(marker: Marker): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    if (lstatSync(this.path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("the plugins' start marker must be a plain file");
    const tmp = `${this.path}.${this.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(marker)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  private change(edit: (marker: Marker) => void): void {
    const marker = this.read();
    edit(marker);
    this.write(marker);
  }

  /**
   * At the start, before any plugin runs: each entry another process left is a start that died in it (one more death,
   * counted once); and two exits in a row soon after their starts keep the plugins they name (or every local plugin
   * enabled at both) off. Resolves to the local plugins kept off that way, for the log.
   */
  settle(): string[] {
    const kept: string[] = [];
    this.change((marker) => {
      for (const entry of Object.values(marker.plugins)) {
        if (entry.pid === undefined || entry.pid === this.pid) continue;
        entry.deaths++;
        delete entry.pid;
      }
      const [first, second] = marker.exits.slice(-2);
      if (first && second && second.at - second.startedAt <= QUICK_STOP_MS && first.at - first.startedAt <= QUICK_STOP_MS) {
        const named = [...new Set([...first.attributed, ...second.attributed])];
        const ids = named.length ? named : first.local.filter((id) => second.local.includes(id));
        // Two more after the fallback had kept the local plugins off (none running at either): not theirs, said so.
        // (`at`: when this start began, which the start that fires it next will have begun after.)
        if (!named.length) marker.fallback = marker.fallback && first.at >= marker.fallback.at && ids.every((id) => marker.plugins[id]?.reason === QUICK_STOPS_LOCAL) ? { at: this.boot, again: true } : { at: this.boot };
        for (const id of ids) {
          marker.plugins[id] = { phase: "running", boot: this.boot, deaths: Math.max(2, marker.plugins[id]?.deaths ?? 0), reason: named.length ? QUICK_STOPS_NAMED : QUICK_STOPS_LOCAL };
          kept.push(id);
        }
        marker.exits = [];
      }
    });
    return kept;
  }

  /**
   * This process's start begins (before any plugin runs), with the local plugins on (`local`). A start record another
   * process left ended before it finished, whatever ended it: unless a plugin's phase holds its pid (that plugin's death,
   * counted at `settle`), it is kept as an exit soon after a start with no plugin named. Left by a process before a
   * reboot too: its pid means nothing now, and this process has written nothing yet.
   */
  beginStart(local: readonly string[]): void {
    this.change((marker) => {
      const left = marker.start;
      // One a signal was stopping (a SIGKILL after a slow SIGTERM, say): no death of anything, its plugins' phases neither.
      if (left?.signalled) {
        for (const entry of Object.values(marker.plugins)) if (entry.pid === left.pid) delete entry.pid;
      } else if (left && !Object.values(marker.plugins).some((entry) => entry.pid === left.pid)) {
        marker.exits = [...marker.exits, { at: left.at, startedAt: left.at, attributed: [], local: left.local }].slice(-10);
      }
      // A run left behind that had finished its start: one that ended within the quick-stop window (an exit 0, SIGKILL,
      // an abort from a timer of a plugin's, say) is such an exit too, unless a plugin's phase holds its pid. One older
      // than the window (power lost during a long, healthy run) counts nothing.
      const run = marker.running;
      if (run && this.now() - run.at < QUICK_STOP_MS && !Object.values(marker.plugins).some((entry) => entry.pid === run.pid)) {
        marker.exits = [...marker.exits, { at: run.at, startedAt: run.at, attributed: [], local: run.local }].slice(-10);
      }
      delete marker.running;
      marker.start = { pid: this.pid, at: this.now(), local: [...local] };
    });
  }

  /**
   * This process's start finished: its start record becomes a run record, kept until it stops in order (a signal, a
   * clean stop) or runs past the quick-stop window (`stoppedCleanly`): a run that ends otherwise, however, is seen by the
   * next start (`beginStart`).
   */
  started(local?: readonly string[]): void {
    this.change((marker) => {
      const start = marker.start?.pid === this.pid ? marker.start : undefined;
      delete marker.start;
      marker.running = { pid: this.pid, at: this.now(), local: [...(local ?? start?.local ?? [])] };
    });
  }

  /** The local plugins running now, as they change while Household runs (turned on or off): its run record says them. */
  runningLocal(local: readonly string[]): void {
    this.change((marker) => { if (marker.running?.pid === this.pid) marker.running.local = [...local]; });
  }

  /**
   * A signal stops this process (its owner, its service manager): its start, if one is under way, and whatever phase a
   * plugin is in are no death, even if the process is then killed before it has stopped. Written at once, synchronously.
   */
  signalled(): void {
    this.change((marker) => {
      if (marker.start?.pid === this.pid) marker.start.signalled = true;
      if (marker.running?.pid === this.pid) delete marker.running;
      for (const entry of Object.values(marker.plugins)) if (entry.pid === this.pid) delete entry.pid;
    });
  }

  /** This process's start is over: it finished, failed in order (its own error, said), or was stopped by a signal. */
  endStart(): void {
    this.change((marker) => { if (marker.start?.pid === this.pid) delete marker.start; });
  }

  /**
   * The start failed with an error (not a signal's stop): one a plugin's code is named for (`culprit`) is that plugin's
   * death, counted as `died` counts it; any other is the start's own, in order, and no death.
   */
  failedStart(culprit: string | undefined): void {
    this.startFailed();
    if (culprit) this.died(culprit); else this.endStart();
  }

  /** Whether Household kept stopping soon after starting with the local plugins already kept off: the loop is not theirs. */
  loopNotLocal(): boolean {
    return this.read().fallback?.again === true;
  }

  /** Why the plugin is kept off by the marker (two deaths), or undefined. */
  stopped(id: string): Stopped | undefined {
    const entry = this.read().plugins[id];
    if (!entry || entry.deaths < 2) return undefined;
    return { reason: entry.reason ?? stoppedWords(entry.phase) };
  }

  /** The plugin's code is about to run in `phase` (its start, or turning it on while Household runs). */
  enter(id: string, phase: StartPhase): void {
    this.change((marker) => {
      const entry = marker.plugins[id];
      marker.plugins[id] = { phase, boot: this.boot, pid: this.pid, deaths: entry?.deaths ?? 0 };
    });
  }

  /**
   * The plugin is in `phase` of this start, its code not running now (the config's parse, whose callbacks each `enter`
   * and `leave` it as they run): a death meanwhile is not its own, and one its code is named for is counted in `phase`.
   */
  at(id: string, phase: StartPhase): void {
    this.change((marker) => {
      const entry = marker.plugins[id];
      marker.plugins[id] = { phase, boot: this.boot, deaths: entry?.deaths ?? 0 };
    });
  }

  /** The plugin's code is no longer in a phase of this start (it waits for its turn): a death now is not its own. */
  leave(id: string): void {
    this.change((marker) => { const entry = marker.plugins[id]; if (entry?.pid === this.pid) delete entry.pid; });
  }

  /** The plugin is registered: its start went through, its deaths are forgotten. */
  registered(id: string): void {
    this.change((marker) => { delete marker.plugins[id]; });
  }

  /**
   * `id` is another plugin's from now on (a bundled one first seen, where a local plugin of its id ran before): what the
   * marker kept of it (its deaths, its phase, its share in exits soon after a start) is that plugin's, and goes.
   */
  forget(id: string): void {
    this.change((marker) => {
      delete marker.plugins[id];
      marker.exits = marker.exits.map((exit) => ({ ...exit, attributed: exit.attributed.filter((each) => each !== id), local: exit.local.filter((each) => each !== id) }));
      if (marker.start) marker.start = { ...marker.start, local: marker.start.local.filter((each) => each !== id) };
      if (marker.running) marker.running = { ...marker.running, local: marker.running.local.filter((each) => each !== id) };
    });
  }

  /** The owner turned it on again (or off): whatever the marker kept of it goes. */
  clear(id: string): void {
    this.registered(id);
  }

  /**
   * This process exits during its start for an error `id`'s code threw: that plugin's death, in the phase its entry
   * says (or `load`); the others this process has entries for are not blamed for it.
   */
  died(id: string): void {
    this.change((marker) => {
      // The start ends for this plugin's code: its death, not an exit with no plugin to blame.
      if (marker.start?.pid === this.pid) delete marker.start;
      for (const [other, entry] of Object.entries(marker.plugins)) if (other !== id && entry.pid === this.pid) delete entry.pid;
      const entry = marker.plugins[id];
      marker.plugins[id] = { phase: entry?.phase ?? "load", boot: this.boot, deaths: (entry?.deaths ?? 0) + 1 };
    });
  }

  /** This process exits for errors after its start: kept, with the plugins its errors named and the local ones running. */
  exited(attributed: readonly string[], local: readonly string[]): void {
    this.change((marker) => {
      if (marker.running?.pid === this.pid) delete marker.running; // this exit is kept here, with what it names
      for (const entry of Object.values(marker.plugins)) if (entry.pid === this.pid) delete entry.pid;
      marker.exits = [...marker.exits, { at: this.now(), startedAt: this.boot, attributed: [...attributed], local: [...local] }].slice(-10);
    });
  }

  /** The start failed for a reason of its own (a thrown error, not a crash): no plugin it had begun is blamed. */
  startFailed(): void {
    this.change((marker) => { for (const entry of Object.values(marker.plugins)) if (entry.pid === this.pid) delete entry.pid; });
  }

  /** A clean stop, or a run past `QUICK_STOP_MS`: the exits before it are no loop, and the fallback's loop is over. */
  stoppedCleanly(): void {
    this.change((marker) => { marker.exits = []; delete marker.fallback; if (marker.running?.pid === this.pid) delete marker.running; });
  }
}

/** A plugin's code as a stack frame shows it: a local copy's folder, or a bundled plugin's `src/plugins/<id>/`. */
export interface PluginRoots {
  stateDir: string;
  /** The ids a frame may name: bundled and installed ones. */
  known(id: string): boolean;
}

/** The real path of the state dir's plugins folder (frames show a local plugin by the real path it was imported from). */
const pluginsDirOf = (stateDir: string) => {
  const dir = join(stateDir, "plugins");
  try { return realpathSync(dir); } catch { return dir; }
};

/**
 * The plugin whose code a stack's frames name first: a frame in `<stateDir>/plugins/<id>/` (a local plugin), or one in
 * `src/plugins/<id>/` (a bundled one; the release binary keeps those paths through its source map). A frame matching no
 * known plugin is none.
 */
export function pluginOfStack(stack: string | undefined, roots: PluginRoots): string | undefined {
  if (!stack) return undefined;
  const local = pluginsDirOf(roots.stateDir) + sep;
  const raw = join(roots.stateDir, "plugins") + sep;
  for (const line of stack.split("\n")) {
    const frame = line.trim();
    if (!frame.startsWith("at ")) continue;
    for (const prefix of [local, raw]) {
      const at = frame.indexOf(prefix);
      if (at < 0) continue;
      const id = frame.slice(at + prefix.length).split(/[/\\]/)[0];
      if (id && roots.known(id)) return id;
    }
    const bundled = /(?:^|[\s(/\\])src[/\\]plugins[/\\]([a-z][a-z0-9-]*)[/\\]/.exec(frame);
    if (bundled && roots.known(bundled[1]!)) return bundled[1];
  }
  return undefined;
}
