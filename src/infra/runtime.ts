import type { CommitGuard } from "../core/agent";
import type { EnvironmentPhase } from "../core/environment";
import type { EnvironmentSetupResult } from "./environment-setup";
import type { HomeVolume } from "../core/names";
import type { ImageSource, ImageState, PreparedImage } from "../core/image-lock";

/** What Household does with a pet's VM and its storage (MicrosandboxRuntime, host home storage); faked in tests. */
export interface ContainerRuntime {
  /**
   * Makes an agent's image ready to boot: resolves to the reference VMs boot from (the release's in its registry,
   * or `tag` when built here) and its id, which changes whenever the image content does. `fetching` hears when it
   * is not here yet and has to be downloaded or built (minutes, the first time). `contextDir`: its build context; none
   * when Household has no folder for it (a release's, pinned by its lock).
   */
  prepareImage(tag: string, contextDir: string | undefined, fetching?: () => void): Promise<{ ref: string; id: string }>;
  /**
   * Where `prepareImage` takes that image from (pinned by digest, built here, or not to be had), resolved once per
   * image and process: what a scout's Run card shows is what its VM is made from. None: not known before it is made.
   */
  imageSource?(tag: string, contextDir: string | undefined): Promise<ImageSource>;
  /**
   * Where standard scout image `image` (`household-scout-<harness>`) comes from, its harness image's folder
   * `parentContext`: resolved once per image and process, as `imageSource` is. None: scouts have no standard image here.
   */
  scoutImageSource?(image: string, parentContext: string | undefined): Promise<ImageSource>;
  /**
   * Standard scout image `image` made ready to boot (pulled by its pin, or built here `FROM` harness image `parent`, as
   * `prepareImage` decides for that one): what a scout run's VM is made from. `signal` ends its download (its run left).
   */
  prepareScoutImage?(image: string, parent: string, parentContext: string | undefined, signal?: AbortSignal): Promise<PreparedImage>;
  /** What the runtime holds of a prepared image now, read within `timeoutMs` (`unknown`: no answer in time): never a pull. */
  inspectImage?(image: PreparedImage, timeoutMs: number): Promise<ImageState | "unknown">;
  /** Starts detached, unprivileged; the container is removed when it exits. */
  runContainer(spec: ContainerSpec): Promise<void>;
  isRunning(name: string): Promise<boolean>;
  /** All containers (running or not) matching a `key=value` label, in one call. */
  listContainers(label: string): Promise<ContainerInfo[]>;
  /**
   * Runs a command in a running container. A command that does not finish in time (5 s unless given) is killed and
   * fails. `still`: its commit guard, asked right before the command is spawned: refused, nothing runs (`fenced`).
   */
  /**
   * `frozen`: a backup froze the VM (before, or while it ran): nothing failed, it is not now (infra/freezes.ts); before
   * it ran, `unrun` too: nothing was spawned.
   * `lasting`: its outcome is the only copy of something (a sign-in renewal's new tokens): a `cancel()` spares it, its
   * own timeout bounds it. `signal`: it runs on this signal (a renewal's lease, p6-design.md §4.7): a `cancel()` spares
   * it too, its abort (or its own timeout) stops it; `cancel(true)` still ends it as the process exits.
   * `maxOutput`: at most that many bytes of its output, counted before decoding, which must be valid UTF-8: past it, or
   * not UTF-8, it is killed and fails with nothing of its output (a throwaway VM's answers are untrusted). The runtime's
   * own diagnostics (msb's stderr) have a separate, larger bound, so they never kill a small-capped command.
   */
  exec(container: string, command: string[], stdin?: string, timeoutMs?: number, still?: CommitGuard, options?: { lasting?: boolean; signal?: AbortSignal; maxOutput?: number }): Promise<{ ok: boolean; output: string; fenced?: true; frozen?: true; unrun?: true }>;
  /** Runs an interactive command in a container on the caller's terminal; resolves to its exit code. */
  attach(container: string, command: string[]): Promise<number>;
  /** A container by name (running or not, Household's or not), or undefined when there is none. */
  container(name: string): Promise<ContainerInfo | undefined>;
  /** Freezes a running container's processes (`docker pause`) until `unpause`; unpausing one not paused is a no-op. */
  pause(container: string): Promise<void>;
  unpause(container: string): Promise<void>;
  /** Whether a named volume exists and has files. */
  volumeHasFiles(volume: string): Promise<boolean>;
  /** Writes the volume's files as a tar to host file `file`, the volume mounted read-only. */
  saveVolume(volume: string, file: string, options?: { signal?: AbortSignal; maxBytes?: number }): Promise<void>;
  /**
   * Replaces the volume's files with those of tar `file` (modes and file times kept; owner: the pets' uid; the
   * volume's own dir as it is), creating it if missing. The old files go only once the new ones are all unpacked.
   * `restore`: the restore it is part of (its record's suffix), so that only its own `--abandon` puts the old files back.
   */
  loadVolume(volume: string, file: string, restore?: string): Promise<void>;
  /**
   * Kills the calls running now (an image build, say), so a shutdown does not wait for them; later calls run. A lasting
   * exec is spared unless `everything` (once nothing waits for it any more).
   */
  cancel(everything?: boolean): void;
}

