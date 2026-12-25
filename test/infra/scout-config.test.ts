import { knownChannelKinds } from "../../src/app/kinds";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { ConfigStore, capabilityDefinitionInput } from "../../src/infra/config-store";
import type { CapabilityDefinition } from "../../src/core/scouts";
import { configSchemas, parseHousehold, scoutDefinitionSchema } from "../../src/infra/config-schema";

/** A capability as the config store checks it (with no harness's reserved names: none matter here). */
const capabilityDefinitionSchema = configSchemas([]).capabilityDefinition;
import { houseSecrets, scoutSecrets } from "../../src/core/secrets";
import { capabilityKind, routineBlocker, scoutInstallHosts, scoutsBlock, scoutKeys, scoutLimits, scoutNetwork, scoutProblems } from "../../src/core/scouts";
import { workspaceProblems } from "../../src/core/workspace-problems";
import { tempDir } from "../helpers";

const definition = (extra = {}) => scoutDefinitionSchema.parse({ name: "breaker", description: "Diagnose incidents", ...extra });
const capability = (extra = {}) => capabilityDefinitionSchema.parse({ name: "heroku", install: "echo", network: { any: false, allow: ["api.heroku.com"] }, ...extra });
const secret = (extra = {}) => ({ value: "synthetic", hosts: ["api.example.com"], env: "TOKEN", houses: ["work"], onlyForCapabilities: ["heroku"], ...extra });
const config = (scouts: unknown[] = [], secrets = {}, capabilities: CapabilityDefinition[] = []) => ({ secrets, houses: { work: { network: { allow: [] }, scouts, capabilities: capabilities.map(capabilityDefinitionInput) } } });

test("scout and capability defaults and validation", () => {
  expect(definition()).toEqual({ name: "breaker", description: "Diagnose incidents", instructions: "", capabilities: [] });
  expect(capabilityDefinitionSchema.parse({ name: "media" })).toEqual({ name: "media", description: "", install: "", network: { any: true, allow: [] }, keys: [] });
  expect(scoutLimits({})).toEqual({ cpus: 2, memoryMiB: 2048 });
  expect(() => definition({ capabilities: ["a", "a"] })).toThrow();
  expect(() => capability({ keys: [{ secret: "token", via: "vm", env: "HOME" }] })).toThrow(); // reserved variable
  expect(() => capability({ network: { any: false, allow: [] } })).toThrow("at least one host");
  expect(() => parseHousehold(config([definition(), definition()]), "test", knownChannelKinds(), configSchemas([]))).toThrow("unique");
  // What keeps a workspace from applying is its workspace's (paused, an edit refused), not the config's.
  const missing = parseHousehold(config([definition({ capabilities: ["missing"] })]), "test", knownChannelKinds(), configSchemas([]));
  expect(workspaceProblems(missing.houses, knownChannelKinds()).map(({ issue, reason }) => [issue.message, reason])).toEqual([["scout 'work/breaker': unknown capability 'missing'", "scout blueprint 1's capability 1 is none this workspace has"]]);
});

test("a scout's network: open unless a capability limits it, then only their hosts and the workspace's", () => {
  const browser = capabilityDefinitionSchema.parse({ name: "browser" });
  const heroku = capability();
  const datadog = capability({ name: "datadog", network: { any: false, allow: ["api.datadoghq.eu"] } });
  expect(capabilityKind(browser)).toBe("tool");
  expect(capabilityKind(heroku)).toBe("access");
  expect(scoutNetwork({ capabilities: ["browser"] }, [browser, heroku])).toEqual({ open: true, allow: [], limitedBy: [] });
  expect(scoutNetwork({ capabilities: ["browser", "heroku", "datadog"], workspace: { repo: "https://github.com/acme/ops.git" } }, [browser, heroku, datadog]))
    .toEqual({ open: false, allow: [{ host: "api.heroku.com", port: 443 }, { host: "api.datadoghq.eu", port: 443 }, { host: "github.com", port: 443 }], limitedBy: ["heroku", "datadog"] });
});

