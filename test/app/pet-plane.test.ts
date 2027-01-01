import { PetInstructions } from "../../src/infra/pet-instructions";
import { harnessImageName } from "../../src/app/harness-images";
import type { ImageSource, PreparedImage } from "../../src/core/image-lock";
import { scoutImageName } from "../../src/core/scout-image-lock";
import type { ScoutImage } from "../../src/core/scouts";
import { HouseSkills } from "../../src/infra/house-skills";
import { tempDir, waitFor } from "../helpers";
import { expect, test } from "bun:test";
import type { AgentAdapter } from "../../src/core/agent";
import type { PlacedPet } from "../../src/app/agents";
import { identityOf, PetPlane, petChange, petMountPlan, sameScoutImage, ScoutCreateFailed, scoutCreateOutcome, ScoutImageMissing, ScoutVmGone } from "../../src/app/pet-plane";
import { FakeRuntime } from "./fake-runtime";
import { existsSync, mkdirSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HomeVolume } from "../../src/core/names";

const agent: AgentAdapter = { envNames: [],
  name: "fake-agent",
  label: "Fake agent",
  imageContext: "/adapters/fake",
  home: "/home/fake",
  env: ({ caCertPath, eventsUrl, model, reasoningEffort, mode }) => ({ TRUST: caCertPath, EVENTS: eventsUrl, MODEL: model, ...(reasoningEffort === undefined ? {} : { EFFORT: reasoningEffort }), ...(mode ? { MODE: mode } : {}) }),
  models: ["small", "big"],
  defaultModel: "small",
  providers: ["anthropic"],
  keys: [{ provider: "anthropic", kind: "test", match: { prefix: "" }, env: {}, wire: [] }],
  keyProblem: "not a key",
  credentialHeaders: [],
  async isReady(exec, mode) {
    const { output } = await exec(["screen"]);
    const warning = mode && !output.includes(mode) ? { warning: `runs in another mode than ${mode}` } : {};
    return { ready: output.includes("READY"), output, ...warning };
  },
  translate: () => [],
  send: async () => ({ status: "sent" }),
  dialogVisible: async () => false,
};

const keyUse = { kind: "subscription", env: { KEY: "key-placeholder" }, wire: [] };
const pets: PlacedPet[] = [
  { house: "work", pet: "sibling", agent, model: "small", key: "k", keyUse },
  { house: "work", pet: "chair", agent, model: "small", key: "k", keyUse },
];

/** How the pets reach the gateway: its host and ports, and a token each. */
const TRANSPORT = { host: "host.microsandbox.internal", proxyPort: 3128, relayPort: 8080, tokenFor: ({ pet }: { pet: string }) => `token-${pet}` };

function setup(timeoutMs = 50) {
  const runtime = new FakeRuntime();
  runtime.output = () => "READY";
  return { runtime, plane: new PetPlane(runtime, "/state/tls/ca.crt", "me", timeoutMs, TRANSPORT) };
}

test("a live agent does not hide an unfinished VM launch or the bot blocking the next launch", async () => {
  const { runtime, plane } = setup();
  const create = runtime.runContainer.bind(runtime);
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  runtime.runContainer = async spec => { await create(spec); await gate; };
  const reconcile = plane.reconcile({ wanted: pets });
  try {
    await waitFor(() => runtime.specs.length === 1);
    expect((await plane.status(pets))[0]!.state).toBe("running");
    expect(plane.progress.pending).toEqual([{ phase: "starting VM and agent", house: "work", pet: "sibling", elapsedMs: expect.any(Number) }]);
    expect(runtime.specs).toHaveLength(1);
  } finally { finish(); await reconcile; }
  expect(runtime.specs).toHaveLength(2);
  expect(plane.progress.pending).toEqual([]);
});

test("a failed VM launch clears its progress instead of leaving a stale starting phase", async () => {
  const { runtime, plane } = setup();
  runtime.runContainer = async () => { throw new Error("launch failed"); };
  await expect(plane.reconcile({ wanted: pets })).rejects.toThrow("launch failed");
  expect(plane.progress.pending).toEqual([]);
});

test("missing pets are started: own image, labels, limits, home volume, CA, proxy, relay", async () => {
  const { runtime, plane } = setup();
  const result = await plane.reconcile({ wanted: pets });
  expect(result).toEqual({ started: pets, stopped: [], failed: [], deferred: [] });
  expect(await plane.awaitReady(result.started)).toEqual([
    { house: "work", pet: "sibling", ready: true },
    { house: "work", pet: "chair", ready: true },
  ]);
  expect(runtime.calls.filter((call) => call.startsWith("build"))).toEqual(["build household-agent-fake-agent"]);
  expect(runtime.specs[0]!.labels!["household.placement"]).toBe(`bot@${runtime.specs[0]!.labels!["household.launch"]}`);
  expect(runtime.specs[0]).toEqual({
    name: "household.work.sibling",
    image: "household-agent-fake-agent",
    env: {
      TRUST: "/etc/household/ca.crt",
      EVENTS: "http://host.microsandbox.internal:8080/events",
      MODEL: "small",
      KEY: "key-placeholder", // the key's placeholder, by its kind (its value is the gateway's)
      HTTPS_PROXY: "http://household:token-sibling@host.microsandbox.internal:3128",
      NO_PROXY: "host.microsandbox.internal",
      https_proxy: "http://household:token-sibling@host.microsandbox.internal:3128",
      no_proxy: "host.microsandbox.internal",
      PLAYWRIGHT_BROWSERS_PATH: "/opt/household/playwright", // where root's installs of per-user tools went
      RUSTUP_HOME: "/opt/household/rustup",
      HOUSEHOLD_PET_TOKEN: "token-sibling",
      // What its agent's own commands must get as they are, by name (a harness that passes a fixed list adds these).
      HOUSEHOLD_COMMAND_ENV: "PLAYWRIGHT_BROWSERS_PATH,RUSTUP_HOME",
    },
    labels: {
      "household.owner": "me", "household.house": "work", "household.pet": "sibling",
      "household.identity": expect.stringMatching(/^[0-9a-f]{16}$/), "household.launch": expect.stringMatching(/^[0-9a-f]{16}$/), "household.env": expect.stringMatching(/^[0-9a-f]{16}$/),
      // The placement it is launched for, with that launch: what proves a token from before placements on an upgrade.
      "household.placement": expect.stringMatching(/^bot@[0-9a-f]{16}$/),
      // Its lineage: which VM a deletion asked for it covers.
      "household.vm": expect.stringMatching(/^[0-9a-f]{16}$/),
      // The disk it mounts: a new VM's is named for this instance.
      "household.disk": "household.work.sibling.me.docker",
    },
    mounts: [
      { type: "volume", source: "household.work.sibling.home", target: "/home/fake" },
      { type: "bind", source: "/state/tls/ca.crt", target: "/etc/household/ca.crt", readOnly: true },
      { type: "disk", source: "household.work.sibling.me.docker", target: "/var/lib/docker", size: "10G" },
    ],
    cpus: 2,
    limits: { pids: 512, memory: "1024M" },
  });
});

test("names cannot collide across houses", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: [
    { house: "work-x", pet: "y", agent, model: "small", key: "k", keyUse },
    { house: "work", pet: "x-y", agent, model: "small", key: "k", keyUse },
  ] });
  expect(runtime.specs.map((spec) => spec.name)).toEqual(["household.work-x.y", "household.work.x-y"]);
});

test("a running pet with the same VM is adopted, an exited one started; a changed identity is a new VM on the same disks", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  runtime.calls = [];
  expect(await plane.reconcile({ wanted: pets })).toMatchObject({ started: [], stopped: [] });
  expect(runtime.calls).toEqual([]); // the image is built once per daemon run

  // A paused pet (an export reading its home) is alive: adopted, not recreated.
  runtime.containers.get("household.work.sibling")!.state = "paused";
  expect(await plane.reconcile({ wanted: pets })).toMatchObject({ started: [], stopped: [] });
  expect(runtime.calls).toEqual([]);

  // A dead agent's VM is started again; another identity (a foreign label here) is a new VM.
  runtime.containers.get("household.work.chair")!.state = "exited";
  runtime.containers.get("household.work.sibling")!.labels["household.identity"] = "someone-elses";
  runtime.calls = [];
  const { started } = await plane.reconcile({ wanted: pets });
  expect(started.map((s) => s.pet)).toEqual(["sibling", "chair"]);
  expect(runtime.calls).toEqual(["rm household.work.sibling", "run household.work.sibling", "start household.work.chair"]);

  // New image content changes the identity, so a fresh daemon recreates even running pets, on the same Docker disks.
  runtime.imageVersion = 2;
  const fresh = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT);
  expect((await fresh.reconcile({ wanted: pets })).started).toHaveLength(2);
  expect([...runtime.disks]).toEqual(["household.work.sibling.me.docker", "household.work.chair.me.docker"]);
  expect(runtime.calls.some((call) => call.startsWith("rm disk"))).toBe(false);
});

test("a changed launch configuration restarts the same VM with it: model, mode, key kind, instructions", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const stopped: string[] = [];
  const onStopped = async ({ pet }: { pet: string }) => { stopped.push(pet); };
  const relaunched = async (wanted: PlacedPet[]) => {
    runtime.calls = [];
    const { started } = await plane.reconcile({ wanted: wanted }, onStopped);
    return started.map((pet) => pet.pet);
  };
  const why: string[] = [];
  plane.onRelaunch((_, pet, reason) => why.push(`${pet}: ${reason.kind === "relaunch" ? reason.changed?.join(",") : reason.kind}`));
  const chair = runtime.containers.get("household.work.chair")!;
  expect(await relaunched([pets[0]!, { ...pets[1]!, model: "big" }])).toEqual(["chair"]);
  expect(runtime.calls).toEqual(["stop household.work.chair", "launch household.work.chair", "start household.work.chair"]);
  expect(why).toEqual(["chair: MODEL"]); // what changed, by name only
  expect(stopped).toEqual(["chair"]);
  expect(runtime.containers.get("household.work.chair")).toBe(chair); // not recreated
  expect(runtime.specs).toHaveLength(2);
  expect(chair.env!.MODEL).toBe("big");
  expect(await relaunched([pets[0]!, { ...pets[1]!, model: "big" }])).toEqual([]);
  // So is another permission mode: it goes to the agent's launch.
  expect(await relaunched([pets[0]!, { ...pets[1]!, model: "big", mode: "careful" }])).toEqual(["chair"]);
  expect(chair.env!.MODE).toBe("careful");
  // Another key of the same kind changes nothing (the gateway swaps the value); another kind relaunches.
  expect(await relaunched([pets[0]!, { ...pets[1]!, model: "big", mode: "careful", key: "other" }])).toEqual([]);
  expect(await relaunched([pets[0]!, { ...pets[1]!, model: "big", mode: "careful", keyUse: { ...keyUse, env: { OTHER_KEY: "x" } } }])).toEqual(["chair"]);
  expect(chair.env).toMatchObject({ OTHER_KEY: "x" });
  expect(chair.env!.KEY).toBeUndefined();
  // A stopped VM takes the new configuration without being stopped again.
  chair.state = "stopped";
  stopped.length = 0;
  expect(await relaunched([pets[0]!, { ...pets[1]!, model: "small" }])).toEqual(["chair"]);
  expect(runtime.calls).toEqual(["launch household.work.chair", "start household.work.chair"]);
  expect(stopped).toEqual([]);
  expect(runtime.calls.some((call) => call.startsWith("rm") || call.startsWith("run"))).toBe(false);
});

test("a running bot mid-turn is relaunched between its turns: it runs on as it is, listed deferred, until its gate opens", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  let open = false;
  const gateSaw: (readonly string[] | undefined)[] = [];
  plane.onRelaunchGate((_, pet, changed) => { gateSaw.push(changed); return pet !== "chair" || open; });
  const why: string[] = [];
  plane.onRelaunch((_, pet) => why.push(pet));
  const chair = runtime.containers.get("household.work.chair")!;
  runtime.calls = [];
  const busy = await plane.reconcile({ wanted: [pets[0]!, { ...pets[1]!, model: "big" }] });
  expect(busy.deferred).toEqual([{ house: "work", pet: "chair", changed: ["MODEL"] }]);
  expect(gateSaw.at(-1)).toEqual(["MODEL"]); // the gate is told what changed: the daemon decides how it restarts
  expect(busy.started).toEqual([]);
  expect(runtime.calls.filter((call) => call.endsWith("household.work.chair"))).toEqual([]); // not stopped, nothing applied
  expect(chair.env!.MODEL).not.toBe("big");
  expect(why).toEqual([]);
  // Its turn over: the next reload relaunches it, saying what changed since what it runs with.
  open = true;
  const between = await plane.reconcile({ wanted: [pets[0]!, { ...pets[1]!, model: "big" }] });
  expect([between.deferred, between.started.map((pet) => pet.pet), why]).toEqual([[], ["chair"], ["chair"]]);
  expect(chair.env!.MODEL).toBe("big");
  // A gate never holds back what it is not asked about: a stopped VM takes its new launch at its start.
  open = false;
  chair.state = "stopped";
  expect((await plane.reconcile({ wanted: [pets[0]!, { ...pets[1]!, model: "small" }] })).deferred).toEqual([]);
});

test("a launch is recorded only once its VM started with it: a failed boot leaves the launch it last ran with on record", async () => {
  for (const path of ["reload", "restart"] as const) {
    const { runtime, plane } = setup();
    await plane.reconcile({ wanted: pets });
    const gateSaw: (readonly string[] | undefined)[] = [];
    plane.onRelaunchGate((_, pet, changed) => { if (pet === "chair") gateSaw.push(changed); return false; });
    const chair = runtime.containers.get("household.work.chair")!;
    const start = runtime.startContainer.bind(runtime);
    runtime.startContainer = async () => { runtime.startContainer = start; throw new Error("boot failed"); };
    // The model changes, and the VM given it fails to boot (stopped, then started: by a reload, or a restart).
    if (path === "reload") {
      chair.state = "stopped";
      await expect(plane.reconcile({ wanted: [pets[0]!, { ...pets[1]!, model: "big" }] })).rejects.toThrow("boot failed");
    } else await expect(plane.restart({ ...pets[1]!, model: "big" })).rejects.toThrow("boot failed");
    // It runs again (on its own), and a mode changes too: both are what changed since it last ran.
    chair.state = "running";
    await plane.reconcile({ wanted: [pets[0]!, { ...pets[1]!, model: "big", mode: "careful" }] }).catch(() => undefined);
    expect([path, gateSaw.at(-1)]).toEqual([path, ["MODE", "MODEL"]]);
  }
});

