// Deletion by intent (B5): only what the owner (or a helper's own end) asked to delete goes, only the VM and disk it
// identified, and it goes for good, across failures and restarts; anything else of this Household's no longer placed
// is stopped and kept.
import { Database } from "bun:sqlite";
import { knownChannelKinds } from "../../src/app/kinds";
import { expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import type { StatusReport } from "../../src/app/daemon";
import { vmFindings } from "../../src/app/doctor";
import { removalLines } from "../../src/cli/commands";
import { Deletions, heldForDeletion, keptVmLine, outcomeLine, outcomeOf, type DeletionOutcome, removeBot, removeKeptVm, removeWorkspace, type DeletionIntent, type KeptVm, type RemovalDeps } from "../../src/app/deletions";
import { identityOf } from "../../src/app/pet-plane";
import type { Household } from "../../src/core/household";
import { petScopedDisk } from "../../src/core/names";
import { ConfigStore, NotFoundError } from "../../src/infra/config-store";
import { callControl } from "../../src/infra/control-socket";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { waitFor } from "../helpers";
import { FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";
import { SqliteAgentRecords } from "../../src/infra/agent-record-store";
import { backToV016, editWorkers, storedRuns, storedWorkers } from "../agent-records-helpers";

/** A store whose writes fail while `failing` is set, as a locked or full database's would. */
function flakyStore() {
  const store = new SqliteStore(":memory:");
  const flaky = { failing: false, get: (key: string) => store.get(key), set: (key: string, value: string) => { if (flaky.failing) throw new Error("database is locked"); store.set(key, value); }, delete: (key: string) => store.delete(key) };
  return flaky;
}
const ids = () => { let n = 0; return () => `i${++n}`; };
const raw = (store: { get(key: string): string | undefined }) => JSON.parse(store.get("deletions.v1") ?? "[]") as unknown[];

test("intents are written before they are taken: a failed write changes neither the records nor what the daemon goes by", () => {
  const store = flakyStore();
  const deletions = new Deletions(store, () => 5, ids());
  const id = deletions.request("work", "chair", "bot", "bot", "id:a");
  store.failing = true;
  expect(() => deletions.mark(id, "removing")).toThrow("database is locked");
  expect(() => deletions.done(id)).toThrow("database is locked");
  expect(() => deletions.request("work", "desk", "bot", "bot", "id:b")).toThrow("database is locked");
  expect(deletions.all()).toEqual([{ id: "i1", house: "work", pet: "chair", reason: "bot", role: "bot", at: 5, vm: "id:a", phase: "asked" }]);
  store.failing = false;
  expect(new Deletions(store).all()).toEqual(deletions.all());
  deletions.mark(id, "removing");
  expect(new Deletions(store).all()[0]!.phase).toBe("removing");
});

test("records Household cannot read are never dropped nor overwritten: kept as they are and counted, or, unreadable at all, every change refused", () => {
  const store = new SqliteStore(":memory:");
  store.set("deletions.v1", JSON.stringify([{ id: "x", house: "work", pet: "old", reason: "bot", at: 1, vm: "id:o", phase: "asked" }, { house: "work", reason: "bot" }, "nonsense"]));
  const deletions = new Deletions(store, () => 2, ids());
  expect(deletions.unreadable()).toEqual({ entries: 2, broken: false });
  expect(deletions.active().map(({ pet }) => pet)).toEqual(["old"]);
  deletions.request("work", "chair", "bot", "bot", "id:c");
  deletions.done("x");
  expect(raw(store)).toEqual([{ id: "i1", house: "work", pet: "chair", reason: "bot", role: "bot", at: 2, vm: "id:c", phase: "asked" }, { house: "work", reason: "bot" }, "nonsense"]);

  store.set("deletions.v1", "{ half a record");
  const broken = new Deletions(store);
  expect(broken.unreadable()).toEqual({ entries: 0, broken: true });
  expect(broken.active()).toEqual([]);
  expect(() => broken.request("work", "chair", "bot", "bot", "id:c")).toThrow("cannot be read");
  expect(() => broken.propose([{ house: "work", pet: "chair", reason: "bot", role: "bot", vm: "id:c" }], { before: "b", after: "a" })).toThrow("cannot be read");
  expect(store.get("deletions.v1")).toBe("{ half a record");
  expect(vmFindings({ deletionRecords: broken.unreadable() })).toEqual([{ ok: false, text: "the records of what to delete cannot be read: nothing is deleted, and no bot can be removed, until they are restored from a backup (house export keeps them)" }]);
});

test("a proposal is settled by the evidence of its edit: landed, in force; not landed, dropped; edited since, kept for the owner and nothing deleted", () => {
  const store = new SqliteStore(":memory:");
  const deletions = new Deletions(store, () => 1, ids());
  const evidence = { before: "digest-before", after: "digest-after" };
  const config = (...pets: string[]) => ({ houses: [{ name: "work", pets: pets.map((name) => ({ name })) }] }) as unknown as Household;
  const [chair] = deletions.propose([{ house: "work", pet: "chair", reason: "bot", role: "bot", vm: "id:c" }], evidence);
  deletions.written([chair!]);
  expect(deletions.active()).toEqual([]); // nothing in force before its edit
  // A removal that did not confirm it (a crash): the file is the edit's text and chair is gone: in force.
  expect(new Deletions(store).settle(config("sibling"), "digest-after")).toEqual([chair!]);
  expect(new Deletions(store).active()).toMatchObject([{ pet: "chair", phase: "asked" }]);

  const cases: [string, Household, string, object[]][] = [
    ["the text before the edit: it did not land", config("sibling", "desk"), "digest-before", []],
    ["edited since (desk put back, or removed by hand): nothing tells", config("sibling", "desk"), "digest-later", [{ pet: "desk", phase: "proposed", needsOwner: "the config changed since this removal was asked: Household cannot tell whether it went through" }]],
    ["the edit's text, yet desk is there: nothing tells", config("sibling", "desk"), "digest-after", [{ pet: "desk", needsOwner: expect.any(String) }]],
    ["the edit's text, desk gone, but no record that Household wrote it (a hand edit makes the same text)", config("sibling"), "digest-after", [{ pet: "desk", needsOwner: expect.any(String) }]],
  ];
  for (const [, household, digest, expected] of cases) {
    const elsewhere = new SqliteStore(":memory:");
    new Deletions(elsewhere, () => 1, ids()).propose([{ house: "work", pet: "desk", reason: "bot", role: "bot", vm: "id:d" }], evidence);
    const restarted = new Deletions(elsewhere);
    expect(restarted.settle(household, digest)).toEqual([]);
    expect(restarted.all()).toMatchObject(expected);
    expect(restarted.active()).toEqual([]);
  }
  // A workspace's: in force only when the workspace is gone too.
  const workspace = new SqliteStore(":memory:");
  const proposing = new Deletions(workspace, () => 1, ids());
  proposing.written(proposing.propose([{ house: "work", pet: "sibling", reason: "workspace", role: "bot", vm: "id:s" }], evidence));
  expect(new Deletions(workspace).settle(config("chair"), "digest-after")).toEqual([]);
  expect(new Deletions(workspace).all()[0]!.needsOwner).toBeDefined();
  // The owner's Retry puts one waiting for them in force; Forget drops it.
  const owner = new Deletions(workspace);
  owner.retry("work", "sibling", "id:s");
  expect(owner.active()).toMatchObject([{ pet: "sibling", phase: "asked" }]);
});

test("a workspace's deletion cut off: before its edit, or its edit failing and its proposals' drop failing too, deletes nothing", async () => {
  const store = flakyStore();
  const deletions = new Deletions(store, () => 1, ids());
  const household = { houses: [{ name: "work", pets: [{ name: "sibling" }] }] } as unknown as Household;
  const deps: RemovalDeps = {
    config: {
      load: async () => household,
      removePet: async () => household,
      // The edit checks, says what it would write, then fails before writing (a crash, a full disk).
      deleteHouse: async (_name, options) => { options?.beforeWrite?.({ before: "digest-before", after: "digest-after" }); store.failing = true; throw new Error("disk full"); },
    },
    deletions, exclusive: (job) => job(), kept: () => [], vm: (_house, pet) => ({ vm: `id:${pet}` }), vms: () => ["sibling", "sw-a"], heldByHelper: () => false, roleOf: () => "bot", homeRefusal: async () => undefined, sideworkersOf: () => [], leftBehind: async () => false, leftNames: async () => [], incarnation: () => undefined, nameRole: () => undefined, nameInUse: () => undefined,
    outcome: (id, pet) => outcomeOf(pet, deletions.all().find((intent) => intent.id === id), undefined),
  };
  await expect(removeWorkspace(deps, "work", "keep")).rejects.toThrow("disk full"); // the drop failed too: its error is the edit's
  store.failing = false;
  expect(deletions.all().map(({ pet, phase }) => `${pet}:${phase}`)).toEqual(["sibling:proposed", "sw-a:proposed"]);
  // The next reload (or start): the file is still the text before: dropped, nothing in force.
  expect(new Deletions(store).settle(household, "digest-before")).toEqual([]);
  expect(new Deletions(store).all()).toEqual([]);
});

test("asking again: the same VM is the same intent, tried afresh; another VM is another intent; a skipped one is replaced, or forgotten", () => {
  const deletions = new Deletions(new SqliteStore(":memory:"), () => 1, ids());
  const first = deletions.request("work", "chair", "bot", "bot", "id:a");
  deletions.fail(first, "runtime busy");
  expect(deletions.request("work", "chair", "bot", "bot", "id:a")).toBe(first);
  expect(deletions.all()[0]!.failure).toBeUndefined();
  const second = deletions.request("work", "chair", "bot", "bot", "id:b");
  expect(second).not.toBe(first);
  deletions.skip(second, "its VM was replaced since it was asked");
  expect(deletions.has("work", "chair")).toBe(true); // the first still is
  deletions.done(first);
  expect(deletions.has("work", "chair")).toBe(false); // skipped ones are not in force
  expect(deletions.of("work", "chair").map(({ skipped }) => skipped)).toEqual(["its VM was replaced since it was asked"]);
  deletions.request("work", "chair", "bot", "bot", "id:c");
  expect(deletions.of("work", "chair").map(({ vm }) => vm)).toEqual(["id:c"]);
  deletions.skip(deletions.of("work", "chair")[0]!.id, "a VM of another Household has its name");
  deletions.forget("work", "chair");
  expect(deletions.all()).toEqual([]);
});

test("what a reload must not place: a name still to delete; one deleted now but asked after it read the config; never one put back after an earlier asking", () => {
  const intent = (id: string, pet: string): DeletionIntent => ({ id, house: "work", pet, reason: "bot", at: 1, vm: "id:x", phase: "asked" });
  expect([...heldForDeletion(new Set(["a"]), [intent("a", "put-back"), intent("b", "removed-meanwhile")], [intent("c", "failed")])].sort()).toEqual(["work/failed", "work/removed-meanwhile"]);
});

test("`house doctor` and `house status` say what each kept VM is, and what to do", () => {
  const kept: KeptVm[] = [
    { house: "work", pet: "chair", state: "stopped", vm: "id:c" },
    { house: "work", pet: "desk", state: "stopped", vm: "id:d", deletion: { state: "failed", note: "runtime busy" } },
    { house: "work", pet: "old", state: "gone", deletion: { state: "pending" } },
    { house: "work", pet: "lamp", state: "placed", deletion: { state: "skipped", note: "its VM was replaced since it was asked" } },
  ];
  expect(kept.map(keptVmLine)).toEqual([
    "bot work/chair: stopped, not in the config: delete it with `house bot remove work chair` or add it back (its VM and Docker disk are kept until then)",
    "bot work/desk: being deleted, the last try failed (runtime busy); each reload tries again, `house kept retry work desk` now",
    "bot work/old: being deleted",
    "bot work/lamp: not deleted, its VM was replaced since it was asked; nothing was removed (`house kept rm work lamp` forgets it)",
  ]);
  expect(vmFindings({ kept })).toEqual(kept.map((vm) => ({ ok: true, warning: true, text: keptVmLine(vm) })));
  expect(vmFindings({})).toEqual([]);
});

/** The removal's collaborators over a config held in memory: what each step did, in order. */
function removal(houses: Household["houses"], kept: KeptVm[] = [], vms: Record<string, Record<string, { vm: string; placement?: string }>> = {}, held: string[] = []) {
  let household = { houses } as Household;
  const steps: string[] = [];
  const store = new SqliteStore(":memory:");
  const deletions = new Deletions(store, () => 1, ids());
  const logged = <A extends unknown[], R>(name: string, call: (...args: A) => R) => (...args: A): R => { steps.push(`${name} ${JSON.stringify(args)}`); return call(...args); };
  const deps: RemovalDeps = {
    config: {
      load: async () => household,
      removePet: async (house, pet, options) => {
        if (!household.houses.find((each) => each.name === house)?.pets.some((each) => each.name === pet)) throw new NotFoundError(`workspace '${house}' has no bot '${pet}'`);
        options?.beforeWrite?.({ before: "digest-before", after: "digest-after" });
        steps.push(`config: remove ${house}/${pet}`);
        options?.afterWrite?.();
        household = { houses: household.houses.map((each) => ({ ...each, pets: each.pets.filter((p) => each.name !== house || p.name !== pet) })) } as Household;
        return household;
      },
      deleteHouse: async (house, options) => {
        if (!household.houses.some((each) => each.name === house)) throw new NotFoundError(`unknown workspace '${house}'`);
        options?.beforeWrite?.({ before: "digest-before", after: "digest-after" });
        steps.push(`config: delete ${house}`);
        options?.afterWrite?.();
        household = { houses: household.houses.filter((each) => each.name !== house) } as Household;
        return household;
      },
    },
    deletions: {
      propose: logged("propose", (items, evidence) => deletions.propose(items, evidence)), written: logged("written", (list) => deletions.written(list)), needOwner: logged("needOwner", (list, note) => deletions.needOwner(list, note)), confirm: logged("confirm", (list) => deletions.confirm(list)), drop: logged("drop", (list) => deletions.drop(list)),
      request: logged("request", (...args) => deletions.request(...args)), retry: logged("retry", (...args) => deletions.retry(...args)), forget: logged("forget", (...args) => deletions.forget(...args)), requestFiles: logged("requestFiles", (...args) => deletions.requestFiles(...args)), requestBatch: logged("requestBatch", (items) => deletions.requestBatch(items)),
      of: (house, pet) => deletions.of(house, pet), has: (house, pet) => deletions.has(house, pet),
    },
    exclusive: (job) => { steps.push("queue"); return job(); },
    outcome: (id, pet) => outcomeOf(pet, deletions.all().find((intent) => intent.id === id), undefined),
    kept: () => kept,
    vm: (house, pet) => vms[house]?.[pet],
    vms: (house) => Object.keys(vms[house] ?? {}),
    heldByHelper: (house, pet) => held.includes(`${house}/${pet}`), roleOf: () => "bot", homeRefusal: async () => undefined, sideworkersOf: () => [], leftBehind: async () => false, leftNames: async () => [], incarnation: () => undefined, nameRole: () => undefined, nameInUse: () => undefined,
  };
  return { deps, steps, deletions };
}
const house = (name: string, ...pets: string[]) => ({ name, pets: pets.map((pet) => ({ name: pet })) }) as unknown as Household["houses"][number];

test("removing a bot: its VM's intent proposed, the config edited, the intent confirmed; dropped when the edit fails; never a helper's VM", async () => {
  {
    const { deps, steps, deletions } = removal([house("work", "sibling", "chair")], [], { work: { chair: { vm: "id:c", placement: "bot" } } });
    expect((await removeBot(deps, "work", "chair", "keep")).deleting).toEqual(["chair"]);
    expect(steps).toEqual(["queue", 'propose [[{"house":"work","pet":"chair","reason":"bot","role":"bot","vm":"id:c","files":"keep"}],{"before":"digest-before","after":"digest-after"}]', "config: remove work/chair", 'written [["i1"]]', 'confirm [["i1"]]']);
    expect(deletions.active()).toMatchObject([{ pet: "chair", vm: "id:c", phase: "asked" }]);
  }
  {
    // The edit refused: nothing stays asked.
    const { deps, deletions } = removal([house("work", "sibling")], [], { work: { sibling: { vm: "id:s" } } });
    deps.config.removePet = async () => { throw new Error("sibling is the default of channel DM, which has other bots"); };
    await expect(removeBot(deps, "work", "sibling", "keep")).rejects.toThrow("default of channel");
    expect(deletions.all()).toEqual([]);
  }
  {
    const { deps, steps } = removal([house("work", "sibling")]);
    await expect(removeBot(deps, "work", "nobody", "keep")).rejects.toThrow("workspace 'work' has no bot 'nobody'");
    expect(steps).toEqual(["queue"]);
  }
  {
    // Held back under a running sideworker's name (it has no VM; the VM of that name is the sideworker's), or a VM
    // launched for another placement: the bot leaves the config, nothing is asked.
    const { deps, steps } = removal([house("work", "sibling", "sw-a", "sw-b")], [], { work: { "sw-a": { vm: "id:a" }, "sw-b": { vm: "id:b", placement: "sideworker/sibling" } } }, ["work/sw-a"]);
    expect((await removeBot(deps, "work", "sw-a", "keep")).deleting).toEqual([]);
    expect((await removeBot(deps, "work", "sw-b", "keep")).deleting).toEqual([]);
    expect(steps).toEqual(["queue", "config: remove work/sw-a", "queue", "config: remove work/sw-b"]);
  }
});

test("removing a bot not in the config: its kept VM, the one listed; a deletion pending is retried, a skipped one forgotten, instead of \"unknown bot\"", async () => {
  const { deps, steps, deletions } = removal([house("work", "sibling")], [{ house: "work", pet: "desk", state: "stopped", vm: "id:d" }, { house: "gone", pet: "old", state: "stopped", vm: "id:o" }]);
  expect((await removeBot(deps, "work", "desk", "keep")).deleting).toEqual(["desk"]);
  expect((await removeBot(deps, "gone", "old", "keep")).deleting).toEqual(["old"]); // its workspace left the config too
  // Its workspace still there, the bot may still be named in it: those fields are cleared first (`references`).
  expect(steps).toEqual(["queue", 'request ["work","desk","bot","bot","id:d","keep",null,"pending"]', "queue", 'request ["gone","old","bot","bot","id:o","keep",null,null]']);
  deletions.fail(deletions.of("work", "desk")[0]!.id, "runtime busy");
  const pending = removal([house("work", "sibling")]);
  pending.deps.deletions = deps.deletions;
  expect((await removeBot(pending.deps, "work", "desk", "keep")).deleting).toEqual(["desk"]);
  expect(deletions.of("work", "desk")[0]!.failure).toBeUndefined();
  // A skipped one is looked at again (`house kept rm` forgets it instead).
  deletions.skip(deletions.of("gone", "old")[0]!.id, "its VM was replaced since it was asked");
  expect((await removeBot(pending.deps, "gone", "old", "keep")).deleting).toEqual(["old"]);
  expect(deletions.of("gone", "old")).toMatchObject([{ phase: "asked" }]);
  expect(deletions.of("gone", "old")[0]!.skipped).toBeUndefined();
});

test("deleting a workspace: every VM of it proposed, the config edited, confirmed; one already out of the config: its VMs as listed now, in one write", async () => {
  {
    const vms = { sibling: { vm: "id:s" }, "sw-a": { vm: "id:w" }, "scout-1": { vm: "id:x" }, old: { vm: "id:o" } };
    const { deps, steps, deletions } = removal([house("work", "sibling", "chair")], [], { work: vms });
    // chair has no VM: its intent covers none, and its files go.
    expect((await removeWorkspace(deps, "work", "keep")).deleting).toEqual(["sibling", "chair", "sw-a", "scout-1", "old"]);
    expect(steps.map((step) => step.split(" ")[0])).toEqual(["queue", "propose", "config:", "written", "confirm"]);
    expect(deletions.active().map(({ pet, vm }) => `${pet}=${vm}`)).toEqual(["sibling=id:s", "chair=undefined", "sw-a=id:w", "scout-1=id:x", "old=id:o"]);
  }
  {
    const { deps, steps, deletions } = removal([], [], { gone: { old: { vm: "id:o" } } });
    expect((await removeWorkspace(deps, "gone", "keep")).deleting).toEqual(["old"]);
    expect(steps).toEqual(["queue", 'requestBatch [[{"house":"gone","pet":"old","reason":"workspace","role":"bot","vm":"id:o","files":"keep"}]]']);
    expect(deletions.active().map(({ pet, vm, files }) => `${pet}=${vm}/${files}`)).toEqual(["old=id:o/keep"]);
    await expect(removeWorkspace(deps, "nowhere", "keep")).rejects.toThrow("unknown workspace 'nowhere'");
  }
});

test("deleting a kept VM from the list: only the one listed, never a config edit; refused when its name is a bot again or the VM is another", async () => {
  const { deps, steps, deletions } = removal([house("work", "sibling")], [{ house: "work", pet: "desk", state: "stopped", vm: "id:d" }]);
  await expect(removeKeptVm(deps, "work", "sibling", "id:s")).rejects.toThrow("'sibling' is a bot of workspace 'work' again");
  await expect(removeKeptVm(deps, "work", "desk", "id:other")).rejects.toThrow("the VM of work/desk is no longer the one listed");
  await expect(removeKeptVm(deps, "work", "desk", "id:d", "forget")).rejects.toThrow("nothing is recorded for the VM of work/desk listed");
  expect(steps).toEqual(["queue", "queue", "queue"]);
  expect((await removeKeptVm(deps, "work", "desk", "id:d")).deleting).toEqual(["desk"]);
  expect(steps.slice(3)).toEqual(["queue", 'request ["work","desk","bot","bot","id:d"]']);
  expect(deletions.active()).toMatchObject([{ pet: "desk", vm: "id:d" }]);
});

test("Retry and Forget act on what is recorded for the VM listed, also under a name that is a bot again; Forget touches no VM", async () => {
  const { deps, deletions } = removal([house("work", "sibling")]);
  const store = new SqliteStore(":memory:");
  // A removal of sibling cut off, and sibling put back since: waiting for its owner.
  const waiting = new Deletions(store, () => 1, ids());
  waiting.propose([{ house: "work", pet: "sibling", reason: "bot", role: "bot", vm: "id:old" }], { before: "b", after: "a" });
  const restarted = new Deletions(store);
  restarted.settle({ houses: [{ name: "work", pets: [{ name: "sibling" }] }] } as unknown as Household, "later");
  deps.deletions = restarted;
  expect((await removeKeptVm(deps, "work", "sibling", "id:old", "forget")).deleting).toEqual([]);
  expect(restarted.all()).toEqual([]);
  // Again, and Retry: the owner's decision puts it in force (its VM, the old one, goes on the next reload).
  new Deletions(store, () => 2, ids()).propose([{ house: "work", pet: "sibling", reason: "bot", role: "bot", vm: "id:old" }], { before: "b", after: "a" });
  const again = new Deletions(store);
  again.settle({ houses: [{ name: "work", pets: [{ name: "sibling" }] }] } as unknown as Household, "later");
  deps.deletions = again;
  expect((await removeKeptVm(deps, "work", "sibling", "id:old", "retry")).deleting).toEqual(["sibling"]);
  expect(again.active()).toMatchObject([{ pet: "sibling", vm: "id:old", phase: "asked" }]);
  expect(deletions.all()).toEqual([]);
});

const vmOf = (pet: string) => `household.${FIXTURE.house}.${pet}`;
/** The Docker disk of a VM the fixture's daemon (instance `test`) created. */
const diskOf = (pet: string) => petScopedDisk(FIXTURE.house, pet, "test");
const intents = (f: HouseholdFixture) => f.read((store) => JSON.parse(store.get("deletions.v1") ?? "[]") as DeletionIntent[]);

/** The fixture's daemon with its sideworker up and a scout run of `meter` started by its owner; `scout` is its run's id. */
async function started(f: HouseholdFixture) {
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  await waitFor(() => f.runtime.containers.has(vmOf(FIXTURE.worker)), 5000);
  const answer = await f.api("POST", `/api/houses/${FIXTURE.house}/scout-runs`, { task: "Read the meter", network: ["meter.example.com"] });
  expect(answer!.status).toBe(201);
  const scout = (answer!.body as { id: string }).id;
  await waitFor(() => f.runtime.containers.has(vmOf(scout)), 5000);
  return { daemon, scout };
}

test("a sideworker closed and a scout run ended take their VMs and Docker disks with them (a scout has none)", async () => {
  const f = await householdFixture();
  const { daemon, scout } = await started(f);
  try {
    expect(f.runtime.disks.has(diskOf(FIXTURE.worker))).toBe(true);
    expect(f.runtime.disks.has(diskOf(scout))).toBe(false); // a scout runs no Docker (decision P3)
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/sideworkers/${FIXTURE.worker}`))!.status).toBe(200);
    expect(f.runtime.containers.has(vmOf(FIXTURE.worker))).toBe(false);
    expect(f.runtime.disks.has(diskOf(FIXTURE.worker))).toBe(false);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/scout-runs/${scout}`))!.status).toBe(200);
    await waitFor(() => !f.runtime.containers.has(vmOf(scout)), 5000);
    expect(f.runtime.disks.has(diskOf(scout))).toBe(false);
    expect(f.runtime.calls.filter((call) => call.startsWith("rm disk") && call.includes(scout))).toEqual([]); // none looked for
    expect(intents(f)).toEqual([]);
    // The bot is untouched.
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("running");
    expect((await callControl<StatusReport>(f.paths.socket, "/status"))!.kept).toBeUndefined();
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("a helper cut off by a restart is deleted after it: a scout run that was running, a sideworker that was closing", async () => {
  const f = await householdFixture();
  const first = await started(f);
  await first.daemon.stop();
  // The sideworker's close got as far as its record: closing, its VM still there.
  f.read((store) => editWorkers(store.agentRecords, (worker) => ({ ...worker, closing: true })));
  const daemon = await f.start();
  try {
    expect(f.runtime.containers.has(vmOf(first.scout))).toBe(false);
    expect(f.runtime.disks.has(diskOf(first.scout))).toBe(false);
    expect(f.runtime.containers.has(vmOf(FIXTURE.worker))).toBe(false);
    expect(f.runtime.disks.has(diskOf(FIXTURE.worker))).toBe(false);
    expect(intents(f)).toEqual([]);
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("running");
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("deleting a workspace deletes every VM of it: its bot's, its sideworker's, its scout's and one kept since a bot left the config by hand", async () => {
  const f = await householdFixture();
  const { daemon, scout } = await started(f);
  try {
    const config = new ConfigStore(f.paths.configFile, knownChannelKinds, []);
    await config.addPet(FIXTURE.house, "desk", { agent: "fake-harness", key: "fake" });
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => f.runtime.containers.has(vmOf("desk")), 5000);
    await config.removePet(FIXTURE.house, "desk");
    await callControl(f.paths.socket, "/reload");
    expect(f.runtime.containers.get(vmOf("desk"))?.state).toBe("stopped");
    const answer = await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=keep`);
    expect(answer!.status).toBe(200);
    for (const pet of [FIXTURE.bot, FIXTURE.worker, scout, "desk"]) {
      expect(f.runtime.containers.has(vmOf(pet))).toBe(false);
      expect(f.runtime.disks.has(diskOf(pet))).toBe(false);
    }
    expect(f.runtime.containers.size).toBe(0);
    await waitFor(() => intents(f).length === 0, 5000);
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("a bot put back under the name of one whose deletion is still asked gets a new VM and disk: nothing of the deleted one's", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  const remove = f.runtime.removeContainer.bind(f.runtime);
  try {
    await waitFor(() => f.runtime.containers.has(vmOf(FIXTURE.bot)), 5000);
    f.runtime.containers.get(vmOf(FIXTURE.bot))!.labels["household.marker"] = "the deleted bot's";
    // Removed, and its VM cannot be deleted now.
    f.runtime.removeContainer = async (name) => { if (name === vmOf(FIXTURE.bot)) throw new Error("runtime busy"); return remove(name); };
    expect(await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`)).toMatchObject({ status: 200, body: { deleting: [FIXTURE.bot] } });
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("stopped");
    // Put back (by hand), the runtime working again: the deletion is carried out first, then the bot starts afresh.
    f.runtime.removeContainer = remove;
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: "fake-harness", key: "fake" });
    f.runtime.calls = [];
    await callControl(f.paths.socket, "/reload");
    expect(f.runtime.calls.filter((call) => call.endsWith(vmOf(FIXTURE.bot)) || call.endsWith(diskOf(FIXTURE.bot)))).toEqual([`rm ${vmOf(FIXTURE.bot)}`, `rm disk ${diskOf(FIXTURE.bot)}`, `run ${vmOf(FIXTURE.bot)}`]);
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("running");
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))!.labels["household.marker"]).toBeUndefined();
    expect(intents(f)).toEqual([]);
  } finally {
    f.runtime.removeContainer = remove;
    await daemon.stop();
  }
}, 20_000);

