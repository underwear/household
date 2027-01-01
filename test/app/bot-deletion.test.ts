// Deleting a bot deletes its data (B6): once its VM is confirmed gone, its memory, scheduled tasks, queue and last
// place go, and its home is archived (with its memory as memory.md) or deleted, as the owner chose; each step is
// recorded, so a crash anywhere resumes, and a bot added again under the name inherits nothing.
import { journalOf } from "../plugins/inbox-kit";
import { knownChannelKinds } from "../../src/app/kinds";
import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DashboardLink, StatusReport } from "../../src/app/daemon";
import { Deletions, keptVmLine, type DeletionIntent, type KeptVm } from "../../src/app/deletions";
import { Delivery } from "../../src/app/delivery";
import { vmFindings } from "../../src/app/doctor";
import { KV_CATALOG, PLUGIN_AND_CHANNEL_STATE } from "../../src/app/kv-catalog";
import { HostNetworkPlane } from "../../src/app/host-network-plane";
import { identityOf } from "../../src/app/pet-plane";
import { Sideworkers } from "../../src/app/sideworkers";
import { houseInboxSchema } from "../../src/core/house-inboxes";
import { petScopedDisk, petVolume } from "../../src/core/names";
import { parseDocument } from "yaml";
import { ConfigStore } from "../../src/infra/config-store";
import { callControl } from "../../src/infra/control-socket";
import { HomeArchive } from "../../src/infra/home-archive";
import { PetInstructions } from "../../src/infra/pet-instructions";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { waitFor } from "../helpers";
import { ref, text } from "./fake-channel";
import { FAKE_HARNESS, fakeHarness, FIXTURE, FIXTURE_CHANNEL, FIXTURE_CONNECTION, fixtureDatabase, householdFixture, type HouseholdFixture } from "./household-fixture";
import { CONNECTOR_MARK } from "../../src/core/connector-lists";
import { setWorkers, storedWorkers } from "../agent-records-helpers";
import { cronsOf } from "../cron-rows";

const vmOf = (pet: string) => `household.${FIXTURE.house}.${pet}`;
const homes = (f: HouseholdFixture) => join(f.paths.stateDir, "homes");
const homeOf = (f: HouseholdFixture, pet: string = FIXTURE.bot) => join(homes(f), petVolume(FIXTURE.house, pet));
const intents = (f: HouseholdFixture) => f.read((store) => JSON.parse(store.get("deletions.v1") ?? "[]") as DeletionIntent[]);
/** The archives of the workspace's homes, by folder name. */
const archives = (f: HouseholdFixture) => { const root = join(homes(f), "archived", FIXTURE.house); return existsSync(root) ? readdirSync(root).sort() : []; };
const archived = (f: HouseholdFixture, name: string) => join(homes(f), "archived", FIXTURE.house, name);
const instructions = (pet: string) => `Instructions of the deleted ${pet}.`;

/** What the bot's name holds in the records now. */
/** The bot's memory rows (entries that are not deleted, and the core note's history), as the plugin's tables hold them. */
const memoryRows = (f: HouseholdFixture, pet: string) => {
  const db = new Database(fixtureDatabase(f.paths.stateDir), { readonly: true });
  try {
    const count = (sql: string) => db.query<{ n: number }, [string, string]>(sql).get(FIXTURE.house, pet)!.n;
    return count("SELECT count(*) AS n FROM pet_memory WHERE house=? AND pet=? AND value IS NOT NULL") + count("SELECT count(*) AS n FROM pet_memory_history WHERE house=? AND pet=? AND key='core'");
  } finally { db.close(); }
};
const held = (f: HouseholdFixture, pet: string = FIXTURE.bot) => f.read((store) => ({
  crons: cronsOf(store).view(FIXTURE.house, pet).jobs.length,
  memory: memoryRows(f, pet),
  queue: store.unfinished(FIXTURE.house, pet).length,
  lastPlace: store.get(`chat.last-place.${FIXTURE.house}/${pet}`) ?? null,
}));
const NOTHING = { crons: 0, memory: 0, queue: 0, lastPlace: null };

/** The fixture's harness keeps its instructions in its workspace, so the admin's editor writes into the bot's home. */
function withInstructions(f: HouseholdFixture) {
  f.agents.set(FAKE_HARNESS, { ...fakeHarness(), workspaceInstructionsFile: "AGENTS.md", workspaceSkillsDirectory: ".claude/skills" });
  f.runtime.output = () => "READY";
}

/**
 * What a bot that ran leaves, made by the producers that make it: its memory (the admin's memory editor, as the bot's
 * own tool writes it), a file in its home (the admin's instructions editor), a scheduled task (the store, as the
 * fixture's is). The fixture's bot has a queued message and a last place already. The home folder itself is made as
 * the runtime makes it when the VM is created (the fake runtime makes none).
 */
async function ran(f: HouseholdFixture, pet: string = FIXTURE.bot) {
  mkdirSync(homeOf(f, pet), { recursive: true, mode: 0o700 });
  for (const [key, value] of [["core", `${pet} keeps the notes.`], ["projects.b6", "Deletion keeps or deletes the files."]]) {
    expect((await f.api("PUT", `/api/houses/${FIXTURE.house}/pets/${pet}/memory`, { key, value, revision: 0 }))!.status).toBe(200);
  }
  const read = await f.api("GET", `/api/houses/${FIXTURE.house}/pets/${pet}/instructions`);
  expect(read!.status).toBe(200);
  expect((await f.api("PUT", `/api/houses/${FIXTURE.house}/pets/${pet}/instructions`, { content: instructions(pet), revision: (read!.body as { revision: string }).revision }))!.status).toBe(200);
  expect(readFileSync(join(homeOf(f, pet), "work", "AGENTS.md"), "utf8")).toBe(instructions(pet));
  if (pet !== FIXTURE.bot) f.read((store) => { cronsOf(store).create(FIXTURE.house, pet, { name: "Notes", body: "Read them.", cron: "0 9 * * *" }, Date.now(), null); });
}

async function running(f: HouseholdFixture) {
  withInstructions(f);
  const daemon = await f.start();
  await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
  await ran(f);
  expect(held(f)).toMatchObject({ crons: 1, memory: 3, queue: 1, lastPlace: `pet:${FIXTURE.bot}@${FIXTURE_CHANNEL}` });
  return daemon;
}

/** The archive of the bot's home: its home's files and its memory, exported. */
function expectArchive(f: HouseholdFixture) {
  const [archive, ...more] = archives(f);
  expect(more).toEqual([]);
  expect(archive).toMatch(new RegExp(`^${FIXTURE.bot}-\\d{8}T\\d{6}Z$`));
  expect(readFileSync(join(archived(f, archive!), "home", "work", "AGENTS.md"), "utf8")).toBe(instructions(FIXTURE.bot));
  const memory = readFileSync(join(archived(f, archive!), "memory.md"), "utf8");
  expect(memory).toContain(`# Memory of bot ${FIXTURE.bot} (workspace ${FIXTURE.house})`);
  expect(memory).toContain(`## core\n\n_Revision 1, written `);
  expect(memory).toContain(`${FIXTURE.bot} keeps the notes.`);
  expect(memory).toContain("## projects.b6");
  expect(memory).toContain("Deletion keeps or deletes the files.");
}

/** The bot added again under its name, by hand, and placed: it starts with nothing of the deleted one's. */
async function addedAgain(f: HouseholdFixture) {
  await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
  await callControl(f.paths.socket, "/reload");
  await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
  expect(held(f)).toEqual(NOTHING);
  expect(((await f.api("GET", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/memory`))!.body as { entries: unknown[] }).entries).toEqual([]);
  // Its home is a new, empty one: its instructions are Household's default, not the deleted bot's.
  const read = await f.api("GET", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/instructions`);
  expect(read!.status).toBe(200);
  expect(JSON.stringify(read!.body)).not.toContain(instructions(FIXTURE.bot));
  expect(readFileSync(join(homeOf(f), ".household", "AGENTS.md"), "utf8")).not.toContain(instructions(FIXTURE.bot));
}

test("deleting a bot keeping its files: its home and memory archived, its memory, tasks, queue and last place gone; added again, it starts empty", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    const answer = await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`);
    expect(answer).toMatchObject({ status: 200, body: { outcomes: [{ pet: FIXTURE.bot, vm: "deleted", disk: "deleted", files: "archived", archive: expect.stringContaining(join("homes", "archived", FIXTURE.house, `${FIXTURE.bot}-`)) }, { pet: FIXTURE.worker }] } });
    expect(f.runtime.containers.has(vmOf(FIXTURE.bot))).toBe(false);
    expectArchive(f);
    expect(existsSync(homeOf(f))).toBe(false);
    expect(held(f)).toEqual(NOTHING);
    expect(intents(f)).toEqual([]);
    await addedAgain(f);
    // The archive is never attached to it.
    expectArchive(f);
  } finally { await daemon.stop(); }
}, 30_000);

test("deleting a bot deleting its files: its home is gone, and nothing of it is archived", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    expect(await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`)).toMatchObject({ status: 200, body: { outcomes: [{ pet: FIXTURE.bot, files: "deleted" }, { pet: FIXTURE.worker }] } });
    expect(existsSync(homeOf(f))).toBe(false);
    expect(archives(f)).toEqual([]);
    await waitFor(() => readdirSync(join(homes(f), ".deleting")).length === 0, 5000); // removed in the background
    expect(held(f)).toEqual(NOTHING);
    expect(intents(f)).toEqual([]);
    await addedAgain(f);
  } finally { await daemon.stop(); }
}, 30_000);

/** Makes `method` of `prototype` throw for the fixture's bot's intent (or for any call, `all`): a crash there. */
function crashAt<T extends object, K extends keyof T>(prototype: T, method: K, how: "before" | "after" = "before", only: (self: T, args: unknown[]) => boolean = () => true) {
  const original = prototype[method] as (...args: unknown[]) => unknown;
  return spyOn(prototype, method).mockImplementation(async function (this: T, ...args: unknown[]) {
    if (!only(this, args)) return original.apply(this, args);
    if (how === "after") await original.apply(this, args);
    throw new Error(`crashed ${how} ${String(method)}`);
  } as never);
}
/** The same for a method that is not async (the records' writes). */
function crashAtSync<T extends object, K extends keyof T>(prototype: T, method: K, only: (self: T, args: unknown[]) => boolean, how: "before" | "after" = "before") {
  const original = prototype[method] as (...args: unknown[]) => unknown;
  return spyOn(prototype, method).mockImplementation(function (this: T, ...args: unknown[]) {
    if (!only(this, args)) return original.apply(this, args);
    if (how === "after") original.apply(this, args);
    throw new Error(`crashed ${how} ${String(method)}`);
  } as never);
}
const botIntent = (self: Deletions, args: unknown[]) => self.all().some((intent) => intent.id === args[0] && intent.pet === FIXTURE.bot);

/**
 * Each window between two steps of a deletion, for the files kept, then deleted: the daemon cut off there (a step that
 * failed, its state as a crash would leave it), stopped, and a new daemon over the same store resumes; what each
 * window leaves before the restart, and that nothing is lost or done twice after it.
 */
const WINDOWS = [
  { name: "the VM gone, its files not yet started", files: "keep", crash: () => crashAtSync(Deletions.prototype, "purging", botIntent), home: "there", memory: true },
  { name: "purging recorded, no archive named yet", files: "keep", crash: () => crashAtSync(Deletions.prototype, "archiveAt", botIntent), home: "there", memory: true },
  { name: "the archive named, the memory not exported", files: "keep", crash: () => crashAt(HomeArchive.prototype, "writeArchived"), home: "there", memory: true },
  { name: "the memory exported, the home not moved", files: "keep", crash: () => crashAt(HomeArchive.prototype, "keep"), home: "there", memory: true, exported: true },
  { name: "the home moved, not recorded", files: "keep", crash: () => crashAt(HomeArchive.prototype, "keep", "after"), home: "archived", memory: true, exported: true },
  { name: "the home moved and recorded, the records not cleared", files: "keep", crash: () => crashAtSync(SqliteStore.prototype, "forgetBot", (_self, args) => args[1] === FIXTURE.bot), home: "archived", memory: true, exported: true },
  { name: "all cleared, the intent not done", files: "keep", crash: () => crashAtSync(Deletions.prototype, "done", botIntent), home: "archived", memory: false, exported: true },
  { name: "the home set aside, not recorded (recorded as set aside, its move not done: the sweep waits)", files: "delete", crash: () => crashAt(HomeArchive.prototype, "setAside", "after"), home: "aside", memory: true },
  { name: "the home set aside and recorded, the rest not done (its move not marked done: the sweep waits)", files: "delete", crash: () => crashAtSync(Deletions.prototype, "homeMoved", botIntent, "after"), home: "aside", memory: true },
  // Its move marked done: the background sweep may have removed it before the stop, or not (a stop never waits for it).
  { name: "all cleared, the intent not done", files: "delete", crash: () => crashAtSync(Deletions.prototype, "done", botIntent), home: ["aside", "gone"], memory: false },
] as const;

test("a deletion cut off between any two of its steps resumes in a new daemon over the same store: nothing lost, nothing inherited", async () => {
  for (const window of WINDOWS) {
    const what = `${window.files}: ${window.name}`;
    const f = await householdFixture();
    let daemon = await running(f);
    const crash = window.crash();
    try {
      expect([what, (await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=${window.files}`))!.status]).toEqual([what, 200]);
    } finally { crash.mockRestore(); }
    await daemon.stop();
    // As the crash left it: the VM gone, the deletion still in force, the bot's data never gone before its VM was.
    expect([what, f.runtime.containers.has(vmOf(FIXTURE.bot))]).toEqual([what, false]);
    expect([what, intents(f).filter((intent) => intent.pet === FIXTURE.bot).length]).toEqual([what, 1]);
    const home = existsSync(homeOf(f)) ? "there" : archives(f).some((name) => existsSync(join(archived(f, name), "home"))) ? "archived" : existsSync(join(homes(f), ".deleting")) && readdirSync(join(homes(f), ".deleting")).length ? "aside" : "gone";
    expect([what, ([] as string[]).concat(window.home).includes(home)]).toEqual([what, true]);
    expect([what, held(f).memory > 0]).toEqual([what, window.memory]);
    expect([what, archives(f).some((name) => existsSync(join(archived(f, name), "memory.md")))]).toEqual([what, "exported" in window]);
    // A new daemon over the same store carries it out.
    daemon = await f.start();
    try {
      expect([what, intents(f)]).toEqual([what, []]);
      expect([what, held(f)]).toEqual([what, NOTHING]);
      expect([what, existsSync(homeOf(f))]).toEqual([what, false]);
      if (window.files === "keep") expectArchive(f);
      else { expect([what, archives(f)]).toEqual([what, []]); await waitFor(() => readdirSync(join(homes(f), ".deleting")).length === 0, 5000); }
      await addedAgain(f);
    } finally { await daemon.stop(); }
  }
}, 120_000);

test("nothing of a bot goes before its VM is confirmed gone; added again meanwhile, it waits with its home untouchable, then starts empty", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const remove = f.runtime.removeContainer.bind(f.runtime);
  try {
    f.runtime.removeContainer = async (name) => { if (name === vmOf(FIXTURE.bot)) throw new Error("runtime busy"); return remove(name); };
    expect(await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`)).toMatchObject({ status: 200, body: { outcomes: [{ pet: FIXTURE.bot, vm: "failed", files: "pending" }, { pet: FIXTURE.worker }] } });
    // Its VM is still there: its home, memory, tasks and last place are untouched (its queue too, but for the mailbox).
    expect(f.runtime.containers.has(vmOf(FIXTURE.bot))).toBe(true);
    expect(readFileSync(join(homeOf(f), "work", "AGENTS.md"), "utf8")).toBe(instructions(FIXTURE.bot));
    expect(held(f)).toMatchObject({ crons: 1, memory: 3, lastPlace: `pet:${FIXTURE.bot}@${FIXTURE_CHANNEL}` });
    expect(archives(f)).toEqual([]);
    // Added again by hand: held back, and its home (the deleted bot's) is not edited through the admin meanwhile.
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    const refused = await f.api("PUT", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/instructions`, { content: "Hello, new one.", revision: "x" });
    expect(refused).toMatchObject({ status: 409, body: { error: expect.stringContaining(`the earlier deletion of ${FIXTURE.house}/${FIXTURE.bot} is still being carried out`) } });
    expect((await f.api("GET", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/instructions`))!.status).toBe(409);
    expect(held(f)).toMatchObject({ crons: 1, memory: 3 });
    // The runtime working again: the old VM goes, then its files, then the new bot starts, empty.
    f.runtime.removeContainer = remove;
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
    expectArchive(f);
    expect(intents(f)).toEqual([]);
    expect(held(f)).toEqual(NOTHING);
    const read = await f.api("GET", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/instructions`);
    expect(read!.status).toBe(200);
    expect(JSON.stringify(read!.body)).not.toContain(instructions(FIXTURE.bot));
  } finally {
    f.runtime.removeContainer = remove;
    await daemon.stop();
  }
}, 30_000);

test("deleting a workspace applies the one choice to every bot of it: each home deleted, each bot's data gone", async () => {
  const f = await householdFixture();
  withInstructions(f);
  await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, "desk", { title: "Desk", agent: FAKE_HARNESS, key: "fake" });
  const daemon = await f.start();
  try {
    await waitFor(() => [FIXTURE.bot, "desk"].every((pet) => f.runtime.containers.get(vmOf(pet))?.state === "running"), 5000);
    await ran(f);
    await ran(f, "desk");
    expect(held(f, "desk")).toMatchObject({ crons: 1, memory: 3 });
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=delete`))!.status).toBe(200);
    for (const pet of [FIXTURE.bot, "desk"]) {
      expect([pet, existsSync(homeOf(f, pet)), held(f, pet)]).toEqual([pet, false, NOTHING]);
    }
    expect(archives(f)).toEqual([]);
    expect(intents(f)).toEqual([]);
  } finally { await daemon.stop(); }
}, 30_000);

