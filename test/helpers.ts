import { afterAll, beforeEach, mock, setDefaultTimeout } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import osDefault, * as osModule from "node:os";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { SourceUse, SubscriptionMarker } from "../src/core/agent";
import { channelKey, inboxKey, parsePlaceKey, petPlaceKey } from "../src/core/channels";
import type { Clock } from "../src/core/clock";
import { HouseholdError } from "../src/core/errors";
import type { Household } from "../src/core/household";
import { MicrosandboxStorageWatch } from "../src/infra/microsandbox-paths";

// Preloaded (bunfig.toml) for every run, local and CI alike: a test with no timeout of its own may take 25 s, not bun's
// default 5 s (heavy ones, spawning processes or booting a fake daemon, pass the 5 s on a slow CI runner). A real hang
// still fails, at this bound. Bun 1.4 does not read a timeout from bunfig.toml's [test], so it is set here.
setDefaultTimeout(25_000);

// Tests must not see the environment of the machine running them: inside a Household bot's VM, its proxy
// would capture the tests' local HTTPS servers and its HOUSEHOLD_* launch settings would reach the bridges
// under test. Opt-in QA settings stay.
for (const name of Object.keys(process.env)) {
  const proxy = /^(https?|all|no)_proxy$/i.test(name);
  const household = name.startsWith("HOUSEHOLD_") && !name.startsWith("HOUSEHOLD_QA_") && !["HOUSEHOLD_PRIVATE_BACKUP", "HOUSEHOLD_NATIVE_ADAPTER_SMOKE"].includes(name);
  if (proxy || household) delete process.env[name];
}

// The run's temp tree: household-test-XXXXXX in this user's temp dir, with the run's pid in it (RUN_OWNER_FILE; not in
// its name, which would lengthen the control sockets' paths under it past macOS's 104 bytes). Several runs share that
// dir (three CI runners and the live Household on one Mac, nested `bun test` runs of the tests themselves), and a run
// that ends without its cleanup (killed with SIGKILL, a crash) leaves its tree, often over a GB. So before its own tree
// is made, a run removes the trees of runs that are gone: by name, age and owner, never by a plain glob (see
// sweepStaleTrees).

/** How long a run's tree goes untouched before a later run may take it for left behind: far more than any run lasts. */
export const STALE_TREE_MS = 3 * 60 * 60 * 1000;

/** A run's tree (`household-test-XXXXXX`), or one being removed (`<tree>.removing-<pid of its remover>-<ms>`). */
const RUN_TREE = /^household-test-[A-Za-z0-9_]{6}(?:\.removing-([1-9][0-9]*)-([0-9]+))?$/;

/** In a run's tree: the pid of the run whose it is. */
export const RUN_OWNER_FILE = ".owner-pid";

/**
 * This user's temp dir as the run found it, before TMPDIR points into the run's own tree (below): what runs share
 * goes there, a lock that keeps concurrent runs on one machine apart (the gate's mail ports) for one.
 */
export const SHARED_TMP = tmpdir();

sweepStaleTrees(SHARED_TMP);
const root = mkdtempSync(join(SHARED_TMP, "household-test-"));
writeFileSync(join(root, RUN_OWNER_FILE), `${process.pid}\n`);

// Everything else the run puts in a temp folder goes into its tree too: TMPDIR is a folder in it, for os.tmpdir() (the
// tests' own temp folders, and the code under test's: its python runs, image exports, update stagings) and for every
// process the run starts. Removed with the tree, swept with it when the run is killed, never left in the user's temp
// dir beside it (those leaked when a test timed out before its cleanup, or its rm met a folder locked chmod 000).
// Made again whenever os.tmpdir() names it and before each test: `--rerun-each` removes the tree between reruns, and a
// test file's module code (a temp folder made at its top) runs again before the next rerun's first test. The opt-in
// end-to-end runs keep the machine's (Docker, microsandbox), as they keep its home.
const runTmp = join(root, "tmp");

