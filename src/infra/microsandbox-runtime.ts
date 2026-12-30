import type { EnvironmentPhase } from "../core/environment";
import { GUEST_SKILLS_SETUP } from "./guest-skills";
import { GUEST_TRUST_SETUP } from "./guest-trust";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { Lapsed, type CommitGuard, type ContainerInfo, type ContainerSpec, type ImageBuilder, type PetRuntime } from "./runtime";
import type { FreezeState } from "./freezes";
import { ENVIRONMENT_SETUP_HOST_TIMEOUT_MS, environmentScript, type EnvironmentSetupResult } from "./environment-setup";
import { GUEST_SERVICES_INSTALL, GUEST_SERVICES_READY, GUEST_SERVICES_SCRIPT } from "./guest-services";
import { containedFile, folderSize, freeAt, imageUse, type FolderSize, type MsbDirs } from "./host-storage";
import { fileIdentity, MicrosandboxStorageWatch, socketPathProblem, touchPin, type FolderIdentities, type MicrosandboxSnapshot } from "./microsandbox-paths";
import type { MsbReach } from "./microsandbox-isolation";
import { HouseholdError } from "../core/errors";
import type { ImageSource, ImageState, PinnedImage, PreparedImage } from "../core/image-lock";
import type { DiskUse, HostFree } from "../core/metrics";
import { collectCommand } from "./process";
import type { HomeVolume } from "../core/names";

export const MICROSANDBOX_VERSION = "0.7.13";
export const ACTIVE_RESOURCES_LABEL = "household.active-resources";
export const MAIN_JOB_LABEL = "household.main-job";
/** The keys of the environment Household gave a VM, so a later launch configuration can drop the ones it no longer sets. */
export const ENV_KEYS_LABEL = "household.env-keys";
/** msb's own rule for volume names. */
const VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const JOB_ID = /^job_[a-f0-9]{32}$/;
/** msb's VM statuses on their way up or down, in Household's state words; the others are lowercased as they are. */
const PASSING_STATUS: Record<string, string> = { Starting: "starting", Draining: "stopping" };
/** Main job states: the agent's process is live, or it is over. */
const LIVE_JOB = ["running", "created", "starting", "queued", "pending"];
const OVER_JOB = ["completed", "failed", "cancelled", "exited", "killed", "timed_out", "stopped"];
/**
 * What Household reads of msb's JSON answers (`--format json`), each field as loose as the code that reads it: what
 * that code checks itself stays `unknown` here. Anything else in an answer is ignored.
 */
const msbImage = z.object({ digest: z.string().optional(), config: z.object({ digest: z.string().optional() }).nullish() });
/**
 * A VM's root filesystem source (`image`, msb 0.7.13's `RootfsSource`, packages/microsandbox-types/rust/lib/domain.rs
 * L72-L171): an OCI image with the backing of its writable upper (`root_disk`: none for msb's managed ext4 upper), a
 * disk image, or a host folder.
 */
const msbRootfs = z.object({
  Oci: z.object({ root_disk: z.object({ kind: z.string() }).nullish() }).nullish(),
  DiskImage: z.unknown().optional(),
  Bind: z.unknown().optional(),
}).nullish().catch(null);
const msbVm = z.object({
  name: z.unknown().optional(),
  status: z.unknown().optional(),
  config: z.object({
    labels: z.record(z.string(), z.string()).nullish(),
    resources: z.object({ cpus: z.number(), memory_mib: z.number() }).nullish(),
    runtime: z.object({ entrypoint: z.unknown().optional(), cmd: z.unknown().optional() }).nullish(),
    env: z.array(z.object({ key: z.string() })).nullish(),
    image: msbRootfs,
  }).nullish(),
  /** The configuration the VM runs with now (`config` may hold one staged for its next start). */
  active_config: z.object({ image: msbRootfs }).nullish().catch(null),
});

/**
 * What holds what a VM writes to its root, by the configuration it runs with: a disk (msb's managed upper, a disk-image
 * upper, a flat root, a disk-image root), or its memory (a tmpfs upper); null when it says neither (a host folder).
 */
export function rootBackingOf(image: z.infer<typeof msbRootfs>): "disk" | "memory" | null {
  if (image?.Oci) {
    const kind = image.Oci.root_disk?.kind ?? "managed";
    return kind === "tmpfs" ? "memory" : ["managed", "disk-image", "flat"].includes(kind) ? "disk" : null;
  }
  return image?.DiskImage !== undefined ? "disk" : null;
}
/** Household's own label of a VM's boot-time resources (`ACTIVE_RESOURCES_LABEL`). */
const activeResources = z.object({ cpus: z.number(), memoryMiB: z.number() });
/** msb's record of a VM's root disk (`sandboxes/<name>/root-disk.json`): the image files of its writable layers. */
const msbRootDisk = z.object({ layers: z.array(z.object({ path: z.string() })) });
/** msb's record of a VM's host mounts (`sandboxes/<name>/external-mounts.json`): `tag:host path:options` each. */
const msbMounts = z.object({ mounts: z.array(z.string()) });
/** An option in msb's mount record (crates/runtime/lib/runner/vm.rs `parse_mount_spec`). */
const MOUNT_OPTION = /^(ro|rw|noexec|nosuid|nodev|follow-root-symlinks|stat-virt=[a-z]+|host-perms=[a-z]+|uid=\d+|gid=\d+|quota=\d+)$/;
/**
 * One of msb's mount records, read as msb reads it when it mounts (`parse_mount_spec`): `<tag>:<host path>[:<options>]`,
 * the tag up to the first `:`, the options after the last (`split_mount_host_options`), the host path between (a `:` in
 * it included: Household's records always carry options). Undefined when msb would not read it as a mount of an
 * absolute host path with known options.
 */
export function msbMountRecord(entry: string): MountedShare | undefined {
  const tagEnd = entry.indexOf(":");
  if (tagEnd <= 0) return undefined;
  const rest = entry.slice(tagEnd + 1), optionsAt = rest.lastIndexOf(":");
  const path = optionsAt < 0 ? rest : rest.slice(0, optionsAt);
  const options = optionsAt < 0 ? [] : rest.slice(optionsAt + 1).split(",").map((option) => option.trim()).filter(Boolean);
  if (!isAbsolute(path) || path.includes(",") || !options.every((option) => MOUNT_OPTION.test(option))) return undefined;
  return { path, readOnly: options.includes("ro") };
}
const validHome = (volume: string) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,200}$/.test(volume);
/**
 * `root/name` resolved, only when it is a folder of that name directly in `root` (resolved too), not a link to another:
 * a VM's or a volume's own folder.
 */
async function ownFolder(root: string, name: string): Promise<string | undefined> {
  try {
    const parent = await realpath(root), folder = join(parent, name);
    return (await lstat(folder)).isDirectory() && await realpath(folder) === folder ? folder : undefined;
  } catch { return undefined; }
}
const msbJob = z.object({ id: z.unknown().optional(), state: z.unknown().optional() });
const msbInventory = z.array(z.object({ name: z.string() }));
/** `env`: added to the daemon's own environment for that process (`MicrosandboxStorageWatch.msbEnv`). */
type RunOptions = { stdin?: string; timeoutMs?: number; signal?: AbortSignal; inherit?: boolean; env?: Readonly<Record<string, string>>; maxBytes?: number; maxStderrBytes?: number; strict?: boolean };
/** What msb itself may print on stderr beside a bounded command (its own diagnostics: never the command's output). */
const MSB_STDERR_MAX = 64 * 1024;
type RunResult = { ok: boolean; stdout: string; stderr: string; code?: number };
export type MicrosandboxRun = (command: string[], options: RunOptions) => Promise<RunResult>;

/** Preserve bytes through msb's stream mode; terminal allocation is reserved for explicit attach. */
const run: MicrosandboxRun = async (command, options) => {
  try {
    const child = Bun.spawn(command, {
      stdin: options.inherit ? "inherit" : options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
      stdout: options.inherit ? "inherit" : "pipe", stderr: options.inherit ? "inherit" : "pipe",
      signal: options.signal, killSignal: "SIGKILL",
      ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
    });
    return await collectCommand(child, options);
  } catch { return { ok: false, stdout: "", stderr: "" }; }
};

