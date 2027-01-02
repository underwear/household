import { placementOf, profileOf, roleOf } from "../core/agent-profile";
import { AGENT_TOOL_ENV } from "../core/install-env";
import { COMMAND_ENV_VARIABLE } from "../core/harness-env";
import { effectivePetHome, PET_WORKSPACE, petInstructionsPath } from "../core/household";
import { scoutImageLabel, type ScoutImage } from "../core/scouts";
import type { ImageState, PreparedImage } from "../core/image-lock";
import { scoutImageName } from "../core/scout-image-lock";
import { petResources, type ResourceAllocation } from "../core/resources";
import type { EnvironmentPhase } from "../core/environment";
import type { DiskUse, HostFree } from "../core/metrics";
import type { FolderSize } from "../infra/host-storage";
import type { PetInstructions } from "../infra/pet-instructions";
import type { EventLog } from "../infra/event-log";
import { HouseSkills, GUEST_SKILLS, BUILTIN_SKILLS, GUEST_BUILTIN_SKILLS, PERSONAL_SKILLS, scoutSkillPresent } from "../infra/house-skills";
import { harnessLayouts, knownAgents, withOwnLayout, type HarnessLayout } from "./agents";
import { harnessImageName, type UtilityImage } from "./harness-images";
import { createHash, randomBytes } from "node:crypto";
import { connectorEnv, type AgentAdapter, type Exec } from "../core/agent";
import { Lapsed, type CommitGuard, type ContainerInfo, type ContainerRuntime, type ContainerSpec, type Mount, type PetRuntime } from "../infra/runtime";
import type { PlacedPet } from "./agents";
import { VOLUMES_ROOT, volumeTarget, type Volume } from "../core/volumes";
import { HouseholdError } from "../core/errors";
import { NO_MSB } from "../infra/microsandbox-runtime";
import { mountable, overlapOf, protectedPaths, volumeOverlap, type ProtectedFolder } from "../infra/volume-folders";
import { LifecycleProgress } from "./lifecycle-progress";
import { petContainer, petDockerDisk, petScopedDisk, type HomeVolume } from "../core/names";
import { homeVolume, placementHome } from "./homes";

export const agentImage = (agent: Pick<AgentAdapter, "name">) => harnessImageName(agent.name);
/** The variable naming what a VM's agent's own commands must get as they are (core/harness-env.ts `COMMAND_ENV_VARIABLE`). */
export const COMMAND_ENV = COMMAND_ENV_VARIABLE;

/**
 * `placement`: the placement (`placementOf`) the VM was launched for, with the launch it was written with
 * (`<placement>@<launch>`), so it proves nothing once another launch (an older Household's) has replaced that one.
 */
const LABEL = { owner: "household.owner", house: "household.house", pet: "household.pet", identity: "household.identity", launch: "household.launch", env: "household.env", volumes: "household.volumes", placement: "household.placement", lineage: "household.vm", disk: "household.disk" };
/** The placement label of a VM launched as `placed` with launch `launch`. */
const placementLabel = (placed: PlacedPet, launch: string) => ({ [LABEL.placement]: `${placementOf(profileOf(placed))}@${launch}` });
/** A VM spec's placement label, written wherever its launch label is. */
const placementOfVm = (vm: { spec: { labels?: Record<string, string> } }) => vm.spec.labels?.[LABEL.placement] === undefined ? {} : { [LABEL.placement]: vm.spec.labels[LABEL.placement]! };
/**
 * The disk label of a VM made with no Docker disk (a scout's): its deletion removes no disk, and monitoring reads none.
 * A VM with no disk label at all was made before that label, with its pet's legacy disk (`diskOf`).
 */
const NO_DISK = "none";
/** How long a scout's prepared image is looked at right before its VM is made: a read, never a pull. */
const SCOUT_IMAGE_LOOK_MS = 10_000;
/** Labels Household's own throwaway VMs (`runUtility`), by instance: never `LABEL.owner`, whose VMs no placement wants a reload stops (`reconcile`). */
const UTILITY_LABEL = "household.utility";
/** Runtime states of a pet that lives: a paused one (an export reading its home) is not recreated. */
const ALIVE = new Set(["running", "paused"]);

/**
 * What a change to a pet does to its VM, by what it touches; reconcile follows this and nothing else.
 * - Identity: the image it boots, its mounts (home, house skills, CA, Docker disk), the gateway ports its network
 *   rules open. Fixed when the VM is created, so a change is a new VM (`recreate`). Its home and its
 *   Docker disk (images, containers, named volumes) carry over; its root filesystem (packages installed outside
 *   home) does not. A stopped or exited VM of an enabled pet is replaced the same way: the pet is meant to run.
 * - Launch configuration: its environment (Household's instructions, model, reasoning effort, mode, the placeholder
 *   of its key, its gateway token). The same VM restarts with the new one (`relaunch`). Its secrets' variables are
 *   not part of it: a secret works the moment it is saved (the gateway fills its placeholder in, and the bot is told
 *   it), so a new or changed one restarts nothing; its variable comes with the VM's next start (`env`).
 * - Resources (CPUs, memory) are staged on the same VM for its next boot, saved environment scripts for its next
 *   start: neither restarts it.
 * Otherwise a live VM is kept as it is (`adopt`), a stopped or exited one started (`start`), a missing one created.
 */
export type PetChange = "create" | "recreate" | "relaunch" | "start" | "adopt";

export function petChange(current: ContainerInfo | undefined, wanted: { identity: string; launch: string; env?: string }): PetChange {
  if (!current) return "create";
  const alive = ALIVE.has(current.state);
  if (current.labels[LABEL.identity] !== wanted.identity) return "recreate";
  // A VM an earlier Household launched has its whole environment's hash as its launch label: unchanged, it is kept.
  const launched = current.labels[LABEL.launch];
  if (launched !== wanted.launch && !(current.labels[LABEL.env] === undefined && launched === wanted.env)) return "relaunch";
  return alive ? "adopt" : "start";
}

/** What a VM launched as `vm` was launched with. */
const launchOf = (vm: PetVm): Launched => ({ env: vm.spec.env ?? {}, key: vm.key, secrets: vm.secrets });

/** A pet's VM as Household wants it, with the hashes of its identity and launch configuration. */
interface PetVm {
  spec: ContainerSpec;
  identity: string;
  /** Its environment but its secrets' variables: a change restarts it. */
  launch: string;
  /** Its whole environment: given to it whenever it starts anyway. */
  env: string;
  /** The variables of its key, and of its secrets. */
  key: readonly string[];
  secrets: readonly string[];
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

/** Short stable id of a Household instance, from its state dir; its pets carry it as a label. */
export function instanceId(stateDir: string): string {
  return createHash("sha256").update(stateDir).digest("hex").slice(0, 12);
}

/** The instance a container belongs to, by its label; undefined when it is not Household's. */
export const ownerOf = (info: ContainerInfo): string | undefined => info.labels[LABEL.owner];
/** The label every VM of instance `instance` carries (`listContainers`). */
export const ownedLabel = (instance: string) => `${LABEL.owner}=${instance}`;
/** Where pets see Household's CA certificate. */
const PET_CA_CERT = "/etc/household/ca.crt";
const PET_LIMITS = { pids: 512, memory: "2g" };
/** Room for the pet's Docker images, containers and named volumes. */
const DOCKER_DISK_SIZE = "10G";

/**
 * Where a bot can write on the host through one of its mounts: an area of Household's (every home, every house's shared
 * skills, every scout run), or a shared folder (`volume`, which may be another bot's to write even when read-only here).
 */
export type WritableArea = { area: "homes" | "houseSkills" | "scoutRuns" } | { area: "volume"; path: string };
/** One mount a VM gets: `writable` where the bot can write through it; `volume` for a shared folder (checked at mount). */
export interface PlannedMount { mount: Mount; writable?: WritableArea; volume?: Pick<Volume, "name" | "path" | "access"> }

/**
 * Every mount a pet's VM gets, in order: the one builder of VM mounts (`PetPlane`'s VM spec takes its mounts from it,
 * and `botWritableHostPaths` the folders bots can write to), so the two cannot drift. A new mount says whether, and
 * where, the bot can write through it.
 */
export function petMountPlan(placed: Pick<PlacedPet, "house" | "pet" | "scout" | "sideworker" | "volumes">, agentHome: string, skillsPath: string | undefined, disk: string | undefined, sources: { builtinSkills: string; caCert: string }): PlannedMount[] {
  const { house, pet } = placed;
  return [
    // A scout's one skill (amendment 9): Household's scout skill folder, read-only where a VM's skills are, nothing else
    // (no workspace skills, no built-in or plugin tree). A bot's: its house's skills and Household's built-in ones.
    ...(placed.scout ? (skillsPath ? [{ mount: { type: "bind" as const, source: skillsPath, target: GUEST_SKILLS, readOnly: true } }] : []) : skillsPath ? [
      { mount: { type: "bind" as const, source: skillsPath, target: GUEST_SKILLS }, writable: { area: "houseSkills" as const } },
      { mount: { type: "bind" as const, source: sources.builtinSkills, target: GUEST_BUILTIN_SKILLS, readOnly: true } },
    ] : []),
    // A scout's home is its run's own folder; its values are in its VM's memory, never mounted from the host (amendment 7).
    ...(placed.scout ? [
      { mount: { type: "bind" as const, source: placed.scout.homePath, target: agentHome }, writable: { area: "scoutRuns" as const } },
    ] : [{ mount: { type: "volume" as const, source: homeVolume(house, pet), target: effectivePetHome(placed, agentHome) }, writable: { area: "homes" as const } }]),
    ...(placed.sideworker ? [{ mount: { type: "volume" as const, source: homeVolume(house, placed.sideworker.parent), target: placed.sideworker.parentHome ?? agentHome }, writable: { area: "homes" as const } }] : []),
    ...(placed.volumes ?? []).map((volume) => ({ mount: { type: "bind" as const, source: volume.path, target: volumeTarget(volume.name), readOnly: volume.access === "read" }, volume, writable: { area: "volume" as const, path: volume.path } })),
    { mount: { type: "bind" as const, source: sources.caCert, target: PET_CA_CERT, readOnly: true } },
    // No Docker disk for a scout (decision P3): it runs no Docker service.
    ...(placed.scout || disk === undefined ? [] : [{ mount: { type: "disk" as const, source: disk, target: "/var/lib/docker", size: DOCKER_DISK_SIZE } }]),
  ];
}

export interface PetStatus {
  house: string;
  pet: string;
  agent: string;
  container: string;
  /** Runtime state, or `missing`. */
  state: string;
}

/** At most this many monitoring calls between two lookups of a disabled bot's VM that keep failing. */
const DISABLED_LOOKUP_BACKOFF = 32;

/** A pet as monitoring sees it: its state, and where its storage is. */
export interface MonitoredPet extends PetStatus {
  /** Its home in its VM: the guest probe reports the room left there. */
  home?: string;
  /** Its home volume on the host; none for a scout (its home is its run's own folder). */
  volume?: string;
  /** The Docker disk its VM mounts; known for a VM of this instance only. */
  disk?: string;
  /** Which incarnation its VM is (its folder's identity), for one of this instance: host figures are read of it only. */
  vm?: string;
  /** What holds its VM's root, by the configuration it runs with (`ContainerInfo.root`). */
  root?: "disk" | "memory";
  /** The placement of the agent under its name now (`placementOf`): its samples are bound to it. */
  placement: string;
  /** The epoch of its VM's changes when it was looked up, none in flight (`PetPlane.vmNow` checks it is so still). */
  changes?: number;
}

/** Whether a (re)started pet got ready. */
export interface PetStart {
  house: string;
  pet: string;
  ready: boolean;
  /** What the readiness check saw when the pet did not get ready, for the log. */
  output?: string;
  /** What the agent's readiness check found amiss, though it is ready (another permission mode), for the log. */
  warning?: string;
  /** The agent's process ended before it got ready: the VM is up, but nothing in it will answer. */
  exited?: true;
  /** Frozen for a backup's copy: not judged now (no verdict drawn from a paused VM); the reload after the hold asks again. */
  notJudged?: true;
}

export interface PetTransport {
  host: string;
  proxyPort: number;
  relayPort: number;
  tokenFor(pet: { house: string; pet: string }): string;
}

/** Why a reload restarts a running VM: a new image or mounts (`recreate`), or a changed launch (names only, no values). */
export type Relaunch = { kind: "recreate" } | { kind: "relaunch"; changed?: string[] };

/** The names whose values differ between two launch environments (added, removed or changed), sorted. */
export function changedKeys(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => before[key] !== after[key]).sort();
}