export interface ContainerSpec {
  name: string;
  image: string;
  /** Saved guest setup; excluded from the lifecycle spec hash. Never passed as environment or labels. */
  environmentSetup?: string;
  environmentOnStart?: string;
  cpus?: number;
  env?: Record<string, string>;
  labels?: Record<string, string>;
  mounts?: Mount[];
  limits?: { pids: number; memory: string };
  /** Skip the guest services (nested Docker and its readiness): a throwaway VM that runs one command needs none. */
  noGuestServices?: boolean;
  /**
   * Skip the setup and on-start execs, their wrappers included (a scout's VM: its image holds its tools, nothing is
   * installed at its start). The trust setup and the skill links still run.
   */
  noEnvironmentPhases?: boolean;
  /** Called once its setup script has run, before its agent starts: what was open for the setup only closes. */
  afterSetup?: () => Promise<void>;
  /**
   * The commit guard (`CommitGuard`): asked synchronously right before the agent starts, after every await of the
   * launch (its setup, `afterSetup`). False, or a throw: the agent is not started, the VM is stopped, and the launch
   * fails with `Lapsed` (or what the guard threw).
   */
  still?: CommitGuard;
}

/** The commit guard (core's `CommitGuard`): asked synchronously right before an irreversible step. */
export type { CommitGuard };

/** A step its commit guard (`CommitGuard`) refused right before it was taken: nothing of it was done. */
export class Lapsed extends Error {
  constructor(what: string) {
    super(`${what}: no longer to be done`);
    this.name = "Lapsed";
  }
}

/**
 * A host path (`bind`, must exist), a named home volume (`volume`, created on first use), or a named ext4 disk
 * (`disk`, of `size`, created on first use): a disk outlives the VMs that mount it, until `removeDisk`.
 */
export type Mount =
  | { type: "bind" | "volume"; source: string; target: string; readOnly?: boolean }
  | { type: "disk"; source: string; target: string; size: string };

export interface ContainerInfo {
  /** Physical resident VM maxima, not staged next-boot settings. Absent for stopped VMs. */
  resources?: import("../core/resources").PetResources;
  name: string;
  /** What holds what the VM writes to its root, by the configuration it runs with; absent when it says neither. */
  root?: "disk" | "memory";
  /** The runtime's state word: running, stopped, paused, … */
  state: string;
  labels: Record<string, string>;
}


