import { placementOf, profileOf, roleOf } from "../core/agent-profile";
import { AGENT_TOOL_ENV } from "../core/install-env";
import { effectivePetHome, PET_WORKSPACE, petInstructionsPath } from "../core/household";
import { petResources, type ResourceAllocation } from "../core/resources";
import type { EnvironmentPhase } from "../core/environment";
import type { PetInstructions } from "../infra/pet-instructions";
import type { EventLog } from "../infra/event-log";
import { HouseSkills, GUEST_SKILLS, BUILTIN_SKILLS, GUEST_BUILTIN_SKILLS, PERSONAL_SKILLS } from "../infra/house-skills";
import { knownAgents } from "./agents";
import { createHash, randomBytes } from "node:crypto";
import type { AgentAdapter, Exec } from "../core/agent";
import type { ContainerInfo, ContainerRuntime, ContainerSpec, Mount, PetRuntime } from "../infra/runtime";
import type { PlacedPet } from "./agents";
import { VOLUMES_ROOT, volumeTarget } from "../core/volumes";
import { mountable } from "../infra/volume-folders";
import { LifecycleProgress } from "./lifecycle-progress";
import { petContainer, petDockerDisk, petScopedDisk, petVolume } from "../core/names";

export const agentImage = (agent: AgentAdapter) => `household-agent-${agent.name}`;

/**
 * `placement`: the placement (`placementOf`) the VM was launched for, with the launch it was written with
 * (`<placement>@<launch>`), so it proves nothing once another launch (an older Household's) has replaced that one.
 */
const LABEL = { owner: "household.owner", house: "household.house", pet: "household.pet", identity: "household.identity", launch: "household.launch", env: "household.env", volumes: "household.volumes", placement: "household.placement", lineage: "household.vm", disk: "household.disk" };
/** The placement label of a VM launched as `placed` with launch `launch`. */
const placementLabel = (placed: PlacedPet, launch: string) => ({ [LABEL.placement]: `${placementOf(profileOf(placed))}@${launch}` });
/** A VM spec's placement label, written wherever its launch label is. */
const placementOfVm = (vm: { spec: { labels?: Record<string, string> } }) => vm.spec.labels?.[LABEL.placement] === undefined ? {} : { [LABEL.placement]: vm.spec.labels[LABEL.placement]! };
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