export interface MicrosandboxOptions {
  builder: ImageBuilder;
  /**
   * The VMs a backup has frozen (infra/freezes.ts): a command in one is not run, and one that ran across a freeze is
   * said `frozen`, never a failure. None: no backup freezes any (a command of its own).
   */
  freezes?: Pick<FreezeState, "frozen" | "epoch" | "enter" | "leave">;
  /** Stable host home dirs, indexed by the existing Household volume names. */
  homesDir: string;
  proxyPort: number;
  relayPort: number;
  cpus?: number;
  run?: MicrosandboxRun;
  /** Where an agent image comes from (`app/agent-images.ts`): pinned, built here, or not obtainable. None: built here. */
  images?: (tag: string, contextDir?: string) => Promise<ImageSource>;
  /**
   * Where a standard scout image comes from (`app/scout-images.ts`): `sources` asked with its folder (`context`: a
   * checkout's `src/scout-image`, none in a release) and its harness image's; `context` is what a checkout builds it
   * from, on the harness image it resolved. None: built here.
   */
  scoutImages?: { context?: string; sources: (image: string, contextDir?: string, parentContext?: string) => Promise<ImageSource> };
  /** The wait before a pull's second try, doubled before its third. */
  pullRetryMs?: number;
  /** Where msb keeps its VMs' folders and its volumes (as resolved at the start, `storage`, unless a test says). */
  msbDirs?: MsbDirs;
  /** msb's config as validated at the start, what pins its processes, and the fence (`runtime-services` makes it). */
  storage?: MicrosandboxStorageWatch;
  /**
   * The platform whose Unix socket limit msb's home is held to before a VM is created (`socketPathProblem`): this one,
   * as `runtime-services` makes it. None: not checked (tests' stand-in msb, under deep temporary folders).
   */
  socketPlatform?: NodeJS.Platform;
  /**
   * The msb executable every process is started from, resolved once (`resolveMsbExecutable`); null: none acceptable,
   * so no msb runs. Never searched for on PATH here.
   */
  msb: string | null;
  /** Why `msb` is null, when it is for another reason than none found (`NO_MSB`). */
  msbRefusal?: string;
  /** The isolation predicate (`msbIsolation`) with the folders bots can reach now: before each launch, and on demand. */
  isolation?: { beforeLaunch(): string | undefined; check(extra?: readonly string[]): string | undefined;
    overlap(folders: readonly string[]): string | undefined; shareRefusal?(folder: string): string | undefined; reach(): MsbReach; track(shares: () => { shares: readonly string[]; unknown?: string }): void };
}

const PULL_ATTEMPTS = 3;

/** A pinned image whose bytes are not the ones its release was built with: refused, never booted, never built around. */
export class ImageMismatch extends HouseholdError {
  constructor(readonly ref: string) { super(`the image Household downloaded is not the one this release was built with (${ref}): refused`); }
}

/** A pinned image whose state msb's answer does not tell: refused (never booted), and nothing of it removed. */
export class ImageUnreadable extends HouseholdError {
  constructor(readonly ref: string) { super(`microsandbox's description of the image ${ref} was not understood, so it cannot be verified: refused (is microsandbox the pinned version?)`); }
}

/** What msb holds of a pinned image (`pinState`). */
export type PinState = ImageState;

/**
 * A pinned image as `msb image inspect <pin.ref> --format json` answered: `verified` when msb's digest of it (the arch's
 * manifest) and its config digest are the pin's; `absent` when msb holds none by that reference; `mismatch` when it
 * names other digests; `unreadable` when the answer says neither (not JSON, or without both digests).
 */
export function pinState(inspect: { ok: boolean; stdout: string }, pin: PinnedImage): PinState {
  if (!inspect.ok) return "absent";
  let value: unknown;
  try { value = JSON.parse(inspect.stdout); } catch { return "unreadable"; }
  const parsed = msbImage.safeParse(value);
  const manifest = parsed.success ? parsed.data.digest : undefined, config = parsed.success ? parsed.data.config?.digest : undefined;
  if (manifest === undefined || config === undefined) return "unreadable";
  return manifest === pin.manifest && config === pin.config ? "verified" : "mismatch";
}
/** A host folder mounted in a VM, whether only for reading, and the VM's name (`mountedShares` says it). */
export interface MountedShare { path: string; readOnly: boolean; vm?: string }

/** A command or stream refused for a VM a backup has frozen: being backed up, no failure of the VM's. */
export class FrozenError extends Error {
  constructor(readonly vm: string) { super(`${vm} is being backed up: try again in a moment`); }
}
/** Why no msb runs when none was found outside the folders shared with bots. */
export const NO_MSB = "no msb executable outside the folders shared with bots: Household runs no msb command; install microsandbox where no share reaches and restart Household";

/** Detached per-pet microVMs. No guest has direct internet, LAN, or arbitrary host-port access. */
export class MicrosandboxRuntime implements PetRuntime, ImageBuilder {
  readonly host = "host.microsandbox.internal";
  private running = new AbortController();
  /**
   * What a lasting command (`exec`'s `lasting`) is killed by: never a plain `cancel()`, only `cancel(true)`, once
   * whatever waited for it has stopped waiting.
   */
  private lasting = new AbortController();
  private version?: Promise<void>;
  private readonly run: MicrosandboxRun;
  private readonly setupScripts = new Map<string, string>();
  private readonly afterSetup = new Map<string, () => Promise<void>>();
  /** VMs started without guest services (`ContainerSpec.noGuestServices`). */
  private readonly withoutServices = new Set<string>();
  /** VMs started without their setup and on-start execs (`ContainerSpec.noEnvironmentPhases`). */
  private readonly withoutPhases = new Set<string>();
  private readonly setupRunSources = new Map<string, string>();
  private readonly setupRuns = new Map<string, Promise<EnvironmentSetupResult>>();
  private readonly setupResults = new Map<string, EnvironmentSetupResult>();
  /**
   * VMs this runtime is starting or stopping now. Their main job label is the last boot's until a launch replaces
   * it, so their state is this, never their job's.
   */
  private readonly passing = new Map<string, "starting" | "stopping">();

  constructor(private readonly options: MicrosandboxOptions) {
    for (const port of [options.proxyPort, options.relayPort]) if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid Workspace service port");
    if (!Number.isInteger(options.cpus ?? 2) || (options.cpus ?? 2) < 1) throw new Error("invalid microsandbox CPU limit");
    this.run = options.run ?? run;
    this.storage = options.storage ?? new MicrosandboxStorageWatch();
  }

  /** What pins an msb process to the storage validated at the start (none without a pin). */
  private pinned(): { env?: Readonly<Record<string, string>> } {
    if (!this.storage.msbEnv) return {};
    // In use: a daemon starting meanwhile keeps it. Cannot mark it: no msb runs on it (fail closed).
    try { touchPin(this.storage.msbEnv.MSB_CONFIG_PATH); } catch (error) {
      throw new HouseholdError(`microsandbox's pinned config ${this.storage.msbEnv.MSB_CONFIG_PATH} cannot be marked in use (${(error as Error).message}): Household runs no msb command; restart Household`);
    }
    return { env: { ...this.storage.msbEnv } };
  }
  /** The environment every msb process gets (`MicrosandboxStorageWatch.msbEnv`): for msb run by others (previews). */
  msbEnv(): Readonly<Record<string, string>> { return this.storage.msbEnv ? { ...this.storage.msbEnv } : {}; }

