import { connectorOwner, profileOf } from "./agent-profile";

/**
 * A connection's bindings: the bots of its workspace its owner bound to it (a connection's `pets`, by name), and the one
 * rule for which of them can use it now.
 *
 * What is stored is the owner's. It changes on the owner's edit (`ownerBindings`) and on a bot's deletion (each
 * connector's `forgetBot`), never on a reload: a reload only decides who can use a connection now (`usableBots`,
 * `connectionCallers`). So a bot disabled, held back by a reload (not placed), or taken out of the config by hand keeps
 * its bindings, and uses them again once it runs. A deleted bot has none (its deletion took them). A workspace removed
 * takes its connections along (each connector's `setHouses`).
 */

/** One agent of a workspace as a reload placed it: what the rule reads of it. */
export type BindingPet = Parameters<typeof connectorOwner>[0];

/** The agents of `house` as placed now: none for a workspace not among them. */
export function workspacePets<P extends BindingPet>(houses: readonly { name: string; pets: readonly P[] }[], house: string): readonly P[] {
  return houses.find((each) => each.name === house)?.pets ?? [];
}

/**
 * The bound bots that can use a connection now: bound, placed now in its workspace (`pets`), a bot with connectors of
 * its own (no sideworker or scout), and enabled. One bound but disabled, held back or taken out is not among them, and
 * keeps its binding.
 */
export function usableBots(pets: readonly BindingPet[], bound: readonly string[]): string[] {
  return bound.filter((name) => pets.some((pet) => pet.name === name && connectorOwner(pet, pets) === name));
}

/** Every agent that can call through a connection now: its usable bots, and the sideworkers acting for one of them. */
export function connectionCallers(pets: readonly BindingPet[], bound: readonly string[]): string[] {
  return pets.filter((pet) => { const owner = connectorOwner(pet, pets); return owner !== undefined && bound.includes(owner); }).map((pet) => pet.name);
}

/**
 * Whether going from the agents placed `before` to those placed `after` takes a caller away from a connection bound to
 * `bound`: its work under way is cancelled then. A caller gained cancels nothing.
 */
export function callersLost(before: readonly BindingPet[], after: readonly BindingPet[], bound: readonly string[]): boolean {
  const now = connectionCallers(after, bound);
  return connectionCallers(before, bound).some((name) => !now.includes(name));
}

/**
 * Whether an owner may bind `pet` to a connection now: a bot of the workspace as placed (`pets`) with connectors of its
 * own, and enabled when the connector binds only enabled bots (`enabled`).
 */
export function bindable(pet: BindingPet, options: { enabled?: boolean } = {}): boolean {
  return profileOf(pet).connectors === "own" && (!options.enabled || pet.enabled !== false);
}

/**
 * An owner's choice of a connection's bots, checked: each name a bot it may bind now (`bindable`), or one bound to it
 * already (`bound`; a disabled or held-back bot's binding stays through an edit that leaves it on). The names, once
 * each; undefined when any is neither.
 */
export function ownerBindings(pets: readonly BindingPet[], requested: readonly string[], bound: readonly string[] = [], options: { enabled?: boolean } = {}): string[] | undefined {
  const allowed = (name: string) => bound.includes(name) || pets.some((pet) => pet.name === name && bindable(pet, options));
  return requested.every(allowed) ? [...new Set(requested)] : undefined;
}