/** A launch as recorded: its environment, and which of its variables are its key's and its secrets'. */
interface Launched { env: Record<string, string>; key: readonly string[]; secrets: readonly string[] }
/** The key's variables, named as one, whatever its kind (`HOUSEHOLD_KEY`): what changed in a launch, in Household's terms. */
export const KEY_CHANGED = "HOUSEHOLD_KEY";
/**
 * What changed from launch `before` to `after`, by name: a key's variables (either launch's) as `KEY_CHANGED`, a
 * secret's left out (its placeholder only: the gateway applies a secret on its own, and it comes with the next start).
 */
export function launchChanges(before: Launched, after: Launched): string[] {
  const key = new Set([...before.key, ...after.key]), secrets = new Set([...before.secrets, ...after.secrets]);
  return [...new Set(changedKeys(before.env, after.env).flatMap((name) => (key.has(name) ? [KEY_CHANGED] : secrets.has(name) ? [] : [name])))].sort();
}

/**
 * What a VM's name has had done to it: `epoch` moves whenever a call that makes a VM or changes its labels (its
 * placement and launch among them) starts or settles, and `inFlight` counts those not settled yet. A check that
 * finds none in flight and the same epoch before and after something knows no such change overlapped it, even one
 * msb had already committed while its call was still pending.
 */
export interface VmChanges { epoch: number; inFlight: number }

/** Runs `call` counted in `changes` for VM `name` (`VmChanges`): in flight while it runs, its epoch moved at both ends. */
function tracked<T>(changes: Map<string, VmChanges>, name: string, call: () => Promise<T>): Promise<T> {
  const moved = (by: number) => {
    const now = changes.get(name) ?? { epoch: 0, inFlight: 0 };
    changes.set(name, { epoch: now.epoch + 1, inFlight: now.inFlight + by });
  };
  moved(1);
  let result: Promise<T>;
  try { result = call(); } catch (error) { result = Promise.reject(error); }
  return result.finally(() => moved(-1));
}

/** Every call that makes, starts, stops, removes or relabels a VM: what `counted` counts, and refuses while it is held. */
const LIFECYCLE = new Set(["runContainer", "configureLaunch", "label", "startContainer", "stopContainer", "removeContainerIf"]);

/**
 * The runtime, keeping `changes` for every lifecycle call of a VM (`LIFECYCLE`). Household alone makes them, all through
 * here. One for a VM a backup holds (`held`: it writes a home or skills being copied) is refused (`Lapsed`) before it is
 * made: a path with no gate of its own never starts, stops or remakes such a VM meanwhile.
 */
function counted(runtime: ExecutionRuntime, changes: Map<string, VmChanges>, held: (name: string) => boolean = () => false): ExecutionRuntime {
  const around = (name: string, call: () => Promise<void>) => {
    if (held(name)) return Promise.reject(new Lapsed(`${name}: its home is being backed up`));
    return tracked(changes, name, call);
  };
  return new Proxy(runtime, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      const method = (value as (...args: unknown[]) => Promise<void>).bind(target);
      if (key === "runContainer") return (spec: ContainerSpec) => around(spec.name, () => method(spec));
      if (typeof key === "string" && LIFECYCLE.has(key)) return (name: string, ...rest: unknown[]) => around(name, () => method(name, ...rest));
      return method;
    },
  });
}

/** An agent's image being prepared or ready, and who waits to hear that it is being downloaded. */
interface ImageEntry { promise: Promise<{ ref: string; id: string }>; fetching: boolean; /** Still being prepared: only then does it take listeners. */ pending: boolean; listeners: Set<() => void> }

type ExecutionRuntime = PetRuntime & Pick<ContainerRuntime, "prepareImage" | "imageSource" | "scoutImageSource" | "prepareScoutImage" | "inspectImage">;

/** What the runtime answers from the host's own files, without its CLI: allowed whatever its storage did. */
const HOST_ONLY = new Set(["spawnStream", "mountedShares", "msbReach", "msbOverlap", "msbShareRefusal", "msbIsolation", "trackShares", "executable", "msbEnv", "storageIdentities", "storageMoved", "storageAtStart", "vmFolderId", "runtimeBootId", "diskUse", "homeMountTag", "homeUse", "homeFree", "hostFree", "cancel", "configureEnvironmentSetup", "environmentSetupResult"]);
/**
 * The runtime behind a total fence: while its storage has moved since the start (`storageMoved`), every call that would
 * run its CLI (listing, inspecting, exec, any change) is refused before it reaches the runtime, with why.
 */
function fenced(runtime: ExecutionRuntime): ExecutionRuntime {
  return new Proxy(runtime, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      const method = value as (...args: unknown[]) => unknown;
      if (typeof key !== "string" || HOST_ONLY.has(key)) return method.bind(target);
      return (...args: unknown[]) => {
        const moved = target.storageMoved?.();
        return moved ? Promise.reject(new HouseholdError(moved)) : method.apply(target, args);
      };
    },
  });
}

/**
 * `lineage`: written when this Household creates a VM, and carried over when it recreates the same agent's VM (same
 * placement), so a deletion asked for one VM (`VmIdentity`) is never carried out on another under the same name. A VM
 * made before lineages is known by its launch label until a reconcile gives it one.
 */
const newLineage = () => randomBytes(8).toString("hex");
/** A VM's lineage: its label, or for one made before lineages, one derived from its launch label (and then written). */
/** Which VM made under the name this is (its lineage label, or one from its launch label): one made again has another. */
export const lineageOf = (info: Pick<ContainerInfo, "labels">): string => info.labels[LABEL.lineage] ?? `l-${createHash("sha256").update(info.labels[LABEL.launch] ?? "").digest("hex").slice(0, 16)}`;
/** Which VM `info` is (see `VmIdentity` in app/deletions.ts). */
export const identityOf = (info: Pick<ContainerInfo, "labels">): string => `id:${lineageOf(info)}`;
/**
 * The Docker disk a VM mounts: the one its label names, or for a VM made before that label, the pet's legacy disk; none
 * for one made with none (`NO_DISK`, a scout's). Only a VM created anew gets a disk named for this instance
 * (`petScopedDisk`); one recreated keeps the disk it had, so no existing VM changes disk (nor identity, nor launch).
 */
const diskOf = (info: Pick<ContainerInfo, "labels">, house: string, pet: string): string | undefined => {
  const label = info.labels[LABEL.disk];
  return label === NO_DISK ? undefined : label ?? petDockerDisk(house, pet);
};
/** A monitored VM's disk, when it has one (a scout's has none). */
const diskField = (disk: string | undefined) => (disk === undefined ? {} : { disk });
/** The placement a VM was launched for, as its label records it (any launch). */
const placementOfLabels = (labels: Record<string, string>) => /^(.+)@[^@]+$/.exec(labels[LABEL.placement] ?? "")?.[1];
/** The placement a VM runs for now: its label's, written with its current launch; undefined otherwise. */
const launchedPlacement = (labels: Record<string, string> | undefined) => {
  const match = /^(.+)@([^@]+)$/.exec(labels?.[LABEL.placement] ?? "");
  return match && match[2] === labels?.[LABEL.launch] ? match[1] : undefined;
};

/**
 * A deletion as the pet plane carries it out: of the VM `vm` names (none: it covers nothing), at `phase` (see
 * `DeletionPhase` in app/deletions.ts). `mark` persists the next phase and throws when it cannot: then nothing more is
 * touched.
 */
/** `vmOnly`: the VM alone, no disk (a deletion recorded before incarnations: what B5 asked of it, and nothing more). */
export interface VmDeletion { house: string; pet: string; vm?: string; phase: "asked" | "removing" | "vm-gone"; disk?: string; vmOnly?: boolean }
/**
 * What became of a deletion: carried out, saying what of it went (`vm`: removed now, or already absent; `disk`:
 * removed, or kept, with `diskKept` its name when it was one this run could not prove its own), or skipped, and why
 * (nothing was touched).
 */
/** What a disk's removal found: there and removed (a runtime that does not say: taken as removed), or gone already. */
const diskOutcome = (removal: "removed" | "absent" | undefined): "deleted" | "absent" => (removal === "absent" ? "absent" : "deleted");
/** `disk`: "absent" when it was gone already (none listed), "deleted" when this deletion removed it. */
export type VmDeletionResult = { done: true; vm: "deleted" | "absent"; disk: "deleted" | "absent" | "kept"; diskKept?: string } | { skipped: string };

/**
 * A scout's VM was not made because the image its run made ready is not what microsandbox holds now (`state`: gone, or
 * other bytes): its run's outcome is `image-missing`, and it is told no task.
 */
export class ScoutImageMissing extends HouseholdError {
  readonly outcome = "image-missing" as const;
  constructor(readonly state: Exclude<ImageState, "verified">) { super(state === "absent" ? "its image is gone; run it again" : "its image is not the one made ready for it; run it again"); }
}

/**
 * A scout's VM could not be made (an ordinary failure of the runtime's, `cause`): that run's outcome alone
 * (`create-failed`), what it made of its VM removed; the reload goes on with the others.
 */
export class ScoutCreateFailed extends HouseholdError {
  readonly outcome = "create-failed" as const;
  constructor(readonly cause: unknown) { super(`its VM could not be made (${cause instanceof Error ? cause.message : "an error"})`); }
}

/** Why a started scout's VM would have to be booted again: gone, to be made anew, stopped, or to be restarted. */
export type ScoutVmLoss = "gone" | "replaced" | "stopped" | "relaunch";
const SCOUT_VM_LOSS: Record<ScoutVmLoss, string> = {
  gone: "its VM is gone, and what it was given and its session with it; a scout's VM is never made again",
  replaced: "its VM would have to be made anew, without what it was given and its session; a scout's VM is never made again",
  stopped: "its VM stopped, and what it was given (kept in its memory) and its session with it; a scout's VM is never started again",
  relaunch: "its VM would have to restart, without what it was given (kept in its memory) and its session; a scout's VM is never restarted",
};

/**
 * A started scout whose VM a later placement would have to boot again (it is gone, would be made anew, stopped, or
 * would restart with a new launch): never booted again, since the values it was given (in its VM's memory) and its
 * session went, or would go, with the old boot. Nothing of it is touched; its run ends (`vm-gone` when its VM is not
 * there, `vm-lost` when it is and its end removes it), its allocation freed, its task never sent again
 * (`PetPlane.onScoutMakeGate`).
 */
export class ScoutVmGone extends HouseholdError {
  readonly outcome: "vm-gone" | "vm-lost";
  constructor(readonly loss: ScoutVmLoss) { super(SCOUT_VM_LOSS[loss]); this.outcome = loss === "gone" ? "vm-gone" : "vm-lost"; }
}

/** The outcome of a scout's VM that was not made, when it is one of those: what its run ends with. */
export const scoutCreateOutcome = (error: unknown): "image-missing" | "create-failed" | "vm-gone" | "vm-lost" | undefined =>
  error instanceof ScoutImageMissing || error instanceof ScoutCreateFailed || error instanceof ScoutVmGone ? error.outcome : undefined;

/** Whether `prepared` is the image `approved` names: a pin by its config digest; a build here only as built here. */
export function sameScoutImage(approved: ScoutImage | undefined, prepared: PreparedImage | undefined, harness: string): boolean {
  if (!approved || !prepared) return false;
  if (approved.digest !== undefined) return prepared.kind === "pinned" && prepared.id === approved.digest;
  return approved.built === "checkout" && prepared.kind === "built" && prepared.ref === scoutImageName(harness);
}

/**
 * One isolated VM per pet, labelled with house, pet and the hashes of its identity and launch configuration; what a
 * change to either does is `petChange`'s. This instance's VMs are removed with their Docker disks only when told to
 * (`reconcile`'s `deleted`); one no longer placed is stopped and kept. Homes stay.
 */
export class PetPlane {
  readonly progress = new LifecycleProgress();
  /** Each agent's image, prepared once: two VMs booting at once wait for the same download, never start two. */
  private readonly images = new Map<string, ImageEntry>();
  /** Core's and every bundled harness's layout, on or off, sorted by name (`harnessLayouts`): from the registry the daemon gives. */
  private layouts: () => readonly HarnessLayout[] = () => harnessLayouts(knownAgents());
  private waiting = true;
  private resident: ContainerInfo[] = [];
  /** Whether `resident` has been read since this plane began (until then, every VM there is counts as live). */
  private residentRead = false;
  /** Refresh before admission starts and after lifecycle changes; failures keep the previous reservation. */
  async refreshResources(): Promise<void> { this.resident = await this.runtime.listContainers(this.mine); this.residentRead = true; }