  /** Why msb is not kept from the bots now, also counting `extra` folders (one about to be shared); none when it is. */
  msbIsolation(extra: readonly string[] = []): string | undefined { return this.options.isolation?.check(extra); }
  /** Why a folder cannot be shared because it would put msb's own files in bots' reach, in the owner's words (`msbShareRefusal`). */
  msbShareRefusal(folder: string): string | undefined { return this.options.isolation?.shareRefusal?.(folder); }
  /** Why these folders alone would reach msb's files; none when they would not (`MsbIsolationGuard.overlap`). */
  msbOverlap(folders: readonly string[]): string | undefined { return this.options.isolation?.overlap(folders); }
  /** The folders bots can reach now and the isolation verdict (`MsbIsolationGuard.reach`). */
  msbReach(): MsbReach { return this.options.isolation?.reach() ?? { roots: [] }; }
  /** Where the shared folders mounted in placed VMs come from: what the isolation check counts as reachable. */
  trackShares(shares: () => { shares: readonly string[]; unknown?: string }): void { this.options.isolation?.track(shares); }

  /** The msb executable processes are started from: resolved once, never searched again (`MicrosandboxOptions.msb`). */
  executable(): string {
    if (this.options.msb === null) throw new HouseholdError(this.options.msbRefusal ?? NO_MSB);
    return this.options.msb;
  }

  /** msb's storage as resolved when this runtime (the daemon) started, and what it resolves to now. */
  private readonly storage: MicrosandboxStorageWatch;
  storageAtStart(): MicrosandboxSnapshot | null {
    const snapshot = this.storage.snapshot();
    return snapshot && this.options.msb ? { ...snapshot, executable: this.options.msb } : snapshot;
  }
  /** The snapshot's essential folders and their identities: a command borrowing the pin holds them to these. */
  storageIdentities(): FolderIdentities | null { return this.storage.identities(); }
  /** Why no VM may change now (`MicrosandboxStorageWatch.moved`); none when msb's storage is where it was. */
  storageMoved(): string | undefined { return this.storage.moved(); }

  /**
   * Kills the commands running now (an image build, a pull, an exec), so a stop does not wait for them; later commands
   * run. A lasting exec (one whose outcome is the only copy of something, a sign-in renewal's) is spared unless
   * `everything`.
   */
  cancel(everything = false): void {
    this.running.abort();
    this.running = new AbortController();
    if (everything) {
      this.lasting.abort();
      this.lasting = new AbortController();
    }
    this.options.builder.cancel();
  }

  /**
   * No msb command of any kind runs while msb's storage has moved since the start (or there is no start-time baseline):
   * a listing could set up or reconcile the new catalog, an exec runs in the guest, a change lands in storage the
   * running VMs are not in. Every msb call goes through here first.
   */
  private fence(): void {
    const moved = this.storage.moved();
    if (moved) throw new HouseholdError(moved);
  }

  /**
   * Starts one msb process: the fence (storage, pin) checked right here, after every await of the caller, and the spawn
   * started in the same synchronous step, so nothing can change between the check and the spawn but the residual race
   * of an operator's edit (contributing/architecture.md).
   */
  private launch(args: string[], options: RunOptions): Promise<RunResult> {
    const executable = this.launchable();
    return this.run([executable, ...args], { ...options, signal: options.signal ?? this.running.signal, ...this.pinned() });
  }

  /**
   * What every msb process passes, checked synchronously right before it starts: the fence (storage, pin), the isolation
   * predicate (`msbIsolation`) with the folders bots can reach now, and an executable; returns that executable.
   */
  private launchable(): string {
    this.fence();
    const violation = this.options.isolation?.beforeLaunch();
    if (violation) throw new HouseholdError(violation);
    return this.executable();
  }

  /** One msb command run to its end through every check (`launch`), its version not required (doctor, setup). */
  invoke(args: string[], timeoutMs = 60_000): Promise<RunResult> {
    try { return this.launch(args, { timeoutMs }); } catch (error) { return Promise.reject(error); }
  }

  /**
   * One msb process kept open for a stream (a preview's connection), through the same checks as every launch, started in
   * the same synchronous step: its stdin and stdout piped, stderr dropped.
   */
  spawnStream(args: string[], vm?: string): ChildProcessWithoutNullStreams {
    // Into a VM a backup has frozen: none now (its caller says so: being backed up).
    if (vm !== undefined && this.options.freezes?.frozen(vm)) throw new FrozenError(vm);
    const executable = this.launchable();
    const env = this.pinned().env;
    return spawn(executable, args, { stdio: ["pipe", "pipe", "ignore"], ...(env ? { env: { ...process.env, ...env } } : {}) }) as unknown as ChildProcessWithoutNullStreams;
  }

  /**
   * The host folders mounted in VMs, as msb recorded them (`sandboxes/<name>/external-mounts.json`), read-only ones too
   * (a bot reading msb's files is a breach as much as writing them), each with its access: of the VMs `names` (known
   * live), or of every Household VM there is (`household.*`; liveness not known). Host files only, no msb. `unknown`
   * when such a VM's folder or record cannot be read, or a record is not understood: then what bots reach is not known.
   * Only a VM whose folder is confirmed gone (ENOENT) is skipped.
   */
  mountedShares(names?: readonly string[]): { shares: MountedShare[]; unknown?: string } {
    const dirs = this.storageDirs();
    if (!dirs) return { shares: [], unknown: "where msb keeps its VMs is not known" };
    let all: string[];
    try { all = names ? [...names] : readdirSync(dirs.sandboxes).filter((name) => name.startsWith("household.")); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { shares: [] };
      return { shares: [], unknown: `msb's VMs cannot be listed (${(error as Error).message})` };
    }
    const shares: MountedShare[] = [];
    for (const name of all) {
      if (!VOLUME_NAME.test(name)) continue;
      const folder = join(dirs.sandboxes, name);
      try { lstatSync(folder); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // gone
        return { shares, unknown: `the folder of VM ${name} cannot be read (${(error as Error).message.split("\n")[0]})` };
      }
      let record;
      try { record = msbMounts.parse(JSON.parse(readFileSync(join(folder, "external-mounts.json"), "utf8"))); } catch (error) {
        return { shares, unknown: `the mounts of VM ${name} cannot be read (${(error as Error).message.split("\n")[0]})` };
      }
      for (const mount of record.mounts) {
        const share = msbMountRecord(mount);
        if (!share) return { shares, unknown: `a mount of VM ${name} is not understood (${JSON.stringify(mount)})` };
        shares.push({ ...share, vm: name });
      }
    }
    return { shares };
  }

  private async ready(): Promise<void> {
    this.fence();
    if (!this.version) this.version = (async () => {
      const result = await this.launch(["--version"], { timeoutMs: 5000 });
      if (!result.ok || result.stdout.trim() !== `msb ${MICROSANDBOX_VERSION}`) throw new Error(`Household requires microsandbox ${MICROSANDBOX_VERSION}`);
    })().catch((error) => { this.version = undefined; throw error; });
    return this.version;
  }

  /**
   * `still`: the step's commit guard (`CommitGuard`), asked at the dispatch boundary: after every await (msb's
   * readiness), synchronously right before the process is spawned. False: nothing is spawned, `Lapsed`.
   */
  private async msb(args: string[], options: RunOptions = {}, still?: CommitGuard): Promise<RunResult> {
    await this.ready();
    if (still && !still()) throw new Lapsed(`microsandbox ${args[0]}`);
    return this.launch(args, { timeoutMs: 60_000, ...options });
  }

  private async checked(args: string[], options: RunOptions = {}, still?: CommitGuard): Promise<string> {
    const result = await this.msb(args, options, still);
    // Create args contain per-pet authentication env. Never include command lines or raw stderr in failures.
    if (!result.ok) throw new Error(`microsandbox ${args[0]} failed`);
    return result.stdout;
  }