/** The fixture's bot removed through the API while its VM cannot be removed: its deletion stays asked, failed. */
async function removedWhileBusy(f: HouseholdFixture) {
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  const remove = f.runtime.removeContainer.bind(f.runtime);
  await waitFor(() => f.runtime.containers.has(vmOf(FIXTURE.bot)), 5000);
  f.runtime.removeContainer = async (name) => { if (name === vmOf(FIXTURE.bot)) throw new Error("runtime busy"); return remove(name); };
  expect(await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`)).toMatchObject({ status: 200, body: { deleting: [FIXTURE.bot] } });
  return { daemon, restore: () => { f.runtime.removeContainer = remove; } };
}
const putBack = (f: HouseholdFixture, pet: string = FIXTURE.bot) => new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, pet, { title: "Sibling", agent: "fake-harness", key: "fake" });

test("a deletion is done the moment its VM and disk are gone: a placement failing after it, or a crash before the placement, never deletes the replacement", async () => {
  const f = await householdFixture();
  let { daemon, restore } = await removedWhileBusy(f);
  const run = f.runtime.runContainer.bind(f.runtime);
  try {
    // Put back, the runtime working again, but the new VM cannot start: the old one is deleted all the same, for good.
    restore();
    await putBack(f);
    f.runtime.runContainer = async (spec) => { if (spec.name === vmOf(FIXTURE.bot)) throw new Error("no room"); return run(spec); };
    await callControl(f.paths.socket, "/reload").catch(() => undefined);
    expect(f.runtime.containers.has(vmOf(FIXTURE.bot))).toBe(false);
    expect(f.runtime.disks.has(diskOf(FIXTURE.bot))).toBe(false);
    expect(intents(f)).toEqual([]);
    // A crash before the placement: the next start places it, on a new VM, and deletes nothing.
    await daemon.stop();
    f.runtime.runContainer = run;
    f.runtime.calls = [];
    daemon = await f.start();
    const replacement = identityOf(f.runtime.containers.get(vmOf(FIXTURE.bot))!);
    await callControl(f.paths.socket, "/reload");
    expect(f.runtime.calls.filter((call) => call.startsWith("rm"))).toEqual([]); // a creation removes nothing
    expect(identityOf(f.runtime.containers.get(vmOf(FIXTURE.bot))!)).toBe(replacement);
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("running");
    expect(f.runtime.disks.has(diskOf(FIXTURE.bot))).toBe(true);
  } finally {
    f.runtime.runContainer = run;
    await daemon.stop();
  }
}, 20_000);

test("a deletion that keeps failing holds back only its name: put back, the bot waits with no token; others are placed", async () => {
  const f = await householdFixture();
  const { daemon, restore } = await removedWhileBusy(f);
  try {
    await putBack(f);
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, "desk", { title: "Desk", agent: "fake-harness", key: "fake" });
    const reloaded = await callControl<{ warnings: string[] }>(f.paths.socket, "/reload");
    expect(reloaded!.warnings).toContain(`workspace ${FIXTURE.house}: bot ${FIXTURE.bot} is not started until its old VM is deleted (house doctor says how that goes)`);
    expect(f.runtime.containers.get(vmOf("desk"))?.state).toBe("running");
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("stopped"); // the old one, kept stopped
    expect(f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot)).toBe(false);
    expect(f.gateway.policy.tokens.some((entry) => entry.pet === "desk")).toBe(true);
    // Once it can go: the bot is placed on a new VM.
    restore();
    const old = identityOf(f.runtime.containers.get(vmOf(FIXTURE.bot))!);
    await callControl(f.paths.socket, "/reload");
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("running");
    expect(identityOf(f.runtime.containers.get(vmOf(FIXTURE.bot))!)).not.toBe(old);
    expect(f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot)).toBe(true);
  } finally {
    restore();
    await daemon.stop();
  }
}, 20_000);

/**
 * The fixture's daemon stopped as a removal of its bot left it: its intent proposed inside the config edit, cut off at
 * `crash`: "before" the edit was written; "unmarked" written, before Household recorded that it wrote it; "written"
 * recorded, not confirmed. Resolves to the bot's VM identity.
 */
async function cutOff(f: HouseholdFixture, crash: "before" | "unmarked" | "written") {
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  await waitFor(() => f.runtime.containers.has(vmOf(FIXTURE.bot)), 5000);
  const vm = identityOf(f.runtime.containers.get(vmOf(FIXTURE.bot))!);
  await daemon.stop();
  let ids: string[] = [];
  await new ConfigStore(f.paths.configFile, knownChannelKinds, []).removePet(FIXTURE.house, FIXTURE.bot, {
    beforeWrite: (evidence) => {
      ids = f.read((store) => new Deletions(store).propose([{ house: FIXTURE.house, pet: FIXTURE.bot, reason: "bot", role: "bot", vm }], evidence));
      if (crash === "before") throw new Error("crashed before the write");
    },
    afterWrite: () => { if (crash === "written") f.read((store) => new Deletions(store).written(ids)); },
  }).catch(() => undefined);
  return vm;
}

test("a removal cut off by a crash is settled by the evidence of its edit: before it, nothing is deleted; after it, the deletion is carried out", async () => {
  for (const crash of ["before", "written"] as const) {
    const f = await householdFixture();
    await cutOff(f, crash);
    const daemon = await f.start();
    try {
      expect(f.runtime.containers.has(vmOf(FIXTURE.bot))).toBe(crash === "before");
      expect(f.runtime.disks.has(diskOf(FIXTURE.bot))).toBe(crash === "before");
      expect(intents(f)).toEqual([]);
    } finally { await daemon.stop(); }
  }
}, 30_000);

test("a removal cut off, then the config edited by hand (the bot put back, or removed by hand): nothing is deleted, and the owner decides", async () => {
  for (const [crash, edit] of [["written", "put back"], ["before", "removed by hand"], ["unmarked", "none"]] as const) {
    const f = await householdFixture();
    const vm = await cutOff(f, crash);
    const config = new ConfigStore(f.paths.configFile, knownChannelKinds, []);
    if (edit === "put back") await putBack(f);
    if (edit === "removed by hand") await config.removePet(FIXTURE.house, FIXTURE.bot); // the very text the edit would have written
    const daemon = await f.start();
    try {
      expect(f.runtime.containers.has(vmOf(FIXTURE.bot))).toBe(true);
      expect(f.runtime.containers.get(vmOf(FIXTURE.bot))!.state).toBe(edit === "put back" ? "running" : "stopped");
      expect(f.runtime.disks.has(diskOf(FIXTURE.bot))).toBe(true);
      expect(intents(f).filter((intent) => intent.pet === FIXTURE.bot)).toMatchObject([{ vm, phase: "proposed", needsOwner: expect.stringContaining("cannot tell") }]);
      // Its sideworker, pruned with it out of the config, waits with it (held, kept), never deleted on its own.
      if (edit !== "put back") {
        expect(intents(f).filter((intent) => intent.pet === FIXTURE.worker)).toMatchObject([{ parent: FIXTURE.bot, needsOwner: expect.any(String) }]);
        expect(f.runtime.containers.get(vmOf(FIXTURE.worker))?.state).toBe("stopped");
      }
      const kept = (await callControl<StatusReport>(f.paths.socket, "/status"))!.kept!;
      expect(kept.filter((each) => each.pet === FIXTURE.bot)).toMatchObject([{ vm, deletion: { state: "needs-owner" } }]);
      // Forget: the records go (its helpers' with it); the VMs (the bot's again, or kept) are untouched.
      expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.bot}?vm=${encodeURIComponent(vm)}&action=forget`))!.status).toBe(200);
      expect(intents(f)).toEqual([]);
      expect(f.runtime.containers.has(vmOf(FIXTURE.bot))).toBe(true);
      expect(f.runtime.containers.has(vmOf(FIXTURE.worker))).toBe(true);
    } finally { await daemon.stop(); }
  }
}, 30_000);

