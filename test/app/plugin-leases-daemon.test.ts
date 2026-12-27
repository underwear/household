import { expect, test } from "bun:test";
import { bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import type { HouseholdPlugin, PluginContext } from "../../src/plugin-api";
import { waitFor } from "../helpers";
import { householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * Leases and the stop through the daemon (p6-design.md §4.7, H1c): the stop closes the lease gate at its signal, waits
 * for open leases until signal + 100 s (here a test's shorter wait), counted from the signal however long the steps
 * before took, then ends what is left with its fixed line; a plugin turning off is joined, never disabled twice; the
 * owner's turn-off says when it waits for a renewal; and the rest of the stop is measured. A fake runtime.
 */

interface Signer { ctx?: PluginContext; deactivated: number }

function signerBundled(signer: Signer): BundledPlugin {
  const manifest = {
    name: "household-plugin-signer", version: "1.0.0", type: "module", private: true,
    household: {
      id: "signer", label: "Signer", description: "A fixture key source with sign-in VMs.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true,
      grants: ["credential-source", "storage"],
      provides: { credentialSources: [{ id: "fixture-signin", hosts: ["api.fixture-provider.com"], utility: { image: { harness: "claude-code-tmux" }, home: "/home/agent", hosts: ["login.fixture-provider.com"] } }] },
    },
  };
  const plugin: HouseholdPlugin = {
    describe: () => ({ credentialSources: [{ id: "fixture-signin", label: "Fixture sign-in", target: "key", connect: [] }] }),
    activate: (ctx) => { signer.ctx = ctx; return { credentialSources: [{ id: "fixture-signin", flows: {}, accounts: () => [], keep: () => {} }] }; },
    deactivate: () => { signer.deactivated++; },
  };
  return { manifest, load: async () => plugin };
}

/** The sign-in VMs' renewal command waits until `release` (each such exec counted). */
function holdExchange(f: HouseholdFixture) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let running = 0;
  const exec = f.runtime.exec.bind(f.runtime);
  f.runtime.exec = async (container, command, stdin, timeoutMs, still, options) => {
    const result = await exec(container, command, stdin, timeoutMs, still, options);
    if (container.startsWith("household-utility-") && command.join(" ").startsWith("sh -c")) {
      running++;
      await Promise.race([gate, new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve(), { once: true }))]);
      if (options?.signal?.aborted) return { ok: false, output: "" };
    }
    return result;
  };
  return { release: () => release(), running: () => running };
}

async function started(f: HouseholdFixture, extra: { stopLeaseWaitMs?: number; leaseCap?: number } = {}) {
  f.runtime.output = () => "READY";
  const signer: Signer = { deactivated: 0 };
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), signerBundled(signer)], timeouts: { leaseCap: extra.leaseCap ?? 60_000 } }, ...(extra.stopLeaseWaitMs ? { stopLeaseWaitMs: extra.stopLeaseWaitMs } : {}) });
  return { daemon, signer };
}

test("H1c: a stop during a renewal under a lease waits for its write (the leased exec spared, its tokens stored), and no lease is given once the stop began", async () => {
  const f = await householdFixture();
  const exchange = holdExchange(f);
  const { daemon, signer } = await started(f, { stopLeaseWaitMs: 10_000 });
  let stopped = false;
  try {
    const ctx = signer.ctx!;
    const vm = await ctx.agents!.utility("fixture-signin", "renew");
    const lease = ctx.drain!.lease("renewal of key k")!;
    const renewal = (async () => {
      const ran = await vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
      ctx.kv!.set("p.signer.tokens.k", ran.ok ? "rotated" : "lost");
      lease.end();
      await vm.close();
    })();
    await waitFor(() => exchange.running() === 1, 5000);
    expect(f.runtime.leasedExecs.length).toBe(1);
    const stopping = daemon.stop().then(() => { stopped = true; });
    await Bun.sleep(300);
    // Waiting for it; and no new renewal may start now.
    expect(stopped).toBe(false);
    expect(ctx.drain!.lease("after the signal")).toBeUndefined();
    exchange.release();
    await renewal;
    await stopping;
    expect(f.read((store) => store.get("p.signer.tokens.k"))).toBe("rotated");
  } finally {
    exchange.release();
    if (!stopped) await daemon.stop().catch(() => {});
  }
}, 60_000);