  /**
   * The image a VM boots from (`images` says where it comes from): pinned by digest, pulled by that digest and checked
   * against it; or built here (a development checkout). A pinned image that cannot be had is refused with words: only
   * a checkout (`buildable`) builds instead; a compiled Household never builds and never pulls a tag.
   */
  async prepareImage(tag: string, contextDir: string | undefined, fetching?: () => void): Promise<{ ref: string; id: string }> {
    await this.ready();
    const source = await this.imageSource(tag, contextDir);
    // Built here (a development checkout): mostly cached, so not said to be a download. With no folder, nothing to build.
    const buildHere = (): Promise<string> => {
      if (contextDir === undefined) throw new HouseholdError(`no image context: Household doesn't know where the folder of ${tag} is, so it can't build it here`);
      return this.buildImage(tag, contextDir);
    };
    if (source.kind === "build") return { ref: tag, id: await buildHere() };
    if (source.kind === "unavailable") throw new HouseholdError(source.reason);
    let pullError: Error;
    try { return { ref: source.pin.ref, id: await this.pullPinned(source.pin, fetching) }; }
    catch (error) { pullError = error as Error; }
    if (!source.buildable || pullError instanceof ImageMismatch || pullError instanceof ImageUnreadable) throw pullError;
    try { return { ref: tag, id: await buildHere() }; }
    catch (error) { throw new Error(`${pullError.message}; building it here failed too: ${(error as Error).message}`); }
  }

  /** Each image's source as first resolved in this process (`imageSource`): one answer for a card and its VM. */
  private readonly sources = new Map<string, Promise<ImageSource>>();
  imageSource(tag: string, contextDir: string | undefined): Promise<ImageSource> {
    const key = `${tag}\0${contextDir ?? ""}`;
    let found = this.sources.get(key);
    if (!found) {
      found = Promise.resolve(this.options.images?.(tag, contextDir) ?? { kind: "build" as const });
      // One that failed to resolve is asked again next time.
      found.catch(() => { if (this.sources.get(key) === found) this.sources.delete(key); });
      this.sources.set(key, found);
    }
    return found;
  }

  /** Each standard scout image's source as first resolved in this process: one answer for a card and its VM. */
  private readonly scoutSources = new Map<string, Promise<ImageSource>>();
  /**
   * Where standard scout image `image` comes from (`MicrosandboxOptions.scoutImages`), its harness image `parent` built
   * from `parentContext`: resolved once per process, as `imageSource` is, so what a Run card shows is what its VM boots.
   */
  scoutImageSource(image: string, parentContext: string | undefined): Promise<ImageSource> {
    const key = `${image}\0${parentContext ?? ""}`;
    let found = this.scoutSources.get(key);
    if (!found) {
      const scouts = this.options.scoutImages;
      found = Promise.resolve(scouts ? scouts.sources(image, scouts.context, parentContext) : { kind: "build" as const });
      found.catch(() => { if (this.scoutSources.get(key) === found) this.scoutSources.delete(key); });
      this.scoutSources.set(key, found);
    }
    return found;
  }

  /**
   * Standard scout image `image` made ready to boot, off the reload queue (`PreparedImage`): its pin, pulled by its
   * digest and checked (a held one only checked), or, in a checkout, built here from its folder `FROM` its harness image
   * `parent` as resolved for the bots (the pinned harness image by its digest, or the one built here). A pin that cannot
   * be had is refused, or built here only where its source is `buildable` (a checkout); a compiled Household never
   * builds. `signal` ends a pull and its retries (its run left), and so does a stop's `cancel()`.
   */
  async prepareScoutImage(image: string, parent: string, parentContext: string | undefined, signal?: AbortSignal): Promise<PreparedImage> {
    await this.ready();
    const cancelled = signal ? AbortSignal.any([signal, this.running.signal]) : this.running.signal;
    const source = await this.scoutImageSource(image, parentContext);
    const buildHere = async (): Promise<PreparedImage> => {
      const context = this.options.scoutImages?.context;
      if (context === undefined) throw new HouseholdError(`no image context: Household doesn't know where the folder of ${image} is, so it can't build it here`);
      const from = await this.imageSource(parent, parentContext);
      if (from.kind === "unavailable") throw new HouseholdError(from.reason);
      let agentImage = parent;
      if (from.kind === "pinned") agentImage = from.pin.ref;
      else if (parentContext === undefined) throw new HouseholdError(`no image context: Household doesn't know where the folder of ${parent} is, so it can't build ${image} here`);
      // On this preparation's own signal: its last waiter leaving stops the build, and no bot's.
      else await this.options.builder.buildImage(parent, parentContext, undefined, cancelled);
      if (cancelled.aborted) throw new Lapsed(`the image ${image}`);
      return { kind: "built", ref: image, id: await this.buildImage(image, context, { AGENT_IMAGE: agentImage }, cancelled) };
    };
    if (source.kind === "build") return buildHere();
    if (source.kind === "unavailable") throw new HouseholdError(source.reason);
    let pullError: Error;
    try { return { kind: "pinned", ref: source.pin.ref, id: await this.pullPinned(source.pin, undefined, cancelled, { image: `the standard scout image ${image}`, who: "scouts" }), pin: source.pin }; }
    catch (error) { pullError = error as Error; }
    if (!source.buildable || cancelled.aborted || pullError instanceof ImageMismatch || pullError instanceof ImageUnreadable) throw pullError;
    try { return await buildHere(); }
    catch (error) { throw new Error(`${pullError.message}; building it here failed too: ${(error as Error).message}`); }
  }

  /**
   * What msb holds of a prepared image now, read within `timeoutMs` (a bounded look, never a pull): a pin by both its
   * digests (`pinState`), a local build by its config digest (it has no registry manifest). A read that failed: `absent`;
   * one that took its whole time (killed then: a loaded host, a stuck msb): `unknown`, never taken for gone.
   */
  async inspectImage(image: PreparedImage, timeoutMs: number): Promise<ImageState | "unknown"> {
    const started = Date.now();
    const inspect = await this.msb(["image", "inspect", image.ref, "--format", "json"], { timeoutMs });
    if (!inspect.ok && Date.now() - started >= timeoutMs) return "unknown";
    if (image.kind === "pinned") return pinState(inspect, image.pin);
    if (!inspect.ok) return "absent";
    let value: unknown;
    try { value = JSON.parse(inspect.stdout); } catch { return "unreadable"; }
    const parsed = msbImage.safeParse(value);
    const config = parsed.success ? parsed.data.config?.digest : undefined;
    return config === undefined ? "unreadable" : config === image.id ? "verified" : "mismatch";
  }

  /**
   * What msb holds of a pinned image (`pinState`): only `verified` is ever booted.
   */
  async checkPinned(pin: PinnedImage): Promise<PinState> {
    return pinState(await this.msb(["image", "inspect", pin.ref, "--format", "json"]), pin);
  }

  /**
   * A pinned image, ready to boot: what msb holds by its digest reference (an offline start needs nothing more), else
   * pulled by that digest (msb checks every blob against it), retrying a registry's passing refusals; either way checked
   * against the pin's manifest and config digests before it is used. Resolves to its config digest.
   */
  /** `words`: what a failure calls it and who waits for it (a bot's image unless said: a scout's is said as such). */
  async pullPinned(pin: PinnedImage, fetching?: () => void, signal?: AbortSignal, words: { image?: string; who?: string } = {}): Promise<string> {
    // Another image under the digest reference: refused, and it goes, so the next try can pull the right one.
    const refuse = async () => {
      await this.msb(["image", "remove", pin.ref]).catch(() => undefined);
      return new ImageMismatch(pin.ref);
    };
    const have = await this.checkPinned(pin);
    if (have === "verified") return pin.config;
    if (have === "mismatch") throw await refuse();
    if (have === "unreadable") throw new ImageUnreadable(pin.ref);
    fetching?.();
    let reason = "";
    for (let attempt = 0; attempt < PULL_ATTEMPTS; attempt++) {
      if (attempt) await Bun.sleep((this.options.pullRetryMs ?? 3000) * attempt);
      // Its waiter gone (`signal`, a scout run's): no further try, and the one under way is killed.
      if (signal?.aborted) break;
      const result = await this.msb(["pull", "--quiet", pin.ref], { timeoutMs: 30 * 60_000, ...(signal ? { signal } : {}) });
      if (result.ok) {
        const got = await this.checkPinned(pin);
        if (got === "verified") return pin.config;
        if (got === "mismatch") throw await refuse();
        if (got === "unreadable") throw new ImageUnreadable(pin.ref);
      }
      reason = result.stderr.trim().split("\n")[0] ?? "";
      if (this.running.signal.aborted || signal?.aborted) break;
    }
    if (signal?.aborted && !this.running.signal.aborted) throw new Lapsed(`the download of ${pin.ref}`);
    throw new HouseholdError(`could not download ${words.image ?? `the image ${pin.ref}`}${reason ? ` (${reason})` : ""}: ${words.who ?? "bots on it"} cannot start until it can be downloaded`);
  }