test("Retry of a removal the owner confirms under a name put back: the old VM's token is refused before teardown, and the new VM gets a new token", async () => {
  const f = await householdFixture();
  const vm = await cutOff(f, "written");
  await putBack(f);
  const daemon = await f.start();
  const remove = f.runtime.removeContainer.bind(f.runtime);
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    const old = f.tokens.tokenFor({ house: FIXTURE.house, pet: FIXTURE.bot });
    const relay = async (token: string) => (await fetch(`${f.gateway.relayUrl}/mcp`, { method: "POST", headers: { "x-household-token": token, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).status;
    expect(await relay(old)).toBe(200);
    let atTeardown: number | undefined;
    f.runtime.removeContainer = async (name) => { if (name === vmOf(FIXTURE.bot)) atTeardown = await relay(old); return remove(name); };
    expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.bot}?vm=${encodeURIComponent(vm)}&action=retry`))!.status).toBe(200);
    await waitFor(() => intents(f).length === 0 && f.runtime.containers.has(vmOf(FIXTURE.bot)), 5000);
    expect(atTeardown).toBe(403);
    const replacement = f.tokens.tokenFor({ house: FIXTURE.house, pet: FIXTURE.bot });
    expect(replacement).not.toBe(old);
    expect(await relay(old)).toBe(403);
    expect(await relay(replacement)).toBe(200);
    expect(identityOf(f.runtime.containers.get(vmOf(FIXTURE.bot))!)).not.toBe(vm);
  } finally {
    f.runtime.removeContainer = remove;
    await daemon.stop();
  }
}, 20_000);

test("a removal that arrives while a reload is creating the VM waits for it, and deletes that VM", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  const run = f.runtime.runContainer.bind(f.runtime);
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let creating = false;
    f.runtime.runContainer = async (spec) => { if (spec.name === vmOf("desk")) { creating = true; await gate; } return run(spec); };
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, "desk", { title: "Desk", agent: "fake-harness", key: "fake" });
    const reloading = callControl(f.paths.socket, "/reload");
    await waitFor(() => creating, 5000);
    const removing = f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/desk?files=keep`);
    release();
    await reloading;
    expect(await removing).toMatchObject({ status: 200 });
    await waitFor(() => !f.runtime.containers.has(vmOf("desk")), 5000);
    expect(f.runtime.disks.has(diskOf("desk"))).toBe(false);
    expect(intents(f)).toEqual([]);
  } finally {
    f.runtime.runContainer = run;
    await daemon.stop();
  }
}, 20_000);

