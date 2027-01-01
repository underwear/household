import { expect, test } from "bun:test";
import type { PinnedImage } from "../../src/core/image-lock";
import { scoutImageName } from "../../src/core/scout-image-lock";
import { waitFor } from "../helpers";
import { FAKE_HARNESS, FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

// A scout run's launch (scouts v2, P1.3) through the fixture's daemon, on fakes: its standard scout image made ready off
// the reload queue (shared, cancelled by its last waiter, drained at the stop), the card, the decision and the VM on one
// image identity, and a VM a reload could not make ending that run alone.

const SCOUT_IMAGE = scoutImageName(FAKE_HARNESS);
const digest = (n: string) => `sha256:${n.repeat(64)}`;
const PIN: PinnedImage = { ref: `registry.example/${SCOUT_IMAGE}@${digest("1")}`, manifest: digest("1"), config: digest("4"), index: digest("5") };

/** The owner's own run of a scout (no card): its id. */
async function ownerRun(f: HouseholdFixture, task = "Read the meter"): Promise<string> {
  const answer = await f.api("POST", `/api/houses/${FIXTURE.house}/scout-runs`, { task, network: ["meter.example.com"] });
  expect(answer!.status).toBe(201);
  return (answer!.body as { id: string }).id;
}
const runOf = async (f: HouseholdFixture, id: string) => (await f.api("GET", `/api/houses/${FIXTURE.house}/scout-runs/${id}`))!.body as { status: string; image?: { digest?: string; manifest?: string; built?: string } };
const prepares = (f: HouseholdFixture) => f.runtime.calls.filter((call) => call === `prepare ${SCOUT_IMAGE}`).length;
/** `check` (asynchronous) holds within `timeoutMs`. */
async function until(check: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await Bun.sleep(20);
  }
}
/** A gate the test opens: what holds the scout images' preparations. */
function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

/**
 * The fixture's harness reading its screen for a dialog as real ones do (through the VM's exec): one it cannot read (no
 * VM) is unknown, which Household would put to the owner as "waiting for an answer in the terminal" (QA M3).
 */
function readsItsScreen(f: HouseholdFixture) {
  f.agents.get(FAKE_HARNESS)!.dialogVisible = async (exec) => ((await exec(["screen"])).ok ? false : undefined);
}

