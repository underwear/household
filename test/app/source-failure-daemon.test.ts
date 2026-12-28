import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import { credentialRoot } from "../../src/app/credential-sources";
import { deletionRecord } from "../../src/app/key-deletions";
import { claudeSignin } from "../../src/agent-adapters/claude-code-tmux/credential-source";
import type { HouseholdPlugin, PluginContext } from "../../src/plugin-api";
import { waitFor } from "../helpers";
import { householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * Through the daemon (a fake runtime): a key source's breaker tripping mid-renewal (p6-design.md §9 "Breaker trips
 * mid-renewal", N3) fails it on the queue at its step 1 and waits for the lease outside it, so a reload applies
 * meanwhile, and the renewal's tokens land before its run finishes; and a removed key's deletion a crash left pending
 * (§4.11), done at the next start.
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

/** The sign-in VMs' renewal command waits until `release`. */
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

test("N3 through the daemon: the breaker trips mid-renewal; the failure is handled on the queue at its step 1, a reload applies while the lease is waited for, the rotated tokens land, then the run finishes", async () => {
  const f = await householdFixture();
  const exchange = holdExchange(f);
  f.runtime.output = () => "READY";
  const signer: Signer = { deactivated: 0 };
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), signerBundled(signer)], timeouts: { leaseCap: 60_000 } }, stopLeaseWaitMs: 5000 });
  let stopped = false;
  try {
    const ctx = signer.ctx!;
    const vm = await ctx.agents!.utility("fixture-signin", "renew");
    // The renewal is the plugin's own code (a timer of its): its lease is that call's, the only code it keeps alive.
    const { promise: renewal, resolve: renewed, reject: lost } = Promise.withResolvers<void>();
    ctx.timers.timeout(() => {
      void (async () => {
        const lease = ctx.drain!.lease("renewal of key k")!;
        try {
          const ran = await vm.exec(["sh", "-c", "renew"], "token", 30_000, lease);
          ctx.kv!.set("p.signer.tokens.k", ran.ok ? "rotated" : "lost");
          renewed();
        } catch (error) { lost(error); } finally { lease.end(); }
      })();
    }, 0);
    await waitFor(() => exchange.running() === 1, 5000);
    // Five errors nothing handled: degraded four times, failed at the fifth, each handled on the reload queue.
    for (let at = 0; at < 5; at++) await daemon.strayError("signer", `r${at}`);
    const shown = async () => ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; reason?: string }[] }).plugins.find((each) => each.id === "signer")!;
    expect(await shown()).toMatchObject({ state: "failed" });
    expect((await shown()).reason).toMatch(/^5 errors nothing handled came from its code within 10 minutes.*; a sign-in renewal is finishing \(\d+ s\)$/);
    // The queue is free: a reload (a bot edit's) answers while the lease is still open.
    const reloading = Date.now();
    await f.reload();
    expect(Date.now() - reloading).toBeLessThan(10_000);
    expect(signer.deactivated).toBe(0);
    expect(ctx.drain!.lease("another")).toBeUndefined();
    exchange.release();
    await renewal;
    await waitFor(() => signer.deactivated === 1, 10_000);
    expect(f.read((store) => store.get("p.signer.tokens.k"))).toBe("rotated");
    expect((await shown()).state).toBe("failed");
    await daemon.stop();
    stopped = true;
  } finally {
    exchange.release();
    if (!stopped) await daemon.stop().catch(() => {});
  }
}, 60_000);

test("a removed key's deletion a crash left pending: done at the next start (its sign-in folder gone, its record too), also under a name household.yaml now has as a pasted key", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const root = credentialRoot(f.paths.configFile, claudeSignin);
  for (const key of ["gone", "fake"]) {
    mkdirSync(join(root, key), { recursive: true });
    writeFileSync(join(root, key, ".credentials.json"), "{}");
  }
  // "fake" is a pasted key of the fixture's household.yaml (added after the removal, Household stopped); "gone" is not.
  f.read((store) => { store.set(deletionRecord(claudeSignin.id, "gone"), JSON.stringify({ id: "crashed", at: 1 })); store.set(deletionRecord(claudeSignin.id, "fake"), JSON.stringify({ id: "crashed", at: 1 })); });
  const daemon = await f.start();
  try {
    await waitFor(() => f.read((store) => store.get(deletionRecord(claudeSignin.id, "gone")) === undefined && store.get(deletionRecord(claudeSignin.id, "fake")) === undefined), 10_000);
    expect(existsSync(join(root, "gone"))).toBe(false);
    expect(existsSync(join(root, "fake"))).toBe(false);
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("H1 at startup: an offline removal cut off after its record (household.yaml still naming the key), then household.yaml left blank, comments only or a bare ---: the start's migration leaves it, recovery keeps the login and the record, a second start too; with the file back, the key is kept and the record goes", async () => {
  for (const blank of ["", "# nothing but a comment\n", "---\n"]) {
    const f = await householdFixture();
    f.runtime.output = () => "READY";
    await f.config.addKey("k", { provider: "anthropic", value: "claude-signin:org-1" });
    const folder = join(credentialRoot(f.paths.configFile, claudeSignin), "k");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, ".credentials.json"), "{}");
    // What the offline removal's beforeWrite wrote before it was killed: the record, the file still naming the key.
    f.read((store) => store.set(deletionRecord(claudeSignin.id, "k"), JSON.stringify({ id: "cut-off", at: 1 })));
    const original = readFileSync(f.paths.configFile, "utf8");
    writeFileSync(f.paths.configFile, blank);
    const undecided = () => f.lines.filter((line) => line.includes("household.yaml could not be read to finish deleting key k's sign-in")).length;
    for (const start of [1, 2]) {
      // A real start each time (never one refused for its ports): its migration, then its recovery finding the file can't tell.
      const daemon = await f.start();
      try {
        await waitFor(() => undecided() >= start, 10_000);
      } finally {
        // The stop is not held by the recovery waiting to try again (it is left for the next start).
        const stopping = Date.now();
        await daemon.stop();
        expect(Date.now() - stopping).toBeLessThan(20_000);
      }
      expect([JSON.stringify(blank), start, readFileSync(f.paths.configFile, "utf8"), existsSync(folder), f.read((store) => store.get(deletionRecord(claudeSignin.id, "k")) !== undefined)]).toEqual([JSON.stringify(blank), start, blank, true, true]);
    }
    writeFileSync(f.paths.configFile, original);
    const daemon = await f.start();
    try {
      await waitFor(() => f.read((store) => store.get(deletionRecord(claudeSignin.id, "k")) === undefined), 10_000);
      expect(existsSync(folder)).toBe(true);
    } finally {
      await daemon.stop();
    }
  }
}, 90_000);