test("a sideworker's close asks only for its own VM: one launched for another agent under its name is kept; a close that failed finishes on a later reload", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  const remove = f.runtime.removeContainer.bind(f.runtime);
  try {
    await waitFor(() => f.runtime.containers.has(vmOf(FIXTURE.worker)), 5000);
    // Its VM cannot go now: the close fails, the record stays closing, the deletion asked.
    f.runtime.removeContainer = async (name) => { if (name === vmOf(FIXTURE.worker)) throw new Error("runtime busy"); return remove(name); };
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/sideworkers/${FIXTURE.worker}`))!.status).not.toBe(200);
    expect(f.read((store) => storedWorkers(store.agentRecords))).toMatchObject([{ name: FIXTURE.worker, closing: true }]);
    // A later reload deletes it: the close is done, no one closes it again.
    f.runtime.removeContainer = remove;
    await callControl(f.paths.socket, "/reload");
    expect(f.runtime.containers.has(vmOf(FIXTURE.worker))).toBe(false);
    await waitFor(() => f.read((store) => storedWorkers(store.agentRecords)).length === 0, 5000);
  } finally {
    f.runtime.removeContainer = remove;
    await daemon.stop();
  }

  // The VM under its name was launched for another placement (a bot's): the close asks nothing against it.
  const g = await householdFixture();
  g.runtime.output = () => "READY";
  const second = await g.start();
  try {
    await waitFor(() => g.runtime.containers.has(vmOf(FIXTURE.worker)), 5000);
    const worker = g.runtime.containers.get(vmOf(FIXTURE.worker))!;
    worker.labels["household.placement"] = `bot@${worker.labels["household.launch"]}`;
    await callControl(g.paths.socket, "/reload"); // the listing the close goes by
    expect((await g.api("DELETE", `/api/houses/${FIXTURE.house}/sideworkers/${FIXTURE.worker}`))!.status).toBe(200);
    expect(g.runtime.containers.has(vmOf(FIXTURE.worker))).toBe(true);
    expect(g.runtime.disks.has(diskOf(FIXTURE.worker))).toBe(true);
    expect(g.lines.some((line) => line.includes(`sideworker ${FIXTURE.house}/${FIXTURE.worker}: the VM under its name was launched for bot, not for it; it is not deleted`))).toBe(true);
  } finally {
    await second.stop();
  }
}, 30_000);

test("with records of what to delete it cannot read, the daemon starts and deletes nothing: no bot is removed, a helper's VM is kept, doctor says why", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  let daemon = await f.start();
  await waitFor(() => f.runtime.containers.has(vmOf(FIXTURE.worker)), 5000);
  await daemon.stop();
  f.read((store) => {
    store.set("deletions.v1", "{ half a record");
    editWorkers(store.agentRecords, (worker) => ({ ...worker, closing: true }));
  });
  daemon = await f.start();
  try {
    expect(f.runtime.containers.get(vmOf(FIXTURE.worker))?.state).toBe("stopped"); // kept, not deleted
    expect(f.runtime.disks.has(diskOf(FIXTURE.worker))).toBe(true);
    const refused = await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`);
    expect(refused!.status).toBe(400);
    expect((await new ConfigStore(f.paths.configFile, knownChannelKinds, []).load()).houses[0]!.pets.map(({ name }) => name)).toEqual([FIXTURE.bot]);
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("running");
    const status = await callControl<StatusReport>(f.paths.socket, "/status");
    expect(status!.deletionRecords).toEqual({ entries: 0, broken: true });
    expect(vmFindings(status!).some((finding) => !finding.ok && finding.text.startsWith("the records of what to delete cannot be read"))).toBe(true);
    expect(f.read((store) => store.get("deletions.v1"))).toBe("{ half a record");
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("a sideworker cannot take the name of a VM of this Household in the live inventory, nor of an agent still placed", async () => {
  const f = await householdFixture();
  // Its exec answers what the spawn asks: each path as itself (realpath), and READY for readiness.
  f.runtime.output = () => {
    const last = f.runtime.execs.at(-1) ?? "";
    return last.includes(" realpath ") ? last.slice(last.lastIndexOf(" ") + 1) : "READY";
  };
  const daemon = await f.start();
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    // A VM of this Household under sw-kept, not in any listing yet (made after the last reload).
    f.runtime.containers.set(vmOf("sw-kept"), { state: "stopped", labels: { "household.owner": "test", "household.house": FIXTURE.house, "household.pet": "sw-kept" } });
    const spawn = async (name: string) => (await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "sideworker_spawn", arguments: { name, cwd: "/home/agent/projects/one", task: "Count", cpus: 1, memoryMiB: 512, worktree: false } } })).result;
    const refused = await spawn("sw-kept");
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("taken by a VM or an agent");
    // The bot itself, gone from the YAML but still placed until the next reload.
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, "sw-desk", { title: "Desk", agent: "fake-harness", key: "fake" });
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => f.runtime.containers.has(vmOf("sw-desk")), 5000);
    f.runtime.containers.delete(vmOf("sw-desk")); // not even a VM any more: placed is enough
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).removePet(FIXTURE.house, "sw-desk");
    const placed = await spawn("sw-desk");
    expect(placed.isError).toBe(true);
    expect(placed.content[0].text).toContain("taken by a VM or an agent");
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("the config written, the record that Household wrote it not: the removal landed, and its deletion waits for the owner, never dropped", async () => {
  for (const removing of ["bot", "workspace"] as const) {
    const { deps, deletions, steps } = removal([house("work", "sibling")], [], { work: { sibling: { vm: "id:s", placement: "bot" } } });
    deps.deletions = { ...deps.deletions, written: () => { throw new Error("database is locked"); } };
    const result = removing === "bot" ? await removeBot(deps, "work", "sibling", "keep") : await removeWorkspace(deps, "work", "keep");
    expect(result).toMatchObject({ deleting: [], unconfirmed: ["sibling"] });
    expect(steps.some((step) => step.startsWith("drop"))).toBe(false);
    expect(deletions.all()).toMatchObject([{ pet: "sibling", phase: "proposed", needsOwner: expect.stringContaining("was saved in household.yaml") }]);
    expect(deletions.active()).toEqual([]);
    // What the owner is told: it was removed; the deletion waits for them.
    expect(outcomeLine("work", { pet: "sibling", vm: "needs-owner", disk: "kept" })).toBe("work/sibling: removed from the config; its VM's deletion waits for your confirmation: `house kept retry work sibling`, or `house kept rm work sibling` to keep it");
  }
});