  /**
   * The folders bots can reach through VMs now: those mounted (read-only too) in every live VM of this instance, as the
   * runtime recorded them (after a restart of Household too, while its VMs ran on), and those of VMs being placed or
   * relaunched. Until the first inventory, every Household VM there is counts. A VM's go only once its final stop or
   * removal is confirmed. `unknown` when a live VM's mounts cannot be read.
   */
  private reachableShares(): { shares: string[]; unknown?: string } {
    const live = this.residentRead ? this.resident.filter((info) => info.state !== "stopped").map((info) => info.name) : undefined;
    const mounted = this.runtime.mountedShares?.(live) ?? { shares: [] };
    return { shares: [...new Set([...[...this.placedShares.values()].flat(), ...mounted.shares.map((share) => share.path)])], ...(mounted.unknown ? { unknown: mounted.unknown } : {}) };
  }
  /**
   * The placement `house`/`pet`'s VM was last launched for, as its labels record it when the VMs were last listed
   * (`refreshResources`, at the daemon's start): metadata Household writes and the VM cannot. Undefined when its VM has
   * none, or one written with another launch than its current one.
   */
  recordedPlacement(house: string, pet: string): string | undefined {
    return launchedPlacement(this.resident.find(vm => vm.labels[LABEL.house] === house && vm.labels[LABEL.pet] === pet)?.labels);
  }
  resourceAllocations(house: string): ResourceAllocation[] {
    return this.resident.filter(vm => vm.labels[LABEL.house] === house && vm.resources).map(vm => ({ name: vm.labels[LABEL.pet]!, kind: "pet", ...vm.resources!, resident: { ...vm.resources! }, state: "resident" }));
  }
  /**
   * This instance's VMs, as they were last listed, that `placed` does not have: those a reload stops and keeps (see
   * `reconcile`), with their state. Only VMs labelled with their house and pet.
   */
  kept(placed: readonly { house: string; pet: string }[]): { house: string; pet: string; state: string; vm: string }[] {
    const names = new Set(placed.map(({ house, pet }) => petContainer(house, pet)));
    return this.resident.flatMap((vm) => {
      const house = vm.labels[LABEL.house], pet = vm.labels[LABEL.pet];
      return house && pet && vm.name === petContainer(house, pet) && !names.has(vm.name) ? [{ house, pet, state: vm.state, vm: identityOf(vm) }] : [];
    });
  }
  /** This instance's VM under the name, as last listed: which one (`identityOf`), and the placement it was launched for. */
  vmOf(house: string, pet: string): { vm: string; placement?: string } | undefined {
    const found = this.resident.find((vm) => vm.name === petContainer(house, pet) && ownerOf(vm) === this.owner);
    if (!found) return undefined;
    const placement = placementOfLabels(found.labels);
    return { vm: identityOf(found), ...(placement === undefined ? {} : { placement }) };
  }
  /** The pets of `house` with a VM of this instance, as they were last listed, placed or not. */
  vmsOf(house: string): string[] {
    return this.resident.flatMap((vm) => {
      const pet = vm.labels[LABEL.pet];
      return vm.labels[LABEL.house] === house && pet && vm.name === petContainer(house, pet) ? [pet] : [];
    });
  }

  private readonly terminalReads = new Map<string, Promise<{ text: string } | undefined>>();
  /** The shared folders each VM placed here mounts (or is about to): what of the shares bots can reach. */
  private readonly placedShares = new Map<string, string[]>();
  /**
   * A disabled bot's VM as last looked up, by the folder identity it had then: looked up again when that changes, or,
   * while lookups fail, after `wait` more calls.
   */
  /**
   * A disabled bot's VM as last looked up, by name: for the folder and the epoch of its changes (`VmChanges`) it was
   * looked up in, so an entry is kept only while neither moved (a VM made again, or relabelled since, is looked up anew).
   */
  private readonly disabledVms = new Map<string, { folder: string; epoch: number | undefined; info: ContainerInfo | undefined; failures: number; wait: number }>();
  /** By VM name: the calls that make a VM or change its labels, in flight and done (`counted`). */
  private readonly vmChanges = new Map<string, VmChanges>();
  /** The epoch of a VM name's changes when none is in flight; undefined while one is. */
  private settled(container: string): number | undefined {
    const changes = this.vmChanges.get(container);
    return !changes ? 0 : changes.inFlight > 0 ? undefined : changes.epoch;
  }

  /** Label selecting the pets of this Household instance. */
  private readonly mine: string;

  /** A pet's instruction link moved (`prepareInstructions`): it is told, once, as the move happens. */
  private instructionsMoved: (house: string, pet: string, path: string, retired: readonly string[]) => void = () => {};
  onInstructionsMoved(callback: (house: string, pet: string, path: string, retired: readonly string[]) => void) { this.instructionsMoved = callback; }

  /** What it reports for `house logs` (the daemon's event log): an instruction link it moved, a volume it left out. */
  private log: Pick<EventLog, "info" | "error"> = { info: () => {}, error: () => {} };
  onLog(log: Pick<EventLog, "info" | "error">) { this.log = log; }
  /** Best effort: a log that cannot be written never stops a VM from being prepared, nor a pet from being told of a move. */
  private note(level: "info" | "error", text: string) {
    try { this.log[level](text); } catch { /* the event log is the owner's record; the VM's start does not wait on it */ }
  }

  /**
   * A launch of the pet took effect (made, started, adopted as it runs, or restarted), on what it was placed with: what
   * it runs on from now on. Never for one put off or failed.
   */
  private launchedAs: (placed: PlacedPet) => void = () => {};
  onLaunched(callback: (placed: PlacedPet) => void) { this.launchedAs = callback; }

  /**
   * Whether the pet is still to run, asked right before a reconcile prepares and launches it: what is placed may have
   * shrunk since the reconcile began (a credential update inside another pet's launch). One that is not is left as it
   * is: the reload that follows stops it.
   */
  private mayLaunch: (house: string, pet: string) => boolean = () => true;
  onLaunchGate(gate: (house: string, pet: string) => boolean) { this.mayLaunch = gate; }

  /**
   * Whether scout `house`/`pet` may have its VM booted (created, made anew, started or restarted) now: only once, by its
   * first placement that makes it (app/scouts.ts `Scouts.mayMake`). Any later placement that would boot it again (its
   * VM gone, to be replaced, stopped, or to restart) boots nothing and fails it (`ScoutVmGone`): its run ends rather
   * than go on blank. A running (or paused) one is kept as it is, never asked.
   */
  private mayMakeScout: (house: string, pet: string) => boolean = () => true;
  /**
   * VMs this process stopped and kept itself (`stop`'s `final`: no longer placed, disabled, held), until launched again:
   * a started scout's stopped VM is started again only if it is one of them (held with its bot, as documented).
   */
  private readonly keptStopped = new Set<string>();
  onScoutMakeGate(gate: (house: string, pet: string) => boolean) { this.mayMakeScout = gate; }
  /**
   * Told the moment a scout's VM this process stopped and kept itself (held with its bot) has started again, whatever
   * becomes of the reload after it (app/scouts.ts `Scouts.vmStartedAgain`): its memory is new.
   */
  private scoutStartedAgain: (house: string, pet: string) => void = () => {};
  onScoutStartedAgain(told: (house: string, pet: string) => void) { this.scoutStartedAgain = told; }
  /**
   * Told once this process has stopped a VM and keeps it (`stop`'s `final`), the stop confirmed (app/scouts.ts
   * `Scouts.vmStopped`: a held scout's memory is gone from then on, whatever is written to it after).
   */
  private stoppedKept: (house: string, pet: string) => void = () => {};
  onStoppedKept(told: (house: string, pet: string) => void) { this.stoppedKept = told; }

  /**
   * Whether a backup holds VM `name` (it writes a home or skills being copied, app/backup-holds.ts): no lifecycle call
   * is made for it meanwhile (`counted`), a disabled one's stop and session reset wait for the reload after the hold,
   * `stopKept` leaves it, and an owner's restart is refused.
   */
  private heldVm: (name: string) => boolean = () => false;
  onBackupHeld(held: (name: string) => boolean) { this.heldVm = held; }

  /** The Household instance whose VMs these are (their owner label). */
  get instance(): string { return this.owner; }

  /** Whether nothing of VM `name`'s lifecycle is in flight now (a reconcile's preparation of it included). */
  lifecycleIdle(name: string): boolean { return this.settled(name) !== undefined; }
  /** The epoch of VM `name`'s lifecycle calls (`VmChanges`); undefined while one is in flight. */
  lifecycleEpoch(name: string): number | undefined { return this.settled(name); }

  /**
   * Where core's and every bundled harness keep their files, on or off (`harnessLayouts`): the skill links a launch makes
   * and the instruction links a bot retires, a bot's own harness's added for it alone (`withOwnLayout`).
   */
  useLayouts(layouts: () => readonly HarnessLayout[]): void { this.layouts = layouts; }

  constructor(
    private readonly runtime: ExecutionRuntime,
    /** Host path of Household's CA certificate. */
    private readonly caCert: string,
    /**
     * Identifies this Household instance (its state dir), so cleanup never touches pets another config runs,
     * e.g. the e2e run's versus the real ones.
     */
    private readonly owner: string,
    private readonly readyTimeoutMs = 60_000,
    /** How a pet reaches the gateway: its host, ports, and the pet's token. */
    private readonly transport: PetTransport,
    private readonly skills?: HouseSkills,
    private readonly instructions?: PetInstructions,
  ) {
    this.mine = `${LABEL.owner}=${owner}`;
    this.runtime = counted(fenced(runtime), this.vmChanges, (name) => this.heldVm(name));
    // What bots can reach of the shared folders: those mounted, or about to be, in the VMs placed here.
    runtime.trackShares?.(() => this.reachableShares());
  }

  /**
   * Host folders no volume may reach (infra/volume-folders.ts `protectedFolderList`), worked out again at every mount:
   * msb's config can move its storage at any time.
   */
  private protectedDirs: () => readonly ProtectedFolder[] = () => [];
  protectFolders(dirs: () => readonly ProtectedFolder[]) { this.protectedDirs = dirs; }

  /**
   * The folder VMs mount read-only at the built-in skills' place, read at each placement: the one core builds of its own
   * skills and its active plugins' (app/skills-assembly.ts), or Household's own alone until it is.
   */
  private builtinSkills: () => string = () => BUILTIN_SKILLS;
  builtinSkillsFrom(source: () => string) { this.builtinSkills = source; }

  private beforeStop: (house: string, pet: string) => Promise<void> = async () => {};
  onBeforeStop(callback: (house: string, pet: string) => Promise<void>) { this.beforeStop = callback; }

  /** Each pet VM's launch environment as this run last placed it: a relaunch can say what changed. */
  private readonly launched = new Map<string, Launched>();
  private relaunching: (house: string, pet: string, why: Relaunch) => void = () => {};
  /** Hears why a running VM is restarted by a reload: its new image or mounts, or the names of what its launch changes. */
  onRelaunch(callback: (house: string, pet: string, why: Relaunch) => void) { this.relaunching = callback; }
  private mayRelaunch: (house: string, pet: string, changed: readonly string[] | undefined) => boolean = () => true;
  /**
   * Whether a running bot whose launch changed may be relaunched by this reload (`changed`: the names of what changed,
   * unknown when this run did not launch it). One that may not runs on as it is, its new launch not applied, and is
   * listed `deferred` by the reconcile, for the daemon to restart it its own way (when idle, or with notice). A new
   * image or mounts recreate a VM at once, as before.
   */
  onRelaunchGate(gate: (house: string, pet: string, changed: readonly string[] | undefined) => boolean) { this.mayRelaunch = gate; }

  /**
   * The VMs of this instance's pets as the runtime lists them now (and as the resources count them from now on): the
   * one read a reload plans its deletions by and hands to `reconcile`, so both see the same VMs.
   */
  async inventory(): Promise<readonly ContainerInfo[]> {
    await this.refreshResources();
    return [...this.resident];
  }

  /**
   * Carries out one deletion, on the VM it names and nothing else, read again now (never from an earlier listing): a VM
   * of another Household, or another VM of this one under the name (replaced since), is skipped and kept, disk and all.
   * Once its VM is found to be the one asked, `mark("removing")` is persisted before it goes: from then on the Docker
   * disk of its name is proven this intent's, and a crash resumes there; `mark("vm-gone")` once it went. A disk with
   * no such proof is never removed: a deletion that covers no VM, or finds none, removes only the disk named for this
   * instance, and only with no VM under the name (none uses it); one of a legacy name stays. Throws on any failure
   * (a mark that cannot be written included), leaving what it has not reached.
   */
  async deleteVm(deletion: VmDeletion, mark: (phase: "removing" | "vm-gone", disk?: string) => void): Promise<VmDeletionResult> {
    try {
      const result = await this.deleteOne(deletion, mark);
      // Its VM gone: its shared folders are no longer within any bot's reach through it.
      if ("done" in result && result.vm !== undefined) this.placedShares.delete(petContainer(deletion.house, deletion.pet));
      return result;
    } finally { await this.progress.run("refreshing VM inventory", () => this.refreshResources()).catch(() => {}); }
  }

