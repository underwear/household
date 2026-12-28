import type { SigninVm } from "../../core/credential-source";
import { HouseholdError } from "../../core/errors";
import { STORE_MAX_BYTES } from "./auth";

/*
 * A ChatGPT device sign-in inside a throwaway VM of the Codex image (P6.4b): Codex's own `login --device-auth` runs in
 * one long exec (the device code lives 15 minutes), its output going to a log in the VM that the host reads, bounded,
 * until it shows the device page and its code; once it exits 0 the store it wrote is read back, bounded. The host never
 * hands the owner anything Codex printed: the link is the pinned page (`DEVICE_PAGE`), the code one of the measured
 * shape, and a prompt with anything else in it (another link, a second code) is refused in fixed words.
 */

/** The device page Codex's login sends the owner to (measured, codex-cli 0.178.0): the only link Household shows. */
export const DEVICE_PAGE = "https://auth.openai.com/codex/device";
/** Where the sign-in's Codex keeps its store in the VM (its `CODEX_HOME`), and its log: fixed, and in the VM only. */
export const LOGIN_FOLDER = "/home/agent/.household-signin";
export const LOGIN_LOG = "/home/agent/.household-signin.log";
/** Codex's own device sign-in, as Household always ran it: the arguments exactly, TOML quotes included. */
export const LOGIN_ARGS = ["-c", 'forced_login_method="chatgpt"', "-c", 'cli_auth_credentials_store="file"', "login", "--device-auth"] as const;
/** A device code as Codex prints it (measured, `FRZT-9KQ2M`): four capitals or digits, a hyphen, four or five more. */
export const DEVICE_CODE = /^[A-Z0-9]{4}-[A-Z0-9]{4,5}$/;
/** How long the login's exec may run: past the device code's 15 minutes, inside the VM's 20. */
export const LOGIN_EXEC_MS = 16 * 60_000;
/** How long Codex has to show its prompt, and how often its log is read meanwhile. */
const PROMPT_MS = 30_000;
const POLL_MS = 500;
/** The most of the log read at a time (a prompt is a few hundred bytes). */
const LOG_MAX = 8 * 1024;

/**
 * The guest-side driver (run as `bun -e`): Codex's login with `LOGIN_ARGS`, its `CODEX_HOME` the sign-in folder (0700),
 * both its streams into the log (0600), nothing else of the VM's env but the path, home, language and proxies. Exits
 * with Codex's own status (1 when it could not start, or was killed).
 */
export function loginDriver(folder: string = LOGIN_FOLDER, log: string = LOGIN_LOG, command: readonly string[] = ["codex"]): string {
  return `
const fs = require("node:fs"), { spawn } = require("node:child_process");
const folder = ${JSON.stringify(folder)}, log = ${JSON.stringify(log)};
const command = ${JSON.stringify(command)}, args = ${JSON.stringify(LOGIN_ARGS)};
let out;
try {
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  out = fs.openSync(log, "w", 0o600);
} catch { process.exit(1); }
const env = { CODEX_HOME: folder };
for (const name of ["PATH", "HOME", "LANG", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"]) if (process.env[name]) env[name] = process.env[name];
let child;
try { child = spawn(command[0], [...command.slice(1), ...args], { cwd: folder, env, stdio: ["ignore", out, out] }); } catch { process.exit(1); }
child.on("error", () => process.exit(1));
child.on("exit", (code) => process.exit(code === 0 ? 0 : 1));
process.on("SIGTERM", () => { try { child.kill("SIGTERM"); } catch {} });
`;
}

// Terminal colour codes, which start with the ESC control character.
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/**
 * What Codex's login has printed so far, read strictly (P6.4b H3): the device prompt once it is complete (the pinned
 * page alone on its line, one code of the measured shape alone on its line); `refused` when it shows anything else a
 * person could be sent to or asked to enter (another link, the page decorated, a second code); undefined while it is
 * not complete yet (a read can come between its lines).
 */
export function devicePrompt(output: string): { url: string; code: string } | "refused" | undefined {
  const text = output.replace(ANSI, "");
  // What is still being written (no line break after it yet) is judged once its line is whole.
  const whole = text.slice(0, text.lastIndexOf("\n") + 1);
  // Anything after the last line break is a line still being written: nothing is accepted until it is whole (it may be
  // a second link or code that would refuse the prompt).
  if (text.slice(whole.length).trim()) return undefined;
  const links = whole.match(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi) ?? [];
  if (links.some((link) => link !== DEVICE_PAGE)) return "refused";
  const lines = whole.split(/\r?\n/).map((line) => line.trim());
  // The page alone on its line: a link inside a sentence (decorated, or a different line) is no prompt to pass on.
  if (links.length && !lines.includes(DEVICE_PAGE)) return "refused";
  const codes = new Set(whole.match(/\b[A-Z0-9]{3,}-[A-Z0-9]{3,}\b/g) ?? []);
  if (codes.size > 1) return "refused";
  const code = lines.find((line) => DEVICE_CODE.test(line));
  if (codes.size === 1 && code === undefined) return "refused";
  return links.length && code !== undefined ? { url: DEVICE_PAGE, code } : undefined;
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** A device sign-in under way in its VM: what to show, and its end (the store Codex wrote, read back; undefined: none). */
export interface VmDeviceLogin {
  prompt: { url: string; code: string };
  /** Settles once Codex's login has exited: the store it saved (bounded, strict), or undefined when it did not finish. */
  finished: Promise<string | undefined>;
}

/**
 * Starts Codex's device sign-in in `vm` and resolves once it shows its prompt (within 30 s), or rejects in fixed words:
 * it never showed one, or it showed one Household won't pass on. `signal` (a cancel, a removal, the stop) ends the wait.
 */
export async function vmDeviceLogin(vm: SigninVm, signal: AbortSignal, options: { pollMs?: number; promptMs?: number; folder?: string; log?: string } = {}): Promise<VmDeviceLogin> {
  const folder = options.folder ?? LOGIN_FOLDER, log = options.log ?? LOGIN_LOG;
  let exited = false;
  const login = vm.exec(["bun", "-e", loginDriver(folder, log)], undefined, LOGIN_EXEC_MS, { maxOutput: 1024 })
    .then((ran) => ran.ok, () => false)
    .finally(() => { exited = true; });
  const until = Date.now() + (options.promptMs ?? PROMPT_MS);
  for (;;) {
    if (signal.aborted) throw new HouseholdError("this ChatGPT sign-in was replaced or cancelled; no key was saved");
    const read = await vm.exec(["cat", log], undefined, 5_000, { maxOutput: LOG_MAX }).catch(() => undefined);
    const prompt = read?.ok ? devicePrompt(read.output) : undefined;
    if (prompt === "refused") throw new HouseholdError("Codex showed a sign-in prompt Household does not pass on (an unexpected link or code); no sign-in was started. Start again.");
    if (prompt) {
      const finished = login.then(async (ok) => {
        if (!ok) return undefined;
        const store = await vm.exec(["cat", `${folder}/auth.json`], undefined, 10_000, { maxOutput: STORE_MAX_BYTES }).catch(() => undefined);
        return store?.ok && store.output.length ? store.output : undefined;
      });
      return { prompt, finished };
    }
    if (exited || Date.now() >= until) throw new HouseholdError("Codex did not start a ChatGPT sign-in; no key was saved. Start again.");
    await sleep(options.pollMs ?? POLL_MS, signal);
  }
}