test("what each removal says, resource by resource: never both gone unless both are", () => {
  expect([
    { pet: "a", vm: "deleted", disk: "deleted" },
    { pet: "b", vm: "deleted", disk: "kept", note: "its disk x is kept: nothing proves whose it is" },
    { pet: "c", vm: "absent", disk: "kept" },
    { pet: "d", vm: "skipped", disk: "kept", note: "its VM was replaced since it was asked" },
    { pet: "e", vm: "failed", disk: "pending", note: "runtime busy" },
    { pet: "f", vm: "deleted", disk: "deleted", files: "archived", archive: "/state/homes/archived/work/f-20261219T084218Z" },
    { pet: "g", vm: "absent", disk: "kept", files: "deleted" },
    { pet: "h", vm: "deleted", disk: "deleted", files: "pending", note: "its home is still mounted by the VMs of its sideworkers sw-a" },
    { pet: "i", vm: "failed", disk: "pending", files: "pending", note: "runtime busy" },
  ].map((outcome) => outcomeLine("work", outcome as DeletionOutcome))).toEqual([
    "work/a: its VM was deleted, its Docker disk deleted",
    "work/b: its VM was deleted, its Docker disk kept (its disk x is kept: nothing proves whose it is)",
    "work/c: its VM was gone already, its Docker disk kept",
    "work/d: its VM was not deleted (its VM was replaced since it was asked); nothing of it was removed",
    "work/e: its VM is not deleted yet (runtime busy); each reload tries again (`house kept` shows how it goes)",
    "work/f: its VM was deleted, its Docker disk deleted; its home folder is archived in /state/homes/archived/work/f-20261219T084218Z, with what the plugins that are on keep of it; its scheduled tasks, its queued messages and those plugins' data of it are cleared",
    "work/g: its VM was gone already, its Docker disk kept; its home folder is deleted; its scheduled tasks, its queued messages and the data the plugins that are on keep of it are cleared",
    "work/h: its VM was deleted, its Docker disk deleted; its files not yet (its home is still mounted by the VMs of its sideworkers sw-a): each reload tries again (`house kept` shows how it goes)",
    // Its VM not gone yet: nothing of its files was touched, and the line says so first.
    "work/i: its VM is not deleted yet (runtime busy); each reload tries again (`house kept` shows how it goes)",
  ]);
  expect(removalLines("bot 'a' removed", "work", { outcomes: [{ pet: "a", vm: "deleted", disk: "kept" }] })).toEqual(["bot 'a' removed", "work/a: its VM was deleted, its Docker disk kept"]);
  expect(removalLines("bot 'a' removed", "work", { queued: true })).toEqual(["waiting for the reload under way: the removal runs right after it (`house kept` and `house logs` say how it went)"]);
  // The plugins that are off and keep bots' data: named, what they keep finished when each is next on (§6.5).
  expect(removalLines("bot 'a' removed", "work", { outcomes: [{ pet: "a", vm: "deleted", disk: "deleted", files: "deleted" }], later: ["Notes"] })).toEqual(["bot 'a' removed", "work/a: its VM was deleted, its Docker disk deleted; its home folder is deleted; its scheduled tasks, its queued messages and the data the plugins that are on keep of it are cleared", "plugin Notes is off: what it keeps of the deleted bot is archived and cleared when it is next on (`house plugin pending <id>`)"]);
  // Given its id (as the daemon gives it): the command that lists what it keeps, as it is typed.
  expect(removalLines("bot 'a' removed", "work", { later: ["Memory"], laterPlugins: [{ id: "memory", label: "Memory" }] }).at(-1)).toBe("plugin Memory is off: what it keeps of the deleted bot is archived and cleared when it is next on (`house plugin pending memory`)");
  // A local plugin whose code was removed is said to be removed (never off): its rows wait for it to be added back.
  expect(removalLines("bot 'a' removed", "work", { later: ["Memory", "demo"], laterPlugins: [{ id: "memory", label: "Memory" }, { id: "demo", label: "demo", removed: true }] }).slice(-2)).toEqual([
    "plugin Memory is off: what it keeps of the deleted bot is archived and cleared when it is next on (`house plugin pending memory`)",
    "plugin demo was removed: what it keeps of the deleted bot is archived and cleared when it is added back (`house plugin add <folder>`)",
  ]);
});