  private async deleteOne({ house, pet, vm, phase, disk: recordedDisk, vmOnly }: VmDeletion, mark: (phase: "removing" | "vm-gone", disk?: string) => void): Promise<VmDeletionResult> {
    const name = petContainer(house, pet);
    const subject = { house, pet };
    if (!vm) {
      // A bot's deletion with no VM to cover (it had none when asked; nothing is placed under its name since): with no VM
      // under the name now, the disk named for this instance is its own and none uses it: it goes, as for one gone by
      // other means. Any VM there now (this Household's or another's) is not this deletion's: it is refused, nothing of
      // the bot touched (no identity retired, no file removed), until that VM is gone.
      const there = await this.progress.run("checking the VM to delete", () => this.runtime.container(name), subject);
      if (there) return { skipped: ownerOf(there) === this.owner ? "a VM is under its name again: nothing of it is deleted while one is there; delete that VM first (house kept)" : "a VM of another Household has its name: nothing of it is deleted while one is there" };
      const gone = await this.progress.run("removing deleted VM disk", async () => this.runtime.removeDisk?.(petScopedDisk(house, pet, this.owner)), subject);
      return { done: true, vm: "absent", disk: diskOutcome(gone) };
    }
    /** Whether `live` is the VM asked; else why it is skipped. */
    const check = (live: ContainerInfo | undefined): string | undefined => {
      if (!live || (ownerOf(live) === this.owner && identityOf(live) === vm)) return undefined;
      if (phase !== "asked") return "another VM has its name now, and may use its disk"; // its own went already
      return ownerOf(live) === this.owner ? "its VM was replaced since it was asked" : "a VM of another Household has its name";
    };
    const first = await this.progress.run("checking the VM to delete", () => this.runtime.container(name), subject);
    const skipped = check(first);
    if (skipped) return { skipped };
    if (!first && phase === "asked") {
      if (vmOnly) return { done: true, vm: "absent", disk: "kept" };
      // Gone by other means (outside Household). A disk named for this instance is its own, and with no VM under the name
      // none uses it: it goes. One of a legacy name is not proven its: it stays.
      const scoped = petScopedDisk(house, pet, this.owner);
      const gone = await this.progress.run("removing deleted VM disk", async () => this.runtime.removeDisk?.(scoped), subject);
      return { done: true, vm: "absent", disk: diskOutcome(gone) };
    }
    // Removed now, by this run, and seen gone: the only proof that the disk it mounted was its own, for a legacy name.
    let removedNow = false;
    let vmOutcome: "deleted" | "absent" = "absent";
    let disk = recordedDisk;
    if (first) {
      await this.progress.run("closing bot services", () => this.beforeStop(house, pet), subject);
      const outcome = await this.progress.run("removing deleted VM", async () => {
        // Read again right before it goes; the removal itself is conditional on the labels that identified it.
        const live = await this.runtime.container(name);
        const changed = check(live);
        if (changed) return { skipped: changed };
        if (!live) return "absent" as const;
        // Never by name alone: only on the labels that identified it, by a runtime that can remove on them. Checked
        // before anything is marked: a deletion that cannot be done records nothing of it.
        const lineage = live.labels[LABEL.lineage], launch = live.labels[LABEL.launch];
        if (!this.runtime.removeContainerIf) return { skipped: "the runtime cannot remove a VM on a condition, so it is kept" };
        if (!lineage && !launch) return { skipped: "its VM carries no label to check it by, so it is kept" };
        disk = diskOf(live, house, pet) ?? NO_DISK;
        if (phase === "asked") mark("removing", disk);
        const expected: Record<string, string> = { [LABEL.owner]: this.owner, ...(lineage ? { [LABEL.lineage]: lineage } : { [LABEL.launch]: launch! }) };
        return this.runtime.removeContainerIf(name, expected);
      }, subject);
      if (typeof outcome === "object") return outcome;
      if (outcome === "mismatch") return { skipped: "its VM was replaced since it was asked" };
      if (outcome === "replaced") {
        // Ours went, and another VM has its name now (outside Household): its disk may be that one's.
        this.note("error", `${name}: deleted, but another VM (another lineage or Household) has its name now; its disk is kept`);
        mark("vm-gone", disk);
        if (disk === NO_DISK) return { done: true, vm: "deleted", disk: "absent" };
        return { done: true, vm: "deleted", disk: "kept", ...(disk ? { diskKept: disk } : {}) };
      }
      removedNow = outcome === "removed";
      if (outcome === "removed") vmOutcome = "deleted";
    }
    if (phase !== "vm-gone") mark("vm-gone", disk);
    if (vmOnly) return { done: true, vm: vmOutcome, disk: "kept" };
    // Made with no disk (a scout's): nothing more goes.
    if (disk === NO_DISK) return { done: true, vm: vmOutcome, disk: "absent" };
    disk ??= petDockerDisk(house, pet);
    // A disk named for this instance is its own; one of a legacy name only when this run removed the VM mounting it,
    // that exact VM, and saw it gone: after a crash, a failure or an unproven removal, nothing proves whose it is.
    if (!removedNow && disk !== petScopedDisk(house, pet, this.owner)) return { done: true, vm: vmOutcome, disk: "kept", diskKept: disk };
    const gone = await this.progress.run("removing deleted VM disk", async () => this.runtime.removeDisk?.(disk!), subject);
    return { done: true, vm: vmOutcome, disk: diskOutcome(gone) };
  }

  /**
   * Places `wanted`. A VM of this instance it does not place is stopped and kept, with its disk (deleting is
   * `deleteVm`'s alone); one of another Household is never touched. It goes by `inventory`, the VMs `inventory()`
   * listed just before in the same job (it lists them itself when not given), and by no other read of them; a VM of
   * this instance with no lineage yet gets one. Starts what is missing without waiting for it (see `awaitReady`);
   * `onStopped` hears of each running VM of a wanted pet it stops or replaces. Resolves to the started pets, the pets
   * whose VMs it stopped and kept now, and the kept VMs it could not stop (not its failure: they have no token).
   */
  async reconcile(
    plan: { wanted: PlacedPet[]; inventory?: readonly ContainerInfo[]; spared?: readonly { house: string; pet: string }[] },
    onStopped: (pet: { house: string; pet: string }) => Promise<void> = async () => {},
  ) {
    const inventory = plan.inventory ?? await this.progress.run("reading VM inventory", () => this.inventory());
    try { return await this.reconcileVms(plan.wanted, inventory, onStopped, new Set((plan.spared ?? []).map(({ house, pet }) => petContainer(house, pet)))); }
    finally { await this.progress.run("refreshing VM inventory", () => this.refreshResources()); }
  }

