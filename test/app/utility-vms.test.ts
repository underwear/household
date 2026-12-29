import { expect, test } from "bun:test";
import type { SourceUtility } from "../../src/core/credential-source";
import type { AgentSubject } from "../../src/core/egress";
import type { SubjectSpec } from "../../src/app/gateway";
import type { UtilityImage } from "../../src/app/harness-images";
import { PetPlane } from "../../src/app/pet-plane";
import { QueueJobs } from "../../src/app/queue-jobs";
import { INSIDE_RELOAD_WORDS, STOPPING_WORDS, UTILITY_LIFETIME_MS, UTILITY_OUTPUT_MAX, UTILITY_PER_SOURCE, UtilityVms, type BootedUtility, type UtilityAsk, type UtilityPhase, type UtilityVmsDeps } from "../../src/app/utility-vms";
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
  /** How many more removals fail (the runtime can't confirm). */
  failRemoval: number;
}

function rig(overrides: Partial<UtilityVmsDeps> = {}): Rig {
  const timers = manualTimers();
  const r: Rig = { vms: undefined!, jobs: new QueueJobs(), subjects: new Map(), booted: [], removed: [], networks: 0, timers, network: async () => {}, images: [], boots: 0, failRemoval: 0 };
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
      return { exec: async () => ({ ok: true, output: "done" }) } satisfies BootedUtility;
    },
    // Confirmed gone unless a test makes it fail (`failRemoval`: how many more attempts throw).
    remove: async (pet) => {
      r.removed.push(pet);
      if (r.failRemoval > 0) { r.failRemoval--; throw new Error("msb rm failed"); }
      for (const entry of r.booted) if (entry.pet === pet) entry.closed = true;
      return true;
    },
    timers: timers.timers,
    ...overrides,
  });
  return r;
}

const ask = (extra: Partial<UtilityAsk> = {}): UtilityAsk => ({ source: "fixture-signin", service: "Fixture", utility: UTILITY, hosts: HOSTS, purpose: "renew", ...extra });

