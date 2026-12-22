import { expect, test } from "bun:test";
import { bindable, callersLost, chosenIncarnations, connectionCallers, mayUse, mayUseConnectors, ownerBindings, stillChosen, workspacePets } from "../../src/core/connector-bindings";

const sideworker = { parent: "alice", cwd: "/home/agent/work" };
const pets = [{ name: "alice" }, { name: "bob" }, { name: "paused", enabled: false }, { name: "worker", sideworker }, { name: "scout", scout: { parent: "alice" } }];
const without = (...names: string[]) => pets.filter((pet) => !names.includes(pet.name));
const disabled = (...names: string[]) => pets.map((pet) => names.includes(pet.name) ? { ...pet, enabled: false } : pet);

test("mayUse: the bound bots placed now and enabled, and their sideworkers; one disabled, held back or gone is not, nor a scout", () => {
  expect(mayUse(pets, ["alice"], "alice")).toBe(true);
  expect(mayUse(pets, ["alice"], "worker")).toBe(true);
  expect(mayUse(pets, ["alice"], "bob")).toBe(false);
  expect(mayUse(pets, ["alice"], "scout")).toBe(false);
  expect(mayUse(pets, ["paused"], "paused")).toBe(false);
  expect(mayUse(disabled("alice"), ["alice"], "worker")).toBe(false);
  expect(mayUse(without("alice"), ["alice"], "alice")).toBe(false);
  expect(mayUse(pets, ["worker", "scout"], "worker")).toBe(false);
  expect(mayUse([], ["alice"], "alice")).toBe(false);
});

test("mayUseConnectors: a bot placed and enabled, or a sideworker of one; never a scout, a disabled one or one not placed", () => {
  expect(["alice", "worker", "bob", "paused", "scout", "ghost"].filter((name) => mayUseConnectors(pets, name))).toEqual(["alice", "worker", "bob"]);
  expect(mayUseConnectors(disabled("alice"), "worker")).toBe(false);
});

test("connectionCallers: the usable bots and the sideworkers of one, never a scout", () => {
  expect(connectionCallers(pets, ["alice"])).toEqual(["alice", "worker"]);
  expect(connectionCallers(pets, ["bob", "paused"])).toEqual(["bob"]);
  expect(connectionCallers(disabled("alice"), ["alice"])).toEqual([]);
  expect(connectionCallers(pets, ["worker", "scout"])).toEqual([]);
});

test("callersLost: a caller disabled, held back or gone is lost; one gained is not; nothing changed loses nothing", () => {
  expect(callersLost(pets, pets, ["alice"])).toBe(false);
  expect(callersLost(pets, disabled("alice"), ["alice"])).toBe(true);
  expect(callersLost(pets, without("worker"), ["alice"])).toBe(true); // its sideworker closed
  expect(callersLost(pets, without("bob"), ["alice"])).toBe(false); // not one of its callers
  expect(callersLost(disabled("alice"), pets, ["alice"])).toBe(false);
  expect(callersLost([], pets, ["alice"])).toBe(false);
  expect(callersLost(pets, [], ["alice"])).toBe(true); // its workspace gone
});

test("bindable: a bot with connectors of its own, enabled when the connector asks for it", () => {
  expect(bindable({ name: "alice" })).toBe(true);
  expect(bindable({ name: "paused", enabled: false })).toBe(true);
  expect(bindable({ name: "paused", enabled: false }, { enabled: true })).toBe(false);
  expect(bindable({ name: "worker", sideworker })).toBe(false);
  expect(bindable({ name: "scout", scout: { parent: "alice" } })).toBe(false);
});

test("ownerBindings: names it may bind now or bound already, once each; anything else refuses the whole choice", () => {
  expect(ownerBindings(pets, ["alice", "bob", "alice"])).toEqual(["alice", "bob"]);
  expect(ownerBindings(pets, ["paused"])).toEqual(["paused"]);
  expect(ownerBindings(pets, ["paused"], [], { enabled: true })).toBeUndefined();
  // Bound already: kept through the owner's edit though disabled, or not placed now.
  expect(ownerBindings(pets, ["paused", "bob"], ["paused"], { enabled: true })).toEqual(["paused", "bob"]);
  expect(ownerBindings(without("alice"), ["alice"], ["alice"])).toEqual(["alice"]);
  expect(ownerBindings(without("alice"), ["alice"])).toBeUndefined();
  for (const name of ["worker", "scout", "ghost"]) expect(ownerBindings(pets, ["alice", name])).toBeUndefined();
  expect(ownerBindings(pets, [])).toEqual([]);
});

test("workspacePets: a workspace's agents as placed, none for one not among them", () => {
  const houses = [{ name: "home", pets }, { name: "work", pets: [{ name: "carol" }] }];
  expect(workspacePets(houses, "work")).toEqual([{ name: "carol" }]);
  expect(workspacePets(houses, "gone")).toEqual([]);
});

test("chosenIncarnations and stillChosen: a sign-in under way binds only the bots chosen, still the same ones", () => {
  const live = new Map([["alice", "a-1"], ["bob", "b-1"]]);
  const chosen = chosenIncarnations(["alice", "bob", "carol"], (name) => live.get(name));
  expect(stillChosen(["alice", "bob", "carol"], chosen, (name) => live.get(name))).toEqual(["alice", "bob", "carol"]);
  // alice deleted (no live incarnation), bob made again under his name, carol now made: none of them is the one chosen.
  const after = new Map([["bob", "b-2"], ["carol", "c-1"]]);
  expect(stillChosen(["alice", "bob", "carol"], chosen, (name) => after.get(name))).toEqual([]);
  // A name never chosen is never bound.
  expect(stillChosen(["dave"], chosen, () => undefined)).toEqual([]);
});