test("deleting a workspace keeping the files archives every bot's home with its memory", async () => {
  const f = await householdFixture();
  withInstructions(f);
  await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, "desk", { title: "Desk", agent: FAKE_HARNESS, key: "fake" });
  const daemon = await f.start();
  try {
    await waitFor(() => [FIXTURE.bot, "desk"].every((pet) => f.runtime.containers.get(vmOf(pet))?.state === "running"), 5000);
    await ran(f);
    await ran(f, "desk");
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=keep`))!.status).toBe(200);
    expect(archives(f).map((name) => name.replace(/-\d{8}T\d{6}Z$/, ""))).toEqual(["desk", FIXTURE.bot]);
    for (const name of archives(f)) {
      const pet = name.replace(/-\d{8}T\d{6}Z$/, "");
      expect(readFileSync(join(archived(f, name), "home", "work", "AGENTS.md"), "utf8")).toBe(instructions(pet));
      expect(readFileSync(join(archived(f, name), "memory.md"), "utf8")).toContain(`${pet} keeps the notes.`);
      expect(held(f, pet)).toEqual(NOTHING);
    }
  } finally { await daemon.stop(); }
}, 30_000);

test("a bot taken out of the config by hand is only stopped; deleting its kept VM from the list (`house kept rm`) deletes only that, never its data", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).removePet(FIXTURE.house, FIXTURE.bot);
    await callControl(f.paths.socket, "/reload");
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("stopped");
    const [kept] = (await f.api("GET", "/api/kept-vms"))!.body as { pet: string; vm: string }[];
    expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.bot}?vm=${encodeURIComponent(kept!.vm)}`))!.status).toBe(200);
    expect(f.runtime.containers.has(vmOf(FIXTURE.bot))).toBe(false);
    expect(readFileSync(join(homeOf(f), "work", "AGENTS.md"), "utf8")).toBe(instructions(FIXTURE.bot));
    expect(held(f)).toMatchObject({ crons: 1, memory: 3 });
    expect(archives(f)).toEqual([]);
  } finally { await daemon.stop(); }
}, 30_000);

test("keeping the files is refused, before anything changes, when the home cannot be moved into the archive in one step", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const refusal = spyOn(HomeArchive.prototype, "refusal").mockImplementation(async (_house, _volumes, files) => files === "keep" ? "its home folder is on another file system than Household's archive of homes" : undefined);
  try {
    const before = readFileSync(f.paths.configFile, "utf8");
    expect(await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`)).toMatchObject({ status: 400, body: { error: `${FIXTURE.house}/${FIXTURE.bot}: its home folder is on another file system than Household's archive of homes; nothing was removed` } });
    expect(await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=keep`)).toMatchObject({ status: 400 });
    expect(readFileSync(f.paths.configFile, "utf8")).toBe(before);
    expect(intents(f)).toEqual([]);
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("running");
  } finally {
    refusal.mockRestore();
    await daemon.stop();
  }
}, 30_000);

test("added again before the reload that deletes it, it is placed in that same reload on a new VM: with a new mailbox, and nothing queued for the deleted one", async () => {
  const f = await householdFixture();
  // A harness that cannot take a message while `refusing`: what is sent meanwhile waits in the bot's mailbox.
  let refusing = false;
  const harness = fakeHarness();
  f.agents.set(FAKE_HARNESS, { ...harness, workspaceInstructionsFile: "AGENTS.md", send: async (exec, text, ...rest) => refusing ? { status: "refused", reason: "busy" } : harness.send(exec, text, ...rest) });
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  const send = (text: string) => callControl<{ activity: string; queued: number }>(f.paths.socket, "/send", { house: FIXTURE.house, pet: FIXTURE.bot, text });
  // The owner puts it back right after the removal is written, before its reload runs.
  const removePet = ConfigStore.prototype.removePet;
  const putBack = spyOn(ConfigStore.prototype, "removePet").mockImplementation(async function (this: ConfigStore, ...args: Parameters<ConfigStore["removePet"]>) {
    const removed = await removePet.apply(this, args);
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    return removed;
  });
  try {
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
    await ran(f);
    const old = f.runtime.containers.get(vmOf(FIXTURE.bot))!.labels["household.vm"];
    refusing = true;
    expect((await send("waiting for the deleted bot"))!.queued).toBeGreaterThan(0);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`))!.status).toBe(200);
    putBack.mockRestore();
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))!.labels["household.vm"]).not.toBe(old);
    expectArchive(f);
    expect(held(f)).toEqual(NOTHING);
    // No connection binds it: the deleted bot's binding went with it (an owner binds the new one anew).
    // Bound to its connection no more, in Household's records (its list's entry stays fail-closed with the mark).
    expect(f.read((store) => store.connectorBindings.get("google", FIXTURE.house, FIXTURE_CONNECTION)!.pets)).toEqual([]);
    expect(f.read((store) => (JSON.parse(store.get("house.connectors.google.v1")!) as { pets: string[] }[])[0]!.pets)).toEqual([CONNECTOR_MARK]);
    // The new bot's mailbox is its own: its first message goes alone; what waited for the deleted one never comes.
    refusing = false;
    await send("hello, new one");
    await waitFor(() => f.runtime.execs.some((exec) => exec.includes("hello, new one")), 5000);
    expect(f.runtime.execs.filter((exec) => exec.includes("waiting for the deleted bot"))).toEqual([]);
  } finally {
    putBack.mockRestore();
    await daemon.stop();
  }
}, 30_000);

test("a bot's files wait for its sideworkers' VMs, which mount its home: one that cannot be deleted yet holds them back", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
  const remove = f.runtime.removeContainer.bind(f.runtime);
  const removeIf = f.runtime.removeContainerIf.bind(f.runtime);
  try {
    f.runtime.removeContainerIf = async (name, expected) => { if (name === vmOf(FIXTURE.worker)) throw new Error("runtime busy"); return removeIf(name, expected); };
    f.runtime.removeContainer = async (name) => { if (name === vmOf(FIXTURE.worker)) throw new Error("runtime busy"); return remove(name); };
    expect(await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`)).toMatchObject({ status: 200, body: { outcomes: [{ pet: FIXTURE.bot, vm: "deleted", files: "pending" }, { pet: FIXTURE.worker, vm: "failed" }] } });
    expect(f.runtime.containers.has(vmOf(FIXTURE.bot))).toBe(false);
    expect(f.runtime.containers.has(vmOf(FIXTURE.worker))).toBe(true);
    // Its home stays where the sideworker's VM mounts it, and nothing of its data went.
    expect(readFileSync(join(homeOf(f), "work", "AGENTS.md"), "utf8")).toBe(instructions(FIXTURE.bot));
    expect(held(f)).toMatchObject({ crons: 1, memory: 3 });
    expect(intents(f).find((intent) => intent.pet === FIXTURE.bot)).toMatchObject({ phase: "purging", failure: expect.stringContaining(`its home is still mounted by the VMs of its sideworkers ${FIXTURE.worker}`) });
    f.runtime.removeContainerIf = removeIf;
    f.runtime.removeContainer = remove;
    await callControl(f.paths.socket, "/reload");
    expect(f.runtime.containers.has(vmOf(FIXTURE.worker))).toBe(false);
    expectArchive(f);
    expect(held(f)).toEqual(NOTHING);
    expect(intents(f)).toEqual([]);
  } finally {
    f.runtime.removeContainerIf = removeIf;
    f.runtime.removeContainer = remove;
    await daemon.stop();
  }
}, 30_000);

test("what mounts a deleted bot's home is read afresh before its files go: a sideworker's VM there since the last listing holds them back", async () => {
  const g = await householdFixture();
  const daemon = await running(g);
  await waitFor(() => g.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
  const worker = structuredClone(g.runtime.containers.get(vmOf(FIXTURE.worker))!);
  // Cut off as its files were about to go: its VM and its sideworker's are deleted, its intent purging. Then the
  // sideworker's VM is back after Household last listed its VMs (outside it): the bot's files wait for it.
  const crashed = crashAtSync(Deletions.prototype, "archiveAt", botIntent);
  try { expect((await g.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`))!.status).toBe(200); } finally { crashed.mockRestore(); }
  try {
    g.runtime.containers.set(vmOf(FIXTURE.worker), structuredClone(worker));
    await callControl(g.paths.socket, "/reload");
    expect(readFileSync(join(homeOf(g), "work", "AGENTS.md"), "utf8")).toBe(instructions(FIXTURE.bot));
    expect(held(g)).toMatchObject({ crons: 1, memory: 3 });
    expect(intents(g).find((intent) => intent.pet === FIXTURE.bot)).toMatchObject({ phase: "purging", failure: expect.stringContaining(`mounted by the VMs of its sideworkers ${FIXTURE.worker}`) });
    // That VM deleted from the list of kept VMs: the next reload carries the bot's deletion out.
    const kept = ((await g.api("GET", "/api/kept-vms"))!.body as { pet: string; vm?: string; deletion?: unknown }[]).find((vm) => vm.pet === FIXTURE.worker && !vm.deletion)!;
    expect((await g.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.worker}?vm=${encodeURIComponent(kept.vm!)}`))!.status).toBe(200);
    await callControl(g.paths.socket, "/reload");
    expectArchive(g);
    expect(held(g)).toEqual(NOTHING);
    expect(intents(g)).toEqual([]);
  } finally { await daemon.stop(); }
}, 30_000);

/** Records whose key or value still names the bot (as `/<bot>`, a quoted name, a `pet:<bot>@` place), but those kept on purpose. */
const KEPT_KEYS: Record<string, string> = {
  "sideworkers.v1.used-names": "a sideworker name stays used for good (no other bot takes up its home or branch); its bot is forgotten",
};
function naming(f: HouseholdFixture, pet: string): string[] {
  const named = new RegExp(`/${pet}(?![a-z0-9_-])|"${pet}"|pet:${pet}@|\\[[^\\]]*"${pet}"`);
  return f.read((store) => store.keysWithPrefix("").filter((key) => !(key in KEPT_KEYS) && (named.test(key) || named.test(store.get(key) ?? ""))));
}
const tokenOf = (f: HouseholdFixture, pet: string) => (JSON.parse(readFileSync(join(f.paths.stateDir, "pet-tokens.json"), "utf8")) as { pets: { house: string; pet: string; token: string }[] }).pets.find((entry) => entry.house === FIXTURE.house && entry.pet === pet)?.token;

test("every store and service that keeps something of a bot by its name is registered, and a bot added again under the name finds none of it", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    expect(daemon.botScopes()).toEqual(["records", "mailbox", "chat places", "placement record", "network grants", "secret requests", "folder requests", "connector writes", "scout drafts", "capability drafts", "routines", "inbox audiences", "sideworker names", "connector bindings", "history allowance", "previews", "metrics"]);
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    // More of what a bot that ran leaves, by the producers that make it: a person's message (its journal), an inbox event
    // it was an audience of, its sideworker's private home, its token.
    await f.channel!.say(text("hello, sibling"));
    const inbox = houseInboxSchema.parse({ name: "alerts", title: "Alerts", channel: FIXTURE_CHANNEL, pets: [FIXTURE.bot], source: { kind: "http", url: "https://example.com" } });
    f.read((store) => journalOf(store).recordInbox(FIXTURE.house, inbox, { id: "a", title: "CPU spike", text: "high" }));
    mkdirSync(join(homeOf(f, FIXTURE.worker), "work"), { recursive: true });
    writeFileSync(join(homeOf(f, FIXTURE.worker), "work", "notes.md"), "the worker's notes");
    // Drafts it made under an earlier release (inert since v0.29, kept as they were): its own go with it.
    f.read((store) => { store.set(`capabilities.drafts.v1.${FIXTURE.house}`, JSON.stringify([{ id: "d1", capability: "probe", pet: FIXTURE.bot, at: 1 }])); store.set(`scouts.drafts.v1.${FIXTURE.house}`, JSON.stringify([{ id: "d2", scout: "probe", pet: FIXTURE.bot, at: 1 }, { id: "d3", scout: "other", pet: "someone-else", at: 1 }])); });
    expect((await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "capability_draft", arguments: { name: "probe" } } })).error).toMatchObject({ message: "unknown tool capability_draft" });
    // A routine that lists it (by its incarnation), made through the owner's API: it is taken off with the deletion.
    const routine = await f.api("POST", `/api/houses/${FIXTURE.house}/routines`, { name: "probe-errand", title: "Probe", purpose: "p", task: "Go", network: "open", bots: [FIXTURE.bot] });
    expect(routine!.status).toBe(201);
    const token = tokenOf(f, FIXTURE.bot);
    expect(token).toBeDefined();
    expect(naming(f, FIXTURE.bot).length).toBeGreaterThan(0);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`))!.status).toBe(200);
    expect(intents(f)).toEqual([]);
    // Nothing in the records names it any more (the scan of every key and value), nor in the tables that hold bots' rows.
    expect(naming(f, FIXTURE.bot)).toEqual([]);
    expect(f.read((store) => JSON.parse(store.get(`scouts.drafts.v1.${FIXTURE.house}`)!))).toEqual([{ id: "d3", scout: "other", pet: "someone-else", at: 1 }]);
    expect(f.read((store) => JSON.parse(store.get(`scouts.routines.v1.${FIXTURE.house}`)!).routines)).toMatchObject([{ name: "probe-errand", revision: 2, bots: [] }]);
    expect(tokenOf(f, FIXTURE.bot)).toBeUndefined();
    // Its sideworker's private home went with its own, into the archive.
    const [archive] = archives(f);
    expect(readFileSync(join(archived(f, archive!), "sideworkers", FIXTURE.worker, "work", "notes.md"), "utf8")).toBe("the worker's notes");
    expect(existsSync(homeOf(f, FIXTURE.worker))).toBe(false);
    await addedAgain(f);
    // The new bot: a new token, no tool sees anything of the deleted one, no connection binds it.
    expect(tokenOf(f, FIXTURE.bot)).not.toBe(token);
    for (const tool of ["memory_list", "cron_list", "inbox_history", "preview_list"]) {
      const answer = await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: tool, arguments: {} } });
      expect([tool, answer.error, answer.result?.isError ?? false]).toEqual([tool, undefined, false]);
      const said = JSON.stringify(answer.result);
      for (const old of ["keeps the notes", "Morning notes", "CPU spike", "hello, sibling"]) expect([tool, said.includes(old)]).toEqual([tool, false]);
    }
    expect(naming(f, FIXTURE.bot).filter((key) => key.startsWith("house.connectors."))).toEqual([]);
  } finally { await daemon.stop(); }
}, 30_000);