/** A pet's VM as Household wants it, with the hashes of its identity and launch configuration. */
interface PetVm {
  spec: ContainerSpec;
  identity: string;
  /** Its environment but its secrets' variables: a change restarts it. */
  launch: string;
  /** Its whole environment: given to it whenever it starts anyway. */
  env: string;
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

/** Short stable id of a Household instance, from its state dir; its pets carry it as a label. */
export function instanceId(stateDir: string): string {
  return createHash("sha256").update(stateDir).digest("hex").slice(0, 12);
}

/** The instance a container belongs to, by its label; undefined when it is not Household's. */
export const ownerOf = (info: ContainerInfo): string | undefined => info.labels[LABEL.owner];
/** Where pets see Household's CA certificate. */
const PET_CA_CERT = "/etc/household/ca.crt";
const PET_LIMITS = { pids: 512, memory: "2g" };
/** Room for the pet's Docker images, containers and named volumes. */
const DOCKER_DISK_SIZE = "10G";

export interface PetStatus {
  house: string;
  pet: string;
  agent: string;
  container: string;
  /** Runtime state, or `missing`. */
  state: string;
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

/** An agent's image being prepared or ready, and who waits to hear that it is being downloaded. */
interface ImageEntry { promise: Promise<{ ref: string; id: string }>; fetching: boolean; listeners: Set<() => void> }

type ExecutionRuntime = PetRuntime & Pick<ContainerRuntime, "prepareImage">;

/**
 * `lineage`: written when this Household creates a VM, and carried over when it recreates the same agent's VM (same
 * placement), so a deletion asked for one VM (`VmIdentity`) is never carried out on another under the same name. A VM
 * made before lineages is known by its launch label until a reconcile gives it one.
 */
const newLineage = () => randomBytes(8).toString("hex");
/** A VM's lineage: its label, or for one made before lineages, one derived from its launch label (and then written). */
const lineageOf = (info: Pick<ContainerInfo, "labels">): string => info.labels[LABEL.lineage] ?? `l-${createHash("sha256").update(info.labels[LABEL.launch] ?? "").digest("hex").slice(0, 16)}`;
/** Which VM `info` is (see `VmIdentity` in app/deletions.ts). */
export const identityOf = (info: Pick<ContainerInfo, "labels">): string => `id:${lineageOf(info)}`;
/**
 * The Docker disk a VM mounts: the one its label names, or for a VM made before that label, the pet's legacy disk. Only
 * a VM created anew gets a disk named for this instance (`petScopedDisk`); one recreated keeps the disk it had, so no
 * existing VM changes disk (nor identity, nor launch).
 */
const diskOf = (info: Pick<ContainerInfo, "labels">, house: string, pet: string): string => info.labels[LABEL.disk] ?? petDockerDisk(house, pet);
/** The placement a VM was launched for, as its label records it (any launch). */
const placementOfLabels = (labels: Record<string, string>) => /^(.+)@[^@]+$/.exec(labels[LABEL.placement] ?? "")?.[1];

/**
 * A deletion as the pet plane carries it out: of the VM `vm` names (none: it covers nothing), at `phase` (see
 * `DeletionPhase` in app/deletions.ts). `mark` persists the next phase and throws when it cannot: then nothing more is
 * touched.
 */
export interface VmDeletion { house: string; pet: string; vm?: string; phase: "asked" | "removing" | "vm-gone"; disk?: string }
/**
 * What became of a deletion: carried out, saying what of it went (`vm`: removed now, or already absent; `disk`:
 * removed, or kept, with `diskKept` its name when it was one this run could not prove its own), or skipped, and why
 * (nothing was touched).
 */
export type VmDeletionResult = { done: true; vm: "deleted" | "absent"; disk: "deleted" | "kept"; diskKept?: string } | { skipped: string };

/**
 * One isolated VM per pet, labelled with house, pet and the hashes of its identity and launch configuration; what a
 * change to either does is `petChange`'s. This instance's VMs are removed with their Docker disks only when told to
 * (`reconcile`'s `deleted`); one no longer placed is stopped and kept. Homes stay.
 */
export class PetPlane {
  readonly progress = new LifecycleProgress();
  /** Each agent's image, prepared once: two VMs booting at once wait for the same download, never start two. */
  private readonly images = new Map<string, ImageEntry>();
  private waiting = true;
  private resident: ContainerInfo[] = [];
  /** Refresh before admission starts and after lifecycle changes; failures keep the previous reservation. */
  async refreshResources(): Promise<void> { this.resident = await this.runtime.listContainers(this.mine); }
  /**
   * The placement `house`/`pet`'s VM was last launched for, as its labels record it when the VMs were last listed
   * (`refreshResources`, at the daemon's start): metadata Household writes and the VM cannot. Undefined when its VM has
   * none, or one written with another launch than its current one.
   */
  recordedPlacement(house: string, pet: string): string | undefined {
    const labels = this.resident.find(vm => vm.labels[LABEL.house] === house && vm.labels[LABEL.pet] === pet)?.labels;
    const match = /^(.+)@([^@]+)$/.exec(labels?.[LABEL.placement] ?? "");
    return match && match[2] === labels?.[LABEL.launch] ? match[1] : undefined;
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

  /** Label selecting the pets of this Household instance. */
  private readonly mine: string;

  /** A pet's instruction link moved (`prepareInstructions`): it is told, once, as the move happens. */
  instructionsMoved?: (house: string, pet: string, path: string, retired: readonly string[]) => void;

  /** What it reports for `house logs` (the daemon's event log): an instruction link it moved, a volume it left out. */
  private log: Pick<EventLog, "info" | "error"> = { info: () => {}, error: () => {} };
  onLog(log: Pick<EventLog, "info" | "error">) { this.log = log; }
  /** Best effort: a log that cannot be written never stops a VM from being prepared, nor a pet from being told of a move. */
  private note(level: "info" | "error", text: string) {
    try { this.log[level](text); } catch { /* the event log is the owner's record; the VM's start does not wait on it */ }
  }

  /** A scout's install scripts have run: what was open for them closes before its agent starts (the daemon's). */
  scoutSetupDone?: (house: string, pet: string) => Promise<void>;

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
  }

  /** Host folders no volume may reach (infra/volume-folders.ts `protectedFolders`), checked again at every mount. */
  private protectedDirs: readonly string[] = [];
  protectFolders(dirs: readonly string[]) { this.protectedDirs = dirs; }

  private beforeStop: (house: string, pet: string) => Promise<void> = async () => {};
  onBeforeStop(callback: (house: string, pet: string) => Promise<void>) { this.beforeStop = callback; }