test("its subject is its own under household-auth, as a utility, reaching the declared hosts exactly and only at public addresses, tunnelled and never intercepted; its image is the one the caller resolves (the lock's)", async () => {
  const r = rig();
  const vm = await r.vms.open(ask());
  const [pet, spec] = [...r.subjects][0]!;
  expect(pet).toMatch(/^u-[0-9a-f]{10}$/);
  expect(spec).toEqual({ subject: { kind: "agent", house: "household-auth", pet, role: "utility" }, policy: { kind: "allowlist", allow: HOSTS.map((host) => ({ ...host, reach: "public" })) }, intercept: [] });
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
  const slowRig = rig({ boot: async (image, identity, env, options) => { r.booted.push({ pet: identity.pet, env, options, image, closed: false }); return { exec: () => hang }; } });
  const slow = await slowRig.vms.open(ask({ purpose: "signin" }));
  expect(slowRig.timers.set.map(({ ms }) => ms)).toEqual([UTILITY_LIFETIME_MS.signin]);
  const running = slow.exec(["sleep", "infinity"]);
  slowRig.timers.set[0]!.fn();
  expect(await running).toEqual({ ok: false, output: "" });
  // Closed: nothing is spawned any more (`unrun`).
  expect(await slow.exec(["true"])).toEqual({ ok: false, output: "", unrun: true });
  expect([slowRig.subjects.size, slowRig.vms.load("fixture-signin").held]).toEqual([0, 0]);
  // The first one's time comes too: closed, its place free.
  r.timers.set[0]!.fn();
  await waitFor(() => booted.closed);
  expect(await vm.exec(["true"])).toEqual({ ok: false, output: "", unrun: true });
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
    const r = rig({ boot: async (image, identity, env, options) => { const entry = { pet: identity.pet, env, options, image, closed: false }; r.booted.push(entry); alive = false; return { exec: async () => ({ ok: true, output: "" }) }; } });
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

/** The VMs of `r` booted and not removed: what really runs. */
const runningVms = (r: Rig) => r.booted.filter(({ closed }) => !closed).length;

test("a removal the runtime can't confirm keeps its place: never more than two running, the retry on its own timer, and only one waiter advances once it is gone", async () => {
  const r = rig();
  const held = [await r.vms.open(ask()), await r.vms.open(ask())];
  const waiting = [r.vms.open(ask()), r.vms.open(ask())];
  await waitFor(() => r.vms.load("fixture-signin").waiting === 2);
  r.failRemoval = 1;
  await held[0]!.close();
  // Still running as far as anyone can tell: its place held, nobody advanced.
  expect(runningVms(r)).toBe(2);
  expect(r.vms.load("fixture-signin")).toEqual({ held: 2, waiting: 2 });
  expect(r.vms.unconfirmed()).toBe(1);
  expect(r.booted.length).toBe(2);
  // Its retry, on a timer of its own (the first wait), never through the queue.
  const retry = r.timers.set.find(({ ms }) => ms === 1_000)!;
  retry.fn();
  await waitFor(() => r.booted.length === 3, 2000);
  // Once gone, one waiter (the first) took its place; the other still waits; two run.
  expect(r.vms.unconfirmed()).toBe(0);
  expect(r.vms.load("fixture-signin")).toEqual({ held: 2, waiting: 1 });
  expect(runningVms(r)).toBe(2);
  await (await waiting[0]!).close();
  await (await waiting[1]!).close();
  await held[1]!.close();
});

test("a failed partial boot, and a caller gone after its boot, keep their place until the runtime confirms the VM gone", async () => {
  // The boot threw after the VM may have started; its removal fails once.
  const r = rig({ boot: async () => { throw new Error("msb run failed half way"); } });
  r.failRemoval = 1;
  await expect(r.vms.open(ask())).rejects.toThrow("msb run failed half way");
  expect([r.vms.load("fixture-signin").held, r.vms.unconfirmed()]).toEqual([1, 1]);
  r.timers.set.find(({ ms }) => ms === 1_000)!.fn();
  await waitFor(() => r.vms.load("fixture-signin").held === 0);
  expect(r.vms.unconfirmed()).toBe(0);
  // Gone after the boot: the same.
  let alive = true;
  const s = rig({ boot: async (image, identity, env, options) => { s.booted.push({ pet: identity.pet, env, options, image, closed: false }); alive = false; return { exec: async () => ({ ok: true, output: "" }) }; } });
  s.failRemoval = 2;
  await expect(s.vms.open(ask({ alive: () => alive, gone: "gone" }))).rejects.toThrow("gone");
  expect([s.vms.load("fixture-signin").held, runningVms(s)]).toEqual([1, 1]);
  // The waits double: 1 s, then 2 s.
  s.timers.set.find(({ ms }) => ms === 1_000)!.fn();
  await waitFor(() => s.timers.set.some(({ ms }) => ms === 2_000));
  expect(s.vms.load("fixture-signin").held).toBe(1);
  s.timers.set.find(({ ms }) => ms === 2_000)!.fn();
  await waitFor(() => s.vms.load("fixture-signin").held === 0);
  expect(runningVms(s)).toBe(0);
});

test("a queued listener that asks for another VM queues it behind its own: the first waiting takes the first place freed", async () => {
  const r = rig();
  const held = [await r.vms.open(ask()), await r.vms.open(ask())];
  const order: string[] = [];
  let d: Promise<unknown> | undefined;
  const c = r.vms.open(ask({ progress: (phase) => { if (phase === "queued" && !d) d = r.vms.open(ask()).then(() => order.push("d")); } })).then(() => order.push("c"));
  await waitFor(() => r.vms.load("fixture-signin").waiting === 2);
  await held[0]!.close();
  await c;
  expect(order).toEqual(["c"]);
  await held[1]!.close();
  await d;
  expect(order).toEqual(["c", "d"]);
});

test("refused when Household is still starting or a workspace is named household-auth: no place taken, nothing published or booted", async () => {
  for (const words of ["Household is still starting: try again in a moment", "a workspace is named 'household-auth', which Household keeps for its own sign-in VMs: rename it to sign in to Fixture"]) {
    const r = rig({ refused: () => words });
    await expect(r.vms.open(ask())).rejects.toThrow(words);
    expect([r.boots, r.subjects.size, r.networks, r.vms.load("fixture-signin").held]).toEqual([0, 0, 0, 0]);
  }
});

test("stop: no VM starts after it, those waiting for a place are refused, sign-in VMs closed and a renewal's kept for its exchange; nothing boots once the places free", async () => {
  const r = rig();
  const signins = [await r.vms.open(ask({ purpose: "signin" })), await r.vms.open(ask({ purpose: "signin" }))];
  const renewal = r.vms.open(ask({ purpose: "renew", lasting: true }));
  await waitFor(() => r.vms.load("fixture-signin").waiting === 1);
  const other = await r.vms.open(ask({ source: "other-signin", purpose: "renew", lasting: true }));
  const started = Date.now();
  await r.vms.stop();
  expect(Date.now() - started).toBeLessThan(500);
  // The queued renewal handed nothing in: refused, never booted.
  await expect(renewal).rejects.toThrow(STOPPING_WORDS);
  expect(r.booted.filter(({ options }) => options.utility === "renew").length).toBe(1);
  // The sign-ins closed; the other source's renewal (its exchange may be under way) kept for its owner to close.
  expect(r.booted.filter(({ options }) => options.utility === "signin").map(({ closed }) => closed)).toEqual([true, true]);
  expect(r.booted.find(({ options }) => options.utility === "renew")!.closed).toBe(false);
  expect(await other.exec(["true"])).toEqual({ ok: true, output: "done" });
  await other.close();
  // Nothing new.
  await expect(r.vms.open(ask())).rejects.toThrow(STOPPING_WORDS);
  await Bun.sleep(20);
  expect(r.booted.length).toBe(3);
  void signins;
});

test("the image cache takes progress listeners only while the image is being prepared: a ready image keeps none", async () => {
  const runtime = new FakeRuntime();
  runtime.output = () => "READY";
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, { host: "h", proxyPort: 1, relayPort: 2, tokenFor: () => "t" });
  for (let i = 0; i < 4; i++) await plane.runUtility({ name: "fixture-harness", home: "/home/agent" }, { house: "household-auth", pet: `u-${i}` }, {}, { utility: "renew", progress: () => {} });
  const images = (plane as unknown as { images: Map<string, { listeners: Set<unknown> }> }).images;
  expect(images.get("fixture-harness")!.listeners.size).toBe(0);
});

test("stop: a VM waiting for a place two renewals hold is refused at once (its wait cancelled, not left until a place frees); one booting when the stop comes is closed, never handed out", async () => {
  const r = rig();
  const renewals = [await r.vms.open(ask({ lasting: true })), await r.vms.open(ask({ lasting: true }))];
  const queued = r.vms.open(ask({ lasting: true }));
  await waitFor(() => r.vms.load("fixture-signin").waiting === 1);
  // Booting under another source while the stop comes.
  let release!: () => void;
  r.gate = new Promise<void>((resolve) => { release = resolve; });
  const booting = r.vms.open(ask({ source: "other-signin" }));
  await waitFor(() => r.boots === 3);
  await r.vms.stop();
  // Refused at once: both renewals still hold their places (kept for their exchanges).
  expect(await Promise.race([queued.then(() => "handed", (error: Error) => error.message), Bun.sleep(100).then(() => "waiting")])).toBe(STOPPING_WORDS);
  expect(r.vms.load("fixture-signin")).toEqual({ held: 2, waiting: 0 });
  release();
  await expect(booting).rejects.toThrow(STOPPING_WORDS);
  // Its image ready after the stop: nothing booted, the name it would have had cleaned up.
  expect(r.booted.length).toBe(2);
  expect(r.removed.length).toBe(1);
  for (const vm of renewals) await vm.close();
});

/** A rig whose removals wait for `release` (each one asked is counted). */
function heldRemovals(overrides: Partial<UtilityVmsDeps> = {}) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const asked: string[] = [];
  const r = rig({ ...overrides, remove: async (pet) => { asked.push(pet); await gate; for (const entry of r.booted) if (entry.pet === pet) entry.closed = true; return true; } });
  return { r, asked, release: () => release() };
}