test("the stop's lease deadline counts from the signal, however long the steps before it took: a lease that never ends is ended then, said with the stop's line", async () => {
  const f = await householdFixture();
  const exchange = holdExchange(f);
  const { daemon, signer } = await started(f, { stopLeaseWaitMs: 3000 });
  let stopped = false;
  try {
    const ctx = signer.ctx!;
    const vm = await ctx.agents!.utility("fixture-signin", "renew");
    const lease = ctx.drain!.lease("renewal of key k")!;
    const ran = vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
    await waitFor(() => exchange.running() === 1, 5000);
    // The signal came 2 s ago (what stopped first took that long): 1 s of the lease wait is left, not 3.
    const started = Date.now();
    await daemon.stop(Date.now() - 2000);
    stopped = true;
    // About the 1 s left, never the full wait again (3 s).
    expect(Date.now() - started).toBeLessThan(2500);
    expect(await ran).toEqual({ ok: false, output: "" });
    expect(f.lines.filter((line) => line.includes("a renewal (renewal of key k) did not finish before Household stopped; if its bots get no answers, sign in again"))).toHaveLength(1);
  } finally {
    exchange.release();
    if (!stopped) await daemon.stop().catch(() => {});
  }
}, 60_000);

test("stopAll after a disable: turned off while a renewal holds a lease (the owner told it is finishing), then the stop joins that disable: no second one, no second wait, done by its deadline", async () => {
  const f = await householdFixture();
  const exchange = holdExchange(f);
  const { daemon, signer } = await started(f, { stopLeaseWaitMs: 2000, leaseCap: 60_000 });
  let stopped = false;
  try {
    const ctx = signer.ctx!;
    const vm = await ctx.agents!.utility("fixture-signin", "renew");
    const lease = ctx.drain!.lease("renewal of key k")!;
    void vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
    await waitFor(() => exchange.running() === 1, 5000);
    const asked = Date.now();
    const answer = await f.api("POST", "/api/plugins/signer/disable", {});
    expect(Date.now() - asked).toBeLessThan(5000);
    expect((answer!.body as { done: string }).done).toMatch(/^turning off: a sign-in renewal is finishing \(\d+ s\)$/);
    const listed = ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string }[] }).plugins.find((each) => each.id === "signer")!;
    expect(listed.state).toBe("disabling");
    // A config edit applies meanwhile (the disable waits outside the queue).
    const reloading = Date.now();
    await f.reload();
    expect(Date.now() - reloading).toBeLessThan(5000);
    const started = Date.now();
    await daemon.stop();
    stopped = true;
    expect(Date.now() - started).toBeLessThan(2000 + 5000);
    expect(signer.deactivated).toBe(1);
    expect(f.lines.filter((line) => line.includes("plugin Signer is off"))).toHaveLength(1);
  } finally {
    exchange.release();
    if (!stopped) await daemon.stop().catch(() => {});
  }
}, 60_000);

test("the rest of the stop after its lease wait is measured, and well within the ladder's margin (signal + 100 s to + 120 s)", async () => {
  const f = await householdFixture();
  const { daemon } = await started(f);
  await waitFor(() => f.runtime.specs.some((spec) => spec.labels?.["household.pet"] !== undefined), 10_000).catch(() => {});
  await daemon.stop();
  const line = f.lines.find((each) => each.includes("stopping: the rest of the stop took"))!;
  const ms = Number(/took (\d+) ms/.exec(line)![1]);
  // The measurement the ladder's margin is set from (core/stop-bounds.ts), on the gate fixture.
  console.info(`the rest of the stop took ${ms} ms`);
  expect(ms).toBeLessThan(20_000);
}, 60_000);
