import { knownChannelKinds } from "../../src/app/kinds";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { ConfigStore } from "../../src/infra/config-store";
import { configSchemas, parseHousehold } from "../../src/infra/config-schema";
import { CONFIG_VERSION } from "../../src/infra/config-migrations";
import { tempDir } from "../helpers";
import { budgetProblems } from "../../src/core/resources";

const config = { houses: { work: { resources: { cpus: 8, memoryMiB: 8192 }, network: { allow: [] }, pets: { sibling: { cpus: 2, memoryMiB: 2048, enabled: false } } } } };
test("a budget its bots go past (typed in by hand) still loads: the daemon pauses that workspace alone; an edit that goes past it is refused", async () => {
  expect(parseHousehold(config, "test", knownChannelKinds(), configSchemas([])).houses[0]!.resources).toEqual({ cpus: 8, memoryMiB: 8192 });
  const over = structuredClone(config); over.houses.work.resources.cpus = 1;
  expect(parseHousehold(over, "test", knownChannelKinds(), configSchemas([])).houses[0]!.resources).toEqual({ cpus: 1, memoryMiB: 8192 });
  const path = join(tempDir(), "household.yaml");
  await Bun.write(path, "# Keep this comment\n" + stringify(config));
  const store = new ConfigStore(path, knownChannelKinds, []);
  // A disabled bot takes nothing: a budget below its size is written; turning it on then is refused.
  await store.setWorkspaceResources("work", { cpus: 1, memoryMiB: 8192 });
  await expect(store.updatePet("work", "sibling", { enabled: true })).rejects.toThrow("Workspace 'work': its enabled bots take 2 vCPU, more than its budget of 1 vCPU");
  // Past it already by hand: an edit that changes no size is written (the rest can be fixed here) ...
  await Bun.write(path, stringify({ houses: { work: { ...over.houses.work, pets: { sibling: { cpus: 2, memoryMiB: 2048 } } } } }));
  await store.updatePet("work", "sibling", { title: "Sibling" });
  // ... one that changes a size and is still past it is not; one that fits is.
  await expect(store.updatePet("work", "sibling", { cpus: 3 })).rejects.toThrow("its enabled bots take 3 vCPU");
  await store.updatePet("work", "sibling", { cpus: 1 });
});
test("migration drops counts, preserves zero-count off switches, persists a budget; sideworkers' default size goes too", async () => {
  const path = join(tempDir(), "household.yaml");
  await Bun.write(path, stringify({ version: 3, houses: { work: { network: { allow: [] }, pets: { sibling: { cpus: 12, memoryMiB: 16384 } }, scoutLimits: { maxScouts: 0, cpus: 1 }, sideworkerLimits: { maxWorkers: 0, cpus: 2, memoryMiB: 1024 } } } }));
  const store = new ConfigStore(path, knownChannelKinds, []); await store.migrate();
  const raw = parse(await Bun.file(path).text()).houses.work;
  expect(raw.resources).toEqual({ cpus: 12, memoryMiB: 16384 });
  expect(raw.features).toEqual({ scouts: false, sideworkers: false });
  expect(raw.scoutLimits).toEqual({ cpus: 1 });
  expect(raw.sideworkerLimits).toBeUndefined(); // bots size each sideworker (migration 6)
  expect(parse(await Bun.file(path).text()).version).toBe(CONFIG_VERSION);
});

test("an unmigrated config with sideworkers' old default size still loads, without it", async () => {
  const path = join(tempDir(), "household.yaml");
  await Bun.write(path, stringify({ version: 5, houses: { work: { network: { allow: [] }, pets: {}, sideworkerLimits: { cpus: 2, memoryMiB: 1024 } } } }));
  const house = (await new ConfigStore(path, knownChannelKinds, []).load()).houses[0]!;
  expect(house).not.toHaveProperty("sideworkerLimits");
});