test("a scout's install hosts: open only where its network is limited, public addresses only, none it reaches anyway", () => {
  const browser = capabilityDefinitionSchema.parse({ name: "browser", installHosts: ["deb.debian.org:80", "deb.debian.org", "registry.npmjs.org"] });
  const naturgy = capability({ name: "naturgy", network: { any: false, allow: ["omega.naturgy.es", "registry.npmjs.org"] } });
  expect(browser.installHosts).toEqual([{ host: "deb.debian.org", port: 80 }, { host: "deb.debian.org", port: 443 }, { host: "registry.npmjs.org", port: 443 }]);
  expect(capabilityDefinitionSchema.parse({ name: "media" }).installHosts).toBeUndefined();
  // On the open internet it reaches them anyway: nothing to open.
  expect(scoutInstallHosts({ capabilities: ["browser"] }, [browser, naturgy])).toEqual([]);
  // Limited by its own setup: the browser's install hosts, but not one its network has already.
  expect(scoutInstallHosts({ capabilities: ["browser", "naturgy"] }, [browser, naturgy])).toEqual([
    { host: "deb.debian.org", port: 80, reach: "public" },
    { host: "deb.debian.org", port: 443, reach: "public" },
  ]);
  expect(capabilityDefinitionInput(browser).installHosts).toEqual(["deb.debian.org:80", "deb.debian.org", "registry.npmjs.org"]);
  // Exact hosts only, as the admin and bots' drafts take them.
  for (const wild of ["*.debian.org", "*", "*:*"]) expect(() => capabilityDefinitionSchema.parse({ name: "browser", installHosts: [wild] })).toThrow("without wildcards");
  // One its network covers already, by a wildcard too, is not opened twice.
  const debian = capability({ name: "debian", network: { any: false, allow: ["*.debian.org", "deb.debian.org:80"] } });
  expect(scoutInstallHosts({ capabilities: ["browser", "debian"] }, [browser, debian])).toEqual([{ host: "registry.npmjs.org", port: 443, reach: "public" }]);
  expect("installHosts" in capabilityDefinitionInput(naturgy)).toBe(false);
});

test("two capabilities putting a key in one variable cannot make one scout", () => {
  const roteo = capability({ name: "datadog-roteo", keys: [{ secret: "dd-roteo", via: "vm", env: "DD_API_KEY" }] });
  const taxbuddy = capability({ name: "datadog-taxbuddy", keys: [{ secret: "dd-taxbuddy", via: "vm", env: "DD_API_KEY" }] });
  expect(scoutProblems({ capabilities: ["datadog-roteo", "datadog-taxbuddy"] }, [roteo, taxbuddy], () => undefined)).toEqual(["DD_API_KEY is in both datadog-roteo and datadog-taxbuddy"]);
  expect(scoutProblems({ capabilities: ["datadog-roteo"] }, [roteo, taxbuddy], () => undefined)).toEqual([]);
});

test("capability keys never appear in pet placements; a scout gets only its capabilities' gateway keys", () => {
  const heroku = capability({ keys: [{ secret: "scout-token", via: "gateway" }, { secret: "vm-token", via: "vm", env: "VM_TOKEN" }] });
  const household = parseHousehold(config([definition({ capabilities: ["heroku"] })], {
    "scout-token": secret(), "vm-token": secret({ env: "VM_TOKEN" }),
    "house-token": secret({ onlyForCapabilities: undefined, env: "HOUSE_TOKEN" }),
    "other-token": secret({ onlyForCapabilities: ["other"], env: "OTHER_TOKEN" }),
  }, [heroku]), "test", knownChannelKinds(), configSchemas([]));
  const keys = scoutKeys(household.houses[0]!.scouts![0]!, household.houses[0]!.capabilities!);
  expect(houseSecrets(household.houses[0]!.secrets ?? []).map(item => item.name)).toEqual(["house-token"]);
  expect(scoutSecrets(household.houses[0]!.secrets ?? [], keys).map(item => item.name)).toEqual(["scout-token"]);
  expect(scoutSecrets([], keys)).toEqual([]);
  expect(JSON.stringify(scoutSecrets(household.houses[0]!.secrets ?? [], keys))).not.toContain("synthetic");
});

