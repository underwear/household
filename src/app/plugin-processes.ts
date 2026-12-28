import { HouseholdError } from "../core/errors";
import { PROCESS_STDIN_MAX_BYTES, type ProcessLedger } from "../core/plugin";
import type { ManifestProcess } from "../core/plugin-manifest";
import { parseResource } from "../core/owner-destinations";
import { runScript, runsRoot, sweepRuns, type RunCertificates, type RunOutcome, type RunSpec } from "../infra/plugin-process";

/*
 * Plugins' programs, core's side (p5-design.md §3.8, M9, n7): what a run of `ctx.process` goes through before and around
 * the IO (infra/plugin-process.ts). In order, each refusal before anything is started:
 * 1. the program is one its manifest declares, and python3 is installed;
 * 2. its bounds (deadline, output cap) clamped, its input JSON;
 * 3. every destination it names is the plugin's own, checked before it waits for anything: a connection of a connector
 *    kind it provides, or `inbox`, the inbox the call reads (its kind's poll or test, as core's seam called it for that
 *    inbox: never one named by a resource, P5.9);
 * 4. a slot: its program's (`concurrency`) and one of `HOST_PROCESS_CAP` host-wide, waited for within its deadline;
 * 5. each destination screened by the class the owner's save fixed (a test's draft: the class it was given for that
 *    call) and pinned to one address, just before it starts, and handed to the script as `household.connect`; one
 *    refused throws `ProcessDestinationRefused` with the owner's words;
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
/** The words for a run's stdin past its cap. */
const TOO_LARGE = `its stdin is larger than ${PROCESS_STDIN_MAX_BYTES / 1024 / 1024} MiB`;

/** Where a run's destination may be connected to, as the script is told it. */
export interface Connect {
  host: string;
  port: number;
  /** The address to connect to (an IPv4 one when there is one). */
  address: string;
  /**
   * Every address its screen approved for this host and port, in resolver order (`address` among them): the script may
   * try them in that order within its one deadline, never anything outside them. Absent: `address` alone.
   */
  addresses?: string[];
}

/** A destination's screen as a run awaits it: where it may connect, refused by its rule, or no longer the call's to reach. */
export type Screened = Connect | { refused: string; transient?: true; unbound?: true };

/** The destination a run names for the inbox its call reads (`{ resource: "inbox" }`): never a resource string of one. */
export const BOUND_INBOX = "inbox";

/**
 * A run refused because a destination it names was refused by its screen (unavailable, moved since its save, waiting for
 * its address; `transient`: its name did not resolve just now): the owner's words, which name its host. The host tells
 * an inbox's read of it apart from any other failure (bots never get the host).
 */
export class ProcessDestinationRefused extends HouseholdError {
  constructor(message: string, readonly transient = false) { super(message); }
}

/** Where the inbox a call reads may be reached now (its saved record's screen, or a test's draft's), or why there is none. */
/**
 * `screen`: the binding checked again just before the run starts (its call still live, its inbox still the one to read,
 * at the same host and port: else `unbound`), then the destination screened. `lifetime`: aborted once the call that
 * authorized the run is over (settled, or its own signal aborted), which stops its waits, its screen and its spawn.
 */
export type BoundInbox = { screen(): Promise<{ address: string; addresses?: string[] } | { refused: string; transient?: true; unbound?: true }>; host: string; port: number } | { refused: string };

/** A pool of slots, given in the order asked; a wait gives up at its deadline or its signal, and expired work is never handed one. */
export class Slots {
  private used = 0;
  private readonly waiting: { grant(): void; expired(): boolean; giveUp(): void }[] = [];
  constructor(readonly size: number, private readonly now: () => number) {}

  /** A slot (resolves what frees it), or undefined once `deadline` passes or `signal` aborts first. */
  take(deadline: number, signal: AbortSignal): Promise<(() => void) | undefined> {
    if (signal.aborted || this.now() >= deadline) return Promise.resolve(undefined);
    if (this.used < this.size && this.waiting.length === 0) { this.used++; return Promise.resolve(this.freer()); }
    return new Promise((resolve) => {
      const waiter = {
        grant: () => { done(); this.used++; resolve(this.freer()); },
        // Its deadline or signal, checked as a slot is handed over too: a timer that fires late never admits it.
        expired: () => signal.aborted || this.now() >= deadline,
        giveUp: () => { done(); const at = this.waiting.indexOf(waiter); if (at >= 0) this.waiting.splice(at, 1); resolve(undefined); },
      };
      const timer = setTimeout(waiter.giveUp, Math.max(0, deadline - this.now()));
      const done = () => { clearTimeout(timer); signal.removeEventListener("abort", waiter.giveUp); };
      signal.addEventListener("abort", waiter.giveUp, { once: true });
      this.waiting.push(waiter);
    });
  }

