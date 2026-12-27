import { afterAll, mock, setDefaultTimeout } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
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

// Preloaded (bunfig.toml), so this afterAll is global and runs once after all test files, within Bun's hook timeout
// (5 s), attributed to the last test of the last file. The temp tree of a whole run is large (over a GB, tens of
// thousands of entries: compiled binaries, databases, archives) and removing it in place took 2.6 s to over 5 s on CI's
// Linux runners: so the hook only moves it aside (one rename, whatever its size) and a process of its own removes it,
// not waited for. Where that cannot start, it is removed here, as before.
const root = mkdtempSync(join(tmpdir(), "household-test-"));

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
  mkdirSync(testHome, { recursive: true });
  process.env.HOME = testHome;
  for (const name of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) delete process.env[name];
  const home = () => process.env.HOME ?? testHome;
  osDefault.homedir = home; // require("os"), for what is not ESM
  const os = () => ({ ...osModule, default: { ...osDefault, homedir: home }, homedir: home });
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

afterAll(() => {
  removeAside(root);
  if (!realHomeBefore) return;
  const added = [...homeEntries(realHome)].filter(name => !realHomeBefore.has(name) && !TRANSIENT.test(name));
  const guarded = added.filter(name => GUARDED.has(name) || (name.startsWith(".claude") && isDirectory(join(realHome, name))));
  const others = added.filter(name => !guarded.includes(name));
  if (others.length > 0) process.stderr.write(`warning: ${others.map(name => join(realHome, name)).join(", ")} appeared in the real home folder during the run (a test, or another program?)\n`);
  if (guarded.length > 0) throw new Error(`${guarded.map(name => join(realHome, name)).join(", ")} appeared in the real home folder during the run: give the code under test a tempDir() (or a home from tempDir()) instead`);
});

function homeEntries(home: string): Set<string> {
  try { return new Set(readdirSync(home)); } catch { return new Set(); }
}

function isDirectory(path: string): boolean {
  try { return lstatSync(path).isDirectory(); } catch { return false; }
}

/** `dir` gone from where it was at once (renamed aside), and removed by an `rm -rf` this process does not wait for. */
export function removeAside(dir: string): void {
  const aside = `${dir}.removing-${process.pid}-${Date.now()}`;
  try { renameSync(dir, aside); } catch { rmSync(dir, { recursive: true, force: true }); return; }
  try {
    Bun.spawn(["rm", "-rf", aside], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
  } catch {
    rmSync(aside, { recursive: true, force: true });
  }
}

/** A fresh temp dir, removed after the test run (`--rerun-each` runs the global afterAll between reruns: made again). */
/**
 * A resolver for a daemon under test: every name answers one public documentation-like address, never the network
 * (owner destinations classify the inboxes' names a test configures: p5-design.md §3.6).
 */
export const publicResolve = async (_host: string): Promise<string[]> => ["93.184.215.14"];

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