test("a capability cannot take a house secret or another capability's", () => {
  const heroku = capability({ keys: [{ secret: "token", via: "gateway" }] });
  for (const fields of [{ onlyForCapabilities: undefined }, { onlyForCapabilities: ["other"] }]) {
    expect(workspaceProblems(parseHousehold(config([], { token: secret(fields) }, [heroku]), "test", knownChannelKinds(), configSchemas([])).houses, knownChannelKinds()).map(({ issue }) => issue.message)).toEqual(["capability 'work/heroku' key 'token' must be a secret restricted to this capability and workspace"]);
  }
  expect(parseHousehold(config([], { token: secret({ houses: undefined }) }), "test", knownChannelKinds(), configSchemas([])).houses[0]!.secrets).toHaveLength(1);
});

test("earlier scouts load as blueprints (their own keys, setup, agent and call dropped); a v1 scout-only secret stays restricted", () => {
  const household = parseHousehold({
    secrets: { old: { value: "synthetic", hosts: ["api.example.com"], env: "OLD", houses: ["work"], onlyForScouts: ["breaker"] } },
    houses: { work: { network: { allow: [] }, scouts: [{ name: "breaker", agent: "a", key: "k", description: "x", setup: "echo", network: { open: true } }] } },
  }, "test", knownChannelKinds(), configSchemas([]));
  expect(household.houses[0]!.scouts).toEqual([{ name: "breaker", description: "x", instructions: "", capabilities: [] }]); // kept in place: edits address scouts by index
  expect(household.houses[0]!.secrets![0]!.onlyForCapabilities).toEqual([]);
  expect(houseSecrets(household.houses[0]!.secrets ?? [])).toEqual([]); // never the pets'
});

test("config CRUD: capabilities keep scripts; a used capability and its keys stay protected", async () => {
  const store = new ConfigStore(join(tempDir(), "config.yaml"), knownChannelKinds, []);
  await store.createHouse("work");
  await store.addKey("claude", { provider: "anthropic", value: "synthetic" });
  await store.addSecret("work", "token", secret());
  const heroku = capability({ install: "\n  echo hi  \n", network: { any: false, allow: ["api.example.com:8443"] }, keys: [{ secret: "token", via: "gateway" }] });
  await store.addCapability("work", heroku);
  expect((await store.load()).houses[0]!.capabilities![0]).toEqual(heroku);
  await expect(store.addCapability("work", heroku)).rejects.toThrow("already exists");
  const scout = definition({ instructions: "\n Keep this. \n", capabilities: ["heroku"] });
  await store.addScout("work", scout);
  expect((await store.load()).houses[0]!.scouts![0]).toEqual(scout);
  await store.setScoutAgent("work", { agent: "claude-code-tmux", key: "claude" });
  await expect(store.removeKey("claude")).rejects.toThrow("in use"); // the scouts' agent runs on it
  await expect(store.removeSecret("work", "token")).rejects.toThrow("in use");
  await expect(store.updateSecret("work", "token", { onlyForCapabilities: null })).rejects.toThrow("restricted");
  await expect(store.removeCapability("work", "heroku")).rejects.toThrow("used by breaker");
  await store.removeScout("work", "breaker");
  await store.updateCapability("work", "heroku", { ...heroku, keys: [] });
  await store.removeCapability("work", "heroku");
  const result = await store.load();
  expect(result.houses[0]!.secrets![0]!.onlyForCapabilities).toEqual(["heroku"]); // removing it never widens its keys
  expect(houseSecrets(result.houses[0]!.secrets ?? [])).toEqual([]);
});