  private async reconcileVms(
    pets: PlacedPet[],
    inventory: readonly ContainerInfo[],
    onStopped: (pet: { house: string; pet: string }) => Promise<void>,
    spared: ReadonlySet<string>,
  ): Promise<{ started: PlacedPet[]; stopped: { house: string; pet: string }[]; failed: { house: string; pet: string; what: "stop" | "place"; error: unknown }[]; deferred: { house: string; pet: string; changed?: string[] }[] }> {
    const existing = new Map(inventory.map((info) => [info.name, info]));
    const deferred: { house: string; pet: string; changed?: string[] }[] = [];
    const wanted = new Set(pets.map(({ house, pet }) => petContainer(house, pet)));
    for (const name of wanted) {
      const present = existing.get(name) ?? await this.progress.run("checking VM ownership", () => this.runtime.container(name), pets.find(pet => petContainer(pet.house, pet.pet) === name));
      if (present && ownerOf(present) !== this.owner) throw new Error(`bot runtime ${name} belongs to another Household; refusing to replace it`);
    }
    // A VM made before lineages gets the one its identity was derived from, before anything relabels its launch.
    for (const [name, info] of existing) {
      if (info.labels[LABEL.lineage] || !this.runtime.label) continue;
      const lineage = lineageOf(info);
      try {
        await this.progress.run("labelling VM", () => this.runtime.label!(name, { [LABEL.lineage]: lineage }));
        existing.set(name, { ...info, labels: { ...info.labels, [LABEL.lineage]: lineage } });
      } catch { /* known by its launch label meanwhile; a deletion asked for it then is skipped, never misapplied */ }
    }
    // Not placed (a bot taken out of the config by hand, one being deleted): stopped, its VM and disk kept for its owner
    // to delete or put back. It has no gateway token any more. One paused (a backup reading its home) is left to finish.
    // One `spared` (kept as it is while its harness is not working, with no placement to keep it on) is left as it is.
    const stopped: { house: string; pet: string }[] = [];
    const failed: { house: string; pet: string; what: "stop" | "place"; error: unknown }[] = [];
    for (const [name, info] of existing) {
      if (wanted.has(name) || spared.has(name) || info.state === "stopped" || info.state === "paused") continue;
      const house = info.labels[LABEL.house], pet = info.labels[LABEL.pet];
      const subject = house && pet ? { house, pet } : undefined;
      try {
        await this.progress.run("stopping VM no longer in the config", () => this.stop(name, true), subject);
        if (subject) stopped.push(subject);
      } catch (error) { if (subject) failed.push({ ...subject, what: "stop", error }); }
    }
    const started: PlacedPet[] = [];
    for (const placed of pets) {
      /** Its moved instructions (`prepareInstructions`): still said when it lapses after they were prepared. */
      let said: (() => void) | undefined;
      try {
      const name = petContainer(placed.house, placed.pet);
      const current = existing.get(name);
      if (placed.enabled === false) {
        // Held for a backup: its stop and session reset wait for the reload after the copy (never on this queue).
        if (this.heldVm(name)) continue;
        if (current?.state === "paused") throw new Error("bot VM is paused; finish its backup before disabling");
        if (current && current.state !== "stopped") {
          await this.progress.run("stopping disabled VM", () => this.stop(name, true), placed);
          await this.progress.run("sending stopped notice", () => onStopped({ house: placed.house, pet: placed.pet }), placed);
        }
        if (current && placed.agent.sessionFile) {
          if (!this.runtime.resetSession) throw new Error("runtime cannot reset this harness’s session");
          await this.progress.run("resetting disabled agent session", () => this.runtime.resetSession!(placementHome(placed.house, placed.pet), placed.agent.sessionFile!), placed);
        }
        if (current) await this.progress.run("configuring VM resources", async () => this.runtime.configureResources?.(name, petResources(placed)), placed);
        continue; // Retain the VM and disks; do not build or start disabled pets.
      }
      if (!this.mayLaunch(placed.house, placed.pet)) continue;
      // The commit guard of its launch (`CommitGuard`): asked synchronously right before each irreversible step, down to
      // the runtime's start of its agent.
      const still = () => this.mayLaunch(placed.house, placed.pet);
      // Counted as its VM's lifecycle: a backup's hold waits for it before it freezes, and sees it if it moved.
      const moved = await this.progress.run("preparing instructions", () => tracked(this.vmChanges, name, () => this.prepareInstructions(placed)), placed);
      said = moved ?? undefined;
      /** Not launched after all (it lapsed while it was prepared): its moved instructions are still said. */
      const skipped = () => { moved?.(); };
      let vm: PetVm;
      try { vm = await this.progress.run("preparing image and mounts", () => this.vm(placed, current), placed); } catch (error) {
        // Refused at placement (its mounts would reach msb's files, or overlap Household's own): this bot alone.
        if (!(error instanceof HouseholdError)) throw error;
        failed.push({ house: placed.house, pet: placed.pet, what: "place", error });
        continue;
      }
      this.runtime.configureEnvironmentSetup?.(name, placed.scout ? undefined : placed.environment?.setup, placed.scout ? undefined : placed.environment?.onStart);
      // A VM that is not running gets its folders as they can be mounted now: a stored mount of a folder gone since (an
      // unplugged disk) would keep it from starting, and one that came back is mounted. A running one is left as it is.
      const remount = !!current && !ALIVE.has(current.state) && (current.labels[LABEL.volumes] ?? "") !== (vm.spec.labels?.[LABEL.volumes] ?? "");
      const change = remount && current?.labels[LABEL.identity] === vm.identity ? "recreate" : petChange(current, vm);
      const before = this.launched.get(name);
      const changed = before ? launchChanges(before, launchOf(vm)) : undefined;
      // A scout's VM boots once: one that would boot again (gone, made anew, stopped, restarted) boots nothing here,
      // nothing of it touched; its run ends, and its end removes what is left of it.
      // One Household stopped and kept itself (its bot unavailable, say) starts again with it, as documented, with its
      // launch as it is now (a key's token back): only a stop it did not make (a crash, one by hand) is a loss.
      const held = (change === "start" || (change === "relaunch" && current?.state === "stopped")) && this.keptStopped.has(name);
      if (placed.scout && change !== "adopt" && !held && !this.mayMakeScout(placed.house, placed.pet)) {
        failed.push({ house: placed.house, pet: placed.pet, what: "place", error: new ScoutVmGone(!current ? "gone" : change === "recreate" ? "replaced" : change === "relaunch" ? "relaunch" : "stopped") });
        continue;
      }
      // Held for a backup meanwhile (its gate passed before): not relaunched or remade now; the reload after the hold is.
      if ((change === "relaunch" || change === "recreate") && current && current.state !== "stopped" && this.heldVm(name)) { skipped(); continue; }
      if (change === "relaunch" && current && current.state !== "stopped" && !this.mayRelaunch(placed.house, placed.pet, changed)) {
        // Not now: it runs on with its launch as it is (what it was launched with still recorded as such).
        deferred.push({ house: placed.house, pet: placed.pet, ...(changed ? { changed } : {}) });
        continue;
      }
      if (current && current.state !== "stopped" && (change === "recreate" || change === "relaunch")) {
        this.relaunching(placed.house, placed.pet, change === "recreate" ? { kind: "recreate" } : { kind: "relaunch", ...(changed ? { changed } : {}) });
      }
      if (change === "create" || change === "recreate") {
        // Asked before anything of the old VM goes: once it is removed, the launch is committed (a bot is never left
        // with no VM and its disk orphaned by a skip after its removal).
        if (current && !still()) { skipped(); continue; }
        await this.progress.run("closing bot services", () => this.beforeStop(placed.house, placed.pet), placed);
        // Never by name: a recreation removes only the VM it replaces, on its labels; a creation removes nothing, and a
        // name taken meanwhile (another Household's VM, say) fails this pet alone.
        // The old VM's removal asks the guard at its dispatch, after the services' cleanup and its inspection: a lapse
        // until then keeps it; once removed, the launch is committed.
        let cleared;
        try {
          cleared = current
            ? await this.progress.run("removing old VM", () => this.removeIdentified(name, current, still), placed)
            : (await this.progress.run("checking the name is free", () => this.runtime.container(name), placed)) ? "taken" : "free";
        } catch (error) {
          if (!(error instanceof Lapsed)) throw error;
          skipped();
          continue;
        }
        if (cleared !== "removed" && cleared !== "absent" && cleared !== "free") {
          failed.push({ house: placed.house, pet: placed.pet, what: "place", error: new Error(cleared === "taken" ? "a VM of its name appeared before it was created (another Household's?): not created" : "the VM it was to replace is no longer the one it read: nothing removed, not created") });
          continue;
        }
        if (current && current.state !== "stopped") await this.progress.run("sending stopped notice", () => onStopped({ house: placed.house, pet: placed.pet }), placed);
        // A scout's VM is made only from the image its run made ready, as microsandbox holds it now (a bounded look,
        // `--pull never`): gone or other bytes, nothing is made, and that run alone ends (`image-missing`).
        if (placed.scout) {
          const state = await this.progress.run("checking the scout's image", () => this.scoutImageState(placed), placed);
          if (state === "unknown") { failed.push({ house: placed.house, pet: placed.pet, what: "place", error: new ScoutCreateFailed(new HouseholdError("its image could not be checked in time; run it again")) }); continue; }
          if (state !== "verified") { failed.push({ house: placed.house, pet: placed.pet, what: "place", error: new ScoutImageMissing(state) }); continue; }
        }
        // A fresh one (nothing removed) is asked again after every await of its preparation, right before it is made;
        // the runtime asks once more right before its agent starts (`still`).
        if (!current && !still()) { skipped(); continue; }
        const spec = withLineage(vm.spec, current, placed);
        try {
          await this.progress.run("starting VM and agent", () => this.launch(name, vm, () => this.runtime.runContainer({ ...spec, still }), placed), placed);
        } catch (error) {
          if (error instanceof Lapsed) { skipped(); continue; }
          if (!placed.scout) throw error;
          // A scout's create that failed is its run's outcome alone (`create-failed`): what it made of its VM goes, on
          // the lineage it was made with, and the reload goes on with the others (a sibling bot still starts).
          await this.progress.run("removing the scout's unfinished VM", async () => this.runtime.removeContainerIf?.(name, { [LABEL.owner]: this.owner, [LABEL.lineage]: spec.labels![LABEL.lineage]! }), placed).catch(() => undefined);
          failed.push({ house: placed.house, pet: placed.pet, what: "place", error: new ScoutCreateFailed(error) });
          continue;
        }
        moved?.();
        started.push(placed);
        continue;
      }
      if (change === "relaunch") {
        if (current!.state !== "stopped") {
          await this.progress.run("stopping VM", () => this.stop(name, false), placed);
          await this.progress.run("sending stopped notice", () => onStopped({ house: placed.house, pet: placed.pet }), placed);
        }
        await this.progress.run("updating launch configuration", () => this.applyLaunch(name, current!, vm), placed);
      }
      // A VM that starts anyway starts with its whole environment: a secret's variable waiting since it was saved comes
      // now. One whose agent has exited still runs: it is stopped first, as a launch configuration changes only then.
      if (change === "start" && (current!.labels[LABEL.launch] !== vm.launch || current!.labels[LABEL.env] !== vm.env)) {
        if (current!.state !== "stopped") await this.progress.run("stopping VM", () => this.stop(name, false), placed);
        await this.progress.run("updating launch configuration", () => this.applyLaunch(name, current!, vm), placed);
      }
      // A VM an earlier Household launched, kept as it is: its labels as this one writes them, so a secret saved later
      // does not read as a change of its launch. Its env label is the environment it really runs with (its old launch
      // label hashed all of it): a secret saved before the upgrade still comes with its next start.
      if (change === "adopt" && current!.labels[LABEL.env] === undefined && this.runtime.label)
        await this.progress.run("labelling VM", () => this.runtime.label!(name, { [LABEL.launch]: vm.launch, [LABEL.env]: current!.labels[LABEL.launch]!, ...placementOfVm(vm) }), placed);
      await this.progress.run("configuring VM resources", async () => this.runtime.configureResources?.(name, petResources(placed)), placed);
      if (change === "adopt") { await this.launch(name, vm, async () => {}, placed); moved?.(); continue; } // it runs with its launch as it is
      if (!this.runtime.startContainer) throw new Error("runtime does not support starting a bot VM");
      // Recorded once it has started with it: a boot that fails leaves the launch it last ran with on record. Asked
      // again right before it, after every await of its preparation, and by the runtime right before its agent starts.
      if (!still()) { skipped(); continue; }
      try {
        await this.progress.run("starting VM and agent", () => this.launch(name, vm, () => this.runtime.startContainer!(name, still), placed), placed);
      } catch (error) {
        if (!(error instanceof Lapsed)) throw error;
        skipped();
        continue;
      }
      if (placed.scout && held) {
        try { this.scoutStartedAgain(placed.house, placed.pet); } catch { /* the run's own record: never this reload's failure */ }
      }
      moved?.();
      started.push(placed);
      } catch (error) {
        // A lifecycle call refused for a VM a backup holds now (`counted`): this pet lapses, never the whole reconcile;
        // the reload after the hold takes it up.
        if (!(error instanceof Lapsed)) throw error;
        said?.();
        continue;
      }
    }
    return { started, stopped, failed, deferred };
  }

  /**
   * Stops the pet's VM and keeps it (a bot that cannot run now, its access revoked already), outside a reconcile: only
   * one of this Household's that runs. Whether it stopped it.
   */
  async stopKept(house: string, pet: string): Promise<boolean> {
    const name = petContainer(house, pet);
    // Held for a backup: left (its access is gone already); the reload after the copy stops it.
    if (this.heldVm(name)) return false;
    const present = await this.runtime.container(name);
    if (!present || ownerOf(present) !== this.owner || present.state === "stopped" || present.state === "paused") return false;
    await this.stop(name, true);
    return true;
  }

  /**
   * Stops VM `name`. `final`: it stays stopped, so once that is confirmed its shares are out of reach (placed again, they
   * count again). One stopped to be relaunched keeps them counted through its start (or a failed one).
   */
  private async stop(name: string, final: boolean): Promise<void> {
    if (!this.runtime.stopContainer) throw new Error("runtime does not support stopping a bot VM");
    const identity = /^household\.([^.]+)\.([^.]+)$/.exec(name);
    if (identity) await this.beforeStop(identity[1]!, identity[2]!);
    await this.runtime.stopContainer(name);
    if (final) { this.placedShares.delete(name); this.keptStopped.add(name); }
    if (final && identity) {
      try { this.stoppedKept(identity[1]!, identity[2]!); } catch { /* the run's own record: never the stop's failure */ }
    }
    this.resident = this.resident.map((info) => (info.name === name ? { ...info, state: "stopped" } : info));
  }

  /**
   * The one way a pet VM is launched (made and started anew, started with its launch configuration, or kept running as
   * it is): `how` does it, then, once it succeeded, what it was launched with is recorded, so the next change is told
   * against what it really runs with. Every path goes through it: a reload's, a restart with notice, Restart now.
   */
  private async launch(name: string, vm: PetVm, how: () => Promise<unknown>, placed: PlacedPet): Promise<void> {
    await how();
    this.keptStopped.delete(name);
    this.launched.set(name, launchOf(vm));
    this.launchedAs(placed);
  }

  /** Gives a stopped VM its new launch configuration, if it changed; it applies when the VM starts. */
  private async applyLaunch(name: string, current: ContainerInfo, vm: PetVm): Promise<void> {
    if (current.labels[LABEL.launch] === vm.launch && current.labels[LABEL.env] === vm.env) return;
    if (!this.runtime.configureLaunch) throw new Error("runtime does not support changing a bot VM's launch configuration");
    await this.runtime.configureLaunch(name, { env: vm.spec.env ?? {}, labels: { [LABEL.launch]: vm.launch, [LABEL.env]: vm.env, ...placementOfVm(vm) } });
  }

  /**
   * Removes `current` (a VM of this instance under `name`) only if the VM there now still carries the labels that
   * identify it (its lineage, or for one made before lineages its launch): never by name alone.
   */
  private async removeIdentified(name: string, current: ContainerInfo, still?: CommitGuard): Promise<"removed" | "absent" | "mismatch" | "replaced"> {
    if (!this.runtime.removeContainerIf) throw new Error("runtime cannot remove a VM on a condition; nothing removed");
    const lineage = current.labels[LABEL.lineage], launch = current.labels[LABEL.launch];
    if (!lineage && !launch) throw new Error("bot VM carries no label to check it by; nothing removed");
    return this.runtime.removeContainerIf(name, { [LABEL.owner]: this.owner, ...(lineage ? { [LABEL.lineage]: lineage } : { [LABEL.launch]: launch! }) }, still);
  }

  /** Restarts the same owned VM, on its current launch configuration; never creates/removes it or discards its disks. */
  async restart(placed: PlacedPet, onLeave: () => Promise<void> = async () => {}, onStopped: () => Promise<void> = async () => {}): Promise<void> {
    try { await this.progress.run("restarting VM and agent", () => this.restartVm(placed, onLeave, onStopped), placed); }
    finally { await this.progress.run("refreshing VM inventory", () => this.refreshResources()); }
  }
  /**
   * A home kept from an earlier VM of this name (a sideworker name used again) starts a new agent session: `volume` as
   * its handle hands it out (bound to its recorded owner), never by its name.
   */
  /** `still`: its commit guard, asked by the runtime right before the session pointer moves. */
  async resetSession(volume: HomeVolume, agent: Pick<AgentAdapter, "sessionFile">, still?: CommitGuard): Promise<void> {
    if (!agent.sessionFile) return;
    if (!this.runtime.resetSession) throw new Error("runtime cannot reset this harness’s session");
    await this.runtime.resetSession(volume, agent.sessionFile, still);
  }