test("a VM stopped to be relaunched keeps its shares counted through its start, a failed one too; only a final stop releases them", async () => {
  const share = realpathSync(tempDir());
  const runtime = new FakeRuntime();
  runtime.output = () => "READY";
  // What the plane counts as reachable; msb's mount records left out (none here), so its own reservation is what shows.
  let reach!: () => { shares: readonly string[] };
  Object.assign(runtime, { trackShares: (shares: () => { shares: readonly string[] }) => { reach = shares; } });
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT);
  const sharing = { ...pets[1]!, volumes: [{ name: "v", path: share, access: "write" as const }] };
  await plane.reconcile({ wanted: [sharing] });
  expect(reach().shares).toContain(share);
  const seen: string[] = [];
  const stop = runtime.stopContainer.bind(runtime), start = runtime.startContainer.bind(runtime);
  let failStart = false;
  runtime.stopContainer = async (name) => { await stop(name); seen.push(`stopped, counted: ${reach().shares.includes(share)}`); };
  runtime.startContainer = async (name) => {
    seen.push(`starting, counted: ${reach().shares.includes(share)}`);
    if (failStart) throw new Error("start failed");
    await start(name);
  };
  await plane.reconcile({ wanted: [{ ...sharing, model: "big" }] });
  expect(seen).toEqual(["stopped, counted: true", "starting, counted: true"]);
  expect(reach().shares).toContain(share);
  // Its start fails: no final stop was confirmed (it may yet run), so they stay counted.
  failStart = true;
  seen.length = 0;
  await expect(plane.reconcile({ wanted: [{ ...sharing, model: "small" }] })).rejects.toThrow("start failed");
  expect(seen).toEqual(["stopped, counted: true", "starting, counted: true"]);
  expect(reach().shares).toContain(share);
  // Disabled: its final stop, once confirmed, releases them.
  failStart = false;
  runtime.containers.get("household.work.chair")!.state = "running";
  await plane.reconcile({ wanted: [{ ...sharing, model: "small", enabled: false }] });
  expect(runtime.containers.get("household.work.chair")!.state).toBe("stopped");
  expect(reach().shares).not.toContain(share);
});

test("a secret's variable restarts nothing: it works at once through the gateway and comes with the VM's next start", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const chair = runtime.containers.get("household.work.chair")!;
  const secret = { name: "maps", hosts: [{ host: "maps.example.com", port: 443 }], header: "x-api-key", env: "MAPS_KEY", placeholder: "household-secret-maps" };
  const withSecret = { ...pets[1]!, secrets: [secret] } as PlacedPet;
  // Saved while the bot runs: no stop, no start, no relaunch notice; its variable waits.
  const why: string[] = [];
  plane.onRelaunch((_, pet) => why.push(pet));
  runtime.calls = [];
  expect((await plane.reconcile({ wanted: [pets[0]!, withSecret] })).started).toEqual([]);
  expect(runtime.calls.filter((call) => /^(stop|start|launch|run|rm) /.test(call))).toEqual([]);
  expect(why).toEqual([]);
  expect(chair.env!.MAPS_KEY).toBeUndefined();
  // A change that does restart it (its model) brings the variable along.
  runtime.calls = [];
  await plane.reconcile({ wanted: [pets[0]!, { ...withSecret, model: "big" }] });
  expect(chair.env).toMatchObject({ MAPS_KEY: "household-secret-maps", MODEL: "big" });
  // Another secret, then the VM stops for its own reasons: it starts with the variable, never relaunched for it.
  const other = { ...secret, name: "weather", env: "WEATHER_KEY", placeholder: "household-secret-weather" };
  await plane.reconcile({ wanted: [pets[0]!, { ...withSecret, model: "big", secrets: [secret, other] }] });
  expect(chair.env!.WEATHER_KEY).toBeUndefined();
  chair.state = "stopped";
  runtime.calls = [];
  await plane.reconcile({ wanted: [pets[0]!, { ...withSecret, model: "big", secrets: [secret, other] }] });
  expect(runtime.calls).toEqual(["launch household.work.chair", "start household.work.chair"]);
  expect(chair.env).toMatchObject({ WEATHER_KEY: "household-secret-weather" });
  expect(why).toEqual(["chair"]); // only the model change said so
});

test("a VM an earlier Household launched gets this one's labels while it runs, so a secret saved later restarts it no more", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const chair = runtime.containers.get("household.work.chair")!;
  // As an earlier Household left it: its launch label the hash of its whole environment, no env label.
  chair.labels["household.launch"] = chair.labels["household.env"]!;
  delete chair.labels["household.env"];
  runtime.calls = [];
  await plane.reconcile({ wanted: pets });
  expect(runtime.calls.filter((call) => /^(stop|start|launch) /.test(call))).toEqual([]);
  expect(runtime.calls).toContain("label household.work.chair");
  expect(chair.labels["household.env"]).toBeDefined();
  const secret = { name: "maps", hosts: [{ host: "maps.example.com", port: 443 }], header: "x-api-key", env: "MAPS_KEY", placeholder: "household-secret-maps" };
  runtime.calls = [];
  expect((await plane.reconcile({ wanted: [pets[0]!, { ...pets[1]!, secrets: [secret] } as PlacedPet] })).started).toEqual([]);
  expect(runtime.calls.filter((call) => /^(stop|start|launch) /.test(call))).toEqual([]);
});

test("a secret saved before the upgrade, its VM not restarted since: relabelled as it runs, it gets the variable at its next start", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const chair = runtime.containers.get("household.work.chair")!;
  // An earlier Household launched it with no secret; one was saved since, the VM not restarted. Its launch label was the
  // hash of its whole environment then, which had no HOUSEHOLD_COMMAND_ENV: the hash of this one's environment without
  // it (and without secrets), its launch label now.
  delete chair.labels["household.env"];
  const secret = { name: "maps", hosts: [{ host: "maps.example.com", port: 443 }], header: "x-api-key", env: "MAPS_KEY", placeholder: "household-secret-maps" };
  const withSecret = { ...pets[1]!, secrets: [secret] } as PlacedPet;
  runtime.calls = [];
  await plane.reconcile({ wanted: [pets[0]!, withSecret] });
  expect(runtime.calls.filter((call) => /^(stop|start|launch) /.test(call))).toEqual([]); // kept running
  chair.state = "stopped";
  runtime.calls = [];
  await plane.reconcile({ wanted: [pets[0]!, withSecret] });
  expect(runtime.calls).toContain("launch household.work.chair");
  expect(chair.env!.MAPS_KEY).toBe("household-secret-maps");
});

test("a VM whose agent exited, with a secret's variable waiting, is stopped, given it and started: the reload goes on", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const chair = runtime.containers.get("household.work.chair")!;
  const secret = { name: "maps", hosts: [{ host: "maps.example.com", port: 443 }], header: "x-api-key", env: "MAPS_KEY", placeholder: "household-secret-maps" };
  const withSecret = { ...pets[1]!, secrets: [secret] } as PlacedPet;
  await plane.reconcile({ wanted: [pets[0]!, withSecret] });
  chair.state = "exited";
  runtime.calls = [];
  const { started } = await plane.reconcile({ wanted: [pets[0]!, withSecret] });
  expect(started.map((pet) => pet.pet)).toEqual(["chair"]);
  expect(runtime.calls.filter((call) => /^(stop|start|launch) /.test(call))).toEqual(["stop household.work.chair", "launch household.work.chair", "start household.work.chair"]);
  expect(chair.env!.MAPS_KEY).toBe("household-secret-maps");
});

test("a VM an earlier Household launched, whole environment in its launch label, is kept as long as nothing changed", () => {
  const vm = (labels: Record<string, string>) => ({ name: "vm", state: "running", labels: { "household.identity": "i", ...labels } });
  const wanted = { identity: "i", launch: "without-secrets", env: "whole" };
  expect(petChange(vm({ "household.launch": "whole" }), wanted)).toBe("adopt"); // before the env label: its launch was the whole env
  expect(petChange(vm({ "household.launch": "older" }), wanted)).toBe("relaunch");
  expect(petChange(vm({ "household.launch": "without-secrets", "household.env": "older-whole" }), wanted)).toBe("adopt"); // a secret changed only
  expect(petChange(vm({ "household.launch": "whole", "household.env": "whole" }), wanted)).toBe("relaunch");
});

test("what a change does: identity before launch configuration, a stopped VM never replaced", () => {
  const vm = (state: string, identity = "i", launch = "l") => ({ name: "vm", state, labels: { "household.identity": identity, "household.launch": launch } });
  const wanted = { identity: "i", launch: "l" };
  expect(petChange(undefined, wanted)).toBe("create");
  expect(petChange(vm("running"), wanted)).toBe("adopt");
  expect(petChange(vm("paused"), wanted)).toBe("adopt");
  expect(petChange(vm("exited"), wanted)).toBe("start");
  expect(petChange(vm("stopped"), wanted)).toBe("start");
  expect(petChange(vm("running", "i", "old"), wanted)).toBe("relaunch");
  expect(petChange(vm("stopped", "i", "old"), wanted)).toBe("relaunch");
  expect(petChange(vm("running", "old", "old"), wanted)).toBe("recreate");
  expect(petChange(vm("paused", "old"), wanted)).toBe("recreate");
  expect(petChange(vm("stopped", "old"), wanted)).toBe("recreate"); // an enabled pet is meant to run
  expect(petChange(vm("exited", "old"), wanted)).toBe("recreate");
});

test("the instructions are launch configuration, the gateway's ports identity", async () => {
  const runtime = new FakeRuntime();
  const plane = (proxyPort: number) => new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, { ...TRANSPORT, proxyPort });
  await plane(3128).reconcile({ wanted: [pets[0]!] });
  const { "household.identity": identity, "household.launch": launch } = runtime.specs[0]!.labels!;
  const instructed = { ...agent, env: (options: Parameters<AgentAdapter["env"]>[0]) => ({ ...agent.env(options), INSTRUCTIONS: `${options.instructions}\nOne more sentence.` }) };
  const plan = await plane(3128).reconcile({ wanted: [{ ...pets[0]!, agent: instructed }] });
  expect(plan.started).toHaveLength(1);
  expect(runtime.specs).toHaveLength(1);
  const sibling = runtime.containers.get("household.work.sibling")!;
  expect(sibling.labels["household.identity"]).toBe(identity!);
  expect(sibling.labels["household.launch"]).not.toBe(launch);
  // The VM's network rules open the gateway's ports at creation: other ports, a new VM.
  await plane(4128).reconcile({ wanted: [{ ...pets[0]!, agent: instructed }] });
  expect(runtime.specs).toHaveLength(2);
});

const vm = (house: string, pet: string) => ({ house, pet });
const idOf = (runtime: FakeRuntime, name: string) => identityOf(runtime.containers.get(name)!);

test("a deletion removes the VM it names and that VM's disk, nothing else: `removing` is written before the VM goes, `vm-gone` before the disk", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  runtime.calls = [];
  const marks: string[] = [];
  const chair = idOf(runtime, "household.work.chair");
  const result = await plane.deleteVm({ ...vm("work", "chair"), vm: chair, phase: "asked" }, (phase) => marks.push(`${phase}: vm ${runtime.containers.has("household.work.chair") ? "there" : "gone"}, disk ${runtime.disks.has("household.work.chair.me.docker") ? "there" : "gone"}`));
  expect(result).toEqual({ done: true, vm: "deleted", disk: "deleted" });
  expect(marks).toEqual(["removing: vm there, disk there", "vm-gone: vm gone, disk there"]);
  expect(runtime.calls).toEqual(["rm household.work.chair", "rm disk household.work.chair.me.docker"]);
  expect([...runtime.containers.keys()]).toEqual(["household.work.sibling"]);
  expect([...runtime.disks]).toEqual(["household.work.sibling.me.docker"]);
});

test("a deletion never touches another VM under the name, another Household's, nor a disk it cannot prove its own", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const chair = idOf(runtime, "household.work.chair");
  const never = () => { throw new Error("nothing is to be marked"); };
  runtime.calls = [];
  // Replaced since it was asked (another lineage): kept, disk and all.
  expect(await plane.deleteVm({ ...vm("work", "chair"), vm: "id:another", phase: "asked" }, never)).toEqual({ skipped: "its VM was replaced since it was asked" });
  // Another Household's VM under the name, even with the same lineage.
  runtime.containers.set("household.home.other", { state: "running", labels: { "household.owner": "you", "household.vm": "same" } });
  runtime.disks.add("household.home.other.docker");
  expect(await plane.deleteVm({ ...vm("home", "other"), vm: "id:same", phase: "asked" }, never)).toEqual({ skipped: "a VM of another Household has its name" });
  // Covering no VM, or finding none: only a disk named for this instance goes, with no VM under the name; one of a
  // legacy name stays (it may be another's). Covering no VM with one under the name now: refused, nothing touched.
  runtime.disks.add("household.work.gone.docker").add("household.work.gone.me.docker");
  expect(await plane.deleteVm({ ...vm("work", "gone"), phase: "asked" }, never)).toEqual({ done: true, vm: "absent", disk: "deleted" });
  // Its disk was gone already the second time: said so, never "deleted".
  expect(await plane.deleteVm({ ...vm("work", "gone"), vm: chair, phase: "asked" }, never)).toEqual({ done: true, vm: "absent", disk: "absent" });
  expect(await plane.deleteVm({ ...vm("home", "other"), phase: "asked" }, never)).toEqual({ skipped: "a VM of another Household has its name: nothing of it is deleted while one is there" });
  expect(runtime.calls.filter((call) => call.startsWith("rm"))).toEqual(["rm disk household.work.gone.me.docker", "rm disk household.work.gone.me.docker"]);
  expect([...runtime.disks].sort()).toEqual(["household.home.other.docker", "household.work.chair.me.docker", "household.work.gone.docker", "household.work.sibling.me.docker"]);
  // A mark that cannot be written: nothing is touched.
  await expect(plane.deleteVm({ ...vm("work", "chair"), vm: chair, phase: "asked" }, () => { throw new Error("database is locked"); })).rejects.toThrow("database is locked");
  expect(runtime.containers.has("household.work.chair") && runtime.disks.has("household.work.chair.me.docker")).toBe(true);
});

test("a deletion cut off resumes where it was: its VM, then the disk proven its; a VM under the name since keeps that disk", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const chair = idOf(runtime, "household.work.chair");
  // Cut off after `removing` was written, before the VM went: both go now.
  const marks: string[] = [];
  expect(await plane.deleteVm({ ...vm("work", "chair"), vm: chair, phase: "removing" }, (phase) => marks.push(phase))).toEqual({ done: true, vm: "deleted", disk: "deleted" });
  expect(marks).toEqual(["vm-gone"]);
  expect(runtime.containers.has("household.work.chair") || runtime.disks.has("household.work.chair.me.docker")).toBe(false);
  // Cut off after the VM went (`removing` or `vm-gone`): its disk goes when it is named for this instance; one of a
  // legacy name is kept (nothing proves whose it is once the VM mounting it is gone).
  runtime.disks.add("household.work.chair.me.docker");
  expect(await plane.deleteVm({ ...vm("work", "chair"), vm: chair, phase: "vm-gone", disk: "household.work.chair.me.docker" }, () => {})).toEqual({ done: true, vm: "absent", disk: "deleted" });
  expect(runtime.disks.has("household.work.chair.me.docker")).toBe(false);
  runtime.disks.add("household.work.chair.docker");
  expect(await plane.deleteVm({ ...vm("work", "chair"), vm: chair, phase: "vm-gone", disk: "household.work.chair.docker" }, () => {})).toEqual({ done: true, vm: "absent", disk: "kept", diskKept: "household.work.chair.docker" });
  expect(await plane.deleteVm({ ...vm("work", "chair"), vm: chair, phase: "removing" }, () => {})).toEqual({ done: true, vm: "absent", disk: "kept", diskKept: "household.work.chair.docker" });
  expect(runtime.disks.has("household.work.chair.docker")).toBe(true);
  // Its VM gone and another under its name now: that one may have the disk mounted; nothing is removed.
  const sibling = idOf(runtime, "household.work.sibling");
  runtime.calls = [];
  expect(await plane.deleteVm({ ...vm("work", "sibling"), vm: "id:the-old-one", phase: "vm-gone" }, () => {})).toEqual({ skipped: "another VM has its name now, and may use its disk" });
  expect(await plane.deleteVm({ ...vm("work", "sibling"), vm: "id:the-old-one", phase: "removing" }, () => {})).toEqual({ skipped: "another VM has its name now, and may use its disk" });
  expect(runtime.calls.filter((call) => call.startsWith("rm"))).toEqual([]);
  expect(idOf(runtime, "household.work.sibling")).toBe(sibling);
});