test("turning scouts on gives a house the General scout, made of the open tools", async () => {
  const path = join(await tempDir(), "household.yaml");
  await Bun.write(path, "houses:\n  work:\n    network: { allow: [] }\n    pets: {}\n    channels: []\n");
  const store = new ConfigStore(path, knownChannelKinds, []);
  const house = (await store.setHouseFeatures("work", { features: { scouts: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } })).houses[0]!;
  expect(house.scouts).toEqual([expect.objectContaining({ name: "general", title: "General", capabilities: ["browser", "media", "dev"] })]);
  expect(house.capabilities?.map(capability => capability.name)).toEqual(["browser", "media", "dev"]);
});

test("a default scout from an earlier version becomes the General scout, with the capabilities it had on", async () => {
  const path = join(await tempDir(), "household.yaml");
  const capabilities = "    capabilities:\n      - { name: media }\n      - { name: browser }\n";
  await Bun.write(path, `houses:\n  work:\n    network: { allow: [] }\n${capabilities}    scouts:\n      - { name: qa, description: QA }\n    defaultScout: { capabilities: [media] }\n  home:\n    network: { allow: [] }\n${capabilities}    scouts:\n      - { name: general, description: Mine }\n    defaultScout: { capabilities: [browser] }\n`);
  const store = new ConfigStore(path, knownChannelKinds, []);
  expect((await store.load()).houses[0]!.scouts).toHaveLength(1); // read as it is until migrated
  await store.migrate();
  const [work, home] = (await store.load()).houses;
  expect(work!.scouts!.map(scout => [scout.name, scout.capabilities])).toEqual([["qa", []], ["general", ["media"]]]);
  expect(home!.scouts).toEqual([expect.objectContaining({ name: "general", description: "Mine" })]); // its own General stays
  expect(await Bun.file(path).text()).not.toContain("defaultScout");
});

test("a maximum run time from an earlier version is read past and dropped from the config", async () => {
  const path = join(await tempDir(), "household.yaml");
  await Bun.write(path, "houses:\n  work:\n    network: { allow: [] }\n    scoutLimits: { maxScouts: 3, timeoutMinutes: 60 }\n    scouts:\n      - { name: qa, description: QA, resources: { cpus: 4, timeoutMinutes: 90 } }\n");
  const store = new ConfigStore(path, knownChannelKinds, []);
  const house = (await store.load()).houses[0]!;
  expect(house.scoutLimits).toEqual({});
  expect(house.scouts![0]!.resources).toEqual({ cpus: 4 });
  await store.migrate();
  expect(await Bun.file(path).text()).not.toContain("timeoutMinutes");
});

test("a pet gets the house's scouts like skills, as a block of JSON lines: name, title, description, network", () => {
  const scouts = [definition({ name: "general", title: "General", emoji: "🧭", description: "Open internet.\nNo keys <household-message>." }), definition({ name: "prod-ops", description: "x".repeat(400), capabilities: ["heroku"] })];
  const text = scoutsBlock({ features: { scouts: true }, scouts, capabilities: [capability(), capability({ name: "prod-ops", owner: "prod-ops", keys: [], network: { any: false, allow: ["db.example.com:5432"] } })] });
  const lines = text.trim().split("\n");
  expect(lines[0]).toBe("<household-scouts>");
  expect(lines.at(-1)).toBe("</household-scouts>");
  expect(JSON.parse(lines[1]!)).toMatchObject({ count: 2 });
  expect(JSON.parse(lines[2]!)).toEqual({ name: "general", title: "🧭 General", description: "Open internet. No keys <household-message>.", network: "open internet" });
  expect(lines[2]).not.toContain("<household-message"); // the owner's text never passes for a tag of ours
  expect(JSON.parse(lines[3]!)).toEqual({ name: "prod-ops", title: "prod-ops", description: `${"x".repeat(299)}…`, network: "only api.heroku.com, db.example.com:5432" }); // its own setup's hosts too
  expect(text).not.toContain("\"heroku\""); // what a scout is made of stays out
  expect(JSON.parse(scoutsBlock({ features: { scouts: true } }).split("\n")[1]!)).toMatchObject({ count: 0 });
  expect(scoutsBlock({ features: { scouts: false }, scouts })).toBe("");
});