test("a boot that failed (or is no longer wanted) is refused only once its first removal has ended: its caller holds whatever it holds until then", async () => {
  const { r, asked, release } = heldRemovals({ boot: async () => { throw new Error("msb run failed half way"); } });
  let settled = false;
  const opening = r.vms.open(ask()).catch((error: Error) => { settled = true; return error; });
  await waitFor(() => asked.length === 1);
  await Bun.sleep(50);
  expect(settled).toBe(false);
  release();
  expect(((await opening) as Error).message).toBe("msb run failed half way");
});

test("drain: VMs still handed out are closed, and every first removal under way is waited for (one a close started before it too), within its bound", async () => {
  // A removal a close started before the drain, with nothing handed out any more: waited for.
  {
    const { r, asked, release } = heldRemovals();
    const closedEarlier = await r.vms.open(ask({ lasting: true }));
    void closedEarlier.close();
    await waitFor(() => asked.length === 1);
    let drained: boolean | undefined;
    const draining = r.vms.drain().then((done) => { drained = done; });
    await Bun.sleep(50);
    expect(drained).toBeUndefined();
    release();
    await draining;
    expect(drained).toBe(true);
    expect(r.booted.map(({ closed }) => closed)).toEqual([true]);
  }
  // A VM still handed out (a renewal's the stop spared): closed by the drain, its removal waited for.
  {
    const { r, asked, release } = heldRemovals();
    await r.vms.open(ask({ lasting: true }));
    let drained: boolean | undefined;
    const draining = r.vms.drain().then((done) => { drained = done; });
    await waitFor(() => asked.length === 1);
    await Bun.sleep(50);
    expect(drained).toBeUndefined();
    release();
    await draining;
    expect(drained).toBe(true);
    expect(r.booted.map(({ closed }) => closed)).toEqual([true]);
  }
  // Its bound is the stop's one deadline: a removal that never ends is given up on there, said false, and a drain after
  // that gets no time of its own (it answers at once, arming nothing).
  let clock = 1_000_000;
  const stuck = rig({ remove: () => new Promise<boolean>(() => {}), now: () => clock });
  await stuck.vms.open(ask({ lasting: true }));
  await stuck.vms.stop(clock + 1000);
  const deadline = stuck.timers.set.find(({ ms }) => ms === 1000)!;
  const bounded = stuck.vms.drain();
  await Bun.sleep(20);
  clock += 1000;
  deadline.fn();
  expect(await bounded).toBe(false);
  const armed = stuck.timers.set.length;
  expect(await Promise.race([stuck.vms.drain(), Bun.sleep(50).then(() => "waited")])).toBe(false);
  expect(stuck.timers.set.length).toBe(armed);
});