  /** Each pet VM's launch environment as this run last placed it: a relaunch can say what changed. */
  private readonly launched = new Map<string, Record<string, string>>();
  private relaunching: (house: string, pet: string, why: Relaunch) => void = () => {};
  /** Hears why a running VM is restarted by a reload: its new image or mounts, or the names of what its launch changes. */
  onRelaunch(callback: (house: string, pet: string, why: Relaunch) => void) { this.relaunching = callback; }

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
   * no such proof is never removed: a deletion that covers no VM, or finds none, removes nothing. Throws on any failure
   * (a mark that cannot be written included), leaving what it has not reached.
   */
  async deleteVm(deletion: VmDeletion, mark: (phase: "removing" | "vm-gone", disk?: string) => void): Promise<VmDeletionResult> {
    try { return await this.deleteOne(deletion, mark); }
    finally { await this.progress.run("refreshing VM inventory", () => this.refreshResources()).catch(() => {}); }
  }

  private async deleteOne({ house, pet, vm, phase, disk: recordedDisk }: VmDeletion, mark: (phase: "removing" | "vm-gone", disk?: string) => void): Promise<VmDeletionResult> {
    const name = petContainer(house, pet);
    const subject = { house, pet };
    if (!vm) return { done: true, vm: "absent", disk: "kept" };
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
      // Gone by other means (outside Household). A disk named for this instance is its own, and with no VM under the name
      // none uses it: it goes. One of a legacy name is not proven its: it stays.
      const scoped = petScopedDisk(house, pet, this.owner);
      await this.progress.run("removing deleted VM disk", async () => this.runtime.removeDisk?.(scoped), subject);
      return { done: true, vm: "absent", disk: "deleted" };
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
        disk = diskOf(live, house, pet);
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
        return { done: true, vm: "deleted", disk: "kept", ...(disk ? { diskKept: disk } : {}) };
      }
      removedNow = outcome === "removed";
      if (outcome === "removed") vmOutcome = "deleted";
    }
    if (phase !== "vm-gone") mark("vm-gone", disk);
    disk ??= petDockerDisk(house, pet);
    // A disk named for this instance is its own; one of a legacy name only when this run removed the VM mounting it,
    // that exact VM, and saw it gone: after a crash, a failure or an unproven removal, nothing proves whose it is.
    if (!removedNow && disk !== petScopedDisk(house, pet, this.owner)) return { done: true, vm: vmOutcome, disk: "kept", diskKept: disk };
    await this.progress.run("removing deleted VM disk", async () => this.runtime.removeDisk?.(disk!), subject);
    return { done: true, vm: vmOutcome, disk: "deleted" };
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
    plan: { wanted: PlacedPet[]; inventory?: readonly ContainerInfo[] },
    onStopped: (pet: { house: string; pet: string }) => Promise<void> = async () => {},
  ) {
    const inventory = plan.inventory ?? await this.progress.run("reading VM inventory", () => this.inventory());
    try { return await this.reconcileVms(plan.wanted, inventory, onStopped); }
    finally { await this.progress.run("refreshing VM inventory", () => this.refreshResources()); }
  }