test("the API says what became of the VM and of the disk: both deleted for a new VM's scoped disk", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  try {
    await waitFor(() => f.runtime.containers.has(vmOf(FIXTURE.bot)), 5000);
    const answer = await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`);
    // Its sideworker (its VM mounts the bot's home) goes with it.
    expect(answer).toMatchObject({ status: 200, body: { outcomes: [{ pet: FIXTURE.bot, vm: "deleted", disk: "deleted", files: "archived" }, { pet: FIXTURE.worker, vm: "deleted", disk: "deleted" }] } });
  } finally { await daemon.stop(); }
}, 20_000);

test("a disk that cannot be removed (its listing unreadable) keeps the deletion asked: the name stays held, no new VM mounts that disk", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  const removeDisk = f.runtime.removeDisk.bind(f.runtime);
  try {
    await waitFor(() => f.runtime.containers.has(vmOf(FIXTURE.bot)), 5000);
    f.runtime.removeDisk = async (name) => { if (name === diskOf(FIXTURE.bot)) throw new Error("microsandbox volume failed"); return removeDisk(name); };
    expect(await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`)).toMatchObject({ status: 200, body: { outcomes: [{ vm: "deleted", disk: "pending", files: "pending" }, { pet: FIXTURE.worker, vm: "deleted", disk: "deleted" }] } });
    await putBack(f);
    f.runtime.calls = [];
    await callControl(f.paths.socket, "/reload");
    expect(f.runtime.calls.filter((call) => call === `run ${vmOf(FIXTURE.bot)}`)).toEqual([]);
    expect(intents(f)).toMatchObject([{ pet: FIXTURE.bot, phase: "vm-gone" }]);
    f.runtime.removeDisk = removeDisk;
    await callControl(f.paths.socket, "/reload");
    expect(f.runtime.disks.has(diskOf(FIXTURE.bot))).toBe(true); // the new VM's, made after the old one went
    expect(f.runtime.calls.filter((call) => call === `rm disk ${diskOf(FIXTURE.bot)}` || call === `run ${vmOf(FIXTURE.bot)}`)).toEqual([`rm disk ${diskOf(FIXTURE.bot)}`, `run ${vmOf(FIXTURE.bot)}`]);
  } finally {
    f.runtime.removeDisk = removeDisk;
    await daemon.stop();
  }
}, 20_000);

test("revocation and teardown go by one snapshot: a deletion asked while the revocation is published waits for the next reload", async () => {
  const f = await householdFixture();
  const { daemon, scout } = await started(f);
  const reconcile = f.gateway.reconcile.bind(f.gateway);
  try {
    let armed = false, calls = 0;
    let scoutThereAtPublication: boolean | undefined;
    f.gateway.reconcile = async (...args: Parameters<typeof reconcile>) => {
      if (armed) {
        calls++;
        if (calls === 1) {
          // The revocation of the sideworker's access: meanwhile the scout run ends, and asks for its VM's deletion.
          void f.api("DELETE", `/api/houses/${FIXTURE.house}/scout-runs/${scout}`);
          await waitFor(() => intents(f).some((intent) => intent.pet === scout), 5000);
        }
        if (calls === 2) scoutThereAtPublication = f.runtime.containers.has(vmOf(scout)); // the same reload's placement
      }
      return reconcile(...args);
    };
    armed = true;
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/sideworkers/${FIXTURE.worker}`))!.status).toBe(200);
    expect(f.runtime.containers.has(vmOf(FIXTURE.worker))).toBe(false);
    expect(scoutThereAtPublication).toBe(true); // not in the snapshot: not deleted by that reload
    // Its own reload deletes it.
    await waitFor(() => !f.runtime.containers.has(vmOf(scout)), 5000);
  } finally {
    f.gateway.reconcile = reconcile;
    await daemon.stop();
  }
}, 30_000);

test("a sideworker is admitted on the reload queue: a bot a running reload places under its name, gone from the YAML since, keeps it", async () => {
  const f = await householdFixture();
  f.runtime.output = () => {
    const last = f.runtime.execs.at(-1) ?? "";
    return last.includes(" realpath ") ? last.slice(last.lastIndexOf(" ") + 1) : "READY";
  };
  const daemon = await f.start();
  const reconcile = f.gateway.reconcile.bind(f.gateway);
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    // The reload holds before it publishes (and so before its candidates are placed).
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let holding = false;
    f.gateway.reconcile = async (...args: Parameters<typeof reconcile>) => { if (!holding) { holding = true; await gate; } return reconcile(...args); };
    const config = new ConfigStore(f.paths.configFile, knownChannelKinds, []);
    await config.addPet(FIXTURE.house, "sw-x", { title: "X", agent: "fake-harness", key: "fake" });
    const reloading = callControl(f.paths.socket, "/reload");
    await waitFor(() => holding, 5000);
    // Out of the YAML while that reload still places it: the spawn reads a config without it, nothing placed yet.
    await config.removePet(FIXTURE.house, "sw-x");
    const spawning = f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "sideworker_spawn", arguments: { name: "sw-x", cwd: "/home/agent/projects/one", task: "Count", cpus: 1, memoryMiB: 512, worktree: false } } });
    await Bun.sleep(200);
    release();
    await reloading;
    const answer = (await spawning).result;
    expect(answer.isError).toBe(true);
    expect(answer.content[0].text).toContain("taken by a VM or an agent");
    expect(f.read((store) => storedWorkers(store.agentRecords)).map(({ name }) => name)).toEqual([FIXTURE.worker]);
  } finally {
    f.gateway.reconcile = reconcile;
    await daemon.stop();
  }
}, 30_000);

test("a removal waiting for the owner holds its helpers too: no cleanup deletes them, none is placed; the owner's Retry deletes them with it", async () => {
  for (const removing of ["workspace", "bot"] as const) {
    const f = await householdFixture();
    const { daemon, scout } = await started(f);
    // The config is written, the record that Household wrote it is not.
    const written = spyOn(Deletions.prototype, "written").mockImplementation(() => { throw new Error("database is locked"); });
    try {
      const path = removing === "workspace" ? `/api/houses/${FIXTURE.house}?files=keep` : `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`;
      const answer = await f.api("DELETE", path);
      expect(answer).toMatchObject({ status: 200, body: { unconfirmed: expect.arrayContaining([FIXTURE.bot]) } });
      written.mockRestore();
      // Reloads prune the sideworker (its bot or workspace is gone) and would place the scout run, still running: their
      // VMs stay, stopped, with no token, and none is deleted.
      await callControl(f.paths.socket, "/reload");
      await callControl(f.paths.socket, "/reload");
      for (const pet of [FIXTURE.bot, FIXTURE.worker, scout]) {
        expect(f.runtime.containers.get(vmOf(pet))?.state).toBe("stopped");
        expect(f.runtime.disks.has(diskOf(pet))).toBe(pet !== scout); // a scout has none
        expect(f.gateway.policy.tokens.some((entry) => entry.pet === pet)).toBe(false);
      }
      expect(intents(f)).toEqual(expect.arrayContaining([
        expect.objectContaining({ pet: FIXTURE.bot, needsOwner: expect.any(String) }),
        expect.objectContaining({ pet: FIXTURE.worker, needsOwner: expect.any(String) }),
        expect.objectContaining({ pet: scout, needsOwner: expect.any(String) }),
      ]));
      expect(intents(f).every((intent) => intent.needsOwner !== undefined)).toBe(true);
      // The owner confirms the bot's removal: its VM goes, and the helpers held with it (for a workspace, each VM's own
      // record is confirmed one by one).
      const retry = async (pet: string) => {
        const vm = intents(f).find((intent) => intent.pet === pet)!.vm!;
        expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${pet}?vm=${encodeURIComponent(vm)}&action=retry`))!.status).toBe(200);
      };
      // From here on: every launch, and every token published.
      f.runtime.calls = [];
      const published = new Set<string>();
      const reconcile = f.gateway.reconcile.bind(f.gateway);
      f.gateway.reconcile = async (...args: Parameters<typeof reconcile>) => { const result = await reconcile(...args); for (const token of result.tokens) published.add(token.pet); return result; };
      await retry(FIXTURE.bot);
      if (removing === "workspace") {
        expect(f.runtime.containers.has(vmOf(FIXTURE.worker))).toBe(true); // its own record still waits
        await retry(FIXTURE.worker);
        await retry(scout);
      }
      await waitFor(() => [FIXTURE.bot, FIXTURE.worker, scout].every((pet) => !f.runtime.containers.has(vmOf(pet))), 5000);
      // The scout run is over: never placed again, not even by the reload that deleted it; it never got a token back.
      await callControl(f.paths.socket, "/reload");
      expect(f.runtime.containers.has(vmOf(scout))).toBe(false);
      expect(f.runtime.calls.filter((call) => call === `run ${vmOf(scout)}`)).toEqual([]);
      expect(published.has(scout)).toBe(false);
      f.gateway.reconcile = reconcile;
    } finally {
      written.mockRestore();
      await daemon.stop();
    }
  }
}, 60_000);