/** A promise a test opens when it likes (`opened` resolves then). */
function gate() { let open!: () => void; const opened = new Promise<void>((resolve) => { open = resolve; }); return { opened, open }; }
const diskOf = (pet: string) => petScopedDisk(FIXTURE.house, pet, "test");
const removedOutright = async (f: HouseholdFixture, files: "keep" | "delete") => expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=${files}`))!.status).toBe(200);

test("a deletion revokes its name's token for good before its VM goes, also when a restart carries it out before any network is published", async () => {
  const f = await householdFixture();
  let daemon = await running(f);
  const old = tokenOf(f, FIXTURE.bot)!;
  const vm = identityOf(f.runtime.containers.get(vmOf(FIXTURE.bot))!);
  await daemon.stop();
  // Its removal written and marked, no reload run yet (a crash right after leaves it so).
  let ids: string[] = [];
  await new ConfigStore(f.paths.configFile, knownChannelKinds, []).removePet(FIXTURE.house, FIXTURE.bot, {
    beforeWrite: (evidence) => { ids = f.read((store) => new Deletions(store).propose([{ house: FIXTURE.house, pet: FIXTURE.bot, reason: "bot", role: "bot", vm, files: "keep" }], evidence)); },
    afterWrite: () => f.read((store) => new Deletions(store).written(ids)),
  });
  // The next start carries it out, and stops short of publishing a network (a crash there).
  const reconcile = spyOn(HostNetworkPlane.prototype, "reconcile").mockImplementation(async () => { throw new Error("crashed before publishing"); });
  try { await (await f.start().catch(() => undefined))?.stop(); } finally { reconcile.mockRestore(); }
  expect(intents(f)).toEqual([]);
  expect(f.runtime.containers.has(vmOf(FIXTURE.bot))).toBe(false);
  expect(tokenOf(f, FIXTURE.bot)).toBeUndefined();
  // Added again, in a new process: placed with a token of its own, never the deleted one's.
  f.reopenTokens();
  await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
  daemon = await f.start();
  try {
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
    expect(tokenOf(f, FIXTURE.bot)).toBeDefined();
    expect(tokenOf(f, FIXTURE.bot)).not.toBe(old);
  } finally { await daemon.stop(); }
}, 30_000);

test("a bot whose VM went by other means takes its instance's disk with it: a bot added again never mounts the deleted one's", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    f.runtime.containers.delete(vmOf(FIXTURE.bot)); // gone outside Household; its disk stays
    expect(f.runtime.disks.has(diskOf(FIXTURE.bot))).toBe(true);
    f.runtime.calls = [];
    await removedOutright(f, "delete");
    expect(f.runtime.calls).toContain(`rm disk ${diskOf(FIXTURE.bot)}`);
    expect(f.runtime.disks.has(diskOf(FIXTURE.bot))).toBe(false);
    expect(intents(f)).toEqual([]);
  } finally { await daemon.stop(); }
}, 30_000);

test("an edit of the bot's home under way when its deletion starts finishes first; the home then goes, and nothing makes it again", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const write = PetInstructions.prototype.write;
  const held = gate();
  let entered = false;
  const writing = spyOn(PetInstructions.prototype, "write").mockImplementation(async function (this: PetInstructions, ...args: Parameters<PetInstructions["write"]>) {
    entered = true;
    await held.opened;
    return write.apply(this, args);
  });
  try {
    const path = `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/instructions`;
    const revision = ((await f.api("GET", path))!.body as { revision: string }).revision;
    const putting = f.api("PUT", path, { content: "Written as the bot is deleted.", revision });
    await waitFor(() => entered, 5000);
    const deleting = f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`);
    // Its VM goes; its files wait for the edit, which holds its home.
    await waitFor(() => intents(f).some((intent) => intent.phase === "purging"), 5000);
    expect(existsSync(homeOf(f))).toBe(true);
    held.open();
    expect((await putting)!.status).toBe(200);
    expect((await deleting)!.status).toBe(200);
    expect(existsSync(homeOf(f))).toBe(false);
    expect(intents(f)).toEqual([]);
    // One that comes after: refused, the bot is gone; no home is made for it.
    writing.mockRestore();
    expect((await f.api("PUT", path, { content: "Later.", revision: "x" }))!.status).toBe(404);
    expect((await f.api("GET", path))!.status).toBe(404);
    expect(existsSync(homeOf(f))).toBe(false);
  } finally {
    held.open();
    writing.mockRestore();
    await daemon.stop();
  }
}, 30_000);

test("a deleted home that cannot be removed yet is a leftover: the deletion is done, the name free, the owner told, and a later reload sweeps it", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  let swept = 0;
  const sweep = spyOn(HomeArchive.prototype, "sweepAside").mockImplementation(async () => {
    const left = readdirSync(join(homes(f), ".deleting")).map((name) => ({ name, error: "Permission denied" }));
    swept++;
    return { removed: [], left, absent: [] };
  });
  try {
    await removedOutright(f, "delete");
    expect(intents(f)).toEqual([]);
    const [left] = readdirSync(join(homes(f), ".deleting"));
    await waitFor(() => swept > 0, 5000);
    const status = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
    expect(status.homeLeftovers).toEqual([`${join(homes(f), ".deleting", left!)} (Permission denied)`]);
    expect(vmFindings(status).map(({ text }) => text)).toContain(`a deleted bot's home folder is left to remove: ${join(homes(f), ".deleting", left!)} (Permission denied); each reload tries again (it holds no bot's name; remove it yourself if it stays)`);
    await addedAgain(f);
    sweep.mockRestore();
    await callControl(f.paths.socket, "/reload");
    // Swept: removed, and no longer recorded as set aside (both written in one step with what the owner is told).
    await waitFor(() => f.read((store) => store.get("deletions.aside.v1")) === "[]", 5000);
    expect(readdirSync(join(homes(f), ".deleting"))).toEqual([]);
    expect((await callControl<StatusReport>(f.paths.socket, "/status"))!.homeLeftovers).toBeUndefined();
  } finally {
    sweep.mockRestore();
    await daemon.stop();
  }
}, 30_000);

test("keeping the files is checked again before the VM goes: a home that can no longer be archived in one step holds the deletion back, VM and all", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  let asked = 0;
  const refusal = spyOn(HomeArchive.prototype, "refusal").mockImplementation(async () => (++asked === 1 ? undefined : "its home folder is on another file system than Household's archive of homes: move the folder yourself"));
  try {
    await removedOutright(f, "keep");
    expect(f.runtime.containers.has(vmOf(FIXTURE.bot))).toBe(true);
    expect(intents(f)).toMatchObject([{ pet: FIXTURE.bot, phase: "asked", failure: expect.stringContaining("move the folder yourself") }]);
    expect(held(f)).toMatchObject({ crons: 1, memory: 3 });
    expect(readFileSync(join(homeOf(f), "work", "AGENTS.md"), "utf8")).toBe(instructions(FIXTURE.bot));
  } finally {
    refusal.mockRestore();
    await daemon.stop();
  }
}, 30_000);

test("a removal that took a bot's files is never put in force while a bot of its name is in the config: Retry is refused, its files untouched", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const before = readFileSync(f.paths.configFile, "utf8");
  // The removal written, the record of it not; the bot put back by hand at once: its removal waits for the owner.
  const written = spyOn(Deletions.prototype, "written").mockImplementation(() => { writeFileSync(f.paths.configFile, before); throw new Error("database is locked"); });
  try { expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!.status).toBe(200); } finally { written.mockRestore(); }
  try {
    await callControl(f.paths.socket, "/reload");
    const [kept] = ((await f.api("GET", "/api/kept-vms"))!.body as KeptVm[]).filter((vm) => vm.pet === FIXTURE.bot);
    expect(kept!.deletion).toMatchObject({ state: "needs-owner", files: "delete" });
    expect(keptVmLine(kept!)).toContain("deletes its VM, memory, scheduled tasks and queue, and deletes its home folder");
    expect(await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.bot}?vm=${encodeURIComponent(kept!.vm!)}&action=retry`)).toMatchObject({ status: 409, body: { error: `${FIXTURE.house}/${FIXTURE.bot} is a bot in the config: remove it with \`house bot remove\` and choose what happens to its files` } });
    await callControl(f.paths.socket, "/reload");
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("running");
    expect(readFileSync(join(homeOf(f), "work", "AGENTS.md"), "utf8")).toBe(instructions(FIXTURE.bot));
    expect(held(f)).toMatchObject({ crons: 1, memory: 3 });
  } finally { await daemon.stop(); }
}, 30_000);

test("`house bot remove` of a bot taken out by hand whose VM is gone still deletes its files (CLI and API)", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).removePet(FIXTURE.house, FIXTURE.bot);
    await callControl(f.paths.socket, "/reload");
    const [kept] = (await f.api("GET", "/api/kept-vms"))!.body as KeptVm[];
    expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.bot}?vm=${encodeURIComponent(kept!.vm!)}`))!.status).toBe(200);
    expect(f.runtime.containers.has(vmOf(FIXTURE.bot))).toBe(false);
    expect(held(f)).toMatchObject({ crons: 1, memory: 3 });
    // No VM, no kept one, no deletion recorded: the CLI, through the API, deletes what is left of it.
    const cli = Bun.spawn([process.execPath, join(import.meta.dir, "..", "..", "src", "cli", "main.ts"), "bot", "remove", FIXTURE.house, FIXTURE.bot, "--keep-files"], { env: { ...process.env, HOUSEHOLD_CONFIG_DIR: dirname(f.paths.configFile), HOUSEHOLD_STATE_DIR: f.paths.stateDir }, stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(cli.stdout).text(), cli.exited]);
    expect(code).toBe(0);
    // Its disk went with its kept VM: said gone already, never deleted again.
    expect(out).toContain(`${FIXTURE.house}/${FIXTURE.bot}: its VM was gone already, its Docker disk was gone already; its home folder is archived in`);
    expectArchive(f);
    expect(held(f)).toEqual(NOTHING);
    expect(intents(f)).toEqual([]);
    // Nothing of it left: the name is unknown again.
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`))!.status).toBe(404);
  } finally { await daemon.stop(); }
}, 30_000);

test("a bot taken out by hand with nothing left but a connector binding can be deleted: its binding goes", async () => {
  const f = await householdFixture();
  // A bot no longer in the config (its VM, home and records gone, its incarnation live: taken out, never deleted) still
  // bound to the fixture's connection, as an older Household kept it: the start takes it in, at that incarnation.
  f.read((store) => {
    const connections = JSON.parse(store.get("house.connectors.google.v1")!) as { pets: string[] }[];
    connections[0]!.pets.push("ghost");
    store.set("house.connectors.google.v1", JSON.stringify(connections));
    store.incarnations.ensure(FIXTURE.house, "ghost", "bot");
  });
  const bound = () => f.read((store) => store.connectorBindings.get("google", FIXTURE.house, FIXTURE_CONNECTION)!.pets.map((pet) => pet.name));
  const daemon = await running(f);
  try {
    // A reload leaves the binding as it is.
    await callControl(f.paths.socket, "/reload");
    expect(bound()).toEqual([FIXTURE.bot, "ghost"]);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/ghost?files=delete`))!.status).toBe(200);
    expect(bound()).toEqual([FIXTURE.bot]);
    // Nothing of it left: the name is unknown again.
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/ghost?files=delete`))!.status).toBe(404);
  } finally { await daemon.stop(); }
}, 30_000);

test("a second deletion of a name whose first one is still carried out is refused: the first goes on", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const remove = f.runtime.removeContainerIf.bind(f.runtime);
  try {
    f.runtime.removeContainerIf = async (name, expected) => { if (name === vmOf(FIXTURE.bot)) throw new Error("runtime busy"); return remove(name, expected); };
    await removedOutright(f, "keep");
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    expect(await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`)).toMatchObject({ status: 409, body: { error: `${FIXTURE.house}/${FIXTURE.bot}: an earlier deletion of this name is still being carried out (its files kept): remove the bot again once it is done (\`house kept\` shows how it goes)` } });
    expect(await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=delete`)).toMatchObject({ status: 409 });
    expect(intents(f).filter((intent) => intent.pet === FIXTURE.bot)).toMatchObject([{ files: "keep" }]);
  } finally {
    f.runtime.removeContainerIf = remove;
    await daemon.stop();
  }
}, 30_000);

test("a bot's files wait for any VM under its own name too, read afresh: one there again holds them back", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const own = structuredClone(f.runtime.containers.get(vmOf(FIXTURE.bot))!);
  const crashed = crashAtSync(Deletions.prototype, "archiveAt", botIntent);
  try { await removedOutright(f, "keep"); } finally { crashed.mockRestore(); }
  try {
    f.runtime.containers.set(vmOf(FIXTURE.bot), own); // back, outside Household
    await callControl(f.paths.socket, "/reload").catch(() => undefined);
    expect(intents(f).find((intent) => intent.pet === FIXTURE.bot)).toMatchObject({ phase: "purging", failure: expect.stringContaining("a VM is under its name again") });
    expect(readFileSync(join(homeOf(f), "work", "AGENTS.md"), "utf8")).toBe(instructions(FIXTURE.bot));
    expect(held(f)).toMatchObject({ crons: 1, memory: 3 });
  } finally { await daemon.stop(); }
}, 30_000);

test("a bot being deleted is out of its channels at once: a message written to it meanwhile is never queued for it", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const remove = f.runtime.removeContainerIf.bind(f.runtime);
  const held = gate();
  let entered = false;
  try {
    f.runtime.removeContainerIf = async (name, expected) => { if (name === vmOf(FIXTURE.bot)) { entered = true; await held.opened; } return remove(name, expected); };
    const deleting = f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`);
    await waitFor(() => entered, 5000);
    await f.channel!.say(text("written while it is deleted"));
    expect(f.read((store) => store.byRef(FIXTURE.house, ref("written while it is deleted")))?.pet).toBeUndefined();
    held.open();
    expect((await deleting)!.status).toBe(200);
  } finally {
    held.open();
    f.runtime.removeContainerIf = remove;
    await daemon.stop();
  }
}, 30_000);

/** Every key the source builds for the records' key-value store: constants named for keys, key builders, and keys passed to it. */
async function keysBuilt(): Promise<Map<string, string>> {
  const literal = String.raw`[\`"]([a-z][a-z0-9-]*\.(?:[a-z0-9-]+\.?)*)(?=\$\{|[\`"])`;
  const patterns = [
    new RegExp(String.raw`\b[A-Za-z_.]*(?:KEY|Key|key|PREFIX|Prefix|prefix)\b\s*=\s*(?:\([^)]*\)\s*(?::\s*[A-Za-z]+\s*)?=>\s*)?` + literal, "g"),
    new RegExp(String.raw`\b[A-Z][A-Z_]*\s*=\s*` + literal.replace("(?:[a-z0-9-]+\\.?)*", "(?:[a-z0-9-]+\\.?)*v\\d+(?:\\.[a-z0-9-]+)*\\.?"), "g"),
    new RegExp(String.raw`(?:\.(?:get|set|delete)|keysWithPrefix)\(\s*` + literal, "g"),
  ];
  const found = new Map<string, string>();
  const root = join(import.meta.dir, "..", "..");
  for await (const file of new Bun.Glob("src/**/*.ts").scan(root)) {
    const text = await Bun.file(join(root, file)).text();
    for (const pattern of patterns) for (const match of text.matchAll(pattern)) found.set(match[1]!, file);
  }
  return found;
}

test("every key the records are written under is declared, with what a bot's deletion does with it: a key the catalog misses fails here", async () => {
  const built = await keysBuilt();
  // The scan sees the stores it must (a sanity check of the scan itself).
  for (const known of ["chat.last-place.", "deletions.v1", "house.connectors.writes.v1", "house.connectors.mail.sends.v1", "network.temporary-grants.v1", "capabilities.drafts.v1.", "agents.last-placement."]) expect([known, built.has(known)]).toEqual([known, true]);
  // Declared: the key starts with a declared prefix, wherever in src/ it is built (channel adapters and bundled plugins
  // included: no catch-all prefix). One shorter than every prefix that would match it (a prefix built to list keys,
  // say) is not declared by them, and fails too.
  const undeclared = [...built].filter(([key]) => !KV_CATALOG.some((entry) => key.startsWith(entry.prefix)));
  expect(undeclared).toEqual([]);
  expect(KV_CATALOG.some((entry) => entry.prefix === "")).toBe(false);
  // A messenger's own keys (its places and widgets, built in its bundled plugin now) and a plugin's (`p.<id>.`): each declared, kept.
  expect([...built].filter(([key, file]) => file.startsWith("src/plugins/slack/") && key.startsWith("slack.")).length).toBeGreaterThan(0);
  expect(PLUGIN_AND_CHANNEL_STATE.map((entry) => entry.prefix)).toEqual(["p.", "telegram.", "slack."]);
  for (const entry of PLUGIN_AND_CHANNEL_STATE) expect("kept" in entry.forget).toBe(true);
  // The scan covers the bundled plugins' code too (a `ctx.kv` key they build is declared like the rest).
  const scanned = new Set<string>();
  for await (const file of new Bun.Glob("src/plugins/**/*.ts").scan(join(import.meta.dir, "..", ".."))) scanned.add(file);
  expect(scanned.size).toBeGreaterThan(0);
  // What a deletion forgets in each is a scope the daemon registers.
  const f = await householdFixture();
  const daemon = await f.start();
  try {
    const scopes = daemon.botScopes();
    for (const entry of KV_CATALOG) if ("forgets" in entry.forget) expect([entry.prefix, scopes.includes(entry.forget.forgets)]).toEqual([entry.prefix, true]);
    for (const entry of KV_CATALOG) if (entry.scope === "bot" || entry.scope === "incarnation") expect([entry.prefix, "forgets" in entry.forget || entry.forget.kept.includes("hashed")]).toEqual([entry.prefix, true]);
  } finally { await daemon.stop(); }
}, 30_000);