test("the card, the decision and the VM use one image identity: the release's pinned standard scout image, never the harness's", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  f.runtime.scoutSource = { kind: "pinned", pin: PIN };
  const daemon = await f.start();
  try {
    const asked = await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "scout_spawn", arguments: { task: "Read the meter", network: ["meter.example.com"] } } });
    const scout = (JSON.parse(asked.result.content[0].text) as { id: string }).id;
    const channel = f.channel!;
    const card = () => channel.calls.find((call) => call.includes("wants to run a scout"));
    await waitFor(() => card() !== undefined, 5000);
    expect(card()).toContain(`🧰 Image: standard scout image of ${FAKE_HARNESS} (v`);
    // Shown by its manifest digest, as `house images`, doctor and msb show it (QA M1), never its config digest: that
    // stays what the run is frozen to and checked by.
    expect(card()).toContain(`<code>sha256:${"1".repeat(12)}</code>`);
    expect(card()).not.toContain(`sha256:${"4".repeat(12)}`);
    await channel.press(`post-${channel.calls.findIndex((call) => call.includes("wants to run a scout")) + 1}`, 0, "Run");
    await waitFor(() => f.runtime.containers.has(`household.${FIXTURE.house}.${scout}`), 5000);
    const spec = f.runtime.specs.find((each) => each.name === `household.${FIXTURE.house}.${scout}`)!;
    expect(spec.image).toBe(PIN.ref);
    expect((await runOf(f, scout)).image).toMatchObject({ digest: PIN.config, manifest: PIN.manifest });
    // Its bot's VM still boots the harness's image.
    expect(f.runtime.specs.find((each) => each.name === `household.${FIXTURE.house}.${FIXTURE.bot}`)!.image).toBe(`household-agent-${FAKE_HARNESS}`);
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("a checkout's scout: the card says it is built here, and its VM boots the scout image built here, nothing else", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  try {
    const scout = await ownerRun(f);
    await waitFor(() => f.runtime.containers.has(`household.${FIXTURE.house}.${scout}`), 5000);
    expect(f.runtime.specs.find((each) => each.name === `household.${FIXTURE.house}.${scout}`)!.image).toBe(SCOUT_IMAGE);
    expect((await runOf(f, scout)).image).toMatchObject({ built: "checkout" });
    expect(f.runtime.calls).not.toContain(`build ${SCOUT_IMAGE}`); // made ready off the queue, never in a reload
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("a cold pull held for a scout holds up neither another workspace's apply nor a bot's restart", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const held = gate();
  f.runtime.scoutGate = held.promise;
  const daemon = await f.start();
  try {
    const scout = await ownerRun(f);
    await waitFor(() => prepares(f) === 1, 5000);
    // Meanwhile it reads as getting ready, not as waiting for approval (its record says so, as v0.28 reads it).
    expect(await runOf(f, scout)).toMatchObject({ status: "waiting_approval", stage: "preparing" });
    const resources = (await f.api("GET", `/api/houses/${FIXTURE.house}/resources`))!.body as { allocations?: { name: string; state?: string }[] };
    expect(JSON.stringify(resources)).toContain('"preparing"');
    // Another workspace is added and applied, and the bot is restarted, while the scout's image is still being made ready.
    await f.config.createHouse("home");
    await f.config.addPet("home", "other", { agent: FAKE_HARNESS, key: "fake" });
    await f.reload();
    await waitFor(() => f.runtime.containers.get("household.home.other")?.state === "running", 5000);
    const restarts = f.runtime.calls.filter((call) => call === `start household.${FIXTURE.house}.${FIXTURE.bot}` || call === `run household.${FIXTURE.house}.${FIXTURE.bot}`).length;
    const restarted = await f.api("POST", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/environment/restart`, { mode: "now" });
    expect(restarted!.status).toBe(200);
    await waitFor(() => f.runtime.calls.filter((call) => call === `start household.${FIXTURE.house}.${FIXTURE.bot}` || call === `run household.${FIXTURE.house}.${FIXTURE.bot}`).length > restarts, 5000);
    expect(f.runtime.containers.has(`household.${FIXTURE.house}.${scout}`)).toBe(false);
    expect((await runOf(f, scout)).status).not.toMatch(/failed|cancelled/);
    // Its image ready: its VM is made.
    held.open();
    await waitFor(() => f.runtime.containers.has(`household.${FIXTURE.house}.${scout}`), 5000);
  } finally {
    held.open();
    await daemon.stop();
  }
}, 20_000);

test("two runs wait for one image: one cancelled, the other still gets it; the last one gone cancels the download", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const held = gate();
  f.runtime.scoutGate = held.promise;
  const daemon = await f.start();
  try {
    const first = await ownerRun(f, "Read the meter");
    const second = await ownerRun(f, "Read the other meter");
    await waitFor(() => prepares(f) === 1, 5000);
    await Bun.sleep(50);
    expect(prepares(f)).toBe(1); // one download for both
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/scout-runs/${first}`))!.status).toBe(200);
    await until(async () => (await runOf(f, first)).status === "cancelled", 5000);
    expect(f.runtime.scoutSignals[0]!.aborted).toBe(false); // the other still waits for it
    held.open();
    await waitFor(() => f.runtime.containers.has(`household.${FIXTURE.house}.${second}`), 5000);
    expect(f.runtime.containers.has(`household.${FIXTURE.house}.${first}`)).toBe(false);
    // Alone, a run cancelled while its image is downloaded stops the download.
    const third = gate();
    f.runtime.scoutGate = third.promise;
    const alone = await ownerRun(f, "Read a third meter");
    await waitFor(() => prepares(f) === 2, 5000);
    expect((await f.api("DELETE", `/api/houses/${FIXTURE.house}/scout-runs/${alone}`))!.status).toBe(200);
    await waitFor(() => f.runtime.scoutSignals[1]!.aborted, 5000);
    third.open();
  } finally {
    held.open();
    await daemon.stop();
  }
}, 20_000);