test("a workspace removed (its mark failing) and restored before the owner's Retry: its helpers' VMs go for good, the scout run ends; its bot runs", async () => {
  // "pruned": a reload prunes the sideworker's record before the workspace is back; "survives": it is back first.
  for (const variant of ["pruned", "survives"] as const) {
    const f = await householdFixture();
    const { daemon, scout } = await started(f);
    const before = readFileSync(f.paths.configFile, "utf8");
    // The config is written, the record that Household wrote it is not; "survives": the workspace is back by hand at
    // once, before the removal's own reload can prune the sideworker's record.
    const written = spyOn(Deletions.prototype, "written").mockImplementation(() => {
      if (variant === "survives") writeFileSync(f.paths.configFile, before);
      throw new Error("database is locked");
    });
    const reconcile = f.gateway.reconcile.bind(f.gateway);
    try {
      expect(await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=keep`)).toMatchObject({ status: 200, body: { unconfirmed: expect.arrayContaining([FIXTURE.bot, FIXTURE.worker, scout]) } });
      written.mockRestore();
      if (variant === "pruned") await callControl(f.paths.socket, "/reload");
      // Restored by hand, the scout run still active: the records still wait for the owner, recorded by what each VM is.
      writeFileSync(f.paths.configFile, before);
      await callControl(f.paths.socket, "/reload");
      const workers = () => f.read((store) => storedWorkers(store.agentRecords).map(({ name }) => name));
      expect(workers()).toEqual(variant === "pruned" ? [] : [FIXTURE.worker]);
      expect(intents(f).map(({ pet, reason, role }) => `${pet}:${reason}:${role}`).sort()).toEqual([`${FIXTURE.bot}:workspace:bot`, `${FIXTURE.worker}:workspace:sideworker`, `${scout}:workspace:scout`].sort());
      expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("running"); // the restored workspace's bot runs
      for (const pet of [FIXTURE.worker, scout]) {
        expect(f.runtime.containers.get(vmOf(pet))?.state).toBe("stopped");
        expect(f.gateway.policy.tokens.some((entry) => entry.pet === pet)).toBe(false);
      }
      // From here on: every launch, and every token published.
      f.runtime.calls = [];
      const published = new Set<string>();
      f.gateway.reconcile = async (...args: Parameters<typeof reconcile>) => { const result = await reconcile(...args); for (const token of result.tokens) published.add(token.pet); return result; };
      for (const pet of [scout, FIXTURE.worker]) {
        const vm = intents(f).find((intent) => intent.pet === pet)!.vm!;
        expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${pet}?vm=${encodeURIComponent(vm)}&action=retry`))!.status).toBe(200);
      }
      // The bot's removal took its files: never put in force while a bot of its name is in the config (that one's files
      // would go). Its owner forgets it; the bot keeps its VM, files and memory.
      await forgetRestoredBot(f);
      await waitFor(() => intents(f).length === 0, 5000);
      await callControl(f.paths.socket, "/reload");
      await callControl(f.paths.socket, "/reload");
      // The helpers: deleted, not launched again, no token; the worker's record is gone and the scout run is over.
      for (const pet of [FIXTURE.worker, scout]) {
        expect(f.runtime.containers.has(vmOf(pet))).toBe(false);
        expect(f.runtime.calls.filter((call) => call === `run ${vmOf(pet)}`)).toEqual([]);
        expect(published.has(pet)).toBe(false);
      }
      expect(workers()).toEqual([]);
      expect(f.read((store) => storedRuns(store.agentRecords).find((run) => run.id === scout)!.status)).toBe("cancelled");
      if (variant === "survives") expect(f.lines.some((line) => line.includes(`sideworker ${FIXTURE.house}/${FIXTURE.worker} closed: its VM was deleted (your human removed it)`))).toBe(true);
      // The bot: its VM untouched, running, with a token.
      expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("running");
      expect(f.runtime.calls.filter((call) => call === `run ${vmOf(FIXTURE.bot)}` || call === `rm ${vmOf(FIXTURE.bot)}`)).toEqual([]);
      expect(published.has(FIXTURE.bot)).toBe(true);
    } finally {
      written.mockRestore();
      f.gateway.reconcile = reconcile;
      await daemon.stop();
    }
  }
}, 60_000);

/**
 * The fixture with its workspace removed (the record that Household wrote it failing) and put back at once, so the
 * sideworker's record and the scout run survive, live, their VMs' deletions waiting for the owner.
 */
async function restoredWithLiveHelpers(f: HouseholdFixture) {
  const { daemon, scout } = await started(f);
  const before = readFileSync(f.paths.configFile, "utf8");
  const written = spyOn(Deletions.prototype, "written").mockImplementation(() => { writeFileSync(f.paths.configFile, before); throw new Error("database is locked"); });
  try { expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=keep`))!.status).toBe(200); } finally { written.mockRestore(); }
  await callControl(f.paths.socket, "/reload");
  return { daemon, scout };
}
/** Every write of the agents' records whose role `when` names throws (a full or locked database), until restored. */
function failAgentWrites(when: (role: string) => boolean): { mockRestore(): void } {
  const { insert, update, delete: remove } = SqliteAgentRecords.prototype;
  const spies = [
    spyOn(SqliteAgentRecords.prototype, "insert").mockImplementation(function (this: SqliteAgentRecords, identity, projection, data) {
      if (when(identity.role)) throw new Error("disk full");
      return insert.call(this, identity, projection, data);
    }),
    spyOn(SqliteAgentRecords.prototype, "update").mockImplementation(function (this: SqliteAgentRecords, agentId, projection, data) {
      if (when(this.get(agentId)?.role ?? "")) throw new Error("disk full");
      return update.call(this, agentId, projection, data);
    }),
    spyOn(SqliteAgentRecords.prototype, "delete").mockImplementation(function (this: SqliteAgentRecords, agentId) {
      if (when(this.get(agentId)?.role ?? "")) throw new Error("disk full");
      return remove.call(this, agentId);
    }),
  ];
  return { mockRestore: () => { for (const spy of spies) spy.mockRestore(); } };
}
const workerRecords = (f: HouseholdFixture) => f.read((store) => storedWorkers(store.agentRecords).map(({ name }) => name));
const scoutStatus = (f: HouseholdFixture, id: string) => f.read((store) => storedRuns(store.agentRecords).find((run) => run.id === id)!.status);
/** The restored bot's removal, which took its files: its Retry refused while it is in the config; forgotten instead. */
const forgetRestoredBot = async (f: HouseholdFixture) => {
  const vm = intents(f).find((intent) => intent.pet === FIXTURE.bot)!.vm!;
  expect(await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.bot}?vm=${encodeURIComponent(vm)}&action=retry`)).toMatchObject({ status: 409, body: { error: `${FIXTURE.house}/${FIXTURE.bot} is a bot in the config: remove it with \`house bot remove\` and choose what happens to its files` } });
  expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.bot}?vm=${encodeURIComponent(vm)}&action=forget`))!.status).toBe(200);
};
const retryAll = async (f: HouseholdFixture, names: string[]) => {
  for (const pet of names) {
    const vm = intents(f).find((intent) => intent.pet === pet)!.vm!;
    expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${pet}?vm=${encodeURIComponent(vm)}&action=retry`))!.status).toBe(200);
  }
};

test("a helper is retired before its deletion is done: its record failing to be written keeps the deletion in force, and nothing comes back", async () => {
  const f = await householdFixture();
  const { daemon, scout } = await restoredWithLiveHelpers(f);
  const failing = failAgentWrites(() => true);
  const reconcile = f.gateway.reconcile.bind(f.gateway);
  try {
    expect(workerRecords(f)).toEqual([FIXTURE.worker]);
    f.runtime.calls = [];
    const published = new Set<string>();
    f.gateway.reconcile = async (...args: Parameters<typeof reconcile>) => { const result = await reconcile(...args); for (const token of result.tokens) published.add(token.pet); return result; };
    await retryAll(f, [FIXTURE.worker, scout]);
    await callControl(f.paths.socket, "/reload");
    await callControl(f.paths.socket, "/reload");
    // Their VMs went; their records could not be retired: the deletions stay in force, the names held.
    expect(intents(f).filter((intent) => intent.pet === FIXTURE.worker || intent.pet === scout)).toMatchObject([
      { phase: "vm-gone", failure: expect.stringContaining("disk full") }, { phase: "vm-gone", failure: expect.stringContaining("disk full") },
    ]);
    expect(workerRecords(f)).toEqual([FIXTURE.worker]);
    for (const pet of [FIXTURE.worker, scout]) {
      expect(f.runtime.containers.has(vmOf(pet))).toBe(false);
      expect(f.runtime.calls.filter((call) => call === `run ${vmOf(pet)}`)).toEqual([]);
      expect(published.has(pet)).toBe(false);
    }
    // Writable again: the next reload retires them, then clears the deletions; still nothing comes back.
    failing.mockRestore();
    await callControl(f.paths.socket, "/reload");
    await callControl(f.paths.socket, "/reload");
    expect(intents(f).filter((intent) => intent.pet === FIXTURE.worker || intent.pet === scout)).toEqual([]);
    expect(workerRecords(f)).toEqual([]);
    expect(scoutStatus(f, scout)).toBe("cancelled");
    for (const pet of [FIXTURE.worker, scout]) {
      expect(f.runtime.calls.filter((call) => call === `run ${vmOf(pet)}`)).toEqual([]);
      expect(published.has(pet)).toBe(false);
    }
  } finally {
    failing.mockRestore();
    f.gateway.reconcile = reconcile;
    await daemon.stop();
  }
}, 30_000);

test("a crash between a helper's retirement and its deletion's end: a new daemon over the same store ends it, and nothing comes back", async () => {
  const f = await householdFixture();
  const first = await restoredWithLiveHelpers(f);
  // The helpers retired, then the daemon "crashes" before it records their deletions done.
  const done = spyOn(Deletions.prototype, "done").mockImplementation(() => { throw new Error("crashed"); });
  try {
    await retryAll(f, [FIXTURE.worker, first.scout]);
    await waitFor(() => !f.runtime.containers.has(vmOf(FIXTURE.worker)) && !f.runtime.containers.has(vmOf(first.scout)), 5000);
    expect(workerRecords(f)).toEqual([]);
    expect(intents(f).filter((intent) => intent.pet === FIXTURE.worker || intent.pet === first.scout).map(({ phase }) => phase)).toEqual(["vm-gone", "vm-gone"]);
  } finally {
    done.mockRestore();
    await first.daemon.stop();
  }
  f.runtime.calls = [];
  const daemon = await f.start();
  try {
    await callControl(f.paths.socket, "/reload");
    expect(intents(f).filter((intent) => intent.pet === FIXTURE.worker || intent.pet === first.scout)).toEqual([]);
    expect(workerRecords(f)).toEqual([]);
    expect(scoutStatus(f, first.scout)).toBe("cancelled");
    for (const pet of [FIXTURE.worker, first.scout]) {
      expect(f.runtime.calls.filter((call) => call === `run ${vmOf(pet)}`)).toEqual([]);
      expect(f.gateway.policy.tokens.some((entry) => entry.pet === pet)).toBe(false);
    }
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("a prune that cannot be written keeps the worker's record; Retry and a restart retire it before its deletion is done, and nothing comes back", async () => {
  const f = await householdFixture();
  const { daemon } = await started(f);
  // The workspace removed, its mark failing (its VMs wait for the owner), and the sideworker's prune failing too.
  const written = spyOn(Deletions.prototype, "written").mockImplementation(() => { throw new Error("database is locked"); });
  const failing = failAgentWrites((role) => role === "sideworker");
  try {
    await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=keep`);
    written.mockRestore();
    expect(workerRecords(f)).toEqual([FIXTURE.worker]); // on disk still
    // The owner retries the worker's deletion; the prune still cannot be written, so the reload after it fails.
    const vm = intents(f).find((intent) => intent.pet === FIXTURE.worker)!.vm!;
    expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.worker}?vm=${encodeURIComponent(vm)}&action=retry`))!.body).toMatchObject({ error: expect.stringContaining("could not apply") });
    await callControl(f.paths.socket, "/reload").catch(() => undefined);
    expect(workerRecords(f)).toEqual([FIXTURE.worker]);
    expect(intents(f).some((intent) => intent.pet === FIXTURE.worker)).toBe(true); // never cleared with the record on disk
  } finally {
    written.mockRestore();
    failing.mockRestore();
    await daemon.stop();
  }
  // A restart over the same store, writable again: the record goes first, then the deletion is done.
  const doneWithRecordOnDisk: string[] = [];
  const done = Deletions.prototype.done;
  const watching = spyOn(Deletions.prototype, "done").mockImplementation(function (this: Deletions, id: string) {
    if (this.all().find((intent) => intent.id === id)?.pet === FIXTURE.worker && workerRecords(f).includes(FIXTURE.worker)) doneWithRecordOnDisk.push(id);
    return done.call(this, id);
  });
  f.runtime.calls = [];
  const restarted = await f.start();
  try {
    await callControl(f.paths.socket, "/reload");
    expect(workerRecords(f)).toEqual([]);
    expect(intents(f).some((intent) => intent.pet === FIXTURE.worker)).toBe(false);
    expect(doneWithRecordOnDisk).toEqual([]);
    expect(f.runtime.containers.has(vmOf(FIXTURE.worker))).toBe(false);
    expect(f.runtime.calls.filter((call) => call === `run ${vmOf(FIXTURE.worker)}`)).toEqual([]);
    expect(f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.worker)).toBe(false);
  } finally {
    watching.mockRestore();
    await restarted.stop();
  }
}, 30_000);

