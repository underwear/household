import { roleOf } from "./agent-profile";
import { z } from "zod";
import { HouseholdError } from "./errors";

export const DEFAULT_PET_CPUS = 2;
export const DEFAULT_PET_MEMORY_MIB = 1024;
// A sane bound for any machine; the host a pet runs on bounds it further (`beyondHost`).
export const petCpuSchema = z.number().int().min(1).max(1024);
export const petMemorySchema = z.number().int().min(512).multipleOf(128); // RAM_STEP_MIB
export interface PetResources { cpus: number; memoryMiB: number }
export function petResources(pet: { cpus?: number | null; memoryMiB?: number | null }): PetResources {
  return { cpus: pet.cpus ?? DEFAULT_PET_CPUS, memoryMiB: pet.memoryMiB ?? DEFAULT_PET_MEMORY_MIB };
}

/** The machine Household runs on: its CPUs and memory, what every pet's VM shares. */
export interface HostCapacity { cpus: number; memoryMiB: number }

/** «2 GiB», «1.5 GiB», «0.5 GiB»: mebibytes in GiB, without trailing zeros. */
export const gib = (mebibytes: number) => `${Number((mebibytes / 1024).toFixed(3))} GiB`;

/** What RAM is counted in: the config takes any multiple of it (`petMemorySchema`, `workspaceResourcesSchema`). */
export const RAM_STEP_MIB = 128;
/** The most RAM a VM or workspace may be given on `host`, in whole steps (3786 MiB → 3712 MiB, «3.625 GiB»). */
export const hostRamMiB = (host: HostCapacity) => Math.floor(host.memoryMiB / RAM_STEP_MIB) * RAM_STEP_MIB;

/** What a pet is given beyond its host, a line per resource; none when its VM fits on the host. */
export function beyondHost({ cpus, memoryMiB }: PetResources, host: HostCapacity): string[] {
  return [
    ...(cpus > host.cpus ? [`${cpus} vCPU, more than this host's ${host.cpus}`] : []),
    ...(memoryMiB > host.memoryMiB ? [`${gib(memoryMiB)} of RAM, more than this host's ${gib(host.memoryMiB)}`] : []),
  ];
}

/** Past this share of the host, an allocation crowds it: a warning, never a refusal. */
export const CROWDED_SHARE = 0.8;
export const crowds = (amount: number, capacity: number) => amount > capacity * CROWDED_SHARE;

/** A pet as the totals count it: its house and name, whether it is enabled, what it is given (unset: the defaults). */
export interface CountedPet { house: string; name: string; enabled?: boolean; cpus?: number | null; memoryMiB?: number | null }

/**
 * What the enabled pets of every house are given together; `editing` (a pet being added or changed) counts at its
 * new values in place of what it has now. A disabled pet takes nothing: its VM is stopped.
 */
export function allocatedTotal(pets: CountedPet[], editing?: CountedPet): PetResources {
  const others = editing ? pets.filter((pet) => pet.house !== editing.house || pet.name !== editing.name) : pets;
  return [...others, ...(editing ? [editing] : [])]
    .filter((pet) => pet.enabled !== false)
    .map(petResources)
    .reduce((sum, each) => ({ cpus: sum.cpus + each.cpus, memoryMiB: sum.memoryMiB + each.memoryMiB }), { cpus: 0, memoryMiB: 0 });
}


export const workspaceResourcesSchema = z.strictObject({ cpus: petCpuSchema, memoryMiB: petMemorySchema });
/** A size a bot asked for (a sideworker's, a scout's), checked: a `HouseholdError` naming what is wrong, else the size. */
export function requestedResources(input: unknown): PetResources {
  const parsed = workspaceResourcesSchema.safeParse(input);
  if (!parsed.success) throw new HouseholdError(z.prettifyError(parsed.error));
  return parsed.data;
}
export const DEFAULT_WORKSPACE_RESOURCES: PetResources = { cpus: 8, memoryMiB: 8192 };
export interface ResourceAllocation extends PetResources { name: string; kind: "pet" | "scout" | "sideworker"; state?: string; resident?: PetResources }
export interface WorkspaceBudget {
  total: PetResources; reserved: PetResources; helpers: PetResources; available: PetResources;
  allocations: ResourceAllocation[];
  /** What its enabled bots take (`enabledTake`): a budget below it pauses the workspace, and a save of one is refused. */
  enabled: PetResources;
  /**
   * The least budget a save takes now (`liveTake`): its enabled bots and the sideworkers and scouts running. What the
   * admin's capacity dialog and `house workspace budget` are held to, by the server's one rule (`ConfigStore`).
   */
  floor: PetResources;
}
const sumResources = (items: PetResources[]): PetResources => items.reduce((sum, item) => ({ cpus: sum.cpus + item.cpus, memoryMiB: sum.memoryMiB + item.memoryMiB }), { cpus: 0, memoryMiB: 0 });
/** Reservations survive sleep and pause; only deleting/resizing a configured pet releases them. */
export function workspaceBudget(house: BudgetedHouse, helpers: ResourceAllocation[] = []): WorkspaceBudget {
  const allocations = new Map<string, ResourceAllocation>();
  for (const pet of house.pets.filter(p => roleOf(p) === "bot")) allocations.set(pet.name, { name: pet.name, kind: "pet", ...petResources(pet) });
  for (const item of helpers) {
    const before = allocations.get(item.name);
    allocations.set(item.name, before ? { ...before, ...item, kind: before.kind === "pet" && item.kind !== "pet" ? item.kind : before.kind,
      cpus: Math.max(before.cpus, item.cpus), memoryMiB: Math.max(before.memoryMiB, item.memoryMiB),
      ...(before.kind === "pet" && item.state === "resident" && (item.cpus > before.cpus || item.memoryMiB > before.memoryMiB) ? { state: "resize pending" } : {}) } : item);
  }
  const pets = [...allocations.values()].filter(a => a.kind === "pet");
  const workers = [...allocations.values()].filter(a => a.kind !== "pet");
  const reserved = sumResources(pets), used = sumResources(workers);
  // Existing YAML without a budget remains loadable, including large pet reservations.
  const total = house.resources ?? { cpus: Math.max(DEFAULT_WORKSPACE_RESOURCES.cpus, reserved.cpus), memoryMiB: Math.max(DEFAULT_WORKSPACE_RESOURCES.memoryMiB, reserved.memoryMiB) };
  return { total, reserved, helpers: used, available: { cpus: Math.max(0, total.cpus - reserved.cpus - used.cpus), memoryMiB: Math.max(0, total.memoryMiB - reserved.memoryMiB - used.memoryMiB) }, allocations: [...pets, ...workers], enabled: enabledTake(house), floor: liveTake(house, helpers) };
}
/** Refused when `requested` does not fit what is free; `owner`: said to the owner (the admin, `house`), not to a bot. */
export function assertWorkspaceCapacity(house: Parameters<typeof workspaceBudget>[0], helpers: ResourceAllocation[], requested: PetResources, owner = false): void {
  workspaceResourcesSchema.parse(requested);
  const budget = workspaceBudget(house, helpers);
  if (requested.cpus > budget.available.cpus || requested.memoryMiB > budget.available.memoryMiB)
    throw new HouseholdError(`Workspace resource budget exceeded: requested ${requested.cpus} vCPU / ${gib(requested.memoryMiB)}; available ${budget.available.cpus} vCPU / ${gib(budget.available.memoryMiB)}. Choose a smaller VM or close a sideworker or scout; ${owner ? "the workspace's Resources page shows what holds it" : "use workspace_resources for allocations"}.`);
}