test("a stop drains a scout image being downloaded: its download is cancelled and waited for", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  f.runtime.scoutGate = new Promise<void>(() => {}); // a download that never ends by itself
  const daemon = await f.start();
  const scout = await ownerRun(f);
  await waitFor(() => prepares(f) === 1, 5000);
  await daemon.stop();
  expect(f.runtime.scoutSignals[0]!.aborted).toBe(true);
  expect(f.runtime.containers.has(`household.${FIXTURE.house}.${scout}`)).toBe(false);
}, 20_000);

test("an image lost after it was made ready ends that run `image-missing`: no VM, no task", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  readsItsScreen(f);
  const daemon = await f.start();
  try {
    // Made ready, then gone from microsandbox before its VM is made (removed meanwhile).
    const inspect = f.runtime.inspectImage.bind(f.runtime);
    f.runtime.inspectImage = async (image, timeoutMs) => (image.ref === SCOUT_IMAGE ? "absent" : inspect(image, timeoutMs));
    const scout = await ownerRun(f);
    await until(async () => (await runOf(f, scout)).status === "failed", 5000);
    expect(f.runtime.specs.some((each) => each.name === `household.${FIXTURE.house}.${scout}`)).toBe(false);
    expect(f.runtime.execs.some((line) => line.startsWith(`household.${FIXTURE.house}.${scout}:`))).toBe(false); // no task, nothing typed
    expect(f.lines.some((line) => line.includes(`scout ${FIXTURE.house}/${scout}: not started: image-missing`))).toBe(true);
    // Its bot runs on.
    expect(f.runtime.containers.get(`household.${FIXTURE.house}.${FIXTURE.bot}`)?.state).toBe("running");
    // QA M3 and m2: a scout that never started has no terminal to wait in (no dialog notice, none looked for), and its
    // closing notice says it never had a VM, in one "Scout".
    await waitFor(() => f.channel!.calls.some((call) => call.includes("Scout #1 has ended; it never had a VM. Conversation history stays here.")), 5000);
    expect(f.channel!.calls.some((call) => call.includes("waiting for an answer in the terminal"))).toBe(false);
    expect(f.lines.some((line) => line.includes(`${scout} dialog open`))).toBe(false);
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("a scout whose VM fails to be made ends `create-failed` alone: a bot placed in the same reload starts", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  readsItsScreen(f);
  const daemon = await f.start();
  try {
    // A bot added to the config, not applied yet: the scout's launch is the reload that places it.
    await f.config.addPet(FIXTURE.house, "second", { agent: FAKE_HARNESS, key: "fake" });
    const create = f.runtime.runContainer.bind(f.runtime);
    f.runtime.runContainer = async (spec) => {
      if (spec.labels?.["household.pet"]?.startsWith("scout-")) { await create(spec); throw new Error("microsandbox create failed"); }
      return create(spec);
    };
    const scout = await ownerRun(f);
    await until(async () => (await runOf(f, scout)).status === "failed", 5000);
    await waitFor(() => f.runtime.containers.get(`household.${FIXTURE.house}.second`)?.state === "running", 5000);
    expect(f.runtime.containers.has(`household.${FIXTURE.house}.${scout}`)).toBe(false); // what it made of its VM went
    expect(f.lines.some((line) => line.includes(`scout ${FIXTURE.house}/${scout}: not started: create-failed`))).toBe(true);
    expect(f.lines.some((line) => /reload failed/.test(line))).toBe(false);
    await waitFor(() => f.channel!.calls.some((call) => call.includes("Scout #1 has ended; it never had a VM.")), 5000);
    expect(f.channel!.calls.some((call) => call.includes("waiting for an answer in the terminal"))).toBe(false);
    expect(f.lines.some((line) => line.includes(`${scout} dialog open`))).toBe(false);
  } finally {
    await daemon.stop();
  }
}, 20_000);

test("an image made ready that is not the one its card approved (a pin's download failed, built here instead) ends the run: no VM", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  // Its source says the pin (what the card freezes); what is made ready is a build here.
  const prepare = f.runtime.prepareScoutImage.bind(f.runtime);
  f.runtime.scoutSource = { kind: "pinned", pin: PIN };
  f.runtime.prepareScoutImage = async (image, parent, context, signal) => {
    f.runtime.scoutSource = { kind: "build" };
    try { return await prepare(image, parent, context, signal); } finally { f.runtime.scoutSource = { kind: "pinned", pin: PIN }; }
  };
  const daemon = await f.start();
  try {
    const scout = await ownerRun(f);
    await until(async () => (await runOf(f, scout)).status === "failed");
    expect(f.runtime.specs.some((each) => each.name === `household.${FIXTURE.house}.${scout}`)).toBe(false);
    expect(f.lines.some((line) => line.includes("what was made ready is not the image its Run card approved"))).toBe(true);
  } finally {
    await daemon.stop();
  }
}, 20_000);