  private async reconcileVms(
    pets: PlacedPet[],
    inventory: readonly ContainerInfo[],
    onStopped: (pet: { house: string; pet: string }) => Promise<void>,
  ): Promise<{ started: PlacedPet[]; stopped: { house: string; pet: string }[]; failed: { house: string; pet: string; what: "stop" | "place"; error: unknown }[] }> {
    const existing = new Map(inventory.map((info) => [info.name, info]));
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
    const stopped: { house: string; pet: string }[] = [];
    const failed: { house: string; pet: string; what: "stop" | "place"; error: unknown }[] = [];
    for (const [name, info] of existing) {
      if (wanted.has(name) || info.state === "stopped" || info.state === "paused") continue;
      const house = info.labels[LABEL.house], pet = info.labels[LABEL.pet];
      const subject = house && pet ? { house, pet } : undefined;
      try {
        await this.progress.run("stopping VM no longer in the config", () => this.stop(name), subject);
        if (subject) stopped.push(subject);
      } catch (error) { if (subject) failed.push({ ...subject, what: "stop", error }); }
    }
    const started: PlacedPet[] = [];
    for (const placed of pets) {
      const name = petContainer(placed.house, placed.pet);
      const current = existing.get(name);
      if (placed.enabled === false) {
        if (current?.state === "paused") throw new Error("bot VM is paused; finish its backup before disabling");
        if (current && current.state !== "stopped") {
          await this.progress.run("stopping disabled VM", () => this.stop(name), placed);
          await this.progress.run("sending stopped notice", () => onStopped({ house: placed.house, pet: placed.pet }), placed);
        }
        if (current && placed.agent.sessionFile) {
          if (!this.runtime.resetSession) throw new Error("runtime cannot reset this harness’s session");
          await this.progress.run("resetting disabled agent session", () => this.runtime.resetSession!(petVolume(placed.house, placed.pet), placed.agent.sessionFile!), placed);
        }
        if (current) await this.progress.run("configuring VM resources", async () => this.runtime.configureResources?.(name, petResources(placed)), placed);
        continue; // Retain the VM and disks; do not build or start disabled pets.
      }
      const moved = await this.progress.run("preparing instructions", () => this.prepareInstructions(placed), placed);
      const vm = await this.progress.run("preparing image and mounts", () => this.vm(placed, current), placed);
      this.runtime.configureEnvironmentSetup?.(name, placed.scout?.setup ?? placed.environment?.setup, placed.environment?.onStart);
      // A VM that is not running gets its folders as they can be mounted now: a stored mount of a folder gone since (an
      // unplugged disk) would keep it from starting, and one that came back is mounted. A running one is left as it is.
      const remount = !!current && !ALIVE.has(current.state) && (current.labels[LABEL.volumes] ?? "") !== (vm.spec.labels?.[LABEL.volumes] ?? "");
      const change = remount && current?.labels[LABEL.identity] === vm.identity ? "recreate" : petChange(current, vm);
      const before = this.launched.get(name);
      this.launched.set(name, vm.spec.env ?? {});
      if (current && current.state !== "stopped" && (change === "recreate" || change === "relaunch")) {
        this.relaunching(placed.house, placed.pet, change === "recreate" ? { kind: "recreate" } : { kind: "relaunch", ...(before ? { changed: changedKeys(before, vm.spec.env ?? {}) } : {}) });
      }
      if (change === "create" || change === "recreate") {
        await this.progress.run("closing bot services", () => this.beforeStop(placed.house, placed.pet), placed);
        // Never by name: a recreation removes only the VM it replaces, on its labels; a creation removes nothing, and a
        // name taken meanwhile (another Household's VM, say) fails this pet alone.
        const cleared = current
          ? await this.progress.run("removing old VM", () => this.removeIdentified(name, current), placed)
          : (await this.progress.run("checking the name is free", () => this.runtime.container(name), placed)) ? "taken" : "free";
        if (cleared !== "removed" && cleared !== "absent" && cleared !== "free") {
          failed.push({ house: placed.house, pet: placed.pet, what: "place", error: new Error(cleared === "taken" ? "a VM of its name appeared before it was created (another Household's?): not created" : "the VM it was to replace is no longer the one it read: nothing removed, not created") });
          continue;
        }
        if (current && current.state !== "stopped") await this.progress.run("sending stopped notice", () => onStopped({ house: placed.house, pet: placed.pet }), placed);
        await this.progress.run("starting VM and agent", () => this.runtime.runContainer(withLineage(vm.spec, current, placed)), placed);
        moved?.();
        started.push(placed);
        continue;
      }
      if (change === "relaunch") {
        if (current!.state !== "stopped") {
          await this.progress.run("stopping VM", () => this.stop(name), placed);
          await this.progress.run("sending stopped notice", () => onStopped({ house: placed.house, pet: placed.pet }), placed);
        }
        await this.progress.run("updating launch configuration", () => this.applyLaunch(name, current!, vm), placed);
      }
      // A VM that starts anyway starts with its whole environment: a secret's variable waiting since it was saved comes
      // now. One whose agent has exited still runs: it is stopped first, as a launch configuration changes only then.
      if (change === "start" && (current!.labels[LABEL.launch] !== vm.launch || current!.labels[LABEL.env] !== vm.env)) {
        if (current!.state !== "stopped") await this.progress.run("stopping VM", () => this.stop(name), placed);
        await this.progress.run("updating launch configuration", () => this.applyLaunch(name, current!, vm), placed);
      }
      // A VM an earlier Household launched, kept as it is: its labels as this one writes them, so a secret saved later
      // does not read as a change of its launch. Its env label is the environment it really runs with (its old launch
      // label hashed all of it): a secret saved before the upgrade still comes with its next start.
      if (change === "adopt" && current!.labels[LABEL.env] === undefined && this.runtime.label)
        await this.progress.run("labelling VM", () => this.runtime.label!(name, { [LABEL.launch]: vm.launch, [LABEL.env]: current!.labels[LABEL.launch]!, ...placementOfVm(vm) }), placed);
      await this.progress.run("configuring VM resources", async () => this.runtime.configureResources?.(name, petResources(placed)), placed);
      if (change === "adopt") { moved?.(); continue; }
      if (!this.runtime.startContainer) throw new Error("runtime does not support starting a bot VM");
      await this.progress.run("starting VM and agent", () => this.runtime.startContainer!(name), placed);
      moved?.();
      started.push(placed);
    }
    return { started, stopped, failed };
  }