  /**
   * `signal`: this build's own (a scout run's preparation), through the build, its export and its import into msb; each
   * step after it is not started once it aborted (`Lapsed`). Without one, only a `cancel()` stops it.
   */
  async buildImage(tag: string, contextDir: string, buildArgs?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string> {
    await this.ready();
    const own = signal ? { signal: AbortSignal.any([signal, this.running.signal]) } : {};
    const step = () => { if (signal?.aborted) throw new Lapsed(`the image ${tag}`); };
    const id = (await this.options.builder.buildImage(tag, contextDir, buildArgs, signal)).trim();
    step();
    const cached = await this.msb(["image", "inspect", tag, "--format", "json"], own);
    if (cached.ok && this.json(msbImage, cached.stdout).config?.digest === id) return id;
    step();
    const dir = await mkdtemp(join(tmpdir(), "household-msb-image-"));
    try {
      const archive = join(dir, "image.tar");
      await this.options.builder.exportImage(tag, archive, signal);
      step();
      await this.checked(["load", "--input", archive, "--tag", tag, "--quiet"], { timeoutMs: 30 * 60_000, ...own });
      step();
      const imported = this.json(msbImage, await this.checked(["image", "inspect", tag, "--format", "json"], own));
      if (imported.config?.digest !== id) throw new Error("microsandbox imported a different image than the builder produced");
      return id;
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  exportImage(tag: string, file: string): Promise<void> { return this.options.builder.exportImage(tag, file); }

  /** Maps old stable volume names to host paths; no Docker volume is mounted into a VM. */
  async homePath(volume: string): Promise<string> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,200}$/.test(volume)) throw new Error("invalid Household home name");
    const root = await lstat(this.options.homesDir).catch((error) => { if (error.code === "ENOENT") return undefined; throw error; });
    if (root && !root.isDirectory()) throw new Error("Household homes root must be a plain host directory");
    await mkdir(this.options.homesDir, { recursive: true, mode: 0o700 });
    const path = join(await realpath(this.options.homesDir), volume);
    await mkdir(path, { recursive: true, mode: 0o700 });
    if (await realpath(path) !== path) throw new Error("Household home must be a plain host directory");
    return path;
  }

  /**
   * Where msb keeps VMs and volumes: as resolved at the start, where the VMs this runtime runs are; null where msb's
   * config could not be read then (msb does not run then).
   */
  private storageDirs(): MsbDirs | null {
    return this.options.msbDirs ?? this.storage.atStart;
  }

  /**
   * What a VM's disks take on the host and how big they are, read from msb's files without entering the VM (a few
   * `stat`s): the image files of its root's writable layers (as its root-disk record lists them) and its Docker disk's.
   * Every file counted is resolved and must stay inside the VM's or the volume's own folder.
   */
  async diskUse(name: string, disk: string | undefined): Promise<{ system: DiskUse | null; docker: DiskUse | null }> {
    if (!VOLUME_NAME.test(name) || (disk !== undefined && !VOLUME_NAME.test(disk))) throw new Error("invalid microsandbox name");
    const dirs = this.storageDirs();
    if (!dirs) return { system: null, docker: null };
    const images = async (folder: string | undefined, paths: (folder: string) => Promise<string[]>): Promise<DiskUse | null> => {
      if (!folder) return null;
      let total = null as DiskUse | null;
      for (const path of await paths(folder).catch(() => [])) {
        const file = await containedFile(path, folder);
        const use = file ? await imageUse(file) : null;
        if (use) total = { bytes: (total?.bytes ?? 0) + use.bytes, size: Math.max(total?.size ?? 0, use.size ?? 0) || null };
      }
      return total;
    };
    const system = await images(await ownFolder(dirs.sandboxes, name), async (sandbox) => {
      const record = await containedFile(join(sandbox, "root-disk.json"), sandbox);
      return record ? msbRootDisk.parse(JSON.parse(await readFile(record, "utf8"))).layers.map((layer) => layer.path).filter((path) => isAbsolute(path)) : [];
    });
    // What the folder takes on the host is all its files; the disk's size is its active image's: `disk.raw`, the one
    // image msb keeps for a named disk volume (msb 0.7.13 creates it so; a lock file sits beside it).
    // A VM with no Docker disk (a scout's): its root alone.
    if (disk === undefined) return { system, docker: null };
    const volume = await ownFolder(dirs.volumes, disk);
    const files = volume ? await images(volume, async (folder) => (await readdir(folder)).map((file) => join(folder, file))) : null;
    const active = volume ? await containedFile(join(volume, "disk.raw"), volume).then((file) => file ? imageUse(file) : null) : null;
    return { system, docker: files && { bytes: files.bytes, size: active?.size ?? null } };
  }

  /**
   * The virtio-fs tag msb mounted a VM's home with, from its record of the VM's host mounts: the probe checks that the
   * mount at the home is that one before it reads the home's allowance there. Null when it is not on record.
   */
  async homeMountTag(name: string, volume: string): Promise<string | null> {
    if (!VOLUME_NAME.test(name) || !validHome(volume)) throw new Error("invalid microsandbox name");
    const dirs = this.storageDirs();
    const sandbox = dirs ? await ownFolder(dirs.sandboxes, name) : undefined;
    const record = sandbox ? await containedFile(join(sandbox, "external-mounts.json"), sandbox) : undefined;
    const home = await realpath(this.options.homesDir).then((root) => realpath(join(root, volume))).catch(() => undefined);
    if (!record || !home) return null;
    try {
      for (const mount of msbMounts.parse(JSON.parse(await readFile(record, "utf8"))).mounts) {
        const colon = mount.indexOf(":"), tag = mount.slice(0, colon);
        if (colon > 0 && mount.slice(colon + 1).split(":")[0] === home && /^[A-Za-z0-9_.-]{1,64}$/.test(tag)) return tag;
      }
    } catch { /* an unreadable record says nothing */ }
    return null;
  }

  /** A home folder's size on the host (`folderSize`: a walk, slow on a big home); null when there is none yet. */
  async homeUse(volume: string, signal?: AbortSignal): Promise<FolderSize> {
    if (!validHome(volume)) throw new Error("invalid Household home name");
    const root = await realpath(this.options.homesDir).catch(() => undefined);
    return root ? folderSize(join(root, volume), { signal: signal ? AbortSignal.any([signal, this.running.signal]) : this.running.signal }) : null;
  }

  /** Free space on the volume that holds a home; null when it is not there. */
  async homeFree(volume: string): Promise<number | null> {
    if (!validHome(volume)) throw new Error("invalid Household home name");
    const root = await realpath(this.options.homesDir).catch(() => undefined);
    return root ? (await freeAt(join(root, volume)))?.free ?? null : null;
  }

  /**
   * Free space on the host: one figure per volume, for what it holds of the homes, the VMs' folders (their system
   * disks) and msb's volumes (the Docker disks).
   */
  async hostFree(): Promise<HostFree> {
    const dirs = this.storageDirs();
    const places = await Promise.all(([["homes", this.options.homesDir], ["system", dirs?.sandboxes], ["docker", dirs?.volumes]] as const)
      .map(async ([place, dir]) => ({ place, at: dir ? await freeAt(dir) : null })));
    const volumes = new Map<number, HostFree[number]>();
    for (const { place, at } of places) {
      if (!at) continue;
      const known = volumes.get(at.device);
      if (known) known.holds.push(place); else volumes.set(at.device, { free: at.free, holds: [place] });
    }
    return [...volumes.values()];
  }

