import type { SigninVm } from "../../core/credential-source";
import { STORE_MAX_BYTES } from "./auth";
import type { ExchangeOutcome } from "./renewals";

/*
 * A ChatGPT sign-in's renewal inside a throwaway VM of the Codex image (P6.4a): the store goes in by stdin (never on a
 * command line), Codex's own app-server exchanges its refresh token (`account/read {refreshToken: true}`), and the store
 * it rewrote comes back as the output of a `cat`, bounded. Paths are absolute: nothing relies on the VM's env.
 */

/** Where the renewal's Codex keeps the store in the VM (its `CODEX_HOME`): fixed, and in the VM only. */
export const RENEW_FOLDER = "/home/agent/.household-renew";

/**
 * What Codex is run with: Household's own sign-in, from the file, and nothing it doesn't need (plugin listings, update
 * checks: measured offline, P6.4a M6; the exchange needs only auth.openai.com).
 */
export const RENEW_CODEX_ARGS = [
  "app-server", "--stdio",
  "-c", 'forced_login_method="chatgpt"', "-c", 'model_provider="openai"', "-c", 'cli_auth_credentials_store="file"',
  "-c", "features.plugins=false", "-c", "features.remote_plugin=false", "-c", "features.apps=false", "-c", "check_for_update_on_startup=false",
] as const;

/** How long the guest gives the exchange before it stops Codex (the exec's own limit is longer: `RENEW_EXEC_MS`). */
export const GUEST_DEADLINE_MS = 40_000;
export const RENEW_EXEC_MS = 60_000;
/** What one read-back of the store waits, how many there are, and the pause between them (H9). */
const READ_BACK_MS = 10_000;
const READ_BACKS = 3;
const READ_BACK_PAUSE_MS = 2_000;

/** The status words the driver prints, and nothing else. */
export type DriverStatus = "undispatched" | "done" | "failed" | "uncertain";

/**
 * The guest-side driver (run as `bun -e`): writes stdin to `<folder>/auth.json` (0600), runs Codex's app-server in its
 * own process group, asks for one forced refresh, then stops and reaps the whole group (the image's `codex` is a wrapper
 * whose child is the real writer) before it prints one status word: `undispatched` (Codex never started: nothing was
 * sent), `done` (Codex answered a ChatGPT account), `failed` (it answered otherwise, or exited), `uncertain` (the inner
 * deadline hit). Nothing Codex prints is passed on.
 */
