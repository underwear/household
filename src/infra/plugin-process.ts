import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, rmSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/*
 * One run of a plugin's program (p5-design.md §3.8, `ctx.process`): the IO only. Its script is written as `script.py`
 * into a new empty folder of its own, `<root>/<plugin>/<nonce>/` (mode 0700), and run there as
 * `<python3> -I -X utf8 <folder>/script.py`:
 * - no shell, and nothing but the script's path in argv (no script text: Linux's 128 KiB per-argument limit can't bite);
 * - `-I`: no `PYTHON*` variable, no user site-packages, neither the working folder nor the script's on the import path;
 * - `-X utf8`: its standard input and output are UTF-8 whatever the locale (none is passed);
 * - an environment of exactly `PATH` (a fixed system path and the interpreter's folder), `HOME` and `TMPDIR` (the run
 *   folder), nothing of the daemon's: no `HOUSEHOLD_*`, no plugin's or secret's variable, no `SSL_CERT_*` or proxy;
 * - its working folder is the run folder, removed with everything in it once it has exited.
 * It is stopped with `SIGKILL` at its deadline, when its signal aborts, or once its output passes its cap, and always
 * awaited: no direct child outlives its run. What it writes to its standard error is counted, never kept.
 */

/** The folder of every run's folder, under the plugins' folder: a dot name, so no plugin id is ever it. */
export const runsDir = (pluginsDir: string) => join(pluginsDir, ".run");

/** The fixed part of a run's `PATH`, after the interpreter's own folder. */
export const RUN_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/** The most of its standard error a run reads (counted beyond, never kept). */
export const STDERR_READ_BYTES = 64 * 1024;

/**
 * Empties the runs' folder (`<plugins>/.run/`), at the host's start before any plugin activates: what a killed daemon
 * left behind goes. A link or a file where the folder should be is removed, never followed. Never throws.
 */
export function sweepRuns(root: string): void {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* a run makes its own folder, refusing one it can't trust */ }
}

/** How a run ended. */
export type RunOutcome =
  | { ended: "exited"; code: number; stdout: Uint8Array; stderrBytes: number }
  /** Stopped (`SIGKILL`) before it exited: its deadline, its signal, or an output past its cap. */
  | { ended: "stopped"; why: "timeout" | "signal" | "output"; stderrBytes: number }
  /** It could not be started (its folder, its file, the interpreter): `reason` holds no path of the run. */
  | { ended: "unstarted"; reason: string };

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
  /** Told the child's exit promise as soon as it is started (the generation awaits it at its stop). */
  started?: (exited: Promise<unknown>) => void;
}

/** The environment a run gets: nothing of the daemon's. */
export function runEnvironment(python: string, folder: string): Record<string, string> {
  return { PATH: `${dirname(python)}:${RUN_PATH}`, HOME: folder, TMPDIR: folder };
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
  const now = spec.now ?? Date.now;
  let folder: string;
  try {
    mkdirSync(dirname(spec.root), { recursive: true, mode: 0o700 });
    realDirectory(spec.root);
    realDirectory(join(spec.root, spec.plugin));
    folder = join(spec.root, spec.plugin, randomBytes(16).toString("hex"));
    // New, empty, its own: made here, nothing in it but the script (written exclusively, a link never followed).
    mkdirSync(folder, { mode: 0o700 });
  } catch {
    return { ended: "unstarted", reason: "its run folder could not be made" };
  }
  try {
    try { await writeFile(join(folder, "script.py"), spec.script, { mode: 0o600, flag: "wx" }); } catch { return { ended: "unstarted", reason: "its script could not be written into its run folder" }; }
    if (spec.signal.aborted) return { ended: "stopped", why: "signal", stderrBytes: 0 };
    const left = spec.deadline - now();
    if (left <= 0) return { ended: "stopped", why: "timeout", stderrBytes: 0 };
    let child: ReturnType<typeof Bun.spawn<Blob, "pipe", "pipe">>;
    try {
      // Its input as one blob Bun feeds it: a script that exits without reading it is no failure.
      child = Bun.spawn(runArgv(spec.python, folder), { cwd: folder, env: runEnvironment(spec.python, folder), stdin: new Blob([spec.stdin]), stdout: "pipe", stderr: "pipe" });
    } catch {
      return { ended: "unstarted", reason: "python3 could not be started" };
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
      for (;;) {
        const { done, value } = await errReader.read();
        if (done) return;
        // Counted only: never kept, shown, logged or returned. Past what is read, it is not waited for.
        stderrBytes += value.byteLength;
        if (stderrBytes > STDERR_READ_BYTES) return;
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
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}