  private freer(): () => void {
    let freed = false;
    return () => {
      if (freed) return;
      freed = true;
      this.used--;
      while (this.used < this.size && this.waiting.length) {
        const next = this.waiting.shift()!;
        if (next.expired()) next.giveUp();
        else next.grant();
      }
    };
  }
}

/**
 * What `work()` resolves, or undefined once `deadline` passes or `signal` aborts first. `work` is started only when
 * neither has happened yet, given what is left of the deadline; once started, its failure is always handled (a lookup
 * left behind at the deadline rejects into nothing).
 */
function within<T>(work: (leftMs: number) => Promise<T>, deadline: number, signal: AbortSignal, now: () => number): Promise<T | undefined> {
  const left = deadline - now();
  if (signal.aborted || left <= 0) return Promise.resolve(undefined);
  let started: Promise<T>;
  try { started = work(left); } catch (error) { return Promise.reject(error); }
  return new Promise((resolve, reject) => {
    const end = () => { clearTimeout(timer); signal.removeEventListener("abort", stop); };
    const stop = () => { end(); resolve(undefined); };
    const timer = setTimeout(stop, Math.max(0, deadline - now()));
    signal.addEventListener("abort", stop, { once: true });
    started.then((value) => { end(); resolve(value); }, (error: unknown) => { end(); reject(error); });
  });
}

/** The bytes of a run's stdin around its input with `destinations` destinations, at least (each with the shortest entry). */
const envelopeBytes = (destinations: number) => Buffer.byteLength(`{"input":,"household":${JSON.stringify({ connect: Array.from({ length: destinations }, () => ({ host: "", port: 1, address: "" })) })}}`);

export interface PluginProcessesDeps {
  /** The runs' folder (`<stateDir>/plugins/.run/`). */
  root: string;
  /** python3 as resolved once at the host's start (an absolute path); none: not installed (looked up again, `findPython`). */
  python: string | undefined;
  /**
   * Looks python3 up again (where the daemon started, as at its start): asked at a run while none is known, so one
   * installed after Household started is taken at the next run; once found, that path is kept while it works.
   */
  findPython?: () => string | undefined;
  /** The daemon's own `SSL_CERT_FILE`/`SSL_CERT_DIR` (`certificatesOf`), given to every run as they are; never a plugin's. */
  certificates?: RunCertificates;
  /**
   * A destination screened and pinned by its resource (`OwnerDestinations.screenResource`), its name resolved within
   * `withinMs` at most (what is left of the run's deadline). None: every destination refused.
   */
  screen?(resource: string, withinMs: number): Promise<Connect | { refused: string }>;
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
  // plugin-ids: a destination's resource kind (core's owner destinations), not the plugin `inbox`
  owns(resource: { kind: "inbox"; house: string; name: string } | { kind: "connector"; connector: string; house: string; connection: string }): string | undefined;
  /** The inbox the call reads (`BOUND_INBOX`): its destination as it stands now, or the words why the call reads none. */
  inbox?(): BoundInbox;
  /**
   * The plugin's end (its generation's signal), and for a run reaching the inbox its call reads that call's lifetime too
   * (the host's): stops the waits, the screens and the run.
   */
  signal: AbortSignal;
  /**
   * The run is bound to the lifetime of the call that authorized it (`signal` carries it): its waits for a slot are bounded
   * by that lifetime (and `PROCESS_TIMEOUT_MAX_MS` at most), and its deadline (`timeoutMs`) counts from when it has its
   * slots: the screen and the run, never the wait. Otherwise the deadline covers the wait too.
   */
  bound?: boolean;
  /** Told the child's exit as soon as it is spawned: what its generation awaits at its stop. */
  started(exited: Promise<unknown>): void;
  /** Told once it is spawned, and only then (the call's ledger: something may have happened from here on). */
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
  /** The runs' folder, absolute: resolved once, against the daemon's working folder. */
  private readonly root: string;
  /** python3 found by a run after the host's start (`resolvePython`). */
  private found: string | undefined;
  /** The python3 a run found gone (ENOENT): not used again until a lookup finds one (`resolvePython`). */
  private lost: string | undefined;