test("a deleted bot's former sideworker name, now a bot of the config: that bot's home is never taken with the deleted one's (keep or delete)", async () => {
  for (const files of ["keep", "delete"] as const) {
    const f = await householdFixture();
    const daemon = await running(f);
    try {
      await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
      expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/sideworkers/${FIXTURE.worker}`))!.status).toBe(200);
      // Its name, a bot of the config now, running, with files of its own.
      await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.worker, { title: "Worker", agent: FAKE_HARNESS, key: "fake" });
      await callControl(f.paths.socket, "/reload");
      await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
      mkdirSync(homeOf(f, FIXTURE.worker), { recursive: true });
      writeFileSync(join(homeOf(f, FIXTURE.worker), "precious.txt"), "the other bot's");
      await removedOutright(f, files);
      expect([files, readFileSync(join(homeOf(f, FIXTURE.worker), "precious.txt"), "utf8")]).toEqual([files, "the other bot's"]);
      expect([files, f.runtime.containers.get(vmOf(FIXTURE.worker))?.state]).toEqual([files, "running"]);
      if (files === "keep") expect(existsSync(join(archived(f, archives(f)[0]!), "sideworkers"))).toBe(false);
    } finally { await daemon.stop(); }
  }
}, 60_000);

test("`house bot remove` of a running sideworker's name is refused: its VM, token and routes stay as they are", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    const token = f.gateway.policy.tokens.find((entry) => entry.pet === FIXTURE.worker)?.sha256;
    expect(token).toBeDefined();
    expect(await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.worker}?files=delete`)).toMatchObject({ status: 409, body: { error: `'${FIXTURE.worker}' is a sideworker in workspace '${FIXTURE.house}', not a bot: close it from its bot instead` } });
    await callControl(f.paths.socket, "/reload");
    expect(f.runtime.containers.get(vmOf(FIXTURE.worker))?.state).toBe("running");
    expect(f.gateway.policy.tokens.find((entry) => entry.pet === FIXTURE.worker)?.sha256).toBe(token!);
    expect(intents(f)).toEqual([]);
    // A name that never was a bot: unknown.
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/nobody?files=delete`))!.status).toBe(404);
  } finally { await daemon.stop(); }
}, 30_000);

test("an edit of a bot's home whose body is still coming as its bot is deleted and made again under its name never writes into the new one's home", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const held = gate();
  try {
    // A browser signed in, as the admin is.
    const link = await callControl<DashboardLink>(f.paths.socket, "/dashboard");
    if (!link || !("url" in link)) throw new Error("web UI off");
    const origin = new URL(link.url).origin;
    const cookie = (await fetch(link.url, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0]!;
    // Its body comes in two parts, the second only once the bot was deleted and made again: the route resolved its
    // target (and the bot's incarnation) with the first.
    const body = JSON.stringify({ path: "stale/SKILL.md", content: "# Written for the deleted bot", revision: null });
    let sent = false;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode(body.slice(0, 10))); return; }
        await held.opened;
        controller.enqueue(new TextEncoder().encode(body.slice(10)));
        controller.close();
      },
    });
    const writing = fetch(`${origin}/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/skills/file`, { method: "PUT", headers: { cookie, origin, "content-type": "application/json" }, body: stream, duplex: "half" } as RequestInit);
    await waitFor(() => sent, 5000);
    await removedOutright(f, "delete");
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
    held.open();
    expect((await writing).status).toBe(404);
    expect(Bun.spawnSync(["grep", "-rl", "Written for the deleted bot", homes(f)]).stdout.toString()).toBe("");
  } finally {
    held.open();
    await daemon.stop();
  }
}, 30_000);

test("set-aside homes are removed in the background: a big one holds no reload; what the records cannot say is Household's is never removed", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const sweepAside = HomeArchive.prototype.sweepAside;
  const held = gate();
  let sweeping = false;
  const sweep = spyOn(HomeArchive.prototype, "sweepAside").mockImplementation(async function (this: HomeArchive, ...args: Parameters<HomeArchive["sweepAside"]>) {
    sweeping = true;
    await held.opened;
    return sweepAside.apply(this, args);
  });
  try {
    await removedOutright(f, "delete");
    await waitFor(() => sweeping, 5000);
    // The removal held up: reloads, and another removal, go on.
    expect((await callControl<{ warnings: string[] }>(f.paths.socket, "/reload"))).toBeDefined();
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, "desk", { title: "Desk", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/desk?files=delete`))!.status).toBe(200);
    expect(readdirSync(join(homes(f), ".deleting")).length).toBeGreaterThan(0);
    held.open();
    await waitFor(() => f.read((store) => store.get("deletions.aside.v1")) === "[]", 5000);
    expect(readdirSync(join(homes(f), ".deleting"))).toEqual([]);
  } finally {
    held.open();
    sweep.mockRestore();
    await daemon.stop();
  }
}, 30_000);

test("with the records of what to delete unreadable, nothing set aside is removed, and the owner is told", async () => {
  const f = await householdFixture();
  mkdirSync(join(homes(f), ".deleting", "0123456789abcdef"), { recursive: true });
  writeFileSync(join(homes(f), ".deleting", "0123456789abcdef", "notes.md"), "kept until the records are looked at");
  // Recorded as set aside to delete, but the records of what to delete cannot be read (B5: then nothing is deleted).
  f.read((store) => { store.set("deletions.aside.v1", JSON.stringify(["0123456789abcdef"])); store.set("deletions.v1", "not json"); });
  const daemon = await f.start();
  try {
    await callControl(f.paths.socket, "/reload").catch(() => undefined);
    const status = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
    expect(status.homeLeftovers).toEqual(["the records of what to delete cannot be read: nothing set aside is removed until they are looked at"]);
    expect(readFileSync(join(homes(f), ".deleting", "0123456789abcdef", "notes.md"), "utf8")).toBe("kept until the records are looked at");
  } finally { await daemon.stop(); }
}, 30_000);

test("on upgrade, every bot of the config and every running sideworker gets its incarnation, the sideworker's bound to its bot's; a bot added again after its deletion gets a new one", async () => {
  const f = await householdFixture(); // a store from before incarnations: none recorded
  expect(f.read((store) => store.incarnations.current(FIXTURE.house, FIXTURE.bot))).toBeUndefined();
  const daemon = await running(f);
  try {
    const bot = f.read((store) => store.incarnations.current(FIXTURE.house, FIXTURE.bot))!;
    const worker = f.read((store) => store.incarnations.current(FIXTURE.house, FIXTURE.worker))!;
    expect([bot.role, worker.role, worker.parent]).toEqual(["bot", "sideworker", bot.id]);
    await removedOutright(f, "keep");
    expect(f.read((store) => [store.incarnations.byId(bot.id)?.retired !== undefined, store.incarnations.current(FIXTURE.house, FIXTURE.bot)])).toEqual([true, undefined]);
    await addedAgain(f);
    const again = f.read((store) => store.incarnations.current(FIXTURE.house, FIXTURE.bot))!;
    expect(again.id).not.toBe(bot.id);
  } finally { await daemon.stop(); }
}, 30_000);

const addBot = (f: HouseholdFixture, name: string) => f.api("POST", `/api/houses/${FIXTURE.house}/pets`, { name, title: name, agent: FAKE_HARNESS, key: "fake" });
const incarnationOf = (f: HouseholdFixture, name: string) => f.read((store) => store.incarnations.current(FIXTURE.house, name));

test("a sideworker's close that fails keeps its incarnation (no reload makes another) until it completes; then a bot under its name is a new one, and each deletion and adding again a newer one", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const removeIf = f.runtime.removeContainerIf.bind(f.runtime);
  try {
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    const worker = incarnationOf(f, FIXTURE.worker)!;
    f.runtime.removeContainerIf = async (name, expected) => { if (name === vmOf(FIXTURE.worker)) throw new Error("runtime busy"); return removeIf(name, expected); };
    await f.api("DELETE", `/api/houses/${FIXTURE.house}/sideworkers/${FIXTURE.worker}`);
    await callControl(f.paths.socket, "/reload");
    await callControl(f.paths.socket, "/reload");
    expect(incarnationOf(f, FIXTURE.worker)).toEqual(worker);
    expect(f.read((store) => store.incarnations.children(f.read((s) => s.incarnations.current(FIXTURE.house, FIXTURE.bot))!.id)).map(({ id }) => id)).toEqual([worker.id]);
    // Meanwhile its name is no bot's to take.
    expect(await addBot(f, FIXTURE.worker)).toMatchObject({ status: 409, body: { error: `'${FIXTURE.worker}': this name is in use by a sideworker of ${FIXTURE.bot}; pick another name or wait until it is gone` } });
    f.runtime.removeContainerIf = removeIf;
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => !f.runtime.containers.has(vmOf(FIXTURE.worker)), 5000);
    expect(f.read((store) => store.incarnations.byId(worker.id)?.retired)).toBeDefined();
    expect(incarnationOf(f, FIXTURE.worker)).toBeUndefined();
    // A bot under the name: a new incarnation; deleted, retired; added again, another.
    expect((await addBot(f, FIXTURE.worker))!.status).toBe(201);
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    const bot = incarnationOf(f, FIXTURE.worker)!;
    expect([bot.role, bot.id === worker.id]).toEqual(["bot", false]);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.worker}?files=delete`))!.status).toBe(200);
    expect(f.read((store) => store.incarnations.byId(bot.id)?.retired)).toBeDefined();
    expect((await addBot(f, FIXTURE.worker))!.status).toBe(201);
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    expect([bot.id, worker.id]).not.toContain(incarnationOf(f, FIXTURE.worker)!.id);
  } finally {
    f.runtime.removeContainerIf = removeIf;
    await daemon.stop();
  }
}, 30_000);

test("adding a bot under a name whose earlier deletion is recorded is refused, in the owner's words", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const removeIf = f.runtime.removeContainerIf.bind(f.runtime);
  try {
    f.runtime.removeContainerIf = async (name, expected) => { if (name === vmOf(FIXTURE.bot)) throw new Error("runtime busy"); return removeIf(name, expected); };
    await removedOutright(f, "keep");
    expect(await addBot(f, FIXTURE.bot)).toMatchObject({ status: 409, body: { error: `'${FIXTURE.bot}': an earlier deletion of this name is still being carried out; pick another name, or wait until it is done (\`house kept\` shows how it goes)` } });
  } finally {
    f.runtime.removeContainerIf = removeIf;
    await daemon.stop();
  }
}, 30_000);

test("a bot's former sideworker name taken by another bot, whose own deletion is held back: deleting the first bot never takes that home", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const removeIf = f.runtime.removeContainerIf.bind(f.runtime);
  try {
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/sideworkers/${FIXTURE.worker}`))!.status).toBe(200);
    expect((await addBot(f, FIXTURE.worker))!.status).toBe(201);
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    mkdirSync(homeOf(f, FIXTURE.worker), { recursive: true });
    writeFileSync(join(homeOf(f, FIXTURE.worker), "precious.txt"), "the other bot's");
    // That bot's deletion: retired, its VM not removable yet.
    f.runtime.removeContainerIf = async (name, expected) => { if (name === vmOf(FIXTURE.worker)) throw new Error("runtime busy"); return removeIf(name, expected); };
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.worker}?files=keep`))!.status).toBe(200);
    expect(f.runtime.containers.has(vmOf(FIXTURE.worker))).toBe(true);
    await removedOutright(f, "delete");
    expect(readFileSync(join(homeOf(f, FIXTURE.worker), "precious.txt"), "utf8")).toBe("the other bot's");
  } finally {
    f.runtime.removeContainerIf = removeIf;
    await daemon.stop();
  }
}, 30_000);

test("stopping the daemon while set-aside homes are being removed does not wait for it; the next start goes on", async () => {
  const f = await householdFixture();
  let daemon = await running(f);
  const sweepAside = HomeArchive.prototype.sweepAside;
  let blocked = 0;
  const sweep = spyOn(HomeArchive.prototype, "sweepAside").mockImplementation(async function (this: HomeArchive, names, options) {
    blocked++;
    await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
    return sweepAside.call(this, names, options);
  });
  try {
    await removedOutright(f, "delete");
    await waitFor(() => blocked > 0, 5000);
    await daemon.stop(); // would never return if it waited for the sweep
    expect(readdirSync(join(homes(f), ".deleting")).length).toBeGreaterThan(0);
  } finally { sweep.mockRestore(); }
  daemon = await f.start();
  try {
    await waitFor(() => f.read((store) => store.get("deletions.aside.v1")) === "[]", 5000);
    expect(readdirSync(join(homes(f), ".deleting"))).toEqual([]);
  } finally { await daemon.stop(); }
}, 30_000);

test("a sideworker that never started frees its name: the bot spawns it again, and the name is no hold for a bot", async () => {
  const f = await householdFixture();
  withInstructions(f);
  // Its exec answers what a spawn asks: each path as itself (realpath), and READY for readiness.
  f.runtime.output = () => {
    const last = f.runtime.execs.at(-1) ?? "";
    return last.includes(" realpath ") ? last.slice(last.lastIndexOf(" ") + 1) : "READY";
  };
  const daemon = await f.start();
  const run = f.runtime.runContainer.bind(f.runtime);
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    const spawn = async () => (await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "sideworker_spawn", arguments: { name: "sw-fail", cwd: "/home/agent/projects/one", task: "Count", cpus: 1, memoryMiB: 512, worktree: false } } })).result;
    f.runtime.runContainer = async (spec) => { if (spec.name === vmOf("sw-fail")) throw new Error("no room"); return run(spec); };
    expect((await spawn()).isError).toBeFalsy();
    await waitFor(() => !f.read((store) => storedWorkers(store.agentRecords).some(({ name }) => name === "sw-fail")), 5000);
    expect(incarnationOf(f, "sw-fail")).toBeUndefined();
    // Its name is no hold: a bot may take it (and, deleted, give it back).
    f.runtime.runContainer = run;
    expect((await addBot(f, "sw-fail"))!.status).toBe(201);
    expect(incarnationOf(f, "sw-fail")?.role).toBe("bot");
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/sw-fail?files=delete`))!.status).toBe(200);
    // Again as the bot's sideworker, the runtime working: it comes up.
    expect((await spawn()).isError).toBeFalsy();
    await waitFor(() => f.runtime.containers.get(vmOf("sw-fail"))?.state === "running", 5000);
  } finally {
    f.runtime.runContainer = run;
    await daemon.stop();
  }
}, 30_000);

/**
 * The database as an install from before incarnations left it (the daemon stopped): no incarnation nor home owner
 * recorded, and their backfill (and the homes' attribution) not run yet. What the bots did is there, as they did it.
 */
function beforeIncarnations(f: HouseholdFixture) {
  const db = new Database(join(f.paths.stateDir, "household.db"));
  try { db.run("DELETE FROM home_owners"); db.run("DELETE FROM incarnations"); } finally { db.close(); }
  f.read((store) => store.delete("homes.attributed.v1"));
  f.read((store) => store.set("household.migrations.v1", JSON.stringify((JSON.parse(store.get("household.migrations.v1") ?? "[]") as { id: number }[]).filter((each) => each.id !== 13))));
}

/** The bot ran, was taken out of the config by hand (its VM kept, or deleted alone from the list); then Household was upgraded. */
async function handRemovedBeforeUpgrade(f: HouseholdFixture, vm: "kept" | "deleted") {
  const daemon = await running(f);
  try {
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).removePet(FIXTURE.house, FIXTURE.bot);
    await callControl(f.paths.socket, "/reload");
    if (vm === "deleted") {
      const [kept] = ((await f.api("GET", "/api/kept-vms"))!.body as KeptVm[]).filter((each) => each.pet === FIXTURE.bot);
      expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.bot}?vm=${encodeURIComponent(kept!.vm!)}`))!.status).toBe(200);
    }
  } finally { await daemon.stop(); }
  beforeIncarnations(f);
}

/** The workspace's archives of homes from before the upgrade, by folder name. */
const legacyArchives = (f: HouseholdFixture, name: string) => archives(f).filter((each) => each.startsWith(`legacy-${name}-`));

