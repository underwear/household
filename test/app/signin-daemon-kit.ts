import { readFileSync } from "node:fs";
import { join } from "node:path";
import { keySecret } from "../../src/app/gateway";
import { bundledPlugins, LEGACY_GRANTS, type BundledPlugin } from "../../src/app/plugins";
import type { DescribedHarness } from "../../src/core/plugin";
import type { HouseholdPlugin, KeyRef, Lease, PluginContext, PluginSigninStore, SourceOut } from "../../src/plugin-api";
import { echoBundled } from "../plugins/fixture-harness";
import { FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";
import { CODE, FIXTURE_FACTS, LINK, pair } from "./signin-kit";

/*
 * The P6.8a integration fixture (p68-design.md §8): the `signer` plugin's `fixture-signin` as a key source whose
 * sign-ins core stores, from shipped facts injected into the registry (one injection: harness validation, config,
 * deletion, recovery and the plugin host read them), the Echo harness's use of it, over the household fixture's real
 * config, SQLite, plugin host, gateway and API, and a fake VM whose commands the test answers.
 */

export interface SignerState {
  ctx?: PluginContext;
  /** What the last keep handed it, by key: the ref and the out. */
  refs: Map<string, { ref: KeyRef; out: SourceOut }>;
  /** What the sign-in's code command answers (files and account), by the test. */
  answer: () => { files: Record<string, string>; account: string; plan?: string };
  /** What the exchange command answers (the rotated canonical file); `hold` makes it wait. */
  rotated: () => string;
  /** The account the status command answers (none: it fails). */
  status: () => string | undefined;
  /** Every command a VM ran, in order. */
  ran: string[];
  /** Keeps: how many, and what each published (key → token). */
  published: { key: string; token: string; rev: unknown }[];
  /** What the flow's start or finish throws instead of answering (a test's: the plugin's own text, a refusal code). */
  startThrows?: () => unknown;
  finishThrows?: () => unknown;
}

export const fixtureLegacy = { ...LEGACY_GRANTS, signer: { signinSource: FIXTURE_FACTS } };

/** A token of the canonical file's text. */
export const tokenOf = (text: string): string => (JSON.parse(text) as { token: string }).token;

/** The signer plugin as a stored key source: its keep publishes from its store; its code flow; a renewal on demand. */
export function signerPlugin(state: SignerState, hosts: readonly string[] = ["api.echo-fixture.net"]): BundledPlugin {
  const plugin: HouseholdPlugin = {
    describe: () => ({ credentialSources: [{ id: "fixture-signin", label: "Fixture sign-in", target: "key", connect: [] }] }),
    activate: (ctx) => {
      state.ctx = ctx;
      return { credentialSources: [{
        id: "fixture-signin", flows: {}, accounts: () => [],
        keep: async (_generation, refs, out) => {
          for (const ref of refs) {
            if (ref.target !== "key") continue;
            state.refs.set(ref.key, { ref, out });
            if (!ref.life) continue;
            try {
              const store = ctx.signins!.store(ref);
              const read = await store.read("credentials.json");
              if (!read) continue;
              const token = tokenOf(read.text);
              out.publish({ ...ref, rev: read.rev } as KeyRef, token);
              state.published.push({ key: ref.key, token, rev: read.rev });
            } catch { /* withheld or gone: nothing published */ }
          }
        },
        signin: {
          start: async (attempt, progress) => {
            if (state.startThrows) throw state.startThrows();
            const vm = await ctx.agents!.utility("fixture-signin", "signin", progress);
            attempt.signal.addEventListener("abort", () => void vm.close().catch(() => {}), { once: true });
            vms.set(attempt.id, vm);
            const { output } = await vm.exec(["fixture", "login"]);
            return { prompt: output };
          },
          finish: async (attempt, code) => {
            const vm = vms.get(attempt.id)!;
            await vm.exec(["fixture", "code"], code);
            if (state.finishThrows) throw state.finishThrows();
            await vm.close();
            return state.answer();
          },
        },
      }] };
    },
  };
  const vms = new Map<string, { exec: (command: string[], stdin?: string) => Promise<{ ok: boolean; output: string }>; close(): Promise<void> }>();
  return {
    manifest: {
      name: "household-plugin-signer", version: "1.0.0", type: "module", private: true,
      household: {
        id: "signer", label: "Signer", description: "A fixture key source with sign-ins core stores.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true,
        grants: ["credential-source", "storage"],
        provides: { credentialSources: [{ id: "fixture-signin", hosts: [...hosts], utility: { image: { harness: "claude-code-tmux" }, home: "/home/agent", hosts: ["login.fixture-provider.com"] } }] },
      },
    },
    load: async () => plugin,
  };
}

/**
 * A renewal as §2.4 runs it, by the signer's own code: a renewal VM, the key's lease (none: its VM closed first, then
 * `whenFree`), a read, the exchange dispatched, the candidate written at once, the status check, then promote or reject.
 * `stopAt`: where it stops (a cut at that step: its lease ended, its VM closed), for the tests of what is left.
 */
export async function renew(state: SignerState, key: string, stopAt?: "lease" | "dispatch" | "candidate" | "status", afterCandidate?: () => Promise<void>): Promise<string> {
  const ctx = state.ctx!;
  const { ref } = state.refs.get(key)!;
  const store: PluginSigninStore = ctx.signins!.store(ref);
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  const lease: Lease | undefined = store.lease(`renewal of key ${key}`);
  if (!lease) { await vm.close(); return "no lease"; }
  if (stopAt === "lease") { lease.end(); await vm.close(); return "cut"; }
  // Read under its lease: what its exchange is built from (r2 H3).
  const read = await store.read("credentials.json", lease);
  const exchanged = await vm.exec(["fixture", "exchange"], read?.text ?? "", 30_000, lease, { dispatch: true });
  if (exchanged.unrun) { lease.end(); await vm.close(); return "unrun"; }
  if (!exchanged.ok) { lease.end(); await vm.close(); return "failed"; }
  if (stopAt === "dispatch") { lease.end(); await vm.close(); return "cut"; }
  await store.writeCandidate(exchanged.output, lease);
  await afterCandidate?.();
  if (stopAt === "candidate") { lease.end(); await vm.close(); return "cut"; }
  const status = await vm.exec(["fixture", "status"], undefined, 30_000, lease);
  const candidate = (await store.candidate())!;
  if (!status.ok) { lease.end(); await vm.close(); return "pending"; }
  if (status.output === store.account) await store.promote(candidate.digest, { account: status.output }, lease);
  else await store.reject(candidate.digest, lease);
  lease.end();
  await vm.close();
  return status.output === store.account ? "promoted" : "rejected";
}

/** A verify-only job after a restart (§3.6, M3): the status check on the candidate alone, then promote or reject. */
export async function verify(state: SignerState, key: string): Promise<string> {
  const ctx = state.ctx!;
  const store = ctx.signins!.store(state.refs.get(key)!.ref);
  const candidate = await store.candidate();
  if (!candidate) return "none";
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  const lease = store.verifyLease(`verify key ${key}`);
  if (!lease) { await vm.close(); return "no lease"; }
  const status = await vm.exec(["fixture", "status"], undefined, 30_000, lease);
  if (status.ok && status.output === store.account) await store.promote(candidate.digest, { account: status.output }, lease);
  else if (status.ok) await store.reject(candidate.digest, lease);
  lease.end();
  await vm.close();
  return status.ok ? (status.output === store.account ? "promoted" : "rejected") : "pending";
}

/** The Echo harness running on `fixture-signin`'s sign-ins (its account in its placeholders). */
export const fixtureEcho = (): BundledPlugin => echoBundled({
  describe: (described: DescribedHarness) => ({
    ...described,
    accepts: [{
      source: "fixture-signin", kind: "sign-in", withoutToken: "empty",
      env: (account: string) => ({ ECHO_ACCOUNT: account, ECHO_SIGNIN_PLACEHOLDER: `echo-household-signin-${account}` }),
      wire: [{ target: "api.echo-fixture.net", header: "authorization", prefix: "Bearer " }],
    }],
  }),
});

/** A fresh state, answering as `org-a` with fresh tokens. */
export function signerState(): SignerState {
  let n = 0;
  return {
    refs: new Map(), ran: [], published: [],
    answer: () => ({ files: pair("org-a", `tok-signin-${++n}-0123456789abcdefghijk`), account: "org-a", plan: "pro" }),
    rotated: () => JSON.stringify({ token: `tok-rotated-${++n}-0123456789abcdefghij`, refresh: `ref-rotated-${n}` }),
    status: () => "org-a",
  };
}

/** Answers the sign-in VMs' commands from `state` (each counted); the exchange waits for `hold` when set. */
export function answerVms(f: HouseholdFixture, state: SignerState, hold?: () => Promise<void> | undefined): void {
  const exec = f.runtime.exec.bind(f.runtime);
  f.runtime.exec = async (container, command, stdin, timeoutMs, still, options) => {
    if (!container.startsWith("household-utility-") || command[0] !== "fixture") return exec(container, command, stdin, timeoutMs, still, options);
    if (still && !still()) return { ok: false, output: "", fenced: true };
    state.ran.push(command.join(" "));
    if (command[1] === "login") return { ok: true, output: `Open ${LINK} and paste the code it shows` };
    if (command[1] === "code") return { ok: true, output: "" };
    if (command[1] === "exchange") {
      const gate = hold?.();
      if (gate) await Promise.race([gate, new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve(), { once: true }))]);
      if (options?.signal?.aborted) return { ok: false, output: "" };
      return { ok: true, output: state.rotated() };
    }
    if (command[1] === "status") { const account = state.status(); return account ? { ok: true, output: account } : { ok: false, output: "" }; }
    return { ok: false, output: "" };
  };
}