test("migration leaves room for one helper beside pets that fill the default budget", async () => {
  const path = join(tempDir(), "household.yaml");
  const pets = Object.fromEntries(["a", "b", "c", "d"].map(name => [name, { cpus: 2, memoryMiB: 2048 }]));
  await Bun.write(path, stringify({ version: 3, houses: { work: { network: { allow: [] }, pets, scoutLimits: { maxScouts: 2 } }, small: { network: { allow: [] }, pets: { one: { cpus: 2, memoryMiB: 1024 } } } } }));
  const store = new ConfigStore(path, knownChannelKinds, []); await store.migrate();
  const raw = parse(await Bun.file(path).text()).houses;
  expect(raw.work.resources).toEqual({ cpus: 10, memoryMiB: 9216 }); // 8 vCPU / 8 GiB of pets + a default 2 vCPU / 1 GiB helper
  expect(raw.small.resources).toEqual({ cpus: 8, memoryMiB: 8192 }); // the default already leaves room
});

test("saving and the reload weigh a budget by one rule: an edit is refused exactly when the daemon would pause its workspace for it", async () => {
  const cases: { resources?: { cpus: number; memoryMiB: number }; pets: Record<string, { cpus?: number; memoryMiB?: number; enabled?: boolean }> }[] = [
    { resources: { cpus: 4, memoryMiB: 4096 }, pets: { a: { cpus: 2 }, b: { cpus: 2 } } },
    { resources: { cpus: 4, memoryMiB: 4096 }, pets: { a: { cpus: 2 }, b: { cpus: 3 } } },
    { resources: { cpus: 4, memoryMiB: 4096 }, pets: { a: { cpus: 2 }, b: { cpus: 6, enabled: false } } },
    { resources: { cpus: 4, memoryMiB: 2048 }, pets: { a: { memoryMiB: 1024 }, b: { memoryMiB: 1536 } } },
    { pets: { a: { cpus: 12 }, b: { cpus: 12 } } },
    { resources: { cpus: 8, memoryMiB: 8192 }, pets: { a: { cpus: 6 } } },
  ];
  for (const each of cases) {
    const path = join(tempDir(), "household.yaml");
    await Bun.write(path, stringify({ houses: { work: { network: { allow: [] }, pets: {} } } }));
    const store = new ConfigStore(path, knownChannelKinds, []);
    const wanted = parseHousehold({ houses: { work: { network: { allow: [] }, ...(each.resources ? { resources: each.resources } : {}), pets: each.pets } } }, "test", knownChannelKinds(), configSchemas([])).houses[0]!;
    const paused = budgetProblems(wanted).length > 0;
    // The same config reached by saving: its budget, then its bots one by one (any order would do: only the end counts).
    const save = async () => {
      if (each.resources) await store.setWorkspaceResources("work", each.resources);
      for (const [name, pet] of Object.entries(each.pets)) await store.addPet("work", name, pet);
    };
    if (paused) await expect(save()).rejects.toThrow("its enabled bots take");
    else await save();
  }
});

test("saving also counts the sideworkers and scouts running now: growing a bot, or turning one on, into what a sideworker holds is refused", async () => {
  const path = join(tempDir(), "household.yaml");
  await Bun.write(path, stringify({ houses: { work: { resources: { cpus: 8, memoryMiB: 8192 }, network: { allow: [] }, pets: { a: { cpus: 4, memoryMiB: 1024 } } } } }));
  const store = new ConfigStore(path, knownChannelKinds, [], undefined, () => [
    { name: "sw-one", kind: "sideworker", cpus: 4, memoryMiB: 1024, state: "allocated" },
    { name: "sw-one", kind: "pet", cpus: 4, memoryMiB: 1024, state: "resident" }, // its VM, as the runtime lists it: counted once
    { name: "sw-gone", kind: "sideworker", cpus: 4, memoryMiB: 1024, state: "closing" }, // being closed: counts no more
  ]);
  await expect(store.updatePet("work", "a", { cpus: 8 })).rejects.toThrow("Workspace 'work': its enabled bots and the sideworkers and scouts running now would take 12 vCPU, more than its budget of 8 vCPU");
  await store.addPet("work", "b", { cpus: 4, memoryMiB: 1024, enabled: false });
  await expect(store.updatePet("work", "b", { enabled: true })).rejects.toThrow("would take 12 vCPU");
  // What fits beside it is written.
  await store.updatePet("work", "a", { cpus: 3 });
  expect((await store.load()).houses[0]!.pets.find((pet) => pet.name === "a")!.cpus).toBe(3);
});