  private async restartVm(placed: PlacedPet, onLeave: () => Promise<void> = async () => {}, onStopped: () => Promise<void> = async () => {}): Promise<void> {
    if (placed.enabled === false) throw new Error("bot is disabled; enable it before restarting");
    const name = petContainer(placed.house, placed.pet);
    const current = await this.runtime.container(name);
    if (!current || ownerOf(current) !== this.owner) throw new Error("bot VM is unavailable or belongs to another Household");
    if (this.heldVm(name)) throw new HouseholdError("its home is being backed up; try again in a moment");
    if (current.state === "paused") throw new Error("bot VM is paused; finish its backup before restarting");
    if (!this.runtime.stopContainer || !this.runtime.startContainer) throw new Error("runtime does not support VM restart");
    if (placed.agent.sessionFile && !this.runtime.resetSession) throw new Error("runtime cannot reset this harness’s session");
    const moved = await this.prepareInstructions(placed);
    const vm = await this.vm(placed, current);
    this.runtime.configureEnvironmentSetup?.(name, placed.scout ? undefined : placed.environment?.setup, placed.scout ? undefined : placed.environment?.onStart);
    await onLeave();
    const wasStopped = current.state === "stopped";
    await this.beforeStop(placed.house, placed.pet);
    // Its folders are fixed when its VM is made: one that came back (or went) since needs a new VM, home and disks kept.
    if ((current.labels[LABEL.volumes] ?? "") !== (vm.spec.labels?.[LABEL.volumes] ?? "")) {
      const cleared = await this.removeIdentified(name, current);
      if (cleared === "mismatch" || cleared === "replaced") throw new Error("bot VM was replaced meanwhile; it is not restarted");
      if (!wasStopped) await onStopped();
      if (placed.agent.sessionFile) await this.runtime.resetSession!(placementHome(placed.house, placed.pet), placed.agent.sessionFile);
      await this.launch(name, vm, () => this.runtime.runContainer(withLineage(vm.spec, current, placed)), placed);
      return;
    }
    await this.runtime.stopContainer(name);
    if (!wasStopped) await onStopped();
    if (placed.agent.sessionFile) await this.runtime.resetSession!(placementHome(placed.house, placed.pet), placed.agent.sessionFile);
    await this.applyLaunch(name, current, vm);
    await this.runtime.configureResources?.(name, petResources(placed));
    await this.launch(name, vm, () => this.runtime.startContainer!(name), placed);
    moved?.();
  }

  /**
   * Links the pet's instructions where its harness reads them, and retires the links other harnesses (after a switch)
   * and earlier Household versions read: two links to one document must not load it twice, and a user-level one
   * would reach its sideworkers. Existing native files may need manual migration; that must never block VM lifecycle.
   * A move is announced by calling what this returns once the VM is (re)started: told sooner, a session about to be
   * replaced by the new VM would take the notice with it.
   */
  private async prepareInstructions(placed: PlacedPet): Promise<(() => void) | undefined> {
    const target = petInstructionsPath(placed.agent);
    if (roleOf(placed) !== "bot" || !this.instructions || !target) return;
    const overrides = (placed.agent.instructionOverrides ?? []).map(file => `${PET_WORKSPACE}/${file}`);
    const others = withOwnLayout(this.layouts(), placed.agent).flatMap(agent => [...(agent.formerInstructionsFiles ?? []), petInstructionsPath(agent)].filter(path => path !== undefined));
    try {
      const { retired = [] } = await this.instructions.read(placementHome(placed.house, placed.pet), target, overrides, [...new Set(others)]);
      if (retired.length) {
        this.note("info", `bot ${placed.house}/${placed.pet}: instructions now linked at ~/${target}; retired ${retired.map(path => `~/${path}`).join(", ")}`);
        return () => this.instructionsMoved(placed.house, placed.pet, target, retired);
      }
    } catch (error) { this.note("error", `bot ${placed.house}/${placed.pet}: instructions unavailable: ${(error as Error).message}`); }
    return undefined;
  }

  /** Waits for each pet to get ready, up to the timeout. */
  async awaitReady(pets: PlacedPet[]): Promise<PetStart[]> {
    const results: PetStart[] = [];
    for (const placed of pets) results.push({ house: placed.house, pet: placed.pet, ...(await this.progress.run("checking agent readiness", () => this.waitReady(placed), placed)) });
    return results;
  }

  /**
   * Harness `name`'s image (built from `context`), ready to boot: prepared on first use and kept by name, so a bot and a
   * sign-in VM of one harness share it (a failed one is tried again next time). `fetching` hears when it has to be
   * downloaded or built, also when another caller's download is already under way.
   */
  /**
   * The image a scout of harness `name` (`label`: what people call it) boots, as the runtime resolves it for its VM
   * (`imageSource`, once per process): its release's pinned config digest (and, shown, its manifest digest), or built
   * from this checkout. Undefined
   * when the runtime can't say before it makes one.
   */
  async scoutImage(name: string, context: string | undefined, label: string, release: string): Promise<ScoutImage | { problem: string } | undefined> {
    if (!this.runtime.scoutImageSource) return undefined;
    const source = await this.runtime.scoutImageSource(scoutImageName(name), context);
    if (source.kind === "unavailable") return { problem: source.reason };
    return { label: scoutImageLabel(label), release, ...(source.kind === "pinned" ? { digest: source.pin.config, manifest: source.pin.manifest } : { built: "checkout" as const }) };
  }

  /**
   * Harness `agent`'s standard scout image made ready (`ContainerRuntime.prepareScoutImage`), off the reload queue:
   * never `image()` (a reload never joins a scout's download, nor a scout a bot's). Nothing is kept here: sharing one
   * preparation between runs, and its cancellation, is the caller's (app/scout-images.ts `ScoutImageReadiness`).
   */
  prepareScoutImage(agent: Pick<AgentAdapter, "name" | "imageContext">, signal: AbortSignal): Promise<PreparedImage> {
    if (!this.runtime.prepareScoutImage) return Promise.reject(new HouseholdError("this runtime has no standard scout image"));
    return this.runtime.prepareScoutImage(scoutImageName(agent.name), harnessImageName(agent.name), agent.imageContext, signal);
  }

  /**
   * What microsandbox holds of a placed scout's prepared image now: a bounded look, never a pull. No answer in time, or
   * a look that failed to be made: `unknown`, never taken for gone.
   */
  private async scoutImageState(placed: PlacedPet): Promise<ImageState | "unknown"> {
    const prepared = placed.scout?.prepared;
    if (!prepared || !this.runtime.inspectImage) return "absent";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"unknown">((resolve) => { timer = setTimeout(() => resolve("unknown"), SCOUT_IMAGE_LOOK_MS + 1_000); });
    try { return await Promise.race([this.runtime.inspectImage(prepared, SCOUT_IMAGE_LOOK_MS).catch(() => "unknown" as const), late]); }
    finally { clearTimeout(timer); }
  }

  private image({ name, context }: { name: string; context?: string | undefined }, fetching?: () => void): Promise<{ ref: string; id: string }> {
    let entry = this.images.get(name);
    if (!entry) {
      const made: ImageEntry = { fetching: false, pending: true, listeners: new Set(), promise: undefined! };
      made.promise = this.runtime.prepareImage(harnessImageName(name), context, () => {
        made.fetching = true;
        for (const each of made.listeners) each();
      });
      // Settled, it takes no more listeners: one that never downloaded would otherwise keep every caller's.
      made.promise.then(() => { made.pending = false; made.listeners.clear(); }, () => { made.pending = false; made.listeners.clear(); if (this.images.get(name) === made) this.images.delete(name); });
      this.images.set(name, made);
      entry = made;
    }
    if (fetching) { if (entry.fetching) fetching(); else if (entry.pending) entry.listeners.add(fetching); }
    return entry.promise;
  }

  /**
   * A throwaway VM of `image` (a harness's, by name: `UtilityImage`) for Household's own work (a sign-in or its renewal,
   * `utility`: what its entrypoint does): it reaches the gateway as `identity` (a `utility` agent subject the caller
   * registered), its entrypoint is told `env` (its source's), core's own after it (its `HOME`, the proxy, `utility`), and it is no
   * pet: no home, no CA (nothing it calls is intercepted), no Docker; `close` removes it. Leftovers of a crash go
   * with `removeUtilities`. `lasting`: what runs in it saves the only copy of something (a renewal's rotated tokens), so
   * a stop's cancel spares its commands (`ContainerRuntime.exec`), each bounded by its own timeout. `still`: asked once
   * the image is ready, right before the VM boots (an image's download can take long): false, and nothing boots.
   */
  async runUtility(image: UtilityImage, identity: { house: string; pet: string }, env: Readonly<Record<string, string>>, { utility, progress, lasting = false, still }: { utility: string; progress?: (phase: "image" | "booting") => void; lasting?: boolean; still?: () => boolean }): Promise<{ exec: (command: string[], stdin?: string, timeoutMs?: number, guard?: { still?: () => boolean; signal?: AbortSignal; maxOutput?: number }) => Promise<{ ok: boolean; output: string; unrun?: true }>; close(): Promise<void> }> {
    const prepared = await this.image(image, () => progress?.("image"));
    if (still && !still()) throw new Error(`household-utility-${identity.pet}: no longer wanted once its image was ready`);
    progress?.("booting");
    const { host, proxyPort } = this.transport;
    const proxy = `http://household:${this.transport.tokenFor(identity)}@${host}:${proxyPort}`;
    const name = `household-utility-${identity.pet}`;
    await this.runtime.runContainer({
      name, image: prepared.ref, noGuestServices: true, cpus: 1, limits: { ...PET_LIMITS, memory: "1024M" },
      labels: { [UTILITY_LABEL]: this.owner },
      // Core's after the source's: its env can replace none of them.
      env: { ...env, HOME: image.home, HTTPS_PROXY: proxy, https_proxy: proxy, NO_PROXY: host, no_proxy: host, HOUSEHOLD_UTILITY: utility },
    });
    let closed = false;
    return {
      // A leased command (`guard`) is refused if its lease ended before it is spawned, and runs on its lease's signal.
      exec: async (command, stdin, timeoutMs, guard) => {
        const options = { ...(lasting ? { lasting } : {}), ...(guard?.signal ? { signal: guard.signal } : {}), ...(guard?.maxOutput === undefined ? {} : { maxOutput: guard.maxOutput }) };
        const result = await this.runtime.exec(name, command, stdin, timeoutMs, guard?.still, Object.keys(options).length ? options : undefined);
        // Refused by its guard (or frozen before it ran): nothing was spawned, and its caller may tell.
        return { ok: result.ok, output: result.output, ...(result.fenced || result.unrun ? { unrun: true as const } : {}) };
      },
      close: async () => { if (!closed) { closed = true; await this.removeUtilityVm(name); } },
    };
  }

  /**
   * Removes one throwaway VM (`runUtility`'s, by its identity's `pet`). Resolves `true` once the runtime confirms no VM
   * of this instance's is under its name (removed, absent, or another's there); `false` when it can't remove on a
   * condition (kept); throws when the removal failed.
   */
  removeUtility(pet: string): Promise<boolean> { return this.removeUtilityVm(`household-utility-${pet}`); }
  /**
   * A throwaway VM of this instance, removed only while it carries this instance's utility label: never by name alone.
   * A runtime that cannot remove on a condition keeps it, and it is logged.
   */
  private async removeUtilityVm(name: string): Promise<boolean> {
    if (!this.runtime.removeContainerIf) {
      this.note("error", `${name}: kept: the runtime cannot remove a VM on a condition, and Household never removes one by name alone`);
      return false;
    }
    const outcome = await this.runtime.removeContainerIf(name, { [UTILITY_LABEL]: this.owner });
    if (outcome === "mismatch" || outcome === "replaced") this.note("error", `${name}: ${outcome === "mismatch" ? "not removed: the VM under its name is not this Household's sign-in VM" : "removed, but another VM has its name now"}`);
    return true;
  }

  /** Removes this instance's throwaway VMs a crash left behind. */
  async removeUtilities(): Promise<void> {
    for (const vm of await this.runtime.listContainers(`${UTILITY_LABEL}=${this.owner}`)) await this.removeUtilityVm(vm.name).catch(() => {});
  }

  /** Runs commands in a pet's container, each given 5 s unless `timeoutMs` says otherwise. */
  exec(house: string, pet: string, timeoutMs?: number): Exec {
    return (command, stdin, still) => this.runtime.exec(petContainer(house, pet), command, stdin, timeoutMs, still);
  }

  /** Reads only the adapter's fixed pane, in an owned running VM. Polls share one in-flight capture. */
  terminalSnapshot(placed: PlacedPet): Promise<{ text: string } | undefined> {
    if (!placed.agent.terminalSnapshot) return Promise.resolve(undefined);
    const name = petContainer(placed.house, placed.pet);
    const pending = this.terminalReads.get(name);
    if (pending) return pending;
    const read = (async () => {
      const info = await this.runtime.container(name);
      if (!info || ownerOf(info) !== this.owner || info.state !== "running") return undefined;
      // Runtime exec has a five-second guest deadline. Never expose transport/guest errors as screen text.
      const result = await this.runtime.exec(name, [...placed.agent.terminalSnapshot!]);
      if (!result.ok) return undefined;
      // Keep the current screen when history is large, starting on a complete UTF-8 character.
      const bytes = Buffer.from(result.output);
      let start = Math.max(0, bytes.length - 64 * 1024);
      while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
      return { text: bytes.subarray(start).toString("utf8") };
    })().catch(() => undefined).finally(() => { this.terminalReads.delete(name); });
    this.terminalReads.set(name, read);
    return read;
  }