test("a stop's one deadline: a slow first removal of a boot cut short is given up on there, its caller refused at once, and no later drain waits again", async () => {
  let clock = 1_000_000;
  let alive = true;
  const fresh = rig({ remove: () => new Promise<boolean>(() => {}), now: () => clock, boot: async (image, identity, env, options) => { options.still?.(); fresh.booted.push({ pet: identity.pet, env, options, image, closed: false }); alive = false; return { exec: async () => ({ ok: true, output: "" }) }; } });
  let refused: string | undefined;
  const opening = fresh.vms.open(ask({ alive: () => alive, gone: "gone" })).catch((error: Error) => { refused = error.message; });
  await waitFor(() => fresh.booted.length === 1);
  await fresh.vms.stop(clock + 5000);
  await Bun.sleep(20);
  // Its removal never ends: the caller waits for it until the deadline only.
  expect(refused).toBeUndefined();
  const drained = fresh.vms.drain();
  clock += 5000;
  fresh.timers.set.find(({ ms }) => ms === 5000)!.fn();
  await opening;
  expect(refused).toBe("gone");
  expect(await drained).toBe(false);
  expect(await fresh.vms.drain()).toBe(false);
});

test("a stop's drain waits for a boot that may have a VM (its image ready, not handed out yet), then for its removal; an image still downloading is not waited for", async () => {
  // Booting when the stop comes: its VM started, its boot not returned.
  {
    let release!: () => void;
    const started = new Promise<void>((resolve) => { release = resolve; });
    let boots = 0;
    const s = rig({ boot: async (image, identity, env, options) => { boots++; if (!options.still?.()) throw new Error("no longer wanted"); s.booted.push({ pet: identity.pet, env, options, image, closed: false }); await started; return { exec: async () => ({ ok: true, output: "" }) }; } });
    const opening = s.vms.open(ask({ lasting: true })).catch((error: Error) => error);
    await waitFor(() => s.booted.length === 1);
    await s.vms.stop();
    let drained: boolean | undefined;
    const draining = s.vms.drain().then((done) => { drained = done; });
    await Bun.sleep(50);
    expect(drained).toBeUndefined();
    release();
    await draining;
    expect(drained).toBe(true);
    // Never handed out: refused, its VM removed before the drain said done.
    expect(((await opening) as Error).message).toBe(STOPPING_WORDS);
    expect(s.removed).toEqual([s.booted[0]!.pet]);
    expect(boots).toBe(1);
  }
  // Its image still downloading (no `still` asked yet): the drain does not wait for it.
  {
    const s = rig();
    let release!: () => void;
    s.gate = new Promise<void>((resolve) => { release = resolve; });
    const opening = s.vms.open(ask()).catch((error: Error) => error);
    await waitFor(() => s.boots === 1);
    await s.vms.stop();
    expect(await Promise.race([s.vms.drain(), Bun.sleep(100).then(() => "waited")])).toBe(true);
    release();
    expect(((await opening) as Error).message).toBe(STOPPING_WORDS);
  }
});

