import { connectorOwner, profileOf } from "./agent-profile";

/**
 * A connection's bindings: the bots of its workspace its owner bound to it (a connection's `pets`, by name), and the one
 * rule for who can use it now (`connectionCallers`, asked through `mayUse`).
 *
 * What is stored is the owner's. It changes on the owner's edit (`ownerBindings`) and on a bot's deletion (each
 * connector's `forgetBot`), never on a reload: a reload only changes who can use a connection now. So a bot disabled,
 * held back by a reload (not placed), or taken out of the config by hand keeps its bindings, and uses them again once
 * it runs. A deleted bot has none (its deletion took them, and dropped it from the sign-ins under way). A workspace
 * removed takes its connections along (each connector's `setHouses`).
 *
 * A sign-in or pairing under way binds the bots the owner chose as they were then (`chosenIncarnations`): when it
 * finishes, a bot under the name that is no longer that one (deleted, made again) is not bound (`stillChosen`).
 */

/**
 * A bot bound to a connection as Household keeps it (`connector_bindings.pets`, p4-design.md §3.2): its name and the
 * incarnation it had when the owner chose it (or when Household took the choice in). Only that incarnation of the name
 * is bound: a bot deleted and made again under it never inherits.
 */
export interface BoundPet { name: string; incarnation: string }

/**
 * The names bound to a connection that are still the bot chosen (`stillChosen`'s rule for stored bindings): each whose
 * live incarnation now (`live`) is the one it was bound as. A name with none, or another, is bound to no one.
 */
export function liveBots(pets: readonly BoundPet[], live: (name: string) => string | undefined): string[] {
  return [...new Set(pets.filter((pet) => live(pet.name) === pet.incarnation).map((pet) => pet.name))];
}

/** One agent of a workspace as a reload placed it: what the rule reads of it. */
export type BindingPet = Parameters<typeof connectorOwner>[0];

/** The agents of `house` as placed now: none for a workspace not among them. */
export function workspacePets<P extends BindingPet>(houses: readonly { name: string; pets: readonly P[] }[], house: string): readonly P[] {
  return houses.find((each) => each.name === house)?.pets ?? [];
}

/**
 * The one rule: every agent that can use a connection bound to `bound` now, of its workspace's agents as placed now
 * (`pets`): a bound bot placed and enabled with connectors of its own, and the sideworkers of one. Never a scout; never
 * a bot bound but disabled, held back or taken out (it keeps its binding, unused).
 */
export function connectionCallers(pets: readonly BindingPet[], bound: readonly string[]): string[] {
  return pets.filter((pet) => { const owner = connectorOwner(pet, pets); return owner !== undefined && bound.includes(owner); }).map((pet) => pet.name);
}

/** Whether `caller`, an agent of the workspace placed as `pets`, may use a connection bound to `bound` now. */
export function mayUse(pets: readonly BindingPet[], bound: readonly string[], caller: string): boolean {
  return connectionCallers(pets, bound).includes(caller);
}

/**
 * Whether `caller` may use connectors at all now (a connection bound to it, or to its parent bot, would be its): what
 * its connector tools are offered on.
 */
export function mayUseConnectors(pets: readonly BindingPet[], caller: string): boolean {
  const pet = pets.find((each) => each.name === caller);
  return pet !== undefined && connectorOwner(pet, pets) !== undefined;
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
 * Whether an owner may bind `pet` to a connection now: a bot of the workspace as placed with connectors of its own, and
 * enabled when the connector binds only enabled bots (`enabled`).
 */
export function bindable(pet: BindingPet, options: { enabled?: boolean } = {}): boolean {
  return profileOf(pet).connectors === "own" && (!options.enabled || pet.enabled !== false);
}

/**
 * An owner's choice of a connection's bots, checked: each name a bot it may bind now (`bindable`), or one bound to it
 * already (`bound`; a disabled or held-back bot's binding stays through an edit, a reconnect or a pairing again that
 * leaves it on). The names, once each; undefined when any is neither.
 */
export function ownerBindings(pets: readonly BindingPet[], requested: readonly string[], bound: readonly string[] = [], options: { enabled?: boolean } = {}): string[] | undefined {
  const allowed = (name: string) => bound.includes(name) || pets.some((pet) => pet.name === name && bindable(pet, options));
  return requested.every(allowed) ? [...new Set(requested)] : undefined;
}

/** The bots an owner chose for a sign-in under way, by name, with the incarnation each had then (`of`; none, none). */
export function chosenIncarnations(names: readonly string[], of: (name: string) => string | undefined): ReadonlyMap<string, string | undefined> {
  return new Map(names.map((name) => [name, of(name)]));
}

/**
 * The names of a sign-in under way still to be bound as it finishes: each chosen (`chosen`) and still the same bot,
 * its incarnation now (`of`) the one it had then. A bot deleted meanwhile, or made again under its name, is not.
 */
export function stillChosen(names: readonly string[], chosen: ReadonlyMap<string, string | undefined>, of: (name: string) => string | undefined): string[] {
  return names.filter((name) => chosen.has(name) && chosen.get(name) === of(name));
}
