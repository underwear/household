import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectCommand } from "./process";

/*
 * Household's own scripts in the host's python3 (the file helpers that open guest-writable folders without following
 * links, the Email connections' driver, the home remover), run the same way everywhere:
 * - isolated, `-I`: no `PYTHON*` variable, no user site-packages, and neither the working folder nor the script's on
 *   the import path, so nothing planted where the daemon runs (its working folder is `$HOME` under a systemd user
 *   service) is imported in place of a module of Python's;
 * - `-X utf8`: text is UTF-8 whatever the locale (none is passed);
 * - with a minimal environment of their own, never the daemon's: `PATH` and `HOME`, and OpenSSL's `SSL_CERT_FILE` and
 *   `SSL_CERT_DIR` when the daemon has them (the Email connections' driver verifies servers by the system's trust, which they move).
 *   No `HOUSEHOLD_*`, no plugin's, no secret's variable;
 * - in an empty folder made for the run, removed after it.
 */

/** What of the daemon's environment a script gets (see above). */
const PASSED = ["PATH", "HOME", "SSL_CERT_FILE", "SSL_CERT_DIR"] as const;

/** python3 with Household's flags, running `args` (`-c <script> …`). */
export const pythonCommand = (args: readonly string[]): string[] => ["python3", "-I", "-X", "utf8", ...args];

/** The environment a script gets, from the daemon's (`env`). */
export function pythonEnvironment(env: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  return Object.fromEntries(PASSED.flatMap((name) => (env[name] ? [[name, env[name]]] : [])));
}

/** A python3 process to start (its command, environment and empty working folder), and `done` to remove that folder after. */
export async function pythonProcess(args: readonly string[], env: Readonly<Record<string, string | undefined>> = process.env): Promise<{ command: string[]; env: Record<string, string>; cwd: string; done(): Promise<void> }> {
  const cwd = await mkdtemp(join(tmpdir(), "household-python-"));
  return { command: pythonCommand(args), env: pythonEnvironment(env), cwd, done: () => rm(cwd, { recursive: true, force: true }) };
}

/**
 * Runs `args` in python3 as above to its end, killed after `timeoutMs` (60 s) or when `signal` aborts; never throws (as
 * `runCommand`): one that cannot start fails with the reason in `stderr`. Its output trimmed.
 */
export async function runPython(
  args: readonly string[],
  { timeoutMs = 60_000, stdin, signal, env = process.env }: { timeoutMs?: number; stdin?: string | Uint8Array; signal?: AbortSignal; env?: Readonly<Record<string, string | undefined>> } = {},
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  let run;
  try { run = await pythonProcess(args, env); } catch (error) { return { ok: false, stdout: "", stderr: (error as Error).message }; }
  try {
    let proc;
    try {
      proc = Bun.spawn(run.command, { cwd: run.cwd, env: run.env, stdin: stdin === undefined ? "ignore" : typeof stdin === "string" ? new Blob([stdin]) : stdin, stdout: "pipe", stderr: "pipe", killSignal: "SIGKILL", signal });
    } catch (error) { return { ok: false, stdout: "", stderr: (error as Error).message }; }
    const result = await collectCommand(proc, { timeoutMs, signal });
    return { ok: result.ok, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
  } finally { await run.done().catch(() => {}); }
}
