import { HouseholdError } from "../core/errors";
import { PROCESS_STDIN_MAX_BYTES, type ProcessLedger } from "../core/plugin";
import type { ManifestProcess } from "../core/plugin-manifest";
import { parseResource } from "../core/owner-destinations";
import { runScript, sweepRuns, type RunOutcome, type RunSpec } from "../infra/plugin-process";

/*
 * Plugins' programs, core's side (p5-design.md §3.8, M9, n7): what a run of `ctx.process` goes through before and around
 * the IO (infra/plugin-process.ts). In order, each refusal before anything is started:
 * 1. the program is one its manifest declares, and python3 is installed;
 * 2. its bounds (deadline, output cap) clamped, its input JSON;
 * 3. every destination it names is the plugin's own (a connection of a connector kind it provides; an inbox whose
 *    source kind it provides, which no plugin can be yet), checked before it waits for anything;
 * 4. a slot: its program's (`concurrency`) and one of `HOST_PROCESS_CAP` host-wide, waited for within its deadline;
 * 5. each destination screened by the class the owner's save fixed and pinned to one address (`screen`), just before
 *    it starts, and handed to the script as `household.connect`;
 * 6. the run, counted in its plugin's ledger (its error output's size alone).
 */

/** The most programs run at once on this computer, across all plugins (n7). */
export const HOST_PROCESS_CAP = 16;
/** A run's deadline unless it says, and at most (the wait for a slot included). */
export const PROCESS_TIMEOUT_MS = 60_000;
export const PROCESS_TIMEOUT_MAX_MS = 180_000;
/** A run's standard output unless it says, and at most. */
export const PROCESS_STDOUT_BYTES = 16 * 1024 * 1024;
export const PROCESS_STDOUT_MAX_BYTES = 64 * 1024 * 1024;
/** The most destinations one run names. */
export const PROCESS_DESTINATIONS_MAX = 8;

export const NO_PYTHON = "python3 is not installed on this computer";

/** Where a run's destination may be connected to, as the script is told it. */
export interface Connect {
  host: string;
  port: number;
  address: string;
}

/** A pool of slots, given in the order asked; a wait gives up at its deadline or its signal. */
class Slots {
  private used = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(readonly size: number) {}

  /** A slot (resolves what frees it), or undefined once `deadline` passes or `signal` aborts first. */
  take(deadline: number, signal: AbortSignal, now: () => number): Promise<(() => void) | undefined> {
    if (signal.aborted) return Promise.resolve(undefined);
    if (this.used < this.size && this.waiting.length === 0) { this.used++; return Promise.resolve(this.freer()); }
    return new Promise((resolve) => {
      const grant = () => { done(); this.used++; resolve(this.freer()); };
      const giveUp = () => { done(); const at = this.waiting.indexOf(grant); if (at >= 0) this.waiting.splice(at, 1); resolve(undefined); };
      const timer = setTimeout(giveUp, Math.max(0, deadline - now()));
      const done = () => { clearTimeout(timer); signal.removeEventListener("abort", giveUp); };
      signal.addEventListener("abort", giveUp, { once: true });
      this.waiting.push(grant);
    });
  }

  private freer(): () => void {
    let freed = false;
    return () => {
      if (freed) return;
      freed = true;
      this.used--;
      while (this.used < this.size && this.waiting.length) this.waiting.shift()!();
    };
  }
}

export interface PluginProcessesDeps {
  /** The runs' folder (`<stateDir>/plugins/.run/`). */
  root: string;
  /** python3 as resolved once at the host's start (an absolute path); none: not installed. */
  python: string | undefined;
  /** A destination screened and pinned by its resource (`OwnerDestinations.screenResource`). None: every destination refused. */
  screen?(resource: string): Promise<Connect | { refused: string }>;
  now?: () => number;
  /** The host-wide cap (`HOST_PROCESS_CAP`; tests may lower it). */
  hostCap?: number;
  /** The IO of one run (`runScript`; tests may wrap it). */
  run?: (spec: RunSpec) => Promise<RunOutcome>;
}

/** One run, as the host asks it for a plugin. */
export interface ProcessCall {
  plugin: string;
  /** The program, as its manifest declares it; undefined when it declares none of the id asked. */
  program: ManifestProcess | undefined;
  id: string;
  /** Its script's text, read once at activation. */
  script: string | undefined;
  /** Its options as the plugin gave them (unchecked). */
  options: unknown;
  /** Whether `resource` is the plugin's own: undefined when it is, else the words. */
  owns(resource: { kind: "inbox"; house: string; name: string } | { kind: "connector"; connector: string; house: string; connection: string }): string | undefined;
  /** The plugin's end (its generation's signal): stops the wait and the run. */
  signal: AbortSignal;
  /** Told the child's exit as soon as it is started: what its generation awaits at its stop. */
  started(exited: Promise<unknown>): void;
  /** Told once it is about to start (the call's ledger: something may have happened from here on). */
  dispatched(): void;
}

const clamp = (value: unknown, fallback: number, max: number, what: string): number => {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new HouseholdError(`${what} must be a positive number`);
  return Math.min(Math.floor(value), max);
};

export class PluginProcesses {
  private readonly host: Slots;
  private readonly programs = new Map<string, Slots>();
  private readonly ledgers = new Map<string, ProcessLedger>();
  private readonly now: () => number;

  constructor(private readonly deps: PluginProcessesDeps) {
    this.host = new Slots(deps.hostCap ?? HOST_PROCESS_CAP);
    this.now = deps.now ?? Date.now;
  }

  /** Whether python3 is installed (resolved at the host's start): a plugin with programs is degraded without it. */
  get python(): string | undefined { return this.deps.python; }

