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
 * none was named, every local plugin) off.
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
interface Marker { version: 1; plugins: Record<string, Entry>; exits: Exit[] }

/** Plugins by id in a map with no prototype: an id such as `constructor` names no member of Object. */
const byId = (): Record<string, Entry> => Object.create(null) as Record<string, Entry>;
const empty = (): Marker => ({ version: 1, plugins: byId(), exits: [] });

/** What the marker says of a plugin kept off by it: the words for the owner. */
export interface Stopped { reason: string }

export const stoppedWords = (phase: string) => `Household stopped twice while starting it (during ${phase}): turn it off, or update it; turning it on again tries once more`;
export const QUICK_STOPS_LOCAL = "Household stopped twice soon after starting; local plugins are kept off until you turn them on again";
export const QUICK_STOPS_NAMED = "Household stopped twice soon after starting, from this plugin's code: it is kept off until you turn it on again";

/** The marker file of a state dir. */
export const markerPath = (stateDir: string) => join(stateDir, "plugins", "starting.json");

export class StartMarker {
  private readonly boot: number;
  /** This process's death was put down to a plugin's code (`died`): the start's own exit is that plugin's, not a loop's. */
  private attributed = false;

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
      return { version: 1, plugins, exits: exits.slice(-10) };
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
        for (const id of ids) {
          marker.plugins[id] = { phase: "running", boot: this.boot, deaths: Math.max(2, marker.plugins[id]?.deaths ?? 0), reason: named.length ? QUICK_STOPS_NAMED : QUICK_STOPS_LOCAL };
          kept.push(id);
        }
        marker.exits = [];
      }
    });
    return kept;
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

  /** The owner turned it on again (or off): whatever the marker kept of it goes. */
  clear(id: string): void {
    this.registered(id);
  }

  /**
   * This process exits during its start for an error `id`'s code threw: that plugin's death, in the phase its entry
   * says (or `load`); the others this process has entries for are not blamed for it.
   */
  died(id: string): void {
    this.attributed = true;
    this.change((marker) => {
      for (const [other, entry] of Object.entries(marker.plugins)) if (other !== id && entry.pid === this.pid) delete entry.pid;
      const entry = marker.plugins[id];
      marker.plugins[id] = { phase: entry?.phase ?? "load", boot: this.boot, deaths: (entry?.deaths ?? 0) + 1 };
    });
  }

  /** This process exits for errors after its start: kept, with the plugins its errors named and the local ones running. */
  exited(attributed: readonly string[], local: readonly string[]): void {
    this.change((marker) => {
      for (const entry of Object.values(marker.plugins)) if (entry.pid === this.pid) delete entry.pid;
      marker.exits = [...marker.exits, { at: this.now(), startedAt: this.boot, attributed: [...attributed], local: [...local] }].slice(-10);
    });
  }

  /** The start failed for a reason of its own (a thrown error, not a crash): no plugin it had begun is blamed. */
  startFailed(): void {
    this.change((marker) => { for (const entry of Object.values(marker.plugins)) if (entry.pid === this.pid) delete entry.pid; });
  }

  /**
   * This process ends before its start finished, and no plugin is to blame for it: none's code was running in a phase
   * (that would count as its death at the next start) and no error was put down to one (`died`). Kept as an exit soon
   * after a start, with the local plugins on (`local`): two in a row keep those off (`settle`), so even a plugin that
   * ends the process with no trace of itself (a `process.exit`) cannot keep Household in a loop of failed starts.
   */
  startDied(local: readonly string[]): void {
    if (this.attributed) return;
    this.change((marker) => {
      if (Object.values(marker.plugins).some((entry) => entry.pid === this.pid)) return;
      marker.exits = [...marker.exits, { at: this.now(), startedAt: this.boot, attributed: [], local: [...local] }].slice(-10);
    });
  }

  /** A clean stop: the exits before it are no loop. */
  stoppedCleanly(): void {
    this.change((marker) => { marker.exits = []; });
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
