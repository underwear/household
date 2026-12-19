import { expect, test } from "bun:test";
import { BOT_ONLY_TOOLS, connectorOwner, mayUseTool, PROFILES, profileOf, roleOf, SCOUT_TOOLS, type AgentProfile } from "../../src/core/agent-profile";

const scout = { definition: "meter", parent: "sibling", homePath: "/runs/s-1/home", instructions: "", network: { kind: "allowlist" as const, allow: [] } };
const sideworker = { parent: "sibling", cwd: "/home/agent/work" };

test("profileOf: each role's profile, with a helper's parent", () => {
  const table: [ReturnType<typeof roleOf>, Parameters<typeof profileOf>[0], AgentProfile][] = [
    ["bot", {}, { role: "bot", tools: { kind: "all" }, network: "workspace", connectors: "own", memory: "own", volumes: "own", crons: true, lifecycle: true, listedInChannel: true, attachHint: true }],
    ["sideworker", { sideworker }, { role: "sideworker", parent: "sibling", tools: { kind: "except", names: BOT_ONLY_TOOLS }, network: "workspace", connectors: "parent", memory: "parent", volumes: "parent", crons: false, lifecycle: false, listedInChannel: false, attachHint: true }],
    ["scout", { scout }, { role: "scout", parent: "sibling", tools: { kind: "allowlist", names: SCOUT_TOOLS }, network: "own", connectors: "none", memory: "none", volumes: "none", crons: false, lifecycle: false, listedInChannel: false, attachHint: false }],
  ];
  for (const [role, pet, profile] of table) {
    expect(roleOf(pet)).toBe(role);
    expect(profileOf(pet)).toEqual(profile);
  }
  // A sign-in VM is no pet: its profile is only the table's.
  expect(PROFILES.utility).toEqual({ role: "utility", tools: { kind: "none" }, network: "own", connectors: "none", memory: "none", volumes: "none", crons: false, lifecycle: false, listedInChannel: false, attachHint: false });
  // A pet's helper fields are what make it a helper, whatever else it has.
  expect(roleOf({ sideworker: undefined, scout: undefined })).toBe("bot");
});

test("mayUseTool: all, all but the bot-only ones, the allowlist, or none", () => {
  for (const name of ["reply", "cron_create", "scout_spawn", "anything"]) expect(mayUseTool(PROFILES.bot, name)).toBe(true);
  for (const name of BOT_ONLY_TOOLS) expect(mayUseTool(PROFILES.sideworker, name)).toBe(false);
  for (const name of ["reply", "memory_set", "house_send", "secret_request", "environment_setup", "workspace_resources"]) expect(mayUseTool(PROFILES.sideworker, name)).toBe(true);
  for (const name of SCOUT_TOOLS) expect(mayUseTool(PROFILES.scout, name)).toBe(true);
  for (const name of ["history", "memory_get", "house_send", "secret_request", "cron_list"]) expect(mayUseTool(PROFILES.scout, name)).toBe(false);
  expect(SCOUT_TOOLS.filter(name => BOT_ONLY_TOOLS.includes(name))).toEqual([]);
  for (const name of ["reply", "history", "cron_create"]) expect(mayUseTool(PROFILES.utility, name)).toBe(false);
});

test("connectorOwner: a bot itself, a sideworker its enabled parent bot, a scout or a disabled one none", () => {
  const pets = [{ name: "sibling" }, { name: "paused", enabled: false }, { name: "w1", sideworker }, { name: "w2", sideworker: { ...sideworker, parent: "paused" } }, { name: "s-1", scout }, { name: "w3", sideworker: { ...sideworker, parent: "w1" } }];
  const owner = (name: string) => connectorOwner(pets.find(pet => pet.name === name)!, pets);
  expect(owner("sibling")).toBe("sibling");
  expect(owner("paused")).toBeUndefined();
  expect(owner("w1")).toBe("sibling");
  expect(owner("w2")).toBeUndefined(); // its parent is paused
  expect(owner("w3")).toBeUndefined(); // its "parent" is no bot
  expect(owner("s-1")).toBeUndefined();
  expect(connectorOwner({ name: "w4", sideworker: { ...sideworker, parent: "gone" } }, pets)).toBeUndefined();
});
