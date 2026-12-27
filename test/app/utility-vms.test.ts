import { expect, test } from "bun:test";
import type { SourceUtility } from "../../src/core/credential-source";
import type { AgentSubject } from "../../src/core/egress";
import type { SubjectSpec } from "../../src/app/gateway";
import type { UtilityImage } from "../../src/app/harness-images";
import { PetPlane } from "../../src/app/pet-plane";
import { QueueJobs } from "../../src/app/queue-jobs";
import { INSIDE_RELOAD_WORDS, UTILITY_LIFETIME_MS, UTILITY_PER_SOURCE, UtilityVms, type BootedUtility, type UtilityAsk, type UtilityPhase, type UtilityVmsDeps } from "../../src/app/utility-vms";
import { FakeRuntime } from "./fake-runtime";
import { waitFor } from "../helpers";

/*
 * Core's utility VMs (p6-design.md §4.4, D9), every rule of them alone, on fakes: the image the caller resolves from the
 * lock, the subject under `household-auth` reaching the declared hosts exactly (tunnelled, never intercepted), two per
 * source and a third queued, a lifetime from the boot, none from inside a reload, whoever asked asked again after each
 * await, and a close that never waits on the queue.
 */

const UTILITY: SourceUtility = { image: "fixture-harness", home: "/home/agent", env: { FIXTURE_QUIET: "1" } };
const HOSTS = [{ host: "login.fixture-provider.com", port: 443 }, { host: "api.fixture-provider.com", port: 443 }];

/** A controlled clock's timers: what was set, for how long, fired by hand. */
function manualTimers() {
  const set: { fn: () => void; ms: number; cleared: boolean }[] = [];
  return {
    set,
    timers: {
      set: (fn: () => void, ms: number) => { const timer = { fn, ms, cleared: false }; set.push(timer); return timer; },
      clear: (handle: unknown) => { (handle as { cleared: boolean }).cleared = true; },
    },
  };
}

interface Rig {
  vms: UtilityVms;
  jobs: QueueJobs;
  subjects: Map<string, SubjectSpec & { subject: AgentSubject }>;
  booted: { pet: string; env: Readonly<Record<string, string>>; options: Parameters<UtilityVmsDeps["boot"]>[3]; image: UtilityImage; closed: boolean }[];
  removed: string[];
  networks: number;
  timers: ReturnType<typeof manualTimers>;
  /** Each boot waits for this, when set. */
  gate?: Promise<void>;
  /** The network job, replaceable. */
  network: () => Promise<void>;
  images: string[];
  /** How many boots were asked for (an image fetched, a VM started). */
  boots: number;
}

function rig(overrides: Partial<UtilityVmsDeps> = {}): Rig {
  const timers = manualTimers();
  const r: Rig = { vms: undefined!, jobs: new QueueJobs(), subjects: new Map(), booted: [], removed: [], networks: 0, timers, network: async () => {}, images: [], boots: 0 };
  r.vms = new UtilityVms({
    jobs: r.jobs,
    image: (utility) => { r.images.push(utility.image); return { name: utility.image, home: utility.home }; },
    subjects: r.subjects,
    network: () => { r.networks++; return r.network(); },
    boot: async (image, identity, env, options) => {
      r.boots++;
      if (r.gate) await r.gate;
      if (options.still && !options.still()) throw new Error("no longer wanted");
      const entry = { pet: identity.pet, env, options, image, closed: false };
      r.booted.push(entry);
      return { exec: async () => ({ ok: true, output: "done" }), close: async () => { entry.closed = true; } } satisfies BootedUtility;
    },
    remove: async (pet) => { r.removed.push(pet); },
    timers: timers.timers,
    ...overrides,
  });
  return r;
}

const ask = (extra: Partial<UtilityAsk> = {}): UtilityAsk => ({ source: "fixture-signin", service: "Fixture", utility: UTILITY, hosts: HOSTS, purpose: "renew", ...extra });

test("its subject is its own under household-auth, as a utility, reaching the declared hosts exactly, tunnelled and never intercepted; its image is the one the caller resolves (the lock's)", async () => {
  const r = rig();
  const vm = await r.vms.open(ask());
  const [pet, spec] = [...r.subjects][0]!;
  expect(pet).toMatch(/^u-[0-9a-f]{10}$/);
  expect(spec).toEqual({ subject: { kind: "agent", house: "household-auth", pet, role: "utility" }, policy: { kind: "allowlist", allow: HOSTS }, intercept: [] });
  expect(r.booted[0]!.pet).toBe(pet);
  expect(r.booted[0]!.image).toEqual({ name: "fixture-harness", home: "/home/agent" });
  expect(r.images).toEqual(["fixture-harness"]);
  // Published before it boots: one reload for its subject.
  expect(r.networks).toBe(1);
  await vm.close();
  // Its subject leaves with a reload of its own.
  expect(r.subjects.size).toBe(0);
  expect(r.networks).toBe(2);
});