export function refreshDriver(folder: string = RENEW_FOLDER, deadlineMs: number = GUEST_DEADLINE_MS, command: readonly string[] = ["codex"]): string {
  return `
const fs = require("node:fs"), { spawn } = require("node:child_process"), readline = require("node:readline");
const folder = ${JSON.stringify(folder)}, deadline = ${deadlineMs}, max = ${STORE_MAX_BYTES};
const command = ${JSON.stringify(command)}, args = ${JSON.stringify(RENEW_CODEX_ARGS)};
const say = (word) => { process.stdout.write(word + "\\n"); process.exit(0); };
let input;
try { input = fs.readFileSync(0); } catch { say("undispatched"); }
if (!input || input.length === 0 || input.length > max) say("undispatched");
try {
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  fs.writeFileSync(folder + "/auth.json", input, { mode: 0o600, flag: "wx" });
} catch { say("undispatched"); }
const env = { CODEX_HOME: folder };
for (const name of ["PATH", "HOME", "LANG", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"]) if (process.env[name]) env[name] = process.env[name];
let child, started = false, status;
const group = (signal) => { try { process.kill(-child.pid, signal); } catch {} };
const alive = () => { try { process.kill(-child.pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function reap() {
  try { child.stdin.end(); } catch {}
  group("SIGTERM");
  for (let i = 0; i < 30 && alive(); i++) await sleep(100);
  if (alive()) group("SIGKILL");
  for (let i = 0; i < 50 && alive(); i++) await sleep(100);
  return !alive();
}
async function finish(word) {
  if (status) return;
  status = word;
  clearTimeout(timer);
  const gone = await reap();
  say(gone ? word : "uncertain");
}
try {
  child = spawn(command[0], [...command.slice(1), ...args], { cwd: folder, env, detached: true, stdio: ["pipe", "pipe", "ignore"] });
} catch { say("undispatched"); }
child.on("error", () => { if (!started) say("undispatched"); else void finish("failed"); });
child.on("spawn", () => { started = true; });
child.on("exit", () => { if (started) void finish("failed"); });
child.stdin.on("error", () => {});
const timer = setTimeout(() => { void finish("uncertain"); }, deadline);
const send = (packet) => { try { child.stdin.write(JSON.stringify(packet) + "\\n"); } catch {} };
readline.createInterface({ input: child.stdout }).on("line", (line) => {
  if (line.length > 1024 * 1024) return void finish("failed");
  let packet;
  try { packet = JSON.parse(line); } catch { return void finish("failed"); }
  if (packet.method !== undefined && packet.id !== undefined) {
    send({ id: packet.id, error: { code: -32601, message: "Auth-only client" } });
    return void finish("failed");
  }
  if (packet.id === 1) {
    if (packet.error) return void finish("failed");
    send({ method: "initialized", params: {} });
    send({ id: 2, method: "account/read", params: { refreshToken: true } });
  } else if (packet.id === 2) {
    void finish(!packet.error && packet.result && packet.result.account && packet.result.account.type === "chatgpt" ? "done" : "failed");
  }
});
send({ id: 1, method: "initialize", params: { clientInfo: { name: "household_auth", title: "Household auth", version: "0.1.0" } } });
`;
}

/** The driver's status word in `output`, when it is exactly one. */
export function driverStatus(output: string): DriverStatus | undefined {
  const word = output.trim();
  return word === "undispatched" || word === "done" || word === "failed" || word === "uncertain" ? word : undefined;
}

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

/**
 * The exchange in `vm` with `input`, and the recovery of what Codex wrote (H9): refused right before it ran (its guard,
 * or the VM closed), or the driver says Codex never started: nothing was sent. Anything else (any status, a partial or
 * missing answer, a thrown exec) may have rotated the token: the store is read back, whole and bounded, up to three
 * times. The exchange itself is never run twice. The removal signal (`guard.signal`) ends both.
 */
export async function vmExchange(vm: SigninVm, input: string, guard: { still(): boolean; signal: AbortSignal }, folder: string = RENEW_FOLDER): Promise<ExchangeOutcome> {
  let ran: Awaited<ReturnType<SigninVm["exec"]>> | undefined;
  try {
    ran = await vm.exec(["bun", "-e", refreshDriver(folder)], input, RENEW_EXEC_MS, { still: guard.still, signal: guard.signal, maxOutput: 256 });
  } catch { ran = undefined; }
  if (ran?.unrun) return { dispatched: false, refused: true };
  if (ran && driverStatus(ran.output) === "undispatched") return { dispatched: false, refused: false };
  for (let attempt = 0; attempt < READ_BACKS && !guard.signal.aborted; attempt++) {
    if (attempt) await pause(READ_BACK_PAUSE_MS, guard.signal);
    if (guard.signal.aborted) break;
    let back: Awaited<ReturnType<SigninVm["exec"]>> | undefined;
    try { back = await vm.exec(["cat", `${folder}/auth.json`], undefined, READ_BACK_MS, { signal: guard.signal, maxOutput: STORE_MAX_BYTES }); } catch { back = undefined; }
    if (back?.ok && back.output.length > 0) return { dispatched: true, readBack: back.output };
  }
  return { dispatched: true };
}

/** What of the store the renewal VM still holds goes (best effort; the VM itself is removed next). */
export async function vmCleanup(vm: SigninVm, folder: string = RENEW_FOLDER): Promise<boolean> {
  try { return (await vm.exec(["rm", "-rf", folder], undefined, 10_000, { maxOutput: 1024 })).ok; } catch { return false; }
}
