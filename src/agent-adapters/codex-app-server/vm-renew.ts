import type { SigninVm } from "../../core/credential-source";
import { STORE_MAX_BYTES } from "./auth";
import type { ExchangeOutcome } from "./renewals";

/*
 * A ChatGPT sign-in's renewal inside a throwaway VM of the Codex image (P6.4a): the store goes in by stdin (never on a
 * command line), Codex's own app-server exchanges its refresh token (`account/read {refreshToken: true}`), and the store
 * it rewrote comes back as the output of a `cat`, bounded. Paths are absolute: nothing relies on the VM's env.
 *
 * Completion is told by a marker the driver writes only once Codex (its whole process group) is gone: its word and
 * whether the store changed. Without the marker the host can't tell whether Codex is still writing, so every candidate
 * it reads back is checked (the caller's `accept`: a valid store of the key's account, other than what went in) and a
 * read that isn't one is tried again, within the renewal's deadline.
 *
 * The budget, from the dispatch (the stop's lease wait is 100 s from its signal, and no dispatch follows a signal):
 * the driver's exec at most `DRIVER_EXEC_MS` + msb's own 5 s; the marker and the read-backs until `RECOVERY_MS`, every
 * exec's timeout cut to what is left less msb's margin; the write and its sync after that (renewals.ts, `SAVE_MS`).
 */

/** Where the renewal's Codex keeps the store in the VM (its `CODEX_HOME`): fixed, and in the VM only. */
export const RENEW_FOLDER = "/home/agent/.household-renew";
/** The driver's completion marker in that folder, written (atomically) only once Codex is gone. */
export const DONE_MARKER = ".household-done";

/**
 * What Codex is run with: Household's own sign-in, from the file, and nothing it doesn't need (plugin listings, update
 * checks: measured offline, P6.4a M6; the exchange needs only auth.openai.com).
 */
export const RENEW_CODEX_ARGS = [
  "app-server", "--stdio",
  "-c", 'forced_login_method="chatgpt"', "-c", 'model_provider="openai"', "-c", 'cli_auth_credentials_store="file"',
  "-c", "features.plugins=false", "-c", "features.remote_plugin=false", "-c", "features.apps=false", "-c", "check_for_update_on_startup=false",
] as const;

/** How long the guest gives the exchange before it stops Codex; it then reaps the group (at most 8 s) and says so. */
export const GUEST_DEADLINE_MS = 30_000;
/** The driver's exec: the guest's deadline, its reaping and Bun's start, with room to spare. */
export const DRIVER_EXEC_MS = 45_000;
/** From the dispatch, how long the marker and the read-backs may take in all: 20 s are kept for the write after. */
export const RECOVERY_MS = 75_000;
/** msb's own margin on every exec (`MicrosandboxRuntime.exec`: its timeout + 5 s), and a second more. */
const EXEC_MARGIN_MS = 6_000;
/** Kept for the read-backs while the marker is waited for. */
const READS_RESERVE_MS = 20_000;
const POLL_MS = 1_000;
/** What the driver may print (one word) and what a marker may hold. */
const WORD_MAX = 256;

/** The status words the driver prints, and nothing else. */
export type DriverStatus = "undispatched" | "done" | "failed" | "uncertain";

/**
 * The guest-side driver (run as `bun -e`): writes stdin to `<folder>/auth.json` (0600), runs Codex's app-server in its
 * own process group, asks for one forced refresh, then stops and reaps the whole group (the image's `codex` is a wrapper
 * whose child is the real writer). Once the group is gone it writes the completion marker (`{word, changed}`, renamed
 * into place) and prints one word: `undispatched` (Codex never started: nothing was sent), `done` (Codex answered a
 * ChatGPT account), `failed` (it answered otherwise, or exited), `uncertain` (the inner deadline hit, or the group
 * would not go: no marker then). Nothing Codex prints is passed on.
 */