// Tests must not write into the home folder of whoever runs them either: its ~/.codex or ~/.claude holds a real
// sign-in. The run gets a home of its own in its temp tree, with no Codex, Claude or XDG folder of the machine's: in
// HOME, for what the tests start; in os.homedir() (`node:os` and `os`, mocked: Bun's own keeps the home the process
// started with); and for a Bun.spawn or Bun.spawnSync without `env`, which would get the environment the process
// started with, not process.env. The guard in afterAll is the backstop. The opt-in end-to-end tests drive the
// machine's own Docker, microsandbox and Claude, which need its home: those runs keep it, unguarded.
const testHome = join(root, "home");
const realHome = homedir();
const keepsRealHome = ["E2E_MICROVM", "E2E_CLAUDE_TMUX", "HOUSEHOLD_NATIVE_ADAPTER_SMOKE"].some(name => process.env[name]);
const realHomeBefore = keepsRealHome ? undefined : homeEntries(realHome);
if (!keepsRealHome) {
  mkdirSync(runTmp);
  process.env.TMPDIR = runTmp;
  beforeEach(() => { mkdirSync(runTmp, { recursive: true }); });
  mkdirSync(testHome, { recursive: true });
  process.env.HOME = testHome;
  for (const name of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) delete process.env[name];
  const home = () => process.env.HOME ?? testHome;
  const systemTmpdir = osModule.tmpdir;
  // The run's TMPDIR made again as os.tmpdir() names it (above). ESM imports only: Bun's require("os").tmpdir is read-only.
  const tmp = () => { if (process.env.TMPDIR === runTmp) mkdirSync(runTmp, { recursive: true }); return systemTmpdir(); };
  osDefault.homedir = home; // require("os"), for what is not ESM
  const os = () => ({ ...osModule, default: { ...osDefault, homedir: home, tmpdir: tmp }, homedir: home, tmpdir: tmp });
  mock.module("node:os", os);
  mock.module("os", os);
  const { spawn, spawnSync } = Bun;
  Object.assign(Bun, {
    spawn: (...args: unknown[]) => Reflect.apply(spawn, Bun, withEnv(args)),
    spawnSync: (...args: unknown[]) => Reflect.apply(spawnSync, Bun, withEnv(args)),
  });
}

/** Bun.spawn's arguments (`(cmd, options?)` or `({ cmd, ... })`) with `env` process.env where they give none. */
function withEnv([first, second, ...rest]: unknown[]): unknown[] {
  const env = (options: unknown) => ({ ...(options as object | undefined), env: (options as { env?: unknown } | undefined)?.env ?? process.env });
  return first !== null && typeof first === "object" && !Array.isArray(first) ? [env(first), second, ...rest] : [first, env(second), ...rest];
}

/** What may not appear in the real home: where Codex, Claude, Household, microsandbox and XDG tools keep their state. */
const GUARDED = new Set([".codex", ".claude", ".config", ".local", ".household", ".microsandbox", ".cache"]);
/** What other programs on a busy machine make there meanwhile: temp files, backups, histories, locks. */
const TRANSIENT = /\.tmp\b|\.tmp$|^\.#|~$|\.(bak|swp|swo|lock|old)$|_history$|\.sw[a-z]$/;

// Preloaded (bunfig.toml), so this afterAll is global and runs once after all test files (`--rerun-each`: after each
// rerun; tempDir() makes the tree again). It removes the tree synchronously, before the process ends: a removal handed
// to a process not waited for was killed with its job on CI, and left `.removing-*` trees behind. The tree is large
// (over a GB, tens of thousands of entries) and its removal takes seconds, past Bun's 5 s for a hook: hence the bound.
// A run stopped by a signal (a job cancelled, a timeout's SIGTERM or SIGALRM, ^C) removes it before it exits.
afterAll(() => {
  removeRunTree();
  if (!realHomeBefore) return;
  const added = [...homeEntries(realHome)].filter(name => !realHomeBefore.has(name) && !TRANSIENT.test(name));
  const guarded = added.filter(name => GUARDED.has(name) || (name.startsWith(".claude") && isDirectory(join(realHome, name))));
  const others = added.filter(name => !guarded.includes(name));
  if (others.length > 0) process.stderr.write(`warning: ${others.map(name => join(realHome, name)).join(", ")} appeared in the real home folder during the run (a test, or another program?)\n`);
  if (guarded.length > 0) throw new Error(`${guarded.map(name => join(realHome, name)).join(", ")} appeared in the real home folder during the run: give the code under test a tempDir() (or a home from tempDir()) instead`);
}, 120_000);

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGALRM"] as const) {
  process.on(signal, () => {
    removeRunTree();
    process.exit(128 + (osModule.constants.signals[signal] ?? 0));
  });
}

function removeRunTree(): void {
  try { removeTree(root); } catch (error) { process.stderr.write(`warning: the run's temp tree ${root} could not be removed (${(error as Error).message}): the next run removes it once it is stale\n`); }
}