test("a bot taken out by hand before the upgrade, its VM gone: its home is archived at the start, nothing deleted; removing it clears the rest, and a bot added again starts empty", async () => {
  const f = await householdFixture();
  await handRemovedBeforeUpgrade(f, "deleted");
  withInstructions(f);
  const daemon = await f.start();
  try {
    expect(existsSync(homeOf(f))).toBe(false);
    const [legacy, ...more] = legacyArchives(f, FIXTURE.bot);
    expect(more).toEqual([]);
    expect(readFileSync(join(archived(f, legacy!), "home", "work", "AGENTS.md"), "utf8")).toBe(instructions(FIXTURE.bot));
    expect(f.read((store) => [store.incarnations.dormant(FIXTURE.house, FIXTURE.bot), store.incarnations.owner(FIXTURE.house, FIXTURE.bot)])).toEqual([undefined, undefined]);
    expect(f.lines.some((line) => line.includes(`is archived in ${archived(f, legacy!)}; nothing was deleted`))).toBe(true);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!.status).toBe(200);
    expect(intents(f)).toEqual([]);
    await addedAgain(f);
    expect(legacyArchives(f, FIXTURE.bot)).toEqual([legacy!]);
  } finally { await daemon.stop(); }
}, 30_000);

test("a bot taken out by hand before the upgrade, its VM kept, is dormant: put back by hand it is the same bot, with its home and memory", async () => {
  const f = await householdFixture();
  await handRemovedBeforeUpgrade(f, "kept");
  withInstructions(f);
  const daemon = await f.start();
  try {
    const dormant = f.read((store) => store.incarnations.dormant(FIXTURE.house, FIXTURE.bot))!;
    expect(f.read((store) => store.incarnations.owner(FIXTURE.house, FIXTURE.bot))).toBe(dormant.id);
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
    expect(incarnationOf(f, FIXTURE.bot)?.id).toBe(dormant.id);
    expect(readFileSync(join(homeOf(f), "work", "AGENTS.md"), "utf8")).toBe(instructions(FIXTURE.bot));
    expect(held(f)).toMatchObject({ crons: 1, memory: 3 });
    expect(archives(f)).toEqual([]);
  } finally { await daemon.stop(); }
}, 30_000);

test("a bot configured under a closed sideworker's name before the upgrade never takes the worker's home: archived, and the bot starts with a fresh one", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    mkdirSync(homeOf(f, FIXTURE.worker), { recursive: true });
    writeFileSync(join(homeOf(f, FIXTURE.worker), "precious.txt"), "the worker's");
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/sideworkers/${FIXTURE.worker}`))!.status).toBe(200);
    await waitFor(() => !f.runtime.containers.has(vmOf(FIXTURE.worker)), 5000);
  } finally { await daemon.stop(); }
  // Before the upgrade, a bot was configured under the worker's name by hand.
  await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.worker, { title: "Worker", agent: FAKE_HARNESS, key: "fake" });
  beforeIncarnations(f);
  const again = await f.start();
  try {
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    const [legacy, ...more] = legacyArchives(f, FIXTURE.worker);
    expect(more).toEqual([]);
    expect(readFileSync(join(archived(f, legacy!), "home", "precious.txt"), "utf8")).toBe("the worker's");
    expect(existsSync(join(homeOf(f, FIXTURE.worker), "precious.txt"))).toBe(false);
    expect(f.read((store) => store.incarnations.owner(FIXTURE.house, FIXTURE.worker))).toBe(incarnationOf(f, FIXTURE.worker)!.id);
  } finally { await again.stop(); }
}, 30_000);

test("the VMs are listed afresh right before old homes are looked at: a VM there since the start's first listing keeps its bot's home", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  let vm: { state: string; labels: Record<string, string>; env?: Record<string, string> } | undefined;
  try {
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).removePet(FIXTURE.house, FIXTURE.bot);
    await callControl(f.paths.socket, "/reload");
    vm = structuredClone(f.runtime.containers.get(vmOf(FIXTURE.bot))!);
  } finally { await daemon.stop(); }
  f.runtime.containers.delete(vmOf(FIXTURE.bot));
  beforeIncarnations(f);
  // Restored (outside Household) after the start's first listing, before the old homes are looked at.
  const homes = HomeArchive.prototype.homes;
  const restored = spyOn(HomeArchive.prototype, "homes").mockImplementation(async function (this: HomeArchive) {
    f.runtime.containers.set(vmOf(FIXTURE.bot), vm! as never);
    return homes.call(this);
  });
  try {
    const again = await f.start();
    try {
      expect(archives(f)).toEqual([]);
      expect(readFileSync(join(homeOf(f), "work", "AGENTS.md"), "utf8")).toBe(instructions(FIXTURE.bot));
      expect(f.read((store) => store.incarnations.owner(FIXTURE.house, FIXTURE.bot))).toBe(f.read((store) => store.incarnations.dormant(FIXTURE.house, FIXTURE.bot))!.id);
    } finally { await again.stop(); }
  } finally { restored.mockRestore(); }
}, 30_000);

test("an old home that cannot be archived holds its name: no bot of it is placed, nor told deleted, nor its home edited, and the owner is told; moved away, the bot starts empty", async () => {
  const f = await householdFixture();
  withInstructions(f);
  // A home of the name from before the upgrade, a link (Household moves only plain folders).
  const elsewhere = join(dirname(homes(f)), "elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(elsewhere, "notes.md"), "whose?");
  mkdirSync(homes(f), { recursive: true });
  symlinkSync(elsewhere, homeOf(f, "ghost"));
  const daemon = await f.start();
  try {
    const status = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
    expect(status.unresolvedHomes).toEqual([expect.stringContaining(homeOf(f, "ghost"))]);
    expect(vmFindings(status).map(({ text }) => text)).toContainEqual(expect.stringContaining(`${homeOf(f, "ghost")} (`));
    // Not to be added (the API), and added by hand: not placed, and why is logged in the owner's words.
    expect(await addBot(f, "ghost")).toMatchObject({ status: 409, body: { error: expect.stringContaining(homeOf(f, "ghost")) } });
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, "ghost", { title: "Ghost", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    expect(f.runtime.containers.has(vmOf("ghost"))).toBe(false);
    expect(f.lines.some((line) => line.includes("bot ghost is not started") && line.includes(homeOf(f, "ghost")))).toBe(true);
    // Nor is that home edited through the admin.
    expect((await f.api("PUT", `/api/houses/${FIXTURE.house}/pets/ghost/instructions`, { content: "Mine now.", revision: "x" }))!.status).toBe(409);
    expect(readdirSync(elsewhere)).toEqual(["notes.md"]);
    // Its deletion takes nothing and says nothing went: it stays in force, the name held.
    const removal = await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/ghost?files=delete`);
    expect(removal!.status).toBe(200);
    expect(JSON.stringify(removal!.body)).not.toContain('"files":"deleted"');
    expect(readFileSync(join(elsewhere, "notes.md"), "utf8")).toBe("whose?");
    expect(intents(f).filter((intent) => intent.pet === "ghost" && intent.failure?.includes("has no recorded owner"))).toHaveLength(1);
    // The owner moves it away: the deletion goes on; added again, the bot starts with an empty home.
    renameSync(homeOf(f, "ghost"), join(homes(f), "ghost-moved"));
    await callControl(f.paths.socket, "/reload");
    expect(intents(f).filter((intent) => intent.pet === "ghost")).toEqual([]);
    expect((await callControl<StatusReport>(f.paths.socket, "/status"))!.unresolvedHomes).toBeUndefined();
    expect((await addBot(f, "ghost"))!.status).toBe(201);
    await waitFor(() => f.runtime.containers.get(vmOf("ghost"))?.state === "running", 5000);
    expect(incarnationOf(f, "ghost")?.role).toBe("bot");
  } finally { await daemon.stop(); }
}, 30_000);

test("only a deletion in force holds a name: a bot put back by hand under a deletion waiting for the owner runs, with its incarnation", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const before = readFileSync(f.paths.configFile, "utf8");
  // The removal written, the record of it not; the config as it was: the removal waits for the owner.
  const written = spyOn(Deletions.prototype, "written").mockImplementation(() => { writeFileSync(f.paths.configFile, before); throw new Error("database is locked"); });
  try { expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!.status).toBe(200); } finally { written.mockRestore(); }
  // Taken out by hand (its VM kept), then Household upgraded; put back by hand after.
  await new ConfigStore(f.paths.configFile, knownChannelKinds, []).removePet(FIXTURE.house, FIXTURE.bot);
  await callControl(f.paths.socket, "/reload");
  await daemon.stop();
  beforeIncarnations(f);
  const again = await f.start();
  try {
    expect(intents(f).filter((intent) => intent.pet === FIXTURE.bot && intent.needsOwner !== undefined)).toHaveLength(1);
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
    expect(incarnationOf(f, FIXTURE.bot)?.role).toBe("bot");
    expect(f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot)).toBe(true);
  } finally { await again.stop(); }
}, 30_000);

test("a deletion in force holds its name: a bot put back by hand meanwhile is not placed, its identity kept until its VM is gone; then a new one starts", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const remove = f.runtime.removeContainer.bind(f.runtime);
  try {
    f.runtime.removeContainer = async (name) => { if (name === vmOf(FIXTURE.bot)) throw new Error("runtime busy"); return remove(name); };
    const deleted = incarnationOf(f, FIXTURE.bot)!;
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!.status).toBe(200);
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    expect(incarnationOf(f, FIXTURE.bot)?.id).toBe(deleted.id);
    expect(f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot)).toBe(false);
    expect(f.lines.some((line) => line.includes(`bot ${FIXTURE.bot} is not started until its old VM is deleted`))).toBe(true);
    f.runtime.removeContainer = remove;
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
    expect(f.read((store) => store.incarnations.byId(deleted.id)?.retired)).toBeDefined();
    expect([incarnationOf(f, FIXTURE.bot)?.role, incarnationOf(f, FIXTURE.bot)?.id === deleted.id]).toEqual(["bot", false]);
  } finally {
    f.runtime.removeContainer = remove;
    await daemon.stop();
  }
}, 30_000);

test("a sideworker's identity survives no crash between its retirement and its record dropped, either way round: the next start frees the name", async () => {
  // Retired, then cut off before its record went (a failed start's rollback): the next start drops the record.
  {
    const f = await householdFixture();
    withInstructions(f);
    f.runtime.output = () => {
      const last = f.runtime.execs.at(-1) ?? "";
      return last.includes(" realpath ") ? last.slice(last.lastIndexOf(" ") + 1) : "READY";
    };
    const daemon = await f.start();
    const run = f.runtime.runContainer.bind(f.runtime);
    type Persisting = { persist(next: { name: string }[], ...rest: unknown[]): void };
    const persist = (Sideworkers.prototype as unknown as Persisting).persist;
    let failed = false;
    const cut = spyOn(Sideworkers.prototype as unknown as Persisting, "persist").mockImplementation(function (this: Persisting, next, ...rest) {
      if (failed && !next.some((worker) => worker.name === "sw-cut")) throw new Error("killed");
      return persist.call(this, next, ...rest);
    });
    try {
      await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
      f.runtime.runContainer = async (spec) => { if (spec.name === vmOf("sw-cut")) { failed = true; throw new Error("no room"); } return run(spec); };
      const spawned = (await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "sideworker_spawn", arguments: { name: "sw-cut", cwd: "/home/agent/projects/one", task: "Count", cpus: 1, memoryMiB: 512, worktree: false } } })).result;
      expect(spawned.isError).toBeFalsy();
      await waitFor(() => f.lines.some((line) => line.includes("sideworker work/sw-cut did not start")), 5000);
      expect([f.read((store) => storedWorkers(store.agentRecords).some(({ name }) => name === "sw-cut")), incarnationOf(f, "sw-cut")]).toEqual([true, undefined]);
    } finally {
      cut.mockRestore();
      f.runtime.runContainer = run;
      await daemon.stop();
    }
    const again = await f.start();
    try {
      expect(f.read((store) => storedWorkers(store.agentRecords).some(({ name }) => name === "sw-cut"))).toBe(false);
      expect((await addBot(f, "sw-cut"))!.status).toBe(201);
    } finally { await again.stop(); }
  }
  // Its record gone, cut off before it was retired, its VM gone too: the next start retires it.
  {
    const f = await householdFixture();
    const daemon = await running(f);
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    const worker = incarnationOf(f, FIXTURE.worker)!;
    await daemon.stop();
    f.read((store) => setWorkers(store.agentRecords, []));
    f.runtime.containers.delete(vmOf(FIXTURE.worker));
    const again = await f.start();
    try {
      expect(f.read((store) => store.incarnations.byId(worker.id)?.retired)).toBeDefined();
      expect((await addBot(f, FIXTURE.worker))!.status).toBe(201);
    } finally { await again.stop(); }
  }
}, 60_000);