/** The daemon with the signer as a stored key source (its facts injected) and Echo on its sign-ins. */
export async function signinDaemon(f: HouseholdFixture, state: SignerState, extra: { seam?: (point: string, key: string) => void | Promise<void>; stopLeaseWaitMs?: number; leaseCap?: number; hold?: () => Promise<void> | undefined } = {}) {
  f.runtime.output = () => "READY";
  answerVms(f, state, extra.hold);
  return f.start({
    plugins: { bundled: [...bundledPlugins(), signerPlugin(state), fixtureEcho()], legacy: fixtureLegacy, timeouts: { leaseCap: extra.leaseCap ?? 60_000 } },
    ...(extra.seam ? { signinSeam: extra.seam } : {}),
    ...(extra.stopLeaseWaitMs ? { stopLeaseWaitMs: extra.stopLeaseWaitMs } : {}),
  });
}

/** Signs key `key` in through the API (start, then the code): the answer's body. */
export async function apiSignin(f: HouseholdFixture, key: string, code = CODE): Promise<{ status: number; body: unknown }> {
  const started = await f.api("POST", "/api/sources/fixture-signin/signin", { key });
  if (started!.status !== 201) return started!;
  const { id } = started!.body as { id: string };
  return (await f.api("POST", `/api/sources/fixture-signin/signin/${id}/code`, { code }))!;
}

/** What the gateway holds for key `key` now (its file; empty: none). */
export const gatewayToken = (f: HouseholdFixture, key: string): string => { try { return readFileSync(join(f.paths.gatewaySecretsDir, keySecret(key)), "utf8"); } catch { return ""; } };

/** A bot on key `key` of the Echo harness, placed by a reload. */
export async function botOn(f: HouseholdFixture, key: string, name = "chair"): Promise<void> {
  await f.config.addPet(FIXTURE.house, name, { title: "Chair", agent: "echo-harness" as never, key });
  await f.reload();
}

/** Key `name` as the admin's key list shows it. */
export async function keyView(f: HouseholdFixture, name: string) {
  const keys = (await f.api("GET", "/api/keys"))!.body as { name: string; note: string | null; source: string | null; signin: { email: string | null; orgName: string | null } | null }[];
  return keys.find((each) => each.name === name);
}

export { householdFixture, FIXTURE };