  /** Empties the runs' folder: at the host's start, before any plugin activates (n7). */
  sweep(): void { sweepRuns(this.deps.root); }

  /** Plugin `plugin`'s ledger since Household started. */
  ledger(plugin: string): ProcessLedger {
    return { ...(this.ledgers.get(plugin) ?? { runs: 0, stopped: 0, refused: 0, stderrBytes: 0 }) };
  }

  private count(plugin: string): ProcessLedger {
    let ledger = this.ledgers.get(plugin);
    if (!ledger) this.ledgers.set(plugin, ledger = { runs: 0, stopped: 0, refused: 0, stderrBytes: 0 });
    return ledger;
  }

  private slotsOf(plugin: string, program: ManifestProcess): Slots {
    const key = `${plugin}\0${program.id}`;
    let slots = this.programs.get(key);
    // A new version of it with another concurrency: a new pool (what runs on the old one frees its own).
    if (!slots || slots.size !== program.concurrency) this.programs.set(key, slots = new Slots(program.concurrency));
    return slots;
  }

  /** One run (see above): its exit code and standard output, or a `HouseholdError` with the words. */
  async run(call: ProcessCall): Promise<{ code: number; stdout: Uint8Array }> {
    const ledger = this.count(call.plugin);
    const refuse = (words: string): never => { ledger.refused++; throw new HouseholdError(words); };
    const shown = JSON.stringify(String(call.id).slice(0, 40));
    if (typeof call.id !== "string" || !call.program) return refuse(`it declares no program ${shown} (household.processes)`);
    const python = this.deps.python;
    if (!python) return refuse(NO_PYTHON);
    if (call.script === undefined) return refuse(`its program ${call.id} has no script loaded`);
    const options = call.options && typeof call.options === "object" ? call.options as Record<string, unknown> : refuse("a run takes its options ({ stdin, destinations, timeoutMs, maxStdout, signal })");
    let timeoutMs: number, maxStdout: number;
    try {
      timeoutMs = clamp(options.timeoutMs, PROCESS_TIMEOUT_MS, PROCESS_TIMEOUT_MAX_MS, "timeoutMs");
      maxStdout = clamp(options.maxStdout, PROCESS_STDOUT_BYTES, PROCESS_STDOUT_MAX_BYTES, "maxStdout");
    } catch (error) { return refuse((error as Error).message); }
    const given = options.signal;
    if (given !== undefined && !(given instanceof AbortSignal)) return refuse("signal must be an AbortSignal");
    let input: string | undefined;
    try { input = JSON.stringify(options.stdin ?? null); } catch { input = undefined; }
    if (input === undefined) return refuse("its stdin must be a JSON value");
    // Its destinations, each the plugin's own, before it waits for anything (n7, T28).
    const named = options.destinations ?? [];
    if (!Array.isArray(named) || named.length > PROCESS_DESTINATIONS_MAX) return refuse(`destinations must be a list of at most ${PROCESS_DESTINATIONS_MAX} ({ resource })`);
    const resources = named.map((each) => (each && typeof each === "object" ? (each as { resource?: unknown }).resource : undefined));
    for (const resource of resources) {
      const parsed = typeof resource === "string" ? parseResource(resource) : undefined;
      if (!parsed) return refuse(`a destination must name its resource (connector:<kind>/<workspace>/<connection>)`);
      const refusal = call.owns(parsed);
      if (refusal !== undefined) return refuse(refusal);
    }
    const deadline = this.now() + timeoutMs;
    const signal = given ? AbortSignal.any([call.signal, given]) : call.signal;
    const waited = (what: string) => (signal.aborted ? `its program ${call.id} was stopped before it started` : `its program ${call.id} found no free slot within ${timeoutMs / 1000} s (${what})`);
    const own = await this.slotsOf(call.plugin, call.program).take(deadline, signal, this.now);
    if (!own) return refuse(waited(`at most ${call.program.concurrency} of it run at once`));
    try {
      const slot = await this.host.take(deadline, signal, this.now);
      if (!slot) return refuse(waited(`at most ${this.host.size} programs run at once on this computer`));
      try {
        // Screened and pinned just before it starts: an address checked is the one it connects to.
        const connect: Connect[] = [];
        for (const resource of resources as string[]) {
          const screened = this.deps.screen ? await this.deps.screen(resource) : { refused: `${resource}: no destination can be reached` };
          if ("refused" in screened) return refuse(screened.refused);
          connect.push({ host: screened.host, port: screened.port, address: screened.address });
        }
        const stdin = `{"input":${input},"household":${JSON.stringify({ connect })}}`;
        if (Buffer.byteLength(stdin) > PROCESS_STDIN_MAX_BYTES) return refuse(`its stdin is larger than ${PROCESS_STDIN_MAX_BYTES / 1024 / 1024} MiB`);
        if (signal.aborted) return refuse(waited(""));
        call.dispatched();
        ledger.runs++;
        const outcome = await (this.deps.run ?? runScript)({ python, root: this.deps.root, plugin: call.plugin, script: call.script, stdin, deadline, maxStdout, signal, now: this.now, started: (exited) => call.started(exited) });
        if (outcome.ended === "unstarted") { ledger.runs--; return refuse(outcome.reason); }
        ledger.stderrBytes += outcome.stderrBytes;
        if (outcome.ended === "exited") return { code: outcome.code, stdout: outcome.stdout };
        ledger.stopped++;
        throw new HouseholdError(
          outcome.why === "timeout" ? `its program ${call.id} did not finish within ${timeoutMs / 1000} s, and was stopped`
          : outcome.why === "output" ? `its program ${call.id} wrote more than ${maxStdout} bytes of output, and was stopped`
          : `its program ${call.id} was stopped`,
        );
      } finally { slot(); }
    } finally { own(); }
  }
}