test("a bot added under a closed sideworker's name never takes up its home: that home is archived first, and the bot starts with an empty one", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    mkdirSync(homeOf(f, FIXTURE.worker), { recursive: true });
    writeFileSync(join(homeOf(f, FIXTURE.worker), "precious.txt"), "the worker's");
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/sideworkers/${FIXTURE.worker}`))!.status).toBe(200);
    await waitFor(() => !f.runtime.containers.has(vmOf(FIXTURE.worker)), 5000);
    expect((await addBot(f, FIXTURE.worker))!.status).toBe(201);
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    const [archive, ...more] = archives(f);
    expect([archive?.startsWith(`${FIXTURE.worker}-`), more]).toEqual([true, []]);
    expect(readFileSync(join(archived(f, archive!), "home", "precious.txt"), "utf8")).toBe("the worker's");
    expect(existsSync(join(homeOf(f, FIXTURE.worker), "precious.txt"))).toBe(false);
    expect(f.read((store) => store.incarnations.owner(FIXTURE.house, FIXTURE.worker))).toBe(incarnationOf(f, FIXTURE.worker)!.id);
  } finally { await daemon.stop(); }
}, 30_000);

test("a sideworker is never spawned under a name whose old home is left in place, owned by none", async () => {
  const f = await householdFixture();
  withInstructions(f);
  f.runtime.output = () => {
    const last = f.runtime.execs.at(-1) ?? "";
    return last.includes(" realpath ") ? last.slice(last.lastIndexOf(" ") + 1) : "READY";
  };
  // A home of the name from before the upgrade that cannot be archived (a link): left in place, owned by none.
  const elsewhere = join(dirname(homes(f)), "elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  mkdirSync(homes(f), { recursive: true });
  symlinkSync(elsewhere, homeOf(f, "sw-ghost"));
  const daemon = await f.start();
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    const spawned = (await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "sideworker_spawn", arguments: { name: "sw-ghost", cwd: "/home/agent/projects/one", task: "Count", cpus: 1, memoryMiB: 512, worktree: false } } })).result;
    expect(spawned.isError).toBe(true);
    expect([incarnationOf(f, "sw-ghost"), f.read((store) => store.incarnations.owner(FIXTURE.house, "sw-ghost"))]).toEqual([undefined, undefined]);
  } finally { await daemon.stop(); }
}, 30_000);

test("a deletion recorded before the upgrade keeps B5's meaning: retried while another holds the name, its VM gone, it touches nothing of that one's (token, disk, home, records)", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    const owner = f.runtime.containers.get(vmOf(FIXTURE.bot))!.labels["household.owner"]!;
    // Taken out by hand; its kept VM's deletion asked from the list, the VM another Household's by then: skipped.
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).removePet(FIXTURE.house, FIXTURE.bot);
    await callControl(f.paths.socket, "/reload");
    const [kept] = ((await f.api("GET", "/api/kept-vms"))!.body as KeptVm[]).filter((each) => each.pet === FIXTURE.bot);
    const request = Deletions.prototype.request;
    const foreign = spyOn(Deletions.prototype, "request").mockImplementation(function (this: Deletions, ...args: Parameters<Deletions["request"]>) {
      const id = request.apply(this, args);
      f.runtime.containers.get(vmOf(FIXTURE.bot))!.labels["household.owner"] = "0123456789ab";
      return id;
    });
    try { expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.bot}?vm=${encodeURIComponent(kept!.vm!)}`))!.status).toBe(200); } finally { foreign.mockRestore(); }
    f.runtime.containers.get(vmOf(FIXTURE.bot))!.labels["household.owner"] = owner;
    // Put back by hand, it runs on.
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
  } finally { await daemon.stop(); }
  // As that skipped deletion was recorded before incarnations: bound to none. Then Household is upgraded.
  beforeIncarnations(f);
  f.read((store) => store.set("deletions.v1", JSON.stringify(intents(f).map(({ incarnation: _bound, ...intent }) => intent))));
  const skipped = intents(f).find((intent) => intent.pet === FIXTURE.bot && intent.skipped !== undefined)!;
  const again = await f.start();
  try {
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
    const holder = incarnationOf(f, FIXTURE.bot)!;
    // Its VM goes by other means; the old deletion is retried from the list.
    f.runtime.containers.delete(vmOf(FIXTURE.bot));
    f.reopenTokens();
    const before = { token: tokenOf(f, FIXTURE.bot), disks: [...f.runtime.disks].sort(), held: held(f) };
    const calls = f.runtime.calls.length;
    expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.bot}?vm=${encodeURIComponent(skipped.vm!)}&action=retry`))!.status).toBe(200);
    expect(intents(f).filter((intent) => intent.id === skipped.id)).toEqual([]);
    expect(f.runtime.calls.slice(calls).filter((call) => call.startsWith("rm disk"))).toEqual([]);
    f.reopenTokens();
    expect({ token: tokenOf(f, FIXTURE.bot), disks: [...f.runtime.disks].sort(), held: held(f) }).toEqual(before);
    expect(readFileSync(join(homeOf(f), "work", "AGENTS.md"), "utf8")).toBe(instructions(FIXTURE.bot));
    expect(f.read((store) => store.incarnations.byId(holder.id)?.retired)).toBeUndefined();
  } finally { await again.stop(); }
}, 30_000);

/** Has the reload that runs the next removal find the bot's VM another Household's (relabelled once it is asked). */
function foreignOnceAsked(f: HouseholdFixture) {
  const confirm = Deletions.prototype.confirm;
  return spyOn(Deletions.prototype, "confirm").mockImplementation(function (this: Deletions, ids) {
    confirm.call(this, ids);
    f.runtime.containers.get(vmOf(FIXTURE.bot))!.labels["household.owner"] = "0123456789ab";
  });
}

test("a deletion skipped (its VM another Household's) leaves the bot's identity as it was: put back, it is the same bot, and nothing of it is archived", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    const original = incarnationOf(f, FIXTURE.bot)!;
    const owner = f.runtime.containers.get(vmOf(FIXTURE.bot))!.labels["household.owner"]!;
    const foreign = foreignOnceAsked(f);
    try { expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!.status).toBe(200); } finally { foreign.mockRestore(); }
    expect(intents(f).filter((intent) => intent.pet === FIXTURE.bot).map((intent) => intent.skipped !== undefined)).toEqual([true]);
    expect(incarnationOf(f, FIXTURE.bot)?.id).toBe(original.id);
    // Its VM is this Household's again; the owner puts the bot back by hand.
    f.runtime.containers.get(vmOf(FIXTURE.bot))!.labels["household.owner"] = owner;
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
    expect(incarnationOf(f, FIXTURE.bot)?.id).toBe(original.id);
    expect([intents(f).filter((intent) => intent.formerHome), archives(f)]).toEqual([[], []]);
    expect(readFileSync(join(homeOf(f), "work", "AGENTS.md"), "utf8")).toBe(instructions(FIXTURE.bot));
  } finally { await daemon.stop(); }
}, 30_000);

test("a skipped deletion retried after another bot was put in its place, its VM gone, is superseded: nothing of the new bot is touched", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    const original = incarnationOf(f, FIXTURE.bot)!;
    const owner = f.runtime.containers.get(vmOf(FIXTURE.bot))!.labels["household.owner"]!;
    const foreign = foreignOnceAsked(f);
    try { expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!.status).toBe(200); } finally { foreign.mockRestore(); }
    const skipped = intents(f).find((intent) => intent.pet === FIXTURE.bot && intent.skipped !== undefined)!;
    // The VM made this Household's again, the bot put back, then deleted for good: its identity retired.
    f.runtime.containers.get(vmOf(FIXTURE.bot))!.labels["household.owner"] = owner;
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    await removedOutright(f, "delete");
    expect(f.read((store) => store.incarnations.byId(original.id)?.retired)).toBeDefined();
    // Another bot under the name, with files, a task and a message of its own.
    expect((await addBot(f, FIXTURE.bot))!.status).toBe(201);
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
    const replacement = incarnationOf(f, FIXTURE.bot)!;
    await ran(f);
    f.read((store) => { cronsOf(store).create(FIXTURE.house, FIXTURE.bot, { name: "Notes", body: "Read them.", cron: "0 9 * * *" }, Date.now(), null); store.add(FIXTURE.house, FIXTURE.bot, { origin: "cli", text: "for the new one" }); });
    const before = { held: held(f), disks: [...f.runtime.disks].sort() };
    // Its VM gone by other means, the bot taken out by hand; the first, skipped deletion retried from the list.
    f.runtime.containers.delete(vmOf(FIXTURE.bot));
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).removePet(FIXTURE.house, FIXTURE.bot);
    await callControl(f.paths.socket, "/reload");
    const retried = await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.bot}?vm=${encodeURIComponent(skipped.vm!)}&action=retry`);
    expect(retried!.status).toBe(200);
    expect(intents(f).filter((intent) => intent.id === skipped.id)).toEqual([]);
    expect(f.lines.some((line) => line.includes(`bot ${FIXTURE.house}/${FIXTURE.bot}: its deletion was not carried out: the name is another bot's now`))).toBe(true);
    expect({ held: held(f), disks: [...f.runtime.disks].sort() }).toEqual(before);
    expect(readFileSync(join(homeOf(f), "work", "AGENTS.md"), "utf8")).toBe(instructions(FIXTURE.bot));
    expect(f.read((store) => store.incarnations.byId(replacement.id)?.retired)).toBeUndefined();
  } finally { await daemon.stop(); }
}, 30_000);

test("removing a bot taken out by hand but still named in an inbox takes it out of the inbox too: a bot added again is not subscribed", async () => {
  const f = await householdFixture();
  const config = new ConfigStore(f.paths.configFile, knownChannelKinds, []);
  await config.putInbox(FIXTURE.house, houseInboxSchema.parse({ name: "feed", title: "Releases", channel: FIXTURE.chat, pets: [FIXTURE.bot], quiet: [FIXTURE.bot], source: { kind: "rss", url: "https://example.com/releases.atom" } }), true);
  const daemon = await running(f);
  try {
    // Taken out of the bots by hand, and out of its channel, but left in the inbox's subscribers.
    const doc = parseDocument(readFileSync(f.paths.configFile, "utf8"));
    doc.deleteIn(["houses", FIXTURE.house, "pets", FIXTURE.bot]);
    doc.setIn(["houses", FIXTURE.house, "channels", 0, "pets"], doc.createNode([]));
    writeFileSync(f.paths.configFile, doc.toString());
    await callControl(f.paths.socket, "/reload");
    expect((await config.load()).houses[0]!.inboxes?.[0]?.pets).toEqual([FIXTURE.bot]);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!.status).toBe(200);
    expect([(await config.load()).houses[0]!.inboxes?.[0]?.pets, (await config.load()).houses[0]!.inboxes?.[0]?.quiet]).toEqual([[], []]);
    await config.addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    expect((await config.load()).houses[0]!.inboxes?.[0]?.pets).toEqual([]);
  } finally { await daemon.stop(); }
}, 30_000);

test("a former agent's home that could not be archived yet is told as such, not as an old VM still to delete", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    mkdirSync(homeOf(f, FIXTURE.worker), { recursive: true });
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/sideworkers/${FIXTURE.worker}`))!.status).toBe(200);
    await waitFor(() => !f.runtime.containers.has(vmOf(FIXTURE.worker)), 5000);
    const keep = spyOn(HomeArchive.prototype, "keep").mockImplementation(async () => { throw new Error("disk full"); });
    try {
      await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.worker, { title: "Worker", agent: FAKE_HARNESS, key: "fake" });
      await callControl(f.paths.socket, "/reload");
      await callControl(f.paths.socket, "/reload");
    } finally { keep.mockRestore(); }
    const said = f.lines.filter((line) => line.includes(`bot ${FIXTURE.worker} is not started`));
    expect(said.some((line) => line.includes("was a former agent's") && line.includes("disk full") && line.includes("move that folder away yourself"))).toBe(true);
    expect(said.some((line) => line.includes("until its old VM is deleted"))).toBe(false);
  } finally { await daemon.stop(); }
}, 30_000);

test("the homes' attribution waits for a VM listing that works: while it fails, nothing is archived, adopted or refused; the next pass that works attributes", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    // A bot of the config under a name that was a sideworker's before the upgrade, running on that home.
    expect((await addBot(f, "sw-x"))!.status).toBe(201);
    await waitFor(() => f.runtime.containers.get(vmOf("sw-x"))?.state === "running", 5000);
  } finally { await daemon.stop(); }
  f.read((store) => store.set("sideworkers.v1.used-by", JSON.stringify({ ...JSON.parse(store.get("sideworkers.v1.used-by") ?? "{}"), [`${FIXTURE.house}/sw-x`]: FIXTURE.bot })));
  mkdirSync(homeOf(f, "sw-x"), { recursive: true });
  beforeIncarnations(f);
  // Each attribution pass's VM listing fails while `failing` holds.
  const list = f.runtime.listContainers.bind(f.runtime);
  let failing = true, failNext = false, failures = 0;
  f.runtime.listContainers = async (label) => { if (failNext) { failNext = false; failures++; throw new Error("msb did not answer"); } return list(label); };
  const homes = HomeArchive.prototype.homes;
  const pass = spyOn(HomeArchive.prototype, "homes").mockImplementation(async function (this: HomeArchive) {
    if (failing) failNext = true;
    return homes.call(this);
  });
  let again: Awaited<ReturnType<HouseholdFixture["start"]>> | undefined;
  try {
    again = await f.start();
    await callControl(f.paths.socket, "/reload");
    expect(failures).toBeGreaterThanOrEqual(2);
    // Told at once, at the start too (before any config is applied), redacted, never withheld whole.
    expect(f.lines.filter((line) => line.includes("the VMs could not be listed")).slice(0, 2).map((line) => line.includes("(msb did not answer); Household tries again at the next reload"))).toEqual([true, true]);
    // The admin reads the former worker's bot's instructions meanwhile: allowed, as before, and its home claimed by none.
    expect((await f.api("GET", `/api/houses/${FIXTURE.house}/pets/sw-x/instructions`))!.status).toBe(200);
    // The bots ran on as before: none refused, no home archived nor claimed.
    expect([f.runtime.containers.get(vmOf(FIXTURE.bot))?.state, f.runtime.containers.get(vmOf("sw-x"))?.state]).toEqual(["running", "running"]);
    expect(f.read((store) => [store.get("homes.attributed.v1"), store.incarnations.owner(FIXTURE.house, FIXTURE.bot), store.incarnations.owner(FIXTURE.house, "sw-x")])).toEqual([undefined, undefined, undefined]);
    expect(archives(f)).toEqual([]);
    // The listing works again: the next reload attributes (the bot's home its own; the former worker's left, a VM on it).
    failing = false;
    await callControl(f.paths.socket, "/reload");
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("running");
    expect(readFileSync(join(homeOf(f), "work", "AGENTS.md"), "utf8")).toBe(instructions(FIXTURE.bot));
    expect(f.read((store) => [store.get("homes.attributed.v1"), store.incarnations.owner(FIXTURE.house, FIXTURE.bot), store.incarnations.owner(FIXTURE.house, "sw-x")])).toEqual(["done", incarnationOf(f, FIXTURE.bot)!.id, undefined]);
    expect(archives(f)).toEqual([]);
  } finally {
    pass.mockRestore();
    f.runtime.listContainers = list;
    await again?.stop();
  }
}, 30_000);

test("a VM under the name in any state (paused, running) keeps an old home in place at the upgrade: nothing archived; its bot's stop says why", async () => {
  for (const state of ["paused", "running"]) {
    const f = await householdFixture();
    const daemon = await running(f);
    try {
      expect((await addBot(f, "sw-x"))!.status).toBe(201);
      await waitFor(() => f.runtime.containers.get(vmOf("sw-x"))?.state === "running", 5000);
    } finally { await daemon.stop(); }
    // Before the upgrade: the name was once a sideworker's of the bot, its home has files, and its VM is in that state.
    f.read((store) => store.set("sideworkers.v1.used-by", JSON.stringify({ ...JSON.parse(store.get("sideworkers.v1.used-by") ?? "{}"), [`${FIXTURE.house}/sw-x`]: FIXTURE.bot })));
    mkdirSync(homeOf(f, "sw-x"), { recursive: true });
    writeFileSync(join(homeOf(f, "sw-x"), "notes.md"), "its own");
    f.runtime.containers.get(vmOf("sw-x"))!.state = state;
    beforeIncarnations(f);
    const again = await f.start();
    try {
      expect([state, legacyArchives(f, "sw-x")]).toEqual([state, []]);
      expect(readFileSync(join(homeOf(f, "sw-x"), "notes.md"), "utf8")).toBe("its own");
      expect((await callControl<StatusReport>(f.paths.socket, "/status"))!.unresolvedHomes).toEqual([expect.stringContaining("a VM under its name uses it")]);
      // Its bot, in the config, is not started: stopping its running VM says why (never that it left the config).
      if (state === "running") {
        const said = f.lines.filter((line) => line.includes(`bot ${FIXTURE.house}/sw-x: stopped`));
        expect([said.some((line) => line.includes("stopped, not started:") && line.includes(homeOf(f, "sw-x"))), said.some((line) => line.includes("not in the config"))]).toEqual([true, false]);
      }
    } finally { await again.stop(); }
  }
}, 60_000);

test("a deletion of a bot's files alone that finds a VM under its name (another Household's) refuses: nothing retired, nothing removed", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    const own = incarnationOf(f, FIXTURE.bot)!;
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).removePet(FIXTURE.house, FIXTURE.bot);
    await callControl(f.paths.socket, "/reload");
    const [kept] = ((await f.api("GET", "/api/kept-vms"))!.body as KeptVm[]).filter((each) => each.pet === FIXTURE.bot);
    expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.bot}?vm=${encodeURIComponent(kept!.vm!)}`))!.status).toBe(200);
    // Another Household's VM under the name now.
    f.runtime.containers.set(vmOf(FIXTURE.bot), { state: "running", labels: { "household.owner": "0123456789ab" } } as never);
    const removal = await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`);
    expect(JSON.stringify(removal!.body)).toContain("a VM of another Household has its name");
    expect(intents(f).filter((intent) => intent.pet === FIXTURE.bot).map((intent) => intent.skipped)).toEqual(["a VM of another Household has its name: nothing of it is deleted while one is there"]);
    expect(f.read((store) => store.incarnations.byId(own.id)?.retired)).toBeUndefined();
    expect(held(f)).toMatchObject({ crons: 1, memory: 3 });
    expect(readFileSync(join(homeOf(f), "work", "AGENTS.md"), "utf8")).toBe(instructions(FIXTURE.bot));
  } finally { await daemon.stop(); }
}, 30_000);

test("a skipped removal of a kept VM retried while another bot runs under the name is superseded before anything changes: that bot's token and chat route stay", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    const owner = f.runtime.containers.get(vmOf(FIXTURE.bot))!.labels["household.owner"]!;
    // Taken out by hand; its kept VM's deletion asked from the list, the VM another Household's by then: skipped.
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).removePet(FIXTURE.house, FIXTURE.bot);
    await callControl(f.paths.socket, "/reload");
    const [kept] = ((await f.api("GET", "/api/kept-vms"))!.body as KeptVm[]).filter((each) => each.pet === FIXTURE.bot);
    const request = Deletions.prototype.request;
    const foreign = spyOn(Deletions.prototype, "request").mockImplementation(function (this: Deletions, ...args: Parameters<Deletions["request"]>) {
      const id = request.apply(this, args);
      f.runtime.containers.get(vmOf(FIXTURE.bot))!.labels["household.owner"] = "0123456789ab";
      return id;
    });
    try { expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.bot}?vm=${encodeURIComponent(kept!.vm!)}`))!.status).toBe(200); } finally { foreign.mockRestore(); }
    const skipped = intents(f).find((intent) => intent.pet === FIXTURE.bot && intent.skipped !== undefined)!;
    expect(skipped.incarnation).toBeDefined();
    // The VM this Household's again, the bot put back, then deleted for good; another bot under the name runs.
    f.runtime.containers.get(vmOf(FIXTURE.bot))!.labels["household.owner"] = owner;
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    await removedOutright(f, "delete");
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
    const replacement = incarnationOf(f, FIXTURE.bot)!;
    expect(replacement.id).not.toBe(skipped.incarnation);
    f.reopenTokens();
    const token = tokenOf(f, FIXTURE.bot);
    expect(token).toBeDefined();
    // The first, skipped removal retried from the list.
    expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.bot}?vm=${encodeURIComponent(skipped.vm!)}&action=retry`))!.status).toBe(200);
    expect(intents(f).filter((intent) => intent.id === skipped.id)).toEqual([]);
    expect(tokenOf(f, FIXTURE.bot)).toBe(token);
    expect(f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot)).toBe(true);
    expect(f.read((store) => store.incarnations.byId(replacement.id)?.retired)).toBeUndefined();
  } finally { await daemon.stop(); }
}, 30_000);

test("while its VM's removal is under way, a bot being deleted is given nothing: a message for it is not submitted; the deletion skipped and the bot put back, it is", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const removeIf = f.runtime.removeContainerIf.bind(f.runtime);
  const held = gate();
  let entered = false;
  type Flushing = { flush(house: string, pet: string): Promise<void> };
  const flush = (Delivery.prototype as unknown as Flushing).flush;
  let flushed = 0;
  const counting = spyOn(Delivery.prototype as unknown as Flushing, "flush").mockImplementation(async function (this: Flushing, house, pet) {
    await flush.call(this, house, pet);
    if (pet === FIXTURE.bot) flushed++;
  });
  try {
    expect((await addBot(f, "desk"))!.status).toBe(201);
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === "desk"), 5000);
    // Its VM's removal stalls, then finds the VM replaced: the deletion is skipped.
    f.runtime.removeContainerIf = async (name, expected) => { if (name === vmOf(FIXTURE.bot)) { entered = true; await held.opened; return "mismatch"; } return removeIf(name, expected); };
    const deleting = f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`);
    await waitFor(() => entered, 5000);
    const before = flushed;
    const sent = await f.mcp("desk", { method: "tools/call", params: { name: "house_send", arguments: { to: FIXTURE.bot, text: "while it goes" } } });
    expect(sent.result.isError).toBeFalsy();
    await waitFor(() => flushed > before, 5000);
    expect(f.runtime.execs.some((command) => command.includes("while it goes"))).toBe(false);
    held.open();
    expect((await deleting)!.status).toBe(200);
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => f.runtime.execs.some((command) => command.includes("while it goes")), 5000);
  } finally {
    held.open();
    counting.mockRestore();
    f.runtime.removeContainerIf = removeIf;
    await daemon.stop();
  }
}, 30_000);

