import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/*
 * One run of a plugin's program (p5-design.md §3.8, `ctx.process`): the IO only. Its script is written as `script.py`
 * into a new empty folder of its own, `<root>/<plugin>/<nonce>/` (mode 0700), and run there as
 * `<python3> -I -X utf8 <folder>/script.py`:
 * - no shell, and nothing but the script's path in argv (no script text: Linux's 128 KiB per-argument limit can't bite);
 * - `-I`: no `PYTHON*` variable, no user site-packages, neither the working folder nor the script's on the import path;
 * - `-X utf8`: its standard input and output are UTF-8 whatever the locale (none is passed);
 * - an environment of exactly `PATH` (a fixed system path and the interpreter's folder), `HOME` and `TMPDIR` (the run
 *   folder), and OpenSSL's `SSL_CERT_FILE` and `SSL_CERT_DIR` when Household itself runs with them (core's own values,
 *   `RunCertificates`: a Python whose system trust store is only found through them verifies servers as Household's
 *   own scripts do); nothing else of the daemon's: no `HOUSEHOLD_*`, no plugin's or secret's variable, no proxy;
 * - its working folder is the run folder, removed with everything in it once it has exited.
 * It is stopped with `SIGKILL` at its deadline, when its signal aborts, or once its output passes its cap, and always
 * awaited: no direct child outlives its run. What it writes to its standard error is read to its end and counted,
 * never kept. The runs' folder is an absolute path (`runsRoot`), so the script's path holds wherever it runs.
 */

/** The folder of every run's folder, under the plugins' folder: a dot name, so no plugin id is ever it. */
export const runsDir = (pluginsDir: string) => join(pluginsDir, ".run");

/** The fixed part of a run's `PATH`, after the interpreter's own folder. */
export const RUN_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * The runs' folder as an absolute path, resolved once against the daemon's working folder (a relative state folder,
 * `HOUSEHOLD_STATE_DIR=scratch`): the script's file, argv, the working folder, `HOME`, `TMPDIR` and the cleanup all
 * name the same folder, whatever the child's working folder is.
 */
export const runsRoot = (root: string): string => resolve(root);

/**
 * Empties the runs' folder (`<plugins>/.run/`), at the host's start before any plugin activates: what a killed daemon
 * left behind goes. A link or a file where the folder should be is removed, never followed. Never throws: false when it
 * could not be emptied (the caller says so, with no path or error text).
 */
export function sweepRuns(root: string): boolean {
  try { rmSync(root, { recursive: true, force: true }); return true; } catch { return false; }
}

/** How a run ended; `leftover` when its folder could not be removed after it. */
export type RunOutcome = (
  | { ended: "exited"; code: number; stdout: Uint8Array; stderrBytes: number }
  /** Stopped (`SIGKILL`) after it started, before it exited: its deadline, its signal, or an output past its cap. */
  | { ended: "stopped"; why: "timeout" | "signal" | "output"; stderrBytes: number }
  /**
   * Never started: its deadline passed or its signal aborted first, or it could not be (its folder, its file, the
   * interpreter: `reason`, which holds no path of the run).
   */
  | { ended: "unstarted"; why: "timeout" | "signal" | "failed"; reason: string; /** The interpreter is not there any more (ENOENT). */ missing?: true }
) & { leftover?: true };

/**
 * Where OpenSSL finds its trusted certificates, as the daemon itself was started with them (`certificatesOf`): absolute
 * paths core chose, never a plugin's; none when the daemon has none.
 */
export interface RunCertificates {
  SSL_CERT_FILE?: string;
  SSL_CERT_DIR?: string;
}

/** The daemon's own `SSL_CERT_FILE` and `SSL_CERT_DIR` from `env` (where it starts): each only as an absolute path of plain characters. */
export function certificatesOf(env: Readonly<Record<string, string | undefined>>): RunCertificates {
  const out: RunCertificates = {};
  for (const name of ["SSL_CERT_FILE", "SSL_CERT_DIR"] as const) {
    const value = env[name];
    if (value && value.startsWith("/") && value.length <= 4096 && !/[\0-\x1f\x7f]/.test(value)) out[name] = value;
  }
  return out;
}

export interface RunSpec {
  /** The interpreter, an absolute path (resolved once at the host's start). */
  python: string;
  /** The runs' folder (`runsDir`). */
  root: string;
  plugin: string;
  script: string;
  /** Its standard input, whole (UTF-8 JSON). */
  stdin: string;
  /** When it is stopped, ms since the epoch on `now`'s clock. */
  deadline: number;
  maxStdout: number;
  signal: AbortSignal;
  now?: () => number;
  /**
   * Told, synchronously, the child's exit promise once it is spawned, and only then: from here on something may have
   * happened (the call's ledger), and the generation awaits it at its stop.
   */
  started?: (exited: Promise<unknown>) => void;
  /** Core's own `SSL_CERT_FILE`/`SSL_CERT_DIR` (`certificatesOf`), passed as they are; none: neither. */
  certificates?: RunCertificates;
}

/** The environment a run gets: its own folder and core's certificate paths, nothing else of the daemon's. */
export function runEnvironment(python: string, folder: string, certificates: RunCertificates = {}): Record<string, string> {
  const trust = Object.fromEntries((["SSL_CERT_FILE", "SSL_CERT_DIR"] as const).flatMap((name) => (certificates[name] ? [[name, certificates[name]]] : [])));
  return { PATH: `${dirname(python)}:${RUN_PATH}`, HOME: folder, TMPDIR: folder, ...trust };
}