  constructor(private readonly deps: PluginProcessesDeps) {
    this.now = deps.now ?? Date.now;
    this.host = new Slots(deps.hostCap ?? HOST_PROCESS_CAP, this.now);
    this.root = runsRoot(deps.root);
  }

  /** python3 as found (at the host's start, or by a run since): a plugin with programs is degraded without it. */
  get python(): string | undefined {
    const path = this.found ?? this.deps.python;
    return path !== undefined && path === this.lost ? undefined : path;
  }

  /** python3, looked up again when none is known yet (`findPython`): what a run starts with. */
  resolvePython(): string | undefined {
    if (this.python) return this.python;
    let found: string | undefined;
    try { found = this.deps.findPython?.(); } catch { found = undefined; }
    if (found) { this.found = found; this.lost = undefined; }
    return this.python;
  }

  /** Empties the runs' folder: at the host's start, before any plugin activates (n7). False when it could not be. */
  sweep(): boolean { return sweepRuns(this.root); }

  /** Plugin `plugin`'s ledger since Household started. */
  ledger(plugin: string): ProcessLedger {
    return { ...(this.ledgers.get(plugin) ?? { runs: 0, stopped: 0, refused: 0, stderrBytes: 0, leftovers: 0 }) };
  }

  private count(plugin: string): ProcessLedger {
    let ledger = this.ledgers.get(plugin);
    if (!ledger) this.ledgers.set(plugin, ledger = { runs: 0, stopped: 0, refused: 0, stderrBytes: 0, leftovers: 0 });
    return ledger;
  }

  private slotsOf(plugin: string, program: ManifestProcess): Slots {
    const key = `${plugin}\0${program.id}`;
    let slots = this.programs.get(key);
    // A new version of it with another concurrency: a new pool (what runs on the old one frees its own).
    if (!slots || slots.size !== program.concurrency) this.programs.set(key, slots = new Slots(program.concurrency, this.now));
    return slots;
  }

