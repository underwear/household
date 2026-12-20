import { expect, test } from "bun:test";
import { ownLegacyHomes, type HomeFacts } from "../../src/app/legacy-homes";
import { SqliteStore } from "../../src/infra/sqlite-store";

/** The facts as a start would read them: the config's bots, sideworker records and history, the VMs just listed. */
function facts(store: SqliteStore, seen: { bots?: string[]; running?: string[]; history?: string[]; vms?: Record<string, { bot: boolean; running?: boolean }> }, archived: string[]): HomeFacts {
  return {
    incarnations: store.incarnations,
    configuredBot: (_house, name) => seen.bots?.includes(name) ?? false,
    runningSideworker: (_house, name) => seen.running?.includes(name) ?? false,
    sideworkerHistory: (_house, name) => seen.history?.includes(name) ?? false,
    vm: (_house, name) => seen.vms?.[name],
    mounted: (_house, name) => seen.vms?.[name]?.running ?? false,
    archive: async (_house, name) => { archived.push(name); },
  };
}
const home = (name: string) => ({ house: "work", name });

test("pre-upgrade homes: a configured bot's only without sideworker history, a hand-removed bot's only with its kept VM; every other one archived", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const { incarnations } = store;
    const sibling = incarnations.ensure("work", "sibling", "bot")!;
    const desk = incarnations.ensure("work", "desk", "bot")!;
    const worker = incarnations.ensure("work", "sw-one", "sideworker", sibling.id)!;
    const archived: string[] = [];
    const seen = { bots: ["sibling", "desk"], running: ["sw-one"], history: ["sw-one", "desk", "sw-old"], vms: { kept: { bot: true }, "sw-vm": { bot: false } } };
    const homes = ["sibling", "desk", "sw-one", "kept", "gone", "sw-old", "sw-vm"].map(home);
    expect(await ownLegacyHomes(homes, facts(store, seen, archived))).toEqual([]);
    // The configured bot with no sideworker history and the running sideworker: their own.
    expect([incarnations.owner("work", "sibling"), incarnations.owner("work", "sw-one")]).toEqual([sibling.id, worker.id]);
    // The hand-removed bot with its kept VM: dormant, its home its own.
    const kept = incarnations.dormant("work", "kept")!;
    expect(incarnations.owner("work", "kept")).toBe(kept.id);
    // A configured bot under a former sideworker's name, a hand-removed one without a VM, a closed sideworker's, one
    // whose VM was a sideworker's: archived, nothing owned, nothing dormant.
    expect(archived).toEqual(["desk", "gone", "sw-old", "sw-vm"]);
    expect(["desk", "gone", "sw-old", "sw-vm"].map((name) => incarnations.owner("work", name))).toEqual([undefined, undefined, undefined, undefined]);
    expect([incarnations.dormant("work", "gone"), incarnations.current("work", "desk")?.id]).toEqual([undefined, desk.id]);
  } finally { store.close(); }
});

test("a home a running VM uses, or one that cannot be moved, is left in place and looked at again; the pass is idempotent", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const archived: string[] = [];
    const failing = { ...facts(store, { vms: { busy: { bot: false, running: true } } }, archived), archive: async () => { throw new Error("its home folder is not a plain folder"); } };
    expect(await ownLegacyHomes([home("busy"), home("link")], failing)).toEqual([{ ...home("busy"), why: "a VM under its name uses it" }, { ...home("link"), why: "its home folder is not a plain folder" }]);
    // The VM stopped since: archived then. A second pass over what is owned or archived does nothing.
    expect(await ownLegacyHomes([home("busy")], facts(store, {}, archived))).toEqual([]);
    expect(archived).toEqual(["busy"]);
    store.incarnations.ensure("work", "sibling", "bot");
    expect(await ownLegacyHomes([home("sibling")], facts(store, { bots: ["sibling"] }, archived))).toEqual([]);
    const owner = store.incarnations.owner("work", "sibling");
    expect(await ownLegacyHomes([home("sibling")], facts(store, { bots: ["sibling"] }, archived))).toEqual([]);
    expect([store.incarnations.owner("work", "sibling"), archived]).toEqual([owner, ["busy"]]);
  } finally { store.close(); }
});

test("a configured bot given its pre-upgrade home starts its chat history at 0, unless its name had a life before: then from now, never a predecessor's", async () => {
  const store = new SqliteStore(":memory:");
  try {
    const { incarnations } = store;
    store.remember("work", { refs: ["t.1.1"], place: "pet:sibling@telegram-private:1", pet: "sibling", journals: ["sibling"], sender: { kind: "pet", name: "sibling" }, text: "hi", excerpt: "hi" });
    incarnations.retire(incarnations.ensure("work", "desk", "bot")!.id); // desk had a life, deleted
    expect(await ownLegacyHomes([home("sibling"), home("desk")], facts(store, { bots: ["sibling", "desk"] }, []))).toEqual([]);
    expect([incarnations.current("work", "sibling")?.historyFloor, incarnations.current("work", "desk")?.historyFloor]).toEqual([0, 1]);
  } finally { store.close(); }
});