function homeEntries(home: string): Set<string> {
  try { return new Set(readdirSync(home)); } catch { return new Set(); }
}

function isDirectory(path: string): boolean {
  try { return lstatSync(path).isDirectory(); } catch { return false; }
}

/**
 * `path` removed with all in it, synchronously. A folder a test left locked (a chmod 000 or 500 it did not undo: the
 * test failed or timed out before its finally) stops `rm`: then the folders under `path` get u+rwx back and the removal
 * is tried again, as it is when a process still writing there refilled a folder meanwhile. Links are never followed.
 */
export function removeTree(path: string): void {
  for (let attempt = 1; ; attempt++) {
    try { rmSync(path, { recursive: true, force: true }); return; } catch (error) { if (attempt === 3) throw error; }
    unlock(path);
  }
}

/** Every folder in `path` (itself included, links not followed) readable, writable and searchable by its owner. */
function unlock(path: string): void {
  let stat;
  try { stat = lstatSync(path); } catch { return; }
  if (!stat.isDirectory()) return;
  if ((stat.mode & 0o700) !== 0o700) { try { chmodSync(path, (stat.mode & 0o7777) | 0o700); } catch { /* rm says what stays */ } }
  let entries;
  try { entries = readdirSync(path, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) if (entry.isDirectory()) unlock(join(path, entry.name));
}

/**
 * Removes from `dir` (this user's temp dir) the trees of runs that are gone, and returns their names. Only folders
 * named as a run's tree, owned by this user and not links; untouched for `staleMs` (their mtime, and the time in a
 * `.removing-` name); and of a pid no process has (a tree with no pid in it, from before runs wrote one or a run
 * killed in between, by its age alone). Each is first renamed to `.removing-<this pid>-<now>`, so two runs sweeping
 * at once never remove the same tree, and one interrupted is taken up later. A live run is never touched: its pid
 * answers, and it touches its tree as it goes.
 */
export function sweepStaleTrees(dir: string, staleMs = STALE_TREE_MS): string[] {
  const removed: string[] = [];
  let names: string[];
  try { names = readdirSync(dir); } catch { return removed; }
  for (const name of names) {
    const match = RUN_TREE.exec(name);
    if (!match) continue;
    const path = join(dir, name);
    let stat;
    try { stat = lstatSync(path); } catch { continue; }
    if (!stat.isDirectory() || stat.uid !== process.getuid?.()) continue;
    if (Date.now() - Math.max(stat.mtimeMs, Number(match[2] ?? 0)) < staleMs) continue;
    const owner = match[1] ?? runOwner(path);
    if (owner !== undefined && isRunning(Number(owner))) continue;
    const claimed = `${path.replace(/\.removing-[0-9]+-[0-9]+$/, "")}.removing-${process.pid}-${Date.now()}`;
    try { renameSync(path, claimed); } catch { continue; } // another run took it first
    try { removeTree(claimed); removed.push(name); } catch { /* left for a later run */ }
  }
  return removed;
}

/** The pid in a run's tree, if it says one. */
function runOwner(tree: string): string | undefined {
  try { return /^([1-9][0-9]*)\n?$/.exec(readFileSync(join(tree, RUN_OWNER_FILE), "utf8"))?.[1]; } catch { return undefined; }
}

/** Whether a process has `pid`: one of another user's, or one a sandbox hides (EPERM), counts. */
function isRunning(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/**
 * A resolver for a daemon under test: every name answers one public documentation-like address, never the network
 * (owner destinations classify the inboxes' names a test configures: p5-design.md §3.6).
 */
export const publicResolve = async (_host: string): Promise<string[]> => ["93.184.215.14"];

/** A fresh temp dir, removed after the test run (`--rerun-each` runs the global afterAll between reruns: made again). */
export function tempDir(): string {
  mkdirSync(keepsRealHome ? root : testHome, { recursive: true });
  return mkdtempSync(join(root, "t-"));
}

export async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await Bun.sleep(20);
  }
}

/** A clock that stands still until `tick`, which runs what is due. */
export function fakeClock(): Clock & { tick(ms: number): void } {
  let now = 0;
  const timers = new Set<{ at: number; run: () => void }>();
  return {
    now: () => now,
    after(ms, run) {
      const timer = { at: now + ms, run };
      timers.add(timer);
      return () => void timers.delete(timer);
    },
    tick(ms) {
      now += ms;
      for (const timer of [...timers].filter(({ at }) => at <= now)) {
        timers.delete(timer);
        timer.run();
      }
    },
  };
}