test("a VM made before disks were named per instance keeps its legacy disk, unchanged: adopted, not relaunched; only a new VM gets a scoped disk", async () => {
  const runtime = new FakeRuntime();
  runtime.output = () => "READY";
  // As an earlier Household left it: its VM, mounting the legacy disk, with no disk label.
  runtime.containers.set("household.work.sibling", { state: "running", labels: { "household.owner": "me", "household.house": "work", "household.pet": "sibling" } });
  runtime.disks.add("household.work.sibling.docker");
  await new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT).reconcile({ wanted: [pets[0]!] }); // recreated (its identity was another's), on its own disk
  const vmNow = runtime.containers.get("household.work.sibling")!;
  expect(runtime.specs.at(-1)!.mounts).toContainEqual({ type: "disk", source: "household.work.sibling.docker", target: "/var/lib/docker", size: "10G" });
  delete vmNow.labels["household.disk"]; // as an earlier Household wrote its labels
  // A new Household: the same VM, its identity and launch as they were: nothing restarts.
  runtime.calls = [];
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT);
  expect((await plane.reconcile({ wanted: [pets[0]!] })).started).toEqual([]);
  expect(runtime.calls.filter((call) => /^(stop|start|launch|run|rm) /.test(call))).toEqual([]);
  // A VM made now: its disk is named for this instance.
  await plane.reconcile({ wanted: pets });
  expect(runtime.specs.at(-1)!.mounts).toContainEqual({ type: "disk", source: "household.work.chair.me.docker", target: "/var/lib/docker", size: "10G" });
  expect(runtime.containers.get("household.work.chair")!.labels["household.disk"]).toBe("household.work.chair.me.docker");
  // Its legacy disk goes only in the pass that confirmed and removed the VM mounting it.
  const sibling = idOf(runtime, "household.work.sibling");
  const marks: string[] = [];
  expect(await plane.deleteVm({ ...vm("work", "sibling"), vm: sibling, phase: "asked" }, (phase, disk) => marks.push(`${phase} ${disk}`))).toEqual({ done: true, vm: "deleted", disk: "deleted" });
  expect(marks).toEqual(["removing household.work.sibling.docker", "vm-gone household.work.sibling.docker"]);
  expect(runtime.disks.has("household.work.sibling.docker")).toBe(false);
});

test("a VM replaced between the check and the removal is kept: it is read again right before it goes", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const chair = idOf(runtime, "household.work.chair");
  // While its services close (the one await before the removal), another VM takes its name.
  plane.onBeforeStop(async () => { runtime.containers.get("household.work.chair")!.labels["household.vm"] = "someone-new"; });
  runtime.calls = [];
  const marks: string[] = [];
  expect(await plane.deleteVm({ ...vm("work", "chair"), vm: chair, phase: "asked" }, (phase) => marks.push(phase))).toEqual({ skipped: "its VM was replaced since it was asked" });
  expect(marks).toEqual([]);
  expect(runtime.calls.filter((call) => call.startsWith("rm"))).toEqual([]);
  expect(runtime.disks.has("household.work.chair.me.docker")).toBe(true);
});

test("lineage: a new VM gets its own, recreating the same agent's VM keeps it, another placement gets a new one; a VM made before lineages keeps the identity read of it", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const sibling = idOf(runtime, "household.work.sibling");
  expect(sibling).not.toBe(idOf(runtime, "household.work.chair"));
  // New image content: recreated, same lineage.
  runtime.imageVersion = 2;
  const fresh = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT);
  expect((await fresh.reconcile({ wanted: pets })).started).toHaveLength(2);
  expect(idOf(runtime, "household.work.sibling")).toBe(sibling);
  // The same name as a sideworker now: another agent's VM, another lineage.
  await fresh.reconcile({ wanted: [{ ...pets[0]!, sideworker: { parent: "chair", cwd: "/home/fake/p" } }, pets[1]!] });
  expect(idOf(runtime, "household.work.sibling")).not.toBe(sibling);
  // A VM made before lineages: known by its launch label, then labelled with the lineage that identity names.
  const chair = runtime.containers.get("household.work.chair")!;
  delete chair.labels["household.vm"];
  const before = identityOf(chair);
  await fresh.reconcile({ wanted: pets.slice(1) });
  expect(chair.labels["household.vm"]).toBeDefined();
  expect(identityOf(chair)).toBe(before);
});

test("a VM no longer wanted is stopped and kept with its disk, listed with its identity; one that cannot be stopped is said; a paused one is left", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  runtime.containers.set("household.home.other", { state: "running", labels: { "household.owner": "you", "household.house": "home", "household.pet": "other" } });
  runtime.calls = [];
  const stopped: string[] = [];
  expect(await plane.reconcile({ wanted: [pets[0]!] }, async ({ pet }) => { stopped.push(pet); })).toEqual({ started: [], stopped: [vm("work", "chair")], failed: [], deferred: [] });
  expect(runtime.calls).toEqual(["stop household.work.chair"]);
  expect(stopped).toEqual([]); // its chat is not told: it is no bot of the config
  expect(runtime.containers.get("household.home.other")?.state).toBe("running"); // another Household's: untouched
  expect([...runtime.disks]).toEqual(["household.work.sibling.me.docker", "household.work.chair.me.docker"]);
  expect(plane.kept([pets[0]!])).toEqual([{ house: "work", pet: "chair", state: "stopped", vm: idOf(runtime, "household.work.chair") }]);
  expect(plane.vmOf("work", "chair")).toEqual({ vm: idOf(runtime, "household.work.chair"), placement: "bot" });
  expect(plane.vmsOf("work").sort()).toEqual(["chair", "sibling"]);
  runtime.calls = [];
  expect((await plane.reconcile({ wanted: [pets[0]!] })).stopped).toEqual([]);
  expect(runtime.calls).toEqual([]);

  runtime.containers.get("household.work.chair")!.state = "running";
  runtime.containers.get("household.work.sibling")!.state = "paused";
  const stop = runtime.stopContainer.bind(runtime);
  runtime.stopContainer = async (name) => { if (name === "household.work.chair") throw new Error("runtime busy"); return stop(name); };
  const result = await plane.reconcile({ wanted: [{ ...pets[0]!, pet: "desk" }] });
  expect(result.started.map((each) => each.pet)).toEqual(["desk"]);
  expect(result.failed).toEqual([{ house: "work", pet: "chair", what: "stop", error: new Error("runtime busy") }]);
  expect(runtime.containers.get("household.work.sibling")?.state).toBe("paused");
});

test("a pet that never gets ready is reported with what the check saw", async () => {
  const { runtime, plane } = setup();
  runtime.output = () => "Do you trust this folder?";
  const { started } = await plane.reconcile({ wanted: [pets[0]!] });
  expect(await plane.awaitReady(started)).toEqual([
    { house: "work", pet: "sibling", ready: false, output: "Do you trust this folder?" },
  ]);
});

test("an agent whose process exits is reported at once, with the reason it left behind", async () => {
  const { runtime, plane } = setup(60_000);
  let checks = 0;
  // The first check finds nothing; by the next the agent has written why it stopped (the codex bridge's failure file).
  runtime.output = () => checks++ === 0 ? "" : "Codex startup failed while resuming the saved conversation";
  const { started } = await plane.reconcile({ wanted: [pets[0]!] });
  runtime.containers.get("household.work.sibling")!.state = "exited";
  const before = Date.now();
  expect(await plane.awaitReady(started)).toEqual([
    { house: "work", pet: "sibling", ready: false, exited: true, output: "Codex startup failed while resuming the saved conversation" },
  ]);
  expect(Date.now() - before).toBeLessThan(2000);
});

test("a ready pet in another permission mode than its own is reported with the agent's warning", async () => {
  const { plane } = setup();
  const { started } = await plane.reconcile({ wanted: [{ ...pets[0]!, mode: "careful" }] });
  expect(await plane.awaitReady(started)).toEqual([{ house: "work", pet: "sibling", ready: true, warning: "runs in another mode than careful" }]);
});

test("stopWaiting cuts a readiness wait short", async () => {
  const { runtime, plane } = setup(60_000);
  runtime.output = () => "";
  const started = Date.now();
  const waiting = plane.awaitReady([pets[0]!]);
  await Bun.sleep(100);
  plane.stopWaiting();
  expect((await waiting)[0]!.ready).toBe(false);
  expect(Date.now() - started).toBeLessThan(2000);
});

test("status comes from one container listing", async () => {
  const { plane } = setup();
  await plane.reconcile({ wanted: [pets[0]!] });
  expect(await plane.status(pets)).toEqual([
    { house: "work", pet: "sibling", agent: "fake-agent", container: "household.work.sibling", state: "running" },
    { house: "work", pet: "chair", agent: "fake-agent", container: "household.work.chair", state: "missing" },
  ]);
});

test("status survives a VM disappearing during inventory without hiding other pets or weakening reconcile", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const container = runtime.container.bind(runtime);
  runtime.listContainers = async () => { throw new Error("microsandbox main job inspection failed"); };
  runtime.container = async (name) => {
    if (name.endsWith(".sibling")) throw new Error("inspection raced with removal");
    return container(name);
  };
  expect((await plane.status(pets)).map(({ state }) => state)).toEqual(["unknown", "running"]);
  expect((await plane.status(pets.map(pet => ({ ...pet, enabled: false })))).map(({ state }) => state)).toEqual(["unknown", "running"]);
  runtime.container = async (name) => name.endsWith(".sibling") ? undefined : container(name);
  expect((await plane.status(pets)).map(({ state }) => state)).toEqual(["missing", "running"]);
  const before = runtime.calls.length;
  await expect(plane.reconcile({ wanted: pets })).rejects.toThrow("microsandbox main job inspection failed");
  expect(runtime.calls).toHaveLength(before);
});


test("microVM transport uses per-pet capabilities and host services without Docker networks", async () => {
  const runtime = new FakeRuntime();
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT);
  await plane.reconcile({ wanted: pets });
  expect(runtime.specs[0]!.env).toMatchObject({
    HTTPS_PROXY: "http://household:token-sibling@host.microsandbox.internal:3128",
    NO_PROXY: "host.microsandbox.internal", HOUSEHOLD_PET_TOKEN: "token-sibling",
    EVENTS: "http://host.microsandbox.internal:8080/events",
  });
  expect(runtime.specs[1]!.env!.HOUSEHOLD_PET_TOKEN).toBe("token-chair");
});


test("a foreign same-name pet is refused before any lifecycle mutations", async () => {
  const { runtime, plane } = setup();
  runtime.containers.set("household.work.sibling", { state: "running", labels: { "household.owner": "another-household" } });
  await expect(plane.reconcile({ wanted: pets })).rejects.toThrow("another Household");
  expect(runtime.calls).toEqual([]);
  expect(runtime.containers.get("household.work.sibling")!.labels["household.owner"]).toBe("another-household");
});


test("reasoning effort reaches the launch and changing or clearing it relaunches only that pet", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const chair = runtime.containers.get("household.work.chair")!;
  expect(chair.env!.EFFORT).toBeUndefined();
  const selected = [pets[0]!, { ...pets[1]!, reasoningEffort: "high" }];
  expect((await plane.reconcile({ wanted: selected })).started.map(({ pet }) => pet)).toEqual(["chair"]);
  expect(chair.env!.EFFORT).toBe("high");
  expect((await plane.reconcile({ wanted: selected })).started).toEqual([]);
  expect((await plane.reconcile({ wanted: [pets[0]!, { ...pets[1]!, reasoningEffort: "low" }] })).started.map(({ pet }) => pet)).toEqual(["chair"]);
  expect((await plane.reconcile({ wanted: pets })).started.map(({ pet }) => pet)).toEqual(["chair"]);
  expect(chair.env!.EFFORT).toBeUndefined();
  expect(runtime.containers.get("household.work.chair")).toBe(chair);
});

test("environment setup rerun checks the current VM's ownership and running state without recreating it", async () => {
  const calls: string[] = [];
  const result = { status: "complete" as const, logPath: "/home/fake/environment/setup.log", statusPath: "/home/fake/environment/setup.status" };
  const runtime = Object.assign(new FakeRuntime(), {
    runEnvironmentSetup: async (name: string) => { calls.push(name); return result; },
    environmentSetupResult: () => result,
  });
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 60_000, TRANSPORT);
  await expect(plane.runEnvironmentSetup("work", "sibling")).rejects.toThrow("unavailable");
  await plane.reconcile({ wanted: pets });
  const count = runtime.calls.length;
  expect(await plane.runEnvironmentSetup("work", "sibling")).toEqual(result);
  expect(calls).toEqual(["household.work.sibling"]);
  expect(runtime.calls.slice(count)).toEqual([]);
  expect(plane.environmentSetupResult("work", "sibling")).toEqual(result);
  runtime.containers.get("household.work.sibling")!.state = "paused";
  await expect(plane.runEnvironmentSetup("work", "sibling")).rejects.toThrow("unavailable");
  const container = runtime.containers.get("household.work.sibling")!;
  container.state = "running";
  container.labels["household.owner"] = "other";
  await expect(plane.runEnvironmentSetup("work", "sibling")).rejects.toThrow("unavailable");
  expect(calls).toHaveLength(1);
});


test("saved environment edits and clears refresh adopted VM setup without recreating it", async () => {
  const configured: [string, string | undefined][] = [];
  const executed: [string, string | undefined][] = [];
  const runtime = Object.assign(new FakeRuntime(), {
    configureEnvironmentSetup: (name: string, script?: string) => { configured.push([name, script]); },
    runEnvironmentSetup: async (name: string, script?: string) => {
      executed.push([name, script]);
      return { status: "complete" as const, logPath: "~/environment/setup.log", statusPath: "~/environment/setup.status" };
    },
  });
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 60_000, TRANSPORT);
  const first = [{ ...pets[0]!, environment: { setup: "first" } }];
  await plane.reconcile({ wanted: first });
  expect(runtime.specs[0]!.environmentSetup).toBe("first");
  const lifecycleCalls = [...runtime.calls];
  const latest = [{ ...pets[0]!, environment: { setup: "saved latest" } }];
  expect((await plane.reconcile({ wanted: latest })).started).toHaveLength(0);
  expect(runtime.calls).toEqual(lifecycleCalls);
  expect(configured.at(-1)).toEqual(["household.work.sibling", "saved latest"]);
  await plane.runEnvironmentSetup("work", "sibling", "saved latest");
  expect(executed.at(-1)).toEqual(["household.work.sibling", "saved latest"]);
  expect((await plane.reconcile({ wanted: [pets[0]!] })).started).toHaveLength(0);
  expect(configured.at(-1)).toEqual(["household.work.sibling", undefined]);
  expect(runtime.calls).toEqual(lifecycleCalls);
});