  /** Re-runs guest setup without interrupting the managed agent or granting host execution. */
  async runEnvironmentSetup(house: string, pet: string, setup?: string, phase: EnvironmentPhase = "setup") {
    const name = petContainer(house, pet);
    const info = await this.runtime.container(name);
    if (!info || ownerOf(info) !== this.owner || info.state !== "running") throw new Error("bot VM is unavailable");
    if (!this.runtime.runEnvironmentSetup) throw new Error("runtime does not support environment setup");
    return this.runtime.runEnvironmentSetup(name, setup, phase);
  }

  /** Controlled startup result, rather than trusting guest-written status as instructions. */
  environmentSetupResult(house: string, pet: string, phase: EnvironmentPhase = "setup") {
    return this.runtime.environmentSetupResult?.(petContainer(house, pet), phase);
  }

  /**
   * Telemetry observes the VM even if its agent process has died. Never polls disabled/foreign VMs: a disabled bot's
   * VM is looked up only when its folder changed (made again, or gone), for what its kept disks take on the host.
   */
  async monitoringStates(pets: PlacedPet[]): Promise<MonitoredPet[]> {
    const result: MonitoredPet[] = [];
    const folderId = (container: string) => this.runtime.vmFolderId?.(container).catch(() => null) ?? Promise.resolve(null);
    for (const placed of pets) {
      const container = petContainer(placed.house, placed.pet);
      let state = "disabled", info: ContainerInfo | undefined;
      const changes = this.settled(container);
      const before = await folderId(container);
      if (placed.enabled !== false) {
        try {
          info = this.runtime.machine ? await this.runtime.machine(container) : await this.runtime.container(container);
          state = !info ? "missing" : ownerOf(info) === this.owner ? info.state : "unavailable";
        } catch { state = "unavailable"; }
      } else if (before) {
        const seen = this.disabledVms.get(container);
        const same = seen?.folder === before && changes !== undefined && seen.epoch === changes;
        if (same && seen.info) info = seen.info;
        else if (same && seen.wait > 0) seen.wait--;
        else {
          info = await (this.runtime.machine ? this.runtime.machine(container) : this.runtime.container(container)).catch(() => undefined);
          // A lookup that failed (or found no VM for a folder that is there) is tried again, ever less often: after 1
          // tick, then 3, 7, 15, at most every 31.
          const failures = info ? 0 : (same ? seen.failures : 0) + 1;
          this.disabledVms.set(container, { folder: before, epoch: changes, info, failures, wait: info ? 0 : Math.min(2 ** failures, DISABLED_LOOKUP_BACKOFF) - 1 });
        }
      }
      // Its disks and incarnation only for a VM of this instance, launched for this placement (not a predecessor's under
      // the name, during a reconcile), that stayed the same while it was looked up.
      const placement = placementOf(profileOf(placed));
      const ours = !!info && ownerOf(info) === this.owner && launchedPlacement(info.labels) === placement && !!before && before === await folderId(container) && changes !== undefined && changes === this.settled(container);
      result.push({ house: placed.house, pet: placed.pet, agent: placed.agent.name, container, state, home: effectivePetHome(placed, placed.agent.home), placement, ...(ours ? { changes } : {}),
        ...(placed.scout ? {} : { volume: homeVolume(placed.house, placed.pet) }), ...(ours ? { ...diskField(placed.scout ? undefined : diskOf(info!, placed.house, placed.pet)), vm: before!, ...(info!.root ? { root: info!.root } : {}) } : {}) });
    }
    const present = new Set(result.map((pet) => pet.container));
    for (const container of this.disabledVms.keys()) if (!present.has(container)) this.disabledVms.delete(container);
    return result;
  }

  /** Which incarnation the VM of `pet` of `house` is now (`ContainerRuntime.vmFolderId`); null when none or not known. */
  async vmIncarnation(house: string, pet: string): Promise<string | null> {
    return await this.runtime.vmFolderId?.(petContainer(house, pet)).catch(() => null) ?? null;
  }

  /**
   * Whether the VM monitoring looked up for `pet` (`monitoringStates`: of this instance, launched for its placement,
   * `pet.vm`) is still that one, and which boot it is in, without the runtime's CLI: its folder is the same one, no VM was
   * made under its name and none of its labels changed since (`counted`), and its boot is on record on the host. Null
   * otherwise, and where any of that cannot be told. Monitoring asks it before and after a probe.
   */
  async vmNow(pet: MonitoredPet): Promise<{ vm: string; placement: string; boot: string } | null> {
    const runtime = this.runtime, changes = () => this.settled(pet.container);
    if (!pet.vm || pet.changes === undefined || !runtime.vmFolderId || !runtime.runtimeBootId || changes() !== pet.changes) return null;
    const same = async () => await runtime.vmFolderId!(pet.container).catch(() => null) === pet.vm && changes() === pet.changes;
    if (!(await same())) return null;
    const boot = await runtime.runtimeBootId(pet.container).catch(() => null);
    return boot && await same() ? { vm: pet.vm, placement: pet.placement, boot } : null;
  }

  /** Which boot the VM of `pet` of `house` is in, as the runtime records it on the host; null when it cannot be told. */
  async bootOf(house: string, pet: string): Promise<string | null> {
    return await this.runtime.runtimeBootId?.(petContainer(house, pet)).catch(() => null) ?? null;
  }

  /**
   * A VM's storage on the host, read without entering it and without msb (a few `stat`s): its disks and the tag its
   * home is mounted with. Only of the incarnation monitoring saw (`pet.vm`, its folder's identity), checked before and
   * after the reads: a VM made again in between gives nothing rather than its successor's figures. Null too where the
   * runtime cannot tell.
   */
  async vmStorage(pet: MonitoredPet): Promise<{ system: DiskUse | null; docker: DiskUse | null; homeTag: string | null } | null> {
    const runtime = this.runtime;
    if (!pet.vm || !runtime.diskUse || !runtime.vmFolderId) return null;
    const same = async () => await runtime.vmFolderId!(pet.container).catch(() => null) === pet.vm;
    if (!(await same())) return null;
    const disks = await runtime.diskUse(pet.container, pet.disk);
    const homeTag = pet.volume && runtime.homeMountTag ? await runtime.homeMountTag(pet.container, pet.volume) : null;
    return await same() ? { ...disks, homeTag } : null;
  }

  /** A home volume's size on the host (a slow walk); null where it is not there or the runtime cannot tell. */
  async homeUse(volume: string, signal?: AbortSignal): Promise<FolderSize> {
    return await this.runtime.homeUse?.(volume, signal) ?? null;
  }

  /** Free space on the volume holding a home; null where the runtime cannot tell. */
  async homeFree(volume: string): Promise<number | null> {
    return await this.runtime.homeFree?.(volume) ?? null;
  }

  /** The runtime's storage at its start (protected as long as Household runs); null where it has none to tell. */
  storageAtStart() { return this.runtime.storageAtStart?.() ?? null; }
  /** The environment an msb process started outside the runtime (a preview's) needs: pinned to the start's storage. */
  msbEnv(): Readonly<Record<string, string>> { return this.runtime.msbEnv?.() ?? {}; }
  /** Why msb is not kept from the bots, `extra` folders (one about to be shared) counted too; none when it is. */
  msbIsolation(extra: readonly string[] = []): string | undefined { return this.runtime.msbIsolation?.(extra); }
  /**
   * Why `share` cannot be shared: one that would put msb's own files in bots' reach is said of that share
   * (`msbShareRefusal`); otherwise whatever keeps msb from being held away from the bots now, it counted.
   */
  msbShareCheck(share: string): string | undefined { return this.runtime.msbShareRefusal?.(share) ?? this.msbIsolation([share]); }
  /** One msb process for a stream (a preview's), through every check a launch passes (the runtime's own). */
  msbStream(args: string[], vm?: string) {
    if (!this.runtime.spawnStream) throw new HouseholdError(NO_MSB);
    return this.runtime.spawnStream(args, vm);
  }
  /** Why these folders alone would reach msb's files (a share whose bots are withheld for it); none when they would not. */
  msbOverlap(folders: readonly string[]): string | undefined { return this.runtime.msbOverlap?.(folders); }
  /** The isolation predicate's view now (reachable folders, verdict), for `/status`; none where the runtime has none. */
  msbReach() { return this.runtime.msbReach?.(); }
  /** The msb every process is started from (resolved once); none when the runtime has no such notion. */
  msbExecutable(): string | undefined { try { return this.runtime.executable?.(); } catch { return undefined; } }
  /** The runtime's storage folders as it started and their identities (`MicrosandboxStorageWatch.identities`). */
  storageIdentities() { return this.runtime.storageIdentities?.() ?? null; }
  /** Why no VM may be made or changed now (microsandbox's storage moved since the start); none when nothing stops it. */
  storageMoved(): string | undefined { return this.runtime.storageMoved?.(); }

  /** Free space on the host where the homes and the VMs' disks are; null where the runtime cannot tell. */
  async hostFree(): Promise<HostFree | null> {
    return await this.runtime.hostFree?.() ?? null;
  }

  /**
   * The state of the pet's VM now, as the runtime says it (`exited`: the VM runs, but its harness's process is over);
   * undefined when there is no VM of this instance under its name.
   */
  async agentState(house: string, pet: string): Promise<string | undefined> {
    const info = await this.runtime.container(petContainer(house, pet));
    return info && ownerOf(info) === this.owner ? info.state : undefined;
  }

  /**
   * Starts again the harness of `placed` alone, its VM running with its harness gone (`exited`): as a reconcile of that
   * one VM does (its launch as configured, its session going on; one that cannot launch now is left), nothing else
   * touched. Whether it started it; `onStopped` hears of a VM it stopped first (a launch that changed meanwhile).
   */
  async startExited(placed: PlacedPet, onStopped: (pet: { house: string; pet: string }) => Promise<void> = async () => {}): Promise<boolean> {
    const current = await this.runtime.container(petContainer(placed.house, placed.pet));
    if (!current || ownerOf(current) !== this.owner || current.state !== "exited") return false;
    const { started, failed } = await this.reconcile({ wanted: [placed], inventory: [current] }, onStopped);
    if (failed[0]) throw failed[0].error;
    return started.includes(placed);
  }

  /** One inventory normally; a concurrent VM change must not take down the read-only status view. */
  async status(pets: PlacedPet[]): Promise<PetStatus[]> {
    let states: Map<string, string>;
    try {
      states = new Map((await this.runtime.listContainers(this.mine)).map((info) => [info.name, info.state]));
    } catch {
      // Listing and inspecting jobs are separate runtime calls: a VM can stop or disappear between them.
      // Recover each pet independently, without weakening the strict inspection used by reconcile/restart.
      states = new Map(await Promise.all(pets.map(async ({ house, pet }): Promise<[string, string]> => {
        const name = petContainer(house, pet);
        try {
          const info = await this.runtime.container(name);
          return [name, !info ? "missing" : ownerOf(info) === this.owner ? info.state : "unavailable"];
        } catch { return [name, "unknown"]; }
      })));
    }
    return pets.map(({ house, pet, agent, enabled }) => {
      const container = petContainer(house, pet);
      const state = states.get(container) ?? "missing";
      // Requested disablement does not prove that a VM has stopped, particularly during a failed status probe.
      return { house, pet, agent: agent.name, container, state: enabled === false && ["stopped", "exited", "missing"].includes(state) ? "disabled" : state };
    });
  }

  /** Stops waiting for pets to get ready, so a shutdown is not held up by a slow pet. */
  stopWaiting(): void {
    this.waiting = false;
  }