/** The argv of a run: the interpreter, its flags, the script's path. */
export const runArgv = (python: string, folder: string): string[] => [python, "-I", "-X", "utf8", join(folder, "script.py")];

/**
 * A directory at `path` that is a real one (made 0700 when missing), never a link: one that is something else is
 * removed and made again. Throws when it can't be had.
 */
function realDirectory(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isDirectory()) return;
  if (stat) rmSync(path, { recursive: true, force: true });
  mkdirSync(path, { mode: 0o700 });
}

/** Runs one script to its end (see above). Never throws. */
export async function runScript(spec: RunSpec): Promise<RunOutcome> {
  const root = runsRoot(spec.root);
  let folder: string;
  try {
    mkdirSync(dirname(root), { recursive: true, mode: 0o700 });
    realDirectory(root);
    realDirectory(join(root, spec.plugin));
    folder = join(root, spec.plugin, randomBytes(16).toString("hex"));
    // New, empty, its own: made here, nothing in it but the script (written exclusively, a link never followed).
    mkdirSync(folder, { mode: 0o700 });
  } catch {
    return { ended: "unstarted", why: "failed", reason: "its run folder could not be made" };
  }
  let outcome: RunOutcome;
  try {
    outcome = await runIn(folder, spec);
  } finally {
    // A folder that can't be removed (its script took away its own write access, say) is said by the outcome.
    const removed = await rm(folder, { recursive: true, force: true }).then(() => true, () => false);
    if (!removed) outcome = { ...outcome!, leftover: true };
  }
  return outcome;
}

async function runIn(folder: string, spec: RunSpec): Promise<RunOutcome> {
  const now = spec.now ?? Date.now;
  try { await writeFile(join(folder, "script.py"), spec.script, { mode: 0o600, flag: "wx" }); } catch { return { ended: "unstarted", why: "failed", reason: "its script could not be written into its run folder" }; }
  if (spec.signal.aborted) return { ended: "unstarted", why: "signal", reason: "stopped before it started" };
  const left = spec.deadline - now();
  if (left <= 0) return { ended: "unstarted", why: "timeout", reason: "its deadline passed before it started" };
  let child: ReturnType<typeof Bun.spawn<Blob, "pipe", "pipe">>;
  try {
    // Its input as one blob Bun feeds it: a script that exits without reading it is no failure.
    child = Bun.spawn(runArgv(spec.python, folder), { cwd: folder, env: runEnvironment(spec.python, folder, spec.certificates), stdin: new Blob([spec.stdin]), stdout: "pipe", stderr: "pipe" });
  } catch (error) {
    // Gone since it was found (removed, its link broken): said, so the interpreter is looked for again.
    const missing = (error as { code?: unknown } | undefined)?.code === "ENOENT" || !existsSync(spec.python);
    return { ended: "unstarted", why: "failed", reason: "python3 could not be started", ...(missing ? { missing: true as const } : {}) };
  }
  spec.started?.(child.exited);
  let why: "timeout" | "signal" | "output" | undefined;
  const kill = (reason: "timeout" | "signal" | "output") => {
    why ??= reason;
    try { child.kill("SIGKILL"); } catch { /* exited already */ }
  };
  const timer = setTimeout(() => kill("timeout"), left);
  const abort = () => kill("signal");
  spec.signal.addEventListener("abort", abort, { once: true });
  if (spec.signal.aborted) abort();
  const chunks: Uint8Array[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  const outReader = child.stdout.getReader();
  const errReader = child.stderr.getReader();
  const out = (async () => {
    for (;;) {
      const { done, value } = await outReader.read();
      if (done) return;
      stdoutBytes += value.byteLength;
      if (stdoutBytes > spec.maxStdout) { kill("output"); return; }
      chunks.push(value);
    }
  })().catch(() => {});
  const err = (async () => {
    // Read to its end and discarded, every byte counted: never kept, shown, logged or returned. A pipe left unread
    // would fill (64 KiB on Linux) and block the script in its write until its deadline.
    for (;;) {
      const { done, value } = await errReader.read();
      if (done) return;
      stderrBytes += value.byteLength;
    }
  })().catch(() => {});
  let code: number;
  try {
    code = await child.exited;
    clearTimeout(timer);
    spec.signal.removeEventListener("abort", abort);
    // Its pipes once it has exited: a child of its own may hold them open, so they are waited for until its deadline
    // or its signal only; output cut short that way is no output (a stop).
    let wait: ReturnType<typeof setTimeout> | undefined;
    let stop: (() => void) | undefined;
    const drained = await Promise.race([Promise.all([out, err]).then(() => true), new Promise<boolean>((resolve) => {
      stop = () => resolve(false);
      wait = setTimeout(stop, Math.max(0, spec.deadline - now()));
      spec.signal.addEventListener("abort", stop, { once: true });
      if (spec.signal.aborted) stop();
    })]);
    clearTimeout(wait);
    if (stop) spec.signal.removeEventListener("abort", stop);
    if (!drained) why ??= spec.signal.aborted ? "signal" : "timeout";
  } finally {
    clearTimeout(timer);
    spec.signal.removeEventListener("abort", abort);
    void outReader.cancel().catch(() => {});
    void errReader.cancel().catch(() => {});
  }
  if (why) return { ended: "stopped", why, stderrBytes };
  const stdout = new Uint8Array(stdoutBytes);
  let at = 0;
  for (const chunk of chunks) { stdout.set(chunk, at); at += chunk.byteLength; }
  return { ended: "exited", code, stdout, stderrBytes };
}