  /** One run (see above): its exit code and standard output, or a `HouseholdError` with the words. */
  async run(call: ProcessCall): Promise<{ code: number; stdout: Uint8Array }> {
    const ledger = this.count(call.plugin);
    const refuse = (words: string): never => { ledger.refused++; throw new HouseholdError(words); };
    const shown = JSON.stringify(String(call.id).slice(0, 40));
    if (typeof call.id !== "string" || !call.program) return refuse(`it declares no program ${shown} (household.processes)`);
    const python = this.resolvePython();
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
    // How each is screened just before it starts, by its kind: a resource's record, or the bound inbox's own target.
    const screens: ((leftMs: number) => Promise<Screened>)[] = [];
    for (const resource of resources) {
      if (resource === BOUND_INBOX) {
        const bound = call.inbox?.() ?? { refused: "a program reaches an inbox's address only while it reads that inbox (its kind's poll or test)" };
        if ("refused" in bound) return refuse(bound.refused);
        screens.push(async () => {
          const screened = await bound.screen();
          return "refused" in screened ? screened : { host: bound.host, port: bound.port, address: screened.address, ...(screened.addresses ? { addresses: [...screened.addresses] } : {}) };
        });
        continue;
      }
      const parsed = typeof resource === "string" ? parseResource(resource) : undefined;
      if (!parsed) return refuse(`a destination must name its resource (connector:<kind>/<workspace>/<connection>, or ${BOUND_INBOX}: the inbox its call reads)`);
      // An inbox is reached only as the one its call reads, never named (no program knows another inbox's workspace).
      // plugin-ids: a destination's resource kind (core's owner destinations), not the plugin `inbox`
      if (parsed.kind === "inbox") return refuse(`a program reaches an inbox only as the one its call reads (${BOUND_INBOX}), never by its name`);
      const refusal = call.owns(parsed);
      if (refusal !== undefined) return refuse(refusal);
      const screen = this.deps.screen;
      screens.push((left) => (screen ? screen(resource as string, left) : Promise.resolve({ refused: `${resource as string}: no destination can be reached` })));
    }
    // Its size before it waits for anything: its input in the envelope its destinations make at the least (exact with
    // none); the whole stdin is checked again once their addresses are known.
    if (Buffer.byteLength(input) + envelopeBytes(resources.length) > PROCESS_STDIN_MAX_BYTES) return refuse(TOO_LARGE);
    // A run bound to its call's lifetime waits for its slots as long as that call lives (at most the longest run), its
    // deadline counted from when it has them; any other waits within its deadline.
    const waitMs = call.bound ? PROCESS_TIMEOUT_MAX_MS : timeoutMs;
    const waitUntil = this.now() + waitMs;
    let deadline = waitUntil;
    const signal = given ? AbortSignal.any([call.signal, given]) : call.signal;
    const id = call.id;
    // Never started (its deadline, its signal, waiting for a slot or for a destination's address): a refusal, never a
    // run, nothing dispatched.
    const unstarted = (what: string, within = timeoutMs) => refuse(signal.aborted ? `its program ${id} was stopped before it started` : `its program ${id} didn't start within ${within / 1000} s (${what})`);
    const own = await this.slotsOf(call.plugin, call.program).take(waitUntil, signal);
    if (!own) return unstarted(`no free slot: at most ${call.program.concurrency} of it run at once`, waitMs);
    try {
      const slot = await this.host.take(waitUntil, signal);
      if (!slot) return unstarted(`no free slot: at most ${this.host.size} programs run at once on this computer`, waitMs);
      try {
        if (call.bound) deadline = this.now() + timeoutMs;
        // Screened and pinned just before it starts (an address checked is the one it connects to), each within what is
        // left of its deadline and its signal: past them, it stops before the next lookup and frees its slots.
        const connect: Connect[] = [];
        for (const screen of screens) {
          const screened = await within(screen, deadline, signal, this.now);
          if (!screened) return unstarted("its destinations' addresses were being checked");
          // No longer the call's to reach (it ended, its inbox paused or changed meanwhile): refused, no destination's words.
          if ("refused" in screened && screened.unbound) return refuse(screened.refused);
          if ("refused" in screened) { ledger.refused++; throw new ProcessDestinationRefused(screened.refused, screened.transient === true); }
          connect.push({ host: screened.host, port: screened.port, address: screened.address, ...(screened.addresses ? { addresses: [...screened.addresses] } : {}) });
        }
        const stdin = `{"input":${input},"household":${JSON.stringify({ connect })}}`;
        if (Buffer.byteLength(stdin) > PROCESS_STDIN_MAX_BYTES) return refuse(TOO_LARGE);
        if (signal.aborted || this.now() >= deadline) return unstarted("before it started");
        const outcome = await (this.deps.run ?? runScript)({
          python, root: this.root, plugin: call.plugin, script: call.script, stdin, deadline, maxStdout, signal, now: this.now,
          ...(this.deps.certificates ? { certificates: { ...this.deps.certificates } } : {}),
          // Spawned: a run from here on, and something may have happened (the call's ledger). Never before.
          started: (exited) => { ledger.runs++; call.dispatched(); call.started(exited); },
        });
        if (outcome.leftover) ledger.leftovers++;
        if (outcome.ended === "unstarted" && outcome.why === "failed" && outcome.missing) {
          // python3 gone since it was found: not ready any more (status, doctor, its plugins degraded) until a run finds one.
          this.lost = python;
          return refuse(NO_PYTHON);
        }
        if (outcome.ended === "unstarted") return outcome.why === "failed" ? refuse(outcome.reason) : unstarted("before it started");
        ledger.stderrBytes += outcome.stderrBytes;
        if (outcome.ended === "exited") return { code: outcome.code, stdout: outcome.stdout };
        ledger.stopped++;
        throw new HouseholdError(
          outcome.why === "timeout" ? `its program ${id} did not finish within ${timeoutMs / 1000} s, and was stopped`
          : outcome.why === "output" ? `its program ${id} wrote more than ${maxStdout} bytes of output, and was stopped`
          : `its program ${id} was stopped`,
        );
      } finally { slot(); }
    } finally { own(); }
  }
}