  /**
   * Which of its incarnations a VM's folder is (its device, inode and birth time): a VM removed and made again under
   * the same name gets a new one. Null when it has none. A few `stat`s, no msb.
   */
  async vmFolderId(name: string): Promise<string | null> {
    if (!VOLUME_NAME.test(name)) throw new Error("invalid microsandbox name");
    const dirs = this.storageDirs();
    const folder = dirs ? await ownFolder(dirs.sandboxes, name) : undefined;
    const info = folder ? await lstat(folder, { bigint: true }).catch(() => undefined) : undefined;
    return info ? fileIdentity(info) : null;
  }

  /**
   * Which boot a VM is in (or last was): msb 0.7.13 writes `runtime/runtime-boot-id` in the VM's folder, anew at every
   * start (`boot_` and 32 hex digits). Read only as a file of that folder (no link out of it), small, of exactly that
   * form; null otherwise. No msb.
   */
  async runtimeBootId(name: string): Promise<string | null> {
    if (!VOLUME_NAME.test(name)) throw new Error("invalid microsandbox name");
    const dirs = this.storageDirs();
    const sandbox = dirs ? await ownFolder(dirs.sandboxes, name) : undefined;
    const file = sandbox ? await containedFile(join(sandbox, "runtime", "runtime-boot-id"), sandbox) : undefined;
    if (!file) return null;
    try {
      const handle = await open(file, "r");
      try {
        const buffer = Buffer.alloc(64), { bytesRead } = await handle.read(buffer, 0, 64, 0);
        return /^(boot_[0-9a-f]{32})\n?$/.exec(buffer.subarray(0, bytesRead).toString("utf8"))?.[1] ?? null;
      } finally { await handle.close(); }
    } catch { return null; }
  }