test("explicit restart stops/starts the same owned VM and uses latest setup", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const calls: string[] = [];
  Object.assign(runtime, {
    configureEnvironmentSetup: (name: string, setup?: string) => calls.push(`setup ${name} ${setup}`),
    stopContainer: async (name: string) => { calls.push(`stop ${name}`); runtime.containers.get(name)!.state = "stopped"; },
    startContainer: async (name: string) => { calls.push(`start ${name}`); runtime.containers.get(name)!.state = "running"; },
  });
  runtime.calls = [];
  await plane.restart({ ...pets[0]!, environment: { setup: "printf latest" } }, async () => { calls.push("leave"); });
  expect(calls).toEqual(["setup household.work.sibling printf latest", "leave", "stop household.work.sibling", "start household.work.sibling"]);
  expect(runtime.calls).toEqual([]); // no remove, create or build
  expect(runtime.containers.size).toBe(2);
  for (const state of ["foreign", "paused", "missing"]) {
    const item = runtime.containers.get("household.work.sibling")!;
    if (state === "foreign") item.labels["household.owner"] = "other";
    if (state === "paused") { item.labels["household.owner"] = "me"; item.state = "paused"; }
    if (state === "missing") runtime.containers.delete("household.work.sibling");
    await expect(plane.restart(pets[0]!)).rejects.toThrow();
  }
  expect(calls).toHaveLength(4); // nothing more after the refusals
});

test("terminal capture uses only the adapter's fixed pane and bounds output", async () => {
  const { claudeCodeTmux } = await import("../plugins/claude-code-kit");
  const { runtime, plane } = setup();
  const placed = { ...pets[0]!, agent: claudeCodeTmux };
  await plane.reconcile({ wanted: [placed] });
  runtime.output = () => "x".repeat(80_000) + "<script>plain text</script>\n";
  const snapshot = await plane.terminalSnapshot(placed);
  expect(snapshot?.text.endsWith("<script>plain text</script>\n")).toBe(true);
  expect(Buffer.byteLength(snapshot!.text)).toBe(64 * 1024);
  expect(runtime.execs).toEqual(["household.work.sibling: tmux capture-pane -p -t =main:0.0 -S -200"]);
  runtime.output = () => "🤖".repeat(20_000) + "❯";
  const unicode = (await plane.terminalSnapshot(placed))!.text;
  expect(unicode).not.toContain("�");
  expect(Buffer.byteLength(unicode)).toBeLessThanOrEqual(64 * 1024);
  expect(unicode.endsWith("❯")).toBe(true);
});

test("terminal refuses unsupported, missing, stopped, paused and foreign VMs without execution", async () => {
  const { runtime, plane } = setup();
  const placed = { ...pets[0]!, agent: { ...agent, terminalSnapshot: ["capture", "fixed"] } };
  expect(await plane.terminalSnapshot(placed)).toBeUndefined();
  await plane.reconcile({ wanted: [placed] });
  expect(await plane.terminalSnapshot(pets[0]!)).toBeUndefined();
  const vm = runtime.containers.get("household.work.sibling")!;
  for (const state of ["exited", "paused"]) {
    vm.state = state;
    expect(await plane.terminalSnapshot(placed)).toBeUndefined();
  }
  vm.state = "running";
  vm.labels["household.owner"] = "another";
  expect(await plane.terminalSnapshot(placed)).toBeUndefined();
  expect(runtime.execs).toEqual([]);
});

test("terminal coalesces in-flight reads and hides failed guest captures", async () => {
  const { runtime, plane } = setup();
  const placed = { ...pets[0]!, agent: { ...agent, terminalSnapshot: ["capture", "fixed"] } };
  await plane.reconcile({ wanted: [placed] });
  let finish!: (value: { ok: boolean; output: string }) => void;
  let calls = 0;
  runtime.exec = async () => { calls++; return new Promise((resolve) => { finish = resolve; }); };
  const first = plane.terminalSnapshot(placed);
  const second = plane.terminalSnapshot(placed);
  expect(first).toBe(second);
  await Bun.sleep(0);
  finish({ ok: false, output: "private failure" });
  expect(await first).toBeUndefined();
  expect(calls).toBe(1);
  runtime.exec = async () => { throw new Error("private transport failure"); };
  expect(await plane.terminalSnapshot(placed)).toBeUndefined();
});


test("pets in a house share one writable skills mount; other houses get a different directory", async () => {
  const runtime = new FakeRuntime(); const skills = new HouseSkills(tempDir());
  const plane = new PetPlane(runtime, "/ca.crt", "me", 50, TRANSPORT, skills);
  const skilled = {...agent,skillsDirectory:".claude/skills"};
  await plane.reconcile({ wanted: [...pets.map(p => ({...p,agent:skilled})), {...pets[0]!,house:"other",agent:skilled}] });
  const mounts = runtime.specs.map(spec => spec.mounts!.find(m => m.target === "/opt/household/skills")!);
  expect(mounts[0]!.source).toBe(mounts[1]!.source);
  expect(mounts[0]!.source).not.toBe(mounts[2]!.source);
  expect(mounts.every(m => m.type === "bind" && !m.readOnly)).toBe(true);
  expect(runtime.specs.every(s => s.env!.HOUSEHOLD_SKILLS_DIRECTORY === ".claude/skills")).toBe(true);
  expect(await skills.list("work")).toEqual([]);
  // The fake records the launched specs separately from runtime inspection state.
  expect(runtime.calls.filter(call => call.startsWith("run ")).length).toBe(3);
});

test("explicit restart brings the VM's launch configuration up to date while it is stopped", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  runtime.calls = [];
  await plane.restart({ ...pets[0]!, model: "big" });
  expect(runtime.calls).toEqual(["stop household.work.sibling", "launch household.work.sibling", "start household.work.sibling"]);
  expect(runtime.containers.get("household.work.sibling")!.env!.MODEL).toBe("big");
  runtime.calls = [];
  await plane.restart({ ...pets[0]!, model: "big" });
  expect(runtime.calls).toEqual(["stop household.work.sibling", "start household.work.sibling"]);
});

test("explicit restart detaches native session only after VM stops, including already stopped VMs", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const calls: string[] = [];
  Object.assign(runtime, {
    stopContainer: async () => { calls.push("stop"); },
    resetSession: async (volume: string, file: string) => { calls.push(`reset ${volume} ${file}`); },
    startContainer: async () => { calls.push("start"); },
  });
  const pet = { ...pets[0]!, agent: { ...pets[0]!.agent, sessionFile: ".thread" } };
  for (const state of ["running", "stopped"]) {
    runtime.containers.get("household.work.sibling")!.state = state;
    calls.length = 0;
    await plane.restart(pet, async () => { calls.push("suspend"); });
    expect(calls).toEqual(["suspend", "stop", "reset household.work.sibling.home .thread", "start"]);
  }
  calls.length = 0;
  Object.assign(runtime, { resetSession: async () => { throw new Error("reset failed"); } });
  await expect(plane.restart(pet)).rejects.toThrow("reset failed");
  expect(calls).toEqual(["stop"]); // Never start the old session after a failed reset.
});

test("disable stops the existing VM; enable starts it without replacing disks", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const original = runtime.containers.get("household.work.sibling")!;
  Object.assign(runtime, {
    stopContainer: async (name: string) => { runtime.calls.push(`stop ${name}`); runtime.containers.get(name)!.state = "stopped"; },
    startContainer: async (name: string) => { runtime.calls.push(`start ${name}`); runtime.containers.get(name)!.state = "running"; },
  });
  runtime.calls = [];
  const disabled = [{ ...pets[0]!, enabled: false }, pets[1]!];
  const result = await plane.reconcile({ wanted: disabled });
  expect(runtime.calls).toEqual(["stop household.work.sibling"]);
  expect(result.started).toHaveLength(0);
  expect(result.stopped).toHaveLength(0);
  expect((await plane.status(disabled))[0]!.state).toBe("disabled");
  runtime.calls = [];
  await plane.reconcile({ wanted: disabled });
  expect(runtime.calls).toEqual([]);
  const enabled = await plane.reconcile({ wanted: pets });
  expect(enabled.started).toEqual([pets[0]!]);
  expect(runtime.calls).toEqual(["start household.work.sibling"]);
  expect(runtime.containers.get("household.work.sibling")).toBe(original);
  await expect(plane.restart(disabled[0]!)).rejects.toThrow("disabled");
});

test("a disabled pet with no VM is not built or started", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: [{ ...pets[0]!, enabled: false }] });
  expect(runtime.calls).toEqual([]);
  expect(runtime.containers.size).toBe(0);
});

test("disable also stops an exited main job's still-resident VM", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  runtime.containers.get("household.work.sibling")!.state = "exited";
  let stopped = false;
  Object.assign(runtime, { stopContainer: async (name: string) => { stopped = true; runtime.containers.get(name)!.state = "stopped"; } });
  await plane.reconcile({ wanted: [{ ...pets[0]!, enabled: false }, pets[1]!] });
  expect(stopped).toBe(true);
});

test("a stopped VM whose identity changed is recreated, and the other pets are reconciled all the same", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  runtime.containers.get("household.work.sibling")!.state = "stopped";
  runtime.calls = [];
  runtime.imageVersion = 2;
  const fresh = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT);
  const { started } = await fresh.reconcile({ wanted: pets });
  expect(started.map(({ pet }) => pet)).toEqual(["sibling", "chair"]);
  expect(runtime.calls).toEqual(expect.arrayContaining(["rm household.work.sibling", "run household.work.sibling", "rm household.work.chair", "run household.work.chair"]));
  expect(runtime.containers.get("household.work.sibling")!.state).toBe("running");
});

test("disable resets the native session after stop, while enable only starts the existing VM", async () => {
  const { runtime, plane } = setup();
  const pet = { ...pets[0]!, agent: { ...agent, sessionFile: ".thread" } };
  await plane.reconcile({ wanted: [pet] });
  const calls: string[] = [];
  Object.assign(runtime, {
    stopContainer: async (name: string) => { calls.push("stop"); runtime.containers.get(name)!.state = "stopped"; },
    resetSession: async () => { calls.push("reset"); },
    startContainer: async (name: string) => { calls.push("start"); runtime.containers.get(name)!.state = "running"; },
  });
  await plane.reconcile({ wanted: [{ ...pet, enabled: false }] });
  expect(calls).toEqual(["stop", "reset"]);
  await plane.reconcile({ wanted: [pet] });
  expect(calls).toEqual(["stop", "reset", "start"]);
});


test("instruction migration errors never prevent adopting or disabling a pet", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const instructions = new PetInstructions(tempDir());
  let attempts = 0;
  instructions.read = async () => { attempts++; throw new Error("native instructions need migration"); };
  const next = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT, undefined, instructions);
  const logged: string[] = [];
  next.onLog({ info: (text) => logged.push(`info ${text}`), error: (text) => logged.push(`error ${text}`) });
  const configured = pets.map(p => ({...p, agent:{...p.agent,workspaceInstructionsFile:"AGENTS.md"}}));
  runtime.calls = [];
  expect((await next.reconcile({ wanted: configured })).started).toEqual([]);
  expect(attempts).toBe(2);
  expect(logged).toEqual([
    "error bot work/sibling: instructions unavailable: native instructions need migration",
    "error bot work/chair: instructions unavailable: native instructions need migration",
  ]);
  expect(runtime.calls.some(c=>c.startsWith("run "))).toBe(false);
  Object.assign(runtime, { stopContainer: async (name: string) => { runtime.containers.get(name)!.state = "stopped"; } });
  await next.reconcile({ wanted: configured.map(p=>({...p,enabled:false})) });
  expect(attempts).toBe(2);
  expect(runtime.containers.get("household.work.sibling")!.state).toBe("stopped");
});

test("monitoring counts a VM as the placement's only when it was launched for it, and checks it is still that one without msb", async () => {
  const runtime = new FakeRuntime();
  let labels: Record<string, string> = { "household.owner": "me", "household.placement": "sideworker/other@l1", "household.launch": "l1" };
  let folder = "1:1:1", boot: string | null = "boot_1";
  let machines = 0;
  const plane = new PetPlane(Object.assign(runtime, { machine: async (name: string) => { machines++; return { name, state: "running", labels }; }, vmFolderId: async () => folder, runtimeBootId: async () => boot }), "/state/tls/ca.crt", "me", 60_000, TRANSPORT);
  // A reconcile has placed the bot, but the VM under its name is still the closed sideworker's: no VM of the bot's.
  const [taken] = await plane.monitoringStates(pets.slice(0, 1));
  expect([taken!.placement, taken!.vm, taken!.disk]).toEqual(["bot", undefined, undefined]);
  expect(await plane.vmNow(taken!)).toBeNull();
  // A label written with another launch than the VM's says nothing either.
  labels = { ...labels, "household.placement": "bot@l0" };
  expect((await plane.monitoringStates(pets.slice(0, 1)))[0]!.vm).toBeUndefined();
  // The bot's own VM: still that one, in its boot, read without the runtime's CLI.
  labels = { ...labels, "household.placement": "bot@l1" };
  const [own] = await plane.monitoringStates(pets.slice(0, 1));
  expect([own!.vm, own!.disk]).toEqual(["1:1:1", "household.work.sibling.docker"]);
  const looked = machines;
  expect(await plane.vmNow(own!)).toEqual({ vm: "1:1:1", placement: "bot", boot: "boot_1" });
  expect(await plane.bootOf("work", "sibling")).toBe("boot_1");
  expect(machines).toBe(looked);
  // Restarted: a new boot. Made again: a new folder. A boot not on record: nothing can be told.
  boot = "boot_2";
  expect((await plane.vmNow(own!))?.boot).toBe("boot_2");
  boot = null;
  expect(await plane.vmNow(own!)).toBeNull();
  boot = "boot_2"; folder = "1:1:2";
  expect(await plane.vmNow(own!)).toBeNull();
  folder = "1:1:1";
  // Relaunched (labels changed) since it was looked up, even on the same folder: not the VM looked up.
  runtime.containers.set("household.work.sibling", { state: "stopped", labels });
  const relaunch = (plane as unknown as { runtime: { configureLaunch(name: string, launch: object): Promise<void> } }).runtime;
  let settle = () => {};
  Object.assign(runtime, { configureLaunch: () => new Promise<void>((resolve) => { settle = resolve; }) });
  const done = relaunch.configureLaunch("household.work.sibling", { env: {}, labels: {} });
  settle(); await done;
  expect(await plane.vmNow(own!)).toBeNull();
  expect(machines).toBe(looked);
  // A relabel that hangs mid-probe: msb may already have committed it, so while it is pending no lookup and no check
  // around a probe counts the VM as the placement's, and once it settles the probe's lookup is out of date.
  const [fresh] = await plane.monitoringStates(pets.slice(0, 1));
  expect(await plane.vmNow(fresh!)).toEqual({ vm: "1:1:1", placement: "bot", boot: "boot_2" }); // the probe starts
  const hanging = relaunch.configureLaunch("household.work.sibling", { env: {}, labels: {} });
  expect(await plane.vmNow(fresh!)).toBeNull(); // the probe ends while it is in flight: no figures
  const [during] = await plane.monitoringStates(pets.slice(0, 1));
  expect([during!.vm, during!.changes]).toEqual([undefined, undefined]); // a tick's lookup meanwhile has no VM of its
  expect(await plane.vmNow(during!)).toBeNull();
  settle(); await hanging;
  expect(await plane.vmNow(fresh!)).toBeNull(); // settled since the probe started: still no figures
  const [after] = await plane.monitoringStates(pets.slice(0, 1));
  expect(await plane.vmNow(after!)).toEqual({ vm: "1:1:1", placement: "bot", boot: "boot_2" });
  // A call that throws at once settles too.
  Object.assign(runtime, { configureLaunch: () => { throw new Error("msb refused"); } });
  await expect(relaunch.configureLaunch("household.work.sibling", { env: {}, labels: {} })).rejects.toThrow("msb refused");
  const [again] = await plane.monitoringStates(pets.slice(0, 1));
  expect(again!.changes).toBeDefined();
});