test("a leased command (p6-design.md §4.7): PetPlane asks its lease again right before it is spawned (ended: nothing runs), and runs it on the lease's own signal", async () => {
  const runtime = new FakeRuntime();
  runtime.output = () => "READY";
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, { host: "h", proxyPort: 1, relayPort: 2, tokenFor: () => "t" });
  const vm = await plane.runUtility({ name: "fixture-harness", home: "/home/agent" }, { house: "household-auth", pet: "u-1" }, {}, { utility: "renew", lasting: true });
  const lease = new AbortController();
  expect(await vm.exec(["sh", "-c", "renew"], "token", 60_000, { still: () => true, signal: lease.signal })).toMatchObject({ ok: true });
  expect(runtime.leasedExecs).toEqual(["household-utility-u-1: sh -c renew < token"]);
  const before = runtime.execs.length;
  expect(await vm.exec(["sh", "-c", "renew"], "token", 60_000, { still: () => false, signal: lease.signal })).toMatchObject({ ok: false });
  expect(runtime.execs.length).toBe(before);
});

test("M7: every utility exec is bounded: its output capped (64 KiB unless its guard asks less, never more), its stdin refused past the cap; a refused or closed exec says unrun", async () => {
  const guards: ({ maxOutput?: number } | undefined)[] = [];
  const r = rig({ boot: async () => ({ exec: async (_command, _stdin, _timeout, guard) => { guards.push(guard); return { ok: true, output: "x" }; } }) });
  const vm = await r.vms.open(ask());
  await vm.exec(["true"]);
  await vm.exec(["cat", "x"], undefined, 1000, { maxOutput: 256 });
  await vm.exec(["cat", "x"], undefined, 1000, { maxOutput: 10_000_000 });
  expect(guards.map((guard) => guard?.maxOutput)).toEqual([UTILITY_OUTPUT_MAX, 256, UTILITY_OUTPUT_MAX]);
  expect(await vm.exec(["sh"], "x".repeat(UTILITY_OUTPUT_MAX + 1))).toEqual({ ok: false, output: "", unrun: true });
  expect(await vm.exec(["true"], undefined, 1000, { still: () => false })).toEqual({ ok: false, output: "", unrun: true });
  expect(guards).toHaveLength(3);
  await vm.close();
});