/** A workspace as its budget is weighed: its own budget, if set, and its bots (a disabled one too: it keeps its reservation). */
export interface BudgetedHouse {
  resources?: PetResources;
  pets: { name: string; enabled?: boolean; cpus?: number | null; memoryMiB?: number | null; sideworker?: unknown; scout?: unknown }[];
}

/** A resource a workspace's enabled bots take past its budget: how much they take, and its budget of it. */
export interface BudgetExcess { resource: "cpus" | "memoryMiB"; taken: number; total: number }

/**
 * What a workspace's enabled bots take past its budget, from its config alone: each at the size its config gives it,
 * against the budget its config sets. A disabled bot takes nothing (it has no VM). Nothing of the runtime counts: not
 * the sideworkers and scouts running (each is admitted at its spawn against what is free), not the VMs running now.
 * One rule for both sides: a save that would go past it is refused (`ConfigStore`), and a config that does (typed in
 * by hand) pauses its workspace.
 */
export function budgetExcess(house: BudgetedHouse): BudgetExcess[] {
  return excess(enabledTake(house), workspaceBudget(house).total);
}

/** What a workspace's enabled bots take together, each at the size its config gives it (`budgetExcess`'s count). */
export function enabledTake(house: BudgetedHouse): PetResources {
  return sumResources(house.pets.filter((pet) => roleOf(pet) === "bot" && pet.enabled !== false).map(petResources));
}

/** What of `taken` goes past `total`, a line per resource. */
const excess = (taken: PetResources, total: PetResources): BudgetExcess[] =>
  (["cpus", "memoryMiB"] as const).flatMap((resource) => (taken[resource] > total[resource] ? [{ resource, taken: taken[resource], total: total[resource] }] : []));

/**
 * `budgetExcess` with the sideworkers and scouts running now (`helpers`: those not being closed or cleaned up, each
 * counted once by name, at its largest) added to the enabled bots. Stricter than the pause rule, for saving only: an
 * edit it accepts never pauses its workspace, and never takes what running helpers hold.
 */
export function liveBudgetExcess(house: BudgetedHouse, helpers: ResourceAllocation[]): BudgetExcess[] {
  return excess(liveTake(house, helpers), workspaceBudget(house).total);
}

/** `enabledTake` with the sideworkers and scouts running now (`liveBudgetExcess`'s count). */
export function liveTake(house: BudgetedHouse, helpers: ResourceAllocation[]): PetResources {
  const items = new Map<string, PetResources>();
  for (const pet of house.pets.filter((each) => roleOf(each) === "bot" && each.enabled !== false)) items.set(pet.name, petResources(pet));
  for (const item of helpers.filter((each) => each.kind !== "pet" && each.state !== "closing" && each.state !== "cleanup")) {
    const before = items.get(item.name);
    items.set(item.name, before ? { cpus: Math.max(before.cpus, item.cpus), memoryMiB: Math.max(before.memoryMiB, item.memoryMiB) } : { cpus: item.cpus, memoryMiB: item.memoryMiB });
  }
  return sumResources([...items.values()]);
}

/** `budgetExcess` in the owner's words, one line per resource. */
export const budgetProblems = (house: BudgetedHouse): string[] =>
  budgetExcess(house).map(({ resource, taken, total }) => {
    const amount = resource === "cpus" ? `${taken} vCPU, more than its budget of ${total} vCPU` : `${gib(taken)} of RAM, more than its budget of ${gib(total)}`;
    return `its enabled bots take ${amount}: make a bot smaller, turn one off or remove it, or raise the workspace's budget`;
  });