test("monitoring uses physical VM state even with a dead agent, skips disabled and rejects foreign machines", async () => {
  const runtime = new FakeRuntime();
  let reads = 0;
  const plane = new PetPlane(Object.assign(runtime, { machine: async (name: string) => {
    reads++; return { name, state: "running", labels: { "household.owner": name.endsWith("sibling") ? "me" : "other", "household.placement": "bot@l1", "household.launch": "l1" } };
  }, vmFolderId: async (name: string) => `1:${name.length}:7` }), "/state/tls/ca.crt", "me", 60_000, TRANSPORT);
  const states = await plane.monitoringStates(pets);
  expect(states.map(p => p.state)).toEqual(["running", "unavailable"]);
  // Where its storage is: its home in the VM and on the host; the Docker disk and which incarnation, only of a VM of this instance.
  expect(states[0]).toMatchObject({ home: pets[0]!.agent.home, volume: "household.work.sibling.home", disk: "household.work.sibling.docker" });
  expect(states[0]!.vm).toBe("1:22:7");
  // Its samples are bound to its placement and its VM as `disk_status` reads them now.
  expect(states.map(p => p.placement)).toEqual(["bot", "bot"]);
  expect(await plane.vmIncarnation("work", "sibling")).toBe("1:22:7");
  expect(states[1]!.disk).toBeUndefined();
  expect(states[1]!.vm).toBeUndefined();
  expect(reads).toBe(2);
  // Host storage is the runtime's to read; one that cannot says nothing.
  expect(await plane.vmStorage(states[0]!)).toBeNull();
  expect(await plane.homeUse("household.work.sibling.home")).toBeNull();
  expect(await plane.homeFree("household.work.sibling.home")).toBeNull();
  expect(await plane.hostFree()).toBeNull();
  const disks = { system: { bytes: 1, size: 4 }, docker: { bytes: 2, size: 10 } };
  const free = [{ free: 4, holds: ["homes" as const] }];
  Object.assign(runtime, { diskUse: async () => disks, homeMountTag: async () => "home_agent_1", homeUse: async () => ({ bytes: 3, partial: true }), homeFree: async () => 5, hostFree: async () => free });
  expect(await plane.vmStorage(states[0]!)).toEqual({ ...disks, homeTag: "home_agent_1" });
  expect(await plane.vmStorage({ ...states[0]!, vm: undefined })).toBeNull();
  expect(await plane.vmStorage({ ...states[0]!, vm: "another" })).toBeNull(); // not the incarnation monitoring saw
  expect(await plane.homeUse("household.work.sibling.home")).toEqual({ bytes: 3, partial: true });
  expect(await plane.homeFree("household.work.sibling.home")).toBe(5);
  expect(await plane.hostFree()).toEqual(free);
  expect(reads).toBe(2); // reading storage asks msb nothing
});

test("a disabled bot's kept VM is looked up only when its folder changes, for what its disks take on the host", async () => {
  const runtime = new FakeRuntime();
  let reads = 0, folder: string | null = "1:1:1";
  const plane = new PetPlane(Object.assign(runtime, {
    machine: async (name: string) => { reads++; return { name, state: "stopped", labels: { "household.owner": "me", "household.disk": "household.work.sibling.me.docker", "household.placement": "bot@l1", "household.launch": "l1" } }; },
    vmFolderId: async () => folder,
  }), "/state/tls/ca.crt", "me", 60_000, TRANSPORT);
  const disabled = [{ ...pets[0]!, enabled: false }];
  const [first] = await plane.monitoringStates(disabled);
  expect(first).toMatchObject({ state: "disabled", disk: "household.work.sibling.me.docker", vm: "1:1:1", volume: "household.work.sibling.home" });
  await plane.monitoringStates(disabled); await plane.monitoringStates(disabled);
  expect(reads).toBe(1); // the same VM: not asked again
  folder = "1:2:3"; // made again
  expect((await plane.monitoringStates(disabled))[0]!.vm).toBe("1:2:3");
  expect(reads).toBe(2);
  folder = null; // gone: its home only
  expect((await plane.monitoringStates(disabled))[0]).toMatchObject({ state: "disabled", volume: "household.work.sibling.home" });
  expect((await plane.monitoringStates(disabled))[0]!.disk).toBeUndefined();
  expect(reads).toBe(2);
});


test("a disabled bot's cached VM is of the folder and the epoch of changes it was looked up in: a relabel since is a miss", async () => {
  const runtime = new FakeRuntime();
  let reads = 0, placement = "bot@l1";
  const plane = new PetPlane(Object.assign(runtime, {
    machine: async (name: string) => { reads++; return { name, state: "stopped", labels: { "household.owner": "me", "household.placement": placement, "household.launch": "l1" } }; },
    vmFolderId: async () => "1:1:1",
    configureLaunch: async () => {},
  }), "/state/tls/ca.crt", "me", 60_000, TRANSPORT);
  const disabled = [{ ...pets[0]!, enabled: false }];
  expect((await plane.monitoringStates(disabled))[0]!.vm).toBe("1:1:1");
  await plane.monitoringStates(disabled);
  expect(reads).toBe(1);
  // Relabelled on the same folder (it now records another placement), the call settled: the cache is not taken.
  placement = "sideworker/other@l1";
  await (plane as unknown as { runtime: { configureLaunch(name: string, launch: object): Promise<void> } }).runtime.configureLaunch("household.work.sibling", { env: {}, labels: {} });
  const [after] = await plane.monitoringStates(disabled);
  expect(reads).toBe(2);
  expect([after!.vm, after!.disk]).toEqual([undefined, undefined]); // not the bot's VM any more
  await plane.monitoringStates(disabled);
  expect(reads).toBe(2); // cached again, under the new epoch
});

test("resource changes stage on the existing VM without changing its identity or restarting it", async () => {
  const runtime = new FakeRuntime();
  const changes: unknown[] = [];
  const plane = new PetPlane(Object.assign(runtime, { configureResources: async (name: string, values: unknown) => { changes.push({name, values}); } }), "/state/tls/ca.crt", "me", 60_000, TRANSPORT);
  await plane.reconcile({ wanted: [pets[0]!] });
  const original = runtime.specs[0]!;
  const result = await plane.reconcile({ wanted: [{...pets[0]!, cpus: 4, memoryMiB: 4096}] });
  expect(result.started).toEqual([]);
  expect(result.stopped).toEqual([]);
  expect(runtime.specs).toHaveLength(1);
  expect(changes).toEqual([{name: original.name, values: {cpus: 4, memoryMiB: 4096}}]);
});

test("sideworkers mount private harness home and parent's shared home, with separate identity, token and Docker disk", async () => {
  const { runtime, plane } = setup();
  const workerAgent: AgentAdapter = { ...agent, env: context => ({ ...agent.env(context), HOME: context.home!, WORKSPACE: context.workspace!, INSTRUCTIONS: context.instructions }) };
  const worker: PlacedPet = { ...pets[0]!, pet: "sw-review", agent: workerAgent, sideworker: { parent: "sibling", cwd: "/home/fake/projects/repo" }, cpus: 1, memoryMiB: 512, instructions: "You are sideworker sw-review, dispatched by pet sibling" };
  await plane.reconcile({ wanted: [pets[0]!, worker] });
  const spec = runtime.specs[1]!;
  expect(spec.env).toMatchObject({ HOME: "/home/worker", WORKSPACE: "/home/fake/projects/repo", HOUSEHOLD_PET_TOKEN: "token-sw-review" });
  expect(spec.env!.INSTRUCTIONS).toBe("You are sideworker sw-review, dispatched by pet sibling"); // its prompt, as placed
  expect(spec.mounts).toEqual(expect.arrayContaining([
    { type: "volume", source: "household.work.sw-review.home", target: "/home/worker" },
    { type: "volume", source: "household.work.sibling.home", target: "/home/fake" },
    { type: "disk", source: "household.work.sw-review.me.docker", target: "/var/lib/docker", size: "10G" },
  ]));
  expect(spec.cpus).toBe(1);
  expect(spec.limits!.memory).toBe("512M");
});

/** Household's scout skill, as a release ships it: the folder a scout's VM mounts read-only, alone. */
function scoutSkills(): string {
  const root = join(tempDir(), "scout-skills");
  mkdirSync(join(root, "household-scout-run"), { recursive: true });
  writeFileSync(join(root, "household-scout-run", "SKILL.md"), "---\nname: household-scout-run\n---\n");
  return root;
}

/** A scout run as a reload places it: its image approved and made ready (a build here unless said), its one skill. */
function scoutRun(pet: string, more: Partial<NonNullable<PlacedPet["scout"]>> = {}, skillsPath: string | undefined = scoutSkills()): PlacedPet {
  const image: ScoutImage = { label: "standard scout image of Fake agent", release: "1.0.0", built: "checkout" };
  const prepared: PreparedImage = { kind: "built", ref: scoutImageName(agent.name), id: "sha256:scout-1" };
  return { ...pets[0]!, pet, scout: { definition: "scout", parent: "sibling", homePath: `/private/${pet}/home`, ...(skillsPath === undefined ? {} : { skillsPath }), instructions: "", image, prepared, network: { kind: "allowlist", allow: [] }, ...more } };
}

test("scout runs mount only their own home and Household's scout skill, read-only; no value of theirs is in their create arguments or on the host", async () => {
  const {runtime,plane}=setup();
  plane.builtinSkillsFrom(()=>"/release/share/builtin-skills");
  const skills=scoutSkills();
  const scoutAgent={...agent,skillsDirectory:".fake/skills",env:({home,workspace,instructions,scout}:Parameters<AgentAdapter["env"]>[0])=>({HOME:home!,CWD:workspace!,INSTRUCTIONS:instructions,SCOUT:String(scout)})};
  runtime.held.set(scoutImageName(agent.name), "verified");
  await plane.reconcile({ wanted: [{...scoutRun("sc-a",{},skills),agent:scoutAgent,instructions:"SCOUT ONLY"}] });
  const spec=runtime.specs[0]!;
  expect(spec.env?.INSTRUCTIONS).toBe("SCOUT ONLY");
  expect(spec.env?.SCOUT).toBe("true");
  expect(spec.env?.HOME).toBe("/home/fake");expect(spec.env?.CWD).toBe("/work");
  expect(spec.afterSetup).toBeUndefined();
  // Its effective mounts (amendment 9): the scout skill read-only where skills are, its home, the CA; never a Docker
  // disk (decision P3), the workspace's skills, Household's built-in or plugins' tree, a bot's home, or a host folder of
  // values (amendment 7).
  expect(spec.mounts?.map(mount=>({type:mount.type,source:mount.source,target:mount.target,...("readOnly" in mount&&mount.readOnly?{readOnly:true}:{})}))).toEqual([
    {type:"bind",source:skills,target:"/opt/household/skills",readOnly:true},
    {type:"bind",source:"/private/sc-a/home",target:"/home/fake"},
    {type:"bind",source:"/state/tls/ca.crt",target:"/etc/household/ca.crt",readOnly:true},
  ]);
  expect(Object.keys(spec.env??{}).filter(name=>name.startsWith("SCOUT_SECRET_"))).toEqual([]);
  // Its skills are discoverable under every harness through the same links a bot's are (HOUSEHOLD_SKILLS_LINKS), so
  // the one folder it mounts, holding only household-scout-run, is all any harness of it sees.
  expect(spec.env?.HOUSEHOLD_SKILLS_DIRECTORY).toBeDefined();
  expect(spec.env).not.toHaveProperty("HOUSEHOLD_WORKSPACE_SKILLS");
});

test("a scout's VM spec (decision P3): its standard image as made ready, no disk, no guest services, no setup or on-start exec, plain HTTP through the proxy too", async () => {
  const {runtime,plane}=setup();
  runtime.held.set(scoutImageName(agent.name), "verified");
  const bot = { ...pets[0]!, environment: { setup: "apt-get install -y jq", onStart: "echo hi" } };
  await plane.reconcile({ wanted: [bot, scoutRun("sc-p")] });
  const scout=runtime.specs.find(spec=>spec.name.endsWith("sc-p"))!;
  expect(scout.image).toBe(scoutImageName(agent.name)); // never its harness's image
  expect(runtime.calls).not.toContain(`build ${scoutImageName(agent.name)}`); // nothing prepared for it in the reload
  expect(scout.noGuestServices).toBe(true);
  expect(scout.noEnvironmentPhases).toBe(true);
  expect(scout.environmentSetup).toBeUndefined();
  expect(scout.environmentOnStart).toBeUndefined();
  expect(scout.mounts?.some(mount=>mount.type==="disk")).toBe(false);
  expect(scout.labels?.["household.disk"]).toBe("none");
  expect([...runtime.disks].some(disk=>disk.includes("sc-p"))).toBe(false);
  const proxy="http://household:token-sc-p@host.microsandbox.internal:3128";
  expect(scout.env).toMatchObject({ HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: "host.microsandbox.internal" });
  // Its bot beside it keeps all of it, and its environment gets no plain-HTTP proxy.
  const sibling=runtime.specs.find(spec=>spec.name.endsWith("sibling"))!;
  expect(sibling.image).toBe(harnessImageName(agent.name));
  expect(sibling.noGuestServices).toBeUndefined();
  expect(sibling.noEnvironmentPhases).toBeUndefined();
  expect(sibling.environmentSetup).toBe("apt-get install -y jq");
  expect(sibling.environmentOnStart).toBe("echo hi");
  expect(sibling.mounts?.some(mount=>mount.type==="disk")).toBe(true);
  expect(sibling.env).not.toHaveProperty("HTTP_PROXY");
  expect(sibling.env).not.toHaveProperty("http_proxy");
});