test("review M2 (GPT's repro): two sign-ins hold the places, a renewal waits; one cancelled while its image comes ends at once and lets its place go", async () => {
  const image = Promise.withResolvers<void>();
  const r = rig({ boot: async (_image, identity, _env, options) => {
    await image.promise; // the image's download
    if (options.still && !options.still()) throw new Error("no longer wanted");
    return { exec: async () => ({ ok: true, output: identity.pet }) };
  } });
  const signins = [new AbortController(), new AbortController()];
  const opening = signins.map((controller) => r.vms.open(ask({ source: "codex-chatgpt", purpose: "signin", signal: controller.signal })).then(() => "open", (error: Error) => error.message));
  await waitFor(() => r.vms.load("codex-chatgpt").held === 2);
  const renewal = r.vms.open(ask({ source: "codex-chatgpt", purpose: "renew" }));
  await waitFor(() => r.vms.load("codex-chatgpt").waiting === 1);
  signins[0]!.abort();
  // Ended at once (no VM could start: its `still` would now say no), its place passed on to the renewal.
  expect(await Promise.race([opening[0], Bun.sleep(500).then(() => "still pending")])).not.toBe("still pending");
  await waitFor(() => r.vms.load("codex-chatgpt").waiting === 0);
  image.resolve();
  const vm = await renewal;
  expect(await opening[1]).toBe("open");
  await vm.close();
});

test("review M2: a sign-in cancelled after its VM may have started ends at once, but its place is held until that VM's removal is confirmed", async () => {
  const booting = Promise.withResolvers<void>();
  const r = rig({ boot: async (_image, identity, _env, options) => {
    if (options.still && !options.still()) throw new Error("no longer wanted");
    await booting.promise; // runContainer under way: a VM of this name may exist
    return { exec: async () => ({ ok: true, output: identity.pet }) };
  } });
  const controller = new AbortController();
  const opening = r.vms.open(ask({ source: "codex-chatgpt", purpose: "signin", signal: controller.signal })).then(() => "open", (error: Error) => error.message);
  await waitFor(() => r.vms.load("codex-chatgpt").held === 1);
  await Bun.sleep(10);
  controller.abort();
  expect(await Promise.race([opening, Bun.sleep(500).then(() => "still pending")])).not.toBe("still pending");
  // Its place stays until the boot has returned and the VM's removal is confirmed.
  expect(r.vms.load("codex-chatgpt").held).toBe(1);
  booting.resolve();
  await waitFor(() => r.vms.load("codex-chatgpt").held === 0);
  expect(r.removed).toHaveLength(1);
});

test("QA F1: a sign-in VM that can't be made is said as a problem, in fixed words: Household's own reason when it has one, never a runtime's text", async () => {
  const { HouseholdError } = await import("../../src/core/errors");
  const warned: string[] = [];
  // Household's own words (a microsandbox folder too deep): said as they are.
  const deep = rig({ warn: (text) => warned.push(text), boot: async (_image, _identity, _env, options) => { options.progress?.("booting"); throw new HouseholdError("microsandbox's folder /x is too deep"); } });
  await expect(deep.vms.open(ask())).rejects.toThrow("too deep");
  // A runtime's own failure once booting: fixed words, nothing of its text.
  const boot = rig({ warn: (text) => warned.push(text), boot: async (_image, _identity, _env, options) => { options.progress?.("booting"); throw new Error("msb: guest said something secret"); } });
  await expect(boot.vms.open(ask())).rejects.toThrow("guest said");
  // Before booting (its image): the image's words.
  const image = rig({ warn: (text) => warned.push(text), boot: async () => { throw new Error("docker build failed: layer text"); } });
  await expect(image.vms.open(ask())).rejects.toThrow("layer text");
  expect(warned).toEqual([
    "Fixture sign-in VM could not be started: microsandbox's folder /x is too deep",
    "Fixture sign-in VM could not be started: microsandbox could not start it; house doctor checks microsandbox",
    "Fixture sign-in VM could not be started: its image could not be made ready; house doctor checks the images (and Docker, in a checkout)",
  ]);
  // Given up (its caller gone): no problem to say.
  const controller = new AbortController();
  const gone = rig({ warn: (text) => warned.push(text), boot: async () => { controller.abort(); throw new Error("cut"); } });
  await expect(gone.vms.open(ask({ signal: controller.signal }))).rejects.toThrow();
  expect(warned).toHaveLength(3);
});