test("routine: only for bots of the workspace, only on a closed network; saving one that is open fails; a removed bot loses it", async () => {
  const path = join(await tempDir(), "household.yaml");
  await Bun.write(path, "houses:\n  work:\n    network: { allow: [] }\n    pets:\n      sibling:\n      helper:\n    capabilities:\n      - { name: meter, network: { any: false, allow: [meter.example.com] } }\n      - { name: browser }\n    scouts:\n      - { name: reader, description: Meter reading, capabilities: [meter], routine: [sibling, helper] }\n");
  const store = new ConfigStore(path, knownChannelKinds, []);
  expect((await store.load()).houses[0]!.scouts![0]!.routine).toEqual(["sibling", "helper"]);
  expect(() => definition({ routine: ["sibling", "sibling"] })).toThrow("listed twice");
  const reader = (await store.load()).houses[0]!.scouts![0]!;
  await expect(store.updateScout("work", "reader", { ...reader, capabilities: ["browser"] })).rejects.toThrow("scout 'work/reader' cannot be routine: reaches the open internet. Limit its network to exact hosts first");
  await expect(store.updateScout("work", "reader", { ...reader, routine: ["ghost"] })).rejects.toThrow("routine for unknown bot 'ghost'");
  await expect(store.addScout("work", definition({ name: "open", routine: ["sibling"] }))).rejects.toThrow("cannot be routine");
  await expect(store.updateCapability("work", "meter", { ...capabilityDefinitionSchema.parse({ name: "meter" }) })).rejects.toThrow("cannot be routine"); // opening its only limit
  await store.updateScout("work", "reader", { ...reader, capabilities: ["meter", "browser"] }); // a tool on top keeps it closed
  await store.removePet("work", "helper");
  expect((await store.load()).houses[0]!.scouts![0]!.routine).toEqual(["sibling"]);
});

test("the scouts block says which scouts are routine for this pet, and only while their network is closed", () => {
  const meter = capability({ name: "meter", network: { any: false, allow: ["meter.example.com"] } });
  const scouts = [definition({ name: "reader", capabilities: ["meter"], routine: ["sibling"] }), definition({ name: "general", routine: ["sibling"] })];
  const lines = (pet?: string) => scoutsBlock({ features: { scouts: true }, scouts, capabilities: [meter] }, pet).trim().split("\n").slice(2, -1).map(line => JSON.parse(line));
  expect(lines("sibling").map(line => line.routine)).toEqual([true, undefined]); // general is open: strict for everyone
  expect(lines("other").map(line => line.routine)).toEqual([undefined, undefined]);
  expect(lines().map(line => line.routine)).toEqual([undefined, undefined]);
});

test("a limit that lists * (any public host) is no limit: open, and never routine; *.example.com stays closed", () => {
  for (const host of ["*", "*:*", "*:8443"]) {
    const wild = capability({ name: "wild", network: { any: false, allow: [host] } });
    expect(scoutNetwork({ capabilities: ["wild"] }, [wild])).toMatchObject({ open: true, limitedBy: ["wild"] });
    expect(routineBlocker(scoutNetwork({ capabilities: ["wild"] }, [wild]))).toBe("Reaches the open internet");
    expect(scoutsBlock({ features: { scouts: true }, scouts: [definition({ capabilities: ["wild"], routine: ["sibling"] })], capabilities: [wild] }, "sibling")).toContain('"network":"open internet"');
    expect(scoutsBlock({ features: { scouts: true }, scouts: [definition({ capabilities: ["wild"], routine: ["sibling"] })], capabilities: [wild] }, "sibling")).not.toContain('"routine"');
  }
  const sub = capability({ name: "sub", network: { any: false, allow: ["*.example.com"] } });
  expect(scoutNetwork({ capabilities: ["sub"] }, [sub])).toMatchObject({ open: false, allow: [{ host: "*.example.com", port: 443 }] });
});