test("a scout has no disk in the inventory or in its deletion: its VM goes, and no disk is looked for", async () => {
  const {runtime,plane}=setup();
  runtime.held.set(scoutImageName(agent.name), "verified");
  const scout=scoutRun("sc-q");
  Object.assign(runtime, { vmFolderId: async () => "folder-sc-q" });
  await plane.reconcile({ wanted: [scout] });
  const [monitored]=await plane.monitoringStates([scout]);
  expect(monitored).toMatchObject({ vm: "folder-sc-q" }); // its own VM, looked up: what a disk would be read of
  expect(monitored).not.toHaveProperty("disk");
  expect(monitored).not.toHaveProperty("volume");
  // Its mount plan never has a disk, whatever it is given (the one builder of VM mounts).
  expect(petMountPlan(scout, "/home/fake", undefined, "household.work.sc-q.docker", { builtinSkills: "/b", caCert: "/ca" }).some((planned) => planned.mount.type === "disk")).toBe(false);
  const vm=identityOf(runtime.containers.get("household.work.sc-q")!);
  const marks: [string, string | undefined][] = [];
  const result=await plane.deleteVm({ house: "work", pet: "sc-q", vm, phase: "asked" }, (phase, disk) => { marks.push([phase, disk]); });
  expect(result).toEqual({ done: true, vm: "deleted", disk: "absent" });
  expect(runtime.calls.filter(call=>call.startsWith("rm disk"))).toEqual([]);
  // Resumed after a crash once its VM went: still no disk looked for.
  const again=await plane.deleteVm({ house: "work", pet: "sc-q", vm, phase: "vm-gone", disk: marks.at(-1)![1]! }, () => {});
  expect(again).toEqual({ done: true, vm: "absent", disk: "absent" });
  expect(runtime.calls.filter(call=>call.startsWith("rm disk"))).toEqual([]);
});

test("a scout whose skill source is missing is never made: no fallback to the workspace's skills", async () => {
  const {runtime,plane}=setup();
  runtime.held.set(scoutImageName(agent.name), "verified");
  for (const missing of [undefined, join(tempDir(),"nothing-here")]) {
    const scout=scoutRun("sc-b");
    if (missing === undefined) delete scout.scout!.skillsPath; else scout.scout!.skillsPath = missing;
    const result=await plane.reconcile({ wanted: [scout] });
    expect(runtime.specs.filter(spec=>spec.name.endsWith("sc-b"))).toEqual([]);
    expect(result.failed.map(each=>[each.pet,each.what,(each.error as Error).message])).toEqual([["sc-b","place","scout work/sc-b: Household's scout skill is missing from this installation: reinstall Household"]]);
  }
});

test("a scout's card and its VM use one image, its harness's standard scout image: the runtime's resolution is what the card shows, and a VM that would boot another is never made", async () => {
  const {runtime,plane}=setup();
  const digest=`sha256:${"4".repeat(64)}`;
  const pin = { ref: "registry.example/household-scout-fake-agent@sha256:1", manifest: `sha256:${"1".repeat(64)}`, config: digest, index: `sha256:${"5".repeat(64)}` };
  let source: ImageSource = { kind: "pinned", pin };
  const asked: string[] = [];
  Object.assign(runtime, { scoutImageSource: async (image: string) => { asked.push(image); return source; } });
  expect(await plane.scoutImage("fake-agent", undefined, "Fake", "1.0.0")).toEqual({ label: "standard scout image of Fake", release: "1.0.0", digest, manifest: pin.manifest });
  source = { kind: "build" };
  expect(await plane.scoutImage("fake-agent", undefined, "Fake", "1.0.0")).toEqual({ label: "standard scout image of Fake", release: "1.0.0", built: "checkout" });
  source = { kind: "unavailable", reason: "no pinned image" };
  expect(await plane.scoutImage("fake-agent", undefined, "Fake", "1.0.0")).toEqual({ problem: "no pinned image" });
  expect(asked).toEqual(["household-scout-fake-agent", "household-scout-fake-agent", "household-scout-fake-agent"]); // never the harness's image
  // Approved on a pinned digest, made ready as built here (a pull that failed): refused, nothing made.
  const pinned: ScoutImage = { label: "standard scout image of Fake", release: "1.0.0", digest };
  runtime.held.set(scoutImageName(agent.name), "verified");
  const refused=await plane.reconcile({ wanted: [scoutRun("sc-c",{ image: pinned })] });
  expect(refused.failed.map(each=>(each.error as Error).message)).toEqual(["scout work/sc-c: its VM would boot another image than its Run card approved; nothing was started"]);
  // Approved on a pin, made ready as another pin: refused too.
  const other: PreparedImage = { kind: "pinned", ref: pin.ref, id: `sha256:${"9".repeat(64)}`, pin: { ...pin, config: `sha256:${"9".repeat(64)}` } };
  const otherPin=await plane.reconcile({ wanted: [scoutRun("sc-c",{ image: pinned, prepared: other })] });
  expect(otherPin.failed).toHaveLength(1);
  // Not made ready at all: refused, never prepared here.
  const unprepared=scoutRun("sc-c");delete unprepared.scout!.prepared;
  const none=await plane.reconcile({ wanted: [unprepared] });
  expect(none.failed.map(each=>(each.error as Error).message)).toEqual(["scout work/sc-c: its image was not made ready; nothing was started"]);
  expect(runtime.specs.filter(spec=>spec.name.endsWith("sc-c"))).toEqual([]);
  expect(runtime.calls.filter(call=>call.startsWith("build")||call.startsWith("prepare"))).toEqual([]);
  // Approved on its pin, made ready on it, and held: made from that very reference.
  const good: PreparedImage = { kind: "pinned", ref: pin.ref, id: digest, pin };
  runtime.held.set(pin.ref, "verified");
  const made=await plane.reconcile({ wanted: [scoutRun("sc-c",{ image: pinned, prepared: good })] });
  expect(made.failed).toEqual([]);
  expect(runtime.specs.find(spec=>spec.name.endsWith("sc-c"))!.image).toBe(pin.ref);
});

test("a scout's image is checked by its approved config digest alone: the manifest digest its card shows (QA M1) is never what it is checked by", () => {
  const config = `sha256:${"4".repeat(64)}`, manifest = `sha256:${"1".repeat(64)}`;
  const pin = { ref: "registry.example/household-scout-fake-agent@sha256:1", manifest, config, index: `sha256:${"5".repeat(64)}` };
  const approved: ScoutImage = { label: "standard scout image of Fake", release: "1.0.0", digest: config, manifest };
  expect(sameScoutImage(approved, { kind: "pinned", ref: pin.ref, id: config, pin }, agent.name)).toBe(true);
  // Made ready as another config whose id is the digest the card shows: not the image approved.
  expect(sameScoutImage(approved, { kind: "pinned", ref: pin.ref, id: manifest, pin: { ...pin, config: manifest } }, agent.name)).toBe(false);
  // Approved by what is shown alone (no config digest): nothing pinned matches it, whatever its id.
  const shownOnly: ScoutImage = { label: "standard scout image of Fake", release: "1.0.0", manifest };
  expect(sameScoutImage(shownOnly, { kind: "pinned", ref: pin.ref, id: manifest, pin: { ...pin, config: manifest } }, agent.name)).toBe(false);
  expect(sameScoutImage(shownOnly, { kind: "pinned", ref: pin.ref, id: config, pin }, agent.name)).toBe(false);
});

test("a scout's VM is booted only while its gate allows (its first placement): one gone later, to be made anew, restarted or stopped is never booted again, nothing of it touched; a running or paused one is kept; a bot is not gated (QA M2)", async () => {
  const {runtime,plane}=setup();
  runtime.held.set(scoutImageName(agent.name), "verified");
  let initial = true;
  const asked: string[] = [];
  plane.onScoutMakeGate((house, pet) => { asked.push(`${house}/${pet}`); return initial; });
  // Its initial placement: made.
  const first = await plane.reconcile({ wanted: [scoutRun("sc-g"), pets[0]!] });
  expect(first.started.map((each) => each.pet)).toEqual(["sc-g", "sibling"]);
  expect(asked).toEqual(["work/sc-g"]); // the bot's create never asks it
  initial = false;
  // Running: adopted as it is, the gate not even asked.
  asked.length = 0;
  const kept = await plane.reconcile({ wanted: [scoutRun("sc-g"), pets[0]!] });
  expect(kept.failed).toEqual([]);
  expect(asked).toEqual([]);
  // Its VM removed behind Household's back: the next placement makes nothing and fails it, said why.
  runtime.containers.delete("household.work.sc-g");
  const specs = runtime.specs.length;
  const gone = await plane.reconcile({ wanted: [scoutRun("sc-g"), pets[0]!] });
  expect(gone.failed.map((each) => [each.pet, each.what, scoutCreateOutcome(each.error), (each.error as Error).message])).toEqual([["sc-g", "place", "vm-gone", "its VM is gone, and what it was given and its session with it; a scout's VM is never made again"]]);
  expect(gone.failed[0]!.error).toBeInstanceOf(ScoutVmGone);
  expect(runtime.specs).toHaveLength(specs);
  expect(runtime.containers.has("household.work.sc-g")).toBe(false);
  // One whose VM would be made anew (its mounts changed): not removed, not made; failed the same way.
  initial = true;
  await plane.reconcile({ wanted: [scoutRun("sc-h")] });
  initial = false;
  const before = runtime.containers.get("household.work.sc-h");
  runtime.calls = [];
  const anew = await plane.reconcile({ wanted: [scoutRun("sc-h", { homePath: "/private/sc-h/other" })] });
  expect(anew.failed.map((each) => [each.pet, scoutCreateOutcome(each.error), (each.error as ScoutVmGone).loss])).toEqual([["sc-h", "vm-lost", "replaced"]]);
  expect(runtime.containers.get("household.work.sc-h")).toBe(before);
  expect(runtime.calls.filter((call) => call.startsWith("rm ") || call.startsWith("run "))).toEqual([]);
  // One whose launch changed (its model): never restarted, which would lose its memory; failed the same way.
  runtime.calls = [];
  const restart = await plane.reconcile({ wanted: [{ ...scoutRun("sc-h"), model: "big" }] });
  expect(restart.failed.map((each) => [each.pet, scoutCreateOutcome(each.error), (each.error as ScoutVmGone).loss])).toEqual([["sc-h", "vm-lost", "relaunch"]]);
  expect(runtime.calls.filter((call) => call.startsWith("stop ") || call.startsWith("start ") || call.startsWith("run "))).toEqual([]);
  expect(runtime.containers.get("household.work.sc-h")?.state).toBe("running");
  // One whose VM stopped (a cold stop: its memory gone): never started again; failed, said so.
  await runtime.stopContainer("household.work.sc-h");
  runtime.calls = [];
  const cold = await plane.reconcile({ wanted: [scoutRun("sc-h")] });
  expect(cold.failed.map((each) => [each.pet, scoutCreateOutcome(each.error), (each.error as Error).message])).toEqual([["sc-h", "vm-lost", "its VM stopped, and what it was given (kept in its memory) and its session with it; a scout's VM is never started again"]]);
  expect(runtime.calls.filter((call) => call.startsWith("start ") || call.startsWith("run "))).toEqual([]);
  // A paused one (a backup reading it) is kept as it is, never asked.
  runtime.containers.get("household.work.sc-h")!.state = "paused";
  asked.length = 0;
  expect((await plane.reconcile({ wanted: [scoutRun("sc-h")] })).failed).toEqual([]);
  expect(asked).toEqual([]);
  // One Household stopped and kept itself (not placed for a while: its bot unavailable, say) starts again with it, as
  // documented; only a stop it did not make is a loss.
  runtime.containers.get("household.work.sc-h")!.state = "running";
  await plane.reconcile({ wanted: [] });
  expect(runtime.containers.get("household.work.sc-h")?.state).toBe("stopped");
  const back = await plane.reconcile({ wanted: [scoutRun("sc-h")] });
  expect(back.failed).toEqual([]);
  expect(back.started.map((each) => each.pet)).toEqual(["sc-h"]);
  // ...once: stopped behind its back after that, it is a loss again.
  await runtime.stopContainer("household.work.sc-h");
  expect((await plane.reconcile({ wanted: [scoutRun("sc-h")] })).failed.map((each) => scoutCreateOutcome(each.error))).toEqual(["vm-lost"]);
  // A bot whose VM is gone is made again, as ever.
  runtime.containers.delete("household.work.sibling");
  const bot = await plane.reconcile({ wanted: [pets[0]!] });
  expect(bot.started.map((each) => each.pet)).toEqual(["sibling"]);
});

test("a scout whose image is lost before its VM is made ends `image-missing`; one whose create fails ends `create-failed`, cleaned up; a sibling bot starts either way", async () => {
  const {runtime,plane}=setup();
  // Lost: microsandbox no longer holds it (removed since it was made ready). Nothing is pulled: `--pull never`.
  const lost=await plane.reconcile({ wanted: [scoutRun("sc-m"), pets[1]!] });
  expect(lost.failed.map(each=>[each.pet,scoutCreateOutcome(each.error),(each.error as Error).message])).toEqual([["sc-m","image-missing","its image is gone; run it again"]]);
  expect(lost.started.map(each=>each.pet)).toEqual(["chair"]);
  expect(runtime.specs.filter(spec=>spec.name.endsWith("sc-m"))).toEqual([]);
  // Other bytes under its reference: the same, said so.
  runtime.held.set(scoutImageName(agent.name), "mismatch");
  const other=await plane.reconcile({ wanted: [scoutRun("sc-n")] });
  expect(other.failed[0]!.error).toBeInstanceOf(ScoutImageMissing);
  expect((other.failed[0]!.error as Error).message).toBe("its image is not the one made ready for it; run it again");
  // No answer in time (a loaded host): never said to be gone; that scout's create fails, said why.
  runtime.held.set(scoutImageName(agent.name), "unknown");
  const slow=await plane.reconcile({ wanted: [scoutRun("sc-s")] });
  expect(slow.failed.map(each=>[scoutCreateOutcome(each.error),(each.error as Error).message])).toEqual([["create-failed","its VM could not be made (its image could not be checked in time; run it again)"]]);
  // Held, but its create fails (an ordinary failure of the runtime's) after part of it was made: that scout alone, its
  // unfinished VM removed on its lineage; the bot after it in the same reload still starts.
  runtime.held.set(scoutImageName(agent.name), "verified");
  const create=runtime.runContainer.bind(runtime);
  runtime.runContainer=async spec=>{ if(spec.name.endsWith("sc-f")){ await create(spec); throw new Error("microsandbox create failed"); } return create(spec); };
  const failed=await plane.reconcile({ wanted: [scoutRun("sc-f"), pets[0]!] });
  expect(failed.failed.map(each=>[each.pet,scoutCreateOutcome(each.error)])).toEqual([["sc-f","create-failed"]]);
  expect(failed.failed[0]!.error).toBeInstanceOf(ScoutCreateFailed);
  expect(failed.started.map(each=>each.pet)).toEqual(["sibling"]);
  expect(runtime.containers.has("household.work.sc-f")).toBe(false);
  expect(runtime.containers.get("household.work.sibling")?.state).toBe("running");
  // A bot's own create failure is still the reload's, as before.
  runtime.runContainer=async spec=>{ if(spec.name.endsWith("desk")) throw new Error("boom"); return create(spec); };
  await expect(plane.reconcile({ wanted: [{ ...pets[1]!, pet: "desk" }] })).rejects.toThrow("boom");
});