  /** `current`: its VM now, whose disk a recreation keeps; none, and it gets a new disk named for this instance. */
  private async vm(placed: PlacedPet, current: ContainerInfo | undefined): Promise<PetVm> {
    const { house, pet, agent, model, reasoningEffort, mode, settings, keyUse, secrets = [] } = placed;
    // A scout boots its standard scout image as its run made it ready (off the reload queue), never its harness's: a
    // pinned one by the very config digest its Run card approved (never one built here instead, after a failed pull),
    // one built here only as built here. Nothing is prepared, pulled or built here for it.
    const prepared = placed.scout?.prepared;
    if (placed.scout && !prepared) throw new HouseholdError(`scout ${house}/${pet}: its image was not made ready; nothing was started`);
    if (placed.scout && !sameScoutImage(placed.scout.image, prepared, agent.name)) throw new HouseholdError(`scout ${house}/${pet}: its VM would boot another image than its Run card approved; nothing was started`);
    const image = prepared ? { ref: prepared.ref, id: prepared.id } : await this.image({ name: agent.name, context: agent.imageContext });
    const name = petContainer(house, pet);
    const { host, proxyPort, relayPort } = this.transport;
    const token = this.transport.tokenFor({ house, pet });
    const proxy = `http://household:${token}@${host}:${proxyPort}`;
    const relay = `http://${host}:${relayPort}`;
    // A scout's skill source must be there (amendment 9): never a fallback to the workspace's skills.
    if (placed.scout && (placed.scout.skillsPath === undefined || !scoutSkillPresent(placed.scout.skillsPath))) throw new HouseholdError(`scout ${house}/${pet}: Household's scout skill is missing from this installation: reinstall Household`);
    const skillsPath = placed.scout ? (agent.skillsDirectory ? placed.scout.skillsPath! : undefined) : (this.skills && agent.skillsDirectory ? await this.skills.ensure(house) : undefined);
    // The relay is on the house network itself; everything else goes through the proxy. The key is a placeholder of
    // its kind (its value is the gateway's): another key of the same kind changes nothing. Its house's secrets as
    // placeholders, under what Household and the agent set (their names cannot clash: core/secrets.ts reserves those).
    // A secret's value changes only on the gateway.
    // Whether the account's connectors are on is core's to say (its manifest's `accountConnectors.env`), decided before
    // its driver is asked anything; the driver gets a copy of the settings, so nothing it does changes what core read.
    const connectors = connectorEnv(agent, settings, keyUse, roleOf(placed) === "scout");
    const harnessEnv = agent.env({ additionalDirectories: (placed.volumes ?? []).map(volume => volumeTarget(volume.name)), ...(placed.scout ? { home: agent.home, workspace: "/work", scout: true } : {}), ...(placed.sideworker ? { home: effectivePetHome(placed, agent.home), workspace: placed.sideworker.cwd } : {}), caCertPath: PET_CA_CERT, eventsUrl: `${relay}/events`, mcpUrl: `${relay}/mcp`, instructions: placed.instructions ?? "", model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }), ...(mode === undefined ? {} : { mode }), ...(settings === undefined ? {} : { settings: { ...settings } }) });
    // A variable of its harness's that is also one of its secrets' keeps today's precedence (the
    // harness's wins): an existing config launches as it did. Status and doctor say it (`harnessVariableClashes`), and
    // an edit that adds one is refused.
    // A scout's values never go into its environment (amendment 7): only into its VM's memory, after it is made.
    const env: Record<string, string> = {
      ...Object.fromEntries(secrets.map(({ env, placeholder }) => [env, placeholder])),
      // Where root's installs of per-user tools went (Playwright's browsers, rustup's toolchains).
      ...AGENT_TOOL_ENV,
      // Whether the account's connectors are on, core's (above), first: where it always was in a launch's environment.
      ...connectors,
      ...harnessEnv,
      ...keyUse.env,
      ...(skillsPath ? skillLinks(agent.skillsDirectory!, roleOf(placed) === "bot", withOwnLayout(this.layouts(), agent)) : {}),
      HTTPS_PROXY: proxy,
      https_proxy: proxy,
      // A scout reaches plain-HTTP sites on port 80 too (amendment 8): through the same proxy, never intercepted, no
      // secret filled in. A bot's environment is as it was.
      ...(placed.scout ? { HTTP_PROXY: proxy, http_proxy: proxy } : {}),
      NO_PROXY: host,
      no_proxy: host,
      HOUSEHOLD_PET_TOKEN: token,
      // Which of these the agent's own commands must get as they are (its secrets' placeholders, where root's per-user
      // tools went), whatever its harness passes its commands: a harness that passes a fixed list (Codex's bridge) adds
      // these names, and no other (`COMMAND_ENV`). Names only: their values are the placeholders above, never a secret.
      [COMMAND_ENV]: [...new Set([...secrets.map(({ env: variable }) => variable), ...Object.keys(AGENT_TOOL_ENV)])].join(","),
    };
    // Core's decision is what the bot gets: nothing after it (its driver's env, its key's) may have replaced it. The
    // checks of the driver's names and of its declaration keep it so; this holds it at the launch itself.
    for (const [variable, value] of Object.entries(connectors)) if (env[variable] !== value) throw new HouseholdError(`${agent.label} would launch ${house}/${pet} with ${variable} other than Household decided (whether the account's connectors are on is Household's to say)`);
    const labels = { [LABEL.owner]: this.owner, [LABEL.house]: house, [LABEL.pet]: pet };
    // The disk its VM mounts now, kept by a recreation; a new VM gets one named for this instance (`diskOf`).
    // None for a scout (no Docker service, decision P3).
    const disk = placed.scout ? undefined : current && ownerOf(current) === this.owner ? diskOf(current, house, pet) : petScopedDisk(house, pet, this.owner);
    // Placement: msb's files kept from every folder bots can reach, this bot's own shares counted (`msbIsolation`), and
    // those recorded at once (no await between) as reachable, so no launch meanwhile misses them.
    const plan = petMountPlan(placed, agent.home, skillsPath, disk, { builtinSkills: this.builtinSkills(), caCert: this.caCert });
    const own = plan.flatMap((planned) => (planned.volume ? [planned.volume.path] : []));
    const isolation = this.runtime.msbIsolation?.(own);
    if (isolation) throw new HouseholdError(isolation);
    this.placedShares.set(name, own);
    const folders = this.protectedDirs();
    const mounts: Mount[] = [];
    for (const planned of plan) {
      if (!planned.volume) { mounts.push(planned.mount); continue; }
      if (await this.volumeMountable(placed, planned.volume, folders)) mounts.push(planned.mount);
    }
    // Resource allocations are staged on the same VM, outside its identity.
    // Its volumes as configured, not as mounted now: a folder that goes missing or comes back recreates no VM.
    const configured = { mounts: mounts.filter(mount => !mount.target.startsWith(`${VOLUMES_ROOT}/`)), volumes: placed.volumes ?? [] };
    const identity = hash({ image: image.ref, imageId: image.id, labels, ...(placed.volumes?.length ? configured : { mounts }), gateway: { host, proxyPort, relayPort } });
    // Its secrets' variables apart, and the list naming them: a new or changed one waits for the VM's next start (see `petChange`).
    const secretVariables = new Set([...secrets.map(({ env: variable }) => variable), COMMAND_ENV]);
    const launch = hash(Object.fromEntries(Object.entries(env).filter(([variable]) => !secretVariables.has(variable))));
    const whole = hash(env);
    const { cpus, memoryMiB } = petResources(placed);
    const spec: ContainerSpec = {
      name, image: image.ref, env, labels: { ...labels, [LABEL.identity]: identity, [LABEL.launch]: launch, [LABEL.env]: whole, ...placementLabel(placed, launch), [LABEL.disk]: disk ?? NO_DISK, ...(mountedVolumes(mounts) ? { [LABEL.volumes]: mountedVolumes(mounts) } : {}) }, mounts,
      cpus, limits: { ...PET_LIMITS, memory: `${memoryMiB}M` },
      // A scout's VM (decision P3): no guest services, no Docker, no setup and no on-start exec; its image holds its
      // tools and its `/work` link.
      ...(placed.scout ? { noGuestServices: true, noEnvironmentPhases: true } : {
        ...(placed.environment?.onStart === undefined ? {} : { environmentOnStart: placed.environment.onStart }),
        ...(placed.environment?.setup === undefined ? {} : { environmentSetup: placed.environment.setup }),
      }),
    };
    return { spec, identity, launch, env: whole, key: Object.keys(keyUse.env), secrets: [...secretVariables] };
  }

  /**
   * The bot's volumes whose folders may be mounted now: one that is gone (an unplugged disk, a folder deleted on the
   * host) or is no longer the folder that was shared (a part of its path swapped for a link) is left out, so the bot
   * still starts; it is mounted again once it is back and the bot's VM is recreated. One that overlaps Household's or
   * microsandbox's own folders (msb's storage moved into or over it) stops the start: the bot is not started at all.
   */
  private async volumeMountable(placed: PlacedPet, volume: Pick<Volume, "name" | "path" | "access">, folders: readonly ProtectedFolder[]): Promise<boolean> {
    const overlap = await overlapOf(volume.path, folders);
    if (overlap) throw new HouseholdError(volumeOverlap(placed.house, roleOf(placed), placed.pet, volume, overlap));
    const state = await mountable(volume.path, protectedPaths(folders));
    if (state !== "ok") this.note("error", `bot ${placed.house}/${placed.pet}: volume ${volume.name} not mounted: ${state === "missing" ? `${volume.path} is not there` : `${volume.path} is no longer the plain folder that was shared (a link, or Household's own)`}`);
    return state === "ok";
  }

  private async waitReady({ house, pet, agent, mode }: PlacedPet): Promise<Omit<PetStart, "house" | "pet">> {
    const name = petContainer(house, pet);
    // Held for a backup (its VM frozen, or about to be): no verdict now, at once; the reload after the hold asks again.
    if (this.heldVm(name)) return { ready: false, notJudged: true };
    let frozen = false;
    const inner = this.exec(house, pet);
    const exec: Exec = async (...args) => {
      const result = await inner(...args);
      if (result.frozen) frozen = true;
      return result;
    };
    let deadline = Date.now() + this.readyTimeoutMs;
    let askedAgain = false;
    for (;;) {
      const { ready, output, warning } = await agent.isReady(exec, mode);
      if (frozen && !ready) {
        // Still held: not judged now (the reload after the hold asks again). Its hold over (the check ran across a whole
        // freeze and thaw): asked again, once, its time counted from now, never dropped. Frozen again with no hold seen
        // (the runtime has it paused still): not judged either.
        if (this.heldVm(name) || askedAgain) return { ready: false, notJudged: true };
        askedAgain = true;
        frozen = false;
        deadline = Date.now() + this.readyTimeoutMs;
        continue;
      }
      if (ready) return { ready, ...(warning ? { warning } : {}) };
      if (Date.now() > deadline || !this.waiting) return { ready, output };
      // An agent whose process is over will not get ready: say so now, with what it left behind (read again, since
      // it may have written its reason as it went), instead of polling it for the rest of the deadline.
      if ((await this.runtime.container(petContainer(house, pet)).catch(() => undefined))?.state === "exited") {
        const last = await agent.isReady(exec, mode).catch(() => ({ output: undefined }));
        return { ready: false, exited: true, ...(last.output ?? output ? { output: last.output ?? output } : {}) };
      }
      await Bun.sleep(500);
    }
  }
}

/**
 * `spec` with its lineage: the current VM's when it is the same agent's (its placement, or one made before placements
 * were recorded), so a deletion asked for it still finds it after a recreation; else a new one.
 */
function withLineage(spec: ContainerSpec, current: ContainerInfo | undefined, placed: PlacedPet): ContainerSpec {
  const recorded = current ? placementOfLabels(current.labels) : undefined;
  const same = !!current && (recorded === undefined || recorded === placementOf(profileOf(placed)));
  return { ...spec, labels: { ...spec.labels, [LABEL.lineage]: same ? lineageOf(current!) : newLineage() } };
}

/** The volumes a VM has mounted, by target, as its label keeps them. */
const mountedVolumes = (mounts: Mount[]) => mounts.filter(mount => mount.target.startsWith(`${VOLUMES_ROOT}/`)).map(mount => `${mount.target.slice(VOLUMES_ROOT.length + 1)}:${"readOnly" in mount && mount.readOnly ? "ro" : "rw"}`).join(",");

/**
 * What the guest skills setup (infra/guest-skills.ts) links, for core's and every bundled harness (`layouts`, on or off,
 * sorted by name: `harnessLayouts`, with the bot's own: `withOwnLayout`), not only the pet's own: a pet that changes agent finds its skills where the new one looks,
 * and turning a harness off changes no other bot's launch. A sideworker's directory is a project, not its own: no
 * personal skills are linked there.
 */
export function skillLinks(primary: string, personal: boolean, layouts: readonly HarnessLayout[] = harnessLayouts(knownAgents())): Record<string, string> {
  const agents = layouts;
  const user = [...new Set(agents.flatMap((agent) => (agent.skillsDirectory ? [agent.skillsDirectory] : [])))];
  const workspace = [...new Set(agents.flatMap((agent) => (agent.workspaceSkillsDirectory ? [`work/${agent.workspaceSkillsDirectory}`] : [])))].filter((path) => path !== PERSONAL_SKILLS);
  return {
    HOUSEHOLD_SKILLS_DIRECTORY: primary,
    HOUSEHOLD_SKILLS_LINKS: user.join(":"),
    ...(personal ? { HOUSEHOLD_WORKSPACE_SKILLS: PERSONAL_SKILLS, HOUSEHOLD_WORKSPACE_SKILLS_LINKS: workspace.join(":") } : {}),
  };
}