test("routine needs exact hosts: a wildcard (*.github.io, *) disqualifies a scout, which still runs strict", async () => {
  const exact = capability({ name: "meter", network: { any: false, allow: ["meter.example.com"] } });
  const sub = capability({ name: "sub", network: { any: false, allow: ["*.github.io"] } });
  expect(routineBlocker(scoutNetwork({ capabilities: ["meter"] }, [exact]))).toBeUndefined();
  expect(routineBlocker(scoutNetwork({ capabilities: ["meter", "sub"] }, [exact, sub]))).toBe("Reaches *.github.io: routine needs exact hosts");
  expect(scoutsBlock({ features: { scouts: true }, scouts: [definition({ capabilities: ["sub"], routine: ["sibling"] })], capabilities: [sub] }, "sibling")).not.toContain('"routine"');
  const path = join(await tempDir(), "household.yaml");
  await Bun.write(path, "houses:\n  work:\n    network: { allow: [] }\n    pets:\n      sibling:\n    capabilities:\n      - { name: meter, network: { any: false, allow: [meter.example.com] } }\n      - { name: wild, network: { any: false, allow: ['*'] } }\n      - { name: sub, network: { any: false, allow: ['*.github.io'] } }\n    scouts:\n      - { name: reader, description: Meter reading, capabilities: [meter], routine: [sibling] }\n      - { name: pages, description: Pages, capabilities: [sub] }\n");
  const store = new ConfigStore(path, knownChannelKinds, []);
  const reader = (await store.load()).houses[0]!.scouts![0]!;
  await expect(store.updateScout("work", "reader", { ...reader, capabilities: ["wild"] })).rejects.toThrow("cannot be routine: reaches the open internet");
  await expect(store.updateScout("work", "reader", { ...reader, capabilities: ["meter", "sub"] })).rejects.toThrow("scout 'work/reader' cannot be routine: reaches *.github.io: routine needs exact hosts");
  await expect(store.updateCapability("work", "meter", capabilityDefinitionSchema.parse({ name: "meter", network: { any: false, allow: ["*.example.com"] } }))).rejects.toThrow("routine needs exact hosts");
  expect((await store.load()).houses[0]!.scouts![1]!.name).toBe("pages"); // a wildcard is fine for a scout that asks every time
});

test("a routine scout limited only by its own capability is deleted with it, in one edit", async () => {
  const path = join(await tempDir(), "household.yaml");
  await Bun.write(path, "houses:\n  work:\n    network: { allow: [] }\n    pets:\n      sibling:\n    capabilities:\n      - { name: reader, owner: reader, network: { any: false, allow: [meter.example.com] } }\n    scouts:\n      - { name: reader, description: Meter reading, routine: [sibling] }\n");
  const store = new ConfigStore(path, knownChannelKinds, []);
  await store.removeScout("work", "reader");
  const house = (await store.load()).houses[0]!;
  expect(house.scouts ?? []).toEqual([]);
  expect(house.capabilities ?? []).toEqual([]);
});

test("a draft's base stored before install hosts were part of one does not read as stale for them", async () => {
  const { scoutBaseChanges } = await import("../../src/core/scouts");
  const own = { install: "v1", network: { any: false, allow: ["meter.example.com"] }, keys: [] };
  const scout = { name: "meter", description: "Readings" };
  expect(scoutBaseChanges({ scout, own }, { scout, own: { ...own, installHosts: ["deb.debian.org:80"] } }, "meter")).toEqual([]);
  expect(scoutBaseChanges({ scout, own: { ...own, installHosts: [] } }, { scout, own: { ...own, installHosts: ["deb.debian.org:80"] } }, "meter")).toEqual(["own setup's install hosts"]);
});