export function refreshDriver(folder: string = RENEW_FOLDER, deadlineMs: number = GUEST_DEADLINE_MS, command: readonly string[] = ["codex"]): string {
  return `
const fs = require("node:fs"), { spawn } = require("node:child_process"), readline = require("node:readline");
const folder = ${JSON.stringify(folder)}, deadline = ${deadlineMs}, max = ${STORE_MAX_BYTES};
const store = folder + "/auth.json", marker = folder + "/${DONE_MARKER}";
const command = ${JSON.stringify(command)}, args = ${JSON.stringify(RENEW_CODEX_ARGS)};
const say = (word) => { process.stdout.write(word + "\\n"); process.exit(0); };
const mark = (word) => {
  let changed = true;
  try { changed = !fs.readFileSync(store).equals(input); } catch {}
  try { fs.writeFileSync(marker + ".tmp", JSON.stringify({ word, changed }), { mode: 0o600 }); fs.renameSync(marker + ".tmp", marker); } catch {}
};
let input;
try { input = fs.readFileSync(0); } catch { say("undispatched"); }
if (!input || input.length === 0 || input.length > max) say("undispatched");
try {
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  fs.writeFileSync(store, input, { mode: 0o600, flag: "wx" });
} catch { say("undispatched"); }
const env = { CODEX_HOME: folder };
for (const name of ["PATH", "HOME", "LANG", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"]) if (process.env[name]) env[name] = process.env[name];
// The RPC's phase, advanced before each send: one initialize, one forced account read, then nothing (a repeated or late
// reply, or one after the shutdown began, is ignored: the refresh token is exchanged once).
let child, started = false, status, rpc = "init";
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
  if (!(await reap())) say("uncertain");
  mark(word);
  say(word);
}
const never = () => { mark("undispatched"); say("undispatched"); };
try {
  child = spawn(command[0], [...command.slice(1), ...args], { cwd: folder, env, detached: true, stdio: ["pipe", "pipe", "ignore"] });
} catch { never(); }
child.on("error", () => { if (!started) never(); else void finish("failed"); });
child.on("spawn", () => { started = true; });
child.on("exit", () => { if (started) void finish("failed"); });
child.stdin.on("error", () => {});
const timer = setTimeout(() => { void finish("uncertain"); }, deadline);
const send = (packet) => { try { child.stdin.write(JSON.stringify(packet) + "\\n"); } catch {} };
readline.createInterface({ input: child.stdout }).on("line", (line) => {
  if (status) return;
  if (line.length > 1024 * 1024) return void finish("failed");
  let packet;
  try { packet = JSON.parse(line); } catch { return void finish("failed"); }
  if (packet.method !== undefined && packet.id !== undefined) {
    send({ id: packet.id, error: { code: -32601, message: "Auth-only client" } });
    return void finish("failed");
  }
  if (packet.id === 1 && rpc === "init") {
    rpc = "read";
    if (packet.error) return void finish("failed");
    send({ method: "initialized", params: {} });
    send({ id: 2, method: "account/read", params: { refreshToken: true } });
  } else if (packet.id === 2 && rpc === "read") {
    rpc = "done";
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

/** A completion marker's content, when it is one. */
export function parseMarker(text: string): { word: DriverStatus; changed: boolean } | undefined {
  try {
    const marker: unknown = JSON.parse(text);
    if (typeof marker !== "object" || marker === null) return undefined;
    const { word, changed } = marker as { word?: unknown; changed?: unknown };
    const status = typeof word === "string" ? driverStatus(word) : undefined;
    return status && typeof changed === "boolean" ? { word: status, changed } : undefined;
  } catch { return undefined; }
}

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

export interface ExchangeOptions {
  /** Whether a candidate read back is the rotated store: valid, of the key's account, other than what went in. */
  accept(candidate: string): boolean;
  /** When recovery ends (epoch ms): `RECOVERY_MS` after the dispatch unless given (tests). */
  deadline?: number;
  folder?: string;
  now?(): number;
  pollMs?: number;
}

/**
 * The exchange in `vm` with `input`, and the recovery of what Codex wrote (H9). Nothing was sent when the exec was
 * refused right before it ran (its guard, or the VM closed), or when a driver that completed says Codex never started
 * (its exit and word, or its marker). Otherwise the token may have rotated, and it is run once only:
 * - the marker is waited for (bounded): with it, an unchanged store is a certain outcome (nothing to save);
 * - candidates are read back (bounded, strict) until one is `accept`ed, within the deadline: one that isn't (the old
 *   bytes, half a file, another account's, nothing) is tried again;
 * - none accepted: `uncertain` (the caller says so in fixed words). The removal signal (`guard.signal`) ends it all.
 */
export async function vmExchange(vm: SigninVm, input: string, guard: { still(): boolean; signal: AbortSignal }, options: ExchangeOptions): Promise<ExchangeOutcome> {
  const folder = options.folder ?? RENEW_FOLDER;
  const now = options.now ?? Date.now;
  const deadline = options.deadline ?? now() + RECOVERY_MS;
  const left = () => deadline - now();
  const timeout = (cap: number, reserve = 0) => Math.min(cap, left() - EXEC_MARGIN_MS - reserve);
  let ran: Awaited<ReturnType<SigninVm["exec"]>> | undefined;
  try {
    ran = await vm.exec(["bun", "-e", refreshDriver(folder)], input, Math.max(1000, timeout(DRIVER_EXEC_MS)), { still: guard.still, signal: guard.signal, maxOutput: WORD_MAX });
  } catch { ran = undefined; }
  if (ran?.unrun) return { dispatched: false, refused: true, ran: false };
  // Trusted only from a driver that completed (its exit 0 and exactly that word).
  if (ran?.ok && driverStatus(ran.output) === "undispatched") return { dispatched: false, refused: false, ran: true };
  const read = async (path: string, cap: number, max: number, reserve = 0) => {
    const ms = timeout(cap, reserve);
    if (ms < 1000 || guard.signal.aborted) return undefined;
    try {
      const back = await vm.exec(["cat", path], undefined, ms, { signal: guard.signal, maxOutput: max });
      return back.ok ? back.output : undefined;
    } catch { return undefined; }
  };
  let marker: ReturnType<typeof parseMarker>;
  for (let first = true; !marker && !guard.signal.aborted && timeout(5000, READS_RESERVE_MS) >= 1000; first = false) {
    if (!first) await pause(options.pollMs ?? POLL_MS, guard.signal);
    const text = await read(`${folder}/${DONE_MARKER}`, 5000, WORD_MAX, READS_RESERVE_MS);
    marker = text === undefined ? undefined : parseMarker(text);
  }
  if (marker && !marker.changed) {
    // The driver's own word against its marker's: when they disagree (or its exec failed), when Codex said a forced
    // refresh succeeded yet the file is unchanged, or the exchange timed out (a reaped writer stops the file changing,
    // but the provider may have rotated already): one bounded, checked read looks for a rotated store before cleanup.
    const said = ran?.ok ? driverStatus(ran.output) : undefined;
    if (said !== marker.word || marker.word === "uncertain" || marker.word === "done") {
      const candidate = await read(`${folder}/auth.json`, 10_000, STORE_MAX_BYTES);
      if (candidate !== undefined && options.accept(candidate)) return { dispatched: true, readBack: candidate, uncertain: false };
    }
    if (marker.word === "undispatched") return { dispatched: false, refused: false, ran: true };
    // Timed out with nothing recovered: a rotation may have happened that no file shows (said in fixed words).
    return { dispatched: true, uncertain: marker.word === "uncertain" };
  }
  for (let first = true; !guard.signal.aborted && timeout(10_000) >= 1000; first = false) {
    if (!first) await pause(options.pollMs ?? POLL_MS, guard.signal);
    const candidate = await read(`${folder}/auth.json`, 10_000, STORE_MAX_BYTES);
    if (candidate !== undefined && options.accept(candidate)) return { dispatched: true, readBack: candidate, uncertain: false };
    // A complete driver whose store changed into something that isn't the rotated store: reading again won't help.
    if (marker && candidate !== undefined) break;
  }
  return { dispatched: true, uncertain: true };
}

/** What of the store the renewal VM still holds goes (best effort; the VM itself is removed next). */
export async function vmCleanup(vm: SigninVm, folder: string = RENEW_FOLDER): Promise<boolean> {
  try { return (await vm.exec(["rm", "-rf", folder], undefined, 10_000, { maxOutput: 1024 })).ok; } catch { return false; }
}