test("staged reductions remain reserved across daemon adoption until the VM restarts", async () => {
  const { workspaceBudget } = await import("../../src/core/resources");
  const runtime = new FakeRuntime();
  let active = { cpus: 6, memoryMiB: 6144 }, staged = active;
  const list = runtime.listContainers.bind(runtime), start = runtime.startContainer.bind(runtime);
  runtime.listContainers = async label => (await list(label)).map(vm => ({ ...vm, ...(["running", "paused"].includes(vm.state) ? { resources: { ...active } } : {}) }));
  runtime.startContainer = async name => { await start(name); active = staged; };
  const managed = Object.assign(runtime, { configureResources: async (_name: string, value: typeof active) => { staged = value; } });
  const plane = new PetPlane(managed, "/ca", "me", 50, TRANSPORT);
  const large = { ...pets[0]!, ...active }, small = { ...pets[0]!, cpus: 2, memoryMiB: 1024 };
  await plane.reconcile({ wanted: [large] });
  await plane.reconcile({ wanted: [small] });
  const house = { resources: { cpus: 8, memoryMiB: 8192 }, pets: [{ name: small.pet, cpus: 2, memoryMiB: 1024 }] };
  expect(workspaceBudget(house, plane.resourceAllocations("work")).available.cpus).toBe(2);
  const adopted = new PetPlane(managed, "/ca", "me", 50, TRANSPORT);
  await adopted.refreshResources();
  expect(workspaceBudget(house, adopted.resourceAllocations("work")).available.cpus).toBe(2);
  await adopted.restart(small);
  expect(workspaceBudget(house, adopted.resourceAllocations("work")).available).toEqual({ cpus: 6, memoryMiB: 7168 });
});

test("volumes: mounted at /volumes/<name>; a folder gone or back recreates nothing on reload, but Restart remounts it", async () => {
  const { mkdir, rm, realpath } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const dir = await realpath(tempDir());
  const folder = join(dir, "photos");
  await mkdir(folder);
  const { runtime, plane } = setup();
  const pet: PlacedPet = { ...pets[0]!, volumes: [{ name: "photos", path: folder, access: "read" }] };
  await plane.reconcile({ wanted: [pet] });
  expect(runtime.specs[0]!.mounts).toContainEqual({ type: "bind", source: folder, target: "/volumes/photos", readOnly: true });
  expect(runtime.specs[0]!.labels!["household.volumes"]).toBe("photos:ro");
  await rm(folder, { recursive: true });
  runtime.specs.length = 0;
  await plane.reconcile({ wanted: [pet] });
  expect(runtime.specs).toEqual([]); // an unplugged disk restarts no bot
  await plane.restart(pet);
  expect(runtime.specs[0]!.mounts!.some((mount) => mount.target === "/volumes/photos")).toBe(false); // a new VM without it
  await mkdir(folder);
  runtime.specs.length = 0;
  await plane.restart(pet);
  expect(runtime.specs[0]!.mounts).toContainEqual({ type: "bind", source: folder, target: "/volumes/photos", readOnly: true });
});

test("volumes: a folder that overlaps a protected one, read at the mount, stops the start: the bot is not started", async () => {
  const { mkdir, realpath } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const dir = await realpath(tempDir());
  const folder = join(dir, "nas");
  await mkdir(folder);
  const { runtime, plane } = setup();
  let folders: { path: string; what: string }[] = [];
  plane.protectFolders(() => folders);
  const pet: PlacedPet = { ...pets[0]!, volumes: [{ name: "nas", path: folder, access: "write" }] };
  await plane.reconcile({ wanted: [pet] });
  expect(runtime.specs).toHaveLength(1);
  // msb's storage moved under the shared folder: asked again at this mount, it is refused, and the bot not started.
  folders = [{ path: join(folder, "msb", "volumes"), what: "microsandbox's volumes folder" }];
  runtime.specs.length = 0;
  await expect(plane.restart(pet)).rejects.toThrow(`workspace work: bot sibling is not started: its volume nas (${folder}) overlaps microsandbox's volumes folder (${join(folder, "msb", "volumes")})`);
  expect(runtime.specs).toEqual([]);
});

test("volumes: a stopped VM whose folder is gone is made anew without it, so it still starts", async () => {
  const { mkdir, rm, realpath } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const dir = await realpath(tempDir());
  const folder = join(dir, "nas");
  await mkdir(folder);
  const { runtime, plane } = setup();
  const pet: PlacedPet = { ...pets[0]!, volumes: [{ name: "nas", path: folder, access: "write" }] };
  const logged: string[] = [];
  plane.onLog({ info: (text) => logged.push(`info ${text}`), error: (text) => logged.push(`error ${text}`) });
  await plane.reconcile({ wanted: [pet] });
  expect(logged).toEqual([]);
  await runtime.stopContainer("household.work.sibling");
  await rm(folder, { recursive: true });
  runtime.specs.length = 0;
  await plane.reconcile({ wanted: [pet] });
  expect(runtime.specs).toHaveLength(1);
  expect(runtime.specs[0]!.mounts!.some((mount) => mount.target === "/volumes/nas")).toBe(false);
  expect(logged).toEqual([`error bot work/sibling: volume nas not mounted: ${folder} is not there`]); // the owner reads why in `house logs`
});

test("native additional directories name only configured guest shares; absent shares are not mounted", async () => {
  const { plane, runtime } = setup();
  const folder = await (await import("node:fs/promises")).realpath(tempDir());
  const contexts: import("../../src/core/agent").PetContext[] = [];
  const adapter = { ...agent, env: (context: import("../../src/core/agent").PetContext) => { contexts.push(context); return agent.env(context); } };
  await plane.reconcile({ wanted: [{ ...pets[0]!, agent: adapter, volumes: [{ name: "server", path: folder, access: "read" }, { name: "missing", path: `${folder}/missing`, access: "write" }] }] });
  expect(contexts[0]!.additionalDirectories).toEqual(["/volumes/server", "/volumes/missing"]);
  expect(runtime.specs[0]!.mounts).toContainEqual({ type: "bind", source: folder, target: "/volumes/server", readOnly: true });
  expect(JSON.stringify(contexts[0]!.additionalDirectories)).not.toContain(folder);
});

test("a pet's instruction link moves into its working directory once, and the pet is told then", async () => {
  const { runtime } = setup();
  const homes = tempDir(), home = join(homes, "household.work.sibling.home");
  const instructions = new PetInstructions(homes);
  await instructions.read("household.work.sibling.home" as HomeVolume, ".claude/CLAUDE.md"); // as an earlier Household linked it
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT, undefined, instructions);
  const moved: unknown[][] = [];
  const logged: string[] = [];
  plane.onLog({ info: (text) => logged.push(`info ${text}`), error: (text) => logged.push(`error ${text}`) });
  // Told once its VM is started, not before: a session the new VM replaces would take the notice with it.
  plane.onInstructionsMoved((...args) => { moved.push([...args, runtime.calls.some(call => call.startsWith("run "))]); });
  const configured = [{ ...pets[0]!, agent: { ...agent, workspaceInstructionsFile: "CLAUDE.md" } }];
  await plane.reconcile({ wanted: configured });
  expect(moved).toEqual([["work", "sibling", "work/CLAUDE.md", [".claude/CLAUDE.md"], true]]);
  expect(logged).toEqual(["info bot work/sibling: instructions now linked at ~/work/CLAUDE.md; retired ~/.claude/CLAUDE.md"]);
  expect(readlinkSync(join(home, "work/CLAUDE.md"))).toBe("../.household/AGENTS.md");
  expect(existsSync(join(home, ".claude/CLAUDE.md"))).toBe(false);
  await plane.reconcile({ wanted: configured });
  expect(moved).toHaveLength(1);
});

test("a log that cannot be written stops no VM and hides no instruction move", async () => {
  const { mkdir, rm, realpath } = await import("node:fs/promises");
  const { runtime } = setup();
  const homes = tempDir();
  const instructions = new PetInstructions(homes);
  await instructions.read("household.work.sibling.home" as HomeVolume, ".claude/CLAUDE.md"); // as an earlier Household linked it
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT, undefined, instructions);
  plane.onLog({ info: () => { throw new Error("disk full"); }, error: () => { throw new Error("disk full"); } });
  const moved: string[] = [];
  plane.onInstructionsMoved((_house, _pet, path) => { moved.push(path); });
  const folder = join(await realpath(tempDir()), "gone");
  await mkdir(folder); await rm(folder, { recursive: true }); // a volume whose folder is not there: logged, left out
  const pet = { ...pets[0]!, agent: { ...agent, workspaceInstructionsFile: "CLAUDE.md" }, volumes: [{ name: "gone", path: folder, access: "read" as const }] };
  expect((await plane.reconcile({ wanted: [pet] })).started).toHaveLength(1);
  expect(runtime.specs).toHaveLength(1);
  expect(moved).toEqual(["work/CLAUDE.md"]);
});

test("a VM's recorded placement counts only with the launch it was written with, from the VMs as last listed", async () => {
  const runtime = new FakeRuntime();
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT);
  const vm = (pet: string, labels: Record<string, string>) => runtime.containers.set(`household.work.${pet}`, { state: "running", labels: { "household.owner": "me", "household.house": "work", "household.pet": pet, "household.launch": "aaaa", ...labels } });
  vm("sibling", { "household.placement": "bot@aaaa" });
  vm("sw-one", { "household.placement": "sideworker/sibling@aaaa" });
  vm("stale", { "household.placement": "sideworker/sibling@bbbb" }); // relaunched since by a Household that left the label
  vm("bare", {});
  expect(plane.recordedPlacement("work", "sibling")).toBeUndefined(); // not listed yet
  await plane.refreshResources();
  expect(["sibling", "sw-one", "stale", "bare", "ghost"].map((pet) => plane.recordedPlacement("work", pet))).toEqual(["bot", "sideworker/sibling", undefined, undefined, undefined]);
  expect(plane.recordedPlacement("home", "sibling")).toBeUndefined();
});

test("a VM gone by the time of its conditional removal was not removed by this run: its legacy disk is kept; nothing is removed by name alone", async () => {
  const runtime = new FakeRuntime();
  runtime.output = () => "READY";
  runtime.containers.set("household.work.sibling", { state: "running", labels: { "household.owner": "me", "household.house": "work", "household.pet": "sibling", "household.vm": "v1" } });
  runtime.disks.add("household.work.sibling.docker");
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT);
  // While its services close, it goes by other means: the second read finds nothing.
  plane.onBeforeStop(async () => { runtime.containers.delete("household.work.sibling"); });
  expect(await plane.deleteVm({ ...vm("work", "sibling"), vm: "id:v1", phase: "asked" }, () => {})).toEqual({ done: true, vm: "absent", disk: "kept", diskKept: "household.work.sibling.docker" });
  expect(runtime.disks.has("household.work.sibling.docker")).toBe(true);
  // A runtime with no conditional removal: never removed by name alone; the VM and its disk are kept, and it says so.
  runtime.containers.set("household.work.sibling", { state: "running", labels: { "household.owner": "me", "household.house": "work", "household.pet": "sibling", "household.vm": "v1" } });
  plane.onBeforeStop(async () => {});
  const bare = Object.assign(Object.create(Object.getPrototypeOf(runtime)), runtime, { removeContainerIf: undefined });
  const unproven = new PetPlane(bare, "/state/tls/ca.crt", "me", 50, TRANSPORT);
  expect(await unproven.deleteVm({ ...vm("work", "sibling"), vm: "id:v1", phase: "asked" }, () => {})).toEqual({ skipped: "the runtime cannot remove a VM on a condition, so it is kept" });
  expect(runtime.containers.has("household.work.sibling") && runtime.disks.has("household.work.sibling.docker")).toBe(true);
});

test("a VM of another lineage under the name right after ours was removed: reported, and the disk kept", async () => {
  const { runtime, plane } = setup();
  const errors: string[] = [];
  plane.onLog({ info: () => {}, error: (text) => errors.push(text) });
  await plane.reconcile({ wanted: pets });
  const chair = idOf(runtime, "household.work.chair");
  // As msb would find it after its remove: someone else's VM, made in between.
  runtime.removeContainerIf = async () => "replaced";
  expect(await plane.deleteVm({ ...vm("work", "chair"), vm: chair, phase: "asked" }, () => {})).toEqual({ done: true, vm: "deleted", disk: "kept", diskKept: "household.work.chair.me.docker" });
  expect(runtime.disks.has("household.work.chair.me.docker")).toBe(true);
  expect(errors).toEqual(["household.work.chair: deleted, but another VM (another lineage or Household) has its name now; its disk is kept"]);
});

test("creating removes nothing: a name taken while the VM was prepared fails that pet alone, and the VM there is untouched", async () => {
  const { runtime, plane } = setup();
  // Another Household's VM takes sibling's name while its image is prepared.
  const prepare = runtime.prepareImage.bind(runtime);
  runtime.prepareImage = async (tag) => { runtime.containers.set("household.work.sibling", { state: "running", labels: { "household.owner": "you" } }); return prepare(tag); };
  const result = await plane.reconcile({ wanted: pets });
  expect(result.started.map((each) => each.pet)).toEqual(["chair"]);
  expect(result.failed).toEqual([{ house: "work", pet: "sibling", what: "place", error: new Error("a VM of its name appeared before it was created (another Household's?): not created") }]);
  expect(runtime.calls.filter((call) => call.startsWith("rm "))).toEqual([]);
  expect(runtime.containers.get("household.work.sibling")!.labels["household.owner"]).toBe("you");
});

test("recreating removes only the VM it replaces, on its labels: one replaced meanwhile is untouched and that pet is not placed", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  runtime.imageVersion = 2; // a new image: both are recreated
  const prepare = runtime.prepareImage.bind(runtime);
  // Another VM under chair's name by the time it is to be replaced (the listing the reconcile read is of the old one).
  runtime.prepareImage = async (tag) => { const chair = runtime.containers.get("household.work.chair")!; runtime.containers.set("household.work.chair", { ...chair, labels: { ...chair.labels, "household.vm": "someone-elses" } }); return prepare(tag); };
  runtime.calls = [];
  const fresh = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT);
  const result = await fresh.reconcile({ wanted: pets });
  expect(result.started.map((each) => each.pet)).toEqual(["sibling"]);
  expect(result.failed).toEqual([{ house: "work", pet: "chair", what: "place", error: new Error("the VM it was to replace is no longer the one it read: nothing removed, not created") }]);
  expect(runtime.calls.filter((call) => /^(rm|run) /.test(call))).toEqual(["rm household.work.sibling", "run household.work.sibling"]);
  expect(runtime.containers.get("household.work.chair")!.labels["household.vm"]).toBe("someone-elses");
});