  async resetSession(volume: HomeVolume, file: string, still?: CommitGuard): Promise<void> {
    if (!/^\.[a-zA-Z0-9_-]+$/.test(file)) throw new Error("invalid session pointer filename");
    const home = await this.homePath(volume);
    // Right before the pointer moves, after every await: a reset no longer asked for moves nothing.
    if (still && !still()) throw new Lapsed("session reset");
    try { await rename(join(home, file), join(home, `${file}.before-restart`)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }

  runContainer(spec: ContainerSpec): Promise<void> {
    return this.pass(spec.name, "starting", () => this.create(spec));
  }

  private async create(spec: ContainerSpec): Promise<void> {
    // A home msb would refuse (its sockets' paths too long): said in Household's words, before msb fails with its own.
    const home = this.storage.snapshot()?.storage.home;
    const deep = home === undefined || this.options.socketPlatform === undefined ? undefined : socketPathProblem(home, this.options.socketPlatform);
    if (deep) throw new HouseholdError(deep);
    this.configureEnvironmentSetup(spec.name, spec.environmentSetup, spec.environmentOnStart);
    if (spec.afterSetup) this.afterSetup.set(spec.name, spec.afterSetup); else this.afterSetup.delete(spec.name);
    const still = spec.still;
    if (spec.noGuestServices) this.withoutServices.add(spec.name); else this.withoutServices.delete(spec.name);
    if (spec.noEnvironmentPhases) this.withoutPhases.add(spec.name); else this.withoutPhases.delete(spec.name);
    const args = ["create", spec.image, "--name", spec.name, "--pull", "never", "--cpus", String(spec.cpus ?? this.options.cpus ?? 2), "--memory", spec.limits?.memory ?? "1G", "--no-net"];
    for (const port of new Set([this.options.proxyPort, this.options.relayPort])) args.push("--net-rule", `allow@host:tcp:${port}`);
    for (const [key, value] of Object.entries(spec.env ?? {})) args.push("--env", `${key}=${value}`);
    for (const [key, value] of Object.entries({ ...spec.labels, [ACTIVE_RESOURCES_LABEL]: JSON.stringify({ cpus: spec.cpus ?? this.options.cpus ?? 2, memoryMiB: Number.parseFloat(spec.limits?.memory ?? "1G") * (/g$/i.test(spec.limits?.memory ?? "1G") ? 1024 : 1) }), [ENV_KEYS_LABEL]: Object.keys(spec.env ?? {}).join(",") })) args.push("--label", `${key}=${value}`);
    for (const mount of spec.mounts ?? []) {
      if (!isAbsolute(mount.target) || /[:,\x00-\x1f]/.test(mount.target)) throw new Error("invalid microsandbox mount target");
      if (mount.type === "disk") {
        await this.ensureDisk(mount.source, mount.size);
        args.push("--mount-named", `${mount.source}:${mount.target}:kind=disk,size=${mount.size}`);
        continue;
      }
      const source = mount.type === "volume" ? await this.homePath(mount.source) : await realpath(mount.source);
      if (/[:,\x00-\x1f]/.test(source)) throw new Error("invalid microsandbox mount source");
      const info = await stat(source);
      if (!info.isDirectory() && !info.isFile()) throw new Error("microsandbox mounts require ordinary files or directories");
      args.push(info.isDirectory() ? "--mount-dir" : "--mount-file", `${source}:${mount.target}:${mount.readOnly ? "ro," : ""}uid=1000,gid=1000`);
    }
    await this.checked(args);
    try { await this.launchMain(spec.name, still); } catch (error) {
      await this.checked(["stop", spec.name]).catch(() => {});
      throw error;
    }
  }

  /** msb create/start boots an idle VM; launch the effective image command as a durable managed job. */
  private async launchMain(name: string, still?: CommitGuard): Promise<void> {
    const item = this.json(msbVm, await this.checked(["inspect", name, "--format", "json"]));
    const entrypoint = item.config?.runtime?.entrypoint ?? [], cmd = item.config?.runtime?.cmd ?? [];
    if (!Array.isArray(entrypoint) || !Array.isArray(cmd)) throw new Error("invalid microsandbox image command");
    const command: unknown[] = [...entrypoint, ...cmd];
    if (!command.length || !command.every((part): part is string => typeof part === "string")) throw new Error("microsandbox image has no executable entrypoint");
    // Do this before launching either agent and before its readiness deadline starts. msb preserves the
    // image's uid/workdir/env, so setup has precisely the pet's existing rights and proxied networking.
    await this.checked(["exec", "--stream", "--no-tty", name, "--", "sh", "-c", GUEST_TRUST_SETUP]);
    if (!this.withoutServices.has(name)) await this.startGuestServices(name);
    if ((item.config?.env ?? []).some((each) => each.key === "HOUSEHOLD_SKILLS_DIRECTORY")) {
      await this.checked(["exec", "--stream", "--no-tty", name, "--", "python3", "-"], { stdin: GUEST_SKILLS_SETUP });
    }
    // A VM with no setup and no on-start (a scout's: its image holds its tools) runs neither exec, not even the wrapper.
    const phases = !this.withoutPhases.has(name);
    if (phases) await this.runEnvironmentPhase(name, "setup", true);
    await this.afterSetup.get(name)?.();
    if (phases) await this.runEnvironmentPhase(name, "onStart", true);
    // Asked at the dispatch of the agent's start, after every await of the launch (its setup, `afterSetup`, msb's
    // readiness): one no longer to be launched starts nothing (the caller stops its VM).
    const job = (await this.checked(["exec", "--detach", "--no-stdin", "--no-tty", name, "--", ...command], {}, still)).trim();
    if (!JOB_ID.test(job)) throw new Error("invalid microsandbox main job identifier");
    await this.checked(["modify", name, "--label", `${MAIN_JOB_LABEL}=${job}`]);
  }

  /** Nested Docker needs ext4, not the guest's overlay/virtio-fs root: a named disk, kept when a VM goes. */
  private async ensureDisk(name: string, size: string): Promise<void> {
    if (!VOLUME_NAME.test(name) || !/^[1-9][0-9]*[MG]$/.test(size)) throw new Error("invalid microsandbox disk");
    if ((await this.msb(["volume", "inspect", name])).ok) return;
    await this.checked(["volume", "create", name, "--kind", "disk", "--size", size, "--quiet"]);
  }

  /**
   * Removes a disk, and says so only once it is gone. Absence is only what a listing that worked says: a failed read is
   * a failure, never "no such disk" (a disk taken for gone would be mounted again, data and all, under its name).
   */
  async removeDisk(name: string): Promise<"removed" | "absent"> {
    if (!VOLUME_NAME.test(name)) throw new Error("invalid microsandbox disk");
    if (!(await this.diskListed(name))) return "absent";
    await this.checked(["volume", "remove", name, "--quiet"]);
    if (await this.diskListed(name)) throw new Error("microsandbox disk still there after its removal");
    return "removed";
  }

  /** Whether msb's listing of volumes (names only) has `name`; throws when it cannot be read. */
  private async diskListed(name: string): Promise<boolean> {
    return (await this.checked(["volume", "list", "--quiet"])).split("\n").map((line) => line.trim()).includes(name);
  }

  private async startGuestServices(name: string): Promise<void> {
    const installed = (await this.checked(["exec", "--stream", "--no-tty", name, "--", "sh", "-c", GUEST_SERVICES_INSTALL], { stdin: GUEST_SERVICES_SCRIPT })).trim();
    // Minimal fixture/custom images without Docker retain the ordinary runtime contract.
    if (installed === "skipped") return;
    if (installed !== "installed") throw new Error("invalid microsandbox guest services response");
    const job = (await this.checked(["exec", "--detach", "--no-stdin", "--no-tty", name, "--", "sudo", "-n", "sh", "/etc/household/guest-services.sh"])).trim();
    if (!JOB_ID.test(job)) throw new Error("invalid microsandbox guest services job identifier");
    await this.checked(["exec", "--stream", "--no-tty", "--timeout", "65s", name, "--", "sh", "-c", GUEST_SERVICES_READY], { timeoutMs: 70_000 });
  }

  /** Startup and MCP retries share one invocation per VM; rerunning never restarts the live agent. */
  configureEnvironmentSetup(name: string, setup?: string, onStart?: string): void {
    this.setupScripts.set(`${name}/setup`, setup ?? "");
    this.setupScripts.set(`${name}/onStart`, onStart ?? "");
  }

  runEnvironmentSetup(name: string, setup?: string, phase: EnvironmentPhase = "setup"): Promise<EnvironmentSetupResult> {
    if (arguments.length > 1) this.setupScripts.set(`${name}/${phase}`, setup ?? "");
    return this.runEnvironmentPhase(name, phase, false);
  }

  private runEnvironmentPhase(name: string, phase: EnvironmentPhase, automatic: boolean, requestedSource?: string): Promise<EnvironmentSetupResult> {
    const key = `${name}/${phase}`;
    const source = requestedSource ?? this.setupScripts.get(key) ?? "";
    const identity = JSON.stringify([phase, source, automatic]);
    const pending = this.setupRuns.get(name);
    if (pending) {
      if (this.setupRunSources.get(name) === identity) return pending;
      return pending.then(() => this.runEnvironmentPhase(name, phase, automatic, source));
    }
    const execution = (async (): Promise<EnvironmentSetupResult> => {
      const setup = await this.msb(["exec", "--stream", "--no-tty", "--timeout", "915s", name, "--", "sh", "-c", environmentScript(phase, automatic)], { stdin: source, timeoutMs: ENVIRONMENT_SETUP_HOST_TIMEOUT_MS });
      if (!setup.ok) throw new Error("microsandbox environment setup execution failed");
      const response = setup.stdout.trim();
      const attempted = !response.startsWith("existing:");
      const status = attempted ? response : response.slice(9);
      if (status !== "complete" && status !== "failed" && status !== "skipped") throw new Error("invalid microsandbox environment setup response");
      const file = phase === "setup" ? "setup" : "on-start";
      const result: EnvironmentSetupResult = { status, ...(attempted ? {} : { attempted: false }), logPath: `~/environment/${file}.log`, statusPath: `~/environment/${file}.status` };
      this.setupResults.set(key, result);
      return { ...result };
    })();
    this.setupRunSources.set(name, identity);
    this.setupRuns.set(name, execution);
    void execution.finally(() => { if (this.setupRuns.get(name) === execution) { this.setupRuns.delete(name); this.setupRunSources.delete(name); } }).catch(() => {});
    return execution;
  }

  environmentSetupResult(name: string, phase: EnvironmentPhase = "setup"): EnvironmentSetupResult | undefined {
    const result = this.setupResults.get(`${name}/${phase}`);
    return result && { ...result };
  }

  /** Runs a start or stop of the VM, which shows `state` meanwhile (`inspect`). */
  private async pass<T>(name: string, state: "starting" | "stopping", work: () => Promise<T>): Promise<T> {
    this.passing.set(name, state);
    try { return await work(); } finally { this.passing.delete(name); }
  }

  /**
   * Whether the main job is live (`running`), over (`exited`: missing or dead main jobs are not healthy pets even
   * when the surrounding VM is still resident), or in a state Household does not know (`unknown`).
   */
  private async mainJob(name: string, labels: Record<string, string>): Promise<"running" | "exited" | "unknown"> {
    const job = labels[MAIN_JOB_LABEL];
    if (!job) return "exited";
    if (!JOB_ID.test(job)) throw new Error("invalid microsandbox main job identifier");
    const result = await this.msb(["inspect", name, "--job", job, "--format", "json"], { timeoutMs: 5000 });
    if (!result.ok) throw new Error("microsandbox main job inspection failed");
    const info = this.json(msbJob, result.stdout);
    if (info.id !== job || typeof info.state !== "string") throw new Error("invalid microsandbox main job response");
    return LIVE_JOB.includes(info.state) ? "running" : OVER_JOB.includes(info.state) ? "exited" : "unknown";
  }

  /**
   * Residual risk, accepted: msb removes by name only, so the check and the removal are two calls. Every change this
   * Household makes to its VMs goes through its one queue, so what remains is an outside actor removing our VM and
   * another instance creating one of the same name between the inspect just before `msb remove` and that remove. The
   * window is kept to those two back-to-back calls (nothing else in between), and a VM found under the name afterwards
   * with other labels is reported (`replaced`), never taken for ours.
   */
  removeContainerIf(name: string, expected: Readonly<Record<string, string>>, still?: CommitGuard): Promise<"removed" | "absent" | "mismatch" | "replaced"> {
    return this.pass(name, "stopping", async () => {
      if (!(await this.machine(name))) return "absent";
      // Inspected right before the remove, with nothing between the check and it.
      const item = this.json(msbVm, await this.checked(["inspect", name, "--format", "json"]));
      const labels = item.config?.labels ?? {};
      if (Object.entries(expected).some(([key, value]) => labels[key] !== value)) return "mismatch";
      await this.checked(["remove", "--force", name], {}, still);
      this.setupResults.delete(`${name}/setup`);
      // What it was made with goes with it: a VM made again under the name says its own.
      this.withoutServices.delete(name);
      this.withoutPhases.delete(name);
      this.afterSetup.delete(name);
      this.setupScripts.delete(`${name}/setup`);
      this.setupScripts.delete(`${name}/onStart`);
      this.setupResults.delete(`${name}/onStart`);
      const after = await this.machine(name);
      if (!after) return "removed";
      if (Object.entries(expected).some(([key, value]) => after.labels[key] !== value)) return "replaced";
      throw new Error("bot VM still there after its removal");
    });
  }

  startContainer(name: string, still?: CommitGuard): Promise<void> {
    return this.pass(name, "starting", () => this.start(name, still));
  }

  private async start(name: string, still?: CommitGuard): Promise<void> {
    const item = this.json(msbVm, await this.checked(["inspect", name, "--format", "json"]));
    if (item.status === "Paused") return;
    if (item.status === "Running") {
      const job = await this.mainJob(name, item.config?.labels ?? {});
      if (job === "running") return;
      // Launching another agent next to one in a state Household cannot read could run it twice.
      if (job === "unknown") throw new Error("unknown microsandbox main job state");
    }
    if (item.status !== "Running") {
      const resources = item.config?.resources;
      if (resources) await this.checked(["modify", name, "--label", `${ACTIVE_RESOURCES_LABEL}=${JSON.stringify({ cpus: resources.cpus, memoryMiB: resources.memory_mib })}`]);
      await this.checked(["start", name]);
    }
    try { await this.launchMain(name, still); } catch (error) {
      await this.checked(["stop", name]).catch(() => {});
      throw error;
    }
  }
  async configureLaunch(name: string, { env, labels }: { env: Record<string, string>; labels: Record<string, string> }): Promise<void> {
    const item = this.json(msbVm, await this.checked(["inspect", name, "--format", "json"]));
    if (item.status === "Running" || item.status === "Paused") throw new Error("stop the bot VM before changing its launch configuration");
    const before = String(item.config?.labels?.[ENV_KEYS_LABEL] ?? "").split(",").filter(Boolean);
    const args = ["modify", name];
    for (const [key, value] of Object.entries(env)) args.push("--env", `${key}=${value}`);
    for (const key of before) if (!Object.hasOwn(env, key)) args.push("--env-rm", key);
    for (const [key, value] of Object.entries({ ...labels, [ENV_KEYS_LABEL]: Object.keys(env).join(",") })) args.push("--label", `${key}=${value}`);
    await this.checked(args);
  }

  async label(name: string, labels: Record<string, string>): Promise<void> {
    const args = ["modify", name];
    for (const [key, value] of Object.entries(labels)) args.push("--label", `${key}=${value}`);
    await this.checked(args);
  }

  async configureResources(name: string, resources: import("../core/resources").PetResources): Promise<void> {
    const item = this.json(msbVm, await this.checked(["inspect", name, "--format", "json"]));
    const current = item.config?.resources;
    if (!current) throw new Error("microsandbox resource configuration unavailable");
    // Preserve the boot's maxima before staging a resize, including VMs created before this label existed.
    if ((item.status === "Running" || item.status === "Paused") && !item.config?.labels?.[ACTIVE_RESOURCES_LABEL])
      await this.checked(["modify", name, "--label", `${ACTIVE_RESOURCES_LABEL}=${JSON.stringify({ cpus: current.cpus, memoryMiB: current.memory_mib })}`]);
    if (current.cpus === resources.cpus && current.memory_mib === resources.memoryMiB) return;
    // Persist both effective and boot-time maximum values; reductions and growth apply on the next boot.
    await this.checked(["modify", name, "--cpus", String(resources.cpus), "--max-cpus", String(resources.cpus),
      "--memory", `${resources.memoryMiB}M`, "--max-memory", `${resources.memoryMiB}M`, "--next-start"]);
  }

  async stopContainer(name: string): Promise<void> { await this.pass(name, "stopping", () => this.checked(["stop", name])); }
  async isRunning(name: string): Promise<boolean> { return (await this.container(name))?.state === "running"; }

  async listContainers(label: string): Promise<ContainerInfo[]> {
    const listed = this.json(msbInventory, await this.checked(["list", "--label", label, "--format", "json"]), "invalid microsandbox inventory");
    return Promise.all(listed.map((row) => this.inspect(row.name)));
  }

  /** `listContainers` by the VMs' own lifecycle (`machine`): a running VM whose main job is over is running. */
  async listMachines(label: string): Promise<ContainerInfo[]> {
    const listed = this.json(msbInventory, await this.checked(["list", "--label", label, "--format", "json"]), "invalid microsandbox inventory");
    return Promise.all(listed.map((row) => this.inspect(row.name, false)));
  }

  container(name: string): Promise<ContainerInfo | undefined> { return this.find(name, true); }

  /** Raw VM lifecycle for coherent backups/import guards: a dead main job can leave other guest jobs alive. */
  machine(name: string): Promise<ContainerInfo | undefined> { return this.find(name, false); }

  private async find(name: string, workload: boolean): Promise<ContainerInfo | undefined> {
    const listed = this.json(msbInventory, await this.checked(["list", "--format", "json"]), "invalid microsandbox inventory");
    return listed.some((row) => row.name === name) ? this.inspect(name, workload) : undefined;
  }

  private async inspect(name: string, workload = true): Promise<ContainerInfo> {
    const item = this.json(msbVm, await this.checked(["inspect", name, "--format", "json"]));
    if (item.name !== name || typeof item.status !== "string" || !item.config?.labels) throw new Error("invalid microsandbox inspection");
    const active = item.config.labels[ACTIVE_RESOURCES_LABEL];
    const resources = active ? this.json(activeResources, active) : item.config.resources && { cpus: item.config.resources.cpus, memoryMiB: item.config.resources.memory_mib };
    const root = rootBackingOf(item.active_config?.image ?? item.config.image);
    return { name, state: await this.stateOf(name, item.status, item.config.labels, workload), labels: item.config.labels, ...(root ? { root } : {}),
      ...(["Running", "Paused", "Starting", "Draining"].includes(item.status) && resources ? { resources } : {}) };

  }

  /**
   * A VM's state word. Of its workload (`workload`), a VM this runtime is starting or stopping is so whatever msb
   * says, and a running VM is as its main job is: `exited` once it is over, `unknown` in a state of msb's
   * Household does not know (one VM's never fails a whole inventory; starting such a VM refuses).
   */
  private async stateOf(name: string, status: string, labels: Record<string, string>, workload: boolean): Promise<string> {
    const passing = workload ? this.passing.get(name) : undefined;
    if (passing) return passing;
    if (workload && status === "Running") {
      const job = await this.mainJob(name, labels);
      if (job !== "running") return job;
    }
    return PASSING_STATUS[status] ?? status.toLowerCase();
  }

  async exec(name: string, command: string[], stdin?: string, timeoutMs = 5_000, still?: CommitGuard, { lasting = false, signal, maxOutput }: { lasting?: boolean; signal?: AbortSignal; maxOutput?: number } = {}): Promise<{ ok: boolean; output: string; fenced?: true; frozen?: true; unrun?: true }> {
    const freezes = this.options.freezes;
    // Frozen for a backup: nothing runs in it now (`unrun`), and that is no failure of the VM's (`frozen`).
    if (freezes?.frozen(name)) return { ok: false, output: "", frozen: true, unrun: true };
    const epoch = freezes?.epoch(name);
    freezes?.enter(name);
    let result: RunResult;
    try {
      // Its guard asked at the dispatch boundary (`msb`), after msb's readiness: refused, nothing is spawned.
      // A lasting one is bounded by its own timeout, never killed by a stop's cancel (`cancel`); a leased one runs on its
      // lease's signal besides (its end or cap stops it), and the process's last `cancel(true)` ends either.
      const own = signal ? AbortSignal.any([signal, this.lasting.signal]) : lasting ? this.lasting.signal : undefined;
      try { result = await this.msb(["exec", "--stream", "--no-tty", "--timeout", `${Math.ceil(timeoutMs / 1000)}s`, name, "--", ...command], { stdin, timeoutMs: timeoutMs + 5_000, ...(own ? { signal: own } : {}), ...(maxOutput === undefined ? {} : { maxBytes: maxOutput, maxStderrBytes: Math.max(maxOutput, MSB_STDERR_MAX), strict: true }) }, still); }
      catch (error) {
        if (error instanceof Lapsed) return { ok: false, output: "", fenced: true };
        throw error;
      }
    } finally {
      freezes?.leave(name);
    }
    // Ran across a freeze (in flight as it came, as hung as the VM): whatever msb said, it is `frozen`, not a failure.
    if (freezes && freezes.epoch(name) !== epoch) return { ok: false, output: "", frozen: true };
    return { ok: result.ok, output: result.stdout };
  }
  async attach(name: string, command: string[]): Promise<number> {
    const result = await this.msb(["exec", "--tty", name, "--", ...command], { inherit: true, timeoutMs: undefined });
    return result.code ?? 1;
  }
  async pause(name: string): Promise<void> { await this.checked(["pause", name]); }
  async unpause(name: string): Promise<void> {
    if ((await this.container(name))?.state === "paused") await this.checked(["resume", name]);
  }

  /** An msb JSON answer, of the shape `schema` reads; any other fails as `problem`. */
  private json<T>(schema: z.ZodType<T>, text: string, problem = "invalid microsandbox response"): T {
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new Error("invalid microsandbox response"); }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new Error(problem);
    return parsed.data;
  }
}