test("a scout is retired with one write: its cleanup's later writes failing neither revive it nor keep its deletion from being done", async () => {
  const f = await householdFixture();
  const { daemon, scout } = await restoredWithLiveHelpers(f);
  let runWrites = 0;
  // The run's retirement is written; every later write of the runs (its cleanup) fails.
  const failing = failAgentWrites((role) => role === "scout" && ++runWrites > 1);
  const reconcile = f.gateway.reconcile.bind(f.gateway);
  try {
    f.runtime.calls = [];
    const published = new Set<string>();
    f.gateway.reconcile = async (...args: Parameters<typeof reconcile>) => { const result = await reconcile(...args); for (const token of result.tokens) published.add(token.pet); return result; };
    await retryAll(f, [scout]);
    await waitFor(() => !intents(f).some((intent) => intent.pet === scout), 5000);
    await callControl(f.paths.socket, "/reload");
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => runWrites > 1, 5000); // its cleanup did try to write, and failed
    // Writable again, and nothing held any more (its bot's and its worker's removals confirmed too): reloads place what
    // memory says; the run stays ended.
    failing.mockRestore();
    await retryAll(f, [FIXTURE.worker]);
    await forgetRestoredBot(f);
    await waitFor(() => intents(f).length === 0, 5000);
    await callControl(f.paths.socket, "/reload");
    await callControl(f.paths.socket, "/reload");
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("running"); // placed again: nothing else is held back
    expect(scoutStatus(f, scout)).toBe("cancelled");
    expect(f.runtime.containers.has(vmOf(scout))).toBe(false);
    expect(f.runtime.calls.filter((call) => call === `run ${vmOf(scout)}`)).toEqual([]);
    expect(published.has(scout)).toBe(false);
  } finally {
    failing.mockRestore();
    f.gateway.reconcile = reconcile;
    await daemon.stop();
  }
}, 30_000);

test("a bot taken out by hand whose VM is gone, or whose deletion ended with its disk kept: `bot remove` records one for its files alone; with nothing left of it, the name is unknown", async () => {
  const { deps, steps, deletions } = removal([house("work", "sibling")]);
  // Its VM deleted from the list before, its legacy disk kept: nothing to retry; its files are still there.
  const vmOnly = deletions.request("work", "desk", "bot", "bot", "id:d");
  deletions.keepDisk(vmOnly, "household.work.desk.docker");
  deps.leftBehind = async (_house, pet) => pet === "desk";
  expect(await removeBot(deps, "work", "desk", "delete")).toMatchObject({ deleting: ["desk"] });
  expect(steps.at(-1)).toBe('requestFiles ["work","desk","delete",null,null,"pending"]');
  expect(deletions.active()).toMatchObject([{ pet: "desk", files: "delete", phase: "asked" }]);
  expect(deletions.active()[0]!.vm).toBeUndefined();
  expect(deletions.all().find((intent) => intent.id === vmOnly)).toMatchObject({ diskKept: "household.work.desk.docker" }); // still the owner's to forget
  // Asked again: the same one; another choice now is refused, as it may be going already.
  await removeBot(deps, "work", "desk", "delete");
  expect(deletions.active()).toHaveLength(1);
  await expect(removeBot(deps, "work", "desk", "keep")).rejects.toThrow("is being deleted with its files deleted already");
  await expect(removeBot(deps, "work", "nobody", "keep")).rejects.toThrow("workspace 'work' has no bot 'nobody'");
});

test("what is set aside is swept only once its move is recorded as done, or its deletion is over; with the records unreadable, nothing", () => {
  const store = new SqliteStore(":memory:");
  const deletions = new Deletions(store, () => 1, ids());
  const id = deletions.request("work", "sibling", "bot", "bot", "id:s", "delete");
  deletions.markAside(id);
  deletions.markAside(`${id}-sw-one`);
  expect(deletions.removable()).toEqual([]); // set aside, or about to be: not yet
  deletions.markMoved([id]);
  expect(deletions.removable()).toEqual([id]);
  deletions.done(id); // over: nothing can set the rest aside any more
  expect(deletions.removable()).toEqual([id, `${id}-sw-one`]);
  deletions.clearAsides([id]);
  expect(deletions.asides()).toEqual([{ name: `${id}-sw-one` }]);
  store.set("deletions.v1", "not json");
  expect(new Deletions(store).removable()).toBeUndefined();
});

// B15: an upgrade from v0.16 finds the agents' records under the old keys; core's first migration moves them, and
// whatever was under way goes on as on any restart.
test("an upgrade with a scout run running and a sideworker closing: both are deleted after it, as on any restart", async () => {
  const f = await householdFixture();
  const first = await started(f);
  await first.daemon.stop();
  f.read((store) => editWorkers(store.agentRecords, (worker) => ({ ...worker, closing: true })));
  backToV016(f.paths.database);
  const daemon = await f.start();
  try {
    for (const pet of [first.scout, FIXTURE.worker]) expect([pet, f.runtime.containers.has(vmOf(pet)), f.runtime.disks.has(diskOf(pet))]).toEqual([pet, false, false]);
    expect(intents(f)).toEqual([]);
    expect(f.read((store) => [storedWorkers(store.agentRecords), storedRuns(store.agentRecords).map(({ id, status }) => [id, status])])).toEqual([[], [[first.scout, "cancelled"]]]);
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("running");
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("a sideworker's deletion asked before the upgrade (its VM could not go then) is carried out after it, bound to its incarnation", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  const remove = f.runtime.removeContainer.bind(f.runtime);
  await waitFor(() => f.runtime.containers.has(vmOf(FIXTURE.worker)), 5000);
  const worker = f.read((store) => store.incarnations.current(FIXTURE.house, FIXTURE.worker))!;
  try {
    f.runtime.removeContainer = async (name) => { if (name === vmOf(FIXTURE.worker)) throw new Error("runtime busy"); return remove(name); };
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/sideworkers/${FIXTURE.worker}`))!.status).not.toBe(200);
  } finally {
    f.runtime.removeContainer = remove;
    await daemon.stop();
  }
  expect(intents(f).map(({ pet, role }) => `${pet}:${role}`)).toEqual([`${FIXTURE.worker}:sideworker`]);
  backToV016(f.paths.database);
  const again = await f.start();
  try {
    await callControl(f.paths.socket, "/reload");
    expect(f.runtime.containers.has(vmOf(FIXTURE.worker))).toBe(false);
    await waitFor(() => f.read((store) => storedWorkers(store.agentRecords)).length === 0, 5000);
    expect(intents(f)).toEqual([]);
    expect(f.read((store) => store.incarnations.byId(worker.id)?.retired)).toBeDefined();
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("running");
  } finally {
    await again.stop();
  }
}, 20_000);

test("a sideworker cut off mid-start by the upgrade starts after it: its task goes to it once, and once only across another restart", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  f.read((store) => editWorkers(store.agentRecords, (worker) => ({ ...worker, starting: { task: "UPGRADE_TASK" } })));
  backToV016(f.paths.database);
  const tasks = () => {
    const db = new Database(f.paths.database, { readonly: true });
    try { return db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM messages WHERE pet = ? AND text LIKE '%UPGRADE_TASK%'").get(FIXTURE.worker)!.n; } finally { db.close(); }
  };
  const daemon = await f.start();
  try {
    await waitFor(() => f.read((store) => storedWorkers(store.agentRecords)[0]?.starting === undefined), 10_000);
    expect(tasks()).toBe(1);
    expect(f.read((store) => store.agentRecords.list("sideworker").map(({ state }) => state))).toEqual(["active"]);
  } finally { await daemon.stop(); }
  const again = await f.start();
  try {
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    expect(tasks()).toBe(1);
  } finally { await again.stop(); }
}, 30_000);

test("records the upgrade could not read are in the status (house doctor) until the owner drops them through the API; the rest moved", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  backToV016(f.paths.database);
  const raw = new Database(f.paths.database);
  raw.run("UPDATE state SET value = 'not a list' WHERE key = 'scouts.runs.v1'");
  raw.close();
  const status = async () => (await callControl<StatusReport>(f.paths.socket, "/status"))!.unreadableAgents;
  const daemon = await f.start();
  try {
    expect(await status()).toBe(1);
    expect(f.read((store) => storedWorkers(store.agentRecords).map(({ name }) => name))).toEqual([FIXTURE.worker]);
    expect((await f.api("DELETE", "/api/unreadable-agents"))!.body).toEqual({ forgotten: 1 });
    expect(await status()).toBeUndefined();
    expect((await f.api("DELETE", "/api/unreadable-agents"))!.body).toEqual({ forgotten: 0 });
  } finally { await daemon.stop(); }
}, 20_000);