/** Image production is independent of the execution runtime (Docker builds, microsandbox imports). */
export interface ImageBuilder {
  /**
   * `buildArgs`: the build's arguments (a scout image's `AGENT_IMAGE`, its parent). `signal`: this build's own (a scout
   * run's preparation): its abort stops it, and nothing else; `cancel()` stops every one.
   */
  buildImage(tag: string, contextDir: string, buildArgs?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string>;
  exportImage(tag: string, file: string, signal?: AbortSignal): Promise<void>;
  cancel(): void;
}

/** Pet lifecycle and command execution. */
export type PetRuntime = Pick<ContainerRuntime,
  "runContainer" | "isRunning" | "listContainers" | "exec" | "attach" | "container" | "pause" | "unpause" | "cancel"
> & {
  /** Stage resource settings on the same VM; applies at its next boot. */
  configureResources?(name: string, resources: import("../core/resources").PetResources): Promise<void>;
  /** Physical VM state independent of the managed agent workload. */
  machine?(name: string): Promise<ContainerInfo | undefined>;
  /** Stop/start the existing VM, preserving its root filesystem and disks. */
  /** `still`: its commit guard, asked right before its agent starts (`ContainerSpec.still`). */
  startContainer?(name: string, still?: CommitGuard): Promise<void>;
  /**
   * Replaces the environment Household gave a stopped VM (every later exec's, its agent's included) and sets labels:
   * a running VM keeps its environment until it is restarted.
   */
  configureLaunch?(name: string, launch: { env: Record<string, string>; labels: Record<string, string> }): Promise<void>;
  /** Sets labels on a VM, running or not, changing nothing else. */
  label?(name: string, labels: Record<string, string>): Promise<void>;
  /**
   * Removes a named disk no VM mounts any more, and resolves only once it is gone: "removed", or "absent" when a
   * listing that worked says there was none. A failed read is a failure, never absence.
   */
  removeDisk?(name: string): Promise<"removed" | "absent">;
  /**
   * Removes the VM `name` only if it is there with every label `expected` has: "removed" once it is gone (checked),
   * "absent" when there was none, "mismatch" when the one there is another (nothing is touched), "replaced" when it
   * was removed but a VM without those labels has the name right after (another's, made in between). `still`: its commit
   * guard, asked at the removal's dispatch, after its inspection (`CommitGuard`): false, nothing is removed (`Lapsed`).
   */
  removeContainerIf?(name: string, expected: Readonly<Record<string, string>>, still?: CommitGuard): Promise<"removed" | "absent" | "mismatch" | "replaced">;
  /** Detach a native resume pointer in a persistent home, only while its VM is stopped. */
  /** `volume`: a bot's home as a handle hands it out (or the reload queue's placement), never a name built by hand. */
  /** `still`: its commit guard, asked right before the pointer is moved, after every await (`CommitGuard`). */
  resetSession?(volume: HomeVolume, file: string, still?: CommitGuard): Promise<void>;
  stopContainer?(name: string): Promise<void>;
  /** Reruns user setup in the existing VM without restarting its agent. */
  runEnvironmentSetup?(name: string, setup?: string, phase?: EnvironmentPhase): Promise<EnvironmentSetupResult>;
  /** Refreshes the saved setup for future startup, including adopted VMs; no guest execution. */
  configureEnvironmentSetup?(name: string, setup?: string, onStart?: string): void;
  /** Last completed setup result from this runtime instance, without guest IO. */
  environmentSetupResult?(name: string, phase?: EnvironmentPhase): EnvironmentSetupResult | undefined;
  /** What VM `name`'s root disk and its disk `disk` (none: it has none) take on the host and their sizes, without entering the VM: cheap. */
  diskUse?(name: string, disk: string | undefined): Promise<{ system: import("../core/metrics").DiskUse | null; docker: import("../core/metrics").DiskUse | null }>;
  /** The tag VM `name` mounted home volume `volume` with, as the runtime recorded it; null when not on record. */
  homeMountTag?(name: string, volume: string): Promise<string | null>;
  /** A home volume's size on the host: a walk of the folder, slow on a big one (`FolderSize`). */
  homeUse?(volume: string, signal?: AbortSignal): Promise<import("./host-storage").FolderSize>;
  /** Free space on the volume that holds a home. */
  homeFree?(volume: string): Promise<number | null>;
  /** Free space on the host where the homes and the VMs' disks are. */
  hostFree?(): Promise<import("../core/metrics").HostFree>;
  /** The runtime's storage as it was when it started (microsandbox's folders); null when it could not be read. */
  storageAtStart?(): import("./microsandbox-paths").MicrosandboxSnapshot | null;
  /** The environment a process of the runtime's CLI started elsewhere (a preview's) must get: pinned to its storage. */
  msbEnv?(): Readonly<Record<string, string>>;
  /** Why the runtime's own files are not kept from the bots, `extra` folders counted too; none when they are. */
  msbIsolation?(extra?: readonly string[]): string | undefined;
  /** Starts one runtime CLI process for a stream (a preview's), through every check a launch passes; throws when refused. */
  /** `vm`: the VM it is into, refused (`FrozenError`) while a backup has it frozen. */
  spawnStream?(args: string[], vm?: string): import("node:child_process").ChildProcessWithoutNullStreams;
  /** The host folders mounted writable in VMs as the runtime recorded them: of the VMs `names`, or of all there are. */
  mountedShares?(names?: readonly string[]): { shares: import("./microsandbox-runtime").MountedShare[]; unknown?: string };
  /** Why these folders alone would reach the runtime's own files; none when they would not. */
  msbOverlap?(folders: readonly string[]): string | undefined;
  /** Why a folder cannot be shared because it would put the runtime's own files in bots' reach, said of that share; none when it would not. */
  msbShareRefusal?(folder: string): string | undefined;
  /** The isolation predicate's view now: the folders bots can reach (with identities) and its verdict. */
  msbReach?(): import("../infra/microsandbox-isolation").MsbReach;
  /** Tells the runtime where the shared folders mounted in placed VMs are (all the isolation check counts of shares). */
  trackShares?(shares: () => { shares: readonly string[]; unknown?: string }): void;
  /** The runtime CLI's executable, resolved once, for one of its processes started elsewhere (a preview's). */
  executable?(): string;
  /** The runtime's storage folders as it started and their identities, for a command that borrows its pin. */
  storageIdentities?(): import("./microsandbox-paths").FolderIdentities | null;
  /** Why no VM may be made or changed now: the runtime's storage moved since it started; none when it did not. */
  storageMoved?(): string | undefined;
  /** Which incarnation VM `name` is, read cheaply (no runtime call): changes when it is made again; null when none. */
  vmFolderId?(name: string): Promise<string | null>;
  /**
   * Which boot VM `name` is in, or last was, as the runtime records it on the host (a file read, no runtime call):
   * changes at every start of the VM. Null when there is none or it cannot be read and checked.
   */
  runtimeBootId?(name: string): Promise<string | null>;
};

/** Home storage is independent of the machine that runs a pet. */
export type StorageRuntime = Pick<ContainerRuntime, "volumeHasFiles" | "saveVolume" | "loadVolume">;