test("a bot taken out by hand still named in an inbox: a removal whose checks fail leaves the subscription; one cut off before its cleanup finishes it on the next reload", async () => {
  const f = await householdFixture();
  const config = new ConfigStore(f.paths.configFile, knownChannelKinds, []);
  await config.putInbox(FIXTURE.house, houseInboxSchema.parse({ name: "feed", title: "Releases", channel: FIXTURE.chat, pets: [FIXTURE.bot], source: { kind: "rss", url: "https://example.com/releases.atom" } }), true);
  const daemon = await running(f);
  try {
    const doc = parseDocument(readFileSync(f.paths.configFile, "utf8"));
    doc.deleteIn(["houses", FIXTURE.house, "pets", FIXTURE.bot]);
    doc.setIn(["houses", FIXTURE.house, "channels", 0, "pets"], doc.createNode([]));
    writeFileSync(f.paths.configFile, doc.toString());
    await callControl(f.paths.socket, "/reload");
    // Keeping the files cannot be done (the home cannot be moved into the archive): refused, the inbox as it was.
    const refusal = spyOn(HomeArchive.prototype, "refusal").mockImplementation(async () => "its home folder is on another file system");
    try { expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`))!.status).not.toBe(200); } finally { refusal.mockRestore(); }
    expect((await config.load()).houses[0]!.inboxes?.[0]?.pets).toEqual([FIXTURE.bot]);
    // The cleanup failing once (a crash, a locked file): the deletion waits, and the next reload finishes it.
    const failing = spyOn(ConfigStore.prototype, "removeReferences").mockImplementationOnce(async () => { throw new Error("killed"); });
    try { expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!.status).toBe(200); } finally { failing.mockRestore(); }
    expect(intents(f).filter((intent) => intent.pet === FIXTURE.bot && intent.references === "pending")).toHaveLength(1);
    expect((await config.load()).houses[0]!.inboxes?.[0]?.pets).toEqual([FIXTURE.bot]);
    await callControl(f.paths.socket, "/reload");
    expect(intents(f)).toEqual([]);
    expect((await config.load()).houses[0]!.inboxes?.[0]?.pets).toEqual([]);
  } finally { await daemon.stop(); }
}, 30_000);

test("deleting a workspace takes the files of its bots already gone from the config too: a bot made again there starts empty", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    // Taken out by hand, its kept VM deleted alone: its home and records are left.
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).removePet(FIXTURE.house, FIXTURE.bot);
    await callControl(f.paths.socket, "/reload");
    const [kept] = ((await f.api("GET", "/api/kept-vms"))!.body as KeptVm[]).filter((each) => each.pet === FIXTURE.bot);
    expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.bot}?vm=${encodeURIComponent(kept!.vm!)}`))!.status).toBe(200);
    expect(held(f)).toMatchObject({ crons: 1, memory: 3 });
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=delete`))!.status).toBe(200);
    expect([existsSync(homeOf(f)), held(f)]).toEqual([false, NOTHING]);
    // The workspace and the bot made again under the same names: it starts empty.
    const config = new ConfigStore(f.paths.configFile, knownChannelKinds, []);
    await config.createHouse(FIXTURE.house);
    await config.addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
    expect(held(f)).toEqual(NOTHING);
    expect(existsSync(join(homeOf(f), "work", "AGENTS.md"))).toBe(false);
  } finally { await daemon.stop(); }
}, 30_000);

test("while the old homes are not attributed, a bot new to the config never starts on a home with no owner: it waits, then starts on a fresh one, the old one archived", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    mkdirSync(homeOf(f, FIXTURE.worker), { recursive: true });
    writeFileSync(join(homeOf(f, FIXTURE.worker), "precious.txt"), "the worker's");
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/sideworkers/${FIXTURE.worker}`))!.status).toBe(200);
    await waitFor(() => !f.runtime.containers.has(vmOf(FIXTURE.worker)), 5000);
  } finally { await daemon.stop(); }
  beforeIncarnations(f);
  // The attribution pass's listing fails while `failing` holds; the reconcile's own listing works.
  const list = f.runtime.listContainers.bind(f.runtime);
  let failing = true, failNext = false;
  f.runtime.listContainers = async (label) => { if (failNext) { failNext = false; throw new Error("msb did not answer"); } return list(label); };
  const homes = HomeArchive.prototype.homes;
  const pass = spyOn(HomeArchive.prototype, "homes").mockImplementation(async function (this: HomeArchive) {
    if (failing) failNext = true;
    return homes.call(this);
  });
  let again: Awaited<ReturnType<HouseholdFixture["start"]>> | undefined;
  try {
    again = await f.start();
    // A bot configured now under the worker's former name: not started on the worker's files.
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.worker, { title: "Worker", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    expect(f.runtime.containers.has(vmOf(FIXTURE.worker))).toBe(false);
    expect(f.lines.some((line) => line.includes(`bot ${FIXTURE.worker} is not started: its home folder`) && line.includes("it starts once that is done"))).toBe(true);
    // The listing works again: attributed, the worker's home archived, the bot started on a fresh one.
    failing = false;
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    const [legacy] = legacyArchives(f, FIXTURE.worker);
    expect(readFileSync(join(archived(f, legacy!), "home", "precious.txt"), "utf8")).toBe("the worker's");
    expect(existsSync(join(homeOf(f, FIXTURE.worker), "precious.txt"))).toBe(false);
  } finally {
    pass.mockRestore();
    f.runtime.listContainers = list;
    await again?.stop();
  }
}, 30_000);

test("a bot's config fields are cleared only once its VM is found its own and gone: a removal that finds another VM leaves its inbox subscription", async () => {
  const f = await householdFixture();
  const config = new ConfigStore(f.paths.configFile, knownChannelKinds, []);
  await config.putInbox(FIXTURE.house, houseInboxSchema.parse({ name: "feed", title: "Releases", channel: FIXTURE.chat, pets: [FIXTURE.bot], source: { kind: "rss", url: "https://example.com/releases.atom" } }), true);
  const daemon = await running(f);
  try {
    // Taken out of the bots by hand (its VM kept), but left in the inbox's subscribers.
    const doc = parseDocument(readFileSync(f.paths.configFile, "utf8"));
    doc.deleteIn(["houses", FIXTURE.house, "pets", FIXTURE.bot]);
    doc.setIn(["houses", FIXTURE.house, "channels", 0, "pets"], doc.createNode([]));
    writeFileSync(f.paths.configFile, doc.toString());
    await callControl(f.paths.socket, "/reload");
    // The removal finds its VM another Household's: skipped, and the config as it was.
    const request = Deletions.prototype.request;
    const foreign = spyOn(Deletions.prototype, "request").mockImplementation(function (this: Deletions, ...args: Parameters<Deletions["request"]>) {
      const id = request.apply(this, args);
      f.runtime.containers.get(vmOf(FIXTURE.bot))!.labels["household.owner"] = "0123456789ab";
      return id;
    });
    try { expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!.status).toBe(200); } finally { foreign.mockRestore(); }
    expect(intents(f).filter((intent) => intent.pet === FIXTURE.bot).map((intent) => intent.skipped !== undefined)).toEqual([true]);
    expect((await config.load()).houses[0]!.inboxes?.[0]?.pets).toEqual([FIXTURE.bot]);
  } finally { await daemon.stop(); }
}, 30_000);

test("a first VM listing that fails at the start does not stop it: the owner is told, the next reload lists them, and the bot runs", async () => {
  const f = await householdFixture();
  const list = f.runtime.listContainers.bind(f.runtime);
  let first = true;
  f.runtime.listContainers = async (label) => { if (first) { first = false; throw new Error("msb did not answer"); } return list(label); };
  let daemon: Awaited<ReturnType<HouseholdFixture["start"]>> | undefined;
  try {
    daemon = await f.start();
    expect(f.lines.some((line) => line.includes("the VMs could not be listed at the start (msb did not answer); Household starts all the same"))).toBe(true);
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
    expect(f.read((store) => store.get("homes.attributed.v1"))).toBe("done");
  } finally {
    f.runtime.listContainers = list;
    await daemon?.stop();
  }
}, 30_000);

test("a first VM listing that fails at the start makes the sideworkers' recovery wait: no identity is retired for a VM it could not see", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
  const worker = incarnationOf(f, FIXTURE.worker)!;
  await daemon.stop();
  // Its record gone (as a crash may leave it), its VM still there: only a listing tells the two cases apart.
  f.read((store) => setWorkers(store.agentRecords, []));
  // A new daemon process has listed nothing yet (the fixture's plane outlives the daemon: emptied as one would be).
  const real = f.runtime.listContainers.bind(f.runtime);
  f.runtime.listContainers = async () => [];
  await f.pets.refreshResources();
  f.runtime.listContainers = real;
  // Every listing fails until the start has done its recovery: up to the first reload's look at the old homes.
  const list = f.runtime.listContainers.bind(f.runtime);
  let failing = true, passes = 0;
  f.runtime.listContainers = async (label) => { if (failing) throw new Error("msb did not answer"); return list(label); };
  const homes = HomeArchive.prototype.homes;
  const listed = spyOn(HomeArchive.prototype, "homes").mockImplementation(async function (this: HomeArchive) {
    if (++passes >= 2) failing = false;
    return homes.call(this);
  });
  let again: Awaited<ReturnType<HouseholdFixture["start"]>> | undefined;
  try {
    again = await f.start();
    expect(failing).toBe(false);
    expect(f.read((store) => store.incarnations.byId(worker.id)?.retired)).toBeUndefined();
  } finally {
    listed.mockRestore();
    f.runtime.listContainers = list;
    await again?.stop();
  }
}, 30_000);

test("a files choice given on a name whose deletion was recorded before the upgrade is its own deletion: the home and memory go, and a bot made again starts empty", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const before = readFileSync(f.paths.configFile, "utf8");
  // The removal written, the record of it not: it waits for the owner. Then the bot is taken out by hand (VM kept).
  const written = spyOn(Deletions.prototype, "written").mockImplementation(() => { writeFileSync(f.paths.configFile, before); throw new Error("database is locked"); });
  try { expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!.status).toBe(200); } finally { written.mockRestore(); }
  await new ConfigStore(f.paths.configFile, knownChannelKinds, []).removePet(FIXTURE.house, FIXTURE.bot);
  await callControl(f.paths.socket, "/reload");
  await daemon.stop();
  // As B5 recorded it, before incarnations: no incarnation, no files choice. Then Household is upgraded.
  beforeIncarnations(f);
  f.read((store) => store.set("deletions.v1", JSON.stringify(intents(f).map(({ incarnation: _bound, files: _files, ...intent }) => intent))));
  withInstructions(f);
  const again = await f.start();
  try {
    // The bot's and its sideworker's (held with it), both from before incarnations, waiting for the owner.
    expect(intents(f).filter((intent) => intent.pet === FIXTURE.bot).map((intent) => [intent.legacy, intent.needsOwner !== undefined, intent.files])).toEqual([[true, true, undefined]]);
    // The owner deletes the bot with its files (the CLI's and the web's "Delete bot…" both ask this), its VM not
    // removable yet: the old deletion takes no files choice; one of its own does, and waits for the VM.
    const removeIf = f.runtime.removeContainerIf.bind(f.runtime);
    f.runtime.removeContainerIf = async (name, expected) => { if (name === vmOf(FIXTURE.bot)) throw new Error("runtime busy"); return removeIf(name, expected); };
    try { expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!.status).toBe(200); } finally { f.runtime.removeContainerIf = removeIf; }
    const mine = intents(f).filter((intent) => intent.pet === FIXTURE.bot);
    expect(mine.map((intent) => [intent.legacy ?? false, intent.files ?? null, intent.skipped ?? null])).toEqual([[true, null, null], [false, "delete", null]]);
    expect(existsSync(join(homeOf(f), "work", "AGENTS.md"))).toBe(true);
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => intents(f).length === 0, 5000);
    expect([existsSync(homeOf(f)), held(f)]).toEqual([false, NOTHING]);
    await addedAgain(f);
  } finally { await again.stop(); }
}, 30_000);

test("while the old homes are not attributed, a VM under the name proves a bot's continuity only if it is that bot's: a former sideworker's does not", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    mkdirSync(homeOf(f, FIXTURE.worker), { recursive: true });
    writeFileSync(join(homeOf(f, FIXTURE.worker), "precious.txt"), "the worker's");
  } finally { await daemon.stop(); }
  // Its record gone, its VM stopped and kept; a bot configured under its name before the upgrade.
  f.read((store) => setWorkers(store.agentRecords, []));
  f.runtime.containers.get(vmOf(FIXTURE.worker))!.state = "stopped";
  await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.worker, { title: "Worker", agent: FAKE_HARNESS, key: "fake" });
  beforeIncarnations(f);
  const list = f.runtime.listContainers.bind(f.runtime);
  let failNext = false;
  f.runtime.listContainers = async (label) => { if (failNext) { failNext = false; throw new Error("msb did not answer"); } return list(label); };
  const homes = HomeArchive.prototype.homes;
  const pass = spyOn(HomeArchive.prototype, "homes").mockImplementation(async function (this: HomeArchive) { failNext = true; return homes.call(this); });
  let again: Awaited<ReturnType<HouseholdFixture["start"]>> | undefined;
  try {
    again = await f.start();
    expect(f.runtime.containers.get(vmOf(FIXTURE.worker))?.state).toBe("stopped");
    expect(f.lines.some((line) => line.includes(`bot ${FIXTURE.worker} is not started: its home folder`))).toBe(true);
    expect(readFileSync(join(homeOf(f, FIXTURE.worker), "precious.txt"), "utf8")).toBe("the worker's");
  } finally {
    pass.mockRestore();
    f.runtime.listContainers = list;
    await again?.stop();
  }
}, 30_000);

