import { expect, test } from "bun:test";
import { AMBIGUOUS_PLACEMENT } from "../../src/core/egress";
import { agentDirectory, BOT_ONLY_TOOLS, connectorOwner, mayUseTool, memoryOwnerIn, placementOf, PROFILES, profileOf, roleOf, SCOUT_ONLY_TOOLS, SCOUT_TOOLS, type AgentProfile, type AgentRole } from "../../src/core/agent-profile";

const scout = { definition: "meter", parent: "sibling", homePath: "/runs/s-1/home", instructions: "", network: { kind: "allowlist" as const, allow: [] } };
const sideworker = { parent: "sibling", cwd: "/home/agent/work" };

test("profileOf: each role's profile, with a helper's parent", () => {
  const table: [ReturnType<typeof roleOf>, Parameters<typeof profileOf>[0], AgentProfile][] = [
    ["bot", {}, { role: "bot", tools: { kind: "except", names: SCOUT_ONLY_TOOLS }, network: "workspace", connectors: "own", memory: "own", volumes: "own", crons: true, lifecycle: true, listedInChannel: true, attachHint: true, home: "own", internalWorkShown: false, internalFailureTold: false }],
    ["sideworker", { sideworker }, { role: "sideworker", parent: "sibling", tools: { kind: "except", names: [...BOT_ONLY_TOOLS, ...SCOUT_ONLY_TOOLS] }, network: "workspace", connectors: "parent", memory: "parent", volumes: "parent", crons: false, lifecycle: false, listedInChannel: false, attachHint: true, home: "origin", internalWorkShown: true, internalFailureTold: true }],
    ["scout", { scout }, { role: "scout", parent: "sibling", tools: { kind: "allowlist", names: SCOUT_TOOLS }, network: "own", connectors: "none", memory: "none", volumes: "none", crons: false, lifecycle: false, listedInChannel: false, attachHint: false, home: "origin", internalWorkShown: true, internalFailureTold: false }],
  ];
  for (const [role, pet, profile] of table) {
    expect(roleOf(pet)).toBe(role);
    expect(profileOf(pet)).toEqual(profile);
  }
  // A sign-in VM is no pet: its profile is only the table's.
  expect(PROFILES.utility).toEqual({ role: "utility", tools: { kind: "none" }, network: "own", connectors: "none", memory: "none", volumes: "none", crons: false, lifecycle: false, listedInChannel: false, attachHint: false, home: "none", internalWorkShown: false, internalFailureTold: false });
  // A pet's helper fields are what make it a helper, whatever else it has.
  expect(roleOf({ sideworker: undefined, scout: undefined })).toBe("bot");
});

test("the chat's predicates read from the profile as the chat's own checks of a pet's helper fields did", () => {
  type Pet = { scout?: typeof scout; sideworker?: typeof sideworker };
  // What the chat asked of a pet before it asked its profile, check by check.
  const old = (pet: Pet) => ({
    attachHint: !pet.scout, // `house bot attach` named in a terminal notice; a scout's says /stop alone
    parent: pet.sideworker?.parent ?? pet.scout?.parent,
    home: pet.sideworker || pet.scout ? "origin" as const : "own" as const, // a helper's posts go to its origin channel; a bot's to its own home
    internalWorkShown: !!(pet.sideworker || pet.scout), // a turn on internal messages alone shows live
    internalFailureTold: !!pet.sideworker, // an internal message it could not answer is told
    listedInChannel: !pet.scout && !pet.sideworker, // listed in a misdirected message's "write in a bot's own thread"
  });
  const table: [AgentRole, Pet][] = [["bot", {}], ["sideworker", { sideworker }], ["scout", { scout }]];
  for (const [role, pet] of table) {
    const { attachHint, parent, home, internalWorkShown, internalFailureTold, listedInChannel } = profileOf(pet);
    expect([role, { attachHint, parent, home, internalWorkShown, internalFailureTold, listedInChannel }]).toEqual([roleOf(pet), old(pet)]);
  }
  // A utility is in no chat: no home, nothing shown or told, never listed, no session to attach to.
  const { attachHint, parent, home, internalWorkShown, internalFailureTold, listedInChannel } = PROFILES.utility;
  expect({ attachHint, parent, home, internalWorkShown, internalFailureTold, listedInChannel }).toEqual({ attachHint: false, parent: undefined, home: "none", internalWorkShown: false, internalFailureTold: false, listedInChannel: false });
});