test("a sign-in VM is removed only on this instance's utility label: never another's of the same name, never by name alone", async () => {
  const { runtime, plane } = setup();
  const errors: string[] = [];
  plane.onLog({ info: () => {}, error: (text) => errors.push(text) });
  // Another Household's utility VM under the name a failed start of ours would clean up.
  runtime.containers.set("household-utility-u-1", { state: "running", labels: { "household.utility": "you" } });
  // No VM of ours under its name: nothing of ours runs there (its place may go).
  expect(await plane.removeUtility("u-1")).toBe(true);
  expect(runtime.containers.has("household-utility-u-1")).toBe(true);
  expect(errors).toEqual(["household-utility-u-1: not removed: the VM under its name is not this Household's sign-in VM"]);
  // Ours goes.
  runtime.containers.set("household-utility-u-2", { state: "running", labels: { "household.utility": "me" } });
  expect(await plane.removeUtility("u-2")).toBe(true);
  expect(runtime.containers.has("household-utility-u-2")).toBe(false);
  // A runtime with no conditional removal: kept, and logged.
  runtime.containers.set("household-utility-u-3", { state: "running", labels: { "household.utility": "me" } });
  const bare = Object.assign(Object.create(Object.getPrototypeOf(runtime)), runtime, { removeContainerIf: undefined });
  const unconditional = new PetPlane(bare, "/state/tls/ca.crt", "me", 50, TRANSPORT);
  unconditional.onLog({ info: () => {}, error: (text) => errors.push(text) });
  // Kept: not confirmed gone (its place stays held, the removal tried again).
  expect(await unconditional.removeUtility("u-3")).toBe(false);
  expect(runtime.containers.has("household-utility-u-3")).toBe(true);
  expect(errors.at(-1)).toBe("household-utility-u-3: kept: the runtime cannot remove a VM on a condition, and Household never removes one by name alone");
});

test("a VM removed outside Household: its disk named for this instance goes, so a bot put back under the name starts on a fresh one", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const chair = idOf(runtime, "household.work.chair");
  runtime.containers.delete("household.work.chair"); // gone by other means; its disk is left
  expect(runtime.disks.has("household.work.chair.me.docker")).toBe(true);
  runtime.calls = [];
  expect(await plane.deleteVm({ ...vm("work", "chair"), vm: chair, phase: "asked" }, () => { throw new Error("nothing is to be marked"); })).toEqual({ done: true, vm: "absent", disk: "deleted" });
  expect(runtime.disks.has("household.work.chair.me.docker")).toBe(false);
  // Put back: a new VM, and its disk made anew (the old one is gone, so nothing of it is mounted).
  await plane.reconcile({ wanted: pets });
  expect(runtime.calls).toEqual(["rm disk household.work.chair.me.docker", "run household.work.chair"]);
  expect(runtime.disks.has("household.work.chair.me.docker")).toBe(true);
  expect(idOf(runtime, "household.work.chair")).not.toBe(chair);
});

test("a VM made again while its storage was read gives no figures rather than its successor's", async () => {
  const runtime = new FakeRuntime();
  let folder = "1:1:1";
  const plane = new PetPlane(Object.assign(runtime, {
    machine: async (name: string) => ({ name, state: "running", labels: { "household.owner": "me", "household.placement": "bot@l1", "household.launch": "l1" } }),
    vmFolderId: async () => folder,
    diskUse: async () => { folder = "1:9:9"; return { system: { bytes: 1, size: 4 }, docker: null }; },
  }), "/state/tls/ca.crt", "me", 60_000, TRANSPORT);
  const [state] = await plane.monitoringStates([pets[0]!]);
  expect(state!.vm).toBe("1:1:1");
  expect(await plane.vmStorage(state!)).toBeNull();
  // Read again, the same VM throughout: its figures.
  Object.assign(runtime, { diskUse: async () => ({ system: { bytes: 1, size: 4 }, docker: null }) });
  expect(await plane.vmStorage((await plane.monitoringStates([pets[0]!]))[0]!)).toEqual({ system: { bytes: 1, size: 4 }, docker: null, homeTag: null });
});

test("a disabled bot's VM lookup that fails is tried again on later ticks, ever less often", async () => {
  const runtime = new FakeRuntime();
  let reads = 0, failing = true;
  const plane = new PetPlane(Object.assign(runtime, {
    machine: async (name: string) => { reads++; if (failing) throw new Error("msb busy"); return { name, state: "stopped", labels: { "household.owner": "me", "household.placement": "bot@l1", "household.launch": "l1" } }; },
    vmFolderId: async () => "1:1:1",
  }), "/state/tls/ca.crt", "me", 60_000, TRANSPORT);
  const disabled = [{ ...pets[0]!, enabled: false }];
  const ticks: number[] = [];
  for (let tick = 1; tick <= 12; tick++) { const before = reads; await plane.monitoringStates(disabled); if (reads > before) ticks.push(tick); }
  expect(ticks).toEqual([1, 3, 7]); // waits 1, then 3 calls between tries
  failing = false;
  for (let tick = 13; tick <= 16; tick++) await plane.monitoringStates(disabled);
  const [state] = await plane.monitoringStates(disabled);
  expect(state).toMatchObject({ disk: "household.work.sibling.docker", vm: "1:1:1" }); // found on the next try, kept since
  expect(reads).toBe(4);
});

test("what a bot runs on is told once a launch of it took effect (made, adopted as it runs); never for one put off, failed, or no longer to run", async () => {
  const { runtime, plane } = setup();
  const launched: string[] = [];
  const watch = (each: PetPlane) => { each.onLaunched((pet) => void launched.push(`${pet.pet} ${pet.model}`)); };
  watch(plane);
  await plane.reconcile({ wanted: pets });
  expect(launched).toEqual(["sibling small", "chair small"]);
  // A daemon started again adopts them as they run: what they run on is known again.
  launched.length = 0;
  const fresh = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT);
  watch(fresh);
  await fresh.reconcile({ wanted: pets });
  expect(launched).toEqual(["sibling small", "chair small"]);
  // A relaunch put off (mid-turn) changes nothing yet.
  launched.length = 0;
  fresh.onRelaunchGate(() => false);
  expect((await fresh.reconcile({ wanted: [pets[0]!, { ...pets[1]!, model: "big" }] })).deferred).toHaveLength(1);
  expect(launched.filter((each) => each.startsWith("chair"))).toEqual([]);
  // A launch that fails records nothing.
  const cousin: PlacedPet = { ...pets[0]!, pet: "cousin", model: "big" };
  const run = runtime.runContainer.bind(runtime);
  runtime.runContainer = async () => { throw new Error("launch failed"); };
  await expect(fresh.reconcile({ wanted: [...pets, cousin] })).rejects.toThrow("launch failed");
  expect(launched.filter((each) => each.startsWith("cousin"))).toEqual([]);
  // One no longer to run when its turn to launch comes (what is placed shrank meanwhile) is left as it is.
  runtime.runContainer = run;
  fresh.onLaunchGate((_house, pet) => pet !== "cousin");
  runtime.calls = [];
  await fresh.reconcile({ wanted: [...pets, cousin] });
  expect([launched.filter((each) => each.startsWith("cousin")), runtime.calls.filter((call) => call.includes("cousin"))]).toEqual([[], []]);
  fresh.onLaunchGate(() => true);
  await fresh.reconcile({ wanted: [...pets, cousin] });
  expect(launched.filter((each) => each.startsWith("cousin"))).toEqual(["cousin big"]);
});

test("whether a pet is still to run is asked again right before its launch, after every await of its preparation", async () => {
  const { runtime, plane } = setup();
  let allowed = true;
  plane.onLaunchGate(() => allowed);
  // Its placement lapses while its image is prepared.
  const prepare = runtime.prepareImage.bind(runtime);
  runtime.prepareImage = async (tag) => { allowed = false; return prepare(tag); };
  const result = await plane.reconcile({ wanted: [pets[0]!] });
  expect([result.started, runtime.calls.filter((call) => call.startsWith("run") || call.startsWith("start"))]).toEqual([[], []]);
});

test("a launch that lapses inside the runtime (its setup's last step) starts no agent: it is skipped, its moved instructions still said", async () => {
  const { runtime } = setup();
  const homes = tempDir();
  const instructions = new PetInstructions(homes);
  await instructions.read("household.work.sibling.home" as HomeVolume, ".claude/CLAUDE.md"); // as an earlier Household linked it
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT, undefined, instructions);
  const moved: string[] = [];
  plane.onInstructionsMoved((_house, _pet, path) => { moved.push(path); });
  let allowed = true;
  plane.onLaunchGate(() => allowed);
  // Its bot loses its access as its setup ends (a network republished then).
  runtime.duringSetup = () => { allowed = false; };
  const result = await plane.reconcile({ wanted: [{ ...pets[0]!, agent: { ...agent, workspaceInstructionsFile: "CLAUDE.md" } }] });
  expect([result.started, runtime.containers.get("household.work.sibling")!.state, moved]).toEqual([[], "stopped", ["work/CLAUDE.md"]]);
});

test("a recreate no longer to run is skipped before anything of its old VM goes", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const vm = runtime.containers.get("household.work.sibling")!;
  // Another identity: a recreation. Its placement lapses while it is prepared.
  vm.labels["household.identity"] = "someone-elses";
  // A daemon started again (its image built anew): its placement lapses while that image is prepared.
  const fresh = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, TRANSPORT);
  let allowed = true;
  fresh.onLaunchGate((_house, pet) => pet !== "sibling" || allowed);
  const prepare = runtime.prepareImage.bind(runtime);
  runtime.prepareImage = async (tag) => { allowed = false; return prepare(tag); };
  runtime.calls = [];
  await fresh.reconcile({ wanted: pets });
  expect([runtime.containers.get("household.work.sibling"), vm.state, runtime.calls.filter((call) => call.endsWith("household.work.sibling"))]).toEqual([vm, "running", []]);
});

test("a recreate whose placement lapses while its old VM's services close keeps the old VM: its removal asks at its dispatch", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  const vm = runtime.containers.get("household.work.sibling")!;
  vm.labels["household.identity"] = "someone-elses"; // another identity: a recreation
  let allowed = true;
  plane.onLaunchGate((_house, pet) => pet !== "sibling" || allowed);
  plane.onBeforeStop(async (_house, pet) => { if (pet === "sibling") allowed = false; });
  runtime.calls = [];
  await plane.reconcile({ wanted: pets });
  expect([runtime.containers.get("household.work.sibling"), vm.state, runtime.calls.filter((call) => call.endsWith("household.work.sibling"))]).toEqual([vm, "running", []]);
});

test("a VM a backup holds: no lifecycle call is made for it (N6), a reconcile leaves it, its disable waits, a kept stop leaves it, an owner's restart refuses", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  let held = true;
  plane.onBackupHeld((vm) => held && vm === "household.work.sibling");
  runtime.calls = [];
  // Disabled while held: neither stopped nor reset now; the reload after the copy does it.
  await plane.reconcile({ wanted: [{ ...pets[0]!, enabled: false }, pets[1]!] });
  expect(runtime.calls.filter((call) => call.includes("household.work.sibling"))).toEqual([]);
  expect(await plane.stopKept("work", "sibling")).toBe(false);
  await expect(plane.restart(pets[0]!)).rejects.toThrow("its home is being backed up; try again in a moment");
  // A path with no gate of its own: its lifecycle call is refused before it is made.
  plane.onLaunchGate(() => true);
  runtime.containers.get("household.work.sibling")!.state = "stopped";
  const before = runtime.calls.length;
  await plane.reconcile({ wanted: pets }).catch(() => {});
  expect(runtime.calls.slice(before).filter((call) => call.startsWith("start household.work.sibling") || call.startsWith("run household.work.sibling"))).toEqual([]);
  held = false;
  await plane.reconcile({ wanted: pets });
  expect(runtime.containers.get("household.work.sibling")!.state).toBe("running");
});

test("a readiness check of a bot frozen for a backup draws no verdict, at once: not judged (no 60 s spin)", async () => {
  const { runtime, plane } = setup(60_000);
  await plane.reconcile({ wanted: [pets[0]!] });
  let held = true;
  plane.onBackupHeld((vm) => held && vm === "household.work.sibling");
  const started = Date.now();
  expect(await plane.awaitReady([pets[0]!])).toEqual([{ house: "work", pet: "sibling", ready: false, notJudged: true }]);
  // Frozen while it is asked (an exec across the freeze): the same.
  held = false;
  const exec = runtime.exec.bind(runtime);
  runtime.exec = async (...args) => ({ ...(await exec(...args)), ok: false, output: "", frozen: true as const });
  expect(await plane.awaitReady([pets[0]!])).toEqual([{ house: "work", pet: "sibling", ready: false, notJudged: true }]);
  expect(Date.now() - started).toBeLessThan(5_000);
});

test("a readiness check that ran across a whole freeze and thaw is asked again, never dropped (its hold is over)", async () => {
  const { runtime, plane } = setup(60_000);
  await plane.reconcile({ wanted: [pets[0]!] });
  plane.onBackupHeld(() => false); // the hold is over by the time the check returns
  const exec = runtime.exec.bind(runtime);
  let first = true;
  runtime.exec = async (...args) => {
    if (first) { first = false; return { ok: false, output: "", frozen: true as const }; }
    return exec(...args);
  };
  expect(await plane.awaitReady([pets[0]!])).toEqual([{ house: "work", pet: "sibling", ready: true }]);
});

test("startExited starts the harness of that VM alone, and only while it runs with its harness gone", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: pets });
  runtime.calls = [];
  // Running, stopped, paused, missing: nothing to start, nothing touched.
  for (const state of ["running", "stopped", "paused"]) {
    runtime.containers.get("household.work.sibling")!.state = state;
    expect(await plane.startExited(pets[0]!)).toBe(false);
  }
  expect(await plane.startExited({ ...pets[0]!, pet: "nobody" })).toBe(false);
  expect(runtime.calls.filter((call) => !call.startsWith("build"))).toEqual([]);
  // Exited: that one started in its VM (no stop, no new VM), the other left as it is.
  runtime.containers.get("household.work.sibling")!.state = "exited";
  runtime.containers.get("household.work.chair")!.state = "exited";
  expect(await plane.startExited(pets[0]!)).toBe(true);
  expect(runtime.calls.filter((call) => !call.startsWith("build") && !call.startsWith("label"))).toEqual(["start household.work.sibling"]);
  expect(runtime.containers.get("household.work.chair")!.state).toBe("exited");
});

test("a VM names what its agent's own commands must get (its secrets' placeholders, the tool paths), apart from its launch: a secret saved restarts nothing", async () => {
  const { runtime, plane } = setup();
  await plane.reconcile({ wanted: [pets[0]!] });
  const before = runtime.specs.at(-1)!;
  expect(before.env!.HOUSEHOLD_COMMAND_ENV).toBe("PLAYWRIGHT_BROWSERS_PATH,RUSTUP_HOME");
  const secret = { name: "maps", hosts: [{ host: "maps.example.com", port: 443 }], header: "x-api-key", env: "MAPS_KEY", placeholder: "household-secret-maps" };
  const withSecret = { ...pets[0]!, pet: "desk", secrets: [secret] } as PlacedPet;
  await plane.reconcile({ wanted: [pets[0]!, withSecret] });
  const after = runtime.specs.at(-1)!;
  expect(after.env!.HOUSEHOLD_COMMAND_ENV).toBe("MAPS_KEY,PLAYWRIGHT_BROWSERS_PATH,RUSTUP_HOME");
  expect(after.env!.MAPS_KEY).toBe("household-secret-maps"); // a placeholder, never a value
  // Its launch is what it would be without the secret: the list naming it is outside it, as the secret is.
  runtime.calls = [];
  await plane.reconcile({ wanted: [pets[0]!, { ...withSecret, secrets: [] }] });
  expect(runtime.calls.filter((call) => /^(stop|start|launch|run) /.test(call))).toEqual([]);
});
