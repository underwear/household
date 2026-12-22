import { expect, test } from "bun:test";
import { bindable, callersLost, connectionCallers, ownerBindings, usableBots, workspacePets } from "../../src/core/connector-bindings";

const sideworker = { parent: "alice", cwd: "/home/agent/work" };
const pets = [{ name: "alice" }, { name: "bob" }, { name: "paused", enabled: false }, { name: "worker", sideworker }, { name: "scout", scout: { parent: "alice" } }];
const without = (...names: string[]) => pets.filter((pet) => !names.includes(pet.name));
const disabled = (...names: string[]) => pets.map((pet) => names.includes(pet.name) ? { ...pet, enabled: false } : pet);

test("usableBots: the bound bots placed now and enabled; one disabled, held back or gone is not, and no helper is", () => {
  expect(usableBots(pets, ["alice", "bob"])).toEqual(["alice", "bob"]);
  expect(usableBots(pets, ["paused"])).toEqual([]);
  expect(usableBots(without("alice"), ["alice", "bob"])).toEqual(["bob"]);
  expect(usableBots(pets, ["worker", "scout", "ghost"])).toEqual([]);
  expect(usableBots([], ["alice"])).toEqual([]);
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