test("mayUseTool: all but the scout-only ones, all but the bot-only and scout-only ones, the allowlist, or none", () => {
  for (const name of ["reply", "cron_create", "scout_spawn", "anything"]) expect(mayUseTool(PROFILES.bot, name)).toBe(true);
  for (const name of SCOUT_ONLY_TOOLS) expect(mayUseTool(PROFILES.bot, name)).toBe(false);
  for (const name of [...BOT_ONLY_TOOLS, ...SCOUT_ONLY_TOOLS]) expect(mayUseTool(PROFILES.sideworker, name)).toBe(false);
  for (const name of ["reply", "memory_set", "house_send", "secret_request", "environment_setup", "workspace_resources"]) expect(mayUseTool(PROFILES.sideworker, name)).toBe(true);
  for (const name of SCOUT_TOOLS) expect(mayUseTool(PROFILES.scout, name)).toBe(true);
  for (const name of ["history", "memory_get", "house_send", "secret_request", "cron_list"]) expect(mayUseTool(PROFILES.scout, name)).toBe(false);
  expect(SCOUT_TOOLS.filter(name => BOT_ONLY_TOOLS.includes(name))).toEqual([]);
  expect(SCOUT_ONLY_TOOLS.filter(name => !SCOUT_TOOLS.includes(name))).toEqual([]);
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

test("placementOf: a role, with a helper's parent; never the ambiguous placement", () => {
  expect(placementOf(PROFILES.bot)).toBe("bot");
  expect(placementOf(PROFILES.utility)).toBe("utility");
  expect(placementOf(profileOf({ sideworker }))).toBe("sideworker/sibling");
  expect(placementOf(profileOf({ scout }))).toBe("scout/sibling");
  for (const profile of Object.values(PROFILES)) expect(placementOf(profile)).not.toBe(AMBIGUOUS_PLACEMENT);
});

/** The token published for `pet` of work, issued for `placement`, with digest `sha256`. */
const token = (pet: string, placement: string | undefined, sha256 = `digest-${pet}`, house = "work") => ({ house, pet, sha256, ...(placement === undefined ? {} : { placement }) });
/** A caller showing the token published for it. */
const showing = (published: ReturnType<typeof token>) => ({ house: published.house, pet: published.pet, placement: published.placement, generation: published.sha256 });

test("agentDirectory: a placed agent's profile for the token published for it now; nothing for anyone else", () => {
  const tokens = [token("sibling", "bot"), token("sw-one", "sideworker/sibling"), token("s-1", "scout/sibling"), token("u-1", "utility", "digest-u-1", "household-auth")];
  const directory = agentDirectory([
    { house: "work", pet: "sibling" },
    { house: "work", pet: "sw-one", sideworker },
    { house: "work", pet: "s-1", scout },
  ], [{ house: "household-auth", pet: "u-1" }], tokens);
  expect(directory.profileOfCaller(showing(tokens[0]!))).toEqual(PROFILES.bot);
  expect(directory.profileOfCaller(showing(tokens[1]!))).toEqual({ ...PROFILES.sideworker, parent: "sibling" });
  expect(directory.profileOfCaller(showing(tokens[2]!))).toEqual({ ...PROFILES.scout, parent: "sibling" });
  expect(directory.profileOfCaller(showing(tokens[3]!))).toEqual(PROFILES.utility);
  // Unplaced: another workspace's name, a pet of no workspace, a sign-in VM it was not told of, an empty directory.
  for (const caller of [token("sibling", "bot", "digest-sibling", "home"), token("ghost", "bot"), token("u-2", "utility", "x", "household-auth")]) expect(directory.profileOfCaller(showing(caller))).toBeUndefined();
  expect(agentDirectory([], [], tokens).profileOfCaller(showing(tokens[0]!))).toBeUndefined();
  // A token issued for another placement of the name, or for none: an old VM's, whatever it now is.
  for (const placement of [undefined, "sideworker/sibling", "bot/sibling", "utility", "BOT", AMBIGUOUS_PLACEMENT]) expect(directory.profileOfCaller({ ...showing(tokens[0]!), placement })).toBeUndefined();
  expect(directory.profileOfCaller({ ...showing(tokens[1]!), placement: "sideworker/other" })).toBeUndefined();
  expect(directory.profileOfCaller({ ...showing(tokens[1]!), placement: "bot" })).toBeUndefined();
  // Another issue of the name's token (revoked, its name placed alike again since), or none: nothing.
  for (const generation of [undefined, "digest-old", "digest-sw-one"]) expect(directory.profileOfCaller({ ...showing(tokens[0]!), generation })).toBeUndefined();
  // Placed, but with no token published, or one published for another placement: nothing.
  expect(agentDirectory([{ house: "work", pet: "sibling" }], [], []).profileOfCaller(showing(tokens[0]!))).toBeUndefined();
  const stale = token("sibling", "sideworker/sibling");
  expect(agentDirectory([{ house: "work", pet: "sibling" }], [], [stale]).profileOfCaller({ ...showing(stale), placement: "bot" })).toBeUndefined();
  // The identity is the pair, not a joined string.
  expect(agentDirectory([{ house: "a/b", pet: "c" }], [], [token("c", "bot", "d", "a/b")]).profileOfCaller(showing(token("b/c", "bot", "d", "a")))).toBeUndefined();
  // Placed twice (a bot configured by hand under a running sideworker's name; a utility's name taken): nothing, for either.
  const twice = agentDirectory([{ house: "work", pet: "sw-one" }, { house: "work", pet: "sw-one", sideworker }], [], [token("sw-one", "bot")]);
  for (const placement of ["bot", "sideworker/sibling", AMBIGUOUS_PLACEMENT]) expect(twice.profileOfCaller({ ...showing(token("sw-one", "bot")), placement })).toBeUndefined();
  expect(agentDirectory([{ house: "household-auth", pet: "u-1" }], [{ house: "household-auth", pet: "u-1" }], [tokens[3]!]).profileOfCaller(showing(tokens[3]!))).toBeUndefined();
});

test("memoryOwnerIn: a placed sideworker its parent's memory, anyone else its own, whatever a helper record says", () => {
  const placed = [{ house: "work", pet: "sibling" }, { house: "work", pet: "sw-one", sideworker }, { house: "work", pet: "s-1", scout }];
  expect(["sibling", "sw-one", "s-1", "ghost"].map((pet) => memoryOwnerIn(placed, "work", pet))).toEqual(["sibling", "sibling", "s-1", "ghost"]);
  // The name placed as a bot (its helper record notwithstanding): its own.
  expect(memoryOwnerIn([{ house: "work", pet: "sw-one" }], "work", "sw-one")).toBe("sw-one");
  expect(memoryOwnerIn(placed, "home", "sw-one")).toBe("sw-one");
});