test("deleting a workspace takes the records of a bot from before the upgrade that has nothing else left: one made again there starts empty", async () => {
  const f = await householdFixture();
  await handRemovedBeforeUpgrade(f, "deleted");
  const daemon = await f.start();
  try {
    // Its home archived at the upgrade, no VM, no incarnation: only its records are left.
    expect([existsSync(homeOf(f)), incarnationOf(f, FIXTURE.bot), held(f)]).toMatchObject([false, undefined, { crons: 1, memory: 3 }]);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=delete`))!.status).toBe(200);
    const config = new ConfigStore(f.paths.configFile, knownChannelKinds, []);
    await config.createHouse(FIXTURE.house);
    await config.addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
    expect(held(f)).toEqual(NOTHING);
  } finally { await daemon.stop(); }
}, 30_000);

test("deleting a workspace takes a bot's data a keeper of bots' data still holds when nothing else is left of it (its memory alone)", async () => {
  const f = await householdFixture();
  await handRemovedBeforeUpgrade(f, "deleted");
  // Everything of it in the records gone (its scheduled tasks too: legacy rows the records delete) but its memory,
  // which is its keeper's (memory's bots' data hook).
  f.read((store) => {
    store.forgetBot(FIXTURE.house, FIXTURE.bot);
    // Nor bound to a connection any more.
    store.set("house.connectors.google.v1", store.get("house.connectors.google.v1")!.replace(`"pets":["${FIXTURE.bot}"]`, '"pets":[]'));
  });
  const daemon = await f.start();
  try {
    expect([existsSync(homeOf(f)), incarnationOf(f, FIXTURE.bot), held(f)]).toMatchObject([false, undefined, { crons: 0, queue: 0, memory: 3 }]);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=delete`))!.status).toBe(200);
    expect(held(f).memory).toBe(0);
  } finally { await daemon.stop(); }
}, 30_000);

test("the sideworkers' recovery left for a failed start runs at the first reload whose VM listing works: an orphaned name is freed then", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
  const worker = incarnationOf(f, FIXTURE.worker)!;
  await daemon.stop();
  // Its record and its VM gone (a crash), its identity live.
  f.read((store) => setWorkers(store.agentRecords, []));
  f.runtime.containers.delete(vmOf(FIXTURE.worker));
  const real = f.runtime.listContainers.bind(f.runtime);
  f.runtime.listContainers = async () => [];
  await f.pets.refreshResources(); // a new daemon process has listed nothing yet
  let failing = true;
  f.runtime.listContainers = async (label) => { if (failing) throw new Error("msb did not answer"); return real(label); };
  const homes = HomeArchive.prototype.homes;
  let passes = 0;
  const listed = spyOn(HomeArchive.prototype, "homes").mockImplementation(async function (this: HomeArchive) { if (++passes >= 2) failing = false; return homes.call(this); });
  let again: Awaited<ReturnType<HouseholdFixture["start"]>> | undefined;
  try {
    again = await f.start();
    expect(f.read((store) => store.incarnations.byId(worker.id)?.retired)).toBeUndefined();
    await callControl(f.paths.socket, "/reload");
    expect(f.read((store) => store.incarnations.byId(worker.id)?.retired)).toBeDefined();
    expect((await addBot(f, FIXTURE.worker))!.status).toBe(201);
  } finally {
    listed.mockRestore();
    f.runtime.listContainers = real;
    await again?.stop();
  }
}, 30_000);

test("a sideworker's worktree is made outside its bot's home lock: a slow one never holds a write into the bot's home", async () => {
  const f = await householdFixture();
  withInstructions(f);
  f.runtime.output = () => {
    const last = f.runtime.execs.at(-1) ?? "";
    return last.includes(" realpath ") ? last.slice(last.lastIndexOf(" ") + 1) : "READY";
  };
  const daemon = await f.start();
  const exec = f.runtime.exec.bind(f.runtime);
  const slow = gate();
  let gitting = false;
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    f.runtime.exec = async (container, command, stdin) => { if (container === vmOf(FIXTURE.bot) && command.join(" ").includes("git")) { gitting = true; await slow.opened; } return exec(container, command, stdin); };
    const spawning = f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "sideworker_spawn", arguments: { name: "sw-tree", cwd: "/home/agent/projects/one", task: "Count", cpus: 1, memoryMiB: 512 } } });
    await waitFor(() => gitting, 5000);
    // Meanwhile the owner edits the bot's instructions: done at once, not after git.
    const read = await f.api("GET", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/instructions`);
    expect((await f.api("PUT", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/instructions`, { content: "Edited while git works.", revision: (read!.body as { revision: string }).revision }))!.status).toBe(200);
    slow.open();
    await spawning;
  } finally {
    slow.open();
    f.runtime.exec = exec;
    await daemon.stop();
  }
}, 30_000);

test("a workspace's deletion with one choice is refused while a bot gone from the config has its files' deletion under way with another: no home goes against either", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const removeIf = f.runtime.removeContainerIf.bind(f.runtime);
  try {
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).removePet(FIXTURE.house, FIXTURE.bot);
    await callControl(f.paths.socket, "/reload");
    // Its deletion with its files deleted, held back (its VM not removable yet).
    f.runtime.removeContainerIf = async (name, expected) => { if (name === vmOf(FIXTURE.bot)) throw new Error("runtime busy"); return removeIf(name, expected); };
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!.status).toBe(200);
    expect(intents(f).filter((intent) => intent.pet === FIXTURE.bot && intent.files === "delete")).toHaveLength(1);
    const refused = await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=keep`);
    expect(refused).toMatchObject({ status: 409, body: { error: expect.stringContaining("an earlier deletion of this name is still being carried out") } });
    expect(intents(f).filter((intent) => intent.pet === FIXTURE.bot).map((intent) => intent.files)).toEqual(["delete"]);
    expect((await new ConfigStore(f.paths.configFile, knownChannelKinds, []).load()).houses.map((house) => house.name)).toEqual([FIXTURE.house]);
  } finally {
    f.runtime.removeContainerIf = removeIf;
    await daemon.stop();
  }
}, 30_000);

test("while the old homes are not attributed, the admin writes only into a home that is the bot's: an old one with no owner is refused, a running bot's is not", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.worker))?.state === "running", 5000);
    mkdirSync(homeOf(f, FIXTURE.worker), { recursive: true });
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/sideworkers/${FIXTURE.worker}`))!.status).toBe(200);
    await waitFor(() => !f.runtime.containers.has(vmOf(FIXTURE.worker)), 5000);
  } finally { await daemon.stop(); }
  beforeIncarnations(f);
  await new ConfigStore(f.paths.configFile, knownChannelKinds, []).addPet(FIXTURE.house, FIXTURE.worker, { title: "Worker", agent: FAKE_HARNESS, key: "fake" });
  // Every attribution pass's listing fails: the attribution stays pending.
  const list = f.runtime.listContainers.bind(f.runtime);
  let failNext = false;
  f.runtime.listContainers = async (label) => { if (failNext) { failNext = false; throw new Error("msb did not answer"); } return list(label); };
  const homes = HomeArchive.prototype.homes;
  const pass = spyOn(HomeArchive.prototype, "homes").mockImplementation(async function (this: HomeArchive) { failNext = true; return homes.call(this); });
  withInstructions(f);
  let again: Awaited<ReturnType<HouseholdFixture["start"]>> | undefined;
  try {
    again = await f.start();
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
    // The worker's old home, under a bot not started: not written.
    const refused = await f.api("PUT", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.worker}/skills/file`, { path: "x/SKILL.md", content: "# Not here", revision: null });
    expect(refused).toMatchObject({ status: 409, body: { error: expect.stringContaining("waits until Household has attributed the old home folders") } });
    expect(readdirSync(homeOf(f, FIXTURE.worker))).toEqual([]);
    // The running bot's own: written.
    const read = await f.api("GET", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/instructions`);
    expect((await f.api("PUT", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/instructions`, { content: "Still mine.", revision: (read!.body as { revision: string }).revision }))!.status).toBe(200);
  } finally {
    pass.mockRestore();
    f.runtime.listContainers = list;
    await again?.stop();
  }
}, 30_000);

test("a workspace taken out of the config by hand, its bots' VMs gone: deleting it takes what they left (homes, records), and bots made again there start empty", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    // The workspace taken out of household.yaml by hand: its VMs stopped and kept; then each deleted alone.
    const doc = parseDocument(readFileSync(f.paths.configFile, "utf8"));
    doc.deleteIn(["houses", FIXTURE.house]);
    writeFileSync(f.paths.configFile, doc.toString());
    await callControl(f.paths.socket, "/reload");
    for (const kept of ((await f.api("GET", "/api/kept-vms"))!.body as KeptVm[]).filter((each) => each.house === FIXTURE.house)) {
      expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${kept.pet}?vm=${encodeURIComponent(kept.vm!)}`))!.status).toBe(200);
    }
    expect(held(f)).toMatchObject({ crons: 1, memory: 3 });
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=delete`))!.status).toBe(200);
    expect([existsSync(homeOf(f)), held(f)]).toEqual([false, NOTHING]);
    const config = new ConfigStore(f.paths.configFile, knownChannelKinds, []);
    await config.createHouse(FIXTURE.house);
    await config.addPet(FIXTURE.house, FIXTURE.bot, { title: "Sibling", agent: FAKE_HARNESS, key: "fake" });
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => f.runtime.containers.get(vmOf(FIXTURE.bot))?.state === "running", 5000);
    expect(held(f)).toEqual(NOTHING);
  } finally { await daemon.stop(); }
}, 30_000);

test("removing a bot taken out by hand that alone gets an inbox's events silently is refused before anything goes: its VM and disk stay", async () => {
  const f = await householdFixture();
  const config = new ConfigStore(f.paths.configFile, knownChannelKinds, []);
  await config.putInbox(FIXTURE.house, houseInboxSchema.parse({ name: "feed", title: "Releases", channel: FIXTURE.chat, pets: [FIXTURE.bot], delivery: "silent", source: { kind: "rss", url: "https://example.com/releases.atom" } }), true);
  const daemon = await running(f);
  try {
    // Taken out of the bots by hand, and out of its channel, left in the inbox.
    const doc = parseDocument(readFileSync(f.paths.configFile, "utf8"));
    doc.deleteIn(["houses", FIXTURE.house, "pets", FIXTURE.bot]);
    doc.setIn(["houses", FIXTURE.house, "channels", 0, "pets"], doc.createNode([]));
    writeFileSync(f.paths.configFile, doc.toString());
    await callControl(f.paths.socket, "/reload");
    const disks = [...f.runtime.disks].sort();
    const refused = await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`);
    expect(refused).toMatchObject({ body: { error: expect.stringContaining("the only bot of inbox feed, which delivers silently") } });
    expect(refused!.status).not.toBe(200);
    expect(f.runtime.containers.has(vmOf(FIXTURE.bot))).toBe(true);
    expect([...f.runtime.disks].sort()).toEqual(disks);
    expect(intents(f).filter((intent) => intent.pet === FIXTURE.bot)).toEqual([]);
  } finally { await daemon.stop(); }
}, 30_000);

/** A workspace taken out of household.yaml by hand, no reload since: its VMs still placed. */
function workspaceTakenOut(f: HouseholdFixture) {
  const doc = parseDocument(readFileSync(f.paths.configFile, "utf8"));
  doc.deleteIn(["houses", FIXTURE.house]);
  writeFileSync(f.paths.configFile, doc.toString());
}

test("deleting a workspace taken out of the config by hand, before any reload: every bot's VM, home and records go", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    expect((await addBot(f, "desk"))!.status).toBe(201);
    await waitFor(() => f.runtime.containers.get(vmOf("desk"))?.state === "running", 5000);
    await ran(f, "desk");
    workspaceTakenOut(f);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=delete`))!.status).toBe(200);
    await waitFor(() => intents(f).length === 0, 5000);
    for (const pet of [FIXTURE.bot, "desk"]) expect([pet, f.runtime.containers.has(vmOf(pet)), existsSync(homeOf(f, pet)), held(f, pet)]).toEqual([pet, false, false, NOTHING]);
  } finally { await daemon.stop(); }
}, 30_000);

test("a workspace's deletion is recorded in one write: one failing leaves none of it, and asking again records and carries out all of it", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  try {
    expect((await addBot(f, "desk"))!.status).toBe(201);
    await waitFor(() => f.runtime.containers.get(vmOf("desk"))?.state === "running", 5000);
    workspaceTakenOut(f);
    type Writing = { write(next: DeletionIntent[]): void };
    const write = (Deletions.prototype as unknown as Writing).write;
    const failing = spyOn(Deletions.prototype as unknown as Writing, "write").mockImplementation(function (this: Writing, next) {
      if (next.some((intent) => intent.pet === "desk")) throw new Error("disk full");
      return write.call(this, next);
    });
    try { expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=delete`))!.status).not.toBe(200); } finally { failing.mockRestore(); }
    expect(intents(f)).toEqual([]);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=delete`))!.status).toBe(200);
    await waitFor(() => intents(f).length === 0, 5000);
    expect([FIXTURE.bot, "desk"].map((pet) => f.runtime.containers.has(vmOf(pet)))).toEqual([false, false]);
  } finally { await daemon.stop(); }
}, 30_000);

test("a bot's deletion waiting to clear its config fields finishes when its workspace was taken out of the config meanwhile", async () => {
  const f = await householdFixture();
  const config = new ConfigStore(f.paths.configFile, knownChannelKinds, []);
  await config.putInbox(FIXTURE.house, houseInboxSchema.parse({ name: "feed", title: "Releases", channel: FIXTURE.chat, pets: [FIXTURE.bot], source: { kind: "rss", url: "https://example.com/releases.atom" } }), true);
  const daemon = await running(f);
  const removeIf = f.runtime.removeContainerIf.bind(f.runtime);
  try {
    const doc = parseDocument(readFileSync(f.paths.configFile, "utf8"));
    doc.deleteIn(["houses", FIXTURE.house, "pets", FIXTURE.bot]);
    doc.setIn(["houses", FIXTURE.house, "channels", 0, "pets"], doc.createNode([]));
    writeFileSync(f.paths.configFile, doc.toString());
    await callControl(f.paths.socket, "/reload");
    // Its deletion waits (its VM not removable yet), its fields still to clear.
    f.runtime.removeContainerIf = async (name, expected) => { if (name === vmOf(FIXTURE.bot)) throw new Error("runtime busy"); return removeIf(name, expected); };
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=delete`))!.status).toBe(200);
    expect(intents(f).filter((intent) => intent.pet === FIXTURE.bot && intent.references === "pending")).toHaveLength(1);
    // Its workspace taken out by hand meanwhile; then its VM can go.
    workspaceTakenOut(f);
    f.runtime.removeContainerIf = removeIf;
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => intents(f).filter((intent) => intent.pet === FIXTURE.bot).length === 0, 5000);
    expect([existsSync(homeOf(f)), held(f)]).toEqual([false, NOTHING]);
  } finally {
    f.runtime.removeContainerIf = removeIf;
    await daemon.stop();
  }
}, 30_000);

test("a workspace's deletion that finds a bot's VM deletion already retrying plans its files to wait for it: the VM failing once more, then going, its home and records go", async () => {
  const f = await householdFixture();
  const daemon = await running(f);
  const removeIf = f.runtime.removeContainerIf.bind(f.runtime);
  try {
    // Taken out by hand; its kept VM's deletion asked alone, retrying (its VM not removable yet).
    await new ConfigStore(f.paths.configFile, knownChannelKinds, []).removePet(FIXTURE.house, FIXTURE.bot);
    await callControl(f.paths.socket, "/reload");
    f.runtime.removeContainerIf = async (name, expected) => { if (name === vmOf(FIXTURE.bot)) throw new Error("runtime busy"); return removeIf(name, expected); };
    const [kept] = ((await f.api("GET", "/api/kept-vms"))!.body as KeptVm[]).filter((each) => each.pet === FIXTURE.bot);
    expect((await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.bot}?vm=${encodeURIComponent(kept!.vm!)}`))!.status).toBe(200);
    expect(intents(f).filter((intent) => intent.pet === FIXTURE.bot).map((intent) => [!!intent.vm, intent.files ?? null])).toEqual([[true, null]]);
    // Then its workspace is taken out by hand and deleted, files and all: the VM fails once more.
    workspaceTakenOut(f);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=delete`))!.status).toBe(200);
    expect(intents(f).filter((intent) => intent.pet === FIXTURE.bot && intent.files === "delete").map((intent) => intent.skipped ?? null)).toEqual([null]);
    // The VM can go now: then its files do.
    f.runtime.removeContainerIf = removeIf;
    await callControl(f.paths.socket, "/reload");
    await waitFor(() => intents(f).filter((intent) => intent.pet === FIXTURE.bot).length === 0, 5000);
    expect([f.runtime.containers.has(vmOf(FIXTURE.bot)), existsSync(homeOf(f)), held(f)]).toEqual([false, false, NOTHING]);
  } finally {
    f.runtime.removeContainerIf = removeIf;
    await daemon.stop();
  }
}, 30_000);