/**
 * A tar archive (ustar) of regular files, named exactly as given: hostile names like `../x` included, which no
 * system tar writes the same way on macOS and Linux.
 */
export function tarArchive(files: { name: string; content: string }[]): Uint8Array<ArrayBuffer> {
  const blocks: Buffer[] = [];
  for (const { name, content } of files) {
    const body = Buffer.from(content);
    const header = Buffer.alloc(512);
    const field = (text: string, at: number, length: number) => header.write(text, at, length, "ascii");
    const octal = (value: number, length: number) => `${value.toString(8).padStart(length - 1, "0")}\0`;
    field(name, 0, 100);
    field(octal(0o644, 8), 100, 8);
    field(octal(0, 8), 108, 8);
    field(octal(0, 8), 116, 8);
    field(octal(body.length, 12), 124, 12);
    field(octal(0, 12), 136, 12);
    field("        ", 148, 8); // the checksum counts its own field as spaces
    field("0", 156, 1);
    field("ustar\0", 257, 6);
    field("00", 263, 2);
    const sum = header.reduce((total, byte) => total + byte, 0);
    field(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return new Uint8Array(Buffer.concat(blocks));
}

/** msb's storage where nothing is (a runtime test's): no managed file, no user config; it never moves. */
export function fixedStorage() {
  return new MicrosandboxStorageWatch({ env: { MSB_HOME: join(root, "msb-fixed") }, options: { managedFile: null } });
}

/**
 * A stand-in for `Chat.spawnPlace` over Chat's applied view of the houses (`applied`, read at each call), which a test may
 * keep apart from the saved config. With no place: the bot's own place in the first channel it is in (what Chat
 * resolves for a bot in one channel). A place is its public id over the channel's public id `c<n>`: the bot's own
 * (`pet:<bot>@c<n>`) or the inbox (`inbox@c<n>`) of a channel it is in. Anything else throws, as `chosenPlace` does.
 */
export function fakeSpawnPlace(applied: () => Household) {
  return (house: string, pet: string, place?: string): { channel: string; origin: string; publicOrigin: string } => {
    const channels = applied().houses.find(item => item.name === house)?.channels ?? [];
    if (place === undefined) {
      const index = channels.findIndex(channel => channel.pets.includes(pet));
      if (index < 0) throw new HouseholdError("The requested place is not open");
      const key = channelKey(channels[index]!);
      return { channel: key, origin: petPlaceKey(pet, key), publicOrigin: petPlaceKey(pet, `c${index + 1}`) };
    }
    const at = parsePlaceKey(place);
    const index = at && /^c[1-9][0-9]*$/.test(at.channel) ? Number(at.channel.slice(1)) - 1 : -1;
    const channel = channels[index];
    if (!at || at.topic !== undefined || !channel?.pets.includes(pet) || (at.pet !== undefined && at.pet !== pet)) throw new HouseholdError("Unknown or inaccessible place; use places to list your destinations");
    const key = channelKey(channel);
    return at.pet === undefined
      ? { channel: key, origin: inboxKey(key), publicOrigin: inboxKey(at.channel) }
      : { channel: key, origin: petPlaceKey(pet, key), publicOrigin: petPlaceKey(pet, at.channel) };
  };
}

/**
 * How many listeners `signal` has from now on, as its add and remove calls count them: what a long-lived signal still
 * holds once the calls fenced by it are over.
 */
export function listenerCount(signal: AbortSignal): () => number {
  let count = 0;
  const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => { count++; add(...args); }) as AbortSignal["addEventListener"];
  signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => { count--; remove(...args); }) as AbortSignal["removeEventListener"];
  return () => count;
}

/**
 * A harness's use of a credential source of no vendor (`AgentAdapter.accepts`): its keys' marker (`prefix`, then the
 * account `account` reads), what people call them, and what its bots do without a token. No placeholders, no wire.
 */
export function fakeSourceUse(source: string, marker: SubscriptionMarker, withoutToken: SourceUse["withoutToken"]): SourceUse {
  return { source, marker, kind: "sign-in", env: () => ({}), wire: [], withoutToken };
}

/**
 * python3 for plugins' programs, as `runDaemon` resolves it where it starts (`DaemonDeps.plugins.python`), to spread into
 * a test daemon's `plugins`: plugin Mail (on by default) reads mailboxes with one, and is not working fully without it.
 */
export const PYTHON: { python?: string } = (() => { const found = Bun.which("python3"); return found ? { python: found } : {}; })();