for (const imageToo of [false, true]) {
  test(`a running scout whose VM is gone${imageToo ? " (with its image)" : ""} is never made again on a reload: it ends, failed, said why, its allocation freed, no task sent again, no bogus terminal notice`, async () => {
    const f = await householdFixture();
    f.runtime.output = () => "READY";
    readsItsScreen(f);
    const daemon = await f.start();
    try {
      const scout = await ownerRun(f);
      const vm = `household.${FIXTURE.house}.${scout}`;
      await until(async () => (await runOf(f, scout)).status === "running");
      await waitFor(() => f.runtime.containers.has(vm), 5000);
      const calls = () => f.channel!.calls;
      await waitFor(() => calls().some((call) => call.includes("starts on the task")), 5000);
      const budget = async () => JSON.stringify((await f.api("GET", `/api/houses/${FIXTURE.house}/resources`))!.body);
      expect(await budget()).toContain(scout); // its 2 vCPU and 2 GiB held while it runs
      const made = f.runtime.specs.filter((each) => each.name === vm).length;
      const typed = f.runtime.execs.filter((line) => line.startsWith(`${vm}:`)).length;
      const started = calls().filter((call) => call.includes("Scout #1 started.")).length;
      // Its VM removed behind Household's back (msb rm, say); its image too, or not: the next reload would have to make it.
      f.runtime.containers.delete(vm);
      if (imageToo) f.runtime.held.delete(SCOUT_IMAGE);
      await f.reload();
      await until(async () => (await runOf(f, scout)).status === "failed");
      expect(f.lines.some((line) => line.includes(`scout ${FIXTURE.house}/${scout}: stopped: vm-gone`))).toBe(true);
      // Never made again: no new VM, nothing typed into one, no second "started", its allocation back.
      await waitFor(() => f.lines.some((line) => line.includes(`scout ${FIXTURE.house}/${scout} failed`)), 5000); // its cleanup done
      expect(f.runtime.specs.filter((each) => each.name === vm)).toHaveLength(made);
      expect(f.runtime.containers.has(vm)).toBe(false);
      expect(f.runtime.execs.filter((line) => line.startsWith(`${vm}:`))).toHaveLength(typed);
      expect(calls().filter((call) => call.includes("Scout #1 started."))).toHaveLength(started);
      expect(await budget()).not.toContain(scout);
      // Its card and its thread say why; no "waiting for an answer in the terminal" for a VM that is not there; its
      // closing notice says its VM was gone already, in one "Scout".
      expect(calls().some((call) => call.includes("❌ Stopped: its VM is gone, and what it was given and its session with it; a scout's VM is never made again. Run it again if you still need it."))).toBe(true);
      expect(calls().some((call) => call.includes("waiting for an answer in the terminal"))).toBe(false);
      await waitFor(() => calls().some((call) => call.includes("Scout #1 has ended; its VM was gone already. Conversation history stays here.")), 5000);
      expect(calls().some((call) => call.includes("Scout Scout"))).toBe(false);
    } finally {
      await daemon.stop();
    }
  }, 20_000);
}