test("an env a source may not give is refused before anything is queued, published or booted", async () => {
  const refused: Record<string, string>[] = [{ HTTPS_PROXY: "http://elsewhere" }, { HOME: "/root" }, { HOUSEHOLD_UTILITY: "x" }, { FIXTURE_API_KEY: "sk-1" }, { FIXTURE_BASE_URL: "https://elsewhere" }];
  for (const env of refused) {
    const r = rig();
    await expect(r.vms.open(ask({ utility: { ...UTILITY, env } }))).rejects.toThrow(/sign-in VM's env names/);
    expect([r.booted.length, r.subjects.size, r.networks]).toEqual([0, 0, 0]);
  }
  const r = rig();
  await expect(r.vms.open(ask({ utility: { ...UTILITY, home: "relative" } }))).rejects.toThrow("its sign-in VM's home is an absolute path");
  expect(r.booted.length).toBe(0);
});

test("two per source at once, a third and fourth queued in turn (told queued), all four booted in the end; another source's are not held up", async () => {
  const r = rig();
  const phases: UtilityPhase[][] = [[], [], [], []];
  const asked = [0, 1, 2, 3].map((i) => r.vms.open(ask({ progress: (phase) => phases[i]!.push(phase) })));
  await waitFor(() => r.booted.length === 2);
  expect(UTILITY_PER_SOURCE).toBe(2);
  expect(r.vms.load("fixture-signin")).toEqual({ held: 2, waiting: 2 });
  expect(phases.map((each) => each.includes("queued"))).toEqual([false, false, true, true]);
  // Another source boots at once.
  const other = await r.vms.open(ask({ source: "other-signin" }));
  expect(r.booted.length).toBe(3);
  const [first, second] = await Promise.all([asked[0]!, asked[1]!]);
  // One closed: the first waiting takes its place (first come, first served); then the next.
  await first.close();
  const third = await asked[2]!;
  expect(r.booted.length).toBe(4);
  expect(r.vms.load("fixture-signin")).toEqual({ held: 2, waiting: 1 });
  await second.close();
  const fourth = await asked[3]!;
  expect(r.booted.length).toBe(5);
  for (const vm of [third, fourth, other]) await vm.close();
  expect(r.vms.load("fixture-signin")).toEqual({ held: 0, waiting: 0 });
  expect(r.subjects.size).toBe(0);
});

test("its lifetime counts from its boot, never from a slow image: past it the VM is closed, its exec (running or new) resolves ok: false, its place and subject let go", async () => {
  const r = rig();
  let release!: () => void;
  r.gate = new Promise<void>((resolve) => { release = resolve; });
  const opening = r.vms.open(ask({ purpose: "renew" }));
  await Bun.sleep(20);
  // Still getting its image: no lifetime yet.
  expect(r.timers.set.length).toBe(0);
  release();
  const vm = await opening;
  expect(r.timers.set.map(({ ms }) => ms)).toEqual([UTILITY_LIFETIME_MS.renew]);
  expect(UTILITY_LIFETIME_MS).toEqual({ signin: 20 * 60_000, renew: 5 * 60_000 });
  const booted = r.booted[0]!;
  // One whose exec hangs when its time comes.
  const hang = new Promise<{ ok: boolean; output: string }>(() => {});
  const slowRig = rig({ boot: async (image, identity, env, options) => { r.booted.push({ pet: identity.pet, env, options, image, closed: false }); return { exec: () => hang, close: async () => { r.booted.at(-1)!.closed = true; } }; } });
  const slow = await slowRig.vms.open(ask({ purpose: "signin" }));
  expect(slowRig.timers.set.map(({ ms }) => ms)).toEqual([UTILITY_LIFETIME_MS.signin]);
  const running = slow.exec(["sleep", "infinity"]);
  slowRig.timers.set[0]!.fn();
  expect(await running).toEqual({ ok: false, output: "" });
  expect(await slow.exec(["true"])).toEqual({ ok: false, output: "" });
  expect([slowRig.subjects.size, slowRig.vms.load("fixture-signin").held]).toEqual([0, 0]);
  // The first one's time comes too: closed, its place free.
  r.timers.set[0]!.fn();
  await waitFor(() => booted.closed);
  expect(await vm.exec(["true"])).toEqual({ ok: false, output: "" });
  expect(r.vms.load("fixture-signin").held).toBe(0);
  // Closing it again, or closing one whose time came, changes nothing and clears its timer.
  await vm.close();
  const third = await r.vms.open(ask());
  await third.close();
  expect(r.timers.set.at(-1)!.cleared).toBe(true);
});

test("refused at once from inside a reload's job (no place taken, nothing published or booted); from a timer that job armed, once it has finished, it boots", async () => {
  const r = rig();
  let refused: unknown;
  let armed: Promise<unknown> | undefined;
  await r.jobs.run(async () => {
    refused = await r.vms.open(ask()).catch((error: unknown) => error);
    // What the first look schedules carries the job's record: it starts once the job is over.
    armed = new Promise((resolve) => { setTimeout(() => resolve(r.vms.open(ask()).catch((error: unknown) => error)), 50); });
    expect(r.booted.length).toBe(0);
  });
  expect((refused as Error).message).toBe(INSIDE_RELOAD_WORDS);
  expect(INSIDE_RELOAD_WORDS).toBe("a sign-in VM can't start inside a reload; schedule it after");
  const vm = await armed!;
  expect(vm).not.toBeInstanceOf(Error);
  expect(r.booted.length).toBe(1);
  // While the job runs past the timer: refused then too.
  const r2 = rig();
  let late: unknown;
  await r2.jobs.run(async () => {
    const timer = new Promise((resolve) => { setTimeout(() => resolve(r2.vms.open(ask()).catch((error: unknown) => error)), 10); });
    late = await timer;
  });
  expect((late as Error).message).toBe(INSIDE_RELOAD_WORDS);
  expect([r2.booted.length, r2.subjects.size, r2.networks, r2.vms.load("fixture-signin").held]).toEqual([0, 0, 0, 0]);
});

test("whoever asked is asked again after each await: gone during the network, during the image, or during the boot, the VM is never handed out, what was booted is closed and its place let go", async () => {
  const gone = "Fixture sign-in was turned off; start again once it is on";
  // Gone before it starts.
  {
    const r = rig();
    await expect(r.vms.open(ask({ alive: () => false, gone }))).rejects.toThrow(gone);
    expect([r.booted.length, r.subjects.size, r.networks]).toEqual([0, 0, 0]);
  }
  // During its network's reload.
  {
    let alive = true;
    const r = rig();
    r.network = async () => { alive = false; };
    await expect(r.vms.open(ask({ alive: () => alive, gone }))).rejects.toThrow(gone);
    expect(r.booted.length).toBe(0);
    // Not even its image is fetched: no boot is asked for, so no VM name to clean up.
    expect(r.boots).toBe(0);
    expect(r.removed).toEqual([]);
    expect([r.subjects.size, r.vms.load("fixture-signin").held]).toEqual([0, 0]);
  }
  // During the image: nothing boots (runUtility's `still`), the name it would have had is cleaned up.
  {
    let alive = true;
    const r = rig();
    let release!: () => void;
    r.gate = new Promise<void>((resolve) => { release = resolve; });
    const opening = r.vms.open(ask({ alive: () => alive, gone }));
    await Bun.sleep(10);
    alive = false;
    release();
    await expect(opening).rejects.toThrow(gone);
    expect(r.booted.length).toBe(0);
    expect(r.removed.length).toBe(1);
    expect([r.subjects.size, r.vms.load("fixture-signin").held]).toEqual([0, 0]);
  }
  // During the boot itself: booted, then closed, never handed out.
  {
    let alive = true;
    const r = rig({ boot: async (image, identity, env, options) => { const entry = { pet: identity.pet, env, options, image, closed: false }; r.booted.push(entry); alive = false; return { exec: async () => ({ ok: true, output: "" }), close: async () => { entry.closed = true; } }; } });
    await expect(r.vms.open(ask({ alive: () => alive, gone }))).rejects.toThrow(gone);
    expect(r.booted.map(({ closed }) => closed)).toEqual([true]);
    expect([r.subjects.size, r.vms.load("fixture-signin").held]).toEqual([0, 0]);
  }
  // Gone while queued: refused as it gets its place, which passes on.
  {
    let alive = true;
    const r = rig();
    const held = [await r.vms.open(ask()), await r.vms.open(ask())];
    const waiting = r.vms.open(ask({ alive: () => alive, gone }));
    const next = r.vms.open(ask());
    alive = false;
    await held[0]!.close();
    await expect(waiting).rejects.toThrow(gone);
    const vm = await next;
    expect(r.booted.length).toBe(3);
    await vm.close();
    await held[1]!.close();
  }
});

test("a boot that fails removes only its own VM (by its name, on this instance's label) and lets its place and subject go", async () => {
  const r = rig({ boot: async () => { throw new Error("msb run failed"); } });
  await expect(r.vms.open(ask())).rejects.toThrow("msb run failed");
  expect(r.removed).toEqual([expect.stringMatching(/^u-/)]);
  expect([r.subjects.size, r.vms.load("fixture-signin").held]).toEqual([0, 0]);
});

test("closing one never waits on the reload queue: the VM is removed and its place free at once, its subject's reload only scheduled", async () => {
  const r = rig();
  const vm = await r.vms.open(ask());
  // From now on the queue is stuck (a long reload): a close must not wait for it.
  r.network = () => new Promise<void>(() => {});
  const closed = await Promise.race([vm.close().then(() => "closed"), Bun.sleep(200).then(() => "waiting")]);
  expect(closed).toBe("closed");
  expect(r.booted[0]!.closed).toBe(true);
  expect(r.subjects.size).toBe(0);
  expect(r.vms.load("fixture-signin").held).toBe(0);
  // The reload that drops its subject was asked for.
  expect(r.networks).toBe(2);
  // A close called from inside a job is no different (it would deadlock if it waited for one).
  const s = rig();
  const other = await s.vms.open(ask());
  s.network = () => new Promise<void>(() => {});
  await s.jobs.run(async () => { await other.close(); });
  expect(s.booted[0]!.closed).toBe(true);
});

test("the VM PetPlane boots for it: its source's env with core's after it, the proxy its own token's, no home, mount, relay token or guest services, one CPU and 1 GiB, this instance's utility label; still false once the image is ready boots nothing", async () => {
  const runtime = new FakeRuntime();
  runtime.output = () => "READY";
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, { host: "host.microsandbox.internal", proxyPort: 3128, relayPort: 8080, tokenFor: ({ pet }: { pet: string }) => `token-${pet}` });
  const vm = await plane.runUtility({ name: "fixture-harness", home: "/home/agent" }, { house: "household-auth", pet: "u-1" }, { FIXTURE_QUIET: "1" }, { utility: "renew", lasting: true });
  const spec = runtime.specs.find((each) => each.name === "household-utility-u-1")!;
  expect(spec.image).toBe("household-agent-fixture-harness");
  const proxy = "http://household:token-u-1@host.microsandbox.internal:3128";
  expect(spec.env).toEqual({ FIXTURE_QUIET: "1", HOME: "/home/agent", HTTPS_PROXY: proxy, https_proxy: proxy, NO_PROXY: "host.microsandbox.internal", no_proxy: "host.microsandbox.internal", HOUSEHOLD_UTILITY: "renew" });
  expect(spec.mounts).toBeUndefined();
  expect(spec.noGuestServices).toBe(true);
  expect(spec.cpus).toBe(1);
  expect(spec.limits?.memory).toBe("1024M");
  expect(spec.labels).toEqual({ "household.utility": "me" });
  // A source's env can replace none of core's: core's come after it.
  await plane.runUtility({ name: "fixture-harness", home: "/home/agent" }, { house: "household-auth", pet: "u-2" }, { HOME: "/root", HTTPS_PROXY: "http://elsewhere", HOUSEHOLD_UTILITY: "x" }, { utility: "signin" });
  expect(runtime.specs.find((each) => each.name === "household-utility-u-2")!.env).toMatchObject({ HOME: "/home/agent", HTTPS_PROXY: proxy.replace("u-1", "u-2"), HOUSEHOLD_UTILITY: "signin" });
  // Its renewal's commands are lasting (a stop's cancel spares them).
  await vm.exec(["true"]);
  expect(runtime.lastingExecs.length).toBe(1);
  // Not wanted once its image is ready: nothing runs.
  await expect(plane.runUtility({ name: "fixture-harness", home: "/home/agent" }, { house: "household-auth", pet: "u-3" }, {}, { utility: "renew", still: () => false })).rejects.toThrow("no longer wanted");
  expect(runtime.specs.some((each) => each.name === "household-utility-u-3")).toBe(false);
});