  private async stop(name: string): Promise<void> {
    if (!this.runtime.stopContainer) throw new Error("runtime does not support stopping a bot VM");
    const identity = /^household\.([^.]+)\.([^.]+)$/.exec(name);
    if (identity) await this.beforeStop(identity[1]!, identity[2]!);
    await this.runtime.stopContainer(name);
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
  private async removeIdentified(name: string, current: ContainerInfo): Promise<"removed" | "absent" | "mismatch" | "replaced"> {
    if (!this.runtime.removeContainerIf) throw new Error("runtime cannot remove a VM on a condition; nothing removed");
    const lineage = current.labels[LABEL.lineage], launch = current.labels[LABEL.launch];
    if (!lineage && !launch) throw new Error("bot VM carries no label to check it by; nothing removed");
    return this.runtime.removeContainerIf(name, { [LABEL.owner]: this.owner, ...(lineage ? { [LABEL.lineage]: lineage } : { [LABEL.launch]: launch! }) });
  }

  /** Restarts the same owned VM, on its current launch configuration; never creates/removes it or discards its disks. */
  async restart(placed: PlacedPet, onLeave: () => Promise<void> = async () => {}, onStopped: () => Promise<void> = async () => {}): Promise<void> {
    try { await this.progress.run("restarting VM and agent", () => this.restartVm(placed, onLeave, onStopped), placed); }
    finally { await this.progress.run("refreshing VM inventory", () => this.refreshResources()); }
  }
  /** A home kept from an earlier VM of this name (a sideworker name used again) starts a new agent session. */
  async resetSession(house: string, pet: string, agent: Pick<AgentAdapter, "sessionFile">): Promise<void> {
    if (!agent.sessionFile) return;
    if (!this.runtime.resetSession) throw new Error("runtime cannot reset this harness’s session");
    await this.runtime.resetSession(petVolume(house, pet), agent.sessionFile);
  }

  private async restartVm(placed: PlacedPet, onLeave: () => Promise<void> = async () => {}, onStopped: () => Promise<void> = async () => {}): Promise<void> {
    if (placed.enabled === false) throw new Error("bot is disabled; enable it before restarting");
    const name = petContainer(placed.house, placed.pet);
    const current = await this.runtime.container(name);
    if (!current || ownerOf(current) !== this.owner) throw new Error("bot VM is unavailable or belongs to another Household");
    if (current.state === "paused") throw new Error("bot VM is paused; finish its backup before restarting");
    if (!this.runtime.stopContainer || !this.runtime.startContainer) throw new Error("runtime does not support VM restart");
    if (placed.agent.sessionFile && !this.runtime.resetSession) throw new Error("runtime cannot reset this harness’s session");
    const moved = await this.prepareInstructions(placed);
    const vm = await this.vm(placed, current);
    this.runtime.configureEnvironmentSetup?.(name, placed.scout?.setup ?? placed.environment?.setup, placed.environment?.onStart);
    await onLeave();
    const wasStopped = current.state === "stopped";
    await this.beforeStop(placed.house, placed.pet);
    // Its folders are fixed when its VM is made: one that came back (or went) since needs a new VM, home and disks kept.
    if ((current.labels[LABEL.volumes] ?? "") !== (vm.spec.labels?.[LABEL.volumes] ?? "")) {
      const cleared = await this.removeIdentified(name, current);
      if (cleared === "mismatch" || cleared === "replaced") throw new Error("bot VM was replaced meanwhile; it is not restarted");
      if (!wasStopped) await onStopped();
      if (placed.agent.sessionFile) await this.runtime.resetSession!(petVolume(placed.house, placed.pet), placed.agent.sessionFile);
      await this.runtime.runContainer(withLineage(vm.spec, current, placed));
      return;
    }
    await this.runtime.stopContainer(name);
    if (!wasStopped) await onStopped();
    if (placed.agent.sessionFile) await this.runtime.resetSession!(petVolume(placed.house, placed.pet), placed.agent.sessionFile);
    await this.applyLaunch(name, current, vm);
    await this.runtime.configureResources?.(name, petResources(placed));
    await this.runtime.startContainer(name);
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
    const others = [...knownAgents().values()].flatMap(agent => [...(agent.formerInstructionsFiles ?? []), petInstructionsPath(agent)].filter(path => path !== undefined));
    try {
      const { retired = [] } = await this.instructions.read(placed.house, placed.pet, target, overrides, [...new Set(others)]);
      if (retired.length) {
        this.note("info", `bot ${placed.house}/${placed.pet}: instructions now linked at ~/${target}; retired ${retired.map(path => `~/${path}`).join(", ")}`);
        return () => this.instructionsMoved?.(placed.house, placed.pet, target, retired);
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
   * `agent`'s image, ready to boot: prepared on first use and kept (a failed one is tried again next time). `fetching`
   * hears when it has to be downloaded or built, also when another caller's download is already under way.
   */
  private image(agent: AgentAdapter, fetching?: () => void): Promise<{ ref: string; id: string }> {
    let entry = this.images.get(agent.name);
    if (!entry) {
      const made: ImageEntry = { fetching: false, listeners: new Set(), promise: undefined! };
      made.promise = this.runtime.prepareImage(agentImage(agent), agent.imageContext, () => {
        made.fetching = true;
        for (const each of made.listeners) each();
      });
      made.promise.then(() => made.listeners.clear(), () => { if (this.images.get(agent.name) === made) this.images.delete(agent.name); });
      this.images.set(agent.name, made);
      entry = made;
    }
    if (fetching) { if (entry.fetching) fetching(); else entry.listeners.add(fetching); }
    return entry.promise;
  }

  /**
   * A throwaway VM of `agent`'s image for Household's own work (a Claude sign-in or its renewal): it reaches the
   * gateway as `identity` (a `utility` agent subject the caller registered), its entrypoint is told `env`, and it is no
   * pet: no home, no CA (nothing it calls is intercepted), no Docker; `close` removes it. Leftovers of a crash go
   * with `removeUtilities`.
   */
  async runUtility(agent: AgentAdapter, identity: { house: string; pet: string }, env: Record<string, string>, progress?: (phase: "image" | "booting") => void): Promise<{ exec: (command: string[], stdin?: string, timeoutMs?: number) => Promise<{ ok: boolean; output: string }>; close(): Promise<void> }> {
    const image = await this.image(agent, () => progress?.("image"));
    progress?.("booting");
    const { host, proxyPort } = this.transport;
    const proxy = `http://household:${this.transport.tokenFor(identity)}@${host}:${proxyPort}`;
    const name = `household-utility-${identity.pet}`;
    await this.runtime.runContainer({
      name, image: image.ref, noGuestServices: true, cpus: 1, limits: { ...PET_LIMITS, memory: "1024M" },
      labels: { [UTILITY_LABEL]: this.owner },
      env: { ...env, HOME: agent.home, HTTPS_PROXY: proxy, https_proxy: proxy, NO_PROXY: host, no_proxy: host,
        // Only what the work needs goes out: no telemetry, no update checks.
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" },
    });
    let closed = false;
    return {
      exec: (command, stdin, timeoutMs) => this.runtime.exec(name, command, stdin, timeoutMs),
      close: async () => { if (!closed) { closed = true; await this.removeUtilityVm(name); } },
    };
  }

  /** Removes one throwaway VM (`runUtility`'s, by its identity's `pet`), as when it failed to start. */
  async removeUtility(pet: string): Promise<void> { await this.removeUtilityVm(`household-utility-${pet}`); }
  /**
   * A throwaway VM of this instance, removed only while it carries this instance's utility label: never by name alone.
   * A runtime that cannot remove on a condition keeps it, and it is logged.
   */
  private async removeUtilityVm(name: string): Promise<void> {
    if (!this.runtime.removeContainerIf) {
      this.note("error", `${name}: kept: the runtime cannot remove a VM on a condition, and Household never removes one by name alone`);
      return;
    }
    const outcome = await this.runtime.removeContainerIf(name, { [UTILITY_LABEL]: this.owner });
    if (outcome === "mismatch" || outcome === "replaced") this.note("error", `${name}: ${outcome === "mismatch" ? "not removed: the VM under its name is not this Household's sign-in VM" : "removed, but another VM has its name now"}`);
  }

  /** Removes this instance's throwaway VMs a crash left behind. */
  async removeUtilities(): Promise<void> {
    for (const vm of await this.runtime.listContainers(`${UTILITY_LABEL}=${this.owner}`)) await this.removeUtilityVm(vm.name).catch(() => {});
  }

  /** Runs commands in a pet's container, each given 5 s unless `timeoutMs` says otherwise. */
  exec(house: string, pet: string, timeoutMs?: number): Exec {
    return (command, stdin) => this.runtime.exec(petContainer(house, pet), command, stdin, timeoutMs);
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

  /** Telemetry observes the VM even if its agent process has died. Never polls disabled/foreign VMs. */
  async monitoringStates(pets: PlacedPet[]): Promise<PetStatus[]> {
    const result: PetStatus[] = [];
    for (const placed of pets) {
      const container = petContainer(placed.house, placed.pet);
      let state = "disabled";
      if (placed.enabled !== false) {
        try {
          const info = this.runtime.machine ? await this.runtime.machine(container) : await this.runtime.container(container);
          state = !info ? "missing" : ownerOf(info) === this.owner ? info.state : "unavailable";
        } catch { state = "unavailable"; }
      }
      result.push({ house: placed.house, pet: placed.pet, agent: placed.agent.name, container, state });
    }
    return result;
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
    const image = await this.image(agent);
    const name = petContainer(house, pet);
    const { host, proxyPort, relayPort } = this.transport;
    const token = this.transport.tokenFor({ house, pet });
    const proxy = `http://household:${token}@${host}:${proxyPort}`;
    const relay = `http://${host}:${relayPort}`;
    const skillsPath = placed.scout?.skillsPath ?? (this.skills && agent.skillsDirectory ? await this.skills.ensure(house) : undefined);
    // The relay is on the house network itself; everything else goes through the proxy. The key is a placeholder of
    // its kind (its value is the gateway's): another key of the same kind changes nothing. Its house's secrets as
    // placeholders, under what Household and the agent set (their names cannot clash: core/secrets.ts reserves those).
    // A secret's value changes only on the gateway.
    const env: Record<string, string> = {
      ...(placed.scout?.env ?? {}),
      ...Object.fromEntries(secrets.map(({ env, placeholder }) => [env, placeholder])),
      // Where root's installs of per-user tools went (Playwright's browsers, rustup's toolchains).
      ...AGENT_TOOL_ENV,
      ...agent.env({ additionalDirectories: (placed.volumes ?? []).map(volume => volumeTarget(volume.name)), ...(placed.scout ? { home: agent.home, workspace: "/work", scout: true } : {}), ...(placed.sideworker ? { home: effectivePetHome(placed, agent.home), workspace: placed.sideworker.cwd } : {}), caCertPath: PET_CA_CERT, eventsUrl: `${relay}/events`, mcpUrl: `${relay}/mcp`, instructions: placed.instructions ?? "", model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }), ...(mode === undefined ? {} : { mode }), ...(settings === undefined ? {} : { settings }) }),
      ...keyUse.env,
      ...(skillsPath ? skillLinks(agent.skillsDirectory!, roleOf(placed) === "bot") : {}),
      HTTPS_PROXY: proxy,
      https_proxy: proxy,
      NO_PROXY: host,
      no_proxy: host,
      HOUSEHOLD_PET_TOKEN: token,
    };
    const labels = { [LABEL.owner]: this.owner, [LABEL.house]: house, [LABEL.pet]: pet };
    // The disk its VM mounts now, kept by a recreation; a new VM gets one named for this instance (`diskOf`).
    const disk = current && ownerOf(current) === this.owner ? diskOf(current, house, pet) : petScopedDisk(house, pet, this.owner);
    const mounts: Mount[] = [
      ...(skillsPath ? [{ type: "bind" as const, source: skillsPath, target: GUEST_SKILLS }, { type: "bind" as const, source: BUILTIN_SKILLS, target: GUEST_BUILTIN_SKILLS, readOnly: true }] : []),
      ...(placed.scout ? [{ type: "bind" as const, source: placed.scout.homePath, target: agent.home }, { type: "bind" as const, source: `${placed.scout.homePath}/../secrets`, target: "/run/household/secrets", readOnly: true }] : [{ type: "volume" as const, source: petVolume(house, pet), target: effectivePetHome(placed, agent.home) }]),
      ...(placed.sideworker ? [{ type: "volume" as const, source: petVolume(house, placed.sideworker.parent), target: placed.sideworker.parentHome ?? agent.home }] : []),
      ...await this.volumeMounts(placed),
      { type: "bind", source: this.caCert, target: PET_CA_CERT, readOnly: true },
      { type: "disk", source: disk, target: "/var/lib/docker", size: DOCKER_DISK_SIZE },
    ];
    // Resource allocations are staged on the same VM, outside its identity.
    // Its volumes as configured, not as mounted now: a folder that goes missing or comes back recreates no VM.
    const configured = { mounts: mounts.filter(mount => !mount.target.startsWith(`${VOLUMES_ROOT}/`)), volumes: placed.volumes ?? [] };
    const identity = hash({ image: image.ref, imageId: image.id, labels, ...(placed.volumes?.length ? configured : { mounts }), gateway: { host, proxyPort, relayPort } });
    // Its secrets' variables apart: a new or changed one waits for the VM's next start (see `petChange`).
    const secretVariables = new Set(secrets.map(({ env: variable }) => variable));
    const launch = hash(Object.fromEntries(Object.entries(env).filter(([variable]) => !secretVariables.has(variable))));
    const whole = hash(env);
    const { cpus, memoryMiB } = petResources(placed);
    const spec: ContainerSpec = {
      name, image: image.ref, env, labels: { ...labels, [LABEL.identity]: identity, [LABEL.launch]: launch, [LABEL.env]: whole, ...placementLabel(placed, launch), [LABEL.disk]: disk, ...(mountedVolumes(mounts) ? { [LABEL.volumes]: mountedVolumes(mounts) } : {}) }, mounts,
      cpus, limits: { ...PET_LIMITS, memory: `${memoryMiB}M` },
      ...(placed.environment?.onStart === undefined ? {} : { environmentOnStart: placed.environment.onStart }),
      ...(placed.scout?.setup !== undefined ? { environmentSetup: placed.scout.setup } : placed.environment?.setup === undefined ? {} : { environmentSetup: placed.environment.setup }),
      ...(placed.scout?.setupNetwork?.length ? { afterSetup: () => this.scoutSetupDone?.(house, pet) ?? Promise.resolve() } : {}),
    };
    return { spec, identity, launch, env: whole };
  }

  /**
   * The bot's volumes whose folders may be mounted now: one that is gone (an unplugged disk, a folder deleted on the
   * host) or is no longer the folder that was shared (a part of its path swapped for a link) is left out, so the bot
   * still starts; it is mounted again once it is back and the bot's VM is recreated.
   */
  private async volumeMounts(placed: PlacedPet): Promise<Mount[]> {
    const mounts: Mount[] = [];
    for (const volume of placed.volumes ?? []) {
      const state = await mountable(volume.path, this.protectedDirs);
      if (state === "ok") mounts.push({ type: "bind", source: volume.path, target: volumeTarget(volume.name), readOnly: volume.access === "read" });
      else this.note("error", `bot ${placed.house}/${placed.pet}: volume ${volume.name} not mounted: ${state === "missing" ? `${volume.path} is not there` : `${volume.path} is no longer the plain folder that was shared (a link, or Household's own)`}`);
    }
    return mounts;
  }

  private async waitReady({ house, pet, agent, mode }: PlacedPet): Promise<Omit<PetStart, "house" | "pet">> {
    const exec = this.exec(house, pet);
    const deadline = Date.now() + this.readyTimeoutMs;
    for (;;) {
      const { ready, output, warning } = await agent.isReady(exec, mode);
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
 * What the guest skills setup (infra/guest-skills.ts) links, for every harness Household knows, not only the pet's
 * own: a pet that changes agent finds its skills where the new one looks. A sideworker's directory is a project, not
 * its own: no personal skills are linked there.
 */
export function skillLinks(primary: string, personal: boolean): Record<string, string> {
  const agents = [...knownAgents().values()];
  const user = [...new Set(agents.flatMap((agent) => (agent.skillsDirectory ? [agent.skillsDirectory] : [])))];
  const workspace = [...new Set(agents.flatMap((agent) => (agent.workspaceSkillsDirectory ? [`work/${agent.workspaceSkillsDirectory}`] : [])))].filter((path) => path !== PERSONAL_SKILLS);
  return {
    HOUSEHOLD_SKILLS_DIRECTORY: primary,
    HOUSEHOLD_SKILLS_LINKS: user.join(":"),
    ...(personal ? { HOUSEHOLD_WORKSPACE_SKILLS: PERSONAL_SKILLS, HOUSEHOLD_WORKSPACE_SKILLS_LINKS: workspace.join(":") } : {}),
  };
}
